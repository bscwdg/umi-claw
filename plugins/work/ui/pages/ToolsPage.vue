<template>
  <div class="page-container tools-page">
    <header class="page-head">
      <div>
        <h1>🧰 AI 工具箱</h1>
        <p class="page-sub">只处理你已有的文本；加工型不落记录，产出型进候选</p>
      </div>
    </header>

    <div class="tools-layout">
      <!-- 左：工具列表 -->
      <section class="card tool-col">
        <ul class="tool-list">
          <li
            v-for="t in tools"
            :key="t.id"
            class="card card-compact tool-row"
            :class="{ active: selectedId === t.id }"
            @click="selectTool(t.id)"
          >
            <div class="tool-main">
              <span class="tool-label">{{ t.label }}</span>
              <span class="badge" :class="t.kind === 'productive' ? 'badge-blue' : ''">
                {{ t.kind === 'productive' ? '产出型' : '加工型' }}
              </span>
            </div>
            <span class="tool-desc">{{ t.description }}</span>
          </li>
        </ul>
      </section>

      <!-- 右：操作区 -->
      <section class="card work-col">
        <div class="work-head">
          <h2>{{ current?.label }}</h2>
          <span class="text-muted text-sm">{{ current?.description }}</span>
        </div>

        <!-- 输入素材 -->
        <div class="source-block" v-if="!stream.running.value">
          <label class="form-label">原文 / 要点</label>
          <textarea
            v-model="sourceText"
            class="form-textarea source-area"
            :placeholder="placeholder"
          ></textarea>
        </div>

        <!-- 流式生成中 -->
        <div v-if="stream.running.value" class="stream-block">
          <div class="stream-text">{{ stream.text.value }}<span class="caret">▍</span></div>
        </div>

        <!-- 结果（加工型直接展示） -->
        <div v-if="resultText && !stream.running.value && current?.kind === 'processing'" class="result-block">
          <label class="form-label">结果（可复制）</label>
          <div class="card card-compact result-text">{{ resultText }}</div>
        </div>

        <!-- 产出型提示 -->
        <div v-if="productiveDone" class="alert alert-success">
          ✅ 结果已作为候选记录进入「待确认」，可在今日页确认；若提取出待办也会一并进入队列。
        </div>

        <!-- 失败三态：网关/模型没响应 · 模型一直不出字 · 生成太慢已中止（判别见 domain/streamFailure.ts） -->
        <DismissibleAlert
          v-if="failure"
          type="danger"
          class="failure-box"
          @dismiss="failure = null"
        >
          <span>
            {{ failure.text }}<span v-if="failure.detail" class="text-muted text-sm">（{{ failure.detail }}）</span>
          </span>
          <button class="btn btn-primary" :disabled="stream.running.value" @click="retry">重试</button>
        </DismissibleAlert>

        <!-- 操作 -->
        <div class="btn-row">
          <template v-if="stream.running.value">
            <button class="btn btn-danger" @click="abort">停止</button>
          </template>
          <template v-else>
            <button class="btn btn-primary" :disabled="!canRun" @click="run">运行</button>
            <button v-if="resultText" class="btn btn-ghost" @click="copy">复制结果</button>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { workApi } from '../../../shared/hostBridge'
import { useRoute } from 'vue-router'
import { useWorkStream } from '../composables/useWorkStream'
import { useToast } from '@umi/plugin-sdk/client-official'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import { describeStreamFailure, type WorkStreamFailureView } from '../../domain/streamFailure'

interface ToolInfo {
  id: string
  label: string
  kind: 'productive' | 'processing'
  needsSource: boolean
  description: string
}

const route = useRoute()
const { showToast } = useToast()
const stream = useWorkStream()

const tools = ref<ToolInfo[]>([])
const selectedId = ref<string | null>(null)
const sourceText = ref('')
const resultText = ref('')
const productiveDone = ref(false)
/** 最近一次失败（三态文案）；失败时清空半截结果 */
const failure = ref<WorkStreamFailureView | null>(null)
/** 上一次运行的入参：重试用同一工具 + 同一份素材 */
const lastRun = ref<{ toolId: string; text: string } | null>(null)

const current = computed(() => tools.value.find((t) => t.id === selectedId.value) ?? null)

const placeholder = computed(() => {
  if (!current.value) return ''
  if (current.value.id === 'email_draft') return '输入邮件要点…'
  if (current.value.needsSource) return '粘贴或输入待处理文本…'
  return '输入要点…'
})

const canRun = computed(() => {
  if (!current.value) return false
  if (current.value.needsSource) return sourceText.value.trim().length > 0
  return sourceText.value.trim().length > 0
})

function selectTool(id: string): void {
  selectedId.value = id
  resultText.value = ''
  productiveDone.value = false
  failure.value = null
  lastRun.value = null
}

async function run(): Promise<void> {
  if (!current.value) return
  lastRun.value = { toolId: current.value.id, text: sourceText.value }
  await execute()
}

/** 重试上一次运行：同一工具、同一份素材（素材还在输入框里，可改了再跑则走 run） */
async function retry(): Promise<void> {
  if (!lastRun.value || stream.running.value) return
  await execute()
}

async function execute(): Promise<void> {
  const req = lastRun.value
  if (!req) return
  const tool = tools.value.find((t) => t.id === req.toolId) ?? current.value
  resultText.value = ''
  productiveDone.value = false
  failure.value = null
  try {
    const res = await workApi().tools.run({ toolId: req.toolId, text: req.text })
    stream.bind(res.runId)
    const done = await stream.done
    if (tool?.kind === 'processing') {
      resultText.value = done.text || stream.text.value
    } else {
      productiveDone.value = true
    }
    if (done.aborted) showToast('已停止', 'warning')
  } catch (e: any) {
    // 失败不展示半截结果（产出型不进候选由主进程保证），三态文案只按 code + reason 判别
    resultText.value = ''
    productiveDone.value = false
    failure.value = describeStreamFailure(e)
  } finally {
    stream.reset()
  }
}

async function abort(): Promise<void> {
  if (stream.runId.value) await workApi().tools.abortRun(stream.runId.value)
}

// 路由切走：在途流先中止（避免白烧 token），再移除 IPC 监听器
onBeforeUnmount(() => {
  const rid = stream.runId.value
  if (rid) void workApi().tools.abortRun(rid)
  stream.unsubscribe()
})

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(resultText.value)
    showToast('已复制', 'success')
  } catch {
    showToast('复制失败，请手动选择', 'error')
  }
}

onMounted(async () => {
  tools.value = await workApi().tools.list()
  // 从今日页/路由预填
  const preTarget = typeof route.query.target === 'string' ? route.query.target : null
  const preText = typeof route.query.text === 'string' ? route.query.text : ''
  const idMap: Record<string, string> = {
    tool_minutes: 'minutes', tool_summary: 'summary', tool_translate: 'translate',
    tool_polish: 'polish', email_draft: 'email_draft'
  }
  selectedId.value = preTarget ? idMap[preTarget] ?? 'polish' : tools.value[0]?.id ?? null
  if (preText) sourceText.value = preText
})
</script>

<style scoped>
/* 页面骨架吃全局 .page-container/.page-head；本地只留布局修饰 */
.tools-page { height: 100%; }

.tools-layout { display: grid; grid-template-columns: minmax(240px, 280px) minmax(0, 1fr); gap: var(--space-4); flex: 1; min-height: 0; }

.tool-col { overflow-y: auto; }
.tool-list { list-style: none; display: flex; flex-direction: column; gap: var(--space-2); }
.tool-row {
  display: flex; flex-direction: column; gap: var(--space-2); cursor: pointer;
}
.tool-row.active { border-color: var(--accent-text); background: var(--accent-muted); }
.tool-main { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.tool-label { font-size: var(--text-sm); font-weight: 500; }
.tool-desc { font-size: var(--text-xs); color: var(--text-muted); }

.work-col { display: flex; flex-direction: column; gap: var(--space-4); min-height: 0; }
.work-head { display: flex; flex-direction: column; gap: var(--space-1); }

.source-block { display: flex; flex-direction: column; gap: var(--space-2); flex: 1; min-height: 120px; }
.source-area { flex: 1; resize: none; line-height: var(--leading-relaxed); min-height: 200px; }

.stream-block { flex: 1; overflow-y: auto; }
.stream-text { font-size: var(--text-sm); line-height: var(--leading-relaxed); white-space: pre-wrap; }
.caret { color: var(--accent-text); animation: blink 1s step-end infinite; }
@keyframes blink { 50% { opacity: 0; } }

.result-block { display: flex; flex-direction: column; gap: var(--space-2); }
.result-text {
  font-size: var(--text-sm); line-height: var(--leading-relaxed);
  white-space: pre-wrap; max-height: 240px; overflow-y: auto;
}
.failure-box { justify-content: space-between; }
.failure-box > span { flex: 1; }
</style>
