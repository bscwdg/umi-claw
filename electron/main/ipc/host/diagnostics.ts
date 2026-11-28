// electron/main/ipc/host/diagnostics.ts —— 诊断包导出（选路径 → 生成 zip → 回执）
//
// 为什么单独一个 registrar：导出要弹系统保存框（需要宿主窗口），但生成逻辑在
// services/supportBundle（纯 Node 可测）。这里只做「选路径 → 调 build → 信封」。
//
// 安全默认：includeLogs 默认 false（日志可能含会话/笔记正文），必须由渲染端显式传 true。
// 并发：同一时刻只允许一个导出（保存框 + 打包都不是异步友好），第二个回 CONFLICT。

import { type ErrorCode } from '../../services/errors'
import { currentTraceId } from '../../services/trace'
import { withTracedIpc, type HostIpcRegistrar } from './types'

export const DIAGNOSTICS_CHANNELS = {
  /** 弹出保存框并生成诊断包 zip；取消返回 null */
  exportBundle: 'diagnostics:export'
} as const

export interface SupportBundleBuildResult {
  zipPath: string
  entries: string[]
  bytes: number
  redactions: number
  logFiles: number
  auditLines: number
  includesTelemetry: boolean
  includesLogs: boolean
}

/** 传给 supportBundle.build 的选项：日志开关 + 诊断标识（H1 起可带 traceId/runId） */
export interface SupportBundleBuildOptions {
  includeLogs: boolean
  /** 本次导出的 IPC traceId；由宿主从 trace 上下文取，渲染端不需要传 */
  traceId?: string
  /** 渲染端可选透传的 runId（有则进 meta.json，便于和日志/流对号） */
  runId?: string
}

export interface DiagnosticsIpcDeps {
  defaultFileName: () => string
  chooseSavePath: (defaultPath: string) => Promise<string | null>
  build: (zipPath: string, options: SupportBundleBuildOptions) => SupportBundleBuildResult
  defaultDir: () => string
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } }

function fail(code: ErrorCode, message: string): Envelope<never> {
  return { ok: false, error: { code, message } }
}

let exportInFlight = false

export function registerDiagnosticsIpc(ipc: HostIpcRegistrar, deps: DiagnosticsIpcDeps): void {
  // trace：导出失败的信封带 traceId；成功导出时把本次 traceId 写进诊断包 meta.json
  ipc = withTracedIpc(ipc)

  ipc.handle(DIAGNOSTICS_CHANNELS.exportBundle, async (_event, options: unknown) => {
    if (exportInFlight) return fail('CONFLICT', '已有诊断包正在导出，请稍候')
    let includeLogs = false
    let runId: string | undefined
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        return fail('VALIDATION_ERROR', '导出参数必须是对象')
      }
      const raw = (options as { includeLogs?: unknown }).includeLogs
      if (raw !== undefined && typeof raw !== 'boolean') {
        return fail('VALIDATION_ERROR', 'includeLogs 必须是布尔值')
      }
      includeLogs = raw === true
      const rawRunId = (options as { runId?: unknown }).runId
      if (rawRunId !== undefined && typeof rawRunId !== 'string') {
        return fail('VALIDATION_ERROR', 'runId 必须是字符串')
      }
      if (typeof rawRunId === 'string' && rawRunId) runId = rawRunId
    }

    // 诊断标识由宿主补：traceId 来自当前 invoke 的 trace 上下文（渲染端无需感知）。
    // 值本身进包前还会被 supportBundle 的白名单清洗，非法形态直接丢弃（防路径/正文混入）。
    const buildOptions: SupportBundleBuildOptions = { includeLogs }
    const traceId = currentTraceId()
    if (traceId) buildOptions.traceId = traceId
    if (runId) buildOptions.runId = runId

    exportInFlight = true
    try {
      let target: string | null
      try {
        const fileName = deps.defaultFileName()
        target = await deps.chooseSavePath(`${deps.defaultDir()}/${fileName}`.replace(/\\/g, '/'))
      } catch (error) {
        return fail('DB_ERROR', `打开保存框失败：${(error as Error)?.message ?? String(error)}`)
      }
      if (!target) return { ok: true, data: null }
      try {
        return { ok: true, data: deps.build(target, buildOptions) }
      } catch (error) {
        return fail('DB_ERROR', `生成诊断包失败：${(error as Error)?.message ?? String(error)}`)
      }
    } finally {
      exportInFlight = false
    }
  })
}
