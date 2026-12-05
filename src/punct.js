/**
 * Terminal punctuation for subtitle lines. The house style keeps Japanese
 * question marks and does not add a period at the end, but a question must
 * not lose its mark just because the model left it out.
 */

const QUESTION_MARK = /[?？]$/

/** True when the text already ends with a question mark. */
export function endsWithQuestion(text) {
  return QUESTION_MARK.test(String(text || '').trim())
}

/** Japanese questions end in particles such as ka, no or kana, or a literal ? */
export function isQuestionJp(text) {
  const value = String(text || '').trim()
  if (!value) return false
  if (QUESTION_MARK.test(value)) return true
  return /(か|の|かな|かしら|っけ|でしょうか|ですか|ますか)$/.test(value)
}

/**
 * Give a Chinese line a question mark when either side is a question, and
 * normalize a half-width ? to the full-width form. Everything else is left
 * alone: the subtitle style does not add a closing period.
 */
export function normalizeTerminal(zh, jp) {
  let text = String(zh || '').trim()
  if (!text) return text
  if (/[！!]$/.test(text)) return text.replace(/!$/, '！')
  const question = isQuestionJp(jp) || /[吗呢么]$/.test(text) || QUESTION_MARK.test(text)
  if (!question) return text
  text = text.replace(/[。．.]$/, '').replace(/[?？]+$/, '')
  return text + '？'
}
