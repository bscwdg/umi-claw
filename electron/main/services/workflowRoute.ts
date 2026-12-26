// electron/main/services/workflowRoute.ts —— 工作流页的只读 WS 路由（宿主侧）
//
// 与 approvalRoute 同一模式：用随包绿色 Node 跑 resources/workflow-route.mjs，连 Gateway
// 订阅 sessions.subscribe / sessions.changed / session.message，把归一化后的只读事件
// 交给宿主；页面关闭时 stop() 杀掉子进程，不常驻占资源。
//
// 安全边界：token 只经环境变量传给子进程、不落日志；stdout 只解析 JSON 控制行；
// 只转发白名单事件，子进程异常/断开只标记 offline，不抛宿主。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  mapWorkflowChanged,
  mapWorkflowHistory,
  mapWorkflowMessage,
  mapWorkflowSnapshot,
  mapWorkflowTaskGraph,
  parseWorkflowHistoryRequest,
  type WorkflowEventView,
  type WorkflowRouteStatusView,
  type WorkflowSessionHistoryView,
  type WorkflowSessionView
} from '../agents/workflow'
import { AppError, ERROR_CODES } from './errors'

export interface WorkflowRouteDeps {
  nodePath: () => string
  scriptPath: () => string
  gatewayUrl: () => string
  gatewayToken: () => string
  /** 已安装 OpenClaw 的 package.json 路径；子进程每次握手读取版本，避免写死旧客户端版本 */
  openClawPackageJson: () => string
  /** OpenClaw state DB（只读 acp_sessions；缺省时子进程不读 ACP 元数据，harness 标签退化） */
  acpStateDbPath?: () => string
  spawn?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcessWithoutNullStreams
  logger?: (line: string) => void
  restartDelayMs?: number
  /** 历史读取请求超时（毫秒）；默认 35s，测试可缩短 */
  historyTimeoutMs?: number
  onEvent?: (event: WorkflowEventView) => void
}

export function createWorkflowRoute(deps: WorkflowRouteDeps) {
  let child: ChildProcessWithoutNullStreams | null = null
  let connected = false
  let connId = ''
  let lastError = ''
  let stopped = true
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let stdoutBuffer = ''
  let restartAttempt = 0
  const knownSessions = new Map<
    string,
    { agentId?: string; sessionId?: string; lifecycleRevision?: string }
  >()
  /** transcript 恢复的已清理子会话：允许本地归档历史，不来自 Gateway 快照 */
  const derivedSessions = new Map<
    string,
    { agentId?: string; sessionId?: string; lifecycleRevision?: string }
  >()
  const historyRequests = new Map<
    string,
    {
      sessionKey: string
      resolve: (history: WorkflowSessionHistoryView) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  let historySeq = 0

  const log = (line: string): void => deps.logger?.(`[workflow-route] ${line}`)

  function emitEvent(event: WorkflowEventView): void {
    try {
      deps.onEvent?.(event)
    } catch (error) {
      log(`onEvent failed: ${(error as Error)?.message ?? error}`)
    }
  }

  function rejectHistoryRequests(error: Error): void {
    for (const pending of historyRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    historyRequests.clear()
  }

  function rememberSession(session: WorkflowSessionView): void {
    const previous = knownSessions.get(session.key)
    const agentId = session.agentId ?? previous?.agentId
    const sessionId = session.sessionId ?? previous?.sessionId
    const lifecycleRevision = session.lifecycleRevision ?? previous?.lifecycleRevision
    knownSessions.set(session.key, {
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(lifecycleRevision ? { lifecycleRevision } : {})
    })
  }

  function rememberDerivedSession(session: WorkflowSessionView): void {
    const previous = derivedSessions.get(session.key)
    const agentId = session.agentId ?? previous?.agentId
    const sessionId = session.sessionId ?? previous?.sessionId
    const lifecycleRevision = session.lifecycleRevision ?? previous?.lifecycleRevision
    derivedSessions.set(session.key, {
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(lifecycleRevision ? { lifecycleRevision } : {})
    })
  }

  function spawnChild(): void {
    if (stopped) return
    const command = deps.nodePath()
    if (!command) {
      lastError = '缺少随包 Node，无法启动工作流路由'
      emitEvent({ type: 'error', message: lastError })
      return
    }
    try {
      child = (deps.spawn ?? (spawn as unknown as NonNullable<WorkflowRouteDeps['spawn']>))(
        command,
        [deps.scriptPath()],
        {
          // 只传子进程必需的环境变量，不把宿主整份 env（含其它密钥）带过去
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
            HOME: process.env.HOME,
            USERPROFILE: process.env.USERPROFILE,
            UMI_WORKFLOW_GATEWAY_URL: deps.gatewayUrl(),
            UMI_WORKFLOW_GATEWAY_TOKEN: deps.gatewayToken(),
            UMI_OPENCLAW_PACKAGE_JSON: deps.openClawPackageJson(),
            UMI_WORKFLOW_ACP_DB_PATH: deps.acpStateDbPath?.() ?? ''
          } as NodeJS.ProcessEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        }
      )
    } catch (error) {
      lastError = (error as Error)?.message ?? 'spawn failed'
      emitEvent({ type: 'error', message: '工作流路由启动失败' })
      scheduleRestart()
      return
    }
    stdoutBuffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      let index = stdoutBuffer.indexOf('\n')
      while (index >= 0) {
        const line = stdoutBuffer.slice(0, index).trim()
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        handleLine(line)
        index = stdoutBuffer.indexOf('\n')
      }
      if (stdoutBuffer.length > 1_000_000) {
        stdoutBuffer = ''
        lastError = '工作流事件过大，已丢弃'
        emitEvent({ type: 'error', message: lastError })
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      const text = String(chunk ?? '').trim()
      if (text) log(text.slice(0, 300))
    })
    const thisChild = child
    child.stdin.on('error', () => {
      lastError = '工作流路由 stdin 已关闭'
      try {
        thisChild.kill()
      } catch {
        // close 事件会安排重启
      }
    })
    child.on('close', () => {
      if (child !== thisChild) return
      const wasConnected = connected
      connected = false
      connId = ''
      child = null
      knownSessions.clear()
      derivedSessions.clear()
      rejectHistoryRequests(
        new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流路由已断开')
      )
      if (wasConnected) emitEvent({ type: 'offline' })
      scheduleRestart()
    })
    child.on('error', (error) => {
      lastError = (error as Error)?.message ?? 'child error'
      log(lastError)
    })
  }

  function scheduleRestart(): void {
    if (stopped) return
    if (restartTimer) return
    const base = deps.restartDelayMs ?? 3000
    const delay = Math.min(base * 2 ** restartAttempt, 60_000)
    restartAttempt += 1
    restartTimer = setTimeout(() => {
      restartTimer = null
      spawnChild()
    }, delay)
  }

  function handleLine(line: string): void {
    if (!line) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof message.type === 'string' ? message.type : ''
    if (type === 'ready') {
      connected = true
      connId = typeof message.connId === 'string' ? message.connId : ''
      restartAttempt = 0
      lastError = ''
      emitEvent({ type: 'ready', connId })
      return
    }
    if (type === 'offline') {
      connected = false
      connId = ''
      knownSessions.clear()
      derivedSessions.clear()
      rejectHistoryRequests(
        new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察已断开')
      )
      emitEvent({ type: 'offline' })
      return
    }
    if (type === 'reset') {
      knownSessions.clear()
      derivedSessions.clear()
      rejectHistoryRequests(
        new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流连接已重置')
      )
      emitEvent({ type: 'reset' })
      return
    }
    if (type === 'error') {
      lastError = typeof message.message === 'string' ? message.message : '工作流路由错误'
      emitEvent({ type: 'error', message: lastError })
      return
    }
    if (type === 'snapshot') {
      const snapshot = mapWorkflowSnapshot(message.payload)
      knownSessions.clear()
      derivedSessions.clear()
      for (const session of snapshot.sessions) rememberSession(session)
      emitEvent({ type: 'snapshot', snapshot })
      return
    }
    if (type === 'task-graph') {
      const graph = mapWorkflowTaskGraph(message.payload)
      derivedSessions.clear()
      for (const session of graph.derivedSessions) {
        if (!knownSessions.has(session.key)) rememberDerivedSession(session)
      }
      emitEvent({ type: 'task-graph', graph })
      return
    }
    if (type === 'session-changed') {
      const change = mapWorkflowChanged(message.payload)
      for (const row of change.rows) {
        rememberSession(row)
        derivedSessions.delete(row.key)
      }
      if (change.deletedKey) {
        knownSessions.delete(change.deletedKey)
        derivedSessions.delete(change.deletedKey)
      }
      emitEvent({ type: 'session-changed', change })
      return
    }
    if (type === 'session-message') {
      emitEvent({ type: 'session-message', message: mapWorkflowMessage(message.payload) })
      return
    }
    if (type === 'history') {
      const requestId = typeof message.requestId === 'string' ? message.requestId : ''
      const pending = historyRequests.get(requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      historyRequests.delete(requestId)
      if (message.ok !== true) {
        const detail =
          typeof message.message === 'string' && message.message
            ? message.message
            : '历史日志读取失败'
        pending.reject(new AppError(ERROR_CODES.OPENCLAW_NOT_READY, detail))
        return
      }
      const history = mapWorkflowHistory(message.payload)
      if (!history || history.sessionKey !== pending.sessionKey) {
        pending.reject(
          new AppError(ERROR_CODES.VALIDATION_ERROR, '历史日志结果不合法')
        )
        return
      }
      const current = knownSessions.get(pending.sessionKey)
      if (
        current &&
        ((history.sessionId &&
          current.sessionId &&
          history.sessionId !== current.sessionId) ||
          (history.lifecycleRevision &&
            current.lifecycleRevision &&
            history.lifecycleRevision !== current.lifecycleRevision))
      ) {
        pending.reject(
          new AppError(ERROR_CODES.CONFLICT, '会话已变化，请重新点击节点加载日志')
        )
        return
      }
      pending.resolve(history)
    }
  }

  function history(input: unknown): Promise<WorkflowSessionHistoryView> {
    const request = parseWorkflowHistoryRequest(input)
    if (!request) {
      return Promise.reject(
        new AppError(ERROR_CODES.VALIDATION_ERROR, '历史日志参数不合法')
      )
    }
    const activeChild = child
    if (stopped || !activeChild || !connected) {
      return Promise.reject(
        new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未连接网关')
      )
    }
    const known =
      knownSessions.get(request.sessionKey) ?? derivedSessions.get(request.sessionKey)
    if (!known) {
      return Promise.reject(
        new AppError(ERROR_CODES.NOT_FOUND, '会话不在当前工作流快照中')
      )
    }
    const knownAgentId = known.agentId?.trim()
    const requestedAgentId = request.agentId?.trim()
    if (knownAgentId && requestedAgentId && knownAgentId !== requestedAgentId) {
      return Promise.reject(
        new AppError(ERROR_CODES.VALIDATION_ERROR, 'agentId 与当前会话不一致')
      )
    }
    const agentId = knownAgentId || requestedAgentId
    const requestId = `h${(historySeq += 1)}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        historyRequests.delete(requestId)
        reject(new AppError(ERROR_CODES.OPENCLAW_TIMEOUT, '读取历史日志超时'))
      }, deps.historyTimeoutMs ?? 35_000)
      historyRequests.set(requestId, {
        sessionKey: request.sessionKey,
        resolve,
        reject,
        timer
      })
      try {
        activeChild.stdin.write(
          `${JSON.stringify({
            type: 'history',
            requestId,
            sessionKey: request.sessionKey,
            ...(agentId ? { agentId } : {})
          })}\n`
        )
      } catch {
        clearTimeout(timer)
        historyRequests.delete(requestId)
        reject(
          new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '发送历史读取请求失败')
        )
      }
    })
  }

  function refresh(): void {
    if (stopped || !child) return
    try {
      child.stdin.write(`${JSON.stringify({ type: 'refresh' })}\n`)
    } catch {
      lastError = '刷新工作流快照失败'
      try {
        child.kill()
      } catch {
        // close 事件会安排重启
      }
    }
  }

  function start(): void {
    if (!stopped) {
      refresh()
      return
    }
    stopped = false
    spawnChild()
  }

  function stop(): void {
    stopped = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    try {
      child?.kill()
    } catch {
      // ignore
    }
    child = null
    connected = false
    connId = ''
    knownSessions.clear()
    derivedSessions.clear()
    rejectHistoryRequests(
      new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察已停止')
    )
    emitEvent({ type: 'offline' })
  }

  function status(): WorkflowRouteStatusView {
    return { running: !stopped, connected, connId, lastError }
  }

  return { start, stop, status, history }
}

export type WorkflowRoute = ReturnType<typeof createWorkflowRoute>
