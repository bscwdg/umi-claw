// electron/main/ipc/host/sessionUsage.ts —— 模型用量观测 IPC（PLAN-5.0-AI §3.4 Phase 2.6）
//
// 只做透传 + 参数校验 + 信封：真正的取数（只读 agent 库/缓存/单飞/降级）在 services/sessionUsage.ts，
// 纯聚合也在那里。本文件不 import electron，可被 accept 用 fake registrar 直接打行为。
//
// 范围硬约束（PLAN §3.4.1）：days 与自定义区间二选一，统一夹紧到最大 30 天；
// 自定义区间长度 >30 天或起止非法一律 VALIDATION_ERROR（渲染端只按 code 分支）。
// 分桶：同一自然日 → hour（凌晨到当前小时，最多 24 根柱）；跨日 → day。

import { ERROR_CODES, type ErrorCode } from '../../services/errors'
import type {
  SessionUsageClient,
  SessionUsageFailureCode,
  UsageBucketKind
} from '../../services/sessionUsage'
import {
  SESSION_USAGE_MAX_DAYS,
  aggregateSessionUsage,
  localDateKey
} from '../../services/sessionUsage'
import { withTracedIpc, type HostIpcRegistrar } from './types'

export const SESSION_USAGE_CHANNELS = {
  summary: 'usage:sessions:summary'
} as const

export interface SessionSummaryRequest {
  /** 最近 N 天（含今天）；与 startMs/endMs 二选一 */
  days?: unknown
  /** 自定义区间起（毫秒，含） */
  startMs?: unknown
  /** 自定义区间止（毫秒，含） */
  endMs?: unknown
  /** 分桶粒度；缺省按窗口是否同一天推导 */
  bucket?: unknown
  /** 仅统计该真实模型 */
  model?: unknown
  /** 可接受的缓存年龄（毫秒）；缺省用服务端默认 30 分钟 */
  maxAgeMs?: unknown
  /** true = 强制重新取数 */
  refresh?: unknown
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } }

export interface SessionUsageIpcDeps {
  client: Pick<SessionUsageClient, 'summary'>
  /** 时钟注入（测试用） */
  now?: () => number
}

function fail(code: ErrorCode, message: string): Envelope<never> {
  return { ok: false, error: { code, message } }
}

function isFiniteMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 把请求解析成聚合窗口（天数 + 起止毫秒）。
 * @returns 天数（1..30）、窗口起止；非法返回可读文案
 */
export function resolveSummaryWindow(
  payload: SessionSummaryRequest,
  nowMs: number
):
  | { ok: true; kind: 'days' | 'custom'; days: number; startMs: number; endMs: number }
  | { ok: false; message: string } {
  const hasStart = payload.startMs !== undefined && payload.startMs !== null
  const hasEnd = payload.endMs !== undefined && payload.endMs !== null
  if (hasStart !== hasEnd) {
    return { ok: false, message: '自定义区间必须同时提供 startMs 与 endMs' }
  }

  if (hasStart && hasEnd) {
    if (!isFiniteMs(payload.startMs) || !isFiniteMs(payload.endMs)) {
      return { ok: false, message: 'startMs/endMs 必须是有限毫秒数' }
    }
    const startMs = Math.min(payload.startMs, payload.endMs)
    const endMs = Math.max(payload.startMs, payload.endMs)
    if (endMs > nowMs) return { ok: false, message: 'endMs 不能晚于当前时间' }
    if (startMs > nowMs) return { ok: false, message: 'startMs 不能晚于当前时间' }
    const spanDays = Math.floor((endMs - startMs) / 86_400_000) + 1
    if (spanDays > SESSION_USAGE_MAX_DAYS) {
      return { ok: false, message: `自定义区间最长 ${SESSION_USAGE_MAX_DAYS} 天` }
    }
    if (spanDays < 1) return { ok: false, message: '自定义区间长度至少 1 天' }
    return { ok: true, kind: 'custom', days: spanDays, startMs, endMs }
  }

  const rawDays = payload.days
  const days =
    rawDays === undefined || rawDays === null ? 7 : typeof rawDays === 'number' ? Math.floor(rawDays) : NaN
  if (!Number.isFinite(days)) return { ok: false, message: 'days 必须是数字' }
  if (days < 1 || days > SESSION_USAGE_MAX_DAYS) {
    return { ok: false, message: `days 取值范围 1..${SESSION_USAGE_MAX_DAYS}` }
  }
  // 最近 N 天（含今天）：起点是 (今天-(N-1)) 的本地 0 点，终点是 now（含）
  const today = new Date(nowMs)
  const startDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1))
  return { ok: true, kind: 'days', days, startMs: startDay.getTime(), endMs: nowMs }
}

/**
 * 解析分桶粒度：显式 hour/day 优先；缺省/非法按「窗口是否同一自然日」推导。
 * hour 只对同一天有意义（跨日会出现 48+ 根柱），跨日时回落 day。
 */
export function resolveBucketKind(
  requested: unknown,
  startMs: number,
  endMs: number
): UsageBucketKind {
  const auto: UsageBucketKind = localDateKey(startMs) === localDateKey(endMs) ? 'hour' : 'day'
  if (requested !== 'hour' && requested !== 'day') return auto
  if (requested === 'hour' && localDateKey(startMs) !== localDateKey(endMs)) return 'day'
  return requested
}

function clampMaxAgeMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
}

function mapFailureCode(code: SessionUsageFailureCode): ErrorCode {
  return code === 'READ_TIMEOUT' ? ERROR_CODES.OPENCLAW_TIMEOUT : ERROR_CODES.OPENCLAW_NOT_READY
}

export function registerSessionUsageIpc(ipc: HostIpcRegistrar, deps: SessionUsageIpcDeps): void {
  ipc = withTracedIpc(ipc)
  const clock = deps.now ?? (() => Date.now())

  ipc.handle(SESSION_USAGE_CHANNELS.summary, async (_event, payload: SessionSummaryRequest = {}) => {
    const nowMs = Math.max(0, clock())
    const window0 = resolveSummaryWindow(payload, nowMs)
    if (!window0.ok) return fail(ERROR_CODES.VALIDATION_ERROR, window0.message)

    const bucket = resolveBucketKind(payload.bucket, window0.startMs, window0.endMs)
    const model = typeof payload.model === 'string' && payload.model ? payload.model : null
    // 「最近 N 天」的 endMs 每次都是 now，直接做缓存键会永不命中：
    // 用 days + 本地起始日做键（同一天内不同时刻共享缓存；跨 0 点自然换键）。
    const cacheKey =
      window0.kind === 'days'
        ? `days:${window0.days}:${localDateKey(window0.startMs)}`
        : `${window0.startMs}:${window0.endMs}`

    const result = await deps.client.summary({
      startMs: window0.startMs,
      endMs: window0.endMs,
      maxAgeMs: clampMaxAgeMs(payload.maxAgeMs),
      refresh: payload.refresh === true,
      cacheKey
    })
    if (!result.ok) {
      // 取数失败且无旧缓存：映射到可读 code（不把本地路径/堆栈回给渲染端）
      return fail(mapFailureCode(result.code), result.message)
    }

    const aggregate = aggregateSessionUsage(result.records, {
      startMs: window0.startMs,
      endMs: window0.endMs,
      bucket,
      model
    })
    const data = {
      ...aggregate,
      window: {
        startMs: window0.startMs,
        endMs: window0.endMs,
        days: window0.days,
        maxDays: SESSION_USAGE_MAX_DAYS
      },
      // 取数层的 fetchedAt/stale 才是真实元数据
      fetchedAt: result.fetchedAt,
      stale: result.stale
    }
    return { ok: true, data }
  })
}
