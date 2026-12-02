/**
 * Guards against the class of bug we hit twice: an edit that silently deletes a
 * declaration the rest of the bundle still references (the page then renders a
 * bare "x is not defined" and the panel goes blank).
 *
 * Usage: node scripts/check-client.mjs [--write]
 *   --write  regenerate the symbol snapshot from the current client.js
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const clientPath = join(root, 'client.js')
const snapshotPath = join(here, 'client-symbols.json')

const source = readFileSync(clientPath, 'utf8')

const PATTERNS = [
  /^ {4}const ([A-Za-z_$][\w$]*)\s*=/gm,
  /^ {4}function ([A-Za-z_$][\w$]*)/gm,
  /^ {4}class ([A-Za-z_$][\w$]*)/gm,
  /^ {4}const \[([A-Za-z_$][\w$]*)/gm,
]

function declarations(text) {
  const names = new Set()
  for (const pattern of PATTERNS) for (const match of text.matchAll(pattern)) names.add(match[1])
  return [...names].sort()
}

// The panel header shows BUILD; a client.js edit that keeps the old tag makes the
// running version impossible to identify, which already cost one debugging round.
const buildMatch = source.match(/const BUILD = '([^']+)'/)
if (buildMatch) {
  const build = buildMatch[1]
  const previous = spawnSync('git', ['show', 'HEAD:client.js'], { encoding: 'utf8' })
  const changed = spawnSync('git', ['diff', '--name-only', 'HEAD', '--', 'client.js'], { encoding: 'utf8' })
  if (previous.status === 0) {
    const oldBuild = (previous.stdout.match(/const BUILD = '([^']+)'/) || [])[1]
    const dirty = (changed.stdout || '').trim().length > 0
    if (dirty && oldBuild === build) {
      console.error(`BUILD must change when client.js changes: still \`${build}\``)
      process.exitCode = 1
    }
  }
}

const check = spawnSync(process.execPath, ['--check', clientPath], { encoding: 'utf8' })
if (check.status !== 0) {
  console.error('client.js has a syntax error:\n' + (check.stderr || ''))
  process.exit(1)
}

const symbols = declarations(source)

if (process.argv.includes('--write') || !existsSync(snapshotPath)) {
  writeFileSync(snapshotPath, JSON.stringify({ symbols }, null, 2) + '\n', 'utf8')
  console.log(`snapshot written: ${symbols.length} symbols`)
  process.exit(0)
}

const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
const missing = snapshot.symbols.filter((name) => !symbols.includes(name))
if (missing.length > 0) {
  console.error('client.js lost these declarations: ' + missing.join(', '))
  process.exit(1)
}
console.log(`client.js ok: ${symbols.length} declarations, snapshot satisfied`)
