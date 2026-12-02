import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { cancelJob, getJob, listJobs, describeJob } from './jobs.js'
import { DEFAULT_MODEL } from './installer.js'
import { buildRows, cueStats, deriveCueTimes, toSrt, validateCues } from './cues.js'
import { forgetProject, loadRegistry, patchProject } from './registry.js'
import { chooseSources, sourcesFromState } from './sources.js'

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

const projectCache = new Map()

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

function listProjects(root) {
  const projectRoot = join(root, 'projects')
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
    const srtPath = join(dir, 'subtitles.srt')
    const stamp = `${fileStamp(metaPath)}|${fileStamp(asrPath)}|${fileStamp(cuesPath)}|${fileStamp(srtPath)}`
    const cached = projectCache.get(dir)
    let info
    if (cached && cached.stamp === stamp) {
      info = cached.info
    } else {
      const meta = readJsonFile(metaPath)
      const asr = readJsonFile(asrPath)
      const cues = readJsonFile(cuesPath)
      info = {
        media: (meta && meta.media) || '',
        duration: (meta && meta.duration) || 0,
        fragments: asr && Array.isArray(asr.fragments) ? asr.fragments.length : 0,
        cues: Array.isArray(cues) ? cues.length : 0,
        srt: existsSync(srtPath),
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
  if (!asr || !Array.isArray(asr.fragments)) return { error: 'asr.json missing in this project' }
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
      errors: ['cues.json 还没有生成'],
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
    errors: check.errors,
  }
}

/**
 * Local JSON API for the studio panel. Registered as a handler route because the
 * panel needs POST for install, transcribe, import, save and export.
 */
export function registerApi(ctx, runtimeFor) {
  const handler = async (request, response) => {
    const url = new URL(request.url || '/', 'http://local')
    const path = url.pathname.slice(PREFIX.length) || '/'
    const runtime = runtimeFor(url.searchParams.get('installDir') || undefined)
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

      if (method === 'GET' && path === '/projects') {
        return send(response, { root: projectRoot, projects: listProjects(runtime.root) })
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
        if (!existsSync(body.media)) return send(response, { error: `media not found: ${body.media}` }, 400)
        try {
          const job = target.transcribe({ media: resolve(body.media), model: body.model })
          return send(response, { jobId: job.id, projectDir: job.projectDir })
        } catch (error) {
          return send(response, { error: String(error.message || error) }, 400)
        }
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
        const target = join(resolve(body.dir), 'cues.json')
        copyFileSync(source, target)
        return send(response, { ok: true, target })
      }

      if (method === 'POST' && path === '/save-cues') {
        if (!body.dir || !Array.isArray(body.cues)) return send(response, { error: 'dir and cues are required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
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
        const target = join(resolve(body.dir), 'cues.json')
        writeFileSync(target, JSON.stringify(clean, null, 1), 'utf8')
        return send(response, { ok: true, count: clean.length })
      }

      if (method === 'POST' && path === '/export') {
        if (!body.dir) return send(response, { error: 'dir is required' }, 400)
        if (!inside(body.dir)) return send(response, { error: 'outside the project root' }, 400)
        const dir = resolve(body.dir)
        const asr = readJsonFile(join(dir, 'asr.json'))
        const cues = readJsonFile(join(dir, 'cues.json'))
        if (!asr || !Array.isArray(asr.fragments)) return send(response, { error: 'asr.json missing' }, 400)
        if (!Array.isArray(cues)) return send(response, { error: 'cues.json missing' }, 400)
        const check = validateCues(cues, asr.fragments.length)
        if (!check.ok) return send(response, { error: 'cue coverage failed', details: check.errors }, 400)
        const rows = buildRows(asr.fragments, cues, { minDuration: 1.2, maxDuration: 9 })
        const out = join(dir, 'subtitles.srt')
        writeFileSync(out, '\uFEFF' + toSrt(rows), 'utf8')
        return send(response, { ok: true, out, stats: cueStats(rows) })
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

