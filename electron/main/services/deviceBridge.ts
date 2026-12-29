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
import { createDeviceSession } from '../device/session'
import { createDeviceVoicePipeline } from '../device/voicePipeline'

export interface DeviceBridgeServiceOptions {
  voiceTurn: CharacterVoiceTurn
  voiceManager: Pick<VoiceManager, 'speak' | 'readAudio' | 'cancel'> | null
  port: number
  /** 缺省只绑定本机回环；P2 开放局域网时由用户显式配置 */
  host?: string
  devToken: string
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
  const pairing = new DevicePairingRegistry({ devToken: options.devToken })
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

  const start = async (): Promise<{ host: string; port: number }> => {
    if (running) return { host, port: actualPort }
    if (!options.devToken) {
      throw new Error('设备桥缺少开发 token')
    }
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
          sendJson: (message: HostToDeviceMessage): void => {
            if (ws.readyState !== WebSocket.OPEN) return
            ws.send(encodeMessage(message), { binary: false })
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

    logger(`[device] 设备桥已启动：ws://${host}:${actualPort}（开发 token 鉴权）`)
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

  return { start, stop, status }
}
