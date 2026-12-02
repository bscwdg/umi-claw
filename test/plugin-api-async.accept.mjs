// test/plugin-api-async.accept.mjs —— A3a：第三方可见面 async 化（notifications / 服务代理）
//
// A1 SDK public：ctx.config 是启动快照（无 get/set/all）；notifications.show 返回 Promise。
// A2 官方 in-process 保持同步 PluginConfigApi（hello 改从 official 引入，模板仍从 public）。
// A3 服务桥行为：ctx.services.notifications.show 经 bridge 返回 Promise；config 仍以启动快照传递。
// A4 文档：config 快照口径 + notifications async 口径。
//
// 用法：node test/plugin-api-async.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const kernelMod = await import(pathToFileURL(bundleEntry('electron/main/kernel/index.ts', 'a3a-async-kernel.mjs')).href)
const bridgeMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginServiceBridge.ts', 'a3a-async-bridge.mjs')).href
)
const { createPluginServiceBridge } = bridgeMod

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
const r = new Recorder('plugin-api-async')

await r.check('A1', 'SDK public：config 是启动快照；notifications.show 返回 Promise', () => {
  const pub = read('plugin-sdk/src/public.ts')
  assert(/export type PluginConfigSnapshot = Readonly<Record<string, unknown>>/.test(pub), '公开快照类型')
  assert(/readonly config\?: PluginConfigSnapshot/.test(pub), 'ctx.config 用快照类型')
  assert(!/export interface PluginConfigApi/.test(pub), '公开面不再暴露 config get/set API')
  assert(/export interface NotificationsApi \{\n  show\(input: \{ title: string; body: string; silent\?: boolean \}\): Promise<void>\n\}/.test(pub), 'notifications.show 返回 Promise')
  return 'SDK public async ✓'
})

await r.check('A2', '官方 in-process 保持同步 config API；hello 用 official，模板仍用 public', () => {
  const pluginSrc = read('electron/main/kernel/plugin.ts')
  const configBlock = pluginSrc.slice(pluginSrc.indexOf('export interface PluginConfigApi'), pluginSrc.indexOf('/** 公开面'))
  assert(/get<T = unknown>\(key: string, fallback\?: T\): T \| undefined/.test(configBlock), 'kernel config.get 同步')
  assert(/set\(key: string, value: unknown\): void/.test(configBlock), 'kernel config.set 同步')
  assert(/export interface PluginConfigApi/.test(pluginSrc), 'kernel 导出同步 config 契约')
  const hello = read('plugins/hello/main.ts')
  assert(hello.includes("from '@umi/plugin-sdk/official'"), 'hello 走官方 SDK')
  const template = read('templates/plugin/main.ts')
  assert(template.includes("from '@umi/plugin-sdk/public'"), '模板走公开 SDK')
  return '官方同步 + 第三方 async ✓'
})

await r.check('A3', '服务桥：notifications.show 经 bridge 返回 Promise；config 仍以启动快照传递', async () => {
  const calls = []
  const bridge = createPluginServiceBridge({
    broker: { check: () => ({ allowed: true, reason: 'test' }) },
    resolveService: (_pluginId, name) => {
      if (name === 'notifications') {
        return {
          show: async (input) => {
            calls.push(input)
          }
        }
      }
      return undefined
    }
  })
  const pending = bridge.call('demo', 'notifications', 'show', [{ title: 't', body: 'b' }])
  assert(pending instanceof Promise, 'bridge 调用返回 Promise')
  await pending
  assertEq(calls.length, 1, 'notifications.show 被调用')
  assertEq(calls[0].title, 't', 'payload 透传')

  const runtime = read('electron/main/services/pluginRuntime.ts')
  assert(/config: readInstalledConfig\(record, dataDir\)/.test(runtime), '隔离启动仍传启动快照 config')
  return '服务桥 async ✓'
})

await r.check('A4', '文档：config 快照口径 + notifications async 口径', () => {
  const api = read('doc/PLUGIN-API.md')
  assert(/第三方：\*\*只读快照\*\*/.test(api), '文档写明第三方 config 快照')
  assert(/notifications.*Promise<void>/.test(api), '文档写明 notifications async')
  assert(/readonly config\?: PluginConfigSnapshot/.test(api), '公开接口块用快照类型')
  assert(/第三方 ：\*\*只读快照\*\*|第三方：\*\*只读快照\*\*/.test(api), '§七 快照口径存在')
  assert(/plugin-sdk\/official/.test(api), '文档写明官方用 official 入口')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-api-async.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
