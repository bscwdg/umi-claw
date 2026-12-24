// electron/main/agents/acp.ts —— 外部 ACP Agent（OpenClaw acpx）的检测与配置计划
//
// 为什么单独：路线 A 统一走 OpenClaw 的 acpx 运行时插件接入本机外部 Agent。这里只做
// 纯逻辑：读配置 → 检测本机命令 → 生成最小 config patch。真正的 CLI 安装/config patch
// 由 service.ts 注入的 runner/applyPatch 负责，便于验收直接打行为。

import { existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { defaultAcpExtraSearchDirs } from '../openClawPaths'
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
  supportsHarness: boolean
  installHint?: string
  note: string
}

// 声明式目录：移除 workbuddy（改用独立 codebuddy）；qoder 直接定位国内版 Qoder CN（不回退国际版 qodercli 别名）；
// 第二梯队候选（gemini/opencode/qwen/kimi/iflow/copilot）用 acpx 内置别名，未安装只展示安装指引绝不写入 config.agents。
export const ACP_EXTERNAL_AGENTS: AcpAgentDefinition[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['claude'],
    supportsHarness: true,
    note: 'acpx 内置 claude 适配器（首次使用由 npx 自动下载）'
  },
  {
    id: 'codex',
    label: 'Codex',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['codex'],
    supportsHarness: true,
    note: 'acpx 内置 codex 适配器（Codex 原生 /codex 路由优先，ACP 作为显式后备）'
  },
  {
    id: 'qoder',
    label: 'Qoder（国内版）',
    mode: 'custom',
    command: 'qoderclicn',
    args: ['--acp'],
    detect: ['qoderclicn', 'qodercn'],
    supportsHarness: false,
    installHint: '安装国内版 Qoder CLI：https://qoder.com.cn/install.ps1 ；安装后运行 qoderclicn login 登录',
    note: '国内版 Qoder CLI（qoderclicn / qodercn），配置根 ~/.qoder-cn 与国际版隔离；不用 acpx 内置 qoder（国际版 qodercli）别名'
  },
  {
    id: 'trae',
    label: 'TRAE CLI（国内版）',
    mode: 'custom',
    command: 'traecli',
    args: ['acp', 'serve'],
    detect: ['traecli'],
    supportsHarness: false,
    installHint: '官方安装：irm https://trae.cn/trae-cli/install_v2.ps1 | iex ；装后运行 traecli 进入 TUI 用 /login 登录（traecli login status 查状态）',
    note: '国内版 TRAE CLI 2.0（命令为 traecli 而非 trae）；需个人 Lite/Pro/Pro+/Ultra 订阅或企业版资格；权限保持默认（不加 auto）'
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    mode: 'custom',
    command: 'dsh',
    args: ['--profile', 'acp'],
    detect: ['dsh'],
    supportsHarness: true,
    note: '需本机安装可执行 dsh 并支持 --profile acp（或改用独立 ACP 适配器命令）'
  },
  {
    id: 'cline',
    label: 'Cline',
    mode: 'custom',
    command: 'cline',
    args: ['--acp'],
    detect: ['cline'],
    supportsHarness: false,
    installHint: 'npm i -g cline ；安装后先按 cline 指引完成模型配置',
    note: '需本机 Cline CLI 支持 --acp 并已完成模型认证配置'
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    mode: 'custom',
    command: 'codebuddy',
    args: ['--acp'],
    detect: ['codebuddy', 'cbc'],
    supportsHarness: false,
    installHint: 'npm i -g @tencent-ai/codebuddy-code （官方独立 CodeBuddy Code，非 WorkBuddy 桌面内置精简包）',
    note: '官方独立 CodeBuddy Code CLI（codebuddy 或 cbc）；不使用 WorkBuddy 桌面应用内置的私有精简 CLI'
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['gemini'],
    supportsHarness: false,
    installHint: 'npm i -g @google/gemini-cli',
    note: 'acpx 内置 gemini 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['opencode'],
    supportsHarness: false,
    installHint: 'npm i -g opencode-ai',
    note: 'acpx 内置 opencode 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['qwen'],
    supportsHarness: false,
    installHint: 'npm i -g @qwen-code/qwen-code',
    note: 'acpx 内置 qwen 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['kimi'],
    supportsHarness: false,
    installHint: '安装支持 kimi acp 的官方 Kimi Code CLI',
    note: 'acpx 内置 kimi 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['iflow'],
    supportsHarness: false,
    installHint: '安装官方 iFlow CLI（acpx 内置别名处理 ACP 启动参数）',
    note: 'acpx 内置 iflow 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['copilot'],
    supportsHarness: false,
    installHint: 'npm i -g @github/copilot',
    note: 'acpx 内置 copilot 别名；未安装时仅展示指引，不写入配置'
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

export function createCommandExists(options?: {
  pathEnv?: string
  extraDirs?: string[]
}): (command: string) => boolean {
  const searchPath = [
    options?.pathEnv ?? process.env.PATH ?? '',
    ...(options?.extraDirs ?? defaultAcpExtraSearchDirs(process.env))
  ]
    .filter(Boolean)
    .join(delimiter)
  return (command) => Boolean(findExecutableOnPath(command, searchPath))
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
    if (definition.mode === 'builtin') {
      // 若网关已给 builtin Agent（如 claude/codex）配置了自定义覆盖命令（如 Umi launcher），如实展示已配置命令，
      // 不误导成「acpx 内置别名」；buildAcpConfigPatch 对该 command/args 原样回写，幂等无副作用。
      const overrideCommand = asString(current?.command)
      if (overrideCommand) {
        const overrideArgs = Array.isArray(current?.args)
          ? current.args.filter((item): item is string => typeof item === 'string')
          : []
        return {
          id: definition.id,
          label: definition.label,
          mode: 'custom',
          command: overrideCommand,
          args: overrideArgs,
          detected: Boolean(detectedCommand),
          ...(detectedCommand ? { detectedCommand } : {}),
          configured: true,
          allowed,
          supportsHarness: definition.supportsHarness,
          ...(definition.installHint ? { installHint: definition.installHint } : {}),
          note: definition.note
        }
      }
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
        supportsHarness: definition.supportsHarness,
        ...(definition.installHint ? { installHint: definition.installHint } : {}),
        note: definition.note
      }
    }
    const configuredCommand = asString(current?.command)
    const command = configuredCommand ?? detectedCommand ?? definition.command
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
      supportsHarness: definition.supportsHarness,
      ...(definition.installHint ? { installHint: definition.installHint } : {}),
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
    probeAgent: asString(flags.acpxConfig.probeAgent) ?? '',
    agents
  }
}

/** 生成最小 RFC 7396 patch：打开 ACP/acpx、补齐已检测/已配置自定义适配器与 allow 白名单 */
export function buildAcpConfigPatch(
  config: unknown,
  status: AcpStatusView
): Record<string, unknown> {
  const flags = readPluginFlags(config)
  const acp = asRecord(flags.root.acp) ?? {}
  const agents: Record<string, unknown> = {}
  for (const agent of status.agents) {
    if (agent.mode !== 'custom' || !agent.command) continue
    // 没写进配置且本机也没检测到命令的 custom Agent 不写假配置
    if (!agent.configured && !agent.detected) continue
    agents[agent.id] = { command: agent.command, args: agent.args }
  }
  // 只清理 Umi 历史误写的旧 workbuddy（签名完全匹配 codebuddy --acp 才输出 RFC 7396 null 删除，用户改过的同名项不动）
  const legacyWorkbuddy = asRecord(asRecord(flags.acpxConfig.agents)?.workbuddy)
  if (
    legacyWorkbuddy &&
    asString(legacyWorkbuddy.command) === 'codebuddy' &&
    Array.isArray(legacyWorkbuddy.args) &&
    legacyWorkbuddy.args.length === 1 &&
    legacyWorkbuddy.args[0] === '--acp'
  ) {
    agents.workbuddy = null
  }
  const allowed = Array.isArray(acp.allowedAgents)
    ? acp.allowedAgents.filter((item): item is string => typeof item === 'string')
    : []
  const entry: Record<string, unknown> = { enabled: true }
  const acpxConfig: Record<string, unknown> = {}
  if (Object.keys(agents).length) acpxConfig.agents = agents
  // probeAgent 在 acpx 未配置时默认取 allowedAgents[0]，若该首项未安装/未登录，acpx 官方 uiHints 说明会把整个 ACP 后端判 unavailable。
  // 只做纯同步可判定的保守修正（生产 runSetupAcp 传入的就是纯 readAcpStatus，无不可达 harness 分支）：
  // 仅当用户非空 allowedAgents 首项命令在本机未检测到、而白名单内还有其它已检测 Agent 时，写 probeAgent 为白名单内首个已检测 id；
  // 首项已检测 / 全未检测 / allowedAgents 为空（默认走本地预装 codex）均不写 probeAgent。显式配置绝不覆盖。
  if (!asString(flags.acpxConfig.probeAgent) && allowed.length > 0) {
    const firstLower = (allowed[0] ?? '').trim().toLowerCase()
    const firstAllowedDetected = status.agents.some(
      (agent) => agent.id.toLowerCase() === firstLower && agent.detected
    )
    if (!firstAllowedDetected) {
      const lowerSet = new Set(allowed.map((item) => item.trim().toLowerCase()))
      const candidate = status.agents.find(
        (agent) => agent.detected && lowerSet.has(agent.id.toLowerCase())
      )
      if (candidate) acpxConfig.probeAgent = candidate.id
    }
  }
  if (Object.keys(acpxConfig).length) entry.config = acpxConfig
  const pluginsPatch: Record<string, unknown> = { entries: { acpx: entry } }
  const allow = Array.isArray(flags.plugins.allow)
    ? flags.plugins.allow.filter((item): item is string => typeof item === 'string')
    : []
  if (allow.length > 0 && !allow.some((item) => item.trim().toLowerCase() === 'acpx')) {
    pluginsPatch.allow = [...allow, 'acpx']
  }
  const acpPatch: Record<string, unknown> = { enabled: true, backend: 'acpx' }
  if (allowed.length > 0) {
    const lower = new Set(allowed.map((item) => item.trim().toLowerCase()))
    const missing = status.agents
      .filter((agent) => agent.detected && !lower.has(agent.id.toLowerCase()))
      .map((agent) => agent.id)
    if (missing.length) acpPatch.allowedAgents = [...allowed, ...missing]
  }
  return {
    acp: acpPatch,
    plugins: pluginsPatch
  }
}
