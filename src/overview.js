import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from './atomic.js'

export const OVERVIEW_VERSION = 1
export const OVERVIEW_FILE = 'overview.json'
export const OVERVIEW_TEXT_FILE = 'overview.md'
export const OVERVIEW_CHUNK_CHARS = 12000

const WHITESPACE = /\s+/g

/** Path of the machine-readable whole-program overview. */
export function overviewPath(projectDir) {
  return join(projectDir, OVERVIEW_FILE)
}

/** Path of the human-readable overview, also suitable as project context. */
export function overviewTextPath(projectDir) {
  return join(projectDir, OVERVIEW_TEXT_FILE)
}

export const OVERVIEW_SYSTEM_PROMPT = [
  '你是日语视频字幕组的资深主编。你的任务不是逐句翻译，而是通读整份日文自动转写，整理一份供后续日文校对和中文翻译使用的全片背景摘要。',
  '转写来自语音识别，可能有人名、作品名、同音词错误。请综合全片上下文判断；不确定的内容明确写“不确定”，不要编造事实。',
  '只输出一个合法 JSON 对象，不要 Markdown 代码块，不要额外解释。',
  'JSON 结构：',
  '{',
  '  "title": "能识别的节目/视频名与本期主题；不确定可写“节目主题：…”",',
  '  "summary": "用中文写 4-8 句话的整片内容梗概：谁和谁、为什么聚在一起、按什么顺序讨论了哪些话题、结尾有什么告知。",',
  '  "people": [{"name":"日文原文写法", "aliases":["其他写法/昵称"], "role":"主持人/嘉宾/听众/提及人物", "note":"身份与关系"}],',
  '  "works": [{"name":"作品/节目/角色/杂志等原名", "zh":"常用中文名（不确定则空字符串）", "note":"相关上下文"}],',
  '  "terms": [{"jp":"节目中反复出现的关键词/专名", "zh":"建议译名", "note":"含义或易混点"}],',
  '  "topics": ["按时间顺序的主要话题"],',
  '  "style": "说话人的语气、称谓、笑点、口癖、固定环节说明",',
  '  "tricky": [{"heard":"疑似被听错的写法", "likely":"结合上下文推测的正确写法或词", "why":"理由/上下文"}]',
  '}',
  '要求：',
  '- people 必须区分节目主持人和嘉宾；aliases 收录转写中出现的各种写法、昵称、简称，以及明显的误听写法。',
  '- people 要尽量完整：除了主持人和嘉宾，朗读剧、短片或提及内容里的角色也要收录；只在少数分段出现但贯穿剧情、问答或本集主题的角色不要漏掉；声优本人与其饰演的角色分开列出。',
  '- 合并各段笔记时，不要只保留主要人物：各段「专名清单」里的角色名、作品名、固定环节和关键术语都要去重后尽量收进 people/works/terms；hints、术语表和旧版梗概里已确认的专名要优先保留并核对。',
  '- 如果提供了旧版梗概参考，只把它当作候选线索：当前转写支持的人物、别名、术语要保留；当前转写没有依据的内容不要照抄；当前转写出现的新专名要补进去。',
  '- terms 只保留后续校对最有用的专名、固定说法、节目环节，最多 20 个；不要把普通词汇塞进来。',
  '- tricky 只列你在全篇上下文中有较高把握的听写疑点，最多 6 条；把握不足就写 []，不要猜测。tricky 只供人工查看，不会交给自动校对模型。',
  '- summary 是中文，供人阅读和模型理解；不要只罗列关键词，要说明整片的来龙去脉。',
].join('\n')

export const CHUNK_SYSTEM_PROMPT = [
  '你是日语视频字幕组的资深主编，正在通读一份很长的自动转写。',
  '这是分段阅读阶段：请只记录本段对后续日文校对和翻译有用的信息：人物、昵称、作品/角色/杂志名、固定环节、主要话题、上下文线索、明显的听写疑点。',
  '不要逐句翻译，不要写完整节目 JSON，只输出简洁的中文笔记。尤其要记录本段专名的原文写法和上下文。',
  '每段末尾必须单列「专名清单」：列出本段出现的全部人名/角色名/昵称/作品名/固定环节/关键术语，保留日文原文写法；明显的误听写成「疑为…」；不要只记主要人物。',
  '人物、别名和各种误听写法都要保留在笔记里，方便后续全片合并去重；这份笔记会交给只看到各段笔记的合成步骤，漏记的名字不会凭空恢复。',
].join('\n')

function clip(value, max = 4000) {
  return typeof value === 'string' ? value.replace(WHITESPACE, ' ').trim().slice(0, max) : ''
}

function listOfStrings(value, maxItems = 20, maxChars = 200) {
  if (!Array.isArray(value)) return []
  return value.map((item) => clip(item, maxChars)).filter(Boolean).slice(0, maxItems)
}

function peopleOf(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const name = clip(item, 100)
      if (name) out.push({ name, aliases: [], role: '', note: '' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const name = clip(item.name || item.jp || item.zh, 100)
    if (!name) continue
    out.push({
      name,
      aliases: listOfStrings(item.aliases || item.alias || item.variants, 12, 60),
      role: clip(item.role || item.identity, 100),
      note: clip(item.note || item.notes || item.description, 400),
    })
  }
  return out.slice(0, 30)
}

function namedOf(value, nameKeys, maxItems = 30) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const name = clip(item, 120)
      if (name) out.push({ name, zh: '', note: '' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    let name = ''
    for (const key of nameKeys) {
      name = clip(item[key], 120)
      if (name) break
    }
    if (!name) continue
    out.push({
      name,
      zh: clip(item.zh || item.cn || item.translation, 120),
      note: clip(item.note || item.notes || item.context || item.description, 300),
    })
  }
  return out.slice(0, maxItems)
}

function trickyOf(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const heard = clip(item.heard || item.asr || item.wrong, 120)
    const likely = clip(item.likely || item.right || item.correct, 120)
    const why = clip(item.why || item.reason || item.note, 300)
    if (heard || likely) out.push({ heard, likely, why })
  }
  return out.slice(0, 30)
}

function parseJsonObject(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  try {
    const parsed = JSON.parse(cleaned)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // try the outermost object below
  }
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(cleaned.slice(first, last + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // fall through to the caller's repair round
    }
  }
  throw new Error('全片摘要不是合法 JSON')
}

/** Parse and sanitize a model's overview reply. */
export function parseOverviewReply(raw) {
  const value = parseJsonObject(raw)
  const summary = clip(value.summary || value.overview || value.content, 5000)
  if (!summary) throw new Error('全片摘要缺少 summary 字段')
  return {
    title: clip(value.title || value.name, 300),
    summary,
    people: peopleOf(value.people || value.characters || value.names),
    works: namedOf(value.works || value.work, ['name', 'jp', 'title', 'zh']),
    terms: namedOf(value.terms || value.glossary || value.keywords, ['jp', 'name', 'term', 'zh']).map((term) => ({
      jp: term.name,
      zh: term.zh,
      note: term.note,
    })),
    topics: listOfStrings(value.topics || value.sections, 30, 200),
    style: clip(value.style || value.tone || value.speechStyle, 2000),
    tricky: trickyOf(value.tricky || value.uncertain || value.corrections),
  }
}

/** Normalize a previously saved overview; malformed files are ignored. */
export function loadOverview(projectDir) {
  try {
    const data = JSON.parse(readFileSync(overviewPath(projectDir), 'utf8'))
    if (!data || typeof data !== 'object' || data.version !== OVERVIEW_VERSION) return null
    if (typeof data.summary !== 'string' || !data.summary.trim()) return null
    return data
  } catch {
    return null
  }
}

/** Hash of the transcript text used for an overview, for provenance and staleness checks. */
export function transcriptFingerprint(segments) {
  const hash = createHash('sha256')
  for (const segment of segments) {
    hash.update(`${segment.from}-${segment.to}\u0001${String(segment.text || '')}\u0002`)
  }
  return hash.digest('hex')
}

/**
 * Read the best available transcript: current proofread cue text when it covers
 * the whole ASR sequence, otherwise raw ASR fragments.
 */
export function overviewTranscript(projectDir) {
  let asr
  try {
    asr = JSON.parse(readFileSync(join(projectDir, 'asr.json'), 'utf8'))
  } catch {
    throw new Error(`项目里没有可用的识别结果（asr.json）：${projectDir}`)
  }
  if (!asr || !Array.isArray(asr.fragments) || asr.fragments.length === 0) {
    throw new Error('识别结果里没有内容（asr.json）')
  }
  const fragments = asr.fragments
  let segments = fragments.map((fragment, index) => ({
    from: index + 1,
    to: index + 1,
    start: Number(fragment.start) || 0,
    end: Number(fragment.end) || 0,
    text: String(fragment.text || '').trim(),
  }))
  let source = 'asr'

  try {
    const cues = JSON.parse(readFileSync(join(projectDir, 'cues.json'), 'utf8'))
    if (Array.isArray(cues) && cues.length > 0) {
      const fromCues = []
      let cursor = 1
      let usable = true
      for (const cue of cues) {
        const from = Number(cue.from)
        const to = Number(cue.to)
        const text = clip(cue.jp, 100000)
        if (!Number.isInteger(from) || !Number.isInteger(to) || from !== cursor || to < from || !text) {
          usable = false
          break
        }
        fromCues.push({
          from,
          to,
          start: Number(fragments[from - 1].start) || 0,
          end: Number(fragments[to - 1].end) || 0,
          text,
        })
        cursor = to + 1
      }
      if (usable && fromCues.length > 0 && cursor === fragments.length + 1) {
        segments = fromCues
        source = 'cues'
      }
    }
  } catch {
    // missing or partial cues: raw ASR is still usable for the overview
  }

  const chars = segments.reduce((total, segment) => total + segment.text.length, 0)
  return {
    source,
    segments,
    fragments: fragments.length,
    chars,
    hash: transcriptFingerprint(segments),
  }
}

/** Split a long transcript into reading chunks without breaking a cue. */
export function splitTranscript(segments, maxChars = OVERVIEW_CHUNK_CHARS) {
  const chunks = []
  let bucket = []
  let chars = 0
  for (const segment of segments) {
    const cost = segment.text.length + 16
    if (bucket.length > 0 && chars + cost > maxChars) {
      chunks.push({ from: bucket[0].from, to: bucket[bucket.length - 1].to, segments: bucket, chars })
      bucket = []
      chars = 0
    }
    bucket.push(segment)
    chars += cost
  }
  if (bucket.length > 0) chunks.push({ from: bucket[0].from, to: bucket[bucket.length - 1].to, segments: bucket, chars })
  return chunks
}

function transcriptBlock(segments) {
  return segments
    .map((segment) => `${segment.from}${segment.from === segment.to ? '' : '-' + segment.to}|${segment.text.replace(WHITESPACE, ' ').trim()}`)
    .join('\n')
}

function contextBlock(hints, glossary) {
  const lines = []
  if (hints && (hints.tags.length > 0 || hints.note)) {
    if (hints.tags.length > 0) lines.push('已有背景标签：' + hints.tags.join('、'))
    if (hints.note) lines.push('已有背景说明：' + hints.note)
  }
  if (glossary && glossary.terms.length > 0) {
    lines.push('已有术语表（可参考，不要盲从；如转写写法不同请结合上下文判断）：')
    for (const term of glossary.terms.slice(0, 40)) lines.push(`- ${term.jp} → ${term.zh}${term.kind ? `（${term.kind}）` : ''}`)
  }
  if (glossary && glossary.corrections.length > 0) {
    lines.push('已有确定性误写订正（这些已在后续流程中生效，摘要里可沿用）：')
    for (const correction of glossary.corrections.slice(0, 40)) lines.push(`- ${correction.from} ⇒ ${correction.to}`)
  }
  return lines
}

/**
 * Compact list of entities from an earlier overview.  Used only as candidate
 * spellings when an overview is regenerated: the current transcript still has
 * to support every retained name, but a good previous overview prevents a
 * regeneration from dropping established characters and their misheard forms.
 */
export function overviewReferenceLines(overview) {
  const lines = []
  if (!overview) return lines
  if (Array.isArray(overview.people) && overview.people.length > 0) {
    lines.push('人物：')
    for (const person of overview.people.slice(0, 40)) {
      if (!person || !person.name) continue
      const aliases = person.aliases && person.aliases.length > 0 ? `（又写作 ${person.aliases.join('、')}）` : ''
      const role = person.role ? `［${person.role}］` : ''
      lines.push(`- ${person.name}${aliases}${role}`)
    }
  }
  if (Array.isArray(overview.works) && overview.works.length > 0) {
    lines.push('作品/节目：')
    for (const work of overview.works.slice(0, 30)) {
      if (!work || !work.name) continue
      lines.push(`- ${work.name}${work.zh ? ' → ' + work.zh : ''}`)
    }
  }
  if (Array.isArray(overview.terms) && overview.terms.length > 0) {
    lines.push('专名与固定说法：')
    for (const term of overview.terms.slice(0, 40)) {
      const name = term.name || term.jp || ''
      if (!name) continue
      lines.push(`- ${name}${term.zh ? ' → ' + term.zh : ''}${term.note ? '：' + term.note : ''}`)
    }
  }
  return lines
}

function referenceBlock(previous) {
  const reference = overviewReferenceLines(previous)
  if (reference.length === 0) return []
  return [
    '旧版梗概中已记录的人物/作品/术语（只作候选线索；必须用当前转写重新核对，不能照抄当前转写没有支持的内容；当前转写出现的新专名要补进来）：',
    ...reference,
    '',
  ]
}

/** Prompt for a single-chunk full transcript. */
export function buildOverviewPrompt(transcript, { hints, glossary, previous } = {}) {
  const lines = []
  const context = contextBlock(hints, glossary)
  if (context.length > 0) lines.push(...context, '')
  lines.push(...referenceBlock(previous))
  lines.push(`全片转写共 ${transcript.segments.length} 条、约 ${transcript.chars} 个日文字符，来源：${transcript.source === 'cues' ? '当前校对后的字幕日文' : '原始 ASR'}。`)
  lines.push('请通读完整转写并输出摘要 JSON：', '', transcriptBlock(transcript.segments))
  return lines.join('\n')
}

/** Prompt for one chunk of a very long transcript. */
export function buildChunkNotesPrompt(chunk, index, total, { hints, glossary, previous } = {}) {
  const lines = []
  const context = contextBlock(hints, glossary)
  if (context.length > 0) lines.push(...context, '')
  lines.push(...referenceBlock(previous))
  lines.push(`这是第 ${index + 1}/${total} 段（碎片 ${chunk.from}-${chunk.to}，约 ${chunk.chars} 字符）。请输出本段中文阅读笔记：`, '', transcriptBlock(chunk.segments))
  return lines.join('\n')
}

/** Prompt for synthesizing per-chunk notes into the final JSON overview. */
export function buildOverviewSynthesisPrompt(chunkNotes, transcript, { hints, glossary, previous } = {}) {
  const lines = []
  const context = contextBlock(hints, glossary)
  if (context.length > 0) lines.push(...context, '')
  lines.push(...referenceBlock(previous))
  lines.push(`整份转写拆成 ${chunkNotes.length} 段阅读。下面是各段笔记，请综合它们输出最终的全片摘要 JSON。`)
  lines.push(`全片约 ${transcript.segments.length} 条、${transcript.chars} 个日文字符。不要遗漏跨段的节目主题、人物关系、作品名和首尾呼应；不确定的保持不确定。`)
  lines.push('请把各段「专名清单」中的人物/角色名（含别名与误听写法）、作品名、固定环节和关键术语合并去重后尽量完整地放进 people/works/terms；不要因为某个角色只在一段出现就丢弃。只把笔记和旧版线索中确有依据的内容写进最终 JSON。')
  lines.push('')
  for (let index = 0; index < chunkNotes.length; index += 1) {
    const note = chunkNotes[index]
    lines.push(`### 第 ${index + 1} 段（${note.from}-${note.to}）`, note.notes.trim(), '')
  }
  return lines.join('\n')
}

/** Lines for the translation/proofreading prompt; never treated as dialogue. */
export function overviewPromptLines(overview) {
  const lines = []
  if (!overview) return lines
  if (overview.title) lines.push('标题/主题：' + overview.title)
  if (overview.summary) lines.push('内容梗概：' + overview.summary)
  if (Array.isArray(overview.people) && overview.people.length > 0) {
    lines.push('人物：')
    for (const person of overview.people) {
      const aliases = person.aliases && person.aliases.length > 0 ? `（又写作 ${person.aliases.join('、')}）` : ''
      const role = person.role ? `［${person.role}］` : ''
      const note = person.note ? '：' + person.note : ''
      lines.push(`- ${person.name}${aliases}${role}${note}`)
    }
  }
  if (Array.isArray(overview.works) && overview.works.length > 0) {
    lines.push('作品/节目：')
    for (const work of overview.works) lines.push(`- ${work.name}${work.zh ? ' → ' + work.zh : ''}${work.note ? '：' + work.note : ''}`)
  }
  if (Array.isArray(overview.terms) && overview.terms.length > 0) {
    lines.push('专名与固定说法：')
    for (const term of overview.terms) {
      const name = term.name || term.jp || ''
      lines.push(`- ${name}${term.zh ? ' → ' + term.zh : ''}${term.note ? '：' + term.note : ''}`)
    }
  }
  if (Array.isArray(overview.topics) && overview.topics.length > 0) lines.push('话题顺序：' + overview.topics.join(' → '))
  if (overview.style) lines.push('语气与笑点：' + overview.style)
  // Deliberately do not send overview.tricky to translation/proofreading:
  // guesses can bias the model into "fixing" correct dialogue. It stays in the
  // saved overview for human reference only.
  return lines
}

/** Save both the structured overview and a Markdown copy for the user. */
export function saveOverview(projectDir, overview) {
  writeJsonAtomic(overviewPath(projectDir), overview, { indent: 2, backups: 2 })
  writeTextAtomic(overviewTextPath(projectDir), overviewMarkdown(overview), { backups: 2 })
  return overviewPath(projectDir)
}

/** A compact, readable overview for the panel, tool output and project archive. */
export function overviewMarkdown(overview) {
  const lines = []
  lines.push('# AI 全片摘要', '')
  if (overview.title) lines.push('**标题 / 主题**：' + overview.title, '')
  if (overview.summary) lines.push('## 内容梗概', '', overview.summary, '')
  if (Array.isArray(overview.people) && overview.people.length > 0) {
    lines.push('## 人物', '')
    for (const person of overview.people) {
      const aliases = person.aliases && person.aliases.length > 0 ? `（又写作 ${person.aliases.join('、')}）` : ''
      const role = person.role ? `［${person.role}］` : ''
      lines.push(`- **${person.name}**${aliases}${role}${person.note ? '：' + person.note : ''}`)
    }
    lines.push('')
  }
  if (Array.isArray(overview.topics) && overview.topics.length > 0) lines.push('## 话题顺序', '', ...overview.topics.map((topic, index) => `${index + 1}. ${topic}`), '')
  if (Array.isArray(overview.works) && overview.works.length > 0) {
    lines.push('## 作品 / 节目', '')
    for (const work of overview.works) lines.push(`- ${work.name}${work.zh ? ' → ' + work.zh : ''}${work.note ? '：' + work.note : ''}`)
    lines.push('')
  }
  if (Array.isArray(overview.terms) && overview.terms.length > 0) {
    lines.push('## 专名与固定说法', '')
    for (const term of overview.terms) {
      const name = term.name || term.jp || ''
      lines.push(`- ${name}${term.zh ? ' → ' + term.zh : ''}${term.note ? '：' + term.note : ''}`)
    }
    lines.push('')
  }
  if (overview.style) lines.push('## 语气与笑点', '', overview.style, '')
  if (Array.isArray(overview.tricky) && overview.tricky.length > 0) {
    lines.push('## 可能的听写疑点（仅供人工参考，不参与 AI 校对）', '')
    for (const item of overview.tricky) lines.push(`- 听成「${item.heard}」→ 可能是「${item.likely}」${item.why ? '：' + item.why : ''}`)
    lines.push('')
  }
  const meta = []
  if (overview.route) meta.push(`模型：${overview.route.provider}/${overview.route.model}`)
  if (overview.source) meta.push(`来源：${overview.source.kind === 'cues' ? '校对后的字幕日文' : '原始 ASR'} · ${overview.source.chars} 字`)
  if (overview.updatedAt) meta.push(`生成时间：${overview.updatedAt}`)
  if (meta.length > 0) lines.push('---', '', meta.join('；'))
  return lines.join('\n') + '\n'
}

/** Read overview state, including whether it still matches the current transcript text. */
export function overviewState(projectDir) {
  const overview = loadOverview(projectDir)
  if (!overview) return { overview: null, exists: false, fresh: false }
  let fresh = false
  try {
    fresh = overview.source && overview.source.hash === overviewTranscript(projectDir).hash
  } catch {
    fresh = false
  }
  return { overview, exists: true, fresh }
}

/** The saved overview only when it still matches the current transcript text. */
export function loadFreshOverview(projectDir) {
  const state = overviewState(projectDir)
  return state.fresh ? state.overview : null
}
