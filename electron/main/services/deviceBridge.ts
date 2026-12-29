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
import { createDeviceSession } from '../device/session'
import { createDeviceVoicePipeline } from '../device/voicePipeline'
import type { DeviceBridgeDeviceView } from '../device/bridgeConfig'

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
  approvePairing: (deviceId: string) => boolean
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
  let persistPairing = (): boolean => true
  const pairing = new DevicePairingRegistry({
    devToken: options.devToken || undefined,
    onPairedChange: () => persistPairing()
  })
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
        ...(existing?.pairedAt !== undefined ? { pairedAt: existing.pairedAt } : {}),
        ...(existing?.firstSeenAt !== undefined ? { firstSeenAt: existing.firstSeenAt } : {})
      })
    }
    return [...merged.values()].sort((a, b) => {
      if (a.paired !== b.paired) return a.paired ? -1 : 1
      return a.deviceId.localeCompare(b.deviceId)
    })
  }

  const approvePairing = (deviceId: string): boolean => {
    const matching = [...sessions.values()].filter(
      (session) => {
        const info = session.getDeviceInfo()
        return info.deviceId === deviceId && !info.authenticated
      }
    )
    if (matching.length === 0) return false
    const approved = pairing.approve(deviceId)
    if (!approved) return false
    const target = matching[matching.length - 1]
    if (!target.sendPairApproved(approved.token)) {
      pairing.rollbackApproval(deviceId)
      return false
    }
    // 同一 deviceId 只保留一个待配对连接；其它未鉴权连接断开
    for (const [ws, session] of [...sessions.entries()]) {
      if (session === target || session.getDeviceInfo().deviceId !== deviceId) continue
      try {
        ws.close(1008, 'duplicate pairing')
      } catch {
        /* ignore */
      }
      finishConnection(ws)
    }
    logger(`[device] 已批准设备配对: ${deviceId}`)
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
    next.on('connection', (ws) => {
      const session = createDeviceSession({
        pairing,
        pipeline,
        hostVersion: options.hostVersion,
        logger,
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
