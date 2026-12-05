import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { projectAudioPath, removeProjectAudio } from '../src/audio.js'

let dir = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe('removeProjectAudio', () => {
  it('deletes the file and reports the freed size', () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-audio-'))
    writeFileSync(projectAudioPath(dir), Buffer.alloc(2048))
    const freed = removeProjectAudio(dir)
    assert.equal(freed, 2048)
    assert.equal(existsSync(projectAudioPath(dir)), false)
  })

  it('returns null when there is no audio', () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-audio-'))
    assert.equal(removeProjectAudio(dir), null)
  })

  it('leaves other project files alone', () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-audio-'))
    writeFileSync(join(dir, 'cues.json'), '[]')
    writeFileSync(projectAudioPath(dir), 'audio')
    removeProjectAudio(dir)
    assert.equal(existsSync(join(dir, 'cues.json')), true)
  })
})
