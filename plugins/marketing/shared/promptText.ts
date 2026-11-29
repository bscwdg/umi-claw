// plugins/marketing/shared/promptText.ts —— 生图提示词的「追加句」共享常量与还原（纯函数）
//
// 为什么放 shared：主进程 imageGen 会在用户描述后追加固定句（比例/构图），而 UI 的
// 「历史配图 → 用此提示词」要把这句话**剥掉**再回填——两边必须用同一份常量，
// 否则会像审查发现的那样：回填 composed 再生成，追加句被追加两次。

export const SINGLE_PROMPT_NOTE = '画面比例 3:4（竖版，适合小红书图文首图），主体清晰、留白干净。'

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 还原用户草稿：去掉主进程追加的固定句（可能出现多次）与因此产生的重复句号。
 * 组图模板（「N 张一组」）不做还原：它描述的是整组语义，回填后由用户自行精简。
 */
export function stripComposedPrompt(raw: string | null | undefined): string {
  let text = String(raw ?? '')
  text = text.replace(new RegExp(`。?${escapeRegExp(SINGLE_PROMPT_NOTE)}`, 'g'), '')
  return text.replace(/。{2,}/g, '。').trim()
}
