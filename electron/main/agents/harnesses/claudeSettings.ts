// electron/main/agents/harnesses/claudeSettings.ts —— 用户 Claude settings.json 纯读取摘要
//
// 为什么单独：用户已拍板 Claude 完全走该电脑自己 settings.json 里的模型与配置（如 Ark Coding Plan），
// Umi 绝不写死模型名/provider/base_url，也不把密钥读出来放进返回值或文件。这里只提取非密钥字段与布尔标志。

export interface ClaudeSettingsSummary {
  exists: boolean
  parseError?: string
  /** 生效模型：settings.env.ANTHROPIC_MODEL 优先，其次顶层 model（Claude Code 原生优先级） */
  model?: string
  baseUrl?: string
  baseUrlHost?: string
  hasTokenInSettings: boolean
  hasApiKeyInSettings: boolean
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function parseClaudeSettings(text: string | null): ClaudeSettingsSummary {
  if (text === null || text === undefined) {
    return { exists: false, hasTokenInSettings: false, hasApiKeyInSettings: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { exists: true, parseError: 'settings.json 不是合法 JSON', hasTokenInSettings: false, hasApiKeyInSettings: false }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, parseError: 'settings.json 顶层不是对象', hasTokenInSettings: false, hasApiKeyInSettings: false }
  }
  const rec = parsed as Record<string, unknown>
  const envRec = rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)
    ? (rec.env as Record<string, unknown>)
    : {}
  const envModel = nonEmptyString(envRec.ANTHROPIC_MODEL)
  const topModel = nonEmptyString(rec.model)
  const baseUrl = nonEmptyString(envRec.ANTHROPIC_BASE_URL)
  let baseUrlHost: string | undefined
  if (baseUrl) {
    try {
      baseUrlHost = new URL(baseUrl).host || undefined
    } catch {
      baseUrlHost = undefined
    }
  }
  return {
    exists: true,
    ...(envModel || topModel ? { model: envModel || topModel } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(baseUrlHost ? { baseUrlHost } : {}),
    hasTokenInSettings: Boolean(nonEmptyString(envRec.ANTHROPIC_AUTH_TOKEN)),
    hasApiKeyInSettings: Boolean(nonEmptyString(envRec.ANTHROPIC_API_KEY))
  }
}

export function describeClaudeAuth(input: {
  tokenPresent: boolean
  apiKeyPresent: boolean
  oauthCredentialsPresent: boolean
}): {
  authState: 'ready' | 'missing' | 'unknown'
  authDetail: string
  apiKeyConfigured: boolean
  accountLoggedIn: boolean
} {
  const apiKeyConfigured = input.tokenPresent || input.apiKeyPresent
  if (input.tokenPresent) {
    return {
      authState: 'ready',
      authDetail: '已配置 ANTHROPIC_AUTH_TOKEN（来自用户 settings.json / 环境）',
      apiKeyConfigured,
      accountLoggedIn: input.oauthCredentialsPresent
    }
  }
  if (input.apiKeyPresent) {
    return {
      authState: 'ready',
      authDetail: '已配置 ANTHROPIC_API_KEY（来自用户 settings.json / 环境）',
      apiKeyConfigured,
      accountLoggedIn: input.oauthCredentialsPresent
    }
  }
  if (input.oauthCredentialsPresent) {
    return {
      authState: 'unknown',
      authDetail: '检测到 Claude 本地登录凭据（未真跑模型前不代表可用）',
      apiKeyConfigured: false,
      accountLoggedIn: true
    }
  }
  return {
    authState: 'missing',
    authDetail: '未检测到 ANTHROPIC token / API Key 或 Claude 登录凭据',
    apiKeyConfigured: false,
    accountLoggedIn: false
  }
}
