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

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertDeepEq, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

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

// ── R1c 权限弹窗详情字段：toolName / detail（保留换行、去控制字符、限长与截断标记）──
await r.check('R1c', 'normalizeApproval：携带 toolName 与脱敏限长的 detail（不污染无 detail 条目）', async () => {
  const baseEvent = JSON.parse(JSON.stringify(requestedEvent))
  baseEvent.payload.request.toolName = 'Edit'
  baseEvent.payload.request.detail = '{"rawInput":{"file_path":"/repo/a.ts","command":"cmd1\\ncmd2"}}\u0000\u200b'
  const entry = normalizeApproval(baseEvent.payload, 'plugin')
  assertEq(entry.toolName, 'Edit', '提取 toolName')
  assertEq(typeof entry.detail, 'string', 'detail 为字符串')
  assert(!entry.detail.includes('\u0000') && !entry.detail.includes('\u200b'), 'detail 去控制字符与零宽字符')
  assert(entry.detail.includes('cmd1') && entry.detail.includes('cmd2'), 'JSON detail 内容完整保留（其中 \\n 为 JSON 转义文本）')
  const plainDetailEvent = JSON.parse(JSON.stringify(requestedEvent))
  plainDetailEvent.payload.request.detail = '第一行命令\ntoken=plainToken123\n第三行'
  const plainDetailEntry = normalizeApproval(plainDetailEvent.payload, 'plugin')
  assert(plainDetailEntry.detail.includes('第一行命令\n'), '纯文本 detail 保留真实换行')
  assertEq(plainDetailEntry.detailTruncated, false, '未超长时 detailTruncated=false')

  const longEvent = JSON.parse(JSON.stringify(requestedEvent))
  longEvent.payload.request.detail = 'x'.repeat(4500)
  const longEntry = normalizeApproval(longEvent.payload, 'plugin')
  assert(Array.from(longEntry.detail).length <= 4000, 'detail 按码点限长 4000')
  assertEq(longEntry.detailTruncated, true, '超长时标记 detailTruncated')

  // 原 fixture 自带 toolName='write'：保留 toolName、不加 detail；纯净无 toolName 对象则两字段都不出现
  const legacy = normalizeApproval(requestedEvent.payload, 'plugin')
  assert(!('detail' in legacy) && legacy.toolName === 'write', '无 detail 时不加 detail 字段，已有 toolName 正常保留')
  const barePayload = JSON.parse(JSON.stringify(requestedEvent.payload))
  delete barePayload.request.toolName
  const bareEntry = normalizeApproval(barePayload, 'plugin')
  assert(!('detail' in bareEntry) && !('toolName' in bareEntry), '既无 detail 也无 toolName 时不新增 undefined 字段')

  // 视觉同形不可见字符（\ufeff BOM、\u061c ALM）也清洗；对象 detail 用 JSON 序列化兜底
  const sneaky = JSON.parse(JSON.stringify(requestedEvent.payload))
  sneaky.request.detail = 'cu\ufeffrl -X \u061cPOST http://example.com'

  const sneakyEntry = normalizeApproval(sneaky, 'plugin')
  assert(sneakyEntry.detail.includes('curl -X') || sneakyEntry.detail.includes('cu') && sneakyEntry.detail.includes('rl -X'), '清洗后命令片段保留可读')
  assert(!sneakyEntry.detail.includes('\ufeff') && !sneakyEntry.detail.includes('\u061c'), 'BOM 与 ALM 字符被清洗')
  const objDetail = JSON.parse(JSON.stringify(requestedEvent.payload))
  objDetail.request.detail = { command: 'object-detail-cmd-123' }
  assert(normalizeApproval(objDetail, 'plugin').detail.includes('object-detail-cmd-123'), '对象 detail 序列化保留命令')
  return 'detail/toolName 提取与截断 ✓'
})

// ── R6 审批弹窗状态控制器与详情格式化（纯函数/DI，打真源码行为）──
await r.check('R6', '审批弹窗控制器：自动弹出/暂不决定抑制/允许一次与拒绝/失败保留/并发防乱序/通知聚焦与详情格式化', async () => {
  const stateMod = await import(
    pathToFileURL(bundleEntry('src/approvalDialogState.ts', 'approval-dialog-state.mjs')).href
  )
  const fmtMod = await import(
    pathToFileURL(bundleEntry('src/approvalDialogFormat.ts', 'approval-dialog-format.mjs')).href
  )
  const {
    createInitialApprovalDialogState,
    createApprovalDialogController,
    pickVisibleApprovalEntry,
    pickVisibleApprovalIndex,
    shouldDismissApprovalOnEsc
  } = stateMod
  const { formatApprovalDetail, formatApprovalDetailWithMeta } = fmtMod

  const mkItem = (id, extra = {}) => ({
    id,
    kind: 'plugin',
    summary: `ACP agent permission request — ${id}`,
    summaryTruncated: false,
    createdAtMs: 1000,
    expiresAtMs: 121000,
    agent: 'main',
    session: `agent:main:acp:${id}`,
    toolName: 'Bash',
    ...extra
  })

  // 0) 详情格式化：ACP toolCall JSON（rawInput）提取命令/文件内容，非 JSON 原样兜底
  const toolCallJson = JSON.stringify({
    toolCallId: 'tc-1',
    title: '运行测试命令',
    kind: 'execute',
    rawInput: { command: 'echo ACP_OK', cwd: '/repo/project' }
  })
  const pretty = formatApprovalDetail(toolCallJson)
  assert(pretty.includes('echo ACP_OK') && pretty.includes('command'), 'rawInput.command 可读展示')
  assert(pretty.includes('/repo/project'), 'rawInput.cwd 可读展示')
  const fileJson = JSON.stringify({
    title: '修改文件',
    rawInput: { file_path: '/repo/src/a.ts', content: 'const a = 1\nconst b = 2' }
  })
  const prettyFile = formatApprovalDetail(fileJson)
  assert(prettyFile.includes('/repo/src/a.ts') && prettyFile.includes('const b = 2'), '文件路径与内容可读展示')
  assertEq(formatApprovalDetail('plain command text'), 'plain command text', '非 JSON detail 原样返回')
  assertEq(formatApprovalDetail(''), '', '空 detail 返回空串')
  const cutFmt = formatApprovalDetail('x'.repeat(3000), 500)
  assert(cutFmt.length <= 520 && cutFmt.includes('截断'), '超长格式化限长并提示截断')
  // 关键执行字段 command 优先展示且放宽单字段限长（1200 字命令不被 600 字截掉）
  const longCmd = 'echo ' + 'x'.repeat(1100) + ' TAIL_FLAG'
  const manyFields = { f0: 'a', f1: 'b', f2: 'c', command: longCmd }
  const metaLong = formatApprovalDetailWithMeta(JSON.stringify({ rawInput: manyFields }))
  assert(metaLong.text.includes('TAIL_FLAG'), '1200 字 command 完整保留不被 600 字段限截掉')
  assert(metaLong.text.indexOf('command:') < metaLong.text.indexOf('f0:'), 'command 排在其它普通字段前面')
  assertEq(metaLong.truncated, false, '未超总预算时 meta.truncated=false')
  const metaTruncated = formatApprovalDetailWithMeta(JSON.stringify({ rawInput: { command: 'q'.repeat(2500) } }))
  assertEq(metaTruncated.truncated, true, '超字段预算时 meta.truncated=true 供 UI 显式提示')

  // 1) 自动弹出 + 暂不决定（不 resolve、保留 pending 与角标、同批不立刻重弹、新 id 再弹）
  const listRef = { current: [mkItem('a'), mkItem('b')] }
  const resolveCalls = []
  let resolveBehavior = async () => ({ ok: true })
  const state = createInitialApprovalDialogState()
  const ctrl = createApprovalDialogController(state, {
    fetchList: async () => ({ approvals: listRef.current, source: 'route' }),
    resolveItem: async (id, decision) => {
      resolveCalls.push([id, decision])
      const result = await resolveBehavior(id, decision)
      // 与真实 approvalRoute 一致：resolve 成功后才从 pending map 删除，然后返回结果
      listRef.current = listRef.current.filter((item) => item.id !== id)
      return result
    }
  })

  await ctrl.handlePendingPush(2)
  assertEq(state.dialogOpen, true, '新 pending 到达自动打开弹窗')
  assertEq(state.activeId, 'a', '默认聚焦第一条待审批')
  assertEq(pickVisibleApprovalEntry(state)?.id, 'a', '当前可见条目与 activeId 一致')
  assertEq(pickVisibleApprovalIndex(state), 0, '当前索引 0')
  assertEq(state.pendingCount, 2, 'pendingCount 同步')

  ctrl.dismissDialog()
  assertEq(state.dialogOpen, false, '暂不决定关闭弹窗')
  assertEq(resolveCalls.length, 0, '暂不决定绝不调用 resolve（既不默许也不拒绝）')
  assertEq(state.items.length, 2, '暂不决定不移除 pending 条目')
  assertEq(state.pendingCount, 2, '角标数量保留')
  await ctrl.handlePendingPush(2)
  assertEq(state.dialogOpen, false, '同批已忽略的条目不会在每次刷新时立刻重弹骚扰用户')

  // 新 id 到达 → 再弹，聚焦新的未忽略条目
  listRef.current = [mkItem('c'), mkItem('a'), mkItem('b')]
  await ctrl.handlePendingPush(3)
  assertEq(state.dialogOpen, true, '新未忽略审批到达重新弹窗')
  assertEq(state.activeId, 'c', '聚焦新到的未忽略条目')

  // 2) step 切换与 activeId 指向切换
  ctrl.stepDialog(1)
  assert(state.activeId !== 'c', 'step(1) 切换到下一条')
  const beforeStepBack = state.activeId
  ctrl.stepDialog(-1)
  assertEq(state.activeId, 'c', 'step(-1) 切回上一条')
  assert(beforeStepBack !== state.activeId, '前后条目确实不同')
  ctrl.selectDialogItem('a')
  assertEq(state.activeId, 'a', 'selectDialogItem 指定聚焦')

  // 3) resolveDecision 允许一次：移除本地项、切到下一条、busy 复位
  await ctrl.resolveDecision('a', 'allow-once')
  assertDeepEq(resolveCalls.at(-1), ['a', 'allow-once'], '透传 id 与 allow-once 决策')
  assert(!state.items.some((item) => item.id === 'a'), '允许成功后本地移除该项')
  assertEq(state.activeId, 'c', '下一条接续聚焦（按列表首项未忽略项）')
  assertEq(state.dialogOpen, true, '还有剩余项时弹窗保持打开')
  assertEq(state.busyId, '', 'resolve 完成后 busyId 清空')

  // 4) 拒绝 + 失败路径：resolve 抛错时不本地删项、弹窗保留、dialogError 非空、busy 复位；重试成功清除 error
  resolveBehavior = async () => {
    throw new Error('审批提交超时，结果未知')
  }
  listRef.current = [mkItem('b'), mkItem('c')]
  await ctrl.refreshPending({ autoOpen: false })
  await ctrl.resolveDecision('c', 'deny')
  assertDeepEq(resolveCalls.at(-1), ['c', 'deny'], '拒绝透传 deny')
  assert(state.dialogError.includes('结果未知'), '失败原因写入 dialogError')
  assert(state.items.some((item) => item.id === 'c'), 'resolve 失败不本地删除 pending 项（防假 resolve）')
  assertEq(state.busyId, '', '失败后 busyId 复位可重试')
  assertEq(state.dialogOpen, true, '失败后弹窗保留供重试')

  resolveBehavior = async () => ({ ok: true })
  await ctrl.resolveDecision('c', 'deny')
  assertEq(state.dialogError, '', '重试成功后清空错误')
  assert(!state.items.some((item) => item.id === 'c'), '重试成功后移除该项')

  // 剩余 b 处理完 → 弹窗关闭、pendingCount 归零（一次真实调用，不走重复假成功）
  await ctrl.resolveDecision('b', 'allow-once')
  assert(!state.items.some((item) => item.id === 'b'), 'b 处理后从列表移除')
  assertEq(state.items.length, 0, '全部处理后 items 为空')
  assertEq(state.dialogOpen, false, '全部处理后弹窗关闭')
  assertEq(state.pendingCount, 0, '全部处理后角标归零')

  // 4b) F1：弹窗关闭后（如离场动画内旧闭包）调 resolveDecision 一律被拒绝，不发起 resolve
  listRef.current = [mkItem('f1')]
  await ctrl.refreshPending({ autoOpen: true })
  assertEq(state.dialogOpen, true, 'F1 场景弹窗已打开')
  const callsBeforeDismiss = resolveCalls.length
  ctrl.dismissDialog()
  await ctrl.resolveDecision('f1', 'allow-once')
  assertEq(resolveCalls.length, callsBeforeDismiss, '关闭弹窗后 resolveDecision 不发起任何 resolve 调用')
  assert(state.items.some((item) => item.id === 'f1'), '关闭后 resolve 守卫不移除本地 pending 项')

  // 4c) F2：busy（resolve 在途）期间 step/select/dismiss/再次 resolve 全部被拦，队列与 dismissedIds 不被污染
  const f2Items = [mkItem('f2a'), mkItem('f2b'), mkItem('f2c')]
  let f2Release = null
  const f2Calls = []
  const f2State = createInitialApprovalDialogState()
  const f2Ctrl = createApprovalDialogController(f2State, {
    fetchList: async () => ({ approvals: f2Items.map((it) => ({ ...it })) }),
    resolveItem: (id, decision) =>
      new Promise((resolve) => {
        f2Calls.push([id, decision])
        f2Release = () => {
          const idx = f2Items.findIndex((it) => it.id === id)
          if (idx >= 0) f2Items.splice(idx, 1)
          resolve({ ok: true })
        }
      })
  })
  await f2Ctrl.handlePendingPush(3)
  const f2Pending = f2Ctrl.resolveDecision('f2a', 'allow-once')
  assertEq(f2State.busyId, 'f2a', 'F2 resolve 在途 busyId 置位')
  f2Ctrl.stepDialog(1)
  f2Ctrl.selectDialogItem('f2b')
  f2Ctrl.dismissDialog()
  await f2Ctrl.resolveDecision('f2b', 'deny')
  assertEq(f2State.activeId, 'f2a', 'busy 中 step/select 不改变 activeId')
  assertEq(f2State.dialogOpen, true, 'busy 中 dismissDialog 不关闭弹窗')
  assert(!f2State.dismissedIds.includes('f2b') && !f2State.dismissedIds.includes('f2c'), 'busy 中 dismiss 不污染其它项 dismissedIds')
  assertEq(f2Calls.length, 1, 'busy 中第二次 resolveDecision 不重复发起')
  f2Release()
  await f2Pending
  assertEq(f2State.busyId, '', 'F2 busy 结束后 busyId 清空')
  assertEq(f2State.dialogOpen, true, '完成后仍有剩余项弹窗保持打开')

  // 4d) F3：在途 openDialog / autoOpen push 晚返回不得复活「期间被用户暂不决定关掉」的弹窗
  let f3List = [mkItem('fa'), mkItem('fb')]
  let f3UseDeferred = false
  const f3Deferreds = []
  const f3State = createInitialApprovalDialogState()
  const f3Ctrl = createApprovalDialogController(f3State, {
    fetchList: () => {
      if (!f3UseDeferred) return Promise.resolve({ approvals: f3List.map((it) => ({ ...it })) })
      return new Promise((resolve) => {
        f3Deferreds.push(() => resolve({ approvals: f3List.map((it) => ({ ...it })) }))
      })
    },
    resolveItem: async () => ({ ok: true })
  })
  await f3Ctrl.handlePendingPush(2)
  assertEq(f3State.dialogOpen, true, 'F3 初始弹窗已打开')
  f3UseDeferred = true
  const pOpen = f3Ctrl.openDialog('fb')
  f3Ctrl.dismissDialog()
  assertEq(f3State.dialogOpen, false, '在途 openDialog 期间 dismiss 关闭弹窗')
  f3Deferreds.shift()()
  const openResultAfterDismiss = await pOpen
  assertEq(f3State.dialogOpen, false, '慢 openDialog 返回后不得把已关闭弹窗重新弹开')
  assertEq(openResultAfterDismiss, false, '被作废的 openDialog 返回当前关闭状态 false')

  // 弹窗处于关闭且已有 dismissed 项，autoOpen push 在途期间又发生 dismiss → 新进入列表的 id 也不立刻弹开
  f3Ctrl.dismissDialog()
  const pPushSlow = f3Ctrl.handlePendingPush(2)
  f3Ctrl.dismissDialog()
  f3List = [mkItem('new-while-fetch'), mkItem('fa'), mkItem('fb')]
  f3Deferreds.shift()()
  await pPushSlow
  assertEq(f3State.dialogOpen, false, 'dismiss 之前在途的 autoOpen 刷新返回含新 id 也不立刻重弹')
  // 用户随后显式打开仍正常（没有被永久锁死）
  f3UseDeferred = false
  assertEq(await f3Ctrl.openDialog('new-while-fetch'), true, '随后显式 openDialog 正常打开')
  assertEq(f3State.dialogOpen, true, '显式打开后 dialogOpen=true')

  // 4e) F4：Esc 判定矩阵（输入法 isComposing / defaultPrevented / busy / 无 entry / 不可见）
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape' }, { visible: true, hasEntry: true, busy: false }), true, '普通 Esc 允许暂不决定关闭')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape', isComposing: true }, { visible: true, hasEntry: true, busy: false }), false, '输入法组合态 Esc 不关闭审批弹窗')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape', defaultPrevented: true }, { visible: true, hasEntry: true, busy: false }), false, '已 defaultPrevented 的 Esc 不处理')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Enter' }, { visible: true, hasEntry: true, busy: false }), false, '非 Esc 键不触发')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape' }, { visible: false, hasEntry: true, busy: false }), false, '不可见不触发')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape' }, { visible: true, hasEntry: false, busy: false }), false, '无条目（entry=null）不触发')
  assertEq(shouldDismissApprovalOnEsc({ key: 'Escape' }, { visible: true, hasEntry: true, busy: true }), false, 'busy 中 Esc 不关闭')

  // 4f) F5：resolve 尾部慢 refresh 为旧 seq 被丢弃时，不得覆盖新 push 写入的 pendingCount=5
  const f5Items = [mkItem('f5a'), mkItem('f5b')]
  const f5Deferreds = []
  let f5Immediate = true
  const f5State = createInitialApprovalDialogState()
  const f5Ctrl = createApprovalDialogController(f5State, {
    fetchList: () => {
      if (f5Immediate) return Promise.resolve({ approvals: f5Items.map((it) => ({ ...it })) })
      return new Promise((resolve, reject) => {
        f5Deferreds.push({ resolve, reject })
      })
    },
    resolveItem: async (id) => {
      const idx = f5Items.findIndex((it) => it.id === id)
      if (idx >= 0) f5Items.splice(idx, 1)
      return { ok: true }
    }
  })
  await f5Ctrl.handlePendingPush(2)
  f5Immediate = false
  const pResolve5 = f5Ctrl.resolveDecision('f5a', 'allow-once')
  await new Promise((resolveWait) => setTimeout(resolveWait, 0))
  assertEq(f5Deferreds.length, 1, 'resolve 尾部发起了慢列表刷新')
  const pPush5 = f5Ctrl.handlePendingPush(5)
  assertEq(f5Deferreds.length, 2, '新 push 发起了新的列表拉取')
  assertEq(f5State.pendingCount, 5, '新 push 先把角标写为 5')
  f5Deferreds[0].resolve({ approvals: [mkItem('f5b')] })
  await pResolve5
  assertEq(f5State.pendingCount, 5, '旧 resolve 尾部不得把新 push 的角标覆盖回旧长度')
  f5Deferreds[1].reject(new Error('network error'))
  await pPush5
  assertEq(f5State.pendingCount, 5, '新 push 拉取失败时角标也不被旧尾部改坏')

  // 5) 通知点击 openDialog：被忽略过的条目显式点通知可重新打开；过期 id 回退到其它 pending；无 pending 返回 false
  listRef.current = [mkItem('x'), mkItem('y')]
  ctrl.dismissDialog()
  ctrl.dismissDialog()
  state.dismissedIds = ['x']
  const opened = await ctrl.openDialog('x')
  assertEq(opened, true, '通知点击目标在 pending 返回 true')
  assertEq(state.dialogOpen, true, '通知点击打开弹窗')
  assertEq(state.activeId, 'x', '聚焦通知对应的 x')
  assert(!state.dismissedIds.includes('x'), '显式打开清除该 id 的忽略标记')

  const openedOther = await ctrl.openDialog('already-gone-id')
  assertEq(openedOther, true, '过期通知 id 但仍有其它 pending 时打开弹窗')
  assert(state.items.some((item) => item.id === state.activeId), 'activeId 回退到有效 pending 项')

  listRef.current = []
  const openedNone = await ctrl.openDialog('missing')
  assertEq(openedNone, false, '无任何 pending 时 openDialog 返回 false（交由 App 回落 /logs）')
  assertEq(state.dialogOpen, false, '无 pending 时不打开空弹窗')

  // 6) 并发列表刷新乱序：后发起的请求先返回，先发起后返回的旧响应不得覆盖新结果
  const deferred = []
  const slowState = createInitialApprovalDialogState()
  const slowCtrl = createApprovalDialogController(slowState, {
    fetchList: () => new Promise((resolve) => deferred.push(resolve)),
    resolveItem: async () => ({ ok: true })
  })
  const p1 = slowCtrl.refreshPending({ autoOpen: false })
  const p2 = slowCtrl.refreshPending({ autoOpen: false })
  assertEq(deferred.length, 2, '两次独立刷新各自发起查询')
  deferred[1]({ approvals: [mkItem('newer')] })
  await p2
  deferred[0]({ approvals: [mkItem('stale')] })
  await p1
  assertEq(slowState.items.length, 1, '只保留一份列表')
  assertEq(slowState.items[0].id, 'newer', '旧响应后返回也不得覆盖新列表')

  // 6b) 空态推送（窗口 focus/blur 高频触发 count=0）不发 fetchList（防路由离线时反复起 CLI 子进程）
  let emptyFetchCalls = 0
  const emptyState = createInitialApprovalDialogState()
  const emptyCtrl = createApprovalDialogController(emptyState, {
    fetchList: async () => {
      emptyFetchCalls += 1
      return { approvals: [] }
    },
    resolveItem: async () => ({ ok: true })
  })
  await emptyCtrl.handlePendingPush(0)
  await emptyCtrl.handlePendingPush(0)
  assertEq(emptyFetchCalls, 0, '空态且弹窗未开时 count=0 推送不调用 fetchList')
  assertEq(emptyState.pendingCount, 0, '空态角标仍为 0')

  // 6c) R1 对账输入防御纯函数：未知 kind 不跨表对账；畸形 list 响应返回 null 而非空表；__proto__ 防护
  assertEq(lib.listMethodForApprovalKind('plugin'), 'plugin.approval.list', 'plugin → plugin.approval.list')
  assertEq(lib.listMethodForApprovalKind('exec'), 'exec.approval.list', 'exec → exec.approval.list')
  assertEq(lib.listMethodForApprovalKind('system-agent'), 'openclaw.approval.list', 'system-agent → openclaw.approval.list')
  assertEq(lib.listMethodForApprovalKind('acpx-custom'), null, '未知 kind 返回 null（不跨表对账）')
  assertEq(lib.listMethodForApprovalKind('__proto__'), null, '__proto__ 经 hasOwnProperty 防护返回 null')
  assertEq(lib.extractListItemsStrict({ items: [1] }), null, '畸形 {items:[...]} 返回 null 而非空数组')
  assertEq(lib.extractListItemsStrict({ ok: true }), null, '缺 approvals 的响应返回 null')
  assertDeepEq(lib.extractListItemsStrict({ approvals: [1, 2] }), [1, 2], '标准 {approvals} 正常返回')
  assertDeepEq(lib.extractListItemsStrict([3]), [3], '直接数组正常返回')

  // 6d) R2：过期项被 reconcile/push 移除并切到下一条 B 时，A 遗留的 dialogError 被清空
  const r2Items = [mkItem('r2a'), mkItem('r2b')]
  const r2State = createInitialApprovalDialogState()
  const r2Ctrl = createApprovalDialogController(r2State, {
    fetchList: async () => ({ approvals: r2Items, source: 'route' }),
    resolveItem: async () => {
      throw new Error('审批已处理或已过期，请核对')
    }
  })
  await r2Ctrl.handlePendingPush(2)
  await r2Ctrl.resolveDecision('r2a', 'allow-once')
  assert(r2State.dialogError.includes('已处理或已过期'), 'R2 前置：A 失败产生 dialogError')
  r2Items.shift() // 模拟 reconcile 把 A 从网关 pending 移除并推送
  await r2Ctrl.handlePendingPush(1)
  assertEq(r2State.activeId, 'r2b', 'R2：自动切到下一条 B')
  assertEq(r2State.dialogError, '', 'R2：切到新条目 B 时清空上一条 A 的错误文案')

  // 7) F7 真实链路：approvalRoute + 真 IPC 信封（applied=false → ok:false message）经 preload 抛错语义进控制器 catch
  const routeScript = readFileSync(join(repoRoot, 'resources', 'approval-route.mjs'), 'utf8')
  assert(routeScript.includes('审批已处理或已过期'), 'applied=false（已过期/已处理）给可读原因')
  assert(routeScript.includes('reconcileKindPending'), 'applied=false 后拉网关列表对账剔除幽灵 pending')
  assertEq(parseControlLine(JSON.stringify({ type: 'resolve', id: 'x', decision: 'allow-always' })), null, '控制行仍拒绝 allow-always')

  const fakeRouteEntry = mkItem('ipc-expired-1')
  const fakeRoute = {
    status: () => ({ connected: true, capable: true, connId: 'c1', pending: 1, lastError: '' }),
    list: () => [fakeRouteEntry],
    resolve: async () => ({ ok: false, message: '审批已处理或已过期（可能已超时或已被其它端处理），请核对最新列表' }),
    checkGateLoaded: async () => true
  }
  const fakeClient = {
    gateStatus: () => ({ enabled: false, loadPathPresent: false, entryPresent: false }),
    list: async () => ({ ok: false, code: 'CLI_FAILED', message: 'unused' }),
    resolve: async () => ({ ok: false, message: 'unused' })
  }
  const ipcHandlers = new Map()
  registerApprovalIpc({ handle: (ch, fn) => ipcHandlers.set(ch, fn) }, { client: fakeClient, route: fakeRoute })
  const envelope = await ipcHandlers.get(APPROVAL_CHANNELS.resolve)({}, { id: 'ipc-expired-1', decision: 'allow-once' })
  assertEq(envelope.ok, false, 'applied=false 经 IPC 返回 ok:false 信封（不假成功）')
  assertEq(envelope.error.code, 'DB_ERROR', '失败信封 code 为 DB_ERROR')

  const f7Items = [fakeRouteEntry]
  const f7State = createInitialApprovalDialogState()
  const f7Ctrl = createApprovalDialogController(f7State, {
    fetchList: async () => ({ approvals: f7Items, source: 'route' }),
    resolveItem: async (id, decision) => {
      // 模拟 preload call 信封解包：ok:false 时抛带 message 的 Error（不当作成功返回值）
      const res = await ipcHandlers.get(APPROVAL_CHANNELS.resolve)({}, { id, decision })
      if (!res.ok) throw new Error(res.error.message)
      return res.data
    }
  })
  await f7Ctrl.handlePendingPush(1)
  assertEq(f7State.dialogOpen, true, 'F7 初始弹窗已打开')
  await f7Ctrl.resolveDecision('ipc-expired-1', 'allow-once')
  assert(f7State.dialogError.includes('已处理或已过期'), '控制器 catch 拿到 IPC 真实过期文案而非泛化假成功')
  assert(f7Items.includes(f7State.items.find((it) => it.id === 'ipc-expired-1')) || f7State.items.some((it) => it.id === 'ipc-expired-1'), '网关对账前 pending 项不被假删')
  assertEq(f7State.busyId, '', '失败后 busyId 复位')
  return '审批弹窗控制器行为 ✓'
})

// ── R7 reconcileKindPending 真子进程 + 可控 WebSocket 时序测试（防 TOCTOU 误删新到达审批）──
await r.check('R7', 'applied=false 对账行为：正常剔除网关已消失幽灵；list 慢响应期间新到存活审批不被误删/不广播假 resolved', async () => {
  const preloadPath = join(TMP, 'fake-ws-preload.mjs')
  const preloadCode = [
    "const mkRaw = (id) => ({",
    "  id, approvalKind: 'plugin', createdAtMs: Date.now(), expiresAtMs: Date.now() + 120000,",
    "  request: { title: 'tool op ' + id, description: 'desc ' + id, toolName: 'Bash', agentId: 'main', sessionKey: 'agent:main:test:' + id }",
    "})",
    "class FakeWebSocket {",
    "  constructor(url) {",
    "    this.url = url",
    "    this.readyState = 1",
    "    this.handlers = {}",
    "    this.pluginListCount = 0",
    "    setTimeout(() => this.emitEvent({ type: 'event', event: 'connect.challenge', payload: {} }), 10)",
    "  }",
    "  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn) }",
    "  removeEventListener() {}",
    "  emitEvent(obj) { const data = JSON.stringify(obj); for (const fn of this.handlers.message ?? []) fn({ data }) }",
    "  respond(id, payload, delay = 5) { setTimeout(() => this.emitEvent({ type: 'res', id, ok: true, payload }), delay) }",
    "  send(raw) {",
    "    const msg = JSON.parse(raw)",
    "    if (msg.method === 'connect') { this.respond(msg.id, { server: { connId: 'conn-1' }, protocol: 4 }, 5); return }",
    "    if (msg.method === 'plugin.approval.list') {",
    "      this.pluginListCount += 1",
    "      if (this.pluginListCount === 1) { this.respond(msg.id, { approvals: [mkRaw('ghost-1')] }, 10); return }",
    "      if (process.env.FAKE_WS_SCENARIO === 'toctou') {",
    "        // 模拟 list 请求发出后、响应返回前，网关经 WS 广播了一条新到达且仍存活的审批",
    "        setTimeout(() => this.emitEvent({ type: 'event', event: 'plugin.approval.requested', payload: mkRaw('live-new-2') }), 15)",
    "        this.respond(msg.id, { approvals: [] }, 120)",
    "        return",
    "      }",
    "      this.respond(msg.id, { approvals: [] }, 20)",
    "      return",
    "    }",
    "    if (msg.method === 'exec.approval.list' || msg.method === 'openclaw.approval.list') { this.respond(msg.id, { approvals: [] }, 5); return }",
    "    if (msg.method === 'approval.resolve') { this.respond(msg.id, { applied: false }, 5); return }",
    "    this.respond(msg.id, {}, 5)",
    "  }",
    "  close() { this.readyState = 3; for (const fn of this.handlers.close ?? []) fn({}) }",
    "}",
    "Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true })"
  ].join('\n')
  writeFileSync(preloadPath, preloadCode, 'utf8')

  async function runScenario(mode) {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(preloadPath).href, join(repoRoot, 'resources', 'approval-route.mjs')],
      {
        env: {
          ...process.env,
          FAKE_WS_SCENARIO: mode,
          UMI_APPROVAL_GATEWAY_URL: 'ws://fake.invalid/ws',
          UMI_APPROVAL_GATEWAY_TOKEN: 'fake-token'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
    const msgs = []
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          try {
            msgs.push(JSON.parse(line))
          } catch {
            /* 忽略非 JSON 诊断行 */
          }
        }
        idx = buf.indexOf('\n')
      }
    })
    const waitUntil = async (pred, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (pred()) return
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error(`${mode} 等待超时：${label}（已收到 ${msgs.map((m) => m.type + ':' + (m.id ?? m.entry?.id ?? '')).join(',')}）`)
    }
    const hardTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, 10000)
    try {
      await waitUntil(() => msgs.some((m) => m.type === 'ready'), 6000, 'route ready')
      const baseCount = msgs.length
      child.stdin.write(`${JSON.stringify({ type: 'resolve', id: 'ghost-1', decision: 'deny' })}\n`)
      await waitUntil(
        () => msgs.slice(baseCount).some((m) => m.type === 'resolve-result' && m.id === 'ghost-1'),
        4000,
        'resolve-result'
      )
      if (mode === 'toctou') {
        await waitUntil(
          () => msgs.slice(baseCount).some((m) => m.type === 'requested' && m.entry?.id === 'live-new-2'),
          4000,
          '在途新 requested 到达'
        )
      }
      // 给慢 list（120ms）响应回到子进程并执行对账循环充足窗口，若有误删 resolved 必在此窗口内到达
      await new Promise((r) => setTimeout(r, 800))
      return msgs.slice(baseCount)
    } finally {
      clearTimeout(hardTimer)
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
      await new Promise((resolveExit) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          resolveExit()
        }, 2000)
        child.once('exit', () => {
          clearTimeout(t)
          resolveExit()
        })
      })
    }
  }

  // 1) 正常对账：ghost-1 在网关 list 中已消失 → 子进程本地删除并发 decision='reconciled' 的 resolved
  const normalMsgs = await runScenario('normal')
  const normalResolveResult = normalMsgs.find((m) => m.type === 'resolve-result' && m.id === 'ghost-1')
  assert(normalResolveResult && normalResolveResult.ok === false && normalResolveResult.message.includes('已处理或已过期'), '正常对账：applied=false 给可读原因')
  const normalResolved = normalMsgs.filter((m) => m.type === 'resolved').map((m) => m.id)
  assertDeepEq(normalResolved, ['ghost-1'], '正常对账：只剔除网关已不存在的 ghost-1 并通知宿主')
  assert(normalMsgs.some((m) => m.type === 'resolved' && m.id === 'ghost-1' && m.decision === 'reconciled'), '对账删除标记 decision=reconciled')

  // 2) TOCTOU：list 慢响应在途期间新到 live-new-2（仍存活）→ 只允许清理对账前已存在的幽灵 ghost-1，绝不误删 live-new-2
  const toctouMsgs = await runScenario('toctou')
  assert(toctouMsgs.some((m) => m.type === 'requested' && m.entry?.id === 'live-new-2'), 'TOCTOU：live-new-2 确实在对账在途期间到达并通知了宿主')
  const toctouResolvedIds = toctouMsgs.filter((m) => m.type === 'resolved').map((m) => m.id)
  assert(!toctouResolvedIds.includes('live-new-2'), `TOCTOU 红线：新到达仍存活的 live-new-2 不得被对账误删（实际 resolved=${JSON.stringify(toctouResolvedIds)}）`)
  assertDeepEq(toctouResolvedIds, ['ghost-1'], 'TOCTOU：仍只清理对账发起前的幽灵候选 ghost-1')
  return '对账真子进程时序行为 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-route.json'), result)
console.log('结果已写入 test/accept-result-approval-route.json')
process.exit(ok ? 0 : 1)
