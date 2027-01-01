import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { registerApi } from '../src/api.js'
import { getJob } from '../src/jobs.js'
import { buildWavHeader, parseWav } from '../src/clips.js'
import { fakeModel, fragmentsFor, projectFixture } from './helpers.mjs'

/** Wire the real route handler to tiny in-memory request/response objects. */
function apiHarness({ runtimeRoot, projectRoot, modelContext }) {
  let handler
  registerApi(
    { webServer: { register(route) { handler = route.handler; return () => {} } } },
    () => ({ root: runtimeRoot, projectRoot }),
    () => modelContext,
    () => undefined,
  )
  return async (method, path, body, extraHeaders = {}) => {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    request.method = method
    request.url = '/dsh-ai-subtitle/api' + path
    request.headers = { host: '127.0.0.1:9', ...extraHeaders }
    let timer
    try {
      return await Promise.race([
        new Promise((resolve, reject) => {
          const response = {
            writeHead(status, headers) {
              this.status = status
              this.headers = headers || {}
            },
            end(content) {
              const raw = Buffer.isBuffer(content) ? content : Buffer.from(String(content || ''), 'utf8')
              const text = raw.toString('utf8')
              let parsed
              try { parsed = JSON.parse(text) } catch { parsed = null }
              resolve({ status: this.status, body: parsed, text, raw, headers: this.headers || {} })
            },
          }
          Promise.resolve(handler(request, response)).catch(reject)
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`route timed out: ${method} ${path}`)), 3000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}

describe('subtitle panel routes', () => {
  it('answers the quality-report route instead of throwing a ReferenceError', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '译文一' },
        { from: 2, to: 2, jp: '発話2', zh: '译文二' },
      ],
    })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const response = await call('GET', '/quality?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(response.status, 200, response.text)
      assert.equal(response.body.error, undefined)
      assert.equal(response.body.total, 0)
    } finally {
      fixture.cleanup()
    }
  })

  it('does not wait for a second body read on merge and split routes', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [
        { from: 1, to: 1, jp: 'あいう', zh: '啊' },
        { from: 2, to: 2, jp: 'えお', zh: '诶' },
      ],
    })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const merged = await call('POST', '/review/merge', { dir: fixture.dir })
      assert.equal(merged.status, 200, merged.text)
      assert.equal(merged.body.ok, true)
      const split = await call('POST', '/review/split', { dir: fixture.dir })
      assert.equal(split.status, 200, split.text)
      assert.equal(split.body.ok, true)
    } finally {
      fixture.cleanup()
    }
  })

  it('resolves a default model route for smart split when only dir is posted', async () => {
    const jp = 'あ'.repeat(30)
    const zh = '字'.repeat(30)
    const fixture = projectFixture({
      fragments: [{ start: 0, end: 12, text: jp }],
      cues: [{ from: 1, to: 1, jp, zh }],
    })
    try {
      const reply = `1|${'あ'.repeat(15)}|${'字'.repeat(15)}\n2|${'あ'.repeat(15)}|${'字'.repeat(15)}`
      const model = fakeModel(reply)
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: model.ctx })
      const response = await call('POST', '/review/resplit', { dir: fixture.dir })
      assert.equal(response.status, 200, response.text)
      assert.ok(response.body.jobId)
      const job = getJob(response.body.jobId)
      await job.promise
      assert.equal(job.status, 'done', job.error)
      assert.equal(job.result.failed, 0)
      assert.equal(job.result.split, 1)
      assert.equal(model.calls.length, 1)
      assert.equal(model.calls[0].provider, 'synthetic-account')
      assert.equal(model.calls[0].model, 'synthetic-model')
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.equal(saved.length, 2)
      assert.equal(saved[0].from, 1)
      assert.equal(saved[1].to, 1)
    } finally {
      fixture.cleanup()
    }
  })

  it('marks an all-failed smart split as a failed job, not done', async () => {
    const jp = 'あ'.repeat(30)
    const zh = '字'.repeat(30)
    const fixture = projectFixture({
      fragments: [{ start: 0, end: 12, text: jp }],
      cues: [{ from: 1, to: 1, jp, zh }],
    })
    try {
      const model = fakeModel('not a split')
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: model.ctx })
      const response = await call('POST', '/review/resplit', { dir: fixture.dir })
      const job = getJob(response.body.jobId)
      await job.promise
      assert.equal(job.status, 'failed')
      assert.match(job.error, /智能拆分没有成功/)
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.equal(saved.length, 1)
      assert.equal(saved[0].jp, jp)
    } finally {
      fixture.cleanup()
    }
  })
})

function makeWav(seconds = 4, sampleRate = 16000) {
  const frames = Math.round(seconds * sampleRate)
  const samples = Buffer.alloc(frames * 2)
  for (let index = 0; index < frames; index += 1) {
    samples.writeInt16LE(Math.round(Math.sin(index / 20) * 3000), index * 2)
  }
  return Buffer.concat([buildWavHeader(samples.length, { channels: 1, sampleRate }), samples])
}

describe('audio clip audition', () => {
  it('serves a padded WAV clip and supports byte ranges', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(4) })
    try {
      writeFileSync(join(fixture.dir, 'audio.wav'), makeWav(4))
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const base = '/audio/clip?dir=' + encodeURIComponent(fixture.dir)
      const full = await call('GET', base + '&start=1&end=2&pad=0.5')
      assert.equal(full.status, 200, full.text)
      assert.equal(full.headers['content-type'], 'audio/wav')
      assert.equal(full.headers['accept-ranges'], 'bytes')
      assert.ok(Math.abs(parseWav(full.raw).duration - 2) < 0.02)

      const ranged = await call('GET', base + '&start=1&end=2&pad=0', undefined, { range: 'bytes=0-43' })
      assert.equal(ranged.status, 206, ranged.text)
      assert.equal(ranged.raw.length, 44)
      assert.match(ranged.headers['content-range'], /^bytes 0-43\/\d+$/)
    } finally {
      fixture.cleanup()
    }
  })

  it('reports unavailable audio when both audio.wav and source media are gone', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const result = await call('GET', '/audio/clip?dir=' + encodeURIComponent(fixture.dir) + '&start=0&end=1')
      assert.equal(result.status, 404, result.text)
      assert.match(result.body.error, /音频已删除|原始视频/)
    } finally {
      fixture.cleanup()
    }
  })

  it('can remove audio through the project audio route without a ReferenceError', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      writeFileSync(join(fixture.dir, 'audio.wav'), makeWav(1))
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const result = await call('POST', '/project/audio', { dir: fixture.dir })
      assert.equal(result.status, 200, result.text)
      assert.equal(result.body.ok, true)
      assert.equal(existsSync(join(fixture.dir, 'audio.wav')), false)
    } finally {
      fixture.cleanup()
    }
  })
})

describe('project-write revision guards', () => {
  it('rejects a stale save and accepts the same edit with the current revision', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(2),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '译文一' },
        { from: 2, to: 2, jp: '発話2', zh: '译文二' },
      ],
    })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const detail = await call('GET', '/project?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(detail.status, 200)
      assert.equal(typeof detail.body.revision, 'string')
      const current = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      current[0].zh = '新译文'
      const saved = await call('POST', '/save-cues', { dir: fixture.dir, cues: current, baseRevision: detail.body.revision })
      assert.equal(saved.status, 200, saved.text)
      assert.ok(saved.body.revision && saved.body.revision !== detail.body.revision)
      assert.equal(JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))[0].zh, '新译文')

      const staleCues = current.map((cue) => ({ ...cue }))
      staleCues[0].zh = '旧编辑'
      const stale = await call('POST', '/save-cues', { dir: fixture.dir, cues: staleCues, baseRevision: detail.body.revision })
      assert.equal(stale.status, 409)
      assert.equal(stale.body.code, 'CUES_CHANGED')
      assert.equal(JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))[0].zh, '新译文')
    } finally {
      fixture.cleanup()
    }
  })

  it('validates an imported cue file before replacing cues.json', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(3),
      cues: [
        { from: 1, to: 1, jp: '発話1', zh: '译文一' },
        { from: 2, to: 3, jp: '発話2発話3', zh: '译文二三' },
      ],
    })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const before = readFileSync(join(fixture.dir, 'cues.json'), 'utf8')
      const detail = await call('GET', '/project?dir=' + encodeURIComponent(fixture.dir))
      const bad = join(fixture.root, 'bad-cues.json')
      writeFileSync(bad, JSON.stringify([{ from: 2, to: 3, jp: '発話2発話3', zh: '译文二三' }]), 'utf8')
      const rejected = await call('POST', '/import-cues', { dir: fixture.dir, from: bad, baseRevision: detail.body.revision })
      assert.equal(rejected.status, 400)
      assert.ok(rejected.body.details && rejected.body.details.length > 0)
      assert.equal(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'), before)

      const good = join(fixture.root, 'good-cues.json')
      writeFileSync(good, JSON.stringify([{ from: 1, to: 3, jp: '発話1発話2発話3', zh: '新译文' }]), 'utf8')
      const accepted = await call('POST', '/import-cues', { dir: fixture.dir, from: good, baseRevision: detail.body.revision })
      assert.equal(accepted.status, 200, accepted.text)
      assert.equal(accepted.body.count, 1)
      const stale = await call('POST', '/import-cues', { dir: fixture.dir, from: good, baseRevision: detail.body.revision })
      assert.equal(stale.status, 409)
      assert.equal(stale.body.code, 'CUES_CHANGED')
    } finally {
      fixture.cleanup()
    }
  })

  it('does not overwrite cues when a manual edit lands during smart split', async () => {
    const jp = 'あ'.repeat(30)
    const zh = '字'.repeat(30)
    const fixture = projectFixture({
      fragments: [{ start: 0, end: 12, text: jp }],
      cues: [{ from: 1, to: 1, jp, zh }],
    })
    try {
      const cuesPath = join(fixture.dir, 'cues.json')
      const changed = JSON.stringify([{ from: 1, to: 1, jp, zh: '人工改过' }], null, 1) + '\n'
      const reply = `1|${'あ'.repeat(15)}|${'字'.repeat(15)}\n2|${'あ'.repeat(15)}|${'字'.repeat(15)}`
      const model = fakeModel(() => {
        writeFileSync(cuesPath, changed, 'utf8')
        return reply
      })
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: model.ctx })
      const response = await call('POST', '/review/resplit', { dir: fixture.dir })
      const job = getJob(response.body.jobId)
      await job.promise
      assert.equal(job.status, 'failed')
      assert.match(job.error, /已被修改/)
      assert.equal(readFileSync(cuesPath, 'utf8'), changed)
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses moving projects into their own subtree or ancestor', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(1), cues: [] })
    try {
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const child = join(fixture.projects, 'nested')
      const nested = await call('POST', '/settings/projects', { dir: child, move: true })
      assert.equal(nested.status, 400)
      assert.match(nested.body.error, /不能位于当前项目目录内/)
      assert.equal(existsSync(child), false)
      const ancestor = await call('POST', '/settings/projects', { dir: fixture.root, move: true })
      assert.equal(ancestor.status, 400)
      assert.match(ancestor.body.error, /不能包含当前项目目录/)
    } finally {
      fixture.cleanup()
    }
  })

  it('restores the saved per-project model route when dir is supplied', async () => {
    const fixture = projectFixture({
      fragments: fragmentsFor(1),
      cues: [{ from: 1, to: 1, jp: '発話1', zh: '译文一' }],
    })
    try {
      writeFileSync(
        join(fixture.dir, 'translate.json'),
        JSON.stringify({ provider: 'saved-provider', model: 'saved-model' }),
        'utf8',
      )
      const scoped = {
        llm: {
          listProviders() {
            return [
              { id: 'saved-provider', name: 'Saved provider' },
              { id: 'other-account', name: 'Other Account' },
            ]
          },
          async listModels(provider) {
            return [{ id: provider === 'saved-provider' ? 'saved-model' : 'other-model' }]
          },
        },
      }
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: scoped })
      const response = await call('GET', '/llm/route?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(response.status, 200, response.text)
      assert.deepEqual(response.body.active, { provider: 'saved-provider', model: 'saved-model' })
    } finally {
      fixture.cleanup()
    }
  })

  it('generates and serves a whole-program overview before proofreading', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(3) })
    const overview = JSON.stringify({
      title: '测试节目',
      summary: '主持人先请嘉宾聊近况，再读来信，最后宣传杂志。',
      people: [{ name: '星野花子', role: '主持人' }, { name: '月島綾', aliases: ['つきっぺ'], role: '嘉宾' }],
      terms: [{ jp: '手づくる', zh: '手造', note: '节目名' }],
    })
    try {
      const model = fakeModel((request) => {
        if (request.system.includes('资深主编')) return overview
        return '1|発話1|一\n2|発話2|二\n3|発話3|三'
      })
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: model.ctx })
      const before = await call('GET', '/review/overview?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(before.status, 200, before.text)
      assert.equal(before.body.exists, false)

      const response = await call('POST', '/review/translate', {
        dir: fixture.dir,
        mode: 'proofread',
        all: true,
      })
      assert.equal(response.status, 200, response.text)
      const job = getJob(response.body.jobId)
      await job.promise
      assert.equal(job.status, 'done', job.error)
      assert.equal(model.calls.length, 2, 'one overview call plus one proofreading batch')
      assert.match(model.calls[0].system, /资深主编/)
      assert.match(model.calls[1].messages[0].content[0].text, /全片通读摘要/)
      assert.match(model.calls[1].messages[0].content[0].text, /测试节目/)

      const after = await call('GET', '/review/overview?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(after.body.exists, true)
      assert.equal(after.body.fresh, true)
      assert.equal(after.body.overview.title, '测试节目')
      const saved = JSON.parse(readFileSync(join(fixture.dir, 'cues.json'), 'utf8'))
      assert.deepEqual(saved.map((cue) => cue.zh), ['一', '二', '三'])
    } finally {
      fixture.cleanup()
    }
  })

  it('creates a standalone overview job from the panel route', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      const model = fakeModel(JSON.stringify({ title: '通读测试', summary: '这是一次通读测试的内容摘要。' }))
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects, modelContext: model.ctx })
      const response = await call('POST', '/review/overview', { dir: fixture.dir, refresh: true })
      assert.equal(response.status, 200, response.text)
      const job = getJob(response.body.jobId)
      await job.promise
      assert.equal(job.status, 'done', job.error)
      assert.equal(job.result.title, '通读测试')
      assert.equal(model.calls.length, 1)
      const state = await call('GET', '/review/overview?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(state.body.exists, true)
      assert.equal(state.body.overview.summary, '这是一次通读测试的内容摘要。')
    } finally {
      fixture.cleanup()
    }
  })

  it('applies a human-edited audit suggestion from the panel route', async () => {
    const fixture = projectFixture({ fragments: fragmentsFor(2) })
    try {
      writeFileSync(join(fixture.dir, 'recognition-audit.json'), JSON.stringify({
        version: 1,
        suspects: [{ id: 's1', start: 0, end: 1, current: '発話1', kind: 'low_text_density' }],
      }), 'utf8')
      writeFileSync(join(fixture.dir, 'recognition-audit-review.json'), JSON.stringify({
        version: 1,
        items: [{ id: 's1', action: 'uncertain', jp: '', zh: '', confidence: 'low', reason: '' }],
      }), 'utf8')
      const call = apiHarness({ runtimeRoot: fixture.root, projectRoot: fixture.projects })
      const saved = await call('POST', '/review/audit/apply', {
        dir: fixture.dir,
        ids: ['s1'],
        jp: 'これだわ。大騒動だわ',
        zh: '就是这个。真是一片大騒動啊',
      })
      assert.equal(saved.status, 200, saved.text)
      assert.equal(saved.body.total, 1)
      const asr = JSON.parse(readFileSync(join(fixture.dir, 'asr.json'), 'utf8'))
      assert.equal(asr.fragments[0].text, 'これだわ。大騒動だわ')
      const review = JSON.parse(readFileSync(join(fixture.dir, 'recognition-audit-review.json'), 'utf8'))
      assert.equal(review.items[0].decision, 'accepted')
      const got = await call('GET', '/review/audit?dir=' + encodeURIComponent(fixture.dir))
      assert.equal(got.body.review.items[0].decision, 'accepted')
    } finally {
      fixture.cleanup()
    }
  })
})
