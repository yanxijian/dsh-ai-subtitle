import { createWriteStream, rmSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { get as httpGet } from 'node:http'
import { URL } from 'node:url'
import { abortError, isAbortError } from './jobs.js'

function discard(dest) {
  try {
    rmSync(dest, { force: true })
  } catch {
    // nothing to remove
  }
}

/**
 * Stream a URL to disk. Aborting (or a failed response) removes the partial file
 * so a cancelled install never leaves a truncated archive in the cache.
 */
export function download(url, dest, onProgress, signal, redirects = 6) {
  if (signal && signal.aborted) return Promise.reject(abortError(signal))

  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const get = target.protocol === 'http:' ? httpGet : httpsGet
    let finished = false
    let handedOff = false
    let request
    const removeAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (request) request.destroy(abortError(signal))
    }
    request = get(
      target,
      { headers: { 'user-agent': 'dsh-ai-subtitle', accept: '*/*' } },
      (response) => {
        const status = response.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects > 0) {
          response.resume()
          const next = new URL(response.headers.location, target).toString()
          handedOff = true
          removeAbort()
          resolve(download(next, dest, onProgress, signal, redirects - 1))
          return
        }
        if (status !== 200) {
          response.resume()
          handedOff = true
          removeAbort()
          reject(new Error(`HTTP ${status} while downloading ${url}`))
          return
        }

        const total = Number(response.headers['content-length'] || 0)
        const out = createWriteStream(dest)
        let received = 0
        let settled = false
        const fail = (error) => {
          if (settled) return
          settled = true
          finished = true
          removeAbort()
          out.destroy()
          discard(dest)
          reject((signal && signal.aborted) || isAbortError(error) ? abortError(signal) : error)
        }

        out.on('error', fail)
        response.on('error', fail)
        response.on('data', (chunk) => {
          received += chunk.length
          if (onProgress) onProgress(received, total)
        })
        out.on('finish', () => {
          if (settled) return
          settled = true
          finished = true
          removeAbort()
          out.close(() => resolve({ bytes: received, total }))
        })
        response.pipe(out)
      },
    )

    request.on('error', (error) => {
      if (handedOff || finished) return
      removeAbort()
      discard(dest)
      reject((signal && signal.aborted) || isAbortError(error) ? abortError(signal) : error)
    })

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
