// test/plugin-service-split.accept.mjs —— C 宿主契约债：hostOps 拆细（按能力拆工厂/拆文件）
//
// S1 兼容 barrel：pluginServiceAdapters 仍 re-export 三个适配器，旧 import 不断。
// S2 hostOps 拆细：通知/渠道/旧库/图像模型四个子工厂可单独组装，聚合行为不变。
// S3 openclaw 脱敏：isolated chat 失败只给固定文案（不含 URL/路径），stream 安全拒绝。
// S4 文档：PLAN 记录 hostOps 拆细完成。
//
// 用法：node test/plugin-service-split.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const electronStub = join(repoRoot, 'test', 'electron-stub.mjs')
const barrel = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginServiceAdapters.ts', 'c-barrel.mjs', {
      alias: [`electron=${electronStub}`]
    })
  ).href
)
const hostOpsMod = await import(pathToFileURL(bundleEntry('electron/main/services/hostOps.ts', 'c-hostops.mjs')).href)
const openclawMod = await import(pathToFileURL(bundleEntry('electron/main/services/openclawService.ts', 'c-openclaw.mjs')).href)

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
const r = new Recorder('plugin-service-split')

await r.check('S1', '兼容 barrel：旧 import 路径仍导出三个适配器与拆细子工厂', () => {
  for (const name of [
    'createHostOpsService',
    'createHostNotificationOps',
    'createHostChannelOps',
    'createHostLegacyDbOps',
    'createHostImageModelOps',
    'createNotificationsService',
    'createOpenClawService'
  ]) {
    assertEq(typeof barrel[name], 'function', `barrel 导出 ${name}`)
  }
  const src = read('electron/main/services/pluginServiceAdapters.ts')
  assert(src.includes("from './hostOps'"), 'barrel 指向 hostOps')
  assert(src.includes("from './notificationsService'"), 'barrel 指向 notificationsService')
  assert(src.includes("from './openclawService'"), 'barrel 指向 openclawService')
  assert(!/function create|=>\s*\{/.test(src), 'barrel 不含实现（仅 re-export）')
  return '兼容 barrel ✓'
})

await r.check('S2', 'hostOps 拆细：四个子工厂可单独组装，聚合行为不变', async () => {
  const calls = []
  const deps = {
    notify: (id, payload) => calls.push(['notify', id, payload]),
    push: async (id, payload, dest) => {
      calls.push(['push', id, dest])
      return { ok: true }
    },
    listPushChannels: () => [{ id: 'qq' }],
    listPushTargets: async (channel) => [{ id: `${channel}-1` }],
    locateOldDbs: () => [{ file: 'old.db' }],
    readOldDb: async (info) => ({ info }),
    isMultimodalConfigured: () => true,
    resolveImageApiKey: async () => 'ark-key',
    describeImageModel: async () => ({ arkProvider: true, provider: 'p', model: 'm', hasArkKey: true })
  }
  const notification = hostOpsMod.createHostNotificationOps(deps)
  assertEq(typeof notification.notify, 'function', '通知子工厂')
  notification.notify('p1', { title: 't' })
  assertDeepEq(calls[0], ['notify', 'p1', { title: 't' }], 'notify 透传')

  const channel = hostOpsMod.createHostChannelOps(deps)
  assertDeepEq(Object.keys(channel).sort(), ['listPushChannels', 'listPushTargets', 'push'], '渠道子工厂只含 3 方法')

  const legacy = hostOpsMod.createHostLegacyDbOps(deps)
  assertDeepEq(Object.keys(legacy).sort(), ['locateOldDbs', 'readOldDb'], '旧库子工厂只含 2 方法')

  const image = hostOpsMod.createHostImageModelOps(deps)
  assertEq(image.isMultimodalConfigured(), true, '图像模型预检')
  assertDeepEq(Object.keys(image).sort(), ['describeImageModel', 'isMultimodalConfigured', 'resolveImageApiKey'], '图像子工厂方法')

  const aggregate = hostOpsMod.createHostOpsService(deps)
  for (const method of ['notify', 'push', 'listPushChannels', 'listPushTargets', 'locateOldDbs', 'readOldDb', 'isMultimodalConfigured', 'resolveImageApiKey', 'describeImageModel', 'registerConversationKeyResolver']) {
    assertEq(typeof aggregate[method], 'function', `聚合含 ${method}`)
  }
  // 聚合必须真的转发到对应切片（不能只存在）
  const before = calls.length
  aggregate.notify('agg', { title: 'x' })
  await aggregate.push('agg', { title: 'x' }, { channel: 'qq', target: 'u1' })
  assertDeepEq(await aggregate.listPushChannels(), [{ id: 'qq' }], '聚合转发 listPushChannels')
  assertDeepEq(await aggregate.listPushTargets('qq'), [{ id: 'qq-1' }], '聚合转发 listPushTargets')
  assertDeepEq(aggregate.locateOldDbs(), [{ file: 'old.db' }], '聚合转发 locateOldDbs')
  assertDeepEq(await aggregate.readOldDb({ file: 'old.db' }), { info: { file: 'old.db' } }, '聚合转发 readOldDb')
  assertEq(aggregate.isMultimodalConfigured(), true, '聚合转发 isMultimodalConfigured')
  assertEq(await aggregate.resolveImageApiKey(), 'ark-key', '聚合转发 resolveImageApiKey')
  assertEq((await aggregate.describeImageModel()).arkProvider, true, '聚合转发 describeImageModel')
  assert(calls.length > before, '聚合调用透传到 deps')
  let resolverError = null
  try {
    aggregate.registerConversationKeyResolver(() => Promise.resolve('k'))
  } catch (error) {
    resolverError = error
  }
  assert(/必须由 pluginRuntime/.test(resolverError?.message ?? ''), '聚合的 resolver 仍由 runtime 注入')

  // 可选方法缺省时聚合不产生 undefined 键（与原实现一致）
  const bareDeps = {
    notify: () => undefined,
    push: async () => undefined,
    listPushChannels: () => [],
    listPushTargets: () => [],
    locateOldDbs: () => [],
    readOldDb: async () => null,
    isMultimodalConfigured: () => false
  }
  const bare = hostOpsMod.createHostOpsService(bareDeps)
  assert(!('resolveImageApiKey' in bare), '缺省 resolveImageApiKey 不注入')
  assert(!('describeImageModel' in bare), '缺省 describeImageModel 不注入')
  return 'hostOps 四切片 ✓'
})

await r.check('S3', 'openclaw 脱敏：isolated chat 失败只给固定文案；stream 安全拒绝', async () => {
  const leaky = new Error('connect ECONNREFUSED http://127.0.0.1:3213 D:\\secret\\path')
  leaky.code = 'OPENCLAW_TIMEOUT'
  const isolated = openclawMod.createOpenClawService(() => ({
    chat: async () => {
      throw leaky
    },
    getStatus: async () => ({ ready: true, endpointsEnabled: true, port: 3213, baseUrl: 'http://127.0.0.1:3213' })
  }), 'evil', true)
  let chatError = null
  try {
    await isolated.chat({ messages: [] })
  } catch (error) {
    chatError = error
  }
  assertEq(chatError?.message, '网关超时', '固定安全文案')
  assert(!/127\.0\.0\.1|secret/.test(chatError?.message ?? ''), 'chat 错误不含 URL/路径')

  const status = await isolated.status()
  assertDeepEq(status, { ready: true, endpointsEnabled: true }, 'status 只留公开字段')
  let streamError = null
  try {
    isolated.stream({ messages: [] })
  } catch (error) {
    streamError = error
  }
  assert(
    /事件流 RPC 已支持/.test(streamError?.message ?? ''),
    'isolated 直接 stream 明确报错（应走 startStream/pollStream）'
  )

  const official = openclawMod.createOpenClawService(() => ({ getStatus: async () => ({ ready: true, port: 3213 }) }), 'builtin', false)
  const fullStatus = await official.status()
  assertEq(fullStatus.port, 3213, '官方 status 保留全量')
  return 'openclaw 脱敏 ✓'
})

await r.check('S4', '文档：PLAN 记录 hostOps 拆细完成', () => {
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/hostOps 拆细.*✅|✅.*hostOps 拆细|hostOps（按能力拆细）/.test(plan), 'PLAN 记录拆细')
  const note = read('electron/main/services/pluginServiceAdapters.ts')
  assert(/兼容 barrel/.test(note), 'barrel 注释说明兼容用途')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-service-split.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
