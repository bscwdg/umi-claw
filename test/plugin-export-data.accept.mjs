// test/plugin-export-data.accept.mjs —— C2「卸载保留/导出数据」
//
// E1 导出两处数据（plugin-data + ctx.db）→ zip 内文件名/内容正确（零依赖解析本地头 + inflateRaw）。
// E2 目标在源目录内 / 源不存在 → 拒绝。
// E3 uninstall(keepData=false, exportPath) 先导出再删；导出失败中止卸载。
//
// 用法：node test/plugin-export-data.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'c-export-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const r = new Recorder('plugin-export-data')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

/** 最小 zip 本地头解析（验收零 npm 依赖；只用于本套件生成的普通 zip） */
function readZip(buffer) {
  const out = new Map()
  let off = 0
  while (off + 4 <= buffer.length && buffer.readUInt32LE(off) === 0x04034b50) {
    const method = buffer.readUInt16LE(off + 8)
    const compSize = buffer.readUInt32LE(off + 18)
    const nameLen = buffer.readUInt16LE(off + 26)
    const extraLen = buffer.readUInt16LE(off + 28)
    const name = buffer.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const start = off + 30 + nameLen + extraLen
    const comp = buffer.subarray(start, start + compSize)
    out.set(name, method === 0 ? Buffer.from(comp) : inflateRawSync(comp))
    off = start + compSize
  }
  return out
}

await r.check('E1', '导出嵌套数据：zip 文件名/内容正确', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-export-'))
  try {
    const dataDir = join(root, 'data')
    const source = join(dataDir, 'plugin-data', 'p')
    mkdirSync(join(source, 'sub'), { recursive: true })
    writeFileSync(join(source, 'a.txt'), 'alpha', 'utf8')
    writeFileSync(join(source, 'a..b.txt'), 'dots-legal', 'utf8')
    writeFileSync(join(source, 'sub', 'b.bin'), Buffer.from([0, 1, 2, 3]))
    const dbDir = join(dataDir, 'plugins', 'p')
    mkdirSync(dbDir, { recursive: true })
    writeFileSync(join(dbDir, 'data.db'), Buffer.from([9, 8, 7]))

    const target = join(root, 'out', 'p-export.zip')
    const result = mod.exportPluginData(dataDir, 'p', target)
    assertEq(result.ok, true, '导出成功')
    assertEq(result.files, 4, '文件数（plugin-data + ctx.db）')
    assertEq(result.bytes, 22, '原始字节数')
    assertEq(result.path, target, '返回路径')

    const zip = readZip(readFileSync(target))
    assertDeepEq(
      [...zip.keys()].sort().join(','),
      'plugin-data/p/a..b.txt,plugin-data/p/a.txt,plugin-data/p/sub/b.bin,plugins/p/data.db',
      'zip 内相对 dataDir 路径'
    )
    assertEq(zip.get('plugin-data/p/a.txt').toString('utf8'), 'alpha', '文本内容')
    assertDeepEq([...zip.get('plugin-data/p/sub/b.bin')], [0, 1, 2, 3], '二进制内容')
    assertDeepEq([...zip.get('plugins/p/data.db')], [9, 8, 7], 'ctx.db 一并导出')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '导出内容 ✓'
})

await r.check('E2', '非法目标/源不存在拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-export-bad-'))
  try {
    const dataDir = join(root, 'data')
    const source = join(dataDir, 'plugin-data', 'p')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'a.txt'), 'a', 'utf8')

    const inside = mod.exportPluginData(dataDir, 'p', join(source, 'out.zip'))
    assertEq(inside.ok, false, '目标在源目录内拒绝')
    assertEq(inside.code, 'VALIDATION_ERROR', '校验错误码')

    const missing = mod.exportPluginData(dataDir, 'nope', join(root, 'x.zip'))
    assertEq(missing.ok, true, '无数据导出空包（不视为失败）')
    assertEq(missing.files, 0, '空包文件数 0')
    const stateTarget = mod.exportPluginData(dataDir, 'p', join(dataDir, 'plugin-install-state.json'))
    assertEq(stateTarget.ok, false, '目标在 dataDir 内拒绝（防覆盖安装态）')
    assertEq(stateTarget.code, 'VALIDATION_ERROR', 'state 目标错误码')

    const relTarget = mod.exportPluginData(dataDir, 'p', 'relative.zip')
    assertEq(relTarget.ok, false, '相对路径拒绝')
    assertEq(relTarget.code, 'VALIDATION_ERROR', '相对路径校验错误码')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '拒绝路径 ✓'
})

await r.check('E3', 'uninstall(keepData=false, exportPath)：先导出再删；失败中止', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-export-uninstall-'))
  try {
    const dataDir = join(root, 'data')
    const pluginId = 'p'
    const packageDir = join(dataDir, 'plugin-packages', pluginId, '1.0.0')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'plugin.json'), '{"id":"p"}', 'utf8')
    const source = join(dataDir, 'plugin-data', pluginId)
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'data.txt'), 'keep-me', 'utf8')
    const liveDb = join(dataDir, 'plugins', pluginId)
    mkdirSync(liveDb, { recursive: true })
    writeFileSync(join(liveDb, 'data.db'), 'db', 'utf8')
    writeFileSync(
      join(dataDir, 'plugin-install-state.json'),
      JSON.stringify({
        schema: 1,
        plugins: {
          [pluginId]: {
            id: pluginId,
            version: '1.0.0',
            name: 'p',
            packageDir,
            dataDir: source,
            trustLevel: 'self',
            keyId: 'k',
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
            entry: 'main.js'
          }
        }
      }),
      'utf8'
    )

    const target = join(root, 'export.zip')
    const result = mod.uninstallPlugin(dataDir, pluginId, false, target)
    assertEq(result.ok, true, '卸载成功')
    assert(readFileSync(target).subarray(0, 2).toString() === 'PK', '导出 zip 存在')
    assertEq(mod.readInstallState(dataDir).plugins[pluginId], undefined, '安装态已清')

    // 失败中止：重建安装态 + 非法导出目标
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'data.txt'), 'keep-me', 'utf8')
    writeFileSync(
      join(dataDir, 'plugin-install-state.json'),
      JSON.stringify({
        schema: 1,
        plugins: {
          [pluginId]: {
            id: pluginId,
            version: '1.0.0',
            name: 'p',
            packageDir,
            dataDir: source,
            trustLevel: 'self',
            keyId: 'k',
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
            entry: 'main.js'
          }
        }
      }),
      'utf8'
    )
    const bad = mod.uninstallPlugin(dataDir, pluginId, false, join(source, 'out.zip'))
    assertEq(bad.ok, false, '导出失败中止卸载')
    assertEq(mod.readInstallState(dataDir).plugins[pluginId]?.id, pluginId, '安装态保留')
    assertEq(readFileSync(join(source, 'data.txt'), 'utf8'), 'keep-me', '数据保留')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '卸载导出 ✓'
})

await r.check('E4', 'symlink/源根 junction 拒绝；keepData=false 真删数据；Win 大小写绕过', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-export-symlink-'))
  try {
    const dataDir = join(root, 'data')
    const source = join(dataDir, 'plugin-data', 'p')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'a.txt'), 'a', 'utf8')
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8')

    let symlinkOk = true
    try {
      symlinkSync(outside, join(source, 'jlink'), 'junction')
    } catch {
      symlinkOk = false
    }
    if (symlinkOk) {
      const rejected = mod.exportPluginData(dataDir, 'p', join(root, 'out.zip'))
      assertEq(rejected.ok, false, '含 junction 的源拒绝导出')
      assert(/符号链接/.test(rejected.message), '原因=symlink')
      rmSync(join(source, 'jlink'), { recursive: true, force: true })
    }

    // 源根本身是 junction → 拒绝
    let rootLinkOk = true
    const sourceRootLink = join(dataDir, 'plugin-data', 'p-link')
    try {
      symlinkSync(outside, sourceRootLink, 'junction')
    } catch {
      rootLinkOk = false
    }
    if (rootLinkOk) {
      const badRoot = mod.exportPluginData(dataDir, 'p-link', join(root, 'out2.zip'))
      assertEq(badRoot.ok, false, '源根 junction 拒绝')
      assert(/重解析点/.test(badRoot.message), '原因=重解析点')
      assert(!existsSync(join(root, 'out2.zip')), '未写出 zip')
    }

    if (process.platform === 'win32') {
      const caseBypass = mod.exportPluginData(dataDir, 'p', join(dataDir, 'PLUGIN-DATA', 'P', 'OUT.ZIP'))
      assertEq(caseBypass.ok, false, 'Windows 大小写/源内绕过拒绝')
      assertEq(caseBypass.code, 'VALIDATION_ERROR', '源内目标错误码')
    }

    // keepData=false 无 exportPath：数据目录被删
    const packageDir = join(dataDir, 'plugin-packages', 'p', '1.0.0')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'plugin.json'), '{"id":"p"}', 'utf8')
    writeFileSync(
      join(dataDir, 'plugin-install-state.json'),
      JSON.stringify({
        schema: 1,
        plugins: {
          p: {
            id: 'p',
            version: '1.0.0',
            name: 'p',
            packageDir,
            dataDir: source,
            trustLevel: 'self',
            keyId: 'k',
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
            entry: 'main.js'
          }
        }
      }),
      'utf8'
    )
    const result = mod.uninstallPlugin(dataDir, 'p', false)
    assertEq(result.ok, true, '卸载成功')
    assert(!existsSync(source), 'keepData=false 数据目录已删')
    assert(!existsSync(join(dataDir, 'plugins', 'p')), 'keepData=false ctx.db 目录已删')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'symlink/删除 ✓'
})

await r.check('E5', '导出 UI/IPC 接线：pick-export-target → export-data → 保存对话框', () => {
  const runtime = read('electron/main/services/pluginRuntime.ts')
  assert(/PLUGIN_IPC\.pickExportTarget/.test(runtime), '保存位置通道')
  assert(/PLUGIN_IPC\.exportData/.test(runtime), '导出通道')
  assert(
    /exportPluginDataForRecord\(deps\.dataDir\(\), id, record\.dataDir, targetFile\)/.test(runtime),
    '调用导出实现（含 record.dataDir）'
  )
  assert(/PLUGIN_NOT_FOUND/.test(runtime) && /插件 id 不合法/.test(runtime), 'id/安装态校验')
  assert(/pickSaveFile\?:/.test(runtime), '依赖注入保存对话框')
  const preload = read('electron/preload/index.ts')
  assert(
    /pickExportTarget: \(id\?: string\)/.test(preload) && /PLUGIN_IPC\.pickExportTarget/.test(preload),
    'preload 保存位置'
  )
  assert(/exportData: \(id: string, targetFile: string\)/.test(preload), 'preload 导出')
  // 导出入口从插件管理列表搬到「查看」详情弹窗（表格化后操作集中）
  const ui = read('src/views/components/PluginDetailDialog.vue')
  assert(/pickExportTarget\(id\)/.test(ui), '详情弹窗导出入口')
  assert(/exportData\(id, target\)/.test(ui), 'UI 调导出 IPC')
  const idx = read('electron/main/index.ts')
  assert(/pickPluginExportTarget\(dialog, suggestedName\)/.test(idx), 'index 注入保存对话框薄包装')
  assert(/from '\.\/startup\/pluginDialogs'/.test(idx), 'index 引入 pluginDialogs')
  const dialogs = read('electron/main/startup/pluginDialogs.ts')
  assert(/showSaveDialog/.test(dialogs) && /plugin-data\.zip/.test(dialogs), '保存对话框在插件对话框模块')
  return '导出 UI/IPC ✓'
})

await r.check('E6', 'pluginDialogs：选包/选文件/保存位置（fake dialog 行为）', async () => {
  const mod = await import(
    pathToFileURL(
      bundleEntry('electron/main/startup/pluginDialogs.ts', 'c-plugin-dialogs.mjs')
    ).href
  )
  const calls = []
  const dialog = {
    showOpenDialog: async (options) => {
      calls.push({ kind: 'open', options })
      return { canceled: false, filePaths: ['C:/pkg/demo.umi-plugin'] }
    },
    showSaveDialog: async (options) => {
      calls.push({ kind: 'save', options })
      return { canceled: false, filePath: 'C:/out/demo.zip' }
    }
  }
  assertEq(await mod.pickPluginPackage(dialog), 'C:/pkg/demo.umi-plugin', '选安装包')
  assertEq(calls[0].options.filters[0].extensions[0], 'umi-plugin', '安装包过滤器')
  const pickFileOptions = { title: 't', filters: [{ name: 'x', extensions: ['x'] }] }
  assertDeepEq(await mod.pickPluginFile(dialog, pickFileOptions), {
    canceled: false,
    filePaths: ['C:/pkg/demo.umi-plugin']
  }, 'pickFile 原样返回')
  const pickFileCall = calls.filter((c) => c.kind === 'open').at(-1)
  assertEq(pickFileCall.options.title, 't', 'pickFile 转发 title')
  assertDeepEq(pickFileCall.options.filters, pickFileOptions.filters, 'pickFile 转发 filters')

  assertEq(await mod.pickPluginExportTarget(dialog, 'plugin-demo-data.zip'), 'C:/out/demo.zip', '保存位置')
  const saveCall = calls.find((c) => c.kind === 'save')
  assertEq(saveCall.options.defaultPath, 'plugin-demo-data.zip', '建议文件名')
  assertEq(saveCall.options.title, '导出插件数据', '保存标题')
  assertEq(saveCall.options.filters[0].extensions[0], 'zip', 'zip 过滤器')

  // 未传建议名 → 回退 plugin-data.zip（不因空串写出非法默认名）
  await mod.pickPluginExportTarget(dialog, undefined)
  assertEq(calls.filter((c) => c.kind === 'save').at(-1).options.defaultPath, 'plugin-data.zip', '回退默认名')

  const canceledDialog = {
    showOpenDialog: async () => ({ canceled: true, filePaths: ['C:/should/not/use'] }),
    showSaveDialog: async () => ({ canceled: true, filePath: 'C:/should/not/use.zip' })
  }
  assertEq(await mod.pickPluginPackage(canceledDialog), null, '取消选包回 null（忽略 filePaths）')
  assertEq(await mod.pickPluginExportTarget(canceledDialog), null, '取消保存回 null（忽略 filePath）')
  return 'pluginDialogs 行为 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-export-data.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
