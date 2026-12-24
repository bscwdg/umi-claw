// test/telemetry.accept.mjs —— 本地北极星埋点验收（5.x P1-B）
//
// 为什么测它：埋点是隐私面，也是"北极星能不能测"的前提——白名单、可关、轮转、
// 不泄漏路径、坏文件不炸、IPC 按真实调用形状工作，缺一条就会变成"数据没测到"或"数据多收了"。
//
// 打真实源码：esbuild 打包 services/telemetry.ts / telemetryBridge.ts / ipc/host/telemetry.ts，
// 数据目录用 test/.tmp 下临时目录，不碰真实 dataDir。
// 注意 T8 必须模拟 Electron 的 `(event, ...args)` 形状——上一版假的 registrar 曾放过一个
// "关闭埋点永远失败"的 P0。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'telemetry-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const telemetryMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/telemetry.ts', 'telemetry-service.mjs')).href
)
const ipcMod = await import(
  pathToFileURL(bundleEntry('electron/main/ipc/host/telemetry.ts', 'telemetry-ipc.mjs')).href
)
const bridgeMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/telemetryBridge.ts', 'telemetry-bridge.mjs')).href
)
const { createTelemetry } = telemetryMod
const { registerTelemetryIpc, TELEMETRY_CHANNELS } = ipcMod
const { setTelemetrySink, recordChatSuccess } = bridgeMod

const r = new Recorder('本地埋点（白名单 / 可关 / 轮转 / 汇总 / 首答 / IPC 真实形状）')

function makeDataDir(name) {
  const dir = join(TMP, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function eventFiles(dataDir, maxFiles = 3) {
  const target = join(dataDir, 'telemetry', 'events.jsonl')
  const files = [target]
  for (let index = 1; index <= maxFiles; index += 1) files.push(`${target}.${index}`)
  return files.filter((file) => existsSync(file))
}

function readLines(dataDir, maxFiles = 3) {
  return eventFiles(dataDir, maxFiles)
    .flatMap((file) => readFileSync(file, 'utf8').split('\n').filter(Boolean))
    .map((line) => JSON.parse(line))
}

// ── T1 白名单 + 截断：非白名单/嵌套/NaN 丢弃，白名单字符串截到 80 ──
await r.check('T1', 'record：白名单字段截断 80；未知字段/嵌套/NaN 丢弃', async () => {
  const dataDir = makeDataDir('whitelist')
  const svc = createTelemetry({ dataDir: () => dataDir, appVersion: '9.9.9', now: () => 1_700_000_000_000 })
  svc.record('first_chat_success', {
    model: 'm'.repeat(200),
    totalMs: 1200,
    ttftMs: Number.NaN,
    secret: 'sk-should-not-land',
    nested: { a: 1 },
    list: ['x']
  })
  const lines = readLines(dataDir)
  assertEq(lines.length, 1, '应只写一条')
  assertEq(lines[0].name, 'first_chat_success', '事件名')
  assertEq(lines[0].model.length, 80, '白名单字符串应截断到 80')
  assertEq(lines[0].totalMs, 1200, '合法数字保留')
  assert(!('ttftMs' in lines[0]), 'NaN 应被丢弃')
  for (const key of ['secret', 'nested', 'list']) assert(!(key in lines[0]), `不得落盘 ${key}`)
  assert(!readFileSync(join(dataDir, 'telemetry', 'events.jsonl'), 'utf8').includes('sk-should-not-land'), '不得出现密钥')
  return '截断 80 + 未知字段/嵌套/NaN 丢弃'
})

// ── T2 非法事件名直接忽略 ──
await r.check('T2', '非法事件名不写盘', async () => {
  const dataDir = makeDataDir('bad-name')
  const svc = createTelemetry({ dataDir: () => dataDir })
  svc.record('not_an_event', { foo: 1 })
  assertEq(readLines(dataDir).length, 0, '不应写任何行')
  return 'unknown 事件名被忽略'
})

// ── T3 可关：关闭后停止写入；config 损坏按关闭处理（隐私 fail-closed） ──
await r.check('T3', '可关：关闭停止写入；config 损坏 → 视为关闭', async () => {
  const dataDir = makeDataDir('toggle')
  const svc = createTelemetry({ dataDir: () => dataDir })
  assertEq(svc.isEnabled(), true, '无 config 时默认开启')
  svc.record('session_start', {})
  svc.setEnabled(false)
  assertEq(svc.isEnabled(), false, '关闭后为 false')
  svc.record('session_start', {})
  assertEq(readLines(dataDir).length, 1, '关闭期间不应新增事件')

  // config 损坏：不能静默恢复采集
  writeFileSync(join(dataDir, 'telemetry', 'config.json'), '{ 这不是 JSON', 'utf8')
  assertEq(svc.isEnabled(), false, '损坏 config 应按关闭处理（fail-closed）')
  svc.record('session_start', {})
  assertEq(readLines(dataDir).length, 1, '损坏时也不写')

  svc.setEnabled(true)
  assertEq(svc.isEnabled(), true, '重新开启生效')
  svc.record('session_start', {})
  assertEq(readLines(dataDir).length, 2, '重开后恢复写入')
  return '关闭 / 损坏 fail-closed / 重开'
})

// ── T4 轮转：按 maxFiles 保留，summary 与磁盘一致 ──
await r.check('T4', '轮转：maxBytes 滚动；summary 按 maxFiles 读取不丢计数', async () => {
  const dataDir = makeDataDir('rotate')
  const svc = createTelemetry({ dataDir: () => dataDir, maxBytes: 300, maxFiles: 3 })
  for (let index = 0; index < 12; index += 1) svc.record('session_start', {})
  assert(existsSync(join(dataDir, 'telemetry', 'events.jsonl.1')), '应产生轮转文件 .1')
  assertEq(svc.summary().events, 12, '12 条事件都应可统计')

  const dataDir5 = makeDataDir('rotate5')
  const svc5 = createTelemetry({ dataDir: () => dataDir5, maxBytes: 200, maxFiles: 5 })
  for (let index = 0; index < 60; index += 1) svc5.record('session_start', {})
  const onDisk = readLines(dataDir5, 5).length
  assertEq(svc5.summary().events, onDisk, `maxFiles=5 时 summary 应等于磁盘事件数（${onDisk}）`)
  return `maxFiles=3/5 口径一致（磁盘 ${onDisk} 条）`
})

// ── T5 汇总：首启/会话/7 日复启/首答 ──
await r.check('T5', 'summary：首启、会话、7 日复启、首答（流式 TTFT）', async () => {
  const dataDir = makeDataDir('summary')
  let clock = Date.parse('2026-11-01T00:00:00.000Z')
  const svc = createTelemetry({ dataDir: () => dataDir, now: () => clock })
  svc.startSession()
  assertEq(svc.summary().sessions, 1, '首启记一次 session')
  assertEq(svc.summary().returnedAfter7d, false, '首启当天不算 7 日复启')

  clock += 8 * 86_400_000
  svc.startSession()
  let summary = svc.summary()
  assertEq(summary.sessions, 2, '第二次启动累计')
  assertEq(summary.distinctDays, 2, '两个不同自然日')
  assertEq(summary.returnedAfter7d, true, '第 8 天复启应命中')
  assertEq(summary.daysSinceFirst, 8, '已用天数')
  assert(summary.firstChat === null, '没聊天事件时为空')

  svc.record('first_chat_success', { ttftMs: 1500, totalMs: 9000, model: 'deepseek-chat', stream: true })
  summary = svc.summary()
  assertEq(summary.firstChat.ttftMs, 1500, '流式 TTFT 落盘')
  assertEq(summary.firstChat.totalMs, 9000, '总时长落盘')
  assertEq(summary.firstChat.stream, true, 'stream 标记')
  assertEq(svc.hasFirstChat(), true, 'hasFirstChat 轻量查询为真')
  svc.record('gateway_ready', { spawnToReadyMs: 79000 })
  svc.record('gateway_ready', { spawnToReadyMs: 450000, readyMetric: 'core-ready' })
  summary = svc.summary()
  assertEq(summary.gateway.samples, 1, '只统计 core-ready 口径样本')
  assertEq(summary.gateway.p50Ms, 450000, '旧 /health 样本不混入 p50')
  return '1 天用 1 次、第 8 天复启 → returnedAfter7d=true'
})

// ── T6 安装成功率：从既有审计 JSONL 汇总 ──
await r.check('T6', 'pluginAudit：从 plugin-audit.log 汇总 install/update 成功率', async () => {
  const dataDir = makeDataDir('audit')
  writeFileSync(
    join(dataDir, 'plugin-audit.log'),
    [
      { at: '2026-11-01T00:00:00Z', action: 'install', id: 'a', ok: true },
      { at: '2026-11-01T00:01:00Z', action: 'install', id: 'b', ok: false, code: 'PLUGIN_PACKAGE_INVALID' },
      { at: '2026-11-01T00:02:00Z', action: 'update', id: 'a', ok: true },
      { at: '2026-11-01T00:03:00Z', action: 'uninstall', id: 'a', ok: true }
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
    'utf8'
  )
  const summary = createTelemetry({ dataDir: () => dataDir }).summary()
  assertEq(summary.pluginAudit.attempts, 3, 'install+update 计 3 次')
  assertEq(summary.pluginAudit.ok, 2, '成功 2')
  assertEq(summary.pluginAudit.failed, 1, '失败 1')
  assert(Math.abs(summary.pluginAudit.successRate - 2 / 3) < 1e-9, '成功率 2/3')
  assertEq(summary.pluginAudit.byAction.uninstall, 1, '卸载只计数、不进成功率')
  return 'install/update 3 次 → 66.7%'
})

// ── T7 坏文件不炸；summary 不含绝对路径 ──
await r.check('T7', '坏事件行跳过；summary 不泄漏绝对路径', async () => {
  const dataDir = makeDataDir('corrupt')
  const telemetryDir = join(dataDir, 'telemetry')
  mkdirSync(telemetryDir, { recursive: true })
  writeFileSync(
    join(telemetryDir, 'events.jsonl'),
    `${JSON.stringify({ at: '2026-11-01T00:00:00Z', name: 'session_start' })}\n这不是 JSON\n{"at":1}\n`,
    'utf8'
  )
  const summary = createTelemetry({ dataDir: () => dataDir, now: () => Date.parse('2026-11-02T00:00:00Z') }).summary()
  assertEq(summary.sessions, 1, '只统计合法事件')
  assert(!JSON.stringify(summary).includes(dataDir), '汇总不得包含绝对路径')
  return '坏行跳过 + 无路径泄漏'
})

// ── T8 IPC：必须模拟 Electron 的 (event, ...args) 真实形状 ──
await r.check('T8', 'IPC：真实 (event, payload) 形状；非法入参 VALIDATION_ERROR', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  let enabled = true
  registerTelemetryIpc(fakeIpc, {
    summary: () => ({ sessions: 2, enabled }),
    isEnabled: () => enabled,
    setEnabled: (value) => {
      enabled = value
    }
  })
  assertEq(handlers.size, 2, '注册两条通道')

  const summary = handlers.get(TELEMETRY_CHANNELS.summary)({ sender: 'fake' })
  assertEq(summary.ok, true, 'summary ok')
  assertEq(summary.data.sessions, 2, 'summary data')

  // 真实 Electron 形状：第一个参数是 event
  const good = handlers.get(TELEMETRY_CHANNELS.configSet)({ sender: 'fake' }, false)
  assertEq(good.ok, true, '合法入参成功（带上 event 参数）')
  assertEq(good.data.enabled, false, '开关已生效')

  const bad = handlers.get(TELEMETRY_CHANNELS.configSet)({ sender: 'fake' }, 'yes')
  assertEq(bad.ok, false, '非法入参应失败')
  assertEq(bad.error.code, 'VALIDATION_ERROR', '按 code 拒绝')

  // 写失败必须可见（不能静默"关掉了"）
  const failing = new Map()
  registerTelemetryIpc(
    { handle: (channel, listener) => failing.set(channel, listener) },
    {
      summary: () => ({}),
      isEnabled: () => true,
      setEnabled: () => {
        throw new Error('EACCES')
      }
    }
  )
  const writeFail = failing.get(TELEMETRY_CHANNELS.configSet)({ sender: 'fake' }, false)
  assertEq(writeFail.ok, false, '写失败应回 ok:false')
  return 'event 形状 + VALIDATION_ERROR + 写失败可见'
})

// ── T9 首答桥：只记第一次；流式才有 TTFT；未注入 no-op ──
await r.check('T9', '首答桥：只记一次；非流式不写 TTFT；未注入 no-op', async () => {
  const dataDir = makeDataDir('bridge')
  const svc = createTelemetry({ dataDir: () => dataDir, now: () => 1_700_000_000_000 })
  setTelemetrySink(svc)
  recordChatSuccess({ ttftMs: 1200, totalMs: 5000, model: 'deepseek-chat', stream: true })
  const first = svc.summary().firstChat
  assert(first !== null, '应记录首答')
  assertEq(first.ttftMs, 1200, 'TTFT 落盘')
  assertEq(first.stream, true, 'stream 标记')

  recordChatSuccess({ ttftMs: 999, totalMs: 999, model: 'deepseek-chat', stream: true })
  assertEq(svc.summary().events, 1, '同一进程内重复调用不写第二条')

  setTelemetrySink(svc) // 模拟新进程
  recordChatSuccess({ totalMs: 888, stream: false })
  assertEq(svc.summary().events, 1, '跨进程也不重复记首答')

  // 非流式首答：只有总时长，ttftMs 必须为空
  const dataDir2 = makeDataDir('bridge-nonstream')
  const svc2 = createTelemetry({ dataDir: () => dataDir2 })
  setTelemetrySink(svc2)
  recordChatSuccess({ totalMs: 5000, stream: false })
  const nonStream = svc2.summary().firstChat
  assertEq(nonStream.ttftMs, null, '非流式不得把总时长冒充 TTFT')
  assertEq(nonStream.totalMs, 5000, '总时长保留')

  setTelemetrySink(null)
  recordChatSuccess({ totalMs: 1 })
  return '只记一次 + 非流式无 TTFT + 未注入 no-op'
})

// ── T10 接线静态核对（页面/路由/preload/宿主/两条首答路径） ──
await r.check('T10', '生产接线：页面/路由/preload/IPC/网关/首答两条路径都在', async () => {
  const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
  assert(read('src/renderer/main.ts').includes("'/metrics'"), '路由应注册 /metrics')
  assert(read('src/renderer/main.ts').includes('Metrics.vue'), '路由应指向 Metrics.vue')
  assert(read('src/App.vue').includes("to: '/metrics'"), '导航应有运行指标入口')
  assert(read('electron/preload/index.ts').includes("'telemetry:summary'"), 'preload 应暴露 telemetry.summary')
  assert(read('electron/preload/index.ts').includes("'telemetry:config:set'"), 'preload 应暴露 telemetry.setEnabled')
  assert(read('src/views/Metrics.vue').includes('telemetry.setEnabled'), '页面应真的调用开关 API')
  const host = read('electron/main/index.ts')
  assert(host.includes('registerTelemetryIpc('), '宿主应注册指标 IPC')
  assert(host.includes('telemetry.startSession()'), '启动应记录会话')
  assert(host.includes('setTelemetrySink(telemetry)'), '应注入首答桥 sink')
  const logForwarding = read('electron/main/startup/logForwarding.ts')
  assert(logForwarding.includes("record('gateway_ready'"), '网关就绪应埋点（logForwarding 接线）')
  const gateway = read('electron/main/gatewayClient.ts')
  assert(gateway.includes('stream: true'), '流式首答应标记 stream')
  assert(gateway.includes('stream: false'), '非流式首答应标记 stream=false')
  return '页面/路由/导航/preload/IPC/会话/网关/首答 全在'
})

// ── T11 首启 meta 抗轮转（不能从可轮转事件反推安装日） ──
await r.check('T11', '首启 meta 抗轮转：清掉事件日志后安装日不漂移', async () => {
  const dataDir = makeDataDir('meta')
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const svc = createTelemetry({ dataDir: () => dataDir, maxBytes: 300, maxFiles: 3, now: () => clock })
  svc.startSession()
  const firstLaunch = svc.summary().firstLaunchAt
  assert(firstLaunch !== null, '首启应写入')

  // 制造大量事件把早期事件全部挤出保留窗口
  for (let index = 0; index < 40; index += 1) svc.record('session_start', {})
  clock += 8 * 86_400_000
  svc.startSession()
  const summary = svc.summary()
  assertEq(summary.firstLaunchAt, firstLaunch, '安装日不得随轮转漂移')
  assertEq(summary.daysSinceFirst, 8, '已用天数仍正确')
  assertEq(summary.returnedAfter7d, true, '7 日复启仍可判定')
  return '40 条事件后安装日/天数/7 日复启都稳定'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-telemetry.json'), result)
console.log('结果已写入 test/accept-result-telemetry.json')
process.exit(ok ? 0 : 1)
