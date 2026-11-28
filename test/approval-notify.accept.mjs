// test/approval-notify.accept.mjs —— 待审批通知 / 侧栏角标 / 点击聚焦验收
//
// 为什么单独：通知去重、批量合并、角标计数是本次新增的用户可见行为；不能用"看代码"
// 代替断言。Electron Notification 本身不进 accept（无窗口），这里测宿主 notifier 的
// 决策逻辑、route 的 pending 变化回调，以及主进程/预加载/渲染端接线。

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson, __dirname } from './_lib.mjs'

const notifierMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalNotifier.ts', 'approval-notifier.mjs')).href)
const routeMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalRoute.ts', 'approval-route-notify.mjs')).href)
const { createApprovalNotifier } = notifierMod
const { createApprovalRoute } = routeMod

const r = new Recorder('待审批通知/角标/聚焦（去重/批量/route 回调/接线）')

const entry = (id, summary) => ({ id, kind: 'plugin', summary, summaryTruncated: false, createdAtMs: 1, expiresAtMs: 2, agent: 'main', session: 's' })
const e1 = entry('plugin:e1', '写入文件 — 目标：a.txt')
const e2 = entry('plugin:e2', '删除文件 — 目标：b.txt')

// ── N1 notifier：去重、批量合并、计数、通知异常不影响计数 ──
await r.check('N1', 'createApprovalNotifier：同 id 只通知一次；批量一条；计数始终更新', async () => {
  const calls = []
  let count = -1
  const notifier = createApprovalNotifier({
    notify: (payload) => calls.push(payload),
    onCount: (value) => (count = value)
  })
  notifier.update([e1, e2])
  assertEq(count, 2, '计数=2')
  assertEq(calls.length, 1, '同一批只弹一条')
  assertEq(calls[0].approvalId, e1.id, '通知关联首个 id')
  assert(calls[0].title.includes('2 个'), '批量标题带数量')
  assert(!calls[0].body.includes('a.txt') && !calls[0].body.includes('目标'), '正文不暴露摘要/路径')
  assert(calls[0].body.includes('点击查看'), '正文给出动作提示')

  notifier.update([e1, e2])
  assertEq(calls.length, 1, '重复 list 不重复弹')
  assertEq(count, 2, '计数仍 2')

  const e3 = entry('plugin:e3', '改配置 — 目标：c.json')
  notifier.update([e1, e2, e3])
  assertEq(calls.length, 2, '新增一条只弹一条')
  assert(calls[1].title.includes('等待审批'), '单条标题')

  notifier.update([])
  assertEq(count, 0, '清空后计数=0')
  assertEq(calls.length, 2, '清空不弹通知')

  // 通知失败不影响计数/审批主流程（Logger 记录）
  const logs = []
  const failing = createApprovalNotifier({
    notify: () => { throw new Error('toast failed') },
    onCount: () => undefined,
    logger: (line) => logs.push(line)
  })
  failing.update([entry('plugin:fail', '写入文件')])
  assert(logs.length === 1 && logs[0].includes('通知失败'), '通知异常只记日志')
  return '去重/批量/计数/脱敏正文/异常 ✓'
})

// ── N2 route：pending 变化回调（requested/resolved/reset/offline） ──
await r.check('N2', 'approvalRoute onPendingChange：新增/解决/断线都推计数', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => undefined
  child.stderr.setEncoding = () => undefined
  child.stdin = new EventEmitter()
  child.stdin.write = () => undefined
  child.kill = () => undefined
  const snapshots = []
  const route = createApprovalRoute({
    nodePath: () => 'node',
    scriptPath: () => 'script',
    gatewayUrl: () => 'ws://127.0.0.1:3213',
    gatewayToken: () => 'token',
    spawn: () => child,
    onPendingChange: (entries) => snapshots.push(entries.map((item) => item.id).join(',')),
    restartDelayMs: 60_000
  })
  route.start()
  child.stdout.emit('data', `${JSON.stringify({ type: 'ready', capable: true, connId: 'c1' })}\n`)
  child.stdout.emit('data', `${JSON.stringify({ type: 'requested', entry: e1 })}\n`)
  assertEq(snapshots.at(-1), e1.id, 'requested 推送 1 条')
  child.stdout.emit('data', `${JSON.stringify({ type: 'requested', entry: e2 })}\n`)
  assertEq(snapshots.at(-1), `${e1.id},${e2.id}`, 'requested 推送 2 条')
  child.stdout.emit('data', `${JSON.stringify({ type: 'resolved', id: e1.id })}\n`)
  assertEq(snapshots.at(-1), e2.id, 'resolved 移除')
  child.stdout.emit('data', `${JSON.stringify({ type: 'reset' })}\n`)
  assertEq(snapshots.at(-1), '', 'reset 清空')
  child.stdout.emit('data', `${JSON.stringify({ type: 'requested', entry: e1 })}\n`)
  child.stdout.emit('data', `${JSON.stringify({ type: 'offline' })}\n`)
  assertEq(snapshots.at(-1), '', 'offline 清空')
  route.stop()
  return 'pending 变化 ✓'
})

// ── N3 接线：主进程通知/推送、preload、App 角标、Logs 聚焦 ──
await r.check('N3', '接线：Notification + approvals:pending/open + 侧栏角标 + 日志聚焦', async () => {
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('createApprovalNotifier'), '主进程创建 notifier')
  assert(index.includes('new Notification({ title, body, silent: true })'), '用 Electron Notification（静音）')
  assert(index.includes("'approvals:open'"), '通知点击发 approvals:open')
  assert(index.includes("'approvals:pending'"), '计数推送 approvals:pending')
  assert(index.includes('onPendingChange'), 'route 接 pending 变化')
  assert(index.includes('silent: true') && index.includes('正文不含摘要'), '安全通知口径（静音/正文不含摘要）')

  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'approvals:pending'") && preload.includes('onPending'), 'preload onPending')
  assert(preload.includes("'approvals:open'") && preload.includes('onOpen'), 'preload onOpen')

  const app = readFileSync(join(repoRoot, 'src/App.vue'), 'utf8')
  assert(app.includes('useApprovalsStore'), 'App 使用全局 store')
  assert(app.includes('nav-badge') && app.includes('approvalsStore.pendingCount'), '侧栏角标')
  assert(app.includes("router.push('/logs')"), '通知点击跳日志')
  assert(app.includes('onOpen') && app.includes('onPending'), 'App 订阅推送')

  const logs = readFileSync(join(repoRoot, 'src/views/Logs.vue'), 'utf8')
  assert(logs.includes('data-approval-id'), '审批项带 id')
  assert(logs.includes('focusApprovalFromNotice') && logs.includes('scrollIntoView'), '聚焦并滚动')
  assert(logs.includes('approval-focus'), '高亮样式')
  assert(logs.includes('setPendingCount'), '列表刷新同步角标')

  const store = readFileSync(join(repoRoot, 'src/stores/approvals.ts'), 'utf8')
  assert(store.includes('pendingCount') && store.includes('focusId'), 'store 字段完整')
  return '通知/推送/角标/聚焦接线 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-notify.json'), result)
console.log('结果已写入 test/accept-result-approval-notify.json')
process.exit(ok ? 0 : 1)
