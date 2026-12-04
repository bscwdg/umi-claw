// test/plugin-host-contract.accept.mjs —— A3a：ctx.host 公开/内部拆分
//
// H1 类型：PluginHostPublicInfo 精确字段集只有 version/platform；internal 继承并加
//    dataDir/paths/onResume；kernel PluginContext.host 是 internal。
// H2 SDK public：ctx.host 用公开类型；不出现 dataDir/paths/onResume；DB 公开面不含 path/request/backup。
// H3 isolated child：ctx.host 字面量只有 version/platform；init 载荷不含 dataDir。
// H4 官方运行时：host 含 dataDir/paths；onResume 可订阅/取消。
// H5 第三方 child 运行时：ctx.host keys 精确 ['platform','version']；ctx.id/version 有值；
//    ctx.config 无条件注入（config 不是第三方可申请服务，不能再用 services 门控）。
// H6 服务错误不漏宿主绝对路径（db.migrate 无 migrations）。
// H7 文档：第三方 ctx.host 不含 dataDir/paths；cwd 前缀泄露登记为已知边界。
//
// 用法：node test/plugin-host-contract.accept.mjs

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleCjs,
  bundleEntry,
  printResult,
  repoRoot,
  resolveNodePath,
  waitFor,
  writeJson
} from './_lib.mjs'

const kernelMod = await import(pathToFileURL(bundleEntry('electron/main/kernel/index.ts', 'a3a-host-kernel.mjs')).href)
const { PluginHost, PluginRegistry } = kernelMod

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
const r = new Recorder('plugin-host-contract')

function createFakeIpc() {
  const handlers = new Map()
  return {
    handlers,
    handle: (channel, handler) => {
      if (handlers.has(channel)) throw new Error(`重复 handler：${channel}`)
      handlers.set(channel, handler)
    },
    removeHandler: (channel) => handlers.delete(channel)
  }
}

function publicFieldNames(block) {
  return [...block.matchAll(/^\s{2}([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1])
}

await r.check('H1', '类型拆分：公开面精确字段集只有 version/platform；internal 继承并加 dataDir/paths/onResume', () => {
  const src = read('electron/main/kernel/plugin.ts')
  const pubStart = src.indexOf('export interface PluginHostPublicInfo')
  const pubEnd = src.indexOf('export interface PluginHostInternalInfo')
  assert(pubStart >= 0 && pubEnd > pubStart, '公开/内部接口存在')
  const publicBlock = src.slice(pubStart, pubEnd)
  assertDeepEq(publicFieldNames(publicBlock), ['version', 'platform'], '公开面字段精确')
  assert(!/dataDir|paths|onResume|nodePath|appPath|resourcesPath/.test(publicBlock), '公开面不含内部字段')
  assert(/export interface PluginHostInternalInfo extends PluginHostPublicInfo/.test(src), 'internal 继承公开面')
  const internalBlock = src.slice(pubEnd, src.indexOf('/** 兼容别名'))
  assert(internalBlock.includes('dataDir: string') && internalBlock.includes('paths: {'), 'internal 含 dataDir/paths')
  assert(internalBlock.includes('onResume?'), 'internal 含 onResume')
  assert(/readonly host: PluginHostInternalInfo/.test(src), 'kernel PluginContext.host 是 internal')
  const index = read('electron/main/kernel/index.ts')
  assert(index.includes('PluginHostPublicInfo') && index.includes('PluginHostInternalInfo'), 'kernel index 导出两类型')
  return '类型拆分 ✓'
})

await r.check('H2', 'SDK 公开面：ctx.host 用公开类型；无内部字段；DB 公开面无 path/request/backup', () => {
  const pub = read('plugin-sdk/src/public.ts')
  assert(/PluginHostPublicInfo as KernelPluginHostPublicInfo/.test(pub), 'SDK 引用公开 host 类型')
  assert(/readonly host: KernelPluginHostPublicInfo/.test(pub), 'ctx.host 使用公开类型')
  const contextBlock = pub.slice(pub.indexOf('export interface PluginContextV1'), pub.indexOf('export interface PluginModuleV1'))
  assert(!contextBlock.includes('dataDir'), '公开 context 不含 dataDir')
  assert(!/paths?\s*[?:]/.test(contextBlock), '公开 context 不含 path/paths')
  assert(!contextBlock.includes('onResume'), '公开 context 不含 onResume')
  const dbBlock = pub.slice(pub.indexOf('export type PluginDbApiV1'), pub.indexOf('/** v1 公开上下文'))
  for (const forbidden of ['path', 'request', 'backup']) {
    assert(!new RegExp(`['"]${forbidden}['"]`).test(dbBlock), `公开 DB 面不含 ${forbidden}`)
  }
  return 'SDK 公开面 ✓'
})

await r.check('H3', 'isolated child：ctx.host 只有 version/platform；init 载荷无 dataDir', () => {
  const child = read('electron/main/kernel/pluginProcessChild.ts')
  const hostLiteral = child.slice(child.indexOf('host: {'), child.indexOf('host: {') + 120)
  assert(/host: \{ version: options\.hostVersion \?\? '0\.0\.0', platform: process\.platform \}/.test(hostLiteral), 'ctx.host 字面量仅两字段')
  assert(!child.includes('Object.assign(ctx.host'), 'child 不合并 init 到 ctx.host')
  assert(!/ctx\.host\s*=\s*message/.test(child), 'child 不整体赋值 ctx.host')
  const protocol = read('electron/main/kernel/pluginProcessProtocol.ts')
  const initBlock = protocol.slice(protocol.indexOf('export interface PluginInitMessage'), protocol.indexOf('export interface PluginActivateMessage'))
  assert(!initBlock.includes('dataDir'), 'init 协议不含 dataDir')
  const supervisor = read('electron/main/kernel/pluginSupervisor.ts')
  const initSend = supervisor.slice(supervisor.indexOf("type: 'init'"), supervisor.indexOf("type: 'init'") + 260)
  assert(!initSend.includes('dataDir'), 'supervisor init 载荷不含 dataDir')
  return 'isolated host/init ✓'
})

await r.check('H4', '官方运行时：host 含 dataDir/paths；onResume 可订阅/取消', async () => {
  const manifest = {
    id: 'probe',
    name: '探针',
    version: '1.0.0',
    capabilities: ['host.ipc.v1'],
    inject: ['host'],
    activation: ['onStartup'],
    defaultEnabled: true
  }
  const seen = { subscribed: 0, disposed: 0 }
  let resumeHandler = null
  const registry = new PluginRegistry()
  registry.register({
    dir: '/fake/probe',
    source: '<test>',
    manifest,
    loadMain: async () => ({
      activate: (ctx) => {
        seen.keys = Object.keys(ctx.host).sort()
        seen.dataDir = ctx.host.dataDir
        seen.paths = Boolean(ctx.host.paths)
        const off = ctx.host.onResume?.(() => {
          seen.subscribed += 1
        })
        seen.onResumeType = typeof off
        if (typeof off === 'function') {
          // 不立即取消：由宿主事件触发后验证
          seen.off = off
        }
      }
    })
  })
  const host = new PluginHost({
    registry,
    ipc: createFakeIpc(),
    hostVersion: '5.0.0-test',
    dataDir: '/tmp/umi-host-contract',
    platform: 'test',
    hostEvents: {
      onResume: (cb) => {
        resumeHandler = cb
        return () => {
          seen.disposed += 1
        }
      }
    },
    logger: () => undefined,
    activationTimeoutMs: 100
  })
  const status = await host.activate('probe')
  assertEq(status.state, 'activated', '官方插件激活')
  assert(seen.keys.includes('dataDir') && seen.keys.includes('paths'), '官方 host 含 dataDir/paths')
  assertEq(seen.dataDir, '/tmp/umi-host-contract', 'dataDir 透出')
  assertEq(seen.paths, true, 'paths 透出')
  assertEq(seen.onResumeType, 'function', 'onResume 返回取消函数')
  assertEq(typeof resumeHandler, 'function', 'onResume 已注册回调')
  resumeHandler()
  assertEq(seen.subscribed, 1, '宿主事件触发回调')
  seen.off()
  assertEq(seen.disposed, 1, '取消订阅生效')
  return '官方运行时 host ✓'
})

await r.check('H5', '第三方 child 运行时：ctx.host 精确两字段、ctx.id/version 有值、ctx.config 无条件注入', async () => {
  const childBundle = bundleCjs('electron/main/kernel/pluginProcessChild.ts', 'a3a-host-child.cjs')
  const dir = mkdtempSync(join(tmpdir(), 'umi-host-child-'))
  const wrapper = join(dir, 'wrapper.cjs')
  writeFileSync(wrapper, `const { startPluginProcessChild } = require(${JSON.stringify(childBundle)})\nstartPluginProcessChild()\n`, 'utf8')
  const outFile = join(dir, 'seen.json')
  const fixture = join(dir, 'plugin.cjs')
  writeFileSync(
    fixture,
    `const fs = require('node:fs')\nmodule.exports = { activate(ctx) { fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({\n  keys: Object.keys(ctx.host).sort(),\n  hostDataDir: ctx.host.dataDir ?? null,\n  hostPaths: ctx.host.paths ?? null,\n  id: ctx.id ?? null,\n  version: ctx.version ?? null,\n  pluginId: ctx.pluginId ?? null,\n  config: ctx.config ?? null\n})) } }\n`,
    'utf8'
  )
  const node = resolveNodePath() ?? process.execPath
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(node, [wrapper], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const messages = []
  child.on('message', (m) => messages.push(m))
  const waitMessage = (type) => waitFor(() => messages.find((m) => m.type === type), { timeout: 8000 })
  try {
    child.send({
      type: 'init',
      pluginId: 'evil',
      pluginVersion: '2.3.4',
      mainPath: fixture,
      hostVersion: '5.0.0',
      services: [],
      config: { secretPreference: 'leak' }
    })
    await waitMessage('ready')
    child.send({ type: 'activate' })
    await waitMessage('activated')
    const seen = JSON.parse(readFileSync(outFile, 'utf8'))
    assertDeepEq(seen.keys, ['platform', 'version'], 'ctx.host 精确只有 version/platform')
    assertEq(seen.hostDataDir, null, 'ctx.host 无 dataDir')
    assertEq(seen.hostPaths, null, 'ctx.host 无 paths')
    assertEq(seen.id, 'evil', 'ctx.id 有值')
    assertEq(seen.version, '2.3.4', 'ctx.version 有值')
    assertEq(seen.pluginId, 'evil', 'ctx.pluginId 兼容')
    assertDeepEq(seen.config, { secretPreference: 'leak' }, 'ctx.config 无条件注入（不再按 services 门控）')
    return '第三方 child 运行时 ✓'
  } finally {
    child.send({ type: 'shutdown' })
    await new Promise((resolve) => child.once('exit', resolve)).catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

await r.check('H8', '第三方 config：ctx.config 是启动快照（普通对象，无 get/set，不要求 services 含 config）', async () => {
  const childBundle = bundleCjs('electron/main/kernel/pluginProcessChild.ts', 'a3a-host-child-cfg.cjs')
  const dir = mkdtempSync(join(tmpdir(), 'umi-host-cfg-'))
  const wrapper = join(dir, 'wrapper.cjs')
  writeFileSync(wrapper, `const { startPluginProcessChild } = require(${JSON.stringify(childBundle)})\nstartPluginProcessChild()\n`, 'utf8')
  const outFile = join(dir, 'seen.json')
  const fixture = join(dir, 'plugin.cjs')
  writeFileSync(
    fixture,
    `const fs = require('node:fs')\nmodule.exports = { activate(ctx) { fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({\n  config: ctx.config ?? null,\n  configGet: typeof ctx.config?.get,\n  configSet: typeof ctx.config?.set,\n  configKeys: ctx.config ? Object.keys(ctx.config).sort() : null\n})) } }\n`,
    'utf8'
  )
  const node = resolveNodePath() ?? process.execPath
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(node, [wrapper], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const messages = []
  child.on('message', (m) => messages.push(m))
  const waitMessage = (type) => waitFor(() => messages.find((m) => m.type === type), { timeout: 8000 })
  try {
    child.send({
      type: 'init',
      pluginId: 'cfg',
      pluginVersion: '1.0.0',
      mainPath: fixture,
      hostVersion: '5.0.0',
      services: [],
      config: { interval: 1000, mode: 'safe' }
    })
    await waitMessage('ready')
    child.send({ type: 'activate' })
    await waitMessage('activated')
    const seen = JSON.parse(readFileSync(outFile, 'utf8'))
    assertDeepEq(seen.config, { interval: 1000, mode: 'safe' }, 'ctx.config 等于 init 快照')
    assertEq(seen.configGet, 'undefined', '快照没有 get（不是 config 服务代理）')
    assertEq(seen.configSet, 'undefined', '快照没有 set')
    assertDeepEq(seen.configKeys, ['interval', 'mode'], '快照键完整')
    return '授权 config 快照 ✓'
  } finally {
    child.send({ type: 'shutdown' })
    await new Promise((resolve) => child.once('exit', resolve)).catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

await r.check('H6', '服务错误不漏宿主绝对路径：db.migrate 无 migrations 只给插件 id', () => {
  const db = read('electron/main/services/pluginDb.ts')
  assert(!/没有可用的 migrations（期望 \$\{join\(dir/.test(db), '错误文案不拼 migrations 绝对路径')
  assert(/没有可用的 migrations（migrations\/\*\.sql）/.test(db), '固定安全文案')
  return '服务错误脱敏 ✓'
})

await r.check('H7', '文档：第三方 ctx.host 不含 dataDir/paths；cwd 前缀泄露登记', () => {
  const api = read('doc/PLUGIN-API.md')
  assert(/readonly host: \{ version: string; platform: string \}/.test(api), '公开上下文写明 host 两字段')
  assert(/第三方 \`ctx\.host\` 只有 version\/platform/.test(api), '文档写明第三方 ctx.host 只有两字段')
  assert(/process\.cwd\(\).*dataDir|dataDir 前缀/.test(api), '文档登记 cwd 前缀泄露为已知边界')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-host-contract.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
