import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { download, verifyFile } from './download.js'
import { FFMPEG_GYAN, FFMPEG_NPM, FFPROBE_NPM, PY_HUAWEI, PY_PYTHON, chooseSources, hfEndpoint, pypiIndexes } from './sources.js'
import { ensureDirs, readState, writeState } from './paths.js'
import { abortError, isAbortError, throwIfAborted } from './jobs.js'
import {
  RUNTIME_RECIPE,
  buildPipAttempts,
  buildTorchInstallArgs,
  parseTorchPreference,
  planTorchInstall,
  recipeReceipt,
  runtimeRecipeMismatches,
  torchBuildMatches,
  transformersInstallSpecs,
} from './runtime-recipe.js'

const PY_VERSION = RUNTIME_RECIPE.python.version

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
    const maxOutputChars = Math.max(1024, options.maxOutputChars || 256 * 1024)
    const maxLineChars = 64 * 1024
    let stdout = ''
    let stderr = ''
    const append = (current, text) => {
      const next = current + text
      return next.length > maxOutputChars ? next.slice(-maxOutputChars) : next
    }
    const lineReader = (emit) => {
      let pending = ''
      return {
        push(text) {
          pending += text
          const parts = pending.split(/\r\n|\n|\r/)
          pending = parts.pop() ?? ''
          for (const part of parts) if (part.trim()) emit(part.trim())
          if (pending.length > maxLineChars) pending = pending.slice(-maxLineChars)
        },
        flush() {
          if (pending.trim()) emit(pending.trim())
          pending = ''
        },
      }
    }
    const stdoutLines = lineReader((line) => options.onLine?.(line))
    const stderrLines = lineReader((line) => options.onLine?.(line))
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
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
      const value = stdoutDecoder.write(chunk)
      stdout = append(stdout, value)
      stdoutLines.push(value)
    })
    child.stderr.on('data', (chunk) => {
      const value = stderrDecoder.write(chunk)
      stderr = append(stderr, value)
      stderrLines.push(value)
    })
    child.on('close', (code, terminationSignal) => {
      const stdoutTail = stdoutDecoder.end()
      const stderrTail = stderrDecoder.end()
      if (stdoutTail) {
        stdout = append(stdout, stdoutTail)
        stdoutLines.push(stdoutTail)
      }
      if (stderrTail) {
        stderr = append(stderr, stderrTail)
        stderrLines.push(stderrTail)
      }
      stdoutLines.flush()
      stderrLines.flush()
      if (aborted || (signal && signal.aborted)) {
        finish(reject, abortError(signal))
        return
      }
      finish(resolve, { code: code ?? (terminationSignal ? 1 : 0), stdout, stderr, signal: terminationSignal || null })
    })
    child.on('error', (error) => {
      finish(reject, aborted || (signal && signal.aborted) ? abortError(signal) : error)
    })
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function downloadFirst(urls, dest, onProgress, signal, options = {}) {
  let lastError
  for (const url of urls) {
    throwIfAborted(signal)
    try {
      return await download(url, dest, onProgress, signal, options)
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
export function persistPythonAdoption(L, executable, version) {
  const target = resolve(executable)
  const directory = dirname(target)
  const patch = { overrides: { ...(readState(L).overrides || {}), python: directory } }
  if (version) patch.pythonVersion = String(version)
  writeState(L, patch)
  L.pythonExe = target
  return directory
}

function hostLabel(url) {
  try {
    return new URL(url).hostname
  } catch {
    return String(url)
  }
}

/** Ask nvidia-smi for at least one GPU name without modifying the machine. */
function probeNvidiaGpu(signal) {
  return new Promise((resolve) => {
    let child
    let output = ''
    let finished = false
    let timer
    const onAbort = () => {
      try {
        child?.kill()
      } catch {
        // already gone
      }
      finish(false)
    }
    const finish = (available) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(available)
    }
    try {
      child = spawn('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      resolve(false)
      return
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // already gone
      }
      finish(false)
    }, 5000)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => {
      output += String(chunk)
      if (output.length > 4096) output = output.slice(-4096)
    })
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0 && output.trim().length > 0))
  })
}

async function runPipPhase(pythonExe, args, { signal, log, onSub, label, start, end, heartbeatMs = 5000 }) {
  let fraction = start
  let message = label
  const started = Date.now()
  onSub(start, label)
  const heartbeat = setInterval(() => {
    onSub(fraction, `${message} (${Math.round((Date.now() - started) / 1000)}s)`)
  }, heartbeatMs)
  heartbeat.unref?.()
  try {
    return await run(pythonExe, args, {
      signal,
      onLine: (line) => {
        log(line)
        const lower = line.toLowerCase()
        let next
        if (lower.startsWith('collecting ')) next = start + (end - start) * 0.1
        else if (lower.startsWith('downloading ') || lower.startsWith('using cached ')) next = start + (end - start) * 0.35
        else if (lower.startsWith('installing collected packages')) next = start + (end - start) * 0.7
        else if (lower.startsWith('successfully installed')) next = start + (end - start) * 0.95
        if (next !== undefined && next > fraction) fraction = next
        message = line.replace(/\s+/g, ' ').trim().slice(0, 180) || message
        onSub(fraction, message)
      },
    })
  } finally {
    clearInterval(heartbeat)
  }
}

/** Open a persistent timestamped install log; a write failure never aborts an install. */
export function createInstallLog(L) {
  const attempted = join(L.logs, `install-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  let fd
  try {
    fd = openSync(attempted, 'a')
  } catch {
    fd = undefined
  }
  return {
    file: fd === undefined ? '' : attempted,
    attempted,
    write(line) {
      if (fd === undefined) return
      try {
        writeSync(fd, `[${new Date().toISOString()}] ${String(line)}\n`)
      } catch {
        // logging must not hide the install result
      }
    },
    close() {
      if (fd === undefined) return
      try {
        closeSync(fd)
      } catch {
        // the descriptor may already be closed
      }
    },
  }
}

export async function installRuntime(L, options, job, signal) {
  throwIfAborted(signal)
  ensureDirs(L)
  const installLog = createInstallLog(L)
  job.logFile = installLog.file
  const log = (line) => {
    const text = String(line)
    job.note(text)
    installLog.write(text)
  }
  if (!installLog.file) job.note(`warning: could not open install log ${installLog.attempted}`)

  try {
    const preference = parseTorchPreference(process.env)
    log(`runtime recipe: CPython ${PY_VERSION}, torch ${RUNTIME_RECIPE.packages.torch.version}, transformers ${RUNTIME_RECIPE.packages.transformers.version}, numpy ${RUNTIME_RECIPE.packages.numpy.version}`)
    let nvidiaAvailable = false
    if (preference !== 'cpu') {
      nvidiaAvailable = await probeNvidiaGpu(signal)
      throwIfAborted(signal)
    }
    const torchPlan = planTorchInstall({ preference, nvidiaAvailable })
    const torchLabel = torchPlan.backend === 'cuda' ? 'CUDA 12.8' : 'CPU'
    log(`torch backend: ${torchLabel} (${torchPlan.reason})`)
    if (torchPlan.warning) log(`warning: ${torchPlan.reason}`)

    log('== measuring download sources')
    const sources = await chooseSources(L, log, { signal })
    throwIfAborted(signal)
    const pipIndexes = pypiIndexes(sources)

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
            persistPythonAdoption(L, existing.executable, existing.version)
            log(`using the existing per-user Python ${existing.version || ''} at ${existing.executable}`)
            return
          }
          if (existing.action === 'fail') throw new Error(existing.message)
          throwIfAborted(signal)
          const pythonInstaller = RUNTIME_RECIPE.python.installer
          const expected = { expectedSha256: pythonInstaller.sha256, expectedSize: pythonInstaller.size }
          const installer = join(L.cache, pythonInstaller.file)
          let verifiedCache = false
          if (existsSync(installer)) {
            try {
              await verifyFile(installer, expected)
              verifiedCache = true
              log('cached Python installer verified')
            } catch (error) {
              log(`cached Python installer failed verification (${error.message}); redownloading`)
              rmSync(installer, { force: true })
            }
          }
          if (!verifiedCache) {
            await downloadFirst(
              [sources.python === 'huaweicloud' ? PY_HUAWEI : PY_PYTHON, sources.python === 'huaweicloud' ? PY_PYTHON : PY_HUAWEI],
              installer,
              (received, total) => onSub(total ? received / total : 0, `${(received / 1048576).toFixed(1)} MB`),
              signal,
              expected,
            )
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
          const probe = await run(L.pythonExe, ['-c', 'import sys;print(sys.version.split()[0])'], { signal })
          const pythonVersion = probe.stdout.trim() || PY_VERSION
          writeState(L, { pythonVersion })
          log(`python ${pythonVersion} ready`)
        },
      },
      {
        id: 'venv',
        label: 'creating virtual environment',
        weight: 4,
        async run(onSub) {
          if (existsSync(L.venvPython)) return log('venv already present')
          onSub(0.15, 'creating virtual environment')
          const result = await run(L.pythonExe, ['-m', 'venv', L.venv], { onLine: log, signal })
          if (result.code !== 0) throw new Error(`venv creation failed: ${result.stderr.slice(-400)}`)
          onSub(1, 'virtual environment ready')
          log('venv created')
        },
      },
    ]

    const torchVersion = RUNTIME_RECIPE.packages.torch.version
    steps.push({
      id: 'torch',
      label: `installing PyTorch ${torchVersion} (${torchLabel})`,
      weight: 55,
      async run(onSub) {
        onSub(0.02, 'checking the installed PyTorch build')
        const torchProbeCode = 'import json,torch;print(json.dumps({"version":torch.__version__,"cuda":torch.version.cuda or ""}))'
        const probe = await run(L.venvPython, ['-c', torchProbeCode], { signal })
        let installed
        if (probe.code === 0) {
          try {
            installed = JSON.parse(probe.stdout.trim().split(/\r?\n/).filter(Boolean).pop())
          } catch {
            installed = undefined
          }
        }
        if (probe.code === 0 && torchBuildMatches(installed, torchPlan.backend)) {
          log(`PyTorch ${installed.version} (${torchLabel}) already matches the recipe`)
          onSub(0.04, 'PyTorch already matches the recipe')
          return
        }
        if (probe.code === 0) log(`existing PyTorch build ${installed?.version || ''} does not match the recipe; reinstalling`)
        else log('PyTorch import probe failed; forcing a clean reinstall of the pinned wheel')

        // Dependencies may come from either PyPI mirror. Torch itself only comes
        // from its fixed CUDA or CPU wheel index.
        const dependencyAttempts = buildPipAttempts(RUNTIME_RECIPE.torchDependencies, pipIndexes)
        let dependencies
        for (let index = 0; index < dependencyAttempts.length; index += 1) {
          const attempt = dependencyAttempts[index]
          const start = 0.08 + 0.14 * (index / dependencyAttempts.length)
          const end = 0.08 + 0.14 * ((index + 1) / dependencyAttempts.length)
          dependencies = await runPipPhase(L.venvPython, attempt.args, {
            signal,
            log,
            onSub,
            label: `installing torch dependencies from ${hostLabel(attempt.index)} (${index + 1}/${dependencyAttempts.length})`,
            start,
            end,
          })
          if (dependencies.code === 0) break
          log(`pip dependency install failed from ${hostLabel(attempt.index)} (exit ${dependencies.code}); trying the alternate index`)
        }
        if (!dependencies || dependencies.code !== 0) {
          throw new Error(`torch dependency install failed: ${(dependencies?.stderr || dependencies?.stdout || '').slice(-600)}`)
        }
        onSub(0.23, 'torch dependencies ready')

        const torchResult = await runPipPhase(L.venvPython, buildTorchInstallArgs(torchPlan.backend, { force: true }), {
          signal,
          log,
          onSub,
          label: `installing PyTorch ${torchVersion} (${torchLabel}) from ${hostLabel(torchPlan.index)}`,
          start: 0.25,
          end: 0.72,
        })
        if (torchResult.code !== 0) throw new Error(`torch install failed: ${(torchResult.stderr || torchResult.stdout).slice(-600)}`)
        onSub(0.78, `PyTorch ${torchVersion} installed`)
        log(`PyTorch ${torchVersion} (${torchLabel}) installed from ${hostLabel(torchPlan.index)}`)
      },
    })

    const transformersVersion = RUNTIME_RECIPE.packages.transformers.version
    const numpyVersion = RUNTIME_RECIPE.packages.numpy.version
    steps.push({
      id: 'transformers',
      label: `installing transformers ${transformersVersion} and numpy ${numpyVersion}`,
      weight: 10,
      async run(onSub) {
        const packageAttempts = buildPipAttempts(transformersInstallSpecs(), pipIndexes)
        let result
        for (let index = 0; index < packageAttempts.length; index += 1) {
          const attempt = packageAttempts[index]
          const start = 0.05 + 0.85 * (index / packageAttempts.length)
          const end = 0.05 + 0.85 * ((index + 1) / packageAttempts.length)
          result = await runPipPhase(L.venvPython, attempt.args, {
            signal,
            log,
            onSub,
            label: `installing transformers ${transformersVersion} + numpy ${numpyVersion} from ${hostLabel(attempt.index)} (${index + 1}/${packageAttempts.length})`,
            start,
            end,
          })
          if (result.code === 0) break
          log(`pip package install failed from ${hostLabel(attempt.index)} (exit ${result.code}); trying the alternate index`)
        }
        if (!result || result.code !== 0) {
          throw new Error(`transformers install failed: ${(result?.stderr || result?.stdout || '').slice(-600)}`)
        }
        onSub(1, `transformers ${transformersVersion} and numpy ${numpyVersion} installed`)
        log(`transformers ${transformersVersion} and numpy ${numpyVersion} installed`)
      },
    })

    steps.push({
      id: 'verify',
      label: 'verifying pinned runtime recipe',
      weight: 5,
      async run(onSub) {
      onSub(0.1, 'loading torch, transformers and numpy')
      const code = [
        'import json, numpy, sys, torch, transformers',
        'available = bool(torch.cuda.is_available())',
        'info = {',
        '  "python": ".".join(map(str, sys.version_info[:3])),',
        '  "torch": torch.__version__,',
          '  "cuda": torch.version.cuda or "",',
          '  "cuda_available": available,',
          '  "device": torch.cuda.get_device_name(0) if available else None,',
          '  "transformers": transformers.__version__,',
          '  "numpy": numpy.__version__,',
          '}',
          'print(json.dumps(info))',
        ].join('\n')
        const probe = await run(L.venvPython, ['-c', code], { signal })
        if (probe.code !== 0) throw new Error(`runtime verification probe failed: ${(probe.stderr || probe.stdout).slice(-400)}`)
        let info
        try {
          info = JSON.parse(probe.stdout.trim().split(/\r?\n/).filter(Boolean).pop())
        } catch {
          throw new Error(`runtime verification probe returned invalid JSON: ${probe.stdout.slice(-300)}`)
        }
      const problems = runtimeRecipeMismatches(info, torchPlan.backend)
      if (problems.length > 0) throw new Error(`runtime verification failed: ${problems.join('; ')}`)
      if (!/^3\.12\.\d+$/.test(info.python || '')) {
        throw new Error(`runtime verification failed: expected CPython 3.12.x, found ${info.python || 'unknown'}`)
      }
      if (torchPlan.backend === 'cuda' && !info.cuda_available) {
          throw new Error('CUDA PyTorch is installed but CUDA is not available; update the NVIDIA driver or set DSH_SUBTITLE_TORCH=cpu')
        }
      const pythonVersion = info.python || readState(L).pythonVersion || PY_VERSION
        const receipt = recipeReceipt(torchPlan.backend, RUNTIME_RECIPE, pythonVersion)
        const device = info.cuda_available ? (info.device || 'cuda') : 'cpu'
        log(`probe: ${probe.stdout.trim()}`)
        writeState(L, {
          backend: 'torch',
          torchProbe: probe.stdout.trim(),
        torchBackend: torchPlan.backend,
        device,
        pythonVersion,
        recipe: receipt,
          verifiedAt: new Date().toISOString(),
        })
        onSub(1, `verified ${device}`)
        log(`verified runtime recipe on ${device}`)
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
      log(`== ${step.id}: ${step.label}`)
      await step.run()
      throwIfAborted(signal)
    }

    const verifiedState = readState(L)
    const installedAt = new Date().toISOString()
    const device = verifiedState.device || (torchPlan.backend === 'cuda' ? 'cuda' : 'cpu')
    const pythonVersion = verifiedState.pythonVersion || PY_VERSION
    writeState(L, {
      installedAt,
      backend: 'torch',
      torchBackend: torchPlan.backend,
      device,
      recipe: recipeReceipt(torchPlan.backend, RUNTIME_RECIPE, pythonVersion),
      lastInstall: { status: 'done', at: installedAt, logFile: job.logFile || null },
    })
    log(`runtime ready at ${L.root}`)
    return installLog.file ? `runtime ready at ${L.root}\nlog: ${installLog.file}` : `runtime ready at ${L.root}`
  } catch (error) {
    const message = String((error && error.message) || error)
    const status = signal && signal.aborted ? 'cancelled' : 'failed'
    log(`INSTALL ${status.toUpperCase()}: ${message}`)
    try {
      writeState(L, {
        lastInstall: { status, at: new Date().toISOString(), error: message, logFile: job.logFile || null },
      })
    } catch {
      // the state file may be the same filesystem problem that failed the install
    }
    throw error
  } finally {
    installLog.close()
  }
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
