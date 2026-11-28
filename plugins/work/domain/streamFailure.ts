// plugins/work/domain/streamFailure.ts —— 工作域流式失败的统一判别（只读 code + details.reason）
//
// 为什么单独抽：问答、工具箱、日报三个入口，加上渲染端三态提示，必须对「为什么失败」
// 用同一套口径——否则同一个超时在日志与 UI 里会被解释成不同原因。
//
// 硬规则：**禁止解析 message**（message 是给人看的，网关换措辞就失效）；
// 判别只依赖 ERROR_CODES 的 code 与 details.reason，reason 可能是
// `timeout` / `idle-timeout` / `total-timeout`（超时档位由 timeouts.ts 注入）。

import { ERROR_CODES } from '../../../plugin-sdk/src/official-errors'

/** 三态失败 + 兜底态 */
export type WorkStreamFailureKind =
  /** 网关/模型没响应：连不上、鉴权失败、请求阶段超时 */
  | 'gateway-silent'
  /** 模型一直不出字：流已建立但空闲超时（首 chunk 没来） */
  | 'model-silent'
  /** 生成太慢已中止：整条流超时 */
  | 'too-slow'
  /** 其它失败：流被截断 / 上游错误 / 未知异常 */
  | 'failed'

/** gateway 在 `details.reason` 上的时间判别值（total 由 Lead 在 gateway 侧补齐） */
export const WORK_TIMEOUT_REASONS = {
  request: 'timeout',
  idle: 'idle-timeout',
  total: 'total-timeout'
} as const

/** 三态失败文案（UI 与日志共用；三种固定口语，其它失败给「生成失败」） */
export const WORK_STREAM_FAILURE_TEXT: Record<WorkStreamFailureKind, string> = {
  'gateway-silent': '网关/模型没响应',
  'model-silent': '模型一直不出字',
  'too-slow': '生成太慢已中止',
  failed: '生成失败'
}

/** 渲染端/日志用的失败视图：固定文案 + 仅兜底态附原始 message（不作为分支依据） */
export interface WorkStreamFailureView {
  kind: WorkStreamFailureKind
  /** 主文案（三种超时态为固定口语） */
  text: string
  /** 补充说明：只有兜底态保留原始 message，超时三态不追网关原文 */
  detail: string | null
}

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code ? code : null
}

function reasonOf(error: unknown): string | null {
  const details = (error as { details?: unknown } | null | undefined)?.details
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  const reason = (details as { reason?: unknown }).reason
  return typeof reason === 'string' && reason ? reason : null
}

function messageOf(error: unknown): string | null {
  if (typeof error === 'string') return error || null
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message ? message : null
}

/**
 * 失败判别：**先 reason 再 code**。
 *
 * 为什么 reason 优先：同一个 OPENCLAW_TIMEOUT 要分成「网关没响应 / 模型不出字 / 太慢」
 * 三种用户可理解的原因，code 分不出来，只有 reason 能。
 */
export function classifyStreamFailure(error: unknown): WorkStreamFailureKind {
  const reason = reasonOf(error)
  if (reason === WORK_TIMEOUT_REASONS.total) return 'too-slow'
  if (reason === WORK_TIMEOUT_REASONS.idle) return 'model-silent'
  if (reason === WORK_TIMEOUT_REASONS.request) return 'gateway-silent'

  const code = codeOf(error)
  if (code === ERROR_CODES.OPENCLAW_TIMEOUT) return 'gateway-silent'
  if (code === ERROR_CODES.OPENCLAW_NOT_READY) return 'gateway-silent'
  if (code === ERROR_CODES.OPENCLAW_AUTH_ERROR) return 'gateway-silent'
  return 'failed'
}

/** 失败 → 视图（渲染端三态提示的唯一入口） */
export function describeStreamFailure(error: unknown): WorkStreamFailureView {
  const kind = classifyStreamFailure(error)
  return {
    kind,
    text: WORK_STREAM_FAILURE_TEXT[kind],
    // 兜底态才带 message：让「流被截断」这类信息可见，同时不把网关原文混进三种固定文案
    detail: kind === 'failed' ? messageOf(error) : null
  }
}
