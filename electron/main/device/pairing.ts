// electron/main/device/pairing.ts —— 设备配对登记与 token 哈希校验（纯 Node）
//
// 安全口径：主机只存 token 的 SHA-256 哈希；比较用 timingSafeEqual；待批准设备
// 5 分钟过期、最多 8 个；P1 开发 token 只用于本机联调（由服务装配注入）。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DEVICE_ID_PATTERN } from './protocol'

export const DEFAULT_PENDING_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_PENDING = 8

export interface DevicePairingRegistryOptions {
  /** P1 开发 token：设置后任何合法 deviceId 都视为可鉴权，但仍要校验 token */
  devToken?: string
  pendingTtlMs?: number
  maxPending?: number
  now?: () => number
}

export interface DevicePairingRecord {
  deviceId: string
  tokenHash: string
  pairedAt: number
}

export interface DevicePairingPolicy {
  isPaired(deviceId: string): boolean
  verify(deviceId: string, token: string): boolean
  registerPending(deviceId: string): boolean
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function safeEqualHash(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))
}

export class DevicePairingRegistry implements DevicePairingPolicy {
  private readonly devTokenHash: string | null
  private readonly pendingTtlMs: number
  private readonly maxPending: number
  private readonly now: () => number
  private readonly paired = new Map<string, DevicePairingRecord>()
  private readonly pending = new Map<string, number>()

  constructor(options: DevicePairingRegistryOptions = {}) {
    this.devTokenHash = options.devToken ? hashToken(options.devToken) : null
    this.pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING
    this.now = options.now ?? (() => Date.now())
  }

  private validId(deviceId: string): boolean {
    return typeof deviceId === 'string' && DEVICE_ID_PATTERN.test(deviceId)
  }

  isPaired(deviceId: string): boolean {
    if (!this.validId(deviceId)) return false
    if (this.devTokenHash) return true
    return this.paired.has(deviceId)
  }

  verify(deviceId: string, token: string): boolean {
    if (!this.validId(deviceId) || typeof token !== 'string' || !token) return false
    if (this.devTokenHash) return safeEqualHash(hashToken(token), this.devTokenHash)
    const record = this.paired.get(deviceId)
    if (!record) return false
    return safeEqualHash(hashToken(token), record.tokenHash)
  }

  registerPending(deviceId: string): boolean {
    if (!this.validId(deviceId)) return false
    this.prunePending()
    if (this.paired.has(deviceId)) return true
    if (this.pending.has(deviceId)) return true
    if (this.pending.size >= this.maxPending) return false
    this.pending.set(deviceId, this.now())
    return true
  }

  isPending(deviceId: string): boolean {
    this.prunePending()
    return this.pending.has(deviceId)
  }

  /** 主机用户批准：生成一次性 token，只返回给调用方一次，落盘只留哈希 */
  approve(deviceId: string): { token: string } | null {
    if (!this.validId(deviceId)) return null
    this.prunePending()
    if (!this.pending.has(deviceId)) return null
    const token = randomBytes(32).toString('base64url')
    this.paired.set(deviceId, {
      deviceId,
      tokenHash: hashToken(token),
      pairedAt: this.now()
    })
    this.pending.delete(deviceId)
    return { token }
  }

  /** 加载/测试/恢复用：直接登记已配对设备（只存哈希） */
  addPaired(deviceId: string, token: string, pairedAt = this.now()): boolean {
    if (!this.validId(deviceId) || typeof token !== 'string' || !token) return false
    this.paired.set(deviceId, { deviceId, tokenHash: hashToken(token), pairedAt })
    return true
  }

  unpair(deviceId: string): boolean {
    this.prunePending()
    const removed = this.paired.delete(deviceId)
    this.pending.delete(deviceId)
    return removed
  }

  listPaired(): Array<{ deviceId: string; pairedAt: number }> {
    return [...this.paired.values()]
      .map((record) => ({ deviceId: record.deviceId, pairedAt: record.pairedAt }))
      .sort((a, b) => a.pairedAt - b.pairedAt)
  }

  pendingCount(): number {
    this.prunePending()
    return this.pending.size
  }

  prunePending(): void {
    const now = this.now()
    for (const [deviceId, at] of this.pending) {
      if (now - at >= this.pendingTtlMs) this.pending.delete(deviceId)
    }
  }
}
