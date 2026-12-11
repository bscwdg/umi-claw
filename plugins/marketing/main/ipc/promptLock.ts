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
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'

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

/**
 * 编辑锁的恢复密码：项目地址。
 * 为什么允许用公开地址当恢复码：这道锁的定位是「防误触」而非强身份认证（见文件头），
 * 给忘记 PIN 的人一个自助重置入口，总比逼他删数据目录更符合产品预期。
 * 注意口径（对抗审查 P1/P2）：恢复码是**公开值**，UI 会直接展示它；所以「比对只在主进程」
 * 不等于「值只存在于主进程」。不要把恢复码当成秘密，也不要声称这道锁能防他人。
 */
export const PROMPT_LOCK_RECOVERY_CODE = 'https://github.com/bscwdg/umi-claw'

/**
 * 恢复密码归一化：trim + 忽略大小写 + 去尾部斜杠（兼容 README 里的 .git clone 地址）。
 * 为什么归一化：用户多从浏览器地址栏/README 复制，常带首尾空白/大写/结尾斜杠/`.git`，
 * 表面写法不同不代表密码不同；但只放宽这些书写差异，不把任意地址都当成恢复码。
 */
export function normalizeRecoveryCode(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
}

/**
 * 恢复码比对：归一化后用 timingSafeEqual。
 * 长度不同时无法调 timingSafeEqual（它会抛 RangeError），先比长度返回 false；
 * 长度本身不是秘密（恢复码就是公开项目地址），不构成额外信息泄漏。
 */
function recoveryCodeMatches(input: unknown): boolean {
  const candidate = Buffer.from(normalizeRecoveryCode(input), 'utf8')
  const expected = Buffer.from(normalizeRecoveryCode(PROMPT_LOCK_RECOVERY_CODE), 'utf8')
  if (candidate.length !== expected.length) return false
  return timingSafeEqual(candidate, expected)
}

export interface PromptLock {
  isLocked(): Promise<boolean>
  verifyPin(pin: string): Promise<boolean>
  /** 首设免旧 PIN；已锁后改设必须给对 oldPin */
  setPin(input: { pin: string; oldPin?: string | null }): Promise<void>
  /** 清除锁（必须给对当前 PIN）；返回清之前是否真的锁着，供 UI 区分「真解锁」与「本就未锁」 */
  clearPin(input: { pin: string }): Promise<{ previouslyLocked: boolean }>
  /**
   * 忘记 PIN 的恢复入口：用恢复密码把 PIN 重设为新 PIN（**不解除锁**，只换 Pin）。
   * 恢复码是公开项目地址（UI 会展示，见 PROMPT_LOCK_RECOVERY_CODE 注释），不是秘密；
   * 恢复码错 → PLUGIN_PERMISSION_DENIED(reason=prompt-recovery-mismatch)；
   * 未上锁 → VALIDATION_ERROR(reason=prompt-not-locked)（首设锁走 setPin）；
   * 新 PIN 仍按 PIN_RE 校验；secrets 不可用 → SETUP_REQUIRED；PIN 依旧只存 SHA-256。
   */
  resetPinWithRecovery(input: { recoveryCode: string; pin: string }): Promise<{ locked: true }>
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
    // 对抗审查 P2-1：读失败不能当「未上锁」。读异常统一转成明确错误（fail-closed），
    // 否则钥匙串抖动一次就会让 requireUnlocked 直接放行、setPin 跳过旧 PIN 校验。
    let raw: string | null
    try {
      raw = await secrets.get(secretKey)
    } catch {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '读取编辑锁失败，已拒绝本次操作', {
        reason: 'prompt-lock-read-failed'
      })
    }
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

  async function resetPinWithRecovery(input: { recoveryCode: string; pin: string }): Promise<{ locked: true }> {
    // 先挡环境不支持：没有 safeStorage 就只能 SETUP_REQUIRED，绝不退化成明文/内存锁
    if (!secrets || !secrets.available()) {
      throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持安全存储（safeStorage 不可用），无法重置编辑锁')
    }
    // 恢复口语义是「把已锁的 PIN 重设」：未锁时不该被当成静默上锁入口（对抗审查 P3）。
    // 首次设锁走 setPin（未锁也允许），两条路各司其职，避免 IPC 语义与 UI 文案分叉。
    if (!(await isLocked())) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '当前没有编辑锁，无法重置 PIN', {
        reason: 'prompt-not-locked'
      })
    }
    // 恢复码是重置的门：错码一律 PERMISSION_DENIED，不因新 PIN 形态不同而改变失败语义
    if (!recoveryCodeMatches(input?.recoveryCode)) {
      // 失败信封只带固定文案与 reason，不回显用户输入的恢复码（它不该出现在日志/错误里）
      throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, '恢复密码不正确，无法重置编辑锁', {
        reason: 'prompt-recovery-mismatch'
      })
    }
    // 过了恢复码才校验新 PIN 形态：格式错不该落盘，也不该改动既有锁
    validatePinFormat(input?.pin)
    // 只覆盖 PIN 哈希、不动其它状态：锁仍然是锁，旧 PIN 从此失效
    await secrets.set(secretKey, hashPin(input.pin))
    return { locked: true }
  }

  async function requireUnlocked(pin?: string | null): Promise<void> {
    let stored: string | null
    try {
      stored = await storedHash()
    } catch {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '读取编辑锁失败，已拒绝修改（请稍后重试）', {
        reason: 'prompt-lock-read-failed'
      })
    }
    if (!stored) return
    if (!(await verifyPin(pin ?? ''))) {
      throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, '提示词已加编辑锁，需要正确 PIN 才能修改', {
        reason: 'prompt-locked'
      })
    }
  }

  return { isLocked, verifyPin, setPin, clearPin, resetPinWithRecovery, requireUnlocked }
}
