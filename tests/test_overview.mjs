import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CHUNK_SYSTEM_PROMPT,
  OVERVIEW_SYSTEM_PROMPT,
  buildChunkNotesPrompt,
  buildOverviewSynthesisPrompt,
  overviewReferenceLines,
} from '../src/overview.js'

// All names, works and dialogue in this file are fictional test fixtures.

const segments = [
  { from: 1, to: 1, start: 0, end: 2, text: '今日はゲストに来てもらいました' },
  { from: 2, to: 2, start: 2, end: 4, text: 'キャラクターの名前も出てきます' },
]
const transcript = { source: 'asr', segments, chars: segments.reduce((sum, item) => sum + item.text.length, 0) }
const previous = {
  title: '旧标题',
  summary: '旧梗概正文，不应作为本轮事实来源被直接复制。',
  people: [
    { name: '月城', aliases: ['ゲッセイ', '月城先生'], role: '提及人物', note: '角色' },
    { name: '森川遥', aliases: ['森川'], role: '主持人', note: '声优' },
  ],
  works: [{ name: '星港', zh: '星港', note: '作品' }],
  terms: [{ jp: 'ルナ', zh: '月石', note: '游戏内货币' }, { jp: 'アステル', zh: '阿斯特拉', note: '' }],
  tricky: [{ heard: 'ゲッセイ', likely: '月城', why: '角色名' }],
}

test('overview prompts ask for a complete people and proper-name list', () => {
  assert.match(OVERVIEW_SYSTEM_PROMPT, /people 要尽量完整/)
  assert.match(OVERVIEW_SYSTEM_PROMPT, /专名清单/)
  assert.match(OVERVIEW_SYSTEM_PROMPT, /旧版梗概参考/)
  assert.match(CHUNK_SYSTEM_PROMPT, /专名清单/)
  assert.match(CHUNK_SYSTEM_PROMPT, /全部人名/)
})

test('previous overview reference keeps names, aliases and terms but not its summary', () => {
  const lines = overviewReferenceLines(previous).join('\n')
  assert.match(lines, /月城（又写作 ゲッセイ、月城先生）/)
  assert.match(lines, /ルナ → 月石/)
  assert.match(lines, /アステル → 阿斯特拉/)
  assert.equal(lines.includes('旧梗概正文'), false)
})

test('synthesis prompt includes the previous overview as a re-verified candidate list', () => {
  const prompt = buildOverviewSynthesisPrompt(
    [{ from: 1, to: 1, notes: '本段笔记：月城、ゲッセイ、ルナ。' }],
    transcript,
    { hints: { tags: [], note: '' }, glossary: { terms: [], corrections: [] }, previous },
  )
  assert.match(prompt, /旧版梗概中已记录的人物\/作品\/术语/)
  assert.match(prompt, /月城（又写作 ゲッセイ、月城先生）/)
  assert.match(prompt, /必须用当前转写重新核对/)
  assert.match(prompt, /专名清单/)
  assert.match(prompt, /不要因为某个角色只在一段出现就丢弃/)
  assert.equal(prompt.includes('旧梗概正文'), false)
})

test('chunk notes prompt also receives the candidate names from the previous overview', () => {
  const prompt = buildChunkNotesPrompt(
    { from: 1, to: 2, chars: transcript.chars, segments },
    0,
    1,
    { hints: { tags: [], note: '' }, glossary: { terms: [], corrections: [] }, previous },
  )
  assert.match(prompt, /旧版梗概中已记录的人物\/作品\/术语/)
  assert.match(prompt, /月城（又写作 ゲッセイ、月城先生）/)
  assert.match(prompt, /必须用当前转写重新核对/)
})

test('without a previous overview the prompts stay clean', () => {
  const prompt = buildChunkNotesPrompt(
    { from: 1, to: 2, chars: transcript.chars, segments },
    0,
    1,
    { hints: { tags: [], note: '' }, glossary: { terms: [], corrections: [] } },
  )
  assert.equal(prompt.includes('旧版梗概中已记录'), false)
})
