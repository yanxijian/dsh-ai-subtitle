import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { feedbackForBatch } from './feedback.js'
import { loadHints } from './hints.js'
import { glossaryPath, loadGlossary, termsInText } from './glossary.js'
import { applyBatch, loadProject, nextBatch, planBatches, renderBatch, salvageLines } from './review.js'

const SYSTEM_PROMPT = [
  '你是专业的日语视频字幕翻译，把日文逐条翻译成简体中文。',
  '输入每行格式为 "from-to|日文"，输出必须保持完全相同的行数和 from-to 编号，格式为 "from-to|日文|中文"。',
  '规则：',
  '1. 只输出这些行，不要编号说明、不要解释、不要 Markdown 代码块。',
  '2. 中文简洁口语化，一条字幕通常不超过 30 个汉字。',
  '3. 标记为 <skip> 的行原样输出 "from-to|<skip>"。',
  '4. 术语表给出的译法必须优先使用。',
  '5. 用户的意见优先于你自己的判断，按意见修改对应条目。',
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
  writeFileSync(
    routeFile(projectDir),
    JSON.stringify({ provider: route.provider, model: route.model, at: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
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

/** One non-streaming-for-consumers call: collect the text of a single prompt. */
export async function completeText(ctx, route, request = {}) {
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
      system: SYSTEM_PROMPT,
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
    throw new Error('模型返回错误：' + (finish.failure && finish.failure.message ? finish.failure.message : 'unknown'))
  }
  if (finish && finish.kind === 'aborted') throw new Error('模型调用已取消')
  return text.trim()
}

/** The prompt for one batch: glossary, feedback, and the lines to translate. */
export function buildPrompt(projectDir, batch, fragments, cues, glossary, feedback, hints, mode = 'translate') {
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
    lines.push('- 修正同音字、漏字、重复、断句错误，保留说话人的语气、口癖和停顿感。')
    lines.push('- 不要改写措辞，不要补出没说过的内容；没有把握的地方保持原样。')
    lines.push('- 输出的 jp 必须是校正后的日文。')
  }
  lines.push('', '待翻译：', block)
  return lines.join('\n')
}

function stripFence(text) {
  return text
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

/**
 * Translate one batch through the session's model and write the result back.
 * Returns the same summary shape as applyBatch plus the route used.
 */
export async function translateBatch(ctx, projectDir, options = {}) {
  const { cues, fragments } = loadProject(projectDir)
  const glossary = loadGlossary(options.glossary || glossaryPath(projectDir))
  const batches = planBatches(fragments, cues)
  const batch = options.batch
    ? batches.find((item) => item.id === options.batch)
    : nextBatch(batches, cues)
  if (!batch) return { done: true, message: '所有批次都已翻译' }

  const feedback = feedbackForBatch(projectDir, batch.id)
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const prompt = buildPrompt(projectDir, batch, fragments, cues, glossary, feedback, undefined, options.mode)
  const raw = await completeText(ctx, route, { prompt, signal: options.signal })
  const text = stripFence(raw)
  const lines = salvageLines(text)
  if (!lines) {
    throw new Error(
      `模型没有按格式返回（${route.provider}/${route.model}）。原始回复的前 200 字：${text.slice(0, 200)}`,
    )
  }
  const applied = applyBatch(projectDir, { batch: batch.id, lines })
  saveRoute(projectDir, route)
  return { ...applied, route: `${route.provider}/${route.model}`, feedback: feedback.length }
}

/** Translate every remaining batch, reporting progress after each one. */
export async function translateRemaining(ctx, projectDir, options = {}) {
  const route = options.route || (await resolveRoute(ctx, { ...options, projectDir }))
  const done = []
  for (;;) {
    if (options.signal && options.signal.aborted) throw new Error('已取消')
    const result = await translateBatch(ctx, projectDir, { ...options, route })
    if (result.done) break
    done.push(result.batch)
    if (options.onProgress) options.onProgress(done.length, result.batch)
    if (options.limit && done.length >= options.limit) break
  }
  return { batches: done, route: `${route.provider}/${route.model}` }
}
