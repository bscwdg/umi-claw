// test/plugin-snapshot-verify.accept.mjs —— C2「快照可校验」
//
// V1 生成清单 → 校验通过；V2 篡改文件/增删文件/缺清单/非法路径都拒绝；
// V3 安装器接线：备份写清单、回滚前校验失败即拒绝（fail-closed）。
//
// 用法：node test/plugin-snapshot-verify.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'c-snapshot-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const r = new Recorder('plugin-snapshot-verify')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'umi-snapshot-'))
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'a.txt'), 'alpha', 'utf8')
  writeFileSync(join(root, 'a..b.txt'), 'dots-legal', 'utf8')
  writeFileSync(join(root, 'sub', 'b.bin'), Buffer.from([0, 1, 2, 3]))
  return root
}

await r.check('V1', '生成清单 → 校验通过，文件路径/哈希登记', () => {
  const root = fixture()
  try {
    const manifest = mod.writeBackupSnapshotManifest(root, 'p', 123)
    assertEq(manifest.schema, 1, 'schema')
    assertEq(manifest.pluginId, 'p', 'pluginId')
    assertEq(manifest.createdAt, 123, 'createdAt')
    assertDeepEq(manifest.files.map((f) => f.path), ['a..b.txt', 'a.txt', 'sub/b.bin'], 'posix 相对路径升序（含 a..b.txt 合法名）')
    assert(manifest.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)), 'sha256 形状')
    const verified = mod.verifyBackupSnapshot(root)
    assertEq(verified.ok, true, '校验通过')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '生成/校验 ✓'
})

await r.check('V2', '篡改/增删/缺清单/非法路径都拒绝', () => {
  const root = fixture()
  try {
    mod.writeBackupSnapshotManifest(root, 'p')
    // 篡改
    writeFileSync(join(root, 'a.txt'), 'tampered', 'utf8')
    let out = mod.verifyBackupSnapshot(root)
    assertEq(out.ok, false, '篡改拒绝')
    assert(/校验失败/.test(out.reason), '原因=校验失败')
    // 复原 + 增加未登记文件
    writeFileSync(join(root, 'a.txt'), 'alpha', 'utf8')
    writeFileSync(join(root, 'extra.txt'), 'x', 'utf8')
    out = mod.verifyBackupSnapshot(root)
    assertEq(out.ok, false, '多文件拒绝')
    // 复原 + 删除文件
    rmSync(join(root, 'extra.txt'))
    rmSync(join(root, 'sub', 'b.bin'))
    out = mod.verifyBackupSnapshot(root)
    assertEq(out.ok, false, '缺文件拒绝')
    // 缺清单
    const bare = mkdtempSync(join(tmpdir(), 'umi-snapshot-bare-'))
    try {
      out = mod.verifyBackupSnapshot(bare, 'p')
      assertEq(out.ok, false, '缺清单拒绝')
      assert(/缺少/.test(out.reason), '原因=缺少清单')
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
    // 清单路径非法
    writeFileSync(
      root + '.manifest.json',
      JSON.stringify({ schema: 1, pluginId: 'p', createdAt: 1, files: [{ path: '../escape', sha256: 'x' }] }),
      'utf8'
    )
    out = mod.verifyBackupSnapshot(root)
    assertEq(out.ok, false, '非法路径拒绝')
    assert(/路径不合法/.test(out.reason), '原因=路径不合法')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '篡改/缺失/非法 ✓'
})

await r.check('V3', '回滚行为：篡改快照拒绝且不覆盖当前数据；正常快照可恢复且不污染 manifest', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'umi-snapshot-state-'))
  try {
    const pluginId = 'p'
    const packageDir = join(dataDir, 'plugin-packages', pluginId, '2.0.0')
    mkdirSync(packageDir, { recursive: true })
    const liveData = join(dataDir, 'plugin-data', pluginId)
    mkdirSync(liveData, { recursive: true })
    writeFileSync(join(liveData, 'live.txt'), 'original', 'utf8')
    const snapshot = join(dataDir, 'plugin-backups', pluginId, '20260101-000000')
    mkdirSync(snapshot, { recursive: true })
    writeFileSync(join(snapshot, 'live.txt'), 'from-snapshot', 'utf8')
    mod.writeBackupSnapshotManifest(snapshot, pluginId, 1)
    writeFileSync(join(snapshot, 'live.txt'), 'EVIL', 'utf8') // 篡改

    const record = {
      id: pluginId,
      version: '1.1.0',
      name: 'p',
      packageDir: join(dataDir, 'plugin-packages', pluginId, '1.1.0'),
      dataDir: liveData,
      trustLevel: 'self',
      keyId: 'k',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      entry: 'main.js',
      previous: {
        version: '1.0.0',
        packageDir,
        dataDir: liveData,
        backupDir: snapshot,
        installedAt: 1
      }
    }
    writeFileSync(
      join(dataDir, 'plugin-install-state.json'),
      JSON.stringify({ schema: 1, plugins: { [pluginId]: record } }),
      'utf8'
    )

    const bad = mod.rollbackPlugin(dataDir, pluginId)
    assertEq(bad.ok, false, '篡改快照回滚拒绝')
    assertEq(bad.code, 'PLUGIN_OPERATION_FAILED', '失败码')
    assertEq(readFileSync(join(liveData, 'live.txt'), 'utf8'), 'original', '当前数据未被覆盖')

    // 重新生成合法快照后再回滚
    writeFileSync(join(snapshot, 'live.txt'), 'from-snapshot', 'utf8')
    mod.writeBackupSnapshotManifest(snapshot, pluginId, 1)
    const good = mod.rollbackPlugin(dataDir, pluginId)
    assertEq(good.ok, true, '合法快照回滚成功')
    assertEq(readFileSync(join(liveData, 'live.txt'), 'utf8'), 'from-snapshot', '数据已恢复')
    assert(!existsSync(join(liveData, '.snapshot-manifest.json')), 'manifest 不进入活数据目录')
    assert(!existsSync(liveData + '.manifest.json'), 'manifest 为同级文件')
    return '回滚行为 ✓'
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

await r.check('V4', '安装器接线：备份写清单、回滚前校验 fail-closed', () => {
  const src = read('electron/main/services/pluginInstaller.ts')
  assert(src.includes('writeBackupSnapshotManifest(target, pluginId, now)'), '备份后写清单')
  assert(/verifyBackupSnapshot\(current\.previous\.backupDir, pluginId\)/.test(src), '回滚前校验且带 pluginId')
  assert(/备份快照校验失败/.test(src) && /PLUGIN_OPERATION_FAILED/.test(src), '失败即拒绝且带可读错误')
  assert(/snapshotManifestPath\(root\)/.test(src), '清单存快照同级')
  assert(/snapshotManifestPath\(join\(root, oldest\)\)/.test(src), '裁剪旧快照同时删清单')
  return '安装器接线 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-snapshot-verify.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
