// electron/main/agents/harnesses/codebuddy.ts —— CodeBuddy Code（官方独立包）ACP harness
//
// 为什么单独：用户明确要求只用官方独立包 @tencent-ai/codebuddy-code（codebuddy / cbc），
// 排除 WorkBuddy 桌面应用内置的私有精简 CLI 与 ~/.workbuddy 私有目录。配置根读
// CODEBUDDY_CONFIG_DIR（默认 ~/.codebuddy），登录凭据读官方 CodeBuddyExtension auth/*.info；
// 网关 HOME 被隔离，因此凭据文件经 CODEBUDDY_AUTH_FILE_PATH 显式指向真实文件。
// 主会话与 CLI 级子代理默认参数为 default；Agent 工具调用显式 mode 优先级更高，属已知边界。

import { join } from 'node:path'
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
import { resolveCodeBuddyAuthFilePath, resolveWorkBuddyAuthFilePath } from './codebuddyAuthPath'
import { scanAgentDefinitionDirs } from './agentDefinitions'
import { collectSecretStrings } from './secretScan'
import { isWorkBuddyPrivatePath } from './workBuddyPaths'
import { workBuddySettingsHasSharedCredential } from './workBuddySettingsGuard'
import type { AcpHarnessTarget } from './types'

const CODEBUDDY_ARGS = [
  '--acp',
  '--permission-mode',
  'default',
  '--subagent-permission-mode',
  'default'
]
const CODEBUDDY_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * auth 凭据指纹只取稳定的账号身份字段。
 * 为什么不能哈希整段 auth 文本：CodeBuddy/WorkBuddy CLI 在启动或探针期间会自行刷新 token
 * 并写回 accessToken/refreshToken/expiresAt/lastRefreshTime，整段哈希会把这次合法轮换误判为
 * 「验证期间用户配置/凭据发生变化」，也会让成功记录在下一次 token 刷新后失效。
 * 非 JSON 或缺少账号身份（旧格式）时退回整段哈希，保持原有失效语义。
 */
function authIdentityFingerprint(
  authText: string | null,
  parsed: Record<string, unknown> | null
): string {
  if (!authText) return ''
  const account = asRecord(parsed?.account)
  const auth = asRecord(parsed?.auth)
  // accessToken 是会轮换的凭据，不是账号身份：只有存在稳定账号身份字段时才走身份指纹，
  // 否则（例如旧格式 JSON 只有 auth.accessToken）退回整段哈希，避免换号后旧验证误判仍有效。
  const hasIdentity = Boolean(
    account &&
      [account.uid, account.uniqueUserId, account.enterpriseId].some(
        (value) => typeof value === 'string' && value.trim()
      )
  )
  if (!parsed || !account || !hasIdentity) return hashFingerprintValue(authText)
  return hashFingerprintValue(
    canonicalJsonString({
      account: account
        ? {
            uid: account.uid ?? null,
            type: account.type ?? null,
            uniqueUserId: account.uniqueUserId ?? null,
            enterpriseId: account.enterpriseId ?? null,
            loginMethod: account.loginMethod ?? null,
            ssoDomain: asRecord(account.sso)?.domain ?? null,
            idp: account.idp ?? null
          }
        : null,
      auth: auth
        ? {
            domain: auth.domain ?? null,
            tokenType: auth.tokenType ?? null
          }
        : null
    })
  )
}

/**
 * 供独立 WorkBuddy 适配器复用 CodeBuddy 系 CLI 的配置/安全扫描；
 * options.workBuddy=true 时登录凭据只取 WorkBuddy 私有 CLI 自己的 workbuddy-desktop.info，
 * 不再复用官方 CodeBuddy 账号。
 */
export function readCodeBuddyProfile(
  ctx: ExternalCliContext,
  target?: AcpHarnessTarget,
  options: { workBuddy?: boolean } = {}
): ExternalCliProfile {
  const isWorkBuddy = options.workBuddy === true
  const productName = isWorkBuddy ? 'WorkBuddy' : 'CodeBuddy'
  const configDir = resolveUserConfigPath(ctx.env('CODEBUDDY_CONFIG_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.codebuddy'
  })
  const workBuddyPath = isWorkBuddyPrivatePath(configDir)
  const settingsText = workBuddyPath ? null : ctx.readText(join(configDir, 'settings.json'))
  const modelsText = workBuddyPath ? null : ctx.readText(join(configDir, 'models.json'))
  const settings = parseJsonObject(settingsText)
  const authEnv = {
    CODEBUDDY_AUTH_FILE_PATH: ctx.env('CODEBUDDY_AUTH_FILE_PATH')
  } as NodeJS.ProcessEnv
  const authFile = isWorkBuddy
    ? resolveWorkBuddyAuthFilePath({
        env: authEnv,
        homeDir: ctx.homeDir,
        platform: ctx.platform,
        deps: { fileExists: (filePath) => ctx.fileExists(filePath) }
      })
    : resolveCodeBuddyAuthFilePath({ env: authEnv, homeDir: ctx.homeDir, platform: ctx.platform })
  const authFilePresent =
    Boolean(authFile) &&
    ctx.fileExists(authFile as string) &&
    !ctx.fileExists(`${authFile}.logged-out`)
  const authText = authFilePresent && authFile ? ctx.readText(authFile) : null
  const agentScan = scanAgentDefinitionDirs([
    workBuddyPath ? undefined : join(configDir, 'agents'),
    !workBuddyPath && target?.workspace?.trim()
      ? join(target.workspace.trim(), '.codebuddy', 'agents')
      : undefined
  ])
  const rawEnvToken =
    ctx.env('CODEBUDDY_AUTH_TOKEN')?.trim() || ctx.env('CODEBUDDY_API_KEY')?.trim() || ''
  // WorkBuddy 只用私有 CLI 自己的 workbuddy-desktop.info 登录；CodeBuddy 的环境变量凭据
  // （包括 Umi 托管 env.json 注入的 CODEBUDDY_AUTH_TOKEN）不能当作 WorkBuddy 登录凭据。
  const envToken = isWorkBuddy ? '' : rawEnvToken
  const workBuddySharedToken =
    isWorkBuddy &&
    (() => {
      const settingsPaths = [
        join(configDir, 'settings.json'),
        join(configDir, 'settings.local.json')
      ]
      const workspace = target?.workspace?.trim()
      if (workspace) {
        settingsPaths.push(
          join(workspace, '.codebuddy', 'settings.json'),
          join(workspace, '.codebuddy', 'settings.local.json')
        )
      }
      return settingsPaths.some((file) => {
        const text = ctx.readText(file)
        return Boolean(text && workBuddySettingsHasSharedCredential(text))
      })
    })()
  const parsedAuth = parseJsonObject(authText)
  const secretLiterals = [
    ...(rawEnvToken.length >= 4 ? [rawEnvToken] : []),
    ...(parsedAuth
      ? collectSecretStrings(parsedAuth, { allStrings: true })
      : authText && authText.trim().length >= 4 && authText.length <= 20_000
        ? [authText.trim()]
        : []),
    ...collectSecretStrings(settings),
    ...collectSecretStrings(parseJsonObject(modelsText))
  ]

  const settingsModel = asRecord(settings?.model)
  const model =
    (typeof settings?.model === 'string' && settings.model.trim()
      ? settings.model.trim()
      : typeof settingsModel?.name === 'string' && settingsModel.name.trim()
        ? settingsModel.name.trim()
        : undefined) ||
    (typeof settings?.defaultModel === 'string' && settings.defaultModel.trim()
      ? settings.defaultModel.trim()
      : undefined)

  let authState: ExternalCliProfile['authState']
  let apiKeyConfigured = false
  let accountLoggedIn = false
  let authDetail: string
  if (workBuddyPath) {
    authState = 'missing'
    authDetail = isWorkBuddy
      ? 'WorkBuddy 私有 CLI 的配置目录指向了 WorkBuddy 桌面版私有目录；请恢复默认配置目录'
      : 'CodeBuddy 配置目录指向了 WorkBuddy 私有目录；Umi 只接受官方独立包 ~/.codebuddy'
  } else if (envToken) {
    authState = 'ready'
    apiKeyConfigured = true
    authDetail = '已配置环境变量凭据（CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY）'
  } else if (authFilePresent) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = isWorkBuddy
      ? '检测到 WorkBuddy 本地登录凭据（workbuddy-desktop.info，未真跑前不代表可用）'
      : '检测到 CodeBuddy 本地登录凭据（CodeBuddyExtension auth/*.info，未真跑前不代表可用）'
  } else {
    authState = 'missing'
    authDetail = isWorkBuddy
      ? '未检测到 WorkBuddy 登录凭据；请在接入向导中登录 WorkBuddy（由私有 CLI 打开浏览器完成账号授权）'
      : '未检测到 CodeBuddy 登录凭据；请在终端运行 codebuddy 并在登录界面选择中国站/国际站/企业域'
  }

  const hints: string[] = []
  if (workBuddyPath) {
    hints.push(
      isWorkBuddy
        ? '配置根被指向 WorkBuddy 桌面版私有目录，请恢复私有 CLI 默认配置根'
        : '配置根被指向 WorkBuddy 私有目录，请恢复 ~/.codebuddy'
    )
  }
  if (!model) hints.push(`未在 settings.json 读到 model，${productName} 将使用自身默认模型`)
  if (!authFile && !envToken && !workBuddyPath) {
    hints.push(
      isWorkBuddy
        ? '登录凭据由 WorkBuddy 私有 CLI 的 ACP 登录写入 workbuddy-desktop.info；首次登录后重启网关即可识别'
        : '登录凭据文件由 CodeBuddyExtension auth/*.info 提供；首次登录后重启网关即可识别'
    )
  }
  hints.push(`用户 permissions.allow 规则仍按 ${isWorkBuddy ? 'WorkBuddy 私有 CLI' : 'CodeBuddy'} 原生规则生效`)
  hints.push('Agent 工具调用中显式传入的 mode 高于 CLI 级 default，属无法静态拦截的已知边界')
  if (agentScan.unsafeReason) {
    hints.push(`检测到 subagent 定义使用非 default 权限模式，Umi 拒绝初始化：${agentScan.unsafeReason}`)
  }

  return {
    profilePresent: Boolean(settingsText || modelsText || authFilePresent),
    ...(model ? { model } : {}),
    authState,
    authDetail,
    accountLoggedIn,
    apiKeyConfigured,
    valid: !workBuddyPath && !workBuddySharedToken && !agentScan.unsafeReason,
    ...(workBuddyPath
      ? {
          invalidReason:
            isWorkBuddy
              ? 'WorkBuddy 私有 CLI 仅接受其默认配置目录；配置目录不能指向 WorkBuddy 桌面版私有目录'
              : 'CodeBuddy 仅接受官方独立包 @tencent-ai/codebuddy-code；配置目录不能指向 WorkBuddy 私有目录'
        }
      : workBuddySharedToken
        ? {
            invalidReason:
              'WorkBuddy 不使用 ~/.codebuddy/settings*.json 或项目 .codebuddy/settings*.json 里的 CodeBuddy 凭据（env.CODEBUDDY_AUTH_TOKEN / env.CODEBUDDY_API_KEY / apiKeyHelper）；请移除这些字段后重试'
          }
      : agentScan.unsafeReason
        ? {
            invalidReason: `CodeBuddy subagent 定义使用非 default 权限模式（${agentScan.unsafeReason}），Umi 拒绝初始化`
          }
        : {}),
    fingerprintMaterial: JSON.stringify({
      configDir,
      settings: hashFingerprintValue(
        canonicalJsonString({
          model: settings?.model ?? null,
          defaultModel: settings?.defaultModel ?? null,
          permissions: settings?.permissions ?? null
        })
      ),
      models: hashFingerprintValue(modelsText),
      authFile: authFile ?? '',
      auth: authIdentityFingerprint(authText, parsedAuth),
      envToken: hashFingerprintValue(envToken),
      workBuddySharedToken: workBuddySharedToken ? 'present' : '',
      agents: hashFingerprintValue(agentScan.permissionSignature),
      model: model ?? ''
    }),
    env: {
      CODEBUDDY_CONFIG_DIR: configDir,
      ...(authFile ? { CODEBUDDY_AUTH_FILE_PATH: authFile } : {})
    },
    secretLiterals,
    ...(hints.length ? { hint: hints.join('；') } : {})
  }
}

export function createCodeBuddyAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'codebuddy',
      label: 'CodeBuddy Code',
      templateVersion: 'v1',
      command: 'codebuddy',
      args: CODEBUDDY_ARGS,
      timeoutMs: CODEBUDDY_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint:
        '未检测到官方 codebuddy / cbc；可用应用内一键安装（npm 包 @tencent-ai/codebuddy-code）',
      readProfile: readCodeBuddyProfile,
      successMessage: () =>
        '主会话已强制 default，子代理 CLI 默认参数为 default（Agent 工具显式 mode 仍可覆盖，属已知边界；用户 permissions.allow 仍可能自动放行）'
    },
    options
  )
}
