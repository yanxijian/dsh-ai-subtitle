import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * hints.json carries the user's context for the translator:
 *   { "tags": ["声优节目", "广播"], "note": "称呼口语化，第三人称用「她」" }  // cjk-ok: data sample
 * Tags and note are injected into every translation prompt for the project.
 */
export function hintsPath(projectDir) {
  return join(projectDir, 'hints.json')
}

export function loadHints(projectDir) {
  try {
    const data = JSON.parse(readFileSync(hintsPath(projectDir), 'utf8'))
    const tags = Array.isArray(data.tags) ? data.tags.filter((tag) => typeof tag === 'string' && tag.trim()) : []
    const note = typeof data.note === 'string' ? data.note : ''
    return { tags: tags.slice(0, 20), note }
  } catch {
    return { tags: [], note: '' }
  }
}

export function saveHints(projectDir, { tags, note }) {
  const parsed = (Array.isArray(tags) ? tags : []).map((tag) => String(tag).trim()).filter(Boolean)
  const clean = {
    tags: [...new Set(parsed)].slice(0, 20),
    note: String(note || '').trim(),
  }
  writeFileSync(hintsPath(projectDir), JSON.stringify(clean, null, 2) + '\n', 'utf8')
  return clean
}
