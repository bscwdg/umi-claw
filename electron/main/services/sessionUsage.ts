// electron/main/services/sessionUsage.ts —— 会话用量观测（PLAN-5.0-AI §3.4 Phase 2.5）
//
// 为什么单独一个服务：OpenClaw 的会话累计 tokens 只能从 `openclaw sessions list --json`
// 取（chat completion 的 usage 只覆盖末轮、complete=false，见 aiUsage.ts）。这条 CLI 冷查询
// 实测约 13.5s（2026-12-03 本机 13.89s），不能让面板每次打开都起一个 13s 子进程，因此本模块：
//   - spawn 口径与 approvalClient 同构（参数数组、不走 shell、便携 Node、buildOpenClawEnv）；
//   - 5 分钟内存缓存 + 单飞（并发请求合并成一次 CLI）+ 失败降级（有旧缓存回落 stale，无缓存回可读 code）；
//   - 纯函数 classifySessionKey / aggregateSessionUsage 不 import electron、不 spawn，可被 accept 直接 bundle。
//
// 口径硬约束（PLAN §3.4.1，改这里前先改计划）：
//   1) 会话累计，不是单次调用：totalTokens 含系统提示/工具/记忆/缓存/历史上下文，不自行用 input+output 重算；
//   2) 按 updatedAt 落到本地时区自然日，一个会话只计其最后更新日；
//   3) 不做 Images（sessions JSON 无图像维度）；
//   4) totalTokens 缺失（null/undefined/非有限数）的会话单列「空 tokens」，不伪造 0、不稀释均值；
//   5) 范围上限 30 天，由 IPC 层夹紧/拒绝。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { buildOpenClawEnv } from '../openClawPaths'

// ── 类型 ────────────────────────────────────────────────────────────────────

/** 会话 key 的归属桶（PLAN §3.4.3）。plugin 族带具体插件 id，其余为固定 5 桶 */
export type SessionKeyKind =
  | 'work'
  | 'marketing'
  | 'character'
  | 'host'
  | 'unknown'
  | `plugin:${string}`

/** groupBy 维度：按真实模型 / 按归属桶 */
export type SessionUsageGroupBy = 'model' | 'plugin'

/** 归一化后的一条会话（只保留观测需要的白名单字段，原始大对象不外泄） */
export interface SessionUsageRecord {
  key: string
  updatedAt: number | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  /** sessions JSON 的 model 是上游真实模型名（不是 openclaw/<agent> 路由 id） */
  model: string | null
  agentId: string | null
  kind: SessionKeyKind
  /** totalTokens 缺失：进空 tokens 桶，不计入任何 token 合计 */
  tokensMissing: boolean
}

/** 单个聚合单元（某天 × 某分组段）的累计值 */
export interface SessionUsageBucket {
  /** groupBy=model 时为真实模型名；plugin 时为 SessionKeyKind；缺失模型统一 __no_model__ */
  segment: string
  date: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  sessionCount: number
  /** 其中 totalTokens 缺失的会话数（仍计入 sessionCount） */
  emptyTokenSessions: number
}

export interface SessionUsageSummary {
  /** 入参回显（夹紧后的实际值） */
  days: number
  groupBy: SessionUsageGroupBy
  modelFilter: string | null
  /** 覆盖的自然日（本地时区 YYYY-MM-DD，升序，含无数据日，便于 UI 画等宽柱） */
  dates: string[]
  /** 本次范围命中的分组段（模型名或 kind），稳定排序，始终含 unknown / __no_model__（若有数据） */
  segments: string[]
  /** 按天 × 段的桶；UI 据此画堆叠柱 */
  buckets: SessionUsageBucket[]
  totals: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    sessionCount: number
    emptyTokenSessions: number
    /** updatedAt 非法、归到 unknown-date 桶的会话数（仍计入 sessionCount） */
    unknownDateSessions: number
  }
  /** 范围内出现过的真实模型（模型下拉选项；不含 __no_model__ 占位） */
  models: string[]
  /** 数据来源时间（CLI 返回时刻，毫秒）；stale 时仍是上一次成功时刻 */
  fetchedAt: number
  /** true = 本次刷新失败、回落的是未过期/过期旧缓存 */
  stale: boolean
}

export type SessionUsageFailureCode =
  | 'CLI_TIMEOUT'
  | 'CLI_FAILED'
  | 'PARSE_FAILED'
  | 'GATEWAY_UNREACHABLE'

export type SessionUsageResult =
  | { ok: true; records: SessionUsageRecord[]; fetchedAt: number; stale: boolean }
  | { ok: false; code: SessionUsageFailureCode; message: string; stale: SessionUsageRecord[] | null; staleFetchedAt: number | null }

export interface AggregateOptions {
  /** 锚点时刻（毫秒），测试注入固定值，不依赖系统时钟 */
  nowMs: number
  /** 最近 N 天（含今天），1..30 */
  days: number
  groupBy?: SessionUsageGroupBy
  /** 仅统计该真实模型；null/空 = 全部 */
  model?: string | null
}

export interface SessionUsageClientDeps {
  dataDir: () => string
  nodePath: () => string
  /** App 网关端口（默认 3213）；必须传给 CLI，否则 CLI 默认探 18789（同审批面 P0 坑） */
  port?: () => number
  /** 测试注入；默认 spawn 随包 Node 跑 openclaw.mjs */
  run?: (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd: string }
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  /** sessions list 单次 CLI 超时（冷查询 13–23s，应用冷启动资源争用下留足余量，默认 60s） */
  timeoutMs?: number
  /** 无缓存首调失败后的自动重试次数（默认 1，吃掉网关冷启动/一次性抖动） */
  retryCount?: number
  /** 重试前等待（毫秒，测试可注入为 0） */
  retryDelayMs?: number
  /** 缓存 TTL（默认 5 分钟） */
  cacheTtlMs?: number
  /** 时钟注入（测试用） */
  now?: () => number
  /** 延迟注入（测试用，默认真实 setTimeout） */
  sleep?: (ms: number) => Promise<void>
}

// ── 常量 ────────────────────────────────────────────────────────────────────

export const SESSION_USAGE_CACHE_TTL_MS = 5 * 60 * 1000
// 冷查询实测 13–23s；应用/网关冷启动争用 CPU/IO 时上浮明显，60s 给足余量避免误报超时。
export const SESSION_USAGE_TIMEOUT_MS = 60_000
export const SESSION_USAGE_RETRY_DELAY_MS = 1_500
export const SESSION_USAGE_MAX_DAYS = 30
export const SESSION_USAGE_DEFAULT_DAYS = 7
/** 模型缺失时的分段占位（UI 显示「未知模型」），与真实模型名命名空间隔离 */
export const NO_MODEL_SEGMENT = '__no_model__'

const AGENT_PREFIX_RE = /^agent:([^:]+)(?::|$)/
// marketing 项目会话形状：buildConversationUser 产出 conv:<projectId(UUID)>:<key>，
// UUID 必须紧跟 conv: 段；feiyu 直连（agent:feiyu:openai:<uuid>）/ dashboard（agent:main:dashboard:<uuid>）
// 里的 UUID 不是 projectId，不能用「任意段含 UUID」这种宽规则（实测会误判）。
const CONV_PROJECT_RE = /:conv:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i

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

/** 把一条 CLI 原始会话归一化成白名单记录；非法形状返回 null（调用方计数丢弃） */
export function normalizeSession(raw: unknown): SessionUsageRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const key = typeof item.key === 'string' ? item.key : ''
  if (!key) return null

  const updatedAt =
    typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : null
  const inputTokens = finiteNonNegative(item.inputTokens)
  const outputTokens = finiteNonNegative(item.outputTokens)
  const totalTokens = finiteNonNegative(item.totalTokens)
  const model = typeof item.model === 'string' && item.model ? item.model : null
  const agentId = typeof item.agentId === 'string' && item.agentId ? item.agentId : null

  return {
    key,
    updatedAt,
    inputTokens,
    outputTokens,
    totalTokens,
    model,
    agentId,
    kind: classifySessionKey(key),
    tokensMissing: totalTokens === null
  }
}

/** 解析 sessions list 的 JSON 输出：兼容 {sessions:[...]} 包装与裸数组；失败给可读 code */
export function parseSessionsOutput(stdout: string):
  | { ok: true; sessions: unknown[] }
  | { ok: false; code: SessionUsageFailureCode; message: string } {
  const text = String(stdout ?? '').trim()
  if (!text) return { ok: false, code: 'PARSE_FAILED', message: 'sessions CLI 没有输出' }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, code: 'PARSE_FAILED', message: 'sessions CLI 输出不是 JSON' }
  }
  // 网关侧报错：{ ok:false, error:{ message } }
  if (payload && typeof payload === 'object' && (payload as { ok?: unknown }).ok === false) {
    const message =
      (payload as { error?: { message?: unknown } })?.error?.message?.toString() ?? 'sessions CLI 返回失败'
    if (/ECONNREFUSED|not reachable|gateway not running|无法连接|未运行/i.test(message)) {
      return { ok: false, code: 'GATEWAY_UNREACHABLE', message: 'OpenClaw 网关未运行或端口不匹配，会话用量不可用' }
    }
    return { ok: false, code: 'CLI_FAILED', message: message.slice(0, 200) }
  }
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { sessions?: unknown })?.sessions)
      ? ((payload as { sessions: unknown[] }).sessions)
      : null
  if (!list) return { ok: false, code: 'PARSE_FAILED', message: 'sessions CLI 输出缺少 sessions 数组' }
  return { ok: true, sessions: list }
}

function clampDays(days: unknown): number {
  const n = typeof days === 'number' && Number.isFinite(days) ? Math.floor(days) : SESSION_USAGE_DEFAULT_DAYS
  if (n < 1) return 1
  if (n > SESSION_USAGE_MAX_DAYS) return SESSION_USAGE_MAX_DAYS
  return n
}

/**
 * 聚合（纯函数）：过滤时间窗 → 归日 → 按维度分段 → 累计。
 * 时间注入 nowMs，测试不依赖系统时钟；空 tokens 会话保留会话数但不进 token 合计。
 */
export function aggregateSessionUsage(
  records: SessionUsageRecord[],
  options: AggregateOptions
): SessionUsageSummary {
  const days = clampDays(options.days)
  const groupBy: SessionUsageGroupBy = options.groupBy === 'plugin' ? 'plugin' : 'model'
  const modelFilter = typeof options.model === 'string' && options.model ? options.model : null
  const nowMs = options.nowMs

  // 时间窗：[今天-(days-1) 的本地 00:00, now]。updatedAt 非法（null）归不到任何自然日，单列 unknown 日不丢弃。
  const today = new Date(nowMs)
  const startDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1))
  const startMs = startDay.getTime()

  // 预生成连续日期轴（含无数据日），UI 画等宽柱不需要自己补洞
  const dates: string[] = []
  for (let i = 0; i < days; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1) + i)
    dates.push(localDateKey(d.getTime()))
  }
  const unknownDate = 'unknown-date'

  const segmentOf = (r: SessionUsageRecord): string =>
    groupBy === 'plugin' ? r.kind : r.model ?? NO_MODEL_SEGMENT

  // key = `${date}${segment}` → 桶
  const bucketMap = new Map<string, SessionUsageBucket>()
  const segmentSet = new Set<string>()
  const modelSet = new Set<string>()
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    sessionCount: 0,
    emptyTokenSessions: 0,
    unknownDateSessions: 0
  }

  const ensureBucket = (date: string, segment: string): SessionUsageBucket => {
    const key = `${date}${segment}`
    let b = bucketMap.get(key)
    if (!b) {
      b = {
        segment,
        date,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        sessionCount: 0,
        emptyTokenSessions: 0
      }
      bucketMap.set(key, b)
    }
    return b
  }

  for (const r of records) {
    if (modelFilter && r.model !== modelFilter) continue

    // updatedAt 缺失：归「未知日期」桶（不进连续日期轴、不丢弃，PLAN §3.4.2）；
    // 落在窗外（未来/过旧）的正常记录才跳过。
    let date: string
    if (r.updatedAt === null) {
      date = unknownDate
    } else if (r.updatedAt < startMs || r.updatedAt > nowMs) {
      continue
    } else {
      date = localDateKey(r.updatedAt)
      if (!dates.includes(date)) continue // 理论被 startMs/nowMs 挡住，双保险
    }
    const segment = segmentOf(r)
    segmentSet.add(segment)
    if (r.model) modelSet.add(r.model)

    const b = ensureBucket(date, segment)
    b.sessionCount += 1
    totals.sessionCount += 1
    if (date === unknownDate) totals.unknownDateSessions += 1
    if (r.tokensMissing) {
      b.emptyTokenSessions += 1
      totals.emptyTokenSessions += 1
    } else {
      // totalTokens 是会话累计权威值，不重算；input/output 仅作辅助展示（可能为 null）。
      // Number.isFinite 是纵深防御：正常路径 normalizeSession 已保证有限数或 null，这里再挡一次
      // 绕过 normalize 直喂脏 record（NaN/Infinity）污染整列合计的情况。
      const total = r.totalTokens
      if (total !== null && Number.isFinite(total)) {
        b.totalTokens += total
        totals.totalTokens += total
      }
      if (r.inputTokens !== null && Number.isFinite(r.inputTokens)) {
        b.inputTokens += r.inputTokens
        totals.inputTokens += r.inputTokens
      }
      if (r.outputTokens !== null && Number.isFinite(r.outputTokens)) {
        b.outputTokens += r.outputTokens
        totals.outputTokens += r.outputTokens
      }
    }
  }

  // unknown-date 不进连续日期轴（它不是自然日），但仍出现在 buckets 里，UI 可选择提示
  const segments = [...segmentSet].sort((a, b2) => a.localeCompare(b2))
  // unknown-date 桶排到自然日之后（它不是 YYYY-MM-DD，字典序会错误地排到最前）
  const dateRank = (d: string): number => (d === unknownDate ? 1 : 0)
  const buckets = [...bucketMap.values()].sort((a, b2) => {
    const ra = dateRank(a.date)
    const rb = dateRank(b2.date)
    if (ra !== rb) return ra - rb
    if (a.date !== b2.date) return a.date.localeCompare(b2.date)
    return a.segment.localeCompare(b2.segment)
  })

  return {
    days,
    groupBy,
    modelFilter,
    dates,
    segments,
    buckets,
    totals,
    models: [...modelSet].sort((a, b2) => a.localeCompare(b2)),
    fetchedAt: nowMs,
    stale: false
  }
}

// ── 取数客户端（缓存 + 单飞 + 降级） ─────────────────────────────────────────

export function createSessionUsageClient(deps: SessionUsageClientDeps) {
  const timeoutMs = deps.timeoutMs ?? SESSION_USAGE_TIMEOUT_MS
  const cacheTtlMs = deps.cacheTtlMs ?? SESSION_USAGE_CACHE_TTL_MS
  const retryCount = deps.retryCount ?? 1
  const retryDelayMs = deps.retryDelayMs ?? SESSION_USAGE_RETRY_DELAY_MS
  const clock = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))

  // 最近一次成功结果（即便过期也保留，失败时回落 stale）
  let lastRecords: SessionUsageRecord[] | null = null
  let lastFetchedAt: number | null = null
  let cachedAt = 0
  // 单飞：并发 summary() 复用同一个 in-flight Promise
  let inflight: Promise<SessionUsageResult> | null = null

  const run =
    deps.run ??
    ((command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd: string }) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        let stdout = ''
        let stderr = ''
        let settled = false
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        // 必须声明 utf8：逐 chunk String(chunk) 在多字节字符跨块时会出 U+FFFD
        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            child.kill()
          } catch {
            /* 忽略 kill 失败 */
          }
          resolve({ code: -1, stdout, stderr })
        }, options.timeoutMs)
        child.stdout?.on('data', (chunk: string) => {
          stdout += chunk
        })
        child.stderr?.on('data', (chunk: string) => {
          stderr += chunk
        })
        child.on('error', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ code: -2, stdout, stderr })
        })
        child.on('close', (code) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ code: typeof code === 'number' ? code : -3, stdout, stderr })
        })
      }))

  const cliEntry = (dataDir: string): string =>
    join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs')

  async function fetchSessions(): Promise<SessionUsageResult> {
    const dataDir = deps.dataDir()
    const nodePath = deps.nodePath()
    // 注入了 run（测试）时不校验本地文件，便于纯单测
    if (!deps.run && (!nodePath || !existsSync(nodePath))) {
      return failWithFallback('CLI_FAILED', '无法启动 OpenClaw CLI（随包 Node 未就绪）')
    }
    const port = deps.port?.() ?? 3213
    let result: { code: number; stdout: string; stderr: string }
    try {
      result = await run(nodePath, [cliEntry(dataDir), 'sessions', 'list', '--json', '--all-agents', '--limit', 'all'], {
        env: {
          ...buildOpenClawEnv(dataDir, nodePath),
          // P0：CLI 默认探 18789；App 网关在 3213，必须显式传端口
          OPENCLAW_GATEWAY_PORT: String(port)
        },
        timeoutMs,
        cwd: join(dataDir, 'openclaw')
      })
    } catch {
      return failWithFallback('CLI_FAILED', 'sessions CLI 调用异常')
    }

    if (result.code === -1) return failWithFallback('CLI_TIMEOUT', `会话用量查询超时（>${timeoutMs}ms）`)
    if (result.code === -2) return failWithFallback('CLI_FAILED', '无法启动 OpenClaw CLI（检查随包 Node 是否就绪）')
    // 非零退出（含 close 给不出 code 的 -3）：不能因为 stdout 碰巧带 JSON 就吞成成功。
    // 若 stdout 是结构化错误（如网关不可达的 {ok:false,error}），保留其精确 code；否则按 CLI_FAILED。
    if (result.code !== 0) {
      if (result.stdout.trim()) {
        const parsedErr = parseSessionsOutput(result.stdout)
        if (!parsedErr.ok) return failWithFallback(parsedErr.code, parsedErr.message)
      }
      // stderr 只进主进程日志做排障，不回渲染端（可能含本地路径）
      if (result.stderr.trim()) console.warn(`[sessionUsage] sessions list 非零退出(${result.code})：${result.stderr.slice(0, 300)}`)
      return failWithFallback('CLI_FAILED', `sessions CLI 退出码 ${result.code}`)
    }

    const parsed = parseSessionsOutput(result.stdout)
    if (!parsed.ok) return failWithFallback(parsed.code, parsed.message)

    const records = parsed.sessions
      .map(normalizeSession)
      .filter((r): r is SessionUsageRecord => r !== null)
    const fetchedAt = clock()
    lastRecords = records
    lastFetchedAt = fetchedAt
    cachedAt = fetchedAt
    return { ok: true, records, fetchedAt, stale: false }
  }

  function failWithFallback(
    code: SessionUsageFailureCode,
    message: string
  ): SessionUsageResult {
    // 有旧缓存（哪怕已过期）就回落，标注 stale；面板仍能看上一次数据而不是白屏
    if (lastRecords && lastFetchedAt !== null) {
      return { ok: true, records: lastRecords, fetchedAt: lastFetchedAt, stale: true }
    }
    return { ok: false, code, message, stale: null, staleFetchedAt: null }
  }

  /**
   * 取会话列表（带缓存/单飞/重试/降级）。
   * - 缓存未过期：直接返回，不 spawn；
   * - 过期或首调：单飞合并并发，只起一次 CLI；
   * - 无缓存首调失败：自动重试 retryCount 次（网关冷启动/一次性抖动），有旧缓存则直接回落 stale 不重试；
   * - 重试仍失败：有旧缓存回落 stale，无缓存回失败信封。
   */
  async function summary(): Promise<SessionUsageResult> {
    const now = clock()
    if (lastRecords && now - cachedAt < cacheTtlMs) {
      return { ok: true, records: lastRecords, fetchedAt: lastFetchedAt ?? now, stale: false }
    }
    if (inflight) return inflight
    inflight = fetchWithRetry().finally(() => {
      inflight = null
    })
    return inflight
  }

  /** 仅在「无任何缓存」时重试：有旧缓存的失败已由 failWithFallback 回落 stale，重试无意义 */
  async function fetchWithRetry(): Promise<SessionUsageResult> {
    let last: SessionUsageResult = await fetchSessions()
    for (let attempt = 0; attempt < retryCount && last.ok === false; attempt++) {
      await sleep(retryDelayMs)
      last = await fetchSessions()
    }
    return last
  }

  /**
   * 预热：网关就绪后静默拉一次填缓存，让用户打开面板时大概率直接命中。
   * 已在缓存有效期内则跳过；任何失败都吞掉（预热不应抛错打扰主流程，下次 summary 仍会正常尝试）。
   */
  async function prewarm(): Promise<void> {
    const now = clock()
    if (lastRecords && now - cachedAt < cacheTtlMs) return
    try {
      await summary()
    } catch {
      // 预热失败静默：缓存仍为空时，用户首次打开会走正常 summary + 重试/降级
    }
  }

  /** 测试/诊断用：只读当前缓存状态，不触发 CLI */
  function cacheState(): { hasCache: boolean; ageMs: number | null; fetchedAt: number | null } {
    return {
      hasCache: lastRecords !== null,
      ageMs: lastFetchedAt === null ? null : clock() - cachedAt,
      fetchedAt: lastFetchedAt
    }
  }

  return { summary, prewarm, cacheState }
}

export type SessionUsageClient = ReturnType<typeof createSessionUsageClient>
