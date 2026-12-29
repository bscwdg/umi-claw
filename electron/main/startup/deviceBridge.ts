// electron/main/startup/deviceBridge.ts —— 设备桥启动装配（注入真实 WS 服务）
//
// 生命周期逻辑在 device/bridgeController.ts（纯逻辑，验收可注入假服务）；
// 这里只把真实 WebSocket 服务工厂注入进去。index.ts 只直接使用 startup 这层。

import type { VoiceManager } from '../fish/voice'
import type { CharacterVoiceTurn } from '../character/wiring'
import {
  createDeviceBridgeController,
  type DeviceBridgeController,
  type DeviceBridgeControllerOptions
} from '../device/bridgeController'
import { createDeviceBridgeService } from '../services/deviceBridge'
import { readPairingStore, writePairingStore } from '../device/pairingStore'

export type DeviceBridgeStartupOptions = Omit<
  DeviceBridgeControllerOptions,
  'createService' | 'loadPairedRecords' | 'savePairedRecords'
> & {
  /** 配对记录文件 `<dataDir>/character/device-bridge.json`（只存 token 哈希） */
  pairingPath?: string
}

export type DeviceBridgeStartup = DeviceBridgeController

export function createDeviceBridgeStartup(
  options: DeviceBridgeStartupOptions
): DeviceBridgeStartup {
  const { pairingPath, ...controllerOptions } = options
  return createDeviceBridgeController({
    ...controllerOptions,
    createService: createDeviceBridgeService,
    ...(pairingPath
      ? {
          loadPairedRecords: () => readPairingStore(pairingPath),
          savePairedRecords: (records: Parameters<typeof writePairingStore>[1]) =>
            writePairingStore(pairingPath, records)
        }
      : {})
  })
}

export type { CharacterVoiceTurn, VoiceManager }
