// test/openclaw-junction-patch.accept.mjs —— OpenClaw 插件依赖 junction 自检热修验收
//
// 打真源码：bundle electron/main/claw/openclawJunctionPatch.ts（纯 Node，无 electron 依赖），
// 在临时 data 目录里搭出 openclaw 核心 dist 树，覆盖：
//   J1 核心未安装：零目标不抛错
//   J2 首次补丁：锚点替换 / 备份 / 自检
//   J3 幂等：重复执行零写入，备份不被覆盖
//   J4 锚点不匹配：unsupported 且原文件不动
//   J5 多 hash 文件全部命中；已有备份不覆盖
//   J6 锚点重复出现：按未知版本处理，不改文件
//   J7 静态接线：clawManager 在 spawn 网关之前调用补丁
//   J8 更新/doctor 链路接线：downloadManager 与 doctor 前都调用
//   J9 已补丁但缺备份：识别 already-patched 并提示不可回退
//   J10 新旧锚点并存（部分补丁）：按未知版本处理，不改文件
//   J11 dist 不可读（是文件）：记 error，不静默跳过
//   J12 补丁后同步 dist/postinstall-content-inventory.json 的 sha256/size
//   J27–J28 2026.12.18 原生准入 linkHost 新变体：worker 与 admission store
//
// 用法：node test/openclaw-junction-patch.accept.mjs（npm run accept:openclaw-junction-patch）

import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, tmpDir, writeJson } from './_lib.mjs'

const suite = 'OpenClaw 插件依赖 junction 自检热修（幂等锚点补丁）'
const rec = new Recorder(suite)

const runDir = join(tmpDir, `openclaw-junction-patch-${Date.now()}-${process.pid}`)
mkdirSync(runDir, { recursive: true })

// 与上游 dist 逐字一致的「依赖链接自检」行（双引号、反引号模板都保留）。
const ORIGINAL_VERIFY =
  'if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(target)) throw new Error(`Dependency link does not resolve to its captured target: ${link}`);'
const PATCHED_VERIFY =
  'if (process.platform === "win32" ? (fs.realpathSync.native(link) !== fs.realpathSync.native(target)) : (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(target))) throw new Error(`Dependency link does not resolve to its captured target: ${link}`);'

function artifactSource(verifyLine) {
  return [
    'function linkPluginGenerationDependency(link, target) {',
    '  const entry = fs.lstatSync(link, { throwIfNoEntry: false });',
    '  if (entry && !entry.isSymbolicLink()) return false;',
    '  fs.symlinkSync(target, link, "junction");',
    '  ' + verifyLine,
    '  return true;',
    '}',
    ''
  ].join('\n')
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function coreDist(dataRoot) {
  const dist = join(dataRoot, 'openclaw', 'node_modules', 'openclaw', 'dist')
  mkdirSync(dist, { recursive: true })
  return dist
}

const bundled = bundleEntry(
  'electron/main/claw/openclawJunctionPatch.ts',
  'openclaw-junction-patch.mjs'
)
const { ensureOpenClawJunctionPatch, emptyOpenClawJunctionPatchSummary } = await import(
  pathToFileURL(bundled).href
)
const silentLog = () => {}

// ── J1 核心未安装：零目标，不抛错 ─────────────────────────────────────────────
await rec.check('J1', 'openclaw 核心未安装：scanned=0 且不抛错', async () => {
  const root = join(runDir, 'j1-missing')
  mkdirSync(root, { recursive: true })
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 0, '没有核心 dist 时不扫描任何文件')
  assertEq(summary.errors, 0, '缺失核心不算错误')
  assertEq(summary.results.length, 0, '无结果项')
  return '缺失核心安全返回'
})

// ── J2 首次补丁：替换 / 备份 / 自检 ───────────────────────────────────────────
const workRoot = join(runDir, 'j2-work')
const workDist = coreDist(workRoot)
const workFile = join(workDist, 'plugin-generation-artifact-D-V41Nc0.mjs')
const originalText = artifactSource(ORIGINAL_VERIFY)
writeFileSync(workFile, originalText)
const originalHash = sha256(originalText)

await rec.check('J2', '首次执行：patched=1，锚点替换并留存原始备份', async () => {
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, workRoot)
  assertEq(summary.scanned, 1, '扫描到 1 个抓取产物')
  assertEq(summary.patched, 1, '本轮补丁 1 个')
  assertEq(summary.alreadyPatched, 0, '无已补丁副本')
  const patchedText = readFileSync(workFile, 'utf8')
  assert(patchedText.includes(PATCHED_VERIFY), '写入 Windows native realpath 判断')
  assert(!patchedText.includes(ORIGINAL_VERIFY), '旧锚点已消失')
  const backup = join(workRoot, 'openclaw', '.umi-patch-backups', 'plugin-generation-artifact-D-V41Nc0.mjs.umi-orig')
  assert(existsSync(backup), '备份放在 dist 外的 .umi-patch-backups/')
  assert(!existsSync(workFile + '.umi-orig'), 'dist 内不留 .umi-orig（避免污染内容清单）')
  assertEq(sha256(readFileSync(backup, 'utf8')), originalHash, '备份与原文件逐字节一致')
  return '补丁与备份落地'
})

// ── J3 幂等：重复执行零写入 ───────────────────────────────────────────────────
const patchedHash = sha256(readFileSync(workFile, 'utf8'))

await rec.check('J3', '重复执行：already-patched，文件与备份都不再变化', async () => {
  const backupPath = join(
    workRoot,
    'openclaw',
    '.umi-patch-backups',
    'plugin-generation-artifact-D-V41Nc0.mjs.umi-orig'
  )
  const beforeBackupHash = sha256(readFileSync(backupPath, 'utf8'))
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, workRoot)
  assertEq(summary.patched, 0, '不重复补丁')
  assertEq(summary.alreadyPatched, 1, '识别为已补丁')
  assertEq(sha256(readFileSync(workFile, 'utf8')), patchedHash, 'dist 内容不变')
  assertEq(sha256(readFileSync(backupPath, 'utf8')), beforeBackupHash, '备份不被覆盖')
  return '幂等成立'
})

// ── J4 锚点不匹配：原文件不动 ─────────────────────────────────────────────────
await rec.check('J4', '上游改代码（锚点缺失）：unsupported 且原文件逐字节不动', async () => {
  const root = join(runDir, 'j4-unsupported')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-artifact-aaaa1111.mjs')
  const text = 'function linkPluginGenerationDependency(link, target) { return true; }\n'
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.unsupported, 1, '未知版本标记 unsupported')
  assertEq(summary.patched, 0, '不改未知版本')
  assertEq(readFileSync(file, 'utf8'), text, '文件内容不变')
  assert(!existsSync(file + '.umi-orig'), '不产生备份')
  return '未知版本保持原样'
})

// ── J5 多 hash 文件全部命中；已有备份不覆盖 ───────────────────────────────────
await rec.check('J5', '多个 hash 产物全部补丁；已有手工备份不被覆盖', async () => {
  const root = join(runDir, 'j5-multi')
  const dist = coreDist(root)
  const fileA = join(dist, 'plugin-generation-artifact-D-V41Nc0.mjs')
  const fileB = join(dist, 'plugin-generation-artifact-Z9y8x7.mjs')
  const text = artifactSource(ORIGINAL_VERIFY)
  writeFileSync(fileA, text)
  writeFileSync(fileB, text)
  // 旧版布局把备份留在 dist（属本轮要迁移的历史残留）
  writeFileSync(fileA + '.umi-orig', 'MANUAL-BACKUP')

  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 2, '扫描到 2 个产物')
  assertEq(summary.patched, 2, '两个都补丁')
  assert(readFileSync(fileA, 'utf8').includes(PATCHED_VERIFY), 'fileA 已补丁')
  assert(readFileSync(fileB, 'utf8').includes(PATCHED_VERIFY), 'fileB 已补丁')
  assert(!existsSync(fileA + '.umi-orig'), 'dist 内旧备份已移走')
  const backupDir = join(root, 'openclaw', '.umi-patch-backups')
  assertEq(readFileSync(join(backupDir, 'plugin-generation-artifact-D-V41Nc0.mjs.umi-orig'), 'utf8'), 'MANUAL-BACKUP', '已有备份保持原样')
  assertEq(
    sha256(readFileSync(join(backupDir, 'plugin-generation-artifact-Z9y8x7.mjs.umi-orig'), 'utf8')),
    sha256(text),
    'fileB 新建备份与原文件一致'
  )
  return '多产物与备份保护成立'
})

// ── J6 锚点重复出现：按未知版本处理 ───────────────────────────────────────────
await rec.check('J6', '锚点出现 2 次：仍按未知版本处理，不改文件', async () => {
  const root = join(runDir, 'j6-duplicate')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-artifact-dup00001.mjs')
  const text = artifactSource(ORIGINAL_VERIFY) + artifactSource(ORIGINAL_VERIFY)
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.unsupported, 1, '重复锚点不算可补丁')
  assertEq(summary.patched, 0, '不写入')
  assertEq(readFileSync(file, 'utf8'), text, '文件内容不变')
  return '重复锚点安全跳过'
})

// ── J7 静态接线：clawManager 在 spawn 之前调用 ────────────────────────────────
await rec.check('J7', 'clawManager 接线：启动前调用补丁，且失败不阻断', async () => {
  const source = readFileSync(join(process.cwd(), 'electron', 'main', 'clawManager.ts'), 'utf8')
  const importIndex = source.indexOf("from './claw/openclawJunctionPatch'")
  assert(importIndex > 0, 'clawManager 导入 openclawJunctionPatch')
  assert(source.includes('ensureOpenClawJunctionPatch'), '调用 ensureOpenClawJunctionPatch')
  assert(source.includes('emptyOpenClawJunctionPatchSummary'), '超时兜底复用空 summary 工厂')
  const callIndex = source.indexOf('ensureOpenClawJunctionPatch({ log: this._logSink() }')
  const spawnIndex = source.indexOf('this.process = spawn(nodePath')
  assert(callIndex > 0 && spawnIndex > 0, '调用点与 spawn 都存在')
  assert(callIndex < spawnIndex, '补丁在 spawn 之前执行')
  assertEq(
    JSON.stringify(emptyOpenClawJunctionPatchSummary()),
    JSON.stringify({ scanned: 0, patched: 0, alreadyPatched: 0, unsupported: 0, errors: 0, results: [] }),
    '空 summary 形状稳定'
  )
  return '接线与顺序正确'
})

// ── J8 更新/doctor 链路接线 ──────────────────────────────────────────────────
await rec.check('J8', '更新链路与 doctor 前都调用补丁（B1 回归锁）', async () => {
  const downloadSource = readFileSync(
    join(process.cwd(), 'electron', 'main', 'downloadManager.ts'),
    'utf8'
  )
  assert(
    downloadSource.includes("from './claw/openclawJunctionPatch'"),
    'downloadManager 导入补丁模块'
  )
  const downloadCalls = (downloadSource.match(/await this\._ensureJunctionPatchBeforeCoreCommand\(/g) || []).length
  assert(downloadCalls >= 2, `update repair 前后各补一次（实际 ${downloadCalls} 处）`)

  // 首次初始化还没进入网关启动流程，安装微信/QQ 渠道插件前必须先补 worker，
  // 否则 npm 下载成功也会在 PluginDependencyLinkError 处回滚（QQ 没有手动拷贝兜底）。
  const initStart = downloadSource.indexOf('async initEnvironment(')
  const initEnd = downloadSource.indexOf(
    'private async _ensureJunctionPatchBeforeCoreCommand(',
    initStart
  )
  assert(initStart > 0 && initEnd > initStart, '找到 initEnvironment 代码块')
  const initBlock = downloadSource.slice(initStart, initEnd)
  const patchInInit = initBlock.indexOf('await this._ensureJunctionPatchBeforeCoreCommand(')
  const weixinInInit = initBlock.indexOf('await this._installWeixinChannelPlugin(')
  assert(
    patchInInit > 0 && weixinInInit > patchInInit,
    'initEnvironment 在安装渠道插件前执行 junction 补丁'
  )

  const channelSource = readFileSync(
    join(process.cwd(), 'electron', 'main', 'channelManager.ts'),
    'utf8'
  )
  assert(
    channelSource.includes("from './claw/openclawJunctionPatch'"),
    'channelManager 导入补丁模块'
  )
  const installStart = channelSource.indexOf('async installPlugin(')
  const installEnd = channelSource.indexOf('private async _ensurePlugin(', installStart)
  assert(installStart > 0 && installEnd > installStart, '找到 ChannelManager.installPlugin 代码块')
  const installBlock = channelSource.slice(installStart, installEnd)
  const channelPatch = installBlock.indexOf('await ensureOpenClawJunctionPatch(')
  const channelSpawn = installBlock.indexOf('spawn(nodePath, installArgs')
  assert(
    channelPatch > 0 && channelSpawn > channelPatch,
    'ChannelManager.installPlugin 在 spawn 安装命令前执行 junction 补丁'
  )

  const clawSource = readFileSync(join(process.cwd(), 'electron', 'main', 'clawManager.ts'), 'utf8')
  const doctorStart = clawSource.indexOf('private async _runDoctorFixLocked')
  assert(doctorStart > 0, '找到 _runDoctorFixLocked 代码块')
  const doctorBlock = clawSource.slice(doctorStart, doctorStart + 6000)
  assert(doctorBlock.includes('ensureOpenClawJunctionPatch'), 'doctor 前调用补丁')
  assert(
    doctorBlock.indexOf('ensureOpenClawJunctionPatch') <
      doctorBlock.indexOf('_prepareForDoctorUnlocked'),
    '补丁在 doctor 准备/执行之前'
  )
  return '更新与 doctor 接线完整'
})

// ── J9 已补丁但缺备份：提示不可回退 ───────────────────────────────────────────
await rec.check('J9', '已补丁但缺 .umi-orig：already-patched 并提示不可回退', async () => {
  const root = join(runDir, 'j9-no-backup')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-artifact-nobk0001.mjs')
  writeFileSync(file, artifactSource(PATCHED_VERIFY))
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.alreadyPatched, 1, '识别为已补丁')
  assertEq(summary.patched, 0, '不重复写')
  assert(
    summary.results[0].detail && summary.results[0].detail.includes('备份'),
    '提示缺少回退备份'
  )
  assert(!existsSync(file + '.umi-orig'), '不会把补丁内容写成备份')
  return '缺备份提示正确'
})

// ── J10 新旧锚点并存：不当作已补丁放行 ───────────────────────────────────────
await rec.check('J10', '新旧锚点并存（部分补丁）：unsupported 且文件不动', async () => {
  const root = join(runDir, 'j10-mixed')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-artifact-mix00001.mjs')
  const text = artifactSource(ORIGINAL_VERIFY) + artifactSource(PATCHED_VERIFY)
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.unsupported, 1, '部分补丁按未知版本处理')
  assertEq(summary.patched, 0, '不写入')
  assertEq(readFileSync(file, 'utf8'), text, '文件内容不变')
  return '部分补丁安全跳过'
})

// ── J11 dist 不可读：记 error 而不是静默 ─────────────────────────────────────
await rec.check('J11', 'dist 是普通文件（ENOTDIR）：summary 记 error 并落日志', async () => {
  const root = join(runDir, 'j11-not-dir')
  const openclawDir = join(root, 'openclaw', 'node_modules', 'openclaw')
  mkdirSync(openclawDir, { recursive: true })
  writeFileSync(join(openclawDir, 'dist'), 'not a directory')
  const logs = []
  const summary = await ensureOpenClawJunctionPatch(
    { log: (line) => logs.push(line) },
    root
  )
  assertEq(summary.scanned, 0, '没扫到文件')
  assertEq(summary.errors, 1, '错误计数为 1')
  assertEq(logs.length, 1, '扫描失败写一条日志')
  return '不可读目录有诊断'
})

// ── J12 dist 内容清单同步：补丁后 sha256/size 与核心包清单一致 ────────────────
await rec.check('J12', '补丁后同步 postinstall-content-inventory 的 sha256/size', async () => {
  const root = join(runDir, 'j12-inventory')
  const dist = coreDist(root)
  const name = 'plugin-generation-artifact-inv00001.mjs'
  const file = join(dist, name)
  const originalText = artifactSource(ORIGINAL_VERIFY)
  writeFileSync(file, originalText)
  writeFileSync(
    join(dist, 'postinstall-content-inventory.json'),
    JSON.stringify(
      [
        { path: `dist/${name}`, sha256: sha256(originalText), mode: 420, size: originalText.length },
        { path: 'dist/other.mjs', sha256: 'a'.repeat(64), mode: 420, size: 1 }
      ],
      null,
      2
    ) + '\n'
  )
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, '补丁成功')
  const patchedText = readFileSync(file, 'utf8')
  const inventory = JSON.parse(
    readFileSync(join(dist, 'postinstall-content-inventory.json'), 'utf8')
  )
  const entry = inventory.find((item) => item.path === `dist/${name}`)
  assertEq(entry.sha256, sha256(patchedText), '清单 sha256 与补丁后文件一致')
  assertEq(entry.size, Buffer.byteLength(patchedText), '清单 size 与补丁后文件一致')
  assertEq(entry.mode, 420, 'mode 保持不变')
  const other = inventory.find((item) => item.path === 'dist/other.mjs')
  assertEq(other.sha256, 'a'.repeat(64), '其他条目不受影响')
  return '内容清单保持一致'
})


// ── J13–J24：2026.11.13 上游改版后的目标（file-capture / preparation.worker）与识别/清理边界
// 锚点从 data/openclaw/.umi-patch-backups 的 pre-repair 原始文件提取后固化在本脚本（CI 不依赖 data/）。
const FC_ORIGINAL = 'if(!fs.lstatSync(e).isSymbolicLink()||(n?normalize(path.resolve(path.dirname(e),fs.readlinkSync(e)))!==normalize(path.resolve(t))||normalize(fs.realpathSync(n))!==normalize(n):fs.realpathSync(e)!==fs.realpathSync(t)))throw new Error(`Dependency link does not resolve to its captured target: ${e}`);'
const FC_PATCHED = 'if(process.platform=="win32"?(fs.realpathSync.native(e)!==fs.realpathSync.native(t)):(!fs.lstatSync(e).isSymbolicLink()||(n?normalize(path.resolve(path.dirname(e),fs.readlinkSync(e)))!==normalize(path.resolve(t))||normalize(fs.realpathSync(n))!==normalize(n):fs.realpathSync(e)!==fs.realpathSync(t))))throw new Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_ORIGINAL = 'if(!q.lstatSync(e).isSymbolicLink()||(n?normalize(Y.resolve(Y.dirname(e),q.readlinkSync(e)))!==normalize(Y.resolve(t))||normalize(q.realpathSync(n))!==normalize(n):q.realpathSync(e)!==q.realpathSync(t)))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_PATCHED = 'if(process.platform=="win32"?(q.realpathSync.native(e)!==q.realpathSync.native(t)):(!q.lstatSync(e).isSymbolicLink()||(n?normalize(Y.resolve(Y.dirname(e),q.readlinkSync(e)))!==normalize(Y.resolve(t))||normalize(q.realpathSync(n))!==normalize(n):q.realpathSync(e)!==q.realpathSync(t))))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'


await rec.check('J13', 'file-capture 变体：按新锚点补丁并留备份', async () => {
  const root = join(runDir, 'j13-file-capture')
  const dist = coreDist(root)
  const name = 'plugin-generation-file-capture-abc12345.mjs'
  const file = join(dist, name)
  const text = `function link(e, t) { let n = null; ${FC_ORIGINAL} return true }\n`
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, 'file-capture 命中补丁')
  assertEq(summary.results[0].rule, 'file-capture', '命中规则 id')
  const patched = readFileSync(file, 'utf8')
  assert(patched.includes(FC_PATCHED), '写入 Windows 原生 realpath 分支')
  assert(!patched.includes(FC_ORIGINAL), '旧锚点消失')
  assertEq(patched, text.replace(FC_ORIGINAL, FC_PATCHED), '替换结果与预期逐字一致')
  assert(
    existsSync(join(root, 'openclaw', '.umi-patch-backups', name + '.umi-orig')),
    '备份落在 dist 外'
  )
  return 'file-capture 变体补丁 ✓'
})

await rec.check('J14', 'preparation.worker（dist/plugins 子目录）：新锚点补丁', async () => {
  const root = join(runDir, 'j14-worker')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const file = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  const text = `function link(e, t) { let n = null; ${PW_ORIGINAL} return true }\n`
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, 'preparation worker 命中补丁')
  assertEq(summary.results[0].rule, 'preparation-worker', '命中规则 id')
  const patched = readFileSync(file, 'utf8')
  assert(patched.includes(PW_PATCHED), 'worker 写入原生 realpath 分支')
  assert(!patched.includes(PW_ORIGINAL), 'worker 旧锚点消失')
  assertEq(patched, text.replace(PW_ORIGINAL, PW_PATCHED), 'worker 替换结果逐字一致')
  return 'preparation worker 补丁 ✓'
})

await rec.check('J16', 'dist/plugins 子目录文件的 inventory 相对路径同步正确', async () => {
  const root = join(runDir, 'j16-inventory-subdir')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const file = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  const text = `function link(e, t) { let n = null; ${PW_ORIGINAL} return true }\n`
  writeFileSync(file, text)
  writeFileSync(
    join(dist, 'postinstall-content-inventory.json'),
    JSON.stringify(
      [
        {
          path: 'dist/plugins/plugin-generation-preparation.worker.js',
          sha256: sha256(text),
          mode: 420,
          size: Buffer.byteLength(text)
        }
      ],
      null,
      2
    ) + '\n'
  )
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, '补丁成功')
  const patched = readFileSync(file, 'utf8')
  const inventory = JSON.parse(readFileSync(join(dist, 'postinstall-content-inventory.json'), 'utf8'))
  const entry = inventory.find((item) => item.path === 'dist/plugins/plugin-generation-preparation.worker.js')
  assert(entry, 'inventory 条目仍存在（相对路径含 plugins/）')
  assertEq(entry.sha256, sha256(patched), '子目录条目 sha256 同步')
  assertEq(entry.size, Buffer.byteLength(patched), '子目录条目 size 同步')
  return '子目录 inventory 同步 ✓'
})

await rec.check('J17', '手工热修（真机长文件形态）：多个远处 native 调用也能识别 already-patched', async () => {
  const root = join(runDir, 'j17-manual')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-file-capture-manual01.mjs')
  // 真机 worker 有 12 个 realpathSync.native 调用，第一个离锚点上万字符；
  // 用 200+ 个远处 native 调用复现「只看第一个会漏判」的形态。
  const noise = 'const noise = [' + 'fs.realpathSync.native(x),'.repeat(200) + '];\n'
  const manual =
    noise +
    'function link(e, t, n) { if(process.platform==="win32"?(fs.realpathSync.native(e)!==fs.realpathSync.native(t)):(!fs.lstatSync(e).isSymbolicLink()||fs.realpathSync(e)!==fs.realpathSync(t)))throw new Error(`Dependency link does not resolve to its captured target: ${e}`); return true }\n'
  assert(manual.length > 2000, '夹具长度足以让旧判据漏判')
  writeFileSync(file, manual)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 0, '不重复补丁')
  assertEq(summary.alreadyPatched, 1, '识别为已补丁（遍历所有 native 分支）')
  assertEq(summary.unsupported, 0, '不误报 unsupported')
  assertEq(readFileSync(file, 'utf8'), manual, '文件不被改写')
  return '真机长文件手工热修识别 ✓'
})

await rec.check('J20', '坏变体（win32 ? isDirectory）不得被当成已补丁', async () => {
  const root = join(runDir, 'j20-bad-variant')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-file-capture-badv0001.mjs')
  // 18:35 历史坏变体：win32 分支用 isDirectory()（跨 Node 版本不可靠），不是 native realpath；
  // 文件其它位置有无关 native 调用，旧判据「附近有 native」会误判 already-patched。
  const bad =
    'const other = fs.realpathSync.native(x);\n' +
    'function link(e, t, n) { if(process.platform==="win32"?fs.lstatSync(e).isDirectory():(!fs.lstatSync(e).isSymbolicLink()||fs.realpathSync(e)!==fs.realpathSync(t)))throw new Error(`Dependency link does not resolve to its captured target: ${e}`); return true }\n'
  writeFileSync(file, bad)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 0, '不改写未知/坏变体')
  assertEq(summary.alreadyPatched, 0, '坏变体不得被当成已补丁放行')
  assertEq(summary.unsupported, 1, '按未知版本保守处理')
  assertEq(readFileSync(file, 'utf8'), bad, '文件不被改写')
  return '坏变体不被放行 ✓'
})
await rec.check('J18', '未识别的 dist 文件：不扫描、不误补丁', async () => {
  const root = join(runDir, 'j18-unknown')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-other-1.mjs')
  writeFileSync(file, 'export const x = 1\n')
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 0, '未知文件名不进入扫描列表')
  assertEq(summary.patched, 0, '不写文件')
  assertEq(readFileSync(file, 'utf8'), 'export const x = 1\n', '文件不变')
  return '未知文件忽略 ✓'
})
await rec.check('J21', 'cleanStaleTmp：dist 根与 dist/plugins 的残留 tmp 都清掉', async () => {
  const root = join(runDir, 'j21-stale-tmp')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const rootTmp = join(dist, 'plugin-generation-artifact-x.mjs.umi-patch-tmp-1-2-abc')
  const subTmp = join(dist, 'plugins', 'plugin-generation-preparation.worker.js.umi-patch-tmp-3-4-def')
  writeFileSync(rootTmp, 'stale')
  writeFileSync(subTmp, 'stale')
  await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assert(!existsSync(rootTmp), 'dist 根残留已清')
  assert(!existsSync(subTmp), 'dist/plugins 残留已清')
  return '残留 tmp 双目录清理 ✓'
})

await rec.check('J22', '混合扫描：根产物 + 子目录 worker 同轮补丁；barrel/未知文件不误报', async () => {
  const root = join(runDir, 'j22-mixed')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const art = join(dist, 'plugin-generation-artifact-mix00001.mjs')
  const fc = join(dist, 'plugin-generation-file-capture-mix00001.mjs')
  const worker = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  writeFileSync(art, artifactSource(ORIGINAL_VERIFY))
  writeFileSync(fc, `function link(e, t) { let n = null; ${FC_ORIGINAL} return true }\n`)
  writeFileSync(worker, `function link(e, t) { let n = null; ${PW_ORIGINAL} return true }\n`)
  // 真机 246B barrel：纯 re-export，无锚点；不应计入 scanned/unsupported
  writeFileSync(
    join(dist, 'plugin-generation-worker-BAqT99Fp.mjs'),
    'import{preparePluginGenerationArtifact}from"./plugin-generation-worker-C.mjs";export{preparePluginGenerationArtifact};\n'
  )
  writeFileSync(join(dist, 'plugin-generation-other-1.mjs'), 'export const x = 1\n')
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 3, '只扫描命中规则的文件')
  assertEq(summary.patched, 3, '三类文件全部补丁')
  assertEq(summary.unsupported, 0, 'barrel 无锚点不误报')
  assertEq(summary.errors, 0, '无错误')
  return '混合扫描 ✓'
})
await rec.check('J23', '空 dataDir：不创建任何目录（核心未安装零副作用）', async () => {
  const root = join(runDir, 'j23-no-side-effect')
  mkdirSync(root, { recursive: true })
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 0, '不扫描')
  assert(!existsSync(join(root, 'openclaw')), '不创建 openclaw/（含 .umi-patch-backups）')
  return '零副作用 ✓'
})

await rec.check('J24', 'win32 分支只“调用” native 但没比较：不得当已补丁', async () => {
  const root = join(runDir, 'j24-non-compare')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-generation-file-capture-nc000001.mjs')
  const text =
    'function link(e, t) { if(process.platform==="win32"?(fs.realpathSync.native(e),!fs.lstatSync(e).isSymbolicLink()):fs.realpathSync(e)!==fs.realpathSync(t))throw new Error(`Dependency link does not resolve to its captured target: ${e}`); return true }\n'
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 0, '不改写未知形态')
  assertEq(summary.alreadyPatched, 0, '不把“只调用未比较”当已补丁')
  assertEq(summary.unsupported, 1, '保守 unsupported')
  assertEq(readFileSync(file, 'utf8'), text, '文件不变')
  return '非比较分支不放行 ✓'
})

// ── J25–J26：2026.12.18 新 worker 的多锚点补丁与 native-resource 子目录 ─────────
const PW_2026_12_ORIGINAL =
  'if(!G.lstatSync(e).isSymbolicLink()||(n?normalize(q.resolve(q.dirname(e),G.readlinkSync(e)))!==normalize(q.resolve(t))||normalize(G.realpathSync(n))!==normalize(n):G.realpathSync(e)!==G.realpathSync(t)))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_2026_12_PATCHED =
  'if(process.platform=="win32"?(G.realpathSync.native(e)!==G.realpathSync.native(t)):(!G.lstatSync(e).isSymbolicLink()||(n?normalize(q.resolve(q.dirname(e),G.readlinkSync(e)))!==normalize(q.resolve(t))||normalize(G.realpathSync(n))!==normalize(n):G.realpathSync(e)!==G.realpathSync(t))))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'
const WORKER_LINK_HOST_ORIGINAL =
  'if(c?.isSymbolicLink())try{if(G.realpathSync(s)===e)return}'
const WORKER_LINK_HOST_PATCHED =
  'if(c?.isSymbolicLink()||process.platform=="win32"&&c?.isDirectory())try{if((process.platform=="win32"?G.realpathSync.native(s)===G.realpathSync.native(e):G.realpathSync(s)===e))return}'
const WORKER_LINK_HOST_RECHECK_ORIGINAL =
  'if(n||c&&!c.isSymbolicLink())throw Error(`Plugin host link does not resolve to its prepared host: ${s}`)'
const WORKER_LINK_HOST_RECHECK_PATCHED =
  'if((n||c&&!c.isSymbolicLink())&&!(process.platform=="win32"&&c.isDirectory()))throw Error(`Plugin host link does not resolve to its prepared host: ${s}`)'
const WORKER_LINK_HOST_UNLINK_ORIGINAL =
  'c&&G.unlinkSync(s),G.symlinkSync(e,s,`junction`)'
const WORKER_LINK_HOST_UNLINK_PATCHED =
  'c&&(process.platform=="win32"&&c.isDirectory()?G.rmSync(s,{recursive:!0,force:!0}):G.unlinkSync(s)),G.symlinkSync(e,s,`junction`)'
const WORKER_INSPECT_ORIGINAL =
  'visit=(e,n,u,d=!1)=>{let f=G.realpathSync(e);if(c&&U(c,f))return;'
const WORKER_INSPECT_PATCHED =
  'visit=(e,n,u,d=!1)=>{let f=process.platform=="win32"?G.realpathSync.native(e):G.realpathSync(e);if(c&&U(c,f))return;'
const SOURCE_LOOKUP_LINK_HOST_ORIGINAL =
  'if(s?.isSymbolicLink())try{if(fs.realpathSync(o)===e)return}'
const SOURCE_LOOKUP_LINK_HOST_PATCHED =
  'if(s?.isSymbolicLink()||process.platform=="win32"&&s?.isDirectory())try{if((process.platform=="win32"?fs.realpathSync.native(o)===fs.realpathSync.native(e):fs.realpathSync(o)===e))return}'
const SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL =
  'if(n||s&&!s.isSymbolicLink())throw new Error(`Plugin host link does not resolve to its prepared host: ${o}`)'
const SOURCE_LOOKUP_LINK_HOST_RECHECK_PATCHED =
  'if((n||s&&!s.isSymbolicLink())&&!(process.platform=="win32"&&s.isDirectory()))throw new Error(`Plugin host link does not resolve to its prepared host: ${o}`)'
const SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL =
  'if(s)fs.unlinkSync(o);fs.symlinkSync(e,o,`junction`)'
const SOURCE_LOOKUP_LINK_HOST_UNLINK_PATCHED =
  'if(s)process.platform=="win32"&&s.isDirectory()?fs.rmSync(o,{recursive:true,force:true}):fs.unlinkSync(o);fs.symlinkSync(e,o,`junction`)'

await rec.check('J25', '2026.12.18 worker：自检/linkHost/captured inspect 三处同轮补丁', async () => {
  const root = join(runDir, 'j25-worker-2026-12')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const file = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  const text = [
    'function link(e,t,n){let G=1,q=2;' + PW_2026_12_ORIGINAL + 'return true}',
    'function host(e,t,n){let G=1,c=2,s=3;' +
      WORKER_LINK_HOST_ORIGINAL +
      WORKER_LINK_HOST_RECHECK_ORIGINAL +
      WORKER_LINK_HOST_UNLINK_ORIGINAL +
      'return true}',
    'function inspect(e,t,n){let G=1,c=2,U=3;' + WORKER_INSPECT_ORIGINAL + 'return true}',
    ''
  ].join('\n')
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, '同一 worker 只计一个文件')
  assertEq(summary.scanned, 1, '只扫描一次')
  const result = summary.results[0]
  assert(result.rule.includes('preparation-worker-2026-12'), '命中新 worker 自检规则')
  assert(result.rule.includes('preparation-worker-link-host'), '命中 worker linkHost 规则')
  assert(result.rule.includes('preparation-worker-link-host-recheck'), '命中 worker linkHost recheck 规则')
  assert(result.rule.includes('preparation-worker-link-host-unlink'), '命中 worker linkHost unlink 规则')
  assert(result.rule.includes('preparation-worker-inspect-directory'), '命中 captured inspect 规则')
  const patched = readFileSync(file, 'utf8')
  assert(patched.includes(PW_2026_12_PATCHED), '自检已改为 Windows native realpath')
  assert(patched.includes(WORKER_LINK_HOST_PATCHED), 'linkHost 已兼容 Windows junction')
  assert(patched.includes(WORKER_LINK_HOST_RECHECK_PATCHED), 'linkHost recheck 已允许重建 Windows junction')
  assert(patched.includes(WORKER_LINK_HOST_UNLINK_PATCHED), 'linkHost 对 Windows 目录使用 rmSync 重建')
  assert(patched.includes(WORKER_INSPECT_PATCHED), 'captured inspect 已使用 native realpath')
  assert(!patched.includes(PW_2026_12_ORIGINAL), '旧 worker 自检锚点消失')
  assert(!patched.includes(WORKER_LINK_HOST_ORIGINAL), '旧 linkHost 锚点消失')
  assert(!patched.includes(WORKER_LINK_HOST_RECHECK_ORIGINAL), '旧 linkHost recheck 锚点消失')
  assert(!patched.includes(WORKER_LINK_HOST_UNLINK_ORIGINAL), '旧 linkHost unlink 锚点消失')
  assert(!patched.includes(WORKER_INSPECT_ORIGINAL), '旧 inspect 锚点消失')
  const backup = join(root, 'openclaw', '.umi-patch-backups', 'plugins__plugin-generation-preparation.worker.js.umi-orig')
  assertEq(readFileSync(backup, 'utf8'), text, '备份保留补丁前完整内容')
  return 'worker 三处补丁同轮生效 ✓'
})

await rec.check('J25b', '2026.12 worker 缺一条规则锚点：整文件判 unsupported 且不改写（不误报 already-patched）', async () => {
  const root = join(runDir, 'j25b-partial')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const file = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  const text = [
    'function link(e,t,n){let G=1,q=2;' + PW_2026_12_ORIGINAL + 'return true}',
    'function host(e,t,n){let G=1,c=2,s=3;' +
      WORKER_LINK_HOST_ORIGINAL +
      WORKER_LINK_HOST_RECHECK_ORIGINAL +
      WORKER_LINK_HOST_UNLINK_ORIGINAL +
      'return true}',
    ''
  ].join('\n')
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.results[0].status, 'unsupported', '缺 inspect 锚点时整文件 unsupported')
  assertEq(readFileSync(file, 'utf8'), text, 'unsupported 时原文件逐字节不动')

  // 已有规则都已是 patched、只有 inspect 缺锚点：changed=false 分支也必须判 unsupported
  const root2 = join(runDir, 'j25b-partial-already')
  const dist2 = coreDist(root2)
  mkdirSync(join(dist2, 'plugins'), { recursive: true })
  const file2 = join(dist2, 'plugins', 'plugin-generation-preparation.worker.js')
  const text2 = [
    'function link(e,t,n){let G=1,q=2;' + PW_2026_12_PATCHED + 'return true}',
    'function host(e,t,n){let G=1,c=2,s=3;' +
      WORKER_LINK_HOST_PATCHED +
      WORKER_LINK_HOST_RECHECK_PATCHED +
      WORKER_LINK_HOST_UNLINK_PATCHED +
      'return true}',
    ''
  ].join('\n')
  writeFileSync(file2, text2)
  const summary2 = await ensureOpenClawJunctionPatch({ log: silentLog }, root2)
  assertEq(summary2.results[0].status, 'unsupported', '已 patched + 缺 inspect 也判 unsupported')
  assertEq(readFileSync(file2, 'utf8'), text2, '已 patched 文件不被改写')
  return '缺锚点多规则不误报 ✓'
})

await rec.check('J26', 'source-lookup 与 native-resource 子目录 linkHost + inventory', async () => {
  const root = join(runDir, 'j26-link-host')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'native-resource-private'), { recursive: true })
  const sourceLookup = join(dist, 'plugin-generation-source-lookup-HOST01.mjs')
  const nativeResource = join(
    dist,
    'native-resource-private',
    'plugin-package-metadata-capture-HOST02.mjs'
  )
  const barrel = join(dist, 'plugin-generation-source-lookup-barrel.mjs')
  const sharedText =
    'function host(e){let s=null,fs=1,o=2;' +
    SOURCE_LOOKUP_LINK_HOST_ORIGINAL +
    SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL +
    SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL +
    'return true}\n'
  writeFileSync(sourceLookup, sharedText)
  writeFileSync(nativeResource, sharedText)
  writeFileSync(barrel, 'export const lookup = 1\n')
  writeFileSync(
    join(dist, 'postinstall-content-inventory.json'),
    JSON.stringify(
      [
        {
          path: 'dist/plugin-generation-source-lookup-HOST01.mjs',
          sha256: sha256(sharedText),
          mode: 420,
          size: Buffer.byteLength(sharedText)
        },
        {
          path: 'dist/native-resource-private/plugin-package-metadata-capture-HOST02.mjs',
          sha256: sha256(sharedText),
          mode: 420,
          size: Buffer.byteLength(sharedText)
        }
      ],
      null,
      2
    ) + '\n'
  )
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.scanned, 2, '根目录 source-lookup 与 native-resource 子目录都进入扫描')
  assertEq(summary.patched, 2, '两处 linkHost 都补丁')
  assertEq(summary.unsupported, 0, '无锚点的 source-lookup barrel 不误报')
  assertEq(readFileSync(barrel, 'utf8'), 'export const lookup = 1\n', 'barrel 不被改写')
  assert(summary.results.some((result) => result.rule.includes('source-lookup-link-host')), '命中 source-lookup 规则')
  assert(summary.results.some((result) => result.rule.includes('native-resource-link-host')), '命中 native-resource 规则')
  const expected = sharedText
    .replace(SOURCE_LOOKUP_LINK_HOST_ORIGINAL, SOURCE_LOOKUP_LINK_HOST_PATCHED)
    .replace(SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL, SOURCE_LOOKUP_LINK_HOST_RECHECK_PATCHED)
    .replace(SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL, SOURCE_LOOKUP_LINK_HOST_UNLINK_PATCHED)
  assertEq(readFileSync(sourceLookup, 'utf8'), expected, 'source-lookup 内容已替换')
  assertEq(readFileSync(nativeResource, 'utf8'), expected, 'native-resource 内容已替换')
  const inventory = JSON.parse(readFileSync(join(dist, 'postinstall-content-inventory.json'), 'utf8'))
  for (const entry of inventory) {
    const full = join(dist, ...entry.path.replace(/^dist\//, '').split('/'))
    assertEq(entry.sha256, sha256(readFileSync(full, 'utf8')), `inventory sha256 已同步：${entry.path}`)
    assertEq(entry.size, Buffer.byteLength(readFileSync(full, 'utf8')), `inventory size 已同步：${entry.path}`)
  }
  return '子目录扫描与 inventory 同步 ✓'
})

// ── J27–J28：2026.12.18 原生准入 linkHost（错误文案带 native）────────────────────
const WORKER_NATIVE_LINK_HOST_ORIGINAL =
  'a;if(i)try{a=G.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!Nt(e,`ENOENT`))throw e}if(n&&a!==x)throw Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const WORKER_NATIVE_LINK_HOST_PATCHED =
  'a;if(i)try{a=process.platform=="win32"?G.realpathSync.native(r):G.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!Nt(e,`ENOENT`))throw e}if(n&&a!==x)throw Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const ADMISSION_STORE_NATIVE_LINK_HOST_ORIGINAL =
  'let a;if(i)try{a=fs.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!hasErrnoCode(e,`ENOENT`))throw e}if(n&&a!==y)throw new Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const ADMISSION_STORE_NATIVE_LINK_HOST_PATCHED =
  'let a;if(i)try{a=process.platform=="win32"?fs.realpathSync.native(r):fs.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!hasErrnoCode(e,`ENOENT`))throw e}if(n&&a!==y)throw new Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'

await rec.check('J27', '2026.12.18 worker 原生准入 linkHost：Windows 使用 native realpath', async () => {
  const root = join(runDir, 'j27-native-host-link-worker')
  const dist = coreDist(root)
  mkdirSync(join(dist, 'plugins'), { recursive: true })
  const file = join(dist, 'plugins', 'plugin-generation-preparation.worker.js')
  const text = `function nativeHost(e,t,n){let G=1,x=4;${WORKER_NATIVE_LINK_HOST_ORIGINAL}return true}\n`
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, 'worker 原生 linkHost 已补丁')
  assert(
    summary.results[0].rule.includes('preparation-worker-native-link-host'),
    '命中 worker 原生 linkHost 规则'
  )
  const patched = readFileSync(file, 'utf8')
  assert(patched.includes(WORKER_NATIVE_LINK_HOST_PATCHED), 'Windows 分支改用 native realpath')
  assert(!patched.includes(WORKER_NATIVE_LINK_HOST_ORIGINAL), '旧锚点消失')
  return 'worker 原生准入 linkHost 补丁 ✓'
})

await rec.check('J28', '2026.12.18 admission store 原生准入 linkHost：Windows 使用 native realpath', async () => {
  const root = join(runDir, 'j28-native-host-link-store')
  const dist = coreDist(root)
  const file = join(dist, 'plugin-source-admission-store-STORE001.mjs')
  const text = `function nativeHost(e,t,n){let fs=1,y=4;${ADMISSION_STORE_NATIVE_LINK_HOST_ORIGINAL}return true}\n`
  writeFileSync(file, text)
  const summary = await ensureOpenClawJunctionPatch({ log: silentLog }, root)
  assertEq(summary.patched, 1, 'admission store 原生 linkHost 已补丁')
  assert(
    summary.results[0].rule.includes('admission-store-native-link-host'),
    '命中 admission store 原生 linkHost 规则'
  )
  const patched = readFileSync(file, 'utf8')
  assert(patched.includes(ADMISSION_STORE_NATIVE_LINK_HOST_PATCHED), 'Windows 分支改用 native realpath')
  assert(!patched.includes(ADMISSION_STORE_NATIVE_LINK_HOST_ORIGINAL), '旧锚点消失')
  return 'admission store 原生准入 linkHost 补丁 ✓'
})

// ── 清理与结果 ───────────────────────────────────────────────────────────────
rmSync(runDir, { recursive: true, force: true })

const result = rec.toJSON({ entry: [bundled] })
writeJson(join(process.cwd(), 'test', 'accept-result-openclaw-junction-patch.json'), result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
