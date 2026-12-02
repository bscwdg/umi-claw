// test/plugin-log-sink.accept.mjs —— B/C8 运营最小集：插件日志落盘
//
// L1 写入/读取：按 [plugin:<id>] 路由到 <id>.log，带 ISO 时间戳。
// L2 脱敏：ANSI 去掉，sk-/Bearer/apiKey/token/password 值抹掉，多行逐行落盘。
// L3 截断：单行超长截到 2000 字符 + 省略号。
// L4 轮转：超 maxBytes 轮转 .1，最多保留 maxFiles 份。
// L5 非法 id（../、盘符、空格）归到 host.log，不越出 logDir。
// L6 pluginRuntime 接线：创建 sink 并包住 logger。
//
// 用法：node test/plugin-log-sink.accept.mjs

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('electron/main/services/pluginLogSink.ts', 'c-log-sink.mjs')).href)
const r = new Recorder('plugin-log-sink')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function tmpSink(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'umi-plug-log-'))
  const sink = mod.createPluginLogSink({ logDir: join(root, 'logs'), ...options })
  return { root, sink }
}

await r.check('L1', '按插件路由写入/读取，带时间戳', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:alpha] hello')
    sink.append('[plugin:beta] world')
    const alpha = sink.read('alpha')
    assert(/^\d{4}-\d{2}-\d{2}T/.test(alpha), 'ISO 时间戳前缀')
    assert(alpha.includes('[plugin:alpha] hello'), '内容写入')
    assert(!alpha.includes('world'), '不串插件')
    assert(sink.read('beta').includes('world'), 'beta 独立文件')
    assertEq(sink.filePath('alpha'), join(root, 'logs', 'alpha.log'), '路径可预期')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '写入/读取 ✓'
})

await r.check('L2', '脱敏：ANSI / sk- / Bearer / apiKey / token / 多行', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:alpha] \u001b[31mred\u001b[0m sk-abc123 Bearer abcdefgh12345678 apiKey=secret123 token: tok_98765432')
    sink.append('[plugin:alpha] {"apiKey":"jsonsecret123","access_token":"acctok123456"}')
    sink.append('[plugin:alpha] "password": "correct horse" GITHUB_TOKEN=ghp_abcdef123456')
    sink.append('[plugin:alpha] password=correct horse')
    sink.append('[plugin:alpha] first\n2020-01-01 fake timestamps')
    const text = sink.read('alpha')
    assert(!text.includes('\u001b['), 'ANSI 已去除')
    for (const secret of ['abc123', 'abcdefgh12345678', 'secret123', 'tok_98765432', 'jsonsecret123', 'acctok123456', 'correct horse', 'ghp_abcdef123456']) {
      assert(!text.includes(secret), `敏感值不落盘: ${secret}`)
    }
    const lines = text.split('\n').filter(Boolean)
    assert(lines.every((line) => /^\d{4}-\d{2}-\d{2}T/.test(line)), '每行都有时间戳（防伪造行首）')
    assert(text.includes('2020-01-01 fake timestamps'), '多行逐行落盘')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '脱敏 ✓'
})

await r.check('L3', '超长行截断到 2000 + 省略号', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:alpha] ' + 'x'.repeat(5000))
    const body = sink.read('alpha').split('\n').filter(Boolean)[0]
    const line = body.slice(body.indexOf('] ') + 2)
    assert(line.length <= 2001, '整行截断上限 2000+省略号')
    assert(line.endsWith('…'), '省略号结尾')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '截断 ✓'
})

await r.check('L4', '按大小轮转，保留 maxFiles 份', () => {
  const { root, sink } = tmpSink({ maxBytes: 200, maxFiles: 2 })
  try {
    for (let i = 0; i < 20; i++) sink.append(`[plugin:alpha] line-${i}-` + 'y'.repeat(40))
    const files = readdirSync(join(root, 'logs')).filter((f) => f.startsWith('alpha.log'))
    assert(existsSync(join(root, 'logs', 'alpha.log.1')), '发生轮转 .1')
    assert(files.length <= 3, '最多当前 + 2 份历史')
    assert(sink.read('alpha').includes('line-19'), '最新行在当前文件')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '轮转 ✓'
})

await r.check('L5', '非法 id 归 host.log，不越出 logDir', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:../evil] nope')
    sink.append('[plugin:C:\\x] nope2')
    sink.append('[plugin:a b] nope3')
    assert(sink.read('host').includes('nope'), '归 host.log')
    assert(!existsSync(join(root, 'evil.log')), '未生成 ../evil')
    assertEq(sink.filePath('../evil'), join(root, 'logs', 'host.log'), '非法 id 路径归一')
    const files = readdirSync(join(root, 'logs'))
    assert(files.every((f) => f === 'host.log'), '目录只有 host.log')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'id 安全 ✓'
})

await r.check('L6', 'createPluginLogger 双写：raw logger + sink 都收到', () => {
  const raw = []
  const sinkCalls = []
  const logger = mod.createPluginLogger(
    (line) => raw.push(line),
    { append: (line) => sinkCalls.push(line) }
  )
  logger('[plugin:alpha] hello')
  assertDeepEq(raw, ['[plugin:alpha] hello'], 'raw logger 收到')
  assertDeepEq(sinkCalls, ['[plugin:alpha] hello'], 'sink 收到')
  const src = read('electron/main/services/pluginRuntime.ts')
  assert(src.includes('createPluginLogger(rawDeps.logger, pluginLogSink)'), 'runtime 用 helper 双写')
  assert(src.includes('onError:'), 'sink 首次失败告警')
  return '双写 ✓'
})

await r.check('L7', 'listPluginLogFiles / removePluginLogs 含轮转文件', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:alpha] a')
    sink.append('[plugin:beta] b')
    writeFileSync(sink.filePath('alpha') + '.1', 'old')
    assertEq(mod.listPluginLogFiles(join(root, 'logs'), 'alpha').length, 2, '当前 + 轮转')
    mod.removePluginLogs(join(root, 'logs'), 'alpha')
    assertEq(mod.listPluginLogFiles(join(root, 'logs'), 'alpha').length, 0, '全部删除')
    assert(existsSync(sink.filePath('beta')), '不误删其它插件')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '日志清理 ✓'
})

await r.check('L8', '生产接线：子进程输出、卸载清理、诊断包收录', () => {
  const sup = read('electron/main/kernel/pluginSupervisor.ts')
  assert(sup.includes('spec.onLog') && sup.includes('onLog: (line: string) => this.opts.logger?.'), '子进程输出转发 logger')
  const installer = read('electron/main/services/pluginInstaller.ts')
  assert(installer.includes("removePluginLogs(join(dataDir, 'logs', 'plugins'), pluginId)"), '卸载 keepData=false 清日志')
  const bundle = read('electron/main/services/supportBundle.ts')
  assert(bundle.includes('walk(dir, 1)') && bundle.includes('.log(?:'), '诊断包递归收 logs/plugins 与 .log.N')
  return '接线 ✓'
})

await r.check('L9', 'PII 保留期：过期日志清理，新日志保留', () => {
  const { root, sink } = tmpSink()
  try {
    sink.append('[plugin:alpha] old')
    sink.append('[plugin:beta] fresh')
    const day = 24 * 60 * 60 * 1000
    const old = new Date(Date.now() - 8 * day)
    const recent = new Date(Date.now() - 3 * day)
    utimesSync(sink.filePath('alpha'), old, old)
    writeFileSync(sink.filePath('alpha') + '.1', 'old-rotated')
    utimesSync(sink.filePath('alpha') + '.1', old, old)
    utimesSync(sink.filePath('beta'), recent, recent)
    // 不传 retentionDays：锁默认 7 天（3 天保留、8 天删除）
    const removed = mod.purgeOldPluginLogs(join(root, 'logs'))
    assertEq(removed, 2, '过期当前+轮转都删')
    assert(!existsSync(sink.filePath('alpha')), '过期文件删除')
    assert(existsSync(sink.filePath('beta')), '新日志保留')
    const src = read('electron/main/services/pluginRuntime.ts')
    assert(src.includes('purgeOldPluginLogs(join(deps.dataDir(), \'logs\', \'plugins\'))'), 'runtime 启动时按默认保留期清理')
    assert(src.includes("join(deps.dataDir(), 'logs', 'plugins')"), '按 dataDir 日志目录清理')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '保留期清理 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-log-sink.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
