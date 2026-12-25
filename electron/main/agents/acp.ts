// electron/main/agents/acp.ts —— 外部 ACP Agent（OpenClaw acpx）的检测与配置计划
//
// 为什么单独：路线 A 统一走 OpenClaw 的 acpx 运行时插件接入本机外部 Agent。这里只做
// 纯逻辑：读配置 → 检测本机命令 → 生成最小 config patch。真正的 CLI 安装/config patch
// 由 service.ts 注入的 runner/applyPatch 负责，便于验收直接打行为。

import { existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { defaultAcpExtraSearchDirs } from '../openClawPaths'
import {
  ACP_ARG_SAFE_COMMANDS,
  acpCommandIssue,
  isWorkBuddyLauncherArgument,
  normalizeAcpAgentArgs
} from './acpArgSafety'
import { asRecord, asString } from './parse'
import { workBuddyAcpArgs } from './harnesses/workbuddyDesktop'
import type { AcpAgentView, AcpStatusView } from './types'

export { isWorkBuddyPrivateCommandPath } from './harnesses/workBuddyPaths'

export interface AcpAgentDefinition {
  id: string
  label: string
  /** builtin：acpx 内置别名；custom：需要写 agents.<id>.command/args */
  mode: 'builtin' | 'custom'
  command: string | null
  args: string[]
  detect: string[]
  supportsHarness: boolean
  /** 是否支持应用内一键安装（安装目标固定为官方包/官方脚本，不接收任意用户输入） */
  installable: boolean
  installHint?: string
  note: string
}

// 声明式目录：数组顺序就是 Agent 管理页展示顺序（DeepSeek Harness → Kimi → 智谱 GLM，其余保持原序）；
// 旧 workbuddy 假映射已移除；当前独立 workbuddy-desktop 使用 WorkBuddy 桌面版自带私有 CLI（与官方
// codebuddy 分开）；qoder 直接定位国内版 Qoder CN（不回退国际版 qodercli 别名）；
// 第二梯队候选（gemini/opencode/qwen/iflow/copilot）用 acpx 内置别名，未安装只展示安装指引绝不写入 config.agents。
// zhipu 在 acpx 0.26/0.27 没有内置别名、智谱官方 ZCode 也无 ACP 入口，因此走 ACP Registry 的 glm-acp-agent 自定义桥。
export const ACP_EXTERNAL_AGENTS: AcpAgentDefinition[] = [
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    mode: 'custom',
    command: 'dsh',
    args: ['--profile', 'acp'],
    detect: ['dsh'],
    supportsHarness: true,
    installable: false,
    note: '需本机安装可执行 dsh 并支持 --profile acp（或改用独立 ACP 适配器命令）'
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    mode: 'builtin',
    command: null,
    args: ['acp'],
    detect: ['kimi'],
    supportsHarness: true,
    installable: true,
    installHint: '一键安装官方 Kimi Code CLI（code.kimi.com 官方 install.ps1/install.sh，独立二进制，无需 Node.js）；装后运行 kimi login 登录（Windows 需 Git for Windows）',
    note: 'acpx 内置 kimi 别名（kimi acp）；初始化会写入显式 kimi acp 启动项并真跑验证，default_permission_mode 缺省或 manual（Always Ask）才允许，auto/yolo 会被拒绝。Umi 使用的是 Kimi Code CLI，不读取 Kimi 桌面版登录态；桌面版登录后仍需在终端运行一次 kimi login'
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    mode: 'custom',
    command: 'glm-acp-agent',
    args: [],
    detect: ['glm-acp-agent'],
    supportsHarness: false,
    installable: false,
    installHint: 'npm i -g glm-acp-agent；在启动 Umi 的环境中设置 Z_AI_API_KEY（智谱 GLM Coding Plan 密钥）；Umi 网关隔离 HOME，不要依赖 glm-acp-agent --setup 的 ~/.config 凭据',
    note: '智谱官方 ZCode 暂无 ACP 入口；经 ACP Registry 的社区桥 glm-acp-agent 接入 GLM（非智谱官方包），需 Z_AI_API_KEY，不复用 ZCode 登录'
  },
  {
    id: 'claude',
    label: 'Claude Code',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['claude'],
    supportsHarness: true,
    installable: false,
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
    installable: false,
    note: 'acpx 内置 codex 适配器（Codex 原生 /codex 路由优先，ACP 作为显式后备）'
  },
  {
    id: 'qoder',
    label: 'Qoder（国内版）',
    mode: 'custom',
    command: 'qoderclicn',
    args: ['--acp', '--permission-mode', 'default'],
    detect: ['qoderclicn', 'qodercn'],
    supportsHarness: true,
    installable: true,
    installHint: '一键安装国内版 Qoder CLI（官方 npm 包 @qodercn-ai/qoderclicn）；安装后运行 qoderclicn login 登录',
    note: '国内版 Qoder CLI（qoderclicn / qodercn），配置根 ~/.qoder-cn 与国际版隔离；主会话强制 default 审批模式，子代理定义会被扫描（Agent 工具显式 mode 仍属已知边界；用户 allow 规则/hooks 仍按原生规则生效），不用 acpx 内置 qoder（国际版 qodercli）别名'
  },
  {
    id: 'trae',
    label: 'TRAE CLI（国内版）',
    mode: 'custom',
    command: 'traecli',
    args: ['--permission-mode', 'default', 'acp', 'serve'],
    detect: ['traecli'],
    supportsHarness: true,
    installable: true,
    installHint: '一键安装官方 TRAE CLI（trae.cn 官方安装脚本）；装后运行 traecli 进入 TUI 用 /login 登录（traecli login status 查状态）',
    note: '国内版 TRAE CLI 2.0（命令为 traecli 而非 trae）；需个人 Lite/Pro/Pro+/Ultra 订阅或企业版资格；主会话强制 default 权限模式，用户级与主 workspace 的危险 approval/sandbox/default_permissions 会被拒绝初始化（其他 workspace/profile 属已知边界；用户 allow 规则/hooks 仍按原生规则生效）'
  },
  {
    id: 'cline',
    label: 'Cline',
    mode: 'custom',
    command: 'cline',
    args: ['--acp'],
    detect: ['cline'],
    supportsHarness: true,
    installable: true,
    installHint: '一键安装 Cline CLI（官方 npm 包 cline）；安装后先按 cline auth 指引完成模型配置',
    note: '需本机 Cline CLI 支持 --acp 并已完成模型认证配置；不启用 yolo/auto-approve；Cline 2.x 持久化自动审批会被拒绝初始化'
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    mode: 'custom',
    command: 'codebuddy',
    args: ['--acp', '--permission-mode', 'default', '--subagent-permission-mode', 'default'],
    detect: ['codebuddy', 'cbc'],
    supportsHarness: true,
    installable: true,
    installHint: '一键安装官方独立 CodeBuddy Code（npm 包 @tencent-ai/codebuddy-code，非 WorkBuddy 桌面内置精简包）',
    note: '官方独立 CodeBuddy Code CLI（codebuddy 或 cbc），主会话强制 default、子代理 CLI 默认参数为 default（Agent 工具显式 mode 属已知边界；用户 permissions.allow 仍按原生规则生效）；不使用 WorkBuddy 桌面应用内置的私有精简 CLI'
  },
  {
    id: 'workbuddy-desktop',
    label: 'WorkBuddy',
    mode: 'custom',
    command: 'umi-workbuddy',
    args: workBuddyAcpArgs(),
    detect: [],
    supportsHarness: true,
    installable: false,
    installHint:
      '需先安装 WorkBuddy 桌面版 5.x（Umi 不提供 WorkBuddy 一键安装）；检测到后使用桌面版自带私有 CLI，登录需单独使用 CodeBuddy 账号；Umi 只注入 CodeBuddy 登录凭据，不桥接 WorkBuddy 桌面版登录',
    note: '独立于官方 CodeBuddy：使用 WorkBuddy 桌面版自带私有精简 CLI，由 Umi 生成 launcher（Umi 便携 Node）并以 --acp --serve --port 0 启动，会同时开一个仅本机随机端口 HTTP 服务；Umi 只注入 ~/.codebuddy/CodeBuddy 登录凭据，不桥接 WorkBuddy 桌面版登录；也不加载 ~/.workbuddy 下的 WorkBuddy 专属代理等设置'
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['gemini'],
    supportsHarness: false,
    installable: false,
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
    installable: false,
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
    installable: false,
    installHint: 'npm i -g @qwen-code/qwen-code',
    note: 'acpx 内置 qwen 别名；未安装时仅展示指引，不写入配置'
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    mode: 'builtin',
    command: null,
    args: [],
    detect: ['iflow'],
    supportsHarness: false,
    installable: false,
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
    installable: false,
    installHint: 'npm i -g @github/copilot',
    note: 'acpx 内置 copilot 别名；未安装时仅展示指引，不写入配置'
  }
]

/** 命令路径拒绝回调：命中时继续向后查找（用于排除 WorkBuddy 私有目录里的 codebuddy/cbc） */
export type AcpCommandPathReject = (command: string, path: string) => boolean

/** 动态 Agent（如 WorkBuddy 桌面版自带、随安装版本变化的 CLI）由宿主注入的运行时目标 */
export interface AcpDynamicAgent {
  command: string
  args: string[]
  detected: boolean
  detectedCommand?: string
}

/** 在 PATH 中查找可执行命令（Windows 兼容 .exe/.cmd/.bat/.ps1） */
export function findExecutableOnPath(
  command: string,
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
  reject?: AcpCommandPathReject
): string | null {
  if (!command) return null
  const isFile = (path: string): boolean => {
    try {
      return existsSync(path) && statSync(path).isFile()
    } catch {
      return false
    }
  }
  if (isAbsolute(command)) {
    return isFile(command) && !reject?.(command, command) ? command : null
  }
  // Windows 优先真实可执行文件：npm 全局目录通常会同时放无扩展名的 sh 脚本与
  // dsh.cmd / dsh.ps1，先命中无扩展名文件会让后续 spawn 失败。
  const extensions =
    platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']
  for (const rawDir of String(pathEnv ?? '').split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`)
      if (isFile(candidate) && !reject?.(command, candidate)) return candidate
    }
  }
  return null
}

export function createFindCommand(options?: {
  pathEnv?: string
  extraDirs?: string[]
  rejectPath?: AcpCommandPathReject
}): (command: string) => string | null {
  const searchPath = [
    options?.pathEnv ?? process.env.PATH ?? '',
    ...(options?.extraDirs ?? defaultAcpExtraSearchDirs(process.env))
  ]
    .filter(Boolean)
    .join(delimiter)
  return (command) =>
    findExecutableOnPath(command, searchPath, process.platform, options?.rejectPath)
}

export function createCommandExists(options?: {
  pathEnv?: string
  extraDirs?: string[]
  rejectPath?: AcpCommandPathReject
}): (command: string) => boolean {
  const find = createFindCommand(options)
  return (command) => Boolean(find(command))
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

/** 网关当前是否根本不会加载 acpx（系统关闭/deny/allow 白名单）——harness 不能用 patch 修复这些 */
export function acpxPluginBlockReason(config: unknown): string | null {
  const flags = readPluginFlags(config)
  if (!flags.pluginSystemEnabled) return 'OpenClaw 插件系统已被全局关闭，acpx 无法加载'
  if (flags.pluginDenied) return 'acpx 在 plugins.deny 中，网关不会加载它，请先把 acpx 从黑名单移除'
  if (flags.pluginAllowed === false) return 'acpx 不在 plugins.allow 白名单中，请先修复 ACP 配置'
  return null
}

export function readAcpStatus(
  config: unknown,
  commandExists: (command: string) => boolean,
  findCommand?: (command: string) => string | null,
  dynamicAgents: Record<string, AcpDynamicAgent> = {}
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
    const dynamic = dynamicAgents[definition.id]
    const detectedByName = definition.detect.find((command) => commandExists(command))
    const detectedCommand =
      detectedByName ?? (dynamic?.detected ? dynamic.detectedCommand : undefined)
    const detected = Boolean(detectedCommand) || Boolean(dynamic?.detected)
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
          detected,
          ...(detectedCommand ? { detectedCommand } : {}),
          configured: true,
          allowed,
          supportsHarness: definition.supportsHarness,
          installable: definition.installable,
          ...(definition.installHint ? { installHint: definition.installHint } : {}),
          note: definition.note
        }
      }
      return {
        id: definition.id,
        label: definition.label,
        mode: 'builtin',
        command: null,
        args: [...definition.args],
        detected,
        ...(detectedCommand ? { detectedCommand } : {}),
        configured: true,
        allowed,
        supportsHarness: definition.supportsHarness,
        installable: definition.installable,
        ...(definition.installHint ? { installHint: definition.installHint } : {}),
        note: definition.note
      }
    }
    const configuredCommand = asString(current?.command)
    const command =
      configuredCommand ?? (dynamic?.command || detectedCommand) ?? definition.command
    const args = Array.isArray(current?.args)
      ? current.args.filter((item): item is string => typeof item === 'string')
      : dynamic
        ? [...dynamic.args]
        : definition.args
    return {
      id: definition.id,
      label: definition.label,
      mode: 'custom',
      command,
      args,
      detected,
      ...(detectedCommand ? { detectedCommand } : {}),
      configured: Boolean(configuredCommand),
      allowed,
      supportsHarness: definition.supportsHarness,
      installable: definition.installable,
      ...(definition.installHint ? { installHint: definition.installHint } : {}),
      note: definition.note
    }
  })
  const agentsWithSafety = agents.map((agent) => {
    const definition = ACP_EXTERNAL_AGENTS.find((item) => item.id === agent.id)
    const baseArgs = agent.args.length > 0 ? agent.args : (definition?.args ?? agent.args)
    const normalized = normalizeAcpAgentArgs(agent.id, baseArgs)
    const commandIssue = agent.command ? acpCommandIssue(agent.id, agent.command) : null
    const workBuddyMissingLauncher =
      agent.id === 'workbuddy-desktop' &&
      agent.configured &&
      !isWorkBuddyLauncherArgument(agent.args[0] ?? '')
    const commandUnresolved =
      !commandIssue &&
      agent.mode === 'custom' &&
      agent.configured &&
      Boolean(agent.command) &&
      Boolean(ACP_ARG_SAFE_COMMANDS?.[agent.id]) &&
      !commandExists(agent.command as string)
        ? `${agent.id} 配置的命令未在 PATH/已安装目录找到：${agent.command}`
        : null
    const commandWarning = commandIssue ?? commandUnresolved
    const qoderAvailable =
      agent.id !== 'qoder' || agent.detected || (agent.configured && !commandWarning)
    const qoderAllowed =
      allowedAgents.length === 0
        ? qoderAvailable
        : allowedAgents.includes('qoder') && qoderAvailable
    const nextAllowed = agent.id === 'qoder' ? qoderAllowed : agent.allowed
    const agentWithAllowed =
      nextAllowed === agent.allowed ? agent : { ...agent, allowed: nextAllowed }
    const resolvedCandidate =
      (commandUnresolved || commandIssue) && findCommand && agent.detectedCommand
        ? findCommand(agent.detectedCommand)
        : null
    const resolvedCommand =
      resolvedCandidate && !acpCommandIssue(agent.id, resolvedCandidate)
        ? resolvedCandidate
        : undefined
    if (!normalized) {
      return commandWarning
        ? {
            ...agentWithAllowed,
            commandWarning,
            ...(resolvedCommand ? { resolvedCommand } : {})
          }
        : agentWithAllowed
    }
    if (
      normalized.ok &&
      JSON.stringify(normalized.args) === JSON.stringify(agent.args) &&
      !commandWarning &&
      !workBuddyMissingLauncher
    ) {
      return agentWithAllowed
    }
    const argsWarning = normalized.ok
      ? workBuddyMissingLauncher
        ? 'WorkBuddy 已配置参数缺少 Umi 生成的 workbuddy-launcher.mjs，应用 ACP 配置会移除该项'
        : `启动参数未强制 ${
            agent.id === 'codebuddy'
              ? 'default 权限模式/子代理模式'
              : agent.id === 'workbuddy-desktop'
                ? 'WorkBuddy 安全默认（--acp --serve --port 0 --host 127.0.0.1 --acp-transport stdio 与 default 模式）'
                : 'default 权限模式'
          }，应用 ACP 配置会补齐（${normalized.args.join(' ')}）`
      : normalized.reason ?? '启动参数包含跳过审批/配置根覆盖项，应用 ACP 配置会改为安全默认参数'
    return {
      ...agentWithAllowed,
      ...(normalized.ok &&
      JSON.stringify(normalized.args) === JSON.stringify(agent.args) &&
      !workBuddyMissingLauncher
        ? {}
        : { argsWarning }),
      ...(commandWarning ? { commandWarning } : {}),
      ...(resolvedCommand ? { resolvedCommand } : {})
    }
  })
  const backend = asString(acp.backend) ?? ''
  const acpEnabled = acp.enabled === true
  const qoderView = agentsWithSafety.find((agent) => agent.id === 'qoder')
  const qoderUnsafe =
    Boolean(qoderView) &&
    !qoderView?.detected &&
    !(qoderView?.configured && !qoderView?.commandWarning)
  const qoderExclusionPersisted =
    !qoderUnsafe ||
    (allowedAgents.length > 0 && !allowedAgents.includes('qoder'))
  const configuredProbe = asString(flags.acpxConfig.probeAgent)?.trim().toLowerCase()
  const qoderProbeUnsafe = qoderUnsafe && configuredProbe === 'qoder'
  const ready =
    flags.pluginSystemEnabled &&
    !flags.pluginDenied &&
    flags.pluginAllowed !== false &&
    flags.pluginEnabled &&
    acpEnabled &&
    backend === 'acpx' &&
    qoderExclusionPersisted &&
    !qoderProbeUnsafe &&
    // qoder 在无 CN 配置/检测时会被显式排除；zhipu / workbuddy-desktop 是新增可选 Agent，
    // 旧显式 allowedAgents 不含它们时不应把既有 ACP 拖成未就绪。
    agentsWithSafety
      .filter(
        (agent) =>
          agent.id !== 'qoder' && agent.id !== 'zhipu' && agent.id !== 'workbuddy-desktop'
      )
      .every((agent) => agent.allowed) &&
    agentsWithSafety.every((agent) => !agent.argsWarning && !agent.commandWarning)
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
    agents: agentsWithSafety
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
  const excludedUnsafe = new Set<string>()
  for (const agent of status.agents) {
    if (agent.mode !== 'custom' || !agent.command) continue
    // 没写进配置且本机也没检测到命令的 custom Agent 不写假配置
    if (!agent.configured && !agent.detected) continue
    const definition = ACP_EXTERNAL_AGENTS.find((item) => item.id === agent.id)
    const baseArgs = agent.args.length > 0 ? agent.args : (definition?.args ?? agent.args)
    const normalized = normalizeAcpAgentArgs(agent.id, baseArgs)
    const args = normalized
      ? normalized.ok
        ? normalized.args
        : (definition?.args ?? [])
      : agent.args
    const workBuddyMissingLauncher =
      agent.id === 'workbuddy-desktop' &&
      agent.configured &&
      !isWorkBuddyLauncherArgument(agent.args[0] ?? '')
    if (
      agent.id === 'workbuddy-desktop' &&
      ((normalized && !normalized.ok) || workBuddyMissingLauncher)
    ) {
      // WorkBuddy 的 command 是 Umi 便携 Node，args[0] 必须是对应 launcher；normalize 失败时
      // 不能用不含 launcher 的静态默认参数修复，否则会写出一份看似安全但无法启动的配置。
      agents[agent.id] = null
      excludedUnsafe.add(agent.id.toLowerCase())
      continue
    }
    const replacement = agent.resolvedCommand?.trim() || agent.detectedCommand?.trim()
    if (acpCommandIssue(agent.id, agent.command)) {
      // 国际版/WorkBuddy 私有命令或非官方命令：有已检测/已解析的官方命令时改写为它，
      // 否则才用 RFC7396 null 删除，避免 ACP 回退到 acpx 内置国际版 qoder 别名。
      if (replacement && !acpCommandIssue(agent.id, replacement)) {
        agents[agent.id] = { command: replacement, args }
      } else {
        agents[agent.id] = null
        excludedUnsafe.add(agent.id.toLowerCase())
      }
      continue
    }
    if (agent.commandWarning) {
      // configured 的官方旧路径失效：有新的 detectedCommand 时改写为它，而不是删掉 qoder CN 项
      if (!replacement || acpCommandIssue(agent.id, replacement)) {
        excludedUnsafe.add(agent.id.toLowerCase())
        continue
      }
      agents[agent.id] = { command: replacement, args }
      continue
    }
    agents[agent.id] = { command: agent.command, args }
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
  const qoderAgent = status.agents.find((agent) => agent.id === 'qoder')
  const qoderSafe =
    Boolean(qoderAgent) &&
    (Boolean(qoderAgent?.detected) ||
      Boolean(qoderAgent?.configured && !qoderAgent?.commandWarning))
  if (qoderAgent && !qoderSafe) excludedUnsafe.add('qoder')
  const allowed = Array.isArray(acp.allowedAgents)
    ? acp.allowedAgents.filter((item): item is string => typeof item === 'string')
    : []
  let effectiveAllowed = allowed.filter(
    (item) => !excludedUnsafe.has(item.trim().toLowerCase())
  )
  let disableAcpForUnavailableAllowlist = false
  if (excludedUnsafe.size > 0 && (allowed.length === 0 || effectiveAllowed.length === 0)) {
    if (allowed.length > 0) {
      // 用户显式只允许被排除的 Agent：不能用“空 allowlist = 全允许”反向放大权限
      disableAcpForUnavailableAllowlist = true
      effectiveAllowed = []
    } else {
      effectiveAllowed = ACP_EXTERNAL_AGENTS.map((agent) => agent.id).filter(
        (id) => !excludedUnsafe.has(id.toLowerCase())
      )
    }
  }
  const entry: Record<string, unknown> = { enabled: true }
  const acpxConfig: Record<string, unknown> = {}
  if (Object.keys(agents).length) acpxConfig.agents = agents
  // probeAgent 在 acpx 未配置时默认取 allowedAgents[0]，若该首项未安装/未登录，acpx 官方 uiHints 说明会把整个 ACP 后端判 unavailable。
  // 只做纯同步可判定的保守修正（生产 runSetupAcp 传入的就是纯 readAcpStatus，无不可达 harness 分支）：
  // 仅当用户非空 allowedAgents 首项命令在本机未检测到、而白名单内还有其它已检测 Agent 时，写 probeAgent 为白名单内首个已检测 id；
  // 首项已检测 / 全未检测 / allowedAgents 为空（默认走本地预装 codex）均不写 probeAgent。显式配置绝不覆盖。
  const explicitProbe = asString(flags.acpxConfig.probeAgent)
  if (explicitProbe && excludedUnsafe.has(explicitProbe.trim().toLowerCase())) {
    acpxConfig.probeAgent = null
  }
  if (!disableAcpForUnavailableAllowlist && !explicitProbe && effectiveAllowed.length > 0) {
    const firstLower = (effectiveAllowed[0] ?? '').trim().toLowerCase()
    const firstAllowedDetected = status.agents.some(
      (agent) => agent.id.toLowerCase() === firstLower && agent.detected && !agent.commandWarning
    )
    if (!firstAllowedDetected) {
      const lowerSet = new Set(effectiveAllowed.map((item) => item.trim().toLowerCase()))
      const candidate = status.agents.find(
        (agent) =>
          agent.detected &&
          !agent.commandWarning &&
          agent.id !== 'workbuddy-desktop' &&
          lowerSet.has(agent.id.toLowerCase())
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
  const acpPatch: Record<string, unknown> = {
    enabled: !disableAcpForUnavailableAllowlist,
    backend: 'acpx'
  }
  if (effectiveAllowed.length > 0) {
    const lower = new Set(effectiveAllowed.map((item) => item.trim().toLowerCase()))
    const missing = status.agents
      .filter(
        (agent) =>
          agent.detected &&
          !agent.commandWarning &&
          agent.id !== 'workbuddy-desktop' &&
          !lower.has(agent.id.toLowerCase())
      )
      .map((agent) => agent.id)
    if (missing.length) acpPatch.allowedAgents = [...effectiveAllowed, ...missing]
    else if (
      effectiveAllowed.length !== allowed.length ||
      effectiveAllowed.some((item, index) => item !== allowed[index])
    ) {
      acpPatch.allowedAgents = effectiveAllowed
    }
  }
  return {
    acp: acpPatch,
    plugins: pluginsPatch
  }
}
