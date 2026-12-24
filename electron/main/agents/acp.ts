// electron/main/agents/acp.ts —— 外部 ACP Agent（OpenClaw acpx）的检测与配置计划
//
// 为什么单独：路线 A 统一走 OpenClaw 的 acpx 运行时插件接入本机外部 Agent。这里只做
// 纯逻辑：读配置 → 检测本机命令 → 生成最小 config patch。真正的 CLI 安装/config patch
// 由 service.ts 注入的 runner/applyPatch 负责，便于验收直接打行为。

import { existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { asRecord, asString } from './parse'
import type { AcpAgentView, AcpStatusView } from './types'

export interface AcpAgentDefinition {
  id: string
  label: string
  /** builtin：acpx 内置别名；custom：需要写 agents.<id>.command/args */
  mode: 'builtin' | 'custom'
  command: string | null
  args: string[]
  detect: string[]
  note: string
}

export const ACP_EXTERNAL_AGENTS: AcpAgentDefinition[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['claude'],
    note: 'acpx 内置 claude 适配器（首次使用由 npx 自动下载）'
  },
  {
    id: 'codex',
    label: 'Codex',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['codex'],
    note: 'acpx 内置 codex 适配器（Codex 原生 /codex 路由优先，ACP 作为显式后备）'
  },
  {
    id: 'qoder',
    label: 'Qoder',
    mode: 'builtin',
    command: null,
    args: ['--acp'],
    detect: ['qodercn', 'qodercli', 'qoder', 'qoderclicn'],
    note: '检测到 qodercn 时写入 qodercn --acp；否则使用 acpx 内置 qoder（qodercli --acp）'
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    mode: 'custom',
    command: 'dsh',
    args: ['--profile', 'acp'],
    detect: ['dsh'],
    note: '需本机安装可执行 dsh 并支持 --profile acp（或改用独立 ACP 适配器命令）'
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy / CodeBuddy',
    mode: 'custom',
    command: 'codebuddy',
    args: ['--acp'],
    detect: ['codebuddy'],
    note: '需本机安装 WorkBuddy/CodeBuddy CLI 并提供 codebuddy --acp'
  }
]

/** 在 PATH 中查找可执行命令（Windows 兼容 .exe/.cmd/.bat/.ps1） */
export function findExecutableOnPath(
  command: string,
  pathEnv: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!command) return null
  const isFile = (path: string): boolean => {
    try {
      return existsSync(path) && statSync(path).isFile()
    } catch {
      return false
    }
  }
  if (isAbsolute(command)) return isFile(command) ? command : null
  // Windows 优先真实可执行文件：npm 全局目录通常会同时放无扩展名的 sh 脚本与
  // dsh.cmd / dsh.ps1，先命中无扩展名文件会让后续 spawn 失败。
  const extensions =
    platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']
  for (const rawDir of String(pathEnv ?? '').split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

export function createCommandExists(): (command: string) => boolean {
  return (command) => Boolean(findExecutableOnPath(command, process.env.PATH ?? ''))
}

function readPluginFlags(config: unknown) {
  const root = asRecord(config) ?? {}
  const plugins = asRecord(root.plugins) ?? {}
  const entries = asRecord(plugins.entries) ?? {}
  const entry = asRecord(entries.acpx)
  const allow = Array.isArray(plugins.allow)
    ? plugins.allow
        .map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
        .filter(Boolean)
    : []
  const deny = Array.isArray(plugins.deny)
    ? plugins.deny
        .map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
        .filter(Boolean)
    : []
  return {
    root,
    plugins,
    entry,
    pluginSystemEnabled: plugins.enabled !== false,
    pluginEntryPresent: Boolean(entry),
    pluginEnabled: entry?.enabled === true,
    pluginDenied: deny.includes('acpx'),
    pluginAllowed: allow.length > 0 ? allow.includes('acpx') : null,
    acpxConfig: asRecord(entry?.config) ?? {}
  }
}

export function readAcpStatus(
  config: unknown,
  commandExists: (command: string) => boolean
): AcpStatusView {
  const flags = readPluginFlags(config)
  const acp = asRecord(flags.root.acp) ?? {}
  const allowedAgents = Array.isArray(acp.allowedAgents)
    ? acp.allowedAgents
        .map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
        .filter(Boolean)
    : []
  const configuredAgents = asRecord(flags.acpxConfig.agents) ?? {}
  const agents: AcpAgentView[] = ACP_EXTERNAL_AGENTS.map((definition) => {
    const detectedCommand = definition.detect.find((command) => commandExists(command))
    const allowed =
      allowedAgents.length === 0 || allowedAgents.includes(definition.id.toLowerCase())
    const current = asRecord(configuredAgents[definition.id])
    if (definition.id === 'qoder') {
      const configuredCommand = asString(current?.command)
      // 只对已证实的 qodercn --acp 写自定义命令；其余回退 acpx 内置 qoder（qodercli --acp）
      const qoderCn = commandExists('qodercn')
      const command = configuredCommand ?? (qoderCn ? 'qodercn' : null)
      return {
        id: definition.id,
        label: definition.label,
        mode: command ? 'custom' : 'builtin',
        command,
        args: command ? (Array.isArray(current?.args) ? current.args.map(String) : ['--acp']) : [],
        detected: Boolean(detectedCommand),
        ...(detectedCommand ? { detectedCommand } : {}),
        configured: configuredCommand ? true : !command,
        allowed,
        note: definition.note
      }
    }
    if (definition.mode === 'builtin') {
      return {
        id: definition.id,
        label: definition.label,
        mode: 'builtin',
        command: null,
        args: [],
        detected: Boolean(detectedCommand),
        ...(detectedCommand ? { detectedCommand } : {}),
        configured: true,
        allowed,
        note: definition.note
      }
    }
    const configuredCommand = asString(current?.command)
    const command = configuredCommand ?? definition.command
    const args = Array.isArray(current?.args)
      ? current.args.filter((item): item is string => typeof item === 'string')
      : definition.args
    return {
      id: definition.id,
      label: definition.label,
      mode: 'custom',
      command,
      args,
      detected: Boolean(detectedCommand),
      ...(detectedCommand ? { detectedCommand } : {}),
      configured: Boolean(configuredCommand),
      allowed,
      note: definition.note
    }
  })
  const backend = asString(acp.backend) ?? ''
  const acpEnabled = acp.enabled === true
  const ready =
    flags.pluginSystemEnabled &&
    !flags.pluginDenied &&
    flags.pluginAllowed !== false &&
    flags.pluginEnabled &&
    acpEnabled &&
    backend === 'acpx' &&
    agents.every((agent) => agent.allowed)
  return {
    acpEnabled,
    backend,
    allowedAgents,
    pluginSystemEnabled: flags.pluginSystemEnabled,
    pluginEntryPresent: flags.pluginEntryPresent,
    pluginEnabled: flags.pluginEnabled,
    pluginDenied: flags.pluginDenied,
    pluginAllowed: flags.pluginAllowed,
    ready,
    agents
  }
}

/** 生成最小 RFC 7396 patch：打开 ACP/acpx、补齐自定义适配器与 allow 白名单 */
export function buildAcpConfigPatch(
  config: unknown,
  status: AcpStatusView
): Record<string, unknown> {
  const flags = readPluginFlags(config)
  const acp = asRecord(flags.root.acp) ?? {}
  const agents: Record<string, unknown> = {}
  for (const agent of status.agents) {
    if (!agent.command) continue
    if (agent.mode !== 'custom' && agent.id !== 'qoder') continue
    agents[agent.id] = { command: agent.command, args: agent.args }
  }
  const entry: Record<string, unknown> = { enabled: true }
  const acpxConfig: Record<string, unknown> = {}
  if (Object.keys(agents).length) acpxConfig.agents = agents
  // acpx 健康探测默认取 allowedAgents 第一个，否则 codex；明确改用第一个检测到的外部 Agent
  const probeAgent = status.agents.find((agent) => agent.detected)
  if (probeAgent && !asString(flags.acpxConfig.probeAgent)) {
    acpxConfig.probeAgent = probeAgent.id
  }
  if (Object.keys(acpxConfig).length) entry.config = acpxConfig
  const pluginsPatch: Record<string, unknown> = { entries: { acpx: entry } }
  const allow = Array.isArray(flags.plugins.allow)
    ? flags.plugins.allow.filter((item): item is string => typeof item === 'string')
    : []
  if (allow.length > 0 && !allow.some((item) => item.trim().toLowerCase() === 'acpx')) {
    pluginsPatch.allow = [...allow, 'acpx']
  }
  const allowed = Array.isArray(acp.allowedAgents)
    ? acp.allowedAgents.filter((item): item is string => typeof item === 'string')
    : []
  const acpPatch: Record<string, unknown> = { enabled: true, backend: 'acpx' }
  if (allowed.length > 0) {
    const lower = new Set(allowed.map((item) => item.trim().toLowerCase()))
    const missing = status.agents.map((agent) => agent.id).filter((id) => !lower.has(id.toLowerCase()))
    if (missing.length) acpPatch.allowedAgents = [...allowed, ...missing]
  }
  return {
    acp: acpPatch,
    plugins: pluginsPatch
  }
}
