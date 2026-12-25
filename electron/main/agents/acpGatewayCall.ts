// electron/main/agents/acpGatewayCall.ts —— ACP 直连 runner 的生产 Gateway RPC 传输
//
// 为什么走 `openclaw gateway call <method>` 而不是在 Electron 主进程裸连 WS：
// 宿主刻意不自研 Gateway 握手/设备认证（见 services/approvalClient.ts 头注释）；随包 Node
// 跑 CLI 已带端口/token/env 解析。
//
// 两个真机坑（对抗审查 P0-2，dist 源码核实）：
//   1) `gateway call agent` 默认在 accepted 帧就 resolve（--expect-final 默认 false），
//      accepted 帧没有 result.payloads 终态文本；agent 是 accepted→final 两段式，必须显式
//      加 `--expect-final` 等同一 req id 的第二帧；
//   2) CLI 的 `--timeout <ms>` 是 WS RPC 等待预算（默认仅 10000ms），ACP 长任务必须放大，
//      外层 spawn 超时只是杀进程兜底，管不到 WS 内部计时。
//
// 安全：参数以 JSON 作为单个 argv 传入（spawn 数组、不经 shell）；只返回解析后的 payload，
// 错误转成带 method 上下文的 Error 交 acpChat 统一映射，不打印 token/完整 env。

import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { buildOpenClawEnv, openClawPaths } from '../openClawPaths'
import { createOpenClawCliRunner, type CliRunner, type CliRunResult } from '../services/openClawCli'
import { stripBom } from './parse'
import type { AcpGatewayCall } from './acpChat'

export interface CreateCliGatewayCallOptions {
  dataDir: string
  nodePath: string
  /** 网关端口；缺省由 OPENCLAW_GATEWAY_PORT 环境/CLI 默认解析 */
  port?: number | (() => number | undefined)
  /** 验收注入；注入后 signal 取消不生效（fake runner 无句柄），仅用于 argv/输出断言 */
  runner?: CliRunner
  /** CLI 等待终态预算与外层杀进程超时（ms），默认 30 分钟 */
  timeoutMs?: number
}

function parseCliJson(stdout: string): unknown {
  return JSON.parse(stripBom(String(stdout ?? ''))) as unknown
}

/**
 * 构造 AcpGatewayCall：`openclaw gateway call <method> --params <json> --json [flags]`。
 * 成功 stdout 是该 RPC 的结果 payload（不是 `{ok,payload}` 信封）；仅当显式 `ok:false`
 * 时按错误信封处理，避免把业务上自带 ok 字段的成功 payload 误拆。
 */
export function createCliGatewayCall(options: CreateCliGatewayCallOptions): AcpGatewayCall {
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000
  const resolvePort = (): number | undefined => {
    const value = typeof options.port === 'function' ? options.port() : options.port
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  }

  const cliPath = join(options.dataDir, 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs')
  const buildEnv = (): NodeJS.ProcessEnv =>
    buildOpenClawEnv(options.dataDir, options.nodePath, {
      NODE_CONFIG_DIR: openClawPaths.portableHome(options.dataDir),
      ...(resolvePort() ? { OPENCLAW_GATEWAY_PORT: String(resolvePort()) } : {})
    })

  const injected: CliRunner | undefined = options.runner

  function buildArgs(method: string, params: Record<string, unknown>): string[] {
    const args = [
      'gateway',
      'call',
      method,
      '--params',
      JSON.stringify(params),
      '--json',
      // 所有调用给足 WS 等待预算（sessions.* 很快，agent 很长）。
      '--timeout',
      String(timeoutMs)
    ]
    // agent 是 accepted→final 两段式；必须等 final 帧才有 result.payloads 终态文本。
    if (method === 'agent') args.push('--expect-final')
    const port = resolvePort()
    if (port) args.push('--port', String(port))
    return args
  }

  function runInjectable(args: string[]): Promise<CliRunResult> {
    const runner: CliRunner =
      injected ??
      createOpenClawCliRunner({
        nodePath: options.nodePath,
        cliPath,
        env: buildEnv(),
        cwd: openClawPaths.installDir(options.dataDir),
        timeoutMs
      })
    return runner.run(args)
  }

  /** 生产默认传输：可被 AbortSignal 中断（停止按钮杀掉整个 CLI 子进程） */
  function runWithSignal(args: string[], signal?: AbortSignal): Promise<CliRunResult> {
    if (injected || !signal) return runInjectable(args)
    return new Promise<CliRunResult>((resolve) => {
      const child = spawn(options.nodePath, [cliPath, ...args], {
        cwd: openClawPaths.installDir(options.dataDir),
        env: buildEnv(),
        windowsHide: true
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }, timeoutMs)
      const onAbort = (): void => {
        clearTimeout(timer)
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve({ code: code ?? -1, stdout, stderr })
      })
    })
  }

  const call: AcpGatewayCall = async (method, params, callOptions) => {
    const args = buildArgs(method, params)
    const result = await runWithSignal(args, callOptions?.signal)
    if (result.code !== 0) {
      let detail = ''
      try {
        const parsed = parseCliJson(result.stdout) as { error?: { message?: unknown } }
        detail = typeof parsed?.error?.message === 'string' ? parsed.error.message : ''
      } catch {
        /* 非 JSON 错误输出时用 stderr 尾 */
      }
      if (!detail) detail = String(result.stderr ?? '').trim().slice(-300) || `exit ${result.code}`
      throw new Error(`${method}: ${detail}`)
    }
    const parsed = parseCliJson(result.stdout)
    const envelope = parsed as { ok?: unknown; error?: { message?: string } } | null
    if (envelope && typeof envelope === 'object' && envelope.ok === false) {
      throw new Error(`${method}: ${envelope.error?.message ?? 'gateway call 返回 ok:false'}`)
    }
    return parsed
  }

  return call
}

export interface CreateGatewayAbortCallOptions {
  dataDir: string
  nodePath: string
  port?: number | (() => number | undefined)
}

/**
 * 停止按钮的网关侧兜底（审查 F2）：kill `gateway call agent` 子进程只会断开等待，
 * OpenClaw 已受理的 run 仍会在网关/harness 内继续。用一条独立、不带已-abort signal 的
 * `sessions.abort` CLI 调用请求终止该会话 run；best-effort，失败只返回 false，不影响本地停止。
 */
export function createGatewayAbortCall(options: CreateGatewayAbortCallOptions) {
  const call = createCliGatewayCall({
    dataDir: options.dataDir,
    nodePath: options.nodePath,
    port: options.port,
    timeoutMs: 20_000
  })
  return async (sessionKey: string): Promise<boolean> => {
    if (!sessionKey) return false
    try {
      await call('sessions.abort', { key: sessionKey })
      return true
    } catch {
      return false
    }
  }
}
