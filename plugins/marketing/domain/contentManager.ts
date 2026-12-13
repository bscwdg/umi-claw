// contentManager.ts —— Content Center（PLAN-2.0.md Commit 09）
//
// 契约（§七 09 行 / §六 Context Pack / §二 硬规则 9、10、13 / §四 schema / §五 IPC 与错误码）：
//   - 链路：AI 生成（SSE 流式 + **AbortController「停止生成」**，规格同 08）→ 编辑 → 版本
//     （prompt 快照）→ **人工审核** → 极简发布标记（status='published' + published_at +
//     effect_note，v1.13 复用状态列不设布尔列）。**不自动发布**（硬规则 10）：
//     「发布」只是人工点下的一次标记，复制发布由老板自己完成。
//   - **一次生成 3 个版本供选**（§一 产品智能原则 / §七 v1.12）：三个固定角度
//     （直给卖点 / 场景故事 / 异议处理）各起一条独立流式请求——不搞「一次请求要三段」
//     的脆弱拆分（模型分节不可靠、截断互相拖累），三条并行、各自流式、各自成版本；
//     选中与改稿都是 Learning 的偏好样本（选版 = update content；改稿 = saveVersion(source=user)）。
//   - 版本落库时机（**先落库、后 done**）：每条流包一层聚合 handle，`result` resolve 前
//     完成 `content_versions` 落行（source=ai、prompt=本次 Context Pack 快照，v1.10 硬要求）——
//     渲染端收到 done 立刻刷新列表必然读得到，没有竞态。**中止/失败的版本不落行**：
//     半截稿子不是「供选版本」，重生成一次的成本远低于留一具残稿。
//   - 生成会话键 `content-<genTaskId>-a<角度>`：三路并行若共用商家 sticky 会话，
//     同一 user 并发写会话历史会互相穿插（05b 同课）；生成任务也不该污染 Advisor 记忆。
//   - 生成**走 07 纯文本默认模型**（content 无图请求）；Context Pack 由 06 引擎组装
//     （business + knowledge + watchlist + platform + task）；
//     Commit 10 起 pack.platformRule 带平台规则模板，生成指令与 prompt 快照都注入该区块。
//   - 热点 payload（§七 v1.9/v1.10）：`source_topic_id` 溯源 hot_topics.id——
//     落库前**显式验行存在**（FK 由 DB 保证，但预检能把错误翻成
//     `VALIDATION_ERROR + reason='source-topic-not-found'` 而不是 FK 天书）；
//     11/12 上线前该路径只有测试与「带 payload 跳转」会触达。
//   - 每个业务方法**显式 projectId**（硬规则 9）；跨 Project 的 id 视同 NOT_FOUND（与 05a 同口径）。
//   - **不 import electron、不发 HTTP**：ContextEngine / GatewayClient / DatabaseClient 全注入，
//     可被 esbuild bundle 后在纯 Node 直接测（test/content.accept.mjs 打这份真源码）。
//
// §五 扩面（09 新增，汇报注明）：`content:` 的枚举里补 `delete` 与 `generate:abort`
// （先例：05a import/pickFile、05b recognize/abort/commitRecognized）。
//
// 二阶段（content_type 扩面）：`post` 维持三路角度；`shooting_script` = 单路 SSE 流 + 严格 JSON
// 契约（temp 0.4）——版本行存原始 JSON、正文由「采用」写回渲染文本；解析失败不落版本行、
// 原始流文本保留可复制。content_type 创建后不可改；businessLine（摄影/服饰/AI）只进 prompt 快照。

import { randomUUID } from 'node:crypto'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import type { MarketingDatabase } from './database'
import { PLATFORMS, renderContextPackText, type ContextEngine, type ContextPack, type Platform } from './contextEngine'
import { renderPackRuleSection } from './platformRules'
import {
  CONTENT_CONTACT_RULE,
  PROMPT_SPECS,
  SCENE_CONTACT_RULE,
  SHOOTING_CONTACT_RULE,
  buildPromptVersionTag,
  promptVersionLabel,
  resolveContentAngle,
  resolveGuardrails,
  resolvePlatformRule,
  resolvePrompt,
  resolveSceneAngle,
  resolveSceneGuardrails,
  type PromptId,
  type PromptOverrideMap
} from './promptRegistry'
import {
  CONTENT_SCENES,
  CONTENT_SCENE_HINTS,
  CONTENT_SCENE_LABELS,
  DEFAULT_CONTENT_SCENE,
  SCENE_ANGLES,
  normalizeContentScene,
  type ContentScene
} from '../shared/scenes'
import { redactContactInfo } from '../shared/contactInfo'

// 联系方式红线文本真源在 promptRegistry，这里 re-export 方便验收/调用方引用同一份
export { CONTENT_CONTACT_RULE, SHOOTING_CONTACT_RULE } from './promptRegistry'
import {
  parseShootingScript,
  serializeShootingScript,
  renderScriptText,
  shootingScriptContractText,
  businessLineText,
  normalizeContentType,
  normalizeBusinessLine,
  type ContentType,
  type BusinessLine
} from './shootingScript'
import { textPart } from '@umi/plugin-sdk/official-gateway'
import type {
  GatewayClient,
  GatewayChatMessage,
  GatewayStreamHandle,
  GatewayStreamResult,
} from '@umi/plugin-sdk/official-gateway'

// ── 常量（§四 列值与产品口径） ───────────────────────────────────────────────

/** §四 `contents.status`：状态机全集（人工推进，无自动跳转） */
export const CONTENT_STATUSES = ['draft', 'review', 'approved', 'published', 'archived'] as const
export type ContentStatus = (typeof CONTENT_STATUSES)[number]

/** `content_versions.source`（§四：ai 必须带 prompt 快照；user 的 prompt 为 NULL） */
export const CONTENT_VERSION_SOURCES = ['ai', 'user'] as const
export type ContentVersionSource = (typeof CONTENT_VERSION_SOURCES)[number]

/** 发布平台 = 06 的 PLATFORMS（单一真相来源，10 的模板注入也认这两值） */
export const CONTENT_PLATFORMS = PLATFORMS

/** 标题上限（`contents.title` 可空——无标题的草稿靠列表行序识别） */
export const CONTENT_TITLE_MAX_LENGTH = 120
/** 选题/主题文案上限 */
export const CONTENT_TOPIC_MAX_LENGTH = 500
/** 正文/版本内容上限（营销文案不该到十万字；超限截断带标记，与 05a 同口径） */
export const CONTENT_BODY_MAX_LENGTH = 100_000
export const CONTENT_TRUNCATE_MARKER = '\n\n（内容过长已截断）'
/** prompt 快照上限（Context Pack 文本可达数万 token，快照只为复盘，不为复刻请求） */
export const CONTENT_PROMPT_MAX_LENGTH = 200_000

/**
 * 内容生成的知识预算上限（token）。
 *
 * 为什么单独卡：知识库是全量注入的（真机 4 篇 55,684 字 ≈ 5 万 tokens），内容生成只需要与
 * 选题相关的片段；不卡的话一次三路生成要发 15 万 input tokens，既贵又稀释主题。
 * 超上限时 contextEngine 会走既有的「按 query 相关度裁剪」分支（query 已传选题）。
 * AI 顾问/扫描识别不传这个上限，仍按窗口预算全量注入。
 */
export const CONTENT_KNOWLEDGE_TOKEN_CAP = 8_000
/** 效果备注上限 */
export const CONTENT_EFFECT_NOTE_MAX_LENGTH = 500
/** 列表默认条数（worker 上限 5000） */
export const DEFAULT_LIST_LIMIT = 500
/**
 * 修订次数上限（M1）：驳回一次 = 一次修订。
 * 为什么要有上限：没有它可无限驳回，模型费用无上限（对照项目就缺这条）。
 */
export const CONTENT_MAX_REVISIONS = 3
/** 上一版正文进 prompt 的上限：够定点改，又不至于把预算吃光 */
export const CONTENT_REVISION_DRAFT_MAX = 8_000
/** 驳回意见上限（老板手写，一句到一段） */
export const CONTENT_REVISION_FEEDBACK_MAX = 500
/**
 * 「素材/要点」上限：非营销场景（分享/公告/知识）不注入商家资料，
 * 用户手填的素材就是唯一事实来源；它要进 prompt，故单独卡上限。
 */
export const CONTENT_MATERIALS_MAX_LENGTH = 20_000
/** 非营销场景的中性平台规则 id（场景模式不套营销规则） */
function neutralPlatformPromptId(platform: Platform): PromptId {
  return platform === 'xiaohongshu' ? 'platform.xiaohongshu.neutral' : 'platform.douyin.neutral'
}
/** 场景护栏 id（marketing 走既有 content.security） */
function sceneSecurityPromptId(scene: Exclude<ContentScene, 'marketing'>): PromptId {
  return `scene.${scene}.security` as PromptId
}

/** 一次生成固定 3 个角度（§七 v1.12「3 个版本供选」；改数量要连 UI 文案一起动，故不设参数） */
export const CONTENT_GENERATION_VERSIONS = 3 as const
export interface GenerationAngle {
  /** 稳定标识（preload/accept 断言用）；shooting_script 是脚本单槽的伪角度键；场景角度键由 SCENE_ANGLES 给 */
  key: string
  label: string
  /** 写给模型的指令（进 user 消息，也进 prompt 快照） */
  instruction: string
  /**
   * 该角度对应的提示词 id（版本归因用）。
   * 营销三角度沿用 content.angle.<key>；场景角度由 SCENE_ANGLES 提供。
   * 分镜脚本单槽没有角度提示词，故为空。
   */
  promptId?: PromptId
}
/** 三个固定角度（§一「3 个角度/语气供选」；角度文案真源在 promptRegistry，可被老板覆盖） */
export const CONTENT_GENERATION_ANGLES: GenerationAngle[] = [
  {
    key: 'direct',
    label: '直给卖点',
    instruction: PROMPT_SPECS['content.angle.direct'].defaultBody()
  },
  {
    key: 'story',
    label: '场景故事',
    instruction: PROMPT_SPECS['content.angle.story'].defaultBody()
  },
  {
    key: 'objection',
    label: '异议处理',
    instruction: PROMPT_SPECS['content.angle.objection'].defaultBody()
  }
]

/** shooting_script 的槽位伪角度（面板 v-for 通用：angles 数组只放 1 个元素） */
export const SCRIPT_ANGLE: GenerationAngle = {
  key: 'shooting_script',
  label: '分镜脚本',
  instruction: '单路严格 JSON 契约产物。'
}

/**
 * 按场景解析本次生成的写作角度。
 *
 * 为什么单独抽：营销三角度是「商家口吻」的固定三路；非营销场景的角度由 SCENE_ANGLES 按场景给，
 * 角度文案走注册表（老板可在提示词管理里整段改写）。抽成纯函数后，验收不启动 gateway 也能断言
 * 「场景 → 角度集合 / prompt id」的映射，contentManager 内部也不会把两套角度写散。
 */
export function resolveGenerationAngles(
  scene: ContentScene,
  contentType: ContentType,
  overrides?: PromptOverrideMap | null
): GenerationAngle[] {
  if (contentType === 'shooting_script') return [SCRIPT_ANGLE]
  if (scene === 'marketing') {
    return CONTENT_GENERATION_ANGLES.map((base) => ({
      ...base,
      instruction: resolveContentAngle(base.key as 'direct' | 'story' | 'objection', overrides),
      promptId: `content.angle.${base.key}` as PromptId
    }))
  }
  return SCENE_ANGLES[scene].map((def) => ({
    key: def.key,
    label: def.label,
    instruction: resolveSceneAngle(scene, def.key, overrides),
    promptId: def.promptId as PromptId
  }))
}

// 护栏正文搬到 promptRegistry（唯一真源，可被 append 覆盖）；这里保留导出名给既有验收/UI。
/** 内容生成护栏（§一「不硬编」+ 硬规则 10；与 08 同源但面向「成稿」） */
export const CONTENT_GUARDRAILS = PROMPT_SPECS['content.security'].defaultBody()
/** 分镜脚本护栏（shooting_script 专用；单路 JSON 契约，产出的是脚本文案不是视频） */
export const SHOOTING_SCRIPT_GUARDRAILS = PROMPT_SPECS['shooting.security'].defaultBody()

// ── 类型 ──────────────────────────────────────────────────────────────────────

/** `contents` 表一行 */
export interface ContentRow {
  id: string
  project_id: string
  /** 产物类型：post=图文文案（默认，三路角度）/ shooting_script=分镜脚本（单路 JSON）；创建后不可改 */
  content_type: string
  title: string | null
  platform: string | null
  topic: string | null
  source_topic_id: string | null
  content: string | null
  status: string
  published_at: number | null
  effect_note: string | null
  /** 口吻/场景：marketing（默认）/ share / announcement / knowledge；创建后默认不改，生成时以请求为准 */
  scene: string
  /** 非营销场景的「素材/要点」（唯一事实来源）；营销场景恒 null */
  materials: string | null
  /** M1：累计「驳回并按意见重写」次数（0 = 从未驳回）；主进程记账，客户端只读；旧库行可能没有该列 */
  revision_count?: number | null
  created_at: number
  updated_at: number
}

/** `content_versions` 表一行 */
export interface ContentVersionRow {
  id: string
  content_id: string
  version: number
  content: string
  source: string | null
  prompt: string | null
  created_at: number
}

/** 版本展示行：shooting_script 的 AI 版本行带 best-effort 重渲染文本（由版本 JSON 派生） */
export type ContentVersionView = ContentVersionRow & {
  rendered_content?: string | null
}

/** 检索/列表命中（UI 展示列） */
export interface ContentListOptions {
  status?: string | null
  platform?: string | null
  limit?: number
}

export interface CreateContentInput {
  /** 产物类型（空/缺省=post）；创建后不可改 */
  contentType?: string
  title?: string | null
  platform?: string | null
  topic?: string | null
  content?: string | null
  /** 口吻/场景（空/缺省=营销推广）；非营销场景不注入商家资料 */
  scene?: string | null
  /** 非营销场景的「素材/要点」（唯一事实来源）；营销场景忽略 */
  materials?: string | null
  /** 热点雷达 payload 溯源（§七 v1.10）；null/缺省 = 与热点无关 */
  sourceTopicId?: string | null
}

/** §五 update 白名单（id/project_id/created_at/source_topic_id 是身份与溯源，不可改） */
export interface UpdateContentInput {
  title?: string | null
  platform?: string | null
  topic?: string | null
  content?: string | null
  status?: string
  /** 发布时刻（epoch ms）；status 改到 published 且未给 → 自动补 now（v1.13 唯一真相来源） */
  published_at?: number | null
  /** 效果备注（三期 Learning 的真实标签来源；人工手填） */
  effect_note?: string | null
  /** 口吻/场景（可在首次生成前调整） */
  scene?: string
  /** 非营销场景的素材/要点 */
  materials?: string | null
}

export interface SaveVersionInput {
  /** 版本正文（老板手改后保存 source='user'，或采纳某 AI 版时随附） */
  content: string
  source?: string
  /** source='ai' 时的 prompt 快照；source='user' 忽略（§四：NULL） */
  prompt?: string | null
}

export interface GenerateContentSpec {
  /** 为既有草稿再生成（不给 = 自动新建一条 draft） */
  contentId?: string | null
  /**
   * contentId 指向的草稿已不存在时是否回落新建（仅「重试」用）。
   * 为什么需要：生成失败的空占位草稿会被清理，失败记录的 cursor 里 contentId 就成了死引用；
   * 重试应当重新开一条，而不是报 NOT_FOUND。默认 false：普通调用传错 id 仍要显式失败。
   */
  allowMissingDraft?: boolean
  /** 产物类型：post（三路角度，默认）/ shooting_script（单路 JSON 契约） */
  contentType?: string
  /** 业务线预设（photography/fashion/ai/空=通用）；不落 schema，进 prompt 快照 */
  businessLine?: string | null
  /** 发布平台（必填：内容总得是给某个平台的） */
  platform: string
  /** 选题/主题（老板输入或热点 payload 带入） */
  topic?: string | null
  title?: string | null
  /** 本次针对的具体客户/场景（可空） */
  customer?: string | null
  /** 口吻/场景：不传=沿用草稿行上的场景（没有则 marketing）；非营销场景不注入商家资料 */
  scene?: string | null
  /** 非营销场景的「素材/要点」（唯一事实来源）；不传=沿用草稿行上的素材 */
  materials?: string | null
  /** 新建草稿时的热点溯源（payload.topic_id） */
  sourceTopicId?: string | null
  /** 超预算 LIKE 裁剪关键词；缺省用 topic */
  query?: string | null
  /** 外部中止信号（面板卸载/切商家，08 同款） */
  signal?: AbortSignal
  /**
   * M1 修订（驳回后重写）：上一版正文 + 驳回意见。
   * 为什么必须带上一版：只给 feedback 时模型只能「整篇重写」，改不到点上。
   * **序号由主进程按库里的 revision_count 记账**（见 resolveRevision），客户端传 revision 会被忽略。
   */
  previousDraft?: string | null
  feedback?: string | null
}

export interface GenerationStreamInfo {
  /** 转发给渲染端的 streamId（`<genTaskId>-<角度key>`） */
  streamId: string
  angle: GenerationAngle
}

/** 一轮生成（IPC 层拿 angles[].streamId 去 forwardGatewayStream；cancel 中止全部三路） */
export interface ContentGenerationRun {
  genTaskId: string
  projectId: string
  /** 产物类型：post=三路共写一条草稿；shooting_script=单路一条 */
  contentType: ContentType
  /** 业务线预设（shooting_script 用；不落 schema） */
  businessLine: BusinessLine | null
  /** 三路共写这一条草稿 */
  contentId: string
  platform: Platform
  topic: string | null
  /** 本次口吻/场景：marketing=商家口吻；非营销=中性场景（不注入商家资料） */
  scene: ContentScene
  /** 非营销场景的素材/要点（进 prompt 与快照，作为唯一事实来源） */
  materials: string | null
  pack: ContextPack
  /** 本次 prompt 快照（三路共享同一 Context Pack；角度差异在各自流里体现） */
  promptSnapshot: string
  angles: GenerationStreamInfo[]
  /** 每条流的聚合句柄（iterator + result[resolve 前已落版本行] + cancel） */
  streams: Array<GatewayStreamHandle>
  /** 本次 run 新建的草稿 id；为空表示复用既有草稿（失败清理只删本轮新建的） */
  createdDraftId?: string | null
  cancel(): void
}

export interface ContentManagerOptions {
  database: MarketingDatabase
  /** 06 引擎（唯一上下文来源） */
  contextEngine: ContextEngine
  /** 07 客户端（唯一出站通道；硬规则 13） */
  gateway: GatewayClient
  logger?: (message: string) => void
  listLimit?: number
  /** 提示词覆盖 getter（装配层注入；缺省=全部用内置默认，验收/纯 Node 场景可省） */
  promptOverrides?: () => PromptOverrideMap | null
}

// ── ContentManager ────────────────────────────────────────────────────────────

let genTaskSeq = 0

export class ContentManager {
  private readonly database: MarketingDatabase
  private readonly contextEngine: ContextEngine
  private readonly gateway: GatewayClient
  private readonly logger?: (message: string) => void
  private readonly listLimit: number
  /** 提示词覆盖（同步 getter：装配层在 activate 时读 KV 一次，保存时刷新这张内存表） */
  private readonly promptOverrides: () => PromptOverrideMap | null
  /** 在途生成任务（genTaskId → cancel）；abort 两路定位与 before-quit 都查这张表 */
  private readonly activeGenerations = new Map<string, { cancel: () => boolean; projectId: string }>()

  constructor(options: ContentManagerOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentManager 需要注入式依赖配置')
    }
    if (!options.database || typeof options.database.request !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentManager 缺少依赖: database')
    }
    if (!options.contextEngine || typeof options.contextEngine.buildContextPack !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentManager 缺少依赖: contextEngine（06）')
    }
    if (!options.gateway || typeof options.gateway.createChatStream !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentManager 缺少依赖: gateway（07）')
    }
    this.database = options.database
    this.contextEngine = options.contextEngine
    this.gateway = options.gateway
    this.logger = options.logger
    this.listLimit = clamp(options.listLimit, DEFAULT_LIST_LIMIT, 1, 5000)
    this.promptOverrides = options.promptOverrides ?? (() => null)
  }

  private log(message: string): void {
    this.logger?.(message)
  }

  // ── 列表 / 单条 ────────────────────────────────────────────────────────────

  async listContents(projectId: string, options: ContentListOptions = {}): Promise<ContentRow[]> {
    const pid = requireId(projectId, 'listContents')
    const where: Record<string, unknown> = { project_id: pid }
    if (options.status) where.status = requireStatus(options.status)
    if (options.platform) where.platform = requirePlatform(options.platform)
    const rows = await this.database.request<ContentRow[]>('contents.list', {
      where,
      order: ['created_at', 'id'],
      limit: clamp(options.limit, this.listLimit, 1, 5000)
    })
    const list = Array.isArray(rows) ? rows : []
    // 新草稿排前面（05a 同口径：服务端 ASC，展示序在 manager 收敛）
    return list.slice().sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /** 单条；不存在或跨 Project → NOT_FOUND */
  async getContent(projectId: string, id: string): Promise<ContentRow> {
    const pid = requireId(projectId, 'getContent')
    const cid = requireText(id, 'getContent', 'id')
    const row = await this.database.request<ContentRow | null>('contents.get', { keys: { id: cid } })
    if (!row || row.project_id !== pid) {
      throw new AppError(ERROR_CODES.NOT_FOUND, `内容不存在: ${cid}`, { projectId: pid, id: cid })
    }
    return row
  }

  // ── 创建 / 更新 / 删除 ─────────────────────────────────────────────────────

  /** 手工新建（多数时候是空草稿/只填选题；带热点 payload 时校验 source_topic_id 真实存在） */
  async createContent(projectId: string, input: CreateContentInput): Promise<ContentRow> {
    const pid = requireId(projectId, 'createContent')
    await assertProjectExists(this.database, pid)
    const platform = optionalPlatform(input?.platform)
    const sourceTopicId = await assertSourceTopic(this.database, input?.sourceTopicId)
    const contentType = normalizeContentType(input?.contentType)
    const scene = normalizeSceneInput(input?.scene)
    assertSceneSupportsContentType(scene, contentType)
    const now = Date.now()
    const row: ContentRow = {
      id: randomUUID(),
      project_id: pid,
      content_type: contentType,
      title: normalizeTitle(input?.title),
      platform,
      topic: normalizeTopic(input?.topic),
      source_topic_id: sourceTopicId,
      content: normalizeBody(input?.content),
      status: 'draft',
      published_at: null,
      effect_note: null,
      scene,
      materials: scene === 'marketing' ? null : normalizeMaterials(input?.materials),
      // 不显式传 revision_count：旧库 worker 的列白名单不含它（插库走 DB 默认 0），
      // 计数由 generate() 的记账逻辑递增。
      created_at: now,
      updated_at: now
    }
    const res = await this.database.request<{ row: ContentRow }>('contents.create', { data: row })
    const saved = res?.row ?? (await this.getContent(pid, row.id))
    this.log(`[content] 新建草稿 ${saved.id}（project=${pid} type=${saved.content_type} scene=${scene} platform=${platform ?? '-'} topic=${String(saved.topic ?? '').slice(0, 30)}）`)
    return saved
  }

  /**
   * 白名单更新（title/platform/topic/content/status/published_at/effect_note）。
   * 空 patch → 原样返回不刷 updated_at（05a 口径）。
   * 发布语义（v1.13）：status 改到 published → published_at 自动补 now（除非显式给了合法值）；
   * 发布要求正文非空（「标记已发布」的前提是有一篇成稿）。
   */
  async updateContent(projectId: string, id: string, patch: UpdateContentInput): Promise<ContentRow> {
    const pid = requireId(projectId, 'updateContent')
    const existing = await this.getContent(pid, id)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'updateContent 需要一个 patch 对象', { field: 'patch' })
    }
    // content_type 与 source_topic_id 同为创建时身份：白名单不含 → 不可改（09 的 source_topic_id 先例）
    const allowed = ['title', 'platform', 'topic', 'content', 'status', 'published_at', 'effect_note', 'scene', 'materials']
    const unknown = Object.keys(patch).filter((k) => !allowed.includes(k))
    if (unknown.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不允许更新的字段: ${unknown.join(', ')}`, {
        fields: unknown,
        allowed
      })
    }
    const data: Partial<Record<keyof ContentRow, unknown>> = {}
    if (has(patch, 'title')) data.title = normalizeTitle(patch.title)
    if (has(patch, 'platform')) data.platform = optionalPlatform(patch.platform)
    if (has(patch, 'topic')) data.topic = normalizeTopic(patch.topic)
    if (has(patch, 'content')) data.content = normalizeBody(patch.content)
    if (has(patch, 'status')) data.status = requireStatus(patch.status as string)
    if (has(patch, 'effect_note')) data.effect_note = normalizeEffectNote(patch.effect_note)
    if (has(patch, 'published_at')) data.published_at = normalizePublishedAt(patch.published_at)
    if (has(patch, 'scene') || has(patch, 'materials')) {
      const nextScene = has(patch, 'scene')
        ? normalizeSceneInput(patch.scene)
        : normalizeSceneInput(existing.scene)
      assertSceneSupportsContentType(nextScene, existing.content_type)
      // 切回营销场景时把素材清空：它只服务非营销场景，留着会变成「看不见的第二真相源」
      data.scene = nextScene
      data.materials = nextScene === 'marketing' ? null : has(patch, 'materials') ? normalizeMaterials(patch.materials) : normalizeMaterials(existing.materials)
    }

    // 发布校验 + published_at 自动补：以「本次落库后的最终状态」为准（patch 或沿用旧值）
    const finalStatus = (data.status as string | undefined) ?? existing.status
    if (finalStatus === 'published') {
      const finalBody = has(data, 'content') ? String(data.content ?? '').trim() : String(existing.content ?? '').trim()
      if (!finalBody) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          '还没有正文，不能标记为已发布（发布 = 人工对成稿的确认动作）',
          { field: 'content', reason: 'publish-without-content' }
        )
      }
      // 重新发布（approved/draft → published）要刷新发布时间；published→published 保持原值
      if (
        !has(data, 'published_at') &&
        (existing.status !== 'published' || !existing.published_at)
      ) {
        data.published_at = Date.now()
      }
    }
    // 从 published 改回其它状态：published_at 保留为「最近一次发布时间」（不制造两个真相）
    const changed = Object.keys(data).length > 0
    if (!changed) return existing
    data.updated_at = Date.now()
    const res = await this.database.request<{ row: ContentRow }>('contents.update', {
      keys: { id: existing.id },
      data: { ...data, id: existing.id, project_id: pid }
    })
    const saved = res?.row ?? (await this.getContent(pid, existing.id))
    this.log(`[content] 已更新 ${existing.id}（status=${saved.status}）`)
    return saved
  }

  /** 删除内容（幂等；versions 随 FK CASCADE） */
  async deleteContent(
    projectId: string,
    id: string
  ): Promise<{ projectId: string; id: string; deleted: boolean }> {
    const pid = requireId(projectId, 'deleteContent')
    const cid = requireText(id, 'deleteContent', 'id')
    const row = await this.database.request<ContentRow | null>('contents.get', { keys: { id: cid } })
    if (!row || row.project_id !== pid) return { projectId: pid, id: cid, deleted: false }
    await this.database.request('contents.delete', { keys: { id: cid } })
    this.log(`[content] 已删除 ${cid}（project_id=${pid}，版本级联清除）`)
    return { projectId: pid, id: cid, deleted: true }
  }

  /**
   * 生成失败收尾：删除「本次失败留下、且完全空」的占位草稿。
   *
   * 为什么需要：草稿先行会让失败任务也留下一条空 content 行；用户能从内容列表点进去，
   * 文案都没生成出来却还能配图（用户实测反馈的流程错误）。只在以下同时成立时删：
   * 无正文、无标题、无版本、revision_count=0 —— 任何用户输入/已生成产物都不会被删。
   * 返回是否删除；调用方（content IPC）在 run 收口后调用，失败不影响记录本身。
   */
  async discardEmptyDraft(projectId: string, id: string): Promise<boolean> {
    const pid = requireId(projectId, 'discardEmptyDraft')
    const cid = requireText(id, 'discardEmptyDraft', 'id')
    const row = await this.database
      .request<ContentRow | null>('contents.get', { keys: { id: cid } })
      .catch(() => null)
    if (!row || row.project_id !== pid) return false
    const body = typeof row.content === 'string' ? row.content.trim() : ''
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    if (body || title) return false
    if (Number(row.revision_count) > 0) return false
    // 对抗审查 P1-1：删除前必须「成功确认 0 版本」。读失败/结构异常一律不删（fail-closed），
    // 否则 DB 抖动会把有版本的用户草稿当空占位删掉。
    const versions = await this.database.request<unknown[]>('content_versions.list', {
      where: { content_id: cid },
      limit: 1
    })
    if (!Array.isArray(versions)) return false
    if (versions.length) return false
    await this.database.request('contents.delete', { keys: { id: cid } })
    this.log(`[content] 清理生成失败的空占位草稿 ${cid}`)
    return true
  }

  // ── 版本 ───────────────────────────────────────────────────────────────────

  /** 该内容的版本清单（version 升序；UI 历史面板直接渲染） */
  async listVersions(projectId: string, id: string): Promise<ContentVersionView[]> {
    const pid = requireId(projectId, 'listVersions')
    const content = await this.getContent(pid, id)
    const rows = await this.database.request<ContentVersionRow[]>('content_versions.list', {
      where: { content_id: content.id },
      order: ['version', 'id'],
      limit: 5000
    })
    const list = Array.isArray(rows) ? rows : []
    return list
      .slice()
      .sort((a, b) => a.version - b.version)
      .map((row) => attachRenderedContent(row, content.content_type))
  }

  /**
   * 保存一个版本（老板改稿 → source='user'，prompt=NULL；§四）。
   * `activate=true` 时同时把正文写回 contents.content（「用这版」语义——
   * 采纳 AI 版本走 updateContent，不需要版本层动作）。
   */
  async saveVersion(
    projectId: string,
    id: string,
    input: SaveVersionInput,
    options: { activate?: boolean } = {}
  ): Promise<{ version: ContentVersionRow; content: ContentRow }> {
    const pid = requireId(projectId, 'saveVersion')
    const content = await this.getContent(pid, id)
    const source = normalizeVersionSource(input?.source)
    const body = truncateContent(requireBody(input?.content, 'saveVersion'))
    const prompt = source === 'ai' ? truncatePrompt(optionalText(input?.prompt) || '（prompt 快照缺失）') : null
    const version = await this.appendVersion(content.id, body, source, prompt)
    let savedContent = content
    if (options.activate && content.content !== body) {
      savedContent = await this.updateContent(pid, content.id, { content: body })
    }
    this.log(`[content] ${content.id} 存版本 v${version.version}（source=${source}${options.activate ? '，并设为正文' : ''}）`)
    return { version, content: savedContent }
  }

  // ── 生成（一次 3 版供选） ──────────────────────────────────────────────────

  /**
   * 发起一轮生成：3 个固定角度 = 3 条并行流。返回三路聚合句柄
   * （`result.resolve` 前该角度的版本行已落库——abort 的流不落）。
   */
  async generate(projectId: string, spec: GenerateContentSpec): Promise<ContentGenerationRun> {
    const pid = requireId(projectId, 'generate')
    const platform = requirePlatform(spec?.platform)
    const topic = normalizeTopic(spec?.topic)
    // 显式传了才认（非法值不静默归一）；没传时留 null，给下面「按草稿行上类型兜底」留口子
    const rawType = spec?.contentType
    const declaredType =
      rawType === undefined || rawType === null || rawType === '' ? null : normalizeContentType(rawType)
    let contentType: ContentType = declaredType ?? 'post'
    const businessLine = normalizeBusinessLine(spec?.businessLine)
    // 场景/素材：显式传了先校验（坏值在请求外发前拒，不白建草稿/不烧 token）
    const declaredScene =
      spec?.scene === undefined || spec?.scene === null || spec?.scene === ''
        ? null
        : normalizeSceneInput(spec.scene)
    const materialsProvided = has(spec ?? {}, 'materials')
    const declaredMaterials = materialsProvided ? normalizeMaterials(spec?.materials) : null
    await assertProjectExists(this.database, pid)

    // 草稿先行：三路共写一条，生成前就有 contentId（中止时老板至少能看到「生成到一半的草稿」载体）
    let contentId = optionalText(spec?.contentId)
    if (contentId) {
      // 失败占位草稿会被主进程清理；重试沿用旧 cursor 时 contentId 可能已不存在 → 回落新建，
      // 而不是让「重试」直接报 NOT_FOUND（用户只想要一次新的生成）。
      let existing: ContentRow | null = null
      try {
        existing = await this.getContent(pid, contentId)
      } catch (e) {
        if ((e as { code?: string })?.code !== ERROR_CODES.NOT_FOUND || spec?.allowMissingDraft !== true) throw e
        // 对抗审查 P1-4：NOT_FOUND 同时覆盖「不存在」和「别的 project」，不能一律回落新建。
        // 只有确认这一行真的不存在（跨 project 查不到也行）才允许重试回落。
        const anywhere = await this.database.request<ContentRow | null>('contents.get', { keys: { id: contentId } })
        if (anywhere) throw e
        this.log(`[content] 重试指向的草稿已不存在（${contentId}），改为新建草稿`)
        contentId = null
      }
      if (existing) {
        contentId = existing.id
        // 行上的 content_type 是**读取侧的唯一真相**（listVersions 按它决定要不要 parseShootingScript），
        // 生成侧必须与它一致：显式传了别的类型 → 报错，而不是把图文版本写进脚本草稿（反之亦然）。
        // 两个真相来源一旦漂移，版本行里的 JSON/纯文本就永远拿不到 rendered_content。
        const rowType = normalizeContentType(existing.content_type)
        if (declaredType && declaredType !== rowType) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            `产物类型与草稿不一致：草稿是 ${rowType}，本次请求是 ${declaredType}`,
            { field: 'contentType', contentId, expected: rowType, actual: declaredType }
          )
        }
        contentType = rowType
      }
    }
    let createdDraftId: string | null = null
    if (!contentId) {
      const created = await this.createContent(pid, {
        contentType,
        title: spec?.title ?? null,
        platform,
        topic,
        scene: declaredScene ?? DEFAULT_CONTENT_SCENE,
        materials: declaredMaterials,
        sourceTopicId: spec?.sourceTopicId ?? null
      })
      contentId = created.id
      createdDraftId = created.id
    }

    try {
    // M1 修订记账（**主进程唯一真源**）：驳回一次 = 一次修订，按库里 `revision_count` 递增。
    // 两个坑都在这里绕开：
    //   ① 不采信客户端传来的序号（否则永远传 1 就能无限重写，模型费用不受控）；
    //   ② 不按「ai 版本行数」推导（一次图文生成并行落 3 条 ai 版本，会让首轮生成完就顶上限）。
    // 计数发生在**请求被接受时**（失败尝试也计一次）：重试本身就要花一次模型调用，宁严不松。
    const previousDraft = normalizeOptionalText(spec?.previousDraft, CONTENT_REVISION_DRAFT_MAX, 'previousDraft')
    const feedback = normalizeOptionalText(spec?.feedback, CONTENT_REVISION_FEEDBACK_MAX, 'feedback')
    const currentRow = await this.getContent(pid, contentId)
    // 场景与素材：请求显式传了以请求为准（首次生成/换口吻重写），否则沿用草稿行上的值。
    // 素材只服务非营销场景；营销场景一律落 null，避免「看不见的第二真相源」。
    const scene: ContentScene = declaredScene ?? normalizeSceneInput(currentRow.scene)
    const materials =
      scene === 'marketing'
        ? null
        : materialsProvided
          ? declaredMaterials
          : normalizeMaterials(currentRow.materials)
    assertSceneSupportsContentType(scene, contentType)
    if (scene !== normalizeSceneInput(currentRow.scene) || materials !== normalizeMaterials(currentRow.materials)) {
      await this.database.request('contents.update', {
        keys: { id: contentId },
        data: { scene, materials }
      })
    }
    const storedRevision = Number(currentRow.revision_count) || 0
    const revision = resolveRevision(storedRevision, feedback)
    if (revision > CONTENT_MAX_REVISIONS) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `已到修订上限（最多 ${CONTENT_MAX_REVISIONS} 次），请直接编辑正文或新建内容`,
        { field: 'revision', max: CONTENT_MAX_REVISIONS, actual: revision }
      )
    }
    if (revision > 0) {
      await this.database.request('contents.update', {
        keys: { id: contentId },
        data: { revision_count: revision }
      })
    }
    const revisionCtx = revision ? { revision, previousDraft, feedback } : null

    // 覆盖表在 **pack 构建之前**捕获一次，作为本次生成的唯一快照：pack 的平台规则、快照版本标签、
    // 角度文案、落库的【本版角度】标签全部用它。若像以前那样在 pack 之后才读，用户在 pack 构建
    // 窗口里改平台提示词，就会出现「快照头标 v2、正文 rules 还是 v1」的自相矛盾。
    const overrides = this.promptOverrides()

    // 非营销场景：不注入商家资料/知识库（用户素材才是唯一事实来源），平台规则换中性模板。
    // 营销场景保持原路径（pack 照常带 business/knowledge/营销平台规则），零行为变化。
    const neutralPlatformRule =
      scene === 'marketing' ? null : resolvePlatformRule(platform, overrides, scene)
    // Context Pack（06）：task 固定 + query 用选题（超预算 LIKE 裁剪，§六）
    const pack = await this.contextEngine.buildContextPack(pid, {
      platform,
      task: contentType === 'shooting_script' ? 'shooting-script' : 'content-draft',
      customer: normalizeOptionalText(spec?.customer, 1_000, 'customer'),
      query: normalizeOptionalText(spec?.query ?? topic, 200, 'query'),
      // 内容生成：分块检索 + 知识预算（只取与选题相关的片段；AI 顾问仍全量）
      knowledgeTokenCap: CONTENT_KNOWLEDGE_TOKEN_CAP,
      chunkRetrieval: true,
      // 内容生成不把商家电话/地址拼进上下文：模型看到就会往正文里抄，平台也限流
      includeContact: false,
      // 与本次快照标签同源：pack.platformRule 也用这份，避免生成期间改表导致头标与正文规则错位
      promptOverridesSnapshot: overrides,
      ...(scene === 'marketing'
        ? {}
        : { skipMerchantContext: true, platformRuleOverride: neutralPlatformRule })
    })
    const promptSnapshot = buildPromptSnapshot(pack, platform, topic, {
      contentType,
      businessLine,
      scene,
      materials,
      promptOverrides: overrides
    })

    const genTaskId = `content-${++genTaskSeq}-${Date.now().toString(36)}`
    const controller = new AbortController()
    if (spec?.signal) {
      if (spec.signal.aborted) controller.abort()
      else spec.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    let cancelled = controller.signal.aborted

    const streams: Array<GatewayStreamHandle> = []
    const handles: GatewayStreamHandle[] = []
    const cancel = (): boolean => {
      if (cancelled) return false
      cancelled = true
      controller.abort()
      for (const h of handles) {
        try {
          h.cancel()
        } catch {
          /* 尽力 */
        }
      }
      return true
    }
    this.activeGenerations.set(genTaskId, { cancel, projectId: pid })

    try {
      if (contentType === 'shooting_script') {
        // 单路 SSE 流 + 严格 JSON 契约（结构化产物不走三角度；temp 0.4 收稳输出）
        const raw = this.gateway.createChatStream({
          projectId: pid,
          // 唯一会话键：单路同样不进商家 sticky 历史，也不与其它任务并发穿插
          conversationKey: `content-${genTaskId}-script`,
          messages: buildShootingScriptMessages(pack, platform, topic, businessLine, revisionCtx, overrides),
          temperature: 0.4,
          signal: controller.signal
        })
        handles.push(raw)
        streams.push(wrapHandleSaveVersion(raw, {
          isCancelled: () => cancelled || controller.signal.aborted,
          persist: (text) => this.persistShootingScriptVersion(contentId, text, promptSnapshot)
        }))
      } else {
        // 角度随场景变：营销=直给/故事/异议；非营销=场景定义的三路（分享/公告/知识各 3 个）
        const angles = resolveGenerationAngles(scene, contentType, overrides)
        for (let i = 0; i < angles.length; i++) {
          const angle = angles[i]
          const raw = this.gateway.createChatStream({
            projectId: pid,
            // 每角度独立会话键：三路并行不共用 sticky user（并发写会互相穿插），
            // 也不进商家 Advisor 的历史（05b 同口径）
            conversationKey: `content-${genTaskId}-a${i}`,
            messages: buildGenerationMessages(
              pack,
              platform,
              topic,
              angle,
              promptSnapshot,
              revisionCtx,
              overrides,
              scene,
              materials
            ),
            temperature: 0.8, // 创作允许发挥；护栏在 system 里兜底（08 的 0 是给「忠实转录/回答」的）
            signal: controller.signal
          })
          handles.push(raw)
          streams.push(wrapHandleSaveVersion(raw, {
            isCancelled: () => cancelled || controller.signal.aborted,
            persist: (text) => this.persistAiVersion(contentId, text, angle, promptSnapshot, overrides)
          }))
        }
      }
    } catch (e) {
      this.activeGenerations.delete(genTaskId)
      cancel()
      throw e
    }

    const runAngles: GenerationStreamInfo[] =
      contentType === 'shooting_script'
        ? [{ streamId: `${genTaskId}-script`, angle: SCRIPT_ANGLE }]
        : resolveGenerationAngles(scene, contentType, overrides).map((angle) => ({
            streamId: `${genTaskId}-${angle.key}`,
            angle
          }))
    const run: ContentGenerationRun = {
      genTaskId,
      projectId: pid,
      contentType,
      businessLine,
      contentId,
      platform,
      topic,
      scene,
      materials,
      pack,
      promptSnapshot,
      angles: runAngles,
      streams,
      createdDraftId,
      cancel: () => {
        cancel()
      }
    }
    this.log(
      `[content] generate ${genTaskId} → ${contentId}（type=${contentType} scene=${scene} platform=${platform}，${runAngles.length} 路，knowledge=${pack.knowledge.length}，materials=${materials ? materials.length + '字' : '-'}）`
    )
    // 三路全部落定后注销（版本行在各流 resolve 里已各自落库）
    void Promise.allSettled(streams.map((s) => s.result)).finally(() => {
      this.activeGenerations.delete(genTaskId)
    })
    return run
    } catch (error) {
      // 对抗审查 P1-7：建草稿后、run 返回前的任何异常（上下文包/建流/修订上限）都要清掉本轮新建的
      // 空草稿；不清理的话 IPC 拿不到 contentId，失败清理永远够不着。
      if (createdDraftId) {
        try {
          await this.discardEmptyDraft(pid, createdDraftId)
        } catch {
          /* 清理是尽力而为：原始错误优先抛给调用方 */
        }
      }
      throw error
    }
  }

  /** abort 两路定位（05b 同语义）：taskId 优先，回落 projectId；返回是否命中 */
  cancelGeneration(genTaskId: string): boolean {
    const id = typeof genTaskId === 'string' ? genTaskId.trim() : ''
    const entry = id ? this.activeGenerations.get(id) : undefined
    return entry ? entry.cancel() : false
  }

  cancelGenerationByProject(projectId: string): number {
    const pid = typeof projectId === 'string' ? projectId.trim() : ''
    if (!pid) return 0
    let n = 0
    for (const [, entry] of [...this.activeGenerations]) {
      if (entry.projectId !== pid) continue
      try {
        if (entry.cancel()) n += 1
      } catch {
        /* 尽力中止 */
      }
    }
    return n
  }

  cancelAllGenerations(): number {
    let count = 0
    for (const [, entry] of this.activeGenerations) {
      try {
        if (entry.cancel()) count += 1
      } catch {
        /* 忽略：尽力中止 */
      }
    }
    this.activeGenerations.clear()
    return count
  }

  activeGenerationCount(): number {
    return this.activeGenerations.size
  }

  // ── 内部 ──────────────────────────────────────────────────────────────────

  /**
   * 生成成功文本 → 版本行（版本写入在 appendVersion 里按 contentId 串行化）。
   *
   * promptOverrides 必须传「本次生成实际用的那份」快照（生成开始时捕获的，见 generate 里的
   * `const overrides = this.promptOverrides()`），不能在这里重新读实时 getter——否则生成期间用户
   * 改了覆盖表，版本标签会标成本版未实际使用的新版本（归因错位）。
   * 参数**必填**（可为 null=本次生成无覆盖表），漏传直接编译错，避免将来新增调用点静默错标。
   */
  private async persistAiVersion(
    contentId: string,
    text: string,
    angle: GenerationAngle,
    promptSnapshot: string,
    promptOverrides: PromptOverrideMap | null
  ): Promise<ContentVersionRow> {
    const body = truncateContent(normalizeRecognizedBody(text))
    if (!body) {
      // 模型空输出：不落空版本（UI 该版本位显示「未产出」并给重试入口）
      throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, `「${angle.label}」角度未产出正文`, {
        contentId,
        angle: angle.key,
        reason: 'empty-generation'
      })
    }
    // §四：source='ai' 的 prompt 必带快照（角度差异也在快照里体现）。
    // 角度版本逐版标注：这一路实际用的是哪个 angle id 的哪一版，与共享快照的版本标签互补。
    const anglePromptId = angle.promptId
    if (!anglePromptId) {
      // persistAiVersion 只服务图文多路；分镜走 persistShootingScriptVersion，走到这里就是接线错误
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `未知内容角度：${angle.key}`, { angle: angle.key })
    }
    const angleVersion = promptVersionLabel(anglePromptId, resolvePrompt(anglePromptId, promptOverrides))
    const prompt = truncatePrompt(
      promptSnapshot + `\n【本版角度】${angle.label}（${angleVersion}）：${angle.instruction}`
    )
    return this.appendVersion(contentId, body, 'ai', prompt)
  }

  /**
   * 分镜脚本生成文本 → 版本行：
   * - 先按严格 JSON 契约解析：解析失败直接抛 VALIDATION_ERROR → **不落版本行**
   *   （已上屏的原始流文本由渲染端保留可复制，软失败）；
   * - 版本行 content = 规范化 JSON（忠实快照、可重渲染）；
   * - 返回渲染文本，聚合句柄挂到 result.deliverable（「采用」写回 contents.content）。
   */
  private async persistShootingScriptVersion(
    contentId: string,
    text: string,
    promptSnapshot: string
  ): Promise<{ version: ContentVersionRow; deliverable: string }> {
    const script = parseShootingScript(text)
    const body = truncateContent(serializeShootingScript(script))
    const version = await this.appendVersion(contentId, body, 'ai', truncatePrompt(promptSnapshot))
    return { version, deliverable: renderScriptText(script) }
  }

  /**
   * 存版本（按 contentId 串行化）。
   *
   * 三路流式生成**并行**完成时，两个 persist 可能同时读到同一个 maxVersion → 写出重复 v 号
   * （表上没有 UNIQUE(content_id,version)，DB 不会拦）。这里用 per-key promise 链把
   * 「读最大号 → 写新行」锁成互斥段；同一草稿的并发生成/手存版本全部排队。
   */
  private readonly versionWriteChain = new Map<string, Promise<unknown>>()

  private async appendVersion(
    contentId: string,
    body: string,
    source: ContentVersionSource,
    prompt: string | null
  ): Promise<ContentVersionRow> {
    const run = () => this.appendVersionLocked(contentId, body, source, prompt)
    const prev = this.versionWriteChain.get(contentId) ?? Promise.resolve()
    const next = prev.then(run, run)
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    this.versionWriteChain.set(contentId, tail)
    try {
      return await next
    } finally {
      if (this.versionWriteChain.get(contentId) === tail) this.versionWriteChain.delete(contentId)
    }
  }

  private async appendVersionLocked(
    contentId: string,
    body: string,
    source: ContentVersionSource,
    prompt: string | null
  ): Promise<ContentVersionRow> {
    const rows = await this.database.request<ContentVersionRow[]>('content_versions.list', {
      where: { content_id: contentId },
      order: ['version'],
      limit: 5000
    })
    const list = Array.isArray(rows) ? rows : []
    const maxVersion = list.reduce((m, v) => Math.max(m, Number(v.version) || 0), 0)
    const row: ContentVersionRow = {
      id: randomUUID(),
      content_id: contentId,
      version: maxVersion + 1,
      content: body,
      source,
      prompt,
      created_at: Date.now()
    }
    const res = await this.database.request<{ row: ContentVersionRow }>('content_versions.create', { data: row })
    return res?.row ?? row
  }
}

export function createContentManager(options: ContentManagerOptions): ContentManager {
  return new ContentManager(options)
}

// ── 聚合句柄：done 之前落版本行（渲染端收到 done 必然能读到版本） ─────────────

/**
 * 包一层 07 的 handle：iterator 原样透传；`result` resolve 前把成功文本落成版本行。
 * - 中止（自己 cancel 或 aborted 结果）→ 不落版本，原样回传 `{aborted:true}`；
 * - 上游失败 → 不吞错，原 reject（07 语义：失败按 §五 码透传）；
 * - 落库自身失败 → reject（「done 已到但版本没落」是最坏竞态，宁可变错误）。
 */
export function wrapHandleSaveVersion(
  raw: GatewayStreamHandle,
  hooks: { isCancelled: () => boolean; persist: (text: string) => Promise<unknown> }
): GatewayStreamHandle {
  const result = raw.result.then(
    async (r: GatewayStreamResult): Promise<GatewayStreamResult> => {
      if (hooks.isCancelled() || r.aborted) return r
      if (!r.text.trim()) return r
      const persisted = await hooks.persist(r.text)
      // 结构化产物（shooting_script）：persist 返回渲染文本 → 挂 deliverable，随 done 给渲染端
      if (
        persisted &&
        typeof persisted === 'object' &&
        typeof (persisted as { deliverable?: unknown }).deliverable === 'string'
      ) {
        return { ...r, deliverable: (persisted as { deliverable: string }).deliverable }
      }
      return r
    }
  )
  result.catch(() => undefined)
  return {
    iterator: raw.iterator,
    result,
    cancel: () => raw.cancel()
  }
}

// ── 消息组装（纯函数，验收直接断言） ─────────────────────────────────────────

/** M1：修订上下文（驳回后重写用；null = 首次生成） */
export interface GenerationRevisionContext {
  /** 第几次修订（1 起；上限 CONTENT_MAX_REVISIONS） */
  revision: number
  /** 上一版正文（定点修改的依据；过长已在入口截断） */
  previousDraft: string | null
  /** 驳回意见（老板写的那句） */
  feedback: string | null
}

/**
 * 修订区块：只给意见 = 模型只能整篇重写，改不到点上；
 * 带上上一版正文才是「定点修改」。这是 M1 的核心差异，别退化成只拼 feedback。
 */
function renderRevisionSection(ctx: GenerationRevisionContext | null | undefined): string {
  if (!ctx || !Number.isFinite(ctx.revision) || ctx.revision <= 0) return ''
  const lines = [`本版是第 ${ctx.revision} 次修订：只改用户指出的问题，其余段落保持与上一版一致，不要整篇重写。`]
  if (ctx.feedback) lines.push(`用户驳回意见：${ctx.feedback}`)
  if (ctx.previousDraft) lines.push('', '上一版正文（据此定点修改）：', ctx.previousDraft)
  return lines.join('\n')
}

export function buildGenerationMessages(
  pack: ContextPack,
  platform: Platform,
  topic: string | null,
  angle: GenerationAngle,
  promptSnapshot: string,
  revisionCtx?: GenerationRevisionContext | null,
  promptOverrides?: PromptOverrideMap | null,
  scene?: ContentScene | null,
  materials?: string | null
): GatewayChatMessage[] {
  void promptSnapshot // system 里只放护栏；Context Pack 快照随版本落库，不重复塞进每条请求
  const activeScene: ContentScene = scene ?? DEFAULT_CONTENT_SCENE
  if (activeScene !== 'marketing') {
    // 非营销场景：不拼商家资料/知识库，用户素材是唯一事实来源；平台规则用中性模板（pack 已换）
    const sceneInstruction = [
      `发布平台：${platform}。`,
      `场景：${CONTENT_SCENE_LABELS[activeScene]}（${CONTENT_SCENE_HINTS[activeScene]}）。`,
      topic ? `选题/主题：${topic}。` : '选题：围绕用户素材写一篇完整内容。',
      `本版风格：${angle.label}。${angle.instruction}`,
      renderRevisionSection(revisionCtx),
      '',
      '——— 用户素材（唯一事实来源） ———',
      materials?.trim() ||
        '（本次没有提供素材：只写选题本身能支撑的内容，不要编造任何数字、时间、地点、案例或资质）',
      '',
      renderPackRuleSection(platform, pack.platformRule)
    ]
      .filter(Boolean)
      .join('\n')
    const sceneGuardrails = resolveSceneGuardrails(activeScene, promptOverrides)
    // 场景护栏被老板整段覆盖时，运行时仍追加联系方式/人工发布红线（与营销路径同一机制：
    // 规则正文取完整句子判断，覆盖里写「可以写门店地址」这种近似句不算已覆盖）。
    const sceneSystem = sceneGuardrails.includes(SCENE_CONTACT_RULE)
      ? sceneGuardrails
      : `${sceneGuardrails}\n${SCENE_CONTACT_RULE}`
    return [
      { role: 'system', content: sceneSystem },
      // 素材同样过一遍联系方式脱敏：用户可能整段粘贴含电话的文案
      { role: 'user', content: [textPart(redactContactInfo(sceneInstruction))] }
    ]
  }
  const instruction = [
    `发布平台：${platform}。`,
    topic ? `选题/主题：${topic}。` : '选题：由你从商家资料里挑一个最能打的点。',
    `本版风格：${angle.label}。${angle.instruction}`,
    renderRevisionSection(revisionCtx),
    pack.businessCompleteness.missing.length
      ? `资料缺口：${pack.businessCompleteness.missing.join('、')}（涉及缺口时按护栏第 2 条诚实处理）。`
      : '',
    '',
    '——— 商家资料（唯一事实来源） ———',
    renderContextPackText(pack),
    '',
    // 规则正文取 pack.platformRule（06 挂载，与 pack 同源）——不用 platform 现查全局模板，
    // 防 pack 语境与注入规则两条派生链漂移（快照复盘「当时提示词」依赖这个同源）
    renderPackRuleSection(platform, pack.platformRule)
  ]
    .filter(Boolean)
    .join('\n')
  // 默认护栏已含第 5 条；老板整段覆盖护栏时运行时追加，保证这条红线删不掉。
  // 用完整规则文本而不是短子串判断：覆盖正文里写「不要写电话号码，可以写门店地址」不能算已覆盖。
  const guardrails = resolveGuardrails('content', promptOverrides)
  const systemContent = guardrails.includes(CONTENT_CONTACT_RULE)
    ? guardrails
    : `${guardrails}\n${CONTENT_CONTACT_RULE}`
  return [
    { role: 'system', content: systemContent },
    // 知识库/上一版正文可能含联系方式：发请求前做确定性脱敏（护栏是软约束，脱敏是硬兜底）
    { role: 'user', content: [textPart(redactContactInfo(instruction))] }
  ]
}

/** 分镜脚本请求消息（单路 JSON；平台规则走 pack 同源注入，口径写明「产出脚本不是视频」） */
export function buildShootingScriptMessages(
  pack: ContextPack,
  platform: Platform,
  topic: string | null,
  businessLine: BusinessLine | null,
  revisionCtx?: GenerationRevisionContext | null,
  promptOverrides?: PromptOverrideMap | null
): GatewayChatMessage[] {
  const instruction = [
    `发布平台：${platform}。`,
    topic ? `选题/主题：${topic}。` : '选题：由你从商家资料里挑一个最适合拍短视频的点。',
    businessLineText(businessLine, pack.projectIndustry),
    renderRevisionSection(revisionCtx),
    '',
    shootingScriptContractText(),
    '',
    '——— 商家资料（唯一事实来源） ———',
    renderContextPackText(pack),
    '',
    renderPackRuleSection(platform, pack.platformRule)
  ]
    .filter(Boolean)
    .join('\n')
  // 分镜同样有联系方式风险（知识库/上一版正文）；默认护栏 + 运行时追加 + 确定性脱敏三层
  const shootingGuardrails = resolveGuardrails('shooting', promptOverrides)
  const shootingSystem = shootingGuardrails.includes(SHOOTING_CONTACT_RULE)
    ? shootingGuardrails
    : `${shootingGuardrails}\n${SHOOTING_CONTACT_RULE}`
  return [
    { role: 'system', content: shootingSystem },
    { role: 'user', content: [textPart(redactContactInfo(instruction))] }
  ]
}

/** prompt 快照正文（§四：source=ai 必存）：任务 + 平台 + 选题 +（业务线/JSON 契约）+ Context Pack
 *
 * 头部追加 `【提示词版本】…`（一期归因）：快照里存下「这次用的是哪几条提示词、各自哪一版」，
 * 出问题时能直接回答「是改了提示词之后变差的吗」。
 */
export function buildPromptSnapshot(
  pack: ContextPack,
  platform: Platform,
  topic: string | null,
  options: {
    contentType?: ContentType
    businessLine?: BusinessLine | null
    promptOverrides?: PromptOverrideMap | null
    /** 口吻/场景（marketing=营销，沿旧快照形状；非营销=中性场景快照） */
    scene?: ContentScene | null
    /** 非营销场景的用户素材（唯一事实来源） */
    materials?: string | null
  } = {}
): string {
  const contentType = normalizeContentType(options.contentType)
  const scene = options.scene && options.scene !== 'marketing' ? options.scene : null
  const taskLabel =
    contentType === 'shooting_script'
      ? 'shooting-script（分镜脚本，单路 JSON）'
      : scene
        ? `content-draft · 场景：${CONTENT_SCENE_LABELS[scene]}（${scene}，不注入商家资料）`
        : 'content-draft'
  const platformPromptId: PromptId = scene
    ? neutralPlatformPromptId(platform)
    : platform === 'xiaohongshu'
      ? 'platform.xiaohongshu'
      : 'platform.douyin'
  // 共享快照只标「多路都用得到」的提示词；各写作角度随 persistAiVersion 的【本版角度】逐版标注，
  // 避免给每路版本行标上没用过的角度（假归因）
  const promptIds: PromptId[] =
    contentType === 'shooting_script'
      ? ['shooting.security', 'shooting.contract', platformPromptId]
      : scene
        ? [sceneSecurityPromptId(scene), platformPromptId]
        : ['content.security', platformPromptId]
  const versionTag = buildPromptVersionTag(promptIds, options.promptOverrides ?? null)
  const head: string[] = [
    versionTag,
    `【任务】${taskLabel}（平台=${platform}）`,
    `【选题】${topic || '（由模型自选）'}`
  ]
  if (contentType === 'shooting_script') {
    // 业务线是 shooting_script 专有概念：post 路径从不消费它，快照里也就不能出现「业务线：通用…」，
    // 否则复盘会把一个根本没参与生成的参数当成真实参数。
    head.push(
      businessLineText(normalizeBusinessLine(options.businessLine), pack.projectIndustry),
      '',
      shootingScriptContractText()
    )
  }
  const parts: string[] = [...head]
  if (scene) {
    // 场景快照：不落商家资料块，只落用户素材（唯一事实来源；快照同样脱敏）
    parts.push(
      '',
      '【用户素材（唯一事实来源）】',
      redactContactInfo(
        options.materials?.trim() ||
          '（本次未提供素材：只写选题本身能支撑的内容，不编造任何数字、时间、地点、案例或资质）'
      )
    )
  } else {
    parts.push('', redactContactInfo(renderContextPackText(pack)))
  }
  parts.push('', renderPackRuleSection(platform, pack.platformRule))
  return parts.join('\n')
}

/** shooting_script AI 版本行 → best-effort 挂重渲染文本（解析失败给 null，不拖垮版本列表） */
function attachRenderedContent(row: ContentVersionRow, contentType: string): ContentVersionView {
  if (contentType !== 'shooting_script' || row.source !== 'ai') return row
  try {
    return { ...row, rendered_content: renderScriptText(parseShootingScript(row.content)) }
  } catch {
    return { ...row, rendered_content: null }
  }
}

/** 生成文本整理：剥围栏 + 压多余空行（与 05b normalizeRecognizedText 同思路，成稿导向） */
export function normalizeRecognizedBody(raw: string): string {
  return String(raw ?? '')
    .replace(/^```[a-z]*\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ── 校验辅助 ─────────────────────────────────────────────────────────────────

function requireId(value: unknown, method: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${method} 需要 projectId`, { field: 'projectId' })
  }
  return value.trim()
}

function requireText(value: unknown, method: string, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${method} 需要 ${field}`, { field })
  }
  return value.trim()
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requirePlatform(value: unknown): Platform {
  const p = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!(CONTENT_PLATFORMS as readonly string[]).includes(p)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `发布平台只支持 ${CONTENT_PLATFORMS.join(' / ')}（实际 ${p || '（空）'}）`, {
      field: 'platform',
      allowed: [...CONTENT_PLATFORMS]
    })
  }
  return p as Platform
}

function optionalPlatform(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return null
  return requirePlatform(raw)
}

/**
 * 修订序号（M1 服务端记账的唯一判定）。
 *
 * 输入是**库里已记的次数**与本次是否带驳回意见：
 *   - 没带意见（普通生成/重试生成）→ 0（不算修订）
 *   - 带了意见 → stored + 1，超过上限显式报错
 * 为什么不再接受客户端传序号：客户端传 1 就能无限重写，费用不受控；
 * 而按「ai 版本行数 + 1」推导又会在首轮三路生成后直接顶满（一次生成落 3 条 ai 版本）。
 */
export function resolveRevision(storedRevision: number, feedback: string | null): number {
  if (!feedback) return 0
  const stored = Number.isFinite(Number(storedRevision)) && Number(storedRevision) > 0 ? Math.floor(Number(storedRevision)) : 0
  const next = stored + 1
  if (next > CONTENT_MAX_REVISIONS) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `已到修订上限（最多 ${CONTENT_MAX_REVISIONS} 次），请直接编辑正文或新建内容`,
      { field: 'revision', max: CONTENT_MAX_REVISIONS, actual: next }
    )
  }
  return next
}

function requireStatus(value: string): string {  const s = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!(CONTENT_STATUSES as readonly string[]).includes(s)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法内容状态: ${value}`, {
      field: 'status',
      allowed: [...CONTENT_STATUSES]
    })
  }
  return s
}

function normalizeVersionSource(value: unknown): ContentVersionSource {  const s = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!s) return 'user' // 老板手存版本是主路径
  if (!(CONTENT_VERSION_SOURCES as readonly string[]).includes(s)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `版本来源只支持 ai/user（实际 ${s}）`, {
      field: 'source',
      allowed: [...CONTENT_VERSION_SOURCES]
    })
  }
  return s as ContentVersionSource
}

function normalizeTitle(value: unknown): string | null {
  const raw = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  const t = raw.replace(/\s+/g, ' ').trim()
  if (!t) return null
  return t.length > CONTENT_TITLE_MAX_LENGTH ? t.slice(0, CONTENT_TITLE_MAX_LENGTH) : t
}

function normalizeTopic(value: unknown): string | null {
  return normalizeOptionalText(value, CONTENT_TOPIC_MAX_LENGTH, 'topic')
}

function normalizeBody(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const t = truncateContent(String(value).replace(/\r\n?/g, '\n'))
  return t || null
}

function normalizeEffectNote(value: unknown): string | null {
  return normalizeOptionalText(value, CONTENT_EFFECT_NOTE_MAX_LENGTH, 'effect_note')
}

/**
 * 场景归一：null/undefined/'' → 营销（默认，保持旧行为）；非法值显式报错（不静默归一）。
 * 为什么允许空：老客户端/旧调用点不知道 scene 字段，不能因为缺参就把生成拒掉。
 */
function normalizeSceneInput(value: unknown): ContentScene {
  if (value === undefined || value === null || value === '') return DEFAULT_CONTENT_SCENE
  const scene = normalizeContentScene(value)
  if (!scene) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的口吻/场景: ${String(value)}`, {
      field: 'scene',
      allowed: [...CONTENT_SCENES]
    })
  }
  return scene
}

/** 素材/要点：只服务非营销场景；超长显式报错（截断会悄悄丢用户提供的事实） */
function normalizeMaterials(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const raw = String(value).replace(/\r\n?/g, '\n').trim()
  if (!raw) return null
  if (raw.length > CONTENT_MATERIALS_MAX_LENGTH) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `素材/要点过长（${raw.length} > ${CONTENT_MATERIALS_MAX_LENGTH}）`,
      { field: 'materials', max: CONTENT_MATERIALS_MAX_LENGTH }
    )
  }
  return raw
}

/**
 * 场景 × 产物类型的兼容检查：分镜脚本是「商家口吻 + JSON 契约」的专用产物，
 * 场景化只对图文文案开放（否则非营销场景会被强行套回营销护栏，口吻与产物自相矛盾）。
 */
function assertSceneSupportsContentType(scene: ContentScene, contentType: string): void {
  if (contentType === 'shooting_script' && scene !== 'marketing') {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      '分镜脚本暂只支持营销口吻；个人分享/活动公告/知识科普请用图文文案',
      { field: 'scene', reason: 'scene-not-supported', scene }
    )
  }
}

function normalizePublishedAt(value: unknown): number | null {
  if (value === undefined || value === null) return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'published_at 必须是正数时间戳（epoch ms）或 null', {
      field: 'published_at'
    })
  }
  return Math.floor(n)
}

function normalizeOptionalText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null
  const raw = String(value).replace(/\r\n?/g, '\n').trim()
  if (!raw) return null
  if (raw.length > max * 3) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 过长（${raw.length} > ${max * 3}）`, {
      field,
      max: max * 3
    })
  }
  return raw.length > max ? raw.slice(0, max) : raw
}

function requireBody(value: unknown, method: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${method} 需要非空正文`, { field: 'content' })
  }
  return value
}

/** 热点溯源预检：给了就必须是真实存在的 hot_topics 行（FK 错误翻成人话） */
async function assertSourceTopic(database: MarketingDatabase, value: unknown): Promise<string | null> {
  const id = optionalText(value)
  if (!id) return null
  const row = await database.request<{ id: string } | null>('hot_topics.get', { keys: { id } })
  if (!row) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `溯源热点不存在: ${id}`, {
      field: 'sourceTopicId',
      reason: 'source-topic-not-found'
    })
  }
  return id
}

function truncateContent(content: string): string {
  const t = content.trim()
  if (t.length <= CONTENT_BODY_MAX_LENGTH) return t
  return t.slice(0, CONTENT_BODY_MAX_LENGTH) + CONTENT_TRUNCATE_MARKER
}

function truncatePrompt(prompt: string): string {
  return prompt.length <= CONTENT_PROMPT_MAX_LENGTH ? prompt : prompt.slice(0, CONTENT_PROMPT_MAX_LENGTH) + CONTENT_TRUNCATE_MARKER
}

function has<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function clamp(value: unknown, def: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return def
  return Math.min(Math.max(Math.floor(n), min), max)
}

async function assertProjectExists(database: MarketingDatabase, projectId: string): Promise<void> {
  const row = await database.request<{ id: string } | null>('projects.get', { keys: { id: projectId } })
  if (!row) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `Project 不存在: ${projectId}`, { projectId })
  }
}
