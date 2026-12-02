// pluginServiceBridge.ts —— 第三方插件 ctx.services 的宿主侧代理（PLAN-5.0 Phase 1 B3）
//
// 子进程只拿到 JSON RPC；真正的服务对象留在宿主。每次调用先过 B2 权限 broker，
// 再按 method 名调用宿主服务。禁止把宿主路径/对象直接返回给插件。

import { AppError, ERROR_CODES } from './errors'
import type { PermissionAction, PermissionBroker } from './pluginPermissions'

export interface PluginServiceBridgeOptions {
  /** 按插件 id + 服务名解析宿主服务对象（不存在返回 undefined） */
  resolveService: (pluginId: string, service: string) => unknown
  broker: Pick<PermissionBroker, 'check'>
  logger?: (line: string) => void
}

export interface PluginServiceBridge {
  call(pluginId: string, service: string, method: string, args: unknown[]): Promise<unknown>
}

const FORBIDDEN_METHODS = new Set(['constructor', '__proto__', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'])
/** 服务级危险方法：第三方不得触达宿主路径/生命周期内部能力 */
const SERVICE_DENY: Record<string, Set<string>> = {
  // 第三方 ctx.config 是启动快照（只读）；config 服务（get/set/all）会绕过 configSchema 与 stop→start。
  // manifest allowlist 已不含 config，这里再拦旧 grant/旧安装态的调用。
  config: new Set(['get', 'set', 'all']),
  db: new Set(['backup', 'forPlugin', 'dispose', 'shutdown', 'maintenance']),
  // status/chat 已由 adapter 在第三方（isolated）侧脱敏/强制会话隔离；
  // getStatus 是宿主内部全量状态；ensureReady 会触发网关拉起并回全量状态；
  // stream 的 handle 含 AsyncGenerator/Promise/函数，过不了 JSON RPC（structured clone）——
  // 第三方 v1 明确不支持流式，三项都不对第三方开放。
  openclaw: new Set(['getStatus', 'ensureReady', 'stream'])
}

export function createPluginServiceBridge(options: PluginServiceBridgeOptions): PluginServiceBridge {
  return {
    async call(pluginId, service, method, args) {
      const decision = options.broker.check(pluginId, { type: 'service', name: service } as PermissionAction)
      if (!decision.allowed) {
        throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, `服务未授权：${service}`, {
          pluginId,
          service,
          reason: decision.reason
        })
      }
      if (FORBIDDEN_METHODS.has(method) || method.startsWith('__')) {
        throw new AppError(ERROR_CODES.NOT_FOUND, `非法服务方法：${service}.${method}`, { pluginId, service, method })
      }
      if (SERVICE_DENY[service]?.has(method)) {
        throw new AppError(ERROR_CODES.NOT_FOUND, `服务方法不对第三方开放：${service}.${method}`, {
          pluginId,
          service,
          method
        })
      }
      const target = options.resolveService(pluginId, service)
      if (!target || typeof target !== 'object') {
        throw new AppError(ERROR_CODES.NOT_FOUND, `宿主不提供该服务：${service}`, { pluginId, service })
      }
      let fn: unknown
      try {
        fn = (target as Record<string, unknown>)[method]
      } catch {
        throw new AppError(ERROR_CODES.NOT_FOUND, `服务方法读取失败：${service}.${method}`, {
          pluginId,
          service,
          method
        })
      }
      if (typeof fn !== 'function') {
        throw new AppError(ERROR_CODES.NOT_FOUND, `服务方法不存在：${service}.${method}`, {
          pluginId,
          service,
          method
        })
      }
      try {
        return await (fn as (...callArgs: unknown[]) => unknown).apply(target, args)
      } catch (e) {
        // 跨 bundle 时 instanceof 不可靠；按 AppError 的 code 形状透传
        const code = (e as { code?: unknown })?.code
        if (typeof code === 'string' && code in ERROR_CODES) throw e
        options.logger?.(`[plugin:${pluginId}] service ${service}.${method} 失败：${(e as Error)?.message ?? e}`)
        throw new AppError(
          ERROR_CODES.PLUGIN_OPERATION_FAILED,
          (e as Error)?.message ?? String(e),
          { pluginId, service, method }
        )
      }
    }
  }
}
