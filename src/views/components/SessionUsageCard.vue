<!--
  src/views/components/SessionUsageCard.vue —— 控制台「模型用量（按会话累计）」卡片（PLAN-5.0-AI §3.4 Phase 2.5）

  口径（与 services/sessionUsage.ts 一致，文案必须显式告诉用户）：
    会话累计 · 按更新时间(updatedAt)归本地日 · totalTokens 含缓存/上下文 · 不是单次调用成本 · 不做 Images。
  数据经 IPC usage:sessions:summary 取，主进程侧 5 分钟缓存 + 单飞 + 失败降级，本组件只管展示与三态。
  样式约束（test/style-tokens.accept.mjs 只扫 SFC 的样式块）：颜色只在脚本里定义为常量，
  样式块不写裸 hex/rem、不重定义全局类、border-radius/font-size 一律走 token；
  注释里也不要出现样式结束标签字样，否则会被样式块切分正则误判。
-->
<template>
  <div class="card session-usage-card">
    <div class="su-head">
      <div>
        <h3>模型用量（按会话累计）</h3>
        <p class="text-muted text-sm su-caption">
          会话累计 · 按更新时间归日 · 含缓存/上下文 · 非单次调用成本
        </p>
      </div>
      <div class="su-controls">
        <!-- 维度切换：按真实模型 / 按归属桶（work/marketing/character/host/unknown/plugin:<id>） -->
        <div class="su-seg" role="group" aria-label="统计维度">
          <button
            v-for="opt in groupOptions"
            :key="opt.value"
            type="button"
            class="seg-btn"
            :class="{ active: groupBy === opt.value }"
            @click="switchGroup(opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
        <select v-model="modelFilter" class="form-select su-model-select" @change="load">
          <option value="">全部模型</option>
          <option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
        </select>
      </div>
    </div>

    <div class="su-range-row">
      <div class="su-quick">
        <button
          v-for="d in quickRanges"
          :key="d"
          type="button"
          class="btn btn-sm"
          :class="{ 'su-range-active': customRange === null && days === d }"
          @click="selectQuick(d)"
        >
          {{ d }} 天
        </button>
        <label class="su-custom">
          自定义
          <input v-model="customStart" type="date" class="form-input su-date" />
          <span class="text-muted">至</span>
          <input v-model="customEnd" type="date" class="form-input su-date" />
          <button type="button" class="btn btn-sm" @click="applyCustom">应用</button>
        </label>
      </div>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="load">刷新</button>
    </div>

    <!-- 四态：网关未就绪 / 加载 / 失败 / 空 / 数据。未 ready 时不发 CLI，避免冷启动期白等超时 -->
    <div v-if="!gatewayReady" class="su-state text-muted">
      网关启动中，就绪后自动加载会话用量…
    </div>
    <div v-else-if="loading" class="su-state text-muted">正在汇总会话用量（冷查询约 13 秒，受 5 分钟缓存约束）…</div>
    <div v-else-if="errorMsg" class="su-state">
      <span class="su-error-text">⚠️ {{ errorMsg }}</span>
      <button type="button" class="btn btn-sm" @click="load">重试</button>
    </div>
    <div v-else-if="!summary || summary.totals.sessionCount === 0" class="su-state text-muted">
      所选范围内暂无会话用量数据
    </div>
    <template v-else>
      <div class="su-summary-line text-muted text-sm">
        <span>会话 {{ summary.totals.sessionCount }} 个</span>
        <span>累计 totalTokens {{ formatNumber(summary.totals.totalTokens) }}</span>
        <span v-if="summary.totals.emptyTokenSessions > 0" class="su-empty-tokens">
          空 tokens {{ summary.totals.emptyTokenSessions }} 个（单列、不计入合计）
        </span>
        <span v-if="summary.stale" class="su-stale" title="本次刷新失败，展示的是上次成功数据">数据可能不是最新（stale）</span>
        <span class="su-fetched">更新于 {{ formatTime(summary.fetchedAt) }}</span>
      </div>

      <!-- 堆叠柱状图：一根柱 = 一天，段 = 该维度桶；零依赖手写 SVG -->
      <div class="su-chart-wrap">
        <svg class="su-chart" :viewBox="`0 0 ${chart.width} ${chart.height}`" role="img" aria-label="按天堆叠会话用量柱状图">
          <g v-for="bar in chart.bars" :key="bar.date">
            <rect
              v-for="seg in bar.segments"
              :key="seg.segment"
              :x="bar.x"
              :y="seg.y"
              :width="chart.barWidth"
              :height="seg.height"
              :fill="colorOf(seg.segment)"
            >
              <title>{{ tooltip(bar.date, seg) }}</title>
            </rect>
            <text :x="bar.x + chart.barWidth / 2" :y="chart.height - 4" class="su-axis-label">{{ shortDate(bar.date) }}</text>
          </g>
          <text v-if="chart.bars.length === 0" :x="chart.width / 2" :y="chart.height / 2" class="su-axis-label su-no-bar">
            范围内无按天数据
          </text>
        </svg>
      </div>

      <!-- 图例：unknown / __no_model__ 始终可见，不藏进「其它」 -->
      <div class="su-legend">
        <span v-for="seg in legendSegments" :key="seg" class="su-legend-item">
          <i class="su-swatch" :style="{ background: colorOf(seg) }"></i>
          {{ segmentLabel(seg) }}
        </span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import type { SessionUsageSummaryView } from '../../../electron/preload'

// ready 由父组件（Dashboard，持有 clawStore）通过 prop 注入，卡片不直接耦合 pinia，
// 既便于单测挂载，也保证「网关未就绪不发请求」的门禁可被外部驱动。
const props = defineProps<{ gatewayReady: boolean }>()

type GroupBy = 'model' | 'plugin'
interface ChartSeg {
  segment: string
  y: number
  height: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  sessionCount: number
  emptyTokenSessions: number
}
interface ChartBar {
  date: string
  x: number
  segments: ChartSeg[]
}

const MAX_DAYS = 30
const quickRanges = [1, 7, 30]
const groupOptions: Array<{ value: GroupBy; label: string }> = [
  { value: 'model', label: '按模型' },
  { value: 'plugin', label: '按插件' }
]

// 调色板只在脚本里定义：style-tokens 门禁只扫描 SFC 样式块，脚本常量不纳入硬编码色检查。
// 段数不固定（模型/桶数量动态），用 HSL 均匀取色 + 关键桶固定语义色，保证 unknown 醒目可识别。
const FIXED_COLORS: Record<string, string> = {
  unknown: '#f85149',
  __no_model__: '#8b949e',
  work: '#3fb950',
  marketing: '#f0883e',
  character: '#58a6ff',
  host: '#a371f7'
}
function colorOf(segment: string): string {
  if (FIXED_COLORS[segment]) return FIXED_COLORS[segment]
  if (segment.startsWith('plugin:')) return '#d29922'
  // 动态模型名：稳定哈希 → 色相，避免每次渲染颜色跳动
  let hash = 0
  for (let i = 0; i < segment.length; i++) hash = (hash * 31 + segment.charCodeAt(i)) >>> 0
  return `hsl(${hash % 360} 65% 55%)`
}

const KIND_LABELS: Record<string, string> = {
  work: '工作（work）',
  marketing: '营销（marketing）',
  character: '大肥鱼（character）',
  host: '宿主（host）',
  unknown: '未知（unknown）',
  __no_model__: '未知模型'
}
function segmentLabel(segment: string): string {
  if (KIND_LABELS[segment]) return KIND_LABELS[segment]
  if (segment.startsWith('plugin:')) return `插件 ${segment.slice('plugin:'.length)}`
  return segment
}

const { showToast } = useToast()
const loading = ref(false)
const errorMsg = ref('')
const summary = ref<SessionUsageSummaryView | null>(null)
const groupBy = ref<GroupBy>('model')
const modelFilter = ref('')
const days = ref(7)
const customRange = ref<{ startMs: number; endMs: number } | null>(null)
const customStart = ref('')
const customEnd = ref('')
// 单调递增的请求序号：快速切换维度/范围时，只采纳最后一次回包，防止旧请求后到覆盖新数据
let loadSeq = 0
// 首查守卫：网关未 ready 不发请求（冷启动期 CLI 连不上会白白超时）；ready 后只自动首查一次。
// 后续切换范围/维度/手动刷新不受此守卫限制（那时网关必然已就绪过）。
let initialLoadDone = false

const modelOptions = computed(() => summary.value?.models ?? [])
const legendSegments = computed(() => summary.value?.segments ?? [])

function formatNumber(n: number): string {
  return Number(n || 0).toLocaleString('zh-CN')
}
function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}
function shortDate(date: string): string {
  // YYYY-MM-DD → MM-DD，节省横轴空间
  return date.length === 10 ? date.slice(5) : date
}
function tooltip(date: string, seg: ChartSeg): string {
  return [
    `${date} · ${segmentLabel(seg.segment)}`,
    `会话数：${seg.sessionCount}`,
    `input：${formatNumber(seg.inputTokens)}`,
    `output：${formatNumber(seg.outputTokens)}`,
    `total（含缓存/上下文）：${formatNumber(seg.totalTokens)}`,
    seg.emptyTokenSessions > 0 ? `其中空 tokens：${seg.emptyTokenSessions}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

async function load() {
  // 网关未就绪不发 CLI（冷启动期连不上只会白等超时）；就绪后由 watcher 自动首查
  if (!props.gatewayReady) return
  const seq = ++loadSeq
  loading.value = true
  errorMsg.value = ''
  try {
    const params: {
      days?: number
      startMs?: number
      endMs?: number
      model?: string
      groupBy: GroupBy
    } = { groupBy: groupBy.value }
    if (customRange.value) {
      params.startMs = customRange.value.startMs
      params.endMs = customRange.value.endMs
    } else {
      params.days = days.value
    }
    if (modelFilter.value) params.model = modelFilter.value
    const next = await window.api.usage.sessionsSummary(params)
    // 旧请求后到直接丢弃，避免覆盖更新一次选择的结果（含其 loading/error 状态）
    if (seq !== loadSeq) return
    summary.value = next
  } catch (e) {
    if (seq !== loadSeq) return
    // 渲染端只按 code 分支（WorkError），不读 message 做判断；这里仅展示可读文案
    const code = (e as { code?: string })?.code
    errorMsg.value = code === 'VALIDATION_ERROR'
      ? '查询范围不合法（最长 30 天），请调整后重试'
      : `会话用量暂不可用（${code || '未知错误'}）`
    summary.value = null
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function selectQuick(d: number) {
  customRange.value = null
  customStart.value = ''
  customEnd.value = ''
  days.value = d
  void load()
}

function switchGroup(g: GroupBy) {
  if (groupBy.value === g) return
  groupBy.value = g
  void load()
}

/** 自定义区间：客户端先夹紧到 ≤30 天，非法直接 toast（不发请求），与 IPC 校验双保险 */
function applyCustom() {
  if (!customStart.value || !customEnd.value) {
    showToast('请选择完整的起止日期', 'warning')
    return
  }
  const startMs = new Date(customStart.value + 'T00:00:00').getTime()
  const endDay = new Date(customEnd.value + 'T23:59:59').getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endDay) || endDay < startMs) {
    showToast('日期区间不合法', 'warning')
    return
  }
  const spanDays = Math.floor((endDay - startMs) / 86_400_000) + 1
  if (spanDays > MAX_DAYS) {
    showToast(`自定义区间最长 ${MAX_DAYS} 天`, 'warning')
    return
  }
  customRange.value = { startMs, endMs: Math.min(endDay, Date.now()) }
  void load()
}

// 纯几何计算，抽到 computed 便于断言；尺寸固定，柱宽按天数自适应，最小也保留间隔。
const chart = computed(() => {
  const width = 720
  const height = 240
  const padBottom = 22
  const padTop = 8
  const dates = summary.value?.dates ?? []
  const buckets = summary.value?.buckets ?? []
  const maxTotal = Math.max(1, ...buckets.map((b) => b.totalTokens))
  const slot = dates.length > 0 ? width / dates.length : width
  const barWidth = Math.max(4, Math.min(28, slot * 0.62))
  const usableH = height - padBottom - padTop

  const byDate = new Map<string, typeof buckets>()
  for (const b of buckets) {
    const list = byDate.get(b.date) ?? []
    list.push(b)
    byDate.set(b.date, list)
  }

  const bars: ChartBar[] = dates.map((date, i) => {
    const x = i * slot + (slot - barWidth) / 2
    const dayBuckets = (byDate.get(date) ?? []).slice().sort((a, b2) => a.segment.localeCompare(b2.segment))
    // 从基线向上堆叠
    let cursor = height - padBottom
    const segments: ChartSeg[] = dayBuckets.map((b) => {
      const h = (b.totalTokens / maxTotal) * usableH
      cursor -= h
      return {
        segment: b.segment,
        y: cursor,
        height: Math.max(b.totalTokens > 0 ? 1 : 0, h),
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        totalTokens: b.totalTokens,
        sessionCount: b.sessionCount,
        emptyTokenSessions: b.emptyTokenSessions
      }
    })
    return { date, x, segments }
  })
  return { width, height, barWidth, bars }
})

// ready 门禁：未就绪不发请求；就绪后自动首查一次（兼作预热，填主进程 5 分钟缓存）。
// 网关可能在组件挂载前就已 ready，故 onMounted 先判一次，再 watch prop 翻转，两者用 initialLoadDone 去重。
function ensureInitialLoad() {
  if (initialLoadDone || !props.gatewayReady) return
  initialLoadDone = true
  void load()
}

onMounted(() => {
  ensureInitialLoad()
})

watch(
  () => props.gatewayReady,
  (isReady) => {
    if (isReady) ensureInitialLoad()
  }
)
</script>

<style scoped>
.session-usage-card {
  margin-top: var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.su-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.su-caption {
  margin: var(--space-2) 0 0;
}
.su-controls {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.su-seg {
  display: inline-flex;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.seg-btn {
  padding: 6px 12px;
  background: var(--bg-base);
  color: var(--text-secondary);
  border: none;
  cursor: pointer;
}
.seg-btn.active {
  background: var(--accent-muted);
  color: var(--accent-text);
}
.su-model-select {
  width: 220px;
}
.su-range-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.su-quick {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.su-range-active {
  border-color: var(--accent-text);
  color: var(--accent-text);
}
.su-custom {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.su-date {
  width: auto;
}
.su-state {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4) 0;
}
.su-error-text {
  color: var(--danger);
}
.su-summary-line {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
}
.su-empty-tokens {
  color: var(--warning);
}
.su-stale {
  color: var(--warning);
}
.su-chart-wrap {
  width: 100%;
  overflow-x: auto;
}
.su-chart {
  width: 100%;
  height: auto;
  display: block;
}
.su-axis-label {
  fill: var(--text-muted);
  font-size: var(--text-xs);
}
.su-no-bar {
  text-anchor: middle;
}
.su-legend {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.su-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm);
}
.su-swatch {
  width: 12px;
  height: 12px;
  border-radius: var(--radius-xs);
  display: inline-block;
}
</style>
