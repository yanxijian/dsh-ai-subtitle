import { completeText } from './llm.js'

/**
 * Split a long cue into several subtitles with the help of the model: it decides
 * where a sentence ends and where a speaker turn happens, while the time is
 * distributed by Japanese text length (a closer proxy for speech duration).
 */

const MAX_ZH = 24
const MAX_SECONDS = 8

const PROMPT = [
  '下面是一条日语视频字幕，内容可能包含多句话、停顿，或两人一来一回的对话。',
  '请按语义和说话人转折把它拆成若干条更适合阅读的字幕：',
  '- 每条 8–20 个汉字，最多 24 个；',
  '- 在说话人切换、问答、语气转折处断开；联系紧密的句子不要拆开；',
  '- 日文与中文按同样的断点切分，不能漏内容，也不要改写；',
  '- 只输出拆分结果，每行 "序号|日文|中文"，序号从 1 开始；',
  '- 如果确实无法再分，只输出一行。',
  '',
  '日文：{jp}',
  '中文：{zh}',
].join('\n')

/** Pick the strongest speaker-change candidate that a cue actually covers. */
export function speakerHintFor(cue, span, speakerChanges, minScore = 0.85) {
  let best = null
  if (!Array.isArray(speakerChanges) || !cue || cue.skip) return null
  for (const change of speakerChanges) {
    const score = Number(change && change.score)
    const at = Number(change && change.changeAt)
    if (!Number.isFinite(score) || score < minScore || !Number.isFinite(at)) continue
    if (at < span.start - 0.05 || at > span.end + 0.05) continue
    if (change.scope === 'boundary') {
      if (!(Number(cue.from) <= Number(change.from) && Number(cue.to) >= Number(change.to))) continue
    } else if (Number(change.from) && (Number(cue.from) > Number(change.from) || Number(cue.to) < Number(change.from))) {
      continue
    }
    if (!best || score > best.score) best = { ...change, score }
  }
  return best
}

/** Rows worth a model pass: long text or a long on-screen time. */
export function needsResplit(cue, duration, speakerHint = null) {
  if (!cue || cue.skip) return false
  return String(cue.zh || '').length > MAX_ZH
    || duration > MAX_SECONDS
    || Boolean(speakerHint && duration >= 2.0)
}

export function buildResplitPrompt(cue, speakerHint = null, span = null) {
  const prompt = PROMPT.replace('{jp}', String(cue.jp || '')).replace('{zh}', String(cue.zh || ''))
  if (!speakerHint) return prompt
  const kind = speakerHint.scope === 'boundary' ? '相邻片段边界' : '片段内'
  const changeAt = Number(speakerHint.changeAt)
  let location = `约 ${changeAt.toFixed(2)} 秒处`
  if (span && Number.isFinite(Number(span.start)) && Number.isFinite(Number(span.end))) {
    const start = Number(span.start)
    const end = Number(span.end)
    const offset = changeAt - start
    const percent = end > start ? Math.max(0, Math.min(100, Math.round(((changeAt - start) / (end - start)) * 100))) : null
    location = `本条约 ${start.toFixed(2)}–${end.toFixed(2)} 秒；约 ${changeAt.toFixed(2)} 秒处（相对本条 ${offset >= 0 ? '+' : ''}${offset.toFixed(2)} 秒${percent === null ? '' : `，约 ${percent}% 位置`}）`
  }
  const boundary = speakerHint.scope === 'boundary' && speakerHint.from != null && speakerHint.to != null
    ? `该候选对应片段 ${speakerHint.from} 与 ${speakerHint.to} 的衔接处。`
    : ''
  return [
    prompt,
    '',
    `音频分析提示：${location}疑似有说话人变化（${kind}，评分 ${Number(speakerHint.score).toFixed(2)}）。${boundary}`,
    '如果这表明是两个人各说了一段，请优先在换人处断开；不要仅为满足提示而强行拆分。',
  ].join('\n')
}

/** Parse "1|jp|zh" lines; returns [] when the reply is unusable. */
export function parseResplit(text) {
  const rows = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*\|\s*(.*?)\s*\|\s*(.*)$/.exec(raw.trim())
    if (!match) continue
    const jp = match[2].trim()
    const zh = match[3].trim()
    if (!jp || !zh) continue
    rows.push({ jp, zh })
  }
  return rows
}

/** A split is only accepted when the pieces put the original text back together. */
export function validSplit(rows, cue) {
  if (rows.length < 2) return false
  const join = (rows, key) => rows.map((row) => row[key].replace(/\s+/g, '')).join('')
  const flat = (value) => String(value || '').replace(/\s+/g, '')
  // Character-count bands accepted a paraphrased or truncated cue as long as
  // the total length stayed close. Splitting must preserve both texts exactly.
  return join(rows, 'jp') === flat(cue.jp) && join(rows, 'zh') === flat(cue.zh)
}

/** Replace one cue with its pieces, spreading the original span by jp length. */
export function applyResplit(cues, index, rows, durationOf) {
  const cue = cues[index]
  const start = cue.start !== undefined ? Number(cue.start) : durationOf(cue).start
  const end = cue.end !== undefined ? Number(cue.end) : durationOf(cue).end
  const weights = rows.map((row) => Math.max(1, row.jp.replace(/\s+/g, '').length))
  const total = weights.reduce((sum, value) => sum + value, 0)
  const round = (value) => Number(value.toFixed(3))
  const pieces = []
  let cursor = start
  for (let piece = 0; piece < rows.length; piece += 1) {
    const next = piece === rows.length - 1 ? end : round(cursor + ((end - start) * weights[piece]) / total)
    pieces.push({ from: cue.from, to: cue.to, jp: rows[piece].jp, zh: rows[piece].zh, start: round(cursor), end: next })
    cursor = next
  }
  return [...cues.slice(0, index), ...pieces, ...cues.slice(index + 1)]
}

/**
 * Walk the cues once, asking the model only about lines worth splitting.
 * @returns counts for the job message.
 */
export async function resplitAll(ctx, cues, fragments, options = {}) {
  const durationOf = (cue) => {
    if (cue.start !== undefined && cue.end !== undefined) return { start: cue.start, end: cue.end }
    const from = fragments[Number(cue.from) - 1]
    const to = fragments[Number(cue.to) - 1]
    return { start: from.start, end: to.end }
  }
  const score = (cue) => {
    const span = durationOf(cue)
    return needsResplit(cue, span.end - span.start, speakerHintFor(cue, span, options.speakerChanges, options.speakerMinScore))
  }
  const total = cues.filter(score).length
  const out = []
  let split = 0
  let failed = 0
  let examined = 0
  let lastError = ''
  for (const cue of cues) {
    if (options.signal && options.signal.aborted) throw new Error('已取消')
    if (!score(cue)) {
      out.push(cue)
      continue
    }
    examined += 1
    options.onProgress?.(examined, total)
    const span = durationOf(cue)
    const speakerHint = speakerHintFor(cue, span, options.speakerChanges, options.speakerMinScore)
    let raw
    try {
      raw = await completeText(ctx, options.route || { provider: options.provider, model: options.model }, {
        prompt: buildResplitPrompt(cue, speakerHint, span),
        signal: options.signal,
        maxTokens: 2048,
      })
    } catch (error) {
      if (options.signal && options.signal.aborted) throw new Error('已取消')
      failed += 1
      lastError = String((error && error.message) || error)
      out.push(cue)
      continue
    }
    const rows = parseResplit(raw)
    if (!validSplit(rows, cue)) {
      failed += 1
      lastError = `第 ${cue.from}-${cue.to} 句的拆分没有保持原文`
      out.push(cue)
      continue
    }
    const pieces = (() => {
      const weights = rows.map((row) => Math.max(1, row.jp.replace(/\s+/g, '').length))
      const sum = weights.reduce((value, item) => value + item, 0)
      const round = (value) => Number(value.toFixed(3))
      const list = []
      let cursor = span.start
      for (let index = 0; index < rows.length; index += 1) {
        const next = index === rows.length - 1 ? span.end : round(cursor + ((span.end - span.start) * weights[index]) / sum)
        list.push({ from: cue.from, to: cue.to, jp: rows[index].jp, zh: rows[index].zh, start: round(cursor), end: next })
        cursor = next
      }
      return list
    })()
    out.push(...pieces)
    split += rows.length - 1
  }
  if (options.signal && options.signal.aborted) throw new Error('已取消')
  if (examined > 0 && failed === examined) {
    throw new Error('智能拆分没有成功：' + (lastError || '模型返回的内容没有通过校验'))
  }
  return { cues: out, split, failed, examined, lastError }
}
