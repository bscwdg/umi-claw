// test/approval-notify.accept.mjs —— 待审批通知 / 侧栏角标 / 点击聚焦验收
//
// 为什么单独：通知去重、批量合并、角标计数是本次新增的用户可见行为；不能用"看代码"
// 代替断言。Electron Notification 本身不进 accept（无窗口），这里测宿主 notifier 的
// 决策逻辑、route 的 pending 变化回调，以及主进程/预加载/渲染端接线。

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertDeepEq, assertEq, bundleEntry, printResult, repoRoot, writeJson, __dirname } from './_lib.mjs'

const notifierMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalNotifier.ts', 'approval-notifier.mjs')).href)
const routeMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalRoute.ts', 'approval-route-notify.mjs')).href)
const relayMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalOpenRelay.ts', 'approval-open-relay.mjs')).href)
const appRouteMod = await import(pathToFileURL(bundleEntry('electron/main/ipc/host/appRoute.ts', 'app-route-ipc.mjs')).href)
const notifyPolicyMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalNotifyPolicy.ts', 'approval-notify-policy.mjs')).href)
const { createApprovalNotifier, shouldSuppressApprovalToast } = notifierMod
const { createApprovalRoute } = routeMod
const { createApprovalOpenRelay } = relayMod
const { registerAppRouteIpc, APP_ROUTE_CHANNELS } = appRouteMod
const { notificationIdsToClose, shouldOpenApproval, sanitizeDiagMessage } = notifyPolicyMod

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

  // P0-2：聚焦 /logs 时抑制通知——只更角标、不 remember；离开后同一批还能补弹
  let suppress = true
  const gated = []
  const gatedCounts = []
  const gatedNotifier = createApprovalNotifier({
    notify: (payload) => gated.push(payload),
    onCount: (value) => gatedCounts.push(value),
    shouldNotify: () => !suppress
  })
  gatedNotifier.update([e1])
  assertEq(gatedCounts.at(-1), 1, '抑制时角标仍更新')
  assertEq(gated.length, 0, '聚焦 /logs 时同一批不弹通知')
  suppress = false
  gatedNotifier.update([e1])
  assertEq(gated.length, 1, '离开 /logs 后同一批补弹（抑制时不 remember）')
  suppress = true
  gatedNotifier.update([e1, e2])
  assertEq(gated.length, 1, '已弹过的 id 不重复；新 id 被抑制')
  suppress = false
  gatedNotifier.update([e1, e2])
  assertEq(gated.length, 2, '被抑制的新 id 延后补弹一次')
  // P0-2：抑制判断是纯函数，真值表直接锁住（聚焦 + /logs 才抑制；/logs 前缀兼容子路径）
  assertEq(shouldSuppressApprovalToast(true, '/logs'), true, '聚焦 + /logs 抑制')
  assertEq(shouldSuppressApprovalToast(true, '/logs/approval-1'), true, '/logs 子路径抑制')
  assertEq(shouldSuppressApprovalToast(true, '/dashboard'), false, '聚焦在其它页不抑制')
  assertEq(shouldSuppressApprovalToast(false, '/logs'), false, '失焦即使停在 /logs 也不抑制（用户没在看）')
  assertEq(shouldSuppressApprovalToast(true, ''), false, '路由未知不抑制（宁可不漏通知）')
  assertEq(shouldSuppressApprovalToast(true, '/logistics'), false, '不是 /logs 前缀不抑制')
  return '去重/批量/计数/脱敏正文/异常/抑制补弹 ✓'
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
    openClawPackageJson: () => 'C:/openclaw/package.json',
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
  assert(/router\s*\.push\('\/logs'\)/.test(app), '通知点击跳日志')
  assert(app.includes('onOpen') && app.includes('onPending'), 'App 订阅推送')

  const logs = readFileSync(join(repoRoot, 'src/views/Logs.vue'), 'utf8')
  assert(logs.includes('data-approval-id'), '审批项带 id')
  assert(logs.includes('focusApprovalFromNotice') && logs.includes('scrollIntoView'), '聚焦并滚动')
  assert(logs.includes('scheduleClear(6000)'), '高亮保持 6s（真机点通知后能看清是哪一行）')
  assert(logs.includes('approval-focus'), '高亮样式')
  assert(logs.includes('setPendingCount'), '列表刷新同步角标')

  const store = readFileSync(join(repoRoot, 'src/stores/approvals.ts'), 'utf8')
  assert(store.includes('pendingCount') && store.includes('focusId'), 'store 字段完整')
  return '通知/推送/角标/聚焦接线 ✓'
})

// ── N4 open 中继：ready 前点击保存并只重放一次；重载作废；send 失败留待重放 ──
await r.check('N4', 'approvalOpenRelay：ready 前点击保存/只重放一次/重载作废/send 失败留待重放', async () => {
  const sent = []
  const logs = []
  const relay = createApprovalOpenRelay({
    send: (id) => sent.push(id),
    logger: (line) => logs.push(line)
  })
  assertEq(relay.open('plugin:a'), false, 'ready 前点击先保存（未立即投递）')
  assertEq(relay.isRendererReady(), false, 'ready 前中继未就绪')
  assertEq(relay.pendingOpenId(), 'plugin:a', '记下待打开 id')
  relay.open('plugin:b')
  assertEq(relay.pendingOpenId(), 'plugin:b', '连点多个以最后一次为准')
  relay.rendererReady()
  assertEq(relay.isRendererReady(), true, 'ready 后中继就绪')
  assertDeepEq(sent, ['plugin:b'], 'ready 后只重放最后一次')
  assertEq(relay.pendingOpenId(), '', '重放后清空')
  relay.rendererReady()
  assertDeepEq(sent, ['plugin:b'], '重复 ready 不重复投递')
  assertEq(relay.open('plugin:c'), true, 'ready 后点击立即投递')
  assertDeepEq(sent, ['plugin:b', 'plugin:c'], '立即投递')
  assertEq(relay.open(''), false, '空 id 忽略')
  relay.rendererGone()
  assertEq(relay.isRendererReady(), false, '重载后中继不再就绪')
  assertEq(relay.open('plugin:d'), false, '重载后未 ready 又先保存')
  relay.rendererReady()
  assertDeepEq(sent, ['plugin:b', 'plugin:c', 'plugin:d'], '重载 ready 后重放一次')
  assertEq(relay.pendingOpenId(), '', '重放后为空')

  // 窗口重建的首次加载（从未 ready）不能清掉点击期间保存的 pending
  const rebuiltSent = []
  const rebuilt = createApprovalOpenRelay({ send: (id) => rebuiltSent.push(id) })
  assertEq(rebuilt.open('plugin:rebuild'), false, '窗口重建前点击先保存')
  rebuilt.rendererGone()
  assertEq(rebuilt.pendingOpenId(), 'plugin:rebuild', '从未 ready 的首次加载不清 pending')
  rebuilt.rendererReady()
  assertDeepEq(rebuiltSent, ['plugin:rebuild'], '重建窗口 ready 后仍能重放')

  // send 抛错不炸通知回调：留作 pending 且复位 ready；生产里下一次 ready 只会在重载之后
  let failNext = true
  const flakySent = []
  const flaky = createApprovalOpenRelay({
    send: (id) => {
      if (failNext) throw new Error('窗口正在销毁')
      flakySent.push(id)
    },
    logger: (line) => logs.push(line)
  })
  flaky.rendererReady()
  assertEq(flaky.open('plugin:flaky'), false, 'send 抛错返回 false')
  assertEq(flaky.pendingOpenId(), 'plugin:flaky', '抛错留作待重放')
  failNext = false
  // 生产序：投递失败后页面重载（did-start-navigation 真重载 → rendererGone）不能把待重放 id 清掉
  flaky.rendererGone()
  assertEq(flaky.pendingOpenId(), 'plugin:flaky', '投递失败后重载不清待重放 id（ready 已被失败复位）')
  flaky.rendererReady()
  assertDeepEq(flakySent, ['plugin:flaky'], '重载 ready 后重放成功')
  assert(logs.some((line) => line.includes('投递失败')), '投递失败记日志')

  // 兜底跳转（过期通知只跳 /logs）：同样 ready 前保存、ready 后重放一次
  const fallbackSent = []
  const fallbackRelay = createApprovalOpenRelay({ send: (id) => fallbackSent.push(id) })
  assertEq(fallbackRelay.openFallback(), false, 'ready 前兜底跳转先保存')
  assertEq(fallbackRelay.hasPendingNavigate(), true, '有待重放的跳转')
  fallbackRelay.rendererReady()
  assertDeepEq(fallbackSent, [''], 'ready 后投递空 id（渲染端只跳日志页、不高亮）')
  assertEq(fallbackRelay.hasPendingNavigate(), false, '重放后清空')
  assertEq(fallbackRelay.openFallback(), true, 'ready 后兜底跳转立即投递')
  assertDeepEq(fallbackSent, ['', ''], '立即投递空 id')
  return 'ready 前保存/只重放一次/重载作废/send 失败留待重放/兜底跳转 ✓'
})

// ── N5 路由/ready/诊断 IPC：只认主窗口；路径校验；诊断通道限长 ──
await r.check('N5', 'app:route:changed / app:renderer:ready / app:renderer:diag：主窗口过滤 + 校验', async () => {
  assertEq(APP_ROUTE_CHANNELS.changed, 'app:route:changed', '路由上报通道名')
  assertEq(APP_ROUTE_CHANNELS.rendererReady, 'app:renderer:ready', 'ready 通道名')
  assertEq(APP_ROUTE_CHANNELS.diag, 'app:renderer:diag', '诊断通道名')
  const handlers = new Map()
  const fakeIpc = { on: (channel, listener) => handlers.set(channel, listener) }
  const routes = []
  const diags = []
  let readyCalls = 0
  const primarySender = { id: 'main-webcontents' }
  registerAppRouteIpc(fakeIpc, {
    isPrimarySender: (event) => event === primarySender,
    onRouteChanged: (path) => routes.push(path),
    onRendererReady: () => {
      readyCalls += 1
    },
    onRendererDiag: (message) => diags.push(message)
  })
  assertEq(handlers.size, 3, '注册三个通道')
  const routeHandler = handlers.get(APP_ROUTE_CHANNELS.changed)
  const readyHandler = handlers.get(APP_ROUTE_CHANNELS.rendererReady)
  routeHandler(primarySender, '/logs')
  assertDeepEq(routes, ['/logs'], '主窗口绝对路径通过')
  routeHandler(primarySender, '  /dashboard  ')
  assertDeepEq(routes, ['/logs', '/dashboard'], '路径 trim 后通过')
  routeHandler(primarySender, 'logs')
  routeHandler(primarySender, '')
  routeHandler(primarySender, 42)
  routeHandler({ id: 'pet-webcontents' }, '/character-pet')
  assertDeepEq(routes, ['/logs', '/dashboard'], '相对/空/非字符串/非主窗口一律忽略')
  readyHandler({ id: 'pet-webcontents' })
  assertEq(readyCalls, 0, '桌宠窗口的 ready 不触发重放')
  readyHandler(primarySender)
  assertEq(readyCalls, 1, '主窗口 ready 触发一次')

  const diagHandler = handlers.get(APP_ROUTE_CHANNELS.diag)
  diagHandler(primarySender, 'onMounted 主壳开始')
  diagHandler({ id: 'pet-webcontents' }, 'pet')
  diagHandler(primarySender, 42)
  diagHandler(primarySender, '')
  assertDeepEq(diags, ['onMounted 主壳开始'], '诊断只收主窗口的非空字符串')
  diagHandler(primarySender, 'x'.repeat(800))
  assertEq(diags.at(-1).length, 500, '诊断消息截断到 500 字符')
  diagHandler(primarySender, 'line1\nline2\r\nline3')
  assertEq(diags.at(-1), 'line1 line2 line3', '诊断消息剥换行（防伪造证据行）')
  return '通道名/主窗口过滤/路径校验/诊断通道 ✓'
})

// ── N6 P0-2 接线：主进程中继与抑制、preload 上报、App 订阅后 ready ──
await r.check('N6', 'P0-2 接线：open 中继/聚焦 /logs 抑制/路由上报/rendererReady', async () => {
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  // 行首锚定：注释掉/写进文档字符串不应再算接线
  assert(/^\s*const openRelay = createApprovalOpenRelay\(\{/m.test(index), '主进程创建 open 中继')
  assert(/^\s*approvalOpenRelay = openRelay$/m.test(index), '中继挂到模块态供窗口事件使用')
  assert(/^\s*isPrimarySender: \(event\) => \{/m.test(index), '路由 IPC 只认主窗口')
  assert(/^\s*return \(event as \{ sender\?: unknown \} \| null\)\?\.sender === win\.webContents$/m.test(index), 'sender 身份比较到主窗口 webContents')
  assert(/^\s*shouldNotify: \(\) => \{/m.test(index), 'notifier 注入 shouldNotify')
  assert(/^\s*return !shouldSuppressApprovalToast\(focused, currentApprovalRoute\)$/m.test(index), '聚焦 /logs 抑制判断走纯函数')
  assert(
    index.includes('shouldOpenApproval(approvalId, routeStatus.connected, pendingIds)'),
    '点击是否仍待审批走纯函数（断线瞬断不当过期）'
  )
  assert(index.includes('notificationIdsToClose({'), '关闭通知走纯函数判定（断线/重连不误关）')
  assert(index.includes('openRelay.openFallback()'), '过期通知兜底走中继（ready 后重放）')
  assert(index.includes('通知点击：id=') && index.includes('relayReady='), '通知点击有日志（含是否仍 pending / 中继是否 ready）')
  assert(
    index.includes('notification.close()') && index.includes('notificationByApprovalId'),
    '审批解决后关闭对应系统通知（通知中心条目靠保留对象引用才能移除）'
  )
  assert(index.includes('onRendererDiag: (message) => logApprovalDiag'), '主进程接渲染端诊断通道')
  assert(index.includes('渲染端 ready：待重放='), '渲染端 ready 有重放日志（真机排查中继状态）')
  assert(/窗口已被关到托盘外|防御分支：当前关闭到托盘只 hide 不销毁[\s\S]{0,240}createWindow\(\)/.test(index), '窗口不在时重建后重放（块级锚定，不被启动处 createWindow 顶过）')
  assert(
    /mainWindow\.webContents\.on\('did-start-navigation', \(_event, url, isInPlace, isMainFrame\) => \{/.test(index),
    '用 did-start-navigation 区分「真重载」与 hash 路由跳转'
  )
  assert(/if \(!isMainFrame \|\| isInPlace\) return/.test(index), 'hash 路由跳转不作废渲染端 ready')
  assert(/^\s*approvalOpenRelay\?\.rendererGone\(\)$/m.test(index), '重载/关闭时清待打开')
  assert(/^\s*mainWindow\.on\('focus', \(\) => refreshApprovalPendingNotifications\?\.\(\)\)$/m.test(index), '聚焦重新评估通知')
  assert(/^\s*mainWindow\.on\('blur', \(\) => refreshApprovalPendingNotifications\?\.\(\)\)$/m.test(index), '失焦重新评估通知')
  assert(/^\s*refreshApprovalPendingNotifications = \(\) => approvalNotifier\.update\(approvalRoute\.list\(\)\)$/m.test(index), '路由变化/ready 后重新评估 pending')
  assert(/^\s*openRelay\.rendererReady\(\)$/m.test(index), '渲染端 ready 触发重放')

  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(/^\s*rendererReady: \(\) => ipcRenderer\.send\('app:renderer:ready'\),?$/m.test(preload), 'preload 上报 rendererReady')
  assert(/^\s*reportRoute: \(path: string\) => ipcRenderer\.send\('app:route:changed', path\),?$/m.test(preload), 'preload 上报当前路由')
  assert(preload.includes("ipcRenderer.send('app:renderer:diag', message)"), 'preload 有渲染端诊断通道')

  const app = readFileSync(join(repoRoot, 'src/App.vue'), 'utf8')
  assert(app.includes('api.app.reportRoute(path)'), 'App 上报路由')
  assert(app.includes('api.app.rendererReady()'), 'App 订阅后通知 ready')
  assert(app.includes('api.app.diag?.(message)'), 'App 有诊断上报入口')
  assert(app.includes('renderer unhandledrejection'), 'App 捕获未处理 Promise（onMounted 失败可诊断）')
  assert(/^\s*watch\($/m.test(app) && app.includes('() => route.path'), '路由变化持续上报')
  return '中继/抑制/上报/ready 接线 ✓'
})

// ── N7 通知策略纯函数：断线不误关通知、点击判定、诊断归一 ──
await r.check('N7', 'approvalNotifyPolicy：只关真解决的、断线不误关、点击判定、诊断归一', async () => {
  assertDeepEq(
    notificationIdsToClose({ routeConnected: true, pendingIds: ['a'], notifiedIds: ['a', 'b'] }),
    ['b'],
    '路由连接时只关已解决的（差集）'
  )
  assertDeepEq(
    notificationIdsToClose({ routeConnected: true, pendingIds: ['a', 'b'], notifiedIds: ['a', 'b'] }),
    [],
    '全部仍 pending 不关'
  )
  assertDeepEq(
    notificationIdsToClose({ routeConnected: false, pendingIds: [], notifiedIds: ['a', 'b'] }),
    [],
    '断线/重连窗口不关通知（否则仍在等待的审批会被静默）'
  )
  assertEq(shouldOpenApproval('a', true, ['a']), true, '路由连接且仍 pending：按待审批打开（高亮）')
  assertEq(shouldOpenApproval('a', true, ['b']), false, '路由连接且已解决：判过期（只跳日志页）')
  assertEq(shouldOpenApproval('a', false, []), true, '路由瞬断：仍按待审批打开（宿主 map 被清空不代表过期）')
  assertEq(sanitizeDiagMessage('line1\nline2\r\nline3'), 'line1 line2 line3', '诊断消息剥换行')
  assertEq(sanitizeDiagMessage(42), '', '非字符串诊断丢弃')
  assertEq(sanitizeDiagMessage('x'.repeat(800)).length, 500, '诊断消息限长 500')
  return '关闭差集/断线保留/点击判定/诊断归一 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-notify.json'), result)
console.log('结果已写入 test/accept-result-approval-notify.json')
process.exit(ok ? 0 : 1)
