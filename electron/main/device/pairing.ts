// electron/main/device/pairing.ts —— 设备配对登记与 token 哈希校验（纯 Node）
//
// 安全口径：主机只存 token 的 SHA-256 哈希；比较用 timingSafeEqual；待批准设备
// 5 分钟过期、最多 8 个。真实配对的批准只产生“待设备确认”的一次性 token，
// 设备用该 token auth 成功后才转为 paired（并回调持久化）；开发 token 是联调后备，
// 不改变 isPaired（是否真实登记）的语义。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DEVICE_ID_PATTERN, PAIR_CODE_TTL_SEC } from './protocol'
import { derivePairCode, generatePairChallenge } from './pairCode'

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
  /** 本次码协商：设备 hello 带来的 pairNonce */
  pairNonce?: string
  /** 宿主为本次协商生成的 challenge */
  challenge?: string
  /** 供宿主 UI 显示的 6 位码（pending 且未批准期间） */
  pairCode?: string
  /** 用户是否已在宿主核对并确认码（confirmCode） */
  codeConfirmed?: boolean
  /** 码/协商过期的绝对时间戳（= firstSeenAt + pendingTtlMs） */
  codeExpiresAt?: number
  /** 绑定的 canonical 连接会话 id；批准只定向发给该 session */
  sessionId?: string
}

export interface DevicePairingMeta {
  name?: string
  firmware?: string
}

export interface BeginPairingSessionInput extends DevicePairingMeta {
  pairNonce?: string
  sessionId: string
  /**
   * 判断某个已绑定的连接会话当前是否仍在线（由 service 依据传输层提供）。
   * 用于并发双连接：canonical pending / 已批准 approval 绑定的会话仍在线时，
   * 后到连接不得替换/删除原绑定，避免冒名连接把宿主卡片码或批准 token 接管。
   * 缺省视为会话不在线（单测/旧路径 → 允许重新协商）。
   */
  isSessionActive?: (sessionId: string) => boolean
}

export interface BeginPairingSessionResult {
  challenge?: string
  code?: string
  codeTtlSec: number
  /** true = 本次是并发后到连接，未替换 canonical 绑定（调用方仍可向本连接下发独立 challenge） */
  detached?: boolean
}

export interface ApprovalTokenForSession {
  token: string
  challenge?: string
}

export interface DevicePairingPolicy {
  isPaired(deviceId: string): boolean
  verify(deviceId: string, token: string): boolean
  registerPending(deviceId: string, meta?: DevicePairingMeta): boolean
  /** true = 已下发过 pair_approved，等设备 auth；此时重连不应再发 pair_required */
  isAwaitingApproval?: (deviceId: string) => boolean
  /** WP-B：hello 进入/复用码协商，返回本连接应收到的 challenge/code */
  beginPairingSession?: (
    deviceId: string,
    input: BeginPairingSessionInput
  ) => BeginPairingSessionResult | null
  /** 用户在宿主核对码后确认：校验 sessionId 绑定与 TTL，置 codeConfirmed */
  confirmCode?: (deviceId: string, sessionId: string) => boolean
  /** 仅当 approval 绑定的 sessionId 与请求会话一致且未过期时返回 token/challenge */
  getApprovalTokenForSession?: (
    deviceId: string,
    sessionId: string
  ) => ApprovalTokenForSession | null
}

interface ApprovalRecord {
  deviceId: string
  token: string
  tokenHash: string
  firstSeenAt: number
  approvedAt: number
  name?: string
  firmware?: string
  challenge?: string
  sessionId?: string
  pairNonce?: string
  pairCode?: string
  codeExpiresAt?: number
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

  /**
   * hello 进入码协商（WP-B）。
   *
   * 安全语义（计划 §18.2/§18.3，审查 B2 裁决 + P10 接管修复）：
   * - 没有 pending/approval 时，以本连接为 canonical 建立协商（生成 challenge+code，绑 sessionId）。
   * - 已有 pending 且其绑定 session 仍在线时，并发的后到连接【不替换】canonical 绑定：
   *   返回 detached + 为本连接单独派生的 challenge/code，仅供该连接自己显示；宿主列表与
   *   批准仍以 canonical（首连接）为准。
   * - 已有【approval】（已发 token、等设备 auth）且其绑定 session 仍在线时，同样不得删除或
   *   替换该 approval——否则同 ID 第二条 hello 可让受害者真 token AUTH_FAILED（接管型 DoS），
   *   甚至让后续 approve 把新 token 发给攻击者（P10）。后到连接走 detached 独立协商。
   * - 只有原绑定 session 已不在线（断线重连）时，新 hello 才重新建立协商并替换旧
   *   pending/approval——旧 token 立即失效（堵「任意新 hello 重发 token」）。
   */
  beginPairingSession(
    deviceId: string,
    input: BeginPairingSessionInput
  ): BeginPairingSessionResult | null {
    if (!this.validId(deviceId) || !input || typeof input.sessionId !== 'string' || !input.sessionId) {
      return null
    }
    this.prunePending()
    const now = this.now()
    const meta = metaSlice(input)
    const pairNonce =
      typeof input.pairNonce === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(input.pairNonce)
        ? input.pairNonce
        : undefined

    const existingPending = this.pending.get(deviceId)
    const approval = this.approvals.get(deviceId)
    const isActive = (sid: string | undefined): boolean =>
      Boolean(sid && sid !== input.sessionId && input.isSessionActive?.(sid) === true)

    // 并发后到连接，且当前 canonical 绑定（未批准 pending 或已批准 approval）仍绑着另一个
    // 在线 session → 不动注册表（不替换 pending、不删 approval），只给本连接独立协商值。
    // 这同时堵住：① 冒名二连替换宿主卡片码；② 已批准未 auth 窗口被二连删除 approval（P10）。
    const boundSessionId = approval?.sessionId ?? existingPending?.sessionId
    if (boundSessionId && isActive(boundSessionId)) {
      const challenge = pairNonce ? generatePairChallenge() : undefined
      const code = pairNonce && challenge ? derivePairCode(pairNonce, challenge) : undefined
      return { challenge, code, codeTtlSec: PAIR_CODE_TTL_SEC, detached: true }
    }

    // 原绑定会话已离线（断线重连）：新协商作废旧的待确认批准，旧 token 不再可用
    if (approval) this.approvals.delete(deviceId)

    const challenge = pairNonce ? generatePairChallenge() : undefined
    const code = pairNonce && challenge ? derivePairCode(pairNonce, challenge) : undefined
    const record: DevicePendingRecord = existingPending ?? { deviceId, firstSeenAt: now }
    record.firstSeenAt = now
    if (meta.name) record.name = meta.name
    if (meta.firmware) record.firmware = meta.firmware
    if (pairNonce) {
      record.pairNonce = pairNonce
      record.challenge = challenge
      record.pairCode = code
      record.codeExpiresAt = now + this.pendingTtlMs
    }
    record.sessionId = input.sessionId
    // 重新协商意味着旧确认失效，需要用户对新码重新核对
    record.codeConfirmed = false
    if (!existingPending) {
      if (this.pending.size + this.approvals.size >= this.maxPending) return null
      this.pending.set(deviceId, record)
    }
    return { challenge, code, codeTtlSec: PAIR_CODE_TTL_SEC }
  }

  /** 用户核对码一致后确认；只允许 pending 绑定的同一 session 在 TTL 内确认。 */
  confirmCode(deviceId: string, sessionId: string): boolean {
    if (!this.validId(deviceId) || typeof sessionId !== 'string' || !sessionId) return false
    this.prunePending()
    const pending = this.pending.get(deviceId)
    if (!pending || pending.sessionId !== sessionId) return false
    if (typeof pending.codeExpiresAt === 'number' && pending.codeExpiresAt <= this.now()) return false
    pending.codeConfirmed = true
    return true
  }

  /** 服务层定向批准用：读取当前 pending 绑定的 canonical sessionId（不进对外设备视图）。 */
  getPendingSessionId(deviceId: string): string | undefined {
    this.prunePending()
    return this.pending.get(deviceId)?.sessionId
  }

  /** 审计/日志用：当前 pending 是否走了 6 位码协商（false=旧固件无码放行）。 */
  pendingHasPairCode(deviceId: string): boolean {
    this.prunePending()
    return Boolean(this.pending.get(deviceId)?.pairCode)
  }

  /**
   * 连接关闭时清理该【未批准】会话创建的 pending（防单连接用大量 deviceId 占满 8 槽，
   * 断连后仍残留造成配对 DoS，见对抗复核 P2-1）。只删 pending 且 sessionId 精确匹配；
   * 已批准的 approval（可能正等设备 auth）不在此清理，由 TTL/unpair 负责。
   */
  discardPendingBySession(sessionId: string): number {
    if (!sessionId) return 0
    let removed = 0
    for (const [deviceId, record] of this.pending) {
      if (record.sessionId === sessionId) {
        this.pending.delete(deviceId)
        removed += 1
      }
    }
    return removed
  }

  /** 定向取批准 token：仅当 approval 绑定的 sessionId 与请求会话一致。 */
  getApprovalTokenForSession(
    deviceId: string,
    sessionId: string
  ): ApprovalTokenForSession | null {
    if (!this.validId(deviceId) || typeof sessionId !== 'string') return null
    this.prunePending()
    const approval = this.approvals.get(deviceId)
    if (!approval || approval.sessionId !== sessionId) return null
    return {
      token: approval.token,
      ...(approval.challenge ? { challenge: approval.challenge } : {})
    }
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

  /**
   * 主机批准：只生成“待设备确认”的一次性 token；auth 成功才算 paired。
   *
   * WP-B 默认安全路径：pending 必须已经 confirmCode（用户核对过码）。
   * 仅当显式 `{ legacy: true }`（旧无码固件/纯旧流程测试）才允许跳过码确认；
   * 渲染端 IPC 永远无法传 legacy（见 character/ipc.ts 白名单）。
   */
  approve(deviceId: string, options: { legacy?: boolean } = {}): { token: string; challenge?: string } | null {
    if (!this.validId(deviceId)) return null
    this.prunePending()
    if (this.approvals.has(deviceId)) return null
    const pending = this.pending.get(deviceId)
    if (!pending) return null
    if (options.legacy !== true && pending.codeConfirmed !== true) return null
    const token = randomBytes(32).toString('base64url')
    const now = this.now()
    this.approvals.set(deviceId, {
      deviceId,
      token,
      tokenHash: hashToken(token),
      firstSeenAt: pending.firstSeenAt,
      approvedAt: now,
      ...(pending.name ? { name: pending.name } : {}),
      ...(pending.firmware ? { firmware: pending.firmware } : {}),
      ...(pending.challenge ? { challenge: pending.challenge } : {}),
      ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
      ...(pending.pairNonce ? { pairNonce: pending.pairNonce } : {}),
      ...(pending.pairCode ? { pairCode: pending.pairCode } : {}),
      ...(pending.codeExpiresAt !== undefined ? { codeExpiresAt: pending.codeExpiresAt } : {})
    })
    this.pending.delete(deviceId)
    return { token, ...(pending.challenge ? { challenge: pending.challenge } : {}) }
  }

  /** pair_approved 没送到/发送失败：把批准状态回滚成待批准，让用户可重试 */
  rollbackApproval(deviceId: string): boolean {
    const approval = this.approvals.get(deviceId)
    if (!approval) return false
    this.approvals.delete(deviceId)
    if (!this.paired.has(deviceId)) {
      // 保留码协商字段与已确认状态，发送失败后用户/服务可直接重试批准
      this.pending.set(deviceId, {
        deviceId,
        firstSeenAt: this.now(),
        ...(approval.name ? { name: approval.name } : {}),
        ...(approval.firmware ? { firmware: approval.firmware } : {}),
        ...(approval.challenge ? { challenge: approval.challenge } : {}),
        ...(approval.sessionId ? { sessionId: approval.sessionId } : {}),
        ...(approval.pairNonce ? { pairNonce: approval.pairNonce } : {}),
        ...(approval.pairCode ? { pairCode: approval.pairCode } : {}),
        ...(approval.codeExpiresAt !== undefined ? { codeExpiresAt: approval.codeExpiresAt } : {}),
        ...(approval.challenge ? { codeConfirmed: true } : {})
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
      // 码字段只在「未批准且在 TTL 内」的 pending 上返回；approved 记录不暴露码
      ...[...this.pending.values()].map((record) => ({
        ...record,
        approved: false,
        codeConfirmed: record.codeConfirmed === true
      })),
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
