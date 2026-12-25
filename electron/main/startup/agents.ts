// electron/main/startup/agents.ts —— 多 Agent 宿主 IPC 组装（index 只留一行接线）
//
// 为什么单独：index.ts 有行数门禁（当前基线 1,946，仍低于 2,000 行目标）。Agent 管理/工作台
// 的客户端构造与后续直接对话/工作流路由都在这里装配，避免继续挤占 index。

import { app, shell, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { AGENTS_WORKFLOW_EVENTS } from '../../shared/agentsIpc'
import type { HostIpcRegistrar } from '../ipc/host/types'
import { registerAgentsIpc } from '../ipc/host/agents'
import { createAgentsClient } from '../agents/service'
import { createAgentsChatService } from '../agents/chat'
import { createAcpChatRunner } from '../agents/acpChat'
import { createCliGatewayCall, createGatewayAbortCall } from '../agents/acpGatewayCall'
import { ensureWorkBuddyAcpTarget } from '../agents/harnesses/workbuddyDesktop'
import type { GatewayApi } from '../services/gateway/types'
import { createWorkflowRoute } from '../services/workflowRoute'
import { readGatewayToken } from '../services/approvalClient'
import { CHARACTER_AGENT_ID } from '../character/agentConfig'
import { openClawPaths } from '../openClawPaths'
import { loadManagedAgentEnv, managedEnvStorePath } from '../agents/agentManagedEnv'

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
  // 向导托管的环境变量型 Agent 密钥（TRAE/CodeBuddy/智谱等）在创建 harness 客户端前注入，
  // 保证宿主探针、buildOpenClawEnv 网关环境与 ACP 子进程读到同一份。
  const managedEnvPath = managedEnvStorePath(configManager.getDataDir())
  Object.assign(process.env, loadManagedAgentEnv(managedEnvPath))

  const agentsClient = createAgentsClient({
    dataDir: configManager.getDataDir(),
    nodePath: configManager.getNodePath(),
    resolveDynamicAcpAgents: () => {
      const target = ensureWorkBuddyAcpTarget({
        dataDir: configManager.getDataDir(),
        nodePath: configManager.getNodePath()
      })
      const dynamic: Record<string, { command: string; args: string[]; detected: boolean }> = {}
      if (target) dynamic['workbuddy-desktop'] = target
      return dynamic
    },
    enableWorkboard: () => configManager.ensureOpenClawPluginEnabled('workboard'),
    gatewayPort: () => configManager.getConfig().port || 3213
  })
  // ACP 名册 Agent 的 Gateway `agent` 直连传输（CLI gateway call；长超时），
  // 与 chat 服务解耦：只有解析到 runtime.type='acp' 时才会调用。
  const acpRunner = createAcpChatRunner({
    call: createCliGatewayCall({
      dataDir: configManager.getDataDir(),
      nodePath: configManager.getNodePath(),
      port: () => configManager.getConfig().port || 3213
    })
  })
  const chat = createAgentsChatService({
    // 延迟取 Gateway：即使将来 gateway 实例重建/接线顺序变化，也不会持有旧引用或启动即抛
    gateway: { createChatStream: (input) => getGateway().createChatStream(input) },
    logger: (message) => console.log(message),
    blockedAgents: [CHARACTER_AGENT_ID],
    resolveRuntime: (agentId) => agentsClient.getAgentRuntime(agentId),
    acpRunner,
    abortAcpSession: createGatewayAbortCall({
      dataDir: configManager.getDataDir(),
      nodePath: configManager.getNodePath(),
      port: () => configManager.getConfig().port || 3213
    })
  })
  const workflow = createWorkflowRoute({
    nodePath: () => configManager.getNodePath(),
    scriptPath: () => join(resourcesRoot(), 'workflow-route.mjs'),
    gatewayUrl: () => `ws://127.0.0.1:${configManager.getConfig().port || 3213}`,
    gatewayToken: () => readGatewayToken(configManager.getDataDir()),
    openClawPackageJson: () => openClawPaths.openClawPackageJson(configManager.getDataDir()),
    acpStateDbPath: () =>
      join(openClawPaths.configDir(configManager.getDataDir()), 'state', 'openclaw.sqlite'),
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
    client: agentsClient,
    chat,
    workflow,
    dataDir: configManager.getDataDir(),
    loginScriptDir: join(configManager.getDataDir(), 'config', 'agent-login'),
    managedEnvPath,
    connect: {
      // shell.openPath：文件用系统默认程序打开（.cmd 会在独立终端窗口执行）；目录用资源管理器打开
      openPath: (target) => shell.openPath(target),
      openTerminalScript: (scriptPath) => shell.openPath(scriptPath)
    }
  })
}
