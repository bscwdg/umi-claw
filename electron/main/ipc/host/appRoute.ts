// electron/main/ipc/host/appRoute.ts —— 渲染端路由上报 + ready + 诊断（P0-2）
//
// 为什么需要：主进程发系统通知前要知道「用户是不是正停在运行日志页」，否则会重复打扰；
// 而通知点击的 approvals:open 在渲染端启动早期/重载时可能无人订阅。渲染端在挂载后
// 上报当前路由并通知 ready，主进程据此抑制通知、重放丢失的 open。
// 另提供开发态诊断通道：onMounted 阶段/异常与 approvals:open 是否收到都送到主进程落盘，
// 用于真机排查「窗口前置但页面不跳」这类只在真机出现的问题。
//
// 只依赖 ipcMain.on 的最小形状（不 import electron），accept 可用 fake registrar 测校验语义。

import { sanitizeDiagMessage } from '../../services/approvalNotifyPolicy'

export const APP_ROUTE_CHANNELS = {
  changed: 'app:route:changed',
  rendererReady: 'app:renderer:ready',
  /** 渲染端诊断日志（仅开发态排查用；主进程按 dev 决定是否落盘） */
  diag: 'app:renderer:diag'
} as const

export interface AppRouteIpcDeps {
  /**
   * 只接受主窗口的报文：桌宠窗口若复用同一套 renderer 也会 reportRoute/rendererReady
   * （当前 pet preload 只有 character API、裸布局不订阅，这里是防御未来窗口/异常 sender），
   * 不过滤会把非主窗路由当成主窗口路由、并提前触发 open 重放。
   */
  isPrimarySender?: (event: unknown) => boolean
  /** 渲染端路由变化（已校验为以 / 开头的路径） */
  onRouteChanged: (path: string) => void
  /** 渲染端订阅已完成（可安全投递 approvals:open） */
  onRendererReady: () => void
  /** 渲染端诊断（开发态排查：onMounted 阶段/异常、approvals:open 是否收到） */
  onRendererDiag?: (message: string) => void
}

/** ipcMain 的 on 子集（fake 注入用） */
export interface AppRouteIpcRegistrar {
  on(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void
}

export function registerAppRouteIpc(ipc: AppRouteIpcRegistrar, deps: AppRouteIpcDeps): void {
  ipc.on(APP_ROUTE_CHANNELS.changed, (event, path) => {
    if (deps.isPrimarySender && !deps.isPrimarySender(event)) return
    // 只接受绝对路径：避免渲染端误传空值/相对串污染抑制判断
    if (typeof path !== 'string') return
    const normalized = path.trim()
    if (!normalized.startsWith('/')) return
    deps.onRouteChanged(normalized)
  })
  ipc.on(APP_ROUTE_CHANNELS.rendererReady, (event) => {
    if (deps.isPrimarySender && !deps.isPrimarySender(event)) return
    deps.onRendererReady()
  })
  ipc.on(APP_ROUTE_CHANNELS.diag, (event, message) => {
    if (deps.isPrimarySender && !deps.isPrimarySender(event)) return
    const normalized = sanitizeDiagMessage(message)
    if (!normalized) return
    deps.onRendererDiag?.(normalized)
  })
}
