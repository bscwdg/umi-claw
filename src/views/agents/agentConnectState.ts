// src/views/agents/agentConnectState.ts —— Agent 接入向导的纯状态机与字段元数据
//
// 为什么在前端再放一份元数据：渲染端不能 import 主进程的 agentConnectPresets 运行时（跨进程边界），
// 只允许 type-only 复用。这里的字段/认证方式仅用于渲染；真正的命令白名单与写入白名单仍在主进程，
// 前端传错字段会被主进程过滤。状态机全部是可单测的纯函数，组件只负责绑定与调用 window.api。

import type { AcpStatusView } from '../../../electron/main/agents/types'

export type WizardStep = 'choose' | 'install' | 'login' | 'apikey' | 'verify' | 'done'

export type AuthMode = 'login' | 'apiKey'

export interface ApiFieldView {
  field: 'baseUrl' | 'apiKey' | 'token' | 'model' | 'providerId' | 'envKey' | 'wireApi' | 'providerType'
  label: string
  placeholder?: string
  required: boolean
  secret?: boolean
}

export interface ProviderPresetView {
  id: string
  label: string
  baseUrl?: string
  model?: string
  wireApi?: string
  providerType?: string
}

export interface AgentConnectMeta {
  id: string
  label: string
  installable: boolean
  authModes: AuthMode[]
  supportsStructuredSave: boolean
  /** managed-env 型 Agent 可在向导里显式清除已保存凭据 */
  supportsClearSaved?: boolean
  loginCommand?: string
  loginHint?: string
  configSubdir?: string
  apiFields: ApiFieldView[]
  presets: ProviderPresetView[]
  note: string
}

/** 与主进程 AGENT_CONNECT_PRESETS 对齐的渲染视图（只保留展示/表单需要的非敏感信息） */
export const AGENT_CONNECT_META: AgentConnectMeta[] = [
  {
    id: 'kimi',
    label: 'Kimi Code',
    installable: true,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    loginCommand: 'kimi login',
    configSubdir: '.kimi-code',
    apiFields: [
      { field: 'providerId', label: 'Provider 名称', placeholder: '如 custom', required: true },
      { field: 'providerType', label: '接口协议类型', placeholder: 'anthropic / openai / openai_responses', required: true },
      { field: 'baseUrl', label: 'Base URL', placeholder: 'https://...', required: true },
      { field: 'apiKey', label: 'API Key', required: true, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '服务商提供的模型名', required: true }
    ],
    presets: [
      { id: 'kimi-official', label: 'Kimi 官方', baseUrl: 'https://api.moonshot.cn/anthropic', providerType: 'anthropic' },
      {
        id: 'custom-anthropic',
        label: '自定义 Anthropic 兼容端点',
        baseUrl: 'https://your-anthropic-compatible-endpoint',
        providerType: 'anthropic'
      }
    ],
    note: '不读取 Kimi 桌面版登录态；桌面版登录后仍需运行一次 kimi login。'
  },
  {
    id: 'claude',
    label: 'Claude Code',
    installable: false,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    loginCommand: 'claude（进入后 /login）',
    configSubdir: '.claude',
    apiFields: [
      { field: 'baseUrl', label: 'Base URL（Anthropic 兼容）', placeholder: 'https://...', required: true },
      { field: 'token', label: 'ANTHROPIC_AUTH_TOKEN', required: false, secret: true },
      { field: 'apiKey', label: 'ANTHROPIC_API_KEY（与 Token 二选一）', required: false, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '如 ark-code-latest', required: true }
    ],
    presets: [
      {
        id: 'ark-coding-plan',
        label: '火山方舟 Ark Coding Plan（Anthropic 兼容）',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
        model: 'ark-code-latest'
      },
      {
        id: 'custom-anthropic',
        label: '自定义 Anthropic 兼容端点',
        baseUrl: 'https://your-anthropic-compatible-endpoint'
      }
    ],
    note: '可直接复用 ~/.claude/settings.json 的第三方模型配置，无需官方账号登录。'
  },
  {
    id: 'codex',
    label: 'Codex',
    installable: false,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    loginCommand: 'codex login',
    configSubdir: '.codex',
    apiFields: [
      { field: 'providerId', label: 'Provider 名称', placeholder: '如 ark', required: true },
      { field: 'baseUrl', label: 'Base URL', placeholder: 'https://...', required: true },
      { field: 'apiKey', label: '密钥值（写入 config.toml 的 experimental_bearer_token，写前自动备份）', required: false, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '如 gpt-5', required: true },
      { field: 'envKey', label: '密钥环境变量名（与密钥值二选一）', placeholder: '如 ARK_API_KEY', required: false },
      { field: 'wireApi', label: '协议类型（responses / chat）', placeholder: 'responses', required: false }
    ],
    presets: [
      {
        id: 'ark-codex',
        label: '火山方舟 Ark Coding Plan（Codex）',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'ark-code-latest',
        wireApi: 'responses'
      }
    ],
    note: 'Umi 读取 ~/.codex/config.toml 并生成隔离运行配置；密钥值以 experimental_bearer_token 明文写入源 config.toml（写前备份），或只写密钥环境变量名交给系统环境，不写进 Umi 隔离配置。'
  },
  {
    id: 'qoder',
    label: 'Qoder 国内版',
    installable: true,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    loginCommand: 'qoderclicn login',
    configSubdir: '.qoder-cn',
    apiFields: [{ field: 'token', label: 'QODERCN_PERSONAL_ACCESS_TOKEN', required: true, secret: true }],
    presets: [],
    note: '国内版固定使用 ~/.qoder-cn，与国际版 ~/.qoder 凭据互不通用；保存的 PAT 写入 Umi 托管环境变量（QODERCN_PERSONAL_ACCESS_TOKEN），重启网关后生效；模型由 Qoder 自身 settings.json 管理；不读取 Qoder IDE 登录态。'
  },
  {
    id: 'trae',
    label: 'TRAE CLI 国内版',
    installable: true,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    loginCommand: 'traecli（进入后 /login）',
    configSubdir: '.trae',
    apiFields: [{ field: 'token', label: 'TRAECLI_PERSONAL_ACCESS_TOKEN', required: true, secret: true }],
    presets: [],
    note: '需个人 Lite/Pro/Pro+/Ultra 订阅或企业版资格；不读取 TRAE IDE / 桌面版登录态。'
  },
  {
    id: 'cline',
    label: 'Cline',
    installable: true,
    authModes: ['login'],
    supportsStructuredSave: false,
    loginCommand: 'cline auth',
    configSubdir: '.cline',
    apiFields: [],
    presets: [],
    note: '模型与密钥按 cline auth 指引写入 ~/.cline。'
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    installable: true,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    loginCommand: 'codebuddy',
    configSubdir: '.codebuddy',
    apiFields: [{ field: 'token', label: 'CODEBUDDY_AUTH_TOKEN', required: true, secret: true }],
    presets: [],
    note: '使用官方独立 CodeBuddy Code，不使用 WorkBuddy 桌面内置精简 CLI，也不桥接 WorkBuddy 登录；保存的 Bearer Token 写入 Umi 托管环境变量（CODEBUDDY_AUTH_TOKEN），重启网关后生效。'
  },
  {
    id: 'workbuddy-desktop',
    label: 'WorkBuddy',
    installable: false,
    authModes: ['login'],
    supportsStructuredSave: false,
    loginCommand: 'WorkBuddy 私有 CLI（ACP 登录）',
    loginHint:
      '将打开浏览器完成 WorkBuddy 账号授权（微信/企业域等以登录页为准）；不会同步桌面版加密登录态。',
    configSubdir: '.codebuddy',
    apiFields: [],
    presets: [],
    note: '需先安装 WorkBuddy 桌面版 5.x；Umi 用 WorkBuddy 私有 CLI 登录 WorkBuddy 自己的账号（凭据文件 workbuddy-desktop.info，与官方 CodeBuddy 登录隔离），不会同步桌面版加密登录态；私有 CLI 配置根与 CodeBuddy 同为 ~/.codebuddy；若 ~/.codebuddy/settings.json 配了 env.CODEBUDDY_AUTH_TOKEN / env.CODEBUDDY_API_KEY（CodeBuddy 凭据），WorkBuddy 会拒绝运行并提示移除。'
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    installable: false,
    authModes: ['login'],
    supportsStructuredSave: false,
    configSubdir: '.dsh',
    apiFields: [],
    presets: [],
    note: 'DSH 使用自身 acp profile 的 provider/model 与凭据；配置根 ~/.dsh；向导提供引导与配置目录入口。'
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    installable: false,
    authModes: ['apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    configSubdir: '',
    apiFields: [{ field: 'apiKey', label: 'Z_AI_API_KEY', required: true, secret: true }],
    presets: [],
    note: '经社区桥 glm-acp-agent 接入，需 Z_AI_API_KEY（写入 Umi 托管环境变量，重启网关后生效），不复用智谱 ZCode 登录。'
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    installable: false,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    loginCommand: 'gemini',
    configSubdir: '.gemini',
    apiFields: [{ field: 'apiKey', label: 'GEMINI_API_KEY', required: true, secret: true }],
    presets: [],
    note: '可用 Google 账号 OAuth，或配置 Gemini API Key（写入 Umi 托管环境变量，重启网关后生效）；未安装时按官方 npm 包安装。'
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    installable: false,
    authModes: ['login'],
    supportsStructuredSave: false,
    loginCommand: 'opencode auth login',
    configSubdir: '.config/opencode',
    apiFields: [],
    presets: [],
    note: '模型与密钥由 OpenCode 自身 auth/config 管理；请用登录引导或打开配置目录手动配置。'
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    installable: false,
    authModes: ['login', 'apiKey'],
    supportsStructuredSave: true,
    supportsClearSaved: true,
    loginCommand: 'qwen',
    configSubdir: '.qwen',
    apiFields: [{ field: 'apiKey', label: 'DASHSCOPE_API_KEY', required: true, secret: true }],
    presets: [],
    note: '可用 Qwen 账号登录，或配置 DashScope API Key（写入 Umi 托管环境变量，重启网关后生效）。'
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    installable: false,
    authModes: ['login'],
    supportsStructuredSave: false,
    loginCommand: 'iflow',
    apiFields: [],
    presets: [],
    note: '按 iFlow 官方指引完成登录。'
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    installable: false,
    authModes: ['login'],
    supportsStructuredSave: false,
    loginCommand: 'copilot',
    configSubdir: '.copilot',
    apiFields: [],
    presets: [],
    note: '使用 GitHub 账号授权，需要有效 Copilot 订阅。'
  }
]

const META_MAP = new Map(AGENT_CONNECT_META.map((item) => [item.id, item]))

export function getAgentConnectMeta(agentId: string): AgentConnectMeta | undefined {
  return META_MAP.get(agentId)
}

/**
 * 向导初始步骤：未安装先安装；其余情况统一进认证选择。
 * 即使已 ready 也不能锁死 done——入口按钮语义是「重新配置 / 登录」，用户需要能切换认证方式。
 */
export function initialWizardStep(input: {
  detected: boolean
  ready: boolean
  hasHarness: boolean
}): WizardStep {
  if (!input.detected) return 'install'
  return 'choose'
}

/** 校验 API Key 表单：必填字段非空；Token/APIKey 至少一个的特殊规则由 required 已覆盖大部分 */
export function validateApiForm(
  meta: AgentConnectMeta,
  values: Record<string, string>
): { ok: boolean; missing: string[] } {
  const missing: string[] = []
  for (const field of meta.apiFields) {
    if (!field.required) continue
    const value = values[field.field]
    if (typeof value !== 'string' || !value.trim()) missing.push(field.label)
  }
  // Claude 允许 Token 与 API Key 都选填但至少填一个
  if (meta.id === 'claude') {
    const token = (values.token ?? '').trim()
    const apiKey = (values.apiKey ?? '').trim()
    if (!token && !apiKey) missing.push('ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY（至少一项）')
  }
  if (meta.id === 'codex') {
    const apiKey = (values.apiKey ?? '').trim()
    const envKey = (values.envKey ?? '').trim()
    if (!apiKey && !envKey) missing.push('密钥值（experimental_bearer_token）或密钥环境变量名（env_key）（至少一项）')
  }
  return { ok: missing.length === 0, missing }
}

/** 从 ACP 总状态里找某个 agent 的 harness 就绪态（找不到返回 undefined） */
export function findAgentHarness(
  status: AcpStatusView | null,
  agentId: string
): { detected: boolean; ready: boolean; hasHarness: boolean; initialized: boolean; error: string } {
  const agent = status?.agents.find((item) => item.id === agentId)
  if (!agent) return { detected: false, ready: false, hasHarness: false, initialized: false, error: '' }
  return {
    detected: Boolean(agent.detected),
    ready: Boolean(agent.harness?.ready),
    hasHarness: Boolean(agent.harness),
    initialized: Boolean(agent.harness?.initialized),
    error: typeof agent.harness?.error === 'string' ? agent.harness.error : ''
  }
}

/** 轮询间隔与最大次数集中常量，便于验收与调整 */
export const LOGIN_POLL_INTERVAL_MS = 2000
export const LOGIN_POLL_MAX_TICKS = 150 // 约 5 分钟

export function nextPollTick(tick: number): number {
  return tick + 1
}

export function isPollExhausted(tick: number): boolean {
  return tick >= LOGIN_POLL_MAX_TICKS
}
