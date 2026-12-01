// plugins/work/domain/noticeManager.ts —— 工作须知同意状态（插件自有，仅门禁工作区）
//
// 为什么归插件自己而不是宿主 consent：
//   应用「用户协议」是产品级闸门（宿主单源，不同意整个应用不能用），工作「须知」只
//   约束工作区（资料库整库随请求外发、日报到点自动生成、到点外发短提示），作用域不同。
//   两套状态刻意不双写、不联动——复活 4.1.1 之前那种「两边不同步」的缺陷。
//
// 键名**不复用** wizard_consent：那是升级用户「应用协议」的迁移来源，混用会让宿主
// 把「须知同意」误读成「应用协议同意」。缺少记录 = 未同意（老用户升级后第一次进
// 工作区弹一次，不做默认同意）。

import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import type { WorkDatabase } from './database'

/** 工作须知同意时间（毫秒）；存在即已同意 */
export const WORK_NOTICE_META = { AGREED_AT: 'work_notice_agreed_at' } as const

export interface WorkNoticeStatus {
  agreed: boolean
  agreedAt: number | null
}

export interface WorkNoticeManagerOptions {
  database: WorkDatabase
  now?: () => number
}

export interface WorkNoticeManager {
  status(): Promise<WorkNoticeStatus>
  /** 同意：重复同意保留首次时间（与 consent 服务同口径） */
  grant(): Promise<{ agreed: true; agreedAt: number }>
  /** 撤销：清记录；工作区立即不可用（不碰应用协议、不碰网关） */
  revoke(): Promise<{ agreed: false }>
}

export function createWorkNoticeManager(options: WorkNoticeManagerOptions): WorkNoticeManager {
  if (!options || typeof options !== 'object') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'WorkNoticeManager 需要注入式依赖配置')
  }
  if (!options.database || typeof options.database.metaGet !== 'function') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'WorkNoticeManager 缺少依赖: database')
  }
  const database = options.database
  const now = options.now ?? (() => Date.now())

  return {
    async status() {
      const raw = await database.metaGet(WORK_NOTICE_META.AGREED_AT)
      const at = Number(raw ?? 0) || null
      return { agreed: at !== null, agreedAt: at }
    },

    async grant() {
      const prev = Number((await database.metaGet(WORK_NOTICE_META.AGREED_AT)) ?? 0) || 0
      const at = prev || now()
      await database.metaSet(WORK_NOTICE_META.AGREED_AT, String(at))
      return { agreed: true, agreedAt: at }
    },

    async revoke() {
      await database.metaSet(WORK_NOTICE_META.AGREED_AT, null)
      return { agreed: false }
    }
  }
}
