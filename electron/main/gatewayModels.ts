// electron/main/gatewayModels.ts —— 「网关模型选择」的纯函数装配（可注入配置，便于验收）
//
// 为什么单独抽出来：这段逻辑曾经直接写死在 index.ts 的 resolveGatewayModels 里，
// 于是「多 agent 配置下模型要解析成 openclaw/<agent>」这个修复**没有任何用例能锁住**——
// 整体回退到旧实现，全套 accept 仍会绿（对抗审查 P1#2）。抽出来后 test 可以用临时
// dataDir 写一份 openclaw.json，直接断言最终模型值。
//
// 依赖全部显式传入：AppConfig 片段 / openclaw.json 路径 / 模型预设。
// 不 import electron、不读全局，纯 Node 可测。

import { readAgentDirectory } from './character/agentConfig'
import { detectMultimodalCapability, GATEWAY_MODEL_DEFAULT, resolveGatewayTextModel } from './gatewayClient'
import type { GatewayModels } from './services/gateway/types'

export interface GatewayModelProvider {
  id?: string
  configName?: string
  model?: string
}

export interface GatewayModelPreset {
  models?: Array<{ id?: string; input?: unknown }>
}

export interface ResolveGatewayModelsInput {
  /** 当前激活的 provider id */
  activeProvider?: string | null
  /** AppConfig.providers（只用到 id/configName/model 三个字段） */
  providers?: GatewayModelProvider[]
  /** openclaw.json 绝对路径（读 agent 目录用） */
  openClawConfigPath: string
  /** 模型预设（键 = configName）；不传 = 不做多模态判定 */
  presets?: Record<string, GatewayModelPreset>
  /** 覆盖通用模型名（默认 GATEWAY_MODEL_DEFAULT） */
  configuredModel?: string
}

/**
 * 计算本次应使用的网关模型：
 * - `text`：多 agent 配置下解析成 `openclaw/<agentId>`（见 resolveGatewayTextModel）
 * - `multimodal`：当前 provider 的预设模型声明了图片输入时才给值，且与 text 同源
 *   （模型种类没变，只是补上 agent 归属；含图走同一个 agent）
 */
export function resolveGatewayModelsFrom(input: ResolveGatewayModelsInput): Partial<GatewayModels> {
  const providers = Array.isArray(input.providers) ? input.providers : []
  const activeProvider = providers.find((p) => p.id === input.activeProvider) ?? null
  const preset = activeProvider && input.presets ? input.presets[String(activeProvider.configName ?? '')] : null
  const presetModel = Array.isArray(preset?.models)
    ? (preset.models.find((m) => m?.id === activeProvider?.model) ?? null)
    : null

  const agents = readAgentDirectory(input.openClawConfigPath)
  const textModel = resolveGatewayTextModel({
    configured: input.configuredModel ?? GATEWAY_MODEL_DEFAULT,
    agentIds: agents.agentIds,
    systemAgentId: agents.systemAgentId
  })
  return {
    text: textModel,
    multimodal: detectMultimodalCapability(presetModel) ? textModel : null
  }
}
