// electron/main/agents/workboard.ts —— Workboard 插件状态的只读解析
//
// 只消费官方 Workboard CLI JSON；不直接打开插件 SQLite，也不假设可选字段一定存在。

import type {
  WorkboardCardView,
  WorkboardEventView,
  WorkboardStatusView
} from './types'
import { asFiniteNumber, asRecord, asString, asStringArray } from './parse'

const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export const WORKBOARD_STATUSES = [
  'triage',
  'backlog',
  'todo',
  'scheduled',
  'ready',
  'running',
  'review',
  'blocked',
  'done'
] as const

export const WORKBOARD_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const

export function isValidWorkboardCardId(value: unknown): value is string {
  return typeof value === 'string' && CARD_ID_PATTERN.test(value)
}

export function readWorkboardPluginStatus(config: unknown): WorkboardStatusView {
  const root = asRecord(config)
  if (!root) return { enabled: false, reason: 'config-missing' }
  const plugins = asRecord(root.plugins)
  if (plugins && plugins.enabled === false) {
    return { enabled: false, reason: 'plugins-disabled' }
  }
  const normalized = (value: unknown): string =>
    typeof value === 'string' ? value.trim().toLowerCase() : ''
  const allow = Array.isArray(plugins?.allow) ? plugins.allow.map(normalized) : []
  const deny = Array.isArray(plugins?.deny) ? plugins.deny.map(normalized) : []
  if (deny.includes('workboard')) return { enabled: false, reason: 'denied' }
  if (allow.length > 0 && !allow.includes('workboard')) {
    return { enabled: false, reason: 'not-allowed' }
  }
  const entries = asRecord(plugins?.entries)
  const entry = asRecord(entries?.workboard)
  if (entry?.enabled !== true) return { enabled: false, reason: 'disabled' }
  return { enabled: true }
}

function readEvent(raw: unknown): WorkboardEventView | null {
  const event = asRecord(raw)
  if (!event) return null
  const view: WorkboardEventView = {}
  const id = asString(event.id)
  const kind = asString(event.kind)
  const at = asFiniteNumber(event.at)
  const fromStatus = asString(event.fromStatus)
  const toStatus = asString(event.toStatus)
  if (id) view.id = id
  if (kind) view.kind = kind
  if (at !== undefined) view.at = at
  if (fromStatus) view.fromStatus = fromStatus
  if (toStatus) view.toStatus = toStatus
  return Object.keys(view).length > 0 ? view : null
}

function readCard(raw: unknown): WorkboardCardView | null {
  const card = asRecord(raw)
  const id = asString(card?.id)
  if (!card || !id) return null
  const view: WorkboardCardView = {
    id,
    title: asString(card.title) ?? id,
    status: asString(card.status) ?? 'todo',
    labels: asStringArray(card.labels),
    events: Array.isArray(card.events)
      ? card.events.map(readEvent).filter((event): event is WorkboardEventView => event !== null)
      : []
  }
  const priority = asString(card.priority)
  if (priority) view.priority = priority
  const notes = asString(card.notes)
  if (notes) view.notes = notes
  const agentId = asString(card.agentId)
  if (agentId) view.agentId = agentId
  const createdAt = asFiniteNumber(card.createdAt)
  if (createdAt !== undefined) view.createdAt = createdAt
  const updatedAt = asFiniteNumber(card.updatedAt)
  if (updatedAt !== undefined) view.updatedAt = updatedAt
  const startedAt = asFiniteNumber(card.startedAt)
  if (startedAt !== undefined) view.startedAt = startedAt
  const execution = asRecord(card.execution)
  const sessionKey = asString(card.sessionKey) ?? asString(execution?.sessionKey)
  if (sessionKey) view.sessionKey = sessionKey
  return view
}

export function mapWorkboardListPayload(payload: unknown): WorkboardCardView[] {
  const root = asRecord(payload)
  const cards = Array.isArray(root?.cards) ? root.cards : []
  return cards.map(readCard).filter((card): card is WorkboardCardView => card !== null)
}

export function mapWorkboardShowPayload(payload: unknown): WorkboardCardView | undefined {
  const root = asRecord(payload)
  const card = readCard(root?.card)
  return card ?? undefined
}
