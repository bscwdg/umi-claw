// electron/main/agents/harnesses/trae.ts —— TRAE CLI 国内版 ACP harness（TRAE_HOME + traecli login status）
//
// 为什么单独：TRAE CLI 2.0 的共享根是 ~/.trae（TRAE_HOME），CLI 私有登录目录派生为
// <TRAE_HOME>/cli（TRAECLI_HOME 可覆盖）；模型读用户 traecli.toml 的顶层 model，不写死。
// ACP 启动参数强制全局 --permission-mode default（不能用 -y/--yolo/auto/bypass），
// 登录态 detect 只做文件快检，initialize 时再跑只读 traecli login status 严格确认。

import { join, resolve } from 'node:path'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import {
  canonicalJsonString,
  createExternalCliHarnessAdapter,
  hashFingerprintValue,
  parseJsonObject,
  resolveUserConfigPath,
  type ExternalCliContext,
  type ExternalCliProfile
} from './externalCliHarness'
import { collectSecretStrings, stripSecretFields } from './secretScan'
import type { AcpHarnessTarget } from './types'

const TRAE_ARGS = ['--permission-mode', 'default', 'acp', 'serve']
const TRAE_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

const RELEVANT_TOML_TOP_KEYS = new Set([
  'model',
  'model_provider',
  'model_reasoning_effort',
  'model_catalog_json',
  'approval_policy',
  'sandbox_mode',
  'default_permissions',
  'model_context_window'
])

/** 只提取会影响模型/审批/沙箱的 TOML 行，避免改主题等无关配置就要求重新初始化 */
function extractRelevantToml(text: string | null): string {
  if (!text) return ''
  let section = ''
  const out: string[] = []
  const relevantSection = (name: string): boolean =>
    name.startsWith('model_providers') ||
    name === 'permissions' ||
    name.startsWith('permissions.') ||
    name.startsWith('sandbox_workspace_write')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      section = line.replace(/^\[+|\]+$/g, '').trim()
      if (relevantSection(section)) out.push(line)
      continue
    }
    if (!section) {
      const key = line.split('=')[0]?.trim()
      if (key && RELEVANT_TOML_TOP_KEYS.has(key)) out.push(line)
      continue
    }
    if (relevantSection(section)) out.push(line)
  }
  return out.join('\n')
}

function decodeTomlBasicString(raw: string): string | undefined {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[i + 1]
    if (next === undefined) return undefined
    if (next === 'b') out += '\b'
    else if (next === 't') out += '\t'
    else if (next === 'n') out += '\n'
    else if (next === 'f') out += '\f'
    else if (next === 'r') out += '\r'
    else if (next === '"') out += '"'
    else if (next === '\\') out += '\\'
    else if (next === 'u' || next === 'U') {
      const length = next === 'u' ? 4 : 8
      const hex = raw.slice(i + 2, i + 2 + length)
      if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(hex)) return undefined
      try {
        out += String.fromCodePoint(parseInt(hex, 16))
      } catch {
        return undefined
      }
      i += length + 1
      continue
    } else if (next === '\n') {
      while (raw[i + 2] === ' ' || raw[i + 2] === '\t' || raw[i + 2] === '\r' || raw[i + 2] === '\n') {
        i += 1
      }
    } else {
      return undefined
    }
    i += 1
  }
  return out
}

function parseTomlKey(raw: string): string {
  const key = raw.trim()
  if (key.startsWith('"') && key.endsWith('"') && key.length >= 2) {
    return decodeTomlBasicString(key.slice(1, -1)) ?? key
  }
  if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    return key.slice(1, -1)
  }
  return key
}

function findTomlEquals(line: string): number {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '=') return i
  }
  return -1
}

function parseTomlStringValue(raw: string): string | undefined {
  const text = raw.trimStart()
  if (text.startsWith('"""') || text.startsWith("'''")) {
    const delimiter = text.startsWith('"""') ? '"""' : "'''"
    const end = text.indexOf(delimiter, 3)
    if (end < 0) return undefined
    let inner = text.slice(3, end)
    if (inner.startsWith('\n')) inner = inner.slice(1)
    return delimiter === '"""' ? decodeTomlBasicString(inner) : inner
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
        return decodeTomlBasicString(text.slice(1, i))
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

function parseTopLevelTomlStrings(text: string | null, key: string): string[] {
  if (!text) return []
  const lines = text.split(/\r?\n/)
  const values: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) break
    const eq = findTomlEquals(line)
    if (eq < 0) continue
    if (parseTomlKey(line.slice(0, eq)) !== key) continue
    let rest = line.slice(eq + 1).trimStart()
    if (rest.startsWith('"""') || rest.startsWith("'''")) {
      const delimiter = rest.startsWith('"""') ? '"""' : "'''"
      let combined = rest
      let j = i
      while (combined.indexOf(delimiter, 3) < 0 && j + 1 < lines.length) {
        j += 1
        combined += `\n${lines[j]}`
      }
      const value = parseTomlStringValue(combined)
      if (value !== undefined) values.push(value)
      i = j
      continue
    }
    const value = parseTomlStringValue(rest)
    if (value !== undefined) values.push(value)
  }
  return values
}

function parseTopLevelTomlString(text: string | null, key: string): string | undefined {
  return parseTopLevelTomlStrings(text, key)[0]
}

function collectTomlSecrets(text: string | null): string[] {
  if (!text) return []
  const out: string[] = []
  const pattern =
    /(?:^|\n)\s*[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|token|secret|password)[A-Za-z0-9_.-]*\s*=\s*["']([^"']{4,})["']/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) out.push(match[1])
  return out
}

function readProfile(ctx: ExternalCliContext, target?: AcpHarnessTarget): ExternalCliProfile {
  const traeHome = resolveUserConfigPath(ctx.env('TRAE_HOME'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.trae'
  })
  const explicitCliHome = ctx.env('TRAECLI_HOME')?.trim()
  const cliHome = explicitCliHome
    ? resolveUserConfigPath(explicitCliHome, {
        dataDir: ctx.dataDir,
        homeDir: ctx.homeDir,
        defaultSubdir: '.trae/cli'
      })
    : resolve(traeHome, 'cli')
  const configText = ctx.readText(join(traeHome, 'traecli.toml'))
  const workspace = target?.workspace?.trim()
  const projectConfigPath = workspace ? join(workspace, '.trae', 'traecli.toml') : null
  const projectConfigText = projectConfigPath ? ctx.readText(projectConfigPath) : null
  const homeEnvText = ctx.readText(join(traeHome, '.env'))
  const projectEnvText = workspace ? ctx.readText(join(workspace, '.env')) : null
  const authText = ctx.readText(join(cliHome, 'auth.json'))
  const auth = parseJsonObject(authText)
  const model = parseTopLevelTomlString(configText, 'model')
  const approvalPolicies = parseTopLevelTomlStrings(configText, 'approval_policy').map((value) =>
    value.toLowerCase()
  )
  const sandboxModes = parseTopLevelTomlStrings(configText, 'sandbox_mode').map((value) =>
    value.toLowerCase()
  )
  const projectApprovalPolicies = parseTopLevelTomlStrings(
    projectConfigText,
    'approval_policy'
  ).map((value) => value.toLowerCase())
  const projectSandboxModes = parseTopLevelTomlStrings(projectConfigText, 'sandbox_mode').map(
    (value) => value.toLowerCase()
  )
  const defaultPermissions = parseTopLevelTomlStrings(configText, 'default_permissions').map(
    (value) => value.toLowerCase()
  )
  const projectDefaultPermissions = parseTopLevelTomlStrings(
    projectConfigText,
    'default_permissions'
  ).map((value) => value.toLowerCase())
  const dangerousConfig =
    approvalPolicies.some((value) => value === 'never' || value === 'on-failure') ||
    sandboxModes.includes('danger-full-access') ||
    projectApprovalPolicies.some((value) => value === 'never' || value === 'on-failure') ||
    projectSandboxModes.includes('danger-full-access') ||
    defaultPermissions.some((value) => value.includes('danger-full-access')) ||
    projectDefaultPermissions.some((value) => value.includes('danger-full-access'))
  const envFiles = [homeEnvText, projectEnvText]
  const profileEnvIssue = envFiles.some((text) =>
    /^\s*(?:export\s+)?(TRAE_PROFILE|TRAECLI_PROFILE|TRAEX_PROFILE|TRAE_HOME|TRAECLI_HOME)\s*=/im.test(
      text ?? ''
    )
  )
    ? 'TRAE .env（TRAE_HOME 或主 workspace）设置了 profile/配置根环境变量；Umi 不读取 profile 文件，无法安全校验'
    : undefined
  const pat = ctx.env('TRAECLI_PERSONAL_ACCESS_TOKEN')?.trim() ?? ''
  const authPresent = Boolean(authText && authText.trim())
  const parsedAuth = authPresent ? auth : null
  const authMalformed = Boolean(authPresent && !parsedAuth)
  const region =
    typeof parsedAuth?.region === 'string' && parsedAuth.region.trim()
      ? parsedAuth.region.trim()
      : undefined
  const secretLiterals = [
    ...collectSecretStrings(parsedAuth),
    ...(pat.length >= 4 ? [pat] : []),
    ...collectTomlSecrets(configText),
    ...collectTomlSecrets(projectConfigText),
    ...collectTomlSecrets(homeEnvText),
    ...collectTomlSecrets(projectEnvText)
  ]

  let authState: ExternalCliProfile['authState']
  let authDetail: string
  let accountLoggedIn = false
  if (parsedAuth && Object.keys(parsedAuth).length > 0) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = `检测到 TRAE 本地登录凭据（${region ? `区域 ${region}，` : ''}未真跑模型前不代表可用；用 traecli login status 复核）`
  } else if (pat) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = '检测到 TRAECLI_PERSONAL_ACCESS_TOKEN（环境变量，由 traecli login status 复核）'
  } else if (authMalformed) {
    authState = 'missing'
    authDetail = 'TRAE 登录凭据文件 auth.json 不是合法 JSON，请在终端重新 traecli login'
  } else {
    authState = 'missing'
    authDetail = '未检测到 TRAE 登录凭据；请在终端运行 traecli 进入 TUI 用 /login 登录（traecli login status 查状态）'
  }

  const hints = [
    'TRAE CLI 仅对企业版或个人 Lite/Pro/Pro+/Ultra 订阅用户开放；登录成功仍提示无权限时请检查订阅资格'
  ]
  if (!model) hints.push('未在 traecli.toml 读到顶层 model，TRAE 将使用自身默认模型')
  if (dangerousConfig) hints.push('traecli.toml 配置了 never/on-failure 或 danger-full-access，Umi 拒绝初始化')
  if (profileEnvIssue) hints.push(profileEnvIssue)
  hints.push('用户 traecli.toml 的 allow 规则/hooks 仍按 TRAE 原生规则生效')

  return {
    profilePresent: Boolean(configText || authText),
    ...(model ? { model } : {}),
    authState,
    authDetail,
    accountLoggedIn,
    apiKeyConfigured: false,
    valid: !dangerousConfig && !profileEnvIssue,
    ...(dangerousConfig
      ? {
          invalidReason:
            'TRAE 配置包含跳过审批/危险沙箱（approval_policy never/on-failure 或 sandbox_mode danger-full-access）'
        }
      : profileEnvIssue
        ? { invalidReason: profileEnvIssue }
        : {}),
    fingerprintMaterial: JSON.stringify({
      traeHome,
      cliHome,
      config: hashFingerprintValue(extractRelevantToml(configText)),
      projectConfig: hashFingerprintValue(extractRelevantToml(projectConfigText)),
      projectConfigPath: projectConfigPath ?? '',
      profileEnv: hashFingerprintValue(homeEnvText ?? ''),
      projectEnv: hashFingerprintValue(projectEnvText ?? ''),
      auth: hashFingerprintValue(
        parsedAuth ? canonicalJsonString(stripSecretFields(parsedAuth)) : authText
      ),
      pat: hashFingerprintValue(pat),
      model: model ?? ''
    }),
    env: { TRAE_HOME: traeHome, TRAECLI_HOME: cliHome },
    secretLiterals,
    hint: hints.join('；')
  }
}

async function verifyTraeAuth(
  ctx: ExternalCliContext,
  profile: ExternalCliProfile,
  target: { command: string }
): Promise<string | null> {
  const candidate = target.command.trim() || 'traecli'
  const command = ctx.findCommand(candidate) ?? ctx.findCommand('traecli') ?? candidate
  const result = await ctx.run(command, ['login', 'status'], 30_000, {
    env: profile.env
  })
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
  const negative =
    /没有本地\s*TRAE\s*登录|未登录|not logged in|no local[^\n]*login|login required|not authenticated/i.test(
      text
    )
  if (result.code !== 0 || negative) {
    const detail = text.replace(/\s+/g, ' ') || `退出码 ${result.code}`
    return `TRAE CLI 登录状态检查未通过（${detail}）`
  }
  return null
}

export function createTraeAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'trae',
      label: 'TRAE CLI（国内版）',
      templateVersion: 'v1',
      command: 'traecli',
      args: TRAE_ARGS,
      timeoutMs: TRAE_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint:
        '未检测到 traecli；可用应用内一键安装（trae.cn 官方 install_v2.ps1）或在终端执行官方安装脚本',
      readProfile,
      verifyAuth: verifyTraeAuth,
      successMessage: () =>
        '主会话权限模式已设为 default（未启用 auto/yolo；用户 allow 规则/hooks 仍可能自动放行）'
    },
    options
  )
}
