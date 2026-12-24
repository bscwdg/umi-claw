// electron/main/startup/agents.ts —— 多 Agent 宿主 IPC 组装（index 只留一行接线）
//
// 为什么单独：index.ts 有行数门禁（当前基线 1,946，仍低于 2,000 行目标）。Agent 管理/工作台
// 的客户端构造与后续直接对话/工作流路由都在这里装配，避免继续挤占 index。

import { app, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { AGENTS_WORKFLOW_EVENTS } from '../../shared/agentsIpc'
import type { HostIpcRegistrar } from '../ipc/host/types'
import { registerAgentsIpc } from '../ipc/host/agents'
import { createAgentsClient } from '../agents/service'
import { createAgentsChatService } from '../agents/chat'
import type { GatewayApi } from '../services/gateway/types'
import { createWorkflowRoute } from '../services/workflowRoute'
import { readGatewayToken } from '../services/approvalClient'
import { CHARACTER_AGENT_ID } from '../character/agentConfig'
import { openClawPaths } from '../openClawPaths'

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
  configManager: AgentsStartupConfig,
  getGateway: () => GatewayApi,
  getMainWindow: () => BrowserWindow | null,
  resourcesRoot: () => string
): void {
  const chat = createAgentsChatService({
    // 延迟取 Gateway：即使将来 gateway 实例重建/接线顺序变化，也不会持有旧引用或启动即抛
    gateway: { createChatStream: (input) => getGateway().createChatStream(input) },
    logger: (message) => console.log(message),
    blockedAgents: [CHARACTER_AGENT_ID]
  })
  const workflow = createWorkflowRoute({
    nodePath: () => configManager.getNodePath(),
    scriptPath: () => join(resourcesRoot(), 'workflow-route.mjs'),
    gatewayUrl: () => `ws://127.0.0.1:${configManager.getConfig().port || 3213}`,
    gatewayToken: () => readGatewayToken(configManager.getDataDir()),
    openClawPackageJson: () => openClawPaths.openClawPackageJson(configManager.getDataDir()),
    logger: (line) => console.log(line),
    onEvent: (event) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send(AGENTS_WORKFLOW_EVENTS.event, event)
      }
    }
  })
  app.once('before-quit', () => workflow.stop())
  registerAgentsIpc(ipc, {
    client: createAgentsClient({
      dataDir: configManager.getDataDir(),
      nodePath: configManager.getNodePath(),
      enableWorkboard: () => configManager.ensureOpenClawPluginEnabled('workboard'),
      gatewayPort: () => configManager.getConfig().port || 3213
    }),
    chat,
    workflow
  })
}
