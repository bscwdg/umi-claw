// test/approval-route.accept.mjs —— 常驻审批投递路由验收
//
// 为什么测它：OpenClaw 只把审批请求投递给"有审批能力的常驻 WS 客户端"；CLI 一次性查询
// 不是路由（no-approval-route 会立即拒绝）。本套件测：
//   1) 纯函数：事件→条目、resolve 控制行解析、非法 id/决定；
//   2) 宿主服务：fake child 的 ready/requested/resolved/resolve-result/断线状态；
//   3) gate 配置：启用/停用 patch 保留既有路径、插件目录不存在拒绝、缺配置拒绝；
//   4) IPC：有路由走路由、无路由回退 CLI、路由未连接时禁止启用。
// 注：真实 Gateway 的 pending→allow-once→requester 拿到决定 已手工用两个 WS 客户端验证；
// accept 不启动网关（CI 无 gateway），因此不在这里跑真连接。

import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'approval-route-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const lib = await import(pathToFileURL(join(repoRoot, 'resources', 'approval-route-lib.mjs')).href)
const gatewayClientVersionMod = await import(
  pathToFileURL(join(repoRoot, 'resources', 'gateway-client-version.mjs')).href
)
const routeMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalRoute.ts', 'approval-route.mjs')).href)
const gateMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalGateConfig.ts', 'approval-gate-config.mjs')).href)
const ipcMod = await import(pathToFileURL(bundleEntry('electron/main/ipc/host/approvals.ts', 'approvals-ipc.mjs')).href)
const { normalizeRequestedEvent, normalizeResolvedEvent, parseControlLine, normalizeApproval } = lib
const { createApprovalRoute } = routeMod
const { buildApprovalGatePatch, applyApprovalGateConfig, approvalGateTarget } = gateMod
const { registerApprovalIpc, APPROVAL_CHANNELS } = ipcMod

const r = new Recorder('审批常驻路由（事件归一化 / 宿主服务 / gate 配置 / IPC 路由选择）')

const requestedEvent = {
  type: 'event',
  event: 'plugin.approval.requested',
  payload: {
    id: 'plugin:11111111-2222-3333-4444-555555555555',
    approvalKind: 'plugin',
    createdAtMs: 1730000000000,
    expiresAtMs: 1730000120000,
    request: {
      title: '写入文件',
      description: '目标：/tmp/notes.md',
      severity: 'warning',
      toolName: 'write',
      agentId: 'main',
      sessionKey: 'conv:plugin:demo:default'
    }
  }
}

// ── R1 纯函数：事件→条目；resolve 控制行；非法输入 ──
await r.check('R1', 'approval-route-lib：requested/resolved/control 行归一化与拒绝', async () => {
  const requested = normalizeRequestedEvent(requestedEvent)
  assertEq(requested.kind, 'plugin', 'kind')
  assertEq(requested.entry.id, requestedEvent.payload.id, 'id')
  assert(requested.entry.summary.includes('写入文件'), 'summary 含标题')
  assert(requested.entry.summary.includes('/tmp/notes.md'), 'summary 含描述')
  assertEq(requested.entry.agent, 'main', 'agentId')
  assertEq(requested.entry.session, 'conv:plugin:demo:default', 'sessionKey')
  assertEq(requested.entry.summaryTruncated, false, '未截断')

  const resolved = normalizeResolvedEvent({
    type: 'event',
    event: 'plugin.approval.resolved',
    payload: { id: requestedEvent.payload.id, decision: 'allow-once' }
  })
  assertEq(resolved.decision, 'allow-once', 'resolved decision')
  assertEq(normalizeResolvedEvent({ event: 'other' }), null, '非审批事件忽略')

  assertEq(parseControlLine(JSON.stringify({ type: 'resolve', id: requestedEvent.payload.id, decision: 'deny' })).decision, 'deny', 'control allow')
  assertEq(parseControlLine(JSON.stringify({ type: 'resolve', id: requestedEvent.payload.id, decision: 'allow-always' })), null, '不允许 allow-always')
  assertEq(parseControlLine(JSON.stringify({ type: 'resolve', id: '-rf', decision: 'deny' })), null, '拒绝 - 开头 id')
  assertEq(parseControlLine('not json'), null, '非法 JSON')
  assertEq(normalizeApproval({ id: 'bad\u0000id' }), null, '控制字符 id 拒绝')
  return '事件/控制行 ✓'
})

await r.check('R1b', '路由握手版本：从 OpenClaw package.json 实时读取，不再写死旧版本', () => {
  const pkgPath = join(TMP, 'openclaw-package.json')
  writeFileSync(pkgPath, JSON.stringify({ version: '2026.12.18' }))
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({ UMI_OPENCLAW_PACKAGE_JSON: pkgPath }),
    '2026.12.18',
    '读取 package.json version'
  )
  writeFileSync(pkgPath, JSON.stringify({ version: '2026.12.19' }))
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({ UMI_OPENCLAW_PACKAGE_JSON: pkgPath }),
    '2026.12.19',
    '每次握手重新读取，核心升级后不残留旧版本'
  )
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({
      UMI_OPENCLAW_PACKAGE_JSON: join(TMP, 'missing-openclaw-package.json')
    }),
    'unknown',
    '版本文件缺失时回退 unknown'
  )
  writeFileSync(pkgPath, 'not-json')
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({ UMI_OPENCLAW_PACKAGE_JSON: pkgPath }),
    'unknown',
    'package.json 损坏时回退 unknown'
  )
  writeFileSync(pkgPath, JSON.stringify({ version: 123 }))
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({ UMI_OPENCLAW_PACKAGE_JSON: pkgPath }),
    'unknown',
    'version 非字符串时回退 unknown'
  )
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({}),
    'unknown',
    '未注入路径时回退 unknown'
  )
  assertEq(
    gatewayClientVersionMod.resolveGatewayClientVersion({ UMI_OPENCLAW_PACKAGE_JSON: '   ' }),
    'unknown',
    '路径空白时回退 unknown'
  )
  for (const [name, file] of [
    ['approval-route', 'approval-route.mjs'],
    ['workflow-route', 'workflow-route.mjs']
  ]) {
    const source = readFileSync(join(repoRoot, 'resources', file), 'utf8')
    assert(source.includes('resolveGatewayClientVersion'), `${name} 使用版本读取助手`)
    assert(source.includes('version: resolveGatewayClientVersion()'), `${name} 握手使用实时版本`)
    assert(!source.includes("'2026.11.1'") && !source.includes("'2026.11.13'"), `${name} 不再写死旧版本`)
  }
  return '版本实时读取 ✓'
})

// ── R2 宿主服务：fake child 事件/状态/resolve/stop ──
await r.check('R2', 'approvalRoute：ready→requested→resolve-result；断线 offline；stop 杀进程', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => undefined
  child.stderr.setEncoding = () => undefined
  child.stdin = new EventEmitter()
  child.stdin.write = (line) => { child.stdin.lastLine = line }
  let killed = false
  child.kill = () => { killed = true }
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
    restartDelayMs: 60_000
  })
  route.start()
  assertEq(spawns.length, 1, 'spawn 一次')
  assertEq(spawns[0].options.env.UMI_APPROVAL_GATEWAY_URL, 'ws://127.0.0.1:3213', 'env URL')
  assertEq(spawns[0].options.env.UMI_APPROVAL_GATEWAY_TOKEN, 'token', 'env token')
  assertEq(
    spawns[0].options.env.UMI_OPENCLAW_PACKAGE_JSON,
    'C:/openclaw/package.json',
    'env 传当前 OpenClaw package.json 路径'
  )

  child.stdout.emit('data', `${JSON.stringify({ type: 'ready', connId: 'conn-1' })}\n`)
  assertEq(route.status().connected, true, 'ready 后 connected')
  assertEq(route.status().connId, 'conn-1', 'connId')

  child.stdout.emit('data', `${JSON.stringify({ type: 'requested', entry: requestedEvent.payload.request && {
    id: requestedEvent.payload.id,
    kind: 'plugin',
    summary: '写入文件 — /tmp/notes.md',
    summaryTruncated: false,
    createdAtMs: 1,
    expiresAtMs: 2,
    agent: 'main',
    session: 's'
  } })}\n`)
  assertEq(route.list().length, 1, 'pending 1')
  assertEq(route.status().pending, 1, 'status pending')

  const resolving = route.resolve(requestedEvent.payload.id, 'deny')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert(child.stdin.lastLine.includes('"decision":"deny"'), 'stdin 写入 resolve')
  child.stdout.emit('data', `${JSON.stringify({ type: 'resolve-result', id: requestedEvent.payload.id, ok: true })}\n`)
  const result = await resolving
  assertEq(result.ok, true, 'resolve 结果')
  assertEq(route.list().length, 0, 'resolved 后 pending 清除')

  // 非法 id 不写 stdin
  child.stdin.lastLine = ''
  const bad = await route.resolve('-rf', 'deny')
  assertEq(bad.ok, false, '非法 id 拒绝')
  assertEq(child.stdin.lastLine, '', '非法 id 不写 stdin')

  child.stdout.emit('data', `${JSON.stringify({ type: 'offline' })}\n`)
  assertEq(route.status().connected, false, 'offline')
  route.stop()
  assertEq(killed, true, 'stop 杀进程')
  return 'ready/requested/resolve/offline/stop ✓'
})

// ── R3 gate 配置：patch 启用/停用；缺插件目录/缺配置拒绝 ──
await r.check('R3', 'approvalGateConfig：保留既有路径；插件目录不存在/缺配置拒绝', async () => {
  const target = approvalGateTarget(join(TMP, 'data'), join(TMP, 'resources'))
  const current = { plugins: { load: { paths: ['/feiyu-guard'] }, entries: { 'feiyu-guard': { enabled: true } } } }
  const enabled = buildApprovalGatePatch(current, target, true)
  assert(enabled.patch.plugins.load.paths.includes('/feiyu-guard'), '保留既有路径')
  assert(enabled.patch.plugins.load.paths.includes(target.pluginDir), '添加插件路径')
  assertEq(enabled.patch.plugins.entries['umi-approval'].enabled, true, 'enabled')
  assertEq(enabled.patch.plugins.entries['umi-approval'].config.auditPath, target.auditPath, 'auditPath')
  assertEq(enabled.replacePaths.length, 0, '不整体替换 load.paths（保留官方丢条目保护）')
  const policy = enabled.patch.plugins.entries['umi-approval'].config.policy
  assertEq(policy.fileWrite, true, 'fileWrite 开')
  assertEq(policy.fileDelete, true, 'fileDelete 开')
  assertEq(policy.message, false, 'message 首版关')
  assertEq(policy.config, false, 'config 首版关')
  const disabled = buildApprovalGatePatch(current, target, false)
  assertEq(disabled.patch.plugins.entries['umi-approval'].enabled, false, '停用')
  // 插件目录不存在：启用直接失败（不写假闸门）
  const missingPlugin = await applyApprovalGateConfig(target, true)
  assertEq(missingPlugin.ok, false, '插件目录不存在拒绝')
  assert(missingPlugin.message.includes('目录不存在'), '可读原因')
  // 目录存在但 openclaw.json 缺失：拒绝覆盖
  mkdirSync(target.pluginDir, { recursive: true })
  const missingConfig = await applyApprovalGateConfig(target, true)
  assertEq(missingConfig.ok, false, '缺配置拒绝')
  assert(missingConfig.message.includes('openclaw.json'), '可读原因')
  return '启用/停用/缺插件/缺配置 ✓'
})

// ── R4 IPC：有路由走路由；无路由回退 CLI；路由未连接禁止启用 ──
await r.check('R4', 'IPC：路由优先；回退 CLI；路由未连接 setGate 拒绝', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  let routeConnected = false
  let routeResolveCalls = 0
  let cliResolveCalls = 0
  let gateCalls = []
  const route = {
    status: () => ({ connected: routeConnected, connId: routeConnected ? 'c1' : '', pending: 1, lastError: '' }),
    list: () => [{ id: 'p1', kind: 'plugin', summary: 's', summaryTruncated: false, createdAtMs: 1, expiresAtMs: 2, agent: '', session: '' }],
    resolve: async () => {
      routeResolveCalls += 1
      return { ok: true }
    }
  }
  registerApprovalIpc(fakeIpc, {
    client: {
      list: async () => ({ ok: true, approvals: [] }),
      resolve: async () => {
        cliResolveCalls += 1
        return { ok: true }
      },
      gateStatus: () => ({ enabled: false, loadPathPresent: false, entryPresent: false }),
      decisions: ['allow-once', 'deny']
    },
    route: { ...route, checkGateLoaded: async () => true },
    setGate: async (enabled) => {
      gateCalls.push(enabled)
      return { ok: true }
    }
  })
  assertEq(handlers.size, 4, '四个通道')

  // 路由未连接：list 回退 CLI；setGate(true) 拒绝；停用允许
  const status = await handlers.get(APPROVAL_CHANNELS.status)({})
  assertEq(status.data.routeConnected, false, 'status routeConnected')
  const listFallback = await handlers.get(APPROVAL_CHANNELS.list)({})
  assertEq(listFallback.data.source, 'cli', '回退 CLI')
  const blocked = await handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: true })
  assertEq(blocked.ok, false, '无路由禁止启用')
  assertEq(gateCalls.length, 0, '无路由不写配置')
  const disable = await handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: false })
  assertEq(disable.ok, true, '无路由允许停用')

  // 路由连接：list 走路由；resolve 走路由；启用允许
  routeConnected = true
  const listRoute = await handlers.get(APPROVAL_CHANNELS.list)({})
  assertEq(listRoute.data.source, 'route', '路由优先')
  await handlers.get(APPROVAL_CHANNELS.resolve)({}, { id: 'p1', decision: 'allow-once' })
  assertEq(routeResolveCalls, 1, '走路由 resolve')
  assertEq(cliResolveCalls, 0, '不走 CLI resolve')
  const enabled = await handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: true })
  assertEq(enabled.ok, true, '有路由允许启用')
  assert(gateCalls.includes(true), '写配置 true')
  const badGate = await handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: 'yes' })
  assertEq(badGate.ok, false, '非布尔拒绝')
  return '路由优先/回退/守卫 ✓'
})

// ── R5 接线：index 启动路由；preload/Logs 暴露状态与开关 ──
await r.check('R5', '接线：宿主启动 route；preload/Logs 有路由状态与启用入口', async () => {
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('createApprovalRoute') && index.includes('approvalRoute.start()'), '宿主启动路由')
  assert(index.includes('approval-route.mjs'), '脚本路径')
  assert(index.includes('openClawPackageJson'), '审批路由注入 OpenClaw 版本路径')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'approvals:set-gate'"), 'preload setGate')
  assert(preload.includes('routeConnected'), 'preload 路由状态')
  const logs = readFileSync(join(repoRoot, 'src/views/Logs.vue'), 'utf8')
  assert(logs.includes('routeConnected') && logs.includes('ConfirmDialog'), '页面显示路由状态并用确认框')
  assert(logs.includes('enableGate') && logs.includes('disableGate'), '页面启用/停用入口')
  return '启动/状态/确认框 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-route.json'), result)
console.log('结果已写入 test/accept-result-approval-route.json')
process.exit(ok ? 0 : 1)
