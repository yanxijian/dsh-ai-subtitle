import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildRows, deriveCueTimes, toSrt, validateCues } from '../src/cues.js'

const fragments = [
  { start: 0, end: 2, text: 'ごめん' },
  { start: 2, end: 4, text: 'こんばんは' },
  { start: 4, end: 6, text: 'よろしく' },
]

describe('skip cues', () => {
  it('still satisfy the coverage check', () => {
    const cues = [
      { from: 1, to: 1, jp: '', zh: '', skip: true },
      { from: 2, to: 3, jp: 'こんばんはよろしく', zh: '晚上好，请多关照' },
    ]
    assert.equal(validateCues(cues, fragments.length).ok, true)
  })

  it('produce no subtitle row', () => {
    const cues = [
      { from: 1, to: 1, jp: '', zh: '', skip: true },
      { from: 2, to: 3, jp: 'こんばんはよろしく', zh: '晚上好，请多关照' },
    ]
    const rows = buildRows(fragments, cues, { minDuration: 1.2, maxDuration: 9 })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].jp, 'こんばんはよろしく')
    assert.equal(rows[0].start, 2000)
    const srt = toSrt(rows)
    assert.ok(!srt.includes('ごめん'))
  })

  it('gets a time range in the editor', () => {
    const cues = [{ from: 1, to: 2, jp: '', zh: '', skip: true }]
    const times = deriveCueTimes(fragments, cues)
    assert.equal(times.length, 1)
    assert.equal(times[0].start, 0)
    assert.equal(times[0].end, 4)
    assert.equal(times[0].skip, true)
  })
})
