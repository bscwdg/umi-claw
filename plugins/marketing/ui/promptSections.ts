// plugins/marketing/ui/promptSections.ts —— 「当时提示词」分段解析（纯函数，可测）
//
// 为什么需要：文本生成的 prompt 快照会把整个 Context Pack 落库（含知识库全文），
// 真机这条内容有 56,676 字符，其中知识库 4 篇共 55,684 字。整段塞进 <pre> 既看不出重点、
// 也会卡 UI。这里按 `【段名】` 切成段，标字数，知识库/角色状态类默认折叠。
//
// 口径（对抗审查 P1/P2 修正）：
//   - 只认**行首**且**段名在白名单前缀**里的标题（知识库里可能行首出现【本鱼状态】这类伪标题，
//     不能把知识库段截断）
//   - 段名上限 40 字（小红书平台规则段是 23 字，原 20 上限会漏切）
//   - 白名单外的【…】保留在当前段正文里

export interface PromptSection {
  /** 段名（含【】），第一段若不是标题则记「（前言）」 */
  title: string
  /** 段正文（不含标题行） */
  body: string
  /** 段正文 + 标题字符数 */
  chars: number
  /** 是否默认展开：任务/资料/语境/角度/平台规则 → 展开；知识库/未注入 → 折叠 */
  defaultExpanded: boolean
}

/** 这些段默认折叠：通常是大段资料正文，展开会淹没关键信息 */
// 新段名「商家资料库」+ 旧快照里的「商家知识库」都要折叠（历史版本仍会被打开）
// 「用户素材」是场景模式（分享/公告/科普）的唯一事实来源，通常是一大段手填素材 → 折叠
const COLLAPSED_TITLES = ['商家资料库', '商家知识库', '本次未注入的资料', '用户素材']

/** 真正的段标题白名单（段名前缀）。不在这里的行首【…】视为正文 */
const SECTION_PREFIXES = [
  '提示词版本',
  '任务',
  '选题',
  '商家资料',
  '用户素材',
  '老板关注的方向',
  '本次语境',
  '商家知识库',
  '本次未注入的资料',
  '本版角度',
  '发布平台规则'
]

const LINE_HEADING_RE = /^【([^】]{1,40})】/gm

function isSectionTitle(name: string): boolean {
  return SECTION_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** 把提示词快照按白名单段标题切成段（标题行保留在 title，body 为段正文） */
export function splitPromptSections(prompt: string): PromptSection[] {
  const text = String(prompt ?? '')
  if (!text.trim()) return []

  // 先找所有「行首 + 白名单」的切分点
  const cuts: Array<{ index: number; title: string }> = []
  for (const match of text.matchAll(LINE_HEADING_RE)) {
    if (!isSectionTitle(match[1])) continue
    cuts.push({ index: match.index ?? 0, title: match[0] })
  }

  const sections: PromptSection[] = []
  const push = (title: string, raw: string): void => {
    if (!title) {
      const trimmed = raw.trim()
      if (trimmed) {
        sections.push({ title: '（前言）', body: trimmed, chars: trimmed.length, defaultExpanded: true })
      }
      return
    }
    const body = raw.replace(/^\n/, '').trim()
    sections.push({
      title,
      body,
      chars: (title + body).length,
      defaultExpanded: !COLLAPSED_TITLES.some((needle) => title.slice(1, -1).includes(needle))
    })
  }

  if (!cuts.length) {
    push('', text)
    return sections
  }
  const first = cuts[0]
  if (first.index > 0) push('', text.slice(0, first.index))
  cuts.forEach((cut, i) => {
    const end = i + 1 < cuts.length ? cuts[i + 1].index : text.length
    push(cut.title, text.slice(cut.index + cut.title.length, end))
  })
  return sections
}

/** 默认展开状态（key = 段下标） */
export function initialPromptExpanded(sections: PromptSection[]): Record<number, boolean> {
  const expanded: Record<number, boolean> = {}
  sections.forEach((section, index) => {
    expanded[index] = section.defaultExpanded
  })
  return expanded
}
