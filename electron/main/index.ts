import {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  Tray,
  Menu,
  nativeImage,
  protocol,
  Notification,
  // 系统唤醒后热点采集补检（Phase 4：改为插件订阅 hostEvents.onResume）
  safeStorage,
  powerMonitor,
  utilityProcess,
  dialog
} from 'electron'
import { join, parse, dirname, resolve, sep } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { ClawManager, decideRollback } from './clawManager'
import { ConfigManager } from './configManager'
import { SkillSyncService } from './skillSyncService'
import { DownloadManager, type DownloadProgress } from './downloadManager'
import { ChannelManager } from './channelManager'
import { ObsidianManager } from './obsidian/obsidianManager'
import { OFFICIAL_MODEL_PRESETS, describeImageModelFromConfig, pickArkApiKeyFromConfig } from './modelConfig'
import { openClawPaths, buildOpenClawEnv, toPosix, GATEWAY_TOKEN } from './openClawPaths'
import { shouldSpeakInApp } from './fish/voice/core/openclawTts'
import { readFileSync, existsSync, readdirSync, mkdirSync, appendFileSync, writeFileSync } from 'fs'
import { spawn, execFile } from 'child_process'
import { createTerminalSessionRegistry } from './terminalSessions'

// ── 4.0 插件内核（Phase 0/1）──────────────────────────────────────────────────
import { createPluginRuntime, type PluginRuntime } from './services/pluginRuntime'
import { createUtilityProcessFork } from './kernel'
import { createPluginIsolationManager } from './services/pluginIsolationManager'
import { installPlugin as installPluginPackage, rollbackPlugin as rollbackInstalledPlugin } from './services/pluginInstaller'
import { buildPluginPermissionEnv } from './services/pluginPermissions'
import { createPermissionAudit, createPermissionBroker, createPermissionStore } from './services/pluginPermissions'
import { createPluginServiceBridge } from './services/pluginServiceBridge'
import {
  createHostOpsService,
  createNotificationsService,
  createOpenClawService
} from './services/pluginServiceAdapters'

// ── 2.0 营销域 imports（合并自 release/2.0）────────────────────────────────────
// 与 work 域同名的模块内标识符加 `Marketing*` / `*Lib` 别名区分：
//   ContextEngine / KnowledgeManager 两域各有一套完全不同的实现，不能合并成一份。
// 其余（DatabaseClient / Voice* / ipc / gatewayClient / AppError / fs）两域同源，只在下方
// work 域 import 块里出现一次，避免重复声明。
import type { TerminalRuntime } from '../../src/types/terminal'
import {
  createGatewayClient,
  type GatewayClient,
  type GatewayModels,
  type GatewayStarterResult
} from './gatewayClient'
import { resolveGatewayModelsFrom } from './gatewayModels'
import { registerWorkGatewayIpc } from './ipc/gateway'
import { registerMiscIpc } from './ipc/host/misc'
import { registerSkillsIpc } from './ipc/host/skills'
import { registerChannelsIpc } from './ipc/host/channels'
import { registerConfigIpc } from './ipc/host/config'
import { registerApprovalIpc } from './ipc/host/approvals'
import { registerAppRouteIpc } from './ipc/host/appRoute'
import { createApprovalClient, readGatewayToken } from './services/approvalClient'
import { createApprovalRoute } from './services/approvalRoute'
import { applyApprovalGateConfig, approvalGateTarget } from './services/approvalGateConfig'
import { createApprovalNotifier, shouldSuppressApprovalToast } from './services/approvalNotifier'
import { createApprovalOpenRelay, type ApprovalOpenRelay } from './services/approvalOpenRelay'
import {
  notificationIdsToClose,
  sanitizeDiagMessage,
  shouldOpenApproval
} from './services/approvalNotifyPolicy'
import { approvalAuditCleanupPaths } from './services/approvalAudit'
import { registerClawIpc } from './ipc/host/claw'
import { registerModelConnectionIpc } from './ipc/host/modelConnection'
import { registerTerminalIpc } from './ipc/host/terminal'
import { registerEnvIpc } from './ipc/host/env'
import { registerDataDirIpc } from './ipc/host/dataDir'
import { registerTelemetryIpc } from './ipc/host/telemetry'
import { registerDiagnosticsIpc } from './ipc/host/diagnostics'
import { createTelemetry, emptySummary, type TelemetryService } from './services/telemetry'
import { createSupportBundle } from './services/supportBundle'
import { setTelemetrySink } from './services/telemetryBridge'
import { readDataDirOverride, writeDataDirOverride } from './dataDirBootstrap'
import { registerImportStatusIpc } from './ipc/host/importStatus'
import { readImportStatus, runLegacyImportRetry } from './services/pluginDataImport'
import {
  VoiceSecretStore,
  VoiceCloneManager,
  type VoiceManager,
  createDatabaseVoiceStorage,
  createExternalServiceStore,
  createExternalVoiceSecretStore,
  createVoiceManager,
  registerVoiceIpc
} from './fish/voice'
import { registerCharacter } from './character/wiring'
import { buildCharacterDeps } from './services/characterHost'
import { createConsentService } from './services/consent'
import { createAbortRegistry } from './services/abortRegistry'
import { registerConsentIpc } from './ipc/host/consent'
import { CharacterKvStore } from './services/characterKv'
import { probeNodeWritable } from './services/runtimeProbe'
import type { CharacterManager } from './character/manager'
import { AppError, ERROR_CODES } from './services/errors'
import { resolveConversationKey } from './services/conversationKeyRegistry'
import { DatabaseClient, WORK_DB_FILENAME } from './database/database'
import { subprocessRegistry } from './subprocessRegistry'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let clawManager: ClawManager
let configManager: ConfigManager
let telemetry: TelemetryService | null = null
/** 网关就绪事件代际：用 startedAt 去重，重启后重新记一次 */
let telemetryGatewayGeneration: number | null = null
let downloadManager: DownloadManager
let channelManager: ChannelManager
let obsidianManager: ObsidianManager
let skillSyncService: SkillSyncService
// ── work 域（release/3.0）─────────────────────────────────────────────────────
/** Gateway Client 单例（Commit 01）：主进程唯一发 Gateway HTTP 请求的地方（硬规则 3） */
let workGatewayClient: GatewayClient | null = null
/** DB Worker 客户端单例（Commit 02 起被各 Manager 消费；硬规则 2：全局单例） */
let workDatabase: DatabaseClient | null = null
/** 语音管理器（合并后只有一份；初始化绑 workDatabase，见 app.whenReady 的 voice 段） */
let voiceManager: VoiceManager | null = null
/** 大肥鱼角色（宿主模块；默认关，初始化失败只降级自身） */
let characterManager: CharacterManager | null = null
let characterDispose: (() => Promise<void>) | null = null
/** 应用是否已进入退出流程：角色后台初始化迟到的完成必须 dispose 而不是回填 */
let appShuttingDown = false

// 审批通知体验（P0-2）：渲染端上报当前路由（聚焦 /logs 时不弹通知）+ 点击通知的 open 重放。
// 三者都在 createWindow 的窗口事件与 registerIpcHandlers 的审批段之间共享，所以放模块作用域。
let approvalOpenRelay: ApprovalOpenRelay | null = null
let currentApprovalRoute = ''
let refreshApprovalPendingNotifications: (() => void) | null = null

/**
 * 审批通知链路诊断（P0-2 真机排查）：开发态额外落 data/tmp/approval-diag.log，
 * 这样用户点完通知后执行者能直接读到「click 是否触发 / 中继是否 ready / 是否投递」，
 * 不必让用户翻 dev 终端。打包版只写 console。
 */
function logApprovalDiag(line: string): void {
  // 渲染端/审批 id 都可能带换行，先剥掉再落盘，避免伪造诊断证据行
  const normalized = sanitizeDiagMessage(line)
  if (!normalized) return
  console.log(`[approval] ${normalized}`)
  if (!is.dev) return
  try {
    const dir = join(configManager.getDataDir(), 'tmp')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'approval-diag.log'), `${new Date().toISOString()} ${normalized}\n`, 'utf8')
  } catch {
    // 诊断日志写失败不影响审批主流程
  }
}

// ── 单实例（4.0.1 P4）─────────────────────────────────────────────────────────
// 注意：锁**必须**在 `app.setPath('userData', …)` 之后请求——Electron 的单实例锁绑定
// 默认 userData；不先切到本项目 userData 的话，「便携版 + 安装版」会被误判成同一实例。
let singleInstanceLock = false

/**
 * 取 Gateway Client 单例（Commit 07 → 合并后指向 work 域的唯一实例）。
 *
 * 08（Advisor）/ 09（Content Center）/ 05b（扫描件识别）是它的消费者：
 * 调 `createChatStream()` 拿 SSE 增量，再交给 `forwardGatewayStream(webContents, streamId, handle)`
 * 推给渲染进程。**不要**在别处 `new GatewayClient(...)`——token 与超时参数必须来自同一处配置。
 */
export function getMarketingGatewayClient(): GatewayClient {
  if (!workGatewayClient) {
    throw new Error('Gateway Client 尚未初始化（应在 app.whenReady 之后取用）')
  }
  return workGatewayClient
}

// 终端/PTY 会话注册表（J1：实现细节抽到 terminalSessions.ts，index.ts 只保留装配）
const terminalSessions = createTerminalSessionRegistry()

/**
 * 获取 OpenClaw 运行所需的环境变量和路径配置
 * 统一提取重复逻辑，确保环境一致性
 */
function getOpenClawRuntimeConfig() {
  const dataDir = configManager.getDataDir()
  const nodePath = configManager.getNodePath() // D:\...\data\runtime\node-win32-x64\node.exe
  const clawJsPath = openClawPaths.clawJs(dataDir)
  const targetConfigDir = openClawPaths.portableHome(dataDir)

  const env = buildOpenClawEnv(dataDir, nodePath, {
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'zh_CN.UTF-8',
    PYTHONIOENCODING: 'utf-8'
  })

  return {
    nodePath,
    clawJsPath,
    cwd: openClawPaths.installDir(dataDir),
    env,
    targetConfigDir
  }
}

// ─── Gateway Client wiring（Commit 01） ───────────────────────────────────────

/** PID 是否存活：EPERM（进程在但无权发信号）也视为存活 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}

/**
 * 读 OpenClaw 实际监听端口（配置端口被占时 OpenClaw 自动退让，实测 3213→3214）。
 *
 * 锁文件由 OpenClaw 写在 <configDir>/tmp/openclaw/gateway.<hash>.lock，内容含
 * pid/port/stateDir/startTime。这里只认 hash 段无点的实例锁（排除 gateway.state.lock）、
 * stateDir 必须对应当前 dataDir（防跨数据目录误读）、PID 必须仍存活（防残留旧锁），
 * 多份锁取 startTime 最新。任何异常返回 undefined（读锁失败不影响配置端口探活）。
 */
function readActualGatewayPort(): number | undefined {
  try {
    const dataDir = configManager.getDataDir()
    const configDir = openClawPaths.configDir(dataDir)
    const lockDir = join(configDir, 'tmp', 'openclaw')
    if (!existsSync(lockDir)) return undefined
    const expectedStateDir = toPosix(configDir)
    const locks = readdirSync(lockDir)
      // 负向先行排除 gateway.state.lock（`state` 本身能匹配 [^.]+，不显式排除会漏进来）
      .filter((file) => /^gateway\.(?!state\.lock$)[^.]+\.lock$/.test(file))
      .map((file) => {
        try {
          return JSON.parse(readFileSync(join(lockDir, file), 'utf8')) as Record<string, unknown>
        } catch {
          return null
        }
      })
      .filter((lock): lock is Record<string, unknown> => Boolean(lock))
      .filter((lock) => Number(lock.pid) > 0 && Number(lock.port) > 0)
      .filter((lock) => !lock.stateDir || toPosix(String(lock.stateDir)) === expectedStateDir)
      .filter((lock) => isProcessAlive(Number(lock.pid)))
      .sort((a, b) => Number(b.startTime ?? 0) - Number(a.startTime ?? 0))
    return locks.length ? Number(locks[0].port) : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析当前配置下的 Gateway 模型选择。**每次调用都重读配置**（不做启动快照）：
 * 全新安装时客户端先于 Setup 构造（providers 为空），用户在 Setup 里选了支持图片的模型后
 * 只走渲染端 reload（主进程不重启）；启动快照会让 `multimodal` 一直停在 null，
 * 含图请求会被明确拒掉，直到用户完全重启 App。运行中切 provider / 换模型同理。
 */
function resolveGatewayModels(): Partial<GatewayModels> {
  const config = configManager.getConfig()
  // 装配逻辑抽到 gatewayModels.ts（纯函数、可注入路径），这样「多 agent → openclaw/<agent>」
  // 才有行为用例能锁住；这里只负责把真实配置/路径喂进去。
  return resolveGatewayModelsFrom({
    activeProvider: config.activeProvider,
    providers: config.providers,
    openClawConfigPath: openClawPaths.openClawConfig(configManager.getDataDir()),
    presets: OFFICIAL_MODEL_PRESETS
  })
}

/**
 * 构造 Gateway Client（Commit 01）：探活 / 自动拉起 / 就绪轮询 / SSE 的**唯一**实现。
 *
 * 依赖注入（不 import electron 的模块才好测）：
 *   - `baseUrl` / `port`：来自 `configManager.getConfig().port`（实测只绑 127.0.0.1）
 *   - `token`：`openClawPaths.GATEWAY_TOKEN`（**硬规则 3：只留在主进程**）
 *   - `models`：`text` = `openclaw`；`multimodal` 仅当当前 provider 声明了图片输入能力
 *   - `starter`：**复用 clawManager 的启停**（不另起炉灶）；已在跑就不重复 start
 *   - `conversationKeyResolver`：合并后唯一 client 同时服务两个域——
 *     work 域调用方按 §6.4 显式给完整键（`conv:work:qa` / `conv:work:tool:{id}` /
 *     `conv:work:report:{type}:{period}`），**不会**走到 resolver；
 *     2.0 营销域只给 `projectId` 时，resolver 去 projects 表取该 Project 的 `conversation_key`
 *     （沿用 release/2.0 createMarketingGatewayClient 的原逻辑），取不到就抛错。
 * 本函数零 IO 副作用；真正的 HTTP 请求发生在 probe / ensureReady / chat。
 */
function createWorkGatewayClient(): GatewayClient {
  const config = configManager.getConfig()
  const port = Number(config.port) > 0 ? Number(config.port) : 3213

  const starter = async (): Promise<GatewayStarterResult> => {
    const status = clawManager.getStatus()
    if (status.running) {
      // 进程已在跑（可能还在冷启动）：不要重复 start，直接交给就绪轮询
      return { started: false, reason: 'already-running' }
    }
    if (envUpdateInFlight) {
      // 更新在途（npm 安装 / update repair / doctor 迁移 / 探针）：
      // 不能在这窗口拉起网关抢状态库；交给就绪轮询，更新结束会自行重启。
      return { started: false, reason: 'already-running' }
    }
    // 硬性闸门（北 2026-09-24）：未同意用户协议不得拉起 OpenClaw
    try {
      await assertConsent()
    } catch (e) {
      throw new AppError(
        ERROR_CODES.OPENCLAW_NOT_READY,
        (e as Error)?.message ?? '请先同意用户协议，再启动 OpenClaw',
        { reason: 'consent-required' }
      )
    }
    const result = await clawManager.start()
    if (!result.success) {
      throw new AppError(
        ERROR_CODES.OPENCLAW_NOT_READY,
        `自动拉起 OpenClaw 失败：${result.error || '未知错误'}`,
        { reason: 'start-failed' }
      )
    }
    // 拉起成功≠就绪：clawManager.start() 返回时进程往往还在冷启动（实测首次非流式 80.3s），
    // 所以这里只回「我拉过了」，就绪判定交给客户端的轮询
    return { started: true, reason: 'started' }
  }

  const client = createGatewayClient({
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    token: GATEWAY_TOKEN,
    // 模型选择**按次解析**（不做启动快照）：Setup 完成 / 换 provider 后无需重启主进程即生效
    modelsResolver: resolveGatewayModels,
    starter,
    // 就绪预算 10 分钟是为慢冷启动留的，但进程已经退出时不该继续空转：
    // 拉起后进程消失 → ensureReady 立即失败。维护模式（doctor 迁移 / 自愈重启）
    // 期间进程句柄为空是预期状态，不能据此判死，所以一并放行。
    isGatewayProcessAlive: () =>
      clawManager.getStatus().running || clawManager.isMaintenanceActive(),
    // ── marketing 域借道（合并点）：只给 projectId 时按 Project 的 conversation_key 派生会话键 ──
    // work 域调用方始终传完整 `conv:` 键，永远不会走到这里（见 gatewayClient.resolveConversationUser）。
    // A3a：宿主不再直读营销插件库；resolver 由插件 activate 时注册到 registry。
    conversationKeyResolver: async (projectId?: string) => {
      if (!projectId) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 projectId：营销域会话键必须由 Project 派生', {
          field: 'projectId'
        })
      }
      // 宿主不再直读营销插件库：resolver 由插件 activate 时注册，停用自动摘除。
      // 插件未启用/未激活时 registry 返回 OPENCLAW_NOT_READY（不建库）。
      return resolveConversationKey(projectId)
    },
    actualPortResolver: () => readActualGatewayPort(),
    logger: (message: string) => console.log(message)
  })
  console.log(
    `[gateway] Gateway Client 就绪：${client.baseUrl}（model=${resolveGatewayModels().text}，多模态=${resolveGatewayModels().multimodal ?? '未配置'}，每请求重读配置）`
  )
  return client
}

/**
 * 取 Gateway Client 单例（Commit 01）。
 *
 * 后续 Commit 的消费者（qa / tools / reports）调 `createChatStream()` 拿 SSE 增量，
 * 再交给 `forwardGatewayStream(webContents, runId, handle)` 推给渲染进程。
 * **不要**在别处 `new GatewayClient(...)`——token 与超时参数必须来自同一处配置。
 */
export function getWorkGatewayClient(): GatewayClient {
  if (!workGatewayClient) {
    throw new Error('Gateway Client 尚未初始化（应在 app.whenReady 之后取用）')
  }
  return workGatewayClient
}

/**
 * 解析终端命令入口与配套环境变量。
 * npx 模式按用户的镜像开关注入 npm_config_registry，加快国内网络拉包。
 * openclaw 模式不额外注入 npm 配置：OpenClaw 拉起 npm 时会重置 env 里的
 * npm_config_cache（其余 npm 配置键不受影响），所以缓存/镜像源统一由便携 HOME 的
 * .npmrc 生效（见 portableNpmConfig.ts）——那是唯一能覆盖到真正 `npm install` 的入口。
 * 其余环境（HOME/USERPROFILE 指向便携 config 目录）与 openclaw 一致，
 * 企微 CLI 正是靠 USERPROFILE/.openclaw 定位本应用托管的 OpenClaw 配置。
 */
function resolveTerminalRuntime(runtime?: TerminalRuntime): { entryJs: string; env: NodeJS.ProcessEnv; error?: string } {
  const { clawJsPath, env } = getOpenClawRuntimeConfig()
  if (runtime !== 'npx') {
    return { entryJs: clawJsPath, env }
  }
  const dataDir = configManager.getDataDir()
  const nodePath = configManager.getNodePath()
  const npxJs = join(dirname(nodePath), 'node_modules', 'npm', 'bin', 'npx-cli.js')
  if (!existsSync(npxJs)) {
    return { entryJs: '', env, error: `未找到便携 npx 入口: ${npxJs}，请先完成运行环境下载` }
  }
  const registry = configManager.getConfig().useChineseMirror
    ? 'https://registry.npmmirror.com'
    : 'https://registry.npmjs.org'
  return {
    entryJs: npxJs,
    env: {
      ...env,
      npm_config_registry: registry,
      npm_config_cache: join(dataDir, 'config', '.npm-cache')
    }
  }
}

/**
 * 构造 DB Worker 客户端（Commit 02）：把 Electron 专属的路径解析（dev / 安装包 resources、
 * 便携 Node、数据目录）注入 database.ts，后者保持纯 Node 可测。
 * 惰性：构造时不建库、不 spawn（首次 work 域调用才拉 Worker）。
 */
function createWorkDatabase(): DatabaseClient {
  const dataDir = configManager.getDataDir()
  const isDev = !app.isPackaged
  const resRoot = isDev
    ? join(app.getAppPath(), 'resources')
    : join(process.resourcesPath, 'resources')
  return new DatabaseClient({
    // 3.0 用自己的库文件：2.0 的 umi-claw.db 与之同目录同名且 user_version 也=1，
    // 沿用会让迁移被跳过、3.0 的表建不出来（见 WORK_DB_FILENAME 注释）
    dbPath: join(dataDir, WORK_DB_FILENAME),
    backupDir: join(dataDir, 'backup'),
    workerScriptPath: join(resRoot, 'database', 'db-worker.mjs'),
    nodePath: configManager.getNodePath(),
    subprocessName: 'work-db-worker',
    // 启动即注册（子进程注册表）：_stopRuntimeProcesses / 退出清理先优雅停
    onSpawn: (info) => subprocessRegistry.register(info),
    logger: (message) => console.log(message)
  })
}

// ─── 4.0 插件宿主（Phase 0）─────────────────────────────────────────────────
//
// 只加载构建期登记过的插件（plugins.main.generated.ts），清单从 resources/plugins/<id>/plugin.json
// 读；启停状态存 <dataDir>/plugins-state.json。插件失败只禁用它自己，宿主继续跑。

let pluginRuntime: PluginRuntime | null = null

// ── 服务适配器（Phase 1 WP1）：窄接口，不把 manager 递给插件 ─────────────────

async function initPlugins(): Promise<void> {
  pluginRuntime = createPluginRuntime({
    dataDir: () => configManager.getDataDir(),
    nodePath: () => configManager.getNodePath(),
    resourcesRoot,
    workDatabase: () => workDatabase,
    openLegacyDatabase: (fileName, domain) =>
      openLegacyDatabase(fileName, domain as 'marketing'),
    hostOps: () =>
      createHostOpsService({
        notify: (id, payload) => showReminderNotification(id, payload as never),
        push: (_id, payload, dest) => pushReminderMessage(dest as never, payload as never),
        listPushChannels: () => listPushChannelOptions(),
        listPushTargets: (channel) => listPushTargetOptions(channel),
        locateOldDbs: () => locateLegacyDbs(configManager.getDataDir()),
        readOldDb: (info) => readLegacyDb(info as never),
        isMultimodalConfigured: () => Boolean(resolveGatewayModels().multimodal),
        // 配图 Key 回退（M3a）：模型配置页里 `ark-` 前缀的 provider key；没有则 null
        resolveImageApiKey: async () => pickArkApiKeyFromConfig(configManager.getConfig()),
        describeImageModel: async () => describeImageModelFromConfig(configManager.getConfig())
      }),
    notifications: () => createNotificationsService(),
    openclaw: () => createOpenClawService(getWorkGatewayClient),
    // 用户协议（4.1.1 宿主单源）：插件经 ctx.services.consent 读写，不碰自己的库
    // 后台任务中止登记（4.2 B3）：插件自注册，宿主不再反向依赖插件内部函数
    abort: () => abortRegistry,
    utilityProcess,
    consent: () => ({
      status: () => consentService.status(),
      grant: () => consentService.grant(),
      revoke: () => consentService.revoke()
    }),
    // P2：插件启用后补一次旧数据迁移（work 停用期间启动时读不到它的库）；P1-1：启动时也补一次
    afterEnable: async (pluginId: string) => {
      if (pluginId !== 'work') return
      const result = await consentService.migrateFromPluginDb()
      if (result.migrated) console.log('[consent] 插件启用后完成历史同意状态迁移')
    },
    encryption: safeStorage,
    ipc: ipcMain,
    appInfo: () => ({
      version: app.getVersion(),
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged
    }),
    pluginChildEntry: () => join(__dirname, 'pluginProcessChild.js'),
    pickPackage: async () => {
      const result = await dialog.showOpenDialog({
        title: '选择 .umi-plugin 安装包',
        properties: ['openFile'],
        filters: [{ name: '.umi-plugin', extensions: ['umi-plugin'] }]
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
    pickFile: async (options) => {
      const result = await dialog.showOpenDialog({
        ...(options?.title ? { title: options.title } : {}),
        ...(options?.filters ? { filters: options.filters } : {}),
        properties: ['openFile']
      })
      return { canceled: result.canceled, filePaths: result.filePaths }
    },
    subscribeResume: (callback) => {
      powerMonitor.on('resume', callback)
      return () => powerMonitor.removeListener('resume', callback)
    },
    broadcast: (channel, payload) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload)
      }
    },
    recordTelemetry: (name, fields) => telemetry?.record(name, fields),
    logger: (line) => console.log(line)
  })
  await pluginRuntime.init().then(() => consentService.migrateFromPluginDb()).catch((e) => console.warn('[consent] 启动迁移失败（不阻塞启动）：', (e as Error)?.message ?? e))
}

/**
 * 用户协议闸门（宿主单源，4.1.1）。
 *
 * 此前读**插件库优先、回落宿主库**，导致「插件库已撤销但宿主库有历史 granted」时
 * 撤销失效；且 work 停用时渲染端连状态都读不到（No handler registered）。
 *
 * 现在权威只有一个：宿主 work.db 的 app_meta（见 services/consent.ts）。
 * 插件库仅在「宿主库无结论 + 无撤销墓碑」时作为一次性迁移来源。
 */
/**
 * 便携 Node 写入探针结果（4.2 B2）。
 *
 * 4.0.1 只做了「检测 + 写日志」（console 在打包 GUI 里看不到）；
 * 这里把结果存成状态，由 `env:runtimeProbe` 推给渲染端做横幅；null = 还没探过。
 */
let runtimeProbeState: {
  ok: boolean
  reason: 'ok' | 'probe-failed' | 'timeout'
  detail?: string
  at: number
} | null = null

// 4.2 B3：后台任务中止登记表（插件 activate 时自注册）
const abortRegistry = createAbortRegistry()

const consentService = createConsentService({
  // 惰性取值：workDatabase 晚于本函数定义才创建
  hostDb: () =>
    workDatabase
      ? { metaGet: (k) => workDatabase!.metaGet(k), metaSet: (k, v) => workDatabase!.metaSet(k, v) }
      : null,
  // 只有 work 启用时才读插件库：否则会为了读一个开关把库建出来（审查 #4）
  pluginDb: () =>
    pluginRuntime?.isEnabled('work') ? pluginRuntime.pluginDbFor('work') : null,
  now: () => Date.now(),
  logger: (m) => console.log(m)
})

async function assertConsent(): Promise<void> {
  await consentService.ensure()
}

/**
 * 旧库只读客户端（Phase 3）：仅用于把老库数据搬进插件库。
 *
 * 构造廉价（不 spawn），第一次 list 才起 worker；营销旧库是 11 表 schema，
 * 所以必须带 schemaId，否则 worker 会按 work 的 8 表白名单校验。
 */
function openLegacyDatabase(fileName: string, schemaId: 'marketing'): DatabaseClient | null {
  const dataDir = configManager.getDataDir()
  // 旧库不存在就不要打开（DatabaseClient 首次 list 会把库建出来，等于给老用户凭空造一个空库）
  if (!existsSync(join(dataDir, fileName))) return null
  const isDev = !app.isPackaged
  const resRoot = isDev ? join(app.getAppPath(), 'resources') : join(process.resourcesPath, 'resources')
  return new DatabaseClient({
    dbPath: join(dataDir, fileName),
    backupDir: join(dataDir, 'backup'),
    schemaId,
    workerScriptPath: join(resRoot, 'database', 'db-worker-marketing.mjs'),
    nodePath: configManager.getNodePath(),
    subprocessName: 'legacy-marketing-db',
    logger: (message) => console.log(message)
  })
}

/** resources/ 根（dev / 打包双路径，与 createWorkDatabase 同口径） */
function resourcesRoot(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'resources')
    : join(app.getAppPath(), 'resources')
}

/**
 * 定位旧版本库（硬规则 17：只读检测，不写旧库）。
 *
 * 版本隔离：1.0 = %APPDATA%/umi-claw/data；2.0 = %APPDATA%/<2.0 dir>/data；
 * 便携态旧库在各自安装目录的 data/。这里只判断 db 文件是否存在，不打开。
 */
function locateLegacyDbs(currentDataDir: string): import('../../plugins/work/domain/wizardManager').OldDbInfo[] {
  const out: import('../../plugins/work/domain/wizardManager').OldDbInfo[] = []

  const candidates: Array<{ version: '1.0' | '2.0'; dir: string }> = []
  // 1.0 固定 appData 名
  const appDataDir = app.getPath('appData')
  candidates.push({ version: '1.0', dir: join(appDataDir, 'umi-claw', 'data') })

  // 2.0：与 3.0 **同目录同名**（%APPDATA%/UmiClaw/data/umi-claw.db）。
  // 3.0 已改用 work.db，所以同目录下的 umi-claw.db 就是 2.0 的库——
  // 必须作为候选暴露给向导，否则用户旧数据永远不可见（硬规则 17）。
  candidates.push({ version: '2.0', dir: currentDataDir })

  // 便携/同机共存：当前 dataDir 的同级或上级可能有旧版本（同目录隔离名不同）
  // 这里保守地只查 %APPDATA% 下的已知目录，避免任意扫描用户磁盘（最小出站面）
  for (const dirName of ['UmiClaw2', 'umi-claw-2']) {
    candidates.push({ version: '2.0', dir: join(appDataDir, dirName, 'data') })
  }

  for (const c of candidates) {
    const dbPath = join(c.dir, 'umi-claw.db')
    // 跳过当前库自身（3.0 现用 work.db，正常不会命中；防的是历史配置指回旧名）
    if (dbPath === join(currentDataDir, 'work.db')) continue
    if (existsSync(dbPath)) {
      out.push({ version: c.version, dbPath, present: true })
    }
  }
  return out
}

/**
 * 调用便携 Node 跑 read-old-db.mjs（只读），返回映射字段。
 * 失败（退出码非0）一律抛错，绝不静默当成功（硬规则 17）。
 */
function readLegacyDb(
  info: import('../../plugins/work/domain/wizardManager').OldDbInfo
): Promise<import('../../plugins/work/domain/wizardManager').OldDbMapping> {
  return new Promise((resolve, reject) => {
    const nodePath = configManager.getNodePath()
    const script = join(resourcesRoot(), 'database', 'read-old-db.mjs')
    execFile(
      nodePath,
      [script, '--dbPath', info.dbPath, '--version', info.version],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new AppError(ERROR_CODES.FILE_PARSE_ERROR, `旧库只读映射失败: ${stderr || err.message}`, {
              reason: 'legacy-read-failed'
            })
          )
          return
        }
        try {
          const parsed = JSON.parse(String(stdout)) as {
            mapping: Record<string, unknown>
            displayOnlyCount: number
          }
          resolve({
            callName: asString(parsed.mapping.callName),
            position: asString(parsed.mapping.position),
            department: asString(parsed.mapping.department),
            company: asString(parsed.mapping.company),
            tone: asString(parsed.mapping.tone),
            displayOnlyCount: Number(parsed.displayOnlyCount ?? 0)
          })
        } catch (e) {
          reject(new AppError(ERROR_CODES.DB_ERROR, `旧库映射输出损坏: ${(e as Error).message}`))
        }
      }
    )
  })
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

/**
 * 发本地通知（硬规则 22：三类——早上汇总 / 日报草稿 / **待办到点提醒**）。
 * 5.x 第四类安全通知「待审批」由 approvalNotifier 单独发 Notification（点击跳运行日志、
 * 正文不含摘要），不走本函数的 reminder payload/语音链路。
 * id 仅用于日志与将来的点击跳转，通知内容全在 payload 里。
 */
function showReminderNotification(
  id: string,
  payload: import('../../plugins/work/domain/reminderManager').ReminderPayload
): void {
  // 本机通知现在是**必达主通道**（待办到点提醒不看外发配置），所以这里必须**不抛**：
  // 抛出去会被 reminderManager 的逐条兜底当成「未消费」→ 每 30s 重试一次，
  // 结果是永远弹不出来还一直刷日志。不可用就记日志放过（提醒照样消费）。
  try {
    if (!Notification.isSupported()) {
      console.log(`[reminder] 本机通知不可用（isSupported=false），跳过 ${id}: ${payload.title}`)
      return
    }
    const n = new Notification({ title: payload.title, body: payload.body })
    // 点击 morning → 打开/聚焦「新的一天」页；具体路由由渲染端处理，这里只展示
    void id
    n.show()
    void triggerVoiceAutoSpeak(`${payload.title}。${payload.body}`, id)
  } catch (e) {
    console.log(`[reminder] 本机通知失败（不影响提醒消费）: ${(e as Error)?.message}`)
  }
}

/**
 * 哪些提醒算「被标记的事件」：待办到点提醒是用户逐条设的，算；
 * 早上汇总与日报草稿是固定例行通知，不算。
 */
function isTaggedEventId(id: string): boolean {
  return id === 'todo'
}

/**
 * 应用内自动朗读（2.0 的调用点只有一个入参，3.0 用 eventId 区分「被标记事件」）。
 *
 * 合并约定：`eventId` **可选**——2.0 的 `triggerVoiceAutoSpeak('OpenClaw 已停止')`
 * 直接复用本函数；不给 eventId 视为「非标记事件」（沿用 2.0 的 autoSpeak !== 'off' 语义）。
 */
async function triggerVoiceAutoSpeak(text: string, eventId?: string): Promise<void> {
  if (!voiceManager) return
  // 应用内短提示只在「三类固定通知」范围内朗读；eventId 决定它算不算被标记的事件。
  // 2.0 调用点不传 eventId：按旧行为只受 autoSpeak 开关约束（不做 tagged 过滤）。
  const taggedEligible = eventId ? isTaggedEventId(eventId) : undefined
  try {
    const settings = await voiceManager.getSettings()
    if (!settings.hasTtsKey) return
    if (taggedEligible === undefined) {
      if (settings.autoSpeak === 'off') return
    } else if (!shouldSpeakInApp({ mode: settings.autoSpeak, taggedEligible })) {
      return
    }
    const result = await voiceManager.speak({ text })
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('fish:voice:auto-speak', {
      audioId: result.audioId,
      mime: result.mime
    })
  } catch (error) {
    console.log(`[voice] 自动朗读跳过: ${(error as Error)?.message ?? String(error)}`)
  }
}

/**
 * 外发短提示（**方案 A**）：spawn OpenClaw 渠道 CLI 发一条消息。
 *
 * - 只发 payload.title + payload.body（构造上不可能带日报正文）
 * - 走与 gateway 启动同一套便携环境（buildOpenClawEnv），不另造一套路径
 * - 失败返回 { ok:false }，不抛——本地通知已送达，外发尽力而为
 */
function pushReminderMessage(
  dest: { channel: string; target: string },
  payload: import('../../plugins/work/domain/reminderManager').ReminderPayload
): Promise<import('../../plugins/work/domain/reminderManager').PushResult> {
  return new Promise((resolve) => {
    const dataDir = configManager.getDataDir()
    const nodePath = configManager.getNodePath()
    const clawJsPath = openClawPaths.clawJs(dataDir)
    if (!existsSync(nodePath) || !existsSync(clawJsPath)) {
      resolve({ ok: false, message: '未找到 OpenClaw 运行时' })
      return
    }
    const env = buildOpenClawEnv(dataDir, nodePath, { OPENCLAW_DISABLE_BONJOUR: '1' })
    const text = `${payload.title}\n${payload.body}`
    execFile(
      nodePath,
      [clawJsPath, 'message', 'send', '--channel', dest.channel, '--target', dest.target, '--message', text],
      { cwd: openClawPaths.installDir(dataDir), env, windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || '').toString().trim().slice(0, 300)
          resolve({ ok: false, message: detail || '外发命令失败' })
          return
        }
        resolve({ ok: true })
      }
    )
  })
}

/**
 * 列出可推送渠道及其配置状态（供外发下拉）。
 *
 * 「已配置」的判定依据：
 * - feishu / wecom：app.json 里 `channels.<key>` 必填凭证已填齐（与渠道页同口径）
 * - openclaw-weixin：插件已装 **且** 已有登录账号（走终端登录，不存 app.json）
 * - dingtalk：OpenClaw 无实现，永远 supported=false（仅用于提示）
 */
async function listPushChannelOptions(): Promise<
  import('../../plugins/work/domain/reminderManager').PushChannelOption[]
> {
  const appCfg = configManager.getConfig()
  const uiChannels = (appCfg.channels ?? {}) as Record<string, Record<string, unknown> | undefined>
  const filled = (key: string, fields: string[]): boolean => {
    const cfg = uiChannels[key]
    if (!cfg) return false
    return fields.every((f) => String(cfg[f] ?? '').trim() !== '')
  }

  // 微信：插件 + 登录账号双条件
  let weixinReady = false
  try {
    const accountsFile = join(configManager.getDataDir(), 'config', '.openclaw', 'openclaw-weixin', 'accounts.json')
    if (existsSync(accountsFile)) {
      const list = JSON.parse(readFileSync(accountsFile, 'utf-8')) as unknown
      weixinReady = Array.isArray(list) && list.length > 0
    }
  } catch {
    weixinReady = false
  }

  return [
    { channel: 'feishu', label: '飞书', configured: filled('feishu', ['appId', 'appSecret']), supported: true },
    { channel: 'wecom', label: '企业微信', configured: filled('wecom', ['corpId', 'agentId', 'secret']), supported: true },
    { channel: 'openclaw-weixin', label: '微信', configured: weixinReady, supported: true },
    { channel: 'dingtalk', label: '钉钉', configured: filled('dingtalk', ['appKey', 'appSecret']), supported: false }
  ]
}

/**
 * 列出某渠道下 OpenClaw **已经知道**的推送目标（用户不需手填）。
 *
 * 来源：OpenClaw 的 agent 库 `conversations` 表——它记住「谁跟它说过话」，
 * 每条含 `channel` / `delivery_target` / `kind`。取最近若干条，新→旧。
 *
 * 用便携 node 子进程读（同 clawManager 先例）：Electron 30 内置 node 未必启用 `node:sqlite`。
 * 只读打开，绝不写入。
 */
async function listPushTargetOptions(
  channel: string
): Promise<import('../../plugins/work/domain/reminderManager').PushTargetOption[]> {
  const dataDir = configManager.getDataDir()
  const nodePath = configManager.getNodePath()
  if (!existsSync(nodePath)) return []

  // agent 库路径：config/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite
  const agentsDir = join(dataDir, 'config', '.openclaw', 'agents')
  if (!existsSync(agentsDir)) return []
  const dbPaths: string[] = []
  try {
    for (const agentId of readdirSync(agentsDir)) {
      const p = join(agentsDir, agentId, 'agent', 'openclaw-agent.sqlite')
      if (existsSync(p)) dbPaths.push(toPosix(p))
    }
  } catch {
    return []
  }
  if (!dbPaths.length) return []

  const script = [
    'const { DatabaseSync } = require("node:sqlite");',
    'const out = [];',
    'for (const dbPath of process.argv.slice(1)) {',
    '  try {',
    '    const db = new DatabaseSync(dbPath, { readOnly: true });',
    '    const rows = db.prepare("SELECT channel, delivery_target, kind, label, updated_at FROM conversations WHERE channel = ? ORDER BY updated_at DESC LIMIT 20").all(process.env.UCLawChannel);',
    '    for (const r of rows) out.push(r);',
    '    db.close();',
    '  } catch (e) {}',
    '}',
    'process.stdout.write(JSON.stringify(out));'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      nodePath,
      ['-e', script, ...dbPaths],
      {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, UCLawChannel: channel }
      },
      (err, stdout) => {
        if (err) {
          console.log(`[push] 读取目标失败: ${err.message}`)
          resolve([])
          return
        }
        try {
          const raw = JSON.parse(String(stdout || '[]')) as Array<Record<string, unknown>>
          // 去重（同一目标可能出现在多个 agent 库），保留最新
          const seen = new Set<string>()
          const out: import('../../plugins/work/domain/reminderManager').PushTargetOption[] = []
          for (const r of raw) {
            const target = String(r.delivery_target ?? '').trim()
            if (!target || seen.has(target)) continue
            seen.add(target)
            const kind = r.kind === 'group' ? 'group' : 'direct'
            const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim() : ''
            out.push({
              target,
              label: label || (kind === 'group' ? '群聊' : '私聊'),
              kind,
              updatedAt: Number(r.updated_at ?? 0)
            })
          }
          resolve(out)
        } catch {
          resolve([])
        }
      }
    )
  })
}

// 标记：关闭确认对话框是否正在等待用户选择，避免重复弹出
let closeConfirmPending = false

/**
 * OpenClaw 更新在途标记。更新要独占状态库（npm 安装 / update repair /
 * doctor 迁移 / 启动探针都不能与外部启动并发），期间手动启动、重启与
 * 网关客户端的自动拉起一律先挡下，避免再出现「doctor 跑到一半网关抢锁」。
 */
let envUpdateInFlight = false
const UPDATE_IN_PROGRESS_ERROR = 'OpenClaw 正在更新，请等待更新完成后再启动'

/** 数据目录「立即重启」只允许触发一次：连点/双发不能把 relaunch 排两次（会拉起两个实例） */
let dataDirRestartPending = false

/**
 * 统一的应用退出流程：标记退出、清理终端会话并停止 OpenClaw
 */
function quitApp(): void {
  ;(app as any).isQuiting = true
  terminalSessions.killAll()
  // 按设置决定「停止网关」还是「保留网关后台运行」（保留时下次启动直接复用，跳过冷启动）
  clawManager.handleAppQuit().finally(() => app.quit())
}

/**
 * 根据配置同步系统开机自启项。
 * openAtLogin=true 时随系统启动；openAsHidden 让应用启动后直接驻留托盘（后台运行）。
 * 打包环境下才真正生效，开发环境跳过以免把 electron.exe 注册进启动项。
 */
function applyLoginItemSettings(launchOnBoot: boolean): void {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    try {
      app.setLoginItemSettings({
        openAtLogin: launchOnBoot,
        openAsHidden: launchOnBoot
      })
    } catch (err) {
      console.error('[Main] 设置开机自启失败:', err)
    }
  }
}

/**
 * 处理主窗口关闭事件，根据配置项 closeAction 决定行为：
 *  - 'exit' : 退出应用并停止 OpenClaw
 *  - 'tray' : 最小化到系统托盘后台运行
 *  - 'ask'  : 弹出确认对话框询问用户（可记住选择）
 * 当 minimizeToTray 为 false 时，'ask'/'tray' 一律直接退出。
 */
function handleWindowClose(e: Electron.Event): void {
  // 已进入退出流程（托盘退出、before-quit 等），放行让窗口真正关闭
  if ((app as any).isQuiting) {
    return
  }

  const config = configManager.getConfig()
  const closeAction = config.closeAction ?? 'ask'
  const minimizeToTray = config.minimizeToTray !== false

  // 未开启托盘驻留时，关闭即退出
  if (!minimizeToTray) {
    e.preventDefault()
    quitApp()
    return
  }

  if (closeAction === 'exit') {
    e.preventDefault()
    quitApp()
    return
  }

  if (closeAction === 'tray') {
    e.preventDefault()
    mainWindow?.hide()
    return
  }

  // closeAction === 'ask'：交给渲染层弹出确认对话框
  e.preventDefault()
  if (closeConfirmPending) {
    return
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    closeConfirmPending = true
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('window:close-request')
  } else {
    quitApp()
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    icon: app.isPackaged
      ? join(process.resourcesPath, 'resources', 'icon.ico')
      : join(__dirname, "../../resources/icon.ico"),
    width: 1100,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false, // 自定义标题栏
    backgroundColor: '#0f1117',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // 通知抑制依赖「窗口是否聚焦」：聚焦/失焦都重新评估一次（聚焦在 /logs 时只更角标）
  mainWindow.on('focus', () => refreshApprovalPendingNotifications?.())
  mainWindow.on('blur', () => refreshApprovalPendingNotifications?.())
  // 页面重载才作废渲染端 ready；**不能用 did-start-loading**：Vue Router 的 hash 跳转
  // 也会触发它（Electron 视为导航开始），会把 ready 误置为 false 且页面并不会重载，
  // 结果之后所有通知点击都只暂存、不投递（真机踩过）。
  mainWindow.webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    logApprovalDiag(`页面重载：${String(url).slice(0, 120)}`)
    currentApprovalRoute = ''
    approvalOpenRelay?.rendererGone()
  })

  mainWindow.on('ready-to-show', () => {
    // 开机自启（openAsHidden）场景下不弹出窗口，直接后台驻留托盘
    const launchedAtLogin = app.getLoginItemSettings().wasOpenedAsHidden
    if (!launchedAtLogin) {
      mainWindow!.show()
    }
  })

  mainWindow.on('close', (e) => {
    handleWindowClose(e)
  })

  // 窗口完全关闭时，清理资源
  mainWindow.on('closed', () => {
    terminalSessions.killAll()
    currentApprovalRoute = ''
    approvalOpenRelay?.rendererGone()
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 仅放行 http/https，拦截 file://、javascript: 等危险协议
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadURL('app://renderer/index.html')
  }
}

function createTray(): void {
  // 增加图标加载的错误处理，防止因图标缺失导致崩溃
  let icon: Electron.NativeImage
  try {
    const iconPath = app.isPackaged
      ? join(process.resourcesPath, 'resources', 'tray.png')
      : join(__dirname, '../../resources/tray.png')
    if (!existsSync(iconPath)) {
      //  fallback 或者使用默认图标，这里假设必须存在，若不存在则使用空图像防止崩溃
      console.warn('Tray icon not found at:', iconPath)
      icon = nativeImage.createEmpty()
    } else {
      icon = nativeImage.createFromPath(iconPath)
    }
  } catch (e) {
    console.error('Failed to load tray icon', e)
    icon = nativeImage.createEmpty()
  }

  // 确保图标尺寸合适
  const resizedIcon = icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 })
  tray = new Tray(resizedIcon)

  const updateMenu = (running: boolean) => {
    const menu = Menu.buildFromTemplate([
      {
        label: running ? '🟢 OpenClaw 运行中' : '🔴 OpenClaw 已停止',
        enabled: false
      },
      { type: 'separator' },
      {
        label: '显示主窗口',
        click: () => {
          mainWindow?.show()
          mainWindow?.focus()
        }
      },
      {
        label: running ? '停止服务' : '启动服务',
        click: async () => {
          if (running) {
            await clawManager.stop()
          } else {
            // 硬性闸门：未同意用户协议不得启动（与 IPC 同口径）
            try {
              await assertConsent()
              await clawManager.start()
            } catch (e) {
              console.error('[Tray] 启动被拒:', (e as Error)?.message)
            }
          }
        }
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          ; (app as any).isQuiting = true
          clawManager.handleAppQuit().finally(() => app.quit())
        }
      }
    ])
    tray!.setContextMenu(menu)
  }

  tray.setToolTip('Umi Claw')
  updateMenu(false)
  tray.on('click', () => {
    mainWindow?.show()
    mainWindow?.focus()
  })

  // 监听状态变化更新托盘
  clawManager.on('statusChange', (running: boolean) => updateMenu(running))
}

// ─── marketing DB Worker wiring（Electron 相关路径解析集中在这里） ───────────────

function registerIpcHandlers(): void {
  // 窗口/版本/日志/外链/对话框/Obsidian（4.1 WP5-a 拆到 ipc/host/misc.ts）
  registerMiscIpc({
    getMainWindow: () => mainWindow,
    setCloseConfirmPending: (pending) => {
      closeConfirmPending = pending
    },
    saveCloseAction: (action) => {
      void configManager.saveConfig({ closeAction: action }, { skipSync: true })
    },
    quitApp,
    getLogs: () => clawManager.getLogs(),
    clearLogs: () => clawManager.clearLogs(),
    obsidian: () => obsidianManager
  })
  // 技能 / 渠道插件（4.1 WP5-a 第二批拆到 ipc/host/{skills,channels}.ts）
  registerSkillsIpc(ipcMain, {
    listSkills: () => clawManager.listSkills(),
    installSkill: (skillId) => clawManager.installSkill(skillId as never),
    uninstallSkill: (skillId) => clawManager.uninstallSkill(skillId as never),
    getInstalledSkills: () => configManager.getInstalledSkills(),
    toggleSkillStatus: (id, enabled) =>
      configManager.toggleSkillStatus(id as never, enabled as never),
    removeSkill: (id) => configManager.removeSkill(id),
    importSkillZip: () => configManager.importSkillZip(),
    dropPendingUpdate: (id) => skillSyncService.dropPendingUpdate(id),
    probeFromRemote: () => skillSyncService.probeFromRemote(),
    installSkills: (ids) => skillSyncService.installSkills(ids),
    applyUpdates: (ids) => skillSyncService.applyUpdates(ids),
    getPendingUpdates: () => skillSyncService.getPendingUpdates()
  })
  registerChannelsIpc(ipcMain, {
    isPluginInstalled: (pluginId) => channelManager.isPluginInstalled(pluginId),
    installPlugin: (pluginPkg) => channelManager.installPlugin(pluginPkg),
    prepareQQBotLogin: () => channelManager.prepareQQBotLogin(),
    getChannelStatuses: () => channelManager.getChannelStatuses(),
    ensureChannelPlugin: (key, force) => channelManager.ensurePlugin(key, { force }),
    getChannelPluginPresence: () => channelManager.getChannelPluginPresence()
  })
  // 应用配置（4.1 WP5-a 第三批拆到 ipc/host/config.ts）
  registerConfigIpc(ipcMain, {
    getConfig: () => configManager.getConfig(),
    saveConfig: (config) => configManager.saveConfig(config),
    resetConfig: () => configManager.resetConfig(),
    applyLoginItemSettings,
    getDataDir: () => configManager.getDataDir(),
    getPresetModels: (configName) => configManager.getPresetModels(configName),
    refreshModelPresets: () => configManager.refreshModelPresets(),
    getModelPresetsInfo: () => configManager.getModelPresetsInfo(),
    openDataDir: (dir) => shell.openPath(dir),
    recordTelemetry: (name, fields) => telemetry?.record(name, fields)
  })

  // 审批面：常驻路由（WS，真正能被 OpenClaw 投递）+ CLI 只读兜底
  // pending 变化 → 系统通知（同一 id 只弹一次）+ 渲染端角标；点击通知跳运行日志并聚焦
  // 保持通知对象引用直到审批解决/被点击/被新通知挤出：Windows 上 toast 超时收进通知中心
  // 也会触发 close 事件，若在 close 里释放引用，解决时就无法把通知中心里的条目移除
  const activeApprovalNotifications = new Set<Notification>()
  // approvalId → 通知对象：pending 被解决/断线清空时主动 close，避免旧通知留在系统通知中心被点到
  const notificationByApprovalId = new Map<string, Notification>()
  // P0-2：通知点击的 open 投递中继（渲染端未就绪时保存，ready 后重放）
  const openRelay = createApprovalOpenRelay({
    send: (approvalId) => {
      const win = mainWindow
      // 抛错而不是静默 return：send 若"假成功"，中继会把 id 当已投递丢掉、也不留 pending
      if (!win || win.isDestroyed()) throw new Error('主窗口不可用，无法投递 approvals:open')
      win.webContents.send('approvals:open', { id: approvalId })
      logApprovalDiag(`投递 approvals:open：id=${approvalId}`)
    },
    logger: (line) => logApprovalDiag(`中继：${line}`)
  })
  approvalOpenRelay = openRelay
  const approvalNotifier = createApprovalNotifier({
    // 聚焦在运行日志页时不弹系统通知（只更新角标）：用户正看着审批卡片，不需要再被 toast 打扰
    shouldNotify: () => {
      const win = mainWindow
      const focused = !!win && !win.isDestroyed() && win.isFocused()
      return !shouldSuppressApprovalToast(focused, currentApprovalRoute)
    },
    notify: ({ approvalId, title, body }) => {
      try {
        if (!Notification.isSupported()) return
        const notification = new Notification({ title, body, silent: true })
        activeApprovalNotifications.add(notification)
        notificationByApprovalId.set(approvalId, notification)
        while (activeApprovalNotifications.size > 20) {
          const oldest = activeApprovalNotifications.values().next().value as Notification | undefined
          if (!oldest) break
          // 丢引用前先尝试从系统通知中心移除，避免第 21+ 条永远清不掉
          try {
            oldest.close()
          } catch {
            // 忽略：只是清理旧引用
          }
          activeApprovalNotifications.delete(oldest)
          for (const [id, mapped] of notificationByApprovalId) {
            if (mapped === oldest) notificationByApprovalId.delete(id)
          }
        }
        const release = (): void => {
          activeApprovalNotifications.delete(notification)
          if (notificationByApprovalId.get(approvalId) === notification) {
            notificationByApprovalId.delete(approvalId)
          }
        }
        // 注意：Windows 上 toast 超时收进通知中心也会触发 close。这里**不能**删引用表——
        // 审批解决时还要靠这个对象 close() 才能把通知中心里的条目移除（真机对抗审查 P1）。
        notification.on('close', () => logApprovalDiag(`系统通知收起：id=${approvalId}`))
        notification.on('failed', (_event, error) => {
          release()
          logApprovalDiag(`系统通知未送达：${error ?? 'unknown'}`)
        })
        notification.on('click', () => {
          release()
          const win = mainWindow
          if (!win || win.isDestroyed()) {
            // 防御分支：当前关闭到托盘只 hide 不销毁（正常不会走到这里）；真销毁时重建窗口，
            // 等渲染端 ready 后由中继重放 approvals:open
            createWindow()
          } else {
            if (win.isMinimized()) win.restore()
            win.show()
            win.focus()
          }
          // 旧通知留存在系统通知中心时，点它对应的审批可能已解决：只把窗口带到前台，
          // 不再要求渲染端高亮一个不存在的行（否则用户看到"点了没反应"）。
          // 断线瞬断时宿主 pending 可能被清空但网关侧仍 pending → 仍按待审批打开。
          const routeStatus = approvalRoute.status()
          let pendingIds: string[] = []
          try {
            pendingIds = approvalRoute.list().map((item) => item.id)
          } catch {
            // 路由状态读取失败按"仍待审批"处理，宁可多一次高亮尝试
          }
          const stillPending = shouldOpenApproval(approvalId, routeStatus.connected, pendingIds)
          logApprovalDiag(
            `通知点击：id=${approvalId} pending=${stillPending ? 'yes' : 'no'} relayReady=${openRelay.isRendererReady() ? 'yes' : 'no'}`
          )
          if (stillPending) {
            openRelay.open(approvalId)
          } else {
            // 过期/已解决通知被点到：仍把用户带到运行日志页（不要求高亮），避免"点了完全没反应"；
            // 走中继的 fallback，页面正在重载时会在 ready 后重放
            openRelay.openFallback()
          }
        })
        notification.show()
        logApprovalDiag(`系统通知已弹出：id=${approvalId}`)
      } catch (error) {
        logApprovalDiag(`系统通知失败（不影响审批）：${(error as Error)?.message ?? error}`)
      }
    },
    onCount: (count) => {
      const win = mainWindow
      if (!win || win.isDestroyed()) return
      win.webContents.send('approvals:pending', { count })
    },
    logger: (line) => console.log(line)
  })
  const approvalRoute = createApprovalRoute({
    nodePath: () => configManager.getNodePath(),
    scriptPath: () => join(resourcesRoot(), 'approval-route.mjs'),
    gatewayUrl: () => `ws://127.0.0.1:${configManager.getConfig().port || 3213}`,
    gatewayToken: () => readGatewayToken(configManager.getDataDir()),
    logger: (line) => console.log(line),
    onPendingChange: (entries) => {
      approvalNotifier.update(entries)
      // 只有「路由仍连接」时 pending 差集才说明审批真的被解决 → 关掉对应系统通知；
      // 断线/重连窗口（offline/reset）不关，否则仍在等待的审批通知会被误清且不再补弹
      // （审批通知去重不会重弹）。纯判定在 services/approvalNotifyPolicy，可被 accept 锁行为。
      const routeConnected = approvalRoute.status().connected
      const idsToClose = notificationIdsToClose({
        routeConnected,
        pendingIds: entries.map((item) => item.id),
        notifiedIds: [...notificationByApprovalId.keys()]
      })
      for (const id of idsToClose) {
        const notification = notificationByApprovalId.get(id)
        if (!notification) continue
        try {
          notification.close()
        } catch {
          // 通知已关闭/不支持 close：忽略，下面从引用表里摘掉即可
        }
        notificationByApprovalId.delete(id)
        activeApprovalNotifications.delete(notification)
        logApprovalDiag(`关闭已解决审批的通知：id=${id}`)
      }
    }
  })
  approvalRoute.start()
  app.on('before-quit', () => approvalRoute.stop())
  // P0-2：渲染端上报路由/ready。路由用于通知抑制；ready 用于重放启动早期点击丢的 approvals:open。
  refreshApprovalPendingNotifications = () => approvalNotifier.update(approvalRoute.list())
  registerAppRouteIpc(ipcMain, {
    // 桌宠窗口复用同一渲染端，会发同样的报文：只认主窗口 sender
    isPrimarySender: (event) => {
      const win = mainWindow
      if (!win || win.isDestroyed()) return false
      return (event as { sender?: unknown } | null)?.sender === win.webContents
    },
    onRouteChanged: (path) => {
      currentApprovalRoute = path
      logApprovalDiag(`路由上报：${path}`)
      // 离开 /logs 后重新评估：被抑制过的 pending 这时才补通知（已通知过的不重复）
      refreshApprovalPendingNotifications?.()
    },
    onRendererReady: () => {
      logApprovalDiag(`渲染端 ready：待重放=${openRelay.pendingOpenId() || 'none'}`)
      openRelay.rendererReady()
      refreshApprovalPendingNotifications?.()
    },
    onRendererDiag: (message) => logApprovalDiag(`[renderer] ${message}`)
  })
  registerApprovalIpc(ipcMain, {
    client: createApprovalClient({
      dataDir: () => configManager.getDataDir(),
      nodePath: () => configManager.getNodePath(),
      // P0：App 网关端口（默认 3213）必须传给 CLI，否则 CLI 探 18789
      port: () => configManager.getConfig().port || 3213
    }),
    route: approvalRoute,
    setGate: async (enabled) => applyApprovalGateConfig(approvalGateTarget(configManager.getDataDir(), resourcesRoot()), enabled)
  })

  // OpenClaw 进程管理（4.1 WP5-a 第四批拆到 ipc/host/claw.ts）
  registerClawIpc(ipcMain, {
    isEnvUpdateInFlight: () => envUpdateInFlight,
    envUpdateInProgressError: UPDATE_IN_PROGRESS_ERROR,
    assertConsent,
    start: () => clawManager.start(),
    stop: () => clawManager.stop(),
    getStatus: () => clawManager.getStatus(),
    waitReady: (timeoutMs) => clawManager.waitReady(timeoutMs),
    getPort: () => configManager.getConfig().port || 3213,
    openExternal: (url) => shell.openExternal(url),
    configDir: (dir) => openClawPaths.configDir(dir),
    getDataDir: () => configManager.getDataDir(),
    getHomeDir: () => app.getPath('home'),
    fileExists: (path) => existsSync(path),
    readFile: (path) => readFileSync(path, 'utf-8'),
    log: (line) => console.log(line)
  })
  registerModelConnectionIpc(ipcMain)

  // 环境初始化 / OpenClaw 更新 / Node 更新（4.1 WP5-a 第六批拆到 ipc/host/env.ts）
  registerEnvIpc(ipcMain, {
    download: {
      checkEnvironment: () => downloadManager.checkEnvironment(),
      initEnvironment: (options) => downloadManager.initEnvironment(options),
      updateOpenClaw: (options) => downloadManager.updateOpenClaw(options),
      restoreOpenClawBackup: () => downloadManager.restoreOpenClawBackup(),
      discardOpenClawBackup: () => downloadManager.discardOpenClawBackup(),
      checkLatestVersion: (options) => downloadManager.checkLatestVersion(options as never),
      getEnvInfo: () => downloadManager.getEnvInfo(),
      getNodeVersions: (options) => downloadManager.getNodeVersions(options as never),
      updateNodeRuntime: (options) => downloadManager.updateNodeRuntime(options)
    },
    claw: {
      getStatus: () => clawManager.getStatus(),
      start: () => clawManager.start(),
      stop: () => clawManager.stop(),
      prepareForDoctor: () => clawManager.prepareForDoctor(),
      readSchemaVersions: () => clawManager.readSchemaVersions(),
      runDoctorFix: () => clawManager.runDoctorFix(),
      probeStartup: (isReady) => clawManager.probeStartup(isReady)
    },
    gatewayReady: () => getWorkGatewayClient().getStatus().then((status) => status.ready),
    // 4.2 B2：便携 Node 写入探针结果（渲染端据此显示横幅 + 一键重装）
    runtimeProbe: () => runtimeProbeState,
    decideRollback,
    setUpdateInFlight: (value) => {
      envUpdateInFlight = value
    },
    // 5.0：环境初始化/更新成功后，此前因便携 Node 缺失而激活失败的插件自动重试一次
    // （没有这一步，用户完成初始化后插件页仍显示「加载失败」，只能重启 App）
    retryFailedPlugins: () => pluginRuntime?.retryFailedPlugins() ?? Promise.resolve([])
  })

  // 数据目录查看 / 更改 / 重启应用（5.0：环境初始化页「数据目录」卡）
  // 覆盖文件写在 userData（不随数据目录搬走）；重启才生效，不自动迁移/删除任何数据
  registerDataDirIpc(ipcMain, {
    getCurrent: () => configManager.getDataDir(),
    getOverride: () => readDataDirOverride(app.getPath('userData')),
    getOverrideUnusable: () => configManager.getDataDirOverrideUnusable(),
    chooseDirectory: async (defaultPath) => {
      const result = await dialog.showOpenDialog({
        title: '选择数据目录',
        defaultPath,
        properties: ['openDirectory', 'createDirectory']
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
    setOverride: (dir) => {
      const written = writeDataDirOverride(app.getPath('userData'), dir)
      return written.ok
        ? { ok: true, dataDir: written.dataDir }
        : { ok: false, code: 'VALIDATION_ERROR', error: written.error }
    },
    restart: () => {
      // 连点/双发防护：relaunch 排两次会拉起两个实例（第二个虽被单实例锁挡住，但会短暂抢焦点）
      if (dataDirRestartPending) return
      dataDirRestartPending = true
      // 延迟 200ms 再动手：先让本次 IPC 回执回到渲染端（invoke 的 Promise 要 settle），
      // 否则「立即重启」按钮会卡在 loading。
      setTimeout(() => {
        // app.exit(0) **不触发 before-quit**：直接退会跳过 performQuitCleanup 的全部清理
        // （插件 disposeHost/flushConfig/disposeDb、终端 killAll、abortRegistry、
        // 子进程注册表、网关 handleAppQuit），可能残留 worker/网关并丢未落盘配置。
        // 所以先走与正常退出一模一样的清理，清理完成后再 relaunch + exit。
        void performQuitCleanup().finally(() => {
          app.relaunch()
          app.exit(0)
        })
      }, 200)
    },
    logger: (line) => console.log(line)
  })

  // 运行指标（本地埋点汇总 + 开关；只读、不上报）
  registerTelemetryIpc(ipcMain, {
    summary: () => telemetry?.summary() ?? emptySummary(false),
    isEnabled: () => telemetry?.isEnabled() ?? false,
    setEnabled: (enabled) => telemetry?.setEnabled(enabled)
  })

  // 诊断包：保存框 → 收集环境/脱敏配置/日志尾部/审计尾部/埋点汇总 → zip
  registerDiagnosticsIpc(ipcMain, {
    defaultFileName: () => `umi-diagnostics-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.zip`,
    defaultDir: () => {
      try {
        return app.getPath('downloads')
      } catch {
        try {
          return app.getPath('documents')
        } catch {
          return app.getPath('home')
        }
      }
    },
    chooseSavePath: async (defaultPath) => {
      const result = await dialog.showSaveDialog({
        title: '保存诊断包',
        defaultPath,
        filters: [{ name: 'Zip', extensions: ['zip'] }]
      })
      return result.canceled ? null : result.filePath ?? null
    },
    build: (zipPath, options) =>
      createSupportBundle({
        dataDir: () => configManager.getDataDir(),
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.versions.node,
        electronVersion: process.versions.electron ?? '',
        getConfig: () => configManager.getConfig(),
        // 只取聚合（skipAudit 避免在导出时全量读 plugin-audit.log）
        getTelemetrySummary: telemetry ? () => telemetry?.summary({ skipAudit: true }) : undefined
      }).build(zipPath, options)
  })

  // 终端 / PTY（4.1 WP5-a 第五批拆到 ipc/host/terminal.ts）
  registerTerminalIpc(ipcMain, {
    spawn,
    getRuntimeConfig: () => getOpenClawRuntimeConfig(),
    resolveRuntime: (runtime) =>
      resolveTerminalRuntime(runtime as TerminalRuntime | undefined),
    sessions: terminalSessions.sessions,
    killSession: id => terminalSessions.killSession(id),
    killAll: () => terminalSessions.killAll(),
    send: (channel, payload) => {
      mainWindow?.webContents.send(channel, payload as never)
    },
    log: (line) => console.log(line),
    logError: (...args) => console.error(...args)
  })
  // 用户协议闸门（宿主单源）：与 work 插件启停解耦。
  // 此前渲染端只能走 work:wizard:*，work 停用即 No handler registered。
  registerConsentIpc(ipcMain, { consent: consentService })
  // 旧库导入状态 / 重试入口（4.0.2 P2：失败对用户可见 + 一键重试）
  registerImportStatusIpc(ipcMain, {
    listStatuses: () =>
      ['work', 'marketing']
        .map((id) => readImportStatus(join(configManager.getDataDir(), 'plugins', id)))
        .filter((s) => Boolean(s)),
    retry: (pluginId) => runLegacyImportRetry(pluginId)
  })
}

// ─── 推送日志到渲染进程 ────────────────────────────────────────────────────────

function setupLogForwarding(): void {
  // 确保移除旧监听器以防止重复绑定（如果此函数可能被多次调用）
  // 由于是在 app.whenReady 中调用一次，通常没问题，但加上保护更好

  const logHandler = (line: string, type: 'stdout' | 'stderr') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('claw:log', { line, type, time: Date.now() })
    }
  }

  const statusHandler = (running: boolean, port?: number) => {
    const full = clawManager.getStatus()
    // 5.x P1：网关就绪事件（只记真实冷启动耗时；adopt 复用的网关没有 startupMs，跳过）
    if (
      telemetry &&
      running &&
      full.ready &&
      full.startedAt &&
      typeof full.startupMs === 'number' &&
      telemetryGatewayGeneration !== full.startedAt
    ) {
      telemetryGatewayGeneration = full.startedAt
      telemetry.record('gateway_ready', { spawnToReadyMs: Math.round(full.startupMs) })
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      // 转发全量状态（含 maintenance）：doctor 修复期间 running 不变，
      // 但前端要能据此把「已停止」细化为「修复中」，避免用户以为卡死。
      mainWindow.webContents.send('claw:statusChange', {
        running,
        port,
        maintenance: full.maintenance,
        // ready/starting 一起推：长启动（分钟级）期间前端要能实时从「启动中」翻到「已就绪」
        ready: full.ready,
        starting: full.starting,
        startedAt: full.startedAt,
        startupMs: full.startupMs,
        bootPhase: full.bootPhase,
        estimateStartupMs: full.estimateStartupMs
      })
      // 2.0 营销域：网关停止时播一句提示（eventId 可省，见 triggerVoiceAutoSpeak 签名）
      if (!running) void triggerVoiceAutoSpeak('OpenClaw 已停止')
    }
  }

  clawManager.on('log', logHandler)
  channelManager.on('log', (line: string, type: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('claw:log', { line, type, time: Date.now() })
    }
  })
  clawManager.on('statusChange', statusHandler)

  downloadManager.on('progress', (progress: any) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('env:progress', progress)
    }
  })
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      bypassCSP: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  }
])
if (app.isPackaged) {
  const exeDir = dirname(app.getPath('exe'))
  if (existsSync(join(exeDir, 'data'))) {
    // 便携模式（U 盘等，与 configManager 的便携判定一致）：
    // Electron 用户数据同样跟随 exe，保证换机器数据完整
    const portableUserData = join(exeDir, 'context-data')
    app.setPath('userData', portableUserData)
    app.setPath('sessionData', portableUserData)
  } else {
    // 普通安装：用户数据放 %APPDATA%\UmiClaw（与安装目录分离，
    // NSIS 更新时会清空安装目录，用户数据放里面会被一并清掉）
    const appDataRoot = join(app.getPath('appData'), 'UmiClaw')
    app.setPath('userData', appDataRoot)
    app.setPath('sessionData', appDataRoot)
  }
} else if (
  process.env.UMI_STARTUP_PROBE === '1' ||
  process.env.UMI_ISOLATION_PROBE === '1' ||
  process.env.UMI_INSTALL_PROBE === '1'
) {
  // E2E 探针必须用独立 userData：否则会和正在运行的 dev 实例抢单实例锁，
  // 进程拿不到锁直接 exit 0，测试只看到“marker 未写”而误判。
  // 优先级：CLAW_DATA_DIR（测试传入）> --user-data-dir（被这里覆盖）> 仓库内 fallback。
  const probeRoot = process.env.CLAW_DATA_DIR || join(__dirname, '../../.probe-user-data')
  const probeUserData = join(probeRoot, 'user-data')
  app.setPath('userData', probeUserData)
  app.setPath('sessionData', probeUserData)
} else {
  // 开发环境下保持默认，或者指向项目内的临时夹
  app.setPath('userData', join(__dirname, '../../.dev-user-data'))
}

// 单实例（4.0.1 P4）：必须在 userData 定向之后请求（锁按 userData 生效）。
// 两个实例同指一个 dataDir 时：character/kv.json 的「写临时文件再改名」没有跨进程保护，
// 插件 KV 的整文件 flush 也会互相覆盖。拿不到锁的第二个实例直接退出；
// 它的启动请求转给第一个实例（把窗口唤到前台）。
singleInstanceLock = app.requestSingleInstanceLock()
if (!singleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = mainWindow
    if (!win) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
  })
}

// ─── App 生命周期 ──────────────────────────────────────────────────────────────

// 注（合并点）：2.0 在这里还有一份单参 triggerVoiceAutoSpeak，已删除；
// 统一用上面那份（eventId 可选，兼容 2.0 的单参调用）。

app.whenReady().then(async () => {
  // 单实例守卫（4.0.1 P4）：拿不到锁时上方已 app.quit()，但 whenReady 仍可能被触发；
  // 这里必须立刻返回，绝不能在第二个实例里建窗口/拉 DB worker/激活插件（会同写一个 dataDir）。
  if (!singleInstanceLock) return
  electronApp.setAppUserModelId('com.clawdesktop.app')

  // Phase 0 启动级 E2E：只验证真实 Electron app 能走到 whenReady 并正常退出。
  // 放在窗口/DB/网关初始化之前，避免测试把用户真实 dataDir 或网关拉起来。
  // 打包版不设这个 env 就完全无行为；它只服务 `test/startup.e2e.mjs`。
  if (process.env.UMI_STARTUP_PROBE === '1') {
    const probeDir = process.env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    writeFileSync(
      join(probeDir, 'startup-probe.json'),
      JSON.stringify({ ok: true, version: app.getVersion(), at: Date.now() })
    )
    app.quit()
    return
  }

  // C5 真机探针：真实 .umi-plugin 安装 → staging child → utilityProcess 启动 → invoke。
  if (!app.isPackaged && process.env.UMI_INSTALL_PROBE === '1') {
    const probeDir = process.env.UMI_INSTALL_PROBE_DIR || process.env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    const packageFile = process.env.UMI_INSTALL_PACKAGE
    let serviceBridge: any = null
    const manager = createPluginIsolationManager({
      fork: createUtilityProcessFork(utilityProcess),
      hostVersion: app.getVersion(),
      buildEnv: (spec) =>
        buildPluginPermissionEnv({
          pluginDir: spec.packageDir,
          dataDir: spec.dataDir,
          cwd: dirname(spec.entry),
          permissions: spec.permissions ?? {},
          extraReadDirs: [dirname(spec.entry), process.resourcesPath, app.getAppPath()]
        }),
      logger: (line) => console.error('[install-probe]', line),
      serviceCall: (id, service, method, args) => serviceBridge!.call(id, service, method, args)
    })
    try {
      if (!packageFile) throw new Error('缺少 UMI_INSTALL_PACKAGE')
      const installed = installPluginPackage({
        dataDir: probeDir,
        packageFile,
        allowSelfSigned: true,
        stagingChildSource: join(__dirname, 'pluginProcessChild.js'),
        hostChildEntry: join(__dirname, 'pluginProcessChild.js'),
        hostVersion: app.getVersion()
      })
      if (!installed.ok) throw new Error(`${installed.code}: ${installed.message}`)
      const permStore = createPermissionStore(join(probeDir, 'permissions.json'))
      permStore.grant(installed.record.id, installed.record.permissions ?? {})
      const broker = createPermissionBroker({
        store: permStore,
        audit: createPermissionAudit(join(probeDir, 'permission-audit.log')),
        rootsFor: () => ({ pluginDir: installed.record.packageDir, dataDir: installed.record.dataDir })
      })
      serviceBridge = createPluginServiceBridge({
        broker,
        resolveService: (_id, name) => (name === 'kv' ? { get: async () => 'host-value', set: async () => true } : undefined)
      })
      const startRecord = async (record) => {
        await manager.start({
          pluginId: record.id,
          name: record.name,
          version: record.version,
          entry: record.entry,
          mainPath: join(record.packageDir, 'main.js'),
          packageDir: record.packageDir,
          dataDir: record.dataDir,
          services: record.permissions?.services ?? [],
          permissions: record.permissions,
          config: {}
        })
      }
      await startRecord(installed.record)
      const envResult = await manager.invoke(installed.record.id, 'env')
      const serviceResult = await manager.invoke(installed.record.id, 'read')
      const versions = [installed.record.version]
      let uninstalled = false
      const updateFile = process.env.UMI_INSTALL_UPDATE_PACKAGE
      if (updateFile) {
        await manager.stopAll()
        const updated = installPluginPackage({
          dataDir: probeDir,
          packageFile: updateFile,
          allowSelfSigned: true,
          stagingChildSource: join(__dirname, 'pluginProcessChild.js'),
          hostChildEntry: join(__dirname, 'pluginProcessChild.js'),
          hostVersion: app.getVersion()
        })
        if (!updated.ok) throw new Error(`update ${updated.code}: ${updated.message}`)
        versions.push(updated.record.version)
        await startRecord(updated.record)
        await manager.invoke(updated.record.id, 'env')
        await manager.stopAll()
        const rolled = rollbackInstalledPlugin(probeDir, updated.record.id)
        if (!rolled.ok) throw new Error(`rollback ${rolled.code}: ${rolled.message}`)
        versions.push(rolled.record.version)
        await startRecord(rolled.record)
        await manager.invoke(rolled.record.id, 'env')
        await manager.stopAll()
        uninstalled = false
      }
      writeFileSync(
        join(probeDir, 'install-probe.json'),
        JSON.stringify({
          ok: true,
          id: installed.record.id,
          version: installed.record.version,
          versions,
          uninstalled,
          entry: installed.record.entry,
          state: 'running',
          env: envResult,
          serviceResult,
          at: Date.now()
        })
      )
    } catch (e) {
      writeFileSync(
        join(probeDir, 'install-probe.json'),
        JSON.stringify({ ok: false, error: (e as Error)?.message ?? String(e), at: Date.now() })
      )
    } finally {
      await manager.stopAll()
      app.quit()
    }
    return
  }

  // Phase 1 B3 真机探针：真实 utilityProcess + permission NODE_OPTIONS + 服务桥。
  // 只给 e2e 用；正常启动不设 env 就完全无行为。
  if (!app.isPackaged && process.env.UMI_ISOLATION_PROBE === '1') {
    const probeDir = process.env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    const pluginDir = process.env.UMI_ISOLATION_PLUGIN_DIR || process.cwd()
    const mainPath = process.env.UMI_ISOLATION_MAIN
    const dataDir = join(probeDir, 'plugin-data')
    const hostSecretPath = join(probeDir, 'host-secret.txt')
    writeFileSync(hostSecretPath, 'host-only', 'utf8')
    // 走真实权限 broker + service bridge（不是 stub）：E2E 要证明 B2/B3 串联
    const permStore = createPermissionStore(join(probeDir, 'permissions.json'))
    permStore.grant('probe', { services: ['kv'] })
    const broker = createPermissionBroker({
      store: permStore,
      audit: createPermissionAudit(join(probeDir, 'plugin-audit.log')),
      rootsFor: () => ({ pluginDir, dataDir })
    })
    const serviceBridge = createPluginServiceBridge({
      broker,
      resolveService: (_id, name) =>
        name === 'kv' ? { get: async () => 'host-value', set: async () => true } : undefined
    })
    const manager = createPluginIsolationManager({
      fork: createUtilityProcessFork(utilityProcess),
      hostVersion: app.getVersion(),
      buildEnv: (spec) =>
        buildPluginPermissionEnv({
          pluginDir: spec.packageDir,
          dataDir: spec.dataDir,
          cwd: dirname(spec.entry),
          permissions: {},
          extraReadDirs: [
            dirname(spec.entry),
            process.resourcesPath,
            dirname(process.resourcesPath),
            app.getAppPath()
          ]
        }),
      logger: (line) => console.error('[isolation-probe]', line),
      serviceCall: (id, service, method, args) => serviceBridge.call(id, service, method, args)
    })
    try {
      if (!mainPath) throw new Error('缺少 UMI_ISOLATION_MAIN')
      const entry = join(__dirname, 'pluginProcessChild.js')
      await manager.start({
        pluginId: 'probe',
        entry,
        mainPath,
        packageDir: dirname(mainPath),
        dataDir,
        services: ['kv'],
        config: {
          secretPath: hostSecretPath,
          nativePath: join(
            app.getAppPath(),
            'node_modules',
            '@rollup',
            'rollup-win32-x64-msvc',
            'rollup.win32-x64-msvc.node'
          )
        }
      })
      const result = await manager.invoke('probe', 'read')
      const security: Record<string, unknown> = {}
      for (const method of ['escape', 'spawn', 'worker', 'native', 'env']) {
        try {
          security[method] = { ok: true, value: await manager.invoke('probe', method) }
        } catch (e) {
          security[method] = {
            ok: false,
            code: (e as { code?: string })?.code,
            message: (e as Error)?.message
          }
        }
      }
      writeFileSync(
        join(probeDir, 'isolation-probe.json'),
        JSON.stringify({
          ok: true,
          result,
          security,
          state: 'running',
          at: Date.now()
        })
      )
    } catch (e) {
      writeFileSync(
        join(probeDir, 'isolation-probe.json'),
        JSON.stringify({ ok: false, error: (e as Error)?.message ?? String(e), at: Date.now() })
      )
    } finally {
      await manager.stopAll()
      app.quit()
    }
    return
  }
  protocol.handle('app', async (request) => {
    let urlPath = request.url.replace('app://', '')

    // 修复：去掉开头的所有斜杠，避免 Windows path.join 把路径解析成绝对路径导致文件找不到
    // 当 URL 是 app:///assets/xxx.js 时，替换后得到 /assets/xxx.js，开头斜杠会导致 join(outDir, urlPath) 出错
    while (urlPath.startsWith('/') || urlPath.startsWith('\\')) {
      urlPath = urlPath.substring(1);
    }

    // 如果是根路径，默认指向 index.html
    if (urlPath === '' || urlPath === '/') {
      urlPath = 'renderer/index.html'
    }

    // 去掉 URL 可能带有的参数或哈希（如 index.html?v=123）
    urlPath = urlPath.split('?')[0].split('#')[0]

    // 精准拼出磁盘绝对路径（此时大家都统一在 dist-electron 目录下）
    // resolve 规范化并做边界检查：URL 里的字面反斜杠不被浏览器当分隔符折叠，
    // 但 Windows 下 path 会解析它——不检查即可用 app://x/..\..\.. 逃出目录读任意文件
    const outDir = resolve(join(__dirname, '..'))
    const filePath = resolve(outDir, urlPath)
    if (filePath !== outDir && !filePath.startsWith(outDir + sep)) {
      return new Response('Forbidden', { status: 403 })
    }

    try {
      // 1. 同步读取文件二进制数据
      const data = readFileSync(filePath)

      // 2. 动态识别文件扩展名，给予精确的 Content-Type（这对于 Vite 启动的 JS 模块至关重要）
      const ext = parse(filePath).ext
      let contentType = 'text/html'
      if (ext === '.js' || ext === '.mjs') contentType = 'text/javascript'
      else if (ext === '.css') contentType = 'text/css'
      else if (ext === '.svg') contentType = 'image/svg+xml'
      else if (ext === '.json') contentType = 'application/json'
      else if (ext === '.png') contentType = 'image/png'
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg'

      // 3. 完美组装标准 Web Response 返回
      return new Response(data, {
        headers: { 'Content-Type': contentType }
      })
    } catch (error) {
      console.error(`[Protocol] 无法读取文件: ${filePath}`, error)
      return new Response('Not Found', { status: 404 })
    }
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  configManager = new ConfigManager()
  skillSyncService = new SkillSyncService(configManager)
  clawManager = new ClawManager(configManager, resourcesRoot())

  // 5.x P1：本地埋点（首启/会话 → 北极星）。只写 <dataDir>/telemetry/*.jsonl，
  // 不上报、不含会话内容/路径，用户可在「运行指标」页关闭；失败不影响启动。
  telemetry = createTelemetry({
    dataDir: () => configManager.getDataDir(),
    appVersion: app.getVersion()
  })
  telemetry.startSession()
  // 首答埋点：gatewayClient 通过桥记一次（整个安装周期只记第一次成功对话）
  setTelemetrySink(telemetry)

  // 便携 Node 写探针（4.0.1 P5）：运行时被标成低完整性/目录只读时，DB worker 会报
  // readonly database / unable to open，用户只看到「数据存不上」。启动时主动探一次并落日志。
  // 不 await：探针失败不能拖慢启动；console 在打包 GUI 里看不到，所以同时写 <dataDir>/logs/。
  {
    const runtimeNode = configManager.getNodePath()
    if (existsSync(runtimeNode)) {
      void probeNodeWritable({
        nodePath: runtimeNode,
        probeFile: join(configManager.getDataDir(), '.node-write-probe')
      })
        .then((probe) => {
          // 4.2 B2：无论成败都记状态，渲染端据此决定是否显示横幅
          runtimeProbeState = {
            ok: probe.ok,
            reason: probe.reason,
            detail: probe.detail,
            at: Date.now()
          }
          if (probe.ok) return
          const reason =
            probe.reason === 'timeout'
              ? '探针超时（8s 内便携 Node 未返回，可能是安全软件/慢盘）'
              : '运行时可能被标成低完整性或目录只读，数据库将无法写入'
          const message =
            `[Main] 便携 Node 写入探针失败：${reason}；` +
            '请重装运行环境/检查安全软件。' +
            (probe.detail ? `（${probe.detail}）` : '')
          console.warn(message)
          // 打包 GUI 里 console 无人可见：追加到可以排障的日志文件（RUNBOOK 指向这里）
          try {
            const logDir = join(configManager.getDataDir(), 'logs')
            mkdirSync(logDir, { recursive: true })
            appendFileSync(join(logDir, 'runtime-probe.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8')
          } catch {
            /* 日志写不了也不能影响启动 */
          }
        })
        .catch((e) => console.warn('[Main] 便携 Node 写入探针异常:', e))
    }
  }

  // ── work 域：Gateway 单例 + DB Worker + Manager（Commit 01/02）──
  // 合并约定：全应用只有 workGatewayClient 这一个 GatewayClient 实例，marketing 域复用它
  // （getMarketingGatewayClient() 返回同一对象），所以必须先于 marketing 各 Manager 构造。
  workGatewayClient = createWorkGatewayClient()
  workDatabase = createWorkDatabase()

  // 插件宿主（Phase 2）：work 由插件装配（Manager + work:* 通道 + 提醒循环）。
  // 必须在创建窗口之前完成，否则渲染端首屏调 work:* 会撞到「没有 handler」。
  await initPlugins()
  downloadManager = new DownloadManager(configManager)
  channelManager =
    new ChannelManager(
      configManager
    )
  obsidianManager = new ObsidianManager(configManager)
  // 注入 Obsidian MCP 配置生成器：_syncOpenClawConfig 写回 openclaw.json 时调用
  configManager.setObsidianMcpInjector(() => obsidianManager.buildMcpServerConfig())

  // Obsidian 索引进度转发到渲染进程
  obsidianManager.on('progress', (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('obsidian:index-progress', data)
    }
  })
  // 本地向量模型下载/安装进度转发（知识库页展示安装进度）
  obsidianManager.on('local-model-progress', (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('obsidian:local-model-progress', data)
    }
  })

  // 注（合并点）：work 域的 Gateway / DB / Manager 已在上方、marketing 装配之前构造。
  // 2.0 原本在这里用 marketingDatabase 再初始化一遍 voice 的整段代码**已删除**：
  // voice 只保留下面 ours 那一段（绑 workDatabase），否则 fish:voice:* 二次注册会启动即崩。

  registerIpcHandlers()
  // ── work.gateway（Commit 01：只读快照 + 探活/自动拉起/就绪轮询）──
  // 只注册两条通道；业务流（qa/tools/reports 的 SSE 增量）归各自 Commit
  // 只注册 work 面：marketing:gateway:* 归营销插件（激活时自注册，停用即摘）
  registerWorkGatewayIpc(workGatewayClient)
  // work 的业务通道（work:*）由插件在 initPlugins() 里注册，宿主不再直接注册
  // ── 鱼语音：预设 TTS + 克隆音色共用 /voice 配置与音频缓存 ──
  // 语音是增强能力：初始化失败只降级，绝不阻断主流程启动。
  // 注（Phase 2）：work 域数据已搬到 plugins/work/data.db，宿主 work.db 现在**只承载**
  // voice 的 app_meta。Phase 4 再评估把语音偏好挪进 app.json / voice.db。
  try {
    if (!workDatabase) throw new Error('workDatabase 尚未初始化')
    const voiceSecretStore = new VoiceSecretStore(
      join(configManager.getDataDir(), 'voice', 'key.bin'),
      safeStorage
    )
    const voiceStorage = createDatabaseVoiceStorage(workDatabase)
    const externalServices = createExternalServiceStore(
      join(configManager.getDataDir(), 'voice', 'external-services.json')
    )
    const externalSecrets = createExternalVoiceSecretStore(
      join(configManager.getDataDir(), 'voice', 'external-secrets.bin'),
      safeStorage
    )
    voiceManager = createVoiceManager({
      storage: voiceStorage,
      secrets: voiceSecretStore,
      externalServices,
      externalSecrets,
      cacheDir: join(configManager.getDataDir(), 'fish', 'audio'),
      bridgeScriptPath: app.isPackaged
        ? join(process.resourcesPath, 'resources', 'voice', 'volc-tts.mjs')
        : join(app.getAppPath(), 'resources', 'voice', 'volc-tts.mjs'),
      // bridge 热更文件：音色/资源 ID 每次合成时读取（改音色不必重启网关）
      bridgeSettingsPath: join(configManager.getDataDir(), 'voice', 'tts-bridge.json'),
      // 对话内语音走用户本地 TTS 实例时的桥接脚本与热更文件（实例连接信息，不含 Key）
      localBridgeScriptPath: app.isPackaged
        ? join(process.resourcesPath, 'resources', 'voice', 'local-tts-bridge.mjs')
        : join(app.getAppPath(), 'resources', 'voice', 'local-tts-bridge.mjs'),
      localBridgeSettingsPath: join(
        configManager.getDataDir(),
        'voice',
        'local-tts-bridge.json'
      ),
      logger: (message) => console.log(message),
      onSettingsChanged: () => {
        // tts 块写入 openclaw.json；环境变量部分由网关下次启动生效。
        void configManager.syncOpenClawConfig().catch(() => undefined)
      },
      onProgress: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('fish:voice:progress', event)
        }
      }
    })
    const voiceCloneManager = new VoiceCloneManager({
      storage: voiceStorage,
      secrets: voiceSecretStore,
      voicesDir: join(configManager.getDataDir(), 'fish', 'voices'),
      voiceManager,
      logger: (message) => console.log(message)
    })
    registerVoiceIpc(voiceManager, voiceCloneManager)
    // 硬规则 25：对话内语音走 OpenClaw 的 tts 块与 /tts 命令族。
    // openclaw.json 只写非密字段；apiKey 由网关启动时以环境变量注入。
    // 块内已被 if 判空，但闭包逃逸出作用域后 TS 不再收窄，故先取局部引用。
    const activeVoice = voiceManager
    configManager.setOpenClawTtsInjector(() => activeVoice.buildOpenClawTtsConfigSync())
    clawManager.setVoiceTtsEnvProvider(() => activeVoice.buildOpenClawTtsEnv())
    // 设置一变就把 tts 块同步进 openclaw.json（密钥走环境变量，需下次启动网关生效）。
    void configManager.syncOpenClawConfig().catch(() => undefined)
    // 训练是异步的：启动时把上次没跑完的训练接回后台轮询，
    // 否则页面关掉后任务会永远停在「训练中」。
    void voiceCloneManager
      .resumeTrainingPolls()
      .catch((error) => {
        console.log(`[voice] 恢复克隆轮询失败: ${(error as Error)?.message ?? String(error)}`)
      })
  } catch (error) {
    voiceManager = null
    console.log(
      `[voice] 初始化失败，语音功能降级（不影响主流程）: ${
        (error as Error)?.message ?? String(error)
      }`
    )
  }
  // ── 大肥鱼角色（宿主模块；默认关，失败只降级自身）──
  // 数据落 <dataDir>/character/kv.json（WP4 C4.2）；知识库/世界书/日记走既有 Obsidian，
  // 不新增知识库服务。
  try {
    if (!workDatabase) throw new Error('workDatabase 尚未初始化')
    const characterDataDir = configManager.getDataDir()
    // WP4 C4.2：角色数据搬到 <dataDir>/character/kv.json，不再借宿主 work.db 的 app_meta。
    // 升级用户的旧键 fish:v2:* 由 importAllFromLegacy() 一次性搬入（标记文件防重复）。
    // 必须等导入（有上限）再 registerCharacter：否则角色初始化会先读到默认值、再把默认值写回
    // kv.json，把旧数据挤掉（2026-11-02 实测踩过：work.db 8 个旧键 vs kv.json 3 个默认键）。
    // 上限 2s：work.db 是惰性初始化，单请求默认 30s；旧库被锁/损坏时不能拖住开窗。
    // 超时**放弃本轮**（不写 kv、不写标记）：不能在后台继续写——角色初始化会同时整份覆盖
    // 同一份 kv，两边并行会互相丢写；放弃后下次启动重试即可。
    // 即使角色默认关闭也执行一次：旧数据里可能 enabled=true，跳过会把启停状态读错。
    const characterKv = new CharacterKvStore({
      dataDir: characterDataDir,
      legacy: { get: (key) => workDatabase!.metaGet(key) },
      logger: (message) => console.log(message)
    })
    try {
      let importCancelled = false
      const legacyImport = characterKv.importAllFromLegacy({
        isCancelled: () => importCancelled
      })
      let importTimeoutId: NodeJS.Timeout | null = null
      const importTimeout = new Promise<'timeout'>((resolve) => {
        importTimeoutId = setTimeout(() => resolve('timeout'), 2000)
      })
      let importResult: Awaited<typeof legacyImport> | 'timeout'
      try {
        importResult = await Promise.race([legacyImport, importTimeout])
      } finally {
        // 异常路径也要清定时器，避免无意义地拖住事件循环 2s
        if (importTimeoutId) clearTimeout(importTimeoutId)
      }
      if (importResult === 'timeout') {
        importCancelled = true
        console.log(
          '[character] 旧数据导入超过 2s，本轮放弃（不写 kv、不写标记；下次启动重试），先开窗口'
        )
        // 超时后不再等待；仍需接住后面的 rejection（本轮已取消，产物不会写入）
        void legacyImport.catch((error) => {
          console.log(
            `[character] 超时后旧数据导入结束（本轮已放弃）: ${
              (error as Error)?.message ?? String(error)
            }`
          )
        })
      } else if (importResult.imported.length) {
        console.log(
          `[character] 旧数据已导入 ${importResult.imported.length} 项（旧键保留只读，可回滚；` +
            '被覆盖的 kv.json 已备份为 .pre-import.bak）'
        )
      } else if (importResult.alreadyDone) {
        console.log('[character] 旧数据导入已完成（标记存在且 kv.json 完好，跳过）')
      }
    } catch (error) {
      console.log(
        `[character] 旧数据导入失败，下次启动重试（角色先用默认值）: ${
          (error as Error)?.message ?? String(error)
        }`
      )
    }
    const characterPromise = registerCharacter({
      ...buildCharacterDeps({
        kv: characterKv,
        dataDir: characterDataDir,
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        configManager,
        obsidianManager,
        voiceManager,
        gateway: workGatewayClient,
        gatewayReady: () => Boolean(clawManager?.getStatus().ready),
        onEvent: (event) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('character:event', event)
          }
        },
        logger: (message) => console.log(message)
      }),
      // P0-3：审批审计只在「删除全部数据」时清（卸载保留数据 / 轻量删除都保留安全记录）
      deleteAllCleanupPaths: (scope) =>
        approvalAuditCleanupPaths(configManager.getDataDir(), scope === 'all')
    })
    // 启动体验：角色初始化最多等 3s；超时先开窗口，角色后台就绪后再接线
    let characterTimeoutId: NodeJS.Timeout | null = null
    const characterTimeout = new Promise<'timeout'>((resolve) => {
      characterTimeoutId = setTimeout(() => resolve('timeout'), 3000)
    })
    const characterResult = await Promise.race([characterPromise, characterTimeout])
    if (characterTimeoutId) clearTimeout(characterTimeoutId)
    if (characterResult === 'timeout') {
      console.log('[character] 初始化超过 3s，先开窗口；角色就绪后自动接线')
      void characterPromise
        .then((character) => {
          // 退出竞态：窗口先开后应用可能已经退出，迟到的模块必须立即 dispose，不能回填
          if (appShuttingDown) {
            void character.dispose()
            return
          }
          characterManager = character.manager
          characterDispose = character.dispose
        })
        .catch((error) => {
          characterManager = null
          characterDispose = null
          console.log(
            `[character] 后台初始化失败，角色功能降级（不影响主流程）: ${
              (error as Error)?.message ?? String(error)
            }`
          )
        })
    } else if (appShuttingDown) {
      // 边界：刚好在退出流程里完成，也不再接线
      void characterResult.dispose()
    } else {
      characterManager = characterResult.manager
      characterDispose = characterResult.dispose
    }
  } catch (error) {
    characterManager = null
    console.log(
      `[character] 初始化失败，角色功能降级（不影响主流程）: ${
        (error as Error)?.message ?? String(error)
      }`
    )
  }
  // ── 两个固定本地通知的轻量定时检查（硬规则22；不是调度系统）──
  // 提醒循环已随 work 插件启动（plugins/work/main.ts），此处不再重复 start
  createWindow()
  createTray()
  setupLogForwarding()

  // 若上次退出时按设置保留了网关（keepGatewayOnQuit），这里直接复用：跳过冷启动。
  // 必须 await 后再决定 autoStart，否则会与 adopt 竞态（双网关 / ghost 清理误杀被复用的网关）。
  const adoptedGateway = await clawManager.adoptRunningGateway().catch(() => false)

  // 启动时同步开机自启项，保证与配置一致
  const startupConfig = configManager.getConfig()
  applyLoginItemSettings(startupConfig.launchOnBoot)

  // 自动启动服务：应用启动时自动运行 OpenClaw（同样受用户协议闸门约束）
  if (startupConfig.autoStart && !adoptedGateway) {
    assertConsent()
      .then(() => clawManager.start())
      .catch((err) => {
        console.error('[Main] 自动启动 OpenClaw 失败:', err)
      })
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else mainWindow?.show()
  })
}).catch((error: unknown) => {
  // 启动链里任何未捕获异常（DB / 插件 / 网关初始化…）都会让窗口永远不出现；
  // 之前的写法只留下一条 console.error，打包 GUI 里用户看到的是「双击没反应」。
  // 这里用系统对话框显式告知失败原因与日志目录，然后非 0 退出（独立对抗审查 P1-2）。
  console.error('[Main] 启动失败：', error)
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  let logPath = ''
  try {
    // logs 目录在 dev/打包都可用；取不到时退回 userData，不能因为拼接信息再炸一次
    logPath = app.getPath('logs')
  } catch {
    try {
      logPath = app.getPath('userData')
    } catch {
      logPath = ''
    }
  }
  try {
    dialog.showErrorBox('启动失败', `${message}${logPath ? `\n\n日志目录：${logPath}` : ''}`)
  } catch {
    // 无 GUI 会话/对话框不可用时仍要继续退出，不能静默挂着
  }
  app.exit(1)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

let quitCleanupDone = false
let quitCleanupRunning = false
/** 清理进行中的单次 promise：before-quit / 数据目录「立即重启」等并发入口共享同一份（幂等） */
let quitCleanupPromise: Promise<void> | null = null

/**
 * 退出清理。
 *
 * Electron **不 await** before-quit 的 async 监听器，所以必须 preventDefault 后自己做
 * 清理，完成后再 app.quit() 一次（审查 R4）。否则插件 deactivate / 配置 flush 只靠
 * 「恰好是微任务」才跑得完，真实异步（worker/HTTP）会丢。
 *
 * 清理体（runQuitCleanupSteps）自己**不再** app.quit()：正常退出与数据目录重启共用
 * performQuitCleanup()，由调用方决定清理后是 quit 还是 relaunch（见它的调用约定）。
 */
app.on('before-quit', (event) => {
  if (quitCleanupDone) return
  appShuttingDown = true
  event.preventDefault()
  if (quitCleanupRunning) return
  void performQuitCleanup().finally(() => app.quit())
})

/**
 * 执行一次退出清理（幂等；**不含**最后那次 app.quit）。
 *
 * 调用约定：
 *   - 正常退出：`performQuitCleanup().finally(() => app.quit())`。清理完再 quit 会再次
 *     进 before-quit，此时 quitCleanupDone=true 直接放行；
 *   - 数据目录「立即重启」：`performQuitCleanup().finally(() => { app.relaunch(); app.exit(0) })`。
 *     必须**先清理再 relaunch**：`app.exit(0)` 不触发 before-quit，直接退会跳过插件
 *     disposeHost / 配置 flush / 终端 killAll / 子进程注册表收尾 / 网关 handleAppQuit，
 *     可能残留 worker/网关并丢未落盘配置（独立对抗审查 P1）。
 *
 * 并发/重复入口（before-quit、重启按钮连点）共享同一个 promise：不会重复停插件、
 * 重复关库或重复处理网关；清理中途抛错也会在 runQuitCleanupSteps 的 finally 里置
 * quitCleanupDone，避免 before-quit 永远 preventDefault 导致退不掉。
 */
function performQuitCleanup(): Promise<void> {
  if (quitCleanupPromise) return quitCleanupPromise
  quitCleanupRunning = true
  appShuttingDown = true
  ;(app as any).isQuiting = true
  quitCleanupPromise = runQuitCleanupSteps()
  return quitCleanupPromise
}

/** 退出清理的实际步骤（不含 app.quit；标记 quitCleanupDone 由 finally 保证） */
async function runQuitCleanupSteps(): Promise<void> {
  const step = async (name: string, fn: () => Promise<unknown> | undefined, ms: number): Promise<void> => {
    try {
      await Promise.race([
        Promise.resolve(fn()),
        new Promise((resolve) => setTimeout(resolve, ms))
      ])
    } catch (e) {
      console.error(`[Main] 退出清理 ${name} 失败（继续）:`, e)
    }
  }
  try {
    // 角色模块先落状态（IPC disposer + 将来的窗口/定时器）
    await step('停用角色模块', () => characterDispose?.(), 1500)
    if (characterManager) {
      console.log('[Main] 已停用大肥鱼角色模块')
      characterManager = null
    }
    // 插件先优雅停用：移除 IPC / 清定时器，避免退出过程中还有插件回调在跑
    await step('停用插件', () => pluginRuntime?.disposeHost(), 3000)
    // 配置的合并写可能还在 300ms 防抖里，退出前强制落盘
    await step('插件配置落盘', () => pluginRuntime?.flushConfig(), 2000)
    await step('关闭插件库', () => pluginRuntime?.disposeDb(), 3000)
    // 确保在退出前杀死所有子进程，防止孤儿进程
    terminalSessions.killAll()
    // 4.2 B3：中止所有插件的在途后台任务（流式生成 / 扫描识别 / 热点采集）。
    // 由插件 activate 时自注册（services.abort），宿主不再直接引用插件内部函数——
    // 那曾是一条「宿主反向依赖插件实现」的隐性越界（门禁只扫插件→宿主，扫不到）。
    try {
      const { total, byPlugin } = abortRegistry.abortAll()
      if (total > 0) {
        const detail = Object.entries(byPlugin)
          .map(([id, n]) => `${id}=${n}`)
          .join('，')
        console.log(`[Main] 退出前已中止 ${total} 个在途后台任务（${detail}）`)
      }
    } catch (e) {
      console.error('[Main] 中止插件后台任务失败:', e)
    }

    // 注册表内的常驻子进程（marketing DB Worker）先优雅停：
    // wal_checkpoint(TRUNCATE) → close → exit(0)，避免留下 -wal/-shm 残骸
    try {
      const stops = await subprocessRegistry.stopAll(3000)
      for (const s of stops) {
        if (!s.ok) console.warn(`[Main] 优雅停止 ${s.name}(pid=${s.pid}) 未成功: ${s.error}`)
      }
    } catch (e) {
      console.error('[Main] 停止注册表子进程失败:', e)
    }
    // 与 quitApp/托盘退出共用同一幂等入口：开启「退出保留网关」时这里不会杀网关
    await step('停止或保留 OpenClaw', () => clawManager.handleAppQuit(), 8000)
  } finally {
    // 必须在 finally 里标记：清理中途抛错时 before-quit 会再进一次，若 done 仍为 false
    // 会一直 preventDefault → 应用退不掉（重启路径同理会卡住不 relaunch）
    quitCleanupDone = true
  }
}

// 类型扩展
declare global {
  namespace Electron {
    interface App {
      isQuiting: boolean
    }
  }
}
export type { DownloadProgress }
