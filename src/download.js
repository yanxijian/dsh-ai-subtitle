import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname } from 'node:path'
import { abortError, isAbortError, throwIfAborted } from './jobs.js'

const REDIRECTS = new Set([301, 302, 303, 307, 308])

function discard(path) {
  try {
    rmSync(path, { force: true })
  } catch {
    // nothing to remove, or another handle is still closing
  }
}

function fileSize(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function timeoutError(kind, ms, url) {
  const error = new Error(`${kind === 'idle' ? 'download inactivity' : 'overall download'} timeout after ${ms} ms: ${url}`)
  error.name = 'TimeoutError'
  error.code = 'ETIMEDOUT'
  return error
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim())
  if (!match) return undefined
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? undefined : Number(match[3]),
  }
}

async function sha256File(path) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

/** Verify a completed artifact without exposing or executing it. */
export async function verifyFile(path, { expectedSha256, expectedSize } = {}) {
  if (!existsSync(path)) {
    const error = new Error(`file is missing: ${path}`)
    error.code = 'ENOENT'
    throw error
  }
  const size = statSync(path).size
  if (expectedSize !== undefined && expectedSize !== null && size !== Number(expectedSize)) {
    const error = new Error(`size mismatch for ${path}: expected ${expectedSize}, got ${size}`)
    error.code = 'ESIZE'
    throw error
  }
  let digest
  if (expectedSha256) {
    digest = await sha256File(path)
    if (digest !== String(expectedSha256).toLowerCase()) {
      const error = new Error(`SHA-256 mismatch for ${path}: expected ${expectedSha256}, got ${digest}`)
      error.code = 'EHASHMISMATCH'
      throw error
    }
  }
  return { size, sha256: digest }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function downloadAttempt(url, dest, part, onProgress, signal, options, startedAt) {
  const overallDeadline = options.overallTimeoutMs > 0 ? startedAt + options.overallTimeoutMs : Infinity
  let currentUrl = url
  let redirectsLeft = options.redirects

  for (;;) {
    throwIfAborted(signal)
    let offset = fileSize(part)
    if (offset > 0) {
      if (options.expectedSize !== undefined && options.expectedSize !== null && offset > Number(options.expectedSize)) {
        discard(part)
        offset = 0
      } else if (options.expectedSize !== undefined && options.expectedSize !== null && offset === Number(options.expectedSize)) {
        try {
          const verified = await verifyFile(part, options)
          rmSync(dest, { force: true })
          renameSync(part, dest)
          return { bytes: verified.size, total: verified.size, resumed: true, sha256: verified.sha256 }
        } catch (error) {
          if (error.code !== 'EHASHMISMATCH' && error.code !== 'ESIZE') throw error
          discard(part)
          offset = 0
        }
      }
    }

    const remaining = overallDeadline - Date.now()
    if (remaining <= 0) throw timeoutError('overall', options.overallTimeoutMs, currentUrl)

    const controller = new AbortController()
    let timeoutKind = ''
    let idleTimer
    let overallTimer
    let reader
    let handle
    const clearTimers = () => {
      clearTimeout(idleTimer)
      clearTimeout(overallTimer)
    }
    const abortWithTimeout = (kind, ms) => {
      timeoutKind = kind
      controller.abort(timeoutError(kind, ms, currentUrl))
    }
    const armIdle = () => {
      clearTimeout(idleTimer)
      if (!(options.idleTimeoutMs > 0)) return
      const untilOverall = overallDeadline - Date.now()
      const wait = Math.min(options.idleTimeoutMs, Math.max(1, untilOverall))
      idleTimer = setTimeout(() => abortWithTimeout(wait < options.idleTimeoutMs ? 'overall' : 'idle', wait), wait)
    }
    const onAbort = () => controller.abort(abortError(signal))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (Number.isFinite(overallDeadline)) {
      overallTimer = setTimeout(() => abortWithTimeout('overall', options.overallTimeoutMs), Math.max(1, remaining))
    }

    try {
      armIdle()
      const headers = { 'user-agent': 'dsh-ai-subtitle', accept: '*/*', 'accept-encoding': 'identity' }
      if (offset > 0) headers.range = `bytes=${offset}-`
      const response = await fetch(currentUrl, { headers, redirect: 'manual', signal: controller.signal })
      armIdle()
      const status = response.status
      const location = response.headers.get('location')
      if (REDIRECTS.has(status) && location && redirectsLeft > 0) {
        await response.body?.cancel()
        currentUrl = new URL(location, currentUrl).toString()
        redirectsLeft -= 1
        continue
      }
      if (status === 416 && offset > 0) {
        await response.body?.cancel()
        discard(part)
        continue
      }
      if (status !== 200 && status !== 206) {
        await response.body?.cancel()
        throw new Error(`HTTP ${status} while downloading ${currentUrl}`)
      }

      let base = 0
      let total = 0
      let contentRange
      if (status === 206) {
        contentRange = parseContentRange(response.headers.get('content-range'))
        if (!contentRange || contentRange.start !== offset || contentRange.end < contentRange.start) {
          const error = new Error(`invalid Content-Range while resuming ${currentUrl}`)
          error.code = 'ERANGE'
          error.discardPart = true
          throw error
        }
        base = offset
        total = contentRange.total || 0
      }
      const lengthHeader = response.headers.get('content-length')
      const contentLength = lengthHeader === null ? undefined : Number(lengthHeader)
      if (contentLength !== undefined && (!Number.isFinite(contentLength) || contentLength < 0)) {
        throw new Error(`invalid Content-Length while downloading ${currentUrl}`)
      }
      if (status === 206 && contentLength !== undefined && contentLength !== contentRange.end - contentRange.start + 1) {
        const error = new Error(`Content-Length does not match Content-Range while resuming ${currentUrl}`)
        error.code = 'ERANGE'
        error.discardPart = true
        throw error
      }
      if (status === 200) total = contentLength || 0
      if (!total && options.expectedSize) total = Number(options.expectedSize)

      const append = status === 206 && offset > 0
      handle = await open(part, append ? 'a' : 'w')
      let received = 0
      if (response.body) {
        reader = response.body.getReader()
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          if (!chunk.value || chunk.value.length === 0) continue
          armIdle()
          let view = chunk.value
          while (view.length > 0) {
            const { bytesWritten } = await handle.write(view)
            if (!bytesWritten) throw new Error(`could not write to ${part}`)
            view = view.subarray(bytesWritten)
          }
          received += chunk.value.length
          if (onProgress) onProgress(base + received, total || options.expectedSize || 0)
        }
      }
      await handle.close()
      handle = undefined
      if (contentLength !== undefined && received !== contentLength) {
        const short = received < contentLength
        const error = new Error(short
          ? `short response while downloading ${currentUrl}: expected ${contentLength} bytes, got ${received}`
          : `response was longer than Content-Length while downloading ${currentUrl}`)
        error.code = short ? 'ESHORT' : 'EOVERLONG'
        if (!short) error.discardPart = true
        throw error
      }
      if (status === 206 && contentRange.total !== undefined && fileSize(part) !== contentRange.total) {
        const error = new Error(
          `partial range response while downloading ${currentUrl}: expected ${contentRange.total} bytes in total, have ${fileSize(part)}`,
        )
        error.code = 'ESHORT'
        throw error
      }
      if (options.expectedSize !== undefined && options.expectedSize !== null) {
        const size = fileSize(part)
        if (size !== Number(options.expectedSize)) {
          const error = new Error(`incomplete download for ${dest}: expected ${options.expectedSize} bytes, got ${size}`)
          error.code = size < Number(options.expectedSize) ? 'ESHORT' : 'ESIZE'
          if (size > Number(options.expectedSize)) error.discardPart = true
          throw error
        }
      }
      const verified = await verifyFile(part, { expectedSha256: options.expectedSha256 })
      rmSync(dest, { force: true })
      renameSync(part, dest)
      return { bytes: verified.size, total: total || verified.size, resumed: status === 206 && offset > 0, sha256: verified.sha256 }
    } catch (error) {
      if (reader) {
        try {
          await reader.cancel(error)
        } catch {
          // the response may already be closed
        }
      }
      if (handle) {
        try {
          await handle.close()
        } catch {
          // the file handle may already be closed
        }
      }
      if (signal && signal.aborted) throw abortError(signal)
      if (timeoutKind) throw timeoutError(timeoutKind, timeoutKind === 'idle' ? options.idleTimeoutMs : options.overallTimeoutMs, currentUrl)
      if (isAbortError(error)) throw abortError(signal)
      throw error
    } finally {
      clearTimers()
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Stream a URL to `<dest>.part`, then verify and rename it to `dest`.
 * Partial data is kept for resumable retries; aborts remove it cleanly.
 */
export async function download(url, dest, onProgress, signal, options = {}) {
  throwIfAborted(signal)
  if (typeof options === 'number') options = { redirects: options }
  const settings = {
    retries: 3,
    retryDelayMs: 500,
    idleTimeoutMs: 30_000,
    overallTimeoutMs: 30 * 60_000,
    redirects: 6,
    ...options,
  }
  mkdirSync(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  const startedAt = Date.now()
  let lastError

  try {
    for (let attempt = 0; attempt <= settings.retries; attempt += 1) {
      throwIfAborted(signal)
      try {
        return await downloadAttempt(url, dest, part, onProgress, signal, settings, startedAt)
      } catch (error) {
        if ((signal && signal.aborted) || isAbortError(error)) throw error
        lastError = error
        if (error.code === 'EHASHMISMATCH' || error.discardPart) discard(part)
        if (attempt >= settings.retries) break
        const elapsed = Date.now() - startedAt
        const remaining = settings.overallTimeoutMs > 0 ? settings.overallTimeoutMs - elapsed : Infinity
        if (remaining <= 0) {
          lastError = timeoutError('overall', settings.overallTimeoutMs, url)
          break
        }
        const delay = Math.min(settings.retryDelayMs * (2 ** attempt), Math.max(0, remaining - 1))
        if (delay > 0) await sleep(delay, signal)
      }
    }
  } catch (error) {
    if ((signal && signal.aborted) || isAbortError(error)) {
      discard(part)
      throw abortError(signal)
    }
    throw error
  }
  throw lastError || new Error(`download failed: ${url}`)
}
