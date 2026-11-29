// plugins/marketing/domain/knowledgeAnalysis.ts —— 商家资料分析（纯逻辑 + KV 存储）
//
// 为什么要有它：用户问「为什么有了 Obsidian 知识库，营销里还有一个知识库」。Obsidian 是
// 个人笔记（角色检索用），商家资料库是**项目级 AI 资料**——但导入后只是「塞进去」，没人
// 理解它是什么、该不该给内容生成用、和商家资料哪里冲突。分析这一步补的就是「入库时读懂」：
//   - doc_type：决定「参不参与内容生成」（角色类文档别混进商家事实）
//   - summary / keywords：内容生成做相关性排序、UI 展示
//   - business_suggestions：给商家大脑「建议补充」，**不自动写**
//   - content_hash：增量判断，只有新增/更新才重新分析
//
// 存储形态（对抗审查阻断项）：**每 project 一个 KV 键**，值是 `{ knowledgeId: record }` 的 map。
// 为什么：插件 KV 每次 set 都会全量重写 plugin-kv.json；如果每篇文档一个键，删商家要逐键写，
// 55k 篇时会长时间阻塞主进程。单键 map 让「删商家」变成一次 set（仍不是最终解，phase 2 换表）。
// 同时加单商家条数上限，超出丢最旧，避免 map 无限膨胀。
//
// 纯函数（策略/解析/存储）都可单测；真正调模型的编排在 knowledgeAnalyzer.ts。

import { createHash } from 'node:crypto'
import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import { BUSINESS_FIELDS } from './businessManager'
import { extractJsonObject } from './jsonExtract'

export const KNOWLEDGE_DOC_TYPES = ['price', 'package', 'faq', 'brand', 'case', 'character', 'other'] as const
export type KnowledgeDocType = (typeof KNOWLEDGE_DOC_TYPES)[number]

export const KNOWLEDGE_ANALYSIS_STATUSES = ['analyzing', 'done', 'failed'] as const
export type KnowledgeAnalysisStatus = (typeof KNOWLEDGE_ANALYSIS_STATUSES)[number]

/** 分析时喂给模型的正文上限（字符）。超长先截断并标记 truncated，不静默丢 */
export const ANALYSIS_MAX_CONTENT_CHARS = 12_000
export const ANALYSIS_SUMMARY_MAX = 120
export const ANALYSIS_KEYWORDS_MAX = 10
export const ANALYSIS_SUGGESTIONS_MAX = 8
export const ANALYSIS_EVIDENCE_MAX = 120
export const ANALYSIS_QUALITY_FLAGS_MAX = 8
/** quality_flags 只接受这几个枚举值（模型爱编，不校验会污染过滤逻辑） */
export const KNOWLEDGE_QUALITY_FLAGS = [
  'duplicate',
  'too-short',
  'outdated',
  'price-suspect',
  'no-usable-facts'
] as const
/** 同一商家最多保留的分析记录数（KV 单键 map 的规模上限；超出丢最旧） */
export const ANALYSIS_MAX_ITEMS_PER_PROJECT = 500
/** analyzing 超过这个时长视为中断，批量可重试 */
export const ANALYSIS_STALE_MS = 10 * 60_000
/** 一次批量分析最多处理多少篇（避免单个 IPC 跑 500×120s） */
export const ANALYSIS_BATCH_MAX = 50

export interface KnowledgeBusinessSuggestion {
  /** businesses 字段名（白名单见 businessManager.BUSINESS_FIELDS） */
  field: string
  value: string
  /** 原文依据（摘一句），供人核对；不允许空 */
  evidence: string
}

export interface KnowledgeAnalysisRecord {
  knowledgeId: string
  projectId: string
  /** 分析时（标题+类型+正文）的哈希；用于「内容没变不重跑」 */
  contentHash: string
  status: KnowledgeAnalysisStatus
  docType: KnowledgeDocType
  summary: string
  keywords: string[]
  businessSuggestions: KnowledgeBusinessSuggestion[]
  conflicts: string[]
  qualityFlags: string[]
  /** 正文超上限被截断分析；结果仍可用，但提示「未覆盖全文」 */
  truncated: boolean
  model: string | null
  /** analyzing 时是开始时间；done/failed 时是完成时间 */
  analyzedAt: number | null
  errorCode: string | null
}

export interface KnowledgeAnalysisDoc {
  id: string
  title: string
  type: string
  content: string
}

/** 正文哈希（sha256，hex）；用于增量分析判断 */
export function contentHashOf(content: string): string {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex')
}

/**
 * 文档级哈希：标题/类型也进 prompt，所以也要参与增量判断
 * （只 hash 正文会导致「改标题不重分析」，摘要/关键词过期）。
 */
export function analysisContentHash(doc: KnowledgeAnalysisDoc): string {
  return contentHashOf(`${String(doc.title ?? '')}\n${String(doc.type ?? '')}\n${String(doc.content ?? '')}`)
}

/**
 * 是否需要（重新）分析：没记录 / 内容变了 / 上次失败 / analyzing 卡死超时。
 * analyzing 卡死（进程退出/崩溃）如果不重试，UI 会永远显示「分析中」且批量 0 篇。
 */
export function needsAnalysis(
  record: KnowledgeAnalysisRecord | null,
  contentHash: string,
  options: { now?: number; staleMs?: number } = {}
): boolean {
  if (!record) return true
  if (record.status === 'failed') return true
  if (record.status === 'analyzing') {
    const now = options.now ?? Date.now()
    const staleMs = options.staleMs ?? ANALYSIS_STALE_MS
    const startedAt = record.analyzedAt ?? 0
    return startedAt <= 0 || now - startedAt > staleMs
  }
  return record.contentHash !== contentHash
}

// ── 提示词 ──────────────────────────────────────────────────────────────────

export interface AnalysisPromptInput {
  title: string
  type: string
  content: string
}

/** system + user 两段；截断标记显式写进 prompt（模型要知道「没看到全文」） */
export function buildAnalysisMessages(doc: AnalysisPromptInput): {
  system: string
  user: string
  truncated: boolean
} {
  const raw = String(doc.content ?? '')
  const truncated = raw.length > ANALYSIS_MAX_CONTENT_CHARS
  const content = truncated ? raw.slice(0, ANALYSIS_MAX_CONTENT_CHARS) : raw
  const system = [
    '你是「商家资料分析器」。只做信息整理，不创作、不补全、不猜。',
    '输入是一份商家资料（可能是价目表/套餐、课程/工具介绍、FAQ/品牌介绍/案例/角色说明）。',
    '输出必须是单个 JSON 对象，不要 markdown、不要解释文字。字段：',
    '{',
    '  "doc_type": "price|package|faq|brand|case|character|other",',
    '  "summary": "≤120 字的中文摘要（这份资料能回答老板的什么问题）",',
    '  "keywords": ["5-10 个检索词"],',
    '  "business_suggestions": [{"field":"name|brand|city|address|phone|positioning|target_customer|tone","value":"建议值","evidence":"原文里的一句依据"}],',
    '  "conflicts": ["与本商家其它资料可能冲突的点（没依据就空数组）"],',
    '  "quality_flags": ["duplicate|too-short|outdated|price-suspect|no-usable-facts"]',
    '}',
    '规则：evidence 必须能在原文里找到；拿不到值就不要给建议；宁缺毋滥。'
  ].join('\n')
  // 标题单独一行时也要防「伪造段结构」：把换行压成空格
  const safeTitle = String(doc.title ?? '').replace(/\s+/g, ' ').trim() || '（无标题）'
  const user = [
    `标题：${safeTitle}`,
    `文件类型：${String(doc.type ?? '').replace(/\s+/g, ' ').trim() || 'text'}`,
    truncated ? `注意：正文超过 ${ANALYSIS_MAX_CONTENT_CHARS} 字，以下只是前 ${ANALYSIS_MAX_CONTENT_CHARS} 字。` : '',
    '',
    '正文：',
    content
  ].join('\n')
  return { system, user, truncated }
}

// ── 输出解析（模型经常不老实：围栏/夹解释文字） ─────────────────────────────

export interface ParsedAnalysis {
  docType: KnowledgeDocType
  summary: string
  keywords: string[]
  businessSuggestions: KnowledgeBusinessSuggestion[]
  conflicts: string[]
  qualityFlags: string[]
}

function clip(text: unknown, max: number): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join('')
}

function stringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const text = clip(item, maxChars)
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

/**
 * 解析模型输出为分析结果。
 * 解析不出对象 / 合法 JSON 但没有任何可用字段（{}、{"foo":1}）一律抛 VALIDATION_ERROR——
 * 静默返回空分析会让 UI 显示「已分析」但毫无作用，比失败更糟。
 * 字段/枚举白名单：business_suggestions.field 必须在 BUSINESS_FIELDS 内（否则 phase 2 采纳会写坏数据），
 * quality_flags 必须在 KNOWLEDGE_QUALITY_FLAGS 内。
 */
export function parseAnalysisOutput(raw: string): ParsedAnalysis {
  const text = String(raw ?? '')
  const jsonText = extractJsonObject(text)
  const fail = (reason: string, message: string): never => {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, message, {
      reason,
      sample: text.slice(0, 200)
    })
  }
  if (!jsonText) return fail('analysis-unparsable', '模型未返回可解析的资料分析 JSON')
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return fail('analysis-unparsable', '资料分析 JSON 解析失败')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('analysis-unparsable', '资料分析结果必须是 JSON 对象')
  }
  const obj = parsed as Record<string, unknown>
  const rawType = String(obj.doc_type ?? '').trim().toLowerCase()
  const docType: KnowledgeDocType =
    (KNOWLEDGE_DOC_TYPES as readonly string[]).includes(rawType) ? (rawType as KnowledgeDocType) : 'other'
  const suggestions: KnowledgeBusinessSuggestion[] = []
  if (Array.isArray(obj.business_suggestions)) {
    for (const item of obj.business_suggestions) {
      if (!item || typeof item !== 'object') continue
      const s = item as Record<string, unknown>
      const field = clip(s.field, 40)
      const value = clip(s.value, 200)
      const evidence = clip(s.evidence, ANALYSIS_EVIDENCE_MAX)
      if (!field || !value || !evidence) continue
      if (!(BUSINESS_FIELDS as readonly string[]).includes(field)) continue
      suggestions.push({ field, value, evidence })
      if (suggestions.length >= ANALYSIS_SUGGESTIONS_MAX) break
    }
  }
  const summary = typeof obj.summary === 'string' ? clip(obj.summary, ANALYSIS_SUMMARY_MAX) : ''
  const keywords = stringList(obj.keywords, ANALYSIS_KEYWORDS_MAX, 20)
  const conflicts = stringList(obj.conflicts, 5, 120)
  const qualityFlags = stringList(obj.quality_flags, ANALYSIS_QUALITY_FLAGS_MAX, 40).filter((flag) =>
    (KNOWLEDGE_QUALITY_FLAGS as readonly string[]).includes(flag)
  )
  if (!summary && !keywords.length && !suggestions.length && docType === 'other') {
    return fail('analysis-empty', '资料分析结果为空（缺少可用字段）')
  }
  return { docType, summary, keywords, businessSuggestions: suggestions, conflicts, qualityFlags }
}

// ── KV 存储（每 project 单键 map；删商家 = 一次写） ──────────────────────────

export interface KnowledgeAnalysisKvLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<void>
  keys?(): Promise<string[]>
}

const KEY_PREFIX = 'knowledge-analysis:'
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/

function keyOf(projectId: string): string {
  return `${KEY_PREFIX}${projectId}`
}

function parseRecord(raw: unknown): KnowledgeAnalysisRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Partial<KnowledgeAnalysisRecord>
  if (!obj.knowledgeId || !obj.projectId || !obj.contentHash) return null
  return {
    knowledgeId: String(obj.knowledgeId),
    projectId: String(obj.projectId),
    contentHash: String(obj.contentHash),
    status: (KNOWLEDGE_ANALYSIS_STATUSES as readonly string[]).includes(String(obj.status))
      ? (obj.status as KnowledgeAnalysisStatus)
      : 'failed',
    docType: (KNOWLEDGE_DOC_TYPES as readonly string[]).includes(String(obj.docType))
      ? (obj.docType as KnowledgeDocType)
      : 'other',
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    keywords: Array.isArray(obj.keywords) ? obj.keywords.map(String).slice(0, ANALYSIS_KEYWORDS_MAX) : [],
    businessSuggestions: Array.isArray(obj.businessSuggestions)
      ? (obj.businessSuggestions as KnowledgeBusinessSuggestion[]).filter(
          (item) => item && typeof item === 'object' && item.field && item.value && item.evidence
        )
      : [],
    conflicts: Array.isArray(obj.conflicts) ? obj.conflicts.map(String).slice(0, 5) : [],
    qualityFlags: Array.isArray(obj.qualityFlags)
      ? obj.qualityFlags.map(String).slice(0, ANALYSIS_QUALITY_FLAGS_MAX)
      : [],
    truncated: obj.truncated === true,
    model: typeof obj.model === 'string' ? obj.model : null,
    analyzedAt: typeof obj.analyzedAt === 'number' ? obj.analyzedAt : null,
    errorCode: typeof obj.errorCode === 'string' ? obj.errorCode : null
  }
}

export interface KnowledgeAnalysisStore {
  get(projectId: string, knowledgeId: string): Promise<KnowledgeAnalysisRecord | null>
  list(projectId: string): Promise<KnowledgeAnalysisRecord[]>
  save(record: KnowledgeAnalysisRecord): Promise<void>
  remove(projectId: string, knowledgeId: string): Promise<void>
  removeForProject(projectId: string): Promise<number>
}

export function createKnowledgeAnalysisStore(options: {
  kv: KnowledgeAnalysisKvLike | null
  now?: () => number
}): KnowledgeAnalysisStore {
  const { kv } = options
  const now = options.now ?? (() => Date.now())

  function requireProject(projectId: string): void {
    if (!ID_RE.test(projectId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '非法 projectId', { projectId })
    }
  }

  function readMap(projectId: string, raw: string | null): Map<string, KnowledgeAnalysisRecord> {
    const map = new Map<string, KnowledgeAnalysisRecord>()
    if (!raw) return map
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object') return map
      for (const [knowledgeId, value] of Object.entries(parsed)) {
        const record = parseRecord(value)
        if (record && record.projectId === projectId && record.knowledgeId === knowledgeId) {
          map.set(knowledgeId, record)
        }
      }
    } catch {
      // 单键内容损坏：按空 map 处理（下次 save 会覆盖重建）
    }
    return map
  }

  async function load(projectId: string): Promise<Map<string, KnowledgeAnalysisRecord>> {
    if (!kv) return new Map()
    requireProject(projectId)
    return readMap(projectId, await kv.get(keyOf(projectId)))
  }

  async function persist(projectId: string, map: Map<string, KnowledgeAnalysisRecord>): Promise<void> {
    if (!kv) return
    // 规模上限：按 analyzedAt 丢最旧；analyzing 排最后（不丢正在跑的）
    if (map.size > ANALYSIS_MAX_ITEMS_PER_PROJECT) {
      const ordered = [...map.values()].sort((a, b) => {
        const at = a.status === 'analyzing' ? Number.MAX_SAFE_INTEGER : (a.analyzedAt ?? 0)
        const bt = b.status === 'analyzing' ? Number.MAX_SAFE_INTEGER : (b.analyzedAt ?? 0)
        return at - bt
      })
      const drop = ordered.slice(0, map.size - ANALYSIS_MAX_ITEMS_PER_PROJECT)
      for (const record of drop) map.delete(record.knowledgeId)
    }
    const payload: Record<string, KnowledgeAnalysisRecord> = {}
    for (const [knowledgeId, record] of map) payload[knowledgeId] = record
    await kv.set(keyOf(projectId), JSON.stringify(payload))
  }

  return {
    async get(projectId, knowledgeId) {
      if (!kv) return null
      if (!ID_RE.test(knowledgeId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '非法 knowledgeId', { knowledgeId })
      }
      return (await load(projectId)).get(knowledgeId) ?? null
    },

    async list(projectId) {
      if (!kv) return []
      const map = await load(projectId)
      return [...map.values()].sort((a, b) => (b.analyzedAt ?? 0) - (a.analyzedAt ?? 0))
    },

    async save(record) {
      if (!kv) return
      requireProject(record.projectId)
      if (!ID_RE.test(record.knowledgeId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '非法 knowledgeId', { knowledgeId: record.knowledgeId })
      }
      const map = await load(record.projectId)
      map.set(record.knowledgeId, { ...record, analyzedAt: record.analyzedAt ?? now() })
      await persist(record.projectId, map)
    },

    async remove(projectId, knowledgeId) {
      if (!kv) return
      if (!ID_RE.test(knowledgeId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '非法 knowledgeId', { knowledgeId })
      }
      const map = await load(projectId)
      if (!map.delete(knowledgeId)) return
      await persist(projectId, map)
    },

    async removeForProject(projectId) {
      if (!kv) return 0
      requireProject(projectId)
      const map = await load(projectId)
      const removed = map.size
      // 单键形态：删商家只需一次 set（旧「每篇一 key」形态要 55k 次全量写）
      await kv.set(keyOf(projectId), null)
      return removed
    }
  }
}
