// plugins/marketing/shared/scenes.ts —— 内容「口吻/场景」的唯一真源（纯常量 + 纯函数）
//
// 为什么需要：内容中心原来只有营销口吻——护栏写死「商家资料（唯一事实来源）」、平台规则是
// 获客推销口径。老板发「个人分享 / 活动公告 / 知识科普」时，商家资料既不是事实来源（分享讲
// 自己的经历）、也不该被注入（公告/科普不需要门店套餐），硬套营销模板会产出四不像的广告。
// 场景常量必须与提示词 id 分开住：本文件零 sdk/electron 依赖，主进程（contentManager）、
// 渲染端（store/ContentCenter）都能直接 import，不必为了一个下拉框加 IPC 通道。
//
// 口径：'marketing' 是默认值且是唯一「注入商家资料」的场景；其余三个场景改用中性护栏 +
// 中性平台规则 + 用户手填素材。normalizeContentScene 的边界见函数注释（空值不是错误）。

/** 内容场景（顺序即 UI 下拉顺序；营销推广排第一 = 默认） */
export const CONTENT_SCENES = ['marketing', 'share', 'announcement', 'knowledge'] as const
export type ContentScene = (typeof CONTENT_SCENES)[number]

/** 不传场景时的默认值：与旧版本行为逐字一致（营销口吻 + 商家资料） */
export const DEFAULT_CONTENT_SCENE: ContentScene = 'marketing'

/** UI 展示名（短标签，进下拉/徽标） */
export const CONTENT_SCENE_LABELS: Record<ContentScene, string> = {
  marketing: '营销推广',
  share: '个人分享',
  announcement: '活动公告',
  knowledge: '知识科普'
}

/** UI 一句话说明（选场景时解释「会怎么变」；文案要短到能塞进下拉项副标题） */
export const CONTENT_SCENE_HINTS: Record<ContentScene, string> = {
  marketing: '按商家资料写获客文案（默认，会注入商家资料库）',
  share: '像本人一样分享真实经历/观点，只引用你填的素材，不注入商家资料',
  announcement: '把活动信息通知到位，只引用你填的活动信息，不写推销话术',
  knowledge: '讲清一个概念或常识，只引用你填的素材或公认常识，不带推销'
}

/** 是否为合法场景（类型守卫；不 trim、不做宽容归一） */
export function isContentScene(value: unknown): value is ContentScene {
  return typeof value === 'string' && (CONTENT_SCENES as readonly string[]).includes(value)
}

/**
 * 归一化入参 → 场景：
 *   - null / undefined / 空串（含纯空白）→ 'marketing'（旧调用方不传场景 = 营销，零回退）
 *   - 合法场景 → 原样
 *   - 其它非法值（拼错、数字、对象…）→ null
 *
 * 为什么非法值不回落 'marketing'：拼错的场景名如果被静默当成营销，会悄悄注入商家资料并产出
 * 营销文案，用户看不出错在哪；交给调用方显式报 VALIDATION_ERROR 才查得动。
 */
export function normalizeContentScene(value: unknown): ContentScene | null {
  if (value === undefined || value === null) return DEFAULT_CONTENT_SCENE
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return DEFAULT_CONTENT_SCENE
  return isContentScene(text) ? text : null
}

/** 场景角度的稳定短键（落库/透传/断言用，别拿 label 当键） */
export interface SceneAngleDef {
  key: string
  label: string
  /** 角度提示词 id（promptRegistry 注册表里的 key；字符串而不是 PromptId 类型，避免 shared 反向依赖 domain） */
  promptId: string
}

/**
 * 非营销场景的固定三角度（生成一次出 3 版供选）。
 *
 * key 用稳定短键：UI/preload/落库都拿它当标识，改 label 不算破坏契约；list 在分享与知识里
 * 复用同一个短键（场景不同、提示词 id 不同），所以查角度必须「场景 + key」一起传。
 */
export const SCENE_ANGLES: Record<Exclude<ContentScene, 'marketing'>, SceneAngleDef[]> = {
  share: [
    { key: 'experience', label: '真实经历', promptId: 'scene.share.angle.experience' },
    { key: 'list', label: '经验清单', promptId: 'scene.share.angle.list' },
    { key: 'opinion', label: '观点表达', promptId: 'scene.share.angle.opinion' }
  ],
  announcement: [
    { key: 'notice', label: '先讲清事', promptId: 'scene.announcement.angle.notice' },
    { key: 'highlight', label: '亮点/为什么值得', promptId: 'scene.announcement.angle.highlight' },
    { key: 'guide', label: '怎么参与', promptId: 'scene.announcement.angle.guide' }
  ],
  knowledge: [
    { key: 'explain', label: '讲透一个概念', promptId: 'scene.knowledge.angle.explain' },
    { key: 'list', label: '知识清单', promptId: 'scene.knowledge.angle.list' },
    { key: 'qa', label: '常见误区答疑', promptId: 'scene.knowledge.angle.qa' }
  ]
}
