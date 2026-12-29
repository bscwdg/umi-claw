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
