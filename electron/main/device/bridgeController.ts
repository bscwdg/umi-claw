// electron/main/device/bridgeController.ts —— 设备桥生命周期控制（纯逻辑，可注入服务工厂）
//
// 负责环境变量/角色设置优先级、角色启用门控、启动/停止队列与状态快照。
// services/deviceBridge.ts 的真实 WS 实现在 startup/deviceBridge.ts 注入，
// 这样验收可零 npm 依赖地测试控制器行为（不用拉入 ws）。

import type { VoiceManager } from '../fish/voice'
import type { CharacterVoiceTurn } from '../character/wiring'
import type { DeviceBridgeService, DeviceBridgeServiceOptions } from '../services/deviceBridge'
import type { DevicePairingRecord } from './pairing'
import { listLanAddresses } from './lanAddress'
import {
  DEFAULT_DEVICE_BRIDGE_SETTINGS,
  isLoopbackHost,
  normalizeDeviceBridgeSettings,
  resolveDeviceBridgeHost,
  resolveDeviceBridgePort,
  type DeviceBridgeControl,
  type DeviceBridgeDeviceView,
  type DeviceBridgeSettings,
  type DeviceBridgeStatus
} from './bridgeConfig'

export interface DeviceBridgeControllerOptions {
  voiceManager: Pick<VoiceManager, 'speak' | 'readAudio' | 'cancel'> | null
  env?: NodeJS.ProcessEnv
  isPackaged: boolean
  /** 角色未启用时设备桥不启动（大肥鱼配套硬件跟随角色启停） */
  isCharacterEnabled?: () => boolean
  hostVersion?: string
  logger?: (message: string) => void
  createService: (options: DeviceBridgeServiceOptions) => DeviceBridgeService
  /** 配对记录只存哈希；缺省为纯内存（测试/临时） */
  loadPairedRecords?: () => DevicePairingRecord[]
  savePairedRecords?: (records: DevicePairingRecord[]) => void
  /** 局域网 IPv4 枚举（UI 展示连接地址；验收可注入固定值） */
  listLanAddresses?: () => string[]
}

export interface DeviceBridgeController extends DeviceBridgeControl {
  attachVoiceTurn: (voiceTurn: CharacterVoiceTurn | null) => Promise<void>
  stop: () => Promise<void>
  readonly enabled: boolean
}

export function createDeviceBridgeController(
  options: DeviceBridgeControllerOptions
): DeviceBridgeController {
  const env = options.env ?? process.env
  const logger = options.logger ?? ((message: string) => console.log(message))
  const envOverrideEnabled = !options.isPackaged && env.UMI_DEVICE_BRIDGE === '1'
  const envHostRaw = (env.UMI_DEVICE_BRIDGE_HOST ?? '').trim()
  const envHostOverride = envHostRaw !== ''
  const envPortRaw = (env.UMI_DEVICE_BRIDGE_PORT ?? '').trim()
  const envPortOverride = envPortRaw !== ''
  const devToken = env.UMI_DEVICE_BRIDGE_DEV_TOKEN ?? ''
  const envPort = resolveDeviceBridgePort(env)
  const lanAddresses = options.listLanAddresses ?? listLanAddresses
  let settings: DeviceBridgeSettings = {
    ...DEFAULT_DEVICE_BRIDGE_SETTINGS,
    port: envPort
  }
  let voiceTurn: CharacterVoiceTurn | null = null
  let service: DeviceBridgeService | null = null
  let stopped = false
  let lastError: string | null = null
  let warnedNoVoice = false
  let queue: Promise<void> = Promise.resolve()

  const characterEnabled = (): boolean => (options.isCharacterEnabled ? options.isCharacterEnabled() : true)

  // 打包态一律不开放设备桥；P3 的打包/配对/TLS 另立契约后再放开
  const effectiveEnabled = (): boolean =>
    !options.isPackaged && (envOverrideEnabled || settings.enabled)

  const desiredHost = (): string => {
    if (envHostOverride) return resolveDeviceBridgeHost(env)
    return settings.bindLan ? '0.0.0.0' : '127.0.0.1'
  }

  const desiredPort = (): number => (envPortOverride ? envPort : settings.port)

  const computeReason = (): DeviceBridgeStatus['reason'] | undefined => {
    if (options.isPackaged) return 'dev-only'
    if (!effectiveEnabled()) return 'disabled'
    if (!characterEnabled()) return 'character-disabled'
    if (!options.voiceManager || !voiceTurn) return 'voice-not-ready'
    return undefined
  }

  const stopService = async (): Promise<void> => {
    if (!service) return
    const current = service
    service = null
    await current.stop()
  }

  const syncService = async (): Promise<void> => {
    if (stopped) return
    const reason = computeReason()
    if (reason !== undefined) {
      await stopService()
      if (reason === 'voice-not-ready' && !warnedNoVoice) {
        warnedNoVoice = true
        logger('[device] 大肥鱼语音接口或语音管理器未就绪，设备桥暂不启动')
      }
      return
    }
    const host = desiredHost()
    const port = desiredPort()
    if (service) {
      const current = service.status()
      if (current.running && current.host === host && current.port === port) return
      await stopService()
    }
    const bridge = options.createService({
      voiceTurn: voiceTurn!,
      voiceManager: options.voiceManager!,
      port,
      host,
      devToken,
      ...(options.loadPairedRecords ? { loadPairedRecords: options.loadPairedRecords } : {}),
      ...(options.savePairedRecords ? { savePairedRecords: options.savePairedRecords } : {}),
      hostVersion: options.hostVersion,
      logger
    })
    try {
      await bridge.start()
      if (stopped) {
        await bridge.stop()
        return
      }
      service = bridge
      lastError = null
      if (!isLoopbackHost(host)) {
        const lan = lanAddresses()
        const shown =
          host === '0.0.0.0' ? (lan.length ? lan.map((ip) => `${ip}:${port}`).join(' / ') : '未检测到局域网 IP') : host
        logger(`[device] 局域网监听（明文 ws，P2 开发用）：${host}:${port}，设备连接地址 ${shown}`)
      }
    } catch (error) {
      lastError = (error as Error)?.message ?? String(error)
      logger(`[device] 设备桥启动失败: ${lastError}`)
    }
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = queue.then(task, task)
    queue = next.catch(() => undefined)
    return next
  }

  const status = (): DeviceBridgeStatus => {
    const reason = computeReason() ?? (lastError ? 'error' : undefined)
    const runningStatus = service?.status()
    return {
      available: !options.isPackaged && Boolean(options.voiceManager && voiceTurn),
      running: Boolean(runningStatus?.running),
      host: runningStatus?.host ?? desiredHost(),
      port: runningStatus?.port ?? desiredPort(),
      lanAddresses: lanAddresses(),
      connections: runningStatus?.connections ?? 0,
      envOverride: envOverrideEnabled || envHostOverride || envPortOverride,
      devTokenConfigured: Boolean(devToken),
      settingsEnabled: settings.enabled,
      bindLan: settings.bindLan,
      ...(reason ? { reason } : {})
    }
  }

  const applySettings = async (next: DeviceBridgeSettings): Promise<DeviceBridgeStatus> => {
    settings = normalizeDeviceBridgeSettings(next)
    await enqueue(syncService)
    return status()
  }

  const attachVoiceTurn = async (nextVoiceTurn: CharacterVoiceTurn | null): Promise<void> => {
    voiceTurn = nextVoiceTurn
    await enqueue(syncService)
  }

  const stop = async (): Promise<void> => {
    stopped = true
    await enqueue(async () => {
      await stopService()
    })
  }

  const listDevices = (): DeviceBridgeDeviceView[] => service?.listDevices() ?? []
  const approvePairing = (
    deviceId: string,
    options?: { codeConfirmed?: boolean }
  ): boolean => service?.approvePairing(deviceId, options) ?? false
  const unpair = (deviceId: string): boolean => service?.unpair(deviceId) ?? false
  const clearPairings = (force = false): boolean =>
    service ? service.clearPairings(force) : true

  return {
    attachVoiceTurn,
    applySettings,
    status,
    stop,
    listDevices,
    approvePairing,
    unpair,
    clearPairings,
    get enabled() {
      return effectiveEnabled()
    }
  }
}
