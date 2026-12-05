import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { completeText, isContentRefusal, isTransientError } from '../src/llm.js'

const finish = (reason) => ({ type: 'finish', reason })
const text = (value) => ({ type: 'text-delta', index: 0, text: value })

describe('error classification', () => {
  it('treats rate limits, timeouts and transport breaks as transient', () => {
    assert.equal(isTransientError({ code: 'RATE_LIMIT', message: 'slow down' }), true)
    assert.equal(isTransientError(new Error('429 Too Many Requests')), true)
    assert.equal(isTransientError(new Error('模型调用超时')), true)
    assert.equal(isTransientError(new Error('read ECONNRESET')), true)
    assert.equal(isTransientError(new Error('502 Bad Gateway')), true)
  })

  it('does not treat auth, invalid requests or refusals as transient', () => {
    assert.equal(isTransientError({ code: 'AUTH', message: 'bad key' }), false)
    assert.equal(isTransientError(new Error('模型返回错误：Provider finish_reason: sensitive')), false)
    assert.equal(isTransientError(new Error('invalid request 400')), false)
  })

  it('recognises a content refusal', () => {
    assert.equal(isContentRefusal({ code: 'SENSITIVE', message: 'refused' }), true)
    assert.equal(isContentRefusal(new Error('模型返回错误：Provider finish_reason: sensitive')), true)
    assert.equal(isContentRefusal(new Error('content policy violation')), true)
    assert.equal(isContentRefusal(new Error('rate limited')), false)
  })
})

describe('completeText retry policy', () => {
  const ctxWith = (streams) => {
    let index = 0
    return {
      calls: () => index,
      llm: {
        resolveModelInfo: async () => {
          throw new Error('no metadata')
        },
        stream: () => {
          const stream = streams[Math.min(index, streams.length - 1)]
          index += 1
          return stream()
        },
      },
    }
  }

  it('retries a transient failure once and returns the second answer', async () => {
    const ctx = ctxWith([
      async function* () {
        throw new Error('429 Too Many Requests')
      },
      async function* () {
        yield text('好的')
        yield finish({ kind: 'stop' })
      },
    ])
    assert.equal(await completeText(ctx, { provider: 'p', model: 'm' }, { prompt: 'x' }), '好的')
    assert.equal(ctx.calls(), 2)
  })

  it('does not retry a content refusal', async () => {
    const ctx = ctxWith([
      async function* () {
        yield finish({ kind: 'error', failure: { message: 'Provider finish_reason: sensitive', code: 'SENSITIVE' } })
      },
    ])
    await assert.rejects(() => completeText(ctx, { provider: 'p', model: 'm' }, { prompt: 'x' }), /sensitive/)
    assert.equal(ctx.calls(), 1)
  })

  it('does not retry an invalid request', async () => {
    const ctx = ctxWith([
      async function* () {
        yield finish({ kind: 'error', failure: { message: 'invalid request 400', code: 'INVALID_REQUEST' } })
      },
    ])
    await assert.rejects(() => completeText(ctx, { provider: 'p', model: 'm' }, { prompt: 'x' }), /invalid request/)
    assert.equal(ctx.calls(), 1)
  })
})
