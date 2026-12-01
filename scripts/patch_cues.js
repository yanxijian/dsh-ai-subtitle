// Deterministic cleanup on top of the LLM proofreading result.
// node scripts/patch_cues.js <out.json> <patch.json> <cues...json>
//
// patch.json format:
// {
//   "dropThrough": 15,                       // drop cues that only cover the first N fragments
//   "splits": { "16-16": [ {from,to,jp,zh}, ... ] },
//   "replace": [ { "field": "jp" | "zh", "from": "…", "to": "…" } ]
// }
// Keeping the data in a separate file keeps project-specific text out of the code.
import { readFileSync, writeFileSync } from 'node:fs'

const [outPath, patchPath, ...paths] = process.argv.slice(2)
if (!outPath || !patchPath || paths.length === 0) {
  console.error('usage: node scripts/patch_cues.js <out.json> <patch.json> <cues...json>')
  process.exit(2)
}

const patch = JSON.parse(readFileSync(patchPath, 'utf8'))
let cues = []
for (const path of paths) cues = cues.concat(JSON.parse(readFileSync(path, 'utf8')))

if (Number.isInteger(patch.dropThrough) && patch.dropThrough > 0) {
  cues = cues.filter((cue) => Number(cue.to) > patch.dropThrough)
}

const splits = new Map(Object.entries(patch.splits || {}))
const result = []
for (const cue of cues) {
  const key = `${cue.from}-${cue.to}`
  const replacement = splits.get(key)
  if (replacement) {
    result.push(...replacement)
    splits.delete(key)
  } else {
    result.push(cue)
  }
}

let changed = 0
for (const rule of patch.replace || []) {
  const field = rule.field === 'zh' ? 'zh' : 'jp'
  for (const cue of result) {
    if (typeof cue[field] === 'string' && cue[field].includes(rule.from)) {
      cue[field] = cue[field].split(rule.from).join(rule.to)
      changed += 1
    }
  }
}

console.log('cues:', result.length, 'unused splits:', [...splits.keys()], 'text fixes:', changed)
writeFileSync(outPath, JSON.stringify(result, null, 1), 'utf8')
