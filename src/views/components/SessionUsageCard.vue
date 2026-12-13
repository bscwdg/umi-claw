<!--
  src/views/components/SessionUsageCard.vue —— 控制台「模型用量（按调用累计）」卡片（PLAN-5.0-AI §3.4 Phase 2.6）

  为什么换口径：Phase 2.5 用 `openclaw sessions list` 的「会话累计 totalTokens」按 updatedAt 归日，
  实测与真实逐调用用量对不上（后台会话 updatedAt 滞后，今天的消耗会挂在昨天），且单日无法分时段；
  旧实现每次切维度/换范围都要发 IPC 并闪 loading。Phase 2.6 改为主进程只读本地 agent 库的逐调用 usage：
    · totalTokens = input + cacheRead + output（逐次累加，不是会话累计、不是账单）；
    · 同一自然日窗口按小时分桶（固定 24 根柱），跨日窗口按自然天分桶；
    · 一次响应同时含 model / plugin 两个维度 —— 切「按模型/按插件」、改模型下拉都只在本地重算图表，不发 IPC；
    · 取数永远取全部模型，模型下拉只是本地「只看这个模型」的筛选（按插件维度没有模型维度数据，故禁用）。
  缓存策略（用户可感知的三条）：
    · 模块级 Map（key = 时间窗 + 桶粒度）跨组件卸载/重挂载存活，重新进入 Dashboard 先渲染缓存数据；
    · 超过所选缓存时长（默认 30 分钟，localStorage: umi.sessionUsage.cacheMinutes）才后台静默刷新，
      刷新期间旧数据继续显示、摘要行标「更新中…」，不以 loading 覆盖；
    · 「刷新」按钮传 refresh:true 强制重新取数。
  样式约束（test/style-tokens.accept.mjs 只扫 SFC 样式块）：颜色只在脚本里定义为常量，
  样式块不写裸 hex/rem、不重定义全局类（.btn/.card/.form-select 等）。
-->
<template>
  <div class="card session-usage-card">
    <div class="su-head">
      <div>
        <h3>模型用量（按调用累计）</h3>
        <p class="text-muted text-sm su-caption">
          按调用累加 · 单日按小时 / 跨日按天 · 合计 = 新输入 + 缓存读 + 输出 · 供观测，不是账单
        </p>
      </div>
      <div class="su-controls">
        <!-- 维度切换纯本地：一次响应里 dim=model 与 dim=plugin 的桶都已返回，不重新取数 -->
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
        <!-- 模型下拉只做图表筛选；v-model 不挂任何 change 处理器，因此换模型绝不会发 IPC -->
        <select
          v-model="modelFilter"
          class="form-select su-model-select"
          :disabled="groupBy === 'plugin'"
          :title="groupBy === 'plugin' ? '按插件维度统计全部模型；切到「按模型」可按模型筛选' : '只筛选图表，不重新取数'"
        >
          <option value="">全部模型</option>
          <option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
        </select>
        <!-- 插件维度下模型下拉被禁用，给一条可见说明，避免用户以为控件坏了（悬停 title 在触屏不可见） -->
        <span v-if="groupBy === 'plugin'" class="text-muted text-sm">（按插件汇总全部模型）</span>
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
      <div class="su-quick">
        <label class="su-cache text-sm text-muted">
          缓存
          <select v-model.number="cacheMinutes" class="form-select su-cache-select">
            <option v-for="m in cacheMinutesOptions" :key="m" :value="m">{{ m }} 分钟</option>
          </select>
        </label>
        <!-- title 里再标注一次缓存时长：用户能直接看到「刷新是强制取数、平时按多久自动更新」 -->
        <button
          type="button"
          class="btn btn-sm"
          :title="`忽略缓存强制刷新（自动缓存 ${cacheMinutes} 分钟）`"
          @click="refreshNow"
        >
          刷新
        </button>
      </div>
    </div>

    <!-- 有数据时永远先渲染数据：取数期间只追加「更新中…」，不用 loading 把旧数据盖掉 -->
    <template v-if="summary">
      <div class="su-summary-line text-muted text-sm">
        <span>调用 {{ formatNumber(displayTotals.callCount) }} 次</span>
        <span class="su-sep">·</span>
        <span>合计 {{ formatNumber(displayTotals.totalTokens) }}</span>
        <span class="su-sep">·</span>
        <span>缓存读 {{ formatNumber(displayTotals.cacheReadTokens) }}（{{ cacheSharePercent }}%）</span>
        <span class="su-sep">·</span>
        <span>新输入 {{ formatNumber(displayTotals.inputTokens) }}</span>
        <span class="su-sep">·</span>
        <span>输出 {{ formatNumber(displayTotals.outputTokens) }}</span>
        <span class="su-sep">·</span>
        <span :title="sessionCountHint">会话 {{ formatNumber(displayTotals.sessionCount) }}</span>
        <span class="su-sep">·</span>
        <span>更新于 {{ formatFetchedAt(summary.fetchedAt) }}</span>
        <span v-if="inFlight" class="su-refreshing">更新中…</span>
        <span v-if="summary.stale" class="su-stale" title="本次取数失败，展示的是主进程上一次成功的数据">
          数据可能不是最新
        </span>
      </div>

      <!-- 后台刷新失败但还有旧数据：错误条不遮图表，按 code 分支给可读文案 + 重试 -->
      <div v-if="errorInfo" class="su-state su-error-strip">
        <span class="su-error-text">⚠️ {{ errorInfo.hint }}（{{ errorInfo.code }}）</span>
        <button type="button" class="btn btn-sm" @click="retry">重试</button>
      </div>

      <div v-if="summary.totals.callCount === 0" class="su-state text-muted">
        所选范围内暂无调用用量数据
      </div>
      <template v-else>
        <!-- 堆叠柱状图：hour 固定 24 根柱（00–23），day 按自然天；零依赖手写 SVG -->
        <div class="su-chart-wrap">
          <svg
            class="su-chart"
            :viewBox="`0 0 ${chart.width} ${chart.height}`"
            role="img"
            :aria-label="summary.bucket === 'hour' ? '按小时堆叠的调用用量柱状图' : '按天堆叠的调用用量柱状图'"
          >
            <g v-for="bar in chart.bars" :key="bar.key">
              <rect
                v-for="seg in bar.segments"
                :key="seg.segment"
                :x="bar.x"
                :y="seg.y"
                :width="chart.barWidth"
                :height="seg.height"
                :fill="colorOf(seg.segment)"
              >
                <title>{{ tooltip(bar, seg) }}</title>
              </rect>
              <text
                v-if="bar.showLabel"
                :x="bar.x + chart.barWidth / 2"
                :y="chart.height - 4"
                class="su-axis-label"
              >
                {{ bar.label }}
              </text>
            </g>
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
    </template>

    <!-- 首次进入且无任何缓存：只有这一种情况显示加载态 -->
    <div v-else-if="inFlight" class="su-state text-muted">正在读取本地用量库…</div>
    <div v-else-if="errorInfo" class="su-state">
      <span class="su-error-text">⚠️ 模型用量暂不可用：{{ errorInfo.hint }}（{{ errorInfo.code }}）</span>
      <button type="button" class="btn btn-sm" @click="retry">重试</button>
    </div>
    <div v-else class="su-state text-muted">所选范围内暂无调用用量数据</div>
  </div>
</template>

<script lang="ts">
/**
 * 模块级缓存与纯常量放在普通 <script> 里（不是 <script setup>）：
 * <script setup> 的顶层代码会被编译进 setup()，每次挂载都会重跑；只有普通 <script> 的顶层
 * 才是真正的模块作用域，缓存才能跨组件卸载/重挂载存活（要求 3）。
 */
import type { SessionUsageSummaryView } from '../../../electron/preload'

type Dim = 'model' | 'plugin'
type BucketKind = 'hour' | 'day'
type UsageBucketView = SessionUsageSummaryView['buckets'][number]
type UsageTotalsView = SessionUsageSummaryView['totals']

interface CacheEntry {
  summary: SessionUsageSummaryView
  /** 数据生成时刻（主进程 fetchedAt；主进程缓存命中时它早于本次请求时刻），用于判断是否超过所选缓存时长 */
  storedAt: number
}

/** key = 时间窗 + 桶粒度；Map 挂在模块作用域，Dashboard 反复进入不会丢 */
const SUMMARY_CACHE = new Map<string, CacheEntry>()
/** 渲染端缓存上限：自定义区间可能无限累积完整 summary，超过就删最早写入的（和主进程 8 条 LRU 对齐） */
const SUMMARY_CACHE_MAX = 8
function rememberSummary(key: string, entry: CacheEntry): void {
  SUMMARY_CACHE.set(key, entry)
  while (SUMMARY_CACHE.size > SUMMARY_CACHE_MAX) {
    const oldest = SUMMARY_CACHE.keys().next().value
    if (oldest === undefined) break
    SUMMARY_CACHE.delete(oldest)
  }
}

const CACHE_MINUTES_KEY = 'umi.sessionUsage.cacheMinutes'
const DEFAULT_CACHE_MINUTES = 30
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const MAX_DAYS = 30
/** hour 桶固定画满一天 24 根柱（00–23），无数据的整点留空 */
const HOURS_PER_DAY = 24
const CHART_WIDTH = 720
const CHART_HEIGHT = 240
const CHART_PAD_BOTTOM = 22
const CHART_PAD_TOP = 8

const EMPTY_TOTALS: UsageTotalsView = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
  callCount: 0,
  sessionCount: 0
}

interface ChartSegment {
  segment: string
  y: number
  height: number
  bucket: UsageBucketView
}

interface ChartBar {
  key: string
  label: string
  x: number
  segments: ChartSegment[]
  showLabel: boolean
}

/** IPC 入参（与 electron/preload 的 sessionsSummary 形参同构；不传 model —— 模型筛选在本地做） */
interface SummaryRequest {
  days?: number
  startMs?: number
  endMs?: number
  bucket?: BucketKind
  maxAgeMs?: number
  refresh?: boolean
}

type WindowSpec = { days: number } | { startMs: number; endMs: number }

// 调色板只在脚本里定义：style-tokens 门禁只扫描 SFC 样式块，脚本常量不纳入硬编码色检查。
// 段数不固定（模型/插件数量动态），用 HSL 均匀取色 + 关键桶固定语义色，保证 unknown 醒目可识别。
const FIXED_COLORS: Record<string, string> = {
  unknown: '#f85149',
  __no_model__: '#8b949e',
  work: '#3fb950',
  marketing: '#f0883e',
  character: '#58a6ff',
  host: '#a371f7'
}

const KIND_LABELS: Record<string, string> = {
  work: '工作（work）',
  marketing: '营销（marketing）',
  character: '大肥鱼（character）',
  host: '宿主（host）',
  unknown: '未知（unknown）',
  __no_model__: '未知模型'
}

/** 错误码 → 可读文案：渲染端只按 code 分支（不读 message 做判断），未知码给兜底文案 */
const ERROR_HINTS: Record<string, string> = {
  OPENCLAW_NOT_READY: '本地用量库尚未就绪或读取失败，请稍后重试',
  OPENCLAW_TIMEOUT: '读取本地用量库超时，请重试',
  VALIDATION_ERROR: '查询范围不合法（最长 30 天）',
  DB_ERROR: '本地用量库读取失败，请重试'
}

function colorOf(segment: string): string {
  if (FIXED_COLORS[segment]) return FIXED_COLORS[segment]
  if (segment.startsWith('plugin:')) return '#d29922'
  // 动态模型名：稳定哈希 → 色相，避免每次渲染颜色跳动
  let hash = 0
  for (let i = 0; i < segment.length; i++) hash = (hash * 31 + segment.charCodeAt(i)) >>> 0
  return `hsl(${hash % 360} 65% 55%)`
}

function segmentLabel(segment: string): string {
  if (KIND_LABELS[segment]) return KIND_LABELS[segment]
  if (segment.startsWith('plugin:')) return `插件 ${segment.slice('plugin:'.length)}`
  return segment
}

function describeErrorCode(code: string): string {
  return ERROR_HINTS[code] ?? '读取本地用量库失败'
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatNumber(n: number): string {
  return Number(n || 0).toLocaleString('zh-CN')
}

/** 摘要行的「更新于 hh:mm:ss」（只显示时刻，日期由范围控件表达） */
function formatFetchedAt(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** 本地时区自然日 YYYY-MM-DD（不用 toISOString，那是 UTC 会跨日错位） */
function localDateKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function sameLocalDay(a: number, b: number): boolean {
  return localDateKey(a) === localDateKey(b)
}

/** 单日窗口的固定 24 条小时键：YYYY-MM-DDTHH（与主进程 localHourKey 同形，字典序即时间序） */
function hourKeysOfDay(dayKey: string): string[] {
  return Array.from({ length: HOURS_PER_DAY }, (_, h) => `${dayKey}T${pad2(h)}`)
}

/** 柱状图横轴键：hour 固定 24 根（含尚未发生的整点），day 用主进程返回的连续自然日 */
function axisKeysOf(view: SessionUsageSummaryView): string[] {
  if (view.bucket !== 'hour') return view.bucketKeys
  const startMs = view.window?.startMs
  if (typeof startMs === 'number' && Number.isFinite(startMs)) return hourKeysOfDay(localDateKey(startMs))
  return view.bucketKeys
}

/** 横轴刻度文案：hour 只标 HH:00（每 3 小时一次由图表逻辑控制），day 只标 MM-DD */
function axisLabelOf(key: string, bucket: BucketKind): string {
  if (bucket === 'hour') return `${key.slice(11, 13)}:00`
  return key.length === 10 ? key.slice(5) : key
}

/** tooltip 里的「时段」：hour 带日期与整点，day 带完整日期 */
function timeLabelOf(key: string): string {
  if (key.length === 13) return `${key.slice(5, 10)} ${key.slice(11, 13)}:00`
  return key
}

/** 缓存时长读 localStorage：非法/不可用时退回默认 30 分钟（不要因存储异常把卡片卡死） */
function readCacheMinutes(options: readonly number[]): number {
  try {
    const raw = localStorage.getItem(CACHE_MINUTES_KEY)
    const n = raw === null ? NaN : Number(raw)
    return options.includes(n) ? n : DEFAULT_CACHE_MINUTES
  } catch {
    return DEFAULT_CACHE_MINUTES
  }
}

function cacheKeyOf(win: WindowSpec, bucket: BucketKind): string {
  if ('days' in win) return `days:${win.days}:${bucket}`
  return `range:${win.startMs}-${win.endMs}:${bucket}`
}
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'

const { showToast } = useToast()

const groupOptions: Array<{ value: Dim; label: string }> = [
  { value: 'model', label: '按模型' },
  { value: 'plugin', label: '按插件' }
]
const quickRanges = [1, 7, 30]
/** 缓存时长选项（分钟）：默认 30，与主进程默认缓存 TTL 对齐 */
const cacheMinutesOptions = [5, 15, 30, 60]

const summary = ref<SessionUsageSummaryView | null>(null)
const errorInfo = ref<{ code: string; hint: string } | null>(null)
const inFlight = ref(false)
// 维度/模型都是纯本地状态：切换只触发 computed 重算图表，不进入 load()
const groupBy = ref<Dim>('model')
const modelFilter = ref('')
const days = ref(7)
const customRange = ref<{ startMs: number; endMs: number } | null>(null)
const customStart = ref('')
const customEnd = ref('')
const cacheMinutes = ref(readCacheMinutes(cacheMinutesOptions))
// 单调递增请求序号：快速切换范围时只采纳最后一次回包，避免旧请求后到覆盖新数据
let loadSeq = 0

const modelOptions = computed(() => summary.value?.models ?? [])

/** 当前请求的时间窗（快捷 N 天 或 自定义起止） */
function currentWindow(): WindowSpec {
  if (customRange.value) return { startMs: customRange.value.startMs, endMs: customRange.value.endMs }
  return { days: days.value }
}

/** 期望的桶粒度：单日（1 天窗口或自定义同一天）按小时，跨日按天；显式传给主进程，缓存 key 才不会与响应不一致 */
function currentBucket(): BucketKind {
  if (customRange.value) return sameLocalDay(customRange.value.startMs, customRange.value.endMs) ? 'hour' : 'day'
  return days.value === 1 ? 'hour' : 'day'
}

/**
 * 摘要行数据源：
 * - 未做本地模型筛选时直接吃主进程 totals（会话数已跨时段去重，最准）；
 * - 「按模型」下选了某个模型时，本地把该模型的桶求和（tokens/调用数精确）；
 *   会话数只能把每桶去重值相加（同一会话跨时段会重复），仅作参考 —— 该维度下没有跨桶去重所需明细。
 */
const displayTotals = computed<UsageTotalsView>(() => {
  const view = summary.value
  if (!view) return EMPTY_TOTALS
  if (groupBy.value !== 'model' || !modelFilter.value) return view.totals
  const acc: UsageTotalsView = { ...EMPTY_TOTALS }
  for (const b of view.buckets) {
    if (b.dim !== 'model' || b.segment !== modelFilter.value) continue
    acc.inputTokens += b.inputTokens
    acc.outputTokens += b.outputTokens
    acc.cacheReadTokens += b.cacheReadTokens
    acc.totalTokens += b.totalTokens
    acc.callCount += b.callCount
    acc.sessionCount += b.sessionCount
  }
  return acc
})

/** 缓存读占合计的百分比（totalTokens = 新输入 + 缓存读 + 输出，故可直接相除） */
const cacheSharePercent = computed(() => {
  const total = displayTotals.value.totalTokens
  if (total <= 0) return '0.0'
  return ((displayTotals.value.cacheReadTokens / total) * 100).toFixed(1)
})

/** 「会话」数值的口径提示：全量时是窗口内去重会话数；按模型筛选时只能逐时段去重相加（跨时段可能重复） */
const sessionCountHint = computed(() => {
  if (groupBy.value === 'model' && modelFilter.value) {
    return '按所选模型过滤；会话数为各时段去重值相加，同一会话跨时段可能重复计数'
  }
  return '窗口内出现过的不同会话数（跨时段去重）'
})

const legendSegments = computed(() => {
  const view = summary.value
  if (!view) return []
  if (groupBy.value === 'plugin') return view.segmentsByPlugin
  return modelFilter.value ? [modelFilter.value] : view.segmentsByModel
})

/**
 * 纯几何计算（抽成 computed 便于断言）：一根柱 = 一个时段，段 = 该维度下各段堆叠。
 * hour 模式横轴固定 24 根（00–23），x 轴每 3 小时标一次；day 模式最多约 10 个刻度防重叠。
 */
const chart = computed(() => {
  const view = summary.value
  const width = CHART_WIDTH
  const height = CHART_HEIGHT
  if (!view) return { width, height, barWidth: 12, bars: [] as ChartBar[] }

  const dim = groupBy.value
  const keys = axisKeysOf(view)
  const visibleBuckets = view.buckets.filter(
    (b) => b.dim === dim && !(dim === 'model' && modelFilter.value && b.segment !== modelFilter.value)
  )
  // 刻度要按「一根柱内各段堆叠后的总高」取，不能按单段最大值：同一时段多段可比时柱顶会超出 viewBox 被裁
  const stackTotals = new Map<string, number>()
  for (const b of visibleBuckets) stackTotals.set(b.bucketKey, (stackTotals.get(b.bucketKey) ?? 0) + b.totalTokens)
  const maxTotal = Math.max(1, ...stackTotals.values())
  const slot = width / Math.max(1, keys.length)
  const barWidth = Math.max(3, Math.min(26, slot * 0.62))
  const usableH = height - CHART_PAD_BOTTOM - CHART_PAD_TOP

  const byKey = new Map<string, UsageBucketView[]>()
  for (const b of visibleBuckets) {
    const list = byKey.get(b.bucketKey) ?? []
    list.push(b)
    byKey.set(b.bucketKey, list)
  }

  const labelStep = view.bucket === 'hour' ? 3 : Math.max(1, Math.ceil(keys.length / 10))
  const bars: ChartBar[] = keys.map((key, i) => {
    const x = i * slot + (slot - barWidth) / 2
    const bucketList = (byKey.get(key) ?? []).slice().sort((a, b) => a.segment.localeCompare(b.segment))
    // 从基线向上堆叠
    let cursor = height - CHART_PAD_BOTTOM
    const segments: ChartSegment[] = bucketList.map((b) => {
      const h = (b.totalTokens / maxTotal) * usableH
      cursor -= h
      return {
        segment: b.segment,
        y: cursor,
        height: Math.max(b.totalTokens > 0 ? 1 : 0, h),
        bucket: b
      }
    })
    return { key, label: axisLabelOf(key, view.bucket), x, segments, showLabel: i % labelStep === 0 }
  })

  return { width, height, barWidth, bars }
})

/** tooltip：时段、调用数、缓存读、新输入、输出、合计、会话数（要求 4） */
function tooltip(bar: ChartBar, seg: ChartSegment): string {
  const b = seg.bucket
  return [
    `${timeLabelOf(bar.key)} · ${segmentLabel(seg.segment)}`,
    `调用数：${formatNumber(b.callCount)}`,
    `缓存读：${formatNumber(b.cacheReadTokens)}`,
    `新输入：${formatNumber(b.inputTokens)}`,
    `输出：${formatNumber(b.outputTokens)}`,
    `合计：${formatNumber(b.totalTokens)}`,
    `会话数：${formatNumber(b.sessionCount)}`
  ].join('\n')
}

/**
 * 取数（唯一发 IPC 的入口）。三种时机：
 * - 首次进入 / 换范围：先渲染模块缓存（存在即秒开），超过所选缓存时长才后台静默刷新；
 * - 刷新按钮：refresh:true 强制绕过主进程缓存；
 * - 重试：同 refresh，强制重取。
 * 关键：不把 summary 置空，旧数据一直留着，只由 inFlight 追加「更新中…」。
 */
async function load(options: { refresh?: boolean } = {}): Promise<void> {
  const win = currentWindow()
  const bucket = currentBucket()
  const key = cacheKeyOf(win, bucket)
  const seq = ++loadSeq
  const cached = SUMMARY_CACHE.get(key)
  const cacheLimit = cacheMinutes.value * MINUTE_MS

  if (!options.refresh && cached) {
    // 先渲染缓存：跨组件重挂载也不闪 loading
    summary.value = cached.summary
    errorInfo.value = null
    if (Date.now() - cached.storedAt <= cacheLimit) {
      // 还没超过所选缓存时长：直接用，不发 IPC
      inFlight.value = false
      return
    }
  }

  inFlight.value = true
  errorInfo.value = null
  try {
    const params: SummaryRequest = {
      ...('days' in win ? { days: win.days } : { startMs: win.startMs, endMs: win.endMs }),
      bucket,
      // 与主进程缓存年龄对齐：用户选 5 分钟就不接受主进程 30 分钟的旧结果
      maxAgeMs: cacheLimit,
      // 只有「刷新/重试」传 refresh:true；换范围/重进一律按缓存年龄判断
      ...(options.refresh === true ? { refresh: true } : {})
    }
    const next = await window.api.usage.sessionsSummary(params)
    if (seq !== loadSeq) return
    summary.value = next
    // storedAt 用主进程的 fetchedAt（数据生成时刻）而不是 Date.now()：
    // 主进程缓存命中时回包可能已是几分钟前的数据，用它算缓存年龄才不会把旧数据当新数据。
    const storedAt = typeof next.fetchedAt === 'number' && next.fetchedAt > 0 ? next.fetchedAt : Date.now()
    rememberSummary(key, { summary: next, storedAt })
  } catch (e) {
    if (seq !== loadSeq) return
    // 渲染端只按 code 分支（WorkError.code），不读 message 做判断
    const code = (e as { code?: string } | null)?.code || 'UNKNOWN'
    errorInfo.value = { code, hint: describeErrorCode(code) }
  } finally {
    if (seq === loadSeq) inFlight.value = false
  }
}

/** 用缓存初始化首帧：重新进入 Dashboard 时先显示上一次的数据，而不是空态/加载态闪一下 */
function initFromCache(): void {
  const cached = SUMMARY_CACHE.get(cacheKeyOf(currentWindow(), currentBucket()))
  if (cached) summary.value = cached.summary
}

// 在 setup 阶段同步取一次缓存：首帧就有数据（onMounted 里再取就晚一帧，会闪空态）
initFromCache()

function switchGroup(next: Dim): void {
  if (groupBy.value === next) return
  // 纯本地切换：一次响应已含两个维度，禁止在这里发 IPC
  groupBy.value = next
}

function selectQuick(d: number): void {
  customRange.value = null
  customStart.value = ''
  customEnd.value = ''
  days.value = d
  void load()
}

/** 自定义区间：客户端先夹紧到 ≤30 天，非法直接 toast（不发请求），与 IPC 校验双保险 */
function applyCustom(): void {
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
  const now = Date.now()
  if (startMs > now) {
    showToast('起始日期不能晚于今天', 'warning')
    return
  }
  const spanDays = Math.floor((endDay - startMs) / DAY_MS) + 1
  if (spanDays > MAX_DAYS) {
    showToast(`自定义区间最长 ${MAX_DAYS} 天`, 'warning')
    return
  }
  customRange.value = { startMs, endMs: Math.min(endDay, now) }
  void load()
}

function refreshNow(): void {
  void load({ refresh: true })
}

function retry(): void {
  void load({ refresh: true })
}

watch(cacheMinutes, (value) => {
  // 缓存时长只影响「何时自动刷新」，立即发请求会让用户以为下拉本身在取数
  try {
    localStorage.setItem(CACHE_MINUTES_KEY, String(value))
  } catch {
    // 存储不可用就只在本次会话生效；不能因为写失败打断卡片
  }
})

// 换范围后旧选中的模型可能已不在新数据里：自动回退「全部模型」，避免图表空得没有解释
watch(modelOptions, (models) => {
  if (modelFilter.value && !models.includes(modelFilter.value)) modelFilter.value = ''
})

onMounted(() => {
  // 挂载即取数，不依赖父组件的网关就绪状态：主进程只读本地 agent 库，与网关 ready 无关
  void load()
})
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
.su-cache {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.su-cache-select {
  width: auto;
}
.su-state {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4) 0;
}
.su-error-strip {
  padding: var(--space-2) 0;
}
.su-error-text {
  color: var(--danger);
}
.su-summary-line {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.su-refreshing {
  color: var(--accent-text);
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
