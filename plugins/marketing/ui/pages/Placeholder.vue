<template>
  <div class="placeholder page-container">
    <div class="page-head">
      <div>
        <h1>{{ title }}</h1>
        <p class="page-sub">{{ desc }}</p>
      </div>
      <span class="badge badge-warning">占位 · 待接入</span>
    </div>

    <div class="card empty-card">
      <div class="empty-icon">{{ icon }}</div>
      <h3 class="empty-title">{{ title }}</h3>
      <p class="empty-desc">
        该模块的页面骨架已就位，功能将在对应的 2.0 版本提交中替换本占位页。
      </p>
      <div class="empty-meta text-sm text-muted">
        <span>路由：<code>{{ route.path }}</code></span>
        <span v-if="commit">计划提交：{{ commit }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'

const route = useRoute()
const title = computed(() => (route.meta.title as string) || '营销模块')
const icon = computed(() => (route.meta.icon as string) || '🧩')
const desc = computed(() => (route.meta.desc as string) || '')
const commit = computed(() => (route.meta.commit as string) || '')
</script>

<style scoped>
.empty-icon {
  font-size: calc(var(--text-hero) + var(--space-3));
}
.empty-meta {
  display: flex;
  gap: var(--space-5);
  margin-top: var(--space-2);
  flex-wrap: wrap;
  justify-content: center;
}
.empty-meta code {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}
</style>
