// electron/main/services/sessionUsage.ts —— 模型用量观测（PLAN-5.0-AI §3.4 Phase 2.6）
//
// 为什么换数据源：Phase 2.5 用 `openclaw sessions list` 的「会话累计 totalTokens」按 updatedAt 归日，
// 实测有两个硬伤（2026-12-13 本机实数据）：
//   1) 后台会话（心跳 / cron）的 updatedAt 与 transcript_updated_at 不同步，今天的调用仍挂在昨天，
//      控制台「今天」把心跳/定时任务的真实消耗整块漏掉；
//   2) 会话累计值无法拆分到小时，单日只能画一根柱，用户看到的一天数据没有时段信息。
// 因此改为只读本地 agent 库的逐调用 usage（transcript_events.message.usage）：
//   - totalTokens = input + cacheRead + output（每次模型调用的真实消耗，逐次累加）；
//   - 不读 contextUsage.promptTokens：逐调用口径下它与 input+cacheRead 等价，统一用三字段，
//     避免依赖「上游永远保持一致」这个假设（会话累计口径的 promptTokens 才是重复上下文）；
//   - transcript_events 同一行可能是 event_json 明文，也可能只存 event_zstd（zstd 压缩）：
//     两种表示都含真实模型调用，只读明文会漏掉今天约 17%、30 天约 13% 的 token（实测）；
//   - 逐调用真实模型取 message.model（会话级 session_windows.model 会被后续模型切换污染）；
//   - 同一自然日窗口 → hour 分桶（24 根柱），跨日窗口 → day 分桶；
//   - 一次请求只读请求窗口内的记录，缓存按窗口隔离，渲染端换维度/模型不发 IPC。
//
// 只读硬约束：agent 库由网关持有（WAL），一律 readOnly + 独立子进程读取
// （Electron 内置 Node 未必启用 node:sqlite，与 character/recentChat.ts 同口径）。
// 本模块不写 OpenClaw、不建表、不写业务库；纯函数不 import electron、不 spawn，可被 accept 直接 bundle。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { openClawPaths } from '../openClawPaths'

// ── 类型 ────────────────────────────────────────────────────────────────────

/** 会话 key 的归属桶（PLAN §3.4.3）。plugin 族带具体插件 id，其余为固定 5 桶 */
export type SessionKeyKind =
  | 'work'
  | 'marketing'
  | 'character'
  | 'host'
  | 'unknown'
  | `plugin:${string}`

/** 分桶粒度：同一自然日 hour，跨自然日 day */
export type UsageBucketKind = 'hour' | 'day'

/** 聚合维度：真实模型 / 归属桶 */
export type UsageDim = 'model' | 'plugin'

/** 一条逐调用 usage（只保留观测需要的白名单字段，原始大对象不外泄） */
export interface UsageRecord {
  /** 该次调用的消息落库时刻（毫秒，本地时区参与分桶） */
  at: number
  /** agent 目录名（main/feiyu/…），用于排障不参与聚合 */
  agentId: string
  sessionId: string
  /** session_windows 里该 session 的 key；join 不到时为 null（归 unknown 桶，不丢弃） */
  sessionKey: string | null
  displayName: string | null
  /** 逐调用真实模型名（message.model，如 ark-code-latest）；缺失回落到会话模型，再缺为 null */
  model: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}

/** 一个聚合单元（某时段 × 某维度 × 某段）的累计值 */
export interface UsageBucket {
  dim: UsageDim
  /** day: YYYY-MM-DD；hour: YYYY-MM-DDTHH（本地时段，字典序即时间序） */
  bucketKey: string
  /** dim=model 时为真实模型名，plugin 时为 SessionKeyKind；缺失模型统一 __no_model__ */
  segment: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** input + cacheRead + output（逐调用累加，不是会话累计） */
  totalTokens: number
  /** 该时段该段的调用次数（含 usage 的 assistant 消息数） */
  callCount: number
  /** 该时段该段出现过的不同会话数（sessionId 去重） */
  sessionCount: number
}

export interface UsageAggregate {
  bucket: UsageBucketKind
  /** 连续时段键（含无数据时段，UI 画等宽柱不需要自己补洞） */
  bucketKeys: string[]
  segmentsByModel: string[]
  segmentsByPlugin: string[]
  buckets: UsageBucket[]
  totals: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
    callCount: number
    sessionCount: number
  }
  /** 窗口内出现过的真实模型（模型下拉选项；不含 __no_model__ 占位） */
  models: string[]
}

export type SessionUsageFailureCode = 'READ_TIMEOUT' | 'READ_FAILED' | 'PARSE_FAILED' | 'NO_AGENT_DB'

export type SessionUsageResult =
  | { ok: true; records: UsageRecord[]; fetchedAt: number; stale: boolean }
  | { ok: false; code: SessionUsageFailureCode; message: string; stale: null }

export interface AggregateUsageOptions {
  /** 窗口起点（毫秒，含） */
  startMs: number
  /** 窗口终点（毫秒，含） */
  endMs: number
  bucket: UsageBucketKind
  /** 仅统计该真实模型；null/空 = 全部 */
  model?: string | null
}

export interface SessionUsageClientDeps {
  dataDir: () => string
  nodePath: () => string
  /** 测试注入；默认真实 spawn 便携 Node 跑只读脚本 */
  run?: (
    command: string,
    args: string[],
    options: { timeoutMs: number }
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  /** 只读子进程超时（默认 30s；读的是本地库，正常应远小于此） */
  timeoutMs?: number
  /** 默认缓存 TTL（默认 30 分钟；单次请求可用 maxAgeMs 覆盖） */
  cacheTtlMs?: number
  /** 无缓存首调失败后的自动重试次数（默认 1，吃掉网关启动期库迁移/抖动） */
  retryCount?: number
  /** 重试前等待（毫秒，测试可注入为 0） */
  retryDelayMs?: number
  /** 时钟注入（测试用） */
  now?: () => number
  /** 延迟注入（测试用，默认真实 setTimeout） */
  sleep?: (ms: number) => Promise<void>
}

// ── 常量 ────────────────────────────────────────────────────────────────────

export const SESSION_USAGE_MAX_DAYS = 30
export const SESSION_USAGE_DEFAULT_DAYS = 7
/** 默认缓存 30 分钟（用户可在卡片里选 5/15/30/60，单次请求 maxAgeMs 覆盖） */
export const SESSION_USAGE_CACHE_TTL_MS = 30 * 60 * 1000
/** 允许用户设置的上限，挡住把缓存当永久缓存的请求 */
export const SESSION_USAGE_MAX_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** 只读子进程超时：本地 SQLite 扫描窗口内记录，正常 <1s，30s 给大库/冷启动留余量 */
export const SESSION_USAGE_READ_TIMEOUT_MS = 30_000
export const SESSION_USAGE_RETRY_DELAY_MS = 1_500
/** 模型缺失时的分段占位（UI 显示「未知模型」），与真实模型名命名空间隔离 */
export const NO_MODEL_SEGMENT = '__no_model__'
/** 桶数量上限：30 天最多 30 个 day 桶；hour 只用于同一天（≤24）。防御脏入参 */
const MAX_BUCKETS = 32

const AGENT_PREFIX_RE = /^agent:([^:]+)(?::|$)/
// marketing 项目会话形状：buildConversationUser 产出 conv:<projectId(UUID)>:<key>，
// UUID 必须紧跟 conv: 段；feiyu 直连（agent:feiyu:openai:<uuid>）/ dashboard（agent:main:dashboard:<uuid>）
// 里的 UUID 不是 projectId，不能用「任意段含 UUID」这种宽规则（实测会误判）。
const CONV_PROJECT_RE = /:conv:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i

/**
 * 只读子进程脚本：枚举 <configDir>/agents/<agent>/agent/openclaw-agent.sqlite，
 * 取窗口内含 message.usage 的转录事件，输出 {scanned, rows, failures} 的 JSON。
 *
 * 为什么把解析放子进程：event_json 很大（整条消息），在主进程反序列化几十 MB 会卡 UI；
 * 子进程只回传白名单小字段。全程 try/catch：单个 agent 库坏了只记 failures，不拖垮其它 agent。
 *
 * 两个容易漏的存储细节（2026-12-13 对抗审查实测，改这里前先看测试 Z1）：
 *  1) 同一行可能是明文 event_json，也可能只存 event_zstd（zstd 压缩），两者都可能是真实模型调用；
 *     只读 event_json 会漏掉今天约 17%、30 天约 13% 的 token。
 *  2) 逐调用真实模型在 message.model，不能用会话级 session_windows.model 代替
 *     （同一会话会切模型，30 天约 31.6% token 会归错模型）。
 */
export const SESSION_USAGE_READ_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { DatabaseSync } = require('node:sqlite')
const configDir = process.argv[1]
const startMs = Number(process.argv[2])
const endMs = Number(process.argv[3])
const out = { scanned: 0, rows: [], failures: [] }
function decodeEvent(row) {
  if (typeof row.event_json === 'string' && row.event_json) return row.event_json
  if (row.event_zstd) {
    try {
      if (typeof zlib.zstdDecompressSync !== 'function') return null
      return zlib.zstdDecompressSync(row.event_zstd).toString('utf8')
    } catch { return null }
  }
  return null
}
function pickMessage(row) {
  const text = decodeEvent(row)
  if (!text) return null
  let event
  try { event = JSON.parse(text) } catch { return null }
  const message = event && event.message
  if (!message || typeof message !== 'object') return null
  const usage = message.usage
  if (!usage || typeof usage !== 'object') return null
  if (typeof usage.input !== 'number' || !Number.isFinite(usage.input)) return null
  return { usage: usage, model: typeof message.model === 'string' && message.model ? message.model : null }
}
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}
const agentsDir = path.join(configDir, 'agents')
let agents = []
try { agents = fs.readdirSync(agentsDir) } catch { agents = [] }
for (const agentId of agents) {
  const dbPath = path.join(agentsDir, agentId, 'agent', 'openclaw-agent.sqlite')
  if (!fs.existsSync(dbPath)) continue
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare(
      "SELECT t.created_at, t.session_id, t.event_json, t.event_zstd, w.session_key, w.display_name, w.model FROM transcript_events t LEFT JOIN session_windows w ON w.session_id = t.session_id WHERE t.created_at >= ? AND t.created_at <= ? AND ((t.event_json IS NOT NULL AND t.event_json LIKE '%\\"usage\\"%') OR (t.event_json IS NULL AND t.event_zstd IS NOT NULL AND t.message_role = 'assistant'))"
    ).all(startMs, endMs)
    // scanned = 成功完成查询的库数量（只打开成功不算）：否则「全部库都能打开但查询全失败」会被误判成有数据
    out.scanned += 1
    for (const row of rows) {
      const picked = pickMessage(row)
      if (!picked) continue
      const inputTokens = finite(picked.usage.input)
      const outputTokens = finite(picked.usage.output)
      const cacheReadTokens = finite(picked.usage.cacheRead)
      // 注入型消息（delivery-mirror / automation-result / gateway-injected）带 usage{0,0,0}，
      // 不是模型调用：计进「调用 N 次」会让次数虚高约 3.7%，token 不受影响。
      if (inputTokens + outputTokens + cacheReadTokens === 0) continue
      out.rows.push({
        at: row.created_at,
        agentId: agentId,
        sessionId: row.session_id,
        sessionKey: typeof row.session_key === 'string' ? row.session_key : null,
        displayName: typeof row.display_name === 'string' ? row.display_name : null,
        model: picked.model || (typeof row.model === 'string' ? row.model : null),
        inputTokens: inputTokens,
        outputTokens: outputTokens,
        cacheReadTokens: cacheReadTokens
      })
    }
  } catch (error) {
    out.failures.push({ agent: agentId, message: String((error && error.message) || error).slice(0, 200) })
  } finally {
    try { if (db) db.close() } catch { /* 忽略关闭失败 */ }
  }
}
console.log(JSON.stringify(out))
`

// ── 纯函数 ──────────────────────────────────────────────────────────────────

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

/**
 * 会话 key → 归属桶（PLAN §3.4.3）。
 * 只依赖键的段结构/形状，不读任何项目库，因此换数据目录/换项目仍成立。
 * 非字符串/空串一律 unknown（不抛、不吞）。
 */
export function classifySessionKey(key: unknown): SessionKeyKind {
  if (typeof key !== 'string') return 'unknown'
  const k = key.trim()
  if (!k) return 'unknown'

  // 1) 隔离第三方插件：openclawService 强制 conv:plugin:<id>:* 命名空间
  const pluginMatch = k.match(/:conv:plugin:([^:]+)(?::|$)/)
  if (pluginMatch && pluginMatch[1]) return `plugin:${pluginMatch[1]}`

  const agentMatch = k.match(AGENT_PREFIX_RE)
  const agentId = agentMatch ? agentMatch[1].toLowerCase() : ''

  // 2) character（大肥鱼宿主模块）优先：agent:feiyu 前缀 或 conv:fish: 段。
  //    必须排在 marketing 的 UUID 规则前——feiyu 直连键含 OpenAI 会话 UUID，但那不是 projectId。
  if (agentId === 'feiyu' || k.includes(':conv:fish:')) return 'character'

  // 3) work：全部业务会话都是 conv:work:*（qa/report/tool/summary，代码穷举无 UUID project 形态）
  if (k.includes(':conv:work:')) return 'work'

  // 4) marketing：hot-cluster 段 / hot-score- 连字符段 / conv:<UUID projectId>: 段（UUID 必须紧跟 conv:）
  if (k.includes(':conv:hot-cluster:') || k.includes('hot-score-') || CONV_PROJECT_RE.test(k)) {
    return 'marketing'
  }

  // 5) host：agent:main 且没有任何业务 conv: 段（dashboard/cron/主 agent 直连/e2e 调试）
  if (agentId === 'main' && !k.includes(':conv:')) return 'host'

  // 6) 兜底：新 agent / 新渠道 / 判不出的形状，UI 始终可见
  return 'unknown'
}

/** 本地时区自然日 YYYY-MM-DD（不用 toISOString，那是 UTC 会跨日错位） */
export function localDateKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 本地时区小时桶键 YYYY-MM-DDTHH（字典序即时间序，UI 取后两位做轴标签） */
export function localHourKey(ms: number): string {
  const d = new Date(ms)
  return `${localDateKey(ms)}T${String(d.getHours()).padStart(2, '0')}`
}

/** 本地自然日 0 点（毫秒） */
export function localDayStartMs(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** 本地整点（毫秒） */
export function localHourStartMs(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime()
}

/**
 * 生成连续时段键（含无数据时段）。用「本地年月日时分」构造下一天/下一小时，
 * 不用固定 24h/86400s 步进：夏令时切换日一天可能是 23/25 小时，固定步进会把桶错位。
 */
export function buildBucketKeys(startMs: number, endMs: number, bucket: UsageBucketKind): string[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return []
  const keys: string[] = []
  if (bucket === 'day') {
    const start = new Date(localDayStartMs(startMs))
    let cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate())
    const endDay = localDateKey(endMs)
    while (keys.length < MAX_BUCKETS) {
      const key = localDateKey(cursor.getTime())
      keys.push(key)
      if (key === endDay) break
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)
    }
    return keys
  }
  const start = new Date(localHourStartMs(startMs))
  let cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate(), start.getHours())
  const endHour = localHourKey(endMs)
  while (keys.length < MAX_BUCKETS) {
    const key = localHourKey(cursor.getTime())
    keys.push(key)
    if (key === endHour) break
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), cursor.getHours() + 1)
  }
  return keys
}

/** 把一条子进程 JSON 行归一化成白名单记录；非法形状返回 null（调用方计数丢弃） */
export function normalizeUsageRow(raw: unknown): UsageRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const at = finiteNonNegative(item.at)
  const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
  if (at === null || !sessionId) return null
  const inputTokens = finiteNonNegative(item.inputTokens)
  const outputTokens = finiteNonNegative(item.outputTokens)
  const cacheReadTokens = finiteNonNegative(item.cacheReadTokens)
  return {
    at,
    agentId: typeof item.agentId === 'string' ? item.agentId : '',
    sessionId,
    sessionKey: typeof item.sessionKey === 'string' && item.sessionKey ? item.sessionKey : null,
    displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : null,
    model: typeof item.model === 'string' && item.model ? item.model : null,
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheReadTokens: cacheReadTokens ?? 0
  }
}

export interface ParsedReadOutput {
  ok: true
  /** 成功完成查询的 agent 库数量（打开+查询都成功；0 = 没有任何库成功返回，由 IPC 层区分 NO_AGENT_DB/READ_FAILED） */
  scanned: number
  records: UsageRecord[]
  failures: Array<{ agent: string; message: string }>
}

/**
 * 解析只读子进程 stdout。失败给可读 code：
 * - 非 JSON / 结构不对 → PARSE_FAILED
 * - 子进程显式报错（顶层异常）→ READ_FAILED
 * 部分 agent 库失败不算整体失败（failures 保留，scanned>0 时仍返回已读到的数据）。
 */
export function parseReadOutput(stdout: string): ParsedReadOutput | { ok: false; code: SessionUsageFailureCode; message: string } {
  const text = String(stdout ?? '').trim()
  if (!text) return { ok: false, code: 'PARSE_FAILED', message: '用量读取脚本没有输出' }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, code: 'PARSE_FAILED', message: '用量读取脚本输出不是 JSON' }
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'PARSE_FAILED', message: '用量读取脚本输出结构不对' }
  }
  const obj = payload as Record<string, unknown>
  if (obj.error !== undefined) {
    return { ok: false, code: 'READ_FAILED', message: String(obj.error).slice(0, 200) }
  }
  if (!Array.isArray(obj.rows)) {
    return { ok: false, code: 'PARSE_FAILED', message: '用量读取脚本输出缺少 rows 数组' }
  }
  const records = obj.rows.map(normalizeUsageRow).filter((r): r is UsageRecord => r !== null)
  const failures: Array<{ agent: string; message: string }> = []
  if (Array.isArray(obj.failures)) {
    for (const f of obj.failures) {
      if (!f || typeof f !== 'object') continue
      const item = f as Record<string, unknown>
      failures.push({
        agent: typeof item.agent === 'string' ? item.agent : 'unknown',
        message: typeof item.message === 'string' ? item.message.slice(0, 200) : '读取失败'
      })
    }
  }
  const scanned = typeof obj.scanned === 'number' && Number.isFinite(obj.scanned) ? Math.max(0, Math.floor(obj.scanned)) : 0
  return { ok: true, scanned, records, failures }
}

/**
 * 聚合（纯函数）：窗口过滤 → 时段分桶 → model/plugin 双维度分段 → 累计。
 * 一次遍历同时产出两个维度，渲染端切换「按模型/按插件」不再发 IPC。
 * totalTokens 恒为 input+cacheRead+output 的逐调用累加；不读会话累计、不读 promptTokens。
 */
export function aggregateSessionUsage(records: UsageRecord[], options: AggregateUsageOptions): UsageAggregate {
  const bucket: UsageBucketKind = options.bucket === 'hour' ? 'hour' : 'day'
  const startMs = options.startMs
  const endMs = options.endMs
  const modelFilter = typeof options.model === 'string' && options.model ? options.model : null
  const bucketKeys = buildBucketKeys(startMs, endMs, bucket)
  const validKeys = new Set(bucketKeys)
  const bucketOf = (ms: number): string => (bucket === 'hour' ? localHourKey(ms) : localDateKey(ms))

  const bucketMap = new Map<string, UsageBucket>()
  const sessionMap = new Map<string, Set<string>>()
  const segmentModelSet = new Set<string>()
  const segmentPluginSet = new Set<string>()
  const modelSet = new Set<string>()
  const totalSessions = new Set<string>()
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    callCount: 0,
    sessionCount: 0
  }

  const ensureBucket = (dim: UsageDim, bucketKey: string, segment: string): UsageBucket => {
    const key = `${dim}\u0000${bucketKey}\u0000${segment}`
    let b = bucketMap.get(key)
    if (!b) {
      b = {
        dim,
        bucketKey,
        segment,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        callCount: 0,
        sessionCount: 0
      }
      bucketMap.set(key, b)
    }
    return b
  }
  const trackSession = (key: string, sessionId: string): void => {
    let set = sessionMap.get(key)
    if (!set) {
      set = new Set<string>()
      sessionMap.set(key, set)
    }
    set.add(sessionId)
  }

  for (const r of records) {
    if (modelFilter && r.model !== modelFilter) continue
    if (!Number.isFinite(r.at) || r.at < startMs || r.at > endMs) continue
    const bucketKey = bucketOf(r.at)
    if (!validKeys.has(bucketKey)) continue

    // 纵深防御：正常路径已由 normalizeUsageRow 归一化；这里再挡一次直喂脏 record 的 NaN/Infinity/负数，
    // 避免单个脏值把整列合计污染成 NaN（aggregate 是公共纯函数，不假设调用方一定先 normalize）。
    const input = Number.isFinite(r.inputTokens) && r.inputTokens > 0 ? r.inputTokens : 0
    const output = Number.isFinite(r.outputTokens) && r.outputTokens > 0 ? r.outputTokens : 0
    const cacheRead = Number.isFinite(r.cacheReadTokens) && r.cacheReadTokens > 0 ? r.cacheReadTokens : 0
    const total = input + output + cacheRead
    const modelSegment = r.model || NO_MODEL_SEGMENT
    const pluginSegment = classifySessionKey(r.sessionKey)

    if (r.model) modelSet.add(r.model)
    segmentModelSet.add(modelSegment)
    segmentPluginSet.add(pluginSegment)
    totals.inputTokens += input
    totals.outputTokens += output
    totals.cacheReadTokens += cacheRead
    totals.totalTokens += total
    totals.callCount += 1
    totalSessions.add(r.sessionId)

    for (const [dim, segment] of [['model', modelSegment], ['plugin', pluginSegment]] as const) {
      const b = ensureBucket(dim, bucketKey, segment)
      b.inputTokens += input
      b.outputTokens += output
      b.cacheReadTokens += cacheRead
      b.totalTokens += total
      b.callCount += 1
      trackSession(`${dim}\u0000${bucketKey}\u0000${segment}`, r.sessionId)
    }
  }

  for (const b of bucketMap.values()) {
    b.sessionCount = sessionMap.get(`${b.dim}\u0000${b.bucketKey}\u0000${b.segment}`)?.size ?? 0
  }
  totals.sessionCount = totalSessions.size

  const buckets = [...bucketMap.values()].sort((a, b) => {
    if (a.bucketKey !== b.bucketKey) return a.bucketKey.localeCompare(b.bucketKey)
    if (a.dim !== b.dim) return a.dim === 'model' ? -1 : 1
    return a.segment.localeCompare(b.segment)
  })
  const sortSegments = (set: Set<string>): string[] => [...set].sort((a, b) => a.localeCompare(b))
  return {
    bucket,
    bucketKeys,
    segmentsByModel: sortSegments(segmentModelSet),
    segmentsByPlugin: sortSegments(segmentPluginSet),
    buckets,
    totals,
    models: sortSegments(modelSet)
  }
}

// ── 取数客户端（缓存 + 单飞 + 降级） ─────────────────────────────────────────

interface ReadWindowOptions {
  startMs: number
  endMs: number
  /** 可接受的缓存年龄（毫秒）；缺省用 deps.cacheTtlMs */
  maxAgeMs?: number
  /** true = 忽略缓存强制重读 */
  refresh?: boolean
  /**
   * 缓存键（可选）。默认用 `startMs:endMs`；「最近 N 天」窗口的 endMs 每次都是 now，
   * 用它做键会永不命中缓存（IPC 层会传 `days:<n>:<start日>`），这里只负责按传入的键存取。
   */
  cacheKey?: string
}

export function createSessionUsageClient(deps: SessionUsageClientDeps) {
  const timeoutMs = deps.timeoutMs ?? SESSION_USAGE_READ_TIMEOUT_MS
  const defaultCacheTtlMs = deps.cacheTtlMs ?? SESSION_USAGE_CACHE_TTL_MS
  const retryCount = deps.retryCount ?? 1
  const retryDelayMs = deps.retryDelayMs ?? SESSION_USAGE_RETRY_DELAY_MS
  const clock = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const maxCacheEntries = 8

  interface CacheEntry {
    records: UsageRecord[]
    fetchedAt: number
  }
  // 按窗口缓存：自定义历史区间与最近 N 天是不同窗口，不能互相污染。
  const cache = new Map<string, CacheEntry>()
  // 单飞：同一窗口的并发请求复用同一个 in-flight Promise（不同窗口各自独立）
  const inflight = new Map<string, Promise<SessionUsageResult>>()

  const run =
    deps.run ??
    ((command: string, args: string[], options: { timeoutMs: number }) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          command,
          args,
          {
            timeout: options.timeoutMs,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
            env: process.env
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
              return
            }
            const err = error as NodeJS.ErrnoException & { killed?: boolean }
            // 超时：execFile 会 kill 子进程并带 killed=true；其余非零退出码原样保留
            if (err.killed) {
              resolve({ code: -1, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
              return
            }
            if (typeof err.code === 'number') {
              resolve({ code: err.code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
              return
            }
            resolve({ code: -2, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          }
        )
      }))

  function cacheKey(startMs: number, endMs: number): string {
    return `${startMs}:${endMs}`
  }

  /** 缓存键：显式传入优先（最近 N 天用 `days:n:start日`，否则 endMs=now 会让缓存永不命中） */
  function resolveCacheKey(options: ReadWindowOptions, startMs: number, endMs: number): string {
    if (typeof options.cacheKey === 'string' && options.cacheKey) return options.cacheKey
    return cacheKey(startMs, endMs)
  }

  function remember(key: string, records: UsageRecord[], fetchedAt: number): void {
    cache.set(key, { records, fetchedAt })
    // 简单 LRU：超量删最早插入的（刷新不同范围不会无限占内存）
    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function effectiveMaxAge(maxAgeMs: unknown): number {
    if (typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
      return Math.min(maxAgeMs, SESSION_USAGE_MAX_CACHE_TTL_MS)
    }
    return defaultCacheTtlMs
  }

  function failure(code: SessionUsageFailureCode, message: string): SessionUsageResult {
    return { ok: false, code, message, stale: null }
  }

  async function readWindow(startMs: number, endMs: number, key: string): Promise<SessionUsageResult> {
    const dataDir = deps.dataDir()
    const nodePath = deps.nodePath()
    // 注入了 run（测试）时不校验本地文件，便于纯单测
    if (!deps.run && (!nodePath || !existsSync(nodePath))) {
      return failure('READ_FAILED', '无法启动用量读取脚本（随包 Node 未就绪）')
    }
    const configDir = openClawPaths.configDir(dataDir)
    let result: { code: number; stdout: string; stderr: string }
    try {
      result = await run(nodePath, ['-e', SESSION_USAGE_READ_SCRIPT, configDir, String(startMs), String(endMs)], { timeoutMs })
    } catch {
      return failure('READ_FAILED', '用量读取脚本调用异常')
    }
    if (result.code === -1) return failure('READ_TIMEOUT', `用量读取超时（>${timeoutMs}ms）`)
    if (result.code === -2) return failure('READ_FAILED', '无法启动用量读取脚本（检查随包 Node 是否就绪）')
    if (result.code !== 0) {
      if (result.stderr.trim()) console.warn(`[sessionUsage] 读取脚本非零退出(${result.code})：${result.stderr.slice(0, 300)}`)
      return failure('READ_FAILED', `用量读取脚本退出码 ${result.code}`)
    }
    const parsed = parseReadOutput(result.stdout)
    if (!parsed.ok) return failure(parsed.code, parsed.message)
    if (parsed.failures.length > 0) {
      console.warn(`[sessionUsage] 部分 agent 库读取失败：${parsed.failures.map((f) => f.agent).join(', ')}`)
    }
    // scanned = 成功完成查询的库数量：一个都没有时不能当「今天没用量」，要明确报错
    if (parsed.scanned === 0) {
      if (parsed.failures.length > 0) return failure('READ_FAILED', `全部 ${parsed.failures.length} 个 agent 库读取失败`)
      return failure('NO_AGENT_DB', '没有找到 OpenClaw agent 会话库（数据目录未初始化？）')
    }
    const fetchedAt = clock()
    remember(key, parsed.records, fetchedAt)
    return { ok: true, records: parsed.records, fetchedAt, stale: false }
  }

  /**
   * 仅在「该窗口无缓存」时重试：有旧缓存的失败直接回落 stale，重试只会让用户多等 30s+ 无收益。
   */
  async function readWithRetry(startMs: number, endMs: number, key: string, allowRetry: boolean): Promise<SessionUsageResult> {
    let last = await readWindow(startMs, endMs, key)
    const attempts = allowRetry ? retryCount : 0
    for (let attempt = 0; attempt < attempts && last.ok === false; attempt++) {
      await sleep(retryDelayMs)
      last = await readWindow(startMs, endMs, key)
    }
    return last
  }

  /**
   * 读窗口内的逐调用用量（带窗口级缓存 / 单飞 / 失败降级）。
   * - 缓存未超过 maxAgeMs 且未要求 refresh：直接返回，不 spawn；
   * - 同窗口并发合并为一次子进程；
   * - 失败时：该窗口有旧缓存 → stale 回落（面板继续显示上次数据）；无缓存 → 失败信封。
   */
  async function summary(options: ReadWindowOptions): Promise<SessionUsageResult> {
    const startMs = Math.floor(options.startMs)
    const endMs = Math.floor(options.endMs)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      return failure('READ_FAILED', '用量窗口不合法')
    }
    const key = resolveCacheKey(options, startMs, endMs)
    const now = clock()
    const cached = cache.get(key)
    if (!options.refresh && cached && now - cached.fetchedAt <= effectiveMaxAge(options.maxAgeMs)) {
      return { ok: true, records: cached.records, fetchedAt: cached.fetchedAt, stale: false }
    }
    const pending = inflight.get(key)
    if (pending) return pending
    const task: Promise<SessionUsageResult> = readWithRetry(startMs, endMs, key, !cached).then((result) => {
      if (result.ok) return result
      // 失败降级：同窗口旧缓存（哪怕过期）保留展示，标注 stale
      const fallback = cache.get(key)
      if (fallback) return { ok: true, records: fallback.records, fetchedAt: fallback.fetchedAt, stale: true }
      return result
    })
    inflight.set(key, task)
    return task.finally(() => {
      inflight.delete(key)
    })
  }

  /** 测试/诊断用：只读缓存状态，不触发子进程 */
  function cacheState(): {
    entries: Array<{ key: string; fetchedAt: number; records: number }>
  } {
    return {
      entries: [...cache.entries()].map(([key, entry]) => ({
        key,
        fetchedAt: entry.fetchedAt,
        records: entry.records.length
      }))
    }
  }

  return { summary, cacheState }
}

export type SessionUsageClient = ReturnType<typeof createSessionUsageClient>
