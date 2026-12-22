// electron/main/agents/sessions.ts —— `sessions --all-agents --json` 的只读解析
//
// 只把 UI 需要的会话元数据传给渲染端（key/agent/父子链路/用量），不把 owner/participants 等
// 内部字段或数据库路径带入前端。

import type { AgentSessionView, AgentSessionsView } from './types'
import { asFiniteNumber, asRecord, asString } from './parse'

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

/** 从会话行向上找父链（最多 64 层，防环）；找不到父会话就停在当前节点。 */
export function buildSessionChain(
  sessions: AgentSessionView[],
  startKey: string
): AgentSessionView[] {
  const byKey = new Map(sessions.map((session) => [session.key, session]))
  const chain: AgentSessionView[] = []
  const seen = new Set<string>()
  let current = byKey.get(startKey)
  for (let depth = 0; current && depth < 64; depth++) {
    if (seen.has(current.key)) break
    seen.add(current.key)
    chain.unshift(current)
    const parentKey = current.parentSessionKey ?? current.spawnedBy
    current = parentKey ? byKey.get(parentKey) : undefined
  }
  return chain
}
