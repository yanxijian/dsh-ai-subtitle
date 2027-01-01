/**
 * Short audio clips for human review. Project `audio.wav` is sliced directly;
 * when it was deleted to save space, ffmpeg extracts the same span from the
 * original media. The endpoint never accepts arbitrary files: callers resolve
 * a validated project directory first.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

export const CLIP_DEFAULT_PAD = 0.8
export const CLIP_MAX_PAD = 3
export const CLIP_MAX_SECONDS = 30
const CLIP_MIN_SECONDS = 0.05
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export class ClipError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'ClipError'
    this.status = status
  }
}

/** Normalize a requested span and add a little context on both sides. */
export function normalizeClipRange(start, end, options = {}) {
  const s = Number(start)
  const e = Number(end)
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) {
    throw new ClipError('试听时间范围无效')
  }
  const rawPad = options.pad === undefined ? CLIP_DEFAULT_PAD : Number(options.pad)
  const pad = Number.isFinite(rawPad) ? Math.max(0, Math.min(CLIP_MAX_PAD, rawPad)) : CLIP_DEFAULT_PAD
  const duration = Number(options.duration)
  const hasDuration = Number.isFinite(duration) && duration > 0
  let from = Math.max(0, s - pad)
  let to = e + pad
  if (hasDuration) {
    from = Math.min(from, duration)
    to = Math.min(to, duration)
  }
  if (from >= to || to - from < CLIP_MIN_SECONDS) {
    throw new ClipError('试听时间超出可用音频范围', 404)
  }
  const maxSeconds = Number(options.maxDuration) > 0 ? Number(options.maxDuration) : CLIP_MAX_SECONDS
  if (to - from > maxSeconds) to = from + maxSeconds
  return { start: from, end: to }
}

/** Parse a PCM16 WAV header and return its sample layout and data range. */
export function parseWav(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (data.length < 12 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') {
    throw new ClipError('音频不是有效的 WAV 文件', 500)
  }
  let offset = 12
  let fmt = null
  let payload = null
  while (offset + 8 <= data.length) {
    const id = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    const start = offset + 8
    if (id === 'fmt ') {
      if (start + 16 > data.length) throw new ClipError('WAV 格式信息不完整', 500)
      let format = data.readUInt16LE(start)
      const channels = data.readUInt16LE(start + 2)
      const sampleRate = data.readUInt32LE(start + 4)
      const byteRate = data.readUInt32LE(start + 8)
      const blockAlign = data.readUInt16LE(start + 12)
      const bitsPerSample = data.readUInt16LE(start + 14)
      // WAVE_FORMAT_EXTENSIBLE carries the real format in its first sub-format word.
      if (format === 0xfffe && size >= 40 && start + 26 <= data.length) {
        format = data.readUInt16LE(start + 24)
      }
      fmt = { format, channels, sampleRate, byteRate, blockAlign, bitsPerSample }
    } else if (id === 'data') {
      const available = Math.min(size, data.length - start)
      payload = { offset: start, size: available }
      break
    }
    if (size === 0xffffffff) break
    offset = start + size + (size % 2)
  }
  if (!fmt || !payload) throw new ClipError('WAV 缺少格式或数据块', 500)
  if (fmt.format !== 1 || fmt.bitsPerSample !== 16 || !fmt.channels || !fmt.sampleRate || !fmt.blockAlign) {
    throw new ClipError('仅支持 PCM16 WAV 试听片段', 500)
  }
  return {
    ...fmt,
    dataOffset: payload.offset,
    dataSize: payload.size,
    duration: payload.size / fmt.byteRate,
  }
}

export function buildWavHeader(dataLength, { channels = 1, sampleRate = 16000, bitsPerSample = 16 } = {}) {
  const blockAlign = channels * (bitsPerSample / 8)
  const byteRate = sampleRate * blockAlign
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataLength, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataLength, 40)
  return header
}

/** Slice PCM16 samples, clamp the range to the file and return a self-contained WAV. */
export function clipWavBuffer(buffer, start, end) {
  const info = parseWav(buffer)
  const range = normalizeClipRange(start, end, { pad: 0, duration: info.duration, maxDuration: CLIP_MAX_SECONDS })
  const startFrame = Math.min(Math.floor(range.start * info.sampleRate), Math.floor(info.dataSize / info.blockAlign))
  const endFrame = Math.min(Math.floor(range.end * info.sampleRate), Math.floor(info.dataSize / info.blockAlign))
  if (endFrame <= startFrame) throw new ClipError('试听时间超出可用音频范围', 404)
  const from = info.dataOffset + startFrame * info.blockAlign
  const to = info.dataOffset + endFrame * info.blockAlign
  const samples = buffer.subarray(from, to)
  return {
    buffer: Buffer.concat([buildWavHeader(samples.length, info), samples]),
    start: startFrame / info.sampleRate,
    end: endFrame / info.sampleRate,
    source: 'audio',
  }
}

/** Extract a 16 kHz mono PCM16 clip from video/audio through runtime ffmpeg. */
export function ffmpegClip(ffmpegPath, mediaPath, start, end) {
  return new Promise((resolve, reject) => {
    const duration = Math.max(0.05, end - start)
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', start.toFixed(3), '-t', duration.toFixed(3),
      '-i', mediaPath,
      '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1',
    ]
    let child
    try {
      child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new ClipError(`试听片段提取失败：${String(error && error.message ? error.message : error)}`, 500))
      return
    }
    const chunks = []
    let bytes = 0
    let stderr = ''
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* best effort */ }
      fail(new ClipError('试听片段提取超时', 500))
    }, 20000)
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) {
        try { child.kill() } catch { /* best effort */ }
        fail(new ClipError('试听片段过大', 500))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-1200) })
    child.on('error', (error) => {
      clearTimeout(timer)
      fail(new ClipError(`无法启动 ffmpeg：${String(error && error.message ? error.message : error)}`, 500))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (code !== 0 || bytes === 0) {
        reject(new ClipError('原始媒体中没有可用音频，或 ffmpeg 提取失败' + (stderr ? `：${stderr.trim().slice(-240)}` : ''), 404))
        return
      }
      resolve(Buffer.concat(chunks))
    })
  })
}

/**
 * Resolve a validated project directory to a WAV clip. `audio.wav` is preferred;
 * source-media + ffmpeg is the fallback when audio was removed.
 */
export async function extractProjectClip({ audioPath, mediaPath, ffmpegPath, start, end, pad, duration }) {
  let wavBuffer = null
  if (audioPath && existsSync(audioPath)) {
    try {
      wavBuffer = readFileSync(audioPath)
      const info = parseWav(wavBuffer)
      const range = normalizeClipRange(start, end, { pad, duration: info.duration })
      // The range above already includes the requested padding.
      const clip = clipWavBuffer(wavBuffer, range.start, range.end)
      if (clip.end - clip.start >= CLIP_MIN_SECONDS) {
        return { ...clip, source: 'audio', wav: true }
      }
    } catch (error) {
      if (!mediaPath || !ffmpegPath) throw error
    }
  }
  if (!mediaPath || !existsSync(mediaPath)) {
    throw new ClipError('项目音频已删除，且找不到原始视频；无法试听', 404)
  }
  if (!ffmpegPath || !existsSync(ffmpegPath)) {
    throw new ClipError('项目音频已删除，且运行时 ffmpeg 不可用；无法试听', 404)
  }
  const range = normalizeClipRange(start, end, { pad, duration })
  const buffer = await ffmpegClip(ffmpegPath, mediaPath, range.start, range.end)
  return { buffer, start: range.start, end: range.end, source: 'media', wav: false }
}
