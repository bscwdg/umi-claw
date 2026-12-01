// plugins/marketing/main/ipc/hot.ts —— 热点雷达面 IPC（PLAN-2.0.md Commit 11）
//
// §五 hot 面：list(projectId,{platform,force?,skipCollect?,windowHours?}) / get(topicId) /
// refresh() / score(projectId, platform, {force?, limit?, topicId?})（Commit 12：AI 懒评分，
// v1.34 默认只评平台名次前 5，其余点列表项逐条分析）+ settings:get / settings:save
// （v1.34 采集排班：间隔 1–6 小时 + 休眠窗，落插件配置，改完下次 tick 即生效）。
// 采集是主进程定时/唤醒触发的后台行为，不经 IPC 直接启动子进程——refresh 只是
// 「忽略时间差立即采一轮」的薄封装（手动刷新不受休眠窗限制）。
//
// 失败统一信封：{ ok:false, error:{code,message,details?} }（与 content/advisor 同构）。
// listRadar 内部已按 §六「整体失败降级裸榜」处理：采集全败也返回库内热点 + lastError，
// 只有参数错误才回失败信封。

import type { IpcMainInvokeEventLike as IpcMainInvokeEvent } from './ipcTypes'
import { channelHandleEvent } from './channelRegistrar'
import { AppError, toErrorEnvelope, ERROR_CODES, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import type { HotManager, RadarView, HotTopicRow, HotCollectStatus } from '../../domain/hotManager'
import {
  HOT_SCHEDULE_CONFIG_KEY,
  normalizeHotSchedule,
  type HotSchedule
} from '../../domain/hotManager'
import type { HotScoreManager, HotScoreBatchResult } from '../../domain/hotScoreManager'

export type HotIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_HOT_CHANNELS = {
  list: 'marketing:hot:list',
  get: 'marketing:hot:get',
  refresh: 'marketing:hot:refresh',
  score: 'marketing:hot:score',
  settingsGet: 'marketing:hot:settings:get',
  settingsSave: 'marketing:hot:settings:save'
} as const

/**
 * 插件配置窄接口（与 kernel PluginConfigApi 结构兼容）。
 * 不 import kernel 类型：这里只需要读写一个键，避免 IPC 层多一条跨层依赖。
 */
export interface HotSettingsConfigLike {
  get<T = unknown>(key: string): T | undefined
  set(key: string, value: unknown): void
}

export interface RegisterHotIpcOptions {
  /** 插件配置服务；缺省时 settings 通道返回「不可用」失败信封（不影响 list/refresh/score） */
  config?: HotSettingsConfigLike | null
}

let registeredManager: HotManager | null = null
let registeredConfig: HotSettingsConfigLike | null = null

async function wrap<T>(fn: () => Promise<T>): Promise<HotIpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

function handle(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<HotIpcResult<unknown>>
): void {
  channelHandleEvent(channel, fn)
}

/** 读取当前排班（配置缺省/损坏一律回落默认：1 小时、不休眠） */
function readSchedule(): HotSchedule {
  const raw = registeredConfig ? registeredConfig.get<Partial<HotSchedule>>(HOT_SCHEDULE_CONFIG_KEY) : null
  return normalizeHotSchedule(raw ?? null)
}

export function registerHotIpc(
  manager: HotManager,
  scoreManager: HotScoreManager,
  options: RegisterHotIpcOptions = {}
): void {
  registeredManager = manager
  registeredConfig = options.config ?? null
  handle(MARKETING_HOT_CHANNELS.list, (_e, projectId: string, options?: { platform?: string | null; force?: boolean; skipCollect?: boolean; windowHours?: number }) =>
    wrap<RadarView>(() => registeredManager!.listRadar(projectId, options || {}))
  )
  handle(MARKETING_HOT_CHANNELS.get, (_e, topicId: string) =>
    wrap<HotTopicRow>(() => registeredManager!.getTopic(topicId))
  )
  handle(MARKETING_HOT_CHANNELS.refresh, () =>
    wrap<HotCollectStatus>(() => registeredManager!.refresh())
  )
  handle(
    MARKETING_HOT_CHANNELS.score,
    (
      _e,
      projectId: string,
      platform: string,
      scoreOptions?: { force?: boolean; limit?: number; topicId?: string | null }
    ) => wrap<HotScoreBatchResult>(() => scoreManager.scoreBatch(projectId, platform, scoreOptions || {}))
  )
  handle(MARKETING_HOT_CHANNELS.settingsGet, () => wrap<HotSchedule>(() => Promise.resolve(readSchedule())))
  handle(MARKETING_HOT_CHANNELS.settingsSave, (_e, input?: Partial<HotSchedule>) =>
    wrap<HotSchedule>(() => {
      if (!registeredConfig) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '插件配置服务不可用，无法保存雷达采集设置')
      }
      // 归一化 = 校验 + 夹紧（间隔 1–6；非法/相等休眠窗按不休眠处理），不把坏值落盘
      const next = normalizeHotSchedule(input ?? null)
      registeredConfig.set(HOT_SCHEDULE_CONFIG_KEY, next)
      return Promise.resolve(next)
    })
  )
}

/** before-quit 调用：杀掉在途 collector 短命子进程 */
export function abortHotCollectors(): number {
  return registeredManager ? registeredManager.cancelActiveCollectors() : 0
}
