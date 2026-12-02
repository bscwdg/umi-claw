// kernel/registry.ts —— 插件注册表：清单校验 + 能力检查 + 启停状态
//
// 纯数据 + 纯函数，不碰 electron / fs：宿主（index.ts）负责把「清单 JSON + 入口加载器」
// 喂进来，测试也可以直接喂假数据。

import {
  HOST_API_VERSION,
  apiVersionSupport,
  HOST_CAPABILITIES,
  missingCapabilities,
  parseManifest,
  PluginManifestError,
  satisfiesHostRange,
  type PluginManifest
} from './manifest'
import { validateCapabilityConsistency } from './capabilityConsistency'
import type { PluginModule } from './plugin'

export type PluginState = 'discovered' | 'validated' | 'activated' | 'deactivated' | 'disabled' | 'failed'

export interface PluginRuntimeError {
  code: string
  /** 出错的阶段：manifest / capability / load / activate / activate-timeout / late-register */
  stage?: string
  message: string
  /** 清单字段名（清单类错误） */
  field?: string
}

export interface PluginRecord {
  readonly manifest: PluginManifest
  /** 插件目录（含 plugin.json / migrations） */
  readonly dir: string
  /** 清单来源，用于报错定位（文件路径或 `<inline>`） */
  readonly source: string
  readonly loadMain: () => Promise<PluginModule>
  state: PluginState
  enabled: boolean
  error?: PluginRuntimeError
  /** 已注册的 IPC 方法（相对名，不含 plugin:<id>: 前缀） */
  ipcMethods: Set<string>
  /** 租约命名空间下注册的通道（Phase 2） */
  channels: Set<string>
  jobCount: number
}

export interface PluginSource {
  dir: string
  source: string
  manifest: unknown
  /** 构建期入口表里的 key；给了就要求与清单 id 一致（防止「以 A 的 id 加载 B 的代码」） */
  entryId?: string
  loadMain: () => Promise<PluginModule>
}

/** 默认可用服务（Phase 0/1 只有 host；宿主会用 availableServices() 传真实名单） */
export const HOST_SERVICES = ['host'] as const

export interface PluginRegistryOptions {
  /** 宿主提供的能力版本；默认取 HOST_CAPABILITIES */
  hostCapabilities?: readonly string[]
  /** 宿主可注入的服务名（由 ServiceFactories 推导）；缺省只有 host */
  hostServices?: readonly string[]
  /** 持久化的启停状态（缺省用清单的 defaultEnabled） */
  persistedEnabled?: Record<string, boolean>
  /** 宿主版本（用于 engines.host 校验；缺省跳过兼容检查，测试/零插件场景） */
  hostVersion?: string
  /** 宿主支持的插件 API major；缺省 HOST_API_VERSION */
  hostApiVersion?: number
}

export class PluginRegistry {
  private readonly records = new Map<string, PluginRecord>()
  /** 通道命名空间 → 插件 id（租约唯一性） */
  private readonly channelOwners = new Map<string, string>()
  private readonly hostCapabilities: readonly string[]
  private readonly hostServices: readonly string[]
  private readonly persistedEnabled: Record<string, boolean>
  private readonly hostVersion: string | null
  private readonly hostApiVersion: number

  constructor(opts: PluginRegistryOptions = {}) {
    this.hostCapabilities = opts.hostCapabilities ?? HOST_CAPABILITIES
    this.hostServices = opts.hostServices ?? HOST_SERVICES
    this.persistedEnabled = { ...(opts.persistedEnabled ?? {}) }
    this.hostVersion = opts.hostVersion ?? null
    this.hostApiVersion = opts.hostApiVersion ?? HOST_API_VERSION
  }

  /**
   * 注册插件。清单非法 / 能力缺失 → 抛 `PluginManifestError`；
   * 同一 id 重复注册 → `DUPLICATE_ID`。
   */
  register(source: PluginSource): PluginRecord {
    const manifest = parseManifest(source.manifest, source.source)
    if (source.entryId && source.entryId !== manifest.id) {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `清单 id 与构建期入口不一致：入口 ${JSON.stringify(source.entryId)}、清单 ${JSON.stringify(manifest.id)}（禁止以 A 的 id 加载 B 的代码）`,
        { pluginId: manifest.id, field: 'id' }
      )
    }
    if (this.records.has(manifest.id)) {
      throw new PluginManifestError('DUPLICATE_ID', `插件 id 重复：${manifest.id}`, {
        pluginId: manifest.id,
        field: 'id'
      })
    }
    if (apiVersionSupport(manifest.apiVersion, this.hostApiVersion) === 'unsupported') {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${manifest.id} 的 apiVersion=${manifest.apiVersion} 不在宿主支持范围（宿主只支持 ${this.hostApiVersion} / ${this.hostApiVersion - 1}）`,
        { pluginId: manifest.id, field: 'apiVersion' }
      )
    }
    if (this.hostVersion && manifest.engines?.host && !satisfiesHostRange(this.hostVersion, manifest.engines.host)) {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${manifest.id} 要求宿主版本 ${manifest.engines.host}，当前宿主 ${this.hostVersion}`,
        { pluginId: manifest.id, field: 'engines.host' }
      )
    }
    const missing = missingCapabilities(manifest, this.hostCapabilities)
    if (missing.length) {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${manifest.id} 需要宿主未提供的能力：${missing.join(', ')}（宿主支持：${this.hostCapabilities.join(', ')}）`,
        { pluginId: manifest.id, field: 'capabilities' }
      )
    }
    const consistencyIssues = validateCapabilityConsistency(manifest)
    if (consistencyIssues.length) {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${manifest.id} 的 capabilities/inject 不一致：${consistencyIssues.map((i) => i.detail).join('；')}`,
        { pluginId: manifest.id, field: 'inject' }
      )
    }
    const unknownServices = manifest.inject.filter((s) => !this.hostServices.includes(s))
    if (unknownServices.length) {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${manifest.id} 声明了宿主不存在的服务：${unknownServices.join(', ')}（可用：${this.hostServices.join(', ')}）`,
        { pluginId: manifest.id, field: 'inject' }
      )
    }
    // 通道命名空间租约必须跨插件唯一（D1）：两个插件都声明 work 是配置错误，
    // 放过去的结果是「谁后激活谁顶掉对方的通道」，静默且难查。
    for (const ns of manifest.channels) {
      const owner = this.channelOwners.get(ns)
      if (owner && owner !== manifest.id) {
        throw new PluginManifestError(
          'MANIFEST_INVALID',
          `通道命名空间 ${ns} 已被插件 ${owner} 租用`,
          {
            pluginId: manifest.id,
            field: 'channels'
          }
        )
      }
    }
    for (const ns of manifest.channels) this.channelOwners.set(ns, manifest.id)

    const persisted = this.persistedEnabled[manifest.id]
    const record: PluginRecord = {
      manifest,
      dir: source.dir,
      source: source.source,
      loadMain: source.loadMain,
      state: 'validated',
      enabled: typeof persisted === 'boolean' ? persisted : manifest.defaultEnabled,
      ipcMethods: new Set(),
      channels: new Set(),
      jobCount: 0
    }
    this.records.set(manifest.id, record)
    return record
  }

  /**
   * 登记一个「注册阶段就失败」的插件（清单缺失/坏 JSON/id 冲突/能力缺失）。
   *
   * 为什么要登记：只 console 的话，插件管理页与 `plugin:list` 里这个插件**根本不存在**，
   * 用户看到的是「装了但没生效且没有任何解释」。
   */
  addFailed(
    entryId: string,
    error: { code: string; stage?: string; message: string; field?: string },
    meta: { dir: string; source: string }
  ): PluginRecord {
    const existing = this.records.get(entryId)
    if (existing) return existing
    const record: PluginRecord = {
      manifest: {
        id: entryId,
        name: entryId,
        version: '0.0.0',
        apiVersion: HOST_API_VERSION,
        capabilities: [],
        inject: [],
        channels: [],
        activation: [],
        defaultEnabled: false,
        raw: {}
      },
      dir: meta.dir,
      source: meta.source,
      loadMain: async () => ({ activate: () => undefined }),
      state: 'failed',
      enabled: false,
      error: { ...error, stage: error.stage ?? 'manifest' },
      ipcMethods: new Set(),
      channels: new Set(),
      jobCount: 0
    }
    this.records.set(entryId, record)
    return record
  }

  get(id: string): PluginRecord | undefined {
    return this.records.get(id)
  }

  list(): PluginRecord[] {
    return [...this.records.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))
  }

  isEnabled(id: string): boolean {
    return this.records.get(id)?.enabled === true
  }

  setEnabled(id: string, enabled: boolean): PluginRecord {
    const record = this.records.get(id)
    if (!record) throw new PluginManifestError('MANIFEST_INVALID', `未注册的插件：${id}`, { pluginId: id })
    // 清单级失败（坏 JSON / 缺清单 / id 冲突）不是「重试就能好」的：允许启用会让
    // plugin:list 报出假状态（审查 R5）。
    if (enabled && record.error?.stage === 'manifest') {
      throw new PluginManifestError(
        'MANIFEST_INVALID',
        `插件 ${id} 的清单本身不可用（${record.error.code}），修好清单并重新构建后才能启用`,
        { pluginId: id, field: 'manifest' }
      )
    }
    record.enabled = enabled
    if (enabled && record.state === 'failed') {
      // 运行时失败允许重试：重置为 validated，由宿主重新激活
      record.state = 'validated'
      record.error = undefined
    }
    this.persistedEnabled[id] = enabled
    if (!enabled && record.state === 'activated') record.state = 'disabled'
    return record
  }

  /**
   * 需要激活的插件：启用 + 未激活/未失败 + **声明了 onStartup**。
   *
   * 最后一条别省：清单允许 `onDemand`，但 Phase 0 没有懒加载入口；
   * 若不过滤，声明 onDemand 的插件照样会在启动时被激活（声明与行为不一致）。
   */
  activationTargets(): PluginRecord[] {
    return this.list().filter(
      (r) =>
        r.enabled &&
        r.state !== 'activated' &&
        r.state !== 'failed' &&
        r.manifest.activation.includes('onStartup')
    )
  }

  /** 供宿主持久化：只导出用户显式设置过的开关 */
  enabledSnapshot(): Record<string, boolean> {
    return { ...this.persistedEnabled }
  }

  capabilityList(): readonly string[] {
    return this.hostCapabilities
  }
}
