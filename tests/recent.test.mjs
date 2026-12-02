import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { recentDirs, recentMedia, rememberMedia } from '../src/recent.js'

const dirs = []
function workspace() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-recent-'))
  dirs.push(base)
  return {
    L: { state: join(base, 'state.json') },
    projectRoot: base,
  }
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('recent media', () => {
  it('keeps newest first, deduplicates and drops missing files', () => {
    const runtime = workspace()
    const a = join(tmpdir(), 'a.mp4')
    const b = join(tmpdir(), 'b.mp4')
    writeFileSync(a, '')
    writeFileSync(b, '')
    rememberMedia(runtime, a)
    rememberMedia(runtime, b)
    rememberMedia(runtime, a)
    assert.deepEqual(recentMedia(runtime), [a, b])
    rmSync(a)
    assert.deepEqual(recentMedia(runtime), [b])
    rmSync(b)
  })

  it('derives folders from recent media and adds the projects root', () => {
    const runtime = workspace()
    const folder = mkdtempSync(join(tmpdir(), 'dsh-media-'))
    dirs.push(folder)
    const media = join(folder, 'clip.mp4')
    writeFileSync(media, '')
    rememberMedia(runtime, media)
    const list = recentDirs(runtime)
    assert.ok(list.includes(folder))
    assert.ok(list.includes(runtime.projectRoot))
  })
})
