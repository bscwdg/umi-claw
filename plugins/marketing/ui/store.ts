// src/stores/marketing.ts —— 商家（Project）状态（PLAN-2.0.md Commit 03）
//
// 契约（主会话 UI 直接按此写，勿改签名）：
//   projects: Ref<Project[]>            currentProjectId: Ref<string | null>
//   currentProject: ComputedRef<Project | null>
//   loading: Ref<boolean>               error: Ref<string | null>
//   load() / create() / rename() / remove() / select()
//
// 错误处理约定（§五）：
//   - 一律解包 `{ ok:false, error:{ code, message } }`，**按 code 分支**，
//     禁止 `error.message.includes()` 判断（服务端文案会变，code 不会）
//   - `error` 存「人话」：服务端 message 优先，其次 code → 文案表兜底
//   - `load()` **不抛出**（拉取失败只置 error，UI 无需 try/catch 以免 unhandled rejection）
//     其余动作失败时置 error **并抛出**：调用方需要知道是否真的成功（例如关弹窗）

import { defineStore } from 'pinia'
import { marketingApi } from '../../shared/hostBridge'
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { createChunkGate } from './chunkDedupe'

/**
 * M2a：增量去重门（一次 store 一个）。
 * 为什么在 store 级而不是页面级：三条流（顾问/扫描/内容三路）共用 07 的全局事件名，
 * 只有在这里才能按 streamId 统一维护水位，页面重挂载也不会把水位丢掉。
 */
const chunkGate = createChunkGate()

export interface Project {
  id: string
  name: string
  industry: string | null
  description: string | null
  status: string
  created_at: number
  updated_at: number
}

export interface CreateProjectPayload {
  name: string
  industry?: string
  description?: string
}

export type UpdateProjectPayload = Partial<{
  name: string
  industry: string | null
  description: string | null
}>

// ── Commit 04：Business（商家大脑，与 Project 1:1）+ Watchlist（关注词，手工增删） ──

/** `businesses` 表一行（1:1；`get` 无行时 `business` 为 null，不是错误） */
export interface Business {
  id: string
  project_id: string
  name: string | null
  brand: string | null
  city: string | null
  address: string | null
  phone: string | null
  positioning: string | null
  target_customer: string | null
  tone: string | null
  created_at: number
  updated_at: number
}

/** `project_watchlist` 表一行 */
export interface WatchItem {
  project_id: string
  keyword: string
  type: string | null
  enabled: number
  created_at: number
}

/**
 * 资料完整度（**Business 维度**，§七 Commit 04）计分字段：六个等权。
 * 与 `plugins/marketing/domain/businessManager.ts` 的 `BUSINESS_COMPLETENESS_FIELDS` 必须一致
 * （跨 tsconfig 无法共享常量，由 test/business.accept.mjs 做静态一致性核对）。
 */
export const BUSINESS_COMPLETENESS_FIELDS: string[] = [
  'name',
  'brand',
  'city',
  'positioning',
  'target_customer',
  'tone'
]

/** 完整度字段 → 人话（卡片展示「还缺：品牌、定位」用；字段名本身是稳定标识） */
export const BUSINESS_FIELD_LABELS: Record<string, string> = {
  name: '商家名称',
  brand: '品牌名',
  city: '城市',
  address: '地址',
  phone: '电话',
  positioning: '定位',
  target_customer: '目标客户',
  tone: '语气风格'
}

/** 关注词上限（与 WatchlistManager 的 WATCHLIST_MAX 一致） */
export const WATCHLIST_MAX = 10

/** 行业预设类型（UI 的预设词挂靠用） */
export const WATCHLIST_PRESET_TYPES: string[] = ['industry', 'product', 'audience', 'region']

/** 可写入 business 的字段（与后端白名单一致；其余字段在 saveBusiness 里被剔除再发 IPC） */
const BUSINESS_WRITABLE_FIELDS: string[] = [
  'name',
  'brand',
  'city',
  'address',
  'phone',
  'positioning',
  'target_customer',
  'tone'
]

/** IPC 统一信封（与 preload / plugins/marketing/main/ipc/marketing.ts 的 IpcResult 对应） */
type IpcEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string; details?: unknown } }

/** 带 code 的前端错误：UI 可 `catch (e) { if ((e as MarketingIpcError).code === 'NOT_FOUND') ... }` */
export class MarketingIpcError extends Error {
  readonly code: string
  readonly details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'MarketingIpcError'
    this.code = code
    this.details = details
  }
}

/** code → 人话（只此一处；未知 code 退化到服务端 message） */
export const ERROR_TEXT: Record<string, string> = {
  VALIDATION_ERROR: '填写内容不合法，请检查后重试',
  NOT_FOUND: '该商家不存在，可能已被删除',
  CONFLICT: '与已有数据冲突，请检查后重试',
  DB_ERROR: '数据保存失败，请稍后重试',
  SETUP_REQUIRED: '请先完成环境初始化（运行时未就绪）',
  OPENCLAW_NOT_READY: 'OpenClaw 尚未启动，请稍后重试',
  OPENCLAW_TIMEOUT: '请求超时，请重试',
  OPENCLAW_AUTH_ERROR: 'OpenClaw 鉴权失败，请检查配置',
  FILE_NOT_FOUND: '原始文件不存在',
  FILE_PARSE_ERROR: '文件解析失败',
  HOT_SOURCE_ERROR: '热点数据源暂时不可用，请稍后重试'
}

function messageOf(e: unknown, fallback: string): string {
  if (e instanceof MarketingIpcError) return e.message || fallback
  if (e instanceof Error) return e.message || fallback
  return fallback
}

function envelopeToError(res: IpcEnvelope<unknown> | null | undefined, fallback: string): MarketingIpcError {
  const error = res && res.ok === false ? res.error : undefined
  const code = typeof error?.code === 'string' && error.code ? error.code : 'DB_ERROR'
  const serverMessage = typeof error?.message === 'string' ? error.message.trim() : ''
  return new MarketingIpcError(code, serverMessage || ERROR_TEXT[code] || fallback, error?.details)
}

function toProject(row: any): Project {
  return {
    id: String(row?.id ?? ''),
    name: String(row?.name ?? ''),
    industry: row?.industry ?? null,
    description: row?.description ?? null,
    status: String(row?.status ?? 'active'),
    created_at: Number(row?.created_at ?? 0),
    updated_at: Number(row?.updated_at ?? 0)
  }
}

function toBusiness(row: any): Business {
  return {
    id: String(row?.id ?? ''),
    project_id: String(row?.project_id ?? ''),
    name: row?.name ?? null,
    brand: row?.brand ?? null,
    city: row?.city ?? null,
    address: row?.address ?? null,
    phone: row?.phone ?? null,
    positioning: row?.positioning ?? null,
    target_customer: row?.target_customer ?? null,
    tone: row?.tone ?? null,
    created_at: Number(row?.created_at ?? 0),
    updated_at: Number(row?.updated_at ?? 0)
  }
}

function toWatchItem(row: any): WatchItem {
  return {
    project_id: String(row?.project_id ?? ''),
    keyword: String(row?.keyword ?? ''),
    type: row?.type ?? null,
    enabled: Number(row?.enabled ?? 0),
    created_at: Number(row?.created_at ?? 0)
  }
}

/** 只发白名单字段（后端对未知字段是硬拒绝的；这里兜住 UI 直接传 `{...business}` 的常见写法） */
function pickBusinessPayload(data: Partial<Business> | null | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  if (!data) return out
  for (const field of BUSINESS_WRITABLE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue
    const value = (data as unknown as Record<string, unknown>)[field]
    if (value === undefined || value === null) {
      out[field] = null
      continue
    }
    if (typeof value !== 'string') continue
    out[field] = value
  }
  return out
}

/** 关注词排序：created_at 升序，同刻按 keyword（与后端 listWatchlist 一致，避免渲染抖动） */
function sortWatchlist(list: WatchItem[]): WatchItem[] {
  return [...list].sort(
    (a, b) => a.created_at - b.created_at || a.keyword.localeCompare(b.keyword)
  )
}

/** 新建的排前面（同级按 id 收敛，避免渲染顺序抖动） */
function sortProjects(list: Project[]): Project[] {
  return [...list].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
}

// ── Commit 05a：Knowledge（知识库）────────────────────────────────────────────

/**
 * `knowledge_items` 表一行。
 * `type`：text / markdown / url / faq / docx / xlsx / pdf（§四 type 已放开，read 侧按字符串收）。
 * `source_path`：文件类为相对 dataDir 的路径（`projects/<id>/<文件名>`）、url 类为原始 URL、
 * 手输 text/faq 为 `null`；`content` 为**导入时解析一次**落库的文本（运行时不再解析）。
 */
export interface KnowledgeItem {
  id: string
  project_id: string
  title: string
  type: string
  source_path: string | null
  source_name: string | null
  content: string | null
  status: string
  created_at: number
  updated_at: number
}

/** 检索命中（只带 UI 要展示的三列） */
export interface KnowledgeHit {
  id: string
  title: string
  snippet: string
}

/** 导入入参（与主进程 `ImportKnowledgeInput` 一致；UI 只发这些字段） */
export interface ImportKnowledgePayload {
  type: string
  title?: string
  text?: string
  url?: string
  filePath?: string
}

/** `status='ready'` 才计入「已建知识库」，也才是 AI 能吃的资料（与后端检索口径一致） */
export const KNOWLEDGE_READY_STATUS = 'ready'

// ── 扫描件/图片 AI 识别（Commit 05b）：类型 ─────────────────────────────────

/** 识别入参（与主进程 ScanRecognizeInput 一致）：只认扫描 PDF 与资料图 */
export interface RecognizeScanPayload {
  filePath: string
  type?: 'pdf' | 'image'
}

/** 确认入库入参（人工确认后才提交；与主进程 CommitRecognizedInput 一致） */
export interface CommitRecognizedPayload {
  filePath: string
  /** 05b 只允许识别类条目：pdf（扫描件）/ image（资料图） */
  type: 'pdf' | 'image'
  title?: string | null
  /** 用户在确认弹窗里校对后的文本（以它为准，不是模型原文） */
  content: string
}

export interface ScanImageInfo {
  page: number
  width: number
  height: number
  bytes: number
  downscaled: boolean
}

export interface ScanTaskInfo {
  taskId: string
  kind: 'pdf' | 'image'
  filePath: string
  suggestedTitle: string
  images: ScanImageInfo[]
}

/**
 * 「疑似价格」本地判据（与 `scanRecognizer.PRICE_SUSPECT_PATTERN` 同源；
 * 跨 tsconfig 无法共享常量 → 两份正则由 test/scan.accept.mjs 做静态一致性核对防漂移）。
 */
export const PRICE_SUSPECT_REGEX = /[¥￥$]\s*\d|\d+(?:[.,]\d+)?\s*(?:元|人民币|块(?:钱)?)/

/**
 * 过程性进度标记（与主进程 `scanRecognizer.SCAN_PROGRESS_MARKER_PATTERN` 同字面量，
 * 静态同源校验由 test/scan.accept.mjs 负责）：中止态没有 done 的权威汇总替换，
 * 确认弹窗打开前用 `scanCleanText` 剥掉这些行，避免「正在识别…」混进文档正文。
 */
export const SCAN_PROGRESS_MARKER_REGEX =
  /^\s*(?:【正在识别(?:第 \d+ 页 \/ 共 \d+ 页|：[^\n】]*)】|（第 \d+ 页识别失败，重试 1 次…）)\s*$/gm

// ── Content Center（Commit 09）：类型 ──────────────────────────────────────────────

/** 内容状态机（与主进程 CONTENT_STATUSES 同源；人工推进，无自动跳转） */
export const CONTENT_STATUSES = ['draft', 'review', 'approved', 'published', 'archived'] as const

/** 状态 → 人话（徽章文案） */
export const CONTENT_STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  review: '待审核',
  approved: '已通过',
  published: '已发布',
  archived: '已归档'
}

/** `contents` 表一行 */
export interface ContentItem {
  id: string
  project_id: string
  /** post=图文文案 / shooting_script=分镜脚本（默认 post；创建后不可改） */
  content_type: string
  title: string | null
  platform: string | null
  topic: string | null
  source_topic_id: string | null
  content: string | null
  status: string
  published_at: number | null
  effect_note: string | null
  /** 口吻/场景：marketing（默认）/ share / announcement / knowledge；缺省按 marketing 兜底 */
  scene: string
  /** 非营销场景的「素材/要点」（唯一事实来源）；营销场景恒 null */
  materials: string | null
  /** M1：累计驳回重写次数（主进程记账；UI 只读） */
  revision_count: number | null
  created_at: number
  updated_at: number
}

/** `content_versions` 表一行 */
export interface ContentVersion {
  id: string
  content_id: string
  version: number
  content: string
  source: string | null
  prompt: string | null
  created_at: number
  /** shooting_script AI 版本行的重渲染文本（主进程 best-effort 派生；其它情况缺省） */
  rendered_content?: string | null
}

export interface ContentListQuery {
  status?: string | null
  platform?: string | null
  limit?: number
}

export interface CreateContentPayload {
  title?: string | null
  platform?: string | null
  topic?: string | null
  content?: string | null
  /** 口吻/场景（缺省=营销推广）；非营销场景不注入商家资料 */
  scene?: string | null
  /** 非营销场景的「素材/要点」（唯一事实来源）；营销场景忽略 */
  materials?: string | null
  /** 热点雷达 payload 溯源（hot_topics.id；11 上线前只有测试路径会带） */
  sourceTopicId?: string | null
}

export interface UpdateContentPayload {
  title?: string | null
  platform?: string | null
  topic?: string | null
  content?: string | null
  status?: string
  published_at?: number | null
  effect_note?: string | null
  /** 口吻/场景（首次生成前可调整） */
  scene?: string
  /** 非营销场景的素材/要点 */
  materials?: string | null
}

/** M3a：配图入参（与主进程 ImageGeneratePayload 对齐） */
export interface ImageGeneratePayload {
  runId: string
  prompts: string[]
  count: number
  size?: '2K' | '3K'
  /** raw=用户描述（主进程追加画面句）；final=确认页里最终提示词（原样发送） */
  promptMode?: 'raw' | 'final'
  /** 逐页参考图（data URL，与 prompts 对齐；有值时走 Seedream 图生图） */
  references?: string[][]
  /** 归属内容：生成成功后主进程会把资产索引到这条内容下 */
  contentId?: string | null
}

/**
 * 把生图入参深拷成 **structured clone 安全**的 plain 数据。
 *
 * 为什么需要：Electron IPC 用 structured clone 序列化参数，而 Vue 的 reactive Proxy
 * **不能被序列化**（V8 直接抛 DataCloneError）。配图确认页的 `references` 来自
 * `imagePlanPages`（reactive）里的嵌套数组，直接 invoke 会在渲染端抛
 * 「could not be cloned」——页面只显示兜底的「生成配图失败」，主进程一条日志都没有
 * （2026-12-13 实测根因）。这里逐字段转成 string/number/普通数组，不丢任何数据
 * （data URL 本身是字符串，不做 JSON 深拷贝，避免把几十 MB 的 base64 再复制一份）。
 */
export function toIpcPlainImagePayload(payload: ImageGeneratePayload): ImageGeneratePayload {
  const prompts = Array.isArray(payload?.prompts) ? payload.prompts.map((item) => String(item ?? '')) : []
  const references = Array.isArray(payload?.references)
    ? payload.references.map((page) => (Array.isArray(page) ? page.map((ref) => String(ref ?? '')) : []))
    : undefined
  return {
    runId: String(payload?.runId ?? ''),
    prompts,
    count: Number(payload?.count),
    ...(payload?.size === '2K' || payload?.size === '3K' ? { size: payload.size } : {}),
    ...(payload?.promptMode === 'raw' || payload?.promptMode === 'final' ? { promptMode: payload.promptMode } : {}),
    ...(references !== undefined ? { references } : {}),
    ...(typeof payload?.contentId === 'string' && payload.contentId ? { contentId: payload.contentId } : {})
  }
}

/** M3c-1：一条内容的历史配图记录（与主进程 ContentImageRecord 对齐） */
export interface ContentImageItem {
  id: string
  runId: string
  assetRel: string
  localPath: string | null
  url: string
  prompt: string
  createdAt: number
}

/** M3a：配图结果视图（L1 真出图 / L3 提示词卡） */
export interface ImageGenResultView {
  level: 'L1' | 'L3'
  reason: string | null
  /** 实际发给 skill 的完整提示词（多张时用空行连接；旧字段缺失时 UI 回落草稿） */
  composedPrompt?: string
  /** 逐张实际发送的提示词（确认页展示/结果区核对用） */
  composedPrompts?: string[]
  images: Array<{
    url: string
    localPath: string | null
    assetRel: string | null
    downloadOk: boolean
    /** 这张图对应 composedPrompts 的下标（旧后端缺失时按成功图顺序兜底） */
    promptIndex?: number
  }>
  cards: Array<{ prompt: string; aspect: string; note: string }>
  progress: string[]
  durationMs: number
  /** 逐张生成里失败的张数（部分成功时 >0） */
  failedCount?: number
  /** 失败张下标（对应 composedPrompts） */
  failedIndexes?: number[]
}

/** P1：从参考图学到的风格（与 domain LearnedImageStyle 对齐） */
export interface LearnedImageStyleView {
  id: string
  name: string
  tagline: string
  prompt: string
  bestFor: string[]
  source: 'reference'
  palette: string
  fonts: string
  composition: string
  decoration: string
  mood: string
  createdAt: number
}

/** P1：AI 方案建议（未组装提示词；UI 用 imagePlan.composePagePrompt 组装） */
export interface ImagePlanSuggestionView {
  styleId: string
  reason: string
  pages: Array<{ role: string; title: string; points: string[]; visual: string }>
}

/** 生成记录（主进程 ContentRunView 的渲染端子集；F1） */
export interface ContentRunRowView {
  run_id: string
  kind: string
  status: string
  created_at: number
  error_code: string | null
  cursor: Record<string, unknown>
}

/** 生成入参（与主进程 GenerateContentSpec 一致；platform 必填） */
export interface ContentGenerateSpec {
  contentId?: string | null
  /** 仅「重试」用：cursor 里的草稿可能已被失败清理，允许回落新建 */
  allowMissingDraft?: boolean
  contentType?: string
  businessLine?: string | null
  platform: string
  topic?: string | null
  title?: string | null
  customer?: string | null
  /** 口吻/场景：不传=沿用草稿行上的场景（没有则 marketing）；非营销场景不注入商家资料 */
  scene?: string | null
  /** 非营销场景的「素材/要点」（唯一事实来源）；不传=沿用草稿行上的素材 */
  materials?: string | null
  sourceTopicId?: string | null
  query?: string | null
  /** M1：上一版正文（定点修改依据）；序号由主进程记账，客户端不传 */
  previousDraft?: string | null
  /** M1：驳回意见 */
  feedback?: string | null
}

/** 生成面板里一个版本位的流式状态 */
export interface ContentAngleSlot {
  streamId: string
  angleKey: string
  label: string
  text: string
  /** shooting_script：版本 JSON 的可读渲染文本（「采用」写回它；其它类型缺省） */
  deliverable: string | null
  streaming: boolean
  done: boolean
  aborted: boolean
  errorCode: string | null
  errorMessage: string | null
}

export interface ContentGenState {
  genTaskId: string
  contentId: string
  projectId: string
  contentType: string
  businessLine: string | null
  platform: string
  topic: string | null
  /** 本次口吻/场景：marketing=商家口吻；其它=中性场景（生成面板据此换「场景模式」摘要） */
  scene: string
  pack: AdvisorPackSummary | null
  angles: ContentAngleSlot[]
}

export interface ContentGenerateResult {
  genTaskId: string
  contentId: string
  angles: Array<{ streamId: string; key: string; label: string }>
  pack: AdvisorPackSummary | null
  /** 本次生成生效的场景（主进程回传；面板按它决定显示商家资料摘要还是场景模式说明） */
  scene: string
}

function toContentItem(row: any): ContentItem {
  return {
    id: String(row?.id ?? ''),
    project_id: String(row?.project_id ?? ''),
    content_type: String(row?.content_type ?? 'post'),
    title: row?.title ?? null,
    platform: row?.platform ?? null,
    topic: row?.topic ?? null,
    source_topic_id: row?.source_topic_id ?? null,
    content: row?.content ?? null,
    status: String(row?.status ?? 'draft'),
    published_at: row?.published_at === null || row?.published_at === undefined ? null : Number(row.published_at),
    effect_note: row?.effect_note ?? null,
    // 场景缺省按营销兜底：旧库行/旧主进程没有这两列时，UI 不能把「营销」显示成空或未知场景
    scene: typeof row?.scene === 'string' && row.scene ? row.scene : 'marketing',
    materials: row?.materials ?? null,
    // M1：修订次数由主进程记账；不映射这条，UI 侧永远 undefined（预判恒 1、toast 永远「第 1 次」）
    revision_count:
      row?.revision_count === null || row?.revision_count === undefined ? null : Number(row.revision_count),
    created_at: Number(row?.created_at ?? 0),
    updated_at: Number(row?.updated_at ?? 0)
  }
}

function toContentVersion(row: any): ContentVersion {
  return {
    id: String(row?.id ?? ''),
    content_id: String(row?.content_id ?? ''),
    version: Number(row?.version ?? 0),
    content: String(row?.content ?? ''),
    source: row?.source ?? null,
    prompt: row?.prompt ?? null,
    rendered_content:
      row?.rendered_content === null || row?.rendered_content === undefined ? null : String(row.rendered_content),
    created_at: Number(row?.created_at ?? 0)
  }
}

/** 新草稿排前面（同级按 id 收敛；与后端 listContents 展示序一致） */
function sortContents(list: ContentItem[]): ContentItem[] {
  return [...list].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
}

// ── Hot Radar（Commit 11）：类型 ───────────────────────────────────────────────

/** project_hot_topics 评分缓存（Commit 12 才会有真值；11 恒为 null） */
export interface HotTopicScore {
  match_score: number | null
  platform_fit: number | null
  reason: string | null
  content_angle: string | null
  lifecycle_advice: string | null
  scored_at: number | null
}

/** 跨源聚合成员（主进程 listRadar 附带；单源也保留 1 条） */
export interface HotTopicSource {
  id: string
  platform: string
  source: string
  title: string
  heat: number | null
  rank: number | null
  url: string | null
}

/** `hot_topics` 一行（snake_case 与主进程/DB 一致；跨 tsconfig 不共享，静态契约由 hot.accept.mjs 核对） */
export interface HotTopic {
  id: string
  source_platform: string
  source: string
  origin: string
  title: string
  url: string | null
  fingerprint: string
  heat: number | null
  rank: number | null
  lifecycle: string | null
  first_seen_at: number
  last_seen_at: number
  /** 12 的商家相关度评分；11 LEFT 关联不到时为 null */
  score: HotTopicScore | null
  /** 跨源同事件聚合的成员（后端 listRadar 附带；老缓存/手工构造可能没有） */
  sources?: HotTopicSource[]
}

/** 单个数据源一轮采集的结果 */
export interface HotSourceStatus {
  source: string
  sourcePlatform: string
  origin: 'board' | 'calendar'
  ok: boolean
  count: number
  error?: string
}

/** 一轮采集的完整状态（持久化在 app_meta.hot_source_status） */
export interface HotCollectStatus {
  fetchedAt: number
  durationMs: number
  sources: HotSourceStatus[]
  inserted: number
  updated: number
  samples: number
  expiredDeleted: number
  topicsTotal: number
}

/** marketing:hot:list 返回的雷达视图 */
export interface HotRadarView {
  /** 本次调用是否新跑了一轮（时间差未到跳过/打开页时为 null） */
  collected: HotCollectStatus | null
  lastStatus: HotCollectStatus | null
  lastError: string | null
  board: HotTopic[]
  calendar: HotTopic[]
}

/** marketing:hot:score 单批结果（Commit 12） */
export interface HotScoreBatchResult {
  scored: number
  failed: number
  total: number
  remaining: number
  forced: boolean
  suggestion: HotTodaySuggestion | null
}

/** 雷达顶部「今日建议」（v1.12：1 条主推 + 理由 + 时机） */
export interface HotTodaySuggestion {
  topicId: string
  title: string
  sourcePlatform: string
  url: string | null
  lifecycle: string | null
  matchScore: number
  platformFit: number
  reason: string
  timing: string
}

/** 采集排班设置（v1.34：间隔 1–6 小时 + 可选休眠窗 HH:mm；null = 不休眠） */
export interface HotScheduleSettings {
  intervalHours: number
  sleepStart: string | null
  sleepEnd: string | null
}

function toHotRadar(data: any): HotRadarView {
  return {
    collected: data?.collected ?? null,
    lastStatus: data?.lastStatus ?? null,
    lastError: typeof data?.lastError === 'string' ? data.lastError : null,
    board: Array.isArray(data?.board) ? data.board : [],
    calendar: Array.isArray(data?.calendar) ? data.calendar : []
  }
}

function toSuggestion(data: any): HotTodaySuggestion | null {
  if (!data || typeof data !== 'object' || typeof data.topicId !== 'string') return null
  return {
    topicId: data.topicId,
    title: String(data.title ?? ''),
    sourcePlatform: String(data.sourcePlatform ?? ''),
    url: typeof data.url === 'string' ? data.url : null,
    lifecycle: typeof data.lifecycle === 'string' ? data.lifecycle : null,
    matchScore: Number(data.matchScore) || 0,
    platformFit: Number(data.platformFit) || 0,
    reason: String(data.reason ?? ''),
    timing: String(data.timing ?? '')
  }
}

// ── AI Advisor（Commit 08）：类型 ───────────────────────────────────────────────

/** 面板要展示的「AI 看见了什么」摘要（主进程 `marketing:advisor:ask` 返回） */
export interface AdvisorPackSummary {
  knowledgeIncluded: number
  knowledgeTotal: number
  knowledgeDropped: number
  mode: 'full' | 'truncated'
  retrievalMode: string
  usedTokens: number
  budgetTokens: number
  contextWindowTokens: number
  /** 知识预算上限（内容生成传 8k 时非 null；顾问为 null） */
  knowledgeCap?: number | null
  businessCompleteness: { percent: number; missing: string[] }
  watchlistCount: number
}

export interface AdvisorMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 流式中（面板据此显示光标与「停止生成」） */
  streaming: boolean
  /** 被用户中止（上游真断连） */
  aborted: boolean
  /** 失败时的错误码（§五；面板按 code 分支，不解析 message） */
  errorCode: string | null
  /**
   * 生成阶段文案（「正在整理商家资料…」→「AI 正在思考…」）；
   * 首个非空增量到达后置 null——面板据此把「只有光标」换成有内容的状态行。
   */
  status: string | null
}

export interface WatchCandidate {
  keyword: string
  type: string | null
  reason: string | null
  /** 已在关注词列表里（面板置灰不可勾选） */
  existing: boolean
}

/** 发布平台选项（§四 contents.platform；Advisor 里可选） */
export const ADVISOR_PLATFORMS: Array<{ key: string; label: string }> = [
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'douyin', label: '抖音' }
]

function toKnowledgeItem(row: any): KnowledgeItem {
  return {
    id: String(row?.id ?? ''),
    project_id: String(row?.project_id ?? ''),
    title: String(row?.title ?? ''),
    type: String(row?.type ?? ''),
    source_path: row?.source_path ?? null,
    source_name: row?.source_name ?? null,
    content: row?.content ?? null,
    status: String(row?.status ?? KNOWLEDGE_READY_STATUS),
    created_at: Number(row?.created_at ?? 0),
    updated_at: Number(row?.updated_at ?? 0)
  }
}

/** 新导入的排前面（同级按 id 收敛，避免渲染顺序抖动；与后端 listKnowledge 同序） */
function sortKnowledge(list: KnowledgeItem[]): KnowledgeItem[] {
  return [...list].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
}

/** 资料分析结果（phase 1，主进程 KV 持久化） */
export interface KnowledgeAnalysisView {
  knowledgeId: string
  projectId: string
  contentHash: string
  status: 'analyzing' | 'done' | 'failed'
  docType: 'price' | 'package' | 'faq' | 'brand' | 'case' | 'character' | 'other'
  summary: string
  keywords: string[]
  businessSuggestions: Array<{ field: string; value: string; evidence: string }>
  conflicts: string[]
  qualityFlags: string[]
  truncated: boolean
  model: string | null
  analyzedAt: number | null
  errorCode: string | null
}

export interface KnowledgeAnalysisBatchView {
  analyzed: number
  reused: number
  failed: number
  /** 本次上限 50，剩余待分析篇数 */
  remaining: number
  records: KnowledgeAnalysisView[]
}

export const useMarketingStore = defineStore('marketing', () => {
  const projects = ref<Project[]>([]) as Ref<Project[]>
  const currentProjectId = ref<string | null>(null)
  const loading = ref<boolean>(false)
  const error = ref<string | null>(null)

  const currentProject: ComputedRef<Project | null> = computed(
    () => projects.value.find((p) => p.id === currentProjectId.value) ?? null
  )

  function upsertLocal(project: Project): void {
    const rest = projects.value.filter((p) => p.id !== project.id)
    projects.value = sortProjects([...rest, project])
  }

  /**
   * 并发拉取 list + getCurrentProject。
   * 两个请求各自独立解包：其中一个失败时，另一个已经拿到的数据照常生效（部分降级好过整页空白）。
   * 刻意**不抛出**：调用方通常在 onMounted 里直接 `store.load()`。
   */
  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    const api = marketingApi()
    try {
      const [listRes, currentRes] = (await Promise.all([
        api.project.list(),
        api.context.getCurrentProject()
      ])) as [IpcEnvelope<any[]>, IpcEnvelope<any>]

      let firstError: MarketingIpcError | null = null

      if (listRes?.ok) {
        const rows = Array.isArray(listRes.data) ? listRes.data : []
        projects.value = sortProjects(rows.map(toProject))
      } else {
        firstError = envelopeToError(listRes, '加载商家列表失败')
      }

      if (currentRes?.ok) {
        currentProjectId.value = currentRes.data ? toProject(currentRes.data).id : null
      } else {
        // 当前 Project 拉取失败不影响列表——UI 显示列表、current 视为未选
        firstError = firstError ?? envelopeToError(currentRes, '读取当前商家失败')
      }

      if (firstError) error.value = firstError.message
    } catch (e) {
      // IPC 通道本身异常（主进程未注册 / 序列化失败）
      error.value = messageOf(e, '加载商家列表失败')
    } finally {
      loading.value = false
    }
  }

  /** 新建 + 自动切换为当前（创建成功但切换失败时仍返回已创建的 project，并置 error） */
  async function create(input: CreateProjectPayload): Promise<Project> {
    loading.value = true
    error.value = null
    try {
      const res = (await marketingApi().project.create({
        name: input.name,
        industry: input.industry ?? null,
        description: input.description ?? null
      })) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '创建商家失败')
      const project = toProject(res.data)
      upsertLocal(project)
      try {
        await select(project.id)
      } catch (e) {
        error.value = messageOf(e, '商家已创建，但切换为当前商家失败')
      }
      return project
    } catch (e) {
      error.value = messageOf(e, '创建商家失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      loading.value = false
    }
  }

  /** 改名 / 改行业 / 改简介（服务端禁止改 id、conversation_key、created_at） */
  async function rename(id: string, patch: UpdateProjectPayload): Promise<Project> {
    loading.value = true
    error.value = null
    try {
      const res = (await marketingApi().project.update(id, patch)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '保存商家信息失败')
      const project = toProject(res.data)
      upsertLocal(project)
      return project
    } catch (e) {
      error.value = messageOf(e, '保存商家信息失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      loading.value = false
    }
  }

  /** 物理删除（服务端：先删目录 → 再删 DB 行，级联清结构化数据） */
  async function remove(id: string): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const res = (await marketingApi().project.delete(id)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '删除商家失败')
      projects.value = projects.value.filter((p) => p.id !== id)
      // 删的是当前商家 → 清空（服务端也已清 current_project_id，这里同步本地状态）
      if (currentProjectId.value === id) currentProjectId.value = null
    } catch (e) {
      error.value = messageOf(e, '删除商家失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      loading.value = false
    }
  }

  /** 切换当前商家（持久化到 app_meta.current_project_id） */
  async function select(id: string): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const res = (await marketingApi().context.setCurrentProject(id)) as IpcEnvelope<{
        currentProjectId?: string | null
      }>
      if (!res?.ok) throw envelopeToError(res, '切换商家失败')
      currentProjectId.value = res.data?.currentProjectId ?? id
    } catch (e) {
      error.value = messageOf(e, '切换商家失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      loading.value = false
    }
  }

  // ── Business（商家大脑，与 Project 1:1；Commit 04） ────────────────────────

  const business = ref<Business | null>(null) as Ref<Business | null>
  const businessLoading = ref<boolean>(false)

  /**
   * 资料完整度（**Business 维度**）：六个等权字段里填了几个。
   * `missing` 返回字段名（稳定标识），中文展示用 `BUSINESS_FIELD_LABELS`。
   */
  const completeness: ComputedRef<{
    filled: number
    total: number
    percent: number
    missing: string[]
  }> = computed(() => {
    const row = business.value as unknown as Record<string, unknown> | null
    const total = BUSINESS_COMPLETENESS_FIELDS.length
    const missing: string[] = []
    let filled = 0
    for (const field of BUSINESS_COMPLETENESS_FIELDS) {
      const value = row ? row[field] : null
      if (typeof value === 'string' && value.trim()) filled += 1
      else missing.push(field)
    }
    return { filled, total, percent: total ? Math.round((filled / total) * 100) : 0, missing }
  })

  /**
   * 读商家资料。**无行 → `business = null` 且不算错误**（首次填写是正常状态）；
   * 失败也只置 `error`、**不抛出**（与 `load()` 同约定：onMounted 里直接调）。
   */
  async function loadBusiness(projectId: string): Promise<void> {
    businessLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().business.get(projectId)) as IpcEnvelope<any>
      if (!res?.ok) {
        business.value = null
        error.value = envelopeToError(res, '加载商家资料失败').message
        return
      }
      business.value = res.data ? toBusiness(res.data) : null
    } catch (e) {
      business.value = null
      error.value = messageOf(e, '加载商家资料失败')
    } finally {
      businessLoading.value = false
    }
  }

  /**
   * 保存商家资料（服务端 upsert：新建或覆盖）。**失败抛出**（调用方需知道是否真的保存了，
   * 例如决定要不要关弹窗 / 继续下一步）。未传字段服务端保留旧值；空串 = 清空。
   */
  async function saveBusiness(projectId: string, data: Partial<Business>): Promise<Business> {
    businessLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().business.upsert(
        projectId,
        pickBusinessPayload(data)
      )) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '保存商家资料失败')
      const saved = toBusiness(res.data)
      business.value = saved
      return saved
    } catch (e) {
      error.value = messageOf(e, '保存商家资料失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      businessLoading.value = false
    }
  }

  // ── Watchlist（关注词：手工增删，**不采集**；Commit 04） ────────────────────

  const watchlist = ref<WatchItem[]>([]) as Ref<WatchItem[]>
  const watchlistLoading = ref<boolean>(false)

  function upsertWatchLocal(item: WatchItem): void {
    const rest = watchlist.value.filter((w) => w.keyword !== item.keyword)
    watchlist.value = sortWatchlist([...rest, item])
  }

  /** 读关注词列表；失败只置 `error`，**不抛出** */
  async function loadWatchlist(projectId: string): Promise<void> {
    watchlistLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().watchlist.list(projectId)) as IpcEnvelope<any[]>
      if (!res?.ok) {
        watchlist.value = []
        error.value = envelopeToError(res, '加载关注词失败').message
        return
      }
      const rows = Array.isArray(res.data) ? res.data : []
      watchlist.value = sortWatchlist(rows.map(toWatchItem))
    } catch (e) {
      watchlist.value = []
      error.value = messageOf(e, '加载关注词失败')
    } finally {
      watchlistLoading.value = false
    }
  }

  /**
   * 添加关注词。失败抛出，`code` 供 UI 分支：
   *   - `CONFLICT` → 「这个词已在列表里」
   *   - `VALIDATION_ERROR` + `details.max` → 「最多 10 个词」
   */
  async function addWatch(projectId: string, keyword: string, type?: string): Promise<void> {
    watchlistLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().watchlist.add(
        projectId,
        keyword,
        type ?? null
      )) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '添加关注词失败')
      upsertWatchLocal(toWatchItem(res.data))
    } catch (e) {
      error.value = messageOf(e, '添加关注词失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      watchlistLoading.value = false
    }
  }

  /** 删除关注词（服务端幂等，重复删除不会报错） */
  async function removeWatch(projectId: string, keyword: string): Promise<void> {
    watchlistLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().watchlist.remove(projectId, keyword)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '删除关注词失败')
      const word = String(res.data?.keyword ?? keyword)
      watchlist.value = watchlist.value.filter((w) => w.keyword !== word)
    } catch (e) {
      error.value = messageOf(e, '删除关注词失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      watchlistLoading.value = false
    }
  }

  /** 启停关注词（服务端落 `enabled` 0/1；词不存在 → NOT_FOUND） */
  async function setWatchEnabled(projectId: string, keyword: string, enabled: boolean): Promise<void> {
    watchlistLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().watchlist.setEnabled(
        projectId,
        keyword,
        enabled
      )) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '更新关注词失败')
      upsertWatchLocal(toWatchItem(res.data))
    } catch (e) {
      error.value = messageOf(e, '更新关注词失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      watchlistLoading.value = false
    }
  }

  // ── Knowledge（商家资料库；Commit 05a） ─────────────────────────────
  const knowledge = ref<KnowledgeItem[]>([]) as Ref<KnowledgeItem[]>
  const knowledgeLoading = ref<boolean>(false)

  /**
   * 知识库完整度（Knowledge 维度，§七 v1.13 接入完整度卡片）：
   * `ready` = `status='ready'` 的条目数；**≥ 1 条即视为「已建」**（percent 0/100）。
   * 与 Business 维度的六项等权合看 `overallCompleteness`。
   */
  const knowledgeCompleteness: ComputedRef<{ ready: number; total: number; percent: number }> = computed(() => {
    const total = knowledge.value.length
    const ready = knowledge.value.filter((item) => item.status === KNOWLEDGE_READY_STATUS).length
    return { ready, total, percent: ready > 0 ? 100 : 0 }
  })

  /**
   * 总完整度：**Business 六项 + Knowledge 一项，七项等权**。
   * Knowledge 项用「已建（ready ≥ 1）」而不是条目数：
   * 老板补了 1 份套系单与补了 20 份，在「AI 是否认识这个商家」上没有质的差别。
   */
  const overallCompleteness: ComputedRef<{ filled: number; total: number; percent: number }> = computed(() => {
    const total = BUSINESS_COMPLETENESS_FIELDS.length + 1
    const filled = completeness.value.filled + (knowledgeCompleteness.value.ready > 0 ? 1 : 0)
    return { filled, total, percent: total ? Math.round((filled / total) * 100) : 0 }
  })

  /** 读知识库列表；失败只置 `error`、**不抛出**（与 load() / loadBusiness() 同约定） */
  async function loadKnowledge(projectId: string): Promise<void> {
    knowledgeLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().knowledge.list(projectId)) as IpcEnvelope<any[]>
      if (!res?.ok) {
        knowledge.value = []
        error.value = envelopeToError(res, '加载知识库失败').message
        return
      }
      const rows = Array.isArray(res.data) ? res.data : []
      knowledge.value = sortKnowledge(rows.map(toKnowledgeItem))
    } catch (e) {
      knowledge.value = []
      error.value = messageOf(e, '加载知识库失败')
    } finally {
      knowledgeLoading.value = false
    }
  }

  /**
   * 导入一条知识（文件 / URL / 文本）。成功后**刷新列表**（upsert 会覆盖既有条目，
   * 本地列表靠重拉保证与库一致）。失败抛出，`code` 供 UI 分支：
   *   - `FILE_PARSE_ERROR`（含 `details.reason='scanned-pdf'`）→ 条目标红 + 「重新导入」
   *   - `VALIDATION_ERROR`（老格式 .doc/.xls）/ `FILE_NOT_FOUND` → 就地提示
   */
  async function importKnowledge(
    projectId: string,
    input: ImportKnowledgePayload
  ): Promise<KnowledgeItem> {
    knowledgeLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().knowledge.import(projectId, input)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '导入资料失败')
      const item = toKnowledgeItem(res.data)
      const rest = knowledge.value.filter((k) => k.id !== item.id)
      knowledge.value = sortKnowledge([...rest, item])
      // 重导入会覆盖同一条（id 不变）但也可能改标题/内容，重拉一次确保列表与库一致
      await loadKnowledge(projectId)
      return item
    } catch (e) {
      error.value = messageOf(e, '导入资料失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      knowledgeLoading.value = false
    }
  }

  /** 删除知识条目（服务端幂等；本地列表同步移除） */
  async function removeKnowledge(projectId: string, id: string): Promise<void> {
    knowledgeLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().knowledge.delete(projectId, id)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '删除资料失败')
      knowledge.value = knowledge.value.filter((item) => item.id !== id)
    } catch (e) {
      error.value = messageOf(e, '删除资料失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      knowledgeLoading.value = false
    }
  }

  // ── 资料分析（phase 1）：结果读 KV；analyze 单篇；analyzeBatch 补跑未分析/失败 ──
  const knowledgeAnalysis = ref<KnowledgeAnalysisView[]>([]) as Ref<KnowledgeAnalysisView[]>
  const knowledgeAnalysisLoading = ref(false)
  /** 待分析篇数（主进程按 contentHash/stale analyzing 算，UI 不重复实现） */
  const knowledgeAnalysisPending = ref(0)
  /** 发布前价格检查结果（只是提示，不改变发布状态） */
  const knowledgePriceConflict = ref<{ checked: boolean; priceDocs: number; conflicts: Array<{ amount: string; context: string }> } | null>(null)

  async function loadKnowledgeAnalysis(projectId: string): Promise<void> {
    knowledgeAnalysisLoading.value = true
    try {
      const res = (await marketingApi().knowledge.analysisList(projectId)) as IpcEnvelope<KnowledgeAnalysisView[]>
      knowledgeAnalysis.value = res?.ok ? res.data ?? [] : []
      const pendingRes = (await marketingApi().knowledge.analysisPending(projectId)) as IpcEnvelope<{
        count: number
        ids: string[]
      }>
      knowledgeAnalysisPending.value = pendingRes?.ok ? pendingRes.data?.count ?? 0 : 0
    } catch {
      knowledgeAnalysis.value = []
    } finally {
      knowledgeAnalysisLoading.value = false
    }
  }

  async function analyzeKnowledge(
    projectId: string,
    id: string,
    options?: { force?: boolean }
  ): Promise<KnowledgeAnalysisView> {
    const res = (await marketingApi().knowledge.analysisAnalyze(projectId, id, options)) as IpcEnvelope<{
      record: KnowledgeAnalysisView
    }>
    if (!res?.ok) throw envelopeToError(res, '资料分析失败')
    const index = knowledgeAnalysis.value.findIndex((item) => item.knowledgeId === id)
    if (index >= 0) knowledgeAnalysis.value[index] = res.data.record
    else knowledgeAnalysis.value.push(res.data.record)
    return res.data.record
  }

  /** 发布前价格检查：正文金额 vs 价目资料金额（只提示，不拦截发布） */
  async function checkPriceConflicts(
    projectId: string,
    contentText: string
  ): Promise<{ checked: boolean; priceDocs: number; conflicts: Array<{ amount: string; context: string }> }> {
    const res = (await marketingApi().knowledge.priceCheck(projectId, contentText)) as IpcEnvelope<{
      checked: boolean
      priceDocs: number
      conflicts: Array<{ amount: string; context: string }>
    }>
    if (!res?.ok) throw envelopeToError(res, '价格检查失败')
    knowledgePriceConflict.value = res.data
    return res.data
  }

  async function analyzeKnowledgeBatch(projectId: string): Promise<KnowledgeAnalysisBatchView> {
    const res = (await marketingApi().knowledge.analysisAnalyzeBatch(projectId)) as IpcEnvelope<KnowledgeAnalysisBatchView>
    if (!res?.ok) throw envelopeToError(res, '批量分析失败')
    await loadKnowledgeAnalysis(projectId)
    knowledgeAnalysisPending.value = res.data.remaining ?? 0
    return res.data
  }

  /**
   * 关键词检索（LIKE，中文友好）。**只读**：失败抛出（UI 要能区分「搜不到」与「搜失败」）。
   * 返回命中片段，不把结果缓存进列表（搜到的不一定是当前 project 的全部资料）。
   */
  async function searchKnowledge(projectId: string, query: string, limit?: number): Promise<KnowledgeHit[]> {
    const res = (await marketingApi().knowledge.search(projectId, query, limit)) as IpcEnvelope<any[]>
    if (!res?.ok) throw envelopeToError(res, '检索资料失败')
    const rows = Array.isArray(res.data) ? res.data : []
    return rows.map((row) => ({
      id: String(row?.id ?? ''),
      title: String(row?.title ?? ''),
      snippet: String(row?.snippet ?? '')
    }))
  }

  // ── AI Advisor（Commit 08） ──────────────────────────────────────────────
  //
  // 设计要点（与主进程契约对齐）：
  //   - `onChunk/onDone/onError` 是**全局**订阅（主进程事件名是 07 定死的），
  //     因此这里只订一次、并按**当前 streamId** 过滤——别的面板/别的流不会串台。
  //   - `stopAdvisor()` 既断上游（`abort`）也立刻收尾本地 UI：不等事件回来，避免按钮卡住。
  //   - 扩词候选**不写库**：勾选后走已有的 `addWatch`（04 的上限/去重/CONFLICT 语义全部复用）。
  // 生成前两段状态文案：Context Pack 组装 → SSE 首字到达
  const ADVISOR_STATUS_PACKING = '正在整理商家资料…'
  const ADVISOR_STATUS_THINKING = 'AI 正在思考…'
  const advisorMessages = ref<AdvisorMessage[]>([]) as Ref<AdvisorMessage[]>
  /** 等待首字的秒数（首帧/结束即清零），面板显示「已等 Ns」证明没卡死 */
  const advisorElapsedSeconds = ref(0)
  const advisorStreaming = ref(false)
  const advisorPack = ref<AdvisorPackSummary | null>(null) as Ref<AdvisorPackSummary | null>
  const advisorError = ref<string | null>(null)
  const advisorPlatform = ref<string | null>(null)
  const advisorCandidates = ref<WatchCandidate[]>([]) as Ref<WatchCandidate[]>
  const advisorCandidatesLoading = ref(false)
  let advisorStreamId: string | null = null
  let advisorOff: Array<() => void> = []
  let advisorSeq = 0
  /**
   * ask 的代数：每次 `askAdvisor` 自增一次。
   *
   * 为什么需要：`advisorStreaming` 是**全局**状态，不能代表「这一次 ask 还有效」——
   * 上一轮停止后立刻追问下一轮时，全局 streaming 已被新一轮置 true，
   * 旧请求回来会走不进「已停止」分支，反而把旧 streamId 写进全局变量，
   * 把新一轮的 chunk/done 全过滤掉（UI 卡「生成中」、旧流后台白跑）。
   * 返回时按代数判定：代数不匹配 = 过期请求，只断自己的上游，不碰任何 store 状态。
   */
  let advisorAskGen = 0
  let advisorStartedAt: number | null = null
  let advisorTick: ReturnType<typeof setInterval> | null = null

  /** 等待计时：只在「还没吐出第一个字」时跑；首帧/结束/中止都会停 */
  function startAdvisorClock(): void {
    stopAdvisorClock()
    advisorStartedAt = Date.now()
    advisorElapsedSeconds.value = 0
    advisorTick = setInterval(() => {
      if (advisorStartedAt !== null) {
        advisorElapsedSeconds.value = Math.floor((Date.now() - advisorStartedAt) / 1000)
      }
    }, 1000)
  }

  function stopAdvisorClock(): void {
    if (advisorTick !== null) {
      clearInterval(advisorTick)
      advisorTick = null
    }
    advisorStartedAt = null
    // 停表即归零：秒数是「本次等待」的展示量，任务结束/中止后不该留给下一次
    // （否则面板上会出现「已等 12s」这种与当前轮无关的旧读数）
    advisorElapsedSeconds.value = 0
  }

  function advisorNextId(): string {
    advisorSeq += 1
    return `advisor-${advisorSeq}-${Date.now().toString(36)}`
  }

  function advisorLastAssistant(): AdvisorMessage | null {
    for (let i = advisorMessages.value.length - 1; i >= 0; i -= 1) {
      const m = advisorMessages.value[i]
      if (m.role === 'assistant') return m
    }
    return null
  }

  /** 订阅流事件（只订一次）；返回的取消函数在 store 销毁时由调用方调用 */
  function ensureAdvisorSubscription(): void {
    if (advisorOff.length) return
    advisorOff = [
      marketingApi().advisor.onChunk((payload) => {
        if (!advisorStreamId || payload?.streamId !== advisorStreamId) return
        // M2a：重放/双订阅时同 index 只收一次（增量是拼接语义，重复就多出半句）
        if (!chunkGate.accept(payload.streamId, payload?.index)) return
        const last = advisorLastAssistant()
        if (last?.streaming) {
          const delta = String(payload?.delta ?? '')
          // 首个**非空**增量才算真正开吐：空 delta（usage/finish 帧）不清状态、不停表
          if (delta) {
            last.status = null
            stopAdvisorClock()
          }
          last.content += delta
        }
      }),
      marketingApi().advisor.onDone((payload) => {
        if (!advisorStreamId || payload?.streamId !== advisorStreamId) return
        chunkGate.reset(payload.streamId)
        const last = advisorLastAssistant()
        if (last) {
          last.streaming = false
          last.status = null
          last.aborted = payload?.aborted === true
          // 主进程带回了完整文本（含被 abort 时已收到的部分），以它为准
          if (typeof payload?.text === 'string' && payload.text) last.content = payload.text
        }
        advisorStreaming.value = false
        advisorStreamId = null
        stopAdvisorClock()
      }),
      marketingApi().advisor.onError((payload) => {
        if (!advisorStreamId || payload?.streamId !== advisorStreamId) return
        // M2a：失败/断流也要释放水位，否则每次失败泄漏一个 Map 项
        chunkGate.reset(payload.streamId)
        const code = String(payload?.error?.code ?? 'DB_ERROR')
        const last = advisorLastAssistant()
        if (last) {
          last.streaming = false
          last.status = null
          last.errorCode = code
          if (!last.content) last.content = ERROR_TEXT[code] || String(payload?.error?.message ?? '生成失败')
        }
        advisorError.value = ERROR_TEXT[code] || String(payload?.error?.message ?? '生成失败')
        advisorStreaming.value = false
        advisorStreamId = null
        stopAdvisorClock()
      })
    ]
  }

  /** 释放订阅（页面卸载时调用，避免监听器泄漏） */
  function disposeAdvisor(): void {
    for (const off of advisorOff) {
      try {
        off()
      } catch {
        /* 忽略 */
      }
    }
    advisorOff = []
    stopAdvisorClock()
  }

  /** 问一轮（流式）：本地先插 user/assistant 两条，增量由订阅追加 */
  async function askAdvisor(projectId: string, question: string, platform?: string | null): Promise<void> {
    const q = String(question ?? '').trim()
    if (!q) return
    if (!projectId) throw new MarketingIpcError('VALIDATION_ERROR', '请先选择一个商家')
    // 入口守卫：一轮没结束时再发一轮，会把两路流的增量写进同一条 assistant
    // （chunk/done 只能按「全局 streamId + 最后一条 assistant」定位），后者还会把前者的流 abort 掉。
    // UI 靠按钮 disabled 兜着，但 store 契约必须自己守住。
    if (advisorStreaming.value) {
      throw new MarketingIpcError('VALIDATION_ERROR', '上一条回答还在生成中，请先停止或等待完成')
    }
    advisorError.value = null
    ensureAdvisorSubscription()
    advisorMessages.value.push({
      id: advisorNextId(),
      role: 'user',
      content: q,
      streaming: false,
      aborted: false,
      errorCode: null,
      status: null
    })
    // 本条 assistant 的 id 要留住：过期返回时只能收尾**自己**这条，
    // 不能按「最后一条 assistant」收尾（那已经属于后一轮了）
    const assistantId = advisorNextId()
    advisorMessages.value.push({
      id: assistantId,
      role: 'assistant',
      content: '',
      streaming: true,
      aborted: false,
      errorCode: null,
      status: ADVISOR_STATUS_PACKING
    })
    /** 过期返回时收尾自己那条气泡：只降 streaming/清状态，不动其它轮 */
    const settleStaleAssistant = (): void => {
      const msg = advisorMessages.value.find((m) => m.id === assistantId)
      if (!msg || !msg.streaming) return
      msg.streaming = false
      msg.status = null
      msg.aborted = true
    }
    advisorStreaming.value = true
    startAdvisorClock()
    // 本轮代数：返回时用它判断「这次 ask 是否还是当前这一次」
    const gen = ++advisorAskGen
    try {
      const res = (await marketingApi().advisor.ask({
        projectId,
        question: q,
        platform: platform ?? null
      })) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '提问失败')
      const streamId = String(res.data?.streamId ?? '') || null
      // 过期（已停止，或已开始新一轮）时费事拿到的 streamId 必须立刻断上游：
      // 渲染端已不再等它，放任自流就是后台白跑 + 悬挂流。**只断自己，不写全局**。
      if (gen !== advisorAskGen || !advisorStreaming.value) {
        settleStaleAssistant()
        if (streamId) void Promise.resolve(marketingApi().advisor.abort(streamId)).catch(() => undefined)
        return
      }
      advisorStreamId = streamId
      advisorPack.value = (res.data?.pack ?? null) as AdvisorPackSummary | null
      // 资料已组装完、等 SSE 首字：状态从「整理资料」切到「思考」。
      // 必须加 `!content`：首个增量可能早于 IPC 返回，此时状态已被增量清空，
      // 无条件写回会把「AI 正在思考…」复活到答案正文上方。
      const last = advisorLastAssistant()
      if (last?.streaming && !last.content) last.status = ADVISOR_STATUS_THINKING
    } catch (e) {
      const err = e instanceof MarketingIpcError ? e : envelopeToError(null, '提问失败')
      const code = err.code || 'DB_ERROR'
      // 过期请求（已停止或已开始新一轮）的失败：
      //   - 不写任何状态（否则旧错误会盖掉后一轮的正常生成态，把「已停止」变成「未完成」）；
      //   - 不抛给调用方（用户已经离开这一轮，再弹「提问失败」是误导）。
      if (gen !== advisorAskGen || !advisorStreaming.value) {
        settleStaleAssistant()
        return
      }
      const last = advisorLastAssistant()
      if (last) {
        last.streaming = false
        last.status = null
        last.errorCode = code
        last.content = last.content || ERROR_TEXT[code] || err.message
      }
      advisorError.value = ERROR_TEXT[code] || err.message
      advisorStreaming.value = false
      advisorStreamId = null
      stopAdvisorClock()
      throw e instanceof Error ? e : new MarketingIpcError(code, advisorError.value)
    }
  }

  /** 停止生成：先断上游，再立刻收尾 UI（幂等；没有在途流时静默返回） */
  async function stopAdvisor(): Promise<void> {
    const id = advisorStreamId
    advisorStreamId = null
    advisorStreaming.value = false
    const last = advisorLastAssistant()
    if (last?.streaming) {
      last.streaming = false
      last.status = null
      last.aborted = true
    }
    stopAdvisorClock()
    if (!id) return
    try {
      await marketingApi().advisor.abort(id)
    } catch {
      /* 中止失败不弹错：上游最迟会因空闲超时结束，不值得打扰老板 */
    }
  }

  /** 清空对话（切商家时调用；历史由 OpenClaw sticky 会话承载，本地清空不影响服务端隔离） */
  function clearAdvisor(): void {
    // 清空必须同时复位「生成态」与代数：只清消息列表会把 streaming=true / 旧 streamId
    // 留在原地（在途 ask 返回后还会把状态写回已清空的列表），语义上等于「清空却仍在生成」。
    advisorMessages.value = []
    advisorPack.value = null
    advisorError.value = null
    advisorStreamId = null
    advisorStreaming.value = false
    advisorAskGen += 1
    stopAdvisorClock()
  }

  /** 扩词候选（不写库；写库走 addWatch） */
  async function loadWatchCandidates(projectId: string, count?: number): Promise<void> {
    advisorCandidatesLoading.value = true
    advisorError.value = null
    try {
      const res = (await marketingApi().advisor.watchCandidates(
        projectId,
        count ? { count } : undefined
      )) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '生成候选词失败')
      const rows = Array.isArray(res.data?.candidates) ? res.data.candidates : []
      advisorCandidates.value = rows.map((row: any) => ({
        keyword: String(row?.keyword ?? ''),
        type: row?.type ?? null,
        reason: row?.reason ?? null,
        existing: row?.existing === true
      }))
    } catch (e) {
      advisorError.value = messageOf(e, '生成候选词失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', advisorError.value)
    } finally {
      advisorCandidatesLoading.value = false
    }
  }

  function clearWatchCandidates(): void {
    advisorCandidates.value = []
  }

  // ── 扫描件/图片 AI 识别（Commit 05b） ──────────────────────────────────────
  //
  // 设计要点（硬规则 10：识别文本**人工确认后才入库**）：
  //   - 本切片只产出「待确认文本」，**不写库**；唯一的写入路径是 `commitRecognized`
  //     （确认弹窗的「确认入库」按钮才会调）；
  //   - 增量事件沿用 07 定死的全局事件名（streamId = 05b 的 taskId），与 advisor 同一条
  //     事件通道但按各自 id 过滤，不串台；
  //   - 四路中止（照抄 08）：停止按钮（stopRecognize）/ 切换商家（面板 watch）/
  //     组件卸载（onBeforeUnmount 调 stopRecognize+disposeScan）/ 应用退出（主进程 before-quit）。
  const scanTask = ref<ScanTaskInfo | null>(null) as Ref<ScanTaskInfo | null>
  const scanStreaming = ref(false)
  const scanText = ref('')
  const scanAborted = ref(false)
  const scanPriceSuspected = ref(false)
  const scanErrorCode = ref<string | null>(null)
  const scanErrorReason = ref<string | null>(null)
  const scanErrorMessage = ref<string | null>(null)
  let scanStreamId: string | null = null
  let scanOff: Array<() => void> = []
  /**
   * 代际守卫（外部复审：栅格化窗口切商家会串台）：每次 clearScan/stopRecognize/新调用都推一代，
   * recognizeScan 的 await 续体发现代际变了就**丢弃结果不再回写 state**，并补发一次 abort。
   */
  let scanCallSeq = 0
  /** 当前识别任务的商家（abort 两路定位的 projectId 兼路径；clearScan 时作废） */
  let scanCurrentProjectId: string | null = null

  function scanResetError(): void {
    scanErrorCode.value = null
    scanErrorReason.value = null
    scanErrorMessage.value = null
  }

  /** 订阅识别增量（只订一次；事件名是 07 定的全局通道，按当前 taskId 过滤） */
  function ensureScanSubscription(): void {
    if (scanOff.length) return
    const stream = marketingApi().advisor // chunk/done/error 是 07 事件名的全局订阅入口
    scanOff = [
      stream.onChunk((payload) => {
        if (!scanStreamId || payload?.streamId !== scanStreamId) return
        if (!chunkGate.accept(payload.streamId, payload?.index)) return
        scanText.value += String(payload?.delta ?? '')
      }),
      stream.onDone((payload) => {
        if (!scanStreamId || payload?.streamId !== scanStreamId) return
        chunkGate.reset(payload.streamId)
        scanStreamId = null
        scanStreaming.value = false
        scanAborted.value = payload?.aborted === true
        if (typeof payload?.text === 'string' && payload.text) {
          // 主进程汇总文本是权威形态（多页带页分节头），以它为准
          scanText.value = payload.text
        }
        scanPriceSuspected.value = PRICE_SUSPECT_REGEX.test(scanText.value)
      }),
      stream.onError((payload) => {
        if (!scanStreamId || payload?.streamId !== scanStreamId) return
        chunkGate.reset(payload.streamId)
        scanStreamId = null
        scanStreaming.value = false
        const code = String(payload?.error?.code ?? 'DB_ERROR')
        scanErrorCode.value = code
        scanErrorReason.value =
          typeof (payload?.error?.details as { reason?: unknown } | undefined)?.reason === 'string'
            ? String((payload.error!.details as { reason: string }).reason)
            : null
        scanErrorMessage.value = String(payload?.error?.message ?? ERROR_TEXT[code] ?? '识别失败')
      })
    ]
  }

  /** 释放订阅（页面卸载时调用） */
  function disposeScan(): void {
    for (const off of scanOff) {
      try {
        off()
      } catch {
        /* 忽略 */
      }
    }
    scanOff = []
  }

  /**
   * 发起一次识别（**用户在导入报错处点「用 AI 识别」才会调**，显式触发）。
   * 失败抛出且 `code`/`details.reason` 可供 UI 分支（multimodal 未配置要翻人话）。
   * 若 await 期间发生切商家/停止（代际变了），结果被丢弃并返回 null（已补发 abort）。
   */
  async function recognizeScan(
    projectId: string,
    input: RecognizeScanPayload
  ): Promise<ScanTaskInfo | null> {
    if (!projectId) throw new MarketingIpcError('VALIDATION_ERROR', '请先选择一个商家')
    const seq = ++scanCallSeq
    scanCurrentProjectId = projectId
    scanResetError()
    ensureScanSubscription()
    scanText.value = ''
    scanAborted.value = false
    scanPriceSuspected.value = false
    scanStreaming.value = true
    try {
      const res = (await marketingApi().knowledge.recognize(projectId, {
        filePath: input.filePath,
        type: input.type
      })) as IpcEnvelope<any>
      if (seq !== scanCallSeq) {
        // 栅格化窗口里用户切了商家/按了停止：不武装旧任务，并告诉主进程别继续
        const staleTaskId = String(res?.ok && res.data?.taskId ? res.data.taskId : '') || null
        if (res?.ok && staleTaskId) {
          try {
            await marketingApi().knowledge.abortRecognize(staleTaskId, projectId)
          } catch {
            /* 尽力中止 */
          }
        }
        return null
      }
      if (!res?.ok) throw envelopeToError(res, '识别失败')
      const info: ScanTaskInfo = {
        taskId: String(res.data?.taskId ?? ''),
        kind: res.data?.kind === 'image' ? 'image' : 'pdf',
        filePath: input.filePath,
        suggestedTitle: String(res.data?.suggestedTitle ?? ''),
        images: Array.isArray(res.data?.images) ? res.data.images : []
      }
      scanTask.value = info
      scanStreamId = info.taskId || null
      return info
    } catch (e) {
      const err = e instanceof MarketingIpcError ? e : envelopeToError(null, '识别失败')
      if (seq !== scanCallSeq) {
        // 已被停止/切商家接管：静默丢弃（用户自己取消的旧任务，错误不该染红新页面）
        return null
      }
      scanStreaming.value = false
      scanStreamId = null
      scanErrorCode.value = err.code || 'DB_ERROR'
      scanErrorReason.value =
        typeof (err.details as { reason?: unknown } | undefined)?.reason === 'string'
          ? String((err.details as { reason: string }).reason)
          : null
      scanErrorMessage.value = err.message
      throw e instanceof Error ? e : new MarketingIpcError(scanErrorCode.value!, err.message)
    }
  }

  /**
   * 停止识别：先断上游，再立刻收尾本地 UI（幂等；没有在途任务时静默返回）。
   * abort 两路定位（外部复审：栅格化窗口里手里没 taskId，不能空转）：
   * `abortRecognize(taskId ?? null, projectId)` —— 主进程按 taskId 或「该商家全部在途」取消。
   */
  async function stopRecognize(): Promise<void> {
    const id = scanStreamId
    const pid = scanCurrentProjectId
    scanCallSeq += 1 // 代际守卫：栅格化窗口里按了停止，之后的续体不得武装旧任务
    scanStreamId = null
    scanStreaming.value = false
    scanAborted.value = true
    if (!id && !pid) return
    try {
      await marketingApi().knowledge.abortRecognize(id, pid)
    } catch {
      /* 中止失败不弹错：上游最迟会因空闲超时结束，不值得打扰老板 */
    }
  }

  /** 清空识别状态（确认入库后 / 忽略时 / 切商家时）；推一代使在途 await 续体失效 */
  function clearScan(): void {
    const id = scanStreamId
    const pid = scanCurrentProjectId
    scanCallSeq += 1
    scanStreamId = null
    scanCurrentProjectId = null
    scanTask.value = null
    scanText.value = ''
    scanStreaming.value = false
    scanAborted.value = false
    scanPriceSuspected.value = false
    scanResetError()
    if (id || pid) {
      void marketingApi().knowledge.abortRecognize(id, pid).catch(() => {
        /* 尽力中止；失败不扰民 */
      })
    }
  }

  /**
   * 去掉过程性标记的识别文本（确认弹窗与价格判定的基准）。
   * 完成态里 scanText 已是 done 的权威汇总（本就无标记），中止态这里兜底。
   */
  const scanCleanText: ComputedRef<string> = computed(() =>
    String(scanText.value ?? '')
      .replace(SCAN_PROGRESS_MARKER_REGEX, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )

  /**
   * 确认入库（硬规则 10 的人工确认点：UI 必须先把内容给用户校对过才调这里）。
   * 成功刷新列表；失败抛出供弹窗提示。
   */
  async function commitRecognized(
    projectId: string,
    input: CommitRecognizedPayload
  ): Promise<KnowledgeItem> {
    knowledgeLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().knowledge.commitRecognized(projectId, {
        filePath: input.filePath,
        type: input.type,
        title: input.title ?? null,
        content: input.content
      })) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '确认入库失败')
      const item = toKnowledgeItem(res.data)
      await loadKnowledge(projectId)
      clearScan()
      return item
    } catch (e) {
      error.value = messageOf(e, '确认入库失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      knowledgeLoading.value = false
    }
  }

  // ── Content Center（Commit 09） ──────────────────────────────────────────
  //
  // 设计要点：
  //   - 生成一次 = 3 路并行流（三个固定角度）；chunk/done/error 仍是 07 全局事件，
  //     本切片只订一次并按 streamId（`<genTaskId>-<角度key>`）归并到对应版本位；
  //   - 版本行在主进程 done 前已落库（先落库后 done），因此任一流 done 后刷新版本清单必读得到；
  //   - 代际守卫同 05b（await 期间切商家/停止 → 丢弃续体 + 补发 abort）；
  //   - 不自动发布（硬规则 10）：状态推进/发布标记全是人工按钮。
  const contents = ref<ContentItem[]>([]) as Ref<ContentItem[]>
  const contentsLoading = ref<boolean>(false)
  /** 生成前正在等待 OpenClaw 网关就绪（首次启动/维护可能数分钟）：UI 用它显示等待态并允许停止 */
  const gatewayWaiting = ref<boolean>(false)
  let gatewayWaitCancelled = false
  const contentGen = ref<ContentGenState | null>(null) as Ref<ContentGenState | null>
  let contentStreamIds = new Set<string>()
  let contentOff: Array<() => void> = []
  let contentCallSeq = 0
  let contentCurrentProjectId: string | null = null

  const contentGenStreaming: ComputedRef<boolean> = computed(() =>
    (contentGen.value?.angles ?? []).some((a) => a.streaming)
  )

  function ensureContentSubscription(): void {
    if (contentOff.length) return
    const stream = marketingApi().advisor // 07 全局事件名的订阅入口（同 05b）
    const slotOf = (streamId: string | undefined | null) => {
      const id = String(streamId ?? '')
      if (!contentStreamIds.has(id)) return null
      return contentGen.value?.angles.find((a) => a.streamId === id) ?? null
    }
    contentOff = [
      stream.onChunk((payload) => {
        const slot = slotOf(payload?.streamId)
        if (!slot?.streaming) return
        // M2a：三路并行各按自己 streamId 的 index 去重（不跨路串台）
        if (!chunkGate.accept(payload.streamId, payload?.index)) return
        slot.text += String(payload?.delta ?? '')
      }),
      stream.onDone((payload) => {
        const slot = slotOf(payload?.streamId)
        if (!slot) return
        chunkGate.reset(payload.streamId)
        slot.streaming = false
        slot.aborted = payload?.aborted === true
        // 主进程 done 携带完整文本；中止态也带已收到部分（展示用，版本不落）
        if (typeof payload?.text === 'string' && payload.text) slot.text = payload.text
        // shooting_script：结构化产物的可读交付文本（「采用」写回 contents.content）
        slot.deliverable = typeof payload?.deliverable === 'string' ? payload.deliverable : null
        slot.done = true
      }),
      stream.onError((payload) => {
        const slot = slotOf(payload?.streamId)
        if (!slot) return
        chunkGate.reset(payload.streamId)
        slot.streaming = false
        slot.done = true
        slot.errorCode = String(payload?.error?.code ?? 'DB_ERROR')
        // 网关 400/上游拒绝时，真正原因在 details.upstreamMessage（例：「Multiple agents ...」）；
        // 只显示「Gateway 拒绝了请求」排查不了，所以拼进可读信息里
        const details = (payload?.error as { details?: unknown } | undefined)?.details
        const upstream =
          details && typeof details === 'object' && typeof (details as { upstreamMessage?: unknown }).upstreamMessage === 'string'
            ? String((details as { upstreamMessage: string }).upstreamMessage).trim()
            : ''
        const baseMessage = String(payload?.error?.message ?? '')
        slot.errorMessage = upstream ? `${baseMessage}（上游：${upstream.slice(0, 300)}）` : baseMessage
      })
    ]
  }

  function disposeContent(): void {
    for (const off of contentOff) {
      try {
        off()
      } catch {
        /* 忽略 */
      }
    }
    contentOff = []
  }

  /** 读内容列表（新→旧）；失败只置 error 不抛出（load 系列同约定） */
  async function loadContents(projectId: string, options?: ContentListQuery): Promise<void> {
    contentsLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().content.list(projectId, options ?? {})) as IpcEnvelope<any[]>
      if (!res?.ok) {
        contents.value = []
        error.value = envelopeToError(res, '加载内容列表失败').message
        return
      }
      const rows = Array.isArray(res.data) ? res.data : []
      contents.value = sortContents(rows.map(toContentItem))
    } catch (e) {
      contents.value = []
      error.value = messageOf(e, '加载内容列表失败')
    } finally {
      contentsLoading.value = false
    }
  }

  /** 手工新建草稿（热点 payload 预填走这里带 sourceTopicId）；失败抛出 */
  async function createContent(projectId: string, data: CreateContentPayload): Promise<ContentItem> {
    contentsLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().content.create(projectId, data)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '新建草稿失败')
      const item = toContentItem(res.data)
      contents.value = sortContents([item, ...contents.value.filter((c) => c.id !== item.id)])
      return item
    } catch (e) {
      error.value = messageOf(e, '新建草稿失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      contentsLoading.value = false
    }
  }

  /** 白名单更新（标题/平台/选题/正文/状态/发布标记/效果备注）；失败抛出 */
  async function updateContent(
    projectId: string,
    id: string,
    patch: UpdateContentPayload
  ): Promise<ContentItem> {
    contentsLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().content.update(projectId, id, patch)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '保存失败')
      const item = toContentItem(res.data)
      contents.value = sortContents(
        contents.value.map((c) => (c.id === item.id ? item : c)).concat(
          contents.value.some((c) => c.id === item.id) ? [] : [item]
        )
      )
      return item
    } catch (e) {
      error.value = messageOf(e, '保存失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      contentsLoading.value = false
    }
  }

  /** 删除内容（幂等；版本随 FK 级联清） */
  async function removeContent(projectId: string, id: string): Promise<void> {
    contentsLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().content.delete(projectId, id)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '删除内容失败')
      contents.value = contents.value.filter((c) => c.id !== id)
    } catch (e) {
      error.value = messageOf(e, '删除内容失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      contentsLoading.value = false
    }
  }

  async function loadContentVersions(projectId: string, id: string): Promise<ContentVersion[]> {
    const res = (await marketingApi().content.versions(projectId, id)) as IpcEnvelope<any[]>
    if (!res?.ok) throw envelopeToError(res, '加载版本失败')
    const rows = Array.isArray(res.data) ? res.data : []
    return rows.map(toContentVersion)
  }

  /**
   * F1：生成记录（关窗/重启后仍能看到上次生成到哪、失败原因、可重试）。
   * 走 hostBridge 而不是宿主全局对象——插件 UI 只准经这一层（plugin.accept P32 守着）。
   */
  async function loadContentRuns(
    projectId: string,
    options: { status?: string | null; limit?: number } = {}
  ): Promise<ContentRunRowView[]> {
    const res = (await marketingApi().content.runs.list(projectId, options)) as IpcEnvelope<ContentRunRowView[]>
    if (!res?.ok) throw envelopeToError(res, '加载生成记录失败')
    return Array.isArray(res.data) ? res.data : []
  }

  /**
   * M3a：生成配图（1–4 张）。
   * 主进程可能降级到 L3（提示词卡）——这不是错误，调用方按 `level`/`reason` 展示即可。
   *
   * 注意：payload 必须先经 toIpcPlainImagePayload 转 plain（Vue reactive Proxy 不能过
   * structured clone；否则渲染端只报兜底错，主进程无日志）。
   */
  async function generateImages(
    projectId: string,
    payload: ImageGeneratePayload
  ): Promise<ImageGenResultView> {
    const safe = toIpcPlainImagePayload(payload)
    const res = (await marketingApi().content.images.generate(projectId, safe)) as IpcEnvelope<ImageGenResultView>
    if (!res?.ok) throw envelopeToError(res, '生成配图失败')
    return res.data
  }

  /** M3a：把落盘图片读成 dataURL（渲染端 <img> 直接用） */
  async function readImageAsset(runId: string, relPath: string): Promise<string> {
    const res = (await marketingApi().content.images.assetRead(runId, relPath)) as IpcEnvelope<{
      dataUrl: string
    }>
    if (!res?.ok) throw envelopeToError(res, '读取图片失败')
    return String(res.data?.dataUrl ?? '')
  }

  /** M3c-1：某条内容的历史配图（刷新/重开后回显；索引不可用时返回空数组） */
  async function listContentImages(projectId: string, contentId: string): Promise<ContentImageItem[]> {
    const res = (await marketingApi().content.images.list(projectId, contentId)) as IpcEnvelope<ContentImageItem[]>
    if (!res?.ok) throw envelopeToError(res, '读取历史配图失败')
    return Array.isArray(res.data) ? res.data : []
  }

  // ── P1：本地风格库（从参考图学到的风格） + AI 方案建议 ─────────────────────

  async function listLearnedImageStyles(): Promise<LearnedImageStyleView[]> {
    const res = (await marketingApi().content.images.styles.list()) as IpcEnvelope<LearnedImageStyleView[]>
    if (!res?.ok) throw envelopeToError(res, '读取风格库失败')
    return Array.isArray(res.data) ? res.data : []
  }

  async function saveLearnedImageStyle(style: LearnedImageStyleView): Promise<LearnedImageStyleView[]> {
    // 风格对象来自弹窗 draft（可能是 reactive Proxy）：IPC 前必须转 plain（同 generateImages）
    const plainStyle = JSON.parse(JSON.stringify(style)) as LearnedImageStyleView
    const res = (await marketingApi().content.images.styles.save(plainStyle)) as IpcEnvelope<LearnedImageStyleView[]>
    if (!res?.ok) throw envelopeToError(res, '保存风格失败')
    return Array.isArray(res.data) ? res.data : []
  }

  async function removeLearnedImageStyle(id: string): Promise<LearnedImageStyleView[]> {
    const res = (await marketingApi().content.images.styles.remove(id)) as IpcEnvelope<LearnedImageStyleView[]>
    if (!res?.ok) throw envelopeToError(res, '删除风格失败')
    return Array.isArray(res.data) ? res.data : []
  }

  /** P2：账号级默认风格（null=未锁） */
  async function getImageStyleLock(projectId: string): Promise<string | null> {
    const res = (await marketingApi().content.images.styles.getLock(projectId)) as IpcEnvelope<string | null>
    if (!res?.ok) throw envelopeToError(res, '读取账号风格锁定失败')
    return typeof res.data === 'string' && res.data ? res.data : null
  }

  async function setImageStyleLock(projectId: string, styleId: string | null): Promise<string | null> {
    const res = (await marketingApi().content.images.styles.setLock(projectId, styleId)) as IpcEnvelope<string | null>
    if (!res?.ok) throw envelopeToError(res, '保存账号风格锁定失败')
    return typeof res.data === 'string' && res.data ? res.data : null
  }

  /** 从参考图学风格（多模态模型；失败由 UI 提示，不影响内置风格） */
  async function learnImageStyle(projectId: string, images: string[]): Promise<LearnedImageStyleView> {
    // images 可能来自 ref<string[]>（reactive Proxy）：IPC 前转 plain（同 generateImages）
    const plainImages = Array.isArray(images) ? images.map((item) => String(item ?? '')) : []
    const res = (await marketingApi().content.images.styles.learn(projectId, plainImages)) as IpcEnvelope<LearnedImageStyleView>
    if (!res?.ok) throw envelopeToError(res, '从参考图学风格失败')
    return res.data
  }

  /** P2：生成后质检（返回逐张评分；失败由 UI 静默隐藏，不阻塞出图） */
  async function evaluateImageQuality(
    projectId: string,
    input: { images: string[]; brief?: string | null }
  ): Promise<Array<{ index: number; score: number; textAccuracy: number; composition: number; appeal: number; issues: string[] }>> {
    const plainInput = {
      images: Array.isArray(input?.images) ? input.images.map((item) => String(item ?? '')) : [],
      brief: typeof input?.brief === 'string' ? input.brief : null
    }
    const res = (await marketingApi().content.images.quality(projectId, plainInput)) as IpcEnvelope<
      Array<{ index: number; score: number; textAccuracy: number; composition: number; appeal: number; issues: string[] }>
    >
    if (!res?.ok) throw envelopeToError(res, '图片质检失败')
    return Array.isArray(res.data) ? res.data : []
  }

  /** P2：批量导出发布包（返回导出目录 + 文件清单） */
  async function exportImagePackage(
    projectId: string,
    input: {
      contentId: string
      runId: string
      images: Array<{ assetRel: string; promptIndex?: number }>
      title?: string | null
      content?: string | null
      platform?: string | null
      tags?: string | null
    }
  ): Promise<{ dir: string; files: string[]; imageCount: number }> {
    const plainInput = {
      contentId: String(input?.contentId ?? ''),
      runId: String(input?.runId ?? ''),
      images: Array.isArray(input?.images)
        ? input.images.map((item) => ({
            assetRel: String(item?.assetRel ?? ''),
            ...(Number.isInteger(item?.promptIndex) ? { promptIndex: item.promptIndex } : {})
          }))
        : [],
      title: typeof input?.title === 'string' ? input.title : null,
      content: typeof input?.content === 'string' ? input.content : null,
      platform: typeof input?.platform === 'string' ? input.platform : null,
      tags: typeof input?.tags === 'string' ? input.tags : null
    }
    const res = (await marketingApi().content.images.exportPackage(projectId, plainInput)) as IpcEnvelope<{
      dir: string
      files: string[]
      imageCount: number
    }>
    if (!res?.ok) throw envelopeToError(res, '导出发布包失败')
    return res.data
  }

  /** AI 按文案出方案（模型没给出可用方案时返回空数组，UI 回落本地 3 套） */
  async function suggestImagePlans(
    projectId: string,
    input: {
      topic?: string | null
      title?: string | null
      content?: string | null
      count: number
      styles: Array<{ id: string; name: string; tagline: string }>
      roles: Array<{ id: string; name: string; hint: string }>
    }
  ): Promise<ImagePlanSuggestionView[]> {
    const res = (await marketingApi().content.images.planSuggest(projectId, input)) as IpcEnvelope<ImagePlanSuggestionView[]>
    if (!res?.ok) throw envelopeToError(res, 'AI 生成方案失败')
    return Array.isArray(res.data) ? res.data : []
  }

  /**
   * M3a：配图 Key 状态。
   * source=plugin 表示插件设置里单独填过；source=model 表示正在复用模型配置页的 ark- Key；
   * none 表示两处都没有（生成时会显式降级到 L3 提示词卡）。
   */
  async function getImageKeyStatus(): Promise<{
    configured: boolean
    source: 'plugin' | 'model' | 'none'
    available: boolean
    capability: {
      arkProvider: boolean
      provider: string
      model: string
      hasArkKey: boolean
    } | null
  }> {
    const res = (await marketingApi().content.images.keyStatus()) as IpcEnvelope<{
      configured: boolean
      source: 'plugin' | 'model' | 'none'
      available: boolean
      capability: { arkProvider: boolean; provider: string; model: string; hasArkKey: boolean } | null
    }>
    if (!res?.ok) throw envelopeToError(res, '读取配图 Key 状态失败')
    return {
      configured: res.data?.configured === true,
      source: res.data?.source === 'plugin' || res.data?.source === 'model' ? res.data.source : 'none',
      available: res.data?.available === true,
      capability: res.data?.capability ?? null
    }
  }

  /** M3a：保存单独的配图 Key（主进程只写 safeStorage，永不落配置/日志） */
  async function setImageKey(value: string): Promise<void> {
    const res = (await marketingApi().content.images.keySet(value)) as IpcEnvelope<unknown>
    if (!res?.ok) throw envelopeToError(res, '保存配图 Key 失败')
  }

  /** M3a：清除单独配置（清除后自动回落到模型配置里的 ark- Key） */
  async function clearImageKey(): Promise<void> {
    const res = (await marketingApi().content.images.keyClear()) as IpcEnvelope<unknown>
    if (!res?.ok) throw envelopeToError(res, '清除配图 Key 失败')
  }

  /** 存版本（老板改稿 source=user）；activate=true 同时写回正文 */
  async function saveContentVersion(
    projectId: string,
    id: string,
    input: { content: string; source?: string },
    options?: { activate?: boolean }
  ): Promise<ContentVersion> {
    contentsLoading.value = true
    error.value = null
    try {
      const res = (await marketingApi().content.saveVersion(projectId, id, input, options)) as IpcEnvelope<any>
      if (!res?.ok) throw envelopeToError(res, '保存版本失败')
      const item = toContentItem(res.data?.content)
      contents.value = sortContents(contents.value.map((c) => (c.id === item.id ? item : c)))
      return toContentVersion(res.data?.version)
    } catch (e) {
      error.value = messageOf(e, '保存版本失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    } finally {
      contentsLoading.value = false
    }
  }

  /**
   * 生成前等待网关就绪：OpenClaw 首次启动/维护（大库完整性检查、会话回填）可能持续数分钟，
   * 这段时间里直接发请求只会得到 OPENCLAW_NOT_READY / OPENCLAW_TIMEOUT，还会白建一条空草稿。
   * 这里复用 marketing:gateway:ensureReady（主进程单飞 + 10 分钟预算），就绪后再真正发起生成。
   * 返回 false = 用户点了「停止生成」（ensureReady 本身不可中断，但保证不再继续发生成请求）。
   */
  async function waitGatewayReady(): Promise<boolean> {
    gatewayWaitCancelled = false
    gatewayWaiting.value = true
    try {
      const res = (await marketingApi().gateway.ensureReady()) as IpcEnvelope<{ ready?: boolean }>
      if (!res?.ok) throw envelopeToError(res, 'OpenClaw 网关未就绪')
      if (res.data?.ready !== true) {
        throw new MarketingIpcError('OPENCLAW_NOT_READY', 'OpenClaw 网关未就绪，请稍后重试')
      }
      return !gatewayWaitCancelled
    } finally {
      gatewayWaiting.value = false
    }
  }

  /**
   * 发起一次生成（3 版供选）。返回后三路开始流式；若 await 期间切商家/停止（代际变了），
   * 结果丢弃并补发 abort，返回 null（同 05b 语义）。
   */
  async function generateContent(
    projectId: string,
    spec: ContentGenerateSpec
  ): Promise<ContentGenerateResult | null> {
    if (!projectId) throw new MarketingIpcError('VALIDATION_ERROR', '请先选择一个商家')
    const seq = ++contentCallSeq
    contentCurrentProjectId = projectId
    ensureContentSubscription()
    try {
      // 先等网关就绪，再创建草稿/发起三路流：避免「启动中必失败 + 留空草稿」
      const ready = await waitGatewayReady()
      if (!ready || seq !== contentCallSeq) return null
      const res = (await marketingApi().content.generate(projectId, spec)) as IpcEnvelope<any>
      if (seq !== contentCallSeq) {
        const staleId = String(res?.ok && res.data?.genTaskId ? res.data.genTaskId : '') || null
        if (res?.ok && staleId) {
          try {
            await marketingApi().content.abortGenerate(staleId, projectId)
          } catch {
            /* 尽力中止 */
          }
        }
        return null
      }
      if (!res?.ok) throw envelopeToError(res, '生成失败')
      const anglesRaw = Array.isArray(res.data?.angles) ? res.data.angles : []
      contentStreamIds = new Set(anglesRaw.map((a: any) => String(a?.streamId ?? '')))
      contentGen.value = {
        genTaskId: String(res.data?.genTaskId ?? ''),
        contentId: String(res.data?.contentId ?? ''),
        projectId,
        contentType: String(res.data?.contentType ?? 'post'),
        businessLine: res.data?.businessLine ?? null,
        platform: String(res.data?.platform ?? ''),
        topic: res.data?.topic ?? null,
        // 生成面板按生效场景切换摘要（非营销不显示商家资料/缺口）
        scene: String(res.data?.scene ?? 'marketing'),
        pack: (res.data?.pack ?? null) as AdvisorPackSummary | null,
        angles: anglesRaw.map((a: any) => ({
          streamId: String(a?.streamId ?? ''),
          angleKey: String(a?.angle?.key ?? ''),
          label: String(a?.angle?.label ?? ''),
          text: '',
          deliverable: null,
          streaming: true,
          done: false,
          aborted: false,
          errorCode: null,
          errorMessage: null
        }))
      }
      return {
        genTaskId: contentGen.value.genTaskId,
        contentId: contentGen.value.contentId,
        angles: contentGen.value.angles.map((a) => ({ streamId: a.streamId, key: a.angleKey, label: a.label })),
        pack: contentGen.value.pack,
        scene: contentGen.value.scene
      }
    } catch (e) {
      if (seq !== contentCallSeq) return null
      error.value = messageOf(e, '生成失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', error.value)
    }
  }

  /** 停止生成（两路定位）：先断上游再收尾 UI；幂等 */
  async function stopGenerate(): Promise<void> {
    // 还在等网关就绪：没有 genTaskId 可中止，但必须让等待结束后的续体不再发起生成
    if (gatewayWaiting.value) {
      gatewayWaitCancelled = true
      contentCallSeq += 1
      gatewayWaiting.value = false
      return
    }
    const gen = contentGen.value
    const id = gen?.genTaskId ?? null
    const pid = gen?.projectId ?? contentCurrentProjectId
    contentCallSeq += 1
    if (gen) {
      for (const a of gen.angles) {
        if (a.streaming) {
          a.streaming = false
          a.done = true
          a.aborted = true
        }
      }
    }
    if (!id && !pid) return
    try {
      await marketingApi().content.abortGenerate(id, pid)
    } catch {
      /* 中止失败不弹错：上游最迟空闲超时结束 */
    }
  }

  /** 清空生成面板（采纳完成/忽略/切商家）；推代际使在途 await 续体失效 */
  function clearGenerate(): void {
    contentCallSeq += 1
    // 对抗审查 P1-5：clearGenerate 常用于切商家/卸载；等待网关不能只靠 finally 复位，
    // 否则新页面会卡在「等待中」且按钮禁用（旧 wait 的 seq 已失效，永远不会真的开始）。
    gatewayWaitCancelled = true
    gatewayWaiting.value = false
    contentGen.value = null
    contentStreamIds = new Set()
  }

  // ── Hot Radar（Commit 11） ────────────────────────────────────────────────
  //
  // list 打开页即按时间差决定要不要采一轮（force=true 忽略时间差）；后台定时/唤醒在主进程，
  // 渲染端不直接起采集。refresh() 是全局「立即刷新」薄封装（不按 project 隔离）。
  const hotRadar = ref<HotRadarView | null>(null) as Ref<HotRadarView | null>
  const hotLoading = ref(false)
  const hotRefreshing = ref(false)
  const hotError = ref<string | null>(null)
  const hotScoring = ref(false)
  const hotScoreError = ref<string | null>(null)
  const hotSuggestion = ref<HotTodaySuggestion | null>(null)
  const hotScoreProgress = ref<{ scored: number; total: number; remaining: number } | null>(null)
  // v1.34：列表项「分析」正在评的那一条（同时只允许一条，防连点重复花钱）
  const hotScoringTopicId = ref<string | null>(null)
  // v1.35：真正的在途态（立即置位，只用于按钮 disabled），与「可见的分析中」分离：
  // 雷达页每次挂载都会自动调一次评分，无待评时后端毫秒级短路直接返回；若可见文案也立即置位，
  // 每次进页面都会闪一帧「AI 分析中」。可见态延迟 HOT_SCORE_VISIBLE_AFTER_MS 再亮，
  // 只在真跑模型（批量分析/网关等待）时出现。
  const hotScoreBusy = ref(false)
  // v1.34：采集排班（间隔 + 休眠窗）；全局设置，不随 project 清空
  const hotSettings = ref<HotScheduleSettings | null>(null)
  // C6：请求代际令牌。快速切商家 A→B 时，A 的迟到响应不得覆盖 B 的视图
  // （11 评分恒 null 暂无可见症状，12 上线即会「B 页显示 A 的相关度」）。
  let hotCallSeq = 0
  // Commit 12：评分续批循环的代际令牌（切商家/切平台/手动重评作废旧循环）
  let hotScoreSeq = 0
  let scoreInFlight: Promise<void> | null = null
  let scoreInFlightKey = ''
  /**
   * v1.35：当前置位 hotScoreBusy 的批次令牌。busy 的复位不能只看 hotScoreSeq——
   * analyzeHotTopic（单条分析）也会 ++hotScoreSeq，若旧批次按 seq 判定就永远不到复位，
   * 「重新分析前 5 / 采集设置」会永久禁用。只有真正置位过 busy 的那个批次有权复位。
   */
  let scoreBusyOwner = 0
  /** v1.35：自动评分延迟多久才把「AI 分析中」显示出来（后端短路通常 <1s，正常不进这段） */
  const HOT_SCORE_VISIBLE_AFTER_MS = 1000

  async function loadHotRadar(
    projectId: string,
    options?: { platform?: string | null; force?: boolean; skipCollect?: boolean; windowHours?: number }
  ): Promise<HotRadarView> {
    const seq = ++hotCallSeq
    hotLoading.value = true
    hotError.value = null
    try {
      const res = (await marketingApi().hot.list(projectId, options ?? {})) as IpcEnvelope<HotRadarView>
      if (!res?.ok) throw envelopeToError(res, '热点雷达加载失败')
      const view = toHotRadar(res.data)
      if (seq !== hotCallSeq) return view // 迟到响应：只返回给当时的调用方，不覆盖当前视图
      hotRadar.value = view
      // C4：listRadar 全源失败时信封仍是 ok（降级裸榜），采集错误藏在 lastError 里——
      // 不提到 hotError，UI 会一直停在「正在完成第一轮采集…」
      if (view.lastError) hotError.value = view.lastError
      return view
    } catch (e) {
      if (seq === hotCallSeq) hotError.value = messageOf(e, '热点雷达加载失败')
      throw e instanceof Error ? e : new MarketingIpcError('DB_ERROR', messageOf(e, '热点雷达加载失败'))
    } finally {
      if (seq === hotCallSeq) hotLoading.value = false
    }
  }

  async function refreshHot(): Promise<HotCollectStatus> {
    const seq = ++hotCallSeq
    hotRefreshing.value = true
    hotError.value = null
    try {
      const res = (await marketingApi().hot.refresh()) as IpcEnvelope<HotCollectStatus>
      if (!res?.ok) throw envelopeToError(res, '热点刷新失败')
      return res.data as HotCollectStatus
    } catch (e) {
      if (seq === hotCallSeq) hotError.value = messageOf(e, '热点刷新失败')
      throw e instanceof Error ? e : new MarketingIpcError('HOT_SOURCE_ERROR', messageOf(e, '热点刷新失败'))
    } finally {
      if (seq === hotCallSeq) hotRefreshing.value = false
    }
  }

  /**
   * Commit 12 / v1.34 / v1.35：AI 懒评分（单批）。
   * 进入雷达自动分析「平台名次前 5」（后端选批），不再循环续批；其余条目由列表项
   * 「分析」按钮逐条触发（analyzeHotTopic）。后端**只补「平台名次前 5」窗口里从未评分的条目**：
   * 窗口里都评过就零模型调用直接返回（含今日建议）——所以每次打开调一次也不花钱，也不会重复分析
   * 已分析过的内容，更不会为了把身后几百条余量评完而每次进页面都再烧一批模型。
   * 单批失败退让 3s 补试一次，再败才 hotScoreError 黄条、榜单照常浏览。
   * 自动评分同 project×平台 single-flight；手动重新分析（force）不复用、只重评前 5。
   */
  async function runHotScoring(
    projectId: string,
    platform: 'xiaohongshu' | 'douyin',
    // getWindowHours：每批重读一次时间窗——多批评分要跑几十秒，期间用户切 24h→7d，
    // 循环结束后若拿启动时的旧值重载榜单，会出现 tab 在新窗、数据却是旧窗（复审 2）
    options: { force?: boolean; getWindowHours?: () => number } = {}
  ): Promise<void> {
    const key = projectId + '|' + platform
    if (!options.force && scoreInFlight && scoreInFlightKey === key) return scoreInFlight
    const seq = ++hotScoreSeq
    const task = (async (): Promise<void> => {
      hotScoreBusy.value = true
      scoreBusyOwner = seq
      // force 是用户点按钮，立即给可见反馈；自动入口延迟 1s 才亮「AI 分析中」，
      // 无待评时后端短路通常 <1s，于是完全不出现「分析中」的空转提示。
      let visibleTimer: ReturnType<typeof setTimeout> | null = null
      if (options.force) {
        hotScoring.value = true
      } else {
        visibleTimer = setTimeout(() => {
          visibleTimer = null
          // 切平台/切商家会让 seq 前进，旧任务的定时器不得把新视角的文案点亮
          if (seq === hotScoreSeq) hotScoring.value = true
        }, HOT_SCORE_VISIBLE_AFTER_MS)
      }
      hotScoreError.value = null
      // 切平台后旧平台建议不得滞留（网关冷启动期间新平台首批未回，宁可不显示也不串台）
      hotSuggestion.value = null
      hotScoreProgress.value = null
      const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
      try {
        let res: IpcEnvelope<HotScoreBatchResult> | null = null
        // v1.34：进入雷达只自动分析「平台名次前 5」，不再循环续批；其余条目点列表项按钮逐条分析。
        // 后端无待评时零模型调用直接返回（含今日建议），每次打开调一次也不花钱。
        for (let attempt = 0; attempt < 2 && !res; attempt += 1) {
          try {
            const r = (await marketingApi().hot.score(
              projectId,
              platform,
              options.force ? { force: true } : {}
            )) as IpcEnvelope<HotScoreBatchResult>
            if (!r?.ok) throw envelopeToError(r, '热点 AI 分析失败')
            res = r
          } catch (e) {
            // 单批失败（真网实测多为网关空闲超时/未就绪）：退让 3s 补试一次；再败才显黄条，
            // 已落库分数不受影响，下次打开雷达 / 点条目仍可重试
            if (seq !== hotScoreSeq) return
            if (attempt >= 1) throw e
            await delay(3000)
            if (seq !== hotScoreSeq) return
          }
        }
        if (!res || seq !== hotScoreSeq) return
        hotSuggestion.value = toSuggestion(res.data.suggestion)
        hotScoreProgress.value = {
          scored: res.data.scored,
          total: res.data.total,
          remaining: res.data.remaining
        }
        // 分数已落库：skipCollect 重读榜单，分组/建议即时归位，不再触发采集。
        // scored=0（后端确认无待评）时榜单没有任何变化，跳过这一次全量重读，进页面更快。
        try {
          if (res.data.scored > 0) {
            await loadHotRadar(projectId, {
              platform,
              skipCollect: true,
              windowHours: options.getWindowHours ? options.getWindowHours() : undefined
            })
          }
        } catch {
          /* 榜单重载失败不杀评分：分数已落库，下次 reload/打开页自会带上 */
        }
      } catch (e) {
        if (seq === hotScoreSeq) {
          hotScoreError.value = messageOf(e, '热点 AI 分析失败，榜单照常浏览')
        }
      } finally {
        if (visibleTimer !== null) clearTimeout(visibleTimer)
        // 按「置位者」复位，而不是按全局 seq（analyzeHotTopic 会推进 seq，见 scoreBusyOwner 注释）
        if (scoreBusyOwner === seq) {
          hotScoring.value = false
          hotScoreBusy.value = false
        }
      }
    })()
    if (!options.force) {
      scoreInFlight = task
      scoreInFlightKey = key
      void task.finally(() => {
        if (scoreInFlight === task) {
          scoreInFlight = null
          scoreInFlightKey = ''
        }
      })
    }
    return task
  }

  /**
   * v1.34：列表项「分析 / 重新分析」——只评用户点的那一条（force 无视 TTL）。
   * 同时只允许一条在途；入口按钮由页面按 hotScoringTopicId 显示「分析中…」并禁用。
   */
  async function analyzeHotTopic(
    projectId: string,
    platform: 'xiaohongshu' | 'douyin',
    topicId: string,
    options: { getWindowHours?: () => number } = {}
  ): Promise<void> {
    if (!projectId || !topicId || hotScoringTopicId.value) return
    const seq = ++hotScoreSeq
    hotScoreError.value = null
    hotScoringTopicId.value = topicId
    try {
      const res = (await marketingApi().hot.score(projectId, platform, {
        topicId,
        force: true
      })) as IpcEnvelope<HotScoreBatchResult>
      if (!res?.ok) throw envelopeToError(res, '热点 AI 分析失败')
      if (seq !== hotScoreSeq) return
      hotSuggestion.value = toSuggestion(res.data.suggestion)
      hotScoreProgress.value = {
        scored: res.data.scored,
        total: res.data.total,
        remaining: res.data.remaining
      }
      // 分数已落库：skipCollect 重读榜单，分组/建议即时归位
      try {
        await loadHotRadar(projectId, {
          platform,
          skipCollect: true,
          windowHours: options.getWindowHours ? options.getWindowHours() : undefined
        })
      } catch {
        /* 榜单重载失败不杀单条分析：分数已落库，下次打开自会带上 */
      }
    } catch (e) {
      if (seq === hotScoreSeq) hotScoreError.value = messageOf(e, '热点 AI 分析失败，榜单照常浏览')
    } finally {
      // 不按 seq 判定清空：切平台/切商家的批量评分会让 seq 前进，但这条的「分析中…」状态
      // 仍挂在当前列表项上，必须按时清掉，否则条目按钮永远卡在「分析中…」
      if (hotScoringTopicId.value === topicId) hotScoringTopicId.value = null
    }
  }

  /** v1.34：读取采集排班（失败不清空旧值，返回 null 让页面用默认 1 小时/不休眠） */
  async function loadHotSettings(): Promise<HotScheduleSettings | null> {
    try {
      const res = (await marketingApi().hot.settings()) as IpcEnvelope<HotScheduleSettings>
      if (!res?.ok) throw envelopeToError(res, '读取采集设置失败')
      hotSettings.value = res.data
      return res.data
    } catch {
      return hotSettings.value
    }
  }

  /** v1.34：保存采集排班（后端归一化夹紧后回传；保存后下次 tick 即生效，无需重启） */
  async function saveHotSettings(input: HotScheduleSettings): Promise<HotScheduleSettings> {
    const res = (await marketingApi().hot.saveSettings(input)) as IpcEnvelope<HotScheduleSettings>
    if (!res?.ok) throw envelopeToError(res, '保存采集设置失败')
    hotSettings.value = res.data
    return res.data
  }

  /** 切商家/离开页面时清掉旧视图，防串 */
  function clearHot(): void {
    hotCallSeq += 1
    hotScoreSeq += 1
    hotRadar.value = null
    hotError.value = null
    hotScoring.value = false
    hotScoreBusy.value = false
    hotScoreError.value = null
    hotSuggestion.value = null
    hotScoreProgress.value = null
    hotScoringTopicId.value = null
    scoreInFlight = null
    scoreInFlightKey = ''
  }

  return {
    projects,
    currentProjectId,
    currentProject,
    loading,
    error,
    load,
    create,
    rename,
    remove,
    select,
    business,
    businessLoading,
    completeness,
    loadBusiness,
    saveBusiness,
    watchlist,
    watchlistLoading,
    loadWatchlist,
    addWatch,
    removeWatch,
    setWatchEnabled,
    knowledge,
    knowledgeLoading,
    knowledgeCompleteness,
    overallCompleteness,
    loadKnowledge,
    knowledgeAnalysis,
    knowledgeAnalysisLoading,
    knowledgeAnalysisPending,
    knowledgePriceConflict,
    loadKnowledgeAnalysis,
    analyzeKnowledge,
    analyzeKnowledgeBatch,
    checkPriceConflicts,
    importKnowledge,
    removeKnowledge,
    searchKnowledge,
    // AI Advisor（Commit 08）
    advisorMessages,
    advisorStreaming,
    advisorElapsedSeconds,
    advisorPack,
    advisorError,
    advisorPlatform,
    advisorCandidates,
    advisorCandidatesLoading,
    askAdvisor,
    stopAdvisor,
    clearAdvisor,
    loadWatchCandidates,
    clearWatchCandidates,
    disposeAdvisor,
    // 扫描件/图片 AI 识别（Commit 05b）
    scanTask,
    scanStreaming,
    scanText,
    scanCleanText,
    scanAborted,
    scanPriceSuspected,
    scanErrorCode,
    scanErrorReason,
    scanErrorMessage,
    recognizeScan,
    stopRecognize,
    clearScanError: scanResetError,
    clearScan,
    commitRecognized,
    disposeScan,
    // Content Center（Commit 09）
    contents,
    contentsLoading,
    contentGen,
    contentGenStreaming,
    /** 生成前正在等待 OpenClaw 就绪（首次启动/维护可能数分钟） */
    gatewayWaiting,
    loadContents,
    createContent,
    updateContent,
    removeContent,
    loadContentVersions,
    // F1：生成记录（列表/失败原因/重试依据）
    loadContentRuns,
    // M3a：配图（生成 + 读回 dataURL）
    generateImages,
    readImageAsset,
    listContentImages,
    // P1：本地风格库 + 参考图学风格 + AI 方案建议
    listLearnedImageStyles,
    saveLearnedImageStyle,
    removeLearnedImageStyle,
    getImageStyleLock,
    setImageStyleLock,
    learnImageStyle,
    suggestImagePlans,
    evaluateImageQuality,
    exportImagePackage,
    // M3a：配图 Key 设置入口（状态只回来源）
    getImageKeyStatus,
    setImageKey,
    clearImageKey,
    saveContentVersion,
    generateContent,
    stopGenerate,
    clearGenerate,
    disposeContent,
    // Hot Radar（Commit 11）
    hotRadar,
    hotLoading,
    hotRefreshing,
    hotError,
    loadHotRadar,
    refreshHot,
    // Commit 12：AI 懒评分 + 今日建议
    hotScoring,
    hotScoreBusy,
    hotScoreError,
    hotSuggestion,
    hotScoreProgress,
    runHotScoring,
    // v1.34：条目级分析 + 采集排班设置
    hotScoringTopicId,
    analyzeHotTopic,
    hotSettings,
    loadHotSettings,
    saveHotSettings,
    clearHot
  }
})
