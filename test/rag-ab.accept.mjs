// test/rag-ab.accept.mjs —— RAG A/B harness 验收（5.x P2 效果度量）
//
// 为什么测它：这份报告会被用来决定"要不要给产品加混合召回/重排"，
// 所以 harness 的数学必须有 golden 值兜底，fixture 校验、缺模型行为、语料顺序不变性
// 都要能被证伪。全部用 mock embedding（不依赖 data/models，CI 可跑）。
// 真实质量数字由 `node tools/rag-ab/run.mjs --embedding local` 在装了本地模型的机器上产出。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'rag-ab-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

function runHarness(args) {
  return spawnSync(process.execPath, [join(repoRoot, 'tools', 'rag-ab', 'run.mjs'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000
  })
}

function writeFixture(dir, corpus, queries, synonyms = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'corpus.json'), JSON.stringify(corpus), 'utf8')
  writeFileSync(join(dir, 'queries.json'), JSON.stringify(queries), 'utf8')
  writeFileSync(join(dir, 'synonyms.json'), JSON.stringify(synonyms), 'utf8')
}

function runWith(dir, out, extra = []) {
  return runHarness([
    '--embedding',
    'mock',
    '--corpus',
    join(dir, 'corpus.json'),
    '--queries',
    join(dir, 'queries.json'),
    '--synonyms',
    join(dir, 'synonyms.json'),
    '--out',
    out,
    ...extra
  ])
}

const r = new Recorder('RAG A/B harness（golden 值 / 顺序不变性 / fixture 校验 / 缺模型）')

// 语料刻意让 BM25 有唯一命中：用来验证"零分候选不参与排序"
const corpus = [
  { id: 'D-A', title: '退款到账时效', tags: ['退款'], body: '## 到账\n审核通过后 7 个工作日内原路退回。' },
  { id: 'D-B', title: '发票开具流程', tags: ['发票'], body: '## 开票\n收款确认后 3 个工作日内开具电子发票。' },
  { id: 'D-C', title: '差旅住宿标准', tags: ['差旅'], body: '## 住宿\n一线城市每晚 600 元。' }
]
const queries = [
  { id: 't1', query: '退款', relevant: ['D-A'] },
  { id: 't2', query: '发票', relevant: ['D-B'] },
  { id: 't3', query: 'zzz-不存在的词', relevant: ['D-A'] }
]

// ── R1 正常跑：五个变体、报告字段、K 生效 ──
await r.check('R1', 'mock 跑通：A/B/C/D0/D1 + Recall/MRR/CI 字段', async () => {
  const dir = join(TMP, 'ok')
  writeFixture(dir, corpus, queries)
  const out = join(TMP, 'ok-out')
  const res = runWith(dir, out, ['--k', '2'])
  assertEq(res.status, 0, `应成功（stderr: ${res.stderr}）`)
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
  assertEq(report.fixture.docs, 3, 'docs 数')
  assertEq(report.fixture.k, 2, 'K 生效')
  assertEq(Object.keys(report.variants).join(','), 'A,B,C,D0,D1', '五个变体都在')
  for (const key of Object.keys(report.variants)) {
    const item = report.variants[key]
    assert(item.recall >= 0 && item.recall <= 1, `${key} recall 范围`)
    assert(item.mrr >= 0 && item.mrr <= 1, `${key} mrr 范围`)
    assert(item.p95Ms >= 0, `${key} p95 非负`)
    assertEq(item.costUsd, 0, `${key} 本地成本为 0`)
    assertEq(item.rows.length, queries.length, `${key} 逐条结果完整`)
    assert('recall1' in item && 'micro' in item, `${key} 应含 recall1/micro`)
  }
  assert(report.fingerprint && report.fingerprint.corpusSha256, '报告应有数据指纹')
  const md = readFileSync(join(out, 'report.md'), 'utf8')
  assert(md.includes('Recall@K'), '报告应含 Recall@K')
  assert(md.includes('mock'), 'mock 模式要在报告里标明（不能冒称真实数字）')
  assert(md.includes('不显著') || md.includes('显著'), '报告应给出显著性结论')
  return `3 文档 / 3 查询 / K=2；5 个变体`
})

// ── R2 golden 值：BM25 唯一命中必须满分；无命中必须 0（零分候选不进排序） ──
await r.check('R2', 'golden 值：BM25 唯一命中 recall=1；无词命中 recall=0（不退化文件顺序）', async () => {
  const dir = join(TMP, 'golden')
  writeFixture(dir, corpus, queries)
  const out = join(TMP, 'golden-out')
  const res = runWith(dir, out)
  assertEq(res.status, 0, `应成功（stderr: ${res.stderr}）`)
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
  const bRows = report.variants.B.rows
  const t1 = bRows.find((row) => row.id === 't1')
  const t2 = bRows.find((row) => row.id === 't2')
  const t3 = bRows.find((row) => row.id === 't3')
  assertEq(t1.recall, 1, 'BM25 对唯一命中应 recall=1')
  assertEq(t1.mrr, 1, 'BM25 对唯一命中应 MRR=1')
  assertEq(t2.recall, 1, 'BM25 第二问应满分')
  assertEq(t3.recall, 0, 'BM25 无词命中必须 recall=0（零分候选不能按文件顺序顶上来）')
  assertEq(t3.top.length, 0, 'BM25 无命中应返回空列表')
  return '唯一命中=1 / 无命中=0（防零分候选按文件顺序假命中）'
})

// ── R3 语料顺序不变性：反转 corpus 后各变体指标必须完全一致 ──
await r.check('R3', '顺序不变性：反转语料后 A/B/C/D0/D1 指标一致', async () => {
  const dir = join(TMP, 'order')
  writeFixture(dir, corpus, queries)
  const forward = join(TMP, 'order-fwd')
  assertEq(runWith(dir, forward).status, 0, '正序应成功')

  const reversedDir = join(TMP, 'order-rev')
  writeFixture(reversedDir, [...corpus].reverse(), queries)
  const backward = join(TMP, 'order-bwd')
  assertEq(runWith(reversedDir, backward).status, 0, '反序应成功')

  const a = JSON.parse(readFileSync(join(forward, 'report.json'), 'utf8'))
  const b = JSON.parse(readFileSync(join(backward, 'report.json'), 'utf8'))
  for (const key of Object.keys(a.variants)) {
    assertEq(b.variants[key].recall, a.variants[key].recall, `${key} recall 不应随文件顺序变化`)
    assertEq(b.variants[key].mrr, a.variants[key].mrr, `${key} MRR 不应随文件顺序变化`)
  }
  return '反转语料：5 个变体指标完全一致'
})

// ── R4 缺模型 / fixture 校验 ──
await r.check('R4', '缺模型明确失败；重复 id / 未知标注 / 缺 query id / 非法 synonyms 都拒绝', async () => {
  const dir = join(TMP, 'ok2')
  writeFixture(dir, corpus, queries)
  const noModel = runHarness([
    '--embedding',
    'local',
    '--model-root',
    join(TMP, 'no-model'),
    '--corpus',
    join(dir, 'corpus.json'),
    '--queries',
    join(dir, 'queries.json'),
    '--synonyms',
    join(dir, 'synonyms.json'),
    '--out',
    join(TMP, 'no-model-out')
  ])
  assert(noModel.status !== 0, '缺模型应非 0 退出')
  assert(String(noModel.stderr).includes('本地 embedding 模型未安装'), `错误信息应点明缺模型（实际: ${noModel.stderr}）`)

  const dupDir = join(TMP, 'dup')
  writeFixture(dupDir, [...corpus, corpus[0]], queries)
  const dup = runWith(dupDir, join(TMP, 'dup-out'))
  assert(dup.status !== 0, '重复 doc id 应失败')
  assert(String(dup.stderr).includes('重复 id'), `错误信息应含「重复 id」（实际: ${dup.stderr}）`)

  const badLabel = join(TMP, 'bad-label')
  writeFixture(badLabel, corpus, [{ id: 'x', query: 'q', relevant: ['NOT-EXIST'] }])
  const bad = runWith(badLabel, join(TMP, 'bad-out'))
  assert(bad.status !== 0, '标注未知文档应失败')
  assert(String(bad.stderr).includes('不存在的文档'), `错误信息应点明标注不存在（实际: ${bad.stderr}）`)

  const noId = join(TMP, 'no-id')
  writeFixture(noId, corpus, [{ query: 'q', relevant: ['D-A'] }])
  const missing = runWith(noId, join(TMP, 'no-id-out'))
  assert(missing.status !== 0, 'query 缺 id 应失败')

  const badSyn = join(TMP, 'bad-syn')
  writeFixture(badSyn, corpus, queries, [])
  const syn = runWith(badSyn, join(TMP, 'bad-syn-out'))
  assert(syn.status !== 0, 'synonyms 非对象应失败')
  return '缺模型可操作报错；4 类 fixture 错误都被拦'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-rag-ab.json'), result)
console.log('结果已写入 test/accept-result-rag-ab.json')
process.exit(ok ? 0 : 1)
