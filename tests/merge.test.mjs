import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { mergeShortCues, validateCues } from '../src/cues.js'

/** Four fragments, two seconds apart, one second long. */
const fragments = [
  { start: 0, end: 1 },
  { start: 1.1, end: 2 },
  { start: 2.2, end: 3 },
  { start: 3.3, end: 4 },
]

const cue = (from, to, zh, extra = {}) => ({ from, to, jp: 'あ'.repeat(to - from + 1), zh, ...extra })

describe('mergeShortCues', () => {
  it('merges two close short cues', () => {
    const { cues, merged } = mergeShortCues([cue(1, 1, '好'), { ...cue(2, 2, '的'), jp: 'い' }], fragments)
    assert.equal(merged, 1)
    assert.deepEqual(cues, [{ from: 1, to: 2, jp: 'あい', zh: '好的' }])
  })

  it('keeps repeated speech as two separate lines', () => {
    const { cues, merged } = mergeShortCues([cue(1, 1, '好'), cue(2, 2, '好')], fragments)
    assert.equal(merged, 0)
    assert.equal(cues.length, 2)
  })

  it('keeps cues that are far apart', () => {
    const gap = [{ start: 0, end: 1 }, { start: 5, end: 6 }]
    const { merged } = mergeShortCues([cue(1, 1, '好'), cue(2, 2, '的')], gap)
    assert.equal(merged, 0)
  })

  it('keeps a merged line under the combined limit', () => {
    const long = '一'.repeat(14)
    const { merged } = mergeShortCues([cue(1, 1, long), cue(2, 2, long)], fragments)
    assert.equal(merged, 0)
  })

  it('never merges across a long span', () => {
    const wide = [{ start: 0, end: 4 }, { start: 4.1, end: 9 }]
    const { merged } = mergeShortCues([cue(1, 1, '好'), cue(2, 2, '的')], wide)
    assert.equal(merged, 0)
  })
  it('does not merge a question with the line that follows', () => {
    const a = { from: 1, to: 1, jp: 'まってた', zh: '等了吗？' }
    const b = { from: 2, to: 2, jp: 'まってました', zh: '等了呢' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues.length, 2)
    assert.equal(cues[0].zh, '等了吗？')
  })

  it('adds a separator when two statements would run together', () => {
    const a = { from: 1, to: 1, jp: 'そう', zh: '这样' }
    const b = { from: 2, to: 2, jp: 'なるほど', zh: '原来如此' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].zh, '这样。原来如此')
  })

  it('uses a period when the left clause is complete', () => {
    const a = { from: 1, to: 1, jp: 'まってました', zh: '等了呢' }
    const b = { from: 2, to: 2, jp: 'じゃあ', zh: '那今天' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].zh, '等了呢。那今天')
  })
  it('joins short interjections without a comma', () => {
    const a = { from: 1, to: 1, jp: 'はい', zh: '好' }
    const b = { from: 2, to: 2, jp: 'そう', zh: '的' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].zh, '好的')
  })
  it('adds Japanese punctuation when joining clauses', () => {
    const a = { from: 1, to: 1, jp: 'ごめん', zh: '抱歉' }
    const b = { from: 2, to: 2, jp: 'おれは', zh: '我' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].jp, 'ごめん。おれは')
  })
  it('keeps a half-width question mark when the line stays alone', () => {
    const a = { from: 1, to: 1, jp: 'まってた?', zh: '等了吗？' }
    const b = { from: 2, to: 2, jp: 'まってました', zh: '等了呢' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].jp, 'まってた?')
  })
  it('never merges a skip cue', () => {
    const { merged } = mergeShortCues([cue(1, 1, '好'), cue(2, 2, '', { skip: true })], fragments)
    assert.equal(merged, 0)
  })

  it('never merges a manually timed cue', () => {
    const { merged } = mergeShortCues([cue(1, 1, '好'), cue(2, 2, '的', { start: 1.1, end: 2 })], fragments)
    assert.equal(merged, 0)
  })

  it('keeps the merged list contiguous', () => {
    const input = [cue(1, 1, '好'), cue(2, 2, '的'), cue(3, 3, '嗯'), cue(4, 4, '啊')]
    const { cues } = mergeShortCues(input, fragments)
    const check = validateCues(cues, fragments.length)
    assert.equal(check.ok, true)
  })
})
