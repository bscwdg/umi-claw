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
  mapWorkflowMessage,
  mapWorkflowSnapshot,
  type WorkflowEventView,
  type WorkflowRouteStatusView
} from '../agents/workflow'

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

  const log = (line: string): void => deps.logger?.(`[workflow-route] ${line}`)

  function emitEvent(event: WorkflowEventView): void {
    try {
      deps.onEvent?.(event)
    } catch (error) {
      log(`onEvent failed: ${(error as Error)?.message ?? error}`)
    }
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
      emitEvent({ type: 'offline' })
      return
    }
    if (type === 'reset') {
      emitEvent({ type: 'reset' })
      return
    }
    if (type === 'error') {
      lastError = typeof message.message === 'string' ? message.message : '工作流路由错误'
      emitEvent({ type: 'error', message: lastError })
      return
    }
    if (type === 'snapshot') {
      emitEvent({ type: 'snapshot', snapshot: mapWorkflowSnapshot(message.payload) })
      return
    }
    if (type === 'session-changed') {
      emitEvent({ type: 'session-changed', change: mapWorkflowChanged(message.payload) })
      return
    }
    if (type === 'session-message') {
      emitEvent({ type: 'session-message', message: mapWorkflowMessage(message.payload) })
    }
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
    emitEvent({ type: 'offline' })
  }

  function status(): WorkflowRouteStatusView {
    return { running: !stopped, connected, connId, lastError }
  }

  return { start, stop, status }
}

export type WorkflowRoute = ReturnType<typeof createWorkflowRoute>
