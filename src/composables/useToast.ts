// src/composables/useToast.ts —— 全局 Toast 状态（模块级单例）
//
// 为什么是单例：Toast 是全局浮层，任何页面调用 showToast 都应该出现在同一个容器里。
// 旧实现每次 useToast() 都 new 一个 ref：页面自己渲染的容器只看到自己那份状态，
// 没渲染容器（或跨组件/插件调用）的提示就永久静默。现在状态只有一份，
// 由 App.vue 挂载的 `<ToastHost>` 统一渲染（页面不再各写 `.toast-container`）。
//
// 展示时长（2026-12 调长）：原来固定 2.5s，长文案（批量分析结果/报错等）来不及读完就消失。
// 改为按类型给最短时长，再按文字长度加阅读时间（上限 12s）；显式传 duration 时以调用方为准。
//
// 插件经 `@umi/plugin-sdk/client-official` re-export 本模块，模块身份不变。

import { ref } from 'vue'

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface ToastState {
  msg: string
  type: ToastType
}

const DEFAULT_DURATION = 3500
/** 各类型最短展示时长：错误/警告需要更长时间读完 */
const MIN_DURATION: Record<ToastType, number> = {
  success: 3500,
  info: 3500,
  warning: 5000,
  error: 6500
}
/** 长文案按字数追加阅读时间（基线 1.5s + 80ms/字），避免一闪而过 */
const READ_BASE_MS = 1500
const READ_MS_PER_CHAR = 80
const MAX_DURATION = 12_000

/** 计算展示时长：类型最短时长与阅读时间取大，封顶 12s */
export function toastDuration(msg: string, type: ToastType = 'info'): number {
  const chars = [...String(msg ?? '')].length
  const readMs = READ_BASE_MS + chars * READ_MS_PER_CHAR
  const min = MIN_DURATION[type] ?? MIN_DURATION.info
  return Math.min(MAX_DURATION, Math.max(min, readMs))
}

/** 最终展示时长：显式正数 duration 优先，否则按类型/文案自动计算 */
export function resolveToastDuration(
  msg: string,
  type: ToastType = 'info',
  duration?: number
): number {
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : toastDuration(msg, type)
}

/** 全局唯一 Toast 状态；同一时间只显示一条（新提示覆盖旧提示） */
const toast = ref<ToastState | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null

/** 显示一条 Toast；type 缺省 info（提示条语义，见样式规范 §3.7） */
export function showToast(msg: string, type: ToastType = 'info', duration?: number): void {
  if (timer) clearTimeout(timer)
  toast.value = { msg, type }
  timer = setTimeout(() => {
    toast.value = null
    timer = null
  }, resolveToastDuration(msg, type, duration))
}

/** 兼容旧调用：页面可继续 `const { toast, showToast } = useToast()`，但不再需要渲染容器。
 *  `_duration` 为历史参数保留（当前无调用方传值，时长统一由 showToast 的 duration 参数控制）。 */
export function useToast(_duration = DEFAULT_DURATION) {
  return { toast, showToast }
}
