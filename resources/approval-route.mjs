// resources/approval-route.mjs —— 常驻审批投递路由（随包脚本，由宿主用绿色 Node 启动）
//
// 为什么需要它：OpenClaw 只把插件审批请求投递给"有审批能力的常驻 WS 客户端"；
// CLI 一次性查询不是路由。这个脚本用 Node 26 的全局 WebSocket 连 Gateway，声明
// caps=[approvals,plugin-approvals,exec-approvals] 与 operator.approvals scope，
// 收到 *.approval.requested 事件后通过 stdout 通知宿主；宿主经 stdin 回
// {type:'resolve',id,decision} 后由本进程调用 approval.resolve。
//
// 边界：
//   - 只转发事件，不落盘/不打印 token；stdout 只输出一行一个 JSON 控制消息；
//   - 只解析 allow-once/deny；其余决定忽略；
//   - 断线自动重连（1s→2s→5s→10s→30s 上限）；stdin 关闭即退出；
//   - 依赖 Node 26+ 全局 WebSocket（随包绿色 Node 满足）。

import { normalizeApproval, normalizeRequestedEvent, normalizeResolvedEvent, parseControlLine, clipText, listMethodForApprovalKind, extractListItemsStrict } from './approval-route-lib.mjs'
import { resolveGatewayClientVersion } from './gateway-client-version.mjs'

const url = process.env.UMI_APPROVAL_GATEWAY_URL || 'ws://127.0.0.1:3213'
const token = process.env.UMI_APPROVAL_GATEWAY_TOKEN || ''
const RECONNECT_STEPS = [1000, 2000, 5000, 10000, 30000]

let ws = null
let closed = false
let reconnectIndex = 0
let nextId = 1
let connId = ''
const pending = new Map()
const responses = new Map()

function emit(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    // stdout 关闭：退出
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
  else waiting.reject(new Error(clipText(data.error?.message ?? 'rpc failed', 200).text))
}

function handleEvent(data) {
  const requested = normalizeRequestedEvent(data)
  if (requested) {
    pending.set(requested.entry.id, requested.entry)
    emit({ type: 'requested', kind: requested.kind, entry: requested.entry })
    return
  }
  const resolved = normalizeResolvedEvent(data)
  if (resolved) {
    pending.delete(resolved.id)
    emit({ type: 'resolved', kind: resolved.kind, id: resolved.id, decision: resolved.decision })
    return
  }
  if (data.event === 'connect.challenge') {
    void connect(data.payload ?? {})
  }
}

const LIST_KINDS = [
  ['plugin.approval.list', 'plugin'],
  ['exec.approval.list', 'exec'],
  ['openclaw.approval.list', 'system-agent']
]

/** 重连后全量对账：清掉旧 pending，再按官方 list 补齐；返回是否至少一个 kind 可读（能力探测） */
async function refreshPending() {
  let capable = false
  for (const [method, kindHint] of LIST_KINDS) {
    try {
      const payload = await send(method, {})
      capable = true
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.approvals) ? payload.approvals : []
      for (const raw of list) {
        const entry = normalizeApproval(raw, kindHint)
        if (entry && !pending.has(entry.id)) {
          pending.set(entry.id, entry)
          emit({ type: 'requested', kind: entry.kind, entry })
        }
      }
    } catch {
      // 某个 kind 不支持时忽略；事件仍能补
    }
  }
  return capable
}

/** 启用 gate 后确认插件已被网关加载（health.plugins.loaded） */
async function checkGateLoaded() {
  try {
    const health = await send('health', {})
    const loaded = health?.plugins?.loaded ?? health?.pluginsLoad?.loaded ?? []
    emit({ type: 'gate-check', loaded: Array.isArray(loaded) && loaded.includes('umi-approval') })
  } catch (error) {
    emit({ type: 'gate-check', loaded: false, message: clipText(error?.message ?? 'health failed', 160).text })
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
          scopes: ['operator.read', 'operator.write', 'operator.approvals', 'operator.admin'],
          caps: ['approvals', 'plugin-approvals', 'exec-approvals'],
          commands: [],
          permissions: {},
          auth: { token },
          locale: 'zh-CN',
          userAgent: 'umi-claw-approval-route/5.0.0'
        }
      })
    )
  } catch (error) {
    emit({ type: 'error', message: clipText(error?.message ?? 'handshake failed', 200).text })
  }
  // connect 用固定 id '1'；避免后续 RPC 复用 '1' 被误当 connect 响应
  nextId = 2
}

async function handleConnectResponse(data) {
  if (!data.ok) {
    emit({ type: 'error', message: clipText(data.error?.message ?? 'connect rejected', 220).text, code: data.error?.code ?? '' })
    return
  }
  const payload = data.payload ?? {}
  connId = payload.server?.connId ?? ''
  pending.clear()
  emit({ type: 'reset' })
  const capable = await refreshPending()
  if (capable) reconnectIndex = 0
  emit({ type: 'ready', connId, protocol: payload.protocol ?? 0, capable })
}

function open() {
  if (closed) return
  try {
    ws = new WebSocket(url)
  } catch (error) {
    emit({ type: 'error', message: clipText(error?.message ?? 'ws create failed', 200).text })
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
  ws.addEventListener('close', (event) => {
    if (connId) emit({ type: 'offline', connId })
    connId = ''
    pending.clear()
    emit({ type: 'reset' })
    for (const waiting of responses.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error('connection closed'))
    }
    responses.clear()
    scheduleReconnect()
  })
  ws.addEventListener('error', () => {
    // close 事件会跟着来，这里不重复 emit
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

/** applied=false 时向网关对账一次该 kind 的真实列表，剔除网关已不存在的本地幽灵项并通知宿主删除 */
async function reconcileKindPending(kind) {
  const method = listMethodForApprovalKind(kind)
  // 未知 kind（如自定义 approvalKind）绝不跨表对账；网关 list 响应形状异常时宁可不对账也不当空表删
  if (!method) return
  // 防 TOCTOU：在发起 list 请求前先固定「本次允许清理的候选 id」与当前连接 connId。
  // 在途 list 响应生成后才经 WS requested 到达的新审批不在 candidates 内，绝不因不在旧快照 liveIds 中被误删；
  // 在途期间断线/重连换连接时旧列表结果作废，避免与重连后的 refreshPending 交叉删项。
  const startConnId = connId
  const candidates = new Set()
  for (const [localId, localEntry] of pending.entries()) {
    if ((localEntry?.kind ?? 'plugin') === kind) candidates.add(localId)
  }
  try {
    const payload = await send(method, {})
    if (connId !== startConnId) return
    const list = extractListItemsStrict(payload)
    if (!list) return
    const liveIds = new Set(list.map((item) => (item && typeof item.id === 'string' ? item.id : '')))
    for (const localId of candidates) {
      if (liveIds.has(localId)) continue
      const localEntry = pending.get(localId)
      if (!localEntry || (localEntry.kind ?? 'plugin') !== kind) continue
      pending.delete(localId)
      emit({ type: 'resolved', id: localId, kind, decision: 'reconciled' })
    }
  } catch {
    // 对账失败保留原列表，不制造假删除；下次断线重连或 resolved 事件再同步
  }
}

async function resolvePending(id, decision) {
  const entry = pending.get(id)
  const kind = entry?.kind ?? 'plugin'
  try {
    const result = await send('approval.resolve', { id, kind, decision })
    const applied = result?.applied !== false
    if (applied) pending.delete(id)
    emit({
      type: 'resolve-result',
      id,
      decision,
      ok: applied,
      ...(applied ? {} : { message: '审批已处理或已过期（可能已超时或已被其它端处理），请核对最新列表' })
    })
    if (!applied) await reconcileKindPending(kind)
  } catch (error) {
    emit({ type: 'resolve-result', id, decision, ok: false, message: clipText(error?.message ?? 'resolve failed', 220).text })
  }
}

let stdinBuffer = ''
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
      if (message?.type === 'check-gate') {
        void checkGateLoaded()
        continue
      }
    } catch {
      // 回落 resolve 控制行
    }
    const control = parseControlLine(line)
    if (control) void resolvePending(control.id, control.decision)
  }
})
process.stdin.on('error', () => {
  // 宿主关闭 stdin 时可能 EPIPE：安静退出，不把错误抛成未捕获异常
  shutdown()
})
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
