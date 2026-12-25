<!--
  src/views/agents/WorkflowPage.vue —— 工作流页 V1（只读实时观察）
  数据来自 Gateway sessions.subscribe 快照 + sessions.changed / session.message 事件；
  V1 只显示流程图、日志、Token 与节点详情，不做自定义 DAG 编辑器，不使用 Workboard dispatch。
-->
<template>
  <div class="page-container workflow-page">
    <header class="page-head">
      <div>
        <h1>实时工作流观察</h1>
        <p class="page-sub">
          只读实时观察 OpenClaw 会话与子代理（V1；不含 DAG 编辑器，不使用 Workboard dispatch）
        </p>
      </div>
      <div class="workflow-actions">
        <span class="workflow-conn" :class="'workflow-conn-' + connection">
          <span class="workflow-conn-dot"></span>{{ connectionText }}
        </span>
        <button type="button" class="btn" @click="refresh">刷新快照</button>
        <button type="button" class="btn" @click="openWeb">查看详情 ↗</button>
      </div>
    </header>

    <div v-if="error" class="alert alert-danger">{{ error }}</div>

    <div class="grid-4 workflow-stats">
      <div class="card workflow-stat">
        <span class="text-sm text-muted">当前节点</span>
        <strong class="workflow-stat-value workflow-stat-agent">{{ currentAgentLabel }}</strong>
        <span class="text-muted text-sm workflow-stat-sub">{{ currentSessionLabel }}</span>
      </div>
      <div class="card workflow-stat">
        <span class="text-sm text-muted">活跃运行</span>
        <strong class="workflow-stat-value">{{ stats.active }}</strong>
        <span class="text-muted text-sm workflow-stat-sub">按当前筛选：状态为 active / running 或带活动 Run</span>
      </div>
      <div class="card workflow-stat">
        <span class="text-sm text-muted">子代理会话</span>
        <strong class="workflow-stat-value">{{ stats.subagents }}</strong>
        <span class="text-muted text-sm workflow-stat-sub">按当前筛选：来自 sessions 元数据</span>
      </div>
      <div class="card workflow-stat">
        <span class="text-sm text-muted">Token 消耗</span>
        <strong class="workflow-stat-value">{{ formatTokens(stats.totalTokens) }}</strong>
        <span class="text-muted text-sm workflow-stat-sub">
          按当前筛选 · 新鲜计数 {{ formatTokens(stats.freshTokens) }}
        </span>
      </div>
    </div>

    <div class="workflow-main-grid">
      <section class="card workflow-graph-card">
        <div class="workflow-card-head">
          <div>
            <h2>实时流程图</h2>
            <p class="text-muted text-sm">连线表示父子 / 子代理派生关系；点击节点查看详情</p>
          </div>
          <div class="workflow-legend" aria-label="节点状态图例">
            <span><i class="workflow-dot workflow-dot-active"></i>运行中</span>
            <span><i class="workflow-dot workflow-dot-done"></i>已完成</span>
            <span><i class="workflow-dot workflow-dot-idle"></i>待执行</span>
            <span><i class="workflow-dot workflow-dot-error"></i>异常</span>
          </div>
        </div>
        <div class="workflow-filter-row" role="group" aria-label="流程状态筛选">
          <span class="text-muted text-sm">筛选</span>
          <label v-for="option in FILTER_OPTIONS" :key="option.value" class="workflow-filter-item">
            <input v-model="stateFilter" type="checkbox" :value="option.value" />
            <span>{{ option.label }}</span>
          </label>
          <span class="text-muted text-sm">
            显示 {{ filteredSessions.length }} / {{ sessions.length }}
            <template v-if="contextSessions.length > filteredSessions.length">
              （含父上下文 {{ contextSessions.length - filteredSessions.length }}）
            </template>
          </span>
          <button type="button" class="btn btn-sm" @click="selectAllStates">全选</button>
          <label class="workflow-owner-filter">
            <span class="text-muted text-sm">Owner</span>
            <select v-model="ownerFilter" class="form-select form-select-sm">
              <option value="">全部 Owner</option>
              <option v-for="option in ownerOptions" :key="option.id" :value="option.id">
                {{ option.label }}
              </option>
            </select>
          </label>
        </div>
        <div v-if="ownerGroups.length" class="workflow-owner-groups" aria-label="按 Owner 分组">
          <button
            v-for="group in ownerGroups"
            :key="group.ownerId"
            type="button"
            class="btn btn-sm workflow-owner-chip"
            :class="{
              'workflow-owner-chip-active': ownerFilter === group.ownerId,
              'workflow-owner-chip-busy': ownerGroupActive(group) > 0
            }"
            :title="`按 Owner ${group.ownerLabel || group.ownerId} 过滤（${group.sessions.length} 个会话）`"
            @click="selectOwner(group.ownerId)"
          >
            <span class="workflow-owner-chip-name">{{ group.ownerLabel || group.ownerId }}</span>
            <span class="workflow-owner-chip-count">{{ group.sessions.length }}</span>
            <span v-if="ownerGroupActive(group) > 0" class="workflow-owner-chip-live">
              {{ ownerGroupActive(group) }} 活跃
            </span>
          </button>
        </div>
        <span v-if="snapshotHasMore" class="badge badge-yellow workflow-more-badge">
          快照还有更多会话未展示
        </span>
        <div v-if="!sessions.length" class="workflow-empty">
          <p class="empty-title">暂无会话数据</p>
          <p class="empty-desc">等待 Gateway 的 sessions.subscribe 快照；请确认网关已启动。</p>
        </div>
        <div v-else-if="!filteredSessions.length" class="workflow-empty">
          <p class="empty-title">当前筛选没有会话</p>
          <p class="empty-desc">默认只显示正在运行的会话；可勾选其他状态或等待会话状态变化。</p>
        </div>
        <div v-else class="workflow-canvas-scroll">
          <div
            class="workflow-canvas"
            :style="{ width: layout.width + 'px', height: layout.height + 'px' }"
          >
            <svg
              class="workflow-edges"
              :width="layout.width"
              :height="layout.height"
              aria-hidden="true"
            >
              <path
                v-for="(path, index) in edgePaths"
                :key="index"
                class="workflow-edge"
                :d="path"
              />
            </svg>
            <div
              v-for="item in layout.nodes"
              :key="item.node.session.key"
              class="workflow-node"
              :class="{
                'workflow-node-active': nodeState(item.node.session) === 'active',
                'workflow-node-done': nodeState(item.node.session) === 'done',
                'workflow-node-error': nodeState(item.node.session) === 'error',
                'workflow-node-selected': item.node.session.key === selectedKey,
                'workflow-node-context': !filteredSessions.some((session) => session.key === item.node.session.key)
              }"
              :style="{ left: item.x + 'px', top: item.y + 'px' }"
              :aria-label="nodeTooltip(item.node.session)"
              :aria-pressed="item.node.session.key === selectedKey"
              role="button"
              tabindex="0"
              @mouseenter="showHover(item.node.session.key, $event)"
              @mouseleave="scheduleHideHover"
              @focus="focusNode(item.node.session.key, $event)"
              @blur="blurNode"
              @click="selectedKey = item.node.session.key"
              @keydown.enter.prevent="selectedKey = item.node.session.key"
              @keydown.space.prevent="selectedKey = item.node.session.key"
            >
              <div class="workflow-node-head">
                <strong class="workflow-node-agent">{{ item.node.session.agentId }}</strong>
                <span class="workflow-node-status">{{ statusLabel(item.node.session) }}</span>
              </div>
              <div v-if="item.node.session.ownerLabel" class="workflow-node-owner text-muted text-sm">
                Owner：{{ item.node.session.ownerLabel }}
              </div>
              <div class="workflow-node-meta">{{ sessionLabel(item.node.session) }}</div>
              <div class="workflow-node-meta">
                {{ formatTokens(item.node.session.totalTokens) }} Token · 深度 {{ item.node.depth }}
              </div>
            </div>
          </div>
        </div>
        <div
          v-if="hoveredSession"
          class="workflow-hover-card"
          role="tooltip"
          :style="hoverCardStyle"
          @mouseenter="cancelHideHover"
          @mouseleave="scheduleHideHover"
        >
          <div class="workflow-hover-head">
            <strong>{{ hoveredSession.agentId }}</strong>
            <span class="workflow-node-status">{{ statusLabel(hoveredSession) }}</span>
          </div>
          <p class="workflow-hover-title workflow-break">
            {{ hoveredSession.label || '未命名会话' }}
          </p>
          <p class="workflow-hover-key workflow-break">{{ hoveredSession.key }}</p>
          <dl class="workflow-fields">
            <div>
              <dt>模型</dt>
              <dd>{{ formatModel(hoveredSession) }}</dd>
            </div>
            <div>
              <dt>Token</dt>
              <dd>
                {{ formatTokens(hoveredSession.totalTokens) }}
                <span class="text-muted text-sm">
                  （上下文 {{ formatTokens(hoveredSession.contextTokens) }}）
                </span>
              </dd>
            </div>
            <div>
              <dt>父会话</dt>
              <dd class="workflow-break">
                {{ hoveredSession.parentSessionKey || hoveredSession.spawnedBy || '—' }}
              </dd>
            </div>
            <div>
              <dt>派生深度</dt>
              <dd>{{ hoveredSession.spawnDepth ?? 0 }}</dd>
            </div>
            <div>
              <dt>更新时间</dt>
              <dd>{{ formatDate(hoveredSession.updatedAt) }}</dd>
            </div>
          </dl>
        </div>
      </section>

      <section class="card workflow-logs">
        <div class="workflow-card-head">
          <div>
            <h2>实时日志</h2>
            <p class="text-muted text-sm">来自 session.message 事件（最多保留 200 条）</p>
          </div>
          <span class="badge">自动滚动</span>
        </div>
        <p v-if="!logs.length" class="text-muted text-sm workflow-log-empty">
          暂无消息事件；会话产生新消息时会实时出现在这里。
        </p>
        <ol v-else ref="logListRef" class="workflow-log-list">
          <li v-for="entry in logs" :key="entry.id" class="workflow-log-item">
            <span class="workflow-log-time">{{ formatTime(entry.at) }}</span>
            <span class="workflow-log-role">{{ roleLabel(entry.role) }}</span>
            <span class="workflow-log-agent">{{ entry.agentId || '未知 Agent' }}</span>
            <span class="workflow-log-text">{{ entry.text }}</span>
          </li>
        </ol>
      </section>
    </div>

    <div class="workflow-bottom-grid">
      <section class="card workflow-detail">
        <h2>执行详情</h2>
        <template v-if="selected">
          <dl class="workflow-fields">
            <div>
              <dt>状态</dt>
              <dd>{{ statusLabel(selected) }}</dd>
            </div>
            <div>
              <dt>派生深度</dt>
              <dd>{{ selected.spawnDepth ?? 0 }}</dd>
            </div>
            <div>
              <dt>子代理状态</dt>
              <dd>{{ selected.subagentRunState || '—' }}</dd>
            </div>
            <div>
              <dt>子代理角色</dt>
              <dd>{{ selected.subagentRole || '—' }}</dd>
            </div>
            <div>
              <dt>更新时间</dt>
              <dd>{{ formatDate(selected.updatedAt) }}</dd>
            </div>
          </dl>
          <p
            v-if="selected.hasActiveRun || (selected.activeRunIds?.length ?? 0) > 0"
            class="text-muted text-sm"
          >
            运行中 Run：{{ (selected.activeRunIds ?? []).join('、') || '有活动运行（未暴露 Run ID）' }}
          </p>
        </template>
        <p v-else class="text-muted text-sm">点击流程图中的节点查看详情。</p>
      </section>

      <section class="card workflow-detail">
        <h2>Agent 信息</h2>
        <template v-if="selected">
          <dl class="workflow-fields">
            <div>
              <dt>Agent / Owner</dt>
              <dd>{{ selected.agentId }}<template v-if="selected.ownerLabel"> · {{ selected.ownerLabel }}</template></dd>
            </div>
            <div>
              <dt>Owner 类型</dt>
              <dd>{{ selected.ownerType || 'agent（会话归属 Agent）' }}</dd>
            </div>
            <div>
              <dt>模型</dt>
              <dd>{{ formatModel(selected) }}</dd>
            </div>
            <div>
              <dt>累计 Token</dt>
              <dd>
                {{ formatTokens(selected.totalTokens) }}
                <span v-if="selected.totalTokensFresh === false" class="text-muted text-sm">
                  （非最新）
                </span>
              </dd>
            </div>
            <div>
              <dt>上下文 Token</dt>
              <dd>{{ formatTokens(selected.contextTokens) }}</dd>
            </div>
            <div>
              <dt>Session ID</dt>
              <dd class="workflow-break">{{ selected.sessionId || '—' }}</dd>
            </div>
          </dl>
        </template>
        <p v-else class="text-muted text-sm">暂无节点信息。</p>
      </section>

      <section class="card workflow-detail">
        <h2>上下文信息</h2>
        <template v-if="selected">
          <dl class="workflow-fields">
            <div>
              <dt>会话</dt>
              <dd class="workflow-break">{{ selected.label || selected.key }}</dd>
            </div>
            <div>
              <dt>会话键</dt>
              <dd class="workflow-break">{{ selected.key }}</dd>
            </div>
            <div>
              <dt>父会话</dt>
              <dd class="workflow-break">
                {{ selected.parentSessionKey || selected.spawnedBy || '—' }}
              </dd>
            </div>
            <div>
              <dt>运行控制</dt>
              <dd class="workflow-break">{{ selected.runtimeLabel || '—' }}</dd>
            </div>
          </dl>
        </template>
        <p v-else class="text-muted text-sm">暂无上下文信息。</p>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  buildWorkflowForest,
  groupSessionsByOwner,
  summarizeWorkflow,
  type WorkflowGraphNode,
  type WorkflowOwnerGroup
} from '../../../electron/shared/agentsWorkflow'
import type {
  WorkflowEventView,
  WorkflowMessageView,
  WorkflowSessionView,
  WorkflowSnapshotView,
  WorkflowRouteStatusView
} from '../../../electron/main/agents/workflow'

interface WorkflowLogEntry extends WorkflowMessageView {
  id: string
}

interface PositionedNode {
  node: WorkflowGraphNode<WorkflowSessionView>
  x: number
  y: number
}

const NODE_WIDTH = 240
const NODE_HEIGHT = 96
const COLUMN_GAP = 56
const ROW_GAP = 14
const PADDING = 16
const MAX_LOGS = 200
const FILTER_OPTIONS: Array<{
  value: 'active' | 'done' | 'idle' | 'error'
  label: string
}> = [
  { value: 'active', label: '运行中' },
  { value: 'done', label: '已完成' },
  { value: 'idle', label: '待执行' },
  { value: 'error', label: '异常' }
]

const sessions = ref<WorkflowSessionView[]>([])
const logs = ref<WorkflowLogEntry[]>([])
const stateFilter = ref<Array<'active' | 'done' | 'idle' | 'error'>>(['active'])
const selectedKey = ref('')
const hoveredKey = ref('')
const focusedKey = ref('')
const hoverCardStyle = ref<Record<string, string>>({})
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null
const error = ref('')
const connection = ref<'connecting' | 'online' | 'offline'>('connecting')
const snapshotHasMore = ref(false)
const routeStatus = ref<WorkflowRouteStatusView | null>(null)
const logListRef = ref<HTMLOListElement | null>(null)
let workflowCleanup: (() => void) | null = null
let logSeq = 0
let focusedElement: HTMLElement | null = null

const ownerFilter = ref('')
const filteredSessions = computed(() =>
  sessions.value.filter(
    (session) =>
      stateFilter.value.includes(nodeState(session)) &&
      (!ownerFilter.value || (session.agentId || session.ownerId || 'unknown') === ownerFilter.value)
  )
)
/** Owner 分组概览（按当前状态筛选后的会话）；点击分组可按归属 Agent 过滤 */
const ownerGroups = computed<WorkflowOwnerGroup<WorkflowSessionView>[]>(() =>
  groupSessionsByOwner(filteredSessions.value)
)
const ownerOptions = computed(() =>
  groupSessionsByOwner(sessions.value).map((group) => ({
    id: group.ownerId,
    label: group.ownerLabel || group.ownerId
  }))
)
function ownerGroupActive(group: WorkflowOwnerGroup<WorkflowSessionView>): number {
  return group.sessions.filter((session) => isActive(session)).length
}
function selectOwner(id: string): void {
  ownerFilter.value = ownerFilter.value === id ? '' : id
}
// 过滤只筛“展示的节点”，但把被过滤父链作为上下文节点保留，避免子代理被画成根、连线丢失
const contextSessions = computed(() => {
  const included = new Map(filteredSessions.value.map((session) => [session.key, session]))
  const byKey = new Map(sessions.value.map((session) => [session.key, session]))
  for (const session of filteredSessions.value) {
    let parentKey = session.parentSessionKey || session.spawnedBy
    const seen = new Set<string>()
    while (parentKey && !included.has(parentKey) && !seen.has(parentKey)) {
      seen.add(parentKey)
      const parent = byKey.get(parentKey)
      if (!parent) break
      included.set(parent.key, parent)
      parentKey = parent.parentSessionKey || parent.spawnedBy
    }
  }
  return sessions.value.filter((session) => included.has(session.key))
})
const forest = computed(() => buildWorkflowForest(contextSessions.value))
const stats = computed(() => summarizeWorkflow(filteredSessions.value))
const selected = computed(
  () => contextSessions.value.find((session) => session.key === selectedKey.value) ?? null
)
// hover 优先于 focus：点击节点会原生 focus，之后 hover 其它节点仍应显示被 hover 的内容
const activeHoverKey = computed(() => hoveredKey.value || focusedKey.value)
const hoveredSession = computed(
  () => contextSessions.value.find((session) => session.key === activeHoverKey.value) ?? null
)
const currentSession = computed(
  () =>
    selected.value ??
    filteredSessions.value.find((session) => isActive(session)) ??
    filteredSessions.value[0] ??
    null
)
const currentAgentLabel = computed(() => currentSession.value?.agentId ?? '—')
const currentSessionLabel = computed(() => {
  const session = currentSession.value
  if (!session) return '暂无会话'
  return session.label || session.key
})

const connectionText = computed(() => {
  if (connection.value === 'online') return '已连接'
  if (connection.value === 'offline') return '已断开'
  return '连接中'
})

const layout = computed(() => {
  const byKey = new Map(forest.value.nodes.map((node) => [node.session.key, node]))
  const ordered: WorkflowGraphNode<WorkflowSessionView>[] = []
  const visited = new Set<string>()
  const visit = (key: string): void => {
    const node = byKey.get(key)
    if (!node || visited.has(key)) return
    visited.add(key)
    ordered.push(node)
    for (const childKey of node.childKeys) visit(childKey)
  }
  for (const rootKey of forest.value.roots) visit(rootKey)
  for (const node of forest.value.nodes) visit(node.session.key)
  const nodes: PositionedNode[] = ordered.map((node, index) => ({
    node,
    x: PADDING + node.depth * (NODE_WIDTH + COLUMN_GAP),
    y: PADDING + index * (NODE_HEIGHT + ROW_GAP)
  }))
  const maxDepth = nodes.reduce((max, item) => Math.max(max, item.node.depth), 0)
  return {
    nodes,
    width: PADDING * 2 + (maxDepth + 1) * NODE_WIDTH + maxDepth * COLUMN_GAP,
    height: PADDING * 2 + Math.max(1, nodes.length) * NODE_HEIGHT + Math.max(0, nodes.length - 1) * ROW_GAP
  }
})

const edgePaths = computed(() => {
  const paths: string[] = []
  for (const item of layout.value.nodes) {
    const parentKey = item.node.parentKey
    if (!parentKey) continue
    const parent = layout.value.nodes.find((candidate) => candidate.node.session.key === parentKey)
    if (!parent) continue
    const x1 = parent.x + NODE_WIDTH
    const y1 = parent.y + NODE_HEIGHT / 2
    const x2 = item.x
    const y2 = item.y + NODE_HEIGHT / 2
    const bend = Math.max(24, (x2 - x1) / 2)
    paths.push(`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`)
  }
  return paths
})

const STATUS_LABELS: Record<string, string> = {
  active: '活跃',
  running: '运行中',
  idle: '空闲',
  queued: '排队',
  done: '已完成',
  error: '错误',
  failed: '失败',
  aborted: '已中止',
  killed: '已终止',
  timeout: '超时',
  completed: '已完成',
  paused: '已暂停',
  interrupted: '已中断',
  historical: '历史'
}

const roleLabelMap: Record<string, string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
  tool: '工具',
  custom: '自定义',
  message: '消息'
}

function isActive(session: WorkflowSessionView): boolean {
  return (
    session.hasActiveRun === true ||
    (session.activeRunIds?.length ?? 0) > 0 ||
    session.status === 'active' ||
    session.status === 'running' ||
    session.subagentRunState === 'active'
  )
}

function isErrorStatus(status?: string): boolean {
  return (
    status === 'error' ||
    status === 'failed' ||
    status === 'timeout' ||
    status === 'killed' ||
    status === 'aborted'
  )
}

function nodeState(session: WorkflowSessionView): 'active' | 'done' | 'error' | 'idle' {
  if (isErrorStatus(session.status)) return 'error'
  if (session.subagentRunState === 'interrupted' || session.subagentRunState === 'paused') {
    return 'idle'
  }
  if (isActive(session)) return 'active'
  if (
    session.status === 'done' ||
    session.status === 'completed' ||
    session.subagentRunState === 'historical'
  ) {
    return 'done'
  }
  return 'idle'
}

function statusLabel(session: WorkflowSessionView): string {
  if (isErrorStatus(session.status)) {
    return STATUS_LABELS[session.status ?? ''] ?? session.status ?? '错误'
  }
  if (session.subagentRunState) {
    return STATUS_LABELS[session.subagentRunState] ?? session.subagentRunState
  }
  if (session.status) return STATUS_LABELS[session.status] ?? session.status
  return isActive(session) ? '运行中' : '空闲'
}

function sessionLabel(session: WorkflowSessionView): string {
  return session.label || session.key
}

function nodeTooltip(session: WorkflowSessionView): string {
  return [
    `Agent/Owner：${session.ownerLabel ? `${session.agentId}（${session.ownerLabel}）` : session.agentId}`,
    `状态：${statusLabel(session)}`,
    `标题/会话：${sessionLabel(session)}`,
    `会话键：${session.key}`,
    `模型：${formatModel(session)}`,
    `Token：${formatTokens(session.totalTokens)}（上下文 ${formatTokens(session.contextTokens)}）`,
    `父会话：${session.parentSessionKey || session.spawnedBy || '—'}`,
    `派生深度：${session.spawnDepth ?? 0}`,
    `上下文：${
      filteredSessions.value.some((item) => item.key === session.key)
        ? '当前筛选'
        : '父链上下文（不在当前筛选）'
    }`
  ].join('\n')
}

function formatModel(session: WorkflowSessionView): string {
  if (session.modelProvider && session.model) return `${session.modelProvider}/${session.model}`
  return session.model || session.modelProvider || '—'
}

function formatTokens(value?: number): string {
  return value === undefined ? '—' : value.toLocaleString('zh-CN')
}

function formatDate(value?: number): string {
  if (value === undefined) return '—'
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return '—'
  }
}

function formatTime(value?: number): string {
  if (value === undefined) return '—'
  try {
    return new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
  } catch {
    return '—'
  }
}

function roleLabel(role: string): string {
  return roleLabelMap[role] ?? role
}

function errorMessage(value: unknown, fallback: string): string {
  return value instanceof Error && value.message ? value.message : fallback
}

function cancelHideHover(): void {
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function scheduleHideHover(): void {
  cancelHideHover()
  hoverHideTimer = setTimeout(() => {
    hoverHideTimer = null
    hoveredKey.value = ''
    if (focusedKey.value && focusedElement) placeHoverCard(focusedElement)
  }, 180)
}

function placeHoverCard(el: HTMLElement): void {
  const rect = el.getBoundingClientRect()
  const cardWidth = Math.min(320, window.innerWidth - 16)
  const cardHeight = 300
  let left = rect.right + 10
  if (left + cardWidth > window.innerWidth - 8) left = rect.left - cardWidth - 10
  left = Math.max(8, left)
  let top = rect.top
  if (top + cardHeight > window.innerHeight - 8) {
    top = Math.max(8, window.innerHeight - cardHeight - 8)
  }
  top = Math.max(8, top)
  const maxHeight = Math.max(120, window.innerHeight - top - 8)
  hoverCardStyle.value = { left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px` }
}

function showHover(key: string, event: MouseEvent): void {
  cancelHideHover()
  hoveredKey.value = key
  placeHoverCard(event.currentTarget as HTMLElement)
}

function focusNode(key: string, event: FocusEvent): void {
  focusedKey.value = key
  focusedElement = event.currentTarget as HTMLElement
  placeHoverCard(focusedElement)
}

function blurNode(): void {
  focusedKey.value = ''
  focusedElement = null
}

function selectAllStates(): void {
  stateFilter.value = FILTER_OPTIONS.map((option) => option.value)
}

function pruneHoverState(): void {
  const keys = new Set(contextSessions.value.map((session) => session.key))
  if (hoveredKey.value && !keys.has(hoveredKey.value)) hoveredKey.value = ''
  if (focusedKey.value && !keys.has(focusedKey.value)) {
    focusedKey.value = ''
    focusedElement = null
  }
}

function selectFirstIfNeeded(): void {
  if (
    selectedKey.value &&
    contextSessions.value.some((session) => session.key === selectedKey.value)
  ) {
    return
  }
  selectedKey.value =
    filteredSessions.value.find((session) => isActive(session))?.key ??
    filteredSessions.value[0]?.key ??
    contextSessions.value[0]?.key ??
    ''
}

watch(
  stateFilter,
  () => {
    cancelHideHover()
    hoveredKey.value = ''
    focusedKey.value = ''
    focusedElement = null
    selectFirstIfNeeded()
  }
)

function applySnapshot(snapshot: WorkflowSnapshotView): void {
  sessions.value = snapshot.sessions
  snapshotHasMore.value = snapshot.hasMore
  pruneHoverState()
  selectFirstIfNeeded()
}

function upsertRows(rows: WorkflowSessionView[]): void {
  if (!rows.length) return
  const map = new Map(sessions.value.map((session) => [session.key, session]))
  for (const row of rows) map.set(row.key, row)
  sessions.value = [...map.values()]
  pruneHoverState()
  selectFirstIfNeeded()
}

function handleSessionChanged(change: {
  rows: WorkflowSessionView[]
  deletedKey?: string
}): void {
  upsertRows(change.rows)
  if (change.deletedKey) {
    const before = sessions.value.length
    sessions.value = sessions.value.filter((session) => session.key !== change.deletedKey)
    if (sessions.value.length !== before) {
      pruneHoverState()
      selectFirstIfNeeded()
    }
  }
}

function pushLog(message: WorkflowMessageView): void {
  const entry: WorkflowLogEntry = {
    ...message,
    text: message.text || `（${roleLabel(message.role)}）`,
    id: `${message.messageId ?? 'msg'}-${(logSeq += 1)}`
  }
  logs.value = [...logs.value.slice(-(MAX_LOGS - 1)), entry]
  void nextTick(() => {
    if (logListRef.value) logListRef.value.scrollTop = logListRef.value.scrollHeight
  })
}

function handleWorkflowEvent(event: WorkflowEventView): void {
  if (event.type === 'ready') {
    connection.value = 'online'
    error.value = ''
    return
  }
  if (event.type === 'offline') {
    connection.value = 'offline'
    return
  }
  if (event.type === 'reset') {
    connection.value = 'connecting'
    sessions.value = []
    selectedKey.value = ''
    cancelHideHover()
    hoveredKey.value = ''
    focusedKey.value = ''
    focusedElement = null
    snapshotHasMore.value = false
    return
  }
  if (event.type === 'snapshot') {
    connection.value = 'online'
    error.value = ''
    applySnapshot(event.snapshot)
    return
  }
  if (event.type === 'session-changed') {
    handleSessionChanged(event.change)
    return
  }
  if (event.type === 'session-message') {
    pushLog(event.message)
    return
  }
  if (event.type === 'error') {
    error.value = event.message
  }
}

function handleViewportChange(event: Event): void {
  const target = event.target
  if (target instanceof HTMLElement) {
    // 卡片自身滚动/日志自动滚动不属于画布或页面滚动，不能把悬停卡关掉
    if (target.closest('.workflow-hover-card') || target.closest('.workflow-logs')) return
  }
  if (hoveredKey.value) {
    scheduleHideHover()
    return
  }
  if (focusedKey.value && focusedElement) placeHoverCard(focusedElement)
}

async function refresh(): Promise<void> {
  try {
    routeStatus.value = await window.api.agents.workflow.start()
    if (!error.value) connection.value = routeStatus.value.connected ? 'online' : 'connecting'
  } catch (value) {
    error.value = errorMessage(value, '启动工作流观察失败')
  }
}

async function openWeb(): Promise<void> {
  try {
    await window.api.claw.openWeb()
  } catch {
    /* 外部浏览器打开失败不阻断页面 */
  }
}

onMounted(() => {
  workflowCleanup = window.api.agents.workflow.onEvent(handleWorkflowEvent)
  window.addEventListener('scroll', handleViewportChange, true)
  window.addEventListener('resize', handleViewportChange)
  void refresh()
})

onUnmounted(() => {
  window.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
  cancelHideHover()
  workflowCleanup?.()
  workflowCleanup = null
  void window.api.agents.workflow.stop().catch(() => {
    /* 页面卸载取消失败忽略 */
  })
})
</script>

<style src="./workflow.css"></style>
