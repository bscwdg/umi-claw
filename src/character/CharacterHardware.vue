<template>
  <CollapsibleCard title="硬件设备" :default-collapsed="true">
    <div class="hardware-body" @input="dirty = true" @change="dirty = true">
      <p class="hint hardware-line">
        设备桥状态：<strong class="hardware-state">{{ runningLabel }}</strong>
        <template v-if="status">
          · {{ displayHost }}:{{ status.port }}
          · 已连接 {{ status.connections }} 台
        </template>
      </p>
      <p v-if="reasonText" class="hint">{{ reasonText }}</p>
      <p v-if="status && !status.devTokenConfigured" class="hint">
        开发阶段需要宿主设置环境变量 <code>UMI_DEVICE_BRIDGE_DEV_TOKEN</code>；真实配对在后续版本。
      </p>
      <p v-if="status?.envOverride" class="hint">
        宿主启动了 <code>UMI_DEVICE_BRIDGE</code> / <code>UMI_DEVICE_BRIDGE_HOST</code> / <code>UMI_DEVICE_BRIDGE_PORT</code> 环境变量，
        会覆盖这里的开关或监听地址（开发调试用）。
      </p>

      <label class="check-row" :class="{ disabled: !enabled }">
        <input v-model="draft.enabled" type="checkbox" :disabled="!enabled || busy" />
        <span>启用大肥鱼设备桥</span>
      </label>
      <label class="check-row" :class="{ disabled: !enabled }">
        <input v-model="draft.bindLan" type="checkbox" :disabled="!enabled || busy" />
        <span>允许局域网连接（明文 ws，仅开发阶段）</span>
      </label>
      <div class="row">
        <label class="lab">监听端口</label>
        <input
          v-model.number="draft.port"
          class="form-input"
          type="number"
          min="1"
          max="65535"
          :disabled="!enabled || busy"
        />
      </div>
      <p class="hint">
        设备桥是大肥鱼配套硬件的宿主服务；保存后立即按开关启停。ESP32 配对/设备列表和云端中继属于后续阶段。
      </p>
    </div>

    <div class="row actions">
      <button class="btn btn-ghost" type="button" @click="emit('refresh')">刷新状态</button>
      <button
        class="btn btn-primary"
        type="button"
        :disabled="busy || !enabled || !settings"
        @click="save"
      >
        保存硬件设置
      </button>
      <span v-if="dirty" class="hint">有未保存的修改</span>
    </div>
  </CollapsibleCard>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import CollapsibleCard from '@/views/components/CollapsibleCard.vue'
import type { CharacterSettings, CharacterSettingsPatch } from '../../electron/main/character/types'
import type { DeviceBridgeStatus } from '../../electron/main/device/bridgeConfig'

const props = defineProps<{
  settings: CharacterSettings | null
  status: DeviceBridgeStatus | null
  enabled: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  save: [patch: CharacterSettingsPatch]
  refresh: []
}>()

const draft = reactive({ enabled: false, bindLan: false, port: 17321 })
const dirty = ref(false)

function applySettings(): void {
  const d = props.settings?.deviceBridge
  draft.enabled = d?.enabled === true
  draft.bindLan = d?.bindLan === true
  draft.port = Number.isInteger(d?.port) ? Number(d?.port) : 17321
}

watch(
  () => props.settings?.deviceBridge,
  () => {
    if (!dirty.value) applySettings()
  },
  { immediate: true, deep: true }
)

const runningLabel = computed(() => {
  if (!props.status) return '未获取'
  return props.status.running ? '运行中' : '未运行'
})

const displayHost = computed(() => {
  const host = props.status?.host ?? ''
  return host === '0.0.0.0' ? '0.0.0.0（请用电脑局域网 IP 连接）' : host
})

const REASON_TEXT: Record<string, string> = {
  'dev-only': '打包版暂不开放设备桥（仅开发态可用）。',
  disabled: '设备桥未开启。',
  'character-disabled': '大肥鱼未启用，设备桥暂不可用。',
  'dev-token-missing': '开发 token 未设置，设备桥暂不可用。',
  'voice-not-ready': '大肥鱼语音接口未就绪，设备桥暂不可用。',
  error: '设备桥启动失败，请查看宿主日志。'
}
const reasonText = computed(() => {
  const reason = props.status?.reason
  return reason ? (REASON_TEXT[reason] ?? '') : ''
})

function save(): void {
  const raw = Number(draft.port)
  const port = Number.isFinite(raw) && raw >= 1 && raw <= 65535 ? Math.round(raw) : 17321
  emit('save', {
    deviceBridge: {
      enabled: draft.enabled,
      bindLan: draft.bindLan,
      port
    }
  })
}

function markSaved(): void {
  dirty.value = false
  applySettings()
}

defineExpose({ markSaved })
</script>

<style scoped>
.hardware-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.hardware-line {
  margin: 0;
}
.hardware-state {
  font-weight: 600;
}
.hardware-body .check-row,
.hardware-body .row {
  margin-top: 0;
}
</style>
