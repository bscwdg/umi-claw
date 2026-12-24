// electron/main/agents/harnesses/claude.ts —— Claude Code ACP harness 适配器（读用户原生配置 + 模式守卫 launcher）
//
// 为什么单独：用户要求 Claude 走该电脑自己 ~/.claude/settings.json 配好的模型（如 Ark Coding Plan），
// 代码绝不写死模型名/provider/base_url，也不改用户 settings.json。
// 权限安全：Claude 适配器默认继承 settings.permissions.defaultMode，若在其它电脑配了 bypassPermissions/auto 等，
// Claude 会静默放行工具不触发 Umi 弹窗；因此探针与网关 agents.claude 统一走 Umi 生成的守卫 launcher，
// 每次 session/new/load/resume 都在交付会话前强制 session/set_mode('default') 并校验成功，失败则拒绝交付会话。
// 就绪判据：最小 session/prompt 拿到 stopReason='end_turn' 且非空文本，配置规范化指纹落验证记录后才判 ready；
// 任何执行期失败都会删除旧验证 entry 并持久化失败记录（跨实例/跨重启不假报就绪）。

import { isAbsolute, join, resolve } from 'node:path'
import { asRecord } from '../parse'
import { createHarnessIo, expandHomeDir, redactedMessage, redactedMessageWithSecrets, sha256Short } from './harnessIo'
import { parseClaudeSettings, describeClaudeAuth, type ClaudeSettingsSummary } from './claudeSettings'
import { buildClaudeLauncherScript, CLAUDE_LAUNCHER_TEMPLATE_VERSION } from './claudeLauncherTemplate'
import { defaultResolveAdapterForDataDir } from './adapterPaths'
import { parseVerificationStore, writeVerificationEntry, writeVerificationFailure, type VerificationFileShape } from './verificationStore'
import { buildClaudeGatewayPatch, currentAgentCommandEntry, needsClaudeGatewayPatch } from './harnessGatewayPatch'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import type { AcpHarnessInitResultView, AcpHarnessStatusView } from '../types'

const CLAUDE_ADAPTER_PACKAGE = '@agentclientprotocol/claude-agent-acp'
const CLAUDE_ADAPTER_BIN = 'claude-agent-acp'
const CLAUDE_VERIFY_TIMEOUT_MS = 120_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

interface ClaudeInputs {
  claudeDir: string
  settingsText: string | null
  settingsError?: string
  summary: ClaudeSettingsSummary
  settingsCanonical: string
  tokenHashInput: string
  secretLiterals: string[]
  oauthPresent: boolean
  oauthContentHash: string
  envTokenPresent: boolean
  envApiKeyPresent: boolean
}

function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = normalize((v as Record<string, unknown>)[k])
      }
      return out
    }
    return v
  }
  return JSON.stringify(normalize(value))
}

export function createClaudeAcpHarnessAdapter(options: AcpHarnessClientOptions = {}): AcpHarnessClient {
  const io = createHarnessIo(options)
  const verificationFailures = new Set<string>()
  const dataDir = () => io.cwd()
  const verificationFile = () => join(dataDir(), 'config', 'acp-harnesses', 'verified.json')
  const launcherPath = () => join(dataDir(), 'config', 'acp-harnesses', 'claude-agent-acp-umi-launcher.mjs')
  const launcherSpec = () => ({ command: io.nodePath, args: [launcherPath()] })

  const claudeDirFor = (): string => {
    const raw = io.env('CLAUDE_CONFIG_DIR')?.trim()
    if (!raw) return join(io.homeDir(), '.claude')
    const expanded = expandHomeDir(raw, io.homeDir())
    return isAbsolute(expanded) ? resolve(expanded) : resolve(io.cwd(), expanded)
  }

  const adapterEntryFor = (): string | null => {
    if (options.adapterEntry !== undefined) return options.adapterEntry
    return defaultResolveAdapterForDataDir(dataDir(), CLAUDE_ADAPTER_PACKAGE, CLAUDE_ADAPTER_BIN)
  }

  const safeRead = (p: string): string | null => {
    try {
      return io.readText(p)
    } catch {
      return null
    }
  }

  const readStore = (): VerificationFileShape => {
    try {
      return parseVerificationStore(io.readText(verificationFile()))
    } catch {
      return { version: 2, entries: {}, failures: {} }
    }
  }

  const readInputs = (): ClaudeInputs => {
    const claudeDir = claudeDirFor()
    const settingsPath = join(claudeDir, 'settings.json')
    let settingsText: string | null = null
    let settingsError: string | undefined
    try {
      settingsText = io.readText(settingsPath)
    } catch (error) {
      settingsError = `读取 settings.json 失败：${redactedMessage(error)}`
    }
    const summary = parseClaudeSettings(settingsText)
    let parsedSettings: unknown = null
    try {
      if (settingsText) parsedSettings = JSON.parse(settingsText)
    } catch {
      parsedSettings = null
    }
    let oauthPresent = false
    let oauthContentHash = ''
    let oauthTokenA = ''
    let oauthTokenB = ''
    try {
      const cred = io.readText(join(claudeDir, '.credentials.json'))
      if (cred && cred.trim()) {
        // 凭据内容单向哈希进指纹（换账号/凭据刷新使旧验证失效），原值绝不落盘；其中 token 加入内存脱敏字面量集合
        oauthContentHash = sha256Short(cred)
        const parsedCred = asRecord(JSON.parse(cred))
        if (parsedCred) oauthPresent = true
        const oauthRec = asRecord(parsedCred?.claudeAiOauth)
        if (typeof oauthRec?.accessToken === 'string') oauthTokenA = oauthRec.accessToken
        if (typeof oauthRec?.refreshToken === 'string') oauthTokenB = oauthRec.refreshToken
      }
    } catch {
      oauthPresent = false
      oauthContentHash = ''
      oauthTokenA = ''
      oauthTokenB = ''
    }
    let tokenForHash = ''
    const rawEnv = asRecord(asRecord(parsedSettings)?.env) ?? {}
    const t = rawEnv.ANTHROPIC_AUTH_TOKEN
    const k = rawEnv.ANTHROPIC_API_KEY
    if (typeof t === 'string' && t) tokenForHash = t
    else if (typeof k === 'string' && k) tokenForHash = k
    if (!tokenForHash) {
      tokenForHash = io.env('ANTHROPIC_AUTH_TOKEN') || io.env('ANTHROPIC_API_KEY') || ''
    }
    const secretSet = new Set<string>()
    for (const candidate of [t, k, io.env('ANTHROPIC_AUTH_TOKEN'), io.env('ANTHROPIC_API_KEY'), tokenForHash, oauthTokenA, oauthTokenB]) {
      if (typeof candidate === 'string' && candidate.trim().length >= 4) secretSet.add(candidate)
    }
    const secretLiterals = Array.from(secretSet)
    return {
      claudeDir,
      settingsText,
      ...(settingsError ? { settingsError: redactedMessageWithSecrets(settingsError, secretLiterals) } : {}),
      summary,
      // 规范化 JSON（键排序）再取哈希：纯缩进/格式变化不误失效，任何实际字段值变化都失效
      settingsCanonical: canonicalJson(parsedSettings),
      tokenHashInput: tokenForHash,
      secretLiterals,
      oauthPresent,
      oauthContentHash,
      envTokenPresent: Boolean(io.env('ANTHROPIC_AUTH_TOKEN')?.trim()),
      envApiKeyPresent: Boolean(io.env('ANTHROPIC_API_KEY')?.trim())
    }
  }

  const fingerprintFor = (inputs: ClaudeInputs, launcherText: string): string =>
    sha256Short(
      JSON.stringify({
        kind: CLAUDE_LAUNCHER_TEMPLATE_VERSION,
        claudeDir: inputs.claudeDir,
        model: inputs.summary.model ?? '',
        baseUrl: inputs.summary.baseUrl ?? '',
        settingsHash: sha256Short(inputs.settingsCanonical),
        tokenHash: sha256Short(inputs.tokenHashInput),
        oauthHash: inputs.oauthContentHash,
        launcherHash: sha256Short(launcherText)
      })
    )

  const buildStatus = (args: {
    inputs: ClaudeInputs
    adapterEntry: string | null
    launcherText: string
    errorMsg?: string
  }): AcpHarnessStatusView => {
    const { inputs, adapterEntry, launcherText, errorMsg } = args
    const fingerprint = fingerprintFor(inputs, launcherText)
    const auth = describeClaudeAuth({
      tokenPresent: inputs.summary.hasTokenInSettings || inputs.envTokenPresent,
      apiKeyPresent: inputs.summary.hasApiKeyInSettings || inputs.envApiKeyPresent,
      oauthCredentialsPresent: inputs.oauthPresent
    })
    const store = readStore()
    const record = store.entries.claude ?? null
    const failRec = store.failures.claude ?? null
    const failBlocked =
      verificationFailures.has(fingerprint) || Boolean(failRec && failRec.fingerprint === fingerprint)
    const launcherOnDisk = safeRead(launcherPath())
    let gatewayMatches = true
    if (options.readOpenClawConfig) {
      try {
        gatewayMatches = !needsClaudeGatewayPatch(options.readOpenClawConfig(), launcherSpec(), 'claude')
      } catch {
        gatewayMatches = false
      }
    }
    const configApplied = Boolean(launcherText && launcherOnDisk !== null && launcherOnDisk === launcherText && gatewayMatches)
    const recordMatch = Boolean(record && record.fingerprint === fingerprint && !failBlocked && configApplied)
    const installed = Boolean(adapterEntry)
    const ready = installed && !inputs.settingsError && !inputs.summary.parseError && recordMatch

    let hint: string | undefined
    if (!installed) hint = '未找到 claude-agent-acp 适配器（需先安装并启用 acpx 插件）'
    else if (ready) hint = '已通过最小真实对话验证（会话固定 default 审批模式，写/执行走 Umi 审批弹窗）'
    else if (inputs.summary.parseError) hint = inputs.summary.parseError
    else if (!inputs.summary.model) hint = '用户 settings.json 未配置 model / env.ANTHROPIC_MODEL（Umi 不写死模型）'
    else if (auth.authState === 'missing') hint = '未检测到模型凭据，请在 settings.json 的 env 中配置 token / API Key 或登录 Claude'
    else if (failBlocked && failRec) hint = `上次初始化验证未通过：${redactedMessageWithSecrets(failRec.reason, inputs.secretLiterals)}`
    else if (!configApplied) hint = 'Claude 启动守卫尚未同步到网关配置，点击「初始化 Claude Code」完成同步与真跑验证'
    else hint = '尚未通过真实对话验证，点击「初始化 Claude Code」真跑一句确认可用'

    return {
      id: 'claude',
      installed,
      profilePresent: inputs.settingsText !== null,
      initialized: configApplied,
      ...(inputs.summary.baseUrlHost ? { provider: inputs.summary.baseUrlHost } : {}),
      ...(inputs.summary.model ? { model: inputs.summary.model } : {}),
      authState: ready ? 'ready' : auth.authState,
      authDetail: `${auth.authDetail}；会话权限模式锁定为 default（用户 settings.json 中显式配置的 permissions.allow 规则按原生规则生效）`,
      accountLoggedIn: auth.accountLoggedIn,
      apiKeyConfigured: auth.apiKeyConfigured,
      ready,
      requiresGatewayRestart: true,
      ...(ready && record ? { verifiedAt: record.verifiedAt } : {}),
      ...(errorMsg
        ? { error: redactedMessageWithSecrets(errorMsg, inputs.secretLiterals) }
        : inputs.settingsError
          ? { error: inputs.settingsError }
          : {}),
      ...(hint && !ready ? { hint } : {})
    }
  }

  // 前置失败（缺模型/缺凭据/settings 不可读/适配器缺失）：指纹必然不匹配，直接失败返回且不写盘不探针
  const failPrecheck = (message: string, inputs: ClaudeInputs): AcpHarnessInitResultView => {
    const adapterEntry = adapterEntryFor()
    const launcherText = adapterEntry ? buildClaudeLauncherScript({ adapterEntry }) : ''
    const safeMsg = redactedMessageWithSecrets(message, inputs.secretLiterals)
    const status = buildStatus({ inputs, adapterEntry, launcherText, errorMsg: safeMsg })
    status.ready = false
    return { status, changed: false, ok: false, message: safeMsg }
  }

  // 执行期失败（前置通过后的写盘/patch/探针/验证期间配置变更）：持久化失败并删除旧成功记录，跨实例/跨重启均不假报就绪
  const failExec = async (
    message: string,
    launcherText: string,
    opts?: {
      statusError?: string
      previousEntry?: { command: string; args: string[] } | null
      configChanged?: boolean
    }
  ): Promise<AcpHarnessInitResultView> => {
    const inputs = readInputs()
    const safeMsg = redactedMessageWithSecrets(message, inputs.secretLiterals)
    const safeErr = opts?.statusError
      ? redactedMessageWithSecrets(opts.statusError, inputs.secretLiterals)
      : safeMsg
    const fp = fingerprintFor(inputs, launcherText)
    verificationFailures.add(fp)
    try {
      writeVerificationFailure(io.readText, io.writeText, verificationFile(), 'claude', {
        failedAt: io.now(),
        fingerprint: fp,
        reason: safeMsg.slice(0, 240)
      })
    } catch {
      /* 落盘失败时本实例内存失败集合仍兜底 */
    }
    // 与 Codex 对齐：验证失败若本次改过网关 agents.claude 则回滚命令项，并明示回滚结果（回滚失败也如实提示）
    let rollbackNote = '（本次未改动网关 agents.claude 命令项）'
    if (opts?.configChanged && options.patchOpenClawConfig) {
      const prev = opts.previousEntry
      const rollbackPatch = {
        plugins: {
          entries: {
            acpx: {
              config: {
                agents: {
                  claude: prev ? { command: prev.command, args: [...prev.args] } : null
                }
              }
            }
          }
        }
      }
      try {
        await options.patchOpenClawConfig(rollbackPatch)
        rollbackNote = '（已回滚 agents.claude 命令项；ACP 启用开关保留）'
      } catch {
        rollbackNote = '，且回滚失败（agents.claude 配置已变更未恢复，请检查网关配置）'
      }
    }
    const status = buildStatus({
      inputs,
      adapterEntry: adapterEntryFor(),
      launcherText,
      errorMsg: `${safeErr}${rollbackNote}`
    })
    status.ready = false
    return { status, changed: true, ok: false, message: `${safeMsg}${rollbackNote}` }
  }

  const detectClaude = async (target: { id: string }): Promise<AcpHarnessStatusView | null> => {
    if (target.id !== 'claude') return null
    const adapterEntry = adapterEntryFor()
    const launcherText = adapterEntry ? buildClaudeLauncherScript({ adapterEntry }) : ''
    return buildStatus({ inputs: readInputs(), adapterEntry, launcherText })
  }

  const initializeClaude = async (target: { id: string; workspace?: string }): Promise<AcpHarnessInitResultView | null> => {
    if (target.id !== 'claude') return null
    const adapterEntry = adapterEntryFor()
    const inputs = readInputs()
    if (!adapterEntry) {
      return failPrecheck('Claude 初始化未完成：未找到 claude-agent-acp 适配器，请先执行「初始化 ACP」安装 acpx 插件', inputs)
    }
    const launcherText = buildClaudeLauncherScript({ adapterEntry })
    if (inputs.settingsError || inputs.summary.parseError) {
      return failPrecheck(`Claude 初始化未完成：${inputs.settingsError ?? inputs.summary.parseError}`, inputs)
    }
    if (!inputs.summary.model) {
      return failPrecheck('Claude 初始化未完成：settings.json 未配置 model / env.ANTHROPIC_MODEL（Umi 不替你写死模型）', inputs)
    }
    const auth = describeClaudeAuth({
      tokenPresent: inputs.summary.hasTokenInSettings || inputs.envTokenPresent,
      apiKeyPresent: inputs.summary.hasApiKeyInSettings || inputs.envApiKeyPresent,
      oauthCredentialsPresent: inputs.oauthPresent
    })
    if (auth.authState === 'missing') {
      return failPrecheck(`Claude 初始化未完成：${auth.authDetail}`, inputs)
    }

    // 前置已通过 → 以下任何失败均持久化失败记录并清除旧成功项
    let filesChanged = false
    try {
      if (safeRead(launcherPath()) !== launcherText) {
        io.writeText(launcherPath(), launcherText)
        filesChanged = true
      }
    } catch (error) {
      return failExec(`Claude 初始化未完成：写入会话守卫 launcher 失败（${redactedMessage(error)}）`, launcherText)
    }

    let configChanged = false
    let previousEntry: { command: string; args: string[] } | null = null
    if (options.patchOpenClawConfig) {
      try {
        const currentConfig = options.readOpenClawConfig ? options.readOpenClawConfig() : null
        previousEntry = currentAgentCommandEntry(currentConfig, 'claude')
        if (needsClaudeGatewayPatch(currentConfig, launcherSpec(), 'claude')) {
          await options.patchOpenClawConfig(buildClaudeGatewayPatch(currentConfig, launcherSpec(), 'claude'))
          configChanged = true
        }
      } catch (error) {
        return failExec(`Claude 初始化未完成：写入 ACP 启动配置失败（${redactedMessage(error)}）`, launcherText)
      }
    }

    const prevStore = readStore()
    const prevRecord = prevStore.entries.claude ?? null
    const probeCwd = join(dataDir(), 'cache', 'acp-probe-workspace')
    try {
      io.ensureSandboxDir(probeCwd)
    } catch {
      /* 目录准备失败时仍由探针给出真实错误 */
    }
    try {
      const res = await io.probe(io.nodePath, [launcherPath()], probeCwd, CLAUDE_VERIFY_TIMEOUT_MS, {
        env: { CLAUDE_CONFIG_DIR: inputs.claudeDir },
        prompt: { text: VERIFY_PROMPT_TEXT }
      })
      const reply = res.promptReply
      const okTurn = reply?.stopReason === 'end_turn' && Boolean(reply.text && reply.text.trim())
      if (!okTurn) {
        const reason = `模型最小对话验证未通过（stopReason=${reply?.stopReason ?? '无返回'}，回复长度 ${reply?.text?.trim().length ?? 0}）`
        return failExec(`Claude 初始化未完成：${reason}`, launcherText, {
          statusError: reason,
          previousEntry,
          configChanged
        })
      }
      const fingerprint = fingerprintFor(inputs, launcherText)
      // 写入验证记录前先复核探针前后配置指纹：若验证期间用户改了配置，旧指纹记录作废并判本次失败
      const afterInputs = readInputs()
      if (fingerprintFor(afterInputs, launcherText) !== fingerprint) {
        return failExec('Claude 初始化未完成：验证期间 settings.json 配置发生变化，请重新初始化', launcherText, {
          previousEntry,
          configChanged
        })
      }
      writeVerificationEntry(io.readText, io.writeText, verificationFile(), 'claude', {
        verifiedAt: io.now(),
        fingerprint,
        ...(inputs.summary.model ? { model: inputs.summary.model } : {}),
        stopReason: 'end_turn'
      })
      verificationFailures.delete(fingerprint)
      const status = buildStatus({ inputs: readInputs(), adapterEntry, launcherText })
      if (!status.ready) {
        return failExec('Claude 初始化未完成：验证后状态核对未就绪（网关配置可能未同步）', launcherText, {
          previousEntry,
          configChanged
        })
      }
      const hadMatchingRecord = Boolean(prevRecord && prevRecord.fingerprint === fingerprint)
      return {
        status,
        changed: filesChanged || configChanged || !hadMatchingRecord,
        ok: true,
        message: `Claude 已接通并通过真实对话验证（模型：${inputs.summary.model}，会话权限模式：default）`
      }
    } catch (error) {
      const reason = redactedMessage(error) || '探针执行失败'
      return failExec(`Claude 初始化未完成：真实对话验证失败（${reason}）`, launcherText, {
        statusError: reason,
        previousEntry,
        configChanged
      })
    }
  }

  return {
    detect: detectClaude,
    initialize: initializeClaude
  }
}
