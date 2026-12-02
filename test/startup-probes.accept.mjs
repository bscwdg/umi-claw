// test/startup-probes.accept.mjs —— C 小债：index.ts 拆分第五刀（启动期 E2E 探针）
//
// P1 都不命中 → false，不写文件
// P2 UMI_STARTUP_PROBE → true，写 startup-probe.json 并 app.quit
// P3 UMI_INSTALL_PROBE 缺包 → true，写 ok:false 的 install-probe.json，app.quit
// P4 UMI_ISOLATION_PROBE 缺 main → true，写 ok:false 的 isolation-probe.json，app.quit
// P5 index 接线：单次 runStartupProbes 调用、旧三块移出、行数继续下降
//
// 用法：node test/startup-probes.accept.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/probes.ts', 'c-probes.mjs', { externals: ['adm-zip'] })).href
)
const r = new Recorder('startup-probes')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

async function run(env, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'umi-probes-'))
  const quit = []
  const deps = {
    app: {
      isPackaged: false,
      getVersion: () => '5.0.0-test',
      getPath: () => join(root, 'user-data'),
      getAppPath: () => root,
      quit: () => quit.push(true)
    },
    env,
    utilityProcess: { fork: () => ({ postMessage() {}, kill() {} }) },
    resourcesPath: join(root, 'resources'),
    dirname: join(root, 'main'),
    cwd: root,
    ...overrides
  }
  const handled = await mod.runStartupProbes(deps)
  return { root, quit, handled }
}

await r.check('P1', '都不命中 → false，不写文件', async () => {
  const { root, quit, handled } = await run({})
  try {
    assertEq(handled, false, '未命中探针')
    assertEq(quit.length, 0, '不退出')
    assert(!existsSync(join(root, 'user-data', 'startup-probe.json')), '不写 startup-probe.json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '无探针 ✓'
})

await r.check('P2', 'UMI_STARTUP_PROBE → true，写 startup-probe.json 并 quit', async () => {
  const { root, quit, handled } = await run({ UMI_STARTUP_PROBE: '1' })
  try {
    assertEq(handled, true, '命中 startup 探针')
    assertEq(quit.length, 1, 'quit 一次')
    const file = join(root, 'user-data', 'startup-probe.json')
    assert(existsSync(file), '写 startup-probe.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    assertEq(data.ok, true, 'ok')
    assertEq(data.version, '5.0.0-test', 'version 来自 app.getVersion')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'startup 探针 ✓'
})

await r.check('P3', 'UMI_INSTALL_PROBE 缺包 → true，写 ok:false install-probe.json', async () => {
  const { root, quit, handled } = await run({ UMI_INSTALL_PROBE: '1' })
  try {
    assertEq(handled, true, '命中 install 探针')
    assertEq(quit.length, 1, 'quit 一次')
    const file = join(root, 'user-data', 'install-probe.json')
    assert(existsSync(file), '写 install-probe.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    assertEq(data.ok, false, 'ok:false')
    assert(/UMI_INSTALL_PACKAGE/.test(data.error), '错误说明缺包')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'install 探针 ✓'
})

await r.check('P4', 'UMI_ISOLATION_PROBE 缺 main → true，写 ok:false isolation-probe.json', async () => {
  const { root, quit, handled } = await run({ UMI_ISOLATION_PROBE: '1' })
  try {
    assertEq(handled, true, '命中 isolation 探针')
    assertEq(quit.length, 1, 'quit 一次')
    const file = join(root, 'user-data', 'isolation-probe.json')
    assert(existsSync(file), '写 isolation-probe.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    assertEq(data.ok, false, 'ok:false')
    assert(/UMI_ISOLATION_MAIN/.test(data.error), '错误说明缺 main')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'isolation 探针 ✓'
})

await r.check('P5', 'index 接线：单次调用 + 旧三块移出 + 行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/probes'"), 'index 引入 probes')
  assertEq((index.match(/await runStartupProbes\(/g) ?? []).length, 1, '只调用一次')
  assert(!index.includes("if (process.env.UMI_STARTUP_PROBE === '1')"), '旧 startup 探针移出')
  assert(!index.includes("process.env.UMI_INSTALL_PROBE === '1'"), '旧 install 探针移出')
  assert(!index.includes("process.env.UMI_ISOLATION_PROBE === '1'"), '旧 isolation 探针移出')
  const lines = index.replace(/\n$/, '').split('\n').length
  assert(lines <= 2070, `index 行数继续下降（${lines} <= 2070）`)
  return `index 第五刀（${lines} 行）✓`
})

await r.check('P6', '三个 env 同设：startup 探针优先，只写 startup-probe.json', async () => {
  const { root, quit, handled } = await run({
    UMI_STARTUP_PROBE: '1',
    UMI_INSTALL_PROBE: '1',
    UMI_ISOLATION_PROBE: '1'
  })
  try {
    assertEq(handled, true, '命中探针')
    assertEq(quit.length, 1, 'quit 一次')
    assert(existsSync(join(root, 'user-data', 'startup-probe.json')), '写 startup-probe.json')
    assert(!existsSync(join(root, 'user-data', 'install-probe.json')), '不执行 install 探针')
    assert(!existsSync(join(root, 'user-data', 'isolation-probe.json')), '不执行 isolation 探针')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '探针优先级 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-probes.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
