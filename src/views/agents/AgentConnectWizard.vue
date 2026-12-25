<!--
  src/views/agents/AgentConnectWizard.vue —— 统一 Agent 接入向导
  职责：安装 → 拉起外部终端登录（轮询）/ 填写第三方 Key → 触发 harness 初始化验证 → 完成。
  所有命令白名单、配置写入都在主进程；本组件只做步骤状态、表单与调用 window.api。
-->
<template>
  <transition name="fade">
    <div v-if="visible" class="modal-overlay">
      <div class="modal-card modal-lg agent-wizard" role="dialog" aria-modal="true" :aria-label="title">
        <div class="modal-header agent-wizard-head">
          <span class="modal-icon">🧩</span>
          <h4>{{ title }}</h4>
          <button type="button" class="btn btn-icon btn-sm" title="关闭" aria-label="关闭" @click="close">✕</button>
        </div>

        <div class="modal-body">
          <!-- 步骤条 -->
          <ol class="agent-wizard-steps">
            <li :class="{ active: step === 'install', done: detected }">1 检测/安装</li>
            <li :class="{ active: step === 'choose' || step === 'login' || step === 'apikey', done: authDone }">
              2 认证
            </li>
            <li :class="{ active: step === 'verify', done: step === 'done' }">3 验证完成</li>
          </ol>

          <p v-if="meta?.note" class="text-muted text-sm agent-wizard-note">{{ meta.note }}</p>

          <!-- 选择认证方式 -->
          <div v-if="step === 'choose'" class="agent-wizard-panel">
            <p class="agent-wizard-question">你想如何接入 {{ meta?.label }}？</p>
            <div class="agent-wizard-options">
              <button
                v-if="meta?.authModes.includes('login')"
                type="button"
                class="agent-wizard-option"
                @click="chooseLogin"
              >
                <strong>账号登录 / 浏览器授权（推荐）</strong>
                <span class="text-muted text-sm">
                  点击后打开外部终端执行 <code>{{ meta.loginCommand }}</code>，按提示授权即可
                </span>
              </button>
              <button
                v-if="meta?.authModes.includes('apiKey')"
                type="button"
                class="agent-wizard-option"
                @click="chooseApiKey"
              >
                <strong>使用 API Key / 第三方模型端点</strong>
                <span class="text-muted text-sm">手动填写 Base URL、密钥与模型名，适合火山方舟等兼容服务</span>
              </button>
            </div>
          </div>

          <!-- 安装 -->
          <div v-else-if="step === 'install'" class="agent-wizard-panel">
            <p>未检测到 <strong>{{ meta?.label }}</strong> 命令。</p>
            <div class="agent-wizard-actions-row">
              <button
                v-if="meta?.installable"
                type="button"
                class="btn btn-primary"
                :disabled="busy || installBusy"
                @click="install"
              >
                {{ installBusy ? '安装中，请稍候…' : '一键安装官方 CLI' }}
              </button>
              <button type="button" class="btn" :disabled="busy || installBusy" @click="redetect">我已自行安装，重新检测</button>
            </div>
            <p v-if="installMessage" class="text-sm" :class="installOk ? 'agent-wizard-ok' : 'agent-wizard-err'">
              {{ installMessage }}
            </p>
            <p class="text-muted text-sm">
              也可以手动安装后重新检测；安装命令与官方指引见 Agent 卡片。Windows 若提示找不到命令，安装后请重开应用。
            </p>
          </div>

          <!-- 外部登录 + 轮询 -->
          <div v-else-if="step === 'login'" class="agent-wizard-panel">
            <p>
              点击下方按钮会打开一个<strong>独立终端窗口</strong>并执行
              <code>{{ meta?.loginCommand }}</code
              >。请在终端或自动打开的浏览器中完成登录/授权。
            </p>
            <p v-if="meta?.loginHint" class="text-muted text-sm">{{ meta.loginHint }}</p>
            <div class="agent-wizard-actions-row">
              <button type="button" class="btn btn-primary" :disabled="loginStarting" @click="launchLogin">
                {{ loginStarting ? '正在打开终端…' : '打开登录终端 / 浏览器' }}
              </button>
              <button type="button" class="btn" :disabled="checking" @click="checkLoginNow">
                {{ supportsAutoVerify ? '我已完成，重新检测' : '我已在终端完成' }}
              </button>
              <button v-if="meta?.configSubdir" type="button" class="btn" @click="openConfigDir">打开配置目录</button>
              <button
                v-if="meta?.supportsClearSaved"
                type="button"
                class="btn"
                :disabled="busy || saving || loginStarting"
                @click="clearSavedCredentials"
              >
                清除已保存凭据
              </button>
            </div>
            <p v-if="loginLaunchMessage" class="text-sm agent-wizard-ok">{{ loginLaunchMessage }}</p>
            <p v-if="polling" class="text-muted text-sm">
              正在等待登录完成…（已检测 {{ pollTicks }} 次，约每 2 秒一次；你也可以立即手动重新检测）
            </p>
            <p v-if="pollExhausted" class="agent-wizard-err text-sm">
              等待超时：若你已完成登录，点「{{ supportsAutoVerify ? '我已完成，重新检测' : '我已在终端完成' }}」；或查看终端窗口是否有未完成的步骤。
            </p>
          </div>

          <!-- API Key 表单 -->
          <div v-else-if="step === 'apikey'" class="agent-wizard-panel">
            <div v-if="meta?.presets.length" class="agent-wizard-presets">
              <span class="text-muted text-sm">快速填充：</span>
              <button
                v-for="preset in meta.presets"
                :key="preset.id"
                type="button"
                class="btn btn-sm"
                @click="applyPreset(preset)"
              >
                {{ preset.label }}
              </button>
            </div>
            <label v-for="field in meta?.apiFields ?? []" :key="field.field" class="agent-wizard-field">
              <span>{{ field.label }}<em v-if="field.required"> *</em></span>
              <input
                :type="field.secret ? 'password' : 'text'"
                :placeholder="field.placeholder"
                :value="form[field.field] ?? ''"
                autocomplete="off"
                spellcheck="false"
                @input="updateField(field.field, ($event.target as HTMLInputElement).value)"
              />
            </label>
            <p v-if="formError" class="agent-wizard-err text-sm">{{ formError }}</p>
            <div class="agent-wizard-actions-row">
              <button
                type="button"
                class="btn btn-primary"
                :disabled="saving || !meta?.supportsStructuredSave"
                @click="saveApiConfig"
              >
                {{ saving ? '保存并检测中…' : '保存并重新检测' }}
              </button>
              <button v-if="meta?.configSubdir" type="button" class="btn" @click="openConfigDir">打开配置目录</button>
              <button
                v-if="meta?.supportsClearSaved"
                type="button"
                class="btn"
                :disabled="busy || saving"
                @click="clearSavedCredentials"
              >
                清除已保存凭据
              </button>
            </div>
            <p v-if="!meta?.supportsStructuredSave" class="text-muted text-sm">
              当前版本对该 Agent 暂不支持表单直写；请用账号登录，或在配置目录中按官方格式填写后点「重新检测」。
            </p>
          </div>

          <!-- 验证 -->
          <div v-else-if="step === 'verify'" class="agent-wizard-panel">
            <p>配置已识别，正在运行最小真实对话验证，首次可能需要 1 分钟左右…</p>
            <p v-if="verifyMessage" class="text-sm">{{ verifyMessage }}</p>
          </div>

          <!-- 完成 / 失败 -->
          <div v-else-if="step === 'done'" class="agent-wizard-panel">
            <p class="agent-wizard-ok">✅ {{ resultMessage ? '配置流程已完成' : `${meta?.label} 已就绪` }}。</p>
            <p v-if="resultMessage" class="text-sm">{{ resultMessage }}</p>
            <p class="text-muted text-sm">
              接下来可关闭向导，在 Agent 卡片点「加入名册」把它分配给一个 Agent；若网关提示需重启，按页面提示重启即可。
            </p>
            <div class="agent-wizard-actions-row">
              <button type="button" class="btn" @click="step = 'choose'">重新登录 / 修改第三方配置</button>
              <button type="button" class="btn" @click="runVerify">重新运行初始化检测</button>
            </div>
          </div>

          <p v-if="fatalError" class="alert alert-danger agent-wizard-fatal">{{ fatalError }}</p>
        </div>

        <div class="modal-footer">
          <button
            v-if="step === 'login' || step === 'apikey'"
            type="button"
            class="btn"
            :disabled="busy || saving || loginStarting"
            @click="backToChoose"
          >
            返回选择认证方式
          </button>
          <button type="button" class="btn" @click="close">{{ step === 'done' ? '完成' : '关闭' }}</button>
          <button
            v-if="step === 'choose' || step === 'install' || step === 'login' || step === 'apikey'"
            type="button"
            class="btn btn-primary"
            :disabled="busy"
            @click="runVerify"
          >
            直接运行初始化检测
          </button>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch, onUnmounted } from 'vue'
import { showToast } from '@/composables/useToast'
import {
  getAgentConnectMeta,
  initialWizardStep,
  validateApiForm,
  findAgentHarness,
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_MAX_TICKS,
  type WizardStep,
  type ProviderPresetView
} from './agentConnectState'
import { formatHarnessInitFailure } from './acpHarnessInit'
import type { AcpStatusView } from '../../../electron/main/agents/types'

const props = withDefaults(
  defineProps<{
    visible: boolean
    agentId: string
    acpStatus: AcpStatusView | null
    /** 复用父页面初始化编排（含需要时停启网关）；不传时向导直接调用 harness IPC */
    runInit?: (agentId: string) => Promise<{ ok: boolean; message: string }>
    /** 复用父页面安装编排（共享 busy 防跨入口并发）；不传时向导直接调用安装 IPC */
    runInstall?: (agentId: string) => Promise<{ ok: boolean; message: string }>
    /** 可等待的状态刷新；父组件返回最新 ACP 状态 */
    refreshStatus?: () => Promise<AcpStatusView | null>
  }>(),
  {
    runInit: undefined,
    runInstall: undefined,
    refreshStatus: undefined
  }
)

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void
  (e: 'completed', agentId: string): void
  (e: 'refresh-status'): Promise<void> | void
}>()

const meta = computed(() => getAgentConnectMeta(props.agentId))
const title = computed(() => (meta.value ? `接入 ${meta.value.label}` : '接入 Agent'))

const step = ref<WizardStep>('choose')
const busy = ref(false)
const fatalError = ref('')

const installBusy = ref(false)
const installMessage = ref('')
const installOk = ref(false)

const loginStarting = ref(false)
const loginLaunchMessage = ref('')
const checking = ref(false)
const polling = ref(false)
const pollTicks = ref(0)
const pollExhausted = ref(false)
let pollTimer: ReturnType<typeof setInterval> | null = null
let verifyReturnStep: WizardStep = 'choose'
let wizardEpoch = 0

const form = ref<Record<string, string>>({})
const formError = ref('')
const saving = ref(false)

const verifyMessage = ref('')
const resultMessage = ref('')
const authDone = ref(false)

const harnessState = computed(() => findAgentHarness(props.acpStatus, props.agentId))
const detected = computed(() => harnessState.value.detected)
/** 第二梯队 Agent 无深度 harness：Umi 不做真实对话验证，登录后只能中性收口 */
const supportsAutoVerify = computed(() => harnessState.value.hasHarness)

function resetForAgent() {
  wizardEpoch += 1
  stopPolling()
  busy.value = false
  installBusy.value = false
  loginStarting.value = false
  checking.value = false
  saving.value = false
  fatalError.value = ''
  installMessage.value = ''
  loginLaunchMessage.value = ''
  formError.value = ''
  verifyMessage.value = ''
  resultMessage.value = ''
  authDone.value = false
  pollTicks.value = 0
  pollExhausted.value = false
  verifyReturnStep = 'choose'
  form.value = {}
  const h = harnessState.value
  step.value = initialWizardStep(h)
}

watch(
  () => [props.visible, props.agentId],
  ([visible]) => {
    if (visible) resetForAgent()
    else stopPolling()
  },
  { immediate: true }
)

// 外部状态刷新后：若已就绪则进入完成；登录等待中检测到认证痕迹则自动跑验证
watch(
  () => harnessState.value.ready,
  (ready) => {
    if (ready && props.visible) {
      stopPolling()
      fatalError.value = ''
      authDone.value = true
      step.value = 'done'
      resultMessage.value = '已检测到可用配置并通过 Harness 验证。'
      emit('completed', props.agentId)
    }
  }
)

// 用户在安装步骤点「重新检测」或安装脚本结束后检测到命令，自动进入认证选择；避免停在「未检测到命令」页
watch(detected, (value) => {
  if (value && step.value === 'install') step.value = 'choose'
})

function close() {
  wizardEpoch += 1
  stopPolling()
  busy.value = false
  installBusy.value = false
  loginStarting.value = false
  checking.value = false
  saving.value = false
  emit('update:visible', false)
}

function isCurrentWizard(epoch: number, agentId: string): boolean {
  return epoch === wizardEpoch && props.agentId === agentId
}

async function reloadStatus(): Promise<AcpStatusView | null> {
  if (props.refreshStatus) {
    try {
      return await props.refreshStatus()
    } catch {
      return null
    }
  }
  // 兼容未传可等待函数的调用方：仅发事件，不承诺刷新完成
  emit('refresh-status')
  return props.acpStatus
}

function chooseLogin() {
  fatalError.value = ''
  step.value = 'login'
}

function chooseApiKey() {
  fatalError.value = ''
  if (meta.value?.id === 'kimi' && !form.value.providerType) {
    form.value = { ...form.value, providerType: 'anthropic' }
  }
  step.value = 'apikey'
}

function backToChoose() {
  if (busy.value || saving.value || loginStarting.value) return
  stopPolling()
  fatalError.value = ''
  installMessage.value = ''
  step.value = 'choose'
}

function updateField(field: string, value: string) {
  form.value = { ...form.value, [field]: value }
}

function applyPreset(preset: ProviderPresetView) {
  const next = { ...form.value }
  if (preset.baseUrl) next.baseUrl = preset.baseUrl
  if (preset.model) next.model = preset.model
  if (preset.wireApi) next.wireApi = preset.wireApi
  if (preset.providerType) next.providerType = preset.providerType
  form.value = next
}

async function install() {
  if (installBusy.value) return
  const epoch = wizardEpoch
  const agentId = props.agentId
  installBusy.value = true
  installMessage.value = ''
  try {
    const result = props.runInstall
      ? await props.runInstall(agentId)
      : await window.api.agents.acp.install(agentId)
    if (!isCurrentWizard(epoch, agentId)) return
    installOk.value = Boolean(result.ok)
    installMessage.value = result.message || (result.ok ? '安装完成' : '安装未成功')
    if (result.ok) {
      if (!props.runInstall) showToast('CLI 安装完成，请继续登录或配置', 'success')
      const status = await reloadStatus()
      if (!isCurrentWizard(epoch, agentId)) return
      const found = status
        ? findAgentHarness(status, agentId).detected
        : harnessState.value.detected
      if (found) {
        step.value = 'choose'
      } else {
        installOk.value = false
        installMessage.value = `${installMessage.value || '安装脚本已结束'}；重新检测仍未发现命令，请查看安装输出，必要时重开应用后重试`
      }
    }
  } catch (error) {
    if (isCurrentWizard(epoch, agentId)) {
      installOk.value = false
      installMessage.value = error instanceof Error ? error.message : '安装失败'
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) installBusy.value = false
  }
}

/** 已自行安装后重新检测：检测到命令就进入认证选择，避免停留在安装页 */
async function redetect() {
  const epoch = wizardEpoch
  const agentId = props.agentId
  installMessage.value = ''
  installOk.value = false
  const status = await reloadStatus()
  if (!isCurrentWizard(epoch, agentId)) return
  const found = status ? findAgentHarness(status, agentId).detected : harnessState.value.detected
  if (found) {
    step.value = 'choose'
    return
  }
  installMessage.value = status
    ? '重新检测仍未发现命令；请确认安装已完成且命令在当前 PATH 可用，必要时重开应用后再试'
    : '重新检测失败，请稍后重试'
}

async function launchLogin() {
  const epoch = wizardEpoch
  const agentId = props.agentId
  fatalError.value = ''
  loginStarting.value = true
  loginLaunchMessage.value = ''
  try {
    const result = await window.api.agents.acp.connect.launchLogin(agentId)
    if (!isCurrentWizard(epoch, agentId)) return
    loginLaunchMessage.value = `已打开：${result.command} ${result.args.join(' ')}`.trim()
    if (result.followUpHint) showToast(result.followUpHint, 'info')
    if (supportsAutoVerify.value) startPolling()
    else polling.value = false
  } catch (error) {
    if (isCurrentWizard(epoch, agentId)) {
      fatalError.value = error instanceof Error ? error.message : '拉起登录终端失败'
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) loginStarting.value = false
  }
}

function startPolling() {
  stopPolling()
  const epoch = wizardEpoch
  const agentId = props.agentId
  polling.value = true
  pollExhausted.value = false
  pollTicks.value = 0
  pollTimer = setInterval(async () => {
    if (!isCurrentWizard(epoch, agentId) || !props.visible) {
      stopPolling()
      return
    }
    pollTicks.value += 1
    if (pollTicks.value >= LOGIN_POLL_MAX_TICKS) {
      stopPolling()
      pollExhausted.value = true
      return
    }
    try {
      await reloadStatus()
      if (!isCurrentWizard(epoch, agentId)) {
        stopPolling()
        return
      }
      // ready 的 watcher 会收口；这里只在检测到命令时认为登录流程可能已推进
      if (harnessState.value.ready) stopPolling()
    } catch {
      /* 轮询期间单次刷新失败不打断，下一拍重试 */
    }
  }, LOGIN_POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  polling.value = false
}

function finishWithoutAutoVerify() {
  stopPolling()
  authDone.value = true
  step.value = 'done'
  resultMessage.value = '已完成外部登录/配置；该 Agent 暂不支持应用内真实对话验证，可在 Agent 卡片加入名册后实际试用。'
}

async function checkLoginNow() {
  const epoch = wizardEpoch
  const agentId = props.agentId
  checking.value = true
  try {
    await reloadStatus()
    if (!isCurrentWizard(epoch, agentId)) return
    await nextTick()
    if (!isCurrentWizard(epoch, agentId)) return
    if (harnessState.value.ready) {
      stopPolling()
      step.value = 'done'
    } else if (!supportsAutoVerify.value) {
      // 第二梯队没有 harness 状态可判定，用户确认已在终端完成即中性收口，避免无意义轮询/重初始化
      finishWithoutAutoVerify()
    } else {
      // 未完全就绪也尝试跑一次 harness 初始化，让后端给出精确缺失原因
      await runVerify()
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) checking.value = false
  }
}

async function openConfigDir() {
  const agentId = props.agentId
  try {
    await window.api.agents.acp.connect.openConfigDir(agentId)
  } catch (error) {
    if (props.agentId === agentId) {
      showToast(error instanceof Error ? error.message : '打开配置目录失败', 'error')
    }
  }
}

/** 显式清除该 managed-env Agent 已保存的托管凭据，避免切回登录时继续继承旧 token */
async function clearSavedCredentials() {
  if (!meta.value?.supportsClearSaved || saving.value || busy.value) return
  const epoch = wizardEpoch
  const agentId = props.agentId
  saving.value = true
  formError.value = ''
  try {
    await window.api.agents.acp.connect.saveAuthConfig(agentId, {}, true)
    if (!isCurrentWizard(epoch, agentId)) return
    authDone.value = false
    resultMessage.value = ''
    fatalError.value = ''
    form.value = {}
    showToast('已清除保存的环境变量凭据；重启网关后停止继承旧值', 'success')
    await reloadStatus()
  } catch (error) {
    if (isCurrentWizard(epoch, agentId)) {
      showToast(error instanceof Error ? error.message : '清除已保存凭据失败', 'error')
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) saving.value = false
  }
}

async function saveApiConfig() {
  if (!meta.value) return
  const epoch = wizardEpoch
  const agentId = props.agentId
  formError.value = ''
  const validation = validateApiForm(meta.value, form.value)
  if (!validation.ok) {
    formError.value = `请补全：${validation.missing.join('、')}`
    return
  }
  if (
    meta.value.id === 'codex' &&
    form.value.apiKey?.trim() &&
    form.value.envKey?.trim()
  ) {
    formError.value = '密钥值（experimental_bearer_token）与密钥环境变量名（env_key）只能填写一项'
    return
  }
  fatalError.value = ''
  saving.value = true
  try {
    const values: Record<string, string> = {}
    for (const field of meta.value.apiFields) {
      const value = form.value[field.field]
      if (typeof value === 'string' && value.trim()) values[field.field] = value.trim()
    }
    const saved = await window.api.agents.acp.connect.saveAuthConfig(agentId, values)
    if (!isCurrentWizard(epoch, agentId)) return
    authDone.value = true
    showToast(`已写入 ${saved.configPath}`, 'success')
    for (const warning of saved.warnings ?? []) showToast(warning, 'warning')
    await reloadStatus()
    if (!isCurrentWizard(epoch, agentId)) return
    await runVerify()
  } catch (error) {
    if (isCurrentWizard(epoch, agentId)) {
      formError.value = error instanceof Error ? error.message : '保存配置失败'
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) saving.value = false
  }
}

async function runVerify() {
  if (!meta.value) return
  const epoch = wizardEpoch
  const agentId = props.agentId
  if (!props.visible || !isCurrentWizard(epoch, agentId)) return
  // 没有 harness 深度接入的 Agent（第二梯队）无法走 harnessInit，只刷新状态并提示
  if (!findAgentHarness(props.acpStatus, agentId).hasHarness) {
    await reloadStatus()
    if (!isCurrentWizard(epoch, agentId)) return
    if (authDone.value) finishWithoutAutoVerify()
    else showToast('该 Agent 暂不支持应用内自动验证；请先完成登录或配置后重新检测', 'info')
    return
  }
  verifyReturnStep = step.value
  stopPolling()
  busy.value = true
  fatalError.value = ''
  verifyMessage.value = '正在启动 Harness 真实对话验证…'
  step.value = 'verify'
  try {
    if (props.runInit) {
      // 复用 AgentsPage 编排：它会处理停启网关、busy、错误横幅、toast 与状态刷新
      const initResult = await props.runInit(props.agentId)
      await nextTick()
      await reloadStatus()
      if (!isCurrentWizard(epoch, agentId)) return
      await nextTick()
      if (harnessState.value.ready) {
        step.value = 'done'
        resultMessage.value = 'Harness 已通过真实对话验证。'
        emit('completed', agentId)
      } else {
        step.value = returnStepAfterFailure()
        // 父页面横幅在弹窗遮罩下看不见，且随后的状态刷新会清掉横幅；这里直接展示本次初始化返回的根因
        fatalError.value = formatHarnessInitFailure(initResult, harnessState.value.error)
      }
    } else {
      const result = await window.api.agents.acp.initHarness(props.agentId)
      if (!isCurrentWizard(epoch, agentId)) return
      if (result.ok) {
        step.value = 'done'
        resultMessage.value = result.message
        emit('completed', agentId)
      } else {
        // 验证未通过：回到对应步骤并展示后端原因，保留用户已填内容
        step.value = returnStepAfterFailure()
        fatalError.value = result.message
        showToast(result.message, 'warning')
      }
      await reloadStatus()
      if (!isCurrentWizard(epoch, agentId)) return
    }
  } catch (error) {
    if (isCurrentWizard(epoch, agentId)) {
      step.value = returnStepAfterFailure()
      fatalError.value = error instanceof Error ? error.message : '初始化验证失败'
    }
  } finally {
    if (isCurrentWizard(epoch, agentId)) {
      busy.value = false
      verifyMessage.value = ''
    }
  }
}

/** 验证失败回到发起验证的面板：API Key/登录/安装各自回到原步骤，保留已填内容与错误原因 */
function returnStepAfterFailure(): WizardStep {
  if (verifyReturnStep === 'apikey' || verifyReturnStep === 'login' || verifyReturnStep === 'install') {
    return verifyReturnStep
  }
  return 'choose'
}

onUnmounted(() => {
  wizardEpoch += 1
  stopPolling()
})
</script>

<style scoped>
.agent-wizard {
  max-width: 720px;
  width: min(720px, calc(100vw - 32px));
}
.agent-wizard-head {
  justify-content: space-between;
}
.agent-wizard-head h4 {
  flex: 1;
}
.agent-wizard-steps {
  display: flex;
  gap: var(--space-2);
  list-style: none;
  padding: 0;
  margin: 0 0 var(--space-3);
  flex-wrap: wrap;
}
.agent-wizard-steps li {
  flex: 1;
  min-width: 140px;
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-md);
  background: var(--surface-2);
  color: var(--text-muted);
  font-size: var(--text-sm);
  text-align: center;
}
.agent-wizard-steps li.active {
  background: var(--info-muted);
  color: var(--info);
  font-weight: 600;
}
.agent-wizard-steps li.done {
  color: var(--success);
}
.agent-wizard-note {
  margin: 0 0 var(--space-3);
}
.agent-wizard-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.agent-wizard-question {
  font-weight: 600;
  margin: var(--space-1) 0;
}
.agent-wizard-options {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.agent-wizard-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
}
.agent-wizard-option:hover {
  border-color: var(--info);
}
.agent-wizard-actions-row {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.agent-wizard-presets {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
  align-items: center;
}
.agent-wizard-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.agent-wizard-field input {
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-base);
  color: var(--text-primary);
}
.agent-wizard-field em {
  color: var(--danger);
  font-style: normal;
}
.agent-wizard-ok {
  color: var(--success);
  margin: 0;
}
.agent-wizard-err {
  color: var(--danger);
  margin: 0;
}
.agent-wizard-fatal {
  margin-top: var(--space-3);
}
</style>
