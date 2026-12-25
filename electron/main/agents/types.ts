// electron/main/agents/types.ts —— 多 Agent 管理/工作台的共享视图类型
//
// 这些类型是 preload 与渲染端消费的 JSON 形状。OpenClaw 的原始配置/CLI 输出不直接透出，
// 避免把内部字段变成前端契约；workspace/agentDir 是页面展示需要而显式保留的路径字段，
// 需要新字段时在这里显式增加并补验收。

export type AgentManagedBy = 'character'
export type AgentRosterSource = 'cli' | 'config'

/**
 * agents.entries.<id>.runtime 的名册视图（批次 3）。
 * 只投影界面徽标/对话路由需要的字段，不把整个 runtime 原始对象透给前端。
 */
export interface AgentRuntimeView {
  /** acp = 外部 ACP harness；embedded = OpenClaw 内置 runtime */
  kind: 'acp' | 'embedded'
  /** runtime.acp.agent：ACP harness id（如 claude/codex/dsh） */
  acpAgent?: string
  backend?: string
  mode?: 'oneshot' | 'persistent'
  cwd?: string
}

export interface AgentBindingView {
  channel: string
  accountId?: string
  peer?: { kind?: string; id?: string }
  guildId?: string
  teamId?: string
}

export interface AgentRosterItem {
  id: string
  name: string
  workspace?: string
  agentDir?: string
  isDefault: boolean
  isSystemAgent: boolean
  bindings: AgentBindingView[]
  allowAgents: string[]
  delegationMode?: string
  model?: string
  skills?: string[]
  managedBy?: AgentManagedBy
  /** 配置的 agent runtime（ACP 名册 Agent 带 kind:'acp'，界面显示徽标并改走 Gateway agent） */
  runtime?: AgentRuntimeView
  degraded?: boolean
  createdAt?: number
}

export interface AgentRosterView {
  agents: AgentRosterItem[]
  systemAgentId: string | null
  source: AgentRosterSource
  warnings: string[]
}

export type WorkboardDisabledReason =
  | 'config-missing'
  | 'plugins-disabled'
  | 'denied'
  | 'not-allowed'
  | 'disabled'

export interface WorkboardStatusView {
  enabled: boolean
  reason?: WorkboardDisabledReason
}

export interface WorkboardEventView {
  id?: string
  kind?: string
  at?: number
  fromStatus?: string
  toStatus?: string
}

export interface WorkboardCardView {
  id: string
  title: string
  status: string
  priority?: string
  labels: string[]
  notes?: string
  agentId?: string
  createdAt?: number
  updatedAt?: number
  startedAt?: number
  sessionKey?: string
  events: WorkboardEventView[]
}

export interface WorkboardListView {
  enabled: boolean
  cards: WorkboardCardView[]
  reason?: WorkboardDisabledReason
}

export interface WorkboardCardResultView {
  enabled: boolean
  card?: WorkboardCardView
  reason?: WorkboardDisabledReason
}

export interface AgentSessionView {
  agentId: string
  key: string
  sessionId?: string
  label?: string
  status?: string
  kind?: string
  model?: string
  modelProvider?: string
  totalTokens?: number
  totalTokensFresh?: boolean
  contextTokens?: number
  updatedAt?: number
  parentSessionKey?: string
  spawnedBy?: string
  spawnDepth?: number
  subagentRole?: string
  runtimeLabel?: string
  /** 会话 owner 投影（工作流按 owner 分组；缺省时渲染回退 agentId） */
  ownerId?: string
  ownerType?: 'agent' | 'human' | 'system'
  ownerLabel?: string
}

export interface AgentSessionsView {
  sessions: AgentSessionView[]
  count: number
  totalCount: number
  limitApplied: number | null
  hasMore: boolean
}

export type DelegationMode = '' | 'prefer' | 'suggest'

export interface AgentCollaborationInput {
  agentId: string
  allowAgents: string[]
  delegationMode?: DelegationMode
}

export interface AgentCollaborationResultView {
  agentId: string
  allowAgents: string[]
  delegationMode?: string
}

/** 批次 3：把一个已存在的名册 Agent 标记为 ACP runtime 并（可选）纳入协调者 allowAgents */
export interface AgentAcpEnrollInput {
  agentId: string
  /** runtime.acp.agent（ACP harness id）；缺省用 agentId */
  harnessAgent?: string
  backend?: string
  mode?: 'oneshot' | 'persistent'
  cwd?: string
  /** 把该 ACP Agent 追加进这些协调者 Agent 的 subagents.allowAgents */
  allowDelegationFrom?: string[]
}

export interface AgentAcpEnrollResultView {
  agentId: string
  runtime: {
    type: 'acp'
    acp: {
      agent: string
      backend: string
      mode: 'oneshot' | 'persistent'
      cwd?: string
    }
  }
  /** 实际写入了 allowAgents 变更的协调者 id（已含目标、无需写的不出现） */
  collaborationUpdated: string[]
}

export interface AgentUpdateInput {
  agentId: string
  name?: string
  model?: string | null
  workspace?: string
}

export interface AgentUpdateResultView {
  agentId: string
}

export interface AgentCreateInput {
  id: string
  name?: string
  workspace?: string
  model?: string
  role?: string
}

export interface AgentCreateResultView {
  agentId: string
  name?: string
  workspace?: string
  agentDir?: string
}

export interface AgentTeamCreateInput {
  prefix?: string
  workspaceRoot?: string
}

export interface AgentTeamCreateResultView {
  agentIds: string[]
  coordinatorId?: string
  ambientOwnerId?: string
  note?: string
}

export interface WorkboardTaskCreateInput {
  title: string
  notes?: string
  status?: string
  priority?: string
  agentId?: string
  labels?: string[]
  board?: string
}

export interface AgentAbortSessionResultView {
  aborted: boolean
}

export interface AgentDeleteResultView {
  agentId: string
  removedCount: number
  failedCount: number
  cronCleanupSkipped: boolean
  purgeFailed: boolean
}

export interface AgentChannelView {
  id: string
  label: string
  accounts: string[]
  bound: boolean
  blockedReason: 'multi-account' | 'other-agent' | null
  blockedBy?: string
}

export interface AgentChannelsSetView {
  channels: AgentChannelView[]
  added: string[]
  removed: string[]
}

export interface AgentsChatSendInput {
  agentId: string
  text: string
}

export interface AgentsChatSendResultView {
  runId: string
  agentId: string
  conversationKey: string
}

export interface AgentsChatEvent {
  runId: string
  agentId: string
  kind: 'chunk' | 'done' | 'error'
  text?: string
  error?: string
  aborted?: boolean
}

export interface AcpAgentView {
  id: string
  label: string
  mode: 'builtin' | 'custom'
  /** null 表示使用 acpx 内置别名；否则是写入 plugins.entries.acpx.config.agents 的命令 */
  command: string | null
  args: string[]
  detected: boolean
  detectedCommand?: string
  configured: boolean
  /** acp.allowedAgents 为空时不限制；非空时必须在名单里 */
  allowed: boolean
  /** 启动参数需要规范化/含危险项时的提示；应用 ACP 配置会改成安全参数 */
  argsWarning?: string
  /** 启动命令不是官方允许清单/命中 WorkBuddy 私有目录时的提示；应用 ACP 配置会移除该项 */
  commandWarning?: string
  /** 配置命令失效时由 detectedCommand 解析到的官方绝对路径 */
  resolvedCommand?: string
  note?: string
  /** 未安装 CLI 时展示的安装/登录指引（不写入 config.agents） */
  installHint?: string
  /** 是否支持应用内一键安装（仅官方 npm 包/官方安装脚本，不接收任意用户输入） */
  installable: boolean
  /** 是否支持 Umi 深度 harness 检测与初始化（当前已接入 DSH、Kimi、Claude、Codex、Qoder CN、TRAE、Cline、CodeBuddy） */
  supportsHarness?: boolean
  /** 外部 harness 自身状态；未接入检测的 Agent 不带该字段 */
  harness?: AcpHarnessStatusView
}

export type AcpHarnessAuthState = 'ready' | 'missing' | 'unknown'

export interface AcpHarnessStatusView {
  id: string
  installed: boolean
  profilePresent: boolean
  initialized: boolean
  provider?: string
  model?: string
  authState: AcpHarnessAuthState
  authDetail: string
  accountLoggedIn: boolean
  apiKeyConfigured: boolean
  /** DSH acp 条目被显式禁用时为 true */
  acpDisabled?: boolean
  /** 当前 profile 使用的 apiKeyEnv 引用名（只用于读取状态，不含密钥值） */
  apiKeyEnv?: string
  ready: boolean
  /** 最近一次真实最小对话验证（session/prompt end_turn）通过的时间戳 ms */
  verifiedAt?: number
  /** 初始化过程中修改了网关/插件配置或依赖网关 env，初始化流程需停启网关生效 */
  requiresGatewayRestart?: boolean
  hint?: string
  error?: string
}

export interface AcpHarnessInitResultView {
  status: AcpHarnessStatusView
  changed: boolean
  ok: boolean
  message: string
}

export interface AcpInstallResultView {
  agentId: string
  ok: boolean
  installed: boolean
  message: string
  /** 安装后的最新 ACP 状态（含 harness 检测），前端可直接替换 */
  status?: AcpStatusView
}

/** 接入向导：拉起外部终端登录的结果 */
export interface AgentConnectLaunchResultView {
  agentId: string
  scriptPath: string
  command: string
  args: string[]
  followUpHint: string
  opened: boolean
}

/** 接入向导：保存第三方配置的结果（不含任何密钥值） */
export interface AgentConnectSaveResultView {
  ok: boolean
  agentId: string
  configPath: string
  backupPath?: string
  changedFields: string[]
  /** 非阻断告警（如 JSONC 注释丢失） */
  warnings?: string[]
}

/** 接入向导：打开配置目录的结果 */
export interface AgentConnectOpenDirResultView {
  agentId: string
  dir: string
}

export interface AcpStatusView {
  acpEnabled: boolean
  backend: string
  allowedAgents: string[]
  pluginSystemEnabled: boolean
  pluginEntryPresent: boolean
  pluginEnabled: boolean
  pluginDenied: boolean
  /** null = 没有 plugins.allow 白名单 */
  pluginAllowed: boolean | null
  ready: boolean
  /** acpx 健康探针目标 Agent id（空串表示未配置，由 acpx 自行决定）；注意探针只测 ACP 握手 */
  probeAgent: string
  agents: AcpAgentView[]
}

export interface AcpSetupResultView {
  status: AcpStatusView
  installedPlugin: boolean
  /** 配置已写入但插件 registry 等非致命步骤失败时的告警 */
  warning?: string
}

export interface WorkboardEnableResultView {
  enabled: boolean
  alreadyEnabled: boolean
}
