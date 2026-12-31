import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyAuditReview } from '../src/audit.js'

// All names and dialogue in this file are synthetic test fixtures.

function makeProject({ fragments, suspects, items, auditApplied = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-apply-'))
  writeFileSync(join(dir, 'asr.json'), JSON.stringify({ fragments, auditApplied }, null, 2))
  writeFileSync(join(dir, 'recognition-audit.json'), JSON.stringify({ suspects }, null, 2))
  writeFileSync(join(dir, 'recognition-audit-review.json'), JSON.stringify({ items }, null, 2))
  return dir
}

function readFragments(dir) {
  return JSON.parse(readFileSync(join(dir, 'asr.json'), 'utf8')).fragments
    .slice()
    .sort((left, right) => left.start - right.start || left.end - right.end)
}

function review(id, action, jp, confidence = 'medium') {
  return { id, action, jp, zh: '', confidence, reason: '' }
}

test('an overlapping replace and insert do not overwrite each other or lose the existing prefix', () => {
  const dir = makeProject({
    fragments: [
      { start: 10, end: 11, text: '最初の文' },
      { start: 20, end: 24, text: '次の文は長い説明を含む' },
    ],
    suspects: [
      { id: 'replace-item', start: 10, end: 20, current: '最初の文' },
      { id: 'insert-item', start: 11, end: 20, current: '' },
    ],
    items: [
      review('replace-item', 'replace', '最初の文、追加の発言、次の文は長い説明'),
      review('insert-item', 'insert', '追加の発言、次の文は長い説明'),
    ],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['replace-item'])
    assert.equal(result.skipped.length, 1)
    assert.match(result.skipped[0].reason, /时间重叠/)
    const fragments = readFragments(dir)
    assert.deepEqual(fragments.map((item) => item.text), [
      '最初の文、追加の発言',
      '次の文は長い説明を含む',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a replacement that quotes the following caption is trimmed instead of duplicating it', () => {
  const dir = makeProject({
    fragments: [
      { start: 10, end: 11, text: '古い文' },
      { start: 20, end: 22, text: 'これは長い説明である' },
    ],
    suspects: [{ id: 'replace-item', start: 10, end: 20, current: '古い文' }],
    items: [
      review('replace-item', 'replace', '古い文、これは長い説明である'),
    ],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['replace-item'])
    const fragments = readFragments(dir)
    assert.deepEqual(fragments.map((item) => item.text), [
      '古い文',
      'これは長い説明である',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a replacement that quotes the previous caption drops the repeated prefix', () => {
  const dir = makeProject({
    fragments: [{ start: 0, end: 9, text: '前の文です' }],
    suspects: [{ id: 's1', start: 10, end: 20, current: '' }],
    items: [review('s1', 'insert', '前の文です、新しい文')],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['s1'])
    assert.deepEqual(readFragments(dir).map((item) => item.text), ['前の文です', '新しい文'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('boundary trimming does not shift a non-BMP surrogate pair', () => {
  const dir = makeProject({
    fragments: [{ start: 0, end: 9, text: '前の文𠮷あいうえ' }],
    suspects: [{ id: 's1', start: 10, end: 20, current: '' }],
    items: [review('s1', 'insert', '𠮷あいうえ新しい文')],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['s1'])
    assert.deepEqual(readFragments(dir).map((item) => item.text), [
      '前の文𠮷あいうえ',
      '新しい文',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a time-overlapping near-duplicate neighbour is absorbed by the replacement', () => {
  const dir = makeProject({
    fragments: [
      { start: 0, end: 2, text: '前置き' },
      { start: 2, end: 3.74, text: 'だいたい同じ文です' },
      { start: 3.34, end: 12, text: 'ほぼ同じ文です' },
    ],
    suspects: [{ id: 'replace-item', start: 3.34, end: 12, current: 'ほぼ同じ文です' }],
    items: [review('replace-item', 'replace', 'たいてい同じ文です')],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['replace-item'])
    assert.deepEqual(readFragments(dir).map((item) => item.text), [
      '前置き',
      'たいてい同じ文です',
    ])
    const again = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(again.applied, [])
    assert.deepEqual(again.skipped.map((item) => item.id), ['replace-item'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-overlapping audit items both apply normally', () => {
  const dir = makeProject({
    fragments: [
      { start: 10, end: 11, text: '古い文' },
      { start: 100, end: 101, text: '別の古い文' },
    ],
    suspects: [
      { id: 's1', start: 10, end: 12, current: '古い文' },
      { id: 's2', start: 100, end: 102, current: '別の古い文' },
    ],
    items: [
      review('s1', 'replace', '新しい文'),
      review('s2', 'replace', '別の新しい文'),
    ],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['s1', 's2'])
    assert.equal(result.skipped.length, 0)
    assert.deepEqual(readFragments(dir).map((item) => item.text), ['新しい文', '別の新しい文'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a higher-confidence edit wins an overlap regardless of review order', () => {
  const dir = makeProject({
    fragments: [{ start: 10, end: 11, text: '元の文' }],
    suspects: [
      { id: 'medium', start: 10, end: 20, current: '元の文' },
      { id: 'high', start: 11, end: 20, current: '' },
    ],
    items: [
      review('medium', 'replace', '中置信度的长替换'),
      review('high', 'insert', '高置信度的新增句', 'high'),
    ],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['high'])
    assert.deepEqual(result.skipped.map((item) => item.id), ['medium'])
    assert.deepEqual(readFragments(dir).map((item) => item.text), ['元の文', '高置信度的新增句'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a later single-item apply cannot overwrite an already applied overlapping edit', () => {
  const dir = makeProject({
    fragments: [{ start: 10, end: 11, text: '元の文' }],
    suspects: [
      { id: 'first', start: 10, end: 20, current: '元の文' },
      { id: 'second', start: 11, end: 20, current: '' },
    ],
    items: [
      review('first', 'replace', '最初の修正', 'high'),
      review('second', 'replace', '後から適用したい修正', 'medium'),
    ],
  })
  try {
    const first = applyAuditReview(dir, null, { ids: ['first'], minConfidence: 'low' })
    assert.deepEqual(first.applied.map((item) => item.id), ['first'])
    const afterFirst = readFragments(dir)
    const second = applyAuditReview(dir, null, { ids: ['second'], minConfidence: 'low' })
    assert.deepEqual(second.applied, [])
    assert.deepEqual(second.skipped.map((item) => item.id), ['second'])
    assert.deepEqual(readFragments(dir), afterFirst)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('re-applying the same review is idempotent', () => {
  const dir = makeProject({
    fragments: [{ start: 10, end: 11, text: '古い文' }],
    suspects: [{ id: 's1', start: 10, end: 12, current: '古い文' }],
    items: [review('s1', 'replace', '新しい文')],
  })
  try {
    const first = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(first.applied.map((item) => item.id), ['s1'])
    const afterFirst = readFragments(dir)
    const second = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(second.applied, [])
    assert.deepEqual(second.skipped.map((item) => item.id), ['s1'])
    assert.deepEqual(readFragments(dir), afterFirst)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a later audit may reuse an id for a different span', () => {
  const dir = makeProject({
    fragments: [{ start: 100, end: 101, text: '別の古い文' }],
    suspects: [{ id: 's1', start: 100, end: 102, current: '別の古い文' }],
    items: [review('s1', 'replace', '別の新しい文')],
    auditApplied: [{ id: 's1', action: 'replace', confidence: 'medium', jp: '以前の修正', zh: '', start: 10, end: 20 }],
  })
  try {
    const result = applyAuditReview(dir, null, { minConfidence: 'medium' })
    assert.deepEqual(result.applied.map((item) => item.id), ['s1'])
    assert.deepEqual(readFragments(dir).map((item) => item.text), ['別の新しい文'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('low-confidence items stay unapplied until the caller lowers the threshold', () => {
  const dir = makeProject({
    fragments: [],
    suspects: [{ id: 's1', start: 10, end: 12, current: '' }],
    items: [review('s1', 'insert', '低置信度补句', 'low')],
  })
  try {
    assert.equal(applyAuditReview(dir, null).total, 0)
    assert.equal(applyAuditReview(dir, null, { minConfidence: 'low' }).total, 1)
    assert.deepEqual(readFragments(dir).map((item) => item.text), ['低置信度补句'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
