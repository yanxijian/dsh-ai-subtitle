import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

function importedNames() {
  const names = new Set()
  for (const match of source.matchAll(/import\s*(?:[^'{]*\{([^}]+)\}|([A-Za-z_$][\w$]*))\s*from/g)) {
    if (match[1]) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()
        if (name) names.add(name)
      }
    } else if (match[2]) {
      names.add(match[2])
    }
  }
  return names
}

describe('index.js tool wiring', () => {
  const names = importedNames()

  it('imports every module-level helper the tools call', () => {
    for (const name of ['translateBatch', 'translateRemaining', 'startJob', 'rememberMedia', 'loadHints', 'registerApi', 'Runtime']) {
      assert.ok(names.has(name), `${name} is used by a tool but never imported`)
    }
  })
})
