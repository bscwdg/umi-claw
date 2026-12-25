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

/** 时间戳可能是毫秒数，也可能是 ISO 字符串（transcript 里存的就是 ISO）；统一成毫秒 */
function pickTimestampMs(source, key) {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** 只保留主进程解析需要的会话字段，避免把巨型 session 行整份穿过 stdout */
export function pickSessionRow(raw) {
  const row = asRecord(raw)
  const out = {}
  for (const key of [
    'agentId',
    'key',
    'sessionId',
    'lifecycleRevision',
    'label',
    'displayName',
    'derivedTitle',
    'lastMessagePreview',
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
  // 网关 2026.12.18 的会话行本身没有 acp 字段（GatewaySessionRow/SessionRowSchema 均无）；
  // 下面只是兼容未来版本/测试夹具里直接带 acp 的行；真实 harness 由 workflow-route.mjs
  // 读 state/openclaw.sqlite 的 acp_sessions 表后经 attachAcpMeta 附加。
  const acpSource = asRecord(row.acp)
  if (acpSource) {
    const acp = {}
    for (const key of ['agent', 'backend', 'mode', 'state']) {
      const value = pickString(acpSource, key, 64)
      if (value !== undefined) acp[key] = value
    }
    if (Object.keys(acp).length) out.acp = acp
  }
  const lastAssistant = asRecord(row.lastAssistantMessage)
  if (lastAssistant) {
    const text = pickString(lastAssistant, 'text', 2048)
    const timestamp = pickTimestampMs(lastAssistant, 'timestamp')
    if (text !== undefined || timestamp !== undefined) {
      out.lastAssistantMessage = {
        ...(text !== undefined ? { text } : {}),
        ...(timestamp !== undefined ? { timestamp } : {})
      }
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
    'messageId'
  ]) {
    const value = pickString(root, key)
    if (value !== undefined) out[key] = value
  }
  for (const key of ['ts', 'at']) {
    const value = pickTimestampMs(root, key)
    if (value !== undefined) out[key] = value
  }
  const rootMessageSeq = pickNumber(root, 'messageSeq')
  if (rootMessageSeq !== undefined) out.messageSeq = rootMessageSeq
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
    const meta = asRecord(message.__openclaw) ?? {}
    const role = pickString(message, 'role', 32) ?? pickString(root, 'reason', 32)
    const content = clipText(readMessageText(message.content), MAX_MESSAGE_CHARS)
    const timestamp = pickTimestampMs(message, 'timestamp') ?? pickTimestampMs(message, 'createdAt')
    const messageId = pickString(meta, 'id', 160) ?? pickString(message, 'id', 160)
    const messageSeq = pickNumber(meta, 'seq') ?? pickNumber(message, 'seq')
    out.message = {
      ...(role ? { role } : {}),
      ...(messageId ? { id: messageId } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(messageSeq !== undefined ? { seq: messageSeq } : {}),
      content
    }
    return out
  }
  return out
}

const ACP_SESSION_KEY_PREFIX = '@acp:v1:'

/**
 * acp_sessions.session_key 的真实形状（本机 OpenClaw 2026.12.18 实测）是
 * `@acp:v1:<base64(JSON 字符串数组)>`，数组形如 ["main","agent:main:acp:<uuid>"]。
 * 取其中的网关会话键（优先 agent: 开头）；解不出返回 null。
 */
export function decodeAcpSessionKey(encoded) {
  if (typeof encoded !== 'string' || !encoded.startsWith(ACP_SESSION_KEY_PREFIX)) return null
  try {
    const raw = encoded
      .slice(ACP_SESSION_KEY_PREFIX.length)
      .replace(/-/g, '+')
      .replace(/_/g, '/')
    const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4)
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
    if (!Array.isArray(parsed)) return null
    const strings = parsed.filter((item) => typeof item === 'string' && item)
    return strings.find((item) => item.startsWith('agent:')) ?? strings[strings.length - 1] ?? null
  } catch {
    return null
  }
}

/** acp_sessions 行 → Map<网关会话键, { agent, backend, mode, state }>；字段白名单与长度裁剪 */
export function buildAcpMetaMap(rows) {
  const map = new Map()
  if (!Array.isArray(rows)) return map
  for (const raw of rows) {
    const row = asRecord(raw)
    const sessionKey = decodeAcpSessionKey(row.session_key ?? row.sessionKey)
    const agent = typeof row.agent === 'string' ? row.agent.trim() : ''
    if (!sessionKey || !agent) continue
    const meta = { agent: agent.slice(0, 64) }
    for (const key of ['backend', 'mode', 'state']) {
      const value = typeof row[key] === 'string' ? row[key].trim() : ''
      if (value) meta[key] = value.slice(0, 64)
    }
    map.set(sessionKey, meta)
  }
  return map
}

/** 给已清洗的会话行补 acp 元数据；已有 acp / 未知会话 / 非对象时原样返回 */
export function attachAcpMeta(row, map) {
  if (!row || typeof row !== 'object' || !map || typeof row.key !== 'string' || row.acp) return row
  const meta = map.get(row.key)
  return meta ? { ...row, acp: meta } : row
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

/**
 * chat.history 结果裁剪：只保留 role/text/at/messageId/messageSeq/fragmentIndex；
 * 跳过隐藏、compaction/reset 合成行与空消息；时间戳 ISO→毫秒；最多保留最近 200 条。
 * 同一 transcript 记录可投影成多条 display row（sibling），用 fragmentIndex 保留组内序号；
 * commentary fallback 行带 openclawStreamFallback（实时投影不含），单独标记 streamFallback，
 * 避免把 fallback 当成实时原消息的身份。
 */
export function sanitizeWorkflowHistory(payload, meta = {}) {
  const root = asRecord(payload)
  const rows = Array.isArray(root.messages) ? root.messages : []
  const messages = []
  const groupCounts = new Map()
  const fallbackCounts = new Map()
  for (const raw of rows) {
    const message = asRecord(raw)
    if (!message) continue
    const openclaw = asRecord(message.__openclaw) ?? {}
    if (message.display === false || openclaw.display === false) continue
    const kind = pickString(openclaw, 'kind', 32)
    if (kind === 'compaction' || kind === 'reset') continue
    const role =
      pickString(message, 'role', 32) ?? pickString(message, 'type', 32) ?? 'message'
    const text = clipText(
      readMessageText(message.content) || (typeof message.text === 'string' ? message.text : ''),
      MAX_MESSAGE_CHARS
    )
    if (!text) continue
    const streamFallback = asRecord(message.openclawStreamFallback)
    const isFallback = Object.keys(streamFallback).length > 0
    const entry = { role, text }
    const messageId =
      pickString(openclaw, 'id', 200) ??
      pickString(message, 'id', 200) ??
      pickString(message, 'messageId', 200)
    if (messageId) entry.messageId = messageId
    const seq =
      pickNumber(openclaw, 'seq') ??
      pickNumber(message, 'seq') ??
      pickNumber(message, 'messageSeq')
    if (seq !== undefined) entry.messageSeq = seq
    const groupKey =
      messageId || seq !== undefined ? `${messageId ?? ''}\u0000${seq ?? ''}` : ''
    if (isFallback) {
      entry.streamFallback = true
      const fallbackIndex = groupKey ? fallbackCounts.get(groupKey) ?? 0 : 0
      if (groupKey) fallbackCounts.set(groupKey, fallbackIndex + 1)
      entry.fallbackIndex = fallbackIndex
      const fallbackId = pickString(streamFallback, 'itemId', 200)
      if (fallbackId) entry.fallbackId = fallbackId
    } else if (groupKey) {
      const fragmentIndex = groupCounts.get(groupKey) ?? 0
      groupCounts.set(groupKey, fragmentIndex + 1)
      entry.fragmentIndex = fragmentIndex
    }
    const at =
      pickTimestampMs(message, 'timestamp') ??
      pickTimestampMs(message, 'createdAt') ??
      pickTimestampMs(openclaw, 'timestamp')
    if (at !== undefined) entry.at = at
    messages.push(entry)
  }
  const out = { messages: messages.slice(-200) }
  const sessionKey = typeof meta.sessionKey === 'string' ? meta.sessionKey.trim() : ''
  if (sessionKey) out.sessionKey = sessionKey
  const agentId = typeof meta.agentId === 'string' ? meta.agentId.trim() : ''
  if (agentId) out.agentId = agentId
  const sessionId = pickString(root, 'sessionId', 256)
  if (sessionId) out.sessionId = sessionId
  const sessionInfo = asRecord(root.sessionInfo) ?? {}
  const lifecycleRevision = pickString(sessionInfo, 'lifecycleRevision', 128)
  if (lifecycleRevision) out.lifecycleRevision = lifecycleRevision
  if (root.hasMore === true) out.hasMore = true
  const nextOffset = pickNumber(root, 'nextOffset')
  if (nextOffset !== undefined) out.nextOffset = nextOffset
  return out
}
