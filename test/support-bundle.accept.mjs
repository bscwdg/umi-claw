// test/support-bundle.accept.mjs —— 诊断包（zip + 默认脱敏 + 默认不含日志）验收
//
// 为什么测它：诊断包是"用户把问题带出去"的唯一通道，默认带正文/脱敏漏一条就是数据事故。
// 对抗审查推翻了第一版（默认带日志=默认带笔记正文；JSON/Basic/UNC 路径可绕过），
// 本文件按新契约重写：默认不含日志、日志需显式勾选且正文行整行替换、端到端解压 zip 校验。
//
// 打真实源码：esbuild 打包 services/supportBundle.ts（adm-zip 标 external）与 diagnostics.ts；
// zip 内容用 adm-zip 解压后逐 entry 断言（仓库已有先例：plugin-package.accept.mjs）。

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'support-bundle-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const AdmZip = (await import('adm-zip')).default
const bundleMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/services/supportBundle.ts', 'support-bundle.mjs', { externals: ['adm-zip'] })
  ).href
)
const ipcMod = await import(
  pathToFileURL(bundleEntry('electron/main/ipc/host/diagnostics.ts', 'diagnostics-ipc.mjs')).href
)
const { createSupportBundle, redactText, redactConfig, isSecretKey } = bundleMod
const { registerDiagnosticsIpc, DIAGNOSTICS_CHANNELS } = ipcMod

const r = new Recorder('诊断包（默认不含日志 / 脱敏矩阵 / 解压校验 / IPC 三态 + 并发）')

function makeDataDir(name) {
  const dir = join(TMP, name)
  mkdirSync(join(dir, 'logs'), { recursive: true })
  return dir
}

function makeDeps(dataDir, extra = {}) {
  return {
    dataDir: () => dataDir,
    appVersion: '5.0.0',
    platform: 'win32',
    arch: 'x64',
    nodeVersion: '24.0.0',
    electronVersion: '30.0.0',
    getConfig: () => ({ port: 3213 }),
    ...extra
  }
}

// ── T1 脱敏矩阵：JSON/Basic/Digest/Cookie/JWT/PEM/UNC/正斜杠/转义路径/URL ──
await r.check('T1', '脱敏矩阵：常见凭证与路径格式都替换；长行不卡死', async () => {
  const input = [
    '{"apiKey":"AIzaSyD-fake-1234567890","token":"abc123def456ghi789"}',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'Authorization: Digest username="alice", response="deadbeef"',
    'Cookie: session=abcdef123456; other=1',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    '\\\\fileserver\\share\\客户名单.xlsx',
    'C:/ProgramData/UmiClaw/logs/x.log',
    'D:/work2026/合同.pdf',
    'C:\\\\Users\\\\alice\\\\AppData\\\\Roaming\\\\config.json',
    '%USERPROFILE%\\Documents\\diary.md',
    'contact zhang.san@example.com 13800138000',
    'https://example.com/cb?key=secretvalue&code=1'
  ].join('\n')
  const result = redactText(input, ['C:\\Users\\tester\\data'])
  for (const leaked of [
    'AIzaSyD-fake',
    'abc123def456ghi789',
    'dXNlcjpwYXNzd29yZA==',
    'deadbeef',
    'session=abcdef123456',
    'eyJhbGciOiJIUzI1NiJ9',
    'MIIEowIBAAKCAQEA',
    'fileserver',
    'C:/ProgramData',
    'D:/work2026',
    'Users\\\\alice',
    'Documents\\\\diary',
    'zhang.san@example.com',
    '13800138000',
    'secretvalue'
  ]) {
    assert(!result.text.includes(leaked), `不得泄漏：${leaked}`)
  }
  assert(result.text.includes('<EMAIL>'), '邮箱应替换')
  assert(result.text.includes('<PHONE>'), '手机号应替换')
  assert(result.text.includes('<PATH>'), '路径应替换')
  assert(result.count >= 10, `替换次数应 ≥10（实际 ${result.count}）`)

  // 性能：长行必须线性收敛（旧 EMAIL 正则 10 万字符 18s）
  const started = performance.now()
  redactText('a'.repeat(120_000) + '@')
  const elapsed = performance.now() - started
  assert(elapsed < 1500, `长行脱敏应 <1.5s（实际 ${elapsed.toFixed(0)}ms）`)
  return `替换 ${result.count} 处；长行 ${elapsed.toFixed(0)}ms`
})

// ── T2 配置递归：敏感 key 替换、maxTokens 等诊断字段不误伤、原对象不变 ──
await r.check('T2', 'redactConfig：敏感 key 脱敏；maxTokens/tokenizer 保留；不改原对象', async () => {
  const original = {
    port: 3213,
    model: {
      name: 'deepseek',
      apiKey: 'sk-secretsecret123456',
      maxTokens: 8192,
      contextTokens: 128000,
      tokenizer: 'cl100k',
      baseUrl: 'https://api.example.com'
    },
    channels: [{ token: 'tok_1234567890abcdef', name: 'feishu' }],
    profile: { password: 'p@ssw0rd-123456', path: 'C:\\Users\\tester\\data' },
    headers: { 'X-Auth': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' }
  }
  const snapshot = JSON.stringify(original)
  const result = redactConfig(original, ['C:\\Users\\tester\\data'])
  const text = JSON.stringify(result.value)
  assertEq(JSON.stringify(original), snapshot, '原对象必须保持不变')
  assert(!text.includes('sk-secretsecret'), 'apiKey 值不得保留')
  assert(!text.includes('tok_1234567890abcdef'), 'token 值不得保留')
  assert(!text.includes('p@ssw0rd-123456'), 'password 值不得保留')
  assert(!text.includes('eyJhbGciOiJIUzI1NiJ9'), 'X-Auth JWT 不得保留')
  assert(text.includes('"maxTokens":8192'), 'maxTokens 是诊断必需字段，不应被 ***')
  assert(text.includes('"contextTokens":128000'), 'contextTokens 不应被 ***')
  assert(text.includes('"tokenizer":"cl100k"'), 'tokenizer 不应被 ***')
  assertEq(isSecretKey('maxTokens'), false, 'maxTokens 不是敏感 key')
  assertEq(isSecretKey('apiKey'), true, 'apiKey 是敏感 key')
  return '敏感 key 脱敏 + maxTokens/tokenizer 保留'
})

// ── T3 collect：默认不含日志；勾选后只留尾部且正文行整行替换 ──
await r.check('T3', 'collect：默认不含日志；includeLogs 后尾部截断 + 正文行替换', async () => {
  const dataDir = makeDataDir('collect')
  const secret = 'sk-verysecretkey1234567890'
  const lines = ['first line with ' + secret]
  for (let index = 0; index < 40; index += 1) lines.push('line ' + index)
  lines.push('{"raw_params":{"content":"这是个人笔记正文，不该出现在诊断包"}}')
  writeFileSync(join(dataDir, 'logs', 'gateway.err.log'), lines.join('\n'), 'utf8')
  writeFileSync(join(dataDir, 'plugin-audit.log'), JSON.stringify({ action: 'install', id: 'demo', ok: true }) + '\n', 'utf8')

  const deps = makeDeps(dataDir, {
    getConfig: () => ({ port: 3213, providers: { deepseek: { apiKey: secret } }, dataDir }),
    getTelemetrySummary: () => ({ enabled: true, sessions: 2 })
  })

  const defaultCollect = createSupportBundle({ ...deps, maxLogLines: 5 }).collect()
  const defaultNames = defaultCollect.entries.map((entry) => entry.name)
  assert(!defaultNames.some((name) => name.startsWith('logs/')), '默认不得包含日志')
  assertEq(defaultCollect.includesLogs, false, '默认 includesLogs=false')
  const defaultAll = defaultCollect.entries.map((entry) => entry.content).join('\n')
  assert(!defaultAll.includes(secret), '默认包不得出现密钥')
  assert(!defaultAll.includes(dataDir), '默认包不得出现绝对数据目录')
  assert(defaultAll.includes('includeLogs=false'), 'README 应写明不含日志')

  const withLogs = createSupportBundle({ ...deps, maxLogLines: 5 }).collect({ includeLogs: true })
  const logEntry = withLogs.entries.find((entry) => entry.name.startsWith('logs/'))
  assert(Boolean(logEntry), '勾选后应有日志条目')
  assert(logEntry.content.includes('line 39'), '应保留尾部行')
  assert(!logEntry.content.includes('line 20'), '超出窗口的旧行应截断')
  assert(!logEntry.content.includes('个人笔记正文'), '含正文的行必须整行替换')
  assert(logEntry.content.includes('<REDACTED_LINE'), '正文行替换应可识别')
  assert(!logEntry.content.includes(secret), '日志里的密钥也要脱敏')
  return `默认 ${defaultCollect.entries.length} 条目；含日志 ${withLogs.logFiles} 份`
})

// ── T4 端到端：build → 解压 zip → 逐 entry 断言无密钥/无路径 ──
await r.check('T4', '端到端：解压 zip 后无密钥/PII；entry 名安全；临时文件已清理', async () => {
  const dataDir = makeDataDir('e2e')
  const secret = 'sk-e2esecretekey1234567890'
  writeFileSync(join(dataDir, 'logs', 'main.log'), 'ok\n' + secret + '\n', 'utf8')
  writeFileSync(join(dataDir, 'plugin-audit.log'), '{"action":"install","id":"demo","ok":true}\n', 'utf8')
  const bundle = createSupportBundle({
    ...makeDeps(dataDir, {
      getConfig: () => ({ apiKey: secret, path: 'C:\\Users\\alice\\secret.txt' })
    })
  })
  const zipPath = join(TMP, 'e2e', 'diag.zip')
  const result = bundle.build(zipPath, { includeLogs: false })
  assert(existsSync(zipPath), 'zip 应生成')
  assert(result.bytes > 0, 'zip 字节数')
  assert(!result.entries.some((name) => name.includes('\\')), 'entry 名不得含反斜杠')
  const zip = new AdmZip(zipPath)
  const entries = zip.getEntries()
  assert(entries.length >= 4, 'zip 应含多个条目')
  const joined = entries.map((entry) => entry.getData().toString('utf8')).join('\n')
  assert(!joined.includes(secret), '解压后不得出现密钥')
  assert(!joined.includes('C:\\Users\\alice'), '解压后不得出现用户路径')
  assert(joined.includes('<PATH>'), '路径应替换')
  const leftovers = readdirSync(join(TMP, 'e2e')).filter((name) => name.includes('.tmp-'))
  assertEq(leftovers.length, 0, '不应残留临时文件')

  // 第二次：勾选日志后 zip 内应出现 logs entry
  const withLogs = bundle.build(join(TMP, 'e2e', 'diag-logs.zip'), { includeLogs: true })
  assert(withLogs.includesLogs === true, 'includesLogs 回执')
  const zip2 = new AdmZip(withLogs.zipPath)
  assert(zip2.getEntries().some((entry) => entry.entryName.startsWith('logs/')), '含日志模式应有 logs entry')
  return `解压 ${entries.length} 条目，无密钥/路径泄漏`
})

// ── T5 异常路径：配置读取抛错、数据目录缺失都不能炸 ──
await r.check('T5', '异常：getConfig 抛错路径要脱敏；数据目录缺失仍能出包', async () => {
  const errorBundle = createSupportBundle({
    ...makeDeps(join(TMP, 'missing-dir'), {
      getConfig: () => {
        throw new Error('读取 C:\\Users\\alice\\config.json 失败')
      }
    })
  })
  const collected = errorBundle.collect()
  const config = collected.entries.find((entry) => entry.name === 'config.redacted.json')
  assert(config, '应有 config 条目')
  assert(!config.content.includes('C:\\Users\\alice'), '异常信息里的路径也要脱敏')
  assert(config.content.includes('<PATH>'), '异常信息应替换路径')

  const missing = createSupportBundle(makeDeps(join(TMP, 'not-exist'))).collect()
  assert(missing.entries.some((entry) => entry.name === 'meta.json'), '缺目录应有 meta')
  assert(missing.entries.some((entry) => entry.name === 'README.txt'), '缺目录应有 README')
  return '异常路径脱敏 + 缺目录可出包'
})

// ── T6 IPC：includeLogs 透传、参数校验、取消/失败、并发单飞 ──
await r.check('T6', 'IPC：includeLogs 透传；非法参数 VALIDATION_ERROR；并发 CONFLICT', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const built = []
  let mode = 'ok'
  let resolveChoose = null
  const choosePromise = new Promise((resolve) => {
    resolveChoose = resolve
  })
  registerDiagnosticsIpc(fakeIpc, {
    defaultFileName: () => 'diag.zip',
    defaultDir: () => 'C:/tmp',
    chooseSavePath: () => (mode === 'deferred' ? choosePromise : Promise.resolve(mode === 'cancel' ? null : 'C:/tmp/diag.zip')),
    build: (path, options) => {
      if (mode === 'throw') throw new Error('磁盘满')
      built.push({ path, options })
      return {
        zipPath: path,
        entries: ['meta.json'],
        bytes: 10,
        redactions: 2,
        logFiles: options.includeLogs ? 1 : 0,
        auditLines: 0,
        includesTelemetry: false,
        includesLogs: options.includeLogs
      }
    }
  })
  assertEq(handlers.size, 1, '注册一条通道')
  const handler = handlers.get(DIAGNOSTICS_CHANNELS.exportBundle)

  const ok = await handler({ sender: 'fake' }, { includeLogs: true })
  assertEq(ok.ok, true, '成功 ok')
  assertEq(built[0].options.includeLogs, true, 'includeLogs 应透传给 build')

  const bad = await handler({ sender: 'fake' }, { includeLogs: 'yes' })
  assertEq(bad.ok, false, '非法参数应失败')
  assertEq(bad.error.code, 'VALIDATION_ERROR', '参数错误码')

  const badShape = await handler({ sender: 'fake' }, 'logs')
  assertEq(badShape.ok, false, '非对象参数应失败')

  mode = 'cancel'
  const cancelled = await handler({ sender: 'fake' }, {})
  assertEq(cancelled.ok, true, '取消也 ok')
  assertEq(cancelled.data, null, '取消返回 null')

  mode = 'throw'
  const failed = await handler({ sender: 'fake' }, {})
  assertEq(failed.ok, false, '失败 ok:false')
  assertEq(failed.error.code, 'DB_ERROR', '失败码 DB_ERROR')

  // 并发单飞：第一单卡在保存框时，第二单必须 CONFLICT
  mode = 'deferred'
  const first = handler({ sender: 'fake' }, {})
  const second = await handler({ sender: 'fake' }, {})
  assertEq(second.ok, false, '并发第二单应失败')
  assertEq(second.error.code, 'CONFLICT', '并发错误码 CONFLICT')
  resolveChoose('C:/tmp/diag2.zip')
  const firstResult = await first
  assertEq(firstResult.ok, true, '第一单应成功')
  return '透传/校验/取消/失败/并发 五态'
})

// ── T7 接线静态核对：入口、preload、页面勾选都在 ──
await r.check('T7', '接线：宿主注册/preload/运行日志页勾选与调用', async () => {
  const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
  assert(read('electron/main/index.ts').includes('registerDiagnosticsIpc('), '宿主应注册诊断包 IPC')
  const preload = read('electron/preload/index.ts')
  assert(preload.includes("'diagnostics:export'"), 'preload 应暴露导出通道')
  assert(preload.includes('includeLogs'), 'preload 应支持 includeLogs')
  const logs = read('src/views/Logs.vue')
  assert(logs.includes('diagnostics.exportBundle'), '运行日志页应调用导出')
  assert(logs.includes('includeLogs'), '页面应把 includeLogs 传给宿主')
  assert(logs.includes('可能含正文'), '页面应提示日志可能含正文')
  return '宿主/preload/页面（含勾选与提示）都在'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-support-bundle.json'), result)
console.log('结果已写入 test/accept-result-support-bundle.json')
process.exit(ok ? 0 : 1)
