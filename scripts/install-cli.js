// Standalone entry point for the runtime installer, used before the plugin reloads
// or when running outside DSH: node scripts/install-cli.js [root] [--with-model]
import { DEFAULT_MODEL, installRuntime } from '../src/installer.js'
import { ensureDirs, layout, resolveDefaultRoot } from '../src/paths.js'

const args = process.argv.slice(2)
const explicit = args.find((value) => !value.startsWith('--'))
const withModel = args.includes('--with-model')
const L = layout(explicit || resolveDefaultRoot())
ensureDirs(L)

const stamp = () => new Date().toISOString().slice(11, 19)
let last = -1
const job = {
  note: (line) => console.log(`[${stamp()}] ${line}`),
  report: (pct, phase, msg) => {
    const rounded = Math.round(pct)
    if (rounded === last) return
    last = rounded
    console.log(`[${stamp()}] ${String(rounded).padStart(3)}% ${phase} ${msg || ''}`)
  },
}

console.log(`root: ${L.root}`)
console.log(`withModel: ${withModel}`)
try {
  const result = await installRuntime(L, { withModel, model: DEFAULT_MODEL }, job)
  console.log(`RESULT: ${result}`)
} catch (error) {
  console.error(`INSTALL FAILED: ${String((error && error.message) || error)}`)
  if (job.logFile) console.error(`install log: ${job.logFile}`)
  process.exitCode = 1
}
