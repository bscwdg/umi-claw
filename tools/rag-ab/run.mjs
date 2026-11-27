#!/usr/bin/env node
// tools/rag-ab/run.mjs —— RAG 检索 A/B（离线、可复现；不进安装包）
//
// 为什么要有：5.x 要证明"检索改动有效"，而不是凭感觉加 BM25/rerank。
// 在同一批 fixture 上对比：
//   A  向量召回（bge-small-zh 本地模型，产品 obsidian 检索的同款模型）
//   B  BM25 词法（只让 score>0 的候选参与排序）
//   C  A+B 的 RRF 融合（无 rerank）
//   D0 C + 标题/标签/词覆盖重排（无同义词；测"重排本身"）
//   D1 D0 + 手写同义词扩展（测"同义词表"这一步，不能当作 pure rerank 收益）
// 指标：doc 级 Recall@K / MRR@K / micro+macro、端到端耗时（含 query embedding）、
// 成本；对 D0/D1/C vs A 给 paired bootstrap 95% CI（不显著就写不显著）。
//
// 用法：
//   node tools/rag-ab/run.mjs --embedding local --out workspace/reports/rag-ab-v1
//   node tools/rag-ab/run.mjs --embedding mock   # 只验证 harness 数学（CI 用）
//
// 口径与局限（写进报告）：
//   - fixture 是自造制度文档（25 篇）+ 自造 query（20 条），同义词表手写；
//     这些都不足以对外宣称"检索改动有效"，结论按 CI 与已知局限一起读。
//   - 延迟是单条 query 的端到端（query embedding + 两路召回 + 融合 + 重排），
//     不含索引构建；P95 在 n=20 只作量级参考。
//   - 成本为本地 embedding（$0）；真实 API/CPU 成本不在本报告口径内。

import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { chunkMarkdown } from '../../resources/obsidian/markdown.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const DEFAULT_CORPUS = join(HERE, 'fixtures', 'corpus.json')
const DEFAULT_QUERIES = join(HERE, 'fixtures', 'queries.json')
const DEFAULT_SYNONYMS = join(HERE, 'fixtures', 'synonyms.json')
const DEFAULT_MODEL_ROOT = join(REPO, 'data', 'models', 'embedding')
const CHUNK_SIZE = 400
const DIM_MOCK = 256
const BOOTSTRAP_ITERS = 2000
const BOOTSTRAP_SEED = 42

// ── 参数 ───────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = {
    corpus: DEFAULT_CORPUS,
    queries: DEFAULT_QUERIES,
    synonyms: DEFAULT_SYNONYMS,
    out: null,
    k: 5,
    embedding: 'local',
    modelRoot: DEFAULT_MODEL_ROOT
  }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--help' || key === '-h') { args.help = true; continue }
    const value = argv[i + 1]
    if (value === undefined) throw new Error(`参数 ${key} 缺少值`)
    if (key === '--corpus') args.corpus = resolve(value)
    else if (key === '--queries') args.queries = resolve(value)
    else if (key === '--synonyms') args.synonyms = resolve(value)
    else if (key === '--out') args.out = resolve(value)
    else if (key === '--k') args.k = Math.max(1, Number(value) || 5)
    else if (key === '--embedding') args.embedding = value
    else if (key === '--model-root') args.modelRoot = resolve(value)
    else throw new Error(`未知参数：${key}`)
    i += 1
  }
  if (!['local', 'mock'].includes(args.embedding)) throw new Error('--embedding 只能是 local 或 mock')
  return args
}

function readJson(path, label) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${label} 读取失败：${path}（${error.message}）`)
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON：${path}（${error.message}）`)
  }
}

function sha256Of(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12)
  } catch {
    return 'missing'
  }
}

function validateFixtures(corpus, queries, synonyms) {
  if (!Array.isArray(corpus) || corpus.length === 0) throw new Error('corpus 必须是非空数组')
  if (!Array.isArray(queries) || queries.length === 0) throw new Error('queries 必须是非空数组')
  if (!synonyms || typeof synonyms !== 'object' || Array.isArray(synonyms)) throw new Error('synonyms 必须是 object<string, string[]>')
  for (const [word, aliases] of Object.entries(synonyms)) {
    if (!word) throw new Error('synonyms 存在空键')
    if (!Array.isArray(aliases) || aliases.some((alias) => typeof alias !== 'string' || !alias)) {
      throw new Error(`synonyms["${word}"] 必须是非空字符串数组`)
    }
  }
  const ids = new Set()
  for (const doc of corpus) {
    for (const key of ['id', 'title', 'body']) {
      if (typeof doc[key] !== 'string' || !doc[key]) throw new Error(`corpus 条目缺少 ${key}`)
    }
    if (ids.has(doc.id)) throw new Error(`corpus 存在重复 id：${doc.id}`)
    ids.add(doc.id)
    doc.tags = Array.isArray(doc.tags) ? doc.tags : []
  }
  const queryIds = new Set()
  for (const item of queries) {
    if (!item || typeof item !== 'object') throw new Error('queries 存在非对象条目')
    if (typeof item.id !== 'string' || !item.id) throw new Error('每个 query 必须有 id')
    if (queryIds.has(item.id)) throw new Error(`query 存在重复 id：${item.id}`)
    queryIds.add(item.id)
    if (typeof item.query !== 'string' || !item.query) throw new Error(`query ${item.id} 缺少 query`)
    if (!Array.isArray(item.relevant) || item.relevant.length === 0) throw new Error(`query ${item.id} 缺少 relevant`)
    const uniqueRelevant = [...new Set(item.relevant)]
    if (uniqueRelevant.length !== item.relevant.length) throw new Error(`query ${item.id} 的 relevant 有重复`)
    for (const id of uniqueRelevant) {
      if (!ids.has(id)) throw new Error(`query ${item.id} 标注了不存在的文档：${id}`)
    }
  }
}

// ── 分词 / BM25 ────────────────────────────────────────────────────────────────
function tokenize(text) {
  const tokens = []
  const lowered = String(text ?? '').toLowerCase()
  for (const word of lowered.match(/[a-z0-9_]{2,}/g) || []) tokens.push(word)
  for (const run of lowered.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
    if (run.length === 1) tokens.push(run)
  }
  return tokens
}

function buildBm25(chunks) {
  const docs = chunks.map((chunk) => tokenize(`${chunk.title} ${chunk.tags.join(' ')} ${chunk.heading} ${chunk.text}`))
  const df = new Map()
  for (const tokens of docs) {
    for (const token of new Set(tokens)) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const lengths = docs.map((tokens) => tokens.length)
  const avgLength = lengths.reduce((sum, n) => sum + n, 0) / Math.max(1, lengths.length)
  return { docs, df, lengths, avgLength, count: docs.length }
}

function bm25Score(index, queryTokens, chunkIndex, k1 = 1.5, b = 0.75) {
  const tokens = index.docs[chunkIndex]
  const termFreq = new Map()
  for (const token of tokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1)
  let score = 0
  for (const token of new Set(queryTokens)) {
    const df = index.df.get(token) ?? 0
    if (df === 0) continue
    const idf = Math.log(1 + (index.count - df + 0.5) / (df + 0.5))
    const tf = termFreq.get(token) ?? 0
    if (!tf) continue
    const norm = 1 - b + (b * index.lengths[chunkIndex]) / Math.max(1, index.avgLength)
    score += idf * ((tf * (k1 + 1)) / (tf + k1 * norm))
  }
  return score
}

// ── 向量 ───────────────────────────────────────────────────────────────────────
function findLocalDirs(modelRoot) {
  if (!existsSync(modelRoot)) return null
  const modelsDir = join(modelRoot, 'models')
  const runtimesDir = join(modelRoot, 'runtimes')
  if (!existsSync(modelsDir) || !existsSync(runtimesDir)) return null
  for (const model of readdirSync(modelsDir, { withFileTypes: true })) {
    if (!model.isDirectory()) continue
    for (const version of readdirSync(join(modelsDir, model.name), { withFileTypes: true })) {
      if (!version.isDirectory()) continue
      const modelDir = join(modelsDir, model.name, version.name)
      if (!existsSync(join(modelDir, 'model_quantized.onnx'))) continue
      for (const runtime of readdirSync(runtimesDir, { withFileTypes: true })) {
        if (!runtime.isDirectory()) continue
        for (const runtimeVersion of readdirSync(join(runtimesDir, runtime.name), { withFileTypes: true })) {
          if (!runtimeVersion.isDirectory()) continue
          return { modelDir, runtimeDir: join(runtimesDir, runtime.name, runtimeVersion.name) }
        }
      }
    }
  }
  return null
}

async function loadEmbedder(args) {
  if (args.embedding === 'mock') {
    return {
      label: 'mock（只验证 harness 数学，不代表检索质量）',
      modelName: 'mock',
      embedDocuments: async (texts) => texts.map((text) => mockEmbed(text)),
      embedQuery: async (text) => mockEmbed(text)
    }
  }
  const dirs = findLocalDirs(args.modelRoot)
  if (!dirs) {
    throw new Error(
      `本地 embedding 模型未安装（${args.modelRoot}）。请先在产品的知识库页安装本地模型，或加 --embedding mock 只跑 harness 自检。`
    )
  }
  const { embedLocal } = await import('../../resources/obsidian/local-embedding.mjs')
  return {
    label: `local（${relative(args.modelRoot, dirs.modelDir)}）`,
    modelName: relative(args.modelRoot, dirs.modelDir),
    embedDocuments: async (texts) => embedLocal(texts, dirs, 'search_document'),
    embedQuery: async (text) => (await embedLocal([text], dirs, 'search_query'))[0]
  }
}

function mockEmbed(text) {
  const vector = new Float32Array(DIM_MOCK)
  for (const token of tokenize(text)) {
    let hash = 2166136261
    for (const char of token) {
      hash ^= char.codePointAt(0)
      hash = Math.imul(hash, 16777619)
    }
    vector[(hash >>> 0) % DIM_MOCK] += 1
  }
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm
  return vector
}

function cosine(a, b) {
  if (!a || !b) return 0
  let dot = 0
  const size = Math.min(a.length, b.length)
  for (let i = 0; i < size; i += 1) dot += a[i] * b[i]
  return dot
}

// ── 排序 ───────────────────────────────────────────────────────────────────────
/** chunk 分数 → doc 排序；同分按 docId 字典序，避免"语料文件顺序"影响结果 */
function docRanking(scoresByChunk, chunks, k) {
  const best = new Map()
  for (const [chunkIndex, score] of scoresByChunk) {
    const docId = chunks[chunkIndex].docId
    if (!best.has(docId) || best.get(docId) < score) best.set(docId, score)
  }
  return [...best.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, k)
    .map(([docId]) => docId)
}

/** RRF 融合：只让 score>0 的 BM25 候选参与；同分按 docId/heading 排序，避免文件顺序影响结果 */
function rrfFuse(vectorScores, bm25Scores, chunks, rrfK = 60) {
  const tieBreak = (a, b) => {
    const left = chunks[a]
    const right = chunks[b]
    const byDoc = left.docId < right.docId ? -1 : left.docId > right.docId ? 1 : 0
    if (byDoc !== 0) return byDoc
    const byHeading = left.heading < right.heading ? -1 : left.heading > right.heading ? 1 : 0
    if (byHeading !== 0) return byHeading
    return left.text < right.text ? -1 : left.text > right.text ? 1 : 0
  }
  const rankOf = (scores) =>
    [...scores.keys()].sort((a, b) => (scores.get(b) - scores.get(a)) || tieBreak(a, b))
  const vectorRank = rankOf(vectorScores)
  const bm25Rank = rankOf(bm25Scores)
  const fused = new Map()
  const add = (order) => {
    order.forEach((chunkIndex, rank) => {
      fused.set(chunkIndex, (fused.get(chunkIndex) ?? 0) + 1 / (rrfK + rank + 1))
    })
  }
  add(vectorRank)
  add(bm25Rank)
  return fused
}

function rerankBoost(chunks, chunkIndex, expandedTokens, docById) {
  const chunk = chunks[chunkIndex]
  const doc = docById.get(chunk.docId)
  if (!doc) return 0
  const querySet = new Set(expandedTokens)
  const titleTokens = new Set(tokenize(doc.title))
  const tagTokens = new Set(tokenize(doc.tags.join(' ')))
  const chunkTokens = new Set(tokenize(chunk.text))
  let titleHit = 0
  for (const token of querySet) if (titleTokens.has(token)) titleHit += 1
  let tagHit = 0
  for (const token of querySet) if (tagTokens.has(token)) tagHit += 1
  let chunkHit = 0
  for (const token of querySet) if (chunkTokens.has(token)) chunkHit += 1
  const size = Math.max(1, querySet.size)
  // boost 量级必须 < RRF 单路权重（1/61），否则重排会盖过融合分
  return 0.008 * (titleHit / size) + 0.004 * (tagHit / size) + 0.002 * (chunkHit / size)
}

/** 同义词扩展（只给 D1 用；D0 不扩展，便于分离"重排"与"词典"两步） */
function expandQueryTokens(queryText, tokens, synonyms) {
  const expanded = new Set(tokens)
  for (const [word, aliases] of Object.entries(synonyms || {})) {
    if (!String(queryText).toLowerCase().includes(String(word).toLowerCase())) continue
    for (const alias of aliases) for (const token of tokenize(alias)) expanded.add(token)
  }
  return [...expanded]
}

// ── 指标 ───────────────────────────────────────────────────────────────────────
function percentile(values, pct) {
  if (!values.length) return 0
  const ordered = [...values].sort((a, b) => a - b)
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil((pct / 100) * ordered.length) - 1))
  return ordered[index]
}

function evaluate(rankings, queries, k) {
  const rows = []
  let microHits = 0
  let microTotal = 0
  for (const item of queries) {
    const ranking = rankings.get(item.id) ?? []
    const recall = (cutoff) => {
      const slice = ranking.slice(0, Math.min(cutoff, k))
      return slice.filter((docId) => item.relevant.includes(docId)).length / item.relevant.length
    }
    const hits = ranking.slice(0, k).filter((docId) => item.relevant.includes(docId)).length
    microHits += hits
    microTotal += item.relevant.length
    let mrr = 0
    for (let index = 0; index < ranking.length; index += 1) {
      if (item.relevant.includes(ranking[index])) {
        mrr = 1 / (index + 1)
        break
      }
    }
    rows.push({ id: item.id, recall: recall(k), recall1: recall(1), recall3: recall(3), mrr, top: ranking.slice(0, k) })
  }
  const mean = (list) => (list.length ? list.reduce((sum, n) => sum + n, 0) / list.length : 0)
  return {
    recall: mean(rows.map((row) => row.recall)),
    recall1: mean(rows.map((row) => row.recall1)),
    recall3: mean(rows.map((row) => row.recall3)),
    micro: microTotal ? microHits / microTotal : 0,
    mrr: mean(rows.map((row) => row.mrr)),
    rows
  }
}

/** paired bootstrap：同一批 query 上比较两个变体的 recall，返回均值差的 95% CI */
function bootstrapDelta(aRows, bRows, seed = BOOTSTRAP_SEED) {
  const diffs = aRows.map((row, index) => row.recall - bRows[index].recall)
  if (!diffs.length) return [0, 0]
  let state = seed >>> 0
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0xffffffff
  }
  const samples = []
  for (let iter = 0; iter < BOOTSTRAP_ITERS; iter += 1) {
    let sum = 0
    for (let i = 0; i < diffs.length; i += 1) sum += diffs[Math.floor(random() * diffs.length)]
    samples.push(sum / diffs.length)
  }
  samples.sort((a, b) => a - b)
  return [samples[Math.floor(0.025 * samples.length)], samples[Math.floor(0.975 * samples.length)]]
}

// ── 主流程 ─────────────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('node tools/rag-ab/run.mjs [--embedding local|mock] [--corpus f] [--queries f] [--synonyms f] [--k 5] [--out dir]')
    return 0
  }
  const corpus = readJson(args.corpus, 'corpus')
  const queries = readJson(args.queries, 'queries')
  const synonyms = readJson(args.synonyms, 'synonyms')
  validateFixtures(corpus, queries, synonyms)

  const docById = new Map(corpus.map((doc) => [doc.id, doc]))
  const chunks = []
  for (const doc of corpus) {
    for (const chunk of chunkMarkdown(doc.body, CHUNK_SIZE)) {
      chunks.push({ docId: doc.id, title: doc.title, tags: doc.tags, heading: chunk.heading_path, text: chunk.content })
    }
  }
  const bm25 = buildBm25(chunks)
  const embedder = await loadEmbedder(args)
  const chunkVectors = await embedder.embedDocuments(
    chunks.map((chunk) => `${chunk.title}\n${chunk.tags.join(' ')}\n${chunk.heading}\n${chunk.text}`)
  )

  const keys = ['A', 'B', 'C', 'D0', 'D1']
  const variants = Object.fromEntries(
    keys.map((key) => [key, { rankings: new Map(), latencies: [] }])
  )

  for (const item of queries) {
    const started = performance.now()
    const queryVector = await embedder.embedQuery(item.query)
    const embedMs = performance.now() - started
    const queryTokens = tokenize(item.query)
    const expandedTokens = expandQueryTokens(item.query, queryTokens, synonyms)

    let step = performance.now()
    const vectorScores = new Map()
    chunks.forEach((_, index) => vectorScores.set(index, cosine(queryVector, chunkVectors[index])))
    variants.A.rankings.set(item.id, docRanking(vectorScores, chunks, args.k))
    variants.A.latencies.push(embedMs + (performance.now() - step))

    step = performance.now()
    const bm25Scores = new Map()
    chunks.forEach((_, index) => {
      const score = bm25Score(bm25, queryTokens, index)
      if (score > 0) bm25Scores.set(index, score)
    })
    variants.B.rankings.set(item.id, docRanking(bm25Scores, chunks, args.k))
    variants.B.latencies.push(embedMs + (performance.now() - step))

    step = performance.now()
    const fused = rrfFuse(vectorScores, bm25Scores, chunks)
    variants.C.rankings.set(item.id, docRanking(fused, chunks, args.k))
    variants.C.latencies.push(embedMs + (performance.now() - step))

    const base = new Map(fused)
    step = performance.now()
    const d0 = new Map()
    for (const [chunkIndex, score] of base) d0.set(chunkIndex, score + rerankBoost(chunks, chunkIndex, queryTokens, docById))
    variants.D0.rankings.set(item.id, docRanking(d0, chunks, args.k))
    variants.D0.latencies.push(embedMs + (performance.now() - step))

    step = performance.now()
    const d1 = new Map()
    for (const [chunkIndex, score] of base) d1.set(chunkIndex, score + rerankBoost(chunks, chunkIndex, expandedTokens, docById))
    variants.D1.rankings.set(item.id, docRanking(d1, chunks, args.k))
    variants.D1.latencies.push(embedMs + (performance.now() - step))
  }

  const labels = {
    A: 'A 向量召回（bge-small，产品 obsidian 检索同款模型）',
    B: 'B BM25 词法（score>0 才参与）',
    C: 'C RRF 融合（A+B，无 rerank）',
    D0: 'D0 C + 标题/标签重排（无同义词）',
    D1: 'D1 D0 + 同义词扩展（含人工词典）'
  }
  const results = {}
  for (const key of keys) {
    const evaluated = evaluate(variants[key].rankings, queries, args.k)
    results[key] = {
      label: labels[key],
      recall: evaluated.recall,
      micro: evaluated.micro,
      recall1: evaluated.recall1,
      recall3: evaluated.recall3,
      mrr: evaluated.mrr,
      p50Ms: percentile(variants[key].latencies, 50),
      p95Ms: percentile(variants[key].latencies, 95),
      costUsd: 0,
      rows: evaluated.rows,
      deltaCiVsA: key === 'A' ? null : bootstrapDelta(evaluated.rows, results.A.rows).map((n) => Number(n.toFixed(4)))
    }
  }

  const fingerprint = {
    gitRev: (() => {
      try {
        return execSync('git rev-parse --short HEAD', { cwd: REPO, encoding: 'utf8' }).trim()
      } catch {
        return 'unknown'
      }
    })(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    corpusSha256: sha256Of(args.corpus),
    queriesSha256: sha256Of(args.queries),
    synonymsSha256: sha256Of(args.synonyms),
    model: embedder.modelName,
    chunkSize: CHUNK_SIZE,
    bootstrapIterations: BOOTSTRAP_ITERS,
    bootstrapSeed: BOOTSTRAP_SEED
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const outDir = args.out || join(REPO, 'workspace', 'reports', `rag-ab-${stamp}`)
  mkdirSync(outDir, { recursive: true })
  const summary = {
    generatedAt: new Date().toISOString(),
    fixture: {
      corpus: relative(REPO, args.corpus),
      queries: relative(REPO, args.queries),
      synonyms: relative(REPO, args.synonyms),
      docs: corpus.length,
      chunks: chunks.length,
      queries: queries.length,
      k: args.k
    },
    embedding: embedder.label,
    fingerprint,
    variants: results
  }
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

  const pct = (value) => `${(value * 100).toFixed(1)}%`
  const lines = [
    '# RAG 检索 A/B 报告',
    '',
    `- 生成时间：${summary.generatedAt}（UTC）`,
    `- 语料：${corpus.length} 篇 / ${chunks.length} 个 chunk；查询：${queries.length} 条；K=${args.k}`,
    `- Embedding：${embedder.label}`,
    `- 指纹：git ${fingerprint.gitRev} / node ${fingerprint.node} / ${fingerprint.platform} / corpus ${fingerprint.corpusSha256} / queries ${fingerprint.queriesSha256}`,
    '',
    '| 变体 | Recall@K（macro） | Recall@1 | Recall@3 | micro | MRR@K | P50（端到端） | P95（端到端） | 成本 | Δ vs A（95% CI） |',
    '|---|---|---|---|---|---|---|---|---|---|'
  ]
  for (const key of keys) {
    const row = results[key]
    const ci = row.deltaCiVsA
    const deltaText = ci
      ? `${((row.recall - results.A.recall) * 100).toFixed(1)}pp（${(delta0(ci[0]) * 100).toFixed(1)} ~ ${(delta0(ci[1]) * 100).toFixed(1)}pp）`
      : '—'
    lines.push(
      `| ${row.label} | ${pct(row.recall)} | ${pct(row.recall1)} | ${pct(row.recall3)} | ${pct(row.micro)} | ${row.mrr.toFixed(3)} | ${row.p50Ms.toFixed(2)} ms | ${row.p95Ms.toFixed(2)} ms | $0（本地） | ${deltaText} |`
    )
  }

  function delta0(value) {
    return Number(value) || 0
  }

  // 结论按 CI 自动生成：CI 跨 0 就明确写"不显著"，不替产品做过度解读
  const significant = (key) => {
    const ci = results[key].deltaCiVsA
    return ci && (ci[0] > 0 || ci[1] < 0)
  }
  const conclusion = []
  if (significant('C')) conclusion.push('C（RRF）相对 A 的差异在统计上显著。')
  else conclusion.push('C（RRF）相对 A 的差异不显著（95% CI 跨 0），不能据此说混合召回更好。')
  if (significant('D0')) conclusion.push('D0（重排）相对 A 显著。')
  else conclusion.push('D0（重排）相对 A 不显著；本 fixture 上重排没有可采信收益。')
  if (significant('D1')) conclusion.push('D1（同义词+重排）相对 A 显著，但同义词表是人工按 query 写的，不能当作通用收益。')
  else conclusion.push('D1（同义词+重排）相对 A 也不显著。')

  lines.push('', '## 结论（按 CI 自动生成）', '')
  for (const line of conclusion) lines.push(`- ${line}`)
  lines.push(
    '',
    '## 口径与局限（必读）',
    '',
    `- Recall@K/MRR@K 为 doc 级；micro 为「命中相关文档数/标注总数」，macro 为逐条 query 平均。`,
    '- 延迟为单条 query 端到端（query embedding + 两路召回 + 融合 + 重排），不含索引构建；n=20 的 P95 只作量级参考。',
    '- A 的文本拼了 title/tags/heading/content；产品 indexer 只 embed content，两者不完全等价（会在报告里标明）。',
    '- fixture 是自造制度文档与自造 query；D1 的同义词表是人工写的，存在评测集调参风险，不能对外宣称"检索改动有效"。',
    '- 真实 API 成本、索引构建成本不在本报告口径内。',
    ''
  )
  lines.push('## 逐条结果（A / C / D1）', '', '| query | 相关 | A top-K | C top-K | D1 top-K | A recall | C recall | D1 recall |', '|---|---|---|---|---|---|---|---|')
  queries.forEach((item, index) => {
    const a = results.A.rows[index]
    const c = results.C.rows[index]
    const d1 = results.D1.rows[index]
    lines.push(
      `| ${item.id} ${item.query} | ${item.relevant.join(', ')} | ${a.top.join(', ')} | ${c.top.join(', ')} | ${d1.top.join(', ')} | ${a.recall.toFixed(2)} | ${c.recall.toFixed(2)} | ${d1.recall.toFixed(2)} |`
    )
  })
  writeFileSync(join(outDir, 'report.md'), `${lines.join('\n')}\n`, 'utf8')

  console.log(lines.slice(0, 13).join('\n'))
  console.log(`\n结论：${conclusion.join(' ')}`)
  console.log(`报告目录：${outDir}`)
  return 0
}

try {
  process.exit(await main())
} catch (error) {
  console.error(`❌ RAG A/B 失败：${error?.message ?? error}`)
  process.exit(1)
}
