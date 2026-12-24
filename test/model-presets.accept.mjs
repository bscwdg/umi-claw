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

await r.check('P1', '内置快照是最新一版：15 家服务商 / 128 个模型，结构合法', () => {
  assertEq(snapshot.version, 1, 'schema version')
  assertEq(snapshot.updatedAt, '2026-12-23', '预设更新时间')
  const providers = Object.entries(snapshot.providers)
  assertEq(providers.length, 15, '服务商数量')
  assertEq(providers.reduce((sum, [, provider]) => sum + provider.models.length, 0), 128, '模型总数')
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
  return '15 家 / 128 个模型 ✓'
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
  }
  for (const id of ['volcengine-coding-plan', 'gemini']) {
    assert(ids.has(id), `包含新增服务商 ${id}`)
  }
  return '15 家默认服务商全部对齐 ✓'
})

await r.check('P3', '老用户旧默认迁移：已从新快照移除的旧默认切到新默认，仍存在的模型与自定义模型不动', () => {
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
  assertEq(byId.get('deepseek').model, 'deepseek-flash', '已移除旧默认迁到新默认首项')
  assertEq(byId.get('kimi').model, 'kimi-k3.1-pro', '已移除旧默认迁到新默认首项（Kimi）')
  assertEq(byId.get('openai').model, 'gpt-6.3-astra', '已移除旧默认迁到新默认首项（OpenAI）')
  assertEq(byId.get('longCat').model, 'LongCat-2.6-Flash-Preview', '已移除旧默认迁到新默认首项（LongCat）')
  assertEq(byId.get('zhipu').model, 'glm-5.2', '新快照仍包含的已选模型不迁移')
  assertEq(
    byId.get('siliconflow').model,
    'deepseek-ai/DeepSeek-V4',
    '用户显式加入 customModels 的模型不迁移'
  )
  assertEq(migrated.getConfig().activeProvider, 'deepseek', '迁移不改 activeProvider')
  return '旧默认迁移边界 ✓'
})

rmSync(runDir, { recursive: true, force: true })
const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-model-presets.json'), result)
process.exit(ok ? 0 : 1)
