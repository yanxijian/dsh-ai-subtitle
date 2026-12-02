/** Worker progress strings are English; the panel shows them verbatim. */
export function transcribeMessage(message) {
  const text = String(message || '').trim()
  if (!text) return ''
  let match = text.match(/^loading (.+)$/)
  if (match) return `加载模型 ${match[1]}`
  match = text.match(/^(\d+) speech regions$/)
  if (match) return `共 ${match[1]} 段语音`
  match = text.match(/^region (\d+)\/(\d+)$/)
  if (match) return `已识别 ${match[1]}/${match[2]} 段`
  match = text.match(/^fragments=(\d+)$/)
  if (match) return `共 ${match[1]} 条`
  if (text === 'done') return '完成'
  if (text === 'reading duration') return '读取时长'
  if (text === 'extracting 16 kHz mono wav') return '提取音频'
  if (text === 'loading model') return '加载模型'
  if (text === 'reading fragments') return '整理识别结果'
  return text
}
