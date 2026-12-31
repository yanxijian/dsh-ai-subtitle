import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { writeJsonAtomic } from './atomic.js'
import { DEFAULT_MODEL, hfEnv, installRuntime, run } from './installer.js'
import { defaultProjectsDir, ensureDirs, layout, packageDir, readState, resolveDefaultRoot, writePointer, writeState } from './paths.js'
import { transcribeMessage } from './messages.js'
import { loadRegistry, saveRegistry } from './registry.js'
import { startJob } from './jobs.js'

const STAMP = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const MARKER = 'runtime.json'
const MANAGED_BY = 'dsh-ai-subtitle'
const activeMutations = new Map()

function rootKey(root) {
  const normalized = resolve(String(root || ''))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function assertRuntimeIdle(root) {
  const active = activeMutations.get(rootKey(root))
  if (active) throw new Error('该运行时目录正在执行其他安装或修复任务，请等待完成或取消后再试')
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Rebase a path only when it is the old root or a descendant of it. */
export function rebasePath(value, fromRoot, toRoot) {
  if (typeof value !== 'string' || !value || !isAbsolute(value)) return value
  const source = resolve(fromRoot)
  const dest = resolve(toRoot)
  const rel = relative(source, resolve(value))
  if (rel === '') return dest
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return value
  return join(dest, rel)
}

function rebaseEmbeddedRoots(text, fromRoot, toRoot) {
  const source = resolve(fromRoot).replace(/[\\/]+$/, '')
  if (!source) return text
  const pattern = source.split(/[\\/]+/).map(escapeRegExp).join('[\\\\/]+')
  const expression = new RegExp(`${pattern}(?=$|[\\\\/\\s"'])`, process.platform === 'win32' ? 'gi' : 'g')
  return text.replace(expression, () => resolve(toRoot))
}

/** Rewrite path-bearing pyvenv.cfg values while preserving all other lines. */
export function rebasePyvenvConfig(text, fromRoot, toRoot) {
  return String(text).replace(/[^\r\n]+/g, (line) => {
    const match = /^(\s*([^=]+?)\s*=\s*)(.*)$/.exec(line)
    if (!match) return line
    const key = match[2].trim().toLowerCase()
    if (key === 'home' || key === 'executable') return match[1] + rebasePath(match[3].trim(), fromRoot, toRoot)
    if (key === 'command') return match[1] + rebaseEmbeddedRoots(match[3], fromRoot, toRoot)
    return line
  })
}

/** Rebase runtime-managed paths in persisted state; external paths stay untouched. */
export function rebaseStatePaths(state, fromRoot, toRoot) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state
  const next = { ...state }
  if (typeof next.projectsDir === 'string') next.projectsDir = rebasePath(next.projectsDir, fromRoot, toRoot)
  if (next.overrides && typeof next.overrides === 'object' && !Array.isArray(next.overrides)) {
    next.overrides = Object.fromEntries(
      Object.entries(next.overrides).map(([name, value]) => [name, rebasePath(value, fromRoot, toRoot)]),
    )
  }
  if (typeof next.lastProject === 'string' && next.lastProject) {
    const absolute = isAbsolute(next.lastProject) ? next.lastProject : resolve(fromRoot, next.lastProject)
    const moved = rebasePath(absolute, fromRoot, toRoot)
    next.lastProject = isAbsolute(next.lastProject) ? moved : relative(resolve(toRoot), resolve(moved))
  }
  return next
}

export function rebaseRegistryProjects(registry, fromRoot, toRoot) {
  const projects = {}
  for (const [dir, value] of Object.entries((registry && registry.projects) || {})) {
    projects[rebasePath(dir, fromRoot, toRoot)] = value
  }
  return { version: 1, projects }
}

/** Components in display order: general-purpose tooling first. */
const ORDER = ['python', 'python-venv', 'ffmpeg', 'torch', 'transformers', 'model-cache']

const LABELS = {
  python: 'Python',
  'python-venv': 'Python venv',
  ffmpeg: 'ffmpeg',
  torch: 'PyTorch',
  transformers: 'transformers',
  'model-cache': 'Whisper 模型',
}

function slugify(text) {
  return String(text)
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'project'
}

/**
 * Find the newest unfinished project for the same media whose worker left a
 * checkpoint. The worker validates the checkpoint signature itself; the
 * source.json sidecar prevents resuming a different file with the same name.
 */
export function findResumableProject(projectsRoot, media) {
  if (!projectsRoot || !existsSync(projectsRoot)) return ''
  const source = resolve(media)
  const samePath = (left, right) => {
    const a = resolve(left)
    const b = resolve(right)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }
  const prefix = slugify(basename(source)) + '-'
  let best = ''
  for (const name of readdirSync(projectsRoot)) {
    if (!name.startsWith(prefix)) continue
    const dir = join(projectsRoot, name)
    try {
      if (!statSync(dir).isDirectory()) continue
      if (existsSync(join(dir, 'asr.json'))) continue
      if (!existsSync(join(dir, 'audio.wav'))) continue
      if (!existsSync(join(dir, 'asr.json.checkpoint.json'))) continue
      const sidecar = JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8'))
      if (typeof sidecar.media !== 'string' || !samePath(sidecar.media, source)) continue
      if (!best || name > best) best = name
    } catch {
      // a half-created or unrelated folder is not a resume candidate
    }
  }
  return best ? join(projectsRoot, best) : ''
}

function secondsToClock(value) {
  const total = Math.max(0, value)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = Math.floor(total % 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

const whichCache = new Map()
const WHICH_TTL = 60_000

/**
 * `where` spawns a process and blocks the Host event loop, so the answer is
 * cached: /status is polled and must never stall the UI thread.
 */
function which(exe) {
  const now = Date.now()
  const cached = whichCache.get(exe)
  if (cached && now - cached.at < WHICH_TTL) return cached.path
  let found
  try {
    const out = execFileSync('where', [exe], { encoding: 'utf8', timeout: 4000, windowsHide: true })
    found = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0]
  } catch {
    found = undefined
  }
  whichCache.set(exe, { path: found, at: now })
  return found
}

function applyOverrides(L, state) {
  const overrides = (state && state.overrides) || {}
  if (overrides.ffmpeg) {
    L.ffmpeg = join(overrides.ffmpeg, 'ffmpeg.exe')
    L.ffprobe = join(overrides.ffmpeg, 'ffprobe.exe')
  }
  if (overrides.python) {
    L.pythonExe = join(overrides.python, 'python.exe')
  }
  if (overrides['python-venv']) {
    L.venv = overrides['python-venv']
    L.venvPython = join(overrides['python-venv'], 'Scripts', 'python.exe')
    L.venvLib = join(overrides['python-venv'], 'Lib', 'site-packages')
  }
}

/** An explicit setting wins; an existing legacy folder is kept; new installs use Documents. */
function resolveProjectsDir(state, root) {
  if (state && typeof state.projectsDir === 'string' && state.projectsDir) return state.projectsDir
  const legacy = join(root, 'projects')
  try {
    if (existsSync(legacy) && readdirSync(legacy).length > 0) return legacy
  } catch {
    // unreadable legacy folder: fall back to the default
  }
  return defaultProjectsDir()
}

export class Runtime {
  constructor(installDir) {
    const root = installDir || process.env.DSH_SUBTITLE_DIR || resolveDefaultRoot()
    this.L = layout(root)
    const state = readState(this.L)
    applyOverrides(this.L, state)
    this.L.projects = resolveProjectsDir(state, this.L.root)
    ensureDirs(this.L)
    this.adopt()
  }

  get root() {
    return this.L.root
  }

  get projectRoot() {
    return this.L.projects
  }

  /** Persist a new projects directory; callers move existing projects themselves. */
  setProjectsDir(dir) {
    this.L.projects = dir
    ensureDirs(this.L)
    writeState(this.L, { projectsDir: dir })
  }

  /** A runtime is ours when it carries the marker, or was installed by this plugin. */
  ownsRuntime() {
    if (existsSync(join(this.L.root, MARKER))) return true
    const state = readState(this.L)
    return Boolean(state.installedAt)
  }

  adopt() {
    const marker = join(this.L.root, MARKER)
    if (existsSync(marker) || !this.ownsRuntime()) return
    writeFileSync(
      marker,
      JSON.stringify({ managedBy: MANAGED_BY, schema: 1, adoptedAt: new Date().toISOString() }, null, 1),
      'utf8',
    )
  }

  components() {
    const L = this.L
    const state = readState(L)
    const overrides = state.overrides || {}
    const owns = this.ownsRuntime()
    const externalPython = which('python')
    const externalFfmpeg = which('ffmpeg')

    const describe = (name, managedPath, overridePath, fallbackPath) => {
      let status = 'missing'
      let path = managedPath
      if (overridePath) {
        status = existsSync(overridePath) ? 'external' : 'missing'
        path = overridePath
      } else if (managedPath && existsSync(managedPath)) {
        status = owns ? 'managed' : 'external'
      } else if (fallbackPath) {
        status = 'external'
        path = fallbackPath
      }
      return {
        name,
        label: LABELS[name] || name,
        status,
        path: path || '',
        removable: status === 'managed',
        hasOverride: Boolean(overridePath),
        backend: state.backend,
      }
    }

    const managedVenvLib = join(layout(this.L.root).venv, 'Lib', 'site-packages')
    const overrideVenvLib = overrides['python-venv'] && join(overrides['python-venv'], 'Lib', 'site-packages')
    const list = [
      describe('python', L.pythonExe, overrides.python && join(overrides.python, 'python.exe'), externalPython),
      describe('python-venv', L.venvPython, overrides['python-venv'] && join(overrides['python-venv'], 'Scripts', 'python.exe'), undefined),
      describe('ffmpeg', L.ffmpeg, overrides.ffmpeg && join(overrides.ffmpeg, 'ffmpeg.exe'), externalFfmpeg),
      describe('torch', join(managedVenvLib, 'torch'), overrideVenvLib && join(overrideVenvLib, 'torch'), undefined),
      describe('transformers', join(managedVenvLib, 'transformers'), overrideVenvLib && join(overrideVenvLib, 'transformers'), undefined),
      describe('model-cache', join(L.models, 'hub'), undefined, undefined),
    ]
    return list.sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name))
  }

  ready(components = this.components()) {
    const byName = Object.fromEntries(components.map((component) => [component.name, component.status]))
    return ['ffmpeg', 'python-venv', 'torch', 'transformers'].every((name) => byName[name] !== 'missing')
  }

  backend() {
    return 'torch'
  }

  get modelName() {
    return DEFAULT_MODEL
  }

  statusText() {
    const L = this.L
    const state = readState(L)
    const lines = [
      `install dir: ${L.root}`,
      `managed by this plugin: ${this.ownsRuntime() ? 'yes' : 'no'}`,
      `ready: ${this.ready() ? 'yes' : 'no'}`,
      `backend: ${state.backend || 'torch'}`,
      `default model: ${DEFAULT_MODEL}`,
      'components:',
    ]
    for (const component of this.components()) {
      const tag = component.status === 'managed' ? 'ours' : component.status === 'external' ? 'external' : 'missing'
      lines.push(`  [${component.status === 'missing' ? ' ' : 'x'}] ${component.name} (${tag}) ${component.path}`)
    }
    if (state.installedAt) lines.push(`installed at: ${state.installedAt}`)
    if (state.torchProbe) lines.push(`torch probe: ${state.torchProbe}`)
    if (state.torchBackend || state.device) lines.push(`torch backend: ${state.torchBackend || 'unknown'} (${state.device || 'unknown device'})`)
    if (state.recipe) {
      const { python, torch, transformers, numpy } = state.recipe
      lines.push(`recipe: CPython ${python?.version || '?'}, torch ${torch?.version || '?'} ${torch?.backend || ''}, transformers ${transformers || '?'}, numpy ${numpy || '?'}`)
    }
    if (state.lastProject) lines.push(`last project: ${state.lastProject}`)
    return lines.join('\n')
  }

  install(options = {}, installer = installRuntime) {
    assertRuntimeIdle(this.root)
    const key = rootKey(this.root)
    const lock = { kind: 'install', jobId: '' }
    activeMutations.set(key, lock)
    let job
    try {
      job = startJob('install', `install runtime at ${this.root}`, (current) =>
        installer(this.L, { ...options, model: options.model || DEFAULT_MODEL }, current, current.signal),
      { root: this.root })
      lock.jobId = job.id
    } catch (error) {
      activeMutations.delete(key)
      throw error
    }
    const release = () => {
      if (activeMutations.get(key) === lock) activeMutations.delete(key)
    }
    job.promise.then(release, release)
    return job
  }

  removeComponent(name) {
    assertRuntimeIdle(this.root)
    const component = this.components().find((item) => item.name === name)
    if (!component) throw new Error(`unknown component: ${name}`)
    if (component.status !== 'managed') throw new Error('只能删除本插件安装的组件（外部来源不受影响）')
    const managed = layout(this.L.root)
    const drop = (target) => {
      if (target) rmSync(target, { recursive: true, force: true })
    }
    if (name === 'ffmpeg') {
      drop(managed.ffmpeg)
      drop(managed.ffprobe)
    } else if (name === 'python') {
      drop(managed.pythonDir)
      drop(managed.venv)
    } else if (name === 'python-venv') {
      drop(managed.venv)
    } else if (name === 'torch' || name === 'transformers') {
      if (existsSync(managed.venvLib)) {
        const prefixes = name === 'torch'
          ? ['torch', 'nvidia', 'ctranslate2']
          : ['transformers', 'tokenizers', 'huggingface', 'safetensors', 'sentencepiece']
        for (const entry of readdirSync(managed.venvLib)) {
          if (prefixes.some((prefix) => entry.toLowerCase().startsWith(prefix))) drop(join(managed.venvLib, entry))
        }
      }
    } else if (name === 'model-cache') {
      drop(managed.models)
    }
    return this.components()
  }

  usePath(name, dir) {
    assertRuntimeIdle(this.root)
    if (!['ffmpeg', 'python', 'python-venv'].includes(name)) throw new Error(`路径覆盖不支持 ${name}`)
    const target = resolve(dir)
    const required = name === 'ffmpeg' ? join(target, 'ffmpeg.exe') : name === 'python' ? join(target, 'python.exe') : join(target, 'Scripts', 'python.exe')
    if (!existsSync(required)) throw new Error(`该目录下找不到 ${basename(required)}`)
    if (name === 'ffmpeg' && !existsSync(join(target, 'ffprobe.exe'))) throw new Error('该目录下找不到 ffprobe.exe')
    const state = readState(this.L)
    const overrides = { ...(state.overrides || {}), [name]: target }
    writeState(this.L, { overrides })
    this.L = layout(this.L.root)
    applyOverrides(this.L, { overrides })
    this.L.projects = resolveProjectsDir(readState(this.L), this.L.root)
    return this.components()
  }

  clearPathOverride(name) {
    assertRuntimeIdle(this.root)
    const state = readState(this.L)
    const overrides = { ...(state.overrides || {}) }
    delete overrides[name]
    writeState(this.L, { overrides })
    this.L = layout(this.L.root)
    applyOverrides(this.L, { overrides })
    this.L.projects = resolveProjectsDir(readState(this.L), this.L.root)
    return this.components()
  }

  /** Move the whole runtime; refused unless this plugin owns the directory. */
  migrate(target, options = {}) {
    assertRuntimeIdle(this.root)
    if (!this.ownsRuntime()) throw new Error('这个目录不是本插件安装的运行时，不能迁移')
    const source = resolve(this.root)
    const dest = resolve(target)
    if (dest === source) throw new Error('目标目录与当前目录相同')
    if (dest.startsWith(source + sep) || source.startsWith(dest + sep)) {
      throw new Error('目标目录不能是当前目录的子目录或父目录')
    }
    if (existsSync(dest) && readdirSync(dest).length > 0) throw new Error('目标目录必须为空或不存在')

    mkdirSync(dirname(dest), { recursive: true })
    try {
      renameSync(source, dest)
    } catch {
      cpSync(source, dest, { recursive: true })
      rmSync(source, { recursive: true, force: true })
    }

    const movedLayout = layout(dest)
    saveRegistry(dest, rebaseRegistryProjects(loadRegistry(dest), source, dest))

    const pyvenv = join(movedLayout.venv, 'pyvenv.cfg')
    if (existsSync(pyvenv)) {
      const before = readFileSync(pyvenv, 'utf8')
      const after = rebasePyvenvConfig(before, source, dest)
      if (after !== before) writeFileSync(pyvenv, after, 'utf8')
    }
    if (existsSync(movedLayout.state)) {
      writeState(movedLayout, rebaseStatePaths(readState(movedLayout), source, dest))
    }

    if (options.updatePointer !== false) writePointer(dest)
    this.L = movedLayout
    const state = readState(this.L)
    applyOverrides(this.L, state)
    this.L.projects = resolveProjectsDir(state, dest)
    ensureDirs(this.L)
    return dest
  }

  transcribe({ media, model, language = 'ja', device = 'cuda', autoCleanup = true, strongIsolation = true, speakerCheck = true }) {
    const L = this.L
    const mediaPath = resolve(media)
    if (!existsSync(mediaPath)) throw new Error(`media not found: ${mediaPath}`)
    if (!this.ready()) throw new Error(`runtime is not installed yet; run subtitle_install for ${L.root} first`)
    const resumed = findResumableProject(L.projects, mediaPath)
    const projectDir = resumed || join(L.projects, `${slugify(basename(mediaPath))}-${STAMP()}`)
    if (!resumed) {
      mkdirSync(projectDir, { recursive: true })
      writeJsonAtomic(join(projectDir, 'source.json'), { media: mediaPath, createdAt: new Date().toISOString() }, { indent: 2, backups: 0 })
    }

    return startJob('transcribe', basename(media), async (job) => {
      const wav = join(projectDir, 'audio.wav')
      const asrPath = join(projectDir, 'asr.json')
      if (resumed) job.note('resuming an unfinished transcription from its checkpoint')

      job.report(2, 'probe', transcribeMessage('reading duration'))
      const probe = await run(L.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mediaPath], { signal: job.signal })
      const duration = Number((probe.stdout || '0').trim()) || 0
      job.note(`duration ${secondsToClock(duration)}`)

      if (resumed && existsSync(wav) && statSync(wav).size > 44) {
        job.report(20, 'audio', transcribeMessage('reusing the extracted audio'))
        job.note('reusing previously extracted 16 kHz audio')
      } else {
        job.report(4, 'audio', transcribeMessage('extracting 16 kHz mono wav'))
      let lastPct = 4
      const ffmpeg = await run(
        L.ffmpeg,
        ['-hide_banner', '-y', '-i', mediaPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav],
        {
          signal: job.signal,
          onLine: (line) => {
            const match = /time=(\d+):(\d+):(\d+\.\d+)/.exec(line)
            if (match && duration > 0) {
              const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
              const pct = 4 + (seconds / duration) * 16
              if (pct - lastPct > 1) {
                lastPct = pct
                job.report(pct, 'audio', secondsToClock(seconds))
              }
            }
          },
        },
      )
      if (ffmpeg.code !== 0) throw new Error(`ffmpeg failed: ${ffmpeg.stderr.slice(-500)}`)
      }

      job.report(21, 'asr', transcribeMessage('loading model'))
      const worker = join(packageDir(), 'python', 'worker.py')
      const workerArgs = [
        worker, 'transcribe',
        '--audio', wav,
        '--out', asrPath,
        '--model', model || DEFAULT_MODEL,
        '--language', language,
        '--device', device,
      ]
      if (autoCleanup === false) workerArgs.push('--no-auto-cleanup')
      if (autoCleanup !== false && strongIsolation === false) workerArgs.push('--no-strong-isolation')
      if (speakerCheck === false) workerArgs.push('--no-speaker-check')
      const child = run(
        L.venvPython,
        workerArgs,
        {
          env: hfEnv(L),
          signal: job.signal,
          onLine: (line) => {
            if (line.startsWith('{')) {
              try {
                const event = JSON.parse(line)
                if (event.type === 'stage') job.report(22 + (event.pct || 0) * 0.7, 'asr', transcribeMessage(event.msg))
                else if (event.type === 'progress') job.report(22 + (event.pct || 0) * 0.7, 'asr', transcribeMessage(event.msg))
                else if (event.type === 'info') job.note(event.msg)
              } catch {
                job.note(line)
              }
            } else {
              job.note(line)
            }
          },
        },
      )
      const result = await child
      if (result.code !== 0) throw new Error(`worker failed: ${(result.stderr || '').slice(-800)}`)

      job.report(95, 'post', transcribeMessage('reading fragments'))
      const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
      const fragments = asr.fragments || []
      writeJsonAtomic(
        join(projectDir, 'meta.json'),
        { media: mediaPath, duration, model: asr.model, device: asr.device, createdAt: new Date().toISOString() },
        { indent: 2, backups: 1 },
      )
      writeState(L, { lastProject: relative(L.root, projectDir) })
      job.report(100, 'done', '')

      const chars = fragments.reduce((sum, f) => sum + (f.text || '').length, 0)
      const cleanup = (asr.diagnostics && asr.diagnostics.cleanup) || {}
      const merged = Array.isArray(cleanup.overlapMerges) ? cleanup.overlapMerges.length : 0
      const removed = Array.isArray(cleanup.autoRemoved)
        ? cleanup.autoRemoved.reduce((sum, item) => sum + (Array.isArray(item.indices) ? item.indices.length : 1), 0)
        : 0
      const speakers = Array.isArray(cleanup.speakerChanges) ? cleanup.speakerChanges.length : 0
      return [
        `project: ${projectDir}`,
        `fragments: ${fragments.length}`,
        `model: ${asr.model} (${asr.device})`,
        `duration: ${secondsToClock(duration)}`,
        `chars: ${chars}`,
        `cleanup: ${merged} overlap fragment(s) merged, ${removed} hallucination fragment(s) removed, ${speakers} speaker candidate(s)`,
        `asr.json: ${asrPath}`,
      ].join('\n')
    }, { projectDir })
  }

  /**
   * Re-listen the suspicious spans from an existing transcription. The helper
   * only writes candidate hypotheses; it never edits asr.json or cues.json.
   */
  async auditCandidates(projectDir, options = {}) {
    const audio = join(projectDir, 'audio.wav')
    const asrPath = join(projectDir, 'asr.json')
    if (!existsSync(audio)) throw new Error(`找不到项目里的 audio.wav：${audio}`)
    if (!existsSync(asrPath)) throw new Error(`找不到项目里的 asr.json：${asrPath}`)
    const script = join(packageDir(), 'python', 'audit.py')
    const out = join(projectDir, 'recognition-audit.json')
    const result = await run(
      this.L.venvPython,
      [
        script, 'audit',
        '--audio', audio,
        '--asr', asrPath,
        '--out', out,
        '--model', options.model || DEFAULT_MODEL,
        '--language', options.language || 'ja',
        '--device', options.device || 'cuda',
        '--max-suspects', String(Math.max(1, Math.min(60, Number(options.maxSuspects) || 24))),
      ],
      { env: hfEnv(this.L), signal: options.signal, onLine: options.onLine },
    )
    if (result.code !== 0) throw new Error(`audio audit failed: ${(result.stderr || '').slice(-800)}`)
    return { path: out, stdout: result.stdout || '' }
  }
}
