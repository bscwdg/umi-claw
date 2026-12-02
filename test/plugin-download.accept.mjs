// test/plugin-download.accept.mjs —— C2 侧载 URL：下载/协议/上限/哈希
//
// D1 https 下载成功 + 落盘字节；D2 http 拒绝、localhost 显式放行；
// D3 content-length / 实际 body 超限拒绝；D4 HTTP 非 2xx / fetch 抛错 / 超时；
// D5 expectedSha256 匹配与不匹配；D6 installPluginFromUrl 接线（源码） 。
//
// 用法：node test/plugin-download.accept.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/pluginInstaller.ts', 'c-download-installer.mjs', { externals: ['adm-zip'] })
  ).href
)
const r = new Recorder('plugin-download')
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
    const out = await mod.downloadPluginPackage('https://example.com/p.umi-plugin', target, {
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
    const denied = await mod.downloadPluginPackage('http://example.com/p', target, { fetchImpl })
    assertEq(denied.ok, false, '外网 http 拒绝')
    assertEq(calls, 0, '不发起请求')
    const localDenied = await mod.downloadPluginPackage('http://127.0.0.1/p', target, { fetchImpl })
    assertEq(localDenied.ok, false, 'localhost http 默认拒绝')
    const allowed = await mod.downloadPluginPackage('http://127.0.0.1/p', target, {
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
    const byLength = await mod.downloadPluginPackage('https://example.com/p', target, {
      maxBytes: 4,
      fetchImpl: async () => response('abc', { headers: { 'content-length': '5' } })
    })
    assertEq(byLength.ok, false, 'content-length 超限拒绝')
    const byBody = await mod.downloadPluginPackage('https://example.com/p', target, {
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
    const http = await mod.downloadPluginPackage('https://example.com/p', target, {
      fetchImpl: async () => response('nope', { status: 404 })
    })
    assertEq(http.ok, false, '404 拒绝')
    assert(/HTTP 404/.test(http.message), '错误含状态码')
    const boom = await mod.downloadPluginPackage('https://example.com/p', target, {
      fetchImpl: async () => {
        throw new Error('net down')
      }
    })
    assertEq(boom.ok, false, '网络错误拒绝')
    assert(/net down/.test(boom.message), '透传原因')

    const timeout = await mod.downloadPluginPackage('https://example.com/p', target, {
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
    const ok = await mod.downloadPluginPackage('https://example.com/p', target, {
      expectedSha256: sha,
      fetchImpl: async () => response(body)
    })
    assertEq(ok.ok, true, '哈希匹配通过')
    const bad = await mod.downloadPluginPackage('https://example.com/p', join(root, 'p2'), {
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
    const out = await mod.downloadPluginPackage('https://example.com/p', target, {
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
    const out = await mod.downloadPluginPackage('https://example.com/p', target, {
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
    const out = await mod.downloadPluginPackage('https://example.com/p', target, {
      maxBytes: 2,
      fetchImpl: async (_url, init) => {
        signal = init.signal
        return response('abc', { headers: { 'content-length': '999' } })
      }
    })
    assertEq(out.ok, false, '超限拒绝')
    assert(signal && signal.aborted === true, '提前拒绝时 abort 连接')

    const shaRes = await mod.downloadPluginPackage('https://example.com/p', join(root, 'p2'), {
      expectedSha256: '0'.repeat(64),
      fetchImpl: async () => response('abc')
    })
    assertEq(shaRes.ok, false, 'sha 不匹配拒绝')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'abort 连接 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-download.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
