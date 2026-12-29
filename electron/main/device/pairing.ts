// electron/main/device/pairing.ts —— 设备配对登记与 token 哈希校验（纯 Node）
//
// 安全口径：主机只存 token 的 SHA-256 哈希；比较用 timingSafeEqual；待批准设备
// 5 分钟过期、最多 8 个。真实配对的批准只产生“待设备确认”的一次性 token，
// 设备用该 token auth 成功后才转为 paired（并回调持久化）；开发 token 是联调后备，
// 不改变 isPaired（是否真实登记）的语义。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DEVICE_ID_PATTERN } from './protocol'

export const DEFAULT_PENDING_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_PENDING = 8

export interface DevicePairingRegistryOptions {
  /** 开发 token：仅在无绑定记录时校验；不使设备成为“已配对” */
  devToken?: string
  pendingTtlMs?: number
  maxPending?: number
  now?: () => number
  /** 设备 auth 成功、批准 token 转 paired 后的回调；返回 false 会回滚配对 */
  onPairedChange?: (records: DevicePairingRecord[]) => boolean | void
}

export interface DevicePairingRecord {
  deviceId: string
  tokenHash: string
  pairedAt: number
  name?: string
  firmware?: string
}

export interface DevicePendingRecord {
  deviceId: string
  firstSeenAt: number
  name?: string
  firmware?: string
  /** true = 已批准、正在等设备拿 token 来 auth（尚未 paired） */
  approved?: boolean
  approvedAt?: number
}

export interface DevicePairingMeta {
  name?: string
  firmware?: string
}

export interface DevicePairingPolicy {
  isPaired(deviceId: string): boolean
  verify(deviceId: string, token: string): boolean
  registerPending(deviceId: string, meta?: DevicePairingMeta): boolean
  /** true = 已下发过 pair_approved，等设备 auth；此时重连不应再发 pair_required */
  isAwaitingApproval?: (deviceId: string) => boolean
  /** 仅内存持有，直到 auth/过期/解除；用于设备断线重连时重发 pair_approved */
  getApprovalToken?: (deviceId: string) => string | null
}

interface ApprovalRecord {
  deviceId: string
  token: string
  tokenHash: string
  firstSeenAt: number
  approvedAt: number
  name?: string
  firmware?: string
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function safeEqualHash(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))
}

function metaSlice(meta: DevicePairingMeta | undefined): DevicePairingMeta {
  return {
    ...(meta?.name ? { name: meta.name.slice(0, 80) } : {}),
    ...(meta?.firmware ? { firmware: meta.firmware.slice(0, 80) } : {})
  }
}

export class DevicePairingRegistry implements DevicePairingPolicy {
  private readonly devTokenHash: string | null
  private readonly pendingTtlMs: number
  private readonly maxPending: number
  private readonly now: () => number
  private readonly onPairedChange?: (records: DevicePairingRecord[]) => boolean | void
  private readonly paired = new Map<string, DevicePairingRecord>()
  private readonly pending = new Map<string, DevicePendingRecord>()
  private readonly approvals = new Map<string, ApprovalRecord>()

  constructor(options: DevicePairingRegistryOptions = {}) {
    this.devTokenHash = options.devToken ? hashToken(options.devToken) : null
    this.pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING
    this.now = options.now ?? (() => Date.now())
    this.onPairedChange = options.onPairedChange
  }

  private validId(deviceId: string): boolean {
    return typeof deviceId === 'string' && DEVICE_ID_PATTERN.test(deviceId)
  }

  /** 只表示真实登记（已通过设备 auth 确认）；开发 token 不等于已配对 */
  isPaired(deviceId: string): boolean {
    if (!this.validId(deviceId)) return false
    return this.paired.has(deviceId)
  }

  isAwaitingApproval(deviceId: string): boolean {
    if (!this.validId(deviceId)) return false
    this.prunePending()
    return this.approvals.has(deviceId)
  }

  getApprovalToken(deviceId: string): string | null {
    if (!this.validId(deviceId)) return null
    this.prunePending()
    return this.approvals.get(deviceId)?.token ?? null
  }

  verify(deviceId: string, token: string): boolean {
    if (!this.validId(deviceId) || typeof token !== 'string' || !token) return false
    this.prunePending()
    const record = this.paired.get(deviceId)
    if (record) return safeEqualHash(hashToken(token), record.tokenHash)

    const approval = this.approvals.get(deviceId)
    if (approval && safeEqualHash(hashToken(token), approval.tokenHash)) {
      const next: DevicePairingRecord = {
        deviceId,
        tokenHash: approval.tokenHash,
        pairedAt: this.now(),
        ...(approval.name ? { name: approval.name } : {}),
        ...(approval.firmware ? { firmware: approval.firmware } : {})
      }
      this.paired.set(deviceId, next)
      this.approvals.delete(deviceId)
      let persisted = true
      if (this.onPairedChange) {
        try {
          persisted = this.onPairedChange(this.exportPairedRecords()) !== false
        } catch {
          persisted = false
        }
      }
      if (!persisted) {
        this.paired.delete(deviceId)
        this.approvals.set(deviceId, approval)
        return false
      }
      return true
    }

    if (this.devTokenHash && safeEqualHash(hashToken(token), this.devTokenHash)) {
      // 开发 token 联调成功：设备不是真实 paired，但也不该继续显示待配对
      this.pending.delete(deviceId)
      this.approvals.delete(deviceId)
      return true
    }
    return false
  }

  registerPending(deviceId: string, meta?: DevicePairingMeta): boolean {
    if (!this.validId(deviceId)) return false
    this.prunePending()
    if (this.paired.has(deviceId) || this.approvals.has(deviceId)) return true
    const existing = this.pending.get(deviceId)
    if (existing) {
      // 重复 hello：续期待批准时间，避免在线设备被旧时间戳提前剪掉
      existing.firstSeenAt = this.now()
      const sliced = metaSlice(meta)
      if (sliced.name) existing.name = sliced.name
      if (sliced.firmware) existing.firmware = sliced.firmware
      return true
    }
    if (this.pending.size + this.approvals.size >= this.maxPending) return false
    this.pending.set(deviceId, {
      deviceId,
      firstSeenAt: this.now(),
      ...metaSlice(meta)
    })
    return true
  }

  isPending(deviceId: string): boolean {
    this.prunePending()
    return this.pending.has(deviceId) || this.approvals.has(deviceId)
  }

  /** 主机批准：只生成“待设备确认”的一次性 token；auth 成功才算 paired */
  approve(deviceId: string): { token: string } | null {
    if (!this.validId(deviceId)) return null
    this.prunePending()
    if (this.approvals.has(deviceId)) return null
    const pending = this.pending.get(deviceId)
    if (!pending) return null
    const token = randomBytes(32).toString('base64url')
    const now = this.now()
    this.approvals.set(deviceId, {
      deviceId,
      token,
      tokenHash: hashToken(token),
      firstSeenAt: pending.firstSeenAt,
      approvedAt: now,
      ...(pending.name ? { name: pending.name } : {}),
      ...(pending.firmware ? { firmware: pending.firmware } : {})
    })
    this.pending.delete(deviceId)
    return { token }
  }

  /** pair_approved 没送到/发送失败：把批准状态回滚成待批准，让用户可重试 */
  rollbackApproval(deviceId: string): boolean {
    const approval = this.approvals.get(deviceId)
    if (!approval) return false
    this.approvals.delete(deviceId)
    if (!this.paired.has(deviceId)) {
      this.pending.set(deviceId, {
        deviceId,
        firstSeenAt: this.now(),
        ...(approval.name ? { name: approval.name } : {}),
        ...(approval.firmware ? { firmware: approval.firmware } : {})
      })
    }
    return true
  }

  /** 加载/测试/恢复用：直接登记已配对设备（只存哈希） */
  addPaired(
    deviceId: string,
    token: string,
    pairedAt = this.now(),
    meta: DevicePairingMeta = {}
  ): boolean {
    if (!this.validId(deviceId) || typeof token !== 'string' || !token) return false
    this.paired.set(deviceId, {
      deviceId,
      tokenHash: hashToken(token),
      pairedAt,
      ...metaSlice(meta)
    })
    this.pending.delete(deviceId)
    this.approvals.delete(deviceId)
    return true
  }

  /** 从持久化文件恢复哈希记录（调用方已原子读取；不接受明文 token） */
  loadPairedRecords(records: unknown): number {
    if (!Array.isArray(records)) return 0
    let loaded = 0
    for (const raw of records) {
      if (!raw || typeof raw !== 'object') continue
      const record = raw as Record<string, unknown>
      const deviceId = typeof record.deviceId === 'string' ? record.deviceId : ''
      const tokenHash = typeof record.tokenHash === 'string' ? record.tokenHash : ''
      const pairedAt = typeof record.pairedAt === 'number' ? record.pairedAt : NaN
      if (!this.validId(deviceId) || !/^[0-9a-f]{64}$/.test(tokenHash) || !Number.isFinite(pairedAt)) {
        continue
      }
      this.paired.set(deviceId, {
        deviceId,
        tokenHash,
        pairedAt,
        ...(typeof record.name === 'string' ? { name: record.name.slice(0, 80) } : {}),
        ...(typeof record.firmware === 'string' ? { firmware: record.firmware.slice(0, 80) } : {})
      })
      loaded += 1
    }
    return loaded
  }

  /** 落盘用：含哈希、不含明文 token */
  exportPairedRecords(): DevicePairingRecord[] {
    return [...this.paired.values()].map((record) => ({ ...record }))
  }

  unpair(deviceId: string): boolean {
    this.prunePending()
    const removed = this.paired.delete(deviceId)
    this.pending.delete(deviceId)
    this.approvals.delete(deviceId)
    return removed
  }

  listPaired(): Array<{ deviceId: string; pairedAt: number; name?: string; firmware?: string }> {
    return [...this.paired.values()]
      .map((record) => ({
        deviceId: record.deviceId,
        pairedAt: record.pairedAt,
        ...(record.name ? { name: record.name } : {}),
        ...(record.firmware ? { firmware: record.firmware } : {})
      }))
      .sort((a, b) => a.pairedAt - b.pairedAt)
  }

  listPending(): DevicePendingRecord[] {
    this.prunePending()
    const records: DevicePendingRecord[] = [
      ...[...this.pending.values()].map((record) => ({ ...record, approved: false })),
      ...[...this.approvals.values()].map((record) => ({
        deviceId: record.deviceId,
        firstSeenAt: record.firstSeenAt,
        ...(record.name ? { name: record.name } : {}),
        ...(record.firmware ? { firmware: record.firmware } : {}),
        approved: true,
        approvedAt: record.approvedAt
      }))
    ]
    return records.sort((a, b) => a.firstSeenAt - b.firstSeenAt)
  }

  pendingCount(): number {
    this.prunePending()
    return this.pending.size + this.approvals.size
  }

  prunePending(): void {
    const now = this.now()
    for (const [deviceId, record] of this.pending) {
      if (now - record.firstSeenAt >= this.pendingTtlMs) this.pending.delete(deviceId)
    }
    for (const [deviceId, record] of this.approvals) {
      if (now - record.approvedAt >= this.pendingTtlMs) this.approvals.delete(deviceId)
    }
  }
}
