// test/plugin-contributes.accept.mjs —— A3a：contributes.settings/commands 消费 + onDemand 收口
//
// C1 收集器：只收 enabled；settings/commands 校验；排序稳定；坏条目不进 UI；
// C2 manifest：settings 必须是宿主机内路由、commands 必须是稳定 id、onDemand 已删除（声明即 MANIFEST_INVALID）；
// C3 接线：runtime plugin:contributions、preload plugins.contributions、PluginManager 消费；
// C4 文档：PLUGIN-API 状态表/说明与本批一致。
//
// 用法：node test/plugin-contributes.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const contributionsMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/contributions.ts', 'a3a-contributions.mjs')).href
)
const manifestMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/manifest.ts', 'a3a-manifest.mjs')).href
)

const {
  collectPluginContributions,
  isSafeCommandId,
  isSafeSettingsPath
} = contributionsMod
const { parseManifest } = manifestMod

const r = new Recorder('plugin-contributes')

function record(id, enabled, contributes, state = 'activated') {
  return {
    enabled,
    state,
    manifest: { id, name: id.toUpperCase(), contributes }
  }
}

await r.check('C1', '收集器：只收 enabled、坏路径/坏命令跳过、排序稳定', () => {
  const out = collectPluginContributions([
    record('zeta', true, { settings: ['/zeta/settings'], commands: ['zeta.run'] }),
    record('alpha', true, { settings: ['/alpha/settings', '/alpha/../evil', '/a b'], commands: ['alpha.run', 'Bad Id'] }),
    record('beta', false, { settings: ['/beta/settings'], commands: ['beta.run'] }),
    record('gamma', true, undefined),
    record('failed', true, { settings: ['/failed/settings'], commands: ['failed.run'] }, 'failed')
  ])
  assertDeepEq(
    out.settings.map((item) => `${item.pluginId}:${item.path}`),
    ['alpha:/alpha/settings', 'zeta:/zeta/settings'],
    'settings 只收 enabled+activated 且路径安全、排序'
  )
  assertDeepEq(
    out.commands.map((item) => `${item.pluginId}:${item.command}`),
    ['alpha:alpha.run', 'zeta:zeta.run'],
    'commands 只收 enabled 且 id 合法、排序'
  )
  assertEq(out.settings[0].pluginName, 'ALPHA', '带插件名')
  assertEq(isSafeSettingsPath('/work/settings', 'work'), true, '合法设置路径（本插件前缀）')
  assertEq(isSafeSettingsPath('/terminal', 'work'), false, '不得指向宿主路由 /terminal')
  assertEq(isSafeSettingsPath('/config', 'work'), false, '不得指向宿主路由 /config')
  assertEq(isSafeSettingsPath('/work/other', 'work'), true, '本插件其它页面允许')
  assertEq(isSafeSettingsPath('/work/settings/', 'work'), false, '尾斜杠拒绝')
  for (const bad of ['settings', '/a b', '/a/../b', '/a//b', '']) {
    assertEq(isSafeSettingsPath(bad), false, `非法设置路径：${JSON.stringify(bad)}`)
  }
  assertEq(isSafeCommandId('work.run'), true, '合法命令 id')
  for (const bad of ['Work.run', '1bad', 'a b', 'a'.repeat(65)]) {
    assertEq(isSafeCommandId(bad), false, `非法命令 id：${JSON.stringify(bad)}`)
  }
  return '收集器 ✓'
})

await r.check('C2', 'manifest：settings/commands 校验 + onDemand 删除', () => {
  const base = {
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    capabilities: [],
    inject: [],
    channels: [],
    activation: ['onStartup'],
    defaultEnabled: false
  }
  const ok = parseManifest({
    ...base,
    contributes: { settings: ['/demo/settings'], commands: ['demo.run'] }
  })
  assertDeepEq(ok.contributes?.settings, ['/demo/settings'], '合法 settings')
  assertDeepEq(ok.contributes?.commands, ['demo.run'], '合法 commands')

  for (const settings of [
    ['settings'],
    ['/a b'],
    ['/demo/../x'],
    ['/demo//x'],
    ['/terminal'],
    [`/demo/${'x'.repeat(200)}`]
  ]) {
    let rejected = null
    try {
      parseManifest({ ...base, contributes: { settings } })
    } catch (error) {
      rejected = error
    }
    assert(rejected && rejected.field === 'contributes.settings', `非法 settings 拒绝：${JSON.stringify(settings)}`)
  }
  for (const commands of [['Bad Command'], ['1bad']]) {
    let rejected = null
    try {
      parseManifest({ ...base, contributes: { commands } })
    } catch (error) {
      rejected = error
    }
    assert(rejected && rejected.field === 'contributes.commands', `非法 commands 拒绝：${JSON.stringify(commands)}`)
  }
  let onDemand = null
  try {
    parseManifest({ ...base, activation: ['onDemand'] })
  } catch (error) {
    onDemand = error
  }
  assert(onDemand && onDemand.field === 'activation', 'onDemand 声明被拒绝')
  assert(/onDemand/.test(onDemand.message) && /已删除/.test(onDemand.message), '错误信息说明 onDemand 已删除')
  assert(/onStartup/.test(onDemand.message), '错误信息给出替代方案 onStartup')
  let emptyActivation = null
  try {
    parseManifest({ ...base, activation: [] })
  } catch (error) {
    emptyActivation = error
  }
  assert(emptyActivation && emptyActivation.field === 'activation', '空 activation 拒绝（避免静默不激活）')
  return 'manifest 契约 ✓'
})

await r.check('C3', '接线：runtime plugin:contributions + preload + PluginManager 消费', () => {
  const runtime = readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8')
  assert(/PLUGIN_IPC\.contributions/.test(runtime), 'runtime 注册 plugin:contributions')
  assert(/collectPluginContributions\(/.test(runtime), 'runtime 走收集器')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(/contributions: \(\) =>/.test(preload), 'preload 暴露 contributions')
  assert(preload.includes('PLUGIN_IPC.contributions'), 'preload 通道精确为 plugin:contributions')
  const ui = readFileSync(join(repoRoot, 'src/views/PluginManager.vue'), 'utf8')
  assert(/window\.api\.plugins\.contributions\(\)/.test(ui), 'PluginManager 调用 contributions')
  assert(/openPluginSettings\(/.test(ui) && /router\.push\(path\)/.test(ui), '设置页入口可导航')
  assert(/router\.resolve\(path\)\.matched\.length/.test(ui), 'push 前 resolve 守卫（未匹配不白屏）')
  assert(/await loadContributions\(\)/.test(ui), 'reload/toggle 后刷新 contributions')
  assert(/void loadContributions\(\)/.test(ui), 'onChanged 推送后刷新 contributions')
  assert(/contributes\.settings/.test(ui) || /contributions\.settings/.test(ui), '渲染 settings')
  assert(/contributions\.commands/.test(ui), '渲染 commands')
  assert(/不静默执行插件代码/.test(ui), '命令执行边界写清')
  assert(!/A3a：ettings 入口/.test(ui), '注释无 typo')
  const installer = readFileSync(join(repoRoot, 'electron/main/services/pluginInstaller.ts'), 'utf8')
  assert(/raw\.activation !== undefined/.test(installer), 'installer activation 校验')
  assert(/when !== 'onStartup'/.test(installer), 'installer 只允许 onStartup')
  assert(/'PACKAGE_MANIFEST_INVALID'/.test(installer), 'installer 非法 activation fail-closed')
  return '接线 ✓'
})

await r.check('C4', '文档：onDemand 删除 / contributes 消费口径同步', () => {
  const api = readFileSync(join(repoRoot, 'doc/PLUGIN-API.md'), 'utf8')
  assert(api.includes('| `onDemand` 懒激活 | ❌ 已删除（A3a 决定不做；声明即 `MANIFEST_INVALID`） | — |'), 'onDemand 状态精确')
  assert(/contributes\.settings/.test(api) && /插件管理页展示/.test(api), '文档写明 contributes 消费')
  assert(/onDemand 已删除/.test(api), '文档写明 onDemand 删除口径')
  return '文档 ✓'
})

await r.check('C5', '真实生产者：work 设置页 / hello 命令进入收集结果（非合成 record）', () => {
  const work = parseManifest(JSON.parse(readFileSync(join(repoRoot, 'plugins/work/plugin.json'), 'utf8')))
  const hello = parseManifest(JSON.parse(readFileSync(join(repoRoot, 'plugins/hello/plugin.json'), 'utf8')))
  const out = collectPluginContributions([
    { enabled: true, state: 'activated', manifest: work },
    { enabled: true, state: 'activated', manifest: hello }
  ])
  assert(
    out.settings.some((item) => item.pluginId === 'work' && item.path === '/work/settings'),
    'work 真实设置页进入收集结果'
  )
  assert(
    out.commands.some((item) => item.pluginId === 'hello' && item.command === 'hello.ping'),
    'hello 真实命令进入收集结果'
  )
  return '真实生产者 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-contributes.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
