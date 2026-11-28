// src/stores/approvals.ts —— 待审批全局状态（侧栏角标 + 通知点击聚焦）
//
// 为什么需要全局：pending 数量在侧栏 App.vue 展示，通知点击又要把「聚焦哪条」传给
// 运行日志页；两处不在同一组件树，用 Pinia 共享，避免 prop/事件层层传。
// 数量由主进程 `approvals:pending` 推送；Logs 页 fetch 列表时也会兜底同步（路由断开时）。

import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useApprovalsStore = defineStore('approvals', () => {
  /** 当前 pending 数量（侧栏角标；0 不显示） */
  const pendingCount = ref(0)
  /** 通知点击后要聚焦的 approval id（Logs 页消费后清空） */
  const focusId = ref('')

  function setPendingCount(count: number): void {
    pendingCount.value = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  }

  function focus(id: string): void {
    focusId.value = typeof id === 'string' ? id : ''
  }

  function clearFocus(): void {
    focusId.value = ''
  }

  return { pendingCount, focusId, setPendingCount, focus, clearFocus }
})
