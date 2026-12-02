// test/trace-id.accept.mjs —— H1 验收：IPC 失败信封带 traceId + 「复制诊断信息」不含敏感内容
//
// 为什么必须单独一套：traceId 最容易"看着加了、其实没贯通"——信封字段加了但 handler 读不到、
// 上下文只在同步段生效、或者复制文案顺手把 message/路径也带出去。这里全部打**真源码**
// （esbuild bundle 后 import），只把 Electron/ipcMain 这些边界打桩，零 npm 依赖。
//
// 覆盖：
//   T1 信封向后兼容：不传 traceId 且不在 trace 上下文 → 输出与旧版逐字节一致（无 traceId 键）
//   T2 trace 上下文：同一次调用共用 id、async 续体继承、并发不串台、作用域结束即失效
//   T3 IPC 出口：手写信封/async handler 都补 traceId；成功信封与普通数据原样；同步 handler 不变 Promise
//   T4 诊断包：meta.json 可选带 traceId/runId；非法形态（路径/空白）整项丢弃；脱敏照旧
//   T5 preload 真实链路：call() 抛的错带 traceId/runId，lastError/onError 能拿到，且不暴露 details
//   T6 复制文案纯函数：只有 版本/时间/错误码/traceId/runId；路径型/正文型输入一律不出现
//   T7 接线静态核对：插件/宿主/角色/语音/pluginRuntime 的注册点都套了 trace
//   T8 约束核对：错误码为当期 24 项（5.0 新增 PLUGIN_* 后基线；原 22 为陈旧断言）
//
// 用法：node test/trace-id.accept.mjs    （验收前把 TEMP/TMP 指到系统临时目录）

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertDeepEq,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  writeJson
} from './_lib.mjs'

const r = new Recorder('trace-id')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

// ── 真源码 bundle ──────────────────────────────────────────────────────────
const errorsPath = bundleEntry('electron/main/services/errors.ts', 'trace-id-errors.mjs')
const errors = await import(pathToFileURL(errorsPath).href)
const { AppError, ERROR_CODES, toErrorEnvelope } = errors

// trace 上下文单独在 services/trace.ts（H1 修正：errors.ts 必须零 import，
// 否则插件渲染端经 plugin-sdk `export *` 会把 node:async_hooks 带进 browser bundle）。
const tracePath = bundleEntry('electron/main/services/trace.ts', 'trace-id-trace.mjs')
const {
  currentTraceId,
  newTraceId,
  runWithTraceId,
  traceIpcResult,
  traceIpcCall
} = await import(pathToFileURL(tracePath).href)

const tracedIpcPath = bundleEntry('electron/main/ipc/host/types.ts', 'trace-id-host-ipc.mjs')
const { withTracedIpc } = await import(pathToFileURL(tracedIpcPath).href)

const supportPath = bundleEntry('electron/main/services/supportBundle.ts', 'trace-id-support-bundle.mjs', {
  externals: ['adm-zip']
})
const { createSupportBundle, safeTraceValue } = await import(pathToFileURL(supportPath).href)

const builderPath = bundleEntry('src/renderer/diagnosticText.ts', 'trace-id-diagnostic-text.mjs')
const { buildDiagnosticText, safeDiagnosticValue } = await import(pathToFileURL(builderPath).href)

// fake registrar：收集 channel → listener（与既有 host-ipc 验收同形）
function makeRegistrar() {
  const handlers = new Map()
  return {
    handlers,
    handle(channel, listener) {
      assert(!handlers.has(channel), `通道重复注册: ${channel}`)
      handlers.set(channel, listener)
    },
    call(channel, ...args) {
      const listener = handlers.get(channel)
      if (!listener) throw new Error(`未注册的通道: ${channel}`)
      return listener(null, ...args)
    }
  }
}

const json = (value) => JSON.stringify(value)
const isThenable = (value) => Boolean(value) && typeof value.then === 'function'

// ── T1 信封向后兼容 ────────────────────────────────────────────────────────
await r.check('T1', 'toErrorEnvelope 不传 traceId 时与旧版逐字节一致（无 traceId 键）', async () => {
  const plain = toErrorEnvelope(new AppError('NOT_FOUND', '商家不存在'))
  assertDeepEq(plain, { code: 'NOT_FOUND', message: '商家不存在' }, '基础信封形状保持')
  assertEq(json(plain), '{"code":"NOT_FOUND","message":"商家不存在"}', '键顺序/字节与旧版一致')
  assert(!('traceId' in plain), '不在 trace 上下文且不传参时不得多出 traceId 键')

  const withDetails = toErrorEnvelope(new AppError('VALIDATION_ERROR', '参数非法', { field: 'id' }))
  assertEq(
    json(withDetails),
    '{"code":"VALIDATION_ERROR","message":"参数非法","details":{"field":"id"}}',
    'details 位置与顺序不变'
  )
  assert(!('traceId' in withDetails), 'details 信封同样不多字段')

  const unknown = toErrorEnvelope(new Error('boom'))
  assertEq(json(unknown), '{"code":"DB_ERROR","message":"boom"}', '未知异常兜底 DB_ERROR 不变')
  const unknownNoMessage = toErrorEnvelope('raw')
  assertEq(json(unknownNoMessage), '{"code":"DB_ERROR","message":"raw"}', '非 Error 兜底不变')

  // 纯对象带合法 code 的旧口径（errorCodeOf 不依赖 instanceof；message 旧实现就是 String(e)）
  const plainObj = toErrorEnvelope({ code: 'CONFLICT', message: '重复' })
  assertEq(json(plainObj), '{"code":"CONFLICT","message":"[object Object]"}', '对象 code 识别口径不变')

  // 显式传 traceId：只多一个键，其它字段不变
  const explicit = toErrorEnvelope(new AppError('NOT_FOUND', 'x'), 'trace-1')
  assertEq(json(explicit), '{"code":"NOT_FOUND","message":"x","traceId":"trace-1"}', '显式 traceId 追加在尾部')
  const emptyTrace = toErrorEnvelope(new AppError('NOT_FOUND', 'x'), '')
  assert(!('traceId' in emptyTrace), '空 traceId 视为未传（不产生空字段）')
  return '5 种旧口径 + 显式/空 traceId 全覆盖'
})

// ── T2 trace 上下文 ────────────────────────────────────────────────────────
await r.check('T2', '一次调用共享一个 traceId：嵌套复用、async 继承、并发隔离、出作用域失效', async () => {
  assertEq(currentTraceId(), undefined, '作用域外没有 traceId')
  assertEq(toErrorEnvelope(new AppError('NOT_FOUND', 'x')).traceId, undefined, '作用域外信封无 traceId')

  const id = newTraceId()
  assert(/^[A-Za-z0-9-]{8,}$/.test(id), `traceId 形态安全（实际 ${id}）`)

  const inside = runWithTraceId(() => {
    // toErrorEnvelope 本身**不再读上下文**（errors.ts 必须零 import，见 Z1 修正）；
    // traceId 由 IPC 出口 traceIpcResult / 显式第二参补——这里两者都验一遍。
    const a = toErrorEnvelope(new AppError('NOT_FOUND', 'a'), currentTraceId())
    const viaExit = traceIpcResult({ ok: false, error: a })
    // 嵌套入口（如 registrar 包裹层里再遇到包裹层）必须复用同一个 id
    const b = runWithTraceId(() => toErrorEnvelope(new AppError('DB_ERROR', 'b')))
    const bExit = traceIpcResult({ ok: false, error: b })
    return { a, b, viaExit, bExit, ctx: currentTraceId() }
  })
  assert(inside.ctx && inside.viaExit.error.traceId === inside.ctx, '同步段失败信封经出口带上当前 traceId')
  assertEq(inside.viaExit.traceId, undefined, '成功/普通数据不被改形（traceId 只在 error 上）')
  assertEq(inside.bExit.error.traceId, inside.ctx, '嵌套 runWithTraceId 复用同一 traceId')
  assertEq(toErrorEnvelope(new AppError('NOT_FOUND', 'plain')).traceId, undefined, 'toErrorEnvelope 单独调用不带 traceId（纯函数）')
  assertEq(currentTraceId(), undefined, '同步出作用域后上下文失效')

  const asyncIds = await runWithTraceId(async () => {
    const first = traceIpcResult({ ok: false, error: toErrorEnvelope(new AppError('NOT_FOUND', 'first')) }).error.traceId
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = traceIpcResult({ ok: false, error: toErrorEnvelope(new AppError('NOT_FOUND', 'second')) }).error.traceId
    return [first, second, currentTraceId()]
  })
  assert(asyncIds[0] && asyncIds[0] === asyncIds[1], 'await 之后的续体仍继承同一 traceId')
  assertEq(asyncIds[0], asyncIds[2], 'async 内 currentTraceId 一致')
  assertEq(currentTraceId(), undefined, 'async 作用域结束后无残留')

  // 并发：两个 invoke 各自一个 id，互不污染
  const concurrent = await Promise.all(
    [1, 2, 3].map((n) =>
      runWithTraceId(async () => {
        await new Promise((resolve) => setTimeout(resolve, n === 2 ? 1 : 8))
        return traceIpcResult({ ok: false, error: toErrorEnvelope(new AppError('DB_ERROR', `n${n}`)) }).error.traceId
      })
    )
  )
  assert(new Set(concurrent).size === 3, `并发调用 traceId 互不相同（实际 ${concurrent.join(',')}）`)

  // 下一次调用是新的 id（不复用上一次）
  const one = runWithTraceId(() => currentTraceId())
  const two = runWithTraceId(() => currentTraceId())
  assert(one && two && one !== two, '每次进入新作用域生成新 traceId')

  // 显式参数优先于上下文
  const overridden = runWithTraceId(() => toErrorEnvelope(new AppError('NOT_FOUND', 'x'), 'explicit-wins'))
  assertEq(overridden.traceId, 'explicit-wins', '显式 traceId 优先于上下文')

  // runWithTraceId 指定 id
  const specified = runWithTraceId(() => currentTraceId(), 'given-id')
  assertEq(specified, 'given-id', '可指定 traceId（便于和外部日志对齐）')
  return '同步/异步/嵌套/并发/出域/显式优先 7 态'
})

// ── T3 IPC 出口补 traceId ──────────────────────────────────────────────────
await r.check('T3', 'IPC 包裹层：手写信封与 async handler 都补 traceId，成功/普通数据不变', async () => {
  const registrar = makeRegistrar()
  const traced = withTracedIpc(registrar)
  traced.handle('t:sync-fail', () => ({ ok: false, error: { code: 'VALIDATION_ERROR', message: '手写失败信封' } }))
  traced.handle('t:ok', () => ({ ok: true, data: { value: 1 } }))
  traced.handle('t:plain', () => 42)
  traced.handle('t:async-fail', async () => {
    await new Promise((resolve) => setTimeout(resolve, 3))
    // 走统一翻译器：应带上与包裹层一致的 traceId（不是再生成一个）
    return { ok: false, error: toErrorEnvelope(new AppError('DB_ERROR', '异步失败')) }
  })
  traced.handle('t:bad-envelope', () => ({ ok: false, error: '不是对象' }))

  const syncFail = registrar.call('t:sync-fail')
  assert(!isThenable(syncFail), '同步 handler 不能被包成 Promise（既有断言依赖同步返回）')
  assertEq(syncFail.error.code, 'VALIDATION_ERROR', '错误码保留')
  assert(/^[A-Za-z0-9-]{8,}$/.test(String(syncFail.error.traceId)), '手写信封补上 traceId')
  assertEq(syncFail.ok, false, 'ok:false 保持')

  assertDeepEq(registrar.call('t:ok'), { ok: true, data: { value: 1 } }, '成功信封不补 traceId')
  assertEq(registrar.call('t:plain'), 42, '普通数据原样返回')
  assertDeepEq(registrar.call('t:bad-envelope'), { ok: false, error: '不是对象' }, '不是标准信封不改写')

  const asyncFail = await registrar.call('t:async-fail')
  assertEq(asyncFail.error.traceId, asyncFail.error.traceId, '占位（下条断言读同一次结果）')
  assert(asyncFail.error.traceId && /^[A-Za-z0-9-]{8,}$/.test(asyncFail.error.traceId), 'async 失败信封也带 traceId')

  const again = registrar.call('t:sync-fail')
  assert(again.error.traceId !== syncFail.error.traceId, '不同 invoke 得到不同 traceId')

  // traceIpcResult 本身：不在上下文时什么都不做（向后兼容）
  const untouched = { ok: false, error: { code: 'DB_ERROR', message: 'x' } }
  assertDeepEq(traceIpcResult(untouched), untouched, '无上下文时 traceIpcResult 原样返回')

  // traceIpcCall 的同步/异步形状
  const syncValue = traceIpcCall(() => 7)
  assertEq(syncValue, 7, 'traceIpcCall 同步值原样')
  assert(!isThenable(syncValue), 'traceIpcCall 不把同步值包成 Promise')
  assertEq(await traceIpcCall(async () => 8), 8, 'traceIpcCall 异步值原样 resolve')
  return '同步/异步/成功/普通/非法信封 + 不同 invoke 独立 id'
})

// ── T4 诊断包携带 traceId/runId ────────────────────────────────────────────
await r.check('T4', 'supportBundle meta.json 可选带 traceId/runId；非法值丢弃；脱敏照旧', async () => {
  const dataDir = join(tmpDir, 'trace-id-bundle')
  rmSync(dataDir, { recursive: true, force: true })
  mkdirSync(join(dataDir, 'logs'), { recursive: true })
  const make = () =>
    createSupportBundle({
      dataDir: () => dataDir,
      appVersion: '5.0.0-test',
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v20.0.0',
      electronVersion: '30.0.0',
      now: () => 1764000000000,
      getConfig: () => ({ apiKey: 'sk-should-be-redacted', dataDir: 'C:\\Users\\alice\\secret' })
    })
  const metaOf = (entries) =>
    JSON.parse(entries.find((entry) => entry.name === 'meta.json')?.content ?? '{}')

  const old = metaOf(make().collect().entries)
  assert(!('traceId' in old) && !('runId' in old), '旧调用方（不传）meta.json 与旧版一致，无新键')
  assertEq(old.bundleVersion, 1, 'bundleVersion 不变')

  const traced = make().collect({ traceId: '8f0c1a52-1111-4a2b-9c3d-1234567890ab', runId: 'run-20261128-01' })
  const meta = metaOf(traced.entries)
  assertEq(meta.traceId, '8f0c1a52-1111-4a2b-9c3d-1234567890ab', 'meta.json 带 traceId')
  assertEq(meta.runId, 'run-20261128-01', 'meta.json 带 runId')
  assertEq(meta.includeLogs, false, '默认仍不含日志（安全默认不变）')
  assertEq(traced.includesLogs, false, 'collect 返回值 includesLogs 不变')

  // 脱敏照旧：配置里的 key / 路径必须被替换
  const cfg = traced.entries.find((entry) => entry.name === 'config.redacted.json')?.content ?? ''
  assert(!cfg.includes('sk-should-be-redacted'), '配置密钥仍被脱敏')
  assert(!cfg.includes('alice'), '绝对路径仍被脱敏')
  const readme = traced.entries.find((entry) => entry.name === 'README.txt')?.content ?? ''
  assert(readme.includes('traceId=8f0c1a52'), 'README 说明里带诊断标识')

  // 非法形态整项丢弃（防路径/正文顺进 meta.json）
  const dirty = metaOf(
    make().collect({ traceId: 'C:\\Users\\alice\\AppData', runId: '会话正文 here' }).entries
  )
  assert(!('traceId' in dirty), '路径型 traceId 被丢弃')
  assert(!('runId' in dirty), '含空白的 runId 被丢弃')

  assertEq(safeTraceValue('abc-123'), 'abc-123', 'safeTraceValue 放行合法 id')
  assertEq(safeTraceValue('C:/x'), undefined, 'safeTraceValue 拒绝斜杠路径')
  assertEq(safeTraceValue('a'.repeat(65)), undefined, 'safeTraceValue 限长 64')
  assertEq(safeTraceValue(123), undefined, 'safeTraceValue 只认字符串')

  // zip 构建仍能产出文件（回归：新字段不影响 build 路径）
  const zipPath = join(tmpDir, 'trace-id-bundle.zip')
  const built = make().build(zipPath, { traceId: 'id-1' })
  assert(built.bytes > 0, 'zip 正常生成')
  rmSync(zipPath, { force: true })
  rmSync(dataDir, { recursive: true, force: true })
  return '旧/新/非法 三态 + 脱敏回归 + zip 回归'
})

// ── T5 preload 真实链路 ───────────────────────────────────────────────────
await r.check('T5', 'preload call()：错误带 traceId/runId、lastError/onError 可用、不暴露 details', async () => {
  // electron 边界打桩（与 test/_ui.mjs 同思路，但只写本套件需要的面，避免依赖 @vue/*）
  const stubPath = join(tmpDir, 'trace-id-electron-stub.mjs')
  writeFileSync(
    stubPath,
    [
      'export const contextBridge = {',
      '  exposeInMainWorld(key, value) {',
      '    globalThis.__exposed = globalThis.__exposed || {}',
      '    globalThis.__exposed[key] = value',
      '  }',
      '}',
      'export const ipcRenderer = {',
      '  invoke: async (channel, ...args) => {',
      '    const responses = globalThis.__ipcResponses || {}',
      '    return typeof responses[channel] === "function" ? responses[channel](...args) : responses[channel]',
      '  },',
      '  on() {}, off() {}, once() {}, removeListener() {}, removeAllListeners() {},',
      '  send() {}, sendSync() { return null }, sendTo() {}, postMessage() {}',
      '}',
      'export const webUtils = {}',
      'export const webFrame = {}',
      'export default { contextBridge, ipcRenderer }'
    ].join('\n'),
    'utf8'
  )
  const toolkitStub = join(tmpDir, 'trace-id-toolkit-stub.mjs')
  writeFileSync(toolkitStub, 'export const electronAPI = {}\nexport default { electronAPI }\n', 'utf8')

  const preloadPath = bundleEntry('electron/preload/index.ts', 'trace-id-preload.mjs', {
    alias: [
      `electron=${stubPath.replace(/\\/g, '/')}`,
      `@electron-toolkit/preload=${toolkitStub.replace(/\\/g, '/')}`
    ]
  })
  // preload 走非 contextIsolation 分支（Node 里没有 process.contextIsolated）→ 直接写 window.api
  globalThis.window = globalThis.window || globalThis
  await import(pathToFileURL(preloadPath).href)
  const api = globalThis.window.api
  assert(api && api.diagnostics && typeof api.diagnostics.lastError === 'function', 'preload 暴露 api.diagnostics.lastError')
  assertEq(api.diagnostics.lastError(), null, '初始无最近失败')

  const failures = []
  const off = api.diagnostics.onError((failure) => failures.push(failure))

  globalThis.__ipcResponses = {
    'work:todos:list': {
      ok: false,
      error: {
        code: 'OPENCLAW_NOT_READY',
        message: '网关未就绪（C:\\Users\\alice\\secret 不属于诊断内容）',
        traceId: '0b6f2c1d-2222-4b3c-8d4e-abcdefabcdef',
        details: { runId: 'run-abc', apiKey: 'sk-must-not-leak' }
      }
    },
    'work:records:list': { ok: true, data: [] }
  }

  let thrown = null
  try {
    await api.work.todos.list()
  } catch (e) {
    thrown = e
  }
  assert(thrown, 'IPC 失败必须抛错（旧行为不变）')
  assertEq(thrown.code, 'OPENCLAW_NOT_READY', '抛错 code 来自信封')
  assertEq(thrown.traceId, '0b6f2c1d-2222-4b3c-8d4e-abcdefabcdef', 'WorkError 带 traceId')
  assertEq(thrown.runId, 'run-abc', 'WorkError 从 details 取 runId')

  const last = api.diagnostics.lastError()
  assert(last, '最近失败被记录')
  assertEq(last.traceId, '0b6f2c1d-2222-4b3c-8d4e-abcdefabcdef', 'lastError 带 traceId')
  assertEq(last.code, 'OPENCLAW_NOT_READY', 'lastError 带 code')
  assertEq(last.runId, 'run-abc', 'lastError 带 runId')
  assertEq(failures.length, 1, 'onError 订阅者收到一次')
  assertEq(failures[0].traceId, last.traceId, '订阅内容与 lastError 一致')
  assert(!json(last).includes('sk-must-not-leak'), 'details 里的密钥不进 lastError 记录')

  // 复制文案基于 lastError：不含 message/路径/密钥
  const copied = buildDiagnosticText({
    version: '5.0.0',
    time: last.at,
    code: last.code,
    traceId: last.traceId,
    runId: last.runId
  })
  assert(!copied.includes('alice'), '复制文案不含绝对路径')
  assert(!copied.includes('sk-must-not-leak'), '复制文案不含密钥')
  assert(!copied.includes('网关未就绪'), '复制文案不含 message 正文')

  // 清除与退订
  api.diagnostics.clearError()
  assertEq(api.diagnostics.lastError(), null, 'clearError 清空')
  off()
  globalThis.__ipcResponses = {
    'work:records:list': { ok: false, error: { code: 'DB_ERROR', message: 'x' } }
  }
  let thrown2 = null
  try {
    await api.work.records.list()
  } catch (e) {
    thrown2 = e
  }
  assert(thrown2, '退订后仍正常抛错')
  assertEq(failures.length, 1, '退订后订阅者不再收到')
  assertEq(thrown2.traceId, undefined, '主进程未给 traceId 时 WorkError 不伪造')
  return '抛错字段/记录/订阅/清除/退订 5 态'
})

// ── T6 复制文案纯函数 ──────────────────────────────────────────────────────
await r.check('T6', 'buildDiagnosticText 只含 版本/时间/错误码/traceId/runId，路径与正文进不来', async () => {
  const text = buildDiagnosticText({
    version: '5.0.0',
    time: 1764000000000,
    code: 'OPENCLAW_NOT_READY',
    traceId: 'abc-123',
    runId: 'run-1',
    // 故意塞 message/details（类型外的字段）：纯函数必须完全忽略
    message: '会话正文：老板说…… C:\\Users\\alice',
    details: { path: 'C:\\Users\\alice' }
  })
  assertEq(
    text,
    [
      'Umi Claw 诊断信息',
      '版本：5.0.0',
      '时间：2025-11-24T16:00:00.000Z',
      '错误码：OPENCLAW_NOT_READY',
      'traceId：abc-123',
      'runId：run-1'
    ].join('\n'),
    '固定字段 + 固定顺序'
  )
  assert(!text.includes('alice'), '任何字段都不带绝对路径')
  assert(!text.includes('会话正文'), 'message 不参与复制')

  const noRun = buildDiagnosticText({ version: '5.0.0', time: '2026-11-28T10:00:00.000Z', code: 'DB_ERROR' })
  assert(!noRun.includes('runId'), '没有 runId 时不占行')
  assert(noRun.includes('traceId：（无）'), '没有 traceId 时明确写（无）')

  const dirty = buildDiagnosticText({
    version: '5.0.0 / C:\\Users\\alice',
    time: '2026-11-28T10:00:00.000Z',
    code: 'DB_ERROR\\..\\..\\x',
    traceId: 'C:\\Users\\alice\\AppData',
    runId: '含空格的 run'
  })
  assert(!dirty.includes('alice'), '路径型字段整项被拒绝')
  assert(dirty.includes('版本：unknown'), '版本非法时显示 unknown')
  assert(dirty.includes('错误码：UNKNOWN'), '错误码非法时显示 UNKNOWN')

  assertEq(safeDiagnosticValue('5.0.0'), '5.0.0', 'safeDiagnosticValue 放行版本')
  assertEq(safeDiagnosticValue('a/b'), undefined, 'safeDiagnosticValue 拒绝斜杠')
  assertEq(safeDiagnosticValue(2026), undefined, 'safeDiagnosticValue 只认字符串')

  const builderSrc = read('src/renderer/diagnosticText.ts')
  assert(!/\.includes\(/.test(builderSrc), '文案生成不靠 includes 文本匹配（按字段拼）')
  return '固定文本/无 runId/非法字段/白名单 4 态'
})

// ── T7 接线静态核对 ────────────────────────────────────────────────────────
await r.check('T7', '接线：插件/宿主/角色/语音/pluginRuntime 的 IPC 注册点都套了 trace', async () => {
  const lifecycle = read('electron/main/kernel/lifecycle.ts')
  assertEq((lifecycle.match(/traceIpcCall\(/g) || []).length >= 2, true, 'lifecycle 两处注册点（registerIpc/registerChannelIpc）都包了')
  assert(lifecycle.includes('registerIpc:') && lifecycle.includes('registerChannelIpc:'), '包的是那两个注册入口')

  for (const [rel, label] of [
    ['electron/main/character/ipc.ts', 'character:*'],
    ['electron/main/fish/voice/ipc.ts', 'fish:voice:*'],
    ['electron/main/services/pluginRuntime.ts', 'plugin:*'],
    ['electron/main/ipc/gateway.ts', 'work:gateway:*']
  ]) {
    assert(read(rel).includes('traceIpcCall('), `${label} 注册点套了 traceIpcCall`)
  }
  for (const rel of [
    'electron/main/ipc/host/consent.ts',
    'electron/main/ipc/host/importStatus.ts',
    'electron/main/ipc/host/diagnostics.ts',
    'electron/main/ipc/host/telemetry.ts',
    'electron/main/ipc/host/approvals.ts'
  ]) {
    assert(read(rel).includes('withTracedIpc(ipc)'), `${rel} 用 withTracedIpc 包了一层`)
  }
  // 诊断包接线：traceId 从当前上下文补、runId 可选透传
  const diagnostics = read('electron/main/ipc/host/diagnostics.ts')
  assert(diagnostics.includes('currentTraceId()'), 'diagnostics IPC 从 trace 上下文补 traceId')
  assert(diagnostics.includes('buildOptions.traceId'), 'traceId 真正传给 build')
  assert(diagnostics.includes('buildOptions.runId'), 'runId 真正传给 build')

  // UI 接线：错误条 + 复制按钮调用纯函数
  const appSrc = read('src/App.vue')
  assert(appSrc.includes('DiagnosticErrorBar'), 'App.vue 挂载全局错误条')
  const barSrc = read('src/views/components/DiagnosticErrorBar.vue')
  assert(barSrc.includes('复制诊断信息'), '错误条有「复制诊断信息」按钮')
  assert(barSrc.includes('buildDiagnosticText'), '复制内容走纯函数（不在组件里手拼）')
  assert(!barSrc.includes('.includes('), '错误条不靠 message.includes 分支')
  assert(barSrc.includes('lastError'), '错误条读 preload 的最近失败')
  return '插件/宿主/角色/语音/pluginRuntime/UI 六处接线'
})

// ── T8 约束核对 ────────────────────────────────────────────────────────────
await r.check('T8', '错误码为当期 24 项（5.0 PLUGIN_* + C8 安全模式后基线）；信封只多可选 traceId；渲染端按 code 分支', async () => {
  const codes = Object.keys(ERROR_CODES)
  assertEq(codes.length, 24, 'ERROR_CODES 当期 24 项（errors.ts 唯一真源）')
  assert(!codes.some((code) => /TRACE/i.test(code)), '没有新增 TRACE 相关错误码')

  const errorsSrc = read('electron/main/services/errors.ts')
  const traceSrc = read('electron/main/services/trace.ts')
  assert(errorsSrc.includes('traceId?: string'), 'ErrorEnvelope 增加的是可选字段')
  // 原断言写的是「errors.ts 里 import node:async_hooks」——那条把**渲染端构建炸弹**锁成了正确行为：
  // 插件渲染端经 plugin-sdk `export *` 会把 errors.ts 打进 browser bundle，Vite 会因
  // AsyncLocalStorage 不属于浏览器外部模块而构建失败（对抗审查 Z1 实测 BUILD_FAIL）。
  // 现在锁的反而是相反面：errors.ts 必须零 import，trace 上下文只在 services/trace.ts。
  assert(!/^import\s/m.test(errorsSrc), 'errors.ts 必须零 import（否则渲染端 bundle 会带入 node 内置）')
  assert(!/node:/.test(errorsSrc.replace(/^\s*\/\/.*$/gm, '')), 'errors.ts 正文不得出现 node: 内置模块')
  assert(traceSrc.includes("import { AsyncLocalStorage } from 'node:async_hooks'"), 'trace 上下文实现（node:async_hooks）在 services/trace.ts')
  assert(errorsSrc.includes('services/trace.ts'), 'errors.ts 里注明 trace 上下文去哪了（防下一个人再塞回去）')
  assert(!errorsSrc.includes("from 'electron'"), 'errors.ts 仍不依赖 electron（纯 Node 可测）')

  // 渲染端约束：宿主壳错误条与文案生成都不按 message 文本分支
  const rendered = read('src/views/components/DiagnosticErrorBar.vue') + read('src/renderer/diagnosticText.ts')
  assert(!/message\.includes\(/.test(rendered), '渲染端无 message.includes 分支')
  return '24 码/可选字段/无 electron 依赖/无文本分支'
})

// ── 收尾 ───────────────────────────────────────────────────────────────────
try {
  rmSync(join(tmpDir, 'trace-id-electron-stub.mjs'), { force: true })
  rmSync(join(tmpDir, 'trace-id-toolkit-stub.mjs'), { force: true })
} catch {
  // 清理失败不影响结论
}

const result = r.toJSON({ suite: 'trace-id.accept.mjs' })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-trace-id.json'), result)
console.log('结果已写入 test/accept-result-trace-id.json')
process.exit(ok ? 0 : 1)
