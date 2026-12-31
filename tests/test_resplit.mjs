import test from 'node:test'
import assert from 'node:assert/strict'

import { buildResplitPrompt, needsResplit, speakerHintFor } from '../src/resplit.js'

const cue = {
  from: 10,
  to: 11,
  jp: '前の人が話して、次の人が答えます。',
  zh: '前一个人说，下一个人回答。',
}

test('finds the strongest covered speaker change inside a cue', () => {
  const span = { start: 20, end: 27 }
  const changes = [
    { scope: 'fragment', from: 10, to: 10, changeAt: 22, score: 0.86 },
    { scope: 'fragment', from: 10, to: 11, changeAt: 24, score: 0.94 },
    { scope: 'boundary', from: 11, to: 12, changeAt: 26, score: 0.99 },
  ]
  const hint = speakerHintFor(cue, span, changes)
  assert.equal(hint.changeAt, 24)
  assert.equal(hint.score, 0.94)
})

test('rejects weak or out-of-cue candidates', () => {
  const span = { start: 20, end: 27 }
  const changes = [
    { scope: 'fragment', from: 10, to: 10, changeAt: 22, score: 0.5 },
    { scope: 'fragment', from: 10, to: 10, changeAt: 29, score: 0.95 },
  ]
  assert.equal(speakerHintFor(cue, span, changes), null)
})

test('a strong speaker hint makes a short cue worth a resplit pass', () => {
  const hint = { scope: 'fragment', changeAt: 21, score: 0.9 }
  assert.equal(needsResplit(cue, 3, null), false)
  assert.equal(needsResplit(cue, 3, hint), true)
  assert.equal(needsResplit({ ...cue, skip: true }, 3, hint), false)
})

test('the prompt includes the audio hint only when present', () => {
  const hint = { scope: 'fragment', changeAt: 21.25, score: 0.9 }
  const plain = buildResplitPrompt(cue)
  const guided = buildResplitPrompt(cue, hint)
  assert.equal(plain.includes('音频分析提示'), false)
  assert.equal(guided.includes('音频分析提示'), true)
  assert.match(guided, /21\.25/)
  assert.match(guided, /0\.90/)
})

test('the prompt locates the hint relative to the cue span', () => {
  const hint = { scope: 'boundary', from: 10, to: 11, changeAt: 24, score: 0.94 }
  const prompt = buildResplitPrompt(cue, hint, { start: 20, end: 27 })
  assert.match(prompt, /本条约 20\.00–27\.00 秒/)
  assert.match(prompt, /相对本条 \+4\.00 秒/)
  assert.match(prompt, /约 57% 位置/)
  assert.match(prompt, /片段 10 与 11 的衔接处/)
})
