// plugins/marketing/main/ipc/promptLock.ts —— 提示词编辑锁（PIN，safeStorage 持久化）
//
// 为什么需要：护栏/平台规则能被改写后，误触或他人乱动会直接影响每一次 AI 产出。
// 加一道「编辑锁」——锁只挡**写**（save/rollback/reset/改锁），**不挡查看**（list/get 永远开放），
// 这样老板随时能复盘「当前是哪一版提示词」，只有真要改时才需要 PIN。
//
// 安全边界（刻意写清楚，不夸大）：
//   - PIN 不明文落盘：只存 SHA-256 哈希，经注入的 secrets 服务（safeStorage 加密）持久化；
//   - 比对用 timingSafeEqual，避免正确/错误 PIN 的响应时长差异被拿来侧信道猜解；
//   - 这是**防误触级**的锁，不是强身份认证：本机使用者本就有数据目录访问权，
//     真要绕可以直接删 secrets。产品定位是「多一道确认」，不是权限系统，UI 文案不得叫「管理员」。
//   - safeStorage 不可用（secrets 缺失/available=false）时：isLocked 恒 false、setPin 显式报错，
//     绝不静默退化成明文存储或「锁了但没真锁」。

import { createHash, timingSafeEqual } from 'node:crypto'
import { AppError, ERROR_CODES } from '../../../../plugin-sdk/src/official-errors'

/** 与 PluginSecretsApi 同形的最小子集（测试可注入内存假实现） */
export interface PromptLockSecrets {
  available(): boolean
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  clear(key: string): Promise<void>
}

export interface PromptLockOptions {
  secrets: PromptLockSecrets | null
  /** secrets 里的命名空间键（按 §6 密钥命名 plugin:<id>:<key> 由调用方传全限定名） */
  secretKey: string
}

/** PIN 规则：6-12 位字母/数字（够防误触，又不逼老板记复杂密码） */
const PIN_RE = /^[A-Za-z0-9]{6,12}$/

export interface PromptLock {
  isLocked(): Promise<boolean>
  verifyPin(pin: string): Promise<boolean>
  /** 首设免旧 PIN；已锁后改设必须给对 oldPin */
  setPin(input: { pin: string; oldPin?: string | null }): Promise<void>
  /** 清除锁（必须给对当前 PIN）；返回清之前是否真的锁着，供 UI 区分「真解锁」与「本就未锁」 */
  clearPin(input: { pin: string }): Promise<{ previouslyLocked: boolean }>
  /** 写操作守卫：未锁直接放行；锁了但 PIN 不对就抛 PLUGIN_PERMISSION_DENIED */
  requireUnlocked(pin?: string | null): Promise<void>
}

function hashPin(pin: string): string {
  return createHash('sha256').update(`marketing-prompt-lock:${pin}`, 'utf8').digest('hex')
}

function validatePinFormat(pin: unknown): asserts pin is string {
  if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      'PIN 必须是 6-12 位字母或数字，不能含空格或中文',
      { reason: 'prompt-pin-format' }
    )
  }
}

export function createPromptLock(options: PromptLockOptions): PromptLock {
  const { secrets, secretKey } = options

  async function storedHash(): Promise<string | null> {
    if (!secrets || !secrets.available()) return null
    const raw = await secrets.get(secretKey).catch(() => null)
    return typeof raw === 'string' && raw ? raw : null
  }

  async function isLocked(): Promise<boolean> {
    return (await storedHash()) !== null
  }

  async function verifyPin(pin: string): Promise<boolean> {
    const stored = await storedHash()
    if (!stored || typeof pin !== 'string') return false
    const candidate = Buffer.from(hashPin(pin), 'hex')
    const expected = Buffer.from(stored, 'hex')
    if (candidate.length !== expected.length) return false
    return timingSafeEqual(candidate, expected)
  }

  async function setPin(input: { pin: string; oldPin?: string | null }): Promise<void> {
    if (!secrets || !secrets.available()) {
      throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持安全存储（safeStorage 不可用），无法设置编辑锁')
    }
    validatePinFormat(input?.pin)
    const stored = await storedHash()
    if (stored) {
      // 已上锁：改 PIN 必须验旧
      if (!(await verifyPin(input.oldPin ?? ''))) {
        throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, '旧 PIN 不正确，无法修改编辑锁', {
          reason: 'prompt-pin-old-mismatch'
        })
      }
    }
    await secrets.set(secretKey, hashPin(input.pin))
  }

  async function clearPin(input: { pin: string }): Promise<{ previouslyLocked: boolean }> {
    const stored = await storedHash()
    // stored 非空说明 secrets 必然存在（storedHash 在 secrets 缺失时恒返回 null），这里显式收口类型
    if (!stored || !secrets) return { previouslyLocked: false }
    if (!(await verifyPin(input?.pin ?? ''))) {
      throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, 'PIN 不正确，无法解除编辑锁', {
        reason: 'prompt-pin-clear-mismatch'
      })
    }
    await secrets.clear(secretKey)
    return { previouslyLocked: true }
  }

  async function requireUnlocked(pin?: string | null): Promise<void> {
    const stored = await storedHash()
    if (!stored) return
    if (!(await verifyPin(pin ?? ''))) {
      throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, '提示词已加编辑锁，需要正确 PIN 才能修改', {
        reason: 'prompt-locked'
      })
    }
  }

  return { isLocked, verifyPin, setPin, clearPin, requireUnlocked }
}
