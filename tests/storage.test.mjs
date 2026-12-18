import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeJsonAtomic, writeTextAtomic } from '../src/atomic.js'
import { CuesChangedError, cuesFingerprint } from '../src/revisions.js'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-subtitle-storage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('atomic project writes', () => {
  it('replaces the target and rotates a bounded backup history', (t) => {
    const dir = tempDir(t)
    const target = join(dir, 'cues.json')
    writeTextAtomic(target, 'one', { backups: 3 })
    assert.equal(readFileSync(target, 'utf8'), 'one')
    assert.equal(existsSync(target + '.bak'), false)

    for (const [value, latest, first, last] of [
      ['two', 'one', null, null],
      ['three', 'two', 'one', null],
      ['four', 'three', 'two', 'one'],
      ['five', 'four', 'three', 'two'],
    ]) {
      writeTextAtomic(target, value, { backups: 3 })
      assert.equal(readFileSync(target, 'utf8'), value)
      assert.equal(readFileSync(target + '.bak', 'utf8'), latest)
      if (first) assert.equal(readFileSync(target + '.bak.1', 'utf8'), first)
      if (last) assert.equal(readFileSync(target + '.bak.2', 'utf8'), last)
    }
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0)
  })

  it('writes JSON atomically with the requested indentation', (t) => {
    const dir = tempDir(t)
    const target = join(dir, 'nested', 'state.json')
    writeJsonAtomic(target, { ok: true, items: [1, 2] }, { indent: 2 })
    assert.equal(readFileSync(target, 'utf8'), JSON.stringify({ ok: true, items: [1, 2] }, null, 2) + '\n')
  })
})

describe('cue revisions', () => {
  it('ignores formatting changes but notices edited text, timing and skip', () => {
    const base = [{ from: 1, to: 1, jp: '発話', zh: '译文' }]
    assert.equal(cuesFingerprint(base), cuesFingerprint([{ zh: '译文', jp: '発話', to: 1, from: 1 }]))
    assert.notEqual(cuesFingerprint(base), cuesFingerprint([{ ...base[0], zh: '改过' }]))
    assert.notEqual(cuesFingerprint(base), cuesFingerprint([{ ...base[0], start: 0.2, end: 1 }]))
    assert.notEqual(cuesFingerprint(base), cuesFingerprint([{ ...base[0], skip: true }]))
  })

  it('exposes a typed conflict error', () => {
    const error = new CuesChangedError()
    assert.equal(error.code, 'CUES_CHANGED')
    assert.equal(error.name, 'CuesChangedError')
  })
})
