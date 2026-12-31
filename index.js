import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from './src/atomic.js'
import { Runtime } from './src/runtime.js'
import { registerApi } from './src/api.js'
import { cancelAll, getJob, listJobs, waitJob, describeJob, startJob } from './src/jobs.js'
import { rememberMedia } from './src/recent.js'
import { loadHints } from './src/hints.js'
import { resolveRoute, summarizeProject, translateBatch, translateRemaining } from './src/llm.js'
import { loadOverview, overviewMarkdown, overviewPath } from './src/overview.js'
import { applyAuditReview, loadAudit, loadAuditReview, markAuditDecision, reviewAudit } from './src/audit.js'
import { resplitAll } from './src/resplit.js'
import { cuesFingerprint } from './src/revisions.js'
import { buildRows, cueStats, loadCues, mergeShortCues, splitLongCues, trimQuietCues, validateCues, writeSrt } from './src/cues.js'
import {
  applyBatch,
  formatApply,
  formatReport,
  formatStatus,
  nextBatch,
  planBatches,
  renderBatch,
  reviewReport,
  reviewStatus,
  loadProject,
} from './src/review.js'
import {
  fetchGlossaryText,
  fromCsv,
  glossaryPath,
  loadGlossary,
  mergeGlossary,
  saveGlossary,
  toCsv,
} from './src/glossary.js'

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

  // The panel and the tools call the session's model through ctx.llm; a scoped
  // context is the only way to reach it, so keep it for both entry points.
  let llmCtx = null
  ctx.inject(['llm'], (scoped) => {
    scoped.effect(() => {
      llmCtx = scoped
      return () => {
        llmCtx = null
      }
    })
  })
  const modelContext = () => {
    if (!llmCtx) throw new Error('模型服务不可用：请先在 DSH 设置里配置模型')
    return llmCtx
  }

  // The panel routes must not be reachable from another origin, so the API
  // defers to the Host's connection admission when the composition provides it.
  let connectionCtx = null
  ctx.inject(['connection'], (scoped) => {
    scoped.effect(() => {
      connectionCtx = scoped
      return () => {
        connectionCtx = null
      }
    })
  })
  const connectionService = () => (connectionCtx ? connectionCtx.connection : undefined)

  // The sidebar panel talks to the Host over these local JSON routes. The
  // plugin still works without a web server (headless profiles just skip it).
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => registerApi(scoped, runtimeFor, modelContext, connectionService))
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
      autoCleanup: { type: 'boolean', description: 'Apply conservative rollback merging and short hallucination cleanup (default true). Set false to keep raw fragments.' },
      strongIsolation: { type: 'boolean', description: 'Also apply the stricter C/D short-response cleanup rules when autoCleanup is on (default true). Set false to keep only the A/B rules.' },
      speakerCheck: { type: 'boolean', description: 'Run advisory speaker-change screening and store candidates (default true).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const rt = runtimeFor(args.installDir)
      rememberMedia(rt, resolve(args.media))
      const job = rt.transcribe({
        media: args.media,
        model: args.model,
        language: args.language,
        device: args.device,
        autoCleanup: args.autoCleanup,
        strongIsolation: args.strongIsolation,
        speakerCheck: args.speakerCheck,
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
      const projectDir = dirname(asrPath)
      let srtName = 'subtitles.srt'
      try {
        const meta = JSON.parse(readFileSync(join(projectDir, 'meta.json'), 'utf8'))
        if (meta && typeof meta.media === 'string' && meta.media) srtName = basename(meta.media, extname(meta.media)) + '.srt'
      } catch {
        // no meta.json: keep the legacy name
      }
      const outPath = args.out ? resolve(args.out) : join(projectDir, srtName)
      writeSrt(outPath, rows)
      return JSON.stringify({ out: outPath, ...cueStats(rows) }, null, 1)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_review',
    description:
      'Batch workflow for bilingual cues. "overview" asks the model to read the whole transcript and save a whole-program context summary; "audit" detects low-density/uncovered speech, re-listens suspicious spans, asks the model to review candidates with the overview, and can apply only confirmed transcript fixes before cues exist; "translate" translates a batch (or every remaining batch as a background job), using glossary.json, saved feedback and the overview, and proofreading automatically creates the overview first when missing; "status"/"next"/"report" inspect progress; "apply" writes manually produced lines back with coverage and glossary validation; "feedback" records notes that steer the next translation.',
    parameters: {
      project: { type: 'string', required: true, description: 'Absolute path of the project directory (contains asr.json and cues.json).' },
      action: { type: 'string', required: true, description: 'One of "overview", "audit", "status", "next", "apply", "report", "translate", "feedback", "merge", "split", "resplit".' },
      batch: { type: 'string', description: 'Batch id such as "61-120". Required for apply; optional for next to re-open a specific batch.' },
      lines: { type: 'string', description: 'For apply: the returned lines, one per cue, formatted "from-to|jp|zh".' },
      glossary: { type: 'string', description: 'Path to glossary.json; defaults to <project>/glossary.json.' },
      allowEmpty: { type: 'boolean', description: 'Accept empty Chinese text, for music or sound effects.' },
      concurrency: { type: 'number', description: 'For translate all: how many batches to run at once (default 1, sequential).' },
      all: { type: 'boolean', description: 'For translate: translate every remaining batch as a background job.' },
      note: { type: 'string', description: 'For feedback: the note to attach to a batch or one cue.' },
      range: { type: 'string', description: 'For feedback: a cue range such as "12-12"; omit for a batch-wide note.' },
      provider: { type: 'string', description: 'Model provider route; defaults to the first configured one.' },
      model: { type: 'string', description: 'Model id; defaults to the first model the provider lists.' },
      proofread: { type: 'boolean', description: 'For translate: also correct Japanese ASR errors before translating.' },
      overview: { type: 'boolean', description: 'For translate: use the whole-program overview context (default true). Set false for a comparison without whole-program reading.' },
      refresh: { type: 'boolean', description: 'For overview: regenerate even when a saved whole-program overview already exists.' },
      apply: { type: 'boolean', description: 'For audit: apply replace/insert items from the review to raw asr.json (before cues exist).' },
      minConfidence: { type: 'string', description: 'For audit apply: minimum confidence to apply (high, medium or low; default high).' },
      maxSuspects: { type: 'number', description: 'For audit: how many suspicious spans to re-listen and review (default 24, max 60). Selection is spread across the whole program by missing-text priority.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const project = resolve(args.project)
      if (!existsSync(project)) throw new Error(`project directory not found: ${project}`)
      const options = { batch: args.batch, glossary: args.glossary, allowEmpty: Boolean(args.allowEmpty) }

      if (args.action === 'overview') {
        const existing = loadOverview(project)
        if (existing && !args.refresh) {
          return `overview already exists (${overviewPath(project)}); pass refresh:true to read the program again\n\n` + overviewMarkdown(existing)
        }
        const result = await summarizeProject(modelContext(), project, {
          provider: args.provider,
          model: args.model,
          refresh: Boolean(args.refresh),
        })
        return `overview written: ${result.path}\nmodel: ${result.route.provider}/${result.route.model}\n\n` + overviewMarkdown(result.overview)
      }

      if (args.action === 'audit') {
        if (!existsSync(join(project, 'asr.json'))) throw new Error('项目里没有识别结果（asr.json）')
        const existingAudit = loadAudit(project)
        const maxSuspects = Math.max(1, Math.min(60, Number(args.maxSuspects) || (existingAudit && existingAudit.suspects.length) || 24))
        let audit = args.refresh ? null : existingAudit
        let forceAuditRefresh = Boolean(args.refresh)
        if (audit && args.maxSuspects !== undefined) {
          const available = Number(audit.stats && (audit.stats.available ?? audit.stats.total))
          const allAvailableAudited = Number.isFinite(available) && audit.suspects.length >= available
          if (audit.suspects.length < maxSuspects && !allAvailableAudited) {
            audit = null
            forceAuditRefresh = true
          }
        }
        if (!audit) {
          await baseRuntime.auditCandidates(project, {
            // args.model is the LLM route; the re-listen must use the ASR model.
            model: baseRuntime.modelName,
            maxSuspects,
          })
          audit = loadAudit(project)
          forceAuditRefresh = true
        }
        if (!audit) throw new Error('识别复核没有生成 recognition-audit.json')
        let review = forceAuditRefresh ? null : loadAuditReview(project)
        let reviewResult = null
        if (!review) {
          reviewResult = await reviewAudit(modelContext(), project, {
            provider: args.provider,
            model: args.model,
          })
          review = reviewResult.review
        }
        const lines = [
          `audit: ${audit.suspects.length} suspect span(s) · ${audit.stats ? audit.stats.with_candidates : 0} with candidates`,
          `review: ${review ? review.items.length : 0} item(s)` + (review && review.route ? ` · ${review.route.provider}/${review.route.model}` : ''),
        ]
        if (review) {
          const counts = {}
          for (const item of review.items) counts[item.action] = (counts[item.action] || 0) + 1
          lines.push('actions: ' + Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(', '))
          for (const item of review.items) {
            if (item.action === 'keep') continue
            lines.push(`- ${item.id} ${item.action} [${item.confidence}] ${item.jp || '(no text)'}${item.zh ? ' => ' + item.zh : ''}`)
            if (item.reason) lines.push(`  ${item.reason}`)
          }
        }
        if (args.apply) {
          const result = applyAuditReview(project, review, {
            minConfidence: args.minConfidence || 'high',
          })
          for (const item of result.applied) markAuditDecision(project, item.id, 'accepted')
          lines.push(`applied: ${result.total} transcript fix(es)` + (result.applied.length ? ': ' + result.applied.map((item) => item.id).join(', ') : ''))
          if (result.skipped && result.skipped.length) {
            lines.push(`skipped: ${result.skipped.length} item(s): ` + result.skipped.map((item) => `${item.id} (${item.reason})`).join('; '))
          }
        } else {
          lines.push('not applied (pass apply:true to modify raw asr.json)')
        }
        return lines.join('\n')
      }

      if (args.action === 'status') return formatStatus(reviewStatus(project, options))
      if (args.action === 'report') return formatReport(reviewReport(project, options))
      if (args.action === 'next') {
        const { cues, fragments } = loadProject(project)
        const batches = planBatches(fragments, cues, options)
        const batch = args.batch ? batches.find((item) => item.id === args.batch) : nextBatch(batches, cues)
        if (!batch) return '(none) every batch is already translated'
        const glossary = loadGlossary(args.glossary || glossaryPath(project))
        return renderBatch(batch, fragments, cues, glossary, loadHints(project))
      }
      if (args.action === 'apply') {
        if (!args.batch) throw new Error('apply needs a batch id, for example "61-120"')
        if (!args.lines) throw new Error('apply needs the returned lines')
        return formatApply(applyBatch(project, options))
      }
      if (args.action === 'merge') {
        const asrPath = join(project, 'asr.json')
        const cuesPath = join(project, 'cues.json')
        if (!existsSync(cuesPath)) throw new Error('还没有字幕内容，请先翻译')
        const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
        const cues = JSON.parse(readFileSync(cuesPath, 'utf8'))
        const result = mergeShortCues(cues, asr.fragments)
        const trimmed = trimQuietCues(result.cues, asr.fragments)
        result.cues = trimmed.cues
        const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
        if (!check.ok) throw new Error('合并后字幕不连续：' + check.errors.slice(0, 3).join('；'))
        writeJsonAtomic(cuesPath, result.cues, { indent: 1, backups: 3 })
        return `merged ${result.merged} pair(s): ${cues.length} cues -> ${result.cues.length} cues`
      }
      if (args.action === 'split') {
        const asrPath = join(project, 'asr.json')
        const cuesPath = join(project, 'cues.json')
        if (!existsSync(cuesPath)) throw new Error('还没有字幕内容，请先翻译')
        const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
        const cues = JSON.parse(readFileSync(cuesPath, 'utf8'))
        const result = splitLongCues(cues, asr.fragments)
        const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
        if (!check.ok) throw new Error('拆分后字幕不连续：' + check.errors.slice(0, 3).join('；'))
        writeJsonAtomic(cuesPath, result.cues, { indent: 1, backups: 3 })
        return `split ${result.split} long cue(s): ${cues.length} cues -> ${result.cues.length} cues`
      }
      if (args.action === 'resplit') {
        const asrPath = join(project, 'asr.json')
        const cuesPath = join(project, 'cues.json')
        if (!existsSync(cuesPath)) throw new Error('还没有字幕内容，请先翻译')
        const job = startJob('resplit', `智能拆分 ${args.project}`, async (current) => {
          const asr = JSON.parse(readFileSync(asrPath, 'utf8'))
          const cues = JSON.parse(readFileSync(cuesPath, 'utf8'))
          const baseRevision = cuesFingerprint(cues)
          const route = await resolveRoute(modelContext(), {
            provider: args.provider,
            model: args.model,
            projectDir: project,
          })
          const speakerChanges = asr.diagnostics && asr.diagnostics.cleanup
            ? asr.diagnostics.cleanup.speakerChanges
            : []
          const result = await resplitAll(modelContext(), cues, asr.fragments, {
            route,
            speakerChanges: Array.isArray(speakerChanges) ? speakerChanges : [],
            signal: current.signal,
            onProgress: (done, total) => current.report(total ? (done / total) * 100 : 0, 'resplit', `第 ${done}/${total} 条`),
          })
          if (current.signal.aborted) throw new Error('已取消')
          const check = validateCues(result.cues, asr.fragments.length, { requireFull: false })
          if (!check.ok) throw new Error('拆分后字幕不连续：' + check.errors.slice(0, 3).join('；'))
          const latest = JSON.parse(readFileSync(cuesPath, 'utf8'))
          if (!Array.isArray(latest) || cuesFingerprint(latest) !== baseRevision) {
            throw new Error('字幕在处理期间已被修改，已取消写回；请重新打开项目后再试')
          }
          writeJsonAtomic(cuesPath, result.cues, { indent: 1, backups: 3 })
          return { split: result.split, failed: result.failed, cues: result.cues.length, lastError: result.lastError, revision: cuesFingerprint(result.cues) }
        }, { projectDir: project })
        return `resplit job started: ${job.id}\nPoll with subtitle_job { id: "${job.id}", waitSeconds: 60 }.`
      }
      if (args.action === 'translate') {
        const routeOptions = { provider: args.provider, model: args.model }
        if (args.all) {
          const before = reviewStatus(project)
          const job = startJob('translate', `翻译 ${args.project}`, async (current) => {
            const baseline = args.proofread ? 10 : 0
            const result = await translateRemaining(modelContext(), project, {
              concurrency: Number(args.concurrency) || 1,
              projectDir: project,
              ...routeOptions,
              mode: args.proofread ? 'proofread' : 'translate',
              overview: args.overview === false ? false : undefined,
              signal: current.signal,
              onOverview: (pct, message) => current.report(Math.min(baseline, pct * 0.1), 'overview', message),
              onProgress: (count, batch) => current.report(
                before.remaining ? baseline + (100 - baseline) * (count / before.remaining) : 50,
                'translate',
                `批次 ${batch}`,
              ),
            })
            return { batches: result.batches, route: result.route, remaining: reviewStatus(project).remaining }
          }, { projectDir: project })
          return `translate job started: ${job.id}\nremaining batches: ${before.remaining}\nPoll with subtitle_job { id: "${job.id}", waitSeconds: 60 }.`
        }
        const result = await translateBatch(modelContext(), project, {
          ...routeOptions,
          batch: args.batch,
          mode: args.proofread ? 'proofread' : 'translate',
          overview: args.overview === false ? false : undefined,
        })
        if (result.done) return result.message
        return formatApply(result) + `\nmodel: ${result.route}`
      }
      if (args.action === 'feedback') {
        if (args.note) {
          if (!args.batch) throw new Error('feedback needs a batch id')
          const entry = saveFeedback(project, { batch: args.batch, range: args.range, note: args.note })
          return `saved feedback for batch ${entry.batch}${entry.range ? ' cue ' + entry.range : ''}: ${entry.note}`
        }
        const { cues, fragments } = loadProject(project)
        const batches = planBatches(fragments, cues)
        const batchId = args.batch || (batches[0] && batches[0].id)
        const notes = batchId ? feedbackForBatch(project, batchId) : []
        const all = loadFeedback(project).items
        const lines = [`feedback items: ${all.length}`]
        for (const item of all) lines.push(`  ${item.batch}${item.range ? ' cue ' + item.range : ''}: ${item.note}`)
        if (batchId) lines.push('', `batch ${batchId} notes:`, ...(notes.length ? notes.map((note) => '  ' + note) : ['  (none)']))
        return lines.join('\n')
      }
      throw new Error(`unknown action ${args.action}; use status, next, apply or report`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subtitle_glossary',
    description:
      'Read, export or import the project glossary. "show" lists the current entries, "export" writes a CSV table (type,jp,zh,note) that can be edited in a spreadsheet or an online document, and "import" reads that table back from a file or an http(s) URL and merges it into glossary.json.',
    parameters: {
      project: { type: 'string', required: true, description: 'Absolute path of the project directory.' },
      action: { type: 'string', required: true, description: 'One of "show", "export", "import".' },
      path: { type: 'string', description: 'CSV file to write (export) or read (import). Defaults to <project>/glossary.csv.' },
      from: { type: 'string', description: 'For import: an http(s) URL of the published CSV, instead of a local file.' },
      merge: { type: 'boolean', description: 'For import: merge into the current glossary (default) instead of replacing it.' },
      glossary: { type: 'string', description: 'Path to glossary.json; defaults to <project>/glossary.json.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args) {
      const project = resolve(args.project)
      if (!existsSync(project)) throw new Error(`project directory not found: ${project}`)
      const glossaryFile = args.glossary || glossaryPath(project)
      const csvFile = args.path ? resolve(args.path) : join(project, 'glossary.csv')

      if (args.action === 'show') {
        const glossary = loadGlossary(glossaryFile)
        if (!glossary.exists) return `no glossary.json at ${glossaryFile}; export or import a table to create one`
        const lines = [
          `glossary: ${glossaryFile}`,
          `terms: ${glossary.terms.length} · corrections: ${glossary.corrections.length} · strict: ${glossary.strict}`,
        ]
        for (const term of glossary.terms.slice(0, 30)) lines.push(`  ${term.jp} → ${term.zh}${term.kind ? ` (${term.kind})` : ''}`)
        for (const rule of glossary.corrections.slice(0, 30)) lines.push(`  ${rule.from} ⇒ ${rule.to}${rule.reason ? ` (${rule.reason})` : ''}`)
        if (glossary.errors.length > 0) lines.push('errors: ' + glossary.errors.join('; '))
        return lines.join('\n')
      }

      if (args.action === 'export') {
        const glossary = loadGlossary(glossaryFile)
        const csv = toCsv(glossary)
        writeTextAtomic(csvFile, csv, { backups: 1 })
        const rows = glossary.terms.length + glossary.corrections.length
        return `wrote ${rows} row(s) to ${csvFile} (${glossary.terms.length} terms, ${glossary.corrections.length} corrections)`
      }

      if (args.action === 'import') {
        const text = args.from
          ? await fetchGlossaryText(args.from)
          : readFileSync(args.path ? resolve(args.path) : csvFile, 'utf8')
        const parsed = fromCsv(text)
        const existing = loadGlossary(glossaryFile)
        const merged = mergeGlossary(existing, parsed, { merge: args.merge !== false })
        saveGlossary(glossaryFile, merged.glossary)
        const lines = [
          `imported ${parsed.terms.length} term(s) and ${parsed.corrections.length} correction(s) from ${args.from || args.path || csvFile}`,
          `added ${merged.summary.added}, updated ${merged.summary.updated}, total ${merged.summary.total} (${merged.summary.merged ? 'merged' : 'replaced'})`,
        ]
        if (parsed.errors.length > 0) lines.push('skipped lines: ' + parsed.errors.slice(0, 10).join('; '))
        return lines.join('\n')
      }

      throw new Error(`unknown action ${args.action}; use show, export or import`)
    },
  }))
}
