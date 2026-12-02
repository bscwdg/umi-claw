// test/startup-gateway-port.accept.mjs —— C 小债：index.ts 拆分第三刀（Gateway 实例锁端口解析）
//
// 锁文件解析从 index.ts 抽到 startup/gatewayPort.ts 后的行为锁：
// G1 无锁目录 → undefined
// G2 认实例锁、排除 gateway.state.lock
// G3 stateDir 不匹配（跨数据目录）忽略
// G4 PID 不存活忽略（注入 isProcessAlive）
// G5 多锁取 startTime 最新
// G6 坏 JSON / 缺 pid/port 忽略
// G7 index 接线：只注入 dataDir/configDir，行数继续下降
//
// 用法：node test/startup-gateway-port.accept.mjs

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/gatewayPort.ts', 'c-gateway-port.mjs')).href
)
const r = new Recorder('startup-gateway-port')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function makeLockDir() {
  const root = mkdtempSync(join(tmpdir(), 'umi-gw-port-'))
  const configDir = join(root, 'config', '.openclaw')
  const lockDir = join(configDir, 'tmp', 'openclaw')
  mkdirSync(lockDir, { recursive: true })
  return { root, configDir, lockDir }
}
function writeLock(lockDir, file, lock) {
  writeFileSync(join(lockDir, file), typeof lock === 'string' ? lock : JSON.stringify(lock), 'utf8')
}

await r.check('G1', '无锁目录 → undefined', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-gw-none-'))
  try {
    const configDir = join(root, 'config', '.openclaw')
    assertEq(mod.readActualGatewayPort({ configDir }), undefined, '无目录 undefined')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '无锁目录 ✓'
})

await r.check('G2', '认实例锁、排除 gateway.state.lock；坏 JSON/缺 pid/port 忽略', () => {
  const { root, configDir, lockDir } = makeLockDir()
  try {
    const stateDir = configDir.replace(/\\/g, '/')
    // state.lock 的 startTime 故意最新：若没排除，会盖掉实例锁端口
    writeLock(lockDir, 'gateway.state.lock', { pid: process.pid, port: 9999, stateDir, startTime: 100 })
    writeLock(lockDir, 'gateway.abc123.lock', { pid: process.pid, port: 3214, stateDir, startTime: 2 })
    writeLock(lockDir, 'gateway.bad.lock', '{not-json')
    writeLock(lockDir, 'gateway.noport.lock', { pid: process.pid, stateDir, startTime: 3 })
    writeLock(lockDir, 'gateway.nopid.lock', { port: 7777, stateDir, startTime: 4 })
    const port = mod.readActualGatewayPort({
      configDir,
      isProcessAlive: () => true
    })
    assertEq(port, 3214, '读到实例锁端口，排除 state/坏锁')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '锁过滤 ✓'
})

await r.check('G2b', '缺 stateDir 的旧锁放行（有值才比较）', () => {
  const { root, configDir, lockDir } = makeLockDir()
  try {
    writeLock(lockDir, 'gateway.nostate.lock', { pid: process.pid, port: 6000, startTime: 5 })
    const port = mod.readActualGatewayPort({
      configDir,
      isProcessAlive: () => true
    })
    assertEq(port, 6000, '缺 stateDir 的锁按放行处理')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '缺 stateDir 放行 ✓'
})

await r.check('G3', 'stateDir 不匹配（跨数据目录）忽略', () => {
  const { root, configDir, lockDir } = makeLockDir()
  try {
    writeLock(lockDir, 'gateway.other.lock', {
      pid: 100,
      port: 4000,
      stateDir: 'D:/other/config/.openclaw',
      startTime: 1
    })
    const port = mod.readActualGatewayPort({
      configDir,
      isProcessAlive: () => true
    })
    assertEq(port, undefined, '别的 stateDir 不认')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'stateDir 过滤 ✓'
})

await r.check('G4', 'PID 不存活忽略（注入假 isProcessAlive）', () => {
  const { root, configDir, lockDir } = makeLockDir()
  try {
    writeLock(lockDir, 'gateway.dead.lock', {
      pid: 999999,
      port: 5000,
      stateDir: configDir.replace(/\\/g, '/'),
      startTime: 1
    })
    const dead = mod.readActualGatewayPort({ configDir, isProcessAlive: () => false })
    assertEq(dead, undefined, '死 PID 不认')
    const alive = mod.readActualGatewayPort({ configDir, isProcessAlive: () => true })
    assertEq(alive, 5000, '活 PID 认')

    // 默认存活实现（不注入）：死 PID 不认、当前进程 PID 认
    const defaultDead = mod.readActualGatewayPort({ configDir })
    assertEq(defaultDead, undefined, '默认实现不认死 PID')
    writeLock(lockDir, 'gateway.self.lock', {
      pid: process.pid,
      port: 5001,
      stateDir: configDir.replace(/\\/g, '/'),
      startTime: 9
    })
    const defaultAlive = mod.readActualGatewayPort({ configDir })
    assertEq(defaultAlive, 5001, '默认实现认当前进程 PID')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return 'PID 存活 ✓'
})

await r.check('G5', '多锁取 startTime 最新', () => {
  const { root, configDir, lockDir } = makeLockDir()
  try {
    const stateDir = configDir.replace(/\\/g, '/')
    writeLock(lockDir, 'gateway.old.lock', { pid: 1, port: 3001, stateDir, startTime: 10 })
    writeLock(lockDir, 'gateway.new.lock', { pid: 2, port: 3002, stateDir, startTime: 20 })
    writeLock(lockDir, 'gateway.mid.lock', { pid: 3, port: 3003, stateDir, startTime: 15 })
    const port = mod.readActualGatewayPort({
      configDir,
      isProcessAlive: () => true
    })
    assertEq(port, 3002, '最新 startTime')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '最新锁 ✓'
})

await r.check('G6', 'index 接线：只注入 dataDir/configDir，行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/gatewayPort'"), 'index 引入 gatewayPort')
  assert(/readActualGatewayPort\(\{\s*configDir: openClawPaths\.configDir\(configManager\.getDataDir\(\)\)/.test(index), 'index 注入精确 configDir（不是 portableHome）')
  assert(!/function readActualGatewayPort/.test(index), '旧实现已移出')
  assert(!/function isProcessAlive/.test(index), '旧存活判定已移出')
  const lines = index.replace(/\n$/, '').split('\n').length
  assert(lines <= 2313, `index 行数继续下降（${lines} <= 2313）`)
  return `index 第三刀（${lines} 行）✓`
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-gateway-port.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
