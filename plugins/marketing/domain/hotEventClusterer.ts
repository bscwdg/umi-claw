// plugins/marketing/domain/hotEventClusterer.ts —— 跨源同事件 AI 聚类（展示 + 评分共用）
//
// 为什么单独一层：hotManager 仍保持「采集/读榜不碰 AI」；AI 聚类只在评分/显式分析时跑，
// 结果写 app_meta.hot.event_clusters（topic_id -> eventKey），hotManager 读这条映射做展示聚合，
// HotScoreManager 用同一份映射按事件只挑一个代表去评、再把分数写给同事件所有平台行。
//
// 先等网关就绪再调用：GatewayClient.ensureReady 未就绪会等待/拉起；失败或超时原样抛给上层，
// 不允许拿未就绪网关硬调（真网实测冷启动期直接 createChatStream 会整批失败）。
//
// 缓存：内存 + app_meta 双份，60 分钟内且覆盖当前热点时零模型调用；热点采集新增条目后
// 覆盖不全才重新聚一轮（约每小时一次）。

import { randomUUID } from 'node:crypto'
import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import type { GatewayClient, GatewayChatMessage } from '../../../plugin-sdk/src/official-gateway'
import type { MarketingDatabase } from './database'
import { extractJsonArray } from './jsonExtract'
import type { HotTopicRow } from './hotManager'
import { compareHeatRank, HOT_EVENT_CLUSTERS_META } from './hotShared'

/** 聚类的输入/输出契约（HotScoreManager 只依赖 cluster 方法，便于测试注入 fake） */
export interface HotEventClusterer {
  cluster(rows: HotTopicRow[]): Promise<Map<string, string> | null>
}

export interface HotEventClustererOptions {
  database: MarketingDatabase
  /** 只用 chat + ensureReady；不碰 stream/宿主内部。ensureReady 必须注入（禁止无门禁直调） */
  gateway: Pick<GatewayClient, 'chat' | 'ensureReady'>
  logger?: (message: string) => void
  now?: () => number
  cacheTtlMs?: number
}

interface ClusterMeta {
  updatedAt: number
  byTopic: Record<string, string>
}

// 与采集间隔（≥60min）对齐：一轮评分内不因 TTL 到期重复聚类；新热点每小时重聚一次即可
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000

const CLUSTER_SYSTEM = [
  '你是热点榜单编辑。把用户给的热点按「同一事件」分组：',
  '1) 同一事件在不同平台的不同标题，放进同一组；',
  '2) 不同事件不要合并；同一平台的多个条目不要合并到同一组；',
  '3) 宁可少合并，也不要把不相干的热点硬凑在一起。',
  '只输出 JSON 数组，每项是一个子数组，子数组里是编号。例：[[0,3],[1],[2]]。',
  '不要 markdown 围栏、不要解释。'
].join('\n')

/**
 * 解析模型返回的分组：只接受数字编号、越界/重复编号丢弃；解析失败返回 []（上层降级）。
 * 纯函数，验收可直接打真源码。
 */
export function parseEventGroups(raw: string, count: number): number[][] {
  const text = extractJsonArray(raw)
  if (!text || count <= 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const seen = new Set<number>()
  const groups: number[][] = []
  for (const entry of parsed) {
    if (!Array.isArray(entry)) continue
    const group: number[] = []
    for (const value of entry) {
      // 严格数字：null/true/空串被 Number() 强转会变成 0/1，导致第 0 条被误并组
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= count || seen.has(value)) {
        continue
      }
      seen.add(value)
      group.push(value)
    }
    if (group.length) groups.push(group)
  }
  return groups
}

/**
 * 把模型分组规整成 topic_id -> eventKey：
 * - 同一 AI 组内若出现同平台多条，按平台再拆（保持「同源去重已在采集阶段完成」的口径）；
 * - 没被模型提到的条目各自单条（不丢展示）。
 * 纯函数，eventKey 只在本轮/本映射内稳定（落盘后被 hotManager 复用）。
 */
export function normalizeEventGroups(rows: HotTopicRow[], groups: number[][]): Map<string, string> {
  const out = new Map<string, string>()
  let eventNo = 0
  for (const group of groups) {
    // 正常情况下一个 AI 组内每个平台最多一条；若模型把同平台多条塞进同组，
    // 先按「每个平台取一条」组成主事件，多出来的同平台条目各自单条，避免同源重复被并掉。
    const platforms = new Set<string>()
    const primary: HotTopicRow[] = []
    const overflow: HotTopicRow[] = []
    for (const idx of group) {
      const row = rows[idx]
      if (!row) continue
      if (platforms.has(row.source_platform)) {
        overflow.push(row)
        continue
      }
      platforms.add(row.source_platform)
      primary.push(row)
    }
    if (primary.length) {
      const key = 'ev:' + eventNo
      eventNo += 1
      for (const row of primary) out.set(row.id, key)
    }
    for (const row of overflow) {
      out.set(row.id, 'ev:' + eventNo)
      eventNo += 1
    }
  }
  for (const row of rows) {
    if (!out.has(row.id)) {
      out.set(row.id, 'ev:' + eventNo)
      eventNo += 1
    }
  }
  return out
}

class HotEventClustererImpl implements HotEventClusterer {
  private readonly database: MarketingDatabase
  private readonly gateway: HotEventClustererOptions['gateway']
  private readonly logger?: (message: string) => void
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private memoryCache: { at: number; byTopic: Map<string, string> } | null = null

  constructor(options: HotEventClustererOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotEventClusterer 需要注入式依赖配置')
    }
    if (!options.database || typeof options.database.metaGet !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotEventClusterer 缺少依赖: database')
    }
    if (!options.gateway || typeof options.gateway.chat !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotEventClusterer 缺少依赖: gateway.chat')
    }
    if (typeof options.gateway.ensureReady !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'HotEventClusterer 缺少依赖: gateway.ensureReady（禁止无就绪门禁直调）')
    }
    this.database = options.database
    this.gateway = options.gateway
    this.logger = options.logger
    this.now = options.now ?? (() => Date.now())
    this.cacheTtlMs = Number(options.cacheTtlMs) > 0 ? Number(options.cacheTtlMs) : DEFAULT_CACHE_TTL_MS
  }

  private log(message: string): void {
    this.logger?.('[hot-cluster] ' + message)
  }

  private async ensureReady(): Promise<void> {
    const status = await this.gateway.ensureReady()
    if (!status || status.ready !== true) {
      throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, 'OpenClaw 网关未就绪，热点分析已等待超时', {
        reason: 'gateway-not-ready'
      })
    }
  }

  private async readMeta(): Promise<{ at: number; byTopic: Map<string, string> } | null> {
    try {
      const raw = await this.database.metaGet(HOT_EVENT_CLUSTERS_META)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<ClusterMeta>
      const updatedAt = Number(parsed?.updatedAt)
      if (!Number.isFinite(updatedAt) || !parsed?.byTopic || typeof parsed.byTopic !== 'object') return null
      const byTopic = new Map<string, string>()
      for (const [id, key] of Object.entries(parsed.byTopic)) {
        if (typeof id === 'string' && typeof key === 'string' && id && key) byTopic.set(id, key)
      }
      return { at: updatedAt, byTopic }
    } catch (e) {
      this.log('读取聚类缓存失败（忽略）：' + ((e as Error)?.message || e))
      return null
    }
  }

  private async writeMeta(at: number, byTopic: Map<string, string>): Promise<void> {
    try {
      const payload: ClusterMeta = { updatedAt: at, byTopic: Object.fromEntries(byTopic) }
      await this.database.metaSet(HOT_EVENT_CLUSTERS_META, JSON.stringify(payload))
    } catch (e) {
      this.log('写聚类缓存失败（忽略）：' + ((e as Error)?.message || e))
    }
  }

  private covers(rows: HotTopicRow[], byTopic: Map<string, string>, at: number): boolean {
    if (!byTopic.size || this.now() - at >= this.cacheTtlMs) return false
    return rows.every((row) => byTopic.has(row.id))
  }

  private subset(rows: HotTopicRow[], byTopic: Map<string, string>): Map<string, string> {
    const out = new Map<string, string>()
    for (const row of rows) {
      const key = byTopic.get(row.id)
      if (key) out.set(row.id, key)
    }
    return out
  }

  async cluster(rows: HotTopicRow[]): Promise<Map<string, string> | null> {
    const list = (Array.isArray(rows) ? rows : []).filter(
      (row) => row.origin !== 'calendar' && typeof row.title === 'string' && row.title.trim()
    )
    if (!list.length) return new Map()

    const memory = this.memoryCache
    if (memory && this.covers(list, memory.byTopic, memory.at)) return this.subset(list, memory.byTopic)
    const persisted = await this.readMeta()
    if (persisted && this.covers(list, persisted.byTopic, persisted.at)) {
      this.memoryCache = persisted
      return this.subset(list, persisted.byTopic)
    }

    // 先等网关正常，再调用分析；ensureReady 抛错时上层降级/重试，不硬调
    await this.ensureReady()

    // 全部候选送模：不再截断（截断会让未进 prompt 的行被固定成唯一事件，
    // 反而在 AI 聚类成功后失去聚合——老实现实测会「评分后又被拆开」）。
    const ranked = [...list].sort(compareHeatRank)
    const lines = ranked.map((row, idx) => {
      // 标题来自外部榜单：压成单行并截断，避免换行/超长文本干扰编号契约（也是提示注入面）
      const title = String(row.title).replace(/\s+/g, ' ').trim().slice(0, 160)
      return `[${idx}] ${title}（来源：${row.source_platform}）`
    })
    const messages: GatewayChatMessage[] = [
      { role: 'system', content: CLUSTER_SYSTEM },
      { role: 'user', content: '热点列表：\n' + lines.join('\n') }
    ]
    const started = this.now()
    const result = await this.gateway.chat({
      conversationKey: 'conv:hot-cluster:' + randomUUID(),
      messages,
      temperature: 0.1
    })
    const groups = parseEventGroups(result.text, ranked.length)
    if (!groups.length) {
      this.log('模型未返回可用分组，降级为逐条评分/标题兜底')
      return null
    }
    const byTopic = normalizeEventGroups(ranked, groups)
    this.memoryCache = { at: this.now(), byTopic }
    await this.writeMeta(this.now(), byTopic)
    this.log(
      'AI 聚类完成：' + list.length + ' 条 → ' + new Set(byTopic.values()).size + ' 个事件，耗时 ' + (this.now() - started) + 'ms'
    )
    return byTopic
  }
}

export function createHotEventClusterer(options: HotEventClustererOptions): HotEventClusterer {
  return new HotEventClustererImpl(options)
}
