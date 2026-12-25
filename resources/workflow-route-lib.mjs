// resources/workflow-route-lib.mjs —— 工作流 WS 路由的纯函数（可单测，不依赖 WebSocket）
//
// 为什么单独拆：workflow-route.mjs 要跑在随包绿色 Node 里（Node 26 才有全局 WebSocket），
// 事件分类放这里，accept 用普通 Node import 就能测，不必启动网关。

/** 只转发工作流页需要的三类事件；其余忽略 */
export function classifyWorkflowEvent(event) {
  if (!event || typeof event !== 'object') return null
  const name = typeof event.event === 'string' ? event.event : ''
  const payload =
    event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? event.payload
      : {}
  if (name === 'sessions.changed') return { type: 'session-changed', payload }
  if (name === 'session.message') return { type: 'session-message', payload }
  if (name === 'socket.drain') return { type: 'session-drain', payload }
  return null
}

const FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g
const MAX_MESSAGE_CHARS = 4000

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function clipText(value, max) {
  const text = String(value ?? '')
    .replace(FORBIDDEN, ' ')
    .replace(/\r\n?/g, '\n')
    .trim()
  const points = Array.from(text)
  if (points.length <= max) return text
  return `${points.slice(0, max).join('')}…`
}

function pickString(source, key, max = 512) {
  const value = source[key]
  return typeof value === 'string' && value ? clipText(value, max) : undefined
}

function pickNumber(source, key) {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 只保留主进程解析需要的会话字段，避免把巨型 session 行整份穿过 stdout */
export function pickSessionRow(raw) {
  const row = asRecord(raw)
  const out = {}
  for (const key of [
    'agentId',
    'key',
    'sessionId',
    'label',
    'status',
    'kind',
    'model',
    'modelProvider',
    'parentSessionKey',
    'spawnedBy',
    'subagentRole',
    'runtimeLabel',
    'subagentRunState'
  ]) {
    const value = pickString(row, key)
    if (value !== undefined) out[key] = value
  }
  for (const key of ['totalTokens', 'contextTokens', 'updatedAt', 'spawnDepth']) {
    const value = pickNumber(row, key)
    if (value !== undefined) out[key] = value
  }
  // owner 是对象（{type,id,label} 或 {actor:{...}}）；只挑白名单标量字段，避免透传整行/未知嵌套
  const ownerSource = asRecord(row.owner)
  const ownerActor = asRecord(ownerSource.actor)
  const ownerType = pickString(ownerActor, 'type', 32) ?? pickString(ownerSource, 'type', 32)
  const ownerId = pickString(ownerActor, 'id', 128) ?? pickString(ownerSource, 'id', 128)
  const ownerLabel = pickString(ownerActor, 'label', 128) ?? pickString(ownerSource, 'label', 128)
  if (ownerType || ownerId || ownerLabel) {
    out.owner = {
      ...(ownerType ? { type: ownerType } : {}),
      ...(ownerId ? { id: ownerId } : {}),
      ...(ownerLabel ? { label: ownerLabel } : {})
    }
  }
  if (typeof row.totalTokensFresh === 'boolean') out.totalTokensFresh = row.totalTokensFresh
  if (typeof row.hasActiveRun === 'boolean') out.hasActiveRun = row.hasActiveRun
  if (Array.isArray(row.activeRunIds)) {
    out.activeRunIds = row.activeRunIds
      .filter((item) => typeof item === 'string' && item.length > 0)
      .slice(0, 64)
  }
  return out
}

function readMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw) parts.push(raw)
      continue
    }
    const part = asRecord(raw)
    if (typeof part.text === 'string' && part.text) parts.push(part.text)
    else if (typeof part.content === 'string' && part.content) parts.push(part.content)
  }
  return parts.join('\n')
}

/** 事件 payload 白名单裁剪（在子进程侧先做，避免巨型行/队列峰值） */
export function sanitizeWorkflowEvent(type, payload) {
  const root = asRecord(payload)
  const out = {}
  for (const key of [
    'sessionKey',
    'key',
    'agentId',
    'sessionId',
    'reason',
    'messageId',
    'messageSeq'
  ]) {
    const value = pickString(root, key)
    if (value !== undefined) out[key] = value
  }
  for (const key of ['ts', 'at']) {
    const value = pickNumber(root, key)
    if (value !== undefined) out[key] = value
  }
  if (typeof root.catalogChanged === 'boolean') out.catalogChanged = root.catalogChanged
  if (type === 'session-changed') {
    if (root.session && typeof root.session === 'object') out.session = pickSessionRow(root.session)
    if (Array.isArray(root.ancestorSessions)) {
      out.ancestorSessions = root.ancestorSessions
        .map((row) => pickSessionRow(row))
        .filter((row) => Boolean(row.key))
    }
    return out
  }
  if (type === 'session-message') {
    const message = asRecord(root.message)
    const role = pickString(message, 'role', 32) ?? pickString(root, 'reason', 32)
    const content = clipText(readMessageText(message.content), MAX_MESSAGE_CHARS)
    out.message = {
      ...(role ? { role } : {}),
      ...(pickString(message, 'id', 160) ? { id: pickString(message, 'id', 160) } : {}),
      ...(pickNumber(message, 'timestamp') !== undefined
        ? { timestamp: pickNumber(message, 'timestamp') }
        : {}),
      ...(pickNumber(message, 'seq') !== undefined ? { seq: pickNumber(message, 'seq') } : {}),
      content
    }
    return out
  }
  return out
}

/** sessions.subscribe 快照只保留会话白名单字段 */
export function sanitizeWorkflowSnapshot(payload) {
  const root = asRecord(payload)
  const list = asRecord(root.list) ?? root
  const rows = Array.isArray(list.sessions)
    ? list.sessions.map((row) => pickSessionRow(row)).filter((row) => Boolean(row.key))
    : []
  const outList = { sessions: rows }
  const totalCount = pickNumber(list, 'totalCount')
  const limitApplied = pickNumber(list, 'limitApplied')
  if (totalCount !== undefined) outList.totalCount = totalCount
  if (limitApplied !== undefined) outList.limitApplied = limitApplied
  if (typeof list.hasMore === 'boolean') outList.hasMore = list.hasMore
  return { subscribed: root.subscribed === true, list: outList }
}
