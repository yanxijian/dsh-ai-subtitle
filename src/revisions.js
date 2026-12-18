import { createHash } from 'node:crypto'

/** A typed conflict for a write prepared against a stale cues snapshot. */
export class CuesChangedError extends Error {
  constructor(message = '字幕已被其他操作修改，请重新打开项目后再试') {
    super(message)
    this.name = 'CuesChangedError'
    this.code = 'CUES_CHANGED'
  }
}

function normalizedCue(cue) {
  return [
    Number(cue.from),
    Number(cue.to),
    String(cue.jp ?? ''),
    String(cue.zh ?? ''),
    cue.skip === true,
    Number.isFinite(cue.start) ? cue.start : null,
    Number.isFinite(cue.end) ? cue.end : null,
  ]
}

/** Stable content hash of cues; formatting and unrelated fields do not matter. */
export function cuesFingerprint(cues) {
  const list = Array.isArray(cues) ? cues : []
  return createHash('sha256').update(JSON.stringify(list.map(normalizedCue))).digest('hex')
}

export function sameCueContent(left, right) {
  return cuesFingerprint(left) === cuesFingerprint(right)
}
