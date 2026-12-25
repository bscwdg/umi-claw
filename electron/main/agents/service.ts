// electron/main/agents/service.ts —— 多 Agent 管理/工作台的宿主客户端
//
// 只读方法调用随包 OpenClaw CLI 并读取 openclaw.json；写方法继续走官方 CLI 或
// applyOpenClawConfigPatch（串行队列 + schema 校验），不直接写 openclaw.json，也不动 SQLite。
// IPC 层只依赖 AgentsClient 接口，验收可注入假 runner / configText / applyPatch。

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { CHARACTER_AGENT_ID } from '../character/agentConfig'
import {
  listChatChannels,
  setChatChannels,
  type ChatChannel
} from '../character/channelBindings'
import { buildOpenClawEnv, openClawPaths } from '../openClawPaths'
import { applyOpenClawConfigPatch } from '../openClawConfigWriter'
import { normalizeAgentId } from '../services/agentIds'
import { AppError, ERROR_CODES, type ErrorCode } from '../services/errors'
import { createOpenClawCliRunner, type CliRunResult, type CliRunner } from '../services/openClawCli'
import { buildAgentRoster, readAgentRuntime } from './roster'
import { mapSessionsPayload } from './sessions'
import {
  WORKBOARD_PRIORITIES,
  WORKBOARD_STATUSES,
  isValidWorkboardCardId,
  mapWorkboardListPayload,
  mapWorkboardShowPayload,
  readWorkboardPluginStatus
} from './workboard'
import { asRecord, asString, asStringArray, stripBom } from './parse'
import {
  buildAcpConfigPatch,
  createCommandExists,
  createFindCommand,
  isWorkBuddyPrivateCommandPath,
  readAcpStatus,
  type AcpDynamicAgent
} from './acp'
import { createAcpInstaller, type AcpInstaller } from './acpInstaller'
import { createAcpHarnessClient, type AcpHarnessClient, type AcpHarnessTarget } from './harness'
import type {
  AcpHarnessInitResultView,
  AcpInstallResultView,
  AcpSetupResultView,
  AcpStatusView,
  AgentAbortSessionResultView,
  AgentChannelView,
  AgentChannelsSetView,
  AgentCollaborationResultView,
  AgentAcpEnrollResultView,
  AgentCreateResultView,
  AgentDeleteResultView,
  AgentManagedBy,
  AgentRosterView,
  AgentRuntimeView,
  AgentSessionsView,
  AgentTeamCreateResultView,
  AgentUpdateResultView,
  WorkboardCardResultView,
  WorkboardCardView,
  WorkboardEnableResultView,
  WorkboardListView,
  WorkboardStatusView
} from './types'

export interface AgentsClientOptions {
  dataDir: string
  nodePath: string
  /** 验收注入；缺省用随包 Node 跑随包 CLI */
  runner?: CliRunner
  /** 验收注入；缺省读取 <dataDir>/config/.openclaw/openclaw.json */
  configText?: () => string | null
  managedAgents?: Record<string, AgentManagedBy>
  /** 验收注入；缺省走官方 config patch（串行队列 + schema 校验） */
  applyPatch?: (patch: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>
  /** Workboard 启用能力由宿主 configManager 接线（含 allow/deny 检查） */
  enableWorkboard?: () => Promise<{ ok: boolean; alreadyEnabled: boolean; error?: string }>
  /** 宿主网关端口；gateway call / workboard 路由到运行中网关时需要（可传 getter，端口变更后即时生效） */
  gatewayPort?: number | (() => number)
  /** 验收注入；缺省在 PATH 中检测本机外部 Agent 命令 */
  commandExists?: (command: string) => boolean
  /** 验收注入；缺省在 PATH 中解析外部 Agent 命令的绝对路径（用于 harness 启动与排除 WorkBuddy 私有目录） */
  findCommand?: (command: string) => string | null
  /** 验收注入；缺省检测本机 DSH harness（只读 DSH 自己的配置/凭据） */
  acpHarness?: AcpHarnessClient
  /** 可选：动态 ACP Agent 的宿主解析（WorkBuddy 桌面版自带 CLI 的版本化路径/launcher）；测试可注入 */
  resolveDynamicAcpAgents?: () => Record<string, AcpDynamicAgent>
  /** 验收注入；缺省执行官方 npm/安装脚本（仅用户显式点击时） */
  acpInstaller?: AcpInstaller
}

export interface AgentsClient {
  listRoster(): Promise<AgentRosterView>
  /** 读单个 Agent 的 runtime（聊天分流用；配置缺失/损坏返回 undefined，不抛错） */
  getAgentRuntime(agentId: unknown): AgentRuntimeView | undefined
  getWorkboardStatus(): Promise<WorkboardStatusView>
  listWorkboardCards(): Promise<WorkboardListView>
  getWorkboardCard(id: string): Promise<WorkboardCardResultView>
  enableWorkboard(): Promise<WorkboardEnableResultView>
  createWorkboardCard(input: unknown): Promise<WorkboardCardView>
  listSessions(): Promise<AgentSessionsView>
  abortSession(sessionKey: unknown): Promise<AgentAbortSessionResultView>
  updateCollaboration(input: unknown): Promise<AgentCollaborationResultView>
  enrollAcpAgent(input: unknown): Promise<AgentAcpEnrollResultView>
  setDefaultAgent(agentId: unknown): Promise<AgentUpdateResultView>
  updateAgent(input: unknown): Promise<AgentUpdateResultView>
  createAgent(input: unknown): Promise<AgentCreateResultView>
  createTeam(input: unknown): Promise<AgentTeamCreateResultView>
  deleteAgent(agentId: unknown): Promise<AgentDeleteResultView>
  getAgentChannels(agentId: unknown): Promise<AgentChannelView[]>
  setAgentChannels(agentId: unknown, desired: unknown): Promise<AgentChannelsSetView>
  getAcpStatus(): Promise<AcpStatusView>
  setupAcp(): Promise<AcpSetupResultView>
  initializeAcpHarness(agentId: unknown): Promise<AcpHarnessInitResultView>
  installAcpAgent(agentId: unknown): Promise<AcpInstallResultView>
}

export function createAgentsClient(options: AgentsClientOptions): AgentsClient {
  const managedAgents = options.managedAgents ?? { [CHARACTER_AGENT_ID]: 'character' }
  const commandExists =
    options.commandExists ??
    createCommandExists({ rejectPath: isWorkBuddyPrivateCommandPath })
  const findCommand =
    options.findCommand ??
    createFindCommand({ rejectPath: isWorkBuddyPrivateCommandPath })
  const readStatus = (config: unknown): AcpStatusView => {
    let dynamicAgents: Record<string, AcpDynamicAgent> = {}
    try {
      dynamicAgents = options.resolveDynamicAcpAgents?.() ?? {}
    } catch {
      dynamicAgents = {}
    }
    return readAcpStatus(config, commandExists, findCommand, dynamicAgents)
  }
  let acpxPluginCheck: (() => Promise<{ checked: boolean; installed: boolean }>) | undefined
  const acpHarness =
    options.acpHarness ??
    createAcpHarnessClient({
      commandExists,
      findCommand,
      cwd: () => options.dataDir,
      nodePath: options.nodePath,
      patchOpenClawConfig: (patch) => patchConfig(patch),
      readOpenClawConfig: () => readConfig().config,
      checkAcpxPlugin: async () =>
        acpxPluginCheck
          ? acpxPluginCheck()
          : { checked: false, installed: false }
    })
  const acpInstaller =
    options.acpInstaller ??
    createAcpInstaller({
      dataDir: options.dataDir,
      nodePath: options.nodePath,
      commandExists,
      findCommand
    })

  const resolveGatewayPort = (): number | undefined => {
    const value =
      typeof options.gatewayPort === 'function' ? options.gatewayPort() : options.gatewayPort
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  }

  // 端口只在调用时求值：运行中改端口后，后续 CLI 调用要按新端口重连，不能固化注册时的旧值。
  const defaultRunners = new Map<string, CliRunner>()
  const getDefaultRunner = (timeoutMs = 120_000): CliRunner => {
    const port = resolveGatewayPort()
    const key = `${port ?? ''}:${timeoutMs}`
    const cached = defaultRunners.get(key)
    if (cached) return cached
    const runner = createOpenClawCliRunner({
      nodePath: options.nodePath,
      cliPath: join(options.dataDir, 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs'),
      env: buildOpenClawEnv(options.dataDir, options.nodePath, {
        NODE_CONFIG_DIR: openClawPaths.portableHome(options.dataDir),
        ...(port ? { OPENCLAW_GATEWAY_PORT: String(port) } : {})
      }),
      cwd: openClawPaths.installDir(options.dataDir),
      timeoutMs
    })
    defaultRunners.set(key, runner)
    return runner
  }
  const cli: CliRunner = options.runner ?? { run: (args) => getDefaultRunner().run(args) }
  const installCli: CliRunner =
    options.runner ?? { run: (args) => getDefaultRunner(300_000).run(args) }

  const configPath = openClawPaths.openClawConfig(options.dataDir)
  const readConfigRaw =
    options.configText ??
    (() => {
      try {
        return readFileSync(configPath, 'utf8')
      } catch {
        return null
      }
    })

  const readConfig = (): { config: unknown; warning?: string } => {
    let text: string | null
    try {
      text = readConfigRaw()
    } catch {
      text = null
    }
    if (text === null || text === undefined) {
      return { config: null, warning: '未找到 openclaw.json，已按空配置显示' }
    }
    try {
      return { config: JSON.parse(stripBom(text)) }
    } catch {
      return { config: null, warning: 'openclaw.json 解析失败，已按空配置显示' }
    }
  }

  const cliErrorText = (result: CliRunResult, fallback: string): string => {
    try {
      const parsed = JSON.parse(stripBom(String(result.stdout ?? ''))) as {
        error?: { message?: unknown }
        issues?: Array<{ message?: unknown }>
      }
      const issue = parsed?.issues?.[0]?.message
      const raw = parsed?.error?.message ?? issue
      if (typeof raw === 'string' && raw.trim()) {
        const text = raw
          .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
          .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
          .replace(/[\u0000-\u001f\u007f\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!text) return fallback
        const points = Array.from(text)
        return points.length <= 200 ? text : `${points.slice(0, 199).join('')}…`
      }
    } catch {
      /* 非 JSON 输出：沿用调用方固定文案 */
    }
    return fallback
  }

  const runCliJson = async (
    args: string[],
    message: string,
    code: ErrorCode
  ): Promise<unknown> => {
    let result
    try {
      result = await cli.run(args)
    } catch {
      throw new AppError(code, message)
    }
    if (result.code !== 0) throw new AppError(code, cliErrorText(result, message))
    try {
      return JSON.parse(stripBom(result.stdout))
    } catch {
      throw new AppError(ERROR_CODES.OPENCLAW_INVALID_OUTPUT, message)
    }
  }

  const patchConfig = async (patch: Record<string, unknown>): Promise<void> => {
    const apply =
      options.applyPatch ??
      ((value: Record<string, unknown>) => applyOpenClawConfigPatch(options.dataDir, value))
    let result
    try {
      result = await apply(patch)
    } catch {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '更新 OpenClaw 配置失败')
    }
    if (!result.ok) {
      throw new AppError(
        ERROR_CODES.PLUGIN_OPERATION_FAILED,
        result.error || '更新 OpenClaw 配置失败'
      )
    }
  }

  const readEntriesOrThrow = (): {
    entries: Record<string, unknown>
    root: Record<string, unknown>
  } => {
    const { config } = readConfig()
    const root = asRecord(config)
    if (!root) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '未找到可用的 openclaw.json')
    const agents = asRecord(root.agents)
    const entries = asRecord(agents?.entries)
    if (entries) return { entries, root }
    // 显式声明了 entries/list 属性（含 null/空数组）时，OpenClaw 认为 roster 已存在且不隐式生成 main；
    // 旧版 agents.list 数组同样拒绝应用内修改（写方法只会写 entries，混用会破坏旧配置）。
    if (
      agents &&
      (Object.prototype.hasOwnProperty.call(agents, 'entries') ||
        Object.prototype.hasOwnProperty.call(agents, 'list'))
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        '当前配置不是 agents.entries 形态，暂不支持应用内修改'
      )
    }
    // OpenClaw 2026.12 的单 Agent 配置可以整体省略 agents.entries（隐式 main），
    // 首次 agents add 才会落盘 entries/ownership。这里按隐式 sole agent 合成一条内存态，
    // 否则全新安装后连渠道绑定（getAgentChannels）和新建 Agent 都会被误判为不支持。
    // 隐式 id 恒为 main（与 OpenClaw LEGACY_IMPLICIT_AGENT_ID 一致）；defaults.systemAgent 只是
    // ambient owner 选择，不代表该 id 已配置，不能拿来当 roster 成员。
    return { entries: { main: {} }, root }
  }

  const resolveAgent = (
    entries: Record<string, unknown>,
    rawAgentId: unknown
  ): { id: string; key: string } | null => {
    if (typeof rawAgentId !== 'string') return null
    const id = normalizeAgentId(rawAgentId)
    if (!id) return null
    for (const key of Object.keys(entries)) {
      if (normalizeAgentId(key) === id) return { id, key }
    }
    return null
  }

  const requireAgent = (
    entries: Record<string, unknown>,
    rawAgentId: unknown
  ): { id: string; key: string } => {
    const resolved = resolveAgent(entries, rawAgentId)
    if (!resolved) throw new AppError(ERROR_CODES.NOT_FOUND, 'Agent 不存在')
    return resolved
  }

  const assertEditableAgent = (id: string, action: string): void => {
    if (managedAgents[id]) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `大肥鱼 Agent 由角色模块托管，不能在多 Agent 页面${action}`
      )
    }
  }

  const normalizeAgentIdForCreate = (raw: unknown): string => {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    const id = normalizeAgentId(trimmed)
    if (!id || id !== trimmed) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Agent ID 仅支持小写字母、数字、连字符和下划线'
      )
    }
    if (id === 'openclaw' || id === 'crestodian') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 为系统保留字')
    }
    return id
  }

  const normalizeAllowAgents = (
    value: unknown,
    entries: Record<string, unknown>
  ): string[] => {
    if (!Array.isArray(value)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '可委派 Agent 列表必须是数组')
    }
    const out: string[] = []
    for (const raw of value) {
      if (typeof raw !== 'string') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '可委派 Agent 必须是字符串')
      }
      const target = raw.trim()
      if (!target) continue
      if (target === '*') {
        if (!out.includes('*')) out.push('*')
        continue
      }
      const normalized = normalizeAgentId(target)
      if (!normalized) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '可委派 Agent ID 不合法')
      }
      const exists = Object.keys(entries).some(
        (key) => normalizeAgentId(key) === normalized
      )
      if (!exists) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `可委派 Agent 不存在：${target}`)
      }
      if (!out.includes(normalized)) out.push(normalized)
    }
    if (out.length > 64) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '可委派 Agent 最多 64 个')
    }
    return out
  }

  const normalizeDelegationMode = (value: unknown): string | null | undefined => {
    if (value === undefined) return undefined
    if (value === null || value === '') return null
    if (value === 'prefer' || value === 'suggest') return value
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '委托模式仅支持 prefer / suggest')
  }

  const normalizeModel = (value: unknown): string => {
    if (typeof value !== 'string') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '模型必须是字符串')
    }
    const model = value.trim()
    if (!model || /\s/.test(model)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '模型格式不合法')
    }
    return model
  }

  const isSameOrAncestor = (candidate: string, target: string): boolean => {
    const rel = relative(resolve(candidate), resolve(target))
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  const realOrSelf = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }

  const normalizeWorkspace = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim()) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Workspace 不能为空')
    }
    const workspace = value.trim()
    if (!isAbsolute(workspace)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Workspace 必须是绝对路径')
    }
    const resolvedWorkspace = resolve(workspace)
    if (process.platform === 'win32') {
      const segments = resolvedWorkspace.split(/[\\/]+/).filter(Boolean)
      if (
        segments.some((segment) => /[ .]$/.test(segment)) ||
        workspace.startsWith('\\\\?\\') ||
        workspace.startsWith('//?/') ||
        workspace.startsWith('\\\\.\\') ||
        workspace.startsWith('//./')
      ) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Workspace 路径格式不合法')
      }
    }
    if (parse(resolvedWorkspace).root === resolvedWorkspace) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Workspace 不能是文件系统根目录')
    }
    const protectedTargets = [
      options.dataDir,
      openClawPaths.configDir(options.dataDir),
      openClawPaths.installDir(options.dataDir),
      openClawPaths.openClawData(options.dataDir)
    ]
    const protectedReal = protectedTargets.map((target) => realOrSelf(resolve(target)))
    const workspaceReal = realOrSelf(resolvedWorkspace)
    if (
      protectedTargets.some((target) => isSameOrAncestor(resolvedWorkspace, target)) ||
      protectedReal.some((target) => isSameOrAncestor(workspaceReal, target))
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Workspace 不能是数据目录/运行目录或其上级目录'
      )
    }
    return workspace
  }

  const normalizeOptionalRole = (value: unknown): string | undefined => {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '角色模板名称不合法')
    }
    const role = value.trim()
    if (!/^[a-z][a-z0-9-]{0,32}$/.test(role)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '角色模板名称不合法')
    }
    return role
  }

  const normalizeOptionalTeamPrefix = (value: unknown): string | undefined => {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '团队 ID 前缀不合法')
    }
    const prefix = value.trim()
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(prefix)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '团队 ID 前缀不合法')
    }
    return prefix
  }

  const mapChannel = (channel: ChatChannel): AgentChannelView => ({
    id: channel.id,
    label: channel.label,
    accounts: [...channel.accounts],
    bound: channel.boundTo === 'feiyu',
    blockedReason: channel.blockedReason,
    ...(channel.blockedBy ? { blockedBy: channel.blockedBy } : {})
  })

  const channelError = (error: unknown, fallback: string): never => {
    const message = error instanceof Error && error.message ? error.message : fallback
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, message)
  }

  const workboardStatus = (): WorkboardStatusView => readWorkboardPluginStatus(readConfig().config)

  const workboardStatusSet = new Set<string>(WORKBOARD_STATUSES)
  const workboardPrioritySet = new Set<string>(WORKBOARD_PRIORITIES)

  const requireWorkboardEnabled = (): void => {
    if (!workboardStatus().enabled) {
      throw new AppError(
        ERROR_CODES.PLUGIN_OPERATION_FAILED,
        'Workboard 未启用，请先启用并重启网关'
      )
    }
  }

  const normalizeWorkboardStatus = (value: unknown): string => {
    if (typeof value !== 'string' || !workboardStatusSet.has(value)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务状态不合法')
    }
    return value
  }

  const normalizeWorkboardPriority = (value: unknown): string => {
    if (typeof value !== 'string' || !workboardPrioritySet.has(value)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务优先级不合法')
    }
    return value
  }

  let acpSetupInFlight: Promise<AcpSetupResultView> | null = null
  let acpStatusInFlight: Promise<AcpStatusView> | null = null
  const acpHarnessInitInFlight = new Map<string, Promise<AcpHarnessInitResultView>>()
  const acpInstallInFlight = new Map<string, Promise<AcpInstallResultView>>()
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const listAcpxPlugin = async (runner: CliRunner): Promise<{ checked: boolean; installed: boolean }> => {
    try {
      const listed = await runner.run(['plugins', 'list', '--json'])
      if (listed.code !== 0) return { checked: false, installed: false }
      const parsed = JSON.parse(stripBom(String(listed.stdout ?? ''))) as { plugins?: unknown }
      if (!Array.isArray(parsed.plugins)) return { checked: false, installed: false }
      return {
        checked: true,
        installed: parsed.plugins.some((item) => {
          const record = asRecord(item)
          return typeof record?.id === 'string' && record.id.toLowerCase() === 'acpx'
        })
      }
    } catch {
      return { checked: false, installed: false }
    }
  }
  acpxPluginCheck = () => listAcpxPlugin(cli)
  // 插件安装/刷 registry 与 OpenClaw 的插件捕获、重载可能并发；这些错误属于可重试的生命周期竞争，
  // 不是网络失败，遇到时让出一次生命周期窗口再继续，避免用户第一次点击就拿到失败结果。
  const isTransientPluginFailure = (result: CliRunResult): boolean => {
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return /Native plugin (?:directory|companion) changed during admission|Another plugin or config operation is already running|Plugin native capture cleanup failed|ENOTEMPTY/i.test(text)
  }
  const runSetupAcp = async (): Promise<AcpSetupResultView> => {
    const before = readConfig()
    if (!before.config) {
      throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '未找到可用的 openclaw.json')
    }
    const statusBefore = readStatus(before.config)
    if (!statusBefore.pluginSystemEnabled) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OpenClaw 插件系统已被全局关闭')
    }
    if (statusBefore.pluginDenied) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'acpx 在 plugins.deny 中，请先从黑名单移除')
    }

    // 配置条目存在 ≠ 插件包实际可用；先用 plugins list 核验，校验失败才回退到条目判断。
    const initialPresence = await listAcpxPlugin(cli)
    const pluginInstalled = initialPresence.checked
      ? initialPresence.installed
      : statusBefore.pluginEntryPresent
    const needInstall = initialPresence.checked
      ? !initialPresence.installed
      : !statusBefore.pluginEntryPresent

    let installedPlugin = false
    let setupWarning: string | undefined
    if (needInstall) {
      const installAcpx = async (): Promise<CliRunResult> => {
        try {
          return await installCli.run(['plugins', 'install', 'npm:@openclaw/acpx', '--force'])
        } catch {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '安装 acpx 插件失败')
        }
      }
      let installResult = await installAcpx()
      if (installResult.code !== 0) {
        // 复现过“install 返回非 0，但插件实际已落盘并 loaded”的 OpenClaw 原生捕获竞态。
        // 先按真实安装态判断；如果插件已经可用，就继续写配置，不能把它当成网络失败。
        let presence = await listAcpxPlugin(cli)
        if (!presence.installed && isTransientPluginFailure(installResult)) {
          await wait(1500)
          installResult = await installAcpx()
          presence =
            installResult.code === 0
              ? { checked: true, installed: true }
              : await listAcpxPlugin(cli)
        }
        if (!presence.installed) {
          throw new AppError(
            ERROR_CODES.PLUGIN_OPERATION_FAILED,
            '安装 acpx 插件失败，请检查网络或 OpenClaw 日志'
          )
        }
      }
      installedPlugin = true
    }
    // 配置条目缺失但扩展目录已存在（典型的半安装/registry 记录缺失）时刷新插件 registry，
    // 让 gateway 拿到可信记录；新装插件也刷新一次，避免后续加载时 record-missing。
    if (installedPlugin || (!statusBefore.pluginEntryPresent && pluginInstalled)) {
      let refreshed
      try {
        refreshed = await installCli.run(['plugins', 'registry', '--refresh'])
      } catch {
        refreshed = { code: -1, stdout: '', stderr: 'registry refresh threw' }
      }
      if (refreshed.code !== 0 && isTransientPluginFailure(refreshed)) {
        await wait(1500)
        try {
          refreshed = await installCli.run(['plugins', 'registry', '--refresh'])
        } catch {
          refreshed = { code: -1, stdout: '', stderr: 'registry refresh threw' }
        }
      }
      if (refreshed.code !== 0) {
        // registry 只是本地索引；刷新失败不应把已经装好的 acpx 和 ACP 配置一起判死。
        setupWarning = 'acpx 已安装/配置，但刷新插件 registry 失败；如网关未加载 acpx，请稍后重试或重启网关'
      }
    }
    if (needInstall) {
      const finalPresence = await listAcpxPlugin(cli)
      if (finalPresence.checked && !finalPresence.installed) {
        throw new AppError(
          ERROR_CODES.PLUGIN_OPERATION_FAILED,
          '安装 acpx 插件失败：plugins install 已完成但 plugins list 未发现 acpx'
        )
      }
      if (!finalPresence.checked) {
        setupWarning =
          setupWarning ?? 'acpx 已安装/配置，但 plugins list 无法复核安装状态'
      }
    }
    const current = readConfig()
    const config = current.config ?? before.config
    const status = readStatus(config)
    if (status.pluginDenied) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'acpx 在 plugins.deny 中，请先从黑名单移除')
    }
    await patchConfig(buildAcpConfigPatch(config, status))
    return {
      status: readStatus(readConfig().config),
      installedPlugin,
      ...(setupWarning ? { warning: setupWarning } : {})
    }
  }

  const resolveMainWorkspace = (): string | undefined => {
    const { config } = readConfig()
    const root = asRecord(config)
    const agents = asRecord(root?.agents)
    const defaults = asRecord(agents?.defaults)
    const entries = asRecord(agents?.entries)
    const main = asRecord(entries?.main)
    const gatewayEnv = buildOpenClawEnv(options.dataDir, options.nodePath)
    const cwdBase = openClawPaths.installDir(options.dataDir)
    const osHome =
      gatewayEnv.HOME?.trim() || gatewayEnv.USERPROFILE?.trim() || options.dataDir
    const rawOpenClawHome = gatewayEnv.OPENCLAW_HOME?.trim()
    const homeBase = rawOpenClawHome
      ? rawOpenClawHome === '~'
        ? osHome
        : rawOpenClawHome.startsWith('~/') || rawOpenClawHome.startsWith('~\\')
          ? resolve(osHome, rawOpenClawHome.slice(2))
          : resolve(cwdBase, rawOpenClawHome)
      : osHome
    // 对齐 OpenClaw resolveAgentWorkspaceDir(main)：entry.workspace 优先；只有 legacy 单 main
    // roster 时用 defaults.workspace；出现其它 agent（如 feiyu）后主 Agent 落在 defaults.workspace/main。
    const entryIds = Object.keys(entries ?? {}).map((id) => id.toLowerCase())
    const hasOtherAgents = entryIds.some((id) => id !== 'main')
    const entryWorkspace = asString(main?.workspace)?.trim()
    const defaultsWorkspace = asString(defaults?.workspace)?.trim()
    const raw =
      entryWorkspace ??
      (defaultsWorkspace
        ? hasOtherAgents
          ? join(defaultsWorkspace, 'main')
          : defaultsWorkspace
        : undefined)
    const value = raw?.trim()
    if (!value) return undefined
    const expanded =
      value === '~'
        ? homeBase
        : value.startsWith('~/') || value.startsWith('~\\')
          ? resolve(homeBase, value.slice(2))
          : isAbsolute(value)
            ? value
            : resolve(cwdBase, value)
    return existsSync(expanded) ? expanded : undefined
  }

  const acpHarnessTarget = (agent: {
    id: string
    command: string | null
    args: string[]
    detected: boolean
    detectedCommand?: string
    configured?: boolean
  }): AcpHarnessTarget => {
    const command = agent.command ?? agent.detectedCommand ?? ''
    const resolvedCommand =
      (command ? findCommand(command) : null) ??
      (agent.detectedCommand ? findCommand(agent.detectedCommand) : null)
    return {
      id: agent.id,
      command,
      args: agent.args,
      detected: agent.detected,
      ...(agent.detectedCommand ? { detectedCommand: agent.detectedCommand } : {}),
      ...(resolvedCommand ? { resolvedCommand } : {}),
      ...(agent.configured !== undefined ? { configured: agent.configured } : {}),
      workspace: resolveMainWorkspace()
    }
  }

  // harness 检测只补充状态，不因本机 DSH 配置缺失拖垮整个 ACP 检测。
  const enrichAcpHarnessStatus = async (status: AcpStatusView): Promise<AcpStatusView> => {
    await Promise.all(
      status.agents.map(async (agent) => {
        try {
          const harness = await acpHarness.detect(acpHarnessTarget(agent))
          if (harness) agent.harness = harness
        } catch {
          /* 单个 harness 检测失败不阻断其它 Agent 状态 */
        }
      })
    )
    return status
  }

  return {
    getAgentRuntime(agentId: unknown): AgentRuntimeView | undefined {
      if (typeof agentId !== 'string') return undefined
      const id = normalizeAgentId(agentId)
      if (!id) return undefined
      const { config } = readConfig()
      const root = asRecord(config)
      const agents = asRecord(root?.agents)
      const entries = asRecord(agents?.entries)
      if (!entries) return undefined
      for (const [rawKey, rawEntry] of Object.entries(entries)) {
        if (normalizeAgentId(rawKey) !== id) continue
        const entry = asRecord(rawEntry)
        return entry ? readAgentRuntime(entry) : undefined
      }
      return undefined
    },

    async listRoster(): Promise<AgentRosterView> {
      const warnings: string[] = []
      let cliItems: unknown[] | null = null
      try {
        const result = await cli.run(['agents', 'list', '--json', '--bindings'])
        if (result.code === 0) {
          try {
            const parsed = JSON.parse(stripBom(result.stdout))
            if (Array.isArray(parsed)) cliItems = parsed
            else warnings.push('Agent CLI 返回格式异常，已回退配置')
          } catch {
            warnings.push('Agent CLI 输出无法解析，已回退配置')
          }
        } else {
          warnings.push('Agent CLI 执行失败，已回退配置')
        }
      } catch {
        warnings.push('Agent CLI 不可用，已回退配置')
      }
      const { config, warning } = readConfig()
      if (warning) warnings.push(warning)
      return buildAgentRoster({ config, cliItems, managedAgents, warnings })
    },

    async getWorkboardStatus(): Promise<WorkboardStatusView> {
      return workboardStatus()
    },

    async listWorkboardCards(): Promise<WorkboardListView> {
      const status = workboardStatus()
      if (!status.enabled) {
        return { enabled: false, cards: [], ...(status.reason ? { reason: status.reason } : {}) }
      }
      const payload = await runCliJson(
        ['workboard', 'list', '--json'],
        '读取 Workboard 任务失败',
        ERROR_CODES.PLUGIN_OPERATION_FAILED
      )
      return { enabled: true, cards: mapWorkboardListPayload(payload) }
    },

    async getWorkboardCard(id: string): Promise<WorkboardCardResultView> {
      if (!isValidWorkboardCardId(id)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务 ID 不合法')
      }
      const status = workboardStatus()
      if (!status.enabled) {
        return { enabled: false, ...(status.reason ? { reason: status.reason } : {}) }
      }
      const payload = await runCliJson(
        ['workboard', 'show', id, '--json'],
        '读取 Workboard 任务失败',
        ERROR_CODES.PLUGIN_OPERATION_FAILED
      )
      const card = mapWorkboardShowPayload(payload)
      if (!card) {
        throw new AppError(ERROR_CODES.OPENCLAW_INVALID_OUTPUT, '读取 Workboard 任务失败')
      }
      return { enabled: true, card }
    },

    async createWorkboardCard(input: unknown): Promise<WorkboardCardView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      requireWorkboardEnabled()
      const title = typeof payload.title === 'string' ? payload.title.trim() : ''
      if (!title) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务标题不能为空')
      if (title.startsWith('-')) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务标题不能以 - 开头')
      }
      const args = ['workboard', 'create', title]
      if (payload.notes !== undefined && payload.notes !== null && payload.notes !== '') {
        if (typeof payload.notes !== 'string') {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务备注必须是字符串')
        }
        const notes = payload.notes.trim()
        // 用 `--opt=value` 形式：备注/标签可能以 `-` 开头（如 `- 第一条`），避免被当成新选项。
        if (notes) args.push(`--notes=${notes}`)
      }
      if (payload.status !== undefined && payload.status !== null && payload.status !== '') {
        args.push('--status', normalizeWorkboardStatus(payload.status))
      }
      if (payload.priority !== undefined && payload.priority !== null && payload.priority !== '') {
        args.push('--priority', normalizeWorkboardPriority(payload.priority))
      }
      if (payload.agentId !== undefined && payload.agentId !== null && payload.agentId !== '') {
        const { entries } = readEntriesOrThrow()
        const { id } = requireAgent(entries, payload.agentId)
        args.push('--agent', id)
      }
      if (payload.labels !== undefined && payload.labels !== null) {
        if (!Array.isArray(payload.labels)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务标签必须是数组')
        }
        const labels = payload.labels.map((item) => {
          if (typeof item !== 'string') {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务标签必须是字符串')
          }
          const label = item.trim()
          if (/[,\r\n]/.test(label)) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务标签不能包含逗号或换行')
          }
          return label
        }).filter(Boolean)
        if (labels.length) args.push(`--labels=${labels.join(',')}`)
      }
      if (payload.board !== undefined && payload.board !== null && payload.board !== '') {
        if (
          typeof payload.board !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(payload.board.trim())
        ) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '看板 ID 不合法')
        }
        args.push('--board', payload.board.trim())
      }
      args.push('--json')
      const result = await runCliJson(args, '创建任务失败', ERROR_CODES.PLUGIN_OPERATION_FAILED)
      const card = mapWorkboardShowPayload(result)
      if (!card) throw new AppError(ERROR_CODES.OPENCLAW_INVALID_OUTPUT, '创建任务失败')
      return card
    },

    async listSessions(): Promise<AgentSessionsView> {
      const payload = await runCliJson(
        ['sessions', '--all-agents', '--json'],
        '读取会话列表失败',
        ERROR_CODES.OPENCLAW_NOT_READY
      )
      return mapSessionsPayload(payload)
    },

    async abortSession(sessionKey: unknown): Promise<AgentAbortSessionResultView> {
      const key = typeof sessionKey === 'string' ? sessionKey.trim() : ''
      if (!key || key.startsWith('-') || /[\r\n]/.test(key)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '会话键不合法')
      }
      const args = [
        'gateway',
        'call',
        'sessions.abort',
        '--params',
        JSON.stringify({ key }),
        '--json',
        '--timeout',
        '20000'
      ]
      const port = resolveGatewayPort()
      if (port) args.push('--port', String(port))
      const result = await runCliJson(args, '停止会话失败', ERROR_CODES.PLUGIN_OPERATION_FAILED)
      const record = asRecord(result)
      if (record && record.ok === false) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '停止会话失败')
      }
      return { aborted: true }
    },

    async updateCollaboration(input: unknown): Promise<AgentCollaborationResultView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const { entries } = readEntriesOrThrow()
      const { id, key } = requireAgent(entries, payload.agentId)
      assertEditableAgent(id, '编辑协作配置')
      const allowAgents = normalizeAllowAgents(payload.allowAgents, entries)
      const mode = normalizeDelegationMode(payload.delegationMode)
      const subagents: Record<string, unknown> = { allowAgents }
      if (mode !== undefined) subagents.delegationMode = mode
      await patchConfig({ agents: { entries: { [key]: { subagents } } } })
      return {
        agentId: id,
        allowAgents,
        ...(typeof mode === 'string' && mode ? { delegationMode: mode } : {})
      }
    },

    async enrollAcpAgent(input: unknown): Promise<AgentAcpEnrollResultView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const rawId = typeof payload.agentId === 'string' ? payload.agentId.trim() : ''
      const id = normalizeAgentId(rawId)
      if (!id || id !== rawId) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Agent ID 仅支持小写字母、数字、连字符和下划线'
        )
      }
      if (id === 'openclaw' || id === 'crestodian') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 为系统保留字')
      }
      const { entries } = readEntriesOrThrow()
      const resolved = requireAgent(entries, id)
      assertEditableAgent(id, '加入 ACP 名册')

      // runtime.acp.agent：ACP harness id，只允许安全标识（acpx 别名/命令 key），不接收任意命令行
      const rawHarness =
        typeof payload.harnessAgent === 'string' && payload.harnessAgent.trim()
          ? payload.harnessAgent.trim()
          : id
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawHarness)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP harness Agent 标识不合法')
      }
      const harnessAgent = normalizeAgentId(rawHarness) || rawHarness.toLowerCase()

      const modeRaw = payload.mode === undefined || payload.mode === null || payload.mode === ''
        ? 'persistent'
        : payload.mode
      if (modeRaw !== 'persistent' && modeRaw !== 'oneshot') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP mode 仅支持 persistent / oneshot')
      }
      const backend =
        typeof payload.backend === 'string' && payload.backend.trim()
          ? payload.backend.trim()
          : 'acpx'
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(backend)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP backend 标识不合法')
      }

      let cwd: string | undefined
      if (payload.cwd !== undefined && payload.cwd !== null && payload.cwd !== '') {
        if (typeof payload.cwd !== 'string' || !payload.cwd.trim() || !isAbsolute(payload.cwd.trim())) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP cwd 必须是绝对路径')
        }
        const trimmedCwd = payload.cwd.trim()
        // 拒绝文件系统根、盘根与 Windows 尾点/尾空格路径（这类路径会让 harness 启动即失败或语义歧义）。
        const resolvedCwd = resolve(trimmedCwd)
        if (parse(resolvedCwd).root === resolvedCwd) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP cwd 不能是文件系统根目录')
        }
        if (process.platform === 'win32' && /[ .]$/.test(trimmedCwd)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP cwd 路径段不能以点或空格结尾')
        }
        cwd = trimmedCwd
      }

      const acp: AgentAcpEnrollResultView['runtime']['acp'] = {
        agent: harnessAgent,
        backend,
        mode: modeRaw
      }
      if (cwd) acp.cwd = cwd
      const runtime = { type: 'acp' as const, acp }

      // 先写 runtime（RFC7396 深合并，只动该 agent 的 runtime 键，不碰其它配置）
      await patchConfig({ agents: { entries: { [resolved.key]: { runtime } } } })

      // 可选：把该 ACP Agent 纳入协调者的 subagents.allowAgents（编排闭环）。
      // 只在目标协调者现有 allowAgents 未含它时追加并整组写回；不删除任何既有授权。
      const collaborationUpdated: string[] = []
      if (Array.isArray(payload.allowDelegationFrom)) {
        for (const rawOwner of payload.allowDelegationFrom) {
          if (typeof rawOwner !== 'string') continue
          const ownerId = normalizeAgentId(rawOwner)
          if (!ownerId || ownerId === id || collaborationUpdated.includes(ownerId)) continue
          // 每个协调者写入前重读最新 entries：并发 enroll/协作保存经同一串行 patch 队列，
          // 用旧快照整组覆盖会 lost update 丢掉其它请求刚追加的授权（对抗审查 P2-2）。
          const latest = readEntriesOrThrow()
          const ownerResolved = resolveAgent(latest.entries, ownerId)
          if (!ownerResolved) continue
          const ownerEntry = asRecord(latest.entries[ownerResolved.key]) ?? {}
          const subagents = asRecord(ownerEntry.subagents) ?? {}
          const current = asStringArray(subagents.allowAgents)
          if (current.includes(id)) continue
          const nextAllow = [...current, id]
          await patchConfig({
            agents: { entries: { [ownerResolved.key]: { subagents: { allowAgents: nextAllow } } } }
          })
          collaborationUpdated.push(ownerId)
        }
      }

      return { agentId: id, runtime, collaborationUpdated }
    },

    async setDefaultAgent(agentId: unknown): Promise<AgentUpdateResultView> {
      const { entries } = readEntriesOrThrow()
      const { id } = requireAgent(entries, agentId)
      assertEditableAgent(id, '设为系统默认')
      await patchConfig({ agents: { defaults: { systemAgent: { agentId: id } } } })
      return { agentId: id }
    },

    async updateAgent(input: unknown): Promise<AgentUpdateResultView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const { entries } = readEntriesOrThrow()
      const { id, key } = requireAgent(entries, payload.agentId)
      assertEditableAgent(id, '编辑')
      const patchEntry: Record<string, unknown> = {}

      if ('name' in payload) {
        if (payload.name === null || payload.name === '') {
          patchEntry.name = null
        } else if (typeof payload.name === 'string') {
          const name = payload.name.trim()
          if (!name) patchEntry.name = null
          else patchEntry.name = name
        } else {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '显示名必须是字符串')
        }
      }

      if ('model' in payload) {
        if (payload.model === null || payload.model === '') {
          patchEntry.model = null
        } else {
          patchEntry.model = normalizeModel(payload.model)
        }
      }

      if ('workspace' in payload && payload.workspace !== undefined) {
        patchEntry.workspace = normalizeWorkspace(payload.workspace)
      }

      if (Object.keys(patchEntry).length === 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '没有可保存的修改')
      }
      await patchConfig({ agents: { entries: { [key]: patchEntry } } })
      return { agentId: id }
    },

    async createAgent(input: unknown): Promise<AgentCreateResultView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const id = normalizeAgentIdForCreate(payload.id)
      const { entries } = readEntriesOrThrow()
      if (Object.keys(entries).some((key) => normalizeAgentId(key) === id)) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Agent 已存在')
      }

      const workspace =
        payload.workspace === undefined || payload.workspace === ''
          ? join(openClawPaths.configDir(options.dataDir), `workspace-${id}`)
          : normalizeWorkspace(payload.workspace)
      const model =
        payload.model === undefined || payload.model === null || payload.model === ''
          ? undefined
          : normalizeModel(payload.model)
      const name =
        typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined
      const role = normalizeOptionalRole(payload.role)

      const args = ['agents', 'add', id]
      if (role) args.push('--role', role)
      args.push('--workspace', workspace, '--non-interactive', '--json')
      if (model) args.push('--model', model)
      const result = await runCliJson(args, '创建 Agent 失败', ERROR_CODES.PLUGIN_OPERATION_FAILED)
      const summary = asRecord(result) ?? {}
      const agentId = asString(summary.agentId) ?? id
      if (name && name !== agentId) {
        try {
          await patchConfig({ agents: { entries: { [agentId]: { name } } } })
        } catch {
          throw new AppError(
            ERROR_CODES.PLUGIN_OPERATION_FAILED,
            'Agent 已创建，但显示名保存失败'
          )
        }
      }
      const displayName = name ?? asString(summary.name)
      return {
        agentId,
        ...(displayName ? { name: displayName } : {}),
        ...(asString(summary.workspace) ?? workspace
          ? { workspace: asString(summary.workspace) ?? workspace }
          : {}),
        ...(asString(summary.agentDir) ? { agentDir: asString(summary.agentDir) } : {})
      }
    },

    async createTeam(input: unknown): Promise<AgentTeamCreateResultView> {
      const payload = input === undefined ? {} : asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const prefix = normalizeOptionalTeamPrefix(payload.prefix)
      const workspaceRoot =
        payload.workspaceRoot === undefined || payload.workspaceRoot === null || payload.workspaceRoot === ''
          ? undefined
          : normalizeWorkspace(payload.workspaceRoot)

      const args = ['agents', 'team', 'create', '--non-interactive', '--json']
      if (prefix) args.push('--prefix', prefix)
      if (workspaceRoot) args.push('--workspace-root', workspaceRoot)
      const result = await runCliJson(args, '创建协作团队失败', ERROR_CODES.PLUGIN_OPERATION_FAILED)
      const summary = asRecord(result) ?? {}
      const agentIds = Array.isArray(summary.agents)
        ? summary.agents
            .map((entry) => asString(asRecord(entry)?.agentId))
            .filter((id): id is string => Boolean(id))
        : []
      const coordinatorId = asString(summary.coordinatorId)
      const ambientOwnerId = asString(summary.ambientOwnerId)
      const note = asString(summary.note)
      return {
        agentIds,
        ...(coordinatorId ? { coordinatorId } : {}),
        ...(ambientOwnerId ? { ambientOwnerId } : {}),
        ...(note ? { note } : {})
      }
    },

    async deleteAgent(agentId: unknown): Promise<AgentDeleteResultView> {
      const { entries, root } = readEntriesOrThrow()
      const { id } = requireAgent(entries, agentId)
      if (managedAgents[id]) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          '大肥鱼 Agent 由角色模块托管，不能在多 Agent 页面删除'
        )
      }
      if (id === 'main') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'main 是 Umi 默认入口，不能删除')
      }
      if (Object.keys(entries).length <= 1) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '至少保留一个 Agent')
      }
      const agents = asRecord(root.agents)
      const defaults = asRecord(agents?.defaults)
      const systemAgent = asRecord(defaults?.systemAgent)
      if (normalizeAgentId(systemAgent?.agentId) === id) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '请先修改系统默认 Agent，再删除')
      }
      const result = await runCliJson(
        ['agents', 'delete', id, '--force', '--json'],
        '删除 Agent 失败',
        ERROR_CODES.PLUGIN_OPERATION_FAILED
      )
      const record = asRecord(result) ?? {}
      return {
        agentId: id,
        removedCount: Array.isArray(record.removed) ? record.removed.length : 0,
        failedCount: Array.isArray(record.failed) ? record.failed.length : 0,
        cronCleanupSkipped: record.cronCleanupSkipped === true,
        purgeFailed: record.purgeFailed === true
      }
    },

    async getAgentChannels(agentId: unknown): Promise<AgentChannelView[]> {
      const { entries } = readEntriesOrThrow()
      const { id } = requireAgent(entries, agentId)
      try {
        return (await listChatChannels(cli, id)).map(mapChannel)
      } catch (error) {
        return channelError(error, '读取渠道绑定失败')
      }
    },

    async setAgentChannels(agentId: unknown, desired: unknown): Promise<AgentChannelsSetView> {
      const { entries } = readEntriesOrThrow()
      const { id } = requireAgent(entries, agentId)
      if (managedAgents[id]) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '大肥鱼渠道请在大肥鱼页面管理')
      }
      try {
        const result = await setChatChannels(cli, desired, id)
        return {
          channels: result.channels.map(mapChannel),
          added: result.added,
          removed: result.removed
        }
      } catch (error) {
        return channelError(error, '保存渠道绑定失败')
      }
    },

    async getAcpStatus(): Promise<AcpStatusView> {
      if (!acpStatusInFlight) {
        const task = enrichAcpHarnessStatus(
          readStatus(readConfig().config)
        ).finally(() => {
          if (acpStatusInFlight === task) acpStatusInFlight = null
        })
        acpStatusInFlight = task
      }
      return acpStatusInFlight
    },

    async setupAcp(): Promise<AcpSetupResultView> {
      // 配置写入会让未完成的旧状态检测过期：作废缓存，避免 setup 完成后 UI 又拿到 setup 前的状态。
      acpStatusInFlight = null
      if (!acpSetupInFlight) {
        acpSetupInFlight = runSetupAcp().finally(() => {
          acpSetupInFlight = null
          acpStatusInFlight = null
        })
      }
      return acpSetupInFlight
    },

    async initializeAcpHarness(agentId: unknown): Promise<AcpHarnessInitResultView> {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      if (!id) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      const status = readStatus(readConfig().config)
      const agent = status.agents.find((item) => item.id === id)
      if (!agent) {
        throw new AppError(ERROR_CODES.NOT_FOUND, '未知的 ACP Agent')
      }
      const existing = acpHarnessInitInFlight.get(id)
      if (existing) return existing
      acpStatusInFlight = null
      const task = acpHarness
        .initialize(acpHarnessTarget(agent))
        .then((result) => {
          if (!result) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 ACP Agent 暂不支持初始化')
          }
          return result
        })
        .catch((error: unknown) => {
          if (error instanceof AppError) throw error
          throw new AppError(
            ERROR_CODES.PLUGIN_OPERATION_FAILED,
            error instanceof Error && error.message ? error.message : '初始化 ACP harness 失败'
          )
        })
        .finally(() => {
          acpHarnessInitInFlight.delete(id)
          acpStatusInFlight = null
        })
      acpHarnessInitInFlight.set(id, task)
      return task
    },

    async installAcpAgent(agentId: unknown): Promise<AcpInstallResultView> {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      if (!id) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      const existing = acpInstallInFlight.get(id)
      if (existing) return existing
    const status = readStatus(readConfig().config)
      const agent = status.agents.find((item) => item.id === id)
      if (!agent) {
        throw new AppError(ERROR_CODES.NOT_FOUND, '未知的 ACP Agent')
      }
      if (!agent.installable) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 ACP Agent 暂不支持应用内一键安装')
      }
      acpStatusInFlight = null
      const task = acpInstaller
        .install(id)
        .then(async (result) => {
          acpStatusInFlight = null
          try {
            const next = await enrichAcpHarnessStatus(readStatus(readConfig().config))
            return { ...result, status: next }
          } catch {
            return result
          }
        })
        .catch((error: unknown) => {
          if (error instanceof AppError) throw error
          throw new AppError(
            ERROR_CODES.PLUGIN_OPERATION_FAILED,
            error instanceof Error && error.message ? error.message : '安装 ACP Agent 失败'
          )
        })
        .finally(() => {
          acpInstallInFlight.delete(id)
          acpStatusInFlight = null
        })
      acpInstallInFlight.set(id, task)
      return task
    },

    async enableWorkboard(): Promise<WorkboardEnableResultView> {
      if (!options.enableWorkboard) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'Workboard 启用能力未接线')
      }
      let result
      try {
        result = await options.enableWorkboard()
      } catch {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '启用 Workboard 失败')
      }
      if (!result.ok) {
        throw new AppError(
          ERROR_CODES.PLUGIN_OPERATION_FAILED,
          result.error || '启用 Workboard 失败'
        )
      }
      return { enabled: true, alreadyEnabled: result.alreadyEnabled }
    }
  }
}
