import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findResumableProject } from '../src/runtime.js'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-subtitle-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeProject(projects, name, media, { checkpoint = true, complete = false, audio = true } = {}) {
  const dir = join(projects, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'source.json'), JSON.stringify({ media }), 'utf8')
  if (audio) writeFileSync(join(dir, 'audio.wav'), 'synthetic wav placeholder', 'utf8')
  if (checkpoint) writeFileSync(join(dir, 'asr.json.checkpoint.json'), '{}', 'utf8')
  if (complete) writeFileSync(join(dir, 'asr.json'), '{"fragments":[]}', 'utf8')
  return dir
}

describe('transcription resume selection', () => {
  it('picks the newest unfinished checkpoint for the same media', (t) => {
    const root = tempDir(t)
    const media = join(root, 'sample.mp4')
    writeFileSync(media, 'synthetic video placeholder', 'utf8')
    const projects = join(root, 'projects')
    mkdirSync(projects)
    const older = makeProject(projects, 'sample-2026-01-01T00-00-00', media)
    const newer = makeProject(projects, 'sample-2026-01-02T00-00-00', media)
    makeProject(projects, 'sample-2026-01-03T00-00-00', media, { complete: true })
    makeProject(projects, 'other-video-2026-01-04T00-00-00', media)
    assert.equal(findResumableProject(projects, media), newer)
    assert.notEqual(findResumableProject(projects, media), older)
  })

  it('skips completed, unrelated, malformed or checkpoint-less folders', (t) => {
    const root = tempDir(t)
    const media = join(root, 'sample.mp4')
    const other = join(root, 'other.mp4')
    writeFileSync(media, 'synthetic video placeholder', 'utf8')
    writeFileSync(other, 'another synthetic video', 'utf8')
    const projects = join(root, 'projects')
    mkdirSync(projects)
    makeProject(projects, 'sample-2026-01-01T00-00-00', media, { complete: true })
    makeProject(projects, 'sample-2026-01-02T00-00-00', other)
    makeProject(projects, 'sample-2026-01-03T00-00-00', media, { checkpoint: false })
    makeProject(projects, 'sample-2026-01-04T00-00-00', media, { audio: false })
    const malformed = join(projects, 'sample-2026-01-05T00-00-00')
    mkdirSync(malformed, { recursive: true })
    writeFileSync(join(malformed, 'source.json'), '{bad json', 'utf8')
    assert.equal(findResumableProject(projects, media), '')
  })

  it('returns empty when the project root does not exist yet', (t) => {
    const root = tempDir(t)
    assert.equal(findResumableProject(join(root, 'missing'), join(root, 'sample.mp4')), '')
  })
})
