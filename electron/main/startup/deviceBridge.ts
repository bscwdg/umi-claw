// electron/main/startup/deviceBridge.ts —— 设备桥启动装配（P1）
//
// 为什么不写进 index.ts：index 已接近 2000 行；这里只负责读开发开关、等角色
// voiceTurn 就绪后启动 WS 服务，以及退出时停服务。真正的业务在 device/* 与
// services/deviceBridge.ts。
// 安全边界：仅开发态（!app.isPackaged）、默认 127.0.0.1、必须有开发 token；
// 显式设置 UMI_DEVICE_BRIDGE_HOST 才开放局域网（P2 明文 ws 联调，风险已确认）。

import type { VoiceManager } from '../fish/voice'
import type { CharacterVoiceTurn } from '../character/wiring'
import { isLoopbackHost, resolveDeviceBridgeHost, resolveDeviceBridgePort } from '../device/bridgeConfig'
import { createDeviceBridgeService, type DeviceBridgeService } from '../services/deviceBridge'

export interface DeviceBridgeStartupOptions {
  voiceManager: Pick<VoiceManager, 'speak' | 'readAudio' | 'cancel'> | null
  env?: NodeJS.ProcessEnv
  isPackaged: boolean
  hostVersion?: string
  logger?: (message: string) => void
}

export interface DeviceBridgeStartup {
  attachVoiceTurn: (voiceTurn: CharacterVoiceTurn | null) => Promise<void>
  stop: () => Promise<void>
  readonly enabled: boolean
}

export function createDeviceBridgeStartup(
  options: DeviceBridgeStartupOptions
): DeviceBridgeStartup {
  const env = options.env ?? process.env
  const logger = options.logger ?? ((message: string) => console.log(message))
  const enabled = !options.isPackaged && env.UMI_DEVICE_BRIDGE === '1'
  const devToken = env.UMI_DEVICE_BRIDGE_DEV_TOKEN ?? ''
  const port = resolveDeviceBridgePort(env)
  // 默认只监听回环；P2 Wi-Fi 固件开发时显式设 0.0.0.0（明文 ws，风险已确认）
  const host = resolveDeviceBridgeHost(env)

  let service: DeviceBridgeService | null = null
  let starting: Promise<void> | null = null
  let stopped = false
  let warnedNoToken = false
  let warnedNoVoice = false

  const attachVoiceTurn = async (voiceTurn: CharacterVoiceTurn | null): Promise<void> => {
    if (!enabled || stopped) return
    if (!devToken) {
      if (!warnedNoToken) {
        warnedNoToken = true
        logger('[device] UMI_DEVICE_BRIDGE_DEV_TOKEN 未设置，设备桥不启动')
      }
      return
    }
    if (!options.voiceManager || !voiceTurn) {
      if (!warnedNoVoice) {
        warnedNoVoice = true
        logger('[device] 大肥鱼语音接口或语音管理器未就绪，设备桥暂不启动')
      }
      return
    }
    if (service) return
    if (starting) {
      await starting.catch(() => undefined)
      return
    }
    const bridge = createDeviceBridgeService({
      voiceTurn,
      voiceManager: options.voiceManager,
      port,
      host,
      devToken,
      hostVersion: options.hostVersion,
      logger
    })
    starting = bridge
      .start()
      .then(() => {
        if (stopped) {
          void bridge.stop()
          return
        }
        service = bridge
        if (!isLoopbackHost(host)) {
          const shown = host === '0.0.0.0' ? '0.0.0.0（请用电脑局域网 IP 连接）' : host
          logger(`[device] 局域网监听（明文 ws，P2 开发用）：${shown}:${port}`)
        }
      })
      .catch((error) => {
        logger(`[device] 设备桥启动失败: ${(error as Error)?.message ?? String(error)}`)
      })
      .finally(() => {
        starting = null
      })
    await starting
  }

  const stop = async (): Promise<void> => {
    stopped = true
    if (starting) await starting.catch(() => undefined)
    if (service) {
      const current = service
      service = null
      await current.stop()
    }
  }

  return { attachVoiceTurn, stop, enabled }
}
