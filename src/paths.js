import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { writeJsonAtomic } from './atomic.js'

export function defaultRoot() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return join(base, 'DshSubtitle')
}

/** A moved runtime remembers where it went; the pointer outlives the folder. */
export function pointerPath() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return join(base, 'DshSubtitle.location.json')
}

export function resolveDefaultRoot() {
  try {
    const pointer = JSON.parse(readFileSync(pointerPath(), 'utf8'))
    if (pointer && typeof pointer.root === 'string' && existsSync(pointer.root)) return pointer.root
  } catch {
    // no pointer yet
  }
  return defaultRoot()
}

export function writePointer(root) {
  try {
    writeJsonAtomic(pointerPath(), { root, updatedAt: new Date().toISOString() }, { indent: 1, backups: 0 })
  } catch {
    // a read-only LOCALAPPDATA should not fail a migration
  }
}

/** Projects default to the user's Documents folder so they are easy to find and back up. */
export function defaultProjectsDir() {
  let documents = ''
  try {
    documents = join(homedir(), 'Documents')
  } catch {
    documents = ''
  }
  return join(documents || homedir(), 'DshSubtitle', 'projects')
}

export function layout(root) {
  const bin = join(root, 'bin')
  const venv = join(root, 'venv')
  return {
    root,
    bin,
    ffmpeg: join(bin, 'ffmpeg.exe'),
    ffprobe: join(bin, 'ffprobe.exe'),
    pythonDir: join(root, 'python'),
    pythonExe: join(root, 'python', 'python.exe'),
    venv,
    venvPython: join(venv, 'Scripts', 'python.exe'),
    venvLib: join(venv, 'Lib', 'site-packages'),
    cache: join(root, 'cache'),
    models: join(root, 'models'),
    projects: join(root, 'projects'),
    logs: join(root, 'logs'),
    state: join(root, 'state.json'),
  }
}

export function ensureDirs(L) {
  for (const dir of [L.root, L.bin, L.cache, L.models, L.projects, L.logs]) {
    mkdirSync(dir, { recursive: true })
  }
}

export function readState(L) {
  try {
    return JSON.parse(readFileSync(L.state, 'utf8'))
  } catch {
    return {}
  }
}

export function writeState(L, patch) {
  const next = { ...readState(L), ...patch }
  writeJsonAtomic(L.state, next, { indent: 2, backups: 1 })
  return next
}

export function packageDir() {
  return fileURLToPath(new URL('..', import.meta.url))
}
