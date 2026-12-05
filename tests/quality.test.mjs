import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { scanQuality } from '../src/quality.js'

const fragments = [
  { start: 0, end: 1 },
  { start: 1.05, end: 2 },
  { start: 2.1, end: 3 },
  { start: 3.2, end: 4.5 },
]

describe('scanQuality', () => {
  it('reports empty, short and long lines', () => {
    const cues = [
      { from: 1, to: 1, jp: 'はい', zh: '' },
      { from: 2, to: 2, jp: 'はい', zh: '好' },
      { from: 3, to: 3, jp: 'あ', zh: '一'.repeat(31) },
    ]
    const report = scanQuality(cues, fragments)
    assert.equal(report.counts.empty, 1)
    assert.equal(report.counts.short, 1)
    assert.equal(report.counts.long, 1)
  })

  it('reports kana inside Chinese and a too-short ratio', () => {
    const cues = [
      { from: 1, to: 1, jp: 'ハナコです', zh: 'ハナコ' },
      { from: 2, to: 2, jp: 'これはとても長い日本語の文です', zh: '好' },
    ]
    const report = scanQuality(cues, fragments)
    assert.equal(report.counts.kana, 1)
    assert.ok(report.counts.ratio >= 1)
  })

  it('reports only near-simultaneous duplicates', () => {
    const cues = [
      { from: 1, to: 1, jp: 'ごめん', zh: '抱歉' },
      { from: 2, to: 2, jp: 'ごめん', zh: '抱歉' },
      { from: 3, to: 3, jp: 'ごめん', zh: '抱歉' },
    ]
    // 1-2 are 0.05s apart (ASR overlap), 3 is 0.1s later but still close.
    const report = scanQuality(cues, fragments, { sameGap: 0.3 })
    assert.ok(report.counts.duplicate >= 1)
  })

  it('keeps at most 300 items but counts everything', () => {
    const cues = Array.from({ length: 400 }, (_, index) => ({ from: 1, to: 1, jp: 'はい', zh: '' }))
    const report = scanQuality(cues, fragments)
    assert.equal(report.counts.empty, 400)
    assert.equal(report.items.length, 300)
  })
})
