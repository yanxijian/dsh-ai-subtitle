import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Runtime } from './src/runtime.js'
import { registerApi } from './src/api.js'
import { cancelAll, getJob, listJobs, waitJob, describeJob } from './src/jobs.js'
import { buildRows, cueStats, loadCues, validateCues, writeSrt } from './src/cues.js'

export const name = 'dsh-ai-subtitle'
export const inject = ['tools']

const runtimes = new Map()

function runtimeFor(installDir) {
  const key = installDir || ''
  if (!runtimes.has(key)) runtimes.set(key, new Runtime(installDir))
  return runtimes.get(key)
}

const text = (value) => [{ type: 'text', text: value }]

export function apply(ctx, config = {}) {
  const baseRuntime = runtimeFor(config.installDir)

  // Unloading the plugin must not leave ffmpeg or the worker running.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => cancelAll('插件已卸载，任务取消'))
  }

  // The sidebar panel talks to the Host over these local JSON routes. The
  // plugin still works without a web server (headless profiles just skip it).
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => registerApi(scoped, runtimeFor))
  })

  ctx.tools.register(defineTool({
    name: 'subtitle_status',
    description:
      'Report the subtitle runtime: install directory, whether ffmpeg / Python / venv / PyTorch / Whisper model are present, and the state of recent jobs. Call this first before installing or transcribing.',
    parameters: {
      installDir: { type: 'string', description: 'Runtime directory to inspect; defaults to the configured directory (LOCALAPPDATA\\DshSubtitle).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const rt = args.installDir ? runtimeFor(args.installDir) : baseRuntime
      return [rt.statusText(), '', 'Recent jobs:', ...listJobs().map(describeJob)].join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_install',
    description:
      'Install or repair the local subtitle runtime inside the chosen directory: static ffmpeg, a managed CPython 3.12, a virtual environment, PyTorch (CUDA 12.8 build) and transformers, choosing the fastest measured download source. Returns a job id immediately; poll it with subtitle_job.',
    parameters: {
      installDir: { type: 'string', description: 'Directory that will hold ffmpeg, Python, venv and model caches. Defaults to LOCALAPPDATA\\DshSubtitle.' },
      withModel: { type: 'boolean', description: 'Also download the default Whisper model (~1.6 GB) during installation instead of on the first transcription.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const rt = runtimeFor(args.installDir)
      const job = rt.install({ withModel: args.withModel })
      return `install job started: ${job.id}\nroot: ${rt.root}\nPoll with subtitle_job { id: "${job.id}" }.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_transcribe',
    description:
      'Transcribe a Japanese video or audio file into timestamped fragments (asr.json). An energy VAD decides the speech regions, so each fragment is one utterance with start/end seconds. Returns a job id immediately; poll it with subtitle_job.',
    parameters: {
      media: { type: 'string', required: true, description: 'Absolute path to the video or audio file.' },
      installDir: { type: 'string', description: 'Runtime directory to use; defaults to the configured directory.' },
      model: { type: 'string', description: 'Whisper model id or local path. Defaults to the configured model.' },
      language: { type: 'string', description: 'Source language hint. Defaults to "ja".' },
      device: { type: 'string', description: '"cuda" (default) or "cpu". Falls back to CPU automatically when CUDA fails.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const rt = runtimeFor(args.installDir)
      const job = rt.transcribe({
        media: args.media,
        model: args.model,
        language: args.language,
        device: args.device,
      })
      return `transcribe job started: ${job.id}\nproject: ${job.projectDir}\nPoll with subtitle_job { id: "${job.id}", waitSeconds: 60 }.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_job',
    description:
      'Read job progress and results: installation steps or transcription output. With waitSeconds it blocks up to that long, so short waits beat polling in a loop.',
    parameters: {
      id: { type: 'string', required: true, description: 'Job id returned by subtitle_install or subtitle_transcribe.' },
      waitSeconds: { type: 'number', description: 'Seconds to wait for completion before reporting. Defaults to 0 (report now).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const waitMs = Math.max(0, Math.min(600, Number(args.waitSeconds) || 0)) * 1000
      const job = waitMs > 0 ? await waitJob(args.id, waitMs) : getJob(args.id)
      if (!job) return `unknown job: ${args.id}`
      return describeJob(job)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_export',
    description:
      'Build a bilingual SRT from a project asr.json plus cue JSON files, validating that every fragment is covered exactly once. Cue files are arrays of {"from","to","jp","zh"} where from/to are 1-based fragment indices; an optional start/end pair in seconds pins a cue to manual timing.',
    parameters: {
      asr: { type: 'string', required: true, description: 'Absolute path to asr.json produced by subtitle_transcribe.' },
      cues: { type: 'string', required: true, description: 'Comma-separated absolute paths of cue JSON files, in order.' },
      out: { type: 'string', description: 'Output .srt path. Defaults to the asr.json directory.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const asrPath = resolve(args.asr)
      if (!existsSync(asrPath)) throw new Error(`asr.json not found: ${asrPath}`)
      const cuePaths = String(args.cues).split(',').map((value) => resolve(value.trim())).filter(Boolean)
      for (const path of cuePaths) if (!existsSync(path)) throw new Error(`cue file not found: ${path}`)
      const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
      const cues = loadCues(cuePaths)
      const check = validateCues(cues, asr.fragments.length)
      if (!check.ok) return ['cue coverage failed:', ...check.errors.map((line) => '  - ' + line)].join('\n')
      const rows = buildRows(asr.fragments, cues, { minDuration: 1.2, maxDuration: 9 })
      const outPath = args.out ? resolve(args.out) : join(asrPath, '..', 'subtitles.srt')
      writeSrt(outPath, rows)
      return JSON.stringify({ out: outPath, ...cueStats(rows) }, null, 1)
    },
  }))
}
