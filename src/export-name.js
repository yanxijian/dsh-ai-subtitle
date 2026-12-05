import { existsSync, renameSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

/**
 * Rename an existing file to "name (1).ext" (Windows Explorer style), picking
 * the first free number, so a new export can take the original name.
 * @param target - the absolute path the new file will occupy.
 * @returns the backup path, or null when the target did not exist.
 */
export function makeRoom(target) {
  if (!existsSync(target)) return null
  const ext = extname(target)
  const base = basename(target, ext)
  for (let index = 1; index <= 10000; index += 1) {
    const candidate = join(dirname(target), `${base} (${index})${ext}`)
    if (!existsSync(candidate)) {
      renameSync(target, candidate)
      return candidate
    }
  }
  throw new Error(`cannot find a free name for ${target}`)
}
