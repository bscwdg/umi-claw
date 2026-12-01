<template>
  <transition name="fade">
    <div v-if="visible" ref="overlayEl" class="work-notice-overlay" role="dialog" aria-modal="true" aria-labelledby="work-notice-title" tabindex="-1">
      <div class="work-notice-card">
        <div class="work-notice-head">
          <h2 id="work-notice-title">工作须知</h2>
          <button
            v-if="review && noticeLoaded"
            class="btn btn-icon btn-sm"
            title="关闭"
            @click="closeNoticeReview"
          >✕</button>
        </div>

        <!-- 状态未读到：先挡住工作区（门禁宁严勿松，避免首帧可操作） -->
        <template v-if="!noticeLoaded">
          <p class="work-notice-lead">正在读取工作须知状态…</p>
          <div class="work-notice-actions">
            <button class="btn" @click="leave">返回控制台</button>
          </div>
        </template>

        <template v-else>
          <p class="work-notice-lead">使用工作区前，请先了解以下事项。</p>

          <div class="work-notice-body">
            <p>
              工作资料库在 AI 处理时，预算内会<strong>整库</strong>纳入请求；超出上下文预算才裁剪，
              并在「AI 的世界」里标注。
            </p>
            <ul>
              <li>日报提醒默认开启，到点会自动生成日报草稿（调用模型）；开启「OpenClaw 当日总结」后，日报前 30 分钟会自动查询。</li>
              <li>到点提醒可外发到已绑定渠道，只发不含日报/记录正文的短提示（可能含待办标题）；日报正文需你在「报告」页确认后才外传。</li>
              <li>撤销同意后工作区界面立即不可用：到点提醒仍会在本机通知，但不会调用模型、不会外发渠道；本须知不影响 OpenClaw 启动（那只受应用「用户协议」管）；本地数据不会被删除。</li>
            </ul>

            <div class="work-notice-risk">
              <h3>⚠️ 风险提示</h3>
              <ul>
                <li>请勿上传或粘贴<strong>内部资料、保密资料、客户隐私数据</strong>；确需处理请先脱敏，并确认你有权提供给第三方。</li>
                <li>你上传/选中的文档与上下文会随 AI 请求发送给模型服务商，<strong>服务商可能留存这些内容</strong>，本应用无法删除服务商侧的副本。</li>
                <li>不同服务商的用户协议与数据条款不同，请到<strong>其官网</strong>查阅模型/服务协议；切换服务商后同样适用。</li>
                <li>本应用不做自动脱敏或内容审查，AI 输出也可能不准确，重要结论请人工核对。</li>
              </ul>
            </div>
          </div>

          <label v-if="!review" class="work-notice-agree">
            <input
              type="checkbox"
              :checked="checked"
              @change="checked = ($event.target as HTMLInputElement).checked"
            />
            <span>我已阅读并同意本工作须知</span>
          </label>

          <p v-if="error" class="work-notice-error">{{ error }}</p>

          <div class="work-notice-actions">
            <template v-if="review">
              <button class="btn" @click="closeNoticeReview">关闭</button>
            </template>
            <template v-else>
              <button class="btn" @click="leave">返回控制台</button>
              <button class="btn btn-primary" :disabled="!checked || saving" @click="agree">
                {{ saving ? '保存中…' : '同意并继续' }}
              </button>
            </template>
          </div>
        </template>
      </div>
    </div>
  </transition>
</template>

<script setup lang="ts">
// 工作须知门禁（插件内容区遮罩）：
//   1. 只在 /work/* 路由出现（侧栏仍可离开工作区，不锁死应用）；
//   2. 未同意时阻断整个工作区；同意按钮写插件库工作须知状态，**不碰宿主 consent**；
//   3. 工作设置「查看全文」用复核模式打开（只读、可关闭）；
//   4. 遮罩出现时给内容区其它节点加 inert（键盘/读屏也不能穿透），同意后接续首启向导。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { openWizard } from '../../../../plugin-sdk/src/client-official'
import {
  agreeWorkNotice,
  closeNoticeReview,
  isOnboardingCompleted,
  noticeAgreed,
  noticeLoaded,
  noticeReviewOpen,
  refreshWorkNotice
} from '../composables/useWorkNoticeGate'

const route = useRoute()
const router = useRouter()

const checked = ref(false)
const saving = ref(false)
const error = ref('')
const overlayEl = ref<HTMLElement | null>(null)

const review = computed(() => noticeReviewOpen.value)
const isWorkRoute = computed(() => String(route?.path ?? '').startsWith('/work'))
const visible = computed(() => {
  if (!isWorkRoute.value) return false
  // 复核模式只在状态读到后显示（设置页本身要同意后才能进）
  if (review.value) return noticeLoaded.value
  // 状态未读到：先挡住工作区（门禁宁严勿松，避免首帧可操作）；
  // 读失败会由 composable 落成「未同意」，继续挡住。
  if (!noticeLoaded.value) return true
  return !noticeAgreed.value
})

/**
 * 遮罩出现时把内容区其它节点设为 inert：视觉遮挡之外，键盘 Tab / 读屏也不能操作底层页面。
 * 遮罩本身是 .content 的子节点，跳过它自己；Node 侧测试环境无 document 时安全 no-op。
 */
function applyInert(on: boolean): void {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
  const content = document.querySelector('.content')
  if (!content) return
  for (const child of Array.from(content.children)) {
    const el = child as HTMLElement
    if (overlayEl.value && el.contains(overlayEl.value)) continue
    try {
      el.inert = on
    } catch {
      /* 老环境不支持 inert：视觉遮挡仍在 */
    }
  }
}

watch(
  visible,
  (v) => {
    applyInert(v)
    if (v) {
      void nextTick(() => {
        const el = overlayEl.value
        // 宿主渲染器（验收用的对象树）没有 focus()：有则聚焦，无则跳过
        if (el && typeof el.focus === 'function') el.focus()
      })
    }
  },
  { immediate: true }
)

onMounted(() => {
  // 强制回读：遮罩可能随插件停用/重启用重新挂载，模块级状态可能是旧的
  void refreshWorkNotice(true)
})

onUnmounted(() => {
  // 插件停用/卸载时收口复核态与 inert，避免下次启用时残留只读遮罩
  applyInert(false)
  closeNoticeReview()
})

// 每次进入工作区复核一次：撤销可能发生在别处（设置页/另一窗口）
watch(
  () => route?.path,
  (p) => {
    const path = String(p ?? '')
    if (path.startsWith('/work')) {
      // 复核态只在设置页有意义：离开设置页即收口，避免只读遮罩跟着走
      if (review.value && !path.startsWith('/work/settings')) closeNoticeReview()
      void refreshWorkNotice(true)
      // 路由切换会换掉 router-view 的根节点：新节点没有 inert，等它渲染完重新施加
      void nextTick(() => applyInert(visible.value))
    } else if (review.value) {
      // 离开工作区时收口复核态，否则遮罩会跟到别的页面
      closeNoticeReview()
    }
  }
)

async function agree(): Promise<void> {
  if (!checked.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    await agreeWorkNotice()
    // 首启向导会写 work 数据，必须等须知同意后才接续打开（由本遮罩负责收口）
    if (!(await isOnboardingCompleted())) openWizard()
  } catch (e: any) {
    error.value = e?.message ?? '保存失败，请重试'
  } finally {
    saving.value = false
  }
}

/** 不同意也能离开工作区：回控制台，应用其它模块照常可用 */
function leave(): void {
  void router.push('/dashboard')
}
</script>

<style scoped>
/* 固定覆盖内容区（侧栏在侧：left=侧栏宽、top=标题栏高），不随内容滚动漂移；
   侧栏仍可点，用户可随时离开工作区。z-index 取 --z-banner，低于全局弹窗/确认框。 */
.work-notice-overlay {
  position: fixed;
  top: var(--titlebar-h);
  left: var(--sidebar-w);
  right: 0;
  bottom: 0;
  z-index: var(--z-banner);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-6);
  background: var(--bg-base);
  overflow-y: auto;
}
.work-notice-card {
  width: 100%;
  max-width: 680px;
  margin: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-6);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}
.work-notice-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}
.work-notice-head h2 {
  margin: 0;
  font-size: var(--text-xl);
}
.work-notice-lead {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.work-notice-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
}
.work-notice-body > p {
  margin: 0;
}
.work-notice-body ul {
  margin: 0;
  padding-left: var(--space-5);
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.work-notice-risk {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  background: var(--warning-muted);
  border: 1px solid var(--warning-border);
  border-radius: var(--radius-sm);
}
.work-notice-risk h3 {
  margin: 0;
  color: var(--warning);
  font-size: var(--text-sm);
}
.work-notice-risk ul {
  color: var(--text-primary);
}
.work-notice-agree {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  cursor: pointer;
}
.work-notice-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--text-sm);
}
.work-notice-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
</style>
