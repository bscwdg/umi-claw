// electron/main/ipc/host/config.ts —— 应用配置 IPC（4.1 WP5-a 第三批：从 index.ts 拆出）
//
// config:save / config:reset 的返回形状是前端契约：干净 AppConfig + 同步/落盘状态分开透出，
// 让「已保存」不能说谎（openClawSyncOk / appConfigSavedOk 为 false 时 UI 要提示）。
// 这里把同一套拆包逻辑收在一个 helper，避免两个 handler 各写一份。

import { HOST_IPC } from '../../../shared/hostIpc'
import type { AppConfig } from '../../configManager'
import type { HostIpcRegistrar } from './types'

/** configManager.saveConfig/resetConfig 的附加状态字段（宿主库是唯一类型来源） */
type ConfigWithStatus = AppConfig & {
  openClawSyncOk?: boolean
  openClawSyncError?: string
  appConfigSavedOk?: boolean
  appConfigSaveError?: string
}

export interface ConfigIpcDeps {
  getConfig: () => AppConfig
  saveConfig: (config: Partial<AppConfig>) => Promise<ConfigWithStatus>
  resetConfig: () => Promise<ConfigWithStatus>
  /** 配置保存/重置后同步开机自启项 */
  applyLoginItemSettings: (launchOnBoot: boolean) => void
  getDataDir: () => string
  getPresetModels: (configName: string) => unknown
  refreshModelPresets: () => Promise<unknown> | unknown
  getModelPresetsInfo: () => unknown
  openDataDir: (dir: string) => Promise<unknown> | unknown
  /** 埋点（可选）：只在模型身份变化时发 model_configured，不落 key/baseUrl */
  recordTelemetry?: (name: 'model_configured', fields: Record<string, unknown>) => void
}

/** 模型身份指纹：provider/model/baseUrl(归一化)/是否配了 key（不把 key 本身带出去） */
function modelIdentity(config: AppConfig): { provider: string; model: string; baseUrl: string; configured: boolean } {
  const providers = Array.isArray(config.providers) ? config.providers : []
  const active = providers.find((item) => item.id === config.activeProvider)
  // active provider 找不到时不要回退 providers[0]：那是"猜"身份，会发错/漏发事件。
  if (!active) {
    return { provider: String(config.activeProvider ?? ''), model: '', baseUrl: '', configured: false }
  }
  const key = typeof active.apiKey === 'string' ? active.apiKey.trim() : ''
  return {
    provider: String(active.id ?? config.activeProvider ?? ''),
    model: String(active.model ?? ''),
    baseUrl: String(active.baseUrl ?? '').trim().replace(/\/+$/, ''),
    configured: Boolean(key)
  }
}

function sameModel(a: ReturnType<typeof modelIdentity>, b: ReturnType<typeof modelIdentity>): boolean {
  return a.provider === b.provider && a.model === b.model && a.baseUrl === b.baseUrl && a.configured === b.configured
}

/** 与前端契约：config 干净，同步/落盘状态单独字段（缺省视为成功） */
function toSaveResult(saved: ConfigWithStatus) {
  const { openClawSyncOk, openClawSyncError, appConfigSavedOk, appConfigSaveError, ...appConfig } =
    saved
  return {
    config: appConfig,
    openClawSyncOk: openClawSyncOk !== false,
    openClawSyncError: openClawSyncError ?? null,
    appConfigSavedOk: appConfigSavedOk !== false,
    appConfigSaveError: appConfigSaveError ?? null
  }
}

export function registerConfigIpc(ipc: HostIpcRegistrar, deps: ConfigIpcDeps): void {
  ipc.handle(HOST_IPC.configGet, () => deps.getConfig())
  ipc.handle(HOST_IPC.configSave, async (_e, config: Partial<AppConfig>) => {
    const previous = modelIdentity(deps.getConfig())
    const saved = await deps.saveConfig(config)
    // 配置保存后同步开机自启项
    deps.applyLoginItemSettings(saved.launchOnBoot)
    const next = modelIdentity(saved)
    // 落盘失败时返回的仍是"新配置"，但重启会回旧值：不能发"模型已配置"
    if (saved.appConfigSavedOk !== false && !sameModel(previous, next)) {
      deps.recordTelemetry?.('model_configured', {
        provider: next.provider,
        model: next.model,
        source: 'settings',
        configured: next.configured
      })
    }
    return toSaveResult(saved)
  })
  ipc.handle(HOST_IPC.configReset, async () => {
    const previous = modelIdentity(deps.getConfig())
    const reset = await deps.resetConfig()
    deps.applyLoginItemSettings(reset.launchOnBoot)
    const next = modelIdentity(reset)
    if (!sameModel(previous, next)) {
      deps.recordTelemetry?.('model_configured', {
        provider: next.provider,
        model: next.model,
        source: 'reset',
        configured: next.configured
      })
    }
    // 与 config:save 同口径：把同步/落盘状态随返回值透出，前端重置后能像保存一样看到警告/失败
    return toSaveResult(reset)
  })
  ipc.handle(HOST_IPC.configGetDataDir, () => deps.getDataDir())
  ipc.handle(HOST_IPC.configGetPresetModels, (_e, configName: string) => deps.getPresetModels(configName))
  ipc.handle(HOST_IPC.configRefreshModelPresets, () => deps.refreshModelPresets())
  ipc.handle(HOST_IPC.configGetModelPresetsInfo, () => deps.getModelPresetsInfo())
  ipc.handle(HOST_IPC.configOpenDataDir, () => deps.openDataDir(deps.getDataDir()))
}
