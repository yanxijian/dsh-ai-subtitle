import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInstallLog, installRuntime, run } from '../src/installer.js'
import { cancelJob, describeJob, startJob } from '../src/jobs.js'
import { download } from '../src/download.js'
import { ensureDirs, layout, readState } from '../src/paths.js'
import {
  RUNTIME_RECIPE,
  buildPipAttempts,
  buildPipInstallArgs,
  buildTorchInstallArgs,
  parseTorchPreference,
  planTorchInstall,
  recipeReceipt,
  runtimeRecipeMismatches,
  torchBuildMatches,
  transformersInstallSpecs,
} from '../src/runtime-recipe.js'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-installer-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function localServer(t, handler) {
  let server
  let port
  for (let attempt = 0; attempt < 40; attempt += 1) {
    server = createServer(handler)
    // Bind an explicit high port: fetch rejects a WHATWG blocklist of low ports,
    // while this environment assigns OS ephemeral ports in that blocked range.
    port = 30_000 + Math.floor(Math.random() * 30_000)
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', resolve)
      })
      break
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
      server = undefined
      port = undefined
    }
  }
  if (!server || !port) throw new Error('could not allocate a non-blocked local test port')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}/artifact`
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

describe('pinned runtime recipe', () => {
  it('pins the verified runtime versions and wheel indexes', () => {
    assert.equal(RUNTIME_RECIPE.python.version, '3.12.10')
    assert.equal(RUNTIME_RECIPE.packages.torch.version, '2.11.0')
    assert.equal(RUNTIME_RECIPE.packages.torch.cuda, '12.8')
    assert.equal(RUNTIME_RECIPE.packages.torch.cudaIndex, 'https://download.pytorch.org/whl/cu128')
    assert.equal(RUNTIME_RECIPE.packages.torch.cpuIndex, 'https://download.pytorch.org/whl/cpu')
    assert.equal(RUNTIME_RECIPE.packages.transformers.version, '5.27.1')
    assert.equal(RUNTIME_RECIPE.packages.numpy.version, '2.5.5')
    assert.equal(RUNTIME_RECIPE.python.installer.size, 26964224)
    assert.match(RUNTIME_RECIPE.python.installer.sha256, /^[a-f0-9]{64}$/)
  })

  it('validates the torch override and selects CPU or CUDA deterministically', () => {
    assert.equal(parseTorchPreference({}), 'auto')
    assert.equal(parseTorchPreference({ DSH_SUBTITLE_TORCH: 'CPU' }), 'cpu')
    assert.equal(parseTorchPreference({ DSH_SUBTITLE_TORCH: 'cuda' }), 'cuda')
    assert.throws(() => parseTorchPreference({ DSH_SUBTITLE_TORCH: 'metal' }), /Invalid DSH_SUBTITLE_TORCH/)

    const autoCpu = planTorchInstall({ preference: 'auto', nvidiaAvailable: false })
    assert.equal(autoCpu.backend, 'cpu')
    assert.equal(autoCpu.index, RUNTIME_RECIPE.packages.torch.cpuIndex)

    const autoCuda = planTorchInstall({ preference: 'auto', nvidiaAvailable: true })
    assert.equal(autoCuda.backend, 'cuda')
    assert.equal(autoCuda.index, RUNTIME_RECIPE.packages.torch.cudaIndex)

    const forcedCpu = planTorchInstall({ preference: 'cpu', nvidiaAvailable: true })
    assert.equal(forcedCpu.backend, 'cpu')

    const forcedCudaWithoutGpu = planTorchInstall({ preference: 'cuda', nvidiaAvailable: false })
    assert.equal(forcedCudaWithoutGpu.backend, 'cuda')
    assert.equal(forcedCudaWithoutGpu.warning, true)
    assert.match(forcedCudaWithoutGpu.reason, /forced by DSH_SUBTITLE_TORCH=cuda/)
  })

  it('constructs exact pinned torch and mirror-fallback pip arguments', () => {
    const cudaArgs = buildTorchInstallArgs('cuda', { force: true })
    assert.ok(cudaArgs.includes('torch==2.11.0'))
    assert.ok(cudaArgs.includes('--force-reinstall'))
    assert.ok(cudaArgs.includes('--no-deps'))
    assert.equal(cudaArgs[cudaArgs.indexOf('--index-url') + 1], 'https://download.pytorch.org/whl/cu128')
    assert.equal(cudaArgs.filter((value) => value === '--index-url').length, 1)
    assert.equal(cudaArgs.some((value) => value.includes('pypi.org') || value.includes('tuna.tsinghua')), false)

    const cpuArgs = buildTorchInstallArgs('cpu')
    assert.equal(cpuArgs[cpuArgs.indexOf('--index-url') + 1], 'https://download.pytorch.org/whl/cpu')
    assert.equal(cpuArgs.includes('--force-reinstall'), false)

    const specs = transformersInstallSpecs()
    assert.deepEqual(specs, ['transformers==5.27.1', 'numpy==2.5.5'])
    const attempts = buildPipAttempts(specs, ['https://primary.example/simple', 'https://alternate.example/simple'])
    assert.equal(attempts.length, 2)
    assert.equal(attempts[0].index, 'https://primary.example/simple')
    assert.equal(attempts[1].index, 'https://alternate.example/simple')
    assert.deepEqual(attempts[0].args, buildPipInstallArgs(specs, attempts[0].index))
    assert.ok(attempts[0].args.includes('transformers==5.27.1'))
    assert.ok(attempts[0].args.includes('numpy==2.5.5'))
    assert.equal(buildPipAttempts(specs, ['https://only.example/simple', 'https://only.example/simple']).length, 1)
  })

  it('compares exact versions and the expected CUDA or CPU build', () => {
    assert.equal(torchBuildMatches({ version: '2.11.0+cu128', cuda: '12.8' }, 'cuda'), true)
    assert.equal(torchBuildMatches({ version: '2.11.0+cu128', cuda: '12.8' }, 'cpu'), false)
    assert.equal(torchBuildMatches({ version: '2.11.0', cuda: '' }, 'cpu'), true)
    assert.equal(torchBuildMatches({ version: '2.11.0+cpu', cuda: null }, 'cpu'), true)
    assert.equal(torchBuildMatches({ version: '2.10.0+cu128', cuda: '12.8' }, 'cuda'), false)
    assert.equal(torchBuildMatches({ version: '2.11.0+cu126', cuda: '12.6' }, 'cuda'), false)
    assert.equal(torchBuildMatches(null, 'cuda'), false)

    const exact = { torch: '2.11.0+cu128', cuda: '12.8', transformers: '5.27.1', numpy: '2.5.5' }
    assert.deepEqual(runtimeRecipeMismatches(exact, 'cuda'), [])
    const stale = { torch: '2.11.0+cu128', cuda: '12.8', transformers: '4.57.0', numpy: '2.2.0' }
    assert.equal(runtimeRecipeMismatches(stale, 'cuda').length, 2)
    const receipt = recipeReceipt('cuda')
    assert.equal(receipt.torch.version, '2.11.0')
    assert.equal(receipt.torch.backend, 'cuda')
    assert.equal(receipt.torch.cuda, '12.8')
    assert.equal(receipt.transformers, '5.27.1')
    assert.equal(receipt.numpy, '2.5.5')
    assert.equal(recipeReceipt('cpu').torch.cuda, null)
    assert.equal(recipeReceipt('cpu', RUNTIME_RECIPE, '3.12.3').python.version, '3.12.3')
  })
})

describe('download safety', () => {
  it('verifies and atomically promotes a successful download', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('synthetic-download-payload')
    const url = await localServer(t, (request, response) => {
      response.writeHead(200, { 'content-length': String(payload.length) })
      response.end(payload)
    })
    const result = await download(url, dest, undefined, undefined, {
      retries: 0,
      idleTimeoutMs: 1000,
      overallTimeoutMs: 5000,
      expectedSize: payload.length,
      expectedSha256: digest(payload),
    })
    assert.equal(result.bytes, payload.length)
    assert.equal(result.resumed, false)
    assert.deepEqual(readFileSync(dest), payload)
    assert.equal(existsSync(dest + '.part'), false)
  })

  it('resumes a short response with Range and accepts a matching 206', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz-SYNTHETIC')
    const half = Math.floor(payload.length / 2)
    const ranges = []
    let calls = 0
    const url = await localServer(t, (request, response) => {
      calls += 1
      if (calls === 1) {
        response.writeHead(200, { 'content-length': String(payload.length) })
        response.write(payload.subarray(0, half), () => setTimeout(() => response.destroy(), 10))
        return
      }
      ranges.push(request.headers.range || '')
      const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range || '')?.[1] || 0)
      response.writeHead(206, {
        'content-length': String(payload.length - start),
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      })
      response.end(payload.subarray(start))
    })
    const result = await download(url, dest, undefined, undefined, {
      retries: 3,
      retryDelayMs: 5,
      idleTimeoutMs: 1000,
      overallTimeoutMs: 5000,
      expectedSize: payload.length,
      expectedSha256: digest(payload),
    })
    assert.equal(result.bytes, payload.length)
    assert.equal(result.resumed, true)
    assert.deepEqual(readFileSync(dest), payload)
    assert.ok(calls >= 2)
    assert.ok(ranges.some((value) => /^bytes=\d+-$/.test(value) && Number(value.match(/\d+/)[0]) > 0))
  })

  it('restarts a ranged retry from zero when the server answers with 200', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('fallback-to-full-body-synthetic')
    const half = Math.floor(payload.length / 2)
    let calls = 0
    let sawRange = false
    const url = await localServer(t, (request, response) => {
      calls += 1
      if (calls === 1) {
        response.writeHead(200, { 'content-length': String(payload.length) })
        response.write(payload.subarray(0, half), () => setTimeout(() => response.destroy(), 10))
        return
      }
      sawRange = Boolean(request.headers.range)
      response.writeHead(200, { 'content-length': String(payload.length) })
      response.end(payload)
    })
    await download(url, dest, undefined, undefined, {
      retries: 2,
      retryDelayMs: 5,
      idleTimeoutMs: 1000,
      overallTimeoutMs: 5000,
    })
    assert.equal(calls, 2)
    assert.equal(sawRange, true)
    assert.deepEqual(readFileSync(dest), payload)
  })

  it('does not accept a 206 that stops before the total advertised by Content-Range', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    const firstChunk = 10
    let calls = 0
    const url = await localServer(t, (request, response) => {
      calls += 1
      if (calls === 1) {
        response.writeHead(206, {
          'content-length': String(firstChunk),
          'content-range': `bytes 0-${firstChunk - 1}/${payload.length}`,
        })
        response.end(payload.subarray(0, firstChunk))
        return
      }
      const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range || '')?.[1] || payload.length)
      response.writeHead(206, {
        'content-length': String(payload.length - start),
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      })
      response.end(payload.subarray(start))
    })
    const result = await download(url, dest, undefined, undefined, {
      retries: 2,
      retryDelayMs: 5,
      idleTimeoutMs: 1000,
      overallTimeoutMs: 5000,
    })
    assert.equal(result.bytes, payload.length)
    assert.deepEqual(readFileSync(dest), payload)
    assert.ok(calls >= 2)
  })

  it('retries a transient HTTP failure with bounded backoff', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('retry-after-503')
    let calls = 0
    const url = await localServer(t, (request, response) => {
      calls += 1
      if (calls === 1) {
        response.writeHead(503)
        response.end('busy')
        return
      }
      response.writeHead(200, { 'content-length': String(payload.length) })
      response.end(payload)
    })
    await download(url, dest, undefined, undefined, {
      retries: 2,
      retryDelayMs: 5,
      idleTimeoutMs: 1000,
      overallTimeoutMs: 5000,
    })
    assert.equal(calls, 2)
    assert.deepEqual(readFileSync(dest), payload)
  })

  it('times out a stalled response and leaves the part for resume', { timeout: 10_000 }, async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    let calls = 0
    const url = await localServer(t, (request, response) => {
      calls += 1
      response.writeHead(200, { 'content-length': String(1024 * 1024) })
      response.write(Buffer.alloc(128 * 1024, 120))
    })
    await assert.rejects(
      download(url, dest, undefined, undefined, {
        retries: 1,
        retryDelayMs: 5,
        idleTimeoutMs: 80,
        overallTimeoutMs: 3000,
      }),
      (error) => error.code === 'ETIMEDOUT',
    )
    assert.ok(calls >= 1)
    assert.equal(existsSync(dest), false)
    assert.equal(existsSync(dest + '.part'), true)
    assert.ok(readFileSync(dest + '.part').length > 0)
  })

  it('rejects a hash mismatch and removes the corrupted part', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('wrong-synthetic-payload')
    const url = await localServer(t, (request, response) => {
      response.writeHead(200, { 'content-length': String(payload.length) })
      response.end(payload)
    })
    await assert.rejects(
      download(url, dest, undefined, undefined, {
        retries: 0,
        idleTimeoutMs: 1000,
        overallTimeoutMs: 5000,
        expectedSha256: digest('expected-different-payload'),
      }),
      (error) => error.code === 'EHASHMISMATCH',
    )
    assert.equal(existsSync(dest), false)
    assert.equal(existsSync(dest + '.part'), false)
  })

  it('rejects an expected-size mismatch without executing or promoting the part', async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const payload = Buffer.from('short-synthetic-payload')
    const url = await localServer(t, (request, response) => {
      response.writeHead(200, { 'content-length': String(payload.length) })
      response.end(payload)
    })
    await assert.rejects(
      download(url, dest, undefined, undefined, {
        retries: 0,
        idleTimeoutMs: 1000,
        overallTimeoutMs: 5000,
        expectedSize: payload.length + 10,
      }),
      (error) => error.code === 'ESHORT',
    )
    assert.equal(existsSync(dest), false)
    assert.equal(existsSync(dest + '.part'), true)
  })
})

describe('process output and job logs', () => {
  it('writes installation log lines to a persistent file under the runtime logs directory', (t) => {
    const root = tempDir(t)
    const L = layout(root)
    ensureDirs(L)
    const logger = createInstallLog(L)
    logger.write('first synthetic line')
    logger.write('second synthetic line')
    logger.close()
    assert.ok(logger.file.startsWith(L.logs))
    const content = readFileSync(logger.file, 'utf8')
    assert.match(content, /first synthetic line/)
    assert.match(content, /second synthetic line/)
  })

  it('buffers split UTF-8 and CR/LF-delimited lines across chunks', async () => {
    const code = [
      'process.stdout.write(Buffer.from([0xe3, 0x81]));',
      'setTimeout(() => {',
      '  process.stdout.write(Buffer.concat([Buffer.from([0x82]), Buffer.from("A\\rB\\nC\\r\\n")]));',
      '  process.stderr.write("D\\rE\\n");',
      '}, 10);',
    ].join('')
    const lines = []
    const result = await run(process.execPath, ['-e', code], { onLine: (line) => lines.push(line) })
    assert.equal(result.code, 0)
    for (const expected of ['あA', 'B', 'C', 'D', 'E']) assert.ok(lines.includes(expected), `missing line ${expected}`)
    assert.ok(result.stdout.includes('あA'))
    assert.ok(result.stderr.includes('D'))
  })

  it('bounds captured stdout/stderr while still returning the tail', async () => {
    const code = 'process.stdout.write("x".repeat(5000)); process.stderr.write("y".repeat(5000) + "TAIL")'
    const result = await run(process.execPath, ['-e', code], { maxOutputChars: 1024 })
    assert.ok(result.stdout.length <= 1024)
    assert.ok(result.stderr.length <= 1024)
    assert.ok(result.stderr.endsWith('TAIL'))
  })

  it('keeps the install log path on failed and cancelled jobs', async () => {
    const syntheticLog = 'C:\\synthetic\\install.log'
    const failed = startJob('install', 'synthetic failure', async (job) => {
      job.logFile = syntheticLog
      job.note('synthetic log line')
      throw new Error('synthetic install failure')
    })
    await failed.promise
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /install log: C:\\synthetic\\install\.log/)
    assert.match(describeJob(failed), /install log: C:\\synthetic\\install\.log/)

    let release
    const gate = new Promise((resolve) => { release = resolve })
    const cancelled = startJob('install', 'synthetic cancellation', async (job) => {
      job.logFile = syntheticLog
      await gate
    })
    assert.equal(cancelJob(cancelled.id, 'synthetic cancel'), true)
    release()
    await cancelled.promise
    assert.equal(cancelled.status, 'cancelled')
    assert.match(cancelled.error, /install log: C:\\synthetic\\install\.log/)
  })

  it('records a failed preflight receipt and log without writing installedAt', async (t) => {
    const root = tempDir(t)
    const L = layout(root)
    ensureDirs(L)
    const job = { note() {}, report() {} }
    const previous = process.env.DSH_SUBTITLE_TORCH
    process.env.DSH_SUBTITLE_TORCH = 'synthetic-invalid'
    try {
      await assert.rejects(installRuntime(L, {}, job, undefined), /Invalid DSH_SUBTITLE_TORCH/)
    } finally {
      if (previous === undefined) delete process.env.DSH_SUBTITLE_TORCH
      else process.env.DSH_SUBTITLE_TORCH = previous
    }
    const state = readState(L)
    assert.equal(state.installedAt, undefined)
    assert.equal(state.lastInstall.status, 'failed')
    assert.equal(state.lastInstall.logFile, job.logFile)
    assert.match(state.lastInstall.error, /Invalid DSH_SUBTITLE_TORCH/)
    assert.ok(existsSync(job.logFile))
    assert.match(readFileSync(job.logFile, 'utf8'), /INSTALL FAILED: Invalid DSH_SUBTITLE_TORCH/)
  })
})
