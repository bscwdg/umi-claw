// pluginSupervisor.ts —— 第三方插件进程 supervisor（PLAN-5.0 Phase 1 B1）
//
// 目标：单插件单进程；宿主只通过 JSON RPC 与子进程交互。
// 关键约束（B0 实测）：
// - 不能用 child-process-gone 监督 utilityProcess，只监听 UtilityProcess.exit；
// - kill 与正常退出在 Windows 都可能是 code 0 → 必须记录「是否主动终止」；
// - 死循环不会退出 → 应用层心跳（ping/pong）超时后 kill；
// - 启动失败/权限配置错误直接 disabled，不做无限重启。
//
// 依赖注入 fork，便于纯 Node 验收覆盖状态机；生产默认用 Electron utilityProcess。

import { EventEmitter } from 'node:events'
import { dirname } from 'node:path'
import type { PluginProcessSpec, PluginProcessState, HostToChildMessage, ChildToHostMessage } from './pluginProcessProtocol'

export interface ChildProcessLike extends EventEmitter {
  postMessage(message: HostToChildMessage): void
  kill(): boolean | void
  pid?: number
}

export type ForkPluginProcess = (spec: PluginProcessSpec) => ChildProcessLike

export interface PluginSupervisorOptions {
  fork: ForkPluginProcess
  readyTimeoutMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  backoffMs?: readonly number[]
  crashWindowMs?: number
  crashLimit?: number
  stopTimeoutMs?: number
  /** 宿主 onService 超时（默认 30s；避免插件服务调用把宿主 Promise 永久挂住） */
  serviceTimeoutMs?: number
  /** B3 服务桥：子进程 ctx.services.* 转发到宿主；返回 undefined 表示服务不存在 */
  onService?: (pluginId: string, service: string, method: string, args: unknown[]) => Promise<unknown>
  logger?: (line: string) => void
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_BACKOFF = [1000, 2000, 4000]

export class PluginSupervisor extends EventEmitter {
  private readonly opts: Omit<Required<PluginSupervisorOptions>, 'onService' | 'logger'> &
    Pick<PluginSupervisorOptions, 'onService' | 'logger'>
  private child: ChildProcessLike | null = null
  private spec: PluginProcessSpec | null = null
  private _state: PluginProcessState = 'stopped'
  private intentionalExit = false
  private readyWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null
  private activateWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private nextRequestId = 1
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatDeadline: NodeJS.Timeout | null = null
  private heartbeatId = 0
  private restartTimer: NodeJS.Timeout | null = null
  private readonly crashAt: number[] = []
  /** C8 运营：累计崩溃次数与最近一次异常退出归因（supervisor 实例生命周期内；stop/重启归零） */
  private totalCrashes = 0
  private lastExit: { code: number; at: number; reason: 'startup' | 'heartbeat' | 'crash' } | null = null
  /** 非进程自身退出（心跳 hang）时补归因，onExit 读取后清空 */
  private pendingCrashReason: 'heartbeat' | null = null
  private stoppedResolve: (() => void) | null = null

  constructor(options: PluginSupervisorOptions) {
    super()
    this.opts = {
      ...options,
      readyTimeoutMs: options.readyTimeoutMs ?? 10_000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5_000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 2_000,
      backoffMs: options.backoffMs ?? DEFAULT_BACKOFF,
      crashWindowMs: options.crashWindowMs ?? 5 * 60_000,
      crashLimit: options.crashLimit ?? 3,
      stopTimeoutMs: options.stopTimeoutMs ?? 3000,
      serviceTimeoutMs: options.serviceTimeoutMs ?? 30_000
    }
    // 心跳必须「发一次后等超时，再发下一次」；interval <= timeout 会让 deadline 永远被下一次 ping 清掉
    if (this.opts.heartbeatIntervalMs <= this.opts.heartbeatTimeoutMs) {
      throw new Error(
        `heartbeatIntervalMs(${this.opts.heartbeatIntervalMs}) 必须大于 heartbeatTimeoutMs(${this.opts.heartbeatTimeoutMs})`
      )
    }
  }

  get state(): PluginProcessState {
    return this._state
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get crashCount(): number {
    return this.totalCrashes
  }

  get lastExitInfo(): { code: number; at: number; reason: 'startup' | 'heartbeat' | 'crash' } | null {
    return this.lastExit
  }

  private setState(next: PluginProcessState): void {
    if (this._state === next) return
    this._state = next
    this.opts.logger?.(`[plugin-process] ${this.spec?.pluginId ?? '-'} → ${next}`)
    this.emit('state', next)
  }

  async start(spec: PluginProcessSpec): Promise<void> {
    if (this._state === 'running' || this._state === 'starting') return
    if (this._state === 'stopping') throw new Error('插件进程正在停止，稍后再启动')
    if (this._state === 'disabled') throw new Error('插件进程已熔断（disabled），需手动恢复')
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.spec = spec
    this.setState('starting')
    this.intentionalExit = false
    const child = this.opts.fork({ ...spec, onLog: (line: string) => this.opts.logger?.(line) })
    this.child = child
    // 监听器闭包绑定本次 fork 的 child：旧 generation 的迟到 exit/message 一律忽略
    child.on('message', (message: unknown) => {
      if (this.child !== child) return
      this.onMessage(message)
    })
    child.on('exit', (code: number) => {
      if (this.child !== child) return
      this.onExit(code)
    })
    child.on('error', (error: Error) => this.opts.logger?.(`[plugin-process] fork 失败：${error.message}`))

    try {
      await this.waitReady(child, spec)
      await this.waitActivated(child)
      this.setState('running')
      this.startHeartbeat()
    } catch (e) {
      this.setState('disabled')
      // 启动失败主动 kill：标记 intentional，避免 exit 被当成 crash 触发重启
      this.intentionalExit = true
      this.killChild()
      throw e
    }
  }

  private waitReady(child: ChildProcessLike, spec: PluginProcessSpec): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null
        reject(new Error(`插件进程启动超时（${this.opts.readyTimeoutMs}ms）`))
      }, this.opts.readyTimeoutMs)
      this.readyWaiter = {
        resolve: () => {
          clearTimeout(timer)
          this.readyWaiter = null
          resolve()
        },
        reject: (e) => {
          clearTimeout(timer)
          this.readyWaiter = null
          reject(e)
        }
      }
      child.postMessage({
        type: 'init',
        pluginId: spec.pluginId,
        pluginVersion: spec.version,
        mainPath: spec.mainPath,
        hostVersion: spec.hostVersion,
        config: spec.config,
        services: spec.services ?? [],
        serviceTimeoutMs: spec.serviceTimeoutMs
      })
    })
  }

  private waitActivated(child: ChildProcessLike): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.activateWaiter = null
        reject(Object.assign(new Error('插件 activate 超时'), { code: 'PLUGIN_TIMEOUT' }))
      }, this.opts.readyTimeoutMs)
      this.activateWaiter = {
        resolve: () => {
          clearTimeout(timer)
          this.activateWaiter = null
          resolve()
        },
        reject: (e) => {
          clearTimeout(timer)
          this.activateWaiter = null
          reject(e)
        }
      }
      child.postMessage({ type: 'activate' })
    })
  }

  private onMessage(raw: unknown): void {
    const message = raw as ChildToHostMessage
    switch (message?.type) {
      case 'ready':
        this.readyWaiter?.resolve()
        break
      case 'activated':
        this.activateWaiter?.resolve()
        break
      case 'deactivated':
        break
      case 'pong':
        // 只接受当前心跳 id：错误/迟到 pong 不能续命
        if (message.id !== this.heartbeatId) break
        if (this.heartbeatDeadline) {
          clearTimeout(this.heartbeatDeadline)
          this.heartbeatDeadline = null
        }
        break
      case 'result': {
        const pending = this.pending.get(message.id)
        if (!pending) break
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        if (message.ok) pending.resolve(message.data)
        else {
          const error = new Error(message.error?.message ?? '插件调用失败') as Error & { code?: string }
          error.code = message.error?.code ?? 'PLUGIN_OPERATION_FAILED'
          pending.reject(error)
        }
        break
      }
      case 'log':
        this.opts.logger?.(`[plugin:${this.spec?.pluginId ?? '?'}] ${message.message}`)
        this.emit('log', message)
        break
      case 'service':
        // activate 期间插件可能已经调用 ctx.services（官方插件在 activate 里 migrate）；
        // starting 阶段必须服务，否则 activate 会被 30s 超时拖死并 disabled。
        if (this._state === 'running' || this._state === 'starting') void this.handleService(message)
        break
      case 'event':
        this.emit('plugin-event', message)
        break
      default:
        this.opts.logger?.(`[plugin-process] 未知子进程消息：${JSON.stringify(message)}`)
    }
  }

  private async withServiceTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(`宿主服务调用超时：${label}`), { code: 'PLUGIN_OPERATION_FAILED' }))
          }, this.opts.serviceTimeoutMs)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async handleService(message: Extract<ChildToHostMessage, { type: 'service' }>): Promise<void> {
    const child = this.child
    if (!child) return
    try {
      if (!this.opts.onService) throw Object.assign(new Error('宿主未提供服务桥'), { code: 'PLUGIN_OPERATION_FAILED' })
      const data = await this.withServiceTimeout(
        this.opts.onService(this.spec?.pluginId ?? '', message.service, message.method, message.args),
        `${message.service}.${message.method}`
      )
      if (this.child !== child) return
      try {
        child.postMessage({ type: 'service-result', id: message.id, ok: true, data })
      } catch {
        /* child 已退出 */
      }
    } catch (e) {
      if (this.child !== child) return
      try {
        child.postMessage({
          type: 'service-result',
          id: message.id,
          ok: false,
          error: {
            code: (e as { code?: string })?.code ?? 'PLUGIN_OPERATION_FAILED',
            message: (e as Error)?.message ?? String(e)
          }
        })
      } catch {
        /* child 已退出 */
      }
    }
  }

  private onExit(code: number): void {
    const wasIntentional = this.intentionalExit
    const wasStarting = this._state === 'starting'
    this.child = null
    this.stopHeartbeat()
    this.rejectPending(new Error('插件进程已退出'))
    this.readyWaiter?.reject(new Error('插件进程启动时退出'))
    this.activateWaiter?.reject(new Error('插件进程激活时退出'))
    if (wasIntentional) {
      // 启动失败时先置 disabled，kill 后的 exit 不能把终态改写回 stopped
      if (this._state !== 'disabled') this.setState('stopped')
      this.stoppedResolve?.()
      this.stoppedResolve = null
      return
    }
    this.opts.logger?.(`[plugin-process] ${this.spec?.pluginId ?? '?'} 异常退出 code=${code}`)
    // 启动阶段就退出（入口不存在/权限 allowlist 配错/语法错误）→ 直接 disabled，不重启
    if (wasStarting) {
      // 启动/激活失败不重试也不计入崩溃预算，但保留归因供排障
      this.lastExit = { code, at: Date.now(), reason: 'startup' }
      this.setState('disabled')
      return
    }
    this.totalCrashes += 1
    this.lastExit = { code, at: Date.now(), reason: this.pendingCrashReason ?? 'crash' }
    this.pendingCrashReason = null
    this.setState('crashed')
    if (this.exceededCrashBudget()) {
      this.setState('disabled')
      return
    }
    const attempt = this.crashAt.length
    const delay = this.opts.backoffMs[Math.min(attempt - 1, this.opts.backoffMs.length - 1)] ?? 4000
    this.opts.logger?.(`[plugin-process] ${delay}ms 后重启（第 ${attempt} 次）`)
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.spec) {
        void this.start(this.spec).catch((e) => {
          this.opts.logger?.(`[plugin-process] 重启失败：${(e as Error).message}`)
        })
      }
    }, delay)
  }

  private exceededCrashBudget(): boolean {
    const now = Date.now()
    this.crashAt.push(now)
    while (this.crashAt.length && now - this.crashAt[0] > this.opts.crashWindowMs) this.crashAt.shift()
    return this.crashAt.length >= this.opts.crashLimit
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this._state !== 'running' || !this.child) return
      const id = this.nextRequestId++
      this.heartbeatId = id
      try {
        this.child.postMessage({ type: 'ping', id })
      } catch (e) {
        this.opts.logger?.(`[plugin-process] 心跳发送失败：${(e as Error).message}，按 hang 处理`)
        this.intentionalExit = false
        this.pendingCrashReason = 'heartbeat'
        this.killChild()
        return
      }
      if (this.heartbeatDeadline) clearTimeout(this.heartbeatDeadline)
      this.heartbeatDeadline = setTimeout(() => {
        this.heartbeatDeadline = null
        this.opts.logger?.(`[plugin-process] ${this.spec?.pluginId ?? '?'} 心跳超时，判定 hang`)
        this.intentionalExit = false
        this.killChild()
      }, this.opts.heartbeatTimeoutMs)
    }, this.opts.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.heartbeatDeadline) clearTimeout(this.heartbeatDeadline)
    this.heartbeatTimer = null
    this.heartbeatDeadline = null
  }

  private killChild(): void {
    try {
      this.child?.kill()
    } catch {
      /* 已退出 */
    }
  }

  private rejectPending(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  async invoke(method: string, payload?: unknown, timeoutMs = 10_000): Promise<unknown> {
    if (this._state !== 'running' || !this.child) throw new Error('插件进程未运行')
    const id = this.nextRequestId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Object.assign(new Error(`插件调用超时：${method}`), { code: 'PLUGIN_TIMEOUT' }))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child!.postMessage({ type: 'invoke', id, method, payload })
    })
  }

  async stop(): Promise<void> {
    // 先取消待重启/心跳：crashed 状态下 child 已为 null，但 restartTimer 可能还在排队
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.intentionalExit = true
    this.stopHeartbeat()
    if (!this.child) {
      // disabled 是终态，stop 不能把它洗成 stopped 让 start 绕过熔断
      if (this._state !== 'disabled') this.setState('stopped')
      return
    }
    this.setState('stopping')
    const stoppingChild = this.child
    const done = new Promise<void>((resolve) => {
      this.stoppedResolve = resolve
    })
    try {
      this.child.postMessage({ type: 'shutdown' })
    } catch {
      this.killChild()
    }
    await Promise.race([
      done,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          // 只 kill 本次 stop 启动时的 child；若已被换代，绝不动新 child
          if (this.child === stoppingChild) this.killChild()
          resolve()
        }, this.opts.stopTimeoutMs)
      )
    ])
    this.stoppedResolve = null
    if (this.child === null && this._state !== 'disabled') this.setState('stopped')
  }

  /** 显式恢复：清空崩溃窗口后允许从 disabled 重新 start */
  reset(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.crashAt.length = 0
    this.stopHeartbeat()
    this.intentionalExit = true
    this.killChild()
    this.setState('stopped')
  }

  async dispose(): Promise<void> {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.stopHeartbeat()
    this.intentionalExit = true
    this.killChild()
    this.setState('stopped')
  }
}

export function createPluginSupervisor(options: PluginSupervisorOptions): PluginSupervisor {
  return new PluginSupervisor(options)
}

export interface UtilityProcessForkApi {
  fork(
    modulePath: string,
    args?: string[],
    options?: Record<string, unknown>
  ): ChildProcessLike
}

/**
 * 生产 fork：Electron utilityProcess（由调用方注入 electron.utilityProcess，避免 kernel 直接 import electron）。
 * 注意：权限 env 必须显式传入，缺省 fail-closed，绝不默认透传 process.env。
 */
export function createUtilityProcessFork(utilityProcess: UtilityProcessForkApi): ForkPluginProcess {
  return (spec) => {
    if (!spec.env) {
      throw Object.assign(new Error('PLUGIN_PERMISSION_CONFIG_INVALID：fork 必须显式传权限 env'), {
        code: 'PLUGIN_PERMISSION_CONFIG_INVALID'
      })
    }
    const child = utilityProcess.fork(spec.entry, [], {
      cwd: spec.cwd ?? dirname(spec.mainPath),
      env: spec.env as NodeJS.ProcessEnv,
      serviceName: `plugin-${spec.pluginId}`,
      ...(spec.execArgv?.length ? { execArgv: spec.execArgv } : {}),
      stdio: 'pipe'
    })
    // 子进程日志单独前缀转发；pipe 必须有人读，否则写满会阻塞子进程
    const proc = child as unknown as {
      stdout?: NodeJS.ReadableStream
      stderr?: NodeJS.ReadableStream
    }
    const forward = (stream: 'out' | 'err', chunk: unknown): void => {
      const text = `[plugin:${spec.pluginId}] ${String(chunk)}`.trimEnd()
      if (spec.onLog) {
        spec.onLog(text)
        return
      }
      if (stream === 'err') process.stderr.write(text + '\n')
      else process.stdout.write(text + '\n')
    }
    proc.stdout?.on('data', (chunk) => forward('out', chunk))
    proc.stderr?.on('data', (chunk) => forward('err', chunk))
    return child
  }
}
