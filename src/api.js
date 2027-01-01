import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { writeJsonAtomic, writeTextAtomic } from './atomic.js'
import { cancelJob, getJob, listJobs, describeJob, removeFinishedJobs, removeJob, startJob } from './jobs.js'
import { DEFAULT_MODEL } from './installer.js'
import { buildRows, cueStats, deriveCueTimes, describeCoverageErrors, mergeShortCues, splitLongCues, toSrt, trimQuietCues, validateCues } from './cues.js'
import { forgetProject, loadRegistry, patchProject } from './registry.js'
import { defaultProjectsDir } from './paths.js'
import { rejectRequest } from './admission.js'
import { makeRoom } from './export-name.js'
import { recentMedia, rememberMedia } from './recent.js'
import { chooseSources, sourcesFromState } from './sources.js'
import { projectAudioPath, removeProjectAudio } from './audio.js'
import { extractProjectClip } from './clips.js'
import { applyBatch, batchState, loadProject, nextBatch, planBatches, renderBatch, reviewStatus } from './review.js'
import { resolveRoute, saveRoute, summarizeProject, translateBatch, translateRemaining } from './llm.js'
import { loadOverview, overviewState } from './overview.js'
import { resplitAll } from './resplit.js'
import { scanQuality } from './quality.js'
import { applySpeakerNames } from './speakers.js'
import { feedbackForBatch, loadFeedback, saveFeedback } from './feedback.js'
import { loadHints, saveHints } from './hints.js'
import { applyAuditReview, loadAudit, loadAuditReview, markAuditDecision, reviewAudit } from './audit.js'
import { addSetTerm, createSet, deleteSet, effectiveSetIds, loadLibrary, loadLibraryAtRoot, removeSetHint, removeSetTerm, renameSet, saveSetHint, selectedHints, setDefault, updateSetTerm } from './library.js'

import { fetchGlossaryText, fromCsv, glossaryPath, loadGlossary, mergeGlossary, saveGlossary, toCsv } from './glossary.js'
import { cuesFingerprint } from './revisions.js'

const PREFIX = '/dsh-ai-subtitle/api'

function send(res, value, status = 200) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendAudio(res, buffer, rangeHeader) {
  const total = buffer.length
  const headers = {
    'content-type': 'audio/wav',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || '').trim())
  if (match && (match[1] || match[2])) {
    let start
    let end
    if (match[1] === '') {
      const suffix = Number(match[2])
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(match[1])
      end = match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]))
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${total}` })
      res.end()
      return
    }
    const part = buffer.subarray(start, end + 1)
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': part.length,
    })
    res.end(part)
    return
  }
  res.writeHead(200, { ...headers, 'content-length': total })
  res.end(buffer)
}

function readBody(request) {
  return new Promise((resolveBody) => {
    let data = ''
    request.on('data', (chunk) => {
      data += chunk
      if (data.length > 8 * 1024 * 1024) request.destroy()
    })
    request.on('end', () => {
      try {
        resolveBody(data ? JSON.parse(data) : {})
      } catch {
        resolveBody({})
      }
    })
    request.on('error', () => resolveBody({}))
  })
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Source media recorded at transcription time, used when audio.wav was removed. */
function projectMediaInfo(projectDir) {
  let mediaPath = null
  let duration = NaN
  for (const name of ['meta.json', 'source.json']) {
    const info = readJsonFile(join(projectDir, name)) || {}
    if (!mediaPath && typeof info.media === 'string' && info.media.trim()) {
      const media = info.media.trim()
      const resolved = isAbsolute(media) ? media : resolve(projectDir, media)
      if (existsSync(resolved)) mediaPath = resolved
    }
    const value = Number(info.duration)
    if (!Number.isFinite(duration) && Number.isFinite(value) && value > 0) duration = value
  }
  return { mediaPath, duration }
}

/**
 * The desktop build runs inside Electron, where the real OS dialog is available.
 * A plain web host has no such module, and the panel falls back to its own browser.
 */
function nativeCapability() {
  try {
    const requireFromHere = createRequire(import.meta.url)
    const electron = requireFromHere('electron')
    const dialog = electron && electron.dialog
    return {
      supported: Boolean(dialog && typeof dialog.showOpenDialog === 'function'),
      electronVersion: process.versions.electron || null,
      processType: process.type || null,
      moduleType: electron === null ? 'null' : typeof electron,
    }
  } catch (error) {
    return { supported: false, error: String((error && error.message) || error) }
  }
}

function browsePlaces(projectRoot) {
  const home = process.env.USERPROFILE || homedir()
  const candidates = [
    ['桌面', join(home, 'Desktop')],
    ['文档', join(home, 'Documents')],
    ['下载', join(home, 'Downloads')],
    ['视频', join(home, 'Videos')],
  ]
  const places = candidates.filter(([, dir]) => existsSync(dir)).map(([name, dir]) => ({ name, path: dir }))
  if (projectRoot && existsSync(projectRoot)) places.push({ name: '项目目录', path: projectRoot })
  return places
}

async function nativePick(mode) {
  try {
    const requireFromHere = createRequire(import.meta.url)
    const electron = requireFromHere('electron')
    const dialog = electron && electron.dialog
    if (!dialog || typeof dialog.showOpenDialog !== 'function') {
      return { supported: false, ...nativeCapability() }
    }
    const extensions = [...MEDIA_EXTENSIONS].map((item) => item.replace('.', ''))
    const result = await dialog.showOpenDialog({
      title: mode === 'dir' ? '选择安装目录' : '选择视频或音频文件',
      properties: mode === 'dir' ? ['openDirectory', 'createDirectory'] : ['openFile'],
      filters: mode === 'dir' ? undefined : [{ name: '视频 / 音频', extensions }],
    })
    if (!result || result.canceled) return { canceled: true }
    const target = result.filePaths && result.filePaths[0]
    return target ? { path: target } : { canceled: true }
  } catch (error) {
    return { supported: false, error: String((error && error.message) || error) }
  }
}

/** Reveal a folder in Explorer/Finder; the desktop shell is the polite way in. */
async function openFolder(target) {
  try {
    const requireFromHere = createRequire(import.meta.url)
    const electron = requireFromHere('electron')
    const shell = electron && electron.shell
    if (shell && typeof shell.openPath === 'function') {
      const failure = await shell.openPath(target)
      return failure ? { ok: false, error: failure } : { ok: true }
    }
  } catch {
    // not running inside Electron: fall through to the platform shell
  }
  try {
    const { spawn } = await import('node:child_process')
    if (process.platform === 'win32') {
      spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref()
      return { ok: true }
    }
    if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
      return { ok: true }
    }
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
}

/** Name the SRT after the source video; fall back to the project folder name. */
function srtFileName(meta, dir) {
  const media = meta && typeof meta.media === 'string' ? meta.media : ''
  if (media) {
    const base = basename(media, extname(media))
    if (base) return base + '.srt'
  }
  return basename(dir) + '.srt'
}

const projectCache = new Map()

/** Review progress for the project list: how many batches still lack Chinese text. */
function reviewProgress(fragments, cues) {
  if (!Array.isArray(fragments) || fragments.length === 0) return null
  const list = Array.isArray(cues) ? cues : []
  const batches = planBatches(fragments, list)
  const states = batches.map((batch) => ({ batch, ...batchState(batch, list) }))
  const translated = states.filter((state) => state.translated).length
  const next = states.find((state) => !state.translated)
  const covered = states.reduce((sum, state) => sum + state.covered, 0)
  return {
    batches: batches.length,
    translated,
    remaining: batches.length - translated,
    covered,
    next: next ? next.batch.id : '',
  }
}

const MEDIA_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.wmv', '.ts', '.m2ts', '.mpg', '.mpeg',
  '.mp3', '.m4a', '.wav', '.flac', '.aac', '.ogg', '.opus', '.wma',
])

function listDrives() {
  const drives = []
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code) + ':\\'
    try {
      if (existsSync(letter)) drives.push({ name: letter, path: letter })
    } catch {
      // skip unreadable drives
    }
  }
  return drives
}

function listDirectory(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  const dirs = []
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      dirs.push({ name: entry.name, path: full })
      continue
    }
    if (!entry.isFile()) continue
    const extension = extname(entry.name).toLowerCase()
    if (!MEDIA_EXTENSIONS.has(extension)) continue
    let size = 0
    try {
      size = statSync(full).size
    } catch {
      continue
    }
    files.push({ name: entry.name, path: full, size })
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  return { dirs: dirs.slice(0, 300), files: files.slice(0, 300), truncated: dirs.length > 300 || files.length > 300 }
}

function fileStamp(path) {
  try {
    const stats = statSync(path)
    return `${stats.mtimeMs}:${stats.size}`
  } catch {
    return '0'
  }
}

function copyDir(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyDir(source, target)
    else copyFileSync(source, target)
  }
}

function listProjects(root, explicitRoot) {
  const projectRoot = explicitRoot || join(root, 'projects')
  if (!existsSync(projectRoot)) return []
  const registry = loadRegistry(root).projects
  const rows = []
  for (const name of readdirSync(projectRoot)) {
    const dir = join(projectRoot, name)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const metaPath = join(dir, 'meta.json')
    const asrPath = join(dir, 'asr.json')
    const cuesPath = join(dir, 'cues.json')
    const meta = readJsonFile(metaPath)
    const srtPath = join(dir, srtFileName(meta, dir))
    const legacySrt = join(dir, 'subtitles.srt')
    const stamp = `${fileStamp(metaPath)}|${fileStamp(asrPath)}|${fileStamp(cuesPath)}|${fileStamp(srtPath)}|${fileStamp(legacySrt)}`
    const cached = projectCache.get(dir)
    let info
    if (cached && cached.stamp === stamp) {
      info = cached.info
    } else {
      const asr = readJsonFile(asrPath)
      const cues = readJsonFile(cuesPath)
      const fragmentList = asr && Array.isArray(asr.fragments) ? asr.fragments : []
      info = {
        media: (meta && meta.media) || '',
        duration: (meta && meta.duration) || 0,
        fragments: fragmentList.length,
        cues: Array.isArray(cues) ? cues.length : 0,
        srt: existsSync(srtPath) || existsSync(legacySrt),
        review: reviewProgress(fragmentList, cues),
      }
      projectCache.set(dir, { stamp, info })
    }
    const state = registry[dir] || {}
    rows.push({
      name,
      dir,
      media: info.media,
      duration: info.duration,
      fragments: info.fragments,
      cues: info.cues,
      srt: info.srt,
      review: info.review,
      pinned: Boolean(state.pinned),
      hidden: Boolean(state.hidden),
    })
  }
  return rows.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return a.name < b.name ? 1 : -1
  })
}

function projectDetail(dir, limit = 300) {
  const asr = readJsonFile(join(dir, 'asr.json'))
  const cues = readJsonFile(join(dir, 'cues.json'))
  const meta = readJsonFile(join(dir, 'meta.json')) || {}
  if (!asr || !Array.isArray(asr.fragments)) return { error: '项目里没有识别结果（asr.json）' }
  if (!Array.isArray(cues)) {
    return {
      name: basename(dir),
      dir,
      meta,
      fragments: asr.fragments.length,
      cueCount: 0,
      stats: null,
      rows: [],
      cueList: [],
      revision: null,
      review: reviewProgress(asr.fragments, []),
      errors: ['还没有字幕内容'],
    }
  }
  const check = validateCues(cues, asr.fragments.length)
  let rows = []
  let stats = null
  const cueTimes = deriveCueTimes(asr.fragments, cues)
  const cueList = cues.map((cue, index) => {
    const first = asr.fragments[Number(cue.from) - 1] || {}
    const last = asr.fragments[Number(cue.to) - 1] || {}
    const fixed = Number.isFinite(cue.start) || Number.isFinite(cue.end)
    const times = cueTimes[index] || {}
    return {
      index,
      from: Number(cue.from),
      to: Number(cue.to),
      start: +(Number.isFinite(times.start) ? times.start : Number(first.start) || 0).toFixed(2),
      end: +(Number.isFinite(times.end) ? times.end : Number(last.end) || 0).toFixed(2),
      fixed,
      skip: cue.skip === true,
      jp: String(cue.jp || ''),
      zh: String(cue.zh || ''),
    }
  })
  if (check.ok) {
    const built = buildRows(asr.fragments, cues, { minDuration: 1.2, maxDuration: 9 })
    stats = cueStats(built)
    rows = built.slice(0, limit).map((row) => ({
      start: +(row.start / 1000).toFixed(2),
      end: +(row.end / 1000).toFixed(2),
      jp: row.jp,
      zh: row.zh,
    }))
  }
  return {
    name: basename(dir),
    dir,
    meta,
    fragments: asr.fragments.length,
    cueCount: cues.length,
    stats,
    rows,
    cueList,
    revision: cuesFingerprint(cues),
    review: reviewProgress(asr.fragments, cues),
    // A project that is still being translated ends early by design; only a gap
    // inside what has been written is a real problem worth flagging here.
    errors: (() => {
      const problems = check.errors.filter((line) => !/^coverage ends at/.test(String(line)))
      return problems.length > 0 ? describeCoverageErrors(problems) : []
    })(),
  }
}

/**
 * Local JSON API for the studio panel. Registered as a handler route because the
 * panel needs POST for install, transcribe, import, save and export.
 */
export function registerApi(ctx, runtimeFor, modelContext, connectionFor) {
  const handler = async (request, response) => {
    // Same-origin panel requests carry the host's auth cookie; anything else is
    // refused before it can reach a route that changes files.
    const connection = typeof connectionFor === 'function'
      ? connectionFor()
      : typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    const rejection = rejectRequest(connection, request)
    if (rejection !== null) {
      response.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const url = new URL(request.url || '/', 'http://local')
    const path = url.pathname.slice(PREFIX.length) || '/'
    const runtime = runtimeFor(url.searchParams.get('installDir') || undefined)
    const llm = () => typeof modelContext === 'function' ? modelContext() : null
    const projectRoot = runtime.projectRoot
    const rootPath = resolve(projectRoot)
    const inside = (dir) => {
      const target = resolve(dir)
      return target === rootPath || target.startsWith(rootPath + sep)
    }
    const method = (request.method || 'GET').toUpperCase()

    try {
      if (method === 'GET' && path === '/status') {
        const components = runtime.components()
        return send(response, {
          root: runtime.root,
          managed: runtime.ownsRuntime(),
          ready: runtime.ready(components),
          backend: runtime.backend(),
          model: runtime.modelName || DEFAULT_MODEL,
          sources: sourcesFromState(runtime.L),
          components,
          jobs: listJobs().map((job) => ({
            id: job.id,
            kind: job.kind,
            status: job.status,
            pct: job.progress.pct,
            phase: job.progress.phase,
            msg: job.progress.msg,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            projectDir: job.projectDir,
            error: job.error,
            result: job.result,
          })),
        })
      }

      if (method === 'POST' && path === '/job/cancel') {
        const payload = await readBody(request)
        if (!payload.id) return send(response, { error: 'id is required' }, 400)
        const cancelled = cancelJob(String(payload.id))
        return send(response, { ok: cancelled, error: cancelled ? undefined : '该任务已结束或不存在' })
      }

      if (method === 'POST' && path === '/job/remove') {
        const payload = await readBody(request)
        if (!payload.id) return send(response, { error: 'id is required' }, 400)
        return send(response, { ok: removeJob(String(payload.id)) })
      }

      if (method === 'POST' && path === '/job/clear') {
        return send(response, { ok: true, removed: removeFinishedJobs() })
      }

      if (method === 'GET' && path === '/job') {
        const job = getJob(url.searchParams.get('id'))
        if (!job) return send(response, { error: 'unknown job' }, 404)
        return send(response, {
          id: job.id,
          kind: job.kind,
          status: job.status,
          pct: job.progress.pct,
          phase: job.progress.phase,
          msg: job.progress.msg,
          projectDir: job.projectDir,
          error: job.error,
          result: job.result,
          log: job.log.slice(-12),
          describe: describeJob(job),
        })
      }

      if (method === 'POST' && path === '/fs/pick') {
        const payload = await readBody(request)
        const mode = payload.mode === 'dir' ? 'dir' : 'file'
        if (payload.probe) return send(response, nativeCapability())
        return send(response, await nativePick(mode))
      }

      if (method === 'POST' && path === '/open-folder') {
        const payload = await readBody(request)
        const target = payload.dir ? resolve(payload.dir) : projectRoot
        if (!existsSync(target)) return send(response, { error: '目录不存在' }, 400)
        if (target !== resolve(projectRoot) && !inside(target)) {
          return send(response, { error: '只能打开项目目录内的路径' }, 400)
        }
        return send(response, await openFolder(target))
      }

      if (method === 'GET' && path === '/settings') {
        return send(response, {
          projectsDir: projectRoot,
          defaultDir: defaultProjectsDir(),
          legacyDir: join(runtime.root, 'projects'),
        })
      }

      if (method === 'POST' && path === '/settings/projects') {
        const payload = await readBody(request)
        const target = String(payload.dir || '').trim()
        if (!target || !isAbsolute(target)) return send(response, { error: '需要绝对路径' }, 400)
        const next = resolve(target)
        const previous = resolve(projectRoot)
        if (payload.move && next !== previous) {
          const nested = relative(previous, next)
          const ancestor = relative(next, previous)
          const inside = (value) => value !== '' && !value.startsWith('..') && !isAbsolute(value)
          if (inside(nested)) return send(response, { error: '目标目录不能位于当前项目目录内' }, 400)
          if (inside(ancestor)) return send(response, { error: '目标目录不能包含当前项目目录' }, 400)
        }
        try {
          mkdirSync(next, { recursive: true })
          writeFileSync(join(next, '.write-test'), 'ok', 'utf8')
          rmSync(join(next, '.write-test'), { force: true })
        } catch (error) {
          return send(response, { error: '目录不可写：' + String(error.message || error) }, 400)
        }
        let moved = 0
        let failed = []
        if (payload.move && previous !== next) {
          for (const name of readdirSync(previous)) {
            const from = join(previous, name)
            const to = join(next, name)
            try {
              if (!statSync(from).isDirectory()) continue
              if (existsSync(to)) {
                failed.push(name)
                continue
              }
              renameSync(from, to)
              moved += 1
            } catch (error) {
              try {
                copyDir(from, to)
                rmSync(from, { recursive: true, force: true })
                moved += 1
              } catch (copyError) {
                failed.push(name)
              }
            }
          }
        }
        runtime.setProjectsDir(next)
        return send(response, { ok: true, projectsDir: next, moved, failed })
      }

      if (method === 'GET' && path === '/recent') {
        const files = []
        const seen = new Set()
        for (const entry of recentMedia(runtime)) {
          files.push(entry)
          seen.add(entry)
        }
        for (const row of listProjects(runtime.root, projectRoot)) {
          if (row.media && !seen.has(row.media) && existsSync(row.media)) {
            files.push(row.media)
            seen.add(row.media)
          }
        }
        const dirs = []
        const seenDir = new Set()
        for (const file of files) {
          const folder = dirname(file)
          if (!seenDir.has(folder) && existsSync(folder)) {
            seenDir.add(folder)
            dirs.push(folder)
          }
        }
        if (!seenDir.has(projectRoot) && existsSync(projectRoot)) dirs.push(projectRoot)
        return send(response, { files: files.slice(0, 12), dirs: dirs.slice(0, 10) })
      }

      if (method === 'GET' && path === '/fs/places') {
        return send(response, { places: browsePlaces(projectRoot) })
      }

      if (method === 'GET' && path === '/fs/list') {
        const raw = url.searchParams.get('dir') || ''
        if (!raw || raw === 'root') {
          return send(response, { dir: '', parent: null, dirs: listDrives(), files: [], truncated: false, root: true })
        }
        const dir = resolve(raw)
        if (!existsSync(dir)) return send(response, { error: '目录不存在：' + dir }, 400)
        try {
          const listing = listDirectory(dir)
          const parent = dirname(dir)
          return send(response, { dir, parent: parent === dir ? '' : parent, root: parent === dir, ...listing })
        } catch (error) {
          return send(response, { error: '读取目录失败：' + String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/review/status') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        try {
          return send(response, reviewStatus(resolve(dir)))
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/review/overview') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        try {
          return send(response, overviewState(resolve(dir)))
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/review/overview') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const existing = loadOverview(dir)
        if (payload.refresh === false && existing) {
          return send(response, { ok: true, generated: false, overview: existing, stale: !overviewState(dir).fresh })
        }
        try {
          const job = startJob('overview', `通读全片 ${basename(dir)}`, async (current) => {
            current.report(0, 'overview', '准备通读全片…')
            const result = await summarizeProject(llm(), dir, {
              provider: payload.provider,
              model: payload.model,
              signal: current.signal,
              onProgress: (pct, message) => current.report(pct, 'overview', message),
            })
            current.note(`overview generated with ${result.route.provider}/${result.route.model}`)
            return {
              route: `${result.route.provider}/${result.route.model}`,
              path: result.path,
              title: result.overview.title,
            }
          }, { projectDir: dir })
          return send(response, { jobId: job.id })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/review/audit') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        const project = resolve(dir)
        return send(response, { audit: loadAudit(project), review: loadAuditReview(project) })
      }

      if (method === 'POST' && path === '/review/audit') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        if (!existsSync(join(dir, 'asr.json'))) return send(response, { error: '项目里没有识别结果' }, 400)
        try {
          const job = startJob('audit', `识别复核 ${basename(dir)}`, async (current) => {
            current.report(4, 'audit', '正在定向复听可疑段…')
            await runtime.auditCandidates(dir, {
              model: runtime.modelName || DEFAULT_MODEL,
              maxSuspects: payload.maxSuspects,
              signal: current.signal,
            })
            current.report(78, 'audit', '正在结合全片摘要复核候选…')
            const result = await reviewAudit(llm(), dir, {
              provider: payload.provider,
              model: payload.model,
              signal: current.signal,
            })
            current.note(`audit: ${loadAudit(dir)?.suspects.length || 0} suspect(s), ${result.review.items.length} reviewed`)
            return {
              suspects: loadAudit(dir)?.suspects?.length || 0,
              items: result.review.items.length,
            }
          }, { projectDir: dir })
          return send(response, { jobId: job.id })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/review/audit/apply') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : payload.id ? [String(payload.id)] : []
        if (ids.length === 0) return send(response, { error: 'ids is required' }, 400)
        try {
          const review = loadAuditReview(dir)
          if (!review) return send(response, { error: '还没有识别复核结果' }, 400)
          const overrideJp = typeof payload.jp === 'string' ? payload.jp.trim() : ''
          const overrideZh = typeof payload.zh === 'string' ? payload.zh.trim() : ''
          const effective = overrideJp
            ? {
                ...review,
                items: review.items.map((item) => ids.includes(String(item.id))
                  ? { ...item, jp: overrideJp, zh: overrideZh || item.zh, confidence: 'high' }
                  : item),
              }
            : review
          const result = applyAuditReview(dir, effective, { ids, minConfidence: 'low' })
          for (const item of result.applied) markAuditDecision(dir, item.id, 'accepted')
          return send(response, { ok: true, ...result })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/review/audit/decision') {
        const payload = await readBody(request)
        if (!payload.dir || !payload.id || !payload.decision) {
          return send(response, { error: 'dir, id and decision are required' }, 400)
        }
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        try {
          return send(response, { ok: true, review: markAuditDecision(resolve(payload.dir), String(payload.id), payload.decision) })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/review/next') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        try {
          const { cues, fragments } = loadProject(resolve(dir))
          const batches = planBatches(fragments, cues)
          const wanted = url.searchParams.get('batch')
          const batch = wanted ? batches.find((item) => item.id === wanted) : nextBatch(batches, cues)
          if (!batch) return send(response, { done: true })
          const glossary = loadGlossary(glossaryPath(resolve(dir)))
          const hints = loadHints(resolve(dir))
          const batchCues = cues
            .filter((cue) => Number(cue.to) >= batch.from && Number(cue.from) <= batch.to)
            .map((cue) => ({ from: Number(cue.from), to: Number(cue.to), jp: String(cue.jp || ''), zh: String(cue.zh || ''), skip: cue.skip === true }))
          return send(response, { batch: batch.id, lines: renderBatch(batch, fragments, cues, glossary, hints), cues: batchCues })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/llm/route') {
        try {
          const requestedDir = url.searchParams.get('dir')
          if (requestedDir && !inside(requestedDir)) {
            return send(response, { error: 'outside the project root' }, 400)
          }
          const scoped = llm()
          const providers = scoped.llm.listProviders()
          const catalog = []
          for (const provider of providers) {
            let models = []
            try {
              models = (await scoped.llm.listModels(provider.id)).map((model) => model.id)
            } catch {
              models = []
            }
            catalog.push({ id: provider.id, name: provider.name, models })
          }
          let active = null
          try {
            active = await resolveRoute(scoped, {
              provider: url.searchParams.get('provider') || undefined,
              model: url.searchParams.get('model') || undefined,
              projectDir: requestedDir ? resolve(requestedDir) : undefined,
            })
          } catch {
            active = null
          }
          return send(response, { providers: catalog, active })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/llm/route') {
        const payload = await readBody(request)
        if (!payload.dir || !payload.provider || !payload.model) {
          return send(response, { error: 'dir, provider and model are required' }, 400)
        }
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        saveRoute(resolve(payload.dir), { provider: String(payload.provider), model: String(payload.model) })
        return send(response, { ok: true })
      }

      if (method === 'GET' && path === '/hints') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        return send(response, loadHints(resolve(dir)))
      }

      if (method === 'POST' && path === '/hints') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        return send(response, { ok: true, hints: saveHints(resolve(payload.dir), payload) })
      }

      if (method === 'GET' && path === '/glossary') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        const glossary = loadGlossary(glossaryPath(resolve(dir)))
        return send(response, { path: glossaryPath(resolve(dir)), glossary })
      }

      if (method === 'GET' && path === '/quality') {
        const url = new URL(request.url, 'http://local')
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        const project = resolve(dir)
        const asr = readJsonFile(join(project, 'asr.json'))
        const cues = readJsonFile(join(project, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果' }, 400)
        const speakerChanges = asr.diagnostics && asr.diagnostics.cleanup
          ? asr.diagnostics.cleanup.speakerChanges
          : []
        const speakerSidecar = readJsonFile(join(project, 'speakers.json'))
        return send(response, scanQuality(
          Array.isArray(cues) ? cues : [],
          asr.fragments,
          {
            speakerChanges: Array.isArray(speakerChanges) ? speakerChanges : [],
            speakerSidecar,
          },
        ))
      }

      if (method === 'GET' && path === '/audio/clip') {
        const dir = url.searchParams.get('dir')
        const startRaw = url.searchParams.get('start')
        const endRaw = url.searchParams.get('end')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        if (startRaw === null || endRaw === null || startRaw === '' || endRaw === '') {
          return send(response, { error: 'start and end are required' }, 400)
        }
        const project = resolve(dir)
        const media = projectMediaInfo(project)
        const padRaw = url.searchParams.get('pad')
        try {
          const clip = await extractProjectClip({
            audioPath: projectAudioPath(project),
            mediaPath: media.mediaPath,
            ffmpegPath: runtime && runtime.L ? runtime.L.ffmpeg : null,
            duration: media.duration,
            start: Number(startRaw),
            end: Number(endRaw),
            pad: padRaw === null || padRaw === '' ? undefined : Number(padRaw),
          })
          sendAudio(response, clip.buffer, request.headers && request.headers.range)
          return
        } catch (error) {
          return send(response, { error: String(error && error.message ? error.message : error) }, Number(error && error.status) || 400)
        }
      }

      if (method === 'GET' && path === '/speakers') {
        const url = new URL(request.url, 'http://local')
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        return send(response, { speakers: readJsonFile(join(resolve(dir), 'speakers.json')) || null })
      }

      if (method === 'POST' && path === '/speakers/names') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        if (!payload.names || typeof payload.names !== 'object' || Array.isArray(payload.names)) {
          return send(response, { error: 'names must be a cluster-id mapping' }, 400)
        }
        const project = resolve(payload.dir)
        const sidecar = readJsonFile(join(project, 'speakers.json'))
        if (!sidecar) return send(response, { error: '项目里还没有 speakers.json；请先运行声纹侧车' }, 400)
        const next = applySpeakerNames(sidecar, payload.names)
        writeJsonAtomic(join(project, 'speakers.json'), next, { indent: 1, backups: 2 })
        return send(response, { ok: true, speakers: next })
      }

      if (method === 'GET' && path === '/library') {
        const url = new URL(request.url, 'http://local')
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { library: loadLibraryAtRoot(rootPath) })
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        const project = resolve(dir)
        return send(response, {
          library: loadLibrary(project),
          selected: loadGlossary(glossaryPath(project)).sets || [],
        })
      }

      if (method === 'POST' && path === '/library') {
        const payload = await readBody(request)
        if (payload.dir && !inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = payload.dir ? resolve(payload.dir) : join(rootPath, '_')
        try {
          if (payload.action === 'create-set') return send(response, { library: createSet(dir, payload.title, payload.default === true) })
          if (payload.action === 'rename-set') return send(response, { library: renameSet(dir, payload.id, payload.title) })
          if (payload.action === 'delete-set') return send(response, { library: deleteSet(dir, payload.id) })
          if (payload.action === 'set-default') return send(response, { library: setDefault(dir, payload.id, payload.default === true) })
          if (payload.action === 'add-term') return send(response, { library: addSetTerm(dir, payload.id, payload) })
          if (payload.action === 'remove-term') return send(response, { library: removeSetTerm(dir, payload.id, payload.jp) })
          if (payload.action === 'update-term') return send(response, { library: updateSetTerm(dir, payload.id, payload.fromJp, payload) })
          if (payload.action === 'save-hint') return send(response, { library: saveSetHint(dir, payload.id, payload) })
          if (payload.action === 'remove-hint') return send(response, { library: removeSetHint(dir, payload.id, payload.name) })
          if (payload.action === 'save-project-hint') {
            if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
            const hints = loadHints(resolve(payload.dir))
            return send(response, { library: saveSetHint(dir, payload.id, { name: payload.name, tags: hints.tags || [], note: hints.note || '' }) })
          }
          if (payload.action === 'apply-hint') {
            if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
            const project = resolve(payload.dir)
            const selected = loadGlossary(glossaryPath(project)).sets || []
            const library = loadLibrary(project)
            const preset = selectedHints(library, effectiveSetIds(library, selected)).find(
              (item) => item.name === payload.name && item.setId === payload.id,
            )
            if (!preset) return send(response, { error: '模板不存在' }, 400)
            saveHints(project, { tags: preset.tags || [], note: preset.note || '' })
            return send(response, { ok: true })
          }
          return send(response, { error: 'unknown action' }, 400)
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/glossary/sets') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const project = resolve(payload.dir)
        const file = glossaryPath(project)
        const current = loadGlossary(file)
        const sets = Array.isArray(payload.sets) ? payload.sets.filter((id) => typeof id === 'string' && id) : []
        saveGlossary(file, { ...current, sets })
        return send(response, { ok: true, sets })
      }

      if (method === 'POST' && path === '/glossary/import') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const projectDir = resolve(payload.dir)
        try {
          let source = ''
          if (payload.from) source = await fetchGlossaryText(payload.from)
          else if (payload.path) source = readFileSync(payload.path, 'utf8')
          else if (payload.text) source = payload.text
          else return send(response, { error: '需要 text、path 或 from' }, 400)
          const parsed = fromCsv(source)
          const current = loadGlossary(glossaryPath(projectDir))
          const merged = mergeGlossary(current, parsed, { merge: payload.merge !== false })
          saveGlossary(glossaryPath(projectDir), merged.glossary)
          return send(response, { ok: true, summary: merged.summary })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/glossary/export') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const projectDir = resolve(payload.dir)
        const glossary = loadGlossary(glossaryPath(projectDir))
        const csv = toCsv(glossary)
        const out = join(projectDir, 'glossary.csv')
        writeTextAtomic(out, csv, { backups: 1 })
        return send(response, { ok: true, path: out, csv })
      }

      if (method === 'GET' && path === '/review/feedback') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        return send(response, { items: loadFeedback(resolve(dir)).items })
      }

      if (method === 'POST' && path === '/review/feedback') {
        const payload = await readBody(request)
        if (!payload.dir || !payload.batch || typeof payload.note !== 'string') {
          return send(response, { error: 'dir, batch and note are required' }, 400)
        }
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const entry = saveFeedback(resolve(payload.dir), { batch: payload.batch, range: payload.range, note: payload.note })
        return send(response, { ok: true, entry })
      }

      if (method === 'POST' && path === '/review/translate') {
        const payload = await readBody(request)
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const routeOptions = { provider: payload.provider, model: payload.model }
        try {
          const mode = payload.mode === 'proofread' ? 'proofread' : 'translate'
          if (payload.all) {
            const before = reviewStatus(dir)
            const total = before.remaining
            const job = startJob('translate', `翻译 ${basename(dir)}`, async (current) => {
              const progress = { done: 0 }
              const baseline = mode === 'proofread' ? 10 : 0
              const result = await translateRemaining(llm(), dir, {
                concurrency: Number(payload.concurrency) || 1,
                projectDir: dir,
                mode,
                overview: payload.overview === false ? false : undefined,
                ...routeOptions,
                signal: current.signal,
      onOverview: (pct, message) => current.report(Math.min(baseline, pct * 0.1), 'overview', message),
      onWarning: (message) => current.note(message),
      onProgress: (count, batch) => {
                  progress.done = count
                  const pct = total ? baseline + (100 - baseline) * (count / total) : 50
                  current.report(pct, 'translate', `${count}/${total} 批 · 第 ${batch} 句`)
                },
              })
              current.note(`translated ${result.batches.length} batch(es) with ${result.route}`)
              return { batches: result.batches, route: result.route, remaining: reviewStatus(dir).remaining }
            }, { projectDir: dir })
            return send(response, { jobId: job.id, total })
          }
          const route = await resolveRoute(llm(), { ...routeOptions, projectDir: dir })
          const result = await translateBatch(llm(), dir, {
            batch: payload.batch,
            route,
            mode,
            overview: payload.overview === false ? false : undefined,
          })
          return send(response, { ok: true, ...result })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'GET' && path === '/projects') {
        return send(response, { root: projectRoot, projects: listProjects(runtime.root, projectRoot) })
      }

      if (method === 'GET' && path === '/project') {
        const dir = url.searchParams.get('dir')
        if (!dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        return send(response, projectDetail(resolve(dir)))
      }

      const body = method === 'GET' ? {} : await readBody(request)

      if (method === 'POST' && path === '/install') {
        const target = runtimeFor(body.installDir || undefined)
        const job = target.install({ withModel: Boolean(body.withModel) })
        return send(response, { jobId: job.id, root: target.root })
      }

      if (method === 'POST' && path === '/transcribe') {
        if (!body.media) return send(response, { error: 'media is required' }, 400)
        const target = runtimeFor(body.installDir || undefined)
        if (!existsSync(body.media)) return send(response, { error: `找不到这个文件：${body.media}` }, 400)
        try {
          const mediaPath = resolve(body.media)
          rememberMedia(target, mediaPath)
          const job = target.transcribe({
            media: mediaPath,
            model: body.model,
            autoCleanup: body.autoCleanup,
            strongIsolation: body.strongIsolation,
            speakerCheck: body.speakerCheck,
          })
          return send(response, { jobId: job.id, projectDir: job.projectDir })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/project/audio') {
        const payload = body
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const freed = removeProjectAudio(resolve(payload.dir))
        if (freed === null) return send(response, { error: '这个项目没有音频文件' }, 400)
        return send(response, { ok: true, freed })
      }

      if (method === 'POST' && path === '/pin') {
        if (!body.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        const state = patchProject(runtime.root, resolve(body.dir), { pinned: Boolean(body.pinned) })
        return send(response, { ok: true, pinned: state.pinned })
      }

      if (method === 'POST' && path === '/restore') {
        if (!body.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        patchProject(runtime.root, resolve(body.dir), { hidden: false })
        return send(response, { ok: true })
      }

      if (method === 'POST' && path === '/delete') {
        if (!body.dir) return send(response, { error: 'dir is required' }, 400)
        const dir = resolve(body.dir)
        if (!inside(dir)) return send(response, { error: 'outside the project root' }, 400)
        if (dir === resolve(projectRoot)) return send(response, { error: 'refusing to delete the project root' }, 400)
        if (body.mode === 'files') {
          rmSync(dir, { recursive: true, force: true })
          forgetProject(runtime.root, dir)
          return send(response, { ok: true, mode: 'files', removed: dir })
        }
        if (body.mode === 'reference') {
          patchProject(runtime.root, dir, { hidden: true })
          return send(response, { ok: true, mode: 'reference', hidden: dir })
        }
        return send(response, { error: 'mode must be "reference" or "files"' }, 400)
      }

      if (method === 'POST' && path === '/import-cues') {
        if (!body.dir || !body.from) return send(response, { error: 'dir and from are required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        const source = resolve(body.from)
        if (!existsSync(source)) return send(response, { error: `cue file not found: ${source}` }, 400)
        const dir = resolve(body.dir)
        const target = join(dir, 'cues.json')
        let incoming
        try {
          incoming = JSON.parse(readFileSync(source, 'utf8'))
        } catch (error) {
          return send(response, { error: `字幕文件不是有效的 JSON：${String(error.message || error)}` }, 400)
        }
        if (!Array.isArray(incoming)) return send(response, { error: '字幕文件必须是 cue 数组' }, 400)
        const asr = readJsonFile(join(dir, 'asr.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果（asr.json）' }, 400)
        const check = validateCues(incoming, asr.fragments.length, { requireFull: false })
        if (!check.ok) {
          return send(response, { error: '导入的字幕内容校验失败', details: describeCoverageErrors(check.errors) }, 400)
        }
        if (Object.prototype.hasOwnProperty.call(body, 'baseRevision')) {
          const current = readJsonFile(target)
          const currentRevision = Array.isArray(current) ? cuesFingerprint(current) : null
          if (currentRevision !== body.baseRevision) {
            return send(response, { error: '字幕已被其他操作修改，请重新打开项目后再导入', code: 'CUES_CHANGED' }, 409)
          }
        }
        writeJsonAtomic(target, incoming, { indent: 1, backups: 3 })
        return send(response, { ok: true, target, count: incoming.length, revision: cuesFingerprint(incoming) })
      }

      if (method === 'POST' && path === '/save-cues') {
        if (!body.dir || !Array.isArray(body.cues)) return send(response, { error: 'dir and cues are required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(body.dir)
        const target = join(dir, 'cues.json')
        const clean = body.cues.map((cue) => {
          const out = { from: Number(cue.from), to: Number(cue.to), jp: String(cue.jp ?? ''), zh: String(cue.zh ?? '') }
          if (cue.skip === true) out.skip = true
          const start = Number(cue.start)
          const end = Number(cue.end)
          if (Number.isFinite(start)) out.start = Math.max(0, +start.toFixed(3))
          if (Number.isFinite(end)) out.end = Math.max(0, +end.toFixed(3))
          if (out.start !== undefined && out.end !== undefined && out.end <= out.start) {
            out.end = +(out.start + 0.2).toFixed(3)
          }
          return out
        })
        const asr = readJsonFile(join(dir, 'asr.json'))
        if (asr && Array.isArray(asr.fragments)) {
          const check = validateCues(clean, asr.fragments.length, { requireFull: false })
          if (!check.ok) {
            return send(response, { error: '保存的字幕内容校验失败', details: describeCoverageErrors(check.errors) }, 400)
          }
        }
        if (Object.prototype.hasOwnProperty.call(body, 'baseRevision')) {
          const current = readJsonFile(target)
          const currentRevision = Array.isArray(current) ? cuesFingerprint(current) : null
          if (currentRevision !== body.baseRevision) {
            return send(response, { error: '字幕已被其他操作修改，请重新打开项目后再保存', code: 'CUES_CHANGED' }, 409)
          }
        }
        writeJsonAtomic(target, clean, { indent: 1, backups: 3 })
        return send(response, { ok: true, count: clean.length, revision: cuesFingerprint(clean) })
      }

      if (method === 'POST' && path === '/review/merge') {
        const payload = body
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const asr = readJsonFile(join(dir, 'asr.json'))
        const cues = readJsonFile(join(dir, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果（asr.json）' }, 400)
        if (!Array.isArray(cues) || cues.length === 0) return send(response, { error: '还没有字幕内容，请先翻译' }, 400)
        const result = mergeShortCues(cues, asr.fragments, payload)
  const trimmed = trimQuietCues(result.cues, asr.fragments)
  result.cues = trimmed.cues
        const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
        if (!check.ok) {
          return send(response, { error: '合并后字幕不连续', details: describeCoverageErrors(check.errors) }, 400)
        }
        writeJsonAtomic(join(dir, 'cues.json'), result.cues, { indent: 1, backups: 3 })
        return send(response, { ok: true, before: cues.length, after: result.cues.length, merged: result.merged, trimmed: trimmed.trimmed })
      }

      if (method === 'POST' && path === '/review/split') {
        const payload = body
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const asr = readJsonFile(join(dir, 'asr.json'))
        const cues = readJsonFile(join(dir, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果（asr.json）' }, 400)
        if (!Array.isArray(cues) || cues.length === 0) return send(response, { error: '还没有字幕内容，请先翻译' }, 400)
        const result = splitLongCues(cues, asr.fragments, payload)
        const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
        if (!check.ok) {
          return send(response, { error: '拆分后字幕不连续', details: describeCoverageErrors(check.errors) }, 400)
        }
        writeJsonAtomic(join(dir, 'cues.json'), result.cues, { indent: 1, backups: 3 })
        return send(response, { ok: true, before: cues.length, after: result.cues.length, split: result.split })
      }

      if (method === 'POST' && path === '/review/resplit') {
        const payload = body
        if (!payload.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(payload.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(payload.dir)
        const asr = readJsonFile(join(dir, 'asr.json'))
        const cues = readJsonFile(join(dir, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果（asr.json）' }, 400)
        if (!Array.isArray(cues) || cues.length === 0) return send(response, { error: '还没有字幕内容，请先翻译' }, 400)
        const job = startJob('resplit', `智能拆分 ${basename(dir)}`, async (current) => {
          const baseRevision = cuesFingerprint(cues)
          const route = await resolveRoute(llm(), { provider: payload.provider, model: payload.model, projectDir: dir })
          const speakerChanges = asr.diagnostics && asr.diagnostics.cleanup
            ? asr.diagnostics.cleanup.speakerChanges
            : []
          const result = await resplitAll(llm(), cues, asr.fragments, {
            route,
            speakerChanges: Array.isArray(speakerChanges) ? speakerChanges : [],
            signal: current.signal,
            onProgress: (done, total) => current.report(total ? (done / total) * 100 : 0, 'resplit', `第 ${done}/${total} 条`),
          })
          if (current.signal.aborted) throw new Error('已取消')
          const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
          if (!check.ok) throw new Error('拆分后字幕不连续：' + check.errors.slice(0, 3).join('；'))
          const latest = readJsonFile(join(dir, 'cues.json'))
          if (!Array.isArray(latest) || cuesFingerprint(latest) !== baseRevision) {
            throw new Error('字幕在处理期间已被修改，已取消写回；请重新打开项目后再试')
          }
          writeJsonAtomic(join(dir, 'cues.json'), result.cues, { indent: 1, backups: 3 })
          return { split: result.split, failed: result.failed, cues: result.cues.length, lastError: result.lastError, revision: cuesFingerprint(result.cues) }
        }, { projectDir: dir })
        return send(response, { jobId: job.id })
      }

      if (method === 'POST' && path === '/review/apply') {
        if (!body.dir || !body.batch || typeof body.lines !== 'string') {
          return send(response, { error: 'dir, batch and lines are required' }, 400)
        }
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        try {
          return send(response, applyBatch(resolve(body.dir), { batch: body.batch, lines: body.lines, allowEmpty: Boolean(body.allowEmpty) }))
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/export') {
        if (!body.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(body.dir)
        const asr = readJsonFile(join(dir, 'asr.json'))
        const cues = readJsonFile(join(dir, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: '项目里没有识别结果（asr.json）' }, 400)
        if (!Array.isArray(cues)) return send(response, { error: '还没有字幕内容，请先翻译' }, 400)
        const check = validateCues(cues, asr.fragments.length)
        if (!check.ok) return send(response, { error: '字幕内容不完整', details: describeCoverageErrors(check.errors) }, 400)
        const rows = buildRows(asr.fragments, cues, { minDuration: 1.2, maxDuration: 9 })
        const meta = readJsonFile(join(dir, 'meta.json')) || {}
    let out = join(dir, srtFileName(meta, dir))
    let backup = null
    if (body.location === 'video') {
      const media = typeof meta.media === 'string' ? meta.media : ''
      if (!media) return send(response, { error: '这个项目没有记录视频路径' }, 400)
      const videoDir = dirname(media)
      if (!existsSync(videoDir)) return send(response, { error: '视频所在目录不存在：' + videoDir }, 400)
      out = join(videoDir, basename(media, extname(media)) + '.srt')
      backup = makeRoom(out)
    }
        writeTextAtomic(out, '\uFEFF' + toSrt(rows), { backups: 1 })
    return send(response, { ok: true, out, backup, stats: cueStats(rows) })
      }

      if (method === 'POST' && path === '/runtime/probe') {
        try {
          const sources = await chooseSources(runtime.L)
          return send(response, { ok: true, sources })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/runtime/remove') {
        if (!body.component) return send(response, { error: 'component is required' }, 400)
        try {
          return send(response, { ok: true, components: runtime.removeComponent(body.component) })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/runtime/use-path') {
        if (!body.component || !body.path) return send(response, { error: 'component and path are required' }, 400)
        try {
          return send(response, { ok: true, components: runtime.usePath(body.component, body.path) })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/runtime/clear-path') {
        if (!body.component) return send(response, { error: 'component is required' }, 400)
        return send(response, { ok: true, components: runtime.clearPathOverride(body.component) })
      }

      if (method === 'POST' && path === '/runtime/migrate') {
        if (!body.target) return send(response, { error: 'target is required' }, 400)
        const running = listJobs().find((job) => job.status === 'running')
        if (running) return send(response, { error: '还有任务在执行，等它结束再迁移' }, 409)
        try {
          const root = runtime.migrate(body.target)
          return send(response, { ok: true, root })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
      }

      if (method === 'POST' && path === '/debug') {
        try {
          const file = join(runtime.root, 'logs', 'client.log')
          mkdirSync(join(runtime.root, 'logs'), { recursive: true })
          appendFileSync(file, `${new Date().toISOString()} ${String(body.msg).slice(0, 400)}\n`, 'utf8')
        } catch {
          // diagnostics must never break the panel
        }
        return send(response, { ok: true })
      }

      return send(response, { error: `unknown endpoint ${path}` }, 404)
    } catch (error) {
      return send(response, { error: String((error && error.message) || error) }, 500)
    }
  }

  return ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler })
}
