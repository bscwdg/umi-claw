// test/gateway.accept.mjs —— Commit 01 验收：Gateway Client（探活/拉起/SSE/中止/会话隔离/端点开关）
//
// **打真实源码**：esbuild 把 electron/main/gatewayClient.ts（以及真 DatabaseClient）bundle 成临时 ESM，在纯 Node 里 import；HTTP 侧用**真 Node http 服务端**
// 扮演 Gateway（真 socket、真 SSE 帧、真断连），不注入假 fetch —— 这样测到的是真实的
// fetch/undici 行为（含 cancel 时上游 socket 真的被销毁）。
//
// 配置侧（端点开关默认化 + 老用户迁移 + 待办 #15）打**真 configManager.ts**：
// 用 CLAW_DATA_DIR 指到临时目录，只在 'electron' 这个宿主边界打桩（见 test/fixtures/electron-stub.mjs）。
//
// 覆盖点（对齐 PLAN-3.0.md §14.1 / §14.2 / §6.4 / §6.5 / 硬规则 3）：
//   - 探活 / 端点开关判据 / 只读快照（零 token：不发 chat、不拉起）
//   - 错误映射：401→AUTH、404→NOT_READY(endpoint-disabled)、400→VALIDATION、5xx→NOT_READY(upstream)
//   - SSE 流式：增量顺序/拼接/usage 透传；**半途 abort：上游连接真断 + aborted:true + 不再产出**
//   - 截断（无 [DONE]）与流内 error 帧 → 明确错误码
//   - 自动拉起（starter 只调一次、单飞）；拉起失败 / 轮询超时 → NOT_READY(start-failed) / TIMEOUT
//   - 端口退让跟随：配置端口被占（health 活但兼容面 404）→ 按 actualPortResolver 跟随实际端口（实测 3213→3214）
//   - 会话隔离 user=完整会话键（§6.4）+ 形状校验（防注入）
//   - 多模态模型选择与图片部件校验
//   - SSE→IPC 透传助手：事件序、cancel 后静默、error 事件、渲染进程销毁自动中止
//   - 端点开关默认化 + 老用户迁移幂等且不毁其它字段 + #15 的 meta 修正
//
// 用法：node test/gateway.accept.mjs    （加 --keep-tmp 保留临时目录；npm run accept:gateway）

import { createServer } from 'node:http'
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  resolveNodePath,
  sleep,
  tmpDir,
  workerScriptPath,
  writeJson
} from './_lib.mjs'

const nodePath = resolveNodePath()
const runDir = join(tmpDir, `gateway-${Date.now()}`)
const dataDir = join(runDir, 'data')
const dbPath = join(dataDir, 'umi-claw.db')
const backupDir = join(dataDir, 'backup')
mkdirSync(runDir, { recursive: true })

const repoRoot = join(__dirname, '..')

// ── bundle 真源码 ─────────────────────────────────────────────────────────────
const gatewayPath = bundleEntry('electron/main/gatewayClient.ts', 'gateway-client.mjs')
const streamPath = bundleEntry('electron/main/services/gateway/stream.ts', 'gateway-stream.mjs')
const databasePath = bundleEntry('electron/main/database/database.ts', 'gateway-database.mjs')
// configManager 顶层 import { app, dialog } from 'electron' → 在该边界打桩（其余全是真源码）
// 另外它静态引入 adm-zip（内含 `require('fs')`），打进 ESM bundle 会变成
// "Dynamic require of fs is not supported" → 标成 external，由 Node 按 CJS 加载
const configPath = bundleEntry('electron/main/configManager.ts', 'gateway-config-manager.mjs', {
  alias: ['electron=./test/fixtures/electron-stub.mjs'],
  externals: ['adm-zip']
})
// downloadManager 同样经 configManager 碰到 electron → 同一套桩；adm-zip 是动态 import，标 external
const downloadPath = bundleEntry('electron/main/downloadManager.ts', 'gateway-download-manager.mjs', {
  alias: ['electron=./test/fixtures/electron-stub.mjs'],
  externals: ['adm-zip']
})

const gw = await import(pathToFileURL(gatewayPath).href)
const streamMod = await import(pathToFileURL(streamPath).href)
const dbMod = await import(pathToFileURL(databasePath).href)
const cfgMod = await import(pathToFileURL(configPath).href)
const dlMod = await import(pathToFileURL(downloadPath).href)

const {
  GatewayClient,
  createGatewayClient,
  GATEWAY_ENDPOINTS,
  GATEWAY_STREAM_EVENTS,
  GATEWAY_MODEL_DEFAULT,
  GATEWAY_ABORT_REASON,
  GATEWAY_TIMEOUT_REASONS,
  GATEWAY_DEFAULT_TIMEOUTS,
  CONVERSATION_USER_PREFIX,
  normalizeGatewayModel,
  isValidGatewayModel,
  detectMultimodalCapability,
  selectGatewayModel,
  imageDataPart,
  imageUrlPart,
  textPart,
  messageHasImages,
  assertConversationKey,
  forwardGatewayStream
} = gw
const { DatabaseClient } = dbMod
const { ConfigManager } = cfgMod
const { DownloadManager } = dlMod

const clients = new Set()
const logs = []
const logger = (m) => logs.push(String(m))

// ── 假 Gateway（真 http 服务端，不是假 fetch） ────────────────────────────────
function createFakeGateway() {
  const state = {
    mode: 'ok', // ok | modelsDisabled | auth | badModel | server500 | truncate | streamError
    chunkCount: 6,
    chunkDelayMs: 2,
    healthRequests: 0,
    modelsRequests: 0,
    chatRequests: 0,
    chatBodies: [],
    chunkFramesSent: 0,
    clientClosedEarly: 0,
    // 5.x AI usage：默认返回非零 usage，G6 才能证明「透传」而不是「恒 0 不炸」
    usage: { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22, cached_tokens: 8 },
    // G6b：模拟旧网关不认 stream_options.include_usage
    rejectStreamOptions: false,
    streamOptionsRejects: 0,
    // 服务端回显请求体（schema 400 常见形态）：不得被误判成“参数不支持”
    echo400: false,
    port: 0
  }
  const server = createServer(async (req, res) => {
    const url = req.url || ''
    if (url.startsWith(GATEWAY_ENDPOINTS.health)) {
      state.healthRequests += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, status: 'live' }))
      return
    }
    if (url.startsWith(GATEWAY_ENDPOINTS.models)) {
      state.modelsRequests += 1
      if (state.mode === 'modelsDisabled') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'not_found', message: 'endpoint disabled' } }))
        return
      }
      if (state.mode === 'modelsGarbage') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('not-json-at-all')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'openclaw' }, { id: 'openclaw/main' }] }))
      return
    }
    if (url.startsWith(GATEWAY_ENDPOINTS.chatCompletions)) {
      state.chatRequests += 1
      let raw = ''
      for await (const chunk of req) raw += chunk
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {
        /* 保留 null，由断言暴露 */
      }
      state.chatBodies.push({ headers: req.headers, body, raw })
      if (state.echo400 && body?.stream === true) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: `Invalid request body: ${raw.slice(0, 300)}`
            }
          })
        )
        return
      }
      if (state.rejectStreamOptions && body?.stream === true && body?.stream_options?.include_usage === true) {
        state.streamOptionsRejects += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: { type: 'invalid_request_error', message: 'Unsupported parameter: stream_options.include_usage' }
          })
        )
        return
      }
      if (state.mode === 'auth') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'unauthorized' }))
        return
      }
      if (state.mode === 'badModel') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'invalid_request_error', message: 'unknown model' }))
        return
      }
      if (state.mode === 'server500') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'internal_error', message: 'boom' }))
        return
      }
      // 非流式：真 Gateway 在 stream=false 时回一整个 JSON（不是 SSE）
      if (body && body.stream !== true) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: 'openclaw',
            choices: [{ message: { role: 'assistant', content: '非流式回复' } }],
            usage: state.usage
          })
        )
        return
      }
      // 响应头迟迟不来：用于「响应头**之前**中止」的时序用例（G23）
      if (state.mode === 'slowHeaders') await sleep(300)
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      let finished = false
      res.on('close', () => {
        if (!finished) state.clientClosedEarly += 1
      })
      for (let i = 1; i <= state.chunkCount; i++) {
        if (res.writableEnded || res.destroyed) return
        if (state.mode === 'streamError' && i === 2) {
          res.write(`data: ${JSON.stringify({ error: { type: 'upstream_error', message: '模型炸了' } })}\n\n`)
          finished = true
          res.end()
          return
        }
        if (state.mode === 'truncate' && i === 3) {
          finished = true
          res.destroy() // 没有 [DONE]：模拟响应被截断
          return
        }
        res.write(
          `data: ${JSON.stringify({ model: 'openclaw', choices: [{ delta: { content: `片${i}` } }] })}\n\n`
        )
        state.chunkFramesSent += 1
        await sleep(state.chunkDelayMs)
      }
      res.write(`data: ${JSON.stringify({ usage: state.usage })}\n\n`)
      res.write('data: [DONE]\n\n')
      finished = true
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  return {
    state,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      state.port = server.address().port
      return `http://127.0.0.1:${state.port}`
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

/** 假时钟：每次读时间前进 step（让「就绪轮询」的用例不必真等） */
function fakeClock(stepMs = 500) {
  let t = 1_000_000
  return {
    now: () => {
      t += stepMs
      return t
    }
  }
}

function makeClient(baseUrl, overrides = {}) {
  const client = createGatewayClient({
    baseUrl,
    token: 'test-gateway-token',
    logger,
    sleepImpl: async () => {},
    ...overrides
  })
  clients.add(client)
  return client
}

function makeClientNoTrack(baseUrl, overrides = {}) {
  return createGatewayClient({ baseUrl, token: 'test-gateway-token', logger, ...overrides })
}

async function outcome(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (e) {
    return { ok: false, code: e && e.code, message: (e && e.message) || String(e), details: e && e.details }
  }
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** 造一个「老用户」openclaw.json（含自定义字段），返回路径 */
function writeLegacyOpenClawConfig(targetDataDir, extra = {}) {
  const p = join(targetDataDir, 'config', '.openclaw', 'openclaw.json')
  mkdirSync(dirname(p), { recursive: true })
  const legacy = {
    gateway: {
      mode: 'local',
      auth: { mode: 'token', token: 'legacy-token' },
      customFlag: 'keep-me',
      http: { endpoints: { chatCompletions: { customSubKey: 'keep-sub' } } }
    },
    channels: { customChannelKeep: { appId: 'keep-channel' } },
    customTopLevel: 'keep-top',
    agents: { defaults: { workspace: 'C:/legacy/workspace', custom: 'keep-agent' } },
    meta: { lastTouchedAt: '2026-09-01T00:00:00.000Z', lastTouchedVersion: 'latest', customMeta: 'keep-meta' },
    ...extra
  }
  writeFileSync(p, JSON.stringify(legacy, null, 2), 'utf-8')
  return p
}

/**
 * 假 OpenClaw CLI 源码（CJS，由便携 Node 执行）。
 *
 * 只实现 `config patch --stdin` 的官方语义子集：RFC 7396 递归合并、null 删除路径、
 * 一次落盘；并把本次收到的补丁写到 `<OPENCLAW_CONFIG_DIR>/.last-patch.json`，
 * 让测试能断言「应用到底下发了什么、有没有多余补丁」。故意**不**盖 meta 版本戳，
 * 因为那属于官方写入器行为，应用侧不该依赖、也不该自己写。
 */
const FAKE_CLI_SOURCE = `
const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk))
process.stdin.on('end', () => {
  if (args[0] !== 'config' || args[1] !== 'patch') {
    process.stderr.write('fake openclaw: unsupported command ' + args.join(' ') + '\\n')
    process.exitCode = 2
    return
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  const patch = raw ? JSON.parse(raw) : {}
  const configDir = process.env.OPENCLAW_CONFIG_DIR
  fs.writeFileSync(path.join(configDir, '.last-patch.json'), JSON.stringify(patch, null, 2), 'utf8')
  const configPath = path.join(configDir, 'openclaw.json')
  const current = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  mergePatch(current, patch)
  fs.writeFileSync(configPath, JSON.stringify(current, null, 2), 'utf8')
})
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function mergePatch(target, patch) {
  for (const key of Object.keys(patch)) {
    const value = patch[key]
    if (value === null) delete target[key]
    else if (isPlainObject(value) && isPlainObject(target[key])) mergePatch(target[key], value)
    else target[key] = value
  }
}
`.trimStart()

/**
 * 在临时 dataDir 里装一套「假 OpenClaw 运行时」，让 ConfigManager 的同步链路可以
 * 走**真实的** applyOpenClawConfigPatch（真 spawn、真 stdin、真串行队列）：
 *   - runtime/node-<platform>-<arch>/node[.exe]：本进程可执行文件的硬链接（同一二进制；
 *     跨卷等无法硬链接时退化为拷贝）；
 *   - openclaw/node_modules/openclaw/dist/index.js：上面的假 CLI。
 *
 * 官方 CLI 在临时目录里凭空不存在，测试又不能碰用户真实安装，这是唯一能覆盖
 * 「老用户迁移 → 生成最小补丁 → 官方通道落盘」整条链路的做法。
 */
function installFakeOpenClawCli(targetDataDir) {
  const runtimeDir = join(targetDataDir, 'runtime', `node-${process.platform}-${process.arch}`)
  const nodeBin =
    process.platform === 'win32' ? join(runtimeDir, 'node.exe') : join(runtimeDir, 'bin', 'node')
  mkdirSync(dirname(nodeBin), { recursive: true })
  try {
    linkSync(process.execPath, nodeBin)
  } catch {
    copyFileSync(process.execPath, nodeBin)
  }

  const pkgDir = join(targetDataDir, 'openclaw', 'node_modules', 'openclaw')
  const cliDir = join(pkgDir, 'dist')
  mkdirSync(cliDir, { recursive: true })
  // type: commonjs → dist/index.js 按 CJS 加载（假 CLI 用 require）
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'openclaw', version: '2026.10.0', type: 'commonjs' }),
    'utf-8'
  )
  writeFileSync(join(cliDir, 'index.js'), FAKE_CLI_SOURCE, 'utf-8')
  // 与 runPatchProcess 的存在性检查同一口径
  mkdirSync(join(targetDataDir, 'openclaw'), { recursive: true })
  return {
    nodeBin,
    clawJs: join(cliDir, 'index.js'),
    patchLogPath: join(targetDataDir, 'config', '.openclaw', '.last-patch.json')
  }
}

const r = new Recorder('gateway（Gateway Client：探活/拉起/SSE/中止/会话隔离，打真 gatewayClient.ts）')
const ctx = {}
const servers = []

try {
  // ── G1 契约与构造 ──
  await r.check('G1', 'gatewayClient.ts 可纯 Node import；端点/事件名/超时契约在位；缺依赖即炸', async () => {
    assert(typeof GatewayClient === 'function', '应导出 GatewayClient')
    assertEq(typeof createGatewayClient, 'function', '应导出 createGatewayClient 工厂')
    assertEq(typeof forwardGatewayStream, 'function', '应导出 SSE→IPC 透传助手')
    const src = readFileSync(join(repoRoot, 'electron', 'main', 'gatewayClient.ts'), 'utf-8')
    const bundled = readFileSync(gatewayPath, 'utf-8')
    assert(!/from\s*["']electron["']/.test(src), '源码不应 import electron（token 注入，不 import 宿主 API）')
    assert(!/from\s*["']electron["']/.test(bundled), 'bundle 内不应存在 electron')
    // §六 实测的端点
    assertEq(GATEWAY_ENDPOINTS.health, '/health', 'health 端点应为 /health')
    assertEq(GATEWAY_ENDPOINTS.models, '/v1/models', 'models 端点应为 /v1/models')
    assertEq(GATEWAY_ENDPOINTS.chatCompletions, '/v1/chat/completions', 'chat 端点应为 /v1/chat/completions')
    assertEq(GATEWAY_MODEL_DEFAULT, 'openclaw', '默认 model 应为 openclaw（§六 实测）')
    assertEq(CONVERSATION_USER_PREFIX, 'conv:', '会话隔离键前缀应为 conv:')
    assertEq(GATEWAY_STREAM_EVENTS.chunk, 'work:stream:chunk', 'chunk 事件名')
    assertEq(GATEWAY_STREAM_EVENTS.done, 'work:stream:done', 'done 事件名')
    assertEq(GATEWAY_STREAM_EVENTS.error, 'work:stream:error', 'error 事件名')
    // §六 时序事实：控制面短、数据面等得起
    assert(GATEWAY_DEFAULT_TIMEOUTS.healthTimeoutMs <= 5_000, 'health 超时应短（实测 97ms）')
    assert(
      GATEWAY_DEFAULT_TIMEOUTS.requestTimeoutMs >= 90_000,
      '非流式超时需覆盖 80.3s 冷启动'
    )
    const bad = await outcome(Promise.resolve().then(() => createGatewayClient({ token: 't' })))
    assertEq(bad.code, 'VALIDATION_ERROR', '缺 baseUrl 应 VALIDATION_ERROR')
    const badToken = await outcome(Promise.resolve().then(() => createGatewayClient({ baseUrl: 'http://127.0.0.1:1' })))
    assertEq(badToken.code, 'VALIDATION_ERROR', '缺 token 应 VALIDATION_ERROR')
    return `端点/事件名/超时契约齐全；bundle 无 electron；缺依赖即 VALIDATION_ERROR`
  })

  const fake = createFakeGateway()
  servers.push(fake)
  const baseUrl = await fake.listen()

  // ── G2 探活 ──
  await r.check('G2', '探活：/health 200 即就绪判据之一；连不上 → OPENCLAW_NOT_READY(connect-failed)', async () => {
    const client = makeClient(baseUrl)
    const ok = await client.probe()
    assertEq(ok.ok, true, '服务端在 → 探活应成功')
    assertEq(ok.status, 200, '应回 HTTP 200')
    assert(ok.error === null, '成功时 error 应为 null')
    assertEq(fake.state.healthRequests >= 1, true, '服务端应收到 /health')

    // 未监听的端口：真连接失败（不是超时）
    const dead = makeClient('http://127.0.0.1:1')
    const bad = await dead.probe()
    assertEq(bad.ok, false, '连不上应失败')
    assertEq(bad.error.code, 'OPENCLAW_NOT_READY', '连不上应是 OPENCLAW_NOT_READY')
    assertEq(bad.error.details.reason, GATEWAY_TIMEOUT_REASONS.connect, '原因应为 connect-failed')
    return `探活 200 OK（${ok.ms}ms）；死端口 → ${bad.error.code}/${bad.error.details.reason}`
  })

  await r.check('G2b', '核心就绪回调：HTTP 通但 /ready 未通过仍判未就绪；核心就绪后 ensureReady 才返回 ready', async () => {
    let coreReady = false
    let readinessCalls = 0
    let starterCalls = 0
    const clock = fakeClock(500)
    const client = makeClientNoTrack(baseUrl, {
      readiness: () => {
        readinessCalls += 1
        return coreReady
      },
      starter: () => {
        starterCalls += 1
        return { started: true }
      },
      now: clock.now,
      timers: { readyTimeoutMs: 10_000, readyPollIntervalMs: 500 },
      sleepImpl: async () => {
        if (readinessCalls >= 2) coreReady = true
      }
    })
    const status = await client.getStatus()
    assertEq(status.ready, false, 'HTTP 通但核心未就绪不得判 ready')
    assertEq(status.endpointsEnabled, true, '兼容面已开作为事实回显')
    assertEq(
      status.lastError?.details?.reason,
      GATEWAY_TIMEOUT_REASONS.coreNotReady,
      '未就绪原因标记 core-not-ready'
    )
    const ensured = await client.ensureReady()
    assertEq(ensured.ready, true, '核心就绪后 ensureReady 返回 ready')
    coreReady = false
    const dropped = await client.getStatus()
    assertEq(dropped.ready, false, '核心就绪回调掉线后 getStatus 立即判未就绪')
    const starterBeforeReEnsure = starterCalls
    const reEnsured = await client.ensureReady()
    assertEq(reEnsured.ready, true, '暖缓存复核 readiness 失败后重新探活就绪')
    assert(
      starterCalls > starterBeforeReEnsure,
      '暖缓存复核失败后必须重新触发 starter/探活，不能直接返回旧缓存'
    )
    return '核心就绪回调门控 ✓'
  })

  // ── G3 端点开关判据 ──
  await r.check('G3', '端点开关：/v1/models 200 才算兼容面开启；404 → endpoint-disabled', async () => {
    const client = makeClient(baseUrl)
    const on = await client.listModels()
    assertEq(on.enabled, true, '开启时 enabled 应为 true')
    assert(on.models.includes('openclaw'), '模型清单应含 openclaw（§六 实测）')

    fake.state.mode = 'modelsDisabled'
    try {
      const off = await client.listModels()
      assertEq(off.enabled, false, '404 时 enabled 应为 false')
      assertEq(off.error.code, 'OPENCLAW_NOT_READY', '应给 OPENCLAW_NOT_READY')
      assertEq(off.error.details.reason, GATEWAY_TIMEOUT_REASONS.endpointDisabled, '原因应为 endpoint-disabled')
      assertEq(off.error.details.status, 404, '应带 HTTP 404')
    } finally {
      fake.state.mode = 'ok'
    }
    return `开启 → 2 个模型；关闭 → ${'endpoint-disabled'}`
  })

  // ── G4 只读快照（零 token） ──
  await r.check('G4', 'getStatus 是只读面：零 token（不发 chat、不触发拉起）', async () => {
    let starterCalls = 0
    const chatsBefore = fake.state.chatRequests
    const client = makeClient(baseUrl, {
      starter: () => {
        starterCalls += 1
        return { started: false }
      }
    })
    const ready = await client.getStatus()
    assertEq(ready.ready, true, '探活 + 兼容面都通 → ready')
    assertEq(ready.endpointsEnabled, true, '应回显端点已开')
    assertEq(ready.port, fake.state.port, '应回显端口')
    assertEq(ready.baseUrl, baseUrl, '应回显 baseUrl')
    assertEq(ready.lastError, null, '成功时 lastError 应为 null')
    assertEq(starterCalls, 0, 'getStatus 不得触发自动拉起')
    assertEq(fake.state.chatRequests, chatsBefore, 'getStatus 不得发 chat 请求（零 token）')

    fake.state.mode = 'modelsDisabled'
    try {
      const notReady = await client.getStatus()
      assertEq(notReady.ready, false, '兼容面关闭 → 不就绪')
      assertEq(notReady.endpointsEnabled, false, '应回显端点未开')
      assert(notReady.lastError && notReady.lastError.code === 'OPENCLAW_NOT_READY', 'lastError 应可读')
      const env = JSON.stringify(notReady)
      assert(!env.includes('test-gateway-token'), '快照里绝不能出现 token（硬规则 13）')
    } finally {
      fake.state.mode = 'ok'
    }
    return `ready=${ready.ready}/port=${ready.port}；零 chat、零拉起；快照无 token`
  })

  // ── G5 错误映射 ──
  await r.check('G5', '错误映射：401→AUTH / 400→VALIDATION / 5xx→NOT_READY(upstream)', async () => {
    const cases = [
      ['auth', 'OPENCLAW_AUTH_ERROR'],
      ['badModel', 'VALIDATION_ERROR'],
      ['server500', 'OPENCLAW_NOT_READY']
    ]
    const seen = []
    for (const [mode, expected] of cases) {
      fake.state.mode = mode
      const client = makeClient(baseUrl)
      const res = await outcome(
        client.chat({ messages: [{ role: 'user', content: 'hi' }], conversationKey: 'conv:work:qa' })
      )
      assertEq(res.ok, false, `${mode} 应失败`)
      assertEq(res.code, expected, `${mode} 应映射为 ${expected}（实际 ${res.code}）`)
      if (mode === 'badModel') {
        assertEq(res.details.upstreamType, 'invalid_request_error', '应带上游 type')
      }
      if (mode === 'server500') {
        assertEq(res.details.reason, GATEWAY_TIMEOUT_REASONS.upstream, '5xx 原因应为 upstream-error')
      }
      seen.push(`${mode}→${res.code}`)
    }
    fake.state.mode = 'ok'
    return seen.join(' / ')
  })

  // ── G6 流式 ──
  await r.check('G6', 'SSE 流式：增量顺序正确、usage 非零透传、请求带 stream_options.include_usage', async () => {
    fake.state.mode = 'ok'
    fake.state.chunkCount = 6
    fake.state.rejectStreamOptions = false
    const client = makeClient(baseUrl)
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '写点东西' }]
    })
    const deltas = []
    for await (const d of handle.iterator) deltas.push(d)
    const res = await handle.result
    assertEq(deltas.length, 6, '应收到 6 个增量')
    assertEq(deltas.map((d) => d.index).join(','), '1,2,3,4,5,6', '增量序号应连续递增')
    assertEq(deltas.map((d) => d.delta).join(''), '片1片2片3片4片5片6', '拼接文本应按序')
    assertEq(res.text, '片1片2片3片4片5片6', 'result.text 应与增量拼接一致')
    assertEq(res.chunks, 6, 'result.chunks 应为 6')
    assertEq(res.aborted, false, '正常收尾不应是 aborted')
    assertEq(res.model, 'openclaw', '应回显 model')
    assertEq(res.usage.total_tokens, 22, 'usage 非零必须原样透传')
    assertEq(res.usage.prompt_tokens, 17, 'prompt_tokens 透传')
    // 请求体是流式，且带 include_usage
    const body = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(body.stream, true, '流式请求 stream 应为 true')
    assertEq(body.model, 'openclaw', '默认 model 应为 openclaw')
    assertEq(body.messages.length, 1, '应带 1 条消息')
    assertEq(body.stream_options?.include_usage, true, '流式请求应带 stream_options.include_usage')
    return `6 个增量按序；usage=${res.usage.total_tokens} 透传；include_usage 已带`
  })

  // ── G6b：旧网关不认 stream_options 时的降级（只 400 一次，后续不带） ──
  await r.check('G6b', 'stream_options 400 降级：首次带→重试不带→成功；记住不支持后后续不再带', async () => {
    fake.state.mode = 'ok'
    fake.state.chunkCount = 3
    fake.state.rejectStreamOptions = true
    fake.state.streamOptionsRejects = 0
    fake.state.chatBodies.length = 0
    const fallbackLogBefore = logs.filter((m) => m.includes('include_usage') && m.includes('降级')).length
    const client = makeClient(baseUrl)
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '旧网关' }]
    })
    const res = await handle.result
    assertEq(res.text, '片1片2片3', '降级后仍应成功')
    assertEq(fake.state.streamOptionsRejects, 1, '只应被拒绝一次')
    const bodies = fake.state.chatBodies
    assertEq(bodies.length, 2, '应发生两次请求（带参数 → 不带参数）')
    assertEq(bodies[0].body.stream_options?.include_usage, true, '第一次应带 include_usage')
    assertEq(bodies[1].body.stream_options, undefined, '第二次应去掉 stream_options')
    // 同一 client 的后续流式请求：直接不带，不再触发 400
    fake.state.chatBodies.length = 0
    const handle2 = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '第二次' }]
    })
    await handle2.result
    assertEq(fake.state.streamOptionsRejects, 1, '记住不支持后不再被拒绝')
    assertEq(fake.state.chatBodies.length, 1, '后续只发一次请求')
    assertEq(fake.state.chatBodies[0].body.stream_options, undefined, '后续请求不再带 include_usage')
    assertEq(
      logs.filter((m) => m.includes('include_usage') && m.includes('降级')).length - fallbackLogBefore,
      1,
      '同一进程只应打一次降级日志'
    )
    fake.state.rejectStreamOptions = false
    return '400 降级一次并记住 ✓'
  })

  // ── G6c：非 400 / 流中错误不得降级重试（避免重复执行/重复扣费） ──
  await r.check('G6c', '非 400 与流中错误不触发降级重试：每次只发一次请求', async () => {
    fake.state.mode = 'server500'
    fake.state.rejectStreamOptions = false
    fake.state.chatBodies.length = 0
    const client500 = makeClient(baseUrl)
    const r500 = await outcome(
      client500.createChatStream({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: '500' }] }).result
    )
    assertEq(r500.ok, false, '500 应失败')
    assertEq(fake.state.chatBodies.length, 1, '500 不应重试')

    fake.state.mode = 'truncate'
    fake.state.chunkCount = 6
    fake.state.chatBodies.length = 0
    const clientTrunc = makeClient(baseUrl)
    const rTrunc = await outcome(
      clientTrunc.createChatStream({
        conversationKey: 'conv:work:qa',
        messages: [{ role: 'user', content: 'truncate' }]
      }).result
    )
    assertEq(rTrunc.ok, false, '截断应失败')
    assertEq(fake.state.chatBodies.length, 1, '流中错误不应重发请求')
    fake.state.mode = 'ok'
    return '非 400 / 流中错误不重试 ✓'
  })

  // ── G6d：非流式零变化 + 400 未提及/回显不降级 + 流内 error 不重试 ──
  await r.check('G6d', '非流式零变化；400 回显重试但不记忆；流内 error 不重试', async () => {
    try {
    // 1) 非流式：请求体保持旧形状
    fake.state.mode = 'ok'
    fake.state.echo400 = false
    fake.state.chatBodies.length = 0
    const clientChat = makeClient(baseUrl)
    await clientChat.chat({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: '非流式' }] })
    const chatBody = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(chatBody.stream, false, '非流式 stream=false')
    assertEq(chatBody.stream_options, undefined, '非流式不得带 stream_options')

    // 2) 400 未提及该参数（unknown model）：不降级、只发一次
    fake.state.mode = 'badModel'
    fake.state.chatBodies.length = 0
    const clientBad = makeClient(baseUrl)
    const rBad = await outcome(
      clientBad.createChatStream({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: 'bad' }] }).result
    )
    assertEq(rBad.ok, false, 'badModel 应失败')
    assertEq(fake.state.chatBodies.length, 1, '400 未提及参数不应重试')

    // 3) 400 回显请求体（schema 校验常见形态）：
    //    允许“去参数重试一次”，但重试仍失败时不得记住“不支持”（否则后续 usage 永久丢失）。
    fake.state.mode = 'ok'
    fake.state.echo400 = true
    fake.state.chatBodies.length = 0
    const clientEcho = makeClient(baseUrl)
    const rEcho = await outcome(
      clientEcho.createChatStream({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: 'echo' }] }).result
    )
    assertEq(rEcho.ok, false, 'echo400 应失败')
    assertEq(fake.state.chatBodies.length, 2, '回显 400 允许去参数重试一次')
    assertEq(fake.state.chatBodies[1].body.stream_options, undefined, '重试请求去掉 stream_options')
    // 同一 client 下一次请求：因为重试失败没记忆，仍应带参数
    fake.state.echo400 = false
    fake.state.chatBodies.length = 0
    const handleEcho2 = clientEcho.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'echo2' }]
    })
    await handleEcho2.result
    assertEq(fake.state.chatBodies[0].body.stream_options?.include_usage, true, '假阳性不得永久降级')

    // 4) 流内 error 帧：只发一次请求
    fake.state.echo400 = false
    fake.state.mode = 'streamError'
    fake.state.chunkCount = 6
    fake.state.chatBodies.length = 0
    const clientErr = makeClient(baseUrl)
    const rErr = await outcome(
      clientErr.createChatStream({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: 'err' }] }).result
    )
    assertEq(rErr.ok, false, '流内 error 应失败')
    assertEq(fake.state.chatBodies.length, 1, '流内 error 不应重发请求')
    return '非流式零变化 + 400 边界 + 流内 error ✓'
    } finally {
      // 断言失败时也别把 mode/echo 留给后续用例（否则级联假 FAIL）
      fake.state.mode = 'ok'
      fake.state.echo400 = false
    }
  })

  // ── G7 半途 abort（上游真断连） ──
  await r.check('G7', '半途 abort：上游 socket 真被断开、aborted:true、之后不再产出（不是超时）', async () => {
    fake.state.mode = 'ok'
    fake.state.chunkCount = 80
    fake.state.chunkDelayMs = 15
    fake.state.clientClosedEarly = 0
    fake.state.chunkFramesSent = 0
    try {
      const client = makeClient(baseUrl)
      const handle = client.createChatStream({
        conversationKey: 'conv:work:qa',
        messages: [{ role: 'user', content: '很长的一段' }]
      })
      const seen = []
      for await (const d of handle.iterator) {
        seen.push(d)
        if (seen.length === 2) handle.cancel()
      }
      const res = await handle.result
      assertEq(seen.length <= 3, true, `cancel 后不应继续产出（实际 ${seen.length} 个增量）`)
      assertEq(res.aborted, true, 'result.aborted 应为 true')
      assertEq(res.aborted && res.chunks <= 3, true, '统计应与实际产出一致')
      await sleep(120)
      assertEq(seen.length <= 3, true, 'cancel 之后仍不应有新增量')
      assertEq(fake.state.clientClosedEarly >= 1, true, '服务端应观测到客户端断连（上游 socket 真断）')
      assertEq(fake.state.chunkFramesSent < 80, true, '服务端不应把 80 帧发完（上游被打断）')
      return `产出 ${seen.length} 个增量后中止；服务端观测断连 ${fake.state.clientClosedEarly} 次，已发 ${fake.state.chunkFramesSent}/80 帧`
    } finally {
      fake.state.chunkCount = 6
      fake.state.chunkDelayMs = 2
    }
  })

  // ── G8 响应被截断 ──
  await r.check('G8', '响应被截断（无 [DONE]）→ OPENCLAW_NOT_READY(stream-truncated)，不静默当成功', async () => {
    fake.state.mode = 'truncate'
    const client = makeClient(baseUrl)
    const res = await outcome(
      client.createChatStream({
        conversationKey: 'conv:work:qa',
        messages: [{ role: 'user', content: 'x' }]
      }).result
    )
    assertEq(res.ok, false, '截断应失败')
    assertEq(res.code, 'OPENCLAW_NOT_READY', '截断应是 OPENCLAW_NOT_READY')
    assertEq(res.details.reason, GATEWAY_TIMEOUT_REASONS.streamTruncated, '原因应为 stream-truncated')
    fake.state.mode = 'ok'
    return `${res.code}/${res.details.reason}`
  })

  // ── G9 流内 error 帧 ──
  await r.check('G9', '流内 error 帧 → OPENCLAW_NOT_READY(upstream-error)，不当成正常收尾', async () => {
    fake.state.mode = 'streamError'
    const client = makeClient(baseUrl)
    const res = await outcome(
      client.createChatStream({
        conversationKey: 'conv:work:qa',
        messages: [{ role: 'user', content: 'x' }]
      }).result
    )
    assertEq(res.ok, false, '流内 error 应失败')
    assertEq(res.code, 'OPENCLAW_NOT_READY', '流内 error 应是 OPENCLAW_NOT_READY')
    assertEq(res.details.reason, GATEWAY_TIMEOUT_REASONS.upstream, '原因应为 upstream-error')
    fake.state.mode = 'ok'
    return `${res.code}/${res.details.reason}`
  })

  // ── G10 会话隔离 ──
  await r.check('G10', '会话隔离：user=调用方给的完整会话键（§6.4）+ 形状校验（防注入）', async () => {
    // 3.0 无 Project 概念（2.0 的 conv:<projectId>:<key> 已废除）：
    // 调用方直接给完整键，客户端只做**形状校验**，绝不拼装、绝不让渲染端伪造边界。
    const client = makeClient(baseUrl)
    const res = await client.chat({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'hi' }]
    })
    assertEq(res.aborted, false, '非流式调用应正常返回')
    const body = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(body.user, 'conv:work:qa', 'user 必须是调用方给的完整会话键')
    assertEq(CONVERSATION_USER_PREFIX, 'conv:', '前缀应为 conv:')

    // 三类键（§6.4）都必须被接受
    for (const key of ['conv:work:qa', 'conv:work:tool:minutes', 'conv:work:report:daily:2026-09-23']) {
      const ok = await outcome(Promise.resolve().then(() => assertConversationKey(key)))
      assertEq(ok.ok, true, `合法键应通过: ${key}`)
    }
    // 形状非法一律拒（空白/换行/大写/非 conv 前缀/空）
    for (const bad of ['', '   ', 'work:qa', 'conv:work qa', 'conv:work\nqa', 'conv:Work:QA', 'conv:work:qa;DROP']) {
      const res2 = await outcome(Promise.resolve().then(() => assertConversationKey(bad)))
      assertEq(res2.code, 'VALIDATION_ERROR', `非法键应被拒: ${JSON.stringify(bad)}`)
    }
    // 缺 conversationKey → 明确报错（不退回任何默认会话）
    const missing = await outcome(client.chat({ messages: [{ role: 'user', content: 'hi' }] }))
    assertEq(missing.code, 'VALIDATION_ERROR', '缺 conversationKey 应 VALIDATION_ERROR')

    // 渲染端拿不到 token
    const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
    assert(!/GATEWAY_TOKEN/.test(stripComments(preloadSrc)), 'preload 不得引用 GATEWAY_TOKEN（硬规则 3）')
    assert(!/Bearer\s/.test(stripComments(preloadSrc)), 'preload 不得出现 Bearer（调用只留主进程）')
    return `user=conv:work:qa（原样透传）；3 类合法键通过；7 个非法形状被拒；preload 无 token`
  })

  // ── G11 模型选择 ──
  await r.check('G11', '多模态模型选择：纯文本用 text；含图用 multimodal；未配置/非法一律明确报错', async () => {
    assertEq(selectGatewayModel({ text: 'openclaw' }, false), 'openclaw', '纯文本应选 text')
    assertEq(
      selectGatewayModel({ text: 'openclaw', multimodal: 'openclaw/vision' }, true),
      'openclaw/vision',
      '含图应选 multimodal'
    )
    const missing = await outcome(Promise.resolve().then(() => selectGatewayModel({ text: 'openclaw' }, true)))
    assertEq(missing.code, 'VALIDATION_ERROR', '含图但未配置多模态应报错')
    assertEq(missing.details.reason, 'multimodal-model-not-configured', '应给出可分支的原因')
    for (const bad of ['gpt-4o', 'anthropic/claude', 'openclaw/a/b', '']) {
      const res = await outcome(Promise.resolve().then(() => normalizeGatewayModel(bad)))
      assertEq(res.code, 'VALIDATION_ERROR', `非法 model ${bad} 应被拒`)
    }
    assertEq(isValidGatewayModel('openclaw/main'), true, 'openclaw/<agentId> 合法')
    assertEq(isValidGatewayModel('gpt-4'), false, 'provider 模型 id 不合法（§六：model 是路由键）')
    assertEq(
      detectMultimodalCapability({ input: ['text', 'image'] }),
      true,
      'input 含 image 才算多模态'
    )
    assertEq(detectMultimodalCapability({ input: ['text'] }), false, '纯文本模型不算多模态')
    assertEq(detectMultimodalCapability(null), false, '未配置应为 false（宁可报错也不假装能看图）')
    return `text/multimodal 选择正确；${4} 个非法 model 被拒；能力位判定正确`
  })

  // ── G12 图片请求体 ──
  await r.check('G12', '含图请求：走多模态 model，图片必须是 data URI（外链只告警不静默）', async () => {
    const good = imageDataPart('data:image/png;base64,iVBORw0KGgo=')
    assertEq(good.type, 'image_url', '图片部件类型应为 image_url')
    const badPart = await outcome(Promise.resolve().then(() => imageDataPart('http://x/y.png')))
    assertEq(badPart.code, 'VALIDATION_ERROR', '非 data URI 应被拒')
    assertEq(imageUrlPart('https://x/y.png').type, 'image_url', '外链形态校验通过')
    assertEq(messageHasImages({ role: 'user', content: [textPart('看图'), good] }), true, '应识别含图消息')

    const client = makeClient(baseUrl, { models: { text: 'openclaw', multimodal: 'openclaw/main' } })
    await client.chat({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: [textPart('这是什么'), good] }]
    })
    const body = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(body.model, 'openclaw/main', '含图应选多模态模型')
    assertEq(Array.isArray(body.messages[0].content), true, '部件数组应原样发出')
    assertEq(body.messages[0].content[1].type, 'image_url', '图片部件应保留')
    return `含图 → model=${body.model}；部件数组保真；非 data URI 被拒`
  })

  // ── G13 自动拉起（单飞 + 只调一次） ──
  await r.check('G13', '自动拉起：starter 只调一次（并发单飞）；拉起后轮询到就绪；已就绪则不拉', async () => {
    // 先指向死端口（探活必失败），starter 里「把服务端听起来」再返回
    const lazy = createFakeGateway()
    servers.push(lazy)
    await lazy.listen() // 先拿到端口号但还没 listen？——这里直接先 listen，稍后靠 mode 控制
    let starterCalls = 0
    const clock = fakeClock(300)
    const client = makeClientNoTrack(`http://127.0.0.1:${lazy.state.port}`, {
      starter: async () => {
        starterCalls += 1
        lazy.state.mode = 'ok'
        return { started: true }
      },
      sleepImpl: async () => {},
      now: clock.now,
      timers: { readyTimeoutMs: 60_000, readyPollIntervalMs: 1 }
    })

    lazy.state.mode = 'modelsDisabled' // 先在「不就绪」状态
    const [a, b] = await Promise.all([client.ensureReady(), client.ensureReady()])
    assertEq(starterCalls, 1, '并发 ensureReady 应共享同一次拉起（starter 只调一次）')
    assertEq(a.ready, true, '拉起后应轮询到就绪')
    assertEq(b.ready, true, '并发调用应拿到同一结果')
    const again = await client.ensureReady()
    assertEq(again.ready, true, '再次调用应命中就绪缓存')
    assertEq(starterCalls, 1, '就绪后不应重复拉起')

    const freshClient = makeClientNoTrack(`http://127.0.0.1:${lazy.state.port}`, {
      starter: async () => {
        starterCalls += 1
        return { started: true }
      }
    })
    const readyNow = await freshClient.ensureReady()
    assertEq(readyNow.ready, true, '已就绪时 ensureReady 直接返回')
    assertEq(starterCalls, 1, '已就绪时不得调 starter')
    await lazy.close()
    return `starter 调用 ${starterCalls} 次（并发单飞 + 就绪缓存 + 已就绪不拉）`
  })

  // ── G14/G15 拉起失败与轮询超时 ──
  await r.check('G14', '拉起失败 → OPENCLAW_NOT_READY(start-failed)；轮询用尽 → OPENCLAW_TIMEOUT', async () => {
    const dead = createFakeGateway()
    await dead.listen()
    await dead.close() // 端口立刻空出来：探活必失败
    const failing = makeClientNoTrack(`http://127.0.0.1:${dead.state.port}`, {
      starter: async () => {
        throw new Error('clawManager.start() 失败：端口被占')
      }
    })
    const res = await outcome(failing.ensureReady())
    assertEq(res.ok, false, 'starter 抛错应上抛')
    assertEq(res.code, 'OPENCLAW_NOT_READY', '应是 OPENCLAW_NOT_READY')
    assertEq(res.details.reason, GATEWAY_TIMEOUT_REASONS.startFailed, '原因应为 start-failed')

    const never = createFakeGateway()
    servers.push(never)
    await never.listen()
    never.state.mode = 'modelsDisabled' // 永远不就绪
    const clock = fakeClock(1_000)
    const timeoutClient = makeClientNoTrack(`http://127.0.0.1:${never.state.port}`, {
      starter: () => ({ started: true }),
      sleepImpl: async () => {},
      now: clock.now,
      timers: { readyTimeoutMs: 5_000, readyPollIntervalMs: 500 }
    })
    const to = await outcome(timeoutClient.ensureReady())
    assertEq(to.code, 'OPENCLAW_TIMEOUT', '轮询预算用尽应是 OPENCLAW_TIMEOUT')
    assertEq(to.details.reason, GATEWAY_TIMEOUT_REASONS.request, '原因应为 timeout')
    await never.close()
    return `starter 失败→${res.details.reason}；轮询用尽→${to.code}`
  })

  // ── G14b 慢启动预算下的「进程已退出」快速失败 ──
  await r.check(
    'G14b',
    '拉起后进程已退出 → 立即 OPENCLAW_NOT_READY(start-failed)，不空等 10 分钟就绪预算',
    async () => {
      const slow = createFakeGateway()
      servers.push(slow)
      await slow.listen()
      slow.state.mode = 'modelsDisabled' // 永远不就绪，模拟慢启动窗口

      // 进程在第一次轮询前退出：应立即判死，而不是等满 10 分钟预算
      const clock = fakeClock(1_000)
      let alive = true
      const dying = makeClientNoTrack(`http://127.0.0.1:${slow.state.port}`, {
        starter: () => ({ started: true }),
        isGatewayProcessAlive: () => alive,
        sleepImpl: async () => {
          alive = false
        },
        now: clock.now,
        timers: { readyTimeoutMs: 600_000, readyPollIntervalMs: 500 }
      })
      const died = await outcome(dying.ensureReady())
      assertEq(died.ok, false, '进程退出应失败')
      assertEq(died.code, 'OPENCLAW_NOT_READY', '进程退出应是 NOT_READY 而不是 TIMEOUT')
      assertEq(died.details.reason, GATEWAY_TIMEOUT_REASONS.startFailed, '原因应为 start-failed')

      // 进程仍存活（只是慢）→ 继续轮询到预算用尽，仍是 TIMEOUT（不能提前判死）
      const slowClock = fakeClock(1_000)
      const aliveClient = makeClientNoTrack(`http://127.0.0.1:${slow.state.port}`, {
        starter: () => ({ started: true }),
        isGatewayProcessAlive: () => true,
        sleepImpl: async () => {},
        now: slowClock.now,
        timers: { readyTimeoutMs: 5_000, readyPollIntervalMs: 500 }
      })
      const stillSlow = await outcome(aliveClient.ensureReady())
      assertEq(stillSlow.code, 'OPENCLAW_TIMEOUT', '进程仍存活时应等满预算再判超时')
      await slow.close()
      return `进程退出→${died.code}(${died.details.reason})；进程存活→${stillSlow.code}`
    }
  )

  // G15 编号刻意未用：曾把「截断」与「流内 error」写在同一个用例里，拆分后留下了空号（仅编号观感）
  // ── G16 SSE→IPC 透传助手 ──
  await r.check('G16', '透传助手：chunk*N → done 事件序；cancel 后静默；错误走 error 事件；销毁自动中止', async () => {
    // 4.1 WP6-b：助手已下沉 services/gateway/stream，插件可直接 import services 路径
    assertEq(typeof streamMod.forwardGatewayStream, 'function', 'stream.ts 应直接导出 forwardGatewayStream')
    assertEq(
      streamMod.MARKETING_STREAM_EVENTS.chunk,
      'marketing:gateway:chunk',
      'stream.ts 应导出营销事件名'
    )
    assertEq(
      streamMod.GATEWAY_STREAM_EVENTS.done,
      GATEWAY_STREAM_EVENTS.done,
      'gatewayClient re-export 与 stream.ts 事件名一致'
    )
    const events = []
    const sink = { send: (channel, payload) => events.push({ channel, payload }) }
    fake.state.mode = 'ok'
    fake.state.chunkCount = 4
    const client = makeClient(baseUrl)
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'x' }]
    })
    const forward = forwardGatewayStream(sink, 'stream-1', handle)
    await forward.done
    const names = events.map((e) => e.channel)
    assertEq(names.filter((n) => n === GATEWAY_STREAM_EVENTS.chunk).length, 4, '应有 4 个 chunk 事件')
    assertEq(names[names.length - 1], GATEWAY_STREAM_EVENTS.done, '最后一个事件应是 done')
    assertEq(events[0].payload.runId, 'stream-1', '事件应带 runId（v0.7 统一，无 streamId）')
    assertEq(events[0].payload.index, 1, 'chunk 事件应带序号')
    assertEq(events[events.length - 1].payload.chunks, 4, 'done 事件应带统计')

    // cancel：之后一个事件都不再发
    fake.state.chunkCount = 60
    fake.state.chunkDelayMs = 15
    const events2 = []
    const sink2 = { send: (channel, payload) => events2.push({ channel, payload }) }
    const h2 = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'long' }]
    })
    const f2 = forwardGatewayStream(sink2, 'stream-2', h2)
    const wait = setInterval(() => {}, 5)
    await sleep(60)
    const atCancel = events2.length
    f2.cancel()
    await sleep(120)
    clearInterval(wait)
    assertEq(events2.length, atCancel, 'cancel 之后不应再推送任何事件')
    assertEq(
      events2.some((e) => e.channel === GATEWAY_STREAM_EVENTS.done),
      false,
      'cancel 是渲染端发起的，不该回 done'
    )

    // 错误路径 → error 事件
    fake.state.mode = 'truncate'
    const events3 = []
    const h3 = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'x' }]
    })
    await forwardGatewayStream({ send: (c, p) => events3.push({ channel: c, payload: p }) }, 'stream-3', h3).done
    const errEvent = events3.find((e) => e.channel === GATEWAY_STREAM_EVENTS.error)
    assert(errEvent, '截断应推 error 事件')
    assertEq(errEvent.payload.error.code, 'OPENCLAW_NOT_READY', 'error 事件应带统一信封')

    // 渲染进程销毁 → 自动中止上游
    fake.state.mode = 'ok'
    fake.state.chunkCount = 60
    fake.state.clientClosedEarly = 0
    const destroyed = { send: () => {}, isDestroyed: () => true }
    const h4 = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'x' }]
    })
    await forwardGatewayStream(destroyed, 'stream-4', h4).done
    await sleep(100)
    assertEq(fake.state.clientClosedEarly >= 1, true, 'webContents 已销毁时应中止上游（不白烧 token）')
    fake.state.chunkCount = 6
    fake.state.chunkDelayMs = 2
    return `chunk×4→done；cancel 后 ${atCancel} 个事件不再增长；error 事件带信封；销毁即中止上游`
  })

  // ── G22 模型选择按次解析（复审「中」#1） ──
  await r.check('G22', '模型选择**按次解析**：配置从「无多模态」变「有多模态」后同一个 client 立刻生效', async () => {
    let multimodal = null
    const client = makeClient(baseUrl, { modelsResolver: () => ({ text: 'openclaw', multimodal }) })
    const imageMessages = [{ role: 'user', content: [textPart('这是什么'), imageDataPart('data:image/png;base64,AAA=')] }]
    const before = await outcome(client.chat({ conversationKey: 'conv:work:qa', messages: imageMessages }))
    assertEq(before.code, 'VALIDATION_ERROR', 'resolver 报无多模态时应拒含图请求')
    assertEq(before.details.reason, 'multimodal-model-not-configured', '原因应可分支')
    multimodal = 'openclaw/main' // 等价于用户刚在 Setup 里选了支持图片的模型（主进程没重启）
    const after = await outcome(client.chat({ conversationKey: 'conv:work:qa', messages: imageMessages }))
    assertEq(after.ok, true, '同一个 client 应立刻能用多模态（证明不是启动快照）')
    const body = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(body.model, 'openclaw/main', '应按最新配置选多模态模型')
    // 构造快照路径（models）仍可用，向后兼容
    const snapClient = makeClientNoTrack(baseUrl, { models: { text: 'openclaw', multimodal: 'openclaw/main' } })
    const snap = await snapClient.chat({ conversationKey: 'conv:work:qa', messages: imageMessages })
    assertEq(snap.text, '非流式回复', '快照路径（models）仍应可用，且非流式回复应被正确解析')
    return `无多模态→拒；更新配置后同一 client → model=${body.model}；快照路径仍可用`
  })

  // ── G23 响应头前中止（复审「中」#2） ──
  await r.check('G23', '响应头**之前**中止也按契约 resolve aborted:true（不再 reject 成超时）', async () => {
    fake.state.mode = 'slowHeaders'
    const client = makeClient(baseUrl, { timers: { streamIdleTimeoutMs: 30_000 } })
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'x' }]
    })
    handle.cancel() // 响应头还没到就中止
    const res = await outcome(handle.result)
    assertEq(res.ok, true, '按契约应当 resolve（不是 reject）')
    assertEq(res.value.aborted, true, 'aborted 应为 true')
    assertEq(res.value.text, '', '没有收到任何增量时 text 应为空')
    const drained = []
    for await (const d of handle.iterator) drained.push(d)
    assertEq(drained.length, 0, '中止后迭代器应直接结束')
    fake.state.mode = 'ok'
    return `aborted=${res.value.aborted}，text 空，迭代器干净收尾`
  })

  // ── G24 就绪缓存作废（复审「低」#1） ──
  await r.check('G24', '调用失败后作废就绪缓存：ensureReady 重新探活/拉起（不再回陈旧快照）', async () => {
    const srv = createFakeGateway()
    servers.push(srv)
    const url = await srv.listen()
    let starterCalls = 0
    const clock = fakeClock(1_000)
    const client = makeClientNoTrack(url, {
      starter: () => {
        starterCalls += 1
        return { started: true }
      },
      sleepImpl: async () => {},
      now: clock.now,
      timers: { readyTimeoutMs: 2_000, readyPollIntervalMs: 100 }
    })
    const ready = await client.ensureReady()
    assertEq(ready.ready, true, '前置：先就绪')
    assertEq(starterCalls, 0, '就绪时不该拉起')
    await srv.close() // 网关中途挂了
    const failed = await outcome(client.chat({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: 'x' }] }))
    assertEq(failed.ok, false, '网关已挂，调用应失败')
    const after = await outcome(client.ensureReady())
    assertEq(
      starterCalls,
      1,
      '缓存作废后 ensureReady 必须重新探活→拉起（若仍回陈旧快照，这里会是 0）'
    )
    assertEq(after.code, 'OPENCLAW_TIMEOUT', '拉起后没人监听 → 轮询预算用尽')
    return `失败前 starter=0；失败后重新拉起 starter=${starterCalls}（缓存确已作废）`
  })

  // ── G25 destroyed 事件接线（复审「低」#2） ──
  await r.check('G25', '透传助手真接线 destroyed 事件：窗口销毁即中止上游（冷启动静默期也生效）', async () => {
    fake.state.mode = 'ok'
    fake.state.chunkCount = 60
    fake.state.chunkDelayMs = 25
    fake.state.clientClosedEarly = 0
    try {
      const listeners = {}
      const events = []
      const sink = {
        send: (channel, payload) => events.push({ channel, payload }),
        isDestroyed: () => false, // 关键：只发 destroyed 事件，不靠轮询 isDestroyed
        once: (event, cb) => {
          listeners[event] = cb
        }
      }
      const client = makeClient(baseUrl)
      const handle = client.createChatStream({
        conversationKey: 'conv:work:qa',
        messages: [{ role: 'user', content: 'x' }]
      })
      const forward = forwardGatewayStream(sink, 'stream-destroy', handle)
      assertEq(typeof listeners.destroyed, 'function', '助手应注册 destroyed 监听（不再只靠每个 chunk 查一次）')
      await sleep(60)
      listeners.destroyed() // 模拟渲染进程销毁
      await sleep(250)
      const atDestroy = events.length
      assertEq(fake.state.clientClosedEarly >= 1, true, '窗口销毁应中止上游（冷启动静默期不再白烧 token）')
      await sleep(120)
      assertEq(events.length, atDestroy, '销毁后不应再推事件')
      await forward.done
      return `destroyed → 服务端观测断连，共推 ${atDestroy} 个事件后静默`
    } finally {
      fake.state.chunkCount = 6
      fake.state.chunkDelayMs = 2
    }
  })

  // ── G26 temperature 不静默丢弃（复审小瑕疵） ──
  await r.check('G26', 'temperature 超范围/非法 → VALIDATION_ERROR（不静默丢）；合法值进请求体', async () => {
    const client = makeClient(baseUrl)
    for (const bad of [-0.1, 2.5, 'hot', Number.NaN]) {
      const res = await outcome(
        client.chat({
          conversationKey: 'conv:work:qa',
          messages: [{ role: 'user', content: 'x' }],
          temperature: bad
        })
      )
      assertEq(res.code, 'VALIDATION_ERROR', `temperature=${String(bad)} 应被拒（不静默丢弃）`)
    }
    await client.chat({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'x' }],
      temperature: 0.7
    })
    const body = fake.state.chatBodies[fake.state.chatBodies.length - 1].body
    assertEq(body.temperature, 0.7, '合法 temperature 应进请求体')
    return `4 个非法值全拒；0.7 进 body`
  })

  // ── G27 /v1/models 结构异常不装绿灯（复审小瑕疵） ──
  await r.check('G27', '/v1/models 返回 200 但结构不对 → 不算「已开启」（就绪判定不装绿灯）', async () => {
    fake.state.mode = 'modelsGarbage'
    const client = makeClient(baseUrl)
    const res = await client.listModels()
    assertEq(res.enabled, false, '200 但非 JSON/缺 data 不能算已开启')
    assertEq(res.error.code, 'OPENCLAW_NOT_READY', '应给 OPENCLAW_NOT_READY')
    assertEq(res.error.details.reason, 'unexpected-response', '应带可分支的 reason')
    const status = await client.getStatus()
    assertEq(status.ready, false, '就绪快照不能把结构异常当绿灯')
    fake.state.mode = 'ok'
    return `enabled=false / ready=false / reason=unexpected-response`
  })

 // ── G17 端点开关默认化 ──
  // ── G29 端口退让跟随（实测 3213 被占、实例退让 3214） ──
  await r.check('G29', '配置端口被占（health 活但兼容面 404）→ 跟随 actualPortResolver 的实际端口；解析失败安全', async () => {
    const oldSrv = createFakeGateway()
    const actualSrv = createFakeGateway()
    servers.push(oldSrv, actualSrv)
    const configuredUrl = await oldSrv.listen()
    const actualUrl = await actualSrv.listen()
    oldSrv.state.mode = 'modelsDisabled'
    actualSrv.state.mode = 'ok'
    let resolverCalls = 0
    let starterCalls = 0
    const client = makeClient(configuredUrl, {
      actualPortResolver: () => {
        resolverCalls += 1
        return actualSrv.state.port
      },
      starter: () => {
        starterCalls += 1
        return { started: false, reason: 'already-running' }
      }
    })
    const snap = await client.getStatus()
    assertEq(resolverCalls, 1, '配置端口不就绪时应解析一次实际端口')
    assertEq(snap.ready, true, '跟随实际端口后应就绪')
    assertEq(snap.port, actualSrv.state.port, '快照端口应为锁文件实际端口')
    assertEq(snap.baseUrl, actualUrl, '快照 baseUrl 应指向实际端口')
    assertEq(starterCalls, 0, '只读 getStatus 绝不调 starter')
    const ready = await client.ensureReady()
    assertEq(ready.ready, true, 'ensureReady 应直接拿到跟随结果')
    assertEq(starterCalls, 0, '跟随便就绪时不应拉起')
    const reply = await client.chat({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: 'hi' }]
    })
    assertEq(reply.text, '非流式回复', 'chat 应打到实际端口')
    assertEq(actualSrv.state.chatRequests, 1, '实际端口应收到 1 次 chat')
    assertEq(oldSrv.state.chatRequests, 0, '旧实例不应收到 chat')
    // resolver 抛错：忽略并回配置端口事实，不阻断
    const client2 = makeClient(configuredUrl, {
      actualPortResolver: () => {
        throw new Error('lock unreadable')
      }
    })
    const snap2 = await client2.getStatus()
    assertEq(snap2.ready, false, '解析器抛错时应回配置端口事实（不就绪）')
    assertEq(snap2.port, oldSrv.state.port, '端口不应被切换')
    // resolver 给同端口：不切换
    const client3 = makeClient(configuredUrl, { actualPortResolver: () => oldSrv.state.port })
    const snap3 = await client3.getStatus()
    assertEq(snap3.ready, false, '同端口不切换，仍不就绪')
    return `跟随 ${oldSrv.state.port}→${actualSrv.state.port}：ready + chat 命中实际端口；解析器抛错/同端口均安全`
  })

  await r.check('G17', '端点开关默认化：应用生成的配置里 chatCompletions.enabled = true', async () => {
    const dir = join(runDir, 'cfg-new')
    mkdirSync(dir, { recursive: true })
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const manager = new ConfigManager()
      const p = join(dir, 'config', '.openclaw', 'openclaw.json')
      // 构造函数只在运行时已安装时才做初始同步；本用例没有真实运行时，
      // 显式调一次首文件骨架路径（该路径不 spawn，不需要运行时）。
      await manager.syncOpenClawConfig()
      assert(existsSync(p), '应生成 openclaw.json')
      const json = JSON.parse(readFileSync(p, 'utf-8'))
      assertEq(
        json?.gateway?.http?.endpoints?.chatCompletions?.enabled,
        true,
        '新装配置必须默认开启 OpenAI 兼容面（§六 实测默认 false）'
      )
      assertEq(json.gateway.auth.mode, 'token', '鉴权仍为 token 模式')
      await manager.syncOpenClawConfig()
      const again = JSON.parse(readFileSync(p, 'utf-8'))
      assertEq(
        again?.gateway?.http?.endpoints?.chatCompletions?.enabled,
        true,
        '重复同步应保持开启（幂等）'
      )
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
    return `新装 → enabled=true；二次同步仍 true`
  })

  // ── G18 老用户迁移 ──
  await r.check('G18', '老用户迁移：补上开关、其余字段一字不改、幂等（不毁老配置）', async () => {
    const dir = join(runDir, 'cfg-legacy')
    mkdirSync(dir, { recursive: true })
    const p = writeLegacyOpenClawConfig(dir)
    const { patchLogPath } = installFakeOpenClawCli(dir)
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const manager = new ConfigManager() // 构造即异步同步一次（fire-and-forget）
      // 构造期那次不 await；显式再同步一次并等待——它排在同一 configPath 的串行队列之后，
      // 返回时构造期那次也已落盘，随后读文件不会与它竞态。
      const first = await manager.syncOpenClawConfig()
      assertEq(first.ok, true, '老配置同步应成功（官方 patch 通道）')
      const migrated = JSON.parse(readFileSync(p, 'utf-8'))
      assertEq(
        migrated.gateway.http.endpoints.chatCompletions.enabled,
        true,
        '老用户应被补上开关'
      )
      assertEq(migrated.gateway.customFlag, 'keep-me', 'gateway 段自定义字段必须保留')
      assertEq(
        migrated.gateway.http.endpoints.chatCompletions.customSubKey,
        'keep-sub',
        'chatCompletions 下的自定义子键必须保留（不能被整段覆盖）'
      )
      assertEq(migrated.channels.customChannelKeep?.appId, 'keep-channel', 'channels 段自定义内容必须保留')
      assertEq(migrated.customTopLevel, 'keep-top', '顶层自定义字段必须保留')
      assertEq(migrated.agents.defaults.custom, 'keep-agent', 'agents.defaults 自定义字段必须保留')
      // 鉴权 token 由应用自己接管（既有行为：gateway.auth.token = 本应用常量），
      // 这里只断言「模式仍是 token 且值非空」——不谎称它会被保留
      assertEq(migrated.gateway.auth.mode, 'token', '鉴权模式仍为 token')
      assert(
        typeof migrated.gateway.auth.token === 'string' && migrated.gateway.auth.token.length > 0,
        '鉴权 token 应非空（由应用接管，既有行为）'
      )

      // 收敛后不应再下发任何补丁：清掉上一次的补丁日志，若又 spawn 了会被重新写出来
      rmSync(patchLogPath, { force: true })
      const second = await manager.syncOpenClawConfig()
      assertEq(second.ok, true, '第二次同步应成功')
      assertEq(existsSync(patchLogPath), false, '配置已收敛时不应再产生补丁（无变更不 spawn）')
      const twice = readFileSync(p, 'utf-8')
      await manager.syncOpenClawConfig()
      const thrice = readFileSync(p, 'utf-8')
      assertEq(twice, thrice, '重复同步必须幂等（第二次与第三次字节一致）')
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
    return `开关补齐 + 4 处自定义字段保留 + 收敛后不再 spawn + 二次同步字节一致`
  })

  // ── G19 待办 #15（官方写入器接管 meta 后的新口径） ──
  await r.check('G19', '#15：meta 只剥离退役的 lastTouchedAt；版本戳交由官方写入器，应用不得自己写', async () => {
    const dir = join(runDir, 'cfg-meta')
    mkdirSync(dir, { recursive: true })
    const p = writeLegacyOpenClawConfig(dir)
    const { patchLogPath } = installFakeOpenClawCli(dir)
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const manager = new ConfigManager()
      // 构造期同步是 fire-and-forget：显式等待一次，才能断定「补丁已落盘」
      const sync = await manager.syncOpenClawConfig()
      assertEq(sync.ok, true, '同步应成功')

      const json = JSON.parse(readFileSync(p, 'utf-8'))
      assertEq('lastTouchedAt' in (json.meta || {}), false, 'lastTouchedAt 已退役（残留即 exit 78），必须剥离')
      assertEq(json.meta.customMeta, 'keep-meta', 'meta 里其它字段必须保留')

      // 应用只负责下发「删除退役键」；lastTouchedVersion 显式写会被官方整单拒绝，
      // 版本戳由官方写入器自动盖，补丁里出现即回归 bug。
      const patch = JSON.parse(readFileSync(patchLogPath, 'utf-8'))
      assertEq(patch.meta.lastTouchedAt, null, '退役键必须以 null 删除形式下发')
      assertEq('lastTouchedVersion' in patch.meta, false, '补丁里不得出现 lastTouchedVersion')
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
    return `lastTouchedAt 以 null 删除；补丁不含 lastTouchedVersion；customMeta 保留`
  })

  // ── G28 #15 的第二处：安装期保底配置（真跑 downloadManager._ensureOpenClawConfig） ──
  await r.check('G28', '#15 第二处：安装期保底配置不再写非法 meta（真跑 downloadManager）', async () => {
    const dir = join(runDir, 'cfg-fallback')
    mkdirSync(dir, { recursive: true })
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const configManager = new ConfigManager() // 构造时会写一次合法配置
      const downloadManager = new DownloadManager(configManager)
      const filePath = join(dir, 'config', '.openclaw', 'openclaw.json')
      rmSync(filePath, { force: true }) // 回到「配置缺失」的安装期场景
      downloadManager._ensureOpenClawConfig() // TS private，运行时可达
      assert(existsSync(filePath), '保底配置应被生成')
      const json = JSON.parse(readFileSync(filePath, 'utf-8'))
      assertEq(json?.meta?.lastTouchedAt, undefined, '不得写 lastTouchedAt（schema 非法字段）')
      assertEq(json?.meta?.lastTouchedVersion, undefined, "不得写字面量 'latest'")
      assertEq(json?.gateway?.auth?.mode, 'token', '保底骨架的鉴权模式应在')
      assert(json?.channels?.['openclaw-weixin'], '保底骨架的渠道段应在')
      // 已有配置时不得覆盖
      json.__sentinel = 'keep'
      writeFileSync(filePath, JSON.stringify(json, null, 2), 'utf-8')
      downloadManager._ensureOpenClawConfig()
      const again = JSON.parse(readFileSync(filePath, 'utf-8'))
      assertEq(again.__sentinel, 'keep', '已存在配置时不得覆盖')
      return '保底配置无非法 meta；已存在配置不被覆盖'
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
  })

  // ── G30 插件启用（QQ 扫码登录前置；2026-11-07） ──
  await r.check('G30', 'ensureOpenClawPluginEnabled：按需启用已装插件；已启用零 spawn；全局关闭可读拒绝', async () => {
    const dir = join(runDir, 'cfg-plugin-enable')
    mkdirSync(dir, { recursive: true })
    const p = join(dir, 'config', '.openclaw', 'openclaw.json')
    mkdirSync(dirname(p), { recursive: true })
    // 复刻用户现场：受管插件已装（install record 在 state 里），但配置条目 enabled=false
    writeFileSync(
      p,
      JSON.stringify({ plugins: { entries: { 'openclaw-qqbot': { enabled: false } } } }, null, 2),
      'utf-8'
    )
    const { patchLogPath } = installFakeOpenClawCli(dir)
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const manager = new ConfigManager()
      const first = await manager.ensureOpenClawPluginEnabled('openclaw-qqbot')
      assertEq(first.ok, true, '未启用 → 启用成功')
      assertEq(first.alreadyEnabled, false, '首次不是 alreadyEnabled')
      const json = JSON.parse(readFileSync(p, 'utf-8'))
      assertEq(
        json.plugins.entries['openclaw-qqbot'].enabled,
        true,
        'openclaw.json 里插件条目必须已启用（否则 channels login 当未安装）'
      )
      const patch = JSON.parse(readFileSync(patchLogPath, 'utf-8'))
      assertEq(
        patch.plugins.entries['openclaw-qqbot'].enabled,
        true,
        '补丁只带 enabled:true（不能顺手改别的插件配置）'
      )

      // 已启用：读文件直接返回，不得再 spawn（清掉补丁日志，若又写出来说明回归）
      rmSync(patchLogPath, { force: true })
      const second = await manager.ensureOpenClawPluginEnabled('openclaw-qqbot')
      assertEq(second.ok, true, '已启用时 ok')
      assertEq(second.alreadyEnabled, true, '已启用时 alreadyEnabled=true')
      assertEq(existsSync(patchLogPath), false, '已启用时不应再 spawn config patch')

      // 全局插件关闭：拒绝启用并给出可读原因（不能假装成功）
      const dir2 = join(runDir, 'cfg-plugin-disabled')
      mkdirSync(dir2, { recursive: true })
      const p2 = join(dir2, 'config', '.openclaw', 'openclaw.json')
      mkdirSync(dirname(p2), { recursive: true })
      writeFileSync(p2, JSON.stringify({ plugins: { enabled: false, entries: {} } }, null, 2), 'utf-8')
      process.env.CLAW_DATA_DIR = dir2
      const manager2 = new ConfigManager()
      const blocked = await manager2.ensureOpenClawPluginEnabled('openclaw-qqbot')
      assertEq(blocked.ok, false, 'plugins.enabled=false 时必须拒绝')
      assert(/全局关闭/.test(blocked.error || ''), '错误文案要说明插件系统全局关闭')

      // allow/deny 是真实加载闸门：只写 enabled 会被拦住，必须提前拒绝而不是假成功
      const dir3 = join(runDir, 'cfg-plugin-allow')
      mkdirSync(dir3, { recursive: true })
      const p3 = join(dir3, 'config', '.openclaw', 'openclaw.json')
      mkdirSync(dirname(p3), { recursive: true })
      writeFileSync(
        p3,
        JSON.stringify(
          { plugins: { allow: ['openclaw-weixin'], entries: { 'openclaw-qqbot': { enabled: false } } } },
          null,
          2
        ),
        'utf-8'
      )
      process.env.CLAW_DATA_DIR = dir3
      const manager3 = new ConfigManager()
      const notAllowed = await manager3.ensureOpenClawPluginEnabled('openclaw-qqbot')
      assertEq(notAllowed.ok, false, '不在 allow 白名单时必须拒绝')
      assert(/白名单/.test(notAllowed.error || ''), '错误文案要点明白名单')

      const dir4 = join(runDir, 'cfg-plugin-deny')
      mkdirSync(dir4, { recursive: true })
      const p4 = join(dir4, 'config', '.openclaw', 'openclaw.json')
      mkdirSync(dirname(p4), { recursive: true })
      writeFileSync(
        p4,
        JSON.stringify(
          { plugins: { deny: ['openclaw-qqbot'], entries: { 'openclaw-qqbot': { enabled: false } } } },
          null,
          2
        ),
        'utf-8'
      )
      process.env.CLAW_DATA_DIR = dir4
      const manager4 = new ConfigManager()
      const denied = await manager4.ensureOpenClawPluginEnabled('openclaw-qqbot')
      assertEq(denied.ok, false, '在 deny 黑名单时必须拒绝')
      assert(/黑名单/.test(denied.error || ''), '错误文案要点明黑名单')
      return '未启用 → 官方 patch 只写 enabled；已启用零 spawn；全局关闭/allow/deny 均给可读错误'
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
  })

  // ── G20 wiring 与硬规则 13 静态核对 ──
  await r.check('G20', 'wiring：两条只读通道 + preload 面 + 主进程复用 clawManager + token 不出主进程', async () => {
    const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'ipc', 'gateway.ts'), 'utf-8')
    const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
    const mainSrc = readFileSync(join(repoRoot, 'electron', 'main', 'index.ts'), 'utf-8')
    const gatewaySrc = readFileSync(join(repoRoot, 'electron', 'main', 'gatewayClient.ts'), 'utf-8')
    assert(ipcSrc.includes("'work:gateway:status'"), '应注册 work:gateway:status')
    assert(ipcSrc.includes("'work:gateway:ensureReady'"), '应注册 work:gateway:ensureReady')
    // 本提交只提供透传助手，不注册业务流通道（业务通道归各自 Commit）
    assert(
      !/ipcMain\.handle\(\s*'work:gateway:(chunk|done|error|chat|stream)/.test(ipcSrc),
      '本提交不应注册业务流通道（只提供 forwardGatewayStream 助手）'
    )
    assert(ipcSrc.includes('registerGatewayIpc'), 'gateway.ts 应导出 registerGatewayIpc')
    assert(preloadSrc.includes("'work:gateway:status'"), 'preload 应暴露 status')
    assert(preloadSrc.includes("'work:gateway:ensureReady'"), 'preload 应暴露 ensureReady')
    assert(/work:\s*\{/.test(preloadSrc), 'preload 应有 work.gateway 面')
    // 主进程：starter 复用 clawManager（不另起炉灶）+ token 取自 openClawPaths
    assert(/createWorkGatewayClient/.test(mainSrc), 'main/index.ts 应构造 Gateway Client')
    assert(/clawManager\.start\(\)/.test(mainSrc), 'starter 必须复用 clawManager.start（§七 原文）')
    assert(/token:\s*GATEWAY_TOKEN/.test(mainSrc), 'token 应由主进程注入')
    assert(/readiness:\s*\(\)\s*=>\s*Boolean\(clawManager\??\.getStatus\(\)\.ready\)/.test(mainSrc), 'Gateway Client 必须注入 clawManager 核心就绪')
    assert(!/token:\s*window\./.test(gatewaySrc), '客户端不得从渲染端拿 token')
    return '2 条只读通道 + preload 面 + clawManager 复用 + token 只在主进程'
  })

  // ── G21 真 Gateway 只读探活 ──
  await r.check('G21', '真 Gateway 只读探活（零 token：只 GET /health）', async () => {
    const targets = [3213, 3214]
    for (const port of targets) {
      const client = makeClientNoTrack(`http://127.0.0.1:${port}`, {
        timers: { healthTimeoutMs: 1_500, modelsTimeoutMs: 1_500 }
      })
      const probe = await client.probe()
      if (probe.ok) {
        const models = await client.listModels()
        return `端口 ${port} 探活 200（${probe.ms}ms），兼容面 enabled=${models.enabled}（只读，未调 chat）`
      }
    }
    return 'DEGRADED：本机 3213 / 3214 都没有在跑的 Gateway，真机探活未验（语义与错误映射已由 G2/G3 用真 HTTP 服务端覆盖）'
  })

  // ── G31 便携 .npmrc（覆盖 OpenClaw 真正的 npm install：它会 reset env 里的 cache）──
  await r.check('G31', 'ConfigManager 启动/保存写便携 .npmrc：cache 落应用内、registry 跟随镜像开关', async () => {
    const dir = join(runDir, 'cfg-npmrc')
    mkdirSync(dir, { recursive: true })
    const prev = process.env.CLAW_DATA_DIR
    process.env.CLAW_DATA_DIR = dir
    try {
      const manager = new ConfigManager()
      const npmrcPath = join(dir, 'config', '.npmrc')
      assert(existsSync(npmrcPath), 'ConfigManager 启动必须写便携 .npmrc')
      const text = readFileSync(npmrcPath, 'utf-8')
      assert(
        text.includes('cache=' + join(dir, 'config', '.npm-cache').replace(/\\/g, '/')),
        '.npmrc 的 cache 必须指向应用内（用户级 npm-cache 只读时 npm install 会 EPERM）'
      )
      assert(/registry=https:\/\/registry\.npmmirror\.com/.test(text), '默认镜像开关 → npmmirror')

      await manager.saveConfig({ useChineseMirror: false })
      const off = readFileSync(npmrcPath, 'utf-8')
      assert(/registry=https:\/\/registry\.npmjs\.org/.test(off), '关闭镜像后 registry 改为官方源')

      const before = readFileSync(npmrcPath, 'utf-8')
      await manager.saveConfig({})
      assertEq(readFileSync(npmrcPath, 'utf-8'), before, '.npmrc 内容幂等（重复保存不抖动）')
      return '启动写 .npmrc（cache 应用内 + 镜像 registry）；关镜像会切官方源；重复保存幂等'
    } finally {
      if (prev === undefined) delete process.env.CLAW_DATA_DIR
      else process.env.CLAW_DATA_DIR = prev
    }
  })

  // ── G33-G35：per-call 超时覆盖 + 整体上限（W1 新增；默认行为必须零变化） ──
  await r.check('G33', 'per-call 覆盖生效：idleTimeoutMs=60 + chunk 间隔 200ms → idle-timeout', async () => {
    fake.state.mode = 'normal'
    fake.state.chunkCount = 3
    fake.state.chunkDelayMs = 200
    const client = makeClientNoTrack(baseUrl, {
      timers: { streamIdleTimeoutMs: 10_000, requestTimeoutMs: 10_000 }
    })
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '慢流' }],
      stream: true,
      idleTimeoutMs: 60
    })
    const err = await handle.result.then(() => null, (e) => e)
    assert(err, 'per-call 空闲超时应触发失败')
    assertEq(err.code, 'OPENCLAW_TIMEOUT', '超时错误码保持既有码（不新增）')
    assertEq(err.details?.reason, 'idle-timeout', 'reason 为 idle-timeout')
    return 'idle 覆盖生效'
  })

  await r.check('G34', 'per-call 整体上限：流一直在出字（idle 不触发）但超过 totalTimeoutMs → total-timeout', async () => {
    fake.state.mode = 'normal'
    fake.state.chunkCount = 400
    fake.state.chunkDelayMs = 10
    const client = makeClientNoTrack(baseUrl, {
      timers: { streamIdleTimeoutMs: 5_000, requestTimeoutMs: 5_000 }
    })
    const handle = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '一直出字' }],
      stream: true,
      idleTimeoutMs: 1_000,
      totalTimeoutMs: 120
    })
    const err = await handle.result.then(() => null, (e) => e)
    assert(err, '整体上限应触发失败')
    assertEq(err.code, 'OPENCLAW_TIMEOUT', '超时错误码保持既有码')
    assertEq(err.details?.reason, 'total-timeout', 'reason 必须是 total-timeout（与「不出字」区分）')
    return 'total 生效'
  })

  await r.check('G35', '兼容：不传 per-call 沿用默认 idle；totalTimeoutMs=0 视为不启用（不是立即超时）', async () => {
    // ① 默认 idle=60 生效
    fake.state.mode = 'normal'
    fake.state.chunkCount = 3
    fake.state.chunkDelayMs = 200
    const slow = makeClientNoTrack(baseUrl, {
      timers: { streamIdleTimeoutMs: 60, requestTimeoutMs: 10_000 }
    })
    const h1 = slow.createChatStream({ conversationKey: 'conv:work:qa', messages: [{ role: 'user', content: '默认' }], stream: true })
    const e1 = await h1.result.then(() => null, (e) => e)
    assert(e1, '不传 per-call 时应按默认 idle 超时')
    assertEq(
      e1.details?.reason,
      'idle-timeout',
      '默认仍是 idle-timeout（行为零变化）；实际=' +
        JSON.stringify({ code: e1?.code, details: e1?.details, name: e1?.name, message: e1?.message })
    )

    // ② totalTimeoutMs=0 → 非法值回落 = 不启用整体上限；正常流应跑完
    fake.state.chunkDelayMs = 20
    fake.state.chunkCount = 3
    const client = makeClientNoTrack(baseUrl, {
      timers: { streamIdleTimeoutMs: 2_000, requestTimeoutMs: 2_000 }
    })
    const h2 = client.createChatStream({
      conversationKey: 'conv:work:qa',
      messages: [{ role: 'user', content: '正常' }],
      stream: true,
      totalTimeoutMs: 0
    })
    const ok = await h2.result
    assertEq(ok.aborted, false, '正常流不应被中止')
    assert(ok.text.includes('片'), '内容应完整收到')
    return '默认与关闭语义都正确'
  })

  await r.check('G36', '多 agent 配置：通用模型名必须解析成 openclaw/<agent>（否则网关 400 no explicit owner）', async () => {
    // 2026-11-29 真机实测：openclaw / openclaw/default → HTTP 400；openclaw/main → 200
    const resolve = gw.resolveGatewayTextModel
    assert(typeof resolve === 'function', '要导出 resolveGatewayTextModel（可测纯函数）')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['main', 'feiyu'], systemAgentId: 'main' }), 'openclaw/main', '多 agent → openclaw/main')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['feiyu', 'main'], systemAgentId: null }), 'openclaw/main', '没配 systemAgent 时 main 优先')
    // 审查 P1#1：网关认可 Main / feiyu_2 / 2agent 这些形状（config validate 全部 valid），
    // 宿主必须按同一归一化口径（小写、非 [a-z0-9_-] → '-'），不能用更严的正则把它们过滤掉
    assertEq(resolve({ configured: 'openclaw', agentIds: ['Main', 'feiyu_2'], systemAgentId: null }), 'openclaw/main', '大写下划线 id 归一化后参与归属')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['2agent', 'work'], systemAgentId: null }), 'openclaw/2agent', '数字开头也是合法 agent')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['A B', 'feiyu'], systemAgentId: null }), 'openclaw/a-b', '空格归一化成 -')
    const longId = 'x'.repeat(40)
    assertEq(resolve({ configured: 'openclaw', agentIds: [longId, 'feiyu'], systemAgentId: null }), 'openclaw/' + longId, '40 字符长 id 也合法')
    // main 优先于 systemAgent：内容/工作应跑在主 agent，而不是角色 agent feiyu
    assertEq(resolve({ configured: 'openclaw', agentIds: ['feiyu', 'main'], systemAgentId: 'feiyu' }), 'openclaw/main', 'main 优先于 systemAgent（防内容跑到角色 agent）')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['feiyu'], systemAgentId: 'feiyu' }), 'openclaw', '单 agent 保持通用名（网关 auto-resolve 实测 200）')
    assertEq(resolve({ configured: 'openclaw', agentIds: [], systemAgentId: null }), 'openclaw', '没有 agent 时保持通用名')
    assertEq(resolve({ configured: 'openclaw/feiyu', agentIds: ['main', 'feiyu'], systemAgentId: 'main' }), 'openclaw/feiyu', '显式指定 agent 时尊重配置')
    // 审查 P3#7：openclaw/default 是通用名别名（实测 400），必须按通用规则解析
    assertEq(resolve({ configured: 'openclaw/default', agentIds: ['main', 'feiyu'], systemAgentId: null }), 'openclaw/main', '/default 视为通用名')
    assertEq(resolve({ configured: 'openclaw', agentIds: ['///'], systemAgentId: null }), 'openclaw', '不可表示 id 跳过')
    return '多 agent 解析规则正确（含网关归一化口径）'
  })

  await r.check('G37', '读 agent 目录：从 openclaw.json 取 entries 与 systemAgent（只读、容错）', async () => {
    const agentConfigPath = bundleEntry('electron/main/character/agentConfig.ts', 'agent-config.mjs')
    const agentMod = await import(pathToFileURL(agentConfigPath).href)
    const dir = join(runDir, 'agent-config')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'openclaw.json')
    writeFileSync(file, JSON.stringify({
      agents: { defaults: { systemAgent: { agentId: 'main' } }, entries: { main: {}, feiyu: {} } }
    }))
    const parsed = agentMod.readAgentDirectory(file)
    assertEq(parsed.agentIds.sort().join(','), 'feiyu,main', '列出 entries 里的 agent')
    assertEq(parsed.systemAgentId, 'main', '读默认 systemAgent')

    // 审查 P1#1：归一化而不是「过滤掉」——A B / Main 都是网关认可的 id
    writeFileSync(file, JSON.stringify({
      agents: { defaults: { systemAgent: { agentId: 'A B' } }, entries: { 'A B': {}, Main: {}, '2agent': {}, feiyu_2: {} } }
    }))
    const normalized = agentMod.readAgentDirectory(file)
    assertEq(normalized.agentIds.sort().join(','), '2agent,a-b,feiyu_2,main', 'id 按网关口径归一化')
    assertEq(normalized.systemAgentId, 'a-b', 'systemAgent 同样归一化')

    // 非对象 entry 跳过（与网关 isRecord 一致）；不可表示的 id 跳过
    writeFileSync(file, JSON.stringify({
      agents: { entries: { main: {}, broken: null, text: 'x', bad: 1, '///': {} } }
    }))
    const pruned = agentMod.readAgentDirectory(file)
    assertEq(pruned.agentIds.join(','), 'main', '非对象/不可表示 entry 跳过')

    const missing = agentMod.readAgentDirectory(join(dir, 'nope.json'))
    assertEq(missing.agentIds.length, 0, '配置不存在按空目录（不抛）')
    return 'agent 目录读取正确（归一化 + 非对象跳过）'
  })
  await r.check('G38', '生产装配：resolveGatewayModelsFrom 读临时 openclaw.json 得到 openclaw/main（锁住 index 接线语义）', async () => {
    const modelsPath = bundleEntry('electron/main/gatewayModels.ts', 'gateway-models.mjs')
    const modelsMod = await import(pathToFileURL(modelsPath).href)
    const resolveModels = modelsMod.resolveGatewayModelsFrom
    assert(typeof resolveModels === 'function', '要导出 resolveGatewayModelsFrom（可注入路径）')

    const dir = join(runDir, 'gateway-models')
    mkdirSync(dir, { recursive: true })
    const configPath = join(dir, 'openclaw.json')
    writeFileSync(configPath, JSON.stringify({
      agents: { defaults: { systemAgent: { agentId: 'main' } }, entries: { main: {}, feiyu: {} } }
    }))
    const providers = [{ id: 'volc', configName: 'volcengine', model: 'doubao' }]
    const multi = resolveModels({ activeProvider: 'volc', providers, openClawConfigPath: configPath, presets: {} })
    assertEq(multi.text, 'openclaw/main', '多 agent 配置 → text 解析成 openclaw/main')
    assertEq(multi.multimodal, null, '预设未声明图片输入 → multimodal null')

    // 预设声明图片输入 → multimodal 与 text 同源（同一个 agent，不会把含图请求发到别的 agent）
    const withImage = resolveModels({
      activeProvider: 'volc',
      providers,
      openClawConfigPath: configPath,
      presets: { volcengine: { models: [{ id: 'doubao', input: ['text', 'image'] }] } }
    })
    assertEq(withImage.multimodal, 'openclaw/main', 'multimodal 与 text 同源')

    // 单 agent → 保持通用名（网关 auto-resolve）
    writeFileSync(configPath, JSON.stringify({ agents: { entries: { main: {} } } }))
    const single = resolveModels({ activeProvider: 'volc', providers, openClawConfigPath: configPath, presets: {} })
    assertEq(single.text, 'openclaw', '单 agent 保持通用名')

    // 配置不存在 → 空目录 → 通用名（不崩）
    const absent = resolveModels({ activeProvider: 'volc', providers, openClawConfigPath: join(dir, 'none.json'), presets: {} })
    assertEq(absent.text, 'openclaw', '配置不存在按空目录处理')
    return '生产装配行为正确（多 agent/单 agent/缺配置/多模态同源）'
  })

} catch (e) {
  console.error('验收脚本自身异常:', e)
} finally {
  for (const server of servers) {
    try {
      await server.close()
    } catch {
      /* 忽略 */
    }
  }
  for (const c of [...clients]) {
    try {
      if (typeof c.dispose === 'function') await c.dispose()
      else if (typeof c.cancel === 'function' && c.iterator) c.cancel()
    } catch {
      /* 忽略 */
    }
  }
  await sleep(300)
}

const result = r.toJSON({ bundle: gatewayPath, dataDir, nodePath, logSample: logs.slice(0, 20) })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-gateway.json'), result)
console.log('结果已写入 test/accept-result-gateway.json')

if (ok && !process.argv.includes('--keep-tmp')) {
  try {
    rmSync(runDir, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
}

process.exit(ok ? 0 : 1)
