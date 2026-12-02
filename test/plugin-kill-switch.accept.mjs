// test/plugin-kill-switch.accept.mjs —— C8 第三方插件总开关（kill switch）
//
// 对抗审查 F1 要求：不能只测状态文件与字符串，必须用真实 createPluginRuntime + FakeChild
// 证明 —— 开启后运行中的隔离进程被停、启动/回滚被拒且带 PLUGIN_KILL_SWITCH 码；预置开关
// 文件时 init 不 fork；关闭后可重新启动。
//
// 零 npm 依赖：node: 内置 + test/_lib.mjs。

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  waitFor
} from './_lib.mjs'

const installer = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'installer-kill-switch.mjs', {
      externals: ['adm-zip']
    })
  ).href
)
const runtimeMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginRuntime.ts', 'runtime-kill-switch.mjs', {
      stubElectron: true,
      externals: ['adm-zip']
    })
  ).href
)
const errorsMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/errors.ts', 'errors-kill-switch.mjs')).href
)

class FakeChild extends EventEmitter {
  sent = []
  killed = false
  postMessage(m) {
    this.sent.push(m)
  }
  kill() {
    this.killed = true
    this.emit('exit', 0)
  }
}

const driveReady = async (child) => {
  await waitFor(() => child, { timeout: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  child.emit('message', { type: 'ready', version: '5.0.0' })
  await waitFor(() => child.sent.find((m) => m.type === 'activate'), { timeout: 5000 })
  child.emit('message', { type: 'activated' })
}

function createDeps(dir, resources, fork) {
  const handlers = new Map()
  return {
    dataDir: () => dir,
    nodePath: () => process.execPath,
    resourcesRoot: () => resources,
    workDatabase: () => null,
    openLegacyDatabase: () => null,
    hostOps: () => ({}),
    notifications: () => ({}),
    openclaw: () => ({}),
    consent: () => ({ status: async () => ({}), grant: async () => ({}), revoke: async () => ({}) }),
    abort: () => ({ register: () => () => {}, abortAll: () => {} }),
    encryption: {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ''
    },
    ipc: {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel)
    },
    appInfo: () => ({ version: '5.0.0', appPath: repoRoot, resourcesPath: resources, isPackaged: false }),
    subscribeResume: () => () => {},
    broadcast: () => {},
    logger: () => {},
    utilityProcess: { fork },
    __handlers: handlers
  }
}

/** 搭一个「已安装且 enabled 的第三方插件」fixture；runtime.init 会自动启动它 */
function writeInstalledFixture(dir, resources) {
  const pkg = join(dir, 'plugin-packages', 'p', '1.0.0')
  const entry = join(dir, 'plugin-runtime', '5.0.0', 'pluginProcessChild.js')
  mkdirSync(join(resources, 'plugins'), { recursive: true })
  mkdirSync(pkg, { recursive: true })
  mkdirSync(join(dir, 'plugin-runtime', '5.0.0'), { recursive: true })
  writeFileSync(join(pkg, 'main.js'), 'module.exports={}', 'utf8')
  writeFileSync(entry, '// fake child', 'utf8')
  writeFileSync(
    join(dir, 'plugin-install-state.json'),
    JSON.stringify({
      schema: 1,
      plugins: { p: { version: '1.0.0', name: 'P', packageDir: pkg, entry, enabled: true, dataDir: join(dir, 'plugin-data', 'p') } }
    }),
    'utf8'
  )
}

/** 去掉 TS 注释，避免 K7 的静态锁被“只剩注释”骗过 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const r = new Recorder('plugin-kill-switch')
const root = join(tmpDir, 'kill-switch-' + process.pid)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
const dataDir = join(root, 'data')
mkdirSync(dataDir, { recursive: true })
const switchFile = join(dataDir, 'plugin-kill-switch.json')

await r.check('K1', '状态文件语义：默认关→开启→策略拒绝；关闭→放行；坏文件按开启', () => {
  assertEq(installer.isPluginKillSwitchEnabled(dataDir), false, '默认关闭')
  const state = installer.setPluginKillSwitch(dataDir, true, '事故演练')
  assertEq(state.enabled, true, '返回开启态')
  const read = installer.readPluginKillSwitch(dataDir)
  assertEq(read.enabled, true, '文件存在即开启')
  assertEq(read.reason, '事故演练', '原因落盘')
  assertEq(installer.isPluginBlockedByPolicy(dataDir, { keyId: '' }), 'PLUGIN_KILL_SWITCH', '策略拒绝')
  installer.setPluginKillSwitch(dataDir, false)
  assert(!existsSync(switchFile), '关闭后文件删除')
  assertEq(installer.isPluginBlockedByPolicy(dataDir, { keyId: '' }), null, '关闭后放行')
  writeFileSync(switchFile, '{not-json', 'utf8')
  assertEq(installer.readPluginKillSwitch(dataDir).enabled, true, '坏文件按开启（安全优先）')
  installer.setPluginKillSwitch(dataDir, false)
})

await r.check('K2', '审计：kill-switch 动作写入 plugin-audit.log', () => {
  installer.appendPluginAudit(dataDir, { action: 'kill-switch', id: '*', ok: true, version: 'enabled' })
  const lines = readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8').trim().split('\n')
  const last = JSON.parse(lines[lines.length - 1])
  assertEq(last.action, 'kill-switch', '审计动作')
})

await r.check('K3', '错误码登记：PLUGIN_KILL_SWITCH 已进 ERROR_CODES', () => {
  assertEq(errorsMod.ERROR_CODES.PLUGIN_KILL_SWITCH, 'PLUGIN_KILL_SWITCH', '错误码唯一来源包含 kill switch')
})

await r.check('K4', '真实 runtime：开启停掉运行中进程；启动/回滚被拒（带码）；关闭后可重启', async () => {
  const dir = join(root, 'rt-on')
  const resources = join(dir, 'resources')
  writeInstalledFixture(dir, resources)
  const children = []
  let forks = 0
  const deps = createDeps(dir, resources, () => {
    forks += 1
    const c = new FakeChild()
    children.push(c)
    return c
  })
  const call = (channel, payload) => deps.__handlers.get(channel)({}, payload)
  process.env.UMI_PLUGIN_ISOLATION = '1'
  const runtime = runtimeMod.createPluginRuntime(deps)
  try {
    const init = runtime.init()
    await waitFor(() => children[0], { timeout: 5000 })
    await driveReady(children[0])
    await init
    assertEq(runtime.isolatedStatuses().length, 1, 'init 自动启动隔离插件')
    assertEq(runtime.isolatedStatuses()[0].state, 'running', '初始 running')

    // 开启：真实 IPC handler → 停进程 + 审计 + 返回隔离状态（不是内置状态）
    const on = await call('plugin:kill-switch:set', { enabled: true, reason: '事故演练' })
    assertEq(on.ok, true, '开启成功')
    assertEq(on.data.state.enabled, true, '响应态开启')
    assert(Array.isArray(on.data.isolated), '响应带 isolated 隔离状态')
    assertEq(on.data.isolated.length, 0, '开启后隔离列表为空（不是内置插件列表）')
    assert(children[0].killed, '已在运行的隔离进程被停止')
    assertEq(runtime.isolatedStatuses().length, 0, '管理面 isolation 状态为空')
    const audit = JSON.parse(readFileSync(join(dir, 'plugin-audit.log'), 'utf8').trim().split('\n').pop())
    assertEq(audit.action, 'kill-switch', '开启写审计')

    // 启动被拒：错误码必须是 PLUGIN_KILL_SWITCH（渲染端可按 code 分支）
    const start = await call('plugin:isolated:start', { id: 'p' })
    assertEq(start.ok, false, '开启时启动被拒')
    assertEq(start.error.code, 'PLUGIN_KILL_SWITCH', '启动拒绝码')

    // 回滚被拒：总开关语义包含回滚（会换版本）
    const rollback = await call('plugin:rollback', { id: 'p' })
    assertEq(rollback.ok, false, '开启时回滚被拒')
    assertEq(rollback.error.code, 'PLUGIN_KILL_SWITCH', '回滚拒绝码')

    // 关闭：可重新启动，且启动的是新进程
    const off = await call('plugin:kill-switch:set', { enabled: false })
    assertEq(off.ok, true, '关闭成功')
    assertEq(off.data.state.enabled, false, '响应态关闭')
    const forksBefore = forks
    const starting = call('plugin:isolated:start', { id: 'p' })
    await waitFor(() => children.length === forksBefore + 1, { timeout: 5000 })
    await driveReady(children[children.length - 1])
    const started = await starting
    assertEq(started.ok, true, '关闭后可启动')
    assertEq(runtime.isolatedStatuses()[0]?.state, 'running', '关闭后 running')
  } finally {
    process.env.UMI_PLUGIN_ISOLATION = '0'
    await runtime.disposeHost()
  }
})

await r.check('K5', '预置开关文件：init 不 fork；启动拒绝；get 返回开启', async () => {
  const dir = join(root, 'rt-pre')
  const resources = join(dir, 'resources')
  writeInstalledFixture(dir, resources)
  installer.setPluginKillSwitch(dir, true, '预置')
  let forks = 0
  const deps = createDeps(dir, resources, () => {
    forks += 1
    return new FakeChild()
  })
  const call = (channel, payload) => deps.__handlers.get(channel)({}, payload)
  process.env.UMI_PLUGIN_ISOLATION = '1'
  const runtime = runtimeMod.createPluginRuntime(deps)
  try {
    await runtime.init()
    await new Promise((resolve) => setTimeout(resolve, 60))
    assertEq(forks, 0, '开关开启时 init 不得 fork')
    assertEq(runtime.isolatedStatuses().length, 0, '无隔离进程')
    const got = await call('plugin:kill-switch:get')
    assertEq(got.ok, true, 'get 成功')
    assertEq(got.data.state.enabled, true, 'get 回开启态')
    assertEq(got.data.isolated.length, 0, 'get 隔离列表为空')
    const start = await call('plugin:isolated:start', { id: 'p' })
    assertEq(start.ok, false, '启动被拒')
    assertEq(start.error.code, 'PLUGIN_KILL_SWITCH', '启动拒绝码')
  } finally {
    process.env.UMI_PLUGIN_ISOLATION = '0'
    await runtime.disposeHost()
  }
})

await r.check('K6', '静态接线锁（剥注释后）：安装单源闸门 / UI 刷新隔离状态 / preload 通道', () => {
  const installerSrc = stripComments(readFileSync(join(repoRoot, 'electron/main/services/pluginInstaller.ts'), 'utf8'))
  assert(installerSrc.includes('if (isPluginKillSwitchEnabled(options.dataDir))'), '安装闸门走单一来源')
  const runtimeSrc = stripComments(readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8'))
  assert(runtimeSrc.includes('PLUGIN_IPC.killSwitchGet'), 'get 通道注册')
  assert(runtimeSrc.includes('PLUGIN_IPC.killSwitchSet'), 'set 通道注册')
  assert(/PLUGIN_IPC\.killSwitchSet[\s\S]{0,1200}stopAll\(\)/.test(runtimeSrc), '开启时停掉运行中进程')
  assert(runtimeSrc.includes('error.code = blocked'), '启动被拒时带 code')
  const preloadSrc = stripComments(readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8'))
  assert(preloadSrc.includes('PLUGIN_IPC.killSwitchGet'), 'preload 暴露 get')
  assert(preloadSrc.includes('PLUGIN_IPC.killSwitchSet'), 'preload 暴露 set')
  const uiSrc = stripComments(readFileSync(join(repoRoot, 'src/views/PluginManager.vue'), 'utf8'))
  assert(uiSrc.includes('setKillSwitch'), '管理页调用 setKillSwitch')
  assert(uiSrc.includes('killSwitchConfirmVisible'), '开启前二次确认')
  assert(/async function reload[\s\S]{0,1600}loadIsolated\(\)/.test(uiSrc), '刷新同时刷新隔离插件状态')
})

rmSync(root, { recursive: true, force: true })
const result = r.toJSON()
const ok = printResult(result)
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)