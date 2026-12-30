// electron/main/device/bridgeConfig.ts —— 设备桥开发开关的纯解析（可零依赖验收）
//
// 安全口径：默认只监听本机回环；P2 Wi-Fi 联调需显式设置 UMI_DEVICE_BRIDGE_HOST，
// 仅 !app.isPackaged 生效（门控在 startup/deviceBridge.ts）。明文 ws 风险已确认。

export function resolveDeviceBridgeHost(env: Partial<NodeJS.ProcessEnv>): string {
  return (env.UMI_DEVICE_BRIDGE_HOST ?? '').trim() || '127.0.0.1'
}

export function resolveDeviceBridgePort(env: Partial<NodeJS.ProcessEnv>): number {
  const port = Number(env.UMI_DEVICE_BRIDGE_PORT)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 17321
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]'
}

export interface DeviceBridgeSettings {
  enabled: boolean
  bindLan: boolean
  port: number
}

export const DEFAULT_DEVICE_BRIDGE_SETTINGS: DeviceBridgeSettings = {
  enabled: false,
  bindLan: false,
  port: 17321
}

export function normalizeDeviceBridgeSettings(raw: unknown): DeviceBridgeSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const port = Number(src.port)
  return {
    enabled: src.enabled === true,
    bindLan: src.bindLan === true,
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_DEVICE_BRIDGE_SETTINGS.port
  }
}

export interface DeviceBridgeStatus {
  available: boolean
  running: boolean
  host: string
  port: number
  connections: number
  envOverride: boolean
  devTokenConfigured: boolean
  settingsEnabled: boolean
  bindLan: boolean
  reason?: 'dev-only' | 'disabled' | 'character-disabled' | 'voice-not-ready' | 'error'
}

export interface DeviceBridgeDeviceView {
  deviceId: string
  name?: string
  firmware?: string
  paired: boolean
  pending: boolean
  /** pending 且已批准、等待设备 auth 确认 */
  approved?: boolean
  online: boolean
  /** 当前连接已通过设备 token 鉴权（开发 token 联调也会为 true） */
  authenticated?: boolean
  pairedAt?: number
  firstSeenAt?: number
  /** 待配对协商的 6 位核对码（仅 pending 且在 TTL 内；已配对绝不返回） */
  pairCode?: string
  /** 用户是否已在宿主核对并确认码 */
  codeConfirmed?: boolean
  /** 码/协商过期绝对时间戳（ms） */
  codeExpiresAt?: number
}

export interface ApprovePairingOptions {
  /** 用户已核对设备屏与宿主卡片的 6 位码一致（WP-B 安全路径必传 true） */
  codeConfirmed?: boolean
}

export interface DeviceBridgeControl {
  status: () => DeviceBridgeStatus
  applySettings: (settings: DeviceBridgeSettings) => Promise<DeviceBridgeStatus>
  listDevices: () => DeviceBridgeDeviceView[]
  approvePairing: (deviceId: string, options?: ApprovePairingOptions) => boolean
  unpair: (deviceId: string) => boolean
  clearPairings: (force?: boolean) => boolean
}
