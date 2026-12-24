// electron/main/agents/harness.ts —— 外部 ACP harness 客户端组合器（按 target.id 分派到注册的 harness 适配器）
//
// 为什么单独：service.ts 只面向 AcpHarnessClient 接口，具体 harness 检测/初始化按 id 由子模块承担
// （dsh.ts / claude.ts / codex.ts 等）。未注册的 id 一律返回 null（service 据此提示“暂不支持初始化”）。
// 用 Map 而非普通对象字面量查表，避免 target.id 为 'constructor'/'toString' 时命中原型属性。
import { createDshAcpHarnessAdapter } from './harnesses/dsh'
import { createClaudeAcpHarnessAdapter } from './harnesses/claude'
import { createCodexAcpHarnessAdapter } from './harnesses/codex'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './harnesses/types'

export type {
  AcpHarnessClient,
  AcpHarnessClientOptions,
  AcpHarnessTarget,
  AcpProbeResult
} from './harnesses/types'

export function createAcpHarnessClient(options: AcpHarnessClientOptions = {}): AcpHarnessClient {
  const adapters = new Map<string, AcpHarnessClient>([
    ['dsh', createDshAcpHarnessAdapter(options)],
    ['claude', createClaudeAcpHarnessAdapter(options)],
    ['codex', createCodexAcpHarnessAdapter(options)]
  ])
  return {
    async detect(target) {
      const adapter = adapters.get(target.id)
      return adapter ? adapter.detect(target) : null
    },
    async initialize(target) {
      const adapter = adapters.get(target.id)
      return adapter ? adapter.initialize(target) : null
    }
  }
}
