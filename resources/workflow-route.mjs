// resources/workflow-route.mjs —— 工作流页的只读 Gateway WS 路由（随包脚本，绿色 Node 启动）
//
// 为什么需要它：sessions.subscribe / sessions.changed / session.message 是 Gateway 的
// 长连接事件，主进程没有现成 WS 客户端（Electron 自带 Node 未必有全局 WebSocket）。
// 复用 approval-route 的子进程模式：绿色 Node 连 Gateway，stdout 每行一个 JSON 控制消息。
//
// 边界：
//   - 只读：只调用 connect / sessions.subscribe / chat.history，不调用任何写 RPC；不触发 Workboard dispatch；
//     另只读本机 OpenClaw state DB 的 ACP 元数据与 agent transcript/归档来恢复已清理子会话；
//   - token 只经环境变量传入，不落盘、不打印；stdout 只输出分类后的 JSON 控制行；
//   - 断线自动重连（1s→2s→5s→10s→30s）；stdin 关闭即退出；
//   - 订阅响应前到达的 session 事件先入队，快照发出后再补发，避免丢事件/乱序覆盖。

import {
  attachAcpMeta,
  classifyWorkflowEvent,
  sanitizeWorkflowHistory,
  sanitizeWorkflowEvent,
  sanitizeWorkflowSnapshot
} from './workflow-route-lib.mjs'
import { createAcpMetaReader } from './workflow-acp-meta.mjs'
import {
  buildWorkflowTaskGraph,
  extractSessionTasks,
  mergeArchivedChildMessages
} from './workflow-transcript-lib.mjs'
import { createTranscriptReader } from './workflow-transcript-reader.mjs'
import { resolveGatewayClientVersion } from './gateway-client-version.mjs'

const url = process.env.UMI_WORKFLOW_GATEWAY_URL || 'ws://127.0.0.1:3213'
const token = process.env.UMI_WORKFLOW_GATEWAY_TOKEN || ''
const RECONNECT_STEPS = [1000, 2000, 5000, 10000, 30000]
// includeDerivedTitles / includeLastMessage：会话标题与最近消息是 opt-in 的转录派生字段；
// 不开的话 ACP 子会话（label/displayName 都为空）在图上只剩会话键，看不出在做什么。
const LIST_PARAMS = {
  limit: 100,
  includeMessageBodies: true,
  includeDerivedTitles: true,
  includeLastMessage: true
}
const HISTORY_PARAMS = {
  limit: 100,
  maxChars: 4000,
  toolResultMaxChars: 1000,
  maxBytes: 262144
}
const TRANSCRIPT_EVENT_LIMIT = 500
const TASK_GRAPH_REBUILD_DELAY_MS = 250

// 网关会话行（2026.12.18 的 GatewaySessionRow/SessionRowSchema）不暴露 ACP harness；
// acp_sessions 在 OpenClaw state DB 里，session_key 是 @acp:v1:<base64(JSON 数组)>。
// 只读该表，读不到/旧版本没有表时 fail-open，工作流照常显示（只是没有 harness 标签）。
const acpMetaReader = createAcpMetaReader(process.env.UMI_WORKFLOW_ACP_DB_PATH || '')
let acpMetaBySession = new Map()
const transcriptReader = createTranscriptReader(
  process.env.UMI_WORKFLOW_ACP_DB_PATH || ''
)
const liveSessions = new Map()
const parsedSessionTasks = new Map()
const derivedSessionByKey = new Map()
const taskChildByKey = new Map()
let lastTaskGraphJson = ''
let taskGraphTimer = null

function refreshAcpMeta() {
  acpMetaBySession = acpMetaReader.refresh()
}

function enrichRow(row) {
  return attachAcpMeta(row, acpMetaBySession)
}

let ws = null
let closed = false
let reconnectIndex = 0
let nextId = 2
let connId = ''
const responses = new Map()

let snapshotReady = false
let eventQueue = []
let subscribeSeq = 0
let stdinBuffer = ''
let subscribeRetryTimer = null

function emit(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    shutdown()
  }
}

function resetTaskGraphState() {
  if (taskGraphTimer) {
    clearTimeout(taskGraphTimer)
    taskGraphTimer = null
  }
  liveSessions.clear()
  parsedSessionTasks.clear()
  derivedSessionByKey.clear()
  taskChildByKey.clear()
  lastTaskGraphJson = ''
}

function applyLiveChange(type, payload) {
  if (type !== 'session-changed') return
  const rows = [
    payload.session,
    ...(Array.isArray(payload.ancestorSessions) ? payload.ancestorSessions : [])
  ]
  for (const row of rows) {
    if (row && typeof row.key === 'string' && row.agentId) liveSessions.set(row.key, row)
  }
  const key =
    typeof payload.sessionKey === 'string'
      ? payload.sessionKey
      : typeof payload.key === 'string'
        ? payload.key
        : ''
  if (payload.reason === 'delete' && key) liveSessions.delete(key)
}

function scheduleTaskGraph() {
  if (!snapshotReady || closed || taskGraphTimer) return
  taskGraphTimer = setTimeout(() => {
    taskGraphTimer = null
    if (!closed && snapshotReady) rebuildTaskGraph()
  }, TASK_GRAPH_REBUILD_DELAY_MS)
}

function rebuildTaskGraph() {
  if (closed) return
  try {
    const sessions = [...liveSessions.values()]
    const liveKeys = new Set()
    const parsed = []
    for (const session of sessions) {
      if (!session || typeof session.key !== 'string' || !session.agentId) continue
      liveKeys.add(session.key)
      const transcript = transcriptReader.readSessionTranscript({
        sessionKey: session.key,
        agentId: session.agentId,
        sessionId: session.sessionId,
        limit: TRANSCRIPT_EVENT_LIMIT
      })
      if (!transcript.sessionId || !transcript.events.length) {
        parsedSessionTasks.delete(session.key)
        continue
      }
      const cached = parsedSessionTasks.get(session.key)
      let sessionTasks
      if (
        cached &&
        cached.sessionId === transcript.sessionId &&
        cached.maxSeq === transcript.maxSeq
      ) {
        sessionTasks = cached.parsed
      } else {
        sessionTasks = extractSessionTasks({
          sessionKey: session.key,
          agentId: session.agentId,
          sessionId: transcript.sessionId,
          events: transcript.events
        })
        parsedSessionTasks.set(session.key, {
          sessionId: transcript.sessionId,
          maxSeq: transcript.maxSeq,
          parsed: sessionTasks
        })
      }
      parsed.push(sessionTasks)
    }
    for (const key of [...parsedSessionTasks.keys()]) {
      if (!liveKeys.has(key)) parsedSessionTasks.delete(key)
    }
    const graph = buildWorkflowTaskGraph({ sessions, parsed })
    derivedSessionByKey.clear()
    for (const session of graph.derivedSessions) {
      if (session && typeof session.key === 'string') {
        derivedSessionByKey.set(session.key, session)
      }
    }
    taskChildByKey.clear()
    for (const task of graph.tasks) {
      for (const child of task.children) {
        if (!taskChildByKey.has(child.key)) taskChildByKey.set(child.key, child)
      }
    }
    const serialized = JSON.stringify(graph)
    if (serialized === lastTaskGraphJson) return
    lastTaskGraphJson = serialized
    emit({ type: 'task-graph', payload: graph })
  } catch {
    /* transcript/归档恢复失败不影响实时会话图（fail-open） */
  }
}

function send(method, params = {}, timeoutMs = 15000) {
  if (!ws || ws.readyState !== 1) return Promise.reject(new Error('not connected'))
  const id = String(nextId++)
  ws.send(JSON.stringify({ type: 'req', id, method, params }))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      responses.delete(id)
      reject(new Error('rpc timeout'))
    }, timeoutMs)
    responses.set(id, { resolve, reject, timer })
  })
}

function handleResponse(data) {
  const waiting = responses.get(data.id)
  if (!waiting) return
  responses.delete(data.id)
  clearTimeout(waiting.timer)
  if (data.ok) waiting.resolve(data.payload)
  else waiting.reject(new Error(String(data.error?.message ?? 'rpc failed').slice(0, 200)))
}

async function requestHistory(message) {
  const requestId = typeof message.requestId === 'string' ? message.requestId : ''
  if (!requestId) return
  if (!ws || ws.readyState !== 1) {
    emit({ type: 'history', requestId, ok: false, message: '网关未连接' })
    return
  }
  const sessionKey = typeof message.sessionKey === 'string' ? message.sessionKey.trim() : ''
  if (!sessionKey) {
    emit({ type: 'history', requestId, ok: false, message: '缺少会话键' })
    return
  }
  const agentId = typeof message.agentId === 'string' ? message.agentId.trim() : ''
  const derived = derivedSessionByKey.get(sessionKey)
  if (derived) {
    const derivedAgentId = agentId || (typeof derived.agentId === 'string' ? derived.agentId : '')
    const archive = transcriptReader.readArchive({
      agentId: derivedAgentId,
      sessionKey
    })
    const merged = mergeArchivedChildMessages({
      archiveJsonl: archive?.jsonl || '',
      taskChild: taskChildByKey.get(sessionKey)
    })
    const payload = sanitizeWorkflowHistory(
      {
        ...(archive?.sessionId ? { sessionId: archive.sessionId } : {}),
        messages: merged.messages
      },
      { sessionKey, ...(derivedAgentId ? { agentId: derivedAgentId } : {}) }
    )
    emit({ type: 'history', requestId, ok: true, payload })
    return
  }
  try {
    const result = await send(
      'chat.history',
      { sessionKey, ...HISTORY_PARAMS, ...(agentId ? { agentId } : {}) },
      30000
    )
    emit({
      type: 'history',
      requestId,
      ok: true,
      payload: sanitizeWorkflowHistory(result, { sessionKey, agentId })
    })
  } catch (error) {
    emit({
      type: 'history',
      requestId,
      ok: false,
      message: String(error?.message ?? '历史读取失败').slice(0, 200)
    })
  }
}

function forwardEvent(type, payload) {
  if (!snapshotReady) {
    eventQueue.push({ type, payload })
    if (eventQueue.length > 500) eventQueue = eventQueue.slice(-500)
    return
  }
  emit({ type, payload })
}

function handleEvent(data) {
  if (data.event === 'connect.challenge') {
    void connect(data.payload ?? {})
    return
  }
  const classified = classifyWorkflowEvent(data)
  if (!classified) return
  if (classified.type === 'session-drain') {
    // 服务端丢弃过事件（慢消费者/会话重置）：重新订阅拿快照，避免页面停在旧状态
    void subscribe()
    return
  }
  const sanitized = sanitizeWorkflowEvent(classified.type, classified.payload)
  if (classified.type === 'session-changed') {
    const rows = [sanitized.session, ...(Array.isArray(sanitized.ancestorSessions) ? sanitized.ancestorSessions : [])]
      .filter((row) => row && typeof row.key === 'string' && row.key.includes(':acp:'))
    if (rows.length) {
      refreshAcpMeta()
      if (sanitized.session) sanitized.session = enrichRow(sanitized.session)
      if (Array.isArray(sanitized.ancestorSessions)) {
        sanitized.ancestorSessions = sanitized.ancestorSessions.map((row) => enrichRow(row))
      }
    }
  }
  applyLiveChange(classified.type, sanitized)
  forwardEvent(classified.type, sanitized)
  if (classified.type === 'session-changed' || classified.type === 'session-message') {
    scheduleTaskGraph()
  }
}

async function subscribe() {
  const seq = ++subscribeSeq
  snapshotReady = false
  eventQueue = []
  resetTaskGraphState()
  if (subscribeRetryTimer) {
    clearTimeout(subscribeRetryTimer)
    subscribeRetryTimer = null
  }
  try {
    const result = await send('sessions.subscribe', LIST_PARAMS, 30000)
    if (seq !== subscribeSeq) return
    refreshAcpMeta()
    transcriptReader.refreshAgentDatabases()
    const snapshot = sanitizeWorkflowSnapshot(result ?? {})
    snapshot.list.sessions = snapshot.list.sessions.map((row) => enrichRow(row))
    liveSessions.clear()
    for (const row of snapshot.list.sessions) {
      if (row && typeof row.key === 'string' && row.agentId) {
        liveSessions.set(row.key, row)
      }
    }
    emit({ type: 'snapshot', payload: snapshot })
    snapshotReady = true
    reconnectIndex = 0
    const queued = eventQueue
    eventQueue = []
    for (const item of queued) {
      applyLiveChange(item.type, item.payload)
      emit(item)
    }
    rebuildTaskGraph()
  } catch (error) {
    if (seq !== subscribeSeq) return
    emit({
      type: 'error',
      message: String(error?.message ?? 'sessions.subscribe failed').slice(0, 200)
    })
    subscribeRetryTimer = setTimeout(() => {
      subscribeRetryTimer = null
      if (!closed && ws && ws.readyState === 1) void subscribe()
    }, 3000)
  }
}

async function connect(challenge) {
  try {
    ws.send(
      JSON.stringify({
        type: 'req',
        id: '1',
        method: 'connect',
        params: {
          minProtocol: 4,
          maxProtocol: 4,
          client: {
            id: 'cli',
            version: resolveGatewayClientVersion(),
            platform: process.platform,
            mode: 'cli'
          },
          role: 'operator',
          scopes: ['operator.read'],
          caps: [],
          commands: [],
          permissions: {},
          auth: { token },
          locale: 'zh-CN',
          userAgent: 'umi-claw-workflow-route/5.0.0'
        }
      })
    )
  } catch (error) {
    emit({
      type: 'error',
      message: String(error?.message ?? 'handshake failed').slice(0, 200)
    })
  }
  nextId = 2
}

function handleConnectResponse(data) {
  if (!data.ok) {
    emit({
      type: 'error',
      message: String(data.error?.message ?? 'connect rejected').slice(0, 200)
    })
    return
  }
  const payload = data.payload ?? {}
  connId = payload.server?.connId ?? ''
  snapshotReady = false
  eventQueue = []
  reconnectIndex = 0
  resetTaskGraphState()
  emit({ type: 'reset' })
  emit({ type: 'ready', connId })
  void subscribe()
}

function open() {
  if (closed) return
  try {
    ws = new WebSocket(url)
  } catch (error) {
    emit({
      type: 'error',
      message: String(error?.message ?? 'ws create failed').slice(0, 200)
    })
    scheduleReconnect()
    return
  }
  ws.addEventListener('message', (msg) => {
    let data
    try {
      data = JSON.parse(typeof msg.data === 'string' ? msg.data : String(msg.data))
    } catch {
      return
    }
    if (data.type === 'event') return handleEvent(data)
    if (data.type === 'res') {
      if (data.id === '1') return void handleConnectResponse(data)
      return handleResponse(data)
    }
  })
  ws.addEventListener('close', () => {
    if (connId) emit({ type: 'offline' })
    connId = ''
    snapshotReady = false
    eventQueue = []
    resetTaskGraphState()
    if (subscribeRetryTimer) {
      clearTimeout(subscribeRetryTimer)
      subscribeRetryTimer = null
    }
    for (const waiting of responses.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error('connection closed'))
    }
    responses.clear()
    emit({ type: 'reset' })
    scheduleReconnect()
  })
  ws.addEventListener('error', () => {
    // close 事件会跟着来，不重复 emit
  })
}

function scheduleReconnect() {
  if (closed) return
  const delay = RECONNECT_STEPS[Math.min(reconnectIndex, RECONNECT_STEPS.length - 1)]
  reconnectIndex += 1
  setTimeout(() => {
    if (!closed && (!ws || ws.readyState === 3)) open()
  }, delay)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk
  let index = stdinBuffer.indexOf('\n')
  while (index >= 0) {
    const line = stdinBuffer.slice(0, index).trim()
    stdinBuffer = stdinBuffer.slice(index + 1)
    index = stdinBuffer.indexOf('\n')
    if (!line) continue
    try {
      const message = JSON.parse(line)
      if (message?.type === 'refresh' && ws && ws.readyState === 1) void subscribe()
      else if (message?.type === 'history') void requestHistory(message)
    } catch {
      // 忽略非法控制行
    }
  }
})
process.stdin.on('error', () => shutdown())
process.stdin.on('end', () => shutdown())
process.stdin.on('close', () => shutdown())

function shutdown() {
  if (closed) return
  closed = true
  if (taskGraphTimer) {
    clearTimeout(taskGraphTimer)
    taskGraphTimer = null
  }
  try {
    ws?.close()
  } catch {
    // ignore
  }
  acpMetaReader.close()
  transcriptReader.close()
  process.exit(0)
}

open()
