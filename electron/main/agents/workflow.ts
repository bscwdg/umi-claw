// electron/main/agents/workflow.ts —— 工作流页的纯数据层（只读会话/子代理快照与实时事件）
//
// 只消费 Gateway 的 sessions.subscribe 快照与 sessions.changed / session.message 事件；
// 不直接碰 WebSocket、不写数据库、不触发 Workboard dispatch。纯函数，便于验收直接打行为。

import type { AgentSessionView } from './types'
import { asFiniteNumber, asRecord, asString } from './parse'
import { mapSessionsPayload } from './sessions'

export { buildWorkflowForest, summarizeWorkflow } from '../../shared/agentsWorkflow'
export type { WorkflowForest, WorkflowStatsView } from '../../shared/agentsWorkflow'

export interface WorkflowSessionView extends AgentSessionView {
  hasActiveRun?: boolean
  activeRunIds?: string[]
  subagentRunState?: string
}

export interface WorkflowSnapshotView {
  sessions: WorkflowSessionView[]
  totalCount: number
  limitApplied: number | null
  hasMore: boolean
}

export interface WorkflowSessionChangedView {
  /** 关键行 + 祖先行（祖先行用于把事件里缺失的父节点补进流程图） */
  rows: WorkflowSessionView[]
  /** 真实 Gateway 删除事件带 sessionKey + reason=delete（没有 session 行） */
  deletedKey?: string
  key?: string
  reason?: string
}

export interface WorkflowMessageView {
  key?: string
  agentId?: string
  role: string
  text: string
  at?: number
  messageId?: string
  messageSeq?: number
}

export type WorkflowEventView =
  | { type: 'ready'; connId: string }
  | { type: 'offline' }
  | { type: 'reset' }
  | { type: 'snapshot'; snapshot: WorkflowSnapshotView }
  | { type: 'session-changed'; change: WorkflowSessionChangedView }
  | { type: 'session-message'; message: WorkflowMessageView }
  | { type: 'error'; message: string }

export interface WorkflowRouteStatusView {
  running: boolean
  connected: boolean
  connId: string
  lastError: string
}

const FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g

/** 保留换行的文本裁剪（聊天/日志展示用） */
export function clipWorkflowText(value: unknown, max = 2000): string {
  const text = String(value ?? '')
    .replace(FORBIDDEN, ' ')
    .replace(/\r\n?/g, '\n')
    .trim()
  const points = Array.from(text)
  if (points.length <= max) return text
  return `${points.slice(0, max).join('')}…`
}

function readSessionExtras(raw: unknown, base: AgentSessionView): WorkflowSessionView {
  const record = asRecord(raw) ?? {}
  const view: WorkflowSessionView = { ...base }
  if (typeof record.hasActiveRun === 'boolean') view.hasActiveRun = record.hasActiveRun
  if (Array.isArray(record.activeRunIds)) {
    view.activeRunIds = record.activeRunIds.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    )
  }
  const runState = asString(record.subagentRunState)
  if (runState) view.subagentRunState = runState
  return view
}

export function mapWorkflowSession(raw: unknown): WorkflowSessionView | null {
  const base = mapSessionsPayload({ sessions: [raw] }).sessions[0]
  return base ? readSessionExtras(raw, base) : null
}

export function mapWorkflowSnapshot(payload: unknown): WorkflowSnapshotView {
  const root = asRecord(payload) ?? {}
  const list = asRecord(root.list) ?? root
  const rawSessions = Array.isArray(list.sessions) ? list.sessions : []
  const sessions = rawSessions
    .map(mapWorkflowSession)
    .filter((session): session is WorkflowSessionView => session !== null)
  const totalCount = asFiniteNumber(list.totalCount) ?? sessions.length
  const limitApplied =
    typeof list.limitApplied === 'number' && Number.isFinite(list.limitApplied)
      ? list.limitApplied
      : null
  return {
    sessions,
    totalCount,
    limitApplied,
    hasMore: list.hasMore === true
  }
}

export function mapWorkflowChanged(payload: unknown): WorkflowSessionChangedView {
  const root = asRecord(payload) ?? {}
  const rows: WorkflowSessionView[] = []
  const main = mapWorkflowSession(root.session)
  if (main) rows.push(main)
  if (Array.isArray(root.ancestorSessions)) {
    for (const raw of root.ancestorSessions) {
      const ancestor = mapWorkflowSession(raw)
      if (ancestor && !rows.some((row) => row.key === ancestor.key)) rows.push(ancestor)
    }
  }
  const reason = asString(root.reason)
  const sessionKey = asString(root.sessionKey) ?? asString(root.key) ?? main?.key
  const deletedKey = reason === 'delete' ? sessionKey : undefined
  return {
    rows,
    ...(deletedKey ? { deletedKey } : {}),
    ...(sessionKey ? { key: sessionKey } : {}),
    ...(reason ? { reason } : {})
  }
}

function readMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw) parts.push(raw)
      continue
    }
    const part = asRecord(raw)
    if (!part) continue
    const text = asString(part.text) ?? asString(part.content)
    if (text) parts.push(text)
  }
  return parts.join('\n')
}

export function mapWorkflowMessage(payload: unknown): WorkflowMessageView {
  const root = asRecord(payload) ?? {}
  const message = asRecord(root.message) ?? {}
  const session = asRecord(root.session)
  const key =
    asString(root.sessionKey) ?? asString(root.key) ?? asString(session?.key) ?? undefined
  const agentId =
    asString(root.agentId) ?? asString(session?.agentId) ?? asString(message.agentId)
  const role = asString(message.role) ?? asString(root.reason) ?? 'message'
  const text = clipWorkflowText(readMessageText(message.content))
  const at =
    asFiniteNumber(message.timestamp) ??
    asFiniteNumber(message.createdAt) ??
    asFiniteNumber(root.ts) ??
    asFiniteNumber(root.at)
  const messageId = asString(message.id) ?? asString(root.messageId)
  const messageSeq = asFiniteNumber(message.seq) ?? asFiniteNumber(root.messageSeq)
  return {
    role,
    text,
    ...(key ? { key } : {}),
    ...(agentId ? { agentId } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(messageId ? { messageId } : {}),
    ...(messageSeq !== undefined ? { messageSeq } : {})
  }
}
