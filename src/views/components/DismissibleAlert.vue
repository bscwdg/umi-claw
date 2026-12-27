<!-- src/views/components/DismissibleAlert.vue —— 可关闭的行内错误/提示条 -->
<!-- 为什么独立：.alert 只有样式没有关闭能力；页面错误条若各写一个 ✕，文案/无障碍/位置会漂移。 -->
<!-- 用法：<DismissibleAlert v-if="error" type="danger" @dismiss="error = ''">{{ error }}</DismissibleAlert> -->
<template>
  <div class="alert alert-dismissible" :class="`alert-${type}`" :role="alertRole">
    <slot />
    <button
      v-if="dismissible"
      type="button"
      class="btn btn-icon btn-sm btn-ghost alert-close"
      title="关闭"
      aria-label="关闭"
      @click="emit('dismiss')"
    >✕</button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

type DismissibleAlertType = 'danger' | 'warning' | 'info' | 'success'

const props = withDefaults(
  defineProps<{
    type?: DismissibleAlertType
    dismissible?: boolean
  }>(),
  { type: 'danger', dismissible: true }
)

const emit = defineEmits<{ (e: 'dismiss'): void }>()

const alertRole = computed(() =>
  props.type === 'danger' || props.type === 'warning' ? 'alert' : 'status'
)
</script>

<style scoped>
.alert-close {
  margin-left: auto;
  flex: 0 0 auto;
}
</style>
