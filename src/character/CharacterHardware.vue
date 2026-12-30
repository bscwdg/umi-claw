<template>
  <CollapsibleCard title="硬件设备" :default-collapsed="true">
    <div class="hardware-body" @input="dirty = true" @change="dirty = true">
      <p class="hint hardware-line">
        设备桥状态：<strong class="hardware-state">{{ runningLabel }}</strong>
        <template v-if="status">
          <template v-if="addressText">
            · 连接地址：<code class="hardware-address">{{ addressText }}</code>
          </template>
          · 已连接 {{ status.connections }} 台
        </template>
      </p>
      <p v-if="addressHint" class="hint">{{ addressHint }}</p>
      <p v-if="reasonText" class="hint">{{ reasonText }}</p>
      <p v-if="status && !status.running" class="hint">
        设备桥未运行，无法读取或管理配对设备；开启并保存后再查看。
      </p>
      <p v-if="status && !status.devTokenConfigured" class="hint">
        开发 token 未配置：设备会先进入待配对，只有你在下方「待配对设备」批准后才会获得配对 token。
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
        设备桥是大肥鱼配套硬件的宿主服务；保存后立即按开关启停。待配对设备需要你手动批准；解除配对会立即断开该设备。
      </p>

      <div class="device-section">
        <h4>待配对设备</h4>
        <p v-if="pendingDevices.length === 0" class="hint">
          暂无待配对设备；设备开机并连上设备桥后会出现在这里。
        </p>
        <ul v-else class="device-list">
          <li v-for="device in pendingDevices" :key="device.deviceId" class="device-row pair-row">
            <div class="pair-head">
              <strong class="device-name">{{ deviceLabel(device) }}</strong>
              <span class="hint">
                {{
                  device.approved
                    ? '已下发批准，等待设备确认'
                    : device.online
                      ? '等待核对配对码'
                      : '设备已离线，等待重连'
                }}
              </span>
            </div>

            <!-- WP-C：6 位短码卡片；仅未批准的 pending 且在 TTL 内由后端返回 pairCode -->
            <div v-if="pairCodeText(device) && !device.approved" class="pair-code-card">
              <span class="pair-code-label">配对码</span>
              <span class="pair-code" aria-label="配对码">{{ pairCodeText(device) }}</span>
              <span class="pair-code-hint">请核对设备屏幕显示的 6 位数字，一致后再点下方按钮</span>
            </div>
            <!-- 过期优先级最高；未过期时才按在线/离线给等待文案（审查 P2-2） -->
            <p v-else-if="!device.approved" class="hint pair-code-wait">
              {{
                isPairCodeExpired(device)
                  ? '配对码已过期，请让设备重新进入配对后再批准'
                  : device.online
                    ? '等待设备重新生成配对码…'
                    : '设备离线，上线后会重新生成配对码'
              }}
            </p>

            <button
              v-if="!device.approved"
              class="btn pair-approve-btn"
              :class="pairCodeText(device) ? 'btn-primary' : 'btn-ghost'"
              type="button"
              :disabled="busy || !device.online || isPairCodeExpired(device)"
              @click="emit('approve', device.deviceId, { codeConfirmed: true })"
            >
              {{ pairCodeText(device) ? '码一致，批准配对' : '仍要批准配对（旧固件无配对码）' }}
            </button>
            <span v-if="!pairCodeText(device) && !isPairCodeExpired(device)" class="hint pair-code-legacy">
              旧固件不支持屏幕配对码，无法肉眼核对设备身份，仅建议在可信家庭网络内使用
            </span>
          </li>
        </ul>
      </div>

      <div class="device-section">
        <h4>已配对设备</h4>
        <p v-if="pairedDevices.length === 0" class="hint">还没有已配对设备。</p>
        <ul v-else class="device-list">
          <li v-for="device in pairedDevices" :key="device.deviceId" class="device-row">
            <strong class="device-name">{{ deviceLabel(device) }}</strong>
            <span class="hint">
              {{
                device.online
                  ? device.authenticated
                    ? '在线'
                    : '在线（未通过设备鉴权）'
                  : '离线'
              }}
            </span>
            <button
              class="btn btn-danger"
              type="button"
              :disabled="busy"
              @click="emit('unpair', device.deviceId)"
            >
              解除配对
            </button>
          </li>
        </ul>
      </div>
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
import {
  describeDeviceBridgeAddress,
  type DeviceBridgeDeviceView,
  type DeviceBridgeStatus
} from '../../electron/main/device/bridgeConfig'
import { formatPairCodeForDisplay } from '../../electron/main/device/pairCodeFormat'

const props = defineProps<{
  settings: CharacterSettings | null
  status: DeviceBridgeStatus | null
  devices: DeviceBridgeDeviceView[]
  enabled: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  save: [patch: CharacterSettingsPatch]
  refresh: []
  approve: [deviceId: string, options: { codeConfirmed: true }]
  unpair: [deviceId: string]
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

const addressView = computed(() => describeDeviceBridgeAddress(props.status))
const addressText = computed(() => addressView.value.text)
const addressHint = computed(() => addressView.value.hint)

const pendingDevices = computed(() => props.devices.filter((device) => device.pending))
const pairedDevices = computed(() => props.devices.filter((device) => device.paired))
function deviceLabel(device: DeviceBridgeDeviceView): string {
  const name = device.name?.trim()
  return name ? `${name}（${device.deviceId}）` : device.deviceId
}

/** 卡片上的 3+3 大号码；后端只对 pending 且在 TTL 内的设备返回 pairCode */
function pairCodeText(device: DeviceBridgeDeviceView): string {
  return formatPairCodeForDisplay(device.pairCode)
}

/** 码已过 codeExpiresAt（本地时钟）则禁止确认；轮询刷新后后端通常已不再返回该码 */
function isPairCodeExpired(device: DeviceBridgeDeviceView): boolean {
  if (typeof device.codeExpiresAt !== 'number') return false
  return device.codeExpiresAt <= Date.now()
}

const REASON_TEXT: Record<string, string> = {
  'dev-only': '打包版暂不开放设备桥（仅开发态可用）。',
  disabled: '设备桥未开启。',
  'character-disabled': '大肥鱼未启用，设备桥暂不可用。',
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
.hardware-address {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.hardware-body .check-row,
.hardware-body .row {
  margin-top: 0;
}
.device-section {
  border-top: 1px solid var(--border-muted);
  padding-top: var(--space-2);
  margin-top: var(--space-2);
}
.device-section h4 {
  margin: 0 0 var(--space-2);
}
.device-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.device-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.device-name {
  min-width: 0;
  overflow-wrap: anywhere;
}
/* WP-C 配对码卡片：整行纵向排布，大号码居中便于与设备屏核对 */
.pair-row {
  flex-direction: column;
  align-items: stretch;
}
.pair-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.pair-code-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}
.pair-code-label {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.pair-code {
  font-family: var(--font-mono);
  font-size: var(--text-hero);
  font-weight: 700;
  line-height: var(--leading-tight);
  letter-spacing: var(--space-1);
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.pair-code-hint {
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
  color: var(--text-secondary);
  text-align: center;
}
.pair-code-wait,
.pair-code-expired {
  margin: 0;
}
.pair-code-expired {
  color: var(--warning);
}
.pair-approve-btn {
  align-self: flex-start;
}
</style>
