<template>
  <transition name="fade">
    <div
      v-if="visible && entry"
      class="modal-overlay"
      :class="{ 'approval-dialog-closing': !visible }"
    >
      <div
        class="modal-card modal-lg approval-dialog-card"
        role="dialog"
        aria-modal="true"
        aria-label="工具权限审批"
      >
        <div class="modal-header approval-dialog-head">
          <span class="modal-icon">🛡️</span>
          <h4>操作权限审批</h4>
          <span v-if="total > 1" class="badge badge-yellow">{{ index + 1 }} / {{ total }}</span>
          <button
            type="button"
            class="btn btn-icon btn-sm approval-dialog-close"
            title="关闭审批弹窗（暂不决定，保留待审批）"
            aria-label="关闭审批弹窗"
            :disabled="busy || !visible"
            @click="emit('later')"
          >
            ✕
          </button>
        </div>

        <div class="modal-body approval-dialog-body">
          <p class="approval-dialog-tip">
            有外部 Agent 或插件请求执行以下操作。批准后只放行<strong>这一次</strong>调用，不会永久放行；超时未决定会被网关拒绝。
          </p>

          <p v-if="source === 'cli'" class="alert alert-warning approval-dialog-source-warn">
            审批路由当前未连接（回退只读查询）：参数详情可能不完整，请谨慎核对后再决定。
          </p>

          <div class="approval-dialog-meta text-muted text-sm">
            <span>来源类型：<code>{{ entry.kind }}</code></span>
            <span v-if="entry.toolName"> · 工具：<code>{{ entry.toolName }}</code></span>
            <span> · Agent：{{ entry.agent || '未知' }}</span>
          </div>
          <p v-if="entry.session" class="approval-dialog-session text-muted text-sm">{{ entry.session }}</p>

          <p class="approval-dialog-summary">{{ entry.summary }}</p>
          <p v-if="entry.summaryTruncated" class="text-muted text-sm">
            上方摘要已截断，请以下方参数详情为准核对。
          </p>

          <div v-if="detailText" class="approval-dialog-detail-wrap">
            <p class="approval-dialog-label text-sm">命令 / 参数详情：</p>
            <pre class="approval-dialog-detail">{{ detailText }}</pre>
            <p v-if="entry.detailTruncated || detailTruncated" class="text-muted text-sm">
              详情过长已截断显示；如需核对完整原文，可点「暂不决定」后前往 OpenClaw 控制台查看。
            </p>
          </div>

          <p class="text-muted text-sm">剩余处理时间：{{ remainingText }}</p>

          <div v-if="total > 1" class="approval-dialog-pager">
            <button type="button" class="btn btn-sm" :disabled="busy" @click="emit('step', -1)">
              上一条
            </button>
            <span class="text-muted text-sm">共 {{ total }} 条等待你决定</span>
            <button type="button" class="btn btn-sm" :disabled="busy" @click="emit('step', 1)">
              下一条
            </button>
          </div>

          <div v-if="error" class="alert alert-danger">{{ error }}</div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" :disabled="busy || !visible" @click="emit('later')">暂不决定</button>
          <button type="button" class="btn" :disabled="busy || !visible" @click="emit('resolve', entry.id, 'deny')">拒绝</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="busy || !visible"
            @click="emit('resolve', entry.id, 'allow-once')"
          >
            {{ busy ? '提交中…' : '允许一次' }}
          </button>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatApprovalDetailWithMeta } from '../../approvalDialogFormat'
import { shouldDismissApprovalOnEsc, type ApprovalDialogItem } from '../../approvalDialogState'

const props = withDefaults(
  defineProps<{
    visible: boolean
    entry: ApprovalDialogItem | null
    index: number
    total: number
    busy?: boolean
    error?: string
    source?: string
  }>(),
  {
    busy: false,
    error: '',
    source: ''
  }
)

const emit = defineEmits<{
  (e: 'resolve', id: string, decision: 'allow-once' | 'deny'): void
  (e: 'later'): void
  (e: 'step', delta: number): void
}>()

const nowMs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function stopTimer(): void {
  if (timer) clearInterval(timer)
  timer = null
}

// 只在弹窗实际可见时跑秒表：弹窗隐藏期间不空转定时器（组件在 App.vue 常驻挂载）
watch(
  () => props.visible && Boolean(props.entry),
  (active) => {
    stopTimer()
    if (active) {
      nowMs.value = Date.now()
      timer = setInterval(() => {
        nowMs.value = Date.now()
      }, 1000)
    }
  },
  { immediate: true }
)

const detailMeta = computed(() => formatApprovalDetailWithMeta(props.entry?.detail))
const detailText = computed(() => detailMeta.value.text)
const detailTruncated = computed(() => detailMeta.value.truncated)

const remainingText = computed(() => {
  const expires = props.entry?.expiresAtMs
  if (!expires || !Number.isFinite(expires)) return '未知'
  const seconds = Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
  if (seconds <= 0) return '即将超时'
  if (seconds >= 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  return `${seconds} 秒`
})

function onKeydown(event: KeyboardEvent): void {
  const canDismiss = shouldDismissApprovalOnEsc(event, {
    visible: props.visible,
    hasEntry: Boolean(props.entry),
    busy: Boolean(props.busy)
  })
  if (!canDismiss) return
  event.preventDefault()
  // 捕获阶段 + stopImmediatePropagation：阻止同一 Esc 传到下层 ModalShell（bubble 监听）或其它 window 监听器
  event.stopImmediatePropagation()
  emit('later')
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('keydown', onKeydown, true)
}

onBeforeUnmount(() => {
  stopTimer()
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('keydown', onKeydown, true)
  }
})
</script>

<style scoped>
.approval-dialog-closing {
  pointer-events: none;
}
.approval-dialog-head h4 {
  flex: 1;
}
.approval-dialog-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.approval-dialog-tip {
  margin: 0;
  line-height: var(--leading-normal);
  color: var(--text-secondary);
}
.approval-dialog-source-warn {
  margin: 0;
}
.approval-dialog-meta {
  line-height: var(--leading-normal);
}
.approval-dialog-session {
  margin: 0;
  word-break: break-all;
}
.approval-dialog-summary {
  margin: 0;
  line-height: var(--leading-normal);
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-primary);
}
.approval-dialog-detail-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.approval-dialog-label {
  margin: 0;
  color: var(--text-secondary);
}
.approval-dialog-detail {
  margin: 0;
  padding: var(--space-3);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  max-height: 260px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-primary);
}
.approval-dialog-pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
</style>
