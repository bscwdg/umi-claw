// electron/main/services/pluginServiceAdapters.ts —— 插件 ctx.services 适配器入口（兼容 barrel）
//
// 三个适配器已按能力拆到 hostOps / notificationsService / openclawService；
// 这里只 re-export，保持 index.ts 与既有测试的 import 路径不变（pluginRuntime 已直接引用 hostOps）。
// 新代码请直接 import 具体模块，避免把 electron Notification 等依赖拖进无关测试。

export {
  createHostOpsService,
  createHostNotificationOps,
  createHostChannelOps,
  createHostLegacyDbOps,
  createHostImageModelOps,
  type HostOpsAdapterDeps
} from './hostOps'
export { createNotificationsService } from './notificationsService'
export {
  createOpenClawService,
  type OpenClawStatusSummary
} from './openclawService'
