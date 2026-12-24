// src/stores/approvals.ts —— 待审批全局状态（侧栏角标 + 全局审批弹窗 + 通知点击打开）
//
// 为什么需要全局：审批弹窗挂在主壳 App.vue，角标在侧栏、通知点击来自主进程 IPC，三处不在同一
// 组件树。pending 列表来自常驻审批路由（经 approvals:list 读取），数量推送来自 approvals:pending；
// 弹窗队列/暂不决定抑制/并发乱序规则由纯状态机 src/approvalDialogState.ts 承担，便于 Node 行为验收。

import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import {
  createApprovalDialogController,
  createInitialApprovalDialogState,
  pickVisibleApprovalEntry,
  pickVisibleApprovalIndex
} from '@/approvalDialogState'

export const useApprovalsStore = defineStore('approvals', () => {
  const focusId = ref('')
  // reactive 代理直接交给纯控制器读写：控制器方法对 state 字段的修改在 Vue 中自动响应
  const state = reactive(createInitialApprovalDialogState())
  const pendingCount = computed(() => state.pendingCount)

  const controller = createApprovalDialogController(state, {
    fetchList: () => window.api.approvals.list(),
    resolveItem: (id, decision) => window.api.approvals.resolve(id, decision)
  })

  const currentEntry = computed(() => pickVisibleApprovalEntry(state))
  const currentIndex = computed(() => pickVisibleApprovalIndex(state))

  function setPendingCount(count: number): void {
    state.pendingCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  }

  function focus(id: string): void {
    focusId.value = typeof id === 'string' ? id : ''
  }

  function clearFocus(): void {
    focusId.value = ''
  }

  const {
    refreshPending,
    handlePendingPush,
    openDialog,
    dismissDialog,
    selectDialogItem,
    stepDialog,
    resolveDecision
  } = controller

  return {
    pendingCount,
    focusId,
    items: computed(() => state.items),
    dialogOpen: computed(() => state.dialogOpen),
    activeId: computed(() => state.activeId),
    busyId: computed(() => state.busyId),
    dialogError: computed(() => state.dialogError),
    source: computed(() => state.source),
    currentEntry,
    currentIndex,
    setPendingCount,
    focus,
    clearFocus,
    refreshPending,
    handlePendingPush,
    openDialog,
    dismissDialog,
    selectDialogItem,
    stepDialog,
    resolveDecision
  }
})
