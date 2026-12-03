// test/session-usage.accept.mjs —— PLAN-5.0-AI §3.4 Phase 2.5：会话用量观测
//
// 不打真网关（accept 不启动网关、零 npm 依赖）：用可注入 runner 锁 CLI 取数的缓存/单飞/降级，
// 用真实 session key（2026-12-03 本机 sessions list 样本摘出）锁分类，用固定 nowMs 锁按天聚合口径。
// 口径：会话累计（不重算 totalTokens）、按 updatedAt 归本地日、空 tokens 单列、不做 Images、范围 ≤30 天。

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson, __dirname } from './_lib.mjs'

const svcBundle = bundleEntry('electron/main/services/sessionUsage.ts', 'session-usage-svc.mjs')
const svcMod = await import(pathToFileURL(svcBundle).href)
const ipcMod = await import(
  pathToFileURL(bundleEntry('electron/main/ipc/host/sessionUsage.ts', 'session-usage-ipc.mjs')).href
)
const {
  classifySessionKey,
  normalizeSession,
  parseSessionsOutput,
  aggregateSessionUsage,
  localDateKey,
  createSessionUsageClient,
  SESSION_USAGE_MAX_DAYS,
  SESSION_USAGE_TIMEOUT_MS,
  SESSION_USAGE_CACHE_TTL_MS,
  NO_MODEL_SEGMENT
} = svcMod
const { registerSessionUsageIpc, SESSION_USAGE_CHANNELS, resolveSummaryWindow } = ipcMod

const r = new Recorder('PLAN-5.0-AI · Phase 2.5 会话用量观测')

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

// ── K1 真实 key 分类（2.5b：work/marketing/character/host/unknown） ──
await r.check('K1', '真实 key 逐一定性：character/host/work/marketing', () => {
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

// ── K3 normalizeSession：白名单字段 + 空 tokens 标记 + 非法值不伪造 0 ──
await r.check('K3', 'normalizeSession：字段白名单、tokensMissing、非法值/null 防御', () => {
  const rec = normalizeSession({
    key: REAL_KEYS.workQa,
    updatedAt: 1796265590255,
    inputTokens: 873,
    outputTokens: 12,
    totalTokens: 17269,
    model: 'ark-code-latest',
    agentId: 'main',
    secret: 'should-not-leak'
  })
  assertEq(rec.key, REAL_KEYS.workQa, 'key')
  assertEq(rec.totalTokens, 17269, 'totalTokens 原样（含缓存/上下文，不重算）')
  assertEq(rec.model, 'ark-code-latest', '真实模型名')
  assertEq(rec.kind, 'work', '顺带分类')
  assertEq(rec.tokensMissing, false, '有 total → 不缺失')
  assert(!('secret' in rec), '非白名单字段不外泄')

  // 真实空 tokens 会话：inputTokens 字段缺失、totalTokens=null
  const empty = normalizeSession({ key: REAL_KEYS.workQa, updatedAt: 1796265590255, model: 'ark-code-latest' })
  assertEq(empty.totalTokens, null, '缺失 total → null（不伪造 0）')
  assertEq(empty.inputTokens, null, '缺失 input → null')
  assertEq(empty.tokensMissing, true, '标记空 tokens')

  assertEq(normalizeSession(null), null, 'null → null')
  assertEq(normalizeSession({ updatedAt: 1 }), null, '无 key → null（丢弃）')
  const badTokens = normalizeSession({ key: 'x', totalTokens: -5, inputTokens: NaN, updatedAt: 1 })
  assertEq(badTokens.totalTokens, null, '负数 total → null')
  assertEq(badTokens.inputTokens, null, 'NaN input → null')
  assertEq(badTokens.tokensMissing, true, '非法 token 按缺失处理')
  const zero = normalizeSession({ key: 'x', totalTokens: 0, updatedAt: 1 })
  assertEq(zero.tokensMissing, false, '0 是合法值，不是缺失')
  return '白名单/空 tokens/非法值 ✓'
})

// ── K4 parseSessionsOutput：包装对象/裸数组/错误码 ──
await r.check('K4', 'parseSessionsOutput：{sessions} 包装、裸数组、错误码、坏 JSON', () => {
  const wrapped = parseSessionsOutput(JSON.stringify({ sessions: [{ key: 'a' }], totalCount: 1 }))
  assertEq(wrapped.ok, true, '包装对象')
  assertEq(wrapped.sessions.length, 1, '取 sessions 数组')
  const arr = parseSessionsOutput(JSON.stringify([{ key: 'a' }, { key: 'b' }]))
  assertEq(arr.ok && arr.sessions.length, 2, '裸数组')
  const bad = parseSessionsOutput('not-json')
  assertEq(bad.ok, false, '坏 JSON 失败')
  assertEq(bad.code, 'PARSE_FAILED', 'PARSE_FAILED')
  const empty = parseSessionsOutput('')
  assertEq(empty.code, 'PARSE_FAILED', '空输出')
  const missing = parseSessionsOutput(JSON.stringify({ ok: true }))
  assertEq(missing.code, 'PARSE_FAILED', '缺 sessions 数组')
  const refused = parseSessionsOutput(
    JSON.stringify({ ok: false, error: { message: 'Gateway not reachable (ECONNREFUSED)' } })
  )
  assertEq(refused.code, 'GATEWAY_UNREACHABLE', '网关不可达 code')
  const cliErr = parseSessionsOutput(JSON.stringify({ ok: false, error: { message: 'boom' } }))
  assertEq(cliErr.code, 'CLI_FAILED', '其它 CLI 错误')
  return '解析/错误码 ✓'
})

// ── K5 localDateKey：本地时区归日（非 UTC） ──
await r.check('K5', 'localDateKey 用本地时区，不用 toISOString（UTC）', () => {
  // 固定 UTC 瞬间 = 上海 2026-12-03 00:30（UTC 仍是 12-02），子进程显式 TZ=Asia/Shanghai。
  // 不能依赖 runner 默认时区：CI 是 UTC（本地日=UTC 日，无法区分两种实现），
  // 且 UTC 以西时区 getTimezoneOffset 为正、UTC 对照方向相反（America/New_York 会红）。
  const ts = Date.parse('2026-12-02T16:30:00Z')
  const code = `import(${JSON.stringify(pathToFileURL(svcBundle).href)}).then(m => {
    const d = new Date(${ts})
    console.log(JSON.stringify({ key: m.localDateKey(${ts}), iso: d.toISOString(), off: d.getTimezoneOffset() }))
  })`
  const probe = spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'Asia/Shanghai' },
    timeout: 15000,
    windowsHide: true
  })
  assertEq(probe.status, 0, `子进程应成功（stderr: ${String(probe.stderr || '').slice(0, 200)}）`)
  const out = JSON.parse(String(probe.stdout || '').trim().split(/\r?\n/).pop())
  assertEq(out.off, -480, '子进程应为 UTC+8')
  assertEq(out.key, '2026-12-03', '本地日 12-03')
  assert(out.iso.startsWith('2026-12-02'), '对照：UTC 确实是 12-02，证明不能用 toISOString')
  return '本地归日 ✓（子进程固定 TZ=Asia/Shanghai）'
})

// 固定锚点：2026-12-03 12:00 本地
const NOW = new Date(2026, 11, 3, 12, 0, 0).getTime()
const dayMs = 86_400_000
function atDaysAgo(n, hour = 9) {
  return new Date(2026, 11, 3 - n, hour, 0, 0).getTime()
}
function rec(partial) {
  return normalizeSession({
    key: partial.key ?? REAL_KEYS.workQa,
    updatedAt: partial.updatedAt ?? NOW,
    inputTokens: partial.inputTokens ?? 10,
    outputTokens: partial.outputTokens ?? 5,
    totalTokens: partial.totalTokens ?? 100,
    model: partial.model ?? 'model-a',
    agentId: partial.agentId ?? 'main'
  })
}

// ── A1 聚合：归日 + 按模型分段 + 总量；totalTokens 不重算 ──
await r.check('A1', 'aggregate：按天×模型分段、会话数、total 不重算', () => {
  const records = [
    rec({ key: REAL_KEYS.workQa, updatedAt: atDaysAgo(0), model: 'model-a', totalTokens: 17269, inputTokens: 873, outputTokens: 12 }),
    rec({ key: REAL_KEYS.feiyuMain, updatedAt: atDaysAgo(0), model: 'model-b', totalTokens: 500 }),
    rec({ key: REAL_KEYS.mainCron, updatedAt: atDaysAgo(1), model: 'model-a', totalTokens: 300 })
  ]
  const sum = aggregateSessionUsage(records, { nowMs: NOW, days: 7, groupBy: 'model' })
  assertEq(sum.dates.length, 7, '连续 7 天日期轴（含无数据日）')
  assertEq(sum.dates[6], '2026-12-03', '末日是今天')
  assertEq(sum.dates[0], '2026-11-27', '起日 7 天前')
  assertDeepEq([...sum.segments].sort(), ['model-a', 'model-b'], '两个模型段')
  assertEq(sum.totals.totalTokens, 17269 + 500 + 300, 'total 直接累加 CLI 值（不用 input+output）')
  assertEq(sum.totals.sessionCount, 3, '会话数 3')
  // 今天 model-a 桶
  const todayA = sum.buckets.find((b) => b.date === '2026-12-03' && b.segment === 'model-a')
  assertEq(todayA.totalTokens, 17269, '当天 model-a total')
  assertEq(todayA.sessionCount, 1, '当天 model-a 会话数')
  return '归日/分段/总量 ✓'
})

// ── A2 空 tokens 单列：保留会话数，不进 token 合计 ──
await r.check('A2', '空 tokens 会话单列：计会话数、不进 token 合计', () => {
  const records = [
    rec({ updatedAt: atDaysAgo(0), totalTokens: 100 }),
    normalizeSession({ key: REAL_KEYS.workQa, updatedAt: atDaysAgo(0), model: 'model-a' }), // total 缺失
    normalizeSession({ key: REAL_KEYS.mainCron, updatedAt: atDaysAgo(0), model: null }) // 空模型 + 空 tokens
  ]
  const sum = aggregateSessionUsage(records, { nowMs: NOW, days: 1, groupBy: 'model' })
  assertEq(sum.totals.sessionCount, 3, '三条都计会话数')
  assertEq(sum.totals.totalTokens, 100, '只有非空那条进 token 合计')
  assertEq(sum.totals.emptyTokenSessions, 2, '两条空 tokens 单列计数')
  const noModel = sum.buckets.find((b) => b.segment === NO_MODEL_SEGMENT)
  assertEq(noModel.sessionCount, 1, '空模型进 __no_model__ 段')
  assertEq(noModel.emptyTokenSessions, 1, '该桶空 tokens 计数')
  assert(sum.models.includes('model-a') && !sum.models.includes(NO_MODEL_SEGMENT), 'models 下拉不含占位段')
  return '空 tokens/空模型 ✓'
})

// ── A3 范围夹紧 + 窗外/未来过滤 + 未知日期桶不丢弃 ──
await r.check('A3', 'days 夹紧 1..30；窗外/未来过滤；updatedAt 缺失归 unknown-date', () => {
  assertEq(SESSION_USAGE_MAX_DAYS, 30, '上限 30 天')
  const records = [
    rec({ updatedAt: atDaysAgo(0) }),
    rec({ updatedAt: atDaysAgo(2) }),
    rec({ updatedAt: atDaysAgo(40) }), // 7 天窗外
    rec({ updatedAt: NOW + dayMs }), // 未来
    normalizeSession({ key: REAL_KEYS.mainCron, model: 'model-a' }) // 无 updatedAt
  ]
  const sum = aggregateSessionUsage(records, { nowMs: NOW, days: 7, groupBy: 'model' })
  assertEq(sum.days, 7, 'days 回显 7')
  assertEq(sum.totals.sessionCount, 3, '窗内 2 条 + unknown-date 1 条；窗外/未来被过滤')
  assertEq(sum.totals.unknownDateSessions, 1, 'unknown-date 计数')
  const unknownDateBucket = sum.buckets.find((b) => b.date === 'unknown-date')
  assert(unknownDateBucket, '存在 unknown-date 桶（不丢弃）')
  assert(!sum.dates.includes('unknown-date'), 'unknown-date 不进连续自然日轴')
  assertEq(sum.buckets[sum.buckets.length - 1].date, 'unknown-date', 'unknown-date 桶排在最后')

  const clamped = aggregateSessionUsage([], { nowMs: NOW, days: 999 })
  assertEq(clamped.days, 30, 'days>30 夹紧到 30')
  const clampedLow = aggregateSessionUsage([], { nowMs: NOW, days: 0 })
  assertEq(clampedLow.days, 1, 'days<1 夹紧到 1')
  return '夹紧/过滤/未知日期 ✓'
})

// ── A4 groupBy=plugin：按 kind 分段，unknown 桶始终可见 ──
await r.check('A4', 'groupBy=plugin 按 kind 分段；character/host/work/marketing/unknown 都可见', () => {
  const records = [
    rec({ key: REAL_KEYS.workReport, updatedAt: atDaysAgo(0) }),
    rec({ key: REAL_KEYS.feiyuMain, updatedAt: atDaysAgo(0) }),
    rec({ key: REAL_KEYS.mainCron, updatedAt: atDaysAgo(0) }),
    rec({ key: REAL_KEYS.hotCluster, updatedAt: atDaysAgo(0) }),
    rec({ key: 'agent:future-bot:openai:x', updatedAt: atDaysAgo(0) }),
    rec({ key: 'agent:main:openai-user:conv:plugin:demo:default', updatedAt: atDaysAgo(0) })
  ]
  const sum = aggregateSessionUsage(records, { nowMs: NOW, days: 1, groupBy: 'plugin' })
  const expected = ['work', 'character', 'host', 'marketing', 'unknown', 'plugin:demo'].sort()
  assertDeepEq([...sum.segments].sort(), expected, '6 类段齐全（含 unknown 与 plugin:demo）')
  assert(sum.segments.includes('unknown'), '未知桶可见，不藏进其它')
  assertEq(sum.totals.sessionCount, 6, '无丢失：各桶会话数之和=输入条数')
  return '按插件分段/unknown 可见 ✓'
})

// ── A5 model 过滤 ──
await r.check('A5', 'model 过滤：只统计指定真实模型', () => {
  const records = [
    rec({ updatedAt: atDaysAgo(0), model: 'model-a', totalTokens: 100 }),
    rec({ updatedAt: atDaysAgo(0), model: 'model-b', totalTokens: 999 })
  ]
  const sum = aggregateSessionUsage(records, { nowMs: NOW, days: 1, groupBy: 'model', model: 'model-a' })
  assertEq(sum.totals.sessionCount, 1, '只 1 条')
  assertEq(sum.totals.totalTokens, 100, '只算 model-a')
  assertDeepEq(sum.segments, ['model-a'], '只剩 model-a 段')
  assertEq(sum.modelFilter, 'model-a', '回显过滤模型')
  return '模型过滤 ✓'
})

// ── A6 空 tokens 绝不进 token 合计（结构性）+ 脏 record 的 NaN 纵深防御（P2-2） ──
await r.check('A6', '空 tokens 的 total 不参与累加；绕过 normalize 的 NaN/Infinity 不污染合计', () => {
  // 结构性断言：给空 tokens 记录伪造一个非零 total，tokensMissing=true 时它仍必须被完全忽略
  const fakeEmpty = {
    key: REAL_KEYS.workQa,
    updatedAt: atDaysAgo(0),
    inputTokens: null,
    outputTokens: null,
    totalTokens: 999999, // 伪造值：若被累加，合计会暴涨
    model: 'model-a',
    agentId: 'main',
    kind: 'work',
    tokensMissing: true
  }
  const clean = rec({ updatedAt: atDaysAgo(0), totalTokens: 100, model: 'model-a' })
  const sum = aggregateSessionUsage([clean, fakeEmpty], { nowMs: NOW, days: 1, groupBy: 'model' })
  assertEq(sum.totals.totalTokens, 100, '空 tokens 记录的伪造 total 绝不进合计（不是 ?? 0 单位元侥幸）')
  assertEq(sum.totals.sessionCount, 2, '两条都计会话数')
  assertEq(sum.totals.emptyTokenSessions, 1, '空 tokens 计数 1')
  const bucket = sum.buckets.find((b) => b.segment === 'model-a')
  assertEq(bucket.totalTokens, 100, '桶级合计也不含伪造值')
  assertEq(bucket.emptyTokenSessions, 1, '桶级空 tokens 计数')

  // NaN/Infinity 纵深防御：绕过 normalize 直喂脏 record（tokensMissing=false），合计不得变 NaN
  const dirty = [
    rec({ updatedAt: atDaysAgo(0), totalTokens: 50 }),
    { key: 'x', updatedAt: atDaysAgo(0), inputTokens: null, outputTokens: null, totalTokens: Number.NaN, model: 'model-a', agentId: 'main', kind: 'host', tokensMissing: false },
    { key: 'y', updatedAt: atDaysAgo(0), inputTokens: null, outputTokens: null, totalTokens: Number.POSITIVE_INFINITY, model: 'model-a', agentId: 'main', kind: 'host', tokensMissing: false }
  ]
  const guarded = aggregateSessionUsage(dirty, { nowMs: NOW, days: 1, groupBy: 'model' })
  assert(Number.isFinite(guarded.totals.totalTokens), '合计必须仍是有限数')
  assertEq(guarded.totals.totalTokens, 50, 'NaN/Infinity 被忽略，只剩干净的 50')
  return '空 tokens 隔离 + NaN 防御 ✓'
})

// ── C1 客户端：CLI 参数/环境/端口；5 分钟缓存命中不重复 spawn ──
function fakeRunner(queue) {
  const calls = []
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      const next = queue.shift()
      if (!next) throw new Error('runner queue empty')
      return next
    }
  }
}
function makeClient(queue, config = {}) {
  const runner = fakeRunner(queue)
  const client = createSessionUsageClient({
    dataDir: () => join(__dirname, '.tmp', 'session-usage-data'),
    nodePath: () => 'C:/runtime/node.exe',
    port: () => 3213,
    run: runner.run,
    timeoutMs: 5000,
    // 默认关重试：既有用例各自精确控制队列；重试行为由 C6 专门覆盖
    retryCount: 0,
    retryDelayMs: 0,
    now: () => NOW,
    ...config
  })
  return { client, runner }
}
const cliPayload = (sessions) => ({ code: 0, stdout: JSON.stringify({ sessions, totalCount: sessions.length }), stderr: '' })

await r.check('C1', 'client：CLI 参数数组 + 环境/端口透传 + 缓存命中不重复 spawn', async () => {
  const { client, runner } = makeClient([cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 10, model: 'm' }])])
  const first = await client.summary()
  assertEq(first.ok, true, '首次成功')
  assertEq(first.records.length, 1, '归一化 1 条')
  const call = runner.calls[0]
  assertDeepEq(call.args.slice(1), ['sessions', 'list', '--json', '--all-agents', '--limit', 'all'], 'CLI 参数')
  assert(call.command.includes('node'), '便携 node 启动')
  assert(call.options.env.OPENCLAW_CONFIG_DIR, '带 OPENCLAW_CONFIG_DIR（buildOpenClawEnv）')
  assert(call.options.env.OPENCLAW_DATA_DIR, '带 OPENCLAW_DATA_DIR')
  assert(call.options.env.HOME && call.options.env.USERPROFILE, '带 HOME/USERPROFILE')
  assertEq(call.options.env.OPENCLAW_GATEWAY_PORT, '3213', 'P0：网关端口传给 CLI')
  assert(!call.args.some((a) => /[;&|]/.test(a)), '参数不拼 shell 元字符')

  const second = await client.summary()
  assertEq(second.ok, true, '第二次成功')
  assertEq(runner.calls.length, 1, '缓存命中：仍只 spawn 1 次')
  assertEq(second.stale, false, '缓存非 stale')
  return '参数/环境/缓存 ✓'
})

// ── C2 单飞：并发 N 次只 1 次 CLI ──
await r.check('C2', '单飞：并发 summary 合并为一次 CLI 调用', async () => {
  let resolveRun
  const gate = new Promise((res) => { resolveRun = res })
  const runner = {
    calls: [],
    run: async () => {
      runner.calls.push('run')
      await gate
      return cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 1, model: 'm' }])
    }
  }
  const client = createSessionUsageClient({
    dataDir: () => join(__dirname, '.tmp', 'su'),
    nodePath: () => 'C:/runtime/node.exe',
    run: runner.run,
    now: () => NOW
  })
  // 先发起 3 个并发（不 await），runner 卡在 gate 上；确认单飞后再开门
  const pending = [client.summary(), client.summary(), client.summary()]
  assertEq(runner.calls.length, 1, '并发在途时只触发 1 次 CLI（单飞）')
  resolveRun()
  const results = await Promise.all(pending)
  assertEq(runner.calls.length, 1, '3 个并发全程只 1 次 CLI')
  assertEq(results.filter((x) => x.ok).length, 3, '三个调用都拿到结果')
  return '单飞 ✓'
})

// ── C3 TTL 过期重拉 ──
await r.check('C3', '缓存 TTL 过期后重新 spawn', async () => {
  let current = NOW
  const { client, runner } = makeClient(
    [
      cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 1, model: 'm' }]),
      cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 2, model: 'm' }])
    ],
    { now: () => current, cacheTtlMs: 1000 }
  )
  await client.summary()
  current = NOW + 500
  await client.summary()
  assertEq(runner.calls.length, 1, 'TTL 内不重拉')
  current = NOW + 1001
  const refreshed = await client.summary()
  assertEq(runner.calls.length, 2, '超过 TTL 重拉')
  assertEq(refreshed.ok && refreshed.records[0].totalTokens, 2, '拿到新数据')
  return 'TTL ✓'
})

// ── C4 失败降级：无缓存回失败信封；有旧缓存回落 stale ──
await r.check('C4', '失败降级：无缓存→失败信封；有旧缓存→stale 回落', async () => {
  // 无缓存 + 超时
  const timeoutClient = makeClient([{ code: -1, stdout: '', stderr: '' }]).client
  const timeout = await timeoutClient.summary()
  assertEq(timeout.ok, false, '超时失败')
  assertEq(timeout.code, 'CLI_TIMEOUT', 'CLI_TIMEOUT code')
  assertEq(timeout.stale, null, '无旧缓存')

  const spawnFail = makeClient([{ code: -2, stdout: '', stderr: '' }]).client
  assertEq((await spawnFail.summary()).code, 'CLI_FAILED', '启动失败 code')
  const parseFail = makeClient([{ code: 0, stdout: 'garbage', stderr: '' }]).client
  assertEq((await parseFail.summary()).code, 'PARSE_FAILED', '解析失败 code')

  // 先成功一次建立缓存，再越过 TTL、随后失败 → stale 回落（固定时钟下缓存永不过期，必须推进时钟）
  let clock = NOW
  const mixedRunner = fakeRunner([
    cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 7, model: 'm' }]),
    { code: -1, stdout: '', stderr: '' }
  ])
  const mixedClient = createSessionUsageClient({
    dataDir: () => join(__dirname, '.tmp', 'su-mixed'),
    nodePath: () => 'C:/runtime/node.exe',
    run: mixedRunner.run,
    now: () => clock,
    cacheTtlMs: 1000
  })
  const ok1 = await mixedClient.summary()
  assertEq(ok1.ok && ok1.records[0].totalTokens, 7, '首次成功建缓存')
  clock = NOW + 1001 // 越过 TTL，下一次必须重新 spawn（命中队列里的失败结果）
  const stale = await mixedClient.summary()
  assertEq(stale.ok, true, '失败回落仍 ok')
  assertEq(stale.stale, true, '标记 stale')
  assertEq(stale.records[0].totalTokens, 7, '回落的是旧缓存数据')
  assertEq(stale.fetchedAt, NOW, 'fetchedAt 是上一次成功时刻')
  return '降级/stale ✓'
})

// ── C5 非零退出码：不能因 stdout 碰巧带 JSON 就吞成成功（P2-1） ──
await r.check('C5', '非零退出码：code!=0 即使带合法 JSON 也失败；结构化错误保留精确 code', async () => {
  // code=1 但 stdout 带合法 sessions：必须失败，不能吞成 ok
  const dirty = makeClient([{ code: 1, stdout: JSON.stringify({ sessions: [{ key: 'x' }] }), stderr: 'boom' }]).client
  const dirtyRes = await dirty.summary()
  assertEq(dirtyRes.ok, false, '非零退出 + 合法 JSON 仍判失败')
  assertEq(dirtyRes.code, 'CLI_FAILED', 'CLI_FAILED code')
  assert(!('records' in dirtyRes), '失败结果不带 records')

  // code=1 + 结构化网关错误 JSON：保留 GATEWAY_UNREACHABLE 精确 code
  const gwDown = makeClient([
    { code: 1, stdout: JSON.stringify({ ok: false, error: { message: 'Gateway not reachable (ECONNREFUSED)' } }), stderr: '' }
  ]).client
  const gwRes = await gwDown.summary()
  assertEq(gwRes.ok, false, '结构化错误失败')
  assertEq(gwRes.code, 'GATEWAY_UNREACHABLE', '保留精确 code')

  // code=1 + 空 stdout：CLI_FAILED（不是 PARSE_FAILED）
  const empty = makeClient([{ code: 1, stdout: '', stderr: 'fatal' }]).client
  const emptyRes = await empty.summary()
  assertEq(emptyRes.code, 'CLI_FAILED', '空 stdout 的非零退出 → CLI_FAILED')

  // close 给不出 code（-3）同样按非零失败处理
  const noCode = makeClient([{ code: -3, stdout: '', stderr: '' }]).client
  assertEq((await noCode.summary()).code, 'CLI_FAILED', '-3 退出 → CLI_FAILED')
  return '非零退出不吞成功 ✓'
})

// ── C6 无缓存首调失败自动重试一次，第二次成功则整体成功（冷启动抖动） ──
await r.check('C6', '重试：无缓存首调失败、重试成功 → 共 2 次 CLI 且最终 ok；重试次数可配', async () => {
  const runner = fakeRunner([
    { code: -1, stdout: '', stderr: '' }, // 首次超时
    cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 9, model: 'm' }]) // 重试成功
  ])
  const client = createSessionUsageClient({
    dataDir: () => join(__dirname, '.tmp', 'su-retry'),
    nodePath: () => 'C:/runtime/node.exe',
    run: runner.run,
    now: () => NOW,
    retryCount: 1,
    retryDelayMs: 0
  })
  const res = await client.summary()
  assertEq(res.ok, true, '重试后成功')
  assertEq(runner.calls.length, 2, '共触发 2 次 CLI（首调 + 1 次重试）')
  assertEq(res.records[0].totalTokens, 9, '拿到重试成功的数据')

  // 重试也失败：返回最后一次失败信封，总尝试 = 1 + retryCount
  const failRunner = fakeRunner([
    { code: -1, stdout: '', stderr: '' },
    { code: -2, stdout: '', stderr: '' }
  ])
  const failClient = createSessionUsageClient({
    dataDir: () => join(__dirname, '.tmp', 'su-retry-fail'),
    nodePath: () => 'C:/runtime/node.exe',
    run: failRunner.run,
    now: () => NOW,
    retryCount: 1,
    retryDelayMs: 0
  })
  const failRes = await failClient.summary()
  assertEq(failRes.ok, false, '重试仍失败 → 失败信封')
  assertEq(failRes.code, 'CLI_FAILED', '返回最后一次的 code（-2 → CLI_FAILED）')
  assertEq(failRunner.calls.length, 2, '总尝试 2 次')

  // retryCount=0 时失败不重试（保持单调，兼容旧行为）
  const noRetry = makeClient([{ code: -1, stdout: '', stderr: '' }], { retryCount: 0 })
  await noRetry.client.summary()
  assertEq(noRetry.runner.calls.length, 1, 'retryCount=0 只调 1 次')
  return '重试/不重试 ✓'
})

// ── C7 超时阈值与缓存 TTL 常量（冷启动余量，防回退到 30s/5min 之外） ──
await r.check('C7', '超时 60s 给冷启动余量；缓存 TTL 5 分钟', () => {
  assertEq(SESSION_USAGE_TIMEOUT_MS, 60_000, '单次 CLI 超时 60s（冷查询 13–23s + 启动争用余量）')
  assertEq(SESSION_USAGE_CACHE_TTL_MS, 5 * 60 * 1000, '缓存 TTL 5 分钟')
  return '超时常量 ✓'
})

// ── C8 prewarm 预热：就绪后静默填缓存；缓存有效期内跳过；失败不抛 ──
await r.check('C8', 'prewarm：首次触发 CLI 填缓存、二次跳过；失败静默不抛', async () => {
  const { client, runner } = makeClient(
    [cliPayload([{ key: REAL_KEYS.workQa, updatedAt: NOW, totalTokens: 3, model: 'm' }])],
    { retryCount: 0 }
  )
  await client.prewarm()
  assertEq(runner.calls.length, 1, '预热触发 1 次 CLI')
  await client.prewarm()
  assertEq(runner.calls.length, 1, '缓存有效期内第二次预热跳过（不重复 spawn）')
  // 后续 summary 命中预热缓存，不再 spawn
  const after = await client.summary()
  assertEq(after.ok && after.records[0].totalTokens, 3, 'summary 命中预热数据')
  assertEq(runner.calls.length, 1, 'summary 不再额外 spawn')

  // 预热失败（无缓存）也不抛错
  const failClient = makeClient([{ code: -1, stdout: '', stderr: '' }], { retryCount: 0 }).client
  await failClient.prewarm() // 不抛即通过
  const afterFail = await failClient.summary()
  assertEq(afterFail.ok, false, '预热失败后 summary 仍正常返回失败信封（未被吞掉）')
  return '预热 ✓'
})

// ── I1 IPC：通道名、信封、窗口校验（≤30 天/自定义区间） ──
await r.check('I1', 'IPC：注册通道；窗口解析 days 夹紧/自定义 ≤30 天/非法回 VALIDATION_ERROR', async () => {
  // resolveSummaryWindow 纯函数
  assertEq(resolveSummaryWindow({ days: 7 }, NOW).days, 7, 'days=7')
  assertEq(resolveSummaryWindow({}, NOW).days, 7, '默认 7 天')
  const over = resolveSummaryWindow({ days: 31 }, NOW)
  assertEq(over.ok, false, 'days=31 拒绝')
  const badDays = resolveSummaryWindow({ days: 'x' }, NOW)
  assertEq(badDays.ok, false, '非数字 days 拒绝')
  const half = resolveSummaryWindow({ startMs: atDaysAgo(2), endMs: atDaysAgo(0) }, NOW)
  assertEq(half.ok && half.days, 3, '自定义 3 天（含首尾）')
  const longRange = resolveSummaryWindow({ startMs: atDaysAgo(30), endMs: NOW }, NOW)
  assertEq(longRange.ok, false, '自定义 >30 天拒绝')
  const oneSide = resolveSummaryWindow({ startMs: atDaysAgo(1) }, NOW)
  assertEq(oneSide.ok, false, '只给一边拒绝')
  const future = resolveSummaryWindow({ startMs: NOW, endMs: NOW + dayMs }, NOW)
  assertEq(future.ok, false, '未来终点拒绝')

  // fake registrar 端到端
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const client = {
    summary: async () => ({
      ok: true,
      records: [rec({ updatedAt: NOW, model: 'model-a' })],
      fetchedAt: NOW,
      stale: false
    })
  }
  registerSessionUsageIpc(fakeIpc, { client, now: () => NOW })
  assertEq(handlers.size, 1, '注册 1 个通道')
  assert(handlers.has(SESSION_USAGE_CHANNELS.summary), "通道 usage:sessions:summary")
  assertEq(SESSION_USAGE_CHANNELS.summary, 'usage:sessions:summary', '通道名')

  const ok = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 7, groupBy: 'model' })
  assertEq(ok.ok, true, '成功信封')
  assertEq(ok.data.totals.sessionCount, 1, '聚合 1 条')
  assertEq(ok.data.window.maxDays, 30, '回传 maxDays')
  assertEq(ok.data.stale, false, 'stale 透传')

  const invalid = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 99 })
  assertEq(invalid.ok, false, '越界失败信封')
  assertEq(invalid.error.code, 'VALIDATION_ERROR', 'VALIDATION_ERROR')
  return 'IPC 窗口/信封 ✓'
})

// ── I2 IPC：取数失败映射错误码；groupBy 非法回落 model ──
await r.check('I2', 'IPC：取数失败映射 OPENCLAW_*；groupBy 非法回落 model', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const failClient = {
    summary: async () => ({ ok: false, code: 'CLI_TIMEOUT', message: '超时', stale: null, staleFetchedAt: null })
  }
  registerSessionUsageIpc(fakeIpc, { client: failClient, now: () => NOW })
  const timeoutEnv = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1 })
  assertEq(timeoutEnv.ok, false, '失败信封')
  assertEq(timeoutEnv.error.code, 'OPENCLAW_TIMEOUT', '超时映射 OPENCLAW_TIMEOUT')

  const notReadyClient = {
    summary: async () => ({ ok: false, code: 'GATEWAY_UNREACHABLE', message: '网关未运行', stale: null, staleFetchedAt: null })
  }
  const h2 = new Map()
  registerSessionUsageIpc({ handle: (c, l) => h2.set(c, l) }, { client: notReadyClient, now: () => NOW })
  const nr = await h2.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1 })
  assertEq(nr.error.code, 'OPENCLAW_NOT_READY', '网关不可达映射 OPENCLAW_NOT_READY')

  // groupBy 非法值回落 model（不抛）
  const okClient = {
    summary: async () => ({ ok: true, records: [rec({ updatedAt: NOW })], fetchedAt: NOW, stale: false })
  }
  const h3 = new Map()
  registerSessionUsageIpc({ handle: (c, l) => h3.set(c, l) }, { client: okClient, now: () => NOW })
  const res = await h3.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 1, groupBy: 'banana' })
  assertEq(res.ok && res.data.groupBy, 'model', '非法 groupBy 回落 model')
  return '错误映射/groupBy 防御 ✓'
})

// ── W1 接线：薄模块 + index 注册 + preload 暴露（源码级断言，防回退） ──
await r.check('W1', '接线：startup 薄模块组装 client/IPC；index 一行注册；preload 暴露', async () => {
  const { readFileSync } = await import('node:fs')
  const index = readFileSync(join(__dirname, '..', 'electron', 'main', 'index.ts'), 'utf8')
  // index.ts 只做薄装配（守住行数硬门禁），具体 client/IPC 在薄模块里
  assert(index.includes("from './startup/sessionUsage'"), 'index 引入薄接线模块')
  assert(/registerSessionUsage\(ipcMain,\s*configManager\)/.test(index), 'index 一行注册会话用量')
  assert(!index.includes('createSessionUsageClient'), 'client 创建下沉到薄模块，不堆在 index')

  const wiring = readFileSync(join(__dirname, '..', 'electron', 'main', 'startup', 'sessionUsage.ts'), 'utf8')
  assert(wiring.includes('createSessionUsageClient'), '薄模块创建 client')
  assert(wiring.includes('registerSessionUsageIpc'), '薄模块注册 IPC')
  assert(wiring.includes('OPENCLAW_GATEWAY_PORT') || wiring.includes('getConfig().port'), '薄模块传网关端口')
  assert(!wiring.includes("from 'electron'"), '薄模块不直接 import electron（ipcMain 注入，可纯 Node 测）')

  const preload = readFileSync(join(__dirname, '..', 'electron', 'preload', 'index.ts'), 'utf8')
  assert(preload.includes("'usage:sessions:summary'"), 'preload 暴露通道')
  assert(preload.includes('sessionsSummary'), 'preload 暴露 sessionsSummary 方法')
  return '接线 ✓'
})

// ── W2 薄模块行为：fake config + fake registrar，确认真注册 usage:sessions:summary ──
const wiringMod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/sessionUsage.ts', 'session-usage-wiring.mjs')).href
)
await r.check('W2', 'startup/sessionUsage 薄模块：注入 config 后注册唯一通道并可处理 summary', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const fakeConfig = {
    getDataDir: () => join(__dirname, '.tmp', 'su-wiring-data'),
    getNodePath: () => 'C:/runtime/node.exe',
    getConfig: () => ({ port: 3213 })
  }
  wiringMod.registerSessionUsage(fakeIpc, fakeConfig)
  assertEq(handlers.size, 1, '薄模块只注册 1 个通道')
  assert(handlers.has(SESSION_USAGE_CHANNELS.summary), '注册 usage:sessions:summary')
  // 无网关时取数失败：应回结构化失败信封（OPENCLAW_*），不抛宿主
  const res = await handlers.get(SESSION_USAGE_CHANNELS.summary)({}, { days: 7 })
  assertEq(res.ok, false, '无 CLI 环境回失败信封（不抛）')
  assert(['OPENCLAW_NOT_READY', 'OPENCLAW_TIMEOUT'].includes(res.error.code), '失败码是 OPENCLAW_* 之一')

  // 端口兜底（P2-2）：config 缺省/为 0 都必须回落 3213，CLI 默认探 18789，传错会连错网关
  assertEq(wiringMod.resolveSessionUsagePort({ getConfig: () => ({ port: 0 }) }), 3213, 'port=0 回落 3213')
  assertEq(wiringMod.resolveSessionUsagePort({ getConfig: () => ({}) }), 3213, 'port 缺省回落 3213')
  assertEq(wiringMod.resolveSessionUsagePort({ getConfig: () => ({ port: 4321 }) }), 4321, '显式端口原样使用')
  return '薄模块注册/降级/端口兜底 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-session-usage.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
