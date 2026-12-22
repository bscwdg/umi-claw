<!--
  src/views/agents/AgentsWorkPage.vue —— 多 Agent 协作工作台
  任务板：读取/创建/移动/派发官方 Workboard；会话：sessions --all-agents；
  子代理：从会话元数据识别，停止走官方 gateway call sessions.abort。
-->
<template>
  <div class="page-container agents-page">
    <header class="page-head">
      <div>
        <h1>Agent 工作台</h1>
        <p class="page-sub">任务板 + 会话 + 子代理（支持创建 / 移动 / 派发 / 停止）</p>
      </div>
      <div class="agents-actions">
        <button type="button" class="btn" :disabled="loading" @click="load">刷新</button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="loading || workboardStatus?.enabled === false"
          @click="showCreateTask = !showCreateTask"
        >
          + 新建任务
        </button>
        <button type="button" class="btn" @click="openWeb">打开 OpenClaw Web 界面</button>
      </div>
    </header>

    <div v-if="error" class="alert alert-danger">{{ error }}</div>

    <div class="agents-tabs" role="tablist">
      <button
        type="button"
        class="agents-tab"
        :class="{ 'agents-tab-active': tab === 'tasks' }"
        role="tab"
        :aria-selected="tab === 'tasks'"
        @click="tab = 'tasks'"
      >
        任务板
      </button>
      <button
        type="button"
        class="agents-tab"
        :class="{ 'agents-tab-active': tab === 'sessions' }"
        role="tab"
        :aria-selected="tab === 'sessions'"
        @click="tab = 'sessions'"
      >
        会话
      </button>
      <button
        type="button"
        class="agents-tab"
        :class="{ 'agents-tab-active': tab === 'subagents' }"
        role="tab"
        :aria-selected="tab === 'subagents'"
        @click="tab = 'subagents'"
      >
        子代理
      </button>
    </div>

    <template v-if="tab === 'tasks'">
      <div v-if="showCreateTask && workboardStatus?.enabled !== false" class="card agents-create">
        <div class="agents-detail-head">
          <div>
            <h2>新建任务</h2>
            <p class="text-muted text-sm">写入官方 Workboard；可选负责人来自当前 Agent 名册</p>
          </div>
          <button type="button" class="btn" :disabled="taskBusy" @click="showCreateTask = false">取消</button>
        </div>
        <div class="agents-form-grid">
          <label class="agents-field">
            <span>标题</span>
            <input v-model="taskTitle" class="form-input" placeholder="任务标题" />
          </label>
          <label class="agents-field">
            <span>负责人（可选）</span>
            <select v-model="taskAgentId" class="form-select">
              <option value="">未分配</option>
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">
                {{ agent.name }} ({{ agent.id }})
              </option>
            </select>
          </label>
          <label class="agents-field">
            <span>优先级</span>
            <select v-model="taskPriority" class="form-select">
              <option v-for="option in PRIORITY_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </label>
          <label class="agents-field">
            <span>备注（可选）</span>
            <textarea v-model="taskNotes" class="form-textarea" rows="3" placeholder="任务上下文或验收条件"></textarea>
          </label>
        </div>
        <div class="agents-actions">
          <button type="button" class="btn btn-primary" :disabled="taskBusy" @click="createTask">
            {{ taskBusy ? '创建中…' : '创建任务' }}
          </button>
        </div>
      </div>

      <div v-if="workboardStatus && !workboardStatus.enabled" class="card empty-card">
        <p class="empty-title">Workboard 未启用</p>
        <p class="empty-desc">{{ workboardDisabledText }}</p>
        <p class="text-muted text-sm">启用后需要重启网关；默认只向 Agent 暴露 3 个会话看板工具。</p>
        <div class="agents-actions">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="enabling || Boolean(enableNotice)"
            @click="askEnableWorkboard"
          >
            {{ enabling ? '启用中…' : '启用 Workboard' }}
          </button>
        </div>
        <p v-if="enableNotice" class="alert alert-info">{{ enableNotice }}</p>
      </div>

      <div v-else-if="loading && !workboardCards.length" class="card empty-card">
        <p class="empty-desc">正在读取 Workboard…</p>
      </div>

      <template v-else>
        <div class="grid-4 agents-stats">
          <div class="card agents-stat">
            <span class="text-sm text-muted">任务总数</span>
            <strong class="agents-stat-value">{{ stats.total }}</strong>
          </div>
          <div class="card agents-stat">
            <span class="text-sm text-muted">进行中</span>
            <strong class="agents-stat-value">{{ stats.doing }}</strong>
          </div>
          <div class="card agents-stat">
            <span class="text-sm text-muted">待审核</span>
            <strong class="agents-stat-value">{{ stats.review }}</strong>
          </div>
          <div class="card agents-stat">
            <span class="text-sm text-muted">阻塞</span>
            <strong class="agents-stat-value">{{ stats.blocked }}</strong>
          </div>
        </div>

        <div class="agents-actions">
          <button type="button" class="btn" :disabled="dispatching || taskBusy" @click="askDispatch">
            {{ dispatching ? '派发中…' : '派发就绪任务' }}
          </button>
        </div>
        <p v-if="dispatchNotice" class="alert alert-info agents-warning">{{ dispatchNotice }}</p>
        <p class="text-muted text-sm">
          Workboard dispatch 受沙箱限制（可能返回 target agent is not sandboxed）；需要启动团队或子代理时，请直接与对应 coordinator 对话。
        </p>

        <div v-if="!workboardCards.length" class="card empty-card">
          <p class="empty-title">暂无任务</p>
          <p class="empty-desc">可以新建任务；派发会把 ready 任务变成子代理 worker 运行。</p>
        </div>

        <template v-else>
          <div class="agents-board" aria-label="Workboard 任务板">
            <section v-for="column in columns" :key="column.key" class="agents-column">
              <div class="agents-column-head">
                <strong>{{ column.label }}</strong>
                <span class="text-muted text-sm">{{ column.cards.length }}</span>
              </div>
              <p v-if="!column.cards.length" class="agents-column-empty text-muted text-sm">暂无</p>
              <div
                v-for="card in column.cards"
                :key="card.id"
                class="agents-task"
                :class="{ 'agents-task-active': card.id === selectedCardId }"
                role="button"
                tabindex="0"
                @click="selectedCardId = card.id"
                @keydown.enter.prevent="selectedCardId = card.id"
                @keydown.space.prevent="selectedCardId = card.id"
              >
                <span class="agents-task-title">{{ card.title }}</span>
                <span class="agents-task-meta text-muted text-sm">
                  <span v-if="card.agentId">{{ card.agentId }}</span>
                  <span v-if="card.priority">{{ priorityLabel(card.priority) }}</span>
                  <span v-if="card.sessionKey" class="agents-session-chip">关联会话</span>
                </span>
              </div>
            </section>
          </div>

          <aside v-if="selectedCard" class="card agents-task-detail">
            <div class="agents-detail-head">
              <div>
                <h2>{{ selectedCard.title }}</h2>
                <p class="text-muted text-sm">{{ selectedCard.id }}</p>
              </div>
            </div>

            <div class="agents-badges">
              <span class="badge badge-blue">{{ statusLabel(selectedCard.status) }}</span>
              <span v-if="selectedCard.priority" class="badge badge-yellow">
                {{ priorityLabel(selectedCard.priority) }}
              </span>
              <span v-for="label in selectedCard.labels" :key="label" class="badge">{{ label }}</span>
            </div>

            <dl class="agents-fields">
              <div>
                <dt>负责人</dt>
                <dd>{{ selectedCard.agentId || '未分配' }}</dd>
              </div>
              <div>
                <dt>更新时间</dt>
                <dd>{{ formatDate(selectedCard.updatedAt) }}</dd>
              </div>
              <div v-if="selectedCard.sessionKey">
                <dt>关联会话</dt>
                <dd class="agents-break">{{ selectedCard.sessionKey }}</dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd>{{ formatDate(selectedCard.createdAt) }}</dd>
              </div>
            </dl>

            <p v-if="selectedCard.notes" class="agents-notes">{{ selectedCard.notes }}</p>

            <section class="agents-section">
              <h3 class="agents-section-title">任务操作</h3>
              <div class="agents-actions">
                <select v-model="statusDraft" class="form-select" aria-label="任务状态">
                  <option v-for="option in STATUS_OPTIONS" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
                <button type="button" class="btn btn-primary" :disabled="taskBusy" @click="saveStatus">
                  {{ taskBusy ? '处理中…' : '更新状态' }}
                </button>
                <button
                  v-if="selectedCard.sessionKey"
                  type="button"
                  class="btn btn-danger"
                  :disabled="taskBusy"
                  @click="askAbortSession(selectedCard.sessionKey)"
                >
                  停止关联会话
                </button>
              </div>
              <p class="text-muted text-sm">
                状态改动写官方 Workboard；停止会话走 gateway call sessions.abort。
              </p>
            </section>

            <section class="agents-section">
              <h3 class="agents-section-title">活动</h3>
              <p v-if="!selectedCard.events.length" class="text-muted text-sm">暂无事件记录。</p>
              <ol v-else class="agents-timeline">
                <li v-for="(event, index) in selectedCard.events" :key="event.id || index">
                  <span class="text-muted text-sm">{{ formatDate(event.at) }}</span>
                  <span>{{ describeEvent(event) }}</span>
                </li>
              </ol>
            </section>

            <section v-if="selectedCard.sessionKey" class="agents-section">
              <h3 class="agents-section-title">关联会话链路</h3>
              <div v-if="selectedChain.length" class="agents-chain">
                <template v-for="(session, index) in selectedChain" :key="session.key">
                  <span class="agents-chain-node">{{ session.agentId }}</span>
                  <span v-if="index < selectedChain.length - 1" class="text-muted">→</span>
                </template>
              </div>
              <p v-else class="text-muted text-sm">会话元数据中暂未找到该会话。</p>
            </section>
          </aside>
        </template>
      </template>
    </template>

    <template v-else-if="tab === 'sessions'">
      <div v-if="loading && !sessions.length" class="card empty-card">
        <p class="empty-desc">正在读取会话…</p>
      </div>
      <div v-else-if="!sessions.length" class="card empty-card">
        <p class="empty-title">暂无会话</p>
        <p class="empty-desc">还没有可显示的会话记录。</p>
      </div>
      <template v-else>
        <p class="text-muted text-sm">
          共 {{ sessionsTotal }} 条；当前显示 {{ sessions.length }} 条
          <span v-if="sessionsHasMore">（还有更多，请在 OpenClaw Web 界面查看）</span>
        </p>
        <div class="card table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>会话</th>
                <th>状态</th>
                <th>模型</th>
                <th>Token</th>
                <th>更新时间</th>
                <th>父会话</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="session in sessions" :key="session.key">
                <td>{{ session.agentId }}</td>
                <td>
                  <div>{{ session.label || session.key }}</div>
                  <div v-if="session.label" class="agents-session-key">{{ session.key }}</div>
                </td>
                <td>{{ statusLabel(session.status || session.kind || '') || '—' }}</td>
                <td>{{ formatModel(session) }}</td>
                <td>{{ formatTokens(session.totalTokens) }}</td>
                <td>{{ formatDate(session.updatedAt) }}</td>
                <td class="agents-session-key">
                  {{ session.parentSessionKey || session.spawnedBy || '—' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>

    <template v-else>
      <div v-if="loading && !sessions.length" class="card empty-card">
        <p class="empty-desc">正在读取子代理会话…</p>
      </div>
      <div v-else-if="!subagentSessions.length" class="card empty-card">
        <p class="empty-title">暂无子代理会话</p>
        <p class="empty-desc">子代理会话从 sessions 元数据识别；启动子代理后这里会出现。</p>
      </div>
      <template v-else>
        <p class="text-muted text-sm">
          子代理会话来自 sessions 元数据；停止通过 gateway call sessions.abort，实时运行态请以 OpenClaw Web 界面为准。
        </p>
        <div class="card table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>会话</th>
                <th>状态</th>
                <th>模型</th>
                <th>更新时间</th>
                <th>父会话</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="session in subagentSessions" :key="session.key">
                <td>{{ session.agentId }}</td>
                <td>
                  <div>{{ session.label || session.key }}</div>
                  <div v-if="session.label" class="agents-session-key">{{ session.key }}</div>
                </td>
                <td>{{ statusLabel(session.status || '') || '—' }}</td>
                <td>{{ formatModel(session) }}</td>
                <td>{{ formatDate(session.updatedAt) }}</td>
                <td class="agents-session-key">
                  {{ session.parentSessionKey || session.spawnedBy || '—' }}
                </td>
                <td>
                  <button
                    type="button"
                    class="btn btn-sm btn-danger"
                    :disabled="taskBusy"
                    @click="askAbortSession(session.key)"
                  >
                    停止
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>

    <ConfirmDialog
      v-model:visible="confirmVisible"
      :title="confirmTitle"
      :message="confirmMessage"
      :danger="confirmDanger"
      :confirm-text="confirmText"
      cancel-text="取消"
      @confirm="runConfirmedAction"
      @cancel="cancelConfirmedAction"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import { showToast } from '@/composables/useToast'
import type {
  AgentRosterItem,
  AgentSessionView,
  WorkboardCardView,
  WorkboardEventView,
  WorkboardStatusView
} from '../../../electron/main/agents/types'

interface TaskColumn {
  key: string
  label: string
  cards: WorkboardCardView[]
}

const STATUS_COLUMNS: Array<{ key: string; label: string; statuses: string[] }> = [
  { key: 'todo', label: '待办', statuses: ['triage', 'backlog', 'todo', 'scheduled'] },
  { key: 'doing', label: '进行中', statuses: ['ready', 'running'] },
  { key: 'review', label: '待审核', statuses: ['review'] },
  { key: 'blocked', label: '阻塞', statuses: ['blocked'] },
  { key: 'done', label: '已完成', statuses: ['done'] }
]

const STATUS_LABELS: Record<string, string> = {
  triage: '待分诊',
  backlog: '待排期',
  todo: '待办',
  scheduled: '已排期',
  ready: '待执行',
  running: '进行中',
  review: '待审核',
  blocked: '阻塞',
  done: '已完成',
  active: '活跃',
  idle: '空闲',
  queued: '排队',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止'
}

const PRIORITY_LABELS: Record<string, string> = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急'
}

const STATUS_OPTIONS = [
  'triage',
  'backlog',
  'todo',
  'scheduled',
  'ready',
  'running',
  'review',
  'blocked',
  'done'
].map((value) => ({ value, label: STATUS_LABELS[value] ?? value }))

const PRIORITY_OPTIONS = ['low', 'normal', 'high', 'urgent'].map((value) => ({
  value,
  label: PRIORITY_LABELS[value] ?? value
}))

const tab = ref<'tasks' | 'sessions' | 'subagents'>('tasks')
const loading = ref(false)
const error = ref('')
const taskBusy = ref(false)
const dispatching = ref(false)
const enabling = ref(false)
const workboardStatus = ref<WorkboardStatusView | null>(null)
const workboardCards = ref<WorkboardCardView[]>([])
const sessions = ref<AgentSessionView[]>([])
const agents = ref<AgentRosterItem[]>([])
const sessionsTotal = ref(0)
const sessionsHasMore = ref(false)
const selectedCardId = ref('')
const statusDraft = ref('todo')
const enableNotice = ref('')
const dispatchNotice = ref('')

const showCreateTask = ref(false)
const taskTitle = ref('')
const taskNotes = ref('')
const taskAgentId = ref('')
const taskPriority = ref('normal')

const confirmVisible = ref(false)
const confirmTitle = ref('请确认')
const confirmMessage = ref('')
const confirmDanger = ref(false)
const confirmText = ref('确定')
const confirmKind = ref<'enable' | 'dispatch' | 'abort' | null>(null)
const pendingSessionKey = ref('')

const selectedCard = computed(
  () => workboardCards.value.find((card) => card.id === selectedCardId.value) ?? null
)

const columns = computed<TaskColumn[]>(() => {
  const defs: TaskColumn[] = STATUS_COLUMNS.map((column) => ({
    key: column.key,
    label: column.label,
    cards: workboardCards.value.filter((card) => column.statuses.includes(card.status))
  }))
  const known = new Set(STATUS_COLUMNS.flatMap((column) => column.statuses))
  const other = workboardCards.value.filter((card) => !known.has(card.status))
  if (other.length) defs.push({ key: 'other', label: '其他', cards: other })
  return defs
})

const stats = computed(() => {
  const count = (statuses: string[]): number =>
    workboardCards.value.filter((card) => statuses.includes(card.status)).length
  return {
    total: workboardCards.value.length,
    doing: count(['ready', 'running']),
    review: count(['review']),
    blocked: count(['blocked'])
  }
})

const selectedChain = computed<AgentSessionView[]>(() => {
  const startKey = selectedCard.value?.sessionKey
  if (!startKey) return []
  const byKey = new Map(sessions.value.map((session) => [session.key, session]))
  const chain: AgentSessionView[] = []
  const seen = new Set<string>()
  let current = byKey.get(startKey)
  for (let depth = 0; current && depth < 64; depth++) {
    if (seen.has(current.key)) break
    seen.add(current.key)
    chain.unshift(current)
    const parentKey = current.parentSessionKey ?? current.spawnedBy
    current = parentKey ? byKey.get(parentKey) : undefined
  }
  return chain
})

const subagentSessions = computed(() =>
  sessions.value.filter(
    (session) =>
      Boolean(session.subagentRole) ||
      session.key.includes(':subagent:') ||
      (session.spawnDepth ?? 0) > 0
  )
)

const workboardDisabledText = computed(() => {
  switch (workboardStatus.value?.reason) {
    case 'config-missing':
      return '未找到 openclaw.json，请先完成环境初始化。'
    case 'plugins-disabled':
      return 'OpenClaw 插件系统已被全局关闭。'
    case 'denied':
      return 'Workboard 在 plugins.deny 中，需先从黑名单移除。'
    case 'not-allowed':
      return 'Workboard 不在 plugins.allow 白名单中，需先加入白名单。'
    default:
      return 'Workboard 插件当前未启用。'
  }
})

function errorMessage(value: unknown, fallback: string): string {
  return value instanceof Error && value.message ? value.message : fallback
}

function statusLabel(value: string): string {
  return STATUS_LABELS[value] ?? value
}

function priorityLabel(value: string): string {
  return PRIORITY_LABELS[value] ?? value
}

function formatDate(value?: number): string {
  if (value === undefined) return '—'
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return '—'
  }
}

function formatTokens(value?: number): string {
  return value === undefined ? '—' : value.toLocaleString('zh-CN')
}

function formatModel(session: AgentSessionView): string {
  if (session.modelProvider && session.model) return `${session.modelProvider}/${session.model}`
  return session.model || session.modelProvider || '—'
}

function describeEvent(event: WorkboardEventView): string {
  if (event.kind === 'created') return `创建${event.toStatus ? ` → ${statusLabel(event.toStatus)}` : ''}`
  if (event.kind === 'moved') {
    const from = event.fromStatus ? `${statusLabel(event.fromStatus)} → ` : ''
    return `移动 ${from}${event.toStatus ? statusLabel(event.toStatus) : ''}`.trim()
  }
  return event.kind || '事件'
}

async function load(): Promise<void> {
  loading.value = true
  const errors: string[] = []

  try {
    workboardStatus.value = await window.api.agents.workboard.status()
  } catch (value) {
    errors.push(errorMessage(value, '读取 Workboard 状态失败'))
  }

  if (workboardStatus.value?.enabled !== false) {
    try {
      const view = await window.api.agents.workboard.list()
      workboardCards.value = view.cards
      if (!view.enabled) {
        workboardStatus.value = { enabled: false, ...(view.reason ? { reason: view.reason } : {}) }
        selectedCardId.value = ''
      } else {
        if (!workboardStatus.value) workboardStatus.value = { enabled: true }
        if (!view.cards.some((card) => card.id === selectedCardId.value)) {
          selectedCardId.value = view.cards[0]?.id ?? ''
        }
      }
    } catch (value) {
      errors.push(errorMessage(value, '读取 Workboard 任务失败'))
    }
  } else {
    workboardCards.value = []
    selectedCardId.value = ''
  }

  try {
    const view = await window.api.agents.sessions()
    sessions.value = view.sessions
    sessionsTotal.value = view.totalCount
    sessionsHasMore.value = view.hasMore
  } catch (value) {
    errors.push(errorMessage(value, '读取会话列表失败'))
  }

  try {
    const roster = await window.api.agents.roster()
    agents.value = roster.agents
  } catch {
    agents.value = []
  }

  error.value = errors.join('；')
  loading.value = false
}

async function openWeb(): Promise<void> {
  try {
    await window.api.claw.openWeb()
  } catch {
    /* 外部浏览器打开失败不阻断页面 */
  }
}

async function createTask(): Promise<void> {
  if (!taskTitle.value.trim()) {
    showToast('请填写任务标题', 'warning')
    return
  }
  taskBusy.value = true
  try {
    const card = await window.api.agents.workboard.create({
      title: taskTitle.value.trim(),
      status: 'todo',
      priority: taskPriority.value,
      ...(taskNotes.value.trim() ? { notes: taskNotes.value.trim() } : {}),
      ...(taskAgentId.value ? { agentId: taskAgentId.value } : {})
    })
    showToast('任务已创建', 'success')
    taskTitle.value = ''
    taskNotes.value = ''
    taskAgentId.value = ''
    taskPriority.value = 'normal'
    showCreateTask.value = false
    selectedCardId.value = card.id
    await load()
  } catch (value) {
    showToast(errorMessage(value, '创建任务失败'), 'error')
  } finally {
    taskBusy.value = false
  }
}

async function saveStatus(): Promise<void> {
  if (!selectedCard.value || !statusDraft.value) return
  taskBusy.value = true
  try {
    await window.api.agents.workboard.move(selectedCard.value.id, statusDraft.value)
    showToast('任务状态已更新', 'success')
    await load()
  } catch (value) {
    showToast(errorMessage(value, '更新任务状态失败'), 'error')
  } finally {
    taskBusy.value = false
  }
}

function askEnableWorkboard(): void {
  confirmTitle.value = '启用 Workboard'
  confirmMessage.value =
    '启用后 Workboard 将随网关加载；默认只向 Agent 暴露 3 个会话看板工具，卡片工具需要显式配置 tools.alsoAllow。启用需要重启网关后生效。'
  confirmDanger.value = false
  confirmText.value = '启用'
  confirmKind.value = 'enable'
  confirmVisible.value = true
}

function askDispatch(): void {
  confirmTitle.value = '派发就绪任务'
  confirmMessage.value =
    '将调用 Workboard dispatch，把 ready 任务派发为子代理 worker 运行；需要网关正在运行。受沙箱限制，部分 Agent 会被拒绝，失败时请直接与 coordinator 对话启动。'
  confirmDanger.value = false
  confirmText.value = '派发'
  confirmKind.value = 'dispatch'
  confirmVisible.value = true
}

function askAbortSession(sessionKey: string): void {
  confirmTitle.value = '停止会话'
  confirmMessage.value = `将通过 Gateway 停止会话：${sessionKey}\n这会中止该会话当前运行及其中控制的子代理，请确认。`
  confirmDanger.value = true
  confirmText.value = '停止'
  confirmKind.value = 'abort'
  pendingSessionKey.value = sessionKey
  confirmVisible.value = true
}

function cancelConfirmedAction(): void {
  confirmKind.value = null
  pendingSessionKey.value = ''
}

async function runConfirmedAction(): Promise<void> {
  const kind = confirmKind.value
  const sessionKey = pendingSessionKey.value
  confirmKind.value = null
  pendingSessionKey.value = ''

  if (kind === 'enable') {
    if (enabling.value) return
    enabling.value = true
    try {
      const result = await window.api.agents.workboard.enable()
      enableNotice.value = result.alreadyEnabled
        ? 'Workboard 已启用；请重启网关后刷新。'
        : '已写入启用配置；请重启网关后刷新。'
      showToast('Workboard 已启用，请重启网关', 'success')
    } catch (value) {
      showToast(errorMessage(value, '启用 Workboard 失败'), 'error')
    } finally {
      enabling.value = false
    }
    return
  }

  if (kind === 'dispatch') {
    if (dispatching.value) return
    dispatching.value = true
    try {
      const result = await window.api.agents.workboard.dispatch()
      if (result.gatewayUnavailable) {
        dispatchNotice.value = '网关未运行，无法派发；请先在控制台启动网关。'
        showToast('网关未运行，无法派发任务', 'warning')
      } else if (
        result.startFailuresCount > 0 ||
        (result.startedCount === 0 && result.count > 0)
      ) {
        dispatchNotice.value = `派发未完全成功：计数 ${result.count}，启动 ${result.startedCount}，启动失败 ${result.startFailuresCount}。请直接与 coordinator 对话启动团队/子代理。`
        showToast('部分任务启动失败', 'warning')
      } else {
        dispatchNotice.value = `已派发：计数 ${result.count}，启动 ${result.startedCount}，启动失败 ${result.startFailuresCount}。`
        showToast('已派发就绪任务', 'success')
      }
      await load()
    } catch (value) {
      showToast(errorMessage(value, '派发任务失败'), 'error')
    } finally {
      dispatching.value = false
    }
    return
  }

  if (kind === 'abort' && sessionKey) {
    taskBusy.value = true
    try {
      await window.api.agents.abortSession(sessionKey)
      showToast('已请求停止会话', 'success')
      await load()
    } catch (value) {
      showToast(errorMessage(value, '停止会话失败'), 'error')
    } finally {
      taskBusy.value = false
    }
  }
}

watch(
  selectedCard,
  (card) => {
    statusDraft.value = card?.status ?? 'todo'
  },
  { immediate: true }
)

onMounted(() => {
  void load()
})
</script>

<style src="./agents.css"></style>
