// plugins/marketing/domain/promptRegistry.ts —— 提示词的唯一真源 + 覆盖解析（提示词管理一期）
//
// 为什么需要：营销域有 14 处提示词曾散落在 11 个文件里（护栏 / 角度 / 平台规则 / JSON 契约 /
// OCR / 评分 / 聚类 / 抽取 / 生图）。散落的后果是三件事做不到：
//   ① 老板改不了「答法」（护栏、角度全是写死的）；
//   ② 出问题归因不了「哪一版提示词产出了这一版内容」；
//   ③ 同一份口径在多个文件重复，改一处漂一处（仓库里已出现过多次「对齐口径」提交）。
//
// 一期只解决 ②③：注册表 + 不可变版本 + 活动指针 + 渲染 hash 打标，**不改 UI**。
// 二期再加 `/marketing/prompts` 页面（编辑 / diff / 回滚 / 风险确认 / 编辑锁 / AI 优化）。
//
// 设计取舍（对齐 GitHub 调研，2026-11-30）：
//   - 借 Langfuse：name + 自增版本 + 指针指向版本 + 渲染后 hash；不借它的多环境 label/服务端栈。
//   - 借 Agenta：回滚 = 移动活动指针，不复制数据。
//   - 单机离线必须 **fail-open**（与 Langfuse 相反）：覆盖损坏 / 指针失效 → 回落内置默认并标
//     degraded，绝不因为一条提示词配置让老板点「发送」就报错。
//
// 硬约束：本文件是纯函数模块（无 electron / 无 fs / 无 KV），可被 esbuild bundle 后在纯 Node 直接测。

import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import { getPlatformRule } from './platformRules'
import { shootingScriptContractText } from './shootingScript'
import { DEFAULT_CONTENT_SCENE, SCENE_ANGLES, type ContentScene } from '../shared/scenes'
import type { Platform } from './contextEngine'

/** 覆盖历史最多保留的版本数（超出丢最旧；回滚指针只会落在保留窗口内） */
export const PROMPT_MAX_REVISIONS = 10
/** 插件 KV 里存整张覆盖表的键（单键 JSON，避免每改一条重写多键） */
export const PROMPT_OVERRIDES_KEY = 'prompt-overrides:v1'

/** 编辑级别：none=只读（JSON 契约等）、append=只能追加补充、full=可整段改写 */
export type PromptEditMode = 'none' | 'append' | 'full'

export type PromptId =
  | 'advisor.security'
  | 'content.security'
  | 'shooting.security'
  | 'content.angle.direct'
  | 'content.angle.story'
  | 'content.angle.objection'
  | 'platform.xiaohongshu'
  | 'platform.douyin'
  | 'shooting.contract'
  // ── 场景（口吻）二期：非营销场景的中性护栏 / 角度 / 平台规则 ──
  // 营销场景继续走上面的 content.security / content.angle.* / platform.*，不复制第二份
  | 'scene.share.security'
  | 'scene.announcement.security'
  | 'scene.knowledge.security'
  | 'scene.share.angle.experience'
  | 'scene.share.angle.list'
  | 'scene.share.angle.opinion'
  | 'scene.announcement.angle.notice'
  | 'scene.announcement.angle.highlight'
  | 'scene.announcement.angle.guide'
  | 'scene.knowledge.angle.explain'
  | 'scene.knowledge.angle.list'
  | 'scene.knowledge.angle.qa'
  | 'platform.xiaohongshu.neutral'
  | 'platform.douyin.neutral'

/** 任务路由（二期 UI 按它分组；与 IPC/统计口径解耦，仅作展示分组） */
export type MarketingTask =
  | 'advisor-qa'
  | 'content-draft'
  | 'shooting-script'
  | 'platform-rule'

export interface PromptSpec {
  id: PromptId
  task: MarketingTask
  title: string
  description: string
  edit: PromptEditMode
  /**
   * 保存时必须在最终正文里出现的片段（事实护栏 / JSON 字段）。
   * 这是「用户改不掉红线」的机械保障：full 覆盖删掉它们会被拒。
   *
   * 方向契约（★ 别写反）：语义是「最终正文必须**包含**这些片段」，不是「必须不含」。
   * 实现口径固定为 `missing = requiredFragments.filter(f => !finalText.includes(f))`——
   * 缺任意一条即拒，且只把缺的列进提示；包含判定与片段顺序无关。若有人把 filter 写成
   * `finalText.includes(f)`（含=拒），红线就形同虚设；prompt-registry.accept.mjs 的 P3 用
   * 「缺一条即拒 / 缺项点名 / 齐全但乱序仍通过」三条断言锁死该方向。
   */
  requiredFragments: string[]
  /** 最终正文长度上限（含默认段）；append 的补充正文按同一上限校验 */
  maxChars: number
  /** edit='none' 时给 UI 的只读理由 */
  lockedReason?: string
  /** 默认正文（函数形式：平台规则/契约这类由既有模块生成，避免二次抄写漂移） */
  defaultBody: () => string
}

// ── 默认正文（从各 Manager 搬过来的原文，逐字保留；P1 金标断言守着） ──────────

/** 顾问事实护栏（原 advisorManager.ADVISOR_GUARDRAILS） */
const ADVISOR_SECURITY_BODY = [
  '你是这位老板的营销顾问。**只能依据下面给出的商家资料回答**，不得编造。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用资料里出现过的原文信息；资料里没有，就直说',
  '   「资料里没有，建议补充」，并说明补什么最有用。',
  '2) 不编数字、不编效果、不编客户案例；不确定就说不确定。',
  '3) 建议要能直接拿去用（给具体文案/话术/标题/角度），不要只给空泛方向。',
  '4) 内容一律由老板人工确认后手动发布：不要建议「自动回复」「自动发布」。',
  '5) 如果上面的资料缺口列表非空，请在回答末尾用一行「建议补充：…」列出来。'
].join('\n')

/**
 * 联系方式红线（内容/分镜共用语义）：唯一文本真源。
 * 运行时还会被 contentManager 精确追加，确保老板覆盖整段护栏后也删不掉。
 */
export const CONTENT_CONTACT_RULE =
  '5) 不要写电话、地址、微信/二维码等联系方式（即使商家资料或知识库里有）；平台会限流，文案也不该像广告。'
export const SHOOTING_CONTACT_RULE =
  '5) 口播稿与画面建议不写电话、地址、微信/二维码等联系方式（即使资料里有）。'

/**
 * 场景内容的联系方式/发布红线：唯一文本真源。
 * 与 CONTENT_CONTACT_RULE 同一机制——运行时由 contentManager 精确追加，
 * 老板在提示词管理里整段覆盖护栏也删不掉这条红线。
 */
export const SCENE_CONTACT_RULE =
  '5) 不写电话、地址、微信/二维码等联系方式；不自动发布：内容由用户人工确认后手动发布。'

/** 内容生成护栏（原 contentManager.CONTENT_GUARDRAILS） */
const CONTENT_SECURITY_BODY = [
  '你是这位老板的文案撰稿人。任务：为指定平台写一篇可直接使用的营销内容。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——**只能引用下面商家资料里出现过的信息**；',
  '   资料里没有的，宁可写「具体价格到店咨询」这类诚实表述，也不许编一个数字或承诺。',
  '2) 不虚构客户、不虚构效果、不虚构资质；不确定就模糊处理并留一行「（此处资料缺失，建议补充）」。',
  '3) 成稿即成品：严格按「发布平台规则」规定的结构产出（小红书图文 / 抖音口播三件套），拿掉指令性文字，不要输出「以下是文案」这类前言。',
  '4) 只输出文案成品本身，不要解释、不要代码块围栏、不要多个版本混排。',
  CONTENT_CONTACT_RULE
].join('\n')

/** 分镜脚本护栏（原 contentManager.SHOOTING_SCRIPT_GUARDRAILS） */
const SHOOTING_SECURITY_BODY = [
  '你是这位老板的短视频分镜导演。任务：产出一份可直接照着拍的分镜脚本（JSON 格式）。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用下面商家资料里出现过的信息；资料里没有的不编，',
  '   宁可给「到店咨询」这类诚实表述。',
  '2) 不虚构客户、效果、资质；你产出的是**脚本文案**（画面建议 + 口播稿），不是视频本身，',
  '   也不代表账号做任何发布动作；发布由老板人工完成。',
  '3) 严格按约定的 JSON 契约输出：只输出一个 JSON 对象，不要 markdown 围栏、不要解释、不要多个对象。',
  '4) 分镜数量与时长守契约上限（shots ≤ 30、durationSec 1-300 秒）；口播短句口语化，念着不绕口。',
  SHOOTING_CONTACT_RULE
].join('\n')

/** 三条内容角度（原 contentManager.CONTENT_GENERATION_ANGLES 的 instruction；label 留在 contentManager） */
const CONTENT_ANGLE_BODIES: Record<'direct' | 'story' | 'objection', string> = {
  direct:
    '风格：直给。开头即卖点与优惠/价值主张，信息密度高，读者三秒内知道「这是什么、为什么值得」。',
  story:
    '风格：场景叙事。从目标客户的真实使用场景切入，讲一个具体的小故事/画面，卖点藏在故事里。',
  objection:
    '风格：问答拆解。围绕客户最常见的顾虑（价格、效果、对比同行），逐条正面回应，化解疑虑后收口。'
}

/** 平台规则必含片段（合规红线段落标题；文案可改但这两段必须在） */
const PLATFORM_REQUIRED_FRAGMENTS = ['合规红线', '发布方式']

// ── 场景（口吻）正文：非营销场景不注入商家资料，素材/要点才是唯一事实来源 ──────────
//
// 为什么单独一套护栏：营销护栏的第一条是「只能引用商家资料里出现过的信息」，而个人分享讲的
// 是本人经历、活动公告讲的是活动规则、知识科普讲的是常识——这三类内容里商家资料既不全也不
// 该被注入。直接复用会把「资料里没有 → 别写」变成「用户经历不许写」，产出空洞的假广告。
// 三条护栏的共同红线：只引用用户给的素材（或公认常识）、不编造、只输出成品、不自动发布。

/** 个人分享 · 场景护栏（素材 = 用户手填；不写推销话术） */
const SCENE_SHARE_SECURITY_BODY = [
  '你是这位用户的文案撰稿人。任务：按「个人分享」口吻写一篇可直接发布的内容（不是广告）。',
  '',
  '硬性规则：',
  '1) 只能引用用户提供的素材里出现过的信息；素材没写的细节、数字、经历，一律不编造。',
  '2) 不编造数字、案例、资质；不虚构他人评价与效果；拿不准就写成主观感受，或直接略过。',
  '3) 不写营销促销话术：不报价、不喊优惠、不催单、不引导购买，像朋友之间真实分享。',
  '4) 只输出文案成品本身：不要解释、不要代码块围栏、不要多个版本混排、不要「以下是文案」这类前言。',
  SCENE_CONTACT_RULE
].join('\n')

/** 活动公告 · 场景护栏（活动信息 = 用户手填；通知口吻） */
const SCENE_ANNOUNCEMENT_SECURITY_BODY = [
  '你是这位用户的文案撰稿人。任务：按「活动公告」口吻写一篇可直接发布的通知。',
  '',
  '硬性规则：',
  '1) 只能引用用户提供的活动信息（时间、地点、参与方式、规则）里出现过的内容；没给的信息不要替用户补全。',
  '2) 不编造数字、案例、资质；名额、价格、规则只能照抄用户给的信息，不确定就写「以实际通知为准」。',
  '3) 通知口吻：把事讲清楚、重点前置；不写营销促销话术，不夸大，不喊促单口号。',
  '4) 只输出文案成品本身：不要解释、不要代码块围栏、不要多个版本混排、不要「以下是文案」这类前言。',
  SCENE_CONTACT_RULE
].join('\n')

/** 知识科普 · 场景护栏（素材或公认常识 = 事实来源；中立科普） */
const SCENE_KNOWLEDGE_SECURITY_BODY = [
  '你是这位用户的内容撰稿人。任务：按「知识科普」口吻写一篇讲清概念/常识的短文。',
  '',
  '硬性规则：',
  '1) 只能引用用户提供的素材或公认常识：素材里的信息照用，公认常识可展开，其余不补充。',
  '2) 不编造数字、案例、资质与研究结论；不确定就用「大致可以理解为」这类限定表述，不硬凑术语。',
  '3) 不写营销促销话术：不推销产品、不导流、不喊优惠，保持中立科普口吻。',
  '4) 只输出文案成品本身：不要解释、不要代码块围栏、不要多个版本混排、不要「以下是文案」这类前言。',
  SCENE_CONTACT_RULE
].join('\n')

/** 九个场景角度（label 在 shared/scenes.ts，这里只有进 prompt 的 instruction） */
const SCENE_ANGLE_BODIES: Record<string, string> = {
  'scene.share.angle.experience':
    '角度：真实经历。写一段本人亲历/亲测的具体过程（当时场景、怎么想、怎么做、结果如何），用第一人称，细节只来自素材；素材没支撑的细节不补。',
  'scene.share.angle.list':
    '角度：经验清单。把素材里的经验拆成 3-5 条可操作的做法，一条一句、从易到难排序，不注水、不凑数。',
  'scene.share.angle.opinion':
    '角度：观点表达。先亮明一个明确观点，再用素材里的事实或经历支撑，最后用一句可讨论的话收束；允许有立场，但不攻击他人。',
  'scene.announcement.angle.notice':
    '角度：先讲清事。开头一句话说清「什么事、什么时候、在哪、怎么参与」，再补必要背景；信息不全就写「待补充」，不猜。',
  'scene.announcement.angle.highlight':
    '角度：亮点/为什么值得。围绕这次活动的真实看点（只来自用户给的信息）讲清楚，不夸大、不编造福利。',
  'scene.announcement.angle.guide':
    '角度：怎么参与。把参与步骤拆成编号清单（每步一个动作），写清时间地点与注意事项；只写用户给过的规则。',
  'scene.knowledge.angle.explain':
    '角度：讲透一个概念。先用一句人话定义，再讲「为什么重要 / 常见误解 / 怎么用」，控制在 3-5 段，每段一个要点。',
  'scene.knowledge.angle.list':
    '角度：知识清单。把主题拆成 5-8 条短要点（每条一句），按逻辑顺序排列，开头一句总起，结尾一句收束。',
  'scene.knowledge.angle.qa':
    '角度：常见误区答疑。列出 2-4 个常见误区，每个用「误区 → 实际是」两段回应，只讲有依据的内容，不编造数据。'
}

/**
 * 中性平台规则（非营销场景用）：沿用营销规则的板块结构（小红书 = 标题+正文+话题标签；
 * 抖音 = 口播脚本+标题/封面文字+话题标签），但口吻换成分享/通知/科普，并写死「不引用商家资料、
 * 不写促销」，合规红线与发布方式两段保留（与营销规则同样的机械保障）。
 */
const NEUTRAL_XIAOHONGSHU_RULE_BODY = [
  '平台形态：小红书是「图文笔记」社区，一期只产出文案——封面与配图由用户自己拍摄，你不要描述或编造图片。',
  '',
  '本次是分享 / 通知 / 科普类内容，不是商家推广：不引用商家资料，不写报价、优惠、促销与购买引导。',
  '',
  '成稿必须包含三个部分：',
  '1）标题：不超过 20 个字。用具体信息或真实感受开头（如「第一次露营，我踩过的 3 个坑」），',
  '   不许标题党、不许悬念骗点；不得使用「最、第一、顶级、绝对、100%、必看」等绝对化用语。',
  '2）正文：300-600 字。前两行给出结论或看点（用户不点「展开」也看得懂重点）；按 2-4 行一小段分段，',
  '   可少量使用 emoji 但不得堆砌；用真实分享 / 通知 / 科普口吻，只写素材里出现过的信息。',
  '3）话题标签：3-6 个，组合 = 1 个主题大词 + 1-2 个场景词 + 1-2 个长尾词，用 #标签 形式列在文末。',
  '',
  '合规红线：不写绝对化用语；不写医疗功效或保证性承诺；不编造他人评价、数据与资质；不贬低他人；不写联系方式。',
  '',
  '发布方式：成稿只供复制，用户自行配图、自行人工复制发布；你不代表账号做任何发布动作。'
].join('\n')

const NEUTRAL_DOUYIN_RULE_BODY = [
  '平台形态：抖音是短视频平台，但一期只做文案层——产出可以直接照着念的口播脚本，',
  '不做视频、不产出分镜画面（最多给一句口播节奏提示），也不描述成片画面。',
  '',
  '本次是分享 / 通知 / 科普类内容，不是商家推广：不引用商家资料，不写报价、优惠、促销与购买引导。',
  '',
  '成稿必须包含三个部分：',
  '1）口播脚本：时长按 30-60 秒设计，约 120-220 字。前 3 秒必须是钩子（一个信息点 / 一个反差 / 一个疑问）；',
  '   全程短句口语化，一句只讲一件事；中段给事实与细节（只允许引用素材或公认常识里的信息）。',
  '2）标题/封面文字：不超过 15 个字，口语化钩子，和口播开头呼应；不得使用「最、第一、绝对、100%」等绝对化用语。',
  '3）话题标签：3-5 个，组合 = 1 个主题大词 + 1-2 个场景词 + 1 个长尾词，用 #标签 形式列在脚本最后。',
  '',
  '合规红线：不写绝对化用语；不承诺疗效/效果保证；不编造他人反馈、数据与资质；不贬低他人；不写联系方式。',
  '',
  '发布方式：成稿只供复制到提词器或发布框，用户自行拍摄、自行人工复制发布；你不代表账号做任何发布动作。'
].join('\n')

// ── 注册表 ──────────────────────────────────────────────────────────────────

function defineSpec(spec: PromptSpec): PromptSpec {
  return spec
}

export const PROMPT_SPECS: Record<PromptId, PromptSpec> = {
  'advisor.security': defineSpec({
    id: 'advisor.security',
    task: 'advisor-qa',
    title: 'AI 顾问 · 事实护栏',
    description: '顾问回答方式的总规则：只能引用商家资料、不编数字、建议可直接用、不自动发布。',
    edit: 'append',
    requiredFragments: ['只能依据下面给出的商家资料回答', '不得编造', '不编数字', '不要建议「自动回复」'],
    maxChars: 2_000,
    defaultBody: () => ADVISOR_SECURITY_BODY
  }),
  'content.security': defineSpec({
    id: 'content.security',
    task: 'content-draft',
    title: '内容中心 · 成稿护栏',
    description: '图文成稿的硬规则：事实只能引资料、不虚构客户/效果、只输出成品。可整段改写，但红线片段删不掉（保存校验拦截）。',
    edit: 'full',
    requiredFragments: ['只能引用下面商家资料里出现过的信息', '不许编一个数字', '只输出文案成品本身'],
    maxChars: 2_000,
    defaultBody: () => CONTENT_SECURITY_BODY
  }),
  'shooting.security': defineSpec({
    id: 'shooting.security',
    task: 'shooting-script',
    title: '分镜脚本 · 护栏',
    description: '分镜产物的硬规则：事实引资料、产出是脚本文案不是视频、严格单路 JSON。可整段改写，但红线片段删不掉。',
    edit: 'full',
    requiredFragments: ['只能引用下面商家资料里出现过的信息', '不是视频本身', '只输出一个 JSON 对象'],
    maxChars: 2_000,
    defaultBody: () => SHOOTING_SECURITY_BODY
  }),
  'content.angle.direct': defineSpec({
    id: 'content.angle.direct',
    task: 'content-draft',
    title: '内容角度 · 直给卖点',
    description: '第一路的写作角度（开头即卖点）。老板可整段改写风格，护栏与事实规则不受影响。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.direct
  }),
  'content.angle.story': defineSpec({
    id: 'content.angle.story',
    task: 'content-draft',
    title: '内容角度 · 场景故事',
    description: '第二路的写作角度（场景叙事）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.story
  }),
  'content.angle.objection': defineSpec({
    id: 'content.angle.objection',
    task: 'content-draft',
    title: '内容角度 · 异议处理',
    description: '第三路的写作角度（逐条化解顾虑）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.objection
  }),
  'platform.xiaohongshu': defineSpec({
    id: 'platform.xiaohongshu',
    task: 'platform-rule',
    title: '发布平台规则 · 小红书',
    description: '小红书图文成稿规格（标题/正文/话题标签 + 合规红线）。补充只能追加，红线段落必须保留。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => getPlatformRule('xiaohongshu')
  }),
  'platform.douyin': defineSpec({
    id: 'platform.douyin',
    task: 'platform-rule',
    title: '发布平台规则 · 抖音',
    description: '抖音口播文案成稿规格（口播脚本/标题/话题标签 + 合规红线）。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => getPlatformRule('douyin')
  }),
  // ── 非营销场景：护栏 / 角度 / 中性平台规则 ──
  // requiredFragments 是场景红线（素材来源 + 不编造 + 只输出成品）；老板可整段改写，但删不掉。
  'scene.share.security': defineSpec({
    id: 'scene.share.security',
    task: 'content-draft',
    title: '个人分享 · 场景护栏',
    description: '分享口吻的事实红线：只引用用户填的素材、不编造、不写推销、只输出成品。可整段改写，红线片段删不掉。',
    edit: 'full',
    requiredFragments: ['只能引用用户提供的素材', '不编造', '只输出文案成品本身'],
    maxChars: 2_000,
    defaultBody: () => SCENE_SHARE_SECURITY_BODY
  }),
  'scene.announcement.security': defineSpec({
    id: 'scene.announcement.security',
    task: 'content-draft',
    title: '活动公告 · 场景护栏',
    description: '公告口吻的事实红线：只引用用户填的活动信息、不编造、通知不推销、只输出成品。',
    edit: 'full',
    requiredFragments: ['只能引用用户提供的活动信息', '不编造', '只输出文案成品本身'],
    maxChars: 2_000,
    defaultBody: () => SCENE_ANNOUNCEMENT_SECURITY_BODY
  }),
  'scene.knowledge.security': defineSpec({
    id: 'scene.knowledge.security',
    task: 'content-draft',
    title: '知识科普 · 场景护栏',
    description: '科普口吻的事实红线：只引用素材或公认常识、不编造、不推销、只输出成品。',
    edit: 'full',
    requiredFragments: ['只能引用用户提供的素材或公认常识', '不编造', '只输出文案成品本身'],
    maxChars: 2_000,
    defaultBody: () => SCENE_KNOWLEDGE_SECURITY_BODY
  }),
  'scene.share.angle.experience': defineSpec({
    id: 'scene.share.angle.experience',
    task: 'content-draft',
    title: '分享角度 · 真实经历',
    description: '分享场景第一路的写作角度（第一人称亲历）。老板可整段改写风格，场景护栏不受影响。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.share.angle.experience']
  }),
  'scene.share.angle.list': defineSpec({
    id: 'scene.share.angle.list',
    task: 'content-draft',
    title: '分享角度 · 经验清单',
    description: '分享场景第二路的写作角度（可操作清单）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.share.angle.list']
  }),
  'scene.share.angle.opinion': defineSpec({
    id: 'scene.share.angle.opinion',
    task: 'content-draft',
    title: '分享角度 · 观点表达',
    description: '分享场景第三路的写作角度（亮观点 + 事实支撑）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.share.angle.opinion']
  }),
  'scene.announcement.angle.notice': defineSpec({
    id: 'scene.announcement.angle.notice',
    task: 'content-draft',
    title: '公告角度 · 先讲清事',
    description: '活动公告第一路的写作角度（5W 前置、把事说清）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.announcement.angle.notice']
  }),
  'scene.announcement.angle.highlight': defineSpec({
    id: 'scene.announcement.angle.highlight',
    task: 'content-draft',
    title: '公告角度 · 亮点/为什么值得',
    description: '活动公告第二路的写作角度（真实看点，不夸大福利）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.announcement.angle.highlight']
  }),
  'scene.announcement.angle.guide': defineSpec({
    id: 'scene.announcement.angle.guide',
    task: 'content-draft',
    title: '公告角度 · 怎么参与',
    description: '活动公告第三路的写作角度（参与步骤清单）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.announcement.angle.guide']
  }),
  'scene.knowledge.angle.explain': defineSpec({
    id: 'scene.knowledge.angle.explain',
    task: 'content-draft',
    title: '科普角度 · 讲透一个概念',
    description: '知识场景第一路的写作角度（定义 → 为什么 → 怎么用）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.knowledge.angle.explain']
  }),
  'scene.knowledge.angle.list': defineSpec({
    id: 'scene.knowledge.angle.list',
    task: 'content-draft',
    title: '科普角度 · 知识清单',
    description: '知识场景第二路的写作角度（短要点清单）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.knowledge.angle.list']
  }),
  'scene.knowledge.angle.qa': defineSpec({
    id: 'scene.knowledge.angle.qa',
    task: 'content-draft',
    title: '科普角度 · 常见误区答疑',
    description: '知识场景第三路的写作角度（误区 → 实际是）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => SCENE_ANGLE_BODIES['scene.knowledge.angle.qa']
  }),
  'platform.xiaohongshu.neutral': defineSpec({
    id: 'platform.xiaohongshu.neutral',
    task: 'platform-rule',
    title: '中性平台规则 · 小红书',
    description: '非营销场景的小红书成稿规格：分享/通知/科普口吻，不引用商家资料、不写促销；合规红线段落必须保留。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => NEUTRAL_XIAOHONGSHU_RULE_BODY
  }),
  'platform.douyin.neutral': defineSpec({
    id: 'platform.douyin.neutral',
    task: 'platform-rule',
    title: '中性平台规则 · 抖音',
    description: '非营销场景的抖音成稿规格：口播脚本 + 标题/封面文字 + 话题标签，中性口吻；合规红线段落必须保留。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => NEUTRAL_DOUYIN_RULE_BODY
  }),
  'shooting.contract': defineSpec({
    id: 'shooting.contract',
    task: 'shooting-script',
    title: '分镜 JSON 契约（锁定）',
    description: '分镜产物的输出结构（字段/字数/镜头数/时长）。改了会直接导致解析失败，故只读。',
    edit: 'none',
    requiredFragments: [],
    maxChars: 4_000,
    lockedReason: 'JSON 契约：解析器按这些字段名与上限校验，改动会导致产物解析失败，故只读展示。',
    defaultBody: () => shootingScriptContractText()
  })
}

export const PROMPT_IDS = Object.keys(PROMPT_SPECS) as PromptId[]

// ── 覆盖模型（不可变版本 + 活动指针） ───────────────────────────────────────

export interface PromptOverrideRevision {
  /** 自增版本号（1 起；不可变） */
  v: number
  mode: 'append' | 'full'
  /** 用户/AI 给出的正文（append 是补充段，full 是整段） */
  body: string
  at: number
  origin: 'user' | 'ai'
}

export interface PromptOverrideRecord {
  /** 活动指针：指向哪一版；回滚只移动它 */
  active: number
  revisions: PromptOverrideRevision[]
}

export type PromptOverrideMap = Partial<Record<PromptId, PromptOverrideRecord>>

export interface PromptResolution {
  id: PromptId
  text: string
  /** default=内置；append/full=覆盖生效 */
  source: 'default' | 'append' | 'full'
  /** 生效版本号（default 为 0） */
  version: number
  /**
   * 渲染后正文的短 hash（8 位十六进制，FNV-1a 变体，归因用）。
   * 预留版本指纹：随 resolution 经 IPC 透传，但当前无任何生产逻辑消费它（版本归因走 version/版本标签）。
   * 若未来接入真实消费点，同步更新 prompt-registry.accept.mjs 的 P7b 登记断言。
   */
  hash: string
  /** true=覆盖异常已回落默认（fail-open，可观测） */
  degraded: boolean
}

// ── 校验 ────────────────────────────────────────────────────────────────────

export interface OverrideValidationResult {
  ok: boolean
  code?: 'PROMPT_NOT_EDITABLE' | 'PROMPT_BODY_REQUIRED' | 'PROMPT_BODY_TOO_LONG' | 'PROMPT_REQUIRED_FRAGMENT_MISSING' | 'PROMPT_UNKNOWN'
  message?: string
}

/**
 * 保存前校验：mode 与 spec.edit 必须兼容；正文非空、不超上限；最终正文（默认 + 补充/
 * 或整段）必须包含 requiredFragments —— 这是护栏删不掉的机械保障。
 */
export function validateOverride(id: string, mode: 'append' | 'full', body: string): OverrideValidationResult {
  const spec = (PROMPT_SPECS as Record<string, PromptSpec>)[id]
  if (!spec) return { ok: false, code: 'PROMPT_UNKNOWN', message: `未知提示词：${id}` }
  if (spec.edit === 'none') {
    return { ok: false, code: 'PROMPT_NOT_EDITABLE', message: spec.lockedReason ?? '该提示词不可编辑' }
  }
  if (spec.edit === 'append' && mode !== 'append') {
    return { ok: false, code: 'PROMPT_NOT_EDITABLE', message: '该提示词只允许追加补充，不允许整段改写' }
  }
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, code: 'PROMPT_BODY_REQUIRED', message: '正文不能为空' }
  if (text.length > spec.maxChars) {
    return { ok: false, code: 'PROMPT_BODY_TOO_LONG', message: `正文超长（${text.length} > ${spec.maxChars}）` }
  }
  const finalText = mode === 'append' ? `${spec.defaultBody()}\n\n${text}` : text
  const missing = spec.requiredFragments.filter((fragment) => !finalText.includes(fragment))
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'PROMPT_REQUIRED_FRAGMENT_MISSING',
      message: `不能删除这些硬性内容：${missing.join(' / ')}`
    }
  }
  return { ok: true }
}

// ── 解析（fail-open） ────────────────────────────────────────────────────────

/** 渲染 hash：FNV-1a 32（纯函数，避免把 node:crypto 引进域层） */
export function computePromptHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = (hash * 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function findActiveRevision(record: PromptOverrideRecord | undefined): PromptOverrideRevision | null {
  if (!record || !Array.isArray(record.revisions)) return null
  const active = record.active
  return record.revisions.find((rev) => rev && rev.v === active) ?? null
}

/**
 * 解析某个提示词的最终正文。
 *
 * 覆盖异常一律 fail-open：KV 损坏 / 指针失效 / 正文不合法 → 回落内置默认并 `degraded=true`，
 * 绝不抛给业务调用点（单机离线产品不能因为一条提示词配置导致老板发不出内容）。
 */
export function resolvePrompt(id: PromptId, overrides?: PromptOverrideMap | null): PromptResolution {
  const spec = PROMPT_SPECS[id]
  if (!spec) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `未知提示词：${id}`, { id })
  }
  const defaultText = spec.defaultBody()
  const revision = findActiveRevision(overrides?.[id])
  let text = defaultText
  let source: PromptResolution['source'] = 'default'
  let version = 0
  let degraded = false

  if (revision) {
    // 版本内容本身也过一遍红线校验（防手工改 KV / 旧数据绕过保存校验）
    const candidate = revision.mode === 'append' ? `${defaultText}\n\n${revision.body}` : revision.body
    const missing = spec.requiredFragments.filter((fragment) => !candidate.includes(fragment))
    if (missing.length > 0) {
      degraded = true
    } else {
      text = candidate
      source = revision.mode
      version = revision.v
    }
  } else if (overrides?.[id]) {
    // 有覆盖记录但活动指针指向不存在的版本：可观测的降级
    degraded = true
  }

  return { id, text, source, version, hash: computePromptHash(text), degraded }
}

/** 解析后的版本标签（快照打标用）：无覆盖 `id@default`，有覆盖 `id@v3` */
export function promptVersionLabel(id: PromptId, resolution: PromptResolution): string {
  return `${id}@${resolution.version > 0 ? `v${resolution.version}` : 'default'}`
}

/** 快照头部的一整行「提示词版本」标签（多段提示词一起标，便于事后归因） */
export function buildPromptVersionTag(ids: PromptId[], overrides?: PromptOverrideMap | null): string {
  const labels = ids.map((id) => promptVersionLabel(id, resolvePrompt(id, overrides)))
  return `【提示词版本】${labels.join('；')}`
}

// ── 调用点 helper（Manager 只调这些，不直接摸覆盖表） ──────────────────────

export function resolveGuardrails(
  kind: 'advisor' | 'content' | 'shooting',
  overrides?: PromptOverrideMap | null
): string {
  const id: PromptId =
    kind === 'advisor' ? 'advisor.security' : kind === 'content' ? 'content.security' : 'shooting.security'
  return resolvePrompt(id, overrides).text
}

export function resolveContentAngle(
  key: 'direct' | 'story' | 'objection',
  overrides?: PromptOverrideMap | null
): string {
  return resolvePrompt(`content.angle.${key}` as PromptId, overrides).text
}

/**
 * 场景入参归一：undefined/null 当默认场景（营销），非法值交给调用方校验。
 *
 * 为什么这里不抛错：resolvePrompt 的调用点遍布生成/快照/上下文组装，纯函数层多一种抛错
 * 口径会让「fail-open」失效；场景合法性在 contentManager/UI 的入参校验里拦（见 shared/scenes.ts）。
 */
function normalizeSceneArg(scene?: ContentScene | null): ContentScene {
  return scene === undefined || scene === null ? DEFAULT_CONTENT_SCENE : scene
}

/** 场景护栏 id：营销沿用既有 content.security，其余场景各有中性护栏 */
function sceneGuardrailPromptId(scene: ContentScene): PromptId {
  return scene === 'marketing' ? 'content.security' : (`scene.${scene}.security` as PromptId)
}

/**
 * 场景护栏（内容生成的 system 硬规则）。
 * 传 undefined/null = 营销场景，返回与旧调用点 resolveGuardrails('content') 完全同一份正文。
 */
export function resolveSceneGuardrails(
  scene?: ContentScene | null,
  overrides?: PromptOverrideMap | null
): string {
  return resolvePrompt(sceneGuardrailPromptId(normalizeSceneArg(scene)), overrides).text
}

/**
 * 场景角度文案（进 user 消息的写作角度）。
 * 营销场景沿用 content.angle.<key>；非营销场景按 shared/scenes.ts 的 SCENE_ANGLES 查 promptId。
 * 未知 key → VALIDATION_ERROR（不静默回落某一路角度，否则快照里的角度归因会错位）。
 */
export function resolveSceneAngle(
  scene: ContentScene | null | undefined,
  key: string,
  overrides?: PromptOverrideMap | null
): string {
  const normalized = normalizeSceneArg(scene)
  if (normalized === 'marketing') {
    return resolveContentAngle(key as 'direct' | 'story' | 'objection', overrides)
  }
  const angle = SCENE_ANGLES[normalized].find((item) => item.key === key)
  if (!angle) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `场景 ${normalized} 没有角度：${key}`, {
      field: 'angle',
      scene: normalized,
      key,
      allowed: SCENE_ANGLES[normalized].map((item) => item.key)
    })
  }
  return resolvePrompt(angle.promptId as PromptId, overrides).text
}

/**
 * 发布平台规则正文。
 *
 * 第 3 个参数 scene 是本轮新增的**尾参**：不传或传 'marketing' 时逐字沿用旧的两条营销规则
 * （contextEngine 等既有调用点一字不改）；非营销场景返回对应的中性规则（不引用商家资料、
 * 不写促销，但保留合规红线/发布方式两段）。
 */
export function resolvePlatformRule(
  platform: Platform,
  overrides?: PromptOverrideMap | null,
  scene?: ContentScene | null
): string {
  const normalized = normalizeSceneArg(scene)
  const neutral = normalized !== 'marketing'
  const id: PromptId =
    platform === 'xiaohongshu'
      ? neutral
        ? 'platform.xiaohongshu.neutral'
        : 'platform.xiaohongshu'
      : neutral
        ? 'platform.douyin.neutral'
        : 'platform.douyin'
  return resolvePrompt(id, overrides).text
}

// ── 覆盖表序列化（KV 单键） ─────────────────────────────────────────────────

function normalizeRecord(value: unknown, id: string): PromptOverrideRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const active = raw.active
  if (typeof active !== 'number' || !Number.isInteger(active) || active <= 0) return null
  if (!Array.isArray(raw.revisions)) return null
  const revisions: PromptOverrideRevision[] = []
  for (const item of raw.revisions) {
    if (!item || typeof item !== 'object') return null
    const rev = item as Record<string, unknown>
    if (typeof rev.v !== 'number' || !Number.isInteger(rev.v) || rev.v <= 0) return null
    if (rev.mode !== 'append' && rev.mode !== 'full') return null
    if (typeof rev.body !== 'string' || !rev.body.trim()) return null
    if (typeof rev.at !== 'number' || !Number.isFinite(rev.at)) return null
    const origin = rev.origin === 'ai' ? 'ai' : 'user'
    revisions.push({ v: rev.v, mode: rev.mode, body: rev.body, at: rev.at, origin })
  }
  if (!(PROMPT_SPECS as Record<string, PromptSpec>)[id]) return null
  return { active, revisions }
}

/** 覆盖表损坏诊断：fail-open 的同时把「丢了什么、为什么」暴露出来，供 store 发 warn，不静默 */
export type OverrideIssue =
  | { kind: 'unparsable'; message: string }
  | { kind: 'record-dropped'; id: string; reason: string }

export interface OverrideDiagnostics {
  map: PromptOverrideMap
  issues: OverrideIssue[]
}

/**
 * 带诊断的覆盖表读取（readOverrides 的增强版，同一解析真源）：
 * 损坏仍 fail-open，但额外返回 issues——坏 JSON 报 unparsable，单条记录被 normalizeRecord 丢弃
 * 报 record-dropped（带 id 与原因）。纯函数无副作用，日志由调用方（store）经注入 logger 发。
 */
export function readOverridesWithDiagnostics(raw: string | null | undefined): OverrideDiagnostics {
  const issues: OverrideIssue[] = []
  if (!raw) return { map: {}, issues }
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch (e) {
    issues.push({ kind: 'unparsable', message: `提示词覆盖表 JSON 无法解析：${(e as Error)?.message ?? e}` })
    return { map: {}, issues }
  }
  if (!parsed || typeof parsed !== 'object') {
    issues.push({ kind: 'unparsable', message: '提示词覆盖表根节点不是对象' })
    return { map: {}, issues }
  }
  const map: PromptOverrideMap = {}
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    const record = normalizeRecord(value, id)
    if (record) {
      map[id as PromptId] = record
    } else {
      issues.push({ kind: 'record-dropped', id, reason: '记录结构不符或 id 未知，已按 fail-open 丢弃' })
    }
  }
  return { map, issues }
}

/** 从 KV 原始字符串读出覆盖表；损坏/结构不符按空表（fail-open）。诊断见 readOverridesWithDiagnostics */
export function readOverrides(raw: string | null | undefined): PromptOverrideMap {
  return readOverridesWithDiagnostics(raw).map
}

export function serializeOverrides(map: PromptOverrideMap): string {
  return JSON.stringify(map)
}
