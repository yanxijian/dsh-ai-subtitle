import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { applyBatch, validateBatch } from '../src/review.js'
import { translateBatch, translateRemaining } from '../src/llm.js'
import { fakeModel, fragmentsFor, projectFixture } from './helpers.mjs'

describe('automatic translation keeps the cue plan', () => {
  it('rejects a reply that merges two existing cues', () => {
    const expected = [{ from: 1, to: 1 }, { from: 2, to: 2 }, { from: 3, to: 3 }]
    const rows = [{ from: 1, to: 2, line: 1 }, { from: 3, to: 3, line: 2 }]
    const errors = validateBatch(rows, { id: '1-3', from: 1, to: 3 }, expected)
    assert.ok(errors.some((line) => line.includes('原有 3 条')))
    assert.ok(errors.some((line) => line.includes('应为 1-1')))
  })

  it('still accepts arbitrary contiguous rows for the explicit manual path', () => {
    const rows = [{ from: 1, to: 2, line: 1 }, { from: 3, to: 3, line: 2 }]
    assert.deepEqual(validateBatch(rows, { id: '1-3', from: 1, to: 3 }), [])
  })

  it('does not let a model merge cues through translateBatch', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(3),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '' },
        { from: 2, to: 2, jp: '発話2', zh: '' },
        { from: 3, to: 3, jp: '発話3', zh: '' },
      ],
    })
    try {
      const original = readFileSync(join(fixture.dir, 'cues.json'), 'utf8')
      const model = fakeModel('1-2|発話1発話2|甲乙\n3|発話3|丙')
      await assert.rejects(() => translateBatch(model.ctx, fixture.dir), /自动翻译只改文字|原有 3 条/)
      assert.equal(model.calls.length, 2, 'one normal request plus one validation retry')
      assert.equal(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'), original)
    } finally {
      fixture.cleanup()
    }
  })

  it('preserves manual timing and an existing skip flag', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(3),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '旧一', start: 0.1, end: 0.6 },
        { from: 2, to: 2, jp: '発話2', zh: '旧二' },
        { from: 3, to: 3, jp: '発話3', zh: '旧三', skip: true },
      ],
    })
    try {
      const model = fakeModel('1|発話1|甲\n2|発話2|乙\n3|<skip>')
      await translateBatch(model.ctx, fixture.dir, { batch: '1-3' })
      const cues = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.equal(cues[0].zh, '甲')
      assert.equal(cues[0].start, 0.1)
      assert.equal(cues[0].end, 0.6)
      assert.equal(cues[1].zh, '乙')
      assert.equal(cues[1].start, undefined, 'derived timing must stay derived')
      assert.equal(cues[2].skip, true)
    } finally {
      fixture.cleanup()
    }
  })

  it('does not silently resurrect an existing skip flag', () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '旧一' },
        { from: 2, to: 2, jp: '発話2', zh: '旧二', skip: true },
      ],
    })
    try {
      assert.throws(
        () => applyBatch(fixture.dir, {
          batch: '1-2',
          lines: '1|発話1|甲\n2|発話2|乙',
          preserveRanges: true,
        }),
        /必须保留 <skip>/,
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses to overwrite cues changed while the model was running', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '' },
        { from: 2, to: 2, jp: '発話2', zh: '' },
      ],
    })
    try {
      const cuesPath = join(fixture.dir, 'cues.json')
      const changed = JSON.stringify([
        { from: 1, to: 1, jp: '発話1', zh: '人工改过1' },
        { from: 2, to: 2, jp: '発話2', zh: '人工改过2' },
      ], null, 1) + '\n'
      const model = fakeModel(() => {
        writeFileSync(cuesPath, changed, 'utf8')
        return '1|発話1|甲\n2|発話2|乙'
      })
      await assert.rejects(
        () => translateBatch(model.ctx, fixture.dir),
        (error) => error.code === 'CUES_CHANGED',
      )
      assert.equal(model.calls.length, 1, 'a stale snapshot is not retried with fresh cues')
      assert.equal(readFileSync(cuesPath, 'utf8'), changed)
    } finally {
      fixture.cleanup()
    }
  })

  it('allows concurrent batches of the same job while keeping their snapshots valid', async () => {
    const fragments = Array.from({ length: 61 }, (_, index) => ({
      start: index,
      end: index + 1,
      text: '発話' + (index + 1),
    }))
    const fixture = projectFixture({ fragments })
    try {
      const model = fakeModel((request) => {
        const prompt = request.messages[0].content[0].text
        const block = prompt.split('待翻译：\n')[1] || ''
        return block
          .split('\n')
          .filter((line) => /^\d/.test(line))
          .map((line) => {
            const [range, jp] = line.split('|')
            return `${range}|${jp}|译${range}`
          })
          .join('\n')
      })
      const result = await translateRemaining(model.ctx, fixture.dir, { concurrency: 2 })
      assert.equal(result.batches.length, 2)
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.equal(saved.length, 61)
      assert.ok(saved.every((cue) => cue.zh.startsWith('译')))
    } finally {
      fixture.cleanup()
    }
  })
})
