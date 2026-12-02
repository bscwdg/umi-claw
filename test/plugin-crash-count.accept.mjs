// test/plugin-crash-count.accept.mjs —— C8 运营最小集：隔离插件崩溃计数/退出归因
//
// C1 非主动退出累加 crashCount，lastExit 记录 code/at，状态 crashed。
// C2 达到 crashLimit 后熔断 disabled，计数不再增加。
// C3 主动 stop 不算崩溃（intentionalExit）。
// C4 管理面 statuses 暴露 crashCount/lastExit；runtime kill-switch 沿用 statuses。
//
// 用法：node test/plugin-crash-count.accept.mjs

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, waitFor, writeJson } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('electron/main/kernel/pluginSupervisor.ts', 'c-crash-supervisor.mjs')).href)
const r = new Recorder('plugin-crash-count')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

class FakeChild extends EventEmitter {
  sent = []
  pid = 1234
  postMessage(message) {
    this.sent.push(message)
  }
  kill() {
    this.emit('exit', 0)
  }
}

function makeSupervisor(overrides = {}) {
  const children = []
  const sup = new mod.PluginSupervisor({
    fork: () => {
      const child = new FakeChild()
      children.push(child)
      return child
    },
    hostVersion: '5.0.0',
    backoffMs: [10],
    crashWindowMs: 60_000,
    crashLimit: 2,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 500,
    logger: () => undefined,
    ...overrides
  })
  return { sup, children }
}

async function drive(child) {
  child.emit('message', { type: 'ready', version: '5.0.0' })
  await waitFor(() => child.sent.find((m) => m.type === 'activate'), { timeout: 1000 })
  child.emit('message', { type: 'activated' })
  await waitFor(() => child.sent.find((m) => m.type === 'activate'), { timeout: 1000 })
}

const spec = {
  pluginId: 'p',
  entry: 'entry.js',
  mainPath: 'main.js',
  dataDir: 'data',
  hostVersion: '5.0.0'
}

await r.check('C1', '非主动退出 → crashed + crashCount/lastExit', async () => {
  const { sup, children } = makeSupervisor()
  const started = sup.start(spec)
  await waitFor(() => children.length === 1, { timeout: 1000 })
  await drive(children[0])
  await started
  assertEq(sup.state, 'running', '启动成功')
  children[0].emit('exit', 7)
  await waitFor(() => sup.crashCount === 1, { timeout: 1000 })
  assertEq(sup.state, 'crashed', '状态 crashed')
  assertEq(sup.lastExitInfo.code, 7, '退出码归因')
  assert(sup.lastExitInfo.at > 0, '退出时间')
  assertEq(sup.lastExitInfo.reason, 'crash', '归因 reason=crash')
  await sup.stop()
  return '崩溃计数 ✓'
})

await r.check('C2', '达到 crashLimit → disabled 熔断，计数封顶', async () => {
  const { sup, children } = makeSupervisor({ crashLimit: 2 })
  const started = sup.start(spec)
  await waitFor(() => children.length === 1, { timeout: 1000 })
  await drive(children[0])
  await started

  children[0].emit('exit', 1)
  await waitFor(() => sup.crashCount === 1, { timeout: 1000 })
  // 等 backoff 自动重拉
  await waitFor(() => children.length === 2, { timeout: 2000 })
  await drive(children[1])
  children[1].emit('exit', 1)
  await waitFor(() => sup.state === 'disabled', { timeout: 2000 })
  assertEq(sup.crashCount, 2, '两次崩溃')
  assertEq(sup.lastExitInfo.code, 1, '最近归因 code=1')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assertEq(sup.crashCount, 2, 'disabled 后计数不再增加')
  return '熔断计数 ✓'
})

await r.check('C3', '主动 stop 不算崩溃', async () => {
  const { sup, children } = makeSupervisor({ stopTimeoutMs: 50 })
  const started = sup.start(spec)
  await waitFor(() => children.length === 1, { timeout: 1000 })
  await drive(children[0])
  await started
  await sup.stop()
  assertEq(sup.crashCount, 0, '主动停止不计数')
  assertEq(sup.lastExitInfo, null, '无退出归因')
  return '主动停止 ✓'
})

await r.check('C4', '管理面/运行时接线：statuses 暴露 crashCount/lastExit', () => {
  const mgr = read('electron/main/services/pluginIsolationManager.ts')
  assert(/crashCount: supervisor\.crashCount/.test(mgr), 'statuses 映射 crashCount')
  assert(/lastExit: supervisor\.lastExitInfo/.test(mgr), 'statuses 映射 lastExit')
  const runtime = read('electron/main/services/pluginRuntime.ts')
  assert(/isolated: isolationManager\?\.statuses\(\)/.test(runtime), 'kill-switch:get 复用 isolated statuses')
  return '管理面接线 ✓'
})

await r.check('C5', '启动期退出：记归因但不计崩溃预算', async () => {
  const { sup, children } = makeSupervisor()
  const started = sup.start(spec)
  await waitFor(() => children.length === 1, { timeout: 1000 })
  children[0].emit('exit', 1)
  await waitFor(() => sup.state === 'disabled', { timeout: 1000 })
  await started.catch(() => undefined)
  assertEq(sup.crashCount, 0, '启动失败不计入崩溃')
  assertEq(sup.lastExitInfo.code, 1, '仍记录退出码')
  assertEq(sup.lastExitInfo.reason, 'startup', '归因 reason=startup')
  return '启动期归因 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-crash-count.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
