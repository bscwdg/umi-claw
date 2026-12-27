<template>
  <div class="pc page-container">
    <div class="page-head">
      <div>
        <h1>🛡️ 提示词管理</h1>
        <p class="page-sub">
          管理 AI 顾问、内容护栏、写作角度与平台规则。改动只影响本机，并保留全部历史版本可随时回滚。
        </p>
      </div>
      <div class="flex gap-2">
        <button
          class="btn"
          :title="lock.locked ? '点击可修改 PIN 或解除编辑锁' : '点击设置 PIN，锁定提示词的保存/回滚/还原'"
          @click="openLockDialog()"
        >
          {{ lock.locked ? '🔒 管理编辑锁' : '🔓 设置编辑锁' }}
        </button>
      </div>
    </div>

    <div v-if="loadError" class="card text-sm pc-load-error" style="color: var(--red); border-color: var(--red)">
      <span>⚠️ 提示词配置加载失败：{{ loadError }}。已临时回落内置默认，不影响正常生成。</span>
      <button
        type="button"
        class="btn btn-icon btn-sm btn-ghost"
        title="关闭"
        aria-label="关闭"
        @click="loadError = ''"
      >✕</button>
    </div>

    <!-- 提示词分组列表 -->
    <div v-for="group in groups" :key="group.key" class="card pc-group">
      <div class="pc-group-head">
        <h3>{{ group.label }}</h3>
        <span class="text-muted text-sm">{{ group.hint }}</span>
      </div>
      <div v-for="spec in group.specs" :key="spec.id" class="pc-row">
        <div class="pc-row-main">
          <div class="pc-row-title">
            {{ spec.title }}
            <span v-if="spec.edit === 'none'" class="badge pc-tag pc-tag-locked">已锁定</span>
            <span v-else-if="spec.edit === 'append'" class="badge pc-tag">仅可追加</span>
            <span v-else class="badge pc-tag">可改写</span>
            <span v-if="overrides[spec.id]" class="badge pc-tag pc-tag-custom">已自定义 v{{ overrides[spec.id].active }}</span>
          </div>
          <div class="text-muted text-sm">{{ spec.description }}</div>
        </div>
        <div class="pc-row-actions">
          <button class="btn btn-sm" @click="openDetail(spec)">查看 / 编辑</button>
        </div>
      </div>
    </div>

    <!-- 详情 / 编辑抽屉 -->
    <div v-if="detail.spec" class="modal-overlay">
      <div class="modal-card modal-lg pc-detail" role="dialog" aria-modal="true" :aria-label="detail.spec.title">
        <div class="modal-header pc-detail-head">
          <span class="modal-icon">📝</span>
          <h4>{{ detail.spec.title }}</h4>
          <!-- 右上角 ✕ 是唯一「随手关」入口：遮罩点击已禁用（防误触），底部「关闭」保留给表单操作区 -->
          <button class="btn btn-icon btn-sm" title="关闭" aria-label="关闭" @click="closeDetail()">✕</button>
        </div>
        <div class="modal-body pc-detail-body">
          <!-- 锁定提示 -->
          <div v-if="riskLevel === 'locked'" class="pc-locked-note">
            🔒 {{ detailRisk?.message }}
          </div>

          <template v-else>
            <div class="pc-risk" :class="`pc-risk-${riskLevel}`">
              <strong>{{ riskLevel === 'high' ? '高风险' : '中风险' }}：</strong>{{ detailRisk?.message }}
            </div>

            <!-- 编辑锁 PIN 入口（仅上锁且要写时出现） -->
            <div v-if="lock.locked" class="pc-pin-row">
              <label class="text-sm">编辑锁 PIN（查看不需要，仅保存/回滚时校验）</label>
              <input v-model="detail.pin" type="password" class="form-input" placeholder="6-12 位字母或数字" autocomplete="off" />
            </div>

            <div class="pc-editor-grid">
              <div>
                <div class="text-sm text-muted pc-col-head">
                  {{ isAppend ? '内置默认段（只读，会被保留在前面）' : '当前生效版本（只读对照）' }}
                </div>
                <pre class="pc-pre">{{ isAppend ? detail.defaultBody : detail.currentBody }}</pre>
              </div>
              <div>
                <div class="text-sm text-muted pc-col-head">
                  {{ isAppend ? '追加补充段（只编辑这部分）' : '编辑草稿' }}
                  <span class="pc-col-tools">
                    <span class="pc-char" :class="{ 'pc-char-bad': draftCharCount > detail.spec.maxChars }">
                      {{ draftCharCount }}/{{ detail.spec.maxChars }}
                    </span>
                    <button
                      v-if="!optimizing"
                      type="button"
                      class="btn btn-sm pc-ai-btn"
                      :disabled="busy"
                      :title="isAppend ? '让 AI 优化你写的补充段（默认段不动），结果只进草稿、需你手动保存' : '让 AI 优化这段提示词，结果只进草稿、需你手动保存'"
                      @click="requestOptimize()"
                    >✨ AI 优化</button>
                    <button
                      v-else
                      type="button"
                      class="btn btn-sm pc-ai-btn pc-ai-cancel"
                      title="中止本次 AI 优化（不影响已保存的提示词）"
                      @click="cancelOptimize()"
                    >取消优化</button>
                  </span>
                </div>
                <textarea
                  v-model="detail.draft"
                  class="form-textarea"
                  rows="14"
                  :placeholder="isAppend ? '在内置默认段之后追加你的补充要求；默认段不可在此修改' : ''"
                  @input="draftIsAi = false"
                ></textarea>
              </div>
            </div>

            <!-- 红线片段提示 -->
            <div v-if="detail.spec.requiredFragments.length" class="pc-fragments text-sm">
              <div class="text-muted">必须保留的红线片段：</div>
              <ul>
                <li v-for="f in detail.spec.requiredFragments" :key="f" :class="fragmentMissing(f) ? 'pc-frag-miss' : 'pc-frag-ok'">
                  {{ fragmentMissing(f) ? '✗' : '✓' }} {{ f }}
                </li>
              </ul>
            </div>

            <!-- 校验错误 -->
            <div v-if="detailValidation.errors.length" class="pc-errors text-sm">
              <div v-for="(err, i) in detailValidation.errors" :key="i" class="pc-error-line">⚠️ {{ err.message }}</div>
            </div>

            <!-- diff 预览 -->
            <div v-if="detailDiff.hasChanges" class="pc-diff">
              <div class="text-sm text-muted pc-col-head">改动对比（相对当前生效版）</div>
              <pre class="pc-pre pc-diff-pre"><span
                v-for="(row, i) in detailDiff.rows"
                :key="i"
                :class="`pc-diff-${row.type}`"
              >{{ row.type === 'add' ? '+ ' : row.type === 'del' ? '- ' : '  ' }}{{ row.text }}&#10;</span></pre>
            </div>

            <!-- 历史版本 -->
            <div v-if="detailVersionView.items.length" class="pc-versions">
              <div class="text-sm text-muted pc-col-head">历史版本（新→旧，最多保留 10 版）</div>
              <div v-for="it in detailVersionView.items" :key="it.v" class="pc-version-row">
                <span class="pc-version-v" :class="{ 'pc-version-active': it.isActive }">v{{ it.v }}</span>
                <span class="pc-version-meta">{{ it.origin === 'ai' ? 'AI 优化' : '手动' }} · {{ formatTime(it.at) }}</span>
                <button
                  v-if="it.canRollback"
                  class="btn btn-sm"
                  :disabled="busy"
                  @click="requestRollback(it.v)"
                >回滚到此版</button>
                <span v-else class="pc-version-current text-sm text-muted">当前生效</span>
              </div>
            </div>
          </template>
        </div>

        <div class="modal-footer">
          <button class="btn" @click="closeDetail()">关闭</button>
          <template v-if="detail.spec.edit !== 'none'">
            <button class="btn btn-danger" :disabled="busy || !hasOverride" @click="requestReset()">还原默认</button>
            <button
              class="btn btn-primary"
              :disabled="busy || !detailDiff.hasChanges || !detailValidation.ok"
              @click="requestSave()"
            >{{ busy ? '保存中…' : '保存为新版本' }}</button>
          </template>
        </div>
      </div>
    </div>

    <!-- 风险二次确认（插件内 ModalShell：插件 UI 不 import 宿主组件，见 PROGRESS-4.0:3080 的显式例外）。
         ★ 层级必须高于详情抽屉：抽屉用全局 .modal-overlay（z-index: var(--z-modal) = 2000），
         ModalShell 默认 1000 会被抽屉整块盖住且不可点（三个确认框都传 2001）。 -->
    <ModalShell
      v-if="riskConfirm.open"
      title="确认修改高风险提示词"
      width="440px"
      :z-index="2001"
      @close="riskConfirm.open = false"
    >
      <p class="text-sm">
        你正在修改「<strong>{{ riskConfirm.title }}</strong>」。这是护栏提示词，改动会影响<strong>此后每一次 AI 产出</strong>的事实红线。
      </p>
      <p class="text-sm text-muted">保存后会生成不可变新版本，旧版本仍可在历史记录里一键回滚。</p>
      <div class="pc-dialog-actions">
        <button type="button" class="btn" @click="riskConfirm.open = false">再想想</button>
        <button type="button" class="btn btn-danger" @click="confirmRiskSave()">我已了解风险，确认保存</button>
      </div>
    </ModalShell>

    <!-- 回滚 / 还原确认（插件内 ModalShell；层级同风险确认，须压在详情抽屉之上） -->
    <ModalShell
      v-if="actionConfirm.open"
      :title="actionConfirm.title"
      width="440px"
      :z-index="2001"
      @close="actionConfirm.open = false"
    >
      <p class="text-sm">{{ actionConfirm.message }}</p>
      <div class="pc-dialog-actions">
        <button type="button" class="btn" @click="actionConfirm.open = false">取消</button>
        <button type="button" class="btn btn-danger" :disabled="busy" @click="confirmAction()">
          {{ busy ? '处理中…' : '确认' }}
        </button>
      </div>
    </ModalShell>

    <!-- 编辑锁设置 / 解除（插件内 ModalShell，表单不是二次确认，不复用确认组件） -->
    <ModalShell
      v-if="lockDialog.open"
      :title="lockDialog.title"
      width="440px"
      :z-index="2001"
      @close="lockDialog.open = false"
    >
      <div class="pc-lock-form">
        <p class="text-sm text-muted">
          编辑锁只锁定「保存 / 回滚 / 还原」：开启后仍可打开每条提示词查看正文、试写草稿，AI 优化也照常可用，
          但真正落库改动时必须输入正确 PIN。
        </p>
        <p v-if="lock.locked" class="text-sm text-muted">
          要关闭编辑锁：输入当前 PIN，新 PIN 留空，点下方「解除锁定」即可。
        </p>
        <p class="text-sm text-muted">
          PIN 经系统安全存储加密保存，不明文落盘，也不进日志。忘记 PIN 可用恢复密码重置。
        </p>
        <!-- 口径（对抗审查 P1）：恢复码是公开项目地址，本机任何使用者都能重置；这道锁只防误触，不防他人 -->
        <p class="text-sm text-muted">
          提醒：编辑锁的作用是防误触，不用于防他人。恢复密码是本项目地址，本机任何使用者都能用它重设 PIN。
        </p>
        <!-- 忘记 PIN：只在已锁时出现；恢复码对错仍由主进程判定，这里只负责采集输入 -->
        <div v-if="lock.locked" class="pc-recover-entry">
          <button type="button" class="btn btn-sm" @click="toggleRecovery()">
            {{ lockDialog.recoverOpen ? '收起恢复区' : '忘记 PIN？' }}
          </button>
        </div>
        <div v-if="lock.locked && lockDialog.recoverOpen" class="pc-recover-form">
          <p class="text-sm text-muted">
            输入恢复密码与新 PIN，即可把编辑锁重设为新 PIN（不会解除编辑锁）。恢复密码是项目地址：
          </p>
          <p class="text-sm pc-recover-code">https://github.com/bscwdg/umi-claw</p>
          <label class="text-sm">恢复密码</label>
          <input
            v-model="lockDialog.recoveryCode"
            type="password"
            class="form-input"
            placeholder="输入恢复密码"
            autocomplete="off"
          />
          <label class="text-sm">新 PIN</label>
          <input
            v-model="lockDialog.recoverPin"
            type="password"
            class="form-input"
            placeholder="6-12 位字母或数字"
            autocomplete="off"
          />
          <label class="text-sm">确认新 PIN</label>
          <input
            v-model="lockDialog.recoverConfirmPin"
            type="password"
            class="form-input"
            placeholder="再输入一次，两次必须一致"
            autocomplete="off"
          />
          <div class="pc-recover-actions">
            <button type="button" class="btn btn-primary" :disabled="busy" @click="confirmRecovery()">重置 PIN</button>
          </div>
        </div>
        <!-- 恢复区展开时隐藏常规改 PIN 表单：两个「新 PIN」同屏很容易填错（对抗审查 P4） -->
        <template v-if="!lockDialog.recoverOpen">
          <label v-if="lock.locked" class="text-sm">当前 PIN</label>
          <input v-if="lock.locked" v-model="lockDialog.currentPin" type="password" class="form-input" placeholder="输入当前 PIN" autocomplete="off" />
          <label class="text-sm">{{ lock.locked ? '新 PIN（留空则仅解除）' : '设置 PIN' }}</label>
          <input v-model="lockDialog.newPin" type="password" class="form-input" placeholder="6-12 位字母或数字" autocomplete="off" />
          <!-- 二次确认只在「真的要设置新 PIN」时出现：首次开启必填；已锁时填了新 PIN 才出现，留空解除不打扰 -->
          <template v-if="showPinConfirm">
            <label class="text-sm">确认 PIN</label>
            <input v-model="lockDialog.confirmPin" type="password" class="form-input" placeholder="再输入一次，两次必须一致" autocomplete="off" />
          </template>
        </template>
      </div>
      <div class="pc-dialog-actions">
        <button type="button" class="btn" @click="lockDialog.open = false">取消</button>
        <button
          v-if="!lockDialog.recoverOpen"
          type="button"
          class="btn btn-primary"
          :disabled="busy"
          @click="confirmLockAction()"
        >
          {{ lockSubmitLabel }}
        </button>
      </div>
    </ModalShell>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { marketingApi } from '../../../shared/hostBridge'
import { useToast } from '@umi/plugin-sdk/client-official'
// 插件 UI 不 import 宿主组件（pluginUiHostImport ratchet 4/4；PROGRESS-4.0:3080 的显式例外），
// 弹窗用插件内 ModalShell 承载，二次确认的「取消/确认」语义与样式由页面自己保证。
import ModalShell from '../components/ModalShell.vue'
import {
  assessRisk,
  buildSavePlan,
  buildVersionView,
  decideLockAction,
  decideRecoveryAction,
  decideSaveRequest,
  diffDraft,
  initialDraft,
  lockGate,
  validateDraft,
  type LockActionDecision,
  type PromptRecordView,
  type PromptSpecView,
  type RecoveryActionDecision
} from '../promptEditor'

const { showToast } = useToast()

interface OverrideSummary {
  active: number
  revisionCount: number
  latestAt: number | null
}

const specs = ref<PromptSpecView[]>([])
const overrides = ref<Record<string, OverrideSummary>>({})
const lock = reactive({ locked: false })
const loadError = ref('')
const busy = ref(false)
// AI 优化进行中（独立于 busy，避免和保存态互相干扰）；draftIsAi 标记当前草稿是否来自 AI（保存时带 origin:'ai'）
const optimizing = ref(false)
const draftIsAi = ref(false)

// 分组（task 字段来自主进程 specView，用于展示归类）
const groups = computed(() => {
  const order: Array<{ key: string; label: string; hint: string; tasks: string[] }> = [
    { key: 'guard', label: '事实护栏', hint: '约束 AI 不许编造、只输出成品', tasks: ['advisor-qa', 'content-draft', 'shooting-script'] },
    { key: 'angle', label: '写作角度', hint: '决定三路文案的风格切入', tasks: ['content-draft'] },
    { key: 'platform', label: '平台规则与契约', hint: '发布方式与固定解析结构', tasks: ['platform-rule', 'shooting-script'] }
  ]
  return order
    .map((g) => {
      const groupSpecs = specs.value.filter((s) => {
        if (g.key === 'guard') return s.id.includes('.security')
        if (g.key === 'angle') return s.id.includes('.angle.')
        return s.id.startsWith('platform.') || s.id.endsWith('.contract')
      })
      return { ...g, specs: groupSpecs }
    })
    .filter((g) => g.specs.length)
})

// ── 详情/编辑状态 ──
const detail = reactive<{
  spec: PromptSpecView | null
  record: PromptRecordView | null
  currentBody: string
  draft: string
  pin: string
  defaultBody: string
}>({
  spec: null,
  record: null,
  currentBody: '',
  draft: '',
  pin: '',
  defaultBody: ''
})

const detailRisk = computed(() => (detail.spec ? assessRisk(detail.spec) : null))
// append 模式校验要把左侧只读默认段拼进来（与主进程落库口径一致）；full 直接核对草稿本体
const detailValidation = computed(() =>
  detail.spec
    ? validateDraft(detail.spec, detail.draft, {
        mode: detail.spec.edit === 'append' ? 'append' : 'full',
        defaultBody: detail.defaultBody
      })
    : { ok: false, errors: [] }
)
const detailDiff = computed(() => {
  if (!detail.spec) return { rows: [], hasChanges: false }
  // append：只对比补充段（active revision.body），默认段不变不参与 diff；full：对比生效全文
  if (detail.spec.edit === 'append') {
    const active = detail.record?.revisions.find((rev) => rev.v === detail.record?.active) ?? null
    return diffDraft(active ? active.body : '', detail.draft)
  }
  return diffDraft(detail.currentBody, detail.draft)
})
const detailVersionView = computed(() => buildVersionView(detail.record))
const isAppend = computed(() => detail.spec?.edit === 'append')
const draftCharCount = computed(() => detail.draft.trim().length)
const hasOverride = computed(() => Boolean(detail.record && detail.record.revisions.length))
const riskLevel = computed(() => detailRisk.value?.level ?? 'locked')

// append 模式红线落在只读默认段里，补充段本身不含红线是正常的，故按拼接后的整体判断
function fragmentMissing(fragment: string): boolean {
  const whole = isAppend.value ? `${detail.defaultBody}\n\n${detail.draft}` : detail.draft
  return !whole.includes(fragment)
}

function formatTime(at: number): string {
  if (!at) return '—'
  try {
    return new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return '—'
  }
}

async function loadAll(): Promise<void> {
  // 列表与锁状态分开兜错：list 失败也要把锁状态读回来。否则 lock.locked 停在未锁，
  // 弹窗按「首次设置」渲染（没有当前 PIN 输入框），用户在当前页任何位置都填不了旧 PIN，
  // 首次操作必被主进程判「旧 PIN 不正确」，只能重进页面——fail-closed 但会把人卡住。
  try {
    const res = await marketingApi().prompt.list()
    if (res?.ok) {
      specs.value = res.data.specs
      overrides.value = res.data.overrides ?? {}
      loadError.value = ''
    } else {
      loadError.value = res?.error?.message ?? '未知错误'
    }
  } catch (e) {
    loadError.value = (e as Error)?.message ?? String(e)
  }
  try {
    const lockRes = await marketingApi().prompt.lockStatus()
    if (lockRes?.ok) lock.locked = lockRes.data.locked === true
  } catch {
    /* 锁状态读不到就按未锁渲染；写操作仍由主进程校验兜底，不覆盖上面的列表错误 */
  }
}

async function openDetail(spec: PromptSpecView): Promise<void> {
  busy.value = true
  try {
    const res = await marketingApi().prompt.get(spec.id)
    if (!res?.ok) {
      // 加载失败不残留上一条 detail（避免弹窗里展示旧提示词）
      closeDetail()
      showToast(res?.error?.message ?? '加载提示词失败', 'error')
      return
    }
    detail.spec = spec
    detail.record = res.data.record
    detail.defaultBody = res.data.defaultBody
    detail.currentBody = res.data.resolution.text
    // append 只把「补充段」放进编辑框（默认段在左侧只读），full/无覆盖才放生效全文，避免默认段重复落库
    detail.draft = initialDraft(spec, res.data.record, res.data.resolution.text)
    detail.pin = ''
    draftIsAi.value = false
  } finally {
    busy.value = false
  }
}

function closeDetail(): void {
  detail.spec = null
  detail.record = null
  detail.currentBody = ''
  detail.draft = ''
  detail.defaultBody = ''
  detail.pin = ''
}

// ── 保存（高风险走插件内确认弹窗）──
const riskConfirm = reactive<{ open: boolean; title: string }>({ open: false, title: '' })

// ── AI 优化（2b）：只产草稿进编辑框，绝不自动落库；用户再走保存（origin='ai'）──
async function requestOptimize(): Promise<void> {
  if (!detail.spec || optimizing.value) return
  optimizing.value = true
  try {
    // 待优化基准：append 只优化补充段（detail.draft 即补充段），full 优化当前草稿全文
    const res = await marketingApi().prompt.optimize(detail.spec.id, {
      body: detail.draft,
      defaultBody: detail.defaultBody
    })
    if (!res?.ok) {
      // 按 code/reason 区分：用户取消单独提示、超长/缺红线给具体提示，其余走信封 message
      const reason = res?.error?.details?.reason
      if (reason === 'prompt-optimize-aborted') {
        showToast('已取消本次 AI 优化', 'warning')
      } else if (reason === 'PROMPT_OPTIMIZE_TOO_LONG') showToast('AI 优化结果超出 1.2× 长度上限，已拒绝采用，请重试或手动优化', 'warning')
      else if (reason === 'PROMPT_REQUIRED_FRAGMENT_MISSING') showToast('AI 优化丢失了必须保留的红线片段，已拒绝采用', 'warning')
      else showToast(res?.error?.message ?? 'AI 优化失败', 'error')
      return
    }
    // 记录草稿来自 AI；主进程在返回前已清理该任务的取消句柄
    detail.draft = res.data.draft.text
    // 标记草稿来自 AI；一旦用户手动改 textarea（@input）会自动回到 user 来源
    draftIsAi.value = true
    showToast('AI 优化草稿已填入，确认无误后请手动保存', 'success')
  } catch (e) {
    showToast((e as Error)?.message ?? 'AI 优化失败', 'error')
  } finally {
    optimizing.value = false
  }
}

// 取消在途 AI 优化：同一编辑面板同时只有一个 optimize 在途，abort 通道按「中止当前在途」处理；
// 主进程把中止翻译成 reason=prompt-optimize-aborted 的失败信封，由仍在 await 的 requestOptimize 接住提示。
async function cancelOptimize(): Promise<void> {
  if (!optimizing.value) return
  try {
    await marketingApi().prompt.abort()
  } catch {
    /* abort 尽力而为：通道异常时让 optimize 自身的失败/超时收尾，不额外弹窗干扰 */
  }
}

function requestSave(): void {
  if (!detail.spec) return
  // 两段式决策走纯函数：预检只拦 PIN/校验，高风险单独决定弹确认（修原静默 return 导致弹窗不可达的 P0）
  const decision = decideSaveRequest(detail.spec, detail.draft, {
    locked: lock.locked,
    pin: detail.pin,
    defaultBody: detail.defaultBody
  })
  if (decision.action === 'block') {
    if (decision.reason === 'PIN_REQUIRED') showToast('请先输入编辑锁 PIN', 'warning')
    else showToast('草稿未通过红线/长度校验，请先修正', 'warning')
    return
  }
  if (decision.action === 'confirm') {
    riskConfirm.title = detail.spec.title
    riskConfirm.open = true
    return
  }
  void doSave()
}

// 风险确认弹窗的确认动作：先关弹窗（ModalShell 不会自动关）再走原保存流程
function confirmRiskSave(): void {
  riskConfirm.open = false
  void doSave()
}

async function doSave(): Promise<void> {
  if (!detail.spec) return
  const plan = buildSavePlan(detail.spec, detail.draft, {
    confirmed: true,
    pin: detail.pin,
    locked: lock.locked,
    defaultBody: detail.defaultBody
  })
  if (!plan.allowed || !plan.plan) {
    showToast('保存计划未通过校验', 'error')
    return
  }
  busy.value = true
  try {
    const res = await marketingApi().prompt.save(plan.plan.id, {
      mode: plan.plan.mode,
      body: plan.plan.body,
      pin: plan.plan.pin,
      // 仅当草稿确实来自 AI 且之后未被手动改写时标 ai；其余手动保存一律 user
      origin: draftIsAi.value ? 'ai' : 'user'
    })
    if (!res?.ok) {
      showToast(res?.error?.message ?? '保存失败', 'error')
      return
    }
    showToast('已保存为新版本', 'success')
    await loadAll()
    await openDetail(detail.spec)
  } catch (e) {
    showToast((e as Error)?.message ?? '保存失败', 'error')
  } finally {
    busy.value = false
  }
}

// ── 回滚 / 还原（都走确认弹窗）──
const actionConfirm = reactive<{
  open: boolean
  title: string
  message: string
  onConfirm: () => void
}>({
  open: false,
  title: '',
  message: '',
  onConfirm: () => undefined
})

// 回滚/还原确认的确认动作：先关弹窗再执行待确认动作（ModalShell 不会自动关）
function confirmAction(): void {
  const run = actionConfirm.onConfirm
  actionConfirm.open = false
  run()
}

function requestRollback(version: number): void {
  if (!detail.spec) return
  const gate = lockGate({ locked: lock.locked, pin: detail.pin })
  if (gate.needPinForWrite && !gate.pinReady) {
    showToast('请先输入编辑锁 PIN', 'warning')
    return
  }
  actionConfirm.title = '回滚提示词版本'
  actionConfirm.message = `将把「${detail.spec.title}」的生效版本切换到 v${version}（只移动指针，历史版本不删除）。`
  actionConfirm.onConfirm = () => doRollback(version)
  actionConfirm.open = true
}

async function doRollback(version: number): Promise<void> {
  if (!detail.spec) return
  busy.value = true
  try {
    const res = await marketingApi().prompt.rollback(detail.spec.id, { version, pin: detail.pin || null })
    if (!res?.ok) {
      showToast(res?.error?.message ?? '回滚失败', 'error')
      return
    }
    showToast(`已回滚到 v${version}`, 'success')
    await loadAll()
    await openDetail(detail.spec)
  } catch (e) {
    showToast((e as Error)?.message ?? '回滚失败', 'error')
  } finally {
    busy.value = false
  }
}

function requestReset(): void {
  if (!detail.spec) return
  const gate = lockGate({ locked: lock.locked, pin: detail.pin })
  if (gate.needPinForWrite && !gate.pinReady) {
    showToast('请先输入编辑锁 PIN', 'warning')
    return
  }
  actionConfirm.title = '还原为内置默认'
  actionConfirm.message = `将清除「${detail.spec.title}」的全部自定义版本，恢复到系统内置提示词。此操作只清该条，不影响其它提示词。`
  actionConfirm.onConfirm = () => doReset()
  actionConfirm.open = true
}

async function doReset(): Promise<void> {
  if (!detail.spec) return
  busy.value = true
  try {
    const res = await marketingApi().prompt.reset(detail.spec.id, { pin: detail.pin || null })
    if (!res?.ok) {
      showToast(res?.error?.message ?? '还原失败', 'error')
      return
    }
    showToast('已还原为内置默认', 'success')
    await loadAll()
    closeDetail()
  } catch (e) {
    showToast((e as Error)?.message ?? '还原失败', 'error')
  } finally {
    busy.value = false
  }
}

// ── 编辑锁设置/解除 ──
const lockDialog = reactive({
  open: false,
  title: '',
  currentPin: '',
  newPin: '',
  confirmPin: '',
  // 忘记 PIN 的恢复区：恢复码 + 新 PIN 两次输入；恢复码对错由主进程判
  recoverOpen: false,
  recoveryCode: '',
  recoverPin: '',
  recoverConfirmPin: ''
})

// 二次确认输入框的显隐：首次开启必填；已锁时只有填了新 PIN（=改 PIN）才需要，留空解除不打扰
const showPinConfirm = computed(() => !lock.locked || lockDialog.newPin.trim().length > 0)
// 提交按钮文案跟着意图走：留空解除 ≠ 改 PIN，避免「填了新 PIN 却点了解除锁定」的误导
const lockSubmitLabel = computed(() => {
  if (!lock.locked) return '开启锁定'
  return lockDialog.newPin.trim() ? '修改 PIN' : '解除锁定'
})

function openLockDialog(): void {
  lockDialog.title = lock.locked ? '管理编辑锁（修改 PIN 或解除）' : '开启编辑锁'
  lockDialog.currentPin = ''
  lockDialog.newPin = ''
  lockDialog.confirmPin = ''
  lockDialog.recoverOpen = false
  lockDialog.recoveryCode = ''
  lockDialog.recoverPin = ''
  lockDialog.recoverConfirmPin = ''
  lockDialog.open = true
}

// 切换恢复区：展开时清掉可能残留的输入，避免把上一次的恢复码/新 PIN 留在 password 框里
function toggleRecovery(): void {
  lockDialog.recoverOpen = !lockDialog.recoverOpen
  if (lockDialog.recoverOpen) {
    lockDialog.recoveryCode = ''
    lockDialog.recoverPin = ''
    lockDialog.recoverConfirmPin = ''
  }
}

// 恢复区提交：先过纯逻辑前置校验（空/不一致/格式错留在弹窗里改），通过后再发 IPC。
// 恢复码是否正确不在这里判——那是主进程的职责，UI 只做表单完整性检查。
function confirmRecovery(): void {
  if (busy.value) return
  const decision = decideRecoveryAction({
    recoveryCode: lockDialog.recoveryCode,
    newPin: lockDialog.recoverPin,
    confirmPin: lockDialog.recoverConfirmPin
  })
  if (decision.action === 'block') {
    showToast(decision.message, 'warning')
    return
  }
  void doRecoveryReset(decision)
}

async function doRecoveryReset(decision: RecoveryActionDecision): Promise<void> {
  if (decision.action !== 'reset') return
  busy.value = true
  try {
    const res = await marketingApi().prompt.lockRecover({
      recoveryCode: decision.recoveryCode,
      pin: decision.pin
    })
    if (!res?.ok) {
      // 按 code/reason 分支：恢复码错单独提示，安全存储不可用给环境提示，其余走信封文案
      const code = res?.error?.code
      const reason = res?.error?.details?.reason
      if (code === 'PLUGIN_PERMISSION_DENIED' && reason === 'prompt-recovery-mismatch') {
        showToast('恢复密码不正确，无法重置 PIN', 'warning')
      } else if (code === 'SETUP_REQUIRED') {
        showToast(res?.error?.message ?? '当前环境不支持安全存储，无法重置 PIN', 'error')
      } else {
        showToast(res?.error?.message ?? '重置 PIN 失败', 'error')
      }
      return
    }
    // 成功才关窗：失败分支上面已 return，恢复区与已填内容都保留，改对恢复码再试即可
    lockDialog.open = false
    lockDialog.recoverOpen = false
    // 成功即清掉所有明文 PIN 输入（含切到恢复区前可能填过的常规字段），reactive 里不长期留值
    lockDialog.recoveryCode = ''
    lockDialog.recoverPin = ''
    lockDialog.recoverConfirmPin = ''
    lockDialog.currentPin = ''
    lockDialog.newPin = ''
    lockDialog.confirmPin = ''
    showToast('PIN 已重置，请用新 PIN 保存提示词', 'success')
    await loadAll()
  } catch (e) {
    showToast((e as Error)?.message ?? '重置 PIN 失败', 'error')
  } finally {
    busy.value = false
  }
}

// 编辑锁弹窗的确认动作：先过纯逻辑校验（不一致/格式错留在弹窗里改，不关窗、不丢已输入内容），
// 通过后**弹窗保持打开**再发 IPC——旧 PIN 打错时表单不丢，用户只需重输；成功路径才关窗。
function confirmLockAction(): void {
  if (busy.value) return
  const decision = decideLockAction({
    locked: lock.locked,
    currentPin: lockDialog.currentPin,
    newPin: lockDialog.newPin,
    confirmPin: lockDialog.confirmPin
  })
  if (decision.action === 'block') {
    showToast(decision.message, 'warning')
    return
  }
  void doLockAction(decision)
}

async function doLockAction(decision: LockActionDecision): Promise<void> {
  busy.value = true
  try {
    if (decision.action === 'clear') {
      const res = await marketingApi().prompt.lockClear({ pin: decision.pin })
      if (!res?.ok) {
        showToast(res?.error?.message ?? '解除锁定失败', 'error')
        return
      }
      // previouslyLocked=false 表示本来就没锁（幂等清除），文案如实区分，不误导成「刚解了锁」
      showToast(res.data?.previouslyLocked ? '编辑锁已解除' : '当前本来就未加锁', 'success')
    } else if (decision.action === 'set') {
      const res = await marketingApi().prompt.lockSet({ pin: decision.pin, oldPin: decision.oldPin })
      if (!res?.ok) {
        showToast(res?.error?.message ?? '设置编辑锁失败', 'error')
        return
      }
      // 这里读的是本次操作前的锁状态：原先已锁 → 改 PIN，原先未锁 → 首次开启
      showToast(lock.locked ? '编辑锁 PIN 已更新' : '编辑锁已开启', 'success')
    }
    // 成功才关窗：失败分支上面已 return，弹窗与已填内容都保留，重输旧 PIN 即可
    lockDialog.open = false
    await loadAll()
  } catch (e) {
    showToast((e as Error)?.message ?? '编辑锁操作失败', 'error')
  } finally {
    busy.value = false
  }
}

onMounted(loadAll)
</script>

<style scoped>
/* 页面骨架（根容器/页头）吃全局 .page-container/.page-head/.page-sub */
.pc-group {
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.pc-group-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  margin-bottom: var(--space-1);
}
.pc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-top: 1px solid var(--border);
}
.pc-row-title {
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
}
/* 徽标基类吃全局 .badge，本地只做语义修饰（不重定义 .badge） */
.pc-tag {
  font-weight: 400;
}
.pc-tag-locked {
  background: var(--danger-muted);
  color: var(--danger);
}
.pc-tag-custom {
  background: var(--info-muted);
  color: var(--info);
}
.pc-detail {
  width: min(960px, 94vw);
  max-height: 90vh;
  display: flex;
  flex-direction: column;
}
/* 详情抽屉头部：图标/标题在左、✕ 在右（全局 .modal-header 不带 space-between） */
.pc-detail-head {
  justify-content: space-between;
}
.pc-detail-head h4 {
  flex: 1;
}
.pc-detail-body {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.pc-locked-note {
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--danger-muted);
  color: var(--danger);
}
.pc-risk {
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.pc-risk-high {
  background: var(--danger-muted);
  border: 1px solid var(--danger-border);
}
.pc-risk-medium {
  background: var(--warning-muted);
  border: 1px solid var(--warning-border);
}
.pc-pin-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.pc-editor-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}
@media (max-width: 720px) {
  .pc-editor-grid {
    grid-template-columns: 1fr;
  }
}
.pc-col-head {
  margin-bottom: var(--space-1);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.pc-pre {
  margin: 0;
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--surface-1);
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}
.pc-char {
  font-variant-numeric: tabular-nums;
}
.pc-col-tools {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.pc-ai-btn {
  white-space: nowrap;
}
/* 插件内弹窗的按钮行：右对齐、取消在左确认在右（与宿主 ConfirmDialog 的布局口径一致） */
.pc-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
/* 取消优化按钮：警示色描边，和「发起优化」的主操作在视觉上区分，降低误触预期 */
.pc-ai-cancel {
  color: var(--red);
  border-color: var(--red);
}
.pc-char-bad {
  color: var(--red);
  font-weight: 600;
}
.pc-fragments ul {
  margin: var(--space-1) 0 0;
  padding-left: var(--space-3);
}
.pc-frag-ok {
  color: var(--success);
}
.pc-frag-miss {
  color: var(--danger);
  font-weight: 600;
}
.pc-errors {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--red);
}
.pc-diff-pre {
  max-height: 220px;
}
.pc-diff-same {
  color: var(--text-muted);
}
.pc-diff-add {
  color: var(--success);
}
.pc-diff-del {
  color: var(--red);
}
.pc-versions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pc-version-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px 0;
  border-top: 1px solid var(--border-muted);
}
.pc-version-v {
  font-weight: 600;
  min-width: 36px;
}
.pc-version-active {
  color: var(--info);
}
.pc-version-meta {
  flex: 1;
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.pc-lock-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
/* 忘记 PIN 的恢复区：与常规表单用虚线分隔，降低「日常改 PIN」时误入的概率 */
.pc-recover-entry {
  display: flex;
  justify-content: flex-start;
}
.pc-recover-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: var(--space-2);
  border-top: 1px dashed var(--border-muted);
}
.pc-recover-code {
  word-break: break-all;
  color: var(--info);
}
.pc-recover-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: var(--space-2);
}
.pc-load-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.pc-load-error .btn {
  margin-left: auto;
  flex: 0 0 auto;
}
</style>
