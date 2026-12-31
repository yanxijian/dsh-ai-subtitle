import test from 'node:test'
import assert from 'node:assert/strict'

import { scanQuality } from '../src/quality.js'

// All names and dialogue in this file are synthetic test fixtures.

const makeFragments = () => Array.from({ length: 8 }, (_, index) => ({
  start: index * 2,
  end: index * 2 + 1.8,
}))

function cue(from, to, jp, zh = '译文') {
  return { from, to, jp, zh }
}

test('flags a partial tail-prefix rollback when the fragments overlap', () => {
  const fragments = makeFragments()
  const cues = [
    cue(1, 2, '一部の人の自由を犠牲にして', '牺牲一部分人的自由'),
    cue(3, 4, 'この自由を犠牲にして初めて成り立つものなんだよ', '只有牺牲一部分人的自由才能成立'),
  ]
  // force a small gap, matching an ASR chunk overlap
  fragments[2].start = 1.7
  fragments[0].end = 1.9
  fragments[1].end = 3.2
  const result = scanQuality(cues, fragments)
  assert.equal(result.counts.overlap, 1)
})

test('keeps a genuine repetition after a real pause', () => {
  const fragments = makeFragments()
  const cues = [
    cue(1, 1, 'ありがとうございました', '谢谢大家'),
    cue(3, 3, 'ありがとうございました', '谢谢大家'),
  ]
  const result = scanQuality(cues, fragments)
  assert.equal(result.counts.overlap, undefined)
  assert.equal(result.counts.duplicate, undefined)
})

test('still reports an exact duplicate inside the short-gap window', () => {
  const fragments = makeFragments()
  const cues = [
    cue(1, 1, 'ごめん', '抱歉'),
    cue(2, 2, 'ごめん', '抱歉'),
  ]
  const result = scanQuality(cues, fragments)
  assert.equal(result.counts.duplicate, 1)
  assert.equal(result.counts.overlap, undefined)
})

test('allows a short lead-in before the repeated clause', () => {
  const fragments = makeFragments()
  const cues = [
    cue(1, 1, '自由はこの地に根を張り', '自由在这片土地扎根'),
    cue(2, 2, 'そして自由はこの地に根を張り芽吹いた', '然后自由在这片土地扎根发芽'),
  ]
  const result = scanQuality(cues, fragments)
  assert.equal(result.counts.overlap, 1)
})

test('does not flag unrelated neighbouring lines', () => {
  const fragments = makeFragments()
  const cues = [
    cue(1, 1, '今日はいい天気ですね', '今天天气真好'),
    cue(2, 2, 'そうですね', '是啊'),
  ]
  const result = scanQuality(cues, fragments)
  assert.equal(result.counts.overlap, undefined)
})

test('attaches a strong speaker-change candidate to the covering cue', () => {
  const spans = [
    { start: 0, end: 1.8 },
    { start: 1.7, end: 3.8 },
  ]
  const cues = [cue(1, 2, '二つの声が入った長い行', '包含两个声音的长行')]
  const result = scanQuality(cues, spans, {
    speakerChanges: [{ scope: 'fragment', start: 0, end: 3.8, changeAt: 1.9, score: 0.92 }],
  })
  assert.equal(result.counts.speaker_change, 1)
  assert.match(result.items[0].detail, /说话人变化/)
})

test('ignores weak speaker-change candidates', () => {
  const spans = [{ start: 0, end: 3.8 }]
  const cues = [cue(1, 1, '一人の長い台詞', '一个人的长台词')]
  const result = scanQuality(cues, spans, {
    speakerChanges: [{ scope: 'fragment', start: 0, end: 3.8, changeAt: 1.9, score: 0.5 }],
  })
  assert.equal(result.counts.speaker_change, undefined)
})

test('attaches a boundary change only when one cue covers both fragments', () => {
  const spans = [
    { start: 0, end: 1.8 },
    { start: 1.9, end: 3.8 },
  ]
  const change = { scope: 'boundary', from: 1, to: 2, start: 0, end: 3.8, changeAt: 1.85, score: 0.9 }
  const separate = scanQuality(
    [cue(1, 1, '一人目の台詞', '第一个人的台词'), cue(2, 2, '二人目の台詞', '第二个人的台词')],
    spans,
    { speakerChanges: [change] },
  )
  assert.equal(separate.counts.speaker_change, undefined)
  const merged = scanQuality(
    [cue(1, 2, '一人目と二人目の台詞', '第一个和第二个人的台词')],
    spans,
    { speakerChanges: [change] },
  )
  assert.equal(merged.counts.speaker_change, 1)
})

test('flags a later caption whose whole text is contained in the previous one', () => {
  const spans = [{ start: 0, end: 1.8 }, { start: 1.9, end: 3.8 }]
  const result = scanQuality(
    [cue(1, 1, '最初の文と最後の文です', '第一句和最后一句'), cue(2, 2, '文と最後の文', '句和最后一句')],
    spans,
  )
  assert.equal(result.counts.overlap, 1)
})

test('flags a current caption that ends with the whole previous caption', () => {
  const spans = [{ start: 0, end: 1.8 }, { start: 1.9, end: 3.8 }]
  const result = scanQuality(
    [cue(1, 1, '末尾です', '末尾'), cue(2, 2, 'ここが末尾です', '这里是末尾')],
    spans,
  )
  assert.equal(result.counts.overlap, 1)
})

test('uses optional speaker sidecar clusters as multi-speaker review hints', () => {
  const spans = [{ start: 0, end: 2 }, { start: 2, end: 4 }]
  const cues = [cue(1, 2, '二人の会話', '两个人的对话')]
  const sidecar = {
    fragments: [
      { from: 1, to: 1, cluster: 0, speaker: 'S0', displayName: '女皇', mixed: false },
      { from: 2, to: 2, cluster: 1, speaker: 'S1', displayName: '道化', mixed: false },
    ],
  }
  const result = scanQuality(cues, spans, { speakerSidecar: sidecar })
  assert.equal(result.counts.speaker_mix, 1)
  assert.match(result.items[0].detail, /女皇\/道化/)
})
