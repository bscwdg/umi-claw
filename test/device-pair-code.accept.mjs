// test/device-pair-code.accept.mjs —— 配对短认证码 / 协议协商字段 / 限流器（WP-A 纯逻辑）
//
// 覆盖：
// C1 pairCode：固定跨端向量（固件 C 侧必须复现 265997）、6 位前导零、确定性、
//    非法输入拒绝、恒定时间比较谓词；
// C2 protocol：hello.pairNonce / pair_required.challenge,code,codeTtlSec /
//    pair_approved.challenge 的解析往返与非法值拒绝；PAIR_CODE_MISMATCH 错误码；
// C3 rateLimiter：滑动窗口阈值、auth 连续失败冷却/退避/成功清零、时钟可注入、retryAfter。
//
// 零 npm 依赖，bundle 真源码 electron/main/device/{pairCode,protocol,rateLimiter}.ts。

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, writeJson } from './_lib.mjs'

const pairCodeMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/pairCode.ts', 'device-pair-code.mjs')).href
)
const protocolMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/protocol.ts', 'device-pair-code-protocol.mjs')).href
)
const rateMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/rateLimiter.ts', 'device-rate-limiter.mjs')).href
)
const errorsMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/errors.ts', 'device-pair-code-errors.mjs')).href
)

const {
  generatePairNonce,
  generatePairChallenge,
  derivePairCode,
  pairCodeEqual,
  PAIR_CODE_MESSAGE
} = pairCodeMod
const { parseDeviceMessage, parseHostMessage, encodeMessage, DeviceProtocolError } = protocolMod
const { DeviceRateLimiter } = rateMod
const { isDeviceErrorCode, toDeviceBridgeError } = errorsMod

const r = new Recorder('device-pair-code')

await r.check('C1', '配对码：固定跨端向量/前导零/确定性/输入校验/恒定时间比较', () => {
  // 固定向量：key=ASCII(base64url(0123456789abcdef)) || ASCII(base64url(fedcba9876543210))
  // 与 feiyu_device/main/pair_code.c 的自测向量必须一致（计划 §18.4）。
  const nonce = 'MDEyMzQ1Njc4OWFiY2RlZg'
  const challenge = 'ZmVkY2JhOTg3NjU0MzIxMA'
  assertEq(derivePairCode(nonce, challenge), '265997', '固定 HMAC-SHA256 向量')
  assertEq(PAIR_CODE_MESSAGE, 'feiyu-pair-code-v1', '派生消息常量（跨端契约）')

  // 任意输入都是 6 位十进制（保留前导零），且确定性
  const n = generatePairNonce()
  const c = generatePairChallenge()
  assert(/^[A-Za-z0-9_-]{22}$/.test(n), 'nonce 为 16B base64url（22 字符）')
  assert(/^[A-Za-z0-9_-]{22}$/.test(c), 'challenge 为 16B base64url（22 字符）')
  const code1 = derivePairCode(n, c)
  const code2 = derivePairCode(n, c)
  assert(/^[0-9]{6}$/.test(code1), '派生码恒为 6 位数字')
  assertEq(code1, code2, '相同输入确定输出')
  assert(derivePairCode(c, n) !== code1, '交换 nonce/challenge 得到不同码（绑定双方随机量）')

  // 前导零：构造多组随机输入，至少在大量样本里出现一次以 0 开头（验证 padStart 口径）
  let sawLeadingZero = false
  for (let i = 0; i < 2000; i += 1) {
    const code = derivePairCode(generatePairNonce(), generatePairChallenge())
    if (code[0] === '0') {
      sawLeadingZero = true
      assertEq(code.length, 6, '前导零不丢长度')
      break
    }
  }
  assert(sawLeadingZero, '2000 组样本应出现前导零码（padStart 生效）')

  // 非法输入抛错（不能静默派生弱码）
  for (const bad of ['', 'short', 'has space!!!!!!!!!!!!!!!!', 'bad/char+x=============']) {
    let threw = false
    try {
      derivePairCode(bad, challenge)
    } catch {
      threw = true
    }
    assert(threw, `非法 nonce 应拒绝：${JSON.stringify(bad).slice(0, 30)}`)
  }

  // 恒定时间比较谓词：只接受两个合法 6 位码
  assert(pairCodeEqual('265997', '265997'), '相同码相等')
  assert(!pairCodeEqual('265997', '265998'), '不同码不等')
  assert(!pairCodeEqual('12345', '12345'), '非 6 位不相等（不抛）')
  assert(!pairCodeEqual('abcdef', 'abcdef'), '非数字不相等')
  assert(!pairCodeEqual(undefined, '265997'), '空值安全返回 false')
  return '配对码纯逻辑 ✓'
})

await r.check('C2', '协议：配对协商新字段解析/序列化往返与非法值拒绝', () => {
  const nonce = 'MDEyMzQ1Njc4OWFiY2RlZg'
  const challenge = 'ZmVkY2JhOTg3NjU0MzIxMA'

  // hello.pairNonce
  const hello = parseDeviceMessage({
    type: 'hello', protocol: 1, deviceId: 'feiyu-esp32', pairNonce: nonce
  })
  assertEq(hello.pairNonce, nonce, 'hello.pairNonce 解析')
  const helloRound = JSON.parse(encodeMessage(hello))
  assertEq(helloRound.pairNonce, nonce, 'hello 序列化往返保留 pairNonce')

  // pair_required 新字段（宿主→设备）
  const required = parseHostMessage({
    type: 'pair_required',
    deviceId: 'feiyu-esp32',
    challenge,
    code: '265997',
    codeTtlSec: 300
  })
  assertEq(required.challenge, challenge, 'pair_required.challenge')
  assertEq(required.code, '265997', 'pair_required.code')
  assertEq(required.codeTtlSec, 300, 'pair_required.codeTtlSec')
  const requiredRound = JSON.parse(encodeMessage(required))
  assertEq(requiredRound.code, '265997', 'pair_required 往返')

  // pair_approved.challenge
  const approved = parseHostMessage({
    type: 'pair_approved', deviceId: 'feiyu-esp32', token: 'tok-123', challenge
  })
  assertEq(approved.challenge, challenge, 'pair_approved.challenge')

  // 新错误码进入合法错误消息
  const errMsg = parseHostMessage({ type: 'error', code: 'PAIR_CODE_MISMATCH' })
  assertEq(errMsg.code, 'PAIR_CODE_MISMATCH', 'PAIR_CODE_MISMATCH 合法')

  // 运行时错误码白名单与折叠映射必须同步（审查 #1：否则会被折叠成 INTERNAL_ERROR）
  assertEq(isDeviceErrorCode('PAIR_CODE_MISMATCH'), true, 'PAIR_CODE_MISMATCH 在运行时白名单')
  const folded = toDeviceBridgeError({ code: 'PAIR_CODE_MISMATCH', message: 'x' })
  assertEq(folded.code, 'PAIR_CODE_MISMATCH', '折叠错误时保留稳定码，不降级 INTERNAL_ERROR')

  // 旧消息（无新字段）仍可解析：向后兼容旧固件/旧宿主
  assert(parseDeviceMessage({ type: 'hello', protocol: 1, deviceId: 'old-dev' }), '旧 hello 兼容')
  assert(parseHostMessage({ type: 'pair_required', deviceId: 'old-dev' }), '旧 pair_required 兼容')
  assert(parseHostMessage({ type: 'pair_approved', token: 't' }), '旧 pair_approved 兼容')

  // 非法 pairNonce / code / TTL 必须被拒
  const badCases = [
    ['hello pairNonce 太短', () => parseDeviceMessage({ type: 'hello', protocol: 1, deviceId: 'd', pairNonce: 'abc' })],
    ['hello pairNonce 字符集', () => parseDeviceMessage({ type: 'hello', protocol: 1, deviceId: 'd', pairNonce: 'has space!!!!!!' })],
    ['pair_required code 非 6 位', () => parseHostMessage({ type: 'pair_required', code: '12345' })],
    ['pair_required code 非数字', () => parseHostMessage({ type: 'pair_required', code: 'abcdef' })],
    ['pair_required TTL 非整数', () => parseHostMessage({ type: 'pair_required', codeTtlSec: 12.5 })],
    ['pair_required TTL 超上限', () => parseHostMessage({ type: 'pair_required', codeTtlSec: 99999 })],
    ['pair_approved challenge 非法', () => parseHostMessage({ type: 'pair_approved', token: 't', challenge: 'x' })]
  ]
  for (const [label, fn] of badCases) {
    let thrown = null
    try {
      fn()
    } catch (e) {
      thrown = e
    }
    assert(thrown instanceof DeviceProtocolError, `${label} 应抛 DeviceProtocolError`)
  }
  return '协议协商字段 ✓'
})

await r.check('C3', '限流器：滑动窗口精确 retryAfter/拒绝不入列/跨周期指数退避/sweep', () => {
  // —— 实例 1：滑动窗口 ——
  let nowW = 1_000_000
  const win = new DeviceRateLimiter({
    windowMs: 60_000, maxEventsPerWindow: 3, now: () => nowW
  })
  const wk = '192.168.31.78|feiyu-esp32'
  assertEq(win.hit(wk).allowed, true, 'hit 1')
  assertEq(win.hit(wk).allowed, true, 'hit 2')
  assertEq(win.hit(wk).allowed, true, 'hit 3（阈值内）')
  // 第 4 次恰在 t=1_000_000 拒绝；最早命中要到 t=1_060_000 才滑出，retryAfter=60
  const blocked = win.hit(wk)
  assertEq(blocked.allowed, false, 'hit 4 超窗口拒绝')
  assertEq(blocked.reason, 'window', '拒绝原因 window')
  assertEq(blocked.retryAfterSec, 60, '窗口 retryAfter 精确为 60s')
  // 连续拒绝不应把 hits 撑大：把时间推进到最早命中刚好滑出（==cutoff 语义，+60000）
  nowW += 60_000
  assertEq(win.hit(wk).allowed, true, '恰满窗口长度后最早戳被清，重新放行（<=cutoff）')

  // —— 实例 2：auth 跨冷却周期指数退避（慢速爆破也会被拉长） ——
  let nowA = 2_000_000
  const auth = new DeviceRateLimiter({
    maxAuthFailures: 3, cooldownMs: 10_000, backoffFactor: 2,
    maxCooldownMs: 40_000, now: () => nowA
  })
  const ak = '192.168.31.78|feiyu-esp32'
  assertEq(auth.checkAuth(ak).allowed, true, '冷却前 auth 检查放行')
  auth.noteAuthFailure(ak)
  auth.noteAuthFailure(ak)
  const third = auth.noteAuthFailure(ak)
  assertEq(third.allowed, false, '第 3 次失败进入第 1 级冷却')
  assertEq(third.retryAfterSec, 10, '第 1 级冷却 10s')
  assertEq(auth.checkAuth(ak).allowed, false, '冷却期内 auth 被拦')

  // 冷却到期后 checkAuth 放行，但失败计数未清零；第 4–6 次失败触发第 2 级（20s）
  nowA += 10_001
  assertEq(auth.checkAuth(ak).allowed, true, '第 1 级冷却到期放行（计数仍保留）')
  auth.noteAuthFailure(ak) // 4
  auth.noteAuthFailure(ak) // 5
  const sixth = auth.noteAuthFailure(ak) // 6 → level 2
  assertEq(sixth.allowed, false, '第 6 次失败进入第 2 级冷却')
  assertEq(sixth.retryAfterSec, 20, '跨周期退避翻倍到 20s（审查 #2）')

  // 第 9 次 → 第 3 级 40s；第 12 次 → 第 4 级本应 80s，被 maxCooldown 封顶 40s
  nowA += 20_001
  auth.noteAuthFailure(ak); auth.noteAuthFailure(ak)
  assertEq(auth.noteAuthFailure(ak).retryAfterSec, 40, '第 3 级 40s')
  nowA += 40_001
  for (let i = 0; i < 3; i += 1) auth.noteAuthFailure(ak)
  assertEq(auth.checkAuth(ak).allowed, false, '封顶级仍在冷却')
  assertEq(auth.noteAuthFailure(ak).retryAfterSec, 40, '超过 maxCooldown 封顶 40s')

  // auth 成功清零：冷却立即解除，计数重置
  auth.noteAuthSuccess(ak)
  assertEq(auth.checkAuth(ak).allowed, true, '成功后冷却解除')
  assertEq(auth.noteAuthFailure(ak).allowed, true, '成功后失败计数重置（第 1 次不封）')

  // —— 实例 3：key 隔离 + reset ——
  const iso = new DeviceRateLimiter({ maxEventsPerWindow: 1, now: () => 0 })
  assertEq(iso.hit('10.0.0.9|a').allowed, true, 'key a 首次放行')
  assertEq(iso.hit('10.0.0.10|b').allowed, true, '不同 IP key 独立计数')
  assertEq(iso.hit('10.0.0.9|a').allowed, false, 'key a 第二次被限')
  iso.reset()
  assertEq(iso.hit('10.0.0.9|a').allowed, true, 'reset 后全部清空')
  return '限流器纯逻辑 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-device-pair-code.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
