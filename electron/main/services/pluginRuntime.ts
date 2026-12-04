// electron/main/services/pluginRuntime.ts —— 插件宿主装配（4.1 WP5-b：从 index.ts 抽出）
//
// 为什么抽出来：这段装配原在 `main/index.ts` 的 initPlugins 里（约 200 行），
// 直接闭包摸 configManager / app / ipcMain / powerMonitor / 窗口。抽成服务后：
//   - index.ts 只负责「把宿主能力注入进去 + 调用 init()」（早初始化语义不变）；
//   - 插件状态（host/registry/configStore/dbService）收在一个 runtime 对象里，
//     退出清理、legacy 读库、会话键解析都走它的窄接口，而不是共享模块级变量。
//
// 行为约束（与抽取前逐条一致）：
//   - 插件子系统整体失败 → 只打日志，宿主继续以零插件模式运行；
//   - work 激活要 spawn 便携 node + 建库/迁移，activationTimeoutMs=20000；
//   - plugin:list / plugin:setEnabled 由宿主注册（插件停用也不摘）；
//   - 状态变化广播 `plugin:changed` 给所有窗口。

import { PLUGIN_IPC } from '../../shared/pluginIpc'
import {
  availableServices,
  createJsonStateStore,
  createPluginConfigStore,
  discoverPlugins,
  PluginHost,
  PluginRegistry,
  isPluginIsolationEnabled,
  resolveDevMode,
  createUtilityProcessFork,
  type UtilityProcessForkApi,
  type DevModeState,
  type HostOpsApi,
  type LegacyDbApi,
  type NotificationsApi,
  type OpenClawApi,
  type PluginAbortApi,
  type PluginConsentApi,
  type PluginStatus,
  type ServiceFactories
} from '../kernel'
import { PLUGIN_MAIN_ENTRIES } from '../kernel/plugins.main.generated'
import { createPluginDbService, type PluginDbService } from './pluginDb'
import { createPluginKvService } from './pluginKv'
import { createOpenClawService } from './pluginServiceAdapters'
import { cancelOpenClawStreams } from './openclawService'
import { createPluginHttpService } from './pluginHttpService'
import { createPluginDialogService } from './pluginDialogService'
import { PluginSecretStore } from './pluginSecrets'
import { hostOpsForPlugin } from './pluginHostOps'
import { registerConversationKeyResolver } from './conversationKeyRegistry'
import { createPluginRetrier, toRetryCandidates } from './pluginRetry'
import {
  createPermissionAudit,
  createPermissionBroker,
  createPermissionStore,
  applyPermissionUpdate,
  type PermissionAction,
  type PermissionDecision,
  type PluginPermissionStore
} from './pluginPermissions'
import { buildPluginPermissionEnv } from './pluginPermissions'
import { describePermissions } from './pluginPermissionText'
import { createPluginServiceBridge, type PluginServiceBridge } from './pluginServiceBridge'
import { createPluginLogger, createPluginLogSink, purgeOldPluginLogs } from './pluginLogSink'
import { ERROR_CODES, errorCodeOf } from './errors'
import { collectPluginContributions, type PluginContributions } from '../kernel/contributions'
import { traceIpcCall } from './trace'
import {
  appendPluginAudit,
  collectPluginDiagnostics,
  inspectPluginPackage,
  downloadPluginPackage,
  purgePluginDownloads,
  installPlugin as installPluginPackage,
  isPluginBlockedByPolicy,
  readPluginKillSwitch,
  setPluginSafeMode,
  isPluginSafeModeEnabledFor,
  setPluginKillSwitch,
  stripUnknownPluginConfig,
  validatePluginConfig,
  readInstallState,
  readPluginRevocations,
  recordPluginRevocation,
  markPluginRuntimeStatus,
  recoverInterruptedInstalls,
  previewRollback,
  rollbackPlugin as rollbackInstalledPlugin,
  uninstallPlugin as uninstallInstalledPlugin,
  exportPluginDataForRecord,
  setPluginUiTrust,
  blockAllPluginUiTrust,
  blockPluginUiTrustByKey,
  type InstallRecord,
  type InstallState
} from './pluginInstaller'
import { readBundledKeyring, readKeyring, type PluginKeyring } from './pluginPackage'
import { HOST_API_VERSION } from '../kernel/manifest'
import { readPluginIndex, verifyPluginIndex } from './pluginIndex'
import {
  createPluginIsolationManager,
  type IsolatedPluginSpec,
  type IsolatedPluginStatus,
  type PluginIsolationManager
} from './pluginIsolationManager'


type PluginDbApi = ReturnType<PluginDbService['forPlugin']>

/** 旧库只读客户端（与 index.ts 的 openLegacyDatabase 同形） */
export interface LegacyClientLike {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
}

/** safeStorage 的最小子集（只读加密能力，不把 electron 引进服务层接口） */
export interface SecretEncryptionLike {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export interface PluginRuntimeDeps {
  dataDir: () => string
  nodePath: () => string
  resourcesRoot: () => string
  workDatabase: () => unknown
  openLegacyDatabase: (fileName: string, domain: string) => LegacyClientLike | null
  hostOps: () => HostOpsApi
  notifications: () => NotificationsApi
  openclaw: () => OpenClawApi
  /**
   * 用户协议服务（4.1.1 宿主单源）。
   * 插件（work 的 wizardManager）通过 ctx.services.consent 读写，
   * **不再碰自己的 app_meta.wizard_consent**——那是撤销失效的根因。
   */
  consent: () => PluginConsentApi
  /**
   * 后台任务中止登记（4.2 B3）。
   * 插件自注册后，宿主退出时不再直接调插件内部函数（消除反向依赖）。
   */
  abort: () => PluginAbortApi
  /**
   * 插件被启用后的回调（P2）。
   *
   * 为什么要它：宿主协议状态可能还需要从插件库补一次迁移，但启动时 work 若处于停用态
   * 就读不到插件库（为避免「为了读一个开关建库」）。等用户手动启用时再补。
   */
  afterEnable?: (pluginId: string) => Promise<void>
  encryption: SecretEncryptionLike
  /** Phase 2 P1：Electron utilityProcess；flag off 时可不传 */
  utilityProcess?: UtilityProcessForkApi
  ipc: {
    handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void
    removeHandler(channel: string): void
  }
  appInfo: () => {
    version: string
    appPath: string
    resourcesPath: string
    isPackaged: boolean
  }
  /** Phase 2 C2：宿主 child 入口（安装时 staging 到 dataDir，避免 Program Files 空格路径） */
  pluginChildEntry?: () => string
  /** Phase 2 C6：选择 .umi-plugin 安装包（主进程 dialog；runtime 不 import electron） */
  pickPackage?: () => Promise<string | null>
  /** C2 导出插件数据：保存对话框（runtime 不 import electron） */
  pickSaveFile?: (suggestedName?: string) => Promise<string | null>
  /** B3：第三方 ctx.services.dialog.pickFile（主进程 dialog；runtime 不 import electron） */
  pickFile?: (options?: {
    title?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => Promise<{ canceled: boolean; filePaths: string[] }>
  /** B3：http 代理的 fetch 实现（测试可注入；默认 globalThis.fetch） */
  httpFetch?: (input: string, init?: Record<string, unknown>) => Promise<Response>
  subscribeResume: (callback: () => void) => () => void
  broadcast: (channel: string, payload: unknown) => void
  /** 埋点（可选）：只落 action/id/version/trust/ok/code，不落路径 */
  recordTelemetry?: (name: 'plugin_install_result', fields: Record<string, unknown>) => void
  logger: (line: string) => void
}

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { dirname } from 'node:path'

export interface PluginRuntime {
  init(): Promise<void>
  statuses(): PluginStatus[]
  /**
   * 重试所有「启用但运行时失败」的内置插件（5.0）。
   *
   * 场景：首次启动时便携 Node 还不存在 → 插件库 worker 打不开 → work/marketing 激活失败
   * 被记成 failed；用户完成环境初始化后，此前没有任何重试入口（刷新只重读 plugin:list）。
   * 返回最新全量插件状态。
   */
  retryFailedPlugins(): Promise<PluginStatus[]>
  /** 营销域会话键解析用：未启用 → false */
  isEnabled(id: string): boolean
  /** A3a：插件 contributes.settings/commands 的宿主侧收集（只读、只 enabled） */
  contributions(): PluginContributions
  /** 插件库（未初始化 / 未启用由调用方决定是否读） */
  pluginDbFor(id: string): PluginDbApi | null
  /** 退出清理：先停插件，再落配置、关库 */
  disposeHost(): Promise<void>
  flushConfig(): Promise<void>
  disposeDb(): Promise<void>
  /** Phase 1 B1：第三方进程隔离开关（默认 off；4.3 行为不变） */
  isolationEnabled(): boolean
  /** Phase 1 B2：权限 broker（B3 服务桥/子进程调用前 check） */
  checkPermission(pluginId: string, action: PermissionAction): PermissionDecision
  /** 权限汇总（管理页展示；不含 secrets） */
  permissionGrants(): Array<{ id: string; granted: boolean; grantedAt: number | null; requested: unknown }>
  /** Phase 1 B3：子进程服务调用（supervisor onService 用）；过权限 broker */
  callPluginService(pluginId: string, service: string, method: string, args: unknown[]): Promise<unknown>
  /** Phase 2 C2：安装/更新/回滚/卸载（安装包路径由 UI/CLI 提供） */
  installFromPackage(input: {
    packageFile: string
    allowSelfSigned?: boolean
    tofuFingerprint?: string
    expectedSha256?: string
  }): Promise<{ ok: boolean; code?: string; message?: string; record?: InstallRecord; updated?: boolean }>
  rollbackInstalled(pluginId: string): Promise<{ ok: boolean; code?: string; message?: string }>
  uninstallInstalled(pluginId: string, keepData?: boolean): Promise<{ ok: boolean; code?: string; message?: string }>
  installedPlugins(): InstallState
  /** Phase 2 P1：生产 runtime 管理的隔离插件生命周期（flag off 时拒绝） */
  startIsolatedPlugin(spec: IsolatedPluginSpec): Promise<void>
  stopIsolatedPlugin(pluginId: string): Promise<void>
  isolatedStatuses(): IsolatedPluginStatus[]
  invokeIsolated(pluginId: string, method: string, payload?: unknown): Promise<unknown>
  /** Phase 1 B5：开发者模式闸门（打包版永远拒绝） */
  devMode(): DevModeState
}

/**
 * 旧安装态可能缺 name/version：管理页直接读它们会显示 undefined。
 * 统一在 runtime 出口兜底（列表 IPC 与服务层共用），不改磁盘；新写入仍由安装器负责。
 */
function normalizeInstallStateForUi(state: InstallState): InstallState {
  for (const [id, record] of Object.entries(state.plugins ?? {})) {
    if (!record || typeof record !== 'object') continue
    const rec = record as unknown as Record<string, unknown>
    if (typeof rec.name !== 'string' || !rec.name) rec.name = id
    if (typeof rec.version !== 'string') rec.version = ''
  }
  return state
}

export function createPluginRuntime(rawDeps: PluginRuntimeDeps): PluginRuntime {
  // H1 traceId：`plugin:*` 通道全部由本 runtime 的 registerHostIpc（下方）经 `deps.ipc` 注册。
  // 用 Proxy 只在读取 `ipc` 时换成带 trace 上下文/出口补 traceId 的包装：
  //   - 不复制 deps：调用方（index.ts / 验收）会在创建后替换其它依赖（如 pickPackage），
  //     浅拷贝会把后续赋值冻住（R7 实测过 data 恒为 null）；
  //   - 不原地改 deps.ipc：注入对象不该被被注入方改写，其余属性一律实时转发。
  let tracedIpc: PluginRuntimeDeps['ipc'] | null = null
  const deps: PluginRuntimeDeps = new Proxy(rawDeps, {
    get(target, prop, receiver) {
      if (prop !== 'ipc') return Reflect.get(target, prop, receiver)
      if (!tracedIpc) {
        const raw = target.ipc
        tracedIpc = {
          handle: (channel, listener) =>
            raw.handle(channel, (event, ...args) =>
              traceIpcCall(() => listener(event, ...args))
            ),
          removeHandler: (channel) => raw.removeHandler(channel)
        }
      }
      return tracedIpc
    }
  })
  // C8 运营最小集：插件日志落盘（按 [plugin:<id>] 路由、脱敏、轮转）
  const pluginLogSink = createPluginLogSink({
    logDir: join(deps.dataDir(), 'logs', 'plugins'),
    onError: (message) => {
      try {
        rawDeps.logger(message)
      } catch {
        /* 告警失败不影响插件 */
      }
    }
  })
  const pluginLogger = createPluginLogger(rawDeps.logger, pluginLogSink)
  // C8 PII 保留期：插件子系统启动时清理过期日志（默认 7 天）
  const purgedLogs = purgeOldPluginLogs(join(deps.dataDir(), 'logs', 'plugins'))
  if (purgedLogs > 0) pluginLogger(`[plugin:host] 已清理 ${purgedLogs} 个过期插件日志`)

  let host: PluginHost | null = null
  let registry: PluginRegistry | null = null
  let configStore: ReturnType<typeof createPluginConfigStore> | null = null
  let dbService: PluginDbService | null = null
  /** `run` 的 per-plugin 在途锁：超时后子进程可能仍在跑，不能立刻放行第二次。 */
  const runLocks = new Map<string, ReturnType<typeof setInterval> | null>()

  function clearRunLock(id: string): void {
    const watcher = runLocks.get(id)
    if (watcher) clearInterval(watcher)
    runLocks.delete(id)
  }

  function keepRunLockUntilStopped(id: string): void {
    // 超时进入时 map 里已有 `id -> null`（在途标记），不能因 has() 为真直接 return，
    // 否则 watcher 永远不会安装、锁永远不释放。
    if (runLocks.get(id)) return
    const watcher = setInterval(() => {
      const status = isolationManager?.statuses().find((item) => item.pluginId === id)
      // 进程退出/崩溃/被停用，或 supervisor 已不在：此时才允许下一次 run
      if (!status || status.state !== 'running') clearRunLock(id)
    }, 1000)
    runLocks.set(id, watcher)
  }
  let permissionStore: PluginPermissionStore | null = null
  let permissionBroker: ReturnType<typeof createPermissionBroker> | null = null
  let serviceBridge: PluginServiceBridge | null = null
  let isolationManager: PluginIsolationManager | null = null

  const statuses = (): PluginStatus[] => host?.statuses() ?? []
  const contributionsSnapshot = () => collectPluginContributions(registry?.list() ?? [])

  const broadcastStatus = (): void => {
    deps.broadcast(PLUGIN_IPC.changed, statuses())
  }

  // 失败插件重试编排（5.0）：单飞 + 逐目标复核，避免「env 自动重试」与「插件页刷新重试」
  // 并发时关掉刚激活插件的库、或把用户刚停用的插件重新启用（独立审查 P1-5）。
  // 真正的状态机语义（failed→validated→activate）仍在 lifecycle.retry，这里不复制激活流程。
  const pluginRetrier = createPluginRetrier({
    list: () => toRetryCandidates(host?.statuses() ?? []),
    disposeFor: async (id) => {
      await dbService?.disposeFor(id)
    },
    retry: (id) => host?.retry(id) ?? Promise.resolve(),
    afterEnable: deps.afterEnable ? (id) => deps.afterEnable!(id) : undefined,
    broadcast: broadcastStatus,
    logger: pluginLogger
  })

  /**
   * 重试所有「启用 + 运行时失败」的内置插件（5.0）。
   *
   * 场景：启动时便携 Node 还不存在 → 插件库 worker 打不开 → work/marketing 激活失败被记成
   * failed；用户完成环境初始化后，此前没有任何重试入口（刷新只重读 plugin:list）。
   * 返回最新全量插件状态（渲染端直接用）、并发调用合并为同一轮（pluginRetry 单飞）。
   */
  const retryFailedPlugins = async (): Promise<PluginStatus[]> => {
    if (!host || !registry) return statuses()
    await pluginRetrier.retryFailed()
    return statuses()
  }

  const buildServiceFactories = (dataDir: string): ServiceFactories => {
    return {
      config: (info) => {
        if (!configStore) throw new Error('插件配置服务尚未初始化')
        return configStore.serviceFor(info.id)
      },
      // 每个插件一个库：work 的数据落 plugins/work/data.db；
      // 宿主 work.db 只剩 voice 的 app_meta。
      db: (info) => {
        if (!dbService) throw new Error('插件库服务尚未初始化')
        return dbService.forPlugin(info)
      },
      // 配图 Key 回退只给官方 marketing（见 services/pluginHostOps 的说明与测试）
      hostOps: (info) => ({
        ...hostOpsForPlugin(info.id, deps.hostOps()),
        registerConversationKeyResolver: (fn) => registerConversationKeyResolver(info.id, fn)
      }),
      // 插件密钥（PLAN-4.0 §8.2）：safeStorage 按 plugin:<id>:<key> 隔离
      secrets: (info) =>
        new PluginSecretStore(join(dataDir, 'plugins', info.id, 'secrets.bin'), deps.encryption),
      // 插件偏好：宿主持久化，按插件命名空间隔离
      kv: (info) => createPluginKvService(dataDir, info.id),
      // 用户协议（宿主单源）：插件不写自己的库，避免两边状态分裂
      consent: () => deps.consent(),
      // 后台任务中止登记（4.2 B3）：插件自注册，宿主不认插件内部实现
      abort: () => deps.abort(),
      // 旧库只读：work → work.db，marketing → umi-claw.db（插件自己决定怎么搬）
      legacyDb: (info) => {
        const client =
          info.id === 'marketing'
            ? deps.openLegacyDatabase('umi-claw.db', 'marketing')
            : info.id === 'work'
              ? (deps.workDatabase() as LegacyClientLike | null)
              : null
        // 旧库不存在（全新安装 / 没装过 2.0）不是错误：返回空 reader，
        // 插件照常激活、导入逻辑自然跳过（审查 P1#3：否则营销域在新装用户上永久激活失败）
        if (!client) return { list: (async () => []) as unknown as LegacyDbApi['list'] }
        return {
          list: (table, params) =>
            client.request(`${table}.list`, (params ?? {}) as Record<string, unknown>)
        }
      },
      notifications: () => deps.notifications(),
      // B3：http 走宿主代理（https + manifest 域名 allowlist + 体积/超时/重定向约束）
      http: (info) =>
        createPluginHttpService({
          pluginId: info.id,
          check: (action) => permissionBroker!.check(info.id, action),
          ...(deps.httpFetch ? { fetchImpl: deps.httpFetch } : {})
        }),
      // B3：dialog 只开放 pickFile；窗口对象/IPC 不暴露
      dialog: (info) =>
        createPluginDialogService({
          pluginId: info.id,
          ...(deps.pickFile ? { pickFile: deps.pickFile } : {})
        }),
      openclaw: (info) => {
        const isolated = Boolean(readInstallState(deps.dataDir()).plugins[info.id])
        return createOpenClawService(() => deps.openclaw(), info.id, isolated) as any
      }
    }
  }

  const permissionGrants = (): Array<{
    id: string
    granted: boolean
    grantedAt: number | null
    requested: unknown
  }> => {
    const records = registry?.list() ?? []
    const builtin = records.map((record) => {
      const grant = permissionStore?.get(record.manifest.id)
      return {
        id: record.manifest.id,
        granted: Boolean(grant),
        grantedAt: grant?.grantedAt ?? null,
        requested: record.manifest.permissions ?? null
      }
    })
    const installed = Object.values(readInstallState(deps.dataDir()).plugins).map((record) => {
      const grant = permissionStore?.get(record.id)
      return {
        id: record.id,
        granted: Boolean(grant),
        grantedAt: grant?.grantedAt ?? null,
        requested: record.permissions ?? null
      }
    })
    return [...builtin, ...installed]
  }

  const installFromPackageInternal = async (input: {
    packageFile: string
    allowSelfSigned?: boolean
    tofuFingerprint?: string
    expectedSha256?: string
  }): Promise<{ ok: boolean; code?: string; message?: string; record?: InstallRecord; updated?: boolean; started?: boolean; warning?: string }> => {
    const dataDir = deps.dataDir()
    const keyring = loadInstallKeyring(dataDir)
    // 只停目标插件，不 stopAll：旧实现安装失败/成功都会让其它运行中的第三方插件
    // 停在 stopped（安装一个插件不应打断其它插件）。先 inspect 拿 id，再精确停。
    const inspected = inspectPluginPackage({
      packageFile: input.packageFile,
      keyring,
      allowSelfSigned: input.allowSelfSigned,
      dataDir
    })
    if (!inspected.ok) return { ok: false, code: inspected.code, message: inspected.message }
    const targetId = inspected.id
    const targetStatus = isolationManager?.statuses().find((status) => status.pluginId === targetId)
    const targetWasRunning = targetStatus?.state === 'running'
    const targetHadSupervisor = Boolean(targetStatus)
    const targetRecordBefore = readInstallState(dataDir).plugins[targetId]
    // 先 stop 再 dispose：反序会让子进程在两步之间重新 forPlugin 打开 DB，
    // stop 之后那个新连接就漏掉了。dispose 无条件执行，覆盖已被策略停成 stopped 的插件。
    if (targetHadSupervisor) {
      try {
        await isolationManager?.stop(targetId)
      } catch (e) {
        pluginLogger(`[plugin:${targetId}] 安装前停止失败（继续安装）：${(e as Error)?.message ?? e}`)
      }
    }
    await dbService?.disposeFor(targetId)
    let result: ReturnType<typeof installPluginPackage>
    try {
      result = installPluginPackage({
      dataDir,
      packageFile: input.packageFile,
      keyring,
      allowSelfSigned: input.allowSelfSigned,
      tofuFingerprint: input.tofuFingerprint,
      expectedSha256: input.expectedSha256,
      stagingChildSource: deps.pluginChildEntry?.(),
      hostChildEntry: deps.pluginChildEntry?.(),
      hostVersion: deps.appInfo().version
      })
    } catch (e) {
      // 安装器抛异常（备份/rename/写状态）时也要恢复被停掉的目标插件，并写失败审计。
      if (targetWasRunning && targetRecordBefore) {
        await startInstalledRecord(targetRecordBefore).catch((restartError) => {
          pluginLogger(`[plugin:${targetId}] 安装异常后恢复启动失败：${(restartError as Error)?.message ?? restartError}`)
        })
      }
      appendPluginAudit(dataDir, {
        action: 'install',
        id: targetId,
        ok: false,
        code: errorCodeOf(e) ?? ERROR_CODES.PLUGIN_OPERATION_FAILED
      })
      return {
        ok: false,
        code: errorCodeOf(e) ?? ERROR_CODES.PLUGIN_OPERATION_FAILED,
        message: (e as Error)?.message ?? '安装失败'
      }
    }
    if (!result.ok) {
      // 安装失败时把刚才停掉的目标插件恢复，避免“装失败还把原插件停了”
      if (targetWasRunning && targetRecordBefore) {
        await startInstalledRecord(targetRecordBefore).catch((e) => {
          pluginLogger(`[plugin:${targetId}] 安装失败后恢复启动失败：${(e as Error)?.message ?? e}`)
        })
      }
      return { ok: false, code: result.code, message: result.message }
    }
    let started = false
    let warning: string | undefined
    try {
      // 停用插件更新后 startInstalledRecord 会直接 return；不能对 UI 谎报“已启动”。
      if (result.record.enabled !== false) {
        await startInstalledRecord(result.record)
        started = true
      } else {
        warning = '插件当前处于停用状态，更新后未启动'
      }
    } catch (e) {
      warning = (e as Error)?.message ?? String(e)
      pluginLogger(`[plugin:${result.record.id}] 安装后启动失败：${warning}`)
    }
    return { ok: true, record: result.record, updated: result.updated, started, warning }
  }

  const registerHostIpc = (stateStore: ReturnType<typeof createJsonStateStore>): void => {    deps.ipc.removeHandler(PLUGIN_IPC.list)
    deps.ipc.handle(PLUGIN_IPC.list, () => ({ ok: true, data: statuses() }))

    deps.ipc.removeHandler(PLUGIN_IPC.contributions)
    deps.ipc.handle(PLUGIN_IPC.contributions, () => ({ ok: true, data: contributionsSnapshot() }))

    deps.ipc.removeHandler(PLUGIN_IPC.retryFailed)
    deps.ipc.handle(PLUGIN_IPC.retryFailed, async () => {
      try {
        return { ok: true, data: await retryFailedPlugins() }
      } catch (e) {
        // 重试链路异常（而非单个插件激活失败，后者已被 host 隔离成 failed 状态）：
        // 用既有 PLUGIN_OPERATION_FAILED 回信封，渲染端按 code 提示，不需要新错误码
        return {
          ok: false,
          error: {
            code: ERROR_CODES.PLUGIN_OPERATION_FAILED,
            message: (e as Error)?.message ?? '重试加载插件失败'
          }
        }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.permissionsList)
    deps.ipc.handle(PLUGIN_IPC.permissionsList, () => ({ ok: true, data: permissionGrants() }))

    // C8：第三方插件总开关（kill switch）——出事故时一键止血。
    // 读：给管理页回显状态；写：落盘 + 审计 + 立即停掉正在运行的隔离进程。
    deps.ipc.removeHandler(PLUGIN_IPC.killSwitchGet)
    deps.ipc.handle(PLUGIN_IPC.killSwitchGet, () => ({
      ok: true,
      data: {
        state: readPluginKillSwitch(deps.dataDir()),
        isolated: isolationManager?.statuses() ?? [],
        safeMode: isPluginSafeModeEnabledFor(deps.dataDir())
      }
    }))

    deps.ipc.removeHandler(PLUGIN_IPC.killSwitchSet)
    deps.ipc.handle(
      PLUGIN_IPC.killSwitchSet,
      async (_e, payload: { enabled?: unknown; reason?: unknown }) => {
        const enabled = Boolean(payload?.enabled)
        const reason =
          typeof payload?.reason === 'string' ? payload.reason.slice(0, 200) : ''
        try {
          const state = setPluginKillSwitch(deps.dataDir(), enabled, reason)
          appendPluginAudit(deps.dataDir(), {
            action: 'kill-switch',
            id: '*',
            ok: true,
            version: enabled ? 'enabled' : 'disabled'
          })
          // 开启时立即停掉已在运行的第三方进程（只靠启动闸门挡不住已经在跑的），
          // 并收回所有同页 UI 信任：全信任页面不能跨过总开关继续挂在宿主里。
          if (enabled) {
            const revoked = blockAllPluginUiTrust(deps.dataDir())
            if (revoked) pluginLogger(`[plugin:host] 总开关开启，已收回 ${revoked} 个插件的 UI 信任`)
            await isolationManager?.stopAll()
            await dbService?.disposeAll()
          }
          broadcastStatus()
          return { ok: true, data: { state, isolated: isolationManager?.statuses() ?? [] } }
        } catch (e) {
          return {
            ok: false,
            error: {
              code: ERROR_CODES.PLUGIN_OPERATION_FAILED,
              message: (e as Error)?.message ?? '切换第三方插件总开关失败'
            }
          }
        }
      }
    )

    deps.ipc.removeHandler(PLUGIN_IPC.safeModeSet)
    deps.ipc.handle(
      PLUGIN_IPC.safeModeSet,
      async (_e, payload: { enabled?: unknown; reason?: unknown }) => {
        const enabled = Boolean(payload?.enabled)
        const reason = typeof payload?.reason === 'string' ? payload.reason.slice(0, 200) : ''
        try {
          const state = setPluginSafeMode(deps.dataDir(), enabled, reason)
          appendPluginAudit(deps.dataDir(), {
            action: 'safe-mode',
            id: '*',
            ok: true,
            version: enabled ? 'enabled' : 'disabled'
          })
          // 开启时立即停掉已运行的第三方进程（文件闸门只能挡后续启动），
          // 同页 UI 是全信任的，不能只停子进程而把页面留在宿主里。
          if (enabled) {
            const revoked = blockAllPluginUiTrust(deps.dataDir())
            if (revoked) pluginLogger(`[plugin:host] 安全模式开启，已收回 ${revoked} 个插件的 UI 信任`)
            await isolationManager?.stopAll()
            await dbService?.disposeAll()
          }
          broadcastStatus()
          return {
            ok: true,
            data: {
            state,
            isolated: isolationManager?.statuses() ?? [],
            // 环境闸无法被 UI 关闭：返回生效值，避免界面谎报「已关闭」
            safeMode: isPluginSafeModeEnabledFor(deps.dataDir())
          }
          }
        } catch (e) {
          return {
            ok: false,
            error: {
              code: ERROR_CODES.PLUGIN_OPERATION_FAILED,
              message: (e as Error)?.message ?? '切换安全模式失败'
            }
          }
        }
      }
    )

    deps.ipc.removeHandler(PLUGIN_IPC.devMode)
    deps.ipc.handle(PLUGIN_IPC.devMode, () => ({
      ok: true,
      data: resolveDevMode({ isPackaged: deps.appInfo().isPackaged, env: process.env })
    }))

    deps.ipc.removeHandler(PLUGIN_IPC.isolatedList)
    deps.ipc.handle(PLUGIN_IPC.isolatedList, () => {
      const records = readInstallState(deps.dataDir()).plugins
      return {
        ok: true,
        data: (isolationManager?.statuses() ?? []).map((status) => ({
          ...status,
          runtimeKind: 'isolated' as const,
          trustLevel: records[status.pluginId]?.trustLevel ?? 'self',
          keyId: records[status.pluginId]?.keyId
        }))
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.isolatedInvoke)
    deps.ipc.handle(PLUGIN_IPC.isolatedInvoke, async (_e, payload: { id?: string; method?: string; payload?: unknown }) => {
      const id = String(payload?.id ?? '')
      const method = String(payload?.method ?? '')
      if (!id || !method || /[\s:]/.test(method)) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'id/method 非法' } }
      }
      const installed = readInstallState(deps.dataDir()).plugins[id]
      if (installed) {
        const blocked = isPluginBlockedByPolicy(deps.dataDir(), installed)
        if (blocked) {
          return { ok: false, error: { code: blocked, message: '插件已被策略阻止，拒绝调用' } }
        }
      }
      if (method === 'run' && runLocks.has(id)) {
        return {
          ok: false,
          error: {
            code: 'PLUGIN_OPERATION_FAILED',
            message: '上一次生成仍在进行，请等它结束后再试',
            details: { reason: 'run-in-flight' }
          }
        }
      }
      if (method === 'run') runLocks.set(id, null)
      try {
        // run 会抓取数据源并调用模型，10s 默认超时会在“插件仍在跑、结果稍后落库”时误报；
        // 只对 run 放宽到 120s，其它方法保持 10s，避免把真正卡死拖长。
        const timeoutMs = method === 'run' ? 120_000 : 10_000
        const data = await isolationManager!.invoke(id, method, payload?.payload, timeoutMs)
        if (method === 'run') clearRunLock(id)
        return { ok: true, data }
      } catch (e) {
        if (method === 'run') {
          // 超时不代表子进程停了：锁保留到 supervisor 真正退出/崩溃，避免重复抓取写库。
          if (errorCodeOf(e) === ERROR_CODES.PLUGIN_TIMEOUT) keepRunLockUntilStopped(id)
          else clearRunLock(id)
        }
        // 子进程错误码是插件契约的一部分（如 PLUGIN_NOT_FOUND = 没注册该方法），一律包成
        // PLUGIN_OPERATION_FAILED 会让渲染端无法按 code 分支（管理页「运行一次」的友好提示
        // 就走不到）。只透传 ERROR_CODES 里登记的码（errorCodeOf 用 hasOwnProperty 判定，
        // 原型链上的 toString 之类不算）；未知/伪造 code 继续兜底，不把任意字符串抛给渲染端。
        const code = errorCodeOf(e) ?? ERROR_CODES.PLUGIN_OPERATION_FAILED
        return { ok: false, error: { code, message: (e as Error)?.message ?? '调用失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.isolatedStart)
    deps.ipc.handle(PLUGIN_IPC.isolatedStart, async (_e, payload: { id?: string }) => {
      const id = String(payload?.id ?? '')
      const record = readInstallState(deps.dataDir()).plugins[id]
      if (!record) return { ok: false, error: { code: ERROR_CODES.NOT_FOUND, message: '插件未安装：' + id } }
      if (!isolationManager) {
        return {
          ok: false,
          error: { code: ERROR_CODES.PLUGIN_OPERATION_FAILED, message: '隔离插件运行时未启用，无法启动' }
        }
      }
      // disabled 是用户主动停用：直接启动会绕过 stop 语义（startInstalledRecord 也会 return），
      // 明确回错，避免 UI 显示「已启动」但进程没起来。
      if (record.enabled === false) {
        return {
          ok: false,
          error: { code: ERROR_CODES.PLUGIN_OPERATION_FAILED, message: '插件当前处于停用状态，请先重新启用后再启动' }
        }
      }
      // 已 running 时幂等返回：supervisor.start 对重复启动会抛「已启动」，
      // 不能让 UI 的「重试」按钮在已在运行的插件上报错。
      const status = isolationManager.statuses().find((item) => item.pluginId === id)
      const running = status?.state === 'running'
      try {
        if (!running) {
          // disabled（熔断）/crashed/starting 时 manager 里仍有 supervisor，直接 start 会抛
          // 「隔离插件已启动」。先 stop 把表项清掉，再按盘上新配置重建（显式恢复入口语义）。
          if (status) await isolationManager.stop(id)
          await startInstalledRecord(record)
        }
        return { ok: true, data: isolationManager.statuses() }
      } catch (e) {
        // 启动失败（权限 env 非法/入口不存在/熔断 disabled 等）按登记码回给 UI，
        // 未知异常兜底 PLUGIN_OPERATION_FAILED。
        const code = errorCodeOf(e) ?? ERROR_CODES.PLUGIN_OPERATION_FAILED
        return { ok: false, error: { code, message: (e as Error)?.message ?? '启动失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.install)
    deps.ipc.handle(PLUGIN_IPC.install, async (_e, payload: { packageFile?: string; allowSelfSigned?: boolean; tofuFingerprint?: string; expectedSha256?: string }) => {
      const packageFile = String(payload?.packageFile ?? '')
      if (!packageFile) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 packageFile' } }
      const result = await installFromPackageInternal({
        packageFile,
        allowSelfSigned: Boolean(payload?.allowSelfSigned),
        tofuFingerprint: payload?.tofuFingerprint,
        expectedSha256: typeof payload?.expectedSha256 === 'string' ? payload.expectedSha256 : undefined
      })
      deps.recordTelemetry?.('plugin_install_result', {
        action: result.updated ? 'update' : 'install',
        id: result.record?.id ?? '',
        version: result.record?.version ?? '',
        trust: result.record?.trustLevel ?? '',
        ok: result.ok,
        code: result.ok ? '' : (result.code ?? 'PLUGIN_OPERATION_FAILED')
      })
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: { code: result.code ?? 'PLUGIN_OPERATION_FAILED', message: result.message ?? '安装失败' } }
    })
    deps.ipc.removeHandler(PLUGIN_IPC.update)
    deps.ipc.handle(PLUGIN_IPC.update, async (_e, payload: { packageFile?: string; allowSelfSigned?: boolean; tofuFingerprint?: string; expectedSha256?: string }) => {
      const packageFile = String(payload?.packageFile ?? '')
      if (!packageFile) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 packageFile' } }
      const result = await installFromPackageInternal({
        packageFile,
        allowSelfSigned: Boolean(payload?.allowSelfSigned),
        tofuFingerprint: payload?.tofuFingerprint,
        expectedSha256: typeof payload?.expectedSha256 === 'string' ? payload.expectedSha256 : undefined
      })
      deps.recordTelemetry?.('plugin_install_result', {
        action: result.updated ? 'update' : 'install',
        id: result.record?.id ?? '',
        version: result.record?.version ?? '',
        trust: result.record?.trustLevel ?? '',
        ok: result.ok,
        code: result.ok ? '' : (result.code ?? 'PLUGIN_OPERATION_FAILED')
      })
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: { code: result.code ?? 'PLUGIN_OPERATION_FAILED', message: result.message ?? '更新失败' } }
    })
    deps.ipc.removeHandler(PLUGIN_IPC.rollback)
    deps.ipc.handle(PLUGIN_IPC.rollback, async (_e, payload: { id?: string }) => {
      const rollbackId = String(payload?.id ?? '')
      // 总开关语义是「拒绝第三方安装/更新/回滚/启动」：回滚会换版本，等同于一次安装变更，
      // 开启期间必须拒绝（而不是换完版本再让启动失败、IPC 还回 ok）。
      const targetRecord = readInstallState(deps.dataDir()).plugins[rollbackId]
      const blocked = targetRecord ? isPluginBlockedByPolicy(deps.dataDir(), targetRecord) : null
      if (blocked) {
        return {
          ok: false,
          error: {
            code: blocked,
            message:
              blocked === 'PLUGIN_KILL_SWITCH'
                ? '总开关开启中，拒绝回滚；先关闭总开关再重试'
                : blocked === 'PLUGIN_SAFE_MODE'
                  ? '安全模式开启中，拒绝回滚；先关闭安全模式再重试'
                  : '插件已被策略阻止回滚'
          }
        }
      }
      // 先做无副作用预检：单版本/快照损坏时不能先把插件停掉。旧实现的顺序
      // 是 stop 后 rollback，失败后插件留在 stopped（2026-12-04 首个插件事故）。
      const preview = previewRollback(deps.dataDir(), rollbackId)
      if (!preview.ok) {
        appendPluginAudit(deps.dataDir(), {
          action: 'rollback',
          id: rollbackId,
          ok: false,
          code: preview.code
        })
        return {
          ok: false,
          error: { code: preview.code ?? 'PLUGIN_OPERATION_FAILED', message: preview.message ?? '回滚失败' }
        }
      }
      let stopped = false
      try {
        // 先关宿主侧 ctx.db：Windows 上 worker 持有 WAL 会让回滚 rm/copy 失败；
        // 下一次 forPlugin 会按恢复后的 packageDir 重建并执行新 migrations。
        await isolationManager?.stop(rollbackId)
        await dbService?.disposeFor(rollbackId)
        stopped = true
        const result = rollbackInstalledPlugin(deps.dataDir(), rollbackId)
        if (!result.ok) {
          // rollbackPlugin 内部已写失败审计；这里只负责把预检过的当前版本拉回来
          if (stopped) {
            await startInstalledRecord(preview.record).catch((e) => {
              pluginLogger(`[plugin:${rollbackId}] 回滚失败后恢复启动失败：${(e as Error)?.message ?? e}`)
            })
          }
          return {
            ok: false,
            error: { code: result.code ?? 'PLUGIN_OPERATION_FAILED', message: result.message ?? '回滚失败' }
          }
        }
        try {
          await startInstalledRecord(result.record)
        } catch (e) {
          pluginLogger(`[plugin:${rollbackId}] 回滚后启动失败：${(e as Error)?.message ?? e}`)
        }
        return { ok: true, data: result }
      } catch (e) {
        if (stopped) {
          await startInstalledRecord(preview.record).catch((restartError) => {
            pluginLogger(`[plugin:${rollbackId}] 回滚异常后恢复启动失败：${(restartError as Error)?.message ?? restartError}`)
          })
        }
        appendPluginAudit(deps.dataDir(), {
          action: 'rollback',
          id: rollbackId,
          ok: false,
          code: errorCodeOf(e) ?? 'PLUGIN_OPERATION_FAILED'
        })
        return {
          ok: false,
          error: {
            code: errorCodeOf(e) ?? 'PLUGIN_OPERATION_FAILED',
            message: (e as Error)?.message ?? '回滚失败'
          }
        }
      }
    })
    deps.ipc.removeHandler(PLUGIN_IPC.uninstall)
    deps.ipc.handle(PLUGIN_IPC.uninstall, async (_e, payload: { id?: string; keepData?: boolean; exportPath?: string }) => {
      const pluginId = String(payload?.id ?? '')
      try {
        await isolationManager?.stop(pluginId)
        await dbService?.disposeFor(pluginId)
      } catch (e) {
        pluginLogger(`[plugin:${pluginId}] 卸载前停止失败（继续尝试卸载）：${(e as Error)?.message ?? e}`)
      }
      const result = uninstallInstalledPlugin(deps.dataDir(), pluginId, payload?.keepData !== false, payload?.exportPath)
      // 卸载成功必须撤销权限 grant：否则同 id 重装会继承旧授权（可能比新 manifest 宽）
      if (result.ok) {
        try {
          permissionStore?.revoke(pluginId)
        } catch (e) {
          pluginLogger(`[plugin:${pluginId}] 撤销权限失败：${(e as Error)?.message ?? e}`)
        }
      }
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: { code: result.code ?? 'PLUGIN_OPERATION_FAILED', message: result.message ?? '卸载失败' } }
    })
    deps.ipc.removeHandler(PLUGIN_IPC.pickExportTarget)
    deps.ipc.handle(PLUGIN_IPC.pickExportTarget, async (_e, payload: { id?: string }) => {
      if (!deps.pickSaveFile) return { ok: true, data: null }
      const id = String(payload?.id ?? '').trim()
      const suggested = /^[a-z][a-z0-9-]*$/.test(id) ? `plugin-${id}-data.zip` : 'plugin-data.zip'
      try {
        return { ok: true, data: await deps.pickSaveFile(suggested) }
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '选择导出位置失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.exportData)
    deps.ipc.handle(PLUGIN_IPC.exportData, (_e, payload: { id?: string; targetFile?: string }) => {
      const id = String(payload?.id ?? '')
      const targetFile = String(payload?.targetFile ?? '')
      if (!id || !targetFile) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少插件 id 或导出路径' } }
      }
      // id 必须命中安装态且形状合法：否则 '..' 之类会把整个 dataDir 导出
      if (!/^[a-z][a-z0-9-]*$/.test(id)) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: '插件 id 不合法' } }
      }
      const record = readInstallState(deps.dataDir()).plugins[id]
      if (!record) {
        return { ok: false, error: { code: 'PLUGIN_NOT_FOUND', message: `插件未安装：${id}` } }
      }
      const result = exportPluginDataForRecord(deps.dataDir(), id, record.dataDir, targetFile)
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: { code: result.code, message: result.message } }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.installed)
    deps.ipc.removeHandler(PLUGIN_IPC.revocationsGet)
    deps.ipc.handle(PLUGIN_IPC.revocationsGet, () => ({
      ok: true,
      data: readPluginRevocations(deps.dataDir())
    }))
    deps.ipc.handle(PLUGIN_IPC.installed, () => {
      // 列表页要展示"这个插件能做什么"：把 manifest 权限翻成人话随记录返回（不落盘）
      const state = normalizeInstallStateForUi(readInstallState(deps.dataDir()))
      const plugins = Object.fromEntries(
        Object.entries(state.plugins).map(([id, record]) => [
          id,
          {
            ...record,
            permissionSummary: describePermissions(record.permissions),
            ...(typeof record.apiVersion === 'number' && record.apiVersion < HOST_API_VERSION
              ? {
                  deprecation: `apiVersion ${record.apiVersion} 已弃用，请升级到 ${HOST_API_VERSION}`
                }
              : {})
          }
        ])
      )
      return { ok: true, data: { ...state, plugins } }
    })

    // 详情弹窗：日志尾部。日志写入时已脱敏，这里只做行数限制，不返回整份文件。
    deps.ipc.removeHandler(PLUGIN_IPC.logTail)
    deps.ipc.handle(PLUGIN_IPC.logTail, (_e, payload: { id?: string; limit?: unknown }) => {
      const id = String(payload?.id ?? '')
      const limit = Math.max(1, Math.min(500, Number(payload?.limit) || 200))
      if (!id) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少插件 id' } }
      try {
        const lines = pluginLogSink
          .read(id)
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .slice(-limit)
        return { ok: true, data: { lines } }
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '读取日志失败' } }
      }
    })

    // 详情弹窗：生命周期事件。读 plugin-audit.log 并按插件过滤；service/http 噪声不返回。
    deps.ipc.removeHandler(PLUGIN_IPC.lifecycleList)
    deps.ipc.handle(PLUGIN_IPC.lifecycleList, (_e, payload: { id?: string; limit?: unknown }) => {
      const id = String(payload?.id ?? '')
      const limit = Math.max(1, Math.min(200, Number(payload?.limit) || 50))
      if (!id) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少插件 id' } }
      try {
        const file = join(deps.dataDir(), 'plugin-audit.log')
        if (!existsSync(file)) return { ok: true, data: { events: [] } }
        const events = readFileSync(file, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line) as Record<string, unknown>
            } catch {
              return null
            }
          })
          .filter((event): event is Record<string, unknown> => Boolean(event))
          .filter((event) => event.id === id || event.id === '*')
          .filter((event) => !['service', 'http'].includes(String(event.action)))
          .slice(-limit)
        return { ok: true, data: { events } }
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '读取生命周期失败' } }
      }
    })

    // A：同页插件 UI 信任开关。只有声明了 ui 的自签插件可开启；更新/回滚会重置。
    deps.ipc.removeHandler(PLUGIN_IPC.uiTrustSet)
    deps.ipc.handle(PLUGIN_IPC.uiTrustSet, (_e, payload: { id?: string; allowed?: unknown }) => {
      const id = String(payload?.id ?? '')
      // allowed 做宽松布尔归一：渲染端跨桥/热更新时出现过非布尔值，不应该只报一句
      // VALIDATION_ERROR 而不给用户可操作信息；id 仍然严格校验。
      if (!id) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少插件 id' } }
      }
      const result = setPluginUiTrust(deps.dataDir(), id, payload?.allowed === true)
      if (result.ok) {
        appendPluginAudit(deps.dataDir(), {
          action: 'ui-trust',
          id,
          ok: true,
          version: result.record.uiTrust === 'allowed' ? 'allowed' : 'blocked'
        })
      }
      return result.ok
        ? { ok: true, data: result.record }
        : { ok: false, error: { code: result.code === 'PLUGIN_PERMISSION_DENIED' ? 'PLUGIN_PERMISSION_DENIED' : 'PLUGIN_OPERATION_FAILED', message: result.message } }
    })



    deps.ipc.removeHandler(PLUGIN_IPC.pickPackage)
    // 必须回信封：preload 的 call() 按 {ok,data} 解包，直接返回 null/路径会让
    // 「取消选择」变成 `IPC plugin:pick-package 失败`（取消是正常路径，不是错误）。
    deps.ipc.handle(PLUGIN_IPC.pickPackage, async () => {
      if (!deps.pickPackage) return { ok: true, data: null }
      try {
        return { ok: true, data: await deps.pickPackage() }
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '选择安装包失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.diagnostics)
    deps.ipc.handle(PLUGIN_IPC.diagnostics, () => ({ ok: true, data: collectPluginDiagnostics(deps.dataDir()) }))

    deps.ipc.removeHandler(PLUGIN_IPC.index)
    deps.ipc.handle(PLUGIN_IPC.index, async () => {
      const envelope = readPluginIndex(join(deps.dataDir(), 'plugin-index.json'))
      if (!envelope) return { ok: true, data: [] }
      const result = verifyPluginIndex(envelope, loadInstallKeyring(deps.dataDir()))
      if (!result.ok) {
        return { ok: false, error: { code: result.code, message: result.message } }
      }
      // C4/C8：索引验签通过后再落吊销（source:index），单条失败不影响索引展示
      for (const revocation of result.index.revoked ?? []) {
        try {
          const at = revocation.at ? Date.parse(revocation.at) : Date.now()
          recordPluginRevocation(deps.dataDir(), revocation.kind, revocation.id, {
            reason: revocation.reason ?? '索引吊销',
            source: 'index',
            at: Number.isFinite(at) ? at : Date.now()
          })
          // 只收回命中该 key 的插件；历史吊销/其他 key 不能把全部 UI 信任清空。
          blockPluginUiTrustByKey(deps.dataDir(), revocation.id)
          // 已运行的进程/已打开的页面也必须停：仅改安装态挡不住正在执行的代码。
          for (const [id, record] of Object.entries(readInstallState(deps.dataDir()).plugins)) {
            if (record.keyId !== revocation.id && record.fingerprint !== revocation.id) continue
            await isolationManager?.stop(id)
            await dbService?.disposeFor(id)
          }
        } catch {
          /* 坏条目由 verify 校验；这里只防御写盘失败 */
        }
      }
      broadcastStatus()
      return { ok: true, data: result.index.entries }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.inspectPackage)
    deps.ipc.handle(PLUGIN_IPC.inspectPackage, (_e, payload: { packageFile?: string }) => {
      const packageFile = String(payload?.packageFile ?? '')
      if (!packageFile) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 packageFile' } }
      const result = inspectPluginPackage({
        packageFile,
        keyring: loadInstallKeyring(deps.dataDir()),
        allowSelfSigned: true,
        dataDir: deps.dataDir()
      })
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: { code: result.code, message: result.message } }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.inspectUrl)
    deps.ipc.handle(PLUGIN_IPC.inspectUrl, async (_e, payload: { url?: string }) => {
      const url = String(payload?.url ?? '').trim()
      if (!url) return { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少下载 URL' } }
      // 预览也会把外部包拉进主进程（验签解压），总闸/安全模式下不应继续下载
      if (isPluginSafeModeEnabledFor(deps.dataDir())) {
        return { ok: false, error: { code: 'PLUGIN_SAFE_MODE', message: '安全模式已开启，禁止下载/预览第三方插件' } }
      }
      if (readPluginKillSwitch(deps.dataDir()).enabled) {
        return { ok: false, error: { code: 'PLUGIN_KILL_SWITCH', message: '第三方插件总开关已开启，禁止下载/预览' } }
      }
      const dir = join(deps.dataDir(), 'plugin-downloads')
      mkdirSync(dir, { recursive: true })
      const packageFile = join(dir, `url-${Date.now()}-${process.pid}.umi-plugin`)
      const downloaded = await downloadPluginPackage(url, packageFile)
      if (!downloaded.ok) {
        return { ok: false, error: { code: downloaded.code, message: downloaded.message } }
      }
      try {
        const result = inspectPluginPackage({
          packageFile,
          keyring: loadInstallKeyring(deps.dataDir()),
          allowSelfSigned: true,
          dataDir: deps.dataDir()
        })
        if (!result.ok) {
          rmSync(packageFile, { force: true })
          return { ok: false, error: { code: result.code, message: result.message } }
        }
        return { ok: true, data: { ...result, packageFile } }
      } catch (e) {
        rmSync(packageFile, { force: true })
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '安装包解析失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.cleanupDownload)
    deps.ipc.handle(PLUGIN_IPC.cleanupDownload, (_e, payload: { packageFile?: string }) => {
      const file = resolve(String(payload?.packageFile ?? ''))
      const dir = resolve(join(deps.dataDir(), 'plugin-downloads'))
      if (!file.startsWith(dir + sep)) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: '只能清理下载目录内的临时包' } }
      }
      try {
        rmSync(file, { force: true })
        return { ok: true, data: true }
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '清理失败' } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.configGet)
    deps.ipc.handle(PLUGIN_IPC.configGet, (_e, payload: { id?: string }) => {
      const id = String(payload?.id ?? '')
      const record = readInstallState(deps.dataDir()).plugins[id]
      if (!record) return { ok: false, error: { code: 'NOT_FOUND', message: '插件未安装：' + id } }
      const file = join(record.dataDir, 'config.json')
      try {
        return { ok: true, data: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {} }
      } catch {
        return { ok: true, data: {} }
      }
    })
    deps.ipc.removeHandler(PLUGIN_IPC.configSet)
    deps.ipc.handle(PLUGIN_IPC.configSet, async (_e, payload: { id?: string; config?: unknown }) => {
      const id = String(payload?.id ?? '')
      const record = readInstallState(deps.dataDir()).plugins[id]
      if (!record) return { ok: false, error: { code: 'NOT_FOUND', message: '插件未安装：' + id } }
      let checked = validatePluginConfig(record.configSchema, payload?.config ?? {})
      let cleaned = false
      if (!checked.ok) {
        // 兼容：插件升级删除字段后，UI 会把磁盘上的旧键整份回传；
        // schema 明确 additionalProperties:false 时按 schema 丢弃未知旧键再校验，
        // 否则用户会永久保存失败且无法在 UI 删除这些键。
        const stripped = stripUnknownPluginConfig(record.configSchema, payload?.config)
        if (stripped) {
          const retried = validatePluginConfig(record.configSchema, stripped)
          if (retried.ok) {
            checked = retried
            cleaned = true
            pluginLogger(`[plugin:${id}] 配置已按 schema 丢弃未声明字段后保存`)
          }
        }
      }
      if (!checked.ok) return { ok: false, error: { code: 'VALIDATION_ERROR', message: checked.message } }
      try {
        mkdirSync(record.dataDir, { recursive: true })
        const file = join(record.dataDir, 'config.json')
        writeFileSync(file + '.tmp', JSON.stringify(checked.value, null, 2), 'utf8')
        renameSync(file + '.tmp', file)
      } catch (e) {
        return { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? '保存失败' } }
      }
      // 隔离子进程的 ctx.config 是启动时的快照（readInstalledConfig）：只写盘不重启的话，
      // 用户改完设置（比如定时时间）要重启整个 App 才生效。只重建「当前确实在 running」的插件：
      //   - crashed：supervisor 会按 backoff 自行重拉，配置保存插一脚会和它抢进程；
      //   - disabled：连续崩溃后的熔断安全态，重启等于绕过熔断；
      //   - starting：正在启动，等它落定，避免和启动流程打架。
      // 未运行时顺手拉起还会把用户停用/启动失败的状态悄悄改掉，比配置晚生效更糟。
      const manager = isolationManager
      const state = manager?.statuses().find((status) => status.pluginId === id)?.state
      const running = state === 'running'
      if (!manager || !running) {
        // 非 running 时只写盘；启动入口会用盘上新配置重建，所以文案给可执行动作，
        // 不再统一说「需重启 App」（stopped/从未启动点「启动」就生效；crashed/starting
        // 的 supervisor 自动重拉才会用旧 spec）。
        const warning =
          record.enabled === false
            ? undefined
            : state
              ? `插件当前状态为 ${state}，配置已保存；自动重拉仍用旧配置，可点「启动」用新配置恢复`
              : '插件当前未运行，配置已保存；点「启动」后生效'
        return { ok: true, data: { ...checked.value, restarted: false, ...(cleaned ? { cleaned: true } : {}), ...(warning ? { warning } : {}) } }
      }
      try {
        await manager.stop(id)
        await startInstalledRecord(record)
        return { ok: true, data: { ...checked.value, restarted: true, ...(cleaned ? { cleaned: true } : {}) } }
      } catch (e) {
        // 配置已经落盘成功；重启失败只意味着「本次变更未生效」，不能把保存本身
        // 报成失败（否则 UI 显示保存失败，用户既不知道文件已写、也没有重试出口）。
        const warning = `${(e as Error)?.message ?? String(e)}；插件已停止，可点「启动」用新配置恢复`
        pluginLogger(`[plugin:${id}] 配置保存后重启失败：${warning}`)
        return { ok: true, data: { ...checked.value, restarted: false, warning } }
      }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.permissionsGrant)
    deps.ipc.handle(PLUGIN_IPC.permissionsGrant, (_e, payload: { id?: string }) => {
      const id = String(payload?.id ?? '')
      const builtinRecord = registry?.get(id)
      const installedRecord = builtinRecord ? null : readInstallState(deps.dataDir()).plugins[id]
      if (!builtinRecord && !installedRecord) {
        return { ok: false, error: { code: 'NOT_FOUND', message: '插件不存在：' + id } }
      }
      // 只允许授予 manifest 里申请过的权限，UI 不能凭空扩权
      const requested = builtinRecord?.manifest.permissions ?? installedRecord?.permissions ?? {}
      const grant = permissionStore!.grant(id, requested)
      appendPluginAudit(deps.dataDir(), { action: 'grant', id, ok: true })
      return { ok: true, data: { id, grantedAt: grant.grantedAt, permissions: grant.permissions } }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.permissionsRevoke)
    deps.ipc.handle(PLUGIN_IPC.permissionsRevoke, async (_e, payload: { id?: string }) => {
      const id = String(payload?.id ?? '')
      permissionStore!.revoke(id)
      // 撤销授权后运行中进程仍持有旧 NODE_OPTIONS；C2 语义要求停/重启，
      // P2 先把隔离进程停掉，避免撤销后继续用旧 allowlist。
      await isolationManager?.stop(id)
      await dbService?.disposeFor(id)
      // 撤销授权必须同步收回同页全信任 UI：页面在 renderer 里仍可调 window.api，
      // 仅停子进程不足以阻止它继续访问宿主。
      try {
        setPluginUiTrust(deps.dataDir(), id, false)
      } catch {
        /* 记录不存在等边界不阻断撤销 */
      }
      appendPluginAudit(deps.dataDir(), { action: 'revoke', id, ok: true })
      return { ok: true, data: permissionGrants() }
    })

    deps.ipc.removeHandler(PLUGIN_IPC.setEnabled)
    deps.ipc.handle(PLUGIN_IPC.setEnabled, async (_e, payload: { id?: string; enabled?: boolean }) => {      const id = String(payload?.id ?? '')
      const enabled = Boolean(payload?.enabled)
      try {
        if (!host || !registry) throw new Error('插件宿主未初始化')
        await host.setEnabled(id, enabled)
        await stateStore.save(registry.enabledSnapshot())
        broadcastStatus()
        // P2：启用后补一次宿主侧迁移（work 启用时才能读到它的库）
        if (enabled && deps.afterEnable) {
          try {
            await deps.afterEnable(id)
          } catch (e) {
            pluginLogger(`[plugin:${id}] afterEnable 失败（不影响启用）: ${(e as Error)?.message ?? e}`)
          }
        }
        return { ok: true, data: statuses() }
      } catch (e) {
        return {
          ok: false,
          error: {
            code: 'PLUGIN_OPERATION_FAILED',
            message: e instanceof Error ? e.message : String(e)
          }
        }
      }
    })
  }

function loadInstallKeyring(dataDir: string): PluginKeyring {
  const bundled = readBundledKeyring(join(deps.resourcesRoot(), 'plugin-keys'))
  const local = readKeyring(join(dataDir, 'plugin-keys.json'))
  return { schema: 1, keys: { ...bundled.keys, ...local.keys } }
}
function readInstalledConfig(record: { dataDir?: string; config?: unknown }, dataDir = record.dataDir): unknown {
  if (dataDir) {
    try {
      return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
    } catch {
      // 未保存过配置
    }
  }
  return record.config
}
  async function startInstalledRecord(record: InstallRecord): Promise<void> {
    // 老安装态/手工写状态可能缺 dataDir：先解析最终目录，再据此读 config.json，
    // 否则会回落到 record.config（盘上新配置读不到）。
    const dataDir = record.dataDir ?? join(deps.dataDir(), 'plugin-data', record.id)
    const blocked = isPluginBlockedByPolicy(deps.dataDir(), record)
    if (blocked) {
      // 必须带 code 上抛：IPC 层用 errorCodeOf(e) 翻译信封，裸 message 会显示成
      // 「PLUGIN_OPERATION_FAILED：PLUGIN_KILL_SWITCH」，渲染端无法按 code 分支。
      const message =
        blocked === 'PLUGIN_KILL_SWITCH'
          ? '第三方插件已被总开关停用；关闭总开关后再启动'
          : blocked === 'PLUGIN_SAFE_MODE'
            ? '安全模式开启中，拒绝启动第三方插件；先关闭安全模式再重试'
            : blocked === 'PLUGIN_REVOKED'
              ? '插件签名已被吊销，拒绝启动'
            : blocked
      const error = new Error(message) as Error & { code?: string }
      error.code = blocked
      throw error
    }
    if (!isolationManager || record.enabled === false) return
    // P1（B3 审查）：更新/回滚后的 manifest 权限可能已收窄；grant 必须在启动前同步求交，
    // 否则用户看到“已移除域名”但 broker 仍按旧 grant 放行。只处理已有 grant（用户已授权），
    // 未授权插件不会被这里隐式授权。
    if (permissionStore) {
      const existingGrant = permissionStore.get(record.id)
      if (existingGrant) {
        applyPermissionUpdate(permissionStore, record.id, existingGrant.permissions, record.permissions ?? {})
      }
    }
    try {
      await isolationManager.start({
        pluginId: record.id,
        name: record.name,
        version: record.version,
        entry: record.entry,
        mainPath: join(record.packageDir, 'main.js'),
        packageDir: record.packageDir,
        // 老安装态/手工写状态可能缺 dataDir：走与 init 自动启动一致的兜底，
        // 否则 buildPluginPermissionEnv 收到 undefined 会报「无法检查 reparse point」。
        dataDir,
        services: record.permissions?.services ?? [],
        permissions: record.permissions,
        config: readInstalledConfig(record, dataDir)
      })
      // 启动成功清掉历史 broken（只在确实是 broken 时写盘）；写状态失败不影响启动结论
      if (record.status === 'broken') {
        try {
          markPluginRuntimeStatus(deps.dataDir(), record.id, 'installed')
        } catch (markError) {
          pluginLogger(`[plugin:${record.id}] 清除 broken 失败：${(markError as Error)?.message ?? markError}`)
        }
      }
      appendPluginAudit(deps.dataDir(), { action: 'start', id: record.id, version: record.version, ok: true })
    } catch (e) {
      appendPluginAudit(deps.dataDir(), {
        action: 'start',
        id: record.id,
        version: record.version,
        ok: false,
        code: errorCodeOf(e) ?? 'PLUGIN_OPERATION_FAILED'
      })
      // 运行期启动失败落盘 broken：刷新/重试/运维诊断能对上号，不用只看日志
      try {
        markPluginRuntimeStatus(
          deps.dataDir(),
          record.id,
          'broken',
          (e as Error)?.message ?? '插件启动失败'
        )
      } catch (markError) {
        pluginLogger(`[plugin:${record.id}] 记录 broken 失败：${(markError as Error)?.message ?? markError}`)
      }
      throw e
    }
  }

  return {
    async init() {
      if (isPluginSafeModeEnabledFor(deps.dataDir())) {
        pluginLogger('[plugin:host] 安全模式已开启：第三方插件安装/更新/启动全部阻断（官方内置不受影响）')
      }
      const purgedDownloads = purgePluginDownloads(deps.dataDir())
      if (purgedDownloads > 0) pluginLogger(`[plugin:host] 已清理 ${purgedDownloads} 个过期 URL 预览包`)
      try {
        const dataDir = deps.dataDir()
        const stateStore = createJsonStateStore(join(dataDir, 'plugins-state.json'))
        permissionStore = createPermissionStore(join(dataDir, 'plugin-permissions.json'))
        const permissionAudit = createPermissionAudit(join(dataDir, 'plugin-audit.log'))
        permissionBroker = createPermissionBroker({
          store: permissionStore,
          audit: permissionAudit,
          rootsFor: (pluginId) => ({
            pluginDir: join(deps.resourcesRoot(), 'plugins', pluginId),
            dataDir: join(dataDir, 'plugins', pluginId)
          })
        })

        // ── 服务层（Phase 1 WP1）：插件只能经 ctx.services 拿到这些窄接口 ──────────
        configStore = createPluginConfigStore(join(dataDir, 'plugin-config.json'))
        dbService = createPluginDbService({
          dataDir,
          nodePath: deps.nodePath(),
          workerScriptPath: join(deps.resourcesRoot(), 'database', 'db-worker.mjs'),
          logger: pluginLogger
        })

        const serviceFactories = buildServiceFactories(dataDir)
        serviceBridge = createPluginServiceBridge({
          broker: permissionBroker!,
          resolveService: (pluginId, name) => {
            if (!Object.prototype.hasOwnProperty.call(serviceFactories, name)) return undefined
            const factory = serviceFactories[name as keyof typeof serviceFactories]
            if (typeof factory !== 'function') return undefined
            const installed = readInstallState(deps.dataDir()).plugins[pluginId]
            const dir = installed?.packageDir ?? join(deps.resourcesRoot(), 'plugins', pluginId)
            return factory({ id: pluginId, dir })
          },
          logger: pluginLogger
        })

        // P1：生产 runtime 管理隔离插件；flag off 或未注入 utilityProcess 时保持 4.3 行为
        if (isPluginIsolationEnabled(process.env, deps.appInfo().version) && deps.utilityProcess) {
          isolationManager = createPluginIsolationManager({
            fork: createUtilityProcessFork(deps.utilityProcess),
            hostVersion: deps.appInfo().version,
            serviceCall: (pluginId, service, method, args) =>
              serviceBridge!.call(pluginId, service, method, args),
            // NODE_OPTIONS 是 Electron 30 utilityProcess 下唯一实测生效的权限入口；
            // cwd 取插件包目录，app/entry 用 .. 相对路径，避免父目录空格进入 flags。
            buildEnv: (spec) => {
              const info = deps.appInfo()
              return buildPluginPermissionEnv({
                pluginDir: spec.packageDir,
                dataDir: spec.dataDir,
                cwd: dirname(spec.entry),
                permissions: spec.permissions ?? {},
                extraReadDirs: [dirname(spec.entry), info.resourcesPath, dirname(info.resourcesPath), info.appPath]
              })
            },
            logger: pluginLogger
          })

          // C2：上次进程若在安装/更新中崩溃，先收尾事务（标 broken / 清半装目录），再启动插件。
          try {
            const recovered = recoverInterruptedInstalls(dataDir)
            if (recovered.recovered.length) {
              pluginLogger(`[plugin:host] 已收尾 ${recovered.recovered.length} 个中断的安装事务：${recovered.recovered.join(',')}`)
            }
          } catch (e) {
            // 恢复是辅助路径：失败只记日志，不能让插件子系统整体进入零插件模式
            pluginLogger(`[plugin:host] 安装事务恢复失败（继续启动）：${(e as Error)?.message ?? e}`)
          }
          // 安装器写入 plugin-install-state.json 后，启动启用中的隔离插件。
          // 必须走 startInstalledRecord：否则启动失败/成功不会落 broken/installed，
          // 与手动启动的语义分叉（审查 F1）。
          for (const [pluginId, record] of Object.entries(readInstallState(dataDir).plugins)) {
            if (record.enabled === false || !record.packageDir) continue
            const entry =
              record.entry ??
              join(dataDir, 'plugin-runtime', deps.appInfo().version, 'pluginProcessChild.js')
            if (!existsSync(entry)) {
              pluginLogger(`[plugin:${pluginId}] 隔离入口不存在，跳过：${entry}`)
              try {
                markPluginRuntimeStatus(dataDir, pluginId, 'broken', '隔离入口不存在')
              } catch (e) {
                pluginLogger(`[plugin:${pluginId}] 记录 broken 失败：${(e as Error)?.message ?? e}`)
              }
              continue
            }
            try {
              await startInstalledRecord({ ...record, id: pluginId, entry })
            } catch (e) {
              pluginLogger(`[plugin:${pluginId}] 隔离启动失败：${(e as Error)?.message ?? e}`)
            }
          }
        }
        const reg = new PluginRegistry({
          persistedEnabled: await stateStore.load(),
          hostServices: availableServices(serviceFactories),
          hostVersion: deps.appInfo().version
        })

        const discovered = discoverPlugins({
          root: join(deps.resourcesRoot(), 'plugins'),
          entries: PLUGIN_MAIN_ENTRIES,
          logger: pluginLogger
        })

        let registered = 0
        for (const item of discovered) {
          if (!item.manifest) {
            // 清单缺失/坏 JSON 也要在 plugin:list 里可见，否则用户看到的是「装了但什么也没发生」
            reg.addFailed(
              item.id,
              {
                code:
                  item.loadError === 'MANIFEST_MISSING'
                    ? 'PLUGIN_MANIFEST_MISSING'
                    : 'PLUGIN_MANIFEST_INVALID',
                stage: 'manifest',
                message:
                  item.loadError === 'MANIFEST_MISSING'
                    ? '缺少 plugin.json'
                    : `plugin.json 解析失败：${item.loadError}`
              },
              { dir: item.dir, source: item.source }
            )
            continue
          }
          try {
            reg.register({
              dir: item.dir,
              entryId: item.id,
              source: item.source,
              manifest: item.manifest,
              loadMain: item.loadMain
            })
            registered += 1
          } catch (e) {
            const err = e as { code?: string; field?: string; message?: string }
            reg.addFailed(
              item.id,
              {
                code: typeof err.code === 'string' ? err.code : 'PLUGIN_REGISTER_FAILED',
                stage: 'manifest',
                field: err.field,
                message: err.message ?? String(e)
              },
              { dir: item.dir, source: item.source }
            )
            pluginLogger(`[plugin:${item.id}] 注册失败：${err.message ?? String(e)}`)
          }
        }

        // 授权必须随 manifest 收窄：新 grant = 旧 grant ∩ 新 manifest；
        // 插件升级新增的权限不会继承，必须重新授权。交集为空则撤销，
        // 避免留下「已授权但权限为空」的静默空 grant（UI 误显示已授权）。
        for (const record of reg.list()) {
          const existing = permissionStore.get(record.manifest.id)
          if (existing) {
            applyPermissionUpdate(
              permissionStore,
              record.manifest.id,
              existing.permissions,
              record.manifest.permissions ?? {}
            )
          }
        }

        const info = deps.appInfo()
        const pluginHost = new PluginHost({
          registry: reg,
          ipc: deps.ipc as never,
          hostVersion: info.version,
          dataDir,
          // 宿主路径必须显式传：插件据此解析 collector / pdfjs / 便携 node
          paths: {
            appPath: info.appPath,
            resourcesPath: info.resourcesPath,
            isPackaged: info.isPackaged,
            nodePath: deps.nodePath()
          },
          // 系统从睡眠恢复：广播给插件（热点采集立即补一轮等）
          hostEvents: { onResume: deps.subscribeResume },
          services: serviceFactories,
          // work 激活要 spawn 便携 node + 建库/迁移，5s 在慢机上会误判超时（审查 P1-4）
          activationTimeoutMs: 20000,
          logger: pluginLogger,
          onStatusChange: () => broadcastStatus()
        })

        registry = reg
        host = pluginHost
        registerHostIpc(stateStore)

        await pluginHost.activateAll()
        broadcastStatus()

        const activated = statuses().filter((s) => s.state === 'activated').length
        pluginLogger(
          `[plugin] 就绪：登记 ${registered}/${Object.keys(PLUGIN_MAIN_ENTRIES).length}，激活 ${activated}`
        )
      } catch (e) {
        // 插件子系统整体失败 → 宿主以「零插件模式」继续运行（PLAN-4.0 验收标准 1）
        // 用 console.error 保留 stack/details（index 传入的 logger 只是 console.log）
        console.error('[plugin] 初始化失败（宿主继续运行，零插件模式）：', e)
      }
    },

    statuses,

    retryFailedPlugins,

    isEnabled(id) {
      return registry?.isEnabled(id) ?? false
    },

    pluginDbFor(id) {
      if (!dbService) return null
      return dbService.forPlugin({ id, dir: join(deps.resourcesRoot(), 'plugins', id) })
    },

    async disposeHost() {
      for (const id of [...runLocks.keys()]) clearRunLock(id)
      await isolationManager?.stopAll()
      await host?.disposeAll()
    },

    async flushConfig() {
      await configStore?.flush()
    },

    async disposeDb() {
      await dbService?.disposeAll()
    },

    isolationEnabled() {
      // B1：只暴露开关；真正的第三方 supervisor 在 B2/B3 接入。默认 off 保证 4.3 行为不变。
      return isPluginIsolationEnabled(process.env, deps.appInfo().version)
    },

    checkPermission(pluginId: string, action: PermissionAction) {
      if (!permissionBroker) return { allowed: false, reason: '权限服务未初始化' }
      return permissionBroker.check(pluginId, action)
    },

    permissionGrants,

    callPluginService(pluginId, service, method, args) {
      if (!serviceBridge) return Promise.reject(new Error('服务桥未初始化'))
      return serviceBridge.call(pluginId, service, method, args)
    },

    async installFromPackage(input) {
      const dataDir = deps.dataDir()
      const keyring = loadInstallKeyring(dataDir)
      const inspected = inspectPluginPackage({
        packageFile: input.packageFile,
        keyring,
        allowSelfSigned: input.allowSelfSigned,
        dataDir
      })
      if (!inspected.ok) return { ok: false, code: inspected.code, message: inspected.message }
      const targetId = inspected.id
      const targetWasRunning =
        Boolean(isolationManager?.statuses().find((status) => status.pluginId === targetId))
      const targetRecordBefore = readInstallState(dataDir).plugins[targetId]
      if (targetWasRunning) {
        try {
          await isolationManager?.stop(targetId)
        } catch (e) {
          pluginLogger(`[plugin:${targetId}] 安装前停止失败（继续安装）：${(e as Error)?.message ?? e}`)
        }
      }
      await dbService?.disposeFor(targetId)
      const result = installPluginPackage({
        dataDir,
        packageFile: input.packageFile,
        keyring,
        allowSelfSigned: input.allowSelfSigned,
        tofuFingerprint: input.tofuFingerprint,
        expectedSha256: input.expectedSha256,
        stagingChildSource: deps.pluginChildEntry?.(),
        hostChildEntry: deps.pluginChildEntry?.(),
        hostVersion: deps.appInfo().version
      })
      if (!result.ok) {
        if (targetWasRunning && targetRecordBefore) {
          await startInstalledRecord(targetRecordBefore).catch((e) => {
            pluginLogger(`[plugin:${targetId}] 安装失败后恢复启动失败：${(e as Error)?.message ?? e}`)
          })
        }
        return { ok: false, code: result.code, message: result.message }
      }
      try {
        await startInstalledRecord(result.record)
      } catch (e) {
        pluginLogger(`[plugin:${result.record.id}] 安装后启动失败：${(e as Error)?.message ?? e}`)
      }
      return { ok: true, record: result.record, updated: result.updated }
    },

    async rollbackInstalled(pluginId) {
      const preview = previewRollback(deps.dataDir(), pluginId)
      if (!preview.ok) return { ok: false, code: preview.code, message: preview.message }
      let stopped = false
      try {
        await isolationManager?.stop(pluginId)
        await dbService?.disposeFor(pluginId)
        stopped = true
        const result = rollbackInstalledPlugin(deps.dataDir(), pluginId)
        if (!result.ok) {
          if (stopped) {
            await startInstalledRecord(preview.record).catch((e) => {
              pluginLogger(`[plugin:${pluginId}] 回滚失败后恢复启动失败：${(e as Error)?.message ?? e}`)
            })
          }
          return { ok: false, code: result.code, message: result.message }
        }
        try {
          await startInstalledRecord(result.record)
        } catch (e) {
          pluginLogger(`[plugin:${pluginId}] 回滚后启动失败：${(e as Error)?.message ?? e}`)
        }
        return { ok: true }
      } catch (e) {
        if (stopped) {
          await startInstalledRecord(preview.record).catch((restartError) => {
            pluginLogger(`[plugin:${pluginId}] 回滚异常后恢复启动失败：${(restartError as Error)?.message ?? restartError}`)
          })
        }
        return {
          ok: false,
          code: errorCodeOf(e) ?? 'PLUGIN_OPERATION_FAILED',
          message: (e as Error)?.message ?? '回滚失败'
        }
      }
    },

    async uninstallInstalled(pluginId, keepData = true) {
      await isolationManager?.stop(pluginId)
      await dbService?.disposeFor(pluginId)
      const result = uninstallInstalledPlugin(deps.dataDir(), pluginId, keepData)
      if (result.ok) permissionStore?.revoke(pluginId)
      return result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message }
    },

    installedPlugins() {
      return normalizeInstallStateForUi(readInstallState(deps.dataDir()))
    },

    startIsolatedPlugin(spec) {
      if (!isolationManager) {
        return Promise.reject(
          Object.assign(new Error('隔离未启用或未注入 utilityProcess'), { code: 'PLUGIN_OPERATION_FAILED' })
        )
      }
      return isolationManager.start(spec)
    },

    stopIsolatedPlugin(pluginId) {
      cancelOpenClawStreams(pluginId)
      return isolationManager?.stop(pluginId) ?? Promise.resolve()
    },

    isolatedStatuses() {
      return isolationManager?.statuses() ?? []
    },

    invokeIsolated(pluginId, method, payload) {
      if (!isolationManager) {
        return Promise.reject(
          Object.assign(new Error('隔离未启用或未注入 utilityProcess'), { code: 'PLUGIN_OPERATION_FAILED' })
        )
      }
      return isolationManager.invoke(pluginId, method, payload)
    },

    contributions() {
      return contributionsSnapshot()
    },

    devMode() {
      return resolveDevMode({ isPackaged: deps.appInfo().isPackaged, env: process.env })
    }
  }
}

