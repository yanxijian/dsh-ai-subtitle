// Build a bilingual SRT from asr.json plus proofread cue files.
// node scripts/build_srt.js <asr.json> <out.srt> <cues_1.json> [cues_2.json ...]
import { readFileSync } from 'node:fs'
import { buildRows, cueStats, loadCues, toSrt, validateCues, writeSrt } from '../src/cues.js'

const [asrPath, outPath, ...cuePaths] = process.argv.slice(2)
if (!asrPath || !outPath || cuePaths.length === 0) {
  console.error('usage: node scripts/build_srt.js <asr.json> <out.srt> <cues...json>')
  process.exit(2)
}

const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
const fragments = asr.fragments
const cues = loadCues(cuePaths)
const check = validateCues(cues, fragments.length)
if (!check.ok) {
  console.error('cue coverage failed:')
  for (const error of check.errors) console.error('  -', error)
  process.exit(1)
}

const rows = buildRows(fragments, cues, { minDuration: 1.2 })
const stats = cueStats(rows)
writeSrt(outPath, rows)
console.log(JSON.stringify({ out: outPath, ...stats }, null, 2))
