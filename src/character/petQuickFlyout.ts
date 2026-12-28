// src/character/petQuickFlyout.ts —— 侧栏桌宠快捷浮层状态机（纯 Vue 响应式，可注入时钟/视口/DOM）
//
// 为什么单独成文件：App.vue 里直接写悬停/固定/延时关闭/焦点/外部点击，只能靠字符串断言锁，
// 变异（清空 handler、删延时、删关闭逻辑）很容易假绿。抽成控制器后，验收用假时钟与假节点真实
// 驱动状态机；App.vue 只负责模板绑定与全局监听挂载。
//
// 行为契约（详见 test/pet-quick-flyout.accept.mjs）：
// - 悬停触发条/浮层展开；移出 160ms 后收起（给鼠标过缝时间，浮层模板有透明鼠标桥）；
// - 点击触发钮：未固定时固定展开并聚焦首个可用动作按钮（真实鼠标/触屏首击都成立——悬停虽已
//   打开，点击仍是 pin 而不是关闭）；已固定时点击关闭；
// - 动作按钮进入 busy 被 disabled 引起的 focusout 不得关闭浮层（动作完成后焦点丢失则补回）；
// - Esc 关闭：仅当焦点在触发区/浮层内时把焦点还给触发钮（hover 打开时焦点在别处就不抢焦点）；
// - 点外部关闭（Teleport 后需同时判断触发区与浮层两个根节点）；路由切换/窗口 resize 处理；
// - 浮层定位 fixed 在触发条上方并夹进取景框（渲染在 Teleport 里，不受侧栏 overflow 裁剪）。

import { computed, nextTick, ref, type Ref } from 'vue'

export interface PetQuickFlyoutTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface PetQuickFlyoutViewport {
  width: number
  height: number
}

export interface PetQuickFlyoutOptions {
  /** 桌宠当前是否显示（用于触发钮可访问标题） */
  petVisible: Ref<boolean>
  /** 快捷操作 busy（动作按钮临时禁用导致 focusout 时不得误关浮层） */
  busy: Ref<boolean>
  /** 测试注入：假时钟（缺省 setTimeout/clearTimeout） */
  timers?: PetQuickFlyoutTimers
  /** 测试注入：视口宽高（缺省 window.innerWidth/innerHeight） */
  viewport?: () => PetQuickFlyoutViewport
  /** 测试注入：document（用于 activeElement/监听注册） */
  document?: Document
  /** 测试注入：window（用于监听注册/视口） */
  window?: Window
}

const DEFAULT_MARGIN = 8
const CLOSE_DELAY_MS = 160

export function usePetQuickFlyout(options: PetQuickFlyoutOptions) {
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined)
  const win = options.window ?? (typeof window !== 'undefined' ? window : undefined)
  const timers: PetQuickFlyoutTimers =
    options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>)
    }
  const viewport =
    options.viewport ??
    (() => ({ width: win?.innerWidth ?? 1280, height: win?.innerHeight ?? 800 }))

  const rootRef = ref<HTMLDivElement | null>(null)
  const triggerRef = ref<HTMLButtonElement | null>(null)
  const popoverRef = ref<HTMLDivElement | null>(null)
  const hover = ref(false)
  const pinned = ref(false)
  const flyoutStyle = ref<{ left: string; top: string }>({ left: '8px', top: '0px' })
  let closeTimer: unknown = null

  const visible = computed(() => pinned.value || hover.value)
  const triggerTitle = computed(
    () =>
      `大肥鱼桌宠（当前${options.petVisible.value ? '显示中' : '已收起'}）——悬停或点击展开快捷操作`
  )

  function clearCloseTimer(): void {
    if (closeTimer !== null) {
      timers.clearTimeout(closeTimer)
      closeTimer = null
    }
  }

  /** 固定定位在触发条上方，按视口夹取（首帧按 192×40 估算，nextTick 后按真实尺寸校正） */
  function updatePosition(): void {
    const anchor = rootRef.value ?? triggerRef.value
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const popover = popoverRef.value
    const width = popover?.offsetWidth || 192
    const height = popover?.offsetHeight || 40
    const { width: viewportWidth, height: viewportHeight } = viewport()
    const left = Math.min(
      Math.max(DEFAULT_MARGIN, rect.left),
      Math.max(DEFAULT_MARGIN, viewportWidth - width - DEFAULT_MARGIN)
    )
    let top = rect.top - height - 6
    if (top < DEFAULT_MARGIN) top = rect.bottom + 6
    top = Math.min(
      Math.max(DEFAULT_MARGIN, top),
      Math.max(DEFAULT_MARGIN, viewportHeight - height - DEFAULT_MARGIN)
    )
    flyoutStyle.value = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }
  }

  function firstAvailableButton(): HTMLButtonElement | null {
    return popoverRef.value?.querySelector<HTMLButtonElement>('button:not([disabled])') ?? null
  }

  function focusFirstAvailable(): void {
    void nextTick(() => {
      const first = firstAvailableButton()
      if (first) first.focus()
      else triggerRef.value?.focus()
    })
  }

  function close(restoreFocus: boolean): void {
    clearCloseTimer()
    pinned.value = false
    hover.value = false
    if (restoreFocus) triggerRef.value?.focus()
  }

  function scheduleClose(): void {
    clearCloseTimer()
    closeTimer = timers.setTimeout(() => {
      closeTimer = null
      hover.value = false
    }, CLOSE_DELAY_MS)
  }

  function onTriggerEnter(): void {
    clearCloseTimer()
    hover.value = true
    updatePosition()
    void nextTick(() => updatePosition())
  }

  function onTriggerLeave(): void {
    scheduleClose()
  }

  function onFlyoutEnter(): void {
    clearCloseTimer()
  }

  function onFlyoutLeave(): void {
    scheduleClose()
  }

  function onFlyoutFocusIn(): void {
    clearCloseTimer()
  }

  function onFlyoutFocusOut(event: FocusEvent): void {
    // 动作按钮 busy 被 disabled 会让焦点临时掉到 body：这是动作进行中的正常过程，不是“离开浮层”
    if (options.busy.value) return
    const next = event.relatedTarget as Node | null
    if (next && (popoverRef.value?.contains(next) || rootRef.value?.contains(next))) return
    // Tab 走出浮层：焦点已自然移到下一个元素，不强行抢回
    close(false)
  }

  /**
   * 触发钮点击：未固定 → 固定展开并聚焦首个可用动作按钮（真实鼠标 hover 已打开时点击也应 pin，
   * 否则真实点击用户会被“开着点击=关闭”坑到；触屏首击同样走这里）；
   * 已固定 → 关闭（点外部/Esc/移出后恢复悬停语义）。
   */
  function onTriggerClick(): void {
    if (pinned.value) {
      close(false)
      return
    }
    pinned.value = true
    updatePosition()
    void nextTick(() => updatePosition())
    focusFirstAvailable()
  }

  function onGlobalPointerDown(event: PointerEvent): void {
    if (!visible.value) return
    const target = event.target as Node | null
    if (!target) return
    // Teleport 后浮层不是触发条的 DOM 后代：两个根都必须排除，否则点浮层内按钮会被当“外部点击”
    if (rootRef.value?.contains(target) || popoverRef.value?.contains(target)) return
    close(false)
  }

  function onGlobalKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !visible.value) return
    event.preventDefault()
    const active = doc?.activeElement ?? null
    const focusWithin = Boolean(
      active && (popoverRef.value?.contains(active) || rootRef.value?.contains(active))
    )
    // hover 打开但焦点在别处时只收起浮层，不把焦点抢回触发钮
    close(focusWithin)
  }

  function onViewportChange(): void {
    if (visible.value) updatePosition()
  }

  function onRouteChange(): void {
    if (visible.value) close(false)
  }

  /** 动作完成后（busy=false）若焦点被临时禁用吞到 body，补回首个可用按钮（键盘流程不丢焦点） */
  function restoreFocusIfLost(): void {
    if (!visible.value) return
    void nextTick(() => {
      const active = doc?.activeElement ?? null
      if (active && active !== doc?.body) return
      const first = firstAvailableButton()
      if (first) first.focus()
      else triggerRef.value?.focus()
    })
  }

  /** 全局监听挂载（只在主壳 onMounted 调用）；返回清理函数：移除监听并清计时器 */
  function attach(): () => void {
    if (!doc || !win) return () => clearCloseTimer()
    doc.addEventListener('pointerdown', onGlobalPointerDown)
    win.addEventListener('keydown', onGlobalKeydown)
    win.addEventListener('resize', onViewportChange)
    return () => {
      doc.removeEventListener('pointerdown', onGlobalPointerDown)
      win.removeEventListener('keydown', onGlobalKeydown)
      win.removeEventListener('resize', onViewportChange)
      clearCloseTimer()
    }
  }

  return {
    rootRef,
    triggerRef,
    popoverRef,
    hover,
    pinned,
    visible,
    flyoutStyle,
    triggerTitle,
    updatePosition,
    onTriggerEnter,
    onTriggerLeave,
    onFlyoutEnter,
    onFlyoutLeave,
    onFlyoutFocusIn,
    onFlyoutFocusOut,
    onTriggerClick,
    onGlobalPointerDown,
    onGlobalKeydown,
    onViewportChange,
    onRouteChange,
    restoreFocusIfLost,
    attach,
    dispose: clearCloseTimer
  }
}
