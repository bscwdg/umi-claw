// contextEngine.ts —— Context Engine（PLAN-2.0.md Commit 06）
//
// 契约（§一 产品智能原则 / §二 硬规则 9、13 / §四 Schema / §五 IPC / §六 Context Pack / §七 Commit 06）：
//   - 交付物：把 **Business + Knowledge + Watchlist + Platform** 组装成一个 **Context Pack**
//     （§六 原文：`{ business, knowledge[], watchlist[], customer, platform, task }`），
//     **一次组装、一次调用**。消费方是主进程侧 07（Gateway Client）/ 08（Advisor）/ 09（Content Center）。
//   - **Knowledge 检索策略（§六 v1.10 写死，本提交落地）**：α 阶段**预算内全量打包** ——
//     先本地估算 business + 全部 ready knowledge 的 token；占所选模型上下文窗口 ≤60% 时**全部注入、
//     不做检索**；**超预算才退化为 LIKE 关键词裁剪**（按 query 命中排序截断并标注截断）。
//     理由：顾问类问题（「客户嫌贵怎么回」）与文档标题（「套系价目表」）常无字面重合，
//     LIKE 会漏掉最相关的资料；只有全量注入才验证得了「AI 认识这个商家」。
//   - **token 一律本地估算，不依赖 Gateway**：Commit 00 实测 Gateway 的 `usage` 恒为 0
//     （prompt/completion/total 全 0），预算不能建立在它的统计上。估算器是确定性的启发式
//     （中日韩字符 1 token/字、ASCII 1/4 token/字符、换行 1、其余 1.5），**偏保守（宁可少塞）**；
//     标定与局限见「待拍板」。
//   - **不裁剪 business**：business 是「AI 认识你」的核心（§一 产品智能原则），预算只作用于
//     knowledge。business 自身就超预算时记日志并让 knowledge 空载，而不是把商家资料砍一半。
//   - **不静默丢**：没进包的 ready 条目一律在 `dropped[]` 留痕（含原因）；被截断的条目
//     `truncated:true` 且正文带显式标记（与 knowledgeManager 的超长截断同精神）。
//   - **硬规则 9**：每个方法显式接收 projectId，绝不读 currentProject 隐式推断。
//   - **硬规则 13**：本模块**不做任何 HTTP 调用、不碰 GATEWAY_TOKEN**（那是 07 的职责）；
//     本文件不 import 任何网络模块，唯一出站路径由 07 提供。
//   - 本模块**不 import electron**，依赖（四个 Manager + logger）全部注入 → 纯 Node 可 bundle 测试。
//
// 与 §五 IPC 的关系：§五 **没有** context pack 的渲染端通道（`marketing.context` 是
// current-project 切换，属 Commit 03）。Context Pack 是**主进程内部**的数据结构，消费方是
// 07/08/09 的主进程代码，所以本提交**不新增 IPC 通道**，只把引擎接进主进程 wiring（见汇报「待拍板」）。

import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import {
  BUSINESS_COMPLETENESS_FIELDS,
  WATCHLIST_MAX,
  type BusinessManager,
  type BusinessRow,
  type WatchlistManager
} from './businessManager'
import {
  KNOWLEDGE_QUERY_MAX_LENGTH,
  KNOWLEDGE_STATUS_READY,
  MAX_SEARCH_LIMIT,
  type KnowledgeManager,
  type KnowledgeRow
} from './knowledgeManager'
import type { ProjectManager } from './projectManager'
import { resolvePlatformRule, type PromptOverrideMap } from './promptRegistry'
import { estimateTokens, sliceToTokenBudget } from '@umi/plugin-sdk/official-context'
import { assembleLoop } from '@umi/plugin-sdk/official-context'
import { computeBudget } from '@umi/plugin-sdk/official-context'
import { selectRelevantChunks } from './knowledgeChunks'
import { analysisContentHash } from './knowledgeAnalysis'
export { estimateTokens, sliceToTokenBudget }
import { shortTitle } from '@umi/plugin-sdk/official-context'

import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
  MAX_CONTEXT_WINDOW_TOKENS,
  KNOWLEDGE_ITEM_MIN_TOKENS,
  ITEM_TRUNCATE_MARKER,
  DROPPED_TITLES_SHOWN,
} from '@umi/plugin-sdk/official-context'
export { DROPPED_TITLE_MAX_CHARS } from '@umi/plugin-sdk/official-context'
export {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
  MAX_CONTEXT_WINDOW_TOKENS,
  KNOWLEDGE_ITEM_MIN_TOKENS,
  ITEM_TRUNCATE_MARKER,
  DROPPED_TITLES_SHOWN,
}

// ── 常量（§六 / §七 Commit 06 / §十） ─────────────────────────────────────────

/** §四 `contents.platform`：发布平台（xiaohongshu / douyin）；Commit 10 起规则模板挂 pack.platformRule */
export const PLATFORMS = ['xiaohongshu', 'douyin'] as const
export type Platform = (typeof PLATFORMS)[number]

/** §六 Context Pack 的六个键（顺序即渲染顺序；静态可核对，防「加了字段没人知道」） */
export const CONTEXT_PACK_KEYS = ['business', 'knowledge', 'watchlist', 'customer', 'platform', 'task'] as const

/** **预算比例：business + knowledge 最多占上下文窗口的 60%**（§六 原文，其余留给对话历史/生成/平台规则） */
export const CONTEXT_BUDGET_RATIO = 0.6

/** 单次从 worker 读入的 ready 条目上限（worker `opList` 的 limit 上限就是 5000） */
export const KNOWLEDGE_PACK_MAX_ITEMS = 5_000

/** 每个区块的固定开销（标题、分隔、字段名）——估算时先扣掉，避免「账面上刚好、实际超了」 */
export const PACK_OVERHEAD_TOKENS = 64

/** `task` / `customer` 入参长度上限（防调用方把整篇对话塞进来） */
export const PACK_TEXT_MAX_LENGTH = 500

/** 未分类关注词的展示占位（`project_watchlist.type` 允许为 NULL） */
const WATCH_TYPE_LABELS: Record<string, string> = {
  industry: '行业',
  product: '产品',
  audience: '受众',
  region: '地域'
}

// ── 类型 ────────────────────────────────────────────────────────────────────

export type PackMode = 'full' | 'truncated'
/** 全量打包 / LIKE 关键词裁剪 / 超预算但无 query 时按时间裁剪 */
export type RetrievalMode = 'full' | 'like' | 'recency' | 'chunks'

export interface ContextBudget {
  contextWindowTokens: number
  ratio: number
  /** 本次允许 business + knowledge 使用的 token（= floor(window × ratio)） */
  budgetTokens: number
  /** 实际用量（= 渲染后的真实估算，含区块开销） */
  usedTokens: number
  remainingTokens: number
  /** 留给对话历史 / 生成 / 平台规则的余量（= window − budgetTokens） */
  reservedTokens: number
  mode: PackMode
  knowledgeTotal: number
  knowledgeIncluded: number
  knowledgeDropped: number
  truncatedItems: number
  /** true = 库里的 ready 条目数触到 worker 单次读取上限，可能还有没读到的（显式标记，不静默） */
  listLimited: boolean
  /** business 自身超预算时为 true（此时 knowledge 空载，见文件头「不裁剪 business」） */
  businessOverBudget: boolean
  /** 知识预算上限（token，cap 生效时非 null）；UI 展示/诊断用 */
  knowledgeCap?: number | null
}

export interface PackedKnowledge {
  id: string
  /** 分块检索时：所属资料 id（id 是「资料#片段」唯一键） */
  knowledgeId?: string
  title: string
  type: string
  sourceName: string | null
  sourcePath: string | null
  content: string
  chars: number
  estimatedTokens: number
  truncated: boolean
  /** 裁剪模式下是否被 LIKE 关键词命中（全量模式下恒为 false，因为压根没做检索） */
  matchedQuery: boolean
}

export type DroppedReason = 'budget' | 'empty-content'

export interface DroppedKnowledge {
  id: string
  title: string
  reason: DroppedReason
}

export interface BusinessCompleteness {
  percent: number
  filled: string[]
  missing: string[]
}

export interface PackedWatchWord {
  keyword: string
  type: string | null
}

export interface RetrievedInfo {
  mode: RetrievalMode
  query: string | null
  /** LIKE 命中的 ready 条目数（全量模式下为 0：没做检索）；分块模式下为片段数 */
  hits: number
  /** 按资料类型主动排除的（分块检索时，角色类不参与内容生成） */
  excluded?: Array<{ id: string; title: string }>
}

/** §六 Context Pack（六个键 + 一轮组装的预算/取舍账本） */
export interface ContextPack {
  projectId: string
  projectName: string
  projectIndustry: string | null
  business: BusinessRow | null
  /** business 的确定性文本摘要（无字段时为 null）；AI 认识商家的最小充分集 */
  businessSummary: string | null
  businessCompleteness: BusinessCompleteness
  knowledge: PackedKnowledge[]
  watchlist: PackedWatchWord[]
  customer: string | null
  platform: Platform | null
  /** Commit 10：该发布平台的规则模板正文；platform 为 null 时也是 null（不进 60% 预算账本） */
  platformRule: string | null
  task: string | null
  budget: ContextBudget
  dropped: DroppedKnowledge[]
  retrieval: RetrievedInfo
  builtAt: number
}

export interface BuildContextPackOptions {
  /** 发布平台（§四 `contents.platform`）；不传 = 未指定（Advisor 这类不挑平台的任务） */
  platform?: string | null
  /** 本次任务说明（自由文本，如「客户嫌贵怎么回」） */
  task?: string | null
  /** 本次针对的具体客户/场景（自由文本）；不填就用 business.target_customer 那类资料，不在本字段里兜底 */
  customer?: string | null
  /** 超预算裁剪时的 LIKE 关键词；不传 = 按时间顺序裁剪 */
  query?: string | null
  /** phase 3：开启分块检索（内容生成用；顾问/其它任务保持整篇/全量） */
  chunkRetrieval?: boolean
  /** 是否把商家地址/电话拼进 businessSummary（内容生成传 false；默认 true） */
  includeContact?: boolean
  /** 所选模型的上下文窗口（token）；不传用 DEFAULT_CONTEXT_WINDOW_TOKENS */
  contextWindowTokens?: number | null
  /**
   * 知识部分单独的上限（token）。不传 = 沿用「窗口 × 0.6」的总预算。
   * 内容生成这类任务只需要与选题相关的片段，不能让 5 万字知识库把 prompt 撑爆。
   */
  knowledgeTokenCap?: number | null
  /**
   * 本次 Pack 组装用的提示词覆盖表快照。不传（undefined）= 内部读实时 getter。
   *
   * 为什么要能传：pack 的 `platformRule` 与「【提示词版本】」标签必须来自**同一份**覆盖表，
   * 否则生成期间用户改平台提示词会让落库快照「头标 v2、正文规则 v1」自相矛盾。调用方（内容生成）
   * 在开始时就捕获一份并同时用于 pack 与后续标签；注意 `null` 表示「本次没有覆盖表」，
   * 与 undefined（未传）语义不同，故判等用 `=== undefined`。
   *
   * 名字带 Snapshot 是为了和 `ContextEngineOptions.promptOverrides`（getter）区分：这里是**值**，
   * 那边是**取值函数**，混看容易误用。
   */
  promptOverridesSnapshot?: PromptOverrideMap | null
  /**
   * 场景模式（内容中心「口吻/场景」二期）：true = 本次生成不注入商家资料。
   *
   * 为什么放在引擎开关而不是由调用方传空 Manager：非营销场景（个人分享/活动公告/知识科普）
   * 的事实来源是用户手填的「素材/要点」，商家资料/知识库/关注词既不是事实也不该进 prompt；
   * 但 project 仍要读（存在性校验 + NOT_FOUND 语义不变）。**不传 = 旧行为逐字不变**。
   */
  skipMerchantContext?: boolean
  /**
   * 场景模式下的平台规则正文（由调用方按场景解析后传入，如中性规则）。
   * 只在 `skipMerchantContext === true` 时生效：不传 = 本次不注入平台规则。
   */
  platformRuleOverride?: string | null
}

export interface KnowledgeAnalysisSummary {
  knowledgeId: string
  status: 'analyzing' | 'done' | 'failed'
  /** 分析时的文档哈希（标题+类型+正文）；与当前内容不一致 = 过期，按未分析处理 */
  contentHash: string
  docType: string
  summary: string
  keywords: string[]
}

export interface KnowledgeAnalysisSummarySource {
  list(projectId: string): Promise<KnowledgeAnalysisSummary[]>
}

export interface ContextEngineOptions {
  projectManager: ProjectManager
  businessManager: BusinessManager
  knowledgeManager: KnowledgeManager
  watchlistManager: WatchlistManager
  logger?: (message: string) => void
  /** 默认上下文窗口覆盖（主进程集中配置用；调用方仍可按次覆盖） */
  defaultContextWindowTokens?: number
  /** 提示词覆盖 getter（装配层注入；缺省=内置平台规则默认） */
  promptOverrides?: () => PromptOverrideMap | null
}

// ── 确定性文本化（无 AI、无平台规则模板——模板归 Commit 10） ──────────────────

/**
 * business → 文本摘要；一个字段都没有 → `null`（08 据此「主动追问缺口」，§一）。
 * includeContact=false：内容生成上下文用——电话/地址属于联系方式，模型看到就会往正文里抄，
 * 平台也会限流（顾问/热点等任务仍默认带，方便回答「在哪/怎么联系」）。
 */
export function summarizeBusiness(
  business: BusinessRow | null,
  options: { includeContact?: boolean } = {}
): string | null {
  if (!business) return null
  const includeContact = options?.includeContact !== false
  const lines: string[] = []
  const push = (label: string, value: string | null): void => {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text) lines.push(`${label}：${text}`)
  }
  push('名称', business.name)
  push('品牌', business.brand)
  push('城市', business.city)
  push('定位', business.positioning)
  push('目标客群', business.target_customer)
  push('语气', business.tone)
  if (includeContact) {
    push('地址', business.address)
    push('电话', business.phone)
  }
  return lines.length ? lines.join('\n') : null
}

/** §七 Commit 04 的六项等权口径（直接复用 businessManager 的常量，避免第二份真相） */
export function computeBusinessCompleteness(business: BusinessRow | null): BusinessCompleteness {
  const filled: string[] = []
  const missing: string[] = []
  for (const field of BUSINESS_COMPLETENESS_FIELDS) {
    const raw = business ? (business as unknown as Record<string, unknown>)[field] : null
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (text) filled.push(field)
    else missing.push(field)
  }
  const total = BUSINESS_COMPLETENESS_FIELDS.length
  return {
    percent: total ? Math.round((filled.length / total) * 100) : 0,
    filled,
    missing
  }
}

function renderKnowledgeBody(item: PackedKnowledge, index: number): string {
  const head = `[${index}] 《${item.title}》（${item.type}）`
  return item.content ? `${head}\n${item.content}` : head
}

function watchWordLabel(word: PackedWatchWord): string {
  const label = word.type ? WATCH_TYPE_LABELS[word.type] : null
  return label ? `${word.keyword}（${label}）` : word.keyword
}

/**
 * Context Pack → 确定性纯文本块（给 07/08 拼请求用）。
 * **平台规则模板（Commit 10）不渲染在这里**：它属于 §六 预留的 40%（对话历史/生成/平台规则），
 * 若并进本块，探针会把模板算进 60% 预算挤掉商家资料；消费方取 `pack.platformRule` 另起区块注入。
 * 组装时的预算账本与这里渲染出的文本同源，因此「账面上没超」在渲染后依然成立（验收 C10 断言）。
 */
export function renderContextPackText(pack: ContextPack): string {
  const parts: string[] = []

  parts.push('【商家资料】')
  parts.push(pack.businessSummary ?? '（商家资料尚未填写）')

  if (pack.watchlist.length) {
    parts.push('')
    parts.push('【老板关注的方向】')
    parts.push(pack.watchlist.map((w) => watchWordLabel(w)).join(' / '))
  }

  const scope: string[] = []
  if (pack.platform) scope.push(`发布平台：${pack.platform}`)
  if (pack.customer) scope.push(`对象客户：${pack.customer}`)
  if (pack.task) scope.push(`本次任务：${pack.task}`)
  if (scope.length) {
    parts.push('')
    parts.push('【本次语境】')
    parts.push(scope.join('\n'))
  }

  parts.push('')
  const total = pack.budget.knowledgeTotal
  const included =
    pack.retrieval.mode === 'chunks'
      ? new Set(pack.knowledge.map((item) => item.knowledgeId ?? item.id)).size
      : pack.knowledge.length
  const suffix =
    pack.retrieval.mode === 'chunks'
      ? `分块检索：注入 ${pack.knowledge.length} 个片段（覆盖 ${included}/${total} 篇资料）`
      : pack.budget.mode === 'full'
        ? '全部注入'
        : `超上下文预算，已裁剪 ${included}/${total} 条（优先保留与本次任务关键词命中的资料）`
  parts.push(`【商家资料库】（${included}/${total} 条，${suffix}）`)
  if (!included) {
    parts.push(total > 0 ? '（预算不足，本次未注入任何资料；需要时请补充资料或缩小问题范围）' : '（商家资料库为空，请先导入资料）')
  } else {
    pack.knowledge.forEach((item, i) => {
      parts.push(renderKnowledgeBody(item, i + 1))
    })
  }

  if (pack.retrieval.excluded?.length) {
    parts.push('')
    const names = pack.retrieval.excluded.slice(0, DROPPED_TITLES_SHOWN).map((row) => shortTitle(row.title))
    parts.push(`【已按资料类型排除】${names.join('、')}（角色设定不参与内容生成）`)
  }

  if (pack.dropped.length) {
    parts.push('')
    const shown = pack.dropped.slice(0, DROPPED_TITLES_SHOWN).map((d) => shortTitle(d.title))
    const more = pack.dropped.length > shown.length ? ` 等 ${pack.dropped.length} 条` : ''
    parts.push(`【本次未注入的资料】${shown.join('、')}${more}`)
  }

  return parts.join('\n')
}

// ── 引擎 ────────────────────────────────────────────────────────────────────

export class ContextEngine {
  private readonly projectManager: ProjectManager
  private readonly businessManager: BusinessManager
  private readonly knowledgeManager: KnowledgeManager
  private readonly watchlistManager: WatchlistManager
  private readonly logger?: (message: string) => void
  private readonly defaultContextWindowTokens: number
  /** 提示词覆盖 getter（平台规则可被「补充要求」追加；fail-open 由 resolvePrompt 兜底） */
  private readonly promptOverrides: () => PromptOverrideMap | null
  /** phase 2/3：资料分析结果（doc_type/keywords），由主进程注入；未注入时退化为整篇/全量 */
  private knowledgeAnalysisSource: KnowledgeAnalysisSummarySource | null = null

  constructor(options: ContextEngineOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContextEngine 需要注入式依赖配置')
    }
    for (const [name, manager, method] of [
      ['projectManager', options.projectManager, 'getProject'],
      ['businessManager', options.businessManager, 'getBusiness'],
      ['knowledgeManager', options.knowledgeManager, 'listKnowledge'],
      ['watchlistManager', options.watchlistManager, 'listWatchlist']
    ] as const) {
      if (!manager || typeof (manager as unknown as Record<string, unknown>)[method] !== 'function') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `ContextEngine 缺少依赖: ${name}`)
      }
    }
    this.projectManager = options.projectManager
    this.businessManager = options.businessManager
    this.knowledgeManager = options.knowledgeManager
    this.watchlistManager = options.watchlistManager
    this.logger = options.logger
    this.defaultContextWindowTokens =
      options.defaultContextWindowTokens === undefined || options.defaultContextWindowTokens === null
        ? DEFAULT_CONTEXT_WINDOW_TOKENS
        : requireWindow(options.defaultContextWindowTokens, 'defaultContextWindowTokens')
    this.promptOverrides = options.promptOverrides ?? (() => null)
  }

  private log(message: string): void {
    this.logger?.(message)
  }

  /**
   * 组装一个 Context Pack。
   *
   * 顺序（§六）：project 存在性 → business → watchlist → knowledge（ready）→ 预算判定 →
   * 全量注入 or LIKE 裁剪 → 账本。
   *
   * 错误语义：project 不存在 → `NOT_FOUND`；参数非法 → `VALIDATION_ERROR`；
   * 依赖层的错误（`SETUP_REQUIRED` / `DB_ERROR` …）**原样透传**，不做包装（§五 要求渲染端按 code 分支）。
   */
  async buildContextPack(projectId: string, options: BuildContextPackOptions = {}): Promise<ContextPack> {
    const pid = requireId(projectId, 'buildContextPack')
    const platform = normalizePlatform(options?.platform)
    // 场景模式（非营销口吻）：不注入商家资料，平台规则由调用方按场景传入；不传覆盖 = 不注入规则。
    // 该标志只允许 === true 生效——显式 false/不传都走下面的旧路径，保证零回退。
    const skipMerchantContext = options?.skipMerchantContext === true
    // 平台规则走注册表（老板的补充要求可追加；覆盖损坏时 resolvePrompt 内部 fail-open 回落默认）。
    // 覆盖表优先用调用方传入的快照（与本次生成后续的版本标签同源）；未传才读实时 getter。
    // 回落写在三元内：platform 为空时**不读** getter，与加这个入参之前的行为逐字一致。
    const platformRule = skipMerchantContext
      ? options.platformRuleOverride ?? null
      : platform
        ? resolvePlatformRule(
            platform,
            options.promptOverridesSnapshot === undefined
              ? this.promptOverrides()
              : options.promptOverridesSnapshot
          )
        : null
    const task = optionalPackText(options?.task, 'task')
    const customer = optionalPackText(options?.customer, 'customer')
    const query = optionalQuery(options?.query)
    const window = this.resolveWindow(options?.contextWindowTokens)

    // ── 1. project（不存在 → NOT_FOUND，不静默返回空包） ──
    const project = await this.projectManager.getProject(pid)

    // ── 2'. 场景模式：最小包直返，不读 business / watchlist / knowledge ──
    if (skipMerchantContext) {
      // 账本要「内部自洽」：本模式没有商家资料/知识资料进包（used=0），预算仍按窗口×0.6 算，
      // 剩余 = 预算（消费方据此知道 40% 之外还有多少可给素材/平台规则，不至于前面把额度吞掉）。
      const windowBudget = computeBudget(window, CONTEXT_BUDGET_RATIO).budgetTokens
      return {
        projectId: pid,
        projectName: project.name,
        projectIndustry: project.industry ?? null,
        business: null,
        businessSummary: null,
        businessCompleteness: { percent: 0, filled: [], missing: [] },
        knowledge: [],
        watchlist: [],
        customer,
        platform,
        platformRule,
        task,
        budget: {
          contextWindowTokens: window,
          ratio: CONTEXT_BUDGET_RATIO,
          budgetTokens: windowBudget,
          usedTokens: 0,
          remainingTokens: windowBudget,
          reservedTokens: window - windowBudget,
          mode: 'full',
          knowledgeTotal: 0,
          knowledgeIncluded: 0,
          knowledgeDropped: 0,
          truncatedItems: 0,
          listLimited: false,
          businessOverBudget: false,
          knowledgeCap: null
        },
        dropped: [],
        retrieval: { mode: 'full', query, hits: 0 },
        builtAt: Date.now()
      }
    }

    // ── 2. Business（1:1，无行 → null：首填场景不是错误） ──
    const business = await this.businessManager.getBusiness(pid)

    // ── 3. Watchlist（只取 enabled=1 的词喂上下文；禁用词不进包） ──
    const watchRows = await this.watchlistManager.listWatchlist(pid)
    const watchlist: PackedWatchWord[] = (Array.isArray(watchRows) ? watchRows : [])
      .filter((row) => Number(row?.enabled ?? 0) === 1)
      .slice(0, WATCHLIST_MAX)
      .map((row) => ({
        keyword: String(row.keyword ?? '').trim(),
        type: row.type === undefined || row.type === null ? null : String(row.type)
      }))
      .filter((word) => word.keyword.length > 0)

    // ── 4. Knowledge：一次读入 ready 条目（worker 单次上限 5000，触顶显式标记） ──
    const rawRows = await this.knowledgeManager.listKnowledge(pid, { limit: KNOWLEDGE_PACK_MAX_ITEMS })
    const rows = Array.isArray(rawRows) ? rawRows : []
    const listLimited = rows.length >= KNOWLEDGE_PACK_MAX_ITEMS
    if (listLimited) {
      this.log(`[context] ⚠️ project=${pid} 的 ready 条目达到单次读取上限 ${KNOWLEDGE_PACK_MAX_ITEMS}，本次只打包前 ${rows.length} 条`)
    }

    const candidates: KnowledgeRow[] = []
    const dropped: DroppedKnowledge[] = []
    for (const row of rows) {
      if (!row || row.status !== KNOWLEDGE_STATUS_READY) continue
      const content = typeof row.content === 'string' ? row.content : ''
      if (!content.trim()) {
        dropped.push({ id: String(row.id), title: String(row.title ?? ''), reason: 'empty-content' })
        continue
      }
      candidates.push(row)
    }

    // ── 5. 预算与取舍 ──
    const businessSummary = summarizeBusiness(business, { includeContact: options?.includeContact !== false })
    const completeness = computeBusinessCompleteness(business)

    // 先算「非知识部分」的固定开销：两个区块头 + business 摘要 + 关注词 + 语境
    const fixedTokens =
      PACK_OVERHEAD_TOKENS +
      estimateTokens(businessSummary ?? '（商家资料尚未填写）') +
      (watchlist.length ? estimateTokens(watchlist.map((w) => watchWordLabel(w)).join(' / ')) + estimateTokens('【老板关注的方向】') : 0) +
      (platform || customer || task ? estimateTokens([platform, customer, task].filter(Boolean).join('\n')) + estimateTokens('【本次语境】') : 0)

    // 默认预算 = 窗口 × 0.6；给了 knowledgeTokenCap 就把它压到「固定开销 + 知识上限」
    const windowBudget = computeBudget(window, CONTEXT_BUDGET_RATIO).budgetTokens
    const rawCap = options?.knowledgeTokenCap
    // 显式校验：0/负数/NaN/Infinity/字符串一律 VALIDATION_ERROR（与 contextWindowTokens 同风格）。
    // 静默回落全量 = 让「5 万字全量注入」悄悄回来，比报错更难查。
    if (rawCap !== undefined && rawCap !== null) {
      if (typeof rawCap !== 'number' || !Number.isFinite(rawCap) || rawCap <= 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'knowledgeTokenCap 必须是正数', {
          field: 'knowledgeTokenCap',
          value: rawCap
        })
      }
    }
    // 太小会把「未注入清单」等必占内容挤出预算（used > budget），给一个下限
    const KNOWLEDGE_TOKEN_CAP_MIN = 512
    const knowledgeTokenCap =
      typeof rawCap === 'number' && Number.isFinite(rawCap)
        ? Math.max(KNOWLEDGE_TOKEN_CAP_MIN, Math.floor(rawCap))
        : null
    const budgetTokens =
      knowledgeTokenCap === null ? windowBudget : Math.min(windowBudget, fixedTokens + knowledgeTokenCap)

    const businessOverBudget = fixedTokens > budgetTokens
    if (businessOverBudget) {
      this.log(
        `[context] ⚠️ project=${pid} 的 business 自身开销 ${fixedTokens} tokens 已超预算 ${budgetTokens}（窗口 ${window}）；` +
          '按 §一「不裁剪 business」保留商家资料、本次不再注入知识资料'
      )
    }

    // 取舍前先立一个「探针」：**账本 = 实际渲染出的文本**。
    // 不这么做的话，只能靠「固定开销 + 逐条估算」去猜渲染后的真实字数，边界上必然出现
    // 「账面刚好、渲染后超了」（本提交验收 C9/C10 就是抓到这个才改成现在的写法）。
    const budgetSkeleton: ContextBudget = {
      contextWindowTokens: window,
      ratio: CONTEXT_BUDGET_RATIO,
      budgetTokens,
      usedTokens: 0,
      remainingTokens: 0,
      reservedTokens: window - budgetTokens,
      mode: 'full',
      knowledgeTotal: candidates.length,
      knowledgeIncluded: 0,
      knowledgeDropped: 0,
      truncatedItems: 0,
      listLimited,
      businessOverBudget,
      knowledgeCap: knowledgeTokenCap
    }
    const probePack = (
      items: PackedKnowledge[],
      droppedItems: DroppedKnowledge[],
      probeMode: PackMode
    ): ContextPack => ({
      projectId: pid,
      projectName: project.name,
      projectIndustry: project.industry ?? null,
      business: business ?? null,
      businessSummary,
      businessCompleteness: completeness,
      knowledge: items,
      watchlist,
      customer,
      platform,
      platformRule,
      task,
      budget: { ...budgetSkeleton, mode: probeMode },
      dropped: droppedItems,
      retrieval: { mode: 'full', query: null, hits: 0 },
      builtAt: 0
    })

    // ── 5. 预算与取舍：phase 3 分块检索优先；否则走 assembleLoop（全量/整篇裁剪） ──
    let mode: PackMode
    let knowledge: PackedKnowledge[]
    let droppedList: DroppedKnowledge[]
    let retrieval: RetrievedInfo
    let chunkTotal = 0

    if (options?.chunkRetrieval === true) {
      // 分块检索：只注入相关片段（角色类排除；analysis 必须「done 且内容哈希匹配」才算数）
      const analysisList = this.knowledgeAnalysisSource
        ? await this.knowledgeAnalysisSource.list(pid).catch(() => [])
        : []
      const analysisById = new Map(
        (Array.isArray(analysisList) ? analysisList : []).map((item) => [item.knowledgeId, item])
      )
      const docs = candidates.map((row) => {
        const id = String(row.id)
        const title = String(row.title ?? '')
        const type = row.type ?? ''
        const content = String(row.content ?? '')
        const record = analysisById.get(id)
        const fresh =
          record &&
          record.status === 'done' &&
          record.contentHash === analysisContentHash({ id, title, type, content })
        return {
          id,
          title,
          type,
          content,
          analysis: fresh
            ? { docType: record.docType, summary: record.summary, keywords: record.keywords }
            : null
        }
      })
      const chunkBudget = Math.max(KNOWLEDGE_ITEM_MIN_TOKENS, budgetTokens - fixedTokens)
      const selected = selectRelevantChunks(docs, query, { maxTokens: chunkBudget, estimateTokens })
      chunkTotal = selected.totalChunks
      const rowById = new Map(candidates.map((row) => [String(row.id), row]))
      knowledge = selected.selected.flatMap((chunk) => {
        const row = rowById.get(chunk.knowledgeId)
        if (!row) return []
        return [
          {
            id: `${chunk.knowledgeId}#${chunk.index}`,
            knowledgeId: chunk.knowledgeId,
            title: chunk.title,
            type: row.type,
            sourceName: row.source_name ?? null,
            sourcePath: row.source_path ?? null,
            content: chunk.content,
            chars: chunk.chars,
            estimatedTokens: estimateTokens(chunk.content),
            truncated: false,
            matchedQuery: chunk.score > 0
          } satisfies PackedKnowledge
        ]
      })
      // 覆盖度：全量片段都进包 = full；否则 truncated（不是「有资料就 truncated」）
      const coveredChunks = knowledge.length
      mode = candidates.length === 0 ? 'full' : coveredChunks >= selected.totalChunks ? 'full' : 'truncated'
      const coveredDocs = new Set(knowledge.map((item) => item.knowledgeId))
      const excludedRows = candidates.filter((row) => selected.excludedIds.includes(String(row.id)))
      droppedList = candidates
        .filter(
          (row) =>
            !coveredDocs.has(String(row.id)) && !selected.excludedIds.includes(String(row.id))
        )
        .map((row) => ({ id: String(row.id), title: String(row.title ?? ''), reason: 'budget' as DroppedReason }))
      retrieval = {
        mode: 'chunks',
        query: query ?? null,
        hits: knowledge.length,
        excluded: excludedRows.map((row) => ({ id: String(row.id), title: String(row.title ?? '') }))
      }
      this.log(
        `[context] project=${pid} 分块检索：注入 ${knowledge.length}/${selected.totalChunks} 个片段（覆盖 ${coveredDocs.size}/${candidates.length} 篇），` +
          `预算 ${chunkBudget} tokens，query=${query ?? '（无，按资料顺序）'}`
      )
    } else {
      const measureProbe = (
        items: PackedKnowledge[],
        droppedItems: DroppedKnowledge[],
        probeMode: PackMode
      ): number => estimateTokens(renderContextPackText(probePack(items, droppedItems, probeMode)))

      const loop = await assembleLoop<KnowledgeRow, PackedKnowledge>({
        budgetTokens,
        markerTokens: estimateTokens(ITEM_TRUNCATE_MARKER),
        overheadTokens: PACK_OVERHEAD_TOKENS,
        minSliceTokens: KNOWLEDGE_ITEM_MIN_TOKENS,
        allCandidates: candidates,
        forceTruncated: businessOverBudget,
        initialDropped: dropped,
        ranked: async () => {
          const ranked = await this.rankForTruncation(pid, candidates, query)
          return {
            entries: ranked.entries.map((e) => ({ item: e.row, matched: e.matched })),
            info: ranked.info
          }
        },
        measureSelection: (chosen, droppedList2, probeMode) =>
          measureProbe(chosen, droppedList2 as unknown as DroppedKnowledge[], probeMode),
        renderFinal: (chosen, droppedList2, finalMode) => {
          const sorted = [...(droppedList2 as unknown as DroppedKnowledge[])].sort((a, b) =>
            a.title < b.title ? -1 : a.title > b.title ? 1 : 0
          )
          const text = renderContextPackText(probePack(chosen, sorted, finalMode))
          return { text, usedTokens: estimateTokens(text) }
        },
        include: (row, opts2) => packItem(row, opts2.truncate, Boolean(opts2.matched), opts2.sliceBudget),
        toDropped: (row, reason) => ({ id: String(row.id), title: String(row.title ?? ''), reason }),
        titleTokens: (row) => estimateTokens(String(row.title ?? ''))
      })
      mode = loop.mode
      knowledge = loop.chosen
      droppedList = loop.dropped as unknown as DroppedKnowledge[]
      retrieval =
        (loop.rankedInfo as RetrievedInfo | undefined) ?? { mode: 'full', query: null, hits: 0 }
    }

    if (droppedList.length || knowledge.some((item) => item.truncated)) {
      this.log(
        `[context] project=${pid} 裁剪：注入 ${knowledge.length}/${candidates.length} 条，` +
          `未注入 ${droppedList.filter((d) => d.reason === 'budget').length} 条` +
          `（mode=${mode}，query=${query ?? '（无，按时间）'}）`
      )
    }
    const droppedForPack = droppedList

    const pack: ContextPack = {
      projectId: pid,
      projectName: project.name,
      projectIndustry: project.industry ?? null,
      business: business ?? null,
      businessSummary,
      businessCompleteness: completeness,
      knowledge,
      watchlist,
      customer,
      platform,
      platformRule,
      task,
      budget: {
        contextWindowTokens: window,
        ratio: CONTEXT_BUDGET_RATIO,
        budgetTokens,
        usedTokens: 0,
        remainingTokens: 0,
        reservedTokens: window - budgetTokens,
        mode,
        knowledgeTotal: candidates.length,
        knowledgeIncluded:
          retrieval.mode === 'chunks'
            ? new Set(knowledge.map((item) => item.knowledgeId ?? item.id)).size
            : knowledge.length,
        knowledgeDropped: droppedForPack.filter((d) => d.reason === 'budget').length,
        truncatedItems: knowledge.filter((item) => item.truncated).length,
        listLimited,
        businessOverBudget,
        knowledgeCap: knowledgeTokenCap
      },
      dropped: [...droppedForPack].sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)),
      retrieval,
      builtAt: Date.now()
    }

    // 用量以**渲染后的真实文本**为准；分块路径此前未 measure，这里做保险丝：
    // 渲染后超预算就按尾部让位（标题/头部开销估算偏差不能把上下文撑爆）
    let usedTokens = estimateTokens(renderContextPackText(pack))
    if (pack.retrieval.mode === 'chunks') {
      while (usedTokens > budgetTokens && pack.knowledge.length > 0) {
        pack.knowledge.pop()
        usedTokens = estimateTokens(renderContextPackText(pack))
      }
      pack.budget.knowledgeIncluded = new Set(pack.knowledge.map((item) => item.knowledgeId ?? item.id)).size
      pack.budget.mode = pack.knowledge.length >= chunkTotal ? 'full' : 'truncated'
    }
    pack.budget.usedTokens = usedTokens
    pack.budget.remainingTokens = Math.max(0, budgetTokens - usedTokens)
    return pack
  }

  /** 注入资料分析来源（phase 2：doc_type 过滤 + keywords 加权；分块检索也用它） */
  setKnowledgeAnalysisSource(source: KnowledgeAnalysisSummarySource | null): void {
    this.knowledgeAnalysisSource = source
  }

  /** 裁剪模式的排序：有 query → LIKE 命中优先（命中集内按最近更新）；无 query → 按时间（list 已是新→旧） */
  private async rankForTruncation(
    projectId: string,
    candidates: KnowledgeRow[],
    query: string | null
  ): Promise<{ entries: Array<{ row: KnowledgeRow; matched: boolean }>; info: RetrievedInfo }> {
    if (!query) {
      return {
        entries: candidates.map((row) => ({ row, matched: false })),
        info: { mode: 'recency', query: null, hits: 0 }
      }
    }
    const hits = await this.knowledgeManager.searchKnowledge(projectId, query, MAX_SEARCH_LIMIT)
    const hitIds = (Array.isArray(hits) ? hits : []).map((h) => String(h?.id ?? ''))
    const order = new Map<string, number>()
    hitIds.forEach((id, index) => {
      if (id) order.set(id, index)
    })
    const matched = candidates.filter((row) => order.has(String(row.id)))
    const rest = candidates.filter((row) => !order.has(String(row.id)))
    matched.sort((a, b) => (order.get(String(a.id)) ?? 0) - (order.get(String(b.id)) ?? 0))
    return {
      entries: [...matched.map((row) => ({ row, matched: true })), ...rest.map((row) => ({ row, matched: false }))],
      info: { mode: 'like', query, hits: matched.length }
    }
  }

  private resolveWindow(value: unknown): number {
    if (value === undefined || value === null) return this.defaultContextWindowTokens
    return requireWindow(value, 'contextWindowTokens')
  }
}

/** 工厂（与 ProjectManager / BusinessManager / KnowledgeManager 同风格） */
export function createContextEngine(options: ContextEngineOptions): ContextEngine {
  return new ContextEngine(options)
}

// ── 内部辅助 ────────────────────────────────────────────────────────────────

/** 单条 → 包内条目；`truncate=true` 时按剩余预算切片并挂显式标记 */
function packItem(row: KnowledgeRow, truncate: boolean, matched: boolean, budgetTokens?: number): PackedKnowledge {
  const rawContent = String(row.content ?? '')
  const content = truncate ? sliceToTokenBudget(rawContent, Math.max(0, (budgetTokens ?? 0))) + ITEM_TRUNCATE_MARKER : rawContent
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    type: String(row.type ?? ''),
    sourceName: row.source_name ?? null,
    sourcePath: row.source_path ?? null,
    content,
    chars: content.length,
    estimatedTokens: PACK_OVERHEAD_TOKENS + estimateTokens(String(row.title ?? '')) + estimateTokens(content),
    truncated: truncate,
    matchedQuery: matched
  }
}

function requireId(value: unknown, method: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${method} 需要 projectId`, { field: 'projectId' })
  }
  return value.trim()
}

function requireWindow(value: unknown, field: string): number {
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_CONTEXT_WINDOW_TOKENS || n > MAX_CONTEXT_WINDOW_TOKENS) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `${field} 必须是 ${MIN_CONTEXT_WINDOW_TOKENS}~${MAX_CONTEXT_WINDOW_TOKENS} 之间的整数（实际 ${String(value)}）`,
      { field, value: value as unknown as number, min: MIN_CONTEXT_WINDOW_TOKENS, max: MAX_CONTEXT_WINDOW_TOKENS }
    )
  }
  return n
}

/** 平台：不传 → null；非法 → VALIDATION_ERROR（静默归一会让「按平台分组」悄悄错位） */
function normalizePlatform(value: unknown): Platform | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'platform 必须是非空字符串或 null', { field: 'platform' })
  }
  const p = value.trim()
  if (!(PLATFORMS as readonly string[]).includes(p)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的发布平台: ${p}`, {
      field: 'platform',
      value: p,
      allowed: [...PLATFORMS]
    })
  }
  return p as Platform
}

function optionalPackText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 必须是字符串或 null`, { field, type: typeof value })
  }
  const text = value.trim()
  if (!text) return null
  if (text.length > PACK_TEXT_MAX_LENGTH) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 过长（${text.length} > ${PACK_TEXT_MAX_LENGTH}）`, {
      field,
      max: PACK_TEXT_MAX_LENGTH,
      length: text.length
    })
  }
  return text
}

function optionalQuery(value: unknown): string | null {
  const q = optionalPackText(value, 'query')
  if (q === null) return null
  if (q.length > KNOWLEDGE_QUERY_MAX_LENGTH) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `query 过长（${q.length} > ${KNOWLEDGE_QUERY_MAX_LENGTH}）`, {
      field: 'query',
      max: KNOWLEDGE_QUERY_MAX_LENGTH,
      length: q.length
    })
  }
  return q
}
