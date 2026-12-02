import { readFileSync, writeFileSync } from 'node:fs'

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
  let cursor = Number(cues[0].from)
  let splittable = null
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
    const isRepeatOfSplit = splittable !== null && from === splittable && to === splittable
    // A split group may close with a range that starts on the split fragment.
    const closesSplit = splittable !== null && from === splittable && to > from
    if (!isRepeatOfSplit && !closesSplit && from !== cursor) {
      errors.push(`expected from=${cursor}, got ${from} (…${String(cue.jp).slice(0, 20)})`)
    }
    if (to === from) splittable = isRepeatOfSplit ? splittable : from
    else splittable = null
    cursor = Math.max(cursor, to + 1)
    lastTo = Math.max(lastTo, to)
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
    if (next && row.end > next.start - 40) row.end = Math.max(row.start + 800, next.start - 40)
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
  writeFileSync(path, '\uFEFF' + toSrt(rows), 'utf8')
}

