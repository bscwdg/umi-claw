// test/plugin-http-dialog.accept.mjs —— B3：第三方 ctx.services.http / dialog 服务桥
//
// H1 manifest：permissions.http 域名校验 + services allowlist 允许 http/dialog；
// H2 broker：http 域名 allowlist（精确/通配/裸域）、network 兼容、未授权拒绝、审计落盘；
// H3 http 宿主代理：https-only、方法/头/体积/超时/不跟随重定向、响应头过滤、截断；
// H4 dialog 宿主代理：只 pickFile、参数裁剪、无注入时明确失败、返回值收窄；
// H5 接线静态锁：runtime 工厂 + index.ts 主进程 dialog + SDK public 类型 + SERVICE_NAMES；
// H6 权限求交：grant 只能来自 manifest 已申请权限（http 不能被 UI 扩权）。
//
// 用法：node test/plugin-http-dialog.accept.mjs

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  repoRoot,
  writeJson
} from './_lib.mjs'

const manifestMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/manifest.ts', 'http-manifest.mjs', { externals: ['electron'] })).href
)
const permsMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginPermissions.ts', 'http-perms.mjs', { externals: ['electron'] })).href
)
const httpMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginHttpService.ts', 'http-service.mjs', { externals: ['electron'] })).href
)
const dialogMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginDialogService.ts', 'http-dialog.mjs', { externals: ['electron'] })).href
)

const { parsePluginPermissions } = manifestMod
const { createPermissionStore, createPermissionBroker, createPermissionAudit, intersectPermissions, applyPermissionUpdate } = permsMod
const {
  createPluginHttpService,
  parsePluginHttpUrl,
  sanitizePluginHttpRequestHeaders,
  sanitizePluginHttpResponseHeaders,
  PLUGIN_HTTP_MAX_REQUEST_BYTES
} = httpMod
const { createPluginDialogService, sanitizePickFileOptions } = dialogMod
const { createPluginServiceBridge } = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginServiceBridge.ts', 'http-bridge.mjs', { externals: ['electron'] })).href
)

const r = new Recorder('plugin-http-dialog')
const tmpDir = join(repoRoot, 'test', '.tmp', `http-dialog-${process.pid}`)
mkdirSync(tmpDir, { recursive: true })
const grantFile = join(tmpDir, 'plugin-permissions.json')
const auditFile = join(tmpDir, 'plugin-audit.log')

function makeBroker(pluginId, permissions) {
  const store = createPermissionStore(grantFile)
  store.grant(pluginId, permissions)
  const audit = createPermissionAudit(auditFile)
  const broker = createPermissionBroker({
    store,
    audit,
    rootsFor: () => ({ pluginDir: join(tmpDir, 'pkg'), dataDir: join(tmpDir, 'data') })
  })
  return { store, broker }
}

await r.check('H1', 'manifest：permissions.http 域名校验 + services 允许 http/dialog', () => {
  const ok = parsePluginPermissions(
    {
      http: ['api.example.com', '*.foo.com', 'cdn.foo.com:8443'],
      services: ['http', 'dialog', 'kv']
    },
    'demo'
  )
  assertEq(ok.ok, true, '合法 http/services 权限通过')
  assertDeepEq(ok.value?.http, ['api.example.com', '*.foo.com', 'cdn.foo.com:8443'], 'http 域名小写保留')
  assertDeepEq(ok.value?.services, ['http', 'dialog', 'kv'], 'services 保留')

  for (const bad of ['https://api.example.com', 'api example.com', '../api', 'api\nexample.com', 'localhost:8080', '127.0.0.1', '169.254.169.254', '*.com', '*.local', '[::1]', '2130706433']) {
    const res = parsePluginPermissions({ http: [bad] }, 'demo')
    assertEq(res.ok, false, `非法 http 域名拒绝：${JSON.stringify(bad)}`)
  }
  const unknownService = parsePluginPermissions({ services: ['consent'] }, 'demo')
  assertEq(unknownService.ok, false, '内部服务不对第三方开放')
  const unknownKey = parsePluginPermissions({ http2: ['a.com'] }, 'demo')
  assertEq(unknownKey.ok, false, '未知权限键 fail-closed')
  const disabled = parsePluginPermissions({ services: ['http'] }, 'demo')
  assertEq(disabled.value?.http, undefined, '未申请 http 时无 http 列表')
  return 'manifest 权限 ✓'
})

await r.check('H2', 'broker：http 精确/通配/裸域、network 兼容、未授权拒绝、审计落盘', () => {
  const { broker } = makeBroker('demo', {
    http: ['api.example.com', '*.foo.com'],
    network: ['legacy.example.net'],
    services: ['http', 'dialog']
  })
  assertEq(broker.check('demo', { type: 'http', host: 'api.example.com' }).allowed, true, '精确域名放行')
  assertEq(broker.check('demo', { type: 'http', host: 'cdn.foo.com' }).allowed, true, '通配子域放行')
  assertEq(broker.check('demo', { type: 'http', host: 'foo.com' }).allowed, false, '*.foo.com 不匹配裸域')
  assertEq(broker.check('demo', { type: 'http', host: 'evil.com' }).allowed, false, '未授权拒绝')
  assertEq(broker.check('demo', { type: 'http', host: 'legacy.example.net' }).allowed, false, '有 http 列表时不再回退 network')
  assertEq(broker.check('demo', { type: 'service', name: 'http' }).allowed, true, 'http 服务授权')
  assertEq(broker.check('demo', { type: 'service', name: 'dialog' }).allowed, true, 'dialog 服务授权')
  assertEq(broker.check('demo', { type: 'service', name: 'secrets' }).allowed, false, '未申请服务拒绝')
  assertEq(broker.check('other', { type: 'http', host: 'api.example.com' }).allowed, false, '未授权插件默认拒绝')

  const { broker: legacyBroker } = makeBroker('legacy', { network: ['legacy.example.net'], services: ['http'] })
  assertEq(legacyBroker.check('legacy', { type: 'http', host: 'legacy.example.net' }).allowed, false, '无显式 http 时 network 不回退（fail-closed）')

  const audit = readFileSync(auditFile, 'utf8')
  assert(audit.includes('"action":"http"'), '审计记录 http action')
  assert(audit.includes('api.example.com'), '审计记录目标域名')
  assert(!audit.includes('sk-'), '审计不落密钥')
  return 'broker ✓'
})

await r.check('H3', 'http 宿主代理：https-only/方法/头/体积/超时/不跟随重定向/截断', async () => {
  const { broker } = makeBroker('demo', { http: ['api.example.com', '*.foo.com'], services: ['http'] })
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return new Response('hello', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'set-cookie': 'secret=1', location: 'https://evil.com/' }
    })
  }
  const service = createPluginHttpService({
    pluginId: 'demo',
    check: (action) => broker.check('demo', action),
    fetchImpl: fakeFetch
  })
  const result = await service.fetch({
    url: 'https://api.example.com/path?q=1',
    method: 'post',
    headers: { 'content-type': 'application/json', cookie: 'secret=1', host: 'evil', 'x-trace': 'abc' },
    body: '{"a":1}'
  })
  assertEq(result.status, 200, '状态码透出')
  assertEq(result.body, 'hello', '响应体透出')
  assertEq(result.headers['content-type'], 'text/plain', 'content-type 保留')
  assertEq(result.headers['set-cookie'], undefined, 'set-cookie 过滤')
  assertEq(result.headers.location, undefined, 'location 过滤（重定向目标不泄漏）')
  assertEq(calls.length, 1, '只发一次请求（不跟随重定向）')
  assertEq(calls[0].init.redirect, 'manual', 'redirect=manual')
  assertEq(calls[0].init.headers['content-type'], 'application/json', 'content-type 保留')
  assertEq(calls[0].init.headers.cookie, undefined, 'cookie 过滤')
  assertEq(calls[0].init.headers.host, undefined, 'host 过滤')
  assertEq(calls[0].init.headers['x-trace'], 'abc', '普通头保留')
  assertEq(calls[0].init.method, 'POST', '方法大写')
  assertEq(calls[0].init.body, '{"a":1}', '请求 body 转发')
  const manyHeaders = {}
  for (let i = 0; i < 40; i += 1) manyHeaders['x-h-' + i] = 'v'
  let tooMany = null
  try {
    sanitizePluginHttpRequestHeaders(manyHeaders)
  } catch (error) {
    tooMany = error
  }
  assertEq(tooMany?.code, 'PLUGIN_OPERATION_FAILED', '请求头数量超限拒绝')
  const longHeader = sanitizePluginHttpRequestHeaders({ 'x-long': 'x'.repeat(5000) })
  assertEq(longHeader['x-long'], undefined, '超长头值丢弃')

  const deniedPort = await service.fetch({ url: 'https://api.example.com:8443/x' }).then(() => null, (e) => e)
  assertEq(deniedPort?.code, 'PLUGIN_PERMISSION_DENIED', '同域非默认端口默认拒绝（allowlist 未写端口）')
  const deniedHost = await service.fetch({ url: 'https://evil.com/x' }).then(() => null, (e) => e)
  assertEq(deniedHost?.code, 'PLUGIN_PERMISSION_DENIED', '未授权域名拒绝')
  const insecure = await service.fetch({ url: 'http://api.example.com/x' }).then(() => null, (e) => e)
  assertEq(insecure?.code, 'PLUGIN_PERMISSION_DENIED', 'http 拒绝')
  const creds = await service.fetch({ url: 'https://u:p@api.example.com/x' }).then(() => null, (e) => e)
  assertEq(creds?.code, 'PLUGIN_PERMISSION_DENIED', 'URL 内凭据拒绝')
  const trace = await service.fetch({ url: 'https://api.example.com/x', method: 'TRACE' }).then(() => null, (e) => e)
  assertEq(trace?.code, 'PLUGIN_OPERATION_FAILED', 'TRACE 拒绝')
  const getBody = await service.fetch({ url: 'https://api.example.com/x', body: 'x' }).then(() => null, (e) => e)
  assertEq(getBody?.code, 'PLUGIN_OPERATION_FAILED', 'GET 带 body 拒绝')
  const bigBody = await service.fetch({
    url: 'https://api.example.com/x',
    method: 'POST',
    body: 'x'.repeat(PLUGIN_HTTP_MAX_REQUEST_BYTES + 1)
  }).then(() => null, (e) => e)
  assertEq(bigBody?.code, 'PLUGIN_OPERATION_FAILED', '超限 body 拒绝')

  // 302 不跟随：把 3xx 原样返回，且不给 location
  const redirectCalls = []
  const redirectService = createPluginHttpService({
    pluginId: 'demo',
    check: (action) => broker.check('demo', action),
    fetchImpl: async (url, init) => {
      redirectCalls.push({ url, init })
      return new Response('', { status: 302, headers: { location: 'https://evil.com/' } })
    }
  })
  const redirect = await redirectService.fetch({ url: 'https://api.example.com/go' })
  assertEq(redirect.status, 302, '302 原样返回')
  assertEq(redirect.headers.location, undefined, '302 不返回 location')
  assertEq(redirectCalls.length, 1, '302 不二次请求')

  // 响应截断：>1MB 只读 1MB（用 2MB 响应验证）
  const hugeService = createPluginHttpService({
    pluginId: 'demo',
    check: (action) => broker.check('demo', action),
    fetchImpl: async () => new Response('x'.repeat(2 * 1024 * 1024), { status: 200 })
  })
  const huge = await hugeService.fetch({ url: 'https://api.example.com/huge' })
  assertEq(huge.body.length, 1024 * 1024, '响应体截断到 1MB')

  // 超时：AbortController 生效
  const timeoutService = createPluginHttpService({
    pluginId: 'demo',
    check: (action) => broker.check('demo', action),
    timeoutMs: 20,
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response('late', { status: 200 })), 500)
        init?.signal?.addEventListener?.('abort', () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
  })
  const timeout = await timeoutService.fetch({ url: 'https://api.example.com/slow' }).then(() => null, (e) => e)
  assertEq(timeout?.code, 'PLUGIN_OPERATION_FAILED', '超时映射 OPERATION_FAILED')
  return 'http 代理 ✓'
})

await r.check('H4', 'dialog 代理：只 pickFile、参数裁剪、无注入明确失败、返回值收窄', async () => {
  let received = null
  const service = createPluginDialogService({
    pluginId: 'demo',
    pickFile: async (options) => {
      received = options
      return { canceled: false, filePaths: ['C:/a.png', 'C:/b.png', 123, null] }
    }
  })
  const result = await service.pickFile({
    title: 'x'.repeat(500),
    filters: [
      { name: 'Images', extensions: ['.png', 'jpg', 'bad ext!', 123] },
      { name: 'Empty', extensions: [] }
    ]
  })
  assertEq(received.title.length, 120, '标题截断 120')
  assertEq(received.filters.length, 1, '空扩展名过滤器被丢弃')
  assertEq(received.filters[0].name, 'Images', '过滤器名保留')
  assertDeepEq(received.filters[0].extensions, ['png', 'jpg', 'badext'], '扩展名去点/清洗')
  const capped = sanitizePickFileOptions({
    filters: Array.from({ length: 20 }, (_, i) => ({ name: 'n' + i, extensions: ['.png'] })),
    title: 't'
  })
  assertEq(capped.filters.length, 8, 'filters 上限 8')
  const manyExt = sanitizePickFileOptions({
    filters: [{ name: 'x', extensions: Array.from({ length: 30 }, (_, i) => 'e' + i) }]
  })
  assertEq(manyExt.filters[0].extensions.length, 16, 'extensions 上限 16')
  assertEq(result.canceled, false, 'canceled 透出')
  assertDeepEq(result.filePaths, ['C:/a.png', 'C:/b.png'], '非字符串路径过滤')

  const canceled = createPluginDialogService({
    pluginId: 'demo',
    pickFile: async () => ({ canceled: true, filePaths: [] })
  })
  assertEq((await canceled.pickFile()).canceled, true, '取消透出')

  const manyPaths = await createPluginDialogService({
    pluginId: 'demo',
    pickFile: async () => ({ canceled: false, filePaths: Array.from({ length: 40 }, (_, i) => 'C:/p' + i) })
  }).pickFile()
  assertEq(manyPaths.filePaths.length, 32, '返回路径上限 32')

  const noPicker = createPluginDialogService({ pluginId: 'demo' })
  const failed = await noPicker.pickFile().then(() => null, (e) => e)
  assertEq(failed?.code, 'PLUGIN_OPERATION_FAILED', '无 pickFile 注入明确失败')

  const sanitized = sanitizePickFileOptions(null)
  assertDeepEq(sanitized, {}, 'null 参数安全')
  return 'dialog 代理 ✓'
})

await r.check('H5', '接线静态锁：runtime 工厂 + index 主进程 dialog + SDK public 类型 + SERVICE_NAMES', () => {
  const runtime = readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8')
  assert(/createPluginHttpService\(/.test(runtime), 'runtime 使用 http 代理模块')
  assert(/createPluginDialogService\(/.test(runtime), 'runtime 使用 dialog 代理模块')
  assert(/http: \(info\) =>/.test(runtime), 'http 工厂按插件 id')
  assert(/dialog: \(info\) =>/.test(runtime), 'dialog 工厂按插件 id')
  assert(/pickFile: deps\.pickFile/.test(runtime), 'dialog 注入主进程 pickFile')
  assert(/check: \(action\) => permissionBroker!\.check\(info\.id, action\)/.test(runtime), 'http 工厂必须接权限 broker（不能恒允许）')
  assert(/applyPermissionUpdate\(permissionStore, record\.id, existingGrant\.permissions, record\.permissions/.test(runtime), '启动前按新 manifest 收窄 grant')
  assert(!/BrowserWindow|ipcMain\.handle/.test(runtime.slice(runtime.indexOf('dialog: (info)'), runtime.indexOf('dialog: (info)') + 600)), 'dialog 工厂不碰窗口/裸 IPC')
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(/pickFile: \(options\) => pickPluginFile\(dialog/.test(index), 'index 注入 pickFile 薄包装')
  assert(/from '\.\/startup\/pluginDialogs'/.test(index), 'index 引入 pluginDialogs')
  const dialogs = readFileSync(join(repoRoot, 'electron/main/startup/pluginDialogs.ts'), 'utf8')
  assert(
    /export async function pickPluginFile[\s\S]{0,500}showOpenDialog\(/.test(dialogs),
    'pickPluginFile 内部确实调 dialog.showOpenDialog'
  )
  const sdk = readFileSync(join(repoRoot, 'plugin-sdk/src/public.ts'), 'utf8')
  assert(/interface PluginHttpApi/.test(sdk) && /interface PluginDialogApi/.test(sdk), 'SDK public 有 http/dialog 类型')
  assert(/http\?: PluginHttpApi/.test(sdk) && /dialog\?: PluginDialogApi/.test(sdk), 'ctx.services 暴露 http/dialog')
  const kernelServices = readFileSync(join(repoRoot, 'electron/main/kernel/services.ts'), 'utf8')
  const namesBlock = kernelServices.slice(kernelServices.indexOf('SERVICE_NAMES = ['), kernelServices.indexOf('] as const', kernelServices.indexOf('SERVICE_NAMES = [')))
  assert(/'http'/.test(namesBlock), 'SERVICE_NAMES 含 http')
  assert(/'dialog'/.test(namesBlock), 'SERVICE_NAMES 含 dialog')
  const manifest = readFileSync(join(repoRoot, 'electron/main/kernel/serviceAllowlist.ts'), 'utf8')
  assert(/['"]http['"]/.test(manifest) && /['"]dialog['"]/.test(manifest), 'PUBLIC_SERVICE_NAMES 含 http/dialog')
  const docs = readFileSync(join(repoRoot, 'doc/PLUGIN-API.md'), 'utf8')
  assert(docs.includes('http?'), 'PLUGIN-API 权限结构含 http')
  assert(docs.includes('db/openclaw/notifications/kv/secrets/voice/http/dialog'), 'PLUGIN-API §2.2 services allowlist 精确更新')
  assert(!docs.includes('http/dialog 由 C6 实现后追加'), '旧 C6 追加口径已删除')
  const kernelIndex = readFileSync(join(repoRoot, 'electron/main/kernel/index.ts'), 'utf8')
  assert(/type PluginHttpApi/.test(kernelIndex) && /type PluginDialogApi/.test(kernelIndex), 'kernel index 导出 http/dialog 类型')
  return '接线静态锁 ✓'
})

await r.check('H7', '服务桥端到端：http/dialog 经 bridge 调宿主且未授权被拒', async () => {
  const { broker } = makeBroker('demo', { http: ['api.example.com'], services: ['http', 'dialog'] })
  const httpService = createPluginHttpService({
    pluginId: 'demo',
    check: (action) => broker.check('demo', action),
    fetchImpl: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
  })
  const dialogService = createPluginDialogService({
    pluginId: 'demo',
    pickFile: async () => ({ canceled: false, filePaths: ['C:/picked.png'] })
  })
  const bridge = createPluginServiceBridge({
    broker,
    resolveService: (pluginId, name) => {
      if (pluginId !== 'demo') return undefined
      if (name === 'http') return httpService
      if (name === 'dialog') return dialogService
      return undefined
    }
  })
  const fetched = await bridge.call('demo', 'http', 'fetch', [{ url: 'https://api.example.com/x' }])
  assertEq(fetched.status, 200, 'http.fetch 经 bridge 成功')
  assertEq(fetched.body, 'ok', '响应体跨 RPC 保留')
  const picked = await bridge.call('demo', 'dialog', 'pickFile', [{ title: 'pick' }])
  assertDeepEq(picked.filePaths, ['C:/picked.png'], 'dialog.pickFile 经 bridge 成功')

  const deniedBridge = createPluginServiceBridge({
    broker: makeBroker('denied', { services: ['kv'] }).broker,
    resolveService: () => httpService
  })
  const denied = await deniedBridge.call('denied', 'http', 'fetch', [{ url: 'https://api.example.com/x' }]).then(() => null, (e) => e)
  assertEq(denied?.code, 'PLUGIN_PERMISSION_DENIED', '未授权服务被 bridge 拒绝')

  const proto = await bridge.call('demo', 'dialog', '__proto__', []).then(() => null, (e) => e)
  assertEq(proto?.code, 'NOT_FOUND', '危险方法被拒')
  return '服务桥端到端 ✓'
})

await r.check('H6', '权限求交：grant 只能来自 manifest 已申请权限，http 不能被 UI 扩权', () => {
  const { store } = makeBroker('demo', { http: ['api.example.com'], services: ['http'] })
  const grant = store.get('demo')
  assertDeepEq(grant?.permissions.http, ['api.example.com'], 'grant 保存 http')
  // 安装器/权限 UI 的 grant 入参应来自 manifest；这里断言 store 不做隐式扩权
  assertEq(grant?.permissions.network, undefined, '未申请 network 不会被写入')
  const bad = parsePluginPermissions({ http: ['*.'] }, 'demo')
  assertEq(bad.ok, false, '坏通配拒绝')
  const merged = intersectPermissions(
    { http: ['api.example.com', 'old.example.com'], services: ['http', 'dialog'] },
    { http: ['api.example.com', 'new.example.com'], services: ['http'] }
  )
  assertDeepEq(merged.http, ['api.example.com'], '升级求交：旧/新 http 交集')
  assertDeepEq(merged.services, ['http'], '升级求交：旧/新 services 交集')
  // 真实更新入口：移除的 http 域名必须从 grant 消失（P1 回归）
  const file2 = join(tmpDir, 'grant-update.json')
  const store2 = createPermissionStore(file2)
  store2.grant('demo', { http: ['a.example.com'], services: ['http'] })
  applyPermissionUpdate(store2, 'demo', store2.get('demo').permissions, {
    http: ['b.example.com'],
    services: ['http']
  })
  assertDeepEq(store2.get('demo')?.permissions.http ?? [], [], 'grant 收窄：移除的 a 不再保留')
  assertDeepEq(store2.get('demo')?.permissions.services, ['http'], 'grant 收窄：services 保留交集')
  return '权限求交 ✓'
})

await r.check('H8', 'UI 权限文案/差异：http 域名新增触发重新确认，服务文案存在', () => {
  const text = readFileSync(join(repoRoot, 'electron/main/services/pluginPermissionText.ts'), 'utf8')
  assert(/key: 'http'/.test(text), 'PermissionItem 含 http')
  assert(/经宿主代理访问网站/.test(text), 'http 人话映射')
  assert(/http: '经宿主代理访问/.test(text), 'http 服务文案')
  assert(/dimension\('http'/.test(text), 'diffPermissions 含 http 维度')
  return '权限文案 ✓'
})

rmSync(tmpDir, { recursive: true, force: true })
const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-http-dialog.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
