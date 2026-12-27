// electron/main/services/openClawCli.ts —— 随包 OpenClaw CLI 子进程 runner（宿主共用）
//
// 为什么独立：character 的 agent 配置补丁和 agents 管理页都要跑随包 CLI；
// 抽成纯 Node 模块后，两者共用同一套 spawn/超时/输出收集逻辑，方便验收注入假运行器。

import { spawn } from 'node:child_process'

export interface CliRunResult {
  code: number
  stdout: string
  stderr: string
  timedOut?: boolean
  spawnFailed?: boolean
}

export interface CliRunner {
  run(args: string[]): Promise<CliRunResult>
}

export interface CliRunnerOptions {
  nodePath: string
  cliPath: string
  env: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
}

/** 起一个官方 CLI 子进程并收集输出（超时杀进程） */
export function createOpenClawCliRunner(options: CliRunnerOptions): CliRunner {
  return {
    run: (args) =>
      new Promise<CliRunResult>((resolve) => {
        const child = spawn(options.nodePath, [options.cliPath, ...args], {
          cwd: options.cwd,
          env: options.env,
          windowsHide: true
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const timeout = setTimeout(() => {
          timedOut = true
          try {
            child.kill()
          } catch {
            /* ignore */
          }
        }, options.timeoutMs ?? 60_000)
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', (error) => {
          clearTimeout(timeout)
          resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, spawnFailed: true })
        })
        child.on('close', (code) => {
          clearTimeout(timeout)
          resolve({ code: code ?? -1, stdout, stderr, timedOut })
        })
      })
  }
}
