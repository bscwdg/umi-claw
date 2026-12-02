// plugins/marketing/domain/generationUsage.ts —— 三路生成流 usage 汇总（PLAN-5.0-AI P1-7）
//
// 为什么单独成纯函数：content.ts 是 IPC 层，难以直接行为断言；汇总规则（求和/取模型/null 处理）
// 必须能被 accept 直接打。只做单轮模型调用口径，不冒充整轮 Agent 成本。

import {
  fromGatewayUsage,
  type GatewayUsage
} from '@umi/plugin-sdk/official-gateway'

export interface GenerationStreamValue {
  aborted?: boolean
  usage?: GatewayUsage | null
  model?: string | null
}

export interface GenerationUsageAggregate {
  model: string | null
  inputTokens?: number
  outputTokens?: number
}

/**
 * 多路流汇总：
 * - tokens 只对非 null 值求和（null 不伪造 0；列没有“缺失原因”字段，故缺失时数值是部分和）；
 * - model 取第一个非空值；
 * - 全部缺失时返回 undefined，让 content_run_step 落 null 而不是 0。
 */
export function aggregateGenerationUsage(values: GenerationStreamValue[]): GenerationUsageAggregate {
  const usages = values.map((value) =>
    fromGatewayUsage(value.usage, { source: 'stream-final-turn', model: value.model })
  )
  const sum = (pick: (usage: (typeof usages)[number]) => number | null): number | undefined => {
    let total: number | null = null
    for (const usage of usages) {
      const n = pick(usage)
      if (n === null) continue
      total = (total ?? 0) + n
    }
    return total ?? undefined
  }
  return {
    model: values.find((value) => value.model)?.model ?? null,
    inputTokens: sum((usage) => usage.inputTokens),
    outputTokens: sum((usage) => usage.outputTokens)
  }
}
