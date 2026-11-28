// electron/main/ipc/host/telemetry.ts —— 运行指标（本地埋点）只读查询与开关
//
// 为什么单独一个 registrar：指标是宿主能力，不归任何插件；依赖全部注入（summary/
// isEnabled/setEnabled），便于用 fake registrar 做行为测试（本文件不 import electron）。
// 注意：HostIpcRegistrar 的 listener 是 (event, ...args)，与既有 registrar 一致——
// 首个参数是 IpcMainInvokeEvent，不是渲染端 payload（写错会让"关闭埋点"永远失败）。

import type { ErrorCode } from '../../services/errors'
import { withTracedIpc, type HostIpcRegistrar } from './types'

export const TELEMETRY_CHANNELS = {
  /** 北极星汇总（只读；不含事件原文/路径） */
  summary: 'telemetry:summary',
  /** 开/关（本地 JSONL 埋点；关闭后不再写新事件） */
  configSet: 'telemetry:config:set'
} as const

export interface TelemetryIpcDeps {
  summary: () => unknown
  isEnabled: () => boolean
  /** 写失败必须抛错：UI 要能知道"没关掉" */
  setEnabled: (enabled: boolean) => void
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } }

function fail(code: ErrorCode, message: string): Envelope<never> {
  return { ok: false, error: { code, message } }
}

export function registerTelemetryIpc(ipc: HostIpcRegistrar, deps: TelemetryIpcDeps): void {
  // trace：手写 fail() 信封在 IPC 出口统一补 traceId（不逐条改）；
  // 成功信封/普通数据不受影响
  ipc = withTracedIpc(ipc)

  ipc.handle(TELEMETRY_CHANNELS.summary, () => ({ ok: true, data: deps.summary() }))

  ipc.handle(TELEMETRY_CHANNELS.configSet, (_event, enabled: unknown) => {
    // 渲染端可能传 undefined/字符串：显式拒绝，避免"点了但没变"
    if (typeof enabled !== 'boolean') return fail('VALIDATION_ERROR', 'enabled 必须是布尔值')
    try {
      deps.setEnabled(enabled)
      return { ok: true, data: { enabled: deps.isEnabled() } }
    } catch (error) {
      return fail('DB_ERROR', `保存埋点开关失败：${(error as Error)?.message ?? String(error)}`)
    }
  })
}
