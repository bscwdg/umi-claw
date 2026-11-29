// test/version-diff.accept.mjs —— 版本逐行对比（纯函数，打真源码）
//
// 为什么要测：内容中心「版本历史」原先只能逐版看全文，用户要自己肉眼比对；
// 新增的「对比当前」靠 diffLines 计算。这个 LCS 实现一旦错位，界面会显示错行的 +/-，
// 比没有对比更误导，所以按真源码锁行为。

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/ui/versionDiff.ts', 'marketing-version-diff.mjs')
const { diffLines, diffStats, DIFF_MAX_LINES } = await import(pathToFileURL(modPath).href)

const r = new Recorder('version-diff（内容中心版本对比：逐行 diff）')

try {
  await r.check('D1', '完全相同：全是 same、没有 add/del', async () => {
    const rows = diffLines('第一行\n第二行', '第一行\n第二行')
    assertEq(rows.length, 2, '行数一致')
    assert(rows.every((row) => row.type === 'same'), '没有改动行')
    const stats = diffStats(rows)
    assertEq(stats.added, 0, '无新增')
    assertEq(stats.removed, 0, '无删除')
    return 'same=2'
  })

  await r.check('D2', '改一行：旧行标 del、新行标 add，公共行保留', async () => {
    const rows = diffLines('A\nB\nC', 'A\nB2\nC')
    const dels = rows.filter((row) => row.type === 'del').map((row) => row.text)
    const adds = rows.filter((row) => row.type === 'add').map((row) => row.text)
    assertEq(dels.join(','), 'B', '被替换的旧行是 del')
    assertEq(adds.join(','), 'B2', '新行是 add')
    assert(rows.some((row) => row.type === 'same' && row.text === 'A'), '公共行 A 保留')
    assert(rows.some((row) => row.type === 'same' && row.text === 'C'), '公共行 C 保留')
    const stats = diffStats(rows)
    assertEq(stats.added, 1, '+1')
    assertEq(stats.removed, 1, '-1')
    return '+1/-1'
  })

  await r.check('D3', '纯新增 / 纯删除', async () => {
    const added = diffLines('A', 'A\nB\nC')
    assertEq(diffStats(added).added, 2, '新增两行')
    assertEq(diffStats(added).removed, 0, '没有删除')
    const removed = diffLines('A\nB\nC', 'A')
    assertEq(diffStats(removed).added, 0, '没有新增')
    assertEq(diffStats(removed).removed, 2, '删两行')
    // 空内容边界：全空 → 空 diff；空 → 有内容 → 全 add
    assertEq(diffLines('', '').length, 0, '两边都空没有行')
    assertEq(diffStats(diffLines(null, '只有一行')).added, 1, 'null 当空串处理')
    return '新增/删除/空边界正确'
  })

  await r.check('D4', 'CRLF 归一化 + 顺序稳定（同一输入两次结果一致）', async () => {
    const a = diffLines('A\r\nB\r\n', 'A\nB\nC')
    assertEq(a.filter((row) => row.type === 'add').map((row) => row.text).join(','), 'C', 'CRLF 不影响行匹配')
    const first = diffLines('x\ny\nz', 'x\nZ\nz')
    const second = diffLines('x\ny\nz', 'x\nZ\nz')
    assertEq(JSON.stringify(first), JSON.stringify(second), '同一输入结果稳定')
    return 'CRLF 归一'
  })

  await r.check('D5', `超长内容（>${DIFF_MAX_LINES} 行）降级成提示，不做 DP`, async () => {
    const long = new Array(DIFF_MAX_LINES + 5).fill('line').join('\n')
    const rows = diffLines(long, `${long}\n新增一行`)
    assertEq(rows.length, 1, '只返回一条提示行')
    assertEq(rows[0].type, 'same', '提示行不算改动')
    assert(rows[0].text.includes('跳过逐行对比'), '提示要说明降级原因')
    assertEq(diffStats(rows).added, 0, '降级不虚报新增')
    return '超长降级'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-version-diff.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
