// 启动耗时历史统计（纯函数，便于验收）
//
// 目的：让 UI 在长启动时能给出「预计还需 N 秒」的估算，而不是只显示已等时长。
// 数据只存最近若干次「spawn→核心就绪」耗时，不涉及任何用户内容。
// 格式版本 v2：旧 v1 存的是「spawn→/health（liveness）」假就绪耗时（31–79s），
// 与真实核心就绪（可达数百秒）不是一个口径，读盘时按版本隔离，绝不混入新 ETA。

const STARTUP_STATS_VERSION = 2

/** 最多保留多少次历史样本 */
export const MAX_STARTUP_SAMPLES = 5
/** 估算时取最近多少次的中位数（历史越长越稳，但太久以前的可能不准） */
const ESTIMATE_WINDOW = 3

/** 把文件里的任意 JSON 规范成「正数毫秒数组」；坏数据一律当空 */
export function normalizeStartupDurations(raw: unknown): number[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { durations?: unknown }).durations)
      ? (raw as { durations: unknown[] }).durations
      : []
  return list
    .map((v) => (typeof v === 'number' ? v : Number(v)))
    .filter((v) => Number.isFinite(v) && v > 0)
    .slice(-MAX_STARTUP_SAMPLES)
}

/** 追加一次样本（保留最近 MAX_STARTUP_SAMPLES 次） */
export function appendStartupDuration(existing: unknown, durationMs: number): number[] {
  const normalized = normalizeStartupDurations(existing)
  if (!Number.isFinite(durationMs) || durationMs <= 0) return normalized
  return [...normalized, Math.round(durationMs)].slice(-MAX_STARTUP_SAMPLES)
}

/** 中位数（空数组返回 undefined） */
export function medianOf(values: number[]): number | undefined {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

/**
 * 估算本次启动总耗时。
 * - 样本 ≤2 次：用「最近一次」（机器状态可能刚变化，避免被一次异常值带偏）；
 * - 样本 ≥3 次：取最近 ESTIMATE_WINDOW 次的中位数。
 */
export function estimateStartupMs(durations: number[]): number | undefined {
  const normalized = normalizeStartupDurations(durations)
  if (!normalized.length) return undefined
  if (normalized.length <= 2) return normalized[normalized.length - 1]
  return medianOf(normalized.slice(-ESTIMATE_WINDOW))
}

/** 解析落盘内容（JSON 字符串）：只接受当前版本（v2）文件样本，旧 v1 一律当空 */
export function parseStartupStats(raw: string | null | undefined): number[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; durations?: unknown } | null
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STARTUP_STATS_VERSION) return []
    return normalizeStartupDurations(parsed.durations)
  } catch {
    return []
  }
}

/** 序列化落盘内容 */
export function serializeStartupStats(durations: number[]): string {
  return `${JSON.stringify({ version: STARTUP_STATS_VERSION, durations: normalizeStartupDurations(durations) }, null, 2)}\n`
}
