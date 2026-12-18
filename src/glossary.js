import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { effectiveSetIds, loadLibrary, selectedCorrections, selectedTerms } from './library.js'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'

/**
 * glossary.json sits next to cues.json:
 *
 * {
 *   "version": 1,
 *   "strict": false,
 *   "terms": [{ "jp": "<japanese>", "zh": "<required chinese>", "kind": "name" }],
 *   "corrections": [{ "from": "<as heard>", "to": "<correct>", "reason": "ASR mishearing" }]
 * }
 *
 * `terms` constrain the Chinese rendering; `corrections` rewrite the Japanese side
 * before it is stored, so a misheard name never reaches the cue file.
 */
export function glossaryPath(projectDir) {
  return join(projectDir, 'glossary.json')
}

const isText = (value) => typeof value === 'string' && value.trim().length > 0

function readGlossary(path) {
  const empty = { path, exists: false, strict: false, terms: [], corrections: [], errors: [] }
  if (!path || !existsSync(path)) return empty
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { ...empty, exists: true, errors: [`glossary.json is not valid JSON: ${error.message}`] }
  }
  const errors = []
  if (data.version !== 1) errors.push('version must be 1')

  const terms = []
  for (const [index, term] of (Array.isArray(data.terms) ? data.terms : []).entries()) {
    if (!term || !isText(term.jp) || !isText(term.zh)) {
      errors.push(`terms[${index}] needs non-empty jp and zh`)
      continue
    }
    terms.push({ jp: term.jp.trim(), zh: term.zh.trim(), kind: term.kind || 'term' })
  }

  const corrections = []
  for (const [index, item] of (Array.isArray(data.corrections) ? data.corrections : []).entries()) {
    if (!item || !isText(item.from) || typeof item.to !== 'string') {
      errors.push(`corrections[${index}] needs non-empty from and a to string`)
      continue
    }
    corrections.push({ from: item.from, to: item.to, reason: item.reason || '' })
  }

  return {
    path,
    exists: true,
    strict: data.strict === true,
    sets: Array.isArray(data.sets) ? data.sets.filter((id) => typeof id === 'string' && id) : [],
    terms,
    corrections,
    errors,
  }
}

/**
 * Load a project glossary and merge the shared library terms into it. A term in
 * the project wins over the same spelling in the library.
 * @param path - path to glossary.json (a bare path is read without merging).
 */
export function loadGlossary(path) {
  const glossary = readGlossary(path)
  if (path && basename(path) === 'glossary.json' && Array.isArray(glossary.terms)) {
    const library = loadLibrary(dirname(path))
    const extra = selectedTerms(library, effectiveSetIds(library, glossary.sets || [])).filter(
      (term) => !glossary.terms.some((item) => item.jp === term.jp),
    )
    if (extra.length > 0) glossary.terms = [...glossary.terms, ...extra]
    const rules = selectedCorrections(library, effectiveSetIds(library, glossary.sets || [])).filter(
      (rule) => !glossary.corrections.some((item) => item.from === rule.from),
    )
    if (rules.length > 0) glossary.corrections = [...glossary.corrections, ...rules]
  }
  return glossary
}

/** Literal replacements, longest source first so a short rule cannot eat a long one. */
export function applyCorrections(text, corrections) {
  let output = text
  const hits = []
  const ordered = [...corrections].sort((left, right) => right.from.length - left.from.length)
  for (const rule of ordered) {
    if (!rule.from || !output.includes(rule.from)) continue
    output = output.split(rule.from).join(rule.to)
    hits.push(rule)
  }
  return { text: output, hits }
}

/** Terms whose Japanese form appears here; `missing` lists the ones the Chinese lacks. */
export function checkTerms(jp, zh, terms) {
  const hits = []
  const missing = []
  for (const term of terms) {
    if (!jp.includes(term.jp)) continue
    const required = term.zh.trim()
    const hit = required.length === 0 || zh.includes(required)
    hits.push(term)
    if (!hit) missing.push(term)
  }
  return { hits, missing }
}

/** Every term that appears anywhere in a Japanese block, for the batch header. */
export function termsInText(text, terms) {
  return terms.filter((term) => text.includes(term.jp))
}

// ---------------------------------------------------------------- CSV exchange

const CSV_HEADER = 'type,jp,zh,note'

function escapeField(value) {
  const text = String(value === undefined || value === null ? '' : value)
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}

function splitCsvLine(line) {
  const fields = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (quoted) {
      if (character === '"') {
        if (line[index + 1] === '"') {
          current += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        current += character
      }
      continue
    }
    if (character === '"') {
      quoted = true
      continue
    }
    if (character === ',') {
      fields.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (quoted) return { fields: [], error: 'unterminated quote' }
  fields.push(current)
  return { fields, error: '' }
}

/** One portable table so the glossary can live in a spreadsheet. */
export function toCsv(glossary) {
  const lines = [CSV_HEADER]
  for (const term of glossary.terms) lines.push(['term', term.jp, term.zh, term.kind || ''].map(escapeField).join(','))
  for (const rule of glossary.corrections) {
    lines.push(['correction', rule.from, rule.to, rule.reason || ''].map(escapeField).join(','))
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

export function fromCsv(text) {
  const body = String(text || '').replace(/^\uFEFF/, '')
  const terms = []
  const corrections = []
  const errors = []
  body.split(/\r?\n/).forEach((raw, position) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const parsed = splitCsvLine(line)
    if (parsed.error) {
      errors.push(`line ${position + 1}: ${parsed.error}`)
      return
    }
    const fields = parsed.fields
    const type = (fields[0] || '').trim().toLowerCase()
    if (type === 'type') return
    const jp = (fields[1] || '').trim()
    const zh = (fields[2] || '').trim()
    const note = (fields[3] || '').trim()
    if (type === 'term') {
      if (!jp || !zh) {
        errors.push(`line ${position + 1}: a term needs jp and zh`)
        return
      }
      terms.push({ jp, zh, kind: note || 'term' })
      return
    }
    if (type === 'correction') {
      if (!jp) {
        errors.push(`line ${position + 1}: a correction needs the source text`)
        return
      }
      corrections.push({ from: jp, to: zh, reason: note })
      return
    }
    errors.push(`line ${position + 1}: unknown type "${type}" (use term or correction)`)
  })
  return { terms, corrections, errors }
}

/** Merge an imported table into a glossary, reporting what actually changed. */
export function mergeGlossary(existing, incoming, options = {}) {
  const merge = options.merge !== false
  const terms = merge ? [...existing.terms] : []
  const corrections = merge ? [...existing.corrections] : []
  const termIndex = new Map(terms.map((term) => [term.jp, term]))
  const correctionIndex = new Map(corrections.map((rule) => [rule.from, rule]))

  let added = 0
  let updated = 0
  for (const term of incoming.terms) {
    const current = termIndex.get(term.jp)
    if (!current) {
      terms.push(term)
      termIndex.set(term.jp, term)
      added += 1
      continue
    }
    if (current.zh !== term.zh || (current.kind || '') !== (term.kind || '')) {
      current.zh = term.zh
      current.kind = term.kind
      updated += 1
    }
  }
  for (const rule of incoming.corrections) {
    const current = correctionIndex.get(rule.from)
    if (!current) {
      corrections.push(rule)
      correctionIndex.set(rule.from, rule)
      added += 1
      continue
    }
    if (current.to !== rule.to || (current.reason || '') !== (rule.reason || '')) {
      current.to = rule.to
      current.reason = rule.reason
      updated += 1
    }
  }

  return {
    glossary: { version: 1, strict: existing.strict, sets: existing.sets || [], terms, corrections },
    summary: { added, updated, merged: merge, total: terms.length + corrections.length },
  }
}

export function saveGlossary(path, glossary) {
  const payload = { version: 1, strict: glossary.strict === true, sets: Array.isArray(glossary.sets) ? glossary.sets : [], terms: glossary.terms, corrections: glossary.corrections }
  writeJsonAtomic(path, payload, { indent: 2, backups: 1 })
  return payload
}

/** Read a glossary table from an HTTP(S) URL, for a document kept online. */
export async function fetchGlossaryText(url, options = {}) {
  const timeoutMs = options.timeoutMs || 15000
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'dsh-ai-subtitle', accept: 'text/csv, text/plain, */*' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} while fetching ${url}`)
  const text = await response.text()
  if (text.length > 1024 * 1024) throw new Error('the glossary document is larger than 1 MB')
  return text
}
