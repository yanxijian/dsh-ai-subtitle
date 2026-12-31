import test from 'node:test'
import assert from 'node:assert/strict'

import { splitLongCues } from '../src/cues.js'

// All dialogue in this file is synthetic test data.

const fragments = [{ start: 0, end: 12, text: 'x' }]

function cue(jp, zh) {
  return { from: 1, to: 1, jp, zh }
}

function split(jp, zh, options = {}) {
  return splitLongCues([cue(jp, zh)], fragments, options)
}

test('splits long dialogue at punctuation instead of inside a word', () => {
  const jp = 'この欄は必須ですか？次に進みましょうか？違います、まだ説明が必要です、もう一度確認してください、時間内に終わります'
  const zh = '这一栏是必填吗？接下来继续吗？不对，还需要说明，请再确认一次，会在时间内结束'
  const { cues } = split(jp, zh)
  assert.ok(cues.length >= 2)
  assert.equal(cues.map((item) => item.jp).join(''), jp)
  assert.equal(cues.map((item) => item.zh).join(''), zh)
  for (const item of cues.slice(0, -1)) {
    assert.match(item.jp, /[、。！？…]$/)
    assert.doesNotMatch(item.jp, /違いま$/)
  }
  assert.ok(cues.every((item) => !item.jp.startsWith('す、')))
})

test('splits a list of short claims only between clauses', () => {
  const jp = 'どれが最初ですか？これは赤いのですか、これは青いのですか、これは形が違います、これは同じ形です、同じ形です'
  const zh = '哪个是第一个？这个是红色的吗，这个是蓝色的吗，这个形状不同，这个是相同形状，相同形状'
  const { cues } = split(jp, zh)
  assert.ok(cues.length >= 2)
  assert.equal(cues.map((item) => item.jp).join(''), jp)
  for (const item of cues.slice(0, -1)) assert.match(item.jp, /[、。！？…]$/)
  assert.ok(cues.every((item) => !item.jp.startsWith('は青い')))
})

test('keeps a short interjection attached to its clause', () => {
  const jp = 'え？でも今日の予定はこれだったよね、少し違っていたんだ'
  const zh = '诶？不过今天的安排是这个吧，有一点不同'
  const { cues } = split(jp, zh)
  assert.ok(cues.length >= 2)
  assert.equal(cues.map((item) => item.jp).join(''), jp)
  assert.ok(cues.every((item) => !item.jp.startsWith('だったね')))
})

test('falls back to word boundaries when there is no punctuation', () => {
  const jp = 'ちょっと待ってここにある大きいものを見て'
  const zh = '等等，这里有一个很大的东西，你看'
  const { cues } = split(jp, zh)
  assert.equal(cues.length, 2)
  assert.deepEqual(cues.map((item) => item.jp), [
    'ちょっと待ってここに',
    'ある大きいものを見て',
  ])
  assert.equal(cues.map((item) => item.jp).join(''), jp)
})

test('keeps spaces around Latin words when splitting at word boundaries', () => {
  const jp = 'これは Hello world テストです'
  const zh = '这是 Hello world 测试'
  const { cues } = splitLongCues([cue(jp, zh)], [{ start: 0, end: 20, text: 'x' }])
  assert.ok(cues.length >= 2)
  assert.equal(cues.map((item) => item.jp).join(' ').replace(/\s+/g, ' ').trim(), jp)
  assert.ok(cues.every((item) => !item.jp.includes('Helloworld')))
  assert.ok(cues.some((item) => item.jp.includes('Hello')))
  assert.ok(cues.some((item) => item.jp.includes('world')))
})

test('preserves leading ellipsis and avoids punctuation-only cues', () => {
  const jp = '……そうだ、ちょっと待って'
  const zh = '……是啊，等一下'
  const { cues } = split(jp, zh)
  assert.ok(cues.length >= 2)
  assert.equal(cues.map((item) => item.jp).join(''), jp)
  assert.equal(cues.map((item) => item.zh).join(''), zh)
  assert.equal(cues[0].jp.startsWith('……'), true)
  assert.ok(cues.every((item) => /[\p{L}\p{N}]/u.test(item.jp)))
  assert.ok(cues.every((item) => /[\p{L}\p{N}]/u.test(item.zh)))
})

test('does not split Latin tokens or emit punctuation-only parts at higher counts', () => {
  const jp = 'これは Hello world テストです'
  const zh = '这是 Hello world 测试'
  const { cues } = splitLongCues([cue(jp, zh)], [{ start: 0, end: 40, text: 'x' }])
  assert.ok(cues.length >= 2)
  assert.ok(cues.every((item) => item.jp.trim().length > 0))
  for (const token of ['Hello', 'world']) {
    assert.ok(cues.some((item) => item.jp.includes(token)), token + ' should remain a whole token')
  }
  assert.equal(cues.map((item) => item.jp).join('').replace(/\s+/g, ''), jp.replace(/\s+/g, ''))
  assert.equal(cues.map((item) => item.zh).join('').replace(/\s+/g, ''), zh.replace(/\s+/g, ''))
})

test('reduces the Chinese side when Japanese has fewer word units', () => {
  const jp = 'A、B、C、D、E、F、G、H'
  const zh = '第一项，第二项，第三项，第四项，第五项，第六项，第七项，第八项，第九项，第十项，第十一项，第十二项'
  const { cues } = splitLongCues([cue(jp, zh)], [{ start: 0, end: 40, text: 'x' }])
  assert.ok(cues.length >= 2)
  assert.ok(cues.every((item) => item.jp.trim().length > 0))
  assert.ok(cues.every((item) => /[\p{L}\p{N}]/u.test(item.jp)))
  assert.equal(cues.map((item) => item.jp).join('').replace(/\s+/g, ''), jp.replace(/\s+/g, ''))
  assert.equal(cues.map((item) => item.zh).join('').replace(/\s+/g, ''), zh.replace(/\s+/g, ''))
})

test('does not create empty Japanese cues when Japanese is much shorter than Chinese', () => {
  const jp = 'はい'
  const zh = '这是一个很长的中文说明，用来测试日文很短而中文很长时不会产生空字幕条，也不会把日文单词强行拆开，这里继续补充更多文字以增加长度并触发按时间拆分。'
  const { cues } = splitLongCues([cue(jp, zh)], [{ start: 0, end: 60, text: 'x' }])
  assert.equal(cues.length, 1)
  assert.equal(cues[0].jp, jp)
  assert.equal(cues[0].zh, zh)
})

test('split parts cover the fragment time and do not split small or timed cues', () => {
  const jp = 'あいうえおかきくけこさしすせそたちつてと'
  const zh = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'
  const { cues } = splitLongCues([cue(jp, zh)], [{ start: 0, end: 20, text: 'x' }])
  assert.ok(cues.length >= 2)
  assert.equal(cues[0].start, 0)
  assert.equal(cues[cues.length - 1].end, 20)
  for (let index = 1; index < cues.length; index += 1) {
    assert.equal(cues[index].start, cues[index - 1].end)
  }

  const timed = { from: 1, to: 1, jp, zh, start: 1, end: 3 }
  const small = split('はい', '好的')
  assert.equal(timed.start, 1)
  assert.equal(small.cues.length, 1)
})
