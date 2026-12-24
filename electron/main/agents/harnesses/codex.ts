// electron/main/agents/harnesses/codex.ts —— Codex ACP harness 适配器（隔离 CODEX_HOME + token 只走 env + 真人审批模式）
//
// 为什么单独：用户 Codex 源配置使用 experimental_bearer_token 或 env_key 配 Ark Coding Plan，
// 且源 config.toml 带桌面 notify/mcp_servers/plugins，不能直接甩给无头 ACP 或让 OpenClaw 默认 codex-home 漏 token。
// 方案：Umi 生成干净隔离 config.toml（只有非密钥字段 + env_key 名）+ 自包含 launcher（运行时现场从源 config.toml
// 读 token 注入子进程 env，固定 INITIAL_AGENT_MODE='read-only' 真人审批，再覆盖 CODEX_HOME 启动预装 codex-acp）。
// 探针与网关 config.agents.codex 使用同一个 launcher，保证「探针验证通过的启动方式」就是运行时实际使用的方式。
// 就绪状态：验证记录 + 配置/网关 entry 一致性 + 持久化失败记录共同判定（重启/换实例也不会因旧记录假报就绪）。

import { isAbsolute, join, resolve } from 'node:path'
import { createHarnessIo, expandHomeDir, redactedMessage, redactedMessageWithSecrets, sha256Short } from './harnessIo'
import { buildCodexIsolatedPlan, type CodexIsolatedPlan } from './codexConfig'
import { buildCodexLauncherScript, CODEX_LAUNCHER_TEMPLATE_VERSION } from './codexLauncherTemplate'
import { defaultResolveAdapterForDataDir } from './adapterPaths'
import { parseVerificationStore, writeVerificationEntry, writeVerificationFailure, type VerificationFileShape } from './verificationStore'
import {
  buildCodexGatewayConfigPatch,
  currentAgentCommandEntry,
  needsCodexGatewayPatch
} from './harnessGatewayPatch'
import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import type { AcpHarnessInitResultView, AcpHarnessStatusView } from '../types'

export { buildCodexGatewayConfigPatch } from './harnessGatewayPatch'

const CODEX_ADAPTER_PACKAGE = '@agentclientprotocol/codex-acp'
const CODEX_ADAPTER_BIN = 'codex-acp'
const CODEX_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

interface CodexPaths {
  sourceHome: string
  sourceConfigPath: string
  isolatedHome: string
  isolatedConfigPath: string
  launcherPath: string
}

export function createCodexAcpHarnessAdapter(options: AcpHarnessClientOptions = {}): AcpHarnessClient {
  const io = createHarnessIo(options)
  const verificationFailures = new Set<string>()
  const dataDir = () => io.cwd()
  const verificationFile = () => join(dataDir(), 'config', 'acp-harnesses', 'verified.json')

  const pathsFor = (): CodexPaths => {
    const rawCodexHome = io.env('CODEX_HOME')?.trim()
    const sourceHome = rawCodexHome
      ? (() => {
          const expanded = expandHomeDir(rawCodexHome, io.homeDir())
          return isAbsolute(expanded) ? resolve(expanded) : resolve(io.cwd(), expanded)
        })()
      : join(io.homeDir(), '.codex')
    const base = join(io.cwd(), 'config', 'acp-harnesses')
    const isolatedHome = join(base, 'codex-home')
    return {
      sourceHome,
      sourceConfigPath: join(sourceHome, 'config.toml'),
      isolatedHome,
      isolatedConfigPath: join(isolatedHome, 'config.toml'),
      launcherPath: join(base, 'codex-launcher.mjs')
    }
  }

  const adapterEntryFor = (): string | null => {
    if (options.adapterEntry !== undefined) return options.adapterEntry
    return defaultResolveAdapterForDataDir(dataDir(), CODEX_ADAPTER_PACKAGE, CODEX_ADAPTER_BIN)
  }

  const workspaceDirFor = (target: { workspace?: string }, paths: CodexPaths): string =>
    target.workspace && target.workspace.trim() ? target.workspace : paths.sourceHome

  const planForWorkspace = (paths: CodexPaths, tomlText: string | null, workspaceDir: string): CodexIsolatedPlan =>
    buildCodexIsolatedPlan({
      tomlText,
      sourceConfigDir: paths.sourceHome,
      workspaceDir,
      envValue: io.env,
      fileExists: io.fileExists
    })

  const launcherTextFor = (plan: CodexIsolatedPlan, adapterEntry: string | null, paths: CodexPaths): string =>
    adapterEntry
      ? buildCodexLauncherScript({
          adapterEntry,
          codexHome: paths.isolatedHome,
          sourceConfigPath: paths.sourceConfigPath,
          providerId: plan.providerId ?? '',
          envKeyName: plan.ok ? plan.envKeyName : ''
        })
      : ''

  const fingerprintFor = (plan: CodexIsolatedPlan, launcherText: string, adapterEntry: string | null): string =>
    sha256Short(
      JSON.stringify({
        kind: CODEX_LAUNCHER_TEMPLATE_VERSION,
        ok: plan.ok,
        material: plan.ok ? plan.fingerprintMaterial : plan.reason,
        adapterEntry,
        launcherHash: sha256Short(launcherText)
      })
    )

  function safeReadText(path: string): string | null {
    try {
      return io.readText(path)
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

  const buildStatus = (args: {
    paths: CodexPaths
    adapterEntry: string | null
    plan: CodexIsolatedPlan
    fingerprint: string
    launcherText: string
    sourceExists: boolean
    errorMsg?: string
  }): AcpHarnessStatusView => {
    const { paths, adapterEntry, plan, fingerprint, launcherText, sourceExists, errorMsg } = args
    const secrets = plan.ok ? [plan.tokenValue] : []
    const installed = Boolean(adapterEntry)
    const launcherOnDisk = safeReadText(paths.launcherPath)
    const currentIsolatedText = safeReadText(paths.isolatedConfigPath)
    const launcherSpec = { command: io.nodePath, args: [paths.launcherPath] }
    let gatewayMatches = true
    if (options.readOpenClawConfig) {
      try {
        gatewayMatches = !needsCodexGatewayPatch(options.readOpenClawConfig(), launcherSpec, 'codex')
      } catch {
        gatewayMatches = false
      }
    }
    const configApplied = Boolean(
      plan.ok &&
        adapterEntry &&
        currentIsolatedText !== null &&
        currentIsolatedText === plan.configToml &&
        launcherOnDisk !== null &&
        launcherOnDisk === launcherText &&
        gatewayMatches
    )
    const store = readStore()
    const record = store.entries.codex ?? null
    const failRec = store.failures.codex ?? null
    const failBlocked =
      verificationFailures.has(fingerprint) || Boolean(failRec && failRec.fingerprint === fingerprint)
    const recordMatch = Boolean(record && record.fingerprint === fingerprint && !failBlocked && configApplied)
    const ready = installed && plan.ok && recordMatch

    let hint: string | undefined
    if (!installed) hint = '未找到 codex-acp 适配器（需先安装并启用 acpx 插件）'
    else if (ready) hint = `已通过最小真实对话验证（模型 ${plan.model ?? '默认'}，只读放行/写与执行走 Umi 审批弹窗）`
    else if (!plan.ok) hint = plan.reason
    else if (failBlocked && failRec) hint = `上次初始化验证未通过：${redactedMessageWithSecrets(failRec.reason, secrets)}`
    else if (!configApplied) hint = 'Codex 隔离配置或启动命令尚未同步，点击「初始化 Codex」完成同步与真跑验证'
    else hint = '尚未通过真实对话验证，点击「初始化 Codex」真跑一句确认'

    return {
      id: 'codex',
      installed,
      profilePresent: sourceExists,
      initialized: configApplied,
      ...(plan.providerId ? { provider: plan.providerId } : {}),
      ...(plan.model ? { model: plan.model } : {}),
      authState: plan.ok ? 'ready' : plan.authMissing ? 'missing' : 'unknown',
      authDetail: plan.ok
        ? `使用用户 config.toml 的 provider ${plan.providerId}（密钥经环境变量注入，不落配置文件；INITIAL_AGENT_MODE=read-only 真人审批）`
        : plan.reason,
      accountLoggedIn: false,
      apiKeyConfigured: plan.ok,
      ready,
      requiresGatewayRestart: true,
      ...(ready && record ? { verifiedAt: record.verifiedAt } : {}),
      ...(errorMsg ? { error: redactedMessageWithSecrets(errorMsg, secrets) } : {}),
      ...(hint && !ready ? { hint } : {})
    }
  }

  const readSourceToml = (paths: CodexPaths): string | null => io.readText(paths.sourceConfigPath)

  const detectCodex = async (target: { id: string; workspace?: string }): Promise<AcpHarnessStatusView | null> => {
    if (target.id !== 'codex') return null
    const paths = pathsFor()
    const adapterEntry = adapterEntryFor()
    const workspaceDir = workspaceDirFor(target, paths)
    try {
      const tomlText = readSourceToml(paths)
      const plan = planForWorkspace(paths, tomlText, workspaceDir)
      const launcherText = launcherTextFor(plan, adapterEntry, paths)
      const fp = fingerprintFor(plan, launcherText, adapterEntry)
      return buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: fp,
        launcherText,
        sourceExists: tomlText !== null
      })
    } catch (error) {
      const plan = planForWorkspace(paths, null, workspaceDir)
      const launcherText = launcherTextFor(plan, adapterEntry, paths)
      return buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: sha256Short('read-error'),
        launcherText,
        sourceExists: false,
        errorMsg: `读取 Codex 配置失败：${redactedMessage(error)}`
      })
    }
  }

  const initializeCodex = async (target: {
    id: string
    workspace?: string
  }): Promise<AcpHarnessInitResultView | null> => {
    if (target.id !== 'codex') return null
    const paths = pathsFor()
    const adapterEntry = adapterEntryFor()
    const workspaceDir = workspaceDirFor(target, paths)

    // 1) 先算合法 plan：前置配置非法/token 缺失都在写盘、patch、spawn 之前 fail-closed（指纹本来就对不上，不写失败记录）
    let tomlText: string | null = null
    try {
      tomlText = readSourceToml(paths)
    } catch (error) {
      const plan = planForWorkspace(paths, null, workspaceDir)
      const launcherText = launcherTextFor(plan, adapterEntry, paths)
      const status = buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: sha256Short('read-fail'),
        launcherText,
        sourceExists: false,
        errorMsg: `读取 Codex config.toml 失败：${redactedMessage(error)}`
      })
      return {
        status,
        changed: false,
        ok: false,
        message: `Codex 初始化未完成：读取源 config.toml 失败（${redactedMessage(error)}）`
      }
    }
    const plan = planForWorkspace(paths, tomlText, workspaceDir)
    const launcherSpec = { command: io.nodePath, args: [paths.launcherPath] }

    if (!plan.ok || !adapterEntry) {
      const reason = !plan.ok ? plan.reason : '未找到 codex-acp 适配器（请先安装/启用 acpx 插件）'
      const launcherText = launcherTextFor(plan, adapterEntry, paths)
      const status = buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: sha256Short('invalid-plan'),
        launcherText,
        sourceExists: tomlText !== null,
        errorMsg: reason
      })
      return { status, changed: false, ok: false, message: `Codex 初始化未完成：${reason}` }
    }

    // 至此 plan.ok && adapterEntry 均成立：以下任何执行失败都持久化失败记录并删除旧成功 entry
    const launcherText = buildCodexLauncherScript({
      adapterEntry,
      codexHome: paths.isolatedHome,
      sourceConfigPath: paths.sourceConfigPath,
      providerId: plan.providerId,
      envKeyName: plan.envKeyName
    })
    const fullFingerprint = fingerprintFor(plan, launcherText, adapterEntry)
    const prevRecord = readStore().entries.codex ?? null

    const failExec = (msg: string, changed: boolean, extraErr?: string): AcpHarnessInitResultView => {
      const safeMsg = redactedMessageWithSecrets(msg, [plan.tokenValue])
      const safeErr = extraErr ? redactedMessageWithSecrets(extraErr, [plan.tokenValue]) : safeMsg
      verificationFailures.add(fullFingerprint)
      try {
        writeVerificationFailure(io.readText, io.writeText, verificationFile(), 'codex', {
          failedAt: io.now(),
          fingerprint: fullFingerprint,
          reason: safeMsg.slice(0, 240)
        })
      } catch {
        /* 落盘失败时内存失败集合兜底 */
      }
      const status = buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: fullFingerprint,
        launcherText,
        sourceExists: true,
        errorMsg: safeErr
      })
      status.ready = false
      return { status, changed, ok: false, message: safeMsg }
    }

    // 2) 先准备沙箱可写的 codex-home（Low IL），再幂等写非密钥文件
    let filesChanged = false
    try {
      io.ensureSandboxDir(paths.isolatedHome)
      if (safeReadText(paths.isolatedConfigPath) !== plan.configToml) {
        io.writeText(paths.isolatedConfigPath, plan.configToml)
        filesChanged = true
      }
      if (safeReadText(paths.launcherPath) !== launcherText) {
        io.writeText(paths.launcherPath, launcherText)
        filesChanged = true
      }
    } catch (error) {
      const reason = `写入隔离配置/启动器失败：${redactedMessage(error)}`
      return failExec(`Codex 初始化未完成：${reason}`, filesChanged, reason)
    }

    // 3) 需要时经官方 patch 更新 agents.codex 指向 launcher（patch 抛错不写盘且记录失败持久化）
    let configChanged = false
    const previousEntry = options.readOpenClawConfig
      ? currentAgentCommandEntry(options.readOpenClawConfig(), 'codex')
      : null
    if (options.patchOpenClawConfig) {
      try {
        const currentConfig = options.readOpenClawConfig ? options.readOpenClawConfig() : null
        if (needsCodexGatewayPatch(currentConfig, launcherSpec, 'codex')) {
          await options.patchOpenClawConfig(buildCodexGatewayConfigPatch(currentConfig, launcherSpec, 'codex'))
          configChanged = true
        }
      } catch (error) {
        const reason = `写入 OpenClaw ACP 配置失败：${redactedMessage(error)}`
        return failExec(`Codex 初始化未完成：${reason}`, filesChanged || configChanged, reason)
      }
    }

    // 回滚：仅回滚 agents.codex 命令项（启用 ACP 的通用开关不回滚——低危且保留 ACP 可用性；注意显式说明）
    const rollback = async (): Promise<boolean> => {
      if (!configChanged || !options.patchOpenClawConfig) return true
      const rollbackPatch = {
        plugins: {
          entries: {
            acpx: {
              config: {
                agents: {
                  codex: previousEntry ? { command: previousEntry.command, args: [...previousEntry.args] } : null
                }
              }
            }
          }
        }
      }
      try {
        await options.patchOpenClawConfig(rollbackPatch)
        return true
      } catch {
        return false
      }
    }

    const failVerify = async (reason: string, reasonDetail: string): Promise<AcpHarnessInitResultView> => {
      const secrets = [plan.tokenValue]
      const safeReason = redactedMessageWithSecrets(reason, secrets)
      const safeDetail = redactedMessageWithSecrets(reasonDetail, secrets)
      verificationFailures.add(fullFingerprint)
      try {
        writeVerificationFailure(io.readText, io.writeText, verificationFile(), 'codex', {
          failedAt: io.now(),
          fingerprint: fullFingerprint,
          reason: safeReason.slice(0, 240)
        })
      } catch {
        /* 内存兜底 */
      }
      const restored = configChanged ? await rollback() : true
      const msg = !configChanged
        ? `Codex 初始化未完成：${safeReason}（本次未改动网关 agents.codex 命令项，无需回滚）`
        : restored
          ? `Codex 初始化未完成：${safeReason}（已回滚 agents.codex 命令项；ACP 启用开关保留）`
          : `Codex 初始化未完成：${safeReason}，且回滚失败（agents.codex 配置已变更未恢复，请检查网关配置）`
      const status = buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: fullFingerprint,
        launcherText,
        sourceExists: true,
        errorMsg: safeDetail || msg
      })
      status.ready = false
      // 失败写入/清理了 verified.json 记录，运行验证结果状态已变化
      return { status, changed: true, ok: false, message: msg }
    }

    try {
      const probeCwd = join(dataDir(), 'cache', 'acp-probe-workspace')
      io.ensureSandboxDir(probeCwd)
      const res = await io.probe(io.nodePath, [paths.launcherPath], probeCwd, CODEX_VERIFY_TIMEOUT_MS, {
        prompt: { text: VERIFY_PROMPT_TEXT }
      })
      const reply = res.promptReply
      const okTurn = reply?.stopReason === 'end_turn' && Boolean(reply.text && reply.text.trim())
      if (!okTurn) {
        const reason = `模型最小对话验证未通过（stopReason=${reply?.stopReason ?? '无返回'}，回复长度 ${reply?.text?.trim().length ?? 0}）`
        return failVerify(reason, reason)
      }

      // 写验证记录前复核配置未在验证期间被改动
      const afterPlan = planForWorkspace(paths, safeReadText(paths.sourceConfigPath), workspaceDir)
      if (fingerprintFor(afterPlan, launcherText, adapterEntry) !== fullFingerprint) {
        return failVerify('验证期间 Codex config.toml 配置发生变化，请重新初始化', '配置在验证期间变化')
      }

      writeVerificationEntry(io.readText, io.writeText, verificationFile(), 'codex', {
        verifiedAt: io.now(),
        fingerprint: fullFingerprint,
        ...(plan.model ? { model: plan.model } : {}),
        stopReason: 'end_turn'
      })
      verificationFailures.delete(fullFingerprint)
      const status = buildStatus({
        paths,
        adapterEntry,
        plan,
        fingerprint: fullFingerprint,
        launcherText,
        sourceExists: true
      })
      if (!status.ready) {
        return failVerify('验证后状态核对未就绪（网关配置或隔离文件未同步）', '验证后状态核对未通过')
      }
      const hadMatchingRecord = Boolean(prevRecord && prevRecord.fingerprint === fullFingerprint)
      return {
        status,
        changed: filesChanged || configChanged || !hadMatchingRecord,
        ok: true,
        message: `Codex 已接通并通过真实对话验证（provider ${plan.providerId}，模型 ${plan.model ?? '默认'}）`
      }
    } catch (error) {
      const reason = `真实对话验证失败（${redactedMessage(error) || '探针异常'}）`
      return failVerify(reason, redactedMessage(error) || reason)
    }
  }

  return {
    detect: detectCodex,
    initialize: initializeCodex
  }
}
