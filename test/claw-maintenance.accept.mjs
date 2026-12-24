// test/claw-maintenance.accept.mjs —— 启动自愈验收：更新探针 + 退出码 78 的自动 doctor
//
// **打真实源码**：esbuild 把 electron/main/clawManager.ts 打成临时 ESM 在纯 Node 里 import
// （configManager 顶层 import electron，在该宿主边界打桩，见 test/fixtures/electron-stub.mjs）。
// 只替换「真实 spawn」这一步：用一个 EventEmitter 假进程冒充网关子进程，
// 这样探针关心的两件事——进程有没有退出、就绪探测有没有通过——都能被精确驱动。
//
// 覆盖点：
//   - probeStartup 三态：就绪→ok / 进程自行退出→refused(带 exitCode) / 两者皆无→inconclusive
//   - 只有 refused 才是「可据此回滚」的正面证据，inconclusive 绝不能触发回滚
//   - 探针期间退出码 78 **不**再触发自动 doctor（决策权归探针调用方）
//   - 非探针期间退出码 78 仍照常触发自动 doctor（守卫没有误伤自愈路径）
//
// 用法：node test/claw-maintenance.accept.mjs   （npm run accept:maintenance）

import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assert,
  assertDeepEq,
  assertEq,
  bundleEntry,
  printResult,
  Recorder,
  sleep,
  tmpDir,
  waitFor,
  writeJson
} from './_lib.mjs'

const suite = '启动自愈（更新探针 / 退出码 78）'
const rec = new Recorder(suite)

// ── bundle 真源码 ─────────────────────────────────────────────────────────────
// configManager 顶层 import { app, dialog } from 'electron' → 在该边界打桩；
// 它静态引入 adm-zip（内含 require('fs')），打进 ESM bundle 会炸 → 标 external
const clawPath = bundleEntry('electron/main/clawManager.ts', 'claw-maintenance-claw-manager.mjs', {
  alias: ['electron=./test/fixtures/electron-stub.mjs'],
  externals: ['adm-zip']
})
const { ClawManager, decideRollback } = await import(pathToFileURL(clawPath).href)
const probeMod = await import(
  pathToFileURL(bundleEntry('electron/main/claw/probe.ts', 'claw-maintenance-probe.mjs')).href
)

// ── 假网关进程 ───────────────────────────────────────────────────────────────

/** 冒充网关子进程：只要 EventEmitter 的 once/off/emit 与 stdout/stderr 空槽 */
class FakeProcess extends EventEmitter {
  constructor() {
    super()
    this.pid = 4242
    this.stdout = null
    this.stderr = null
  }
}

/**
 * 把 ClawManager.start() 换成「装一个假进程」。
 * 其余（_setupProcessEvents / 退出处理 / probeStartup）全是真源码。
 */
function installFakeStart(cm, { failWith = null } = {}) {
  const state = { proc: null, startCalls: 0 }
  cm.start = async function () {
    state.startCalls += 1
    // 冒充 start() 的前置失败（未配 API Key / 配置同步失败 / 找不到运行时…）
    if (failWith) return { success: false, error: failWith }
    if (this.process) return { success: false, error: 'OpenClaw 已在运行中' }
    const proc = new FakeProcess()
    state.proc = proc
    this.process = proc
    this._setupProcessEvents()
    return { success: true }
  }
  return state
}

/** 造一个不会真的跑 doctor / taskkill 的 ClawManager */
function makeClaw(opts = {}) {
  const cm = new ClawManager({ getDataDir: () => tmpDir })
  const doctor = { calls: 0 }
  cm._killGhostProcesses = async () => {}
  cm.runDoctorFix = async () => {
    doctor.calls += 1
    return { success: true, output: '' }
  }
  return { cm, doctor, fake: installFakeStart(cm, opts) }
}

// ── 1. 就绪 → ok ─────────────────────────────────────────────────────────────

await rec.check('probe-ready', '就绪探测通过 → ok，且不算 refused/inconclusive', async () => {
  const { cm, fake } = makeClaw()
  const r = await cm.probeStartup(async () => true, 5000, 10)
  assertEq(r.ok, true, 'ok')
  assertEq(r.refused, false, 'refused')
  assertEq(r.inconclusive, false, 'inconclusive')
  assertEq(fake.startCalls, 1, '探针应恰好拉起一次网关')
  return r.reason
})

// ── 2. 进程自行退出 → refused（唯一可据此回滚的正面证据）───────────────────────

await rec.check('probe-refused', '进程退 78 → refused 且带 exitCode / 迁移标记', async () => {
  const { cm, fake } = makeClaw()
  cm.maintenanceMarkerSeen = true // 冒充网关退出前打印过 schema 迁移提示
  setTimeout(() => fake.proc.emit('exit', 78, null), 50)
  const r = await cm.probeStartup(async () => false, 5000, 10)
  assertEq(r.refused, true, 'refused')
  assertEq(r.ok, false, 'ok')
  assertEq(r.inconclusive, false, 'inconclusive')
  assertEq(r.exitCode, 78, 'exitCode')
  assertEq(r.maintenanceRequired, true, 'maintenanceRequired')
  return r.reason
})

// ── 2a. maintenanceRequired 只标注「数据待迁移」，不改变 refused 语义 ─────────────
//
// 这个标记只影响文案与补救动作（重跑 doctor vs 重试更新），**不**参与回滚安全性判断
// —— 那只看数据有没有真被迁移过（见 env:update 的 rollbackSafe）。所以两种自退原因
// 都必须保持 refused=true，且只有 78 / 迁移提示才置位 maintenanceRequired。

await rec.check(
  'probe-maintenance-flag',
  '只有退出码 78 / 迁移提示才标 maintenanceRequired，其它自退不标',
  async () => {
    // 假进程由 start() 装上，且探针是在 start() 返回后才挂 exit 监听 —— 轮询等到
    // fake.proc 就绪再发退出，既不会早于 start()（空指针），也不会早于监听注册。
    // 定长 setTimeout 两边都堵不住（机器慢时 start() 还没跑完就发了）。
    const emitExitSoon = (fake, code) => {
      const t = setInterval(() => {
        if (!fake.proc) return
        clearInterval(t)
        fake.proc.emit('exit', code, null)
      }, 5)
    }

    const { cm: cm78, fake: f78 } = makeClaw()
    const { cm: cm1, fake: f1 } = makeClaw()
    emitExitSoon(f78, 78)
    emitExitSoon(f1, 1)

    const r78 = await cm78.probeStartup(async () => false, 3000, 10)
    const r1 = await cm1.probeStartup(async () => false, 3000, 10)

    assertEq(r78.refused, true, '78 仍应算 refused（自退是自退）')
    assertEq(r78.maintenanceRequired, true, '78 应标 maintenanceRequired')
    assertEq(r1.refused, true, '退 1 也算 refused')
    assertEq(r1.maintenanceRequired, false, '退 1 且无迁移提示，不应标 maintenanceRequired')
    return `78→maint=${r78.maintenanceRequired}；1→maint=${r1.maintenanceRequired}`
  }
)

// ── 2b. start() 前置失败 → inconclusive（用户配置问题不该导致回滚）──────────────

await rec.check(
  'probe-prespawn-failure',
  'start() 前置失败（如未配 API Key）→ inconclusive，绝不回滚',
  async () => {
    const { cm } = makeClaw({ failWith: '火山方舟 API Key 未配置' })
    const r = await cm.probeStartup(async () => false, 3000, 10)
    assertEq(r.refused, false, 'refused —— 没配 API Key 与新版本好坏无关，不能据此回滚')
    assertEq(r.inconclusive, true, 'inconclusive')
    assertEq(r.ok, false, 'ok')
    return r.reason
  }
)

// ── 3. 既不退出也不就绪 → inconclusive（证据不足，绝不能回滚）──────────────────

await rec.check('probe-inconclusive', '未退出也未就绪 → inconclusive，不误判为起不来', async () => {
  const { cm } = makeClaw()
  const r = await cm.probeStartup(async () => false, 150, 10)
  assertEq(r.inconclusive, true, 'inconclusive')
  assertEq(r.refused, false, 'refused —— 进程还在跑，不能据此回滚')
  assertEq(r.ok, false, 'ok')
  return r.reason
})

// ── 4. 探针期间退出码 78 不触发自动 doctor ────────────────────────────────────

await rec.check('probe-suppresses-autofix', '探针期间退 78 → 不触发自动 doctor（决策权归调用方）', async () => {
  const { cm, doctor, fake } = makeClaw()
  setTimeout(() => fake.proc.emit('exit', 78, null), 50)
  const r = await cm.probeStartup(async () => false, 3000, 10)
  await sleep(120) // 留足窗口，若守卫失效这里就会被 doctor 调用
  assertEq(r.refused, true, 'refused')
  assertEq(doctor.calls, 0, '探针期间不得自动跑 doctor')
  return `probe=${r.reason}，doctor 调用 ${doctor.calls} 次`
})

// ── 5. 非探针期间退出码 78 仍照常自愈（守卫没有误伤）──────────────────────────

await rec.check('autofix-still-works', '非探针期间退 78 → 仍自动 doctor 并重启', async () => {
  const { cm, doctor, fake } = makeClaw()
  await cm.start()
  fake.proc.emit('exit', 78, null)
  await sleep(150)
  assertEq(doctor.calls, 1, '应触发一次自动 doctor')
  assertEq(fake.startCalls, 2, 'doctor 后应重启一次网关')
  return `doctor ${doctor.calls} 次，start ${fake.startCalls} 次`
})

// ── 6. 探针结束后自愈恢复（守卫是作用域内生效，不是一次性关掉）─────────────────

await rec.check('probe-guard-scoped', '探针结束后退出码 78 恢复触发自愈', async () => {
  const { cm, doctor, fake } = makeClaw()
  setTimeout(() => fake.proc.emit('exit', 78, null), 50)
  await cm.probeStartup(async () => false, 3000, 10)
  await sleep(120)
  assertEq(doctor.calls, 0, '探针期间不应触发')
  // 探针已结束，此后再退 78 应恢复自愈
  cm.process = new FakeProcess()
  cm._setupProcessEvents()
  cm.process.emit('exit', 78, null)
  await sleep(150)
  assertEq(doctor.calls, 1, '探针结束后应恢复自动 doctor')
  return `doctor ${doctor.calls} 次`
})

// ── 7. schema 版本探测：回滚安全性的唯一判据 ──────────────────────────────────
//
// 回滚快照里没有数据库，所以「doctor 有没有动过数据」必须靠读库头来判断。
// 这里造真文件（SQLite 头 offset 60 的 4 字节大端 = user_version），验证能读出来；
// 并覆盖「半迁移」——state 升了、agent 没升，正是 dev 环境那次事故的形态。

await rec.check(
  'schema-version-read',
  '读 SQLite 头 offset 60 得到 user_version，缺失库读作 null 而不抛',
  async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
    const os = await import('node:os')

    const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-schema-'))
    const root = join(sandbox, 'config', '.openclaw')
    const writeDb = (rel, version) => {
      const p = join(root, rel)
      mkdirSync(dirname(p), { recursive: true })
      const buf = Buffer.alloc(100)
      buf.writeUInt32BE(version, 60) // 文件头 offset 60 = PRAGMA user_version
      writeFileSync(p, buf)
    }
    writeDb(join('state', 'openclaw.sqlite'), 19)
    writeDb(join('agents', 'main', 'agent', 'openclaw-agent.sqlite'), 19)

    const cm = new ClawManager({ getDataDir: () => sandbox })
    const got = (await cm.readSchemaVersions())
      .map((v) => `${v.file}=${v.version}`)
      .sort()
    assertDeepEq(
      got,
      ['agents/main/agent/openclaw-agent.sqlite=19', 'state/openclaw.sqlite=19'],
      '应读到 state 与 agent 两个库的版本'
    )

    // 目录整体缺失时不能抛：返回 null，调用方按「未知」处理
    const empty = new ClawManager({ getDataDir: () => join(sandbox, 'nope') })
    const none = await empty.readSchemaVersions()
    assertEq(none.length, 1, 'agents 目录不存在时只剩 state 一项')
    assertEq(none[0].version, null, '读不到应为 null（绝不能当成「没变」）')
    return got.join('，')
  }
)

// ── 8. doctor 自己保证状态库独占（缺陷 3：更新流程没清残留网关）─────────────────
//
// 事故链：stop() 只杀直接子进程 → 网关派生的 worker 活着占住 agent 库 →
// doctor 报「An agent database is in use」半途而废 → 留下半迁移状态。
// 现在清理封进 runDoctorFix，且命中争用提示再清一次重试。

/** 造一个 runDoctorFix 能跑起来的沙箱（要求 node 与 clawJs 都存在） */
async function makeDoctorSandbox() {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-doctor-'))
  const clawJs = join(sandbox, 'openclaw', 'node_modules', 'openclaw', 'dist', 'index.js')
  mkdirSync(dirname(clawJs), { recursive: true })
  writeFileSync(clawJs, '')
  return sandbox
}

await rec.check(
  'doctor-cleanup-before-run',
  'doctor 前先清残留网关；命中状态库争用时清理后重试一次',
  async () => {
    const sandbox = await makeDoctorSandbox()
    const cm = new ClawManager({
      getDataDir: () => sandbox,
      getNodePath: () => process.execPath
    })
    let cleans = 0
    // runDoctorFix 在维护锁内直接调用无锁实现（_prepareForDoctorUnlocked），
    // 公开的 prepareForDoctor 只给更新链路用，桩错位置会永远数到 0。
    cm._prepareForDoctorUnlocked = async () => {
      cleans += 1
    }
    const cleansAtCall = []
    cm._runDoctorOnce = async () => {
      cleansAtCall.push(cleans)
      if (cleansAtCall.length === 1) {
        return {
          success: false,
          output:
            'Doctor could not enter maintenance. An agent database is in use. ' +
            'Stop other OpenClaw processes using this state, then retry the update.',
          error: 'doctor 退出码 1'
        }
      }
      return { success: true, output: 'ok' }
    }

    const r = await cm.runDoctorFix()
    assertEq(r.success, true, '清理重试后应成功')
    assertEq(cleansAtCall.length, 2, '争用应恰好重试一次')
    assertEq(cleansAtCall[0], 1, '第一次 doctor 前必须先清理')
    assertEq(cleansAtCall[1], 2, '重试前必须再清理一次')
    return `doctor ${cleansAtCall.length} 次，清理 ${cleans} 次`
  }
)

await rec.check(
  'doctor-no-retry-on-other-failure',
  'doctor 因非争用原因失败 → 不重试（避免白等一轮 20 分钟）',
  async () => {
    const sandbox = await makeDoctorSandbox()
    const cm = new ClawManager({
      getDataDir: () => sandbox,
      getNodePath: () => process.execPath
    })
    cm.prepareForDoctor = async () => {}
    let calls = 0
    cm._runDoctorOnce = async () => {
      calls += 1
      return { success: false, output: 'plugin whitelist expired', error: 'doctor 退出码 1' }
    }
    const r = await cm.runDoctorFix()
    assertEq(r.success, false, '失败')
    assertEq(calls, 1, '非争用失败不应重试')
    return `doctor ${calls} 次`
  }
)

await rec.check(
  'doctor-single-flight',
  '并发两次 runDoctorFix → 只执行一次迁移，两边复用同一结果（杜绝双 doctor 并发改库）',
  async () => {
    const sandbox = await makeDoctorSandbox()
    const cm = new ClawManager({
      getDataDir: () => sandbox,
      getNodePath: () => process.execPath
    })
    cm.prepareForDoctor = async () => {}
    let calls = 0
    cm._runDoctorOnce = async () => {
      calls += 1
      await sleep(50)
      return { success: true, output: 'ok' }
    }
    const [r1, r2] = await Promise.all([cm.runDoctorFix(), cm.runDoctorFix()])
    assertEq(calls, 1, '同一时刻只允许一个 doctor 落库')
    assertEq(r1.success, true, '调用方 1 拿到结果')
    assertEq(r2.success, true, '调用方 2 复用同一结果')
    // 上一轮结束后再调用应能重新执行（单飞是作用域内归并，不是永久闩锁）
    await cm.runDoctorFix()
    assertEq(calls, 2, '上一轮结束后应允许新一轮 doctor')
    return `并发归并：_runDoctorOnce 共 ${calls} 次`
  }
)

// ── 8b. 退出事件按进程身份归属（缺陷：双启动竞态把成功实例的句柄清成「已停止」）──

await rec.check(
  'exit-event-process-identity',
  '旧实例退出不清空当前实例句柄、不触发自愈；当前实例退出才更新状态并自愈',
  async () => {
    const { cm, doctor, fake } = makeClaw()

    // 模拟竞态：先 spawn 的实例 A，句柄被后 spawn 的实例 B 覆盖（旧代码会发生）
    const procA = new FakeProcess()
    cm.process = procA
    cm._setupProcessEvents(procA)
    const procB = new FakeProcess()
    cm.process = procB
    cm._setupProcessEvents(procB)

    // 旧实例 A 退出（比如它发现状态目录被占而退 78）：
    // 绝不能清掉 B 的句柄，也不能替 B 触发一轮 doctor
    procA.emit('exit', 78, null)
    await sleep(120)
    assertEq(cm.process, procB, '旧实例退出不得清空当前实例句柄')
    assertEq(doctor.calls, 0, '旧实例的退出码 78 不得触发自愈')

    // 当前实例 B 自己退 78：照常自愈
    procB.emit('exit', 78, null)
    await sleep(150)
    assert(!!cm.process && cm.process !== procB, '当前实例退出后应经 doctor 重启出新实例')
    assertEq(doctor.calls, 1, '当前实例退 78 应触发一次 doctor')
    assertEq(fake.startCalls, 1, 'doctor 后应重启一次')
    return `doctor ${doctor.calls} 次，句柄归属正确`
  }
)

// ── 8c. start() 并发归并（缺陷：检查与 spawn 之间的 await 窗口被双重进入）──────

await rec.check(
  'start-merge-concurrent',
  '并发调用 start() 只真正 spawn 一次，所有调用方拿到同一次启动结果',
  async () => {
    const cm = new ClawManager({ getDataDir: () => tmpDir })
    let spawns = 0
    cm._spawnGateway = async function () {
      spawns += 1
      await sleep(60) // 模拟 ghost 清理 / 配置同步 / 写 checkpoint 的 await 窗口
      this.process = new FakeProcess()
      return { success: true }
    }
    const results = await Promise.all([cm.start(), cm.start(), cm.start()])
    assertEq(spawns, 1, '并发启动必须归并到一次 spawn')
    assertEq(results.filter((r) => r.success).length, 3, '三个调用方都拿到成功结果')

    // 启动落定后再调用：进程已在跑，返回「已在运行中」而不是再 spawn
    const again = await cm.start()
    assertEq(again.success, false, '已在运行应返回冲突提示')
    assertEq(spawns, 1, '不能再 spawn 第二个网关')
    return `3 路并发仅 spawn ${spawns} 次`
  }
)

// ── 9. 回滚决策：这条判断出过一次把环境焊死的错，逐格盖住 ──────────────────────
//
// 事故：最初只拿「本次 doctor 有没有改 schema」当判据。环境若已被上一次失败迁到
// 一半（state 库升到 19、旧二进制只支持 17），再跑一次因「这次没变化」被判成安全，
// 回滚后新旧都起不来，且备份已被消费 —— 应用再也救不回来。
// 回滚还是单向的（会先删掉新版本 node_modules），所以每一格都必须偏保守。

/** 造一个探针结果，只指定关心的字段 */
const probe = (over = {}) => ({
  ok: false,
  refused: false,
  inconclusive: false,
  maintenanceRequired: false,
  reason: '测试用',
  ...over
})

await rec.check('rollback-ok', '新版本已就绪 → 不回滚', async () => {
  const d = decideRollback(probe({ ok: true }), false)
  assertEq(d.rollback, false, '就绪不该回滚')
  return d.reason
})

await rec.check(
  'rollback-genuinely-broken',
  '进程自退 + 数据未被动过 → 回滚（这是回滚唯一该生效的场景）',
  async () => {
    const d = decideRollback(probe({ refused: true, exitCode: 1 }), false)
    assertEq(d.rollback, true, '新版本确实坏了，应回滚')
    return d.reason
  }
)

await rec.check('rollback-data-migrated', '本次更新迁移过数据 → 不回滚', async () => {
  const d = decideRollback(probe({ refused: true, exitCode: 1 }), true)
  assertEq(d.rollback, false, '数据已迁移，旧版本读不了，不能回滚')
  return d.reason
})

await rec.check(
  'rollback-maintenance-required',
  '数据待迁移（78/迁移提示）→ 不回滚，哪怕本次没检测到 schema 变化',
  async () => {
    // 正是 dev 环境那次事故的形态：state 库在**上一次**失败里就被升到 19，
    // 所以这一次 doctor 再失败也不会带来变化 —— dataMigrated 会是 false，
    // 只有 maintenanceRequired 能挡住回滚。
    const d = decideRollback(probe({ refused: true, exitCode: 78, maintenanceRequired: true }), false)
    assertEq(d.rollback, false, '数据待迁移时回滚可能焊死环境，必须挡住')
    return d.reason
  }
)

await rec.check(
  'rollback-no-evidence',
  '证据不足（未自退 / 启动没发起）→ 不回滚',
  async () => {
    assertEq(decideRollback(probe({ inconclusive: true }), false).rollback, false, 'inconclusive 不回滚')
    assertEq(decideRollback(probe({}), false).rollback, false, '既没自退也没就绪，不回滚')
    return '两种证据不足情形都不回滚'
  }
)

// ── 10. 残留网关清理：按命令行精确命中，不误杀无关 node ───────────────────────
//
// 这一条**真的起 node 进程**：真实网关是 node.exe，用户机器上同时还跑着别的 node，
// 所以「只杀本数据目录的 openclaw 入口」这条判据必须用真进程验，假进程验不出来。

await rec.check(
  'ghost-node-cleanup',
  '残留网关按命令行精确清理，且不误杀无关 node 进程',
  async () => {
    if (process.platform !== 'win32') return '非 win32，跳过'

    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { spawn } = await import('node:child_process')
    const os = await import('node:os')

    const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-ghost-'))
    const dataDir = join(sandbox, 'data')
    const clawJs = join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'dist', 'index.js')
    const decoyJs = join(sandbox, 'unrelated', 'index.js')
    mkdirSync(join(clawJs, '..'), { recursive: true })
    mkdirSync(join(decoyJs, '..'), { recursive: true })
    const stayAlive = 'setInterval(() => {}, 1000)\n'
    writeFileSync(clawJs, stayAlive)
    writeFileSync(decoyJs, stayAlive)

    const ghost = spawn(process.execPath, [clawJs, 'gateway', '--port', '0'], { stdio: 'ignore' })
    const innocent = spawn(process.execPath, [decoyJs], { stdio: 'ignore' })
    await sleep(500)

    const cm = new ClawManager({ getDataDir: () => dataDir })
    // 别真去 taskkill /im bun.exe、openclaw.exe —— 用户机器上可能真有
    cm._killByImageName = async () => {}
    await cm._killGhostProcesses(dataDir)
    await sleep(800)

    const ghostDead = ghost.exitCode !== null || ghost.signalCode !== null
    const innocentAlive = innocent.exitCode === null && innocent.signalCode === null

    innocent.kill('SIGKILL')
    rmSync(sandbox, { recursive: true, force: true })

    assert(ghostDead, `本数据目录的网关进程应被清理（exitCode=${ghost.exitCode}）`)
    assert(innocentAlive, '命令行不含本数据目录 openclaw 入口的 node 进程不得被误杀')
    return `ghost(pid ${ghost.pid}) 已清理；无关 node(pid ${innocent.pid}) 存活`
  }
)

// ── 插件隔离副本清理（tmp/plugin-captures） ────────────────────────────────────
await rec.check(
  'plugin-captures-cleanup',
  '插件隔离副本：只清 UUID/上轮 .stale- 残留，不碰其它目录；维护在途必须跳过',
  async () => {
    // 清理按设计只在 Windows 执行（幽灵进程清理在其它平台是空操作，无法保证「无 openclaw 进程」）
    if (process.platform !== 'win32') return '非 Windows：清理按设计跳过'
    const {
      existsSync,
      mkdirSync,
      mkdtempSync,
      rmSync,
      readFileSync,
      readdirSync,
      renameSync,
      utimesSync
    } = await import('node:fs')
    const { execFileSync } = await import('node:child_process')
    const os = await import('node:os')

    const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-captures-'))
    const capturesDir = join(sandbox, 'config', '.openclaw', 'tmp', 'plugin-captures')
    mkdirSync(capturesDir, { recursive: true })
    const uuidA = '11111111-1111-1111-1111-111111111111'
    const uuidB = '22222222-2222-2222-2222-222222222222'
    const uuidC = '33333333-3333-3333-3333-333333333333'
    /** 清理有 10 分钟活跃护栏：测试目录必须把 mtime 改老，才代表「历史残留」。 */
    const makeOld = (p) => {
      const old = new Date(Date.now() - 60 * 60 * 1000)
      utimesSync(p, old, old)
    }
    /** 目录是否仍存在：用 readdir 判断父目录成员（悬空 junction 会让 existsSync 误判）。 */
    const existsInDir = (dir, name) => {
      try {
        return readdirSync(dir).includes(name)
      } catch {
        return false
      }
    }
    /**
     * 生产格式 junction：OpenClaw 生成的替身名是 `\??\Global\<abs>`，不是普通 junction。
     * 这种链接 fs.rm 会 EISDIR（目标在）或假成功（目标悬空），必须 rmdir 才能摘。
     */
    const makeGlobalJunction = (linkPath, targetAbs) => {
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, '\\\\?\\Global\\' + targetAbs], {
        stdio: 'ignore'
      })
    }
    /** 造一棵含生产格式 junction 的捕获目录树；target 必须已存在才建链。 */
    const buildGlobalJunctionTree = (root, targetRoot = root) => {
      const target = join(
        targetRoot,
        'captures',
        'openclaw-plugin-build-CTaHQf',
        'package-1',
        'node_modules',
        '@larksuiteoapi',
        'node-sdk'
      )
      const linkDir = join(
        root,
        'captures',
        'openclaw-plugin-build-CTaHQf',
        'package-0',
        'node_modules',
        '@openclaw',
        'feishu',
        'node_modules',
        '@larksuiteoapi'
      )
      mkdirSync(target, { recursive: true })
      mkdirSync(linkDir, { recursive: true })
      makeGlobalJunction(join(linkDir, 'node-sdk'), target)
      return { target, link: join(linkDir, 'node-sdk') }
    }

    mkdirSync(join(capturesDir, uuidA))
    mkdirSync(join(capturesDir, `.stale-${uuidB}`))
    mkdirSync(join(capturesDir, 'keep-me'))
    makeOld(join(capturesDir, uuidA))
    makeOld(join(capturesDir, `.stale-${uuidB}`))

    const cm = new ClawManager({ getDataDir: () => sandbox, getNodePath: () => process.execPath })
    await cm._cleanStalePluginCaptures(sandbox)
    assert(!existsInDir(capturesDir, uuidA), 'UUID 形态的残留副本应被清理')
    assert(!existsInDir(capturesDir, `.stale-${uuidB}`), '上一轮改名残留应被清理')
    assert(existsInDir(capturesDir, 'keep-me'), '非 UUID 目录一律不碰')

    // ── 生产格式 junction（目标存在）：先 rm(EISDIR) → rmdir 回退 → rename → rm ──
    let junctionSupported = true
    let junctionError = ''
    const uuidD = '44444444-4444-4444-4444-444444444444'
    try {
      buildGlobalJunctionTree(join(capturesDir, uuidD))
      makeOld(join(capturesDir, uuidD))
    } catch (e) {
      junctionSupported = false
      junctionError = (e && e.message) || String(e)
    }
    // 不能静默跳过：junction 是本 check 的被测对象，mklink 失败时若整段跳过，
    // 这里会绿着返回「均能清掉」——历史上正是这样把悬空清理从未验证过
    // （2026-11-10 对抗审查实测）。Windows 上 mklink /J 不需要管理员权限，
    // 失败只可能是环境异常，直接红比假绿安全。
    assert(
      junctionSupported,
      `本机 Windows 应支持 mklink /J（失败原因：${junctionError}）；跳过会掩盖 junction 清理回归`
    )
    if (junctionSupported) {
      const startedAt = Date.now()
      await cm._cleanStalePluginCaptures(sandbox)
      const elapsed = Date.now() - startedAt
      assert(!existsInDir(capturesDir, uuidD), '含生产 junction 的 UUID 副本应被清理')
      assert(elapsed < 8000, `含生产 junction 的副本清理不得卡死（实测 ${elapsed}ms）`)

      // ── 旧代码卡死时留下的 `.stale-`：内部是**悬空**的 `\??\Global\` junction ──
      // 这正是用户现场最可能的残留形态（旧实现先 rename，rename 后目标路径失效）。
      const uuidE = '55555555-5555-5555-5555-555555555555'
      const treeE = join(capturesDir, uuidE)
      const built = buildGlobalJunctionTree(treeE)
      renameSync(treeE, join(capturesDir, `.stale-${uuidE}`))
      const staleLink = built.link.replace(treeE, join(capturesDir, `.stale-${uuidE}`))
      // 原断言错在哪（2026-11-10 对抗审查）：rename 后 junction 存的是
      // `\??\Global\<旧绝对路径>`，所以悬空的是**原目标路径**；此前断言的是
      // 「按新树算出的目标路径」，而目标目录随整棵树一起 rename 到新位置、
      // 必然存在 —— 该断言在任何 junction 可用的机器上结构性必红，且使后续
      // 「悬空 junction 的 .stale- 副本能否清掉」从未真正执行。
      assert(!existsSync(built.target), '测试前提：rename 后 junction 原目标应悬空')
      // 直接证明「junction 解析失败」而不只证明旧目标路径不存在：若未来
      // `\\?\Global\` 语义变化（链接改存相对路径），单看旧目标会假绿。
      assert(!existsSync(staleLink), '测试前提：悬空 junction 解析应失败（existsSync 为 false）')
      assert(
        existsInDir(join(staleLink, '..'), 'node-sdk'),
        '测试前提：悬空 junction 本体仍在（existsSync 会误判）'
      )
      makeOld(join(capturesDir, `.stale-${uuidE}`))
      const startedAt2 = Date.now()
      await cm._cleanStalePluginCaptures(sandbox)
      const elapsed2 = Date.now() - startedAt2
      assert(
        !existsInDir(capturesDir, `.stale-${uuidE}`),
        '悬空生产 junction 的 .stale- 副本必须能清掉（否则每次启动白等超时）'
      )
      assert(elapsed2 < 8000, `.stale- 悬空 junction 清理不得卡死（实测 ${elapsed2}ms）`)
    }

    // 活跃保护：10 分钟内动过的副本不能被清（避免摘掉正在 install 的 capture 链接）
    const uuidFresh = '66666666-6666-6666-6666-666666666666'
    mkdirSync(join(capturesDir, uuidFresh))
    await cm._cleanStalePluginCaptures(sandbox)
    assert(existsInDir(capturesDir, uuidFresh), '10 分钟内仍有改动的副本应视为可能在用，跳过')

    // 维护任务在途（doctor / config patch / 更新）：一个都不删
    mkdirSync(join(capturesDir, uuidC))
    makeOld(join(capturesDir, uuidC))
    cm.maintenanceActive = true
    await cm._cleanStalePluginCaptures(sandbox)
    assert(existsInDir(capturesDir, uuidC), '维护在途必须跳过清理')
    cm.maintenanceActive = false
    await cm._cleanStalePluginCaptures(sandbox)
    assert(!existsInDir(capturesDir, uuidC), '维护结束后恢复清理')

    // 启动链必须有超时兜底：清理再卡也不能把 preparing 阶段挂死
    const clawSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'clawManager.ts'), 'utf-8')
    assert(
      /_withTimeout\(\s*\r?\n?\s*this\._cleanStalePluginCaptures/.test(clawSrc),
      '启动链必须给 _cleanStalePluginCaptures 加超时（防 fs.rm 永久 pending 挂死启动）'
    )
    assert(
      /this\._withTimeoutValue\(\s*\r?\n?\s*this\._markStartupMigrationsComplete/.test(clawSrc),
      '启动迁移 checkpoint 也必须带超时（状态库被锁时同样会卡 preparing）'
    )

    rmSync(sandbox, { recursive: true, force: true })
    return '生产格式/悬空 junction 均能清掉、活跃副本跳过、维护中跳过、启动链超时兜底'
  }
)

// ── webhook 迁移标记兜底（2026-10 启动慢专项）────────────────────────────────
// 背景：OpenClaw 只在迁移「无 warning」时记录 meta.migrations.webhookListeners；
// 插件 doctor 契约在 Windows 上加载失败（符号链接权限/文件占用）会让它每次启动重跑
// 该迁移（实测 185s）。应用侧按官方「外部管理配置」口径兜底补齐标记——
// 但有 legacyWebhook 端点时必须交回官方迁移（官方要求「补端点 + 补标记」双管齐下）。

const markerPath = bundleEntry(
  'electron/main/openclawWebhookMarker.ts',
  'claw-maintenance-webhook-marker.mjs'
)
const marker = await import(pathToFileURL(markerPath).href)

await rec.check('marker-pure', 'webhook 标记：缺失→补齐、保留既有迁移键、幂等', async () => {
  const cfg = {
    gateway: { mode: 'local' },
    meta: { migrations: { modelPolicyAllowlist: true } }
  }
  assertEq(marker.hasWebhookMigrationMarker(cfg), false, '初始无标记')
  const r = marker.applyWebhookMigrationMarker(cfg)
  assertEq(r.changed, true, '缺失时应补齐')
  assertEq(marker.hasWebhookMigrationMarker(cfg), true, '补齐后标记为 true')
  assertEq(cfg.meta.migrations.modelPolicyAllowlist, true, '不得动其它迁移键')
  assertEq(cfg.meta.lastTouchedVersion, undefined, '不得新增无关 meta 键')
  const again = marker.applyWebhookMigrationMarker(cfg)
  assertEq(again.changed, false, '幂等：已带标记不再改')
  return '缺失补齐、保留既有键、幂等'
})

await rec.check('marker-legacy', 'webhook 标记：检测到 legacyWebhook 时交回官方迁移，不补标记', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'umi-marker-legacy-'))
  const file = join(dir, 'openclaw.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      channels: {
        feishu: { accounts: { main: { appId: 'x', legacyWebhook: { url: 'https://example.com/cb' } } } }
      }
    })
  )
  const r = await marker.ensureWebhookMigrationMarkerFile(file)
  assertEq(r.changed, false, '有 legacyWebhook 时不得补标记')
  assertDeepEq(r.skippedLegacyChannels, ['feishu'], '应指出命中的历史渠道')
  const after = JSON.parse(fs.readFileSync(file, 'utf-8'))
  assertEq(marker.hasWebhookMigrationMarker(after), false, '文件里也不应有标记')
  fs.rmSync(dir, { recursive: true, force: true })
  return 'legacy 渠道被识别、标记不写入'
})

await rec.check('marker-file', 'webhook 标记落盘：备份命名/原子写/保留 CRLF+BOM/幂等/坏文件保护', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'umi-marker-'))
  const file = join(dir, 'openclaw.json')
  // 真实 openclaw.json 是 CRLF；带 BOM 验证风格保留
  const original = '\uFEFF' + JSON.stringify(
    { gateway: { mode: 'local' }, meta: { migrations: { utilityModelSeparation: true } } },
    null,
    2
  ).replace(/\n/g, '\r\n') + '\r\n'
  fs.writeFileSync(file, original)

  const r1 = await marker.ensureWebhookMigrationMarkerFile(file, {
    now: () => Date.UTC(2026, 9, 31, 4, 0, 9)
  })
  assertEq(r1.changed, true, '应写入标记')
  assert(r1.backupPath, '备份路径必须返回')
  assert(/\.webhook-marker-bak\.\d{14}$/.test(r1.backupPath), `备份名应为 14 位时间戳，实际 ${r1.backupPath}`)
  assert(fs.existsSync(r1.backupPath), '备份文件必须存在')
  const backupCfg = JSON.parse(fs.readFileSync(r1.backupPath, 'utf-8').replace(/^\uFEFF/, ''))
  assertEq(marker.hasWebhookMigrationMarker(backupCfg), false, '备份必须是改动前内容')

  const writtenRaw = fs.readFileSync(file, 'utf-8')
  const written = JSON.parse(writtenRaw.replace(/^\uFEFF/, ''))
  assertEq(marker.hasWebhookMigrationMarker(written), true, '落盘后标记为 true')
  assertEq(written.meta.migrations.utilityModelSeparation, true, '既有迁移键保留')
  assert(writtenRaw.startsWith('\uFEFF'), '应保留原文件 BOM')
  assert(writtenRaw.includes('\r\n'), '应保留原文件 CRLF 换行')
  assert(!fs.readdirSync(dir).some((n) => n.includes('.webhook-marker-tmp-')), '不得残留 tmp 文件')

  const r2 = await marker.ensureWebhookMigrationMarkerFile(file)
  assertEq(r2.changed, false, '第二次调用不再写')

  const bad = join(dir, 'bad.json')
  fs.writeFileSync(bad, '{ not json')
  const r3 = await marker.ensureWebhookMigrationMarkerFile(bad)
  assertEq(r3.changed, false, '坏 JSON 不动作')
  assert(String(r3.error || '').includes('JSON'), '坏文件应返回可读原因')
  assertEq(fs.readFileSync(bad, 'utf-8'), '{ not json', '坏文件保持原样')
  fs.rmSync(dir, { recursive: true, force: true })
  return '备份命名/CRLF+BOM/原子写无残留/幂等/坏文件保护'
})

await rec.check('marker-wiring', '接线：config 同步之后、spawn 之前补齐标记；两处首文件骨架都带标记', async () => {
  const { readFileSync } = await import('node:fs')
  const clawSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'clawManager.ts'), 'utf-8')
  const cfgSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'configManager.ts'), 'utf-8')
  const dlSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'downloadManager.ts'), 'utf-8')
  const iSync = clawSrc.indexOf('syncOpenClawConfig()')
  const iMarker = clawSrc.indexOf('ensureWebhookMigrationMarker()')
  const iSpawn = clawSrc.indexOf('spawn(nodePath')
  assert(iSync > 0, '应能在源码里找到启动前的 openclaw.json 同步')
  assert(iMarker > iSync, '标记补齐必须在 openclaw.json 同步之后（否则会被 patch 覆盖）')
  assert(iSpawn > iMarker, '标记补齐必须在 spawn 网关之前')
  assert(cfgSrc.includes('runSerializedOpenClawConfigWrite'), '标记写入必须走官方写入串行队列')
  assert(cfgSrc.includes('applyWebhookMigrationMarker'), 'configManager 首文件骨架也要带标记')
  assert(dlSrc.includes('applyWebhookMigrationMarker'), 'downloadManager 首文件骨架也要带标记（同口径红线）')
  assert(
    cfgSrc.includes('findLegacyWebhookChannels') && dlSrc.includes('findLegacyWebhookChannels'),
    '两处骨架都必须先检查 legacyWebhook'
  )
  return '顺序、串行队列、两处首文件骨架接线正确'
})

// ── 启动耗时统计 / 保留网关（2026-10-31）───────────────────────────────────────
const statsPath = bundleEntry('electron/main/startupStats.ts', 'claw-startup-stats.mjs')
const stats = await import(pathToFileURL(statsPath).href)

await rec.check('stats-pure', '启动耗时统计：追加/上限/中位数/估算/序列化回读', async () => {
  assertDeepEq(stats.appendStartupDuration([1000, 2000], 3000), [1000, 2000, 3000])
  assertDeepEq(
    stats.appendStartupDuration([1, 2, 3, 4, 5], 6),
    [2, 3, 4, 5, 6],
    '只保留最近 5 次'
  )
  assertEq(stats.appendStartupDuration([], -1).length, 0, '非法耗时不入样本')
  assertEq(stats.medianOf([], undefined), undefined)
  assertEq(stats.medianOf([100, 300, 200]), 200, '奇数中位数')
  assertEq(stats.medianOf([100, 200]), 150, '偶数中位数取均值')
  assertEq(stats.estimateStartupMs([1000, 2000, 3000, 4000]), 3000, '取最近 3 次中位数')
  assertEq(stats.estimateStartupMs([648404, 325047]), 325047, '样本不足 3 次时用最近一次（避免异常值带偏 ETA）')
  assertEq(stats.estimateStartupMs([]), undefined)
  const roundTrip = stats.parseStartupStats(stats.serializeStartupStats([1234, 5678]))
  assertDeepEq(roundTrip, [1234, 5678], '序列化/回读一致')
  assertDeepEq(stats.parseStartupStats('not-json'), [], '坏文件按空处理')
  return '追加/上限/中位数/估算/回读/坏文件'
})

await rec.check('keep-gateway', '保留网关：复用健康的后台网关 + 退出时按设置保留/停止', async () => {
  const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-keep-gw-'))
  const runtimeDir = join(sandbox, 'cache')
  mkdirSync(runtimeDir, { recursive: true })
  const runtimeFile = join(runtimeDir, 'gateway-runtime.json')
  const fakeAcpHomeEnv = {
    DSH_HOME: 'C:/fake-dsh',
    CODEX_HOME: 'C:/fake-codex',
    CLAUDE_CONFIG_DIR: 'C:/fake-claude',
    QODER_CONFIG_DIR: 'C:/fake-qoder',
    QODERCN_CONFIG_DIR: 'C:/fake-qoder-cn',
    TRAE_HOME: 'C:/fake-trae'
  }
  writeFileSync(
    runtimeFile,
    JSON.stringify({ version: 1, pid: 4321, port: 3213, startedAt: Date.now(), detached: true, logFile: join(sandbox, 'gw.log'), dshHome: 'C:/fake-dsh', nodeIntegrity: 'medium', acpHomeEnv: fakeAcpHomeEnv })
  )
  const makeCm = (keep) => {
    const instance = new ClawManager({
      getDataDir: () => sandbox,
      getNodePath: () => process.execPath,
      getConfig: () => ({ port: 3213, keepGatewayOnQuit: keep })
    })
    instance._readAcpHomeEnv = () => fakeAcpHomeEnv
    // 与 fixture 的 dshHome='C:/fake-dsh' 对齐：否则未显式打桩 _readDshHome 的用例会永远先命中 dshMismatch，
    // 把 acpHomeMismatch / nodeIntegrity 分支全遮蔽成假绿（审查 F1/F2 实测变异存活）
    instance._readDshHome = () => 'C:/fake-dsh'
    return instance
  }

  // 1) 复用：健康 + 进程存活 → 直接 running/ready，不 spawn
  const cm = makeCm(true)
  cm._fetchHealthOk = async () => true
  cm._fetchReadyOk = async () => true
  cm._isPidAlive = () => true
  cm._findPidListeningOnPort = async () => 4321
  cm._startGatewayLogTails = () => undefined
  cm._stopGatewayLogTails = () => undefined
  cm._startAdoptedHealthWatch = () => undefined
  cm._stopAdoptedHealthWatch = () => undefined
  cm._killAdoptedProcess = async () => true
  cm._readDshHome = () => 'C:/fake-dsh'
  const adopted = await cm.adoptRunningGateway()
  assertEq(adopted, true, '应成功复用后台网关')
  const st = cm.getStatus()
  assertEq(st.running, true, '复用后 running=true')
  assertEq(st.ready, true, '复用后 ready=true')
  assertEq(st.pid, 4321, 'pid 来自运行时描述')
  // 复用状态下 waitReady 必须也认「在运行」（4.0 曾只看 process 导致误报未运行）
  const readyWait = await cm.waitReady(1000)
  assertEq(readyWait.ready, true, '复用状态下 waitReady 应返回就绪')
  // 运行时描述要带 openclawVersion（adopt 的跨版本校验依赖它）
  cm.detachedChild = true
  cm._readOpenClawVersion = () => '2026.test.1'
  cm.spawnedNodeIntegrity = 'medium'
  cm._writeGatewayRuntime(join(sandbox, 'gw.log'))
  const runtime = JSON.parse(
    (await import('node:fs')).readFileSync(join(sandbox, 'cache', 'gateway-runtime.json'), 'utf-8')
  )
  assertEq(runtime.openclawVersion, '2026.test.1', '运行时描述必须写 openclawVersion')
  assertEq(runtime.dshHome, 'C:/fake-dsh', '运行时描述必须写 dshHome（跨版本复用校验）')
  assertEq(runtime.nodeIntegrity, 'medium', '运行时描述必须写便携 Node 完整性')
  assertDeepEq(runtime.acpHomeEnv, fakeAcpHomeEnv, '运行时描述必须写 acpHomeEnv（ACP home 环境复用指纹）')
  await cm.stop()
  assertEq(cm.getStatus().running, false, 'stop 后不再运行')
  assert(!existsSync(runtimeFile), 'stop 后运行时描述应清理')

  // 2) 设置关闭时不复用
  writeFileSync(runtimeFile, JSON.stringify({ pid: 4321, port: 3213, dshHome: 'C:/fake-dsh' }))
  const cmOff = makeCm(false)
  cmOff._fetchHealthOk = async () => true
  assertEq(await cmOff.adoptRunningGateway(), false, '设置关闭时绝不复用')

  // 2b) 端口 owner pid 与记录不一致 → 拒绝复用（防 pid 复用误杀）
  const cmMismatch = makeCm(true)
  cmMismatch._fetchHealthOk = async () => true
  cmMismatch._isPidAlive = () => true
  cmMismatch._findPidListeningOnPort = async () => 9999
  cmMismatch._clearGatewayRuntime = () => undefined
  cmMismatch._readDshHome = () => 'C:/new-dsh'
  let ownerMismatchKilled = 0
  cmMismatch._killAdoptedProcess = async () => {
    ownerMismatchKilled += 1
    return true
  }
  assertEq(await cmMismatch.adoptRunningGateway(), false, '端口 owner 不一致时不得复用')
  assertEq(ownerMismatchKilled, 0, 'owner 不一致时即使 DSH_HOME 也不得杀该 PID')

  // 2c) 后台网关 dshHome 与当前不一致（旧网关描述记录的环境不同）→ 不复用并结束旧进程
  const cmDsh = makeCm(true)
  cmDsh._fetchHealthOk = async () => true
  cmDsh._isPidAlive = () => true
  cmDsh._findPidListeningOnPort = async () => 4321
  cmDsh._readDshHome = () => 'C:/new-dsh'
  cmDsh._clearGatewayRuntime = () => undefined
  let dshKilled = 0
  cmDsh._killAdoptedProcess = async () => {
    dshKilled += 1
    return true
  }
  assertEq(await cmDsh.adoptRunningGateway(), false, 'DSH_HOME 不一致时不得复用旧网关')
  assertEq(dshKilled, 1, 'DSH_HOME 不一致的旧网关被终止以重新拉起')

  // 2d) 旧网关描述缺 dshHome 字段：同样视为不一致，owner 一致才杀
  writeFileSync(
    runtimeFile,
    JSON.stringify({ version: 1, pid: 4321, port: 3213, startedAt: Date.now(), detached: true, nodeIntegrity: 'medium', acpHomeEnv: fakeAcpHomeEnv })
  )
  const cmMissingDsh = makeCm(true)
  cmMissingDsh._fetchHealthOk = async () => true
  cmMissingDsh._isPidAlive = () => true
  cmMissingDsh._findPidListeningOnPort = async () => 4321
  cmMissingDsh._readDshHome = () => 'C:/fake-dsh'
  cmMissingDsh._clearGatewayRuntime = () => undefined
  let missingDshKilled = 0
  cmMissingDsh._killAdoptedProcess = async () => {
    missingDshKilled += 1
    return true
  }
  assertEq(await cmMissingDsh.adoptRunningGateway(), false, '缺 dshHome 的旧描述不复用')
  assertEq(missingDshKilled, 1, 'owner 一致时终止旧网关以对齐 DSH_HOME')

  // 2e) 旧网关记录的是 Low 完整性：即使其他描述匹配也不复用（不依赖本轮是否改过标签）
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now(),
      detached: true,
      logFile: join(sandbox, 'gw.log'),
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'low',
      acpHomeEnv: fakeAcpHomeEnv
    })
  )
  const cmIntegrity = makeCm(true)
  cmIntegrity._fetchHealthOk = async () => true
  cmIntegrity._fetchReadyOk = async () => true
  cmIntegrity._isPidAlive = () => true
  cmIntegrity._findPidListeningOnPort = async () => 4321
  cmIntegrity._readDshHome = () => 'C:/fake-dsh'
  cmIntegrity._clearGatewayRuntime = () => undefined
  cmIntegrity._startGatewayLogTails = () => undefined
  cmIntegrity._stopGatewayLogTails = () => undefined
  cmIntegrity._startAdoptedHealthWatch = () => undefined
  cmIntegrity._stopAdoptedHealthWatch = () => undefined
  let integrityKilled = 0
  cmIntegrity._killAdoptedProcess = async () => {
    integrityKilled += 1
    return true
  }
  assertEq(
    await cmIntegrity.adoptRunningGateway(),
    false,
    '旧网关记录 Low 完整性时不得复用'
  )
  assertEq(integrityKilled, 1, 'owner 一致时终止 Low 旧网关以冷启动')

  // 2f) 旧版本描述缺 nodeIntegrity：无法证明旧网关是 Medium，按不复用处理
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now(),
      detached: true,
      logFile: join(sandbox, 'gw.log'),
      dshHome: 'C:/fake-dsh',
      acpHomeEnv: fakeAcpHomeEnv
    })
  )
  const cmOldIntegrity = makeCm(true)
  cmOldIntegrity._fetchHealthOk = async () => true
  cmOldIntegrity._fetchReadyOk = async () => true
  cmOldIntegrity._isPidAlive = () => true
  cmOldIntegrity._findPidListeningOnPort = async () => 4321
  cmOldIntegrity._readDshHome = () => 'C:/fake-dsh'
  cmOldIntegrity._clearGatewayRuntime = () => undefined
  cmOldIntegrity._startGatewayLogTails = () => undefined
  cmOldIntegrity._stopGatewayLogTails = () => undefined
  cmOldIntegrity._startAdoptedHealthWatch = () => undefined
  cmOldIntegrity._stopAdoptedHealthWatch = () => undefined
  let oldIntegrityKilled = 0
  cmOldIntegrity._killAdoptedProcess = async () => {
    oldIntegrityKilled += 1
    return true
  }
  assertEq(
    await cmOldIntegrity.adoptRunningGateway(),
    false,
    '缺 nodeIntegrity 的旧描述不复用'
  )
  assertEq(oldIntegrityKilled, 1, 'owner 一致时结束缺完整性记录的旧网关')

  // 2g) 旧网关描述只缺 acpHomeEnv（dshHome/nodeIntegrity 均匹配）：也不复用，owner 确认才杀旧进程
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now(),
      detached: true,
      logFile: join(sandbox, 'gw.log'),
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'medium'
    })
  )
  const cmNoAcpEnv = makeCm(true)
  cmNoAcpEnv._fetchHealthOk = async () => true
  cmNoAcpEnv._fetchReadyOk = async () => true
  cmNoAcpEnv._isPidAlive = () => true
  cmNoAcpEnv._findPidListeningOnPort = async () => 4321
  cmNoAcpEnv._clearGatewayRuntime = () => undefined
  cmNoAcpEnv._startGatewayLogTails = () => undefined
  cmNoAcpEnv._stopGatewayLogTails = () => undefined
  cmNoAcpEnv._startAdoptedHealthWatch = () => undefined
  cmNoAcpEnv._stopAdoptedHealthWatch = () => undefined
  const noAcpLogs = []
  cmNoAcpEnv._addLog = (msg) => {
    noAcpLogs.push(String(msg))
  }
  let missingAcpEnvKilled = 0
  cmNoAcpEnv._killAdoptedProcess = async () => {
    missingAcpEnvKilled += 1
    return true
  }
  assertEq(await cmNoAcpEnv.adoptRunningGateway(), false, '缺 acpHomeEnv 的旧描述不复用')
  assertEq(missingAcpEnvKilled, 1, '缺 acpHomeEnv 且 owner 一致时结束旧网关以对齐 env')
  assert(noAcpLogs.some((l) => l.includes('ACP_HOME')), '缺 acpHomeEnv 拒绝日志明确命中 ACP_HOME 分支（非 dshMismatch 冒充）')

  // 2h) acpHomeEnv 某项路径不一致 → 不复用
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now(),
      detached: true,
      logFile: join(sandbox, 'gw.log'),
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'medium',
      acpHomeEnv: { ...fakeAcpHomeEnv, CODEX_HOME: 'C:/other-codex' }
    })
  )
  const cmDiffAcpEnv = makeCm(true)
  cmDiffAcpEnv._fetchHealthOk = async () => true
  cmDiffAcpEnv._fetchReadyOk = async () => true
  cmDiffAcpEnv._isPidAlive = () => true
  cmDiffAcpEnv._findPidListeningOnPort = async () => 4321
  cmDiffAcpEnv._clearGatewayRuntime = () => undefined
  cmDiffAcpEnv._startGatewayLogTails = () => undefined
  cmDiffAcpEnv._stopGatewayLogTails = () => undefined
  cmDiffAcpEnv._startAdoptedHealthWatch = () => undefined
  cmDiffAcpEnv._stopAdoptedHealthWatch = () => undefined
  const diffAcpLogs = []
  cmDiffAcpEnv._addLog = (msg) => {
    diffAcpLogs.push(String(msg))
  }
  let diffAcpEnvKilled = 0
  cmDiffAcpEnv._killAdoptedProcess = async () => {
    diffAcpEnvKilled += 1
    return true
  }
  assertEq(await cmDiffAcpEnv.adoptRunningGateway(), false, 'acpHomeEnv 不一致时不复用')
  assertEq(diffAcpEnvKilled, 1, 'acpHomeEnv 不一致且 owner 一致时结束旧网关')
  assert(diffAcpLogs.some((l) => l.includes('ACP_HOME')), '不一致拒绝日志明确命中 ACP_HOME 分支')

  // 2j) acpHomeEnv 不一致但端口当前无监听 owner（ownerPid=undefined）：只清描述走冷启动，绝不误杀 desc.pid
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now(),
      detached: true,
      logFile: join(sandbox, 'gw.log'),
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'medium',
      acpHomeEnv: { ...fakeAcpHomeEnv, CODEX_HOME: 'C:/other-codex' }
    })
  )
  const cmNoOwner = makeCm(true)
  cmNoOwner._fetchHealthOk = async () => true
  cmNoOwner._isPidAlive = () => true
  cmNoOwner._findPidListeningOnPort = async () => undefined
  let noOwnerCleared = 0
  cmNoOwner._clearGatewayRuntime = () => {
    noOwnerCleared += 1
  }
  let noOwnerKilled = 0
  cmNoOwner._killAdoptedProcess = async () => {
    noOwnerKilled += 1
    return true
  }
  assertEq(await cmNoOwner.adoptRunningGateway(), false, 'acpHomeEnv 不一致且无监听 owner 时不复用')
  assertEq(noOwnerKilled, 0, 'ownerPid=undefined 时绝不杀可能已被复用的旧 PID（防 pid 复用误杀）')
  assert(noOwnerCleared >= 1, 'ownerPid=undefined 时清理陈旧运行时描述')

  // 2i) 纯函数 isSameAcpHomeEnv：斜杠/尾部斜杠规范化；Windows 大小写不敏感、非 Windows 大小写敏感；键集必须一致
  const gwRtMod = await import(
    pathToFileURL(bundleEntry('electron/main/claw/gatewayRuntime.ts', 'claw-maintenance-gw-runtime.mjs')).href
  )
  const { isSameAcpHomeEnv } = gwRtMod
  assertEq(typeof isSameAcpHomeEnv, 'function', '导出纯函数 isSameAcpHomeEnv')
  assertEq(isSameAcpHomeEnv({ CODEX_HOME: 'C:\\fake-codex\\' }, { CODEX_HOME: 'C:/fake-codex' }, 'win32'), true, 'win32 斜杠与大小写等价视为同源')
  assertEq(isSameAcpHomeEnv({ CODEX_HOME: 'C:/FAKE-CODEX' }, { CODEX_HOME: 'C:/fake-codex' }, 'linux'), false, '非 win32 大小写敏感')
  assertEq(isSameAcpHomeEnv({ CODEX_HOME: 'C:/fake-codex' }, { CODEX_HOME: 'C:/fake-codex', TRAE_HOME: 'C:/fake-trae' }, 'win32'), false, '缺键视为不一致（防旧子集蒙混过关）')
  assertEq(isSameAcpHomeEnv(undefined, fakeAcpHomeEnv, 'win32'), false, 'undefined 指纹判不一致')
  assertEq(isSameAcpHomeEnv('bad', fakeAcpHomeEnv, 'win32'), false, '非对象指纹判不一致')

  // 真实（未打桩）原型 _readAcpHomeEnv 与原型的 _readDshHome 同源（两个实例桩都删掉）
  const cmRealAcp = makeCm(true)
  delete cmRealAcp._readAcpHomeEnv
  delete cmRealAcp._readDshHome
  assertEq(typeof cmRealAcp._readAcpHomeEnv, 'function', 'ClawManager 原型实现 _readAcpHomeEnv')
  const realAcpEnv = cmRealAcp._readAcpHomeEnv(sandbox)
  assertEq(realAcpEnv.DSH_HOME, cmRealAcp._readDshHome(sandbox), '_readAcpHomeEnv 的 DSH_HOME 与原型 _readDshHome 同源')
  assert(typeof realAcpEnv.CODEX_HOME === 'string' && realAcpEnv.CODEX_HOME.length > 0, '_readAcpHomeEnv 产出真实 CODEX_HOME')

  // 3) 退出：开启保留时不停网关；关闭时照常 stop
  const cmKeep = makeCm(true)
  cmKeep.detachedChild = true
  cmKeep.process = { unref: () => undefined }
  let keptStopCalled = false
  cmKeep.stop = async () => { keptStopCalled = true; return { success: true } }
  await cmKeep.handleAppQuit()
  assertEq(keptStopCalled, false, '开启保留时退出不应停止网关')
  assertEq(cmKeep.process, null, '退出后不再持有子进程句柄')

  const cmKeepAdopt = makeCm(true)
  cmKeepAdopt.adoptInFlight = new Promise(() => undefined)
  let keepAdoptStopCalled = false
  cmKeepAdopt.stop = async () => {
    keepAdoptStopCalled = true
    return { success: true }
  }
  await cmKeepAdopt.handleAppQuit()
  assertEq(keepAdoptStopCalled, false, 'adopt 在途时 keep=true 退出不得等待后 stop 杀掉网关')

  const cmStop = makeCm(false)
  cmStop.detachedChild = true
  cmStop.process = { unref: () => undefined }
  let stopCalled = false
  cmStop.stop = async () => { stopCalled = true; return { success: true } }
  await cmStop.handleAppQuit()
  assertEq(stopCalled, true, '关闭保留时退出照常停止网关')

  rmSync(sandbox, { recursive: true, force: true })
  return '复用/清理/设置关闭不复用/退出保留与停止'
})

await rec.check(
  'npm-cache-wiring',
  'npm 缓存/registry 落到便携 HOME（.npmrc）+ 所有 openclaw→npm 入口统一 npm env',
  async () => {
    const { readFileSync } = await import('node:fs')
    const cfg = readFileSync(join(process.cwd(), 'electron', 'main', 'configManager.ts'), 'utf-8')
    const npmrcSrc = readFileSync(
      join(process.cwd(), 'electron', 'main', 'portableNpmConfig.ts'),
      'utf-8'
    )
    assert(/ensurePortableNpmrc/.test(cfg), 'configManager 启动/保存时维护便携 .npmrc')
    assert(/\.npm-cache/.test(npmrcSrc), '.npmrc 必须把 cache 固定到应用内目录')
    assert(/registry\.npmmirror\.com/.test(npmrcSrc), '.npmrc 跟随国内镜像开关写 registry')

    const pathsSrc = readFileSync(
      join(process.cwd(), 'electron', 'main', 'openClawPaths.ts'),
      'utf-8'
    )
    assert(/npm_config_cache/.test(pathsSrc), 'buildOpenClawEnv 必须注入应用内 npm_config_cache')

    const dmSrc = readFileSync(
      join(process.cwd(), 'electron', 'main', 'downloadManager.ts'),
      'utf-8'
    )
    const wxBody = dmSrc.slice(
      dmSrc.indexOf('private async _installWeixinChannelPlugin('),
      dmSrc.indexOf('private async _installQQBotChannelPlugin(')
    )
    assert(wxBody.includes('buildNpmRuntimeEnv({'), '微信受管安装必须使用统一 npm env')
    const qqBody = dmSrc.slice(
      dmSrc.indexOf('private async _installQQBotChannelPlugin('),
      dmSrc.indexOf('private _assembleWeixinPluginManually(')
    )
    assert(qqBody.includes('buildNpmRuntimeEnv({'), 'QQ 受管安装必须使用统一 npm env')
    const repairBody = dmSrc.slice(
      dmSrc.indexOf('private async _runUpdateRepair('),
      dmSrc.indexOf('\n  private ', dmSrc.indexOf('private async _runUpdateRepair(') + 1)
    )
    assert(
      repairBody.includes('buildNpmRuntimeEnv({'),
      'update repair 必须走统一 npm env（插件收敛会拉 npm）'
    )

    // 网关 env 不能把宿主继承的 NPM_CONFIG_CACHE 带回来（Windows 大小写不敏感，
    // 在 commonEnv 之后重新 spread process.env 会让大写变体覆盖小写值）
    const clawSrc = readFileSync(
      join(process.cwd(), 'electron', 'main', 'clawManager.ts'),
      'utf-8'
    )
    assert(clawSrc.includes('...commonEnv'), '网关 env 以 buildOpenClawEnv 结果为基础')
    assert(
      !/const env = \{\s*\r?\n\s*\.\.\.process\.env,/.test(clawSrc),
      '网关 env 不得在 commonEnv 之后重新 spread process.env'
    )
    return 'cache/registry 落 .npmrc、受管安装与 update repair 统一 env、网关 env 不带旧 cache'
  }
)

await rec.check('eta-wiring', 'ETA 接线：状态里有估算值、store/Dashboard 展示', async () => {
  const { readFileSync } = await import('node:fs')
  const clawSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'clawManager.ts'), 'utf-8')
  const storeSrc = readFileSync(join(process.cwd(), 'src', 'stores', 'claw.ts'), 'utf-8')
  const dashSrc = readFileSync(join(process.cwd(), 'src', 'views', 'Dashboard.vue'), 'utf-8')
  const cfgView = readFileSync(join(process.cwd(), 'src', 'views', 'Config.vue'), 'utf-8')
  assert(/startup-stats\.json/.test(clawSrc), '耗时样本落盘')
  assert(/estimateStartupMs/.test(clawSrc), '状态里暴露估算值')
  assert(/etaRemainingSeconds/.test(storeSrc), 'store 计算剩余秒数')
  assert(/etaRemainingSeconds/.test(dashSrc), 'Dashboard 展示预计剩余')
  assert(/keepGatewayOnQuit/.test(cfgView), '设置页提供「退出保留网关」开关')
  assert(/adoptRunningGateway/.test(clawSrc), '启动时复用后台网关')
  // 生产接线：所有退出路径必须走 handleAppQuit（否则保留网关是死代码）
  const idxSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'index.ts'), 'utf-8')
  // 第八刀（lifecycle）后：quitApp/托盘走 startup/lifecycle.ts 的 deps.handleAppQuit()，before-quit 仍由 index 直接调 clawManager
  const lifecycleSrc = readFileSync(
    join(process.cwd(), 'electron', 'main', 'startup', 'lifecycle.ts'),
    'utf-8'
  )
  const indexCalls = (idxSrc.match(/clawManager\.handleAppQuit\(\)/g) || []).length
  const lifecycleCalls = (lifecycleSrc.match(/deps\.handleAppQuit\(/g) || []).length
  // 不再把「index 注入 + lifecycle 调用」求和当 3 条路径：分别锁两处，防重复计数假绿
  assert(indexCalls >= 2, `index 自身退出路径（before-quit 等）应调 handleAppQuit（实际 ${indexCalls}）`)
  assert(lifecycleCalls >= 1, `startup/lifecycle 的 quitApp/托盘路径应调 deps.handleAppQuit（实际 ${lifecycleCalls}）`)
  assert(/setupLogForwarding\(/.test(idxSrc), 'index 仍装配 setupLogForwarding（否则 bootPhase 推送不生效）')
  // statusChange 的 bootPhase/estimate 推送在 logForwarding（第一刀拆出）
  const logForwardingSrc = readFileSync(
    join(process.cwd(), 'electron', 'main', 'startup', 'logForwarding.ts'),
    'utf-8'
  )
  assert(/bootPhase: full\.bootPhase/.test(logForwardingSrc), 'statusChange 必须推送 bootPhase')
  assert(
    /estimateStartupMs: full\.estimateStartupMs/.test(logForwardingSrc),
    'statusChange 必须推送 estimateStartupMs'
  )
  return '估算值/展示/开关/复用 接线齐全'
})

// ── QQ 机器人渠道（2026-11-01）────────────────────────────────────────────────
await rec.check('qqbot-channel', 'QQ 机器人：渠道状态识别 + 应用侧接线（安装/扫码/配置）', async () => {
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-qqbot-'))
  const cmPath = bundleEntry('electron/main/channelManager.ts', 'claw-channel-manager.mjs')
  const { ChannelManager } = await import(pathToFileURL(cmPath).href)
  const fakeConfig = (channels) => ({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getOpenClawChannels: () => channels
  })

  // 1) 未配置
  const cm0 = new ChannelManager(fakeConfig({}))
  const st0 = cm0.getChannelStatuses()
  assertEq(st0.length, 6, '渠道状态应包含 6 个 key（新增 qqbot）')
  assertEq(st0.find((s) => s.key === 'qqbot')?.configured, false, '无配置时 qqbot=false')

  // 2) appId + clientSecret（扫码/手填后插件写入的形态）
  const cm1 = new ChannelManager(
    fakeConfig({ qqbot: { appId: '102030405', clientSecret: 'secret-xyz' } })
  )
  const qq1 = cm1.getChannelStatuses().find((s) => s.key === 'qqbot')
  assertEq(qq1?.configured, true, 'appId+clientSecret 视为已配置')
  assert(String(qq1?.detail || '').includes('102030405'), 'detail 带 AppID 前缀')

  // 3) 多账号形态 channels.qqbot.accounts.*
  const cm2 = new ChannelManager(
    fakeConfig({ qqbot: { accounts: { bot2: { appId: '2', clientSecret: 's2' } } } })
  )
  assertEq(
    cm2.getChannelStatuses().find((s) => s.key === 'qqbot')?.configured,
    true,
    'accounts.* 里有凭证也算已配置'
  )

  // 4) 受管插件目录识别：只认「包实体完整」的项目目录（空目录/残缺包不算已安装）
  //    旧断言把「仅创建了目录」当成已安装，正好锁死了会导致安装按钮失效的 bug，已按契约变更修正。
  const projectsDir = join(sandbox, 'config', '.openclaw', 'npm', 'projects')
  const writeManagedPkg = (prefix, pkgName, version) => {
    const pkgDir = join(projectsDir, prefix, 'node_modules', ...pkgName.split('/'))
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version }), 'utf-8')
  }
  writeManagedPkg('tencent-connect-openclaw-qqbot-a7ec020d86', '@tencent-connect/openclaw-qqbot', '2.0.4')
  writeManagedPkg('openclaw-feishu-deadbeef00', '@openclaw/feishu', '2026.11.1')
  // 安装回滚 / 手动组装中断会留下空项目目录：不能算已安装，否则 UI 会跳过安装
  mkdirSync(join(projectsDir, 'openclaw-slack-deadbeef00'), { recursive: true })
  const cm3 = new ChannelManager(fakeConfig({}))
  assertEq(cm3.isPluginInstalled('qqbot'), true, '受管 QQ 插件包完整 → 已安装')
  assertEq(cm3.isPluginInstalled('feishu'), true, '受管飞书插件包完整 → 已安装')
  assertEq(cm3.isPluginInstalled('slack'), false, '空目录不算已安装（防误判后跳过安装）')
  assertEq(cm3.isPluginInstalled('wecom'), false, '未安装的插件不误判')

  // 5) 应用侧接线（安装/扫码/配置注入）静态核对
  const { readFileSync } = await import('node:fs')
  const dm = readFileSync(join(process.cwd(), 'electron', 'main', 'downloadManager.ts'), 'utf-8')
  const cfg = readFileSync(join(process.cwd(), 'electron', 'main', 'configManager.ts'), 'utf-8')
  const page = readFileSync(join(process.cwd(), 'src', 'views', 'ChannelsPage.vue'), 'utf-8')
  assert(/@tencent-connect\/openclaw-qqbot/.test(dm), 'downloadManager 使用官方 QQ 插件包名')
  assert(/_installQQBotChannelPlugin/.test(dm), '环境初始化/更新会安装 QQ 插件')
  assert(/channels\.qqbot/.test(cfg), 'configManager 会注入 channels.qqbot')
  assert(/openclaw-qqbot/.test(cfg), 'configManager 会启用 openclaw-qqbot 插件条目')
  assert(/defaultRequireMention/.test(cfg), 'QQ 群「需 @」必须写 defaultRequireMention（插件只认这个键）')
  assert(/allowFrom/.test(cfg) && /dmPolicy/.test(cfg), 'QQ 配置必须补 allowFrom/dmPolicy（2026.10.9 schema 要求）')
  assert(/qqPluginInstalled/.test(cfg), '插件未安装时不得注入 channels.qqbot（unknown channel id）')
  assert(/policyOnly/.test(page), '扫码用户（无凭证）也要能提交群策略')
  assert(/qqbotBusy/.test(page), '扫码按钮要防连点/显示安装中')
  assert(!/delete existingConfig\.channels\.qqbot/.test(cfg), '表单为空时不能删除扫码写入的 qqbot 配置')
  assert(/channels login --channel qqbot/.test(page), '渠道页扫码按钮跳转终端执行 channels login --channel qqbot')
  assert(/QQ 机器人（官方插件）/.test(page), '渠道页有 QQ 卡片')

  // 5.1) 扫码前置：只「装了」不够，还必须启用 openclaw.json 里的插件条目
  //      （否则 OpenClaw 把 qqbot 当未安装 → 现场 npm 安装 → does not support login）
  const cmSrc = readFileSync(join(process.cwd(), 'electron', 'main', 'channelManager.ts'), 'utf-8')
  const chanIpc = readFileSync(
    join(process.cwd(), 'electron', 'main', 'ipc', 'host', 'channels.ts'),
    'utf-8'
  )
  const preloadSrc = readFileSync(join(process.cwd(), 'electron', 'preload', 'index.ts'), 'utf-8')
  assert(/prepareQQBotLogin/.test(cmSrc), 'channelManager 暴露 prepareQQBotLogin')
  assert(/ensureOpenClawPluginEnabled/.test(cmSrc), 'prepareQQBotLogin 必须补启用插件')
  assert(/ensureOpenClawPluginEnabled/.test(cfg), 'configManager 提供 ensureOpenClawPluginEnabled')
  assert(/HOST_IPC\.channelsPrepareQQBotLogin/.test(chanIpc), 'IPC 暴露 channels:prepareQQBotLogin')
  assert(/prepareQQBotLogin/.test(preloadSrc), 'preload 暴露 prepareQQBotLogin')
  assert(/prepareQQBotLogin/.test(page), '渠道页扫码按钮先调 prepareQQBotLogin')

  // 5.2) 行为：已装（包实体存在）+ 启用成功 → success；启用动作必须命中 openclaw-qqbot
  const qqPkgDir = join(
    projectsDir,
    'tencent-connect-openclaw-qqbot-a7ec020d86',
    'node_modules',
    '@tencent-connect',
    'openclaw-qqbot'
  )
  mkdirSync(qqPkgDir, { recursive: true })
  writeFileSync(
    join(qqPkgDir, 'package.json'),
    JSON.stringify({ name: '@tencent-connect/openclaw-qqbot', version: '2.0.4' }),
    'utf-8'
  )
  const ensureCalls = []
  const cm4 = new ChannelManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getOpenClawChannels: () => ({}),
    ensureOpenClawPluginEnabled: async (pluginId) => {
      ensureCalls.push(pluginId)
      return { ok: true, alreadyEnabled: false }
    }
  })
  const prepared = await cm4.prepareQQBotLogin()
  assertEq(prepared.success, true, '插件已装且启用成功 → success=true')
  assertEq(prepared.enabled, true, '返回 enabled=true')
  assertEq(ensureCalls[0], 'openclaw-qqbot', '必须启用 openclaw-qqbot 插件条目')

  // 5.2b) 单飞：并发扫码只跑一次启用（安装会长时间占 npm/受管目录）
  let ensureCount = 0
  const cm7 = new ChannelManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getOpenClawChannels: () => ({}),
    ensureOpenClawPluginEnabled: async () => {
      ensureCount += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { ok: true, alreadyEnabled: false }
    }
  })
  const [p1, p2] = await Promise.all([cm7.prepareQQBotLogin(), cm7.prepareQQBotLogin()])
  assertEq(ensureCount, 1, '并发 prepare 只执行一次')
  assertEq(p1.success && p2.success, true, '两个调用方拿到同一结果')

  // 5.3) 运行时缺失时安装必然失败：必须降级成可读结果而不是抛异常（前端要展示原因）
  const cm5 = new ChannelManager({
    getDataDir: () => join(sandbox, 'no-runtime'),
    getNodePath: () => join(sandbox, 'no-runtime', 'node.exe'),
    getOpenClawChannels: () => ({}),
    ensureOpenClawPluginEnabled: async () => ({ ok: true, alreadyEnabled: false })
  })
  const failed = await cm5.prepareQQBotLogin()
  assertEq(failed.success, false, '运行时缺失 → success=false 而非抛异常')
  assert(String(failed.error || '').length > 0, '失败必须带 error 文案')
  assertEq(failed.installed, false, '安装未完成时 installed=false')

  // 5.4) 受管目录存在但插件包实体缺失（装坏/回滚残留）→ 必须重装，不能假成功
  const brokenSandbox = mkdtempSync(join(os.tmpdir(), 'umi-qqbot-broken-'))
  mkdirSync(
    join(
      brokenSandbox,
      'config',
      '.openclaw',
      'npm',
      'projects',
      'tencent-connect-openclaw-qqbot-deadbeef00'
    ),
    { recursive: true }
  )
  const cm6 = new ChannelManager({
    getDataDir: () => brokenSandbox,
    getNodePath: () => process.execPath,
    getOpenClawChannels: () => ({}),
    ensureOpenClawPluginEnabled: async () => ({ ok: true, alreadyEnabled: false })
  })
  const broken = await cm6.prepareQQBotLogin()
  assertEq(broken.success, false, '只有目录没有插件包 → 不能报 success（否则终端仍加载不到）')
  assertEq(broken.installed, false, '包实体缺失时 installed=false')
  rmSync(brokenSandbox, { recursive: true, force: true })

  rmSync(sandbox, { recursive: true, force: true })
  return '状态识别/多账号/安装与配置接线 均正确'
})

// ── /ready 就绪探针 vs /health 存活探针（2026-12-24） ────────────────────────────
// 背景实测：OpenClaw 2026.12.18 在 http.bound 后就对 /health 返回 200 {"status":"live"}，
// 但 plugins.runtime-post-bind 仍在准备插件（本轮实测又持续 6 分钟），期间 models.list /
// chat.metadata 返回 UNAVAILABLE；官方 /ready 在未就绪时返回 503，就绪后才返回 200。

await rec.check('probe-ready-endpoint', 'probe.ts：fetchReadyOk 按核心就绪 coreReady 判（200 或 503+coreReady:true），核心未就绪判 false', async () => {
  assertEq(typeof probeMod.fetchReadyOk, 'function', 'probe.ts 必须导出 fetchReadyOk')
  assertEq(typeof probeMod.fetchHealthOk, 'function', 'probe.ts 保留 fetchHealthOk')
  let mode = 'starting'
  const hits = { health: 0, ready: 0 }
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    const url = (req.url || '').split('?')[0]
    if (url === '/health' || url === '/healthz') {
      hits.health++
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true, status: 'live' }))
      return
    }
    if (url === '/ready' || url === '/readyz') {
      hits.ready++
      if (mode === 'starting') {
        res.statusCode = 503
        res.end(JSON.stringify({ ready: false, coreReady: false }))
      } else if (mode === 'core-ready-channel-failing') {
        // 上游 createReadinessChecker：核心门全过（coreReady=true）但某渠道 terminalDisconnect / 断线超宽限
        // → HTTP 503 + { ready:false, coreReady:true, failing:[...] }。核心模型/chat 已可用，必须判就绪。
        res.statusCode = 503
        res.end(JSON.stringify({ ready: false, coreReady: true, failing: ['qqbot'] }))
      } else if (mode === 'string-bool') {
        res.statusCode = 503
        res.end(JSON.stringify({ ready: false, coreReady: 'true' }))
      } else if (mode === 'oversize') {
        res.statusCode = 503
        res.end('{"coreReady":true,"pad":"' + 'x'.repeat(70 * 1024) + '"}')
      } else if (mode === 'trickle') {
        // 慢速 trickle：每 40ms 吐一个合法 JSON 空白刷新 socket 空闲超时，600ms 后才补完 true}
        res.statusCode = 503
        res.write('{"coreReady":')
        const iv = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(' ')
        }, 40)
        const doneTimer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) res.end('true}')
        }, 600)
        res.on('close', () => {
          clearInterval(iv)
          clearTimeout(doneTimer)
        })
      } else if (mode === 'fallback') {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true, status: 'ready' }))
      } else {
        res.statusCode = 200
        res.end(JSON.stringify({ ready: true, coreReady: true }))
      }
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  try {
    assertEq(await probeMod.fetchHealthOk(port, 800), true, '未就绪时 /health(live) 仍返回 200')
    assertEq(await probeMod.fetchReadyOk(port, 800), false, '未就绪时 /ready(503) 必须判未就绪')
    assert(hits.ready >= 1, 'fetchReadyOk 必须请求 /ready 端点而不是 /health')

    mode = 'core-ready-channel-failing'
    assertEq(await probeMod.fetchReadyOk(port, 800), true, '503 但 coreReady:true（仅渠道异常）必须判核心已就绪')

    mode = 'string-bool'
    assertEq(await probeMod.fetchReadyOk(port, 800), false, 'coreReady 字符串 "true" 不能当真布尔通过')

    mode = 'oversize'
    assertEq(await probeMod.fetchReadyOk(port, 800), false, '超大 503 响应体必须拒绝而不是无上限吞内存')

    mode = 'trickle'
    const trickleStart = Date.now()
    const trickleResult = await probeMod.fetchReadyOk(port, 250)
    const trickleElapsed = Date.now() - trickleStart
    assertEq(trickleResult, false, '慢速 trickle 超过 timeoutMs 总墙钟预算必须判 false')
    assert(trickleElapsed < 480, `总墙钟超时应约 250ms 返回，实际 ${trickleElapsed}ms（不得被 trickle 拖到 600ms）`)

    mode = 'ready'
    assertEq(await probeMod.fetchReadyOk(port, 800), true, '就绪后 /ready(200) 判就绪')

    mode = 'fallback'
    assertEq(await probeMod.fetchReadyOk(port, 800), true, '/ready 兼容回退 200 响应也判就绪')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  assertEq(await probeMod.fetchReadyOk(port, 400), false, '端口关闭时 fetchReadyOk 返回 false 不挂起')
  return `请求计数 health=${hits.health}, ready=${hits.ready}`
})

await rec.check('ready-probe-waits-for-ready', 'spawn 后台探针：/health 通但 /ready 未通时不提前置 ready，单次 emit 且丢弃 v1 旧样本', async () => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-ready-probe-'))
  mkdirSync(join(sandbox, 'cache'), { recursive: true })
  // 预置 v1 旧 spawn→health（31–79s 假就绪）样本：升级后绝不能拿来估 ETA
  writeFileSync(
    join(sandbox, 'cache', 'startup-stats.json'),
    JSON.stringify({ version: 1, durations: [79000, 46000] })
  )
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213 })
  })
  try {
    assertEq(cm.getStatus().estimateStartupMs, undefined, 'v1 旧 /health 样本不得混入 /ready 时代的 ETA')
    cm.process = { pid: 9911 }
    cm.port = 3213
    cm.startedAt = Date.now()
    cm.bootPhase = 'loading'
    cm._probePortOpen = async () => true
    cm._fetchHealthOk = async () => true
    let readyFlag = false
    cm._fetchReadyOk = async () => readyFlag

    const readyEmits = []
    const readyEstimates = []
    cm.on('statusChange', (running) => {
      if (cm.getStatus().ready) {
        readyEmits.push(running)
        readyEstimates.push(cm.getStatus().estimateStartupMs)
      }
    })
    let waitDone = 0
    const w1 = cm.waitReady(5000).then((r) => {
      waitDone++
      return r
    })
    const w2 = cm.waitReady(5000).then((r) => {
      waitDone++
      return r
    })
    cm._startReadyProbe()
    await sleep(700)
    assertEq(cm.getStatus().ready, false, '/ready 未通时不得置 ready=true（即使 /health 200）')
    assertEq(cm.getStatus().bootPhase, 'loading', '插件加载中保持 loading 阶段')
    assertEq(waitDone, 0, '并发 waitReady 在核心未就绪前都不得完成')

    readyFlag = true
    await waitFor(() => cm.getStatus().ready === true, { timeout: 3000, label: '/ready 通过后晋升 ready' })
    await Promise.all([w1, w2])
    assertEq(cm.getStatus().bootPhase, 'ready', '就绪后 bootPhase=ready')
    assertEq(typeof cm.getStatus().readyAt, 'number', '记录 readyAt')
    assertEq(readyEmits.length, 1, '一次正常晋升只发 1 次 ready=true 的 statusChange（含并发 waitReady）')
    assertEq(readyEmits[0], true, '就绪事件 running 实参为 true')
    assert(
      typeof readyEstimates[0] === 'number',
      'ready 的 statusChange 必须带写入本次样本后的 estimateStartupMs'
    )
    const stats = JSON.parse(readFileSync(join(sandbox, 'cache', 'startup-stats.json'), 'utf-8'))
    assertEq(stats.version, 2, '落盘样本格式升级为 v2（区别于旧 /health 口径）')
    assert(Array.isArray(stats.durations) && stats.durations.length === 1, '只记 1 个真实就绪耗时样本（无 v1 残留）')
    assert(stats.durations[0] < 60000, '记录的是本次真实就绪耗时而非 v1 的 79s 假样本')
    assert(existsSync(join(sandbox, 'cache', 'startup-stats.json')))
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '/ready 门控 + 就绪耗时落盘正确'
})

await rec.check('stats-v2-version-gate', 'startupStats v2：parseStartupStats 拒绝 v1 旧 /health 文件样本、接受 v2', async () => {
  assertDeepEq(
    stats.parseStartupStats(JSON.stringify({ version: 1, durations: [79000, 46000] })),
    [],
    'v1 旧样本按空处理'
  )
  assertDeepEq(
    stats.parseStartupStats(JSON.stringify({ version: 2, durations: [450000] })),
    [450000],
    'v2 样本正常解析'
  )
  assertDeepEq(stats.parseStartupStats('{"durations":[1234]}'), [], '无版本号的裸 JSON 不当作 v2 样本')
})

await rec.check('core-ready-despite-channel-failing', '端到端真 HTTP：/ready 返回 503 coreReady:true（渠道异常）时 waitReady 判核心就绪', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-core-ready-e2e-'))
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if ((req.url || '').startsWith('/health')) {
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true, status: 'live' }))
      return
    }
    res.statusCode = 503
    res.setHeader('Retry-After', '1')
    res.end(JSON.stringify({ ready: false, coreReady: true, failing: ['weixin'], uptimeMs: 1000 }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port })
  })
  try {
    cm.process = { pid: 9921 }
    cm.port = port
    cm.startedAt = Date.now()
    cm.bootPhase = 'loading'
    cm._probePortOpen = async () => true
    // 故意不打桩 _fetchReadyOk：走真实 probe.ts fetchReadyOk 请求本地 HTTP 服务
    const r = await cm.waitReady(3000)
    assertEq(r.ready, true, '核心 coreReady=true 时 waitReady 不得因渠道 failing 超时')
    assertEq(cm.getStatus().ready, true, '实例 ready=true')
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    await new Promise((resolve) => server.close(resolve))
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '真 HTTP 503 + coreReady:true 正确晋升核心就绪'
})

await rec.check('wait-ready-waits-for-ready', 'waitReady：/health 通但 /ready 未通时不提前返回就绪', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-wait-ready-'))
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213 })
  })
  try {
    cm.process = { pid: 9912 }
    cm.port = 3213
    cm.bootPhase = 'loading'
    cm.startedAt = Date.now()
    cm._probePortOpen = async () => true
    cm._fetchHealthOk = async () => true
    let readyFlag = false
    cm._fetchReadyOk = async () => readyFlag

    let resolved = false
    let flagAtResolve = null
    const pending = cm.waitReady(5000).then((r) => {
      resolved = true
      flagAtResolve = readyFlag
      return r
    })
    await sleep(700)
    assertEq(resolved, false, 'waitReady 在 /ready 未通过前不得 resolve ready=true')
    readyFlag = true
    const r = await pending
    assertEq(r.ready, true, '/ready 通过后 waitReady 返回 ready=true')
    assertEq(flagAtResolve, true, 'resolve 时刻 /ready 已通过')
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    rmSync(sandbox, { recursive: true, force: true })
  }
  return 'waitReady 严格等待 /ready'
})

await rec.check('adopt-loading-gateway', '复用后台网关：仍在加载插件时复用但不误报 ready，也不误杀，/ready 通过后晋升', async () => {
  const { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-adopt-loading-'))
  mkdirSync(join(sandbox, 'cache'), { recursive: true })
  writeFileSync(
    join(sandbox, 'cache', 'gateway-runtime.json'),
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now() - 120_000,
      detached: true,
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'medium',
      logFile: join(sandbox, 'gw.log'),
      acpHomeEnv: { CODEX_HOME: 'C:/fake-codex' }
    })
  )
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213, keepGatewayOnQuit: true })
  })
  cm._readAcpHomeEnv = () => ({ CODEX_HOME: 'C:/fake-codex' })
  let readyFlag = false
  const killed = []
  try {
    cm._fetchHealthOk = async () => true
    cm._fetchReadyOk = async () => readyFlag
    cm._isPidAlive = () => true
    cm._findPidListeningOnPort = async () => 4321
    cm._readDshHome = () => 'C:/fake-dsh'
    cm._startGatewayLogTails = () => undefined
    cm._stopGatewayLogTails = () => undefined
    cm._startAdoptedHealthWatch = () => undefined
    cm._stopAdoptedHealthWatch = () => undefined
    cm._killAdoptedProcess = async (pid) => {
      killed.push(pid)
      return true
    }

    const adopted = await cm.adoptRunningGateway()
    assertEq(adopted, true, '健康但仍在加载插件的后台网关应被复用')
    assertEq(killed.length, 0, '复用阶段绝不杀掉健康进程')
    let st = cm.getStatus()
    assertEq(st.running, true, '复用后 running=true')
    assertEq(st.ready, false, '未过 /ready 时 ready=false')
    assertEq(st.bootPhase, 'loading', '未过 /ready 时 bootPhase=loading')

    const adoptStatusEvents = []
    cm.on('statusChange', (running) => adoptStatusEvents.push(running))
    readyFlag = true
    await waitFor(() => cm.getStatus().ready === true, { timeout: 3000, label: '复用网关 /ready 后晋升' })
    await sleep(30)
    assertEq(cm.getStatus().bootPhase, 'ready', '晋升后 bootPhase=ready')
    assertEq(adoptStatusEvents.length, 1, '复用加载晋升必须推 1 次 statusChange（this.process 为 null 时靠补 emit 通知 UI）')
    assertEq(adoptStatusEvents[0], true, '复用晋升 statusChange 的 running 实参为 true')
    assert(!existsSync(join(sandbox, 'cache', 'startup-stats.json')), '复用晋升不污染冷启动 spawn→ready 耗时样本')

    await cm.stop()
    await sleep(700)
    st = cm.getStatus()
    assertEq(st.running, false, 'stop 后 running=false')
    assertEq(st.ready, false, 'stop 后探针不得把 ready 重新置 true')
    assertDeepEq(killed, [4321], '只有显式 stop 才终止复用进程')
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    cm.adoptedPid = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '复用加载中网关：保留进程 + /ready 门控 + 停止后探针失效'
})

await rec.check('adopt-entry-guard', 'adoptRunningGateway 入口守卫：已持有本进程子进程时拒绝重复 adopt 覆盖', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-adopt-entry-guard-'))
  mkdirSync(join(sandbox, 'cache'), { recursive: true })
  writeFileSync(
    join(sandbox, 'cache', 'gateway-runtime.json'),
    JSON.stringify({ version: 1, pid: 4321, port: 3213, startedAt: Date.now(), detached: true, dshHome: 'C:/fake-dsh', nodeIntegrity: 'medium', acpHomeEnv: { CODEX_HOME: 'C:/fake-codex' } })
  )
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213, keepGatewayOnQuit: true })
  })
  try {
    cm.process = { pid: 7777 }
    cm._isPidAlive = () => true
    cm._fetchHealthOk = async () => true
    cm._fetchReadyOk = async () => true
    cm._findPidListeningOnPort = async () => 4321
    cm._readDshHome = () => 'C:/fake-dsh'
    cm._readAcpHomeEnv = () => ({ CODEX_HOME: 'C:/fake-codex' })
    let killed = 0
    cm._killAdoptedProcess = async () => {
      killed++
      return true
    }
    const r = await cm.adoptRunningGateway()
    assertEq(r, false, '本进程子进程已存在时不应再 adopt 后台 PID')
    assertEq(cm.process?.pid, 7777, '原持有子进程引用不被覆盖')
    assertEq(cm.adoptedPid, undefined, 'adoptedPid 保持未赋值')
    assertEq(killed, 0, '入口直接拒绝，不杀任何进程')

    // adopt 自身 await（健康探测）期间并发 start()：必须等 adopt 落定并复用成功，不得再 spawn
    cm.process = undefined
    let releaseHealth = null
    let spawnCalls = 0
    cm._fetchHealthOk = () =>
      new Promise((resolve) => {
        releaseHealth = resolve
      })
    cm._fetchReadyOk = async () => true
    cm._startAdoptedHealthWatch = () => undefined
    cm._stopAdoptedHealthWatch = () => undefined
    cm._startGatewayLogTails = () => undefined
    cm._stopGatewayLogTails = () => undefined
    cm._spawnGateway = async () => {
      spawnCalls += 1
      return { success: true }
    }
    const adopting = cm.adoptRunningGateway()
    await waitFor(() => releaseHealth !== null, { timeout: 1000, label: 'adopt 进入健康探测' })
    const starting = cm.start()
    releaseHealth(true)
    const [adoptResult, startResult] = await Promise.all([adopting, starting])
    assertEq(adoptResult, true, '并发 start 时 adopt 仍成功复用')
    assertEq(startResult.success, true, 'start 归并到 adopt 成功')
    assertEq(spawnCalls, 0, 'adopt 在途时 start 不得另行 spawn')
    assertEq(cm.adoptedPid, 4321, '复用 PID 保持')

    // adopt 在途时 stop 也必须等待它落定，然后按停止语义结束复用的网关
    cm.process = undefined
    cm.adoptedPid = undefined
    let releaseStopHealth = null
    cm._fetchHealthOk = () =>
      new Promise((resolve) => {
        releaseStopHealth = resolve
      })
    let stopKills = 0
    cm._killAdoptedProcess = async () => {
      stopKills += 1
      return true
    }
    const adopting2 = cm.adoptRunningGateway()
    await waitFor(() => releaseStopHealth !== null, { timeout: 1000, label: 'adopt 进入第二轮健康探测' })
    let stopDone = false
    const stopping = cm.stop().then((result) => {
      stopDone = true
      return result
    })
    await sleep(20)
    assertEq(stopDone, false, 'stop 必须等待在途 adopt 落定')
    releaseStopHealth(true)
    const [adoptResult2, stopResult] = await Promise.all([adopting2, stopping])
    assertEq(adoptResult2, true, '第二轮 adopt 成功')
    assertEq(stopResult.success, true, 'stop 落定后正常停止复用网关')
    assertEq(stopKills, 1, 'stop 终止了刚复用的网关')
    assertEq(cm.adoptedPid, undefined, 'stop 后 adoptedPid 清空')

    // start 在途（进程尚未赋值的长准备窗口）→ adopt 必须等待，不能抢跑复用旧后台网关
    cm.process = undefined
    cm.adoptedPid = undefined
    cm.startInFlight = null
    let releaseStart = null
    cm.startInFlight = new Promise((resolve) => {
      releaseStart = resolve
    }).then(() => {
      cm.process = { pid: 8888 }
      return { success: true }
    })
    let adoptSettled = false
    const adoptWhileStarting = cm.adoptRunningGateway().then((result) => {
      adoptSettled = true
      return result
    })
    await sleep(20)
    assertEq(adoptSettled, false, 'start 在途时 adopt 必须等待')
    releaseStart()
    assertEq(await adoptWhileStarting, false, 'start 落定后 adopt 不得复用旧网关')
    cm.process = undefined
    cm.startInFlight = null
  } finally {
    cm.process = undefined
    cm.adoptedPid = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
})

await rec.check('wait-ready-instance-replaced', 'waitReady 在 await 期间被新实例取代时不跨代续等、不把旧 startAt 记到新实例样本', async () => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-wait-replace-'))
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213 })
  })
  try {
    cm.process = { pid: 101 }
    cm.port = 3213
    cm.startedAt = Date.now() - 30 * 60_000 // 旧实例 A 30 分钟前启动
    cm.bootPhase = 'loading'
    cm._probePortOpen = async () => true
    let firstResolve = null
    let callNo = 0
    cm._fetchReadyOk = () => {
      callNo++
      if (callNo === 1) return new Promise((resolve) => { firstResolve = resolve })
      return Promise.resolve(true) // 若错误 continue 去探 B，就会拿到 true
    }

    const pending = cm.waitReady(5000)
    await waitFor(() => firstResolve !== null, { timeout: 1000, label: '旧 waitReady 进入在途探测' })
    // 新实例 B 挂载并启动了自己的 _startReadyProbe（递增 readyProbeSeq、替换 process 句柄）
    cm.process = { pid: 202 }
    cm.readyProbeSeq++
    cm.readyProbeStopped = false
    cm.ready = false
    cm.bootPhase = 'loading'
    cm.startedAt = Date.now()
    firstResolve(false)
    const r = await pending

    assertEq(r.ready, false, '旧 waitReady 不跨代到新实例 B 继续等/提前宣告 B 就绪')
    assertEq(cm.getStatus().ready, false, '旧 waitReady 不得替新实例 B 置 ready=true（由 B 自己的探针负责）')
    assert(!existsSync(join(sandbox, 'cache', 'startup-stats.json')), '不得把 A 的 30 分钟旧 startAt 写成冷启动样本')

    // 第二轮：_probePortOpen 在途期间实例被替换，也不能替 B 切阶段/继续等
    const cm2 = new ClawManager({
      getDataDir: () => sandbox,
      getNodePath: () => process.execPath,
      getConfig: () => ({ port: 3213 })
    })
    cm2.process = { pid: 301 }
    cm2.port = 3213
    cm2.startedAt = Date.now() - 30 * 60_000
    cm2.bootPhase = 'spawning'
    cm2.ready = false
    cm2._fetchReadyOk = async () => false
    let resolveProbe = null
    cm2._probePortOpen = () => new Promise((resolve) => { resolveProbe = resolve })
    const pending2 = cm2.waitReady(5000)
    await waitFor(() => resolveProbe !== null, { timeout: 1000, label: '旧 waitReady 进入端口探测等待' })
    cm2.process = { pid: 402 }
    cm2.startedAt = Date.now()
    cm2.bootPhase = 'spawning'
    resolveProbe(true)
    const r2 = await pending2
    assertEq(r2.ready, false, '端口探测在途期间被替换，旧 waitReady 立即退出')
    assertEq(cm2.bootPhase, 'spawning', '不得替新实例 B 切换启动阶段')
    assert(!existsSync(join(sandbox, 'cache', 'startup-stats.json')), '第二轮也不得写冷启动样本')
    cm2.process = undefined
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    cm.process = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '跨实例替换时旧 waitReady 立即按失效退出，不碰 B 状态与样本'
})

await rec.check('adopt-health-watch-tolerates-stall', '复用健康巡检：PID 活着时多次 /health 超时不摘除复用、不删 runtime 文件；旧 pid 迟到响应不误清新 pid', async () => {
  const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-adopt-watch-'))
  mkdirSync(join(sandbox, 'cache'), { recursive: true })
  const runtimeFile = join(sandbox, 'cache', 'gateway-runtime.json')
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 3213,
      startedAt: Date.now() - 60_000,
      detached: true,
      dshHome: 'C:/fake-dsh',
      nodeIntegrity: 'medium',
      logFile: join(sandbox, 'gw.log'),
      acpHomeEnv: { CODEX_HOME: 'C:/fake-codex' }
    })
  )

  // 拦截 setInterval/clearInterval：捕获真实健康巡检回调手动触发，不真等 30s、不留真实 interval 挂进程
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const intervals = []
  globalThis.setInterval = (cb) => {
    const handle = { cb, tag: 'fake-interval' }
    intervals.push(handle)
    return handle
  }
  globalThis.clearInterval = () => undefined

  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213, keepGatewayOnQuit: true })
  })
  let healthMode = 'ok'
  let deferredResolve = null
  let pidAlive = true
  let oldPidAlive = true
  let readyFlag = false
  try {
    cm._fetchHealthOk = () => {
      if (healthMode === 'ok') return Promise.resolve(true)
      if (healthMode === 'fail') return Promise.resolve(false)
      return new Promise((resolve) => {
        deferredResolve = resolve
      })
    }
    cm._fetchReadyOk = async () => readyFlag
    cm._isPidAlive = (p) => (p === 4321 ? oldPidAlive : pidAlive)
    cm._findPidListeningOnPort = async () => 4321
    cm._readDshHome = () => 'C:/fake-dsh'
    cm._readAcpHomeEnv = () => ({ CODEX_HOME: 'C:/fake-codex' })
    cm._startGatewayLogTails = () => undefined
    cm._stopGatewayLogTails = () => undefined

    const adopted = await cm.adoptRunningGateway()
    assertEq(adopted, true, '初始 /health 通、/ready 未通时复用成功')
    assert(intervals.length >= 1, '复用后启动了真实 _startAdoptedHealthWatch 定时器')
    const firstTick = intervals[0].cb

    // 模拟插件物化主线程 stall：连续 3 次健康巡检超时（1.5s /health false），但进程一直活着
    healthMode = 'fail'
    for (let i = 0; i < 3; i++) {
      firstTick()
      await sleep(15)
    }
    assertEq(cm.getStatus().running, true, '进程仍存活时多次 HTTP 超时不得标为未运行')
    assertEq(cm.adoptedPid, 4321, 'adoptedPid 不得被清掉')
    assert(existsSync(runtimeFile), 'gateway-runtime.json 不得在健康但忙碌的复用期被删')

    // 恢复健康并完成插件加载：仍能正常晋升 ready（证明后台 /ready 探针没被错误停掉）
    healthMode = 'ok'
    readyFlag = true
    await waitFor(() => cm.getStatus().ready === true, { timeout: 3000, label: 'stall 恢复后晋升 ready' })

    // 在途旧 pid 巡检迟到响应：adoptedPid 已切到新 pid，旧响应不得清掉新 pid
    cm._stopAdoptedHealthWatch()
    healthMode = 'deferred'
    cm._startAdoptedHealthWatch()
    const secondTick = intervals.at(-1).cb
    secondTick()
    await waitFor(() => deferredResolve !== null, { timeout: 1000, label: '巡检发出在途健康请求' })
    cm.adoptedPid = 5555
    // 关键：旧 pid 进程此时已死，但新 pid（5555）仍存活；若没有 pid 归属守卫，
    // 旧请求的迟到 false 会走到 _isPidAlive(旧 pid)=false 分支把新 adoptedPid=5555 误清掉。
    oldPidAlive = false
    deferredResolve(false)
    await sleep(20)
    assertEq(cm.adoptedPid, 5555, '旧 pid 的迟到 false 响应不得清新 pid 的 adoptedPid')

    // 进程真的退出（_isPidAlive false + /health false）：正常清理复用状态与 runtime 文件
    healthMode = 'fail'
    pidAlive = false
    cm.adoptedPid = 5555
    // 重启一次 watch 拿当前 interval 对应的干净回调
    cm._startAdoptedHealthWatch()
    const liveTick = intervals.at(-1).cb
    liveTick()
    await sleep(20)
    assertEq(cm.getStatus().running, false, '进程确认死亡后标为未运行')
    assertEq(cm.adoptedPid, undefined, '进程确认死亡后清 adoptedPid')
    assert(!existsSync(runtimeFile), '进程确认死亡后清理 runtime 文件')
  } finally {
    cm._stopAdoptedHealthWatch()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    cm.adoptedPid = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '存活容忍 stall / 迟到响应代际保护 / 死亡正常回收'
})

await rec.check('adopt-health-watch-timeout', '复用健康巡检：连续失败超过阈值终止复用；端口 owner 不一致立即标记未运行', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-adopt-timeout-'))
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const intervals = []
  globalThis.setInterval = (cb) => {
    const handle = { cb }
    intervals.push(handle)
    return handle
  }
  globalThis.clearInterval = () => undefined
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213, keepGatewayOnQuit: true })
  })
  try {
    cm.adoptedPid = 4321
    cm.port = 3213
    cm._fetchHealthOk = async () => false
    cm._isPidAlive = () => true
    let owner = 4321
    cm._findPidListeningOnPort = async () => owner
    let killed = 0
    cm._killAdoptedProcess = async () => {
      killed += 1
      return true
    }
    cm._startGatewayLogTails = () => undefined
    cm._stopGatewayLogTails = () => undefined
    cm._clearGatewayRuntime = () => undefined
    cm.adoptedUnhealthyTimeoutMs = 0
    cm._startAdoptedHealthWatch()
    intervals.at(-1).cb()
    await sleep(30)
    assertEq(cm.adoptedPid, undefined, '连续健康失败超阈值后清 adoptedPid')
    assertEq(cm.getStatus().running, false, '超阈值后标记未运行')
    assertEq(killed, 1, '失联复用进程被终止一次')

    cm.adoptedPid = 5555
    cm.adoptedUnhealthyTimeoutMs = 60_000
    owner = 9999
    killed = 0
    cm._startAdoptedHealthWatch()
    intervals.at(-1).cb()
    await sleep(30)
    assertEq(cm.adoptedPid, undefined, '端口 owner 不一致时立即清 adoptedPid')
    assertEq(killed, 0, '不杀其它进程的 pid')

    // owner 未知（端口空出/解析不到）时超阈值只清状态，不按裸 pid 杀进程
    cm.adoptedPid = 6666
    owner = undefined
    killed = 0
    cm.adoptedUnhealthyTimeoutMs = 0
    cm._startAdoptedHealthWatch()
    intervals.at(-1).cb()
    await sleep(30)
    assertEq(cm.adoptedPid, undefined, 'owner 未知时超阈值也清 adoptedPid')
    assertEq(killed, 0, 'owner 未知时不得按裸 PID 杀进程')
  } finally {
    cm._stopAdoptedHealthWatch()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    cm.adoptedPid = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '连续失败上界 / 端口 owner 复核 ✓'
})

await rec.check('wait-ready-stale-after-stop', 'waitReady 跨 stop() 的迟到 true 不晋升、不发 running:true 事件、不写冷启动耗时样本', async () => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const sandbox = mkdtempSync(join(os.tmpdir(), 'umi-wait-stale-stop-'))
  const cm = new ClawManager({
    getDataDir: () => sandbox,
    getNodePath: () => process.execPath,
    getConfig: () => ({ port: 3213, keepGatewayOnQuit: true })
  })
  try {
    cm.adoptedPid = 4321
    cm.port = 3213
    cm.startedAt = Date.now() - 3_600_000 // 1 小时前启动的后台网关
    cm.bootPhase = 'loading'
    cm.ready = false
    cm.readyProbeStopped = false
    cm._killAdoptedProcess = async () => true
    cm._stopGatewayLogTails = () => undefined
    cm._stopAdoptedHealthWatch = () => undefined
    let resolveReady = null
    cm._fetchReadyOk = () =>
      new Promise((resolve) => {
        resolveReady = resolve
      })

    let stopped = false
    const lateRunningTrue = []
    cm.on('statusChange', (running) => {
      if (stopped && running === true) lateRunningTrue.push(running)
    })

    const pending = cm.waitReady(8000)
    await waitFor(() => resolveReady !== null, { timeout: 2000, label: 'waitReady 已进入在途探测' })
    await cm.stop()
    stopped = true
    resolveReady(true)
    const r = await pending

    assertEq(r.ready, false, 'stop 完成后迟到的 /ready true 不得让 waitReady 返回 ready=true')
    assertEq(cm.getStatus().ready, false, '实例 ready 保持 false')
    assertEq(cm.getStatus().bootPhase, 'idle', 'bootPhase 保持 idle')
    assert(!existsSync(join(sandbox, 'cache', 'startup-stats.json')), '不得把 1 小时假样本写进 startup-stats.json')
    assertEq(lateRunningTrue.length, 0, 'stop 之后不得再发 running=true 的 statusChange')
  } finally {
    cm.readyProbeStopped = true
    cm.readyProbeSeq++
    cm.adoptedPid = undefined
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '迟到响应被代际/句柄复核拦截，零状态与样本污染'
})

// ── 结果 ─────────────────────────────────────────────────────────────────────

const result = rec.toJSON({ entry: clawPath })
writeJson(join(process.cwd(), 'test', 'accept-result-maintenance.json'), result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
