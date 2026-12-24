// test/model-presets.accept.mjs —— 模型预设内置快照与默认服务商验收
//
// 为什么测它：resources/model-presets/model-presets.json 是全新安装、从未联网时唯一的
// 官方模型清单；configManager 的 DEFAULT_PROVIDERS 则决定默认卡片与模型名。两者版本
// 不一致时，新装用户会看不到最新服务商/模型，甚至默认选中已被上游下线的模型。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertDeepEq,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  writeJson
} from './_lib.mjs'

const snapshotPath = join(repoRoot, 'resources', 'model-presets', 'model-presets.json')
const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
const r = new Recorder('模型预设与默认服务商（内置快照 / 默认模型）')

await r.check('P1', '内置快照是最新一版：15 家服务商 / 133 个模型，结构合法', () => {
  assertEq(snapshot.version, 1, 'schema version')
  assertEq(snapshot.updatedAt, '2026-12-24', '预设更新时间')
  const providers = Object.entries(snapshot.providers)
  assertEq(providers.length, 15, '服务商数量')
  assertEq(providers.reduce((sum, [, provider]) => sum + provider.models.length, 0), 133, '模型总数')
  const providerIds = new Set()
  for (const [configName, provider] of providers) {
    assert(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(configName), `${configName} 是合法 configName`)
    assert(typeof provider.providerId === 'string' && provider.providerId, `${configName} 有 providerId`)
    assert(!providerIds.has(provider.providerId), `providerId 不重复：${provider.providerId}`)
    providerIds.add(provider.providerId)
    assert(Array.isArray(provider.models) && provider.models.length > 0, `${configName} 有模型`)
    const modelIds = new Set()
    for (const model of provider.models) {
      assert(typeof model.id === 'string' && model.id, `${configName} 模型 id 非空`)
      assert(!modelIds.has(model.id), `${configName} 模型 id 不重复：${model.id}`)
      modelIds.add(model.id)
    }
  }
  return '15 家 / 133 个模型 ✓'
})

const runDir = join(tmpDir, `model-presets-${Date.now()}`)
process.env.CLAW_DATA_DIR = runDir
const cfgMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/configManager.ts', 'model-presets-config-manager.mjs', {
      alias: ['electron=./test/fixtures/electron-stub.mjs'],
      externals: ['adm-zip']
    })
  ).href
)
const { ConfigManager } = cfgMod
const presetsMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/modelPresets.ts', 'model-presets-service.mjs', {
      alias: ['electron=./test/fixtures/electron-stub.mjs']
    })
  ).href
)
const { ModelPresetService } = presetsMod

await r.check('P2', '默认服务商覆盖最新预设，默认模型均为各服务商最新首项', async () => {
  const manager = new ConfigManager()
  const providers = manager.getConfig().providers
  assertEq(providers.length, 15, '默认服务商数量')
  const ids = new Set()
  for (const provider of providers) {
    assert(!ids.has(provider.id), `服务商 id 不重复：${provider.id}`)
    ids.add(provider.id)
    const preset = snapshot.providers[provider.configName]
    assert(preset, `${provider.id} 有对应预设`)
    assertEq(preset.providerId, provider.id, `${provider.id} 与预设 providerId 一致`)
    assertEq(provider.model, preset.models[0].id, `${provider.id} 默认模型是最新首项`)
    assertEq(preset.label, provider.name, `${provider.id} label 与默认名称一致`)
    assertEq(preset.baseUrl, provider.baseUrl, `${provider.id} baseUrl 与默认配置一致`)
  }
  assertEq(
    snapshot.providers.QWEN_BAILIAN_DEFAULT_PROVIDERS.api,
    'anthropic-messages',
    '千问百炼 token-plan 走 Anthropic 协议'
  )
  for (const id of ['volcengine-coding-plan', 'gemini']) {
    assert(ids.has(id), `包含新增服务商 ${id}`)
  }
  return '15 家默认服务商全部对齐 ✓'
})

await r.check('P3', '旧默认模型保留在快照：老用户不强制迁移、不降级；id-only 自定义模型不覆盖预设元数据', () => {
  const legacyDefaults = {
    DEEPSEEK_DEFAULT_PROVIDERS: 'deepseek-v4-flash',
    KIMI_DEFAULT_PROVIDERS: 'kimi-k2.6',
    SILICONFLOW_DEFAULT_PROVIDERS: 'deepseek-ai/DeepSeek-V4',
    LONGCAT_DEFAULT_PROVIDERS: 'LongCat-2.0',
    OPENAI_DEFAULT_PROVIDERS: 'gpt-4o-mini'
  }
  for (const [configName, modelId] of Object.entries(legacyDefaults)) {
    const model = snapshot.providers[configName].models.find((item) => item.id === modelId)
    assert(model, `${configName} 保留旧默认模型 ${modelId}`)
    assert(model.contextWindow > 8192, `${configName}/${modelId} 保留完整上下文元数据`)
  }
  mkdirSync(join(runDir, 'config'), { recursive: true })
  writeFileSync(
    join(runDir, 'config', 'app.json'),
    JSON.stringify({
      activeProvider: 'deepseek',
      providers: [
        { id: 'deepseek', model: 'deepseek-v4-flash' },
        { id: 'kimi', model: 'kimi-k2.6' },
        { id: 'openai', model: 'gpt-4o-mini' },
        { id: 'longCat', model: 'LongCat-2.0' },
        { id: 'zhipu', model: 'glm-5.2' },
        {
          id: 'siliconflow',
          model: 'deepseek-ai/DeepSeek-V4',
          customModels: [{ id: 'deepseek-ai/DeepSeek-V4' }]
        }
      ]
    }),
    'utf-8'
  )
  const migrated = new ConfigManager()
  const byId = new Map(migrated.getConfig().providers.map((provider) => [provider.id, provider]))
  assertEq(byId.get('deepseek').model, 'deepseek-v4-flash', '老用户旧默认不被强制迁移')
  assertEq(byId.get('kimi').model, 'kimi-k2.6', '老用户旧默认不被强制迁移（Kimi）')
  assertEq(byId.get('openai').model, 'gpt-4o-mini', '老用户旧默认不被强制迁移（OpenAI）')
  assertEq(byId.get('longCat').model, 'LongCat-2.0', '老用户旧默认不被强制迁移（LongCat）')
  assertEq(byId.get('zhipu').model, 'glm-5.2', '已选模型保持')
  assertEq(
    byId.get('siliconflow').model,
    'deepseek-ai/DeepSeek-V4',
    '同 id customModels 的模型保持'
  )
  assertEq(migrated.getConfig().activeProvider, 'deepseek', 'activeProvider 不受影响')
  const merged = migrated._mergeCustomModels(
    [
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        input: ['text'],
        contextWindow: 1000000,
        maxTokens: 384000
      }
    ],
    [{ id: 'deepseek-v4-flash' }]
  )
  assertEq(
    merged[0].contextWindow,
    1000000,
    'id-only customModels 不得把预设的 1M 上下文覆盖成 8192'
  )
  assertEq(merged[0].name, 'DeepSeek V4 Flash', 'id-only customModels 不抹掉预设 name')
  const mergedNull = migrated._mergeCustomModels(
    [
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        input: ['text'],
        contextWindow: 1000000,
        maxTokens: 384000,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
      }
    ],
    [{ id: 'deepseek-v4-flash', contextWindow: null, cost: null, input: [] }]
  )
  assertEq(mergedNull[0].contextWindow, 1000000, '显式 null contextWindow 不覆盖预设元数据')
  assertDeepEq(mergedNull[0].input, ['text'], '空 input 不覆盖预设 input')
  assertEq(mergedNull[0].cost?.input, 1, 'null cost 不覆盖预设 cost')
  return '旧默认保留 / 不强制迁移 / 自定义元数据不降级 ✓'
})

await r.check('P4', 'overlay 与内置快照按 updatedAt 取新：旧 overlay 不遮新内置，更新的 overlay 仍优先', () => {
  const overlayPath = join(runDir, 'model-presets.json')
  const oldOverlay = JSON.parse(JSON.stringify(snapshot))
  oldOverlay.updatedAt = '2026-12-23'
  writeFileSync(overlayPath, JSON.stringify(oldOverlay), 'utf-8')
  const svcOld = new ModelPresetService(runDir)
  svcOld.loadLocal()
  assertEq(svcOld.getInfo().source, 'bundled', '旧 overlay 被更新内置快照取代')

  const newOverlay = JSON.parse(JSON.stringify(snapshot))
  newOverlay.updatedAt = '2026-12-24'
  writeFileSync(overlayPath, JSON.stringify(newOverlay), 'utf-8')
  const svcNew = new ModelPresetService(runDir)
  svcNew.loadLocal()
  assertEq(svcNew.getInfo().source, 'overlay', '更新的 overlay 仍优先')
  return 'overlay updatedAt 优先级 ✓'
})

await r.check('P5', '远端预设旧于当前时拒绝覆盖，避免 Gitee 滞后回滚新模型/协议', async () => {
  const svc = new ModelPresetService(runDir)
  svc.loadLocal()
  const before = svc.getInfo().updatedAt
  const oldDoc = JSON.parse(JSON.stringify(snapshot))
  oldDoc.updatedAt = '2026-12-23'
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify(oldDoc), { status: 200, headers: { 'content-type': 'application/json' } })
    const result = await svc.fetchLatest()
    assertEq(result.success, false, '旧远端被拒绝')
    assert(/早于当前/.test(result.error || ''), '错误说明远端早于当前')
    assertEq(svc.getInfo().updatedAt, before, '内存预设未被回滚')
  } finally {
    globalThis.fetch = originalFetch
  }
  return '远端旧版本拒绝 ✓'
})

rmSync(runDir, { recursive: true, force: true })
const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-model-presets.json'), result)
process.exit(ok ? 0 : 1)
