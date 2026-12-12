// plugins/marketing/ui/imagePlan.ts —— 小红书「一套图方案」：风格库 / 页面用途 / 方案提案 / 提示词组装
//
// 为什么单独抽：内容中心的配图从「N 张同风格封面」升级为「封面 + 内容页 + 细节 + 结尾」的编排。
// 方案、风格、用途、提示词全部是纯数据/纯函数，才能在 Node 侧打真源码断言（不挂 Vue）。
//
// 口径（2026-12 用户拍板）：
//   - 纯 AI 生图（不做 HTML 叠字）：中文标题直接进 prompt，所以严格限制字数（主标题 ≤7、副标题 ≤15）；
//   - 先出 2–3 套方案再生成（避免生成完才后悔）；
//   - 风格丰富：12 个风格包，整组选 1 个，单页可换；
//   - 支持参考图：页面可带 1–3 张参考图（Seedream 图生图），提示词里写清「参考图 1 是什么、怎么用」。

export type ImageRoleId =
  | 'cover'
  | 'content'
  | 'steps'
  | 'detail'
  | 'scene'
  | 'compare'
  | 'quote'
  | 'ending'

export interface ImageStyle {
  id: string
  name: string
  /** 一句话风格说明（给 UI 选风格看） */
  tagline: string
  /** 写进 prompt 的视觉语言（颜色/光线/质感/构图倾向） */
  prompt: string
  /** 适合的页面用途（用于方案推荐） */
  bestFor: ImageRoleId[]
}

export interface ImageRole {
  id: ImageRoleId
  name: string
  /** 这页要放什么（UI 提示） */
  hint: string
  /** 画面语言/构图约束（进 prompt） */
  composition: string
  /** 文字策略（进 prompt） */
  textRule: string
}

export const IMAGE_STYLES: ImageStyle[] = [
  {
    id: 'lifestyle-real',
    name: '生活实拍感',
    tagline: '自然窗光、真实使用痕迹，像用户随手拍',
    prompt:
      '真实生活随拍感，自然窗光/暖色台灯，轻度胶片颗粒，生活化道具与使用痕迹，不做棚拍白底、不做广告成片感',
    bestFor: ['cover', 'scene', 'detail', 'ending']
  },
  {
    id: 'hand-note',
    name: '手绘笔记',
    tagline: '奶油纸张、手写/书法标题、手绘小图标',
    prompt:
      '奶油色纸张质感，轻微方格线/纸张褶皱，手写或书法风格中文标题，手绘小图标与胶带/印章点缀，温暖治愈',
    bestFor: ['cover', 'content', 'steps', 'quote']
  },
  {
    id: 'dark-bigtext',
    name: '深色大字',
    tagline: '深色渐变 + 超大标题，强冲击',
    prompt:
      '深色渐变背景（墨黑/深灰），超大超粗中文标题占据画面主体，强对比，人物或产品做前景，点击欲强',
    bestFor: ['cover', 'quote', 'ending']
  },
  {
    id: 'minimal',
    name: '极简留白',
    tagline: '大面积留白，文字是唯一视觉锤',
    prompt:
      '极简留白，浅色/米白背景，大面积呼吸空间，文字层级清晰，装饰元素极少，克制干净',
    bestFor: ['cover', 'content', 'quote']
  },
  {
    id: 'flat-color',
    name: '纯色扁平',
    tagline: '纯色背景 + 抠图感主体，干净清爽',
    prompt:
      '纯色扁平背景（低饱和），主体/产品抠图感或近大远小透视，少量扁平图标，高饱和主体 + 低饱和背景',
    bestFor: ['cover', 'content', 'detail']
  },
  {
    id: 'compare-card',
    name: '对比卡片',
    tagline: '前后/好坏两张卡片推向镜头',
    prompt:
      '对比卡片构图，一大一小/一明一暗两张卡片推向镜头，强烈近大远小透视，背景深色衬托对比，标签清楚',
    bestFor: ['compare', 'content']
  },
  {
    id: 'collage',
    name: '海报拼贴',
    tagline: '多素材分层叠加，杂志感纵深',
    prompt:
      '海报拼贴构图，前景/中景/后景多层素材叠加、有遮挡与投影，杂志编辑感，背景深色衬托层次',
    bestFor: ['cover', 'scene', 'content']
  },
  {
    id: 'info-dense',
    name: '高密度信息图',
    tagline: '浅底、大数字、清晰层级，像干货卡片',
    prompt:
      '高密度信息图，浅色底，大数字/关键词做视觉锚点，标题-要点-注释层级分明，排版整齐，适合手机竖屏阅读',
    bestFor: ['content', 'steps', 'compare']
  },
  {
    id: 'dark-gold',
    name: '暗金海报',
    tagline: '深色磨砂底 + 金色大字，发布/揭秘感',
    prompt:
      '深色磨砂质感背景，金色/香槟色大字与徽章装饰，高级发布感，强对比，画面有分量',
    bestFor: ['cover', 'quote', 'ending']
  },
  {
    id: 'store-scene',
    name: '探店氛围',
    tagline: '环境占比高、暖光、有人气',
    prompt:
      '探店氛围，真实门店/咖啡馆环境，暖色灯光，招牌产品或招牌菜作为视觉中心，环境细节丰富但不杂乱',
    bestFor: ['cover', 'scene', 'detail']
  },
  {
    id: 'portrait-local',
    name: '人物局部实拍',
    tagline: '只露手/半脸/侧影，真实皮肤质感',
    prompt:
      '人物局部出镜（手部/半脸/侧影），真实皮肤与材质，浅景深，自然光，避免塑料磨皮与夸张表情',
    bestFor: ['cover', 'detail', 'scene']
  },
  {
    id: 'illustration-3d',
    name: '插画 / 3D',
    tagline: '统一角色、柔和配色、手办质感',
    prompt:
      '原创插画/3D 插画风，统一角色形象，柔和配色，黏土或手办质感，干净背景，可爱但有设计感',
    bestFor: ['cover', 'content', 'ending']
  }
]

export const IMAGE_ROLES: ImageRole[] = [
  {
    id: 'cover',
    name: '封面',
    hint: '第一张，负责点击：主标题 + 副标题 + 强视觉主体',
    composition: '主体清晰、强对比、标题区域留白；关键元素距画面四边 ≥10%',
    textRule: '主标题 ≤7 字、副标题 ≤15 字，字号大、层级明显'
  },
  {
    id: 'content',
    name: '内容页',
    hint: '第二张起，负责讲清楚：3–5 个要点',
    composition: '信息层级清楚、分点排列、留出呼吸空间；不要整页塞满',
    textRule: '小标题 ≤10 字，每个要点 ≤20 字，最多 5 条'
  },
  {
    id: 'steps',
    name: '步骤页',
    hint: '教程/攻略：按 1/2/3 步骤展示',
    composition: '编号或流程箭头，每步一个画面/区域，顺序清晰',
    textRule: '步骤名 ≤8 字，每步说明 ≤15 字'
  },
  {
    id: 'detail',
    name: '细节/特写',
    hint: '产品材质、局部、使用动作',
    composition: '微距/浅景深、主体占画面 50–70%、背景干净',
    textRule: '尽量不出现文字，最多一行小字'
  },
  {
    id: 'scene',
    name: '场景/氛围',
    hint: '使用现场、环境、探店氛围',
    composition: '环境占主体、自然光、有人使用痕迹；不要摆拍感',
    textRule: '最多一行小字'
  },
  {
    id: 'compare',
    name: '对比图',
    hint: 'before/after、好坏对比、测评',
    composition: '左右或上下对比、两张卡片/两个状态，中间可加箭头',
    textRule: '只标对比标签（如「普通 / 高点击」），≤6 字'
  },
  {
    id: 'quote',
    name: '金句/观点',
    hint: '把正文里最值得收藏的一句话做成大字图',
    composition: '纯色/留白背景，文字是唯一主体，装饰极少',
    textRule: '一句金句 ≤18 字，可拆两行'
  },
  {
    id: 'ending',
    name: '结尾/引导',
    hint: '总结 + 收藏/关注/评论引导',
    composition: '延续整组风格，信息少，收尾感',
    textRule: '主文案 ≤10 字，行动语 ≤8 字'
  }
]

const ROLE_BY_ID = new Map<string, ImageRole>(IMAGE_ROLES.map((role) => [role.id, role]))

export function findImageStyle(id: string | null | undefined, styles: ImageStyle[] = IMAGE_STYLES): ImageStyle {
  const key = String(id ?? '')
  return styles.find((style) => style.id === key) ?? styles[0] ?? IMAGE_STYLES[0]
}

export function findImageRole(id: string | null | undefined): ImageRole {
  return ROLE_BY_ID.get(String(id ?? '')) ?? IMAGE_ROLES[0]
}

/** 默认用途编排：1 封面；2 封面+内容；3 封面+内容+细节；4 封面+内容+细节+结尾 */
export function defaultRolesForCount(count: number): ImageRoleId[] {
  const total = Math.max(1, Math.min(4, Math.floor(Number(count) || 1)))
  const plans: Record<number, ImageRoleId[]> = {
    1: ['cover'],
    2: ['cover', 'content'],
    3: ['cover', 'content', 'detail'],
    4: ['cover', 'content', 'detail', 'ending']
  }
  return [...plans[total]]
}

export interface ImagePagePlan {
  role: ImageRoleId
  /** 页面主标题（封面/金句/结尾用；进 prompt 时按字数裁剪） */
  title: string
  /** 页面副标题/要点（内容页/步骤页用） */
  points: string[]
  /** 画面描述（用户可改） */
  visual: string
  /** 方案卡展示用的完整摘要（不受 prompt 字数裁剪影响，避免「内容被裁剪」误解） */
  summary?: string
  /** 最终提示词（确认页展示/可编辑；生成时原样发送） */
  prompt: string
  /** 参考图（data URL；图生图时作为参考，最多 3 张） */
  references: string[]
}

export interface ImagePlanProposal {
  key: string
  styleId: string
  styleName: string
  reason: string
  pages: ImagePagePlan[]
}

export interface ImagePlanInput {
  topic?: string | null
  title?: string | null
  content?: string | null
}

/** 文案截断（按 code point，避免切坏 emoji） */
function clip(text: string, max: number): string {
  const chars = Array.from(String(text ?? '').trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

/** 从正文抽句子（去 markdown/空白，按中文标点切） */
export function extractSentences(content: string | null | undefined, max = 8): string[] {
  const text = String(content ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return []
  return text
    .split(/[。！？!?；;\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((item) => clip(item, 20))
}

/** 方案里每页的标题/要点：第一页用标题，内容页用正文句子，末页给行动语 */
export function pageContentForRole(
  role: ImageRoleId,
  input: ImagePlanInput,
  sentences: string[]
): { title: string; points: string[]; visual: string; summary: string } {
  const subject = clip(String(input.topic ?? '').trim() || String(input.title ?? '').trim() || '商家主推卖点', 18)
  const rawTitle = String(input.title ?? '').trim() || String(input.topic ?? '').trim() || subject
  const articleTitle = clip(rawTitle, 14)
  // 方案卡展示用：最多 40 字（远大于图上标题的 7 字限制），避免「内容被裁剪」的误解
  const displayTitle = clip(rawTitle, 40)
  switch (role) {
    case 'cover':
      return {
        title: clip(articleTitle, 7),
        points: [clip(`${subject}`, 15)],
        visual: `${subject}作为画面主体，突出其最有记忆点的特征，背景/道具围绕它展开`,
        summary: `${displayTitle}（图上标题会压到 7 字以内）`
      }
    case 'content': {
      const points = (sentences.length ? sentences : [subject]).slice(0, 3)
      return {
        title: clip('这篇讲什么', 10),
        points,
        visual: `${subject}相关的内容卡片/信息图，把「${points.join('、')}」视觉化`,
        summary: points.join(' / ')
      }
    }
    case 'steps': {
      const points = (sentences.length ? sentences : [subject]).slice(0, 3)
      return {
        title: clip('按步骤来', 8),
        points,
        visual: `把「${points.join('、')}」拆成 1/2/3 三步的画面`,
        summary: points.map((point, index) => `${index + 1}. ${point}`).join(' / ')
      }
    }
    case 'detail':
      return {
        title: '',
        points: [],
        visual: `${subject}的局部特写：材质/纹理/使用动作，浅景深，突出细节品质`,
        summary: `${subject}的材质/使用动作特写`
      }
    case 'scene':
      return {
        title: '',
        points: [],
        visual: `${subject}的使用场景/环境：真实空间、自然光、有人使用痕迹`,
        summary: `${subject}的真实使用环境`
      }
    case 'compare':
      return {
        title: '',
        points: [clip('普通', 6), clip('高点击', 6)],
        visual: `左右对比「普通做法」与「更好的做法」，用两张卡片/两个状态呈现${subject}的差异`,
        summary: `普通做法 vs 高点击做法（${subject}）`
      }
    case 'quote': {
      const quote = clip(sentences[0] ?? subject, 18)
      return { title: quote, points: [], visual: `把「${quote}」做成大字金句图，背景简洁`, summary: quote }
    }
    case 'ending':
      return {
        title: clip('先收藏', 7),
        points: [clip('下次直接用', 8)],
        visual: `延续整组风格的收尾页，画面简洁，留出行动语位置`,
        summary: '先收藏 / 下次直接用'
      }
    default:
      return { title: clip(subject, 7), points: [], visual: subject, summary: subject }
  }
}

/**
 * 生成 2–3 套方案（纯本地、不调模型）：
 * 风格 × 默认用途编排。用户选一套后再逐页改词，避免「生成完才后悔」。
 * P2：账号锁定的默认风格优先作为第一套（options.preferredStyleId）。
 */
export function buildImagePlanProposals(
  input: ImagePlanInput,
  count: number,
  options?: { preferredStyleId?: string | null; styles?: ImageStyle[] }
): ImagePlanProposal[] {
  const total = Math.max(1, Math.min(4, Math.floor(Number(count) || 1)))
  const roles = defaultRolesForCount(total)
  const sentences = extractSentences(input.content, 6)
  const styles = options?.styles?.length ? options.styles : IMAGE_STYLES
  const styleIds = new Set(styles.map((style) => style.id))
  const candidates: Array<{ styleId: string; reason: string }> = []
  const preferred = String(options?.preferredStyleId ?? '').trim()
  if (preferred && styleIds.has(preferred)) {
    candidates.push({ styleId: preferred, reason: '账号默认风格：整组沿用你锁定的风格' })
  }
  for (const candidate of [
    { styleId: 'lifestyle-real', reason: '商家内容最稳：像真实使用现场，不像广告' },
    { styleId: 'hand-note', reason: '干货/教程最讨喜：纸张手写感，收藏率高' },
    { styleId: 'dark-bigtext', reason: '观点/揭秘型封面：大字强冲击，信息流里更抢眼' }
  ]) {
    if (!styleIds.has(candidate.styleId)) continue
    if (candidates.some((item) => item.styleId === candidate.styleId)) continue
    candidates.push(candidate)
    if (candidates.length >= 3) break
  }
  return candidates.slice(0, 3).map((candidate, proposalIndex) => {
    const style = findImageStyle(candidate.styleId, styles)
    const pages = roles.map((roleId) => {
      const role = findImageRole(roleId)
      const pageContent = pageContentForRole(roleId, input, sentences)
      const prompt = composePagePrompt({
        style,
        role,
        title: pageContent.title,
        points: pageContent.points,
        visual: pageContent.visual,
        referenceCount: 0
      })
      return {
        role: roleId,
        title: pageContent.title,
        points: pageContent.points,
        visual: pageContent.visual,
        summary: pageContent.summary,
        prompt,
        references: []
      }
    })
    return {
      key: `plan-${proposalIndex + 1}-${style.id}`,
      styleId: style.id,
      styleName: style.name,
      reason: candidate.reason,
      pages
    }
  })
}

export interface ComposePagePromptInput {
  style: ImageStyle
  role: ImageRole
  title: string
  points: string[]
  visual: string
  /** 参考图张数（0–3）；按张数写清每张怎么用，避免 2/3 张被模型忽略 */
  referenceCount?: number
}

/** 把「风格 + 用途 + 内容」组装成最终提示词（确认页展示、生成时原样发送） */
export function composePagePrompt(input: ComposePagePromptInput): string {
  const { style, role, title, points, visual } = input
  const refCount = Math.max(0, Math.min(3, Math.floor(Number(input.referenceCount) || 0)))
  const lines: string[] = []
  lines.push(`3:4 竖版，小红书${role.name}。`)
  lines.push(`【用途】${role.hint}`)
  // 视觉段给独立预算：描述补充不应被画面段挤掉（对抗审查 P2-6）
  lines.push(`【画面】${clip(visual, 320)}`)
  // 文字段：封面=主标题+副标题；内容/步骤/对比页=标题+全部要点；细节/场景页不写字
  if (title || points.length) {
    const segments: string[] = []
    if (title) segments.push(`主标题「${clip(title, 7)}」`)
    if (points.length) {
      const label = role.id === 'cover' ? '副标题' : role.id === 'ending' ? '行动语' : '要点'
      segments.push(`${label}：${points.map((point) => `「${clip(point, 20)}」`).join('、')}`)
    }
    lines.push(`【文字】${segments.join('；')}；${role.textRule}`)
  }
  lines.push(`【构图】${role.composition}`)
  lines.push(`【风格】${style.prompt}`)
  if (refCount > 0) {
    lines.push(
      `【参考图】共 ${refCount} 张：参考图1 是主体/人物，外观与身份必须保持一致；` +
        (refCount > 1 ? '参考图2/3 作为场景、材质或配色参考；' : '') +
        `按【画面】描述融入场景，不要把参考图原样贴成拼贴。`
    )
  }
  lines.push('【不要】品牌 logo、水印、签名、促销标签、乱码文字、棚拍白底、发光特效、过度磨皮。')
  // 与确认页/索引共用同一长度口径（对抗审查 F4）：否则 800 字学习风格组合后可能超限被截尾。
  return clip(lines.join('\n'), 1600)
}

/** 换页面用途时重算该页提示词（保留用户手改的 visual/title/points） */
export function rebuildPagePrompt(
  plan: ImagePagePlan,
  styleId: string,
  styles: ImageStyle[] = IMAGE_STYLES
): ImagePagePlan {
  const style = findImageStyle(styleId, styles)
  const role = findImageRole(plan.role)
  return {
    ...plan,
    prompt: composePagePrompt({
      style,
      role,
      title: plan.title,
      points: plan.points,
      visual: plan.visual,
      referenceCount: plan.references.length
    })
  }
}

/** 整组换风格：所有页按新风格重算提示词（参考图保留） */
export function rebuildPlanPrompts(
  pages: ImagePagePlan[],
  styleId: string,
  styles: ImageStyle[] = IMAGE_STYLES
): ImagePagePlan[] {
  return pages.map((page) => rebuildPagePrompt(page, styleId, styles))
}
