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
  /** acpx 运行时 DSH 的 invocation cwd（agent workspace），用于读 <cwd>/.env 与探针 cwd */
  workspace?: string
}

export interface AcpHarnessClient {
  detect(target: AcpHarnessTarget): Promise<AcpHarnessStatusView | null>
  initialize(target: AcpHarnessTarget): Promise<AcpHarnessInitResultView | null>
}

export interface AcpProbeResult {
  agentInfo: { name?: string; version?: string }
  authMethods: string[]
  current: { provider: string; model: string } | null
  models: Array<{ provider: string; model: string }>
}

export interface AcpHarnessClientOptions {
  commandExists?: (command: string) => boolean
  findCommand?: (command: string) => string | null
  run?: (command: string, args: string[], timeoutMs?: number) => Promise<CliRunResult>
  probe?: (
    command: string,
    args: string[],
    cwd: string,
    timeoutMs?: number
  ) => Promise<AcpProbeResult>
  readText?: (path: string) => string | null
  writeText?: (path: string, content: string) => void
  removeText?: (path: string) => void
  env?: (name: string) => string | undefined
  homeDir?: () => string
  cwd?: () => string
}
