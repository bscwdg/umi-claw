<template>
  <div
    class="modal-overlay ms-mask"
    role="presentation"
    :style="{ zIndex: zIndex ?? 2000 }"
  >
    <div
      ref="panelRef"
      class="modal-card ms-panel"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      tabindex="-1"
      :style="{ maxWidth: width || '760px' }"
    >
      <!-- 头部固定在面板顶部（body 独立滚动）：关闭按钮永远在右上角，不会随内容滚走 -->
      <header class="modal-header ms-head">
        <h3 :id="titleId" class="ms-title">{{ title }}</h3>
        <div class="ms-head-extra"><slot name="header-extra" /></div>
        <button type="button" class="btn btn-sm btn-icon ms-close" aria-label="关闭" title="关闭" @click="emit('close')">
          ✕
        </button>
      </header>
      <div class="modal-body ms-body">
        <slot />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// zIndex 默认与全局 --z-modal(2000) 对齐；抽屉内弹窗由调用方显式传 2001（高于详情抽屉）。
// plugins/marketing/ui/components/ModalShell.vue —— 插件内通用弹窗外壳
//
// 为什么要有它：内容中心原先自己写 `.modal-mask/.modal`，散落的问题有三个——
//   ① 关闭按钮在头部但面板整体滚动，滚下去就看不到关闭；
//   ② a11y 属性（role/aria-modal/label/ESC/焦点归还）靠页面各写一份，容易漏；
//   ③ 层级、焦点归还各页各写；遮罩点击**不关闭**（防误触，关闭只走右上角 ✕ / ESC / 调用方按钮）。
// 规范上 AGENTS 只强制「二次确认统一用 ConfirmDialog」，没有通用 Modal 组件条款；
// 但插件 UI 不能 import 宿主组件（pluginUiHostImport ratchet），所以在插件内收一个壳。
//
// 契约：**挂载即打开**（调用方用 v-if 控制显隐），关闭只 emit('close') 由调用方决定
// （内容编辑器要先判未保存修改）。因此不存在 watch(visible) 的同步问题——这曾是
// 「ESC 完全失效」的根因（v-if 挂载时 visible 已为 true，watch 无 immediate 不执行）。
//
// 样式：外壳骨架吃全局 `.modal-overlay/.modal-card/.modal-header/-body`（规范 §3.6），
// 本地 `.ms-*` 只做宽度/间距/层级增量（scoped 属性选择器优先级更高），不重定义全局保留类。

import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { createModalA11y } from '../modalA11y'

defineProps<{
  title: string
  /** 面板最大宽度（默认 760px） */
  width?: string
  /**
   * 遮罩层级（默认 2000，与 --z-modal 对齐）。★ inline z-index 优先于全局 `.modal-overlay` 的 `--z-modal`；
   * 若本弹窗与**更高层级**的遮罩同层并存，必须显式传更高值：
   * 页面详情抽屉用的是全局 `.modal-overlay`（z-index: var(--z-modal) = 2000），ModalShell 默认
   * 1000 会被它整个盖住且不可点（PromptCenter 的确认框就踩过这个坑，故那里传 2001）。
   */
  zIndex?: number
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

const titleId = `umi-modal-title-${Math.random().toString(36).slice(2, 8)}`
const panelRef = ref<HTMLElement | null>(null)

const a11y = createModalA11y(
  {
    addKeydown: (handler) => window.addEventListener('keydown', handler as unknown as EventListener),
    removeKeydown: (handler) => window.removeEventListener('keydown', handler as unknown as EventListener),
    captureFocus: () => (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    focusPanel: () => panelRef.value?.focus(),
    restoreFocus: (target) => {
      if (target instanceof HTMLElement) target.focus()
    }
  },
  () => emit('close')
)

onMounted(() => {
  a11y.open()
  // 等面板真正插入后再聚焦（否则 focus() 落空）
  void nextTick(() => panelRef.value?.focus())
})

onBeforeUnmount(() => {
  a11y.close()
})
</script>

<style scoped>
/* 只在全局 .modal-overlay 基础上做增量：遮罩内边距（全局 16px → 本壳 24px） */
.ms-mask {
  padding: var(--space-6);
}
/* 宽度由调用方 maxWidth 控制、高度略高于全局 88vh；其余骨架（底色/描边/圆角/阴影）吃全局 */
.ms-panel {
  width: 100%;
  max-height: 90vh;
  outline: none;
}
.ms-head {
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
}
.ms-title {
  margin: 0;
  font-size: var(--text-lg);
}
.ms-head-extra {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}
.ms-close {
  flex: none;
}
.ms-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--space-3) var(--space-4) var(--space-4);
}
</style>
