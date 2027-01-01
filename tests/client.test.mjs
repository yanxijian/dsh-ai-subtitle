import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')

function block(startText, endText) {
  const start = source.indexOf(startText)
  assert.ok(start >= 0, `missing block: ${startText}`)
  const end = source.indexOf(endText, start + startText.length)
  assert.ok(end > start, `missing end marker after ${startText}: ${endText}`)
  return source.slice(start, end)
}

describe('cue editor wire contract', () => {
  it('saves deleted ranges and does not promote derived times to manual timing', () => {
    const saveEdits = block('const saveEdits = async () => {', 'const importCues = async () => {')
    assert.match(saveEdits, /if \(cue\.skip === true\) out\.skip = true/)
    assert.match(
      saveEdits,
      /if \(cue\.fixed === true\) \{[\s\S]*?out\.start = Number\(cue\.start\)[\s\S]*?out\.end = Number\(cue\.end\)/,
    )
  })

  it('marks every explicit timing edit as fixed', () => {
    const splitCue = block('const splitCue = (index) => {', 'const mergeNext = (index) => {')
    assert.equal((splitCue.match(/fixed: true/g) || []).length, 2)
    const mergeNext = block('const mergeNext = (index) => {', 'const nudgeTime = (index, edge, delta) => {')
    assert.equal((mergeNext.match(/fixed: true/g) || []).length, 1)
    const nudgeTime = block('const nudgeTime = (index, edge, delta) => {', 'const resetTimes = () => {')
    assert.equal((nudgeTime.match(/fixed: true/g) || []).length, 2)
  })

  it('keeps skip flags when automatic times are restored', () => {
    const resetTimes = block('const resetTimes = () => {', 'const small =')
    assert.match(resetTimes, /cue\.skip === true \? \{ skip: true \} : \{\}/)
  })

  it('sends the optional post-transcription cleanup switches', () => {
    const transcribe = block('const transcribe = async () => {', 'const reviewLabel = (progress) => {')
    assert.match(transcribe, /autoCleanup: autoCleanupOn/)
    assert.match(transcribe, /strongIsolation: strongIsolationOn/)
    assert.match(transcribe, /speakerCheck: speakerCheckOn/)
    assert.match(source, /自动清理回卷重复与短促幻听/)
    assert.match(source, /强隔离：额外删除前后静默 ≥3 秒的孤立短应答/)
    assert.match(source, /检测疑似说话人变化/)
  })

  it('keeps the post-processing options collapsed next to the transcribe button', () => {
    assert.match(source, /const \[postProcessOpen, setPostProcessOpen\] = useState\(false\)/)
    assert.match(source, /'aria-expanded': postProcessOpen/)
    assert.match(source, /style: \{ \.\.\.medium, marginLeft: 'auto' \}/)
    assert.match(source, /'转写后处理 · ' \+ \(postProcessOpen \? '收起 ▴' : '展开 ▾'\)/)
  })

  it('derives scrollbar colours from the DSH theme and styles the page scroll container', () => {
    assert.match(source, /--subs-scrollbar: color-mix\(in srgb, var\(--dsw-alias-text-primary/)
    assert.match(source, /scrollbar-color: var\(--subs-scrollbar\) transparent/)
    assert.match(source, /\.subs-scroll::-webkit-scrollbar-thumb/)
    assert.match(source, /className: 'subs-scroll'/)
  })

  it('adds clip audition controls and a shared original-audio player', () => {
    assert.match(source, /const \[clipPlayer, setClipPlayer\] = useState\(null\)/)
    assert.match(source, /const playClip = async \(start, end, label\) => \{/)
    assert.match(source, /\/audio\/clip\?/)
    assert.match(source, /'▶ 试听'/)
    assert.match(source, /key: 'clip-player'/)
    assert.match(source, /controls: true/)
    assert.match(source, /toggleClipRate/)
    assert.match(source, /toggleClipLoop/)
  })

  it('keeps audition buttons fixed-size while a clip loads in the shared player', () => {
    assert.doesNotMatch(source, /clipLoading\s*\?/)
    assert.doesNotMatch(source, /setClipLoading/)
    assert.match(source, /const clipIsLoading = \(start, end\) => Boolean\(detail && clipPlayer && !clipPlayer\.url/)
    assert.match(source, /正在准备试听片段…/)
    assert.match(source, /disabled: clipIsLoading\(/)
  })

  it('does not leave stale hover/focus borders after editing is cancelled', () => {
    assert.match(source, /const handleClick = \(event\) => \{/)
    assert.match(source, /event\.detail > 0/)
    assert.match(source, /event\.currentTarget\.blur\(\)/)
    assert.match(source, /key: 'toggle-editing'/)
    assert.match(source, /key: 'save-edits'/)
    assert.match(source, /key: 'refresh-project'/)
    assert.match(source, /borderColor: tokens\.border, fontWeight: 400/)
  })
})
