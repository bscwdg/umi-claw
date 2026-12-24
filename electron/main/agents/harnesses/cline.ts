// electron/main/agents/harnesses/cline.ts —— Cline CLI ACP harness（~/.cline/data 用户配置 + --acp）
//
// 为什么单独：Cline CLI 按 CLINE_DIR（默认 ~/.cline）/ CLINE_DATA_DIR（默认 <CLINE_DIR>/data）读全局
// provider/model 与 secrets；网关 HOME 被隔离到便携目录，必须由 openClawPaths 钉住 CLINE_DIR，
// 否则网关与宿主会读写两份配置。模型/provider 读用户自己的 providers.json/globalState.json，
// 不写死；启动参数不启用 -y/--yolo/--auto-approve/--auto-approve-all；2.x 持久化自动审批会拒绝初始化，
// 3.x ACP 默认不自动批准（会话内 auto_approve 配置项仍属已知边界）。

import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
import { collectSecretStrings } from './secretScan'
import type { AcpHarnessTarget } from './types'

const CLINE_ARGS = ['--acp']
const CLINE_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'
const CLINE_REQUIRED_SAFE_ACTIONS = [
  'readFiles',
  'readFilesExternally',
  'editFiles',
  'editFilesExternally',
  'executeSafeCommands',
  'executeAllCommands',
  'useBrowser',
  'useMcp'
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function hasAnyNonEmptyString(value: unknown, depth = 0): boolean {
  if (depth > 4) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((item) => hasAnyNonEmptyString(item, depth + 1))
  const record = asRecord(value)
  return record ? Object.values(record).some((item) => hasAnyNonEmptyString(item, depth + 1)) : false
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function hasTruthyBoolean(value: unknown, depth = 0): boolean {
  if (depth > 4) return false
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.some((item) => hasTruthyBoolean(item, depth + 1))
  const record = asRecord(value)
  return record ? Object.values(record).some((item) => hasTruthyBoolean(item, depth + 1)) : false
}

function versionMajor(value: unknown): number | null {
  const match = String(value ?? '').match(/(\d+)\./)
  return match ? Number(match[1]) : null
}

function packageRootFromCommandPath(commandPath: string): string | null {
  const normalized = commandPath.replace(/\\/g, '/')
  const marker = '/node_modules/'
  const index = normalized.lastIndexOf(marker)
  if (index < 0) return null
  const rest = normalized.slice(index + marker.length).split('/')
  if (!rest[0]) return null
  const packageName = rest[0].startsWith('@') ? `${rest[0]}/${rest[1] ?? ''}` : rest[0]
  return `${normalized.slice(0, index + marker.length)}${packageName.replace(/\/$/, '')}`
}

function detectClineMajor(
  ctx: ExternalCliContext,
  target: AcpHarnessTarget | undefined,
  globalState: Record<string, unknown> | null
): number | null {
  const rawCommand = target?.resolvedCommand?.trim() || target?.command?.trim()
  if (rawCommand && /[\\/]/.test(rawCommand)) {
    const candidates = [rawCommand]
    try {
      const real = realpathSync(rawCommand)
      if (real && real !== rawCommand) candidates.push(real)
    } catch {
      /* 测试注入路径/命令未落盘时继续用文本线索 */
    }
    for (const candidate of candidates) {
      const root = packageRootFromCommandPath(candidate)
      if (root) {
        const pkg = parseJsonObject(ctx.readText(join(root, 'package.json')))
        const major = versionMajor(pkg?.version)
        if (major) return major
      }
      const candidateDir = dirname(candidate)
      for (const guessedRoot of [
        join(candidateDir, 'node_modules', 'cline'),
        join(candidateDir, '..', 'lib', 'node_modules', 'cline'),
        join(candidateDir, '..', 'cline')
      ]) {
        const pkg = parseJsonObject(ctx.readText(join(guessedRoot, 'package.json')))
        const major = versionMajor(pkg?.version)
        if (major) return major
      }
      if (/node_modules[\\/]@cline[\\/]cli(?:[\\/]|[.-])/i.test(candidate)) return 3
      if (/\.(exe|bin)$/i.test(candidate)) continue
      const shimText = ctx.readText(candidate)
      if (shimText) {
        const match = shimText.match(
          /([^\s"']*node_modules[\\/](?:@[^\\/\s"']+[\\/])?[^\\/\s"']+)/
        )
        if (match) {
          const expanded = match[1].replace(/%dp0%|%~dp0%|\$basedir/gi, dirname(candidate))
          const shimRoot = packageRootFromCommandPath(expanded)
          if (shimRoot) {
            const pkg = parseJsonObject(ctx.readText(join(shimRoot, 'package.json')))
            const major = versionMajor(pkg?.version)
            if (major) return major
          }
          if (/node_modules[\\/]@cline[\\/]cli(?:[\\/]|[.-])/i.test(match[1])) return 3
        }
      }
    }
  }
  return target?.resolvedCommand?.trim() ? null : versionMajor(globalState?.clineVersion)
}

function readProfile(ctx: ExternalCliContext, target?: AcpHarnessTarget): ExternalCliProfile {
  const clineDir = resolveUserConfigPath(ctx.env('CLINE_DIR'), {
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    defaultSubdir: '.cline'
  })
  const explicitDataDir = ctx.env('CLINE_DATA_DIR')?.trim()
  const dataDir = explicitDataDir
    ? resolveUserConfigPath(explicitDataDir, {
        dataDir: ctx.dataDir,
        homeDir: ctx.homeDir,
        defaultSubdir: '.cline/data'
      })
    : resolve(clineDir, 'data')
  const globalText = ctx.readText(join(dataDir, 'globalState.json'))
  const providersText = ctx.readText(join(dataDir, 'settings', 'providers.json'))
  const secretsText = ctx.readText(join(dataDir, 'secrets.json'))
  const globalState = parseJsonObject(globalText)
  const providers = parseJsonObject(providersText)
  const secrets = parseJsonObject(secretsText)
  const parseError =
    (Boolean(globalText && globalText.trim()) && !globalState) ||
    (Boolean(providersText && providersText.trim()) && !providers) ||
    (Boolean(secretsText && secretsText.trim()) && !secrets)
  const clineMajor = detectClineMajor(ctx, target, globalState)
  const isCline3 = clineMajor !== null && clineMajor >= 3

  const providerId =
    nonEmptyString(providers?.lastUsedProvider) ||
    nonEmptyString(globalState?.actModeApiProvider) ||
    nonEmptyString(globalState?.planModeApiProvider)
  const providerRecord = asRecord(asRecord(asRecord(providers?.providers)?.[providerId ?? ''])?.settings)
  const allowEnvAuth = clineMajor !== null && clineMajor >= 3
  const envProvider = allowEnvAuth ? ctx.env('CLINE_PROVIDER')?.trim() : undefined
  const envModel = allowEnvAuth ? ctx.env('CLINE_MODEL')?.trim() : undefined
  const envApiKey = allowEnvAuth ? (ctx.env('CLINE_API_KEY')?.trim() ?? '') : ''
  const provider = envProvider || providerId || nonEmptyString(providerRecord?.provider)
  const model =
    envModel ||
    nonEmptyString(providerRecord?.model) ||
    nonEmptyString(globalState?.actModeOpenRouterModelId) ||
    nonEmptyString(globalState?.planModeOpenRouterModelId) ||
    nonEmptyString(globalState?.actModeModelId) ||
    nonEmptyString(globalState?.planModeModelId)
  const secretsPresent = hasAnyNonEmptyString(secrets)
  const providerSecrets = collectSecretStrings(providers)
  const globalSecrets = collectSecretStrings(globalState)
  const secretLiterals = [
    ...collectSecretStrings(secrets, { allStrings: true }),
    ...providerSecrets,
    ...globalSecrets,
    ...(envApiKey.length >= 4 ? [envApiKey] : [])
  ]
  const credentialsPresent =
    secretsPresent || providerSecrets.length > 0 || globalSecrets.length > 0 || Boolean(envApiKey)

  const autoApprovalSettings = asRecord(globalState?.autoApprovalSettings)
  const autoApprovalActions = asRecord(autoApprovalSettings?.actions)
  const togglesEnabled =
    globalState?.autoApproveAllToggled === true ||
    globalState?.yoloModeToggled === true ||
    hasTruthyBoolean(autoApprovalActions)
  const actionsExplicitlySafe =
    Boolean(autoApprovalActions) &&
    CLINE_REQUIRED_SAFE_ACTIONS.every((key) => autoApprovalActions?.[key] === false) &&
    !hasTruthyBoolean(autoApprovalActions)
  const autoApprovalIssue = isCline3
    ? undefined
    : togglesEnabled || !actionsExplicitlySafe
      ? 'Cline 2.x 的自动审批会由 ACP 读取全局 autoApprovalSettings.actions/yolo/autoApproveAllToggled（缺省 readFiles/executeSafeCommands/useMcp 为 true）；必须显式关闭全部 actions 且关闭 yolo/autoApproveAllToggled'
      : undefined

  let authState: ExternalCliProfile['authState']
  let authDetail: string
  if (!provider && !model) {
    authState = 'missing'
    authDetail =
      '未读取到 Cline 模型/服务商配置；请先在终端运行 cline auth 或在 Cline 中完成模型配置'
  } else if (credentialsPresent) {
    authState = 'unknown'
    authDetail = `检测到 Cline 配置（provider ${provider ?? '未配置'}，模型 ${model ?? '未配置'}）与凭据（未真跑前不代表可用）`
  } else {
    authState = 'unknown'
    authDetail = `检测到 Cline 配置（provider ${provider ?? '未配置'}，模型 ${model ?? '未配置'}）；凭据可能来自环境/账号存储，未真跑前不代表可用`
  }

  const hints = [
    'Cline CLI 需支持 --acp（2.x 起）；若握手失败请先在终端升级 cline',
    isCline3
      ? 'Cline 3.x ACP 默认不自动批准；会话内 auto_approve 配置项可由 ACP 客户端开启，Umi 未在协议层禁用（已知边界）'
      : 'Cline 2.x 的自动审批（持久化 autoApprovalSettings.actions/yolo/autoApproveAllToggled，或显式 --auto-approve/--yolo）会绕过 ACP 审批；Umi 要求显式关闭全部 actions 并拒绝这些参数'
  ]
  if (autoApprovalIssue) hints.push(autoApprovalIssue)

  return {
    profilePresent: Boolean(globalText || providersText || secretsText),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    authState,
    authDetail,
    accountLoggedIn: false,
    apiKeyConfigured: credentialsPresent,
    valid: !parseError && !autoApprovalIssue,
    ...(parseError
      ? { invalidReason: 'Cline 全局配置 JSON 解析失败（globalState/providers/secrets）' }
      : autoApprovalIssue
        ? { invalidReason: autoApprovalIssue }
        : {}),
    fingerprintMaterial: JSON.stringify({
      clineDir,
      dataDir,
      provider: provider ?? '',
      model: model ?? '',
      envProvider: envProvider ?? '',
      envModel: envModel ?? '',
      envApiKey: hashFingerprintValue(envApiKey),
      clineMajor: clineMajor ?? 2,
      providerSettings: hashFingerprintValue(canonicalJsonString(providerRecord ?? {})),
      globalModelState: hashFingerprintValue(
        canonicalJsonString({
          actModeApiProvider: globalState?.actModeApiProvider ?? null,
          planModeApiProvider: globalState?.planModeApiProvider ?? null,
          actModeOpenRouterModelId: globalState?.actModeOpenRouterModelId ?? null,
          planModeOpenRouterModelId: globalState?.planModeOpenRouterModelId ?? null,
          actModeModelId: globalState?.actModeModelId ?? null,
          planModeModelId: globalState?.planModeModelId ?? null
        })
      ),
      secrets: hashFingerprintValue(secretsText),
      autoApproval: hashFingerprintValue(
        canonicalJsonString(
          isCline3
            ? { ignoredByCline3Acp: true }
            : {
                enabled: autoApprovalSettings?.enabled ?? null,
                actions: autoApprovalActions ?? null,
                autoApproveAllToggled: globalState?.autoApproveAllToggled ?? null,
                yoloModeToggled: globalState?.yoloModeToggled ?? null
              }
        )
      )
    }),
    env: { CLINE_DIR: clineDir, CLINE_DATA_DIR: dataDir },
    secretLiterals,
    hint: hints.join('；')
  }
}

export function createClineAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'cline',
      label: 'Cline',
      templateVersion: 'v1',
      command: 'cline',
      args: CLINE_ARGS,
      timeoutMs: CLINE_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint: '未检测到 cline；可用应用内一键安装（官方 npm 包 cline）',
      readProfile,
      successMessage: () =>
        '启动参数未启用 --yolo/--auto-approve；Cline 2.x 持久化自动审批需显式关闭（3.x ACP 默认不自动批准）；用户 allow 规则仍按 Cline 原生规则生效'
    },
    options
  )
}
