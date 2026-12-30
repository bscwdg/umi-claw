import { HOST_IPC } from '../shared/hostIpc'
import { PLUGIN_IPC } from '../shared/pluginIpc'
import { AGENTS_CHAT_EVENTS, AGENTS_IPC, AGENTS_WORKFLOW_EVENTS } from '../shared/agentsIpc'
import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { TerminalRuntime } from '../../src/types/terminal'
import type { ChannelPluginKey, ChannelPluginPresence, ChannelStatus } from '../../src/types/channels'
import type { PluginStatus } from '../main/kernel'
import type {
  AgentConnectSaveResultView,
  AgentConnectLaunchResultView,
  AgentConnectOpenDirResultView,
  AcpHarnessInitResultView,
  AcpInstallResultView,
  AcpSetupResultView,
  AcpStatusView,
  AgentChannelView,
  AgentChannelsSetView,
  AgentAbortSessionResultView,
  AgentsChatEvent,
  AgentsChatSendInput,
  AgentsChatSendResultView,
  AgentAcpEnrollInput,
  AgentAcpEnrollResultView,
  AgentCollaborationInput,
  AgentCollaborationResultView,
  AgentCreateInput,
  AgentCreateResultView,
  AgentDeleteResultView,
  AgentRosterView,
  AgentSessionsView,
  AgentTeamCreateInput,
  AgentTeamCreateResultView,
  AgentUpdateInput,
  AgentUpdateResultView,
  WorkboardCardResultView,
  WorkboardCardView,
  WorkboardEnableResultView,
  WorkboardListView,
  WorkboardStatusView,
  WorkboardTaskCreateInput
} from '../main/agents/types'
import type {
  WorkflowEventView,
  WorkflowHistoryRequestView,
  WorkflowRouteStatusView,
  WorkflowSessionHistoryView
} from '../main/agents/workflow'
import type {
  VoiceAudioPayload,
  VoiceCatalogFile,
  VoiceCloneActivateInput,
  VoiceCloneRecord,
  VoiceReconcileItem,
  VoiceCloneSample,
  VoiceCloneTrainInput,
  VoiceCloneValidation,
  VoiceKeyKind,
  VoiceSettings,
  VoiceSettingsView,
  VoiceSpeakInput,
  VoiceSpeakResult,
  VoiceTranscribeInput,
  VoiceTranscribeResult,
  VoiceTestResult,
  VoiceUsageDay,
  VoiceOpenClawStatus,
  VoiceOpenClawTestResult
} from '../main/fish/voice/core/types'
import type {
  ExternalTtsDraftProbeInput,
  ExternalTtsProfilesQueryInput,
  ExternalTtsProfilesResult,
  ExternalTtsProbeResult,
  ExternalTtsServiceInput,
  ExternalTtsServiceView,
  ExternalTtsTestResult
} from '../main/fish/voice/external/types'
import type {
  CharacterEvent,
  CharacterInteractInput,
  CharacterResetOptions,
  CharacterSettings,
  CharacterSettingsPatch,
  CharacterState,
  CharacterStatus,
  CharacterVoiceTargetStatus
} from '../main/character/types'
import type { BootstrapReport } from '../main/character/bootstrap'
import type { CharacterChatStreamEvent } from '../main/character/chat'
import type { StickerImportResult, StickerRecord } from '../main/character/stickerStore'
import type { AppearancePackView, AppearanceSlot } from '../main/character/petAppearance'
import type {
  ActivePetPackView,
  PetPackImportResult,
  PetPackListView
} from '../main/character/petPack'
import type { UsageSummary } from '../main/character/usage'
import type { ContentOverview } from '../main/character/contentStore'
import type { ContentLibraryKind } from '../main/character/contentLibrary'
import type { ContentDeck } from '../main/character/contentEngine'
import type { BackupExportResult, BackupImportResult } from '../main/character/backupBundle'
import type {
  CharacterPackTarget,
  ImportPackResult,
  PackPreviewSummary,
  SnapshotCurrentResult
} from '../main/character/packBundle'
import type {
  DeviceBridgeDeviceView,
  DeviceBridgeStatus
} from '../main/device/bridgeConfig'

/**
 * 模型用量观测视图（PLAN-5.0 Phase 2.6）。与主进程 services/sessionUsage 的 summary 同形，
 * 在 preload 侧独立声明（type-only），避免渲染端经 contextBridge 产生跨边界值依赖。
 *
 * 口径：按调用累加（input + cacheRead + output），不是会话累计、不是账单。
 * 分桶：同日窗口按小时（本地时段），跨日窗口按自然日；一次返回 model/plugin 两个维度，
 * 渲染端切换维度/模型不再发 IPC（只有换时间窗或刷新才取数）。
 */
export interface SessionUsageSummaryView {
  /** 实际窗口（本地毫秒）；startMs 含、endMs 含 */
  window: { startMs: number; endMs: number; days: number; maxDays: number }
  /** 分桶粒度：同一自然日内 hour，跨日 day */
  bucket: 'hour' | 'day'
  /** 连续桶键（升序）：day 为 YYYY-MM-DD；hour 为 YYYY-MM-DDTHH（本地时段，便于 key 排序） */
  bucketKeys: string[]
  segmentsByModel: string[]
  segmentsByPlugin: string[]
  buckets: Array<{
    dim: 'model' | 'plugin'
    bucketKey: string
    segment: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
    callCount: number
    sessionCount: number
  }>
  totals: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
    callCount: number
    sessionCount: number
  }
  models: string[]
  fetchedAt: number
  stale: boolean
}
console.log('✅ preload loaded')

// ── work 域信封解包：IPC 返回 {ok,data} / {ok,error} ────────────────────────
// 失败抛带 code/details 的错误，渲染端按 err.code 分支（不读 message）。
class WorkError extends Error {
  code: string
  details?: unknown
  /** 主进程给这次失败分配的追踪号（H1；旧主进程无此字段时为 undefined） */
  traceId?: string
  /** 失败信封 details 里带的 runId（有则带，便于和流式输出/日志对号） */
  runId?: string
  constructor(code: string, message: string, details?: unknown, traceId?: string, runId?: string) {
    super(message)
    this.name = 'WorkError'
    this.code = code
    this.details = details
    this.traceId = traceId
    this.runId = runId
  }
}

/** 最近一次 IPC 失败的诊断信息（宿主壳「复制诊断信息」按钮的数据源；只驻内存，不落盘） */
export interface IpcFailure {
  channel: string
  code: string
  message: string
  traceId?: string
  runId?: string
  /** 失败时刻（渲染端时钟；复制诊断信息里的「时间」） */
  at: number
}

let lastIpcFailure: IpcFailure | null = null
const ipcFailureListeners = new Set<(failure: IpcFailure) => void>()

/** 从任意 details 里取 runId：只认字符串，其它形态一概不暴露 */
function readRunId(details: unknown): string | undefined {
  if (!details || typeof details !== 'object') return undefined
  const runId = (details as { runId?: unknown }).runId
  return typeof runId === 'string' && runId ? runId : undefined
}

/**
 * 记录一次 IPC 失败并通知订阅者。
 *
 * 为什么在 call() 里记：所有按信封通信的通道（work/marketing/fish/character/plugin:*）
 * 都从这一个函数返回，用户最后看到的错误条内容与 preload 实际收到的一致；
 * 订阅者在渲染端挂一个全局错误条即可，不用每个 catch 各记一次。
 */
function rememberIpcFailure(failure: IpcFailure): void {
  lastIpcFailure = failure
  for (const listener of ipcFailureListeners) {
    try {
      listener(failure)
    } catch {
      // 订阅者异常不能影响 IPC 调用本身
    }
  }
}

async function call<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const res = await ipcRenderer.invoke(channel, ...args)
  if (res && res.ok) return res.data as T
  const error = res?.error as
    | { code?: unknown; message?: unknown; details?: unknown; traceId?: unknown }
    | undefined
  const failure: IpcFailure = {
    channel,
    code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
    message: typeof error?.message === 'string' && error.message ? error.message : `IPC ${channel} 失败`,
    traceId: typeof error?.traceId === 'string' && error.traceId ? error.traceId : undefined,
    runId: readRunId(error?.details),
    at: Date.now()
  }
  rememberIpcFailure(failure)
  throw new WorkError(failure.code, failure.message, error?.details, failure.traceId, failure.runId)
}

// 完整类型化的 API
/** 用户协议状态（与 main 侧 ConsentStatus 同形） */
export interface ConsentStatus {
  consent: boolean
  consentAt: number | null
  revokedAt: number | null
}

const api = {
  // 窗口控制
  window: {
    minimize: () => ipcRenderer.invoke(HOST_IPC.windowMinimize),
    maximize: () => ipcRenderer.invoke(HOST_IPC.windowMaximize),
    close: () => ipcRenderer.invoke(HOST_IPC.windowClose),
    onCloseRequest: (cb: () => void) => {
      const handler = () => cb()
      ipcRenderer.on('window:close-request', handler)
      return () => ipcRenderer.off('window:close-request', handler)
    },
    resolveClose: (action: 'tray' | 'exit', remember?: boolean) =>
      ipcRenderer.invoke(HOST_IPC.windowCloseResolve, { action, remember }),
    cancelClose: () => ipcRenderer.invoke(HOST_IPC.windowCloseCancel)
  },

  // OpenClaw 进程管理
  claw: {
    start: () => ipcRenderer.invoke(HOST_IPC.clawStart),
    stop: () => ipcRenderer.invoke(HOST_IPC.clawStop),
    restart: () => ipcRenderer.invoke(HOST_IPC.clawRestart),
    status: () => ipcRenderer.invoke(HOST_IPC.clawStatus),
    waitReady: (timeoutMs?: number) => ipcRenderer.invoke(HOST_IPC.clawWaitReady, timeoutMs),
    openWeb: () => ipcRenderer.invoke(HOST_IPC.clawOpenWeb),
    onLog: (cb: (data: { line: string; type: string; time: number }) => void) => {
      const handler = (_: unknown, data: any) => cb(data)
      ipcRenderer.on(HOST_IPC.clawLog, handler)
      return () => ipcRenderer.off(HOST_IPC.clawLog, handler)
    },
    onStatusChange: (cb: (data: { running: boolean; port?: number; maintenance?: boolean }) => void) => {
      const handler = (_: unknown, data: any) => cb(data)
      ipcRenderer.on(HOST_IPC.clawStatusChange, handler)
      return () => ipcRenderer.off(HOST_IPC.clawStatusChange, handler)
    },
    getToken: () => ipcRenderer.invoke(HOST_IPC.clawGetToken)
  },

  // 配置
  config: {
    get: () => ipcRenderer.invoke(HOST_IPC.configGet),
    save: (config: any) => ipcRenderer.invoke(HOST_IPC.configSave, config),
    reset: () => ipcRenderer.invoke(HOST_IPC.configReset),
    getDataDir: () => ipcRenderer.invoke(HOST_IPC.configGetDataDir),
    openDataDir: () => ipcRenderer.invoke(HOST_IPC.configOpenDataDir),
    testConnection: (config) => ipcRenderer.invoke(HOST_IPC.testConnection, config),
    getPresetModels: (configName: string) =>
      ipcRenderer.invoke(HOST_IPC.configGetPresetModels, configName),
    refreshModelPresets: () => ipcRenderer.invoke(HOST_IPC.configRefreshModelPresets),
    getModelPresetsInfo: () => ipcRenderer.invoke(HOST_IPC.configGetModelPresetsInfo),
    // 5.0：数据目录查看 / 更改 / 重启应用。走 call() 解信封，失败抛 WorkError（带 code）
    getDataDirInfo: () =>
      call<{ current: string; override: string | null; overrideUnusable: string | null }>(
        HOST_IPC.configDataDirGet
      ),
    chooseDataDir: () =>
      call<{ dataDir: string; previous: string; requiresRestart: boolean } | null>(
        HOST_IPC.configDataDirChoose
      ),
    restartApp: () => call<{ restarted: boolean }>(HOST_IPC.configDataDirRestart)
  },

  // 运行指标（本地埋点：只读汇总 + 开关；不上传）
  telemetry: {
    summary: () => call<Record<string, unknown>>('telemetry:summary'),
    setEnabled: (enabled: boolean) => call<{ enabled: boolean }>('telemetry:config:set', enabled)
  },

  // 审批面：OpenClaw pending 列表 + allow-once/deny（不做永久放行）
  approvals: {
    list: () =>
      call<{ approvals: Array<{ id: string; kind: string; summary: string; createdAtMs: number | null; expiresAtMs: number | null; agent: string; session: string; toolName?: string; detail?: string; detailTruncated?: boolean }>; source?: string }>(
        'approvals:list'
      ),
    resolve: (id: string, decision: 'allow-once' | 'deny') => call<{ resolved: boolean }>('approvals:resolve', { id, decision }),
    status: () =>
      call<{ enabled: boolean; loadPathPresent: boolean; entryPresent: boolean; routeConnected: boolean; routeLastError: string; pending: number }>('approvals:status'),
    setGate: (enabled: boolean) => call<{ enabled: boolean }>('approvals:set-gate', { enabled }),
    /** 主进程推送当前 pending 数量（侧栏角标） */
    onPending: (cb: (payload: { count: number }) => void) => {
      const handler = (_: unknown, data: { count: number }) => cb(data)
      ipcRenderer.on('approvals:pending', handler)
      return () => ipcRenderer.off('approvals:pending', handler)
    },
    /** 点击系统通知 → 主进程要求打开审批弹窗定位对应条目（已过期兜底回退运行日志页） */
    onOpen: (cb: (payload: { id: string }) => void) => {
      const handler = (_: unknown, data: { id: string }) => cb(data)
      ipcRenderer.on('approvals:open', handler)
      return () => ipcRenderer.off('approvals:open', handler)
    }
  },
  // 模型用量观测（PLAN-5.0 Phase 2.6；只读本地 agent 库，缓存/单飞/降级在主进程）
  usage: {
    sessionsSummary: (params?: {
      days?: number
      startMs?: number
      endMs?: number
      /** 分桶粒度；缺省由主进程按窗口是否同一天推导 */
      bucket?: 'hour' | 'day'
      /** 仅统计该真实模型（留空 = 全部） */
      model?: string
      /** 可接受的主进程缓存年龄（毫秒，缺省 30 分钟） */
      maxAgeMs?: number
      /** true = 强制重新取数（忽略缓存） */
      refresh?: boolean
    }) => call<SessionUsageSummaryView>('usage:sessions:summary', params ?? {})
  },

  // 多 Agent 管理 / 协作工作台（P1a–P2）
  agents: {
    roster: () => call<AgentRosterView>(AGENTS_IPC.rosterList),
    updateCollaboration: (input: AgentCollaborationInput) =>
      call<AgentCollaborationResultView>(AGENTS_IPC.collaborationSet, input),
    setDefault: (agentId: string) =>
      call<AgentUpdateResultView>(AGENTS_IPC.defaultSet, agentId),
    update: (input: AgentUpdateInput) =>
      call<AgentUpdateResultView>(AGENTS_IPC.agentUpdate, input),
    create: (input: AgentCreateInput) =>
      call<AgentCreateResultView>(AGENTS_IPC.agentCreate, input),
    createTeam: (input: AgentTeamCreateInput) =>
      call<AgentTeamCreateResultView>(AGENTS_IPC.teamCreate, input),
    delete: (agentId: string) =>
      call<AgentDeleteResultView>(AGENTS_IPC.agentDelete, agentId),
    channels: {
      get: (agentId: string) =>
        call<AgentChannelView[]>(AGENTS_IPC.channelsGet, agentId),
      set: (agentId: string, channels: string[]) =>
        call<AgentChannelsSetView>(AGENTS_IPC.channelsSet, agentId, channels)
    },
    workboard: {
      status: () => call<WorkboardStatusView>(AGENTS_IPC.workboardStatus),
      list: () => call<WorkboardListView>(AGENTS_IPC.workboardList),
      show: (id: string) => call<WorkboardCardResultView>(AGENTS_IPC.workboardShow, id),
      enable: () => call<WorkboardEnableResultView>(AGENTS_IPC.workboardEnable),
      create: (input: WorkboardTaskCreateInput) =>
        call<WorkboardCardView>(AGENTS_IPC.workboardCreate, input)
    },
    chat: {
      send: (input: AgentsChatSendInput) =>
        call<AgentsChatSendResultView>(AGENTS_IPC.chatSend, input),
      cancel: (runId: string) =>
        call<{ cancelled: boolean }>(AGENTS_IPC.chatCancel, { runId }),
      onStream: (cb: (event: AgentsChatEvent) => void) => {
        const handler = (_event: unknown, data: AgentsChatEvent) => cb(data)
        ipcRenderer.on(AGENTS_CHAT_EVENTS.chunk, handler)
        ipcRenderer.on(AGENTS_CHAT_EVENTS.done, handler)
        ipcRenderer.on(AGENTS_CHAT_EVENTS.error, handler)
        return () => {
          ipcRenderer.off(AGENTS_CHAT_EVENTS.chunk, handler)
          ipcRenderer.off(AGENTS_CHAT_EVENTS.done, handler)
          ipcRenderer.off(AGENTS_CHAT_EVENTS.error, handler)
        }
      }
    },
    acp: {
      status: () => call<AcpStatusView>(AGENTS_IPC.acpStatus),
      setup: () => call<AcpSetupResultView>(AGENTS_IPC.acpSetup),
      initHarness: (agentId: string) =>
        call<AcpHarnessInitResultView>(AGENTS_IPC.acpHarnessInit, agentId),
      install: (agentId: string) =>
        call<AcpInstallResultView>(AGENTS_IPC.acpInstall, agentId),
      enroll: (input: AgentAcpEnrollInput) =>
        call<AgentAcpEnrollResultView>(AGENTS_IPC.acpEnroll, input),
      connect: {
        launchLogin: (agentId: string) =>
          call<AgentConnectLaunchResultView>(AGENTS_IPC.connectLaunchLogin, agentId),
        saveAuthConfig: (agentId: string, values: Record<string, string>, clearSaved?: boolean) =>
          call<AgentConnectSaveResultView>(AGENTS_IPC.connectSaveAuthConfig, {
            agentId,
            values,
            ...(clearSaved === true ? { clearSaved: true } : {})
          }),
        openConfigDir: (agentId: string) =>
          call<AgentConnectOpenDirResultView>(AGENTS_IPC.connectOpenConfigDir, agentId)
      }
    },
    workflow: {
      start: () => call<WorkflowRouteStatusView>(AGENTS_IPC.workflowStart),
      stop: () => call<WorkflowRouteStatusView>(AGENTS_IPC.workflowStop),
      status: () => call<WorkflowRouteStatusView>(AGENTS_IPC.workflowStatus),
      history: (input: WorkflowHistoryRequestView) =>
        call<WorkflowSessionHistoryView>(AGENTS_IPC.workflowHistory, input),
      onEvent: (cb: (event: WorkflowEventView) => void) => {
        const handler = (_event: unknown, data: WorkflowEventView) => cb(data)
        ipcRenderer.on(AGENTS_WORKFLOW_EVENTS.event, handler)
        return () => ipcRenderer.off(AGENTS_WORKFLOW_EVENTS.event, handler)
      }
    },
    sessions: () => call<AgentSessionsView>(AGENTS_IPC.sessionsList),
    abortSession: (sessionKey: string) =>
      call<AgentAbortSessionResultView>(AGENTS_IPC.sessionsAbort, sessionKey)
  },

  // 诊断包（一键导出脱敏 zip；includeLogs 默认 false，日志可能含会话/笔记正文）
  diagnostics: {
    exportBundle: (options?: { includeLogs?: boolean; runId?: string }) =>
      call<{
        zipPath: string
        entries: string[]
        bytes: number
        redactions: number
        logFiles: number
        auditLines: number
        includesTelemetry: boolean
        includesLogs: boolean
      } | null>('diagnostics:export', options ?? {}),
    // H1：最近一次 IPC 失败（宿主壳错误条的「复制诊断信息」按它拼内容）
    lastError: (): IpcFailure | null => lastIpcFailure,
    clearError: (): void => {
      lastIpcFailure = null
    },
    onError: (cb: (failure: IpcFailure) => void) => {
      ipcFailureListeners.add(cb)
      return () => {
        ipcFailureListeners.delete(cb)
      }
    }
  },

  // 环境
  env: {
    check: () => ipcRenderer.invoke(HOST_IPC.envCheck),
    init: (options?: any) => ipcRenderer.invoke(HOST_IPC.envInit, options),
    update: (options?: any) => ipcRenderer.invoke(HOST_IPC.envUpdate, options),
    checkLatest: (options?: any) => ipcRenderer.invoke(HOST_IPC.envCheckLatest, options),
    getInfo: () => ipcRenderer.invoke(HOST_IPC.envGetInfo),
    // 4.2 B2：便携 Node 写入探针/完整性结果（null = 尚未探过）
    runtimeProbe: () =>
      ipcRenderer.invoke(HOST_IPC.envRuntimeProbe) as Promise<
        | {
            ok: boolean
            reason:
              | 'ok'
              | 'probe-failed'
              | 'timeout'
              | 'low-integrity'
              | 'integrity-check-failed'
            detail?: string
            at: number
          }
        | null
      >,
    getNodeVersions: (options?: any) => ipcRenderer.invoke(HOST_IPC.envNodeVersions, options),
    updateNode: (options?: any) => ipcRenderer.invoke(HOST_IPC.envUpdateNode, options),
    onProgress: (cb: (progress: any) => void) => {
      const handler = (_: unknown, data: any) => cb(data)
      ipcRenderer.on(HOST_IPC.envProgress, handler)
      return () => ipcRenderer.off(HOST_IPC.envProgress, handler)
    }
  },

  // 日志
  log: {
    getLogs: () => ipcRenderer.invoke(HOST_IPC.logGetLogs),
    clearLogs: () => ipcRenderer.invoke(HOST_IPC.logClearLogs)
  },

  // 技能
  skills: {
    list: () => ipcRenderer.invoke(HOST_IPC.skillsList),
    install: (id: string) => ipcRenderer.invoke(HOST_IPC.skillsInstall, id),
    uninstall: (id: string) => ipcRenderer.invoke(HOST_IPC.skillsUninstall, id),
    getInstalledSkills: () => ipcRenderer.invoke(HOST_IPC.skillsGetInstalledSkills),
    toggleSkillStatus: (id: string, enabled: boolean) =>
      ipcRenderer.invoke(HOST_IPC.skillsToggleSkillStatus, id, enabled),
    removeSkill: (id: string) => ipcRenderer.invoke(HOST_IPC.skillsRemoveSkill, id),
    importSkillZip: () => ipcRenderer.invoke(HOST_IPC.skillsImportSkillZip),
    probeRemote: () => ipcRenderer.invoke(HOST_IPC.skillsProbeRemote),
    installSkills: (ids: string[]) => ipcRenderer.invoke(HOST_IPC.skillsInstallSkills, ids),
    applyUpdates: (ids: string[]) => ipcRenderer.invoke(HOST_IPC.skillsApplyUpdates, ids),
    getPendingUpdates: () => ipcRenderer.invoke(HOST_IPC.skillsGetPendingUpdates)
  },

  // 工具
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke(HOST_IPC.shellOpenExternal, url)
  },

  // 应用信息
  app: {
    getVersion: () => ipcRenderer.invoke(HOST_IPC.appGetVersion),
    /** 渲染端订阅完成：主进程重放启动早期点击通知丢失的 approvals:open */
    rendererReady: () => ipcRenderer.send('app:renderer:ready'),
    /** 上报当前路由：主进程据此在「聚焦且停在 /logs」时不弹审批通知 */
    reportRoute: (path: string) => ipcRenderer.send('app:route:changed', path),
    /** 渲染端诊断（开发态排查：onMounted 阶段/异常、approvals:open 是否收到） */
    diag: (message: string) => ipcRenderer.send('app:renderer:diag', message)
  },

  dialog: {
    showMessage: (options: any) => ipcRenderer.invoke(HOST_IPC.dialogShowMessage, options)
  },

  // 用户协议（宿主单源）：与 work 插件启停解耦，work 停用也能读写。
  // 走 call()：与其它通道一致——成功解包成 data，失败抛 WorkError（带 code）。
  consent: {
    status: () => call<ConsentStatus>('consent:status'),
    grant: () => call<{ consent: true; consentAt: number }>('consent:grant'),
    revoke: () => call<{ consent: false }>('consent:revoke')
  },

  // 渠道
  channels: {
    isPluginInstalled: (pluginId: string) =>
      ipcRenderer.invoke(HOST_IPC.channelsIsPluginInstalled, pluginId),
    installPlugin: (pluginPkg: string) =>
      ipcRenderer.invoke(HOST_IPC.channelsInstallPlugin, pluginPkg),
    // QQ 扫码登录前置：装缺失插件 + 启用 openclaw-qqbot（否则 channels login 会当成未安装）
    prepareQQBotLogin: (): Promise<{
      success: boolean
      installed: boolean
      enabled: boolean
      error?: string
    }> => ipcRenderer.invoke(HOST_IPC.channelsPrepareQQBotLogin),
    getStatuses: (): Promise<ChannelStatus[]> => ipcRenderer.invoke(HOST_IPC.channelsGetStatuses),
    // 通用安装/重装：缺失就装、装了没启用就启用（所有渠道插件共用）
    ensurePlugin: (
      key: ChannelPluginKey,
      force = false
    ): Promise<{
      success: boolean
      key: string
      installed: boolean
      installedNow: boolean
      enabled: boolean
      error?: string
    }> => ipcRenderer.invoke(HOST_IPC.channelsEnsurePlugin, key, force),
    // 全部渠道插件安装态（渠道页/Setup 一次取完）
    getPluginPresence: (): Promise<ChannelPluginPresence[]> =>
      ipcRenderer.invoke(HOST_IPC.channelsGetPluginPresence)
  },

  // 终端
  terminal: {
    runCommand: (args: string[], runtime?: TerminalRuntime) =>
      ipcRenderer.invoke(HOST_IPC.termRun, args, runtime),
    startPty: (args: string[], cols: number, rows: number, runtime?: TerminalRuntime) =>
      ipcRenderer.invoke(HOST_IPC.termPtyStart, args, cols, rows, runtime),
    inputPty: (sid: string, data: string) => ipcRenderer.invoke(HOST_IPC.termPtyInput, sid, data),
    resizePty: (sid: string, cols: number, rows: number) =>
      ipcRenderer.invoke(HOST_IPC.termPtyResize, sid, cols, rows),
    stopPty: (sid: string) => ipcRenderer.invoke(HOST_IPC.termPtyStop, sid),
    onPtyChunk: (callback: any) => ipcRenderer.on(HOST_IPC.termPtyChunk, (_, data) => callback(data)),
    onPtyExit: (callback: any) => ipcRenderer.on(HOST_IPC.termPtyExit, (_, data) => callback(data)),
    removeListeners: () => {
      ipcRenderer.removeAllListeners(HOST_IPC.termPtyChunk)
      ipcRenderer.removeAllListeners(HOST_IPC.termPtyExit)
    }
  },

  // Obsidian 知识库
  marketing: {
    system: {
      dbStatus: (options?: { initialize?: boolean }) =>
        ipcRenderer.invoke('marketing:system:dbStatus', options),
      ping: () => ipcRenderer.invoke('marketing:system:ping'),
      metaGet: (key: string) => ipcRenderer.invoke('marketing:system:metaGet', key),
      metaSet: (key: string, value: string | null) =>
        ipcRenderer.invoke('marketing:system:metaSet', key, value)
    },
    project: {
      list: () => ipcRenderer.invoke('marketing:project:list'),
      get: (projectId: string) => ipcRenderer.invoke('marketing:project:get', projectId),
      create: (input: { name: string; industry?: string | null; description?: string | null }) =>
        ipcRenderer.invoke('marketing:project:create', input),
      update: (
        projectId: string,
        patch: { name?: string; industry?: string | null; description?: string | null }
      ) => ipcRenderer.invoke('marketing:project:update', projectId, patch),
      delete: (projectId: string) => ipcRenderer.invoke('marketing:project:delete', projectId)
    },
    context: {
      getCurrentProject: () => ipcRenderer.invoke('marketing:context:getCurrentProject'),
      setCurrentProject: (projectId: string | null) =>
        ipcRenderer.invoke('marketing:context:setCurrentProject', projectId)
    },
    // Commit 04：Business 与 Project 1:1（无 list/create）；Watchlist 只做手工增删（**不采集**）
    business: {
      get: (projectId: string) => ipcRenderer.invoke('marketing:business:get', projectId),
      upsert: (projectId: string, data: Record<string, string | null>) =>
        ipcRenderer.invoke('marketing:business:upsert', projectId, data),
      delete: (projectId: string) => ipcRenderer.invoke('marketing:business:delete', projectId)
    },
    watchlist: {
      list: (projectId: string) => ipcRenderer.invoke('marketing:watchlist:list', projectId),
      add: (projectId: string, keyword: string, type?: string | null) =>
        ipcRenderer.invoke('marketing:watchlist:add', projectId, keyword, type),
      remove: (projectId: string, keyword: string) =>
        ipcRenderer.invoke('marketing:watchlist:remove', projectId, keyword),
      setEnabled: (projectId: string, keyword: string, enabled: boolean) =>
        ipcRenderer.invoke('marketing:watchlist:setEnabled', projectId, keyword, enabled)
    },
    // Commit 05a：知识库（导入时本地解析一次 → 文本入库、原文留 data/projects/<id>/）
    knowledge: {
      list: (projectId: string, options?: { limit?: number }) =>
        ipcRenderer.invoke('marketing:knowledge:list', projectId, options),
      get: (projectId: string, id: string) =>
        ipcRenderer.invoke('marketing:knowledge:get', projectId, id),
      create: (projectId: string, data: { title: string; type: string; content: string }) =>
        ipcRenderer.invoke('marketing:knowledge:create', projectId, data),
      update: (projectId: string, id: string, patch: { title?: string; content?: string }) =>
        ipcRenderer.invoke('marketing:knowledge:update', projectId, id, patch),
      delete: (projectId: string, id: string) =>
        ipcRenderer.invoke('marketing:knowledge:delete', projectId, id),
      search: (projectId: string, query: string, limit?: number) =>
        ipcRenderer.invoke('marketing:knowledge:search', projectId, query, limit),
      import: (
        projectId: string,
        input: { type: string; title?: string; text?: string; url?: string; filePath?: string }
      ) => ipcRenderer.invoke('marketing:knowledge:import', projectId, input),
      // 本地文件选择器（dialog 在主进程）；用户取消 → data.filePath = null，不是错误
      pickFile: (): Promise<{ ok: true; data: { filePath: string | null } } | { ok: false; error: { code: string; message: string; details?: unknown } }> =>
        ipcRenderer.invoke('marketing:knowledge:pickFile'),
      // 资料分析（phase 1）：分析结果存插件 KV；analyze 单篇、analyzeBatch 批量补跑
      analysisList: (projectId: string) => ipcRenderer.invoke('marketing:knowledge:analysis:list', projectId),
      analysisAnalyze: (projectId: string, id: string, options?: { force?: boolean }) =>
        ipcRenderer.invoke('marketing:knowledge:analysis:analyze', projectId, id, options),
      analysisAnalyzeBatch: (projectId: string) =>
        ipcRenderer.invoke('marketing:knowledge:analysis:batch', projectId),
      analysisPending: (projectId: string) =>
        ipcRenderer.invoke('marketing:knowledge:analysis:pending', projectId),
      priceCheck: (projectId: string, contentText: string) =>
        ipcRenderer.invoke('marketing:knowledge:priceCheck', projectId, contentText),
      // Commit 05b：扫描件/资料图 AI 识别兑底（**用户显式触发**；结果人工确认后才入库）。
      // 流式增量沿用 07 的事件名（marketing:gateway:chunk / done / error，streamId=taskId），
      // 复用 advisor 下面的 onChunk/onDone/onError 订阅（全局事件、按 streamId 归并，不另订一套）
      recognize: (
        projectId: string,
        input: { filePath: string; type?: string }
      ): Promise<{
        ok: true
        data: {
          taskId: string
          projectId: string
          kind: 'pdf' | 'image'
          suggestedTitle: string
          images: Array<{ page: number; width: number; height: number; bytes: number; downscaled: boolean }>
        }
      } | { ok: false; error: { code: string; message: string; details?: unknown } }> =>
        ipcRenderer.invoke('marketing:knowledge:recognize', projectId, input),
      // 停止识别；幂等（任务已结束时返回 aborted:false，不报错）。
      // 两路定位（05b 外部复审）：有 taskId 按 taskId；栅格化窗口里还没有 taskId 时按 projectId
      // 中止该商家在途任务（主进程 recognizer 的注册表覆盖整个生命周期）。
      abortRecognize: (taskId?: string | null, projectId?: string | null) =>
        ipcRenderer.invoke('marketing:knowledge:recognize:abort', taskId ?? null, projectId ?? null),
      // 人工确认后入库（硬规则 10：确认弹窗的「确认入库」是唯一写入路径）
      commitRecognized: (
        projectId: string,
        input: { filePath: string; type: string; title?: string | null; content: string }
      ): Promise<{
        ok: true
        data: Record<string, unknown>
      } | { ok: false; error: { code: string; message: string; details?: unknown } }> =>
        ipcRenderer.invoke('marketing:knowledge:commitRecognized', projectId, input)
    },
    // Commit 07：Gateway 只读面（硬规则 13：token 与 HTTP 调用只留主进程，渲染端只拿快照）
    // status      = 只读就绪快照（零 token；只发 GET /health + GET /v1/models）
    // ensureReady = 探活 → 按需自动拉起（复用 clawManager）→ 就绪轮询 → 同一快照
    gateway: {
      status: (): Promise<{
        ok: true
        data: {
          ready: boolean
          port: number
          baseUrl: string
          endpointsEnabled: boolean
          lastError: { code: string; message: string; details?: unknown } | null
        }
      } | { ok: false; error: { code: string; message: string; details?: unknown } }> =>
        ipcRenderer.invoke('marketing:gateway:status'),
      ensureReady: (): Promise<{
        ok: true
        data: {
          ready: boolean
          port: number
          baseUrl: string
          endpointsEnabled: boolean
          lastError: { code: string; message: string; details?: unknown } | null
        }
      } | { ok: false; error: { code: string; message: string; details?: unknown } }> =>
        ipcRenderer.invoke('marketing:gateway:ensureReady')
    },
    // Commit 08：AI Advisor（grounded 问答 + 扩词候选）
    // 流式增量走 07 定死的事件名（marketing:gateway:chunk / done / error，payload 带 streamId），
    // 面板按 streamId 归并自己的流；abort 会真断上游（07 已验证）。
    // 05b 的扫描件识别增量也走这三个事件（streamId=taskId），订阅只订一次。
    advisor: {
      ask: (input: { projectId: string; question: string; platform?: string | null; model?: string | null }) =>
        ipcRenderer.invoke('marketing:advisor:ask', input),
      // 停止生成；幂等（流已结束时返回 aborted:false，不报错）
      abort: (streamId: string) => ipcRenderer.invoke('marketing:advisor:abort', streamId),
      watchCandidates: (projectId: string, options?: { count?: number }) =>
        ipcRenderer.invoke('marketing:advisor:watchCandidates', projectId, options),
      onChunk: (cb: (payload: { streamId: string; index: number; delta: string }) => void) => {
        const handler = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('marketing:gateway:chunk', handler)
        return () => ipcRenderer.off('marketing:gateway:chunk', handler)
      },
      onDone: (
        cb: (payload: {
          streamId: string
          chunks: number
          text: string | null
          aborted: boolean
          /** shooting_script：版本 JSON 的可读渲染文本（其它流为 null） */
          deliverable?: string | null
        }) => void
      ) => {
        const handler = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('marketing:gateway:done', handler)
        return () => ipcRenderer.off('marketing:gateway:done', handler)
      },
      onError: (cb: (payload: { streamId: string; error: { code: string; message: string; details?: unknown } }) => void) => {
        const handler = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('marketing:gateway:error', handler)
        return () => ipcRenderer.off('marketing:gateway:error', handler)
      }
    },
    // Commit 09：Content Center（一次生成 3 版供选 → 编辑 → 版本 → 人工审核/发布标记）。
    // 流式增量同样走 07 事件名（streamId=`<genTaskId>-<角度key>`），订阅复用 advisor 的
    // onChunk/onDone/onError（全局事件按 streamId 归并，三路不串台）。
    content: {
      list: (projectId: string, options?: { status?: string | null; platform?: string | null; limit?: number }) =>
        ipcRenderer.invoke('marketing:content:list', projectId, options),
      get: (projectId: string, id: string) => ipcRenderer.invoke('marketing:content:get', projectId, id),
      create: (
        projectId: string,
        data: { contentType?: string; title?: string | null; platform?: string | null; topic?: string | null; content?: string | null; scene?: string | null; materials?: string | null; sourceTopicId?: string | null }
      ) => ipcRenderer.invoke('marketing:content:create', projectId, data),
      update: (
        projectId: string,
        id: string,
        patch: {
          title?: string | null
          platform?: string | null
          topic?: string | null
          content?: string | null
          status?: string
          published_at?: number | null
          effect_note?: string | null
          /** 口吻/场景（marketing/share/announcement/knowledge） */
          scene?: string
          /** 非营销场景的素材/要点 */
          materials?: string | null
        }
      ) => ipcRenderer.invoke('marketing:content:update', projectId, id, patch),
      // §五 扩面：delete（幂等；版本随 FK 级联清）
      delete: (projectId: string, id: string) => ipcRenderer.invoke('marketing:content:delete', projectId, id),
      // 一次生成 3 版供选（三路并行流式；硬规则 10：产出一律人工采纳，永不自动发）
      generate: (
        projectId: string,
        spec: { contentId?: string | null; allowMissingDraft?: boolean; contentType?: string; businessLine?: string | null; platform: string; topic?: string | null; title?: string | null; customer?: string | null; scene?: string | null; materials?: string | null; sourceTopicId?: string | null; query?: string | null; previousDraft?: string | null; feedback?: string | null }
      ) => ipcRenderer.invoke('marketing:content:generate', projectId, spec),
      // 停止生成：两路定位（同 05b 口径）；幂等
      abortGenerate: (genTaskId?: string | null, projectId?: string | null) =>
        ipcRenderer.invoke('marketing:content:generate:abort', genTaskId ?? null, projectId ?? null),
      saveVersion: (
        projectId: string,
        id: string,
        input: { content: string; source?: string; prompt?: string | null },
        options?: { activate?: boolean }
      ) => ipcRenderer.invoke('marketing:content:saveVersion', projectId, id, input, options),
      // §五 扩面：版本清单（历史面板）
      versions: (projectId: string, id: string) => ipcRenderer.invoke('marketing:content:versions', projectId, id),
      // F1：生成任务记录（落库/续跑地基）。list 按 Project 新→旧并带步骤。
      // get/cancel 等 M3a 真接了「续跑」再加：现在留着会让人以为 cancel 能中止真实 SSE（它不能）。
      // 注意：这条通道不在 content.ts 里，故不影响「content.ts 仍是 9 通道」的既有契约。
      runs: {
        list: (projectId: string, options?: { status?: string | null; limit?: number }) =>
          ipcRenderer.invoke('marketing:content:run:list', projectId, options)
      },
      // M3a：配图（L1 真出图 / L3 提示词卡；assetRead 把本地图片读成 dataURL）
      images: {
        generate: (
          projectId: string,
          payload: {
            runId: string
            prompts: string[]
            count: number
            size?: '2K' | '3K'
            /** raw=用户描述（主进程追加比例/构图句）；final=生图确认页里最终提示词（原样发送） */
            promptMode?: 'raw' | 'final'
            /** 逐页参考图（data URL，与 prompts 对齐；有值时走图生图） */
            references?: string[][]
            /** 归属内容：生成成功后主进程把资产索引到这条内容下 */
            contentId?: string | null
          }
        ) => ipcRenderer.invoke('marketing:content:images:generate', projectId, payload),
        assetRead: (runId: string, relPath: string) =>
          ipcRenderer.invoke('marketing:content:images:asset:read', runId, relPath),
        // M3c-1：某条内容的历史配图（刷新/重开后回显）
        list: (projectId: string, contentId: string) =>
          ipcRenderer.invoke('marketing:content:images:list', projectId, contentId),
        // M3a：Key 设置入口（只回来源，不回 Key 本体）
        keyStatus: () => ipcRenderer.invoke('marketing:content:images:key:status'),
        keySet: (value: string) => ipcRenderer.invoke('marketing:content:images:key:set', value),
        keyClear: () => ipcRenderer.invoke('marketing:content:images:key:clear'),
        // P1：本地风格库（从参考图学到）+ 从参考图学风格
        styles: {
          list: () => ipcRenderer.invoke('marketing:content:images:styles:list'),
          save: (style: unknown) => ipcRenderer.invoke('marketing:content:images:styles:save', { style }),
          remove: (id: string) => ipcRenderer.invoke('marketing:content:images:styles:remove', id),
          learn: (projectId: string, images: string[]) =>
            ipcRenderer.invoke('marketing:content:images:styles:learn', projectId, { images }),
          // P2：账号级默认风格锁定（按 project）
          getLock: (projectId: string) =>
            ipcRenderer.invoke('marketing:content:images:styles:lock:get', projectId),
          setLock: (projectId: string, styleId: string | null) =>
            ipcRenderer.invoke('marketing:content:images:styles:lock:set', projectId, { styleId })
        },
        // P1：AI 按文案出方案（失败时渲染端回落本地 3 套）
        planSuggest: (
          projectId: string,
          input: {
            topic?: string | null
            title?: string | null
            content?: string | null
            count: number
            styles: Array<{ id: string; name: string; tagline: string }>
            roles: Array<{ id: string; name: string; hint: string }>
          }
        ) => ipcRenderer.invoke('marketing:content:images:plan:suggest', projectId, input),
        // P2：生成后质检评分（advisory）
        quality: (projectId: string, input: { images: string[]; brief?: string | null }) =>
          ipcRenderer.invoke('marketing:content:images:quality', projectId, input),
        // P2：批量导出发布包（图片 + 文案 + manifest）
        exportPackage: (
          projectId: string,
          input: {
            contentId: string
            runId: string
            images: Array<{ assetRel: string; promptIndex?: number }>
            title?: string | null
            content?: string | null
            platform?: string | null
            tags?: string | null
          }
        ) => ipcRenderer.invoke('marketing:content:images:export', projectId, input)
      }
    },
    // Commit 11：热点雷达。list 打开页看时间差决定是否立即采集（force 强制）；
    // Commit 12：score 懒评分（v1.34 默认只评平台名次前 5；force=重新分析前 5，topicId=单条分析）。
    // v1.34：settings 采集排班（间隔 1–6 小时 + 休眠窗），保存后下次 tick 生效、无需重启。
    hot: {
      list: (projectId: string, options?: { platform?: string | null; force?: boolean; skipCollect?: boolean; windowHours?: number }) =>
        ipcRenderer.invoke('marketing:hot:list', projectId, options),
      get: (topicId: string) => ipcRenderer.invoke('marketing:hot:get', topicId),
      refresh: () => ipcRenderer.invoke('marketing:hot:refresh'),
      score: (
        projectId: string,
        platform: string,
        options?: { force?: boolean; limit?: number; topicId?: string | null }
      ) => ipcRenderer.invoke('marketing:hot:score', projectId, platform, options),
      settings: () => ipcRenderer.invoke('marketing:hot:settings:get'),
      saveSettings: (input: { intervalHours: number; sleepStart: string | null; sleepEnd: string | null }) =>
        ipcRenderer.invoke('marketing:hot:settings:save', input)
    },
    // 提示词管理（二期 2a）：覆盖版本 + 编辑锁。PIN 只作为写操作入参，桥里不缓存、不回显。
    prompt: {
      list: () => ipcRenderer.invoke('marketing:prompt:list'),
      get: (id: string) => ipcRenderer.invoke('marketing:prompt:get', id),
      save: (id: string, input: { mode: 'append' | 'full'; body: string; pin?: string | null; origin?: 'user' | 'ai' }) =>
        ipcRenderer.invoke('marketing:prompt:save', id, input),
      rollback: (id: string, input: { version: number; pin?: string | null }) =>
        ipcRenderer.invoke('marketing:prompt:rollback', id, input),
      reset: (id: string, input?: { pin?: string | null }) =>
        ipcRenderer.invoke('marketing:prompt:reset', id, input ?? {}),
      optimize: (id: string, input?: { body?: string; defaultBody?: string }) =>
        ipcRenderer.invoke('marketing:prompt:optimize', id, input ?? {}),
      abort: (optimizeId?: string) =>
        ipcRenderer.invoke('marketing:prompt:abort', optimizeId ? { optimizeId } : {}),
      lockStatus: () => ipcRenderer.invoke('marketing:prompt:lock:status'),
      lockSet: (input: { pin: string; oldPin?: string | null }) =>
        ipcRenderer.invoke('marketing:prompt:lock:set', input),
      lockClear: (input: { pin: string }) =>
        ipcRenderer.invoke('marketing:prompt:lock:clear', input),
      // 忘记 PIN：用恢复密码把编辑锁重设为新 PIN。恢复码是公开项目地址（UI 会展示），
      // 桥只透传、不缓存/不回显；判定（timingSafeEqual/哈希）只在主进程。
      lockRecover: (input: { recoveryCode: string; pin: string }) =>
        ipcRenderer.invoke('marketing:prompt:lock:recover', input)
    }
  },

  // 插件管理 + 插件能力调用
  //
  // 插件自己的能力通道是 `plugin:<id>:<method>`（kernel/plugin.ts 里唯一出处）。
  // 渲染端不直连别的插件，只通过这个入口按 id 调；宿主保证「未启用/未注册」时
  // 该通道根本没有 handler（invoke 会失败，而不是打到别人的实现上）。
  plugins: {
    list: () => call<PluginStatus[]>(PLUGIN_IPC.list),
    // A3a：contributes.settings/commands（只读可发现性）
    contributions: () => call<{ settings: Array<{ pluginId: string; pluginName: string; path: string }>; commands: Array<{ pluginId: string; pluginName: string; command: string }> }>(PLUGIN_IPC.contributions),
    // 5.0：重试「启用但运行时失败」的内置插件（环境初始化成功后自动恢复，也能手动点）
    retryFailed: () => call<PluginStatus[]>(PLUGIN_IPC.retryFailed),
    setEnabled: (id: string, enabled: boolean) =>
      call<PluginStatus[]>(PLUGIN_IPC.setEnabled, { id, enabled }),
    // B2：权限授权只授予 manifest 已申请的权限（主进程再次校验，渲染端不能凭空扩权）
    permissions: () => call<Array<{ id: string; granted: boolean; grantedAt: number | null; requested: unknown }>>(PLUGIN_IPC.permissionsList),
    grantPermissions: (id: string) => call<unknown>(PLUGIN_IPC.permissionsGrant, { id }),
    revokePermissions: (id: string) => call<unknown>(PLUGIN_IPC.permissionsRevoke, { id }),
    devMode: () => call<{ plugins: boolean; build: boolean; reason: string; warning: string | null }>(PLUGIN_IPC.devMode),
    isolatedStatuses: () => call<Array<{ pluginId: string; state: string; runtimeKind?: string; trustLevel?: string; keyId?: string }>>(PLUGIN_IPC.isolatedList),
    // 启动/重试：保存配置后进程停在 stopped、或 supervisor 熔断时的恢复入口
    startInstalled: (id: string) =>
      call<Array<{ pluginId: string; state: string; runtimeKind?: string; trustLevel?: string; keyId?: string }>>(PLUGIN_IPC.isolatedStart, { id }),
    // 原始信封版：contextBridge 会丢 Error 自定义属性（electron#25596），需要按 code
    // 分支的 UI 只能读纯 JSON 信封，不能依赖 preload 抛出的 e.code。
    startInstalledEnvelope: (
      id: string
    ): Promise<
      | { ok: true; data: Array<{ pluginId: string; state: string; runtimeKind?: string; trustLevel?: string; keyId?: string }> }
      | { ok: false; error: { code: string; message: string; details?: unknown } }
    > => ipcRenderer.invoke(PLUGIN_IPC.isolatedStart, { id }),
    invokeIsolated: <T = unknown>(id: string, method: string, payload?: unknown): Promise<T> =>
      call<T>(PLUGIN_IPC.isolatedInvoke, { id, method, payload }),
    // 原始信封入口：contextBridge 跨桥只保留 Error 的 message/name，自定义 code 会丢
    // （electron#25596）。需要按 code 分支的调用方必须自己拿纯 JSON 信封，不能依赖抛错对象。
    invokeIsolatedEnvelope: (
      id: string,
      method: string,
      payload?: unknown
    ): Promise<
      | { ok: true; data: unknown }
      | { ok: false; error: { code: string; message: string; details?: unknown } }
    > => ipcRenderer.invoke(PLUGIN_IPC.isolatedInvoke, { id, method, payload }),
    install: (packageFile: string, options?: { allowSelfSigned?: boolean; tofuFingerprint?: string; expectedSha256?: string }) =>
      call<unknown>(PLUGIN_IPC.install, { packageFile, ...options }),
    update: (packageFile: string, options?: { allowSelfSigned?: boolean; tofuFingerprint?: string; expectedSha256?: string }) =>
      call<unknown>(PLUGIN_IPC.update, { packageFile, ...options }),
    rollback: (id: string) => call<unknown>(PLUGIN_IPC.rollback, { id }),
    uninstall: (id: string, keepData = true, exportPath?: string) =>
      call<unknown>(PLUGIN_IPC.uninstall, { id, keepData, exportPath }),
    pickExportTarget: (id?: string) => call<string | null>(PLUGIN_IPC.pickExportTarget, { id }),
    exportData: (id: string, targetFile: string) =>
      call<{ path: string; files: number; bytes: number }>(PLUGIN_IPC.exportData, { id, targetFile }),
    installed: () => call<{ schema: 1; plugins: Record<string, unknown> }>(PLUGIN_IPC.installed),
    // A：同页插件 UI。信任开关只对自签插件开放；bundle 由主进程校验 SIGNATURE 后返回。
    setUiTrust: (id: string, allowed: boolean) =>
      call<Record<string, unknown>>(PLUGIN_IPC.uiTrustSet, { id, allowed }),
    getLogTail: (id: string, limit = 200) =>
      call<{ lines: string[] }>(PLUGIN_IPC.logTail, { id, limit }),
    getLifecycle: (id: string, limit = 50) =>
      call<{ events: Array<Record<string, unknown>> }>(PLUGIN_IPC.lifecycleList, { id, limit }),
    revocations: () =>
      call<{ schema: 1; keys: Record<string, unknown>; fingerprints: Record<string, unknown> }>(
        PLUGIN_IPC.revocationsGet
      ),
    pickPackage: () => call<string | null>(PLUGIN_IPC.pickPackage),
    cleanupDownload: (packageFile: string) =>
      call<boolean>(PLUGIN_IPC.cleanupDownload, { packageFile }),
    inspectUrl: (url: string) =>
      call<{
        id: string
        version: string
        apiVersion: number
        deprecation?: string
        trust: string
        fingerprint: string
        tofu: 'new' | 'known'
        packageSha256: string
        packageFile: string
        permissionSummary?: {
          items: Array<{ key: string; label: string; detail: string; risk: 'medium' | 'high' }>
          riskLevel: 'none' | 'medium' | 'high'
        }
        permissionDiff?: {
          added: Array<{ key: string; label: string; detail: string }>
          removed: Array<{ key: string; label: string; detail: string }>
          requiresReconfirm: boolean
        }
      }>(PLUGIN_IPC.inspectUrl, { url }),
    inspectPackage: (packageFile: string) =>
      call<{
        id: string
        version: string
        apiVersion: number
        deprecation?: string
        trust: string
        fingerprint: string
        keyId: string
        tofu: 'new' | 'known'
        packageSha256: string
        permissions?: { fs?: { read?: string[]; write?: string[] }; network?: string[]; services?: string[] }
        permissionSummary?: {
          items: Array<{ key: string; label: string; detail: string; risk: 'medium' | 'high' }>
          riskLevel: 'none' | 'medium' | 'high'
          hasNetwork: boolean
          hasWrite: boolean
        }
        permissionDiff?: {
          added: Array<{ key: string; label: string; detail: string; risk: 'medium' | 'high' }>
          removed: Array<{ key: string; label: string; detail: string; risk: 'medium' | 'high' }>
          requiresReconfirm: boolean
        }
      }>(PLUGIN_IPC.inspectPackage, { packageFile }),
    diagnostics: () => call<{ installed: number; backups: number; auditLines: number }>(PLUGIN_IPC.diagnostics),
    // C8：第三方插件总开关（kill switch）。开启后拒绝第三方安装/启动，并停掉运行中的隔离进程。
    killSwitch: () =>
      call<{
        state: { enabled: boolean; enabledAt?: string; reason?: string }
        isolated: Array<{ pluginId: string; state: string; runtimeKind?: string; trustLevel?: string; keyId?: string }>
        safeMode?: boolean
      }>(PLUGIN_IPC.killSwitchGet),
    setSafeMode: (enabled: boolean, reason?: string) =>
      call<{ state: unknown; isolated: unknown[]; safeMode: boolean }>(PLUGIN_IPC.safeModeSet, {
        enabled,
        reason
      }),
    setKillSwitch: (enabled: boolean, reason?: string) =>
      call<{
        state: { enabled: boolean; enabledAt?: string; reason?: string }
        isolated: Array<{ pluginId: string; state: string; runtimeKind?: string; trustLevel?: string; keyId?: string }>
      }>(PLUGIN_IPC.killSwitchSet, { enabled, reason }),
    indexEntries: () => call<Array<{ id: string; version: string; url: string; sha256: string }>>(PLUGIN_IPC.index),
    getConfig: (id: string) => call<Record<string, unknown>>(PLUGIN_IPC.configGet, { id }),
    setConfig: (id: string, config: Record<string, unknown>) => call<Record<string, unknown>>(PLUGIN_IPC.configSet, { id, config }),
    invoke: <T = unknown>(id: string, method: string, payload?: unknown): Promise<T> => {
      if (!/^[a-z][a-z0-9-]*$/.test(id)) return Promise.reject(new Error(`插件 id 非法：${id}`))
      if (!method || /[\s:]/.test(method)) return Promise.reject(new Error(`插件方法名非法：${method}`))
      return call<T>(`plugin:${id}:${method}`, payload)
    },
    onChanged: (cb: (statuses: PluginStatus[]) => void) => {
      const handler = (_e: unknown, statuses: PluginStatus[]): void => cb(statuses)
      ipcRenderer.on(PLUGIN_IPC.changed, handler)
      return () => ipcRenderer.off(PLUGIN_IPC.changed, handler)
    }
  },

  // Obsidian 知识库

  obsidian: {
    getConfig: () => ipcRenderer.invoke(HOST_IPC.obsidianGetConfig),
    saveConfig: (cfg: any) => ipcRenderer.invoke(HOST_IPC.obsidianSaveConfig, cfg),
    selectVault: () => ipcRenderer.invoke(HOST_IPC.obsidianSelectVault),
    openVault: (path?: string) =>
      ipcRenderer.invoke(HOST_IPC.obsidianOpenVault, path) as Promise<{
        ok: boolean
        path: string
        error?: string
      }>,
    getIndexStatus: () => ipcRenderer.invoke(HOST_IPC.obsidianGetIndexStatus),
    rebuildIndex: () => ipcRenderer.invoke(HOST_IPC.obsidianRebuildIndex),
    cancelIndex: () => ipcRenderer.invoke(HOST_IPC.obsidianCancelIndex),
    testEmbedding: (arg: any) => ipcRenderer.invoke(HOST_IPC.obsidianTestEmbedding, arg),
    getEmbeddingPresets: () => ipcRenderer.invoke(HOST_IPC.obsidianGetEmbeddingPresets),
    testSearch: (arg: { query: string; limit?: number; tag?: string }) =>
      ipcRenderer.invoke(HOST_IPC.obsidianTestSearch, arg),
    onIndexProgress: (cb: (data: any) => void) => {
      const handler = (_: unknown, data: any) => cb(data)
      ipcRenderer.on('obsidian:index-progress', handler)
      return () => ipcRenderer.off('obsidian:index-progress', handler)
    },
    // 本地向量模型（模型本体下载到数据目录，不随安装包）
    getLocalModelStatus: () => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelStatus),
    installLocalModel: () => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelInstall),
    cancelLocalModelInstall: () => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelCancel),
    removeLocalModel: () => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelRemove),
    selectLocalModelZip: () => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelSelectZip),
    importLocalModel: (zipPath: string) => ipcRenderer.invoke(HOST_IPC.obsidianLocalModelImport, zipPath),
    onLocalModelProgress: (cb: (data: any) => void) => {
      const handler = (_: unknown, data: any) => cb(data)
      ipcRenderer.on('obsidian:local-model-progress', handler)
      return () => ipcRenderer.off('obsidian:local-model-progress', handler)
    }
  },

  // ── work 域（3.0，PLAN-3.0.md §14）────────────────────────────────────────
  // 硬规则 3：渲染端不持有 GATEWAY_TOKEN、不直连网关；一律 IPC → Manager → Gateway。
  work: {
    // 流式增量：统一 work:stream:{chunk,done,error}，按 runId 归并（B2）。
    // 渲染端用 composable 订阅并过滤自己的 runId。
    stream: {
      onChunk: (cb: (e: { runId: string; index: number; delta: string }) => void) => {
        const h = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('work:stream:chunk', h)
        return () => ipcRenderer.off('work:stream:chunk', h)
      },
      onDone: (
        cb: (e: { runId: string; chunks: number; text: string | null; aborted: boolean }) => void
      ) => {
        const h = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('work:stream:done', h)
        return () => ipcRenderer.off('work:stream:done', h)
      },
      onError: (cb: (e: { runId: string; error: any }) => void) => {
        const h = (_: unknown, data: any) => cb(data)
        ipcRenderer.on('work:stream:error', h)
        return () => ipcRenderer.off('work:stream:error', h)
      },
      removeAll: () => {
        ipcRenderer.removeAllListeners('work:stream:chunk')
        ipcRenderer.removeAllListeners('work:stream:done')
        ipcRenderer.removeAllListeners('work:stream:error')
      }
    },

    gateway: {
      status: () => call('work:gateway:status'),
      ensureReady: () => call('work:gateway:ensureReady')
    },

    profile: {
      get: () => call('work:profile:get'),
      update: (input) => call('work:profile:update', input)
    },

    matters: {
      list: (params?) => call('work:matters:list', params ?? {}),
      create: (input) => call('work:matters:create', input),
      update: (id: string, patch) => call('work:matters:update', id, patch),
      delete: (id: string) => call('work:matters:delete', id),
      suggestMatter: (recordText: string) => call('work:matters:suggestMatter', recordText)
    },

    todos: {
      list: (params?) => call('work:todos:list', params ?? {}),
      create: (input) => call('work:todos:create', input),
      update: (id: string, patch) => call('work:todos:update', id, patch),
      delete: (id: string) => call('work:todos:delete', id),
      complete: (id: string) => call('work:todos:complete', id),
      uncomplete: (id: string) => call('work:todos:uncomplete', id),
      confirm: (id: string) => call('work:todos:confirm', id),
      ignore: (id: string) => call('work:todos:ignore', id),
      confirmBatch: (ids: string[]) => call('work:todos:confirmBatch', ids),
      ignoreBatch: (ids: string[]) => call('work:todos:ignoreBatch', ids)
    },

    records: {
      list: (params?) => call('work:records:list', params ?? {}),
      get: (id: string) => call('work:records:get', id),
      create: (input) => call('work:records:create', input),
      update: (id: string, patch) => call('work:records:update', id, patch),
      delete: (id: string) => call('work:records:delete', id),
      confirm: (id: string, patch?) => call('work:records:confirm', id, patch ?? {}),
      ignore: (id: string) => call('work:records:ignore', id),
      restore: (id: string) => call('work:records:restore', id),
      confirmBatch: (ids: string[]) => call('work:records:confirmBatch', ids),
      ignoreBatch: (ids: string[]) => call('work:records:ignoreBatch', ids),
      listFiltered: (params?) => call('work:records:listFiltered', params ?? {}),
      proposeCandidate: (input) => call('work:records:proposeCandidate', input)
    },

    context: {
      snapshot: (request: { scope: string; id?: string }) =>
        call('work:context:snapshot', request)
    },

    today: {
      get: (date?: string) => call('work:today:get', date)
    },

    router: {
      route: (input: string) => call('work:router:route', input)
    },

    reports: {
      list: (params?) => call('work:reports:list', params ?? {}),
      get: (id: string) => call('work:reports:get', id),
      aggregate: (params: { type: 'daily' | 'weekly'; period?: string }) =>
        call('work:reports:aggregate', params),
      generate: (params: { type: 'daily' | 'weekly'; period?: string }) =>
        call('work:reports:generate', params),
      abortGenerate: (runId: string) => call('work:reports:abortGenerate', runId),
      saveDraft: (id: string, content: string) => call('work:reports:saveDraft', id, content),
      confirm: (id: string) => call('work:reports:confirm', id),
      regenerate: (id: string) => call('work:reports:regenerate', id),
      versions: (id: string) => call('work:reports:versions', id)
    },

    qa: {
      ask: (params: { question: string; conversationKey?: string }) =>
        call('work:qa:ask', params),
      abortAsk: (runId: string) => call('work:qa:abortAsk', runId)
    },

    tools: {
      list: () => call('work:tools:list'),
      run: (params: { toolId: string; text: string; conversationKey?: string; instruction?: string }) =>
        call('work:tools:run', params),
      abortRun: (runId: string) => call('work:tools:abortRun', runId)
    },

    knowledge: {
      list: (params?: { status?: string; limit?: number }) =>
        call('work:knowledge:list', params ?? {}),
      get: (id: string) => call('work:knowledge:get', id),
      create: (input) => call('work:knowledge:create', input),
      update: (id: string, patch) => call('work:knowledge:update', id, patch),
      delete: (id: string) => call('work:knowledge:delete', id),
      search: (query: string, limit?: number) => call('work:knowledge:search', query, limit),
      import: (input) => call('work:knowledge:import', input),
      pickFile: (expectedType?: string) => call('work:knowledge:pickFile', expectedType)
    },

    wizard: {
      status: () => call('work:wizard:status'),
      complete: () => call('work:wizard:complete'),
      decide: (decision: string) => call('work:wizard:decide', decision),
      readMapping: () => call('work:wizard:readMapping')
    },

    // 工作须知（插件自有状态；与应用 consent:* 分开，撤销只挡工作区）
    notice: {
      status: () => call<{ agreed: boolean; agreedAt: number | null }>('work:notice:status'),
      grant: () => call<{ agreed: true; agreedAt: number }>('work:notice:grant'),
      revoke: () => call<{ agreed: false }>('work:notice:revoke')
    },

    reminder: {
      isEnabled: (id: 'morning' | 'report') => call('work:reminder:isEnabled', id),
      setEnabled: (id: 'morning' | 'report', enabled: boolean) =>
        call('work:reminder:setEnabled', id, enabled),
      getTimes: () => call('work:reminder:getTimes'),
      setTime: (id: 'morning' | 'report', hour: number, minute: number) =>
        call('work:reminder:setTime', id, hour, minute),
      getPushConfig: () => call('work:reminder:getPushConfig'),
      setPushConfig: (patch: {
        enabled?: boolean
        channel?: 'feishu' | 'wecom' | 'openclaw-weixin' | 'dingtalk' | null
        fallbackChannel?: 'feishu' | 'wecom' | 'openclaw-weixin' | 'dingtalk' | null
        target?: string | null
        fallbackTarget?: string | null
      }) => call('work:reminder:setPushConfig', patch),
      availablePushChannels: () => call('work:reminder:availablePushChannels'),
      availablePushTargets: (channel: 'feishu' | 'wecom' | 'openclaw-weixin' | 'dingtalk') =>
        call('work:reminder:availablePushTargets', channel),
      testPush: () => call('work:reminder:testPush'),
      getPushStatus: () => call('work:reminder:getPushStatus'),
      check: () => call('work:reminder:check')
    },

    // v0.18：桥接 OpenClaw 总结当天工作（runToday 一律按手动计，不占自动预算）
    openclawSummary: {
      isAutoEnabled: () => call('work:openclaw-summary:isAutoEnabled'),
      setAutoEnabled: (enabled: boolean) => call('work:openclaw-summary:setAutoEnabled', enabled),
      runToday: () => call('work:openclaw-summary:runToday'),
      getStatus: () => call('work:openclaw-summary:getStatus')
    }
  },

  // ── 鱼语音（PLAN-VOICE.md）────────────────────────────────────────────────
  fish: {
    voice: {
      settings: {
        get: () => call<VoiceSettingsView>('fish:voice:settings:get'),
        set: (patch: Partial<VoiceSettings>) =>
          call<VoiceSettingsView>('fish:voice:settings:set', patch)
      },
      key: {
        set: (kind: VoiceKeyKind, value: string) =>
          call<VoiceSettingsView>('fish:voice:key:set', kind, value),
        clear: (kind: VoiceKeyKind) =>
          call<VoiceSettingsView>('fish:voice:key:clear', kind)
      },
      catalog: {
        get: () => call<VoiceCatalogFile>('fish:voice:catalog:get')
      },
      test: (kind: VoiceKeyKind) => call<VoiceTestResult>('fish:voice:test', kind),
      openclaw: {
        status: () => call<VoiceOpenClawStatus>('fish:voice:openclaw:status'),
        test: () => call<VoiceOpenClawTestResult>('fish:voice:openclaw:test')
      },
      speak: (input: VoiceSpeakInput) =>
        call<VoiceSpeakResult>('fish:voice:speak', input),
      /** 入站语音转文字（所有渠道共用；豆包单向流式） */
      transcribe: (input: VoiceTranscribeInput) =>
        call<VoiceTranscribeResult>('fish:voice:transcribe', input),
      audio: (audioId: string) =>
        call<VoiceAudioPayload>('fish:voice:audio', audioId),
      cancel: (jobId: string) =>
        call<{ cancelled: boolean }>('fish:voice:cancel', jobId),
      onProgress: (cb: (event: { jobId: string; index: number; total: number }) => void) => {
        const handler = (
          _event: unknown,
          data: { jobId: string; index: number; total: number }
        ) => cb(data)
        ipcRenderer.on('fish:voice:progress', handler)
        return () => ipcRenderer.off('fish:voice:progress', handler)
      },
      budget: {
        get: (date?: string) => call<VoiceUsageDay>('fish:voice:budget:get', date),
        set: (limit: number) =>
          call<VoiceSettingsView>('fish:voice:budget:set', limit)
      },
      cache: {
        clear: () => call<{ freedBytes: number }>('fish:voice:cache:clear')
      },
      clone: {
        pickSample: () => call<VoiceCloneSample | null>('fish:voice:clone:pickSample'),
        validate: (token: string) =>
          call<VoiceCloneValidation>('fish:voice:clone:validate', token),
        train: (input: VoiceCloneTrainInput) =>
          call<VoiceCloneRecord>('fish:voice:clone:train', input),
        status: (speakerId: string) =>
          call<VoiceCloneRecord>('fish:voice:clone:status', speakerId),
        list: () => call<VoiceCloneRecord[]>('fish:voice:clone:list'),
        remove: (speakerId: string) =>
          call<{ removed: true; remoteDelete: 'unsupported' }>(
            'fish:voice:clone:remove',
            speakerId
          ),
        activate: (input: VoiceCloneActivateInput) =>
          call<VoiceSpeakResult>('fish:voice:clone:activate', input),
        demoAudio: (speakerId: string, modelType: number) =>
          call<VoiceAudioPayload>('fish:voice:clone:demoAudio', speakerId, modelType),
        reconcile: () => call<VoiceReconcileItem[]>('fish:voice:clone:reconcile')
      },
      external: {
        list: () => call<ExternalTtsServiceView[]>('fish:voice:external:list'),
        save: (input: ExternalTtsServiceInput) =>
          call<ExternalTtsServiceView>('fish:voice:external:save', input),
        remove: (id: string) =>
          call<{ removed: true }>('fish:voice:external:remove', id),
        probe: (id: string) =>
          call<ExternalTtsProbeResult>('fish:voice:external:probe', id),
        // 未保存草稿的连接测试：不落实例、不写 Key
        probeDraft: (input: ExternalTtsDraftProbeInput) =>
          call<ExternalTtsProbeResult>('fish:voice:external:probeDraft', input),
        // 未保存草稿的音色查询：不落实例、不写 Key；跨主机时主进程不带 Key
        queryProfiles: (input: ExternalTtsProfilesQueryInput) =>
          call<ExternalTtsProfilesResult>('fish:voice:external:profilesQuery', input),
        test: (id: string) =>
          call<ExternalTtsTestResult>('fish:voice:external:test', id)
      },
      autoSpeak: {
        on: (cb: (event: { audioId: string; mime: string }) => void) => {
          const handler = (_event: unknown, data: { audioId: string; mime: string }) => cb(data)
          ipcRenderer.on('fish:voice:auto-speak', handler)
          return () => ipcRenderer.off('fish:voice:auto-speak', handler)
        }
      }
    }
  },

  // ── 大肥鱼角色（宿主模块，默认关；PLAN-FISH-CHARACTER）────────────────────
  character: {
    status: () => call<CharacterStatus>('character:status:get'),
    state: () => call<CharacterState>('character:state:get'),
    /** 每日用量（D6）：四类模型调用次数 + token 估算 */
    usage: () => call<UsageSummary>('character:usage:get'),
    settings: {
      get: () => call<CharacterSettings>('character:settings:get'),
      set: (patch: CharacterSettingsPatch) =>
        call<CharacterSettings>('character:settings:set', patch)
    },
    device: {
      status: () => call<DeviceBridgeStatus>('character:device:status'),
      list: () => call<DeviceBridgeDeviceView[]>('character:device:list'),
      approve: (deviceId: string, opts?: { codeConfirmed?: boolean }) =>
        call<{ approved: boolean }>('character:device:approve', {
          deviceId,
          codeConfirmed: opts?.codeConfirmed === true
        }),
      unpair: (deviceId: string) =>
        call<{ unpaired: boolean }>('character:device:unpair', { deviceId })
    },
    interact: (input: CharacterInteractInput) =>
      call<CharacterState>('character:interact', input),
    reset: (options?: CharacterResetOptions) =>
      call<{ scope: string }>('character:reset', options ?? {}),
    bootstrap: {
      run: () => call<BootstrapReport>('character:bootstrap:run'),
      status: () => call<BootstrapReport | null>('character:bootstrap:status')
    },
    life: {
      get: (date?: string) =>
        call<{ day: { date: string; activity: string; mood: string; goal: string; progress: number; cardIds: string[] } | null; doc: string | null }>(
          'character:life:get',
          date ? { date } : {}
        )
    },
    memory: {
      status: () =>
        call<{ date: string; done?: boolean; attempts?: number; lastError?: string; obsidianPath?: string }>(
          'character:memory:status'
        ),
      runNow: () =>
        call<{ ran: boolean; reason: string; errors?: string[] }>('character:memory:runNow'),
      list: () =>
        call<{
          diaries: Array<{
            date: string
            chars: number
            excerpt: string
            source: 'workspace' | 'obsidian'
          }>
          relations: Array<{
            kind: '约定' | '大事记'
            id: string
            chars: number
            excerpt: string
          }>
        }>('character:memory:list'),
      read: (kind: 'diary' | 'relation', id: string) =>
        call<{
          kind: 'diary' | 'relation'
          id: string
          content: string
          source: 'workspace' | 'obsidian'
        }>('character:memory:read', { kind, id }),
      save: (id: string, content: string) =>
        call<{ date: string; chars: number }>('character:memory:save', {
          kind: 'diary',
          id,
          content
        }),
      delete: (kind: 'diary' | 'relation', id: string) =>
        call<{ archivedTo: string }>('character:memory:delete', { kind, id })
    },
    voice: {
      send: (text?: string) =>
        call<{ delivered: boolean; channel: 'qq' | 'text'; reason?: string; error?: string }>(
          'character:voice:send',
          text ? { text } : {}
        ),
      targetStatus: () =>
        call<CharacterVoiceTargetStatus>('character:voice:target-status'),
      /** 入站语音转文字（D8）：主进程返回 { text } 或降级对象；不抛安全原文 */
      transcribe: (input: { pcmBase64: string; sampleRate?: number; language?: string }) =>
        call<
          | { text: string; durationMs?: number }
          | { text: ''; degraded: true; reason: string; fallbackText: string }
        >('character:voice:transcribe', input)
    },
    persona: {
      export: () =>
        call<{ version: number; herName: string; exportedAt: number; files: Record<string, string> }>(
          'character:persona:export'
        ),
      import: (pkg: unknown) =>
        call<{ written: string[]; backupDir?: string | null }>('character:persona:import', pkg),
      open: () =>
        call<{ ok: boolean; path: string; error?: string }>('character:persona:open')
    },
    knowledge: {
      import: (files: Array<{ name: string; text: string }>, category: string) =>
        call<{ written: string[] }>('character:knowledge:import', { files, category }),
      status: () =>
        call<{
          vaultPath: string
          vaultExists: boolean
          obsidianEnabled: boolean
          index: { indexing?: boolean; noteCount?: number; lastIndexedAt?: number | string | null; lastError?: string | null } | null
          characterNotes: number
          searchable: boolean
          reasons: string[]
        }>('character:knowledge:status')
    },
    // 4.4：表情包库（导入/列表/元数据/手动测试发送）+ 单文件备份（zip）
    stickers: {
      list: () => call<StickerRecord[]>('character:stickers:list'),
      preview: (id: string) =>
        call<{ dataUrl: string | null; thumbnail: boolean; name: string } | null>(
          'character:stickers:preview',
          { id }
        ),
      // 只走宿主文件选择框（多选）导入；不再接受渲染端任意路径
      pickImport: () => call<StickerImportResult | { canceled: true }>('character:stickers:pickImport'),
      update: (
        id: string,
        patch: { name?: string; emotion?: string; tags?: string[]; enabled?: boolean }
      ) => call<StickerRecord>('character:stickers:update', { id, patch }),
      remove: (id: string) => call<{ archivedTo: string }>('character:stickers:delete', { id }),
      send: (target: { id?: string; emotion?: string }) =>
        call<{
          ok: boolean
          reason?: string
          detail?: string
          id?: string
          name?: string
          messageId?: string
          targetPreview?: string
        }>('character:stickers:send', target),
      /** 发送测试当前目标（最近 QQ 私聊会话，openid 已遮罩） */
      sendTarget: () =>
        call<{
          ok: boolean
          targetPreview?: string
          source?: string | null
          reason?: string
          detail?: string
        }>('character:stickers:sendTarget'),
      /** 聊天回复按心情自动配图：宿主按 settings.stickers.enabled 与 10 分钟冷却挑选，无合适图返回 null */
      mood: (mood: string, replyId?: string) =>
        call<{ dataUrl: string | null; thumbnail: boolean; name: string } | null>(
          'character:stickers:mood',
          { mood, replyId }
        )
    },
    // 用户主动消息语料库：内置只读 + 用户语料查看/导入/删除
    content: {
      overview: () => call<ContentOverview>('character:content:overview'),
      importTopics: (raw: unknown) =>
        call<{ added: number; updated: number; total: number }>(
          'character:content:import-topics',
          raw
        ),
      importLines: (raw: unknown) =>
        call<{ groupsAdded: number; linesAdded: number; totalLines: number }>(
          'character:content:import-lines',
          raw
        ),
      deleteTopic: (id: string) => call<boolean>('character:content:delete-topic', { id }),
      deleteLine: (group: string, index: number) =>
        call<boolean>('character:content:delete-line', { group, index }),
      reset: (kind: 'topics' | 'lines' | 'all') =>
        call<{ topics: number; lines: number }>('character:content:reset', { kind }),
      exportMerged: () => call<ContentDeck>('character:content:export')
    },
    // 通用内容库（话题/台词/生活卡）：UI 与未来 agent 工具共用；停用/恢复作用于内置项
    contentLibrary: {
      list: (kind: ContentLibraryKind) =>
        call<unknown[]>('character:content:list', { kind }),
      upsert: (kind: ContentLibraryKind, item: unknown) =>
        call<unknown>('character:content:upsert', { kind, item }),
      remove: (kind: ContentLibraryKind, key: string) =>
        call<boolean>('character:content:remove', { kind, key }),
      disable: (kind: ContentLibraryKind, key: string, disabled: boolean) =>
        call<unknown>('character:content:disable', { kind, key, disabled }),
      restore: (kind?: ContentLibraryKind) =>
        call<unknown>('character:content:restore', kind ? { kind } : {}),
      overrides: () => call<unknown>('character:content:overrides')
    },
    backup: {
      export: () => call<BackupExportResult | { canceled: true }>('character:backup:export', {}),
      // 不传 path 时由宿主弹 zip 选择框；传 path 供自动化/测试直接指定
      import: (path?: string) =>
        call<BackupImportResult | { canceled: true }>(
          'character:backup:import',
          path ? { path } : {}
        )
    },
    // 5.0 统一资料包 v1（人格/知识/主动消息/记忆）：不传 path 时由宿主弹框选目录
    pack: {
      export: (path?: string) =>
        call<SnapshotCurrentResult | { canceled: true }>(
          'character:pack:export',
          path ? { path } : {}
        ),
      /** 只解析不写盘：导入前预览；kind 决定弹 zip 还是文件夹选择框 */
      preview: (kind: 'folder' | 'zip', path?: string) =>
        call<{ path: string; preview: PackPreviewSummary } | { canceled: true }>(
          'character:pack:preview',
          path ? { kind, path } : { kind }
        ),
      importFolder: (path?: string, targets?: readonly CharacterPackTarget[]) =>
        call<(ImportPackResult & { backupPath: string }) | { canceled: true }>(
          'character:pack:import-folder',
          { ...(path ? { path } : {}), ...(targets ? { targets } : {}) }
        ),
      importZip: (path?: string, targets?: readonly CharacterPackTarget[]) =>
        call<(ImportPackResult & { backupPath: string }) | { canceled: true }>(
          'character:pack:import-zip',
          { ...(path ? { path } : {}), ...(targets ? { targets } : {}) }
        )
    },
    // 4.3：外部渠道聊天绑定（渠道消息路由到 feiyu；写操作要求角色已启用）
    chatChannels: {
      list: () =>
        call<
          Array<{
            id: string
            label: string
            accounts: string[]
            boundTo: 'feiyu' | 'other' | null
            blockedReason: 'multi-account' | 'other-agent' | null
            blockedBy?: string
          }>
        >('character:channels:list'),
      set: (channels: string[]) =>
        call<{
          channels: Array<{
            id: string
            label: string
            accounts: string[]
            boundTo: 'feiyu' | 'other' | null
            blockedReason: 'multi-account' | 'other-agent' | null
            blockedBy?: string
          }>
          added: string[]
          removed: string[]
        }>('character:channels:set', channels),
      clear: () => call<{ removed: string[] }>('character:channels:clear')
    },
    safety: {
      exportData: () =>
        call<{
          schema: string
          exportedAt: number
          settings: unknown
          state: unknown
          life: unknown
          days: unknown
          unlocks: string[]
        }>('character:export'),
      deleteData: (scope: 'values' | 'memory' | 'all') =>
        call<{ scope: string; warnings?: string[] }>('character:delete', { scope })
    },
    pet: {
      show: () => call<{ visible: boolean; clickThrough: boolean }>('character:window:pet', { action: 'show' }),
      hide: () => call<{ visible: boolean; clickThrough: boolean }>('character:window:pet', { action: 'hide' }),
      toggle: () => call<{ visible: boolean; clickThrough: boolean }>('character:window:pet', { action: 'toggle' }),
      clickThrough: (value: boolean) =>
        call<{ visible: boolean; clickThrough: boolean }>('character:window:pet', {
          action: 'clickThrough',
          value
        }),
      setPosition: (x: number, y: number) =>
        call<{ x: number; y: number; width: number; height: number }>(
          'character:window:pet:pos',
          { x, y }
        ),
      appearance: {
        get: () =>
          call<
            | { kind: 'builtin' }
            | {
                kind: 'image'
                meta: { file: string; mime: string; importedAt: number; bytes: number }
                dataUrl: string
              }
          >('character:pet:appearance:get'),
        import: (name: string, dataBase64: string) =>
          call<
            | { kind: 'builtin' }
            | {
                kind: 'image'
                meta: { file: string; mime: string; importedAt: number; bytes: number }
                dataUrl: string
              }
          >('character:pet:appearance:import', { name, dataBase64 }),
        clear: () => call<{ kind: 'builtin' }>('character:pet:appearance:clear'),
        /** D5 形象包：六态 6 张 + 情绪 ≤12 张（单图 ≤8MB） */
        pack: () => call<AppearancePackView>('character:pet:appearance:pack'),
        importSlot: (slot: AppearanceSlot, name: string, dataBase64: string) =>
          call<AppearancePackView>('character:pet:appearance:import-slot', { slot, name, dataBase64 }),
        removeSlot: (slot: AppearanceSlot) =>
          call<AppearancePackView>('character:pet:appearance:remove-slot', slot),
        /** 单槽位预览 dataUrl（懒加载） */
        previewSlot: (slot: AppearanceSlot) =>
          call<string | null>('character:pet:appearance:preview-slot', slot)
      },
      pack: {
        list: () => call<PetPackListView>('character:pet:pack:list'),
        import: (mode: 'folder' | 'file' = 'folder') =>
          call<PetPackImportResult | { canceled: true }>('character:pet:pack:import', { mode }),
        remove: (id: string) =>
          call<PetPackListView>('character:pet:pack:remove', id),
        select: (id: string | null) =>
          call<PetPackListView>('character:pet:pack:select', id),
        active: () => call<ActivePetPackView | null>('character:pet:pack:active')
      }
    },
    chat: {
      send: (input: { text: string; session?: 'main' | 'night' }) =>
        call<{ runId: string; conversationKey: string; gen: number }>('character:chat:send', input),
      cancel: (runId: string) =>
        call<{ cancelled: boolean }>('character:chat:cancel', { runId }),
      clear: () => call<{ gen: number }>('character:chat:clear'),
      onStream: (cb: (event: CharacterChatStreamEvent) => void) => {
        const subscribe = (channel: string, kind: 'chunk' | 'done' | 'error') => {
          const handler = (_event: unknown, data: Omit<CharacterChatStreamEvent, 'kind'>) =>
            cb({ ...data, kind })
          ipcRenderer.on(channel, handler)
          return () => ipcRenderer.off(channel, handler)
        }
        const offs = [
          subscribe('character:stream:chunk', 'chunk'),
          subscribe('character:stream:done', 'done'),
          subscribe('character:stream:error', 'error')
        ]
        return () => {
          for (const off of offs) off()
        }
      }
    },
    onEmotion: (cb: (payload: { emotion: string; visualState: string }) => void) => {
      const handler = (_event: unknown, payload: { emotion: string; visualState: string }) =>
        cb(payload)
      ipcRenderer.on('character:emotion', handler)
      return () => ipcRenderer.off('character:emotion', handler)
    },
    onOpenPage: (cb: (page: 'chat' | 'settings') => void) => {
      const handler = (_event: unknown, page: 'chat' | 'settings') => cb(page)
      ipcRenderer.on('character:open-page', handler)
      return () => ipcRenderer.off('character:open-page', handler)
    },
    onEvent: (cb: (event: CharacterEvent) => void) => {
      const handler = (_event: unknown, data: CharacterEvent) => cb(data)
      ipcRenderer.on('character:event', handler)
      return () => ipcRenderer.off('character:event', handler)
    }
  },
  // 4.0.2 P2：旧库导入失败可见 + 重试入口（宿主壳全局横幅用）
  pluginImports: {
    status: () =>
      call<
        Array<{
          pluginId: string
          state: 'ok' | 'skipped' | 'failed'
          error?: string
          counts?: Record<string, number>
          at: number
        }>
      >(PLUGIN_IPC.importStatus),
    retry: (pluginId: string) => call<boolean>(PLUGIN_IPC.importRetry, pluginId)
  }
}

export type Api = typeof api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore non-contextIsolation fallback
  window.electron = electronAPI
  // @ts-ignore
  window.api = api
}
