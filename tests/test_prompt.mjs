import test from 'node:test'
import assert from 'node:assert/strict'

import { buildPrompt, glossaryReferenceTerms } from '../src/llm.js'

// All names, works and dialogue in this file are fictional test fixtures.

const glossary = {
  terms: [
    { jp: '月城', zh: '月城', kind: 'name' },
    { jp: 'ルナ', zh: '月石', kind: 'term' },
    { jp: 'アステル', zh: '阿斯特拉', kind: 'name' },
    { jp: '共通', zh: '共同', kind: 'term' },
  ],
  corrections: [],
}
const hints = { tags: ['游戏节目'], note: '节目里会提到月城和月石。' }
const overview = {
  title: '测试节目',
  summary: '围绕游戏角色展开的节目。',
  people: [{ name: '月城', aliases: ['ゲッセイ'], role: '提及人物', note: '角色' }],
  works: [], terms: [], topics: [], style: '',
}
const fragments = [
  { start: 0, end: 2, text: 'ゲッセイの声を担当しています' },
  { start: 2, end: 4, text: '共通の話題です' },
]
const cues = []
const batch = { id: '1-2', from: 1, to: 2, fragments: 2, chars: 20 }
const feedback = []

test('quick reference includes names supported by the whole program, not unrelated terms', () => {
  const reference = glossaryReferenceTerms(glossary, fragments, hints, overview, [])
  const keys = reference.map((term) => term.jp)
  assert.ok(keys.includes('月城'))
  assert.ok(keys.includes('ルナ'))
  assert.ok(keys.includes('共通'))
  assert.equal(keys.includes('アステル'), false)
})

test('differs from the batch-matched terms and excludes them from the quick reference', () => {
  const matched = [glossary.terms[3]]
  const reference = glossaryReferenceTerms(glossary, fragments, hints, overview, matched)
  assert.equal(reference.some((term) => term.jp === '共通'), false)
  assert.equal(reference.some((term) => term.jp === '月城'), true)
})

test('proofreading prompt adds the full-program quick reference with a no-insertion rule', () => {
  const prompt = buildPrompt('unused-project', batch, fragments, cues, glossary, feedback, hints, 'proofread', overview)
  assert.match(prompt, /全片专名速查/)
  assert.match(prompt, /月城 → 月城/)
  assert.match(prompt, /ルナ → 月石/)
  assert.equal(prompt.includes('アステル → 阿斯特拉'), false)
  assert.match(prompt, /绝不能为了套用速查表而改写通顺的普通句/)
  assert.match(prompt, /添加原音频没有说的内容/)
})

test('translation-only mode does not add the proofreading quick reference', () => {
  const prompt = buildPrompt('unused-project', batch, fragments, cues, glossary, feedback, hints, 'translate', overview)
  assert.equal(prompt.includes('全片专名速查'), false)
})
