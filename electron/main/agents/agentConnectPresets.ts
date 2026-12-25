// electron/main/agents/agentConnectPresets.ts —— Agent 接入向导的静态真源
//
// 为什么单独：登录命令、配置目录、第三方端点表单都必须是内置白名单，渲染端只能传 agentId
// 与字段值，绝不能把任意 shell 命令或任意路径带进主进程（否则向导会变成一个通用命令执行口）。
// 本模块只放「是什么」的纯数据与纯查询，不碰 Electron / 文件系统，方便零依赖验收直接打包。

/** 向导支持的全部 Agent id（与 acp.ts 的 ACP_EXTERNAL_AGENTS + harness.ts 注册表对齐） */
export type AgentConnectId =
  | 'dsh'
  | 'kimi'
  | 'zhipu'
  | 'claude'
  | 'codex'
  | 'qoder'
  | 'trae'
  | 'cline'
  | 'codebuddy'
  | 'workbuddy-desktop'
  | 'gemini'
  | 'opencode'
  | 'qwen'
  | 'iflow'
  | 'copilot'

/** 认证方式：官方账号 OAuth/交互登录，或 API Key / 第三方兼容端点 */
export type AgentAuthMethod = 'login' | 'apiKey'

/** 配置文件形态，决定主进程用哪个写入器 */
export type AgentConfigKind =
  | 'claude-settings-json'
  | 'codex-config-toml'
  | 'kimi-config-toml'
  | 'managed-env'
  | 'interactive-only'

/** 登录步骤的启动描述（命令来自白名单，参数固定，不接受前端拼接） */
export interface AgentLoginSpec {
  /** 可执行命令（PATH 查找），如 kimi */
  command: string
  /** 固定参数 */
  args: string[]
  /** 登录入口形态：普通外部终端命令 / WorkBuddy 私有 CLI 的 ACP 登录 */
  mode?: 'terminal' | 'workbuddy-acp'
  /** 登录是否在 TUI 内还要再输入斜杠命令（如 traecli 后 /login），仅用于文案提示 */
  followUpHint?: string
  /** 该命令是否通常会自动打开浏览器做 OAuth 授权 */
  opensBrowser: boolean
  /** Windows 下该 CLI 额外需要补进 PATH 的相对用户目录（如 .kimi-code/bin） */
  extraUserPathDirs?: string[]
  /** 登录命令所在的配置根目录（相对用户主目录），用于「打开配置目录」 */
  configSubdir?: string
}

/** 第三方表单字段声明：前端按此渲染，主进程按 field 做白名单校验 */
export interface AgentApiField {
  /** 字段键，写入器按它落位 */
  field: 'baseUrl' | 'apiKey' | 'token' | 'model' | 'providerId' | 'envKey' | 'wireApi' | 'providerType'
  /** managed-env 形态下实际注入的环境变量名 */
  envName?: string
  label: string
  placeholder?: string
  required: boolean
  /** 密钥类字段：不明文回显、不写日志 */
  secret?: boolean
}

/** 第三方服务商预设（只含非密钥默认值，密钥永远由用户输入） */
export interface AgentProviderPreset {
  id: string
  label: string
  baseUrl?: string
  model?: string
  wireApi?: string
  /** Kimi 等按 provider.type 选协议的 Agent 预填协议类型 */
  providerType?: string
  /** 认证头风格，仅作文案/写入参考 */
  authStyle?: 'bearer' | 'x-api-key' | 'anthropic'
}

export interface AgentConnectPreset {
  id: AgentConnectId
  label: string
  /** 未安装时的一键安装能力（与 acp.ts installable 对齐，安装本身仍走既有 acp:install） */
  installable: boolean
  authMethods: AgentAuthMethod[]
  configKind: AgentConfigKind
  login?: AgentLoginSpec
  /** apiKey 方式下的表单字段（顺序即展示顺序） */
  apiFields?: AgentApiField[]
  providerPresets?: AgentProviderPreset[]
  /** 配置目录相对主目录（打开目录 / 定位文件用） */
  configSubdir?: string
  /** 面向普通用户的一句话说明（明确不能从桌面客户端移植） */
  note: string
}

const CUSTOM_ANTHROPIC_PRESET: AgentProviderPreset = {
  id: 'custom-anthropic',
  label: '自定义 Anthropic 兼容端点',
  baseUrl: 'https://your-anthropic-compatible-endpoint',
  authStyle: 'anthropic'
}

const ARK_ANTHROPIC_PRESET: AgentProviderPreset = {
  id: 'ark-coding-plan',
  label: '火山方舟 Ark Coding Plan（Anthropic 兼容）',
  baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
  model: 'ark-code-latest',
  authStyle: 'bearer'
}

export const AGENT_CONNECT_PRESETS: AgentConnectPreset[] = [
  {
    id: 'kimi',
    label: 'Kimi Code',
    installable: true,
    authMethods: ['login', 'apiKey'],
    configKind: 'kimi-config-toml',
    configSubdir: '.kimi-code',
    login: {
      command: 'kimi',
      args: ['login'],
      opensBrowser: true,
      extraUserPathDirs: ['.kimi-code/bin'],
      configSubdir: '.kimi-code'
    },
    apiFields: [
      { field: 'providerId', label: 'Provider 名称', placeholder: '如 custom', required: true },
      { field: 'providerType', label: '接口协议类型', placeholder: 'anthropic / openai / openai_responses', required: true },
      { field: 'baseUrl', label: 'Base URL', placeholder: 'https://...', required: true },
      { field: 'apiKey', label: 'API Key', required: true, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '服务商提供的模型名', required: true }
    ],
    providerPresets: [
      { id: 'kimi-official', label: 'Kimi 官方', baseUrl: 'https://api.moonshot.cn/anthropic', providerType: 'anthropic', authStyle: 'bearer' },
      { ...CUSTOM_ANTHROPIC_PRESET, providerType: 'anthropic' }
    ],
    note: '使用 Kimi Code CLI，不读取 Kimi 桌面版登录态；桌面版登录后仍需运行一次 kimi login。'
  },
  {
    id: 'claude',
    label: 'Claude Code',
    installable: false,
    authMethods: ['login', 'apiKey'],
    configKind: 'claude-settings-json',
    configSubdir: '.claude',
    login: {
      command: 'claude',
      args: [],
      followUpHint: '进入 Claude Code 后输入 /login 完成授权',
      opensBrowser: true,
      configSubdir: '.claude'
    },
    apiFields: [
      { field: 'baseUrl', label: 'Base URL（Anthropic 兼容）', placeholder: 'https://...', required: true },
      { field: 'token', label: 'ANTHROPIC_AUTH_TOKEN', required: false, secret: true },
      { field: 'apiKey', label: 'ANTHROPIC_API_KEY（与 Token 二选一）', required: false, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '如 ark-code-latest', required: true }
    ],
    providerPresets: [ARK_ANTHROPIC_PRESET, CUSTOM_ANTHROPIC_PRESET],
    note: 'Claude Code 可直接复用 ~/.claude/settings.json 里的第三方模型配置，无需官方账号登录。'
  },
  {
    id: 'codex',
    label: 'Codex',
    installable: false,
    authMethods: ['login', 'apiKey'],
    configKind: 'codex-config-toml',
    configSubdir: '.codex',
    login: {
      command: 'codex',
      args: ['login'],
      opensBrowser: true,
      configSubdir: '.codex'
    },
    apiFields: [
      { field: 'providerId', label: 'Provider 名称', placeholder: '如 ark', required: true },
      { field: 'baseUrl', label: 'Base URL', placeholder: 'https://...', required: true },
      { field: 'apiKey', label: '密钥值（写入 config.toml 的 experimental_bearer_token，写前自动备份）', required: false, secret: true },
      { field: 'model', label: '模型 ID', placeholder: '如 gpt-5', required: true },
      { field: 'envKey', label: '密钥环境变量名（与密钥值二选一）', placeholder: '如 ARK_API_KEY', required: false },
      { field: 'wireApi', label: '协议类型（responses / chat）', placeholder: 'responses', required: false }
    ],
    providerPresets: [
      {
        id: 'ark-codex',
        label: '火山方舟 Ark Coding Plan（Codex）',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'ark-code-latest',
        wireApi: 'responses',
        authStyle: 'bearer'
      }
    ],
    note: 'Umi 读取 ~/.codex/config.toml 并生成隔离运行配置；密钥值以 experimental_bearer_token 明文写入源 config.toml（写前备份），或只写密钥环境变量名交给系统环境，不写进 Umi 隔离配置。'
  },
  {
    id: 'qoder',
    label: 'Qoder 国内版',
    installable: true,
    authMethods: ['login', 'apiKey'],
    configKind: 'managed-env',
    configSubdir: '.qoder-cn',
    login: {
      command: 'qoderclicn',
      args: ['login'],
      opensBrowser: true,
      extraUserPathDirs: ['.qoder-cn/bin'],
      configSubdir: '.qoder-cn'
    },
    apiFields: [
      {
        field: 'token',
        envName: 'QODERCN_PERSONAL_ACCESS_TOKEN',
        label: 'QODERCN_PERSONAL_ACCESS_TOKEN',
        required: true,
        secret: true
      }
    ],
    providerPresets: [],
    note: '国内版固定使用 ~/.qoder-cn，与国际版 ~/.qoder 凭据互不通用；保存的 PAT 写入 Umi 托管环境变量（QODERCN_PERSONAL_ACCESS_TOKEN），重启网关后生效；模型由 Qoder 自身 settings.json 管理；不读取 Qoder IDE 登录态。'
  },
  {
    id: 'trae',
    label: 'TRAE CLI 国内版',
    installable: true,
    authMethods: ['login', 'apiKey'],
    configKind: 'managed-env',
    configSubdir: '.trae',
    login: {
      command: 'traecli',
      args: [],
      followUpHint: '进入 TUI 后输入 /login 完成登录；可用 traecli login status 复查',
      opensBrowser: true,
      extraUserPathDirs: ['.trae/cli/bin'],
      configSubdir: '.trae'
    },
    apiFields: [
      {
        field: 'token',
        envName: 'TRAECLI_PERSONAL_ACCESS_TOKEN',
        label: 'TRAECLI_PERSONAL_ACCESS_TOKEN',
        required: true,
        secret: true
      }
    ],
    providerPresets: [],
    note: '需个人 Lite/Pro/Pro+/Ultra 订阅或企业版资格；不读取 TRAE IDE / 桌面版登录态。'
  },
  {
    id: 'cline',
    label: 'Cline',
    installable: true,
    authMethods: ['login'],
    configKind: 'interactive-only',
    configSubdir: '.cline',
    login: {
      command: 'cline',
      args: ['auth'],
      followUpHint: '在终端按 Cline 指引选择 provider 并填写密钥',
      opensBrowser: false,
      configSubdir: '.cline'
    },
    apiFields: [],
    providerPresets: [],
    note: '模型/provider 与密钥由 cline auth 写入 ~/.cline；Umi 不直接改写其版本相关的 providers.json。'
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    installable: true,
    authMethods: ['login', 'apiKey'],
    configKind: 'managed-env',
    configSubdir: '.codebuddy',
    login: {
      command: 'codebuddy',
      args: [],
      followUpHint: '首次启动后在登录界面选择中国站 / 国际站 / 企业域',
      opensBrowser: true,
      extraUserPathDirs: ['.codebuddy/bin'],
      configSubdir: '.codebuddy'
    },
    apiFields: [
      {
        field: 'token',
        envName: 'CODEBUDDY_AUTH_TOKEN',
        label: 'CODEBUDDY_AUTH_TOKEN',
        required: true,
        secret: true
      }
    ],
    providerPresets: [],
    note: '使用官方独立 CodeBuddy Code，不使用 WorkBuddy 桌面内置精简 CLI，也不桥接 WorkBuddy 登录；保存的 Bearer Token 写入 Umi 托管环境变量（CODEBUDDY_AUTH_TOKEN），重启网关后生效。'
  },
  {
    id: 'workbuddy-desktop',
    label: 'WorkBuddy',
    installable: false,
    authMethods: ['login'],
    configKind: 'interactive-only',
    configSubdir: '.codebuddy',
    login: {
      command: 'WorkBuddy 私有 CLI',
      args: ['--acp', 'authenticate'],
      mode: 'workbuddy-acp',
      followUpHint: '将打开浏览器完成 WorkBuddy 账号授权（微信/企业域等以登录页为准）；完成后回到 Umi 点击「我已完成，重新检测」',
      opensBrowser: true,
      configSubdir: '.codebuddy'
    },
    note: '需先安装 WorkBuddy 桌面版 5.x；Umi 用 WorkBuddy 私有 CLI 登录 WorkBuddy 自己的账号（凭据文件 workbuddy-desktop.info，与官方 CodeBuddy 登录隔离），不会同步桌面版加密登录态；私有 CLI 配置根与 CodeBuddy 同为 ~/.codebuddy；若 ~/.codebuddy/settings.json 配了 env.CODEBUDDY_AUTH_TOKEN / env.CODEBUDDY_API_KEY（CodeBuddy 凭据），WorkBuddy 会拒绝运行并提示移除。'
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    installable: false,
    authMethods: ['login'],
    configKind: 'interactive-only',
    configSubdir: '.dsh',
    login: {
      command: 'dsh',
      args: [],
      followUpHint: '在 DSH 内完成 profile、模型与鉴权配置',
      opensBrowser: false
    },
    apiFields: [],
    providerPresets: [],
    note: 'DSH 使用自身 acp profile 的 provider/model 与凭据；配置根 ~/.dsh；向导提供引导与配置目录入口。'
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    installable: false,
    authMethods: ['apiKey'],
    configKind: 'managed-env',
    apiFields: [
      {
        field: 'apiKey',
        envName: 'Z_AI_API_KEY',
        label: 'Z_AI_API_KEY',
        required: true,
        secret: true
      }
    ],
    providerPresets: [],
    note: '经社区桥 glm-acp-agent 接入，需 Z_AI_API_KEY（写入 Umi 托管环境变量，重启网关后生效），不复用智谱 ZCode 登录。'
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    installable: false,
    authMethods: ['login', 'apiKey'],
    configKind: 'managed-env',
    configSubdir: '.gemini',
    login: { command: 'gemini', args: [], opensBrowser: true, configSubdir: '.gemini' },
    apiFields: [
      {
        field: 'apiKey',
        envName: 'GEMINI_API_KEY',
        label: 'GEMINI_API_KEY',
        required: true,
        secret: true
      }
    ],
    note: '可用 Google 账号 OAuth，或配置 Gemini API Key（写入 Umi 托管环境变量，重启网关后生效）；未安装时按官方 npm 包安装。'
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    installable: false,
    authMethods: ['login'],
    configKind: 'interactive-only',
    configSubdir: '.config/opencode',
    login: { command: 'opencode', args: ['auth', 'login'], opensBrowser: true, configSubdir: '.config/opencode' },
    note: '模型与密钥由 OpenCode 自身 auth/config 管理；请用登录引导或打开配置目录手动配置。'
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    installable: false,
    authMethods: ['login', 'apiKey'],
    configKind: 'managed-env',
    configSubdir: '.qwen',
    login: { command: 'qwen', args: [], opensBrowser: true, configSubdir: '.qwen' },
    apiFields: [
      {
        field: 'apiKey',
        envName: 'DASHSCOPE_API_KEY',
        label: 'DASHSCOPE_API_KEY',
        required: true,
        secret: true
      }
    ],
    note: '可用 Qwen 账号登录，或配置 DashScope API Key（写入 Umi 托管环境变量，重启网关后生效）。'
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    installable: false,
    authMethods: ['login'],
    configKind: 'interactive-only',
    login: { command: 'iflow', args: [], opensBrowser: true },
    note: '按 iFlow 官方指引完成登录。'
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    installable: false,
    authMethods: ['login'],
    configKind: 'interactive-only',
    configSubdir: '.copilot',
    login: { command: 'copilot', args: [], followUpHint: '按提示运行 /login 或设备码授权', opensBrowser: true, configSubdir: '.copilot' },
    note: '使用 GitHub 账号授权，需要有效的 Copilot 订阅。'
  }
]

const PRESET_MAP = new Map<string, AgentConnectPreset>(AGENT_CONNECT_PRESETS.map((item) => [item.id, item]))

/** 按 id 取预设；未知 id 返回 undefined（调用方据此抛 VALIDATION_ERROR） */
export function getAgentConnectPreset(agentId: string): AgentConnectPreset | undefined {
  return PRESET_MAP.get(agentId)
}

/** 只返回安全的登录白名单；未知 agent 或该 agent 不支持登录时返回 null */
export function resolveLoginSpec(agentId: string): AgentLoginSpec | null {
  return PRESET_MAP.get(agentId)?.login ?? null
}

/** 校验前端提交的字段名是否在该 agent 的白名单内，返回过滤后的安全键值（不做语义校验） */
export function filterAllowedApiFields(
  preset: AgentConnectPreset,
  values: Record<string, unknown>
): Record<string, string> {
  const allowed = new Set((preset.apiFields ?? []).map((field) => field.field))
  const out: Record<string, string> = {}
  for (const field of allowed) {
    const value = values[field]
    if (typeof value === 'string') out[field] = value
  }
  return out
}
