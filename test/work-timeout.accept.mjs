// test/work-timeout.accept.mjs —— W1-work 验收：三入口分档超时 + 失败三态
//
// **打真实源码**：esbuild bundle 真 timeouts.ts / streamFailure.ts /
// 三个 Manager（qa / tools / reports），用假 gateway + 假 db 断言：
//   1) 分档超时（问答 30s/120s、工具箱 60s/180s、日报 90s/240s）来自注入配置，
//      并在每次 createChatStream 时以 idleTimeoutMs / totalTimeoutMs 传给 gateway；
//   2) 失败判别只读 code + details.reason（timeout / idle-timeout / total-timeout），
//      不解析 message（含「message 里写着原因也不采信」的反例）；
//   3) 失败不落半截产物：问答不落 assistant 行、工具箱不进候选/待办、日报不写 generation；
//   4) 渲染端三页面：三态文案 + 重试按钮，且没有 message.includes 分支；
//   5) 装配链路：ctx.config → runtime → 三个 Manager（值不写死在调用点、不读 env）。
//
// 零 npm 依赖（只用 node: 内置 + _lib.mjs）；不需要 DB Worker。
//
// 用法：node test/work-timeout.accept.mjs

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  sleep,
  waitFor,
  workSrc,
  writeJson
} from './_lib.mjs'

const loggerLines = []
const logger = (line) => loggerLines.push(String(line))
/** 假 HTTP 网关（E2E 用）：结束后统一关闭，避免端口/定时器残留 */
const gates = []

function load(rel) {
  const abs = bundleEntry(rel, `wt-${rel.split(/[\\/]/).pop().replace('.ts', '')}-${process.pid}.mjs`)
  return import(pathToFileURL(abs).href)
}

const timeoutsMod = await load(workSrc('timeouts.ts'))
const failureMod = await load(workSrc('streamFailure.ts'))
const qaMod = await load(workSrc('qaManager.ts'))
const toolMod = await load(workSrc('toolManager.ts'))
const reportMod = await load(workSrc('reportManager.ts'))
const gatewayMod = await load('electron/main/gatewayClient.ts')
const { createGatewayClient, GATEWAY_ENDPOINTS } = gatewayMod

const {
  WORK_STREAM_TIMEOUT_DEFAULTS,
  resolveWorkStreamTimeouts,
  resolveStreamTimeoutProfile,
  streamTimeoutFields
} = timeoutsMod
const {
  classifyStreamFailure,
  describeStreamFailure,
  WORK_STREAM_FAILURE_TEXT,
  WORK_TIMEOUT_REASONS
} = failureMod

const r = new Recorder('W1-work · 三入口分档超时 + 失败三态')
const sleepMs = (ms) => sleep(ms)

// ── 假件（只让真源码跑，不 mock 被测逻辑） ────────────────────────────────────

/** 失败错误：形状与 AppError 一致（code + details.reason），供 Manager 的 catch 判别 */
function failureError(code, reason, message = '上游失败') {
  return Object.assign(new Error(message), { code, details: reason ? { reason } : undefined })
}

const ABORTED_RESULT = { text: '', chunks: 0, usage: null, model: null, aborted: true, ms: 0 }

/**
 * 假 gateway：记录每次 createChatStream 的入参；result 由参数决定
 * （默认 aborted 收口，不触发任何落库分支）。
 */
function captureGateway(resultFactory) {
  const inputs = []
  return {
    inputs,
    getStatus: async () => ({ ready: true, port: 0, baseUrl: 'http://127.0.0.1:0', endpointsEnabled: true, lastError: null }),
    ensureReady: async () => ({ ready: true, port: 0, baseUrl: 'http://127.0.0.1:0', endpointsEnabled: true, lastError: null }),
    chat: async () => ({ text: '', chunks: 0, usage: null, model: null, aborted: false, ms: 0 }),
    createChatStream(input) {
      inputs.push(input)
      const result = resultFactory ? resultFactory() : Promise.resolve({ ...ABORTED_RESULT })
      // 调用方（Manager）会消费 result；这里再兜一次，避免测试自身漏接时冒 unhandled rejection
      result.catch(() => {})
      return { iterator: (async function* () {})(), result, cancel: () => {} }
    }
  }
}

/** qa 用的假 ContextPack（renderContextPackText 只需要这些字段） */
function fakePack() {
  return {
    scope: 'qa',
    conversationKey: 'conv:work:qa',
    task: '测试任务',
    profileSummary: null,
    matters: [],
    todos: [],
    records: [],
    knowledge: [],
    history: [],
    budget: { knowledgeTotal: 0, mode: 'full' },
    dropped: [],
    retrieval: { mode: 'like', query: null, hits: 0 },
    builtAt: 1
  }
}

function captureDatabase() {
  const calls = []
  return {
    calls,
    async request(method, params) {
      calls.push({ method, params })
      return []
    }
  }
}

const fakeEngine = { buildPack: async () => fakePack() }

function fakeRecords() {
  const calls = { proposeCandidate: [] }
  return {
    calls,
    async proposeCandidate(p) {
      calls.proposeCandidate.push(p)
      return { id: 'cand-1' }
    }
  }
}

function fakeTodos() {
  const calls = { create: [] }
  return {
    calls,
    async create(p) {
      calls.create.push(p)
      return { id: 'todo-1' }
    }
  }
}

function localToday() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 日报用的假 db：activity_log 有一条当天 confirmed 记录，其余按最小语义应答 */
function fakeReportDatabase() {
  const calls = []
  const reports = []
  const today = localToday()
  return {
    calls,
    reports,
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'activity_log.list') {
        return [
          {
            id: 'a1',
            content: '完成活动方案评审',
            occurred_date: today,
            occurred_time: '09:00',
            matter_id: null
          }
        ]
      }
      if (method === 'matters.list') return []
      if (method === 'reports.list') {
        const where = params?.where ?? {}
        return reports.filter(
          (row) => (!where.type || row.type === where.type) && (!where.period || row.period === where.period)
        )
      }
      if (method === 'reports.create') {
        reports.push({ ...params.data })
        return undefined
      }
      if (method === 'reports.get') {
        return reports.find((row) => row.id === params?.keys?.id) ?? null
      }
      if (method === 'reports.update') {
        const row = reports.find((x) => x.id === params?.keys?.id)
        if (row) Object.assign(row, params.data)
        return undefined
      }
      return []
    }
  }
}

/**
 * 假 HTTP 网关（E2E 用，真 GatewayClient 打它）：
 *   - silent：立刻回 SSE 响应头，但一直不出字 → 触发 per-call idle 超时；
 *   - slow  ：每 40ms 出一个字，但整条超过 totalTimeoutMs → 触发整体上限。
 */
function fakeTimeoutServer(mode) {
  const server = createServer(async (req, res) => {
    const url = req.url || ''
    let raw = ''
    for await (const c of req) raw += c
    // 超时后客户端会销毁 socket，服务端再写会 EPIPE：挂个空 handler，别让验收脚本自己崩
    res.on('error', () => {})
    if (url.startsWith(GATEWAY_ENDPOINTS.health)) {
      res.writeHead(200).end('{}')
      return
    }
    if (!url.startsWith(GATEWAY_ENDPOINTS.chatCompletions)) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (mode === 'silent') {
      const timer = setTimeout(() => {
        try {
          res.end()
        } catch {
          /* 已断开就算了 */
        }
      }, 1500)
      timer.unref?.()
      res.on('close', () => clearTimeout(timer))
      return
    }
    const timer = setInterval(() => {
      try {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '片' } }] })}\n\n`)
      } catch {
        /* 已断开就算了 */
      }
    }, 40)
    res.on('close', () => clearInterval(timer))
  })
  return {
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${server.address().port}`
    },
    async close() {
      try {
        server.closeAllConnections?.()
      } catch {
        /* 尽力而为 */
      }
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

try {
  await r.check('W1', '默认分档 = 问答 30s/120s、工具箱 60s/180s、日报 90s/240s', async () => {
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.qa.idleTimeoutMs, 30_000, '问答首 chunk')
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.qa.totalTimeoutMs, 120_000, '问答整体')
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.tools.idleTimeoutMs, 60_000, '工具箱首 chunk')
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.tools.totalTimeoutMs, 180_000, '工具箱整体')
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.reports.idleTimeoutMs, 90_000, '日报首 chunk')
    assertEq(WORK_STREAM_TIMEOUT_DEFAULTS.reports.totalTimeoutMs, 240_000, '日报整体')
    // 展开成 gateway 入参只带两个字段
    assertEq(
      JSON.stringify(streamTimeoutFields(WORK_STREAM_TIMEOUT_DEFAULTS.qa)),
      JSON.stringify({ idleTimeoutMs: 30_000, totalTimeoutMs: 120_000 }),
      'streamTimeoutFields 形状'
    )
    return '三档默认值 ✓'
  })

  await r.check('W2', '配置解析：逐档覆盖 / 非法值回落 / idle>total 夹紧 / 非对象回落', async () => {
    const custom = resolveWorkStreamTimeouts({
      qa: { idleTimeoutMs: 11_000, totalTimeoutMs: 22_000 }
    })
    assertEq(custom.qa.idleTimeoutMs, 11_000, 'qa 覆盖 idle')
    assertEq(custom.qa.totalTimeoutMs, 22_000, 'qa 覆盖 total')
    assertEq(custom.tools.totalTimeoutMs, 180_000, 'tools 未配置 → 默认')
    assertEq(custom.reports.idleTimeoutMs, 90_000, 'reports 未配置 → 默认')

    // 非法值（0 / 负数 / 非数字 / null / NaN）逐档回落默认，不让坏配置把超时变成 0
    for (const bad of [0, -100, 'abc', null, Number.NaN, {}]) {
      const resolved = resolveStreamTimeoutProfile(
        { idleTimeoutMs: bad, totalTimeoutMs: bad },
        WORK_STREAM_TIMEOUT_DEFAULTS.qa
      )
      assertEq(resolved.idleTimeoutMs, 30_000, `非法 idle=${String(bad)} 回落默认`)
      assertEq(resolved.totalTimeoutMs, 120_000, `非法 total=${String(bad)} 回落默认`)
    }
    // 数字字符串来自手改的 JSON 配置：接受
    const fromString = resolveStreamTimeoutProfile(
      { idleTimeoutMs: '45000', totalTimeoutMs: '130000' },
      WORK_STREAM_TIMEOUT_DEFAULTS.qa
    )
    assertEq(fromString.idleTimeoutMs, 45_000, '数字字符串可解析')
    assertEq(fromString.totalTimeoutMs, 130_000, '数字字符串可解析（total）')

    // idle > total：夹到 total（否则整体超时先触发，「模型不出字」永不可见）
    const clamped = resolveStreamTimeoutProfile(
      { idleTimeoutMs: 300_000, totalTimeoutMs: 120_000 },
      WORK_STREAM_TIMEOUT_DEFAULTS.qa
    )
    assertEq(clamped.idleTimeoutMs, 120_000, 'idle 夹到 total')

    // 整块非对象（null / 字符串 / 数组）→ 全默认
    for (const bad of [null, undefined, 'oops', [], 42]) {
      const all = resolveWorkStreamTimeouts(bad)
      assertEq(all.qa.totalTimeoutMs, 120_000, `整块非对象(${String(bad)}) → 问答默认`)
      assertEq(all.reports.totalTimeoutMs, 240_000, `整块非对象(${String(bad)}) → 日报默认`)
    }
    return '解析/回落/夹紧 ✓'
  })

  await r.check('W3', '问答：createChatStream 带上注入档位（默认值与自定义值都验）', async () => {
    const gwDefault = captureGateway()
    const dbDefault = captureDatabase()
    const qaDefault = qaMod.createQaManager({
      database: dbDefault,
      contextEngine: fakeEngine,
      gateway: gwDefault,
      logger
    })
    const h1 = await qaDefault.ask({ question: '默认档位是多少？' })
    await h1.stream.result
    assertEq(gwDefault.inputs.length, 1, '默认档位：一次 createChatStream')
    assertEq(gwDefault.inputs[0].idleTimeoutMs, 30_000, '默认 idle 透传')
    assertEq(gwDefault.inputs[0].totalTimeoutMs, 120_000, '默认 total 透传')
    assertEq(gwDefault.inputs[0].conversationKey, 'conv:work:qa', '会话键未被超时字段挤掉')
    assertEq(gwDefault.inputs[0].messages.length, 2, 'system + user 两条消息')
    assertEq(gwDefault.inputs[0].stream, true, '流式标记保留')

    const gwCustom = captureGateway()
    const qaCustom = qaMod.createQaManager({
      database: captureDatabase(),
      contextEngine: fakeEngine,
      gateway: gwCustom,
      timeouts: { idleTimeoutMs: 11_111, totalTimeoutMs: 22_222 },
      logger
    })
    const h2 = await qaCustom.ask({ question: '自定义档位是多少？' })
    await h2.stream.result
    assertEq(gwCustom.inputs[0].idleTimeoutMs, 11_111, '自定义 idle 透传（配置来，不写死）')
    assertEq(gwCustom.inputs[0].totalTimeoutMs, 22_222, '自定义 total 透传')
    return '问答档位 ✓'
  })

  await r.check('W4', '工具箱：默认 60s/180s，注入值覆盖', async () => {
    const gwDefault = captureGateway()
    const toolsDefault = toolMod.createToolManager({
      records: fakeRecords(),
      todos: fakeTodos(),
      gateway: gwDefault,
      logger
    })
    const h1 = toolsDefault.run({ toolId: 'polish', text: '一段需要润色的原文' })
    await h1.stream.result
    assertEq(gwDefault.inputs[0].idleTimeoutMs, 60_000, '默认 idle 透传')
    assertEq(gwDefault.inputs[0].totalTimeoutMs, 180_000, '默认 total 透传')

    const gwCustom = captureGateway()
    const toolsCustom = toolMod.createToolManager({
      records: fakeRecords(),
      todos: fakeTodos(),
      gateway: gwCustom,
      timeouts: { idleTimeoutMs: 61_000, totalTimeoutMs: 181_000 },
      logger
    })
    const h2 = toolsCustom.run({ toolId: 'polish', text: '另一段需要润色的原文' })
    await h2.stream.result
    assertEq(gwCustom.inputs[0].idleTimeoutMs, 61_000, '自定义 idle 透传')
    assertEq(gwCustom.inputs[0].totalTimeoutMs, 181_000, '自定义 total 透传')
    return '工具箱档位 ✓'
  })

  await r.check('W5', '日报：默认 90s/240s，注入值覆盖', async () => {
    const gwDefault = captureGateway()
    const reportsDefault = reportMod.createReportManager({
      database: fakeReportDatabase(),
      contextEngine: fakeEngine,
      gateway: gwDefault,
      logger
    })
    const h1 = await reportsDefault.generate({ type: 'daily' })
    await h1.stream.result
    assertEq(gwDefault.inputs[0].idleTimeoutMs, 90_000, '默认 idle 透传')
    assertEq(gwDefault.inputs[0].totalTimeoutMs, 240_000, '默认 total 透传')

    const gwCustom = captureGateway()
    const reportsCustom = reportMod.createReportManager({
      database: fakeReportDatabase(),
      contextEngine: fakeEngine,
      gateway: gwCustom,
      timeouts: { idleTimeoutMs: 91_000, totalTimeoutMs: 241_000 },
      logger
    })
    const h2 = await reportsCustom.generate({ type: 'daily' })
    await h2.stream.result
    assertEq(gwCustom.inputs[0].idleTimeoutMs, 91_000, '自定义 idle 透传')
    assertEq(gwCustom.inputs[0].totalTimeoutMs, 241_000, '自定义 total 透传')
    return '日报档位 ✓'
  })

  await r.check('W6', '问答失败（idle-timeout）不落半截 assistant，日志按 reason 归类', async () => {
    loggerLines.length = 0
    const db = captureDatabase()
    const gw = captureGateway(() => Promise.reject(failureError('OPENCLAW_TIMEOUT', 'idle-timeout')))
    const qa = qaMod.createQaManager({ database: db, contextEngine: fakeEngine, gateway: gw, logger })
    await qa.ask({ question: '模型不出字时会不会留半截回答？' })
    await sleepMs(30)
    const creates = db.calls.filter((c) => c.method === 'conversations.create')
    const users = creates.filter((c) => c.params?.data?.role === 'user')
    const assistants = creates.filter((c) => c.params?.data?.role === 'assistant')
    assertEq(users.length, 1, '用户问题照常落一条（完整记录）')
    assertEq(assistants.length, 0, '失败不落半截 assistant 行')
    assert(
      loggerLines.some((line) => line.includes('模型一直不出字')),
      `失败日志应含三态原因（实际：${loggerLines.join(' | ')}）`
    )
    assertEq(qa.abortAll(), 0, '失败收尾后无在途 run（runs 已清理）')
    return '问答失败零落库 ✓'
  })

  await r.check('W7', '工具箱失败（total-timeout）不落候选/待办，日志按 reason 归类', async () => {
    loggerLines.length = 0
    const records = fakeRecords()
    const todos = fakeTodos()
    const gw = captureGateway(() => Promise.reject(failureError('OPENCLAW_TIMEOUT', 'total-timeout')))
    const tools = toolMod.createToolManager({ records, todos, gateway: gw, logger })
    // minutes 是产出型：失败时绝不能进候选队列
    const h = tools.run({ toolId: 'minutes', text: '一大段会议原始转写，本来会产出纪要 + 待办' })
    await sleepMs(30)
    assertEq(records.calls.proposeCandidate.length, 0, '失败不进候选')
    assertEq(todos.calls.create.length, 0, '失败不提取待办')
    assert(
      loggerLines.some((line) => line.includes('生成太慢已中止')),
      `失败日志应含三态原因（实际：${loggerLines.join(' | ')}）`
    )
    assertEq(tools.abortAll(), 0, '失败收尾后无在途 run')
    return '工具箱失败零产物 ✓'
  })

  await r.check('W8', '日报失败（timeout）不写 generation/content，空 draft 不含半截报告', async () => {
    loggerLines.length = 0
    const db = fakeReportDatabase()
    const gw = captureGateway(() => Promise.reject(failureError('OPENCLAW_TIMEOUT', 'timeout')))
    const reports = reportMod.createReportManager({ database: db, contextEngine: fakeEngine, gateway: gw, logger })
    const h = await reports.generate({ type: 'daily' })
    await sleepMs(30)
    const updates = db.calls.filter((c) => c.method === 'reports.update')
    assertEq(updates.length, 0, '失败不更新报告行（generation/content 都不写）')
    assertEq(db.reports.length, 1, '生成前建的空 draft 行仍在（既有行为，不含内容）')
    assertEq(String(db.reports[0].content ?? ''), '', 'draft 内容为空，不是半截报告')
    assertEq(db.reports[0].generation_context ?? null, null, '没有 generation 快照')
    assert(
      loggerLines.some((line) => line.includes('网关/模型没响应')),
      `失败日志应含三态原因（实际：${loggerLines.join(' | ')}）`
    )
    assertEq(reports.abortAll(), 0, '失败收尾后无在途 run')
    return '日报失败零 generation ✓'
  })

  await r.check('W9', '三态判别矩阵：只读 code + details.reason，不解析 message', async () => {
    assertEq(WORK_TIMEOUT_REASONS.request, 'timeout', 'reason timeout')
    assertEq(WORK_TIMEOUT_REASONS.idle, 'idle-timeout', 'reason idle')
    assertEq(WORK_TIMEOUT_REASONS.total, 'total-timeout', 'reason total')
    assertEq(WORK_STREAM_FAILURE_TEXT['gateway-silent'], '网关/模型没响应', '文案：没响应')
    assertEq(WORK_STREAM_FAILURE_TEXT['model-silent'], '模型一直不出字', '文案：不出字')
    assertEq(WORK_STREAM_FAILURE_TEXT['too-slow'], '生成太慢已中止', '文案：太慢')

    const cases = [
      [{ code: 'OPENCLAW_TIMEOUT', details: { reason: 'timeout' } }, 'gateway-silent', '网关/模型没响应'],
      [{ code: 'OPENCLAW_TIMEOUT', details: { reason: 'idle-timeout' } }, 'model-silent', '模型一直不出字'],
      [{ code: 'OPENCLAW_TIMEOUT', details: { reason: 'total-timeout' } }, 'too-slow', '生成太慢已中止'],
      [{ code: 'OPENCLAW_NOT_READY', details: { reason: 'connect-failed' } }, 'gateway-silent', '网关/模型没响应'],
      [{ code: 'OPENCLAW_AUTH_ERROR' }, 'gateway-silent', '网关/模型没响应'],
      [{ code: 'OPENCLAW_TIMEOUT' }, 'gateway-silent', '网关/模型没响应'],
      [{ code: 'STREAM_TRUNCATED', details: { reason: 'stream-truncated' } }, 'failed', '生成失败']
    ]
    for (const [error, kind, text] of cases) {
      const view = describeStreamFailure(error)
      assertEq(view.kind, kind, `kind(${JSON.stringify(error)})`)
      assertEq(view.text, text, `text(${JSON.stringify(error)})`)
    }

    // ── 不解析 message 的反例 ──
    // ① message 里写满 reason，但没有 code/details：不能据此判成超时三态
    const liar = new Error('idle-timeout total-timeout timeout 网关超时')
    assertEq(classifyStreamFailure(liar), 'failed', 'message 含 reason 也不采信')
    // ② 只有 code、message 写着 idle-timeout：必须按 code 落「没响应」，而不是「不出字」
    const codeOnly = { code: 'OPENCLAW_TIMEOUT', message: 'idle-timeout 模型一直不出字' }
    assertEq(classifyStreamFailure(codeOnly), 'gateway-silent', 'message 不参与判别')
    // ③ code 与 reason 冲突时 reason 优先（同一 code 的三种超时只能靠 reason 分）
    const conflict = { code: 'STREAM_TRUNCATED', message: 'x', details: { reason: 'total-timeout' } }
    assertEq(classifyStreamFailure(conflict), 'too-slow', 'reason 优先于 code')
    // ④ 兜底态才带 message；三态超时不追网关原文
    const truncated = describeStreamFailure({
      code: 'STREAM_TRUNCATED',
      message: 'SSE 流在收到 [DONE] 之前断开（响应被截断）',
      details: { reason: 'stream-truncated' }
    })
    assertEq(truncated.detail, 'SSE 流在收到 [DONE] 之前断开（响应被截断）', '兜底态保留 message 供排障')
    assertEq(describeStreamFailure({ code: 'OPENCLAW_TIMEOUT', details: { reason: 'idle-timeout' } }).detail, null, '超时态不追原文')
    assertEq(classifyStreamFailure(null), 'failed', 'null → 兜底')
    assertEq(classifyStreamFailure(undefined), 'failed', 'undefined → 兜底')
    return 'code+reason 矩阵 ✓'
  })

  await r.check('W10', 'UI 三页面：三态文案 + 重试按钮，无 message.includes 分支', async () => {
    const pages = ['QaPage.vue', 'ToolsPage.vue', 'ReportsPage.vue']
    const detail = []
    for (const page of pages) {
      const rel = `plugins/work/ui/pages/${page}`
      const src = readFileSync(join(repoRoot, rel), 'utf-8')
      assert(src.includes(`from '../../domain/streamFailure'`), `${page} 应复用 domain 的三态判别`)
      assert(src.includes('describeStreamFailure'), `${page} 应调用 describeStreamFailure`)
      assert(src.includes('v-if="failure"'), `${page} 应有失败态提示块`)
      assert(src.includes('@click="retry"'), `${page} 应有重试按钮`)
      assert(src.includes('>重试<') || src.includes('>重试</button>') || src.includes('重试</button>'), `${page} 按钮文案是「重试」`)
      assert(!src.includes('message.includes('), `${page} 禁止 message.includes 分支`)
      assert(!src.includes('stream.error.value'), `${page} 不再直接渲染未归类的原始错误`)
      detail.push(page.replace('.vue', ''))
    }
    // 文案真源在 streamFailure.ts，测试已直接断言三个固定口语（见 W9）
    const failureSrc = readFileSync(join(repoRoot, workSrc('streamFailure.ts')), 'utf-8')
    assert(failureSrc.includes('网关/模型没响应'), '文案真源：没响应')
    assert(failureSrc.includes('模型一直不出字'), '文案真源：不出字')
    assert(failureSrc.includes('生成太慢已中止'), '文案真源：太慢')
    assert(!failureSrc.includes('message.includes('), '判别模块禁止 message.includes')
    return `三页静态核对 ✓（${detail.join(' / ')}）`
  })

  await r.check('W11', '装配链路：ctx.config → runtime → Manager；调用点不写死、不读 env', async () => {
    const runtimeSrc = readFileSync(join(repoRoot, workSrc('runtime.ts')), 'utf-8')
    assert(runtimeSrc.includes('resolveWorkStreamTimeouts(deps.streamTimeouts)'), 'runtime 解析注入配置')
    assert(runtimeSrc.includes('timeouts: streamTimeouts.qa'), 'qa 档位注入')
    assert(runtimeSrc.includes('timeouts: streamTimeouts.tools'), 'tools 档位注入')
    assert(runtimeSrc.includes('timeouts: streamTimeouts.reports'), 'reports 档位注入')

    const mainSrc = readFileSync(join(repoRoot, 'plugins/work/main.ts'), 'utf-8')
    assert(mainSrc.includes(`ctx.config?.get('streamTimeouts')`), '插件 main 从 ctx.config 读配置')
    assert(/createWorkRuntime\(\{[\s\S]*streamTimeouts/.test(mainSrc), 'streamTimeouts 传进 runtime')

    const managerFiles = [
      [workSrc('qaManager.ts'), '30_000', '问答'],
      [workSrc('toolManager.ts'), '60_000', '工具箱'],
      [workSrc('reportManager.ts'), '90_000', '日报']
    ]
    for (const [rel, literal, label] of managerFiles) {
      const src = readFileSync(join(repoRoot, rel), 'utf-8')
      assert(!src.includes(literal), `${label} Manager 调用点不得写死 ${literal}`)
      assert(!src.includes('process.env'), `${label} Manager 不得读 env`)
      assert(!src.includes('message.includes('), `${label} Manager 禁止 message.includes`)
      assert(src.includes('streamTimeoutFields(this.timeouts)'), `${label} Manager 必须透传注入档位`)
    }
    const timeoutsSrc = readFileSync(join(repoRoot, workSrc('timeouts.ts')), 'utf-8')
    assert(timeoutsSrc.includes('30_000') && timeoutsSrc.includes('60_000') && timeoutsSrc.includes('90_000'), '默认值集中在 timeouts.ts')
    assert(!timeoutsSrc.includes('process.env'), '默认值不读 env')
    return '注入链路 ✓'
  })

  // ── E2E：真 GatewayClient（真 SSE 超时语义）验证「配置 → Manager → 失败分支」闭环 ──
  await r.check('W12', '端到端：真 GatewayClient 的 idle 超时 → 问答「模型一直不出字」且不落半截', async () => {
    loggerLines.length = 0
    const gate = fakeTimeoutServer('silent')
    gates.push(gate)
    const baseUrl = await gate.listen()
    const realGateway = createGatewayClient({ baseUrl, token: 't', logger, sleepImpl: async () => {} })
    const db = captureDatabase()
    const qa = qaMod.createQaManager({
      database: db,
      contextEngine: fakeEngine,
      gateway: realGateway,
      timeouts: { idleTimeoutMs: 150, totalTimeoutMs: 10_000 },
      logger
    })
    await qa.ask({ question: '真网关空闲超时会不会落半截回答？' })
    await waitFor(() => loggerLines.some((line) => line.includes('模型一直不出字')), {
      timeout: 5_000,
      label: '真 GatewayClient 触发 idle-timeout 后的失败日志'
    })
    const assistants = db.calls.filter(
      (c) => c.method === 'conversations.create' && c.params?.data?.role === 'assistant'
    )
    assertEq(assistants.length, 0, '真 idle 超时后不落半截 assistant 行')
    return '真 GatewayClient idle-timeout → 三态 ✓'
  })

  await r.check('W13', '端到端：真 GatewayClient 的整体上限 → 日报「生成太慢已中止」且不写 generation', async () => {
    loggerLines.length = 0
    const gate = fakeTimeoutServer('slow')
    gates.push(gate)
    const baseUrl = await gate.listen()
    const realGateway = createGatewayClient({ baseUrl, token: 't', logger, sleepImpl: async () => {} })
    const db = fakeReportDatabase()
    const reports = reportMod.createReportManager({
      database: db,
      contextEngine: fakeEngine,
      gateway: realGateway,
      // idle 给足（每 40ms 都有字），靠 total 中止
      timeouts: { idleTimeoutMs: 5_000, totalTimeoutMs: 200 },
      logger
    })
    const h = await reports.generate({ type: 'daily' })
    await h.stream.result.catch(() => {})
    await waitFor(() => loggerLines.some((line) => line.includes('生成太慢已中止')), {
      timeout: 5_000,
      label: '真 GatewayClient 触发 total-timeout 后的失败日志'
    })
    const updates = db.calls.filter((c) => c.method === 'reports.update')
    assertEq(updates.length, 0, '真 total 超时后不写 generation/content')
    return '真 GatewayClient total-timeout → 三态 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
} finally {
  for (const gate of gates) {
    try {
      await gate.close()
    } catch {
      /* 关闭失败不影响结果判定 */
    }
  }
}

const result = r.toJSON({ suiteFile: 'test/work-timeout.accept.mjs' })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-work-timeout.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
