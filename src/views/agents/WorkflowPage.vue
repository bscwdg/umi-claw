<!--
  src/views/agents/WorkflowPage.vue —— 工作流页 V1（只读实时观察）
  数据来自 Gateway sessions.subscribe 快照 + sessions.changed / session.message 事件；
  V1 只显示流程图、日志、Token 与节点详情，不做自定义 DAG 编辑器，不使用 Workboard dispatch。
-->
<template>
  <div
    class="page-container workflow-page"
    :class="{ 'workflow-motion-paused': connection !== 'online' }"
  >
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

    <DismissibleAlert v-if="error" type="danger" @dismiss="error = ''">{{ error }}</DismissibleAlert>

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
        <span class="text-muted text-sm workflow-stat-sub">
          按当前筛选：实时会话元数据（已清理历史见节点）
        </span>
      </div>
      <div class="card workflow-stat">
        <span class="text-sm text-muted">Token 消耗</span>
        <strong class="workflow-stat-value">{{ formatTokens(stats.totalTokens) }}</strong>
        <span class="text-muted text-sm workflow-stat-sub">
          按当前筛选 · 新鲜计数 {{ formatTokens(stats.freshTokens) }}
        </span>
      </div>
    </div>

    <div
      class="workflow-main-grid"
      :class="{
        'workflow-main-grid-expanded': expanded,
        'workflow-logs-collapsed': logsCollapsed
      }"
    >
      <section class="card workflow-graph-card">
        <div class="workflow-card-head">
          <div class="workflow-card-head-top">
            <div>
              <h2>实时流程图</h2>
              <p class="text-muted text-sm">
                实线=派发，虚线=结果返回，点线=任务接力/交付物；点击节点查看详情
              </p>
            </div>
            <button
              type="button"
              class="btn btn-sm btn-icon"
              :aria-label="expanded ? '还原流程图' : '撑满应用显示流程图'"
              :aria-pressed="expanded"
              :title="expanded ? '还原流程图（Esc）' : '撑满应用显示流程图'"
              @click="toggleExpanded"
            >
              <svg v-if="expanded" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path
                  d="M8 6h4V2M6 8H2v4M12 2 8.5 5.5M2 12l3.5-3.5"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              <svg v-else width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path
                  d="M8 2h4v4M6 12H2V8M12 2 8.5 5.5M2 12l3.5-3.5"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
          </div>
          <div class="workflow-card-tools">
            <div class="workflow-legend" aria-label="节点状态图例">
              <span><i class="workflow-dot workflow-dot-active"></i>运行中</span>
              <span><i class="workflow-dot workflow-dot-done"></i>已完成</span>
              <span><i class="workflow-dot workflow-dot-idle"></i>待执行</span>
              <span><i class="workflow-dot workflow-dot-error"></i>异常</span>
              <span><i class="workflow-dot workflow-dot-warning"></i>结果未达成</span>
              <span><i class="workflow-legend-line"></i>实线=派发</span>
              <span><i class="workflow-legend-line workflow-legend-line-return"></i>虚线=结果返回</span>
              <span><i class="workflow-legend-line workflow-legend-line-handoff"></i>点线=任务接力</span>
              <span><i class="workflow-legend-line workflow-legend-line-channel"></i>虚线=渠道消息</span>
            </div>
          </div>
        </div>
        <div class="workflow-filter-row" role="group" aria-label="流程状态筛选">
          <span class="text-muted text-sm">筛选</span>
          <label v-for="option in FILTER_OPTIONS" :key="option.value" class="workflow-filter-item">
            <input v-model="stateFilter" type="checkbox" :value="option.value" />
            <span>{{ option.label }}</span>
          </label>
          <span class="text-muted text-sm">
            显示 {{ visibleSessions.length }} / {{ taskScopedSessions.length }}
            <template v-if="derivedVisibleCount > 0">
              （含已清理子会话 {{ derivedVisibleCount }}）
            </template>
            <template v-if="contextSessions.length > visibleSessions.length">
              （含父上下文 {{ contextSessions.length - visibleSessions.length }}）
            </template>
          </span>
          <button type="button" class="btn btn-sm" @click="selectAllStates">全选</button>
          <button type="button" class="btn btn-sm" @click="selectOnlyActiveStates">
            只看运行中
          </button>
          <label class="workflow-task-filter">
            <span class="text-muted text-sm">任务</span>
            <select
              v-model="taskFilter"
              class="form-select form-select-sm workflow-task-select"
              aria-label="任务筛选"
            >
              <option value="recent">最近任务</option>
              <option value="all-tasks">全部任务</option>
              <option value="all">全部会话</option>
              <option v-for="task in tasks" :key="task.id" :value="task.id">
                {{ taskOptionLabel(task) }}
              </option>
            </select>
          </label>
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
        <div
          v-if="activeTask"
          class="workflow-task-banner"
          :aria-label="taskFilter === 'recent' ? '当前任务' : '选中任务'"
        >
          <span class="workflow-task-banner-label">
            {{ taskFilter === 'recent' ? '当前任务' : '选中任务' }}
          </span>
          <span class="workflow-task-banner-text" :title="activeTask.text">
            {{ activeTask.text || '未命名任务' }}
          </span>
          <span class="workflow-task-banner-meta">{{ taskBannerSummary(activeTask) }}</span>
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
            :title="`按 Owner ${group.ownerLabel || group.ownerId} 过滤（${group.sessions.length} 个节点）`"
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
          快照还有更多会话未展示（已加载 {{ sessions.length }} / 共 {{ snapshotTotal }}<template
            v-if="snapshotLimit"
          >，上限 {{ snapshotLimit }}</template>）
        </span>
        <div v-if="!sessions.length" class="workflow-empty">
          <p class="empty-title">暂无会话数据</p>
          <p class="empty-desc">等待 Gateway 的 sessions.subscribe 快照；请确认网关已启动。</p>
        </div>
        <div v-else-if="!visibleSessions.length" class="workflow-empty">
          <p class="empty-title">当前筛选没有会话</p>
          <p class="empty-desc">可勾选其他状态、点「全选」或等待会话状态变化。</p>
        </div>
        <div v-else class="workflow-canvas-scroll">
          <div
            class="workflow-canvas"
            :style="{ width: layout.width + 'px', height: layout.height + 'px' }"
          >
            <div
              v-for="separator in layout.separators"
              :key="separator.key"
              class="workflow-separator"
              :style="{ top: separator.y + 'px' }"
              aria-hidden="true"
            ></div>
            <svg
              class="workflow-edges"
              :width="layout.width"
              :height="layout.height"
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="workflow-spawn-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--border)" />
                </marker>
                <marker
                  id="workflow-return-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--text-muted)" />
                </marker>
                <marker
                  id="workflow-handoff-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--warning)" />
                </marker>
                <marker
                  id="workflow-channel-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--accent)" />
                </marker>
              </defs>
              <path
                v-for="edge in edgePaths"
                :key="edge.key"
                class="workflow-edge"
                :d="edge.path"
                marker-end="url(#workflow-spawn-arrow)"
              />
              <path
                v-for="edge in returnEdgePaths"
                :key="'return-' + edge.key"
                class="workflow-edge workflow-edge-return"
                :d="edge.path"
                marker-end="url(#workflow-return-arrow)"
              />
              <path
                v-for="edge in handoffEdges"
                :key="edge.key"
                class="workflow-edge workflow-edge-handoff"
                :d="edge.path"
                marker-end="url(#workflow-handoff-arrow)"
              >
                <title>{{ edge.title }}</title>
              </path>
              <path
                v-for="edge in activeFlowEdges"
                :key="edge.key"
                class="workflow-edge-flow"
                :class="'workflow-edge-flow-' + edge.kind"
                :d="edge.path"
              />
              <text
                v-for="edge in handoffEdges"
                :key="edge.key + '-label'"
                class="workflow-edge-label"
                :x="edge.x"
                :y="edge.y"
              >
                {{ edge.label }}
              </text>
              <path
                v-for="(path, index) in layout.channelEdgePaths"
                :key="'channel-' + index"
                class="workflow-edge workflow-edge-channel"
                :d="path"
                marker-end="url(#workflow-channel-arrow)"
              />
            </svg>
            <div
              v-for="item in layout.nodes"
              :key="item.node.session.key"
              class="workflow-node"
              :class="{
                'workflow-node-task-root': isTaskNodeKey(item.node.session.key),
                'workflow-node-active': nodeState(item.node.session) === 'active',
                'workflow-node-done': nodeState(item.node.session) === 'done',
                'workflow-node-error': nodeState(item.node.session) === 'error',
                'workflow-node-outcome-failed': nodeOutcome(item.node.session) === 'failed',
                'workflow-node-selected': item.node.session.key === selectedKey,
                'workflow-node-context': !visibleSessions.some((session) => session.key === item.node.session.key)
              }"
              :style="{ left: item.x + 'px', top: item.y + 'px' }"
              :aria-label="nodeTooltip(item.node.session)"
              :aria-pressed="
                isTaskNodeKey(item.node.session.key)
                  ? undefined
                  : item.node.session.key === selectedKey
              "
              :role="isTaskNodeKey(item.node.session.key) ? 'note' : 'button'"
              :tabindex="isTaskNodeKey(item.node.session.key) ? undefined : 0"
              @mouseenter="showHover(item.node.session.key, $event)"
              @mouseleave="scheduleHideHover"
              @focus="focusNode(item.node.session.key, $event)"
              @blur="blurNode"
              @click="selectNode(item.node.session.key)"
              @keydown.enter.prevent="selectNode(item.node.session.key)"
              @keydown.space.prevent="selectNode(item.node.session.key)"
            >
              <div class="workflow-node-head">
                <strong class="workflow-node-agent" :title="item.node.session.agentId">
                  {{ agentDisplayName(item.node.session) }}
                </strong>
                <span class="workflow-node-status">{{ statusLabel(item.node.session) }}</span>
              </div>
              <div
                v-if="agentDisplayMeta(item.node.session) || item.node.session.ownerLabel"
                class="workflow-node-agent-meta"
              >
                <span
                  v-if="agentDisplayMeta(item.node.session)"
                  class="workflow-node-agent-meta-text"
                >
                  {{ agentDisplayMeta(item.node.session) }}
                </span>
                <span v-if="item.node.session.ownerLabel" class="workflow-node-owner">
                  Owner：{{ item.node.session.ownerLabel }}
                </span>
              </div>
              <div class="workflow-node-task" :title="item.node.session.key">
                {{ nodeHeading(item.node.session) }}
              </div>
              <div
                v-if="isTaskNodeKey(item.node.session.key)"
                class="workflow-node-activity workflow-node-task-progress"
              >
                <span class="workflow-node-activity-label">子会话</span>
                <span class="workflow-node-activity-text">
                  {{ taskNodeProgressLabel(item.node.session) }}
                </span>
              </div>
              <div
                v-else
                class="workflow-node-activity"
                :title="latestActivityTitle(item.node.session)"
              >
                <span class="workflow-node-activity-label">最新</span>
                <span class="workflow-node-activity-text">
                  {{ latestActivityText(item.node.session) }}
                </span>
              </div>
              <div
                v-if="
                  nodeStep(item.node.session) ||
                  nodeOutcome(item.node.session) === 'failed' ||
                  item.node.session.derived
                "
                class="workflow-node-meta workflow-node-meta-badges"
              >
                <span v-if="nodeStep(item.node.session)" class="workflow-node-step">
                  {{ nodeStepLabel(item.node.session) }}
                </span>
                <span
                  v-if="nodeOutcome(item.node.session) === 'failed'"
                  class="workflow-node-outcome-badge"
                >
                  结果未达成
                </span>
                <span v-if="item.node.session.derived" class="workflow-node-derived">
                  已清理
                </span>
              </div>
              <div
                v-if="!isTaskNodeKey(item.node.session.key)"
                class="workflow-node-meta workflow-node-meta-tokens"
              >
                <span>
                  {{ formatTokens(item.node.session.totalTokens) }} Token · 深度
                  {{ item.node.depth }}
                </span>
              </div>
            </div>
            <div
              v-for="terminal in layout.terminals"
              :key="'terminal:' + terminal.parentKey"
              class="workflow-terminal"
              :class="{ 'workflow-terminal-waiting': !terminal.allReturned }"
              :style="{ left: terminal.x + 'px', top: terminal.y + 'px' }"
              :title="terminalTitle(terminal)"
              role="note"
            >
              <div class="workflow-terminal-head">
                <strong class="workflow-terminal-agent">
                  {{ agentDisplayName(terminal.session) }} · 结果汇总
                </strong>
                <span class="workflow-terminal-badge">
                  {{ terminal.allReturned ? '全部返回' : '返回中' }}
                </span>
              </div>
              <div class="workflow-terminal-count">
                已返回 {{ terminal.returned }} / {{ terminal.total }}
              </div>
              <div class="workflow-terminal-hint">子任务结果汇总到此处</div>
            </div>
            <div
              v-for="channel in layout.channels"
              :key="channel.key"
              class="workflow-channel-node"
              :class="
                channel.direction === 'in'
                  ? 'workflow-channel-node-source'
                  : 'workflow-channel-node-push'
              "
              :style="{ left: channel.x + 'px', top: channel.y + 'px' }"
              :title="channelNodeTitle(channel)"
              role="note"
            >
              <strong class="workflow-channel-label">{{ channel.label }}</strong>
              <span class="workflow-channel-direction">
                {{
                  channel.scope === 'session'
                    ? channel.direction === 'in'
                      ? '会话来源'
                      : '会话推送'
                    : channel.direction === 'in'
                      ? '来自'
                      : '推送至'
                }}
              </span>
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
            <strong>{{ agentDisplayName(hoveredSession) }}</strong>
            <span class="workflow-node-status">{{ statusLabel(hoveredSession) }}</span>
          </div>
          <p class="workflow-hover-title workflow-break">
            {{ sessionTaskLabel(hoveredSession) }}
          </p>
          <p class="workflow-hover-key workflow-break">{{ hoveredSession.key }}</p>
          <dl class="workflow-fields">
            <div>
              <dt>Agent</dt>
              <dd class="workflow-break">
                {{ hoveredSession.agentId }}
                <template v-if="agentDisplayMeta(hoveredSession)">
                  · {{ agentDisplayMeta(hoveredSession) }}
                </template>
              </dd>
            </div>
            <div>
              <dt>模型</dt>
              <dd>{{ formatModel(hoveredSession) }}</dd>
            </div>
            <div v-if="nodeStep(hoveredSession)">
              <dt>任务步骤</dt>
              <dd>{{ nodeStepLabel(hoveredSession) }}</dd>
            </div>
            <div>
              <dt>运行状态</dt>
              <dd>{{ statusLabel(hoveredSession) }}</dd>
            </div>
            <div v-if="nodeOutcome(hoveredSession)">
              <dt>任务结果</dt>
              <dd>{{ outcomeLabel(hoveredSession) }}</dd>
            </div>
            <div v-if="handoffSummary(hoveredSession)">
              <dt>交付物接力</dt>
              <dd class="workflow-break">{{ handoffSummary(hoveredSession) }}</dd>
            </div>
            <div>
              <dt>最近活动</dt>
              <dd class="workflow-break">{{ latestActivityText(hoveredSession) }}</dd>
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

      <section
        class="card workflow-logs"
        :class="{ 'workflow-logs-folded': logsCollapsed }"
      >
        <button
          v-if="logsCollapsed"
          type="button"
          class="workflow-logs-expand"
          aria-label="展开日志"
          title="展开日志"
          @click="toggleLogsCollapsed"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path
              d="M10 3.5 6.5 7l3.5 3.5M6 3.5 2.5 7 6 10.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span>日志</span>
        </button>
        <template v-if="!logsCollapsed">
          <div class="workflow-logs-head">
            <div class="workflow-logs-title-row">
              <h2>实时日志</h2>
              <button
                type="button"
                class="btn btn-sm btn-icon"
                aria-label="向右折叠日志"
                title="向右折叠日志"
                @click="toggleLogsCollapsed"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path
                    d="M4 3.5 7.5 7 4 10.5M8 3.5 11.5 7 8 10.5"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </button>
            </div>
            <div class="workflow-logs-sub-row">
              <p class="text-muted text-sm">
                来自 session.message 实时事件、chat.history 与已清理子会话归档（按会话保留最近
                {{ WORKFLOW_LOG_LIMIT_PER_SESSION }} 条，全局最多 {{ WORKFLOW_LOG_LIMIT_TOTAL }} 条）
              </p>
              <div class="workflow-log-tools" role="group" aria-label="日志范围">
                <button
                  type="button"
                  class="btn btn-sm"
                  :class="{ 'workflow-log-scope-active': logScope === 'all' }"
                  :aria-pressed="logScope === 'all'"
                  @click="logScope = 'all'"
                >
                  全部
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  :class="{ 'workflow-log-scope-active': logScope === 'session' }"
                  :aria-pressed="logScope === 'session'"
                  :disabled="!selected"
                  @click="logScope = 'session'"
                >
                  当前会话
                </button>
              </div>
            </div>
          </div>
          <p v-if="historyLoadingSelected" class="text-muted text-sm workflow-log-status">
            正在读取历史日志…
          </p>
          <p v-else-if="historyErrorSelected" class="text-muted text-sm workflow-log-status">
            历史日志读取失败：{{ historyErrorSelected }}
          </p>
          <p v-if="!visibleLogs.length" class="text-muted text-sm workflow-log-empty">
            {{ logEmptyText }}
          </p>
          <ol v-else ref="logListRef" class="workflow-log-list">
            <li
              v-for="(entry, index) in visibleLogs"
              :key="logEntryKey(entry, index)"
              class="workflow-log-item"
            >
              <span class="workflow-log-time">{{ formatTime(entry.at) }}</span>
              <span class="workflow-log-role">{{ roleLabel(entry.role) }}</span>
              <span class="workflow-log-agent">{{ entry.agentId || '未知 Agent' }}</span>
              <span
                v-if="logScope === 'all'"
                class="workflow-log-session"
                :title="entry.sessionKey"
              >
                {{ logSessionLabel(entry.sessionKey) }}
              </span>
              <span class="workflow-log-text">{{ entry.text }}</span>
            </li>
          </ol>
        </template>
      </section>
    </div>

    <div class="workflow-bottom-grid">
      <section class="card workflow-detail">
        <h2>执行详情</h2>
        <template v-if="selected">
          <dl class="workflow-fields">
            <div>
              <dt>运行状态</dt>
              <dd>{{ statusLabel(selected) }}</dd>
            </div>
            <div v-if="nodeOutcome(selected)">
              <dt>任务结果</dt>
              <dd>{{ outcomeLabel(selected) }}</dd>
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
            <div v-if="selected.derived">
              <dt>节点来源</dt>
              <dd>已清理子会话（由父会话 transcript / 归档恢复）</dd>
            </div>
            <div v-if="taskChildOf(selected.key)">
              <dt>任务步骤</dt>
              <dd>
                {{ nodeStepLabel(selected) }} ·
                {{ taskChildOf(selected.key)?.returned ? '结果已返回' : '结果未返回' }}
              </dd>
            </div>
            <div v-if="handoffSummary(selected)">
              <dt>交付物接力</dt>
              <dd class="workflow-break">{{ handoffSummary(selected) }}</dd>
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
              <dd>
                {{ agentDisplayName(selected) }}
                <template v-if="agentDisplayName(selected) !== selected.agentId">
                  （{{ selected.agentId }}）
                </template>
                <template v-if="agentDisplayMeta(selected)"> · {{ agentDisplayMeta(selected) }}</template>
                <template v-if="selected.ownerLabel"> · {{ selected.ownerLabel }}</template>
              </dd>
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
              <dd class="workflow-break">{{ sessionTaskLabel(selected) }}</dd>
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
import {
  clipWorkflowLogText,
  filterWorkflowLogsBySession,
  latestWorkflowActivity,
  WORKFLOW_LOG_LIMIT_PER_SESSION,
  WORKFLOW_LOG_LIMIT_TOTAL,
  WORKFLOW_LOG_UNKNOWN_SESSION,
  workflowLogPreview,
  type WorkflowLogEntry
} from '../../../electron/shared/agentsWorkflowLogs'
import { appendWorkflowLogCache, getWorkflowLogCache } from './workflowLogCache'
import { formatHarnessModelText } from './acpHarnessInit'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import type {
  WorkflowEventView,
  WorkflowMessageView,
  WorkflowSessionView,
  WorkflowSnapshotView,
  WorkflowRouteStatusView,
  WorkflowSessionChannelView,
  WorkflowChannelRefView,
  WorkflowTaskChildView,
  WorkflowTaskGraphView,
  WorkflowTaskHandoffView,
  WorkflowTaskView
} from '../../../electron/main/agents/workflow'

interface PositionedNode {
  node: WorkflowGraphNode<WorkflowSessionView>
  rootKey: string
  x: number
  y: number
}

interface PositionedTerminal {
  parentKey: string
  session: WorkflowSessionView
  x: number
  y: number
  returned: number
  total: number
  allReturned: boolean
}

interface PositionedChannel {
  key: string
  rootKey: string
  direction: 'in' | 'out'
  scope: 'task' | 'session'
  channel: string
  accountId?: string
  label: string
  x: number
  y: number
}

interface DisplayChannel {
  key: string
  channel: string
  accountId?: string
  label: string
  direction: 'in' | 'out'
}

interface TaskNodeMeta {
  task: WorkflowTaskView
  status: string
  outcome: string
}

interface WorkflowAgentInfo {
  name?: string
  acpAgent?: string
  isSystemAgent?: boolean
}

const NODE_WIDTH = 264
const NODE_HEIGHT = 152
const COLUMN_GAP = 56
const ROW_GAP = 14
const PADDING = 16
const HANDOFF_BEND = 34
const EDGE_STUB = 14
const EDGE_BEND = 26
const HANDOFF_LANE_WIDTH = 280
const CHANNEL_WIDTH = 168
const CHANNEL_HEIGHT = 44
const CHANNEL_GAP = 8
const MAX_ACTIVE_FLOW_EDGES = 48
const TASK_NODE_PREFIX = 'task:'
function taskNodeKey(taskId: string): string {
  return `${TASK_NODE_PREFIX}${taskId}`
}
function isTaskNodeKey(key: string): boolean {
  return key.startsWith(TASK_NODE_PREFIX)
}
const CHANNEL_LABELS: Record<string, string> = {
  'openclaw-weixin': '微信',
  weixin: '微信',
  wechat: '微信',
  feishu: '飞书',
  lark: '飞书',
  qqbot: 'QQ',
  qq: 'QQ',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  whatsapp: 'WhatsApp'
}
// 「全部任务」里大量会话来自 Umi Claw 自己的 Web 控制台；它不是用户配置的消息渠道，
// 不画渠道盒，避免每个对话组都多一个「Web 控制台」盒。
const INTERNAL_CHANNEL_IDS = new Set(['webchat', 'openclaw-control-ui', 'dashboard'])

function makeDisplayChannel(
  direction: 'in' | 'out',
  item: WorkflowChannelRefView
): DisplayChannel | null {
  if (!item.channel || INTERNAL_CHANNEL_IDS.has(item.channel)) return null
  return {
    key: `${direction}:${item.channel}:${item.accountId ?? ''}`,
    channel: item.channel,
    ...(item.accountId ? { accountId: item.accountId } : {}),
    label: CHANNEL_LABELS[item.channel] ?? item.channel,
    direction
  }
}

function addDisplayChannel(
  bySession: Map<string, { inbound: DisplayChannel[]; outbound: DisplayChannel[] }>,
  sessionKey: string,
  direction: 'in' | 'out',
  item: WorkflowChannelRefView
): void {
  const channel = makeDisplayChannel(direction, item)
  if (!channel) return
  let entry = bySession.get(sessionKey)
  if (!entry) {
    entry = { inbound: [], outbound: [] }
    bySession.set(sessionKey, entry)
  }
  const target = direction === 'in' ? entry.inbound : entry.outbound
  if (target.some((candidate) => candidate.key === channel.key)) return
  target.push(channel)
}

function taskDisplayChannels(task: WorkflowTaskView): {
  inbound: DisplayChannel[]
  outbound: DisplayChannel[]
} {
  const inbound: DisplayChannel[] = []
  if (task.sourceChannel) {
    const source = makeDisplayChannel('in', task.sourceChannel)
    if (source) inbound.push(source)
  }
  const outbound: DisplayChannel[] = []
  for (const ref of task.outboundChannels ?? []) {
    const channel = makeDisplayChannel('out', ref)
    if (!channel || outbound.some((item) => item.key === channel.key)) continue
    outbound.push(channel)
  }
  return { inbound, outbound }
}

const FILTER_OPTIONS: Array<{
  value: 'active' | 'done' | 'idle' | 'error' | 'failed'
  label: string
}> = [
  { value: 'active', label: '运行中' },
  { value: 'done', label: '已完成' },
  { value: 'idle', label: '待执行' },
  { value: 'error', label: '异常' },
  { value: 'failed', label: '结果未达成' }
]

const sessions = ref<WorkflowSessionView[]>([])
const logs = ref<WorkflowLogEntry[]>(getWorkflowLogCache())
const historyLoading = ref<Record<string, boolean>>({})
const historyErrors = ref<Record<string, string>>({})
const historyLoaded = new Set<string>()
const historyInFlight = new Map<string, Promise<void>>()
const agentInfo = ref<Record<string, WorkflowAgentInfo>>({})
const acpAgentLabels = ref<Record<string, string>>({})
const acpHarnessModels = ref<Record<string, { provider?: string; model?: string }>>({})
const stateFilter = ref<Array<'active' | 'done' | 'idle' | 'error' | 'failed'>>(
  FILTER_OPTIONS.map((option) => option.value)
)
const selectedKey = ref('')
const logScope = ref<'all' | 'session'>('all')
const hoveredKey = ref('')
const focusedKey = ref('')
const hoverCardStyle = ref<Record<string, string>>({})
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null
const error = ref('')
const connection = ref<'connecting' | 'online' | 'offline'>('connecting')
const snapshotHasMore = ref(false)
const snapshotTotal = ref(0)
const snapshotLimit = ref<number | null>(null)
const routeStatus = ref<WorkflowRouteStatusView | null>(null)
const expanded = ref(false)
const logsCollapsed = ref(false)
const logListRef = ref<HTMLOListElement | null>(null)
let workflowCleanup: (() => void) | null = null
let focusedElement: HTMLElement | null = null
let previousBodyOverflow = ''
let previousContentOverflow = ''
let scrollLockElement: HTMLElement | null = null

const ownerFilter = ref('')
const taskFilter = ref('recent')
const tasks = ref<WorkflowTaskView[]>([])
const derivedSessions = ref<WorkflowSessionView[]>([])
const sessionChannels = ref<WorkflowSessionChannelView[]>([])

const allGraphSessions = computed<WorkflowSessionView[]>(() => {
  const byKey = new Map<string, WorkflowSessionView>()
  for (const session of derivedSessions.value) byKey.set(session.key, session)
  for (const session of sessions.value) byKey.set(session.key, session)
  return [...byKey.values()]
})

const taskChildByKey = computed(() => {
  const map = new Map<string, { task: WorkflowTaskView; child: WorkflowTaskChildView }>()
  for (const task of tasks.value) {
    for (const child of task.children) {
      if (!map.has(child.key)) map.set(child.key, { task, child })
    }
  }
  return map
})

const handoffList = computed<WorkflowTaskHandoffView[]>(() =>
  tasks.value.flatMap((task) => task.handoffs ?? [])
)

const sessionDisplayChannels = computed(() => {
  const bySession = new Map<string, { inbound: DisplayChannel[]; outbound: DisplayChannel[] }>()
  for (const item of sessionChannels.value) {
    addDisplayChannel(bySession, item.sessionKey, item.direction, item)
  }
  return bySession
})

const activeTask = computed<WorkflowTaskView | null>(() => {
  if (taskFilter.value === 'all' || taskFilter.value === 'all-tasks') return null
  if (taskFilter.value === 'recent') return tasks.value[0] ?? null
  return tasks.value.find((task) => task.id === taskFilter.value) ?? tasks.value[0] ?? null
})

const taskViewTasks = computed<WorkflowTaskView[]>(() => {
  if (taskFilter.value === 'all') return []
  if (taskFilter.value === 'all-tasks') return tasks.value
  return activeTask.value ? [activeTask.value] : []
})

const latestTaskBySession = computed(() => {
  const map = new Map<string, WorkflowTaskView>()
  for (const task of tasks.value) {
    const current = map.get(task.sessionKey)
    if (!current || (task.startedAt ?? 0) > (current.startedAt ?? 0)) {
      map.set(task.sessionKey, task)
    }
  }
  return map
})

// 全部会话下父会话是真实节点（没有合成任务节点）；汇总盒仍按该会话全部任务的完整
// children 统计，避免状态筛选把未返回子任务从分母里隐藏。
const taskChildStatsBySession = computed(() => {
  const map = new Map<string, { returned: number; total: number }>()
  for (const task of tasks.value) {
    if (!task.children.length) continue
    const stats = map.get(task.sessionKey) ?? { returned: 0, total: 0 }
    stats.total += task.children.length
    stats.returned += task.children.filter((child) => child.returned).length
    map.set(task.sessionKey, stats)
  }
  return map
})

// 任务视图的标题/状态取任务本身和子会话，不再拿会话级最新消息/来源冒充。
// 状态是当前数据可推导的最佳值：子会话 active > 最新任务所属会话 active > 子会话全返回完成。
const taskNodeMetaByKey = computed(() => {
  const map = new Map<string, TaskNodeMeta>()
  const sessionsByKey = new Map(allGraphSessions.value.map((session) => [session.key, session]))
  for (const task of tasks.value) {
    const parent = sessionsByKey.get(task.sessionKey)
    const directChildren = task.children
      .map((child) => sessionsByKey.get(child.key))
      .filter((session): session is WorkflowSessionView => session !== undefined)
    const childError = directChildren.some((session) => isErrorStatus(session.status))
    const childActive = directChildren.some((session) => isActive(session))
    const allReturned = task.children.length > 0 && task.children.every((child) => child.returned)
    const isLatest = latestTaskBySession.value.get(task.sessionKey)?.id === task.id
    const parentActive = parent ? isActive(parent) : false
    let status = 'done'
    if (parent && isLatest && isErrorStatus(parent.status)) status = parent.status ?? 'error'
    else if (childError) status = 'error'
    else if (childActive) status = 'active'
    else if (parentActive && isLatest) status = 'active'
    else if (allReturned) status = 'done'
    else if (task.children.length > 0) status = 'idle'
    const outcome = 'unknown'
    map.set(taskNodeKey(task.id), { task, status, outcome })
  }
  return map
})

const taskViewSessions = computed<WorkflowSessionView[]>(() => {
  if (!taskViewTasks.value.length) return []
  const byKey = new Map(allGraphSessions.value.map((session) => [session.key, session]))
  const childrenByParent = new Map<string, string[]>()
  for (const session of allGraphSessions.value) {
    const parent = session.parentSessionKey || session.spawnedBy
    if (!parent || parent === session.key) continue
    const list = childrenByParent.get(parent)
    if (list) list.push(session.key)
    else childrenByParent.set(parent, [session.key])
  }
  const used = new Set<string>()
  const result: WorkflowSessionView[] = []
  for (const task of taskViewTasks.value) {
    const key = taskNodeKey(task.id)
    const parent = byKey.get(task.sessionKey)
    const meta = taskNodeMetaByKey.value.get(key)
    result.push({
      key,
      agentId: task.agentId || parent?.agentId || 'unknown',
      label: task.text || '未命名任务',
      status: meta?.status ?? 'done',
      ...(task.startedAt !== undefined ? { updatedAt: task.startedAt } : {}),
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(parent?.ownerId ? { ownerId: parent.ownerId } : {}),
      ...(parent?.ownerLabel ? { ownerLabel: parent.ownerLabel } : {}),
      ...(parent?.ownerType ? { ownerType: parent.ownerType } : {})
    })
    for (const child of task.children) {
      if (used.has(child.key)) continue
      const session = byKey.get(child.key)
      if (!session) continue
      used.add(child.key)
      result.push({ ...session, parentSessionKey: key, spawnedBy: key })
      const queue = [child.key]
      while (queue.length) {
        const parentKey = queue.shift() as string
        for (const childKey of childrenByParent.get(parentKey) ?? []) {
          if (used.has(childKey)) continue
          const descendant = byKey.get(childKey)
          if (!descendant) continue
          used.add(childKey)
          result.push(descendant)
          queue.push(childKey)
        }
      }
    }
  }
  return result
})

const taskGraphActive = computed(() => taskViewTasks.value.length > 0)

const displayChannelsBySession = computed(() => {
  if (!taskGraphActive.value) return sessionDisplayChannels.value
  const bySession = new Map<string, { inbound: DisplayChannel[]; outbound: DisplayChannel[] }>()
  for (const task of taskViewTasks.value) {
    const channels = taskDisplayChannels(task)
    if (channels.inbound.length || channels.outbound.length) {
      bySession.set(taskNodeKey(task.id), channels)
    }
  }
  return bySession
})

const taskScopedSessions = computed<WorkflowSessionView[]>(() =>
  taskGraphActive.value ? taskViewSessions.value : allGraphSessions.value
)

const taskScopedLiveSessions = computed(() =>
  taskScopedSessions.value.filter((session) => session.derived !== true)
)
const filteredSessions = computed(() =>
  taskScopedLiveSessions.value.filter(
    (session) =>
      stateFilter.value.includes(nodeState(session)) &&
      (!ownerFilter.value || (session.agentId || session.ownerId || 'unknown') === ownerFilter.value)
  )
)
const filteredDerivedSessions = computed(() =>
  taskScopedSessions.value.filter(
    (session) =>
      session.derived === true &&
      stateFilter.value.includes(nodeState(session)) &&
      (!ownerFilter.value || (session.agentId || session.ownerId || 'unknown') === ownerFilter.value)
  )
)
const visibleSessions = computed(() => [
  ...filteredSessions.value,
  ...filteredDerivedSessions.value
])
// 任务节点是任务视图的合成根节点；顶部统计按真实实时会话去重，派生历史不重复计入。
const statsSessions = computed(() => {
  if (!taskGraphActive.value) return filteredSessions.value
  const keys = new Set<string>()
  for (const session of taskViewSessions.value) {
    if (isTaskNodeKey(session.key) || session.derived === true) continue
    keys.add(session.key)
  }
  for (const task of taskViewTasks.value) keys.add(task.sessionKey)
  return allGraphSessions.value.filter(
    (session) =>
      keys.has(session.key) &&
      stateFilter.value.includes(nodeState(session)) &&
      (!ownerFilter.value || (session.agentId || session.ownerId || 'unknown') === ownerFilter.value)
  )
})
const derivedVisibleCount = computed(
  () => visibleSessions.value.filter((session) => session.derived === true).length
)
/** Owner 分组概览（按当前状态筛选后的会话）；点击分组可按归属 Agent 过滤 */
const ownerGroups = computed<WorkflowOwnerGroup<WorkflowSessionView>[]>(() =>
  groupSessionsByOwner(filteredSessions.value)
)
const ownerOptions = computed(() =>
  groupSessionsByOwner(taskScopedLiveSessions.value).map((group) => ({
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
  const included = new Map(visibleSessions.value.map((session) => [session.key, session]))
  const byKey = new Map(taskScopedSessions.value.map((session) => [session.key, session]))
  for (const session of visibleSessions.value) {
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
  return taskScopedSessions.value.filter((session) => included.has(session.key))
})
const forest = computed(() => buildWorkflowForest(contextSessions.value))
const stats = computed(() => summarizeWorkflow(statsSessions.value))

function taskChildOf(key: string): WorkflowTaskChildView | null {
  return taskChildByKey.value.get(key)?.child ?? null
}
function nodeStep(session: WorkflowSessionView): number {
  const child = taskChildOf(session.key)
  if (!child) return 0
  return child.logicalStep ?? child.step ?? 0
}
function nodeAttempt(session: WorkflowSessionView): number {
  return taskChildOf(session.key)?.attempt ?? 1
}
function nodeAttemptCount(session: WorkflowSessionView): number {
  return taskChildOf(session.key)?.attemptCount ?? 1
}
function nodeOutcome(session: WorkflowSessionView): string {
  const taskMeta = taskNodeMetaByKey.value.get(session.key)
  if (taskMeta) return taskMeta.outcome
  return taskChildOf(session.key)?.outcome ?? ''
}
function nodeStepLabel(session: WorkflowSessionView): string {
  const step = nodeStep(session)
  if (!step) return ''
  const attempt = nodeAttempt(session)
  const count = nodeAttemptCount(session)
  return count > 1 ? `步骤 ${step} · 尝试 ${attempt}/${count}` : `步骤 ${step}`
}
function outcomeLabel(session: WorkflowSessionView): string {
  const outcome = nodeOutcome(session)
  if (outcome === 'failed') return '未达成'
  if (outcome === 'succeeded') return '已达成'
  if (outcome === 'unknown') return '未知'
  return '—'
}
function workflowFileLabel(artifact?: string): string {
  const name = (artifact || '').split(/[\\/]/).pop() || ''
  return clipWorkflowLogText(name, 16)
}
function handoffSummary(session: WorkflowSessionView): string {
  const parts: string[] = []
  const sessionName = (key: string): string => {
    const target = allGraphSessions.value.find((item) => item.key === key)
    return target ? agentDisplayName(target) : key
  }
  for (const handoff of handoffList.value) {
    if (handoff.fromKey === session.key) {
      const file = handoff.artifact ? `（${workflowFileLabel(handoff.artifact)}）` : ''
      parts.push(`→ ${sessionName(handoff.toKey)}${file}`)
    } else if (handoff.toKey === session.key) {
      const file = handoff.artifact ? `（${workflowFileLabel(handoff.artifact)}）` : ''
      parts.push(`← ${sessionName(handoff.fromKey)}${file}`)
    }
  }
  return parts.join('；')
}
function compareTaskChildren(leftKey: string, rightKey: string): number {
  const left = taskChildByKey.value.get(leftKey)
  const right = taskChildByKey.value.get(rightKey)
  const leftStarted = left?.task.startedAt ?? 0
  const rightStarted = right?.task.startedAt ?? 0
  return (
    leftStarted - rightStarted ||
    (left?.child.logicalStep ?? left?.child.step ?? 0) -
      (right?.child.logicalStep ?? right?.child.step ?? 0) ||
    (left?.child.attempt ?? 1) - (right?.child.attempt ?? 1) ||
    (left?.child.step ?? 0) - (right?.child.step ?? 0)
  )
}
function taskBannerSummary(task: WorkflowTaskView): string {
  if (!task.children.length) return '未派发子会话'
  const returned = task.children.filter((child) => child.returned).length
  return `派发 ${task.children.length} 个子会话 · 已返回 ${returned} 个结果`
}
function terminalTitle(terminal: PositionedTerminal): string {
  return `${agentDisplayName(terminal.session)} 的子任务结果汇总：已返回 ${terminal.returned}/${terminal.total}`
}
function channelNodeTitle(channel: PositionedChannel): string {
  const direction = channel.direction === 'in' ? '消息来自' : '推送至'
  const scope = channel.scope === 'session' ? '会话内' : '任务'
  const account = channel.accountId ? ` · 账号 ${channel.accountId}` : ''
  const suffix = channel.scope === 'session' ? '（会话汇总）' : ''
  return `${scope}${direction} ${channel.label}（${channel.channel}${account}）${suffix}`
}
function taskOptionLabel(task: WorkflowTaskView): string {
  const text = clipWorkflowLogText((task.text || '未命名任务').replace(/\s+/g, ' '), 48)
  if (task.startedAt === undefined) return text
  return `${formatTime(task.startedAt)} ${text}`
}
const selected = computed(
  () => contextSessions.value.find((session) => session.key === selectedKey.value) ?? null
)
const visibleLogs = computed(() =>
  logScope.value === 'session' && selected.value
    ? filterWorkflowLogsBySession(logs.value, selected.value.key)
    : logs.value
)
const latestActivityBySession = computed(() => {
  const bySession = new Map<string, WorkflowLogEntry>()
  const keys = new Set(logs.value.map((entry) => entry.sessionKey))
  for (const key of keys) {
    const latest = latestWorkflowActivity(logs.value, key)
    if (latest) bySession.set(key, latest)
  }
  return bySession
})
const logEmptyText = computed(() =>
  logScope.value === 'session' && selected.value
    ? '当前会话还没有收到消息事件；该节点产生新消息时会实时出现在这里。'
    : '暂无消息事件；会话产生新消息时会实时出现在这里。'
)
const historyLoadingSelected = computed(() =>
  selectedKey.value ? Boolean(historyLoading.value[selectedKey.value]) : false
)
const historyErrorSelected = computed(() =>
  selectedKey.value ? historyErrors.value[selectedKey.value] ?? '' : ''
)
// hover 优先于 focus：点击节点会原生 focus，之后 hover 其它节点仍应显示被 hover 的内容
const activeHoverKey = computed(() => hoveredKey.value || focusedKey.value)
const hoveredSession = computed(
  () => contextSessions.value.find((session) => session.key === activeHoverKey.value) ?? null
)
const currentSession = computed(() => {
  if (selected.value) return selected.value
  const activeSession = visibleSessions.value.find(
    (session) => !isTaskNodeKey(session.key) && isActive(session)
  )
  if (activeSession) return activeSession
  const realSession = visibleSessions.value.find((session) => !isTaskNodeKey(session.key))
  if (realSession) return realSession
  const task = activeTask.value ?? (taskGraphActive.value ? taskViewTasks.value[0] : null)
  if (task) {
    const parent = allGraphSessions.value.find((session) => session.key === task.sessionKey)
    if (parent) return parent
  }
  return visibleSessions.value[0] ?? null
})
const currentAgentLabel = computed(() =>
  currentSession.value ? agentDisplayName(currentSession.value) : '—'
)
const currentSessionLabel = computed(() => {
  const session = currentSession.value
  if (!session) return '暂无会话'
  return sessionTaskLabel(session)
})

const connectionText = computed(() => {
  if (connection.value === 'online') return '已连接'
  if (connection.value === 'offline') return '已断开'
  return '连接中'
})

const layout = computed(() => {
  const byKey = new Map(forest.value.nodes.map((node) => [node.session.key, node]))
  const rootChannelEntries = forest.value.roots.flatMap((key) => {
    const channels = displayChannelsBySession.value.get(key)
    return channels ? [{ key, channels }] : []
  })
  const hasSourceChannels = rootChannelEntries.some(
    (entry) => entry.channels.inbound.length > 0
  )
  const hasPushChannels = rootChannelEntries.some(
    (entry) => entry.channels.outbound.length > 0
  )
  const sourceOffset = hasSourceChannels ? CHANNEL_WIDTH + COLUMN_GAP : 0
  const ordered: Array<{ node: WorkflowGraphNode<WorkflowSessionView>; rootKey: string }> = []
  const rows = new Map<string, number>()
  const visited = new Set<string>()
  // y 以「行」为单位递归摆放：只有一个子节点时父子同行（直接占一排）；
  // 多个子节点时各自子树依次向下排，父节点取首尾子节点的中间行。
  const visit = (
    key: string,
    rootKey: string,
    startRow: number
  ): { row: number; height: number } | null => {
    const node = byKey.get(key)
    if (!node || visited.has(key)) return null
    visited.add(key)
    ordered.push({ node, rootKey })
    const childResults: Array<{ row: number; height: number }> = []
    let cursor = startRow
    for (const childKey of [...node.childKeys].sort(compareTaskChildren)) {
      const childResult = visit(childKey, rootKey, cursor)
      if (!childResult) continue
      childResults.push(childResult)
      cursor += childResult.height
    }
    let result: { row: number; height: number }
    if (!childResults.length) {
      result = { row: startRow, height: 1 }
    } else if (childResults.length === 1) {
      result = { row: childResults[0].row, height: childResults[0].height }
    } else {
      const first = childResults[0]
      const last = childResults[childResults.length - 1]
      result = { row: (first.row + last.row) / 2, height: cursor - startRow }
    }
    rows.set(node.session.key, result.row)
    return result
  }
  let cursorRow = 0
  for (const rootKey of forest.value.roots) {
    const result = visit(rootKey, rootKey, cursorRow)
    if (result) cursorRow += result.height
  }
  for (const node of forest.value.nodes) {
    if (visited.has(node.session.key)) continue
    const result = visit(node.session.key, node.session.key, cursorRow)
    if (result) cursorRow += result.height
  }
  const nodes: PositionedNode[] = ordered.map((item) => ({
    node: item.node,
    rootKey: item.rootKey,
    x: PADDING + sourceOffset + item.node.depth * (NODE_WIDTH + COLUMN_GAP),
    y: PADDING + (rows.get(item.node.session.key) ?? 0) * (NODE_HEIGHT + ROW_GAP)
  }))
  const positionedByKey = new Map(nodes.map((item) => [item.node.session.key, item]))
  const minY = nodes.length ? Math.min(...nodes.map((item) => item.y)) : PADDING
  for (const item of nodes) item.y += PADDING - minY
  const maxDepth = nodes.reduce((max, item) => Math.max(max, item.node.depth), 0)
  const handoffMargin = handoffList.value.length > 0 ? HANDOFF_LANE_WIDTH : 0
  const terminalX =
    PADDING + sourceOffset + (maxDepth + 1) * (NODE_WIDTH + COLUMN_GAP) + handoffMargin
  // 结果汇总终点：每个派发过子任务的会话一个，固定放在最右侧新列，默认与父节点同高；
  // 多个终点撞到同一高度时依次下移，避免互相遮挡。
  const childStats = new Map<string, { returned: number; total: number }>()
  for (const item of nodes) {
    const taskChild = taskChildOf(item.node.session.key)
    const parentKey = item.node.parentKey
    if (!taskChild || !parentKey || !positionedByKey.has(parentKey)) continue
    const stats = childStats.get(parentKey) ?? { returned: 0, total: 0 }
    stats.total += 1
    if (taskChild.returned) stats.returned += 1
    childStats.set(parentKey, stats)
  }
  const terminals: PositionedTerminal[] = []
  let nextTerminalY = Number.NEGATIVE_INFINITY
  const terminalParents = nodes
    .filter((item) => {
      const taskMeta = taskNodeMetaByKey.value.get(item.node.session.key)
      return taskMeta ? taskMeta.task.children.length > 0 : childStats.has(item.node.session.key)
    })
    .sort((left, right) => left.y - right.y)
  for (const item of terminalParents) {
    const taskMeta = taskNodeMetaByKey.value.get(item.node.session.key)
    // 任务节点的进度/返回数由完整 task.children 决定，筛选只影响节点是否可见，
    // 不能把“筛掉的未返回子会话”从分母里删掉，否则横幅与汇总盒会给出矛盾结论。
    const stats = taskMeta
      ? {
          returned: taskMeta.task.children.filter((child) => child.returned).length,
          total: taskMeta.task.children.length
        }
      : taskChildStatsBySession.value.get(item.node.session.key) ??
        childStats.get(item.node.session.key)
    if (!stats) continue
    const y = Math.max(item.y, nextTerminalY)
    nextTerminalY = y + NODE_HEIGHT + ROW_GAP
    terminals.push({
      parentKey: item.node.session.key,
      session: item.node.session,
      x: terminalX,
      y,
      returned: stats.returned,
      total: stats.total,
      allReturned: stats.returned >= stats.total
    })
  }
  const terminalsByParent = new Map(
    terminals.map((terminal) => [terminal.parentKey, terminal])
  )
  const treeRightEdge =
    PADDING + sourceOffset + maxDepth * (NODE_WIDTH + COLUMN_GAP) + NODE_WIDTH
  const contentRight = terminals.length ? terminalX + NODE_WIDTH : treeRightEdge + handoffMargin
  const pushX = contentRight + COLUMN_GAP
  const channels: PositionedChannel[] = []
  for (const entry of rootChannelEntries) {
    const rootNode = positionedByKey.get(entry.key)
    if (!rootNode) continue
    const placeStack = (refs: DisplayChannel[], direction: 'in' | 'out', x: number): void => {
      if (!refs.length) return
      const totalHeight = refs.length * CHANNEL_HEIGHT + (refs.length - 1) * CHANNEL_GAP
      const startY = rootNode.y + NODE_HEIGHT / 2 - totalHeight / 2
      refs.forEach((ref, index) => {
        channels.push({
          key: `${entry.key}|${direction}|${ref.channel}|${ref.accountId ?? ''}`,
          rootKey: entry.key,
          direction,
          scope: taskGraphActive.value ? 'task' : 'session',
          channel: ref.channel,
          ...(ref.accountId ? { accountId: ref.accountId } : {}),
          label: ref.label,
          x,
          y: startY + index * (CHANNEL_HEIGHT + CHANNEL_GAP)
        })
      })
    }
    placeStack(entry.channels.inbound, 'in', PADDING)
    placeStack(entry.channels.outbound, 'out', pushX)
  }
  // 多条同方向渠道会把渠道盒堆到根节点上方；顶部边界要同时容纳渠道盒，
  // 否则第一个根节点（y=PADDING）的多渠道会在滚动容器顶部被裁掉。
  const minTop = Math.min(
    PADDING,
    ...nodes.map((item) => item.y),
    ...terminals.map((item) => item.y),
    ...channels.map((item) => item.y)
  )
  if (minTop < PADDING) {
    const offset = PADDING - minTop
    for (const item of nodes) item.y += offset
    for (const terminal of terminals) terminal.y += offset
    for (const channel of channels) channel.y += offset
  }
  const channelEdgePaths: string[] = []
  for (const channel of channels) {
    const rootNode = positionedByKey.get(channel.rootKey)
    if (!rootNode) continue
    if (channel.direction === 'in') {
      channelEdgePaths.push(
        routedEdgePath(
          channel.x + CHANNEL_WIDTH,
          channel.y + CHANNEL_HEIGHT / 2,
          rootNode.x,
          rootNode.y + NODE_HEIGHT / 2,
          1,
          1
        )
      )
    } else {
      const rootTerminal = terminalsByParent.get(channel.rootKey)
      const startX = rootTerminal ? rootTerminal.x + NODE_WIDTH : rootNode.x + NODE_WIDTH
      const startY = (rootTerminal ? rootTerminal.y : rootNode.y) + NODE_HEIGHT / 2
      channelEdgePaths.push(
        routedEdgePath(
          startX,
          startY,
          channel.x,
          channel.y + CHANNEL_HEIGHT / 2,
          1,
          1
        )
      )
    }
  }
  const bottom = Math.max(
    PADDING,
    ...nodes.map((item) => item.y + NODE_HEIGHT),
    ...terminals.map((item) => item.y + NODE_HEIGHT),
    ...channels.map((item) => item.y + CHANNEL_HEIGHT)
  )
  const baseWidth = terminals.length
    ? terminalX + NODE_WIDTH + PADDING
    : treeRightEdge + handoffMargin + PADDING
  const width = hasPushChannels ? pushX + CHANNEL_WIDTH + PADDING : baseWidth
  // 全部任务视图会同时出现多个根会话；在每个根会话（含其子节点与汇总盒）之间
  // 画一条虚线，避免不同对话的节点在垂直方向连成一片、看不出归属。
  const groupBounds = new Map<string, { minY: number; maxY: number }>()
  const includeY = (rootKey: string, y: number, height = NODE_HEIGHT): void => {
    const bounds = groupBounds.get(rootKey)
    if (bounds) {
      bounds.minY = Math.min(bounds.minY, y)
      bounds.maxY = Math.max(bounds.maxY, y + height)
    } else {
      groupBounds.set(rootKey, { minY: y, maxY: y + height })
    }
  }
  for (const item of nodes) includeY(item.rootKey, item.y)
  for (const terminal of terminals) {
    const parent = positionedByKey.get(terminal.parentKey)
    includeY(parent?.rootKey ?? terminal.parentKey, terminal.y)
  }
  for (const channel of channels) {
    includeY(channel.rootKey, channel.y, CHANNEL_HEIGHT)
  }
  const rootBounds = [...groupBounds.entries()].sort(
    (left, right) => left[1].minY - right[1].minY
  )
  const separators: Array<{ key: string; y: number }> = []
  for (let index = 1; index < rootBounds.length; index += 1) {
    const previous = rootBounds[index - 1]
    const next = rootBounds[index]
    const gap = next[1].minY - previous[1].maxY
    if (gap < 6) continue
    separators.push({
      key: `${previous[0]}->${next[0]}`,
      y: previous[1].maxY + gap / 2
    })
  }
  return {
    nodes,
    terminals,
    channels,
    channelEdgePaths,
    separators,
    width,
    height: bottom + PADDING
  }
})

/** 水平进出节点的正交感曲线：两端各留一段水平直线，保证箭头与线同一方向 */
function routedEdgePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  startDir: 1 | -1,
  endDir: 1 | -1,
  bend?: number
): string {
  const stub = Math.min(EDGE_STUB, Math.abs(x2 - x1))
  const startX = x1 + startDir * stub
  const endX = x2 - endDir * stub
  const curve = bend ?? Math.max(EDGE_BEND, Math.abs(endX - startX) / 2)
  return `M ${x1} ${y1} H ${startX} C ${startX + startDir * curve} ${y1}, ${
    endX - endDir * curve
  } ${y2}, ${endX} ${y2} H ${x2}`
}

const edgePaths = computed(() => {
  const paths: Array<{ key: string; path: string; active: boolean }> = []
  for (const item of layout.value.nodes) {
    const parentKey = item.node.parentKey
    if (!parentKey) continue
    const parent = layout.value.nodes.find((candidate) => candidate.node.session.key === parentKey)
    if (!parent) continue
    const x1 = parent.x + NODE_WIDTH
    const y1 = parent.y + NODE_HEIGHT / 2
    const x2 = item.x
    const y2 = item.y + NODE_HEIGHT / 2
    paths.push({
      key: `${parentKey}->${item.node.session.key}`,
      path: routedEdgePath(x1, y1, x2, y2, 1, 1),
      active: nodeState(item.node.session) === 'active'
    })
  }
  return paths
})

const returnEdgePaths = computed(() => {
  const paths: Array<{ key: string; path: string; active: boolean }> = []
  const terminalsByParent = new Map(
    layout.value.terminals.map((terminal) => [terminal.parentKey, terminal])
  )
  for (const item of layout.value.nodes) {
    const parentKey = item.node.parentKey
    if (!parentKey) continue
    const child = taskChildOf(item.node.session.key)
    if (!child?.returned) continue
    const terminal = terminalsByParent.get(parentKey)
    if (!terminal) continue
    const x1 = item.x + NODE_WIDTH
    const y1 = item.y + NODE_HEIGHT * 0.68
    const x2 = terminal.x
    const y2 = terminal.y + NODE_HEIGHT / 2
    paths.push({
      key: `${item.node.session.key}->${parentKey}`,
      path: routedEdgePath(x1, y1, x2, y2, 1, 1),
      active: !terminal.allReturned || nodeState(terminal.session) === 'active'
    })
  }
  return paths
})

const handoffEdges = computed(() => {
  const edges: Array<{
    key: string
    path: string
    label: string
    title: string
    x: number
    y: number
    active: boolean
  }> = []
  const nodeByKey = new Map(
    layout.value.nodes.map((item) => [item.node.session.key, item])
  )
  for (const handoff of handoffList.value) {
    const from = nodeByKey.get(handoff.fromKey)
    const to = nodeByKey.get(handoff.toKey)
    if (!from || !to || from === to) continue
    const x1 = from.x + NODE_WIDTH
    const y1 = from.y + NODE_HEIGHT / 2
    const x2 = to.x + NODE_WIDTH
    const y2 = to.y + NODE_HEIGHT / 2
    const artifact = handoff.artifact || ''
    const fileName = workflowFileLabel(artifact)
    edges.push({
      key: `${handoff.fromKey}->${handoff.toKey}`,
      path: routedEdgePath(x1, y1, x2, y2, 1, -1, HANDOFF_BEND),
      label: fileName ? `交付物：${fileName}` : '交付物',
      title: artifact || '任务接力（交付物）',
      x: Math.max(x1, x2) + HANDOFF_BEND * 0.75,
      y: (y1 + y2) / 2,
      active: nodeState(to.node.session) === 'active'
    })
  }
  return edges
})

const activeFlowEdges = computed(() =>
  [
    ...edgePaths.value.filter((edge) => edge.active).map((edge) => ({
      key: `spawn:${edge.key}`,
      kind: 'spawn',
      path: edge.path
    })),
    ...returnEdgePaths.value.filter((edge) => edge.active).map((edge) => ({
      key: `return:${edge.key}`,
      kind: 'return',
      path: edge.path
    })),
    ...handoffEdges.value.filter((edge) => edge.active).map((edge) => ({
      key: `handoff:${edge.key}`,
      kind: 'handoff',
      path: edge.path
    }))
  ].slice(0, MAX_ACTIVE_FLOW_EDGES)
)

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
  historical: '历史',
  unknown: '状态未知'
}

const roleLabelMap: Record<string, string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
  tool: '工具',
  toolResult: '工具结果',
  developer: '开发者',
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

function nodeState(session: WorkflowSessionView): 'active' | 'done' | 'error' | 'idle' | 'failed' {
  if (isErrorStatus(session.status)) return 'error'
  if (session.subagentRunState === 'interrupted' || session.subagentRunState === 'paused') {
    return 'idle'
  }
  if (isActive(session)) return 'active'
  if (nodeOutcome(session) === 'failed') return 'failed'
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

function sessionTaskLabel(session: WorkflowSessionView): string {
  return session.label || session.displayName || session.derivedTitle || '未命名会话'
}

function nodeHeading(session: WorkflowSessionView): string {
  if (isTaskNodeKey(session.key)) return `任务：${sessionTaskLabel(session)}`
  const child = taskChildOf(session.key)
  if (taskGraphActive.value) {
    if (child) return `子任务：${child.taskText || sessionTaskLabel(session)}`
    return `会话：${sessionTaskLabel(session)}`
  }
  const label =
    session.label || session.displayName || child?.taskText || session.derivedTitle || '未命名会话'
  return `会话：${label}`
}

function taskNodeProgressLabel(session: WorkflowSessionView): string {
  const task = taskNodeMetaByKey.value.get(session.key)?.task
  if (!task) return ''
  if (!task.children.length) return '未派发'
  const returned = task.children.filter((child) => child.returned).length
  return `已返回 ${returned}/${task.children.length}`
}

function agentDisplayName(session: WorkflowSessionView | null): string {
  if (!session) return '未知 Agent'
  const harness = session.acp?.agent
  if (harness) return acpAgentLabels.value[harness] || harness
  if (!session.agentId) return '未知 Agent'
  return agentInfo.value[session.agentId]?.name || session.agentId
}

function agentDisplayMeta(session: WorkflowSessionView): string {
  const info = agentInfo.value[session.agentId]
  const parts: string[] = []
  if (session.acp?.agent) {
    const harness = session.acp.agent
    const label = acpAgentLabels.value[harness]
    if (label && label !== harness) parts.push(harness)
    parts.push('ACP')
    if (session.acp.backend) parts.push(session.acp.backend)
    return parts.join(' · ')
  }
  if (info?.name && info.name !== session.agentId) parts.push(session.agentId)
  if (info?.acpAgent) {
    parts.push(info.acpAgent === session.agentId ? 'ACP' : `ACP · ${info.acpAgent}`)
  }
  if (info?.isSystemAgent) parts.push('协调者')
  return parts.join(' · ')
}

interface LatestActivityView {
  text: string
  full: string
}

function logActivityView(entry: WorkflowLogEntry): LatestActivityView {
  const preview = workflowLogPreview(entry, 60)
  return {
    text: preview ? `${roleLabel(entry.role)}：${preview}` : `（${roleLabel(entry.role)}）`,
    full: `${roleLabel(entry.role)}：${workflowLogPreview(entry, 200)}`
  }
}

function assistantActivityView(text: string): LatestActivityView {
  return {
    text: `助手：${clipWorkflowLogText(text, 60)}`,
    full: `最近助手消息：${clipWorkflowLogText(text, 200)}`
  }
}

function previewActivityView(text: string): LatestActivityView {
  return {
    text: `消息：${clipWorkflowLogText(text, 60)}`,
    full: `最近消息：${clipWorkflowLogText(text, 200)}`
  }
}

function latestActivityView(session: WorkflowSessionView): LatestActivityView | null {
  const entry = latestActivityBySession.value.get(session.key)
  const assistant = session.lastAssistantMessage
  const assistantText = assistant?.text
  const preview = session.lastMessagePreview
  type Candidate = { kind: 'entry' | 'assistant' | 'preview'; at?: number }
  const candidates: Candidate[] = []
  if (entry) candidates.push({ kind: 'entry', at: entry.at })
  if (assistantText) candidates.push({ kind: 'assistant', at: assistant?.timestamp })
  if (preview) candidates.push({ kind: 'preview', at: session.updatedAt })
  const timed = candidates.filter(
    (candidate): candidate is Candidate & { at: number } =>
      typeof candidate.at === 'number' && Number.isFinite(candidate.at)
  )
  if (timed.length) {
    const priority: Record<Candidate['kind'], number> = { entry: 2, assistant: 1, preview: 0 }
    const chosen = [...timed].sort(
      (left, right) => right.at - left.at || priority[right.kind] - priority[left.kind]
    )[0]
    if (chosen.kind === 'preview' && preview) return previewActivityView(preview)
    if (chosen.kind === 'assistant' && assistantText) return assistantActivityView(assistantText)
    if (chosen.kind === 'entry' && entry) return logActivityView(entry)
  }
  if (entry) return logActivityView(entry)
  if (assistantText) return assistantActivityView(assistantText)
  if (preview) return previewActivityView(preview)
  return null
}

function latestActivityText(session: WorkflowSessionView): string {
  return latestActivityView(session)?.text ?? '暂无活动'
}

function latestActivityTitle(session: WorkflowSessionView): string {
  return latestActivityView(session)?.full ?? '暂无活动（等待该会话产生消息）'
}

function nodeTooltip(session: WorkflowSessionView): string {
  const taskMeta = taskNodeMetaByKey.value.get(session.key)
  if (taskMeta) {
    const task = taskMeta.task
    const returned = task.children.filter((child) => child.returned).length
    const source = task.sourceChannel
      ? `${CHANNEL_LABELS[task.sourceChannel.channel] ?? task.sourceChannel.channel}${
          task.sourceChannel.accountId ? `（${task.sourceChannel.accountId}）` : ''
        }`
      : '—'
    const outbound = (task.outboundChannels ?? [])
      .map(
        (channel) =>
          `${CHANNEL_LABELS[channel.channel] ?? channel.channel}${
            channel.accountId ? `（${channel.accountId}）` : ''
          }`
      )
      .join('、')
    return [
      `Agent：${agentDisplayName(session)}`,
      `任务：${task.text || '未命名任务'}`,
      `任务状态：${statusLabel(session)}`,
      `子会话：${task.children.length}，已返回 ${returned}`,
      `任务来源：${source}`,
      `任务推送：${outbound || '—'}`,
      `任务 ID：${task.id}`,
      `所属会话：${task.sessionKey}`
    ].join('\n')
  }
  const taskChild = taskChildOf(session.key)
  const lines = [
    `Agent：${agentDisplayName(session)}${agentDisplayMeta(session) ? `（${agentDisplayMeta(session)}）` : ''}`,
    `会话 Agent ID：${session.agentId}${session.ownerLabel ? ` · Owner：${session.ownerLabel}` : ''}`,
    `ACP harness：${
      session.acp?.agent
        ? [session.acp.agent, session.acp.backend, session.acp.mode].filter(Boolean).join(' · ')
        : '—'
    }`,
    `运行状态：${statusLabel(session)}`,
    `会话：${sessionTaskLabel(session)}`
  ]
  if (taskChild) {
    lines.push(
      `任务结果：${outcomeLabel(session)}`,
      `任务步骤：${nodeStepLabel(session)}`,
      `子任务：${taskChild.taskText || '—'}`,
      `结果返回：${taskChild.returned ? '已返回' : '未返回'}`
    )
  }
  const handoff = handoffSummary(session)
  if (handoff) lines.push(`交付物接力：${handoff}`)
  lines.push(
    `最近活动：${latestActivityText(session)}`,
    `会话键：${session.key}`,
    `模型：${formatModel(session)}`,
    `Token：${formatTokens(session.totalTokens)}（上下文 ${formatTokens(session.contextTokens)}）`,
    `父会话：${session.parentSessionKey || session.spawnedBy || '—'}`,
    `派生深度：${session.spawnDepth ?? 0}`,
    `上下文：${
      visibleSessions.value.some((item) => item.key === session.key)
        ? '当前筛选'
        : '父链上下文（不在当前筛选）'
    }`
  )
  return lines.join('\n')
}

function formatModel(session: WorkflowSessionView): string {
  const harnessId = session.acp?.agent
  // ACP 会话的网关 session.model 仍是 OpenClaw 默认模型，不能代表 harness 自己用的模型。
  // 以 ACP 目录（harness.provider/model）为准；缺配置时不要回退到主 OpenClaw 模型。
  const isAcpSession =
    Boolean(harnessId) ||
    (Boolean(session.agentId) && session.key.startsWith(`agent:${session.agentId}:acp:`))
  if (isAcpSession) {
    const harness = harnessId ? acpHarnessModels.value[harnessId] : undefined
    if (harness?.model) return formatHarnessModelText(harness)
    return '由 ACP harness 自身决定（不覆盖 model）'
  }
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

async function loadAgentInfo(): Promise<void> {
  try {
    const roster = await window.api.agents.roster()
    const map: Record<string, WorkflowAgentInfo> = {}
    for (const agent of roster?.agents ?? []) {
      if (!agent?.id) continue
      map[agent.id] = {
        ...(agent.name && agent.name !== agent.id ? { name: agent.name } : {}),
        ...(agent.runtime?.kind === 'acp'
          ? { acpAgent: agent.runtime.acpAgent || agent.id }
          : {}),
        ...(agent.isSystemAgent ? { isSystemAgent: true } : {})
      }
    }
    agentInfo.value = map
  } catch {
    /* 名册不可用不影响实时流程图；节点退回显示 agentId */
  }
  try {
    const acpStatus = await window.api.agents.acp.status()
    const labels: Record<string, string> = {}
    const models: Record<string, { provider?: string; model?: string }> = {}
    for (const agent of acpStatus?.agents ?? []) {
      if (agent?.id && agent.label) labels[agent.id] = agent.label
      const harnessModel =
        typeof agent?.harness?.model === 'string' ? agent.harness.model.trim() : ''
      if (agent?.id && harnessModel) {
        const harnessProvider =
          typeof agent.harness?.provider === 'string' ? agent.harness.provider.trim() : ''
        models[agent.id] = {
          ...(harnessProvider ? { provider: harnessProvider } : {}),
          model: harnessModel
        }
      }
    }
    acpAgentLabels.value = labels
    acpHarnessModels.value = models
  } catch {
    /* ACP 目录不可用时 ACP 节点退回显示 acp.agent */
  }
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
  if (isTaskNodeKey(key)) return
  cancelHideHover()
  hoveredKey.value = key
  placeHoverCard(event.currentTarget as HTMLElement)
}

function focusNode(key: string, event: FocusEvent): void {
  if (isTaskNodeKey(key)) return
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

function selectOnlyActiveStates(): void {
  stateFilter.value = ['active']
}

function selectNode(key: string): void {
  if (isTaskNodeKey(key)) return
  selectedKey.value = key
  logScope.value = 'session'
  const session =
    contextSessions.value.find((item) => item.key === key) ??
    allGraphSessions.value.find((item) => item.key === key)
  if (session) void loadSessionHistory(session)
}

function logEntryKey(entry: WorkflowLogEntry, index: number): string {
  const identity =
    entry.messageId ?? (entry.messageSeq !== undefined ? `seq:${entry.messageSeq}` : 'local')
  return `${entry.sessionKey}|${identity}|${entry.at ?? 0}|${index}`
}

function logSessionLabel(key: string): string {
  if (!key || key === WORKFLOW_LOG_UNKNOWN_SESSION) return '未知会话'
  const session = allGraphSessions.value.find((item) => item.key === key)
  return session ? sessionTaskLabel(session) : key
}

function toggleExpanded(): void {
  expanded.value = !expanded.value
}

function toggleLogsCollapsed(): void {
  logsCollapsed.value = !logsCollapsed.value
}

function handleExpandedKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !expanded.value) return
  event.preventDefault()
  expanded.value = false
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
    visibleSessions.value.find((session) => !isTaskNodeKey(session.key) && isActive(session))?.key ??
    visibleSessions.value.find((session) => !isTaskNodeKey(session.key))?.key ??
    contextSessions.value.find((session) => !isTaskNodeKey(session.key))?.key ??
    ''
}

watch(
  [stateFilter, ownerFilter],
  () => {
    cancelHideHover()
    hoveredKey.value = ''
    focusedKey.value = ''
    focusedElement = null
    selectFirstIfNeeded()
  }
)

watch(taskFilter, () => {
  ownerFilter.value = ''
  cancelHideHover()
  hoveredKey.value = ''
  focusedKey.value = ''
  focusedElement = null
  selectFirstIfNeeded()
})

watch(
  () => activeTask.value?.id ?? '',
  (next, previous) => {
    if (!next || next === previous) return
    ownerFilter.value = ''
    cancelHideHover()
    hoveredKey.value = ''
    focusedKey.value = ''
    focusedElement = null
    selectFirstIfNeeded()
  }
)

watch(tasks, (nextTasks, previousTasks) => {
  if (
    taskFilter.value === 'recent' ||
    taskFilter.value === 'all' ||
    taskFilter.value === 'all-tasks'
  ) {
    return
  }
  if (!nextTasks.length && (previousTasks?.length ?? 0) > 0) return
  if (!nextTasks.some((task) => task.id === taskFilter.value)) {
    taskFilter.value = 'recent'
  }
})

/** 真实滚动容器是 App 的 .content（html/body/#app 本来就 overflow:hidden）；两处都锁并恢复 */
function applyBackgroundScrollLock(locked: boolean): void {
  if (typeof document === 'undefined') return
  if (locked) {
    const content = document.querySelector<HTMLElement>('.content')
    if (content) {
      scrollLockElement = content
      previousContentOverflow = content.style.overflowY
      content.style.overflowY = 'hidden'
    }
    if (document.body?.style) {
      previousBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    return
  }
  if (scrollLockElement) {
    scrollLockElement.style.overflowY = previousContentOverflow
    scrollLockElement = null
  }
  if (document.body?.style) document.body.style.overflow = previousBodyOverflow
}

watch(expanded, (value) => {
  applyBackgroundScrollLock(value)
})

watch(selectedKey, (key) => {
  if (!key) return
  const session =
    allGraphSessions.value.find((item) => item.key === key) ??
    contextSessions.value.find((item) => item.key === key)
  if (session) void loadSessionHistory(session)
})

function applySnapshot(snapshot: WorkflowSnapshotView): void {
  sessions.value = snapshot.sessions
  derivedSessions.value = []
  tasks.value = []
  sessionChannels.value = []
  snapshotHasMore.value = snapshot.hasMore
  snapshotTotal.value = snapshot.totalCount
  snapshotLimit.value = snapshot.limitApplied
  pruneHoverState()
  selectFirstIfNeeded()
}

function applyTaskGraph(graph: WorkflowTaskGraphView): void {
  tasks.value = graph.tasks
  derivedSessions.value = graph.derivedSessions
  sessionChannels.value = graph.channels ?? []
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

async function loadSessionHistory(session: WorkflowSessionView): Promise<void> {
  const key = session.key
  if (!key || historyLoaded.has(key)) return
  const existing = historyInFlight.get(key)
  if (existing) return existing
  const task = (async () => {
    historyLoading.value = { ...historyLoading.value, [key]: true }
    const nextErrors = { ...historyErrors.value }
    delete nextErrors[key]
    historyErrors.value = nextErrors
    try {
      const history = await window.api.agents.workflow.history({
        sessionKey: key,
        ...(session.agentId ? { agentId: session.agentId } : {})
      })
      const responseSessionId = history?.sessionId?.trim()
      const responseLifecycle = history?.lifecycleRevision?.trim()
      if (
        (responseSessionId &&
          session.sessionId &&
          responseSessionId !== session.sessionId) ||
        (responseLifecycle &&
          session.lifecycleRevision &&
          responseLifecycle !== session.lifecycleRevision)
      ) {
        throw new Error('会话已变化，旧历史未合并；请重新点击节点加载')
      }
      const sessionId = responseSessionId || session.sessionId
      const lifecycleRevision = responseLifecycle || session.lifecycleRevision
      historyLoaded.add(key)
      if (history && Array.isArray(history.messages) && history.messages.length) {
        const scoped = history.messages.map((message) => ({
          ...message,
          key: message.key || key,
          ...(message.agentId || session.agentId
            ? { agentId: message.agentId || session.agentId }
            : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(lifecycleRevision
            ? { lifecycleRevision }
            : {})
        }))
        logs.value = appendWorkflowLogCache(scoped, 'history')
        void nextTick(() => {
          if (logListRef.value) logListRef.value.scrollTop = logListRef.value.scrollHeight
        })
      }
    } catch (value) {
      historyErrors.value = {
        ...historyErrors.value,
        [key]: errorMessage(value, '读取历史日志失败')
      }
    } finally {
      historyLoading.value = { ...historyLoading.value, [key]: false }
      historyInFlight.delete(key)
    }
  })()
  historyInFlight.set(key, task)
  return task
}

function pushLog(message: WorkflowMessageView): void {
  const session = message.key
    ? sessions.value.find((item) => item.key === message.key)
    : undefined
  logs.value = appendWorkflowLogCache(
    [
      {
        ...message,
        text: message.text || `（${roleLabel(message.role)}）`,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
        ...(session?.lifecycleRevision
          ? { lifecycleRevision: session.lifecycleRevision }
          : {})
      }
    ],
    'live'
  )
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
    derivedSessions.value = []
    tasks.value = []
    sessionChannels.value = []
    taskFilter.value = 'recent'
    selectedKey.value = ''
    logScope.value = 'all'
    historyLoaded.clear()
    historyLoading.value = {}
    historyErrors.value = {}
    cancelHideHover()
    hoveredKey.value = ''
    focusedKey.value = ''
    focusedElement = null
    snapshotHasMore.value = false
    snapshotTotal.value = 0
    snapshotLimit.value = null
    return
  }
  if (event.type === 'snapshot') {
    connection.value = 'online'
    error.value = ''
    applySnapshot(event.snapshot)
    return
  }
  if (event.type === 'task-graph') {
    applyTaskGraph(event.graph)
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
  window.addEventListener('keydown', handleExpandedKeydown)
  window.addEventListener('scroll', handleViewportChange, true)
  window.addEventListener('resize', handleViewportChange)
  void loadAgentInfo()
  void refresh()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleExpandedKeydown)
  window.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
  cancelHideHover()
  if (expanded.value) applyBackgroundScrollLock(false)
  workflowCleanup?.()
  workflowCleanup = null
  void window.api.agents.workflow.stop().catch(() => {
    /* 页面卸载取消失败忽略 */
  })
})
</script>

<style src="./workflow.css"></style>
