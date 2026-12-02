// test/fixtures/tls/download-child.mjs —— C2 真 HTTPS 下载 E2E 子进程
//
// 为什么单开子进程：要测「默认 fetchImpl 真的走 TLS」而不是注入 mock fetch；
// 只有进程启动时的 NODE_EXTRA_CA_CERTS 能让自签测试证书被 Node 信任。
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { pathToFileURL } from 'node:url'

const [bundlePath, targetFile, certFile, keyFile] = process.argv.slice(2)
const payload = Buffer.from('real-https-payload-' + 'x'.repeat(64), 'utf8')
const server = createServer(
  { cert: readFileSync(certFile), key: readFileSync(keyFile) },
  (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  }
)
server.listen(0, '127.0.0.1', async () => {
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    const mod = await import(pathToFileURL(bundlePath).href)
    const result = await mod.downloadPluginPackage(`https://127.0.0.1:${port}/pkg.umi-plugin`, targetFile, {
      allowInsecureLocalhost: true,
      timeoutMs: 5000
    })
    process.stdout.write(JSON.stringify({ result, payloadBase64: payload.toString('base64') }))
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String(error) }))
    process.exitCode = 1
  } finally {
    server.close()
  }
})
