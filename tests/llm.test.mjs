import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildPrompt, completeText, resolveRoute } from '../src/llm.js'
import { clearFeedback, feedbackForBatch, loadFeedback, saveFeedback } from '../src/feedback.js'

const dirs = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-llm-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('resolveRoute', () => {
  const makeCtx = (providers) => ({
    llm: {
      listProviders: () => providers.map((item) => ({ id: item.id, name: item.name })),
      listModels: async (id) => providers.find((item) => item.id === id).models.map((model) => ({ id: model, name: model })),
      stream: async function* () {},
    },
  })

  it('prefers the account-backed provider when no route is saved', async () => {
    const ctx = makeCtx([
      { id: 'deepseek-official', name: 'DeepSeek', models: ['deepseek-flash'] },
      { id: 'deepseek-account', name: 'DeepSeek Account', models: ['deepseek-flash'] },
    ])
    const route = await resolveRoute(ctx)
    assert.deepEqual(route, { provider: 'deepseek-account', model: 'deepseek-flash' })
  })

  it('honours an explicit provider and model', async () => {
    const ctx = makeCtx([{ id: 'a', name: 'A', models: ['m1', 'm2'] }])
    assert.deepEqual(await resolveRoute(ctx, { provider: 'a', model: 'm2' }), { provider: 'a', model: 'm2' })
  })

  it('falls back to the first provider when none looks like an account', async () => {
    const ctx = makeCtx([{ id: 'zai', name: 'zai', models: ['glm'] }])
    assert.deepEqual(await resolveRoute(ctx), { provider: 'zai', model: 'glm' })
  })

  it('rejects an unknown provider', async () => {
    const ctx = makeCtx([{ id: 'a', name: 'A', models: ['m'] }])
    await assert.rejects(() => resolveRoute(ctx, { provider: 'nope' }), /未知的模型提供方/)
  })
})

describe('completeText', () => {
  it('collects text deltas and ignores other chunks', async () => {
    const ctx = {
      llm: {
        stream: async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '你好' }
          yield { type: 'text-delta', index: 0, text: '，世界' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    }
    assert.equal(await completeText(ctx, { provider: 'a', model: 'm' }, { prompt: 'hi' }), '你好，世界')
  })

  it('raises on an error finish', async () => {
    const ctx = {
      llm: {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'auth failed', code: 'AUTH' } } }
        },
      },
    }
    await assert.rejects(() => completeText(ctx, { provider: 'a', model: 'm' }, { prompt: 'hi' }), /auth failed/)
  })
})

describe('buildPrompt', () => {
  const fragments = [
    { start: 0, end: 2, text: '本多真梨子です' },
    { start: 2, end: 4, text: 'よろしく' },
  ]
  const batch = { id: '1-2', from: 1, to: 2, fragments: 2, chars: 14 }
  const glossary = { terms: [{ jp: '本多真梨子', zh: '本多真梨子' }], corrections: [] }

  it('includes glossary terms that appear in the batch', () => {
    const prompt = buildPrompt('/tmp/x', batch, fragments, [], glossary, [])
    assert.match(prompt, /本多真梨子 → 本多真梨子/)
    assert.match(prompt, /1\|本多真梨子です/)
    assert.match(prompt, /2\|よろしく/)
  })

  it('includes feedback notes', () => {
    const prompt = buildPrompt('/tmp/x', batch, fragments, [], glossary, ['第 2 条：改成「请多指教」'])
    assert.match(prompt, /用户意见/)
    assert.match(prompt, /第 2 条：改成「请多指教」/)
  })

  it('includes the project hints when present', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'hints.json'), JSON.stringify({ tags: ['声优节目'], note: '称呼口语化' }), 'utf8')
    const prompt = buildPrompt(dir, batch, fragments, [], glossary, [])
    assert.match(prompt, /标签：声优节目/)
    assert.match(prompt, /说明：称呼口语化/)
  })

  it('adds the proofreading rules in proofread mode', () => {
    const prompt = buildPrompt('/tmp/x', batch, fragments, [], glossary, [], undefined, 'proofread')
    assert.match(prompt, /校正日文的识别错误/)
    const plain = buildPrompt('/tmp/x', batch, fragments, [], glossary, [])
    assert.doesNotMatch(plain, /校正日文的识别错误/)
  })

  it('says so when no term matches', () => {
    const prompt = buildPrompt('/tmp/x', batch, fragments, [], { terms: [{ jp: '別名', zh: '别名' }], corrections: [] }, [])
    assert.match(prompt, /本批没有命中术语/)
  })
})

describe('feedback store', () => {
  it('adds, replaces, lists and clears notes', () => {
    const dir = tempDir()
    saveFeedback(dir, { batch: '1-5', range: '1-1', note: '称呼错了' })
    saveFeedback(dir, { batch: '1-5', range: '1-1', note: '称呼改成老板' })
    saveFeedback(dir, { batch: '1-5', note: '整批口语化' })
    const { items } = loadFeedback(dir)
    assert.equal(items.length, 2)
    assert.equal(items.find((item) => item.range === '1-1').note, '称呼改成老板')
    assert.deepEqual(feedbackForBatch(dir, '1-5'), ['第 1-1 条：称呼改成老板', '整批：整批口语化'])
    assert.equal(clearFeedback(dir, { batch: '1-5' }), 2)
    assert.equal(loadFeedback(dir).items.length, 0)
  })
})
