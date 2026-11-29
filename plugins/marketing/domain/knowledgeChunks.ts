// plugins/marketing/domain/knowledgeChunks.ts —— 资料分块与相关片段选择（纯函数，可测）
//
// phase 3 的核心：内容生成不再把整篇资料塞进 prompt，而是按「本次选题」检索最相关的片段。
// 真机背景：4 篇资料 55,684 字全量注入 ≈ 5 万 tokens/次；分块检索后只注入相关片段。
//
// 对抗审查后的关键约束（v2）：
//   1. **预算够就按篇全量**：所有片段总价 ≤ 预算时整篇注入，绝不因为「每篇最多 4 段」丢价格/品牌段。
//   2. **预算紧时保覆盖、保事实段**：先按分数取，再补「每篇第一段 + 价目/套系/FAQ 的事实段」，
//      避免 query 命中中段却把价格段排除。
//   3. **严格不超预算**：任何片段都先算价（正文 + 标题 + 开销）再决定是否放入；装不下就不放。
//   4. 角色类文档（doc_type=character）不参与内容生成。
//
// 不落库：chunks 在构包时按需切分（55k 字切分 <5ms），避免 chunk 表/KV 写放大。

export interface ChunkSourceDoc {
  id: string
  title: string
  type?: string | null
  content: string
  /** 资料分析结果（可选，且调用方已校验新鲜度）：用于排除角色类 / keyword 加权 */
  analysis?: {
    docType: string
    summary: string
    keywords: string[]
  } | null
}

export interface KnowledgeChunk {
  /** 所属资料 id */
  knowledgeId: string
  /** 在原文里的片段序号（0 起） */
  index: number
  title: string
  content: string
  chars: number
  score: number
}

export interface ChunkSelectOptions {
  /** 片段目标长度（字符）；默认 900 */
  maxChars?: number
  /** 片段预算（token）；由调用方按 Context Budget 剩余量算 */
  maxTokens: number
  /** 估算 token 的函数（与 Context Engine 同口径，注入避免两套口径） */
  estimateTokens: (text: string) => number
  /** 预算竞争时单篇最多贡献几个片段；默认 4（预算够时不受限） */
  maxChunksPerDoc?: number
}

export interface ChunkSelectResult {
  selected: KnowledgeChunk[]
  /** 一个片段都没进包的资料 id（不含主动排除的角色类） */
  droppedIds: string[]
  /** 按类型主动排除的资料 id（角色类） */
  excludedIds: string[]
  /** 候选资料切出的片段总数（用于判断是否「全量覆盖」） */
  totalChunks: number
}

const DEFAULT_CHUNK_CHARS = 900

/** 价目/合规/联系方式等「事实段」特征：预算紧时优先保留 */
const FACT_PATTERN = /(价|¥|￥|元|套餐|套系|包含|含|电话|地址|退|改|保障|预约|不)/

/** 按段落切块：合并小段到 ≤maxChars，超长段按 code point 硬切；保留原文顺序 */
export function splitKnowledgeChunks(content: string, maxChars = DEFAULT_CHUNK_CHARS): string[] {
  const text = String(content ?? '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  const requested = Number.isFinite(maxChars) ? Math.floor(maxChars) : DEFAULT_CHUNK_CHARS
  const max = Math.max(200, requested)
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean)
  const chunks: string[] = []
  let buffer = ''
  const flush = (): void => {
    const trimmed = buffer.trim()
    if (trimmed) chunks.push(trimmed)
    buffer = ''
  }
  const charsOf = (value: string): number => Array.from(value).length
  for (const paragraph of paragraphs) {
    if (charsOf(paragraph) <= max) {
      if (buffer && charsOf(buffer) + 2 + charsOf(paragraph) > max) flush()
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph
      continue
    }
    flush()
    const chars = Array.from(paragraph)
    for (let start = 0; start < chars.length; start += max) {
      chunks.push(chars.slice(start, start + max).join(''))
    }
  }
  flush()
  return chunks
}

/** query 分词：按空白/标点切；中文长词再按 2-gram 补充（LIKE 不友好，但足够做加权） */
export function queryTerms(query: string | null | undefined): string[] {
  const text = String(query ?? '').trim().toLowerCase()
  if (!text) return []
  const base = text
    .split(/[\s,，。；;、/|\\()（）【】[\]{}"'“”‘’!！?？:：]+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 1)
  const terms = new Set<string>()
  for (const term of base) {
    terms.add(term)
    if (/[\u4e00-\u9fff]/.test(term) && term.length > 2) {
      for (let i = 0; i + 2 <= term.length; i += 1) terms.add(term.slice(i, i + 2))
    }
  }
  return [...terms].filter((term) => term.length >= 1)
}

function countHits(text: string, terms: string[]): number {
  if (!text || !terms.length) return 0
  const lower = text.toLowerCase()
  let hits = 0
  for (const term of terms) {
    let index = lower.indexOf(term)
    while (index >= 0) {
      hits += 1
      index = lower.indexOf(term, index + term.length)
    }
  }
  return hits
}

function chunkTitle(docTitle: string, index: number, total: number): string {
  return total > 1 ? `${docTitle} · 片段${index + 1}` : docTitle
}

/**
 * 片段评分：正文命中 + 片段标题命中（仅第一段视为标题命中）×2
 * + keywords 在正文里命中 ×2 + 资料类型权重 + 事实段 +2。
 * 不把整篇标题命中摊到每个片段（否则短无关片段会压过长相关片段）。
 */
function scoreChunk(chunk: KnowledgeChunk, terms: string[], doc: ChunkSourceDoc, chunkCount: number): number {
  const bodyHits = countHits(chunk.content, terms)
  const titleHits = chunk.index === 0 ? countHits(doc.title, terms) * 2 : 0
  const keywords = (doc.analysis?.keywords ?? []).map((keyword) => keyword.toLowerCase())
  const keywordHits = terms.filter(
    (term) => keywords.some((keyword) => keyword.includes(term)) && chunk.content.toLowerCase().includes(term)
  ).length * 2
  const docType = doc.analysis?.docType ?? 'other'
  const typeBoost = docType === 'price' || docType === 'package' ? 2 : docType === 'faq' ? 1 : 0
  const factBoost = FACT_PATTERN.test(chunk.content) ? 2 : 0
  void chunkCount
  return bodyHits + titleHits + keywordHits + typeBoost + factBoost
}

function chunkCost(chunk: KnowledgeChunk, estimateTokens: (text: string) => number): number {
  // 正文 + 标题 + 渲染开销（【】/序号等），保守一点
  return estimateTokens(chunk.content) + estimateTokens(chunk.title) + 8
}

/**
 * 选择相关片段：排除角色类 → 预算够则整篇全量 → 否则按分数取 + 覆盖/事实段补齐 → 严格预算。
 * 无 query 命中时按资料顺序取（不是「零分片段填满预算」）。
 */
export function selectRelevantChunks(
  docs: ChunkSourceDoc[],
  query: string | null | undefined,
  options: ChunkSelectOptions
): ChunkSelectResult {
  const terms = queryTerms(query)
  const maxPerDoc = Math.max(1, Math.floor(options.maxChunksPerDoc ?? 4))
  const estimate = options.estimateTokens
  const maxChars = options.maxChars ?? DEFAULT_CHUNK_CHARS
  const budget = Number.isFinite(options.maxTokens) ? Math.max(0, Math.floor(options.maxTokens)) : 0
  const excludedIds: string[] = []
  const droppedIds: string[] = []
  const selected: KnowledgeChunk[] = []

  const docChunks: Array<{ doc: ChunkSourceDoc; chunks: KnowledgeChunk[] }> = []
  let totalChunks = 0
  for (const doc of docs) {
    if (doc.analysis?.docType === 'character') {
      excludedIds.push(doc.id)
      continue
    }
    const parts = splitKnowledgeChunks(doc.content, maxChars)
    totalChunks += parts.length
    const chunks = parts.map((part, index) => {
      const chunk: KnowledgeChunk = {
        knowledgeId: doc.id,
        index,
        title: chunkTitle(doc.title, index, parts.length),
        content: part,
        chars: Array.from(part).length,
        score: 0
      }
      chunk.score = scoreChunk(chunk, terms, doc, parts.length)
      return chunk
    })
    docChunks.push({ doc, chunks })
  }

  // 1) 预算够：按篇全量（不因为 maxChunksPerDoc 丢段）
  const allChunks = docChunks.flatMap((item) => item.chunks)
  const allCost = allChunks.reduce((sum, chunk) => sum + chunkCost(chunk, estimate), 0)
  if (allChunks.length > 0 && allCost <= budget) {
    selected.push(...allChunks)
    return { selected, droppedIds, excludedIds, totalChunks }
  }

  // 2) 预算紧：按分数取（同分按资料顺序/片段顺序稳定）
  const ranked = allChunks
    .map((chunk, order) => ({ chunk, order }))
    .filter((item) => item.chunk.score > 0)
    .sort((a, b) => b.chunk.score - a.chunk.score || a.order - b.order)
  let used = 0
  const perDoc = new Map<string, number>()
  const chosen = new Set<string>()
  const keyOf = (chunk: KnowledgeChunk): string => `${chunk.knowledgeId}#${chunk.index}`
  const tryAdd = (chunk: KnowledgeChunk): boolean => {
    const count = perDoc.get(chunk.knowledgeId) ?? 0
    if (count >= maxPerDoc) return false
    const cost = chunkCost(chunk, estimate)
    if (used + cost > budget) return false
    selected.push(chunk)
    chosen.add(keyOf(chunk))
    used += cost
    perDoc.set(chunk.knowledgeId, count + 1)
    return true
  }
  for (const item of ranked) {
    if (selected.length >= 1 && used >= budget) break
    tryAdd(item.chunk)
  }

  // 3) 覆盖兜底：每篇至少第一段（预算允许时）；价目/套系/FAQ 再保一个事实段
  for (const { doc, chunks } of docChunks) {
    if (!chunks.length) continue
    const covered = chunks.some((chunk) => chosen.has(keyOf(chunk)))
    if (!covered) {
      if (tryAdd(chunks[0])) continue
      continue
    }
    const docType = doc.analysis?.docType ?? 'other'
    if (docType === 'price' || docType === 'package' || docType === 'faq') {
      const hasFact = chunks.some((chunk) => chosen.has(keyOf(chunk)) && FACT_PATTERN.test(chunk.content))
      if (!hasFact) {
        const fact = chunks.find((chunk) => FACT_PATTERN.test(chunk.content) && !chosen.has(keyOf(chunk)))
        if (fact) {
          const count = perDoc.get(fact.knowledgeId) ?? 0
          if (count < maxPerDoc) tryAdd(fact)
        }
      }
    }
  }

  // 4) 完全无命中（terms 为空/全零）：按资料顺序取片段（预算内），不是「零分填满」
  if (selected.length === 0) {
    for (const { chunks } of docChunks) {
      for (const chunk of chunks) {
        if (tryAdd(chunk)) {
          // 一份资料取到就够兜底，避免又变成全量
          break
        }
      }
      if (selected.length >= Math.min(2, docChunks.length)) break
    }
  }

  // 5) 稳定顺序：按资料顺序 + 片段顺序输出（便于 prompt 与测试）
  const orderIndex = new Map<string, number>()
  docChunks.forEach((item, docIndex) => orderIndex.set(item.doc.id, docIndex))
  selected.sort(
    (a, b) =>
      (orderIndex.get(a.knowledgeId) ?? 0) - (orderIndex.get(b.knowledgeId) ?? 0) || a.index - b.index
  )

  const coveredDocs = new Set(selected.map((chunk) => chunk.knowledgeId))
  for (const { doc } of docChunks) {
    if (!coveredDocs.has(doc.id)) droppedIds.push(doc.id)
  }
  return { selected, droppedIds, excludedIds, totalChunks }
}
