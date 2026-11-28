// test/approval-surface.accept.mjs —— 审批面（pending 列表 / allow-once / deny）验收
//
// 为什么测它：这是"用户做安全决定"的入口，底层是 OpenClaw CLI approvals。
// 本套件不打真网关（accept 不启动网关），用可注入 runner 锁：
//   1) CLI JSON 解析/形状/错误码（网关未启动要可读，不抛宿主）；
//   2) 只支持 allow-once/deny；id 白名单；调 CLI 用参数数组（不过 shell）；
//   3) IPC 信封/参数校验；页面接线（轮询在打开时启动、离开清理）。
// 真实 CLI 端到端需要网关运行，属于手工验证（见交付说明"已知限制"）。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'approval-surface-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const clientMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalClient.ts', 'approval-client.mjs')).href)
const ipcMod = await import(pathToFileURL(bundleEntry('electron/main/ipc/host/approvals.ts', 'approvals-ipc.mjs')).href)
const { createApprovalClient, parseApprovalsOutput, readApprovalGateStatus } = clientMod
const { registerApprovalIpc, APPROVAL_CHANNELS } = ipcMod

const r = new Recorder('审批面（CLI pending / allow-once / deny / IPC / 页面接线）')

function fakeRunner(queue) {
  const calls = []
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      const next = queue.shift()
      if (!next) throw new Error('runner queue empty')
      return next
    }
  }
}

function makeClient(queue, config = {}) {
  const runner = fakeRunner(queue)
  const client = createApprovalClient({
    dataDir: () => join(TMP, 'data'),
    nodePath: () => 'C:/runtime/node.exe',
    port: () => 3213,
    run: runner.run,
    listTimeoutMs: 5000,
    resolveTimeoutMs: 5000,
    ...config
  })
  return { client, runner }
}

const entry = {
  id: '3f7a1c2e-9b4d-4a11-8f60-2d5e7c1a9b88',
  kind: 'plugin',
  summary: '写入文件：/tmp/notes.md',
  createdAtMs: 1730000000000,
  expiresAtMs: 1730000120000,
  agent: 'main',
  session: 'conv:plugin:demo:default'
}

/** 真实 CLI 形状：字段是 agentId/sessionKey，且无 ok 包裹（exec-approvals-cli 输出） */
const realEntry = {
  id: '3f7a1c2e-9b4d-4a11-8f60-2d5e7c1a9b88',
  kind: 'exec',
  summary: 'rm -rf /tmp/x',
  createdAtMs: 1730000000000,
  expiresAtMs: 1730000120000,
  agentId: 'main',
  sessionKey: 'conv:plugin:demo:default'
}

// ── S1 解析：JSON 对象/数组、字段白名单、非法 id 过滤 ──
await r.check('S1', 'parseApprovalsOutput：对象/数组；白名单；非法 id 丢弃', async () => {
  const object = parseApprovalsOutput(JSON.stringify({ ok: true, approvals: [entry] }))
  const realShape = parseApprovalsOutput(JSON.stringify({ approvals: [realEntry] }))
  assertEq(realShape.ok, true, '真实 CLI 形状（无 ok 包裹）')
  assertEq(realShape.approvals[0].kind, 'exec', '真实 kind')
  assertEq(realShape.approvals[0].agent, 'main', 'agentId fallback')
  assertEq(realShape.approvals[0].session, 'conv:plugin:demo:default', 'sessionKey fallback')
  assertEq(realShape.approvals[0].summaryTruncated, false, '未截断标记')
  assertEq(object.ok, true, '对象形式')
  assertEq(object.approvals.length, 1, '一条')
  assertEq(object.approvals[0].summary, '写入文件：/tmp/notes.md', 'summary')
  assertEq(object.approvals[0].kind, 'plugin', 'kind')

  const array = parseApprovalsOutput(JSON.stringify([entry]))
  assertEq(array.ok, true, '数组形式')

  const dirty = parseApprovalsOutput(
    JSON.stringify({
      ok: true,
      approvals: [
        { ...entry, id: 'bad\u0000id' },
        { ...entry, summary: 'line1\nline2\u0000', extra: 'secret' },
        null
      ]
    })
  )
  assertEq(dirty.ok, true, '仍可解析')
  assertEq(dirty.approvals.length, 1, '非法 id/null 被丢弃')
  assert(!dirty.approvals[0].summary.includes('\n'), 'summary 去换行')
  assert(!('extra' in dirty.approvals[0]), '非白名单字段丢弃')
  return '对象/数组/脏数据 ✓'
})

// ── S2 错误：网关未启动/非 JSON/空输出都要可读 ──
await r.check('S2', '解析错误：网关未启动/非 JSON/空输出 → 可读 code', async () => {
  const refused = parseApprovalsOutput(
    JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Gateway not reachable at ws://127.0.0.1:18789 (ECONNREFUSED)' } })
  )
  assertEq(refused.ok, false, '失败')
  assertEq(refused.code, 'GATEWAY_UNREACHABLE', '网关不可达')
  assert(refused.message.includes('网关未运行'), '可读文案')

  const garbled = parseApprovalsOutput('not json')
  assertEq(garbled.code, 'PARSE_FAILED', '非 JSON')
  const empty = parseApprovalsOutput('')
  assertEq(empty.code, 'PARSE_FAILED', '空输出')
  const missing = parseApprovalsOutput(JSON.stringify({ ok: true }))
  assertEq(missing.code, 'PARSE_FAILED', '缺 approvals 数组')
  return '错误码 ✓'
})

// ── S3 客户端：CLI 参数/环境/超时/失败；resolve 只收 allow-once/deny；id 白名单 ──
await r.check('S3', 'client：CLI 参数数组；超时/启动失败可读；resolve 校验', async () => {
  const success = makeClient([{ code: 0, stdout: JSON.stringify({ ok: true, approvals: [entry] }), stderr: '' }])
  const listed = await success.client.list()
  assertEq(listed.ok, true, 'list ok')
  assertEq(listed.approvals.length, 1, 'list 条数')
  const call = success.runner.calls[0]
  assert(call.args.includes('approvals') && call.args.includes('pending') && call.args.includes('--json'), 'CLI 参数')
  assert(call.command.includes('node'), '用绿色 node 启动')
  assert(call.options.env.OPENCLAW_CONFIG_DIR, '带 OPENCLAW_CONFIG_DIR')
  assertEq(call.options.env.OPENCLAW_GATEWAY_PORT, '3213', 'P0：必须把 App 网关端口传给 CLI（否则探 18789）')
  assert(!call.args.some((arg) => /[;&|]/.test(arg)), '参数不拼接 shell 元字符')

  const timeout = makeClient([{ code: -1, stdout: '', stderr: '' }])
  const timed = await timeout.client.list()
  assertEq(timed.ok, false, '超时失败')
  assertEq(timed.code, 'CLI_TIMEOUT', '超时 code')

  const spawnFail = makeClient([{ code: -2, stdout: '', stderr: '' }])
  const failed = await spawnFail.client.list()
  assertEq(failed.code, 'CLI_FAILED', '启动失败 code')

  const resolveRunner = makeClient([{ code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }])
  assertEq((await resolveRunner.client.resolve(entry.id, 'allow-once')).ok, true, 'resolve allow-once')
  assertEq(resolveRunner.runner.calls[0].args[2], 'resolve', '子命令 resolve')
  assertEq(resolveRunner.runner.calls[0].args[3], entry.id, 'id 作为独立参数')
  assertEq(resolveRunner.runner.calls[0].args[4], 'allow-once', 'decision 作为独立参数')

  const badId = await resolveRunner.client.resolve('-danger', 'deny')
  assertEq(badId.code, 'VALIDATION_ERROR', '非法 id')
  const badDecision = await resolveRunner.client.resolve(entry.id, 'allow-always')
  assertEq(badDecision.code, 'VALIDATION_ERROR', '不允许 allow-always')
  assertEq(resolveRunner.runner.calls.length, 1, '非法输入不调 CLI')

  // resolve 也要把"网关不可达"映射成可读 code（不能漏成 CLI_FAILED + 原始路径）
  const resolveGatewayDown = makeClient([
    { code: 1, stdout: JSON.stringify({ ok: false, error: { message: 'Gateway not reachable at ws://127.0.0.1:3213 (ECONNREFUSED)' } }), stderr: '' }
  ])
  const gatewayDown = await resolveGatewayDown.client.resolve(entry.id, 'deny')
  assertEq(gatewayDown.ok, false, 'resolve 失败')
  assertEq(gatewayDown.code, 'GATEWAY_UNREACHABLE', 'resolve 网关不可达 code')
  assert(!gatewayDown.message.includes('C:\\'), '不把本地路径回给 UI')

  // resolve 超时要明确"结果未知"，避免用户以为没生效
  const resolveTimeout = makeClient([{ code: -1, stdout: '', stderr: '' }])
  const timedResolve = await resolveTimeout.client.resolve(entry.id, 'allow-once')
  assertEq(timedResolve.code, 'CLI_TIMEOUT', 'resolve 超时')
  assert(timedResolve.message.includes('结果未知'), '超时文案提示结果未知')
  return '参数/端口/超时/网关错误/校验 ✓'
})

// ── S4 IPC：信封/参数校验/客户端失败映射 ──
await r.check('S4', 'IPC：list/resolve 信封；非法 decision 不调客户端；失败映射 DB_ERROR', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  let resolveCalls = 0
  let listMode = 'ok'
  let gateCalls = []
  registerApprovalIpc(fakeIpc, {
    client: {
      list: async () =>
        listMode === 'ok'
          ? { ok: true, approvals: [entry] }
          : { ok: false, code: 'GATEWAY_UNREACHABLE', message: 'OpenClaw 网关未运行' },
      resolve: async () => {
        resolveCalls += 1
        return { ok: true }
      },
      gateStatus: () => ({ enabled: true, loadPathPresent: true, entryPresent: true }),
      decisions: ['allow-once', 'deny']
    },
    setGate: async (enabled) => {
      gateCalls.push(enabled)
      return { ok: true }
    }
  })
  assertEq(handlers.size, 4, '四个通道（list/resolve/status/set-gate）')

  const status = await handlers.get(APPROVAL_CHANNELS.status)({})
  assertEq(status.ok, true, 'status 成功')
  assertEq(status.data.enabled, true, 'status 数据')
  assertEq(status.data.routeConnected, false, '无路由时 routeConnected=false')

  const badGate = await handlers.get(APPROVAL_CHANNELS.setGate)({}, { enabled: 'yes' })
  assertEq(badGate.ok, false, 'setGate 非布尔拒绝')
  assertEq(gateCalls.length, 0, '非法参数不写配置')

  const listOk = await handlers.get(APPROVAL_CHANNELS.list)({})
  assertEq(listOk.ok, true, 'list 成功')
  assertEq(listOk.data.approvals.length, 1, 'list 数据')

  listMode = 'fail'
  const listFail = await handlers.get(APPROVAL_CHANNELS.list)({})
  assertEq(listFail.ok, false, 'list 失败')
  assertEq(listFail.error.code, 'DB_ERROR', '失败信封')

  const badDecision = await handlers.get(APPROVAL_CHANNELS.resolve)({}, { id: entry.id, decision: 'allow-always' })
  assertEq(badDecision.ok, false, '非法 decision')
  assertEq(badDecision.error.code, 'VALIDATION_ERROR', '参数错误码')
  assertEq(resolveCalls, 0, '非法参数不调客户端')

  const okResolve = await handlers.get(APPROVAL_CHANNELS.resolve)({}, { id: entry.id, decision: 'deny' })
  assertEq(okResolve.ok, true, 'resolve 成功')
  assertEq(resolveCalls, 1, '调一次客户端')
  return '信封/校验/映射 ✓'
})

// ── S5 接线：IPC 注册/preload/页面轮询与清理；不出现 durable allow-always ──
await r.check('S5', '接线：index/preload/Logs 轮询与清理；只支持 allow-once/deny', async () => {
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('registerApprovalIpc(ipcMain'), '宿主注册审批 IPC')
  assert(index.includes('createApprovalClient'), '宿主创建客户端')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'approvals:list'") && preload.includes("'approvals:resolve'"), 'preload 暴露通道')
  assert(preload.includes("'approvals:status'"), 'preload 暴露 gate 状态')
  assert(preload.includes("'approvals:set-gate'"), 'preload 暴露 setGate')
  assert(preload.includes('routeConnected'), 'preload 暴露路由状态')
  assert(preload.includes("'allow-once' | 'deny'"), 'preload 类型只允许两种决定')
  const logs = readFileSync(join(repoRoot, 'src/views/Logs.vue'), 'utf8')
  assert(logs.includes('setInterval(') && logs.includes('loadApprovals()'), '页面轮询')
  assert(logs.includes('onUnmounted') && logs.includes('clearInterval'), '离开清理')
  assert(logs.includes('允许一次') && logs.includes('拒绝'), '两种决定按钮')
  assert(!logs.includes('allow-always'), '页面不得提供永久放行')
  assert(logs.includes('审批闸门未启用'), 'gate 未启用时页面明确提示')
  assert(logs.includes('routeConnected'), '页面显示路由连接状态')
  assert(logs.includes('enableGate') && logs.includes('disableGate'), '页面启用/停用入口')
  assert(logs.includes('ConfirmDialog'), '启用前有二次确认')
  assert(logs.includes('fetchApprovals') && logs.includes('await fetchApprovals()'), 'resolve 后强制刷新（不被 busy 早退挡住）')
  const resolveBlock = logs.slice(logs.indexOf('async function resolveApproval'))
  const busyReset = resolveBlock.indexOf('approvalBusy.value = false')
  const fetchAfter = resolveBlock.indexOf('await fetchApprovals()')
  assert(fetchAfter > 0, 'resolve 后强制刷新列表')
  // 真机反馈：旧实现先释放 busy 再刷新，刷新窗口里按钮又可点（第二下只会"结果未知"）。
  // 现在 busy 保持到刷新完成，且先本地移除卡片，立即反馈。
  assert(busyReset > fetchAfter, '刷新完成前 busy 保持（防重复点击）')
  assert(
    resolveBlock.indexOf('approvals.value = approvals.value.filter') > 0,
    'resolve 成功后先本地移除卡片（不依赖路由列表回包时序）'
  )
  return '接线 + 清理 ✓'
})

// ── S6 gate 状态：从 openclaw.json 读 entries/load.paths（未启用时页面要明说） ──
await r.check('S6', 'readApprovalGateStatus：启用/仅 load path/未启用三态', async () => {
  const dir = join(TMP, 'gate-data')
  const configDir = join(dir, 'config', '.openclaw')
  mkdirSync(configDir, { recursive: true })
  const write = (payload) => {
    writeFileSync(join(configDir, 'openclaw.json'), JSON.stringify(payload), 'utf8')
    return readApprovalGateStatus(dir)
  }
  const disabled = write({ plugins: { load: { paths: ['/feiyu-guard'] }, entries: {} } })
  assertEq(disabled.enabled, false, '未启用')
  assertEq(disabled.loadPathPresent, false, '无 load path')
  const partial = write({ plugins: { load: { paths: ['/openclaw-plugins/umi-approval'] }, entries: {} } })
  assertEq(partial.loadPathPresent, true, '有 load path')
  assertEq(partial.enabled, false, '但未 enabled')
  const enabled = write({
    plugins: {
      load: { paths: ['/openclaw-plugins/umi-approval'] },
      entries: { 'umi-approval': { enabled: true, config: { version: 1 } } }
    }
  })
  assertEq(enabled.enabled, true, '启用')
  assertEq(enabled.entryPresent, true, 'entries 存在')
  return '三态 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-surface.json'), result)
console.log('结果已写入 test/accept-result-approval-surface.json')
process.exit(ok ? 0 : 1)
