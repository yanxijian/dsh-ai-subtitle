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

function expectConflictGuard(text, operation) {
  assert.match(text, /baseRevision: detail\.revision \?\? null/, `${operation} must send detail.revision`)
  assert.match(text, /result\.code === 'CUES_CHANGED'/, `${operation} must recognize CUES_CHANGED`)
  assert.match(text, /请重新打开项目/, `${operation} must tell the user to reopen`)
  const conflict = text.indexOf("result.code === 'CUES_CHANGED'")
  const conflictReturn = text.indexOf('return', conflict)
  const reload = text.indexOf('await openProject({ dir })')
  assert.ok(conflict >= 0 && conflictReturn > conflict && reload > conflictReturn, `${operation} must return before reloading`)
}

describe('stale cue write protection', () => {
  const saveEdits = block('const saveEdits = async () => {', 'const importCues = async () => {')
  const importCues = block('const importCues = async () => {', 'const exportSrt = async (location) => {')

  it('sends the snapshot revision and stops saving on CUES_CHANGED', () => {
    expectConflictGuard(saveEdits, 'saveEdits')
    assert.match(saveEdits, /beginAction\('saveCues'\)/)
    assert.match(saveEdits, /endAction\('saveCues'\)/)
  })

  it('sends the snapshot revision, stops on CUES_CHANGED, and reloads only after success', () => {
    expectConflictGuard(importCues, 'importCues')
    assert.match(importCues, /beginAction\('importCues'\)/)
    assert.match(importCues, /endAction\('importCues'\)/)
  })

  it('renders the conflict notice inside the project dialog', () => {
    assert.match(source, /key: 'write-notice',\s+role: 'alert'/)
    assert.match(source, /setWriteNotice\(message\)/)
  })
})

describe('project request generation guard', () => {
  const openProject = block('const openProject = async (project) => {', 'const togglePin = async (project) => {')
  const loadRoute = block('const loadRoute = async (dir =', 'const chooseRoute = async (value) => {')
  const loadReview = block(
    'const loadReview = async (dir, batchId, token = projectEpoch.current) => {',
    'const applyReview = async () => {',
  )

  it('increments the project token and guards the /project response', () => {
    assert.match(source, /const projectEpoch = useRef\(0\)/)
    assert.match(source, /const activeProjectDir = useRef\(''\)/)
    assert.match(openProject, /const token = projectEpoch\.current \+ 1/)
    assert.match(openProject, /projectEpoch\.current = token/)
    assert.match(openProject, /activeProjectDir\.current = dir/)
    assert.match(openProject, /if \(!projectStillCurrent\(token, dir\)\) return/)
    assert.match(openProject, /loadRoute\(next\.dir, token\)/)
    assert.match(openProject, /loadHints\(next\.dir, token\)/)
    assert.match(openProject, /loadReview\(next\.dir, undefined, token\)/)
  })

  it('clears project-scoped state when the displayed directory changes', () => {
    assert.match(
      openProject,
      new RegExp(
        "if \\(previousDir !== dir\\) \\{[\\s\\S]*?setReview\\(null\\)[\\s\\S]*?setReviewBatch\\(null\\)"
          + "[\\s\\S]*?setHints\\(\\{ tags: \\[\\], note: '' \\}\\)[\\s\\S]*?setLlmRoute\\(null\\)",
      ),
    )
  })

  it('guards route and review loaders with tokens and per-loader sequence numbers', () => {
    assert.match(loadRoute, /\/llm\/route\?dir=/)
    assert.match(loadRoute, /const seq = \+\+routeSeq\.current/)
    assert.match(loadRoute, /if \(!projectStillCurrent\(token, dir\) \|\| seq !== routeSeq\.current\) return/)
    assert.match(loadReview, /if \(!projectStillCurrent\(token, dir\)\) return/)
    assert.match(loadReview, /const seq = \+\+reviewSeq\.current/)
    assert.match(loadReview, /seq !== reviewSeq\.current/)
    assert.match(loadReview, /\/review\/status\?dir=/)
    assert.match(loadReview, /\/review\/next\?dir=/)
    assert.match(
      block('const loadHints = async (dir, token = projectEpoch.current) => {', 'const loadGlossaryInfo = async'),
      /seq !== hintsSeq\.current/,
    )
    assert.match(
      block('const loadGlossaryInfo = async (dir, token = projectEpoch.current) => {', 'const openContextDialog = async'),
      /seq !== glossarySeq\.current/,
    )
  })
})

describe('single-flight action guards', () => {
  it('prevents duplicate installs and transcribes and disables their buttons', () => {
    const install = block('const install = async () => {', 'const KIND_LABEL')
    const transcribe = block('const transcribe = async () => {', 'const reviewLabel')
    assert.match(install, /if \(!beginAction\('install'\)\) return/)
    assert.match(install, /endAction\('install'\)/)
    assert.match(transcribe, /if \(!beginAction\('transcribe'\)\) return/)
    assert.match(transcribe, /endAction\('transcribe'\)/)
    assert.match(source, /onClick: install, disabled: pendingActions\.install/)
    assert.match(source, /onClick: transcribe, disabled: pendingActions\.transcribe/)
  })

  it('shares a ref lock across translate and resplit and disables both entry points', () => {
    const translateNow = block('const translateNow = async (all) => {', 'const saveFeedbackAndRetranslate = async () => {')
    const resplitNow = block('const resplitNow = async () => {', 'const libraryAction = async (payload) => {')
    assert.match(translateNow, /if \(!detail \|\| translateBusyRef\.current\) return/)
    assert.match(translateNow, /translateBusyRef\.current = true/)
    assert.match(translateNow, /translateBusyRef\.current = false/)
    assert.match(resplitNow, /if \(!detail \|\| translateBusyRef\.current\) return/)
    assert.match(resplitNow, /translateBusyRef\.current = true/)
    assert.match(resplitNow, /translateBusyRef\.current = false/)
    assert.match(source, /onClick: resplitNow, disabled: editing \|\| translateBusy/)
    assert.match(source, /onClick: \(\) => translateNow\(true\), disabled: translateBusy/)
  })

  it('guards cue save/import/review actions and disables those buttons', () => {
    assert.match(source, /onClick: saveEdits, disabled: pendingActions\.saveCues/)
    assert.match(source, /onClick: importCues, disabled: pendingActions\.importCues/)
    assert.match(source, /onClick: applyReview, disabled: !reviewBatch \|\| !reviewInput\.trim\(\) \|\| pendingActions\.applyReview/)
  })
})

describe('long-running job polling', () => {
  const waitForJob = block('async function waitForJob(jobId,', 'const label = {')
  const translateNow = block('const translateNow = async (all) => {', 'const saveFeedbackAndRetranslate = async () => {')
  const resplitNow = block('const resplitNow = async () => {', 'const libraryAction = async (payload) => {')

  it('has no fixed 30-minute tick ceiling', () => {
    assert.doesNotMatch(source, /tick < 900/)
    assert.doesNotMatch(source, /setTimeout\(resolve, 2000\)/)
    assert.match(waitForJob, /for \(;;\)/)
  })

  it('retries transient polling failures with visible callbacks', () => {
    assert.match(waitForJob, /catch \(error\) \{[\s\S]*?onTransient\([\s\S]*?continue/)
    assert.match(waitForJob, /if \(job\.status === 'done' \|\| job\.status === 'failed' \|\| job\.status === 'cancelled'\) return job/)
    assert.match(waitForJob, /status >= 400 && status < 500 && status !== 408 && status !== 429/)
    assert.match(waitForJob, /pollError: true/)
    assert.match(translateNow, /await waitForJob\(result\.jobId/)
    assert.match(translateNow, /onTransient: \(message\) =>/)
    assert.match(resplitNow, /await waitForJob\(result\.jobId/)
    assert.match(resplitNow, /onTransient: \(message\) =>/)
  })

  it('retains busy/job state while polling and keeps resplit partial-failure messaging', () => {
    assert.match(translateNow, /setTranslateJobId\(result\.jobId\)/)
    assert.match(translateNow, /finally \{[\s\S]*?translateBusyRef\.current = false[\s\S]*?setTranslateJobId\(''\)/)
    assert.doesNotMatch(resplitNow, /setTranslateJobId\(''\)/)
    assert.match(resplitNow, /info\.failed > 0/)
    assert.match(resplitNow, /智能拆分完成，但有/)
  })
})

describe('install directory draft and saved route', () => {
  const refresh = block('const refresh = useCallback(async () => {', 'useEffect(() => {')
  const commit = block('const commitInstallDir = (value) => {', 'const closeProject = () => {')
  const loadRoute = block('const loadRoute = async (dir =', 'const chooseRoute = async (value) => {')
  const chooseRoute = block('const chooseRoute = async (value) => {', 'const translateNow = async (all) => {')

  it('keeps the editable draft out of the polling effect', () => {
    assert.match(source, /const \[installDirDraft, setInstallDirDraft\] = useState\(''\)/)
    assert.match(refresh, /const requestedDir = installDir/)
    assert.doesNotMatch(refresh, /installDirDraft/)
    assert.match(commit, /if \(next === installDirRef\.current\) return/)
    assert.match(commit, /installDirRef\.current = next/)
    assert.match(commit, /setInstallDir\(next\)/)
  })

  it('commits the input only from Enter, blur, and explicit picker use', () => {
    const input = block('value: installDirDraft,', "'浏览'")
    assert.match(input, /value: installDirDraft/)
    assert.match(input, /onChange: \(event\) => setInstallDirDraft\(event\.target\.value\)/)
    assert.match(input, /onBlur: \(event\) => commitInstallDir\(event\.target\.value\)/)
    assert.match(input, /event\.key !== 'Enter'/)
    assert.match(input, /commitInstallDir\(event\.currentTarget\.value\)/)
    assert.doesNotMatch(source, /onChange: \(event\) => setInstallDir\(event\.target\.value\)/)
  })

  it('forwards the project dir when restoring the saved route and does not overwrite on error', () => {
    assert.match(loadRoute, /\/llm\/route\?dir=/)
    assert.match(chooseRoute, /if \(result\.error\) \{[\s\S]*?setNotice\('保存模型失败：' \+ result\.error\)[\s\S]*?return/)
    const errorBranch = chooseRoute.indexOf("if (result.error)")
    const optimistic = chooseRoute.indexOf('setLlmRoute((current)')
    assert.ok(errorBranch >= 0 && optimistic > errorBranch, 'route must only update after a successful POST')
  })
})
