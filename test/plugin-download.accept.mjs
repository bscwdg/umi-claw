// test/plugin-download.accept.mjs —— C2 侧载 URL：下载/协议/上限/哈希
//
// D1 https 下载成功 + 落盘字节；D2 http 拒绝、localhost 显式放行；
// D3 content-length / 实际 body 超限拒绝；D4 HTTP 非 2xx / fetch 抛错 / 超时；
// D5 expectedSha256 匹配与不匹配；D6 installPluginFromUrl 接线（源码）；D28/D29 真 HTTPS e2e。
//
// 用法：node test/plugin-download.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, resolveNodePath, writeJson } from './_lib.mjs'

const installerBundle = bundleEntry('electron/main/services/pluginInstaller.ts', 'c-download-installer.mjs', {
  externals: ['adm-zip']
})
const mod = await import(pathToFileURL(installerBundle).href)
const r = new Recorder('plugin-download')
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }]
const dl = (url, target, opts = {}) =>
  mod.downloadPluginPackage(url, target, { lookup: PUBLIC_DNS, ...opts })
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function response(body, { status = 200, headers = {} } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  }
}

await r.check('D1', 'https 下载成功并落盘', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-'))
  try {
    const target = join(root, 'pkg.umi-plugin')
    const out = await dl('https://example.com/p.umi-plugin', target, {
      fetchImpl: async () => response('PK-package')
    })
    assertEq(out.ok, true, '下载成功')
    assertEq(out.bytes, 10, '字节数')
    assertEq(readFileSync(target, 'utf8'), 'PK-package', '落盘内容')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'https ✓'
})

await r.check('D2', 'http 拒绝；localhost 显式放行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-http-'))
  try {
    const target = join(root, 'pkg')
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return response('ok')
    }
    const denied = await dl('http://example.com/p', target, { fetchImpl })
    assertEq(denied.ok, false, '外网 http 拒绝')
    assertEq(calls, 0, '不发起请求')
    const localDenied = await dl('http://127.0.0.1/p', target, { fetchImpl })
    assertEq(localDenied.ok, false, 'localhost http 默认拒绝')
    const allowed = await dl('http://127.0.0.1/p', target, {
      fetchImpl,
      allowInsecureLocalhost: true
    })
    assertEq(allowed.ok, true, '显式放行 localhost')
    assertEq(calls, 1, '只请求一次')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '协议 ✓'
})

await r.check('D3', '超过上限拒绝（声明/实际 body）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-size-'))
  try {
    const target = join(root, 'pkg')
    const byLength = await dl('https://example.com/p', target, {
      maxBytes: 4,
      fetchImpl: async () => response('abc', { headers: { 'content-length': '5' } })
    })
    assertEq(byLength.ok, false, 'content-length 超限拒绝')
    const byBody = await dl('https://example.com/p', target, {
      maxBytes: 4,
      fetchImpl: async () => response('12345')
    })
    assertEq(byBody.ok, false, '实际 body 超限拒绝')
    assert(!existsSync(target), '未落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '大小上限 ✓'
})

await r.check('D4', 'HTTP 非 2xx / fetch 抛错 / 超时', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-fail-'))
  try {
    const target = join(root, 'pkg')
    const http = await dl('https://example.com/p', target, {
      fetchImpl: async () => response('nope', { status: 404 })
    })
    assertEq(http.ok, false, '404 拒绝')
    assert(/HTTP 404/.test(http.message), '错误含状态码')
    const boom = await dl('https://example.com/p', target, {
      fetchImpl: async () => {
        throw new Error('net down')
      }
    })
    assertEq(boom.ok, false, '网络错误拒绝')
    assert(/net down/.test(boom.message), '透传原因')

    const timeout = await dl('https://example.com/p', target, {
      timeoutMs: 1000,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
    })
    assertEq(timeout.ok, false, '超时拒绝')
    assert(/超时/.test(timeout.message), '错误=超时')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '失败路径 ✓'
})

await r.check('D5', 'expectedSha256 匹配/不匹配', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-sha-'))
  try {
    const target = join(root, 'pkg')
    const body = 'package-bytes'
    const sha = createHash('sha256').update(body).digest('hex')
    const ok = await dl('https://example.com/p', target, {
      expectedSha256: sha,
      fetchImpl: async () => response(body)
    })
    assertEq(ok.ok, true, '哈希匹配通过')
    const bad = await dl('https://example.com/p', join(root, 'p2'), {
      expectedSha256: '0'.repeat(64),
      fetchImpl: async () => response(body)
    })
    assertEq(bad.ok, false, '哈希不匹配拒绝')
    assert(/sha256/.test(bad.message), '错误含 sha256')
    assert(!existsSync(join(root, 'p2')), '不落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '哈希校验 ✓'
})

await r.check('D6', '不提供一步安装入口（必须先 inspect/TOFU 预览）', () => {
  const src = read('electron/main/services/pluginInstaller.ts')
  assert(!src.includes('installPluginFromUrl'), '下载 API 不直接调用 installPlugin')
  assert(!/downloadPluginPackage\([^)]*options\.url\)[\s\S]{0,400}installPlugin\(/.test(src), '下载与安装不串联')
  return '无一步安装 ✓'
})

await r.check('D7', '跟随后最终 URL 不是 https → 拒绝（防 https→http 降级）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-redirect-'))
  try {
    const target = join(root, 'pkg')
    const out = await dl('https://example.com/p', target, {
      fetchImpl: async () => ({ ...response('evil'), url: 'http://evil.example.com/p' })
    })
    assertEq(out.ok, false, '重定向到 http 拒绝')
    assert(/重定向后 URL 不允许/.test(out.message), '错误说明重定向')
    assert(!existsSync(target), '不落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '重定向校验 ✓'
})

await r.check('D8', '流式读取超限立即 abort，不读完整包', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-stream-'))
  try {
    const target = join(root, 'pkg')
    let pulls = 0
    let cancelled = 0
    const streamRes = {
      ok: true,
      status: 200,
      url: 'https://example.com/p',
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => {
            pulls++
            return { done: false, value: new Uint8Array(10) }
          },
          cancel: async () => {
            cancelled++
          }
        })
      }
    }
    const out = await dl('https://example.com/p', target, {
      maxBytes: 15,
      fetchImpl: async () => streamRes
    })
    assertEq(out.ok, false, '超限拒绝')
    assert(pulls <= 2, `只读少量分片（实际 ${pulls}）`)
    assertEq(cancelled, 1, '取消 reader')
    assert(!existsSync(target), '不落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '流式上限 ✓'
})

await r.check('D9', 'content-length 超限 / sha 不匹配时 abort 连接', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-abort-'))
  try {
    const target = join(root, 'pkg')
    let signal = null
    const out = await dl('https://example.com/p', target, {
      maxBytes: 2,
      fetchImpl: async (_url, init) => {
        signal = init.signal
        return response('abc', { headers: { 'content-length': '999' } })
      }
    })
    assertEq(out.ok, false, '超限拒绝')
    assert(signal && signal.aborted === true, '提前拒绝时 abort 连接')

    const shaRes = await dl('https://example.com/p', join(root, 'p2'), {
      expectedSha256: '0'.repeat(64),
      fetchImpl: async () => response('abc')
    })
    assertEq(shaRes.ok, false, 'sha 不匹配拒绝')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'abort 连接 ✓'
})

await r.check('D10', 'SSRF：直连私网/解析到私网/重定向到私网都拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-ssrf-'))
  try {
    const target = join(root, 'pkg')
    const direct = await dl('https://127.0.0.1/p', target)
    assertEq(direct.ok, false, '直连 loopback 拒绝')
    assert(/内网地址/.test(direct.message), '原因=内网')

    const resolved = await dl('https://evil.example.com/p', target, {
      lookup: async () => [{ address: '10.0.0.7', family: 4 }]
    })
    assertEq(resolved.ok, false, '解析到私网拒绝')
    assert(/解析到内网/.test(resolved.message), '原因=解析内网')

    const redirected = await dl('https://example.com/p', target, {
      lookup: async (host) =>
        host === 'example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.7', family: 4 }],
      fetchImpl: async (url) =>
        url.includes('example.com')
          ? { ok: false, status: 302, headers: { get: () => 'https://internal.example.com/p' }, url }
          : response('should-not-fetch')
    })
    assertEq(redirected.ok, false, '重定向到私网拒绝')
    assert(/内网/.test(redirected.message), '原因=重定向内网')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'SSRF 防护 ✓'
})

await r.check('D11', '重定向次数上限拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-loop-'))
  try {
    const target = join(root, 'pkg')
    let hops = 0
    const out = await dl('https://example.com/p', target, {
      maxRedirects: 2,
      fetchImpl: async (url) => {
        hops++
        return {
          ok: false,
          status: 302,
          headers: { get: () => 'https://example.com/p' },
          url
        }
      }
    })
    assertEq(out.ok, false, '超过重定向上限拒绝')
    assert(/重定向次数过多/.test(out.message), '原因=次数')
    assertEq(hops, 3, '只请求 maxRedirects+1 次')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '重定向上限 ✓'
})

await r.check('D12', '重定向中间跳 http 立即拒绝，不对 http 发起请求', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-http-hop-'))
  try {
    const target = join(root, 'pkg')
    const urls = []
    const out = await dl('https://example.com/p', target, {
      fetchImpl: async (url) => {
        urls.push(url)
        return {
          ok: false,
          status: 302,
          headers: { get: () => 'http://example.com/p' },
          url
        }
      }
    })
    assertEq(out.ok, false, '重定向到 http 拒绝')
    assert(/重定向后 URL 不允许/.test(out.message), '原因=重定向协议')
    assertEq(urls.length, 1, '未对 http 发起请求')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '中间跳协议 ✓'
})

await r.check('D13', '公网域名不误杀；IPv6 私网字面量拒绝且不查 DNS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-v6-'))
  try {
    const target = join(root, 'pkg')
    const publicDomain = await dl('https://fdroid.org/p.umi-plugin', target, {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => response('ok')
    })
    assertEq(publicDomain.ok, true, 'fdroid.org 不误杀')

    let lookups = 0
    const noLookup = async () => {
      lookups++
      throw new Error('不应查 DNS')
    }
    for (const url of ['https://[::1]/p', 'https://[fec0::1]/p', 'https://[64:ff9b::a9fe:a9fe]/p', 'https://[::ffff:7f00:1]/p']) {
      const out = await dl(url, target, { lookup: noLookup, fetchImpl: async () => response('x') })
      assertEq(out.ok, false, `${url} 拒绝`)
      assert(/内网地址/.test(out.message), `${url} 原因=内网`)
    }
    assertEq(lookups, 0, 'IPv6 字面量不查 DNS')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'IPv6/误杀 ✓'
})

await r.check('D14', '最终 res.url 指向私网 → 拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-final-'))
  try {
    const target = join(root, 'pkg')
    const out = await dl('https://example.com/p', target, {
      fetchImpl: async () => ({ ...response('x'), url: 'https://127.0.0.1/secret' })
    })
    assertEq(out.ok, false, '最终私网拒绝')
    assert(/最终 URL 指向内网/.test(out.message), '原因=最终内网')
    assert(!existsSync(target), '不落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '最终 URL ✓'
})

await r.check('D15', 'isPrivateAddress 网段判定', () => {
  const cases = [
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.32.0.1', false],
    ['169.254.169.254', true],
    ['127.0.0.1', true],
    ['192.168.1.1', true],
    ['100.64.0.1', true],
    ['93.184.216.34', false],
    ['fdroid.org', false],
    ['fcc.gov', false],
    ['[::1]', true],
    ['::ffff:7f00:1', true],
    ['fec0::1', true],
    ['64:ff9b::a9fe:a9fe', true],
    ['2002:a9fe:a9fe::1', true],
    ['2001:db8::1', false]
  ]
  for (const [address, expected] of cases) {
    assertEq(mod.isPrivateAddress(address), expected, `${address} => ${expected}`)
  }
  return '网段判定 ✓'
})

await r.check('D16', 'URL 预览链路接线：inspect-url → preload → PluginManager', () => {
  const runtime = read('electron/main/services/pluginRuntime.ts')
  const handlerStart = runtime.indexOf('PLUGIN_IPC.inspectUrl')
  const handlerEnd = runtime.indexOf('PLUGIN_IPC.configGet', handlerStart)
  assert(handlerStart > 0 && handlerEnd > handlerStart, 'inspect-url handler 存在')
  const block = runtime.slice(handlerStart, handlerEnd)
  assert(/downloadPluginPackage\(url, packageFile/.test(block), 'handler 内先下载')
  assert(/inspectPluginPackage\(\{[\s\S]{0,160}packageFile/.test(block), 'handler 内验签')
  assert(/rmSync\(packageFile, \{ force: true \}\)/.test(block), '失败/异常清理临时包')
  assert(/PLUGIN_SAFE_MODE/.test(block) && /PLUGIN_KILL_SWITCH/.test(block), '预览受总闸/安全模式约束')
  assert(/purgePluginDownloads\(deps\.dataDir\(\)\)/.test(runtime), 'init 清理过期临时包')

  const preload = read('electron/preload/index.ts')
  assert(/inspectUrl: \(url: string\)/.test(preload) && /PLUGIN_IPC\.inspectUrl/.test(preload), 'preload 暴露')
  assert(/cleanupDownload: \(packageFile: string\)/.test(preload), 'preload 清理入口')

  const ui = read('src/views/PluginManager.vue')
  const preview = ui.slice(ui.indexOf('async function previewFromUrl'), ui.indexOf('async function confirmInstall'))
  assert(/cancelPick\(\)/.test(preview), '预览前重置 TOFU/旧包')
  assert(/inspectUrl\(url\)/.test(preview), 'UI 调 inspectUrl')
  assert(/pendingPackage\.value = inspect\.packageFile/.test(preview), 'UI 用预览临时包')
  const confirmStart = ui.indexOf('async function confirmInstall')
  const confirm = ui.slice(confirmStart, ui.indexOf('\nfunction ', confirmStart + 10))
  assert(/expectedSha256: inspect\.packageSha256/.test(confirm), '安装回传 sha')
  assert(/tofuFingerprint: inspect\.fingerprint/.test(confirm), '安装回传 TOFU 指纹')
  const cancel = ui.slice(ui.indexOf('function cancelPick'), ui.indexOf('async function previewFromUrl'))
  assert(/cleanupDownload\(file\)/.test(cancel), '取消清理临时包')
  return 'URL 预览接线 ✓'
})

await r.check('D17', 'purgePluginDownloads：按 mtime 清过期临时包', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-purge-'))
  try {
    const dir = join(root, 'plugin-downloads')
    mkdirSync(dir, { recursive: true })
    const oldFile = join(dir, 'old.umi-plugin')
    const newFile = join(dir, 'new.umi-plugin')
    writeFileSync(oldFile, 'old', 'utf8')
    writeFileSync(newFile, 'new', 'utf8')
    const now = Date.now()
    utimesSync(oldFile, new Date(now - 2 * 60 * 60 * 1000), new Date(now - 2 * 60 * 60 * 1000))
    const removed = mod.purgePluginDownloads(root, 60 * 60 * 1000, now)
    assertEq(removed, 1, '清掉 1 个过期包')
    assert(!existsSync(oldFile), '旧包已删')
    assert(existsSync(newFile), '新包保留')
    assertEq(mod.purgePluginDownloads(join(root, 'nope')), 0, '无目录返回 0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'TTL 清理 ✓'
})

await r.check('D18', '真实本地 HTTP 下载（默认 pinned fetch 路径）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-real-'))
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '11' })
    res.end('real-bytes!')
  })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const target = join(root, 'pkg.umi-plugin')
    const out = await dl(`http://localhost:${port}/p.umi-plugin`, target, {
      allowInsecureLocalhost: true,
      timeoutMs: 5000
    })
    assertEq(out.ok, true, '真实下载成功')
    assertEq(readFileSync(target, 'utf8'), 'real-bytes!', '内容一致')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
  return '真实 HTTP ✓'
})

await r.check('D19', '真实重定向到内网被 SSRF 拦截（只请求一次）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-real-redir-'))
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    res.writeHead(302, { location: 'https://10.0.0.7/p.umi-plugin' })
    res.end()
  })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const out = await dl(`http://localhost:${port}/p.umi-plugin`, join(root, 'pkg'), {
      allowInsecureLocalhost: true,
      timeoutMs: 5000
    })
    assertEq(out.ok, false, '拒绝内网重定向')
    assert(/内网/.test(out.message), '原因=内网')
    assertEq(hits, 1, '未请求第二跳')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
  return '真实重定向 ✓'
})

await r.check('D20', '真实流式下载超限（默认 pinned fetch 的 Readable.toWeb）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-real-size-'))
  const server = createServer((req, res) => {
    res.writeHead(200)
    res.end('1234567890')
  })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const out = await dl(`http://localhost:${port}/p.umi-plugin`, join(root, 'pkg'), {
      allowInsecureLocalhost: true,
      maxBytes: 4,
      timeoutMs: 5000
    })
    assertEq(out.ok, false, '超限拒绝')
    assert(/下载上限/.test(out.message), '原因=上限')
    assert(!existsSync(join(root, 'pkg')), '不落盘')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
  return '真实流式上限 ✓'
})

await r.check('D21', 'pinned lookup 兼容 autoSelectFamily 的 {all:true} 回调与多地址', () => {
  const single = mod.createPinnedLookup({ address: '127.0.0.1', family: 4 })
  let allResult = null
  let singleAddress = null
  let singleFamily = null
  single('example.com', { all: true }, (_err, address) => {
    allResult = address
  })
  single('example.com', {}, (_err, address, family) => {
    singleAddress = address
    singleFamily = family
  })
  assert(Array.isArray(allResult), '{all:true} 必须回数组')
  assertEq(allResult.length, 1, '数组一个地址')
  assertEq(allResult[0].address, '127.0.0.1', '地址')
  assertEq(allResult[0].family, 4, 'family')
  assertEq(singleAddress, '127.0.0.1', '非 all 回字符串地址')
  assertEq(singleFamily, 4, '非 all family')

  const multi = mod.createPinnedLookup([
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1::1', family: 6 }
  ])
  let multiAll = null
  let multiSingle = null
  multi('example.com', { all: true }, (_err, addresses) => {
    multiAll = addresses
  })
  multi('example.com', {}, (_err, address) => {
    multiSingle = address
  })
  assertEq(multiAll.length, 2, '多地址全回给 autoSelectFamily')
  assertEq(multiAll[1].family, 6, '保留 IPv6')
  assertEq(multiSingle, '93.184.216.34', '非 all 用首个地址')
  return 'lookup 形状/多地址 ✓'
})

await r.check('D22', '3xx 不用 Readable.toWeb cancel（Node20 ERR_INVALID_STATE）', () => {
  const src = read('electron/main/services/pluginInstaller.ts')
  const redirectStart = src.indexOf('if (status >= 300')
  const redirectEnd = src.indexOf('break', redirectStart)
  const block = src.slice(redirectStart, redirectEnd)
  assert(/__rawResponse/.test(block), '3xx 取原始 IncomingMessage')
  assert(/rawResponse\?\.resume/.test(block), '3xx 用 resume drain')
  assert(!/body\?\.cancel/.test(block), '3xx 不调用 web stream cancel')
  assert(/accept-encoding': 'identity'/.test(src), '不请求 gzip（自定义 fetch 不解压）')
  return 'Node20 重定向 ✓'
})

await r.check('D23', '每跳把已校验 IP 作为 pinnedAddress 传给 fetch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-pinarg-'))
  try {
    let captured = null
    const out = await dl('https://example.com/p.umi-plugin', join(root, 'pkg'), {
      fetchImpl: async (_url, init) => {
        captured = init?.pinnedAddresses
        return response('ok')
      },
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 }
      ]
    })
    assertEq(out.ok, true, '下载成功')
    assert(Array.isArray(captured), '传地址数组给 fetch')
    assertEq(captured.length, 2, '多 A/AAAA 全传')
    assertEq(captured[0].address, '93.184.216.34', '首个已校验地址')
    assertEq(captured[1].address, '93.184.216.35', '第二个地址也传')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'pinnedAddress 传递 ✓'
})

await r.check('D24', '默认 fetch 使用 createPinnedLookup（连接 pin）', () => {
  const src = read('electron/main/services/pluginInstaller.ts')
  assert(/lookup: createPinnedLookup\(pinned\)/.test(src), 'request 使用 pinned lookup')
  assert(/pinnedAddresses/.test(src), 'fetch 接多地址')
  assert(src.includes('.all'), '兼容 autoSelectFamily {all:true}')
  assert(/accept-encoding/.test(src), 'identity 编码')
  return '默认 fetch pin ✓'
})

await r.check('D25', 'DNS 多地址中任一私网 → 整体拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-mixed-'))
  try {
    const out = await dl('https://example.com/p', join(root, 'pkg'), {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 }
      ],
      fetchImpl: async () => response('should-not-fetch')
    })
    assertEq(out.ok, false, '混合地址拒绝')
    assert(/解析到内网/.test(out.message), '原因=内网')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '混合地址 SSRF ✓'
})

await r.check('D26', 'pinnedNodeFetch 真把连接 pin 到已校验 IP', async () => {
  const server = createServer((req, res) => {
    // Host 仍是 hostname（SNI/Host 语义不变），但连接被 pin 到 127.0.0.1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`host=${req.headers.host}`)
  })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const res = await mod.pinnedNodeFetch(`http://example.com:${port}/p`, {
        signal: controller.signal,
        pinnedAddresses: [{ address: '127.0.0.1', family: 4 }]
      })
      assertEq(res.status, 200, '状态 200')
      const reader = res.body.getReader()
      const chunks = []
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value))
      }
      const text = Buffer.concat(chunks).toString('utf8')
      assert(text.includes(`example.com:${port}`), 'Host 仍 hostname')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  return '连接 pin ✓'
})

await r.check('D27', 'createPinnedLookup 空地址不抛 TypeError', () => {
  const lookup = mod.createPinnedLookup([])
  let err = null
  lookup('example.com', {}, (e) => {
    err = e
  })
  assert(err instanceof Error, '空地址回错误')
  assert(/没有可用/.test(err.message), '错误说明')
  return '空地址守卫 ✓'
})

await r.check('D28', '真 HTTPS：默认 fetchImpl 走 TLS（自签测试证书 + NODE_EXTRA_CA_CERTS）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-https-'))
  const target = join(root, 'pkg.umi-plugin')
  const cert = join(repoRoot, 'test', 'fixtures', 'tls', 'server.crt')
  const key = join(repoRoot, 'test', 'fixtures', 'tls', 'server.key')
  const childScript = join(repoRoot, 'test', 'fixtures', 'tls', 'download-child.mjs')
  try {
    const child = spawn(
      resolveNodePath(),
      [childScript, installerBundle, target, cert, key],
      {
        cwd: repoRoot,
        env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve('timeout')
      }, 15_000)
      child.once('exit', (value) => {
        clearTimeout(timer)
        resolve(value)
      })
    })
    assertEq(code, 0, `子进程退出码（stderr：${stderr.slice(-400)}）`)
    const parsed = JSON.parse(stdout)
    assertEq(parsed.result?.ok, true, JSON.stringify(parsed))
    assertEq(parsed.result?.bytes, Buffer.from(parsed.payloadBase64, 'base64').length, '下载字节数')
    assert(existsSync(target), '目标文件已落盘')
    assertEq(readFileSync(target).toString('base64'), parsed.payloadBase64, '落盘字节与 TLS 响应一致')
    return '真 TLS 下载 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('D29', '真 HTTPS 负向：不信任自签证书时必须失败（没有关校验）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-https-bad-'))
  const target = join(root, 'pkg.umi-plugin')
  const cert = join(repoRoot, 'test', 'fixtures', 'tls', 'server.crt')
  const key = join(repoRoot, 'test', 'fixtures', 'tls', 'server.key')
  const childScript = join(repoRoot, 'test', 'fixtures', 'tls', 'download-child.mjs')
  try {
    const env = { ...process.env }
    delete env.NODE_EXTRA_CA_CERTS
    const child = spawn(process.execPath, [childScript, installerBundle, target, cert, key], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve('timeout')
      }, 15_000)
      child.once('exit', (value) => {
        clearTimeout(timer)
        resolve(value)
      })
    })
    assertEq(code, 1, `子进程应失败（stderr：${stderr.slice(-300)}）`)
    const parsed = JSON.parse(stdout)
    assertEq(parsed.result?.ok, false, '自签证书默认不被信任')
    assert(/self-signed|certificate/i.test(parsed.result?.message ?? ''), '失败原因是 TLS 证书')
    assert(!existsSync(target), '失败不落盘')
    return 'TLS 校验未被关闭 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('D30', 'allowInsecure 只放行 localhost 最终 URL：私网仍拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-download-final-insecure-'))
  try {
    const target = join(root, 'pkg')
    const out = await dl('https://example.com/p', target, {
      allowInsecureLocalhost: true,
      fetchImpl: async () => ({ ...response('x'), url: 'https://10.0.0.7/secret' })
    })
    assertEq(out.ok, false, 'allowInsecure 下最终私网仍拒绝')
    assert(/最终 URL 指向内网/.test(out.message), '原因=最终内网')
    assert(!existsSync(target), '不落盘')

    // 远程 302 → localhost 也不放行（初始 URL 不是 localhost）
    const redirect = await dl('https://example.com/p', target, {
      allowInsecureLocalhost: true,
      fetchImpl: async () => ({ ...response('x'), url: 'https://127.0.0.1/secret' })
    })
    assertEq(redirect.ok, false, '远程跳 localhost 拒绝')
    assert(/最终 URL 指向内网/.test(redirect.message), '原因=最终 localhost')
    return 'allowInsecure final 边界 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-download.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
