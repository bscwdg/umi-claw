<template>
  <div class="qa-page">
    <header class="qa-header">
      <h1>💬 工作问答</h1>
      <span class="text-muted text-sm">基于你的工作记忆，没有依据会明说，不编造</span>
    </header>

    <!-- 对话区 -->
    <div ref="listRef" class="card conversation">
      <div v-if="!messages.length" class="empty">
        <p>问我关于你工作的事，比如「我今天推进了什么？」</p>
      </div>

      <div v-for="(m, i) in messages" :key="i" class="msg" :class="m.role">
        <div class="bubble">
          <span v-if="m.role === 'user'">🧑</span><span v-else>🤖</span>
          <span class="msg-text">{{ m.text || (m.role === 'assistant' && stream.running.value ? '…' : '') }}</span>
        </div>
      </div>

      <!-- 失败三态：网关/模型没响应 · 模型一直不出字 · 生成太慢已中止（判别见 domain/streamFailure.ts） -->
      <div v-if="failure" class="error-box failure-box">
        <span>
          {{ failure.text }}<span v-if="failure.detail" class="text-muted text-sm">（{{ failure.detail }}）</span>
        </span>
        <button class="btn btn-primary" :disabled="stream.running.value" @click="retry">重试</button>
      </div>
    </div>

    <!-- 输入区 -->
    <div class="card qa-input">
      <input
        v-model="question"
        class="form-input"
        placeholder="问点什么…（回车发送）"
        :disabled="stream.running.value"
        @keydown.enter="ask"
      />
      <button
        v-if="stream.running.value"
        class="btn btn-danger"
        @click="stop"
      >停止</button>
      <button v-else class="btn btn-primary" :disabled="!question.trim()" @click="ask">发送</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { workApi } from '../../../shared/hostBridge'
import { useRoute } from 'vue-router'
import { useWorkStream } from '../composables/useWorkStream'
import { useToast } from '../../../../plugin-sdk/src/client-official'
import { describeStreamFailure, type WorkStreamFailureView } from '../../domain/streamFailure'

interface Msg {
  role: 'user' | 'assistant'
  text: string
}

const route = useRoute()
const { showToast } = useToast()
const stream = useWorkStream()

const messages = ref<Msg[]>([])
const question = ref('')
const listRef = ref<HTMLElement | null>(null)
/** 最近一次失败（三态文案，只按 code + details.reason 判别） */
const failure = ref<WorkStreamFailureView | null>(null)
/** 上一次提问：重试复用它，不重复插 user 气泡 */
const lastQuestion = ref('')

async function scrollBottom(): Promise<void> {
  await nextTick()
  if (listRef.value) listRef.value.scrollTop = listRef.value.scrollHeight
}

async function ask(): Promise<void> {
  await runAsk(question.value.trim(), true)
}

/** 重试上一次提问：用户气泡已在列表里，只补一条新的 assistant 气泡 */
async function retry(): Promise<void> {
  const q = lastQuestion.value
  if (!q || stream.running.value) return
  await runAsk(q, false)
}

async function runAsk(q: string, pushUser: boolean): Promise<void> {
  if (!q || stream.running.value) return
  failure.value = null
  lastQuestion.value = q
  if (pushUser) {
    messages.value.push({ role: 'user', text: q })
    question.value = ''
  }
  messages.value.push({ role: 'assistant', text: '' })
  await scrollBottom()

  // 增量实时写进最后一条 assistant
  const stopWatch = watchDelta((d: string) => {
    const last = messages.value[messages.value.length - 1]
    if (last && last.role === 'assistant') {
      last.text = stream.text.value
      void scrollBottom()
    }
  })

  try {
    const res = await workApi().qa.ask({ question: q })
    stream.bind(res.runId)
    const done = await stream.done
    const last = messages.value[messages.value.length - 1]
    if (last) last.text = done.text || stream.text.value
    if (done.aborted) showToast('已停止', 'warning')
  } catch (e: any) {
    // 失败收口：撤回半截 assistant 气泡（失败不留在对话里被当回答），
    // 三态文案只按 code + details.reason 判别，不解析 message
    const last = messages.value[messages.value.length - 1]
    if (last && last.role === 'assistant') messages.value.pop()
    failure.value = describeStreamFailure(e)
  } finally {
    stopWatch()
    stream.reset()
    await scrollBottom()
  }
}

// 简单的 delta 轮询订阅（stream.text 是 ref；用 watch 更地道，这里直接 watch）
import { watch } from 'vue'
function watchDelta(cb: (d: string) => void): () => void {
  return watch(stream.text, (v) => cb(v))
}

async function stop(): Promise<void> {
  try {
    if (stream.runId.value) await workApi().qa.abortAsk(stream.runId.value)
  } catch (e: any) {
    showToast(`停止失败：${e.message}`, 'error')
  }
}

// 路由切走：在途流先中止（避免白烧 token），再移除 IPC 监听器
onBeforeUnmount(() => {
  const rid = stream.runId.value
  if (rid) void workApi().qa.abortAsk(rid)
  stream.unsubscribe()
})

onMounted(async () => {
  // 从今日页/路由带过来的预填问题
  const pre = route.query.q
  if (typeof pre === 'string' && pre.trim()) {
    question.value = pre
    await ask()
  }
})
</script>

<style scoped>
.qa-page { display: flex; flex-direction: column; gap: 16px; height: 100%; }
.qa-header { display: flex; flex-direction: column; gap: 4px; }

.conversation {
  flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 14px;
  min-height: 240px;
}
.empty { color: var(--text-muted); font-size: 13px; text-align: center; padding: 40px 0; }

.msg.user { display: flex; justify-content: flex-end; }
.msg.assistant { display: flex; justify-content: flex-start; }
.bubble {
  display: inline-flex; gap: 8px; align-items: flex-start;
  max-width: 78%; padding: 10px 14px; border-radius: var(--radius-md);
  font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-word;
}
.msg.user .bubble { background: var(--accent-muted); color: var(--text-primary); }
.msg.assistant .bubble { background: var(--bg-base); border: 1px solid var(--border-muted); }
.msg-text { flex: 1; }
.error-box { color: var(--red); font-size: 13px; padding: 8px; border: 1px solid var(--red); border-radius: var(--radius-sm); }
.failure-box { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

.qa-input { display: flex; gap: 10px; padding: 12px 16px; align-items: center; }
</style>
