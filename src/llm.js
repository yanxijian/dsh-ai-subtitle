import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'
import { feedbackForBatch } from './feedback.js'
import { loadHints } from './hints.js'
import { glossaryPath, loadGlossary, termsInText } from './glossary.js'
import {
  CHUNK_SYSTEM_PROMPT,
  OVERVIEW_VERSION,
  OVERVIEW_SYSTEM_PROMPT,
  buildChunkNotesPrompt,
  buildOverviewPrompt,
  buildOverviewSynthesisPrompt,
  loadFreshOverview,
  loadOverview,
  overviewPath,
  overviewPromptLines,
  overviewTranscript,
  parseOverviewReply,
  saveOverview,
  splitTranscript,
} from './overview.js'
import { applyBatch, batchState, loadProject, nextBatch, planBatches, renderBatch, salvageLines } from './review.js'
import { cuesFingerprint } from './revisions.js'

const SYSTEM_PROMPT = [
'你是专业的日语视频字幕译者，为中文观众制作可直接使用的字幕。',
'输入每行 "from-to|日文"，已有中文时为 "from-to|日文|中文"；输出 "from-to|校正后的日文|中文"。',
'规则：',
'1. 只输出这些行，不要解释、不要编号、不要 Markdown 代码块。',
'2. 输出行数必须与输入完全相同，一行都不能少、不能多；每行的 from-to 编号必须逐字照抄输入。即使两行都很短、语义相连、看起来可以合成一句，也必须各占一行；严禁合并、拆分、重排、越界或省略编号。',
'3. 中文口语化，不逐字直译；同一句在相邻行重复时，各行的译文可以写成同一个短句，不要越写越长。',
'4. 标点用中文全角「，。？！——…」；每条字幕结尾不加句号，但句中该有的标点必须保留。问号只用于真正的疑问句：原文是陈述、接续（如「ということで」「〜けど」「〜て」）、感叹或语气停顿（「〜ね」）时不要加问号，也不要用问号表示迟疑；迟疑可以用「…」或自然语气词。',
'5. 明显不是台词的内容（纯音乐、效果音、听不清的背景人声、无意义拟声）输出 from-to|<skip>；有实际语义的对话、语气回应和笑声必须保留。',
'6. 朗读信件、引用他人发言、复述聊天内容、歌词等引用内容，用中文引号 “ ” 包裹；说话人自己的话不加引号；引号内再用单引号 ‘ ’。',
'7. 人名、作品名、术语按术语表统一。',
'8. 校对日文：只修正明显的同音字、漏字、重复和断句，并补上缺失的句读（、。？！）；不改动措辞，不确定就保留原文。',
'9. 用户的意见优先于你自己的判断。',
'10. 译文要像中文母语者写的字幕：口语、顺、短。不要逐词对应，可以调整语序、合并重复、省略主语。',
'11. 避免书面词：十分→很、因此→所以、然而→不过、大约→大概、立刻→马上、以及→和。',
'12. 语气词只在中文里说得自然时才加（ね→嘛/吧/啊），不要每句都添。',
'14. 人名、作品名一律使用术语表的中文写法；原文假名与术语表对不上时，按发音和上下文判断为同一人。',
'13. 示例（照着这个语感写）：',
'   日：今日はいい天気ですね / そうですね、散歩でも行きましょうか',
'   中：今天天气真好啊 / 是啊，要不要去散散步',
'   日：この店のラーメン、すごくおいしいですよ / へえ、知らなかった',
'   中：这家的拉面特别好吃哦 / 诶，我还不知道呢',
'   日：初めて来たの？ / うん、友達に聞いて',
'   中：第一次来吗？ / 嗯，听朋友说的',
].join('\n')

export function routeFile(projectDir) {
  return join(projectDir, 'translate.json')
}

export function readSavedRoute(projectDir) {
  try {
    const data = JSON.parse(readFileSync(routeFile(projectDir), 'utf8'))
    if (data && data.provider && data.model) return { provider: data.provider, model: data.model }
  } catch {
    // no saved route yet
  }
  return null
}

export function saveRoute(projectDir, route) {
  writeJsonAtomic(
    routeFile(projectDir),
    { provider: route.provider, model: route.model, at: new Date().toISOString() },
    { indent: 2, backups: 1 },
  )
}

/** The account-backed route works without an API key, so prefer it over a keyed one. */
function preferredProvider(providers) {
  const account = providers.find((item) => /account/i.test(item.id) || /account/i.test(item.name || ''))
  return account || providers[0]
}

/** Pick the provider/model the user is already signed in to, unless one is named. */
export async function resolveRoute(ctx, options = {}) {
  if (!ctx || !ctx.llm || typeof ctx.llm.listProviders !== 'function') {
    throw new Error('这个环境没有可用的模型服务（ctx.llm）')
  }
  const providers = ctx.llm.listProviders()
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new Error('没有已登录的模型提供方，请先在 DSH 设置里配置模型')
  }
  const saved = options.projectDir ? readSavedRoute(options.projectDir) : null
  const provider = options.provider || (saved && providers.some((item) => item.id === saved.provider) ? saved.provider : preferredProvider(providers).id)
  if (!providers.some((item) => item.id === provider)) {
    throw new Error(`未知的模型提供方 ${provider}，可用：${providers.map((item) => item.id).join(', ')}`)
  }
  const models = await ctx.llm.listModels(provider)
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error(`提供方 ${provider} 没有列出可用模型`)
  }
  const savedModel = saved && saved.provider === provider && models.some((item) => item.id === saved.model) ? saved.model : null
  const model = options.model || savedModel || models[0].id
  return { provider, model }
}

/**
 * Pick a reasoning effort the model advertises, or undefined when it offers none.
 * @param ctx - the injected model context.
 * @param route - provider and model to ask about.
 */
async function pickEffort(ctx, route) {
  try {
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model)
    const efforts = info && info.reasoning && info.reasoning.efforts
    return Array.isArray(efforts) && efforts.length > 0 ? efforts[0].id : undefined
  } catch {
    return undefined
  }
}

const TRANSIENT_CODES = new Set([
  'RATE_LIMIT', 'TIMEOUT', 'NETWORK', 'SERVER', 'UNAVAILABLE', 'OVERLOADED', 'INTERNAL', 'CONNECTION',
])

/**
 * Whether a failed call is worth retrying: rate limits, timeouts, transport
 * breaks and 5xx. Authentication, invalid requests and content refusals are not.
 * @param error - error thrown by the stream or the terminal finish chunk.
 */
export function isTransientError(error) {
  const code = String((error && error.code) || '').toUpperCase()
  const message = String((error && error.message) || error || '')
  if (TRANSIENT_CODES.has(code)) return true
  return /\b(429|500|502|503|504)\b|timeout|timed out|超时|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network/i.test(message)
}

/**
 * Whether the provider refused the content rather than failing. These are final:
 * retrying the same text cannot change the provider's decision.
 * @param error - error thrown by the stream or the terminal finish chunk.
 */
export function isContentRefusal(error) {
  const code = String((error && error.code) || '').toUpperCase()
  const message = String((error && (error.providerMessage || error.message)) || error || '')
  if (code === 'SENSITIVE' || code === 'CONTENT_POLICY' || code === 'MODERATION') return true
  return /sensitive|moderation|content.?policy|safety|refus|违规|敏感/i.test(message)
}

/** One attempt: stream the call, then expose the terminal failure with its code. */
async function completeOnce(ctx, route, request, reasoningEffort) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('模型调用超时')), request.timeoutMs || 180000)
  const signal = request.signal
    ? AbortSignal.any([request.signal, controller.signal])
    : controller.signal
  let text = ''
  let finish
  try {
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      system: request.system || SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
      temperature: 0.2,
      maxTokens: request.maxTokens || 8192,
      signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  } finally {
    clearTimeout(timer)
  }
  if (finish && finish.kind === 'error') {
    const failure = finish.failure || {}
    const error = new Error('模型返回错误：' + (failure.message || 'unknown'))
    error.code = failure.code || ''
    error.providerMessage = failure.message || ''
    throw error
  }
  if (finish && finish.kind === 'aborted') throw new Error('模型调用已取消')
  return text.trim()
}

/**
 * One call for consumers: collects the text, retries transient failures twice,
 * and never retries a content refusal.
 */
export async function completeText(ctx, route, request = {}) {
  const reasoningEffort = await pickEffort(ctx, route)
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await completeOnce(ctx, route, request, reasoningEffort)
    } catch (error) {
      if (isContentRefusal(error) || !isTransientError(error) || attempt >= 2) throw error
      const delay = 800 * (attempt + 1)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delay)
        if (request.signal) {
          request.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('模型调用已取消'))
          }, { once: true })
        }
      })
    }
  }
}

/**
 * Glossary terms that are relevant to this program but did not literally match
 * the current batch.  Proofreading gets them as a quick reference so a name
 * that was misheard into an ordinary word (for example a character name in a
 * self-introduction) can still be recognised.  They are advisory only: the
 * prompt explicitly forbids inserting words the batch did not say.
 */
export function glossaryReferenceTerms(glossary, fragments, hints, overview, matched = []) {
  const terms = Array.isArray(glossary && glossary.terms) ? glossary.terms : []
  const transcript = (Array.isArray(fragments) ? fragments : []).map((item) => String(item && item.text || '')).join('\n')
  const context = [
    ...(hints && Array.isArray(hints.tags) ? hints.tags : []),
    String((hints && hints.note) || ''),
    overviewPromptLines(overview).join('\n'),
  ].join('\n')
  const matchedKeys = new Set((Array.isArray(matched) ? matched : []).map((term) => term && term.jp).filter(Boolean))
  const seen = new Set()
  const out = []
  for (const term of terms) {
    if (!term || !term.jp || !term.zh || matchedKeys.has(term.jp) || seen.has(term.jp)) continue
    if (!transcript.includes(term.jp) && !context.includes(term.jp) && !context.includes(term.zh)) continue
    seen.add(term.jp)
    out.push(term)
    if (out.length >= 80) break
  }
  return out
}

/** The prompt for one batch: whole-program overview, glossary, feedback, and the lines to translate. */
export function buildPrompt(projectDir, batch, fragments, cues, glossary, feedback, hints, mode = 'translate', overview = loadFreshOverview(projectDir)) {
  const context = hints || loadHints(projectDir)
  const block = renderBatch(batch, fragments, cues, glossary)
  const jpText = fragments.slice(batch.from - 1, batch.to).map((item) => item.text).join('')
  const terms = termsInText(jpText, glossary.terms)
  const lines = []
  if (context.tags.length > 0 || context.note) {
    lines.push('视频背景（翻译与校对时保持这个方向）：')
    if (context.tags.length > 0) lines.push('- 标签：' + context.tags.join('、'))
    if (context.note) lines.push('- 说明：' + context.note)
    lines.push('')
  }
  if (overview) {
    lines.push('全片通读摘要（已由 AI 先通读完整内容；只提供内容梗概、人物、作品、专名和语气等整体信息，用于判断上下文与专有名词。摘要不是台词，不要照抄或往字幕里补充内容）：')
    lines.push(...overviewPromptLines(overview))
    lines.push('')
  }
  lines.push('术语表（必须遵守）：')
  if (terms.length === 0) lines.push('- 本批没有命中术语')
  for (const term of terms) lines.push(`- ${term.jp} → ${term.zh}`)
  if (feedback.length > 0) {
    lines.push('', '用户意见（优先处理）：')
    for (const note of feedback) lines.push(`- ${note}`)
  }
  if (mode === 'proofread') {
    lines.push('')
    lines.push('另外：先校正日文的识别错误再翻译。')
    lines.push('- 修正同音字、漏字、重复、断句错误，补上缺失的句读（、。？！），保留说话人的语气、口癖和停顿感。')
    lines.push('- 不要改写措辞，不要补出没说过的内容；没有把握的地方保持原样。')
    lines.push('- 输出的 jp 必须是校正后的日文。')
    lines.push('- 日文里的半角 ? 和 ! 请写成全角「？」「！」。')
    lines.push('- 仍然必须逐行给出中文译文：每行格式是 from-to|校正后的日文|中文，不能只有日文列。')
    if (overview) {
      lines.push('- 校对前已通读全片。请用上面的人物、作品、专名和内容梗概，回头校正本批中明显被听错的同音字、人名、作品名和固定说法；核对同一人物、昵称、专名的写法是否统一。')
      lines.push('- 这里不会提供猜测性的改写清单；任何日文订正都必须由本批原文和全片上下文支持。摘要不是台词，与本批文本不一致时以本批原文和上下文共同判断，绝不要凭摘要补出原音频没有说的内容。')
    }
    const referenceTerms = glossaryReferenceTerms(glossary, fragments, context, overview, terms)
    if (referenceTerms.length > 0) {
      lines.push('', '全片专名速查（来自术语表；只用于识别本批可能被听错的人名、作品名和固定说法，不是要求把未出现的词塞进本批）：')
      for (const term of referenceTerms) lines.push(`- ${term.jp} → ${term.zh}`)
      lines.push('如果本批的某个词读音或字形像上面某个专名，却被写成了语义突兀的普通词（尤其在人名、自我介绍、角色台词、选项或活动通知里），请结合上下文核对并校正；上下文不支持就保留原文。绝不能为了套用速查表而改写通顺的普通句，或添加原音频没有说的内容。')
    }
    lines.push('- 引用全片人物、角色名和固定说法时，以全片梗概、术语表与专名速查为准；原文写法与这些表对不上但读音、语境明显指向同一专名时，优先校正为该专名，而不是另造一个普通词。')
  }
  lines.push('', '待翻译：', block)
  const rowCount = block.split(/\r?\n/).filter((line) => /^\d/.test(line)).length
  lines.push(
    '',
    `再次强调：上面输入共 ${rowCount} 行，你的回复也必须恰好 ${rowCount} 行；`
      + '每一行的 from-to 必须与输入同一位置完全相同，并且每行必须是 from-to|校正后的日文|中文三列（整段确实无台词时才用 |<skip>）。'
      + '这不是只做日文校对：每行都必须有中文译文。绝对不要合并、拆分或改变任何一行编号。',
  )
  return lines.join('\n')
}

function stripFence(text) {
  return text
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

/**
 * Read the whole program and write a compact editorial overview. This is a
 * separate call from translation because a batch alone cannot see who the guest
 * is, which works are being discussed, or how a misheard name recurs elsewhere.
 */
export async function summarizeProject(ctx, projectDir, options = {}) {
  const transcript = overviewTranscript(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const hints = loadHints(projectDir)
  // A previous overview is valuable context when the transcript changed only
  // slightly (audit fixes, cleanup, a re-transcription).  It is passed as a
  // candidate spelling list, never as truth: every name still has to be
  // supported by the current transcript.
  const previous = loadOverview(projectDir)
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const chunks = splitTranscript(transcript.segments)
  const progress = (pct, message) => {
    if (options.onProgress) options.onProgress(Math.max(0, Math.min(100, pct)), message)
  }

  progress(8, `通读全片：${transcript.segments.length} 条，${transcript.chars} 字`)
  const notes = []
  if (chunks.length > 1) {
    for (let index = 0; index < chunks.length; index += 1) {
      if (options.signal && options.signal.aborted) throw new Error('已取消')
      const message = `通读全片：第 ${index + 1}/${chunks.length} 段`
      progress(10 + 55 * (index / chunks.length), message)
      const prompt = buildChunkNotesPrompt(chunks[index], index, chunks.length, { hints, glossary, previous })
      const text = await completeText(ctx, route, {
        system: CHUNK_SYSTEM_PROMPT,
        prompt,
        maxTokens: 2400,
        signal: options.signal,
      })
      notes.push({ from: chunks[index].from, to: chunks[index].to, notes: text })
    }
  }

  const prompt = chunks.length > 1
    ? buildOverviewSynthesisPrompt(notes, transcript, { hints, glossary, previous })
    : buildOverviewPrompt(transcript, { hints, glossary, previous })
  progress(72, '通读全片：整理内容摘要与人物专名…')
  let raw = await completeText(ctx, route, {
    system: OVERVIEW_SYSTEM_PROMPT,
    prompt,
    maxTokens: 8000,
    signal: options.signal,
  })
  let parsed
  try {
    parsed = parseOverviewReply(raw)
  } catch (error) {
    const reason = String(error && error.message ? error.message : error)
    progress(82, '全片摘要格式需要修复，重新整理…')
    raw = await completeText(ctx, route, {
      system: OVERVIEW_SYSTEM_PROMPT,
      prompt: `${prompt}\n\n上一次回复无法解析（${reason}）。请直接返回一个修复后的合法 JSON 对象，不要解释、不要 Markdown：\n${String(raw || '').slice(0, 5000)}`,
      maxTokens: 8000,
      signal: options.signal,
    })
    parsed = parseOverviewReply(raw)
  }

  const existing = previous
  const now = new Date().toISOString()
  const overview = {
    version: OVERVIEW_VERSION,
    ...parsed,
    createdAt: existing && existing.createdAt ? existing.createdAt : now,
    updatedAt: now,
    route: { provider: route.provider, model: route.model },
    source: {
      kind: transcript.source,
      hash: transcript.hash,
      fragments: transcript.fragments,
      chars: transcript.chars,
      chunks: chunks.length,
    },
  }
  saveOverview(projectDir, overview)
  progress(100, '全片摘要已生成')
  return { overview, route, path: overviewPath(projectDir), generated: true }
}

/**
 * Reuse a saved overview unless the caller explicitly asks to read the program
 * again, or the transcript it was built from has changed since. A stale
 * overview (after audit corrections or a re-transcription) must not keep
 * feeding old names and facts into the prompts.
 */
export async function ensureOverview(ctx, projectDir, options = {}) {
  const existing = options.refresh === true ? null : loadOverview(projectDir)
  if (existing) {
    let fresh = false
    try {
      fresh = Boolean(existing.source && existing.source.hash === overviewTranscript(projectDir).hash)
    } catch {
      fresh = false
    }
    if (fresh) {
      return { overview: existing, route: existing.route || null, path: overviewPath(projectDir), generated: false }
    }
  }
  const result = await summarizeProject(ctx, projectDir, options)
  return { ...result, generated: true }
}

/**
 * Generate the overview when proofreading starts, but never let a failed or
 * unparseable summary block the translation itself: fall back to proofreading
 * without the overview and report it as a warning.
 */
async function prepareOverview(ctx, projectDir, route, options) {
  try {
    await ensureOverview(ctx, projectDir, { ...options, route })
    return true
  } catch (error) {
    if (options.signal && options.signal.aborted) throw error
    const message = String(error && error.message ? error.message : error)
    if (options.onWarning) options.onWarning('通读全片失败，改为不带摘要继续校对：' + message)
    return false
  }
}

/**
 * Translate one batch through the session's model and write the result back.
 * Returns the same summary shape as applyBatch plus the route used.
 */
/**
 * Ask the model for one batch and validate the reply without writing cues.
 * The caller decides when to apply it, so parallel batches can be written in
 * order and never leave a gap in the file.
 */
export async function prepareBatchLines(ctx, projectDir, options = {}) {
  const { cues, fragments } = loadProject(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const batches = planBatches(fragments, cues)
  const batch = options.batch
    ? batches.find((item) => item.id === options.batch)
    : nextBatch(batches, cues)
  if (!batch) {
    if (options.batch) throw new Error('批次 ' + options.batch + ' 不在当前计划里，请重试')
    return { done: true, message: '所有批次都已翻译' }
  }

  const baseFingerprint = cuesFingerprint(
    cues.filter((cue) => Number(cue.to) >= batch.from && Number(cue.from) <= batch.to),
  )
  const feedback = feedbackForBatch(projectDir, batch.id)
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const overview = options.overview === false ? null : loadFreshOverview(projectDir)
  const prompt = buildPrompt(projectDir, batch, fragments, cues, glossary, feedback, undefined, options.mode, overview)
  const check = (candidate) => applyBatch(projectDir, {
    batch: batch.id,
    lines: candidate,
    dryRun: true,
    preserveRanges: true,
    expectedFingerprint: baseFingerprint,
  })

  const ask = async (text) => {
    let raw
    try {
      raw = await completeText(ctx, route, { prompt: text, signal: options.signal })
    } catch (error) {
      if (isContentRefusal(error)) {
        const detail = String(error.providerMessage || error.message || error)
        throw new Error(
          `批次 ${batch.id} 被模型拒绝（内容审核，${route.provider}/${route.model}）：${detail}\n`
          + '可以换一个允许该内容的模型（例如自托管模型），或用「逐条修改」手动填写这一批。',
        )
      }
      throw error
    }
    const stripped = stripFence(raw)
    const lines = salvageLines(stripped)
    if (!lines) {
      throw new Error(
        `模型没有按格式返回（${route.provider}/${route.model}）。原始回复的前 200 字：${stripped.slice(0, 200)}`,
      )
    }
    return lines
  }

  let lines = await ask(prompt)
  let preview
  try {
    preview = check(lines)
  } catch (error) {
    if (error && error.code === 'CUES_CHANGED') throw error
    const reason = String(error && error.message ? error.message : error)
    const retryPrompt = `${prompt}

注意：上一轮输出没有通过校验（${reason}）。请重新输出：
- 严格一行对一行，from-to 与输入完全一致，不合并、不拆分、不越界；
- 每一行都必须有中文；纯音乐、音效或无法翻译的行输出 "from-to|<skip>"，不要留空。`
    lines = await ask(retryPrompt)
    preview = check(lines)
  }

  saveRoute(projectDir, route)
  return { batch, lines, route, feedback: feedback.length, preview, baseFingerprint }
}

/** Translate one batch and write it immediately (used by the single-batch tool). */
export async function translateBatch(ctx, projectDir, options = {}) {
  // Proofreading needs whole-program context, so create the overview first if
  // it is missing. A saved overview is reused; explicit refresh lives on the
  // overview action/route.
  let route = options.route
  let useOverview = options.overview
  if (options.mode === 'proofread' && options.overview !== false) {
    route = route || (await resolveRoute(ctx, { ...options, projectDir }))
    if (!(await prepareOverview(ctx, projectDir, route, options))) useOverview = false
  }
  const prepared = await prepareBatchLines(ctx, projectDir, {
    ...options,
    ...(route ? { route } : {}),
    ...(useOverview === false ? { overview: false } : {}),
  })
  if (prepared.done) return prepared
  const applied = applyBatch(projectDir, {
    batch: prepared.batch.id,
    lines: prepared.lines,
    preserveRanges: true,
    expectedFingerprint: prepared.baseFingerprint,
  })
  return { ...applied, route: `${prepared.route.provider}/${prepared.route.model}`, feedback: prepared.feedback }
}

/** Translate every remaining batch, reporting progress after each one. */
export async function translateRemaining(ctx, projectDir, options = {}) {
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const { cues, fragments } = loadProject(projectDir)
  const batches = planBatches(fragments, cues)
  const pending = batches.filter((batch) => !batchState(batch, cues).translated).map((batch) => batch.id)
  if (pending.length === 0) return { batches: [], route: `${route.provider}/${route.model}` }

  // Read the whole transcript once before any batch proofreading starts. This
  // happens before the worker pool so concurrent batches all share the same
  // overview and only one summarization call is made.
  let useOverview = options.overview
  if (options.mode === 'proofread' && options.overview !== false) {
    const ready = await prepareOverview(ctx, projectDir, route, { ...options, onProgress: options.onOverview })
    if (!ready) useOverview = false
  }

  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 1, 8))
  const results = new Array(pending.length)
  const done = []
  const failures = []
  let nextSlot = 0
  let applySlot = 0
  let limitHit = false

  const flush = () => {
    while (applySlot < pending.length && results[applySlot]) {
      const item = results[applySlot]
      applyBatch(projectDir, {
        batch: item.batch.id,
        lines: item.lines,
        preserveRanges: true,
        expectedFingerprint: item.baseFingerprint,
      })
      done.push(item.batch.id)
      if (options.onProgress) options.onProgress(done.length, item.batch.id)
      results[applySlot] = null
      applySlot += 1
      if (options.limit && done.length >= options.limit) limitHit = true
    }
  }

  const worker = async () => {
    for (;;) {
      if (options.signal && options.signal.aborted) throw new Error('已取消')
      if (limitHit) return
      const slot = nextSlot
      if (slot >= pending.length) return
      nextSlot += 1
      try {
        const prepared = await prepareBatchLines(ctx, projectDir, {
          ...options,
          route,
          batch: pending[slot],
          ...(useOverview === false ? { overview: false } : {}),
        })
        if (prepared.done) return
        results[slot] = prepared
        flush()
      } catch (error) {
        failures.push(String(error && error.message ? error.message : error))
        return
      }
    }
  }

  // Model calls run in parallel; the writes above happen strictly in batch order,
  // so the cue file always stays contiguous.
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, () => worker())
  await Promise.all(workers)
  if (failures.length > 0) throw new Error(failures[0])
  return { batches: done, route: `${route.provider}/${route.model}` }
}
