import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { parseLines, salvageLines } from '../src/review.js'

describe('salvageLines', () => {
  it('keeps rows wrapped in prose', () => {
    const raw = [
      'Here are the translated lines:',
      '',
      '1-2|こんばんは|晚上好',
      '3|ありがとう|谢谢',
      '',
      'Let me know if you need anything else.',
    ].join('\n')
    assert.equal(salvageLines(raw), '1-2|こんばんは|晚上好\n3|ありがとう|谢谢')
  })

  it('normalises spaces and list markers', () => {
    const raw = ['- 4 | おはよう | 早上好', '5) 6|またね|再见'].join('\n')
    assert.equal(salvageLines(raw), '4|おはよう|早上好\n6|またね|再见')
  })

  it('returns an empty string when the model answered in prose', () => {
    assert.equal(salvageLines('I cannot translate this passage.'), '')
  })

  it('feeds parseLines with rows it can validate', () => {
    const salvaged = salvageLines('好的：\n7|テスト|测试')
    const parsed = parseLines(salvaged)
    assert.equal(parsed.errors.length, 0)
    assert.deepEqual(parsed.rows.map((row) => [row.from, row.jp, row.zh]), [[7, 'テスト', '测试']])
  })
})
