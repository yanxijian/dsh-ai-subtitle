import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { loadHints, saveHints } from '../src/hints.js'

const dirs = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hints-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('hints', () => {
  it('returns empty defaults when the file is absent', () => {
    assert.deepEqual(loadHints(tempDir()), { tags: [], note: '' })
  })

  it('saves trimmed tags and the note', () => {
    const dir = tempDir()
    saveHints(dir, { tags: ['  声优节目 ', '广播', '', '声优节目'], note: '  口语化  ' })
    assert.deepEqual(loadHints(dir), { tags: ['声优节目', '广播'], note: '口语化' })
  })

  it('caps the tag count', () => {
    const dir = tempDir()
    const tags = Array.from({ length: 30 }, (_, index) => 'tag' + index)
    saveHints(dir, { tags, note: '' })
    assert.equal(loadHints(dir).tags.length, 20)
  })
})
