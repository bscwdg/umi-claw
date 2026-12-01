// test/character-state.accept.mjs —— 大肥鱼关系状态收尾（D1/D2/D3）
//
// D1 每日净增上限（熟悉度 +20 / 亲密度 +10）、摸头亲密度 +1；
// D2 未回消息衰减（12h 起；以 24h 为档：第 1/2/3 档 -1/-2/-3，每档最多一次，只扣亲密度、下限 0，
//    任何真实互动（含日上限已满）都刷新 lastInteractionAt 并重置衰减）；
// D3 状态历史（200 条 / 30 天，按时间排序）+ STATE.md 最近 5 条 + 今日净变化（按当前本地日期）。
//
// 断言全部用字面量（12h/20/10/200/30d），避免“改常量样本跟着变”导致测试自洽绿。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, waitFor, writeJson } from './_lib.mjs'

const typesMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/types.ts', 'state-types.mjs')).href
)
const relMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/relationship.ts', 'state-relationship.mjs')).href
)
const storeMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/store.ts', 'state-store.mjs')).href
)
const managerMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/manager.ts', 'state-manager.mjs')).href
)
const personaMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/persona.ts', 'state-persona.mjs')).href
)

const r = new Recorder('character-state')

const { applyRelationshipEvent, applyNoReplyDecay, appendStateHistory, pruneStateHistory, toDateKey } = relMod
const { createDefaultCharacterState } = typesMod
const { CharacterStore } = storeMod

const HOUR = 3_600_000
const DAY = 86_400_000
const t0 = new Date(2026, 10, 1, 10, 0, 0).getTime()

function baseState(overrides = {}) {
  return { ...createDefaultCharacterState(1), ...overrides }
}

function memoryKv(initial = new Map()) {
  return {
    map: initial,
    async get(key) {
      return initial.has(key) ? initial.get(key) : null
    },
    async set(key, value) {
      if (value === null) initial.delete(key)
      else initial.set(key, value)
    }
  }
}

await r.check('S1', '未回衰减：12h 起、24h 一档 -1/-2/-3、每档一次、只扣亲密、下限 0、互动重置', () => {
  const fresh = baseState({ intimacy: 50, familiarity: 7, lastInteractionAt: t0 })
  assertEq(applyNoReplyDecay(fresh, { now: t0 + 11 * HOUR + 59 * 60_000 }).applied, false, '11h59 不扣')
  const first = applyNoReplyDecay(fresh, { now: t0 + 12 * HOUR })
  assertEq(first.applied, true, '12h 扣')
  assertEq(first.amount, 1, '第 1 档 -1')
  assertEq(first.state.intimacy, 49, '亲密度 -1')
  assertEq(first.state.familiarity, 7, '衰减不动熟悉度')
  assertEq(first.state.lastDecayBucket, 0, '记录第 0 档')

  const sameBucket = applyNoReplyDecay(first.state, { now: t0 + 20 * HOUR })
  assertEq(sameBucket.applied, false, '同一档不重复扣（跨午夜同样）')

  const second = applyNoReplyDecay(fresh, { now: t0 + 24 * HOUR })
  assertEq(second.amount, 2, '第 2 档 -2（24~<48h）')
  const third = applyNoReplyDecay(fresh, { now: t0 + 48 * HOUR })
  assertEq(third.amount, 3, '第 3 档 -3（48~<72h）')
  const fourth = applyNoReplyDecay(fresh, { now: t0 + 72 * HOUR })
  assertEq(fourth.amount, 3, '第 4 档起封顶 -3')

  const floored = applyNoReplyDecay(baseState({ intimacy: 2, lastInteractionAt: t0 }), {
    now: t0 + 48 * HOUR
  })
  assertEq(floored.amount, 2, '扣减不超过当前亲密度')
  assertEq(floored.state.intimacy, 0, '亲密度下限 0')

  const recent = applyNoReplyDecay(baseState({ intimacy: 50, lastInteractionAt: t0 + 11 * HOUR }), {
    now: t0 + 12 * HOUR
  })
  assertEq(recent.applied, false, '最近互动未满 12h 不扣')
  return '衰减规则 ✓'
})

await r.check('S2', '每日净增上限：熟悉度 +20 / 亲密度 +10（跨事件合并）；摸头只加亲密度', () => {
  const ctx = { now: t0, today: toDateKey(t0) }
  let state = baseState()
  let dedup = {}
  const apply = (type, refId) => {
    const result = applyRelationshipEvent(state, refId ? { type, refId } : { type }, { ...ctx, dedup })
    state = result.state
    dedup = result.dedup
    return result
  }
  for (let i = 0; i < 15; i += 1) apply('chat.message', `c-${i}`)
  assertEq(state.familiarity, 15, '15 次聊天熟悉度 +15')
  assertEq(state.intimacy, 10, '聊天亲密度被轴上限 10 卡住')
  assertEq(state.dayGains.intimacy, 10, '当日亲密度净增 = 10')

  // 换事件继续加熟悉度：chat 15 + voice.listen 10 → 熟悉度必须正好 20（轴 clamp 行为级覆盖）
  for (let i = 0; i < 10; i += 1) apply('voice.listen', `v-${i}`)
  assertEq(state.familiarity, 20, '跨事件合计熟悉度封顶 20')
  assertEq(state.dayGains.familiarity, 20, '当日熟悉度净增 = 20')

  const blocked = apply('voice.listen', 'v-over')
  assertEq(blocked.applied, false, '轴上限已满拒绝')
  assertEq(blocked.touched, true, '但仍算一次真实互动（刷新未回计时）')
  assertEq(blocked.reason, 'daily-cap', '原因是 daily-cap')
  assertEq(blocked.state.lastInteractionAt, t0, '刷新最近互动时间')

  let patState = baseState()
  let patDedup = {}
  let patApplied = 0
  for (let i = 0; i < 12; i += 1) {
    const result = applyRelationshipEvent(patState, { type: 'interact.pat' }, { ...ctx, dedup: patDedup })
    patState = result.state
    patDedup = result.dedup
    if (result.applied) patApplied += 1
  }
  assertEq(patApplied, 10, '摸头按事件/轴上限 10 次')
  assertEq(patState.familiarity, 0, '摸头不加熟悉度')
  assertEq(patState.intimacy, 10, '摸头只加亲密度（每次 +1）')
  return '日上限 ✓'
})

await r.check('S3', '状态历史：200 条 / 30 天（按时间排序，乱序不丢最新）', () => {
  const now = t0
  const asc = []
  for (let i = 0; i < 250; i += 1) {
    asc.push({ at: now - (249 - i) * 60_000, type: 'chat.message', source: 'event', familiarity: 1, intimacy: 1 })
  }
  const pruned = pruneStateHistory(asc, now)
  assertEq(pruned.length, 200, '只保留最近 200 条')
  assertEq(pruned[199].at, now, '保留最新一条')
  assertEq(pruned[0].at, now - 199 * 60_000, '最旧保留到第 200 条')

  const unordered = [...asc].reverse()
  const prunedUnordered = pruneStateHistory(unordered, now)
  assertEq(prunedUnordered.length, 200, '倒序输入也保留 200')
  assertEq(prunedUnordered[199].at, now, '倒序输入仍保留最新一条')

  const boundary = pruneStateHistory(
    [
      { at: now - 30 * DAY, type: 'edge', familiarity: 0, intimacy: 0 },
      { at: now - 30 * DAY - 1, type: 'old', familiarity: 0, intimacy: 0 },
      { at: now + 1, type: 'future', familiarity: 0, intimacy: 0 },
      { at: now, type: 'now', familiarity: 0, intimacy: 0 }
    ],
    now
  )
  assertEq(boundary.length, 2, '恰好 30 天保留，超 30 天/未来丢弃')
  assertEq(boundary.map((e) => e.type).join(','), 'edge,now', '保留边界与当前条目')

  const appended = appendStateHistory(undefined, { at: now, type: 'chat.message', familiarity: 1, intimacy: 1 }, now)
  assertEq(appended.length, 1, '空历史追加')
  return '历史剪枝 ✓'
})

await r.check('S4', 'STATE.md：按当前本地日期算今日净变化 + 最近 5 条按时间倒序', () => {
  const settings = JSON.parse(JSON.stringify(typesMod.DEFAULT_CHARACTER_SETTINGS))
  const now = new Date(2026, 10, 2, 10, 0, 0).getTime() // 11-02
  const yesterday = now - DAY
  const history = [
    { at: now - 2 * HOUR, type: 'interact.pat', source: 'event', familiarity: 0, intimacy: 1 },
    { at: yesterday, type: 'chat.message', source: 'event', familiarity: 1, intimacy: 1 },
    { at: now - 3 * HOUR, type: 'chat.message', source: 'event', familiarity: 1, intimacy: 1 },
    { at: now - 1 * HOUR, type: 'milestone', source: 'event', familiarity: 3, intimacy: 2 },
    { at: now - 4 * HOUR, type: 'voice.listen', source: 'event', familiarity: 1, intimacy: 0 },
    { at: now - 5 * HOUR, type: 'chat.message', source: 'event', familiarity: 1, intimacy: 1 }
  ]
  // state.updatedAt 仍是昨天（00:05 启动/设置同步的真实场景），今日净变化不能按 updatedAt 算
  const state = baseState({ familiarity: 30, intimacy: 20, updatedAt: yesterday, history })
  const doc = personaMod.renderStateDoc(state, settings, now)
  assert(
    doc.includes('今日净变化：熟悉度 +6 ｜ 亲密度 +5'),
    `今日净变化只看今天：${doc.split('\n').find((l) => l.includes('今日净变化'))}`
  )
  const lines = doc.split('\n').filter((line) => line.startsWith('  - '))
  assertEq(lines.length, 5, '最近只列 5 条')
  assertEq(lines[0].includes('milestone'), true, '第一条是最新的 09:00 里程碑')
  assertEq(lines[1].includes('interact.pat'), true, '第二条是 08:00 摸头')
  assertEq(lines[4].includes('chat.message'), true, '最后一条是 05:00 聊天')

  const legacy = personaMod.renderStateDoc(baseState(), settings, now)
  assert(!legacy.includes('今日净变化'), '无历史时不输出净变化')
  assert(legacy.includes('- 熟悉度：0 ｜ 亲密度：0 / 100'), '旧字段仍在')
  return 'STATE.md ✓'
})

await r.check('S5', 'store 往返：新字段保留、坏值清洗、未来时间夹紧、乱序历史保留最新', async () => {
  const kv = memoryKv()
  const store = new CharacterStore({ kv, now: () => t0 })
  const history = [
    { at: t0, type: 'chat.message', source: 'event', familiarity: 1, intimacy: 1 },
    { at: t0 - 500, type: 'no-reply.decay', source: 'decay', familiarity: 0, intimacy: -1 }
  ]
  await store.writeState(
    baseState({
      familiarity: 10,
      intimacy: 9,
      lastInteractionAt: t0,
      dayKey: toDateKey(t0),
      dayGains: { familiarity: 3, intimacy: 2 },
      lastDecayBucket: 2,
      history
    })
  )
  const read = await store.readState()
  assertEq(read.dayGains.familiarity, 3, 'dayGains 往返回熟悉度')
  assertEq(read.dayGains.intimacy, 2, 'dayGains 往返回亲密度')
  assertEq(read.lastDecayBucket, 2, 'lastDecayBucket 往返')
  assertEq(read.history.length, 2, 'history 往返')
  assertEq(read.history[0].type, 'no-reply.decay', '按时间升序保留 decay（更早）')
  assertEq(read.history[1].type, 'chat.message', '按时间升序保留 chat（更新）')

  // 未来 lastInteractionAt 必须夹到 now（否则未回衰减永久关闭）
  await store.writeState(baseState({ lastInteractionAt: t0 + 365 * DAY }))
  assertEq((await store.readState()).lastInteractionAt, t0, '未来时间夹到 now')

  // 500 条按“新→旧”写入：必须保留最新 200 条（不是最旧）
  const newestFirst = []
  for (let i = 0; i < 500; i += 1) {
    newestFirst.push({ at: t0 - i * 60_000, type: 'chat.message', familiarity: 1, intimacy: 1 })
  }
  newestFirst.push({ at: 'bad', type: 'x', familiarity: 1, intimacy: 1 })
  newestFirst.push({ at: t0 + 10_000, type: 'future', familiarity: 1, intimacy: 1 })
  await store.writeState(baseState({ history: newestFirst }))
  const cleaned = await store.readState()
  assertEq(cleaned.history.length, 200, '超限历史剪到 200')
  assertEq(cleaned.history[0].at, t0 - 199 * 60_000, '保留的是最近 200 条')
  assertEq(cleaned.history[199].at, t0, '最后一条是最新')
  assert(!cleaned.history.some((entry) => entry.type === 'future'), '未来条目被清洗')
  return 'store 往返 ✓'
})

await r.check('S6', 'manager 集成：未启用 no-op、衰减写库、互动重置、persona 同步 runner', async () => {
  const kv = memoryKv()
  let now = t0
  const manager = new managerMod.CharacterManager({
    store: new CharacterStore({ kv, now: () => now }),
    now: () => now
  })
  await manager.init()
  const disabled = await manager.runNoReplyDecay()
  assertEq(disabled.applied, false, '未启用时不衰减')

  let syncs = 0
  manager.setPersonaSyncRunner(async () => {
    syncs += 1
  })
  await manager.updateSettings({ enabled: true })
  await manager.applyRelationshipEvent({ type: 'chat.message', refId: 'seed' })
  await waitFor(() => syncs >= 1, { timeout: 2000 })
  const before = await manager.getState()
  assertEq(before.intimacy, 1, '种入一次聊天')

  now = t0 + 13 * HOUR
  const decay = await manager.runNoReplyDecay()
  assertEq(decay.applied, true, 'manager 执行衰减')
  assertEq(decay.amount, 1, '第 1 档 -1')
  const after = await manager.getState()
  assertEq(after.intimacy, 0, '亲密度扣到 0')
  assertEq(after.familiarity, before.familiarity, '衰减不动熟悉度')
  assertEq(after.history[after.history.length - 1].type, 'no-reply.decay', '历史记录衰减')
  assertEq(after.history[after.history.length - 1].intimacy, -1, '历史记录扣减量')

  const again = await manager.runNoReplyDecay()
  assertEq(again.applied, false, '同一档不重复衰减')

  // 日上限已满的摸头仍是真实互动：刷新 lastInteractionAt，随后 13h 不应被判未回
  for (let i = 0; i < 10; i += 1) await manager.interact({ kind: 'pat' })
  now = t0 + 13 * HOUR + 60_000
  const syncsBeforeTouched = syncs
  await manager.interact({ kind: 'pat' })
  const touchedState = await manager.getState()
  assertEq(touchedState.lastInteractionAt, now, '额度满的互动仍刷新最近互动')
  await waitFor(() => syncs > syncsBeforeTouched, { timeout: 2000 })
  now += 11 * HOUR
  assertEq((await manager.runNoReplyDecay()).applied, false, '持续互动后 11h 内不判未回')

  const doc = personaMod.renderStateDoc(await manager.getState(), await manager.getSettings(), now)
  assert(doc.includes('今日净变化'), 'STATE.md 含今日净变化')
  return 'manager 集成 ✓'
})

await r.check('S7', '接线锁：wiring 30s tick 与启动补跑都调用 runNoReplyDecay', () => {
  const source = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  const tickStart = source.indexOf('const startProactive')
  const tickEnd = source.indexOf('}, 30_000)', tickStart)
  assert(tickStart >= 0 && tickEnd > tickStart, '找到 30s tick 段')
  assert(source.slice(tickStart, tickEnd).includes('runNoReplyDecay'), 'tick 调用未回衰减')
  const bootStart = source.indexOf('manager.ensureDailyLife')
  assert(bootStart >= 0, '找到启动补跑段')
  assert(source.slice(bootStart, bootStart + 400).includes('runNoReplyDecay'), '启动时补跑一次')
  return '接线锁 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-state.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
