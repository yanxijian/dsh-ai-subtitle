import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { applyResplit, parseResplit, resplitAll, validSplit } from '../src/resplit.js'

const fragments = [{ start: 0, end: 12 }, { start: 12, end: 20 }, { start: 20, end: 30 }]

const cue = { from: 1, to: 1, jp: 'こんにちは、元気ですか。今日はいい天気ですね', zh: '你好，最近好吗？今天天气不错呢' }

describe('parseResplit', () => {
  it('reads numbered rows and ignores prose', () => {
    const rows = parseResplit('好的，拆分如下：\n1|こんにちは、元気ですか。|你好，最近好吗？\n2|今日はいい天気ですね|今天天气不错呢')
    assert.deepEqual(rows, [
      { jp: 'こんにちは、元気ですか。', zh: '你好，最近好吗？' },
      { jp: '今日はいい天気ですね', zh: '今天天气不错呢' },
    ])
  })

  it('rejects an empty answer', () => {
    assert.deepEqual(parseResplit('I cannot help with that.'), [])
  })
})

describe('validSplit', () => {
  it('accepts a split that keeps the text', () => {
    const rows = [
      { jp: 'こんにちは、元気ですか。', zh: '你好，最近好吗？' },
      { jp: '今日はいい天気ですね', zh: '今天天气不错呢' },
    ]
    assert.equal(validSplit(rows, cue), true)
  })

  it('rejects a split that drops half the text', () => {
    const rows = [{ jp: 'こんにちは', zh: '你好' }, { jp: '元気ですか', zh: '好吗' }]
    assert.equal(validSplit(rows, cue), false)
  })
})

describe('applyResplit', () => {
  it('spreads the original span by japanese length', () => {
    const rows = [
      { jp: 'あ'.repeat(10), zh: '第一段' },
      { jp: 'あ'.repeat(20), zh: '第二段' },
    ]
    const result = applyResplit([cue], 0, rows, () => ({ start: 0, end: 30 }))
    assert.equal(result.length, 2)
    assert.equal(result[0].start, 0)
    assert.equal(result[1].end, 30)
    assert.equal(result[0].end, result[1].start)
    assert.equal(result[0].from, 1)
    assert.equal(result[1].to, 1)
  })
})

describe('resplitAll', () => {
  const ctxWith = (reply) => ({
    llm: {
      resolveModelInfo: async () => {
        throw new Error('no metadata')
      },
      stream: () => (async function* () {
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    },
  })

  it('splits only the long cue and keeps the short one', async () => {
    const short = { from: 2, to: 2, jp: 'はい', zh: '好' }
    const reply = '1|こんにちは、元気ですか。|你好，最近好吗？\n2|今日はいい天気ですね|今天天气不错呢'
    const result = await resplitAll(ctxWith(reply), [cue, short], fragments, {})
    assert.equal(result.cues.length, 3)
    assert.equal(result.split, 1)
    assert.equal(result.cues[2].zh, '好')
  })
})
