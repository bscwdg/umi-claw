// test/character-usage.accept.mjs —— D6 成本可见：每日四类调用计数 + token 估算（纯 Node）
//
// 打真源码 electron/main/character/{usage,manager,store,types}.ts：
// 估算、累加、每日告警一次、30 天剪枝/坏数据清洗、KV 持久化（重启不清零）、
// 以及 manager/wiring/IPC/preload/UI 接线锁。
//
// 用法：node test/character-usage.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const usageMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/usage.ts', 'character-usage.mjs')).href
)
const typesMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/types.ts', 'usage-types.mjs')).href
)
const managerMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/manager.ts', 'usage-manager.mjs')).href
)
const storeMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/store.ts', 'usage-store.mjs')).href
)

const {
  USAGE_CATEGORIES,
  USAGE_DAY_RETENTION,
  USAGE_DAILY_TOKEN_ALERT,
  emptyUsage,
  estimateTokens,
  recordUsage,
  sanitizeUsage,
  usageSummary
} = usageMod
const { CharacterStore } = storeMod
const { CharacterManager } = managerMod

const r = new Recorder('character-usage')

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

const day1 = new Date(2026, 10, 1, 10, 0, 0).getTime()
const dayKey1 = '2026-11-01'

await r.check('U1', 'token 估算：空 0、字符数 /4 向上取整、坏输入不崩', () => {
  assertEq(estimateTokens(''), 0, '空文本 0')
  assertEq(estimateTokens('abcd'), 1, '4 字符 = 1 token')
  assertEq(estimateTokens('a'.repeat(400)), 100, '400 字符 = 100 tokens')
  assertEq(estimateTokens('中文四个字'), 2, '中文按字符数 /4 向上取整（5 字 = 2）')
  assertEq(estimateTokens(null), 0, 'null 安全')
  assertEq(estimateTokens({}), 0, '对象安全')
  assertEq(estimateTokens('x'.repeat(10_000_000)), 1_000_000, '单次估算夹到上限')
  // 口径：按 UTF-16 长度（emoji 占 2 单元）——粗糙估算，不做码点归一
  assertEq(estimateTokens('😀😀😀'), 2, 'emoji 按 UTF-16 长度 /4 向上取整')
  return '估算 ✓'
})

await r.check('U2', '四类累加：calls/tokens 分类型，summary 合计正确', () => {
  let state = emptyUsage()
  state = recordUsage(state, { category: 'chat', tokens: 120, dayKey: dayKey1 }).state
  state = recordUsage(state, { category: 'chat', tokens: 80, dayKey: dayKey1 }).state
  state = recordUsage(state, { category: 'memory', tokens: 400, dayKey: dayKey1 }).state
  state = recordUsage(state, { category: 'signals', tokens: 40, dayKey: dayKey1 }).state
  state = recordUsage(state, { category: 'voice', tokens: 10, dayKey: dayKey1 }).state
  const summary = usageSummary(state, dayKey1)
  assertEq(summary.calls.chat, 2, '聊天 2 次')
  assertEq(summary.tokens.chat, 200, '聊天 tokens 累加')
  assertEq(summary.calls.memory, 1, '记忆 1 次')
  assertEq(summary.tokens.memory, 400, '记忆 tokens')
  assertEq(summary.calls.signals, 1, '信号 1 次')
  assertEq(summary.calls.voice, 1, '语音判定 1 次')
  assertEq(summary.totalCalls, 5, '总次数 5')
  assertEq(summary.totalTokens, 650, '总 tokens 650')
  assertEq(summary.alertThreshold, USAGE_DAILY_TOKEN_ALERT, '阈值常量')
  assertEq(summary.alerted, false, '未超限不告警')

  const badCategory = recordUsage(state, { category: 'nope', tokens: 999, dayKey: dayKey1 })
  assertEq(usageSummary(badCategory.state, dayKey1).totalCalls, 5, '未知分类不计数')
  return '累加 ✓'
})

await r.check('U3', '每日告警一次：跨阈值当次告警、同日不再告警、次日重置', () => {
  let state = emptyUsage()
  const justBelow = recordUsage(state, { category: 'chat', tokens: USAGE_DAILY_TOKEN_ALERT - 1, dayKey: dayKey1 })
  assertEq(justBelow.alerted, false, '差 1 不告警')
  const crossing = recordUsage(justBelow.state, { category: 'memory', tokens: 2, dayKey: dayKey1 })
  assertEq(crossing.alerted, true, '跨阈值告警')
  assertEq(crossing.today.alerted, true, '标记已告警')
  const again = recordUsage(crossing.state, { category: 'chat', tokens: 10, dayKey: dayKey1 })
  assertEq(again.alerted, false, '同一天只告警一次')

  const day2 = '2026-11-02'
  const nextDay = recordUsage(again.state, { category: 'chat', tokens: USAGE_DAILY_TOKEN_ALERT, dayKey: day2 })
  assertEq(nextDay.alerted, true, '次日重新计告警')
  assertEq(usageSummary(again.state, dayKey1).alerted, true, '昨天保持已告警')
  return '告警 ✓'
})

await r.check('U4', '30 天剪枝与坏数据清洗：老日期丢弃、负数/字符串/未知分类安全', () => {
  const stale = {
    version: 1,
    days: {
      '2026-01-01': { calls: { chat: 1 }, tokens: { chat: 1 } }
    }
  }
  const cleaned = sanitizeUsage(stale, dayKey1)
  assertEq(Object.keys(cleaned.days).length, 0, '超 30 天日期丢弃')

  const messy = {
    days: {
      [dayKey1]: {
        calls: { chat: 2, nope: 3, memory: -1 },
        tokens: { chat: 'x', memory: 5 },
        alerted: 'yes'
      }
    }
  }
  const safe = sanitizeUsage(messy, dayKey1)
  assertEq(safe.days[dayKey1].calls.chat, 2, '合法计数保留')
  assertEq(safe.days[dayKey1].calls.nope, undefined, '未知分类丢弃')
  assertEq(safe.days[dayKey1].calls.memory, 0, '负数归零')
  assertEq(safe.days[dayKey1].tokens.chat, 0, '字符串 token 归零')
  assertEq(safe.days[dayKey1].tokens.memory, 5, '合法 token 保留')
  assertEq(safe.days[dayKey1].alerted, false, 'alerted 只认 boolean true')

  // 字面量：45 天前的日期必须丢（防“改常量断言跟着变”）
  const midAged = sanitizeUsage({ days: { '2026-09-17': { calls: { chat: 3 }, tokens: { chat: 30 } } } }, dayKey1)
  assertEq(Object.keys(midAged.days).length, 0, '45 天前（超过 30 天）丢弃（字面量）')

  let state = emptyUsage()
  for (let i = 0; i < USAGE_DAY_RETENTION + 5; i += 1) {
    const d = new Date(2026, 9, 1 + i)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    state = recordUsage(state, { category: 'chat', tokens: 1, dayKey: key }).state
  }
  // 用字面量锁死 30 天，避免“改常量断言跟着变”的自洽绿
  assertEq(Object.keys(state.days).length, 30, '最多保留 30 天（字面量）')
  assertEq(Object.keys(state.days).sort()[0], '2026-10-06', '最旧保留到 30 天前（Oct1-35 天序列）')
  return '剪枝/清洗 ✓'
})

await r.check('U5', 'KV 持久化：manager 记录后重启不清零；坏 KV 回退空表', async () => {
  const kv = memoryKv()
  let now = day1
  const manager1 = new CharacterManager({ store: new CharacterStore({ kv, now: () => now }), now: () => now })
  await manager1.init()
  await manager1.updateSettings({ enabled: true })
  await manager1.recordUsage('chat', 300)
  await manager1.recordUsage('memory', 500)
  const before = await manager1.getUsage()
  assertEq(before.totalCalls, 2, '记录 2 次')
  assertEq(before.totalTokens, 800, '记录 800 tokens')

  // 新 manager（模拟重启）读同一 KV
  const manager2 = new CharacterManager({ store: new CharacterStore({ kv, now: () => now }), now: () => now })
  await manager2.init()
  const after = await manager2.getUsage()
  assertEq(after.totalCalls, 2, '重启后次数仍在')
  assertEq(after.totalTokens, 800, '重启后 tokens 仍在')

  await kv.set(typesMod.FISH_KEYS.usage, '{not-json')
  const corrupted = await manager2.getUsage()
  assertEq(corrupted.totalCalls, 0, '坏 KV 回退空表')
  return '持久化 ✓'
})

await r.check('U6', 'manager 集成：chat/记忆/信号/语音判定都记账；告警 bubble 只发一次', async () => {
  const kv = memoryKv()
  let now = day1
  const bubbles = []
  const manager = new CharacterManager({
    store: new CharacterStore({ kv, now: () => now }),
    now: () => now,
    onEvent: (event) => {
      if (event.type === 'bubble') bubbles.push(event.payload?.text ?? '')
    }
  })
  await manager.init()
  await manager.updateSettings({ enabled: true })

  await manager.recordUsage('chat', USAGE_DAILY_TOKEN_ALERT - 10)
  assertEq(bubbles.filter((text) => text.includes('模型调用')).length, 0, '阈值下不告警')
  await manager.recordUsage('signals', 20)
  const summary = await manager.getUsage()
  assertEq(summary.alerted, true, '跨阈值标记告警')
  assertEq(bubbles.filter((text) => text.includes('模型调用')).length, 1, '告警 bubble 一条')
  await manager.recordUsage('chat', 100)
  assertEq(bubbles.filter((text) => text.includes('模型调用')).length, 1, '同一天不重复告警')
  return 'manager 集成 ✓'
})

await r.check('U7', '接线锁：manager 四类记账点、IPC 通道/handler、preload、UI 用量卡片', () => {
  const managerSrc = readFileSync(join(repoRoot, 'electron/main/character/manager.ts'), 'utf8')
  assert(managerSrc.includes('async recordUsage('), 'manager 提供 recordUsage')
  assert(managerSrc.includes('async getUsage('), 'manager 提供 getUsage')
  assertEq((managerSrc.match(/recordUsage\('signals'/g) ?? []).length, 2, 'signals 成功+失败各记一次（共 2 处）')
  assertEq((managerSrc.match(/recordUsage\('memory'/g) ?? []).length, 2, 'memory 成功+失败各记一次（共 2 处）')
  assertEq((managerSrc.match(/recordUsage\('voice'/g) ?? []).length, 1, 'voice 只在 decideVoiceFor 记一次')
  const wiringSrc = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assertEq((wiringSrc.match(/recordUsage\('chat'/g) ?? []).length, 2, 'chat 成功 + 失败各记一次')
  assert(wiringSrc.includes('estimateTokens(promptText || userText) + estimateTokens(text)'), 'chat 估算含注入上下文')
  assert(wiringSrc.includes("usage: { get: () => manager.getUsage() }"), 'wiring 暴露 usage.get')

  const typesSrc = readFileSync(join(repoRoot, 'electron/main/character/types.ts'), 'utf8')
  assert(typesSrc.includes("usageGet: 'character:usage:get'"), 'IPC 通道已登记')
  const ipcSrc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipcSrc.includes('CHARACTER_CHANNELS.usageGet'), 'IPC handler 注册')
  assert(/usage\?: \{ get:/.test(ipcSrc), 'ipc deps 有 usage')

  const preloadSrc = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preloadSrc.includes("'character:usage:get'"), 'preload 暴露 usage.get')
  const pageSrc = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(pageSrc.includes('今日用量'), 'UI 有今日用量卡片')
  assert(pageSrc.includes('refreshUsage'), 'UI 刷新用量')
  assert(pageSrc.includes('USAGE_LABELS'), 'UI 四类标签')
  assert(pageSrc.includes('usage.alertThreshold'), 'UI 显示告警阈值')
  assert(pageSrc.includes(':usage="usage"'), '角色页把用量传给详细设置')
  const settingsSrc = readFileSync(join(repoRoot, 'src/character/CharacterSettings.vue'), 'utf8')
  assert(settingsSrc.includes('今日用量（只读）'), '设置页显示可用量计数')
  assert(settingsSrc.includes('usage.calls.chat'), '设置页展示四类 calls')
  assert(settingsSrc.includes('usage.totalTokens'), '设置页展示 token 合计')
  return '接线锁 ✓'
})

await r.check('U8', '并发不丢更新：50 个并发 recordUsage 全部累加（usageQueue 生效）', async () => {
  const kv = memoryKv()
  let now = day1
  const manager = new CharacterManager({ store: new CharacterStore({ kv, now: () => now }), now: () => now })
  await manager.init()
  await manager.updateSettings({ enabled: true })
  await Promise.all(Array.from({ length: 50 }, () => manager.recordUsage('chat', 10)))
  const summary = await manager.getUsage()
  assertEq(summary.totalCalls, 50, '50 并发全部计入')
  assertEq(summary.totalTokens, 500, 'token 全部累加')
  return '并发累加 ✓'
})

await r.check('U9', '删除全部数据同时清用量；重置后仍可重新记录', async () => {
  const kv = memoryKv()
  const now = day1
  const manager = new CharacterManager({ store: new CharacterStore({ kv, now: () => now }), now: () => now })
  await manager.init()
  await manager.updateSettings({ enabled: true })
  await manager.recordUsage('chat', 300)
  await manager.recordUsage('memory', 200)
  assertEq((await manager.getUsage()).totalCalls, 2, '重置前 2 次')
  await manager.reset({ scope: 'all' })
  assertEq((await manager.getUsage()).totalCalls, 0, '删除全部后用量清空')
  await manager.recordUsage('chat', 10)
  assertEq((await manager.getUsage()).totalCalls, 1, '重置后仍可记录')
  return '重置清用量 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-usage.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
