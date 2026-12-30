// electron/main/device/pairCode.ts —— 配对短认证码（SAS）派生与恒定时间比较（纯 Node）
//
// 为什么是独立纯模块：配对码要同时被 pairing 状态机、session 和零依赖 accept
// 测试引用，不能耦合 Electron/ws。固件 C 侧用同一套字节口径复现，固定向量由
// test/device-pair-code.accept.mjs 锁住，跨端不一致会立刻红。
//
// 口径（与 feiyu_device/main/pair_code.c 对齐，见 feiyu_device_bridge_plan.md §18.2）：
//   pairNonce / challenge 都是 16 字节随机数的 base64url 文本；
//   HMAC key = ASCII(pairNonce) || ASCII(challenge)（直接拼文本，两端都不必先解码）；
//   msg = 固定 ASCII「feiyu-pair-code-v1」；
//   code = HMAC-SHA256 前 4 字节按 big-endian 读 uint32，对 1_000_000 取模，
//          十进制左侧补零到 6 位（前导零必须保留，如 048213）。
//
// 安全边界：这是「短认证码」而非密钥协商，防的是同 deviceId 的第二条网络连接
// 冒领批准 token（冒名会话的 nonce/challenge 不同，码与设备屏不一致，用户不会确认）。
// 不防用户自己在恶意设备上确认，也不替代未来的 ECDH 身份认证。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const PAIR_CODE_DIGITS = 6
export const PAIR_CODE_MOD = 1_000_000
export const PAIR_CODE_MESSAGE = 'feiyu-pair-code-v1'
export const PAIR_NONCE_BYTES = 16
export const PAIR_CHALLENGE_BYTES = 16

/** 设备每次 hello 新生成的 pairNonce：16 随机字节的 base64url（无填充）。 */
export function generatePairNonce(): string {
  return randomBytes(PAIR_NONCE_BYTES).toString('base64url')
}

/** 宿主在 pair_required 中下发的一次性 challenge。 */
export function generatePairChallenge(): string {
  return randomBytes(PAIR_CHALLENGE_BYTES).toString('base64url')
}

/**
 * 由两端各自持有的 pairNonce 与 challenge 派生 6 位十进制码（带前导零）。
 * 入参必须是非空 base64url 字符串；非法输入抛错，避免静默派生出可猜的码。
 */
export function derivePairCode(pairNonce: string, challenge: string): string {
  if (typeof pairNonce !== 'string' || pairNonce.length < 8 || pairNonce.length > 64) {
    throw new TypeError('pairNonce 非法')
  }
  if (typeof challenge !== 'string' || challenge.length < 8 || challenge.length > 64) {
    throw new TypeError('challenge 非法')
  }
  if (!/^[A-Za-z0-9_-]+$/.test(pairNonce) || !/^[A-Za-z0-9_-]+$/.test(challenge)) {
    throw new TypeError('pairNonce/challenge 必须是 base64url')
  }
  // key 是两段 base64url 文本的 ASCII 字节拼接；ASCII 子集下 UTF-8 字节即字符码。
  const key = Buffer.from(pairNonce + challenge, 'ascii')
  const digest = createHmac('sha256', key).update(PAIR_CODE_MESSAGE, 'ascii').digest()
  const value = digest.readUInt32BE(0) % PAIR_CODE_MOD
  return value.toString().padStart(PAIR_CODE_DIGITS, '0')
}

// 展示格式化是无依赖纯函数（渲染端也要用），抽到 pairCodeFormat.ts 避免把 node:crypto
// 带进 Vue 渲染包；这里 re-export 保持后端「配对码工具都从 pairCode 取」的使用习惯。
export { formatPairCodeForDisplay } from './pairCodeFormat'

/** 恒定时间比较两个 6 位码；长度不符直接 false（不抛，便于会话层当校验谓词）。 */
export function pairCodeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== PAIR_CODE_DIGITS || b.length !== PAIR_CODE_DIGITS) return false
  if (!/^[0-9]{6}$/.test(a) || !/^[0-9]{6}$/.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'ascii'), Buffer.from(b, 'ascii'))
}
