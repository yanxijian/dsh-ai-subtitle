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
  return /(かな|かしら|っけ|でしょうか|ですか|ますか|でしょ|でしょう|かい|だい)$/.test(value)
}

/** A Chinese question often needs a question mark even when the Japanese is a bare Wh-word. */
function looksLikeQuestionZh(text) {
  const plain = String(text || '').replace(/[?？]+$/, '')
  // Sentence-final ne (the Chinese particle U+5462) asks a question as often
  // as ma does; treat both as question endings even when the Japanese side
  // has no question mark or ka.
  if (/[吗呢]$/.test(plain)) return true
  if (/么$/.test(plain) && !/(那么|这么)$/.test(plain)) return true
  if (/(对吧|是吧|对不对|好不好|行不行|可不可以)$/.test(plain)) return true
  // Only a leading Wh-word counts here: a statement is not a question just
  // because an interrogative substring appears somewhere inside it. Strip
  // filler prefixes and known non-question phrases before checking.
  let head = plain
  for (let step = 0; step < 3; step += 1) {
    const next = head.replace(/^(?:那么|那|嗯|啊|诶|哎呀|就是|然后|所以|不过|可是|而且|好|哎|来|怎么说呢)[，,\s]*/, '')
    if (next === head) break
    head = next
  }
  if (/^(哪有|哪里哪里|哪儿有)/.test(head)) return false
  return /^(为什么|为何|怎么|怎样|怎么样|如何|哪|哪里|哪个|哪位|谁|什么|是不是|能否|可否|多少|几时|何时|难道)/.test(head)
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
  const question = isQuestionJp(jp) || looksLikeQuestionZh(text)
  // A model-added ? on a statement/filler is a common noise. Keep a question
  // mark only when the Japanese or the Chinese wording actually asks something.
  text = text.replace(/[。．.]+$/, '').replace(/[?？]+$/, '')
  if (!question) return text
  return text + '？'
}
