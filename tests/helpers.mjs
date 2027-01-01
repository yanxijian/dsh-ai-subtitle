import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Create a project folder from synthetic fragments and cues. */
export function projectFixture({ name = 'project', fragments = [], cues, glossary } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-subtitle-test-'))
  const projects = join(root, 'projects')
  const dir = join(projects, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'asr.json'), JSON.stringify({ fragments }, null, 1), 'utf8')
  if (cues !== undefined) writeFileSync(join(dir, 'cues.json'), JSON.stringify(cues, null, 1), 'utf8')
  if (glossary !== undefined) writeFileSync(join(dir, 'glossary.json'), JSON.stringify(glossary, null, 2), 'utf8')
  return {
    root,
    projects,
    dir,
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Equal-length synthetic fragments with predictable times and simple words. */
export function fragmentsFor(count, secondsEach = 1) {
  return Array.from({ length: count }, (_, index) => ({
    start: index * secondsEach,
    end: (index + 1) * secondsEach,
    text: '発話' + (index + 1),
  }))
}

/** A minimal DSH model context that streams one fixed answer per call. */
export function fakeModel(reply) {
  const calls = []
  const ctx = {
    llm: {
      listProviders() {
        return [{ id: 'synthetic-account', name: 'Synthetic Account' }]
      },
      async listModels() {
        return [{ id: 'synthetic-model' }]
      },
      async resolveModelInfo() {
        return {}
      },
      stream(request) {
        calls.push(request)
        const answer = typeof reply === 'function' ? reply(request, calls.length) : reply
        return (async function* () {
          yield { type: 'text-delta', text: String(answer) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  return { ctx, calls }
}
