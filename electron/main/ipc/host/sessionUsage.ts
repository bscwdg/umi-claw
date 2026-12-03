// electron/main/ipc/host/sessionUsage.ts —— 会话用量观测 IPC（PLAN-5.0-AI §3.4 Phase 2.5）
//
// 只做透传 + 参数校验 + 信封：真正的取数（CLI/缓存/单飞/降级）在 services/sessionUsage.ts，
// 纯聚合也在那里。本文件不 import electron，可被 accept 用 fake registrar 直接打行为。
//
// 范围硬约束（PLAN §3.4.1）：days 与自定义区间二选一，统一夹紧到最大 30 天；
// 自定义区间长度 >30 天或起止非法一律 VALIDATION_ERROR（渲染端只按 code 分支）。

import { ERROR_CODES, type ErrorCode } from '../../services/errors'
import type {
  SessionUsageClient,
  SessionUsageGroupBy,
  SessionUsageSummary
} from '../../services/sessionUsage'
import { SESSION_USAGE_MAX_DAYS, aggregateSessionUsage } from '../../services/sessionUsage'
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
  model?: unknown
  groupBy?: unknown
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
 * 把请求解析成聚合窗口（天数 + 锚点）。
 * @returns 天数（1..30）与窗口起点；非法返回错误文案
 */
export function resolveSummaryWindow(
  payload: SessionSummaryRequest,
  nowMs: number
): { ok: true; days: number; anchorMs: number } | { ok: false; message: string } {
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
    if (endMs > nowMs) {
      // 未来终点不允许：锚到当前时刻，避免把未来日画进图表
      return { ok: false, message: 'endMs 不能晚于当前时间' }
    }
    const spanDays = Math.floor((endMs - startMs) / 86_400_000) + 1
    if (spanDays > SESSION_USAGE_MAX_DAYS) {
      return { ok: false, message: `自定义区间最长 ${SESSION_USAGE_MAX_DAYS} 天` }
    }
    if (spanDays < 1) return { ok: false, message: '自定义区间长度至少 1 天' }
    // 用「锚点 endMs + days=spanDays」复用同一条聚合路径；nowMs 传 endMs 作为窗口右端
    return { ok: true, days: spanDays, anchorMs: endMs }
  }

  const rawDays = payload.days
  const days =
    rawDays === undefined || rawDays === null ? 7 : typeof rawDays === 'number' ? Math.floor(rawDays) : NaN
  if (!Number.isFinite(days)) return { ok: false, message: 'days 必须是数字' }
  if (days < 1 || days > SESSION_USAGE_MAX_DAYS) {
    return { ok: false, message: `days 取值范围 1..${SESSION_USAGE_MAX_DAYS}` }
  }
  return { ok: true, days, anchorMs: nowMs }
}

export function registerSessionUsageIpc(ipc: HostIpcRegistrar, deps: SessionUsageIpcDeps): void {
  ipc = withTracedIpc(ipc)
  const clock = deps.now ?? (() => Date.now())

  ipc.handle(SESSION_USAGE_CHANNELS.summary, async (_event, payload: SessionSummaryRequest = {}) => {
    const nowMs = clock()
    const window0 = resolveSummaryWindow(payload, nowMs)
    if (!window0.ok) return fail(ERROR_CODES.VALIDATION_ERROR, window0.message)

    const groupBy: SessionUsageGroupBy = payload.groupBy === 'plugin' ? 'plugin' : 'model'
    const model = typeof payload.model === 'string' && payload.model ? payload.model : null

    const result = await deps.client.summary()
    if (!result.ok) {
      // 取数失败且无旧缓存：映射到可读 code（不把本地路径/堆栈回给渲染端）
      const code: ErrorCode =
        result.code === 'CLI_TIMEOUT' ? ERROR_CODES.OPENCLAW_TIMEOUT : ERROR_CODES.OPENCLAW_NOT_READY
      return fail(code, result.message)
    }

    const summary: SessionUsageSummary = aggregateSessionUsage(result.records, {
      nowMs: window0.anchorMs,
      days: window0.days,
      groupBy,
      model
    })
    // 取数层的 stale/fetchedAt 才是真实元数据，覆盖聚合里按锚点填的占位值
    summary.fetchedAt = result.fetchedAt
    summary.stale = result.stale
    const data = {
      ...summary,
      window: { days: window0.days, anchorMs: window0.anchorMs, maxDays: SESSION_USAGE_MAX_DAYS }
    }
    return { ok: true, data }
  })
}
