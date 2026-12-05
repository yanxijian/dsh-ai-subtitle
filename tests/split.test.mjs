import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { splitLongCues, validateCues } from '../src/cues.js'

const fragments = [{ start: 0, end: 12, text: 'あ'.repeat(60) }]

describe('splitLongCues', () => {
  it('splits a long cue into readable pieces and covers the original time', () => {
    const cue = { from: 1, to: 1, jp: 'あ'.repeat(60), zh: '第一句话。第二句话，第三句话？第四句话！第五句话说完了' }
    const { cues, split } = splitLongCues([cue], fragments)
    assert.ok(split >= 1)
    assert.ok(cues.length > 1)
    for (const piece of cues) {
      assert.ok(String(piece.zh).length <= 24)
      assert.equal(piece.from, 1)
      assert.equal(piece.to, 1)
    }
    assert.equal(cues[0].start, 0)
    assert.equal(cues[cues.length - 1].end, 12)
    for (let i = 1; i < cues.length; i += 1) assert.equal(cues[i].start, cues[i - 1].end)
  })

  it('splits at spaces instead of mid-word when there is no punctuation', () => {
    const cue = { from: 1, to: 1, jp: 'あ'.repeat(60), zh: '真的不紧张吗 真的不紧张吗 真的不紧张吗 真的不紧张吗' }
    const { cues } = splitLongCues([cue], fragments)
    for (const piece of cues) assert.ok(piece.zh.startsWith('真的不紧张吗'))
  })

  it('splits a short line that still spans too long', () => {
    const slow = [{ start: 0, end: 14 }]
    const cue = { from: 1, to: 1, jp: 'あ'.repeat(20), zh: '好的 我们开始吧' }
    const { cues } = splitLongCues([cue], slow)
    assert.equal(cues.length, 2)
    assert.equal(cues[0].end, cues[1].start)
  })

  it('does not cut a two-character line even when it lingers', () => {
    const slow = [{ start: 0, end: 27 }]
    const cue = { from: 1, to: 1, jp: 'おめでとう', zh: '恭喜' }
    const { cues } = splitLongCues([cue], slow)
    assert.equal(cues.length, 1)
    assert.equal(cues[0].zh, '恭喜')
  })
  it('leaves short cues alone', () => {
    const cue = { from: 1, to: 1, jp: 'あ', zh: '好的' }
    const { cues, split } = splitLongCues([cue], fragments)
    assert.equal(split, 0)
    assert.deepEqual(cues, [cue])
  })

  it('leaves manually timed cues alone', () => {
    const cue = { from: 1, to: 1, jp: 'あ'.repeat(60), zh: '一'.repeat(50), start: 0, end: 12 }
    const { split } = splitLongCues([cue], fragments)
    assert.equal(split, 0)
  })

  it('keeps the split list valid for coverage', () => {
    const cue = { from: 1, to: 1, jp: 'あ'.repeat(60), zh: '一'.repeat(50) }
    const { cues } = splitLongCues([cue], fragments)
    const check = validateCues(cues, 1)
    assert.equal(check.ok, true)
  })
  it('accepts one merged range split into several pieces', () => {
    const cues = [
      { from: 1, to: 2, jp: 'あ', zh: '第一段', start: 0, end: 1 },
      { from: 1, to: 2, jp: 'い', zh: '第二段', start: 1, end: 2 },
      { from: 3, to: 3, jp: 'う', zh: '第三段' },
    ]
    assert.equal(validateCues(cues, 3).ok, true)
  })
})