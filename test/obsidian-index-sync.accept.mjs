// test/obsidian-index-sync.accept.mjs —— Obsidian 删除/改名清索引 + 隐藏目录过滤（回归锁）
//
// 背景（真实 bug 两组）：
// 1) mcp-server 的 triggerIncrementalIndex 在文件不存在时提前 return，注释称「删除场景走
//    watcher」，但 watcher 走同一入口 → indexer.mjs「已删除 → deleteFile」分支不可达，
//    删掉的笔记一直留在检索库。
// 2) watcher 只过滤 `.obsidian`，漏掉 Obsidian 回收站 `.trash`；移到回收站 = 删除旧路径 +
//    新增 `.trash/...`，新路径被索引、list_notes 仍可查。
//
// 覆盖：
//   O1 不存在的路径也必须调度 indexer（旧实现提前 return → 必红）
//   O2 同路径去抖合并；O3 不同路径合并成一次 indexer 调用（批次，避免进程风暴）
//   O4 planWatchEvent：只认 .md、跳过隐藏目录、rename 去抖 2000/其它 1500
//   O5 隐藏目录路径直接忽略
//   O6 cancelAll 取消待触发批次（不调用 runIndexer）
//   O7 mcp-server 接线锁：用 planWatchEvent、无旧内联实现、indexer 用 realVaultPath
//   O8 真实 sqlite：indexer --files 对已删除文件同时清 files + chunks
//
// 零 npm 依赖：node: 内置 + test/_lib.mjs。注意：runIndexer 的 spawn 用自带进程，
// 不继承 OBS_EMBEDDING_*（避免误联网建向量）。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Recorder, assert, assertEq, assertDeepEq, printResult, repoRoot, tmpDir, waitFor } from './_lib.mjs'

const triggerMod = await import(
  pathToFileURL(join(repoRoot, 'resources', 'obsidian', 'indexer-trigger.mjs')).href
)
const dbMod = await import(pathToFileURL(join(repoRoot, 'resources', 'obsidian', 'db.mjs')).href)

const recorder = new Recorder('obsidian-index-sync')

await recorder.check('O1', '删除路径也必须调度 indexer（旧实现在文件不存在时提前 return）', async () => {
  const calls = []
  const trigger = triggerMod.createIndexerTrigger({ runIndexer: (paths) => calls.push(paths), debounceMs: 5 })
  // 这个路径故意不创建：删除场景传进来的路径本来就不存在
  trigger.trigger(join(repoRoot, 'test', 'fixtures-nonexistent', 'definitely-missing-note.md'), 5)
  await waitFor(() => calls.length === 1, { label: 'indexer 被调度' })
  assertEq(calls.length, 1, '文件不存在也必须触发一次 indexer')
  assertEq(calls[0].length, 1, '一次调用带一个路径')
  assert(String(calls[0][0]).endsWith('definitely-missing-note.md'), '路径原样传给 indexer')
  trigger.cancelAll()
})

await recorder.check('O2', '同一路径去抖：连续触发合并为一次调用', async () => {
  const calls = []
  const trigger = triggerMod.createIndexerTrigger({ runIndexer: (paths) => calls.push(paths), debounceMs: 10 })
  trigger.trigger('/vault/a.md', 10)
  trigger.trigger('/vault/a.md', 10)
  trigger.trigger('/vault/a.md', 10)
  await waitFor(() => calls.length === 1, { label: '去抖合并' })
  assertEq(calls.length, 1, '三次触发只执行一次')
  assertEq(calls[0].length, 1, '去重后只有一个路径')
  trigger.cancelAll()
})

await recorder.check('O3', '不同路径合并为一次 indexer 调用（批次，避免每路径一进程）', async () => {
  const calls = []
  const trigger = triggerMod.createIndexerTrigger({ runIndexer: (paths) => calls.push(paths), debounceMs: 10 })
  trigger.trigger('/vault/a.md', 10)
  trigger.trigger('/vault/b.md', 10)
  await waitFor(() => calls.length === 1, { label: '批次调度' })
  assertEq(calls.length, 1, '两个路径应在同一批次')
  assertEq(calls[0].sort().join(','), '/vault/a.md,/vault/b.md', '批次里两个路径都到')
  trigger.cancelAll()
})

await recorder.check('O4', 'planWatchEvent：.md/2s、change/1.5s、隐藏目录与非 md 过滤', () => {
  assertDeepEq(triggerMod.planWatchEvent({ eventType: 'change', filename: 'note/a.md' }), {
    relPath: 'note/a.md',
    debounceMs: 1500
  })
  assertDeepEq(triggerMod.planWatchEvent({ eventType: 'rename', filename: 'note/a.md' }), {
    relPath: 'note/a.md',
    debounceMs: 2000
  })
  assertEq(triggerMod.planWatchEvent({ eventType: 'rename', filename: '.trash/note/a.md' }), null, '.trash 跳过')
  assertEq(triggerMod.planWatchEvent({ eventType: 'change', filename: '.obsidian/workspace.md' }), null, '.obsidian 跳过')
  assertEq(triggerMod.planWatchEvent({ eventType: 'rename', filename: 'note/a.png' }), null, '非 md 跳过')
  assertEq(triggerMod.planWatchEvent({ eventType: 'rename', filename: null }), null, 'filename 为空跳过')
})

await recorder.check('O5', '绝对路径不按隐藏目录过滤（vault 祖先目录含 . 仍必须索引）', async () => {
  const calls = []
  const trigger = triggerMod.createIndexerTrigger({ runIndexer: (paths) => calls.push(paths), debounceMs: 5 })
  // 复核实测的回归：vault 祖先目录名为 .vault 时，用绝对路径判隐藏会静默丢索引
  trigger.trigger('/home/u/.vault/note/a.md', 5)
  await waitFor(() => calls.length === 1, { label: '绝对路径仍调度 indexer' })
  assertEq(calls.length, 1, '隐藏判定只看 vault 相对路径，不能看绝对路径')
  trigger.cancelAll()
})

await recorder.check('O6', 'cancelAll 取消待触发批次', async () => {
  const calls = []
  const trigger = triggerMod.createIndexerTrigger({ runIndexer: (paths) => calls.push(paths), debounceMs: 30 })
  trigger.trigger('/vault/a.md', 30)
  trigger.cancelAll()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assertEq(calls.length, 0, '取消后不得调用 runIndexer')
})

await recorder.check('O7', 'mcp-server 接线锁：planWatchEvent + 无旧内联实现 + indexer 用 realVaultPath', () => {
  const src = readFileSync(join(repoRoot, 'resources', 'obsidian', 'mcp-server.mjs'), 'utf8')
  assert(src.includes('planWatchEvent'), 'watcher 使用 planWatchEvent 过滤')
  assert(src.includes('createIndexerTrigger'), '使用批次触发器')
  assert(!src.includes('_indexerTimers'), '旧内联定时器表已删除')
  assert(!src.includes('if (!existsSync(absPath)) return'), '不得再按文件存在性提前 return')
  assert(src.includes('indexAfterWrite'), '写后索引入口统一为 indexAfterWrite')
  assert(/realpathSync\(abs\)/.test(src), '写入后必须先 realpath 再触发 indexer（junction 相对路径）')
  assert(/normalizeVaultRelPath/.test(src), '写入路径先归一化（./x.md 不能误判隐藏）')
  assert(/isIgnoredNotePath\(rel\)/.test(src), '隐藏目录按归一化后的 vault 相对路径判断')
  assert(
    /'--vault', realVaultPath/.test(src),
    'indexer 必须用 realVaultPath（watcher abs 基于 realpath，否则 relPath 切错）'
  )
})

await recorder.check('O8', '真实 sqlite：indexer --files 对已删除文件同时清 files + chunks', () => {
  mkdirSync(tmpDir, { recursive: true })
  const root = join(tmpDir, 'obsidian-index-sync-' + process.pid)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'note'), { recursive: true })
  const dbPath = join(root, 'index.db')
  const notePath = join(vault, 'note', 'a.md')
  writeFileSync(notePath, '# A\n\n这是一条要被删除的笔记。\n', 'utf-8')
  const indexer = join(repoRoot, 'resources', 'obsidian', 'indexer.mjs')
  // 不继承 embedding 环境变量：避免误联网建向量；给 timeout 防挂死
  const env = { ...process.env }
  for (const k of ['OBS_EMBEDDING_BASE_URL', 'OBS_EMBEDDING_API_KEY', 'OBS_EMBEDDING_MODEL', 'OBS_EMBEDDING_ADAPTER']) {
    delete env[k]
  }
  const runIndexer = (extra) =>
    spawnSync(process.execPath, [indexer, '--vault', vault, '--db', dbPath, ...extra], {
      encoding: 'utf-8',
      env,
      timeout: 120000
    })

  const first = runIndexer([])
  assertEq(first.status, 0, '全量索引应成功：' + (first.stderr || '').slice(-400))
  let db = dbMod.openDb(dbPath)
  let paths = dbMod.allFilePaths(db)
  let chunks = dbMod.countChunks(db)
  db.close()
  assert(paths.includes('note/a.md'), '首次索引后库里有 note/a.md')
  assert(chunks > 0, '首次索引后有 chunk（用户检索读 chunks）')

  rmSync(notePath, { force: true })
  const second = runIndexer(['--files', notePath])
  assertEq(second.status, 0, '增量索引应成功：' + (second.stderr || '').slice(-400))
  assert(
    (second.stderr || '').includes('文件已删除'),
    'indexer 应走到「已删除 → 清理索引」分支，实际 stderr：' + (second.stderr || '').slice(-300)
  )
  db = dbMod.openDb(dbPath)
  paths = dbMod.allFilePaths(db)
  chunks = dbMod.countChunks(db)
  db.close()
  assert(!paths.includes('note/a.md'), '删除后 files 表不应再有 note/a.md')
  assertEq(chunks, 0, '删除后 chunks 表也必须清空（否则检索仍能命中旧内容）')

  rmSync(root, { recursive: true, force: true })
})

const result = recorder.toJSON()
const ok = printResult(result)
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)