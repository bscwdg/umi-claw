// electron/main/agents/sessions.ts —— `sessions --all-agents --json` 的只读解析
//
// 只把 UI 需要的会话元数据传给渲染端（key/agent/父子链路/用量），不把 owner/participants 等
// 内部字段或数据库路径带入前端。

import type { AgentSessionView, AgentSessionsView } from './types'
import { asFiniteNumber, asRecord, asString } from './parse'
export { buildSessionChain } from '../../shared/agentsSessionChain'

/**
 * 投影会话 owner。OpenClaw 行上可能是：
 *   owner: { type:'agent'|'human'|'system', id, label? }
 * 或 owner: { actor:{ type, id, label? } }（SessionOwnerAssignment 包装）。
 * 读不到时不返回字段，由渲染/分组回退 agentId。
 */
function readOwner(
  raw: unknown
): Pick<AgentSessionView, 'ownerId' | 'ownerType' | 'ownerLabel'> {
  const owner = asRecord(raw)
  if (!owner) return {}
  const actor = asRecord(owner.actor) ?? owner
  const type = asString(actor.type)
  const id = asString(actor.id) ?? asString(owner.id)
  const label = asString(actor.label) ?? asString(owner.label)
  if (!id && !type) return {}
  return {
    ...(id ? { ownerId: id } : {}),
    ...(type === 'agent' || type === 'human' || type === 'system' ? { ownerType: type } : {}),
    ...(label ? { ownerLabel: label } : {})
  }
}

function readSession(raw: unknown): AgentSessionView | null {
  const session = asRecord(raw)
  const agentId = asString(session?.agentId)
  const key = asString(session?.key)
  if (!session || !agentId || !key) return null
  const view: AgentSessionView = { agentId, key }
  const sessionId = asString(session.sessionId)
  if (sessionId) view.sessionId = sessionId
  const label = asString(session.label)
  if (label) view.label = label
  const status = asString(session.status)
  if (status) view.status = status
  const kind = asString(session.kind)
  if (kind) view.kind = kind
  const model = asString(session.model)
  if (model) view.model = model
  const modelProvider = asString(session.modelProvider)
  if (modelProvider) view.modelProvider = modelProvider
  const totalTokens = asFiniteNumber(session.totalTokens)
  if (totalTokens !== undefined) view.totalTokens = totalTokens
  if (typeof session.totalTokensFresh === 'boolean') {
    view.totalTokensFresh = session.totalTokensFresh
  }
  const contextTokens = asFiniteNumber(session.contextTokens)
  if (contextTokens !== undefined) view.contextTokens = contextTokens
  const updatedAt = asFiniteNumber(session.updatedAt)
  if (updatedAt !== undefined) view.updatedAt = updatedAt
  const parentSessionKey = asString(session.parentSessionKey)
  if (parentSessionKey) view.parentSessionKey = parentSessionKey
  const spawnedBy = asString(session.spawnedBy)
  if (spawnedBy) view.spawnedBy = spawnedBy
  const spawnDepth = asFiniteNumber(session.spawnDepth)
  if (spawnDepth !== undefined) view.spawnDepth = spawnDepth
  const subagentRole = asString(session.subagentRole)
  if (subagentRole) view.subagentRole = subagentRole
  const runtimeLabel = asString(session.runtimeLabel)
  if (runtimeLabel) view.runtimeLabel = runtimeLabel
  // owner 缺省时回退 agentId：工作流「按 owner 展示」至少能按归属 Agent 分组
  Object.assign(view, { ownerId: agentId }, readOwner(session.owner))
  return view
}

export function mapSessionsPayload(payload: unknown): AgentSessionsView {
  const root = asRecord(payload)
  const rawSessions = Array.isArray(root?.sessions) ? root.sessions : []
  const sessions = rawSessions
    .map(readSession)
    .filter((session): session is AgentSessionView => session !== null)
  const totalCount = asFiniteNumber(root?.totalCount) ?? sessions.length
  const limitApplied =
    typeof root?.limitApplied === 'number' && Number.isFinite(root.limitApplied)
      ? root.limitApplied
      : null
  return {
    sessions,
    count: sessions.length,
    totalCount,
    limitApplied,
    hasMore: root?.hasMore === true
  }
}
