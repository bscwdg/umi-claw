// kernel/manifest.ts —— 插件清单解析与校验（PLAN-4.0 §4.1）
//
// 设计要点（v1.1）：
//   - 清单是**数据**，不是代码：`resources/plugins/<id>/plugin.json` 只声明 id / 能力 /
//     依赖 / 贡献点，代码入口由构建期生成的 `plugins.*.generated.ts` 提供。
//   - 校验失败要给出**可诊断的字段级错误**，而不是笼统的「清单非法」。
//   - `capabilities` 用能力版本（host.db.v1），不用宿主 semver：宿主加字段不该让插件失效。
//   - 未知字段一律保留（向前兼容），不做白名单拒绝。

import { isSafeCommandId, isSafeSettingsPath } from './contributions'
import { PUBLIC_SERVICE_NAMES } from './serviceAllowlist'

export type PluginId = string

export interface PluginNavGroup {
  id: string
  label: string
  order?: number
}

export interface PluginContributes {
  navGroup?: PluginNavGroup
  routes?: string[]
  settings?: string[]
  commands?: string[]
}

/** Umi 插件页面声明（全信任同页 UI，A 方案） */
export interface PluginUiDeclaration {
  apiVersion: 1
  entry: string
  styles?: string[]
}

export interface PluginPermissions {
  fs?: { read?: string[]; write?: string[] }
  network?: string[]
  /** http 服务域名 allowlist（PLUGIN-API §2.2）：只认显式声明，不回退 network */
  http?: string[]
  services?: string[]
}

export interface PluginManifest {
  id: PluginId
  name: string
  version: string
  /** 插件 API major（缺省 1；宿主 API 版本见 HOST_API_VERSION） */
  apiVersion: number
  /** 宿主版本范围（如 ">=4.3.0 <6.0.0"；缺省不限制） */
  engines?: { host?: string }
  /** 第三方权限申请（缺省 = 全部拒绝；B2 原型） */
  permissions?: PluginPermissions
  /** 需要宿主提供的能力版本，如 host.db.v1 */
  capabilities: string[]
  /** 需要注入的服务名，如 db / openclaw / host */
  inject: string[]
  /** 激活时机（Phase 0 只支持 onStartup） */
  activation: string[]
  /** 迁移目录（相对插件目录） */
  migrations?: string
  /**
   * 通道命名空间租约（Phase 2 / D1）。
   *
   * 插件可保留历史通道名（如 work:*），但必须在这里声明命名空间，宿主保证
   * **跨插件唯一**、且只在该插件激活期间存在。plugin 是宿主保留前缀，不可租用。
   */
  channels: string[]
  contributes?: PluginContributes
  /** 可选的同页插件页面（第三方 v1 默认不启用；仅 uiTrust=allowed 时加载） */
  ui?: PluginUiDeclaration
  /** 首次安装是否默认启用 */
  defaultEnabled: boolean
  /** 原始清单（保留未知字段，向前兼容） */
  raw: Record<string, unknown>
}

export type ManifestErrorCode = 'MANIFEST_INVALID' | 'DUPLICATE_ID'

export class PluginManifestError extends Error {
  readonly code: ManifestErrorCode
  readonly pluginId?: string
  readonly field?: string

  constructor(code: ManifestErrorCode, message: string, opts: { pluginId?: string; field?: string } = {}) {
    super(message)
    this.name = 'PluginManifestError'
    this.code = code
    this.pluginId = opts.pluginId
    this.field = opts.field
  }
}

/** id：小写字母开头，只允许小写字母/数字/连字符（用作 channel/目录/日志前缀） */
const ID_PATTERN = /^[a-z][a-z0-9-]*$/
/** 能力版本：点分小写标识 + `.vN` 结尾，如 host.db.v1 */
const CAPABILITY_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*\.v\d+$/
/** 宽松语义化版本：至少 major.minor.patch */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

// A3a 决定「删除」onDemand：懒激活入口未实现，允许声明会让插件静默不激活。
const KNOWN_ACTIVATIONS = new Set(['onStartup'])

/** 宿主当前插件 API major（apiVersion 只允许 <= 此值） */
export const HOST_API_VERSION = 1

/**
 * C3 兼容承诺：宿主只支持 N（当前）与 N-1（弃用）。
 * 返回 'current' | 'deprecated' | 'unsupported'，供注册期拒绝与运行时告警共用。
 */
export function apiVersionSupport(
  apiVersion: number,
  hostApiVersion: number = HOST_API_VERSION
): 'current' | 'deprecated' | 'unsupported' {
  if (!Number.isInteger(apiVersion) || apiVersion < 0 || !Number.isInteger(hostApiVersion)) return 'unsupported'
  if (apiVersion > hostApiVersion) return 'unsupported'
  if (apiVersion === hostApiVersion) return 'current'
  if (apiVersion === hostApiVersion - 1) return 'deprecated'
  return 'unsupported'
}

interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemVer(value: string): SemVer | null {
  // 支持 semver 预发布/构建元数据：宿主 4.4.0-dev 必须能被 engines 范围正确比较
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : []
  }
}

function cmpSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  const ap = a.prerelease
  const bp = b.prerelease
  if (!ap.length && !bp.length) return 0
  if (!ap.length) return 1
  if (!bp.length) return -1
  for (let i = 0; i < Math.max(ap.length, bp.length); i += 1) {
    const x = ap[i]
    const y = bp[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d
      continue
    }
    if (nx) return -1
    if (ny) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** 支持 "*"、">=x.y.z"、"<x.y.z"、">=x <y"、">x"、"<=x"、"=x"、"^x.y.z" */
export function isValidHostRange(range: string): boolean {
  const trimmed = range.trim()
  if (trimmed === '*') return true
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (!parts.length) return false
  for (const part of parts) {
    const caret = /^\^(\d+\.\d+\.\d+)$/.exec(part)
    if (caret) {
      if (!parseSemVer(caret[1])) return false
      continue
    }
    const m = /^(>=|<=|>|<|=)?v?(\d+\.\d+\.\d+)$/.exec(part)
    if (!m || !parseSemVer(m[2])) return false
  }
  return true
}

/** 宿主版本是否满足范围；无法解析的范围视为不满足（fail-closed） */
export function satisfiesHostRange(hostVersion: string, range: string): boolean {
  const host = parseSemVer(hostVersion)
  if (!host) return false
  const trimmed = range.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (!parts.length) return false
  for (const part of parts) {
    const caret = /^\^(\d+\.\d+\.\d+)$/.exec(part)
    if (caret) {
      const base = parseSemVer(caret[1])!
      // caret 的 major=0 特例：^0.3.0 = >=0.3.0 <0.4.0；^0.0.3 = >=0.0.3 <0.0.4
      if (base.major === 0 && base.minor === 0) {
        if (host.major !== 0 || host.minor !== 0 || host.patch !== base.patch) return false
        continue
      }
      if (base.major === 0) {
        if (host.major !== 0 || host.minor !== base.minor || host.patch < base.patch) return false
        continue
      }
      if (host.major !== base.major || cmpSemVer(host, base) < 0) return false
      continue
    }
    const m = /^(>=|<=|>|<|=)?v?(\d+\.\d+\.\d+)$/.exec(part)
    if (!m) return false
    const target = parseSemVer(m[2])!
    const op = m[1] ?? '='
    const c = cmpSemVer(host, target)
    if (op === '>=' && c < 0) return false
    if (op === '>' && c <= 0) return false
    if (op === '<=' && c > 0) return false
    if (op === '<' && c >= 0) return false
    if (op === '=' && c !== 0) return false
  }
  return true
}


function fail(message: string, field: string, pluginId?: string): never {
  throw new PluginManifestError('MANIFEST_INVALID', message, { field, pluginId })
}

/** ui entry/styles 只允许包内 ui/ 下的相对路径；禁 ..、绝对路径、反斜杠、URL */
function isSafeUiPath(path: string, extension: '.js' | '.mjs' | '.css'): boolean {
  if (!path.startsWith('ui/')) return false
  if (path.includes('\\') || path.includes('..') || /^[A-Za-z]:/.test(path)) return false
  if (!path.endsWith(extension)) return false
  return /^ui\/[A-Za-z0-9._/-]+$/.test(path)
}

export function parseUiDeclaration(raw: unknown, pluginId: string): PluginUiDeclaration | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('ui 必须是对象', 'ui', pluginId)
  }
  const obj = raw as Record<string, unknown>
  const allowed = new Set(['apiVersion', 'entry', 'styles'])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`ui 未知键：${key}`, `ui.${key}`, pluginId)
  }
  if (obj.apiVersion !== 1) fail('ui.apiVersion 只支持 1', 'ui.apiVersion', pluginId)
  if (typeof obj.entry !== 'string' || !isSafeUiPath(obj.entry, '.js') && !isSafeUiPath(obj.entry, '.mjs')) {
    fail('ui.entry 必须是 ui/ 下的 .js/.mjs 相对路径', 'ui.entry', pluginId)
  }
  let styles: string[] | undefined
  if (obj.styles !== undefined) {
    if (!Array.isArray(obj.styles) || obj.styles.length > 8) {
      fail('ui.styles 必须是最多 8 项的数组', 'ui.styles', pluginId)
    }
    styles = obj.styles.map((style) => {
      if (typeof style !== 'string' || !isSafeUiPath(style, '.css')) {
        fail('ui.styles 只允许 ui/ 下的 .css 相对路径', 'ui.styles', pluginId)
      }
      return style
    })
  }
  return { apiVersion: 1, entry: obj.entry, ...(styles ? { styles } : {}) }
}

function asStringArray(value: unknown, field: string, pluginId?: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    fail(`${field} 必须是字符串数组`, field, pluginId)
  }
  return value as string[]
}

/** 权限路径必须是插件数据目录/包目录内的相对路径，禁止绝对路径、盘符相对路径与 .. 穿越 */
function isSafePermissionPath(value: string): boolean {
  if (!value || value.length > 200) return false
  // Windows 盘符（C:、C:foo、C:..）都能逃出数据目录；空白/控制字符可注入 NODE_OPTIONS
  if (/^[a-zA-Z]:/.test(value)) return false
  if (/[\s\u0000-\u001f<>:"|?*]/.test(value)) return false
  if (value.startsWith('/') || value.startsWith('\\') || value.startsWith('~')) return false
  return !value.split(/[\\/]+/).includes('..')
}

/** 第三方可申请的宿主服务 allowlist（consent/abort/hostOps/legacyDb 属内部能力，永不对第三方开放） */
export { PUBLIC_SERVICE_NAMES }

function parsePermissions(raw: unknown, pluginId: string): PluginPermissions | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('permissions 必须是对象', 'permissions', pluginId)
  }
  const obj = raw as Record<string, unknown>
  const allowedTop = new Set(['fs', 'network', 'services', 'http'])
  for (const key of Object.keys(obj)) {
    if (!allowedTop.has(key)) fail(`permissions 未知键：${key}`, `permissions.${key}`, pluginId)
  }

  const out: PluginPermissions = {}
  if (obj.fs !== undefined) {
    if (!obj.fs || typeof obj.fs !== 'object' || Array.isArray(obj.fs)) {
      fail('permissions.fs 必须是对象', 'permissions.fs', pluginId)
    }
    const fsObj = obj.fs as Record<string, unknown>
    const allowedFs = new Set(['read', 'write'])
    for (const key of Object.keys(fsObj)) {
      if (!allowedFs.has(key)) fail(`permissions.fs 未知键：${key}`, `permissions.fs.${key}`, pluginId)
    }
    const read = asStringArray(fsObj.read, 'permissions.fs.read', pluginId)
    const write = asStringArray(fsObj.write, 'permissions.fs.write', pluginId)
    for (const p of [...read, ...write]) {
      if (!isSafePermissionPath(p)) {
        fail(`permissions.fs 路径必须是插件目录内相对路径：${JSON.stringify(p)}`, 'permissions.fs', pluginId)
      }
    }
    if (read.length || write.length) out.fs = { ...(read.length ? { read } : {}), ...(write.length ? { write } : {}) }
  }

  if (obj.network !== undefined) {
    const network = asStringArray(obj.network, 'permissions.network', pluginId)
    for (const host of network) {
      if (!/^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host)) {
        fail(`permissions.network 非法域名：${JSON.stringify(host)}`, 'permissions.network', pluginId)
      }
    }
    if (network.length) out.network = network.map((h) => h.toLowerCase())
  }

  if (obj.http !== undefined) {
    const hosts = asStringArray(obj.http, 'permissions.http', pluginId)
    for (const host of hosts) {
      if (!/^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host)) {
        fail(`permissions.http 非法域名：${JSON.stringify(host)}`, 'permissions.http', pluginId)
      }
      // SSRF 面收窄：第三方 http 代理不默认允许本机/内网/IP 字面量；
      // 通配必须至少两段（拒绝 *.com / *.local 这类过宽声明）。
      const bare = host.replace(/:\d{1,5}$/, '').replace(/^\*\./, '')
      if (
        /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) ||
        /^\[?[0-9a-f:]+\]?$/i.test(bare) && bare.includes(':') ||
        /^\d+$/.test(bare) ||
        bare === 'localhost' ||
        bare.endsWith('.local') ||
        bare.endsWith('.internal')
      ) {
        fail(`permissions.http 不允许本机/内网/IP 字面量：${JSON.stringify(host)}`, 'permissions.http', pluginId)
      }
      if (host.startsWith('*.') && !bare.includes('.')) {
        fail(`permissions.http 通配至少两段：${JSON.stringify(host)}`, 'permissions.http', pluginId)
      }
    }
    if (hosts.length) out.http = hosts.map((h) => h.toLowerCase())
  }

  if (obj.services !== undefined) {
    const services = asStringArray(obj.services, 'permissions.services', pluginId)
    for (const name of services) {
      if (!(PUBLIC_SERVICE_NAMES as readonly string[]).includes(name)) {
        fail(`permissions.services 不在公开服务 allowlist：${JSON.stringify(name)}`, 'permissions.services', pluginId)
      }
    }
    if (services.length) out.services = services
  }

  return Object.keys(out).length ? out : undefined
}

/**
 * 供安装器/预览复用的权限校验：与 parseManifest 内部同一套规则（fs 安全路径、network 域名、
 * services allowlist、未知键 fail-closed）。返回 {ok:false} 而不是抛，便于 UI 展示"清单非法"。
 */
export function parsePluginPermissions(
  raw: unknown,
  pluginId = '<package>'
): { ok: true; value: PluginPermissions | undefined } | { ok: false; message: string } {
  try {
    return { ok: true, value: parsePermissions(raw, pluginId) }
  } catch (error) {
    return { ok: false, message: (error as Error)?.message ?? String(error) }
  }
}

/**
 * 解析并校验清单。任何字段不合法都抛 `PluginManifestError`（带 field），
 * 便于「插件管理页」原样展示给用户。
 */
export function parseManifest(raw: unknown, source = '<inline>'): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`清单不是对象（来源 ${source}）`, 'root')
  }
  const obj = raw as Record<string, unknown>
  const id = obj.id
  if (typeof id !== 'string' || !id) fail('缺少 id', 'id')
  if (!ID_PATTERN.test(id)) fail(`id 必须匹配 ${ID_PATTERN}（实际 ${JSON.stringify(id)}）`, 'id', id)

  const name = obj.name
  if (typeof name !== 'string' || !name.trim()) fail('缺少 name', 'name', id)

  const version = obj.version
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    fail(`version 必须是 x.y.z 形式（实际 ${JSON.stringify(version)}）`, 'version', id)
  }

  const apiVersion = obj.apiVersion === undefined ? HOST_API_VERSION : obj.apiVersion
  if (!Number.isInteger(apiVersion) || (apiVersion as number) < 0 || (apiVersion as number) > HOST_API_VERSION) {
    fail(`apiVersion 必须是 0..${HOST_API_VERSION} 的整数（仅支持 N/N-1）`, 'apiVersion', id)
  }

  let engines: { host?: string } | undefined
  if (obj.engines !== undefined) {    if (!obj.engines || typeof obj.engines !== 'object' || Array.isArray(obj.engines)) {
      fail('engines 必须是对象', 'engines', id)
    }
    const host = (obj.engines as Record<string, unknown>).host
    if (host !== undefined) {
      if (typeof host !== 'string' || !isValidHostRange(host)) {
        fail(`engines.host 非法版本范围：${JSON.stringify(host)}`, 'engines.host', id)
      }
      engines = { host }
    }
  }

  const capabilities = asStringArray(obj.capabilities, 'capabilities', id)
  for (const cap of capabilities) {
    if (!CAPABILITY_PATTERN.test(cap)) {
      fail(`能力版本格式非法：${JSON.stringify(cap)}（应形如 host.db.v1）`, 'capabilities', id)
    }
  }

  const inject = asStringArray(obj.inject, 'inject', id)

  const channels = asStringArray(obj.channels, 'channels', id)
  for (const ns of channels) {
    if (!ID_PATTERN.test(ns)) {
      fail(`通道命名空间必须匹配 ${ID_PATTERN}（实际 ${JSON.stringify(ns)}）`, 'channels', id)
    }
    if (ns === 'plugin') fail('plugin 是宿主保留的通道前缀，不能作为插件命名空间', 'channels', id)
  }

  const activation = obj.activation === undefined ? ['onStartup'] : asStringArray(obj.activation, 'activation', id)
  if (activation.length === 0) {
    fail('activation 不能为空（空数组会让插件被启用却永不激活）', 'activation', id)
  }
  for (const when of activation) {
    if (when === 'onDemand') {
      fail('onDemand 已删除（A3a）：懒激活入口未实现，请改用 onStartup', 'activation', id)
    }
    if (!KNOWN_ACTIVATIONS.has(when)) fail(`未知 activation：${when}`, 'activation', id)
  }

  const migrations = obj.migrations
  if (migrations !== undefined && typeof migrations !== 'string') fail('migrations 必须是字符串', 'migrations', id)

  const defaultEnabled = obj.defaultEnabled === undefined ? false : obj.defaultEnabled
  if (typeof defaultEnabled !== 'boolean') fail('defaultEnabled 必须是布尔', 'defaultEnabled', id)

  let contributes: PluginContributes | undefined
  if (obj.contributes !== undefined) {
    if (!obj.contributes || typeof obj.contributes !== 'object') {
      fail('contributes 必须是对象', 'contributes', id)
    }
    const c = obj.contributes as Record<string, unknown>
    contributes = {};

    if (c.navGroup !== undefined) {
      const nav = c.navGroup as Record<string, unknown> | null
      if (!nav || typeof nav !== 'object') fail('contributes.navGroup 必须是对象', 'contributes.navGroup', id)
      if (typeof nav.id !== 'string' || !ID_PATTERN.test(nav.id)) {
        fail('contributes.navGroup.id 必须是合法 id', 'contributes.navGroup.id', id)
      }
      if (typeof nav.label !== 'string' || !nav.label.trim()) {
        fail('contributes.navGroup.label 不能为空', 'contributes.navGroup.label', id)
      }
      if (nav.order !== undefined && typeof nav.order !== 'number') {
        fail('contributes.navGroup.order 必须是数字', 'contributes.navGroup.order', id)
      }
      contributes.navGroup = { id: nav.id, label: nav.label, order: nav.order as number | undefined }
    }

    for (const key of ['routes', 'settings', 'commands'] as const) {
      if (c[key] === undefined) continue
      const list = asStringArray(c[key], `contributes.${key}`, id)
      if (key === 'routes') {
        for (const route of list) {
          if (!route.startsWith('/')) fail(`路由必须以 / 开头：${route}`, 'contributes.routes', id)
        }
      }
      if (key === 'settings') {
        for (const path of list) {
          if (!isSafeSettingsPath(path, id)) {
            fail(`设置页必须是本插件路由（/${id}/ 前缀）：${path}`, 'contributes.settings', id)
          }
        }
      }
      if (key === 'commands') {
        for (const command of list) {
          if (!isSafeCommandId(command)) {
            fail(`命令 id 非法：${command}`, 'contributes.commands', id)
          }
        }
      }
      contributes[key] = list
    }
  }

  const permissions = parsePermissions(obj.permissions, id)
  const ui = parseUiDeclaration(obj.ui, id)

  return {
    id,
    name,
    version,
    apiVersion: apiVersion as number,
    engines,
    permissions,
    capabilities,
    inject,
    channels,
    activation,
    migrations,
    contributes,
    ui,
    defaultEnabled,
    raw: obj
  }
}

/** 宿主当前提供的能力版本（Phase 0：只有基础设施能力） */
export const HOST_CAPABILITIES = [
  'host.ipc.v1',
  'host.jobs.v1',
  'host.config.v1',
  'host.db.v1',
  'host.openclaw.v1',
  'host.notifications.v1',
  'host.kv.v1',
  'host.secrets.v1',
  'host.http.v1',
  'host.dialog.v1',
  'host.ui.slot.v1'
] as const

/** 返回清单要求但宿主未提供的能力（空数组 = 满足） */
export function missingCapabilities(
  manifest: Pick<PluginManifest, 'capabilities'>,
  hostCapabilities: readonly string[] = HOST_CAPABILITIES
): string[] {
  return manifest.capabilities.filter((cap) => !hostCapabilities.includes(cap))
}
