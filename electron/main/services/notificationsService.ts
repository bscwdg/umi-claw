// electron/main/services/notificationsService.ts —— 插件系统通知适配器
//
// 为什么单独成文件：Notification 是 electron 运行时依赖，测试/无 UI 路径不该被拖进来；
// 拆出后 hostOps/openclaw 适配器可在纯 Node 里跑，通知只有真实宿主需要。

import { Notification } from 'electron'
import type { NotificationsApi } from '../kernel'

/** 系统通知：插件只能发标题 + 正文 */
export function createNotificationsService(): NotificationsApi {
  return {
    show({ title, body, silent }) {
      try {
        if (!Notification.isSupported()) return
        new Notification({ title, body, silent: silent ?? false }).show()
      } catch (e) {
        console.warn('[plugin] 通知发送失败：', e)
      }
    }
  }
}
