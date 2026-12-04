/**
 * Admission guard for the panel's HTTP routes.
 *
 * The routes live on the same origin as the DSH web GUI, so the browser sends
 * the host's auth cookie with every panel request. `ctx.connection` owns that
 * check (Host/Origin trust plus browser authentication); when a host exposes
 * it, the plugin defers to it. Older or headless compositions without the
 * service fall back to the request-header checks below, which stop a page on
 * another origin from driving the routes through the browser.
 */

/**
 * Fallback rejection for hosts without `connection.requestRejection`.
 * @param headers - request headers (node:http lower-cased record or Headers).
 * @returns 403 for a cross-site or foreign-origin request, undefined otherwise.
 */
export function fallbackRejection(headers) {
  const read = (name) => {
    if (!headers) return undefined
    if (typeof headers.get === 'function') return headers.get(name)
    const value = headers[name]
    return Array.isArray(value) ? value[0] : value
  }
  const site = String(read('sec-fetch-site') || '').toLowerCase()
  if (site === 'cross-site') return 403
  const origin = read('origin')
  if (origin) {
    const host = read('host')
    if (!host) return 403
    try {
      if (new URL(origin).host !== host) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

/**
 * Decide whether one request may reach the panel API.
 * @param connection - `ctx.connection`, when the composition provides it.
 * @param request - node:http request carrying headers.
 * @returns rejection status (401/403) or null when the request may proceed.
 */
export function rejectRequest(connection, request) {
  if (connection && typeof connection.requestRejection === 'function') {
    try {
      const status = connection.requestRejection(request)
      return status === undefined ? null : status
    } catch {
      // A failing trust check must never fail open.
      return 403
    }
  }
  const status = fallbackRejection(request && request.headers ? request.headers : undefined)
  return status === undefined ? null : status
}
