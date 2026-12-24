<template>
  <div class="page-container logs-page">
    <div class="page-head">
      <div>
        <h1>运行日志</h1>
        <p class="page-sub">OpenClaw 实时输出日志</p>
      </div>
      <div class="flex gap-2">
        <label class="toggle-wrap">
          <label class="toggle">
            <input type="checkbox" v-model="autoScroll" />
            <span class="toggle-slider"></span>
          </label>
          <span class="text-sm text-muted">自动滚动</span>
        </label>
        <select class="form-select" v-model="filterType" style="width:120px">
          <option value="all">全部</option>
          <option value="stdout">标准输出</option>
          <option value="stderr">错误输出</option>
          <option value="system">系统</option>
        </select>
        <button class="btn" @click="clearLogs">🗑 清空</button>
        <label class="toggle-wrap" title="日志可能含会话/笔记正文；默认不包含">
          <input v-model="includeLogs" type="checkbox" />
          <span class="text-sm text-muted">含日志尾部（可能含正文）</span>
        </label>
        <button class="btn" :disabled="bundleBusy" @click="exportDiagnostics">
          🧰 {{ bundleBusy ? '打包中…' : '导出诊断包' }}
        </button>
        <button class="btn" @click="exportLogs">⬇ 导出</button>
      </div>
    </div>

    <!-- Stats Bar -->
    <div class="stats-bar">
      <span class="badge badge-blue">共 {{ filteredLogs.length }} 条</span>
      <span class="badge badge-red">错误 {{ errorCount }}</span>
      <span class="badge badge-yellow">系统 {{ systemCount }}</span>
    </div>

    <p v-if="bundleNotice" class="text-sm text-muted">{{ bundleNotice }}</p>

    <!-- 待审批：OpenClaw 工具审批（allow-once / deny）。只在页面打开时轮询 CLI。 -->
    <section class="card approval-card">
      <div class="approval-head">
        <div>
          <strong>待审批</strong>
          <span class="text-sm text-muted"> OpenClaw 工具审批（只支持允许一次/拒绝）</span>
        </div>
        <div class="flex gap-2">
          <button
            v-if="routeConnected || gateEnabled"
            class="btn btn-sm"
            :class="gateEnabled ? 'btn-danger' : 'btn-primary'"
            :disabled="gateBusy"
            @click="gateEnabled ? disableGate() : (gateConfirmVisible = true)"
          >
            {{ gateEnabled ? '停用审批闸门' : '启用审批闸门（beta）' }}
          </button>
          <button class="btn btn-sm" :disabled="approvalBusy" @click="loadApprovals">刷新</button>
        </div>
      </div>
      <p v-if="!gateEnabled && !routeConnected" class="alert alert-warning approval-warn">
        审批路由未连接（网关未运行或仍在启动）：只能看 OpenClaw 原生 pending，不能启用闸门。
      </p>
      <p v-else-if="!gateEnabled" class="alert alert-warning approval-warn">
        审批闸门未启用：危险调用不会自动弹审批；路由已连接，可安全启用。
      </p>
      <p v-else class="alert alert-warning approval-warn">
        审批闸门已启用（beta，文件写/删）：危险调用会在这里等待；超时或路由断开会被拒绝（页面关闭不影响路由）。
      </p>
      <p v-if="approvalNotice" class="alert alert-success approval-notice">{{ approvalNotice }}</p>
      <p v-if="approvalError" class="alert alert-danger approval-error">{{ approvalError }}</p>
      <p v-else-if="approvalLoaded && !approvals.length" class="text-sm text-muted">没有待审批的工具调用</p>
      <ul v-if="approvals.length" class="approval-list">
        <li
          v-for="item in approvals"
          :key="item.id"
          :data-approval-id="item.id"
          :class="{ 'approval-focus': approvalsStore.focusId === item.id }"
        >
          <pre class="approval-summary" :title="item.summary">{{ item.summary }}</pre>
          <div v-if="item.summaryTruncated" class="alert alert-warning approval-truncated">摘要过长已截断，请到 OpenClaw 控制台查看完整内容</div>
          <div class="text-xs text-muted">
            {{ item.kind }} · {{ item.agent || '未知 agent' }}{{ item.session ? ' · ' + item.session : '' }}
            · 创建 {{ item.createdAtMs ? formatTime(new Date(item.createdAtMs).toISOString()) : '未知' }}
            · 过期 {{ item.expiresAtMs ? formatTime(new Date(item.expiresAtMs).toISOString()) : '未知' }}
          </div>
          <div class="approval-actions">
            <button class="btn btn-sm btn-primary" :disabled="approvalBusy" @click="resolveApproval(item.id, 'allow-once')">允许一次</button>
            <button class="btn btn-sm" :disabled="approvalBusy" @click="resolveApproval(item.id, 'deny')">拒绝</button>
          </div>
        </li>
      </ul>
    </section>

    <ConfirmDialog
      v-model:visible="gateConfirmVisible"
      icon="⚠️"
      title="启用工具审批闸门"
      confirm-text="启用（beta）"
      cancel-text="取消"
      @confirm="enableGate"
      @cancel="gateConfirmVisible = false"
    >
      <p class="modal-message">
        启用后，删除/覆盖文件、写文件会在这里等待你点「允许一次/拒绝」；
        超时（约 120s）或审批路由断开/页面关闭会被拒绝。确定启用？
      </p>
    </ConfirmDialog>

    <!-- Log Viewer -->
    <div class="log-viewer" ref="logViewerRef">
      <div
        v-for="(entry, i) in filteredLogs"
        :key="i"
        class="log-entry"
        :class="entry.type"
      >
        <span class="log-num">{{ i + 1 }}</span>
        <span class="log-ts">{{ formatTime(entry.time) }}</span>
        <span class="log-type-badge" :class="`type-${entry.type}`">{{ entry.type }}</span>
        <span class="log-content">{{ entry.line }}</span>
      </div>
      <div v-if="!filteredLogs.length" class="card empty-card empty-state">
        <div class="empty-icon">📋</div>
        <p class="empty-desc">暂无日志，启动 OpenClaw 后日志将在此显示</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import { useClawStore } from '@/stores/claw'
import { useApprovalsStore } from '@/stores/approvals'

const clawStore = useClawStore()
const approvalsStore = useApprovalsStore()
const logViewerRef = ref<HTMLDivElement>()
const autoScroll = ref(true)
const filterType = ref<'all' | 'stdout' | 'stderr' | 'system'>('all')
const bundleBusy = ref(false)
const bundleNotice = ref('')
const includeLogs = ref(false)

// 审批面：pending 列表 + allow-once/deny；CLI 查询 1–2s，页面打开时每 10s 轮询一次
interface ApprovalItem {
  id: string
  kind: string
  summary: string
  summaryTruncated: boolean
  createdAtMs: number | null
  expiresAtMs: number | null
  agent: string
  session: string
}
const approvals = ref<ApprovalItem[]>([])
const approvalError = ref('')
const approvalNotice = ref('')
const approvalBusy = ref(false)
const approvalLoaded = ref(false)
/** 审批闸门是否启用（openclaw.json 里 umi-approval 的 entries/load.paths） */
const gateEnabled = ref(false)
/** 常驻审批路由是否连上 Gateway（没有它不能启用闸门：会 no-approval-route 立即拒绝） */
const routeConnected = ref(false)
const gateBusy = ref(false)
const gateConfirmVisible = ref(false)
let approvalTimer: ReturnType<typeof setInterval> | null = null
let focusClearTimer: ReturnType<typeof setTimeout> | null = null
/** focusClearTimer 是为哪个 approval id 排的：切换 focus 目标时要重排，同一目标不续期 */
let focusClearId = ''

/** 只刷新列表（resolve 后要在 busy 释放前调用一并等它完成：刷新窗口里按钮不能恢复可点） */
async function fetchApprovals() {
  try {
    const result = await window.api.approvals.list()
    approvals.value = result?.approvals ?? []
    approvalError.value = ''
  } catch (e) {
    approvalError.value = (e as Error)?.message ?? '读取待审批失败'
    approvals.value = []
  } finally {
    approvalLoaded.value = true
    approvalsStore.setPendingCount(approvals.value.length)
  }
}

async function loadApprovals() {
  if (approvalBusy.value) return
  approvalBusy.value = true
  try {
    await fetchApprovals()
  } finally {
    approvalBusy.value = false
  }
}

async function loadGateStatus() {
  try {
    const status = await window.api.approvals.status()
    gateEnabled.value = status?.enabled === true
    routeConnected.value = status?.routeConnected === true
  } catch {
    gateEnabled.value = false
    routeConnected.value = false
  }
}

/** 点系统通知后：滚动到对应审批并高亮；找不到就等下一次列表刷新（最多 10s 后清 focus） */
function focusApprovalFromNotice(): void {
  const id = approvalsStore.focusId
  if (!id) return
  const scheduleClear = (ms: number): void => {
    if (focusClearTimer) clearTimeout(focusClearTimer)
    focusClearId = id
    focusClearTimer = setTimeout(() => {
      focusClearTimer = null
      focusClearId = ''
      if (approvalsStore.focusId === id) approvalsStore.clearFocus()
    }, ms)
  }
  const selector = `[data-approval-id="${String(id).replace(/["\\]/g, '\\$&')}"]`
  const element = document.querySelector<HTMLElement>(selector)
  try {
    window.api.app.diag?.(`聚焦高亮：id=${id} found=${!!element}`)
  } catch {
    // 诊断通道不可用时忽略
  }
  if (!element) {
    // 同一目标已经在等列表刷新：不要每次轮询都重置 10s，否则 focus 会无限续期
    if (focusClearId !== id || !focusClearTimer) scheduleClear(10_000)
    return
  }
  element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  // 同一目标已经排好清理：列表 10s 轮询触发 watch 时不再续期（否则高亮常亮）
  if (focusClearId === id && focusClearTimer) return
  // 真机反馈：2.5s 太短——用户点完通知再切回窗口时高亮已经消失，看起来像"没反应"。
  // 保持 6s（小于列表 10s 轮询，避免轮询刷新时反复续期变成常亮）。
  scheduleClear(6000)
}

watch(
  () => [approvalsStore.focusId, approvals.value.map((item) => item.id).join(',')] as const,
  () => {
    void nextTick(focusApprovalFromNotice)
  }
)

async function enableGate() {
  gateConfirmVisible.value = false
  gateBusy.value = true
  approvalError.value = ''
  approvalNotice.value = ''
  try {
    await window.api.approvals.setGate(true)
    approvalNotice.value = '审批闸门已启用（网关热加载插件，无需重启）'
  } catch (e) {
    approvalError.value = (e as Error)?.message ?? '启用审批闸门失败'
  } finally {
    gateBusy.value = false
    await loadGateStatus()
  }
}

async function disableGate() {
  gateBusy.value = true
  approvalError.value = ''
  approvalNotice.value = ''
  try {
    await window.api.approvals.setGate(false)
    approvalNotice.value = '审批闸门已停用'
  } catch (e) {
    approvalError.value = (e as Error)?.message ?? '停用审批闸门失败'
  } finally {
    gateBusy.value = false
    await loadGateStatus()
  }
}

async function resolveApproval(id: string, decision: 'allow-once' | 'deny') {
  if (approvalBusy.value) return
  approvalBusy.value = true
  approvalError.value = ''
  approvalNotice.value = ''
  try {
    await window.api.approvals.resolve(id, decision)
    // 先本地移除卡片：resolve 返回后路由列表可能还没刷新，这个窗口里按钮若恢复可点会导致
    // 用户重复点（第二下只会拿到"结果未知"）。刷新完成前 busy 一直保持。
    approvals.value = approvals.value.filter((item) => item.id !== id)
    approvalsStore.setPendingCount(approvals.value.length)
    approvalNotice.value = decision === 'allow-once' ? '已允许一次（仅本次调用）' : '已拒绝本次调用'
    await fetchApprovals()
  } catch (e) {
    approvalError.value = (e as Error)?.message ?? '提交审批失败'
  } finally {
    approvalBusy.value = false
  }
}

const filteredLogs = computed(() => {
  if (filterType.value === 'all') return clawStore.logs
  return clawStore.logs.filter((l) => l.type === filterType.value)
})

const errorCount = computed(() => clawStore.logs.filter((l) => l.type === 'stderr').length)
const systemCount = computed(() => clawStore.logs.filter((l) => l.type === 'system').length)

watch(filteredLogs, () => {
  if (autoScroll.value) {
    nextTick(() => {
      if (logViewerRef.value) {
        logViewerRef.value.scrollTop = logViewerRef.value.scrollHeight
      }
    })
  }
})

async function clearLogs() {
  await window.api.log.clearLogs()
  clawStore.clearLogs()
}

function exportLogs() {
  const content = clawStore.logs
    .map((l) => `[${formatTime(l.time)}] [${l.type}] ${l.line}`)
    .join('\n')
  const blob = new Blob([content], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `claw-logs-${Date.now()}.txt`
  a.click()
  URL.revokeObjectURL(url)
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

/** 导出脱敏诊断包：保存框 → 生成 zip；取消不提示错误 */
async function exportDiagnostics() {
  bundleBusy.value = true
  bundleNotice.value = ''
  try {
    const result = await window.api.diagnostics.exportBundle({ includeLogs: includeLogs.value })
    if (!result) {
      bundleNotice.value = '已取消导出'
    } else {
      bundleNotice.value = `诊断包已导出：${result.zipPath}（${result.entries.length} 个条目，脱敏 ${result.redactions} 处${result.includesLogs ? '，含日志' : '，不含日志'}）`
    }
  } catch (e) {
    bundleNotice.value = `导出诊断包失败：${(e as Error)?.message ?? String(e)}`
  } finally {
    bundleBusy.value = false
  }
}

onMounted(async () => {
  // 初次加载历史日志：主进程环形缓冲与 IPC 实时订阅是同一批数据，直接追加会把重合段
  // 重复塞进 store（每次进入本页都叠一遍）。按 type+time+line（含同键出现序号）去重后
  // 再按时间合并；实时日志沿用环缓冲的 time，正常重合段能稳定折叠。
  const logs = await window.api.log.getLogs()
  const merged = new Map<string, (typeof logs)[number]>()
  // 每个来源各自计数：同一 base 在历史与实时各出现一次 → 都是 #1，合并后折叠；
  // 真重复（同毫秒同文案）在任一来源出现 N 次 → 保留 #1..#N。
  for (const source of [logs, clawStore.logs]) {
    const occurrences = new Map<string, number>()
    for (const l of source) {
      const base = `${l.type}|${l.time}|${l.line}`
      const nth = (occurrences.get(base) ?? 0) + 1
      occurrences.set(base, nth)
      merged.set(`${base}#${nth}`, l)
    }
  }
  const ordered = [...merged.values()].sort((a, b) => a.time - b.time)
  clawStore.clearLogs()
  ordered.forEach((l) => clawStore.addLog(l))
  nextTick(() => {
    if (logViewerRef.value) {
      logViewerRef.value.scrollTop = logViewerRef.value.scrollHeight
    }
  })
  // 审批面：只在页面打开时轮询（CLI 子进程有启动成本）
  loadGateStatus()
  loadApprovals()
  approvalTimer = setInterval(() => {
    void loadApprovals()
    void loadGateStatus()
  }, 10_000)
})

onUnmounted(() => {
  if (approvalTimer) clearInterval(approvalTimer)
  approvalTimer = null
  if (focusClearTimer) clearTimeout(focusClearTimer)
  focusClearTimer = null
})
</script>

<style scoped>
/* .content-view 在 App.vue 中已设为 100% 高度基准，这里吃满它，日志盒子才能在内部滚动；
   不再用 100vh 硬算，顶部横幅/错误条出现时也不会产生外层滚动。 */
.logs-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  height: 100%;
}
.toggle-wrap { display: flex; align-items: center; gap: var(--space-2); }
.stats-bar { display: flex; gap: var(--space-2); flex-shrink: 0; }

/* 待审批卡片：只显示 pending，空态/错误都要可读；自身限高并内部滚动，
   避免 pending 较多时把不可压缩的卡片撑满、把日志盒压到 0。 */
.approval-card { flex-shrink: 0; max-height: 40%; overflow-y: auto; }
.approval-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-bottom: var(--space-3); }
/* 提示条吃全局 .alert.*；本地类只补块间距 */
.approval-warn,
.approval-notice,
.approval-error {
  margin: 0 0 var(--space-2);
}
.approval-truncated {
  margin: var(--space-1) 0 0;
  padding: var(--space-1) var(--space-2);
}
.approval-summary { margin: 0; padding: var(--space-2); background: var(--bg-base); border-radius: var(--radius-sm); max-height: 140px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: var(--text-sm); }
.approval-list { list-style: none; margin: var(--space-2) 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.approval-list li { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--space-2); display: flex; flex-direction: column; gap: var(--space-1); }
.approval-focus { outline: 2px solid var(--danger); box-shadow: 0 0 0 3px var(--danger); }
.approval-summary { font-weight: 600; word-break: break-word; }
.approval-actions { display: flex; gap: var(--space-2); margin-top: var(--space-2); }

.log-viewer {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--bg-base);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
}

.log-entry {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  padding: 3px var(--space-4);
  border-bottom: 1px solid var(--border-muted);
  transition: background var(--duration-fast);
}
.log-entry:hover { background: var(--bg-elevated); }
.log-entry.stderr { background: var(--danger-muted); }
.log-entry.system { background: var(--warning-muted); }

.log-num {
  color: var(--text-muted);
  font-size: var(--text-xs);
  width: 36px;
  text-align: right;
  flex-shrink: 0;
}
.log-ts {
  color: var(--text-muted);
  font-size: var(--text-xs);
  flex-shrink: 0;
  white-space: nowrap;
}
.log-type-badge {
  font-size: var(--text-xs);
  font-weight: 700;
  padding: 1px var(--space-1);
  border-radius: var(--radius-xs);
  flex-shrink: 0;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.type-stdout { background: var(--info-muted); color: var(--info); }
.type-stderr { background: var(--danger-muted); color: var(--danger); }
.type-system { background: var(--warning-muted); color: var(--warning); }
.log-content { color: var(--text-primary); flex: 1; word-break: break-all; }
.log-entry.stderr .log-content { color: var(--danger); }

/* 空态吃全局 .card.empty-card；本地类只保留比常规空态更大的纵向呼吸感 */
.empty-state {
  padding: calc(var(--space-10) * 1.5) var(--space-5);
}
.empty-icon {
  font-size: var(--text-hero);
}

/* 全局 .page-head 接管的页头：本页只补此前由本地 .page-header 承担的间距/收缩 */
.logs-page .page-head { flex-shrink: 0; }
</style>
