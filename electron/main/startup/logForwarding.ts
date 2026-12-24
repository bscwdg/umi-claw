import { HOST_IPC } from '../../shared/hostIpc'
// electron/main/startup/logForwarding.ts —— 宿主日志/状态/下载进度转发到渲染进程
//
// 为什么从 index.ts 拆出：这段是「事件源 → 窗口推送」的纯接线，依赖只有 getWindow/manager/telemetry，
// 放在 index 里让启动编排膨胀且无法单测（状态推送字段、ready 只记一次、停止播报）。
// 拆出后 index 只留一行注入；测试用 fake deps 直接验证行为，不启动 Electron。

export interface ForwardedWindow {
  isDestroyed(): boolean
  webContents: {
    send(channel: string, payload: unknown): void
  }
}

export interface LogForwardingStatus {
  ready?: boolean
  starting?: boolean
  startedAt?: number
  startupMs?: number
  maintenance?: unknown
  bootPhase?: unknown
  estimateStartupMs?: unknown
}

export interface LogForwardingManager {
  getStatus(): LogForwardingStatus
  on(event: string, handler: (...args: any[]) => void): unknown
}

export interface LogForwardingDeps {
  getWindow(): ForwardedWindow | null
  clawManager: LogForwardingManager
  channelManager: { on(event: string, handler: (...args: any[]) => void): unknown }
  downloadManager: { on(event: string, handler: (...args: any[]) => void): unknown }
  telemetry?: { record(event: string, props: any): void }
  triggerVoiceAutoSpeak(text: string): Promise<void>
}

export interface LogForwarding {
  /** 绑定事件源（app.whenReady 里调用一次） */
  setup(): void
}

/**
 * 绑定 claw/channel/download 三类事件到窗口。
 *
 * 注意：`gateway_ready` 只按 startedAt 去重（adopt 复用的网关没有 startupMs，不记录）；
 * 停止播报只在窗口存在时触发，与原 index 行为一致。
 */
export function createLogForwarding(deps: LogForwardingDeps): LogForwarding {
  let telemetryGatewayGeneration: number | null = null

  const send = (channel: string, payload: unknown): void => {
    const win = deps.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }

  return {
    setup(): void {
      // clawManager 发日志时带上写入环形缓冲的同一 time，前端才能按 type+time+line
      // 稳定去重历史日志与实时日志（各自 Date.now() 会跨毫秒产生重复条目）。
      const logHandler = (line: string, type: 'stdout' | 'stderr', time?: number) => {
        send(HOST_IPC.clawLog, {
          line,
          type,
          time: typeof time === 'number' ? time : Date.now()
        })
      }

      const statusHandler = (running: boolean, port?: number) => {
        const full = deps.clawManager.getStatus()
        // 5.x P1：网关就绪事件（只记真实冷启动耗时；adopt 复用的网关没有 startupMs，跳过）
        if (
          deps.telemetry &&
          running &&
          full.ready &&
          full.startedAt &&
          typeof full.startupMs === 'number' &&
          telemetryGatewayGeneration !== full.startedAt
        ) {
          telemetryGatewayGeneration = full.startedAt
          deps.telemetry.record('gateway_ready', {
            spawnToReadyMs: Math.round(full.startupMs),
            readyMetric: 'core-ready'
          })
        }
        const win = deps.getWindow()
        if (win && !win.isDestroyed()) {
          // 转发全量状态（含 maintenance）：doctor 修复期间 running 不变，
          // 但前端要能据此把「已停止」细化为「修复中」，避免用户以为卡死。
          win.webContents.send(HOST_IPC.clawStatusChange, {
            running,
            port,
            maintenance: full.maintenance,
            // ready/starting 一起推：长启动（分钟级）期间前端要能实时从「启动中」翻到「已就绪」
            ready: full.ready,
            starting: full.starting,
            startedAt: full.startedAt,
            startupMs: full.startupMs,
            bootPhase: full.bootPhase,
            estimateStartupMs: full.estimateStartupMs
          })
          // 2.0 营销域：网关停止时播一句提示（eventId 可省）
          if (!running) void deps.triggerVoiceAutoSpeak('OpenClaw 已停止')
        }
      }

      deps.clawManager.on('log', logHandler)
      deps.channelManager.on('log', ((line: string, type: string) => {
        send(HOST_IPC.clawLog, { line, type, time: Date.now() })
      }))
      deps.clawManager.on('statusChange', statusHandler)

      deps.downloadManager.on('progress', ((progress: unknown) => {
        send(HOST_IPC.envProgress, progress)
      }))
    }
  }
}
