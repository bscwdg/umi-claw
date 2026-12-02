// test/plugin-capabilities.accept.mjs —— A3a：capabilities 与 inject 合并（一致性校验）
//
// Q1 映射/校验：服务能力必须注入对应服务（官方按 inject；第三方按 permissions.services）；
//    表面能力免注入；第三方 inject 只允许公开服务；映射与 HOST_CAPABILITIES 全量对齐（无死映射）。
// Q2 真实清单：work/marketing/hello/templates 一致；work 不再声明未 inject 的 notifications；
//    map key ⊆ HOST_CAPABILITIES，HOST_CAPABILITIES 每项要么有映射要么是表面能力。
// Q3 registry：不一致清单注册期拒绝（field=inject），一致清单可注册。
// Q4 installer：畸形类型 fail-closed；真实签名包 installPlugin 端到端（缺授权拒绝 / 有授权通过）。
// Q5 文档：规则与 A3a 状态精确。
//
// 用法：node test/plugin-capabilities.accept.mjs

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const capMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/capabilityConsistency.ts', 'a3a-capability.mjs')).href
)
const manifestMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/manifest.ts', 'a3a-cap-manifest.mjs')).href
)
const installerMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'a3a-installer.mjs', {
      externals: ['electron', 'adm-zip']
    })
  ).href
)
const packageMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginPackage.ts', 'a3a-package.mjs', {
      externals: ['electron', 'adm-zip']
    })
  ).href
)
const registryMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/registry.ts', 'a3a-registry.mjs')).href
)

const {
  CAPABILITY_SERVICE_MAP,
  CAPABILITY_SURFACE,
  PUBLIC_INJECT,
  validateCapabilityConsistency
} = capMod
const { HOST_CAPABILITIES, PUBLIC_SERVICE_NAMES, parseManifest } = manifestMod
const { checkThirdPartyCapabilityConsistency, installPlugin, inspectPluginPackage } = installerMod
const { generateSigningKeyPair, packPlugin } = packageMod
const { PluginRegistry } = registryMod

const r = new Recorder('plugin-capabilities')
const HOST_SERVICES = [
  'host',
  'db',
  'openclaw',
  'notifications',
  'config',
  'kv',
  'secrets',
  'http',
  'dialog',
  'consent',
  'abort',
  'hostOps',
  'legacyDb'
]

await r.check('Q1', '映射全量：每个服务能力必须注入；表面能力免注入；第三方按 permissions.services', () => {
  const entries = Object.entries(CAPABILITY_SERVICE_MAP)
  assert(entries.length >= 8, `映射数量（${entries.length}）`)
  for (const [capability, service] of entries) {
    assertEq(
      validateCapabilityConsistency({ capabilities: [capability], inject: ['host', service] }).length,
      0,
      `${capability} 注入 ${service} 后一致`
    )
    assertEq(
      validateCapabilityConsistency({ capabilities: [capability], inject: ['host'] }).length,
      1,
      `${capability} 缺 ${service} 必须报`
    )
  }
  for (const surface of ['host.ipc.v1', 'host.jobs.v1', 'host.ui.slot.v1']) {
    assert(CAPABILITY_SURFACE.has(surface), `表面能力：${surface}`)
    assertEq(CAPABILITY_SERVICE_MAP[surface], undefined, `${surface} 不映射服务`)
    assertEq(
      validateCapabilityConsistency({ capabilities: [surface], inject: ['host'] }).length,
      0,
      `${surface} 不需要服务注入`
    )
  }
  assertDeepEq(
    [...PUBLIC_INJECT].sort(),
    ['host', ...PUBLIC_SERVICE_NAMES].sort(),
    '第三方 inject allowlist 与 PUBLIC_SERVICE_NAMES 同源'
  )
  assert(!('host.voice.v1' in CAPABILITY_SERVICE_MAP), 'voice 无生产工厂，不提供能力映射')

  const internal = validateCapabilityConsistency({ inject: ['host', 'consent'] }, { thirdParty: true })
  assertEq(internal[0]?.kind, 'inject-internal', '第三方 inject 内部能力拒绝')
  const notAllowed = validateCapabilityConsistency({ inject: ['host', 'unknownSvc'] }, { thirdParty: true })
  assertEq(notAllowed[0]?.kind, 'inject-not-allowed', '第三方未知服务拒绝')
  assertEq(validateCapabilityConsistency({ inject: ['host', 'consent'] }).length, 0, '官方内部服务不受第三方限制')

  // F1：第三方按 permissions.services 授权，不看 inject
  assertEq(
    validateCapabilityConsistency(
      { capabilities: ['host.db.v1'], inject: [] },
      { thirdParty: true, authorizedServices: ['db'] }
    ).length,
    0,
    '第三方已授权 db（inject 空）应通过'
  )
  assertEq(
    validateCapabilityConsistency(
      { capabilities: ['host.db.v1'], inject: ['db'] },
      { thirdParty: true, authorizedServices: [] }
    ).length,
    1,
    '第三方 inject db 但未授权 services 应拒绝'
  )
  return '映射/校验 ✓'
})

await r.check('Q2', '真实清单一致；映射与 HOST_CAPABILITIES 全量对齐（无死映射/漏映射）', () => {
  for (const id of ['work', 'marketing', 'hello']) {
    const manifest = parseManifest(JSON.parse(readFileSync(join(repoRoot, 'plugins', id, 'plugin.json'), 'utf8')))
    assertDeepEq(validateCapabilityConsistency(manifest), [], `${id} capabilities/inject 一致`)
  }
  const template = parseManifest(JSON.parse(readFileSync(join(repoRoot, 'templates/plugin/plugin.json'), 'utf8')))
  assertDeepEq(validateCapabilityConsistency(template), [], 'templates 一致')

  const workRaw = JSON.parse(readFileSync(join(repoRoot, 'plugins/work/plugin.json'), 'utf8'))
  assert(!workRaw.capabilities.includes('host.notifications.v1'), 'work 不再声明未 inject 的 notifications 能力')
  assert(!workRaw.inject.includes('notifications'), 'work 不 inject notifications（未使用）')
  const resourcesWork = JSON.parse(readFileSync(join(repoRoot, 'resources/plugins/work/plugin.json'), 'utf8'))
  assertDeepEq(resourcesWork, workRaw, 'resources work 清单同步')

  for (const capability of Object.keys(CAPABILITY_SERVICE_MAP)) {
    assert(HOST_CAPABILITIES.includes(capability), `映射 ${capability} 必须在 HOST_CAPABILITIES 内`)
  }
  for (const capability of HOST_CAPABILITIES) {
    assert(
      capability in CAPABILITY_SERVICE_MAP || CAPABILITY_SURFACE.has(capability),
      `HOST_CAPABILITIES ${capability} 必须有服务映射或归为表面能力`
    )
  }
  return '真实清单/映射对齐 ✓'
})

await r.check('Q3', 'registry：不一致清单注册期拒绝（field=inject），一致清单可注册', () => {
  const base = { name: 'Demo', version: '1.0.0', channels: [], activation: ['onStartup'], defaultEnabled: false }
  const registry = new PluginRegistry({ hostVersion: '5.0.0', hostServices: HOST_SERVICES })
  let rejected = null
  try {
    registry.register({
      dir: '/fake/cap-bad',
      source: 'test',
      manifest: { ...base, id: 'cap-bad', capabilities: ['host.db.v1'], inject: ['host'] },
      loadMain: async () => ({ activate: () => undefined })
    })
  } catch (error) {
    rejected = error
  }
  assertEq(rejected?.code, 'MANIFEST_INVALID', '不一致清单被拒')
  assertEq(rejected?.field, 'inject', '错误定位 inject')
  assert(/host\.db\.v1/.test(rejected?.message ?? ''), '错误信息带能力名')

  const ok = registry.register({
    dir: '/fake/cap-ok',
    source: 'test',
    manifest: {
      ...base,
      id: 'cap-ok',
      capabilities: ['host.db.v1', 'host.ipc.v1', 'host.jobs.v1'],
      inject: ['host', 'db']
    },
    loadMain: async () => ({ activate: () => undefined })
  })
  assertEq(ok.manifest.id, 'cap-ok', '一致清单注册成功')
  return 'registry 校验 ✓'
})

await r.check('Q4', 'installer：畸形类型 fail-closed；真实签名包按 permissions.services 授权校验', () => {
  // 纯函数：畸形输入
  for (const raw of [
    { capabilities: 'host.db.v1' },
    { capabilities: [1, null] },
    { inject: 'consent' },
    { inject: ['Consent!'] }
  ]) {
    assertEq(checkThirdPartyCapabilityConsistency(raw), 'PACKAGE_MANIFEST_INVALID', `畸形声明拒绝：${JSON.stringify(raw)}`)
  }
  // F1：授权来源是 permissions.services
  assertEq(
    checkThirdPartyCapabilityConsistency({ capabilities: ['host.db.v1'], inject: ['host'] }, []),
    'PACKAGE_MANIFEST_INVALID',
    '未授权 db（inject 有 db 也不算）拒绝'
  )
  assertEq(
    checkThirdPartyCapabilityConsistency({ capabilities: ['host.db.v1'], inject: [] }, ['db']),
    null,
    '已授权 db（inject 空）通过'
  )
  assertEq(
    checkThirdPartyCapabilityConsistency({ inject: ['host', 'consent'] }, []),
    'PACKAGE_MANIFEST_INVALID',
    '内部 inject 拒绝'
  )

  // 真实签名包 + installPlugin 端到端
  const root = mkdtempSync(join(tmpdir(), 'umi-cap-inst-'))
  try {
    const kp = generateSigningKeyPair()
    let seq = 0
    const makePackage = (manifest) => {
      const dir = join(root, `src-${seq}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest), 'utf8')
      writeFileSync(join(dir, 'main.js'), 'module.exports = { activate(){ return undefined } }', 'utf8')
      const out = join(root, `pkg-${seq}.umi-plugin`)
      seq += 1
      packPlugin({ sourceDir: dir, outFile: out, keyId: 'k1', privateKeyPem: kp.privateKeyPem, publicKeyBase64: kp.publicKeyBase64 })
      return out
    }
    const base = { id: 'demo-cap', version: '1.0.0', name: 'Demo' }
    const install = (manifest, name) =>
      installPlugin({ dataDir: join(root, name), packageFile: makePackage(manifest), allowSelfSigned: true })

    const missingGrant = install(
      { ...base, id: 'cap-nogrant', capabilities: ['host.db.v1'], inject: ['host', 'db'], permissions: { services: [] } },
      'd1'
    )
    assertEq(missingGrant.code, 'PACKAGE_MANIFEST_INVALID', '声明 db 能力但未授权 services → 安装拒绝')

    const granted = install(
      { ...base, id: 'cap-granted', capabilities: ['host.db.v1'], permissions: { services: ['db'] } },
      'd2'
    )
    assertEq(granted.ok, true, `已授权 db（inject 空）安装成功：${JSON.stringify(granted)}`)

    const malformed = install(
      { ...base, id: 'cap-malformed', capabilities: 'host.db.v1', permissions: { services: ['db'] } },
      'd3'
    )
    assertEq(malformed.code, 'PACKAGE_MANIFEST_INVALID', '畸形 capabilities 安装拒绝')

    const inspectBad = inspectPluginPackage({ packageFile: makePackage({ ...base, id: 'cap-inspect', capabilities: ['host.db.v1'], permissions: { services: [] } }), allowSelfSigned: true })
    assertEq(inspectBad.code, 'PACKAGE_MANIFEST_INVALID', '预览阶段同样拒绝能力不一致')

    const badMessage = install(
      { ...base, id: 'cap-msg', capabilities: ['host.db.v1'], permissions: { services: [] } },
      'd4'
    )
    assert(!/apiVersion\/engines/.test(badMessage.message ?? ''), '失败信息不再一律说 apiVersion/engines')
    return 'installer 端到端 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('Q5', '文档：capabilities/inject 规则与 A3a 状态精确', () => {
  const api = readFileSync(join(repoRoot, 'doc/PLUGIN-API.md'), 'utf8')
  assert(api.includes('capabilities` 与 `inject` 必须一致'), 'PLUGIN-API 写明一致性规则')
  assert(api.includes('host.db.v1') && api.includes('permissions.services'), '写明服务能力映射与第三方生效字段')
  assert(api.includes('表面能力'), '写明表面能力免注入')
  const plan = readFileSync(join(repoRoot, 'doc/PLAN-5.0-EXTENSIBILITY.md'), 'utf8')
  assert(plan.includes('✅ A3a — 服务能力必须 inject 对应服务'), 'PLAN 精确标记 A3a capabilities 完成')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-capabilities.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
