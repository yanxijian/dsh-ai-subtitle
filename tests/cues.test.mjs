import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildRows, validateCues } from '../src/cues.js'
import { fragmentsFor } from './helpers.mjs'

const cue = (from, to, extra = {}) => ({ from, to, jp: '発話' + from, zh: '译文' + from, ...extra })

describe('validateCues coverage', () => {
  it('accepts a contiguous cover starting at one', () => {
    const cues = [cue(1, 1), cue(2, 3)]
    assert.deepEqual(validateCues(cues, 3), { ok: true, errors: [] })
  })

  it('rejects a file that starts after fragment one', () => {
    const result = validateCues([cue(3, 5)], 5)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((line) => line.includes('expected from=1')))
  })

  it('rejects ranges outside 1..total', () => {
    assert.equal(validateCues([cue(0, 3)], 3).ok, false)
    assert.equal(validateCues([cue(1, 4)], 3).ok, false)
  })

  it('keeps allowing split pieces and their widened merged tail', () => {
    // A fragment may be split into several subtitles; the last piece may then be
    // merged with the following fragment. This is the one intentional overlap.
    const cues = [cue(1, 1, { start: 0, end: .2 }), cue(1, 1, { start: .2, end: .4 }), cue(1, 2, { start: .4, end: 1.2 }), cue(3, 3)]
    assert.deepEqual(validateCues(cues, 3), { ok: true, errors: [] })
  })
})

describe('buildRows timing', () => {
  it('does not let the minimum duration create overlapping rows', () => {
    const fragments = [
      { start: 0, end: 0.5, text: 'あ' },
      { start: 0.55, end: 1.0, text: 'い' },
      { start: 1.05, end: 1.5, text: 'う' },
    ]
    const rows = buildRows(fragments, [cue(1, 1), cue(2, 2), cue(3, 3)], { minDuration: 1.2, maxDuration: 9 })
    assert.equal(rows.length, 3)
    for (let index = 0; index < rows.length; index += 1) {
      assert.ok(rows[index].end > rows[index].start, `row ${index} has positive duration`)
      if (index + 1 < rows.length) {
        assert.ok(rows[index].end <= rows[index + 1].start, `row ${index} must not overlap the next one`)
      }
    }
  })

  it('still stretches a short row when the next row is far away', () => {
    const fragments = [
      { start: 0, end: 0.4, text: 'あ' },
      { start: 10, end: 11, text: 'い' },
    ]
    const rows = buildRows(fragments, [cue(1, 1), cue(2, 2)], { minDuration: 1.2, maxDuration: 9 })
    assert.equal(rows[0].end - rows[0].start, 1200)
  })
})
