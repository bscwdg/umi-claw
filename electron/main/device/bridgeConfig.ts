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
  /** 电脑局域网 IPv4 地址（host=0.0.0.0 时供 UI 展示真实连接地址；不含回环/链路本地） */
  lanAddresses: string[]
  connections: number
  envOverride: boolean
  devTokenConfigured: boolean
  settingsEnabled: boolean
  bindLan: boolean
  reason?: 'dev-only' | 'disabled' | 'character-disabled' | 'voice-not-ready' | 'error'
}

export interface DeviceBridgeAddressView {
  /** 连接地址（host=0.0.0.0 时换成局域网 IP:端口；未运行时为空） */
  text: string
  hint: string
}

/** 状态 → 给人看的连接地址与提示（纯函数，UI 与验收共用同一口径） */
export function describeDeviceBridgeAddress(
  status: Pick<DeviceBridgeStatus, 'running' | 'host' | 'port' | 'lanAddresses'> | null
): DeviceBridgeAddressView {
  if (!status || !status.running) return { text: '', hint: '' }
  if (status.host === '0.0.0.0') {
    const lan = status.lanAddresses ?? []
    if (lan.length) {
      return {
        text: lan.map((ip) => `${ip}:${status.port}`).join('、'),
        hint: '设备（大肥鱼硬件）请连接上面与设备同一局域网的地址；换网络后点「刷新状态」重新检测。'
      }
    }
    return {
      text: '未检测到局域网 IP',
      hint: '请确认电脑已连接 Wi-Fi 或网线，再点「刷新状态」重新检测局域网 IP。'
    }
  }
  const text = `${status.host}:${status.port}`
  if (isLoopbackHost(status.host)) {
    return {
      text,
      hint: '当前只监听本机，设备连不上；勾选「允许局域网连接」并保存后会显示电脑的局域网 IP。'
    }
  }
  return { text, hint: '设备请连接这个地址。' }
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
