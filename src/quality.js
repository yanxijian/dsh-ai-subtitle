/**
 * Scan cues for the problems a reviewer usually looks for first. Pure function:
 * the panel endpoint and the tests share it.
 */

const KANA = /[\u3040-\u30ff]/

function timeOf(cue, fragments) {
  const start = cue.start !== undefined ? cue.start : (fragments[Number(cue.from) - 1] || {}).start
  const end = cue.end !== undefined ? cue.end : (fragments[Number(cue.to) - 1] || {}).end
  return { start, end }
}

/**
 * @param cues - cue list ordered by fragment range.
 * @param fragments - asr fragments for cue times.
 * @param options - thresholds: minZh (3), maxZh (30), minRatio (0.35), sameGap (0.3).
 */
export function scanQuality(cues, fragments = [], options = {}) {
  const minZh = options.minZh ?? 2
  const maxZh = options.maxZh ?? 30
  const minRatio = options.minRatio ?? 0.35
  const sameGap = options.sameGap ?? 0.3
  const counts = {}
  const items = []
  const add = (type, cue, detail) => {
    counts[type] = (counts[type] || 0) + 1
    if (items.length >= 300) return
    const { start, end } = timeOf(cue, fragments)
    items.push({
      type,
      from: cue.from,
      to: cue.to,
      start,
      end,
      jp: String(cue.jp || ''),
      zh: String(cue.zh || ''),
      detail,
    })
  }

  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index]
    const zh = String(cue.zh || '')
    const jp = String(cue.jp || '')
    if (!cue.skip && !zh.trim()) add('empty', cue, '没有中文')
    if (!cue.skip && zh.trim() && zh.length < minZh) add('short', cue, '中文少于 ' + minZh + ' 字')
    if (zh.length > maxZh) add('long', cue, '中文超过 ' + maxZh + ' 字')
    if (KANA.test(zh)) add('kana', cue, '中文里混入假名')
    if (jp && zh && zh.length / jp.length < minRatio) add('ratio', cue, '中文相对日文过短')

    const previous = cues[index - 1]
    if (previous && cue.jp) {
      const gap = timeOf(cue, fragments).start - timeOf(previous, fragments).end
      const sameText = cue.jp === previous.jp && (!zh || !previous.zh || zh === previous.zh)
      if (sameText && gap < sameGap) add('duplicate', cue, '与上一条几乎同时重复')
    }
  }

  return { counts, total: Object.values(counts).reduce((sum, value) => sum + value, 0), items }
}
