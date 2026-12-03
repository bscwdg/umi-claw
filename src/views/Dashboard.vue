<template>
  <div class="page-container dashboard">
    <!-- Header -->
    <div class="page-header">
      <div>
        <h1>控制台</h1>
        <p class="text-muted text-sm" style="margin-top:4px">管理 OpenClaw 服务状态</p>
      </div>
      <div class="flex gap-2">
        <!-- 必须等 ready（/health 200）才可打开：running 只代表进程已 spawn，网页此时还打不开 -->
        <button
          class="btn"
          @click="openWeb"
          :disabled="!clawStore.ready"
          :title="clawStore.starting ? '网关正在启动，就绪后即可打开' : '打开 OpenClaw Web 界面'"
        >
          {{ clawStore.starting ? `🌐 启动中 ${clawStore.startingSeconds}s…` : '🌐 打开 Web 界面' }}
        </button>
      </div>
    </div>

    <!-- Status Card -->
    <div class="status-card" :class="{ running: clawStore.running }">
      <div class="status-main">
        <div class="status-icon">{{ clawStore.ready ? '🟢' : (clawStore.starting || clawStore.maintenance ? '🟡' : '🔴') }}</div>
        <div class="status-info">
          <div class="status-title">
            <template v-if="clawStore.starting">OpenClaw 启动中（已等 {{ clawStore.startingSeconds }}s）</template>
            <template v-else-if="clawStore.ready">OpenClaw 运行中</template>
            <template v-else-if="clawStore.maintenance">OpenClaw 修复中</template>
            <template v-else>OpenClaw 已停止</template>
          </div>
          <div class="status-sub text-muted text-sm">
            <template v-if="clawStore.starting">
              当前阶段：<b>{{ clawStore.phaseLabel }}</b>（已等 {{ clawStore.startingSeconds }}s）
              <span v-if="clawStore.phase === 'loading'">
                · 正在物化/加载渠道插件，首次启动或升级后可能需要数分钟（详见下方日志）
              </span>
              <span v-if="clawStore.phase === 'preparing'">
                · 正在清理残留 / 同步配置 / 检查插件，请稍候
              </span>
              <span v-if="clawStore.etaRemainingSeconds !== undefined" class="text-muted">
                · 预计还需约 {{ clawStore.etaRemainingSeconds >= 60 ? Math.ceil(clawStore.etaRemainingSeconds / 60) + ' 分钟' : clawStore.etaRemainingSeconds + ' 秒' }}
              </span>
            </template>
            <template v-else-if="clawStore.ready">
              PID: {{ clawStore.pid }} · 端口: {{ clawStore.port }} · 运行时长: {{ clawStore.uptime || '--' }}
              <span v-if="clawStore.startupMs"> · 本次启动耗时 {{ Math.round(clawStore.startupMs / 1000) }}s</span>
            </template>
            <template v-else-if="clawStore.maintenance">
              正在修复配置 / 迁移数据库（doctor --fix，可能需要数分钟）… 请稍候，网关修复完成会自动启动
            </template>
            <template v-else>
              服务未运行，点击「启动」开始使用
            </template>
          </div>
        </div>
      </div>

      <div class="status-actions flex flex-wrap gap-2">
        <button
        v-if="!clawStore.running"
        class="btn btn-success btn-lg"
        @click="handleStart"
        :disabled="actionLoading"
        >
         {{ pendingAction === 'start' ? '启动中...' : '▶ 启动' }}
      </button>
      <template v-else>
          <button class="btn btn-success btn-lg" @click="handleFetchToken" :disabled="loading">
            {{ loading ? '正在获取...' : '获取 Token(网关令牌)' }}
          </button>
          <button class="btn btn-danger btn-lg" @click="handleStop" :disabled="actionLoading">
            {{ pendingAction === 'stop' ? '停止中...' : '⏹ 停止' }}
          </button>
          <button class="btn btn-lg" @click="handleRestart" :disabled="actionLoading || clawStore.starting">
            {{ pendingAction === 'restart' ? '重启中…' : '🔄 重启' }}
          </button>
        </template>
      </div>
    </div>

    <!-- Error Message -->
    <div v-if="errorMsg" class="alert alert-danger">
      ⚠️ {{ errorMsg }}
    </div>

    <!-- 营销摘要由 plugins/marketing 的插槽贡献：停用营销后整块消失（D4 / Phase 4 收口） -->
    <template v-for="(slotComp, slotIndex) in pluginSlots['dashboard.marketing'] ?? []" :key="'mkt-' + (slotComp?.name || slotComp?.__name || slotIndex)">
      <component :is="slotComp" />
    </template>

    <!-- Stats Grid -->
    <div class="grid-4">
      <div class="stat-card card">
        <div class="stat-icon">🤖</div>
        <div class="stat-value">{{ activeProviderName }}</div>
        <div class="stat-label text-muted text-sm">当前模型</div>
      </div>
      <div class="stat-card card">
        <div class="stat-icon">🧩</div>
        <div class="stat-value">{{ skillCount }}</div>
        <div class="stat-label text-muted text-sm">已安装技能</div>
      </div>
      <div class="stat-card card">
        <div class="stat-icon">🔌</div>
        <div class="stat-value">:{{ clawStore.port }}</div>
        <div class="stat-label text-muted text-sm">服务端口</div>
      </div>
      <div class="stat-card card" style="cursor:pointer" @click="router.push('/logs')">
        <div class="stat-icon">📋</div>
        <div class="stat-value">{{ clawStore.logs.length }}</div>
        <div class="stat-label text-muted text-sm">日志条数 →</div>
      </div>
    </div>

    <!-- Phase 2.5：模型用量（按会话累计）卡片，置于「最新日志」上方；ready 门禁由 clawStore 驱动，未就绪不发 CLI -->
    <SessionUsageCard :gateway-ready="clawStore.ready" />

    <!-- Recent Logs Preview -->
    <div class="card" style="margin-top:24px">
      <div class="flex items-center justify-between" style="margin-bottom:12px">
        <h3>最新日志</h3>
        <button class="btn btn-sm" @click="router.push('/logs')">查看全部</button>
      </div>
      <div class="log-preview" ref="logPreviewRef">
        <div
          v-for="(entry, i) in recentLogs"
          :key="i"
          class="log-line"
          :class="entry.type"
        >
          <span class="log-time">{{ formatTime(entry.time) }}</span>
          <span class="log-text">{{ entry.line }}</span>
        </div>
        <div v-if="!recentLogs.length" class="text-muted text-sm" style="padding:12px">
          暂无日志
        </div>
      </div>
    </div>

    <!-- Quick Links -->
    <div class="grid-4">
      <a class="quick-link card" @click="openWeb()">
        <span>🌐</span><span>Web 控制台</span>
      </a>
      <a class="quick-link card" @click="router.push('/config')">
        <span>⚙️</span><span>模型配置</span>
      </a>
      <a class="quick-link card" @click="router.push('/skills')">
        <span>🧩</span><span>技能管理</span>
      </a>
      <a class="quick-link card" @click="api.config.openDataDir()">
        <span>📁</span><span>数据目录</span>
      </a>
    </div>
    <!-- Toast -->
    <transition name="slide">
      <div v-if="toast" class="toast-container">
        <div class="toast" :class="toast.type">{{ toast.msg }}</div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useClawStore } from '@/stores/claw'
import { useConfigStore } from '@/stores/config'
import { useToast } from '@/composables/useToast'
import { pluginSlots } from '@/renderer/pluginUi'
import SessionUsageCard from '@/views/components/SessionUsageCard.vue'

const router = useRouter()
const clawStore = useClawStore()
const configStore = useConfigStore()
const api = window.api
const shell = window.api.shell
const loading = ref(false)

/**
 * 当前正在执行的动作。
 * 之前只有一个 actionLoading 布尔值，导致「启动中」时「停止」按钮也显示「停止中…」；
 * 按钮文案必须按动作区分，否则用户看到的状态与真实动作对不上。
 */
const pendingAction = ref<'start' | 'stop' | 'restart' | null>(null)
const actionLoading = computed(() => pendingAction.value !== null)
const errorMsg = ref('')
const skillCount = ref(0)
const logPreviewRef = ref<HTMLDivElement>()
const { toast, showToast } = useToast()

const activeProviderName = computed(() => {
  const p = configStore.config?.providers.find(
    (p) => p.id === configStore.config?.activeProvider
  )
  return p ? p.name : '--'
})

const recentLogs = computed(() => clawStore.logs.slice(-20))

watch(recentLogs, () => {
  nextTick(() => {
    if (logPreviewRef.value) {
      logPreviewRef.value.scrollTop = logPreviewRef.value.scrollHeight
    }
  })
})

async function handleStart() {
  // 先去读取激活的模型api看是否存在不存在则失败
  const activeApi = configStore.config?.providers.find(
    (p) => p.id === configStore.config?.activeProvider
  )?.apiKey
  if(!activeApi){
    errorMsg.value = '启动失败,请先初始化环境并到模型配置配置激活模型的apiKey'
    return
  }
  pendingAction.value = 'start'
  errorMsg.value = ''
  try {
    const result = await clawStore.start()
    if (!result.success) errorMsg.value = result.error || '启动失败'
    else if (result.warning) showToast(result.warning, 'warning')
  } finally {
    pendingAction.value = null
  }
}

async function handleStop() {
  pendingAction.value = 'stop'
  try {
    const result = await clawStore.stop()
    if (!result.success) errorMsg.value = result.error || '停止失败'
  } finally {
    pendingAction.value = null
  }
}

async function handleRestart() {
  pendingAction.value = 'restart'
  errorMsg.value = ''
  try {
    const result = await clawStore.restart()
    if (!result.success) errorMsg.value = result.error || '重启失败'
    else if (result.warning) showToast(result.warning, 'warning')
  } finally {
    pendingAction.value = null
  }
}

function openWeb() {
  // 进程起了 ≠ 端口在监听：未就绪时打开只会看到空白页，这里明确拦住并给提示
  if (!clawStore.ready) {
    showToast(
      clawStore.starting
        ? `网关还在启动中（已等 ${clawStore.startingSeconds}s），就绪后请再点一次`
        : '网关尚未就绪，请先启动服务',
      'warning'
    )
    return
  }
  api.claw.openWeb()
}

// 启动/重启后的长等待在 store 里后台进行：就绪或失败时在这里给用户反馈
watch(
  () => clawStore.ready,
  (isReady) => {
    if (isReady) {
      const secs = clawStore.startupMs ? Math.round(clawStore.startupMs / 1000) : null
      showToast(secs !== null ? `OpenClaw 已就绪（启动耗时 ${secs}s）` : 'OpenClaw 已就绪', 'success')
    }
  }
)

watch(
  () => clawStore.startupError,
  (err) => {
    if (!err) return
    errorMsg.value = err
    showToast(err, 'error')
  }
)
async function handleFetchToken() {
  loading.value = true
  try {
    // 调用 Electron 桥接 API
    const res = await window.api.claw.getToken()
    
    if (res.success && res.token) {
      
      
      // ⚡️ 4. 核心新增：自动将 Token 写入系统剪贴板
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(res.token)
        showToast('Token 自动同步成功，并已直接复制到剪贴板！📋','success')
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = res.token
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
        showToast('Token 自动同步成功，并已复制到剪贴板！📋','success')
      }
      // showToast('Token 自动同步并保存成功！', 'success')
    } else {
      errorMsg.value = `获取失败: ${res.error || '未知错误'}`
    }
  } catch (error: any) {
    errorMsg.value = `通信异常: ${error.message}`
  } finally {
    loading.value = false
  }
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
}



// 加载技能数量：与「技能管理」页同源，统计便携式 skills 目录下扫描到的技能总数
window.api.skills.getInstalledSkills().then((s) => (skillCount.value = s.length))
</script>

<style scoped>
.dashboard { display: flex; flex-direction: column; gap: var(--space-5); width: 100%; }

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
}

/* Status Card
   窄窗布局预算（900×600 最小窗口）：视口 900 − 侧栏 220 − .content 左右 padding 2×24 ≈ 632，
   .status-card 再扣 2×24 padding + 2px 边框 ≈ 582px；运行态三颗 btn-lg 约 380px。
   操作区必须恒定占一行（nowrap + flex-shrink:0），余下宽度交给 .status-main 由正文换行消化；
   用 flex-wrap:wrap 时按钮总宽一超就会整体折到第二行（用户 2026-11 反馈）。 */
.status-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: var(--space-3);
  padding: var(--space-6);
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  transition: all var(--duration-normal);
}
.status-card.running {
  border-color: var(--success-border);
  background: linear-gradient(135deg, var(--success-muted) 0%, var(--bg-surface) 60%);
}
.status-main { display: flex; align-items: center; gap: var(--space-4); flex: 1; min-width: 0; }
.status-info { flex: 1; min-width: 0; }
.status-icon { font-size: var(--text-hero); flex-shrink: 0; }
.status-title { font-size: var(--text-xl); font-weight: 600; }
/* 正文自然换行，不用 nowrap/省略号「藏」溢出：省略号会把「按钮被挤走」的回归藏起来 */
.status-sub { min-width: 0; overflow-wrap: anywhere; }
/* 模板上的全局 .flex-wrap 是单类选择器，scoped 的 .status-actions[data-v] 优先级更高，
   这里显式 nowrap 保证操作区永远一行 */
.status-actions { flex-wrap: nowrap; flex-shrink: 0; }
.status-actions .btn { flex-shrink: 0; white-space: nowrap; }
/* 窄窗（<1100px，项目统一断点）把操作按钮降回默认 md 档而不是折行：
   三颗按钮总宽约 380px → 300px，给左侧状态文案留出可读宽度；尺寸全部走 token */
@media (max-width: 1100px) {
  .status-actions .btn {
    height: var(--control-h-md);
    padding: 0 12px;
    font-size: var(--text-sm);
  }
}

/* 错误提示吃全局 .alert.alert-danger */

/* Stats：网格吃全局 .grid-4（含 1100/720px 断点降级），.stat-card 只补卡片内容布局 */
.stat-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-4);
  text-align: center;
  transition: all var(--duration-fast);
}
.stat-card:hover { border-color: var(--accent); }
.stat-icon { font-size: var(--text-title); }
.stat-value { font-size: var(--text-lg); font-weight: 600; }

/* Log Preview */
.log-preview {
  background: var(--bg-base);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
  height: 160px;
  overflow-y: auto;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.log-line {
  display: flex;
  gap: var(--space-3);
  padding: 3px var(--space-3);
  border-bottom: 1px solid var(--border-muted);
}
.log-line:last-child { border-bottom: none; }
.log-line.stderr .log-text { color: var(--danger); }
.log-line.system .log-text { color: var(--warning); }
.log-time { color: var(--text-muted); flex-shrink: 0; }
.log-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Quick Links：网格吃全局 .grid-4，.quick-link 只补卡片内容布局 */
.quick-link {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4);
  cursor: pointer;
  font-size: var(--text-sm);
  transition: all var(--duration-fast);
  font-weight: 500;
  text-decoration: none;
  color: var(--text-primary);
}
.quick-link:hover {
  border-color: var(--accent);
  background: var(--accent-muted);
}
/* Toast 收编全局 .toast-container/.toast，本页不再自定义 */
</style>