// electron/main/agents/harnesses/qoder.ts —— Qoder 国内版 ACP harness（~/.qoder-cn + qoderclicn login）
//
// 为什么单独：Qoder 国际版与国内版凭据互不兼容，国内版必须固定读 ~/.qoder-cn（QODERCN_CONFIG_DIR），
// 绝不回退国际版 ~/.qoder / qodercli。模型/服务商全部读用户自己的 settings.json（支持 JSONC），
// 代码不写死模型；会话强制 --permission-mode default，不让用户 settings 的 bypass/auto 静默放行。
// 登录态 detect 只做文件/环境快检；initialize 时再运行只读 `qoderclicn status --output json` 严格确认。

import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CliRunResult } from '../../services/openClawCli'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import {
  canonicalJsonString,
  createExternalCliHarnessAdapter,
  hashFingerprintValue,
  parseJsonObject,
  parseJsoncObject,
  resolveUserConfigPath,
  type ExternalCliContext,
  type ExternalCliProfile
} from './externalCliHarness'
import { scanAgentDefinitionDirs } from './agentDefinitions'
import { collectSecretStrings } from './secretScan'
import type { AcpHarnessTarget } from './types'

const QODER_ARGS = ['--acp', '--permission-mode', 'default']
const QODER_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

function canonicalPath(value: string): string {
  try {
    return realpathSync(value)
  } catch {
    return resolve(value)
  }
}

function samePath(a: string, b: string): boolean {
  const left = canonicalPath(a)
  const right = canonicalPath(b)
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readProfile(ctx: ExternalCliContext, target?: AcpHarnessTarget): ExternalCliProfile {
  const internationalRequested = resolveUserConfigPath(ctx.env('QODER_CONFIG_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.qoder'
  })
  const cnRequested = resolveUserConfigPath(ctx.env('QODERCN_CONFIG_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.qoder-cn'
  })
  const internationalDefault = resolve(ctx.homeDir, '.qoder')
  const cnDefault = resolve(ctx.homeDir, '.qoder-cn')
  // 与网关 resolveAcpHarnessHomeEnv 的 Qoder 串根红线完全同口径：同根 / 国内版指国际版默认 /
  // 国际版指国内版默认，任一命中都回退到国内版安全默认 ~/.qoder-cn。
  const conflict =
    samePath(internationalRequested, cnRequested) ||
    samePath(cnRequested, internationalDefault) ||
    samePath(internationalRequested, cnDefault)
  let root = cnRequested
  let rootWarning: string | undefined
  if (conflict) {
    root = cnDefault
    rootWarning =
      '检测到 Qoder 国内版配置根指向国际版 ~/.qoder；已回退 ~/.qoder-cn（网关 env 同样回退，避免两版凭据互清）'
  }

  const settingsText = ctx.readText(join(root, 'settings.json'))
  const settings = parseJsoncObject(settingsText)
  const settingsParseError = Boolean(settingsText && settingsText.trim() && !settings)
  const stateText = ctx.readText(join(root, 'state.json'))
  const state = parseJsonObject(stateText)
  const oauthText = ctx.readText(join(root, 'qoder_oauth_creds.json'))
  const oauth = parseJsonObject(oauthText)
  const oauthAccounts = asRecord(oauth?.accounts)
  const oauthCnRecord = asRecord(oauthAccounts?.cn)
  const oauthGlobalRecord = asRecord(oauthAccounts?.global)
  const hasOauthIdentity = (record: Record<string, unknown> | undefined): boolean =>
    Boolean(
      record &&
        ((typeof record.userId === 'string' && record.userId.trim()) ||
          (typeof record.accessToken === 'string' && record.accessToken.trim()) ||
          (typeof record.userName === 'string' && record.userName.trim()))
    )
  const oauthCn = hasOauthIdentity(oauthCnRecord)
    ? oauthCnRecord
    : hasOauthIdentity(oauthGlobalRecord)
      ? oauthGlobalRecord
      : (oauthCnRecord ?? oauthGlobalRecord)
  const oauthPresent = Boolean(
    oauthCn &&
      ((typeof oauthCn.userId === 'string' && oauthCn.userId.trim()) ||
        (typeof oauthCn.accessToken === 'string' && oauthCn.accessToken.trim()) ||
        (typeof oauthCn.userName === 'string' && oauthCn.userName.trim()))
  )
  const credentialsText = ctx.readText(join(root, 'qoder-cli-cn-credentials.json'))
  const legacyAuthTexts = [
    ctx.readText(join(root, '.auth', 'user.json')),
    ctx.readText(join(root, '.auth', 'user'))
  ].filter((text): text is string => Boolean(text && text.trim()))
  const legacyCombined = [credentialsText, ...legacyAuthTexts].filter(Boolean).join('\n')
  const legacyPresent = Boolean(legacyCombined.trim())

  const envToken = ctx.env('QODERCN_PERSONAL_ACCESS_TOKEN')?.trim() ?? ''
  const envServiceKey = ctx.env('QODERCN_SERVICE_ACCOUNT_KEY')?.trim() ?? ''
  const settingsSecrets = collectSecretStrings(settings)
  const oauthSecrets = oauth
    ? collectSecretStrings(oauth, { allStrings: true })
    : oauthText && oauthText.trim().length >= 4 && oauthText.length <= 20_000
      ? [oauthText.trim()]
      : []
  const secretLiterals = [
    envToken,
    envServiceKey,
    ...(credentialsText && credentialsText.length <= 20_000 ? [credentialsText] : []),
    ...legacyAuthTexts
      .filter((text) => text.length <= 20_000)
      .flatMap((text) => collectSecretStrings(text, { allStrings: true })),
    ...settingsSecrets,
    ...oauthSecrets
  ].filter((item) => item.length >= 4)

  const modelRecord = asRecord(settings?.model)
  const rawModel =
    ctx.env('QODERCN_MODEL')?.trim() ||
    (typeof modelRecord?.name === 'string' && modelRecord.name.trim()
      ? modelRecord.name.trim()
      : typeof settings?.model === 'string' && settings.model.trim()
        ? settings.model.trim()
        : undefined)
  let model: string | undefined
  let provider: string | undefined
  if (rawModel) {
    const slash = rawModel.indexOf('/')
    if (slash > 0 && slash < rawModel.length - 1) {
      provider = rawModel.slice(0, slash)
      model = rawModel.slice(slash + 1)
    } else {
      model = rawModel
    }
  }

  const lastLoginMethod =
    typeof state?.lastLoginMethod === 'string' && state.lastLoginMethod.trim()
      ? state.lastLoginMethod.trim()
      : undefined

  let authState: ExternalCliProfile['authState']
  let apiKeyConfigured = false
  let accountLoggedIn = false
  let authDetail: string
  if (envToken) {
    authState = 'ready'
    apiKeyConfigured = true
    authDetail = '已配置 QODERCN_PERSONAL_ACCESS_TOKEN（环境变量 PAT，不落盘）'
  } else if (envServiceKey) {
    authState = 'ready'
    apiKeyConfigured = true
    authDetail = '已配置 QODERCN_SERVICE_ACCOUNT_KEY（环境变量服务账号，不落盘）'
  } else if (oauthPresent) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = `检测到 Qoder CN 本地 OAuth 登录凭据（${lastLoginMethod ? `登录方式 ${lastLoginMethod}，` : ''}未真跑模型前不代表可用）`
  } else if (legacyPresent) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = `检测到 Qoder CN 旧版本地凭据文件（${lastLoginMethod ? `登录方式 ${lastLoginMethod}，` : ''}由 status 严格复核）`
  } else {
    authState = 'missing'
    authDetail = '未检测到 Qoder CN 登录凭据；请在终端运行 qoderclicn login（或 qodercn login）登录'
  }

  const hints: string[] = []
  if (rootWarning) hints.push(rootWarning)
  if (settingsParseError) hints.push('Qoder settings.json 不是合法 JSON/JSONC')
  if (!rawModel) hints.push('未在 settings.json 读取到 model.name，Qoder 将使用自身默认/自动模型')
  hints.push('用户 settings 的 permissions.allow / hooks 仍按 Qoder 原生规则生效')
  hints.push('子代理定义已扫描；Agent 工具调用显式 mode 仍可能覆盖主会话权限（已知边界）')
  const agentScan = scanAgentDefinitionDirs([
    join(root, 'agents'),
    join(root, '.qodercn', 'agents'),
    target?.workspace?.trim() ? join(target.workspace.trim(), '.qoder', 'agents') : undefined,
    target?.workspace?.trim()
      ? join(target.workspace.trim(), '.qodercn', 'agents')
      : undefined
  ])
  if (agentScan.unsafeReason) {
    hints.push(`检测到 subagent 定义使用非 default 权限模式，Umi 拒绝初始化：${agentScan.unsafeReason}`)
  }
  const profilePresent = Boolean(
    settingsText || stateText || oauthText || credentialsText || legacyAuthTexts.length
  )

  return {
    profilePresent,
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    authState,
    authDetail,
    accountLoggedIn,
    apiKeyConfigured,
    valid: !settingsParseError && !agentScan.unsafeReason,
    ...(settingsParseError
      ? { invalidReason: 'Qoder settings.json 不是合法 JSON/JSONC' }
      : agentScan.unsafeReason
        ? {
            invalidReason: `Qoder subagent 定义使用非 default 权限模式（${agentScan.unsafeReason}），Umi 拒绝初始化`
          }
        : {}),
    fingerprintMaterial: JSON.stringify({
      root,
      // 只取与模型/鉴权/审批语义相关的配置段，避免用户改主题等无关项就要求重新初始化
      settings: hashFingerprintValue(
        canonicalJsonString({
          model: settings?.model ?? null,
          providers: settings?.providers ?? null,
          env: settings?.env ?? null,
          security: settings?.security ?? null,
          permissions: settings?.permissions ?? null,
          hooks: settings?.hooks ?? null
        })
      ),
      state: hashFingerprintValue(JSON.stringify({ lastLoginMethod: state?.lastLoginMethod ?? null })),
      oauthIdentity: hashFingerprintValue(
        canonicalJsonString({
          present: oauthPresent,
          region: oauthCn?.region ?? null,
          userId: oauthCn?.userId ?? null,
          userName: oauthCn?.userName ?? null
        })
      ),
      legacy: hashFingerprintValue(legacyCombined),
      envToken: hashFingerprintValue(envToken),
      envServiceKey: hashFingerprintValue(envServiceKey),
      agents: hashFingerprintValue(agentScan.permissionSignature),
      model: rawModel ?? ''
    }),
    env: { QODERCN_CONFIG_DIR: root },
    secretLiterals,
    ...(hints.length ? { hint: hints.join('；') } : {})
  }
}

function redactRunOutput(result: CliRunResult): string {
  const raw = `${result.stderr ?? ''} ${result.stdout ?? ''}`.trim()
  // 不在这里截断：调用方 failPrecheck 会先对完整文本做密钥字面量替换再截断
  const text = raw.replace(/\s+/g, ' ')
  return text || `退出码 ${result.code}`
}

async function verifyQoderAuth(
  ctx: ExternalCliContext,
  profile: ExternalCliProfile,
  target: { command: string }
): Promise<string | null> {
  const candidate = target.command.trim() || 'qoderclicn'
  const command =
    ctx.findCommand(candidate) ??
    ctx.findCommand('qoderclicn') ??
    ctx.findCommand('qodercn') ??
    candidate
  const result = await ctx.run(command, ['status', '--output', 'json'], 30_000, {
    env: profile.env
  })
  const parsed = parseJsonObject(result.stdout)
  if (result.code !== 0 || !parsed) {
    return `Qoder 登录状态检测失败（${redactRunOutput(result)}）`
  }
  if (parsed.logged_in !== true) {
    const reason =
      typeof parsed.auth_error_message === 'string' && parsed.auth_error_message.trim()
        ? parsed.auth_error_message.trim()
        : '未登录'
    return `Qoder CN 未登录（${reason}）；请先运行 qoderclicn login`
  }
  return null
}

export function createQoderAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'qoder',
      label: 'Qoder（国内版）',
      templateVersion: 'v1',
      command: 'qoderclicn',
      args: QODER_ARGS,
      timeoutMs: QODER_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint:
        '未检测到 qoderclicn / qodercn；可用应用内一键安装（官方 npm 包 @qodercn-ai/qoderclicn）或运行 https://qoder.com.cn/install.ps1',
      readProfile,
      verifyAuth: verifyQoderAuth,
      successMessage: () =>
        '主会话权限模式已设为 default（Umi 不启用 auto/bypass；子代理定义会被扫描，Agent 工具显式 mode 属已知边界；用户 permissions.allow 与 hooks 仍可能自动放行）'
    },
    options
  )
}
