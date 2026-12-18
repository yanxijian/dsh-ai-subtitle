import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic.js'

/** Per-project user state lives beside the projects, not inside them. */
export function registryPath(root) {
  return join(root, 'registry.json')
}

export function loadRegistry(root) {
  const path = registryPath(root)
  if (!existsSync(path)) return { version: 1, projects: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { version: 1, projects: {} }
    return { version: 1, projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {} }
  } catch {
    return { version: 1, projects: {} }
  }
}

export function saveRegistry(root, registry) {
  writeJsonAtomic(registryPath(root), registry, { indent: 1, backups: 1 })
}

export function patchProject(root, dir, patch) {
  const registry = loadRegistry(root)
  const current = registry.projects[dir] || {}
  const next = { ...current, ...patch }
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
  registry.projects[dir] = next
  saveRegistry(root, registry)
  return next
}

export function forgetProject(root, dir) {
  const registry = loadRegistry(root)
  delete registry.projects[dir]
  saveRegistry(root, registry)
}
