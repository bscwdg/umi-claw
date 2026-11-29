// plugins/marketing/main/ipc/marketing.ts —— marketing IPC 面（PLAN-2.0.md §五）
//
// Commit 02：marketing.system = { dbStatus, ping, metaGet, metaSet }（最小面，保留不动）。
// Commit 03：追加 marketing.project = { list, get, create, update, delete } 与
//            marketing.context = { getCurrentProject, setCurrentProject }。
// Commit 04：追加 marketing.business = { get, upsert, delete }（1:1，无 list/create）与
//            marketing.watchlist = { list, add, remove, setEnabled }（手工增删，**不采集**）。
// Commit 05a：追加 marketing.knowledge = { list, get, create, update, delete, search, import, pickFile }
//            （§五 的 6 个方法 + `import`：05a 的文件/URL 导入主路径；`pickFile`：本地文件选择器）。
// content / hot 的 CRUD 仍归 Commit 09+/11+，此处**不提前实现**。
//
// 每个方法都显式传 projectId（硬规则 9），IPC 层不做任何 currentProject 推断。
//
// 失败统一信封：{ ok: false, error: { code, message, details? } }
//   - code 取自 §五 错误码表（errors.ts 的 ERROR_CODES）
//   - 渲染端**禁止**用 error.message.includes() 判断，一律按 code 分支

import { showOpenDialog } from '../../../../plugin-sdk/src/official-host'
import { channelHandle } from './channelRegistrar'
import { AppError, ERROR_CODES, toErrorEnvelope, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import {
  analysisContentHash,
  ANALYSIS_BATCH_MAX,
  needsAnalysis,
  type KnowledgeAnalysisRecord,
  type KnowledgeAnalysisStore
} from '../../domain/knowledgeAnalysis'
import { checkPriceConflicts, type PriceConflictResult } from '../../domain/priceConflict'
import type { AnalyzeDocResult, AnalyzeManyResult, KnowledgeAnalyzer } from '../../domain/knowledgeAnalyzer'
import type { ContentImagesStore } from '../../domain/contentImages'
import type { BackupResult, DatabaseLike, DatabaseStatus } from '../../../../plugin-sdk/src/official-db'
import type {
  CreateProjectInput,
  DeleteProjectResult,
  ProjectManager,
  ProjectRow,
  UpdateProjectInput
} from '../../domain/projectManager'
import type {
  BusinessInput,
  BusinessManager,
  BusinessRow,
  WatchRow,
  WatchlistManager
} from '../../domain/businessManager'
import type {
  CreateKnowledgeInput,
  ImportKnowledgeInput,
  KnowledgeManager,
  KnowledgeRow,
  KnowledgeSearchHit,
  UpdateKnowledgeInput
} from '../../domain/knowledgeManager'

/** IPC 统一返回信封 */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_SYSTEM_CHANNELS = {
  dbStatus: 'marketing:system:dbStatus',
  ping: 'marketing:system:ping',
  metaGet: 'marketing:system:metaGet',
  metaSet: 'marketing:system:metaSet'
} as const

/** §五 project 面（Commit 03） */
/**
 * M3c-1：配图资产索引（可选注入）。删商家时用它按前缀清索引与目录。
 * 与 content 面同一套路：setter 注入，不改注册契约。
 */
let projectImages: ContentImagesStore | null = null

export function setProjectImagesStore(store: ContentImagesStore | null): void {
  projectImages = store
}

export const MARKETING_PROJECT_CHANNELS = {
  list: 'marketing:project:list',
  get: 'marketing:project:get',
  create: 'marketing:project:create',
  update: 'marketing:project:update',
  delete: 'marketing:project:delete'
} as const

/** §五 context 面（Commit 03）：current_project_id 存 app_meta（白名单内） */
export const MARKETING_CONTEXT_CHANNELS = {
  getCurrentProject: 'marketing:context:getCurrentProject',
  setCurrentProject: 'marketing:context:setCurrentProject'
} as const

/** §五 business 面（Commit 04）：与 Project 1:1，故只有 get / upsert（+ 幂等 delete） */
export const MARKETING_BUSINESS_CHANNELS = {
  get: 'marketing:business:get',
  upsert: 'marketing:business:upsert',
  delete: 'marketing:business:delete'
} as const

/** §五 watchlist 面（Commit 04）：老板手工增删的关注词；只喂 AI 上下文，**不触发采集** */
export const MARKETING_WATCHLIST_CHANNELS = {
  list: 'marketing:watchlist:list',
  add: 'marketing:watchlist:add',
  remove: 'marketing:watchlist:remove',
  setEnabled: 'marketing:watchlist:setEnabled'
} as const

/** §五 knowledge 面（Commit 05a）：6 个 CRUD/检索方法 + `import`（文件/URL 导入）+ `pickFile` */
export const MARKETING_KNOWLEDGE_CHANNELS = {
  list: 'marketing:knowledge:list',
  get: 'marketing:knowledge:get',
  create: 'marketing:knowledge:create',
  update: 'marketing:knowledge:update',
  delete: 'marketing:knowledge:delete',
  search: 'marketing:knowledge:search',
  import: 'marketing:knowledge:import',
  pickFile: 'marketing:knowledge:pickFile',
  // 资料分析（phase 1）：列表 + 单篇分析 + 批量分析未分析/失败
  analysisList: 'marketing:knowledge:analysis:list',
  analyze: 'marketing:knowledge:analysis:analyze',
  analyzeBatch: 'marketing:knowledge:analysis:batch',
  analysisPending: 'marketing:knowledge:analysis:pending',
  priceCheck: 'marketing:knowledge:priceCheck'
} as const

async function wrap<T>(fn: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

function handle(channel: string, fn: (...args: any[]) => Promise<IpcResult<unknown>>): void {
  // 防御性：重复注册会抛 "Attempted to register a second handler"，先移除
  channelHandle(channel, fn)
}

// 资料分析：store/analyzer 由 main.ts 注入（与 contentRun/contentImages 同口径的 setter），
// 未注入时通道返回「未启用」而不是假装成功
let registeredAnalysisStore: KnowledgeAnalysisStore | null = null
let registeredAnalyzer: KnowledgeAnalyzer | null = null

export function setKnowledgeAnalysis(store: KnowledgeAnalysisStore | null, analyzer: KnowledgeAnalyzer | null): void {
  registeredAnalysisStore = store
  registeredAnalyzer = analyzer
}

function requireAnalysis(): { store: KnowledgeAnalysisStore; analyzer: KnowledgeAnalyzer } {
  if (!registeredAnalysisStore || !registeredAnalyzer) {
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '资料分析未启用', {
      reason: 'analysis-unavailable'
    })
  }
  return { store: registeredAnalysisStore, analyzer: registeredAnalyzer }
}

export function registerMarketingIpc(
  database: DatabaseLike,
  projectManager: ProjectManager,
  businessManager: BusinessManager,
  watchlistManager: WatchlistManager,
  knowledgeManager: KnowledgeManager
): void {
  handle(MARKETING_SYSTEM_CHANNELS.dbStatus, (options?: { initialize?: boolean }) =>
    wrap<DatabaseStatus>(() => database.dbStatus(options ?? {}))
  )
  handle(MARKETING_SYSTEM_CHANNELS.ping, () =>
    wrap(() => database.ping())
  )
  handle(MARKETING_SYSTEM_CHANNELS.metaGet, (key: string) =>
    wrap(() => database.metaGet(key))
  )
  handle(MARKETING_SYSTEM_CHANNELS.metaSet, (key: string, value: string | null) =>
    wrap(() => database.metaSet(key, value))
  )

  // ── project（Commit 03） ──────────────────────────────────────────────────
  handle(MARKETING_PROJECT_CHANNELS.list, () => wrap<ProjectRow[]>(() => projectManager.listProjects()))
  handle(MARKETING_PROJECT_CHANNELS.get, (projectId: string) =>
    wrap<ProjectRow>(() => projectManager.getProject(projectId))
  )
  handle(MARKETING_PROJECT_CHANNELS.create, (input: CreateProjectInput) =>
    wrap<ProjectRow>(() => projectManager.createProject(input))
  )
  handle(MARKETING_PROJECT_CHANNELS.update, (projectId: string, patch: UpdateProjectInput) =>
    wrap<ProjectRow>(() => projectManager.updateProject(projectId, patch))
  )
  handle(MARKETING_PROJECT_CHANNELS.delete, (projectId: string) =>
    wrap<DeleteProjectResult>(async () => {
      const result = await projectManager.deleteProject(projectId)
      // 级联清该商家的全部配图索引与 assets 目录（否则删商家后整棵 assets 变孤儿）
      if (result.rowDeleted) {
        try {
          await projectImages?.removeForProject(projectId)
        } catch (e) {
          console.warn('[marketing] 删商家时配图级联清理失败：', (e as Error)?.message ?? e)
        }
        // 资料分析也是商家派生数据：删商家时按前缀清（best-effort）
        try {
          await registeredAnalysisStore?.removeForProject(projectId)
        } catch (e) {
          console.warn('[marketing] 删商家时资料分析级联清理失败：', (e as Error)?.message ?? e)
        }
      }
      return result
    })
  )

  // ── context（Commit 03） ──────────────────────────────────────────────────
  handle(MARKETING_CONTEXT_CHANNELS.getCurrentProject, () =>
    wrap<ProjectRow | null>(() => projectManager.getCurrentProject())
  )
  handle(MARKETING_CONTEXT_CHANNELS.setCurrentProject, (projectId: string | null) =>
    wrap<{ currentProjectId: string | null }>(() => projectManager.setCurrentProject(projectId))
  )

  // ── business（Commit 04）：1:1，get 无行回 null（UI 首填场景） ─────────────
  handle(MARKETING_BUSINESS_CHANNELS.get, (projectId: string) =>
    wrap<BusinessRow | null>(() => businessManager.getBusiness(projectId))
  )
  handle(MARKETING_BUSINESS_CHANNELS.upsert, (projectId: string, data: BusinessInput) =>
    wrap<BusinessRow>(() => businessManager.upsertBusiness(projectId, data))
  )
  handle(MARKETING_BUSINESS_CHANNELS.delete, (projectId: string) =>
    wrap<{ projectId: string; deleted: boolean }>(() => businessManager.deleteBusiness(projectId))
  )

  // ── watchlist（Commit 04）：手工增删 / 上限 10 词 / 绝不采集 ──────────────
  handle(MARKETING_WATCHLIST_CHANNELS.list, (projectId: string) =>
    wrap<WatchRow[]>(() => watchlistManager.listWatchlist(projectId))
  )
  handle(MARKETING_WATCHLIST_CHANNELS.add, (projectId: string, keyword: string, type?: string | null) =>
    wrap<WatchRow>(() => watchlistManager.addWatch(projectId, keyword, type))
  )
  handle(MARKETING_WATCHLIST_CHANNELS.remove, (projectId: string, keyword: string) =>
    wrap<{ projectId: string; keyword: string; removed: boolean }>(() =>
      watchlistManager.removeWatch(projectId, keyword)
    )
  )
  handle(
    MARKETING_WATCHLIST_CHANNELS.setEnabled,
    (projectId: string, keyword: string, enabled: boolean | number) =>
      wrap<WatchRow>(() => watchlistManager.setWatchEnabled(projectId, keyword, enabled))
  )

  // ── knowledge（Commit 05a）：导入时本地确定性解析一次，运行时不再解析 ────────
  handle(MARKETING_KNOWLEDGE_CHANNELS.list, (projectId: string, options?: { limit?: number }) =>
    wrap<KnowledgeRow[]>(() => knowledgeManager.listKnowledge(projectId, options ?? {}))
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.get, (projectId: string, id: string) =>
    wrap<KnowledgeRow>(() => knowledgeManager.getKnowledge(projectId, id))
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.create, (projectId: string, data: CreateKnowledgeInput) =>
    wrap<KnowledgeRow>(() => knowledgeManager.createKnowledge(projectId, data))
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.update, (projectId: string, id: string, patch: UpdateKnowledgeInput) =>
    wrap<KnowledgeRow>(() => knowledgeManager.updateKnowledge(projectId, id, patch))
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.delete, (projectId: string, id: string) =>
    wrap<{ projectId: string; id: string; deleted: boolean }>(async () => {
      const result = await knowledgeManager.deleteKnowledge(projectId, id)
      // 分析结果是文档派生数据：删文档时一并清（失败不影响删除本身）
      if (result.deleted && registeredAnalysisStore) {
        await registeredAnalysisStore.remove(projectId, id).catch(() => undefined)
      }
      return result
    })
  )
  // ── 资料分析（phase 1）：分析结果存插件 KV，不改表结构 ──────────────────────
  handle(MARKETING_KNOWLEDGE_CHANNELS.analysisList, (projectId: string) => {
    if (!registeredAnalysisStore) return Promise.resolve({ ok: true, data: [] })
    return wrap<KnowledgeAnalysisRecord[]>(() => registeredAnalysisStore!.list(projectId))
  })
  handle(
    MARKETING_KNOWLEDGE_CHANNELS.analyze,
    (projectId: string, id: string, options?: { force?: boolean }) =>
      wrap<AnalyzeDocResult>(async () => {
        const { analyzer } = requireAnalysis()
        const row = await knowledgeManager.getKnowledge(projectId, id)
        return analyzer.analyze(
          projectId,
          { id: row.id, title: String(row.title ?? ''), type: String(row.type ?? ''), content: String(row.content ?? '') },
          { force: options?.force === true }
        )
      })
  )
  // 待分析清单（UI 用它显示「N 篇未分析」并按 contentHash 判断更新，而不是只看 status）
  handle(MARKETING_KNOWLEDGE_CHANNELS.analysisPending, (projectId: string) =>
    wrap<{ count: number; ids: string[] }>(async () => {
      if (!registeredAnalysisStore) return { count: 0, ids: [] }
      const rows = await knowledgeManager.listKnowledge(projectId, { limit: 500 })
      const existing = await registeredAnalysisStore.list(projectId)
      const byId = new Map(existing.map((item) => [item.knowledgeId, item]))
      const ids = rows
        .map((row) => ({ id: row.id, title: String(row.title ?? ''), type: String(row.type ?? ''), content: String(row.content ?? '') }))
        .filter((doc) => needsAnalysis(byId.get(doc.id) ?? null, analysisContentHash(doc)))
        .map((doc) => doc.id)
      return { count: ids.length, ids }
    })
  )
  // 发布前价格检查（phase 3 尾巴）：正文金额 vs 价目资料金额；只提示，不拦截发布
  handle(MARKETING_KNOWLEDGE_CHANNELS.priceCheck, (projectId: string, contentText: string) =>
    wrap<PriceConflictResult>(async () => {
      // 价目资料要取「最新」：listKnowledge 的 DB 查询是 created_at ASC 取 limit 再排序，
      // 用 500 会让 >500 篇的商家漏掉最新价目 → 假绿；5000 是 Manager 的 clamp 上限。
      const rows = await knowledgeManager.listKnowledge(projectId, { limit: 5000 })
      const all = rows.map((row) => ({
        id: String(row.id),
        title: String(row.title ?? ''),
        content: String(row.content ?? '')
      }))
      // 优先用「分析为 price」的资料；没有分析结果时退化为「含价格线索」的资料（不静默漏检）
      let priceDocs = all
      if (registeredAnalysisStore) {
        const records = await registeredAnalysisStore.list(projectId)
        const priceIds = new Set(
          records.filter((record) => record.status === 'done' && record.docType === 'price').map((record) => record.knowledgeId)
        )
        if (priceIds.size > 0) priceDocs = all.filter((doc) => priceIds.has(doc.id))
      }
      if (priceDocs === all) {
        priceDocs = all.filter((doc) => {
          const text = doc.title + doc.content
          return /价目|报价|收费|费用|套餐|套系|价格|¥|￥/.test(text) || /\d\s*元/.test(text)
        })
      }
      // 正文按字符长度夹紧，避免渲染端传入超大文本占用 IPC
      // contents.content 上限 100k（contentManager），这里放宽到 120k，避免截掉后半段价格
      return checkPriceConflicts(String(contentText ?? '').slice(0, 120_000), priceDocs)
    })
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.analyzeBatch, (projectId: string) =>
    wrap<AnalyzeManyResult & { remaining: number }>(async () => {
      const { store, analyzer } = requireAnalysis()
      const rows = await knowledgeManager.listKnowledge(projectId, { limit: 500 })
      const existing = await store.list(projectId)
      const byId = new Map(existing.map((item) => [item.knowledgeId, item]))
      const pending = rows
        .map((row) => ({ id: row.id, title: String(row.title ?? ''), type: String(row.type ?? ''), content: String(row.content ?? '') }))
        .filter((doc) => needsAnalysis(byId.get(doc.id) ?? null, analysisContentHash(doc)))
      // 单次最多 50 篇：避免一个 IPC 跑 500×120s，UI 还能提示「剩余 N 篇再点一次」
      const docs = pending.slice(0, ANALYSIS_BATCH_MAX)
      const result = await analyzer.analyzeMany(projectId, docs)
      return { ...result, remaining: Math.max(0, pending.length - docs.length) }
    })
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.search, (projectId: string, query: string, limit?: number) =>
    wrap<KnowledgeSearchHit[]>(() => knowledgeManager.searchKnowledge(projectId, query, limit))
  )
  handle(MARKETING_KNOWLEDGE_CHANNELS.import, (projectId: string, input: ImportKnowledgeInput) =>
    wrap<KnowledgeRow>(() => knowledgeManager.importKnowledge(projectId, input))
  )
  // 本地文件选择器：`dialog` **只能在主进程用**（渲染端拿不到），所以它就写在 IPC 层，
  // 不进 KnowledgeManager（manager 要保持纯 Node 可测、不 import electron）。
  // 取消不是错误：返回 `{ filePath: null }`，UI 据此静默收场（弹错会让「我不想选了」变成故障）。
  handle(MARKETING_KNOWLEDGE_CHANNELS.pickFile, () =>
    wrap<{ filePath: string | null }>(() => pickKnowledgeFile())
  )
}

/** 知识库「选一个本地文件导入」的文件选择器（docx/xlsx/pdf/txt/md + 05b 资料图 png/jpg/webp） */
export async function pickKnowledgeFile(): Promise<{ filePath: string | null }> {
  const result = await showOpenDialog(null, {
    title: '选择要导入的资料',
    properties: ['openFile'],
    filters: [
      { name: '资料文件 (docx / xlsx / pdf / txt / md)', extensions: ['docx', 'xlsx', 'pdf', 'txt', 'md'] },
      { name: '资料图（需 AI 识别：png / jpg / jpeg / webp）', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  const filePath = result.canceled || !result.filePaths.length ? null : result.filePaths[0]
  return { filePath }
}

/** 主进程内部使用（不做 IPC 暴露）：备份链路验证与退出前清理 */
export async function withMarketingBackup(
  database: DatabaseLike,
  reason: string
): Promise<BackupResult> {
  return database.backup(reason)
}