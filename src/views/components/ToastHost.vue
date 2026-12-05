// src/views/components/ToastHost.vue —— 全局唯一 Toast 容器（App.vue 挂载一次）
//
// 为什么要有这一层：`useToast()` 只返回状态，不负责渲染。历史上每个页面自己写
// `.toast-container > .toast`，结果 7 个文件调了 showToast 却没有渲染节点（49 次提示静默丢失），
// 另有 9 个插件页各自重写定位/配色。现在 Toast 状态是模块级单例，由本组件统一渲染，
// 页面只需调用 showToast()，不再各自挂容器、也不再自造 `.toast` 样式。
//
// a11y：容器常驻（live region 若随内容插入，部分读屏不会播报），role=status + aria-live=polite；
// 容器本身不拦截鼠标（pointer-events 由 style.css 处理），不抢焦点。

<template>
  <div class="toast-container" role="status" aria-live="polite">
    <transition name="slide">
      <div v-if="toast" :key="toast.type + ':' + toast.msg" class="toast" :class="toast.type">{{ toast.msg }}</div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { useToast } from '@/composables/useToast'

const { toast } = useToast()
</script>
