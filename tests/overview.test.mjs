import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ensureOverview, summarizeProject, translateBatch, translateRemaining } from '../src/llm.js'
import { loadOverview, overviewState, parseOverviewReply, splitTranscript } from '../src/overview.js'
import { fakeModel, fragmentsFor, projectFixture } from './helpers.mjs'

const overviewJson = JSON.stringify({
  title: '测试节目 第2回',
  summary: '主持人与嘉宾回顾节目录制，聊到作品与生活，最后宣传杂志。',
  people: [
    { name: '本多真梨子', aliases: ['マリちゃん'], role: '主持人', note: '节目主持' },
    { name: '洲崎綾', aliases: ['あやっぺ'], role: '嘉宾', note: '首次嘉宾' },
  ],
  works: [{ name: 'たまこまーけっと', zh: '玉子市场', note: '两人都喜欢的作品' }],
  terms: [{ jp: '手づくる', zh: '手造', note: '节目名' }],
  topics: ['开场', '嘉宾往来', '收尾宣传'],
  style: '轻松的同行闲聊，有互相打趣。',
  tricky: [{ heard: 'アヨペン', likely: 'あやっぺ', why: '同一昵称的误听' }],
})

describe('whole-program overview before proofreading', () => {
  it('summarizes the whole transcript and stores JSON plus Markdown', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(4),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '一' },
        { from: 2, to: 2, jp: '発話2', zh: '二' },
        { from: 3, to: 3, jp: '発話3', zh: '三' },
        { from: 4, to: 4, jp: '発話4', zh: '四' },
      ],
    })
    try {
      const model = fakeModel('```json\n' + overviewJson + '\n```')
      const result = await summarizeProject(model.ctx, fixture.dir)
      assert.equal(model.calls.length, 1)
      assert.match(model.calls[0].system, /资深主编/)
      assert.equal(result.overview.title, '测试节目 第2回')
      assert.equal(result.overview.people[1].aliases[0], 'あやっぺ')
      assert.equal(result.overview.terms[0].jp, '手づくる')
      assert.equal(result.overview.source.kind, 'cues')
      assert.equal(result.overview.source.fragments, 4)
      assert.equal(result.route.provider, 'synthetic-account')
      const saved = loadOverview(fixture.dir)
      assert.equal(saved.summary, result.overview.summary)
      assert.equal(saved.route.model, 'synthetic-model')
      assert.match(readFileSync(join(fixture.dir, 'overview.md'), 'utf8'), /AI 全片摘要/)
      assert.equal(overviewState(fixture.dir).fresh, true)
    } finally {
      fixture.cleanup()
    }
  })

  it('repairs a malformed JSON reply once and records the source ASR', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const model = fakeModel((_request, call) => (call === 1 ? '我会先读一下，再写摘要。' : overviewJson))
      const result = await summarizeProject(model.ctx, fixture.dir)
      assert.equal(model.calls.length, 2)
      assert.match(model.calls[1].messages[0].content[0].text, /上一次回复无法解析/)
      assert.equal(result.overview.summary, JSON.parse(overviewJson).summary)
      assert.equal(result.overview.source.kind, 'asr')
    } finally {
      fixture.cleanup()
    }
  })

  it('maps a very long transcript into chunks and synthesizes their notes', async () => {
    const fragments = Array.from({ length: 130 }, (_, index) => ({
      start: index,
      end: index + 1,
      text: 'あ'.repeat(120),
    }))
    const fixture = projectFixture({ fragments })
    try {
      assert.equal(splitTranscript(fragments.map((fragment, index) => ({ from: index + 1, to: index + 1, text: fragment.text }))).length, 2)
      const model = fakeModel((request) => {
        if (request.system.includes('分段阅读')) return '本段笔记：主持人谈到作品。'
        return overviewJson
      })
      const result = await summarizeProject(model.ctx, fixture.dir)
      assert.equal(model.calls.length, 3)
      assert.equal(result.overview.source.chunks, 2)
      assert.match(model.calls[2].messages[0].content[0].text, /第 1 段.*第 2 段/s)
    } finally {
      fixture.cleanup()
    }
  })

  it('reuses an existing overview unless a refresh is requested', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const model = fakeModel(overviewJson)
      const first = await ensureOverview(model.ctx, fixture.dir)
      assert.equal(first.generated, true)
      assert.equal(model.calls.length, 1)
      const cached = await ensureOverview(model.ctx, fixture.dir)
      assert.equal(cached.generated, false)
      assert.equal(model.calls.length, 1)
      const refreshed = await ensureOverview(model.ctx, fixture.dir, { refresh: true })
      assert.equal(refreshed.generated, true)
      assert.equal(model.calls.length, 2)
    } finally {
      fixture.cleanup()
    }
  })

  it('reads the whole program first and includes the overview in the proofreading prompt', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(3) })
    try {
      const model = fakeModel((request) => {
        if (request.system.includes('资深主编')) return overviewJson
        return '1|発話1|一\n2|発話2|二\n3|発話3|三'
      })
      const result = await translateBatch(model.ctx, fixture.dir, { mode: 'proofread' })
      assert.equal(model.calls.length, 2, 'one overview call, then one proofreading batch')
      assert.match(model.calls[0].system, /资深主编/)
      const translationPrompt = model.calls[1].messages[0].content[0].text
      assert.match(translationPrompt, /全片通读摘要/)
      assert.match(translationPrompt, /主持人与嘉宾回顾节目录制/)
      assert.match(translationPrompt, /洲崎綾/)
      assert.match(translationPrompt, /校对前已通读全片/)
      assert.doesNotMatch(translationPrompt, /アヨペン|可能的听写疑点|疑似听写/, 'tricky guesses must not reach proofreading')
      assert.equal(result.jpChanged, 0)
      const cues = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.deepEqual(cues.map((cue) => cue.zh), ['一', '二', '三'])
    } finally {
      fixture.cleanup()
    }
  })

  it('creates one overview before a multi-batch proofreading job and shares it with every batch', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(61) })
    try {
      const model = fakeModel((request) => {
        if (request.system.includes('资深主编')) return overviewJson
        const prompt = request.messages[0].content[0].text
        return prompt
          .split('待翻译：\n')[1]
          .split('\n')
          .filter((line) => /^\d/.test(line))
          .map((line) => {
            const [range, jp] = line.split('|')
            return `${range}|${jp}|译${range}`
          })
          .join('\n')
      })
      const result = await translateRemaining(model.ctx, fixture.dir, { concurrency: 2, mode: 'proofread' })
      assert.equal(result.batches.length, 2)
      assert.equal(model.calls.length, 3, 'one whole-program overview plus two batches')
      assert.match(model.calls[0].system, /资深主编/)
      for (const call of model.calls.slice(1)) {
        assert.match(call.messages[0].content[0].text, /全片通读摘要/)
        assert.match(call.messages[0].content[0].text, /主持人与嘉宾回顾节目录制/)
      }
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.equal(saved.length, 61)
    } finally {
      fixture.cleanup()
    }
  })

  it('does not create an overview for ordinary translation without proofreading', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const model = fakeModel('1|発話1|一\n2|発話2|二')
      await translateBatch(model.ctx, fixture.dir)
      assert.equal(model.calls.length, 1)
      assert.equal(existsSync(join(fixture.dir, 'overview.json')), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('can disable the overview for a controlled proofreading comparison', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const model = fakeModel('1|発話1|一\n2|発話2|二')
      await translateBatch(model.ctx, fixture.dir, { mode: 'proofread', overview: false })
      assert.equal(model.calls.length, 1)
      assert.doesNotMatch(model.calls[0].messages[0].content[0].text, /全片通读摘要/)
      assert.equal(existsSync(join(fixture.dir, 'overview.json')), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('parses aliases and rejects a reply without a summary', () => {
    const parsed = parseOverviewReply(overviewJson)
    assert.deepEqual(parsed.people.map((person) => person.name), ['本多真梨子', '洲崎綾'])
    assert.throws(() => parseOverviewReply('{"title":"只有标题"}'), /缺少 summary/)
  })
})
