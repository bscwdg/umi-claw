// test/plugin-index.accept.mjs —— Phase 2 C4：静态签名索引
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Recorder, bundleEntry, assert, assertDeepEq, assertEq, printResult, repoRoot, writeJson, __dirname } from './_lib.mjs'
import { join } from 'node:path'

const fingerprintFromPublicKey = (der) => createHash('sha256').update(der).digest('hex')

const r = new Recorder('Phase 2 · 静态签名索引（C4）')
const mod = await import(pathToFileURL(bundleEntry('electron/main/services/pluginIndex.ts', 'index-c4.mjs')).href)

const keypair = generateKeyPairSync('ed25519')
const spki = keypair.publicKey.export({ format: 'der', type: 'spki' })
const publicKey = spki.toString('base64')
const fingerprint = fingerprintFromPublicKey(spki)
const keyId = 'official-test'
const keyring = { schema: 1, keys: { [keyId]: { publicKey, trust: 'official', fingerprint } } }

const index = {
  schema: 1,
  generatedAt: '2026-11-14T00:00:00.000Z',
  entries: [
    { id: 'demo', version: '1.1.0', url: 'https://example.invalid/demo-1.1.0.umi-plugin', sha256: 'a'.repeat(64) },
    { id: 'demo', version: '1.0.0', url: 'https://example.invalid/demo-1.0.0.umi-plugin', sha256: 'b'.repeat(64) }
  ]
}
const signEnvelope = (idx) => ({
  index: idx,
  keyId,
  alg: 'ed25519',
  signature: sign(
    null,
    Buffer.from(mod.canonicalIndexPayload(idx), 'utf8'),
    createPrivateKey(keypair.privateKey.export({ format: 'pem', type: 'pkcs8' }))
  ).toString('base64')
})

await r.check('C4-1', '合法索引：canonical 排序后验签通过', async () => {
  const res = mod.verifyPluginIndex(signEnvelope(index), keyring)
  assertEq(res.ok, true, JSON.stringify(res))
  assertEq(res.index.entries.length, 2, 'entries')
  return '索引验签 ✓'
})

await r.check('C4-2', '篡改 entries / 未知 key / 坏签名均拒绝', async () => {
  const env = signEnvelope(index)
  const tampered = { ...env, index: { ...index, entries: [...index.entries, { id: 'x', version: '1.0.0', url: 'u', sha256: 'c'.repeat(64) }] } }
  assertEq(mod.verifyPluginIndex(tampered, keyring).code, 'INDEX_SIGNATURE_MISMATCH', '篡改拒绝')
  assertEq(mod.verifyPluginIndex(env, { schema: 1, keys: {} }).code, 'INDEX_KEY_UNKNOWN', '未知 key')
  assertEq(mod.verifyPluginIndex({ ...env, signature: 'AAAA' }, keyring).code, 'INDEX_SIGNATURE_MISMATCH', '坏签名')
  return '索引拒绝 ✓'
})

await r.check('C4-3', 'schema/entry 校验：非法 sha256/缺字段拒绝', async () => {
  const bad = { ...index, entries: [{ id: 'demo', version: '1.0.0', url: 'u', sha256: 'ZZZ' }] }
  const res = mod.verifyPluginIndex(signEnvelope(bad), keyring)
  assertEq(res.ok, false, '非法 entry')
  return '索引 schema ✓'
})

await r.check('C4-4', '签名索引携带吊销名单：scope 参与签名；plugin:index 落 source:index', async () => {
  const withRevoked = {
    ...index,
    revoked: [
      { kind: 'key', id: 'official-leaked', reason: '密钥泄露', at: '2026-11-30T00:00:00.000Z' },
      { kind: 'fingerprint', id: 'a'.repeat(64), reason: '旧指纹' }
    ]
  }
  const env = signEnvelope(withRevoked)
  const res = mod.verifyPluginIndex(env, keyring)
  assertEq(res.ok, true, JSON.stringify(res))
  assertEq(res.index.revoked.length, 2, '吊销条数')
  // 吊销名单被篡改 → 签名不匹配（参与 canonical）
  const tampered = {
    ...env,
    index: { ...withRevoked, revoked: [{ kind: 'key', id: 'evil', reason: 'x' }] }
  }
  assertEq(mod.verifyPluginIndex(tampered, keyring).code, 'INDEX_SIGNATURE_MISMATCH', '吊销名单参与签名')
  return '吊销名单验签 ✓'
})

await r.check('C4-5', '吊销条目形状校验：kind/id/at 非法拒绝', async () => {
  for (const bad of [
    { kind: 'plugin', id: 'x' },
    { kind: 'key', id: '' },
    { kind: 'key', id: 'x'.repeat(201) },
    { kind: 'key', id: '__proto__' },
    { kind: 'key', id: 'x', at: 'not-a-date' },
    { kind: 'key', id: 'x', at: '2026-11-30' },
    { kind: 'key', id: 'x', reason: 'a\u0000b' }
  ]) {
    const res = mod.verifyPluginIndex(signEnvelope({ ...index, revoked: [bad] }), keyring)
    assertEq(res.ok, false, JSON.stringify(bad))
    assertEq(res.code, 'INDEX_INVALID', '非法吊销条目')
  }
  const duplicate = mod.verifyPluginIndex(
    signEnvelope({ ...index, revoked: [{ kind: 'key', id: 'x' }, { kind: 'key', id: 'x' }] }),
    keyring
  )
  assertEq(duplicate.code, 'INDEX_INVALID', '重复 kind:id 拒绝')
  return '吊销条目校验 ✓'
})

await r.check('C4-6', 'canonical golden：旧索引字节不变、新吊销字段完整覆盖', async () => {
  const oldExpected =
    '{"schema":1,"generatedAt":"2026-11-14T00:00:00.000Z","entries":[' +
    '{"id":"demo","version":"1.0.0","url":"https://example.invalid/demo-1.0.0.umi-plugin","sha256":"' + 'b'.repeat(64) + '"},' +
    '{"id":"demo","version":"1.1.0","url":"https://example.invalid/demo-1.1.0.umi-plugin","sha256":"' + 'a'.repeat(64) + '"}' +
    ']}'
  assertEq(mod.canonicalIndexPayload(index), oldExpected, '旧索引 canonical 逐字节不变')

  const revokedExpected =
    '{"schema":1,"generatedAt":"2026-11-14T00:00:00.000Z","entries":[' +
    '{"id":"demo","version":"1.0.0","url":"https://example.invalid/demo-1.0.0.umi-plugin","sha256":"' + 'b'.repeat(64) + '"},' +
    '{"id":"demo","version":"1.1.0","url":"https://example.invalid/demo-1.1.0.umi-plugin","sha256":"' + 'a'.repeat(64) + '"}' +
    '],"revoked":[' +
    '{"kind":"fingerprint","id":"' + 'a'.repeat(64) + '","reason":"旧指纹","at":null},' +
    '{"kind":"key","id":"official-leaked","reason":"密钥泄露","at":"2026-11-30T00:00:00.000Z"}' +
    ']}'
  const withRevoked = {
    ...index,
    revoked: [
      { kind: 'key', id: 'official-leaked', reason: '密钥泄露', at: '2026-11-30T00:00:00.000Z' },
      { kind: 'fingerprint', id: 'a'.repeat(64), reason: '旧指纹' }
    ]
  }
  assertEq(mod.canonicalIndexPayload(withRevoked), revokedExpected, '吊销 canonical 排序/字段完整')
  return 'canonical golden ✓'
})

await r.check('C4-7', '索引→可更新列表：版本比较/每个 id 取最新/仅更高版本', async () => {
  const mod = await import(
    pathToFileURL(bundleEntry('src/views/pluginIndexUpdates.ts', 'plugin-index-updates.mjs')).href
  )
  assertEq(mod.comparePluginVersion('1.2.3', '1.10.0'), -1, '数字段按数值比较')
  assertEq(mod.comparePluginVersion('2.0.0', '1.9.9'), 1, '主版本')
  assertEq(mod.comparePluginVersion('1.0.0', '1.0.0'), 0, '相等')
  assertEq(mod.comparePluginVersion('1.0.0-beta', '1.0.0'), -1, '预发布低于正式版')
  assertEq(mod.comparePluginVersion('1.0.0', '1.0.0-beta'), 1, '正式版高于预发布')
  assertEq(mod.comparePluginVersion('1.0.0-beta.2', '1.0.0-beta.10'), -1, '预发布数字段')
  assertEq(mod.comparePluginVersion('1.0.0+build', '1.0.0'), 0, 'build 元数据忽略')
  const updates = mod.availableIndexUpdates(
    { a: { version: '1.0.0' }, b: { version: '2.0.0' } },
    [
      { id: 'a', version: '1.1.0', url: 'https://x/a-1.1' },
      { id: 'a', version: '1.0.5', url: 'https://x/a-1.0.5' },
      { id: 'b', version: '2.0.0', url: 'https://x/b-2.0' },
      { id: 'c', version: '0.1.0', url: 'https://x/c-0.1' }
    ]
  )
  assertDeepEq(updates.map((u) => [u.entry.id, u.entry.version, u.currentVersion]), [
    ['a', '1.1.0', '1.0.0'],
    ['c', '0.1.0', null]
  ], '每个 id 取最新、仅更高版本/未安装')
  return '索引更新列表 ✓'
})

await r.check('C4-8', '索引 UI 接线：拉取条目→下载验签→带 expectedSha256 安装', () => {
  const ui = readFileSync(join(repoRoot, 'src', 'views', 'PluginManager.vue'), 'utf8')
  assert(/plugins\.indexEntries\(\)/.test(ui), '设置页拉取索引条目')
  assert(/plugins\.inspectUrl\(item\.entry\.url\)/.test(ui), '从索引下载并验签')
  assert(/inspected\.version !== item\.entry\.version/.test(ui), '版本必须与索引一致（防降级）')
  assert(/item\.entry\.sha256 && inspected\.packageSha256 !== item\.entry\.sha256/.test(ui), '哈希必须与索引一致')
  assert(/cleanupDownload\(packageFile\)/.test(ui), '安装失败清理临时包')
  assert(/void loadIndex\(\)/.test(ui), 'onMounted 拉取索引')
  assert(/await loadIndex\(\)/.test(ui), '安装成功后刷新索引')
  assert(/plugins\.install\(inspected\.packageFile, \{ expectedSha256: inspected\.packageSha256 \}\)/.test(ui), '安装带预期 sha256（TOCTOU）')
  assert(/availableIndexUpdates\(/.test(ui), '可更新列表用纯函数')
  return '索引 UI 接线 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-plugin-index.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
