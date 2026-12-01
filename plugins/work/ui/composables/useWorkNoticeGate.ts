// plugins/work/ui/composables/useWorkNoticeGate.ts —— 工作须知状态（插件内模块级单例）
//
// 为什么不用 pinia：与 useAgreementGate 同口径——组件级验收（test/ui.accept）挂单页时
// 没有 pinia 实例；模块级 ref 在真机里天然共享（工作区遮罩与工作设置卡必须看到同一份状态）。
//
// 读不到状态时按**未同意**处理：门禁宁严勿松（工作区里会外发资料库内容）。

import { ref } from 'vue'
import { workApi } from '../../../shared/hostBridge'

/** 已同意工作须知（UI 展示用；权威仍以 work:notice:status 为准） */
export const noticeAgreed = ref(false)
/** 同意时间（毫秒；未同意为 null） */
export const noticeAt = ref<number | null>(null)
/** 是否已从主进程读过一次（避免首帧闪遮罩） */
export const noticeLoaded = ref(false)
/** 复核模式（工作设置「查看全文」打开；可关闭） */
export const noticeReviewOpen = ref(false)

let loading: Promise<void> | null = null

export function syncWorkNotice(agreed: boolean, at: number | null): void {
  noticeAgreed.value = agreed
  noticeAt.value = at
  noticeLoaded.value = true
}

/** 拉取工作须知状态（并发去重；force=true 用于路由进入时复核撤销） */
export async function refreshWorkNotice(force = false): Promise<void> {
  if (loading) return loading
  if (noticeLoaded.value && !force) return
  loading = (async () => {
    try {
      const s = await workApi().notice.status()
      syncWorkNotice(Boolean(s?.agreed), s?.agreedAt ?? null)
    } catch {
      // 读不到按未同意处理：不静默放行
      syncWorkNotice(false, null)
    } finally {
      loading = null
    }
  })()
  return loading
}

/** 同意工作须知：写插件库后同步共享状态（遮罩立即消失） */
export async function agreeWorkNotice(): Promise<void> {
  const r = await workApi().notice.grant()
  syncWorkNotice(true, r?.agreedAt ?? Date.now())
}

/** 撤销工作须知：清记录并同步（遮罩立即出现） */
export async function revokeWorkNotice(): Promise<void> {
  await workApi().notice.revoke()
  syncWorkNotice(false, null)
}

export function openNoticeReview(): void {
  noticeReviewOpen.value = true
}

export function closeNoticeReview(): void {
  noticeReviewOpen.value = false
}

/** 同意时间格式化（与协议弹窗同口径；不引入日期库） */
export function formatNoticeAt(ms: number | null): string {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 首次启动向导是否已完成。
 *
 * 门槛在 work 插件内：向导会写 work 数据（画像/资料库/待办），必须在工作须知同意后才开；
 * 通道不可用/读失败按「已完成」处理（不额外弹向导，绝不阻塞工作区）。
 */
export async function isOnboardingCompleted(): Promise<boolean> {
  try {
    const s = await workApi().wizard.status()
    return Boolean(s?.completed)
  } catch {
    return true
  }
}
