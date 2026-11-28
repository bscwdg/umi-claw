// electron/main/ipc/host/types.ts —— 宿主 IPC registrar 的共享形状（4.1 WP5-a）
//
// channels/config/skills 三个 registrar 用这个形状（不直接 import electron，可给
// fake registrar 做行为测试）；misc/claw/modelConnection/terminal/env 仍各自持有
// electron 依赖（misc 直接 import electron，env 已可注入），做纯 Node 行为测试时
// 需要按文件先 stub/注入 electron —— P45 补测试时注意这个差异。
//
// H1 起 `withTracedIpc` 也放这里：它是 registrar 形状上的通用装饰器（handle 包一层
// trace 上下文 + 失败信封补 traceId），任何收 registrar 的宿主模块都能一行接入。

import { traceIpcCall } from '../../services/trace'

export interface HostIpcRegistrar {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void
}

/**
 * 给 registrar 的每个 handle 套 trace 上下文：同一次 invoke（含其 async 续体）共享一个
 * traceId，失败信封在出口补上；成功信封/普通数据原样返回。
 *
 * 为什么返回新对象而不是原地改：fake registrar（验收）与 ipcMain 都不该被改形状，
 * handle 是它们唯一需要的方法。
 */
export function withTracedIpc(ipc: HostIpcRegistrar): HostIpcRegistrar {
  return {
    handle: (channel, listener) =>
      ipc.handle(channel, (event, ...args) => traceIpcCall(() => listener(event, ...args)))
  }
}
