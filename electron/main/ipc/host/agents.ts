// electron/main/ipc/host/agents.ts —— 多 Agent 管理与协作工作台宿主 IPC
//
// 只做参数校验 + 统一信封；CLI/配置读取在 electron/main/agents/service.ts。
// 不 import electron，可用 fake registrar 直接打行为。

import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { AGENTS_CHAT_EVENTS, AGENTS_IPC } from '../../../shared/agentsIpc'
import { AppError, ERROR_CODES, toErrorEnvelope } from '../../services/errors'
import { isValidWorkboardCardId } from '../../agents/workboard'
import type { AgentsClient } from '../../agents/service'
import type { AgentsChatEvent } from '../../agents/types'
import type { AgentsChatService } from '../../agents/chat'
import type { WorkflowRoute } from '../../services/workflowRoute'
import { withTracedIpc, type HostIpcRegistrar } from './types'
import {
  filterAllowedApiFields,
  getAgentConnectPreset,
  type AgentConnectId
} from '../../agents/agentConnectPresets'
import { buildLoginScript, launchLoginScript } from '../../agents/agentLoginLauncher'
import { findWorkBuddyDesktopInstall, writeWorkBuddyLoginScripts } from '../../agents/harnesses/workbuddyDesktop'
import { writeAgentAuthConfig } from '../../agents/agentConfigWriters'
import { saveManagedAgentEnv } from '../../agents/agentManagedEnv'
import { defaultAcpExtraSearchDirs } from '../../openClawPaths'

/** 接入向导主进程副作用：拉起外部终端、在文件管理器打开目录（由 startup 注入 Electron 实现） */
export interface AgentConnectHost {
  openPath(path: string): Promise<string> | string
  /** 在外部终端打开脚本；返回 shell.openPath 风格错误串，空串/undefined 表示成功 */
  openTerminalScript?(scriptPath: string): Promise<string | void> | string | void
}

export interface AgentsIpcDeps {
  client: AgentsClient
  chat?: AgentsChatService
  workflow?: WorkflowRoute
  connect?: AgentConnectHost
  /** 登录脚本输出目录（通常 <dataDir>/config/agent-login） */
  loginScriptDir?: string
  /** 环境变量型 Agent 密钥存储文件（<dataDir>/config/agent-connect/env.json） */
  managedEnvPath?: string
  /** 数据目录（解析相对环境变量覆盖的配置根） */
  dataDir?: string
  homeDir?: string
  platform?: NodeJS.Platform
  /** 验收注入：WorkBuddy 桌面版自带 Node/CLI 定位（生产走真实磁盘扫描） */
  workBuddyInstall?: () => { nodePath: string; cliPath: string } | null
}

/** 只允许打开用户主目录下的配置目录，挡住 ../ 与绝对路径注入；导出供零依赖验收直测 */
export function resolveSafeConfigDir(homeDir: string, subdir: string): string {
  if (!subdir || subdir.includes('..') || isAbsolute(subdir)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '配置目录不合法')
  }
  const root = resolve(homeDir)
  const target = resolve(root, ...subdir.split('/').filter(Boolean))
  if (target !== root && !target.startsWith(root + sep)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '配置目录越界')
  }
  return target
}

/** 与 harness 一致：用户显式设置配置根环境变量时，向导写/打开的目录必须跟随覆盖 */
const CONFIG_DIR_ENV_BY_SUBDIR: Record<string, string> = {
  '.claude': 'CLAUDE_CONFIG_DIR',
  '.codex': 'CODEX_HOME',
  '.kimi-code': 'KIMI_CODE_HOME',
  '.qoder-cn': 'QODERCN_CONFIG_DIR',
  '.trae': 'TRAE_HOME',
  '.codebuddy': 'CODEBUDDY_CONFIG_DIR',
  '.cline': 'CLINE_DIR',
  '.dsh': 'DSH_HOME'
}

function resolvePresetConfigDir(
  subdir: string,
  homeDir: string,
  dataDir?: string
): string {
  const envName = CONFIG_DIR_ENV_BY_SUBDIR[subdir]
  const raw = envName ? process.env[envName]?.trim() : ''
  if (raw) {
    const expanded =
      raw === '~'
        ? homeDir
        : raw.startsWith('~/') || raw.startsWith('~\\')
          ? join(homeDir, raw.slice(2))
          : raw
    return isAbsolute(expanded) ? resolve(expanded) : resolve(dataDir ?? homeDir, expanded)
  }
  return resolveSafeConfigDir(homeDir, subdir)
}

function asAgentId(value: unknown): AgentConnectId {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
  }
  const id = value.trim()
  if (!getAgentConnectPreset(id)) {
    throw new AppError(ERROR_CODES.NOT_FOUND, '未知的接入向导 Agent')
  }
  return id as AgentConnectId
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data }
}

function fail(error: unknown): { ok: false; error: ReturnType<typeof toErrorEnvelope> } {
  return { ok: false, error: toErrorEnvelope(error) }
}

function sendChatEvent(event: unknown, chatEvent: AgentsChatEvent): void {
  const sender = (
    event as
      | { sender?: { isDestroyed?: () => boolean; send?: (channel: string, payload: unknown) => void } }
      | null
      | undefined
  )?.sender
  if (!sender || typeof sender.send !== 'function' || sender.isDestroyed?.()) return
  const channel =
    chatEvent.kind === 'chunk'
      ? AGENTS_CHAT_EVENTS.chunk
      : chatEvent.kind === 'done'
        ? AGENTS_CHAT_EVENTS.done
        : AGENTS_CHAT_EVENTS.error
  sender.send(channel, chatEvent)
}

export function registerAgentsIpc(ipc: HostIpcRegistrar, deps: AgentsIpcDeps): void {
  ipc = withTracedIpc(ipc)

  ipc.handle(AGENTS_IPC.rosterList, async () => {
    try {
      return ok(await deps.client.listRoster())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardStatus, async () => {
    try {
      return ok(await deps.client.getWorkboardStatus())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardList, async () => {
    try {
      return ok(await deps.client.listWorkboardCards())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardShow, async (_event, cardId: unknown) => {
    try {
      if (typeof cardId !== 'string' || !isValidWorkboardCardId(cardId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务 ID 不合法')
      }
      return ok(await deps.client.getWorkboardCard(cardId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.sessionsList, async () => {
    try {
      return ok(await deps.client.listSessions())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.collaborationSet, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.updateCollaboration(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpEnroll, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.enrollAcpAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.defaultSet, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.setDefaultAgent(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentUpdate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.updateAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentDelete, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.deleteAgent(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.teamCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createTeam(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.channelsGet, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.getAgentChannels(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.channelsSet, async (_event, agentId: unknown, desired: unknown) => {
    try {
      return ok(await deps.client.setAgentChannels(agentId, desired))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardEnable, async () => {
    try {
      return ok(await deps.client.enableWorkboard())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createWorkboardCard(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.chatSend, async (event, payload: unknown) => {
    try {
      const chat = deps.chat
      if (!chat) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '直接对话能力尚未接线')
      return ok(await chat.send(payload, (chatEvent) => sendChatEvent(event, chatEvent)))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.chatCancel, async (_event, payload: unknown) => {
    try {
      const chat = deps.chat
      if (!chat) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '直接对话能力尚未接线')
      const runId =
        payload && typeof payload === 'object'
          ? (payload as { runId?: unknown }).runId
          : undefined
      if (typeof runId !== 'string' || !runId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 runId')
      }
      return ok({ cancelled: chat.cancel(runId.trim()) })
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpStatus, async () => {
    try {
      return ok(await deps.client.getAcpStatus())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpSetup, async () => {
    try {
      return ok(await deps.client.setupAcp())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpHarnessInit, async (_event, agentId: unknown) => {
    try {
      if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      return ok(await deps.client.initializeAcpHarness(agentId.trim()))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpInstall, async (_event, agentId: unknown) => {
    try {
      if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      return ok(await deps.client.installAcpAgent(agentId.trim()))
    } catch (error) {
      return fail(error)
    }
  })

  // 接入向导：一键拉起外部终端登录（命令来自内置白名单，前端只传 agentId）
  ipc.handle(AGENTS_IPC.connectLaunchLogin, async (_event, agentId: unknown) => {
    try {
      const id = asAgentId(agentId)
      const preset = getAgentConnectPreset(id)!
      if (!preset.login) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 Agent 暂不支持登录引导')
      }
      const homeDir = deps.homeDir ?? homedir()
      const rawPlatform = deps.platform ?? process.platform
      const platform = rawPlatform === 'win32' ? 'win32' : rawPlatform === 'darwin' ? 'darwin' : 'linux'
      const outputDir = deps.loginScriptDir ?? join(homeDir, '.umi', 'agent-login')
      let scriptPath: string
      let command = preset.login.command
      let args = preset.login.args
      if (preset.login.mode === 'workbuddy-acp') {
        const install =
          deps.workBuddyInstall?.() ??
          findWorkBuddyDesktopInstall({ env: process.env, platform: rawPlatform, homeDir })
        if (!install) {
          throw new AppError(
            ERROR_CODES.PLUGIN_OPERATION_FAILED,
            '未找到 WorkBuddy 桌面版自带 CLI；请先安装 WorkBuddy 桌面版 5.x'
          )
        }
        const built = writeWorkBuddyLoginScripts({
          outputDir,
          platform,
          homeDir,
          nodePath: install.nodePath,
          cliPath: install.cliPath
        })
        scriptPath = built.scriptPath
        command = 'WorkBuddy 私有 CLI'
        args = ['--acp', 'authenticate']
      } else {
        const built = buildLoginScript({
          spec: preset.login,
          homeDir,
          outputDir,
          platform,
          fileBase: `login-${id}`,
          extraPathDirs: defaultAcpExtraSearchDirs(process.env),
          unsetEnv: (preset.apiFields ?? [])
            .map((field) => field.envName?.trim())
            .filter((name): name is string => Boolean(name))
        })
        scriptPath = built.scriptPath
      }
      if (!deps.connect) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '外部终端能力未接线')
      }
      let openError: string | void = ''
      if (platform === 'linux') {
        openError = await launchLoginScript({ scriptPath, platform })
      } else if (deps.connect.openTerminalScript) {
        openError = await deps.connect.openTerminalScript(scriptPath)
      } else {
        openError = await deps.connect.openPath(scriptPath)
      }
      if (typeof openError === 'string' && openError.trim()) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `打开登录终端失败：${openError}`)
      }
      return ok({
        agentId: id,
        scriptPath,
        command,
        args,
        followUpHint: preset.login.followUpHint ?? '',
        opened: true
      })
    } catch (error) {
      return fail(error)
    }
  })

  // 接入向导：保存第三方 Key/端点配置（按 agent 白名单过滤字段并保守合并写）
  ipc.handle(AGENTS_IPC.connectSaveAuthConfig, async (_event, payload: unknown) => {
    try {
      const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const id = asAgentId(body.agentId)
      const preset = getAgentConnectPreset(id)!
      const values =
        body.values && typeof body.values === 'object' && !Array.isArray(body.values)
          ? (body.values as Record<string, unknown>)
          : {}
      const clean = filterAllowedApiFields(preset, values)
      if (body.clearSaved !== undefined && typeof body.clearSaved !== 'boolean') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'clearSaved 必须是布尔值')
      }
      const clearSaved = body.clearSaved === true
      if (clearSaved && preset.configKind !== 'managed-env') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '仅环境变量型 Agent 支持清除已保存凭据')
      }
      const homeDir = deps.homeDir ?? homedir()
      const configSubdir = preset.configSubdir ?? preset.login?.configSubdir
      if (!configSubdir && preset.configKind !== 'managed-env') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 Agent 暂不支持应用内写入配置，请按引导手动配置')
      }
      const configDir = configSubdir
        ? resolvePresetConfigDir(configSubdir, homeDir, deps.dataDir)
        : homeDir
      const requireText = (value: string | undefined, label: string) => {
        if (!value || !value.trim()) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `缺少${label}`)
        }
      }

      if (preset.configKind === 'claude-settings-json') {
        requireText(clean.baseUrl, 'Base URL')
        requireText(clean.model, '模型')
        if (!clean.token?.trim() && !clean.apiKey?.trim()) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY 至少填写一项')
        }
        const result = writeAgentAuthConfig({
          kind: 'claude-settings-json',
          configDir,
          baseUrl: clean.baseUrl,
          token: clean.token,
          apiKey: clean.apiKey,
          model: clean.model
        })
        return ok({ ...result, agentId: id })
      }
      if (preset.configKind === 'codex-config-toml') {
        const providerId = (clean.providerId || '').trim()
        if (!providerId || !/^[A-Za-z0-9_-]+$/.test(providerId)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Codex Provider 名称不合法')
        }
        requireText(clean.baseUrl, 'Base URL')
        requireText(clean.model, '模型')
        const apiKey = clean.apiKey?.trim() ?? ''
        const envKey = clean.envKey?.trim() ?? ''
        if (!apiKey && !envKey) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            '密钥值（experimental_bearer_token）或密钥环境变量名（env_key）至少填写一项'
          )
        }
        if (apiKey && envKey) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            '密钥值（experimental_bearer_token）与密钥环境变量名（env_key）只能填写一项'
          )
        }
        // 二选一：apiKey 作为 experimental_bearer_token 行内写入（写前备份、harness 状态/日志脱敏）；
        // envKey 只写变量名；两者互斥，避免 Codex 源配置同时存在两套凭据。
        const result = writeAgentAuthConfig({
          kind: 'codex-config-toml',
          configDir,
          providerId,
          baseUrl: clean.baseUrl,
          model: clean.model,
          ...(envKey ? { envKey } : {}),
          wireApi: clean.wireApi,
          ...(apiKey ? { bearerToken: apiKey } : {})
        })
        return ok({ ...result, agentId: id })
      }
      if (preset.configKind === 'kimi-config-toml') {
        const providerId = (clean.providerId || '').trim()
        if (!providerId || !/^[A-Za-z0-9_-]+$/.test(providerId)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Kimi Provider 名称不合法')
        }
        requireText(clean.baseUrl, 'Base URL')
        requireText(clean.model, '模型')
        requireText(clean.apiKey, 'API Key')
        const providerType = (clean.providerType || 'anthropic').trim().toLowerCase()
        if (
          !['kimi', 'anthropic', 'openai', 'openai_responses', 'google-genai', 'bedrock'].includes(
            providerType
          )
        ) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            'Kimi 接口协议类型只支持 kimi / anthropic / openai / openai_responses / google-genai / bedrock'
          )
        }
        const result = writeAgentAuthConfig({
          kind: 'kimi-config-toml',
          configDir,
          providerId,
          providerType,
          baseUrl: clean.baseUrl,
          model: clean.model,
          ...(clean.apiKey?.trim() ? { apiKey: clean.apiKey.trim() } : {})
        })
        return ok({ ...result, agentId: id })
      }
      if (preset.configKind === 'managed-env') {
        if (!deps.managedEnvPath) {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '托管环境变量存储未接线')
        }
        const updates: Record<string, string> = {}
        if (clearSaved) {
          for (const field of preset.apiFields ?? []) {
            const envName = field.envName?.trim()
            if (envName) updates[envName] = ''
          }
        } else {
          for (const field of preset.apiFields ?? []) {
            const envName = field.envName?.trim()
            if (!envName) continue
            const value = clean[field.field]
            if (field.required && (typeof value !== 'string' || !value.trim())) {
              throw new AppError(ERROR_CODES.VALIDATION_ERROR, `缺少 ${field.label}`)
            }
            if (value === undefined) continue
            updates[envName] = value.trim()
          }
        }
        if (Object.keys(updates).length === 0) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '没有需要保存的环境变量')
        }
        const saved = saveManagedAgentEnv(deps.managedEnvPath, updates)
        // 当前进程立即生效；网关等子进程在下次启动时由 buildOpenClawEnv 从 process.env 继承
        for (const [name, value] of Object.entries(updates)) {
          if (value) process.env[name] = value
          else delete process.env[name]
        }
        return ok({
          ok: true,
          agentId: id,
          configPath: saved.path,
          changedFields: saved.changedEnvNames.map((name) => `env.${name}`)
        })
      }
      // interactive-only：当前只支持登录引导/手动配置，不伪称已保存。
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        '该 Agent 当前请使用登录引导，或打开配置目录按官方格式手动配置'
      )
    } catch (error) {
      return fail(error)
    }
  })

  // 接入向导：在系统文件管理器打开该 Agent 的配置目录
  ipc.handle(AGENTS_IPC.connectOpenConfigDir, async (_event, agentId: unknown) => {
    try {
      const id = asAgentId(agentId)
      const preset = getAgentConnectPreset(id)!
      const subdir = preset.configSubdir ?? preset.login?.configSubdir
      if (!subdir) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 Agent 没有可打开的配置目录')
      }
      const homeDir = deps.homeDir ?? homedir()
      const dir = resolvePresetConfigDir(subdir, homeDir, deps.dataDir)
      if (!deps.connect) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '文件管理器能力未接线')
      }
      const errorMessage = await deps.connect.openPath(dir)
      // shell.openPath 成功时返回 ''，失败时返回错误字符串
      if (typeof errorMessage === 'string' && errorMessage.trim()) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, errorMessage)
      }
      return ok({ agentId: id, dir })
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStart, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      workflow.start()
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStop, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      workflow.stop()
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStatus, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowHistory, async (_event, payload: unknown) => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      return ok(await workflow.history(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.sessionsAbort, async (_event, sessionKey: unknown) => {
    try {
      return ok(await deps.client.abortSession(sessionKey))
    } catch (error) {
      return fail(error)
    }
  })
}
