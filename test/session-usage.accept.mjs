// test/session-usage.accept.mjs —— PLAN-5.0-AI §3.4 Phase 2.6：模型用量观测（本地逐调用 usage）
//
// 为什么不连真网关 / 不读本机真实库：验收只 bundle 真源码（services / ipc / startup），
// 取数层默认由注入的 run() 返回假 stdout（{scanned, rows, failures}）锁缓存/单飞/降级，
// 分类用真实 session key 样本（2026-12-03 本机 sessions list 摘出），分桶/聚合用固定本地时刻。
// Z1/Z2 例外：用 node:sqlite 现造临时 agent 库 fixture（event_json 明文 + event_zstd 压缩行；Z2 是坏库），
// 真跑导出的 SESSION_USAGE_READ_SCRIPT，锁「zstd 行被读到 / message.model 优先 / 零用量不计 / 坏库不被当空数据」。
// 运行前提：Z1/Z2 依赖 node:sqlite 与 node:zlib 的 zstd（Node ≥ 22.15；CI node 22 最新版满足）。
// 老 Node 只让 Z1/Z2 单点失败，不会整文件崩——动态 import 写在 check 内部。
//
// 与 Phase 2.5 的口径差异：
//   1) 不再 spawn `openclaw sessions list`：读本地 agent 库 transcript_events 的 message.usage；
//   2) totalTokens = input + cacheRead + output 逐调用累加，不读会话累计、不读 contextUsage.promptTokens；
//   3) 一次请求产出 model / plugin 两个维度，窗口内同一天 → hour 桶、跨日 → day 桶；
//   4) 缓存默认 30 分钟，maxAgeMs 可按请求覆盖（上限 24h），refresh 强制重取；失败有旧缓存回 stale；
//      「最近 N 天」由 IPC 传 days 风格 cacheKey（endMs=now 每次不同也能命中）。

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson, __dirname, tmpDir } from './_lib.mjs'

const svcBundle = bundleEntry('electron/main/services/sessionUsage.ts', 'session-usage-svc.mjs')
const svcMod = await import(pathToFileURL(svcBundle).href)
const ipcMod = await import(
  pathToFileURL(bundleEntry('electron/main/ipc/host/sessionUsage.ts', 'session-usage-ipc.mjs')).href
)
const wiringMod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/sessionUsage.ts', 'session-usage-wiring.mjs')).href
)

const {
  classifySessionKey,
  localDateKey,
  localHourKey,
  localDayStartMs,
  localHourStartMs,
  buildBucketKeys,
  normalizeUsageRow,
  parseReadOutput,
  aggregateSessionUsage,
  createSessionUsageClient,
  SESSION_USAGE_MAX_DAYS,
  SESSION_USAGE_DEFAULT_DAYS,
  SESSION_USAGE_CACHE_TTL_MS,
  SESSION_USAGE_MAX_CACHE_TTL_MS,
  SESSION_USAGE_READ_TIMEOUT_MS,
  SESSION_USAGE_READ_SCRIPT,
  NO_MODEL_SEGMENT
} = svcMod
const { registerSessionUsageIpc, SESSION_USAGE_CHANNELS, resolveSummaryWindow, resolveBucketKind } = ipcMod

const r = new Recorder('PLAN-5.0-AI · Phase 2.6 模型用量观测（本地逐调用 usage）')

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const sorted = (list) => [...list].sort((a, b) => a.localeCompare(b))
const local = (...parts) => new Date(...parts).getTime()

// 2026-12-03 真实 `sessions list --json --all-agents --limit all` 摘出的 key（243 条样本中的代表）
const REAL_KEYS = {
  feiyuDirect: 'agent:feiyu:openai:e33d808a-1266-44d6-84cd-b5905027a994',
  feiyuDailyMemory: 'agent:feiyu:openai-user:conv:fish:daily-memory:2026-12-02',
  feiyuProactive: 'agent:feiyu:openai-user:conv:fish:proactive:1796260494111-topic-meme',
  feiyuMain: 'agent:feiyu:main',
  feiyuQqbotGroup: 'agent:feiyu:qqbot:group:7df0d7e41d0b66a3f1f5f4f1c930120f',
  mainDashboard: 'agent:main:dashboard:d65922e9-a99b-4df0-8c6b-ed54817d46a1',
  mainCron: 'agent:main:cron:7a5a367-b6b8-4bed-b1fa-dd14d8a232dc',
  mainMain: 'agent:main:main',
  mainExplicit: 'agent:main:explicit:17805d1a-1e35-4a41-b59a-824cb1f75c25',
  mainE2e: 'agent:main:e2e-approval-7416',
  workReport:
    'agent:main:openai-user:conv:work:report:daily:2026-12-03:fa149b5c-062c-4d83-8592-b578c0688a10',
  workQa: 'agent:main:openai-user:conv:work:qa',
  hotCluster: 'agent:main:openai-user:conv:hot-cluster:5de2c7cd-447e-49fc-862d-277fc919b77a',
  // marketing 项目会话：conv:<projectId(UUID)>:<业务键>
  marketingProject:
    'agent:main:openai-user:conv:618b3b22-aad4-4e6e-9917-f9f587cef8f9:content-content-1-mx6y2l1t-a2',
  marketingHotScore:
    'agent:main:openai-user:conv:618b3b22-aad4-4e6e-9917-f9f587cef8f9:hot-score-xiaohongshu-130dc079'
}

// ── K1 真实 key 分类（work/marketing/character/host） ──
await r.check('K1', '真实 key 15 条逐一定性：character/host/work/marketing', () => {
  assertEq(classifySessionKey(REAL_KEYS.feiyuDirect), 'character', 'feiyu 直连 → character')
  assertEq(classifySessionKey(REAL_KEYS.feiyuDailyMemory), 'character', 'conv:fish → character')
  assertEq(classifySessionKey(REAL_KEYS.feiyuProactive), 'character', 'fish proactive → character')
  assertEq(classifySessionKey(REAL_KEYS.feiyuMain), 'character', 'agent:feiyu:main → character')
  assertEq(classifySessionKey(REAL_KEYS.feiyuQqbotGroup), 'character', 'feiyu qqbot 群 → character（仍是大肥鱼 agent）')

  assertEq(classifySessionKey(REAL_KEYS.mainDashboard), 'host', 'main dashboard 无 conv → host')
  assertEq(classifySessionKey(REAL_KEYS.mainCron), 'host', 'main cron → host')
  assertEq(classifySessionKey(REAL_KEYS.mainMain), 'host', 'agent:main:main → host')
  assertEq(classifySessionKey(REAL_KEYS.mainExplicit), 'host', 'main explicit → host')
  assertEq(classifySessionKey(REAL_KEYS.mainE2e), 'host', 'main e2e 调试 → host')

  assertEq(classifySessionKey(REAL_KEYS.workReport), 'work', 'conv:work:report → work')
  assertEq(classifySessionKey(REAL_KEYS.workQa), 'work', 'conv:work:qa → work')

  assertEq(classifySessionKey(REAL_KEYS.hotCluster), 'marketing', 'conv:hot-cluster → marketing')
  assertEq(classifySessionKey(REAL_KEYS.marketingProject), 'marketing', 'conv:<UUID project> → marketing')
  assertEq(classifySessionKey(REAL_KEYS.marketingHotScore), 'marketing', 'hot-score（带 projectId）→ marketing')
  return '真实 key 15 条全部分类正确 ✓'
})

// ── K2 插件桶 + unknown 兜底 + 防御输入 ──
await r.check('K2', 'plugin:<id> 动态桶；unknown 兜底；非字符串/空串不抛', () => {
  assertEq(
    classifySessionKey('agent:main:openai-user:conv:plugin:demo:default'),
    'plugin:demo',
    '隔离插件会话 → plugin:demo'
  )
  assertEq(
    classifySessionKey('agent:main:openai-user:conv:plugin:acme-corp:run-1'),
    'plugin:acme-corp',
    '带连字符插件 id'
  )
  // 未知新 agent（非 feiyu/main）且无业务段 → unknown，不静默吞
  assertEq(classifySessionKey('agent:future-bot:openai:abc'), 'unknown', '新 agent → unknown')
  assertEq(classifySessionKey('weird-shape-no-agent'), 'unknown', '无 agent 前缀 → unknown')
  assertEq(classifySessionKey(''), 'unknown', '空串 → unknown')
  assertEq(classifySessionKey(null), 'unknown', 'null → unknown')
  assertEq(classifySessionKey(undefined), 'unknown', 'undefined → unknown')
  assertEq(classifySessionKey(42), 'unknown', '数字 → unknown')

  // 反例防护：work 不会因含 UUID 形态被误判（work 键里的 runId 在 conv:work: 之后，先命中 work）
  assertEq(
    classifySessionKey('agent:main:openai-user:conv:work:tool:abc:618b3b22-aad4-4e6e-9917-f9f587cef8f9'),
    'work',
    'work 键即使内嵌 UUID 也先归 work（优先级）'
  )
  return 'plugin/unknown/防御 ✓'
})

// ── B1 buildBucketKeys：day 连续键（本地自然日，跨月/跨年） ──
await r.check('B1', 'buildBucketKeys day：连续自然日、同一天 1 桶、跨年连续、倒序为空', () => {
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 1, 12), local(2026, 11, 3, 12), 'day'),
    ['2026-12-01', '2026-12-02', '2026-12-03'],
    '跨日窗口 → 连续 3 个 day 桶'
  )
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 3, 0, 0), local(2026, 11, 3, 23, 59), 'day'),
    ['2026-12-03'],
    '同一天 → 只 1 个 day 桶'
  )
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 31, 12), local(2027, 0, 2, 12), 'day'),
    ['2026-12-31', '2027-01-01', '2027-01-02'],
    '跨年的 day 桶仍按本地自然日连续'
  )
  assertDeepEq(buildBucketKeys(local(2026, 11, 3, 12), local(2026, 11, 1, 12), 'day'), [], 'end < start → 空')
  assertDeepEq(buildBucketKeys(Number.NaN, local(2026, 11, 3, 12), 'day'), [], '非有限起点 → 空')

  const dayStart = localDayStartMs(local(2026, 11, 3, 18, 45, 30, 123))
  assertEq(new Date(dayStart).getHours(), 0, 'localDayStartMs 在本地 0 点')
  assertEq(new Date(dayStart).getMinutes(), 0, 'localDayStartMs 分=0')
  assertEq(localDateKey(dayStart), '2026-12-03', '本地 0 点归当天')
  return 'day 连续键 ✓'
})

// ── B2 buildBucketKeys：hour 同日 / 跨 0 点 / 整点覆盖 / 倒序空 ──
await r.check('B2', 'buildBucketKeys hour：同日实时段、跨 0 点连续、起止不在整点也覆盖、倒序为空', () => {
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 3, 0, 0), local(2026, 11, 3, 3, 0), 'hour'),
    ['2026-12-03T00', '2026-12-03T01', '2026-12-03T02', '2026-12-03T03'],
    '同日 4 个 hour 桶'
  )
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 3, 22), local(2026, 11, 4, 2), 'hour'),
    ['2026-12-03T22', '2026-12-03T23', '2026-12-04T00', '2026-12-04T01', '2026-12-04T02'],
    '跨 0 点连续（含 0 点两侧）'
  )
  const fullDay = buildBucketKeys(local(2026, 11, 3, 0), local(2026, 11, 3, 23, 59), 'hour')
  assertEq(fullDay.length, 24, '一整天 24 个 hour 桶')
  assertEq(fullDay[0], '2026-12-03T00', '首桶 00')
  assertEq(fullDay[23], '2026-12-03T23', '末桶 23')
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 3, 10, 30), local(2026, 11, 3, 11, 15), 'hour'),
    ['2026-12-03T10', '2026-12-03T11'],
    '起止不在整点也覆盖所在小时'
  )
  assertDeepEq(
    buildBucketKeys(local(2026, 11, 3, 10, 0), local(2026, 11, 3, 10, 59), 'hour'),
    ['2026-12-03T10'],
    '同小时只有 1 桶'
  )
  assertDeepEq(buildBucketKeys(local(2026, 11, 4, 1), local(2026, 11, 3, 1), 'hour'), [], 'end < start → 空')

  const hourStart = localHourStartMs(local(2026, 11, 3, 18, 45, 30, 123))
  assertEq(new Date(hourStart).getMinutes(), 0, 'localHourStartMs 分=0')
  assertEq(new Date(hourStart).getSeconds(), 0, 'localHourStartMs 秒=0')
  assertEq(new Date(hourStart).getMilliseconds(), 0, 'localHourStartMs 毫秒=0')
  assertEq(localHourKey(hourStart), '2026-12-03T18', '整点键=本地小时')
  return 'hour 连续键 ✓'
})

// ── B3 本地时区锁：子进程固定 TZ=Asia/Shanghai，证明不用 toISOString（UTC）归日/归时 ──
await r.check('B3', '本地时区：TZ=Asia/Shanghai 子进程锁 localDateKey/localHourKey/分桶（非 UTC 归日）', () => {
  // 固定 UTC 瞬间 = 上海 2026-12-03 00:30（UTC 仍是 12-02）。
  // 不能依赖 runner 默认时区：CI 是 UTC 时本地日=UTC 日，看不出 toISOString 的错误实现。
  const ts = Date.parse('2026-12-02T16:30:00Z')
  const probeCode = `import(${JSON.stringify(pathToFileURL(svcBundle).href)}).then((m) => {
    const ts = ${ts}
    const d = new Date(ts)
    console.log(JSON.stringify({
      off: d.getTimezoneOffset(),
      iso: d.toISOString(),
      dateKey: m.localDateKey(ts),
      hourKey: m.localHourKey(ts),
      dayStart: m.localDayStartMs(ts),
      hourStart: m.localHourStartMs(ts),
      hourWindow: m.buildBucketKeys(ts - 10 * 60000, ts + 10 * 60000, 'hour'),
      dayWindowSame: m.buildBucketKeys(ts - 10 * 60000, ts + 10 * 60000, 'day'),
      dayWindowCross: m.buildBucketKeys(ts - 3600000, ts + 3600000, 'day')
    }))
  }).catch((e) => { console.error(e); process.exit(1) })`
  const probe = spawnSync(process.execPath, ['-e', probeCode], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'Asia/Shanghai' },
    timeout: 20000,
    windowsHide: true
  })
  assertEq(probe.status, 0, `TZ 子进程应成功（stderr: ${String(probe.stderr || '').slice(0, 200)}）`)
  const lines = String(probe.stdout || '').trim().split(/\r?\n/)
  const out = JSON.parse(lines[lines.length - 1])
  assertEq(out.off, -480, '子进程应为 UTC+8')
  assertEq(out.dateKey, '2026-12-03', '本地日 12-03')
  assertEq(out.hourKey, '2026-12-03T00', '本地小时桶 T00')
  assert(out.iso.startsWith('2026-12-02T16:30'), '对照：UTC 确实是 12-02，证明不能用 toISOString 归日')
  assertEq(out.dayStart, Date.parse('2026-12-02T16:00:00.000Z'), '本地自然日 0 点 = UTC 前一日 16:00')
  assertEq(out.hourStart, out.dayStart, '00:30 的整点就是当天 0 点')
  assertDeepEq(out.hourWindow, ['2026-12-03T00'], '同小时窗口只 1 个本地 hour 桶')
  assertDeepEq(out.dayWindowSame, ['2026-12-03'], '同本地日期窗口只 1 个 day 桶')
  // ts±1h 跨本地 0 点：前一小时仍属本地 12-02（UTC 是 12-02 15:30），后一小时已到 12-03
  assertDeepEq(out.dayWindowCross, ['2026-12-02', '2026-12-03'], '跨本地 0 点的 day 桶按本地日期切分（非 UTC）')
  return '本地时区归日/归时 ✓（子进程固定 TZ=Asia/Shanghai）'
})

// 固定锚点：2026-12-03 10:00 / 12:00 本地（只用本地构造，时区无关）
const BASE = local(2026, 11, 3, 10, 0, 0)
const CLOCK = local(2026, 11, 3, 12, 0, 0)
const DAY_START = local(2026, 11, 3, 0, 0, 0)
const DAY_END = local(2026, 11, 3, 23, 59, 59, 999)

/** 构造一条归一化后的逐调用记录（走真 normalizeUsageRow） */
function usageRecord(partial = {}) {
  return normalizeUsageRow({
    at: partial.at ?? BASE,
    agentId: partial.agentId ?? 'main',
    sessionId: partial.sessionId ?? 'session-1',
    sessionKey: partial.sessionKey === undefined ? REAL_KEYS.workQa : partial.sessionKey,
    displayName: partial.displayName ?? null,
    model: partial.model === undefined ? 'model-a' : partial.model,
    inputTokens: partial.inputTokens ?? 10,
    outputTokens: partial.outputTokens ?? 5,
    cacheReadTokens: partial.cacheReadTokens ?? 2
  })
}

// ── A1 聚合口径：totalTokens = input+cacheRead+output 逐调用累加；promptTokens/会话累计不参与 ──
await r.check('A1', '聚合口径：totalTokens=input+cacheRead+output 逐调用累加；promptTokens/totalTokens 脏字段不影响', () => {
  const records = [
    usageRecord({ sessionId: 's1', at: BASE, inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 }),
    usageRecord({ sessionId: 's2', at: BASE + HOUR_MS, inputTokens: 7, outputTokens: 2, cacheReadTokens: 3 })
  ]
  const agg = aggregateSessionUsage(records, { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(agg.totals.totalTokens, 162, '两次调用逐次相加：150 + 12')
  assertEq(agg.totals.inputTokens, 107, 'input 逐调用累计')
  assertEq(agg.totals.outputTokens, 12, 'output 逐调用累计')
  assertEq(agg.totals.cacheReadTokens, 43, 'cacheRead 逐调用累计')
  assertEq(agg.totals.callCount, 2, '调用次数')
  const first = agg.buckets.find(
    (b) => b.dim === 'model' && b.bucketKey === localHourKey(BASE) && b.segment === 'model-a'
  )
  assert(first, '10 点的 model-a 桶存在')
  assertEq(first.totalTokens, 150, '桶级也是逐调用相加')
  assertEq(first.inputTokens, 100, '桶级 input')
  assertEq(first.callCount, 1, '桶级 callCount')

  // 脏 row：带 promptTokens / contextUsage.promptTokens / 伪造 totalTokens（会话累计口径残留）
  const dirtyRaw = {
    at: BASE,
    agentId: 'main',
    sessionId: 'dirty',
    sessionKey: REAL_KEYS.workQa,
    displayName: null,
    model: 'model-a',
    inputTokens: 5,
    outputTokens: 1,
    cacheReadTokens: 0,
    totalTokens: 88888,
    promptTokens: 77777,
    contextUsage: { promptTokens: 66666 }
  }
  const normalized = normalizeUsageRow(dirtyRaw)
  assert(!('promptTokens' in normalized), 'promptTokens 不在白名单字段')
  assert(!('contextUsage' in normalized), 'contextUsage 不外泄')
  assert(!('totalTokens' in normalized), '会话累计 totalTokens 不在白名单字段')
  const aggNormalized = aggregateSessionUsage([normalized], { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(aggNormalized.totals.totalTokens, 6, '只用 input+cacheRead+output 重算，不读 promptTokens/累计值')
  const aggDirty = aggregateSessionUsage([{ ...dirtyRaw }], { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(aggDirty.totals.totalTokens, 6, '即使绕过 normalize 直喂脏字段，也不参与累加')
  return '逐调用累加口径 ✓'
})

// ── A2 一次请求同时产出 model / plugin 两个维度 ──
await r.check('A2', '聚合：model 与 plugin 双维度同时产出，两维度合计与 totals 一致', () => {
  const records = [
    usageRecord({ sessionId: 's-work', sessionKey: REAL_KEYS.workReport, model: 'model-a', inputTokens: 10, outputTokens: 2, cacheReadTokens: 1 }),
    usageRecord({ sessionId: 's-fish', sessionKey: REAL_KEYS.feiyuMain, model: 'model-b', inputTokens: 20, outputTokens: 3, cacheReadTokens: 2 }),
    usageRecord({ sessionId: 's-host', sessionKey: REAL_KEYS.mainCron, model: 'model-a', inputTokens: 5, outputTokens: 1, cacheReadTokens: 0 }),
    usageRecord({ sessionId: 's-unknown', sessionKey: null, model: null, inputTokens: 4, outputTokens: 1, cacheReadTokens: 1 })
  ]
  const agg = aggregateSessionUsage(records, { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(agg.totals.totalTokens, 50, '合计 = 13 + 25 + 6 + 6')
  assertDeepEq(agg.segmentsByModel, sorted([NO_MODEL_SEGMENT, 'model-a', 'model-b']), 'model 维度段（含未知模型占位）')
  assertDeepEq(agg.segmentsByPlugin, sorted(['work', 'character', 'host', 'unknown']), 'plugin 维度段')
  assertDeepEq(agg.models, sorted(['model-a', 'model-b']), 'models 不含 __no_model__ 占位')
  assert(agg.buckets.every((b) => b.dim === 'model' || b.dim === 'plugin'), '每个桶都有 dim')

  const sumByDim = (dim) =>
    agg.buckets.filter((b) => b.dim === dim).reduce((sum, b) => sum + b.totalTokens, 0)
  assertEq(sumByDim('model'), agg.totals.totalTokens, 'model 维度合计 = 总合计')
  assertEq(sumByDim('plugin'), agg.totals.totalTokens, 'plugin 维度合计 = 总合计')

  const pluginBucket = agg.buckets.find(
    (b) => b.dim === 'plugin' && b.bucketKey === localHourKey(BASE) && b.segment === 'character'
  )
  assert(pluginBucket, 'character 的 plugin 桶存在')
  assertEq(pluginBucket.totalTokens, 25, '按插件桶累计正确')
  assertEq(pluginBucket.sessionCount, 1, '按插件桶会话数')
  return 'model+plugin 双维度 ✓'
})

// ── A3 model 过滤 ──
await r.check('A3', 'model 过滤：只统计指定真实模型（null 模型也排除）', () => {
  const records = [
    usageRecord({ sessionId: 'a', model: 'model-a', inputTokens: 90, outputTokens: 10, cacheReadTokens: 0 }),
    usageRecord({ sessionId: 'b', model: 'model-b', inputTokens: 999, outputTokens: 0, cacheReadTokens: 0 }),
    usageRecord({ sessionId: 'c', model: null, inputTokens: 50, outputTokens: 0, cacheReadTokens: 0 })
  ]
  const agg = aggregateSessionUsage(records, {
    startMs: DAY_START,
    endMs: DAY_END,
    bucket: 'hour',
    model: 'model-a'
  })
  assertEq(agg.totals.totalTokens, 100, '只算 model-a')
  assertEq(agg.totals.callCount, 1, '只 1 次调用')
  assertEq(agg.totals.sessionCount, 1, '只 1 个会话')
  assertDeepEq(agg.segmentsByModel, ['model-a'], '只剩 model-a 段')
  assertDeepEq(agg.models, ['model-a'], 'models 只剩过滤模型')
  assert(!agg.buckets.some((b) => b.segment === 'model-b'), 'model-b 桶不产出')
  return '模型过滤 ✓'
})

// ── A4 callCount / sessionCount：同一 session 多次调用只算 1 个会话 ──
await r.check('A4', '会话数去重：同一 session 多次调用 callCount 累加、sessionCount 仍 1', () => {
  const records = [
    usageRecord({ sessionId: 's1', at: BASE, inputTokens: 1 }),
    usageRecord({ sessionId: 's1', at: BASE + 60_000, inputTokens: 2 }),
    usageRecord({ sessionId: 's2', at: BASE, inputTokens: 3 }),
    usageRecord({ sessionId: 's1', at: BASE + HOUR_MS, inputTokens: 4 })
  ]
  const agg = aggregateSessionUsage(records, { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(agg.totals.callCount, 4, '4 次调用')
  assertEq(agg.totals.sessionCount, 2, '只有 s1/s2 两个会话')
  const hour10 = agg.buckets.find(
    (b) => b.dim === 'model' && b.bucketKey === localHourKey(BASE) && b.segment === 'model-a'
  )
  assertEq(hour10.callCount, 3, '10 点桶 3 次调用（s1 两次 + s2 一次）')
  assertEq(hour10.sessionCount, 2, '10 点桶 2 个会话（s1 去重）')
  const hour11 = agg.buckets.find(
    (b) => b.dim === 'model' && b.bucketKey === localHourKey(BASE + HOUR_MS) && b.segment === 'model-a'
  )
  assertEq(hour11.callCount, 1, '11 点桶 1 次调用')
  assertEq(hour11.sessionCount, 1, '11 点桶 1 个会话')
  return 'callCount/sessionCount ✓'
})

// ── A5 parseReadOutput：失败码 + 空行过滤 + 非法 token 归 0 ──
await r.check('A5', 'parseReadOutput：坏 JSON/空输出/error/缺 rows 失败码；空行被过滤；非法 token 归 0', () => {
  const payload = {
    scanned: 1,
    failures: [],
    rows: [
      {
        at: BASE,
        agentId: 'main',
        sessionId: 's1',
        sessionKey: REAL_KEYS.workQa,
        displayName: null,
        model: 'model-a',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2
      },
      { at: BASE }, // 缺 sessionId → 丢弃
      { sessionId: 's2' }, // 缺 at → 丢弃
      null,
      42,
      // 负数/字符串 token → 归 0（不伪造负累计），但记录保留
      { at: BASE, sessionId: 's3', sessionKey: 'x', model: 'model-m', inputTokens: -5, outputTokens: null, cacheReadTokens: '7' }
    ]
  }
  const parsed = parseReadOutput(JSON.stringify(payload))
  assertEq(parsed.ok, true, '解析成功')
  assertEq(parsed.scanned, 1, 'scanned 透传')
  assertEq(parsed.records.length, 2, '6 行里只剩 2 条可用（空行被过滤）')
  const s3 = parsed.records.find((rec) => rec.sessionId === 's3')
  assertEq(s3.inputTokens, 0, '负数 input 归 0')
  assertEq(s3.outputTokens, 0, 'null output 归 0')
  assertEq(s3.cacheReadTokens, 0, '字符串 cacheRead 归 0')
  assertEq(parsed.failures.length, 0, '无 agent failures')

  const agg = aggregateSessionUsage(parsed.records, { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(agg.totals.totalTokens, 17, '只有 s1 的 10+5+2 进合计')
  assertEq(agg.totals.callCount, 2, '两条记录都算调用')

  assertEq(parseReadOutput('').code, 'PARSE_FAILED', '空输出 → PARSE_FAILED')
  assertEq(parseReadOutput('not-json').code, 'PARSE_FAILED', '坏 JSON → PARSE_FAILED')
  assertEq(parseReadOutput(JSON.stringify({ scanned: 1 })).code, 'PARSE_FAILED', '缺 rows 数组 → PARSE_FAILED')
  assertEq(parseReadOutput(JSON.stringify({ error: 'boom' })).code, 'READ_FAILED', '顶层 error → READ_FAILED')
  const okNoFailures = parseReadOutput(JSON.stringify({ scanned: 2, rows: [] }))
  assertEq(okNoFailures.ok, true, '缺 failures 数组仍 ok')
  assertEq(okNoFailures.failures.length, 0, 'failures 默认为空')
  return '解析/空行过滤/非法 token ✓'
})

// ── A6 窗口过滤（含边界）+ 绕过 normalize 的 NaN/Infinity 防御 ──
await r.check('A6', '窗口过滤：窗口外丢弃、起止边界包含；NaN/Infinity 不污染合计', () => {
  const records = [
    usageRecord({ sessionId: 'at-start', at: DAY_START }),
    usageRecord({ sessionId: 'inside', at: BASE }),
    usageRecord({ sessionId: 'at-end', at: DAY_END }),
    usageRecord({ sessionId: 'before', at: DAY_START - 1 }),
    usageRecord({ sessionId: 'after', at: DAY_END + 1 }),
    // 脏 record：at=NaN 直接跳过
    {
      at: Number.NaN,
      agentId: 'main',
      sessionId: 'nan-at',
      sessionKey: REAL_KEYS.workQa,
      displayName: null,
      model: 'model-a',
      inputTokens: 99,
      outputTokens: 1,
      cacheReadTokens: 0
    },
    // 脏 record：token 非有限 → 按 0 计，但调用仍计数
    {
      at: BASE,
      agentId: 'main',
      sessionId: 'nan-tokens',
      sessionKey: REAL_KEYS.workQa,
      displayName: null,
      model: 'model-a',
      inputTokens: Number.NaN,
      outputTokens: Number.POSITIVE_INFINITY,
      cacheReadTokens: Number.NEGATIVE_INFINITY
    }
  ]
  const agg = aggregateSessionUsage(records, { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' })
  assertEq(agg.totals.callCount, 4, '窗口内 3 条 + 非有限 token 的 1 条（按 0 计）')
  assertEq(agg.totals.sessionCount, 4, '4 个不同会话')
  assertEq(agg.totals.totalTokens, 51, '3 × 17；NaN/Infinity 不进合计')
  assert(Number.isFinite(agg.totals.totalTokens), '合计必须仍是有限数')
  assert(
    agg.buckets.find((b) => b.dim === 'model' && b.bucketKey === localHourKey(DAY_START)),
    'startMs 边界包含（0 点桶存在）'
  )
  assert(
    agg.buckets.find((b) => b.dim === 'model' && b.bucketKey === localHourKey(DAY_END)),
    'endMs 边界包含（23 点桶存在）'
  )

  // aggregate 是公共纯函数：直喂负值也不得把合计冲成负数（纵深防御，生产路径同样经 normalize）
  const clamped = aggregateSessionUsage(
    [
      {
        at: BASE,
        agentId: 'main',
        sessionId: 'neg',
        sessionKey: REAL_KEYS.workQa,
        displayName: null,
        model: 'model-a',
        inputTokens: -100,
        outputTokens: 5,
        cacheReadTokens: -1
      }
    ],
    { startMs: DAY_START, endMs: DAY_END, bucket: 'hour' }
  )
  assertEq(clamped.totals.totalTokens, 5, '负数 token 被夹到 0，只保留正常的 output=5')
  assertEq(clamped.totals.callCount, 1, '负值记录仍算一次调用')
  return '窗口过滤 + NaN/负数防御 ✓'
})

// ── Z1 真数据源：现造 agent 库 fixture，真跑导出的只读脚本（json/zstd/模型/零用量） ──
// 为什么要有：假 stdout 只能证明「解析层」，证明不了脚本的 SQL 条件（event_json 明文 vs event_zstd、
// message.model 优先、零用量注入消息过滤）。这里用 node:sqlite 现造与网关同形的库，真跑 SESSION_USAGE_READ_SCRIPT。
await r.check('Z1', '真数据源：SESSION_USAGE_READ_SCRIPT 读 json+zstd、message.model 优先、零用量注入消息不计调用', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { zstdCompressSync } = await import('node:zlib')
  const fixtureRoot = mkdtempSync(join(tmpDir, 'session-usage-fixture-'))
  const configDir = join(fixtureRoot, 'config', '.openclaw')
  const agentDir = join(configDir, 'agents', 'main', 'agent')
  mkdirSync(agentDir, { recursive: true })
  const dbPath = join(agentDir, 'openclaw-agent.sqlite')
  const at = Date.now() - 3_600_000
  const windowStart = at - HOUR_MS
  const windowEnd = at + HOUR_MS

  const db = new DatabaseSync(dbPath)
  try {
    db.exec(
      'CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER, event_json TEXT, event_zstd BLOB, created_at INTEGER NOT NULL, message_role TEXT);' +
        'CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT, display_name TEXT, model TEXT);'
    )
    const insertEvent = db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, created_at, message_role) VALUES (?, ?, ?, ?, ?, ?)'
    )
    const insertWindow = db.prepare(
      'INSERT INTO session_windows (session_id, session_key, display_name, model) VALUES (?, ?, ?, ?)'
    )
    const jsonEvent = (sessionId, body, role = 'assistant') =>
      insertEvent.run(sessionId, 1, JSON.stringify(body), null, at, role)
    const zstdEvent = (sessionId, body, role = 'assistant') =>
      insertEvent.run(sessionId, 1, null, zstdCompressSync(Buffer.from(JSON.stringify(body))), at, role)

    // ① 明文 event_json：message.model=model-a 必须优先于 session_windows.model=model-b
    insertWindow.run('s-json', REAL_KEYS.workQa, '工作问答', 'model-b')
    jsonEvent('s-json', { message: { model: 'model-a', usage: { input: 10, output: 5, cacheRead: 3 } } })
    // ② 仅 event_zstd（event_json 为 NULL）：压缩行同样是真实模型调用
    insertWindow.run('s-zstd', REAL_KEYS.feiyuMain, '大肥鱼', 'model-session')
    zstdEvent('s-zstd', { message: { model: 'model-z', usage: { input: 7, output: 2, cacheRead: 1 } } })
    // ③ 无 usage 的 assistant 行（SQL 就不该选中）
    jsonEvent('s-nousage', { message: { model: 'model-a', content: 'hi' } })
    // ④ 含 "usage" 字样但坏 JSON
    insertEvent.run('s-badjson', 1, '{"message":{"usage":', null, at, 'assistant')
    // ⑤ 注入型消息：usage 三字段全 0 → 不是模型调用，不计调用数
    jsonEvent('s-injected', { message: { model: 'injected', usage: { input: 0, output: 0, cacheRead: 0 } } })
    // ⑥ session_windows 缺失：sessionKey/model 均 null → unknown 桶，不丢弃
    jsonEvent('s-nowindow', { message: { usage: { input: 4, output: 1, cacheRead: 0 } } })
    // ⑦ message.model 缺失 → 回落 session_windows.model
    insertWindow.run('s-fallback', REAL_KEYS.mainCron, '定时任务', 'model-fallback')
    jsonEvent('s-fallback', { message: { usage: { input: 2, output: 1, cacheRead: 0 } } })
    // ⑧ 仅 zstd 且非 assistant（zstd 分支只认 assistant）
    zstdEvent('s-zstd-tool', { message: { model: 'model-tool', usage: { input: 100, output: 0, cacheRead: 0 } } }, 'tool')
  } finally {
    db.close()
  }

  try {
    // 真跑导出的只读脚本（子进程，与生产同一条路径与同一个常量）
    const probe = spawnSync(
      process.execPath,
      ['-e', SESSION_USAGE_READ_SCRIPT, configDir, String(windowStart), String(windowEnd)],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true }
    )
    assertEq(probe.status, 0, `只读脚本应正常退出（stderr: ${String(probe.stderr || '').slice(0, 300)}）`)
    const payload = JSON.parse(String(probe.stdout || '').trim())
    assertEq(payload.scanned, 1, '成功打开 1 个 agent 库')
    assertEq(payload.failures.length, 0, 'fixture 库无读取失败')
    assertEq(
      payload.rows.length,
      4,
      'rows=4：json + zstd + 无 session 窗口 + 模型回落；无 usage/坏 JSON/零用量/非 assistant zstd 都不算'
    )
    const bySession = new Map(payload.rows.map((row) => [row.sessionId, row]))
    assertEq(bySession.get('s-json').model, 'model-a', 'message.model 优先于 session_windows.model（model-b）')
    assertEq(bySession.get('s-json').inputTokens, 10, 'json 行 token 落库')
    assertEq(bySession.get('s-zstd').model, 'model-z', 'zstd 行被解压并读出 message.model')
    assertEq(
      bySession.get('s-zstd').inputTokens + bySession.get('s-zstd').outputTokens + bySession.get('s-zstd').cacheReadTokens,
      10,
      'zstd 行 usage 三字段完整'
    )
    assertEq(bySession.get('s-nowindow').sessionKey, null, 'session_windows 缺失 → sessionKey=null')
    assertEq(bySession.get('s-nowindow').model, null, 'message/model 都缺失 → model=null')
    assertEq(bySession.get('s-fallback').model, 'model-fallback', 'message.model 缺失回落 session_windows.model')
    assert(!bySession.has('s-injected'), 'usage 全 0 的注入消息不计调用')
    assert(!bySession.has('s-badjson'), '坏 JSON 行被丢弃')
    assert(!bySession.has('s-nousage'), '无 usage 的 assistant 行不读')
    assert(!bySession.has('s-zstd-tool'), '非 assistant 的 zstd 行不读')
    assert(
      payload.rows.every((row) => row.model !== 'model-b' && row.model !== 'session-model'),
      '会话级模型不覆盖逐调用模型'
    )

    // 解析后聚合：unknown/host/work/character 都在，零用量不计调用数
    const parsed = parseReadOutput(probe.stdout)
    assertEq(parsed.ok, true, 'parseReadOutput 接受脚本输出')
    assertEq(parsed.records.length, 4, '解析出 4 条白名单记录')
    const agg = aggregateSessionUsage(parsed.records, { startMs: windowStart, endMs: windowEnd, bucket: 'hour' })
    assertDeepEq(
      agg.segmentsByPlugin,
      sorted(['character', 'host', 'unknown', 'work']),
      'plugin 维度：character/host/unknown/work 全可见'
    )
    assertEq(agg.totals.callCount, 4, '4 次真实调用（零用量注入消息不计）')
    assertEq(agg.totals.totalTokens, 36, 'token 合计 = 18 + 10 + 5 + 3')
    assertEq(agg.totals.sessionCount, 4, '4 个不同会话')

    // 客户端端到端：dataDir 指向 fixture，run 注入成真 spawn 同一个只读脚本
    const client = createSessionUsageClient({
      dataDir: () => fixtureRoot,
      nodePath: () => process.execPath,
      run: async (command, args, options) => {
        const res = spawnSync(command, args, { encoding: 'utf8', timeout: options.timeoutMs, windowsHide: true })
        return { code: res.status ?? -1, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
      },
      retryCount: 0,
      now: () => CLOCK
    })
    const fromFixture = await client.summary({ startMs: windowStart, endMs: windowEnd })
    assertEq(fromFixture.ok, true, 'client 真跑 fixture 成功（不 spawn 假输出）')
    assertEq(fromFixture.records.length, 4, 'client 读到 4 条真实记录')
    assertEq(
      fromFixture.records.find((rec) => rec.sessionId === 's-json').model,
      'model-a',
      'client 记录的模型来自 message.model'
    )
    assertEq(fromFixture.fetchedAt, CLOCK, 'fetchedAt 取注入时钟')
    return '真数据源 json/zstd/模型/零用量 ✓'
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

// ── Z2 坏库语义：库能打开但查询必失败 → scanned=0 + failures=1 → READ_FAILED（不是 ok 空数据/NO_AGENT_DB） ──
// 为什么要有：scanned 若按「成功打开」计数（P2-a 修复前），坏库会被当成「有库但没数据」→ ok:true 空图表；
// 修复后只有「打开 + 查询都成功」才算 scanned，全部失败必须回 READ_FAILED。
await r.check('Z2', '坏库语义：库能打开但查询失败 → scanned=0/failures=1 → client 回 READ_FAILED 而非空数据', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const brokenRoot = mkdtempSync(join(tmpDir, 'session-usage-fixture-broken-'))
  const brokenConfigDir = join(brokenRoot, 'config', '.openclaw')
  const brokenAgentDir = join(brokenConfigDir, 'agents', 'broken', 'agent')
  mkdirSync(brokenAgentDir, { recursive: true })
  const brokenDbPath = join(brokenAgentDir, 'openclaw-agent.sqlite')
  const at = Date.now() - 3_600_000
  const windowStart = at - HOUR_MS
  const windowEnd = at + HOUR_MS

  // 能打开的合法 SQLite 库，但没有 transcript_events/session_windows 表 → prepare() 必抛
  const brokenDb = new DatabaseSync(brokenDbPath)
  try {
    brokenDb.exec('CREATE TABLE unrelated (id INTEGER);')
  } finally {
    brokenDb.close()
  }

  try {
    const probe = spawnSync(
      process.execPath,
      ['-e', SESSION_USAGE_READ_SCRIPT, brokenConfigDir, String(windowStart), String(windowEnd)],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true }
    )
    assertEq(probe.status, 0, `坏库也应输出结构化 JSON 而非子进程崩溃（stderr: ${String(probe.stderr || '').slice(0, 200)}）`)
    const payload = JSON.parse(String(probe.stdout || '').trim())
    assertEq(payload.scanned, 0, 'scanned=0：打开成功但查询失败的库不算「成功完成查询」')
    assertEq(payload.failures.length, 1, 'failures=1：坏库记一条失败')
    assertEq(payload.failures[0].agent, 'broken', '失败记录带 agent 名')
    assert(String(payload.failures[0].message).length > 0, '失败记录带可读 message')
    assertEq(payload.rows.length, 0, '坏库没有 usable rows')

    // parseReadOutput 层：脚本输出本身是合法 JSON（scanned=0 + failures 非空），失败判定在取数层
    const parsed = parseReadOutput(probe.stdout)
    assertEq(parsed.ok, true, '脚本输出结构合法（结构化失败靠 scanned/failures 表达）')
    assertEq(parsed.scanned, 0, '解析层 scanned=0')
    assertEq(parsed.failures.length, 1, '解析层保留 failures')

    // client 端到端：真 spawn 同一脚本 → 必须 READ_FAILED，不能吞成 ok 空数据或 NO_AGENT_DB
    const client = createSessionUsageClient({
      dataDir: () => brokenRoot,
      nodePath: () => process.execPath,
      run: async (command, args, options) => {
        const res = spawnSync(command, args, { encoding: 'utf8', timeout: options.timeoutMs, windowsHide: true })
        return { code: res.status ?? -1, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
      },
      retryCount: 0,
      now: () => CLOCK
    })
    const res = await client.summary({ startMs: windowStart, endMs: windowEnd })
    assertEq(res.ok, false, '坏库不能被当成「今天没用量」的成功空数据')
    assertEq(res.code, 'READ_FAILED', '全部库查询失败 → READ_FAILED')
    assertEq(res.stale, null, '无旧缓存 stale=null')
    assert(!('records' in res), '失败结果不带 records')
    assert(String(res.message).includes('全部 1 个 agent 库读取失败'), '错误信息可读（全部 N 个 agent 库读取失败）')
    return '坏库→READ_FAILED（scanned=0/failures=1）✓'
  } finally {
    rmSync(brokenRoot, { recursive: true, force: true })
  }
})

// ── 取数客户端：注入 run()，不 spawn 真 Node、不读本机库 ──
function fakeRunner(queue) {
  const calls = []
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      if (queue.length === 0) throw new Error('runner queue empty')
      return queue.shift()
    }
  }
}

function readPayload(rows, extra = {}) {
  return {
    code: 0,
    stdout: JSON.stringify({ scanned: 1, rows, failures: [], ...extra }),
    stderr: ''
  }
}

const DATA_DIR = join(__dirname, '.tmp', 'session-usage-data')
const FAKE_NODE = 'C:/runtime/node.exe'
const CLIENT_WINDOW = { startMs: DAY_START, endMs: CLOCK }

function makeClient(queue, config = {}) {
  const runner = fakeRunner(queue)
  const client = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: runner.run,
    timeoutMs: 5000,
    // 默认关重试：各用例自己精确控制 run 次数；重试行为不属本套件契约
    retryCount: 0,
    retryDelayMs: 0,
    now: () => CLOCK,
    ...config
  })
  return { client, runner }
}

function rawRow(partial = {}) {
  return {
    at: partial.at ?? BASE,
    agentId: partial.agentId ?? 'main',
    sessionId: partial.sessionId ?? 'session-1',
    sessionKey: partial.sessionKey ?? REAL_KEYS.workQa,
    displayName: partial.displayName ?? null,
    model: partial.model ?? 'model-a',
    inputTokens: partial.inputTokens ?? 10,
    outputTokens: partial.outputTokens ?? 5,
    cacheReadTokens: partial.cacheReadTokens ?? 2
  }
}

// ── C1 run 参数：只读脚本 + 窗口毫秒；缓存命中不重复 run ──
await r.check('C1', 'client：run 收到只读脚本/配置目录/窗口毫秒；缓存命中不再 run', async () => {
  const { client, runner } = makeClient([readPayload([rawRow()])])
  const first = await client.summary(CLIENT_WINDOW)
  assertEq(first.ok, true, '首次取数成功')
  assertEq(first.stale, false, '首次非 stale')
  assertEq(first.fetchedAt, CLOCK, 'fetchedAt 取注入时钟')
  assertEq(first.records.length, 1, '归一化 1 条')
  assertEq(first.records[0].inputTokens, 10, '白名单字段归一')

  assertEq(runner.calls.length, 1, '只 run 1 次')
  const call = runner.calls[0]
  assertEq(call.command, FAKE_NODE, 'run 的 command 是注入的 Node 路径')
  assertEq(call.args.length, 5, 'args = [-e, 脚本, 配置目录, startMs, endMs]')
  assertEq(call.args[0], '-e', '用 -e 传只读脚本')
  const script = String(call.args[1])
  assertEq(script, SESSION_USAGE_READ_SCRIPT, 'run 的脚本就是导出的真源码常量（脚本改了不会被假 stdout 绕过）')
  assert(typeof SESSION_USAGE_READ_SCRIPT === 'string' && SESSION_USAGE_READ_SCRIPT.length > 1000, 'SESSION_USAGE_READ_SCRIPT 已导出且非空')
  assert(script.includes('readOnly: true'), '脚本以 readOnly 打开 agent 库（不写网关库）')
  assert(script.includes('node:sqlite'), '脚本用 node:sqlite 读本地 agent 库')
  assert(script.includes('openclaw-agent.sqlite'), '脚本只打开 openclaw-agent.sqlite')
  assert(script.includes('transcript_events'), '脚本读 transcript_events')
  assert(script.includes('message.usage'), '脚本只取 message.usage')
  assert(!call.args.includes('sessions') && !call.args.includes('list'), '不再 spawn sessions list CLI')
  assertEq(call.args[2], join(DATA_DIR, 'config', '.openclaw'), '配置目录 = dataDir/config/.openclaw')
  assertEq(call.args[3], String(CLIENT_WINDOW.startMs), '窗口起点毫秒透传')
  assertEq(call.args[4], String(CLIENT_WINDOW.endMs), '窗口终点毫秒透传')
  assertEq(call.options.timeoutMs, 5000, '读取超时透传')

  const second = await client.summary(CLIENT_WINDOW)
  assertEq(second.ok, true, '第二次成功')
  assertEq(second.fetchedAt, CLOCK, '缓存 fetchedAt 不变')
  assertEq(runner.calls.length, 1, '缓存命中：仍只 run 1 次')
  return 'run 参数/缓存命中 ✓'
})

// ── C2 maxAgeMs：小于/大于默认、0、24h 上限 ──
await r.check('C2', '缓存有效期：默认 30 分钟；maxAgeMs 可缩小/放大，且被 24h 上限夹住', async () => {
  // 默认 30 分钟：29 分钟命中、31 分钟过期
  let clock = CLOCK
  const def = makeClient([readPayload([rawRow()]), readPayload([rawRow({ inputTokens: 20 })])], {
    now: () => clock
  })
  await def.client.summary(CLIENT_WINDOW)
  clock = CLOCK + 29 * 60_000
  await def.client.summary(CLIENT_WINDOW)
  assertEq(def.runner.calls.length, 1, '默认 TTL 内（29min）命中缓存')
  clock = CLOCK + 31 * 60_000
  const expired = await def.client.summary(CLIENT_WINDOW)
  assertEq(def.runner.calls.length, 2, '超过默认 30 分钟重新 run')
  assertEq(expired.ok && expired.records[0].inputTokens, 20, '拿到新数据')

  // maxAgeMs 小于默认：2 分钟时就过期
  clock = CLOCK
  const small = makeClient([readPayload([rawRow()]), readPayload([rawRow({ inputTokens: 30 })])], {
    now: () => clock
  })
  await small.client.summary(CLIENT_WINDOW)
  clock = CLOCK + 2 * 60_000
  const smallRes = await small.client.summary({ ...CLIENT_WINDOW, maxAgeMs: 60_000 })
  assertEq(small.runner.calls.length, 2, 'maxAgeMs=1min 让 2 分钟前的缓存失效')
  assertEq(smallRes.ok && smallRes.records[0].inputTokens, 30, 'maxAgeMs 缩小时取到新数据')

  // maxAgeMs 大于默认：40 分钟时仍命中
  clock = CLOCK
  const large = makeClient([readPayload([rawRow()]), readPayload([rawRow({ inputTokens: 40 })])], {
    now: () => clock
  })
  await large.client.summary(CLIENT_WINDOW)
  clock = CLOCK + 40 * 60_000
  await large.client.summary({ ...CLIENT_WINDOW, maxAgeMs: 60 * 60_000 })
  assertEq(large.runner.calls.length, 1, 'maxAgeMs=1h 让 40 分钟前的缓存仍命中')

  // 24h 上限：请求 48h 也只能吃到 24h
  clock = CLOCK
  const capped = makeClient([readPayload([rawRow()]), readPayload([rawRow({ inputTokens: 50 })])], {
    now: () => clock
  })
  await capped.client.summary(CLIENT_WINDOW)
  clock = CLOCK + 25 * 60 * 60_000
  await capped.client.summary({ ...CLIENT_WINDOW, maxAgeMs: 48 * 60 * 60_000 })
  assertEq(capped.runner.calls.length, 2, 'maxAgeMs 被 24h 上限夹住，25h 前的缓存已过期')

  // maxAgeMs=0：同一毫秒命中，过 1ms 即失效（允许「始终取新」）
  clock = CLOCK
  const zero = makeClient([readPayload([rawRow()]), readPayload([rawRow({ inputTokens: 60 })])], {
    now: () => clock
  })
  await zero.client.summary(CLIENT_WINDOW)
  await zero.client.summary({ ...CLIENT_WINDOW, maxAgeMs: 0 })
  assertEq(zero.runner.calls.length, 1, 'maxAgeMs=0 且未推进时钟：命中')
  clock = CLOCK + 1
  await zero.client.summary({ ...CLIENT_WINDOW, maxAgeMs: 0 })
  assertEq(zero.runner.calls.length, 2, 'maxAgeMs=0 推进 1ms 即失效')
  return '默认 TTL/maxAgeMs/24h 上限 ✓'
})

// ── C3 refresh 强制重取（忽略任意缓存） ──
await r.check('C3', 'refresh=true 强制重新 run（即使缓存新鲜、maxAgeMs 很大）', async () => {
  const { client, runner } = makeClient([
    readPayload([rawRow({ inputTokens: 11 })]),
    readPayload([rawRow({ inputTokens: 22 })])
  ])
  await client.summary(CLIENT_WINDOW)
  await client.summary({ ...CLIENT_WINDOW, maxAgeMs: 24 * 60 * 60_000 })
  assertEq(runner.calls.length, 1, '新鲜缓存命中')
  const refreshed = await client.summary({ ...CLIENT_WINDOW, refresh: true })
  assertEq(runner.calls.length, 2, 'refresh 强制 run')
  assertEq(refreshed.ok, true, 'refresh 成功')
  assertEq(refreshed.records[0].inputTokens, 22, '拿到刷新后的数据')
  assertEq(refreshed.stale, false, 'refresh 成功非 stale')
  return 'refresh 强制刷新 ✓'
})

// ── C4 单飞：同窗口并发只 run 1 次；不同窗口各自独立 ──
await r.check('C4', '单飞：同窗口并发 summary 只 run 1 次；不同窗口互不复用', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const calls = []
  const client = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: async () => {
      calls.push('run')
      await gate
      return readPayload([rawRow()])
    },
    retryCount: 0,
    now: () => CLOCK
  })
  const pending = [client.summary(CLIENT_WINDOW), client.summary(CLIENT_WINDOW), client.summary(CLIENT_WINDOW)]
  assertEq(calls.length, 1, '并发在途时只触发 1 次 run（单飞）')
  release()
  const results = await Promise.all(pending)
  assertEq(calls.length, 1, '3 个并发全程只 1 次 run')
  assertEq(results.filter((res) => res.ok).length, 3, '三个调用都拿到结果')

  // 不同窗口：各自独立 run（缓存按窗口隔离）
  const otherWindow = { startMs: DAY_START - DAY_MS, endMs: CLOCK - DAY_MS }
  const multi = makeClient([readPayload([rawRow()]), readPayload([rawRow()])])
  const [a, b] = await Promise.all([multi.client.summary(CLIENT_WINDOW), multi.client.summary(otherWindow)])
  assert(a.ok && b.ok, '两个窗口都成功')
  assertEq(multi.runner.calls.length, 2, '不同窗口各自 run（不跨窗口复用）')
  return '单飞/窗口隔离 ✓'
})

// ── C5 失败无缓存：回失败信封（READ_TIMEOUT/READ_FAILED/PARSE_FAILED/NO_AGENT_DB） ──
await r.check('C5', '失败无缓存：超时/启动失败/非零退出/坏输出/无 agent 库 → 失败信封', async () => {
  const cases = [
    [{ code: -1, stdout: '', stderr: '' }, 'READ_TIMEOUT', '超时（killed）'],
    [{ code: -2, stdout: '', stderr: '' }, 'READ_FAILED', '无法启动读取脚本'],
    [
      { code: 1, stdout: JSON.stringify({ scanned: 1, rows: [rawRow()], failures: [] }), stderr: '' },
      'READ_FAILED',
      '非零退出码即使 stdout 带合法 JSON 也不算成功'
    ],
    [{ code: 0, stdout: 'garbage', stderr: '' }, 'PARSE_FAILED', '坏 JSON'],
    [{ code: 0, stdout: '', stderr: '' }, 'PARSE_FAILED', '空输出'],
    [{ code: 0, stdout: JSON.stringify({ scanned: 0, rows: [], failures: [] }), stderr: '' }, 'NO_AGENT_DB', '一个 agent 库都没有'],
    [{ code: 0, stdout: JSON.stringify({ error: 'db busy' }), stderr: '' }, 'READ_FAILED', '脚本顶层 error']
  ]
  for (const [payload, expectedCode, label] of cases) {
    const { client } = makeClient([payload])
    const res = await client.summary(CLIENT_WINDOW)
    assertEq(res.ok, false, `${label}：必须失败`)
    assertEq(res.code, expectedCode, `${label}：code`)
    assertEq(res.stale, null, `${label}：无旧缓存 stale=null`)
    assert(!('records' in res), `${label}：失败结果不带 records`)
  }
  return '失败信封 7 种 ✓'
})

// ── C6 失败有旧缓存：回落 stale（继续显示上次数据） ──
await r.check('C6', '失败有旧缓存：回 stale 数据，fetchedAt 保持上次成功时刻', async () => {
  let clock = CLOCK
  const runner = fakeRunner([readPayload([rawRow({ inputTokens: 7 })]), { code: -1, stdout: '', stderr: '' }])
  const client = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: runner.run,
    retryCount: 0,
    now: () => clock
  })
  const ok1 = await client.summary(CLIENT_WINDOW)
  assertEq(ok1.ok, true, '首次成功建缓存')
  clock = CLOCK + 31 * 60_000 // 越过默认 TTL，下一次必须重新 run
  const stale = await client.summary(CLIENT_WINDOW)
  assertEq(runner.calls.length, 2, '过期后确实重新 run')
  assertEq(stale.ok, true, '失败回落仍 ok')
  assertEq(stale.stale, true, '标记 stale')
  assertEq(stale.records[0].inputTokens, 7, '回落的是旧缓存数据')
  assertEq(stale.fetchedAt, CLOCK, 'fetchedAt 是上次成功时刻')
  return '失败 stale 回落 ✓'
})

// ── C7 部分 agent 库失败不影响整体 ok ──
await r.check('C7', '部分 agent failures：scanned>0 时仍 ok，已读到的记录保留', async () => {
  const payload = readPayload([rawRow()], {
    scanned: 2,
    failures: [{ agent: 'broken-agent', message: 'database is locked' }]
  })
  const { client, runner } = makeClient([payload])
  const res = await client.summary(CLIENT_WINDOW)
  assertEq(runner.calls.length, 1, '只 run 1 次')
  assertEq(res.ok, true, '部分库失败不影响整体成功')
  assertEq(res.records.length, 1, '已读到的记录保留')
  assertEq(res.stale, false, '非 stale')
  return '部分 agent 失败容错 ✓'
})

// ── C8 常量：缓存 30 分钟/上限 24h/读取超时 30s/最大 30 天 + 默认超时透传 ──
await r.check('C8', '常量：默认缓存 30min、上限 24h、读取超时 30s、最大 30 天；默认超时透传给 run', async () => {
  assertEq(SESSION_USAGE_CACHE_TTL_MS, 30 * 60 * 1000, '默认缓存 30 分钟')
  assertEq(SESSION_USAGE_MAX_CACHE_TTL_MS, 24 * 60 * 60 * 1000, 'maxAgeMs 上限 24h')
  assertEq(SESSION_USAGE_READ_TIMEOUT_MS, 30_000, '读取超时 30s')
  assertEq(SESSION_USAGE_MAX_DAYS, 30, '最大窗口 30 天')
  assertEq(SESSION_USAGE_DEFAULT_DAYS, 7, '默认窗口 7 天')
  assertEq(NO_MODEL_SEGMENT, '__no_model__', '未知模型占位段')

  const runner = fakeRunner([readPayload([rawRow()])])
  const client = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: runner.run,
    retryCount: 0,
    now: () => CLOCK
  })
  await client.summary(CLIENT_WINDOW)
  assertEq(runner.calls[0].options.timeoutMs, SESSION_USAGE_READ_TIMEOUT_MS, '未显式配置时用默认 30s 超时')
  return '常量/默认超时 ✓'
})

// ── C9 days 风格 cacheKey：endMs=now 推进不失效、超 TTL 重取、失败回 stale ──
await r.check('C9', 'days 风格 cacheKey：endMs 推进不失效、超 TTL 重取、失败回 stale 而非失败信封', async () => {
  let clock = CLOCK
  const runner = fakeRunner([
    readPayload([rawRow({ sessionId: 's1', inputTokens: 1 })]),
    readPayload([rawRow({ sessionId: 's2', inputTokens: 2 })]),
    { code: -1, stdout: '', stderr: '' }
  ])
  const client = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: runner.run,
    retryCount: 0,
    now: () => clock
  })
  const key = 'days:7:2026-12-01'
  const first = await client.summary({ startMs: DAY_START, endMs: CLOCK, cacheKey: key })
  assertEq(first.ok && first.records[0].inputTokens, 1, '首次取数成功')
  assertEq(first.fetchedAt, CLOCK, '首次 fetchedAt=CLOCK')

  // 「最近 N 天」每次请求 endMs=now 都不同：显式 cacheKey 必须让它仍命中缓存
  clock = CLOCK + 60_000
  const hit = await client.summary({ startMs: DAY_START, endMs: clock, cacheKey: key })
  assertEq(runner.calls.length, 1, 'endMs 推进 60s 仍命中缓存（不重复 run）')
  assertEq(hit.ok, true, '命中返回成功')
  assertEq(hit.stale, false, '命中非 stale')
  assertEq(hit.fetchedAt, CLOCK, '命中 fetchedAt 保持上次成功时刻')

  // 超过默认 TTL：同 key 重新取数
  clock = CLOCK + 31 * 60_000
  const refreshed = await client.summary({ startMs: DAY_START, endMs: clock, cacheKey: key })
  assertEq(runner.calls.length, 2, '超过默认 30 分钟重新 run')
  assertEq(refreshed.records[0].inputTokens, 2, '拿到重取后的数据')

  // 再次过期后读取失败：同 cacheKey 有旧缓存 → stale 回落，不是失败信封
  clock = CLOCK + 62 * 60_000
  const stale = await client.summary({ startMs: DAY_START, endMs: clock, cacheKey: key })
  assertEq(runner.calls.length, 3, '过期后确实再 run 1 次')
  assertEq(stale.ok, true, '失败回 stale 而不是失败信封')
  assertEq(stale.stale, true, '标记 stale')
  assertEq(stale.records[0].inputTokens, 2, '回落上一次成功数据')
  assertEq(stale.fetchedAt, CLOCK + 31 * 60_000, 'fetchedAt 是上一次成功时刻')
  return 'days cacheKey/推进/失效/stale ✓'
})

// ── C10 重试策略：有缓存失败不重试（直接 stale）；无缓存才按 retryCount 重试 ──
await r.check('C10', '重试策略：有缓存失败不重试（直接 stale）；无缓存才按 retryCount 重试', async () => {
  // 有缓存 + retryCount=1：过期后第一次失败即 stale，不再重试（重试只会让用户多等）
  let clock = CLOCK
  const cachedRunner = fakeRunner([readPayload([rawRow({ inputTokens: 9 })]), { code: -1, stdout: '', stderr: '' }])
  const cachedClient = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: cachedRunner.run,
    retryCount: 1,
    retryDelayMs: 0,
    now: () => clock
  })
  await cachedClient.summary(CLIENT_WINDOW)
  clock = CLOCK + 31 * 60_000
  const stale = await cachedClient.summary(CLIENT_WINDOW)
  assertEq(cachedRunner.calls.length, 2, '有缓存时只 run 2 次（首次成功 + 1 次失败，不重试）')
  assertEq(stale.ok, true, '有缓存失败回 stale')
  assertEq(stale.stale, true, 'stale=true')

  // 无缓存 + retryCount=1：第一次失败后重试一次成功
  const retryRunner = fakeRunner([
    { code: -1, stdout: '', stderr: '' },
    readPayload([rawRow({ inputTokens: 11 })])
  ])
  const retryClient = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: retryRunner.run,
    retryCount: 1,
    retryDelayMs: 0,
    now: () => CLOCK
  })
  const recovered = await retryClient.summary(CLIENT_WINDOW)
  assertEq(retryRunner.calls.length, 2, '无缓存失败重试 1 次，共 run 2 次')
  assertEq(recovered.ok, true, '重试后成功')
  assertEq(recovered.records[0].inputTokens, 11, '拿到重试成功的数据')

  // 无缓存 + retryCount=2：全部失败 → run 3 次后回失败信封（保留最后一次 code）
  const failRunner = fakeRunner([
    { code: -1, stdout: '', stderr: '' },
    { code: -1, stdout: '', stderr: '' },
    { code: -1, stdout: '', stderr: '' }
  ])
  const failClient = createSessionUsageClient({
    dataDir: () => DATA_DIR,
    nodePath: () => FAKE_NODE,
    run: failRunner.run,
    retryCount: 2,
    retryDelayMs: 0,
    now: () => CLOCK
  })
  const failed = await failClient.summary(CLIENT_WINDOW)
  assertEq(failRunner.calls.length, 3, '无缓存按 1+retryCount 次尝试')
  assertEq(failed.ok, false, '全部失败回失败信封')
  assertEq(failed.code, 'READ_TIMEOUT', '保留最后一次失败的 code')
  return '重试策略 ✓'
})

// ── C11 scanned 语义：全部库打开失败→READ_FAILED；一个库都没有→NO_AGENT_DB；部分失败仍 ok ──
await r.check('C11', 'scanned 语义：全部库打开失败→READ_FAILED；一个库都没有→NO_AGENT_DB；部分失败仍 ok', async () => {
  // scanned=0 + failures：所有库都打不开（坏库/权限）——不能当「今天没用量」
  const allFailed = makeClient([
    {
      code: 0,
      stdout: JSON.stringify({ scanned: 0, rows: [], failures: [{ agent: 'main', message: 'file is not a database' }] }),
      stderr: ''
    }
  ])
  const failedRes = await allFailed.client.summary(CLIENT_WINDOW)
  assertEq(failedRes.ok, false, '全部库打开失败 → 失败信封')
  assertEq(failedRes.code, 'READ_FAILED', '全部库打开失败 → READ_FAILED')
  assert(String(failedRes.message).includes('1 个 agent 库'), '错误信息说明打开失败的库数')

  // scanned=0 且无 failures：一个库都不存在 → NO_AGENT_DB
  const noDb = makeClient([{ code: 0, stdout: JSON.stringify({ scanned: 0, rows: [], failures: [] }), stderr: '' }])
  assertEq((await noDb.client.summary(CLIENT_WINDOW)).code, 'NO_AGENT_DB', '一个库都没有 → NO_AGENT_DB')

  // scanned>0 + 部分 failures：打开成功的库数据照常返回（failures 只告警）
  const partial = makeClient([readPayload([rawRow()], { scanned: 3, failures: [{ agent: 'broken', message: 'db locked' }] })])
  const partialRes = await partial.client.summary(CLIENT_WINDOW)
  assertEq(partialRes.ok, true, '部分库失败仍 ok')
  assertEq(partialRes.records.length, 1, '成功库的数据保留')
  return 'scanned 语义 ✓'
})

// ── C12 cacheState：{ entries: [{ key, fetchedAt, records }] }，只读不取数 ──
await r.check('C12', 'cacheState：返回 { entries: [{ key, fetchedAt, records }] }，只读不触发取数', async () => {
  const { client, runner } = makeClient([readPayload([rawRow({ inputTokens: 1 }), rawRow({ sessionId: 's2', inputTokens: 2 })])])
  assertDeepEq(client.cacheState(), { entries: [] }, '初始缓存为空')
  await client.summary(CLIENT_WINDOW)
  assertEq(runner.calls.length, 1, '取数 1 次')
  const state = client.cacheState()
  assertEq(runner.calls.length, 1, 'cacheState 不触发取数')
  assertEq(Array.isArray(state.entries), true, 'entries 是数组')
  assertEq(state.entries.length, 1, '1 个窗口缓存')
  const entry = state.entries[0]
  assertEq(entry.key, `${CLIENT_WINDOW.startMs}:${CLIENT_WINDOW.endMs}`, '默认缓存键 = startMs:endMs')
  assertEq(entry.fetchedAt, CLOCK, 'fetchedAt 透出')
  assertEq(entry.records, 2, 'records 为缓存条数')

  // 显式 cacheKey 优先：days 风格键原样成为缓存键
  const keyed = makeClient([readPayload([rawRow()])])
  await keyed.client.summary({ ...CLIENT_WINDOW, cacheKey: 'days:7:2026-12-01' })
  assertEq(keyed.client.cacheState().entries[0].key, 'days:7:2026-12-01', '显式 cacheKey 作为缓存键')
  return 'cacheState 形状/只读 ✓'
})

// ── I1 resolveSummaryWindow：days 默认 7、1..30、自定义 ≤30 天、未来点/单边拒绝 ──
await r.check('I1', 'resolveSummaryWindow：默认 7 天、days 1..30、自定义 ≤30 天、未来点/单边拒绝', () => {
  assertEq(resolveSummaryWindow({ days: 7 }, CLOCK).days, 7, 'days=7')
  assertEq(resolveSummaryWindow({ days: 7 }, CLOCK).kind, 'days', 'days 路径 kind=days')
  const defaulted = resolveSummaryWindow({}, CLOCK)
  assertEq(defaulted.ok, true, '缺省 days 合法')
  assertEq(defaulted.days, 7, '缺省 days=7')
  assertEq(defaulted.kind, 'days', '缺省也走 days 路径')
  assertEq(resolveSummaryWindow({ days: null }, CLOCK).days, 7, 'days=null 按缺省 7')
  assertEq(new Date(resolveSummaryWindow({}, CLOCK).startMs).getHours(), 0, '默认窗口起点是本地 0 点')
  assertEq(resolveSummaryWindow({ days: 1 }, CLOCK).days, 1, 'days=1')
  assertEq(resolveSummaryWindow({ days: 30 }, CLOCK).days, 30, 'days=30 允许')
  assertEq(resolveSummaryWindow({ days: 0 }, CLOCK).ok, false, 'days=0 拒绝')
  assertEq(resolveSummaryWindow({ days: 31 }, CLOCK).ok, false, 'days=31 拒绝')
  assertEq(resolveSummaryWindow({ days: -3 }, CLOCK).ok, false, 'days=-3 拒绝')
  assertEq(resolveSummaryWindow({ days: 'x' }, CLOCK).ok, false, '非数字 days 拒绝')

  const custom = resolveSummaryWindow({ startMs: CLOCK - 2 * DAY_MS, endMs: CLOCK }, CLOCK)
  assertEq(custom.ok, true, '自定义 3 天合法')
  assertEq(custom.days, 3, '自定义 3 天（含首尾）')
  assertEq(custom.kind, 'custom', '自定义区间 kind=custom')
  assert(custom.startMs <= custom.endMs, '窗口起点 ≤ 终点')

  const maxRange = resolveSummaryWindow({ startMs: CLOCK - 29 * DAY_MS, endMs: CLOCK }, CLOCK)
  assertEq(maxRange.ok, true, '自定义恰好 30 天允许')
  assertEq(maxRange.days, 30, '边界 30 天')
  const tooLong = resolveSummaryWindow({ startMs: CLOCK - 30 * DAY_MS, endMs: CLOCK }, CLOCK)
  assertEq(tooLong.ok, false, '自定义 31 天拒绝')

  assertEq(resolveSummaryWindow({ startMs: CLOCK - DAY_MS }, CLOCK).ok, false, '只给 startMs 拒绝')
  assertEq(resolveSummaryWindow({ endMs: CLOCK }, CLOCK).ok, false, '只给 endMs 拒绝')
  assertEq(resolveSummaryWindow({ startMs: null, endMs: CLOCK }, CLOCK).ok, false, 'null/单边拒绝')
  assertEq(resolveSummaryWindow({ startMs: CLOCK, endMs: CLOCK + DAY_MS }, CLOCK).ok, false, '未来 endMs 拒绝')
  assertEq(resolveSummaryWindow({ startMs: CLOCK + 1000, endMs: CLOCK + 2000 }, CLOCK).ok, false, '未来窗口拒绝')
  const swapped = resolveSummaryWindow({ startMs: CLOCK, endMs: CLOCK - 2 * DAY_MS }, CLOCK)
  assertEq(swapped.ok, true, '起止颠倒按 min/max 归一')
  assert(swapped.startMs <= swapped.endMs, '归一后起点 ≤ 终点')
  return '窗口校验 ✓'
})

// ── I2 resolveBucketKind：同日 hour、跨日 day、显式跨日 hour 回落 day ──
await r.check('I2', 'resolveBucketKind：同日 hour、跨日 day、显式跨日 hour 回落 day', () => {
  const sameDayStart = local(2026, 11, 3, 0, 0)
  const sameDayEnd = local(2026, 11, 3, 12, 0)
  const crossStart = local(2026, 11, 2, 22, 0)
  const crossEnd = local(2026, 11, 3, 2, 0)
  assertEq(resolveBucketKind(undefined, sameDayStart, sameDayEnd), 'hour', '缺省：同一自然日 → hour')
  assertEq(resolveBucketKind('hour', sameDayStart, sameDayEnd), 'hour', '显式 hour（同日）')
  assertEq(resolveBucketKind('day', sameDayStart, sameDayEnd), 'day', '显式 day（同日）')
  assertEq(resolveBucketKind(undefined, crossStart, crossEnd), 'day', '缺省：跨日 → day')
  assertEq(resolveBucketKind('day', crossStart, crossEnd), 'day', '显式 day（跨日）')
  assertEq(resolveBucketKind('hour', crossStart, crossEnd), 'day', '显式 hour 跨日回落 day（不出 48+ 根柱）')
  assertEq(resolveBucketKind('banana', sameDayStart, sameDayEnd), 'hour', '非法值按同日推导')
  assertEq(resolveBucketKind('banana', crossStart, crossEnd), 'day', '非法值按跨日推导')
  return '分桶推导 ✓'
})

// ── I3 端到端信封 + maxAgeMs/refresh 透传 + 无 groupBy ──
await r.check('I3', 'IPC 端到端：信封/窗口/双维度；maxAgeMs/refresh 透传；不再有 groupBy', async () => {
  const handlers = new Map()
  const captured = []
  const records = [
    usageRecord({ sessionId: 's1', at: BASE, sessionKey: REAL_KEYS.workQa, model: 'model-a' }),
    usageRecord({ sessionId: 's2', at: BASE, sessionKey: REAL_KEYS.feiyuMain, model: 'model-b' })
  ]
  const client = {
    summary: async (options) => {
      captured.push(options)
      return { ok: true, records, fetchedAt: CLOCK, stale: false }
    }
  }
  registerSessionUsageIpc({ handle: (channel, listener) => handlers.set(channel, listener) }, { client, now: () => CLOCK })
  assertEq(handlers.size, 1, '只注册 1 个通道')
  assert(handlers.has(SESSION_USAGE_CHANNELS.summary), '注册 usage:sessions:summary')
  assertEq(SESSION_USAGE_CHANNELS.summary, 'usage:sessions:summary', '通道名')

  const envelope = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1 })
  assertEq(envelope.ok, true, '成功信封')
  const data = envelope.data
  assertEq(data.bucket, 'hour', '单日窗口自动 hour 分桶')
  assertEq(data.window.days, 1, '回显窗口天数')
  assertEq(data.window.maxDays, 30, '回传 maxDays=30')
  assertEq(data.window.startMs, DAY_START, '窗口起点是今天本地 0 点')
  assertEq(data.window.endMs, CLOCK, '窗口终点是 now')
  assertEq(data.fetchedAt, CLOCK, 'fetchedAt 透传取数层')
  assertEq(data.stale, false, 'stale 透传')
  assertEq(data.totals.totalTokens, 34, '两条记录合计 17+17')
  assertEq(data.totals.sessionCount, 2, '会话数 2')
  assertDeepEq(data.segmentsByModel, sorted(['model-a', 'model-b']), 'model 维度')
  assertDeepEq(data.segmentsByPlugin, sorted(['character', 'work']), 'plugin 维度')
  assertEq(data.bucketKeys[data.bucketKeys.length - 1], localHourKey(CLOCK), '连续桶键覆盖到当前小时')
  assert(!Object.prototype.hasOwnProperty.call(data, 'groupBy'), '新契约不再有 groupBy 字段')
  // days 路径缓存键：days:<n>:<窗口起始本地日>（endMs=now 每次不同也能命中）
  assertEq(captured[0].cacheKey, `days:1:${localDateKey(DAY_START)}`, 'days 路径 cacheKey=days:<n>:<起始日>')

  // 透传：maxAgeMs / refresh
  captured.length = 0
  await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1, maxAgeMs: 120_000, refresh: true })
  assertEq(captured[0].maxAgeMs, 120_000, 'maxAgeMs 原样透传给取数层')
  assertEq(captured[0].refresh, true, 'refresh=true 原样透传')
  assertEq(captured[0].startMs, DAY_START, '透传窗口起点')
  assertEq(captured[0].endMs, CLOCK, '透传窗口终点')

  captured.length = 0
  await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1, maxAgeMs: -5, refresh: 'true' })
  assertEq(captured[0].maxAgeMs, undefined, '非法 maxAgeMs（负数）被归一为 undefined')
  assertEq(captured[0].refresh, false, 'refresh 非布尔 true 时按 false')

  // 自定义区间：cacheKey = startMs:endMs（精确窗口，不与 days 键混用）
  captured.length = 0
  const customStart = CLOCK - 2 * DAY_MS
  const customEnd = CLOCK - DAY_MS
  const customEnvelope = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { startMs: customStart, endMs: customEnd })
  assertEq(customEnvelope.ok, true, '自定义窗口成功')
  assertEq(captured[0].cacheKey, `${customStart}:${customEnd}`, '自定义 cacheKey=startMs:endMs')

  captured.length = 0
  const defaultWindow = await handlers.get(SESSION_USAGE_CHANNELS.summary)({})
  assertEq(defaultWindow.ok, true, '空 payload 用默认窗口')
  assertEq(defaultWindow.data.window.days, 7, '默认 7 天')
  assertEq(captured[0].maxAgeMs, undefined, '未传 maxAgeMs 时取数层默认')
  assertEq(
    captured[0].cacheKey,
    `days:7:${localDateKey(defaultWindow.data.window.startMs)}`,
    '默认 7 天也走 days 风格 cacheKey'
  )
  return '端到端信封/透传/cacheKey ✓'
})

// ── I4 非法参数 → VALIDATION_ERROR；取数失败映射 OPENCLAW_* ──
await r.check('I4', 'IPC 错误：非法 days 回 VALIDATION_ERROR（不取数）；失败码映射 OPENCLAW_TIMEOUT/NOT_READY', async () => {
  const handlers = new Map()
  const captured = []
  const okClient = {
    summary: async (options) => {
      captured.push(options)
      return { ok: true, records: [], fetchedAt: CLOCK, stale: false }
    }
  }
  registerSessionUsageIpc({ handle: (channel, listener) => handlers.set(channel, listener) }, { client: okClient, now: () => CLOCK })
  const invalid = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 99 })
  assertEq(invalid.ok, false, '越界 days 失败信封')
  assertEq(invalid.error.code, 'VALIDATION_ERROR', 'VALIDATION_ERROR')
  assertEq(captured.length, 0, '校验失败时不取数')
  const oneSide = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { startMs: CLOCK - DAY_MS })
  assertEq(oneSide.ok, false, '单边区间失败')
  assertEq(oneSide.error.code, 'VALIDATION_ERROR', '单边也是 VALIDATION_ERROR')

  const mappings = [
    ['READ_TIMEOUT', 'OPENCLAW_TIMEOUT'],
    ['READ_FAILED', 'OPENCLAW_NOT_READY'],
    ['PARSE_FAILED', 'OPENCLAW_NOT_READY'],
    ['NO_AGENT_DB', 'OPENCLAW_NOT_READY']
  ]
  for (const [failureCode, expectedCode] of mappings) {
    const h = new Map()
    const failClient = {
      summary: async () => ({ ok: false, code: failureCode, message: 'boom', stale: null })
    }
    registerSessionUsageIpc({ handle: (channel, listener) => h.set(channel, listener) }, { client: failClient, now: () => CLOCK })
    const envelope = await h.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1 })
    assertEq(envelope.ok, false, `${failureCode} → 失败信封`)
    assertEq(envelope.error.code, expectedCode, `${failureCode} 映射 ${expectedCode}`)
  }
  return '错误码映射 ✓'
})

// ── W1 接线源码断言：index 一行注册、startup 薄模块无 port/prewarm、preload 新参数 ──
await r.check('W1', '接线：index 一行注册；startup 薄模块无 port/prewarm；preload 暴露新参数', () => {
  const index = readFileSync(join(__dirname, '..', 'electron', 'main', 'index.ts'), 'utf8')
  assert(index.includes("from './startup/sessionUsage'"), 'index 引入薄接线模块')
  assert(/registerSessionUsage\(ipcMain,\s*configManager\)/.test(index), 'index 一行注册模型用量')
  assert(!index.includes('createSessionUsageClient'), 'client 创建下沉到薄模块，不堆在 index')

  const wiring = readFileSync(join(__dirname, '..', 'electron', 'main', 'startup', 'sessionUsage.ts'), 'utf8')
  assert(wiring.includes('createSessionUsageClient'), '薄模块创建 client')
  assert(wiring.includes('registerSessionUsageIpc'), '薄模块注册 IPC')
  assert(!wiring.includes("from 'electron'"), '薄模块不直接 import electron（ipcMain 注入，可纯 Node 测）')
  assert(!wiring.includes('getConfig'), '薄模块不再读 getConfig（数据源是本地 agent 库）')
  assert(!wiring.includes('OPENCLAW_GATEWAY_PORT'), '薄模块不再传网关端口')
  assert(!wiring.includes('prewarm'), '薄模块不再预热（预热链路已删）')
  assert(!wiring.includes('resolveSessionUsagePort'), '端口兜底函数已删')

  const preload = readFileSync(join(__dirname, '..', 'electron', 'preload', 'index.ts'), 'utf8')
  assert(preload.includes("'usage:sessions:summary'"), 'preload 暴露通道')
  assert(preload.includes('sessionsSummary'), 'preload 暴露 sessionsSummary 方法')
  assert(/maxAgeMs\?:\s*number/.test(preload), 'preload 参数含 maxAgeMs')
  assert(/refresh\?:\s*boolean/.test(preload), 'preload 参数含 refresh')
  assert(/bucket\?:\s*'hour'\s*\|\s*'day'/.test(preload), 'preload 参数含 bucket')
  assert(!/groupBy\?:\s*'model'\s*\|\s*'plugin'/.test(preload), 'preload 参数不再有 groupBy')
  assert(/window:\s*\{[^}]*startMs/.test(preload), 'preload 视图类型含 window')

  // 只读脚本内容（真源码常量）：zstd 压缩行 + 逐调用 message.model + 零用量过滤都要在
  const script = String(SESSION_USAGE_READ_SCRIPT || '')
  assert(script.length > 1000, 'SESSION_USAGE_READ_SCRIPT 非空且已导出')
  for (const token of [
    'event_zstd',
    'zstdDecompressSync',
    'message.model',
    "message_role = 'assistant'",
    'inputTokens + outputTokens + cacheReadTokens === 0',
    'readOnly: true',
    'openclaw-agent.sqlite',
    'transcript_events'
  ]) {
    assert(script.includes(token), `只读脚本缺关键片段「${token}」`)
  }
  assert(!script.includes('sessions list'), '只读脚本不再走 sessions list CLI')
  const svcSource = readFileSync(join(__dirname, '..', 'electron', 'main', 'services', 'sessionUsage.ts'), 'utf8')
  assert(svcSource.includes('export const SESSION_USAGE_READ_SCRIPT'), '脚本常量必须导出（验收可直接真跑）')
  return '接线 ✓'
})

// ── W2 startup 薄模块行为：fake config（无 getConfig/port）驱动唯一通道 ──
await r.check('W2', 'startup 薄模块：fake config 注册唯一通道；校验失败即时回 VALIDATION_ERROR；取数失败回 OPENCLAW_*', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const fakeConfig = {
    getDataDir: () => join(__dirname, '.tmp', 'session-usage-wiring-data'),
    // 故意给一个不存在的 Node 路径：取数层在 spawn 前就判定 READ_FAILED，不碰真环境
    getNodePath: () => join(__dirname, '.tmp', 'session-usage-wiring-missing-node.exe')
  }
  wiringMod.registerSessionUsage(fakeIpc, fakeConfig)
  assertEq(handlers.size, 1, '薄模块只注册 1 个通道')
  assert(handlers.has(SESSION_USAGE_CHANNELS.summary), '注册 usage:sessions:summary')
  assertEq(wiringMod.registerSessionUsage.length, 2, 'registerSessionUsage(ipc, config) 两个入参（无 port）')

  const invalid = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 0 })
  assertEq(invalid.ok, false, '非法 days 失败')
  assertEq(invalid.error.code, 'VALIDATION_ERROR', '非法 days → VALIDATION_ERROR')

  const res = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1 })
  assertEq(res.ok, false, '无读取环境时回失败信封（不抛宿主）')
  assert(['OPENCLAW_NOT_READY', 'OPENCLAW_TIMEOUT'].includes(res.error.code), '失败码是 OPENCLAW_* 之一')
  return '薄模块行为 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-session-usage.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
