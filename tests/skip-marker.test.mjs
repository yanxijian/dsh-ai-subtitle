import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { mergeShortCues } from '../src/cues.js'
import { parseLines } from '../src/review.js'

describe('skip marker in the Chinese column', () => {
  it('is treated as a skipped row', () => {
    const { rows } = parseLines('1-2|アリブルー|<skip>\n3|はい|好')
    assert.equal(rows.length, 2)
    assert.equal(rows[0].skip, true)
    assert.equal(rows[1].zh, '好')
  })
})

describe('separator before a full clause', () => {
  it('adds a period after a one-character interjection', () => {
    const fragments = [{ start: 0, end: 1 }, { start: 1.1, end: 3 }]
    const a = { from: 1, to: 1, jp: 'どうぞ', zh: '请' }
    const b = { from: 2, to: 2, jp: '本当に', zh: '真的不紧张吗' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].zh, '请。真的不紧张吗？')
  })

  it('keeps two short words together', () => {
    const fragments = [{ start: 0, end: 1 }, { start: 1.1, end: 2 }]
    const a = { from: 1, to: 1, jp: 'はい', zh: '好' }
    const b = { from: 2, to: 2, jp: 'そう', zh: '的' }
    const { cues } = mergeShortCues([a, b], fragments)
    assert.equal(cues[0].zh, '好的')
  })
})
