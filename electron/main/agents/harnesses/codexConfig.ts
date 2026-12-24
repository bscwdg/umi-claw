// electron/main/agents/harnesses/codexConfig.ts —— Codex config.toml 保守解析与隔离运行配置生成（纯逻辑）
//
// 为什么单独：用户 Codex 源配置可能用 experimental_bearer_token（密钥直接写在 TOML）或 env_key，
// 且带桌面 notify/mcp_servers/plugins。ACP 会话必须使用 Umi 自管的干净 config.toml：
// 只写非密钥的 model/provider/reasoning/catalog/base_url/wire_api 与 env_key 名称，
// token 原值只在内存返回给调用方注入子进程环境，绝不落 config.toml，也绝不缺失 base_url 时回默认 OpenAI 端点。

import { dirname, isAbsolute, resolve } from 'node:path'
import { expandHomeDir, sha256Short } from './harnessIo'

export interface CodexTomlProvider {
  name?: string
  baseUrl?: string
  wireApi?: string
  envKey?: string
  bearerToken?: string
}

export interface CodexTomlSettings {
  model?: string
  modelProvider?: string
  modelReasoningEffort?: string
  modelCatalogJson?: string
  providers: Record<string, CodexTomlProvider>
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
  const s = part.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const v = JSON.parse(s)
      return typeof v === 'string' ? v : s.slice(1, -1)
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  return s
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
      } else if (ch === '"') quote = null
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

/** 仅解析单行情形字符串（双引号 basic string / 单引号 literal string）；非字符串返回 undefined */
export function parseTomlSingleLineString(valueRaw: string): string | undefined {
  const s = valueRaw.trim()
  if (s.length < 2) return undefined
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const v: unknown = JSON.parse(s)
      return typeof v === 'string' ? v : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

export function parseCodexTomlSettings(tomlText: string): CodexTomlSettings {
  const out: CodexTomlSettings = { providers: {} }
  let currentPath: string[] = []
  let skipDepth = 0
  let skipMultiline: string | null = null

  for (const rawLine of String(tomlText ?? '').split(/\r?\n/)) {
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
        const inner = clean.slice(leftTrim, clean.length - rightTrim)
        currentPath = splitTomlKeyPath(inner)
      }
      continue
    }
    const eq = findUnquotedEquals(clean)
    if (eq < 0) continue
    const key = unquoteKey(clean.slice(0, eq).trim())
    const valueRaw = clean.slice(eq + 1).trim()
    if (!key || !valueRaw) continue
    if (valueRaw.startsWith('"""') || valueRaw.startsWith("'''")) {
      const delim = valueRaw.slice(0, 3)
      if (valueRaw.slice(3).includes(delim) === false) skipMultiline = delim
      continue
    }
    const depthDelta = bracketDepthDelta(valueRaw)
    if (depthDelta > 0) {
      skipDepth = depthDelta
      continue
    }
    const val = parseTomlSingleLineString(valueRaw)
    if (val === undefined) continue

    if (currentPath.length === 0) {
      if (key === 'model') out.model = val
      else if (key === 'model_provider') out.modelProvider = val
      else if (key === 'model_reasoning_effort') out.modelReasoningEffort = val
      else if (key === 'model_catalog_json') out.modelCatalogJson = val
      continue
    }
    if (currentPath.length === 2 && currentPath[0] === 'model_providers') {
      const pid = currentPath[1]
      const target = out.providers[pid] ?? (out.providers[pid] = {})
      if (key === 'name') target.name = val
      else if (key === 'base_url') target.baseUrl = val
      else if (key === 'wire_api') target.wireApi = val
      else if (key === 'env_key') target.envKey = val
      else if (key === 'experimental_bearer_token') target.bearerToken = val
    }
  }
  return out
}

export function tomlKeySegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

export const CODEX_BEARER_ENV_NAME = 'UMI_CODEX_ACP_BEARER'

export type CodexIsolatedPlan =
  | {
      ok: true
      providerId: string
      model?: string
      baseUrl: string
      baseUrlHost: string
      envKeyName: string
      tokenValue: string
      configToml: string
      fingerprintMaterial: string
      modelCatalogIncluded: boolean
    }
  | {
      ok: false
      reason: string
      authMissing?: boolean
      model?: string
      providerId?: string
    }

function hostOf(urlText: string): string {
  try {
    return new URL(urlText).host
  } catch {
    return ''
  }
}

export function buildCodexIsolatedPlan(input: {
  tomlText: string | null
  sourceConfigDir: string
  workspaceDir: string
  envValue: (name: string) => string | undefined
  fileExists: (path: string) => boolean
}): CodexIsolatedPlan {
  if (!input.tomlText) {
    return { ok: false, reason: `未找到 Codex 配置文件 config.toml（预期目录 ${input.sourceConfigDir}）` }
  }
  const parsed = parseCodexTomlSettings(input.tomlText)
  const model = parsed.model?.trim()
  // 以用户 config.toml 的 model_provider 为准：不隐式吃宿主环境变量 MODEL_PROVIDER（非 Codex CLI 标准覆盖项，
  // 防宿主环境同名变量把 provider 误指到其它表）。launcher 会显式给适配器子进程设置与隔离配置一致的 MODEL_PROVIDER。
  const providerId = (parsed.modelProvider ?? '').trim()
  if (!providerId) {
    return {
      ok: false,
      reason: '未在 Codex config.toml 找到 model_provider（请先配置模型 provider）',
      ...(model ? { model } : {})
    }
  }
  const prov = parsed.providers[providerId]
  if (!prov) {
    return {
      ok: false,
      reason: `未在 Codex config.toml 找到 [model_providers.${providerId}] 配置`,
      providerId,
      ...(model ? { model } : {})
    }
  }
  const baseUrl = prov.baseUrl?.trim()
  if (!baseUrl) {
    return {
      ok: false,
      reason: `provider ${providerId} 缺少 base_url（拒绝回退默认 OpenAI 端点以防密钥发错地址）`,
      providerId,
      ...(model ? { model } : {})
    }
  }

  let envKeyName = ''
  let tokenValue = ''
  const bearer = prov.bearerToken?.trim()
  if (bearer) {
    envKeyName = CODEX_BEARER_ENV_NAME
    tokenValue = prov.bearerToken ?? ''
  } else {
    const envKey = prov.envKey?.trim()
    if (!envKey) {
      return {
        ok: false,
        authMissing: true,
        reason: `provider ${providerId} 未配置 experimental_bearer_token 或 env_key`,
        providerId,
        ...(model ? { model } : {})
      }
    }
    envKeyName = envKey
    tokenValue = input.envValue(envKey) ?? ''
    if (!tokenValue.trim()) {
      return {
        ok: false,
        authMissing: true,
        reason: `provider ${providerId} 的密钥环境变量 ${envKey} 未设置或为空`,
        providerId,
        ...(model ? { model } : {})
      }
    }
  }

  let catalogAbs = ''
  const rawCatalog = parsed.modelCatalogJson?.trim()
  if (rawCatalog) {
    const expanded = expandHomeDir(rawCatalog, dirname(input.sourceConfigDir))
    catalogAbs = isAbsolute(expanded) ? resolve(expanded) : resolve(input.sourceConfigDir, expanded)
  }
  const includeCatalog = Boolean(catalogAbs && input.fileExists(catalogAbs))
  const reasoning = parsed.modelReasoningEffort?.trim()
  const providerName = prov.name?.trim() || providerId
  const wireApi = prov.wireApi?.trim()
  const wsNorm = input.workspaceDir.replace(/\\/g, '/')

  const lines: string[] = [
    '# Generated by Umi Claw for Codex ACP (non-secret fields only).',
    ...(model ? [`model = ${JSON.stringify(model)}`] : []),
    `model_provider = ${JSON.stringify(providerId)}`,
    ...(reasoning ? [`model_reasoning_effort = ${JSON.stringify(reasoning)}`] : []),
    ...(includeCatalog ? [`model_catalog_json = ${JSON.stringify(catalogAbs)}`] : []),
    '',
    `[model_providers.${tomlKeySegment(providerId)}]`,
    `name = ${JSON.stringify(providerName)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    ...(wireApi ? [`wire_api = ${JSON.stringify(wireApi)}`] : []),
    `env_key = ${JSON.stringify(envKeyName)}`,
    'requires_openai_auth = false',
    '',
    `[projects.${JSON.stringify(wsNorm)}]`,
    'trust_level = "trusted"',
    ''
  ]
  const configToml = lines.join('\n')
  const baseUrlHost = hostOf(baseUrl)
  const fingerprintMaterial = JSON.stringify({
    providerId,
    model: model ?? '',
    reasoning: reasoning ?? '',
    baseUrl,
    wireApi: wireApi ?? '',
    envKeyName,
    includeCatalog,
    catalogAbs: includeCatalog ? catalogAbs : '',
    wsNorm,
    configToml,
    tokenHash: sha256Short(tokenValue)
  })

  return {
    ok: true,
    providerId,
    ...(model ? { model } : {}),
    baseUrl,
    baseUrlHost,
    envKeyName,
    tokenValue,
    configToml,
    fingerprintMaterial,
    modelCatalogIncluded: includeCatalog
  }
}
