// test/telemetry-events.accept.mjs —— 新增埋点事件（model_configured / plugin_install_result）验收
//
// 为什么单独一套：既有 test/telemetry.accept.mjs 的断言不动（AGENTS：改断言要单独提交），
// 新增事件用新套件锁：字段白名单、summary 聚合、config IPC 只在模型身份变化时发、安装结果透传。
// 不落 key/baseUrl/basePath；字段截断 80。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'telemetry-events-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const telemetryMod = await import(pathToFileURL(bundleEntry('electron/main/services/telemetry.ts', 'telemetry-events.mjs')).href)
const configMod = await import(pathToFileURL(bundleEntry('electron/main/ipc/host/config.ts', 'config-telemetry.mjs')).href)
const runtimeMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginRuntime.ts', 'runtime-telemetry.mjs', { stubElectron: true, externals: ['adm-zip'] })).href
)
const { createTelemetry, TELEMETRY_EVENTS } = telemetryMod
const { registerConfigIpc } = configMod

const r = new Recorder('埋点新增事件（模型配置 / 插件安装结果）')

function makeTelemetry(name) {
  return createTelemetry({
    dataDir: () => join(TMP, name),
    now: () => Date.parse('2026-11-28T10:00:00.000Z'),
    appVersion: '5.0.0'
  })
}

function eventLines(name) {
  const file = join(TMP, name, 'telemetry', 'events.jsonl')
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

// ── E1 白名单/截断：model_configured 不落 key/baseUrl ──
await r.check('E1', 'model_configured：白名单/截断 80；key/baseUrl 不落盘', async () => {
  assert(TELEMETRY_EVENTS.model_configured, '事件在 schema 里')
  const svc = makeTelemetry('e1')
  svc.record('model_configured', {
    provider: 'deepseek',
    model: 'x'.repeat(120),
    source: 'settings',
    configured: true,
    apiKey: 'sk-should-not-land',
    baseUrl: 'https://secret.example.com',
    nested: { a: 1 }
  })
  const [line] = eventLines('e1')
  assertEq(line.name, 'model_configured', '事件名')
  assertEq(line.provider, 'deepseek', 'provider')
  assertEq(line.model.length, 80, 'model 截断 80')
  assertEq(line.configured, true, 'configured 布尔')
  assertEq(line.source, 'settings', 'source')
  assert(!('apiKey' in line) && !('baseUrl' in line) && !('nested' in line), '非白名单字段必须丢弃')
  return '白名单 + 截断 ✓'
})

// ── E2 plugin_install_result：字段白名单 + summary 计数 ──
await r.check('E2', 'plugin_install_result：白名单字段 + summary 计数/成功率', async () => {
  const svc = makeTelemetry('e2')
  svc.record('plugin_install_result', { action: 'install', id: 'demo', version: '1.0.0', trust: 'self', ok: true, path: 'C:\\secret' })
  svc.record('plugin_install_result', { action: 'update', id: 'demo', version: '1.0.1', trust: 'self', ok: false, code: 'PLUGIN_PACKAGE_INVALID' })
  const lines = eventLines('e2')
  assertEq(lines.length, 2, '两条事件')
  assert(!('path' in lines[0]), '路径不落盘')
  assertEq(lines[1].code, 'PLUGIN_PACKAGE_INVALID', '失败码')
  const summary = svc.summary()
  assertEq(summary.pluginInstall.attempts, 2, 'attempts')
  assertEq(summary.pluginInstall.ok, 1, 'ok')
  assertEq(summary.pluginInstall.failed, 1, 'failed')
  assertEq(summary.pluginInstall.successRate, 0.5, 'successRate')
  return '字段 + 计数 ✓'
})

// ── E3 summary：最近一次模型配置事件（后写覆盖先写） ──
await r.check('E3', 'summary.modelConfigured：取最近一次事件', async () => {
  const svc = makeTelemetry('e3')
  svc.record('model_configured', { provider: 'deepseek', model: 'v1', source: 'settings', configured: true })
  svc.record('model_configured', { provider: 'volcengine', model: 'v2', source: 'reset', configured: false })
  const summary = svc.summary()
  assertEq(summary.modelConfigured.provider, 'volcengine', 'last provider')
  assertEq(summary.modelConfigured.model, 'v2', 'last model')
  assertEq(summary.modelConfigured.source, 'reset', 'last source')
  assertEq(summary.modelConfigured.configured, false, 'last configured')
  assertEq(svc.summary({ skipAudit: true }).modelConfigured.provider, 'volcengine', 'skipAudit 也返回')
  return '最近事件 ✓'
})

// ── E4 config IPC：只在模型身份变化时发；不落 key/baseUrl ──
await r.check('E4', 'config:save/reset：模型变化才发事件，无关保存不发', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  let current = {
    activeProvider: 'deepseek',
    providers: [{ id: 'deepseek', model: 'm1', baseUrl: 'https://api.example.com', apiKey: 'sk-live' }],
    launchOnBoot: false
  }
  const recorded = []
  const deps = {
    getConfig: () => structuredClone(current),
    saveConfig: async (patch) => (current = { ...current, ...patch }),
    resetConfig: async () => {
      current = {
        activeProvider: 'volcengine',
        providers: [{ id: 'volcengine', model: 'm2', baseUrl: 'https://ark.example.com', apiKey: '' }],
        launchOnBoot: false
      }
      return current
    },
    applyLoginItemSettings: () => undefined,
    getDataDir: () => TMP,
    getPresetModels: () => ({}),
    refreshModelPresets: () => undefined,
    getModelPresetsInfo: () => ({}),
    openDataDir: async () => undefined,
    recordTelemetry: (name, fields) => recorded.push({ name, fields })
  }
  registerConfigIpc(fakeIpc, deps)

  // 无关保存（模型不变）：不发
  await handlers.get('config:save')({}, { launchOnBoot: true })
  assertEq(recorded.length, 0, '无关保存不发事件')

  // 模型变化：发一次
  await handlers.get('config:save')({}, {
    activeProvider: 'deepseek',
    providers: [{ id: 'deepseek', model: 'm1', baseUrl: 'https://api.example.com', apiKey: 'sk-new-key' }]
  })
  // apiKey 从有到有、model/baseUrl 不变 → 不发（只按身份指纹）
  assertEq(recorded.length, 0, 'key 有→有 不算身份变化')

  await handlers.get('config:save')({}, {
    activeProvider: 'deepseek',
    providers: [{ id: 'deepseek', model: 'm9', baseUrl: 'https://api.example.com', apiKey: 'sk-new-key' }]
  })
  assertEq(recorded.length, 1, 'model 变化发事件')
  assertEq(recorded[0].name, 'model_configured', '事件名')
  assertEq(recorded[0].fields.provider, 'deepseek', 'provider')
  assertEq(recorded[0].fields.model, 'm9', 'model')
  assertEq(recorded[0].fields.source, 'settings', 'source')
  assertEq(recorded[0].fields.configured, true, 'configured')
  const text = JSON.stringify(recorded[0].fields)
  assert(!text.includes('sk-') && !text.includes('api.example.com'), '不落 key/baseUrl')

  await handlers.get('config:reset')({})
  assertEq(recorded.length, 2, 'reset 变化发事件')
  assertEq(recorded[1].fields.source, 'reset', 'reset source')
  assertEq(recorded[1].fields.provider, 'volcengine', 'reset provider')

  // 落盘失败：即使模型字段变化也不发（重启会回旧值）
  deps.saveConfig = async (patch) => ({ ...current, ...patch, appConfigSavedOk: false })
  await handlers.get('config:save')({}, {
    activeProvider: 'deepseek',
    providers: [{ id: 'deepseek', model: 'm-fail', baseUrl: 'https://x', apiKey: 'k' }]
  })
  assertEq(recorded.length, 2, 'appConfigSavedOk=false 不发事件')

  // 恢复保存实现，再测 active provider 缺失
  deps.saveConfig = async (patch) => (current = { ...current, ...patch })
  // active provider 缺失：不回退 providers[0]（provider 保持 active 值，model 为空，不误报别的 provider）
  await handlers.get('config:save')({}, {
    activeProvider: 'volcengine',
    providers: [{ id: 'deepseek', model: 'm1', baseUrl: 'https://x', apiKey: 'k' }]
  })
  assertEq(recorded.length, 3, '身份变化发事件')
  assertEq(recorded[2].fields.provider, 'volcengine', '不回退到 providers[0]')
  assertEq(recorded[2].fields.model, '', '找不到 active 时 model 为空')
  return '无关不发；身份变化发；无敏感字段；落盘失败/缺失 active 已覆盖 ✓'
})

// ── E5 接线与看板：只保留一个安装成功率口径；模型卡在模板里 ──
await r.check('E5', '接线：install/update 按 updated 归类；看板只有模型卡，不并排双成功率', async () => {
  const runtime = readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8')
  assert(runtime.includes("recordTelemetry?.('plugin_install_result'"), '安装结果埋点')
  assertEq((runtime.match(/action: result\.updated \? 'update' : 'install'/g) ?? []).length, 2, 'install/update 按 updated 归类')
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert((index.match(/recordTelemetry: \(name, fields\) => telemetry\?\.record/g) ?? []).length >= 2, 'config/plugin 两处接线')
  const metrics = readFileSync(join(repoRoot, 'src/views/Metrics.vue'), 'utf8')
  assert(metrics.includes('最近模型配置（事件窗口）'), '模板里有模型卡')
  assert(!metrics.includes('插件安装结果（事件）'), '不能并排第二个安装成功率（口径冲突）')
  const bundle = readFileSync(join(repoRoot, 'electron/main/services/supportBundle.ts'), 'utf8')
  assert(bundle.includes('redactText(JSON.stringify(summary'), '诊断包 summary 过脱敏')
  return '按 updated 归类 + 单一口径 + 模板断言 ✓'
})

// ── E6 真实 runtime：失败安装也发 ok:false/code（不是成功分支才发） ──
await r.check('E6', '真实 createPluginRuntime：安装/更新失败都发 ok:false + code', async () => {
  const dir = join(TMP, 'runtime-data')
  const resources = join(dir, 'resources')
  mkdirSync(join(resources, 'plugins'), { recursive: true })
  const handlers = new Map()
  const recorded = []
  const deps = {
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
    recordTelemetry: (name, fields) => recorded.push({ name, fields }),
    logger: () => {}
  }
  const runtime = runtimeMod.createPluginRuntime(deps)
  await runtime.init()
  const missingPackage = join(TMP, 'does-not-exist.umi-plugin')
  const installHandler = handlers.get('plugin:install')
  const updateHandler = handlers.get('plugin:update')
  assert(installHandler && updateHandler, 'IPC handler 已注册')

  const install = await installHandler({}, { packageFile: missingPackage })
  assertEq(install.ok, false, '安装失败')
  assertEq(recorded.length, 1, '失败也发事件')
  assertEq(recorded[0].name, 'plugin_install_result', '事件名')
  assertEq(recorded[0].fields.ok, false, 'ok=false')
  assert(typeof recorded[0].fields.code === 'string' && recorded[0].fields.code.length > 0, '带失败 code')

  const update = await updateHandler({}, { packageFile: missingPackage })
  assertEq(update.ok, false, '更新失败')
  assertEq(recorded.length, 2, '更新失败也发')
  assertEq(recorded[1].fields.action, 'install', '缺包时 updated=false → 归类 install')
  return '真实 runtime 失败路径 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-telemetry-events.json'), result)
console.log('结果已写入 test/accept-result-telemetry-events.json')
process.exit(ok ? 0 : 1)
