import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

import { readState, writeState } from './paths.js'

/** Recent media paths the user actually transcribed, newest first. */
export function recentMedia(runtime, limit = 12) {
  const state = readState(runtime.L)
  const list = Array.isArray(state.recentMedia) ? state.recentMedia : []
  return list.filter((item) => typeof item === 'string' && item && existsSync(item)).slice(0, limit)
}

export function rememberMedia(runtime, media) {
  const state = readState(runtime.L)
  const list = (Array.isArray(state.recentMedia) ? state.recentMedia : []).filter((item) => item !== media)
  list.unshift(media)
  writeState(runtime.L, { recentMedia: list.slice(0, 12) })
}

/** Folders worth jumping to: the parents of recent media plus the projects folder. */
export function recentDirs(runtime, limit = 10) {
  const dirs = []
  const seen = new Set()
  for (const file of recentMedia(runtime, 40)) {
    const dir = dirname(file)
    if (!seen.has(dir) && existsSync(dir)) {
      seen.add(dir)
      dirs.push(dir)
    }
  }
  const projects = runtime.projectRoot
  if (projects && !seen.has(projects) && existsSync(projects)) dirs.push(projects)
  return dirs.slice(0, limit)
}
