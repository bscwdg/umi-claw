// plugins/marketing/domain/hotEventClusterer.ts —— 跨源同事件 AI 聚类（展示 + 评分共用）
//
// 为什么单独一层：hotManager 仍保持「采集/读榜不碰 AI」；AI 聚类只在评分/显式分析时跑，
// 结果写 app_meta.hot.event_clusters（topic_id -> eventKey），hotManager 读这条映射做展示聚合，
// HotScoreManager 用同一份映射按事件只挑一个代表去评、再把分数写给同事件所有平台行。
//
// 先等网关就绪再调用：GatewayClient.ensureReady 未就绪会等待/拉起；失败或超时原样抛给上层，
// 不允许拿未就绪网关硬调（真网实测冷启动期直接 createChatStream 会整批失败）。
//
// 缓存：内存 + app_meta 双份；默认只有 60 分钟内的映射算「够新」可直接复用。
// 注意新鲜度只决定「是否短路」，写回**一律在持久化旧映射上合并**（否则超 TTL 一次聚类就会把
// app_meta 覆盖成本批 ≤limit 条，跨源同事件的旧映射丢失，展示退回标题兜底）。
// v1.34 起模型只输入「本次缺映射的行」（评分默认只送前 5 条）——不再把整榜 500+ 条
// 一次性塞进非流式 chat（真网实测 95–119s 撞 120s 请求超时，导致评分永远起不来）；
// 新映射**合并**进 app_meta 旧映射，不覆盖其它行的历史聚类。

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
  /** app_meta 映射上限（默认 2000）；测试可注入小值验证淘汰分支 */
  clusterMapMax?: number
}

interface ClusterMeta {
  updatedAt: number
  byTopic: Record<string, string>
}

// 与采集间隔（≥60min）对齐：一轮评分内不因 TTL 到期重复聚类；新热点每小时重聚一次即可
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000
/** app_meta 映射上限：只留最近 N 条，防长期运行无限增长（热点行 7 天落榜后映射已无用） */
const CLUSTER_MAP_MAX = 2000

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
 * - startEventNo：增量合并时从已有映射的最大编号之后继续，避免新事件与旧 key 撞号。
 * 纯函数，eventKey 只在本轮/本映射内稳定（落盘后被 hotManager 复用）。
 */
export function normalizeEventGroups(rows: HotTopicRow[], groups: number[][], startEventNo = 0): Map<string, string> {
  const out = new Map<string, string>()
  let eventNo = startEventNo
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
  private readonly clusterMapMax: number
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
    this.clusterMapMax =
      Number(options.clusterMapMax) > 0 ? Number(options.clusterMapMax) : CLUSTER_MAP_MAX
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

  /** 现有映射里最大的 ev:N 编号 + 1（增量合并时新事件从这之后编号，防撞号） */
  private nextEventNo(byTopic: Map<string, string>): number {
    let max = -1
    for (const key of byTopic.values()) {
      const m = /^ev:(\d+)$/.exec(key)
      if (m) max = Math.max(max, Number(m[1]))
    }
    return max + 1
  }

  async cluster(rows: HotTopicRow[]): Promise<Map<string, string> | null> {
    const list = (Array.isArray(rows) ? rows : []).filter(
      (row) => row.origin !== 'calendar' && typeof row.title === 'string' && row.title.trim()
    )
    if (!list.length) return new Map()

    const memory = this.memoryCache
    if (memory && this.covers(list, memory.byTopic, memory.at)) return this.subset(list, memory.byTopic)
    const persisted = await this.readMeta()
    // 合并 base 与「新鲜度」解耦：covers() 已自带 TTL，只有「够新且覆盖本批」才短路；
    // 写回时必须在**持久化旧映射**上合并——否则每超过 TTL 一次聚类，app_meta 就被本批 ≤limit 条
    // 覆盖写，其它平台同事件的旧映射被清掉，榜单跨源聚合退回标题相似度兜底（增量 5 引入的回退）。
    if (persisted && this.covers(list, persisted.byTopic, persisted.at)) {
      this.memoryCache = persisted
      return this.subset(list, persisted.byTopic)
    }

    // 先等网关正常，再调用分析；ensureReady 抛错时上层降级/重试，不硬调
    await this.ensureReady()

    // 新的映射合并进旧映射（不覆盖其它行的历史聚类）；只把缺映射的行送模——
    // 评分默认只送前 5 条，聚类输入同样收敛，避免整榜 500+ 条撞 120s 非流式超时。
    const byTopic = new Map<string, string>(persisted?.byTopic ?? [])
    const missing = list.filter((row) => !byTopic.has(row.id))
    const send = missing.length ? missing : list
    const ranked = [...send].sort(compareHeatRank)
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
      // 已有映射照常返回，让上层用「已知事件 + 逐条兜底」而不是整批降级
      if (!byTopic.size) return null
      this.memoryCache = { at: this.now(), byTopic }
      return this.subset(list, byTopic)
    }
    const merged = normalizeEventGroups(ranked, groups, this.nextEventNo(byTopic))
    for (const [id, key] of merged) {
      // Map 的 set 不重排既有键：先删再设，把本批刚写入的行移到队尾，
      // 退化淘汰时才能按「最近一次聚类」删，而不是按首次插入序（连续在榜的活跃热点不会先被删）
      byTopic.delete(id)
      byTopic.set(id, key)
    }
    // 防 app_meta 无界增长：先删「已落榜（不在本次榜单）」的旧映射，再按插入序兜底；
    // 直接按插入序删会把最早插入但仍在榜的活跃热点删掉，导致同事件被拆成两条展示
    if (byTopic.size > this.clusterMapMax) {
      const present = new Set(list.map((row) => row.id))
      for (const id of [...byTopic.keys()]) {
        if (byTopic.size <= this.clusterMapMax) break
        if (!present.has(id)) byTopic.delete(id)
      }
      for (const id of [...byTopic.keys()]) {
        if (byTopic.size <= this.clusterMapMax) break
        byTopic.delete(id)
      }
    }
    const at = this.now()
    this.memoryCache = { at, byTopic }
    await this.writeMeta(at, byTopic)
    this.log(
      'AI 聚类完成：本次 ' + send.length + ' 条缺映射 → 合计 ' + byTopic.size + ' 条 / ' +
      new Set(byTopic.values()).size + ' 个事件，耗时 ' + (at - started) + 'ms'
    )
    return this.subset(list, byTopic)
  }
}

export function createHotEventClusterer(options: HotEventClustererOptions): HotEventClusterer {
  return new HotEventClustererImpl(options)
}
