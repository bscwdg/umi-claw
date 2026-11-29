// plugins/marketing/ui/modalA11y.ts —— 弹窗键盘/焦点接线（纯逻辑，可测）
//
// 为什么单独抽：ModalShell 原先用 `watch(visible)` 接线，而页面是 `v-if` 打开——
// 组件挂载时 visible 已经是 true，watch 没有 immediate 就永远不执行，
// 结果 ESC/聚焦/焦点归还全部是死代码（对抗审查 P1 实测复现）。
// 现在改成「挂载即打开」：onMounted → open()，onBeforeUnmount → close()，
// 接线逻辑收在这个可注入 env 的纯函数里，验收可以直接打行为（不需要 DOM）。

export interface ModalA11yEnv {
  /** 注册 keydown（调用方持有同一个函数引用，close 时才能摘掉） */
  addKeydown: (handler: (event: { key: string; isComposing?: boolean; preventDefault: () => void }) => void) => void
  removeKeydown: (handler: (event: { key: string; isComposing?: boolean; preventDefault: () => void }) => void) => void
  /** 打开时记录焦点来源并聚焦面板 */
  captureFocus: () => unknown
  focusPanel: () => void
  /** 关闭时把焦点还给打开前的元素 */
  restoreFocus: (target: unknown) => void
}

export interface ModalA11y {
  open: () => void
  close: () => void
}

export function createModalA11y(env: ModalA11yEnv, onEscape: () => void): ModalA11y {
  let active = false
  let focusBefore: unknown = null

  const onKeydown = (event: { key: string; isComposing?: boolean; preventDefault: () => void }): void => {
    if (event.key !== 'Escape') return
    // 中文输入法用 ESC 取消候选词时不能顺手关弹窗
    if (event.isComposing) return
    event.preventDefault()
    onEscape()
  }

  return {
    open(): void {
      if (active) return
      active = true
      focusBefore = env.captureFocus()
      env.addKeydown(onKeydown)
      env.focusPanel()
    },
    close(): void {
      if (!active) return
      active = false
      env.removeKeydown(onKeydown)
      env.restoreFocus(focusBefore)
      focusBefore = null
    }
  }
}
