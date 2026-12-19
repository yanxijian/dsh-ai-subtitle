import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'
import { describeCoverageErrors, validateCues } from './cues.js'
import { normalizeTerminal } from './punct.js'
import { applyCorrections, checkTerms, glossaryPath, loadGlossary, termsInText } from './glossary.js'
import { overviewState } from './overview.js'
import { CuesChangedError, cuesFingerprint } from './revisions.js'

export const MAX_FRAGMENTS = 60
export const MAX_CHARS = 1500

const BATCH_LINE = /^(\d+)(?:\s*-\s*(\d+))?\s*\|(.*)$/

function strip(text) {
  return String(text || '').replace(/\s+/g, '')
}

/**
 * Fixed-size windows over the fragment list, extended so a split never lands inside
 * an existing cue. Ids are the fragment range, which keeps them stable while cues change.
 */
export function planBatches(fragments, cues = [], options = {}) {
  const maxFragments = options.maxFragments || MAX_FRAGMENTS
  const maxChars = options.maxChars || MAX_CHARS
  const batches = []
  let index = 0
  while (index < fragments.length) {
    const from = index + 1
    let chars = 0
    let count = 0
    while (index < fragments.length) {
      const length = strip(fragments[index].text).length
      if (count > 0 && (count >= maxFragments || chars + length > maxChars)) break
      chars += length
      count += 1
      index += 1
    }
    let to = from + count - 1
    const straddling = cues.find((cue) => Number(cue.from) <= to && Number(cue.to) > to && Number(cue.from) >= from)
    if (straddling) {
      to = Number(straddling.to)
      index = to
    }
    batches.push({ id: `${from}-${to}`, from, to, fragments: to - from + 1, chars })
  }
  return batches
}

/** A batch is complete when every fragment is covered, translated when all coverings have text. */
export function batchState(batch, cues) {
  const overlapping = cues.filter((cue) => Number(cue.to) >= batch.from && Number(cue.from) <= batch.to)
  let covered = 0
  for (let index = batch.from; index <= batch.to; index += 1) {
    if (overlapping.some((cue) => Number(cue.from) <= index && Number(cue.to) >= index)) covered += 1
  }
  const complete = covered === batch.fragments
  const translated = complete && overlapping.every((cue) => cue.skip === true || String(cue.zh || '').trim().length > 0)
  return { overlapping, covered, complete, translated }
}

/**
 * The exact rows a batch may edit without changing the cue segmentation.
 * Automatic translation is text-only: it may translate or skip a row, but it
 * must not merge two cues or split one into several on its own.
 */
export function expectedBatchRows(batch, cues) {
  const rows = []
  let index = batch.from
  while (index <= batch.to) {
    const cue = cues.find((item) => Number(item.from) <= index && Number(item.to) >= index)
    if (cue) {
      const row = { from: Number(cue.from), to: Number(cue.to), skip: cue.skip === true }
      if (Number.isFinite(cue.start)) row.start = cue.start
      if (Number.isFinite(cue.end)) row.end = cue.end
      rows.push(row)
      index = Number(cue.to) + 1
    } else {
      rows.push({ from: index, to: index, skip: false })
      index += 1
    }
  }
  return rows
}

export function nextBatch(batches, cues) {
  return batches.find((batch) => !batchState(batch, cues).translated) || null
}

function clock(seconds) {
  const total = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(total / 60)
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** The block handed to a model: one line per cue (or per uncovered fragment). */
export function renderBatch(batch, fragments, cues, glossary, hints) {
  const first = fragments[batch.from - 1]
  const last = fragments[batch.to - 1]
  const lines = [
    `# batch ${batch.id} · ${batch.fragments} fragments · ${clock(first.start)}-${clock(last.end)} · ${batch.chars} jp chars`,
  ]

  // Corrections must run before the model sees the text; otherwise it translates
  // the misheard name and the corrected spelling never reaches the Chinese line.
  const fix = (value) => (glossary ? applyCorrections(String(value || ''), glossary.corrections).text : String(value || ''))
  const terms = glossary
    ? termsInText(fragments.slice(batch.from - 1, batch.to).map((item) => fix(item.text)).join(''), glossary.terms)
    : []
  if (terms.length > 0) lines.push(`# terms: ${terms.map((term) => `${term.jp}→${term.zh}`).join('; ')}`)
  if (hints && (hints.tags.length > 0 || hints.note)) {
    const context = []
    if (hints.tags.length > 0) context.push('标签 ' + hints.tags.join('、'))
    if (hints.note) context.push('说明 ' + hints.note)
    lines.push('# 背景: ' + context.join('；'))
  }

  const byFragment = (index) => cues.find((cue) => Number(cue.from) <= index && Number(cue.to) >= index)
  let index = batch.from
  while (index <= batch.to) {
    const cue = byFragment(index)
    if (cue) {
      lines.push(
        cue.skip === true
          ? `${cue.from}-${cue.to}|<skip>`
          : `${cue.from}-${cue.to}|${fix(cue.jp)}|${cue.zh ?? ''}`,
      )
      index = Number(cue.to) + 1
      continue
    }
    lines.push(`${index}|${fix(fragments[index - 1].text)}`)
    index += 1
  }
  return lines.join('\n')
}

/**
 * Keep only the lines that look like batch rows, so a model that wraps its answer
 * in prose or a numbered list still lands. Returns '' when nothing matches.
 * @param text - raw model output.
 * @returns the salvaged row text, one row per line.
 */
export function salvageLines(text) {
  const kept = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim()
    if (!line) continue
    line = line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+(?=\d)/, '')
    line = line.replace(/^(\d+(?:\s*-\s*\d+)?)\s*\|\s*/, '$1|')
    line = line.replace(/\s*\|\s*/g, '|')
    if (BATCH_LINE.test(line)) kept.push(line)
  }
  return kept.join('\n')
}

export function parseLines(text) {
  const rows = []
  const errors = []
  String(text || '')
    .split(/\r?\n/)
    .forEach((raw, position) => {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith('//')) return
      const match = BATCH_LINE.exec(line)
      if (!match) {
        errors.push(`第 ${position + 1} 行格式不对：应该是 "from-to|jp|zh"，实际是 "${line.slice(0, 60)}"`)
        return
      }
      const from = Number(match[1])
      const to = match[2] ? Number(match[2]) : from
      if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) {
        errors.push(`第 ${position + 1} 行的范围无效：${match[1]}-${match[2]}`)
        return
      }
      const rest = match[3]
      const separator = rest.indexOf('|')
      const jp = (separator >= 0 ? rest.slice(0, separator) : rest).trim()
      const zh = separator >= 0 ? rest.slice(separator + 1).trim() : ''
      // Models sometimes put the marker in the Chinese column; treat it the same.
      if (jp === '<skip>' || jp.toLowerCase() === '<skip>' || zh === '<skip>' || zh.toLowerCase() === '<skip>') {
        rows.push({ from, to, jp: '', zh: '', skip: true, line: position + 1 })
        return
      }
      if (!jp) {
        errors.push(`第 ${position + 1} 行没有日文`)
        return
      }
      rows.push({ from, to, jp, zh, line: position + 1 })
    })
  return { rows, errors }
}

export function validateBatch(rows, batch, expected) {
  const errors = []
  if (rows.length === 0) return ['no cue lines were returned']
  if (rows[0].from !== batch.from) errors.push(`第一行从第 ${rows[0].from} 句开始，但这一批从第 ${batch.from} 句开始`)
  if (rows[rows.length - 1].to !== batch.to) {
    errors.push(`最后一行到第 ${rows[rows.length - 1].to} 句，但这一批到第 ${batch.to} 句`)
  }
  let cursor = batch.from
  for (const row of rows) {
    if (row.from !== cursor) errors.push(`第 ${row.line} 行：这里应该从第 ${cursor} 句开始，实际是第 ${row.from} 句`)
    if (row.to < row.from) errors.push(`第 ${row.line} 行：范围为空`)
    cursor = row.to + 1
  }
  if (Array.isArray(expected)) {
    if (rows.length !== expected.length) {
      errors.push(`这一批原有 ${expected.length} 条字幕，但返回了 ${rows.length} 条；自动翻译只改文字，不合并或拆分字幕`)
    }
    const count = Math.min(rows.length, expected.length)
    for (let index = 0; index < count; index += 1) {
      const row = rows[index]
      const original = expected[index]
      const line = row.line || index + 1
      if (row.from !== original.from || row.to !== original.to) {
        errors.push(`第 ${line} 行应为 ${original.from}-${original.to}，实际是 ${row.from}-${row.to}；自动翻译只改文字，不改断句`)
      } else if (original.skip && !row.skip) {
        errors.push(`第 ${line} 行是原本已删除的字幕，必须保留 <skip>`)
      }
    }
  }
  return errors
}

/** Replace every cue that overlaps the batch, then keep the file ordered by range. */
export function mergeCues(cues, rows, batch) {
  const kept = cues.filter((cue) => Number(cue.to) < batch.from || Number(cue.from) > batch.to)
  const next = kept.concat(
    rows.map((row) => {
      const timing = {}
      if (Number.isFinite(row.start)) timing.start = row.start
      if (Number.isFinite(row.end)) timing.end = row.end
      return row.skip
        ? { from: row.from, to: row.to, jp: '', zh: '', skip: true, ...timing }
        : { from: row.from, to: row.to, jp: row.jp, zh: row.zh, ...timing }
    }),
  )
  return next.sort((left, right) => Number(left.from) - Number(right.from))
}

export function loadProject(projectDir) {
  const asrPath = join(projectDir, 'asr.json')
  const cuesPath = join(projectDir, 'cues.json')
  if (!existsSync(asrPath)) throw new Error(`项目里没有识别结果（asr.json）：${projectDir}`)
  const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
  if (!Array.isArray(asr.fragments) || asr.fragments.length === 0) throw new Error('识别结果里没有内容（asr.json）')
  const cues = existsSync(cuesPath) ? JSON.parse(readFileSync(cuesPath, 'utf8')) : []
  if (!Array.isArray(cues)) throw new Error('字幕内容文件格式不对（应该是数组）')
  return { asr, cues, fragments: asr.fragments, asrPath, cuesPath }
}

export function applyBatch(projectDir, options = {}) {
  const { cues, fragments, cuesPath } = loadProject(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const batches = planBatches(fragments, cues, options)
  const batch = batches.find((item) => item.id === options.batch)
  if (!batch) {
    if (options.expectedFingerprint) {
      throw new CuesChangedError('这一批字幕在模型处理期间已被修改或断句已变，请重新翻译该批次')
    }
    const ids = batches.map((item) => item.id)
    throw new Error(`没有这个批次：${options.batch}；可用的是 ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? '…' : ''}`)
  }
  if (options.expectedFingerprint) {
    const overlapping = cues.filter((cue) => Number(cue.to) >= batch.from && Number(cue.from) <= batch.to)
    if (cuesFingerprint(overlapping) !== options.expectedFingerprint) {
      throw new CuesChangedError('这一批字幕在模型处理期间已被修改，已放弃写入；请重新翻译该批次')
    }
  }

  const parsed = parseLines(options.lines)
  const expected = options.preserveRanges === true ? expectedBatchRows(batch, cues) : undefined
  const errors = [...parsed.errors, ...validateBatch(parsed.rows, batch, expected)]
  if (errors.length > 0) throw new Error(errors.slice(0, 10).join('; '))

  const allowEmpty = options.allowEmpty === true
  const missingText = parsed.rows.filter((row) => !row.skip && !row.zh && !allowEmpty)
  if (missingText.length > 0) {
    throw new Error(
      `这些行没有中文：第 ${missingText.map((row) => row.line).join('、')} 行；音乐或音效可用「允许空中文」`,
    )
  }

  const correctionHits = []
  const termMissing = []
  const rows = parsed.rows.map((row, index) => {
    const original = expected && expected[index]
    const timing = {}
    if (original && Number.isFinite(original.start)) timing.start = original.start
    if (original && Number.isFinite(original.end)) timing.end = original.end
    if (row.skip) return { ...row, ...timing }
    const corrected = applyCorrections(row.jp, glossary.corrections)
    const jpText = corrected.text.replace(/\?/g, '？').replace(/!/g, '！')
    correctionHits.push(...corrected.hits)
    const check = checkTerms(jpText, row.zh, glossary.terms)
    termMissing.push(...check.missing)
    return { ...row, jp: jpText, zh: normalizeTerminal(row.zh, jpText), ...timing }
  })

  if (glossary.strict && termMissing.length > 0) {
    throw new Error(`glossary (strict): ${termMissing.map((term) => `${term.jp}→${term.zh}`).join('; ')}`)
  }

  const before = new Map(
    cues
      .filter((cue) => Number(cue.to) >= batch.from && Number(cue.from) <= batch.to)
      .map((cue) => [`${cue.from}-${cue.to}`, String(cue.jp || '')]),
  )
  let jpChanged = 0
  for (const row of rows) {
    if (row.skip) continue
    const key = `${row.from}-${row.to}`
    const previous = before.get(key)
    if (previous !== undefined && previous !== row.jp) jpChanged += 1
  }

  const merged = mergeCues(cues, rows, batch)
  // A dry run only checks the batch's own rows; the real write happens later in
  // batch order, so a temporary gap from a parallel translation is fine here.
  if (!options.dryRun) {
    const coverage = validateCues(merged, fragments.length, { requireFull: false })
    if (!coverage.ok) throw new Error('字幕内容不连续：' + describeCoverageErrors(coverage.errors).slice(0, 5).join('；'))
    writeJsonAtomic(cuesPath, merged, { indent: 1, backups: 3 })
  }
  return {
    batch: batch.id,
    cues: rows.length,
    totalCues: merged.length,
    corrections: [...new Set(correctionHits.map((rule) => `${rule.from}→${rule.to}`))],
    glossaryMissing: [...new Set(termMissing.map((term) => `${term.jp}→${term.zh}`))],
    skipped: rows.filter((row) => row.skip).length,
    emptyAllowed: rows.filter((row) => !row.skip && !row.zh).length,
    jpChanged,
  }
}

export function reviewStatus(projectDir, options = {}) {
  const { cues, fragments } = loadProject(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const batches = planBatches(fragments, cues, options)
  const states = batches.map((batch) => ({ batch, ...batchState(batch, cues) }))
  const translated = states.filter((state) => state.translated).length
  const next = states.find((state) => !state.translated)
  return {
    fragments: fragments.length,
    batches: batches.length,
    translated,
    remaining: batches.length - translated,
    next: next ? next.batch.id : null,
    glossary: { path: glossary.path, exists: glossary.exists, strict: glossary.strict, terms: glossary.terms.length, corrections: glossary.corrections.length, errors: glossary.errors },
    overview: overviewState(projectDir),
  }
}

export function reviewReport(projectDir, options = {}) {
  const { cues, fragments } = loadProject(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const batches = planBatches(fragments, cues, options)
  const rows = []
  const outliers = []
  for (const batch of batches) {
    const state = batchState(batch, cues)
    const status = state.translated ? 'done' : state.complete ? 'no-zh' : state.covered > 0 ? 'partial' : 'empty'
    rows.push(`${batch.id.padEnd(10)} ${status.padEnd(8)} ${state.covered}/${batch.fragments} fragments`)
    for (const cue of state.overlapping) {
      const jp = strip(cue.jp).length
      const zh = strip(cue.zh).length
      if (!zh || jp === 0) continue
      const ratio = zh / jp
      if (ratio < 0.4 || ratio > 1.6) outliers.push({ cue: `${cue.from}-${cue.to}`, jp, zh, ratio: Number(ratio.toFixed(2)) })
    }
  }
  const glossaryMissing = cues.flatMap((cue) =>
    checkTerms(String(cue.jp || ''), String(cue.zh || ''), glossary.terms).missing.map((term) => `${cue.from}-${cue.to}: ${term.jp}→${term.zh}`),
  )
  return { batches: rows, outliers: outliers.slice(0, 20), glossaryMissing: [...new Set(glossaryMissing)].slice(0, 20), glossary }
}

export function formatStatus(status) {
  const lines = [
    `project: ${status.fragments} fragments · ${status.batches} batches · translated ${status.translated}/${status.batches}`,
    `next batch: ${status.next || '(none, everything translated)'}`,
    `glossary: ${status.glossary.exists ? `${status.glossary.terms} terms, ${status.glossary.corrections} corrections, strict=${status.glossary.strict}` : 'not found, no terms enforced'}`,
  ]
  if (status.glossary.errors.length > 0) lines.push('glossary errors: ' + status.glossary.errors.join('; '))
  if (status.overview && status.overview.exists) {
    const overview = status.overview.overview
    lines.push(`overview: ${status.overview.fresh ? 'up to date' : 'saved (transcript changed since it was generated)'}${overview.title ? ' · ' + overview.title : ''}`)
  } else {
    lines.push('overview: none (an AI overview is generated automatically before proofreading)')
  }
  return lines.join('\n')
}

export function formatReport(report) {
  const lines = ['batches:', ...report.batches.map((row) => '  ' + row)]
  if (report.outliers.length > 0) {
    lines.push('', 'length outliers (zh/jp outside 0.4-1.6):')
    for (const item of report.outliers) lines.push(`  cue ${item.cue}: jp ${item.jp}, zh ${item.zh} (${item.ratio})`)
  }
  if (report.glossaryMissing.length > 0) {
    lines.push('', 'glossary misses:')
    for (const item of report.glossaryMissing) lines.push('  ' + item)
  }
  return lines.join('\n')
}

export function formatApply(result) {
  const lines = [`batch ${result.batch}: wrote ${result.cues} cues (${result.totalCues} total)`]
  if (result.corrections.length > 0) lines.push(`corrections: ${result.corrections.join(', ')}`)
  if (result.glossaryMissing.length > 0) lines.push(`glossary misses: ${result.glossaryMissing.join(', ')}`)
  if (result.skipped > 0) lines.push(`${result.skipped} range(s) marked skip`)
  if (result.emptyAllowed > 0) lines.push(`${result.emptyAllowed} cue(s) kept with empty Chinese`)
  return lines.join('\n')
}
