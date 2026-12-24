// test/startup-log-forwarding.accept.mjs —— C 小债：index.ts 拆分第一刀（日志/状态转发）
//
// L1 行为：claw log / channel log / download progress 转发到窗口；无窗口不崩也不播报。
// L2 状态：全量字段转发；停止时播报；telemetry gateway_ready 按 startedAt 只记一次。
// L3 index 接线：从 startup/logForwarding.ts 引入并只剩薄包装，行数下降。
// L4 文档：PLAN 记录 index.ts 拆分进度。
//
// 用法：node test/startup-log-forwarding.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/logForwarding.ts', 'c-log-forwarding.mjs')).href
)
const { mergeLogEntries } = await import(
  pathToFileURL(bundleEntry('src/views/logsMerge.ts', 'logs-merge.mjs')).href
)
const r = new Recorder('startup-log-forwarding')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function makeHarness(options = {}) {
  const sent = []
  const voice = []
  const telemetry = []
  const handlers = { claw: {}, channel: {}, download: {} }
  const win = options.noWindow
    ? null
    : {
        isDestroyed: () => false,
        webContents: { send: (channel, payload) => sent.push({ channel, payload }) }
      }
  const forwarding = mod.createLogForwarding({
    getWindow: () => win,
    clawManager: {
      getStatus: () => options.status ?? { ready: true, startedAt: 1, startupMs: 1200, maintenance: null },
      on: (event, handler) => {
        handlers.claw[event] = handler
        return {}
      }
    },
    channelManager: {
      on: (event, handler) => {
        handlers.channel[event] = handler
        return {}
      }
    },
    downloadManager: {
      on: (event, handler) => {
        handlers.download[event] = handler
        return {}
      }
    },
    telemetry: options.telemetry === false ? undefined : { record: (event, props) => telemetry.push([event, props]) },
    triggerVoiceAutoSpeak: async (text) => {
      voice.push(text)
    }
  })
  forwarding.setup()
  return { sent, voice, telemetry, handlers }
}

await r.check('L1', '转发：claw/channel 日志、download 进度都进窗口；无窗口不崩', () => {
  const h = makeHarness()
  h.handlers.claw.log('line-a', 'stdout')
  h.handlers.channel.log('line-b', 'stderr')
  h.handlers.download.progress({ percent: 42 })
  assertEq(h.sent.length, 3, '三条消息')
  assertEq(h.sent[0].channel, 'claw:log', 'claw 日志通道')
  assertEq(h.sent[0].payload.line, 'line-a', 'claw 日志内容')
  assertEq(typeof h.sent[0].payload.time, 'number', 'claw 日志带时间戳')
  assertEq(h.sent[1].channel, 'claw:log', 'channel 日志通道')
  assertEq(h.sent[1].payload.type, 'stderr', 'channel 日志类型')
  assertEq(h.sent[2].channel, 'env:progress', '下载进度通道')
  assertDeepEq(h.sent[2].payload, { percent: 42 }, '下载进度内容')
  h.handlers.claw.log('line-c', 'stdout', 123456)
  assertEq(
    h.sent[3].payload.time,
    123456,
    'claw 日志沿用环形缓冲同一时间戳（历史/实时去重不依赖各自 Date.now()）'
  )

  const noWin = makeHarness({ noWindow: true, status: { ready: false } })
  noWin.handlers.claw.log('x', 'stdout')
  noWin.handlers.channel.log('y', 'stdout')
  noWin.handlers.download.progress({})
  noWin.handlers.claw.statusChange(false, undefined)
  assertEq(noWin.sent.length, 0, '无窗口不发送')
  assertEq(noWin.voice.length, 0, '无窗口不播报')
  const clawSource = read('electron/main/clawManager.ts')
  const emitCalls = clawSource.match(/this\.emit\('log'[^\n]*/g) ?? []
  assertEq(emitCalls.length, 4, 'clawManager 共 4 处日志 emit')
  assert(
    emitCalls.every((line) => line.includes('entry.time')),
    '每处日志 emit 都带环形缓冲 entry.time（否则历史/实时去重回归测试抓不到）'
  )
  const a = { line: 'same', type: 'stdout', time: 10 }
  const b = { line: 'other', type: 'stderr', time: 20 }
  const merged = mergeLogEntries([a, b], [a, b])
  assertEq(merged.length, 2, '历史与实时重合段折叠为 2 条')
  const dup = mergeLogEntries([a, a], [a])
  assertEq(dup.length, 2, '同毫秒同文案真重复保留 2 条')
  assertDeepEq(
    mergeLogEntries([b, a], []).map((entry) => entry.time),
    [10, 20],
    '反向输入也按时间排序'
  )
  const logsVue = read('src/views/Logs.vue')
  assert(logsVue.includes('mergeLogEntries(logs, clawStore.logs)'), 'Logs.vue 调用合并 helper')
  assert(
    logsVue.includes('clawStore.clearLogs()') && logsVue.includes('ordered.forEach('),
    '合并结果回填 store（去重后不再重复追加）'
  )
  return '日志/进度转发 ✓'
})

await r.check('L2', '状态：全量字段转发；停止播报；gateway_ready 按 startedAt 只记一次', async () => {
  const h = makeHarness({
    status: {
      ready: true,
      starting: false,
      startedAt: 100,
      startupMs: 1234.6,
      maintenance: { active: true },
      bootPhase: 'ready',
      estimateStartupMs: 900
    }
  })
  h.handlers.claw.statusChange(true, 3213)
  assertEq(h.sent.length, 1, '状态一次')
  const status = h.sent[0].payload
  assertEq(status.running, true, 'running')
  assertEq(status.port, 3213, 'port')
  assertDeepEq(status.maintenance, { active: true }, 'maintenance')
  assertEq(status.bootPhase, 'ready', 'bootPhase')
  assertEq(status.estimateStartupMs, 900, 'estimateStartupMs')
  assertEq(status.ready, true, 'ready')
  assertEq(status.starting, false, 'starting')
  assertEq(status.startedAt, 100, 'startedAt')
  assertEq(status.startupMs, 1234.6, 'startupMs')
  assertDeepEq(
    h.telemetry,
    [['gateway_ready', { spawnToReadyMs: 1235, readyMetric: 'core-ready' }]],
    'ready 记录一次且四舍五入，并标记 core-ready 口径'
  )

  h.handlers.claw.statusChange(true, 3213)
  assertEq(h.telemetry.length, 1, '同一 startedAt 不重复记录')

  h.handlers.claw.statusChange(false, undefined)
  await Promise.resolve()
  assertEq(h.voice[0], 'OpenClaw 已停止', '停止播报')

  // telemetry 与窗口无关：无窗口仍应记录 gateway_ready（现有实现把记点放在窗口判断外）
  const noWin = makeHarness({ noWindow: true, status: { ready: true, startedAt: 7, startupMs: 500 } })
  noWin.handlers.claw.statusChange(true, 1)
  assertDeepEq(
    noWin.telemetry,
    [['gateway_ready', { spawnToReadyMs: 500, readyMetric: 'core-ready' }]],
    '无窗口仍记录 ready'
  )
  assertEq(noWin.sent.length, 0, '无窗口不推送')

  const noTel = makeHarness({ telemetry: false })
  noTel.handlers.claw.statusChange(true, 1)
  assertEq(noTel.telemetry.length, 0, '无 telemetry 不崩')
  return '状态转发/去重 ✓'
})

await r.check('L3', 'index 接线：只留薄包装并引用 startup/logForwarding.ts，行数下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/logForwarding'"), 'index 引入拆分模块')
  assert(/function setupLogForwarding\(\): void \{\n  createLogForwarding\(\{/.test(index), 'index 只剩薄包装')
  assert(!/const logHandler = \(line: string, type: 'stdout' \| 'stderr'\)/.test(index), '旧转发实现已移出')
  assert(/setupLogForwarding\(\)/.test(index), '启动仍调用 setupLogForwarding')
  // 旧监听必须全部移出：index 不得再直接绑定这三类事件（否则重复推送）
  // statusChange 还用于托盘菜单 updateMenu，故只禁日志/下载的重复绑定
  for (const forbidden of ["clawManager.on('log'", "channelManager.on('log'", "downloadManager.on('progress'"]) {
    assert(!index.includes(forbidden), `index 不应再绑定 ${forbidden}`)
  }
  assert(!index.includes("send('claw:log'") && !index.includes("webContents.send('claw:log'"), 'index 不再直接发 claw:log')
  const lines = index.replace(/\n$/, '').split('\n').length
  assert(lines <= 2360, `index 行数下降（${lines} <= 2360）`)
  return `index 拆分（${lines} 行）✓`
})

await r.check('L4', '文档：PLAN 记录 index.ts 拆分进度', () => {
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/index\.ts 拆分.*✅|✅.*index\.ts 拆分|C 宿主契约债：index\.ts 拆分/.test(plan), 'PLAN 记录 index.ts 拆分')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-log-forwarding.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
