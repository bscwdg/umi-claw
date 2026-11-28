<!-- src/views/components/DiagnosticErrorBar.vue —— 全局 IPC 失败错误条 + 「复制诊断信息」 -->
<!-- 为什么在宿主壳：任何页面都可能收到 IPC 失败信封；统一在 App.vue 挂一条，用户不用 -->
<!-- 去翻运行日志页找。Logs.vue 体量大且被并行占用，这里不动它。 -->
<template>
  <div v-if="failure" class="alert alert-danger diagnostic-error-bar">
    <span class="diagnostic-error-bar-text">
      操作失败：{{ failure.message }}（{{ failure.code }}）
    </span>
    <div class="diagnostic-error-actions">
      <button class="btn btn-sm" @click="copyDiagnostics">
        {{ copied ? '已复制' : '复制诊断信息' }}
      </button>
      <button class="btn btn-sm" @click="dismiss">关闭</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { buildDiagnosticText } from '@/renderer/diagnosticText'

/** 与 preload 的 IpcFailure 同形（渲染端按 code 分支，不读 message 判类型） */
interface IpcFailure {
  channel: string
  code: string
  message: string
  traceId?: string
  runId?: string
  at: number
}

interface DiagnosticsApi {
  lastError?: () => IpcFailure | null
  clearError?: () => void
  onError?: (cb: (failure: IpcFailure) => void) => () => void
}

const props = defineProps<{ version?: string }>()

const failure = ref<IpcFailure | null>(null)
const copied = ref(false)
let unsubscribe: (() => void) | null = null
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/** preload 未更新（旧包）时 diagnostics 可能没有新增方法：全部可选调用，不阻塞挂载 */
function diagnosticsApi(): DiagnosticsApi | undefined {
  return (window.api as { diagnostics?: DiagnosticsApi } | undefined)?.diagnostics
}

onMounted(() => {
  const api = diagnosticsApi()
  const last = api?.lastError?.()
  if (last) failure.value = last
  // 订阅后「最近一次失败」实时替换错误条；旧的定时器由 watch 式赋值自行失效
  unsubscribe = api?.onError?.((next) => {
    failure.value = next
    copied.value = false
  }) ?? null
})

onUnmounted(() => {
  unsubscribe?.()
  if (copiedTimer) clearTimeout(copiedTimer)
})

function dismiss(): void {
  failure.value = null
  copied.value = false
  diagnosticsApi()?.clearError?.()
}

/**
 * 复制诊断信息：版本/时间/错误码/traceId/runId（有则带）。
 * **绝不复制 message/details**（可能含会话正文或用户绝对路径），文案由纯函数统一生成。
 */
async function copyDiagnostics(): Promise<void> {
  const current = failure.value
  if (!current) return
  const text = buildDiagnosticText({
    version: props.version,
    time: current.at,
    code: current.code,
    traceId: current.traceId,
    runId: current.runId
  })
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      legacyCopy(text)
    }
    markCopied()
  } catch {
    // file:// 等场景 clipboard API 不可用：退回 textarea + execCommand
    try {
      legacyCopy(text)
      markCopied()
    } catch {
      // 复制彻底失败时保持按钮原状，用户可重试（不弹错误弹窗，避免二次打扰）
    }
  }
}

function markCopied(): void {
  copied.value = true
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copied.value = false
  }, 2000)
}

function legacyCopy(text: string): void {
  const textarea = document.createElement('textarea')
  textarea.value = text
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  document.body.removeChild(textarea)
}
</script>

<style scoped>
/* 形态对齐 App.vue 里的 .app-banner（那个 class 的作用域在父组件，进不来子组件） */
.diagnostic-error-bar {
  border-radius: 0;
  justify-content: space-between;
  gap: var(--space-3);
}
.diagnostic-error-bar-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.diagnostic-error-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}
</style>
