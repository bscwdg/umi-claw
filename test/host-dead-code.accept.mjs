// test/host-dead-code.accept.mjs —— C 宿主契约债：死代码清理（2026-12-02）
//
// D1 死导出已删除：database 单例读取/重置、gateway abort 判别、hostBridge 的 plugins/consent 包装。
// D2 保留导出不误删：configureDatabaseClient / GATEWAY_ABORT_REASON / hostBridge 四个域入口。
// D3 真实 UI 入口可加载：hostBridge bundle 后只有 4 个函数。
// D4 文档：PLAN 记录 C 死代码清理。
//
// 用法：node test/host-dead-code.accept.mjs

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const r = new Recorder('host-dead-code')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

const BANNED = [
  'getDatabaseClient',
  'resetDatabaseClient',
  'configureDatabaseClient',
  'isGatewayAbortedError',
  'pluginsApi',
  'consentApi'
]

function sourceFiles() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
      const rel = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (['node_modules', '.tmp', 'dist', 'dist-electron', 'data'].includes(entry.name)) continue
        walk(rel)
      } else if (/\.(ts|tsx|vue|mjs|cjs)$/.test(entry.name)) {
        // 本测试自身含 BANNED 字面量，不作为被测源码
        if (rel.endsWith('host-dead-code.accept.mjs')) continue
        out.push(rel)
      }
    }
  }
  for (const dir of ['electron', 'plugins', 'src', 'test']) walk(dir)
  return out
}

await r.check('D1', '死导出已删除（全仓源码零命中，防只扫三文件假绿）', () => {
  const files = sourceFiles()
  assert(files.length > 300, `扫描文件数足够（${files.length}）`)
  for (const rel of files) {
    const src = read(rel)
    for (const name of BANNED) {
      assert(!new RegExp(`\\b${name}\\b`).test(src), `${rel} 不应再出现 ${name}`)
    }
  }
  return `死导出零命中（${files.length} 文件）✓`
})

await r.check('D2', '保留导出不误删：database 配置 / gateway abort 常量 / hostBridge 入口', () => {
  const db = read('electron/main/database/database.ts')
  assert(!/configureDatabaseClient|getDatabaseClient|resetDatabaseClient|let singleton/.test(db), 'database 单例/死读取全部删除')
  const gateway = read('electron/main/gatewayClient.ts')
  assert(/export \{ GATEWAY_ABORT_REASON/.test(gateway), 'GATEWAY_ABORT_REASON 仍导出')
  const bridge = read('plugins/shared/hostBridge.ts')
  for (const name of ['workApi', 'marketingApi', 'clawApi', 'shellApi']) {
    assert(new RegExp(`export function ${name}\\(`).test(bridge), `hostBridge 保留 ${name}`)
  }
  return '保留导出 ✓'
})

await r.check('D3', 'hostBridge 真实 bundle：仅 4 个域入口，无 plugins/consent 包装', async () => {
  const mod = await import(
    pathToFileURL(bundleEntry('plugins/shared/hostBridge.ts', 'c-host-bridge.mjs')).href
  )
  assertDeepEq(Object.keys(mod).sort(), ['clawApi', 'marketingApi', 'shellApi', 'workApi'], 'hostBridge 导出精确')
  for (const name of ['pluginsApi', 'consentApi']) {
    assert(!(name in mod), `hostBridge 不再导出 ${name}`)
  }
  return 'hostBridge 精确入口 ✓'
})

await r.check('D4', '文档：PLAN 记录 C 死代码清理', () => {
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/\*\*C 宿主契约债：死代码清理 ✅ 2026-12-02\*\* — 删除 6 个无调用方宿主导出/.test(plan), 'PLAN 精确记录 6 个死导出与 ✅')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-host-dead-code.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
