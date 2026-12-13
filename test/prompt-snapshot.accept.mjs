// test/prompt-snapshot.accept.mjs —— P2-0 业务提示词快照验收（纯 Node，不调模型、不依赖 python）
//
// 为什么测它：eval 报告要能回答「用的哪版提示词」，快照是 P2-3「改坏提示词→门槛变红」的前置。
// 锁三件事：
//   1. 入库快照与当前真实 prompt 函数渲染结果逐字节一致（漂移即红，强制重新生成并随代码提交）；
//   2. 快照 JSON 形状契约（schema/必填字段/sha256 自洽/id 唯一且带插件前缀）；
//   3. 变异可红：改一个 prompt 字 → overallSha256 必变；单条 sha256 与文本不符必被抓。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const r = new Recorder('P2-0 · 提示词快照（漂移检测/形状契约/变异）')
const scriptPath = join(repoRoot, 'tools', 'eval', 'export-prompts.mjs')
const snapshotPath = join(repoRoot, 'tools', 'eval', 'prompts', 'prompt-snapshot.json')
const nodeBin = process.execPath

function runExport(args = []) {
  return spawnSync(nodeBin, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, TEMP: join(repoRoot, 'test', '.tmp'), TMP: join(repoRoot, 'test', '.tmp') }
  })
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

await r.check('S1', 'export 脚本存在且 --check 模式通过（入库快照与真实函数一致）', () => {
  assert(existsSync(scriptPath), 'export-prompts.mjs 必须存在')
  assert(existsSync(snapshotPath), 'prompt-snapshot.json 必须入库（不能只放 test/.tmp）')
  const res = runExport(['--check'])
  assertEq(res.status, 0, `--check 应退出 0（stderr: ${res.stderr || res.stdout}）`)
  assert(res.stdout.includes('提示词快照一致'), '输出一致提示')
})

await r.check('S2', '快照形状契约：schema/字段齐全/sha256 自洽/id 唯一带前缀/无时间戳易变字段', () => {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  assertEq(snapshot.schemaVersion, 1, 'schemaVersion=1')
  assert(Array.isArray(snapshot.entries) && snapshot.entries.length >= 10, `条目数应 ≥10（实际 ${snapshot.entries?.length}）`)
  assertEq(snapshot.count, snapshot.entries.length, 'count 与 entries 长度一致')

  const ids = []
  for (const entry of snapshot.entries) {
    for (const key of ['id', 'kind', 'source', 'title', 'text', 'sha256']) {
      assert(typeof entry[key] === 'string' && entry[key].length > 0, `${entry.id} 缺字段 ${key}`)
    }
    assert(/^(work|marketing)\./.test(entry.id), `${entry.id} 必须带 work./marketing. 插件前缀防冲突`)
    assertEq(entry.sha256, sha256(entry.text), `${entry.id} 的 sha256 必须是其 text 的真实 sha256`)
    assert(entry.text.length > 0, `${entry.id} 文本非空`)
    ids.push(entry.id)
  }
  const duplicated = ids.filter((id, i) => ids.indexOf(id) !== i)
  assertEq(duplicated.length, 0, `id 不得重复：${duplicated.join(',')}`)

  // 整体指纹自洽：按 id 排序的 id:sha256 拼接
  const sorted = [...snapshot.entries].sort((a, b) => (a.id < b.id ? -1 : 1))
  const expectedOverall = sha256(sorted.map((e) => `${e.id}:${e.sha256}`).join('\n'))
  assertEq(snapshot.overallSha256, expectedOverall, 'overallSha256 必须由各条 sha256 推导得出')

  const raw = readFileSync(snapshotPath, 'utf8')
  assert(!/generatedAt|timestamp|Date\.now/i.test(raw), '快照不得含时间戳类易变字段（破坏幂等）')
  assert(raw.endsWith('\n'), '快照以单个 LF 结尾')
})

await r.check('S3', '幂等：重新生成与入库版逐字节一致（无隐藏易变输入）', () => {
  const before = readFileSync(snapshotPath, 'utf8')
  const res = runExport([])
  assertEq(res.status, 0, `重新生成应成功（${res.stderr}）`)
  const after = readFileSync(snapshotPath, 'utf8')
  assertEq(after, before, '重复导出必须逐字节一致')
  // 再跑 check 兜底
  assertEq(runExport(['--check']).status, 0, '重新生成后 --check 仍通过')
})

await r.check('S4', '变异可红：任一条 prompt 文本改一个字 → sha256 与 overall 都变', () => {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  const original = snapshot.entries[0]
  const mutatedText = original.text + '（变异）'
  const mutatedHash = sha256(mutatedText)
  assert(mutatedHash !== original.sha256, '单条文本变化必须改变其 sha256')

  // 模拟漂移：用变异 hash 重算 overall，必然与入库 overall 不同
  const mutatedEntries = snapshot.entries.map((e) =>
    e.id === original.id ? { ...e, text: mutatedText, sha256: mutatedHash } : e
  )
  const sorted = mutatedEntries.sort((a, b) => (a.id < b.id ? -1 : 1))
  const mutatedOverall = sha256(sorted.map((e) => `${e.id}:${e.sha256}`).join('\n'))
  assert(mutatedOverall !== snapshot.overallSha256, '单条漂移必须改变 overallSha256（--check 会变红）')

  // 反向：sha256 与文本不符会被 S2 的自洽断言抓到（这里直接验证判别逻辑）
  assert(sha256(original.text) === original.sha256, '原始条目 sha256 自洽（对照基线）')
})

await r.check('S5', '覆盖关键真源：marketing 注册表 9 条 + work 6 工具变体都在快照里', () => {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  const ids = new Set(snapshot.entries.map((e) => e.id))
  const requiredMarketing = [
    'marketing.advisor.security',
    'marketing.content.security',
    'marketing.shooting.security',
    'marketing.platform.xiaohongshu',
    'marketing.platform.douyin',
    'marketing.shooting.contract'
  ]
  for (const id of requiredMarketing) assert(ids.has(id), `缺注册表提示词 ${id}`)
  const workTools = ['minutes', 'email_draft', 'polish', 'translate', 'summary', 'email_polish']
  for (const t of workTools) assert(ids.has(`work.tool.${t}`), `缺工具变体 work.tool.${t}`)
  assert(ids.has('work.openclaw-summary'), '缺 work 当日总结提示词')
  // 场景（口吻）二期：非营销场景的护栏/角度/中性平台规则也必须进快照（否则改文案漂移检测不到）
  const requiredScene = [
    'marketing.scene.share.security',
    'marketing.scene.announcement.security',
    'marketing.scene.knowledge.security',
    'marketing.scene.share.angle.experience',
    'marketing.scene.share.angle.list',
    'marketing.scene.share.angle.opinion',
    'marketing.scene.announcement.angle.notice',
    'marketing.scene.announcement.angle.highlight',
    'marketing.scene.announcement.angle.guide',
    'marketing.scene.knowledge.angle.explain',
    'marketing.scene.knowledge.angle.list',
    'marketing.scene.knowledge.angle.qa',
    'marketing.platform.xiaohongshu.neutral',
    'marketing.platform.douyin.neutral'
  ]
  for (const id of requiredScene) assert(ids.has(id), `缺场景二期提示词 ${id}`)
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-prompt-snapshot.json'), result)
if (!ok) process.exit(1)
