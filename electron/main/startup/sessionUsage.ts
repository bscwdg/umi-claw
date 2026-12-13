// electron/main/startup/sessionUsage.ts —— 模型用量观测的薄接线（PLAN-5.0-AI §3.4 Phase 2.6）
//
// 为什么单独抽出来：index.ts 有「行数只降不升」的硬断言（startup-app-protocol A5 等守住 ≤1918）。
// 这里只做组装——把 configManager 的 dataDir/nodePath 注入 createSessionUsageClient，再注册 IPC；
// 真正的取数/缓存/单飞/降级在 services/sessionUsage.ts，信封校验在 ipc/host/sessionUsage.ts。
// 不 import electron（ipcMain 由调用方注入），可被纯 Node 验收直接打。
//
// Phase 2.6 起数据源是本地 agent 库（逐调用 usage），不再依赖网关端口/CLI，故这里不再解析 port。

import { registerSessionUsageIpc } from '../ipc/host/sessionUsage'
import { createSessionUsageClient } from '../services/sessionUsage'

export interface SessionUsageConfigLike {
  getDataDir(): string
  getNodePath(): string
}

export interface SessionUsageRegistrar {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

/**
 * 注册模型用量观测通道（usage:sessions:summary）。
 * @param ipc 生产传 ipcMain；验收传 fake registrar
 * @param config 仅依赖 configManager 的两个只读方法，避免把整个 configManager 耦合进来
 */
export function registerSessionUsage(ipc: SessionUsageRegistrar, config: SessionUsageConfigLike): void {
  const client = createSessionUsageClient({
    dataDir: () => config.getDataDir(),
    nodePath: () => config.getNodePath()
  })
  registerSessionUsageIpc(ipc, { client })
}
