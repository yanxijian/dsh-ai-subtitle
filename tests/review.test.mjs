import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  applyBatch,
  formatApply,
  batchState,
  mergeCues,
  nextBatch,
  parseLines,
  planBatches,
  renderBatch,
  reviewReport,
  reviewStatus,
  validateBatch,
} from '../src/review.js'
import { applyCorrections, checkTerms, loadGlossary } from '../src/glossary.js'

const dirs = []
function project(fragments, cues) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'asr.json'), JSON.stringify({ model: 'test', fragments }), 'utf8')
  if (cues) writeFileSync(join(dir, 'cues.json'), JSON.stringify(cues), 'utf8')
  return dir
}

const fragmentsFor = (count) =>
  Array.from({ length: count }, (_, index) => ({
    start: index * 2,
    end: index * 2 + 1.8,
    text: `発話${index + 1}`,
  }))

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('planBatches', () => {
  it('splits on the fragment limit', () => {
    const batches = planBatches(fragmentsFor(130), [], { maxFragments: 60 })
    assert.deepEqual(
      batches.map((batch) => batch.id),
      ['1-60', '61-120', '121-130'],
    )
  })

  it('splits on the character budget', () => {
    const fragments = Array.from({ length: 10 }, () => ({ start: 0, end: 1, text: 'あ'.repeat(400) }))
    const batches = planBatches(fragments, [], { maxFragments: 60, maxChars: 1500 })
    assert.ok(batches.length > 1, 'character budget should force a split')
    for (const batch of batches) assert.ok(batch.chars <= 1600)
  })

  it('extends a batch instead of splitting an existing cue', () => {
    const cues = [{ from: 58, to: 63, jp: 'x', zh: 'y' }]
    const batches = planBatches(fragmentsFor(120), cues, { maxFragments: 60 })
    assert.equal(batches[0].to, 63)
    assert.equal(batches[1].from, 64)
  })
})

describe('batchState', () => {
  it('reports empty, partial and translated batches', () => {
    const batches = planBatches(fragmentsFor(4), [], { maxFragments: 2 })
    assert.equal(batchState(batches[0], []).complete, false)
    const partial = [{ from: 1, to: 1, jp: 'a', zh: 'b' }]
    assert.equal(batchState(batches[0], partial).complete, false)
    const full = [
      { from: 1, to: 1, jp: 'a', zh: 'b' },
      { from: 2, to: 2, jp: 'c', zh: 'd' },
    ]
    assert.equal(batchState(batches[0], full).translated, true)
    assert.equal(nextBatch(batches, full).id, '3-4')
  })
})

describe('renderBatch and parseLines', () => {
  it('renders covered cues and uncovered fragments together', () => {
    const fragments = fragmentsFor(5)
    const cues = [{ from: 1, to: 2, jp: 'あい', zh: '甲乙' }]
    const batch = planBatches(fragments, cues, { maxFragments: 5 })[0]
    const text = renderBatch(batch, fragments, cues, null)
    const withContext = renderBatch(batch, fragments, cues, null, { tags: ['声优节目'], note: '口语化' })
    assert.match(withContext, /# 背景: 标签 声优节目；说明 口语化/)
    assert.match(text, /^# batch 1-5/)
    assert.match(text, /1-2\|あい\|甲乙/)
    assert.match(text, /^3\|発話3$/m)
  })

  it('parses both line forms and skips comments', () => {
    const parsed = parseLines('# header\n1-2|あい|甲乙\n3|発話3\n')
    assert.equal(parsed.errors.length, 0)
    assert.deepEqual(
      parsed.rows.map((row) => [row.from, row.to, row.jp, row.zh]),
      [
        [1, 2, 'あい', '甲乙'],
        [3, 3, '発話3', ''],
      ],
    )
  })

  it('reports malformed lines', () => {
    const parsed = parseLines('not a line\n1-0|a|b\n4|   |x')
    assert.equal(parsed.rows.length, 0)
    assert.equal(parsed.errors.length, 3)
  })
})

describe('validateBatch', () => {
  it('accepts a contiguous cover', () => {
    const batch = { id: '1-3', from: 1, to: 3 }
    const rows = [
      { from: 1, to: 1, line: 1 },
      { from: 2, to: 3, line: 2 },
    ]
    assert.deepEqual(validateBatch(rows, batch), [])
  })

  it('rejects a gap', () => {
    const rows = [
      { from: 1, to: 1, line: 1 },
      { from: 3, to: 3, line: 2 },
    ]
    const errors = validateBatch(rows, { id: '1-3', from: 1, to: 3 })
    assert.ok(errors.some((error) => error.includes('第 2 行')))
  })

  it('rejects a short cover', () => {
    const rows = [
      { from: 1, to: 1, line: 1 },
      { from: 2, to: 2, line: 2 },
    ]
    const errors = validateBatch(rows, { id: '1-3', from: 1, to: 3 })
    assert.ok(errors.some((error) => error.includes('第 3 句')))
  })
})

describe('mergeCues', () => {
  it('replaces only the overlapping range', () => {
    const cues = [
      { from: 1, to: 1, jp: 'old1', zh: '旧1' },
      { from: 2, to: 2, jp: 'old2', zh: '旧2' },
      { from: 3, to: 3, jp: 'keep', zh: '保留' },
    ]
    const merged = mergeCues(cues, [{ from: 2, to: 2, jp: 'new2', zh: '新2' }], { from: 2, to: 2 })
    assert.deepEqual(
      merged.map((cue) => cue.jp),
      ['old1', 'new2', 'keep'],
    )
  })
})

describe('applyBatch', () => {
  it('writes cues, keeps a backup and is idempotent', () => {
    const dir = project(fragmentsFor(3))
    const first = applyBatch(dir, { batch: '1-3', lines: '1-2|あい|甲乙\n3|発話3|第三句' })
    assert.equal(first.cues, 2)
    assert.equal(first.totalCues, 2)

    const second = applyBatch(dir, { batch: '1-3', lines: '1-3|まとめて|合并' })
    assert.equal(second.totalCues, 1)
    assert.ok(existsSync(join(dir, 'cues.json.bak')))

    const stored = JSON.parse(readFileSync(join(dir, 'cues.json'), 'utf8'))
    assert.deepEqual(stored, [{ from: 1, to: 3, jp: 'まとめて', zh: '合并' }])
  })

  it('refuses empty Chinese unless allowEmpty is set', () => {
    const dir = project(fragmentsFor(2))
    assert.throws(() => applyBatch(dir, { batch: '1-2', lines: '1-2|あい|' }), /没有中文/) 
    const allowed = applyBatch(dir, { batch: '1-2', lines: '1-2|あい|', allowEmpty: true })
    assert.equal(allowed.emptyAllowed, 1)
  })

  it('applies glossary corrections and reports missing terms', () => {
    const dir = project(fragmentsFor(2))
    writeFileSync(
      join(dir, 'glossary.json'),
      JSON.stringify({
        version: 1,
        terms: [{ jp: '山田花子', zh: '山田花子' }],
        corrections: [{ from: 'ヤマダ', to: '山田' }],
      }),
      'utf8',
    )
    const result = applyBatch(dir, { batch: '1-2', lines: '1-2|ヤマダ真梨子です|我是ヤマダ真梨子' })
    assert.deepEqual(result.corrections, ['ヤマダ→山田'])
    assert.deepEqual(result.glossaryMissing, ['山田花子→山田花子'])

    const stored = JSON.parse(readFileSync(join(dir, 'cues.json'), 'utf8'))
    assert.equal(stored[0].jp, '山田花子です')
  })

  it('blocks on a strict glossary miss', () => {
    const dir = project(fragmentsFor(2))
    writeFileSync(
      join(dir, 'glossary.json'),
      JSON.stringify({ version: 1, strict: true, terms: [{ jp: '山田', zh: '山田' }] }),
      'utf8',
    )
    assert.throws(() => applyBatch(dir, { batch: '1-2', lines: '1-2|山田です|ヤマダ' }), /glossary \(strict\)/)
  })

  it('accepts a contiguous prefix so translation can proceed batch by batch', () => {
    const dir = project(fragmentsFor(4))
    const result = applyBatch(dir, { batch: '1-2', lines: '1-2|あい|甲乙', maxFragments: 2 })
    assert.equal(result.totalCues, 1)
    const stored = JSON.parse(readFileSync(join(dir, 'cues.json'), 'utf8'))
    assert.deepEqual(stored.map((cue) => [cue.from, cue.to]), [[1, 2]])
  })

  it('reports how many Japanese lines were corrected', () => {
    const dir = project(fragmentsFor(2))
    assert.equal(applyBatch(dir, { batch: '1-2', lines: '1-2|あい|甲乙', maxFragments: 2 }).jpChanged, 0)
    assert.equal(applyBatch(dir, { batch: '1-2', lines: '1-2|あい!|甲乙', maxFragments: 2 }).jpChanged, 1)
  })

  it('rejects a gap in what is already written', () => {
    const dir = project(fragmentsFor(4))
    writeFileSync(join(dir, 'cues.json'), JSON.stringify([{ from: 1, to: 1, jp: 'a', zh: '甲' }]), 'utf8')
    assert.throws(() => applyBatch(dir, { batch: '3-4', lines: '3-4|b|乙', maxFragments: 2 }), /不连续|对不上/)
  })
})

describe('glossary helpers', () => {
  it('loads a file and reports schema errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-glossary-'))
    dirs.push(dir)
    const path = join(dir, 'glossary.json')
    writeFileSync(path, JSON.stringify({ version: 2, terms: [{ jp: 'a' }] }), 'utf8')
    const glossary = loadGlossary(path)
    assert.equal(glossary.exists, true)
    assert.equal(glossary.terms.length, 0)
    assert.ok(glossary.errors.some((error) => error.includes('version must be 1')))
    assert.ok(glossary.errors.some((error) => error.includes('terms[0]')))
  })

  it('applies the longest correction first', () => {
    const result = applyCorrections('ヤマダヤマダ', [
      { from: 'ヤマダ', to: '山田' },
      { from: 'ヤマダ本', to: 'X' },
    ])
    assert.equal(result.text, 'X田')
    assert.equal(result.hits.length, 1)
  })

  it('checks terms against the Chinese text', () => {
    const terms = [{ jp: '山田', zh: '山田' }]
    assert.deepEqual(checkTerms('山田です', '山田', terms).missing, [])
    assert.equal(checkTerms('山田です', 'ヤマダ', terms).missing.length, 1)
  })
})

describe('reviewStatus and reviewReport', () => {
  it('counts translated batches and finds the next one', () => {
    const cues = [
      { from: 1, to: 1, jp: 'a', zh: '甲' },
      { from: 2, to: 2, jp: 'b', zh: '乙' },
    ]
    const dir = project(fragmentsFor(4), cues)
    const status = reviewStatus(dir, { maxFragments: 2 })
    assert.equal(status.batches, 2)
    assert.equal(status.translated, 1)
    assert.equal(status.next, '3-4')
  })

  it('lists length outliers and glossary misses', () => {
    const cues = [
      { from: 1, to: 1, jp: 'あ'.repeat(10), zh: '短' },
      { from: 2, to: 2, jp: '山田', zh: 'ヤマダ' },
    ]
    const dir = project(fragmentsFor(2), cues)
    writeFileSync(join(dir, 'glossary.json'), JSON.stringify({ version: 1, terms: [{ jp: '山田', zh: '山田' }] }), 'utf8')
    const report = reviewReport(dir, { maxFragments: 2 })
    assert.equal(report.outliers.length, 1)
    assert.ok(report.glossaryMissing.length >= 1)
  })
})

describe('skip ranges', () => {
  it('parses <skip> and renders it back', () => {
    const parsed = parseLines('1-2|<skip>\n3|発話3|第三句')
    assert.equal(parsed.errors.length, 0)
    assert.equal(parsed.rows[0].skip, true)
    const fragments = fragmentsFor(3)
    const cues = [{ from: 1, to: 2, jp: '', zh: '', skip: true }]
    const batch = planBatches(fragments, cues, { maxFragments: 3 })[0]
    assert.match(renderBatch(batch, fragments, cues, null), /1-2\|<skip>/)
  })

  it('counts a skipped batch as translated', () => {
    const fragments = fragmentsFor(2)
    const cues = [{ from: 1, to: 2, jp: '', zh: '', skip: true }]
    const batch = planBatches(fragments, cues, { maxFragments: 2 })[0]
    assert.equal(batchState(batch, cues).translated, true)
  })

  it('writes the flag and reports the count', () => {
    const dir = project(fragmentsFor(3))
    const result = applyBatch(dir, { batch: '1-3', lines: '1-2|<skip>\n3|発話3|第三句' })
    assert.equal(result.skipped, 1)
    const stored = JSON.parse(readFileSync(join(dir, 'cues.json'), 'utf8'))
    assert.deepEqual(stored[0], { from: 1, to: 2, jp: '', zh: '', skip: true })
    assert.match(formatApply(result), /1 range\(s\) marked skip/)
  })
})