// electron/main/character/usage.ts —— 角色自建每日四类调用计数 + token 估算（纯 Node，可单测）
//
// 为什么自建：work 插件的 usage 估算是域内数据，角色模块没有消费方；设置页/告警需要「角色今天
// 分别调了多少次模型」，且必须重启不清零（落 fish:v2:usage）。这里只做**粗略估算**（字符数/4），
// 不追求与供应商账单一致；分类固定为聊天/记忆/信号/语音判定四类（PLAN-FISH-CHARACTER §13.2-12）。
//
// 纯逻辑：输入 usage 快照 + 事件，输出新快照；读写由 store/manager 负责。

export const USAGE_CATEGORIES = ['chat', 'memory', 'signals', 'voice'] as const
export type UsageCategory = (typeof USAGE_CATEGORIES)[number]

/** 保留最近 30 天（与状态历史同口径） */
export const USAGE_DAY_RETENTION = 30
/** 单日估算 token 超过该值 → 当天告警一次（不做硬拦截，避免误伤正常长聊） */
export const USAGE_DAILY_TOKEN_ALERT = 100_000

export interface UsageCounters {
  calls: Record<UsageCategory, number>
  tokens: Record<UsageCategory, number>
}

export interface UsageDay extends UsageCounters {
  /** 当天是否已发过超限告警（每天最多一次） */
  alerted?: boolean
}

export interface UsageState {
  version: 1
  days: Record<string, UsageDay>
}

export function emptyUsage(): UsageState {
  return { version: 1, days: {} }
}

export function emptyCounters(): UsageCounters {
  const calls = {} as Record<UsageCategory, number>
  const tokens = {} as Record<UsageCategory, number>
  for (const category of USAGE_CATEGORIES) {
    calls[category] = 0
    tokens[category] = 0
  }
  return { calls, tokens }
}

export function isUsageCategory(raw: unknown): raw is UsageCategory {
  return typeof raw === 'string' && (USAGE_CATEGORIES as readonly string[]).includes(raw)
}

/**
 * 粗略 token 估算：中文/英文混排都按字符数 / 4 向上取整（供应商一般 1 token≈3-4 字符）。
 * 空文本返回 0；单次上限夹到 1_000_000，防坏输入污染统计。
 */
export function estimateTokens(text: unknown): number {
  const value = typeof text === 'string' ? text : ''
  if (!value) return 0
  return Math.min(1_000_000, Math.max(1, Math.ceil(value.length / 4)))
}

/** 清洗 usage 快照：只保留 30 天内、已知分类、有限非负数；坏数据不崩 */
export function sanitizeUsage(raw: unknown, todayKey: string): UsageState {
  const state = emptyUsage()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state
  const days = (raw as { days?: unknown }).days
  if (!days || typeof days !== 'object' || Array.isArray(days)) return state
  const keep = recentDayKeys(todayKey, USAGE_DAY_RETENTION)
  for (const [dayKey, value] of Object.entries(days as Record<string, unknown>)) {
    if (!keep.has(dayKey)) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const counters = emptyCounters()
    const calls = (value as { calls?: unknown }).calls
    const tokens = (value as { tokens?: unknown }).tokens
    for (const category of USAGE_CATEGORIES) {
      const call = calls && typeof calls === 'object' ? (calls as Record<string, unknown>)[category] : 0
      const token = tokens && typeof tokens === 'object' ? (tokens as Record<string, unknown>)[category] : 0
      counters.calls[category] =
        typeof call === 'number' && Number.isFinite(call) && call > 0 ? Math.min(1_000_000, Math.floor(call)) : 0
      counters.tokens[category] =
        typeof token === 'number' && Number.isFinite(token) && token > 0 ? Math.min(1_000_000_000, Math.floor(token)) : 0
    }
    state.days[dayKey] = {
      ...counters,
      alerted: (value as { alerted?: unknown }).alerted === true
    }
  }
  return state
}

function recentDayKeys(todayKey: string, days: number): Set<string> {
  const out = new Set<string>()
  const base = parseDayKey(todayKey)
  if (!base) return out
  for (let i = 0; i < days; i += 1) {
    const d = new Date(base)
    d.setDate(d.getDate() - i)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    out.add(`${y}-${m}-${day}`)
  }
  return out
}

function parseDayKey(dayKey: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey ?? ''))
  if (!m) return 0
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
}

export interface RecordUsageInput {
  category: UsageCategory
  tokens: number
  dayKey: string
}

export interface RecordUsageResult {
  state: UsageState
  /** 本次是否触发当天第一次超限告警 */
  alerted: boolean
  today: UsageDay
}

/** 记一次模型调用；返回新快照 + 是否当天首次超限 */
export function recordUsage(state: UsageState, input: RecordUsageInput): RecordUsageResult {
  const dayKey = input.dayKey
  const current = state.days[dayKey] ?? emptyCounters()
  const tokens =
    typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens > 0
      ? Math.min(1_000_000, Math.floor(input.tokens))
      : 0
  const next: UsageState = {
    version: 1,
    days: { ...state.days }
  }
  const day: UsageDay = {
    calls: { ...current.calls },
    tokens: { ...current.tokens },
    alerted: current.alerted === true
  }
  if (isUsageCategory(input.category)) {
    day.calls[input.category] += 1
    day.tokens[input.category] += tokens
  }
  const total = totalTokens(day)
  let alerted = false
  if (total >= USAGE_DAILY_TOKEN_ALERT && !day.alerted) {
    day.alerted = true
    alerted = true
  }
  next.days[dayKey] = day
  return { state: pruneUsage(next, dayKey), alerted, today: day }
}

export function totalTokens(day: UsageCounters | undefined): number {
  if (!day) return 0
  return USAGE_CATEGORIES.reduce((sum, category) => sum + (day.tokens[category] ?? 0), 0)
}

export function totalCalls(day: UsageCounters | undefined): number {
  if (!day) return 0
  return USAGE_CATEGORIES.reduce((sum, category) => sum + (day.calls[category] ?? 0), 0)
}

/** 只保留最近 30 天 */
export function pruneUsage(state: UsageState, todayKey: string): UsageState {
  const keep = recentDayKeys(todayKey, USAGE_DAY_RETENTION)
  const days: Record<string, UsageDay> = {}
  for (const [key, day] of Object.entries(state.days)) {
    if (keep.has(key)) days[key] = day
  }
  return { version: 1, days }
}

export interface UsageSummary {
  day: string
  dayKey: string
  calls: Record<UsageCategory, number>
  tokens: Record<UsageCategory, number>
  totalCalls: number
  totalTokens: number
  alertThreshold: number
  alerted: boolean
}

export function usageSummary(state: UsageState, dayKey: string): UsageSummary {
  const current = state.days[dayKey] ?? emptyCounters()
  return {
    day: dayKey,
    dayKey,
    calls: { ...current.calls },
    tokens: { ...current.tokens },
    totalCalls: totalCalls(current),
    totalTokens: totalTokens(current),
    alertThreshold: USAGE_DAILY_TOKEN_ALERT,
    alerted: (state.days[dayKey]?.alerted ?? false) === true
  }
}
