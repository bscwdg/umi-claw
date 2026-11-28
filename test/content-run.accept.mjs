// test/content-run.accept.mjs —— F1：生成任务落库 / 续跑 / 重启收口（打真 contentRun.ts）
//
// 与其它营销套件的关键差别：**不用旧库 worker**（`marketingWorkerScriptPath` 那套 11 表是我
// 2.0/3.0 的导入只读路径）。这里走插件运行时真实链路：
//   plugins/marketing/migrations/*.sql → kernel/pluginSchema.loadPluginSchema → tables.json
//   → 通用 db-worker.mjs 的 --tables → 插件自己的 data.db
// 只有这条链绿了，才证明「新表在生产路径上真的存在、真的能被参数化 CRUD 访问」。
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  workerScriptPath,
  resolveNodePath,
  writeJson
} from './_lib.mjs'

const migrationsDir = join(repoRoot, 'plugins', 'marketing', 'migrations')
const tablesPath = join(tmpDir, 'run-tables.json')
const dbPath = join(tmpDir, 'run-content-run.db')
const backupDir = join(tmpDir, 'run-content-run-backup')

// ── 0. 起真链路：schema 解析 → tables.json → db-worker --tables ──
mkdirSync(tmpDir, { recursive: true })
rmSync(dbPath, { force: true })

const schemaMod = await import(pathToFileURL(bundleEntry('electron/main/kernel/pluginSchema.ts', 'run-plugin-schema.mjs')).href)
const schemaDef = schemaMod.loadPluginSchema(migrationsDir)
assert(schemaDef.steps.length > 0, '插件 migrations 必须能解析出迁移步骤')
writeFileSync(tablesPath, JSON.stringify(schemaDef.tables, null, 2), 'utf-8')

const dbMod = await import(pathToFileURL(bundleEntry('electron/main/database/database.ts', 'run-database.mjs')).href)
const { DatabaseClient } = dbMod

const db = new DatabaseClient({
  dbPath,
  backupDir,
  workerScriptPath,
  nodePath: resolveNodePath(),
  workerArgs: ['--tables', tablesPath],
  schema: {
    id: 'plugin:marketing',
    label: '插件 marketing（验收）',
    tables: Object.keys(schemaDef.tables),
    targetUserVersion: schemaDef.targetUserVersion,
    pendingSteps: (from) => schemaDef.steps.filter((step) => step.version > from),
    dbFileName: 'data.db'
  },
  logger: () => undefined
})

const runMod = await import(pathToFileURL(bundleEntry('plugins/marketing/domain/contentRun.ts', 'run-content-run.mjs')).href)
const { createContentRunManager, RUN_INTERRUPTED_CODE, CONTENT_RUN_SCHEMA_VERSION } = runMod

const r = new Recorder('content-run（F1：run/step 落库 + 续跑 + 重启收口，打真 contentRun.ts + 真 plugin schema）')
let manager = null

// 可控时钟：不 mock Date，让「耗时」断言稳定
let clock = 1_700_000_000_000
const now = () => clock

try {
  // ── R0：schema 真链路齐全（这决定新表在生产路径上是否存在） ──
  await r.check('R0', 'migrations → loadPluginSchema → tables.json：两张新表被正确解析（含复合主键）', async () => {
    const names = Object.keys(schemaDef.tables)
    assert(names.includes('content_run'), 'content_run 应在解析结果里')
    assert(names.includes('content_run_step'), 'content_run_step 应在解析结果里')
    assertEq(schemaDef.targetUserVersion, 4, '迁移目标版本升到 v4（003 run + 004 revision）')
    assertEq(schemaDef.tables.content_run.pk.join('+'), 'run_id', 'content_run 单主键')
    assertEq(schemaDef.tables.content_run_step.pk.join('+'), 'run_id+seq', 'content_run_step 复合主键')
    const cols = schemaDef.tables.content_run_step.columns
    for (const col of ['duration_ms', 'input_tokens', 'output_tokens', 'model', 'error_code']) {
      assert(cols.includes(col), `content_run_step 应有列 ${col}`)
    }
    return `tables=${names.length} target=v${schemaDef.targetUserVersion}`
  })

  // ── R1：库真的迁移到 v3，且两张表可被参数化 CRUD 访问 ──
  await r.check('R1', '插件库迁到 user_version=4，content_run/step 可 CRUD（JSON 字段以标量落库）', async () => {
    await db.ensureReady()
    const info = await db.request('schema.info')
    assertEq(info.userVersion, 4, 'user_version 应为 4')
    const created = await db.request('content_run.create', {
      data: {
        run_id: 'r-direct',
        project_id: 'p1',
        kind: 'post',
        status: 'done',
        stage: 'done',
        pending_json: null,
        cursor_json: JSON.stringify({ topic: '测试' }),
        schema_version: CONTENT_RUN_SCHEMA_VERSION,
        error_code: null
      }
    })
    assertEq(created.changes, 1, '应插入一行')
    const row = await db.request('content_run.get', { keys: { run_id: 'r-direct' } })
    assertEq(row.run_id, 'r-direct', '能按主键读回')
    assertEq(typeof row.cursor_json, 'string', 'cursor_json 必须是字符串标量（worker 只收标量）')
    // 复合主键：step 的 get/update/delete 都要走 {keys:{...}}
    await db.request('content_run_step.create', {
      data: { run_id: 'r-direct', seq: 0, name: 'generate', status: 'ok', created_at: Date.now() }
    })
    const step = await db.request('content_run_step.get', { keys: { run_id: 'r-direct', seq: 0 } })
    assertEq(step.name, 'generate', '复合主键 get 正确')
    const listed = await db.request('content_run_step.list', { where: { run_id: ['r-direct'] }, limit: 10 })
    assertEq(listed.length, 1, '按 run_id IN 过滤能取到步骤')
    return `user_version=${info.userVersion}`
  })

  manager = createContentRunManager({ db: { request: (m, p) => db.request(m, p) }, enabled: true, now })

  // ── R2：startRun 顺序执行 + 游标合并 + 步骤计量 ──
  await r.check('R2', 'startRun：3 步顺序执行、seq 连续、status=done、游标按 patch 合并、步骤落耗时', async () => {
    const steps = [
      {
        name: 'collect',
        async run(ctx) {
          clock += 100
          return { patch: { topic: 'AI 写真' } }
        }
      },
      {
        name: 'draft',
        async run(ctx) {
          clock += 250
          assertEq(ctx.state.topic, 'AI 写真', '上一步的 patch 应进 state')
          return { patch: { contentId: 'c1' }, metrics: { inputTokens: 120, outputTokens: 340, model: 'm' } }
        }
      },
      {
        name: 'persist',
        async run(ctx) {
          clock += 50
          assertEq(ctx.state.contentId, 'c1', '两步之前的游标也要在')
        }
      }
    ]
    const view = await manager.startRun({ projectId: 'p1', kind: 'shooting_script', state: {}, steps })
    assertEq(view.status, 'done', '全步成功 → done')
    assertEq(view.steps.length, 3, '三步各一行')
    assertEq(view.steps.map((s) => s.seq).join(','), '0,1,2', 'seq 连续')
    assertEq(view.steps[1].name, 'draft', '名字保留')
    assertEq(view.steps[1].duration_ms, 250, '耗时按注入时钟计算')
    assertEq(view.steps[1].output_tokens, 340, 'token 计量落库')
    assertEq(view.cursor.contentId, 'c1', '游标持久化')
    return `run=${view.run_id.slice(0, 8)} steps=${view.steps.length}`
  })

  // ── R3：停在 pending（等人工）→ 重启后仍是可续状态 ──
  await r.check('R3', 'startRun 遇 pending：run=waiting 且 pending 可解析；重启后不会被「收口」误杀', async () => {
    const steps = [
      { name: 'draft', async run() { return { patch: { draft: '第一版' } } } },
      {
        name: 'review',
        async run(ctx) {
          if (!ctx.decision) return { pending: { kind: 'review', preview: '第一版', revision: 1 } }
          return { patch: { approved: ctx.decision.action === 'approve' } }
        }
      }
    ]
    const waiting = await manager.startRun({ projectId: 'p1', kind: 'post', state: {}, steps })
    assertEq(waiting.status, 'waiting', '等人工 → waiting')
    assertEq(waiting.pending?.kind, 'review', 'pending 判别联合可解析')
    assertEq(waiting.steps.length, 2, 'pending 那一步也要有行')
    assertEq(waiting.steps[1].status, 'ok', '返回 pending 的步骤本身是成功的（不是失败）')
    // 重启扫描：waiting 不该被收口成 failed
    const recovered = await manager.recoverOnStartup()
    const again = await manager.getRun(waiting.run_id)
    assertEq(again.status, 'waiting', '重启扫描不能误杀 waiting')
    assertEq(recovered.failed, 0, '没有 running 残留 → failed=0')
    // 同一条 run 后续用于 R4 的 resume
    globalThis.__waitingRun = waiting
    return `pending=${waiting.pending.kind}`
  })

  // ── R4：resume 类型校验（这是原项目最难过的一关：错配会静默走错分支） ──
  await r.check('R4', 'resume：答复类型与 pending 不一致 → VALIDATION_ERROR；一致 → 从该步继续到 done', async () => {
    const waiting = globalThis.__waitingRun
    const steps = [
      { name: 'draft', async run() { return { patch: { draft: '第一版' } } } },
      {
        name: 'review',
        async run(ctx) {
          if (!ctx.decision) return { pending: { kind: 'review', preview: '第一版', revision: 1 } }
          return { patch: { approved: ctx.decision.action === 'approve' } }
        }
      }
    ]
    let code = null
    try {
      await manager.resumeRun(waiting.run_id, { kind: 'select_topic', topic: 'x' }, steps)
    } catch (e) {
      code = e?.code ?? null
    }
    assertEq(code, 'VALIDATION_ERROR', '错配必须 VALIDATION_ERROR，不许静默继续')
    const stillWaiting = await manager.getRun(waiting.run_id)
    assertEq(stillWaiting.status, 'waiting', '错配后状态不变（没有被消耗）')
    const done = await manager.resumeRun(waiting.run_id, { kind: 'review', action: 'approve' }, steps)
    assertEq(done.status, 'done', '正确答复 → 跑到 done')
    assertEq(done.cursor.approved, true, '答复结果进了游标')
    assertEq(done.steps.filter((s) => s.seq === 0).length, 1, '已成功的首步没有被重跑出第二行')
    return `resumed=${done.status}`
  })

  // ── R5：重启收口——「死在半路」必须能识别（原项目缺的那一半） ──
  await r.check('R5', 'recoverOnStartup 只收口「本进程启动前」的行；残留 running 的 run+step 标 failed', async () => {
    // 显式给「很久以前」的时间戳：扫描按 processStartedAt 设栅栏，不能用 worker 的 Date.now()
    const old = 1
    await db.request('content_run.create', {
      data: {
        run_id: 'r-stuck',
        project_id: 'p1',
        kind: 'post',
        status: 'running',
        stage: 'draft',
        pending_json: null,
        cursor_json: '{}',
        schema_version: CONTENT_RUN_SCHEMA_VERSION,
        error_code: null,
        created_at: old,
        updated_at: old
      }
    })
    await db.request('content_run_step.create', {
      data: { run_id: 'r-stuck', seq: 0, name: 'draft', status: 'running', created_at: old }
    })
    // 同进程新起的记录：不能被自己收口（对抗审查 R2 的回归锁）
    const live = await manager.beginGeneration({ projectId: 'p1', kind: 'post', stage: 'generate', cursor: {} })
    assert(typeof live === 'string', '应先建一条本进程在跑的记录')

    const recovered = await manager.recoverOnStartup()
    assertEq(recovered.failed, 1, '只收拾那 1 条残留')
    const stuck = await manager.getRun('r-stuck')
    assertEq(stuck.status, 'failed', '无 pending 的 running → failed（不是永久 running）')
    assertEq(stuck.error_code, RUN_INTERRUPTED_CODE, '中断码沿用既有 STREAM_TRUNCATED')
    assertEq(stuck.steps[0].status, 'failed', '步骤也收口，页面不会永远挂「进行中」')
    assertEq((await manager.getRun(live)).status, 'running', '本进程正在跑的记录不得被误杀')

    // 收口后它是可重试的终态（不是永久 running）
    await manager.endGeneration(live, { ok: true, durationMs: 1 })
    return `failed=${recovered.failed} steps=${recovered.stepsFailed}（新记录未被误杀）`
  })

  // ── R6：取消幂等 + 观测型记录（生成主链路走这条，必须 fail-safe） ──
  await r.check('R6', 'cancel 幂等；beginGeneration/endGeneration 收敛 done/failed 且不抛错', async () => {
    const waitingSteps = [
      { name: 'review', async run() { return { pending: { kind: 'review', preview: 'p', revision: 1 } } } }
    ]
    const waiting = await manager.startRun({ projectId: 'p1', kind: 'post', state: {}, steps: waitingSteps })
    assertEq(await manager.cancelRun(waiting.run_id), true, '等人工状态可取消')
    assertEq(await manager.cancelRun(waiting.run_id), false, '已终态再取消 → false（幂等）')
    assertEq((await manager.getRun(waiting.run_id)).status, 'cancelled', '状态为 cancelled')

    const okRun = await manager.beginGeneration({
      projectId: 'p1',
      kind: 'post',
      stage: 'generate',
      cursor: { genTaskId: 'g1', platform: 'xiaohongshu' }
    })
    assert(typeof okRun === 'string', 'beginGeneration 返回 runId')
    await manager.endGeneration(okRun, { ok: true, durationMs: 1234 })
    const okView = await manager.getRun(okRun)
    assertEq(okView.status, 'done', '成功收敛 done')
    assertEq(okView.steps.length, 1, '落一条 generate 步骤')
    assertEq(okView.steps[0].duration_ms, 1234, '耗时落库')
    assertEq(okView.cursor.genTaskId, 'g1', '游标可用于重试')

    const badRun = await manager.beginGeneration({ projectId: 'p1', kind: 'post', stage: 'generate', cursor: {} })
    await manager.endGeneration(badRun, { ok: false, errorCode: 'OPENCLAW_TIMEOUT', durationMs: 9 })
    const badView = await manager.getRun(badRun)
    assertEq(badView.status, 'failed', '失败收敛 failed')
    assertEq(badView.error_code, 'OPENCLAW_TIMEOUT', '错误码按既有码透传（不新增码）')
    return `ok=${okView.status} bad=${badView.status}`
  })

  // ── R7：开关与边界（关掉就完全静默；域文件不 import electron） ──
  await r.check('R7', 'enabled=false 时零写入；contentRun.ts 不 import electron（只依赖 plugin-sdk）', async () => {
    const off = createContentRunManager({ db: { request: (m, p) => db.request(m, p) }, enabled: false, now })
    const before = await db.request('content_run.count', {})
    const runId = await off.beginGeneration({ projectId: 'p1', kind: 'post', stage: 'generate', cursor: {} })
    assertEq(runId, null, '关闭时 beginGeneration 返回 null')
    const after = await db.request('content_run.count', {})
    assertEq(after.count, before.count, '关闭时不写任何行')
    let disabled = null
    try {
      await off.startRun({ projectId: 'p1', kind: 'post', state: {}, steps: [{ name: 'x', async run() {} }] })
    } catch (e) {
      disabled = e?.code ?? null
    }
    assertEq(disabled, 'PLUGIN_OPERATION_FAILED', '关闭时显式多步编排报错（不静默）')

    const src = readFileSync(join(repoRoot, 'plugins', 'marketing', 'domain', 'contentRun.ts'), 'utf-8')
    assert(!/from\s+['"]electron['"]/.test(src), '域文件不得 import electron')
    assert(!/from\s+['"][^'"]*electron\/main\//.test(src), '域文件不得 import 宿主 main 模块（type-only 也不行）')
    return `count=${after.count}`
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('X', '脚本意外中断', async () => {
    throw e
  })
} finally {
  try {
    await manager?.endGeneration?.(null, { ok: true, durationMs: 0 })
  } catch {
    /* 忽略 */
  }
  try {
    await db.dispose?.()
  } catch {
    /* 关闭失败不影响结论 */
  }
  rmSync(dbPath, { force: true })
  rmSync(backupDir, { recursive: true, force: true })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-content-run.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
