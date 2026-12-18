import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { resplitAll, validSplit } from '../src/resplit.js'
import { fakeModel } from './helpers.mjs'

const longCue = { from: 1, to: 1, jp: 'あ'.repeat(30), zh: '字'.repeat(30) }
const fragments = [{ start: 0, end: 12, text: longCue.jp }]

const splitReply = `1|${'あ'.repeat(15)}|${'字'.repeat(15)}\n2|${'あ'.repeat(15)}|${'字'.repeat(15)}`

describe('validSplit', () => {
  it('accepts pieces that reconstruct the original cue', () => {
    const rows = [
      { jp: 'あ'.repeat(15), zh: '字'.repeat(15) },
      { jp: 'あ'.repeat(15), zh: '字'.repeat(15) },
    ]
    assert.equal(validSplit(rows, longCue), true)
  })

  it('rejects a same-length paraphrase or content replacement', () => {
    const rows = [
      { jp: 'い'.repeat(15), zh: '文'.repeat(15) },
      { jp: 'い'.repeat(15), zh: '文'.repeat(15) },
    ]
    assert.equal(validSplit(rows, longCue), false)
  })

  it('rejects a small truncation that the old length bands accepted', () => {
    const rows = [
      { jp: 'あ'.repeat(15), zh: '字'.repeat(15) },
      { jp: 'あ'.repeat(13), zh: '字'.repeat(13) },
    ]
    assert.equal(validSplit(rows, longCue), false)
  })
})

describe('resplitAll', () => {
  it('uses the resolved route and writes exact pieces', async () => {
    const model = fakeModel(splitReply)
    const result = await resplitAll(model.ctx, [longCue], fragments, {
      route: { provider: 'synthetic-account', model: 'synthetic-model' },
    })
    assert.equal(result.split, 1)
    assert.equal(result.failed, 0)
    assert.equal(result.cues.length, 2)
    assert.equal(result.cues[0].start, 0)
    assert.equal(result.cues[1].end, 12)
    assert.equal(model.calls[0].provider, 'synthetic-account')
    assert.equal(model.calls[0].model, 'synthetic-model')
  })

  it('fails the call instead of reporting a successful empty split', async () => {
    let calls = 0
    const ctx = {
      llm: {
        resolveModelInfo: async () => ({}),
        stream() {
          calls += 1
          return (async function* () {
            throw new Error('synthetic auth failure')
          })()
        },
      },
    }
    await assert.rejects(
      () => resplitAll(ctx, [longCue], fragments, { route: { provider: 'p', model: 'm' } }),
      /智能拆分没有成功.*synthetic auth failure/,
    )
    assert.equal(calls, 1)
  })

  it('returns a partial failure count and reason for the UI', async () => {
    const second = { from: 2, to: 2, jp: 'い'.repeat(30), zh: '字'.repeat(30) }
    const bothFragments = [...fragments, { start: 12, end: 24, text: second.jp }]
    const invalidReply = `1|${'い'.repeat(15)}|${'文'.repeat(15)}\n2|${'い'.repeat(15)}|${'文'.repeat(15)}`
    const model = fakeModel((_request, call) => (call === 1 ? splitReply : invalidReply))
    const result = await resplitAll(model.ctx, [longCue, second], bothFragments, {
      route: { provider: 'synthetic-account', model: 'synthetic-model' },
    })
    assert.equal(result.split, 1)
    assert.equal(result.failed, 1)
    assert.match(result.lastError, /没有保持原文/)
    assert.equal(result.cues.length, 3)
    assert.equal(result.cues[2], second)
  })

  it('does not make a model call after cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    const model = fakeModel(splitReply)
    await assert.rejects(
      () => resplitAll(model.ctx, [longCue], fragments, {
        route: { provider: 'synthetic-account', model: 'synthetic-model' },
        signal: controller.signal,
      }),
      /已取消/,
    )
    assert.equal(model.calls.length, 0)
  })
})
