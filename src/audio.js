import { existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Path of the extracted audio inside a project directory. */
export function projectAudioPath(projectDir) {
  return join(projectDir, 'audio.wav')
}

/**
 * Delete the project's extracted audio and report how many bytes were freed.
 * Cues and asr.json are left untouched.
 * @returns freed bytes, or null when the file was already absent.
 */
export function removeProjectAudio(projectDir) {
  const file = projectAudioPath(projectDir)
  if (!existsSync(file)) return null
  const freed = statSync(file).size
  rmSync(file, { force: true })
  return freed
}
