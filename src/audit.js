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
  for (const item of reviewData.items || []) {
    if (acceptedIds && !acceptedIds.has(String(item.id))) continue
    const explicitlyAccepted = acceptedIds !== null && acceptedIds.has(String(item.id)) && item.action === 'uncertain' && Boolean(item.jp)
    if (item.action !== 'replace' && item.action !== 'insert' && !explicitlyAccepted) continue
    if (!item.jp || confidenceRank(item.confidence) < minimum) continue
    const suspect = byId.get(item.id)
    if (!suspect) continue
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
    const replacement = {
      start: overlapping.length > 0 ? Math.min(start, ...overlapping.map((fragment) => Number(fragment.start))) : start,
      end: overlapping.length > 0 ? Math.max(end, ...overlapping.map((fragment) => Number(fragment.end))) : end,
      text: item.jp,
      auditId: item.id,
    }
    fragments = fragments.filter((fragment) => !overlapping.includes(fragment))
    fragments.push(replacement)
    applied.push({ id: item.id, action: item.action, confidence: item.confidence, jp: item.jp, zh: item.zh || '' })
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
  return { applied, total: applied.length }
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
