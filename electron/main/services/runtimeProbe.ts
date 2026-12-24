// electron/main/services/runtimeProbe.ts —— 便携 Node 可用性探针（4.0.1 P5）
//
// 为什么需要：真实用户环境里便携 Node 可能被标成低完整性（Low IL）——它能启动，
// 但写不了普通目录；表现是 DB worker 报 `readonly database` / `unable to open database`，
// 用户只看到「数据存不上」，没有任何线索（本机已实际踩到）。
//
// 做法：启动后用便携 Node **自己**写一个探针文件；写探针失败只写明确告警，不阻塞启动。
// 依赖注入 execFile，便于纯 Node 验收。
// 启动期编排（startRuntimeProbe）先修便携 Node 完整性，再跑写探针：外层目录也是 Low 时，
// 只写 dataDir 的旧探针会假阳性；完整性失败必须直接进入横幅状态。完整性检查有总超时上限，
// 超时/无法确认时进入 integrity-check-failed，继续启动但不再假装修复成功。

import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureNodeRuntimeIntegrity, type NodeRuntimeIntegrityResult } from './runtimeIntegrity'

export interface RuntimeProbeResult {
  ok: boolean
  reason: 'ok' | 'probe-failed' | 'timeout'
  detail?: string
}

export interface RuntimeProbeState {
  ok: boolean
  reason: 'ok' | 'probe-failed' | 'timeout' | 'low-integrity' | 'integrity-check-failed'
  detail?: string
  at: number
}

export interface RuntimeProbeOptions {
  nodePath: string
  probeFile: string
  timeoutMs?: number
  /** 测试注入；默认 node:child_process.execFile */
  execFileImpl?: typeof execFile
}

export interface RuntimeStartupProbeOptions {
  nodePath: string
  dataDir: string
  onState: (state: RuntimeProbeState) => void
  /** 测试注入；默认 ensureNodeRuntimeIntegrity */
  ensureIntegrity?: typeof ensureNodeRuntimeIntegrity
  /** 测试注入；默认 probeNodeWritable */
  probeWritable?: typeof probeNodeWritable
  now?: () => number
  logger?: (message: string) => void
  /** 测试注入；默认写 <dataDir>/logs/runtime-probe.log */
  appendLog?: (line: string) => void
  /** 完整性检查总超时（含检测/修复/复检），默认 3000ms；超时后继续启动 */
  integrityTimeoutMs?: number
}

/** 用便携 Node 写一个临时文件，判断它能否在普通目录落盘（低完整性会失败） */
export function probeNodeWritable(options: RuntimeProbeOptions): Promise<RuntimeProbeResult> {
  const { nodePath, probeFile, timeoutMs = 8000, execFileImpl = execFile } = options
  return new Promise((resolve) => {
    // 先清掉上一次成功留下的探针文件：否则「exit 0 但其实没写」的异常无法暴露
    try {
      rmSync(probeFile, { force: true })
    } catch {
      /* 清不掉就让下面「文件是否生成」的判定去暴露 */
    }
    execFileImpl(
      nodePath,
      ['-e', "require('node:fs').writeFileSync(process.argv[1], 'ok')", probeFile],
      { timeout: timeoutMs, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || error).trim()
          const timedOut = error.killed === true || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
          resolve({ ok: false, reason: timedOut ? 'timeout' : 'probe-failed', detail })
          return
        }
        const written = existsSync(probeFile)
        try {
          rmSync(probeFile, { force: true })
        } catch {
          /* 清理失败不影响判定；下次启动会先清 */
        }
        resolve(
          written
            ? { ok: true, reason: 'ok' }
            : { ok: false, reason: 'probe-failed', detail: '探针文件未生成（进程退出码 0）' }
        )
      }
    )
  })
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback())
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * 启动期检查：先确保便携 Node 完整性至少 Medium，再异步跑写入探针。
 *
 * 完整性修复失败时立即产出 low-integrity 横幅状态并跳过写探针；否则等写探针结果
 * 回来再更新状态。返回完整性结果供调用方决定旧网关是否可以复用。
 */
export async function startRuntimeProbe(
  options: RuntimeStartupProbeOptions
): Promise<NodeRuntimeIntegrityResult | null> {
  if (!existsSync(options.nodePath)) return null
  const now = options.now ?? Date.now
  const logger = options.logger ?? ((message: string) => console.warn(message))
  const writeLog = (message: string): void => {
    try {
      const line = `[${new Date(now()).toISOString()}] ${message}\n`
      if (options.appendLog) {
        options.appendLog(line)
      } else {
        const logDir = join(options.dataDir, 'logs')
        mkdirSync(logDir, { recursive: true })
        appendFileSync(join(logDir, 'runtime-probe.log'), line, 'utf8')
      }
    } catch {
      /* 日志写不了也不能影响启动 */
    }
  }

  const ensureTimeoutMs = 2000
  const integrityTimeoutMs = options.integrityTimeoutMs ?? 3000
  const ensureAbort = new AbortController()
  let integrity: NodeRuntimeIntegrityResult
  try {
    const ensurePromise = (options.ensureIntegrity ?? ensureNodeRuntimeIntegrity)(options.nodePath, {
      expectedDataDir: options.dataDir,
      timeoutMs: ensureTimeoutMs,
      signal: ensureAbort.signal
    })
    integrity = await withTimeout(ensurePromise, integrityTimeoutMs, () => {
      ensureAbort.abort()
      return {
        ok: false,
        changed: false,
        level: 'unknown',
        detail: `便携 Node 完整性检查超时（${integrityTimeoutMs}ms）`
      }
    })
  } catch (error) {
    integrity = {
      ok: false,
      changed: false,
      level: 'unknown',
      detail: `便携 Node 完整性检查异常：${(error as Error)?.message ?? String(error)}`
    }
  }

  if (!integrity.ok) {
    const low = integrity.level === 'low' || integrity.changed
    const detail = integrity.detail ?? `便携 Node 完整性检查未通过（${integrity.level}）`
    options.onState({
      ok: false,
      reason: low ? 'low-integrity' : 'integrity-check-failed',
      detail,
      at: now()
    })
    const message =
      `[Main] 便携 Node 运行时完整性处理失败：${detail}；` +
      'OpenClaw 网关/外部 ACP（如 DSH）可能无法写入，请重启应用并检查安装目录或安全软件。'
    logger(message)
    writeLog(message)
    return integrity
  }

  void (options.probeWritable ?? probeNodeWritable)({
    nodePath: options.nodePath,
    probeFile: join(options.dataDir, '.node-write-probe')
  })
    .then((probe) => {
      options.onState({
        ok: probe.ok,
        reason: probe.reason,
        detail: probe.detail,
        at: now()
      })
      if (probe.ok) return
      const reason =
        probe.reason === 'timeout'
          ? '探针超时（8s 内便携 Node 未返回，可能是安全软件/慢盘）'
          : '运行时可能被标成低完整性或目录只读，数据库将无法写入'
      const message =
        `[Main] 便携 Node 写入探针失败：${reason}；` +
        '请重装运行环境/检查安全软件。' +
        (probe.detail ? `（${probe.detail}）` : '')
      logger(message)
      writeLog(message)
    })
    .catch((error) => {
      logger(`[Main] 便携 Node 写入探针异常：${(error as Error)?.message ?? String(error)}`)
    })
  return integrity
}
