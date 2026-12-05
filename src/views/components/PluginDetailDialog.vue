<template>
  <div v-if="visible && item" class="modal-overlay" @click.self="emit('close')">
    <div class="modal-card modal-lg plugin-detail-dialog" role="dialog" aria-modal="true" aria-label="插件详情">
      <header class="modal-header plugin-detail-head">
        <div class="plugin-detail-title">
          <h4>{{ String(item.name || item.id) }}</h4>
          <span class="muted"> {{ String(item.version || '—') }} · {{ String(item.trustLevel || '—') }}</span>
        </div>
        <button class="btn btn-icon btn-sm" title="关闭" aria-label="关闭" @click="emit('close')">✕</button>
      </header>

      <nav class="plugin-detail-tabs">
        <button v-for="tab in tabs" :key="tab.id" class="tab" :class="{ active: activeTab === tab.id }" @click="switchTab(tab.id)">
          {{ tab.label }}
        </button>
      </nav>

      <div class="modal-body plugin-detail-body">
        <p v-if="notice" class="alert alert-info plugin-detail-notice">{{ notice }}</p>
        <p v-if="error" class="alert alert-danger plugin-detail-error">{{ error }}</p>

        <section v-if="activeTab === 'overview'" class="detail-grid">
          <label>id</label><span>{{ String(item.id) }}</span>
          <label>名称</label><span>{{ String(item.name || '—') }}</span>
          <label>版本</label><span>{{ String(item.version || '—') }}</span>
          <label>apiVersion</label><span>{{ String(item.apiVersion ?? '—') }}</span>
          <label>信任级别</label><span>{{ String(item.trustLevel || '—') }}</span>
          <label>keyId</label><span class="mono">{{ String(item.keyId || '—') }}</span>
          <label>启用</label><span>{{ item.enabled === false ? '已停用' : '已启用' }}</span>
          <label>权限</label>
          <span>
            <template v-if="permissionItems.length">
              <span v-for="entry in permissionItems" :key="entry.label" class="permission-item">
                {{ entry.label }}<span v-if="entry.detail" class="muted">（{{ entry.detail }}）</span>
              </span>
            </template>
            <span v-else class="muted">未申请任何宿主能力</span>
          </span>
          <label>运行状态</label><span>{{ statusText }}</span>
          <label v-if="item.description">描述</label><span v-if="item.description">{{ String(item.description) }}</span>
          <label>安装时间</label><span>{{ formatTime(item.installedAt) }}</span>
          <label>更新时间</label><span>{{ formatTime(item.updatedAt) }}</span>
          <label>包目录</label><span class="mono">{{ String(item.packageDir || '—') }}</span>
          <label>数据目录</label><span class="mono">{{ String(item.dataDir || '—') }}</span>
          <label>插件页面</label>
          <span>{{ item.ui ? (item.uiTrust === 'allowed' ? '已允许（全信任）' : '已声明，未允许') : '未声明' }}</span>
        </section>

        <section v-else-if="activeTab === 'settings'" class="detail-settings">
          <p v-if="!fields.length" class="muted">该插件没有 configSchema 配置项。</p>
          <label v-for="field in fields" :key="field.key" class="field">
            <span>{{ field.label }}</span>
            <select v-if="field.enumValues.length" v-model="configValues[field.key]" class="form-select">
              <option v-for="(value, index) in field.enumValues" :key="String(value)" :value="value">
                {{ field.enumNames[index] ?? value }}
              </option>
            </select>
            <input v-else-if="field.type === 'boolean'" v-model="configValues[field.key]" type="checkbox" />
            <input v-else-if="field.type === 'number'" v-model.number="configValues[field.key]" class="form-input" type="number" />
            <input v-else v-model="configValues[field.key]" class="form-input" type="text" />
          </label>
          <button v-if="fields.length" class="btn btn-primary" :disabled="busy" @click="saveConfig">保存配置</button>
        </section>

        <section v-else-if="activeTab === 'history'" class="detail-history">
          <p class="muted">宿主生命周期事件（最近 {{ lifecycle.length }} 条）：</p>
          <ul v-if="lifecycle.length">
            <li v-for="(event, index) in lifecycle" :key="`${String(event.at)}-${index}`">
              <span class="mono">{{ formatEventTime(event.at) }}</span>
              <strong> {{ formatAction(event.action) }}</strong>
              <span v-if="event.version" class="muted"> {{ String(event.version) }}</span>
              <span v-if="event.ok === false" class="error-line"> 失败{{ event.code ? `（${String(event.code)}）` : '' }}</span>
            </li>
          </ul>
          <p v-else class="muted">暂无事件（历史从本次安装/启动后开始记录）。</p>
          <p class="muted">当前状态：{{ statusText }}{{ item.lastError ? `（${String(item.lastError)}）` : '' }}；UI 信任：{{ item.uiTrust === 'allowed' ? '已允许' : '未允许' }}。</p>
        </section>

        <section v-else-if="activeTab === 'logs'" class="detail-logs">
          <div class="row-actions">
            <button class="btn btn-sm" :disabled="logBusy" @click="loadLogs">刷新日志</button>
            <span class="muted">最近 {{ logs.length }} 行（已脱敏）</span>
          </div>
          <pre v-if="logs.length">{{ logs.join('\n') }}</pre>
          <p v-else class="muted">暂无日志，或插件尚未运行。</p>
        </section>

        <section v-else-if="activeTab === 'page'" class="detail-page">
          <template v-if="item.ui && item.uiTrust === 'allowed'">
            <PluginPageHost
              :plugin-id="String(item.id)"
              :entry="uiEntry"
              :styles="uiStyles"
              :version="String(item.version ?? '') + '-' + String(item.uiTrustedAt ?? '')"
            />
          </template>
          <p v-else class="muted">
            该插件没有声明插件页面，或尚未允许。插件页面是全信任同页 UI，需要先在「概览」里确认风险后开启。
          </p>
          <button v-if="item.ui" class="btn" :class="item.uiTrust === 'allowed' ? 'btn-danger' : 'btn-primary'" @click="toggleUiTrust">
            {{ item.uiTrust === 'allowed' ? '关闭插件页面（全信任）' : '允许插件页面（全信任）' }}
          </button>
        </section>
      </div>

      <footer class="modal-footer plugin-detail-actions">
        <button class="btn" :disabled="busy" @click="startPlugin">{{ running ? '运行一次' : '启动' }}</button>
        <button class="btn btn-danger" :disabled="busy" @click="rollback">回滚</button>
        <button class="btn" :disabled="busy" @click="exportData">导出数据…</button>
        <button class="btn" :class="permissionGranted ? 'btn-danger' : 'btn-primary'" @click="togglePermission">
          {{ permissionGranted ? '撤销权限' : '授权' }}
        </button>
        <button class="btn btn-danger" @click="uninstall">卸载</button>
      </footer>
    </div>

    <ConfirmDialog
      v-model:visible="confirmVisible"
      icon="⚠️"
      :title="confirmTitle"
      :confirm-text="confirmText"
      cancel-text="取消"
      danger
      @confirm="confirmAction"
      @cancel="confirmVisible = false"
    >
      <p class="modal-message">{{ confirmMessage }}</p>
    </ConfirmDialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PluginPageHost from '@/views/components/PluginPageHost.vue'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import { mergeConfigValues } from '@/views/pluginConfigDefaults'

const props = defineProps<{
  visible: boolean
  item: Record<string, unknown> | null
  running: boolean
  permissionGranted: boolean
}>()
const emit = defineEmits<{ close: []; refresh: [] }>()

const tabs = [
  { id: 'overview', label: '概览' },
  { id: 'settings', label: '设置' },
  { id: 'history', label: '历史' },
  { id: 'logs', label: '日志' },
  { id: 'page', label: '插件页面' }
] as const
const activeTab = ref<(typeof tabs)[number]['id']>('overview')
const configValues = ref<Record<string, unknown>>({})
const logs = ref<string[]>([])
const lifecycle = ref<Array<Record<string, unknown>>>([])
const confirmVisible = ref(false)
const confirmTitle = ref('确认操作')
const confirmText = ref('确认')
const confirmMessage = ref('')
let pendingConfirm: (() => Promise<void>) | null = null
const busy = ref(false)
const logBusy = ref(false)
const notice = ref('')
const error = ref('')

const fields = computed(() => {
  const schema = props.item?.configSchema as {
    properties?: Record<string, { type?: string; title?: string; enum?: unknown[]; enumNames?: unknown[]; default?: unknown }>
  } | undefined
  return Object.entries(schema?.properties ?? {}).map(([key, value]) => ({
    key,
    label: value.title ?? key,
    type: value.type ?? 'string',
    enumValues: value.enum ?? [],
    enumNames: (value.enumNames ?? []).map((name) => String(name)),
    default: value.default
  }))
})
const uiEntry = computed(() => {
  const ui = props.item?.ui as { entry?: unknown } | undefined
  return typeof ui?.entry === 'string' ? ui.entry : ''
})
const uiStyles = computed(() => {
  const ui = props.item?.ui as { styles?: unknown } | undefined
  return Array.isArray(ui?.styles) ? ui.styles.filter((style): style is string => typeof style === 'string') : []
})
const permissionItems = computed(() => {
  const summary = props.item?.permissionSummary as
    | { items?: Array<{ label?: unknown; detail?: unknown; risk?: unknown }> }
    | undefined
  return (summary?.items ?? [])
    .map((entry) => ({ label: String(entry.label ?? ''), detail: String(entry.detail ?? '') }))
    .filter((entry) => entry.label)
})

const statusText = computed(() => {
  if (props.item?.enabled === false) return '已停用'
  if (props.item?.status === 'broken') return '运行失败'
  return props.running ? '运行中' : '已停止'
})

function formatTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  try {
    return new Date(value).toLocaleString()
  } catch {
    return '—'
  }
}

async function loadConfig(): Promise<void> {
  if (!props.item) return
  const id = String(props.item.id)
  const saved = await window.api.plugins.getConfig(id).catch(() => ({}))
  // 默认值先播种，磁盘值覆盖：与旧卡片表单同一套 merge 语义
  configValues.value = mergeConfigValues(props.item.configSchema, saved as Record<string, unknown>)
}

async function loadLogs(): Promise<void> {
  if (!props.item) return
  logBusy.value = true
  error.value = ''
  try {
    const result = await window.api.plugins.getLogTail(String(props.item.id), 200)
    logs.value = Array.isArray(result?.lines) ? result.lines : []
  } catch (e) {
    error.value = (e as Error)?.message ?? '读取日志失败'
  } finally {
    logBusy.value = false
  }
}

function switchTab(tab: (typeof tabs)[number]['id']): void {
  activeTab.value = tab
  error.value = ''
  notice.value = ''
  if (tab === 'settings') void loadConfig()
  if (tab === 'logs') void loadLogs()
  if (tab === 'history') void loadLifecycle()
}

async function loadLifecycle(): Promise<void> {
  if (!props.item) return
  try {
    const result = await window.api.plugins.getLifecycle(String(props.item.id), 100)
    lifecycle.value = Array.isArray(result?.events) ? result.events : []
  } catch (e) {
    error.value = (e as Error)?.message ?? '读取生命周期失败'
  }
}

function formatEventTime(value: unknown): string {
  if (typeof value !== 'string') return '—'
  try {
    return new Date(value).toLocaleString()
  } catch {
    return value
  }
}

function formatAction(value: unknown): string {
  const labels: Record<string, string> = {
    install: '安装',
    update: '更新',
    rollback: '回滚',
    uninstall: '卸载',
    start: '启动',
    stop: '停止',
    grant: '授权',
    revoke: '撤销授权',
    'ui-trust': 'UI 信任',
    'kill-switch': '总开关',
    'safe-mode': '安全模式'
  }
  return labels[String(value)] ?? String(value ?? '—')
}

async function action(fn: () => Promise<unknown>, success: string): Promise<void> {
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await fn()
    notice.value = success
    emit('refresh')
  } catch (e) {
    error.value = (e as Error)?.message ?? '操作失败'
  } finally {
    busy.value = false
  }
}

function startPlugin(): void {
  if (!props.item) return
  const id = String(props.item.id)
  void action(
    () => (props.running ? window.api.plugins.invokeIsolated(id, 'run') : window.api.plugins.startInstalled(id)),
    props.running ? '已触发运行一次' : '已启动'
  )
}
function askConfirm(title: string, message: string, text: string, fn: () => Promise<void>): void {
  confirmTitle.value = title
  confirmMessage.value = message
  confirmText.value = text
  pendingConfirm = fn
  confirmVisible.value = true
}

async function confirmAction(): Promise<void> {
  confirmVisible.value = false
  const fn = pendingConfirm
  pendingConfirm = null
  if (fn) await fn()
}

function rollback(): void {
  if (!props.item) return
  const id = String(props.item.id)
  askConfirm('回滚插件', '回滚到上一版本并恢复上一版本数据快照；会重置插件页面信任。确定回滚？', '回滚', () =>
    action(() => window.api.plugins.rollback(id), '已回滚')
  )
}
function exportData(): void {
  if (!props.item) return
  const id = String(props.item.id)
  void action(async () => {
    const target = await window.api.plugins.pickExportTarget(id)
    if (!target) return
    await window.api.plugins.exportData(id, target)
  }, '已导出数据')
}
function togglePermission(): void {
  if (!props.item) return
  const id = String(props.item.id)
  void action(
    () => (props.permissionGranted ? window.api.plugins.revokePermissions(id) : window.api.plugins.grantPermissions(id)),
    props.permissionGranted ? '已撤销权限' : '已授权'
  )
}
function uninstall(): void {
  if (!props.item) return
  const id = String(props.item.id)
  askConfirm('卸载插件', '卸载会停止插件并移除安装记录，数据保留。确定卸载？', '卸载', () =>
    action(() => window.api.plugins.uninstall(id, true), '已卸载（保留数据）')
  )
}
function toggleUiTrust(): void {
  if (!props.item) return
  const id = String(props.item.id)
  const allowed = props.item.uiTrust !== 'allowed'
  if (allowed) {
    askConfirm(
      '允许插件页面（全信任）',
      '插件页面会和宿主主窗口同权运行：可调用宿主全部 API（终端命令、配置、插件管理、审批等），可读写当前页面数据。审批阀门和插件权限 broker 都管不到它。仅对你亲自开发并信任的插件开启。',
      '允许并承担风险',
      () => action(() => window.api.plugins.setUiTrust(id, true), '已允许插件页面')
    )
    return
  }
  void action(() => window.api.plugins.setUiTrust(id, false), '已关闭插件页面')
}

function saveConfig(): void {
  if (!props.item) return
  const id = String(props.item.id)
  void action(async () => {
    const saved = await window.api.plugins.setConfig(id, configValues.value)
    if (saved && (saved as { restarted?: boolean }).restarted === false) {
      notice.value = `配置已保存：${(saved as { warning?: string }).warning ?? '插件当前未运行，启动后生效'}`
    }
  }, '配置已保存')
}

watch(
  () => props.item?.id,
  () => {
    activeTab.value = 'overview'
    logs.value = []
    lifecycle.value = []
    error.value = ''
    notice.value = ''
    configValues.value = {}
  }
)
</script>

<style scoped>
/* 弹窗骨架吃全局 .modal-overlay/.modal-card.modal-lg/.modal-header/-body/-footer；
   本页 scoped 只保留「固定高度、页签布局、详情网格」等本地修饰，不再重定义全局类。 */
.plugin-detail-dialog {
  /* 固定高度，切换页签时不再随内容长短抖动；详情/日志需要比 modal-lg(720) 更宽，保留原 980 宽度。
     宽度属于「本弹窗内容特化」，用本地修饰类覆盖全局档位（不重定义 .modal-lg 本身）。 */
  width: min(980px, 94vw);
  height: min(760px, 90vh);
}
.plugin-detail-head {
  justify-content: space-between;
}
.plugin-detail-title {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.plugin-detail-title h4 {
  margin: 0;
}
.plugin-detail-actions {
  flex-wrap: wrap;
}
.plugin-detail-tabs {
  display: flex;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-4) 0;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.plugin-detail-tabs .tab {
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  padding: 6px 10px;
  cursor: pointer;
}
.plugin-detail-tabs .tab.active {
  color: var(--text-primary);
  border-bottom-color: var(--accent-text);
}
.plugin-detail-body {
  flex: 1;
  min-height: 0;
}
.plugin-detail-notice,
.plugin-detail-error {
  margin: 0 0 var(--space-3);
}
.detail-grid {
  display: grid;
  grid-template-columns: 110px 1fr;
  gap: var(--space-2) var(--space-3);
  align-items: baseline;
}
.detail-grid label {
  color: var(--text-secondary);
}
.detail-settings {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.detail-settings .field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.detail-logs pre {
  max-height: 50vh;
  overflow: auto;
  padding: var(--space-2);
  background: var(--bg-base);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
  white-space: pre-wrap;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.mono {
  font-family: var(--font-mono);
  word-break: break-all;
}
.muted {
  color: var(--text-secondary);
}
.error-line {
  color: var(--danger);
}
</style>
