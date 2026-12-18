import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'

function rotateBackups(target, keep) {
  for (let index = keep - 1; index >= 1; index -= 1) {
    const from = index === 1 ? `${target}.bak` : `${target}.bak.${index - 1}`
    const to = `${target}.bak.${index}`
    if (!existsSync(from)) continue
    rmSync(to, { force: true })
    renameSync(from, to)
  }
  rmSync(`${target}.bak.${keep}`, { force: true })
  copyFileSync(target, `${target}.bak`)
}

/**
 * Write a text file from a sibling temp file, fsync it, then rename it over
 * the target. A crash never leaves a truncated target; callers can opt into
 * rotating `.bak` copies for user-edited project files.
 */
export function writeTextAtomic(path, text, options = {}) {
  const target = resolve(path)
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  const keep = Number.isInteger(options.backups) ? Math.max(0, options.backups) : 0
  const temp = join(dir, `.${basename(target)}.${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`)
  let fd
  try {
    fd = openSync(temp, 'wx')
    writeFileSync(fd, Buffer.from(text, 'utf8'))
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    if (keep > 0 && existsSync(target)) rotateBackups(target, keep)
    renameSync(temp, target)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
    rmSync(temp, { force: true })
    throw error
  }
}

export function writeJsonAtomic(path, value, options = {}) {
  const indent = options.indent === undefined ? 1 : options.indent
  const newline = options.newline === false ? '' : '\n'
  return writeTextAtomic(path, JSON.stringify(value, null, indent) + newline, options)
}
