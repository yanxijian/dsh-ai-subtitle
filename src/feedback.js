import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'

/**
 * feedback.json keeps the user's notes for the model:
 *
 * { "version": 1, "items": [{ "batch": "1-60", "range": "12-12", "note": "…" }] }
 *
 * A missing `range` is a batch-wide note. Notes are fed into the next
 * translation prompt for their batch; nothing here calls a model.
 */
export function feedbackPath(projectDir) {
  return join(projectDir, 'feedback.json')
}

export function loadFeedback(projectDir) {
  const path = feedbackPath(projectDir)
  if (!existsSync(path)) return { path, items: [] }
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    const items = Array.isArray(data.items) ? data.items : []
    return {
      path,
      items: items.filter((item) => item && typeof item.note === 'string' && item.note.trim() && item.batch),
    }
  } catch {
    return { path, items: [] }
  }
}

/** Add or replace one note; the same batch+range keeps a single latest note. */
export function saveFeedback(projectDir, { batch, range, note }) {
  const { items } = loadFeedback(projectDir)
  const target = items.findIndex((item) => item.batch === batch && (item.range || '') === (range || ''))
  const entry = { batch, range: range || '', note: String(note).trim(), at: new Date().toISOString() }
  if (target >= 0) items[target] = entry
  else items.push(entry)
  writeJsonAtomic(feedbackPath(projectDir), { version: 1, items }, { indent: 2, backups: 1 })
  return entry
}

export function clearFeedback(projectDir, filter = {}) {
  const { items } = loadFeedback(projectDir)
  const kept = items.filter((item) => {
    if (filter.batch && item.batch !== filter.batch) return true
    if (filter.range && (item.range || '') !== filter.range) return true
    return false
  })
  writeJsonAtomic(feedbackPath(projectDir), { version: 1, items: kept }, { indent: 2, backups: 1 })
  return items.length - kept.length
}

/** Notes that apply to one batch, in a form the prompt can quote. */
export function feedbackForBatch(projectDir, batch) {
  const { items } = loadFeedback(projectDir)
  return items
    .filter((item) => item.batch === batch)
    .map((item) => (item.range ? `第 ${item.range} 条：${item.note}` : `整批：${item.note}`))
}
