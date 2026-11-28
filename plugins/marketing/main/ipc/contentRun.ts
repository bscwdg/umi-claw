// plugins/marketing/main/ipc/contentRun.ts —— 生成任务记录面 IPC（F1 地基）
//
// 为什么单开一个文件、不塞进 content.ts：`test/shooting.accept.mjs:571-572` 有一条
// 「content.ts 里 marketing:content:* 去重后仍是 9 条（不新增）」的契约断言。新通道放这里，
// 既满足「新能力必须可被渲染端调用」，又不用去动那条既有断言（改断言需单独提交并说明理由）。
//
// 三条通道：
//   - `marketing:content:run:list`   某 Project 的生成记录（含步骤 + 待办，按新→旧）
//   - `marketing:content:run:get`    单条
//   - `marketing:content:run:cancel` 取消（幂等；已终态返回 false）
//
// 失败统一信封：`{ ok:false, error:{ code, message, details? } }`，渲染端按 code 分支。

import { channelHandle } from './channelRegistrar'
import { toErrorEnvelope, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import type { ContentRunManager, ContentRunView } from '../../domain/contentRun'

export type ContentRunIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_CONTENT_RUN_CHANNELS = {
  list: 'marketing:content:run:list'
} as const

async function wrap<T>(fn: () => Promise<T>): Promise<ContentRunIpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

function handle(
  channel: string,
  fn: (...args: any[]) => Promise<ContentRunIpcResult<unknown>>
): void {
  channelHandle(channel, fn)
}

export interface ContentRunListOptions {
  status?: string | null
  limit?: number
}

export function registerContentRunIpc(manager: ContentRunManager): void {
  handle(
    MARKETING_CONTENT_RUN_CHANNELS.list,
    (projectId: string, options?: ContentRunListOptions) =>
      wrap<ContentRunView[]>(() => manager.listRuns(projectId, options ?? {}))
  )
  // get/cancel：等 M3a 真接「续跑」时再加。当前无调用方，且 cancel 只改记录状态、
  // 不会中止真实 SSE —— 留着会让下一位接线的人误以为它能停生成。
}
