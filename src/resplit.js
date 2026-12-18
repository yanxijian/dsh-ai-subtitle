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

/** Rows worth a model pass: long text or a long on-screen time. */
export function needsResplit(cue, duration) {
  if (!cue || cue.skip) return false
  return String(cue.zh || '').length > MAX_ZH || duration > MAX_SECONDS
}

export function buildResplitPrompt(cue) {
  return PROMPT.replace('{jp}', String(cue.jp || '')).replace('{zh}', String(cue.zh || ''))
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
    return needsResplit(cue, span.end - span.start)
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
    let raw
    try {
      raw = await completeText(ctx, options.route || { provider: options.provider, model: options.model }, {
        prompt: buildResplitPrompt(cue),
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
    const span = durationOf(cue)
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
