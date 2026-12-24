// electron/main/services/approvalRoute.ts —— 常驻审批投递路由（宿主侧）
//
// 为什么需要：OpenClaw 只把 plugin/exec 审批请求投递给"有审批能力的常驻 WS 客户端"。
// App 里没有现成 WS 客户端；这里用随包绿色 Node（Node 26 自带全局 WebSocket）跑
// `resources/approval-route.mjs` 子进程，宿主经 stdout/stdin 控制：
//   - 子进程收到 *.approval.requested → 宿主 pending 列表（UI 实时看到）
//   - 宿主 resolve(id, allow-once/deny) → 子进程调 approval.resolve
// 子进程自己重连 Gateway；宿主负责进程级重启与状态。
//
// 安全边界：token 只经环境变量传给子进程，不落日志；stdout 只解析 JSON 控制行；
// 只接受 allow-once/deny；子进程异常/断开只标记 offline，不抛宿主。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export interface ApprovalRouteEntry {
  id: string
  kind: string
  summary: string
  summaryTruncated: boolean
  createdAtMs: number | null
  expiresAtMs: number | null
  agent: string
  session: string
  severity?: string
  toolName?: string
  detail?: string
  detailTruncated?: boolean
}

export interface ApprovalRouteStatus {
  connected: boolean
  capable: boolean
  connId: string
  pending: number
  lastError: string
}

export interface ApprovalRouteDeps {
  nodePath: () => string
  scriptPath: () => string
  gatewayUrl: () => string
  gatewayToken: () => string
  /** 已安装 OpenClaw 的 package.json 路径；子进程每次握手读取版本，避免写死旧客户端版本 */
  openClawPackageJson: () => string
  spawn?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcessWithoutNullStreams
  logger?: (line: string) => void
  restartDelayMs?: number
  /** resolve 超时（毫秒），默认 20s；验收注入短超时覆盖"结果未知"路径，不真等 20 秒 */
  resolveTimeoutMs?: number
  /** pending 列表变化（新增/解决/断线清空）；用于系统通知与侧栏角标 */
  onPendingChange?: (entries: ApprovalRouteEntry[]) => void
}

export function createApprovalRoute(deps: ApprovalRouteDeps) {
  const pending = new Map<string, ApprovalRouteEntry>()
  const waiters = new Map<string, { resolve: (value: { ok: boolean; message?: string }) => void; timer: ReturnType<typeof setTimeout> }>()
  let child: ChildProcessWithoutNullStreams | null = null
  let connected = false
  let capable = false
  /** ready 是否已到过：用于区分「还没探测完」与「探测结果就是不可投递」 */
  let capableKnown = false
  let connId = ''
  let lastError = ''
  let stopped = true
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let stdoutBuffer = ''
  let restartAttempt = 0
  let gateCheckWaiters: Array<(loaded: boolean) => void> = []

  const log = (line: string): void => deps.logger?.(`[approval-route] ${line}`)

  /** pending 变化统一出口：通知去重/角标只看这个快照，避免各分支漏推 */
  function emitPending(): void {
    try {
      deps.onPendingChange?.(list())
    } catch (error) {
      log(`onPendingChange failed: ${(error as Error)?.message ?? error}`)
    }
  }

  /**
   * 断线/退出统一收口在途请求。
   *
   * 为什么：resolve 已经写进子进程 stdin，决定可能已生效也可能没生效；继续挂到 20s 超时
   * 会让 UI 显示"超时"而不是"断线"，用户也无从判断。gate-check 同理，不收口会空等 8s。
   */
  function settleInFlight(message: string): void {
    for (const waiter of waiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve({ ok: false, message })
    }
    waiters.clear()
    gateCheckWaiters.forEach((resolve) => resolve(false))
    gateCheckWaiters = []
  }

  function spawnChild(): void {
    if (stopped) return
    const command = deps.nodePath()
    if (!command) {
      lastError = '缺少随包 Node，无法启动审批路由'
      return
    }
    try {
      child = (deps.spawn ?? (spawn as unknown as NonNullable<ApprovalRouteDeps['spawn']>))(command, [deps.scriptPath()], {
        // 只传子进程必需的环境变量，不把宿主整份 env（含其它密钥）带过去
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          HOME: process.env.HOME,
          USERPROFILE: process.env.USERPROFILE,
          UMI_APPROVAL_GATEWAY_URL: deps.gatewayUrl(),
          UMI_APPROVAL_GATEWAY_TOKEN: deps.gatewayToken(),
          UMI_OPENCLAW_PACKAGE_JSON: deps.openClawPackageJson()
        } as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      lastError = (error as Error)?.message ?? 'spawn failed'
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
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      const text = String(chunk ?? '').trim()
      if (text) log(text.slice(0, 300))
    })
    const thisChild = child
    child.stdin.on('error', () => {
      // 子进程提前退出时写 stdin 会 EPIPE；不监听会变成未捕获异常
      lastError = '审批路由 stdin 已关闭'
    })
    child.on('close', () => {
      // 旧 child 的 close 晚到：不能覆盖新 child 引用
      if (child !== thisChild) return
      connected = false
      capable = false
      capableKnown = false
      connId = ''
      child = null
      pending.clear()
      emitPending()
      settleInFlight('审批路由已断开，结果未知，请刷新确认')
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
    if (type === 'reset') {
      pending.clear()
      emitPending()
      return
    }
    if (type === 'ready') {
      capable = message.capable !== false
      capableKnown = true
      connected = capable
      connId = typeof message.connId === 'string' ? message.connId : ''
      if (capable) {
        restartAttempt = 0
        lastError = ''
      } else {
        lastError = '审批路由已连接，但 list 能力探测失败'
        // 不可投递：刷新期残留的 pending 既不能 resolve 也不能展示处理，清掉避免幽灵条目
        pending.clear()
        emitPending()
      }
      return
    }
    if (type === 'gate-check') {
      const loaded = message.loaded === true
      gateCheckWaiters.forEach((resolve) => resolve(loaded))
      gateCheckWaiters = []
      return
    }
    if (type === 'offline') {
      connected = false
      capable = false
      capableKnown = false
      connId = ''
      pending.clear()
      emitPending()
      settleInFlight('审批路由已断开，结果未知，请刷新确认')
      return
    }
    if (type === 'error') {
      lastError = typeof message.message === 'string' ? message.message : '审批路由错误'
      return
    }
    if (type === 'requested' && message.entry && typeof message.entry === 'object') {
      // 已经探测出「路由不可投递」时忽略事件：留着只会变成既不能 allow 也不能 deny 的幽灵 pending
      if (capableKnown && !capable) return
      const entry = message.entry as ApprovalRouteEntry
      if (typeof entry.id === 'string' && entry.id) pending.set(entry.id, entry)
      emitPending()
      return
    }
    if (type === 'resolved' && typeof message.id === 'string') {
      pending.delete(message.id)
      emitPending()
      return
    }
    if (type === 'resolve-result' && typeof message.id === 'string') {
      if (message.ok === true) { pending.delete(message.id); emitPending() }
      const waiter = waiters.get(message.id)
      if (waiter) {
        waiters.delete(message.id)
        clearTimeout(waiter.timer)
        waiter.resolve({ ok: message.ok === true, message: typeof message.message === 'string' ? message.message : undefined })
      }
    }
  }

  function start(): void {
    if (!stopped) return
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
    capable = false
    capableKnown = false
    connId = ''
    pending.clear()
    emitPending()
    settleInFlight('审批路由已断开，结果未知，请刷新确认')
  }

  function status(): ApprovalRouteStatus {
    return { connected, capable, connId, pending: pending.size, lastError }
  }

  /** 启用 gate 后确认插件已被网关加载（helper 调 health 查 plugins.loaded） */
  function checkGateLoaded(timeoutMs = 8000): Promise<boolean> {
    if (!connected || !child) return Promise.resolve(false)
    return new Promise((resolve) => {
      let done = false
      const finish = (loaded: boolean): void => {
        if (done) return
        done = true
        resolve(loaded)
      }
      gateCheckWaiters.push(finish)
      try {
        child!.stdin.write(`${JSON.stringify({ type: 'check-gate' })}\n`)
      } catch {
        finish(false)
      }
      setTimeout(() => finish(false), timeoutMs)
    })
  }

  function list(): ApprovalRouteEntry[] {
    return [...pending.values()].sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
  }

  function resolve(id: string, decision: 'allow-once' | 'deny'): Promise<{ ok: boolean; message?: string }> {
    if (!connected || !capable || !child) return Promise.resolve({ ok: false, message: '审批路由未连接或不可投递' })
    const normalized = String(id ?? '').trim()
    if (!/^[^-\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,511}$/.test(normalized)) {
      return Promise.resolve({ ok: false, message: '审批 id 非法' })
    }
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        waiters.delete(normalized)
        resolvePromise({ ok: false, message: '审批提交超时，结果未知，请刷新确认' })
      }, deps.resolveTimeoutMs ?? 20_000)
      waiters.set(normalized, { resolve: resolvePromise, timer })
      try {
        child!.stdin.write(`${JSON.stringify({ type: 'resolve', id: normalized, decision })}\n`)
      } catch (error) {
        clearTimeout(timer)
        waiters.delete(normalized)
        resolvePromise({ ok: false, message: (error as Error)?.message ?? '审批提交失败' })
      }
    })
  }

  return { start, stop, status, list, resolve, checkGateLoaded }
}

export type ApprovalRoute = ReturnType<typeof createApprovalRoute>
