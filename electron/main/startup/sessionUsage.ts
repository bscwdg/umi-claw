// electron/main/startup/sessionUsage.ts —— 会话用量观测的薄接线（PLAN-5.0-AI §3.4 Phase 2.5）
//
// 为什么单独抽出来：index.ts 有「行数只降不升」的硬断言（startup-app-protocol A5 等守住 ≤1918）。
// 这里只做组装——把 configManager 的 dataDir/nodePath/port 注入 createSessionUsageClient，
// 再注册 IPC；真正的取数/缓存/单飞/降级在 services/sessionUsage.ts，信封校验在 ipc/host/sessionUsage.ts。
// 不 import electron（ipcMain 由调用方注入），可被纯 Node 验收直接打。

import { registerSessionUsageIpc } from '../ipc/host/sessionUsage'
import { createSessionUsageClient } from '../services/sessionUsage'

export interface SessionUsageConfigLike {
  getDataDir(): string
  getNodePath(): string
  getConfig(): { port?: number }
}

export interface SessionUsageRegistrar {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

/**
 * 解析网关端口：config 缺省/为 0（falsy）时回落 3213。
 * 提成纯函数便于验收锁兜底（CLI 默认探 18789，拿不到正确端口会连错网关）。
 */
export function resolveSessionUsagePort(config: SessionUsageConfigLike): number {
  return config.getConfig().port || 3213
}

/**
 * 注册会话用量观测通道（usage:sessions:summary）。
 * @param ipc 生产传 ipcMain；验收传 fake registrar
 * @param config 仅依赖 configManager 的三个只读方法，避免把整个 configManager 耦合进来
 * @returns prewarm 预热函数（静默填缓存、失败不抛）；当前预热由渲染端在网关 ready 后首查等效完成，
 *          此返回值保留给将来需要主进程侧主动预热的场景，调用方可忽略。
 */
export function registerSessionUsage(ipc: SessionUsageRegistrar, config: SessionUsageConfigLike): () => Promise<void> {
  const client = createSessionUsageClient({
    dataDir: () => config.getDataDir(),
    nodePath: () => config.getNodePath(),
    // 同审批面 P0：CLI 默认探 18789，App 网关在 3213，必须显式传端口
    port: () => resolveSessionUsagePort(config)
  })
  registerSessionUsageIpc(ipc, { client })
  return () => client.prewarm()
}
