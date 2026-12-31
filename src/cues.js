import { readFileSync } from 'node:fs'
import { writeTextAtomic } from './atomic.js'
import { endsWithQuestion, normalizeTerminal } from './punct.js'

export function loadCues(paths) {
  const cues = []
  for (const path of paths) {
    const list = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(list)) throw new Error(`${path}: expected an array of cues`)
    cues.push(...list)
  }
  return cues
}

/**
 * Coverage must be contiguous. A single long fragment may be split into several
 * cues, which then repeat the same from=to index back to back; that is allowed.
 */
export function validateCues(cues, total, options = {}) {
  const errors = []
  if (cues.length === 0) return { ok: false, errors: ['no cues'] }
  // Coverage starts at the first fragment, not at whatever the first cue says.
  // Initialising from cues[0] let a file starting at fragment 5 pass while
  // silently dropping the opening subtitles from the export.
  let cursor = 1
  let previous = null
  let lastTo = 0
  for (const cue of cues) {
    const from = Number(cue.from)
    const to = Number(cue.to)
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      errors.push(`non-integer range: ${JSON.stringify(cue).slice(0, 80)}`)
      continue
    }
    if (to < from) {
      errors.push(`invalid range ${from}-${to}`)
      continue
    }
    if (from < 1 || to > total) {
      errors.push(`range ${from}-${to} is outside 1-${total}`)
      continue
    }
    // Consecutive cues with the same range are one sentence split into several
    // subtitles; their explicit start/end carries the timing.
    const repeats = previous !== null && from === previous.from && to === previous.to
    const closesSplit = previous !== null && from === previous.from && to > previous.to
    if (!repeats && !closesSplit && from !== cursor) {
      errors.push(`expected from=${cursor}, got ${from} (…${String(cue.jp).slice(0, 20)})`)
    }
    if (!repeats) {
      cursor = Math.max(cursor, to + 1)
      lastTo = Math.max(lastTo, to)
      previous = { from, to }
    }
  }
  // Export needs the whole file; an incremental write only needs a contiguous prefix.
  if (options.requireFull !== false && lastTo !== total) errors.push(`coverage ends at ${lastTo}, expected ${total}`)
  return { ok: errors.length === 0, errors: errors.slice(0, 20) }
}

/** Panel-facing wording for the coverage problems written by validateCues. */
export function describeCoverageErrors(errors) {
  const list = Array.isArray(errors) ? errors : []
  return list.map((line) => {
    const text = String(line)
    const ends = text.match(/^coverage ends at (\d+), expected (\d+)/)
    if (ends) return `字幕只覆盖到第 ${ends[1]} 句，应该有 ${ends[2]} 句`
    const from = text.match(/^expected from=(\d+), got (\d+)/)
    if (from) return `第 ${from[2]} 句的位置对不上：这里应该是第 ${from[1]} 句`
    if (/^no cues$/.test(text)) return '还没有字幕内容'
    if (/^invalid range/.test(text)) return `有一处句子的范围无效：${text}`
    if (/^non-integer range/.test(text)) return `有一处句子的编号不是整数：${text}`
    return text
  })
}

export function cueStats(rows) {
  const durations = rows.map((row) => (row.end - row.start) / 1000)
  const chars = rows.map((row) => row.jp.length)
  const sum = (list) => list.reduce((a, b) => a + b, 0)
  return {
    cues: rows.length,
    avgDuration: +(sum(durations) / rows.length).toFixed(2),
    maxDuration: +Math.max(...durations).toFixed(2),
    minDuration: +Math.min(...durations).toFixed(2),
    avgJpChars: +(sum(chars) / rows.length).toFixed(1),
    maxJpChars: Math.max(...chars),
    totalJpChars: sum(chars),
    totalZhChars: sum(rows.map((row) => row.zh.length)),
  }
}

function clock(ms) {
  const total = Math.max(0, Math.round(ms))
  const h = Math.floor(total / 3600000)
  const m = Math.floor((total % 3600000) / 60000)
  const s = Math.floor((total % 60000) / 1000)
  const frac = total % 1000
  const pad = (value, width) => String(value).padStart(width, '0')
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(frac, 3)}`
}

// Group consecutive cues so a fragment split into several cues can share its time.
// A cue that carries its own start/end is a run of its own: the override wins.
function cueRuns(cues) {
  const runs = []
  for (const cue of cues) {
    const from = Number(cue.from)
    const to = Number(cue.to)
    const fixed = Number.isFinite(cue.start) || Number.isFinite(cue.end)
    const skip = cue.skip === true
    const previous = runs[runs.length - 1]
    const sameFragment =
      previous && !fixed && !skip && !previous.fixed && !previous.skip && from === to && previous.from === from && previous.to === to
    if (sameFragment) previous.items.push(cue)
    else runs.push({ from, to, fixed, skip, items: [cue] })
  }
  return runs
}

function sentences(text) {
  return text
    .split(/(?<=[。！？])/)
    .map((part) => part.trim())
    .filter(Boolean)
}

/**
 * A long cue whose Japanese and Chinese both split into the same number of
 * sentences becomes one cue per sentence, timed by Japanese character share.
 */
function splitLongRows(rows, maxDuration) {
  const out = []
  for (const row of rows) {
    if (row.end - row.start <= maxDuration) {
      out.push(row)
      continue
    }
    const jp = sentences(row.jp)
    const zh = sentences(row.zh)
    if (jp.length < 2 || zh.length !== jp.length) {
      out.push(row)
      continue
    }
    const weights = jp.map((part) => Math.max(1, part.length))
    const total = weights.reduce((a, b) => a + b, 0)
    let cursor = row.start
    jp.forEach((part, index) => {
      const span = (row.end - row.start) * (weights[index] / total)
      const end = index === jp.length - 1 ? row.end : cursor + span
      out.push({ start: cursor, end, jp: part, zh: zh[index] })
      cursor = end
    })
  }
  return out
}

function seconds(value, fallbackMs) {
  const number = Number(value)
  return Number.isFinite(number) ? number * 1000 : fallbackMs
}

/**
 * Effective start/end per cue, aligned with the cue array. Used by the editor so
 * pieces that share one fragment show their own slice instead of the whole span.
 */
export function deriveCueTimes(fragments, cues) {
  const times = []
  for (const run of cueRuns(cues)) {
    const first = fragments[run.from - 1] || { start: 0 }
    const last = fragments[run.to - 1] || { end: 0 }
    const spanStart = Number(first.start) * 1000 || 0
    const spanEnd = Number(last.end) * 1000 || 0

    if (run.skip) {
      times.push({ start: spanStart / 1000, end: spanEnd / 1000, fixed: false, skip: true })
      continue
    }
    if (run.fixed) {
      for (const item of run.items) {
        const start = seconds(item.start, spanStart)
        times.push({ start: start / 1000, end: Math.max(start + 200, seconds(item.end, spanEnd)) / 1000, fixed: true })
      }
      continue
    }
    if (run.items.length === 1) {
      times.push({ start: spanStart / 1000, end: spanEnd / 1000, fixed: false })
      continue
    }
    const weights = run.items.map((item) => Math.max(1, String(item.jp || '').replace(/[\s、。？！]/g, '').length))
    const total = weights.reduce((a, b) => a + b, 0)
    let cursor = spanStart
    run.items.forEach((item, index) => {
      const share = (spanEnd - spanStart) * (weights[index] / total)
      const end = index === run.items.length - 1 ? spanEnd : cursor + share
      times.push({ start: cursor / 1000, end: end / 1000, fixed: false })
      cursor = end
    })
  }
  return times
}

export function buildRows(fragments, cues, options = {}) {
  const minDuration = (options.minDuration ?? 1.2) * 1000
  const maxDuration = (options.maxDuration ?? 9) * 1000
  const rows = []
  for (const run of cueRuns(cues)) {
    if (run.skip) continue
    const first = fragments[run.from - 1]
    const last = fragments[run.to - 1]
    if (!first || !last) throw new Error(`cue ${run.from}-${run.to} is outside the fragment list`)
    const spanStart = first.start * 1000
    const spanEnd = last.end * 1000

    if (run.fixed) {
      for (const item of run.items) {
        const start = seconds(item.start, spanStart)
        const end = Math.max(start + 200, seconds(item.end, spanEnd))
        rows.push({ start, end, jp: String(item.jp || '').trim(), zh: String(item.zh || '').trim() })
      }
      continue
    }

    if (run.items.length === 1) {
      rows.push({ start: spanStart, end: spanEnd, jp: run.items[0].jp.trim(), zh: run.items[0].zh.trim() })
      continue
    }

    // One fragment split into several cues: share its span by text length.
    const weights = run.items.map((item) => Math.max(1, item.jp.replace(/[\s、。？！]/g, '').length))
    const total = weights.reduce((a, b) => a + b, 0)
    let cursor = spanStart
    run.items.forEach((item, index) => {
      const share = (spanEnd - spanStart) * (weights[index] / total)
      const end = index === run.items.length - 1 ? spanEnd : cursor + share
      rows.push({ start: seconds(item.start, cursor), end: seconds(item.end, end), jp: item.jp.trim(), zh: item.zh.trim() })
      cursor = end
    })
  }
  const splitRows = splitLongRows(rows, maxDuration)
  for (let i = 0; i < splitRows.length; i += 1) {
    const row = splitRows[i]
    if (row.end - row.start < minDuration) row.end = row.start + minDuration
    const next = splitRows[i + 1]
    if (next && row.end > next.start - 40) {
      // A minimum duration must not create an overlap when two short lines are
      // close together: shorten this row to the gap instead of extending it.
      const beforeNext = next.start - 40
      row.end = beforeNext > row.start ? beforeNext : row.start + 1
      if (next.start <= row.end) next.start = row.end + 40
    }
  }
  return splitRows
}

export function toSrt(rows) {
  const lines = []
  rows.forEach((row, index) => {
    lines.push(String(index + 1))
    lines.push(`${clock(row.start)} --> ${clock(row.end)}`)
    lines.push(row.jp)
    if (row.zh) lines.push(row.zh)
    lines.push('')
  })
  return lines.join('\r\n')
}

export function writeSrt(path, rows) {
  writeTextAtomic(path, '\uFEFF' + toSrt(rows), { backups: 1 })
}

/**
 * Merge adjacent short cues so a one-word answer does not become a subtitle of
 * its own. Conservative by default: both sides must be short, close in time,
 * and carry no manual timing or skip marker.
 * @param cues - cues ordered by fragment range.
 * @param fragments - asr fragments, for cue times and gaps.
 * @param options - thresholds; the defaults match the panel's wording.
 * @returns the merged list plus how many merges happened.
 */
export function mergeShortCues(cues, fragments, options = {}) {
  const maxGapMs = options.maxGapMs ?? 800
  const maxEachChars = options.maxEachChars ?? 10
  const maxCombinedChars = options.maxCombinedChars ?? 24
  const maxSpanMs = options.maxSpanMs ?? 6500
  // Interjections stay on their own line instead of disappearing into the next
  // sentence; merging two of them still works when both are longer than this.
  const keepStandaloneChars = options.keepStandaloneChars ?? 3
  const startMs = (cue) => Math.round((cue.start !== undefined ? Number(cue.start) : fragments[cue.from - 1].start) * 1000)
  const endMs = (cue) => Math.round((cue.end !== undefined ? Number(cue.end) : fragments[cue.to - 1].end) * 1000)
  const mergeable = (cue) => !cue.skip && cue.start === undefined && cue.end === undefined && String(cue.zh || '').trim() !== ''

  const merged = []
  let count = 0
  for (const cue of cues) {
    const previous = merged[merged.length - 1]
    if (
      previous
      && mergeable(previous)
      && mergeable(cue)
      && Number(previous.to) + 1 === Number(cue.from)
      && startMs(cue) - endMs(previous) <= maxGapMs
      && endMs(cue) - startMs(previous) <= maxSpanMs
      // Repeated lines are real speech: keep both subtitles instead of folding
      // them into one.
      && String(previous.zh || '') !== String(cue.zh || '')
      && String(previous.jp || '') !== String(cue.jp || '')
      // A question followed by an answer is two utterances; merging them puts
      // the question mark in the middle of the line.
      && !endsWithQuestion(previous.zh)
      && !endsWithQuestion(previous.jp)
      && String(previous.zh).length > keepStandaloneChars
      && String(cue.zh).length > keepStandaloneChars
      && String(previous.zh).length <= maxEachChars
      && String(cue.zh).length <= maxEachChars
      && String(previous.zh).length + String(cue.zh).length <= maxCombinedChars
    ) {
      merged[merged.length - 1] = {
        from: previous.from,
        to: cue.to,
        jp: joinJapanese(previous.jp, cue.jp),
        zh: joinClauses(previous.zh, cue.zh),
      }
      count += 1
      continue
    }
    merged.push({ ...cue })
  }
  return {
    cues: merged.map((cue) => (cue.skip ? cue : { ...cue, zh: normalizeTerminal(cue.zh, cue.jp) })),
    merged: count,
  }
}

/** Join two clauses, keeping a separator when the left side would otherwise run on. */
/** Same rule for Japanese: keep punctuation, add a period between clauses. */
function joinJapanese(left, right) {
  const a = String(left || '').trim()
  const b = String(right || '').trim()
  if (!a) return b
  if (!b) return a
  if (/[、。？！…?!.,;:]$/.test(a) || /^[、。？！…?!.,;:]/.test(b)) return a + b
  return a.length >= 3 || b.length >= 3 ? a + '。' + b : a + b
}

function joinClauses(left, right) {
  const a = String(left || '').trim()
  const b = String(right || '').trim()
  if (!a) return b
  if (!b) return a
  if (/[，。？！…、；：?!.,;:]$/.test(a) || /^[，。？！…、；：?!.,;:]/.test(b)) return a + b
  // A merged line is read in one breath. A full stop here would cut a sentence
  // that ASR only split between fragments; a comma keeps the clause flowing.
  return a.length >= 3 || b.length >= 3 ? a + '，' + b : a + b
}

/** Split one text into chunks no longer than max, preferring punctuation and spaces. */
function chunkText(value, max) {
  const tokens = value.match(/[^\s，。？！；、…：]+\s*|[，。？！；、…：]+\s*/g) || [value]
  const chunks = []
  let current = ''
  for (const token of tokens) {
    if (!current) {
      current = token
      continue
    }
    if ((current + token).trim().length <= max) current += token
    else {
      chunks.push(current.trim())
      current = token
    }
  }
  if (current.trim()) chunks.push(current.trim())
  const out = []
  for (const chunk of chunks) {
    if (chunk.length <= max) {
      out.push(chunk)
      continue
    }
    let rest = chunk
    while (rest.length > max) {
      let cut = rest.lastIndexOf(' ', max)
      if (cut <= 0) cut = max
      out.push(rest.slice(0, cut).trim())
      rest = rest.slice(cut).trim()
    }
    if (rest) out.push(rest)
  }
  return out
}

const CLAUSE_PATTERN = /[^、。，！？…?!．；：]+[、。，！？…?!．；：]*/g
const WORDLIKE = /[\p{L}\p{N}]/u

function hasWordLike(value) {
  return WORDLIKE.test(String(value || ''))
}

/** Natural clauses; anything before the first match is kept as a separate atom. */
function clausesOf(value) {
  const text = String(value || '')
  const out = []
  let last = 0
  for (const match of text.matchAll(CLAUSE_PATTERN)) {
    if (match.index > last) {
      const gap = text.slice(last, match.index).trim()
      if (gap) out.push(gap)
    }
    const part = match[0].trim()
    if (part) out.push(part)
    last = match.index + match[0].length
  }
  if (last < text.length) {
    const tail = text.slice(last).trim()
    if (tail) out.push(tail)
  }
  return out.length > 0 ? out : [text.trim()].filter(Boolean)
}

/** Word-like tokens for CJK text, used only when punctuation is insufficient. */
function wordsOf(value, locale) {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(locale, { granularity: 'word' })
      // Keep whitespace tokens so Latin words inside a Japanese cue do not
      // become concatenated when only word boundaries are available.
      const pieces = Array.from(segmenter.segment(String(value || '')), (entry) => entry.segment).filter((entry) => entry.length > 0)
      if (pieces.length > 1) return pieces
    }
  } catch {
    // Older runtimes without Intl.Segmenter fall through to the character cut.
  }
  return []
}

/**
 * Attach punctuation/space-only tokens to their neighbouring word so that a
 * split never produces a punctuation-only cue.
 */
function attachBoundaryPunctuation(atoms) {
  const out = []
  let pending = ''
  for (const atom of atoms) {
    if (hasWordLike(atom)) {
      out.push(pending + atom)
      pending = ''
    } else if (out.length > 0 && !pending) {
      out[out.length - 1] += atom
    } else {
      pending += atom
    }
  }
  if (pending) {
    if (out.length > 0) out[out.length - 1] += pending
    else if (pending.trim()) out.push(pending)
  }
  return out.filter((part) => part.trim())
}

function wordUnits(value, locale) {
  return attachBoundaryPunctuation(wordsOf(value, locale))
}

/**
 * Group consecutive atoms into count parts close to equal visual length.
 * Clauses and words are never cut; only boundaries between them move.
 */
function groupAtoms(atoms, count) {
  const n = atoms.length
  if (count <= 0) return []
  if (count === 1) return [atoms.join('').trim()]
  if (n < count) return null
  const prefix = [0]
  for (const atom of atoms) prefix.push(prefix[prefix.length - 1] + atom.length)
  const total = prefix[n]
  const target = total / count
  const inf = Number.POSITIVE_INFINITY
  const cost = Array.from({ length: count + 1 }, () => Array(n + 1).fill(inf))
  const from = Array.from({ length: count + 1 }, () => Array(n + 1).fill(-1))
  cost[0][0] = 0
  for (let groups = 1; groups <= count; groups += 1) {
    for (let end = groups; end <= n - (count - groups); end += 1) {
      for (let start = groups - 1; start < end; start += 1) {
        if (!Number.isFinite(cost[groups - 1][start])) continue
        const length = prefix[end] - prefix[start]
        const next = cost[groups - 1][start] + (length - target) ** 2
        if (next < cost[groups][end]) {
          cost[groups][end] = next
          from[groups][end] = start
        }
      }
    }
  }
  if (!Number.isFinite(cost[count][n])) return null
  const bounds = []
  let end = n
  for (let groups = count; groups >= 1; groups -= 1) {
    const start = from[groups][end]
    bounds.unshift([start, end])
    end = start
  }
  return bounds.map(([start, finish]) => atoms.slice(start, finish).join('').trim()).filter(Boolean)
}

function splitByCharacters(value, count) {
  const chars = Array.from(String(value || '').trim())
  if (chars.length === 0) return []
  const parts = []
  let start = 0
  for (let index = 0; index < count && start < chars.length; index += 1) {
    const remainingParts = count - index
    const remaining = chars.length - start
    const size = Math.max(1, Math.ceil(remaining / remainingParts))
    parts.push(chars.slice(start, start + size).join('').trim())
    start += size
  }
  if (start < chars.length) parts.push(chars.slice(start).join('').trim())
  return parts.filter(Boolean)
}

function compactText(value) {
  return String(value || '').replace(/\s+/g, '')
}

/**
 * Split CJK text into at most count parts.  Prefer punctuation clauses, then
 * word boundaries; a raw character cut can split a word in the middle.
 */
function splitAtoms(value, count, locale) {
  const text = String(value || '').trim()
  if (!text) return []
  if (count <= 1) return [text]
  const clauses = attachBoundaryPunctuation(clausesOf(text))
  if (clauses.length >= count) {
    const grouped = groupAtoms(clauses, count)
    if (grouped && compactText(grouped.join('')) === compactText(text)) return grouped
  }
  // When there are fewer natural clauses than requested parts, use word units
  // and accept fewer parts rather than cutting inside a word or an English
  // token.  Callers use the actual returned count for timing and alignment.
  const units = wordUnits(text, locale)
  if (units.length > 0) {
    const grouped = groupAtoms(units, Math.min(count, units.length))
    if (grouped && compactText(grouped.join('')) === compactText(text)) return grouped
  }
  if (clauses.length > 0) {
    const grouped = groupAtoms(clauses, Math.min(count, clauses.length))
    if (grouped && compactText(grouped.join('')) === compactText(text)) return grouped
  }
  // Defensive fallback: never drop characters or punctuation.
  return splitByCharacters(text, Math.min(count, Array.from(text).length))
}

/** Divide Japanese text into count parts, preferring punctuation and words. */
function splitJapanese(value, count) {
  return splitAtoms(value, count, 'ja')
}

/**
 * Split over-long cues at punctuation and spread the fragment's time across the
 * pieces by character count, so one ASR fragment of 30 seconds becomes several
 * readable subtitles instead of one wall of text.
 * @param cues - cues ordered by fragment range.
 * @param fragments - asr fragments, for the original time span.
 * @param options - maxZh (default 24), maxSeconds (default 10).
 */
/**
 * A short line that spans a long stretch usually means silence or music was
 * folded into the fragment. Trim its end so one word does not sit on screen
 * for half a minute.
 */
export function trimQuietCues(cues, fragments, options = {}) {
  const maxSeconds = options.maxSeconds ?? 12
  const keepSeconds = options.keepSeconds ?? 6
  const maxChars = options.maxChars ?? 4
  const startOf = (cue) => (cue.start !== undefined ? Number(cue.start) : fragments[cue.from - 1].start)
  const endOf = (cue) => (cue.end !== undefined ? Number(cue.end) : fragments[cue.to - 1].end)
  let trimmed = 0
  const next = cues.map((cue) => {
    if (cue.skip) return cue
    if (String(cue.zh || '').trim().length > maxChars) return cue
    const start = startOf(cue)
    const end = endOf(cue)
    if (end - start <= maxSeconds) return cue
    trimmed += 1
    return { ...cue, end: Math.min(end, start + keepSeconds) }
  })
  return { cues: next, trimmed }
}

export function splitLongCues(cues, fragments, options = {}) {
  const maxZh = options.maxZh ?? 24
  const result = []
  let split = 0
  for (const cue of cues) {
    const zh = String(cue.zh || '')
    const jp = String(cue.jp || '')
    const manual = cue.start !== undefined || cue.end !== undefined
    if (cue.skip || manual) {
      result.push(cue)
      continue
    }
    const start = fragments[Number(cue.from) - 1].start
    const end = fragments[Number(cue.to) - 1].end
    const span = end - start
    const maxSeconds = options.maxSeconds ?? 10
    const byText = Math.ceil(zh.length / maxZh)
    const byTime = Math.ceil(span / maxSeconds)
    const count = Math.max(byText, byTime)
    if (count < 2) {
      result.push(cue)
      continue
    }
    const units = zh.split(/[\s，。？！；、…：]+/).filter(Boolean)
    if (byText < 2 && units.length < 2 && (span <= 15 || zh.length < 8)) {
      result.push(cue)
      continue
    }
    let zhParts = []
    let pieces = count
    for (;;) {
      zhParts = zh.length > maxZh
        ? (() => {
            const chunks = chunkText(zh, maxZh)
            return chunks.length >= pieces ? chunks : splitAtoms(zh, pieces, 'zh')
          })()
        : splitAtoms(zh, pieces, 'zh')
      const total = zhParts.reduce((sum, part) => sum + part.length, 0)
      const longest = Math.max(...zhParts.map((part) => part.length))
      if (zhParts.length < pieces) break
      if ((longest / total) * span <= maxSeconds || pieces >= 12) break
      pieces += 1
    }
    if (zhParts.length < 2) {
      result.push(cue)
      continue
    }
    let jpParts = splitJapanese(jp, zhParts.length)
    if (jpParts.length === 0) jpParts = ['']
    // Japanese can have fewer natural word units than Chinese (for example a
    // short reply or a punctuation-heavy alphanumeric list).  Reduce the
    // Chinese side to the same count instead of hard-cutting Japanese words.
    if (zhParts.length > jpParts.length) {
      const grouped = groupAtoms(zhParts, jpParts.length)
      if (grouped && grouped.length === jpParts.length) {
        zhParts = grouped
      } else {
        jpParts = [jp]
        zhParts = [zh]
      }
    }
    const totalChars = zhParts.reduce((sum, part) => sum + part.length, 0)
    const round = (value) => Number(value.toFixed(3))
    let cursor = start
    for (let index = 0; index < zhParts.length; index += 1) {
      const share = (span * zhParts[index].length) / totalChars
      const next = index === zhParts.length - 1 ? end : round(cursor + share)
      result.push({
        from: cue.from,
        to: cue.to,
        jp: jpParts[index] ?? '',
        zh: zhParts[index],
        start: round(cursor),
        end: next,
      })
      cursor = next
    }
    split += zhParts.length - 1
  }
  return { cues: result, split }
}
