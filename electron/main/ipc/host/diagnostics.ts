// electron/main/ipc/host/diagnostics.ts —— 诊断包导出（选路径 → 生成 zip → 回执）
//
// 为什么单独一个 registrar：导出要弹系统保存框（需要宿主窗口），但生成逻辑在
// services/supportBundle（纯 Node 可测）。这里只做「选路径 → 调 build → 信封」。
//
// 安全默认：includeLogs 默认 false（日志可能含会话/笔记正文），必须由渲染端显式传 true。
// 并发：同一时刻只允许一个导出（保存框 + 打包都不是异步友好），第二个回 CONFLICT。

import type { ErrorCode } from '../../services/errors'
import type { HostIpcRegistrar } from './types'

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

export interface DiagnosticsIpcDeps {
  defaultFileName: () => string
  chooseSavePath: (defaultPath: string) => Promise<string | null>
  build: (zipPath: string, options: { includeLogs: boolean }) => SupportBundleBuildResult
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
  ipc.handle(DIAGNOSTICS_CHANNELS.exportBundle, async (_event, options: unknown) => {
    if (exportInFlight) return fail('CONFLICT', '已有诊断包正在导出，请稍候')
    let includeLogs = false
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        return fail('VALIDATION_ERROR', '导出参数必须是对象')
      }
      const raw = (options as { includeLogs?: unknown }).includeLogs
      if (raw !== undefined && typeof raw !== 'boolean') {
        return fail('VALIDATION_ERROR', 'includeLogs 必须是布尔值')
      }
      includeLogs = raw === true
    }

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
        return { ok: true, data: deps.build(target, { includeLogs }) }
      } catch (error) {
        return fail('DB_ERROR', `生成诊断包失败：${(error as Error)?.message ?? String(error)}`)
      }
    } finally {
      exportInFlight = false
    }
  })
}
