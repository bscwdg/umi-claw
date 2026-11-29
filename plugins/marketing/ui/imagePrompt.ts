// plugins/marketing/ui/imagePrompt.ts —— 生图提示词构造（纯函数，可测）
//
// 为什么单独抽：原先配图提示词是「选题 + 正文前 300 字」直接拼给模型——
// 正文是营销文案（"先说结论…职场人能直接用上的部分…"），不是画面描述，
// 既长（400+ 字符）又容易把图带偏；而且用户没有地方改。
//
// 现在的口径：
//   - 默认从「选题/标题 + 正文第一句（≤60 字）」抽一个短描述（≤160 字）
//   - 用户在配图区可以改；留空时回落到默认
//   - 画面比例/画质词由主进程与 skill 追加，这里不重复
//
// 边界（对抗审查 P6）：
//   - 按 Unicode code point 截断（不能把 emoji 代理对切成 �）
//   - 预留风格后缀长度：长标题也不能把「（…封面风格）」整体切掉
//   - topic 只有空白时回落到 title

export const IMAGE_PROMPT_MAX = 160
const FIRST_SENTENCE_MAX = 60
const STYLE_SUFFIX = '（场景真实，画面干净，小红书封面风格）'

/** 按 code point 截断，避免切开 emoji 代理对 */
function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/** 去掉 markdown 记号与多余空白：提示词是给模型看的画面描述，不是排版文本 */
function plainText(raw: string): string {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 取正文第一句（截断到 60 字），作为画面主体线索 */
function firstSentence(content: string): string {
  const text = plainText(content)
  if (!text) return ''
  const sentence = text.split(/[。！？!?；;\n]/).map((s) => s.trim()).find(Boolean) ?? ''
  return clip(sentence, FIRST_SENTENCE_MAX)
}

export interface ImagePromptInput {
  topic?: string | null
  title?: string | null
  content?: string | null
}

/** 默认生图提示词：主体（选题/标题）+ 一句画面线索 + 封面取向 */
export function deriveImagePrompt(input: ImagePromptInput): string {
  const subject = plainText(String(input.topic ?? '')) || plainText(String(input.title ?? '')) || '商家主推卖点'
  const clue = firstSentence(String(input.content ?? ''))
  const base = clue ? `${subject}：${clue}` : subject
  const budget = Math.max(12, IMAGE_PROMPT_MAX - STYLE_SUFFIX.length)
  return clip(base, budget) + STYLE_SUFFIX
}

/**
 * 归一化用户输入：空 → 默认；超长截断；压平换行。
 * 返回**实际会发给模型**的提示词（调用方应把它写回输入框，让用户看到最终值）。
 */
export function normalizeImagePrompt(raw: string | null | undefined, fallback: string): string {
  const cleaned = plainText(String(raw ?? ''))
  if (!cleaned) return fallback
  return clip(cleaned, IMAGE_PROMPT_MAX)
}
