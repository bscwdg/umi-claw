// test/knowledge-analysis.accept.mjs —— 资料分析（phase 1）：哈希/提示词/解析/KV/编排 + 接线锁
//
// 覆盖点：
//   K1  contentHashOf/analysisContentHash：确定性；标题/类型参与哈希
//   K2  needsAnalysis：无记录/失败/内容变/stale analyzing → true；done 同 hash → false
//   K3  buildAnalysisMessages：标题/类型/正文进 prompt；超长真截断（尾部标记不出现）
//   K4  parseAnalysisOutput：裸 JSON/围栏/夹解释；未知类型→other；字段与枚举白名单
//   K5  解析失败显式报错：非法 JSON → analysis-unparsable；{} / 无可用字段 → analysis-empty
//   K6  KV store：每 project 单键；跨 project 隔离；删商家只需 1 次写；非法 id 拒绝
//   K7  analyzer：独立会话键（不污染顾问历史）；先 analyzing 后 done；内容未变复用；force 重跑；改标题重跑
//   K8  analyzer：模型失败落 failed（带 errorCode），批量不中断
//   K9  analyzer：abortAll 中止；批量上限常量；stale analyzing 可重试
//   K10 接线锁：通道常量注册 / setter / preload / store / UI 分析按钮 + 导入后自动分析（剥注释）

import { join } from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, writeJson, printResult } from './_lib.mjs'

const r = new Recorder('knowledge-analysis（资料分析：分类/摘要/关键词语义 + KV 状态）')
const repoRoot = process.cwd()
const runDir = join(repoRoot, 'test', '.tmp', `knowledge-analysis-${process.pid}`)
mkdirSync(runDir, { recursive: true })

function read(rel) {
  return readFileSync(join(repoRoot, rel), 'utf8')
}

/** 剥注释：断言「代码」存在，不能被注释满足 */
function stripComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** 截取函数体（从 `function name(` 到下一个顶层 function/end） */
function sliceFn(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const end = source.indexOf('\nfunction ', start + 1)
  return source.slice(start, end < 0 ? source.length : end)
}

const analysisMod = await import(
  pathToFileURL(bundleEntry('plugins/marketing/domain/knowledgeAnalysis.ts', 'knowledge-analysis.mjs')).href
)
const analyzerMod = await import(
  pathToFileURL(bundleEntry('plugins/marketing/domain/knowledgeAnalyzer.ts', 'knowledge-analyzer.mjs')).href
)

function fakeKv() {
  const map = new Map()
  const writes = []
  return {
    map,
    writes,
    kv: {
      get: async (key) => (map.has(key) ? map.get(key) : null),
      set: async (key, value) => {
        writes.push(key)
        if (value === null) map.delete(key)
        else map.set(key, value)
      },
      keys: async () => [...map.keys()]
    }
  }
}

function baseRecord(over = {}) {
  return {
    knowledgeId: 'k1',
    projectId: 'p1',
    contentHash: 'h1',
    status: 'done',
    docType: 'price',
    summary: 's',
    keywords: ['a'],
    businessSuggestions: [],
    conflicts: [],
    qualityFlags: [],
    truncated: false,
    model: 'm',
    analyzedAt: 1,
    errorCode: null,
    ...over
  }
}

await r.check('K1', 'contentHashOf/analysisContentHash：确定性；标题/类型参与哈希', async () => {
  assertEq(analysisMod.contentHashOf('价目表 A'), analysisMod.contentHashOf('价目表 A'), '同内容哈希一致')
  assert(analysisMod.contentHashOf('A') !== analysisMod.contentHashOf('B'), '不同内容哈希不同')
  assertEq(analysisMod.contentHashOf('').length, 64, 'sha256 hex 长度 64')
  const doc = { id: 'k1', title: '标题', type: 'text', content: '正文' }
  const h = analysisMod.analysisContentHash(doc)
  assertEq(h, analysisMod.analysisContentHash(doc), '同文档哈希一致')
  assert(h !== analysisMod.analysisContentHash({ ...doc, title: '改标题' }), '改标题要变哈希')
  assert(h !== analysisMod.analysisContentHash({ ...doc, type: 'md' }), '改类型要变哈希')
  assert(h !== analysisMod.analysisContentHash({ ...doc, content: '改正文' }), '改正文要变哈希')
  return '哈希口径正确'
})

await r.check('K2', 'needsAnalysis：无记录/失败/内容变/stale analyzing → true；done 同 hash → false', async () => {
  assertEq(analysisMod.needsAnalysis(null, 'h'), true, '无记录要分析')
  const done = baseRecord({ status: 'done', contentHash: 'h' })
  assertEq(analysisMod.needsAnalysis(done, 'h'), false, 'done 同 hash 复用')
  assertEq(analysisMod.needsAnalysis(done, 'h2'), true, '内容变要重跑')
  assertEq(analysisMod.needsAnalysis(baseRecord({ status: 'failed' }), 'h'), true, '失败要重试')
  const now = 1_000_000
  const freshAnalyzing = baseRecord({ status: 'analyzing', analyzedAt: now - 1000 })
  assertEq(
    analysisMod.needsAnalysis(freshAnalyzing, 'h', { now, staleMs: 60_000 }),
    false,
    '刚开始的 analyzing 不重复跑'
  )
  const staleAnalyzing = baseRecord({ status: 'analyzing', analyzedAt: now - 120_000 })
  assertEq(
    analysisMod.needsAnalysis(staleAnalyzing, 'h', { now, staleMs: 60_000 }),
    true,
    '卡死的 analyzing 要能重试'
  )
  return '增量/卡死判断正确'
})

await r.check('K3', 'buildAnalysisMessages：标题/类型/正文进 prompt；超长真截断（尾部标记不出现）', async () => {
  const short = analysisMod.buildAnalysisMessages({ title: '价目表', type: 'xlsx', content: '婚纱照 5999 元' })
  assert(short.system.includes('doc_type'), 'system 要含输出契约')
  assert(short.user.includes('价目表'), 'user 含标题')
  assert(short.user.includes('婚纱照 5999 元'), 'user 含正文')
  assertEq(short.truncated, false, '短文本不截断')

  const MAX = analysisMod.ANALYSIS_MAX_CONTENT_CHARS
  const tail = 'TAIL_MARKER_SHOULD_NOT_APPEAR'
  const long = analysisMod.buildAnalysisMessages({
    title: '长文档',
    type: 'md',
    content: '字'.repeat(MAX) + tail
  })
  assertEq(long.truncated, true, '超长标记 truncated')
  assert(long.user.includes('超过'), 'prompt 要提示模型「没看到全文」')
  assert(!long.user.includes(tail), '截断后不能包含超限尾部内容')
  return '提示词组装/截断正确'
})

await r.check('K4', 'parseAnalysisOutput：裸/围栏/夹解释；未知类型→other；字段/枚举白名单', async () => {
  const bare = analysisMod.parseAnalysisOutput(
    JSON.stringify({
      doc_type: 'price',
      summary: '婚纱套系价目表',
      keywords: ['婚纱', '价格', '套系'],
      business_suggestions: [{ field: 'positioning', value: '高端婚纱', evidence: '高端婚纱定制' }],
      conflicts: [],
      quality_flags: ['price-suspect', '伪造标签']
    })
  )
  assertEq(bare.docType, 'price', '已知类型保留')
  assertEq(bare.summary, '婚纱套系价目表', '摘要保留')
  assertEq(bare.keywords.length, 3, '关键词保留')
  assertEq(bare.qualityFlags.length, 1, '非法 quality_flags 被过滤')
  assertEq(bare.businessSuggestions[0].field, 'positioning', '合法字段保留')

  const fenced = analysisMod.parseAnalysisOutput(
    '```json\n{"doc_type":"faq","summary":"常见问题","keywords":["a"],"business_suggestions":[],"conflicts":[],"quality_flags":[]}\n```'
  )
  assertEq(fenced.docType, 'faq', '围栏 JSON 可解析')

  const noisy = analysisMod.parseAnalysisOutput(
    '好的，分析如下：{"doc_type":"unknown-type","summary":"x","keywords":[],"business_suggestions":[{"field":"__proto__","value":"v","evidence":"e"},{"field":"positioning","value":"v2","evidence":"e2"}],"conflicts":[],"quality_flags":[]} 以上。'
  )
  assertEq(noisy.docType, 'other', '未知类型归 other')
  assertEq(noisy.businessSuggestions.length, 1, '非白名单字段被过滤')
  assertEq(noisy.businessSuggestions[0].field, 'positioning', '白名单字段保留')

  const longSummary = analysisMod.parseAnalysisOutput(
    JSON.stringify({
      doc_type: 'brand',
      summary: '字'.repeat(500),
      keywords: Array.from({ length: 30 }, (_, i) => `k${i}`),
      business_suggestions: [],
      conflicts: [],
      quality_flags: []
    })
  )
  assertEq(Array.from(longSummary.summary).length, analysisMod.ANALYSIS_SUMMARY_MAX, '摘要按上限截断')
  assertEq(longSummary.keywords.length, analysisMod.ANALYSIS_KEYWORDS_MAX, '关键词按上限截断')
  return '解析/规范化/白名单正确'
})

await r.check('K5', '解析失败显式报错：非法 JSON → analysis-unparsable；{} / 无可用字段 → analysis-empty', async () => {
  const cases = [
    ['', 'analysis-unparsable'],
    ['没有 JSON', 'analysis-unparsable'],
    ['{"doc_type":', 'analysis-unparsable'],
    ['{}', 'analysis-empty'],
    ['{"foo":1}', 'analysis-empty'],
    ['[]', 'analysis-unparsable']
  ]
  for (const [bad, expectedReason] of cases) {
    let code = ''
    let reason = ''
    try {
      analysisMod.parseAnalysisOutput(bad)
    } catch (e) {
      code = String(e?.code ?? '')
      reason = String(e?.details?.reason ?? '')
    }
    assertEq(code, 'VALIDATION_ERROR', `非法输出要报 VALIDATION_ERROR（输入 ${JSON.stringify(bad)}）`)
    assertEq(reason, expectedReason, `reason 可分支（输入 ${JSON.stringify(bad)}）`)
  }
  return '失败可诊断（含「合法但空」）'
})

await r.check('K6', 'KV store：每 project 单键；跨 project 隔离；删商家只需 1 次写；非法 id 拒绝', async () => {
  const { kv, writes } = fakeKv()
  const store = analysisMod.createKnowledgeAnalysisStore({ kv, now: () => 123 })
  await store.save(baseRecord())
  await store.save(baseRecord({ knowledgeId: 'k2' }))
  await store.save(baseRecord({ knowledgeId: 'k3' }))
  assertEq((await store.get('p1', 'k1')).docType, 'price', 'save/get 正常')
  assertEq(await store.get('p2', 'k1'), null, '跨 project 读不到')
  assertEq((await store.list('p1')).length, 3, 'list 只列本 project')
  assertEq((await store.list('p2')).length, 0, '别的 project 为空')

  let bad = ''
  try {
    await store.get('p1', '../evil')
  } catch (e) {
    bad = String(e?.code ?? '')
  }
  assertEq(bad, 'VALIDATION_ERROR', '非法 knowledgeId 拒绝')

  const projectKeys = [...new Set(writes)]
  assertEq(projectKeys.length, 1, '每 project 只写一个 key')
  const beforeRemove = writes.length
  assertEq(await store.removeForProject('p1'), 3, '删商家返回清理条数')
  assertEq(writes.length - beforeRemove, 1, '删商家只需 1 次写（不再是逐篇写）')
  assertEq((await store.list('p1')).length, 0, '清理后为空')
  return 'KV 单键隔离/一次写清理正确'
})

await r.check('K7', 'analyzer：独立会话键；先 analyzing 后 done；内容未变复用；force 重跑；改标题重跑', async () => {
  const { kv } = fakeKv()
  const store = analysisMod.createKnowledgeAnalysisStore({ kv, now: () => 1 })
  const states = []
  const originalSave = store.save
  store.save = async (record) => {
    states.push(record.status)
    return originalSave(record)
  }
  const chatInputs = []
  let calls = 0
  const gateway = {
    chat: async (input) => {
      calls += 1
      chatInputs.push(input)
      return {
        text: JSON.stringify({
          doc_type: 'package',
          summary: '套系说明',
          keywords: ['套系'],
          business_suggestions: [],
          conflicts: [],
          quality_flags: []
        }),
        model: 'test-model'
      }
    }
  }
  const analyzer = analyzerMod.createKnowledgeAnalyzer({ gateway, store, now: () => 42 })
  const doc = { id: 'k1', title: '套系', type: 'text', content: '婚纱套系' }
  const first = await analyzer.analyze('p1', doc)
  assertEq(states[0], 'analyzing', '先落 analyzing（UI 有进度）')
  assertEq(states[states.length - 1], 'done', '最后落 done')
  assertEq(first.record.status, 'done', '返回 done')
  assertEq(first.record.model, 'test-model', '记模型')
  assertEq(calls, 1, '第一次调用模型')
  assertEq(chatInputs[0].conversationKey, 'analysis-k1', '必须用独立会话键（不能污染顾问历史）')

  const second = await analyzer.analyze('p1', doc)
  assertEq(second.reused, true, '内容未变复用')
  assertEq(calls, 1, '复用不调模型')

  await analyzer.analyze('p1', doc, { force: true })
  assertEq(calls, 2, 'force 强制重跑')

  // 改标题（正文不变）也要重分析：文档哈希包含标题
  await analyzer.analyze('p1', { ...doc, title: '新标题' })
  assertEq(calls, 3, '改标题要重分析')
  return '编排/会话键/复用/强制重跑正确'
})

await r.check('K8', 'analyzer：模型失败落 failed（带 errorCode），批量不中断', async () => {
  const { kv } = fakeKv()
  const store = analysisMod.createKnowledgeAnalysisStore({ kv })
  const gateway = {
    chat: async (input) => {
      const messages = input?.messages
      if (String(messages?.[1]?.content ?? '').includes('BAD_DOC')) {
        throw Object.assign(new Error('模型挂了'), { code: 'OPENCLAW_NOT_READY' })
      }
      return {
        text: JSON.stringify({
          doc_type: 'faq',
          summary: 'ok',
          keywords: [],
          business_suggestions: [],
          conflicts: [],
          quality_flags: []
        })
      }
    }
  }
  const analyzer = analyzerMod.createKnowledgeAnalyzer({ gateway, store })
  const bad = { id: 'k1', title: '坏', type: 'text', content: 'BAD_DOC' }
  let thrown = false
  try {
    await analyzer.analyze('p1', bad)
  } catch {
    thrown = true
  }
  assertEq(thrown, true, '单篇失败要抛给调用方')
  const record = await store.get('p1', 'k1')
  assertEq(record.status, 'failed', '失败也落状态')
  assertEq(record.errorCode, 'OPENCLAW_NOT_READY', '保留错误码可重试')

  const batch = await analyzer.analyzeMany('p1', [bad, { id: 'k2', title: '好', type: 'text', content: 'OK_DOC' }])
  assertEq(batch.failed >= 1, true, '批量里失败计数')
  assertEq(batch.analyzed >= 1, true, '失败不中断后续')
  return '失败可诊断、批量不中断'
})

await r.check('K9', 'analyzer：abortAll 中止；批量上限常量；stale analyzing 可重试', async () => {
  const { kv } = fakeKv()
  const store = analysisMod.createKnowledgeAnalysisStore({ kv })
  const gateway = { chat: async () => ({ text: '{"doc_type":"faq","summary":"x"}' }) }
  const analyzer = analyzerMod.createKnowledgeAnalyzer({ gateway, store })
  analyzer.abortAll()
  let reason = ''
  try {
    await analyzer.analyze('p1', { id: 'k1', title: 't', type: 'text', content: 'x' })
  } catch (e) {
    reason = String(e?.details?.reason ?? '')
  }
  assertEq(reason, 'analysis-aborted', 'abortAll 后不再发起分析')
  assertEq(analysisMod.ANALYSIS_BATCH_MAX, 50, '批量上限 50（避免单个 IPC 跑 500×120s）')

  // 在途请求：abortAll 必须真的用 AbortSignal 取消（且不把状态写成 failed）
  const { kv: kv2 } = fakeKv()
  const store2 = analysisMod.createKnowledgeAnalysisStore({ kv: kv2 })
  let sawSignal = false
  const hanging = {
    chat: async (input) => {
      sawSignal = input?.signal instanceof AbortSignal
      return await new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })))
      })
    }
  }
  const analyzer2 = analyzerMod.createKnowledgeAnalyzer({ gateway: hanging, store: store2 })
  const pending = analyzer2.analyze('p1', { id: 'k9', title: 't', type: 'text', content: 'x' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  analyzer2.abortAll()
  let rejected = false
  try {
    await pending
  } catch {
    rejected = true
  }
  assertEq(sawSignal, true, '必须把 AbortSignal 传给网关')
  assertEq(rejected, true, 'abortAll 要取消在途请求')
  const rec2 = await store2.get('p1', 'k9')
  assertEq(rec2?.status, 'analyzing', '主动中止不写 failed（留给 stale 重试）')
  return '中止（含在途取消）/批量上限可验证'
})

await r.check('K10', '接线锁：通道常量注册 / setter / preload / store / UI（剥注释，必须真接线）', async () => {
  const ipcCode = stripComments(read('plugins/marketing/main/ipc/marketing.ts'))
  for (const channel of [
    "analysisList: 'marketing:knowledge:analysis:list'",
    "analyze: 'marketing:knowledge:analysis:analyze'",
    "analyzeBatch: 'marketing:knowledge:analysis:batch'",
    "analysisPending: 'marketing:knowledge:analysis:pending'"
  ]) {
    assert(ipcCode.includes(channel), `通道常量存在：${channel}`)
  }
  assert(/handle\(\s*MARKETING_KNOWLEDGE_CHANNELS\.analyze,/.test(ipcCode), 'analyze 用常量注册（不是死通道）')
  assert(/handle\(MARKETING_KNOWLEDGE_CHANNELS\.analyzeBatch,/.test(ipcCode), 'analyzeBatch 用常量注册')
  assert(/export function setKnowledgeAnalysis/.test(ipcCode), 'setter 存在')
  assert(/ANALYSIS_BATCH_MAX/.test(ipcCode), '批量上限被使用')
  assert(/registeredAnalysisStore\?\.removeForProject/.test(ipcCode), '删商家级联清分析')
  assert(/registeredAnalysisStore\.remove\(projectId, id\)/.test(ipcCode), '删文档级联清分析')

  const preloadCode = stripComments(read('electron/preload/index.ts'))
  for (const suffix of ['analysis:list', 'analysis:analyze', 'analysis:batch', 'analysis:pending']) {
    assert(preloadCode.includes(`marketing:knowledge:${suffix}`), `preload 通道：${suffix}`)
  }

  const mainCode = stripComments(read('plugins/marketing/main.ts'))
  assert(/createKnowledgeAnalysisStore/.test(mainCode), 'main 创建分析 store')
  assert(/createKnowledgeAnalyzer/.test(mainCode), 'main 创建 analyzer')
  assert(/setKnowledgeAnalysis\(analysisStore, knowledgeAnalyzer\)/.test(mainCode), 'main 注入')
  assert(/knowledgeAnalyzer\.abortAll\(\)/.test(mainCode), '停用要中止在途分析')

  const storeCode = stripComments(read('plugins/marketing/ui/store.ts'))
  assert(/analyzeKnowledgeBatch/.test(storeCode), 'store 暴露批量分析')
  assert(/knowledgeAnalysisPending/.test(storeCode), 'store 保存待分析计数')

  const uiCode = stripComments(read('plugins/marketing/ui/pages/KnowledgeBase.vue'))
  assert(/分析未分析资料/.test(uiCode), 'UI 有批量分析入口')
  assert(/@click\.stop="analyzeOne\(k\)"/.test(uiCode), 'UI 每行有分析按钮')
  const importSlice = sliceFn(uiCode, 'doImport')
  assert(/void analyzeOne\(\{ id: imported\.id \}\)/.test(importSlice), '导入成功后自动分析（在 doImport 内，不是注释）')
  // phase 2：分析建议的人工采纳入口（写商家资料，必须点才写）
  assert(/建议补充到商家资料/.test(uiCode), 'UI 要展示分析建议字段')
  assert(/@click\.stop="adoptSuggestion\(k\.id, s\)"/.test(uiCode), '建议要有人工采纳按钮')
  assert(/saveBusiness\(pid, \{ \[suggestion\.field\]: suggestion\.value \}\)/.test(uiCode), '采纳要写 businesses 白名单字段')
  return '接线齐全'
})

const ok = printResult(r.toJSON({ runDir }))
writeJson(join(repoRoot, 'test', 'accept-result-knowledge-analysis.json'), r.toJSON({ runDir }))
process.exit(ok ? 0 : 1)
