import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { applyAuditReview, auditPath, buildAuditReviewPrompt, loadAuditReview, markAuditDecision, parseAuditReview, reviewAudit } from '../src/audit.js'
import { overviewTranscript } from '../src/overview.js'
import { fakeModel, fragmentsFor, projectFixture } from './helpers.mjs'

function auditFixture() {
  return {
    version: 1,
    generatedAt: '2026-12-19T08:00:00Z',
    model: 'synthetic-model',
    language: 'ja',
    device: 'cuda',
    suspects: [
      {
        id: 's1',
        kind: 'low_text_density',
        scope: 'fragment',
        from: 1,
        to: 1,
        start: 0,
        end: 1,
        chars: 2,
        rate: 2,
        current: '発話1',
        reason: '语音区间较长但字幕字数很少，可能漏句或误听',
        context: {
          before: [],
          after: [{ start: 1, end: 2, text: '発話2' }],
        },
        candidates: ['だいこんだわ', '大騒動だわ'],
        hypotheses: [{ label: 'tight', start: 0, end: 1, text: 'だいこんだわ' }],
      },
    ],
  }
}

function writeOverview(dir) {
  const transcript = overviewTranscript(dir)
  writeFileSync(join(dir, 'overview.json'), JSON.stringify({
    version: 1,
    title: '测试节目',
    summary: '主持人一边找稿子一边聊天，现场笑声不断。',
    people: [{ name: '星野花子', role: '主持人' }],
    works: [],
    terms: [],
    topics: [],
    style: '轻松闲聊',
    tricky: [],
    source: { kind: transcript.source, chars: transcript.chars, hash: transcript.hash },
  }), 'utf8')
}

describe('recognition audit review and apply', () => {
  it('sends candidates, context and the overview to the review model', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      writeFileSync(auditPath(fixture.dir), JSON.stringify(auditFixture()), 'utf8')
      writeOverview(fixture.dir)
      const model = fakeModel(JSON.stringify({
        items: [{ id: 's1', action: 'replace', jp: '大騒動だわ', zh: '真是一片大騒動啊', confidence: 'high', reason: '语境是寻找稿子' }],
      }))
      const result = await reviewAudit(model.ctx, fixture.dir)
      assert.equal(model.calls.length, 1)
      const prompt = model.calls[0].messages[0].content[0].text
      assert.match(prompt, /全片摘要/)
      assert.match(prompt, /だいこんだわ/)
      assert.match(prompt, /大騒動だわ/)
      assert.match(prompt, /前文|后文/)
      assert.match(prompt, /当前字幕：発話1/)
      const saved = loadAuditReview(fixture.dir)
      assert.equal(saved.items[0].action, 'replace')
      assert.equal(saved.items[0].confidence, 'high')
      assert.equal(result.review.items[0].jp, '大騒動だわ')
    } finally {
      fixture.cleanup()
    }
  })

  it('fills missing ids with uncertain and normalizes verdict aliases', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      writeFileSync(auditPath(fixture.dir), JSON.stringify(auditFixture()), 'utf8')
      writeOverview(fixture.dir)
      const model = fakeModel(JSON.stringify({ items: [] }))
      const result = await reviewAudit(model.ctx, fixture.dir)
      assert.equal(result.review.items.length, 1)
      assert.equal(result.review.items[0].action, 'uncertain')
      assert.equal(result.review.items[0].confidence, 'low')
      const parsed = parseAuditReview('```json\n{"items":[{"id":"s1","verdict":"missing","confidence":"medium"}]}\n```')
      assert.equal(parsed[0].action, 'insert')
    } finally {
      fixture.cleanup()
    }
  })

  it('applies only high-confidence replace/insert items to raw asr.json', () => {
    const fixture = projectFixture({ fragments: fragmentsFor(3) })
    try {
      const audit = auditFixture()
      audit.suspects[0].start = 0
      audit.suspects[0].end = 2
      audit.suspects[0].from = 1
      audit.suspects[0].to = 2
      audit.suspects[0].current = '発話1発話2'
      writeFileSync(auditPath(fixture.dir), JSON.stringify(audit), 'utf8')
      const result = applyAuditReview(fixture.dir, {
        items: [
          { id: 's1', action: 'replace', jp: '修正后的发言', zh: '修正后的译文', confidence: 'high', reason: '' },
          { id: 's1', action: 'replace', jp: '不该应用的猜测', zh: '', confidence: 'medium', reason: '' },
        ],
      })
      assert.equal(result.total, 1)
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'asr.json'), 'utf8'))
      assert.deepEqual(saved.fragments.map((fragment) => fragment.text), ['修正后的发言', '発話3'])
      assert.equal(saved.fragments[0].auditId, 's1')
      assert.equal(saved.auditApplied.length, 1)
      assert.equal(saved.auditApplied[0].jp, '修正后的发言')
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses to apply audit changes after cues already exist', () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [{ from: 1, to: 2, jp: '発話1発話2', zh: '译文' }],
    })
    try {
      writeFileSync(auditPath(fixture.dir), JSON.stringify(auditFixture()), 'utf8')
      assert.throws(() => applyAuditReview(fixture.dir, {
        items: [{ id: 's1', action: 'replace', jp: 'x', confidence: 'high' }],
      }), /已有 cues\.json/)
    } finally {
      fixture.cleanup()
    }
  })

  it('lets a human accept an edited uncertain suggestion explicitly', () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      writeFileSync(auditPath(fixture.dir), JSON.stringify(auditFixture()), 'utf8')
      const result = applyAuditReview(fixture.dir, {
        items: [{ id: 's1', action: 'uncertain', jp: 'これだわ。大騒動だわ', zh: '就是这个。真是一片大騒動啊', confidence: 'low' }],
      }, { ids: ['s1'], minConfidence: 'low' })
      assert.equal(result.total, 1)
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'asr.json'), 'utf8'))
      assert.equal(saved.fragments[0].text, 'これだわ。大騒動だわ')
    } finally {
      fixture.cleanup()
    }
  })

  it('does not swallow neighboring captions through tiny source-timing overlaps', () => {
    const fragments = [
      { start: 21.14, end: 23.58, text: 'よろしくお願いします' },
      { start: 25.26, end: 31.1, text: 'そんなすぐ自分のフリートークとかなくゲスト呼んでいいの?' },
      { start: 31.1, end: 31.94, text: 'ないから' },
    ]
    const fixture = projectFixture({ fragments })
    try {
      const audit = auditFixture()
      audit.suspects[0].start = 23.5
      audit.suspects[0].end = 25.3
      audit.suspects[0].current = ''
      writeFileSync(auditPath(fixture.dir), JSON.stringify(audit), 'utf8')
      const result = applyAuditReview(fixture.dir, {
        items: [{ id: 's1', action: 'insert', jp: 'はい、やって', zh: '好，来吧', confidence: 'low' }],
      }, { ids: ['s1'], minConfidence: 'low' })
      assert.equal(result.total, 1)
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'asr.json'), 'utf8'))
      assert.deepEqual(saved.fragments.map((fragment) => fragment.text), [
        'よろしくお願いします',
        'はい、やって',
        'そんなすぐ自分のフリートークとかなくゲスト呼んでいいの?',
        'ないから',
      ])
    } finally {
      fixture.cleanup()
    }
  })

  it('keeps earlier applied audit items when a later item is accepted', () => {
    const fixture = projectFixture({ fragments: fragmentsFor(3) })
    try {
      const audit = auditFixture()
      audit.suspects[0].start = 0
      audit.suspects[0].end = 1
      audit.suspects.push({ ...audit.suspects[0], id: 's2', start: 1, end: 2, current: '発話2' })
      writeFileSync(auditPath(fixture.dir), JSON.stringify(audit), 'utf8')
      applyAuditReview(fixture.dir, {
        items: [{ id: 's1', action: 'replace', jp: '一改', zh: '一', confidence: 'high' }],
      }, { ids: ['s1'], minConfidence: 'low' })
      applyAuditReview(fixture.dir, {
        items: [{ id: 's2', action: 'replace', jp: '二改', zh: '二', confidence: 'high' }],
      }, { ids: ['s2'], minConfidence: 'low' })
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'asr.json'), 'utf8'))
      assert.deepEqual(saved.auditApplied.map((item) => item.id).sort(), ['s1', 's2'])
      assert.deepEqual(saved.fragments.map((fragment) => fragment.text), ['一改', '二改', '発話3'])
    } finally {
      fixture.cleanup()
    }
  })

  it('persists accept and ignore decisions for the panel', () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [{ from: 1, to: 2, jp: '発話1発話2', zh: '译文' }],
    })
    try {
      writeFileSync(auditPath(fixture.dir), JSON.stringify(auditFixture()), 'utf8')
      writeFileSync(join(fixture.dir, 'recognition-audit-review.json'), JSON.stringify({
        version: 1,
        items: [{ id: 's1', action: 'replace', jp: 'x', zh: '', confidence: 'high', reason: '' }],
      }), 'utf8')
      const marked = markAuditDecision(fixture.dir, 's1', 'ignored')
      assert.equal(marked.items[0].decision, 'ignored')
      assert.equal(loadAuditReview(fixture.dir).items[0].decision, 'ignored')
    } finally {
      fixture.cleanup()
    }
  })

  it('builds a review prompt without needing a model call', () => {
    const prompt = buildAuditReviewPrompt(auditFixture(), {
      version: 1,
      title: '测试',
      summary: '测试梗概',
      people: [],
      works: [],
      terms: [],
      topics: [],
      style: '',
      tricky: [],
    })
    assert.match(prompt, /测试梗概/)
    assert.match(prompt, /だいこんだわ/)
    assert.doesNotMatch(prompt, /首次出现|测试术语/)
  })
})
