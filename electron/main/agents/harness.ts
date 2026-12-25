// electron/main/agents/harness.ts —— 外部 ACP harness 客户端组合器（按 target.id 分派到注册的 harness 适配器）
//
// 为什么单独：service.ts 只面向 AcpHarnessClient 接口，具体 harness 检测/初始化按 id 由子模块承担
// （dsh.ts / kimi.ts / claude.ts / codex.ts / qoder.ts / trae.ts / cline.ts / codebuddy.ts 等）。
// 未注册的 id 一律返回 null（service 据此提示“暂不支持初始化”）。
// 用 Map 而非普通对象字面量查表，避免 target.id 为 'constructor'/'toString' 时命中原型属性。
import { createDshAcpHarnessAdapter } from './harnesses/dsh'
import { createKimiAcpHarnessAdapter } from './harnesses/kimi'
import { createClaudeAcpHarnessAdapter } from './harnesses/claude'
import { createCodexAcpHarnessAdapter } from './harnesses/codex'
import { createQoderAcpHarnessAdapter } from './harnesses/qoder'
import { createTraeAcpHarnessAdapter } from './harnesses/trae'
import { createClineAcpHarnessAdapter } from './harnesses/cline'
import { createCodeBuddyAcpHarnessAdapter } from './harnesses/codebuddy'
import { createWorkBuddyAcpHarnessAdapter } from './harnesses/workbuddy'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './harnesses/types'

export type { AcpHarnessClient, AcpHarnessTarget } from './harnesses/types'

export function createAcpHarnessClient(options: AcpHarnessClientOptions = {}): AcpHarnessClient {
  const adapters = new Map<string, AcpHarnessClient>([
    ['dsh', createDshAcpHarnessAdapter(options)],
    ['kimi', createKimiAcpHarnessAdapter(options)],
    ['claude', createClaudeAcpHarnessAdapter(options)],
    ['codex', createCodexAcpHarnessAdapter(options)],
    ['qoder', createQoderAcpHarnessAdapter(options)],
    ['trae', createTraeAcpHarnessAdapter(options)],
    ['cline', createClineAcpHarnessAdapter(options)],
    ['codebuddy', createCodeBuddyAcpHarnessAdapter(options)],
    ['workbuddy-desktop', createWorkBuddyAcpHarnessAdapter(options)]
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
