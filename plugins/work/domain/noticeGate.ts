// plugins/work/domain/noticeGate.ts —— 工作须知门禁下的自动任务（pusher / 日报自动生成 / 当日总结）
//
// 为什么单独成模块：门禁必须能被**行为级**验收（假 notice + 假依赖，断言未同意时零调用），
// 而 runtime.ts 会把 mammoth/pdfjs 等解析链一起打进测试 bundle（纯 Node import 直接炸）。
// 本模块只依赖类型，可单独 bundle；runtime 只负责把门禁件注入 reminder。

import type { DailyDraftResult, DailySummaryResult, Pusher } from './reminderManager'
import type { WorkNoticeManager } from './noticeManager'

/** 自动任务依赖（测试注入假实现） */
export interface NoticeGatedAutoTaskDeps {
  pusher: Pusher
  generateDailyDraft: () => Promise<DailyDraftResult>
  summarizeDaily: () => Promise<DailySummaryResult>
}

export interface NoticeGatedAutoTasks {
  pusher: Pusher
  generateDailyDraft: () => Promise<DailyDraftResult>
  summarizeDaily: () => Promise<DailySummaryResult>
}

/**
 * 工作须知门禁下的自动任务。
 *
 * 口径：未同意（含读状态抛错）→ 不调模型、不外发渠道；本地通知不经过本门禁。
 * 通过 export 给验收直接行为执行，防止「先外发后判」这类回归只靠 grep 挡不住。
 */
export function createNoticeGatedAutoTasks(
  notice: Pick<WorkNoticeManager, 'status'>,
  deps: NoticeGatedAutoTaskDeps
): NoticeGatedAutoTasks {
  const agreed = async (): Promise<boolean> => {
    try {
      return (await notice.status()).agreed
    } catch {
      return false
    }
  }

  return {
    pusher: async (id, payload, dest) => {
      if (!(await agreed())) return { ok: false, message: '工作须知未同意，已跳过外发' }
      return deps.pusher(id, payload, dest)
    },
    generateDailyDraft: async () => {
      if (!(await agreed())) return { status: 'error', message: '工作须知未同意，已跳过自动生成' }
      return deps.generateDailyDraft()
    },
    summarizeDaily: async () => {
      if (!(await agreed())) {
        return { status: 'skipped', reason: 'disabled', date: new Date().toISOString().slice(0, 10) }
      }
      return deps.summarizeDaily()
    }
  }
}
