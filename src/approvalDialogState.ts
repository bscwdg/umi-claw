// src/approvalDialogState.ts —— 全局审批弹窗状态机与队列规则（零 Vue 依赖纯 TS，依赖注入）
//
// 为什么单独：ACP/插件审批走常驻 WS 路由投递 pending，弹窗要处理「自动弹出、暂不决定不误拒也不重弹、
// 新审批再弹、并发拉取乱序、在途 openDialog 不得复活已关闭弹窗、busy 锁队列、关闭后禁止再 resolve、
// resolve 失败不假删本地项」等细节。抽成纯状态机后验收可在 Node 里注入 fetchList/resolveItem 直测行为。

export interface ApprovalDialogItem {
  id: string
  kind: string
  summary: string
  summaryTruncated?: boolean
  createdAtMs: number | null
  expiresAtMs: number | null
  agent: string
  session: string
  severity?: string
  toolName?: string
  detail?: string
  detailTruncated?: boolean
}

export interface ApprovalDialogState {
  items: ApprovalDialogItem[]
  pendingCount: number
  dialogOpen: boolean
  activeId: string
  busyId: string
  dialogError: string
  dismissedIds: string[]
  /** 'route' = 常驻 WS 路由（详情完整）；'cli' = 路由未连接回退只读查询（详情可能缺失） */
  source: string
}

export interface ApprovalDialogDeps {
  fetchList: () => Promise<unknown>
  resolveItem: (id: string, decision: 'allow-once' | 'deny') => Promise<unknown>
}

export function createInitialApprovalDialogState(): ApprovalDialogState {
  return {
    items: [],
    pendingCount: 0,
    dialogOpen: false,
    activeId: '',
    busyId: '',
    dialogError: '',
    dismissedIds: [],
    source: ''
  }
}

/** 当前弹窗展示的条目：优先 activeId 对应项，缺失时回落列表首项 */
export function pickVisibleApprovalEntry(state: {
  items: ApprovalDialogItem[]
  activeId: string
}): ApprovalDialogItem | null {
  if (state.items.length === 0) return null
  return state.items.find((item) => item.id === state.activeId) ?? state.items[0]
}

export function pickVisibleApprovalIndex(state: { items: ApprovalDialogItem[]; activeId: string }): number {
  const entry = pickVisibleApprovalEntry(state)
  if (!entry) return 0
  const idx = state.items.findIndex((item) => item.id === entry.id)
  return idx >= 0 ? idx : 0
}

/** Esc 是否应关闭审批弹窗（暂不决定）：仅在可见、有条目、非 busy、非输入法组合态、未被消费时生效 */
export function shouldDismissApprovalOnEsc(
  event: { key: string; isComposing?: boolean; defaultPrevented?: boolean },
  props: { visible: boolean; hasEntry: boolean; busy: boolean }
): boolean {
  if (event.key !== 'Escape') return false
  if (!props.visible || !props.hasEntry || props.busy) return false
  if (event.isComposing || event.defaultPrevented) return false
  return true
}

function isValidApprovalItem(item: unknown): item is ApprovalDialogItem {
  return (
    Boolean(item) &&
    typeof item === 'object' &&
    typeof (item as ApprovalDialogItem).id === 'string' &&
    (item as ApprovalDialogItem).id.length > 0 &&
    !(item as ApprovalDialogItem).id.startsWith('-')
  )
}

export function extractApprovalItems(payload: unknown): ApprovalDialogItem[] {
  const raw = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { approvals?: unknown }).approvals)
      ? (payload as { approvals: unknown[] }).approvals
      : []
  return raw.filter(isValidApprovalItem)
}

function pickNextActiveId(state: ApprovalDialogState): string {
  const firstUndismissed = state.items.find((item) => !state.dismissedIds.includes(item.id))
  return firstUndismissed?.id ?? state.items[0]?.id ?? ''
}

export function createApprovalDialogController(state: ApprovalDialogState, deps: ApprovalDialogDeps) {
  // refreshSeq：防旧 list 响应覆盖新响应；dismissSeq：防 dismiss 之前在途 autoOpen 刷新在关闭后把弹窗弹开；
  // openSeq：防在途 openDialog 完成后覆盖用户随后的「暂不决定」关闭。
  let refreshSeq = 0
  let dismissSeq = 0
  let openSeq = 0

  function pruneDismissed(): void {
    const alive = new Set(state.items.map((item) => item.id))
    state.dismissedIds = state.dismissedIds.filter((id) => alive.has(id))
  }

  /** 返回是否真正应用了本次列表（拉取失败或过期 seq 丢弃均返回 false，不修改 items/count） */
  async function refreshPending(opts?: { autoOpen?: boolean }): Promise<boolean> {
    const seq = ++refreshSeq
    const dismissAtStart = dismissSeq
    let payload: unknown
    try {
      payload = await deps.fetchList()
    } catch {
      return false
    }
    if (seq !== refreshSeq) return false
    const list = extractApprovalItems(payload)
    state.items = list
    state.pendingCount = list.length
    state.source =
      payload && typeof payload === 'object' && typeof (payload as { source?: unknown }).source === 'string'
        ? ((payload as { source: string }).source)
        : ''
    pruneDismissed()

    if (opts?.autoOpen) {
      const undismissed = list.filter((item) => !state.dismissedIds.includes(item.id))
      if (!state.dialogOpen) {
        // 本次拉取在途期间用户点了「暂不决定」：只同步数据，不把刚关掉的弹窗再弹开
        if (dismissSeq !== dismissAtStart) return true
        if (undismissed.length > 0) {
          state.activeId = undismissed[0].id
          state.dialogOpen = true
          state.dialogError = ''
        }
        return true
      }
      if (!state.activeId || !list.some((item) => item.id === state.activeId)) {
        const nextId = undismissed[0]?.id ?? list[0]?.id ?? ''
        if (nextId !== state.activeId) state.dialogError = ''
        state.activeId = nextId
        if (!state.activeId) state.dialogOpen = false
      }
      return true
    }

    // autoOpen=false：只同步数据，绝不把关闭的弹窗打开；开着但 activeId 失效时修正 activeId（切到新条目清旧错误）
    if (state.dialogOpen && (!state.activeId || !list.some((item) => item.id === state.activeId))) {
      const nextId = pickNextActiveId(state)
      if (nextId !== state.activeId) state.dialogError = ''
      state.activeId = nextId
      if (!state.activeId) state.dialogOpen = false
    }
    return true
  }

  async function handlePendingPush(count: number): Promise<void> {
    const nextCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    state.pendingCount = nextCount
    // 空态且弹窗未开时 count=0 推送不拉 list（主进程在每次 focus/blur 都会推计数；避免离线回退 CLI 反复起子进程）
    if (nextCount === 0 && state.items.length === 0 && !state.dialogOpen) return
    await refreshPending({ autoOpen: true })
  }

  async function openDialog(id?: string): Promise<boolean> {
    const token = ++openSeq
    state.dialogError = ''
    await refreshPending({ autoOpen: false })
    // 期间用户点了暂不决定或发起了更新的 openDialog：不得用旧结果复活/覆盖弹窗
    if (token !== openSeq) return state.dialogOpen
    if (state.busyId) return state.dialogOpen || state.items.length > 0

    const wanted = typeof id === 'string' ? id.trim() : ''
    if (wanted && state.items.some((item) => item.id === wanted)) {
      state.dismissedIds = state.dismissedIds.filter((itemId) => itemId !== wanted)
      state.activeId = wanted
      state.dialogOpen = true
      return true
    }
    const fallbackId = pickNextActiveId(state)
    if (!fallbackId) {
      state.dialogOpen = false
      state.activeId = ''
      return false
    }
    state.activeId = fallbackId
    state.dialogOpen = true
    return true
  }

  /** 暂不决定：关闭并忽略当前这一批条目直到新审批/显式打开；不调用 resolve，且作废在途 openDialog */
  function dismissDialog(): void {
    if (state.busyId) return
    openSeq += 1
    dismissSeq += 1
    for (const item of state.items) {
      if (!state.dismissedIds.includes(item.id)) state.dismissedIds.push(item.id)
    }
    state.dialogOpen = false
    state.dialogError = ''
  }

  function selectDialogItem(id: string): void {
    if (state.busyId) return
    if (!state.items.some((item) => item.id === id)) return
    state.activeId = id
    state.dialogError = ''
  }

  function stepDialog(delta: number): void {
    if (state.busyId || state.items.length === 0) return
    const idx = state.items.findIndex((item) => item.id === state.activeId)
    const base = idx >= 0 ? idx : 0
    const next = (((base + Math.trunc(delta || 0)) % state.items.length) + state.items.length) % state.items.length
    state.activeId = state.items[next].id
    state.dialogError = ''
  }

  async function resolveDecision(id: string, decision: 'allow-once' | 'deny'): Promise<void> {
    const targetId = typeof id === 'string' ? id.trim() : ''
    // 只允许「弹窗当前确实打开且目标仍在列表」时提交：离场动画点击/外部旧闭包调用一律忽略
    if (!targetId || state.busyId || !state.dialogOpen || !state.items.some((item) => item.id === targetId)) return
    state.busyId = targetId
    state.dialogError = ''
    try {
      await deps.resolveItem(targetId, decision)
      state.items = state.items.filter((item) => item.id !== targetId)
      state.dismissedIds = state.dismissedIds.filter((itemId) => itemId !== targetId)
      state.pendingCount = state.items.length
      if (state.items.length === 0) {
        state.dialogOpen = false
        state.activeId = ''
      } else if (!state.activeId || !state.items.some((item) => item.id === state.activeId)) {
        state.activeId = pickNextActiveId(state)
      }
      // refreshPending 内部原子地同步 items 与 pendingCount（或在过期/失败时不改它们）；
      // 尾部绝不再用旧长度二次覆写 pendingCount（F5：防覆盖新 push 写入的角标）。
      await refreshPending({ autoOpen: false })
    } catch (error) {
      state.dialogError = error instanceof Error && error.message ? error.message : String(error)
      await refreshPending({ autoOpen: false })
      // 仅当目标已被其它端处理、刷新后不在 pending 里才移除关闭；否则保留弹窗与错误文案供重试
      if (!state.items.some((item) => item.id === targetId)) {
        state.dialogOpen = false
        state.activeId = state.items[0]?.id ?? ''
      }
    } finally {
      if (state.busyId === targetId) state.busyId = ''
    }
  }

  return {
    refreshPending,
    handlePendingPush,
    openDialog,
    dismissDialog,
    selectDialogItem,
    stepDialog,
    resolveDecision
  }
}
