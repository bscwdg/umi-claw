// test/plugin-db-restore.accept.mjs —— C 宿主契约债：插件库备份/恢复
//
// R1 备份 → 写新数据 → 恢复：数据回到备份时点，恢复后库仍可用（能继续写）。
// R2 恢复前给当前库拍 pre-restore 安全快照（返回路径存在）。
// R3 路径越界与不存在的备份都拒绝，且不会破坏当前库。
// R4 恢复后 migrations/表结构仍可用（list 正常、meta 正常）。
//
// 用法：node test/plugin-db-restore.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, resolveNodePath, writeJson } from './_lib.mjs'

const dbMod = await import(pathToFileURL(bundleEntry('electron/main/services/pluginDb.ts', 'plugin-db-restore.mjs')).href)
const r = new Recorder('plugin-db-restore')

const root = mkdtempSync(join(tmpdir(), 'umi-plugindb-restore-'))
const pluginDir = join(root, 'alpha')
mkdirSync(join(pluginDir, 'migrations'), { recursive: true })
writeFileSync(
  join(pluginDir, 'migrations', '001_init.sql'),
  'CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER);',
  'utf-8'
)
const svc = dbMod.createPluginDbService({
  dataDir: join(root, 'data'),
  nodePath: resolveNodePath(),
  workerScriptPath: join(repoRoot, 'resources', 'database', 'db-worker.mjs')
})
const api = svc.forPlugin({ id: 'alpha', dir: pluginDir })

async function outcome(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (e) {
    return { ok: false, error: e }
  }
}

await r.check('R1', '恢复回到备份时点，且恢复后库仍可写', async () => {
  await api.create('notes', { id: 'n1', body: 'before', created_at: 1 })
  const backup = await api.backup('manual')
  assert(existsSync(backup.path), '备份文件已生成')
  assertEq((await api.list('notes')).length, 1, '备份时 1 条')

  await api.create('notes', { id: 'n2', body: 'after', created_at: 2 })
  assertEq((await api.list('notes')).length, 2, '备份后 2 条')

  const restored = await api.restore(backup.path)
  assertEq(restored.restored, true, '恢复成功')
  const rows = await api.list('notes')
  assertEq(rows.length, 1, '回到备份时点 1 条')
  assertEq(rows[0].body, 'before', '内容来自备份')

  await api.create('notes', { id: 'n3', body: 'post-restore', created_at: 3 })
  assertEq((await api.list('notes')).length, 2, '恢复后仍可继续写')
  return '备份→恢复 ✓'
})

await r.check('R2', '恢复前拍 pre-restore 安全快照', async () => {
  const backup = await api.backup('manual')
  await api.create('notes', { id: 'n4', body: 'x', created_at: 4 })
  const restored = await api.restore(backup.path)
  assert(Boolean(restored.safetyBackup), '返回安全快照路径')
  assert(existsSync(restored.safetyBackup), '安全快照文件存在')
  assert(restored.safetyBackup.includes('pre-restore-'), '快照命名可识别')
  assert(!restored.safetyBackup.includes('work-pre-restore-'), '安全快照不参与 work-* 备份保留策略')
  assertEq((await api.list('notes')).includes(undefined), false, '列表正常')
  return '安全快照 ✓'
})

await r.check('R3', '越界与不存在备份都拒绝，且当前库不受影响', async () => {
  const before = (await api.list('notes')).length
  const outside = await outcome(() => api.restore('../../outside.db'))
  assertEq(outside.ok, false, '越界路径拒绝')
  assert(/越界/.test(outside.error.message), '错误说明越界')

  const missing = await outcome(() => api.restore('work-nope.db'))
  assertEq(missing.ok, false, '不存在备份拒绝')
  assert(/不存在/.test(missing.error.message), '错误说明不存在')

  assertEq((await api.list('notes')).length, before, '当前库未被破坏')
  return '拒绝路径 ✓'
})

await r.check('R4', '恢复后表结构可用（继续建/查）', async () => {
  const created = await api.create('notes', { id: 'n5', body: 'structure' })
  assertEq(created.id, 'n5', 'create 返回落库行（不是 {changes,keys,row}）')
  assertEq(created.body, 'structure', '返回行含字段')
  assertEq(typeof created.created_at, 'number', '返回行含 worker 回填列（排除回显入参）')
  const rows = await api.list('notes')
  assert(Array.isArray(rows) && rows.length >= 1, 'list 正常')
  assert(rows.some((row) => row.id === 'n5'), '新行可查')
  assertEq((await api.remove('notes', 'n5')).deleted, true, '删行成功')
  return '结构可用 ✓'
})

await r.check('R5', '安全快照内容=恢复前状态，可反向恢复', async () => {
  const backup = await api.backup('manual')
  await api.create('notes', { id: 'n6', body: 'pre-restore-state', created_at: 6 })
  const restored = await api.restore(backup.path)
  const back = await api.restore(restored.safetyBackup)
  const rows = await api.list('notes')
  assert(rows.some((row) => row.id === 'n6'), '安全快照含恢复前新增行')
  assertEq(back.restored, true, '安全快照可再次恢复')
  return '安全快照内容 ✓'
})

await r.check('R6', '损坏备份拒绝且不破坏当前库', async () => {
  const corrupt = join(root, 'data', 'plugins', 'alpha', 'backup', 'pre-corrupt.db')
  writeFileSync(corrupt, 'AAAAAAAAAAAAAAAA', 'utf8')
  const before = (await api.list('notes')).length
  const bad = await outcome(() => api.restore(corrupt))
  assertEq(bad.ok, false, '损坏备份拒绝')
  assert(/不是有效的 SQLite/.test(bad.error.message), '错误说明非法 SQLite')
  const after = await api.list('notes')
  assertEq(after.length, before, '当前库仍可用')
  return '损坏备份拒绝 ✓'
})

await r.check('R7', '并发恢复互斥：第二个被拒绝', async () => {
  const backup = await api.backup('manual')
  await api.create('notes', { id: 'n7', body: 'race', created_at: 7 })
  const results = await Promise.allSettled([api.restore(backup.path), api.restore(backup.path)])
  const fulfilled = results.filter((x) => x.status === 'fulfilled').length
  const rejected = results.filter((x) => x.status === 'rejected')
  assertEq(fulfilled, 1, '只允许一个恢复成功')
  assertEq(rejected.length, 1, '另一个被拒绝')
  assert(/恢复任务进行中/.test(rejected[0].reason.message), '拒绝口径为互斥')
  return '并发互斥 ✓'
})

await r.check('R8', '多次恢复后真实备份仍在，safety 只留最近 5 份', async () => {
  const backup = await api.backup('manual')
  const backupDir = join(root, 'data', 'plugins', 'alpha', 'backup')
  const beforeWork = readdirSync(backupDir).filter((f) => /^work-.*\.db$/.test(f))
  assert(beforeWork.length >= 1, '存在真实备份')
  for (let i = 0; i < 3; i++) await api.restore(backup.path)
  assert(existsSync(backup.path), '多次恢复后手动备份路径仍存在')
  const work = readdirSync(backupDir).filter((f) => /^work-.*\.db$/.test(f))
  assert(work.length >= 1, '真实备份未被 safety 挤掉')
  const safety = readdirSync(backupDir).filter((f) => /^pre-restore-.*\.db$/.test(f))
  assert(safety.length <= 5, 'safety 最多保留 5 份')
  return '备份保留策略隔离 ✓'
})

await svc.disposeAll()
rmSync(root, { recursive: true, force: true })

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-db-restore.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
