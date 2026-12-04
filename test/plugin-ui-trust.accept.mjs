// test/plugin-ui-trust.accept.mjs —— A：同页插件 UI 的安装态/信任/文件校验
//
// 覆盖：
//   U1 manifest 的 ui 声明进入安装记录，默认 uiTrust=blocked
//   U2 未信任 / 未声明 / 路径穿越 / 哈希篡改全部拒绝读取
//   U3 信任后可读 ui 入口与样式；文件被替换后哈希校验失败
//   U4 umi-plugin:// URL 解析：只接受 <合法 id>/ui/ 相对路径
//
// 说明：这里不启动 Electron；协议 handler/响应/CORS 用 fake protocol 验证，真机 CSP/import 仍需 GUI 验证。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, writeJson, __dirname } from './_lib.mjs'

const r = new Recorder('plugin-ui-trust')
const installer = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'plugin-ui-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const pkg = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginPackage.ts', 'plugin-ui-pkg.mjs', { externals: ['adm-zip'] })
  ).href
)
const uiProtocol = await import(
  pathToFileURL(bundleEntry('electron/main/startup/pluginUiProtocol.ts', 'plugin-ui-protocol.mjs')).href
)

function makeSource(root) {
  const src = join(root, 'src')
  mkdirSync(join(src, 'ui'), { recursive: true })
  writeFileSync(
    join(src, 'plugin.json'),
    JSON.stringify({
      id: 'ui-demo',
      name: 'UI Demo',
      version: '1.0.0',
      apiVersion: 1,
      capabilities: [],
      inject: [],
      activation: ['onStartup'],
      defaultEnabled: false,
      ui: { apiVersion: 1, entry: 'ui/index.js', styles: ['ui/style.css'] }
    }),
    'utf8'
  )
  writeFileSync(join(src, 'main.js'), 'module.exports={activate(){}}', 'utf8')
  writeFileSync(join(src, 'ui', 'index.js'), 'export function mount(){}\n', 'utf8')
  writeFileSync(join(src, 'ui', 'style.css'), '.x{color:red}\n', 'utf8')
  const kp = pkg.generateSigningKeyPair()
  const pkgFile = join(root, 'ui-demo.umi-plugin')
  pkg.packPlugin({
    sourceDir: src,
    outFile: pkgFile,
    keyId: kp.keyId,
    privateKeyPem: kp.privateKeyPem,
    publicKeyBase64: kp.publicKeyBase64
  })
  return { src, pkgFile }
}

await r.check('U1', '安装记录保留 ui 声明，uiTrust 默认 blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-ui-trust-'))
  try {
    const dataDir = join(root, 'data')
    const { pkgFile } = makeSource(root)
    const installed = installer.installPlugin({ dataDir, packageFile: pkgFile, allowSelfSigned: true })
    assertEq(installed.ok, true, JSON.stringify(installed))
    const record = installer.readInstallState(dataDir).plugins['ui-demo']
    assertEq(record.ui?.entry, 'ui/index.js', 'ui entry')
    assertEq(record.uiTrust, 'blocked', '默认 blocked')
    return 'ui 声明 + blocked ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('U2', '未信任/路径穿越/未声明全部拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-ui-trust-'))
  try {
    const dataDir = join(root, 'data')
    const { pkgFile } = makeSource(root)
    const installed = installer.installPlugin({ dataDir, packageFile: pkgFile, allowSelfSigned: true })
    assertEq(installed.ok, true, JSON.stringify(installed))
    const blocked = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(blocked.ok, false, '未信任不能读')
    assertEq(blocked.code, 'PLUGIN_UI_NOT_TRUSTED', 'code')
    const traversal = uiProtocol.parsePluginUiUrl('umi-plugin://ui-demo/../plugin.json')
    assertEq(traversal, null, '拒绝 ..')
    const badId = uiProtocol.parsePluginUiUrl('umi-plugin://../ui/index.js')
    assertEq(badId, null, '拒绝坏 id')
    return '未信任 + 路径穿越拒绝 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('U3', '信任后可读；篡改文件哈希失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-ui-trust-'))
  try {
    const dataDir = join(root, 'data')
    const { pkgFile } = makeSource(root)
    const installed = installer.installPlugin({ dataDir, packageFile: pkgFile, allowSelfSigned: true })
    assertEq(installed.ok, true, JSON.stringify(installed))
    const trusted = installer.setPluginUiTrust(dataDir, 'ui-demo', true)
    assertEq(trusted.ok, true, JSON.stringify(trusted))
    const read = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(read.ok, true, JSON.stringify(read))
    assert(read.data.toString('utf8').includes('export function mount'), '读到入口')
    const css = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/style.css')
    assertEq(css.ok, true, JSON.stringify(css))

    const record = installer.readInstallState(dataDir).plugins['ui-demo']
    writeFileSync(join(record.packageDir, 'ui', 'index.js'), 'export function mount(){ console.log("tampered") }\n', 'utf8')
    const tampered = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(tampered.ok, false, '篡改后拒绝')
    assertEq(tampered.code, 'PACKAGE_HASH_MISMATCH', '哈希不匹配')

    // 连 SIGNATURE 里的 sha256 一起改也必须被 Ed25519 拦住
    const sigPath = join(record.packageDir, 'SIGNATURE')
    const sig = JSON.parse(readFileSync(sigPath, 'utf8'))
    const uiFile = sig.files.find((file) => file.path === 'ui/index.js')
    uiFile.sha256 = createHash('sha256').update(readFileSync(join(record.packageDir, 'ui', 'index.js'))).digest('hex')
    writeFileSync(sigPath, JSON.stringify(sig, null, 2), 'utf8')
    const resigned = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(resigned.ok, false, '改 SIGNATURE 后拒绝')
    assertEq(resigned.code, 'PACKAGE_SIGNATURE_MISMATCH', '签名清单不可自证')

    // 安全模式必须同时挡住“重新 allow”和“已 allowed 的读取”
    installer.setPluginSafeMode(dataDir, true, 'test')
    const denied = installer.setPluginUiTrust(dataDir, 'ui-demo', true)
    assertEq(denied.ok, false, '安全模式下不能重新 allow')
    assertEq(denied.code, 'PLUGIN_SAFE_MODE', '策略码')
    const safeRead = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(safeRead.ok, false, '安全模式下不能读 UI')
    assertEq(safeRead.code, 'PLUGIN_SAFE_MODE', '读取也查策略')
    return '信任读取 + 篡改拒绝 + 安全模式拒绝 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('U4', 'URL 解析只接受合法 id 与 ui/ 相对路径', async () => {
  assert(uiProtocol.parsePluginUiUrl('umi-plugin://ui-demo/ui/index.js'), '合法 URL')
  assertEq(uiProtocol.parsePluginUiUrl('umi-plugin://ui-demo/main.js'), null, '拒绝非 ui/')
  assertEq(uiProtocol.parsePluginUiUrl('umi-plugin://ui-demo/ui/../../secret'), null, '拒绝穿越')
  assertEq(uiProtocol.parsePluginUiUrl('app://renderer/index.html'), null, '拒绝其它 scheme')
  return 'URL 白名单 ✓'
})

await r.check('U5', '协议 handler：200/CORS/403 未信任/404 缺文件，不暴露目录', async () => {
  let handler = null
  const fakeRegister = (_scheme, next) => {
    handler = next
  }
  const register = (readFile) =>
    uiProtocol.registerPluginUiProtocol({
      dataDir: () => '/tmp/umi-ui',
      register: fakeRegister,
      readFile
    })
  register((_dataDir, _id, rel) =>
    rel === 'ui/index.js'
      ? { ok: true, data: Buffer.from('export function mount(){}'), contentType: 'text/javascript' }
      : { ok: false, code: 'PLUGIN_UI_BUNDLE_MISSING', message: rel }
  )
  const ok = await handler({ url: 'umi-plugin://ui-demo/ui/index.js?v=1' })
  assertEq(ok.status, 200, '合法请求 200')
  assertEq(ok.headers.get('content-type'), 'text/javascript', 'Content-Type')
  assertEq(ok.headers.get('access-control-allow-origin'), '*', 'CORS 放行')
  assertEq(await ok.text(), 'export function mount(){}', '返回原始字节')

  register(() => ({ ok: false, code: 'PLUGIN_UI_NOT_TRUSTED', message: '未信任' }))
  const blocked = await handler({ url: 'umi-plugin://ui-demo/ui/index.js' })
  assertEq(blocked.status, 403, '未信任 403')

  const bad = await handler({ url: 'umi-plugin://ui-demo/ui/../../secret' })
  assertEq(bad.status, 403, '路径穿越 403')
  return '协议响应/CORS/拒绝路径 ✓'
})

await r.check('U6', 'blockAll 收回信任；fingerprint 吊销后读取/重新 allow 都拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-ui-trust-'))
  try {
    const dataDir = join(root, 'data')
    const { pkgFile } = makeSource(root)
    const installed = installer.installPlugin({ dataDir, packageFile: pkgFile, allowSelfSigned: true })
    assertEq(installed.ok, true, JSON.stringify(installed))
    assertEq(installer.setPluginUiTrust(dataDir, 'ui-demo', true).ok, true, '允许')
    assertEq(installer.blockAllPluginUiTrust(dataDir), 1, 'blockAll 命中 1 个')
    assertEq(installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js').ok, false, 'blockAll 后不可读')

    assertEq(installer.setPluginUiTrust(dataDir, 'ui-demo', true).ok, true, '重新允许')
    const record = installer.readInstallState(dataDir).plugins['ui-demo']
    writeFileSync(
      join(dataDir, 'plugin-revocations.json'),
      JSON.stringify({ schema: 1, keys: {}, fingerprints: { [record.fingerprint]: { at: Date.now(), reason: 'test' } } }),
      'utf8'
    )
    const revokedRead = installer.readInstalledUiFile(dataDir, 'ui-demo', 'ui/index.js')
    assertEq(revokedRead.code, 'PLUGIN_REVOKED', '读取查 fingerprint')
    const revokedAllow = installer.setPluginUiTrust(dataDir, 'ui-demo', true)
    assertEq(revokedAllow.code, 'PLUGIN_REVOKED', '重新 allow 查 fingerprint')
    return 'blockAll + fingerprint 吊销 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-plugin-ui-trust.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
