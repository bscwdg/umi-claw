<template>
  <div class="page-container metrics-page">
    <header class="page-head">
      <div>
        <h1>运行指标</h1>
        <p class="text-muted">
          本地埋点：只记录启动/首答/插件安装/模型配置（provider+model，记不到 key）等计数，不上传、不含会话内容与路径；关闭后不再写新事件。
        </p>
      </div>
      <button class="btn" :disabled="loading" @click="load">刷新</button>
    </header>

    <DismissibleAlert v-if="error" type="danger" class="metrics-error" @dismiss="error = ''">{{ error }}</DismissibleAlert>

    <section class="card toggle-card">
      <label class="toggle-row">
        <input type="checkbox" :checked="summary?.enabled" :disabled="saving" @change="toggle" />
        <span>
          <strong>启用本地埋点</strong>
          <span class="text-muted text-sm">关闭后停止写入，已有数据保留；可随时重开。</span>
        </span>
      </label>
    </section>

    <section v-if="summary" class="grid-3 metric-grid">
      <div class="card metric">
        <div class="metric-label">首次启动</div>
        <div class="metric-value">{{ summary.firstLaunchAt ? formatTime(summary.firstLaunchAt) : '—' }}</div>
        <div class="metric-hint">已使用 {{ summary.daysSinceFirst ?? 0 }} 天 · 共 {{ summary.events }} 条事件</div>
      </div>
      <div class="card metric">
        <div class="metric-label">启动次数</div>
        <div class="metric-value">{{ summary.sessions }}</div>
        <div class="metric-hint">{{ summary.distinctDays }} 个自然日启动过</div>
      </div>
      <div class="card metric">
        <div class="metric-label">7 日复启</div>
        <div class="metric-value">{{ summary.returnedAfter7d ? '✅ 是' : '— 未达成' }}</div>
        <div class="metric-hint">口径：首次启动 7 天后是否再次启动</div>
      </div>
      <div class="card metric">
        <div class="metric-label">首次成功对话</div>
        <div class="metric-value">
          {{
            summary.firstChat
              ? summary.firstChat.stream && summary.firstChat.ttftMs != null
                ? `${summary.firstChat.ttftMs} ms（TTFT）`
                : summary.firstChat.totalMs != null
                  ? `${summary.firstChat.totalMs} ms（总时长）`
                  : '—'
              : '—'
          }}
        </div>
        <div class="metric-hint">
          {{
            summary.firstChat
              ? (summary.firstChat.stream ? '流式首 token' : '非流式（无 TTFT）') +
                ' · ' +
                formatTime(summary.firstChat.at)
              : '还没有成功对话记录'
          }}
        </div>
      </div>
      <div class="card metric">
        <div class="metric-label">网关就绪 P50</div>
        <div class="metric-value">{{ summary.gateway ? `${Math.round(summary.gateway.p50Ms)} ms` : '—' }}</div>
        <div class="metric-hint">{{ summary.gateway ? `样本 ${summary.gateway.samples} 次` : '还没有 core-ready 统计样本（旧 /health 样本不计）' }}</div>
      </div>
      <div class="card metric">
        <div class="metric-label">插件安装成功率</div>
        <div class="metric-value">
          {{
            summary.pluginAudit?.successRate != null
              ? `${(summary.pluginAudit.successRate * 100).toFixed(1)}%`
              : '—'
          }}
        </div>
        <div class="metric-hint">
          install/update {{ summary.pluginAudit?.attempts ?? 0 }} 次 · 失败
          {{ summary.pluginAudit?.failed ?? 0 }}
        </div>
      </div>
    </section>

    <section v-if="summary" class="grid-3 metric-grid">
      <div class="card metric">
        <div class="metric-label">最近模型配置（事件窗口）</div>
        <div class="metric-value">
          {{ summary.modelConfigured ? `${summary.modelConfigured.provider} / ${summary.modelConfigured.model}` : '—' }}
        </div>
        <div class="metric-hint">
          {{
            summary.modelConfigured
              ? `${summary.modelConfigured.source} · ${summary.modelConfigured.configured ? '已配 Key' : '未配 Key'} · ${formatTime(summary.modelConfigured.at)}`
              : '还没有模型配置事件（事件日志可关闭/轮转）'
          }}
        </div>
      </div>
    </section>

    <div v-else-if="!loading" class="card empty-card metrics-empty">
      <p class="empty-desc">暂无数据（或埋点已关闭）。</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'

interface Summary {
  enabled: boolean
  firstLaunchAt: string | null
  daysSinceFirst: number | null
  sessions: number
  distinctDays: number
  returnedAfter7d: boolean
  firstChat: { at: string; ttftMs: number | null; totalMs: number | null; stream: boolean } | null
  gateway: { samples: number; p50Ms: number } | null
  modelConfigured: { at: string; provider: string; model: string; source: string; configured: boolean } | null
  pluginInstall: { attempts: number; ok: number; failed: number; successRate: number | null }
  pluginAudit: {
    attempts: number
    ok: number
    failed: number
    successRate: number | null
    byAction: Record<string, number>
  }
  events: number
}

const summary = ref<Summary | null>(null)
const loading = ref(false)
const saving = ref(false)
const error = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    summary.value = (await window.api.telemetry.summary()) as Summary
  } catch (e) {
    error.value = `读取运行指标失败：${(e as Error)?.message ?? String(e)}`
  } finally {
    loading.value = false
  }
}

async function toggle(event: Event) {
  const target = event.target as HTMLInputElement
  const next = target.checked
  saving.value = true
  error.value = ''
  try {
    const saved = await window.api.telemetry.setEnabled(next)
    if (summary.value) summary.value = { ...summary.value, enabled: saved.enabled }
    await load()
  } catch (e) {
    // 只有保存失败才回滚开关；load 失败不回滚（保存已成功）
    target.checked = !next
    error.value = `保存埋点开关失败：${(e as Error)?.message ?? String(e)}`
  } finally {
    saving.value = false
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString()
}

onMounted(load)
</script>

<style scoped>
.toggle-card {
  margin-bottom: var(--space-3);
}
.toggle-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  cursor: pointer;
}
.toggle-row span {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.metric-grid {
  margin-top: var(--space-2);
}
.metric {
  padding: var(--space-3);
}
.metric-label {
  color: var(--text-muted);
  font-size: var(--text-sm);
  margin-bottom: var(--space-1);
}
.metric-value {
  font-size: var(--text-lg);
  font-weight: 600;
}
.metric-hint {
  color: var(--text-muted);
  font-size: var(--text-xs);
  margin-top: var(--space-1);
}
.metrics-error {
  margin: 0;
}
.metrics-empty {
  padding: var(--space-5);
}
</style>
