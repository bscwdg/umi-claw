// plugins/marketing/domain/knowledgeAnalyzer.ts —— 资料分析编排（调模型 + 落 KV 状态）
//
// 职责边界：
//   - 读文档 → 组装提示词（knowledgeAnalysis.buildAnalysisMessages）
//   - 调 gateway.chat（**非流式**：一次结构化抽取，不需要首字体验；走 text 模型）
//   - 解析 → 校验 → 落 KV（analyzing 先落、done/failed 后落，UI 有进度可看）
//   - **不阻塞导入**：调用方在导入成功后异步触发；失败只记状态，不影响资料可用
//
// 并发：串行队列（一次一份），避免批量导入时把网关打满；批量分析由调用方循环推进。

import { AppError, ERROR_CODES, errorCodeOf } from '../../../plugin-sdk/src/official-errors'
import {
  analysisContentHash,
  ANALYSIS_STALE_MS,
  buildAnalysisMessages,
  needsAnalysis,
  parseAnalysisOutput,
  type KnowledgeAnalysisRecord,
  type KnowledgeAnalysisStore,
  type KnowledgeAnalysisDoc
} from './knowledgeAnalysis'

export interface KnowledgeAnalysisGateway {
  chat(input: {
    projectId?: string
    conversationKey?: string
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
    stream?: boolean
    signal?: AbortSignal
  }): Promise<{ text: string; model?: string | null }>
}

export interface KnowledgeAnalysisLogger {
  (message: string): void
}

export interface KnowledgeAnalyzerOptions {
  gateway: KnowledgeAnalysisGateway
  store: KnowledgeAnalysisStore
  now?: () => number
  logger?: KnowledgeAnalysisLogger
  /** 单份分析超时（毫秒）；默认 120s，避免批量时卡死 */
  timeoutMs?: number
}

export interface AnalyzeDocResult {
  record: KnowledgeAnalysisRecord
  /** 内容没变且已分析成功 → 直接复用，没有调模型 */
  reused: boolean
}

export interface AnalyzeManyResult {
  analyzed: number
  reused: number
  failed: number
  records: KnowledgeAnalysisRecord[]
}

export interface KnowledgeAnalyzer {
  analyze(projectId: string, doc: KnowledgeAnalysisDoc, options?: { force?: boolean }): Promise<AnalyzeDocResult>
  analyzeMany(projectId: string, docs: KnowledgeAnalysisDoc[], options?: { force?: boolean }): Promise<AnalyzeManyResult>
  /** 插件停用/退出时中止在途分析（不再发新请求、不写回结果） */
  abortAll(): void
}

export function createKnowledgeAnalyzer(options: KnowledgeAnalyzerOptions): KnowledgeAnalyzer {
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? 120_000
  const log = options.logger ?? (() => undefined)
  let queue: Promise<unknown> = Promise.resolve()
  /** 插件停用/退出时中止在途分析（否则会继续烧 token，且结果可能写回已清的 KV） */
  let aborted = false
  /** 在途请求的取消器：abortAll 时真正取消上游（不只等它自己结束） */
  const controllers = new Set<AbortController>()

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task)
    queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async function analyzeOne(
    projectId: string,
    doc: KnowledgeAnalysisDoc,
    force: boolean
  ): Promise<AnalyzeDocResult> {
    if (aborted) {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '资料分析已中止', { reason: 'analysis-aborted' })
    }
    const controller = new AbortController()
    controllers.add(controller)
    const hash = analysisContentHash(doc)
    const existing = await options.store.get(projectId, doc.id)
    // stale analyzing 也允许批量重试（进程崩溃留下的「分析中」不能永远卡住）
    if (
      !force &&
      existing &&
      !needsAnalysis(existing, hash, { staleMs: ANALYSIS_STALE_MS }) &&
      existing.status === 'done'
    ) {
      return { record: existing, reused: true }
    }

    const base = {
      knowledgeId: doc.id,
      projectId,
      contentHash: hash
    }
    await options.store.save({
      ...base,
      status: 'analyzing',
      docType: existing?.docType ?? 'other',
      summary: existing?.summary ?? '',
      keywords: existing?.keywords ?? [],
      businessSuggestions: existing?.businessSuggestions ?? [],
      conflicts: existing?.conflicts ?? [],
      qualityFlags: existing?.qualityFlags ?? [],
      truncated: false,
      model: null,
      analyzedAt: null,
      errorCode: null
    })

    const prompt = buildAnalysisMessages({ title: doc.title, type: doc.type, content: doc.content })
    try {
      const result = await withTimeout(
        options.gateway.chat({
          projectId,
          // **独立会话键**：不跟 AI 顾问共用 sticky user（否则分析原文/JSON 指令会进顾问历史）
          conversationKey: `analysis-${doc.id}`,
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user }
          ],
          stream: false,
          // 停用/中止时真正取消上游请求，不再继续烧 token
          signal: controller.signal
        }),
        timeoutMs
      )
      if (aborted) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '资料分析已中止', { reason: 'analysis-aborted' })
      }
      const parsed = parseAnalysisOutput(result.text)
      const record: KnowledgeAnalysisRecord = {
        ...base,
        status: 'done',
        ...parsed,
        truncated: prompt.truncated,
        model: typeof result.model === 'string' && result.model ? result.model : null,
        analyzedAt: now(),
        errorCode: null
      }
      await options.store.save(record)
      log(`[analysis] project=${projectId} knowledge=${doc.id} done type=${parsed.docType}`)
      return { record, reused: false }
    } catch (error) {
      // 主动中止：不写 failed（保留 analyzing，10 分钟后按 stale 可重试）
      if (aborted) throw error
      const code = errorCodeOf(error) ?? 'PLUGIN_OPERATION_FAILED'
      const record: KnowledgeAnalysisRecord = {
        ...base,
        status: 'failed',
        docType: existing?.docType ?? 'other',
        summary: existing?.summary ?? '',
        keywords: existing?.keywords ?? [],
        businessSuggestions: existing?.businessSuggestions ?? [],
        conflicts: existing?.conflicts ?? [],
        qualityFlags: existing?.qualityFlags ?? [],
        truncated: prompt.truncated,
        model: null,
        analyzedAt: now(),
        errorCode: code
      }
      await options.store.save(record)
      log(`[analysis] project=${projectId} knowledge=${doc.id} failed: ${(error as Error)?.message ?? error}`)
      throw error
    } finally {
      controllers.delete(controller)
    }
  }

  return {
    analyze(projectId, doc, analyzeOptions) {
      return enqueue(() => analyzeOne(projectId, doc, analyzeOptions?.force === true))
    },

    abortAll() {
      aborted = true
      for (const controller of controllers) {
        try {
          controller.abort()
        } catch {
          /* 尽力 */
        }
      }
      controllers.clear()
    },

    async analyzeMany(projectId, docs, analyzeOptions) {
      const records: KnowledgeAnalysisRecord[] = []
      let analyzed = 0
      let reused = 0
      let failed = 0
      for (const doc of docs) {
        try {
          const result = await this.analyze(projectId, doc, analyzeOptions)
          records.push(result.record)
          if (result.reused) reused += 1
          else analyzed += 1
        } catch {
          failed += 1
          const record = await options.store.get(projectId, doc.id)
          if (record) records.push(record)
        }
      }
      return { analyzed, reused, failed, records }
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AppError('PLUGIN_OPERATION_FAILED', `资料分析超时（${timeoutMs}ms）`, { reason: 'analysis-timeout' }))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}
