// electron/main/services/hostOps.ts —— ctx.services.hostOps 的宿主适配器（按能力拆细）
//
// 为什么拆：hostOps 是过渡聚合服务（通知/渠道/旧库/图像模型四类副作用混在一个接口里）。
// 文件级拆开后每类有自己的工厂，pluginRuntime 仍组装成同一个 HostOpsApi（契约不变），
// 但新增能力时可以只改一类、测试也只测一类。

import type { HostOpsApi } from '../kernel'

export interface HostOpsAdapterDeps {
  notify: (id: string, payload: unknown) => void
  push: (id: string, payload: unknown, dest: unknown) => Promise<unknown>
  listPushChannels: () => Promise<unknown> | unknown
  listPushTargets: (channel: string) => Promise<unknown> | unknown
  locateOldDbs: () => unknown
  readOldDb: (info: unknown) => Promise<unknown>
  /** 与网关同源按次读配置：扫描件识别用它做栅格化前预检 */
  isMultimodalConfigured: () => boolean
  /** 配图 Key 回退：模型配置页里 `ark-` 前缀的 provider key（缺省 = 不回退） */
  resolveImageApiKey?: () => Promise<string | null>
  /** 当前模型与配图的关系（provider/model/是否方舟系/是否有 ark- Key） */
  describeImageModel?: () => Promise<{
    arkProvider: boolean
    provider: string
    model: string
    hasArkKey: boolean
  }>
}

/** 通知副作用（小组件） */
export function createHostNotificationOps(deps: HostOpsAdapterDeps): Pick<HostOpsApi, 'notify'> {
  return { notify: (id, payload) => deps.notify(id, payload) }
}

/** 渠道外发（投票/消息） */
export function createHostChannelOps(
  deps: HostOpsAdapterDeps
): Pick<HostOpsApi, 'push' | 'listPushChannels' | 'listPushTargets'> {
  return {
    push: async (id, payload, dest) => (await deps.push(id, payload, dest)) as never,
    listPushChannels: async () => (await deps.listPushChannels()) as never,
    listPushTargets: async (channel) => (await deps.listPushTargets(channel)) as never
  }
}

/** 旧库只读定位（升级迁移用） */
export function createHostLegacyDbOps(deps: HostOpsAdapterDeps): Pick<HostOpsApi, 'locateOldDbs' | 'readOldDb'> {
  return {
    locateOldDbs: () => deps.locateOldDbs() as never,
    readOldDb: async (info) => (await deps.readOldDb(info)) as never
  }
}

/** 图像模型（多模态预检 / Ark Key 回退 / 配图关系） */
export function createHostImageModelOps(
  deps: HostOpsAdapterDeps
): Pick<HostOpsApi, 'isMultimodalConfigured' | 'resolveImageApiKey' | 'describeImageModel'> {
  return {
    isMultimodalConfigured: () => deps.isMultimodalConfigured(),
    ...(deps.resolveImageApiKey ? { resolveImageApiKey: () => deps.resolveImageApiKey!() } : {}),
    ...(deps.describeImageModel ? { describeImageModel: () => deps.describeImageModel!() } : {})
  }
}

/** 聚合（对外契约不变）：pluginRuntime 仍拿到 HostOpsApi */
export function createHostOpsService(deps: HostOpsAdapterDeps): HostOpsApi {
  return {
    ...createHostNotificationOps(deps),
    ...createHostChannelOps(deps),
    ...createHostLegacyDbOps(deps),
    ...createHostImageModelOps(deps),
    // 基座不知道插件 id；pluginRuntime 会按插件替换成真实注册表（A3a）
    registerConversationKeyResolver: () => {
      throw new Error('registerConversationKeyResolver 必须由 pluginRuntime 按插件注入')
    }
  }
}
