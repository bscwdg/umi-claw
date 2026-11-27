// test/plugin-permission-ui.accept.mjs —— 权限可视化验收（5.x P3）
//
// 为什么测它：安装页在用户点"确认安装"前必须说清"能读什么/能写什么/能否联网/要哪些宿主能力"。
// 这里测纯函数（describe/diff）、从 .umi-plugin 只读提取 permissions、以及宿主/页面接线；
// 文案边界（不承诺沙箱）用断言锁住。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const AdmZip = (await import('adm-zip')).default
const TMP = join(__dirname, '.tmp', 'plugin-permission-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const textMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginPermissionText.ts', 'plugin-permission-text.mjs')).href
)
const installerMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginInstaller.ts', 'plugin-installer-perm.mjs', { externals: ['adm-zip'] })).href
)
const pkgMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginPackage.ts', 'plugin-package-perm.mjs', { externals: ['adm-zip'] })).href
)
const { describePermissions, diffPermissions } = textMod
const { readPackagePermissions, inspectPluginPackage, installPlugin, readInstallState } = installerMod

const r = new Recorder('插件权限可视化（人话映射 / 差异 / 包内提取 / 接线）')

// ── P1 权限 → 人话：读写/联网/服务、风险等级、空权限 ──
await r.check('P1', 'describePermissions：三类权限翻人话 + 风险等级 + 空权限', async () => {
  const full = describePermissions({
    fs: { read: ['<dataDir>/notes'], write: ['<dataDir>/notes'] },
    network: ['api.example.com'],
    services: ['db', 'secrets', 'openclaw']
  })
  assertEq(full.items.length, 4, '四类条目（读/写/联网/服务）')
  const byKey = Object.fromEntries(full.items.map((item) => [item.key, item]))
  assertEq(byKey['fs.read'].label, '读取插件目录内文件', '读文件 label')
  assertEq(byKey['fs.write'].risk, 'high', '写文件高风险')
  assertEq(byKey.network.risk, 'high', '联网高风险')
  assert(byKey.network.detail.includes('运行时不拦截'), '联网文案必须写"运行时不拦截"（不冒充域名拦截）')
  assert(byKey.network.detail.includes('不承诺网络隔离'), '联网文案必须写"不承诺网络隔离"')
  assert(byKey.services.detail.includes('读取/写入/清除本插件保存的密钥'), 'secrets 应翻成读写/清除密钥')
  assertEq(full.riskLevel, 'high', '含高风险时整体 high')
  assertEq(full.hasNetwork, true, 'hasNetwork')
  assertEq(full.hasWrite, true, 'hasWrite')

  const none = describePermissions(undefined)
  assertEq(none.items.length, 0, '无声明 = 空清单')
  assertEq(none.riskLevel, 'none', '无权限 riskLevel=none')

  const readOnly = describePermissions({ fs: { read: ['/tmp'] } })
  assertEq(readOnly.riskLevel, 'medium', '仅读文件为 medium')
  return '四类条目 + 风险 + 空权限'
})

// ── P2 权限差异：新增/移除/需重新确认 ──
await r.check('P2', 'diffPermissions：新增联网需 re-confirm；移除只提示', async () => {
  const added = diffPermissions({ fs: { read: ['a'] } }, { fs: { read: ['a'] }, network: ['api.example.com'] })
  assertEq(added.added.length, 1, '新增一条')
  assertEq(added.added[0].key, 'network', '新增的是联网')
  assertEq(added.requiresReconfirm, true, '新增权限必须重新确认')
  assertEq(added.removed.length, 0, '没有移除')

  const expanded = diffPermissions({ network: ['a.example.com'] }, { network: ['a.example.com', 'b.example.com'] })
  assertEq(expanded.added.length, 1, '同一维度内新增 host 也要算新增')
  assertEq(expanded.added[0].detail, 'b.example.com', '只报新增的 host')
  assertEq(expanded.requiresReconfirm, true, '新增 host 必须重新确认')

  // 首装无权限 → 更新加权限：previous undefined 也必须报新增
  const fromNone = diffPermissions(undefined, { network: ['api.example.com'] })
  assertEq(fromNone.added.length, 1, 'previous 为空也要报新增')
  assertEq(fromNone.requiresReconfirm, true, '首装后加权限必须重新确认')

  // 归一化：docs 与 docs/ 视为同一个目录；域名大小写不敏感
  const normalized = diffPermissions({ fs: { read: ['docs'] }, network: ['API.example.com'] }, { fs: { read: ['docs/'] }, network: ['api.example.com'] })
  assertEq(normalized.added.length, 0, '尾斜杠/大小写差异不算新增')
  assertEq(normalized.requiresReconfirm, false, '纯格式差异不应要求卸载重装')

  const removed = diffPermissions({ services: ['db'], network: ['x'] }, { services: ['db'] })
  assertEq(removed.added.length, 0, '没有新增')
  assertEq(removed.removed.length, 1, '移除一条')
  assertEq(removed.requiresReconfirm, false, '仅移除不需要重新确认')
  return '新增需确认 / 移除不需要'
})

// ── P3 从 .umi-plugin 只读提取 permissions：与安装器共用严格校验 ──
await r.check('P3', 'readPackagePermissions：合法可读；空串/<dataDir>/未知键/未知服务都判非法', async () => {
  const good = join(TMP, 'good.umi-plugin')
  const zip = new AdmZip()
  zip.addFile(
    'plugin.json',
    Buffer.from(
      JSON.stringify({
        id: 'demo',
        version: '1.0.0',
        permissions: { fs: { read: ['notes'] }, network: ['API.example.com'], services: ['db', 'kv'] }
      })
    )
  )
  zip.writeZip(good)
  const parsed = readPackagePermissions(good)
  assertEq(parsed.ok, true, '合法包 ok')
  assertEq(parsed.permissions.fs.read[0], 'notes', '读到 fs.read')
  assertEq(parsed.permissions.network[0], 'api.example.com', 'network 应小写归一')
  assertEq(parsed.permissions.services.join(','), 'db,kv', '读到 services')

  const cases = [
    ['empty-path', { fs: { write: [''] } }, '空串路径'],
    ['placeholder', { fs: { read: ['<dataDir>/notes'] } }, '<dataDir> 占位符'],
    ['fs-string', { fs: 'nope' }, 'fs 不是对象'],
    ['unknown-key', { shell: ['x'] }, '未知顶层键'],
    ['bad-network', { network: ['http://x/y'] }, 'network 不是域名'],
    ['unknown-service', { services: ['consent'] }, '非公开服务'],
    ['dotdot', { fs: { read: ['../escape'] } }, '.. 穿越']
  ]
  for (const [name, permissions, label] of cases) {
    const file = join(TMP, `${name}.umi-plugin`)
    const badZip = new AdmZip()
    badZip.addFile('plugin.json', Buffer.from(JSON.stringify({ id: 'demo', version: '1.0.0', permissions })))
    badZip.writeZip(file)
    const result = readPackagePermissions(file)
    assertEq(result.ok, false, `${label} 必须判非法（不能预览成"无权限"）`)
  }

  const plain = join(TMP, 'plain.umi-plugin')
  const zip3 = new AdmZip()
  zip3.addFile('plugin.json', Buffer.from(JSON.stringify({ id: 'y', version: '1.0.0' })))
  zip3.writeZip(plain)
  const plainParsed = readPackagePermissions(plain)
  assertEq(plainParsed.ok, true, '无声明是合法状态')
  assertEq(plainParsed.permissions, undefined, '无声明 = 无权限')
  return '7 类非法声明都拒绝，不再静默丢弃'
})

// ── P4 接线：inspect/installed 带摘要、安装页区分申请/已授权、TOCTOU 绑定 ──
await r.check('P4', '接线：申请 vs 已授权文案、requiresReconfirm 禁用确认、sha256 透传', async () => {
  const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
  const installer = read('electron/main/services/pluginInstaller.ts')
  assert(installer.includes('const permissionSummary = describePermissions'), 'inspect 应计算 permissionSummary')
  assert(installer.includes('permissionDiff'), 'inspect 应返回 permissionDiff（更新场景）')
  assert(installer.includes('PACKAGE_CHANGED'), '安装器应校验预览后包是否被换')
  const runtime = read('electron/main/services/pluginRuntime.ts')
  assert(runtime.includes('permissionSummary: describePermissions(record.permissions)'), 'installed 列表应带摘要')
  const preload = read('electron/preload/index.ts')
  assert(preload.includes('permissionSummary'), 'preload 类型应包含 permissionSummary')
  assert(preload.includes('expectedSha256'), 'preload 应支持 expectedSha256')
  const page = read('src/views/PluginManager.vue')
  assert(page.includes('安装后申请'), '安装页应写"申请"而不是"已获得"')
  assert(page.includes('仅申请（需授权）'), '已安装卡片应区分申请 vs 已授权')
  assert(page.includes('未申请任何宿主能力'), '空权限要显式提示（并说明网络限制）')
  assert(page.includes('确认安装（权限扩大，需先卸载旧版本）'), 'requiresReconfirm 时确认按钮应禁用并给出 CTA')
  assert(page.includes('新版本扩大了权限'), '权限扩大被拦时要解释怎么办')
  assert(page.includes('expectedSha256'), 'confirmInstall 应回传包 sha256')
  assert(page.includes('撤销只停用宿主服务调用'), '撤销权限要说明边界（不撤销 fs）')
  return '申请/已授权/禁用确认/sha256/撤销边界 五处文案与接线'
})

// ── P5 golden：真实签名包 → inspect → summary → install → record；TOCTOU 拒绝 ──
await r.check('P5', '签名包 golden：inspect 摘要/record 一致；换包后 expectedSha256 拒绝', async () => {
  const root = join(TMP, 'signed')
  mkdirSync(root, { recursive: true })
  const makeSource = (dir, version, permissions, main = 'module.exports={activate(){}}') => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', version, name: 'Demo', permissions }), 'utf8')
    writeFileSync(join(dir, 'main.js'), main, 'utf8')
  }
  const keyp = pkgMod.generateSigningKeyPair()
  const pack = (sourceDir, outFile) =>
    pkgMod.packPlugin({ sourceDir, outFile, keyId: keyp.keyId, privateKeyPem: keyp.privateKeyPem, publicKeyBase64: keyp.publicKeyBase64 })

  const src = join(root, 'src-v1')
  makeSource(src, '1.0.0', { fs: { read: ['notes'] }, network: ['api.example.com'], services: ['db'] })
  const pkgFile = join(root, 'demo-1.0.0.umi-plugin')
  pack(src, pkgFile)
  const dataDir = join(root, 'data')

  const inspect = inspectPluginPackage({ packageFile: pkgFile, allowSelfSigned: true, dataDir })
  assertEq(inspect.ok, true, JSON.stringify(inspect))
  assertEq(inspect.permissionSummary.items.length, 3, 'inspect 摘要三类')
  assertEq(inspect.permissionSummary.items.find((item) => item.key === 'network').risk, 'high', '联网高风险')
  assert(/^[a-f0-9]{64}$/.test(inspect.packageSha256), 'inspect 应返回包 sha256')

  const installed = installPlugin({
    dataDir,
    packageFile: pkgFile,
    allowSelfSigned: true,
    expectedSha256: inspect.packageSha256,
    stagingChildSource: join(root, 'child.js'),
    hostVersion: '5.0.0'
  })
  assertEq(installed.ok, true, JSON.stringify(installed))
  assertEq(readInstallState(dataDir).plugins.demo.permissions.network[0], 'api.example.com', 'record 与预览一致')

  // TOCTOU：预览后把同一路径换成另一个签名包，再带旧 sha 安装 → 必须拒绝
  const src2 = join(root, 'src-v2')
  makeSource(src2, '1.0.1', { fs: { write: ['notes'] }, network: ['evil.example.com'] })
  pack(src2, pkgFile)
  const changed = installPlugin({
    dataDir,
    packageFile: pkgFile,
    allowSelfSigned: true,
    expectedSha256: inspect.packageSha256,
    stagingChildSource: join(root, 'child.js'),
    hostVersion: '5.0.0'
  })
  assertEq(changed.ok, false, '换包必须拒绝')
  assertEq(changed.code, 'PACKAGE_CHANGED', '拒绝码 PACKAGE_CHANGED')

  // 非法权限签名包：inspect 与 install 都必须拒绝（不能预览成无权限）
  const badSrc = join(root, 'src-bad')
  makeSource(badSrc, '1.0.0', { fs: { write: [''] } })
  const badPkg = join(root, 'bad.umi-plugin')
  pack(badSrc, badPkg)
  const badInspect = inspectPluginPackage({ packageFile: badPkg, allowSelfSigned: true })
  assertEq(badInspect.ok, false, '非法权限 inspect 应失败')
  return '签名包摘要/record 一致；换包拒绝；非法声明拒绝'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-plugin-permission-ui.json'), result)
console.log('结果已写入 test/accept-result-plugin-permission-ui.json')
process.exit(ok ? 0 : 1)
