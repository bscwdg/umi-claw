// resources/workflow-route.mjs —— 工作流页的只读 Gateway WS 路由（随包脚本，绿色 Node 启动）
//
// 为什么需要它：sessions.subscribe / sessions.changed / session.message 是 Gateway 的
// 长连接事件，主进程没有现成 WS 客户端（Electron 自带 Node 未必有全局 WebSocket）。
// 复用 approval-route 的子进程模式：绿色 Node 连 Gateway，stdout 每行一个 JSON 控制消息。
//
// 边界：
//   - 只读：只调用 connect / sessions.subscribe，不调用任何写 RPC；不触发 Workboard dispatch；
//   - token 只经环境变量传入，不落盘、不打印；stdout 只输出分类后的 JSON 控制行；
//   - 断线自动重连（1s→2s→5s→10s→30s）；stdin 关闭即退出；
//   - 订阅响应前到达的 session 事件先入队，快照发出后再补发，避免丢事件/乱序覆盖。

import {
  classifyWorkflowEvent,
  sanitizeWorkflowEvent,
  sanitizeWorkflowSnapshot
} from './workflow-route-lib.mjs'
import { resolveGatewayClientVersion } from './gateway-client-version.mjs'

const url = process.env.UMI_WORKFLOW_GATEWAY_URL || 'ws://127.0.0.1:3213'
const token = process.env.UMI_WORKFLOW_GATEWAY_TOKEN || ''
const RECONNECT_STEPS = [1000, 2000, 5000, 10000, 30000]
const LIST_PARAMS = { limit: 100, includeMessageBodies: true }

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

function send(method, params = {}) {
  if (!ws || ws.readyState !== 1) return Promise.reject(new Error('not connected'))
  const id = String(nextId++)
  ws.send(JSON.stringify({ type: 'req', id, method, params }))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      responses.delete(id)
      reject(new Error('rpc timeout'))
    }, 15000)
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
  forwardEvent(classified.type, sanitizeWorkflowEvent(classified.type, classified.payload))
}

async function subscribe() {
  const seq = ++subscribeSeq
  snapshotReady = false
  eventQueue = []
  if (subscribeRetryTimer) {
    clearTimeout(subscribeRetryTimer)
    subscribeRetryTimer = null
  }
  try {
    const result = await send('sessions.subscribe', LIST_PARAMS)
    if (seq !== subscribeSeq) return
    emit({ type: 'snapshot', payload: sanitizeWorkflowSnapshot(result ?? {}) })
    snapshotReady = true
    reconnectIndex = 0
    const queued = eventQueue
    eventQueue = []
    for (const item of queued) emit(item)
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
  try {
    ws?.close()
  } catch {
    // ignore
  }
  process.exit(0)
}

open()
