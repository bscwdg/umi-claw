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
import { resolveCodeBuddyAuthFilePath } from './codebuddyAuthPath'
import { scanAgentDefinitionDirs } from './agentDefinitions'
import { collectSecretStrings } from './secretScan'
import { isWorkBuddyPrivatePath } from './workBuddyPaths'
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

/** 供独立 WorkBuddy 适配器复用同一份 ~/.codebuddy 配置/CodeBuddy 登录凭据解析。 */
export function readCodeBuddyProfile(
  ctx: ExternalCliContext,
  target?: AcpHarnessTarget
): ExternalCliProfile {
  const configDir = resolveUserConfigPath(ctx.env('CODEBUDDY_CONFIG_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.codebuddy'
  })
  const workBuddyPath = isWorkBuddyPrivatePath(configDir)
  const settingsText = workBuddyPath ? null : ctx.readText(join(configDir, 'settings.json'))
  const modelsText = workBuddyPath ? null : ctx.readText(join(configDir, 'models.json'))
  const settings = parseJsonObject(settingsText)
  const authFile = resolveCodeBuddyAuthFilePath({
    env: { CODEBUDDY_AUTH_FILE_PATH: ctx.env('CODEBUDDY_AUTH_FILE_PATH') } as NodeJS.ProcessEnv,
    homeDir: ctx.homeDir,
    platform: ctx.platform
  })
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
  const envToken =
    ctx.env('CODEBUDDY_AUTH_TOKEN')?.trim() || ctx.env('CODEBUDDY_API_KEY')?.trim() || ''
  const parsedAuth = parseJsonObject(authText)
  const secretLiterals = [
    ...(envToken.length >= 4 ? [envToken] : []),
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
    authDetail = 'CodeBuddy 配置目录指向了 WorkBuddy 私有目录；Umi 只接受官方独立包 ~/.codebuddy'
  } else if (envToken) {
    authState = 'ready'
    apiKeyConfigured = true
    authDetail = '已配置 CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY（环境变量，不落盘）'
  } else if (authFilePresent) {
    authState = 'unknown'
    accountLoggedIn = true
    authDetail = '检测到 CodeBuddy 本地登录凭据（CodeBuddyExtension auth/*.info，未真跑前不代表可用）'
  } else {
    authState = 'missing'
    authDetail =
      '未检测到 CodeBuddy 登录凭据；请在终端运行 codebuddy 并在登录界面选择中国站/国际站/企业域'
  }

  const hints: string[] = []
  if (workBuddyPath) hints.push('配置根被指向 WorkBuddy 私有目录，请恢复 ~/.codebuddy')
  if (!model) hints.push('未在 settings.json 读到 model，CodeBuddy 将使用自身默认模型')
  if (!authFile && !envToken && !workBuddyPath) {
    hints.push('登录凭据文件由 CodeBuddyExtension auth/*.info 提供；首次登录后重启网关即可识别')
  }
  hints.push('用户 permissions.allow 规则仍按 CodeBuddy 原生规则生效')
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
    valid: !workBuddyPath && !agentScan.unsafeReason,
    ...(workBuddyPath
      ? {
          invalidReason:
            'CodeBuddy 仅接受官方独立包 @tencent-ai/codebuddy-code；配置目录不能指向 WorkBuddy 私有目录'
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
      auth: hashFingerprintValue(authText),
      envToken: hashFingerprintValue(envToken),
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
