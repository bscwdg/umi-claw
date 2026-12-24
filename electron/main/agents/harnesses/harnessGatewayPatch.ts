// electron/main/agents/harnesses/harnessGatewayPatch.ts —— 外部 harness 网关配置最小补丁（纯函数）
//
// 为什么单独：harness 初始化只把 acp/acpx 打开并把需要的自定义命令/白名单项补齐，
// 绝不触碰 permissionMode（保持 approve-reads），也不改其它 Agent 的 config.agents 项。

import { asRecord } from '../parse'

function allowedListFor(currentConfig: unknown): string[] {
  const acp = asRecord(asRecord(currentConfig)?.acp)
  const raw = Array.isArray(acp?.allowedAgents) ? acp.allowedAgents : []
  return raw.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
}

function computeAllowedAgentsToWrite(currentConfig: unknown, agentId: string): string[] | undefined {
  const current = allowedListFor(currentConfig)
  if (current.length === 0) return undefined
  const lower = new Set(current.map((s) => s.trim().toLowerCase()))
  if (lower.has(agentId.toLowerCase())) return undefined
  return [...current, agentId]
}

function needsGatewayBasePatch(currentConfig: unknown, agentId: string): boolean {
  const root = asRecord(currentConfig)
  const acp = asRecord(root?.acp)
  const plugins = asRecord(root?.plugins)
  const acpx = asRecord(asRecord(plugins?.entries)?.acpx)
  if (acp?.enabled !== true || acp?.backend !== 'acpx' || acpx?.enabled !== true) return true
  return computeAllowedAgentsToWrite(currentConfig, agentId) !== undefined
}

export function buildClaudeGatewayPatch(
  currentConfig: unknown,
  launcherSpec: { command: string; args: string[] },
  agentId = 'claude'
): Record<string, unknown> {
  return buildCliGatewayPatch(currentConfig, agentId, launcherSpec)
}

export function buildCliGatewayPatch(
  currentConfig: unknown,
  agentId: string,
  launcherSpec: { command: string; args: string[] }
): Record<string, unknown> {
  const allowedToAdd = computeAllowedAgentsToWrite(currentConfig, agentId)
  return {
    acp: {
      enabled: true,
      backend: 'acpx',
      ...(allowedToAdd ? { allowedAgents: allowedToAdd } : {})
    },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              [agentId]: { command: launcherSpec.command, args: [...launcherSpec.args] }
            }
          }
        }
      }
    }
  }
}

export function needsClaudeGatewayPatch(
  currentConfig: unknown,
  launcherSpec: { command: string; args: string[] },
  agentId = 'claude'
): boolean {
  return needsCliGatewayPatch(currentConfig, launcherSpec, agentId)
}

export function needsCliGatewayPatch(
  currentConfig: unknown,
  launcherSpec: { command: string; args: string[] },
  agentId: string
): boolean {
  if (needsGatewayBasePatch(currentConfig, agentId)) return true
  const current = currentAgentCommandEntry(currentConfig, agentId)
  if (!current) return true
  return current.command !== launcherSpec.command || JSON.stringify(current.args) !== JSON.stringify(launcherSpec.args)
}

export function buildCodexGatewayConfigPatch(
  currentConfig: unknown,
  launcherSpec: { command: string; args: string[] },
  agentId = 'codex'
): Record<string, unknown> {
  return buildCliGatewayPatch(currentConfig, agentId, launcherSpec)
}

export function currentAgentCommandEntry(
  currentConfig: unknown,
  agentId: string
): { command: string; args: string[] } | null {
  const root = asRecord(currentConfig)
  const acpx = asRecord(asRecord(asRecord(root?.plugins)?.entries)?.acpx)
  const agents = asRecord(asRecord(acpx?.config)?.agents)
  const item = asRecord(agents?.[agentId])
  if (!item) return null
  const command = typeof item.command === 'string' ? item.command : ''
  if (!command) return null
  const args = Array.isArray(item.args)
    ? item.args.filter((v): v is string => typeof v === 'string')
    : []
  return { command, args }
}

export function needsCodexGatewayPatch(
  currentConfig: unknown,
  launcherSpec: { command: string; args: string[] },
  agentId = 'codex'
): boolean {
  return needsCliGatewayPatch(currentConfig, launcherSpec, agentId)
}

/** 失败回滚：只恢复指定 Agent 的命令项；原来没有则输出 RFC 7396 null 删除，不碰其它 Agent/ACP 开关 */
export function buildAgentRollbackPatch(
  agentId: string,
  previousEntry: { command: string; args: string[] } | null,
  previousConfig?: unknown
): Record<string, unknown> {
  const previousAllowed = asRecord(asRecord(previousConfig)?.acp)?.allowedAgents
  const allowedAgents = Array.isArray(previousAllowed)
    ? previousAllowed.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    ...(allowedAgents ? { acp: { allowedAgents } } : {}),
    plugins: {
      entries: {
        acpx: {
          config: {
            agents: {
              [agentId]: previousEntry
                ? { command: previousEntry.command, args: [...previousEntry.args] }
                : null
            }
          }
        }
      }
    }
  }
}
