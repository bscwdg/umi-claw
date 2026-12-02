// test/plugin-revocation.accept.mjs —— C8 吊销归因（reason/at/source + 旧格式兼容）
//
// R1 记录 key/fingerprint 吊销：归因字段落盘、读回一致。
// R2 旧布尔格式 {keys:{id:true}} 兼容为 legacy/local。
// R3 策略门禁：吊销 key 后 isPluginBlockedByPolicy 返回 PLUGIN_REVOKED。
// R4 IPC/preload 接线：plugin:revocations:get。
//
// 用法：node test/plugin-revocation.accept.mjs

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'c-revocation-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const r = new Recorder('plugin-revocation')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

await r.check('R1', '记录 key/fingerprint 吊销归因并原子落盘', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-'))
  try {
    const at = 1700000000000
    const state = mod.recordPluginRevocation(root, 'key', 'key-1', {
      reason: '恶意包',
      source: 'index',
      at
    })
    assertEq(state.keys['key-1'].reason, '恶意包', 'reason')
    assertEq(state.keys['key-1'].source, 'index', 'source')
    assertEq(state.keys['key-1'].at, at, 'at')

    mod.recordPluginRevocation(root, 'fingerprint', 'fp-1', { reason: 'TOFU 变更', source: 'manual' })
    const withDefaultAt = mod.recordPluginRevocation(root, 'key', 'key-default', { reason: '默认时间' })
    assert(withDefaultAt.keys['key-default'].at > 0, '未传 at 用当前时间')
    const persisted = JSON.parse(readFileSync(join(root, 'plugin-revocations.json'), 'utf8'))
    assertEq(persisted.keys['key-1'].reason, '恶意包', '落盘 key 归因')
    assertEq(persisted.fingerprints['fp-1'].reason, 'TOFU 变更', '落盘 fingerprint 归因')

    const readBack = mod.readPluginRevocations(root)
    assertEq(readBack.fingerprints['fp-1'].reason, 'TOFU 变更', '读回')
    assert(readBack.keys['key-1'].at > 0, 'at 有效')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '记录/读取 ✓'
})

await r.check('R2', '旧布尔格式兼容为 legacy/local', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-legacy-'))
  try {
    writeFileSync(
      join(root, 'plugin-revocations.json'),
      JSON.stringify({ keys: { old: true }, fingerprints: { oldfp: true } }),
      'utf8'
    )
    const state = mod.readPluginRevocations(root)
    assertEq(state.keys.old.reason, 'legacy', '旧 key 归因 legacy')
    assertEq(state.keys.old.source, 'local', '旧 key source local')
    assertEq(state.fingerprints.oldfp.reason, 'legacy', '旧指纹归因 legacy')

    // 旧文件也可能把吊销写成 truthy 非布尔值；0/false/null 不吊销
    writeFileSync(
      join(root, 'plugin-revocations.json'),
      JSON.stringify({ keys: { s: 'true', n: 1, neg: -1, z: 0, off: false, nul: null } }),
      'utf8'
    )
    const truthy = mod.readPluginRevocations(root)
    for (const id of ['s', 'n', 'neg']) assert(Boolean(truthy.keys[id]), `${id} 应吊销`)
    for (const id of ['z', 'off', 'nul']) assert(!truthy.keys[id], `${id} 不应吊销`)

    // 坏 JSON 先备份再写，不静默覆盖
    writeFileSync(join(root, 'plugin-revocations.json'), '{bad json', 'utf8')
    mod.recordPluginRevocation(root, 'key', 'fresh', { reason: '坏文件后写入' })
    const backups = readdirSync(root).filter((name) => name.startsWith('plugin-revocations.json.corrupt-'))
    assertEq(backups.length, 1, '坏文件已备份')
    assertEq(mod.readPluginRevocations(root).keys.fresh.reason, '坏文件后写入', '新状态可读')

    writeFileSync(join(root, 'plugin-revocations.json'), '{bad json', 'utf8')
    const bad = mod.readPluginRevocations(root)
    assertEq(Object.keys(bad.keys).length, 0, '坏文件按空')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '旧格式兼容 ✓'
})

await r.check('R3', '策略门禁：吊销 key → PLUGIN_REVOKED', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-policy-'))
  try {
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k1' }), null, '未吊销放行')
    mod.recordPluginRevocation(root, 'key', 'k1', { reason: '签名为泄露 key', source: 'index' })
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k1' }), 'PLUGIN_REVOKED', '吊销拦截')
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k2' }), null, '其它 key 不受影响')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '策略门禁 ✓'
})

await r.check('R4', 'IPC/preload 接线：plugin:revocations:get', () => {
  const runtime = read('electron/main/services/pluginRuntime.ts')
  assert(/PLUGIN_IPC\.revocationsGet/.test(runtime), 'runtime 通道')
  assert(/readPluginRevocations\(deps\.dataDir\(\)\)/.test(runtime), '读取吊销状态')
  const preload = read('electron/preload/index.ts')
  assert(/revocations: \(\)/.test(preload) && /PLUGIN_IPC\.revocationsGet/.test(preload), 'preload 暴露')
  return 'IPC 接线 ✓'
})

await r.check('R5', '保留 id / reason 清洗 / 非法 source', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-edge-'))
  try {
    for (const bad of ['__proto__', 'constructor', 'prototype', '', 'a'.repeat(201)]) {
      let thrown = false
      try {
        mod.recordPluginRevocation(root, 'key', bad, { reason: 'x' })
      } catch {
        thrown = true
      }
      assert(thrown, `${bad || '<empty>'} 拒绝`)
    }
    const state = mod.recordPluginRevocation(root, 'key', 'ok', {
      reason: 'line1\nline2' + 'x'.repeat(300),
      source: 'weird'
    })
    assert(!state.keys.ok.reason.includes('\n'), 'reason 去控制字符')
    assert(state.keys.ok.reason.length <= 200, 'reason 截断 200')
    assertEq(state.keys.ok.source, 'manual', '非法 source 归 manual')
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'constructor' }), null, '保留 id 不误报')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '边界 id/reason ✓'
})

await r.check('R6', 'C8 安全模式：环境变量总闸 + policy 阻断 + kill-switch 可见', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-safe-'))
  try {
    assertEq(mod.isPluginSafeModeEnabled({ UMI_PLUGIN_SAFE_MODE: '1' }), true, '1 开启')
    assertEq(mod.isPluginSafeModeEnabled({ UMI_PLUGIN_SAFE_MODE: 'true' }), true, 'true 开启')
    assertEq(mod.isPluginSafeModeEnabled({ UMI_SAFE_MODE: 'on' }), true, 'UMI_SAFE_MODE on')
    assertEq(mod.isPluginSafeModeEnabled({ UMI_PLUGIN_SAFE_MODE: '0' }), false, '0 关闭')
    assertEq(mod.isPluginSafeModeEnabled({}), false, '缺省关闭')

    mod.setPluginKillSwitch(root, true)
    const both = mod.isPluginBlockedByPolicy(root, { keyId: 'k' }, { UMI_PLUGIN_SAFE_MODE: '1' })
    assertEq(both, 'PLUGIN_SAFE_MODE', '安全模式优先于 kill switch')
    mod.setPluginKillSwitch(root, false)
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k' }), null, '正常放行')
    assertEq(
      mod.isPluginBlockedByPolicy(root, { keyId: 'k' }, { UMI_PLUGIN_SAFE_MODE: '1' }),
      'PLUGIN_SAFE_MODE',
      '安全模式阻断'
    )
    const prev = process.env.UMI_PLUGIN_SAFE_MODE
    process.env.UMI_PLUGIN_SAFE_MODE = '1'
    try {
      const install = mod.installPlugin({ dataDir: root, packageFile: join(root, 'missing.umi-plugin') })
      assertEq(install.ok, false, '安全模式禁止安装')
      assertEq(install.code, 'PLUGIN_SAFE_MODE', '安装返回安全模式码')
    } finally {
      if (prev === undefined) delete process.env.UMI_PLUGIN_SAFE_MODE
      else process.env.UMI_PLUGIN_SAFE_MODE = prev
    }
    const errors = read('electron/main/services/errors.ts')
    assert(/PLUGIN_SAFE_MODE: 'PLUGIN_SAFE_MODE'/.test(errors), '错误码已登记')
    const runtime = read('electron/main/services/pluginRuntime.ts')
    assert(/safeMode: isPluginSafeModeEnabledFor\(deps\.dataDir\(\)\)/.test(runtime), 'kill-switch:get 暴露 safeMode')
    return '安全模式 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('R7', '文件态安全模式：UI 持久化 + policy/安装阻断 + 坏文件降级', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-revoke-safefile-'))
  try {
    assertEq(mod.readPluginSafeMode(root).enabled, false, '缺省关闭')
    const on = mod.setPluginSafeMode(root, true, '事故演练')
    assertEq(on.enabled, true, '写入开启')
    assertEq(on.reason, '事故演练', 'reason')
    assert(on.enabledAt > 0, 'enabledAt')
    assertEq(mod.readPluginSafeMode(root).enabled, true, '读回开启')

    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k' }), 'PLUGIN_SAFE_MODE', '文件态阻断启动')
    const install = mod.installPlugin({ dataDir: root, packageFile: join(root, 'missing.umi-plugin') })
    assertEq(install.code, 'PLUGIN_SAFE_MODE', '文件态阻断安装')

    // 环境变量优先且仍生效
    const envOnly = mkdtempSync(join(tmpdir(), 'umi-revoke-safeenv-'))
    try {
      assertEq(mod.isPluginBlockedByPolicy(envOnly, { keyId: 'k' }, { UMI_PLUGIN_SAFE_MODE: '1' }), 'PLUGIN_SAFE_MODE', 'env 阻断')
      assertEq(mod.readPluginSafeMode(envOnly).enabled, false, 'env 不落盘')
    } finally {
      rmSync(envOnly, { recursive: true, force: true })
    }

    mod.setPluginSafeMode(root, false)
    assertEq(mod.readPluginSafeMode(root).enabled, false, '可关闭')
    assertEq(mod.isPluginBlockedByPolicy(root, { keyId: 'k' }), null, '关闭后放行')

    writeFileSync(join(root, 'plugin-safe-mode.json'), '{bad', 'utf8')
    assertEq(mod.readPluginSafeMode(root).enabled, true, '坏文件 fail-closed')

    const runtime = read('electron/main/services/pluginRuntime.ts')
    assert(/PLUGIN_IPC\.safeModeSet/.test(runtime), 'IPC 通道')
    assert(/setPluginSafeMode\(deps\.dataDir\(\)/.test(runtime), '写文件态')
    assert(/safeMode: isPluginSafeModeEnabledFor\(deps\.dataDir\(\)\)/.test(runtime), 'kill-switch:get 读文件态')
    const preload = read('electron/preload/index.ts')
    assert(/setSafeMode: \(enabled: boolean/.test(preload) && /PLUGIN_IPC\.safeModeSet/.test(preload), 'preload 暴露')
    const ui = read('src/views/PluginManager.vue')
    assert(/async function applySafeMode/.test(ui) && /setSafeMode\(enabled, reason\)/.test(ui), 'UI 开关')
    return '文件态安全模式 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-revocation.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
