// test/plugin-ui-sandbox.accept.mjs —— C7：第三方 UI iframe/sandbox 可行性 spike
//
// 结论（缩小）：第三方 UI 只走 sandboxed iframe + postMessage 能力桥；本套件锁住 **spike 原型**
// 的安全边界，并明确登记未做/正式接线必做项（自导航拦截、OS 级隔离、方法授权由宿主 broker、
// 主题热更新、浏览器渲染性能）。
//
// S1 主题 token 白名单：只允许 --umi-* + 白名单字符；\75 rl()/url()/expression/javascript/注释/反斜杠全拒；
// S2 iframe 文档：CSP meta 必须在 head 内、完整指令集（script-src 仅 unsafe-inline、img-src data:、
//    connect/frame/base/form-action none）；
// S3 协议：来源 window + expectedOrigin、类型/方法 allowlist/payload 简单类型/体积/路由白名单、
//    invoke 回包、resize 夹紧、dispose 后迟到回包抑制、NaN 拒绝；
// S4 组件 AST：唯一 sandbox 属性 = allow-scripts（注释诱饵无效）、no-referrer、srcdoc、init 只在 ready 后发；
// S5 性能：10k 条协议解析基准（仅 Node 解析，不含浏览器渲染）；
// S6 决策记录：PLAN 结论按「已验证/未验证/正式接线必做」写清边界（无网络仅指文档内 fetch/XHR）。
//
// 用法：node test/plugin-ui-sandbox.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseTemplate } from '@vue/compiler-dom'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('src/renderer/pluginSandboxProtocol.ts', 'plugin-sandbox.mjs')).href
)
const {
  SANDBOX_PROTOCOL_VERSION,
  SANDBOX_MAX_PAYLOAD_BYTES,
  buildSandboxDocument,
  createSandboxHostBridge,
  isSerializableSandboxValue,
  sanitizeSandboxTheme
} = mod

const r = new Recorder('plugin-ui-sandbox')

function makeBridge(overrides = {}) {
  const sent = []
  const calls = { invoke: [], navigate: [], resize: [], ready: 0 }
  const frame = {}
  const bridge = createSandboxHostBridge({
    pluginId: 'demo',
    allowedMethods: ['save', 'load', 'boom'],
    getFrameWindow: () => frame,
    postMessage: (message) => sent.push(message),
    invoke: async (method, payload) => {
      calls.invoke.push({ method, payload })
      if (method === 'boom') throw new Error('boom')
      return { ok: true, method, payload }
    },
    allowedRoutes: ['/plugins/foo'],
    onNavigate: (path) => calls.navigate.push(path),
    onResize: (height) => calls.resize.push(height),
    onReady: () => {
      calls.ready += 1
    },
    ...overrides
  })
  return { bridge, frame, sent, calls }
}

const FRAME_PATH = 'src/views/components/PluginSandboxFrame.vue'
const readFrame = () => readFileSync(join(repoRoot, FRAME_PATH), 'utf8')

await r.check('S1', '主题白名单：仅 --umi-* + 安全字符；转义 url()/expression/注释/反斜杠全部拒绝', () => {
  const theme = sanitizeSandboxTheme({
    '--umi-bg': '#fff',
    '--umi-fg': 'rgb(1, 2, 3)',
    '--umi-radius': 'var(--radius-sm)',
    color: 'red',
    '--umi-bad': 'url(https://evil)',
    '--umi-bad2': 'javascript:alert(1)',
    '--umi-bad3': '</style><script>alert(1)</script>',
    '--umi-bad4': 'expression(alert(1))',
    '--umi-bad5': 'x; } body { display:none',
    '--umi-bad6': '\\75 rl(http://evil/x.png)',
    '--umi-bad7': 'red/*',
    '--umi-bad8': 'red\\',
    '--umi-long': 'a'.repeat(300),
    '--umi-num': 12
  })
  assertEq(theme['--umi-bg'], '#fff', '合法背景保留')
  assertEq(theme['--umi-fg'], 'rgb(1, 2, 3)', '合法前景保留')
  assertEq(theme['--umi-radius'], 'var(--radius-sm)', 'var() 白名单保留')
  assertEq(theme.color, undefined, '非 --umi-* 丢弃')
  for (const key of ['--umi-bad', '--umi-bad2', '--umi-bad3', '--umi-bad4', '--umi-bad5', '--umi-bad6', '--umi-bad7', '--umi-bad8', '--umi-long', '--umi-num']) {
    assertEq(theme[key], undefined, `危险/非法值丢弃：${key}`)
  }
  assertDeepEq(sanitizeSandboxTheme(null), {}, 'null 安全')
  assertDeepEq(sanitizeSandboxTheme(['--umi-bg']), {}, '数组安全')
  return '主题白名单 ✓'
})

await r.check('S2', 'iframe 文档 CSP：meta 在 head 内、指令集完整且值精确', () => {
  const doc = buildSandboxDocument('<p id="plugin">hello</p>', {
    '--umi-bg': '#111',
    '--umi-x': 'url(evil)'
  })
  const headEnd = doc.indexOf('</head>')
  const metaIdx = doc.indexOf('Content-Security-Policy')
  assert(metaIdx >= 0 && metaIdx < headEnd, 'CSP meta 必须在 </head> 之前（body 内会被浏览器忽略）')
  const cspMatch = doc.match(/content="([^"]+)"/)
  const csp = cspMatch?.[1] ?? ''
  const directives = csp.split(';').map((part) => part.trim())
  const get = (name) => directives.find((d) => d.startsWith(`${name} `)) ?? ''
  assertEq(get('default-src'), "default-src 'none'", 'default-src none')
  assertEq(get('script-src'), "script-src 'unsafe-inline'", 'script-src 仅 unsafe-inline（不得放行 https/eval）')
  assertEq(get('style-src'), "style-src 'unsafe-inline'", 'style-src 仅 unsafe-inline')
  assertEq(get('img-src'), 'img-src data:', 'img-src 仅 data:')
  assertEq(get('connect-src'), "connect-src 'none'", 'connect-src none')
  assertEq(get('frame-src'), "frame-src 'none'", 'frame-src none')
  assertEq(get('base-uri'), "base-uri 'none'", 'base-uri none')
  assertEq(get('form-action'), "form-action 'none'", 'form-action none')
  assert(!/@import|https:/.test(csp), 'CSP 不得含 https/import')
  assert(doc.includes('--umi-bg:#111'), '白名单主题注入')
  assert(!doc.includes('url(evil)'), '危险主题不进文档')
  assert(doc.includes('<p id="plugin">hello</p>'), '插件 HTML 放在 iframe 文档内')
  const frameSrc = readFrame()
  assert(!/v-html/.test(frameSrc), '宿主不使用 v-html 插插件 HTML')
  assert(/srcdoc/.test(frameSrc), '插件 HTML 走 iframe srcdoc')
  return '沙箱文档 CSP ✓'
})

await r.check('S3', 'postMessage 协议：来源/origin/方法 allowlist/类型/体积/路由/invoke 回包/dispose', async () => {
  const { bridge, frame, sent, calls } = makeBridge()
  const otherWindow = {}
  const msg = (data, source = frame, origin = 'null') => ({ source, data, origin })

  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }, otherWindow))
  assertEq(calls.ready, 0, '非本 iframe 来源忽略')
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }, frame, 'https://host'))
  assertEq(calls.ready, 0, '错误 origin 忽略')
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }))
  assertEq(calls.ready, 1, 'ready 通过来源校验')
  bridge.handle(msg({ protocol: 99, type: 'ready' }))
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'eval', code: 'x' }))
  assertEq(calls.ready, 1, '非法协议/类型不触发')

  // expectedOrigin 可配置；默认 'null'
  const custom = makeBridge({ expectedOrigin: 'https://sandbox.example' })
  custom.bridge.handle({ source: custom.frame, data: { protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }, origin: 'null' })
  assertEq(custom.calls.ready, 0, '自定义 expectedOrigin 下 null 被拒')
  custom.bridge.handle({ source: custom.frame, data: { protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }, origin: 'https://sandbox.example' })
  assertEq(custom.calls.ready, 1, '自定义 expectedOrigin 放行')

  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'navigate', path: '/plugins/foo' }))
  assertEq(calls.navigate[0], '/plugins/foo', '白名单路由放行')
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'navigate', path: '/config' }))
  assertEq(calls.navigate.length, 1, '非白名单路由被拒')
  assert(sent.some((m) => m.type === 'rejected' && m.reason === 'route-not-allowed'), '拒绝回包')

  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'resize', height: 999999 }))
  assertEq(calls.resize[0], 4096, 'resize 上限夹紧 4096')
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'resize', height: -5 }))
  assertEq(calls.resize[1], 0, 'resize 下限 0')
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'resize', height: Number.NaN }))
  assertEq(calls.resize.length, 2, 'NaN resize 不触达')

  // 方法 allowlist / 保留键 / 冒号方法一律拒绝
  for (const method of ['deleteEverything', '__proto__', 'constructor', 'fs:write']) {
    bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'invoke', id: 'm1', method, payload: {} }))
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(calls.invoke.length, 0, '非 allowlist 方法不触达宿主 invoke')
  assert(sent.filter((m) => m.id === 'm1' && m.error === 'method-not-allowed').length >= 1, '拒绝回包 method-not-allowed')

  // payload 类型：ArrayBuffer/Blob/Map/循环引用拒绝（不能靠 JSON.stringify 退化成 {}）
  assertEq(isSerializableSandboxValue(new ArrayBuffer(8)), false, 'ArrayBuffer 不可序列化')
  assertEq(isSerializableSandboxValue(new Map([[1, 2]])), false, 'Map 不可序列化')
  assertEq(isSerializableSandboxValue({ a: [1, 'x', null, true] }), true, '普通对象/数组允许')
  const circular = { a: 1 }
  circular.self = circular
  assertEq(isSerializableSandboxValue(circular), false, '循环引用拒绝')
  const huge = new ArrayBuffer(8 * 1024 * 1024)
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'invoke', id: 'big', method: 'save', payload: huge }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(calls.invoke.length, 0, '二进制大 payload 不触达')
  assert(sent.some((m) => m.id === 'big' && m.error === 'payload-too-large'), '大 payload 拒绝回包')

  // 正常 invoke：回包带 id/ok/data；失败回 ok:false（等待微任务）
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'invoke', id: 'a2', method: 'save', payload: { n: 1 } }))
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'invoke', id: 'a3', method: 'boom' }))
  assertEq(calls.invoke.length, 2, '正常 invoke 触达')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const okResult = sent.find((m) => m.type === 'invoke-result' && m.id === 'a2')
  assert(okResult && okResult.ok === true, 'invoke 成功回包 ok:true')
  assertEq(okResult?.data?.method, 'save', '回包带 data')
  const failResult = sent.find((m) => m.type === 'invoke-result' && m.id === 'a3')
  assert(failResult && failResult.ok === false, 'invoke 失败回包 ok:false')
  assertEq(failResult?.error, 'Error', '失败只回错误类型，不回 message')

  // dispose：之后的 handle 不处理、sendInit 不发送；**在途 invoke** 的迟到回包也要抑制
  const before = sent.length
  bridge.dispose()
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'ready' }))
  bridge.sendInit({ '--umi-bg': '#fff' })
  bridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'resize', height: 100 }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(sent.length, before, 'dispose 后不再发送任何消息')

  // 在途 invoke：handle 已开始 → dispose → resolve → 不得回包给新文档
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const lateSent = []
  const lateBridge = createSandboxHostBridge({
    pluginId: 'demo',
    allowedMethods: ['save'],
    getFrameWindow: () => frame,
    postMessage: (message) => lateSent.push(message),
    invoke: async () => await pending,
    allowedRoutes: [],
    expectedOrigin: 'null'
  })
  lateBridge.handle(msg({ protocol: SANDBOX_PROTOCOL_VERSION, type: 'invoke', id: 'late2', method: 'save', payload: {} }))
  lateBridge.dispose()
  release({ ok: true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(lateSent.length, 0, 'dispose 后在途 invoke 的迟到回包被抑制')
  return 'postMessage 协议 ✓'
})

await r.check('S4', '组件 AST：唯一 sandbox=allow-scripts、no-referrer、srcdoc、init 只在 ready 后发', () => {
  const src = readFrame()
  const template = src.match(/<template>([\s\S]*?)<\/template>/)?.[1] ?? ''
  assert(template, '能解析 SFC template')
  const ast = parseTemplate(template)
  const frames = []
  const walk = (node) => {
    if (!node) return
    if (node.type === 1 && node.tag === 'iframe') frames.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(ast)
  assertEq(frames.length, 1, '模板恰好一个 iframe')
  const props = frames[0].props
  const sandboxProps = props.filter((prop) => prop.type === 6 && prop.name === 'sandbox')
  assertEq(sandboxProps.length, 1, 'sandbox 属性唯一（注释诱饵不计）')
  assertEq(sandboxProps[0].value?.content, 'allow-scripts', 'sandbox 值只有 allow-scripts')
  const dynamicSandbox = props.filter((prop) => prop.type === 7 && prop.name === 'sandbox')
  assertEq(dynamicSandbox.length, 0, '不允许动态 sandbox 覆盖')
  const refPolicy = props.find((prop) => prop.name === 'referrerpolicy')
  assertEq(refPolicy?.value?.content, 'no-referrer', 'referrerpolicy=no-referrer')
  assert(props.some((prop) => prop.name === 'srcdoc' || prop.arg?.content === 'srcdoc'), 'srcdoc 绑定')
  assert(/xlink:href/.test(src) === false, '模板无 xlink 注入点')
  // 生命周期：init 只在 onReady 回调里发送；onLoad 重建 bridge；卸载 dispose
  assert(/onReady:\s*\(\)\s*=>\s*\{[\s\S]{0,400}sendInit\(/.test(src), 'init 只在 ready 后发送（自导航远程页收不到）')
  assert(/function onLoad\(\)[\s\S]{0,300}rebuildBridge\(\)/.test(src), '文档 load 后重建 bridge')
  assert(/onBeforeUnmount[\s\S]{0,300}bridge\?\.dispose\(\)/.test(src), '卸载 dispose')
  assert(!/sandbox="allow-scripts"`n/.test(src), '无字面 \\`n 属性污染')
  return '组件 AST ✓'
})

await r.check('S5', '性能假设：10k 条协议解析 < 1s（仅 Node 解析基准，不含浏览器渲染/内存）', () => {
  const { bridge, frame } = makeBridge()
  const started = Date.now()
  for (let i = 0; i < 10_000; i += 1) {
    bridge.handle({
      source: frame,
      data: { protocol: SANDBOX_PROTOCOL_VERSION, type: 'resize', height: i % 1000 },
      origin: 'null'
    })
  }
  const elapsed = Date.now() - started
  assert(elapsed < 1000, `10k 消息解析应 <1s（实测 ${elapsed}ms）`)
  return `10k 消息 ${elapsed}ms ✓`
})

await r.check('S6', '决策记录：PLAN 写清「已验证/未验证/正式接线必做」边界，禁止过度结论', () => {
  const plan = readFileSync(join(repoRoot, 'doc/PLAN-5.0-EXTENSIBILITY.md'), 'utf8')
  assert(plan.includes('C7 spike 结论'), 'PLAN 记录 C7 结论')
  assert(/缩小/.test(plan), '结论明确「缩小」范围')
  assert(/sandboxed iframe/.test(plan), '结论写 sandboxed iframe')
  assert(/自导航未阻断/.test(plan), '明确自导航未阻断（不能写「无网络」）')
  assert(!/iframe 内无网络（connect-src none）/.test(plan), '删除「iframe 内无网络」的过度结论')
  assert(/CSP/.test(plan) && /fetch\/XHR/.test(plan), 'CSP 边界写清（文档内 fetch/XHR 被阻断）')
  assert(/OS 级|进程\/CPU\/内存/.test(plan), '明确 iframe ≠ OS 级隔离')
  assert(/插槽/.test(plan) && /路由回退/.test(plan), '插槽/路由回退纳入未验证/后置')
  assert(/Node 基准|浏览器渲染/.test(plan), '性能仅协议解析基准')
  assert(/正式接线|正式版/.test(plan), '列出正式接线必做项')
  const pluginUi = readFileSync(join(repoRoot, 'src/renderer/pluginUi.ts'), 'utf8')
  assert(!/thirdPartyRoutes|registerThirdParty/.test(pluginUi), '未给第三方开路由注册 API')
  return '决策记录 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-ui-sandbox.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
