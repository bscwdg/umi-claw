// services/trace.ts —— IPC 调用追踪上下文（H1）
//
// 为什么单独成文件（而不是塞进 errors.ts）：`plugin-sdk/src/official-errors.ts` 用
// `export *` 转出 errors.ts，而插件渲染端（work 的三个页面）会 import 域内的失败分类模块 →
// 间接把 errors.ts 打进 **renderer** bundle。errors.ts 一旦 import `node:async_hooks`，
// Vite 浏览器构建会直接失败（"AsyncLocalStorage is not exported by __vite-browser-external"）。
// 所以：**errors.ts 保持零 import**；trace 上下文只活在主进程这一侧，由本文件承载。
//
// 形状：traceId 用 UUID v4（`crypto.randomUUID`）。为什么不用时间戳：renderer 会把它原样贴进
// 「复制诊断信息」，UUID 只含安全字符，天然不会把路径/正文带出去；也便于和日志 grep 对齐。

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

const traceStorage = new AsyncLocalStorage<{ traceId: string }>()

/** 当前 trace 上下文里的 traceId；不在上下文中返回 undefined */
export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId
}

/** 生成一个新的 traceId（randomUUID 不可用时退化为时间戳+随机后缀，保证不抛） */
export function newTraceId(): string {
  try {
    return randomUUID()
  } catch {
    return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

/**
 * 在 trace 上下文里执行 fn。
 *
 * 「一次 IPC 调用共享同一 traceId」靠这里保证：已经在上下文里就直接执行（复用外层 id），
 * 不在上下文里才新建。返回类型跟随 fn，同步函数不会被包成 Promise（既有验收直接断言返回值）。
 */
export function runWithTraceId<T>(fn: () => T, traceId?: string): T {
  if (currentTraceId()) return fn()
  return traceStorage.run({ traceId: traceId || newTraceId() }, fn)
}

/**
 * 给 IPC handler 的**返回值**补 traceId：只处理 `{ ok:false, error:{ code, ... } }` 失败信封，
 * 成功信封与普通数据原样返回。
 *
 * 为什么要有它：信封既有走 toErrorEnvelope 的，也有各 registrar 手写的（`fail()` 小工具），
 * 逐个改手写点风险大；在 IPC 出口统一补字段，形状不变、只多一个可选键。
 */
export function traceIpcResult<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const traceId = currentTraceId()
  if (!traceId) return value
  const envelope = value as unknown as { ok?: unknown; error?: unknown }
  if (envelope.ok !== false) return value
  const error = envelope.error
  if (error === null || typeof error !== 'object' || Array.isArray(error)) return value
  const detail = error as { code?: unknown; traceId?: unknown }
  // 已经带 traceId（显式传过）就不重复写；没有 code 的不是标准信封
  if (typeof detail.code !== 'string' || detail.traceId !== undefined) return value
  return {
    ...(value as unknown as Record<string, unknown>),
    error: { ...(error as Record<string, unknown>), traceId }
  } as unknown as T
}

/**
 * IPC 注册层/包裹层专用入口：进入 trace 上下文，并把 handler 返回的失败信封补上 traceId。
 *
 * 同步 handler 保持同步返回，async handler 在 resolve 后补字段；handler 抛错时不做兜底
 * （Electron 会 reject invoke，与改动前一致），由各 registrar 自己的 catch 生成信封。
 */
export function traceIpcCall<T>(fn: () => T): T {
  // runWithTraceId 在已有上下文时直接执行（复用同一个 traceId），所以这里不用再判一次
  return runWithTraceId(() => {
    const value = fn()
    if (
      value !== null &&
      typeof value === 'object' &&
      typeof (value as unknown as { then?: unknown }).then === 'function'
    ) {
      return (value as unknown as Promise<unknown>).then((resolved) => traceIpcResult(resolved)) as unknown as T
    }
    return traceIpcResult(value)
  })
}
