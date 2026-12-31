/**
 * Scan cues for the problems a reviewer usually looks for first. Pure function:
 * the panel endpoint and the tests share it.
 */

const KANA = /[\u3040-\u30ff]/
const OVERLAP_STRIP = /[\s、。？！…,.!?]/g
const MIN_OVERLAP = 4

function timeOf(cue, fragments) {
  const start = cue.start !== undefined ? cue.start : (fragments[Number(cue.from) - 1] || {}).start
  const end = cue.end !== undefined ? cue.end : (fragments[Number(cue.to) - 1] || {}).end
  return { start, end }
}

/** Normalize a line for boundary comparison; punctuation is not speech. */
function overlapText(value) {
  return String(value || '').replace(OVERLAP_STRIP, '')
}

/**
 * Find a repeated phrase where the previous line's tail reappears near the
 * start of the next line. A few leading characters are allowed because an ASR
 * rollback may keep a particle or demonstrative before the repeated clause.
 * This is only a quality hint; the adjacent gap and shared text decide whether
 * to report it for review.
 */
function tailOverlap(previous, current, maxLead = 4) {
  const a = overlapText(previous)
  const b = overlapText(current)
  const longest = Math.min(a.length, b.length)
  for (let length = longest; length >= MIN_OVERLAP; length -= 1) {
    const suffix = a.slice(a.length - length)
    const at = b.indexOf(suffix)
    if (at >= 0 && at <= maxLead) {
      return { length, at, carried: at + length, shorter: Math.min(a.length, b.length) }
    }
  }
  return null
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
  const speakerChanges = Array.isArray(options.speakerChanges) ? options.speakerChanges : []
  const speakerMinScore = options.speakerMinScore ?? 0.85
  const sidecarFragments = options.speakerSidecar && Array.isArray(options.speakerSidecar.fragments)
    ? options.speakerSidecar.fragments
    : []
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
      if (!sameText && gap <= sameGap) {
        const overlap = tailOverlap(previous.jp, cue.jp)
        if (
          overlap
          && overlap.length >= Math.max(MIN_OVERLAP, overlap.shorter * 0.35)
        ) {
          add('overlap', cue, `与上一条尾部重叠 ${overlap.length} 字，可能为回卷重复`)
        } else {
          const previousText = overlapText(previous.jp)
          const currentText = overlapText(cue.jp)
          if (
            previousText.length >= MIN_OVERLAP
            && currentText.length >= MIN_OVERLAP
            && previousText.includes(currentText)
            && currentText.length < previousText.length
          ) {
            add('overlap', cue, `当前条全文包含在上一条中（${currentText.length} 字），可能为回卷重复`)
          } else if (
            previousText.length >= MIN_OVERLAP
            && currentText.length > previousText.length
            && currentText.endsWith(previousText)
          ) {
            add('overlap', cue, `当前条尾部重复上一条全文 ${previousText.length} 字，可能为回卷重复`)
          }
        }
      }
    }
  }

  // Speaker-change candidates are computed from the audio; attach only the
  // strongest candidate to each cue so the report stays actionable.
  const speakerUsed = new Set()
  for (const change of [...speakerChanges].sort((a, b) => Number(b.score || 0) - Number(a.score || 0))) {
    if (Number(change.score || 0) < speakerMinScore || !Number.isFinite(Number(change.changeAt))) continue
    const at = Number(change.changeAt)
    const scoped = (change.scope === 'boundary' || change.scope === 'fragment') && Number.isFinite(Number(change.from))
    const from = Number(change.from)
    const to = Number.isFinite(Number(change.to)) ? Number(change.to) : from
    const hit = cues.findIndex((item, index) => {
      if (speakerUsed.has(index) || item.skip) return false
      if (scoped) {
        const requiredTo = change.scope === 'boundary' ? to : from
        return Number(item.from) <= from && Number(item.to) >= requiredTo
      }
      const span = timeOf(item, fragments)
      return at >= span.start - 0.05 && at <= span.end + 0.05
    })
    if (hit < 0) continue
    speakerUsed.add(hit)
    const kind = change.scope === 'boundary' ? '相邻片段' : '片段内'
    add('speaker_change', cues[hit], `疑似说话人变化（${kind}，评分 ${Number(change.score).toFixed(2)}）`)
  }

  // Optional anonymous speaker clusters from the read-only sidecar.  A cue
  // that covers fragments from different clusters, or a cluster vote marked
  // mixed, is a review candidate rather than a confirmed speaker boundary.
  if (sidecarFragments.length > 0) {
    const byFragment = new Map()
    for (const fragment of sidecarFragments) {
      if (fragment && Number.isFinite(Number(fragment.from))) byFragment.set(String(fragment.from), fragment)
    }
    for (const cue of cues) {
      if (cue.skip) continue
      const included = []
      for (let index = Number(cue.from); index <= Number(cue.to); index += 1) {
        const fragment = byFragment.get(String(index))
        if (fragment) included.push(fragment)
      }
      if (included.length === 0) continue
      const clusters = [...new Set(included.map((fragment) => String(fragment.displayName || fragment.speaker || `S${fragment.cluster}`)))]
      const mixed = included.filter((fragment) => fragment.mixed)
      if (clusters.length === 1 && mixed.length === 0) continue
      const detail = clusters.length > 1
        ? `匿名声纹侧车：本句跨匿名簇 ${clusters.slice(0, 4).join('/')}${mixed.length ? `（另有 ${mixed.length} 条混合投票）` : ''}，可能包含多人或归属不稳`
        : `匿名声纹侧车：本句簇归属不稳（mixed），可能是多人或短片段误判`
      add('speaker_mix', cue, detail)
    }
  }

  return { counts, total: Object.values(counts).reduce((sum, value) => sum + value, 0), items }
}
