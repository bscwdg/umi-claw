// plugin-sdk/src/public.ts —— 第三方 isolated 插件公开 API（v1-RC）
//
// 注意：本文件类型描述的是**第三方 isolated** 语义（config 只读快照、notifications Promise、
// ctx.host 仅 version/platform）。官方内置插件请用 @umi/plugin-sdk/official（in-process 同步面）。
//
// 为什么在 SDK 里重新定义窄类型，而不是直接 re-export kernel：
// kernel 的 PluginContext 含 host.dataDir/paths、registerChannelIpc、hostOps/legacyDb
// 等 internal 能力，直接递出去等于把 internal 写进公开契约。这里只暴露 v1 allowlist；
// 官方插件需要 internal 时从 ./official 显式引入（A3b 迁移期间）。

import type {
  PluginDbApi as KernelDbApi,
  PluginJobs as KernelJobs,
  PluginKvApi as KernelKvApi,
  PluginLogger as KernelLogger,
  PluginModule as KernelPluginModule,
  PluginSecretsApi as KernelSecretsApi,
  OpenClawApi as KernelOpenClawApi,
  PluginHostPublicInfo as KernelPluginHostPublicInfo
} from '../../electron/main/kernel'

export type PluginLogger = KernelLogger
export type PluginJobs = KernelJobs

/**
 * 第三方 ctx.config 是**启动快照**（只读）；保存走宿主 plugin:config:set，
 * 宿主 stop→start 重建进程让新快照生效（与 PLUGIN-API §七/R8 一致）。
 */
export type PluginConfigSnapshot = Readonly<Record<string, unknown>>

/** 第三方可见 DB：无 path / request / backup / 裸 SQL */
export type PluginDbApiV1 = Pick<
  KernelDbApi,
  'migrate' | 'list' | 'get' | 'create' | 'update' | 'remove' | 'metaGet' | 'metaSet'
>

/** 第三方可见 KV / Secrets / 通知 / OpenClaw（仅模型） */
export type PluginKvApi = KernelKvApi
export type PluginSecretsApi = KernelSecretsApi

/** A3a async 化：第三方通知也走 JSON RPC，返回 Promise。 */
export interface NotificationsApi {
  show(input: { title: string; body: string; silent?: boolean }): Promise<void>
}

/** 第三方可见状态：不含 port/baseUrl/token */
export interface OpenClawStatusV1 {
  ready: boolean
  endpointsEnabled: boolean
  lastError?: unknown
}

/** 第三方事件流 handle（子进程内组装；跨 RPC 只走 start/poll/cancel 的 JSON 数据） */
export interface OpenClawStreamHandleV1 {
  iterator: AsyncIterableIterator<unknown>
  result: Promise<{ text: string; chunks: number; aborted: boolean }>
  cancel: () => void | Promise<void>
}

export interface OpenClawProxyApi {
  status(): Promise<OpenClawStatusV1>
  chat(input: Parameters<KernelOpenClawApi['chat']>[0]): ReturnType<KernelOpenClawApi['chat']>
  /** 事件流 RPC：子进程用 start/poll/cancel 三次普通服务调用模拟 AsyncIterator */
  stream(input: Parameters<KernelOpenClawApi['stream']>[0]): OpenClawStreamHandleV1
}

export interface PluginHttpApi {
  fetch(input: { url: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{
    status: number
    headers: Record<string, string>
    body: string
  }>
}

export interface PluginDialogApi {
  pickFile(options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<{ canceled: boolean; filePaths: string[] }>
}

/** v1 公开上下文：allowlist；第三方运行时不存在的字段这里也没有 */
export interface PluginContextV1 {
  readonly id: string
  readonly version: string
  readonly host: KernelPluginHostPublicInfo
  readonly logger: PluginLogger
  readonly jobs: PluginJobs
  /** 仅 manifest.inject 含 config 时存在；未声明时为 undefined（与 kernel 一致） */
  readonly config?: PluginConfigSnapshot
  readonly services: {
    db?: PluginDbApiV1
    kv?: PluginKvApi
    secrets?: PluginSecretsApi
    notifications?: NotificationsApi
    openclaw?: OpenClawProxyApi
    http?: PluginHttpApi
    dialog?: PluginDialogApi
  }
  registerIpc(
    method: string,
    // TODO(A3a)：当前 kernel 第二参仍是 Electron IpcMainInvokeEvent；RPC 事件契约落地前
    // 第三方不得依赖 signal/requestId，因此这里先标 unknown，避免类型谎言。
    handler: (payload?: unknown, context?: unknown) => unknown | Promise<unknown>
  ): void
  onDispose(fn: () => void | Promise<void>): void
}

export interface PluginModuleV1 {
  activate(ctx: PluginContextV1): void | (() => void) | Promise<void | (() => void)>
  deactivate?(): void | Promise<void>
}

/** 公开面别名：文档里的 PluginModule / PluginIpcHandler 即这两个 */
export type PluginModule = PluginModuleV1
export type PluginIpcHandler = (
  payload?: unknown,
  context?: unknown
) => unknown | Promise<unknown>

/**
 * 官方/第三方统一入口。
 *
 * 返回 kernel 的 PluginModule 形状，保证宿主入口表类型可赋值；插件作者看到的是
 * PluginContextV1（narrow）。A3a 会把 kernel PluginContext 拆成 public/internal 两份，
 * 届时这里的断言可以删掉。
 */
export function definePlugin(mod: PluginModuleV1): KernelPluginModule {
  return mod as unknown as KernelPluginModule
}
