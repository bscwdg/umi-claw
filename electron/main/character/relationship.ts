// electron/main/character/relationship.ts —— 关系引擎（C05，纯逻辑可测）
//
// 规则写死在常量表里（PLAN-FISH-CHARACTER §5.2：不做后台可调）：
// - 事件 → 三轴增量；每日上限；refId 幂等（默认 7 天窗口）；
// - 阶段只升不降；跨天重置日计数；首日互动累计连续天数；
// - 模型只提议、宿主按白名单 × 上限应用（C06 接模型信号时复用）。
//
// 不依赖 electron / fs：输入状态快照 + 事件 + 上下文，输出新状态与结果。

import type { CharacterHistoryEntry, CharacterState } from './types'

export type RelationshipEventType =
  | 'chat.message'
  | 'voice.listen'
  | 'voice.request'
  | 'interact.pat'
  | 'interact.feed'
  | 'day.streak'
  | 'milestone'
  | 'teach.fact'

export interface RelationshipEvent {
  type: RelationshipEventType
  /** 幂等键（同一条消息/同一次里程碑重复上报只算一次） */
  refId?: string
  at?: number
}

export interface RelationshipRule {
  familiarity: number
  intimacy: number
  dailyCap: number
}

export const RELATIONSHIP_RULES: Record<RelationshipEventType, RelationshipRule> = {
  'chat.message': { familiarity: 1, intimacy: 1, dailyCap: 20 },
  'voice.listen': { familiarity: 1, intimacy: 0, dailyCap: 10 },
  'voice.request': { familiarity: 0, intimacy: 1, dailyCap: 3 },
  // 摸头是亲密度互动（用户 2026-12 口径：摸头亲密度 +1）；熟悉度靠聊天/连续互动
  'interact.pat': { familiarity: 0, intimacy: 1, dailyCap: 10 },
  'interact.feed': { familiarity: 0, intimacy: 1, dailyCap: 5 },
  'day.streak': { familiarity: 1, intimacy: 0, dailyCap: 1 },
  milestone: { familiarity: 3, intimacy: 2, dailyCap: 3 },
  'teach.fact': { familiarity: 0, intimacy: 1, dailyCap: 5 }
}

/** 每日净增上限（所有事件合计）：熟悉度 +20 / 亲密度 +10（用户 2026-12 口径） */
export const FAMILIARITY_DAILY_CAP = 20
export const INTIMACY_DAILY_CAP = 10
/** 未回消息衰减：12h 未回 → -1；连续第 1/2/3 天 -1/-2/-3，每天最多一次、最多 -3 */
export const NO_REPLY_IDLE_MS = 12 * 3_600_000
export const NO_REPLY_DECAY_MAX_PER_DAY = 3
/** 状态历史：保留最近 200 条 / 30 天（写入 STATE.md 最近 5 条 + 今日净变化） */
export const STATE_HISTORY_LIMIT = 200
export const STATE_HISTORY_RETENTION_MS = 30 * 86_400_000

/** 阶段阈值（按熟悉度，只升不降） */
export const STAGE_THRESHOLDS: Array<{ stage: CharacterState['stage']; minFamiliarity: number }> = [
  { stage: 4, minFamiliarity: 90 },
  { stage: 3, minFamiliarity: 60 },
  { stage: 2, minFamiliarity: 30 },
  { stage: 1, minFamiliarity: 10 },
  { stage: 0, minFamiliarity: 0 }
]

export const STAGE_UNLOCKS: Record<number, string[]> = {
  1: ['称昵称'],
  2: ['收集贝壳', '摸头'],
  3: ['一个秘密'],
  4: ['进阶称呼']
}

export const DEDUP_WINDOW_MS = 7 * 86_400_000
const FAMILIARITY_CAP = 100
const INTIMACY_CAP = 100

export interface RelationshipApplyContext {
  now: number
  /** 本地日期 YYYY-MM-DD */
  today: string
  /** 旧 dedup 表（refId → at） */
  dedup: Record<string, number>
}

export interface RelationshipApplyResult {
  state: CharacterState
  dedup: Record<string, number>
  applied: boolean
  /** 是否是一次真实互动（即使日上限已满：仍刷新 lastInteractionAt 并重置未回衰减） */
  touched: boolean
  reason?: 'duplicate' | 'daily-cap' | 'at-max' | 'unknown-event'
  delta: { familiarity: number; intimacy: number }
  stageChanged: boolean
  unlocked: string[]
}

export function applyRelationshipEvent(
  state: CharacterState,
  event: RelationshipEvent,
  ctx: RelationshipApplyContext
): RelationshipApplyResult {
  const rule = RELATIONSHIP_RULES[event.type]
  const next: CharacterState = {
    ...state,
    dayCounters: { ...(state.dayCounters ?? {}) },
    dayKey: state.dayKey ?? ctx.today
  }
  const dedup = { ...ctx.dedup }
  const base: RelationshipApplyResult = {
    state: next,
    dedup,
    applied: false,
    touched: false,
    delta: { familiarity: 0, intimacy: 0 },
    stageChanged: false,
    unlocked: []
  }
  if (!rule) return { ...base, reason: 'unknown-event' }

  // 幂等：同 refId 在窗口内只算一次（长度截断 + 原型键防护）
  const refKey = event.refId ? sanitizeRefId(event.refId) : ''
  if (refKey) {
    const last = dedup[refKey]
    if (typeof last === 'number' && ctx.now - last < DEDUP_WINDOW_MS) {
      return { ...base, reason: 'duplicate' }
    }
  }

  // 跨天：重置日计数/日净增 + 连续天数
  if (next.dayKey !== ctx.today) {
    next.dayKey = ctx.today
    next.dayCounters = {}
    next.dayGains = { familiarity: 0, intimacy: 0 }
    const lastDay = next.lastInteractionAt > 0 ? toDateKey(next.lastInteractionAt) : ''
    const yesterday = toDateKey(ctx.now - 86_400_000)
    next.streakDays = lastDay === yesterday ? next.streakDays + 1 : 1
  } else if (next.lastInteractionAt === 0) {
    next.streakDays = Math.max(1, next.streakDays)
  }
  const dayGains = next.dayGains ?? { familiarity: 0, intimacy: 0 }

  // 每日上限（按事件类型）
  const used = next.dayCounters?.[event.type] ?? 0
  if (rule.dailyCap >= 0 && used >= rule.dailyCap) {
    // 真实互动但已到事件上限：仍要刷新 lastInteractionAt（否则用户持续摸头仍会被判未回）
    return { ...base, state: touchInteraction(next, ctx), touched: true, reason: 'daily-cap' }
  }

  // 每日上限（按轴合计，用户口径：熟悉度 +20/天、亲密度 +10/天）
  const dFamiliarity = Math.min(
    Math.max(0, rule.familiarity),
    Math.max(0, FAMILIARITY_DAILY_CAP - dayGains.familiarity)
  )
  const dIntimacy = Math.min(
    Math.max(0, rule.intimacy),
    Math.max(0, INTIMACY_DAILY_CAP - dayGains.intimacy)
  )
  if (dFamiliarity === 0 && dIntimacy === 0) {
    // 轴上限已满：不消耗事件次数，但仍是真实互动，必须刷新未回计时
    return { ...base, state: touchInteraction(next, ctx), touched: true, reason: 'daily-cap' }
  }
  const nextFamiliarity = Math.min(FAMILIARITY_CAP, next.familiarity + dFamiliarity)
  const nextIntimacy = Math.min(INTIMACY_CAP, next.intimacy + dIntimacy)
  const actualFamiliarity = nextFamiliarity - next.familiarity
  const actualIntimacy = nextIntimacy - next.intimacy
  if (actualFamiliarity === 0 && actualIntimacy === 0) {
    // 数值已满：算一次真实互动（刷新未回计时），但不消耗日额度、不记 delta
    return { ...base, state: touchInteraction(next, ctx), touched: true, reason: 'at-max' }
  }
  next.dayCounters = { ...(next.dayCounters ?? {}), [event.type]: used + 1 }
  next.dayGains = {
    familiarity: dayGains.familiarity + actualFamiliarity,
    intimacy: dayGains.intimacy + actualIntimacy
  }
  next.familiarity = nextFamiliarity
  next.intimacy = nextIntimacy
  next.lastInteractionAt = ctx.now
  next.lastDecayBucket = undefined
  next.updatedAt = ctx.now

  if (refKey) dedup[refKey] = ctx.now
  const pruned = pruneDedup(dedup, ctx.now)

  // 阶段只升不降
  const targetStage = stageForFamiliarity(next.familiarity)
  const stageChanged = targetStage > next.stage
  const unlocked: string[] = []
  if (stageChanged) {
    for (let s = next.stage + 1; s <= targetStage; s += 1) {
      unlocked.push(...(STAGE_UNLOCKS[s] ?? []))
    }
    next.stage = targetStage
  }

  return {
    state: next,
    dedup: pruned,
    applied: true,
    touched: true,
    delta: { familiarity: actualFamiliarity, intimacy: actualIntimacy },
    stageChanged,
    unlocked
  }
}

/**
 * 真实互动但当日额度/数值已满：不涨数值，但必须刷新「最近互动」并重置未回衰减，
 * 否则用户持续聊天/摸头仍会被判「未回」而扣亲密度。
 */
function touchInteraction(state: CharacterState, ctx: RelationshipApplyContext): CharacterState {
  return {
    ...state,
    lastInteractionAt: ctx.now,
    lastDecayBucket: undefined,
    updatedAt: ctx.now
  }
}

export function stageForFamiliarity(familiarity: number): CharacterState['stage'] {
  for (const row of STAGE_THRESHOLDS) {
    if (familiarity >= row.minFamiliarity) return row.stage
  }
  return 0
}

export function pruneDedup(
  dedup: Record<string, number>,
  now: number,
  windowMs = DEDUP_WINDOW_MS
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, at] of Object.entries(dedup)) {
    if (typeof at === 'number' && now - at < windowMs) out[key] = at
  }
  return out
}

export function toDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** refId 幂等键消毒：防 __proto__/constructor 原型键与超长键污染幂等表 */
export function sanitizeRefId(refId: string): string {
  const raw = String(refId ?? '').trim()
  if (!raw) return ''
  const safe = raw.replace(/[^\w:.\-]/g, '_').slice(0, 64)
  if (!safe || safe === '__proto__' || safe === 'constructor' || safe === 'prototype') {
    return `ref:${safe || 'empty'}`
  }
  return `ref:${safe}`
}

export interface NoReplyDecayResult {
  state: CharacterState
  applied: boolean
  /** 本次实际扣减的亲密度（0..3，且不超过当前值） */
  amount: number
}

/**
 * 未回消息衰减（用户 2026-12 口径）：
 * - 最后互动满 12h 才判定；以「未回时长 24h 一档」计：12~<24h 第 1 档 -1、24~<48h 第 2 档 -2、
 *   48~<72h 第 3 档 -3，之后每档 -3；同一档最多扣一次（跨午夜不会重复扣，也不会跳过档位）；
 * - 只扣亲密度，下限 0；任何真实互动都会刷新 lastInteractionAt 并清空 lastDecayBucket（重置）。
 */
export function applyNoReplyDecay(state: CharacterState, ctx: { now: number }): NoReplyDecayResult {
  if (!(state.lastInteractionAt > 0)) return { state, applied: false, amount: 0 }
  const idleMs = ctx.now - state.lastInteractionAt
  if (idleMs < NO_REPLY_IDLE_MS) return { state, applied: false, amount: 0 }
  const bucket = Math.floor(idleMs / 86_400_000)
  if (state.lastDecayBucket === bucket) return { state, applied: false, amount: 0 }
  if (state.intimacy <= 0) return { state, applied: false, amount: 0 }
  const amount = Math.min(NO_REPLY_DECAY_MAX_PER_DAY, bucket + 1, state.intimacy)
  const next: CharacterState = {
    ...state,
    intimacy: Math.max(0, state.intimacy - amount),
    lastDecayBucket: bucket,
    updatedAt: ctx.now
  }
  return { state: next, applied: amount > 0, amount }
}

/** 历史剪枝：先按时间过滤、升序排序，再保留最近 200 条（防乱序写入把最新记录截掉） */
export function pruneStateHistory(
  history: CharacterHistoryEntry[] | undefined,
  now: number
): CharacterHistoryEntry[] {
  if (!Array.isArray(history)) return []
  const cutoff = now - STATE_HISTORY_RETENTION_MS
  const out = history
    .filter(
      (entry) =>
        entry &&
        typeof entry.at === 'number' &&
        Number.isFinite(entry.at) &&
        entry.at >= cutoff &&
        entry.at <= now &&
        typeof entry.type === 'string'
    )
    .sort((a, b) => a.at - b.at)
  return out.slice(-STATE_HISTORY_LIMIT)
}

/** 追加一条状态历史并返回新数组（不改入参） */
export function appendStateHistory(
  history: CharacterHistoryEntry[] | undefined,
  entry: CharacterHistoryEntry,
  now: number
): CharacterHistoryEntry[] {
  return pruneStateHistory([...(history ?? []), entry], now)
}