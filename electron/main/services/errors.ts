// errors.ts —— 统一错误码与错误信封（PLAN-3.0.md §14.2）
//
// 渲染端按 `code` 分支，**禁止**用 `error.message.includes()` 判断。
// IPC 失败统一信封：{ code, message, details? }
//
// 3.0 相对 2.0 的两处差异（§14.2）：
//   - 去掉与 3.0 无关的 HOT_SOURCE_ERROR（营销热点采集专属）
//   - 新增 STREAM_TRUNCATED：流式响应体已开始后的传输中断（2.0 v1.21 已从 connect-failed 拆出）
//
// H1（2026-11-28）失败信封可带 traceId：一次 IPC 调用一个，用户在错误条点「复制诊断信息」
// 时能和主进程日志对上号。为什么用 AsyncLocalStorage：信封由 100+ 个 handler 的 catch 各写各的
// （toErrorEnvelope / 手写信封混用），逐点传参会污染全部调用点；在 IPC 注册层进入 trace 上下文后，
// 同一次 invoke 的同步/异步续体读到同一个 id，handler 一行不用改。
// **向后兼容红线**：不传 traceId 且不在 trace 上下文里时，toErrorEnvelope 的输出与旧版逐字节一致
// （没有 traceId 键），老调用方/老断言不受影响。


/** §14.2 错误码表（唯一的 code 真相来源，共 24 项） */
export const ERROR_CODES = {
  /** 参数不合法 */
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  /** 资源不存在 */
  NOT_FOUND: 'NOT_FOUND',
  /** 冲突（如 business 已存在） */
  CONFLICT: 'CONFLICT',
  /** 插件运行时操作失败（宿主/插件管理面） */
  PLUGIN_OPERATION_FAILED: 'PLUGIN_OPERATION_FAILED',
  /** 第三方插件总开关（kill switch）开启：拒绝安装/更新/回滚/启动 */
  PLUGIN_KILL_SWITCH: 'PLUGIN_KILL_SWITCH',
  /** 安全模式（C8，UMI_PLUGIN_SAFE_MODE）：拒绝第三方插件安装/更新/启动 */
  PLUGIN_SAFE_MODE: 'PLUGIN_SAFE_MODE',
  /** 插件未授权（PLAN-5.0 B2 权限 broker） */
  PLUGIN_PERMISSION_DENIED: 'PLUGIN_PERMISSION_DENIED',
  /** 插件权限配置无法安全落地（路径含空白/引号、NODE_OPTIONS 注入失败） */
  PLUGIN_PERMISSION_CONFIG_INVALID: 'PLUGIN_PERMISSION_CONFIG_INVALID',
  /** 插件未注册/已卸载（隔离子进程未注册该方法；PLAN-5.0 P2 登记，PLUGIN-API §九 早已承诺） */
  PLUGIN_NOT_FOUND: 'PLUGIN_NOT_FOUND',
  /** 插件调用超时（服务/激活/停止） */
  PLUGIN_TIMEOUT: 'PLUGIN_TIMEOUT',
  /** Worker 查询失败（重试后仍败） */
  DB_ERROR: 'DB_ERROR',
  /** 便携 Node 不存在，Worker 无法启动 */
  SETUP_REQUIRED: 'SETUP_REQUIRED',
  /** Gateway 探活/拉起失败（Commit 07） */
  OPENCLAW_NOT_READY: 'OPENCLAW_NOT_READY',
  /** 调用超时（Commit 07） */
  OPENCLAW_TIMEOUT: 'OPENCLAW_TIMEOUT',
  /** OpenClaw 当日总结结果无法识别 / 空响应（v0.18 桥接式总结；区别于网关未就绪） */
  OPENCLAW_INVALID_OUTPUT: 'OPENCLAW_INVALID_OUTPUT',
  /** Gateway token 鉴权失败（Commit 07） */
  OPENCLAW_AUTH_ERROR: 'OPENCLAW_AUTH_ERROR',
  /** 原始文件缺失 */
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  /** 原始文件解析失败 */
  FILE_PARSE_ERROR: 'FILE_PARSE_ERROR',
  /** 本地向量模型未安装（知识库启用 local embedding 前必须先安装） */
  LOCAL_MODEL_NOT_INSTALLED: 'LOCAL_MODEL_NOT_INSTALLED',
  /** 本地向量模型下载失败（全部镜像回退后仍失败） */
  LOCAL_MODEL_DOWNLOAD_FAILED: 'LOCAL_MODEL_DOWNLOAD_FAILED',
  /** 本地向量模型校验失败（大小/sha256 不符、离线包未知或结构非法） */
  LOCAL_MODEL_VERIFY_FAILED: 'LOCAL_MODEL_VERIFY_FAILED',
  /** 本地向量模型运行时不兼容（平台/VC++ 运行库/自检失败） */
  LOCAL_MODEL_UNSUPPORTED: 'LOCAL_MODEL_UNSUPPORTED',
  /** 流式响应体已开始后的传输中断（应保留已得内容 + 提供重试，而非当作连接失败） */
  STREAM_TRUNCATED: 'STREAM_TRUNCATED',
  /**
   * 营销热点采集失败：collector 子进程超时 / 启动失败 / 退出码非零 / 全部数据源不可用。
   *
   * 4.0 合并说明（MERGE-INVENTORY R1）：3.0 曾把它删掉，但 2.0 的 `marketing/hotManager.ts`
   * 与 `stores/marketing.ts` 仍在消费，删了会编译不过。**保留为第 13 项，标记 deprecated**，
   * 等 marketing 装箱为插件时随插件自带错误码表迁走。
   */
  HOT_SOURCE_ERROR: 'HOT_SOURCE_ERROR'
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

/** IPC 失败信封 */
export interface ErrorEnvelope {
  code: ErrorCode
  message: string
  details?: unknown
  /**
   * 本次 IPC 调用的追踪号（可选，仅失败信封带）。
   *
   * 为什么可选：老调用方（包括验收里对信封做深比较的断言）不该因为这次改动多出字段；
   * 只有在 IPC 包裹层进入了 trace 上下文、或显式传参时才出现。
   */
  traceId?: string
}

/**
 * 应用级错误：Manager / Database 客户端抛出的统一类型。
 * IPC 层把它翻译成 ErrorEnvelope；未知错误兜底为 DB_ERROR。
 */
export class AppError extends Error {
  readonly code: ErrorCode
  readonly details?: unknown

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.details = details
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError
}

/**
 * 提取 §14.2 错误码，**不依赖 `instanceof`**。
 *
 * `AppError` 的类身份取决于模块实例：生产构建里 rollup 可能把 `errors.ts` 拆进不同 chunk，
 * 测试里各模块也各自 bundle —— 那些情况下 `instanceof` 会**假阴性**，把上游的
 * SETUP_REQUIRED / NOT_FOUND 静默降级成 DB_ERROR；而渲染端是**按 code 分支**的（§五），
 * 前端会因此丢掉「去环境初始化」「该商家不存在」这些分支。
 *
 * 因此以「§五 合法码」作为判据，`instanceof` 只作为第一优先。
 */
export function errorCodeOf(e: unknown): ErrorCode | null {
  if (isAppError(e)) return e.code
  const code = (e as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODES, code)) {
    return code as ErrorCode
  }
  return null
}

/** 任意异常 → 统一信封（未知异常兜底 DB_ERROR，不把原始堆栈泄漏给渲染端） */
export function toErrorEnvelope(e: unknown, traceId?: string): ErrorEnvelope {
  const trace = traceId
  const code = errorCodeOf(e)
  if (code) {
    const env: ErrorEnvelope = {
      code,
      message: e instanceof Error && e.message ? e.message : String(e)
    }
    const details = (e as { details?: unknown } | null | undefined)?.details
    if (details !== undefined) env.details = details
    if (trace) env.traceId = trace
    return env
  }
  const message = e instanceof Error ? e.message : String(e)
  const env: ErrorEnvelope = { code: ERROR_CODES.DB_ERROR, message }
  if (trace) env.traceId = trace
  return env
}

// ── traceId 上下文在哪 ──────────────────────────────────────────────────────
// H1 的 AsyncLocalStorage / traceIpcCall **不在本文件**：官方插件渲染端会经
// `plugin-sdk/src/official-errors.ts`（`export *`）把本文件打进 renderer bundle，
// 一旦这里 import `node:async_hooks`，Vite 浏览器构建直接失败。
// 因此本文件保持**零 import**；trace 上下文见 `services/trace.ts`（仅主进程使用）。