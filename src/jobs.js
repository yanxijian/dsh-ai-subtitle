let seq = 0
const jobs = new Map()

/** Build the error used when an aborted operation cannot continue. */
export function abortError(signal) {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  if (signal && signal.reason !== undefined) error.cause = signal.reason
  return error
}

export function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))
}

export function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal)
}

function errorWithLog(job, message) {
  return job.logFile ? `${message} (install log: ${job.logFile})` : message
}

export function startJob(kind, title, body, meta = {}) {
  const id = `j${++seq}-${Date.now().toString(36)}`
  const controller = new AbortController()
  const job = {
    id,
    kind,
    title,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    progress: { phase: 'starting', pct: 0, msg: '' },
    result: null,
    error: null,
    log: [],
    logFile: null,
    signal: controller.signal,
    controller,
    ...meta,
  }
  jobs.set(id, job)

  job.report = (pct, phase, msg) => {
    if (job.signal.aborted) return
    job.progress = { phase, pct: Math.max(0, Math.min(100, Math.round(pct))), msg: msg || '' }
  }
  job.note = (line) => {
    job.log.push(line)
    if (job.log.length > 60) job.log.shift()
  }

  job.promise = (async () => {
    try {
      job.result = await body(job)
      if (controller.signal.aborted) {
        job.status = 'cancelled'
        job.error = errorWithLog(job, '已取消')
      } else {
        job.status = 'done'
        job.report(100, 'done', '')
      }
    } catch (error) {
      if (controller.signal.aborted) {
        job.status = 'cancelled'
        job.error = errorWithLog(job, '已取消')
      } else {
        job.status = 'failed'
        job.error = errorWithLog(job, String((error && error.message) || error))
      }
    } finally {
      job.finishedAt = Date.now()
    }
  })()

  return job
}

export function cancelJob(id, reason = '已取消') {
  const job = jobs.get(id)
  if (!job || job.status !== 'running') return false
  job.note(`cancel requested (${reason})`)
  job.controller.abort(new Error(reason))
  job.status = 'cancelled'
  job.error = errorWithLog(job, reason)
  return true
}

export function removeJob(id) {
  const job = jobs.get(id)
  if (!job || job.status === 'running') return false
  jobs.delete(id)
  return true
}

export function removeFinishedJobs() {
  let removed = 0
  for (const [id, job] of jobs) {
    if (job.status !== 'running') {
      jobs.delete(id)
      removed += 1
    }
  }
  return removed
}

export function getJob(id) {
  return jobs.get(id)
}

export function listJobs() {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10)
}

export async function waitJob(id, ms) {
  const job = jobs.get(id)
  if (!job) return undefined
  if (job.status !== 'running') return job
  await Promise.race([job.promise, new Promise((resolve) => setTimeout(resolve, ms))])
  return job
}

export function describeJob(job) {
  const lines = []
  const elapsed = ((job.finishedAt || Date.now()) - job.startedAt) / 1000
  lines.push(`[${job.id}] ${job.kind} ${job.status} ${elapsed.toFixed(1)}s ${job.progress.pct}% ${job.progress.phase}${job.progress.msg ? ' - ' + job.progress.msg : ''}`)
  if (job.projectDir) lines.push(`project: ${job.projectDir}`)
  if (job.logFile) lines.push(`install log: ${job.logFile}`)
  for (const line of job.log.slice(-12)) lines.push(`  ${line}`)
  if (job.error) lines.push(`error: ${job.error}`)
  if (job.result) lines.push(`result: ${typeof job.result === 'string' ? job.result : JSON.stringify(job.result)}`)
  return lines.join('\n')
}

export function cancelAll(reason = '插件已卸载，任务取消') {
  for (const job of jobs.values()) {
    if (job.status === 'running') cancelJob(job.id, reason)
  }
}
