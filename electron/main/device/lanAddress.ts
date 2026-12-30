// electron/main/device/lanAddress.ts —— 枚举本机局域网 IPv4 地址（设备桥连接地址展示）
//
// 设备桥监听 0.0.0.0 时只是「监听所有网卡」，并不是一个设备能直接连接的地址；
// 界面必须把电脑真实的局域网 IP 告诉用户。这里只返回非回环 IPv4，
// 优先真实网卡（Wi-Fi/以太网）并优先常见私网网段；WSL/VMware/Hyper-V 等
// 虚拟网卡地址只在找不到真实网卡时兜底，避免把设备引到虚拟网段。

import { networkInterfaces } from 'node:os'

export interface LanInterfaceLike {
  family?: string | number
  internal?: boolean
  address?: string
}

/** 常见局域网私网段（192.168/10/172.16-31）；返回 0 表示非私网，数字越小越优先展示 */
export function privateIPv4Rank(address: string): number {
  if (address.startsWith('192.168.')) return 0
  if (address.startsWith('10.')) return 1
  if (address.startsWith('172.')) {
    const second = Number(address.split('.')[1])
    if (second >= 16 && second <= 31) return 2
  }
  return 3
}

/** 常见虚拟/隧道网卡名（Windows 中文系统如「以太网」「WLAN」不命中） */
export function isVirtualInterfaceName(name: string): boolean {
  return /(vmware|vmnet|virtualbox|vbox|hyper-v|vethernet|wsl|docker|br-|veth|tailscale|zerotier|wireguard|openvpn|tap|tun|loopback|bluetooth|蓝牙)/i.test(
    name
  )
}

export function listLanAddresses(
  interfaces: Record<string, LanInterfaceLike[] | undefined> = networkInterfaces()
): string[] {
  const found: Array<{ address: string; rank: number; order: number; virtual: boolean }> = []
  let order = 0
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const info of entries ?? []) {
      if (!info || info.internal) continue
      const family = typeof info.family === 'string' ? info.family.toUpperCase() : info.family
      if (family !== 'IPV4' && family !== 4) continue
      const address = (info.address ?? '').trim()
      // 0.0.0.0 是监听通配地址；169.254.* 是链路本地地址，都不适合作为设备连接地址
      if (!address || address === '0.0.0.0' || address.startsWith('169.254.')) continue
      if (found.some((item) => item.address === address)) continue
      found.push({
        address,
        rank: privateIPv4Rank(address),
        order: order++,
        virtual: isVirtualInterfaceName(name)
      })
    }
  }
  const real = found.filter((item) => !item.virtual)
  return (real.length ? real : found)
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((item) => item.address)
}
