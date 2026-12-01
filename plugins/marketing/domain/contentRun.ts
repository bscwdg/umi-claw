// plugins/marketing/domain/contentRun.ts —— 生成任务的落库与续跑（F1 地基）
//
// 为什么要有它：内容生成是一条活着的 SSE 流，窗口关掉 / 应用退出后，内存里的 genTaskId
// 与三路流全部消失——用户既看不到「刚才生成过」，也没法从中断处继续。这里把「一次任务」
// 与「任务下的每一步」落进插件自己的库，换来三件事：
//   1) 可区分「停在等人工」（waiting + pending）与「死在半路」（running 无 pending → 重启判 failed）；
//   2) 可按步计量（耗时 / token / 模型），「哪一步贵、哪一步慢」有据可查；
//   3) 重试只重跑失败步骤，不重烧已成功的步骤。
//
// 边界（AGENTS §4.1）：纯 Node，不 import electron；数据库 / 时钟 / 开关全部注入；
// error_code 只取 services/errors.ts 的既有码，不新增（复用 STREAM_TRUNCATED 表达「产物没走完」）。
//
// 观测属性（重要）：落库失败**不得影响生成主链路**。beginGeneration / endGeneration 内部
// 全部 catch 后只记日志；只有显式多步编排（startRun / resumeRun）才把错误抛给调用方。

import { randomUUID } from 'node:crypto'
import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'

// ── 常量（列值口径） ─────────────────────────────────────────────────────────

/** `content_run.status` 全集：人工推进或执行器推进，没有隐式跳转 */
export const CONTENT_RUN_STATUSES = ['running', 'waiting', 'done', 'failed', 'cancelled'] as const
export type ContentRunStatus = (typeof CONTENT_RUN_STATUSES)[number]

/** `content_run_step.status`：running 只存在于执行中（崩溃会留下它，重启扫描时判 failed） */
export const CONTENT_RUN_STEP_STATUSES = ['running', 'ok', 'failed'] as const
export type ContentRunStepStatus = (typeof CONTENT_RUN_STEP_STATUSES)[number]

/** 落库 schema 版本：给将来改列留判别位（旧行按 1 读） */
export const CONTENT_RUN_SCHEMA_VERSION = 1
/** 重启时把「无 pending 的 running」判中断所用错误码：沿用既有语义，不新增码 */
export const RUN_INTERRUPTED_CODE = ERROR_CODES.STREAM_TRUNCATED
/** 未知异常兜底码（不冒充 DB_ERROR：失败可能来自模型/解码） */
const RUN_UNKNOWN_ERROR_CODE = ERROR_CODES.PLUGIN_OPERATION_FAILED
/** 列表默认/上限（与 marketing 其它列表同口径，避免拉爆渲染端） */
export const RUN_LIST_DEFAULT_LIMIT = 50
export const RUN_LIST_MAX_LIMIT = 500

// ── 数据形状 ─────────────────────────────────────────────────────────────────

/** 域层只需要的两个数据库能力（与 MarketingDatabase 同构，便于注入与测试） */
export interface ContentRunDb {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
}

export interface ContentRunRow {
  run_id: string
  project_id: string
  kind: string
  status: ContentRunStatus
  stage: string
  pending_json: string | null
  cursor_json: string
  schema_version: number
  error_code: string | null
  created_at: number
  updated_at: number
}

export interface ContentRunStepRow {
  run_id: string
  seq: number
  name: string
  status: ContentRunStepStatus
  duration_ms: number | null
  input_tokens: number | null
  output_tokens: number | null
  model: string | null
  error_code: string | null
  created_at: number
}

/** 对外视图：行 + 步骤（渲染端一次拿到，不用二次请求） */
export interface ContentRunView extends ContentRunRow {
  steps: ContentRunStepRow[]
  /** 已解析的待办；pending_json 坏掉时为 null（不让一条脏行打挂列表） */
  pending: RunPending | null
  /** 已解析的游标；坏掉时为 {} */
  cursor: Record<string, unknown>
}

/** 「在等人工做什么」的判别联合：所有「等用户」的状态收敛到这一个字段 */
export type RunPending =
  | { kind: 'review'; preview: string; revision: number }
  | { kind: 'select_topic'; options: string[] }

const RUN_PENDING_KINDS = ['review', 'select_topic'] as const

/** 用户对 pending 的答复（resume 入参）：kind 必须与当前 pending 一致，否则拒绝 */
export interface RunDecision {
  kind: RunPending['kind']
  /** review 用：approve / reject */
  action?: string
  /** review 驳回理由 */
  feedback?: string
  /** select_topic 用：选中的选题 */
  topic?: string
}

// ── 步骤编排（显式多步任务用） ────────────────────────────────────────────────

export interface RunStepContext<State> {
  runId: string
  state: State
  /** 首次执行没有；resume 恢复该步时由用户答复注入 */
  decision?: RunDecision
}

export interface RunStepResult<State> {
  /** 合并进游标状态（浅合并） */
  patch?: Partial<State>
  /** 返回它 = 本步停下等人工（run 转 waiting） */
  pending?: RunPending
  /** 计量（有就落库，没有留 NULL，不编 0） */
  metrics?: { inputTokens?: number; outputTokens?: number; model?: string | null }
  /** 自定义步名（默认用 step.name） */
  name?: string
}

export interface ContentRunStep<State> {
  name: string
  run(ctx: RunStepContext<State>): Promise<RunStepResult<State> | void>
}

export interface StartRunArgs<State> {
  projectId: string
  kind: string
  state: State
  steps: Array<ContentRunStep<State>>
  /** 首个阶段名（默认取 steps[0].name）；仅用于排障展示 */
  stage?: string
}

export interface ContentRunManagerOptions {
  db: ContentRunDb
  logger?: (message: string) => void
  /** 时钟注入（验收要可控，不 mock Date） */
  now?: () => number
  /**
   * 记录开关。**默认开**：落库是观测行为，失败已被吞掉，不会影响生成；
   * 关掉用于排障或极端性能场景（此时 beginGeneration 返回 null，不写任何行）。
   */
  enabled?: boolean
}

export interface GenerationLedgerStart {
  projectId: string
  kind: string
  stage: string
  /** 可重放的最小游标（平台 / 选题 / 内容 id / genTaskId 等） */
  cursor: Record<string, unknown>
}

export interface GenerationLedgerEnd {
  ok: boolean
  /** 失败时的错误码（取 envelope 的 code） */
  errorCode?: string | null
  /** 手动中止（用户点停止）：status=cancelled，不算失败 */
  cancelled?: boolean
  durationMs: number
  model?: string | null
  inputTokens?: number
  outputTokens?: number
}

// ── 工具 ─────────────────────────────────────────────────────────────────────

function clampLimit(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return RUN_LIST_DEFAULT_LIMIT
  return Math.min(Math.floor(n), RUN_LIST_MAX_LIMIT)
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code ? code : RUN_UNKNOWN_ERROR_CODE
}

/** JSON 字符串化：worker 只收标量，域层负责序列化（失败退化为空对象/空串，不抛） */
function stringifyJson(value: unknown, fallback: string): string {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text : fallback
  } catch {
    return fallback
  }
}

// ── 游标（cursor_json）边界 ──────────────────────────────────────────────────
//
// 为什么需要：多步编排把「可重放的最小游标」整份写进 content_run.cursor_json；
// 若不设边界，调用方把业务 state 全量塞进来就会变成第二真源（且行体积无上限）。
// 这里给硬上限，超限在**写库前**拒绝（startRun/resumeRun/步进），观测型记录则置空降级，
// 保证「记录不影响生成」的既有契约（beginGeneration 全程 fail-safe）。

/** 游标 JSON 字节上限（超出拒绝写入） */
export const RUN_CURSOR_MAX_BYTES = 64 * 1024
/** 游标嵌套深度上限 */
export const RUN_CURSOR_MAX_DEPTH = 6
/** 游标键/元素总数上限（防宽表式膨胀） */
export const RUN_CURSOR_MAX_KEYS = 256
/** 待确认数据（pending_json）字节上限：review 预览/选项可能较长，单独给更大上限 */
export const RUN_PENDING_MAX_BYTES = 256 * 1024
const RUN_CURSOR_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * 校验游标状态：必须是普通对象、可 JSON 序列化、无循环/非法值、深度/键数/字节不超限。
 * @returns 错误原因（中文，可直接给用户）；通过返回 null。
 */
export function validateRunCursorState(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) return '游标必须是普通对象'
  let units = 0
  const stack = new Set<object>()
  const walk = (node: unknown, depth: number): string | null => {
    if (depth > RUN_CURSOR_MAX_DEPTH) return `游标嵌套超过 ${RUN_CURSOR_MAX_DEPTH} 层`
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'function' || typeof node === 'symbol' || typeof node === 'bigint') {
        return '游标只能包含可 JSON 序列化的值'
      }
      if (typeof node === 'number' && !Number.isFinite(node)) return '游标不能包含 NaN/Infinity'
      return null
    }
    if (stack.has(node as object)) return '游标不能包含循环引用'
    stack.add(node as object)
    try {
      if (Array.isArray(node)) {
        units += node.length
        if (units > RUN_CURSOR_MAX_KEYS) return `游标元素超过 ${RUN_CURSOR_MAX_KEYS} 个`
        for (const item of node) {
          const err = walk(item, depth + 1)
          if (err) return err
        }
        return null
      }
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        if (RUN_CURSOR_FORBIDDEN_KEYS.has(key)) return `游标包含非法键：${key}`
        units += 1
        if (units > RUN_CURSOR_MAX_KEYS) return `游标键数超过 ${RUN_CURSOR_MAX_KEYS}`
        const err = walk(item, depth + 1)
        if (err) return err
      }
      return null
    } finally {
      stack.delete(node as object)
    }
  }
  const reason = walk(value, 1)
  if (reason) return reason
  const text = stringifyJson(value, '')
  if (!text) return '游标无法序列化为 JSON'
  if (Buffer.byteLength(text, 'utf8') > RUN_CURSOR_MAX_BYTES) {
    return `游标超过 ${RUN_CURSOR_MAX_BYTES} 字节`
  }
  return null
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * 恢复用严格解析：非法 JSON / 顶层数组必须报错，不能像展示用 parseJsonObject 那样
 * 静默降级成 {} 继续跑（空游标重放会产生重复副作用）。
 */
function parseCursorObjectStrict(
  raw: string | null
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  if (!raw) return { ok: false, message: '记录缺少游标（cursor_json 为空），无法恢复' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: '游标不是合法 JSON，无法恢复（记录可能已损坏）' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: '游标不是对象，无法恢复（记录可能已损坏）' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

function parsePending(raw: string | null): RunPending | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown } | null
    if (!parsed || typeof parsed !== 'object') return null
    const kind = parsed.kind
    return (RUN_PENDING_KINDS as readonly string[]).includes(String(kind)) ? (parsed as RunPending) : null
  } catch {
    return null
  }
}

function requireRunId(runId: unknown): string {
  const id = typeof runId === 'string' ? runId.trim() : ''
  if (!id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 runId', { field: 'runId' })
  return id
}

function toView(row: ContentRunRow, steps: ContentRunStepRow[]): ContentRunView {
  return {
    ...row,
    steps: steps.slice().sort((a, b) => a.seq - b.seq),
    pending: parsePending(row.pending_json),
    cursor: parseJsonObject(row.cursor_json)
  }
}

// ── Manager ──────────────────────────────────────────────────────────────────

export class ContentRunManager {
  private readonly db: ContentRunDb
  private readonly logger?: (message: string) => void
  private readonly now: () => number
  private readonly enabled: boolean
  /** 在途多步任务的取消标记（runId → true）；观测型记录不需要它 */
  private readonly cancelled = new Set<string>()
  /**
   * 本进程启动时刻：`recoverOnStartup` 只收拾「updated_at 早于本进程启动」的行。
   * 没有这道栅栏时，同进程里正在跑的 run 会被误标 failed（对抗审查 R2 实测）。
   */
  private readonly processStartedAt: number

  constructor(options: ContentRunManagerOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentRunManager 需要注入式依赖配置')
    }
    if (!options.db || typeof options.db.request !== 'function') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ContentRunManager 缺少依赖: db')
    }
    this.db = options.db
    this.logger = options.logger
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.processStartedAt = this.now()
    // 默认开：记录是观测行为且内部已 fail-safe；关掉等于完全不写库
    this.enabled = options.enabled !== false
  }

  private log(message: string): void {
    this.logger?.(message)
  }

  /** 开关状态（IPC 可据此隐藏「生成记录」入口） */
  isEnabled(): boolean {
    return this.enabled
  }

  // ── 读 ─────────────────────────────────────────────────────────────────────

  async listRuns(
    projectId: string,
    options: { status?: string | null; limit?: number } = {}
  ): Promise<ContentRunView[]> {
    const pid = typeof projectId === 'string' ? projectId.trim() : ''
    if (!pid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 projectId', { field: 'projectId' })
    const where: Record<string, unknown> = { project_id: pid }
    if (options.status) where.status = options.status
    const rows = await this.db.request<ContentRunRow[]>('content_run.list', {
      where,
      order: { column: 'created_at', direction: 'desc' },
      limit: clampLimit(options.limit)
    })
    const list = Array.isArray(rows) ? rows : []
    if (!list.length) return []
    // 一次把这几条 run 的步骤取回来（按 run_id IN 过滤），避免 N+1
    const steps = await this.db.request<ContentRunStepRow[]>('content_run_step.list', {
      where: { run_id: list.map((row) => row.run_id) },
      order: [{ column: 'run_id', direction: 'asc' }, { column: 'seq', direction: 'asc' }],
      limit: RUN_LIST_MAX_LIMIT
    })
    const grouped = new Map<string, ContentRunStepRow[]>()
    for (const step of Array.isArray(steps) ? steps : []) {
      const bucket = grouped.get(step.run_id)
      if (bucket) bucket.push(step)
      else grouped.set(step.run_id, [step])
    }
    return list.map((row) => toView(row, grouped.get(row.run_id) ?? []))
  }

  async getRun(runId: string): Promise<ContentRunView> {
    const id = requireRunId(runId)
    const row = await this.db.request<ContentRunRow | null>('content_run.get', { keys: { run_id: id } })
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, `生成记录不存在: ${id}`, { runId: id })
    const steps = await this.db.request<ContentRunStepRow[]>('content_run_step.list', {
      where: { run_id: id },
      order: { column: 'seq', direction: 'asc' },
      limit: RUN_LIST_MAX_LIMIT
    })
    return toView(row, Array.isArray(steps) ? steps : [])
  }

  // ── 显式多步编排（可续） ────────────────────────────────────────────────────

  /**
   * 顺序执行 steps；某步返回 pending 则整条 run 转 waiting 并停下。
   * 任一步抛错 → 该步 failed + run failed，错误继续抛给调用方（IPC 层转信封）。
   */
  async startRun<State extends Record<string, unknown>>(args: StartRunArgs<State>): Promise<ContentRunView> {
    if (!this.enabled) {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '生成任务记录未启用（contentRun.enabled=false）', {
        reason: 'run-disabled'
      })
    }
    const projectId = typeof args?.projectId === 'string' ? args.projectId.trim() : ''
    if (!projectId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 projectId', { field: 'projectId' })
    const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
    if (!kind) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 kind', { field: 'kind' })
    const steps = Array.isArray(args.steps) ? args.steps : []
    if (!steps.length) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '至少需要一个步骤', { field: 'steps' })
    // 写库前先拒超限游标：不让超大 state 进 content_run.cursor_json
    this.assertCursorState(args.state, 'state')

    const runId = randomUUID()
    const startedAt = this.now()
    await this.db.request('content_run.create', {
      data: {
        run_id: runId,
        project_id: projectId,
        kind,
        status: 'running',
        stage: args.stage ?? steps[0].name,
        pending_json: null,
        cursor_json: stringifyJson(args.state ?? {}, '{}'),
        schema_version: CONTENT_RUN_SCHEMA_VERSION,
        error_code: null,
        created_at: startedAt
      }
    })
    return this.driveRun(runId, args.state, steps, undefined, 0)
  }

  /**
   * 恢复 waiting 的 run。`decision.kind` 必须与当前 pending 一致——不对就 VALIDATION_ERROR，
   * 绝不「看着像就往下走」（原项目 resume 不校验，选错分支静默重写是它最难查的 bug）。
   */
  async resumeRun<State extends Record<string, unknown>>(
    runId: string,
    decision: RunDecision,
    steps: Array<ContentRunStep<State>>
  ): Promise<ContentRunView> {
    const id = requireRunId(runId)
    const row = await this.db.request<ContentRunRow | null>('content_run.get', { keys: { run_id: id } })
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, `生成记录不存在: ${id}`, { runId: id })
    if (row.status !== 'waiting') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `记录不在等待人工状态（当前 ${row.status}）`, {
        runId: id,
        status: row.status
      })
    }
    const pending = parsePending(row.pending_json)
    if (!pending) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '记录缺少可解析的 pending，无法恢复', { runId: id })
    }
    if (!decision || decision.kind !== pending.kind) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '答复类型与待办不一致', {
        expected: pending.kind,
        actual: decision?.kind ?? null
      })
    }
    const cursor = parseCursorObjectStrict(row.cursor_json)
    if (!cursor.ok) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, cursor.message, {
        runId: id,
        reason: 'cursor-unreadable'
      })
    }
    const state = cursor.value as State
    // 老数据/被篡改的行可能超限：恢复前先校验，避免把脏游标继续放大
    this.assertCursorState(state, 'cursor')
    const pendingSeq = (pending as { seq?: unknown }).seq
    // 优先用写入 pending 时记下的 seq：自定义步名会让「按 stage 名反查」失灵并回落到 0，
    // 从 0 重放会撞 content_run_step 复合主键（对抗审查 R1 实测）。
    const resumeIndex = Math.max(
      0,
      typeof pendingSeq === 'number' && Number.isFinite(pendingSeq)
        ? Math.floor(pendingSeq)
        : indexOfPendingStep(steps, pending, row.stage)
    )
    await this.db.request('content_run.update', {
      keys: { run_id: id },
      data: { status: 'running', pending_json: null, error_code: null }
    })
    return this.driveRun(id, state, steps, decision, resumeIndex)
  }

  /** 取消：waiting/running 都能取消；幂等（已终态返回 false） */
  async cancelRun(runId: string): Promise<boolean> {
    const id = requireRunId(runId)
    const row = await this.db.request<ContentRunRow | null>('content_run.get', { keys: { run_id: id } })
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, `生成记录不存在: ${id}`, { runId: id })
    if (row.status === 'done' || row.status === 'failed' || row.status === 'cancelled') return false
    this.cancelled.add(id)
    await this.db.request('content_run.update', {
      keys: { run_id: id },
      data: { status: 'cancelled', pending_json: null, stage: row.stage }
    })
    return true
  }

  /**
   * 启动扫描：把上次进程留下的 running 判为 failed（产物没走完）。
   * 这是原项目缺的那一半——它只会「续跑停在中断的」，不会「收拾死在半路的」。
   * 返回收拾掉的条数（供日志/验收断言）。
   */
  async recoverOnStartup(): Promise<{ failed: number; stepsFailed: number }> {
    if (!this.enabled) return { failed: 0, stepsFailed: 0 }
    const rows = await this.db.request<ContentRunRow[]>('content_run.list', {
      where: { status: 'running' },
      limit: RUN_LIST_MAX_LIMIT
    })
    const list = Array.isArray(rows) ? rows : []
    // 只看「本进程启动之前更新过」的行：本进程正在跑的长生成不能被自己收口成失败
    const stale = list.filter((row) => {
      const updated = Number(row.updated_at)
      return !Number.isFinite(updated) || updated < this.processStartedAt
    })
    let failed = 0
    for (const row of stale) {
      try {
        await this.db.request('content_run.update', {
          keys: { run_id: row.run_id },
          data: { status: 'failed', error_code: RUN_INTERRUPTED_CODE }
        })
        failed += 1
      } catch (e) {
        this.log(`[run] 恢复扫描标记失败 run=${row.run_id}: ${(e as Error)?.message ?? e}`)
      }
    }
    // 执行中的步骤行同样要收口，否则页面上会永远挂着「进行中」
    const runningSteps = await this.db.request<ContentRunStepRow[]>('content_run_step.list', {
      where: { status: 'running' },
      limit: RUN_LIST_MAX_LIMIT
    })
    let stepsFailed = 0
    const staleSteps = (Array.isArray(runningSteps) ? runningSteps : []).filter((step) => {
      const at = Number(step.created_at)
      return !Number.isFinite(at) || at < this.processStartedAt
    })
    for (const step of staleSteps) {
      try {
        await this.db.request('content_run_step.update', {
          keys: { run_id: step.run_id, seq: step.seq },
          data: { status: 'failed', error_code: RUN_INTERRUPTED_CODE }
        })
        stepsFailed += 1
      } catch {
        /* 单行失败不影响其它 */
      }
    }
    if (failed || stepsFailed) this.log(`[run] 启动扫描：收拾中断任务 run=${failed} step=${stepsFailed}`)
    return { failed, stepsFailed }
  }

  // ── 观测型记录（生成主链路用；全程 fail-safe） ───────────────────────────────

  /** 开始一次生成记录；未启用/落库失败 → null（调用方随后传 null 即自动跳过） */
  async beginGeneration(args: GenerationLedgerStart): Promise<string | null> {
    if (!this.enabled) return null
    try {
      const runId = randomUUID()
      await this.db.request('content_run.create', {
        data: {
          run_id: runId,
          project_id: args.projectId,
          kind: args.kind,
          status: 'running',
          stage: args.stage,
          pending_json: null,
          cursor_json: this.cursorTextOrEmpty(args.cursor),
          schema_version: CONTENT_RUN_SCHEMA_VERSION,
          error_code: null,
          created_at: this.now()
        }
      })
      return runId
    } catch (e) {
      this.log(`[run] 建记录失败（不影响生成）: ${(e as Error)?.message ?? e}`)
      return null
    }
  }

  /** 结束观测记录：写一条 step + 收敛 run 终态。失败只记日志。 */
  async endGeneration(runId: string | null, outcome: GenerationLedgerEnd): Promise<void> {
    if (!this.enabled || !runId) return
    try {
      const status: ContentRunStatus = outcome.cancelled ? 'cancelled' : outcome.ok ? 'done' : 'failed'
      const errorCode = outcome.ok || outcome.cancelled ? null : outcome.errorCode ?? RUN_UNKNOWN_ERROR_CODE
      const name = outcome.cancelled ? 'generate:cancelled' : outcome.ok ? 'generate' : 'generate:failed'
      await this.db.request('content_run_step.create', {
        data: {
          run_id: runId,
          seq: 0,
          name,
          status: outcome.ok || outcome.cancelled ? 'ok' : 'failed',
          duration_ms: Number.isFinite(outcome.durationMs) ? Math.max(0, Math.floor(outcome.durationMs)) : null,
          input_tokens: typeof outcome.inputTokens === 'number' ? outcome.inputTokens : null,
          output_tokens: typeof outcome.outputTokens === 'number' ? outcome.outputTokens : null,
          model: typeof outcome.model === 'string' && outcome.model ? outcome.model : null,
          error_code: errorCode,
          created_at: this.now()
        }
      })
      await this.db.request('content_run.update', {
        keys: { run_id: runId },
        data: { status, stage: name, error_code: errorCode }
      })
    } catch (e) {
      this.log(`[run] 收敛记录失败（不影响生成）: ${(e as Error)?.message ?? e}`)
    }
  }

  /** 记录一个已完成步骤（多步任务外，观测路径的补充） */
  async recordStep(
    runId: string | null,
    step: {
      seq: number
      name: string
      ok: boolean
      durationMs?: number
      errorCode?: string | null
      inputTokens?: number
      outputTokens?: number
      model?: string | null
    }
  ): Promise<void> {
    if (!this.enabled || !runId) return
    try {
      await this.db.request('content_run_step.create', {
        data: {
          run_id: runId,
          seq: step.seq,
          name: step.name,
          status: step.ok ? 'ok' : 'failed',
          duration_ms: typeof step.durationMs === 'number' ? Math.max(0, Math.floor(step.durationMs)) : null,
          input_tokens: typeof step.inputTokens === 'number' ? step.inputTokens : null,
          output_tokens: typeof step.outputTokens === 'number' ? step.outputTokens : null,
          model: step.model ?? null,
          error_code: step.errorCode ?? null,
          created_at: this.now()
        }
      })
    } catch (e) {
      this.log(`[run] 记录步骤失败（不影响生成）: ${(e as Error)?.message ?? e}`)
    }
  }

  // ── 内部：驱动步骤 ─────────────────────────────────────────────────────────

  /**
   * 步骤行就位：有行改成 running，没行才建。
   * 为什么要「先 update」：恢复/重放会碰到同一 (run_id, seq) 的既有行，直接 create 会撞主键。
   */
  private async ensureStepRow(runId: string, seq: number, name: string, startedAt: number): Promise<void> {
    const res = await this.db.request<{ changes: number }>('content_run_step.update', {
      keys: { run_id: runId, seq },
      data: {
        status: 'running',
        name,
        duration_ms: null,
        input_tokens: null,
        output_tokens: null,
        model: null,
        error_code: null
      }
    })
    if ((res?.changes ?? 0) > 0) return
    await this.db.request('content_run_step.create', {
      data: {
        run_id: runId,
        seq,
        name,
        status: 'running',
        duration_ms: null,
        input_tokens: null,
        output_tokens: null,
        model: null,
        error_code: null,
        created_at: startedAt
      }
    })
  }

  /**
   * 收口一个步骤行：有行就改，没行就补。
   * 为什么要「有行就改」：失败可能发生在行还没建出来之前（例如建行本身撞键），
   * 只 update 会静默 changes=0 留下一条永久 running，页面就永远挂「进行中」。
   */
  private async closeStep(
    runId: string,
    seq: number,
    patch: { name: string; status: ContentRunStepStatus; durationMs?: number; errorCode?: string | null }
  ): Promise<void> {
    const res = await this.db.request<{ changes: number }>('content_run_step.update', {
      keys: { run_id: runId, seq },
      data: {
        status: patch.status,
        duration_ms: typeof patch.durationMs === 'number' ? patch.durationMs : null,
        error_code: patch.errorCode ?? null
      }
    })
    if ((res?.changes ?? 0) > 0) return
    await this.db.request('content_run_step.create', {
      data: {
        run_id: runId,
        seq,
        name: patch.name,
        status: patch.status,
        duration_ms: typeof patch.durationMs === 'number' ? patch.durationMs : null,
        input_tokens: null,
        output_tokens: null,
        model: null,
        error_code: patch.errorCode ?? null,
        created_at: this.now()
      }
    })
  }

  /** 写库前的游标守卫：超限直接抛 VALIDATION_ERROR（不是静默截断，避免「看起来续上了」） */
  private assertCursorState(state: unknown, field: string): void {
    const reason = validateRunCursorState(state)
    if (reason) throw new AppError(ERROR_CODES.VALIDATION_ERROR, reason, { field })
  }

  /** 观测型记录的游标：无效/超限置空并记日志，绝不影响生成主链路 */
  private cursorTextOrEmpty(cursor: unknown): string {
    if (cursor === undefined || cursor === null) return '{}'
    const reason = validateRunCursorState(cursor)
    if (!reason) return stringifyJson(cursor, '{}')
    this.log(`[run] 观测游标超限，已置空: ${reason}`)
    return '{}'
  }

  /** 待确认数据同样限体积：review.preview/options 可能很长，整行不能无上限 */
  private assertPending(pending: unknown): void {
    const text = stringifyJson(pending, '')
    if (!text || Buffer.byteLength(text, 'utf8') > RUN_PENDING_MAX_BYTES) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `待确认数据超过 ${RUN_PENDING_MAX_BYTES} 字节`,
        { field: 'pending' }
      )
    }
  }

  private async driveRun<State extends Record<string, unknown>>(
    runId: string,
    initialState: State,
    steps: Array<ContentRunStep<State>>,
    decision: RunDecision | undefined,
    fromSeq: number
  ): Promise<ContentRunView> {
    let state = initialState
    for (let seq = fromSeq; seq < steps.length; seq += 1) {
      const step = steps[seq]
      // 取消是协作式的：每步开始前看一眼标记
      if (this.cancelled.has(runId)) {
        this.cancelled.delete(runId)
        return this.getRun(runId)
      }
      const isResume = seq === fromSeq && Boolean(decision)
      const startedAt = this.now()
      try {
        // 步骤行就位：恢复/重放时该行已存在，直接 create 会撞复合主键 (run_id, seq)，
        // 所以统一「先 update，改不动再 create」（对抗审查 R1 用真 db 复现出来的坑）。
        await this.ensureStepRow(runId, seq, step.name, startedAt)
        const result = (await step.run({
          runId,
          state,
          // 只有「恢复的那一步」才拿得到答复
          decision: isResume ? decision : undefined
        })) ?? {}
        const durationMs = Math.max(0, this.now() - startedAt)
        await this.db.request('content_run_step.update', {
          keys: { run_id: runId, seq },
          data: {
            status: 'ok',
            name: result.name ?? step.name,
            duration_ms: durationMs,
            input_tokens: typeof result.metrics?.inputTokens === 'number' ? result.metrics.inputTokens : null,
            output_tokens: typeof result.metrics?.outputTokens === 'number' ? result.metrics.outputTokens : null,
            model: result.metrics?.model ?? null
          }
        })
        if (result.patch) state = { ...state, ...result.patch }
        // 每步 patch 可能把游标撑大：写库前统一校验（超限 → 该 run 失败并给出原因）
        this.assertCursorState(state, 'cursor')
        if (result.pending) {
          const pendingPayload = { ...result.pending, seq }
          this.assertPending(pendingPayload)
          await this.db.request('content_run.update', {
            keys: { run_id: runId },
            data: {
              status: 'waiting',
              stage: result.name ?? step.name,
              pending_json: stringifyJson(pendingPayload, '{}'),
              cursor_json: stringifyJson(state, '{}')
            }
          })
          return this.getRun(runId)
        }
        await this.db.request('content_run.update', {
          keys: { run_id: runId },
          data: {
            stage: steps[seq + 1]?.name ?? 'done',
            cursor_json: stringifyJson(state, '{}')
          }
        })
      } catch (e) {
        const code = errorCodeOf(e)
        // 步骤失败：先把步骤收口，再把 run 收口，最后把错误抛给调用方
        try {
          await this.closeStep(runId, seq, {
            name: step.name,
            status: 'failed',
            durationMs: Math.max(0, this.now() - startedAt),
            errorCode: code
          })
          await this.db.request('content_run.update', {
            keys: { run_id: runId },
            data: { status: 'failed', stage: step.name, error_code: code }
          })
        } catch (inner) {
          this.log(`[run] 失败收口也失败 run=${runId}: ${(inner as Error)?.message ?? inner}`)
        }
        throw e
      }
    }
    await this.db.request('content_run.update', {
      keys: { run_id: runId },
      data: { status: 'done', stage: 'done', cursor_json: stringifyJson(state, '{}') }
    })
    return this.getRun(runId)
  }
}

/** 恢复时定位「返回该 pending 的步骤」：优先按 stage 名，退化到 0（重跑首步） */
function indexOfPendingStep<State extends Record<string, unknown>>(
  steps: Array<ContentRunStep<State>>,
  pending: RunPending,
  stage: string
): number {
  const byStage = steps.findIndex((step) => step.name === stage)
  if (byStage >= 0) return byStage
  // stage 被自定义名字覆盖时，按 pending.kind 常见命名兜底
  const guess = pending.kind === 'review' ? 'review' : 'topics'
  const byGuess = steps.findIndex((step) => step.name.includes(guess))
  return byGuess >= 0 ? byGuess : 0
}

export function createContentRunManager(options: ContentRunManagerOptions): ContentRunManager {
  return new ContentRunManager(options)
}
