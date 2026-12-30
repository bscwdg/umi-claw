// electron/main/services/deviceBridge.ts —— 宿主设备桥（P1：WebSocket 传输）
//
// 设备桥核心（protocol/session/pairing/voicePipeline）保持纯 Node；这里只做：
// 用 ws 开本机/局域网 WebSocket 服务，把文本/二进制帧送进 DeviceSession。
// 默认 127.0.0.1 + 开发 token；P2 显式 host 可开放局域网（明文 ws，风险已确认），
// P4 串口、P5 云中继复用同一个 DeviceSession。

import { WebSocketServer, WebSocket } from 'ws'
import type { RawData } from 'ws'
import type { VoiceManager } from '../fish/voice'
import type { CharacterVoiceTurn } from '../character/wiring'
import { DEVICE_MAX_FRAME_BYTES, encodeMessage, type HostToDeviceMessage } from '../device/protocol'
import { DevicePairingRegistry } from '../device/pairing'
import type { DevicePairingRecord } from '../device/pairing'
import { DeviceRateLimiter } from '../device/rateLimiter'
import { createDeviceSession, type DeviceSessionRateLimiter } from '../device/session'
import { createDeviceVoicePipeline } from '../device/voicePipeline'
import type { DeviceBridgeDeviceView } from '../device/bridgeConfig'

/**
 * WP-B 限流/配对阈值（服务层语义键；内部映射到三个 DeviceRateLimiter 实例）。
 * 全部可选，生产缺省取计划 §18.3.4：连接 30/60s、hello 10/60s、auth 5 次失败冷却 60s
 * （指数退避封顶 5min）。accept 用小阈值 + 注入 now 验证。
 */
export interface DeviceBridgeRateLimitOptions {
  now?: () => number
  connectionMaxEvents?: number
  connectionWindowMs?: number
  helloMaxEvents?: number
  helloWindowMs?: number
  authMaxFailures?: number
  authCooldownMs?: number
  authBackoffFactor?: number
  authMaxCooldownMs?: number
  /** pending/码协商 TTL（缺省 5min） */
  pendingTtlMs?: number
}

export interface DeviceBridgeServiceOptions {
  voiceTurn: CharacterVoiceTurn
  voiceManager: Pick<VoiceManager, 'speak' | 'readAudio' | 'cancel'> | null
  port: number
  /** 缺省只绑定本机回环；P2 开放局域网时由用户显式配置 */
  host?: string
  /** 开发 token；为空时走真实配对（hello → 用户批准 → pair_approved → token 鉴权） */
  devToken: string
  /** 配对记录持久化（只含 token 哈希） */
  loadPairedRecords?: () => DevicePairingRecord[]
  savePairedRecords?: (records: DevicePairingRecord[]) => void
  hostVersion?: string
  heartbeatIntervalMs?: number
  /** 注入时钟（配对 TTL/限流可测）；生产缺省 Date.now */
  now?: () => number
  /** WP-B 限流与 pending TTL 配置（缺省生产阈值） */
  rateLimits?: DeviceBridgeRateLimitOptions
  logger?: (message: string) => void
}

export interface DeviceBridgeServiceStatus {
  running: boolean
  host: string
  port: number
  connections: number
}

export interface DeviceBridgeService {
  start(): Promise<{ host: string; port: number }>
  stop(): Promise<void>
  status(): DeviceBridgeServiceStatus
  listDevices(): DeviceBridgeDeviceView[]
  approvePairing: (deviceId: string, options?: { codeConfirmed?: boolean }) => boolean
  unpair: (deviceId: string) => boolean
  clearPairings: (force?: boolean) => boolean
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data as ArrayBuffer)
}

export function createDeviceBridgeService(
  options: DeviceBridgeServiceOptions
): DeviceBridgeService {
  const host = options.host ?? '127.0.0.1'
  const logger = options.logger ?? ((message: string) => console.log(message))
  const limits = options.rateLimits ?? {}
  // 时钟可从顶层或 rateLimits.now 注入（accept 统一放 rateLimits.now）；生产用 Date.now
  const now = limits.now ?? options.now ?? (() => Date.now())
  let persistPairing = (): boolean => true
  const pairing = new DevicePairingRegistry({
    devToken: options.devToken || undefined,
    ...(limits.pendingTtlMs ? { pendingTtlMs: limits.pendingTtlMs } : {}),
    now,
    onPairedChange: () => persistPairing()
  })

  // WP-B 三类限流：连接 / hello 用滑动窗口（各自独立实例），auth 用失败冷却+退避
  const connectionLimiter = new DeviceRateLimiter({
    now,
    windowMs: limits.connectionWindowMs ?? 60_000,
    maxEventsPerWindow: limits.connectionMaxEvents ?? 30
  })
  const helloLimiter = new DeviceRateLimiter({
    now,
    windowMs: limits.helloWindowMs ?? 60_000,
    maxEventsPerWindow: limits.helloMaxEvents ?? 10
  })
  const authLimiter = new DeviceRateLimiter({
    now,
    maxAuthFailures: limits.authMaxFailures ?? 5,
    cooldownMs: limits.authCooldownMs ?? 60_000,
    backoffFactor: limits.authBackoffFactor ?? 2,
    maxCooldownMs: limits.authMaxCooldownMs ?? 5 * 60_000
  })
  // session 只依赖最小端口；hello 走 helloLimiter 窗口，auth 走 authLimiter
  const sessionRateLimiter: DeviceSessionRateLimiter = {
    hitHello: (key) => helloLimiter.hit(key),
    checkAuth: (key) => authLimiter.checkAuth(key),
    noteAuthFailure: (key) => authLimiter.noteAuthFailure(key),
    noteAuthSuccess: (key) => authLimiter.noteAuthSuccess(key)
  }
  if (options.loadPairedRecords) {
    try {
      const loaded = pairing.loadPairedRecords(options.loadPairedRecords())
      if (loaded > 0) logger(`[device] 已加载 ${loaded} 台配对设备`)
    } catch (error) {
      logger(`[device] 读取配对记录失败: ${(error as Error)?.message ?? String(error)}`)
    }
  }
  const pipeline = createDeviceVoicePipeline({
    voiceTurn: options.voiceTurn,
    voiceManager: options.voiceManager,
    logger
  })
  let server: WebSocketServer | null = null
  let heartbeat: NodeJS.Timeout | null = null
  let actualPort = options.port
  let running = false
  const sockets = new Map<WebSocket, { lastActivity: number }>()
  const sessions = new Map<WebSocket, ReturnType<typeof createDeviceSession>>()

  const finishConnection = (ws: WebSocket): void => {
    const session = sessions.get(ws)
    if (session) {
      // 连接断开：清掉它创建且尚未批准的 pending，避免占槽残留（P2-1）
      pairing.discardPendingBySession(session.sessionId)
      session.dispose()
      sessions.delete(ws)
    }
    sockets.delete(ws)
  }

  persistPairing = (): boolean => {
    if (!options.savePairedRecords) return true
    try {
      options.savePairedRecords(pairing.exportPairedRecords())
      return true
    } catch (error) {
      logger(`[device] 保存配对记录失败: ${(error as Error)?.message ?? String(error)}`)
      return false
    }
  }

  const listDevices = (): DeviceBridgeDeviceView[] => {
    const merged = new Map<string, DeviceBridgeDeviceView>()
    for (const record of pairing.listPaired()) {
      merged.set(record.deviceId, {
        deviceId: record.deviceId,
        ...(record.name ? { name: record.name } : {}),
        ...(record.firmware ? { firmware: record.firmware } : {}),
        paired: true,
        pending: false,
        online: false,
        pairedAt: record.pairedAt
      })
    }
    for (const record of pairing.listPending()) {
      const existing = merged.get(record.deviceId)
      merged.set(record.deviceId, {
        deviceId: record.deviceId,
        ...(record.name ? { name: record.name } : existing?.name ? { name: existing.name } : {}),
        ...(record.firmware
          ? { firmware: record.firmware }
          : existing?.firmware
            ? { firmware: existing.firmware }
            : {}),
        paired: existing?.paired ?? false,
        pending: true,
        ...(record.approved ? { approved: true } : {}),
        online: existing?.online ?? false,
        // 码字段仅来自未批准 pending（listPending 已保证 approved 项不带码）
        ...(!record.approved && record.pairCode ? { pairCode: record.pairCode } : {}),
        ...(!record.approved ? { codeConfirmed: record.codeConfirmed === true } : {}),
        ...(!record.approved && record.codeExpiresAt !== undefined
          ? { codeExpiresAt: record.codeExpiresAt }
          : {}),
        ...(existing?.pairedAt !== undefined ? { pairedAt: existing.pairedAt } : {}),
        firstSeenAt: record.firstSeenAt
      })
    }
    for (const session of sessions.values()) {
      const info = session.getDeviceInfo()
      if (!info.deviceId) continue
      const existing = merged.get(info.deviceId)
      // 列表只展示配对登记里的设备；开发 token 联调设备不伪装成“已配对”
      if (!existing) continue
      merged.set(info.deviceId, {
        deviceId: info.deviceId,
        ...(info.name ? { name: info.name } : existing?.name ? { name: existing.name } : {}),
        ...(info.firmware
          ? { firmware: info.firmware }
          : existing?.firmware
            ? { firmware: existing.firmware }
            : {}),
        paired: existing?.paired ?? pairing.isPaired(info.deviceId),
        pending: existing?.pending ?? false,
        ...(existing?.approved ? { approved: true } : {}),
        online: true,
        authenticated: info.authenticated,
        // session 合并是该设备的最后一次写入，必须保留 pending 阶段的码字段
        ...(existing?.pairCode ? { pairCode: existing.pairCode } : {}),
        ...(existing?.codeConfirmed !== undefined ? { codeConfirmed: existing.codeConfirmed } : {}),
        ...(existing?.codeExpiresAt !== undefined ? { codeExpiresAt: existing.codeExpiresAt } : {}),
        ...(existing?.pairedAt !== undefined ? { pairedAt: existing.pairedAt } : {}),
        ...(existing?.firstSeenAt !== undefined ? { firstSeenAt: existing.firstSeenAt } : {})
      })
    }
    return [...merged.values()].sort((a, b) => {
      if (a.paired !== b.paired) return a.paired ? -1 : 1
      return a.deviceId.localeCompare(b.deviceId)
    })
  }

  const approvePairing = (
    deviceId: string,
    options: { codeConfirmed?: boolean } = {}
  ): boolean => {
    // WP-B：渲染端必须显式确认核对过 6 位码；服务不提供 legacy 提权入口
    if (options.codeConfirmed !== true) return false
    const candidates = [...sessions.values()].filter((session) => {
      const info = session.getDeviceInfo()
      return info.deviceId === deviceId && !info.authenticated
    })
    if (candidates.length === 0) return false

    // 严格定向：只批准 pending 绑定的 canonical 协商会话，绝不退而选「最早/最新」的其它
    // 在线连接——并发场景下那可能是同 ID 冒名者（P4/P10）。绑定缺失或原会话已离线都失败，
    // 让 UI 提示设备重新进入配对（新 hello 会重新协商出新 canonical）。
    const canonicalSessionId = pairing.getPendingSessionId(deviceId)
    if (!canonicalSessionId) return false
    const target = candidates.find((session) => session.sessionId === canonicalSessionId)
    if (!target) return false

    // confirmCode 再次校验 sessionId 绑定与 TTL（纵深防御）
    if (!pairing.confirmCode(deviceId, target.sessionId)) return false
    // approve 会删除 pending，先取「是否真的核对过 6 位码」用于准确审计（旧固件无码放行）
    const hadPairCode = pairing.pendingHasPairCode(deviceId)
    const approved = pairing.approve(deviceId)
    if (!approved) return false
    if (!target.sendPairApproved(approved.token, approved.challenge)) {
      pairing.rollbackApproval(deviceId)
      return false
    }
    // 同一 deviceId 只保留 canonical 待配对连接；其它未鉴权连接（含同 ID 冒名连接）断开
    for (const [ws, session] of [...sessions.entries()]) {
      if (session === target || session.getDeviceInfo().deviceId !== deviceId) continue
      try {
        ws.close(1008, 'duplicate pairing')
      } catch {
        /* ignore */
      }
      finishConnection(ws)
    }
    logger(
      hadPairCode
        ? `[device] 已批准设备配对（6 位码已核对，定向 session=${target.sessionId}）: ${deviceId}`
        : `[device] 已批准设备配对（旧固件无配对码，未做码核对，定向 session=${target.sessionId}）: ${deviceId}`
    )
    return true
  }

  const unpair = (deviceId: string): boolean => {
    const previousPaired = pairing.exportPairedRecords()
    const removed = pairing.unpair(deviceId)
    if (!removed) return false
    if (!persistPairing()) {
      pairing.loadPairedRecords(previousPaired)
      return false
    }
    for (const [ws, session] of [...sessions.entries()]) {
      if (session.getDeviceInfo().deviceId !== deviceId) continue
      try {
        ws.close(1008, 'unpaired')
      } catch {
        /* ignore */
      }
      finishConnection(ws)
    }
    logger(`[device] 已解除设备配对: ${deviceId}`)
    return true
  }

  const clearPairings = (force = false): boolean => {
    const previousPaired = pairing.exportPairedRecords()
    for (const record of pairing.listPaired()) pairing.unpair(record.deviceId)
    for (const record of pairing.listPending()) pairing.unpair(record.deviceId)
    if (!persistPairing()) {
      if (!force) {
        // 写盘失败时至少恢复已配对记录；待配对可让设备重连重新登记
        pairing.loadPairedRecords(previousPaired)
        return false
      }
      logger('[device] 配对记录写盘失败；删除全部仍强制清空内存')
    }
    for (const [ws, session] of [...sessions.entries()]) {
      if (!session.getDeviceInfo().deviceId) continue
      try {
        ws.close(1008, 'unpaired')
      } catch {
        /* ignore */
      }
      finishConnection(ws)
    }
    return true
  }

  const start = async (): Promise<{ host: string; port: number }> => {
    if (running) return { host, port: actualPort }
    const next = new WebSocketServer({
      host,
      port: options.port,
      // 留出余量让 64KB 上限先由会话回 PROTOCOL_ERROR；极端大帧仍由 ws 直接关闭
      maxPayload: DEVICE_MAX_FRAME_BYTES * 4,
      perMessageDeflate: false
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        next.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        next.off('error', onError)
        resolve()
      }
      next.once('error', onError)
      next.once('listening', onListening)
    })
    server = next
    const address = next.address()
    if (address && typeof address === 'object') actualPort = address.port
    running = true

    next.on('error', (error) => {
      logger(`[device] WebSocket 服务错误: ${error.message}`)
    })
    next.on('connection', (ws, req) => {
      // 连接级限流：key 只按 IP（此刻还没有可信 deviceId）；超限直接关闭，不建会话
      const remoteAddress =
        (typeof req?.socket?.remoteAddress === 'string' && req.socket.remoteAddress) ||
        (ws as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress ||
        'unknown'
      const connDecision = connectionLimiter.hit(remoteAddress)
      if (!connDecision.allowed) {
        logger(`[device] 连接被限流（${remoteAddress}，retryAfter=${connDecision.retryAfterSec ?? '-'}s）`)
        try {
          ws.close(1008, 'RATE_LIMITED')
        } catch {
          /* ignore */
        }
        return
      }

      // 某个绑定 sessionId 是否仍在线（其 ws 仍 OPEN 且未被 finishConnection 移除）。
      // registry 用它保护 canonical pending 与已批准 approval 不被并发二连接管（P10）。
      const isSessionActive = (sessionId: string): boolean => {
        for (const [otherWs, otherSession] of sessions.entries()) {
          if (otherSession.sessionId !== sessionId) continue
          return otherWs.readyState === WebSocket.OPEN
        }
        return false
      }

      const session = createDeviceSession({
        pairing,
        pipeline,
        hostVersion: options.hostVersion,
        logger,
        remoteAddress,
        rateLimiter: sessionRateLimiter,
        isSessionActive,
        transport: {
          sendJson: (message: HostToDeviceMessage): boolean => {
            if (ws.readyState !== WebSocket.OPEN) return false
            ws.send(encodeMessage(message), { binary: false })
            return true
          },
          sendPcm: (chunk: Uint8Array): void => {
            if (ws.readyState !== WebSocket.OPEN) return
            ws.send(Buffer.from(chunk), { binary: true })
          },
          close: (): void => {
            if (ws.readyState === WebSocket.OPEN) ws.close(1008, 'closed by host')
          }
        }
      })
      sessions.set(ws, session)
      sockets.set(ws, { lastActivity: Date.now() })
      ws.on('pong', () => {
        const record = sockets.get(ws)
        if (record) record.lastActivity = Date.now()
      })
      ws.on('message', (data, isBinary) => {
        const record = sockets.get(ws)
        if (record) record.lastActivity = Date.now()
        const buffer = rawDataToBuffer(data)
        if (buffer.byteLength > DEVICE_MAX_FRAME_BYTES) {
          session.handleOversizeFrame()
          return
        }
        if (isBinary) {
          session.handlePcm(buffer)
          return
        }
        const text = buffer.toString('utf8')
        void session.handleJson(text).catch((error) => {
          logger(`[device] 控制消息处理失败: ${(error as Error)?.message ?? String(error)}`)
        })
      })
      ws.on('close', () => finishConnection(ws))
      ws.on('error', (error) => {
        logger(`[device] 连接错误: ${error.message}`)
      })
    })

    heartbeat = setInterval(() => {
      const now = Date.now()
      const timeoutMs = (options.heartbeatIntervalMs ?? 15_000) * 3
      for (const [ws, record] of sockets) {
        if (now - record.lastActivity > timeoutMs) {
          ws.terminate()
          continue
        }
        try {
          ws.ping()
        } catch {
          /* 连接可能已关闭，由 close 事件清理 */
        }
      }
    }, options.heartbeatIntervalMs ?? 15_000)
    heartbeat.unref?.()

    logger(
      `[device] 设备桥已启动：ws://${host}:${actualPort}（${options.devToken ? '开发 token / 配对 token 鉴权' : '配对 token 鉴权'}）`
    )
    return { host, port: actualPort }
  }

  const stop = async (): Promise<void> => {
    if (heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    for (const ws of [...sockets.keys()]) {
      try {
        ws.close(1001, '设备桥停止')
      } catch {
        /* ignore */
      }
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
      finishConnection(ws)
    }
    const current = server
    server = null
    running = false
    if (current) {
      await new Promise<void>((resolve) => {
        current.close(() => resolve())
      })
    }
  }

  const status = (): DeviceBridgeServiceStatus => ({
    running,
    host,
    port: actualPort,
    connections: sessions.size
  })

  return { start, stop, status, listDevices, approvePairing, unpair, clearPairings }
}
