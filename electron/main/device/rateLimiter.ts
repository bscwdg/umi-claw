// electron/main/device/rateLimiter.ts —— 设备桥连接/hello/auth 的纯逻辑限流器
//
// 为什么独立成纯模块：限流阈值与冷却策略要被 session（真实 ws）和零依赖 accept
// 用假时钟直接验证，不能耦合 ws/Date.now。所有时间经 now() 注入，测试可快进。
//
// 三类限制（key 由调用方拼，通常是 `${ip}|${deviceId|'-'}`）：
//   1. 滑动窗口事件计数（连接数 / hello 数）：窗口内超阈值 → 拒绝，且被拒事件不入列。
//   2. auth 连续失败：累计失败每达到 maxAuthFailures 的整数倍，就进入一次冷却，
//      冷却时长按 backoffFactor 跨冷却周期指数升级（封顶 maxCooldownMs）；
//      只有 auth 成功或显式 reset 才清零。这样「每 60s 试 5 次」的慢速爆破也会被
//      逐步拉长封禁，而不是每个冷却周期都重置回基础值。
//   3. 冷却可带 retryAfterSec，会话层把它放进 RATE_LIMITED 错误回给设备。
//
// 内存：进程内限流（与 pending 同为内存态，重启清零）。窗口数组只保留窗口内时间戳，
// 空条目在每次公开方法末尾惰性删除，避免攻击者用大量伪造 key 让 Map 无界增长。

export interface RateLimiterOptions {
  /** 滑动窗口长度（毫秒），默认 60s */
  windowMs?: number
  /** 同一 key 在一个窗口内允许的事件数（连接或 hello 分别用独立 limiter 实例） */
  maxEventsPerWindow?: number
  /** 累计 auth 失败每多少次要触发一次冷却，默认 5 */
  maxAuthFailures?: number
  /** 首次冷却时长（毫秒），默认 60s */
  cooldownMs?: number
  /** 每多触发一级冷却，时长乘以此倍数，默认 2，上限 maxCooldownMs */
  backoffFactor?: number
  maxCooldownMs?: number
  now?: () => number
}

interface CounterState {
  hits: number[]
  /** 连续 auth 失败累计；成功/reset 才清零（冷却到期不清零，以支持跨周期退避） */
  authFailures: number
  cooldownUntil: number
}

export interface RateDecision {
  allowed: boolean
  /** 拒绝原因（仅日志/测试用；设备只看 RATE_LIMITED 稳定码） */
  reason?: 'window' | 'auth_cooldown'
  /** 建议设备多少秒后重试（向上取整，最小 1） */
  retryAfterSec?: number
}

export class DeviceRateLimiter {
  private readonly windowMs: number
  private readonly maxEvents: number
  private readonly maxAuthFailures: number
  private readonly cooldownMs: number
  private readonly backoffFactor: number
  private readonly maxCooldownMs: number
  private readonly now: () => number
  private readonly state = new Map<string, CounterState>()

  constructor(options: RateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000
    this.maxEvents = options.maxEventsPerWindow ?? 10
    this.maxAuthFailures = options.maxAuthFailures ?? 5
    this.cooldownMs = options.cooldownMs ?? 60_000
    this.backoffFactor = options.backoffFactor ?? 2
    this.maxCooldownMs = options.maxCooldownMs ?? 5 * 60_000
    this.now = options.now ?? (() => Date.now())
  }

  private get(key: string): CounterState {
    let s = this.state.get(key)
    if (!s) {
      s = { hits: [], authFailures: 0, cooldownUntil: 0 }
      this.state.set(key, s)
    }
    return s
  }

  /** 清理窗口外时间戳；在每次判定前调用，保证数组有界。 */
  private pruneHits(s: CounterState, now: number): void {
    const cutoff = now - this.windowMs
    while (s.hits.length > 0 && s.hits[0] <= cutoff) s.hits.shift()
  }

  /** 回收已经完全闲置的 key（无窗口内事件、无失败累计、不在冷却），防止 Map 泄漏。 */
  private sweep(key: string, s: CounterState, now: number): void {
    if (
      s.hits.length === 0 &&
      s.authFailures === 0 &&
      s.cooldownUntil <= now &&
      this.state.get(key) === s
    ) {
      this.state.delete(key)
    }
  }

  /** 记录一次事件（新连接 / hello）并判断是否放行；超阈值的事件不计入窗口。 */
  hit(key: string): RateDecision {
    const now = this.now()
    const s = this.get(key)
    this.pruneHits(s, now)
    if (s.hits.length >= this.maxEvents) {
      const decision: RateDecision = {
        allowed: false,
        reason: 'window',
        retryAfterSec: this.windowRetryAfter(s, now)
      }
      this.sweep(key, s, now)
      return decision
    }
    s.hits.push(now)
    const allowed = s.hits.length <= this.maxEvents
    this.sweep(key, s, now)
    return allowed ? { allowed: true } : { allowed: false, reason: 'window' }
  }

  /** 仅检查当前是否处于 auth 冷却（不增加失败计数）。 */
  checkAuth(key: string): RateDecision {
    const now = this.now()
    const s = this.state.get(key)
    if (!s) return { allowed: true }
    if (s.cooldownUntil > now) {
      return { allowed: false, reason: 'auth_cooldown', retryAfterSec: this.cooldownRetryAfter(s, now) }
    }
    this.sweep(key, s, now)
    return { allowed: true }
  }

  /**
   * 记录一次 auth 失败。累计失败每达 maxAuthFailures 整数倍触发一级冷却：
   * 第 k 级冷却时长 = min(maxCooldownMs, cooldownMs * backoff^(k-1))。
   * 冷却期内到达的失败也会继续累计，使冷却结束后的下一次失败进入更长一级。
   */
  noteAuthFailure(key: string): RateDecision {
    const now = this.now()
    const s = this.get(key)
    s.authFailures += 1
    if (s.authFailures % this.maxAuthFailures === 0) {
      const level = s.authFailures / this.maxAuthFailures
      let duration = this.cooldownMs
      for (let i = 1; i < level; i += 1) duration = Math.round(duration * this.backoffFactor)
      s.cooldownUntil = now + Math.min(this.maxCooldownMs, duration)
    }
    if (s.cooldownUntil > now) {
      return { allowed: false, reason: 'auth_cooldown', retryAfterSec: this.cooldownRetryAfter(s, now) }
    }
    return { allowed: true }
  }

  /** auth 成功：清零失败计数与冷却（正常设备配对后不应再被限流）。 */
  noteAuthSuccess(key: string): void {
    const s = this.state.get(key)
    if (!s) return
    s.authFailures = 0
    s.cooldownUntil = 0
    this.sweep(key, s, this.now())
  }

  private cooldownRetryAfter(s: CounterState, now: number): number {
    return Math.max(1, Math.ceil((s.cooldownUntil - now) / 1000))
  }

  private windowRetryAfter(s: CounterState, now: number): number {
    // 最早的命中滑出窗口还需多久；hits 非空由调用前置保证
    const oldest = s.hits[0] ?? now
    return Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
  }

  /** 测试/运维：清空全部计数（解除所有临时封禁）。 */
  reset(): void {
    this.state.clear()
  }
}
