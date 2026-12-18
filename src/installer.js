import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { download } from './download.js'
import { FFMPEG_GYAN, FFMPEG_NPM, FFPROBE_NPM, PY_HUAWEI, PY_PYTHON, chooseSources, hfEndpoint, pypiIndexes } from './sources.js'
import { ensureDirs, readState, writeState } from './paths.js'
import { abortError, isAbortError, throwIfAborted } from './jobs.js'

const PY_VERSION = '3.12.10'
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128'

export const DEFAULT_MODEL = 'kotoba-tech/kotoba-whisper-v2.0'

function terminateTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') {
    try {
      child.kill('SIGKILL')
    } catch {
      // the process may already be gone
    }
    return
  }
  let killer
  try {
    killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch {
    child.kill()
    return
  }
  killer.on('error', () => {
    try {
      child.kill()
    } catch {
      // the process may already be gone
    }
  })
  killer.on('exit', (code) => {
    if (code !== 0 && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // the process may already be gone
      }
    }
  })
}

export function run(command, args, options = {}) {
  const signal = options.signal
  if (signal && signal.aborted) return Promise.reject(abortError(signal))

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let aborted = false
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const onAbort = () => {
      aborted = true
      terminateTree(child)
    }
    child.stdout.on('data', (chunk) => {
      const value = String(chunk)
      stdout += value
      if (options.onLine) for (const line of value.split(/\r?\n/)) if (line.trim()) options.onLine(line.trim())
    })
    child.stderr.on('data', (chunk) => {
      const value = String(chunk)
      stderr += value
      if (options.onLine) for (const line of value.split(/\r?\n/)) if (line.trim()) options.onLine(line.trim())
    })
    child.on('error', (error) => {
      finish(reject, aborted || (signal && signal.aborted) ? abortError(signal) : error)
    })
    child.on('close', (code, terminationSignal) => {
      if (aborted || (signal && signal.aborted)) {
        finish(reject, abortError(signal))
        return
      }
      finish(resolve, { code: code ?? (terminationSignal ? 1 : 0), stdout, stderr, signal: terminationSignal || null })
    })
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function downloadFirst(urls, dest, onProgress, signal) {
  let lastError
  for (const url of urls) {
    throwIfAborted(signal)
    try {
      return await download(url, dest, onProgress, signal)
    } catch (error) {
      if ((signal && signal.aborted) || isAbortError(error)) throw abortError(signal)
      lastError = error
      onProgress(0, `${basename(url)} failed, trying next source`)
    }
  }
  throw lastError || new Error('no download source available')
}

async function extractArchive(archive, dest, signal) {
  throwIfAborted(signal)
  mkdirSync(dest, { recursive: true })
  const viaTar = await run('tar', ['-xf', archive, '-C', dest], { signal })
  if (viaTar.code === 0) return
  const escapedZip = archive.replace(/'/g, "''")
  const escapedDest = dest.replace(/'/g, "''")
  const viaPowerShell = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
  ], { signal })
  if (viaPowerShell.code !== 0) throw new Error(`failed to extract ${basename(archive)}: ${viaPowerShell.stderr || viaTar.stderr}`)
}

function findFile(root, name, depth = 0) {
  if (depth > 6 || !existsSync(root)) return undefined
  for (const entry of readdirSync(root)) {
    const full = join(root, entry)
    let stats
    try {
      stats = statSync(full)
    } catch {
      continue
    }
    if (stats.isDirectory()) {
      const hit = findFile(full, name, depth + 1)
      if (hit) return hit
    } else if (entry.toLowerCase() === name.toLowerCase()) {
      return full
    }
  }
  return undefined
}

function withWeights(steps, job) {
  const total = steps.reduce((sum, step) => sum + step.weight, 0)
  let done = 0
  for (const step of steps) {
    const base = done
    done += step.weight
    const original = step.run
    step.run = async () => {
      job.report((base / total) * 100, step.id, step.label)
      await original((fraction, message) => {
        const pct = ((base + step.weight * Math.max(0, Math.min(1, fraction))) / total) * 100
        job.report(pct, step.id, message || step.label)
      })
      job.report((done / total) * 100, step.id, step.label)
    }
  }
  return steps
}

const PYTHON_PROBE = [
  'import json, struct, sys',
  'print(json.dumps({',
  '  "version": ".".join(map(str, sys.version_info[:3])),',
  '  "bits": struct.calcsize("P") * 8,',
  '  "prefix": sys.prefix,',
  '  "executable": sys.executable,',
  '}))',
].join('\n')

/** Parse the `reg query` output for HKCU PythonCore 3.12 (PEP 514). */
export function parsePerUserPython312Registration(output) {
  const values = {}
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s*(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/.exec(line)
    if (!match) continue
    values[match[1].trim()] = match[2].trim().replace(/^"(.*)"$/, '$1')
  }
  const installPath = values['(Default)'] || values['(默认)'] || ''
  return {
    installPath,
    executablePath: values.ExecutablePath || (installPath ? join(installPath, 'python.exe') : ''),
    sysVersion: values.SysVersion || '',
    sysArchitecture: values.SysArchitecture || '',
    version: values.Version || '',
  }
}

/** A compatible interpreter is any 64-bit CPython in the 3.12 feature band. */
export function isCompatiblePython312(info) {
  return Boolean(info && info.bits === 64 && /^3\.12\.\d+$/.test(String(info.version || '')))
}

export function defaultPerUserPython312(env = process.env) {
  const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return base ? join(base, 'Programs', 'Python', 'Python312', 'python.exe') : ''
}

function queryPerUserPython312Registration() {
  if (process.platform !== 'win32') return ''
  try {
    return execFileSync('reg.exe', ['query', 'HKCU\\Software\\Python\\PythonCore\\3.12', '/s'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    // No per-user registration for this feature band.
    return ''
  }
}

async function probePythonExecutable(executable, signal) {
  const result = await run(executable, ['-c', PYTHON_PROBE], { signal })
  if (result.code !== 0) return { ok: false, error: (result.stderr || result.stdout || 'probe failed').trim().slice(-240) }
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop()
  try {
    return { ok: true, ...JSON.parse(line) }
  } catch {
    return { ok: false, error: 'unrecognized Python probe output' }
  }
}

/**
 * Inspect the registered/default per-user Python 3.12 without changing it.
 * Probing the interpreter is authoritative; registry metadata is only a hint.
 */
export async function findPerUserPython312(options = {}) {
  const env = options.env || process.env
  const query = options.queryRegistration || queryPerUserPython312Registration
  const probe = options.probeInterpreter || probePythonExecutable
  const signal = options.signal
  const candidates = []
  const registration = parsePerUserPython312Registration(query())
  if (registration.executablePath) candidates.push({ executable: registration.executablePath, registered: true })
  const fallback = defaultPerUserPython312(env)
  if (fallback) candidates.push({ executable: fallback, registered: false })

  const seen = new Set()
  const usable = []
  const unusable = []
  for (const candidate of candidates) {
    throwIfAborted(signal)
    const executable = resolve(candidate.executable)
    const key = process.platform === 'win32' ? executable.toLowerCase() : executable
    if (seen.has(key)) continue
    seen.add(key)
    if (!existsSync(executable)) {
      if (candidate.registered) unusable.push({ executable, reason: 'registered interpreter was not found' })
      continue
    }
    let info
    try {
      info = await probe(executable, signal)
    } catch (error) {
      if ((signal && signal.aborted) || isAbortError(error)) throw abortError(signal)
      info = { ok: false, error: String((error && error.message) || error) }
    }
    if (info && info.ok !== false && isCompatiblePython312(info)) {
      usable.push({ ...info, executable: info.executable || executable })
    } else {
      const found = info && info.version ? `${info.version}, ${info.bits || '?'} bit` : (info && info.error) || 'unrecognized interpreter'
      unusable.push({ executable, reason: found })
    }
  }
  return { usable, unusable }
}

export function pythonConflictMessage(unusable) {
  const details = unusable.map((item) => `${item.executable} (${item.reason})`).join('; ')
  return [
    'Refusing to run the Python 3.12 installer because an existing per-user Python installation could not be verified as 64-bit Python 3.12.',
    details,
    'Repair or remove that interpreter, or set overrides.python to a working 64-bit Python 3.12 directory, then retry.',
  ].join(' ')
}

/** Decide whether installing CPython is safe, without touching any existing interpreter. */
export async function chooseExistingPython312(options = {}) {
  const found = await findPerUserPython312(options)
  if (found.usable.length > 0) {
    const chosen = found.usable[0]
    return { action: 'adopt', executable: chosen.executable, directory: dirname(chosen.executable), version: chosen.version }
  }
  if (found.unusable.length > 0) return { action: 'fail', message: pythonConflictMessage(found.unusable), unusable: found.unusable }
  return { action: 'install' }
}

/** Persist an adopted interpreter so later runs use the same Python deliberately. */
export function persistPythonAdoption(L, executable) {
  const target = resolve(executable)
  const directory = dirname(target)
  writeState(L, { overrides: { ...(readState(L).overrides || {}), python: directory } })
  L.pythonExe = target
  return directory
}

export async function installRuntime(L, options, job, signal) {
  throwIfAborted(signal)
  ensureDirs(L)
  const log = (line) => job.note(line)

  job.note('== measuring download sources')
  const sources = await chooseSources(L, log, { signal })
  throwIfAborted(signal)
  const pipIndex = pypiIndexes(sources)[0]

  const steps = [
    {
      id: 'ffmpeg',
      label: 'downloading static ffmpeg',
      weight: 6,
      async run(onSub) {
        if (existsSync(L.ffmpeg) && existsSync(L.ffprobe)) return log('ffmpeg already present')

        // The speed probe chose the source; the other one stays as a fallback.
        const fromNpm = async () => {
          const wanted = [
            { name: 'ffmpeg.exe', url: FFMPEG_NPM, dest: L.ffmpeg },
            { name: 'ffprobe.exe', url: FFPROBE_NPM, dest: L.ffprobe },
          ]
          for (const item of wanted) {
            if (existsSync(item.dest)) continue
            const tgz = join(L.cache, basename(item.url))
            await download(item.url, tgz, (received, total) => onSub(total ? (received / total) * 0.9 : 0, `${item.name} ${(received / 1048576).toFixed(1)} MB`), signal)
            const unpack = join(L.cache, `unpack-${item.name}`)
            rmSync(unpack, { recursive: true, force: true })
            await extractArchive(tgz, unpack, signal)
            const found = findFile(unpack, item.name)
            if (!found) throw new Error(`${item.name} not found in ${basename(item.url)}`)
            copyFileSync(found, item.dest)
            rmSync(tgz, { force: true })
            log(`${item.name} installed from the npm mirror`)
          }
        }

        const fromGyan = async () => {
          const zip = join(L.cache, 'ffmpeg.zip')
          await download(FFMPEG_GYAN, zip, (received, total) => onSub(total ? (received / total) * 0.9 : 0, `${(received / 1048576).toFixed(1)} MB`), signal)
          const unpack = join(L.cache, 'ffmpeg-unpack')
          rmSync(unpack, { recursive: true, force: true })
          await extractArchive(zip, unpack, signal)
          for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
            const found = findFile(unpack, name)
            if (!found) throw new Error(`${name} not found in ffmpeg archive`)
            copyFileSync(found, join(L.bin, name))
          }
          rmSync(zip, { force: true })
          log('ffmpeg installed from gyan.dev')
        }

        const order = sources.ffmpeg === 'npm-mirror' ? [fromNpm, fromGyan] : [fromGyan, fromNpm]
        let lastError
        for (const attempt of order) {
          try {
            await attempt()
            lastError = undefined
            break
          } catch (error) {
            lastError = error
            log(`ffmpeg source failed (${error.message}); trying the next one`)
          }
        }
        if (lastError) throw lastError
        onSub(1, 'ffmpeg ready')
      },
    },
    {
      id: 'python',
      label: `installing CPython ${PY_VERSION}`,
      weight: 12,
      async run(onSub) {
        if (existsSync(L.pythonExe)) return log('python already present')
        const existing = await chooseExistingPython312({ signal })
        if (existing.action === 'adopt') {
          persistPythonAdoption(L, existing.executable)
          log(`using the existing per-user Python ${existing.version || ''} at ${existing.executable}`)
          return
        }
        if (existing.action === 'fail') throw new Error(existing.message)
        throwIfAborted(signal)
        const installer = join(L.cache, `python-${PY_VERSION}-amd64.exe`)
        if (!existsSync(installer)) {
          await downloadFirst([sources.python === 'huaweicloud' ? PY_HUAWEI : PY_PYTHON, sources.python === 'huaweicloud' ? PY_PYTHON : PY_HUAWEI], installer, (received, total) => onSub(total ? received / total : 0, `${(received / 1048576).toFixed(1)} MB`), signal)
        }
        log('running the Python installer quietly (per-user, no PATH changes)')
        const result = await run(installer, [
          '/quiet',
          'InstallAllUsers=0',
          `TargetDir=${L.pythonDir}`,
          'Include_pip=1',
          'Include_launcher=0',
          'Include_test=0',
          'Include_doc=0',
          'Include_tcltk=0',
          'Include_dev=0',
          'AssociateFiles=0',
          'Shortcuts=0',
          'PrependPath=0',
          'SimpleInstall=1',
        ], { onLine: log, signal })
        if (result.code !== 0 && result.code !== 3010) {
          throw new Error(`python installer exited with ${result.code}: ${(result.stderr || result.stdout).slice(-400)}`)
        }
        for (let attempt = 0; attempt < 30 && !existsSync(L.pythonExe); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
        if (!existsSync(L.pythonExe)) throw new Error(`python.exe missing after install at ${L.pythonExe}`)
        const probe = await run(L.pythonExe, ['-c', 'import sys;print(sys.version.split()[0])'])
        log(`python ${probe.stdout.trim()} ready`)
      },
    },
    {
      id: 'venv',
      label: 'creating virtual environment',
      weight: 4,
      async run() {
        if (existsSync(L.venvPython)) return log('venv already present')
        const result = await run(L.pythonExe, ['-m', 'venv', L.venv], { onLine: log, signal })
        if (result.code !== 0) throw new Error(`venv creation failed: ${result.stderr.slice(-400)}`)
        log('venv created')
      },
    },
  ]

  steps.push({
    id: 'torch',
    label: 'installing PyTorch (CUDA 12.8)',
    weight: 55,
    async run(onSub) {
      const probe = await run(L.venvPython, ['-c', 'import torch;print(torch.version.cuda or "")'], { signal })
      const hasCudaBuild = probe.code === 0 && probe.stdout.trim().startsWith('12')
      if (hasCudaBuild) return log(`torch already installed (CUDA ${probe.stdout.trim()})`)
      if (probe.code === 0) {
        log('an existing torch build without CUDA was found; replacing it')
        await run(L.venvPython, ['-m', 'pip', 'uninstall', '-y', 'torch'], { onLine: log, signal })
      }

      // torch's dependencies come from the package mirror; torch itself must come
      // from the CUDA index and nowhere else, or pip prefers the newer CPU wheel.
      const deps = await run(
        L.venvPython,
        ['-m', 'pip', 'install', '--disable-pip-version-check', '--index-url', pipIndex,
          'filelock', 'typing-extensions', 'setuptools', 'sympy', 'networkx', 'jinja2', 'fsspec'],
        { onLine: (line) => { log(line); onSub(0.2, 'installing torch dependencies') }, signal },
      )
      if (deps.code !== 0) throw new Error(`torch dependency install failed: ${deps.stderr.slice(-600)}`)

      const result = await run(
        L.venvPython,
        ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', 'torch', '--index-url', TORCH_INDEX],
        { onLine: (line) => { log(line); onSub(0.5, 'downloading the CUDA build') }, signal },
      )
      if (result.code !== 0) throw new Error(`torch install failed: ${result.stderr.slice(-600)}`)
      log('torch (CUDA 12.8) installed')
    },
    })
    steps.push({
    id: 'transformers',
    label: 'installing transformers',
    weight: 10,
    async run(onSub) {
      const result = await run(
        L.venvPython,
        ['-m', 'pip', 'install', '--disable-pip-version-check', 'transformers', 'numpy', '--index-url', pipIndex],
        { onLine: (line) => { log(line); onSub(0.5, 'resolving packages') }, signal },
      )
      if (result.code !== 0) throw new Error(`transformers install failed: ${result.stderr.slice(-600)}`)
      log('transformers installed')
    },
    })

  steps.push({
    id: 'verify',
    label: 'verifying CUDA',
    weight: 5,
    async run() {
      const code = 'import json,torch;info={"torch":torch.__version__,"cuda":torch.cuda.is_available()};info["device"]=torch.cuda.get_device_name(0) if info["cuda"] else None;print(json.dumps(info))'
      const probe = await run(L.venvPython, ['-c', code], { signal })
      if (probe.code !== 0) throw new Error(`torch probe failed: ${probe.stderr.slice(-400)}`)
      log(`probe: ${probe.stdout.trim()}`)
      writeState(L, { backend: 'torch', torchProbe: probe.stdout.trim(), installedAt: new Date().toISOString() })
      if (!probe.stdout.includes('true')) log('warning: CUDA not available, transcription will run on CPU')
    },
  })

  if (options.withModel) {
    steps.push({
      id: 'model',
      label: `downloading ${options.model || DEFAULT_MODEL}`,
      weight: 12,
      async run(onSub) {
        onSub(0.1, 'fetching model files')
        const script = [
          'from transformers import AutoProcessor, AutoModelForSpeechSeq2Seq',
          `AutoProcessor.from_pretrained(${JSON.stringify(options.model || DEFAULT_MODEL)})`,
          `AutoModelForSpeechSeq2Seq.from_pretrained(${JSON.stringify(options.model || DEFAULT_MODEL)})`,
          'print("model ready")',
        ].join('\n')
        const result = await run(L.venvPython, ['-c', script], { env: hfEnv(L), onLine: log, signal })
        if (result.code !== 0) throw new Error(`model download failed: ${result.stderr.slice(-600)}`)
        log('model ready')
      },
    })
  }

  for (const step of withWeights(steps, job)) {
    throwIfAborted(signal)
    job.note(`== ${step.id}: ${step.label}`)
    await step.run()
    throwIfAborted(signal)
  }

  writeState(L, { installedAt: new Date().toISOString(), backend: 'torch' })
  return `runtime ready at ${L.root}`
}

export function hfEnv(L) {
  const state = readState(L)
  const env = {
    HF_HOME: L.models,
    HF_HUB_DISABLE_TELEMETRY: '1',
    // Xet storage lives on a separate host that mirrors usually do not serve,
    // so a mirrored setup stalls on large weights unless it is disabled.
    HF_HUB_DISABLE_XET: '1',
    HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
    PYTHONIOENCODING: 'utf-8',
  }
  const endpoint = hfEndpoint(state.sources)
  if (endpoint) env.HF_ENDPOINT = endpoint
  return env
}
