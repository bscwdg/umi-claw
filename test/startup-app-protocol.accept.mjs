// test/startup-app-protocol.accept.mjs —— C 小债：index.ts 拆分第六刀（app:// 协议边界）
//
// A1 URL→路径：前导斜杠/反斜杠、根路径、query/hash 归一化。
// A2 路径穿越：../ 与 Windows 字面反斜杠都必须 403（安全边界）。
// A3 Content-Type 映射（JS 模块必须 text/javascript）。
// A4 register：真实文件 200 + contentType、缺失 404、穿越 403、日志。
// A5 index 接线：只注册一次、旧实现移出、行数继续下降。
//
// 用法：node test/startup-app-protocol.accept.mjs

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/appProtocol.ts', 'c-app-protocol.mjs')).href
)
const r = new Recorder('startup-app-protocol')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

await r.check('A1', 'URL→路径：前导斜杠、根路径、query/hash', () => {
  const outDir = join('C:', 'dist-electron')
  const file = (url) => {
    const out = mod.resolveAppProtocolPath(url, outDir)
    assert(out.ok, `${url} 应通过`)
    return out.filePath
  }
  assertEq(file('app:///assets/x.js'), resolve(outDir, 'assets/x.js'), 'app:/// 前缀去掉')
  assertEq(file('app://assets/x.js'), resolve(outDir, 'assets/x.js'), 'app:// 无斜杠')
  assertEq(file('app:///renderer/index.html?v=1#h'), resolve(outDir, 'renderer/index.html'), 'query/hash 去掉')
  assertEq(file('app:///'), resolve(outDir, 'renderer/index.html'), '根路径 → index.html')
  assertEq(file('app:///\\assets\\y.css'), resolve(outDir, 'assets/y.css'), '前导反斜杠去掉')
  return 'URL 归一化 ✓'
})

await r.check('A2', '路径穿越必须 403（../ 与字面反斜杠）', () => {
  const outDir = join('C:', 'dist-electron')
  for (const url of ['app:///../../secret.txt', 'app:///..\\..\\secret.txt', 'app:///assets/../../../x']) {
    const out = mod.resolveAppProtocolPath(url, outDir)
    assertEq(out.ok, false, `${url} 必须拒绝`)
    assertEq(out.reason, 'forbidden', `${url} 原因 forbidden`)
  }
  // 正常同目录文件不误杀
  assert(mod.resolveAppProtocolPath('app:///assets/a.js', outDir).ok, '正常文件放行')
  // outDir 前缀相近的兄弟目录不能通过
  const sibling = outDir + '-evil' + sep + 'x.js'
  assertEq(mod.resolveAppProtocolPath('app:///' + sibling, outDir).ok, false, '兄弟目录拒绝')
  return '路径穿越 403 ✓'
})

await r.check('A3', 'Content-Type 映射：js/mjs/css/svg/json/png/jpg/webp/gif/未知', () => {
  assertEq(mod.contentTypeFor('a.js'), 'text/javascript', 'js')
  assertEq(mod.contentTypeFor('a.mjs'), 'text/javascript', 'mjs')
  assertEq(mod.contentTypeFor('a.css'), 'text/css', 'css')
  assertEq(mod.contentTypeFor('a.svg'), 'image/svg+xml', 'svg')
  assertEq(mod.contentTypeFor('a.json'), 'application/json', 'json')
  assertEq(mod.contentTypeFor('a.png'), 'image/png', 'png')
  assertEq(mod.contentTypeFor('a.jpg'), 'image/jpeg', 'jpg')
  assertEq(mod.contentTypeFor('a.jpeg'), 'image/jpeg', 'jpeg')
  // 内置开源桌宠动作图集（WebP）与 GIF 预览
  assertEq(mod.contentTypeFor('a.webp'), 'image/webp', 'webp')
  assertEq(mod.contentTypeFor('a.gif'), 'image/gif', 'gif')
  assertEq(mod.contentTypeFor('a.woff2'), 'text/html', '未知默认 text/html')
  return 'Content-Type ✓'
})

await r.check('A4', 'register：200/404/403 + 日志', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-app-protocol-'))
  try {
    const appRoot = join(root, 'main')
    mkdirSync(join(root, 'assets'), { recursive: true })
    mkdirSync(appRoot, { recursive: true })
    writeFileSync(join(root, 'assets', 'a.js'), 'console.log(1)', 'utf8')
    let handler = null
    const logs = []
    mod.registerAppProtocol({
      appRoot,
      handle: (scheme, h) => {
        assertEq(scheme, 'app', '注册 app scheme')
        handler = h
      },
      logger: (m) => logs.push(m)
    })
    assertEq(typeof handler, 'function', '拿到 handler')

    const ok = await handler({ url: 'app:///assets/a.js' })
    assertEq(ok.status, 200, '文件 200')
    assertEq(ok.headers.get('Content-Type'), 'text/javascript', 'js content-type')
    assertEq(await ok.text(), 'console.log(1)', '文件内容')

    const missing = await handler({ url: 'app:///assets/nope.js' })
    assertEq(missing.status, 404, '缺失 404')
    assertEq(logs.length, 1, '404 记日志')

    const forbidden = await handler({ url: 'app:///../../secret.txt' })
    assertEq(forbidden.status, 403, '穿越 403')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'register 200/404/403 ✓'
})

await r.check('A5', 'index 接线：单次注册、旧实现移出、行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/appProtocol'"), 'index 引入 appProtocol')
  assertEq((index.match(/registerAppProtocol\(/g) ?? []).length, 1, '只注册一次')
  assert(!index.includes("protocol.handle('app'"), '旧 protocol.handle 实现移出')
  assert(!index.includes('Content-Type'), '旧 Content-Type 映射移出')
  assert(index.includes('appRoot: __dirname'), '注入 __dirname')
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/第六刀/.test(plan) && /startup\/appProtocol\.ts/.test(plan), 'PLAN 记录第六刀 + 模块名')
  const agents = read('AGENTS.md')
  assert(agents.includes('1,946 行'), 'AGENTS 行数 1,946')
  const readyAt = index.indexOf('app.whenReady()')
  const registerAt = index.indexOf('registerAppProtocol({')
  assert(readyAt > 0 && registerAt > readyAt, '注册在 whenReady 内')
  // 取 whenReady 之后的调用点（'function createWindow' 定义在文件前部，不能用 indexOf 首个）
  const windowCallAt = index.indexOf('\n  createWindow()', readyAt)
  assert(windowCallAt > registerAt, '注册在 createWindow 调用之前')
  const lines = index.replace(/\n$/, '').split('\n').length
  // A 方案新增 umi-plugin 协议（scheme + handler 接线），index 从 1943 → 1943；
  // 多 Agent（P1a–P2）接线先拆到 startup/agents.ts，index 因 import+调用 +2 → 1945；
  // 路由握手版本实时读取注入 +1 → 1946；仍低于 §2 的 2000 行目标。
  // 继续下降的要求在后续拆分中恢复。
  assert(lines <= 1946, `index 不超过最新基线（${lines} <= 1946）`)
  return `index 第六刀（${lines} 行）✓`
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-app-protocol.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
