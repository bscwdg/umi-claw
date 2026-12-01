// hotScoreManager.ts —— 热点 AI 商家匹配（PLAN-2.0.md Commit 12）
//
// 契约（§七 Commit 12 / v1.8-v1.12 热点口径 / §五 marketing:hot:score / 硬规则 8、9、10）：
//   - **懒评分、按 Project × 发布平台缓存**：只对当前 project + platform 近 7 天在榜的
//     board 热点评分，结果落 project_hot_topics（02 已建表，12 不加列）；同一热点两平台
//     各一行（平台适配度必须分别判，防抖音源热点在小红书虚高适配）。
//   - **默认只分析平台名次前 5（v1.34 用户拍板）**：进入雷达自动分析名次最靠前的 5 个事件；
//     `limit` 可显式指定（默认 5，上限 batchSize=30）；`topicId` 用于列表项「分析」按钮只评单条。
//   - **自动入口只补「平台名次前 limit 窗口」里从未评分的条目（v1.35 用户口径）**：雷达页每次挂载
//     都会调本通道，所以不能按 24h TTL 自动重评已有分数，也不能为了把身后几百条余量评完而每次进页面
//     都再烧一批模型。用户要求「内容没更新且已分析过就不再分析」：非 force 且未显式 limit 时只看
//     名次前 `limit` 的窗口，窗口里都评过就零模型调用短路；窗口外余量由列表项「分析」按钮手动补。
//     已有分数只在手动「重新分析前 5」（force）或单条「重新分析」时刷新。
//     remaining 按落库后仍无分数的条数重算，供 UI 显示「还有 N 条未分析，可点条目分析」。
//   - **AI 聚类只送本次入选行**：不把整榜 500+ 条一次性送非流式 chat——真网实测 95–119s
//     撞 120s 请求超时，是全量评分永远起不来的根因（v1.34 修复）。
//   - 热点表与 Context Pack 按 pid|平台 短 TTL（60s）缓存，重试/单条分析复用不重建 Pack。
//   - **部分失败容错**：模型一次返回里个别条目坏，成功条目照常落库、坏条目留下批重试；
//     **整次调用失败**（Gateway 错误 / 整包 JSON 不可解析 / 全条目非法）直接抛错信封，
//     渲染端降级为裸榜（未评分热点照常浏览，不阻塞 11 的任何功能）。
//   - **事实护栏**：评分只能依据 Context Pack 里的商家资料，资料没有的关联宁给低分并在
//     reason 写「资料不足」；热点情报永不自动入知识库（v1.9），本模块也不写评分外的表。
//   - **不 import electron、不发裸 HTTP**：出站一律走注入的 07 GatewayClient
//     （**走 SSE 但逐帧拼完整 JSON**——30 个事件/批的输出量大，非流式有 120s 整体超时，
//     真网实测会整批超时导致续批永不启动；流式只有 chunk 间空闲超时，模型边写边保活），
//     DB 一律走 Worker（硬规则 8）。评分用独立会话键，不进 Advisor 的 sticky 对话历史。
//   - 与 11 的边界：hotManager 管采集/读榜（不碰 AI），本模块只评分/写缓存；listRadar
//     的 LEFT 关联会自动读到这里写的分数，渲染端评分后 skipCollect 重读即可看到分组。

import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import { extractJsonArray, extractJsonObject } from './jsonExtract'
import { randomUUID } from 'node:crypto'
import type { MarketingDatabase } from './database'
import type { ContextEngine, Platform } from './contextEngine'
import { renderContextPackText } from './contextEngine'
import { PLATFORM_LABELS, renderPackRuleSection } from './platformRules'
import type { GatewayStreamDelta } from '../../../plugin-sdk/src/official-gateway'
import type { GatewayClient, GatewayChatMessage } from '../../../plugin-sdk/src/official-gateway'
import type { HotTopicRow } from './hotManager'
import type { HotEventClusterer } from './hotEventClusterer'
import { listAllRows, compareHeatRank, compareRankHeat } from './hotShared'

// ── 常量（v1.8/v1.9/v1.11 钉死） ──────────────────────────────────────────────

/** 单次模型调用最多评分事件数（v1.8：≤30 条/次；AI 聚类后同事件多平台只算一个事件） */
export const SCORE_BATCH_SIZE = 30
/**
 * 默认每次只分析「平台名次最靠前的 5 个事件」（v1.34 用户拍板）：
 * 进入雷达自动分析前 5，其余条目不自动分析，点列表项「分析」按钮逐条触发；
 * 「重新分析」也只重评前 5。
 */
export const DEFAULT_SCORE_LIMIT = 5
/** 评分候选窗：仅评近 7 天在榜（v1.8），与雷达展示窗（24h/3d/7d 可切）相互独立 */
export const SCORE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** 今日建议只从雷达 24h 窗口里挑（当天建议必须还在榜） */
export const SUGGESTION_WINDOW_MS = 24 * 60 * 60 * 1000
/** 热点表/Context Pack 短缓存 TTL：一轮续批（秒级~分钟级）内复用，到期重读重建 */
const SCORE_CACHE_TTL_MS = 60 * 1000
/** 三档阈值（v1.11：双门槛，防高相关低适配误推） */
export const TIER_HOT_MIN = 70
export const TIER_WATCH_MIN = 40
/** 模型文本字段入库长度上限（防脏输出超长） */
const REASON_MAX_CHARS = 200
const ANGLE_MAX_CHARS = 300
const ADVICE_MAX_CHARS = 300
/**
 * prompt 格式样例里的三段占位文案（buildMessages 与下面的「样例回声」防护共用一份，防改样例后防护失效）。
 * 模型偶尔把样例原样回声当答案——三段占位同时出现即判样例回声，不落库（否则样例分 82/75 会被静默写库）。
 */
const SAMPLE_REASON = '30字内依据'
const SAMPLE_ANGLE = '25字内角度含形式'
const SAMPLE_ADVICE = '15字内时机'

// ── 类型 ─────────────────────────────────────────────────────────────────────

export interface HotScoreRow {
  project_id: string
  topic_id: string
  platform: string
  match_score: number | null
  platform_fit: number | null
  reason: string | null
  content_angle: string | null
  lifecycle_advice: string | null
  scored_at: number
}

/** marketing:hot:score 单批结果 */
export interface HotScoreBatchResult {
  /** 本批实际落库条数 */
  scored: number
  /** 模型返回但被本地校验丢弃的条目数（留下批重试） */
  failed: number
  /** 近 7 天在榜的候选总数 */
  total: number
  /** 本批之后仍无分数（从未分析/模型漏回）条数；0 = 这个 project×平台已评完 */
  remaining: number
  /** 本次是否强制重评 */
  forced: boolean
  /** 评分后即时计算的「今日建议」（无合格推荐时为 null） */
  suggestion: HotTodaySuggestion | null
}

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

export interface HotScoreManagerOptions {
  database: MarketingDatabase
  contextEngine: Pick<ContextEngine, 'buildContextPack'>
  /** 评分必须走 SSE；ensureReady 可选（注入后调用前先等网关就绪） */
  gateway: Pick<GatewayClient, 'createChatStream'> & Partial<Pick<GatewayClient, 'ensureReady'>>
  /** AI 跨源同事件聚类（可选；注入后按事件只评一次） */
  clusterer?: Pick<HotEventClusterer, 'cluster'>
  logger?: (message: string) => void
  now?: () => number
  batchSize?: number
  scoreWindowMs?: number
  /** 热点表/Context Pack 缓存 TTL（默认 60s）；显式 0 关闭（冻结时钟的测试用） */
  cacheTtlMs?: number
  /** phase 3：资料分析出的关键词（用于选题匹配提示；可选，未注入时评分不受影响） */
  analysisKeywords?: (projectId: string, limit?: number) => Promise<string[]>
}

interface ScoredTopic extends HotTopicRow {
  score: HotScoreRow | null
}

/** pid|平台 维度的短缓存：续批期间热点表与 Context Pack 只取/建一次（复审 7） */
interface HotScoreCacheEntry {
  at: number
  topics: HotTopicRow[]
  pack: Awaited<ReturnType<ContextEngine['buildContextPack']>> | null
}

// ── 纯函数（可单测/静态断言） ─────────────────────────────────────────────────

/** v1.11 四档：hot 双门槛 / watch 任一 40-69 / skip 均 <40 / null=待分析 */
export type HotTier = 'hot' | 'watch' | 'skip' | 'pending'
export function scoreTier(match: number | null | undefined, fit: number | null | undefined): HotTier {
  if (typeof match !== 'number' || typeof fit !== 'number') return 'pending'
  if (match >= TIER_HOT_MIN && fit >= TIER_HOT_MIN) return 'hot'
  if (match < TIER_WATCH_MIN && fit < TIER_WATCH_MIN) return 'skip'
  return 'watch'
}

/** 0-100 整数化；越界/非数/NaN 一律 null（调用方据此丢弃该条） */
export function coerceScore(value: unknown): number | null {
  if (typeof value === 'string' && value.trim()) value = Number(value)
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const v = Math.round(value)
  if (v < 0 || v > 100) return null
  return v
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (!v) return null
  return v.length > max ? v.slice(0, max) : v
}

/**
 * 从模型输出抽 JSON 数组文本（裸数组 / markdown 围栏 / 解释文字里夹数组均可）。
 * 实现收在 jsonExtract.ts：平衡扫描，解释文字里带方括号也不会切错（与 08/09 同口径）。
 */
export { extractJsonArray } from './jsonExtract'

interface ParsedScoreItem {
  idx: number
  match: number
  fit: number
  reason: string | null
  angle: string | null
  advice: string | null
}

/** 逐条解析+校验（数组路径与单条兜底共用）；坏条目计入 failed，成功条目映射到候选下标 */
function collectScoreItems(entries: unknown[], batchSize: number): { items: ParsedScoreItem[]; failed: number } {
  const items: ParsedScoreItem[] = []
  const seen = new Set<number>()
  let failed = 0
  for (const entry of entries) {
    const obj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null
    const idx = coerceScore(obj?.idx)
    if (idx === null || idx < 0 || idx >= batchSize || seen.has(idx)) {
      failed += 1
      continue
    }
    const match = coerceScore(obj?.match_score)
    const fit = coerceScore(obj?.platform_fit)
    if (match === null || fit === null) {
      failed += 1
      continue
    }
    seen.add(idx)
    const reason = cleanText(obj?.reason, REASON_MAX_CHARS)
    const angle = cleanText(obj?.content_angle, ANGLE_MAX_CHARS)
    const advice = cleanText(obj?.lifecycle_advice, ADVICE_MAX_CHARS)
    // 回声 prompt 格式样例（样例分 82/75 + 三段占位文案）：当坏条目丢弃，不让样例分静默落库
    if (reason === SAMPLE_REASON && angle === SAMPLE_ANGLE && advice === SAMPLE_ADVICE) {
      failed += 1
      continue
    }
    items.push({ idx, match, fit, reason, angle, advice })
  }
  return { items, failed }
}

/**
 * v1.36 兜底：**单条批次**（batchSize===1）模型没给出可解析数组时，按「只有一条的数组」收下。
 * 真网实证（2026-12-01 17:52–17:54 hot-score 会话，4 次单条评分）：3 次失败 = 2 次裸对象
 * `{"idx":0,...}`（17:53:11 / 17:54:09）+ 1 次**截断数组** `[{"idx":0,...}`（17:52:59，缺 `]`）；
 * 第 4 次（17:54:22）回完整数组才落库。旧解析只认数组 → 整批判 score-unparsable → 分数永不落库
 * → 下次进雷达同一条再评一次（用户看到的「每次点进去都在 AI 分析中」）。
 * 收紧边界（宁可整批失败重试，也不静默错）：
 *   - 只对单条批次生效：多条批次模型漏写数组时摘第一个对象会让其余条目静默漏评（failed 计 0）；
 *   - 整段输出（剥围栏 + trim）必须恰是「该对象」或「`[` + 该对象」（截断数组）；
 *   - 夹解释文字 / 回声 prompt 格式样例（见 collectScoreItems 的占位文案判据）/ 无 `idx` 的对象，
 *     一律仍判 score-unparsable，由调用方整批失败重试。
 */
function parseSingleScoreObject(raw: string, batchSize: number): { items: ParsedScoreItem[]; failed: number } | null {
  if (batchSize !== 1) return null
  const objectText = extractJsonObject(raw)
  if (!objectText) return null
  const cleaned = String(raw ?? '').replace(/```(?:json)?/gi, '').trim()
  // 只认「整段输出就是对象本身」或「截断的单条数组」（真网流被截断时是 `[{...}`，缺 `]`）；
  // 夹解释文字/回声样例+解释的文字不会被收，避免把样例分数当成答案写进库。
  if (cleaned !== objectText && cleaned !== '[' + objectText) return null
  let obj: unknown
  try {
    obj = JSON.parse(objectText)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (!('idx' in (obj as Record<string, unknown>))) return null
  const single = collectScoreItems([obj], batchSize)
  return single.items.length ? single : null
}

/**
 * 解析+校验一批模型评分。成功条目映射到候选下标；坏条目（idx 越界/重复/分数非法/样例回声）
 * 计入 failed 丢弃，留下批重试；数组整体不可解析抛 VALIDATION_ERROR（整次失败）。
 * 数组抽不到 / 数组不可解析 / 数组里一条可用都没有时，才退回「单条裸对象/截断数组」兜底（仅单条批次，见上）。
 */
export function parseScoreItems(raw: string, batchSize: number): { items: ParsedScoreItem[]; failed: number } {
  const jsonText = extractJsonArray(raw)
  if (!jsonText) {
    const single = parseSingleScoreObject(raw, batchSize)
    if (single) return single
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '热点评分返回不是 JSON 数组', { reason: 'score-unparsable' })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    const single = parseSingleScoreObject(raw, batchSize)
    if (single) return single
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '热点评分 JSON 解析失败', { reason: 'score-unparsable' })
  }
  if (!Array.isArray(parsed)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '热点评分返回不是数组', { reason: 'score-unparsable' })
  }
  const result = collectScoreItems(parsed, batchSize)
  // 数组文本能解析但一条可用都没有：可能是模型回裸对象、而 reason 文本里恰好带方括号
  // （如「见[0]」）被 extractJsonArray 当成数组切走了——此时同样退回裸对象兜底。
  if (!result.items.length) {
    const single = parseSingleScoreObject(raw, batchSize)
    if (single) return single
  }
  return result
}

/** 跟发时机：优先用模型给的 lifecycle_advice，缺失时按本地生命周期阶段兜底 */
export function timingFor(lifecycleAdvice: string | null, lifecycle: string | null): string {
  if (lifecycleAdvice) return lifecycleAdvice
  switch (lifecycle) {
    case 'breaking':
    case 'rising':
      return '热度正在上升，建议 24 小时内跟发'
    case 'peak':
      return '正在高热在榜，越早跟发越好'
    case 'new':
      return '刚上榜，可先发轻量内容试水'
    case 'long_tail':
      return '热度已在回落，如要跟请尽快'
    default:
      return '结合商家排期尽快跟进'
  }
}

/**
 * 今日建议：24h 窗口内 hot 档（双 ≥70）取 (match+fit) 最高，平分看 heat/rank；
 * 没有合格推荐返回 null（v1.12：宁缺毋滥，不硬凑）。纯函数。
 */
export function pickTodaySuggestion(topics: ScoredTopic[], now: number, windowMs = SUGGESTION_WINDOW_MS): HotTodaySuggestion | null {
  const since = now - windowMs
  const eligible = topics.filter(
    (t) =>
      t.origin !== 'calendar' &&
      Number(t.last_seen_at) >= since &&
      scoreTier(t.score?.match_score ?? null, t.score?.platform_fit ?? null) === 'hot'
  )
  if (!eligible.length) return null
  eligible.sort((a, b) => {
    const sa = (a.score?.match_score ?? 0) + (a.score?.platform_fit ?? 0)
    const sb = (b.score?.match_score ?? 0) + (b.score?.platform_fit ?? 0)
    if (sa !== sb) return sb - sa
    // 平分兜底与采集雷达/选批共用 compareHeatRank（复审 8：排序口径只留 hotShared 一份）
    return compareHeatRank(a, b)
  })
  const picked = eligible[0]
  return {
    topicId: picked.id,
    title: picked.title,
    sourcePlatform: picked.source_platform,
    url: picked.url,
    lifecycle: picked.lifecycle,
    matchScore: picked.score?.match_score ?? 0,
    platformFit: picked.score?.platform_fit ?? 0,
    reason: picked.score?.reason || '与商家业务高度相关，且适配当前发布平台',
    timing: timingFor(picked.score?.lifecycle_advice ?? null, picked.lifecycle)
  }
}

const SOURCE_LABELS: Record<string, string> = {
  toutiao: '头条',
  bilibili: 'B站',
  douyin: '抖音',
  weibo: '微博',
  zhihu: '知乎',
  baidu: '百度',
  kuaishou: '快手',
  calendar: '节点日历'
}
const LIFECYCLE_LABELS: Record<string, string> = {
  new: '新上榜',
  rising: '上升中',
  breaking: '爆发',
  peak: '高热',
  long_tail: '降温'
}
function sourceLabelOf(platform: string): string {
  if (SOURCE_LABELS[platform]) return SOURCE_LABELS[platform]
  if (platform.indexOf('dailyhot:') === 0) return '聚合·' + platform.slice('dailyhot:'.length)
  return platform
}

function formatHeat(heat: number): string {
  if (heat >= 100000000) return (heat / 100000000).toFixed(1) + '亿'
  if (heat >= 10000) return (heat / 10000).toFixed(1) + '万'
  return String(heat)
}

/** 评分事件组：同一事件跨平台多行只送一个代表去评，分数回写全部成员 */
interface ScoreEventGroup {
  key: string
  members: ScoredTopic[]
  rep: ScoredTopic
}

function groupScoredTopics(topics: ScoredTopic[], eventKeys: Map<string, string> | null): ScoreEventGroup[] {
  const map = new Map<string, ScoredTopic[]>()
  for (const topic of topics) {
    const key = eventKeys?.get(topic.id) || 'row:' + topic.id
    const list = map.get(key)
    if (list) list.push(topic)
    else map.set(key, [topic])
  }
  const groups: ScoreEventGroup[] = []
  for (const [key, members] of map) {
    members.sort(compareHeatRank)
    groups.push({ key, members, rep: members[0] })
  }
  // v1.34：选批按平台名次（compareRankHeat），提示词里的编号顺序与「前 5」口径一致
  groups.sort((a, b) => compareRankHeat(a.rep, b.rep))
  return groups
}

// ── Manager ──────────────────────────────────────────────────────────────────

export class HotScoreManager {
  private readonly database: MarketingDatabase
  private readonly contextEngine: Pick<ContextEngine, 'buildContextPack'>
  private readonly gateway: HotScoreManagerOptions['gateway']
  private readonly clusterer?: Pick<HotEventClusterer, 'cluster'>
  private readonly logger?: (message: string) => void
  private readonly now: () => number
  private readonly batchSize: number
  private readonly scoreWindowMs: number
  private readonly cacheTtlMs: number
  /** phase 3：资料分析关键词（可选，主进程可后置注入） */
  private analysisKeywords?: (projectId: string, limit?: number) => Promise<string[]>
  private readonly packCaches = new Map<string, HotScoreCacheEntry>()

  constructor(options: HotScoreManagerOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotScoreManager 需要注入式依赖配置')
    }
    if (!options.database || typeof options.database.request !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotScoreManager 缺少依赖: database')
    }
    if (!options.contextEngine || typeof options.contextEngine.buildContextPack !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotScoreManager 缺少依赖: contextEngine（06）')
    }
    if (!options.gateway || typeof options.gateway.createChatStream !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotScoreManager 缺少依赖: gateway（07 createChatStream）')
    }
    this.database = options.database
    this.contextEngine = options.contextEngine
    this.gateway = options.gateway
    this.clusterer = options.clusterer
    this.logger = options.logger
    const batch = Number(options.batchSize ?? SCORE_BATCH_SIZE)
    this.batchSize = Number.isFinite(batch) && batch > 0 && batch <= 100 ? Math.trunc(batch) : SCORE_BATCH_SIZE
    this.scoreWindowMs = Number(options.scoreWindowMs) > 0 ? Number(options.scoreWindowMs) : SCORE_WINDOW_MS
    // 显式 0 = 关闭缓存；缺省 60s（一轮续批内复用，热点每小时才采一轮，60s 内不会漏新热点）
    this.cacheTtlMs =
      options.cacheTtlMs === undefined ? SCORE_CACHE_TTL_MS : Math.max(0, Number(options.cacheTtlMs) || 0)
    this.now = options.now ?? (() => Date.now())
    this.analysisKeywords = options.analysisKeywords
  }

  private log(message: string): void {
    this.logger?.('[hot-score] ' + message)
  }

  /**
   * 调用分析前先等网关就绪：冷启动/重启期直接 createChatStream 会整批失败。
   * 未注入 ensureReady 的测试/旧装配保持原行为；注入后等待最多 readyTimeoutMs，
   * 超时/未就绪把错误原样抛给渲染端（黄条 + 下次续批判定），不在网关没好时硬调。
   */
  private async ensureGatewayReady(): Promise<void> {
    const ensureReady = this.gateway.ensureReady
    if (typeof ensureReady !== 'function') return
    const status = await ensureReady()
    if (!status || status.ready !== true) {
      throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, 'OpenClaw 网关未就绪，热点分析已等待超时', {
        reason: 'gateway-not-ready'
      })
    }
  }

  /**
   * 评一批（默认平台名次前 5 个事件；≤batchSize）。
   * - 自动入口（force=false 且未传 limit）：只看平台名次前 limit 的窗口，只补窗口里从未评分的条目；
   *   窗口里都评过 → 零模型调用短路（「内容没更新且已分析过就不再分析」）；
   * - 显式 limit：批量补评入口，从全部未评分条目里取名次最前的 limit 个；
   * - force=true：无视已有分数，重评平台名次前 limit 个（「重新分析」= 只重评前 5）；
   * - topicId：只重评这一个热点（列表项「分析/重新分析」按钮，点谁评谁）；
   * - 无待评条目时不调模型（零成本），只回当前今日建议。
   * 整次失败（网关/JSON 不可解析/全条目非法）直接抛错信封；个别坏条目只计 failed。
   */
  async scoreBatch(
    projectId: string,
    platformInput: string,
    options: { force?: boolean; limit?: number; topicId?: string | null } = {}
  ): Promise<HotScoreBatchResult> {
    const pid = typeof projectId === 'string' ? projectId.trim() : ''
    if (!pid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'scoreBatch 需要 projectId', { field: 'projectId' })
    const platform = this.normalizePlatform(platformInput)
    const force = options.force === true
    const singleTopicId =
      typeof options.topicId === 'string' && options.topicId.trim() ? options.topicId.trim() : null
    const limit = this.normalizeLimit(options.limit)
    const now = this.now()

    const cacheKey = pid + '|' + platform

    // 复审 7：热点表 + Context Pack 按 pid|平台短 TTL 复用（打开一次雷达最多 20 批，
    // 旧实现每批两次全表扫 + 每批重建 Pack）。project_hot_topics 仍每批重读——表小，
    // 且必须拿到本进程刚落库的新鲜评分来判定 stale。
    let cacheEntry = this.cacheTtlMs > 0 ? this.packCaches.get(cacheKey) : undefined
    if (!cacheEntry || now - cacheEntry.at >= this.cacheTtlMs) {
      cacheEntry = {
        at: now,
        topics: await listAllRows<HotTopicRow>(this.database, 'hot_topics'),
        pack: null
      }
      this.packCaches.set(cacheKey, cacheEntry)
    }
    const since = now - this.scoreWindowMs
    // 只评榜单热点（origin=board）；日历节点是确定要跟的备稿节点，不花评分钱
    const candidates = (Array.isArray(cacheEntry.topics) ? cacheEntry.topics : []).filter(
      (t) => t.origin !== 'calendar' && Number(t.last_seen_at) >= since
    )
    const scoreRows = await listAllRows<HotScoreRow>(this.database, 'project_hot_topics', {
      project_id: pid,
      platform
    })
    const scoreByTopic = new Map<string, HotScoreRow>()
    for (const s of Array.isArray(scoreRows) ? scoreRows : []) scoreByTopic.set(s.topic_id, s)

    const scoredTopics: ScoredTopic[] = candidates.map((t) => ({ ...t, score: scoreByTopic.get(t.id) ?? null }))
    // 待评 = **从未有过评分**（score 为空）。不再把「超过 24h TTL」算待评：雷达页每次挂载都会自动调一次
    // 本通道，按 TTL 自动重评会让「内容没更新且已分析过」的条目每天固定重烧一遍。已有分数的刷新只由
    // 用户显式操作触发（force「重新分析前 5」/ 单条「重新分析」）。
    const needsScore = (t: ScoredTopic): boolean => !t.score
    const total = scoredTopics.length
    const pendingTopics = scoredTopics.filter(needsScore)
    // v1.35：自动入口（无 force / 无显式 limit / 无 topicId）只盯「平台名次前 limit」这一个窗口。
    // 窗口里都评过就零调用短路——不再为了把身后几百条余量评完而每次进雷达都再烧一批模型；
    // 显式 limit 是批量补评入口（自动化/测试用），保留原来的「从全部未评分条目里选」语义。
    const autoEntry = !force && !singleTopicId && options.limit === undefined
    const autoWindow = autoEntry ? [...scoredTopics].sort(compareRankHeat).slice(0, limit) : scoredTopics
    // 非 force 且待评窗口已评完：零模型调用短路（含今日建议）；单条手动分析不短路——点谁评谁
    if (!force && !singleTopicId && !autoWindow.some(needsScore)) {
      return {
        scored: 0,
        failed: 0,
        total,
        remaining: pendingTopics.length,
        forced: force,
        suggestion: pickTodaySuggestion(scoredTopics, now)
      }
    }

    // 先等网关就绪再调用任何分析（聚类/评分都算）；未就绪时抛给渲染端重试，不硬调
    await this.ensureGatewayReady()

    // v1.34/v1.35 选批（用户拍板「按平台名次取前 5」）：
    //   自动：只取名次前 limit 窗口里尚未评过的条目（窗口外余量留给条目按钮手动补）；
    //   force：从全部候选里取前 limit 个重评；topicId：只评这一条（列表项按钮）；
    //   显式 limit：批量补评，从全部未评分条目里取名次最前的 limit 个。
    let batchGroups: ScoreEventGroup[]
    if (singleTopicId) {
      const row = scoredTopics.find((t) => t.id === singleTopicId)
      if (!row) {
        throw new AppError(ERROR_CODES.NOT_FOUND, '热点不存在或已落榜: ' + singleTopicId, { topicId: singleTopicId })
      }
      // 单条手动分析不跑聚类（1 条不需要分组，也避免先花一次聚类调用）
      batchGroups = [{ key: 'row:' + row.id, members: [row], rep: row }]
    } else {
      const pool = force ? scoredTopics : autoEntry ? autoWindow.filter(needsScore) : pendingTopics
      const picked = [...pool].sort(compareRankHeat).slice(0, limit)
      if (!picked.length) {
        return {
          scored: 0,
          failed: 0,
          total,
          remaining: pendingTopics.length,
          forced: force,
          suggestion: pickTodaySuggestion(scoredTopics, now)
        }
      }
      // AI 语义聚类（同事件跨平台聚成一组）只送本次入选的 ≤limit 行：
      // 整榜 500+ 条一次送非流式 chat 会撞 120s 超时（真网实测 95–119s），评分永远起不来。
      let eventKeys: Map<string, string> | null = null
      if (this.clusterer && picked.length > 1) {
        try {
          eventKeys = await this.clusterer.cluster(picked)
        } catch (e) {
          // 网关未就绪/超时是「还没到调用分析的时候」，必须重抛让渲染端等待/重试，
          // 不能在网关刚挂掉时硬发 createChatStream；其余模型/解析错误才降级为单条评分。
          const code = (e as { code?: string })?.code
          if (code === ERROR_CODES.OPENCLAW_NOT_READY || code === ERROR_CODES.OPENCLAW_TIMEOUT) throw e
          this.log('AI 事件聚类失败，退回逐条评分：' + ((e as Error)?.message || e))
        }
      }
      // 模型输入是「事件代表行」；同一事件跨平台只送一次，分数回写全部成员（评分按事件只评一次）
      batchGroups = groupScoredTopics(picked, eventKeys).slice(0, this.batchSize)
    }
    const batch = batchGroups.map((group) => group.rep)

    let pack = cacheEntry.pack
    if (!pack) {
      pack = await this.contextEngine.buildContextPack(pid, { platform, task: 'hot-scoring' })
      cacheEntry.pack = pack
    }
    const analysisKeywords = this.analysisKeywords
      ? await this.analysisKeywords(pid, 20).catch(() => [])
      : []
    const messages = this.buildMessages(pack, platform, batch, analysisKeywords)

    // 走 SSE 拼完整 JSON（30 个事件输出量大，非流式 120s 整体超时在真网上会整批挂掉、续批永不启动；
    // 流式只有 chunk 空闲超时，模型边生成边保活）。独立会话键，不污染 Advisor 的 sticky 历史。
    // 整次失败（OPENCLAW_NOT_READY / 空闲超时 / 鉴权 / abort）由 iterator/result 原样抛出。
    const handle = this.gateway.createChatStream({
      projectId: pid,
      // 每批独立会话键：同 project×平台连续多批评分时，若同 key 会在网关侧排队/串上下文，
      // 实测第二批可等到空闲超时；评分是无状态结构化任务，一批一个 uuid
      conversationKey: 'hot-score-' + platform + '-' + randomUUID(),
      messages,
      temperature: 0.2
    })
    let streamText = ''
    // iterator 与 result 共享同一条流：先兜住迭代器错误（防 result 未被消费时泄漏
    // unhandled rejection），真错误统一由下面的 await handle.result 原样抛出
    try {
      for await (const delta of handle.iterator as AsyncIterable<GatewayStreamDelta>) {
        streamText += delta.delta
      }
    } catch {
      /* 以 result 的拒绝为准 */
    }
    const settled = await handle.result
    const parsed = parseScoreItems(settled.text || streamText, batch.length)
    if (!parsed.items.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '热点评分整批校验失败（无可用条目）', {
        reason: 'score-all-invalid',
        failed: parsed.failed
      })
    }

    // 复审 9：30 次串行 IPC 往返压成一排并发（client 多路复用；upsert 幂等且主键互不相同）。
    // 事件组内每个平台成员都写同一份分：UI 的 listRadar 聚合时能取到分数，remaining 也不会
    // 因「非代表行没落库」永远评不完。
    let scoredRows = 0
    await Promise.all(
      parsed.items.map(async (item) => {
        const group = batchGroups[item.idx]
        if (!group) return
        for (const topic of group.members) {
          const row: HotScoreRow = {
            project_id: pid,
            topic_id: topic.id,
            platform,
            match_score: item.match,
            platform_fit: item.fit,
            reason: item.reason,
            content_angle: item.angle,
            lifecycle_advice: item.advice,
            scored_at: now
          }
          await this.database.request('project_hot_topics.upsert', { data: row })
          scoreByTopic.set(topic.id, row)
          scoredRows += 1
        }
      })
    )

    const refreshed: ScoredTopic[] = scoredTopics.map((t) => ({ ...t, score: scoreByTopic.get(t.id) ?? null }))
    // 复审 3：remaining 在落库后按真实「仍无分数」重算。模型漏回/非法的条目仍无分，
    // 必须计入 remaining——否则渲染端 remaining<=0 提前 break，坏条目本会话永远停在「待分析」
    const remaining = refreshed.filter(needsScore).length
    this.log(
      'score project=' + pid + ' platform=' + platform +
      ' groups=' + parsed.items.length + ' rows=' + scoredRows + ' failed=' + parsed.failed +
      ' total=' + total + ' remaining=' + remaining +
      (force ? ' force' : '') + (singleTopicId ? ' topic=' + singleTopicId : ' limit=' + limit)
    )
    return {
      scored: scoredRows,
      failed: parsed.failed,
      total,
      remaining,
      forced: force,
      suggestion: pickTodaySuggestion(refreshed, now)
    }
  }

  private normalizePlatform(value: string): Platform {
    const v = typeof value === 'string' ? value.trim() : ''
    if (v !== 'xiaohongshu' && v !== 'douyin') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '不支持的发布平台: ' + String(value), { field: 'platform' })
    }
    return v
  }

  /** 单次评分条数：缺省 5；显式传入夹到 1..batchSize（防止 UI 误传 0 / 负数 / 超大值） */
  private normalizeLimit(value: unknown): number {
    const n = Number(value)
    const raw = Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULT_SCORE_LIMIT
    return Math.min(this.batchSize, Math.max(1, raw))
  }

  /** phase 3：主进程分析存储就绪后注入关键词提供方（不注入则 prompt 不变） */
  setAnalysisKeywords(provider: ((projectId: string, limit?: number) => Promise<string[]>) | null): void {
    this.analysisKeywords = provider ?? undefined
  }

  /** system=护栏+商家资料+平台规则；user=编号热点清单+严格 JSON 输出契约 */
  private buildMessages(
    pack: Awaited<ReturnType<ContextEngine['buildContextPack']>>,
    platform: Platform,
    batch: ScoredTopic[],
    analysisKeywords: string[] = []
  ): GatewayChatMessage[] {
    const system = [
      SCORE_GUARDRAILS,
      '',
      '——— 以下是这位商家的资料（评分唯一事实来源） ———',
      renderContextPackText(pack),
      ...(analysisKeywords.length
        ? ['', '商家资料关键词（资料分析产出，供选题匹配参考）：' + analysisKeywords.join('、')]
        : []),
      '',
      '本次评分的发布平台：' + PLATFORM_LABELS[platform] + '（platform_fit 必须按该平台的内容形态判）',
      renderPackRuleSection(platform, pack.platformRule)
    ].join('\n')

    const lines = batch.map((t, idx) => {
      const heat = typeof t.heat === 'number' ? formatHeat(t.heat) : '热度暂无'
      const stage = t.lifecycle ? LIFECYCLE_LABELS[t.lifecycle] ?? t.lifecycle : '未知'
      return (
        '[' + idx + '] 标题：' + t.title +
        ' ｜来源：' + sourceLabelOf(t.source_platform) +
        ' ｜热度：' + heat +
        ' ｜当前阶段：' + stage
      )
    })
    const user = [
      '请为下面 ' + batch.length + ' 条全网热点逐条评分。只输出 JSON 数组（不要 markdown 围栏、不要解释），',
      '即使只有 1 条，也必须用 [ ] 包成数组，不要只输出单个对象；',
      '同一事件跨平台已合并为一条（一条代表一个事件），按事件给出分数；',
      '每个输入热点恰好一项，idx 原样带回，格式：',
      '{"idx":0,"match_score":82,"platform_fit":75,"reason":"' + SAMPLE_REASON +
        '","content_angle":"' + SAMPLE_ANGLE + '","lifecycle_advice":"' + SAMPLE_ADVICE + '"}',
      '资料里没有依据的关联不要脑补，相关度宁给低分，reason 写明「资料不足」。',
      '',
      '热点列表：',
      ...lines
    ].join('\n')

    return [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]
  }

}

export function createHotScoreManager(options: HotScoreManagerOptions): HotScoreManager {
  return new HotScoreManager(options)
}

const SCORE_GUARDRAILS = [
  '你是本地生活商家的热点选题分析助手。任务：依据商家资料，为每条全网热点打两个分并给出选题建议。',
  '硬规则：',
  '1. match_score（商家相关度，0-100 整数）：热点与商家的行业、产品、客群、地域的相关程度。',
  '   只能依据下面给出的商家资料判断，资料中没有依据的关联一律视为不相关，严禁脑补商家不存在的业务/价格/承诺。',
  '2. platform_fit（平台适配度，0-100 整数）：该热点做成指定发布平台内容（小红书图文或抖音口播）的适配程度。',
  '3. reason：30 字内说明打分依据，必须引用商家资料中的具体事实（行业/产品/客群/地域/风格）；',
  '   资料不足以判断相关度时，分数给低并在 reason 开头写「资料不足」。',
  '4. content_angle：25 字内给具体切入角度，必须含内容形式（图文/口播/探店/教程/清单等）。',
  '5. lifecycle_advice：15 字内给跟发时机，结合热点当前阶段（新上榜/上升中/爆发/高热/降温）。',
  '6. 三个文本字段都使用中文，简短直接，不要承诺性文案，不要编造数据，不要输出多余字段。',
  '7. 只输出紧凑单行 JSON 数组（不要换行、不要空格美化），不要任何解释、前后缀或 markdown 围栏。'
].join('\n')
