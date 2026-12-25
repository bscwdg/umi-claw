// electron/main/agents/roster.ts —— Agent 名册：合并配置读取与 `agents list --json --bindings`
//
// 为什么两路合并：CLI 提供默认标记/createdVia/降级等运行口径，但不含 model/skills/allowAgents；
// 这些静态配置在 openclaw.json 里。纯函数，无 IO/Electron 依赖，便于验收直接打行为。

import { normalizeAgentId } from '../services/agentIds'
import type {
  AgentBindingView,
  AgentManagedBy,
  AgentRosterItem,
  AgentRosterView,
  AgentRuntimeView
} from './types'
import { asFiniteNumber, asRecord, asString, asStringArray } from './parse'

/**
 * 解析 agents.entries.<id>.runtime：
 * 仅识别 { type:'acp', acp?:{agent,backend,mode,cwd} } 与 { type:'embedded' }；
 * 其它/损坏形状返回 undefined（不猜测、不把未知 type 误标成 ACP）。
 */
export function readAgentRuntime(entry: Record<string, unknown>): AgentRuntimeView | undefined {
  const runtime = asRecord(entry.runtime)
  const type = asString(runtime?.type)
  if (type === 'embedded') return { kind: 'embedded' }
  if (type !== 'acp') return undefined
  const acp = asRecord(runtime?.acp)
  const modeRaw = asString(acp?.mode)
  const mode = modeRaw === 'oneshot' || modeRaw === 'persistent' ? modeRaw : undefined
  return {
    kind: 'acp',
    ...(asString(acp?.agent) ? { acpAgent: asString(acp?.agent) } : {}),
    ...(asString(acp?.backend) ? { backend: asString(acp?.backend) } : {}),
    ...(mode ? { mode } : {}),
    ...(asString(acp?.cwd) ? { cwd: asString(acp?.cwd) } : {})
  }
}

export interface AgentRosterBuildInput {
  config: unknown
  /** `agents list --json --bindings` 的数组；CLI 不可用时传 null（回退配置） */
  cliItems: unknown[] | null
  managedAgents?: Record<string, AgentManagedBy>
  warnings?: string[]
}

interface ConfigSnapshot {
  entries: Map<string, Record<string, unknown>>
  systemAgentId: string | null
  bindings: Map<string, AgentBindingView[]>
}

function readConfigSnapshot(config: unknown): ConfigSnapshot {
  const root = asRecord(config) ?? {}
  const agents = asRecord(root.agents) ?? {}
  const entries = new Map<string, Record<string, unknown>>()

  const rawEntries = asRecord(agents.entries)
  if (rawEntries) {
    for (const [rawId, rawEntry] of Object.entries(rawEntries)) {
      const entry = asRecord(rawEntry)
      const id = normalizeAgentId(rawId)
      if (entry && id) entries.set(id, entry)
    }
  } else if (Array.isArray(agents.list)) {
    // 兼容旧版 agents.list 数组；新配置只写 entries。
    for (const rawEntry of agents.list) {
      const entry = asRecord(rawEntry)
      const id = normalizeAgentId(entry?.id)
      if (entry && id && !entries.has(id)) entries.set(id, entry)
    }
  }

  const defaults = asRecord(agents.defaults)
  const systemAgent = asRecord(defaults?.systemAgent)
  const systemAgentId = normalizeAgentId(systemAgent?.agentId)

  const bindings = new Map<string, AgentBindingView[]>()
  for (const rawBinding of Array.isArray(root.bindings) ? root.bindings : []) {
    const binding = asRecord(rawBinding)
    const agentId = normalizeAgentId(binding?.agentId)
    const match = asRecord(binding?.match)
    const channel = asString(match?.channel)
    if (!agentId || !channel) continue
    const view: AgentBindingView = { channel }
    const accountId = asString(match?.accountId)
    if (accountId) view.accountId = accountId
    const peer = asRecord(match?.peer)
    if (peer) {
      const kind = asString(peer.kind)
      const id = asString(peer.id)
      if (kind || id) view.peer = { ...(kind ? { kind } : {}), ...(id ? { id } : {}) }
    }
    const guildId = asString(match?.guildId)
    if (guildId) view.guildId = guildId
    const teamId = asString(match?.teamId)
    if (teamId) view.teamId = teamId
    const list = bindings.get(agentId) ?? []
    list.push(view)
    bindings.set(agentId, list)
  }

  return { entries, systemAgentId, bindings }
}

function readModel(value: unknown): string | undefined {
  const direct = asString(value)
  if (direct) return direct
  const record = asRecord(value)
  return asString(record?.primary)
}

function readCliItems(cliItems: unknown[] | null): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  for (const raw of Array.isArray(cliItems) ? cliItems : []) {
    const item = asRecord(raw)
    const id = normalizeAgentId(item?.id)
    if (item && id && !map.has(id)) map.set(id, item)
  }
  return map
}

export function buildAgentRoster(input: AgentRosterBuildInput): AgentRosterView {
  const snapshot = readConfigSnapshot(input.config)
  const cli = readCliItems(input.cliItems)
  const managedAgents = input.managedAgents ?? {}
  const warnings = input.warnings ? [...input.warnings] : []

  const ids: string[] = []
  for (const id of cli.keys()) ids.push(id)
  for (const id of snapshot.entries.keys()) {
    if (!cli.has(id)) ids.push(id)
  }

  const agents: AgentRosterItem[] = []
  for (const id of ids) {
    const cliItem = cli.get(id)
    const entry = snapshot.entries.get(id) ?? {}
    const subagents = asRecord(entry.subagents) ?? {}
    const identity = asRecord(entry.identity) ?? {}
    const isSystemAgent = id === snapshot.systemAgentId
    const isDefault = cliItem ? cliItem.isDefault === true : isSystemAgent
    const name =
      asString(entry.name) ??
      asString(identity.name) ??
      asString(cliItem?.name) ??
      asString(cliItem?.identityName) ??
      id

    const bindings = snapshot.bindings.get(id) ?? []
    const item: AgentRosterItem = {
      id,
      name,
      ...(asString(entry.workspace) ?? asString(cliItem?.workspace)
        ? { workspace: asString(entry.workspace) ?? asString(cliItem?.workspace) }
        : {}),
      ...(asString(entry.agentDir) ?? asString(cliItem?.agentDir)
        ? { agentDir: asString(entry.agentDir) ?? asString(cliItem?.agentDir) }
        : {}),
      isDefault,
      isSystemAgent,
      bindings,
      allowAgents: asStringArray(subagents.allowAgents),
      ...(asString(subagents.delegationMode)
        ? { delegationMode: asString(subagents.delegationMode) }
        : {}),
      ...(readModel(entry.model) ? { model: readModel(entry.model) } : {}),
      ...(Array.isArray(entry.skills) ? { skills: asStringArray(entry.skills) } : {}),
      ...(readAgentRuntime(entry) ? { runtime: readAgentRuntime(entry) } : {}),
      ...(managedAgents[id] ? { managedBy: managedAgents[id] } : {}),
      ...(cliItem?.degraded === true || asString(cliItem?.status) === 'degraded'
        ? { degraded: true }
        : {}),
      ...(asFiniteNumber(cliItem?.createdAt) !== undefined
        ? { createdAt: asFiniteNumber(cliItem?.createdAt) }
        : {})
    }
    agents.push(item)
  }

  return {
    agents,
    systemAgentId: snapshot.systemAgentId,
    source: Array.isArray(input.cliItems) ? 'cli' : 'config',
    warnings
  }
}
