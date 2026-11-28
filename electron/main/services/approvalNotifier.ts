// electron/main/services/approvalNotifier.ts —— 待审批通知与角标计数
//
// 为什么单独：审批 pending 变化来自 approvalRoute 子进程；这里只做"哪些是新 id"的去重、
// 批量合并成一条系统通知、并把当前数量推给渲染端做侧栏角标。可注入 notify/onCount，
// 便于零依赖验收；Electron Notification 本身留在 index.ts。
//
// 设计约束：
//   - 同一 approval id 只通知一次（重连后 helper 会重发 list，不能重复弹）；
//   - 同一批多个新请求只弹一条（"N 个危险工具等待审批"），避免通知风暴；
//   - 正文只放通用动作提示（通知会进系统通知中心/锁屏，不放工具摘要/路径）；
//   - 通知是安全提醒，不提供"关闭通知"开关（关掉会让危险调用静默超时）。

export interface ApprovalNotifyEntry {
  id: string
  summary: string
  kind: string
  agent?: string
  session?: string
}

export interface ApprovalNotifierDeps {
  notify: (payload: { approvalId: string; title: string; body: string }) => void
  onCount: (count: number) => void
  logger?: (message: string) => void
}

const MAX_NOTIFIED_IDS = 500

export function createApprovalNotifier(deps: ApprovalNotifierDeps) {
  /** 已通知过的 approval id；防止重连 list 重发导致重复弹窗 */
  const notified = new Set<string>()

  function remember(id: string): void {
    notified.add(id)
    while (notified.size > MAX_NOTIFIED_IDS) {
      const oldest = notified.values().next().value as string | undefined
      if (oldest === undefined) break
      notified.delete(oldest)
    }
  }

  function update(entries: ApprovalNotifyEntry[]): void {
    const list = Array.isArray(entries) ? entries : []
    deps.onCount(list.length)
    const fresh = list.filter((entry) => entry && typeof entry.id === 'string' && !notified.has(entry.id))
    if (fresh.length === 0) return
    for (const entry of fresh) remember(entry.id)

    const first = fresh[0]
    const title = fresh.length === 1 ? '有危险工具等待审批' : `有 ${fresh.length} 个危险工具等待审批`
    // 安全口径：通知会进系统通知中心/锁屏，正文不放工具摘要/路径/命令参数，只放通用动作提示
    const body = '点击查看并决定（允许一次 / 拒绝）'
    try {
      deps.notify({ approvalId: first.id, title, body })
    } catch (error) {
      // 通知失败不能影响审批主流程；数量更新已经完成
      deps.logger?.(`审批通知失败：${(error as Error)?.message ?? error}`)
    }
  }

  return { update }
}

export type ApprovalNotifier = ReturnType<typeof createApprovalNotifier>
