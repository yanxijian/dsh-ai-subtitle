import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  fromCsv,
  loadGlossary,
  mergeGlossary,
  saveGlossary,
  toCsv,
} from '../src/glossary.js'

const dirs = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-glossary-'))
  dirs.push(dir)
  return dir
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('glossary CSV', () => {
  it('round-trips terms and corrections', () => {
    const csv = toCsv({
      terms: [{ jp: 'name', zh: '名字', kind: 'name' }],
      corrections: [{ from: 'wrong', to: 'right', reason: 'misheard' }],
    })
    const parsed = fromCsv(csv)
    assert.equal(parsed.errors.length, 0)
    assert.deepEqual(parsed.terms, [{ jp: 'name', zh: '名字', kind: 'name' }])
    assert.deepEqual(parsed.corrections, [{ from: 'wrong', to: 'right', reason: 'misheard' }])
  })

  it('quotes commas and quotes', () => {
    const csv = toCsv({ terms: [{ jp: 'a,b', zh: 'say "hi"', kind: 'term' }], corrections: [] })
    const parsed = fromCsv(csv)
    assert.equal(parsed.terms[0].jp, 'a,b')
    assert.equal(parsed.terms[0].zh, 'say "hi"')
  })

  it('strips a byte order mark and a header row', () => {
    const parsed = fromCsv('\uFEFFtype,jp,zh,note\r\nterm,x,y,z\r\n')
    assert.equal(parsed.errors.length, 0)
    assert.equal(parsed.terms.length, 1)
  })

  it('reports unknown types and incomplete rows', () => {
    const parsed = fromCsv('term,only-jp\nalias,a,b\ncorrection,,x')
    assert.equal(parsed.terms.length, 0)
    assert.equal(parsed.corrections.length, 0)
    assert.equal(parsed.errors.length, 3)
  })

  it('skips comments and blank lines', () => {
    const parsed = fromCsv('# note\n\nterm,a,b\n')
    assert.equal(parsed.errors.length, 0)
    assert.equal(parsed.terms.length, 1)
  })
})

describe('mergeGlossary', () => {
  const existing = {
    strict: true,
    terms: [{ jp: 'a', zh: '甲', kind: 'term' }],
    corrections: [{ from: 'x', to: 'y', reason: '' }],
  }

  it('adds and updates while keeping the rest', () => {
    const result = mergeGlossary(existing, {
      terms: [
        { jp: 'a', zh: '乙', kind: 'name' },
        { jp: 'b', zh: '丙', kind: 'term' },
      ],
      corrections: [{ from: 'x', to: 'z', reason: 'fixed' }],
    })
    assert.equal(result.summary.added, 1)
    assert.equal(result.summary.updated, 2)
    assert.equal(result.glossary.strict, true)
    assert.deepEqual(
      result.glossary.terms.map((term) => term.zh),
      ['乙', '丙'],
    )
  })

  it('replaces when merge is false', () => {
    const result = mergeGlossary(existing, { terms: [{ jp: 'b', zh: '丙', kind: 'term' }], corrections: [] }, { merge: false })
    assert.equal(result.glossary.terms.length, 1)
    assert.equal(result.glossary.terms[0].jp, 'b')
    assert.equal(result.glossary.corrections.length, 0)
  })
})

describe('saveGlossary', () => {
  it('writes version, strict and entries', () => {
    const dir = tempDir()
    const path = join(dir, 'glossary.json')
    saveGlossary(path, { strict: true, terms: [{ jp: 'a', zh: 'b', kind: 'term' }], corrections: [] })
    const reloaded = loadGlossary(path)
    assert.equal(reloaded.exists, true)
    assert.equal(reloaded.strict, true)
    assert.equal(reloaded.terms[0].jp, 'a')
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 1)
  })
})
