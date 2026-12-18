import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import { run } from '../src/installer.js'
import {
  chooseExistingPython312,
  isCompatiblePython312,
  parsePerUserPython312Registration,
  persistPythonAdoption,
} from '../src/installer.js'
import { Runtime, rebasePath, rebasePyvenvConfig } from '../src/runtime.js'
import { download } from '../src/download.js'
import { chooseSources } from '../src/sources.js'
import { ensureDirs, layout, readState, writeState } from '../src/paths.js'

function tempDir(t, prefix = 'dsh-runtime-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((done) => setTimeout(done, 25))
  }
  return check()
}

describe('runtime cancellation', () => {
  it('rejects a pre-aborted run without spawning the child', async (t) => {
    const dir = tempDir(t)
    const marker = join(dir, 'spawned.txt')
    const controller = new AbortController()
    controller.abort(new Error('synthetic stop before start'))
    const code = 'require("node:fs").writeFileSync(process.argv[1], "spawned")'

    await assert.rejects(
      run(process.execPath, ['-e', code, marker], { signal: controller.signal }),
      (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR',
    )
    assert.equal(existsSync(marker), false)
  })

  it('kills a running child and rejects when aborted mid-run', { timeout: 10_000 }, async (t) => {
    tempDir(t)
    const controller = new AbortController()
    let pid = 0
    const code = 'process.stdout.write("ready " + process.pid + "\\n"); setInterval(() => {}, 1000)'
    const pending = run(process.execPath, ['-e', code], {
      signal: controller.signal,
      onLine(line) {
        const match = /^ready (\d+)$/.exec(line)
        if (!match) return
        pid = Number(match[1])
        controller.abort(new Error('synthetic mid-run cancel'))
      },
    })

    await assert.rejects(pending, (error) => error.name === 'AbortError')
    assert.ok(pid > 0)
    assert.equal(await waitUntil(() => !processAlive(pid)), true)
  })

  it('does not probe or write state when source selection starts aborted', async (t) => {
    const root = tempDir(t)
    const L = layout(root)
    ensureDirs(L)
    const controller = new AbortController()
    controller.abort(new Error('synthetic source-selection cancel'))

    await assert.rejects(
      chooseSources(L, () => {}, { signal: controller.signal }),
      (error) => error.name === 'AbortError',
    )
    assert.equal(existsSync(L.state), false)
  })

  it('aborts a streaming download and removes its partial file', { timeout: 10_000 }, async (t) => {
    const dir = tempDir(t)
    const dest = join(dir, 'artifact.bin')
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-length': String(1024 * 1024) })
      response.write(Buffer.alloc(64 * 1024))
      const timer = setInterval(() => response.write(Buffer.alloc(1024)), 100)
      response.on('close', () => clearInterval(timer))
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    try {
      const controller = new AbortController()
      const pending = download(
        `http://127.0.0.1:${server.address().port}/artifact`,
        dest,
        (received) => {
          if (received > 0 && !controller.signal.aborted) controller.abort(new Error('synthetic download cancel'))
        },
        controller.signal,
      )
      await assert.rejects(pending, (error) => error.name === 'AbortError')
      assert.equal(await waitUntil(() => !existsSync(dest)), true)
    } finally {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
})

describe('per-root install guard', () => {
  it('rejects duplicate installs and removal until the first install settles', async (t) => {
    const root = tempDir(t)
    const runtime = new Runtime(root)
    let release
    const gate = new Promise((done) => { release = done })
    let starts = 0
    const fakeInstaller = async () => {
      starts += 1
      await gate
      return 'synthetic install complete'
    }

    const first = runtime.install({ withModel: false }, fakeInstaller)
    try {
      assert.throws(() => runtime.install({}, fakeInstaller), /正在执行/)
      const secondRuntime = new Runtime(root)
      assert.throws(() => secondRuntime.install({}, fakeInstaller), /正在执行/)
      assert.throws(() => runtime.removeComponent('ffmpeg'), /正在执行/)
      assert.equal(starts, 1)
    } finally {
      release()
      await first.promise
    }
    assert.equal(first.status, 'done')
    await new Promise((done) => setImmediate(done))

    const next = runtime.install({}, async () => 'next synthetic install')
    await next.promise
    assert.equal(next.status, 'done')
  })
})

describe('runtime migration', () => {
  it('rewrites only paths below the old root', () => {
    const base = resolve('synthetic-runtime-base')
    const oldRoot = join(base, 'runtime')
    const newRoot = join(base, 'moved')
    const moved = join(oldRoot, 'python', 'python.exe')
    const sibling = join(base, 'runtime-other', 'python.exe')
    const external = join(base, 'external', 'python.exe')

    assert.equal(rebasePath(moved, oldRoot, newRoot), join(newRoot, 'python', 'python.exe'))
    assert.equal(rebasePath(oldRoot, oldRoot, newRoot), newRoot)
    assert.equal(rebasePath(sibling, oldRoot, newRoot), sibling)
    assert.equal(rebasePath(external, oldRoot, newRoot), external)
    assert.equal(rebasePath('relative\\python.exe', oldRoot, newRoot), 'relative\\python.exe')
  })

  it('rebases home, executable and command in pyvenv.cfg', () => {
    const base = resolve('synthetic-runtime-base')
    const oldRoot = join(base, 'runtime old')
    const newRoot = join(base, 'runtime new')
    const config = [
      `home = ${join(oldRoot, 'python')}`,
      'include-system-site-packages = false',
      `executable = ${join(oldRoot, 'python', 'python.exe')}`,
      `command = "${join(oldRoot, 'python', 'python.exe')}" -m venv "${join(oldRoot, 'venv')}"`,
      'version = 3.12.3',
      '',
    ].join('\r\n')

    const rebased = rebasePyvenvConfig(config, oldRoot, newRoot)
    assert.ok(rebased.includes(`home = ${join(newRoot, 'python')}`))
    assert.ok(rebased.includes(`executable = ${join(newRoot, 'python', 'python.exe')}`))
    assert.ok(rebased.includes(`"${join(newRoot, 'python', 'python.exe')}" -m venv "${join(newRoot, 'venv')}"`))
    assert.ok(rebased.includes('include-system-site-packages = false'))
    assert.ok(rebased.includes('version = 3.12.3'))
    assert.ok(rebased.includes('\r\n'))
    assert.equal(rebased.includes(oldRoot), false)
  })

  it('moves a runtime while preserving external projects and registry state', async (t) => {
    const base = tempDir(t, 'dsh-runtime-migration-')
    const oldRoot = join(base, 'runtime old')
    const newRoot = join(base, 'runtime new')
    const externalProjects = join(base, 'external projects')
    const oldProject = join(oldRoot, 'projects', 'episode-one')
    const newProject = join(newRoot, 'projects', 'episode-one')
    const externalProject = join(externalProjects, 'episode-two')
    const externalPython = join(base, 'external python')
    const externalVenv = join(base, 'external venv')

    mkdirSync(oldProject, { recursive: true })
    writeFileSync(join(oldProject, 'meta.json'), '{"synthetic":true}', 'utf8')
    mkdirSync(externalProject, { recursive: true })
    writeFileSync(join(externalProject, 'meta.json'), '{"synthetic":true}', 'utf8')
    mkdirSync(join(oldRoot, 'python'), { recursive: true })
    writeFileSync(join(oldRoot, 'python', 'python.exe'), 'synthetic placeholder', 'utf8')
    mkdirSync(join(oldRoot, 'venv', 'Scripts'), { recursive: true })
    writeFileSync(join(oldRoot, 'venv', 'Scripts', 'python.exe'), 'synthetic placeholder', 'utf8')
    writeFileSync(join(oldRoot, 'runtime.json'), '{"managedBy":"dsh-ai-subtitle","schema":1}', 'utf8')
    writeFileSync(join(oldRoot, 'venv', 'pyvenv.cfg'), [
      `home = ${join(oldRoot, 'python')}`,
      'include-system-site-packages = false',
      `executable = ${join(oldRoot, 'python', 'python.exe')}`,
      `command = ${join(oldRoot, 'python', 'python.exe')} -m venv ${join(oldRoot, 'venv')}`,
      'version = 3.12.3',
      '',
    ].join('\n'), 'utf8')
    mkdirSync(externalVenv, { recursive: true })
    writeFileSync(join(externalVenv, 'pyvenv.cfg'), 'home = external-sentinel\n', 'utf8')
    writeState(layout(oldRoot), {
      installedAt: '2026-01-01T00:00:00.000Z',
      backend: 'torch',
      projectsDir: join(oldRoot, 'projects'),
      overrides: {
        ffmpeg: join(oldRoot, 'tools'),
        python: externalPython,
        'python-venv': externalVenv,
      },
      lastProject: relative(oldRoot, oldProject),
    })
    writeFileSync(join(oldRoot, 'registry.json'), JSON.stringify({
      version: 1,
      projects: {
        [oldProject]: { pinned: true },
        [externalProject]: { hidden: true },
      },
    }, null, 1), 'utf8')

    const runtime = new Runtime(oldRoot)
    const moved = runtime.migrate(newRoot, { updatePointer: false })
    assert.equal(moved, newRoot)
    assert.equal(runtime.root, newRoot)
    assert.equal(runtime.projectRoot, join(newRoot, 'projects'))
    assert.equal(existsSync(oldRoot), false)
    assert.equal(existsSync(join(newProject, 'meta.json')), true)
    assert.equal(existsSync(join(externalProject, 'meta.json')), true)

    const state = readState(layout(newRoot))
    assert.equal(state.projectsDir, join(newRoot, 'projects'))
    assert.deepEqual(state.overrides, {
      ffmpeg: join(newRoot, 'tools'),
      python: externalPython,
      'python-venv': externalVenv,
    })
    assert.equal(state.lastProject, join('projects', 'episode-one'))

    const registry = JSON.parse(readFileSync(join(newRoot, 'registry.json'), 'utf8'))
    assert.deepEqual(registry.projects, {
      [newProject]: { pinned: true },
      [externalProject]: { hidden: true },
    })
    const config = readFileSync(join(newRoot, 'venv', 'pyvenv.cfg'), 'utf8')
    assert.ok(config.includes(join(newRoot, 'python')))
    assert.ok(config.includes(join(newRoot, 'venv')))
    assert.equal(config.includes(oldRoot), false)
    assert.equal(readFileSync(join(externalVenv, 'pyvenv.cfg'), 'utf8'), 'home = external-sentinel\n')
  })
})

describe('Python 3.12 preflight', () => {
  it('parses a synthetic PEP 514 registration', () => {
    const installDir = 'C:\\synthetic\\python312\\'
    const output = [
      'HKEY_CURRENT_USER\\Software\\Python\\PythonCore\\3.12',
      '    Version    REG_SZ    3.12.3',
      '    SysVersion    REG_SZ    3.12',
      '    SysArchitecture    REG_SZ    64bit',
      `    (Default)    REG_SZ    ${installDir}`,
      `    ExecutablePath    REG_SZ    ${installDir}python.exe`,
      '',
    ].join('\r\n')
    const registration = parsePerUserPython312Registration(output)

    assert.equal(registration.executablePath, 'C:\\synthetic\\python312\\python.exe')
    assert.equal(registration.installPath, installDir)
    assert.equal(registration.version, '3.12.3')
    assert.equal(registration.sysArchitecture, '64bit')
  })

  it('accepts only 64-bit CPython 3.12 probes as compatible', () => {
    assert.equal(isCompatiblePython312({ version: '3.12.3', bits: 64 }), true)
    assert.equal(isCompatiblePython312({ version: '3.12.10', bits: 64 }), true)
    assert.equal(isCompatiblePython312({ version: '3.13.0', bits: 64 }), false)
    assert.equal(isCompatiblePython312({ version: '3.12.3', bits: 32 }), false)
    assert.equal(isCompatiblePython312(null), false)
  })

  it('adopts a verified registered interpreter and refuses an incompatible one', async (t) => {
    const base = tempDir(t)
    const registered = join(base, 'registered', 'python.exe')
    mkdirSync(dirname(registered), { recursive: true })
    writeFileSync(registered, 'synthetic placeholder', 'utf8')
    const output = [
      'HKEY_CURRENT_USER\\Software\\Python\\PythonCore\\3.12\\InstallPath',
      `    ExecutablePath    REG_SZ    ${registered}`,
      '',
    ].join('\r\n')
    const env = { LOCALAPPDATA: join(base, 'local') }

    const usable = await chooseExistingPython312({
      env,
      queryRegistration: () => output,
      probeInterpreter: async (executable) => ({ version: '3.12.3', bits: 64, executable }),
    })
    assert.equal(usable.action, 'adopt')
    assert.equal(usable.executable, resolve(registered))
    assert.equal(usable.directory, resolve(dirname(registered)))
    assert.equal(usable.version, '3.12.3')

    const incompatible = await chooseExistingPython312({
      env,
      queryRegistration: () => output,
      probeInterpreter: async (executable) => ({ version: '3.12.3', bits: 32, executable }),
    })
    assert.equal(incompatible.action, 'fail')
    assert.match(incompatible.message, /Refusing to run the Python 3.12 installer/)
    assert.match(incompatible.message, /32 bit/)
  })

  it('detects the default per-user path and persists an adopted override', async (t) => {
    const base = tempDir(t)
    const local = join(base, 'local')
    const fallback = join(local, 'Programs', 'Python', 'Python312', 'python.exe')
    mkdirSync(dirname(fallback), { recursive: true })
    writeFileSync(fallback, 'synthetic placeholder', 'utf8')
    const choice = await chooseExistingPython312({
      env: { LOCALAPPDATA: local },
      queryRegistration: () => '',
      probeInterpreter: async (executable) => ({ version: '3.12.3', bits: 64, executable }),
    })
    assert.equal(choice.action, 'adopt')
    assert.equal(choice.executable, resolve(fallback))

    const root = join(base, 'runtime')
    const L = layout(root)
    ensureDirs(L)
    const overrideDirectory = persistPythonAdoption(L, choice.executable)
    assert.equal(overrideDirectory, dirname(resolve(fallback)))
    assert.equal(L.pythonExe, resolve(fallback))
    assert.equal(readState(L).overrides.python, dirname(resolve(fallback)))
  })
})

describe('override provenance', () => {
  it('does not remove torch or python files that belong to an external venv override', (t) => {
    const base = tempDir(t)
    const root = join(base, 'runtime')
    const externalVenv = join(base, 'external-venv')
    mkdirSync(join(root, 'python'), { recursive: true })
    writeFileSync(join(root, 'python', 'python.exe'), 'synthetic placeholder', 'utf8')
    mkdirSync(join(externalVenv, 'Scripts'), { recursive: true })
    mkdirSync(join(externalVenv, 'Lib', 'site-packages', 'torch'), { recursive: true })
    mkdirSync(join(externalVenv, 'Lib', 'site-packages', 'transformers'), { recursive: true })
    writeFileSync(join(externalVenv, 'Scripts', 'python.exe'), 'synthetic placeholder', 'utf8')
    writeFileSync(join(externalVenv, 'Lib', 'site-packages', 'torch', '__init__.py'), '', 'utf8')
    writeFileSync(join(externalVenv, 'Lib', 'site-packages', 'transformers', '__init__.py'), '', 'utf8')
    writeState(layout(root), {
      installedAt: '2026-01-01T00:00:00.000Z',
      overrides: { 'python-venv': externalVenv },
    })

    const runtime = new Runtime(root)
    const components = runtime.components()
    const torch = components.find((item) => item.name === 'torch')
    assert.equal(torch.status, 'external')
    assert.equal(torch.removable, false)
    assert.throws(() => runtime.removeComponent('torch'), /只能删除/)
    assert.equal(existsSync(join(externalVenv, 'Lib', 'site-packages', 'torch', '__init__.py')), true)

    runtime.removeComponent('python')
    assert.equal(existsSync(join(root, 'python')), false)
    assert.equal(existsSync(join(externalVenv, 'Scripts', 'python.exe')), true)
    assert.equal(existsSync(join(externalVenv, 'Lib', 'site-packages', 'transformers', '__init__.py')), true)
  })
})
