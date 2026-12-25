// electron/main/agents/harnesses/kimi.ts —— Kimi Code CLI ACP harness（KIMI_CODE_HOME + kimi acp）
//
// 目标二进制：Kimi Code CLI 2.x。配置/凭据在 ~/.kimi-code（KIMI_CODE_HOME 可覆盖）；旧 kimi-cli 的
// ~/.kimi（KIMI_SHARE_DIR）在 2.x 只作为迁移来源，不作为 active config 读取。网关 HOME 被隔离后
// 由 openClawPaths 钉住真实目录，避免运行时与宿主 harness 各看一份配置。模型/provider 与密钥只读用户自己的 config.toml，不写死；
// 权限模式只接受 manual（Always Ask），检测到 auto/yolo 直接 fail-closed，避免绕过 Umi 审批弹窗。

import { join } from 'node:path'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import {
  createExternalCliHarnessAdapter,
  hashFingerprintValue,
  parseJsonObject,
  resolveUserConfigPath,
  type ExternalCliContext,
  type ExternalCliProfile
} from './externalCliHarness'
import { collectSecretStrings } from './secretScan'

const KIMI_ARGS = ['acp']
const KIMI_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'
const ENV_SECRET_KEY_PATTERN = /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|credential)/i

interface KimiModelConfig {
  provider?: string
  model?: string
  baseUrl?: string
  protocol?: string
  apiKey?: string
  oauthKey?: string
  oauthStorage?: string
  oauthHost?: string
}

interface KimiProviderConfig {
  type?: string
  baseUrl?: string
  apiKey?: string
  apiKeyEnv?: string
  oauthKey?: string
  oauthStorage?: string
  oauthHost?: string
  registry?: string
  env: Record<string, string>
}

interface KimiRegistryConfig {
  apiKey?: string
  apiKeyEnv?: string
}

export interface KimiConfigSummary {
  defaultModel?: string
  defaultPermissionMode?: string
  models: Record<string, KimiModelConfig>
  providers: Record<string, KimiProviderConfig>
  registries: Record<string, KimiRegistryConfig>
  /** 出现但未能解析成单行字符串的顶层键（用于 fail-closed，不静默当成未配置） */
  parseIssues: string[]
  /** 只进内存脱敏集合的密钥原值，绝不落盘/返回 */
  secrets: string[]
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quote = null
    } else if (quote === "'") {
      if (ch === "'") quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function bracketDepthDelta(text: string): number {
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '[' || ch === '{') depth += 1
    else if (ch === ']' || ch === '}') depth -= 1
  }
  return depth
}

function findUnquotedEquals(text: string): number {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quote = null
    } else if (quote === "'") {
      if (ch === "'") quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '=') {
      return i
    }
  }
  return -1
}

function unquoteKey(part: string): string {
  const value = part.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      return typeof parsed === 'string' ? parsed : value.slice(1, -1)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1)
  }
  return value
}

function splitTomlKeyPath(inner: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[i + 1]
        i += 1
      } else if (ch === '"') {
        quote = null
      }
    } else if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === '.') {
      if (current.trim()) parts.push(unquoteKey(current))
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(unquoteKey(current))
  return parts
}

function parseTomlStringValue(raw: string): string | undefined {
  const text = raw.trim()
  if (text.length < 2) return undefined
  if (text.startsWith('"""') || text.startsWith("'''")) {
    const delimiter = text.startsWith('"""') ? '"""' : "'''"
    const end = text.indexOf(delimiter, 3)
    if (end < 0) return undefined
    return text.slice(3, end)
  }
  if (text.startsWith('"')) {
    let escaped = false
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i]
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        try {
          const parsed: unknown = JSON.parse(text.slice(0, i + 1))
          return typeof parsed === 'string' ? parsed : undefined
        } catch {
          return undefined
        }
      }
    }
    return undefined
  }
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1)
    return end < 0 ? undefined : text.slice(1, end)
  }
  return undefined
}

function parseInlineTableStrings(raw: string): Record<string, string> {
  const text = raw.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return {}
  const inner = text.slice(1, -1)
  const parts: string[] = []
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  let current = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === '"') {
      current += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  const out: Record<string, string> = {}
  for (const part of parts) {
    const eq = findUnquotedEquals(part)
    if (eq < 0) continue
    const key = unquoteKey(part.slice(0, eq))
    const value = parseTomlStringValue(part.slice(eq + 1))
    if (!key || value === undefined) continue
    out[key] = value
  }
  return out
}

function pushSecret(out: string[], value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed.length >= 4 && !out.includes(trimmed)) out.push(trimmed)
}

/** 保守解析 Kimi Code config.toml 中本 harness 需要的模型/认证/权限字段（不追求完整 TOML 实现） */
export function parseKimiConfig(text: string | null): KimiConfigSummary {
  const out: KimiConfigSummary = {
    models: {},
    providers: {},
    registries: {},
    parseIssues: [],
    secrets: []
  }
  if (!text) return out
  let currentPath: string[] = []
  let skipDepth = 0
  let skipMultiline: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    if (skipMultiline) {
      if (rawLine.includes(skipMultiline)) skipMultiline = null
      continue
    }
    if (skipDepth > 0) {
      skipDepth += bracketDepthDelta(stripTomlComment(rawLine))
      if (skipDepth < 0) skipDepth = 0
      continue
    }
    const clean = stripTomlComment(rawLine).trim()
    if (!clean) continue
    if (clean.startsWith('[')) {
      const isArrayTable = clean.startsWith('[[')
      const leftTrim = isArrayTable ? 2 : 1
      const rightTrim = isArrayTable ? 2 : 1
      if (clean.length > leftTrim + rightTrim && clean.endsWith(']')) {
        currentPath = splitTomlKeyPath(clean.slice(leftTrim, clean.length - rightTrim))
      }
      continue
    }
    const eq = findUnquotedEquals(clean)
    if (eq < 0) continue
    const key = unquoteKey(clean.slice(0, eq))
    const valueRaw = clean.slice(eq + 1).trim()
    if (!key || !valueRaw) continue
    if (valueRaw.startsWith('"""') || valueRaw.startsWith("'''")) {
      const delimiter = valueRaw.startsWith('"""') ? '"""' : "'''"
      if (!valueRaw.slice(3).includes(delimiter)) {
        if (
          currentPath.length === 0 &&
          (key === 'default_model' || key === 'default_permission_mode')
        ) {
          out.parseIssues.push(`${key} 不是单行字符串`)
        }
        skipMultiline = delimiter
        continue
      }
    }
    const depthDelta = bracketDepthDelta(valueRaw)
    if (depthDelta > 0) {
      skipDepth = depthDelta
      continue
    }
    const value = parseTomlStringValue(valueRaw)
    if (currentPath.length === 0) {
      if (key === 'default_model' || key === 'default_permission_mode') {
        if (value === undefined) {
          out.parseIssues.push(`${key} 不是单行字符串`)
        } else if (key === 'default_model') {
          out.defaultModel = value
        } else {
          out.defaultPermissionMode = value
        }
      }
      continue
    }
    if (currentPath[0] === 'models' && currentPath.length >= 2) {
      const alias = currentPath[1]
      if (!alias) continue
      const model = (out.models[alias] ??= {})
      if (currentPath.length === 2) {
        if (key === 'provider' && value !== undefined) model.provider = value
        else if (key === 'model' && value !== undefined) model.model = value
        else if (key === 'base_url' && value !== undefined) model.baseUrl = value
        else if (key === 'protocol' && value !== undefined) model.protocol = value
        else if (key === 'api_key') {
          if (value !== undefined && value.trim()) {
            model.apiKey = value
            pushSecret(out.secrets, value)
          }
        } else if (key === 'oauth') {
          const inline = parseInlineTableStrings(valueRaw)
          if (inline.key) model.oauthKey = inline.key
          if (inline.storage) model.oauthStorage = inline.storage
          if (inline.oauth_host) model.oauthHost = inline.oauth_host
          if (inline.oauthHost) model.oauthHost = inline.oauthHost
        }
      } else if (currentPath.length === 3 && currentPath[2] === 'oauth') {
        if (key === 'key' && value !== undefined) model.oauthKey = value
        else if (key === 'storage' && value !== undefined) model.oauthStorage = value
        else if ((key === 'oauth_host' || key === 'oauthHost') && value !== undefined) {
          model.oauthHost = value
        }
      }
      continue
    }
    if (currentPath[0] === 'providers' && currentPath.length >= 2) {
      const providerName = currentPath[1]
      if (!providerName) continue
      const provider = (out.providers[providerName] ??= { env: {} })
      if (currentPath.length === 2) {
        if (key === 'type' && value !== undefined) provider.type = value
        else if (key === 'base_url' && value !== undefined) provider.baseUrl = value
        else if (key === 'api_key') {
          if (value !== undefined && value.trim()) {
            provider.apiKey = value
            pushSecret(out.secrets, value)
          }
        } else if (key === 'api_key_env' && value !== undefined) provider.apiKeyEnv = value
        else if (key === 'registry' && value !== undefined) provider.registry = value
        else if (key === 'oauth') {
          const inline = parseInlineTableStrings(valueRaw)
          if (inline.key) provider.oauthKey = inline.key
          if (inline.storage) provider.oauthStorage = inline.storage
          if (inline.oauth_host) provider.oauthHost = inline.oauth_host
          if (inline.oauthHost) provider.oauthHost = inline.oauthHost
        } else if (key === 'env') {
          const inline = parseInlineTableStrings(valueRaw)
          for (const [envKey, envValue] of Object.entries(inline)) {
            if (!envValue.trim()) continue
            provider.env[envKey] = envValue
            if (ENV_SECRET_KEY_PATTERN.test(envKey)) pushSecret(out.secrets, envValue)
          }
        }
        continue
      }
      if (currentPath.length === 3 && currentPath[2] === 'env') {
        if (value !== undefined && value.trim()) {
          provider.env[key] = value
          if (ENV_SECRET_KEY_PATTERN.test(key)) pushSecret(out.secrets, value)
        }
        continue
      }
      if (currentPath.length === 3 && currentPath[2] === 'oauth') {
        if (key === 'key' && value !== undefined) provider.oauthKey = value
        else if (key === 'storage' && value !== undefined) provider.oauthStorage = value
        else if ((key === 'oauth_host' || key === 'oauthHost') && value !== undefined) {
          provider.oauthHost = value
        }
        continue
      }
      continue
    }
    if (currentPath[0] === 'provider_registries' && currentPath.length === 2) {
      const registryId = currentPath[1]
      if (!registryId) continue
      const registry = (out.registries[registryId] ??= {})
      if (key === 'api_key') {
        if (value !== undefined && value.trim()) {
          registry.apiKey = value
          pushSecret(out.secrets, value)
        }
      } else if (key === 'api_key_env' && value !== undefined) {
        registry.apiKeyEnv = value
      }
    }
  }
  if (skipDepth > 0) out.parseIssues.push('TOML 数组/内联表未闭合')
  if (skipMultiline) out.parseIssues.push('TOML 多行字符串未闭合')
  return out
}

interface KimiCredentialFileState {
  found: boolean
  secrets: string[]
  hasToken: boolean
}

function resolveOAuthStorageName(key: string | undefined): string {
  const normalized = (key ?? '').trim()
  if (!normalized || normalized === 'kimi-code' || normalized === 'oauth/kimi-code') {
    return 'kimi-code'
  }
  const stripped = normalized.startsWith('oauth/') ? normalized.slice(6) : normalized
  return stripped || 'kimi-code'
}

function readCredentialFile(ctx: ExternalCliContext, file: string): KimiCredentialFileState {
  if (!ctx.fileExists(file)) return { found: false, secrets: [], hasToken: false }
  const parsed = parseJsonObject(ctx.readText(file))
  const accessToken = typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : ''
  const refreshToken = typeof parsed?.refresh_token === 'string' ? parsed.refresh_token.trim() : ''
  return {
    found: true,
    secrets: parsed ? collectSecretStrings(parsed) : [],
    hasToken: Boolean(accessToken || refreshToken)
  }
}

/**
 * 认证以 config 里声明的 oauth key 为准（oauth/kimi-code → credentials/kimi-code.json，
 * oauth/kimi-code-env-<hash> → credentials/kimi-code-env-<hash>.json）；默认文件只额外参与脱敏，
 * 不再在显式 scoped key 缺失时被误当成该 provider 的登录凭据。
 */
function readOAuthCredentialFiles(
  ctx: ExternalCliContext,
  home: string,
  oauthKey: string | undefined
): KimiCredentialFileState {
  if (!oauthKey) {
    // 没有 model/provider oauth 声明时，默认 kimi-code.json 不是该 provider 的认证来源；
    // 仍读取其内容只用于错误文本脱敏。
    const defaultState = readCredentialFile(ctx, join(home, 'credentials', 'kimi-code.json'))
    return { found: false, hasToken: false, secrets: defaultState.secrets }
  }
  const primaryName = resolveOAuthStorageName(oauthKey)
  const primary = readCredentialFile(ctx, join(home, 'credentials', `${primaryName}.json`))
  const secrets = [...primary.secrets]
  if (primaryName !== 'kimi-code') {
    const defaultState = readCredentialFile(ctx, join(home, 'credentials', 'kimi-code.json'))
    for (const secret of defaultState.secrets) {
      if (!secrets.includes(secret)) secrets.push(secret)
    }
  }
  return { found: primary.found, hasToken: primary.found && primary.hasToken, secrets }
}

function resolveKimiHome(ctx: ExternalCliContext): string {
  return resolveUserConfigPath(ctx.env('KIMI_CODE_HOME'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.kimi-code'
  })
}

// 与 Kimi Code 2.11 provider registry 一致：google-genai 先看 vertexEndpoint(VERTEXAI_API_KEY) 再看 geminiEndpoint(GOOGLE_API_KEY)；
// bedrock 用 AWS_BEARER_TOKEN_BEDROCK（无明文 token 时交给真实探针校验 AWS 凭据）。
const KIMI_ENDPOINT_API_KEY_ENVS: Record<string, string[]> = {
  kimi: ['KIMI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  openai_responses: ['OPENAI_API_KEY'],
  'google-genai': ['VERTEXAI_API_KEY', 'GOOGLE_API_KEY'],
  bedrock: ['AWS_BEARER_TOKEN_BEDROCK']
}

function endpointApiKey(
  type: string | undefined,
  env: Record<string, string>
): { key: string; value: string } | undefined {
  for (const key of KIMI_ENDPOINT_API_KEY_ENVS[String(type ?? '').trim().toLowerCase()] ?? []) {
    const value = (env[key] ?? '').trim()
    if (value) return { key, value }
  }
  return undefined
}

interface KimiOAuthRef {
  key?: string
  storage: 'file' | 'keyring'
  oauthHost?: string
}

function resolveOAuthRef(
  model: KimiModelConfig | undefined,
  provider: KimiProviderConfig | undefined
): KimiOAuthRef {
  if (model?.oauthKey) {
    return {
      key: model.oauthKey,
      storage: model.oauthStorage === 'keyring' ? 'keyring' : 'file',
      ...(model.oauthHost ? { oauthHost: model.oauthHost } : {})
    }
  }
  if (provider?.oauthKey) {
    return {
      key: provider.oauthKey,
      storage: provider.oauthStorage === 'keyring' ? 'keyring' : 'file',
      ...(provider.oauthHost ? { oauthHost: provider.oauthHost } : {})
    }
  }
  return { storage: 'file' }
}

function readProfile(ctx: ExternalCliContext): ExternalCliProfile {
  const kimiHome = resolveKimiHome(ctx)
  const configText = ctx.readText(join(kimiHome, 'config.toml'))
  const config = parseKimiConfig(configText)
  const modelAlias = config.defaultModel
  const modelConfig = modelAlias ? config.models[modelAlias] : undefined
  const providerName = modelConfig?.provider
  const providerConfig = providerName ? config.providers[providerName] : undefined
  const registryConfig =
    providerConfig?.registry !== undefined
      ? config.registries[providerConfig.registry]
      : undefined
  const legacyHome = resolveUserConfigPath(ctx.env('KIMI_SHARE_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.kimi'
  })
  const legacyPresent =
    ctx.fileExists(join(legacyHome, 'config.toml')) ||
    ctx.fileExists(join(legacyHome, 'credentials'))
  const oauthRef = resolveOAuthRef(modelConfig, providerConfig)
  const credentialState = readOAuthCredentialFiles(ctx, kimiHome, oauthRef.key)
  const providerType = (providerConfig?.type ?? modelConfig?.protocol ?? '').trim().toLowerCase()
  const endpointCredential = providerConfig
    ? endpointApiKey(providerType, providerConfig.env)
    : undefined

  let apiKey = ''
  let authSelected = false
  if (modelConfig?.apiKey) {
    apiKey = modelConfig.apiKey
    authSelected = true
  } else if (modelConfig?.oauthKey) {
    // model 级 oauth 优先于 provider 的任何 API Key（与 Kimi resolveModelAuthMaterial 一致）
    authSelected = true
  }
  if (!authSelected && providerConfig) {
    if (providerConfig.registry !== undefined) {
      if (registryConfig?.apiKey) {
        apiKey = registryConfig.apiKey
        authSelected = true
      } else if (registryConfig?.apiKeyEnv) {
        apiKey = ctx.env(registryConfig.apiKeyEnv)?.trim() ?? ''
        authSelected = true
      }
    } else if (providerConfig.apiKey) {
      apiKey = providerConfig.apiKey
      authSelected = true
    } else if (providerConfig.apiKeyEnv) {
      apiKey = ctx.env(providerConfig.apiKeyEnv)?.trim() ?? ''
      authSelected = true
    }
    if (!authSelected) {
      if (endpointCredential) {
        apiKey = endpointCredential.value
        authSelected = true
      } else if (providerConfig.oauthKey) {
        authSelected = true
      }
    }
  }

  const apiKeyConfigured = Boolean(apiKey)
  const usesKeyring = oauthRef.storage === 'keyring' && Boolean(oauthRef.key)
  const accountLoggedIn =
    !usesKeyring && credentialState.found && credentialState.hasToken
  const authOk = apiKeyConfigured || accountLoggedIn
  const providerNeedsProbeAuth = providerType === 'bedrock'

  let invalidReason: string | undefined
  if (configText === null || !configText.trim()) {
    invalidReason =
      `未找到 Kimi Code 配置（~/.kimi-code/config.toml）；请先在终端完成 Kimi Code CLI 初始化并运行 kimi login${legacyPresent ? '；检测到旧 kimi-cli 数据（~/.kimi），请运行 kimi migrate 迁移到 Kimi Code 2.x' : ''}`
  } else if (config.parseIssues.length > 0) {
    invalidReason = `Kimi Code 配置无法解析：${config.parseIssues.join('；')}`
  } else if (
    config.defaultPermissionMode !== undefined &&
    config.defaultPermissionMode !== 'manual'
  ) {
    invalidReason = `Kimi Code config.toml 的 default_permission_mode=${config.defaultPermissionMode} 会绕过 Umi 审批弹窗；Umi 只允许 manual（Always Ask）`
  } else if (!modelAlias) {
    invalidReason = 'Kimi Code config.toml 未配置 default_model；请先运行 kimi login 或完成模型配置'
  } else if (!modelConfig?.provider || !modelConfig.model) {
    invalidReason = `Kimi Code config.toml 的 models.${JSON.stringify(modelAlias)} 缺少 provider/model`
  } else if (!providerConfig) {
    invalidReason = `Kimi Code config.toml 的 default_model 引用了未定义的 provider：${providerName ?? '未配置'}`
  }

  let authDetail: string
  if (accountLoggedIn && apiKeyConfigured) {
    authDetail = '已检测到 Kimi Code 账号登录与 API Key'
  } else if (accountLoggedIn) {
    authDetail = '已检测到 Kimi Code 账号登录凭据'
  } else if (apiKeyConfigured) {
    authDetail = '已检测到 Kimi API Key'
  } else if (usesKeyring) {
    authDetail = 'Kimi OAuth 使用 keyring 存储；Umi 仅做文件快检，初始化时会真跑验证'
  } else if (providerNeedsProbeAuth) {
    authDetail = 'Kimi bedrock provider 依赖 AWS 凭据；Umi 仅做文件快检，初始化时会真跑验证'
  } else if (credentialState.found) {
    authDetail = 'Kimi Code 凭据文件存在但缺少有效 token；请重新运行 kimi login'
  } else {
    authDetail = '未检测到 Kimi Code 账号登录凭据或 API Key；请运行 kimi login 或在 config.toml 配置 provider api_key/api_key_env'
  }

  const secretLiterals: string[] = []
  for (const secret of [
    ...config.secrets,
    ...credentialState.secrets,
    ...(modelConfig?.apiKey ? [modelConfig.apiKey] : []),
    ...(providerConfig?.apiKeyEnv ? [ctx.env(providerConfig.apiKeyEnv) ?? ''] : []),
    ...(registryConfig?.apiKeyEnv ? [ctx.env(registryConfig.apiKeyEnv) ?? ''] : []),
    apiKey
  ]) {
    pushSecret(secretLiterals, secret)
  }

  const kimiEnvFingerprint = [
    ['KIMI_CODE_BASE_URL', ctx.env('KIMI_CODE_BASE_URL')],
    ['KIMI_CODE_OAUTH_HOST', ctx.env('KIMI_CODE_OAUTH_HOST')],
    ['KIMI_API_KEY', ctx.env('KIMI_API_KEY')],
    ['KIMI_BASE_URL', ctx.env('KIMI_BASE_URL')],
    ['AWS_REGION', ctx.env('AWS_REGION')],
    ['AWS_DEFAULT_REGION', ctx.env('AWS_DEFAULT_REGION')],
    ['AWS_PROFILE', ctx.env('AWS_PROFILE')],
    ['AWS_BEARER_TOKEN_BEDROCK', ctx.env('AWS_BEARER_TOKEN_BEDROCK')]
  ].map(([name, value]) => [name, hashFingerprintValue(value ?? '')])

  const fingerprintMaterial = JSON.stringify({
    kimiCodeHome: kimiHome,
    defaultModel: modelAlias ?? '',
    defaultPermissionMode: config.defaultPermissionMode ?? '',
    model: modelConfig?.model ?? '',
    modelBaseUrl: modelConfig?.baseUrl ?? '',
    modelProtocol: modelConfig?.protocol ?? '',
    provider: providerName ?? '',
    providerType,
    baseUrl: providerConfig?.baseUrl ?? '',
    registry: providerConfig?.registry ?? '',
    modelApiKey: hashFingerprintValue(modelConfig?.apiKey ?? ''),
    modelOauthKey: modelConfig?.oauthKey ?? '',
    modelOauthStorage: modelConfig?.oauthStorage ?? '',
    oauthKey: oauthRef.key ?? '',
    oauthStorage: oauthRef.storage,
    oauthHost: oauthRef.oauthHost ?? '',
    oauthCredential: accountLoggedIn,
    apiKey: hashFingerprintValue(apiKey),
    providerEnv: hashFingerprintValue(JSON.stringify(providerConfig?.env ?? {})),
    endpointEnvKey: endpointCredential?.key ?? '',
    endpointEnv: hashFingerprintValue(endpointCredential?.value ?? ''),
    registryApiKey: hashFingerprintValue(registryConfig?.apiKey ?? ''),
    registryApiKeyEnv: hashFingerprintValue(
      registryConfig?.apiKeyEnv ? (ctx.env(registryConfig.apiKeyEnv) ?? '') : ''
    ),
    env: kimiEnvFingerprint
  })

  const hints: string[] = []
  if (providerConfig) {
    hints.push('Kimi Code 的 default_permission_mode 缺省为 manual（Always Ask）；auto/yolo 会被拒绝')
    hints.push('用户 permission allow 规则/hooks 仍按 Kimi 原生规则生效')
  }

  return {
    profilePresent: configText !== null || credentialState.found,
    ...(modelConfig?.model ? { model: modelConfig.model } : {}),
    ...(providerName ? { provider: providerName } : {}),
    authState: authOk ? 'ready' : usesKeyring || providerNeedsProbeAuth ? 'unknown' : 'missing',
    authDetail,
    accountLoggedIn,
    apiKeyConfigured,
    valid: !invalidReason,
    ...(invalidReason ? { invalidReason } : {}),
    fingerprintMaterial,
    env: { KIMI_CODE_HOME: kimiHome },
    secretLiterals,
    hint: hints.join('；')
  }
}

export function createKimiAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'kimi',
      label: 'Kimi Code',
      templateVersion: 'v1',
      command: 'kimi',
      args: KIMI_ARGS,
      timeoutMs: KIMI_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint:
        '未检测到 kimi；请在上方一键安装官方 Kimi Code CLI（或运行官方 install.ps1/install.sh）并运行 kimi login',
      readProfile,
      successMessage: () =>
        'default_permission_mode 为缺省或 manual（Always Ask）；用户 permission allow 规则/hooks 仍按 Kimi 原生规则生效'
    },
    options
  )
}
