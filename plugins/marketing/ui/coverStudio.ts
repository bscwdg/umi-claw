// plugins/marketing/ui/coverStudio.ts —— 「只出封面」纯逻辑：主题/标题/描述/风格 → 逐页提示词与方案摘要
//
// 为什么单独抽：这个入口不写文案、不建内容记录、不注入商家资料，用户只想按一个主题/标题直接出封面。
// 输入输出全部是纯数据/纯函数，才能在 Node 侧打真源码断言（不挂 Vue），也避免组件里散落拼接规则。
//
// 口径（2026-12 用户拍板）：
//   - 只出封面：1 张固定封面；≥2 张沿用 imagePlan 的默认用途编排（封面/内容/细节/结尾）；
//   - 中性口吻：不假设用户是商家，默认主体用「封面主题」，提示词不写促销/品牌；
//   - 提示词只经 imagePlan.composePagePrompt 组装，风格/用途也取 imagePlan 的同一份库，
//     不复制模板（否则两处结构迟早漂移，且改一处不会同步另一处）。

import {
  IMAGE_ROLES,
  IMAGE_STYLES,
  clipImageText,
  composePagePrompt,
  defaultRolesForCount,
  extractSentences,
  findImageRole,
  findImageStyle,
  type ImageRoleId,
  type ImageStyle
} from './imagePlan'

/** 输入预算：与组件输入框 maxlength 同口径（title 再进 prompt 时 composePagePrompt 会压到 ≤7 字） */
export const COVER_TOPIC_MAX = 30
export const COVER_TITLE_MAX = 20
export const COVER_DESCRIPTION_MAX = 300
/** 参考图：上传最多 5 张、单页最多用 3 张（与 domain/imageGen 的 referenceImages 每页上限一致） */
export const COVER_REFERENCE_MAX = 5
export const COVER_PAGE_REFERENCE_MAX = 3
/** 生成目录名（runId）白名单：与 domain/imageGen 的 RUN_ID_RE 同口径（会拼进文件路径） */
export const COVER_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export interface CoverStudioInput {
  /** 主题（与标题至少填一项） */
  topic?: string | null
  /** 标题（与主题至少填一项） */
  title?: string | null
  /** 补充画面描述（可选）：同时当作内容页要点与画面补充 */
  description?: string | null
  /** 张数 1–4（缺省/非法按 1） */
  count?: number
  /** 风格 id（未知/空回落风格库第一个） */
  styleId?: string | null
  /**
   * 用途覆盖（可选）：只认 IMAGE_ROLES 里的 id；重复去重、未知丢弃、不足按默认编排补齐。
   * 不传时完全按 defaultRolesForCount（1=封面，≥2 封面+内容+细节+结尾）。
   */
  roleIds?: string[] | null
  /** 风格库（内置 + 已学风格由 UI 合并后传入；缺省只用内置） */
  styles?: ImageStyle[] | null
  /** 参考图 dataURL（0–5 张，同一组逐页复用；单页实际只用前 3 张） */
  references?: string[] | null
}

export interface CoverStudioPage {
  role: ImageRoleId
  roleName: string
  /** 图上的主标题（已按用途裁剪；详情/场景页为空） */
  title: string
  /** 副标题/要点 */
  points: string[]
  /** 画面描述（进提示词） */
  visual: string
  /** 方案卡展示用的摘要（不受 prompt 字数裁剪） */
  summary: string
  /** 最终提示词（确认页可改；生成时原样发送） */
  prompt: string
  /** 这一页实际会带的参考图（≤3 张，整组相同） */
  references: string[]
}

export interface CoverStudioPlan {
  styleId: string
  styleName: string
  styleTagline: string
  /** 用于画面主体的主题（topic 优先，否则 title） */
  subject: string
  /** 用户输入的标题（已按输入预算裁剪；可能为空） */
  title: string
  count: number
  pages: CoverStudioPage[]
  /** 方案摘要（UI 顶部一句话：几页、什么风格、用途顺序） */
  summary: string
}

/** 按 code point 截断，避免切开 emoji 代理对 */
function clip(text: string, max: number): string {
  const chars = Array.from(String(text ?? '').trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function plainText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 张数夹紧：非数字/0/负数按 1，超过 4 按 4（与 imagePlan.defaultRolesForCount 同口径） */
export function normalizeCoverCount(count: unknown): number {
  const value = Math.floor(Number(count))
  if (!Number.isFinite(value) || value < 1) return 1
  return Math.min(4, value)
}

/**
 * 用途编排：不传 roleIds 直接用默认编排；传了则先按用户顺序取合法且不重复的，
 * 不足的用默认编排补齐（否则「选 3 张却只有 1 个用途」会让生成条数与张数对不上）。
 */
export function resolveCoverRoles(count: unknown, roleIds?: string[] | null): ImageRoleId[] {
  const total = normalizeCoverCount(count)
  const defaults = defaultRolesForCount(total)
  if (!Array.isArray(roleIds) || !roleIds.length) return defaults
  const known = new Set<string>(IMAGE_ROLES.map((role) => role.id))
  const picked: ImageRoleId[] = []
  for (const raw of roleIds) {
    const id = String(raw ?? '').trim()
    if (!known.has(id) || picked.includes(id as ImageRoleId)) continue
    picked.push(id as ImageRoleId)
    if (picked.length >= total) return picked
  }
  for (const id of defaults) {
    if (picked.length >= total) break
    if (!picked.includes(id)) picked.push(id)
  }
  return picked.slice(0, total)
}

/** 参考图归一化：只留合法图片 dataURL、去重、最多 5 张（单页再用前 3 张） */
export function normalizeCoverReferences(references?: string[] | null): string[] {
  if (!Array.isArray(references) || !references.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of references) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,/.test(value)) continue
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= COVER_REFERENCE_MAX) break
  }
  return out
}

/**
 * 生成式目录名（runId）：只含安全字符，供 assets/<runId> 落盘与读回。
 * now/random 可注入，纯函数可断言（同毫秒并发也不能撞）。
 */
export function createCoverRunId(now: number = Date.now(), random: () => number = Math.random): string {
  const stamp = Math.max(0, Math.floor(Number(now) || 0)).toString(36)
  const noise = Math.floor(Math.abs(Number(random()) || 0) * 36 ** 6)
    .toString(36)
    .slice(0, 6)
  return `cover-${stamp}-${noise || '0'}`
}

function buildPageContent(
  role: ImageRoleId,
  base: { subject: string; title: string; description: string; points: string[] }
): { title: string; points: string[]; visual: string; summary: string } {
  const { subject, title, description, points } = base
  const pointsFallback = points.length ? points : [clip(subject, 20)]
  const sceneSuffix = description ? `；${clip(description, 120)}` : ''
  switch (role) {
    case 'cover':
      return {
        // 方案页保留较长标题（≤14）：composePagePrompt 会按封面版式做 7 字「语义截断」，
        // 确认页据此显示「原标题 → 图上文字」，避免用户以为标题被无规则吞掉
        title: clip(title || subject, 14),
        points: [clipImageText(description || subject, 15)],
        visual: `${subject}作为画面主体，突出最有记忆点的特征${sceneSuffix}`,
        summary: clip(title || subject, 30)
      }
    case 'content':
      return {
        title: clip('看点速览', 10),
        points: pointsFallback,
        visual: `${subject}的内容卡片/信息图，把「${pointsFallback.join('、')}」视觉化`,
        summary: pointsFallback.join(' / ')
      }
    case 'steps':
      return {
        title: clip('按步骤看', 8),
        points: pointsFallback,
        visual: `把「${pointsFallback.join('、')}」拆成 1/2/3 三步的画面${sceneSuffix}`,
        summary: pointsFallback.map((point, index) => `${index + 1}. ${point}`).join(' / ')
      }
    case 'detail':
      return {
        title: '',
        points: [],
        visual: `${subject}的局部特写：材质/纹理/细节，浅景深，突出质感${sceneSuffix}`,
        summary: `${subject}的局部特写`
      }
    case 'scene':
      return {
        title: '',
        points: [],
        visual: `${subject}的真实使用场景：环境细节、自然光、有使用痕迹${sceneSuffix}`,
        summary: `${subject}的真实场景`
      }
    case 'compare':
      return {
        title: '',
        points: [clip('普通', 6), clip('更好', 6)],
        visual: `左右对比「普通做法」与「更好的做法」，用两张卡片呈现${subject}的差异`,
        summary: `普通做法 vs 更好的做法（${subject}）`
      }
    case 'quote': {
      const quote = clip(description || subject, 18)
      return {
        title: quote,
        points: [],
        visual: `把「${quote}」做成大字金句图，背景简洁`,
        summary: quote
      }
    }
    case 'ending':
      return {
        title: clip('先收藏', 7),
        points: [clip('下次直接用', 8)],
        visual: '延续整组风格的收尾页，画面简洁，留出行动语位置',
        summary: '先收藏 / 下次直接用'
      }
    default:
      return {
        title: clip(title || subject, 14),
        points: [],
        visual: subject,
        summary: clip(title || subject, 30)
      }
  }
}

/**
 * 组装「只出封面」方案：至少要有主题或标题，否则显式抛错（不偷偷造一个空封面去付费生成）。
 * 其余非法输入全部兜底：张数夹到 1–4、未知风格回落第一个、用途去重/补齐、参考图去重/裁剪。
 */
export function buildCoverStudioPlan(input: CoverStudioInput): CoverStudioPlan {
  const topic = clip(plainText(input?.topic), COVER_TOPIC_MAX)
  const title = clip(plainText(input?.title), COVER_TITLE_MAX)
  if (!topic && !title) throw new Error('至少填写主题或标题')
  const description = clip(plainText(input?.description), COVER_DESCRIPTION_MAX)
  const subject = topic || title
  const styles = input?.styles?.length ? input.styles : IMAGE_STYLES
  const style = findImageStyle(input?.styleId, styles)
  const count = normalizeCoverCount(input?.count)
  const roles = resolveCoverRoles(count, input?.roleIds)
  // 参考图整组复用；composePagePrompt 的参考图指令与 domain 的每页 3 张上限同口径
  const references = normalizeCoverReferences(input?.references).slice(0, COVER_PAGE_REFERENCE_MAX)
  const points = extractSentences(description, 5)
  const pages: CoverStudioPage[] = roles.map((roleId) => {
    const role = findImageRole(roleId)
    const content = buildPageContent(roleId, { subject, title, description, points })
    return {
      role: role.id,
      roleName: role.name,
      ...content,
      prompt: composePagePrompt({
        style,
        role,
        title: content.title,
        points: content.points,
        visual: content.visual,
        referenceCount: references.length
      }),
      references: [...references]
    }
  })
  return {
    styleId: style.id,
    styleName: style.name,
    styleTagline: style.tagline,
    subject,
    title,
    count: pages.length,
    pages,
    summary: `共 ${pages.length} 页 · ${style.name}：${pages.map((page) => page.roleName).join(' → ')}`
  }
}
