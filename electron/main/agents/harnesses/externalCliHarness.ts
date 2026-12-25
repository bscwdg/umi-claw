// electron/main/agents/harnesses/externalCliHarness.ts —— CLI 类 ACP harness 的共享检测/初始化管线
//
// 为什么单独：Qoder CN / TRAE / Cline / CodeBuddy 都直接用官方 CLI 作为 ACP 入口，差别只在
// 「读哪份用户配置、如何判定登录、必须强制哪些安全参数」。把网关 patch、验证记录、失败回滚、
// 密钥脱敏这些必须一致的流程收口在这里，避免四份复制后各自漂移。
// 约束：detect 只做文件/环境快检，绝不 spawn 模型；initialize 才做最小 session/prompt 真跑，
// 且只有拿到 stopReason='end_turn' 的非空回复才写验证记录。

import { isAbsolute, join, resolve } from 'node:path'
import type { CliRunResult } from '../../services/openClawCli'
import { acpxPluginBlockReason, createFindCommand, isWorkBuddyPrivateCommandPath } from '../acp'
import { isSafeAcpCommand, normalizeAcpAgentArgs } from '../acpArgSafety'
import { runHarnessCommand } from './acpProbe'
import {
  buildCliGatewayPatch,
  buildAgentRollbackPatch,
  currentAgentCommandEntry,
  needsCliGatewayPatch
} from './harnessGatewayPatch'
import {
  createHarnessIo,
  expandHomeDir,
  redactedMessage,
  redactedMessageWithSecrets,
  sha256Short
} from './harnessIo'
import {
  parseVerificationStore,
  writeVerificationEntry,
  writeVerificationFailure,
  type VerificationFileShape
} from './verificationStore'
import type { AcpHarnessClient, AcpHarnessClientOptions, AcpHarnessTarget } from './types'
import type { AcpHarnessInitResultView, AcpHarnessStatusView } from '../types'

export interface ExternalCliProfile {
  /** 用户配置/登录目录是否存在（即使配置非法也如实记录） */
  profilePresent: boolean
  model?: string
  provider?: string
  authState: 'ready' | 'missing' | 'unknown'
  authDetail: string
  accountLoggedIn: boolean
  apiKeyConfigured: boolean
  /** false 表示配置根/命令等硬性前置不合法，初始化直接 fail-closed */
  valid: boolean
  invalidReason?: string
  /** 不含密钥原文的指纹材料（可以是凭据内容的单向哈希） */
  fingerprintMaterial: string
  /** 传给探测/状态子进程的目录环境变量（不含密钥） */
  env: Record<string, string | undefined>
  /** 仅在内存里的已知密钥原值，用于错误文本字面量脱敏，绝不落盘/返回 */
  secretLiterals?: string[]
  /** 每次 detect 都展示的附加提示（如订阅资格、自动审批提醒） */
  hint?: string
}

export interface ExternalCliContext {
  dataDir: string
  homeDir: string
  env: (name: string) => string | undefined
  readText: (path: string) => string | null
  fileExists: (path: string) => boolean
  run: (
    command: string,
    args: string[],
    timeoutMs?: number,
    extra?: { env?: Record<string, string | undefined>; cwd?: string }
  ) => Promise<CliRunResult>
  findCommand: (command: string) => string | null
  findAnyCommand: (command: string) => string | null
  platform: NodeJS.Platform
}

export interface ExternalCliSpec {
  id: string
  label: string
  templateVersion: string
  command: string
  args: string[]
  timeoutMs: number
  verifyPrompt: string
  installHint: string
  /** detect/initialize 共用的纯文件/环境快检 */
  readProfile: (ctx: ExternalCliContext, target?: AcpHarnessTarget) => ExternalCliProfile
  /** 初始化前的严格登录/配置校验（可调用只读 status 命令），null 表示通过 */
  verifyAuth?: (
    ctx: ExternalCliContext,
    profile: ExternalCliProfile,
    target: AcpHarnessTarget
  ) => Promise<string | null>
  /** 探针错误判定为登录/认证失败时追加的中文处置提示（重登录指引）；不配置则保持原文 */
  authFailureHint?: string
  /** 成功后的附加说明 */
  successMessage?: (profile: ExternalCliProfile) => string
}

/**
 * 探针错误是否属于「本地登录态失效」类：CLI 在未登录/凭据被服务端拒绝时通常返回
 * ACP error "Authentication required"、401/unauthorized 或 token 失效文案。
 * 只用于给用户追加可操作的重登录指引，失败本身仍 fail-closed 不通过。
 */
export function isAuthFailureReason(reason: string): boolean {
  const text = String(reason ?? '')
  if (!text) return false
  return (
    /authentication required/i.test(text) ||
    /not logged in/i.test(text) ||
    /login required/i.test(text) ||
    /unauthori[sz]ed/i.test(text) ||
    /invalid credentials/i.test(text) ||
    /session expired/i.test(text) ||
    /\b401\b/.test(text) ||
    /\binvalid[ _-]?token\b/i.test(text) ||
    /\b(?:expired|invalid|revoked)[ _-]+(?:(?:access|refresh|auth|bearer|id)[ _-]+)?token\b/i.test(
      text
    ) ||
    /\btoken[ _-]?(?:has )?(?:expired|invalid|revoked)\b/i.test(text) ||
    /(?:access|refresh|auth)[ _-]?token[^.]{0,40}(?:expired|invalid|revoked)/i.test(text) ||
    /(?:登录态已失效|登录已失效|登录已过期|登录过期|凭证已失效|请先登录|未登录)/.test(text)
  )
}

export function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text || !text.trim()) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** 键排序后的规范化 JSON（供语义指纹使用；只做字符串化，不含任何密钥原值落盘逻辑） */
export function canonicalJsonString(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    if (input && typeof input === 'object') {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        out[key] = normalize((input as Record<string, unknown>)[key])
      }
      return out
    }
    return input
  }
  return JSON.stringify(normalize(value))
}

/** Qoder settings 支持 JSONC（注释/尾逗号）：解析前只剥掉字符串之外的注释与尾逗号 */
export function parseJsoncObject(text: string | null): Record<string, unknown> | null {
  if (!text || !text.trim()) return null
  const withoutComments = (() => {
    let out = ''
    let inString = false
    let quote = ''
    let escaped = false
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]
      const next = text[i + 1]
      if (inString) {
        out += ch
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === quote) inString = false
        continue
      }
      if (ch === '"' || ch === "'") {
        inString = true
        quote = ch
        out += ch
        continue
      }
      if (ch === '/' && next === '/') {
        while (i < text.length && text[i] !== '\n') i += 1
        out += '\n'
        continue
      }
      if (ch === '/' && next === '*') {
        i += 2
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
        i += 1
        continue
      }
      out += ch
    }
    return out
  })()
  const withoutTrailingCommas = (() => {
    let out = ''
    let inString = false
    let quote = ''
    let escaped = false
    for (let i = 0; i < withoutComments.length; i += 1) {
      const ch = withoutComments[i]
      if (inString) {
        out += ch
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === quote) inString = false
        continue
      }
      if (ch === '"' || ch === "'") {
        inString = true
        quote = ch
        out += ch
        continue
      }
      if (ch === ',') {
        let j = i + 1
        while (j < withoutComments.length && /\s/.test(withoutComments[j])) j += 1
        if (withoutComments[j] === '}' || withoutComments[j] === ']') continue
      }
      out += ch
    }
    return out
  })()
  try {
    const parsed: unknown = JSON.parse(withoutTrailingCommas)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** 解析 ~ / 相对 dataDir 路径：外部 CLI 配置根统一按真实用户 home 展开 */
export function resolveUserConfigPath(
  raw: string | undefined,
  options: { dataDir: string; homeDir: string; defaultSubdir: string }
): string {
  const value = (raw ?? '').trim()
  if (!value) return resolve(options.homeDir, options.defaultSubdir)
  const expanded = expandHomeDir(value, options.homeDir)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(options.dataDir, expanded)
}

/** 在内存中单向哈希凭据内容/密钥原值，用于指纹（绝不把原值写进 returned profile） */
export function hashFingerprintValue(value: string | null | undefined): string {
  if (!value) return ''
  return sha256Short(value)
}

function emptyProfile(errorMessage: string): ExternalCliProfile {
  return {
    profilePresent: false,
    authState: 'unknown',
    authDetail: errorMessage,
    accountLoggedIn: false,
    apiKeyConfigured: false,
    valid: false,
    invalidReason: errorMessage,
    fingerprintMaterial: 'read-error',
    env: {},
    secretLiterals: []
  }
}

export function createExternalCliHarnessAdapter(
  spec: ExternalCliSpec,
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  const io = createHarnessIo(options)
  const run = options.run ?? runHarnessCommand
  const findCommand =
    options.findCommand ?? createFindCommand({ rejectPath: isWorkBuddyPrivateCommandPath })
  const findAnyCommand = options.findCommand ?? createFindCommand()
  const verificationFailures = new Set<string>()
  const dataDir = () => io.cwd()
  const verificationFile = () => join(dataDir(), 'config', 'acp-harnesses', 'verified.json')
  const ctx: ExternalCliContext = {
    dataDir: dataDir(),
    homeDir: io.homeDir(),
    env: (name) => io.env(name),
    readText: (path) => io.readText(path),
    fileExists: (path) => io.fileExists(path),
    run: (command, args, timeoutMs, extra) => run(command, args, timeoutMs, extra),
    findCommand,
    findAnyCommand,
    platform: process.platform
  }

  const safeProfile = (target?: AcpHarnessTarget): ExternalCliProfile => {
    try {
      return spec.readProfile(ctx, target)
    } catch (error) {
      return emptyProfile(`读取 ${spec.label} 用户配置失败：${redactedMessage(error)}`)
    }
  }

  const readStore = (): VerificationFileShape => {
    try {
      return parseVerificationStore(io.readText(verificationFile()))
    } catch {
      return { version: 2, entries: {}, failures: {} }
    }
  }

  interface CommandResolution {
    installed: boolean
    /** 写入网关 acpx config.agents.<id>.command 的值（未显式配置时优先已解析绝对路径） */
    gatewayCommand: string
    /** 探针实际启动的命令（已解析绝对路径优先） */
    probeCommand: string
    args: string[]
    invalidReason?: string
  }

  const resolveCommand = (target: AcpHarnessTarget): CommandResolution => {
    const logical = target.command.trim() || spec.command
    let validPath = findCommand(logical)
    if (!validPath && target.detectedCommand && target.detectedCommand !== logical) {
      validPath = findCommand(target.detectedCommand)
    }
    const anyPath = validPath ?? findAnyCommand(logical)
    if (
      (validPath && isWorkBuddyPrivateCommandPath(logical, validPath)) ||
      (!validPath && anyPath && isWorkBuddyPrivateCommandPath(logical, anyPath))
    ) {
      return {
        installed: false,
        gatewayCommand: logical,
        probeCommand: logical,
        args: [],
        invalidReason:
          '检测到 WorkBuddy 桌面内置私有 codebuddy CLI；Umi 只接受官方独立包 @tencent-ai/codebuddy-code（codebuddy / cbc），请用应用内一键安装或 npm i -g @tencent-ai/codebuddy-code'
      }
    }
    if (!isSafeAcpCommand(spec.id, logical)) {
      return {
        installed: false,
        gatewayCommand: logical,
        probeCommand: logical,
        args: [],
        invalidReason: `${spec.label} 只接受官方命令 ${spec.command}（当前配置命令：${logical}）`
      }
    }
    const configArgs = target.args.length > 0 ? target.args : spec.args
    const normalized = normalizeAcpAgentArgs(spec.id, configArgs)
    if (normalized && !normalized.ok) {
      return {
        installed: Boolean(validPath) || target.detected,
        gatewayCommand: validPath ?? logical,
        probeCommand: validPath ?? logical,
        args: [],
        invalidReason: normalized.reason ?? 'ACP 启动参数包含跳过审批/自动放行的危险项'
      }
    }
    if (!validPath) {
      if (target.detected || target.configured) {
        return {
          installed: false,
          gatewayCommand: logical,
          probeCommand: logical,
          args: [],
          invalidReason: `无法解析 ${spec.label} 的可执行命令（当前命令 ${logical} 不存在）；请安装该 CLI 或修复命令 PATH`
        }
      }
      return {
        installed: false,
        gatewayCommand: logical,
        probeCommand: logical,
        args: normalized?.args ?? configArgs
      }
    }
    return {
      installed: true,
      gatewayCommand: validPath ?? logical,
      probeCommand: validPath ?? logical,
      args: normalized?.args ?? configArgs
    }
  }

  const fingerprintFor = (
    profile: ExternalCliProfile,
    resolution: CommandResolution
  ): string =>
    sha256Short(
      JSON.stringify({
        kind: `${spec.id}:${spec.templateVersion}`,
        command: resolution.gatewayCommand,
        args: resolution.args,
        profile: profile.fingerprintMaterial,
        env: Object.keys(profile.env)
          .sort()
          .map((key) => `${key}=${profile.env[key] ?? ''}`)
      })
    )

  const gatewayPatchNeeded = (
    target: AcpHarnessTarget,
    resolution: CommandResolution
  ): boolean => {
    if (!options.readOpenClawConfig) return false
    try {
      return needsCliGatewayPatch(
        options.readOpenClawConfig(),
        { command: resolution.gatewayCommand, args: resolution.args },
        target.id
      )
    } catch {
      return true
    }
  }

  const buildStatus = (args: {
    target: AcpHarnessTarget
    profile: ExternalCliProfile
    resolution: CommandResolution
    fingerprint: string
    configApplied: boolean
    acpxBlocked?: string | null
    errorMsg?: string
  }): AcpHarnessStatusView => {
    const { target, profile, resolution, fingerprint, configApplied, acpxBlocked, errorMsg } = args
    const failRec = readStore().failures[target.id] ?? null
    const failBlocked =
      verificationFailures.has(fingerprint) || Boolean(failRec && failRec.fingerprint === fingerprint)
    const record = readStore().entries[target.id] ?? null
    const installed = resolution.installed && !resolution.invalidReason
    const recordMatch = Boolean(record && record.fingerprint === fingerprint && !failBlocked && configApplied)
    const ready = installed && profile.valid && recordMatch
    const secrets = profile.secretLiterals ?? []
    const redact = (value: unknown): string => redactedMessageWithSecrets(value, secrets)

    let hint: string | undefined
    if (!installed) {
      hint = resolution.invalidReason ?? spec.installHint
    } else if (profile.valid === false) {
      hint = profile.invalidReason ?? profile.authDetail
    } else if (profile.authState === 'missing') {
      hint = profile.authDetail
    } else if (acpxBlocked) {
      hint = acpxBlocked
    } else if (failBlocked && failRec) {
      hint = `上次初始化验证未通过：${redact(failRec.reason)}`
    } else if (!configApplied) {
      hint = `${spec.label} 网关启动配置尚未同步，点击「初始化 ${spec.label}」完成同步与真跑验证`
    } else if (!recordMatch) {
      hint = `尚未通过真实对话验证，点击「初始化 ${spec.label}」真跑一句确认`
    }
    const extraHint = profile.hint
    const allHint = [hint, extraHint].filter(Boolean).join('；')
    return {
      id: target.id,
      installed,
      profilePresent: profile.profilePresent,
      initialized: configApplied && profile.valid && !resolution.invalidReason,
      ...(profile.provider ? { provider: profile.provider } : {}),
      ...(profile.model ? { model: profile.model } : {}),
      authState: ready ? 'ready' : profile.authState,
      authDetail: redact(profile.authDetail),
      accountLoggedIn: profile.accountLoggedIn,
      apiKeyConfigured: profile.apiKeyConfigured,
      ready,
      requiresGatewayRestart: true,
      ...(ready && record ? { verifiedAt: record.verifiedAt } : {}),
      ...(errorMsg
        ? { error: redact(errorMsg) }
        : acpxBlocked
          ? { error: redact(acpxBlocked) }
        : profile.valid === false
          ? { error: redact(profile.invalidReason ?? profile.authDetail) }
          : {}),
      ...(allHint ? { hint: redact(allHint) } : {})
    }
  }

  const currentStatus = (
    target: AcpHarnessTarget,
    profileOverride?: ExternalCliProfile,
    errorMsg?: string
  ): { status: AcpHarnessStatusView; fingerprint: string; resolution: CommandResolution; profile: ExternalCliProfile } => {
    const profile = profileOverride ?? safeProfile(target)
    const resolution = resolveCommand(target)
    const fingerprint = fingerprintFor(profile, resolution)
    let acpxBlocked: string | null = null
    if (options.readOpenClawConfig) {
      try {
        acpxBlocked = acpxPluginBlockReason(options.readOpenClawConfig())
      } catch {
        acpxBlocked = '读取 OpenClaw 配置失败，无法确认 acpx 是否会被加载'
      }
    }
    const configApplied =
      resolution.installed &&
      Boolean(profile.valid) &&
      !resolution.invalidReason &&
      !acpxBlocked &&
      !gatewayPatchNeeded(target, resolution)
    const status = buildStatus({
      target,
      profile,
      resolution,
      fingerprint,
      configApplied,
      acpxBlocked,
      ...(errorMsg ? { errorMsg } : {})
    })
    return { status, fingerprint, resolution, profile }
  }

  const detect = async (target: AcpHarnessTarget): Promise<AcpHarnessStatusView | null> => {
    if (target.id !== spec.id) return null
    return currentStatus(target).status
  }

  const initialize = async (
    target: AcpHarnessTarget
  ): Promise<AcpHarnessInitResultView | null> => {
    if (target.id !== spec.id) return null
    const profile = safeProfile(target)
    const resolution = resolveCommand(target)
    const secrets = profile.secretLiterals ?? []
    const redact = (value: unknown): string => redactedMessageWithSecrets(value, secrets)
    const failPrecheck = (message: string): AcpHarnessInitResultView => {
      const safeMsg = redact(message)
      const fingerprint = fingerprintFor(profile, resolution)
      verificationFailures.add(fingerprint)
      let persisted = false
      try {
        writeVerificationFailure(io.readText, io.writeText, verificationFile(), target.id, {
          failedAt: io.now(),
          fingerprint,
          reason: safeMsg.slice(0, 240)
        })
        persisted = true
      } catch {
        /* 落盘失败时本实例内存失败集合仍兜底 */
      }
      const { status } = currentStatus(target, profile, safeMsg)
      status.ready = false
      return { status, changed: persisted, ok: false, message: safeMsg }
    }

    if (!resolution.installed || resolution.invalidReason) {
      return failPrecheck(
        resolution.invalidReason ?? `${spec.label} 初始化未完成：未检测到官方 CLI（${spec.command}）`
      )
    }
    if (profile.valid === false) {
      return failPrecheck(
        `${spec.label} 初始化未完成：${profile.invalidReason ?? profile.authDetail}`
      )
    }
    if (profile.authState === 'missing') {
      return failPrecheck(`${spec.label} 初始化未完成：${profile.authDetail}`)
    }
    if (options.readOpenClawConfig) {
      let acpxBlocked: string | null = null
      try {
        acpxBlocked = acpxPluginBlockReason(options.readOpenClawConfig())
      } catch {
        acpxBlocked = '读取 OpenClaw 配置失败，无法确认 acpx 是否会被加载'
      }
      if (acpxBlocked) return failPrecheck(`${spec.label} 初始化未完成：${acpxBlocked}`)
    }
    if (options.checkAcpxPlugin) {
      try {
        const checked = await options.checkAcpxPlugin()
        if (checked.checked && !checked.installed) {
          return failPrecheck(
            `${spec.label} 初始化未完成：acpx 插件未安装，请先点击「应用 ACP 配置」安装 acpx 插件`
          )
        }
      } catch {
        /* 无法核验插件安装态时不阻断外部 CLI 初始化 */
      }
    }
    if (spec.verifyAuth) {
      let authReason: string | null = null
      try {
        authReason = await spec.verifyAuth(ctx, profile, target)
      } catch (error) {
        authReason = `登录状态检测失败（${redactedMessage(error) || '未知错误'}）`
      }
      if (authReason) return failPrecheck(`${spec.label} 初始化未完成：${authReason}`)
    }

    const fullFingerprint = fingerprintFor(profile, resolution)
    const previousProfile = profile
    const previousConfig = options.readOpenClawConfig ? options.readOpenClawConfig() : null
    const previousEntry = previousConfig
      ? currentAgentCommandEntry(previousConfig, target.id)
      : null

    const failExec = async (
      message: string,
      opts?: { statusError?: string; configChanged?: boolean }
    ): Promise<AcpHarnessInitResultView> => {
      const safeMsg = redact(message)
      const safeErr = opts?.statusError ? redact(opts.statusError) : safeMsg
      verificationFailures.add(fullFingerprint)
      try {
        writeVerificationFailure(io.readText, io.writeText, verificationFile(), target.id, {
          failedAt: io.now(),
          fingerprint: fullFingerprint,
          reason: safeMsg.slice(0, 240)
        })
      } catch {
        /* 落盘失败时本实例内存失败集合仍兜底 */
      }
      let rollbackNote = '（本次未改动网关启动命令项）'
      if (opts?.configChanged && options.patchOpenClawConfig) {
        try {
          await options.patchOpenClawConfig(
            buildAgentRollbackPatch(target.id, previousEntry, previousConfig)
          )
          rollbackNote = '（已回滚网关启动命令项；ACP 启用开关保留）'
        } catch {
          rollbackNote = '，且回滚失败（网关启动命令项已变更未恢复，请检查网关配置）'
        }
      }
      const { status } = currentStatus(target, previousProfile, `${safeErr}${rollbackNote}`)
      status.ready = false
      return { status, changed: true, ok: false, message: `${safeMsg}${rollbackNote}` }
    }

    let configChanged = false
    if (options.patchOpenClawConfig && gatewayPatchNeeded(target, resolution)) {
      try {
        await options.patchOpenClawConfig(
          buildCliGatewayPatch(
            options.readOpenClawConfig ? options.readOpenClawConfig() : null,
            target.id,
            { command: resolution.gatewayCommand, args: resolution.args }
          )
        )
        configChanged = true
      } catch (error) {
        return failExec(
          `${spec.label} 初始化未完成：写入 OpenClaw ACP 配置失败（${redactedMessage(error)}）`
        )
      }
    }

    const probeCwd = join(dataDir(), 'cache', 'acp-probe-workspace')
    try {
      io.ensureSandboxDir(probeCwd)
    } catch {
      /* 目录准备失败时仍由探针给出真实错误 */
    }

    try {
      const res = await io.probe(resolution.probeCommand, resolution.args, probeCwd, spec.timeoutMs, {
        env: profile.env,
        prompt: { text: spec.verifyPrompt }
      })
      const reply = res.promptReply
      const okTurn = reply?.stopReason === 'end_turn' && Boolean(reply.text && reply.text.trim())
      if (!okTurn) {
        const reason = `模型最小对话验证未通过（stopReason=${reply?.stopReason ?? '无返回'}，回复长度 ${reply?.text?.trim().length ?? 0}）`
        return failExec(`${spec.label} 初始化未完成：${reason}`, {
          statusError: reason,
          configChanged
        })
      }

      const afterProfile = safeProfile(target)
      const afterResolution = resolveCommand(target)
      if (
        fingerprintFor(afterProfile, afterResolution) !== fullFingerprint ||
        afterProfile.valid === false
      ) {
        return failExec(
          `${spec.label} 初始化未完成：验证期间用户配置/凭据发生变化，请重新初始化`,
          { configChanged }
        )
      }

      writeVerificationEntry(io.readText, io.writeText, verificationFile(), target.id, {
        verifiedAt: io.now(),
        fingerprint: fullFingerprint,
        ...(previousProfile.model ? { model: previousProfile.model } : {}),
        stopReason: 'end_turn'
      })
      verificationFailures.delete(fullFingerprint)
      const { status, profile: freshProfile } = currentStatus(target)
      if (!status.ready) {
        return failExec(
          `${spec.label} 初始化未完成：验证后状态核对未就绪（网关配置或启动参数未同步）`,
          { configChanged }
        )
      }
      const record = readStore().entries[target.id] ?? null
      const hadMatchingRecord = Boolean(record && record.fingerprint === fullFingerprint)
      const modelText = freshProfile.model ? `（模型：${freshProfile.model}）` : ''
      return {
        status,
        changed: configChanged || !hadMatchingRecord,
        ok: true,
        message: `${spec.label} 已接通并通过真实对话验证${modelText}${spec.successMessage ? `；${spec.successMessage(freshProfile)}` : ''}`
      }
    } catch (error) {
      const reason = redactedMessageWithSecrets(error, secrets) || '探针执行失败'
      const authHint =
        spec.authFailureHint && isAuthFailureReason(reason) ? `；${spec.authFailureHint}` : ''
      // 重登录指引放在失败原因前：失败记录会按 240 字截断，放尾部会被超长 reason 截掉。
      return failExec(`${spec.label} 初始化未完成：真实对话验证失败${authHint}（${reason}）`, {
        statusError: `${reason}${authHint}`,
        configChanged
      })
    }
  }

  return { detect, initialize }
}
