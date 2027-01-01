import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeTerminal } from '../src/punct.js'

describe('subtitle punctuation normalization', () => {
  it('removes a model-added question mark from statements and fillers', () => {
    assert.equal(normalizeTerminal('我还以为这么快就能开始呢？', 'そんなすぐ入っていいんだと思って'), '我还以为这么快就能开始呢')
    assert.equal(normalizeTerminal('那么？', 'ということで'), '那么')
    assert.equal(normalizeTerminal('上面写着“新人第十几年”呢？', '新人十数年目って書かれてるんだけど'), '上面写着“新人第十几年”呢')
    assert.equal(normalizeTerminal('TwitCasting什么的我都偷偷听了？', 'ツイキャスとか勝手聞いてたもん'), 'TwitCasting什么的我都偷偷听了')
    assert.equal(normalizeTerminal('真是介绍给谁都不会丢脸的那种人？', '本当に誰に紹介しても恥ずかしくない人って感じ'), '真是介绍给谁都不会丢脸的那种人')
    assert.equal(normalizeTerminal('你哪有什么毒？', 'あなたに毒なんてない'), '你哪有什么毒')
  })

  it('keeps real questions, including Chinese Wh-questions and Japanese tag questions', () => {
    assert.equal(normalizeTerminal('为什么？', 'なんで'), '为什么？')
    assert.equal(normalizeTerminal('你在做什么呢？', '何してるの'), '你在做什么呢？')
    assert.equal(normalizeTerminal('那你呢？', 'あなたは'), '那你呢？')
    assert.equal(normalizeTerminal('真的吗', '本当?'), '真的吗？')
    assert.equal(normalizeTerminal('对吧', 'そうでしょ'), '对吧？')
    assert.equal(normalizeTerminal('哪里不对', 'うんどっちにするみたいな'), '哪里不对？')
    assert.equal(normalizeTerminal('是这样吗', 'そうかな'), '是这样吗？')
    assert.equal(normalizeTerminal('大家就会觉得“这家伙怎么回事”嘛？', 'こいつってなるじゃん'), '大家就会觉得“这家伙怎么回事”嘛')
    assert.equal(
      normalizeTerminal('粉丝的名字叫“测试术语”对吧？', 'テストで合ってるよね？ファンたちの名前'),
      '粉丝的名字叫“测试术语”对吧？',
    )
  })

  it('keeps full-width exclamation marks and strips a trailing full stop', () => {
    assert.equal(normalizeTerminal('好开心!', '嬉しい!'), '好开心！')
    assert.equal(normalizeTerminal('一定要来哦。', 'ぜひ来てください。'), '一定要来哦')
  })
})
