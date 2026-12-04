// test/plugin-installer.accept.mjs —— Phase 2 C2：安装/更新/回滚/卸载
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, bundleEntry, assert, assertDeepEq, assertEq, printResult, writeJson, __dirname } from './_lib.mjs'

const r = new Recorder('Phase 2 · 插件安装/更新/回滚（C2）')
const mod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginInstaller.ts', 'installer.mjs', { externals: ['adm-zip'] })).href
)
const pkg = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginPackage.ts', 'installer-pkg.mjs', { externals: ['adm-zip'] })).href
)

function makeSource(dir, version = '1.0.0', main = 'module.exports={activate(){}}', apiVersion = undefined, id = 'demo') {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id, version, name: `Demo ${id}`, ...(apiVersion === undefined ? {} : { apiVersion }) }),
    'utf8'
  )
  writeFileSync(join(dir, 'main.js'), main, 'utf8')
}

function addUi(dir) {
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(join(dir, 'ui', 'index.js'), 'export function mount(){}', 'utf8')
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))
  manifest.ui = { apiVersion: 1, entry: 'ui/index.js' }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest), 'utf8')
}

async function pack(dir, source, version, reuseKey = null) {
  const kp = reuseKey ?? pkg.generateSigningKeyPair()
  const out = join(dir, `demo-${version}.umi-plugin`)
  pkg.packPlugin({
    sourceDir: source,
    outFile: out,
    keyId: kp.keyId,
    privateKeyPem: kp.privateKeyPem,
    publicKeyBase64: kp.publicKeyBase64
  })
  return { out, kp }
}

await r.check('C2-1', '首次安装：验签 → 解包到 plugin-packages/<id>/<version> → 状态/数据目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const src = join(root, 'src')
    makeSource(src)
    const { out } = await pack(root, src, '1.0.0')
    const dataDir = join(root, 'data')
    const res = mod.installPlugin({
      dataDir,
      packageFile: out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(res.ok, true, JSON.stringify(res))
    assertEq(res.record.version, '1.0.0')
    assertEq(res.record.trustLevel, 'self')
    assert(existsSync(join(dataDir, 'plugin-packages', 'demo', '1.0.0', 'main.js')), '包文件解出')
    assert(existsSync(join(dataDir, 'plugin-data', 'demo')), '数据目录创建')
    const state = mod.readInstallState(dataDir)
    assertEq(state.plugins.demo.version, '1.0.0', '状态写入')
    return '首次安装 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-2', '更新：旧版本进 previous、数据先快照；回滚恢复版本与数据', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src1 = join(root, 'src1')
    makeSource(src1, '1.0.0')
    const p1 = await pack(root, src1, '1.0.0')
    assertEq(mod.installPlugin({ dataDir, packageFile: p1.out, allowSelfSigned: true, now: 1000 }).ok, true)
    // 用户停用后更新：enabled 必须保留 false，不能又被安装器写回 true
    const state = mod.readInstallState(dataDir)
    state.plugins.demo.enabled = false
    writeFileSync(join(dataDir, 'plugin-install-state.json'), JSON.stringify(state, null, 2), 'utf8')
    writeFileSync(join(dataDir, 'plugin-data', 'demo', 'keep.txt'), 'v1-data', 'utf8')

    const src2 = join(root, 'src2')
    makeSource(src2, '1.1.0', 'module.exports={activate(){return "v2"}}')
    const p2 = await pack(root, src2, '1.1.0', p1.kp)
    const upd = mod.installPlugin({ dataDir, packageFile: p2.out, allowSelfSigned: true, now: 2000 })
    assertEq(upd.ok, true, JSON.stringify(upd))
    assertEq(upd.record.version, '1.1.0')
    assertEq(upd.record.enabled, false, '更新保留用户停用状态')
    assertEq(upd.record.previous.version, '1.0.0')
    assert(existsSync(upd.record.previous.backupDir), '数据快照')
    assertEq(readFileSync(join(dataDir, 'plugin-data', 'demo', 'keep.txt'), 'utf8'), 'v1-data', '更新不改数据')

    writeFileSync(join(dataDir, 'plugin-data', 'demo', 'keep.txt'), 'v2-data', 'utf8')
    const rb = mod.rollbackPlugin(dataDir, 'demo')
    assertEq(rb.ok, true, JSON.stringify(rb))
    assertEq(rb.record.version, '1.0.0', '回滚版本')
    assertEq(readFileSync(join(dataDir, 'plugin-data', 'demo', 'keep.txt'), 'utf8'), 'v1-data', '回滚恢复快照')
    return '更新/回滚 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-3', '卸载：默认保留数据；keepData=false 删数据；未知 id 拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src = join(root, 'src')
    makeSource(src)
    const p = await pack(root, src, '1.0.0')
    mod.installPlugin({ dataDir, packageFile: p.out, allowSelfSigned: true })
    writeFileSync(join(dataDir, 'plugin-data', 'demo', 'x.txt'), 'x', 'utf8')
    assertEq(mod.uninstallPlugin(dataDir, 'demo', true).ok, true)
    assert(!existsSync(join(dataDir, 'plugin-packages', 'demo', '1.0.0')), '包已删')
    assert(existsSync(join(dataDir, 'plugin-data', 'demo', 'x.txt')), '数据保留')
    assertEq(mod.readInstallState(dataDir).plugins.demo, undefined, '状态移除')
    assertEq(mod.uninstallPlugin(dataDir, 'missing').code, 'PLUGIN_NOT_INSTALLED', '未知 id')
    return '卸载 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-4', '篡改包/未信任签名安装一律拒绝，且不写状态', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const src = join(root, 'src')
    makeSource(src)
    const p = await pack(root, src, '1.0.0')
    const dataDir = join(root, 'data')
    const denied = mod.installPlugin({ dataDir, packageFile: p.out })
    assertEq(denied.ok, false, 'self 未授权拒绝')
    assertEq(denied.code, 'PACKAGE_UNTRUSTED_KEY', '错误码')
    assertEq(mod.readInstallState(dataDir).plugins.demo, undefined, '不写状态')
    return '安装拒绝 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-5', 'C3 兼容：apiVersion/engines.host 不兼容拒绝安装', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const src = join(root, 'src')
    mkdirSync(src, { recursive: true })
    writeFileSync(
      join(src, 'plugin.json'),
      JSON.stringify({ id: 'demo', version: '1.0.0', name: 'Demo', apiVersion: 1, engines: { host: '>=9.0.0 <10.0.0' } }),
      'utf8'
    )
    writeFileSync(join(src, 'main.js'), 'module.exports={}', 'utf8')
    const p = await pack(root, src, '1.0.0')
    const res = mod.installPlugin({
      dataDir: join(root, 'data'),
      packageFile: p.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0'
    })
    assertEq(res.ok, false, '不兼容拒绝')
    assertEq(res.code, 'PLUGIN_INCOMPATIBLE', '兼容错误码')
    return '兼容门 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-6', 'C8 审计/诊断：安装、更新、回滚、卸载都有 JSONL；诊断不含密钥', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src1 = join(root, 'src1')
    makeSource(src1, '1.0.0')
    const p1 = await pack(root, src1, '1.0.0')
    mod.installPlugin({ dataDir, packageFile: p1.out, allowSelfSigned: true })
    const src2 = join(root, 'src2')
    makeSource(src2, '1.1.0')
    const p2 = await pack(root, src2, '1.1.0', p1.kp)
    mod.installPlugin({ dataDir, packageFile: p2.out, allowSelfSigned: true })
    mod.rollbackPlugin(dataDir, 'demo')
    mod.uninstallPlugin(dataDir, 'demo', true)
    const lines = readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8').split('\n').filter(Boolean)
    assertEq(lines.length, 4, '4 条审计')
    assert(lines.some((line) => JSON.parse(line).action === 'rollback'), '回滚审计')
    assert(!readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8').includes(root), '不写绝对路径')
    const diag = mod.collectPluginDiagnostics(dataDir)
    assertEq(diag.installed, 0, '诊断安装数')
    assertEq(diag.auditLines, 4, '诊断审计行')
    assert(!JSON.stringify(diag).includes('privateKey'), '诊断无密钥')
    return '审计/诊断 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-7', 'C8 备份保留：多轮更新后只保留最近 5 份快照', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src = join(root, 'src')
    makeSource(src, '1.0.0')
    const p0 = await pack(root, src, '1.0.0')
    mod.installPlugin({ dataDir, packageFile: p0.out, allowSelfSigned: true })
    writeFileSync(join(dataDir, 'plugin-data', 'demo', 'x.txt'), 'x', 'utf8')
    for (let i = 1; i <= 7; i += 1) {
      const s = join(root, `src-${i}`)
      makeSource(s, `1.0.${i}`)
      const p = await pack(root, s, `1.0.${i}`, p0.kp)
      const res = mod.installPlugin({ dataDir, packageFile: p.out, allowSelfSigned: true, maxBackups: 5 })
      assertEq(res.ok, true, JSON.stringify(res))
    }
    const backups = readdirSync(join(dataDir, 'plugin-backups', 'demo'), { withFileTypes: true }).filter((e) => e.isDirectory())
    assertEq(backups.length, 5, '保留 5 份')
    return '备份保留 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-8', 'P0 安装器：保留 id / 非公开服务拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const make = (name, manifest) => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest), 'utf8')
      writeFileSync(join(dir, 'main.js'), 'module.exports={}', 'utf8')
      return dir
    }
    const workSrc = make('work-src', { id: 'work', version: '1.0.0', name: 'Work' })
    const p1 = await pack(root, workSrc, '1.0.0')
    const reserved = mod.installPlugin({ dataDir: join(root, 'd1'), packageFile: p1.out, allowSelfSigned: true })
    assertEq(reserved.code, 'PLUGIN_ID_RESERVED', '保留 id')
    // B3 后 http/dialog 已是公开服务；这里改用仍属内部能力的 consent 验证 fail-closed
    const internalSrc = make('internal-src', { id: 'demo-internal', version: '1.0.0', name: 'I', permissions: { services: ['consent'] } })
    const p2 = await pack(root, internalSrc, '1.0.0')
    const denied = mod.installPlugin({ dataDir: join(root, 'd2'), packageFile: p2.out, allowSelfSigned: true })
    assertEq(denied.code, 'PLUGIN_PERMISSION_DENIED', '非公开服务（consent）')
    return '安装器校验 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-9', 'TOFU：首装写指纹；inspect 区分首次/已信任；换指纹 inspect 提前拒绝；失败安装不留指纹（含 parse 之后失败）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src = join(root, 'src')
    makeSource(src, '1.0.0')
    const kp1 = pkg.generateSigningKeyPair()
    const p1 = join(root, 'p1.umi-plugin')
    pkg.packPlugin({ sourceDir: src, outFile: p1, keyId: 'self-fixed', privateKeyPem: kp1.privateKeyPem, publicKeyBase64: kp1.publicKeyBase64 })
    // 首装前：inspect 必须判「首次」，UI 才会要求勾选 TOFU
    const before = mod.inspectPluginPackage({ packageFile: p1, allowSelfSigned: true, dataDir })
    assertEq(before.tofu, 'new', '首装前 tofu=new')
    const first = mod.installPlugin({ dataDir, packageFile: p1, allowSelfSigned: true, now: 1000 })
    assertEq(first.ok, true, JSON.stringify(first))
    const trust = JSON.parse(readFileSync(join(dataDir, 'plugin-trust.json'), 'utf8'))
    assertEq(trust.keys['self-fixed'].fingerprint, kp1.fingerprint, 'TOFU 落盘')
    const inspect = mod.inspectPluginPackage({ packageFile: p1, allowSelfSigned: true, dataDir })
    assertEq(inspect.ok, true, JSON.stringify(inspect))
    assertEq(inspect.fingerprint, kp1.fingerprint, 'inspect 指纹')
    assertEq(inspect.tofu, 'known', '已信任后 tofu=known（更新不该再要求勾选）')
    const kp2 = pkg.generateSigningKeyPair()
    const p2 = join(root, 'p2.umi-plugin')
    pkg.packPlugin({ sourceDir: src, outFile: p2, keyId: 'self-fixed', privateKeyPem: kp2.privateKeyPem, publicKeyBase64: kp2.publicKeyBase64 })
    const changedInspect = mod.inspectPluginPackage({ packageFile: p2, allowSelfSigned: true, dataDir })
    assertEq(changedInspect.code, 'PACKAGE_TOFU_MISMATCH', 'inspect 提前拒绝指纹变化')
    const changed = mod.installPlugin({ dataDir, packageFile: p2, allowSelfSigned: true })
    assertEq(changed.code, 'PACKAGE_TOFU_MISMATCH', '指纹变化拒绝')
    // parseManifest **之后**的失败（权限扩大）也不得改动 TOFU：用 now 固定时间戳验证
    // lastSeen 没被刷新。若 writeTrust 被挪回校验中途（parse 后、权限检查前），这里会红。
    const escSrc = join(root, 'esc-src')
    mkdirSync(escSrc, { recursive: true })
    writeFileSync(
      join(escSrc, 'plugin.json'),
      JSON.stringify({ id: 'demo', version: '1.1.0', name: 'Demo', permissions: { services: ['kv'] } }),
      'utf8'
    )
    writeFileSync(join(escSrc, 'main.js'), 'module.exports={}', 'utf8')
    const pEsc = join(root, 'esc.umi-plugin')
    pkg.packPlugin({ sourceDir: escSrc, outFile: pEsc, keyId: 'self-fixed', privateKeyPem: kp1.privateKeyPem, publicKeyBase64: kp1.publicKeyBase64 })
    const escalated = mod.installPlugin({ dataDir, packageFile: pEsc, allowSelfSigned: true, now: 2000 })
    assertEq(escalated.code, 'PLUGIN_PERMISSION_ESCALATION', '权限扩大拒绝安装')
    const trustEsc = JSON.parse(readFileSync(join(dataDir, 'plugin-trust.json'), 'utf8'))
    assertEq(trustEsc.keys['self-fixed'].lastSeen, 1000, 'parse 之后的失败不得刷新 TOFU lastSeen')
    // 签名对但 manifest/引擎不兼容：安装失败，且不得记住新 key 的指纹
    const kp3 = pkg.generateSigningKeyPair()
    const badSrc = join(root, 'bad-src')
    mkdirSync(badSrc, { recursive: true })
    writeFileSync(
      join(badSrc, 'plugin.json'),
      JSON.stringify({ id: 'late', version: '9.9.9', name: 'Late', engines: { host: '>=6.0.0 <7.0.0' } }),
      'utf8'
    )
    writeFileSync(join(badSrc, 'main.js'), 'module.exports={}', 'utf8')
    const p3 = join(root, 'p3.umi-plugin')
    pkg.packPlugin({ sourceDir: badSrc, outFile: p3, keyId: 'self-late', privateKeyPem: kp3.privateKeyPem, publicKeyBase64: kp3.publicKeyBase64 })
    const bad = mod.installPlugin({ dataDir, packageFile: p3, allowSelfSigned: true, hostVersion: '5.0.0' })
    assertEq(bad.code, 'PLUGIN_INCOMPATIBLE', '不兼容包拒绝安装')
    const trustAfter = JSON.parse(readFileSync(join(dataDir, 'plugin-trust.json'), 'utf8'))
    assert(!trustAfter.keys['self-late'], '失败安装不得写入 TOFU 指纹')
    return 'TOFU 持久化 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-10', 'C3 兼容矩阵：4.x/5.x 引擎通过，6.x 拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const cases = [
      { version: '1.0.0', engines: '>=4.3.0 <6.0.0', ok: true },
      { version: '1.1.0', engines: '>=5.0.0 <6.0.0', ok: true },
      { version: '2.0.0', engines: '>=6.0.0 <7.0.0', ok: false }
    ]
    for (const item of cases) {
      const src = join(root, item.version)
      mkdirSync(src, { recursive: true })
      writeFileSync(join(src, 'plugin.json'), JSON.stringify({ id: 'matrix', version: item.version, name: 'M', engines: { host: item.engines } }), 'utf8')
      writeFileSync(join(src, 'main.js'), 'module.exports={}', 'utf8')
      const p = await pack(root, src, item.version)
      const res = mod.installPlugin({ dataDir: join(root, `d-${item.version}`), packageFile: p.out, allowSelfSigned: true, hostVersion: '5.0.0' })
      if (item.ok) assertEq(res.ok, true, `${item.engines}: ${JSON.stringify(res)}`)
      else assertEq(res.code, 'PLUGIN_INCOMPATIBLE', `${item.engines} 拒绝`)
    }
    return 'C3 矩阵 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-11', 'C4 吊销：plugin-revocations.json 命中的 keyId 拒绝安装', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const src = join(root, 'src')
    makeSource(src, '1.0.0')
    const packed = await pack(root, src, '1.0.0')
    writeFileSync(join(dataDir, 'plugin-revocations.json'), JSON.stringify({ keys: { [packed.kp.keyId]: { reason: 'test' } } }), 'utf8')
    const res = mod.installPlugin({ dataDir, packageFile: packed.out, allowSelfSigned: true })
    assertEq(res.code, 'PLUGIN_REVOKED', '吊销拒绝')
    return '吊销 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-12', 'C8 失败审计 + kill switch：失败写 JSONL；开关存在时拒绝安装', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src = join(root, 'src')
    makeSource(src, '1.0.0')
    const p = await pack(root, src, '1.0.0')
    const denied = mod.installPlugin({ dataDir, packageFile: p.out })
    assertEq(denied.ok, false, '未信任拒绝')
    const audit = readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8').split('\n').filter(Boolean)
    assert(audit.some((line) => JSON.parse(line).ok === false && JSON.parse(line).code === 'PACKAGE_UNTRUSTED_KEY'), '失败审计')
    mod.setPluginKillSwitch(dataDir, true, 'test')
    const killed = mod.installPlugin({ dataDir, packageFile: p.out, allowSelfSigned: true })
    assertEq(killed.code, 'PLUGIN_KILL_SWITCH', 'kill switch 拒绝')
    mod.setPluginKillSwitch(dataDir, false)
    assertEq(mod.installPlugin({ dataDir, packageFile: p.out, allowSelfSigned: true }).ok, true, '关闭后可安装')
    return '失败审计/kill switch ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-13', 'TOFU 更新换 keyId：自签插件拒绝静默换 key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-'))
  try {
    const dataDir = join(root, 'data')
    const src = join(root, 'src')
    makeSource(src, '1.0.0')
    const p1 = await pack(root, src, '1.0.0')
    assertEq(mod.installPlugin({ dataDir, packageFile: p1.out, allowSelfSigned: true }).ok, true)
    const kp2 = pkg.generateSigningKeyPair()
    const p2 = join(root, 'p2.umi-plugin')
    pkg.packPlugin({ sourceDir: src, outFile: p2, keyId: kp2.keyId, privateKeyPem: kp2.privateKeyPem, publicKeyBase64: kp2.publicKeyBase64 })
    const changed = mod.installPlugin({ dataDir, packageFile: p2, allowSelfSigned: true })
    assertEq(changed.code, 'PACKAGE_KEY_ID_CHANGED', 'keyId 变化拒绝')
    return 'TOFU keyId ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-14', '安装态：installed → broken 落盘；更新恢复 installed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-status-'))
  try {
    const src = join(root, 'src')
    makeSource(src)
    const first = await pack(root, src, '1.0.0')
    const dataDir = join(root, 'data')
    const installed = mod.installPlugin({
      dataDir,
      packageFile: first.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(installed.ok, true, JSON.stringify(installed))
    assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '安装后 status=installed')

    assertEq(mod.markPluginRuntimeStatus(dataDir, 'demo', 'broken', '隔离进程退出'), true, '标 broken')
    const broken = mod.readInstallState(dataDir).plugins.demo
    assertEq(broken.status, 'broken', 'disk status=broken')
    assertEq(broken.lastError, '隔离进程退出', 'lastError')
    assertEq(mod.markPluginRuntimeStatus(dataDir, 'missing', 'broken'), false, '未知插件返回 false')

    // lastError 脱敏：盘符/含空格盘符/UNC/POSIX（含全角冒号后）一律替换，不能漏
    for (const raw of [
      'C:\\secret\\plugin.js 启动失败',
      'C:\\Program Files\\Umi\\x\\y 启动失败',
      '\\\\srv\\share\\plugin.js 启动失败',
      '无法检查 reparse point：/home/alice/.config/umi/plugins/x'
    ]) {
      mod.markPluginRuntimeStatus(dataDir, 'demo', 'broken', raw)
      const value = mod.readInstallState(dataDir).plugins.demo.lastError
      assert(value.includes('<path>'), `脱敏 ${raw} → ${value}`)
      assert(!/secret|srv|share|alice|Program Files/i.test(value), `不泄漏 ${raw} → ${value}`)
    }

    const src2 = join(root, 'src2')
    makeSource(src2, '2.0.0', 'module.exports={activate(){return "v2"}}')
    const second = await pack(root, src2, '2.0.0', first.kp)
    const updated = mod.installPlugin({
      dataDir,
      packageFile: second.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(updated.ok, true, JSON.stringify(updated))
    assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '更新后恢复 installed')

    // 回滚也恢复 installed（previous 来自更新前的记录）
    mod.markPluginRuntimeStatus(dataDir, 'demo', 'broken', 'again')
    const rb = mod.rollbackPlugin(dataDir, 'demo')
    assertEq(rb.ok, true, JSON.stringify(rb))
    assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '回滚后 installed')
    return '安装态 broken ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-15', 'C3 N/N-1：apiVersion 0 可安装并记入安装态；N+1 拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-apiver-'))
  try {
    const okSrc = join(root, 'src-ok')
    makeSource(okSrc, '1.0.0', 'module.exports={activate(){}}', 0)
    const okPkg = await pack(root, okSrc, '1.0.0')
    const dataDir = join(root, 'data-ok')
    const installed = mod.installPlugin({
      dataDir,
      packageFile: okPkg.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(installed.ok, true, JSON.stringify(installed))
    assertEq(installed.record.apiVersion, 0, 'apiVersion 0 记入安装态')
    assertEq(mod.readInstallState(dataDir).plugins.demo.apiVersion, 0, '状态文件带 apiVersion')

    const badSrc = join(root, 'src-bad')
    makeSource(badSrc, '2.0.0', 'module.exports={activate(){}}', 2)
    const badPkg = await pack(root, badSrc, '2.0.0')
    const bad = mod.installPlugin({
      dataDir: join(root, 'data-bad'),
      packageFile: badPkg.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(bad.ok, false, 'apiVersion N+1 拒绝安装')
    assertEq(bad.code, 'PLUGIN_INCOMPATIBLE', '拒绝码')
    return 'N/N-1 安装 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-16', 'C3 预览/更新/回滚 apiVersion：预览拦 N+1、N-1 告警；回滚恢复旧版本 apiVersion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-apiver2-'))
  try {
    const src0 = join(root, 'src-0')
    makeSource(src0, '1.1.0', 'module.exports={activate(){}}', 0)
    const pkg0 = await pack(root, src0, '1.1.0')
    const dataDir = join(root, 'data')
    const keyring = undefined
    const inspect0 = mod.inspectPluginPackage({
      packageFile: pkg0.out,
      allowSelfSigned: true,
      dataDir
    })
    assertEq(inspect0.ok, true, JSON.stringify(inspect0))
    assertEq(inspect0.apiVersion, 0, '预览返回 apiVersion')
    assert(/弃用/.test(inspect0.deprecation ?? ''), '预览带弃用告警')

    const srcBad = join(root, 'src-bad')
    makeSource(srcBad, '2.0.0', 'module.exports={activate(){}}', 2)
    const pkgBad = await pack(root, srcBad, '2.0.0')
    const inspectBad = mod.inspectPluginPackage({ packageFile: pkgBad.out, allowSelfSigned: true })
    assertEq(inspectBad.ok, false, '预览拒绝 N+1')
    assertEq(inspectBad.code, 'PLUGIN_INCOMPATIBLE', '预览错误码')

    // v1.0(api1) → v1.1(api0) 更新，回滚应恢复 api1
    const src1 = join(root, 'src-1')
    makeSource(src1, '1.0.0', 'module.exports={activate(){}}', 1)
    const pkg1 = await pack(root, src1, '1.0.0', pkg0.kp)
    const first = await mod.installPlugin({
      dataDir,
      packageFile: pkg1.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(first.ok, true, JSON.stringify(first))
    assertEq(mod.readInstallState(dataDir).plugins.demo.apiVersion, 1, 'v1 api1')

    const key = first.record
    const second = mod.installPlugin({
      dataDir,
      packageFile: pkg0.out,
      allowSelfSigned: true,
      hostVersion: '5.0.0',
      stagingChildSource: join(root, 'child.js')
    })
    assertEq(second.ok, true, JSON.stringify(second))
    assertEq(mod.readInstallState(dataDir).plugins.demo.apiVersion, 0, 'v1.1 api0')
    assertEq(mod.readInstallState(dataDir).plugins.demo.previous?.apiVersion, 1, 'previous 保存 api1')

    const rolled = mod.rollbackPlugin(dataDir, 'demo')
    assertEq(rolled.ok, true, JSON.stringify(rolled))
    assertEq(mod.readInstallState(dataDir).plugins.demo.apiVersion, 1, '回滚恢复 api1')
    assert(key, 'record 可用')
    return '预览/回滚 apiVersion ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-17', '安装事务崩溃恢复：半装目录清理 / 已有记录标 broken / 活跃事务不误伤', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-journal-'))
  try {
    const dataDir = join(root, 'data')
    const journalFile = join(dataDir, 'plugin-install-journal.json')
    mkdirSync(dataDir, { recursive: true })

    // 1) 新装中断：无记录，留下半装目录
    const half = join(dataDir, 'plugin-packages', 'ghost', '1.0.0')
    mkdirSync(half, { recursive: true })
    writeFileSync(join(half, 'main.js'), 'x', 'utf8')
    writeFileSync(
      journalFile,
      JSON.stringify({
        schema: 1,
        entries: {
          ghost: { id: 'ghost', phase: 'install', startedAt: 1, pid: 999999, packageDir: half }
        }
      }),
      'utf8'
    )
    let recovered = mod.recoverInterruptedInstalls(dataDir, Date.now())
    assertDeepEq(recovered.recovered, ['ghost'], '回收 ghost')
    assert(!existsSync(half), '半装目录已清')
    assertEq(Object.keys(JSON.parse(readFileSync(journalFile, 'utf8')).entries).length, 0, 'journal 已清')

    // 2) 更新中断：已有记录 → broken
    const installed = await installFromFixture(root)
    assertEq(installed.ok, true, '先正常安装')
    writeFileSync(
      join(dataDir, 'plugin-install-journal.json'),
      JSON.stringify({
        schema: 1,
        entries: {
          demo: { id: 'demo', phase: 'update', startedAt: 1, pid: 999999 }
        }
      }),
      'utf8'
    )
    recovered = mod.recoverInterruptedInstalls(dataDir, Date.now())
    assertDeepEq(recovered.recovered, ['demo'], '回收 demo')
    const broken = mod.readInstallState(dataDir).plugins.demo
    assertEq(broken.status, 'broken', '中断更新标 broken')
    assert(/进程中断/.test(broken.lastError ?? ''), 'lastError 说明中断')

    // 3) 同进程活跃事务不误伤
    mod.beginInstallTransaction(dataDir, 'demo', 'update')
    recovered = mod.recoverInterruptedInstalls(dataDir, Date.now())
    assertDeepEq(recovered.recovered, [], '活跃事务不回收')
    mod.endInstallTransaction(dataDir, 'demo')

    // 4) 正常安装结束不留事务
    const ok = await installFromFixture(root, '2.0.0', join(root, 'data2'))
    assertEq(ok.ok, true, '再次安装')
    const journal2 = JSON.parse(readFileSync(join(root, 'data2', 'plugin-install-journal.json'), 'utf8'))
    assertEq(Object.keys(journal2.entries).length, 0, '成功安装后 journal 为空')
    return '安装崩溃恢复 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

async function installFromFixture(root, version = '1.0.0', dataDir = join(root, 'data')) {
  const src = join(root, `src-${version}`)
  makeSource(src, version)
  const p = await pack(root, src, version)
  return mod.installPlugin({
    dataDir,
    packageFile: p.out,
    allowSelfSigned: true,
    hostVersion: '5.0.0',
    stagingChildSource: join(root, 'child.js')
  })
}

await r.check('C2-18', '安装恢复边界：已完成事务/更新孤儿/staging 清扫/坏 journal 不反噬安装', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-journal2-'))
  try {
    const dataDir = join(root, 'data')
    const journalFile = join(dataDir, 'plugin-install-journal.json')
    mkdirSync(dataDir, { recursive: true })

    // 1) 事务已完成但 end 失败（记录版本与 journal 一致）→ 不标 broken，只清 journal
    const installed = await installFromFixture(root, '1.0.0', dataDir)
    assertEq(installed.ok, true, '先安装')
    writeFileSync(
      journalFile,
      JSON.stringify({
        schema: 1,
        entries: { demo: { id: 'demo', version: '1.0.0', phase: 'install', startedAt: 1, pid: 999999 } }
      }),
      'utf8'
    )
    mod.recoverInterruptedInstalls(dataDir, Date.now())
    assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'installed', '已完成事务不误标 broken')
    assertEq(Object.keys(JSON.parse(readFileSync(journalFile, 'utf8')).entries).length, 0, 'journal 清空')

    // 2) 更新孤儿：包目录 + journal phase=update → broken 并清孤儿目录
    const orphan = join(dataDir, 'plugin-packages', 'demo', '2.0.0')
    mkdirSync(orphan, { recursive: true })
    writeFileSync(
      journalFile,
      JSON.stringify({
        schema: 1,
        entries: { demo: { id: 'demo', version: '2.0.0', phase: 'update', startedAt: 1, pid: 999999, packageDir: orphan } }
      }),
      'utf8'
    )
    mod.recoverInterruptedInstalls(dataDir, Date.now())
    assertEq(mod.readInstallState(dataDir).plugins.demo.status, 'broken', '更新中断标 broken')
    assert(!existsSync(orphan), '更新孤儿包目录已清')

    // 3) staging 清扫（解包期崩溃无 journal）
    const staging = join(dataDir, 'plugin-packages', 'demo', '.staging-123')
    mkdirSync(staging, { recursive: true })
    mod.recoverInterruptedInstalls(dataDir, Date.now())
    assert(!existsSync(staging), 'staging 已清')

    // 4) 非法 journal id 不越界删目录
    const victim = join(root, 'victim')
    mkdirSync(victim, { recursive: true })
    writeFileSync(
      journalFile,
      JSON.stringify({
        schema: 1,
        entries: {
          '..\\victim': {
            id: '..\\victim',
            phase: 'install',
            startedAt: 1,
            pid: 999999,
            packageDir: join(dataDir, 'plugin-packages', '..', '..', 'victim')
          }
        }
      }),
      'utf8'
    )
    mod.recoverInterruptedInstalls(dataDir, Date.now())
    assert(existsSync(victim), '非法 id 不删外部目录')

    // 5) journal 写失败不反噬安装（journal 路径被目录占用）
    const dataDir2 = join(root, 'data2')
    mkdirSync(join(dataDir2, 'plugin-install-journal.json'), { recursive: true })
    const ok = await installFromFixture(root, '3.0.0', dataDir2)
    assertEq(ok.ok, true, 'journal 写失败仍安装成功')
    return '恢复边界 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('C2-19', '多插件：更新/回滚 alpha 不碰 beta，且回滚恢复 alpha 的 ctx.db', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-inst-multi-'))
  try {
    const srcA = join(root, 'src-alpha')
    const srcB = join(root, 'src-beta')
    makeSource(srcA, '1.0.0', 'module.exports={activate(){}}', undefined, 'alpha')
    addUi(srcA)
    makeSource(srcB, '1.0.0', 'module.exports={activate(){}}', undefined, 'beta')
    const pkgARoot = join(root, 'pkg-a')
    const pkgBRoot = join(root, 'pkg-b')
    mkdirSync(pkgARoot)
    mkdirSync(pkgBRoot)
    const a1 = await pack(pkgARoot, srcA, '1.0.0')
    const b1 = await pack(pkgBRoot, srcB, '1.0.0')
    const dataDir = join(root, 'data')
    const install = (packageFile, allowSelfSigned = true) =>
      mod.installPlugin({ dataDir, packageFile, allowSelfSigned, hostVersion: '5.0.0' })

    assertEq((await install(a1.out)).ok, true, '安装 alpha')
    assertEq((await install(b1.out)).ok, true, '安装 beta')
    assertEq(mod.readInstallState(dataDir).plugins.alpha.version, '1.0.0')
    assertEq(mod.readInstallState(dataDir).plugins.beta.version, '1.0.0')

    const dbDir = join(dataDir, 'plugins', 'alpha')
    mkdirSync(dbDir, { recursive: true })
    writeFileSync(join(dbDir, 'data.db'), 'alpha-old-db', 'utf8')
    assertEq(mod.setPluginUiTrust(dataDir, 'alpha', true).ok, true, '允许 alpha UI')
    const same = await install(a1.out)
    assertEq(same.ok, false, '同版本重装拒绝')
    assert(same.message.includes('同版本重装'), '同版本错误可读')

    const srcA2 = join(root, 'src-alpha-2')
    makeSource(srcA2, '2.0.0', 'module.exports={activate(){return "a2"}}', undefined, 'alpha')
    addUi(srcA2)
    const a2 = await pack(pkgARoot, srcA2, '2.0.0', a1.kp)
    assertEq((await install(a2.out)).ok, true, '更新 alpha')
    assertEq(mod.readInstallState(dataDir).plugins.alpha.version, '2.0.0')
    assertEq(mod.readInstallState(dataDir).plugins.alpha.uiTrust, 'blocked', '更新重置 UI 信任')
    assertEq(mod.readInstallState(dataDir).plugins.beta.version, '1.0.0', 'alpha 更新不影响 beta')

    assertEq(mod.rollbackPlugin(dataDir, 'alpha').ok, true, '回滚 alpha')
    assertEq(mod.readInstallState(dataDir).plugins.alpha.version, '1.0.0')
    assertEq(mod.readInstallState(dataDir).plugins.beta.version, '1.0.0', 'alpha 回滚不影响 beta')
    assertEq(readFileSync(join(dbDir, 'data.db'), 'utf8'), 'alpha-old-db', '回滚恢复 alpha 的 ctx.db')
    return '多插件隔离 + DB 快照 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-plugin-installer.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
