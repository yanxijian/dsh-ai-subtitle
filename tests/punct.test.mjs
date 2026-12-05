import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { endsWithQuestion, isQuestionJp, normalizeTerminal } from '../src/punct.js'

describe('endsWithQuestion', () => {
  it('recognizes both widths', () => {
    assert.equal(endsWithQuestion('等了吗？'), true)
    assert.equal(endsWithQuestion('等了吗?'), true)
    assert.equal(endsWithQuestion('等了呢'), false)
  })
})

describe('normalizeTerminal', () => {
  it('adds a question mark when the Japanese side asks', () => {
    assert.equal(normalizeTerminal('你喜欢什么类型的', '好きなタイプは何で?'), '你喜欢什么类型的？')
    assert.equal(normalizeTerminal('你很少主动去攻男人吗', 'あんまりないですか'), '你很少主动去攻男人吗？')
  })

  it('keeps the line as it is otherwise', () => {
    assert.equal(normalizeTerminal('这样', 'そう'), '这样')
    assert.equal(normalizeTerminal('原来如此', 'なるほど'), '原来如此')
  })

  it('does not add a closing period', () => {
    assert.equal(normalizeTerminal('抱歉', 'ごめん'), '抱歉')
  })

  it('normalizes a half-width mark', () => {
    assert.equal(normalizeTerminal('等了吗?', 'まってた'), '等了吗？')
  })

  it('turns a period into a question mark when the line asks', () => {
    assert.equal(normalizeTerminal('等了吗。', 'まってた?'), '等了吗？')
  })

  it('leaves exclamations and empty lines alone', () => {
    assert.equal(normalizeTerminal('太好了！', 'よかった'), '太好了！')
    assert.equal(normalizeTerminal('', 'まってた'), '')
    assert.equal(normalizeTerminal('   ', 'まってた'), '')
  })
})

describe('isQuestionJp', () => {
  it('recognizes Japanese question endings', () => {
    assert.equal(isQuestionJp('何ですか'), true)
    assert.equal(isQuestionJp('行くの'), true)
    assert.equal(isQuestionJp('そうですね'), false)
  })
})
