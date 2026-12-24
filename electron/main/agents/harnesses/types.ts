// electron/main/agents/harnesses/types.ts —— 外部 ACP harness 适配器共享类型与依赖注入接口
//
// 为什么单独：各 harness（DSH / Claude / Codex / Qoder 等）与组合器共享同一组目标/返回/注入参数形状，
// 拆到独立类型文件避免循环引用。类型为纯声明，无运行时副作用。
import type { CliRunResult } from '../../services/openClawCli'
import type { AcpHarnessInitResultView, AcpHarnessStatusView } from '../types'

export interface AcpHarnessTarget {
  id: string
  command: string
  args: string[]
  detected: boolean
  /** 网关 acpx config.agents.<id> 是否已有显式 custom 命令（用户自定义命令要原样保留） */
  configured?: boolean
  /** 目录检测到的命令名（configured 命令失效时用于重新解析官方命令路径） */
  detectedCommand?: string
  /** 目录/配置解析到的命令绝对路径（供版本识别等只读检查，不写日志） */
  resolvedCommand?: string
  /** acpx 运行时 DSH 的 invocation cwd（agent workspace），用于读 <cwd>/.env 与探针 cwd */
  workspace?: string
}

export interface AcpHarnessClient {
  detect(target: AcpHarnessTarget): Promise<AcpHarnessStatusView | null>
  initialize(target: AcpHarnessTarget): Promise<AcpHarnessInitResultView | null>
}

export interface AcpPromptReply {
  stopReason: string | null
  text: string
}

export interface AcpProbeExtraOptions {
  /** 追加覆盖到子进程环境变量的键值（undefined 值忽略不覆盖；绝不写入文件） */
  env?: Record<string, string | undefined>
  /** 指定后在 session/new 上执行最小 session/prompt 验证；服务端权限请求一律回 cancelled */
  prompt?: { text: string }
}

export interface AcpProbeResult {
  agentInfo: { name?: string; version?: string }
  authMethods: string[]
  current: { provider: string; model: string } | null
  models: Array<{ provider: string; model: string }>
  /** 仅在传入 extra.prompt 时返回，保证旧调用方返回形状逐字段不变 */
  promptReply?: AcpPromptReply
}

export interface AcpHarnessClientOptions {
  commandExists?: (command: string) => boolean
  findCommand?: (command: string) => string | null
  run?: (
    command: string,
    args: string[],
    timeoutMs?: number,
    extra?: { env?: Record<string, string | undefined>; cwd?: string }
  ) => Promise<CliRunResult>
  probe?: (
    command: string,
    args: string[],
    cwd: string,
    timeoutMs?: number,
    extra?: AcpProbeExtraOptions
  ) => Promise<AcpProbeResult>
  readText?: (path: string) => string | null
  writeText?: (path: string, content: string) => void
  removeText?: (path: string) => void
  env?: (name: string) => string | undefined
  homeDir?: () => string
  cwd?: () => string
  /** 便携 Node 可执行路径（用于直接拉起预装的 ACP adapter entry .js，不依赖 .cmd/PowerShell） */
  nodePath?: string
  /** 官方 OpenClaw config patch 写入回调（失败抛错；Manager 不直接写 openclaw.json） */
  patchOpenClawConfig?: (patch: Record<string, unknown>) => Promise<void>
  /** 读取当前 openclaw.json 对象（用于判断幂等与回滚） */
  readOpenClawConfig?: () => unknown
  fileExists?: (path: string) => boolean
  /** 创建目录并确保外部 Agent 沙箱子进程可写（Windows 默认设低完整性标签，防 No-Write-Up 拒写/卡死） */
  ensureSandboxDir?: (dirPath: string) => void
  now?: () => number
  /** 测试/显式指定 ACP 适配器入口 .js；string 直接采用，null 视为缺失，undefined 自动从 acpx 依赖树解析 */
  adapterEntry?: string | null
  /** 初始化前确认 acpx 插件包实际已安装；未接线/无法核验时返回 checked:false（不阻断） */
  checkAcpxPlugin?: () => Promise<{ checked: boolean; installed: boolean }>
}
