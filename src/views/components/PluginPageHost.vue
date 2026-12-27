<template>
  <div class="plugin-page-host">
    <p v-if="loading" class="meta">正在加载插件页面…</p>
    <DismissibleAlert
      v-else-if="error"
      type="danger"
      class="plugin-page-error"
      @dismiss="error = ''"
    >{{ error }}</DismissibleAlert>
    <p v-else-if="loadFailed" class="meta">插件页面加载失败，请关闭页签后重试。</p>
    <p v-if="toastMessage" class="alert alert-info plugin-toast">{{ toastMessage }}</p>
    <div ref="mountEl" class="plugin-page-mount" :class="{ hidden: loading || Boolean(error) || loadFailed }"></div>
  </div>
</template>

<script setup lang="ts">
// src/views/components/PluginPageHost.vue —— A：全信任同页插件 UI 挂载点
//
// 安全边界写在 ADR 里：插件 UI 与宿主同页运行，能访问 window.api/DOM，不是沙箱。
// 宿主只负责：
//   1. 通过 umi-plugin:// 协议从安装目录加载已校验的 ui/index.js；
//   2. 在 Shadow DOM 里挂载，避免插件 CSS 污染宿主；
//   3. 关闭页签时调用插件清理函数。
// 它不假装能限制插件权限；uiTrust 只是“是否允许加载”的开关。

import { onBeforeUnmount, onMounted, ref } from 'vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'

const props = defineProps<{ pluginId: string; entry: string; styles?: string[]; version?: string }>()
const mountEl = ref<HTMLElement | null>(null)
const loading = ref(true)
const error = ref('')
const loadFailed = ref(false)
const toastMessage = ref('')
let cleanup: (() => void) | null = null
let disposed = false
let toastTimer: ReturnType<typeof setTimeout> | null = null

function showToast(message: string): void {
  toastMessage.value = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastMessage.value = ''
    toastTimer = null
  }, 3000)
}

function buildCtx() {
  const id = props.pluginId
  return {
    pluginId: id,
    // 原始信封：插件自己按 {ok,data}/{ok,error} 分支，不依赖跨桥自定义错误属性
    invoke: (method: string, payload?: unknown) => window.api.plugins.invokeIsolatedEnvelope(id, method, payload),
    getConfig: () => window.api.plugins.getConfig(id),
    saveConfig: (config: Record<string, unknown>) => window.api.plugins.setConfig(id, config),
    toast: (message: string) => showToast(String(message ?? ''))
  }
}

function showError(message: string): void {
  error.value = message
  loadFailed.value = true
  loading.value = false
}

function versionPath(): string {
  const version = String(props.version ?? '').trim()
  return version ? `v/${encodeURIComponent(version)}/` : ''
}

onMounted(async () => {
  if (!mountEl.value) return
  try {
    if (!props.entry) {
      showError('插件没有声明 ui.entry')
      return
    }
    // 协议处理器会再校验 uiTrust + SIGNATURE + sha256；这里只负责 import。
    // 版本放路径前缀（不是 ?v=）：相对 import './sub.js' 也会解析到同一版本目录，
    // 否则浏览器 module map 会复用旧版本子模块。
    const base = `umi-plugin://${props.pluginId}/${versionPath()}`
    const moduleUrl = `${base}${props.entry}`
    const shadow = mountEl.value.attachShadow({ mode: 'open' })
    if (Array.isArray(props.styles)) {
      for (const style of props.styles) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = `${base}${style}`
        shadow.appendChild(link)
      }
    }
    const root = document.createElement('div')
    root.className = 'plugin-page-root'
    shadow.appendChild(root)

    const mod = await import(/* @vite-ignore */ moduleUrl)
    if (disposed) return
    const mount = mod?.mount ?? mod?.default?.mount
    if (typeof mount !== 'function') {
      showError('插件页面缺少 mount(container, ctx) 导出')
      return
    }
    const returned = mount(root, buildCtx())
    cleanup = typeof returned === 'function' ? returned : null
    loading.value = false
  } catch (e) {
    if (!disposed) showError((e as Error)?.message ?? '插件页面加载失败')
  }
})

onBeforeUnmount(() => {
  disposed = true
  if (toastTimer) clearTimeout(toastTimer)
  try {
    cleanup?.()
  } catch {
    /* 插件清理失败不能阻断宿主关闭弹窗 */
  }
  cleanup = null
})
</script>

<style scoped>
.plugin-page-host {
  min-height: 160px;
}
.plugin-page-mount {
  min-height: 160px;
}
.plugin-page-mount.hidden {
  display: none;
}
/* 提示条吃全局 .alert.*；本地类只补与挂载区的垂直间距 */
.plugin-page-error,
.plugin-toast {
  margin: 0 0 var(--space-2);
}
</style>
