<template>
  <div class="page-container">
    <header class="page-head">
      <div>
        <h1>插件管理</h1>
        <p class="text-muted">
          官方内置插件随安装包分发。停用后它的页面、导航与后台任务会立即卸载，数据保留。
        </p>
      </div>
      <button class="btn" :disabled="loading || retryBusy" @click="reload">刷新</button>
    </header>

    <p v-if="retryNotice" class="meta retry-notice">{{ retryNotice }}</p>

    <p v-if="devMode?.plugins" class="dev-banner">
      ⚠️ {{ devMode.warning }}<span v-if="devMode.build"> 已允许源码构建。</span>
    </p>

    <!-- A3a：消费 manifest.contributes.settings/commands（只做可发现性，不静默执行插件代码） -->
    <section v-if="contributions.settings.length || contributions.commands.length" class="plugin-card">
      <h2 class="section-title">插件设置与命令</h2>
      <p v-if="settingsNotice" class="meta">{{ settingsNotice }}</p>
      <p v-for="item in contributions.settings" :key="'set-' + item.pluginId + item.path" class="meta">
        <strong>{{ item.pluginName }}</strong>
        <button class="btn-link" @click="openPluginSettings(item.path)">设置页 {{ item.path }}</button>
      </p>
      <p v-for="item in contributions.commands" :key="'cmd-' + item.pluginId + item.command" class="meta">
        <strong>{{ item.pluginName }}</strong> 命令 <code>{{ item.command }}</code>
      </p>
      <p class="meta">命令只做展示；快捷键/命令面板执行属后续 A3a 小批，不在此静默调用插件代码。</p>
    </section>

    <section v-if="isolatedPlugins.length" class="plugin-card">
      <h2 class="section-title">隔离插件（第三方进程）</h2>
      <p v-for="item in isolatedPlugins" :key="item.pluginId" class="meta">
        <strong>{{ item.name || item.pluginId }}</strong> {{ item.version || '—' }} · {{ item.state }}
      </p>
    </section>

    <!-- C8：第三方插件总开关（安全模式）。开启后宿主拒绝第三方安装/更新/启动，并停掉运行中的隔离进程。 -->
    <section class="plugin-card">
      <h2 class="section-title">第三方插件总开关（安全模式）</h2>
      <p class="meta">
        出事故时一键止血：开启后拒绝<strong>安装/更新/启动</strong>所有第三方插件，并停止正在运行的隔离进程；官方内置插件不受影响。
      </p>
      <p v-if="killSwitch.enabled" class="meta kill-switch-on">
        已开启（{{ killSwitch.enabledAt || '时间未知' }}）<span v-if="killSwitch.reason">· 原因：{{ killSwitch.reason }}</span>
      </p>
      <p v-if="killSwitchError" class="meta kill-switch-error">{{ killSwitchError }}</p>
      <p v-if="killSwitchNotice" class="meta">{{ killSwitchNotice }}</p>
      <div class="actions">
        <button class="btn" :disabled="killSwitchBusy" @click="toggleKillSwitch">
          {{ killSwitch.enabled ? '关闭总开关（恢复第三方插件）' : '开启总开关（停用第三方插件）' }}
        </button>
      </div>
    </section>

    <section class="plugin-card">
      <h2 class="section-title">安全模式</h2>
      <p class="meta">
        开启后拒绝第三方插件的安装/更新/启动（官方内置不受影响），状态写入磁盘、重启后仍生效。与总开关的区别：安全模式还支持环境变量 UMI_PLUGIN_SAFE_MODE 进程级强制开启（环境闸开启时 UI 无法关闭）；两个开关都会立即停止运行中的第三方插件，任一开启都会阻断第三方。
      </p>
      <p class="meta">当前：{{ safeMode ? '已开启' : '未开启' }}</p>
      <div class="actions">
        <button class="btn" :disabled="safeModeBusy" @click="toggleSafeMode">
          {{ safeMode ? '关闭安全模式' : '开启安全模式' }}
        </button>
      </div>
      <p v-if="safeModeError" class="meta kill-switch-error">{{ safeModeError }}</p>
      <p v-if="safeModeNotice" class="meta">{{ safeModeNotice }}</p>
    </section>

    <section class="plugin-card">
      <h2 class="section-title">第三方插件（.umi-plugin）</h2>
      <p class="meta">安装包需通过 Ed25519 验签；自签包需你明确确认首次安装（TOFU）。</p>
      <div class="actions">
        <p v-if="pendingInspect?.trust === 'self'" class="meta">
          自签指纹：{{ pendingInspect.fingerprint }}（{{ pendingInspect.tofu === 'known' ? '已信任，更新无需再次确认' : '首次安装需确认 TOFU' }}）
        </p>
        <label v-if="pendingInspect?.trust === 'self' && pendingInspect.tofu === 'new'" class="meta">
          <input v-model="selfTrust" type="checkbox" />
          我确认信任该自签密钥（TOFU，首次安装）
        </label>
        <!-- 安装前把 manifest 权限翻成人话：能读什么/写什么/能否联网/要哪些宿主能力 -->
        <div v-if="pendingInspect" class="perm-panel">
          <p v-if="pendingInspect.deprecation" class="meta perm-warn">⚠️ {{ pendingInspect.deprecation }}</p>
          <p class="meta"><strong>安装后申请（文件权限随安装生效；宿主服务需再点「授权」）：</strong></p>
          <ul v-if="pendingInspect.permissionSummary?.items?.length" class="perm-list">
            <li v-for="item in pendingInspect.permissionSummary.items" :key="item.key">
              {{ item.label }}：{{ item.detail }}
              <span class="perm-risk" :class="`risk-${item.risk}`">{{ item.risk === 'high' ? '高' : '中' }}</span>
            </li>
          </ul>
          <p v-else class="meta">未申请任何宿主能力（默认拒绝；网络直连不受此清单限制）</p>
          <p v-if="pendingInspect.permissionDiff?.requiresReconfirm" class="meta perm-warn">
            新版本扩大了权限：{{ pendingInspect.permissionDiff.added.map((x) => `${x.label}（${x.detail}）`).join('、') }}。安装器会拒绝更新，请先卸载旧版本再安装。
          </p>
        </div>
        <button class="btn" :disabled="installBusy" @click="pickInstall">选择安装包…</button>
        <input
          v-model="installUrl"
          class="form-input url-input"
          placeholder="https://…/plugin.umi-plugin"
          :disabled="installBusy"
        />
        <button class="btn" :disabled="installBusy || !installUrl.trim()" @click="previewFromUrl">从 URL 预览…</button>
        <span v-if="pendingPackage" class="meta">{{ pendingPackage.split(/[\\/]/).pop() }}</span>
        <button
          v-if="pendingPackage && !pendingInspect?.permissionDiff?.requiresReconfirm"
          class="btn btn-primary"
          :disabled="installBusy || (pendingInspect?.trust === 'self' && pendingInspect.tofu === 'new' && !selfTrust)"
          @click="confirmInstall"
        >
          确认安装{{ pendingInspect?.trust === 'self' ? '（含自签）' : '' }}
        </button>
        <button v-else-if="pendingPackage" class="btn btn-primary" disabled>
          确认安装（权限扩大，需先卸载旧版本）
        </button>
        <button v-if="pendingPackage" class="btn btn-ghost" :disabled="installBusy" @click="cancelPick">
          取消
        </button>
      </div>
      <p v-if="installNotice" class="meta">{{ installNotice }}</p>
      <p v-if="installError" class="error-line">{{ installError }}</p>
      <div v-if="installedList.length" class="plugin-table-wrap">
        <table class="plugin-table">
          <thead>
            <tr>
              <th>状态</th>
              <th>插件</th>
              <th>版本</th>
              <th>签名</th>
              <th>权限</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in installedList"
              :key="String(item.id)"
              :title="`${String(item.name || item.id)} ${String(item.version || '')} · ${installedStateText(item)} · ${String(item.trustLevel || '')} · ${String(item.keyId || '')} · ${String(item.description || '')}`"
            >
              <td class="col-state">
                <span class="plugin-state" :class="{ 'is-on': isInstalledRunning(item), 'is-bad': item.status === 'broken' }">
                  {{ installedStateText(item) }}
                </span>
              </td>
              <td class="col-plugin">
                <strong>{{ String(item.name || item.id) }}</strong>
                <span v-if="item.deprecation" class="perm-risk risk-medium" :title="String(item.deprecation)">旧 API</span>
                <div class="mono">{{ String(item.id) }}</div>
                <div class="plugin-desc" :title="String(item.description || '—')">{{ String(item.description || '—') }}</div>
              </td>
              <td class="col-version">{{ String(item.version || '—') }}</td>
              <td class="col-sign" :title="`${String(item.trustLevel || '')} / ${String(item.keyId || '')}`">
                <div>{{ String(item.trustLevel || '—') }}</div>
                <div class="mono">{{ shortKey(item.keyId) }}</div>
              </td>
              <td class="col-perm" :title="installedPermissionLabel(item)">{{ installedPermissionLabel(item) }}</td>
              <td class="col-time">{{ formatInstalledTime(item.updatedAt) }}</td>
              <td class="col-actions">
                <div class="table-actions">
                  <a href="#" class="table-link" @click.prevent="openDetail(item)">查看</a>
                  <span class="table-sep">|</span>
                  <a
                    v-if="isInstalledRunning(item)"
                    href="#"
                    class="table-link"
                    :class="{ disabled: runBusy === String(item.id) }"
                    @click.prevent="runOnce(item)"
                  >
                    {{ runBusy === String(item.id) ? '运行中…' : '运行' }}
                  </a>
                  <a v-else href="#" class="table-link" :class="{ disabled: startBusy === String(item.id) }" @click.prevent="startInstalled(item)">
                    {{ startBusy === String(item.id) ? '启动中…' : '启动' }}
                  </a>
                  <template v-if="!permissionMap[String(item.id)]?.granted">
                    <span class="table-sep">|</span>
                    <a href="#" class="table-link" title="授权后插件才能调用 manifest 声明的宿主服务" @click.prevent="toggleInstalledPermission(item)">授权</a>
                  </template>
                  <span class="table-sep">|</span>
                  <a
                    href="#"
                    class="table-link"
                    title="更多操作：撤销授权 / 回滚 / 卸载"
                    @mouseenter="openMoreMenu($event, item)"
                    @focus="openMoreMenu($event, item)"
                    @click.prevent="openMoreMenu($event, item)"
                  >
                    更多
                  </a>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="meta">还没有安装第三方插件。</p>
    </section>

    <section class="plugin-card">
      <h3>签名索引</h3>
      <p class="meta">只展示验签通过的索引条目；安装/更新会先下载并二次验签。</p>
      <p v-if="indexError" class="error-banner">{{ indexError }}</p>
      <p v-if="indexInstallError" class="error-banner">{{ indexInstallError }}</p>
      <p v-if="indexInstallNotice" class="meta">{{ indexInstallNotice }}</p>
      <p v-else-if="indexBusy" class="meta">正在读取索引…</p>
      <p v-else-if="!indexUpdates.length" class="meta">暂无可安装/可更新的索引插件。</p>
      <ul v-else class="index-list">
        <li v-for="item in indexUpdates" :key="item.entry.id" class="index-item">
          <div class="index-body">
            <strong>{{ item.entry.id }}</strong> {{ item.entry.version }}
            <span v-if="item.currentVersion" class="meta">（当前 {{ item.currentVersion }}）</span>
            <span v-else class="meta">（未安装）</span>
          </div>
          <button class="btn btn-sm" :disabled="Boolean(indexInstallBusy)" @click="installFromIndex(item)">
            {{ item.currentVersion ? '更新' : '安装' }}
          </button>
        </li>
      </ul>
      <button class="btn btn-sm btn-ghost" :disabled="indexBusy" @click="loadIndex">刷新索引</button>
    </section>

    <p v-if="loadError" class="error-banner">
      {{ loadError }}
      <button class="btn btn-sm" @click="reload">重试</button>
    </p>

    <div v-if="!plugins.length && !loading && !loadError" class="empty">
      没有已登记的插件。把插件放到 <code>resources/plugins/&lt;id&gt;/</code> 并重新构建即可。
    </div>

    <!-- 宿主模块：内置在宿主里的能力，不参与插件装卸；这里只做统一入口 -->
    <h2 class="section-title">宿主模块</h2>
    <section class="plugin-card host-module-card">
      <div class="card-head">
        <div class="titles">
          <strong>🐟 大肥鱼</strong>
          <span class="text-muted">宿主模块 · 角色 M1</span>
        </div>
        <span class="state" :class="characterEnabled ? 'state-activated' : ''">
          {{ characterStateLabel }}
        </span>
      </div>

      <p class="meta">
        人格 / 聊天 / 关系 / 记忆 / 语音内置在宿主主进程，不随插件启停；
        自检 {{ characterReadyCount }}/{{ CHARACTER_CHECKS.length }} 项就绪。
      </p>

      <p v-if="characterError" class="error-line">{{ characterError }}</p>
      <p v-if="characterNotice" class="meta">{{ characterNotice }}</p>

      <div class="actions">
        <button
          class="btn"
          :class="{ 'btn-danger': characterEnabled, 'btn-primary': !characterEnabled }"
          :disabled="characterBusy || !characterStatus"
          @click="toggleCharacter"
        >
          {{ characterBusy ? '处理中…' : characterEnabled ? '停用' : '启用' }}
        </button>
        <router-link v-if="characterEnabled" class="btn btn-ghost" to="/character">
          打开页面
        </router-link>
        <button
          v-else
          class="btn btn-ghost"
          :disabled="characterBusy || !characterStatus"
          @click="enableAndOpen"
        >
          启用并打开
        </button>
        <button
          class="btn btn-ghost"
          :disabled="characterBusy || !characterStatus || !characterEnabled"
          @click="initCharacter"
        >
          一键初始化
        </button>
      </div>
    </section>

    <section v-for="p in list" :key="p.id" class="plugin-card">
      <div class="card-head">
        <div class="titles">
          <strong>{{ p.name }}</strong>
          <span class="text-muted">{{ p.id }} · v{{ p.version }}</span>
        </div>
        <span class="state" :class="'state-' + p.state">{{ stateLabel(p) }}</span>
      </div>

      <p v-if="p.deprecation" class="meta perm-warn">⚠️ {{ p.deprecation }}</p>
      <p class="meta">
        通道 {{ p.ipcMethods.length + (p.channels?.length ?? 0) }} 个 · 定时任务 {{ p.jobCount }} 个
        <template v-if="p.contributes?.routes?.length">
          · 页面 {{ p.contributes.routes.join('、') }}
        </template>
      </p>

      <p v-if="p.error" class="error-line">{{ errorSummary(p) }}</p>

      <div v-if="permissionMap[p.id]" class="actions">
        <span class="text-muted">
          权限：{{ permissionMap[p.id].granted ? '已授权' : '未授权' }}
        </span>
        <button
          class="btn"
          :class="permissionMap[p.id].granted ? 'btn-danger' : 'btn-primary'"
          :disabled="busy === p.id"
          @click="togglePermission(p)"
        >
          {{ permissionMap[p.id].granted ? '撤销权限' : '授权' }}
        </button>
      </div>

      <div class="actions">
        <button
          class="btn"
          :class="{ 'btn-danger': p.enabled, 'btn-primary': !p.enabled }"
          :disabled="busy === p.id || enableBlocked(p)"
          @click="toggle(p)"
        >
          {{ busy === p.id ? '处理中…' : buttonText(p) }}
        </button>
        <!-- 5.0：运行时失败（如启动时便携 Node 还没就绪）直接给重试入口，
             不再要求用户先停用再启用。尺寸档跟同排「停用/启用」一致（默认档），
             同一按钮区不允许混尺寸（docs/ui-style-guide.md §2.6/§3.1） -->
        <button
          v-if="failedRetryable(p)"
          class="btn"
          :disabled="retryBusy || busy === p.id"
          @click="retryFailedOne(p)"
        >
          {{ retryBusy ? '重试中…' : '重试加载' }}
        </button>
        <router-link v-if="openableRoute(p)" class="btn btn-ghost" :to="openableRoute(p)">
          打开页面
        </router-link>
      </div>
    </section>

    <ConfirmDialog
      v-model:visible="rowConfirmVisible"
      icon="⚠️"
      :title="rowConfirmTitle"
      :confirm-text="rowConfirmText"
      cancel-text="取消"
      danger
      @confirm="confirmRowAction"
      @cancel="rowConfirmVisible = false"
    >
      <p class="modal-message">{{ rowConfirmMessage }}</p>
    </ConfirmDialog>

    <ConfirmDialog
      v-model:visible="confirmVisible"
      icon="⚠️"
      title="停用插件"
      confirm-text="停用"
      cancel-text="取消"
      danger
      @confirm="confirmDisable"
      @cancel="cancelDisable"
    >
      <p class="modal-message">{{ confirmMessage }}</p>
    </ConfirmDialog>

    <!-- 大肥鱼是宿主模块而不是插件，但它和插件卡片共用同一套宿主交互：
         停用确认也必须走 ConfirmDialog，不能再用原生 window.confirm（样式/层级不一致）。 -->
    <ConfirmDialog
      v-model:visible="characterConfirmVisible"
      icon="⚠️"
      title="停用大肥鱼"
      confirm-text="停用"
      cancel-text="取消"
      danger
      @confirm="confirmDisableCharacter"
      @cancel="cancelDisableCharacter"
    >
      <p class="modal-message">停用后主动消息、日记会自动停止；关系与日记数据保留。确定停用大肥鱼？</p>
    </ConfirmDialog>

    <ConfirmDialog
      v-model:visible="killSwitchConfirmVisible"
      icon="⚠️"
      title="开启第三方插件总开关"
      confirm-text="开启总开关"
      cancel-text="取消"
      danger
      @confirm="confirmEnableKillSwitch"
      @cancel="killSwitchConfirmVisible = false"
    >
      <p class="modal-message">
        开启后会立即停止正在运行的第三方插件，并拒绝其安装/更新/启动；官方内置插件不受影响。确定开启？
      </p>
    </ConfirmDialog>
    <ConfirmDialog
      v-model:visible="safeModeConfirmVisible"
      icon="⚠️"
      title="开启安全模式"
      confirm-text="开启安全模式"
      cancel-text="取消"
      danger
      @confirm="confirmEnableSafeMode"
      @cancel="safeModeConfirmVisible = false"
    >
      <p class="modal-message">
        开启后会立即停止正在运行的第三方插件，并持久化拒绝其安装/更新/启动；重启后仍生效。确定开启？
      </p>
    </ConfirmDialog>

    <Teleport to="body">
      <div
        v-if="moreItem"
        class="more-popover"
        role="menu"
        :style="morePosition"
        @mouseenter="keepMoreMenu"
        @mouseleave="scheduleCloseMore"
      >
        <a
          href="#"
          class="more-popover-item danger"
          role="menuitem"
          :class="{ disabled: !permissionMap[String(moreItem.id)]?.granted }"
          title="撤销只停用宿主服务调用；文件/进程权限需卸载插件才会移除"
          @click.prevent="runMore(() => toggleInstalledPermission(moreItem!))"
        >
          撤销授权
        </a>
        <a href="#" class="more-popover-item danger" role="menuitem" @click.prevent="runMore(() => askRollback(moreItem!))">回滚</a>
        <a href="#" class="more-popover-item danger" role="menuitem" @click.prevent="runMore(() => askUninstall(moreItem!))">卸载</a>
      </div>
    </Teleport>

    <PluginDetailDialog
      :visible="detailVisible"
      :item="detailItem"
      :running="detailItem ? isInstalledRunning(detailItem) : false"
      :permission-granted="detailItem ? Boolean(permissionMap[String(detailItem.id)]?.granted) : false"
      @close="detailVisible = false"
      @refresh="refreshDetail"
    />

  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import PluginDetailDialog from '@/views/components/PluginDetailDialog.vue'
import type { PluginStatus } from '../../electron/main/kernel/lifecycle'
import type { CharacterStatus } from '../../electron/main/character/types'
import { availableIndexUpdates, type PluginIndexUpdate } from './pluginIndexUpdates'
import {
  errorSummary,
  normalizeListPayload,
  openableRoute,
  shouldConfirmDisable,
  sortForDisplay,
  stateLabel
} from '@/renderer/pluginAdmin'

const plugins = ref<PluginStatus[]>([])
const permissionMap = ref<Record<string, { granted: boolean; requested: unknown }>>({})
const loading = ref(false)
const loadError = ref('')
/** 「重试加载」是否在执行（主进程一次重试所有 failed 插件，全局一个 busy） */
const retryBusy = ref(false)
const retryNotice = ref('')
const devMode = ref<{ plugins: boolean; build: boolean; reason: string; warning: string | null } | null>(null)
const isolatedPlugins = ref<
  Array<{
    pluginId: string
    name?: string
    version?: string
    state: string
    runtimeKind?: string
    trustLevel?: string
    keyId?: string
  }>
>([])
const installed = ref<{ schema: 1; plugins: Record<string, Record<string, unknown>> }>({ schema: 1, plugins: {} })
const contributions = ref<{
  settings: Array<{ pluginId: string; pluginName: string; path: string }>
  commands: Array<{ pluginId: string; pluginName: string; command: string }>
}>({ settings: [], commands: [] })
const settingsNotice = ref('')
const installedList = computed(() => Object.values(installed.value.plugins ?? {}))
/** A：插件页面弹窗与全信任开关 */
/** 表格 + 查看弹窗 */
const detailVisible = ref(false)
const detailItem = ref<Record<string, unknown> | null>(null)
const moreItem = ref<Record<string, unknown> | null>(null)
const morePosition = ref({ left: '0px', top: '0px' })
let moreCloseTimer: ReturnType<typeof setTimeout> | null = null

function openMoreMenu(event: MouseEvent | FocusEvent, item: Record<string, unknown>): void {
  if (moreCloseTimer) clearTimeout(moreCloseTimer)
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const width = 150
  morePosition.value = {
    left: `${Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))}px`,
    top: `${rect.bottom + 4}px`
  }
  moreItem.value = item
}

function keepMoreMenu(): void {
  if (moreCloseTimer) clearTimeout(moreCloseTimer)
  moreCloseTimer = null
}

function scheduleCloseMore(): void {
  if (moreCloseTimer) clearTimeout(moreCloseTimer)
  moreCloseTimer = setTimeout(() => {
    moreItem.value = null
    moreCloseTimer = null
  }, 120)
}

function runMore(action: () => void): void {
  moreItem.value = null
  action()
}
/** 「运行一次」正在执行的插件 id（防连点） */
const runBusy = ref('')
/** 「启动/重试」正在执行的插件 id（防连点） */
const startBusy = ref('')
/** 隔离子进程状态表：id 不在表里 = 没有进程（相当于 stopped） */
const isolatedStateById = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {}
  for (const item of isolatedPlugins.value) map[item.pluginId] = item.state
  return map
})
/** running 才给「运行一次」；其它状态给「启动」（恢复入口） */
function isInstalledRunning(item: Record<string, unknown>): boolean {
  return isolatedStateById.value[String(item.id)] === 'running'
}

function installedPermissionLabel(item: Record<string, unknown>): string {
  const summary = item.permissionSummary as { items?: Array<{ label: string }> } | undefined
  if (!summary?.items?.length) return '未申请任何宿主能力'
  return permissionMap.value[String(item.id)]?.granted ? '已授权' : '仅申请（需授权）'
}

function installedStateText(item: Record<string, unknown>): string {
  if (item.enabled === false) return '已停用'
  if (item.status === 'broken') return '运行失败'
  return isInstalledRunning(item) ? '运行中' : '已停止'
}

function shortKey(value: unknown): string {
  const text = String(value ?? '')
  return text.length > 16 ? `${text.slice(0, 16)}…` : text || '—'
}

function formatInstalledTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return new Date(value).toLocaleString()
}

function openDetail(item: Record<string, unknown>): void {
  detailItem.value = item
  detailVisible.value = true
}

async function refreshDetail(): Promise<void> {
  await Promise.all([loadInstalled(), loadIsolated(), loadPermissions()])
  const id = detailItem.value ? String(detailItem.value.id) : ''
  const next = id ? installed.value.plugins[id] : null
  if (!next) {
    detailVisible.value = false
    detailItem.value = null
  } else {
    detailItem.value = next
  }
}
const indexEntries = ref<Array<{ id: string; version: string; url: string; sha256: string }>>([])
const indexBusy = ref(false)
const indexError = ref('')
const indexInstallBusy = ref('')
const indexInstallError = ref('')
const indexInstallNotice = ref('')
const indexUpdates = computed<PluginIndexUpdate[]>(() =>
  availableIndexUpdates(installed.value.plugins, indexEntries.value)
)
async function loadIndex(): Promise<void> {
  indexBusy.value = true
  indexError.value = ''
  try {
    indexEntries.value = await window.api.plugins.indexEntries()
  } catch (e) {
    indexEntries.value = []
    indexError.value = (e as Error)?.message ?? '读取签名索引失败'
  } finally {
    indexBusy.value = false
  }
}
async function installFromIndex(item: PluginIndexUpdate): Promise<void> {
  const id = item.entry.id
  if (indexInstallBusy.value) return
  indexInstallBusy.value = id
  indexInstallError.value = ''
  indexInstallNotice.value = ''
  let packageFile = ''
  try {
    // 先下载到 plugin-downloads 并验签（inspectUrl 返回 packageFile + 实际 sha256），
    // 安装时再带 expectedSha256 防预览后被换包（TOCTOU）。
    const inspected = await window.api.plugins.inspectUrl(item.entry.url)
    packageFile = inspected.packageFile
    if (inspected.id !== id) throw new Error(`索引 id 与包内 id 不一致：${inspected.id}`)
    if (inspected.version !== item.entry.version) {
      throw new Error(`索引版本 ${item.entry.version} 与包内版本 ${inspected.version} 不一致`)
    }
    if (item.entry.sha256 && inspected.packageSha256 !== item.entry.sha256) {
      throw new Error('索引声明的 sha256 与下载包不一致，拒绝安装')
    }
    await window.api.plugins.install(inspected.packageFile, { expectedSha256: inspected.packageSha256 })
    indexInstallNotice.value = `「${id}」已从签名索引安装/更新到 ${inspected.version}`
    await Promise.all([loadInstalled(), loadIsolated()])
    await loadIndex()
  } catch (e) {
    indexInstallError.value = (e as Error)?.message ?? '从索引安装失败'
    if (packageFile) await window.api.plugins.cleanupDownload(packageFile).catch(() => undefined)
  } finally {
    indexInstallBusy.value = ''
  }
}
/** 运行结果展示：字符串直出，其余 JSON 截断，避免把整块返回值塞进提示行 */
function formatRunResult(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return text.length > 200 ? text.slice(0, 200) + '…' : text
}

/**
 * 「运行一次」：给无 UI 的第三方插件一个手动触发入口（约定 registerIpc('run', ...)）。
 * 已安装插件都是隔离子进程，方法只能经 plugin:isolated:invoke 调；`plugin:<id>:<method>`
 * 是官方 builtin 插件的 in-process 通道，隔离子进程没有宿主侧 handler。
 *
 * 必须用 invokeIsolatedEnvelope 拿原始信封：contextIsolation 下 contextBridge 跨桥只保留
 * Error 的 message/name，preload 抛出的自定义 e.code 会丢（electron#25596），
 * 按 e.code 分支在真实渲染进程里是死代码。
 */
function askRowConfirm(title: string, message: string, text: string, action: () => Promise<void>): void {
  rowConfirmTitle.value = title
  rowConfirmMessage.value = message
  rowConfirmText.value = text
  rowConfirmAction = action
  rowConfirmVisible.value = true
}

async function confirmRowAction(): Promise<void> {
  rowConfirmVisible.value = false
  const action = rowConfirmAction
  rowConfirmAction = null
  if (action) await action()
}

async function toggleInstalledPermission(item: Record<string, unknown>): Promise<void> {
  const id = String(item.id)
  installError.value = ''
  installNotice.value = ''
  try {
    if (permissionMap.value[id]?.granted) {
      await window.api.plugins.revokePermissions(id)
      installNotice.value = '已撤销权限：插件仍可运行，但宿主服务调用会被拒绝。'
    } else {
      await window.api.plugins.grantPermissions(id)
      installNotice.value = '已授权：插件现在可以调用 manifest 声明的宿主服务。'
    }
    await loadPermissions()
  } catch (e) {
    installError.value = (e as Error)?.message ?? '权限操作失败'
  }
}

function askRollback(item: Record<string, unknown>): void {
  const id = String(item.id)
  const name = String(item.name || item.id)
  askRowConfirm('回滚插件', `回滚「${name}」到上一版本？回滚会恢复上一版本数据快照，并重置插件页面信任。`, '回滚', async () => {
    installError.value = ''
    try {
      await window.api.plugins.rollback(id)
      installNotice.value = `「${name}」已回滚到上一版本。`
      await Promise.all([loadInstalled(), loadIsolated()])
    } catch (e) {
      installError.value = (e as Error)?.message ?? '回滚失败'
    }
  })
}

function askUninstall(item: Record<string, unknown>): void {
  const id = String(item.id)
  const name = String(item.name || item.id)
  askRowConfirm('卸载插件', `卸载「${name}」并保留插件数据？卸载会停止插件并移除安装记录；数据可以在重新安装后恢复。`, '卸载', async () => {
    installError.value = ''
    try {
      await window.api.plugins.uninstall(id, true)
      installNotice.value = `「${name}」已卸载，数据保留。`
      await Promise.all([loadInstalled(), loadIsolated(), loadPermissions()])
    } catch (e) {
      installError.value = (e as Error)?.message ?? '卸载失败'
    }
  })
}

async function runOnce(item: Record<string, unknown>): Promise<void> {
  const id = String(item.id)
  installNotice.value = ''
  installError.value = ''
  // 未授权时直接给可见提示；不要让用户点了按钮只看到“没反应”
  if (!permissionMap.value[id]?.granted) {
    installError.value = '未授权：请先在表格里点「授权」，再运行；审批阀门和插件权限 broker 不会替插件自动放行。'
    return
  }
  runBusy.value = id
  try {
    const res = await window.api.plugins.invokeIsolatedEnvelope(id, 'run')
    if (res.ok) {
      installNotice.value = `「${String(item.name || item.id)}」运行结果：${formatRunResult(res.data)}`
    } else if (res.error?.code === 'PLUGIN_NOT_FOUND') {
      // PLUGIN_NOT_FOUND = 插件没有注册 run 方法
      installError.value = 'PLUGIN_NOT_FOUND：该插件未提供 run 方法'
    } else if (res.error?.code === 'PLUGIN_TIMEOUT') {
      // 插件进程可能仍在跑，结果稍后会落库；不把它渲染成“彻底失败”
      installError.value = '调用超时：插件可能仍在后台生成，稍后刷新历史查看结果；不要连续重复运行。'
    } else if ((res.error?.details as { reason?: string } | undefined)?.reason === 'run-in-flight') {
      installError.value = '上一次生成仍在进行，请等它结束后再试。'
    } else {
      installError.value = res.error?.code
        ? `${res.error.code}：${res.error.message ?? '运行失败'}`
        : res.error?.message ?? '运行失败'
    }
  } catch (e) {
    // IPC 通道本身失败（主进程异常等）仍兜底；不依赖跨桥后会丢的自定义错误属性
    installError.value = (e as Error)?.message ?? '运行失败'
  } finally {
    runBusy.value = ''
  }
}

/**
 * 「启动/重试」：保存配置重启失败、或 supervisor 熔断后，隔离进程会停在 stopped；
 * 之前只能重启 App 才能恢复，这里给一个宿主侧恢复入口（走 plugin:isolated:start）。
 */
async function startInstalled(item: Record<string, unknown>): Promise<void> {
  const id = String(item.id)
  installNotice.value = ''
  installError.value = ''
  startBusy.value = id
  try {
    // 原始信封：contextBridge 会丢 Error 自定义属性，不能依赖跨桥后的错误属性
    const res = await window.api.plugins.startInstalledEnvelope(id)
    if (!res.ok) {
      const code = res.error?.code
      installError.value = code
        ? `${code}：${res.error.message ?? '启动失败'}`
        : res.error?.message ?? '启动失败'
      // 启动失败也要刷新：否则「运行失败/已停止」徽标停留在旧状态，只能手刷。
      await Promise.all([loadInstalled(), loadIsolated()]).catch(() => undefined)
      return
    }
    await Promise.all([loadInstalled(), loadIsolated()])
    installNotice.value = `「${String(item.name || item.id)}」已启动`
  } catch (e) {
    installError.value = (e as Error)?.message ?? '启动失败'
  } finally {
    startBusy.value = ''
  }
}
const pendingPackage = ref('')
const installUrl = ref('')
/** pendingPackage 是否来自 URL 预览下载（只有这种才允许 cleanupDownload） */
const pendingFromUrl = ref(false)
const pendingInspect = ref<{
  id: string
  version: string
  apiVersion?: number
  deprecation?: string
  trust: string
  fingerprint: string
  tofu: 'new' | 'known'
  packageSha256: string
  permissionSummary?: {
    items: Array<{ key: string; label: string; detail: string; risk: 'medium' | 'high' }>
    riskLevel: 'none' | 'medium' | 'high'
  }
  permissionDiff?: {
    added: Array<{ key: string; label: string; detail: string }>
    removed: Array<{ key: string; label: string; detail: string }>
    requiresReconfirm: boolean
  }
} | null>(null)
const selfTrust = ref(false)
const installBusy = ref(false)

const installNotice = ref('')
const installError = ref('')
const diagnostics = ref<{ installed: number; backups: number; auditLines: number } | null>(null)
const busy = ref('')
const confirmVisible = ref(false)
const confirmMessage = ref('')
const rowConfirmVisible = ref(false)
const rowConfirmTitle = ref('确认操作')
const rowConfirmText = ref('确认')
const rowConfirmMessage = ref('')
let rowConfirmAction: (() => Promise<void>) | null = null
let pendingDisable: PluginStatus | null = null
let unsubscribe: (() => void) | null = null
let disposed = false

const list = computed(() => sortForDisplay(plugins.value))

// ── 宿主模块：大肥鱼（内置在宿主里，不参与插件装卸；复用 character:* 通道） ──
const CHARACTER_CHECKS = [
  { key: 'agentReady', label: 'agent 配置' },
  { key: 'gatewayReady', label: '网关' },
  { key: 'obsidianReady', label: 'Obsidian' },
  { key: 'qqReady', label: '外部渠道' },
  { key: 'ttsReady', label: 'TTS' },
  { key: 'memorySearchReady', label: '记忆检索' }
] as const

const characterStatus = ref<CharacterStatus | null>(null)
const characterBusy = ref(false)
const characterError = ref('')
const characterNotice = ref('')
const characterConfirmVisible = ref(false)
const router = useRouter()
const characterEnabled = computed(() => Boolean(characterStatus.value?.enabled))
const characterStateLabel = computed(() => {
  if (!characterStatus.value) return '状态未知'
  return characterStatus.value.enabled ? '已启用' : '未启用'
})
const characterReadyCount = computed(() => {
  const status = characterStatus.value as Record<string, unknown> | null
  if (!status) return 0
  return CHARACTER_CHECKS.filter((check) => Boolean(status[check.key])).length
})

async function loadCharacter(): Promise<void> {
  try {
    characterStatus.value = await window.api.character.status()
    characterError.value = ''
  } catch (e) {
    characterError.value = `读取大肥鱼状态失败：${e instanceof Error ? e.message : String(e)}`
  }
}

async function toggleCharacter(): Promise<void> {
  if (characterBusy.value) return
  if (!characterEnabled.value) {
    await applyCharacterToggle(true)
    return
  }
  // 停用会停掉她的后台主动消息 / 日记任务：破坏性操作走宿主统一的 ConfirmDialog
  characterConfirmVisible.value = true
}

function cancelDisableCharacter(): void {
  characterConfirmVisible.value = false
}

async function confirmDisableCharacter(): Promise<void> {
  characterConfirmVisible.value = false
  await applyCharacterToggle(false)
}

async function applyCharacterToggle(next: boolean): Promise<void> {
  if (characterBusy.value) return
  characterBusy.value = true
  characterError.value = ''
  characterNotice.value = ''
  try {
    await window.api.character.settings.set({ enabled: next } as never)
    await loadCharacter()
    if (!characterStatus.value) {
      characterNotice.value = '已提交，但读取状态失败，请点「刷新」确认'
      return
    }
    characterNotice.value = next ? '已启用；建议点「一键初始化」补齐配置' : '已停用（数据保留）'
  } catch (e) {
    characterError.value = `操作失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    characterBusy.value = false
  }
}

// ── C8：第三方插件总开关（kill switch） ──────────────────────────────────────
const killSwitch = ref<{ enabled: boolean; enabledAt?: string; reason?: string }>({ enabled: false })
const killSwitchBusy = ref(false)
const killSwitchError = ref('')
const killSwitchNotice = ref('')
const killSwitchConfirmVisible = ref(false)
const safeMode = ref(false)
const safeModeBusy = ref(false)
const safeModeError = ref('')
const safeModeNotice = ref('')
const safeModeConfirmVisible = ref(false)

async function loadKillSwitch(): Promise<void> {
  try {
    const data = await window.api.plugins.killSwitch()
    killSwitch.value = data.state
    safeMode.value = data.safeMode === true
  } catch (e) {
    killSwitchError.value = `读取总开关失败：${e instanceof Error ? e.message : String(e)}`
    safeModeError.value = `读取安全模式失败：${e instanceof Error ? e.message : String(e)}`
  }
}

async function toggleKillSwitch(): Promise<void> {
  if (killSwitchBusy.value) return
  if (!killSwitch.value.enabled) {
    // 开启会立即停掉运行中的第三方插件：破坏性操作走 ConfirmDialog
    killSwitchConfirmVisible.value = true
    return
  }
  await applyKillSwitch(false)
}

async function confirmEnableKillSwitch(): Promise<void> {
  killSwitchConfirmVisible.value = false
  await applyKillSwitch(true, '插件管理页手动开启')
}

async function applyKillSwitch(enabled: boolean, reason?: string): Promise<void> {
  if (killSwitchBusy.value) return
  killSwitchBusy.value = true
  killSwitchError.value = ''
  killSwitchNotice.value = ''
  try {
    const data = await window.api.plugins.setKillSwitch(enabled, reason)
    killSwitch.value = data.state
    await reload()
    killSwitchNotice.value = enabled
      ? '已开启：第三方插件已停用，安装/启动会被拒绝'
      : '已关闭：第三方插件可重新启用'
  } catch (e) {
    killSwitchError.value = `操作失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    killSwitchBusy.value = false
  }
}


async function toggleSafeMode(): Promise<void> {
  if (safeModeBusy.value) return
  if (!safeMode.value) {
    safeModeConfirmVisible.value = true
    return
  }
  await applySafeMode(false)
}

async function confirmEnableSafeMode(): Promise<void> {
  safeModeConfirmVisible.value = false
  await applySafeMode(true, '插件管理页手动开启安全模式')
}

async function applySafeMode(enabled: boolean, reason?: string): Promise<void> {
  if (safeModeBusy.value) return
  safeModeBusy.value = true
  safeModeError.value = ''
  safeModeNotice.value = ''
  try {
    const data = await window.api.plugins.setSafeMode(enabled, reason)
    safeMode.value = data.safeMode === true
    await reload()
    safeModeNotice.value = enabled
      ? '已开启：第三方插件安装/更新/启动会被拒绝，重启后仍生效'
      : '已关闭：第三方插件恢复可用'
  } catch (e) {
    safeModeError.value = `操作失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    safeModeBusy.value = false
  }
}

/** 打开角色页：懒加载失败要反馈，不能静默「启用成功但没页面」 */
function openCharacterPage(): void {
  void router.push('/character').catch((e: unknown) => {
    characterError.value = `页面打开失败：${e instanceof Error ? e.message : String(e)}`
  })
}

/** 停用状态下不做「静默打开」：先启用再进页面，语义与侧栏隐藏保持一致 */
async function enableAndOpen(): Promise<void> {
  if (characterBusy.value) return
  if (characterEnabled.value) {
    openCharacterPage()
    return
  }
  characterBusy.value = true
  characterError.value = ''
  try {
    await window.api.character.settings.set({ enabled: true } as never)
    await loadCharacter()
    if (characterStatus.value?.enabled) {
      openCharacterPage()
    } else {
      characterNotice.value = '未能确认启用状态，请点「刷新」后再试'
    }
  } catch (e) {
    characterError.value = `启用失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    characterBusy.value = false
  }
}

async function initCharacter(): Promise<void> {
  characterBusy.value = true
  characterError.value = ''
  characterNotice.value = ''
  try {
    const report = await window.api.character.bootstrap.run()
    const failed = report.steps.filter((step) => !step.ok).length
    characterNotice.value = report.ok
      ? '初始化完成'
      : `初始化有 ${failed} 项未通过，去「大肥鱼」页查看并去配置`
    await loadCharacter()
  } catch (e) {
    characterError.value = `初始化失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    characterBusy.value = false
  }
}

/** 清单级失败不能靠「启用」复活，按钮直接禁用；运行时失败允许重试 */
function enableBlocked(status: PluginStatus): boolean {
  return !status.enabled && status.error?.stage === 'manifest'
}

/**
 * 可手动「重试加载」的失败：启用 + 运行时失败（5.0）。
 * 清单级失败（stage=manifest）要重新构建，重试没有意义（enableBlocked 已挡住启用按钮）。
 */
function failedRetryable(status: PluginStatus): boolean {
  return status.enabled && status.state === 'failed' && status.error?.stage !== 'manifest'
}

/**
 * 重试「启用但加载失败」的插件。
 *
 * 原实现只能先停用再启用；环境初始化（便携 Node 就位）后仍 failed 的插件没有任何重试入口。
 * 主进程 plugin:retryFailed 会先清插件库缓存再重新激活，返回最新全量状态。
 */
async function retryFailedPlugins(preparing?: string): Promise<void> {
  retryBusy.value = true
  retryNotice.value = preparing ?? ''
  try {
    plugins.value = normalizeListPayload(await window.api.plugins.retryFailed())
    const stillFailed = plugins.value.filter(failedRetryable)
    retryNotice.value = stillFailed.length
      ? `已重试加载，仍有 ${stillFailed.length} 个插件失败：${stillFailed.map((p) => p.id).join('、')}`
      : ''
  } catch (e) {
    loadError.value = `重试加载失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    retryBusy.value = false
  }
}

function retryFailedOne(status: PluginStatus): void {
  if (retryBusy.value || busy.value) return
  // 主进程 API 一次重试所有 failed 插件（不区分单卡），提示语不能写成只重试这一张
  void retryFailedPlugins(`正在重试加载失败插件（含「${status.name}」）…`)
}

function buttonText(status: PluginStatus): string {
  if (status.enabled) return '停用'
  return status.state === 'failed' ? '重试启用' : '启用'
}

function normalizeContributions(raw: unknown): typeof contributions.value {
  const empty = { settings: [], commands: [] }
  if (!raw || typeof raw !== 'object') return empty
  const value = raw as { settings?: unknown; commands?: unknown }
  const settings = Array.isArray(value.settings)
    ? value.settings.filter(
        (item): item is { pluginId: string; pluginName: string; path: string } =>
          Boolean(item) && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
      )
    : []
  const commands = Array.isArray(value.commands)
    ? value.commands.filter(
        (item): item is { pluginId: string; pluginName: string; command: string } =>
          Boolean(item) && typeof item === 'object' && typeof (item as { command?: unknown }).command === 'string'
      )
    : []
  return { settings, commands }
}

async function loadContributions(): Promise<void> {
  try {
    contributions.value = normalizeContributions(await window.api.plugins.contributions())
  } catch {
    contributions.value = { settings: [], commands: [] }
  }
}

function openPluginSettings(path: string): void {
  settingsNotice.value = ''
  // vue-router 对未匹配路径不会 reject（只会 matched=0），必须显式 resolve 检查，
  // 否则插件 failed/停用后点旧入口会留下空白内容区。
  if (router.resolve(path).matched.length === 0) {
    settingsNotice.value = `设置页 ${path} 当前未安装（插件未激活或路由已卸载）`
    return
  }
  void router.push(path).catch(() => {
    settingsNotice.value = `打开设置页 ${path} 失败`
  })
}

async function reload(): Promise<void> {
  loading.value = true
  loadError.value = ''
  retryNotice.value = ''
  try {
    plugins.value = normalizeListPayload(await window.api.plugins.list())
  } catch (e) {
    loadError.value = `读取插件列表失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    loading.value = false
  }
  // 5.0：存在「启用但加载失败」的插件时，刷新顺手重试一次激活。
  // 典型场景：启动时便携 Node 未就绪导致 work/marketing failed，完成环境初始化后
  // 旧实现只能重启 App；现在刷新即可恢复（env 任务成功后主进程也会自动重试）。
  if (!loadError.value && plugins.value.some(failedRetryable)) {
    await retryFailedPlugins()
  }
  // 「刷新」同时重载隔离插件状态：总开关切换后进程会被停，不能只刷新内置插件列表
  await loadIsolated()
  await loadContributions()
  // 「刷新」同时重载角色状态：初始化慢/刚失败时卡片不能变成永久「状态未知」死路
  await loadCharacter()
}

async function loadPermissions(): Promise<void> {
  try {
    const rows = await window.api.plugins.permissions()
    const next: Record<string, { granted: boolean; requested: unknown }> = {}
    for (const row of rows) {
      if (row.requested) next[row.id] = { granted: row.granted, requested: row.requested }
    }
    permissionMap.value = next
  } catch {
    // 权限读取失败不影响插件列表；默认不展示权限区
    permissionMap.value = {}
  }
}

async function loadDevMode(): Promise<void> {
  try {
    devMode.value = await window.api.plugins.devMode()
  } catch {
    devMode.value = null
  }
}

async function loadIsolated(): Promise<void> {
  try {
    isolatedPlugins.value = await window.api.plugins.isolatedStatuses()
  } catch {
    isolatedPlugins.value = []
  }
}

async function loadInstalled(): Promise<void> {
  try {
    installed.value = (await window.api.plugins.installed()) as {
      schema: 1
      plugins: Record<string, Record<string, unknown>>
    }
    // 更新/回滚/卸载会把 uiTrust 重置或删记录；已打开的插件页面必须立刻卸载
  } catch {
    installed.value = { schema: 1, plugins: {} }
  }
}

async function pickInstall(): Promise<void> {
  if (installBusy.value) return
  installError.value = ''
  installNotice.value = ''
  // 重选/取消时必须把旧待装包一起清掉：否则 pendingPackage 还在、pendingInspect 已清，
  // 确认按钮会绕过 TOFU（自签）或装到没验签的旧包（官方）。
  cancelPick()
  installBusy.value = true
  try {
    const file = await window.api.plugins.pickPackage()
    // 取消是正常路径：IPC 回 {ok:true,data:null}，不弹错误
    if (!file) return
    pendingFromUrl.value = false
    // 先验签再看安装：自签包必须先把指纹摆到界面上，勾选确认才叫「明确确认」（TOFU）
    pendingInspect.value = await window.api.plugins.inspectPackage(file)
    pendingPackage.value = file
  } catch (e) {
    installError.value = (e as Error)?.message ?? '选择安装包失败'
  } finally {
    installBusy.value = false
  }
}

function cancelPick(): void {
  const file = pendingPackage.value
  const fromUrl = pendingFromUrl.value
  pendingPackage.value = ''
  pendingInspect.value = null
  selfTrust.value = false
  pendingFromUrl.value = false
  // 只有 URL 预览下载到 plugin-downloads 的临时包才允许清理；本地选择的包
  // 不在下载目录，cleanupDownload 会返回 VALIDATION_ERROR（曾误报安装失败）。
  if (file && fromUrl) void window.api.plugins.cleanupDownload(file).catch(() => undefined)
}

async function previewFromUrl(): Promise<void> {
  if (installBusy.value) return
  const url = installUrl.value.trim()
  if (!url) return
  // 换包必须重置 TOFU 勾选：否则上一包勾过「信任自签」，换到另一密钥的新自签包会被直接放行
  cancelPick()
  installBusy.value = true
  installError.value = ''
  installNotice.value = ''
  try {
    const inspect = await window.api.plugins.inspectUrl(url)
    pendingInspect.value = inspect
    pendingPackage.value = inspect.packageFile
    pendingFromUrl.value = true
    installNotice.value = '已下载并通过验签，请确认权限后安装。'
  } catch (e) {
    installError.value = (e as Error)?.message ?? 'URL 预览失败'
  } finally {
    installBusy.value = false
  }
}

async function confirmInstall(): Promise<void> {
  if (installBusy.value) return
  // 两个状态必须同时存在：pendingInspect 缺失说明这包没验签（重选/取消清过），宁可不装
  if (!pendingPackage.value || !pendingInspect.value) return
  const inspect = pendingInspect.value
  const needTrust = inspect.trust === 'self' && inspect.tofu === 'new'
  if (needTrust && !selfTrust.value) {
    installError.value = '自签包需先勾选确认信任该密钥（TOFU）'
    return
  }
  if (inspect.permissionDiff?.requiresReconfirm) {
    installError.value = '新版本扩大了权限，安装器会拒绝；请先卸载旧版本再安装'
    return
  }
  installBusy.value = true
  installError.value = ''
  installNotice.value = ''
  try {
    const result = (await window.api.plugins.install(pendingPackage.value, {
      allowSelfSigned: inspect.trust === 'self' && (inspect.tofu === 'known' || selfTrust.value),
      tofuFingerprint: inspect.fingerprint,
      expectedSha256: inspect.packageSha256
    })) as { started?: boolean; warning?: string }
    cancelPick()
    installNotice.value = result?.started === false
      ? '安装完成，但隔离插件启动失败：' + (result.warning ?? '未知原因')
      : '安装完成；隔离插件已按安装态启动。宿主服务需在下方点「授权」后才生效。'
    await Promise.all([loadInstalled(), loadIsolated(), loadPermissions()])
  } catch (e) {
    installError.value = (e as Error)?.message ?? '安装失败'
  } finally {
    installBusy.value = false
  }
}

async function togglePermission(status: PluginStatus): Promise<void> {
  busy.value = status.id
  try {
    if (permissionMap.value[status.id]?.granted) {
      await window.api.plugins.revokePermissions(status.id)
    } else {
      await window.api.plugins.grantPermissions(status.id)
    }
    await loadPermissions()
  } catch (e) {
    loadError.value = `权限操作失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    busy.value = ''
  }
}

async function applyToggle(status: PluginStatus, enabled: boolean): Promise<void> {
  busy.value = status.id
  try {
    plugins.value = normalizeListPayload(await window.api.plugins.setEnabled(status.id, enabled))
    // 启用/停用会安装/卸载 renderer 路由；contributes 快照必须同步刷新，否则卡片留死链
    await loadContributions()
  } catch (e) {
    loadError.value = `操作失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    busy.value = ''
  }
}

async function toggle(status: PluginStatus): Promise<void> {
  if (!status.enabled) {
    await applyToggle(status, true)
    return
  }
  if (shouldConfirmDisable(status)) {
    pendingDisable = status
    confirmMessage.value = `「${status.name}」正在运行，停用后它的页面会被关闭。确定停用？`
    confirmVisible.value = true
    return
  }
  await applyToggle(status, false)
}

async function confirmDisable(): Promise<void> {
  confirmVisible.value = false
  const target = pendingDisable
  pendingDisable = null
  if (!target) return
  await applyToggle(target, false)
}

function cancelDisable(): void {
  pendingDisable = null
  confirmVisible.value = false
}

onMounted(async () => {
  unsubscribe = window.api.plugins.onChanged((next: PluginStatus[]) => {
    try {
      plugins.value = normalizeListPayload(next)
      void loadContributions()
      // 安全模式/总开关/吊销会改 uiTrust，但不会改 builtin status；必须刷新安装态，
      // 让 PluginDetailDialog 的插件页面因 uiTrust !== allowed 被卸载。
      void loadInstalled()
      if (detailVisible.value) void refreshDetail()
    } catch {
      // 推送不合法就保持现状，等用户手动刷新
    }
  })
  if (disposed) {
    unsubscribe?.()
    unsubscribe = null
    return
  }
  await reload()
  await loadPermissions()
  await loadDevMode()
  await loadInstalled()
  await loadKillSwitch()
  void loadIndex()
  diagnostics.value = await window.api.plugins.diagnostics().catch(() => null)
})

onUnmounted(() => {
  disposed = true
  unsubscribe?.()
  unsubscribe = null
})
</script>

<style scoped>
/* .page-head 布局吃全局类，这里只补本页标题与卡片的间距 */
.page-head {
  margin-bottom: var(--space-4);
}
/* A3a：settings 入口做成文本按钮，保持「设置页」可点但不抢主操作视觉 */
.btn-link {
  background: none;
  border: none;
  padding: 0;
  margin-left: var(--space-1);
  color: var(--accent);
  cursor: pointer;
  font: inherit;
}
.btn-link:hover {
  text-decoration: underline;
}
.plugin-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-4);
  margin-bottom: var(--space-3);
  background: var(--bg-surface);
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.titles {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}
.meta {
  margin: var(--space-2) 0 var(--space-3);
  color: var(--text-muted);
  font-size: var(--text-sm);
}
/* 已安装插件行：元信息 + 按钮行（.btn-row，gap 8）+ 配置表单，不再把按钮塞进文本流 */
.installed-item {
  margin: var(--space-2) 0 var(--space-3);
}
.index-list {
  list-style: none;
  padding: 0;
  margin: var(--space-2) 0 var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.index-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.index-body {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.installed-meta {
  margin: 0 0 var(--space-2);
}
.config-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
/* 重试加载提示用正文色：失败仍在时用户要能注意到（不像普通 meta 那样淡化） */
.retry-notice {
  color: var(--text-primary);
}
/* C8 总开关：开启中是「异常状态」，用 danger 色提示；操作失败同样显式提示 */
.kill-switch-on {
  color: var(--danger);
  font-weight: 600;
}
.kill-switch-error {
  color: var(--danger);
}
/* 状态徽标与全局 .badge 同构；保留 state-* 动态类名（取值来自插件生命周期），色值吃语义 token */
.state {
  font-size: var(--text-xs);
  padding: 2px var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--info-muted);
  color: var(--info);
}
.state-failed {
  background: var(--danger-muted);
  color: var(--danger);
}
.state-activated {
  background: var(--success-muted);
  color: var(--success);
}
.error-line {
  color: var(--danger);
  font-size: var(--text-sm);
  margin: 0 0 var(--space-3);
}
.error-banner {
  color: var(--danger);
  margin-bottom: var(--space-3);
}
.dev-banner {
  color: var(--warning, var(--danger));
  margin-bottom: var(--space-3);
}
.empty {
  color: var(--text-muted);
  padding: var(--space-6) 0;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  /* 按钮行与上方正文至少隔 12px（§3.1 按钮行与间距） */
  margin-top: var(--space-3);
}
.section-title {
  margin: var(--space-4) 0 var(--space-3);
  font-size: var(--text-md);
  color: var(--text-muted);
  font-weight: 600;
}
.host-module-card {
  border-style: dashed;
}
/* 安装前能力清单：让用户在点「确认安装」之前看到能读什么/能否联网 */
.perm-panel {
  width: 100%;
  margin-top: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
}
.perm-list {
  margin: var(--space-1) 0 0;
  padding-left: var(--space-4);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.perm-list li {
  margin-bottom: 2px;
}
.perm-risk {
  margin-left: var(--space-1);
  padding: 0 4px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
}
.risk-high {
  color: var(--danger);
  background: var(--danger-muted);
}
.risk-medium {
  color: var(--warning);
  background: var(--warning-muted);
}
.perm-warn {
  color: var(--warning);
}
.pc-perm {
  margin-left: var(--space-2);
  color: var(--text-muted);
}
.url-input {
  min-width: 260px;
}

/* A：插件页面弹窗。页面本体在 Shadow DOM 里，不继承这些样式。 */
.plugin-page-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--overlay-dim);
}
.plugin-page-dialog {
  width: min(920px, 94vw);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
}
.plugin-page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.plugin-page-dialog :deep(.plugin-page-host) {
  overflow: auto;
  padding: 16px;
}

/* 第三方插件表格：信息扫读 + 操作集中到「查看」 */
.plugin-table-wrap {
  overflow-x: auto;
  margin-top: var(--space-2);
}
.plugin-table {
  width: 100%;
  min-width: 980px;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
  font-size: var(--text-sm);
}
/* 操作列固定在右侧；左侧信息列横向滚动时按钮始终可见 */
.plugin-table th:last-child,
.plugin-table td:last-child {
  position: sticky;
  right: 0;
  z-index: 1;
  width: 150px;
  min-width: 150px;
  overflow: visible;
  /* sticky 单元格必须有实色背景；用 color-mix 半透明 token 会让左侧文字透出来 */
  background: var(--bg-elevated);
  border-left: 1px solid var(--border);
  box-shadow: -8px 0 8px -8px var(--border);
}
.plugin-table tr:hover td:last-child {
  background: var(--bg-elevated);
}
.plugin-table .col-state { width: 82px; }
.plugin-table .col-version { width: 62px; }
.plugin-table .col-sign { width: 104px; }
.plugin-table .col-perm { width: 96px; }
.plugin-table .col-time { width: 150px; }
.plugin-table .col-plugin { width: auto; }
.plugin-table td { overflow: hidden; text-overflow: ellipsis; }
.plugin-table th,
.plugin-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}
.plugin-table th {
  color: var(--text-secondary);
  font-weight: 500;
  text-align: center;
  white-space: nowrap;
}
.plugin-table tr:hover td {
  background: var(--surface-1);
}
.plugin-table .mono {
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.plugin-table .plugin-desc {
  margin-top: 2px;
  color: var(--text-secondary);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.table-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: nowrap;
  white-space: nowrap;
}
.table-link {
  color: var(--info);
  text-decoration: none;
  cursor: pointer;
}
.table-link:hover {
  color: var(--info-hover);
  text-decoration: underline;
}
.table-link.disabled {
  opacity: 0.5;
  pointer-events: none;
}
.table-sep {
  color: var(--border);
}
.more-popover {
  position: fixed;
  z-index: 2200;
  display: flex;
  flex-direction: column;
  min-width: 150px;
  padding: var(--space-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  box-shadow: var(--shadow);
}
.more-popover-item {
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  color: var(--text-primary);
  text-decoration: none;
  cursor: pointer;
}
.more-popover-item:hover {
  background: var(--surface-1);
}
.more-popover-item.danger {
  color: var(--danger);
}
.more-popover-item.disabled {
  opacity: 0.45;
  pointer-events: none;
}
.more-actions {
  position: relative;
}
.more-menu {
  display: none;
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 5;
  min-width: 130px;
  padding: var(--space-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  box-shadow: var(--shadow);
  flex-direction: column;
  gap: 2px;
}
.more-actions:hover .more-menu,
.more-actions:focus-within .more-menu {
  display: flex;
}
.more-item {
  border: 0;
  border-radius: var(--radius-xs);
  padding: 6px 8px;
  text-align: left;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  font: inherit;
}
.more-item:hover {
  background: var(--surface-1);
}
.more-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.more-item.danger,
.more-item.btn-danger {
  color: var(--danger);
  background: transparent;
  border-color: transparent;
}
.more-item.btn-danger:hover {
  background: var(--surface-1);
}
.plugin-state {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  color: var(--text-secondary);
}
.plugin-state::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-muted);
}
.plugin-state.is-on::before {
  background: var(--success);
}
.plugin-state.is-bad::before {
  background: var(--danger);
}
</style>
