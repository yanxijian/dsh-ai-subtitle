import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * A shared library that lives next to the projects directory, so terms and
 * background presets can be reused across projects.
 * @param projectDir - any project directory under the projects root.
 */
export function libraryPath(projectDir) {
  return join(dirname(resolve(projectDir)), '..', 'library.json')
}

export function emptyLibrary() {
  return { version: 1, terms: [], hints: [] }
}

export function loadLibrary(projectDir) {
  const file = libraryPath(projectDir)
  if (!existsSync(file)) return emptyLibrary()
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return {
      version: 1,
      terms: Array.isArray(data.terms) ? data.terms : [],
      hints: Array.isArray(data.hints) ? data.hints : [],
    }
  } catch {
    return emptyLibrary()
  }
}

export function saveLibrary(projectDir, data) {
  const file = libraryPath(projectDir)
  writeFileSync(
    file,
    JSON.stringify({ version: 1, terms: data.terms || [], hints: data.hints || [] }, null, 1) + '\n',
    'utf8',
  )
  return file
}

/** Add or replace a term by its Japanese spelling. */
export function upsertTerm(projectDir, term) {
  const library = loadLibrary(projectDir)
  const jp = String(term.jp || '').trim()
  const zh = String(term.zh || '').trim()
  if (!jp || !zh) throw new Error('术语需要日文和中文')
  const rest = library.terms.filter((item) => item.jp !== jp)
  rest.push({ jp, zh, kind: term.kind || 'term' })
  library.terms = rest
  saveLibrary(projectDir, library)
  return library
}

export function removeTerm(projectDir, jp) {
  const library = loadLibrary(projectDir)
  library.terms = library.terms.filter((item) => item.jp !== jp)
  saveLibrary(projectDir, library)
  return library
}

/** Save the current project glossary entries into the shared library. */
export function absorbProjectTerms(projectDir, terms) {
  const library = loadLibrary(projectDir)
  for (const term of terms) {
    const index = library.terms.findIndex((item) => item.jp === term.jp)
    const next = { jp: term.jp, zh: term.zh, kind: term.kind || 'term' }
    if (index >= 0) library.terms[index] = next
    else library.terms.push(next)
  }
  saveLibrary(projectDir, library)
  return library
}

/** Save or replace a background preset under its name. */
export function saveHintPreset(projectDir, preset) {
  const library = loadLibrary(projectDir)
  const name = String(preset.name || '').trim()
  if (!name) throw new Error('背景模板需要名称')
  const next = {
    id: String(preset.id || name).replace(/\s+/g, '-'),
    name,
    tags: Array.isArray(preset.tags) ? preset.tags : [],
    note: String(preset.note || ''),
  }
  const index = library.hints.findIndex((item) => item.name === name)
  if (index >= 0) library.hints[index] = next
  else library.hints.push(next)
  saveLibrary(projectDir, library)
  return library
}

export function removeHintPreset(projectDir, name) {
  const library = loadLibrary(projectDir)
  library.hints = library.hints.filter((item) => item.name !== name)
  saveLibrary(projectDir, library)
  return library
}
