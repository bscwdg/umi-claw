// test/chunk-dedupe.accept.mjs —— M2a：流式增量去重（同 streamId 的 index 必须严格递增）
//
// 为什么值得单独一套：增量是「拼接」语义，重复一帧会让正文多出半句，
// 而这种 bug 只在「重载 / 双订阅」时出现，手工很难稳定复现；纯函数打真源码最省事。
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/ui/chunkDedupe.ts', 'marketing-chunk-dedupe.mjs')
const { createChunkGate } = await import(pathToFileURL(modPath).href)

const r = new Recorder('chunk-dedupe（M2a：增量去重——同 streamId 的 index 严格递增）')

try {
  await r.check('M2a-R1', '重复 index 被丢弃（重放只收到一次，不重复拼内容）', async () => {
    const gate = createChunkGate()
    assertEq(gate.accept('s1', 0), true, '第 1 帧放行')
    assertEq(gate.accept('s1', 1), true, '第 2 帧放行')
    assertEq(gate.accept('s1', 1), false, '同 index 重放必须丢弃（否则正文多一句）')
    assertEq(gate.accept('s1', 0), false, '更早的 index 也必须丢弃')
    assertEq(gate.accept('s1', 2), true, '继续按序放行')
    return '重复/回退均丢弃'
  })

  await r.check('M2a-R2', '不同 streamId 互不影响（三路并行/顾问+扫描同时跑不串台）', async () => {
    const gate = createChunkGate()
    assertEq(gate.accept('a', 0), true, 'a 首帧')
    assertEq(gate.accept('b', 0), true, 'b 首帧不受 a 影响')
    assertEq(gate.accept('a', 0), false, 'a 重复仍丢')
    assertEq(gate.accept('b', 1), true, 'b 继续')
    return '按 streamId 独立计水位'
  })

  await r.check('M2a-R3', 'reset/clear 释放水位：同一 streamId 重开后能重新从 0 收', async () => {
    const gate = createChunkGate()
    gate.accept('s', 0)
    gate.accept('s', 1)
    gate.reset('s')
    assertEq(gate.accept('s', 0), true, 'reset 后重新从 0 收')
    gate.accept('x', 5)
    gate.clear()
    assertEq(gate.accept('x', 0), true, 'clear 后所有水位清零')
    return 'reset/clear 生效'
  })

  await r.check('M2a-R4', '字段缺失时保守放行、空 streamId 拒绝（不吞内容也不误收）', async () => {
    const gate = createChunkGate()
    assertEq(gate.accept('s', undefined), true, 'index 缺失 → 放行（不吞内容）')
    assertEq(gate.accept('s', 'abc'), true, 'index 非数字 → 放行')
    assertEq(gate.accept('', 0), false, '空 streamId → 拒绝（无法归属的帧不该进任何面板）')
    return '缺字段不吞、空 id 不误收'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-chunk-dedupe.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
