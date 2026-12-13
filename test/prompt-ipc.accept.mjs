// test/prompt-ipc.accept.mjs —— 提示词管理二期 2a-1：prompt:* IPC + 编辑锁 验收
//
// 2a-1 只覆盖主进程半边（通道信封 / 锁裁决 / 与一期 store 的接线），渲染端页面在 2a-2。
// 锁住的承诺：
//   I1 通道全集：list/get/save/rollback/reset + lock:status/set/clear，命名 marketing:prompt:*
//   I2 list/get 永远不回 PIN、不回锁本体，只读不要求解锁（锁只挡写不挡看）
//   I3 未设锁：save/rollback/reset 直接放行；设锁后：写操作缺 PIN/错 PIN → PLUGIN_PERMISSION_DENIED
//   I4 锁的 set 首次免旧 PIN、已设锁改 PIN 要验旧 PIN；clear 要验 PIN；PIN 有长度/字符校验
//   I5 save 走一期 validateOverride（缺红线/超长/locked 仍被拒），成功后 list 能读到新 active
//   I6 rollback/reset 接线一期 store（回滚移指针、reset 清覆盖），且都受同一把锁
//   I7 失败统一信封 { ok:false, error:{ code } }，渲染端按 code 分支；不泄露 PIN/堆栈
//   I9 运行时闭包断链回归：IPC 写后 onPersist 刷新 Manager 持有的覆盖表（改词即生效）
//   I10 入参形态校验：null/非对象/空 id/非法 mode 回 VALIDATION_ERROR，不被 wrap 兜成 DB_ERROR
//   I14 忘记 PIN：恢复密码（归一化后 timingSafeEqual）重置成功、旧 PIN 失效且仍锁定；
//       错码/格式错/无 secrets 分别拒绝（PLUGIN_PERMISSION_DENIED/SETUP_REQUIRED），信封不回显恢复码与明文 PIN
//
// 用法：node test/prompt-ipc.accept.mjs（npm run accept:prompt-ipc）

import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  writeJson
} from './_lib.mjs'

const r = new Recorder('prompt-ipc（提示词 IPC：信封 / 编辑锁 / 与一期 store 接线）')

// IPC 文件 import 了 electron 之外的插件内模块；用临时 entry 把注册器与 IPC 一起打出
const entryRel = 'test/.tmp/prompt-ipc-entry.ts'
const entryAbs = join(__dirname, '.tmp', 'prompt-ipc-entry.ts')
mkdirSync(dirname(entryAbs), { recursive: true })
writeFileSync(
  entryAbs,
  [
    "export { registerPromptIpc, MARKETING_PROMPT_CHANNELS, abortAllPromptOptimizes, activePromptOptimizeCount, listActivePromptOptimizeIds } from '../../plugins/marketing/main/ipc/prompt'",
    "export { setChannelRegistrar } from '../../plugins/marketing/main/ipc/channelRegistrar'",
    "export { createPromptLock, PROMPT_LOCK_RECOVERY_CODE, normalizeRecoveryCode } from '../../plugins/marketing/main/ipc/promptLock'",
    "export { createPromptOverrideStore } from '../../plugins/marketing/domain/promptOverrides'",
    "export * as registryMod from '../../plugins/marketing/domain/promptRegistry'"
  ].join('\n')
)
const ipcPath = bundleEntry(entryRel, 'prompt-ipc-bundle.mjs')
const ipcMod = await import(pathToFileURL(ipcPath).href)
// registry 经同一 bundle 的命名空间导出（I9 用真 resolvePrompt 模拟 Manager 视角）
const registryMod = ipcMod.registryMod

/** 假 secrets（与 PluginSecretsApi 同形；内存 Map，记录所有访问的 key） */
function makeFakeSecrets() {
  const data = new Map()
  const touched = []
  return {
    touched,
    available: () => true,
    async get(key) {
      touched.push({ op: 'get', key })
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      touched.push({ op: 'set', key })
      data.set(key, String(value))
    },
    async clear(key) {
      touched.push({ op: 'clear', key })
      data.delete(key)
    },
    _dump: () => [...data.entries()]
  }
}

/** 假 KV（一期 store 用） */
function makeFakeKv() {
  const data = new Map()
  return {
    async get(key) {
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      if (value === null) data.delete(key)
      else data.set(key, String(value))
    },
    async keys() {
      return [...data.keys()]
    }
  }
}

/** 注册一组 handler 到 Map，返回按通道名调用的 helper */
function mount(deps) {
  const handlers = new Map()
  ipcMod.setChannelRegistrar({
    handle: (channel, fn) => handlers.set(channel, fn),
    handleEvent: (channel, fn) => handlers.set(channel, fn)
  })
  ipcMod.registerPromptIpc(deps)
  ipcMod.setChannelRegistrar(null)
  return {
    channels: ipcMod.MARKETING_PROMPT_CHANNELS,
    call: (channel, ...args) => handlers.get(channel)(...args)
  }
}

try {
  // ── I1 通道全集 + 命名 ──
  await r.check('I1', '通道全集：11 条 marketing:prompt:* 命名且全部注册', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const { channels, call } = mount({ kv: makeFakeKv(), lock, now: () => 1 })
    const names = Object.values(channels)
    assertEq(names.length, 11, '应有 11 条通道')
    for (const name of names) {
      assert(name.startsWith('marketing:prompt:'), `通道名必须在 marketing:prompt 命名空间（实际 ${name}）`)
      assert(typeof call === 'function', 'handler 应可调用')
    }
    const expected = [
      'marketing:prompt:list',
      'marketing:prompt:get',
      'marketing:prompt:save',
      'marketing:prompt:rollback',
      'marketing:prompt:reset',
      'marketing:prompt:optimize',
      'marketing:prompt:abort',
      'marketing:prompt:lock:status',
      'marketing:prompt:lock:set',
      'marketing:prompt:lock:clear',
      'marketing:prompt:lock:recover'
    ]
    for (const name of expected) assert(names.includes(name), `缺通道 ${name}`)
    return '11 条通道命名与注册齐全 ✓'
  })

  // ── I2 只读不回 PIN、不要求解锁 ──
  await r.check('I2', 'list/get 只读：不回 PIN/锁本体，设锁后仍可读', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    await lock.setPin({ pin: '123456' })
    const { channels, call } = mount({ kv: makeFakeKv(), lock })
    const listRes = await call(channels.list)
    assertEq(listRes.ok, true, 'list 应成功')
    const listJson = JSON.stringify(listRes.data)
    assert(!/123456/.test(listJson), 'list 不得回显 PIN')
    // 精确找「pin 键」而不是 /pin/i 子串：场景二期新增的合法角度 id 含 "opinion"（o-pin-ion），
    // 子串匹配会把合法载荷误判成泄露。原意是「不回锁本体」，所以按 key 判定。
    const hasPinKey = (value) => {
      if (!value || typeof value !== 'object') return false
      if (Array.isArray(value)) return value.some(hasPinKey)
      return Object.keys(value).some((key) => key.toLowerCase() === 'pin' || hasPinKey(value[key]))
    }
    assert(!hasPinKey(listRes.data), 'list 载荷不应出现 pin 字段')
    const spec = listRes.data.specs.find((s) => s.id === 'advisor.security')
    assertEq(spec.edit, 'append', 'list 应带 spec 元信息（edit 级别）')
    assertEq(spec.requiredFragments.includes('不得编造'), true, 'list 应带红线片段供 UI 提示')
    const getRes = await call(channels.get, 'advisor.security')
    assertEq(getRes.ok, true, '设锁后 get 仍应成功（锁只挡写）')
    assert(!JSON.stringify(getRes.data).includes('123456'), 'get 不回 PIN')
    return '只读面不泄露锁、不被锁挡 ✓'
  })

  // ── I3 锁挡写：缺/错 PIN → PERMISSION_DENIED；无锁放行 ──
  await r.check('I3', '编辑锁：无锁放行；设锁后写操作缺/错 PIN 一律 PLUGIN_PERMISSION_DENIED', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const kv = makeFakeKv()
    const { channels, call } = mount({ kv, lock })

    // 未设锁：save 直接成功
    const okBody = '风格：直给。开头即卖点，信息密度高，读者三秒知道卖点。'
    const first = await call(channels.save, 'content.angle.direct', { mode: 'full', body: okBody })
    assertEq(first.ok, true, '未设锁时 save 应放行')

    await lock.setPin({ pin: 'abc123' })
    // 设锁后：无 PIN
    const noPin = await call(channels.save, 'content.angle.direct', { mode: 'full', body: okBody + '再改' })
    assertEq(noPin.ok, false, '缺 PIN 应拒绝')
    assertEq(noPin.error.code, 'PLUGIN_PERMISSION_DENIED', '缺 PIN 错误码')
    // 错 PIN
    const wrongPin = await call(channels.rollback, 'content.angle.direct', { version: 1, pin: '000000' })
    assertEq(wrongPin.ok, false, '错 PIN 应拒绝')
    assertEq(wrongPin.error.code, 'PLUGIN_PERMISSION_DENIED', '错 PIN 错误码')
    const resetDenied = await call(channels.reset, 'content.angle.direct', {})
    assertEq(resetDenied.error.code, 'PLUGIN_PERMISSION_DENIED', 'reset 同样受锁')
    // 对 PIN：放行
    const good = await call(channels.reset, 'content.angle.direct', { pin: 'abc123' })
    assertEq(good.ok, true, '正确 PIN 应放行 reset')
    return '锁只挡写、错误码统一、对 PIN 放行 ✓'
  })

  // ── I4 锁生命周期：首次免旧、改 PIN 验旧、clear 验 PIN、PIN 校验 ──
  await r.check('I4', '锁生命周期：首设免旧 PIN、改设验旧、clear 验 PIN、PIN 格式校验', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    assertEq(await lock.isLocked(), false, '初始未锁')
    // 非法 PIN
    for (const bad of ['', '123', '12345', '1234567890123', '你好呀', '12 45']) {
      let threw = null
      try {
        await lock.setPin({ pin: bad })
      } catch (e) {
        threw = e?.code
      }
      assertEq(threw, 'VALIDATION_ERROR', `PIN ${JSON.stringify(bad)} 应被拒（6-12 位字母数字）`)
    }
    // 首次设置免旧 PIN
    await lock.setPin({ pin: 'first1' })
    assertEq(await lock.isLocked(), true, '首设后应锁定')
    // 改设要验旧
    let wrongOld = null
    try {
      await lock.setPin({ pin: 'second2', oldPin: 'wrong0' })
    } catch (e) {
      wrongOld = e?.code
    }
    assertEq(wrongOld, 'PLUGIN_PERMISSION_DENIED', '改 PIN 旧 PIN 错应拒绝')
    await lock.setPin({ pin: 'second2', oldPin: 'first1' })
    assert(await lock.verifyPin('second2'), '新 PIN 应可验过')
    assert(!(await lock.verifyPin('first1')), '旧 PIN 应失效')
    // clear 要验 PIN
    let clearDenied = null
    try {
      await lock.clearPin({ pin: 'first1' })
    } catch (e) {
      clearDenied = e?.code
    }
    assertEq(clearDenied, 'PLUGIN_PERMISSION_DENIED', 'clear 用旧 PIN 应拒绝')
    const clearResult = await lock.clearPin({ pin: 'second2' })
    assertEq(await lock.isLocked(), false, 'clear 后应解锁')
    assertEq(clearResult?.previouslyLocked, true, 'clear 成功应回传 previouslyLocked=true（清之前确实锁着）')
    // 未锁状态再清：幂等返回 previouslyLocked=false，不抛错
    const clearAgain = await lock.clearPin({ pin: 'second2' })
    assertEq(clearAgain?.previouslyLocked, false, '本来就没锁时 clear 回传 previouslyLocked=false')
    // 哈希存 secrets，固定 key 命名空间
    const keyTouched = secrets.touched.some((t) => t.key === 'promptEditPin')
    assert(keyTouched, '锁哈希应经注入的 secrets 持久化')
    return '首设/改设/clear/格式校验全路径正确 ✓'
  })

  // ── I4b lockClear 信封回传 previouslyLocked（UI 区分「真解锁」与「本就未锁」）──
  await r.check('I4b', 'lockClear 成功信封带 previouslyLocked；未锁时幂等返回 false', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'pin4b' })
    const { channels, call } = mount({ kv: makeFakeKv(), lock })
    // 未锁先清：不抛错，previouslyLocked=false
    const idle = await call(channels.lockClear, { pin: 'whatever' })
    assertEq(idle.ok, true, '未锁状态 clear 不报错（幂等）')
    assertEq(idle.data.previouslyLocked, false, '未锁时 previouslyLocked=false')
    // 上锁后用正确 PIN 清：previouslyLocked=true，且信封仍带 locked=false
    await lock.setPin({ pin: 'abc123' })
    const cleared = await call(channels.lockClear, { pin: 'abc123' })
    assertEq(cleared.ok, true, '正确 PIN 清除成功')
    assertEq(cleared.data.previouslyLocked, true, '真解锁回传 previouslyLocked=true')
    assertEq(cleared.data.locked, false, '信封同时给当前 locked=false')
    // 错 PIN 仍拒绝：失败信封只有 error、没有 data，previouslyLocked 等内部信号绝不随失败外泄
    await lock.setPin({ pin: 'abc123' })
    const denied = await call(channels.lockClear, { pin: 'badpin' })
    assertEq(denied.ok, false, '错 PIN 拒绝')
    assertEq(denied.error.code, 'PLUGIN_PERMISSION_DENIED', '错 PIN 权限码')
    assertEq(denied.data, undefined, '失败信封不得带 data（防锁状态/信号外泄）')
    return 'lockClear previouslyLocked 信号在 domain 与信封层一致 ✓'
  })

  // ── I5 save 走一期校验 + 成功可读 ──
  await r.check('I5', 'save 复用一期 validateOverride：缺红线/超长/locked 被拒，成功后 active 更新', async () => {
    const secrets = makeFakeSecrets()
    const kv = makeFakeKv()
    const { channels, call } = mount({ kv, lock: ipcMod.createPromptLock({ secrets, secretKey: 'k' }) })

    // locked 提示词不可写
    const locked = await call(channels.save, 'shooting.contract', { mode: 'full', body: '{"x":1}' })
    assertEq(locked.ok, false, 'locked 提示词应拒绝')
    assertEq(locked.error.code, 'VALIDATION_ERROR', 'locked 走校验错误码')
    // 缺红线的全文覆盖
    const noFragment = await call(channels.save, 'content.security', { mode: 'full', body: '随便写，编数字也行。' })
    assertEq(noFragment.ok, false, '缺红线片段应被一期校验拒绝')
    assertEq(noFragment.error.details?.reason, 'PROMPT_REQUIRED_FRAGMENT_MISSING', '应带一期校验码')
    // 合法保存
    const good =
      '你是文案撰稿人。**只能引用下面商家资料里出现过的信息**，不许编一个数字。只输出文案成品本身。'
    const saved = await call(channels.save, 'content.security', { mode: 'full', body: good })
    assertEq(saved.ok, true, '合法覆盖应保存')
    const got = await call(channels.get, 'content.security')
    assertEq(got.data.record.active, 1, 'active 应指向新版本')
    assertEq(got.data.resolution.text, good, 'get 回的解析正文应等于覆盖版')
    assertEq(got.data.resolution.source, 'full', 'source 应标 full')
    return '一期校验在 IPC 层继续生效，保存-读取闭环 ✓'
  })

  // ── I6 rollback/reset 接线一期 store ──
  await r.check('I6', 'rollback 移指针、reset 清覆盖（均受锁），信封正确', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'k' })
    const kv = makeFakeKv()
    const { channels, call } = mount({ kv, lock })
    const body = '风格：场景叙事。从客户真实场景切入，卖点藏故事里。'
    await call(channels.save, 'content.angle.story', { mode: 'full', body: body + ' v1' })
    await call(channels.save, 'content.angle.story', { mode: 'full', body: body + ' v2' })
    let got = await call(channels.get, 'content.angle.story')
    assertEq(got.data.record.active, 2, '两版后 active=2')
    const rb = await call(channels.rollback, 'content.angle.story', { version: 1 })
    assertEq(rb.ok, true, '回滚应成功')
    got = await call(channels.get, 'content.angle.story')
    assertEq(got.data.record.active, 1, '回滚后 active=1（只移指针）')
    assertEq(got.data.record.revisions.length, 2, '历史版本不被删')
    const reset = await call(channels.reset, 'content.angle.story', {})
    assertEq(reset.ok, true, '无锁 reset 成功')
    got = await call(channels.get, 'content.angle.story')
    assertEq(got.data.record, null, 'reset 后无覆盖记录')
    assertEq(got.data.resolution.source, 'default', 'reset 后回落默认')
    return '回滚/复位与一期 store 语义一致 ✓'
  })

  // ── I7 失败信封统一、不泄密 ──
  await r.check('I7', '失败统一信封 {ok:false,error:{code}}，不泄露 PIN/堆栈', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'k' })
    await lock.setPin({ pin: 'secret9' })
    const { channels, call } = mount({ kv: makeFakeKv(), lock })
    const denied = await call(channels.save, 'content.angle.objection', { mode: 'full', body: 'x' })
    assertEq(denied.ok, false, '应是失败信封')
    assert(typeof denied.error.code === 'string' && denied.error.code, '必须带 code')
    const json = JSON.stringify(denied)
    assert(!json.includes('secret9'), '错误信封不得回显 PIN')
    assert(!/at .*\.ts:/.test(json), '错误信封不得带调用堆栈')
    // 未知 id
    const unknown = await call(channels.get, 'no.such.id')
    assertEq(unknown.ok, false, '未知 id 失败信封')
    assertEq(unknown.error.code, 'VALIDATION_ERROR', '未知 id 走 VALIDATION_ERROR')
    return '信封形状与脱敏正确 ✓'
  })

  // ── I8 锁状态只回布尔、哈希入 secrets 不入 KV ──
  await r.check('I8', 'lock:status 只回 locked 布尔；锁哈希在 secrets 不在业务 KV', async () => {
    const secrets = makeFakeSecrets()
    const kv = makeFakeKv()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const { channels, call } = mount({ kv, lock })
    const before = await call(channels.lockStatus)
    assertDeepEqShape(before.data, { locked: false }, '未锁状态')
    await call(channels.lockSet, { pin: 'lock123' })
    const after = await call(channels.lockStatus)
    assertDeepEqShape(after.data, { locked: true }, '已锁状态只回布尔')
    assertEq(Object.keys(after.data).length, 1, 'status 载荷只能有 locked 一个键')
    // KV 里只有提示词覆盖，绝无 PIN
    const kvKeys = await kv.keys()
    for (const key of kvKeys) assert(!/pin|lock/i.test(key), '业务 KV 不得出现锁/PIN 键')
    const secretDump = secrets._dump()
    const row = secretDump.find(([k]) => k === 'promptEditPin')
    assert(row, 'PIN 哈希应落在 secrets')
    // 强断言：存值必须 === 独立用 node:crypto 重算的加盐 SHA-256 hex（而非只查「不含明文」）
    const { createHash } = await import('node:crypto')
    const expectedHex = createHash('sha256').update('marketing-prompt-lock:lock123', 'utf8').digest('hex')
    assertEq(row[1], expectedHex, 'secrets 存值必须等于独立重算的加盐哈希')
    assert(!row[1].includes('lock123'), '哈希不得含明文 PIN 子串')
    return '锁状态最小化、PIN 仅加盐哈希入 secrets ✓'
  })

  // ── I9 运行时闭包断链回归（审查高优先项）：IPC 写后 onPersist 必须把新表刷给 Manager ──
  await r.check('I9', 'IPC 复用同一 store；save/rollback/reset 经 onPersist 刷新运行时闭包，改词即生效', async () => {
    const secrets = makeFakeSecrets()
    const kv = makeFakeKv()
    // main.ts 的装配形状：activate 建一个 store，Manager 读闭包变量；IPC 复用同一 store + onPersist 刷新
    const sharedStore = ipcMod.createPromptOverrideStore({ kv, now: () => 100 })
    let runtimeSnapshot = await sharedStore.load() // 模拟 Manager 持有的覆盖表
    const seen = []
    const { channels, call } = mount({
      kv,
      lock: ipcMod.createPromptLock({ secrets, secretKey: 'k' }),
      store: sharedStore,
      onPersist: (overrides) => {
        runtimeSnapshot = overrides
        seen.push(Object.keys(overrides))
      }
    })
    const body = '风格：直给。开头即卖点，三秒讲清好处。'
    const saved = await call(channels.save, 'content.angle.direct', { mode: 'full', body })
    assertEq(saved.ok, true, 'save 成功')
    assertEq(seen.length, 1, 'save 应触发一次 onPersist')
    // Manager 闭包必须立刻看到新覆盖（这正是审查抓的断链点）
    const runtimeSees = runtimeSnapshot['content.angle.direct']
    assertEq(runtimeSees?.active, 1, '运行时闭包应在 save 后同步到新版本')
    // 用「Manager 实际消费的解析函数」验证生效，而不是只看存储
    const reg = registryMod
    const resolved = reg.resolvePrompt('content.angle.direct', runtimeSnapshot)
    assertEq(resolved.text, body, 'Manager 经闭包解析出的正文必须是新覆盖版')
    assertEq(resolved.source, 'full', '来源应标 full')

    await call(channels.save, 'content.angle.direct', { mode: 'full', body: body + ' 第二版' })
    await call(channels.rollback, 'content.angle.direct', { version: 1 })
    assertEq(runtimeSnapshot['content.angle.direct'].active, 1, 'rollback 后闭包也应回到 v1')
    await call(channels.reset, 'content.angle.direct', {})
    assertEq(runtimeSnapshot['content.angle.direct'], undefined, 'reset 后闭包里该 id 应消失')
    const backToDefault = reg.resolvePrompt('content.angle.direct', runtimeSnapshot)
    assertEq(backToDefault.source, 'default', 'reset 后 Manager 回落内置默认')
    assert(seen.length >= 4, `三次写都应回调（实际 ${seen.length} 次）`)

    // 反例：不传 onPersist 也不能报错（测试/最小装配场景），且写仍落 KV
    const kv2 = makeFakeKv()
    const m2 = mount({ kv: kv2, lock: ipcMod.createPromptLock({ secrets: makeFakeSecrets(), secretKey: 'k2' }) })
    const r2 = await m2.call(m2.channels.save, 'content.angle.direct', { mode: 'full', body })
    assertEq(r2.ok, true, '无 onPersist 时写操作仍成功')
    assertEq((await kv2.keys()).length, 1, '无回调也应落 KV')
    return '同一 store + onPersist 闭环，运行时改词即生效 ✓'
  })

  // ── I10 入参形态校验（审查建议3）：畸形直调回 VALIDATION_ERROR 而非 DB_ERROR；mode 走白名单 ──
  await r.check('I10', '入参 null/非对象/空 id/非法 mode → VALIDATION_ERROR（不被 wrap 兜成 DB_ERROR）', async () => {
    const secrets = makeFakeSecrets()
    const { channels, call } = mount({ kv: makeFakeKv(), lock: ipcMod.createPromptLock({ secrets, secretKey: 'k' }) })
    const badInputs = [
      [channels.lockSet, null],
      [channels.lockSet, undefined],
      [channels.lockClear, 'not-an-object'],
      [channels.save, ['content.angle.direct', null]],
      [channels.rollback, ['content.angle.direct', null]]
    ]
    for (const [channel, arg] of badInputs) {
      const res = Array.isArray(arg) ? await call(channel, ...arg) : await call(channel, arg)
      assertEq(res.ok, false, `${channel} 畸形入参应失败`)
      assertEq(res.error.code, 'VALIDATION_ERROR', `${channel} 畸形入参必须回 VALIDATION_ERROR（实际 ${res.error.code}）`)
    }
    for (const badId of ['', null, undefined, 42]) {
      const res = await call(channels.get, badId)
      assertEq(res.error.code, 'VALIDATION_ERROR', `get 非法 id ${JSON.stringify(badId)} 应回 VALIDATION_ERROR`)
    }
    // mode 枚举白名单：非法 mode 不得落盘成永不生效的幽灵版本
    const angleBody = '风格：直给。开头即卖点，三秒讲清好处。'
    for (const badMode of ['weird', '', null, 42]) {
      const res = await call(channels.save, 'content.angle.direct', { mode: badMode, body: angleBody })
      assertEq(res.ok, false, `mode=${JSON.stringify(badMode)} 应被拒绝`)
      assertEq(res.error.code, 'VALIDATION_ERROR', `非法 mode 回 VALIDATION_ERROR（实际 ${res.error.code}）`)
    }
    // 合法 mode 不受误伤
    const ok = await call(channels.save, 'content.angle.direct', { mode: 'full', body: angleBody })
    assertEq(ok.ok, true, '合法 full mode 仍可保存')
    return '畸形入参与非法 mode 统一 VALIDATION_ERROR ✓'
  })

  // ── I11 AI 优化通道（2b）：假网关、只产草稿不落库、内容闸失败映射 VALIDATION_ERROR、无网关 SETUP_REQUIRED ──
  await r.check('I11', 'optimize 通道：成功回草稿不落库；脏/超长/缺红线回 VALIDATION_ERROR；无网关 SETUP_REQUIRED', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const angleDefault = registryMod.PROMPT_SPECS['content.angle.direct'].defaultBody()
    // 假网关：返回标记包裹、且保留全部红线的优化正文（angle 无 requiredFragments，长度受控即可）
    const gatewayCalls = []
    const fakeGateway = {
      async chat(input) {
        gatewayCalls.push(input)
        return { text: `<optimized_prompt>${angleDefault}（优化版，更精炼）</optimized_prompt>`, model: 'fake-model' }
      }
    }
    const mounted = mount({ kv: makeFakeKv(), lock, gateway: fakeGateway })
    const ch = mounted.channels
    const call = mounted.call
    // 成功：返回草稿，且不产生任何覆盖记录（不落库）
    const okRes = await call(ch.optimize, 'content.angle.direct', {})
    assertEq(okRes.ok, true, '优化成功')
    assert(okRes.data.draft.text.includes('优化版'), '回草稿正文')
    assertEq(okRes.data.draft.model, 'fake-model', '透传模型名')
    assertEq(gatewayCalls.length, 1, '只调一次网关')
    assert(/prompt-optimize/.test(gatewayCalls[0].conversationKey), '独立会话键')
    assertEq(gatewayCalls[0].stream, false, '非流式')
    const listAfter = await call(ch.list)
    const overrideAfter = listAfter.data.overrides['content.angle.direct']
    assertEq(overrideAfter, undefined, '优化不写覆盖记录（草稿制）')

    // 脏输出（无标记）→ 内容闸失败，映射成宿主 VALIDATION_ERROR，details 带 domain 原因码
    const dirty = mount({ kv: makeFakeKv(), lock, gateway: { async chat() { return { text: '没有标记的乱讲', model: 'm' } } } })
    const dirtyRes = await dirty.call(dirty.channels.optimize, 'content.angle.direct', {})
    assertEq(dirtyRes.ok, false, '脏输出失败')
    assertEq(dirtyRes.error.code, 'VALIDATION_ERROR', 'domain 内容码映射成宿主 VALIDATION_ERROR')
    assertEq(dirtyRes.error.details?.reason, 'PLUGIN_OPERATION_FAILED', 'details 保留 domain 原因供 UI 区分')

    // 缺红线：content.security 是 full，优化结果丢红线 → VALIDATION_ERROR + 红线原因码
    const secSpec = registryMod.PROMPT_SPECS['content.security']
    assert(secSpec.requiredFragments.length > 0, '前置：security spec 确有红线')
    const dropFrag = mount({
      kv: makeFakeKv(),
      lock,
      gateway: { async chat() { return { text: '<optimized_prompt>完全没有保留任何红线的正文</optimized_prompt>', model: 'm' } } }
    })
    const fragRes = await dropFrag.call(dropFrag.channels.optimize, 'content.security', {})
    assertEq(fragRes.ok, false, '缺红线失败')
    assertEq(fragRes.error.code, 'VALIDATION_ERROR', '缺红线映射 VALIDATION_ERROR')
    assertEq(fragRes.error.details?.reason, 'PROMPT_REQUIRED_FRAGMENT_MISSING', 'details 标红线原因')

    // locked 规格：不调网关直接拒
    let chatCount = 0
    const lockedMount = mount({
      kv: makeFakeKv(),
      lock,
      gateway: { async chat() { chatCount += 1; return { text: '' } } }
    })
    const lockedRes = await lockedMount.call(lockedMount.channels.optimize, 'shooting.contract', {})
    assertEq(lockedRes.ok, false, 'locked 拒绝优化')
    assertEq(chatCount, 0, 'locked 不触发网关（省 token）')

    // 无网关注入：SETUP_REQUIRED
    const noGw = mount({ kv: makeFakeKv(), lock })
    const noGwRes = await noGw.call(noGw.channels.optimize, 'content.angle.direct', {})
    assertEq(noGwRes.ok, false, '无网关失败')
    assertEq(noGwRes.error.code, 'SETUP_REQUIRED', '无网关回 SETUP_REQUIRED')

    // 未知 id：VALIDATION_ERROR
    const badId = await call(ch.optimize, 'not.a.real.id', {})
    assertEq(badId.error.code, 'VALIDATION_ERROR', '未知 id 回 VALIDATION_ERROR')

    // 超长（>原长 1.2×）：reason 必须是 PROMPT_OPTIMIZE_TOO_LONG，且 detail 带字数
    const angleSpec = registryMod.PROMPT_SPECS['content.angle.direct']
    const angleBody = angleSpec.defaultBody()
    const tooLong = mount({
      kv: makeFakeKv(),
      lock,
      gateway: { async chat() { return { text: '<optimized_prompt>' + '长'.repeat(angleBody.length * 3) + '</optimized_prompt>', model: 'm' } } }
    })
    const longRes = await tooLong.call(tooLong.channels.optimize, 'content.angle.direct', { body: angleBody })
    assertEq(longRes.ok, false, '超长失败')
    assertEq(longRes.error.code, 'VALIDATION_ERROR', '超长映射 VALIDATION_ERROR')
    assertEq(longRes.error.details?.reason, 'PROMPT_OPTIMIZE_TOO_LONG', '超长 reason 透传')
    assert(typeof longRes.error.details?.max === 'number', 'detail 带上限字数')

    // 网关 reject：AppError(PLUGIN_OPERATION_FAILED) 直传，不被兜底成 DB_ERROR
    const rejectGw = mount({
      kv: makeFakeKv(),
      lock,
      gateway: { async chat() { throw new Error('upstream timeout') } }
    })
    const rejectRes = await rejectGw.call(rejectGw.channels.optimize, 'content.angle.direct', { body: angleBody })
    assertEq(rejectRes.ok, false, '网关故障失败')
    assertEq(rejectRes.error.code, 'PLUGIN_OPERATION_FAILED', '网关故障码直传（非 DB_ERROR 兜底）')

    // append 规格缺 body：显式 VALIDATION_ERROR，不允许把默认段当补充段发模型（R1#2 收口）
    const appendMount = mount({
      kv: makeFakeKv(),
      lock,
      gateway: { async chat() { throw new Error('不应被调用') } }
    })
    const noBodyRes = await appendMount.call(appendMount.channels.optimize, 'platform.xiaohongshu', {})
    assertEq(noBodyRes.ok, false, 'append 缺 body 失败')
    assertEq(noBodyRes.error.code, 'VALIDATION_ERROR', 'append 缺 body 回 VALIDATION_ERROR')
    assertEq(noBodyRes.error.details?.reason, 'prompt-optimize-missing-body', '专用 reason')
    // append 传空白 body 同样拒绝
    const blankBodyRes = await appendMount.call(appendMount.channels.optimize, 'platform.xiaohongshu', { body: '   ' })
    assertEq(blankBodyRes.ok, false, 'append 空白 body 同样拒绝')
    // full 规格缺 body 仍允许（回退默认段，优化默认词是合法场景）
    const fullNoBody = mount({ kv: makeFakeKv(), lock, gateway: fakeGateway })
    const fullRes = await fullNoBody.call(fullNoBody.channels.optimize, 'content.angle.direct', {})
    assertEq(fullRes.ok, true, 'full 缺 body 回退默认段仍成功')
    return 'optimize 通道草稿制/内容闸/降级/入参全正确 ✓'
  })

  // ── I12 save 透传 origin（2b）：ai 标记进版本记录，畸形值回落 user ──
  await r.check('I12', 'save origin：origin=ai 落库且 list/get 可见；畸形值回落 user；缺省 user', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const kv = makeFakeKv()
    const { channels, call } = mount({ kv, lock, now: () => 1000 })
    const body = '风格：直给。开头即卖点，信息密度高，读者三秒知道卖点。'
    // 第一版手动（缺省 origin）
    const r1 = await call(channels.save, 'content.angle.direct', { mode: 'full', body: body + 'v1' })
    assertEq(r1.ok, true, '第一版保存成功')
    // 第二版标 AI
    const r2 = await call(channels.save, 'content.angle.direct', { mode: 'full', body: body + 'v2', origin: 'ai' })
    assertEq(r2.ok, true, 'AI 版保存成功')
    const getRes = await call(channels.get, 'content.angle.direct')
    const record = getRes.data.record
    const origins = record.revisions.map((rev) => rev.origin)
    assertEq(origins[0], 'user', '缺省 origin=user')
    assertEq(origins[1], 'ai', 'origin=ai 落进版本记录')
    // 畸形 origin 回落 user，不污染版本
    const r3 = await call(channels.save, 'content.angle.direct', { mode: 'full', body: body + 'v3', origin: 'hacker' })
    assertEq(r3.ok, true, '畸形 origin 不阻断保存')
    const get2 = await call(channels.get, 'content.angle.direct')
    assertEq(get2.data.record.revisions[2].origin, 'user', '畸形 origin 安全回落 user')
    return 'origin 白名单透传与回落正确 ✓'
  })

  // ── I13 AI 优化可取消：optimize 回 optimizeId；abort 通道触发 AbortController 并透传 signal 给网关 ──
  await r.check('I13', 'optimize 取消：回 optimizeId、网关收到 AbortSignal、abort 中止在途请求且幂等、退出可全量 abort', async () => {
    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const angleDefault = registryMod.PROMPT_SPECS['content.angle.direct'].defaultBody()

    // 1) 成功路径信封带 optimizeId（取消句柄），且传给网关的 input 带 AbortSignal、初始未中止
    const seenSignals = []
    const okGw = {
      async chat(input) {
        seenSignals.push(input.signal)
        return { text: `<optimized_prompt>${angleDefault}（优化版）</optimized_prompt>`, model: 'm' }
      }
    }
    const okMount = mount({ kv: makeFakeKv(), lock, gateway: okGw })
    const okRes = await okMount.call(okMount.channels.optimize, 'content.angle.direct', {})
    assertEq(okRes.ok, true, '优化成功')
    assert(typeof okRes.data.optimizeId === 'string' && okRes.data.optimizeId.length > 0, '成功信封必须带非空 optimizeId')
    assert(seenSignals[0] instanceof AbortSignal, '网关必须收到 AbortSignal')
    assertEq(seenSignals[0].aborted, false, '正常完成时 signal 未中止')

    // 2) 进行中 abort：网关挂在 gate 上，abort 触发 controller.abort()，signal 变 aborted，
    //    网关以 AbortError 拒绝；IPC 翻译成宿主合法失败信封（code 取自 ERROR_CODES，不发明新码、不崩）。
    let gateRelease
    const gate = new Promise((resolve) => { gateRelease = resolve })
    let abortObserved = false
    const hangingGw = {
      async chat(input) {
        input.signal.addEventListener('abort', () => { abortObserved = true })
        await gate
        if (input.signal.aborted) {
          const err = new Error('The operation was aborted')
          err.name = 'AbortError'
          throw err
        }
        return { text: '<optimized_prompt>不应走到</optimized_prompt>', model: 'm' }
      }
    }
    const m2 = mount({ kv: makeFakeKv(), lock, gateway: hangingGw })
    const optimizePromise = m2.call(m2.channels.optimize, 'content.angle.direct', {})
    await new Promise((resolve) => setImmediate(resolve))
    assertEq(ipcMod.activePromptOptimizeCount(), 1, '在途优化应登记 1 个 controller')
    // 全量 abort（对应应用退出钩子路径）：当前唯一在途任务被中止
    const abortedAll = ipcMod.abortAllPromptOptimizes()
    assertEq(abortedAll, 1, 'abortAll 返回中止数 1')
    assertEq(abortObserved, true, 'abort 必须经 signal 传到网关')
    gateRelease()
    const abortedRes = await optimizePromise
    assertEq(abortedRes.ok, false, '被中止的优化回失败信封而非抛异常')
    assertEq(abortedRes.error.code, 'PLUGIN_OPERATION_FAILED', 'AbortError 归并到宿主合法码（不发明取消码）')
    assertEq(ipcMod.activePromptOptimizeCount(), 0, '中止后 controller 登记被清理')

    // 3) 单 id abort 通道：幂等。发一个在途，用巡检 helper 取其 optimizeId，再按 id 取消
    let gate2Release
    const gate2 = new Promise((resolve) => { gate2Release = resolve })
    const idGw = {
      async chat() {
        await gate2
        return { text: `<optimized_prompt>${angleDefault}x</optimized_prompt>`, model: 'm' }
      }
    }
    const m3 = mount({ kv: makeFakeKv(), lock, gateway: idGw })
    const p3 = m3.call(m3.channels.optimize, 'content.angle.direct', {})
    await new Promise((resolve) => setImmediate(resolve))
    const liveIds = ipcMod.listActivePromptOptimizeIds()
    assertEq(liveIds.length, 1, 'm3 有 1 个在途')
    const capturedId = liveIds[0]
    const abortRes = await m3.call(m3.channels.abort, { optimizeId: capturedId })
    assertEq(abortRes.ok, true, 'abort 通道成功')
    assertEq(abortRes.data.aborted, true, '首次 abort 报 aborted=true')
    // 幂等：同一 id 再 abort（已清理）→ aborted=false 而非报错
    const again = await m3.call(m3.channels.abort, { optimizeId: capturedId })
    assertEq(again.ok, true, '重复 abort 不报错（幂等）')
    assertEq(again.data.aborted, false, '已结束的 id 再 abort 报 aborted=false')
    // 畸形入参 → VALIDATION_ERROR
    const bad = await m3.call(m3.channels.abort, { optimizeId: 123 })
    assertEq(bad.ok, false, '畸形 abort 入参失败')
    assertEq(bad.error.code, 'VALIDATION_ERROR', '入参校验码')
    gate2Release()
    await p3

    // 4) 无 id abort（UI 取消按钮路径）：不传 id 中止当前全部在途，回 count；无在途时 aborted=false 不报错
    let gate3Release
    const gate3 = new Promise((resolve) => { gate3Release = resolve })
    let uiAbortObserved = false
    const uiGw = {
      async chat(input) {
        input.signal.addEventListener('abort', () => { uiAbortObserved = true })
        await gate3
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      }
    }
    const m4 = mount({ kv: makeFakeKv(), lock, gateway: uiGw })
    const p4 = m4.call(m4.channels.optimize, 'content.angle.direct', {})
    await new Promise((resolve) => setImmediate(resolve))
    // 无参调用（preload 传 {}）
    const uiAbort = await m4.call(m4.channels.abort, {})
    assertEq(uiAbort.ok, true, '无 id abort 成功')
    assertEq(uiAbort.data.aborted, true, '有在途时 aborted=true')
    assertEq(uiAbort.data.count, 1, '回中止计数 1')
    assertEq(uiAbortObserved, true, '无 id abort 也经 signal 传到网关')
    gate3Release()
    const uiRes = await p4
    assertEq(uiRes.ok, false, '被取消的优化回失败信封')
    assertEq(uiRes.error.details?.reason, 'prompt-optimize-aborted', 'UI 按 reason 识别取消而非真故障')
    // 无在途时再 abort：幂等不报错
    const idleAbort = await m4.call(m4.channels.abort, {})
    assertEq(idleAbort.ok, true, '空闲态 abort 不报错')
    assertEq(idleAbort.data.aborted, false, '无在途 aborted=false')
    assertEq(idleAbort.data.count, 0, '计数 0')
    return 'optimize 取消句柄/signal 透传/abort 幂等/无 id UI 取消/退出全量中止全部正确 ✓'
  })

  // ── I14 忘记 PIN：恢复密码重置（正确码/归一化/错码/格式/无 secrets/畸形入参/不泄密）──
  await r.check('I14', 'lockRecover：恢复码归一化比对、重置后新 PIN 生效旧 PIN 失效且仍锁定；错码/格式错/无 secrets 拒绝且不泄密', async () => {
    // 常量与归一化：trim + 忽略大小写 + 去尾部斜杠（浏览器地址栏复制来的写法差异不误杀）
    assertEq(
      ipcMod.PROMPT_LOCK_RECOVERY_CODE,
      'https://github.com/bscwdg/umi-claw',
      '恢复码常量必须是项目地址'
    )
    assertEq(
      ipcMod.normalizeRecoveryCode('  HTTPS://GitHub.com/BSCWDG/UMI-CLAW//  '),
      'https://github.com/bscwdg/umi-claw',
      '归一化：trim/忽略大小写/去尾部斜杠'
    )
    assertEq(
      ipcMod.normalizeRecoveryCode('https://github.com/bscwdg/umi-claw'),
      'https://github.com/bscwdg/umi-claw',
      '规范写法保持不变'
    )
    // README 的 clone 地址带 .git：也应被当成同一个恢复码（只放宽书写差异，不放松内容）
    assertEq(
      ipcMod.normalizeRecoveryCode('https://github.com/bscwdg/umi-claw.git'),
      'https://github.com/bscwdg/umi-claw',
      'README 的 .git clone 地址可识别'
    )
    assertEq(ipcMod.normalizeRecoveryCode(''), '', '空串归一化后仍为空')
    assertEq(ipcMod.normalizeRecoveryCode(42), '', '非字符串回空（走比对失败分支，不抛异常）')

    const secrets = makeFakeSecrets()
    const lock = ipcMod.createPromptLock({ secrets, secretKey: 'promptEditPin' })
    const { channels, call } = mount({ kv: makeFakeKv(), lock })

    // 未上锁时不能借恢复通道「静默上锁」（首设锁走 setPin）；IPC 层也要挡，不能只靠 UI 的 v-if
    const unlocked = await call(channels.lockRecover, {
      recoveryCode: ipcMod.PROMPT_LOCK_RECOVERY_CODE,
      pin: 'new456'
    })
    assertEq(unlocked.ok, false, '未上锁时恢复重置应拒绝')
    assertEq(unlocked.error.code, 'VALIDATION_ERROR', '未上锁走校验码')
    assertEq(unlocked.error.details?.reason, 'prompt-not-locked', '未上锁 reason 可分支')
    assertEq(await lock.isLocked(), false, '未上锁失败后不得凭空创建锁')
    await lock.setPin({ pin: 'old123' })

    // 正确恢复码（故意用大小写/首尾空白/尾斜杠的变体）：重置成功，仍锁定，新 PIN 生效、旧 PIN 失效
    const okRes = await call(channels.lockRecover, {
      recoveryCode: '  HTTPS://GitHub.com/BSCWDG/UMI-CLAW//  ',
      pin: 'new456'
    })
    assertEq(okRes.ok, true, '正确恢复码（归一化后）应重置成功')
    assertEq(okRes.data?.locked, true, '成功信封回 locked=true')
    assertEq(Object.keys(okRes.data).length, 1, '成功信封只回 locked 一个键（不回 PIN/恢复码）')
    assertEq(await lock.isLocked(), true, '重置 PIN 不解除锁')
    assertEq(await lock.verifyPin('new456'), true, '新 PIN 立即生效')
    assertEq(await lock.verifyPin('old123'), false, '旧 PIN 已失效')
    // 用真实写通道验证：旧 PIN 写被拒、新 PIN 放行
    const angleBody = '风格：直给。开头即卖点，三秒讲清好处。'
    const oldPinSave = await call(channels.save, 'content.angle.direct', {
      mode: 'full',
      body: angleBody,
      pin: 'old123'
    })
    assertEq(oldPinSave.ok, false, '旧 PIN 不能再保存')
    assertEq(oldPinSave.error.code, 'PLUGIN_PERMISSION_DENIED', '旧 PIN 写被拒为权限码')
    const newPinSave = await call(channels.save, 'content.angle.direct', {
      mode: 'full',
      body: angleBody,
      pin: 'new456'
    })
    assertEq(newPinSave.ok, true, '新 PIN 可正常保存')
    // 仍然只落 SHA-256：secrets 里的值必须等于独立重算的加盐哈希，且不含明文新 PIN
    const { createHash } = await import('node:crypto')
    const secretRow = secrets._dump().find(([k]) => k === 'promptEditPin')
    assert(secretRow, '重置后 PIN 哈希仍应落在 secrets')
    const expectedNewHash = createHash('sha256').update('marketing-prompt-lock:new456', 'utf8').digest('hex')
    assertEq(secretRow[1], expectedNewHash, 'secrets 存值必须等于新 PIN 的加盐 SHA-256')
    assert(!secretRow[1].includes('new456'), '哈希不得含明文新 PIN')

    // 错误恢复码：权限拒绝、reason 可区分、不改 PIN，且失败信封不回显恢复码/明文 PIN
    const wrongCode = 'https://github.com/bscwdg/umi-clawx'
    const wrong = await call(channels.lockRecover, { recoveryCode: wrongCode, pin: 'hack789' })
    assertEq(wrong.ok, false, '错误恢复码必须拒绝')
    assertEq(wrong.error.code, 'PLUGIN_PERMISSION_DENIED', '错误恢复码走权限码')
    assertEq(wrong.error.details?.reason, 'prompt-recovery-mismatch', '错误恢复码 reason 可区分')
    assertEq(wrong.data, undefined, '失败信封不得带 data')
    const wrongJson = JSON.stringify(wrong)
    assert(!wrongJson.includes(wrongCode), '失败信封不得回显恢复码')
    assert(!wrongJson.includes('hack789'), '失败信封不得回显明文 PIN')
    assertEq(await lock.verifyPin('hack789'), false, '错误恢复码不得改 PIN')
    assertEq(await lock.verifyPin('new456'), true, '错误恢复码失败后原 PIN 仍有效')
    // 同长度错码：长度判断实现（或简单 === 变体）不能骗过这套断言（对抗审查 F-I14）
    for (const sameLenWrong of [
      'https://github.com/bscwdg/umi-claX',
      'https://github.com/bscwdh/umi-claw',
      'https://github.com/bscwdg/umi_clav'
    ]) {
      assertEq(ipcMod.normalizeRecoveryCode(sameLenWrong).length, 34, '用例确实是同长度错码')
      const sameLen = await call(channels.lockRecover, { recoveryCode: sameLenWrong, pin: 'hack789' })
      assertEq(sameLen.ok, false, `同长度错码必须拒绝：${sameLenWrong}`)
      assertEq(sameLen.error.details?.reason, 'prompt-recovery-mismatch', '同长度错码 reason 可分支')
      assertEq(await lock.verifyPin('new456'), true, '同长度错码不得改 PIN')
    }
    // 不泄密：secrets 里只允许有一个键（PIN 哈希），且任何值都不含明文 PIN / 公开恢复码
    const dump = secrets._dump()
    assertEq(dump.length, 1, 'secrets 里只应有一个键（PIN 哈希）')
    assert(!dump.some(([, value]) => String(value).includes('new456')), 'secrets 不得含明文新 PIN')
    assert(!dump.some(([, value]) => String(value).includes(ipcMod.PROMPT_LOCK_RECOVERY_CODE)), 'secrets 不得存恢复码')
    assert(!wrongJson.includes(ipcMod.PROMPT_LOCK_RECOVERY_CODE), '错误信封不得包含正确恢复码')
    // 大小写/尾斜杠不放松正文：多一个字母就是错码
    const nearMiss = await call(channels.lockRecover, {
      recoveryCode: 'https://github.com/bscwdg/umi-claw/extra',
      pin: 'hack789'
    })
    assertEq(nearMiss.ok, false, '只放宽书写差异，不把任意子路径当恢复码')
    assertEq(nearMiss.error.code, 'PLUGIN_PERMISSION_DENIED', '近义错码同样权限拒绝')
    // 错码优先于新 PIN 形态：恢复码不正确时失败语义固定为权限拒绝，不因 PIN 写法不同而漂移
    const wrongAndBadPin = await call(channels.lockRecover, { recoveryCode: 'wrong-code', pin: '123' })
    assertEq(wrongAndBadPin.ok, false, '错码 + 坏 PIN 同样拒绝')
    assertEq(wrongAndBadPin.error.code, 'PLUGIN_PERMISSION_DENIED', '错码优先回权限码（不落到格式校验分支）')
    assertEq(wrongAndBadPin.error.details?.reason, 'prompt-recovery-mismatch', '错码优先时 reason 不变')

    // 新 PIN 形态错：VALIDATION_ERROR，且不得改动原 PIN
    for (const badPin of ['', '123', '12345', '1234567890123', '你好呀', '12 45']) {
      const bad = await call(channels.lockRecover, {
        recoveryCode: ipcMod.PROMPT_LOCK_RECOVERY_CODE,
        pin: badPin
      })
      assertEq(bad.ok, false, `新 PIN ${JSON.stringify(badPin)} 应拒绝`)
      assertEq(bad.error.code, 'VALIDATION_ERROR', `新 PIN ${JSON.stringify(badPin)} 走校验码`)
      assertEq(await lock.verifyPin('new456'), true, '格式失败不得覆盖原 PIN')
    }

    // secrets 不可用：SETUP_REQUIRED（null 与 available=false 两条装配路径同口径）
    const noSecretsMount = mount({
      kv: makeFakeKv(),
      lock: ipcMod.createPromptLock({ secrets: null, secretKey: 'k' })
    })
    const setupNull = await noSecretsMount.call(noSecretsMount.channels.lockRecover, {
      recoveryCode: ipcMod.PROMPT_LOCK_RECOVERY_CODE,
      pin: 'abc123'
    })
    assertEq(setupNull.ok, false, 'secrets=null 时重置失败')
    assertEq(setupNull.error.code, 'SETUP_REQUIRED', 'secrets=null 回 SETUP_REQUIRED')
    const unavailableMount = mount({
      kv: makeFakeKv(),
      lock: ipcMod.createPromptLock({
        secrets: { available: () => false, get: async () => null, set: async () => {}, clear: async () => {} },
        secretKey: 'k'
      })
    })
    const setupUnavailable = await unavailableMount.call(unavailableMount.channels.lockRecover, {
      recoveryCode: ipcMod.PROMPT_LOCK_RECOVERY_CODE,
      pin: 'abc123'
    })
    assertEq(setupUnavailable.ok, false, 'secrets 不可用时重置失败')
    assertEq(setupUnavailable.error.code, 'SETUP_REQUIRED', 'available=false 回 SETUP_REQUIRED')

    // 畸形入参：VALIDATION_ERROR（与其它锁通道同口径），不被兜成 DB_ERROR
    for (const badInput of [null, undefined, 'not-an-object', []]) {
      const bad = await call(channels.lockRecover, badInput)
      assertEq(bad.ok, false, `畸形入参 ${JSON.stringify(badInput)} 应失败`)
      assertEq(bad.error.code, 'VALIDATION_ERROR', '畸形入参回 VALIDATION_ERROR')
    }
    // 对抗审查 P2-1：secrets 读失败不能当「未上锁」；读异常必须 fail-closed
    const throwingSecrets = {
      available: () => true,
      get: async () => {
        throw new Error('keychain read failed')
      },
      set: async () => {},
      clear: async () => {}
    }
    const throwingLock = ipcMod.createPromptLock({ secrets: throwingSecrets, secretKey: 'k' })
    let unlockThrew = false
    try {
      await throwingLock.requireUnlocked('abc123')
    } catch {
      unlockThrew = true
    }
    assert(unlockThrew, 'secrets 读失败时 requireUnlocked 必须抛错（不能直接放行）')
    let isLockedThrew = false
    try {
      await throwingLock.isLocked()
    } catch {
      isLockedThrew = true
    }
    assert(isLockedThrew, 'secrets 读失败时 isLocked 必须抛错（不能当未锁）')
    let setPinThrew = false
    try {
      await throwingLock.setPin({ pin: 'abc123' })
    } catch {
      setPinThrew = true
    }
    assert(setPinThrew, 'secrets 读失败时 setPin 不得跳过旧 PIN 校验')

    return '恢复重置全路径正确，错码/格式/环境/入参拒绝且不泄密 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('SETUP', '脚本前置（IPC 打包与挂载）', () => {
    throw e
  })
}

/** 浅形状断言（只比对给定键值，不要求完全同键） */
function assertDeepEqShape(actual, expected, message) {
  for (const [k, v] of Object.entries(expected)) {
    assertEq(actual?.[k], v, `${message}：键 ${k}`)
  }
}

const result = r.toJSON({ bundle: ipcPath })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-prompt-ipc.json'), result)
console.log('结果已写入 test/accept-result-prompt-ipc.json')
process.exit(ok ? 0 : 1)
