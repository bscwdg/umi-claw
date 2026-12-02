// test/plugin-incident-drill.accept.mjs —— C8 事故演练（自动化版，单 dataDir 一条链路）
//
// 目标：同一个数据目录从「安装 → 止血（kill switch）→ 安全模式 → 吊销 → 恢复 → 卸载」
// 走完，证明出事故时可禁用/回滚/保留证据，而不是六个互不相干的单测。
//
// D1 基线安装；D2 kill switch 拒绝更新 + 启动策略；D3 安全模式拒绝更新 + 启动策略；
// D4 吊销 key：启动策略 + 安装期都拒绝；D5 恢复（卸载后换 key 重装）；
// D6 卸载 keepData=false 清两处数据 + 审计（按 JSON action 精确断言）。
//
// 用法：node test/plugin-incident-drill.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'c-incident-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const pkg = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginPackage.ts', 'c-incident-pkg.mjs', { externals: ['adm-zip'] })
  ).href
)
const r = new Recorder('plugin-incident-drill')

const root = mkdtempSync(join(tmpdir(), 'umi-drill-'))
const dataDir = join(root, 'data')
const key1 = pkg.generateSigningKeyPair()

function makeSource(name, version = '1.0.0') {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', version, name: 'Demo', apiVersion: 1 }), 'utf8')
  writeFileSync(join(dir, 'main.js'), 'module.exports={activate(){}}', 'utf8')
  return dir
}

function pack(source, version, kp = key1) {
  const out = join(root, `demo-${version}.umi-plugin`)
  pkg.packPlugin({
    sourceDir: source,
    outFile: out,
    keyId: kp.keyId,
    privateKeyPem: kp.privateKeyPem,
    publicKeyBase64: kp.publicKeyBase64
  })
  return out
}

function install(packageFile) {
  return mod.installPlugin({
    dataDir,
    packageFile,
    allowSelfSigned: true,
    hostVersion: '5.0.0',
    stagingChildSource: join(root, 'child.js')
  })
}

function auditActions() {
  return readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).action)
}

await r.check('D1', '基线：同一 dataDir 安装 demo v1', () => {
  const v1 = pack(makeSource('src-v1'), '1.0.0')
  const res = install(v1)
  assertEq(res.ok, true, JSON.stringify(res))
  assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '安装态 installed')
  assert(existsSync(join(dataDir, 'plugin-data', 'demo')), '配置目录存在')
  return '基线安装 ✓'
})

await r.check('D2', '止血：kill switch 拒绝更新 + 启动策略阻断', () => {
  mod.setPluginKillSwitch(dataDir, true, '事故演练')
  const v2 = pack(makeSource('src-v2', '1.1.0'), '1.1.0')
  const blocked = install(v2)
  assertEq(blocked.ok, false, 'kill switch 拒绝更新')
  assertEq(blocked.code, 'PLUGIN_KILL_SWITCH', '错误码')
  assertEq(mod.isPluginBlockedByPolicy(dataDir, { keyId: key1.keyId }), 'PLUGIN_KILL_SWITCH', '启动策略')
  mod.setPluginKillSwitch(dataDir, false)
  return 'kill switch 止血 ✓'
})

await r.check('D3', '安全模式：拒绝更新 + 启动策略阻断', () => {
  mod.setPluginSafeMode(dataDir, true, '事故演练')
  const v3 = pack(makeSource('src-v3', '1.2.0'), '1.2.0')
  const blocked = install(v3)
  assertEq(blocked.ok, false, '安全模式拒绝更新')
  assertEq(blocked.code, 'PLUGIN_SAFE_MODE', '错误码')
  assertEq(mod.isPluginBlockedByPolicy(dataDir, { keyId: key1.keyId }), 'PLUGIN_SAFE_MODE', '启动策略')
  mod.setPluginSafeMode(dataDir, false)
  return '安全模式止血 ✓'
})

await r.check('D4', '吊销：启动策略与安装期都拒绝被吊销 key', () => {
  mod.recordPluginRevocation(dataDir, 'key', key1.keyId, {
    reason: '事故演练：key 泄露',
    source: 'manual'
  })
  assertEq(mod.isPluginBlockedByPolicy(dataDir, { keyId: key1.keyId }), 'PLUGIN_REVOKED', '启动策略')
  const v4 = pack(makeSource('src-v4', '1.3.0'), '1.3.0')
  const blocked = install(v4)
  assertEq(blocked.ok, false, '安装期吊销拒绝')
  assertEq(blocked.code, 'PLUGIN_REVOKED', '安装错误码')
  const entry = mod.readPluginRevocations(dataDir).keys[key1.keyId]
  assertEq(entry.reason, '事故演练：key 泄露', '吊销原因可读')
  assert(entry.at > 0, '吊销时间')
  return '吊销止血 ✓'
})

await r.check('D5', '恢复：卸载后用新 key 重装，安装态回到 installed', () => {
  const un = mod.uninstallPlugin(dataDir, 'demo', true)
  assertEq(un.ok, true, JSON.stringify(un))
  const key2 = pkg.generateSigningKeyPair()
  const fresh = pack(makeSource('src-fresh', '2.0.0'), '2.0.0', key2)
  const res = install(fresh)
  assertEq(res.ok, true, JSON.stringify(res))
  assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '重装 installed')
  assertEq(mod.isPluginBlockedByPolicy(dataDir, { keyId: key2.keyId }), null, '新 key 放行')
  return '恢复重装 ✓'
})

await r.check('D6', '证据/清理：卸载删两处数据 + 审计 action 精确断言', () => {
  mkdirSync(join(dataDir, 'plugins', 'demo'), { recursive: true })
  writeFileSync(join(dataDir, 'plugins', 'demo', 'data.db'), 'db', 'utf8')
  const un = mod.uninstallPlugin(dataDir, 'demo', false)
  assertEq(un.ok, true, JSON.stringify(un))
  assert(!existsSync(join(dataDir, 'plugin-data', 'demo')), '配置目录已删')
  assert(!existsSync(join(dataDir, 'plugins', 'demo')), 'ctx.db 目录已删')

  const actions = auditActions()
  assert(actions.includes('install'), '审计有 install')
  assert(actions.includes('uninstall'), '审计有 uninstall')
  return '清理/审计 ✓'
})

rmSync(root, { recursive: true, force: true })

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-incident-drill.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
