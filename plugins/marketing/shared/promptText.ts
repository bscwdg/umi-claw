// plugins/marketing/shared/promptText.ts —— 生图提示词的组装/还原（纯函数，可测）
//
// 为什么放 shared：主进程 imageGen 会在用户描述后追加固定句（比例/构图），而 UI 的
// 「生成前确认」「历史配图 → 用此提示词」都要看到/还原**同一份**文本——两边必须共用同一份
// 常量与组装函数，否则会像审查发现的那样：回填 composed 再生成，追加句被追加两次。
//
// 组装口径（2026-12 起）：逐张生成。每张图的最终提示词 = 用户描述 + 固定画面句；
// skill 侧不再传 `--sequential/--count`（v5.2.6 内置模型不支持），也不再让它偷偷 optimize
// （--optimize false），所以这里组装出来的就是**实际发给生图模型**的提示词。

export const SINGLE_PROMPT_NOTE = '画面比例 3:4（竖版，适合小红书图文首图），主体清晰、留白干净。'

/** 单条最终提示词上限：确认页 textarea、方案组装与历史索引共用。
 * 取值 1600：逐页提示词含画面/文字/构图/风格/参考图/负面约束，600 会截掉学习风格的长 prompt（对抗审查 F4）；
 * 同时仍低于 skill 的 3000 上限。 */
export const IMAGE_FINAL_PROMPT_MAX = 1600

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 单张图的最终提示词：描述（先剥掉历史追加句，避免重复/截断后残留）+ 固定画面句。
 * 只在这里拼一次——UI 确认页展示的就是这个值，生成时按 final 模式原样下发。
 */
export function composeSinglePrompt(description: string | null | undefined): string {
  const text = stripComposedPrompt(description).replace(/。+$/, '')
  if (!text) return ''
  return `${text}。${SINGLE_PROMPT_NOTE}`
}

/**
 * N 张图的最终提示词列表：不足 count 时循环取用（历史调用方只传 1 条描述）。
 * 与 domain/imageGen 的 raw 模式同源，避免「确认页看到的」和「实际发送的」出现漂移。
 */
export function composePromptList(prompts: string[] | null | undefined, count: number): string[] {
  const items = (Array.isArray(prompts) ? prompts : [])
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
  if (!items.length) return []
  const total = Math.max(1, Math.floor(Number(count) || 1))
  return Array.from({ length: total }, (_, index) => composeSinglePrompt(items[index % items.length]))
}

/**
 * 还原用户草稿：去掉主进程追加的固定句（可能出现多次）与因此产生的重复句号。
 * 逐张生成后不再有组图模板，但保留这个兜底：老索引里可能存着历史组图提示词。
 */
export function stripComposedPrompt(raw: string | null | undefined): string {
  let text = String(raw ?? '')
  text = text.replace(new RegExp(`。?${escapeRegExp(SINGLE_PROMPT_NOTE)}`, 'g'), '')
  return text.replace(/。{2,}/g, '。').trim()
}
