import { readState, writeState } from './paths.js'
import { abortError, throwIfAborted } from './jobs.js'
import { RUNTIME_RECIPE } from './runtime-recipe.js'

export const FFMPEG_NPM = 'https://registry.npmmirror.com/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz'
export const FFPROBE_NPM = 'https://registry.npmmirror.com/@ffprobe-installer/win32-x64/-/win32-x64-4.1.0.tgz'
export const FFMPEG_GYAN = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'

const PY_VERSION = RUNTIME_RECIPE.python.version
export const PY_HUAWEI = `https://mirrors.huaweicloud.com/python/${PY_VERSION}/python-${PY_VERSION}-amd64.exe`
export const PY_PYTHON = `https://www.python.org/ftp/python/${PY_VERSION}/python-${PY_VERSION}-amd64.exe`

export const PYPI_TUNA = 'https://pypi.tuna.tsinghua.edu.cn/simple'
export const PYPI_OFFICIAL = 'https://pypi.org/simple'

export const HF_HOME = 'https://huggingface.co'
export const HF_MIRROR = 'https://hf-mirror.com'

/** Every candidate the installer can fall back to, grouped by what it serves. */
const DEFAULTS = { ffmpeg: 'npm-mirror', python: 'huaweicloud', pypi: 'tuna', hf: 'hf-mirror' }

const GROUPS = {
  ffmpeg: [
    { id: 'npm-mirror', label: 'npm 镜像', url: FFMPEG_NPM, kind: 'npm', tier: 'domestic' },
    { id: 'gyan', label: 'gyan.dev', url: FFMPEG_GYAN, kind: 'zip', tier: 'global' },
  ],
  python: [
    { id: 'huaweicloud', label: '华为云镜像', url: PY_HUAWEI, tier: 'domestic' },
    { id: 'python.org', label: 'python.org', url: PY_PYTHON, tier: 'global' },
  ],
  pypi: [
    { id: 'tuna', label: '清华 PyPI', url: PYPI_TUNA, tier: 'domestic' },
    { id: 'pypi', label: 'pypi.org', url: PYPI_OFFICIAL, tier: 'global' },
  ],
  hf: [
    {
      id: 'hf-mirror',
      tier: 'domestic',
      label: 'hf-mirror',
      url: HF_MIRROR,
      probeUrl: HF_MIRROR + '/kotoba-tech/kotoba-whisper-v2.0/resolve/main/config.json',
    },
    {
      id: 'huggingface',
      tier: 'global',
      label: 'huggingface.co',
      url: HF_HOME,
      probeUrl: HF_HOME + '/kotoba-tech/kotoba-whisper-v2.0/resolve/main/config.json',
    },
  ],
}

/**
 * Fetch a small byte range and measure throughput. Mirrors answer Range requests
 * with a partial body; a full-body answer is simply cut off after the sample.
 */
export async function probe(url, options = {}) {
  throwIfAborted(options.signal)
  const bytes = options.bytes || 512 * 1024
  const timeoutMs = options.timeoutMs || 4000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort(options.signal.reason)
  if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true })
  const started = Date.now()
  try {
    const response = await fetch(url, {
      headers: { range: `bytes=0-${bytes - 1}`, 'user-agent': 'dsh-ai-subtitle' },
      signal: controller.signal,
      redirect: 'follow',
    })
    if (!response.ok) return { ok: false, speed: 0, ms: Date.now() - started, status: response.status }
    let received = 0
    let firstByteAt = 0
    const reader = response.body && response.body.getReader ? response.body.getReader() : undefined
    if (reader) {
      while (received < bytes) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (!firstByteAt) firstByteAt = Date.now()
        received += chunk.value ? chunk.value.length : 0
      }
      try {
        await reader.cancel()
      } catch {
        // already closed
      }
    }
    const total = Math.max(1, Date.now() - started)
    const transfer = Math.max(1, Date.now() - (firstByteAt || started))
    return {
      ok: received > 0,
      speed: received / (transfer / 1000),
      bytes: received,
      ms: total,
      ttfb: firstByteAt ? firstByteAt - started : total,
    }
  } catch (error) {
    if (options.signal && options.signal.aborted) throw abortError(options.signal)
    return { ok: false, speed: 0, ms: Date.now() - started, status: String(error && error.message) }
  } finally {
    clearTimeout(timer)
    if (options.signal) options.signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Probe every group in parallel and keep the fastest candidate. The result is
 * persisted so later runs (and the panel) reuse the same decision.
 */
export async function chooseSources(L, log = () => {}, options = {}) {
  throwIfAborted(options.signal)
  const report = {}
  const tasks = Object.entries(GROUPS).map(async ([group, candidates]) => {
    const results = await Promise.all(
      candidates.map(async (candidate) => {
        const measurement = await probe(candidate.probeUrl || candidate.url, options)
        return { ...candidate, ...measurement }
      }),
    )
    results.sort((a, b) => b.speed - a.speed)
    const domestic = results.find((item) => item.tier === 'domestic')
    const global = results.find((item) => item.tier === 'global')
    const ratio = Number(options.ratio) > 0 ? Number(options.ratio) : 1.5
    let best
    let reason
    if (!global || !global.ok) {
      best = domestic && domestic.ok ? domestic : results.find((item) => item.ok) || domestic || results[0]
      reason = 'global unreachable'
    } else if (!domestic || !domestic.ok) {
      best = global
      reason = 'domestic unreachable'
    } else if (global.speed >= domestic.speed * ratio) {
      best = global
      reason = 'global ' + (global.speed / domestic.speed).toFixed(2) + 'x faster (threshold ' + ratio + 'x)'
    } else {
      best = domestic
      reason = 'domestic kept (global only ' + (global.speed / domestic.speed).toFixed(2) + 'x, threshold ' + ratio + 'x)'
    }
    report[group] = {
      chosen: best.id,
      label: best.label,
      url: best.url,
      kind: best.kind,
      speed: Math.round(best.speed / 1024),
      reason,
      candidates: results.map((item) => ({
        id: item.id,
        label: item.label,
        tier: item.tier,
        ok: item.ok,
        speed: Math.round(item.speed / 1024),
      })),
    }
    log(group + ': ' + best.label + ' (' + Math.round(best.speed / 1024) + ' KB/s, ' + reason + ')')
  })
  await Promise.all(tasks)
  throwIfAborted(options.signal)

  const snapshot = {
    measuredAt: new Date().toISOString(),
    ffmpeg: report.ffmpeg.chosen,
    python: report.python.chosen,
    pypi: report.pypi.url,
    hfEndpoint: report.hf.chosen === 'huggingface' ? '' : HF_MIRROR,
    report,
  }
  writeState(L, { sources: snapshot })
  return snapshot
}

export function sourcesFromState(L) {
  const state = readState(L)
  return state.sources || null
}

export function sourceUrls(name, sources) {
  const group = GROUPS[name] || []
  const chosen = sources && sources[name]
  const ordered = [...group].sort((a, b) => (a.id === chosen ? -1 : b.id === chosen ? 1 : 0))
  return ordered
}

/** Pip index arguments: fastest first, the other as a fallback. */
export function pypiIndexes(sources) {
  const chosen = sources && sources.pypi
  return [chosen === PYPI_OFFICIAL ? PYPI_OFFICIAL : PYPI_TUNA, chosen === PYPI_OFFICIAL ? PYPI_TUNA : PYPI_OFFICIAL]
}

/** Hugging Face endpoint: empty string means the official host. */
export function hfEndpoint(sources) {
  if (!sources) return ''
  return sources.hfEndpoint === '' ? '' : HF_MIRROR
}
