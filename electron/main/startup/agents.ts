// electron/main/startup/agents.ts —— 多 Agent 宿主 IPC 组装（index 只留一行接线）
//
// 为什么单独：index.ts 有行数门禁（当前基线 1,945，仍低于 2,000 行目标）。Agent 管理/工作台
// 的客户端构造与后续直接对话/工作流路由都在这里装配，避免继续挤占 index。

import type { HostIpcRegistrar } from '../ipc/host/types'
import { registerAgentsIpc } from '../ipc/host/agents'
import { createAgentsClient } from '../agents/service'

export interface AgentsStartupConfig {
  getDataDir(): string
  getNodePath(): string
  getConfig(): { port?: number }
  ensureOpenClawPluginEnabled(
    pluginId: string
  ): Promise<{ ok: boolean; alreadyEnabled: boolean; error?: string }>
}

export function registerAgentsStartup(
  ipc: HostIpcRegistrar,
  configManager: AgentsStartupConfig
): void {
  registerAgentsIpc(ipc, {
    client: createAgentsClient({
      dataDir: configManager.getDataDir(),
      nodePath: configManager.getNodePath(),
      enableWorkboard: () => configManager.ensureOpenClawPluginEnabled('workboard'),
      gatewayPort: () => configManager.getConfig().port || 3213
    })
  })
}
