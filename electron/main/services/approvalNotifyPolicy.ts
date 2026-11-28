// electron/main/services/approvalNotifyPolicy.ts —— 审批通知的关闭/打开判定（纯函数）
//
// 为什么单独：真机对抗审查指出「pending 变化就关通知」会把断线/重连瞬断时仍在等待的
// 审批通知误关（之后 notifier 去重不会再弹）；「点击是否仍算待审批」也不能只看宿主
// pending map（断线瞬断会被清空）。这些判断做成纯函数，才能用 accept 锁行为而不是锁源码文本。
//
// 口径：
//   - 只有「路由仍连接」时，pending 差集才说明审批真的被解决 → 关掉对应通知；
//   - 路由未连接（reset/offline/重连窗口）不关通知，也不把点击判成过期；
//   - 诊断消息必须剥掉换行并限长，避免 renderer 伪造诊断行。

export interface ApprovalNotificationCloseInput {
  /** 当前常驻审批路由是否连着 gateway */
  routeConnected: boolean
  /** 本轮 pending 的 id（审批仍在等待） */
  pendingIds: string[]
  /** 当前持有系统通知对象的 approval id */
  notifiedIds: string[]
}

/** 返回需要主动 close 的 approval id（已解决且路由仍连接） */
export function notificationIdsToClose(input: ApprovalNotificationCloseInput): string[] {
  if (!input.routeConnected) return []
  const pending = new Set(input.pendingIds)
  const notified = new Set(input.notifiedIds)
  return [...notified].filter((id) => !pending.has(id))
}

/**
 * 点击通知时是否仍按「待审批」打开（要求渲染端高亮该行）。
 *
 * 路由未连接时宿主 pending 可能被瞬断清空，但审批在 gateway 侧仍可能存在（120s 内），
 * 此时不能把用户点击判成「过期通知」——仍按待审批打开，页面自己会按列表决定高亮。
 */
export function shouldOpenApproval(id: string, routeConnected: boolean, pendingIds: string[]): boolean {
  if (routeConnected !== true) return true
  return pendingIds.includes(id)
}

/** 诊断消息归一化：去换行（防伪造诊断行）+ 限长 500 */
export function sanitizeDiagMessage(message: unknown): string {
  if (typeof message !== 'string' || !message) return ''
  return message.replace(/[\r\n]+/g, ' ').slice(0, 500)
}
