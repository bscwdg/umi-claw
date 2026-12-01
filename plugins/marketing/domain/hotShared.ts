// hotShared.ts —— 热点采集（11）与 AI 评分（12）共用的纯工具
//
// 两个 manager 都分页读表（worker 单次硬上限 5000），也都按 heat/rank 给热点排序——
// 抽到这里只有一份真相，避免「5000 截断假设」与排序口径在四处拷贝里漂移（12 复审 6/8）。

import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import type { MarketingDatabase } from './database'

/** 跨源 AI 事件聚类映射的持久化 key（app_meta；hotEventClusterer 写、hotManager 读） */
export const HOT_EVENT_CLUSTERS_META = 'hot.event_clusters'

// ── 标题归一化 / 跨源同事件兜底（hotManager 展示 & hotEventClusterer 共用） ─────
//
// 只用**保守规则**（归一化全等 / 包含）做兜底；真正的语义同事件由 AI 聚类负责。
// 不用 LCS/Dice：实测「第一集/第二集」「判三年/判十年」「火灾/坠楼」会被高相似度误并，
// 展示层宁可少合并，也不能把两个事实并成一条（会把评分/reason 挂到错主题上）。

/** 兜底规则的最小标题长度：过短标题只信归一化全等 */
export const EVENT_MIN_TITLE_CHARS = 8

/** 同源内标题归一化（也用于跨源兜底比较） */
export function normalizeTitle(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/^[\s#:：|丨·•\-—]*(?:热榜|热搜|热点|榜单|话题榜|实时热点)[\s#:：]*/, '')
    .replace(/[\s\u00a0\u200b\u200c\u200d\ufeff]+/g, '')
    .replace(/[^0-9a-z\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, '')
}

/** 已归一化标题的保守同事件判断（cluster 内循环用，避免每对重复跑正则） */
export function normalizedTitlesLikelySameEvent(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const minLen = Math.min(a.length, b.length)
  if (minLen < EVENT_MIN_TITLE_CHARS) return false
  return a.includes(b) || b.includes(a)
}

/** 原始标题的保守同事件判断（纯函数导出，验收可直接打真源码） */
export function titlesLikelySameEvent(a: string, b: string): boolean {
  return normalizedTitlesLikelySameEvent(normalizeTitle(a), normalizeTitle(b))
}

/** worker 单页硬上限（db-worker.mjs opList limit 上限） */
export const DB_PAGE_SIZE = 5000
/** 分页保险丝：50 万行还没读完一定是哪里坏了 */
export const DB_MAX_PAGES = 100

/**
 * 分页拉全一张表。
 * 采集/清理/评分路径绝不能假设「5000 行装得下」：截断会让旧指纹走 INSERT 撞 UNIQUE（C1）、
 * 引用集漏判击穿 v1.11 例外（C2）、雷达漏行（A5）、评分漏候选。
 */
export async function listAllRows<T>(
  database: Pick<MarketingDatabase, 'request'>,
  table: string,
  where?: Record<string, unknown>
): Promise<T[]> {
  const out: T[] = []
  for (let page = 0; page < DB_MAX_PAGES; page += 1) {
    const rows = await database.request<T[]>(table + '.list', {
      where: where ?? {},
      limit: DB_PAGE_SIZE,
      offset: page * DB_PAGE_SIZE
    })
    const list = Array.isArray(rows) ? rows : []
    out.push(...list)
    if (list.length < DB_PAGE_SIZE) return out
  }
  throw new AppError(ERROR_CODES.DB_ERROR, table + ' 行数超过 ' + DB_PAGE_SIZE * DB_MAX_PAGES + '，停止处理以防失控')
}

/** 可排序的热点形状（采集行、评分视图都满足） */
export interface HeatRankRow {
  heat: number | null
  rank: number | null
  last_seen_at: number
}

/**
 * 榜单统一排序：heat 高者优先 → rank 靠前者优先 → last_seen 新者优先。
 * 采集雷达（cmpBoard）、评分选批、今日建议平分兜底共用这一份口径。
 */
export function compareHeatRank(a: HeatRankRow, b: HeatRankRow): number {
  const ha = typeof a.heat === 'number' ? a.heat : -1
  const hb = typeof b.heat === 'number' ? b.heat : -1
  if (ha !== hb) return hb - ha
  const ra = typeof a.rank === 'number' ? a.rank : 9999
  const rb = typeof b.rank === 'number' ? b.rank : 9999
  if (ra !== rb) return ra - rb
  return b.last_seen_at - a.last_seen_at
}

/**
 * 选批排序（v1.34）：**平台名次靠前优先**，无 rank 排最后；平分再按热度/最新。
 * 默认「按平台名次取前 5」的自动分析与手动「重新分析前 5」共用这一份；
 * 列表「待分析」组排序在 UI 侧有一份同口径实现（双端由 hotscore 静态断言锁定）。
 */
export function compareRankHeat(a: HeatRankRow, b: HeatRankRow): number {
  const ra = typeof a.rank === 'number' ? a.rank : 9999
  const rb = typeof b.rank === 'number' ? b.rank : 9999
  if (ra !== rb) return ra - rb
  return compareHeatRank(a, b)
}
