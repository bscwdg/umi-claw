<template>
  <div class="page-container reports-page">
    <header class="page-head">
      <h1>📊 报告</h1>
      <div class="header-actions">
        <button class="btn" :disabled="stream.running.value" @click="generate('daily')">生成日报</button>
        <button class="btn" :disabled="stream.running.value" @click="generate('weekly')">生成周报</button>
      </div>
    </header>

    <div class="reports-layout">
      <!-- 左：报告列表 -->
      <section class="card list-col">
        <div class="tabs">
          <button
            v-for="t in tabs"
            :key="t.id"
            class="tab"
            :class="{ active: filter === t.id }"
            @click="setFilter(t.id)"
          >
            {{ t.label }}
            <span v-if="counts[t.id]" class="tab-count">{{ counts[t.id] }}</span>
          </button>
        </div>

        <ul class="report-list">
          <li
            v-for="r in filteredList"
            :key="r.id"
            class="card card-compact report-row"
            :class="{ active: currentId === r.id }"
            @click="select(r.id)"
          >
            <div class="row-main">
              <span class="type-tag">{{ r.type === 'daily' ? '日报' : '周报' }}</span>
              <span class="period">{{ r.period }}</span>
            </div>
            <span class="badge" :class="r.status === 'confirmed' ? 'badge-green' : 'badge-yellow'">
              {{ r.status === 'confirmed' ? '已确认' : '草稿' }}
            </span>
          </li>
        </ul>
        <div v-if="!list.length" class="empty-card">
          <p class="empty-desc">暂无报告，点右上角生成</p>
        </div>
      </section>

      <!-- 右：报告详情 -->
      <section class="card detail-col">
        <!-- 流式生成中：独立于 detail 渲染。否则进页未选中报告时点生成，
             detail 被置空 → 1–3 分钟生成期右栏只剩空占位，流文本和停止按钮都看不到 -->
        <template v-if="stream.running.value">
          <div class="detail-head">
            <div class="detail-title">
              <h2>{{ generatingLabel }}</h2>
            </div>
          </div>
          <div class="generating">
            <div class="stream-text">{{ stream.text.value }}<span class="caret">▍</span></div>
          </div>
          <div class="detail-actions">
            <button class="btn btn-danger" @click="abort">停止生成</button>
          </div>
        </template>

        <div v-else-if="!detail && failureDismissed" class="empty-card detail-empty">
          <p class="empty-desc">本次生成失败，已收起错误提示；可重新选择报告或再次生成。</p>
        </div>
        <div v-else-if="!detail && !failure" class="empty-card detail-empty">
          <p class="empty-desc">选择一份报告查看，或生成新报告</p>
        </div>

        <template v-else>
          <!-- 失败三态：网关/模型没响应 · 模型一直不出字 · 生成太慢已中止（判别见 domain/streamFailure.ts）。
               失败不落半截报告：主进程只在成功时追加 generation，这里只提示 + 重试 -->
          <DismissibleAlert
            v-if="failure"
            type="danger"
            class="failure-box"
            @dismiss="dismissFailure"
          >
            <span>
              {{ failure.text }}<span v-if="failure.detail" class="text-muted text-sm">（{{ failure.detail }}）</span>
            </span>
            <button class="btn btn-primary" :disabled="stream.running.value" @click="retry">重试</button>
          </DismissibleAlert>

          <template v-if="detail">
            <div class="detail-head">
              <div class="detail-title">
                <h2>{{ detail.type === 'daily' ? '日报' : '周报' }} · {{ detail.period }}</h2>
              </div>
              <div class="version-tabs" v-if="detail.versions.length > 1">
                <button
                  v-for="v in [...detail.versions].reverse()"
                  :key="v.version"
                  class="version-btn"
                  :class="{ active: selectedVersion === v.version }"
                  @click="selectVersion(v.version)"
                >v{{ v.version }}</button>
              </div>
            </div>

            <textarea
              v-if="detail.status === 'draft'"
              v-model="editingContent"
              class="form-textarea editor"
              placeholder="报告内容…"
            ></textarea>
            <div v-else class="readonly-content">{{ versionContent }}</div>

            <!-- 操作 -->
            <div class="detail-actions">
              <template v-if="detail.status === 'draft'">
                <button class="btn" @click="saveDraft">保存草稿</button>
                <button class="btn btn-primary" @click="confirm">确认报告</button>
                <button class="btn btn-ghost" @click="regenerate">重生成</button>
              </template>
              <template v-else>
                <button class="btn btn-ghost" @click="regenerate">重生成（新版本）</button>
              </template>
            </div>
          </template>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { workApi } from '../../../shared/hostBridge'
import { useRoute, useRouter } from 'vue-router'
import type { ReportDetail, ReportSummary } from '../../domain/reportManager'
import { useWorkStream } from '../composables/useWorkStream'
import { useToast } from '@umi/plugin-sdk/client-official'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import { describeStreamFailure, type WorkStreamFailureView } from '../../domain/streamFailure'

const route = useRoute()
const { showToast } = useToast()
const stream = useWorkStream()

const list = ref<ReportSummary[]>([])
const detail = ref<ReportDetail | null>(null)
const currentId = ref<string | null>(null)
const filter = ref<'all' | 'daily' | 'weekly'>('all')
const selectedVersion = ref<number | null>(null)
const editingContent = ref('')
/** 最近一次失败（三态文案）；失败不展示半截报告 */
const failure = ref<WorkStreamFailureView | null>(null)
const failureDismissed = ref(false)

function dismissFailure(): void {
  failure.value = null
  failureDismissed.value = true
}
/** 上一次生成意图：重试按它重放（生成日报/周报 或 重生成某报告） */
const lastAction = ref<{ type: 'daily' | 'weekly' } | { regenerateId: string } | null>(null)

const tabs = [
  { id: 'all', label: '全部' },
  { id: 'daily', label: '日报' },
  { id: 'weekly', label: '周报' }
] as const

const filteredList = computed(() =>
  filter.value === 'all' ? list.value : list.value.filter((r) => r.type === filter.value)
)
const counts = computed<Record<string, number>>(() => ({
  all: list.value.length,
  daily: list.value.filter((r) => r.type === 'daily').length,
  weekly: list.value.filter((r) => r.type === 'weekly').length
}))

const versionContent = computed(() => {
  if (!detail.value) return ''
  const v = detail.value.versions.find((x) => x.version === selectedVersion.value)
  return v?.content ?? detail.value.content ?? ''
})

/** 正在生成的报告类型（决定生成中标题文案） */
const generatingType = ref<'daily' | 'weekly'>('daily')
const generatingLabel = computed(() =>
  generatingType.value === 'daily' ? '正在生成日报…' : '正在生成周报…'
)

/** 本地今天 YYYY-MM-DD（与主进程 daily period 同口径） */
function todayStr(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

async function loadList(): Promise<void> {
  list.value = await workApi().reports.list({ limit: 200 })
}

async function select(id: string): Promise<void> {
  currentId.value = id
  try {
    detail.value = await workApi().reports.get(id)
    selectedVersion.value = detail.value.versions[detail.value.versions.length - 1]?.version ?? null
    editingContent.value = detail.value.content ?? ''
  } catch (e: any) {
    showToast(`加载失败：${e.message}`, 'error')
  }
}

function setFilter(id: 'all' | 'daily' | 'weekly'): void {
  filter.value = id
}

async function generate(type: 'daily' | 'weekly'): Promise<void> {
  lastAction.value = { type }
  await runGenerate(type)
}

/** 重试上一次生成意图（生成日报/周报，或重生成某个报告） */
async function retry(): Promise<void> {
  const action = lastAction.value
  if (!action) return
  if ('type' in action) await runGenerate(action.type)
  else await runRegenerate(action.regenerateId)
}

async function runGenerate(type: 'daily' | 'weekly'): Promise<void> {
  failure.value = null
  failureDismissed.value = false
  generatingType.value = type
  try {
    const res = await workApi().reports.generate({ type })
    stream.bind(res.runId)
    currentId.value = res.reportId
    await stream.done
    await loadList()
    await select(res.reportId)
    showToast(type === 'daily' ? '日报草稿已生成' : '周报草稿已生成', 'success')
  } catch (e: any) {
    // 失败不落半截报告（主进程只在成功时追加 generation）；三态文案只按 code + reason 判别
    failure.value = describeStreamFailure(e)
  } finally {
    stream.reset()
  }
}

async function abort(): Promise<void> {
  if (stream.runId.value) await workApi().reports.abortGenerate(stream.runId.value)
}

// 路由切走：在途流先中止（避免白烧 token），再移除 IPC 监听器
onBeforeUnmount(() => {
  const rid = stream.runId.value
  if (rid) void workApi().reports.abortGenerate(rid)
  stream.unsubscribe()
})

async function saveDraft(): Promise<void> {
  if (!detail.value) return
  await workApi().reports.saveDraft(detail.value.id, editingContent.value)
  showToast('草稿已保存', 'success')
  await select(detail.value.id)
}

async function confirm(): Promise<void> {
  if (!detail.value) return
  const reportId = detail.value.id
  // 先保存编辑内容，再确认。
  // confirm 的 IPC 契约是 (id: string)（主进程走 requireId），传整个 detail 对象
  // 会被判成非字符串 → VALIDATION_ERROR，「确认报告」按钮点了必炸
  await workApi().reports.saveDraft(reportId, editingContent.value)
  await workApi().reports.confirm(reportId)
  await loadList()
  await select(reportId)
  showToast('报告已确认', 'success')
}

async function regenerate(): Promise<void> {
  if (!detail.value) return
  lastAction.value = { regenerateId: detail.value.id }
  await runRegenerate(detail.value.id)
}

async function runRegenerate(id: string): Promise<void> {
  failure.value = null
  failureDismissed.value = false
  generatingType.value = detail.value?.type === 'weekly' ? 'weekly' : 'daily'
  try {
    const res = await workApi().reports.regenerate(id)
    stream.bind(res.runId)
    await stream.done
    await loadList()
    await select(res.reportId)
    showToast('新版本已生成', 'success')
  } catch (e: any) {
    failure.value = describeStreamFailure(e)
  } finally {
    stream.reset()
  }
}

function selectVersion(v: number): void {
  selectedVersion.value = v
}

onMounted(async () => {
  await loadList()
  const qid = typeof route.query.id === 'string' ? route.query.id : null
  if (qid) {
    await select(qid)
  } else {
    // 进来默认选中今天：今天的日报已存在就选中，右栏不再是空白占位
    const todays = list.value.find((r) => r.type === 'daily' && r.period === todayStr())
    if (todays) await select(todays.id)
  }
  // 从今日页/路由带过来的生成意图
  if (route.query.target === 'report') await generate('daily')
})
</script>

<style scoped>
/* 页面骨架吃全局 .page-container/.page-head；本地只留布局修饰 */
.reports-page { height: 100%; }
.header-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }

.reports-layout { display: grid; grid-template-columns: minmax(240px, 280px) minmax(0, 1fr); gap: var(--space-4); flex: 1; min-height: 0; }

.list-col { display: flex; flex-direction: column; gap: var(--space-3); overflow: hidden; }
.tabs { display: flex; gap: var(--space-1); }
.tab {
  flex: 1; padding: 6px; border: 1px solid var(--border); background: var(--bg-base);
  color: var(--text-secondary); border-radius: var(--radius-sm); font-size: var(--text-xs); cursor: pointer;
}
.tab.active { background: var(--accent-muted); color: var(--accent-text); border-color: var(--accent-text); }
.tab-count { margin-left: var(--space-1); opacity: 0.7; }

.report-list { list-style: none; display: flex; flex-direction: column; gap: var(--space-2); overflow-y: auto; }
.report-row {
  display: flex; align-items: center; justify-content: space-between; cursor: pointer;
}
.report-row.active { border-color: var(--accent-text); background: var(--accent-muted); }
.row-main { display: flex; align-items: center; gap: var(--space-2); }
.type-tag { font-size: var(--text-xs); color: var(--accent-text); }
.period { font-size: var(--text-sm); }

.detail-col { display: flex; flex-direction: column; gap: var(--space-3); min-height: 0; }
.detail-empty { flex: 1; justify-content: center; }
.detail-head { display: flex; align-items: center; justify-content: space-between; }
.version-tabs { display: flex; gap: var(--space-1); }
.version-btn {
  padding: 5px 10px; font-size: var(--text-xs); border: 1px solid var(--border);
  background: var(--bg-base); color: var(--text-secondary); border-radius: var(--radius-sm); cursor: pointer;
}
.version-btn.active { border-color: var(--accent-text); color: var(--accent-text); }

.editor { flex: 1; min-height: 200px; resize: none; line-height: var(--leading-relaxed); }
.readonly-content { flex: 1; overflow-y: auto; white-space: pre-wrap; line-height: var(--leading-relaxed); font-size: var(--text-sm); }
.generating { flex: 1; overflow-y: auto; }
.stream-text { font-size: var(--text-sm); line-height: var(--leading-relaxed); white-space: pre-wrap; }
.caret { color: var(--accent-text); animation: blink 1s step-end infinite; }
@keyframes blink { 50% { opacity: 0; } }

.detail-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.failure-box { justify-content: space-between; }
.failure-box > span { flex: 1; }
</style>
