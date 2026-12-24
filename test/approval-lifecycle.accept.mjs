// test/approval-lifecycle.accept.mjs —— 审批 pending 生命周期 golden（停用/断线/超时/重连）
//
// 为什么单独一套：pending 是"用户正在做安全决定"的状态机。停用闸门、路由断线、resolve
// 超时、重连 list 重发这四条路径一旦分叉，UI 会出现「停用后仍挂着审批」「断线后角标不回零」
// 「超时静默」「重连重复弹通知/幽灵 pending」——现有 approval-route / approval-notify 只覆盖
// 单点，没有把生命周期串起来断言。
//
// 口径：fake child（EventEmitter 模拟 resources/approval-route.mjs 的 stdout 控制行）+
// fake route；不启动网关、不实际 spawn 子进程。断言打真源码（bundleEntry 后 import）。
//
// 事件序按真实 helper 回放（resources/approval-route.mjs:152-158）：连接成功先 `reset`，
// 再按 list 逐条 `requested`，最后才 `ready`；WS close 是 `offline` + `reset` 双事件。
// 已知边界：`requested` 早于 `ready` 时宿主 connected 仍为 false，这一小段窗口内
// `approvals:list` / `approvals:resolve` 会回落 CLI（approvals.ts:46-70）；L2 按现状断言
// （resolve 明确"未连接"而不是超时），是否在该窗口缓冲留待 P0-2。

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const routeMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalRoute.ts', 'approval-lifecycle-route.mjs')).href)
const ipcMod = await import(pathToFileURL(bundleEntry('electron/main/ipc/host/approvals.ts', 'approval-lifecycle-ipc.mjs')).href)
const notifierMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalNotifier.ts', 'approval-lifecycle-notifier.mjs')).href)
const { createApprovalRoute } = routeMod
const { registerApprovalIpc, APPROVAL_CHANNELS } = ipcMod
const { createApprovalNotifier } = notifierMod

const r = new Recorder('审批 pending 生命周期（停用 / 断线退出 / 超时 / 重连去重）')

const DISCONNECT_MSG = '审批路由已断开，结果未知，请刷新确认'

function entry(id, summary = '写入文件 — 目标：a.txt', createdAtMs = 1) {
  return {
    id,
    kind: 'plugin',
    summary,
    summaryTruncated: false,
    createdAtMs,
    expiresAtMs: createdAtMs + 120_000,
    agent: 'main',
    session: 'conv:plugin:demo:default'
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** fake child：approvalRoute 只用到 stdout/stderr/stdin 的 EventEmitter + stdin.write + kill */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => undefined
  child.stderr.setEncoding = () => undefined
  child.stdin = new EventEmitter()
  child.stdin.lines = []
  child.stdin.write = (line) => {
    child.stdin.lines.push(line)
    return true
  }
  child.kill = () => {
    child.killed = true
  }
  return child
}

/** 模拟 resources/approval-route.mjs 往 stdout 写一行一行 JSON 控制消息 */
function emitLine(child, payload) {
  child.stdout.emit('data', `${JSON.stringify(payload)}\n`)
}

function makeRoute({ child, onPendingChange, resolveTimeoutMs, restartDelayMs = 60_000 }) {
  const spawns = []
  const route = createApprovalRoute({
    nodePath: () => 'C:/runtime/node.exe',
    scriptPath: () => 'C:/resources/approval-route.mjs',
    gatewayUrl: () => 'ws://127.0.0.1:3213',
    gatewayToken: () => 'token',
    openClawPackageJson: () => 'C:/openclaw/package.json',
    spawn: (command, args, options) => {
      spawns.push({ command, args, options })
      return child
    },
    onPendingChange,
    resolveTimeoutMs,
    restartDelayMs
  })
  return { route, spawns }
}

/** 按真实 helper 的首次连接/重连序回放：reset → requested* → ready */
function connect(child, { connId = 'c1', capable = true, entries = [] } = {}) {
  emitLine(child, { type: 'reset' })
  for (const item of entries) emitLine(child, { type: 'requested', entry: item })
  emitLine(child, { type: 'ready', capable, connId })
}

/** IPC 测试用的 fake host registrar */
function fakeIpcRegistrar() {
  const handlers = new Map()
  return { handlers, handle: (channel, listener) => handlers.set(channel, listener) }
}

// ── L1 停用闸门：deny 全部 settle 后才写 enabled=false；失败不阻塞、不发假成功 ──
await r.check('L1', '停用闸门：deny 全部 settle 后才写配置；单个失败不阻塞且不发假成功', async () => {
  const pending = new Map([
    ['plugin:l1-a', entry('plugin:l1-a', '写入文件', 3)],
    ['plugin:l1-b', entry('plugin:l1-b', '删除文件', 2)],
    ['plugin:l1-c', entry('plugin:l1-c', '改配置', 1)]
  ])
  const calls = []
  const pendingAtGate = []
  const route = {
    status: () => ({ connected: true, capable: true, connId: 'c1', pending: pending.size, lastError: '' }),
    list: () => [...pending.values()],
    // 模拟真实 route.resolve：要等子进程回 resolve-result 才 settle。
    // 若这里同步删除，approvals.ts 的 await 被去掉（fire-and-forget）也测不出来。
    resolve: async (id, decision) => {
      calls.push(`resolve:${id}:${decision}`)
      await tick(1)
      if (id === 'plugin:l1-b') return { ok: false, message: 'rpc failed' }
      if (id === 'plugin:l1-c') throw new Error('stdin 已关闭')
      pending.delete(id)
      return { ok: true }
    }
  }
  const ipc = fakeIpcRegistrar()
  const gateCalls = []
  registerApprovalIpc(ipc, {
    client: {
      list: async () => ({ ok: true, approvals: [] }),
      resolve: async () => ({ ok: true }),
      gateStatus: () => ({ enabled: true, loadPathPresent: true, entryPresent: true })
    },
    route,
    setGate: async (enabled) => {
      gateCalls.push(enabled)
      calls.push(`setGate:${enabled}`)
      // 写配置这一刻还没 settle 的 pending 数：fire-and-forget 会 > 0
      pendingAtGate.push(pending.size)
      return { ok: true }
    }
  })

  const res = await ipc.handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: false })
  assertEq(res.ok, true, '停用成功')
  assertEq(gateCalls.length, 1, '只写一次配置')
  assertEq(gateCalls[0], false, '写 enabled=false')

  const denied = calls.filter((line) => line.startsWith('resolve:'))
  assertEq(denied.length, 3, '每个 pending 都尝试 deny')
  assert(denied.every((line) => line.endsWith(':deny')), '只 deny，不允许停用前顺手 allow')
  const deniedIds = new Set(denied.map((line) => line.slice('resolve:'.length, -':deny'.length)))
  assertEq(deniedIds.size, 3, '不重复、不遗漏 pending id')
  assertEq(calls.indexOf('setGate:false'), calls.length - 1, '先 deny 全部 pending，最后才写配置')
  assertEq(pendingAtGate[0], 2, '写配置时未成功的 2 条仍在 → 所有 resolve 已 settle（锁住 await，不容 fire-and-forget）')

  // 单个 rpc 失败不能阻塞停用，也不能把没真 deny 成功的条目假清空（用户仍需看到并可重试）
  assertEq(pending.size, 2, '失败/抛错的 2 条保留（不静默丢失）')
  assert(pending.has('plugin:l1-b') && pending.has('plugin:l1-c'), '保留的是未确认成功的 id')
  const status = await ipc.handlers.get(APPROVAL_CHANNELS.status)({})
  assertEq(status.data.pending, 2, 'status 与实际 pending 一致')

  // 正常路径（全部 deny 成功）：停用后不再挂任何审批
  const pending2 = new Map([
    ['plugin:l1-x', entry('plugin:l1-x')],
    ['plugin:l1-y', entry('plugin:l1-y')]
  ])
  let gate2 = 0
  const pending2AtGate = []
  const ipc2 = fakeIpcRegistrar()
  registerApprovalIpc(ipc2, {
    client: {
      list: async () => ({ ok: true, approvals: [] }),
      resolve: async () => ({ ok: true }),
      gateStatus: () => ({ enabled: true, loadPathPresent: true, entryPresent: true })
    },
    route: {
      status: () => ({ connected: true, capable: true, connId: 'c1', pending: pending2.size, lastError: '' }),
      list: () => [...pending2.values()],
      resolve: async (id) => {
        await tick(1)
        pending2.delete(id)
        return { ok: true }
      }
    },
    setGate: async () => {
      gate2 += 1
      pending2AtGate.push(pending2.size)
      return { ok: true }
    }
  })
  const ok = await ipc2.handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: false })
  assertEq(ok.ok, true, '全部 deny 成功时停用成功')
  assertEq(gate2, 1, '写配置一次')
  assertEq(pending2AtGate[0], 0, '写配置前全部 pending 已被 deny 清掉（不允许停用后还挂着审批）')
  assertEq(pending2.size, 0, '停用后 pending 清空')
  const list = await ipc2.handlers.get(APPROVAL_CHANNELS.list)({})
  assertEq(list.data.source, 'route', '路由仍连着时列表走 route')
  assertEq(list.data.approvals.length, 0, '停用后列表为空')
  return 'deny 先 settle 再写配置 / 失败保留 / 全成功清空 ✓'
})

// ── L2 断线/退出：pending 清空、角标归零、resolve 不可投递；在途请求立即收口 ──
await r.check('L2', '断线/退出：pending 清空 + 角标归零 + resolve 不可投递；在途 resolve/gate-check 立即收口', async () => {
  const child = fakeChild()
  const counts = []
  const notifies = []
  const snapshots = []
  const notifier = createApprovalNotifier({
    notify: (payload) => notifies.push(payload),
    onCount: (count) => counts.push(count)
  })
  const { route } = makeRoute({
    child,
    onPendingChange: (entries) => {
      snapshots.push(entries.map((item) => item.id).join(','))
      notifier.update(entries)
    }
  })
  route.start()
  // 真实序：reset → requested* → ready（ready 之前 connected=false）
  connect(child, { entries: [entry('plugin:l2-a'), entry('plugin:l2-b')] })
  assertEq(route.list().length, 2, '连接后 2 条 pending')
  assertEq(counts.at(-1), 2, '角标 2')
  assertEq(notifies.length, 2, '两个新 id 各通知一次；同快照批量合并由 approval-notify N1 覆盖')

  const denied = route.resolve('plugin:l2-a', 'deny')
  await tick()
  emitLine(child, { type: 'resolve-result', id: 'plugin:l2-a', ok: true })
  assertEq((await denied).ok, true, '断线前 resolve 成功')
  assertEq(route.list().length, 1, '成功后 pending 剩 1 条')

  // 网关/WS 断线（子进程 offline）：pending 清空、角标归零、gate-check 立即 false
  const gateCheck = route.checkGateLoaded(5000)
  await tick()
  emitLine(child, { type: 'offline' })
  const gateChecked = await Promise.race([gateCheck, tick(1000).then(() => 'timeout')])
  assertEq(gateChecked, false, 'offline 时 gate-check 立即收口 false（不空等 8s）')
  assertEq(route.status().connected, false, 'offline 后 connected=false')
  assertEq(route.status().pending, 0, 'offline 后 status.pending=0')
  assertEq(route.list().length, 0, 'offline 清空 pending')
  assertEq(snapshots.at(-1), '', 'offline 推空快照')
  assertEq(counts.at(-1), 0, 'UI 角标归零')
  assertEq(notifies.length, 2, '断线不弹新通知')
  // 真实 helper 在 offline 后还会补一条 reset（approval-route.mjs:184-187）
  emitLine(child, { type: 'reset' })
  assertEq(route.list().length, 0, 'offline 之后的 reset 仍为空（双事件不闪回）')
  assertEq(counts.at(-1), 0, '双事件角标仍为 0')
  const linesBefore = child.stdin.lines.length
  const rejected = await route.resolve('plugin:l2-b', 'deny')
  assertEq(rejected.ok, false, '断线后 resolve 拒绝')
  assert(rejected.message.includes('未连接') && rejected.message.includes('不可投递'), '明确提示"路由未连接/不可投递"')
  assertEq(child.stdin.lines.length, linesBefore, '断线后不再往 stdin 写 resolve')

  // 重连 refresh 窗口（真实序 requested 早于 ready）：pending 可见但 resolve 明确未连接，不静默挂起
  connect(child, { connId: 'c2', entries: [entry('plugin:l2-c')] })
  assertEq(route.status().connected, true, '重连后 ready → connected')
  assertEq(route.list().length, 1, '重连后 pending 恢复 1 条')
  assertEq(counts.at(-1), 1, '重连角标回到 1')
  assertEq(notifies.length, 3, '重连补入的新 id 只通知一次（同 id 重发不重复见 L4 专项）')
  const cResolve = route.resolve('plugin:l2-c', 'deny')
  await tick()
  assertEq(child.stdin.lines.at(-1).includes('"id":"plugin:l2-c"'), true, 'ready 后 resolve 写入子进程')
  emitLine(child, { type: 'resolve-result', id: 'plugin:l2-c', ok: true })
  assertEq((await cResolve).ok, true, 'ready 后 resolve 成功')
  assertEq(route.list().length, 0, '成功后 pending 清空')
  // 下一轮重连窗口：真实序 offline → reset → requested，ready 之前先尝试 resolve
  emitLine(child, { type: 'offline' })
  emitLine(child, { type: 'reset' })
  emitLine(child, { type: 'requested', entry: entry('plugin:l2-d') })
  assertEq(route.status().connected, false, 'refresh 窗口内 connected 仍为 false')
  assertEq(route.list().length, 1, 'refresh 窗口内 pending 已入列')
  assertEq(counts.at(-1), 1, 'refresh 窗口内角标已变 1')
  const duringRefresh = await route.resolve('plugin:l2-d', 'deny')
  assertEq(duringRefresh.ok, false, 'refresh 窗口内 resolve 明确未连接（不静默挂到 20s 超时）')
  assert(duringRefresh.message.includes('未连接'), '窗口内文案说明未连接')
  emitLine(child, { type: 'ready', capable: true, connId: 'c3' })
  assertEq(route.status().connected, true, 'ready 后恢复可投递')
  const afterRefresh = route.resolve('plugin:l2-d', 'deny')
  await tick()
  assertEq(child.stdin.lines.at(-1).includes('"id":"plugin:l2-d"'), true, 'ready 后 resolve 写入子进程')
  emitLine(child, { type: 'resolve-result', id: 'plugin:l2-d', ok: true })
  assertEq((await afterRefresh).ok, true, 'ready 后 resolve 成功')
  assertEq(route.list().length, 0, '成功后 pending 清空')

  // 在途 resolve 遇 offline：必须立即收口（不能靠 20s 超时），且文案说明结果未知
  emitLine(child, { type: 'requested', entry: entry('plugin:l2-e') })
  const inflight = route.resolve('plugin:l2-e', 'deny')
  await tick()
  const offlineAt = performance.now()
  emitLine(child, { type: 'offline' })
  const closed = await inflight
  assertEq(closed.ok, false, 'offline 时在途 resolve 失败')
  assert(closed.message.includes('结果未知'), '在途 resolve 文案说明结果未知（不是沉默超时）')
  assertEq(closed.message, DISCONNECT_MSG, '统一收口语义：已断开 + 结果未知 + 请刷新')
  assert(performance.now() - offlineAt < 1000, '在途 resolve 立即收口（不等 20s 默认超时）')
  assertEq(route.status().pending, 0, 'offline 时在途 resolve 收口后 pending 仍清空')

  // close（子进程崩溃/被退出）：在途 resolve 与 gate-check 同样立即收口
  connect(child, { connId: 'c4', entries: [entry('plugin:l2-f')] })
  const closeGate = route.checkGateLoaded(5000)
  const closeInflight = route.resolve('plugin:l2-f', 'deny')
  await tick()
  const closeAt = performance.now()
  child.emit('close')
  const closeChecked = await Promise.race([closeGate, tick(1000).then(() => 'timeout')])
  const closeResult = await closeInflight
  assertEq(closeChecked, false, 'close 时 gate-check 立即 false')
  assertEq(closeResult.ok, false, 'close 时在途 resolve 失败')
  assert(closeResult.message.includes('结果未知'), 'close 在途 resolve 同样说明结果未知')
  assert(performance.now() - closeAt < 1000, 'close 在途 resolve 立即收口')
  assertEq(route.status().pending, 0, 'close 清空 pending')
  assertEq(counts.at(-1), 0, 'close 后角标归零')
  route.stop()

  // 应用退出（before-quit → stop）：pending 清空、杀子进程、在途 resolve/gate-check 立即收口
  const child2 = fakeChild()
  const snapshots2 = []
  const { route: route2 } = makeRoute({
    child: child2,
    onPendingChange: (entries) => snapshots2.push(entries.map((item) => item.id).join(','))
  })
  route2.start()
  connect(child2, { connId: 'c5', entries: [entry('plugin:l2-g')] })
  assertEq(route2.status().pending, 1, '退出前 1 条 pending')
  const stopGate = route2.checkGateLoaded(5000)
  const stopInflight = route2.resolve('plugin:l2-g', 'deny')
  await tick()
  const stopAt = performance.now()
  route2.stop()
  assertEq(await Promise.race([stopGate, tick(1000).then(() => 'timeout')]), false, 'stop 时 gate-check 立即 false')
  const stopResult = await stopInflight
  assertEq(stopResult.ok, false, 'stop 时在途 resolve 失败')
  assertEq(stopResult.message, DISCONNECT_MSG, 'stop 收口文案一致')
  assert(performance.now() - stopAt < 1000, 'stop 时在途 resolve 立即收口')
  assertEq(child2.killed, true, 'stop 杀掉路由子进程')
  assertEq(route2.status().pending, 0, 'stop 清空 pending')
  assertEq(snapshots2.at(-1), '', 'stop 推空快照（角标归零）')
  const afterStop = await route2.resolve('plugin:l2-g', 'deny')
  assertEq(afterStop.ok, false, '退出后 resolve 不可投递')
  assertEq(route2.status().capable, false, 'stop 后 capable 也归 false（不留半连接状态）')

  // ready capable=false（list 能力探测失败）：不可投递，不能留幽灵 pending 或角标
  const child3 = fakeChild()
  const counts3 = []
  const { route: route3 } = makeRoute({
    child: child3,
    onPendingChange: (entries) => counts3.push(entries.length)
  })
  route3.start()
  emitLine(child3, { type: 'reset' })
  emitLine(child3, { type: 'requested', entry: entry('plugin:l2-h') })
  assertEq(route3.list().length, 1, 'ready 之前 requested 仍先入列（还不知道能力）')
  emitLine(child3, { type: 'ready', capable: false, connId: 'c6' })
  assertEq(route3.status().connected, false, 'capable=false → connected=false')
  assertEq(route3.status().capable, false, 'capable=false')
  assertEq(route3.list().length, 0, 'ready 探测不可投递后清掉刷新期残留的 pending（无幽灵条目）')
  assertEq(counts3.at(-1), 0, '不可投递时角标归零')
  emitLine(child3, { type: 'requested', entry: entry('plugin:l2-i') })
  assertEq(route3.list().length, 0, '已知不可投递时忽略 requested（不产生无法处理的 pending）')
  const ghostResolve = await route3.resolve('plugin:l2-i', 'deny')
  assertEq(ghostResolve.ok, false, 'capable=false 时 resolve 拒绝')
  assert(ghostResolve.message.includes('未连接'), '不可投递文案明确')
  route3.stop()
  return 'offline/close/stop + 在途收口 + ready 不可投递 + 真实重连序 ✓'
})

// ── L3 超时：返回"结果未知，请刷新确认"；不能静默；迟到结果仍清理；默认 20s 不被悄悄改小 ──
await r.check('L3', 'resolve 超时：明确"结果未知"、pending 不静默移除、迟到结果清理、默认值有锁', async () => {
  const child = fakeChild()
  const { route } = makeRoute({ child, resolveTimeoutMs: 30 })
  route.start()
  connect(child, { connId: 'c1', entries: [entry('plugin:l3-a')] })

  const startedAt = performance.now()
  // watchdog：若超时 setTimeout 被整段删掉，这里 2s 返回 sentinel，而不是让整套验收挂死
  const timedRaw = await Promise.race([
    route.resolve('plugin:l3-a', 'deny'),
    tick(2000).then(() => ({ timeboxed: true }))
  ])
  const elapsed = performance.now() - startedAt
  assert(!timedRaw.timeboxed, 'resolve 必须在 2s 内返回（超时机制被删会变红，而不是挂死）')
  const timed = timedRaw
  assertEq(timed.ok, false, '超时返回失败（不能假装成功）')
  assert(timed.message.includes('结果未知'), '文案明确"结果未知"')
  assert(timed.message.includes('刷新'), '文案提示刷新确认，不能静默')
  assert(elapsed >= 20 && elapsed < 2000, '按注入超时触发（验收不真等 20 秒）')
  assertEq(child.stdin.lines.length, 1, '超时只写一次 resolve 控制行')
  assertEq(route.list().length, 1, '超时不能静默移除 pending（用户仍需看到并确认）')

  // 超时后迟到的 resolve-result：waiter 已失效，但 pending 仍必须被清理（否则产生幽灵 pending）
  emitLine(child, { type: 'resolve-result', id: 'plugin:l3-a', ok: true })
  assertEq(route.list().length, 0, '迟到 resolve-result 清掉 pending，无幽灵条目')

  // 超时后同一 id 重试：失败结果保留 pending，成功后才移除（决定没生效不能假 resolve）
  emitLine(child, { type: 'requested', entry: entry('plugin:l3-b') })
  const retryFailed = route.resolve('plugin:l3-b', 'deny')
  await tick()
  emitLine(child, { type: 'resolve-result', id: 'plugin:l3-b', ok: false, message: 'rpc failed' })
  const failedResult = await retryFailed
  assertEq(failedResult.ok, false, '重试失败返回 false')
  assertEq(route.list().length, 1, '失败的决定不移除 pending（可重试，无假 resolve）')
  const retryOk = route.resolve('plugin:l3-b', 'deny')
  await tick()
  emitLine(child, { type: 'resolve-result', id: 'plugin:l3-b', ok: true })
  assertEq((await retryOk).ok, true, '重试成功')
  assertEq(route.list().length, 0, '成功后才移除')
  route.stop()

  // 默认超时（不注入）：锁住"默认是 20s 量级、不是毫秒级"，且退出时立即收口不等超时
  const child2 = fakeChild()
  const { route: route2 } = makeRoute({ child: child2 })
  route2.start()
  connect(child2, { connId: 'c2', entries: [entry('plugin:l3-c')] })
  let defaultSettled = false
  const defaultResolve = route2.resolve('plugin:l3-c', 'deny').then((value) => {
    defaultSettled = true
    return value
  })
  await tick(1500)
  assertEq(defaultSettled, false, '默认超时不是 1.5s 内（真实默认 20s，防止被悄悄改成几百毫秒）')
  const stopAt = performance.now()
  route2.stop()
  const stopResult = await defaultResolve
  assertEq(stopResult.ok, false, '退出时在途 resolve 失败')
  assertEq(stopResult.message, DISCONNECT_MSG, '退出时按断线收口，而不是等超时')
  assert(performance.now() - stopAt < 1000, '退出收口不等默认 20s')

  // IPC 透传：超时不是 success 信封，而是可读的 DB_ERROR（渲染端按 code 分支）
  const ipc = fakeIpcRegistrar()
  registerApprovalIpc(ipc, {
    client: {
      list: async () => ({ ok: true, approvals: [] }),
      resolve: async () => ({ ok: true }),
      gateStatus: () => ({ enabled: true, loadPathPresent: true, entryPresent: true })
    },
    route: {
      status: () => ({ connected: true, capable: true, connId: 'c1', pending: 1, lastError: '' }),
      list: () => [entry('plugin:l3-a')],
      resolve: async () => ({ ok: false, message: '审批提交超时，结果未知，请刷新确认' })
    }
  })
  const envelope = await ipc.handlers.get(APPROVAL_CHANNELS.resolve)({}, { id: 'plugin:l3-a', decision: 'allow-once' })
  assertEq(envelope.ok, false, 'IPC 超时是失败信封')
  assertEq(envelope.error.code, 'DB_ERROR', '错误码可分支')
  assert(envelope.error.message.includes('结果未知'), 'IPC 保留"结果未知"文案')
  return '超时文案 / pending 保留 / 迟到清理 / 重试 / 默认值 / IPC 信封 ✓'
})

// ── L4 重连/重复：真实重连序下 list 重发不重复通知、不产生幽灵 pending ──
await r.check('L4', '重连/重复：真实 reset→requested→ready 序下 list 重发不重复通知、无幽灵 pending', async () => {
  const child = fakeChild()
  const counts = []
  const notifies = []
  const notifier = createApprovalNotifier({
    notify: (payload) => notifies.push(payload),
    onCount: (count) => counts.push(count)
  })
  const { route } = makeRoute({ child, onPendingChange: (entries) => notifier.update(entries) })
  route.start()
  connect(child, { connId: 'c1', entries: [entry('plugin:l4-a')] })
  assertEq(route.list().length, 1, '首次收到 1 条')
  assertEq(notifies.length, 1, '首次弹一条通知')
  assertEq(counts.at(-1), 1, '角标 1')

  // 重连脚本行为：reset 清空 → 按官方 list 重发同一个 id → ready（不能重复通知/不能变两条）
  connect(child, { connId: 'c2', entries: [entry('plugin:l4-a')] })
  assertEq(route.list().length, 1, '同一 id 重发仍是 1 条（无幽灵 pending）')
  assertEq(counts.at(-1), 1, '角标回到 1')
  assertEq(notifies.length, 1, '同一 id 重发不重复弹通知')

  emitLine(child, { type: 'requested', entry: entry('plugin:l4-a', '写入文件（摘要已更新）') })
  assertEq(route.list().length, 1, '重复 requested 不新增幽灵条目')
  assertEq(route.list()[0].summary, '写入文件（摘要已更新）', '同 id 以最新摘要为准')
  assertEq(notifies.length, 1, '重复 requested 不重复通知')

  emitLine(child, { type: 'requested', entry: entry('plugin:l4-b') })
  assertEq(route.list().length, 2, '新 id 正常追加')
  assertEq(notifies.length, 2, '新 id 只通知一次')
  assertEq(counts.at(-1), 2, '角标 2')

  // reset（重连脚本先清空再按 list 重发）：清空必须真的清掉，否则旧 id 会变幽灵 pending
  emitLine(child, { type: 'reset' })
  assertEq(route.list().length, 0, 'reset 清空 pending')
  assertEq(counts.at(-1), 0, 'reset 角标归零')
  emitLine(child, { type: 'requested', entry: entry('plugin:l4-a') })
  emitLine(child, { type: 'requested', entry: entry('plugin:l4-b') })
  assertEq(route.list().length, 2, 'reset 后按 list 重发恢复 2 条（不是 4 条幽灵）')
  assertEq(notifies.length, 2, 'reset 重发已通知过的 id 不再弹通知')

  // resolve 失败（ok:false）：决定没生效，pending 必须保留，用户可重试
  const failed = route.resolve('plugin:l4-a', 'deny')
  await tick()
  emitLine(child, { type: 'resolve-result', id: 'plugin:l4-a', ok: false, message: 'rpc failed' })
  const failedResult = await failed
  assertEq(failedResult.ok, false, 'resolve 失败返回 false')
  assertEq(route.list().length, 2, '失败的决定不移除 pending（避免假 resolve）')
  const retried = route.resolve('plugin:l4-a', 'deny')
  await tick()
  emitLine(child, { type: 'resolve-result', id: 'plugin:l4-a', ok: true })
  assertEq((await retried).ok, true, '重试成功')
  assertEq(route.list().length, 1, '成功后才移除')
  assertEq(counts.at(-1), 1, '角标同步')
  route.stop()
  return 'resend 去重 / 摘要更新 / 失败保留 ✓'
})

// ── L5 接线：真正的角标生产者（主进程推送 + App 订阅）与退出 stop 都必须命中 ──
await r.check('L5', '接线：pending→通知/角标、before-quit stop、App 订阅、角标 0 不显示', async () => {
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  // 行首锚定：注释掉/改成文档字符串不应再算接线
  assert(
    /^\s*onPendingChange: \(entries\) => \{[\s\S]{0,500}?approvalNotifier\.update\(entries\)/m.test(index),
    '主进程 pending 变化接 notifier（通知去重/角标）'
  )
  assert(index.includes('notification.close()'), 'pending 解决时关闭对应系统通知（防旧通知残留）')
  assert(/^\s*win\.webContents\.send\('approvals:pending', \{ count \}\)$/m.test(index), '角标数据源：主进程推送 approvals:pending')
  assert(/^\s*app\.on\('before-quit', \(\) => approvalRoute\.stop\(\)\)$/m.test(index), '退出时 stop 路由（清 pending）')

  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(/^\s*ipcRenderer\.on\('approvals:pending', handler\)$/m.test(preload), 'preload 转发 approvals:pending')
  assert(/^\s*onPending: \(cb: \(payload: \{ count: number \}\) => void\) => \{$/m.test(preload), 'preload 暴露 onPending')
  assert(preload.includes("'approvals:set-gate'"), 'preload 暴露停用入口')

  const app = readFileSync(join(repoRoot, 'src/App.vue'), 'utf8')
  assert(/^\s*approvalPushCleanup = api\.approvals\.onPending\(/m.test(app), 'App 订阅 pending 推送')
  assert(app.includes('nav-badge') && app.includes('approvalsStore.pendingCount > 0'), '侧栏角标 0 不显示')

  const store = readFileSync(join(repoRoot, 'src/stores/approvals.ts'), 'utf8')
  assert(store.includes('Number.isFinite(count) && count > 0 ? Math.floor(count) : 0'), '角标对 0/负数/非数归零')
  return 'notifier / 推送 / App 订阅 / before-quit / 角标接线 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-lifecycle.json'), result)
console.log('结果已写入 test/accept-result-approval-lifecycle.json')
process.exit(ok ? 0 : 1)
