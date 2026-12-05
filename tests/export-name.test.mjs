import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { makeRoom } from '../src/export-name.js'

let dir = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe('makeRoom', () => {
  it('does nothing when the target does not exist', () => {
    dir = mkdtempSync(join(tmpdir(), 'export-name-'))
    assert.equal(makeRoom(join(dir, 'video.srt')), null)
  })

  it('renames an existing subtitle to the first free number', () => {
    dir = mkdtempSync(join(tmpdir(), 'export-name-'))
    const target = join(dir, 'video.srt')
    writeFileSync(target, 'old')
    const backup = makeRoom(target)
    assert.equal(backup, join(dir, 'video (1).srt'))
    assert.equal(existsSync(target), false)
    assert.deepEqual(readdirSync(dir), ['video (1).srt'])
  })

  it('keeps counting when the numbered name is taken', () => {
    dir = mkdtempSync(join(tmpdir(), 'export-name-'))
    const target = join(dir, 'video.srt')
    writeFileSync(target, 'old')
    writeFileSync(join(dir, 'video (1).srt'), 'older')
    writeFileSync(join(dir, 'video (2).srt'), 'oldest')
    const backup = makeRoom(target)
    assert.equal(backup, join(dir, 'video (3).srt'))
    assert.deepEqual(readdirSync(dir).sort(), ['video (1).srt', 'video (2).srt', 'video (3).srt'])
  })
})
