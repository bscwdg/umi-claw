// electron/main/startup/deviceBridge.ts —— 设备桥启动装配（P1）
//
// 为什么不写进 index.ts：index 已接近 2000 行；这里只负责读开发开关、等角色
// voiceTurn 就绪后启动 WS 服务，以及退出时停服务。真正的业务在 device/* 与
// services/deviceBridge.ts。
// P1 安全边界：仅开发态（!app.isPackaged）、仅 127.0.0.1、必须有开发 token。

import type { VoiceManager } from '../fish/voice'
import type { CharacterVoiceTurn } from '../character/wiring'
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
  const parsedPort = Number(env.UMI_DEVICE_BRIDGE_PORT)
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 17321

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
      host: '127.0.0.1',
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
