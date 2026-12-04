// test/startup-user-data.accept.mjs —— C 小债：index.ts 拆分第二刀（userData 定向）
//
// U1 打包便携：exe 旁有 data/ → <exe>/context-data，userData+sessionData 都设。
// U2 打包安装：无 data/ → <appData>/UmiClaw。
// U3 开发探针：三种 PROBE env 走独立 userData；CLAW_DATA_DIR 优先，否则仓库 .probe-user-data/user-data。
// U4 开发普通：仓库 .dev-user-data（原实现只设 userData，不设 sessionData）。
// U5 index 接线：只剩一行注入，且在 requestSingleInstanceLock 之前；行数继续下降。
//
// 用法：node test/startup-user-data.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/userData.ts', 'c-user-data.mjs')).href
)
const r = new Recorder('startup-user-data')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function run(options) {
  const calls = []
  const result = mod.configureUserDataPaths({
    isPackaged: options.isPackaged === true,
    exeDir: 'C:\\Apps\\Umi',
    appData: 'C:\\Users\\u\\AppData\\Roaming',
    exists: (path) => options.hasData === true && /[\\/]data$/.test(path),
    dirname: 'D:\\repo\\out\\main',
    env: options.env ?? {},
    setPath: (kind, value) => calls.push([kind, value])
  })
  return { result, calls }
}

await r.check('U1', '打包便携：exe 旁 data/ → context-data，userData+sessionData', () => {
  const { result, calls } = run({ isPackaged: true, hasData: true })
  assertEq(result.portable, true, 'portable 标记')
  assertEq(result.userData, 'C:\\Apps\\Umi\\context-data', 'decision userData')
  assertDeepEq(calls, [
    ['userData', 'C:\\Apps\\Umi\\context-data'],
    ['sessionData', 'C:\\Apps\\Umi\\context-data']
  ], '两个 setPath')
  return '便携 ✓'
})

await r.check('U2', '打包安装：无 data/ → <appData>/UmiClaw', () => {
  const { result, calls } = run({ isPackaged: true, hasData: false })
  assertEq(result.portable, false, '非便携')
  assertEq(result.userData, 'C:\\Users\\u\\AppData\\Roaming\\UmiClaw', 'decision userData')
  assertEq(calls.length, 2, '两个 setPath')
  assertEq(calls[0][1], 'C:\\Users\\u\\AppData\\Roaming\\UmiClaw', 'userData 指向 AppData')
  return '安装 ✓'
})

await r.check('U3', '开发探针：四种 PROBE env 独立 userData；CLAW_DATA_DIR 优先', () => {
  for (const key of ['UMI_STARTUP_PROBE', 'UMI_ISOLATION_PROBE', 'UMI_INSTALL_PROBE', 'UMI_UI_LOAD_PROBE']) {
    const env = { [key]: '1' }
    const { result, calls } = run({ env })
    assertEq(result.probe, true, `${key} 命中探针`)
    assertEq(result.userData, 'D:\\repo\\.probe-user-data\\user-data', `${key} fallback 精确路径`)
    assertEq(calls.length, 2, `${key} 设两个 path`)
  }
  const withData = run({ env: { UMI_STARTUP_PROBE: '1', CLAW_DATA_DIR: 'D:\\tmp\\claw-data' } })
  assertEq(withData.result.userData, 'D:\\tmp\\claw-data\\user-data', 'CLAW_DATA_DIR 优先')
  return '探针 ✓'
})

await r.check('U4', '开发普通：仓库 .dev-user-data，只设 userData', () => {
  const { result, calls } = run({ env: {} })
  assertEq(result.probe, false, '非探针')
  assert(result.userData.endsWith('.dev-user-data'), 'dev 路径')
  assertDeepEq(calls, [['userData', 'D:\\repo\\.dev-user-data']], '与 node:path join 一致')
  return '开发 ✓'
})

await r.check('U5', 'index 接线：一行注入 + 在单实例锁之前；行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/userData'"), 'index 引入 userData 模块')
  assert(/configureUserDataPaths\(\{/.test(index), 'index 调用 configureUserDataPaths')
  const configureBlock = index.slice(index.indexOf('configureUserDataPaths({'), index.indexOf('// 单实例（4.0.1 P4）'))
  assert(/existsSync/.test(configureBlock) && /__dirname/.test(configureBlock) && /process\.env/.test(configureBlock), '注入 existsSync/__dirname/env（不是空壳调用）')
  assert(!configureBlock.split('\n').every((line) => /^\s*\/\//.test(line) || !line.trim()), '注入未被整段注释')
  assert(!/if \(app\.isPackaged\) \{\n  const exeDir/.test(index), '旧四形态实现已移出')
  const configureAt = index.indexOf('configureUserDataPaths({')
  const lockAt = index.indexOf('requestSingleInstanceLock()')
  assert(configureAt > 0 && lockAt > configureAt, 'userData 定向必须在单实例锁之前')
  const lines = index.replace(/\n$/, '').split('\n').length
  assert(lines <= 2356, `index 行数继续下降（${lines} <= 2356）`)
  return `index 第二刀（${lines} 行）✓`
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-user-data.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
