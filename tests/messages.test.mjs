import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { transcribeMessage } from '../src/messages.js'

describe('transcribeMessage', () => {
  it('translates the worker progress lines', () => {
    assert.equal(transcribeMessage('region 46/349'), '已识别 46/349 段')
    assert.equal(transcribeMessage('349 speech regions'), '共 349 段语音')
    assert.equal(transcribeMessage('fragments=349'), '共 349 条')
    assert.equal(transcribeMessage('loading kotoba-tech/kotoba-whisper-v2.0'), '加载模型 kotoba-tech/kotoba-whisper-v2.0')
  })

  it('translates the runtime stage lines', () => {
    assert.equal(transcribeMessage('reading duration'), '读取时长')
    assert.equal(transcribeMessage('extracting 16 kHz mono wav'), '提取音频')
    assert.equal(transcribeMessage('reading fragments'), '整理识别结果')
    assert.equal(transcribeMessage('done'), '完成')
  })

  it('leaves unknown or empty messages alone', () => {
    assert.equal(transcribeMessage(''), '')
    assert.equal(transcribeMessage('something new'), 'something new')
  })
})
