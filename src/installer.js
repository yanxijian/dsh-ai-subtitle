import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import { download } from './download.js'
import { FFMPEG_GYAN, FFMPEG_NPM, FFPROBE_NPM, PY_HUAWEI, PY_PYTHON, chooseSources, hfEndpoint, pypiIndexes } from './sources.js'
import { ensureDirs, readState, writeState } from './paths.js'

const PY_VERSION = '3.12.10'
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128'

export const DEFAULT_MODEL = 'kotoba-tech/kotoba-whisper-v2.0'

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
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
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }))
    if (options.signal) {
      options.signal.addEventListener(
        'abort',
        () => {
          // The venv launcher spawns the real interpreter; kill the tree.
          try {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          } catch {
            child.kill()
          }
        },
        { once: true },
      )
    }
  })
}

async function downloadFirst(urls, dest, onProgress, signal) {
  let lastError
  for (const url of urls) {
    try {
      return await download(url, dest, onProgress, signal)
    } catch (error) {
      lastError = error
      onProgress(0, `${basename(url)} failed, trying next source`)
    }
  }
  throw lastError || new Error('no download source available')
}

async function extractArchive(archive, dest) {
  mkdirSync(dest, { recursive: true })
  const viaTar = await run('tar', ['-xf', archive, '-C', dest])
  if (viaTar.code === 0) return
  const escapedZip = archive.replace(/'/g, "''")
  const escapedDest = dest.replace(/'/g, "''")
  const viaPowerShell = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
  ])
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

export async function installRuntime(L, options, job, signal) {
  ensureDirs(L)
  const log = (line) => job.note(line)

  job.note('== measuring download sources')
  const sources = await chooseSources(L, log)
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
            await extractArchive(tgz, unpack)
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
          await extractArchive(zip, unpack)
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
        const result = await run(L.pythonExe, ['-m', 'venv', L.venv], { onLine: log })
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
      const probe = await run(L.venvPython, ['-c', 'import torch;print(torch.version.cuda or "")'])
      const hasCudaBuild = probe.code === 0 && probe.stdout.trim().startsWith('12')
      if (hasCudaBuild) return log(`torch already installed (CUDA ${probe.stdout.trim()})`)
      if (probe.code === 0) {
        log('an existing torch build without CUDA was found; replacing it')
        await run(L.venvPython, ['-m', 'pip', 'uninstall', '-y', 'torch'], { onLine: log })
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
      const probe = await run(L.venvPython, ['-c', code])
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
    job.note(`== ${step.id}: ${step.label}`)
    await step.run()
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
