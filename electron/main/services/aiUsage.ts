// electron/main/services/aiUsage.ts —— 统一 usage 标准化（PLAN-5.0-AI-CAPABILITY P1-3）
//
// 为什么需要：网关回的是 snake_case 原始 usage，营销/日报/eval 各自映射会漂移，
// 而且「缺失」和「真的 0」必须能区分。这里只做纯函数标准化：
//   - 不 import electron / 不读写文件 / 不新建表 / 不新增 IPC；
//   - `complete: false` 是诚实口径：chat completions 的 usage 只反映末轮模型调用，
//     不能当成整轮 Agent 成本（见 PLAN §6.1）。
//
// 官方插件经 `@umi/plugin-sdk/official-gateway` 使用；第三方 public SDK 本轮不暴露。

import type { AiUsage, AiUsageSource, GatewayUsage } from './gateway/types'

export interface AiUsageOptions {
  source?: AiUsageSource
  model?: string | null
  scope?: AiUsage['scope']
  complete?: boolean
}

function toToken(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

/**
 * 原始 usage → 统一视图。
 *
 * - 原始 usage 缺失时：`source:'unknown'`、`scope:'unknown'`、token 全 null（不静默伪造 0）；
 * - `totalTokens` 缺失但 input/output 都有时，用两者之和兜底；
 * - `raw` 保留原始字段，避免要 `cached_tokens` 时再回网关。
 */
export function fromGatewayUsage(
  raw: GatewayUsage | null | undefined,
  options: AiUsageOptions = {}
): AiUsage {
  const model = typeof options.model === 'string' && options.model ? options.model : null
  if (!raw || typeof raw !== 'object') {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      model,
      source: 'unknown',
      scope: 'unknown',
      complete: false
    }
  }
  const inputTokens = toToken(raw.prompt_tokens)
  const outputTokens = toToken(raw.completion_tokens)
  const rawTotal = toToken(raw.total_tokens)
  const totalTokens =
    rawTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    model,
    source: options.source ?? 'unknown',
    scope: options.scope ?? 'single-model-turn',
    complete: options.complete ?? false,
    raw: { ...raw }
  }
}
