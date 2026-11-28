// electron/main/services/approvalOpenRelay.ts —— 审批通知点击「打开」的投递中继
//
// 为什么需要：系统通知的点击可能发生在渲染端尚未订阅时（启动早期、窗口重建到托盘外、
// 页面重载）。直接 send('approvals:open') 会丢，用户点了通知却停在原页面。
// 这里保存最后一个待打开的 approval id：渲染端 ready 后重放一次；页面重载时 reset，
// 避免旧 id 在新会话里误高亮。
//
// 纯逻辑、可注入 send：accept 不依赖 Electron Notification / BrowserWindow。

export interface ApprovalOpenRelayDeps {
  /** 真正把 approvals:open 投递给渲染端（宿主里是 mainWindow.webContents.send） */
  send: (approvalId: string) => void
  logger?: (line: string) => void
}

export function createApprovalOpenRelay(deps: ApprovalOpenRelayDeps) {
  let pendingId = ''
  let pendingNavigate = false
  let ready = false

  function trySend(approvalId: string): boolean {
    try {
      deps.send(approvalId)
      return true
    } catch (error) {
      // send 失败（窗口正在销毁等）不抛给通知点击回调：留作 pending。
      // 同时把 ready 复位——生产里 ready 只会在页面加载后发一次，不复位就永远等不到重放；
      // 复位后 rendererGone 不会清 pending，下次 ready 仍会重放。
      deps.logger?.(`[approval-open] 投递失败：${(error as Error)?.message ?? error}`)
      pendingId = approvalId
      ready = false
      return false
    }
  }

  /** 只跳运行日志页、不要求高亮（过期/兜底通知）；和主链路一样走 ready 重放 */
  function sendNavigate(): void {
    try {
      deps.send('')
    } catch (error) {
      deps.logger?.(`[approval-open] 跳转投递失败：${(error as Error)?.message ?? error}`)
      pendingNavigate = true
      ready = false
    }
  }

  /**
   * 通知点击：渲染端已订阅则立即投递，否则记下来等 ready。
   * 返回是否已立即投递（便于真机日志排查，不影响 UI）。
   */
  function open(approvalId: string): boolean {
    const id = typeof approvalId === 'string' ? approvalId.trim() : ''
    if (!id) return false
    if (!ready) {
      // 连点多个通知时以最后一次为准（用户最后点的那条才是想看的那条）
      pendingId = id
      return false
    }
    return trySend(id)
  }

  /** 过期/兜底通知：只把用户带到运行日志页（渲染端按 id='' 不高亮） */
  function openFallback(): boolean {
    if (!ready) {
      pendingNavigate = true
      return false
    }
    sendNavigate()
    return true
  }

  /** 渲染端就绪（App 订阅完成）：重放启动早期/窗口重建期间的点击 */
  function rendererReady(): void {
    ready = true
    if (pendingId) {
      const id = pendingId
      pendingId = ''
      trySend(id)
    }
    if (pendingNavigate) {
      pendingNavigate = false
      sendNavigate()
    }
  }

  /**
   * 页面开始重载：旧订阅已失效，pending 也作废（新会话不该高亮旧审批）。
   *
   * 注意：只有「已经 ready 过」的页面重载才作废。窗口重建的首次加载**不会**触发
   * 本函数（did-start-navigation 的 isInPlace 过滤后，点击期间保存的 pending 必须
   * 保留给马上到来的 ready，否则「窗口关到托盘外 → 点通知 → 重建窗口」的重放链路会丢）。
   */
  function rendererGone(): void {
    if (!ready) return
    ready = false
    pendingId = ''
    pendingNavigate = false
  }

  /** 当前待重放的 approval id（验收/诊断用；空串表示无） */
  function pendingOpenId(): string {
    return pendingId
  }

  /** 是否有待重放的「只跳日志页」请求（诊断用） */
  function hasPendingNavigate(): boolean {
    return pendingNavigate
  }

  /** 渲染端是否已就绪（诊断用：点击通知时判断中继能否立即投递） */
  function isRendererReady(): boolean {
    return ready
  }

  return { open, openFallback, rendererReady, rendererGone, pendingOpenId, hasPendingNavigate, isRendererReady }
}

export type ApprovalOpenRelay = ReturnType<typeof createApprovalOpenRelay>
