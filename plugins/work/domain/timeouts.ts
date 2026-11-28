// plugins/work/domain/timeouts.ts —— work 三入口的流式超时分档（首 chunk / 整体）
//
// 为什么单独抽出来：问答、工具箱、日报的等待预算不同（问答最急、日报最慢），
// 且必须能被插件配置覆盖。写死在各自 Manager 里会让调参变成改三个文件；
// 从 env 读又违反分层（Manager 只吃注入依赖，不读环境）。
// 所以默认值集中在本文件，配置由装配层（runtime ← 插件 main ← ctx.config）解析后注入，
// Manager 只把解析结果原样透给 gateway。
//
// 与 gateway 的接口：按次超时以 `idleTimeoutMs`（等首 chunk / 空闲）与
// `totalTimeoutMs`（整条生成）两个可选字段挂在 chat 入参上（`GatewayChatInput` 已声明，
// 由 GatewayClient 执行中止），见 electron/main/services/gateway/types.ts。

/** 单次流的分档超时：等首 chunk / 整条生成 */
export interface StreamTimeoutProfile {
  /** 首 chunk 等待上限（传给 gateway 的 per-call idleTimeoutMs） */
  idleTimeoutMs: number
  /** 整条流上限（传给 gateway 的 per-call totalTimeoutMs） */
  totalTimeoutMs: number
}

/** 三个入口各自的超时分档 */
export interface WorkStreamTimeouts {
  qa: StreamTimeoutProfile
  tools: StreamTimeoutProfile
  reports: StreamTimeoutProfile
}

/** 默认分档（v6 §四·W1 拍板值）：问答 30s/120s、工具箱 60s/180s、日报 90s/240s */
export const WORK_STREAM_TIMEOUT_DEFAULTS: WorkStreamTimeouts = {
  qa: { idleTimeoutMs: 30_000, totalTimeoutMs: 120_000 },
  tools: { idleTimeoutMs: 60_000, totalTimeoutMs: 180_000 },
  reports: { idleTimeoutMs: 90_000, totalTimeoutMs: 240_000 }
}

/** 把分档展开成 gateway 入参字段（Manager 调 createChatStream 时展开进 input） */
export function streamTimeoutFields(profile: StreamTimeoutProfile): {
  idleTimeoutMs: number
  totalTimeoutMs: number
} {
  return { idleTimeoutMs: profile.idleTimeoutMs, totalTimeoutMs: profile.totalTimeoutMs }
}

/** 正数毫秒：接受数字或数字字符串（插件配置落盘是 JSON，可能被手改成字符串）；其余视为非法 */
function positiveMs(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.floor(n)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 解析单档：缺字段/非法值回落默认；`idle > total` 时把 idle 夹到 total。
 *
 * 为什么要夹：首 chunk 预算不可能大于整体预算——手改配置写成 300s/120s 时，
 * 若不夹，整体超时先触发，用户会看到「生成太慢」而永远等不到「模型不出字」那一态。
 */
export function resolveStreamTimeoutProfile(
  raw: unknown,
  fallback: StreamTimeoutProfile
): StreamTimeoutProfile {
  const src = asRecord(raw)
  const total = positiveMs(src.totalTimeoutMs) ?? fallback.totalTimeoutMs
  const idle = positiveMs(src.idleTimeoutMs) ?? fallback.idleTimeoutMs
  return { idleTimeoutMs: Math.min(idle, total), totalTimeoutMs: total }
}

/** 解析三档（插件配置里的 `streamTimeouts` 整块；缺失/非法逐档回落默认） */
export function resolveWorkStreamTimeouts(raw: unknown): WorkStreamTimeouts {
  const src = asRecord(raw)
  return {
    qa: resolveStreamTimeoutProfile(src.qa, WORK_STREAM_TIMEOUT_DEFAULTS.qa),
    tools: resolveStreamTimeoutProfile(src.tools, WORK_STREAM_TIMEOUT_DEFAULTS.tools),
    reports: resolveStreamTimeoutProfile(src.reports, WORK_STREAM_TIMEOUT_DEFAULTS.reports)
  }
}
