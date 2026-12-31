import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'
import { completeText, ensureOverview, resolveRoute } from './llm.js'
import { loadFreshOverview, overviewPromptLines } from './overview.js'

export const AUDIT_REVIEW_VERSION = 1
const ACTIONS = new Set(['keep', 'replace', 'insert', 'uncertain'])
const CONFIDENCE = new Set(['high', 'medium', 'low'])

export function auditPath(projectDir) {
  return join(projectDir, 'recognition-audit.json')
}

export function auditReviewPath(projectDir) {
  return join(projectDir, 'recognition-audit-review.json')
}

/** Load the candidate file produced by python/audit.py. */
export function loadAudit(projectDir) {
  try {
    const data = JSON.parse(readFileSync(auditPath(projectDir), 'utf8'))
    if (!data || typeof data !== 'object' || !Array.isArray(data.suspects)) return null
    return data
  } catch {
    return null
  }
}

export function loadAuditReview(projectDir) {
  try {
    const data = JSON.parse(readFileSync(auditReviewPath(projectDir), 'utf8'))
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return null
    return data
  } catch {
    return null
  }
}

export function auditReviewSystemPrompt() {
  return [
    '你是日语播客字幕组的听写复核编辑。',
    '自动体检会标出低文字密度、有语音无字幕等可疑段；定向复听会给每个可疑段若干识别候选。候选不是标准答案，它们可能仍是误听。',
    '请先读全片摘要，再逐条复核：当前字幕是否漏句或听错？候选里哪个最可信？若候选都明显不合语境，可提出读音相近、但更符合人物、话题和固定说法的日文修正。',
    '规则：',
    '1. 只处理给定可疑段；不要改动无关的日文，也不要凭空补没有说过的内容。',
    '2. action: "keep" 表示当前字幕基本可用；"replace" 表示当前字幕需整体替换；"insert" 表示当前没有字幕、需要新增；"uncertain" 表示无法确认。',
    '3. jp 只能替换当前字幕本身（replace）或只写新增文字（insert）；不要包含前文/后文中已经存在的句子。复听候选若把相邻句也带进来，请把相邻句部分删掉。keep/uncertain 可留空。',
    '4. zh 用自然中文口语翻译 jp；keep/uncertain 可留空。',
    '5. confidence 只能 high|medium|low。只有文本、复听候选和上下文都一致时才标 high；没有把握就 low。',
    '6. 候选都不通顺时，不要直接放弃：若某个读音相近、符合语境或常见笑点的词更合理，把它写入 jp 作为低/中置信候选，action 仍可填 uncertain；该项不会自动应用，只供确认。',
    '7. 例如多个复听窗口都像「大根」但语境明显不是在说白萝卜，可考虑「大混乱」这类近音词，写明依据并把 confidence 标为 low 或 medium；不要只在 reason 里说“不确定”而留空 jp。',
    '8. 不要为了使用候选而硬改；高置信仍要求文本、复听候选和上下文相互支持。',
    '只输出合法 JSON，不要 Markdown：',
    '{"items":[{"id":"s1","action":"keep|replace|insert|uncertain","jp":"","zh":"","confidence":"high|medium|low","reason":"简要依据"}]}',
  ].join('\n')
}

function clock(seconds) {
  const total = Math.max(0, Number(seconds) || 0)
  const minutes = Math.floor(total / 60)
  return `${String(minutes).padStart(2, '0')}:${(total % 60).toFixed(2).padStart(5, '0')}`
}

function contextLine(item) {
  if (!item) return ''
  return `${clock(item.start)}-${clock(item.end)} ${item.text || ''}`.trim()
}

/** Prompt for the LLM review: whole-film synopsis + each suspect's local evidence. */
export function buildAuditReviewPrompt(audit, overview) {
  const lines = []
  if (overview) {
    lines.push('全片摘要（用于理解语境、人物和专名）：')
    lines.push(...overviewPromptLines(overview))
    lines.push('')
  }
  lines.push(`共 ${audit.suspects.length} 个可疑段。逐条复核后按指定 JSON 返回 items：`)
  for (const suspect of audit.suspects) {
    lines.push('')
    lines.push(`## ${suspect.id} · ${suspect.kind} · ${clock(suspect.start)}–${clock(suspect.end)}`)
    lines.push(`自动体检原因：${suspect.reason || ''}`)
    lines.push(`当前字幕：${suspect.current ? suspect.current : '（无字幕）'}`)
    const before = suspect.context && Array.isArray(suspect.context.before) ? suspect.context.before : []
    const after = suspect.context && Array.isArray(suspect.context.after) ? suspect.context.after : []
    if (before.length > 0) lines.push('前文：' + before.map(contextLine).join(' ｜ '))
    if (after.length > 0) lines.push('后文：' + after.map(contextLine).join(' ｜ '))
    const candidates = Array.isArray(suspect.candidates) ? suspect.candidates : []
    if (candidates.length > 0) {
      lines.push('定向复听候选（同一段不同窗口的结果，可能互相矛盾）：')
      for (const candidate of candidates.slice(0, 12)) lines.push(`- ${candidate}`)
    } else {
      lines.push('定向复听候选：（无有效识别结果）')
    }
  }
  lines.push(
    '',
    '再次强调：jp 要覆盖该可疑段完整时间范围（replace 时包含旧文字中正确的部分）；若仍不能判断就输出 uncertain + low。',
  )
  return lines.join('\n')
}

function parseJsonObject(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const parse = (text) => {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是 JSON 对象')
    return value
  }
  try {
    return parse(cleaned)
  } catch {
    const first = cleaned.indexOf('{')
    const last = cleaned.lastIndexOf('}')
    if (first >= 0 && last > first) return parse(cleaned.slice(first, last + 1))
    throw new Error('复核结果不是合法 JSON')
  }
}

function normalizeAction(value) {
  const text = String(value || '').toLowerCase()
  if (text === 'replace' || text === 'correct' || text === 'fix' || text === 'misheard') return 'replace'
  if (text === 'insert' || text === 'missing' || text === 'add') return 'insert'
  if (text === 'keep' || text === 'ok' || text === 'no_change') return 'keep'
  return 'uncertain'
}

export function parseAuditReview(raw) {
  const value = parseJsonObject(raw)
  const items = Array.isArray(value.items) ? value.items : Array.isArray(value) ? value : []
  return items.map((item) => {
    const action = normalizeAction(item.action || item.verdict)
    const confidence = CONFIDENCE.has(item.confidence) ? item.confidence : 'low'
    return {
      id: String(item.id || '').trim(),
      action,
      jp: String(item.jp || '').trim(),
      zh: String(item.zh || '').trim(),
      confidence,
      reason: String(item.reason || '').trim().slice(0, 600),
    }
  }).filter((item) => item.id)
}

/**
 * Review audit candidates with the session model. The saved review is advisory:
 * use applyAuditReview to apply only explicitly eligible items to raw ASR.
 */
export async function reviewAudit(ctx, projectDir, options = {}) {
  const audit = loadAudit(projectDir)
  if (!audit) throw new Error('还没有定向复听结果（recognition-audit.json）；请先运行识别复核/复听')
  if (audit.suspects.length === 0) {
    return { review: { version: AUDIT_REVIEW_VERSION, generatedAt: new Date().toISOString(), items: [] }, route: null, path: null }
  }
  let overview = options.overview === false ? null : loadFreshOverview(projectDir)
  if (!overview && options.overview !== false) {
    const ensured = await ensureOverview(ctx, projectDir, { ...options })
    overview = ensured.overview
  }
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const prompt = buildAuditReviewPrompt(audit, overview)
  let raw = await completeText(ctx, route, {
    system: auditReviewSystemPrompt(),
    prompt,
    maxTokens: Math.min(8000, 1200 + audit.suspects.length * 180),
    signal: options.signal,
  })
  let parsed
  try {
    parsed = parseAuditReview(raw)
  } catch (error) {
    const reason = String(error && error.message ? error.message : error)
    raw = await completeText(ctx, route, {
      system: auditReviewSystemPrompt(),
      prompt: `${prompt}\n\n上一次回复无法解析（${reason}）。请只返回修复后的合法 JSON：\n${String(raw || '').slice(0, 6000)}`,
      maxTokens: Math.min(8000, 1200 + audit.suspects.length * 180),
      signal: options.signal,
    })
    parsed = parseAuditReview(raw)
  }
  // Do not let the model invent unknown ids or silently disappear a suspect.
  const byId = new Map(parsed.map((item) => [item.id, item]))
  const items = audit.suspects.map((suspect) => byId.get(suspect.id) || {
    id: suspect.id,
    action: 'uncertain',
    jp: '',
    zh: '',
    confidence: 'low',
    reason: '复核模型没有返回这一项',
  })
  const review = {
    version: AUDIT_REVIEW_VERSION,
    generatedAt: new Date().toISOString(),
    route: { provider: route.provider, model: route.model },
    items,
  }
  writeJsonAtomic(auditReviewPath(projectDir), review, { indent: 2, backups: 2 })
  return { review, route, path: auditReviewPath(projectDir) }
}

function confidenceRank(value) {
  return value === 'high' ? 2 : value === 'medium' ? 1 : 0
}

const BOUNDARY_MIN_CHARS = 5
const BOUNDARY_MIN_SHARE = 0.5
const BOUNDARY_SEPARATORS = /[\s、，,・]+/u

/**
 * Compare punctuation-insensitive text while keeping a map back to raw
 * offsets.  Audit replacements sometimes quote the neighbouring caption;
 * trimming on raw text keeps the accepted correction readable.
 */
function normalizeWithMap(text) {
  const raw = String(text || '')
  let normalized = ''
  const map = []
  for (let index = 0; index < raw.length;) {
    const original = String.fromCodePoint(raw.codePointAt(index))
    const folded = original.normalize('NFKC')
    if (!/[\s\p{P}\p{S}]/u.test(folded)) {
      for (const part of folded) {
        normalized += part
        map.push({ start: index, end: index + original.length })
      }
    }
    index += original.length
  }
  return { normalized, map }
}

function trimEdgeSeparators(text, side) {
  const value = String(text || '')
  return side === 'start' ? value.replace(new RegExp(`^${BOUNDARY_SEPARATORS.source}`, 'u'), '') : value.replace(new RegExp(`${BOUNDARY_SEPARATORS.source}$`, 'u'), '')
}

/**
 * Remove a duplicated boundary between an audit replacement and one adjacent
 * caption.  The model is told not to include neighbouring sentences, but a
 * re-listen window can still pull them in; silently keeping both copies is
 * worse than trimming the repeated part.  Only a substantial shared boundary
 * is removed, so ordinary short echoes are left alone.
 */
function trimBoundary(text, neighbor, side) {
  const left = normalizeWithMap(text)
  const right = normalizeWithMap(neighbor)
  // Compare code points, not UTF-16 code units: the map is built per code
  // point and non-BMP characters (for example a surrogate-pair name) would
  // otherwise shift the raw slice by one character.
  const leftChars = Array.from(left.normalized)
  const rightChars = Array.from(right.normalized)
  const shorter = Math.min(leftChars.length, rightChars.length)
  if (shorter < BOUNDARY_MIN_CHARS) return text
  const minimum = Math.max(BOUNDARY_MIN_CHARS, Math.ceil(shorter * BOUNDARY_MIN_SHARE))
  let matched = 0
  for (let size = shorter; size >= minimum; size -= 1) {
    const a = (side === 'end' ? leftChars.slice(-size) : leftChars.slice(0, size)).join('')
    const b = (side === 'end' ? rightChars.slice(0, size) : rightChars.slice(-size)).join('')
    if (a === b) {
      matched = size
      break
    }
  }
  if (matched === 0) return text
  if (side === 'end') {
    const rawStart = left.map[left.map.length - matched].start
    return trimEdgeSeparators(String(text).slice(0, rawStart), 'end')
  }
  const rawEnd = left.map[matched - 1].end
  return trimEdgeSeparators(String(text).slice(rawEnd), 'start')
}

/** Character edit distance, used only to spot overlapping near-duplicate captions. */
function editDistance(left, right) {
  const a = Array.from(left)
  const b = Array.from(right)
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= b.length; column += 1) {
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[b.length]
}

function nearDuplicate(left, right) {
  const a = normalizeWithMap(left).normalized
  const b = normalizeWithMap(right).normalized
  const longest = Math.max(a.length, b.length)
  if (longest < 6) return false
  return 1 - editDistance(a, b) / longest >= 0.65
}

/**
 * Apply eligible audit corrections to raw asr.json before cues exist. This is
 * deliberately transactional: if anything is unclear, the caller can re-run
 * on a copy and leave the original transcription untouched.
 */
export function applyAuditReview(projectDir, review, options = {}) {
  const reviewData = review || loadAuditReview(projectDir)
  if (!reviewData) throw new Error('还没有复核结果（recognition-audit-review.json）')
  const audit = loadAudit(projectDir)
  if (!audit) throw new Error('缺少 recognition-audit.json，无法对应可疑段')
  if (existsSync(join(projectDir, 'cues.json'))) {
    throw new Error('项目里已有 cues.json；识别复核只应在翻译前修改 asr.json，请先在新项目/原始转写上处理')
  }
  const asrPath = join(projectDir, 'asr.json')
  const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
  const minimum = confidenceRank(options.minConfidence || 'high')
  const acceptedIds = Array.isArray(options.ids) ? new Set(options.ids.map(String)) : null
  const byId = new Map(audit.suspects.map((suspect) => [suspect.id, suspect]))
  let fragments = Array.isArray(asr.fragments) ? asr.fragments.map((fragment) => ({ ...fragment })) : []
  const applied = []
  const skipped = []
  const previousEntries = Array.isArray(asr.auditApplied) ? asr.auditApplied : []
  const previousById = new Map(previousEntries.map((entry) => [String(entry.id), entry]))
  const acceptedSpans = previousEntries
    .map((entry) => ({ start: Number(entry.start), end: Number(entry.end), id: String(entry.id) }))
    .filter((span) => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start)
  const eligible = []
  for (const item of reviewData.items || []) {
    if (acceptedIds && !acceptedIds.has(String(item.id))) continue
    const explicitlyAccepted = acceptedIds !== null && acceptedIds.has(String(item.id)) && item.action === 'uncertain' && Boolean(item.jp)
    if (item.action !== 'replace' && item.action !== 'insert' && !explicitlyAccepted) continue
    if (!item.jp || confidenceRank(item.confidence) < minimum) continue
    const suspect = byId.get(item.id)
    if (!suspect) continue
    const previousEntry = previousById.get(String(item.id))
    // IDs are assigned per audit run.  Re-applying the same review must be
    // idempotent, but a later audit may reuse s1 for a different span.
    // Compare against the original suspect span: absorbing a near-duplicate
    // neighbour can move the applied span earlier than its source suspect.
    const storedStart = previousEntry ? (previousEntry.suspectStart ?? previousEntry.start) : null
    const sameStart = storedStart != null && Math.abs(Number(storedStart) - Number(suspect.start)) <= 0.05
    const sameText = previousEntry && String(previousEntry.jp || '') === String(item.jp || '')
    if (sameText && (storedStart == null || sameStart)) {
      skipped.push({ id: item.id, reason: '该项已经应用过' })
      continue
    }
    eligible.push({ item, suspect })
  }
  // Resolve overlaps in favour of higher-confidence evidence, then by time.
  // A long replace and a short insert can cover the same re-listened gap and
  // both be marked medium.  Applying both would overwrite the first result.
  eligible.sort((left, right) => confidenceRank(right.item.confidence) - confidenceRank(left.item.confidence)
    || Number(left.suspect.start) - Number(right.suspect.start)
    || String(left.item.id).localeCompare(String(right.item.id)))
  for (const { item, suspect } of eligible) {
    const start = Number(suspect.start)
    const end = Number(suspect.end)
    // VAD padding makes adjacent captions overlap by a few hundredths of a
    // second. Requiring a substantial share of the shorter span keeps an
    // audit replacement from swallowing the preceding/following line.
    const overlapping = fragments.filter((fragment) => {
      const overlap = Math.min(Number(fragment.end), end) - Math.max(Number(fragment.start), start)
      const shorter = Math.min(Number(fragment.end) - Number(fragment.start), end - start)
      return overlap > 0.05 && shorter > 0 && overlap >= shorter * 0.5
    })
    let spanStart = overlapping.length > 0 ? Math.min(start, ...overlapping.map((fragment) => Number(fragment.start))) : start
    let spanEnd = overlapping.length > 0 ? Math.max(end, ...overlapping.map((fragment) => Number(fragment.end))) : end
    const conflict = acceptedSpans.find((span) => span.id !== String(item.id)
      && Math.min(span.end, spanEnd) - Math.max(span.start, spanStart) > 0.05)
    if (conflict) {
      skipped.push({ id: item.id, reason: `与已应用的 ${conflict.id} 时间重叠` })
      continue
    }
    const remaining = fragments
      .filter((fragment) => !overlapping.includes(fragment))
      .sort((left, right) => Number(left.start) - Number(right.start) || Number(left.end) - Number(right.end))
    const nextIndex = remaining.findIndex((fragment) => Number(fragment.start) >= spanStart)
    const previous = nextIndex > 0 ? remaining[nextIndex - 1] : nextIndex === -1 ? remaining[remaining.length - 1] : null
    const next = nextIndex >= 0 ? remaining[nextIndex] : null
    let text = String(item.jp).trim()
    // Only inspect captions that really sit at this suspect's boundary.
    if (previous && spanStart - Number(previous.end) <= 1.5) text = trimBoundary(text, previous.text, 'start')
    if (next && Number(next.start) - spanEnd <= 1.5) text = trimBoundary(text, next.text, 'end')
    text = text.trim()
    if (!text) {
      skipped.push({ id: item.id, reason: '去掉与相邻字幕重复的文字后为空' })
      continue
    }
    // A VAD overlap can leave a second, slightly different copy of the same
    // phrase next to the replaced fragment (for example two ASR passes that
    // disagree on the first word).
    // Swallow only time-overlapping fragments with very similar text.
    const absorbed = fragments.filter((fragment) => !overlapping.includes(fragment)
      && Math.min(Number(fragment.end), spanEnd) - Math.max(Number(fragment.start), spanStart) > 0.05
      && nearDuplicate(text, fragment.text))
    if (absorbed.length > 0) {
      overlapping.push(...absorbed)
      spanStart = Math.min(spanStart, ...absorbed.map((fragment) => Number(fragment.start)))
      spanEnd = Math.max(spanEnd, ...absorbed.map((fragment) => Number(fragment.end)))
      const lateConflict = acceptedSpans.find((span) => span.id !== String(item.id)
        && Math.min(span.end, spanEnd) - Math.max(span.start, spanStart) > 0.05)
      if (lateConflict) {
        skipped.push({ id: item.id, reason: `与已应用的 ${lateConflict.id} 时间重叠` })
        continue
      }
    }
    const replacement = {
      start: spanStart,
      end: spanEnd,
      text,
      auditId: item.id,
    }
    fragments = fragments.filter((fragment) => !overlapping.includes(fragment))
    fragments.push(replacement)
    acceptedSpans.push({ start: spanStart, end: spanEnd, id: item.id })
    applied.push({
      id: item.id,
      action: item.action,
      confidence: item.confidence,
      jp: item.jp,
      zh: item.zh || '',
      start: spanStart,
      end: spanEnd,
      suspectStart: start,
      suspectEnd: end,
    })
  }
  fragments.sort((left, right) => Number(left.start) - Number(right.start) || Number(left.end) - Number(right.end))
  if (applied.length > 0) {
    asr.fragments = fragments
    const previous = Array.isArray(asr.auditApplied) ? asr.auditApplied : []
    const byId = new Map(previous.map((item) => [item.id, item]))
    for (const item of applied) byId.set(item.id, item)
    asr.auditApplied = [...byId.values()]
    writeJsonAtomic(asrPath, asr, { indent: 1, backups: 3 })
  }
  return { applied, total: applied.length, skipped }
}

/** Mark a review item as accepted or ignored after human confirmation. */
export function markAuditDecision(projectDir, id, decision) {
  const review = loadAuditReview(projectDir)
  if (!review) throw new Error('还没有复核结果（recognition-audit-review.json）')
  const item = review.items.find((entry) => entry.id === id)
  if (!item) throw new Error(`复核里没有 ${id}`)
  if (!['accepted', 'ignored', 'pending'].includes(decision)) throw new Error('decision 只能是 accepted、ignored 或 pending')
  item.decision = decision
  writeJsonAtomic(auditReviewPath(projectDir), review, { indent: 2, backups: 2 })
  return review
}
