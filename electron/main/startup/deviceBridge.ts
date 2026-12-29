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

export type DeviceBridgeStartupOptions = Omit<DeviceBridgeControllerOptions, 'createService'>

export type DeviceBridgeStartup = DeviceBridgeController

export function createDeviceBridgeStartup(
  options: DeviceBridgeStartupOptions
): DeviceBridgeStartup {
  return createDeviceBridgeController({
    ...options,
    createService: createDeviceBridgeService
  })
}

export type { CharacterVoiceTurn, VoiceManager }
