import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * A shared term library that lives next to the projects directory. Version 2
 * groups terms and background presets into named sets, so a person's vocabulary
 * can be selected per project instead of applying to every video.
 *
 * { version: 2, sets: [{ id, title, terms: [{ jp, zh, kind }], hints: [{ id, name, tags, note }] }] }
 */

export function libraryPath(projectDir) {
  return join(dirname(resolve(projectDir)), '..', 'library.json')
}

export function libraryPathAtRoot(projectsRoot) {
  return join(resolve(projectsRoot), '..', 'library.json')
}

export function emptyLibrary() {
  return { version: 2, sets: [] }
}

const newId = (prefix) => prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)

function normalizeTerm(term) {
  if (!term || typeof term.jp !== 'string' || typeof term.zh !== 'string') return null
  const jp = term.jp.trim()
  const zh = term.zh.trim()
  if (!jp || !zh) return null
  return { jp, zh, kind: term.kind || 'term' }
}

function normalizeCorrection(item) {
  if (!item || typeof item.from !== 'string' || typeof item.to !== 'string') return null
  const from = item.from.trim()
  if (!from) return null
  return { from, to: item.to, reason: item.reason || '' }
}

function normalizeHint(hint) {
  if (!hint || typeof hint.name !== 'string' || !hint.name.trim()) return null
  const name = hint.name.trim()
  return {
    id: hint.id || name.replace(/\s+/g, '-'),
    name,
    tags: Array.isArray(hint.tags) ? hint.tags : [],
    note: String(hint.note || ''),
  }
}

/** Split a flat version 1 library into the two sets it actually mixed. */
function migrateFlat(data) {
  const terms = (Array.isArray(data.terms) ? data.terms : []).map(normalizeTerm).filter(Boolean)
  const hints = (Array.isArray(data.hints) ? data.hints : []).map(normalizeHint).filter(Boolean)
  // Version 1 had no sets; everything becomes one default set that the user can
  // split into named sets afterwards.
  return [{ id: 'set-default', title: '默认', default: true, terms, hints, corrections: [] }]
}

function readLibraryFile(file) {
  if (!existsSync(file)) return emptyLibrary()
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(data.sets)) {
      return {
        version: 2,
        sets: data.sets.map((set) => ({
          id: set.id || newId('set'),
          title: String(set.title || '未命名'),
          default: set.default === true,
          terms: (Array.isArray(set.terms) ? set.terms : []).map(normalizeTerm).filter(Boolean),
          corrections: (Array.isArray(set.corrections) ? set.corrections : []).map(normalizeCorrection).filter(Boolean),
          hints: (Array.isArray(set.hints) ? set.hints : []).map(normalizeHint).filter(Boolean),
        })),
      }
    }
    return { version: 2, sets: migrateFlat(data) }
  } catch {
    return emptyLibrary()
  }
}

function writeLibraryFile(file, library) {
  writeFileSync(
    file,
    JSON.stringify(
      {
        version: 2,
        sets: library.sets.map((set) => ({
          id: set.id,
          title: set.title,
          default: set.default === true,
          terms: set.terms,
          corrections: set.corrections || [],
          hints: set.hints,
        })),
      },
      null,
      1,
    ) + '\n',
    'utf8',
  )
  return file
}

export function loadLibrary(projectDir) {
  return readLibraryFile(libraryPath(projectDir))
}

export function saveLibrary(projectDir, library) {
  return writeLibraryFile(libraryPath(projectDir), library)
}

export function loadLibraryAtRoot(projectsRoot) {
  return readLibraryFile(libraryPathAtRoot(projectsRoot))
}

export function saveLibraryAtRoot(projectsRoot, library) {
  return writeLibraryFile(libraryPathAtRoot(projectsRoot), library)
}

function findSet(library, setId) {
  const set = library.sets.find((item) => item.id === setId)
  if (!set) throw new Error('术语库套不存在')
  return set
}

function saveAndReturn(dir, library) {
  saveLibrary(dir, library)
  return library
}

export function createSet(dir, title, isDefault = false) {
  const library = loadLibrary(dir)
  const name = String(title || '').trim()
  if (!name) throw new Error('套需要一个标题')
  if (isDefault === true) for (const set of library.sets) set.default = false
  library.sets.push({ id: newId('set'), title: name, default: isDefault === true, terms: [], hints: [] })
  return saveAndReturn(dir, library)
}

export function setDefault(dir, setId, isDefault) {
  const library = loadLibrary(dir)
  if (isDefault === true) for (const set of library.sets) set.default = false
  findSet(library, setId).default = isDefault === true
  return saveAndReturn(dir, library)
}

export function renameSet(dir, setId, title) {
  const library = loadLibrary(dir)
  const name = String(title || '').trim()
  if (!name) throw new Error('套需要一个标题')
  findSet(library, setId).title = name
  return saveAndReturn(dir, library)
}

export function deleteSet(dir, setId) {
  const library = loadLibrary(dir)
  library.sets = library.sets.filter((item) => item.id !== setId)
  return saveAndReturn(dir, library)
}

export function addSetTerm(dir, setId, term) {
  const library = loadLibrary(dir)
  const set = findSet(library, setId)
  const jp = String(term.jp || '').trim()
  const zh = String(term.zh || '').trim()
  if (!jp || !zh) throw new Error('术语需要日文和中文')
  set.terms = set.terms.filter((item) => item.jp !== jp)
  set.terms.push({ jp, zh, kind: term.kind || 'term' })
  return saveAndReturn(dir, library)
}

export function updateSetTerm(dir, setId, fromJp, term) {
  const library = loadLibrary(dir)
  const set = findSet(library, setId)
  const jp = String(term.jp || '').trim()
  const zh = String(term.zh || '').trim()
  if (!jp || !zh) throw new Error('术语需要日文和中文')
  const index = set.terms.findIndex((item) => item.jp === fromJp)
  if (index < 0) throw new Error('术语不存在')
  set.terms[index] = { jp, zh, kind: term.kind || 'term' }
  return saveAndReturn(dir, library)
}

export function removeSetTerm(dir, setId, jp) {
  const library = loadLibrary(dir)
  findSet(library, setId).terms = findSet(library, setId).terms.filter((item) => item.jp !== jp)
  return saveAndReturn(dir, library)
}

export function saveSetHint(dir, setId, preset) {
  const library = loadLibrary(dir)
  const set = findSet(library, setId)
  const name = String(preset.name || '').trim()
  if (!name) throw new Error('背景模板需要名称')
  const next = { id: preset.id || name.replace(/\s+/g, '-'), name, tags: Array.isArray(preset.tags) ? preset.tags : [], note: String(preset.note || '') }
  set.hints = set.hints.filter((item) => item.name !== name)
  set.hints.push(next)
  return saveAndReturn(dir, library)
}

export function removeSetHint(dir, setId, name) {
  const library = loadLibrary(dir)
  const set = findSet(library, setId)
  set.hints = set.hints.filter((item) => item.name !== name)
  return saveAndReturn(dir, library)
}

/** The default set always applies; the project's own selection follows it. */
export function effectiveSetIds(library, selected) {
  const fallback = library.sets.filter((set) => set.default === true).map((set) => set.id)
  return [...fallback, ...(selected || [])]
}

/** Terms of the sets a project selected, in selection order. */
export function selectedTerms(library, setIds) {
  const index = new Map(library.sets.map((set) => [set.id, set]))
  const terms = []
  const seen = new Set()
  for (const id of setIds || []) {
    const set = index.get(id)
    if (!set) continue
    for (const term of set.terms) {
      if (seen.has(term.jp)) continue
      seen.add(term.jp)
      terms.push(term)
    }
  }
  return terms
}

/** Corrections of the sets a project selected, in selection order. */
export function selectedCorrections(library, setIds) {
  const index = new Map(library.sets.map((set) => [set.id, set]))
  const corrections = []
  const seen = new Set()
  for (const id of setIds || []) {
    const set = index.get(id)
    if (!set) continue
    for (const rule of set.corrections || []) {
      if (seen.has(rule.from)) continue
      seen.add(rule.from)
      corrections.push(rule)
    }
  }
  return corrections
}

/** Background presets of the sets a project selected. */
export function selectedHints(library, setIds) {
  const index = new Map(library.sets.map((set) => [set.id, set]))
  const hints = []
  const seen = new Set()
  for (const id of setIds || []) {
    const set = index.get(id)
    if (!set) continue
    for (const hint of set.hints) {
      const key = set.id + '/' + hint.name
      if (seen.has(key)) continue
      seen.add(key)
      hints.push({ ...hint, setId: set.id, setTitle: set.title })
    }
  }
  return hints
}
