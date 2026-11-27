// test/windows-path.accept.mjs —— Windows 空格路径（fail-closed）+ 卸载事务
//
// 诚实结论（对抗审查两轮后）：Windows 8.3 短路径**不能修**空格路径——Node permission model
// 只做路径字符串匹配、不解析短名；child 仍用长 mainPath/dataDir 访问，短名 flag 会
// ERR_ACCESS_DENIED。祖先目录兜底会把读权限放大到卷根，也已否决。所以空格路径维持
// **显式失败**（PLUGIN_PERMISSION_CONFIG_INVALID，不降级放行）。
//
// 本文件只验收仍然成立的部分：
//   1) 生产拓扑（cwd=app 入口目录、dataDir 含空格）显式失败，不悄悄放宽；
//   2) 无空格路径仍用相对路径注入（行为不变）；
//   3) 卸载：先原子 rename tombstone；包目录被真实子进程 cwd 锁住时失败且不半删；
//      释放后重试成功；包目录已不存在时也能清状态（ENOENT 回归）；
//   4) IPC 卸载成功撤销权限 grant（接线）。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'windows-path-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const permMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginPermissions.ts', 'plugin-permissions-win.mjs')).href
)
const installerMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginInstaller.ts', 'plugin-installer-win.mjs', { externals: ['adm-zip'] })).href
)
const { buildPluginPermissionEnv } = permMod
const { uninstallPlugin, readInstallState } = installerMod

const r = new Recorder('Windows 空格路径 fail-closed + 卸载事务 + grant 撤销')

function writeState(dataDir, record) {
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'plugin-install-state.json'), JSON.stringify({ schema: 1, plugins: { [record.id]: record } }), 'utf8')
}

function makeRecord(root, id = 'demo') {
  const packageDir = join(root, 'pkg', id, '1.0.0')
  const dataDir = join(root, 'data')
  const pluginData = join(dataDir, 'plugin-data', id)
  mkdirSync(packageDir, { recursive: true })
  mkdirSync(pluginData, { recursive: true })
  writeFileSync(join(packageDir, 'main.js'), 'module.exports={}', 'utf8')
  writeFileSync(join(packageDir, 'keep.txt'), 'keep', 'utf8')
  return {
    dataDir,
    packageDir,
    pluginData,
    record: {
      id,
      version: '1.0.0',
      name: 'Demo',
      packageDir,
      dataDir: pluginData,
      trustLevel: 'self',
      keyId: 'k',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      entry: 'main.js'
    }
  }
}

// ── W1 生产拓扑：cwd=app 入口目录、dataDir 含空格 → 必须显式失败（不降级） ──
await r.check('W1', '生产拓扑含空格：显式 PLUGIN_PERMISSION_CONFIG_INVALID，不放宽祖先', async () => {
  const appEntryDir = join(TMP, 'app tree', 'dist-electron', 'main')
  const dataRoot = join(TMP, 'user space', 'data')
  const pluginDir = join(dataRoot, 'plugin-packages', 'demo', '1.0.0')
  const pluginData = join(dataRoot, 'plugin-data', 'demo')
  mkdirSync(appEntryDir, { recursive: true })
  mkdirSync(pluginDir, { recursive: true })
  mkdirSync(pluginData, { recursive: true })
  let code = ''
  try {
    buildPluginPermissionEnv({ pluginDir, dataDir: pluginData, cwd: appEntryDir, permissions: {} })
  } catch (error) {
    code = error?.code ?? ''
  }
  assertEq(code, 'PLUGIN_PERMISSION_CONFIG_INVALID', '必须显式失败（不降级放行）')
  return 'fail-closed ✓'
})

// ── W2 无空格：相对路径注入（行为不变） ──
await r.check('W2', '无空格路径：相对 cwd 注入，NODE_OPTIONS 无空格', async () => {
  const root = join(TMP, 'plain tree')
  const dataDir = join(root, 'data')
  const pluginDir = join(dataDir, 'plugin-packages', 'demo')
  const cwd = join(root, 'app', 'dist-electron', 'main')
  mkdirSync(pluginDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const env = buildPluginPermissionEnv({ pluginDir, dataDir, cwd, permissions: { fs: { read: ['notes'] } } })
  const flags = env.NODE_OPTIONS.split(' ')
  assert(flags.every((token) => token.startsWith('--') && !/\s/.test(token)), '每个旗标内部不得含空格')
  assert(env.NODE_OPTIONS.includes('--allow-fs-read=../../../data/plugin-packages/demo'), '插件目录相对可读')
  assert(env.NODE_OPTIONS.includes('--allow-fs-read=../../../data/notes'), '数据目录相对可读')
  return '相对注入 ✓'
})

// ── W3 包目录已不存在：仍能清状态（ENOENT 回归） ──
await r.check('W3', '卸载：packageDir 已不存在时也能清状态（不误报占用）', async () => {
  const root = join(TMP, 'missing pkg')
  const fixture = makeRecord(root)
  writeState(fixture.dataDir, fixture.record)
  rmSync(fixture.packageDir, { recursive: true, force: true })
  const result = uninstallPlugin(fixture.dataDir, 'demo', true)
  assertEq(result.ok, true, `应成功：${JSON.stringify(result)}`)
  assertEq(Boolean(readInstallState(fixture.dataDir).plugins.demo), false, '状态应删除')
  return 'ENOENT 不误报 ✓'
})

// ── W4 真实锁：占用时失败不半删；释放后成功；keepData=false 清数据 ──
await r.check('W4', '卸载：真实子进程 cwd 锁 → 失败不半删；释放后成功', async () => {
  const root = join(TMP, 'lock pkg')
  const fixture = makeRecord(root)
  writeState(fixture.dataDir, fixture.record)
  let child = null
  try {
    child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { cwd: fixture.packageDir, stdio: 'ignore', windowsHide: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const locked = uninstallPlugin(fixture.dataDir, 'demo', true)
    assertEq(locked.ok, false, '被占用时必须失败')
    assertEq(locked.code, 'PLUGIN_OPERATION_FAILED', '错误码可读')
    assert(existsSync(join(fixture.packageDir, 'main.js')), '不得半删：main.js 仍在')
    assert(existsSync(join(fixture.packageDir, 'keep.txt')), '不得半删：keep.txt 仍在')
    assertEq(Boolean(readInstallState(fixture.dataDir).plugins.demo), true, '状态仍为已安装（可重试）')

    child.kill()
    child = null
    await new Promise((resolve) => setTimeout(resolve, 600))
    const ok = uninstallPlugin(fixture.dataDir, 'demo', false)
    assertEq(ok.ok, true, `释放后卸载应成功：${JSON.stringify(ok)}`)
    assertEq(existsSync(fixture.packageDir), false, '包目录应清理')
    assertEq(existsSync(fixture.pluginData), false, 'keepData=false 数据目录应清理')
    assertEq(Boolean(readInstallState(fixture.dataDir).plugins.demo), false, '状态应删除')
    return '锁失败不半删；释放后成功'
  } finally {
    if (child) child.kill()
  }
})

// ── W5 接线：IPC 卸载撤销 grant；不再有 8.3/祖先兜底代码 ──
await r.check('W5', '接线：卸载 revoke grant；8.3/祖先兜底均已移除', async () => {
  const runtime = readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8')
  assert(runtime.includes('permissionStore?.revoke(pluginId)'), 'uninstall IPC 应 revoke grant')
  assert(!runtime.includes('stagedChild'), 'stagedChild 分支不得存在')
  const perms = readFileSync(join(repoRoot, 'electron/main/services/pluginPermissions.ts'), 'utf8')
  assert(!perms.includes('winShortPath'), '8.3 短路径不得再被引用')
  assert(!perms.includes('allowAncestor'), '祖先兜底不得存在')
  assert(perms.includes('PLUGIN_PERMISSION_CONFIG_INVALID'), '空格路径显式失败')
  return 'revoke + fail-closed 接线 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-windows-path.json'), result)
console.log('结果已写入 test/accept-result-windows-path.json')
process.exit(ok ? 0 : 1)
