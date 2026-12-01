// electron/main/services/pluginPermissionText.ts —— 把插件权限声明翻译成人话
//
// 为什么需要：manifest 里的 `{ fs: { read: [...] }, network: [...], services: [...] }`
// 用户看不懂。安装页必须在点「确认安装」前告诉他：能读什么/能写什么/能不能联网/要哪些宿主能力。
// 这里只做纯函数映射（宿主侧计算，渲染端只渲染），避免把权限解释逻辑散在 UI 里。
//
// 边界：PluginPermissions 是 B2 原型的 fs/network/services 三面；不是完整沙箱声明，
// 文案也不能承诺"隔离"（PLAN-5.0 §0.2：网络不承诺强隔离）。

import type { PluginPermissions } from '../kernel/manifest'

export interface PermissionItem {
  key: 'fs.read' | 'fs.write' | 'network' | 'http' | 'services'
  label: string
  detail: string
  risk: 'medium' | 'high'
}

export interface PermissionSummary {
  /** 空数组 = 未申请任何权限（默认拒绝） */
  items: PermissionItem[]
  riskLevel: 'none' | 'medium' | 'high'
  hasNetwork: boolean
  hasWrite: boolean
}

const SERVICE_LABELS: Record<string, string> = {
  db: '读写本插件数据库',
  openclaw: '调用模型（会话键由宿主隔离）',
  notifications: '发系统通知',
  config: '读写本插件配置',
  kv: '读写本插件键值存储',
  secrets: '读取/写入/清除本插件保存的密钥',
  voice: '使用语音合成',
  http: '经宿主代理访问声明的 https 域名',
  dialog: '选择本地文件（仅文件选择器）'
}

const HIGH_RISK_SERVICES = new Set(['secrets', 'db', 'openclaw'])

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

/** 比较用的归一化：fs 去尾斜杠/反斜杠，network 小写，services 原样 */
export function normalizePermissionValue(kind: 'fs' | 'network' | 'http' | 'services', value: string): string {
  const text = String(value ?? '').trim()
  if (kind === 'network' || kind === 'http') return text.toLowerCase()
  if (kind === 'fs') return text.replace(/\\/g, '/').replace(/\/+$/, '')
  return text
}

export function normalizePermissionList(kind: 'fs' | 'network' | 'http' | 'services', value: unknown): string[] {
  return list(value).map((item) => normalizePermissionValue(kind, item)).filter(Boolean)
}

/** 权限声明 → 人类可读条目 + 风险等级 */
export function describePermissions(permissions?: PluginPermissions): PermissionSummary {
  const items: PermissionItem[] = []
  const fsRead = list(permissions?.fs?.read)
  const fsWrite = list(permissions?.fs?.write)
  const network = list(permissions?.network)
  const http = list(permissions?.http)
  const services = list(permissions?.services)

  if (fsRead.length) {
    items.push({
      key: 'fs.read',
      label: '读取插件目录内文件',
      detail: fsRead.join('、'),
      risk: 'medium'
    })
  }
  if (fsWrite.length) {
    items.push({
      key: 'fs.write',
      label: '写入插件目录内文件',
      detail: fsWrite.join('、'),
      risk: 'high'
    })
  }
  if (network.length) {
    items.push({
      key: 'network',
      label: '声明联网域名',
      detail: `${network.join('、')}（运行时不拦截；域名清单仅声明/静态审核用，不承诺网络隔离）`,
      risk: 'high'
    })
  }
  if (http.length) {
    items.push({
      key: 'http',
      label: '经宿主代理访问网站',
      detail: `${http.join('、')}（仅 https，经宿主代理与域名 allowlist）`,
      risk: 'high'
    })
  }
  if (services.length) {
    const labels = services.map((name) => SERVICE_LABELS[name] ?? name)
    items.push({
      key: 'services',
      label: '宿主能力',
      detail: labels.join('、'),
      risk: services.some((name) => HIGH_RISK_SERVICES.has(name)) ? 'high' : 'medium'
    })
  }

  const riskLevel: PermissionSummary['riskLevel'] = items.some((item) => item.risk === 'high')
    ? 'high'
    : items.length
      ? 'medium'
      : 'none'
  return {
    items,
    riskLevel,
    hasNetwork: network.length > 0 || http.length > 0,
    hasWrite: fsWrite.length > 0
  }
}

/** 权限差异：按"维度内的具体值"比较（新增一个 host / 一个目录也算新增，必须重新确认） */
export function diffPermissions(previous: PluginPermissions | undefined, next: PluginPermissions | undefined): {
  added: PermissionItem[]
  removed: PermissionItem[]
  requiresReconfirm: boolean
} {
  const dimension = (
    key: PermissionItem['key'],
    label: string,
    risk: PermissionItem['risk'],
    kind: 'fs' | 'network' | 'http' | 'services',
    beforeRaw: string[],
    afterRaw: string[]
  ): { added?: PermissionItem; removed?: PermissionItem } => {
    const before = beforeRaw.map((value) => normalizePermissionValue(kind, value)).filter(Boolean)
    const after = afterRaw.map((value) => normalizePermissionValue(kind, value)).filter(Boolean)
    const added = after.filter((value) => !before.includes(value))
    const removed = before.filter((value) => !after.includes(value))
    return {
      added: added.length ? { key, label, detail: added.join('、'), risk } : undefined,
      removed: removed.length ? { key, label, detail: removed.join('、'), risk } : undefined
    }
  }
  const collect = (permissions?: PluginPermissions) => ({
    'fs.read': list(permissions?.fs?.read),
    'fs.write': list(permissions?.fs?.write),
    network: list(permissions?.network),
    http: list(permissions?.http),
    services: list(permissions?.services)
  })
  const before = collect(previous)
  const after = collect(next)
  const comparisons = [
    dimension('fs.read', '读取插件目录内文件', 'medium', 'fs', before['fs.read'], after['fs.read']),
    dimension('fs.write', '写入插件目录内文件', 'high', 'fs', before['fs.write'], after['fs.write']),
    dimension('network', '声明联网域名', 'high', 'network', before.network, after.network),
    dimension('http', '经宿主代理访问网站', 'high', 'http', before.http, after.http),
    dimension('services', '宿主能力', 'high', 'services', before.services, after.services)
  ]
  const added = comparisons.map((item) => item.added).filter((item): item is PermissionItem => Boolean(item))
  const removed = comparisons.map((item) => item.removed).filter((item): item is PermissionItem => Boolean(item))
  return { added, removed, requiresReconfirm: added.length > 0 }
}
