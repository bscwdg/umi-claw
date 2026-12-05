// src/composables/useToast.ts —— 全局 Toast 状态（模块级单例）
//
// 为什么是单例：Toast 是全局浮层，任何页面调用 showToast 都应该出现在同一个容器里。
// 旧实现每次 useToast() 都 new 一个 ref：页面自己渲染的容器只看到自己那份状态，
// 没渲染容器（或跨组件/插件调用）的提示就永久静默。现在状态只有一份，
// 由 App.vue 挂载的 `<ToastHost>` 统一渲染（页面不再各写 `.toast-container`）。
//
// 插件经 `@umi/plugin-sdk/client-official` re-export 本模块，模块身份不变。

import { ref } from 'vue'

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface ToastState {
  msg: string
  type: ToastType
}

const DEFAULT_DURATION = 2500
/** 全局唯一 Toast 状态；同一时间只显示一条（新提示覆盖旧提示） */
const toast = ref<ToastState | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null

/** 显示一条 Toast；type 缺省 info（提示条语义，见样式规范 §3.7） */
export function showToast(msg: string, type: ToastType = 'info', duration = DEFAULT_DURATION): void {
  if (timer) clearTimeout(timer)
  toast.value = { msg, type }
  timer = setTimeout(() => {
    toast.value = null
    timer = null
  }, duration)
}

/** 兼容旧调用：页面可继续 `const { toast, showToast } = useToast()`，但不再需要渲染容器。
 *  `_duration` 为历史参数保留（当前无调用方传值，时长统一由 showToast 的 duration 参数控制）。 */
export function useToast(_duration = DEFAULT_DURATION) {
  return { toast, showToast }
}
