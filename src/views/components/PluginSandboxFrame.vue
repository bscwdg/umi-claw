<!-- src/views/components/PluginSandboxFrame.vue —— Phase-3 第三方 UI 沙箱容器（C7 spike 原型）
     第三方 UI 不进入宿主 Vue 树：只用 sandboxed iframe + postMessage 能力桥。
     - 只给 allow-scripts，绝不给 allow-same-origin（否则等同于宿主页面脚本）；
     - 文档 CSP 固定 default-src 'none'（见 pluginSandboxProtocol.buildSandboxDocument）；
     - init（主题/语言）只在插件文档发来 ready 后发送：自导航到远程页不会收到 init 泄漏；
     - 导航拦截/MessageChannel/nonce 属正式接线（spike 边界见 PLAN-5.0 C7 结论）。 -->
<template>
  <iframe
    ref="frame"
    class="plugin-sandbox-frame"
    :title="title"
    :srcdoc="srcdoc"
    sandbox="allow-scripts"
    :style="{ height }"
    referrerpolicy="no-referrer"
    loading="lazy"
    @load="onLoad"
  ></iframe>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  buildSandboxDocument,
  createSandboxHostBridge,
  sanitizeSandboxTheme,
  type SandboxHostBridge,
  type SandboxTheme
} from '@/renderer/pluginSandboxProtocol'

const props = withDefaults(
  defineProps<{
    pluginId: string
    title: string
    /** 插件自己构建出的 HTML（spike 阶段直接 srcdoc；正式版需签名构建产物） */
    pluginHtml: string
    /** 只允许 iframe 调用的该插件 main 方法；空 = 全拒 */
    allowedMethods?: readonly string[]
    theme?: SandboxTheme
    allowedRoutes?: readonly string[]
    locale?: string
    invoke?: (method: string, payload: unknown) => Promise<unknown>
    navigate?: (path: string) => void
  }>(),
  {
    allowedMethods: () => [],
    theme: () => ({}),
    allowedRoutes: () => [],
    locale: 'zh-CN',
    invoke: undefined,
    navigate: undefined
  }
)

const frame = ref<HTMLIFrameElement | null>(null)
const frameHeight = ref(320)
const ready = ref(false)
let bridge: SandboxHostBridge | null = null

const safeTheme = computed(() => sanitizeSandboxTheme(props.theme))
const srcdoc = computed(() => buildSandboxDocument(props.pluginHtml, safeTheme.value))
const height = computed(() => `${Math.max(80, Math.min(4096, frameHeight.value))}px`)

/** 每次文档 load 重建协议桥：旧桥 dispose 后迟到回包不会投给新文档 */
function rebuildBridge(): void {
  bridge?.dispose()
  bridge = createSandboxHostBridge({
    pluginId: props.pluginId,
    allowedMethods: props.allowedMethods,
    getFrameWindow: () => frame.value?.contentWindow ?? null,
    postMessage: (message) => {
      frame.value?.contentWindow?.postMessage(message, '*')
    },
    invoke: async (method, payload) => {
      if (!props.invoke) throw new Error('sandbox-invoke-not-wired')
      return await props.invoke(method, payload)
    },
    allowedRoutes: props.allowedRoutes,
    onNavigate: (path) => props.navigate?.(path),
    onResize: (value) => {
      frameHeight.value = value
    },
    onReady: () => {
      ready.value = true
      // 只有发来 ready 的文档才配收到主题/语言；远程页自导航不会发 ready
      bridge?.sendInit(safeTheme.value, props.locale)
    }
  })
}

function onLoad(): void {
  ready.value = false
  frameHeight.value = 320
  rebuildBridge()
}

function onMessage(event: MessageEvent): void {
  bridge?.handle(event)
}

onMounted(() => {
  rebuildBridge()
  window.addEventListener('message', onMessage)
})

onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  bridge?.dispose()
  bridge = null
})

defineExpose({ ready, height })
</script>

<style scoped>
.plugin-sandbox-frame {
  width: 100%;
  min-height: 80px;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
  background: var(--surface-1);
  color-scheme: light dark;
}
</style>
