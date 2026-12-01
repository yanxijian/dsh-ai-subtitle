// QA the proofread cues against the ASR fragments.
// node scripts/qa_cues.js <asr.json> <cues...json>
import { readFileSync } from 'node:fs'
import { loadCues, validateCues, buildRows, cueStats } from '../src/cues.js'

const [asrPath, ...cuePaths] = process.argv.slice(2)
const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
const fragments = asr.fragments
const cues = loadCues(cuePaths)

const check = validateCues(cues, fragments.length)
console.log('coverage:', check.ok ? 'OK' : 'FAILED')
for (const error of check.errors) console.log('  -', error)

const rows = buildRows(fragments, cues, { minDuration: 1.2 })
console.log('stats:', JSON.stringify(cueStats(rows)))

const strip = (text) => text.replace(/[\s、。？！「」]/g, '')
const problems = []
cues.forEach((cue, index) => {
  const raw = fragments
    .slice(cue.from - 1, cue.to)
    .map((fragment) => fragment.text)
    .join('')
  const rawChars = strip(raw).length
  const jpChars = strip(cue.jp).length
  if (rawChars > 0 && jpChars / rawChars < 0.72) {
    problems.push(`[${index + 1}] ${cue.from}-${cue.to} text shrank ${rawChars}→${jpChars}: ${cue.jp.slice(0, 40)}`)
  }
  if (cue.jp.length > 48) problems.push(`[${index + 1}] ${cue.from}-${cue.to} jp too long (${cue.jp.length})`)
  if (!cue.zh || !cue.zh.trim()) problems.push(`[${index + 1}] ${cue.from}-${cue.to} empty zh`)
})
rows.forEach((row, index) => {
  const seconds = (row.end - row.start) / 1000
  if (seconds > 9.2) problems.push(`[${index + 1}] ${seconds.toFixed(1)}s long cue: ${row.jp.slice(0, 30)}`)
})

const allZh = cues.map((cue) => cue.zh).join('')
console.log('zh kana leaks:', (allZh.match(/[\u3040-\u30ff]/g) || []).length)

console.log('problems:', problems.length)
for (const problem of problems.slice(0, 25)) console.log('  ', problem)
