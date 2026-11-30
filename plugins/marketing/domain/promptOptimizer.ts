// plugins/marketing/domain/promptOptimizer.ts —— AI 优化提示词（只产草稿、绝不自动落库）
//
// 为什么这样切：AI 优化是「建议」不是「生效」。网关返回的任何文本都不可信，必须先过三道闸
// （可解析、不超长、红线仍在），通过后也只把草稿交回渲染端编辑框，由用户自己决定保存。
// 本模块是纯 domain：不 import electron、不接触 store/KV，从签名上保证「优化」这一步不产生持久化。
// 持久化仍走 promptOverrides.store.save（用户点保存时），origin 才能标成 'ai'。
//
// 错误分两类，便于 IPC 翻译成宿主信封（toErrorEnvelope 只认 ERROR_CODES）：
//   - 网关本身故障（连不上/超时/抛异常）→ 抛 AppError(PLUGIN_OPERATION_FAILED)，IPC 直传；
//   - 网关给的内容不合格（解析失败/超长/缺红线/锁定）→ 返回 {ok:false,error:{code:PROMPT_*}}，
//     这些 PROMPT_* 码与 promptRegistry 校验码同口径，由 IPC 层统一映射成宿主 VALIDATION_ERROR。

import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'

/**
 * 优化只需要 spec 的只读子集（与 ui/promptEditor 的 PromptSpecView 结构兼容、与主进程 specView 同形）。
 * 在 domain 内独立声明，避免 domain 反向依赖 ui 层。
 */
export interface OptimizePromptSpec {
  id: string
  title: string
  edit: 'none' | 'append' | 'full'
  requiredFragments: string[]
  maxChars: number
  lockedReason: string | null
}

/** 与 gatewayAdapter 收敛后的窄网关形状（非流式 chat） */
export interface OptimizeGateway {
  chat(input: {
    projectId?: string
    conversationKey?: string
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
    stream?: boolean
    signal?: AbortSignal
  }): Promise<{ text: string; model?: string | null }>
}

/** 优化结果的统一形状：成功带草稿，失败带可识别 code（不抛，便于 IPC 与 UI 分支） */
export type OptimizeResult =
  | { ok: true; draft: { text: string; model: string | null } }
  | { ok: false; error: { code: string; message: string; detail?: Record<string, unknown> } }

export interface OptimizeOptions {
  gateway: OptimizeGateway
  /** append 模式下被保留在前面的内置默认正文（红线整体复验用）；full 模式不用 */
  defaultBody?: string
  signal?: AbortSignal
  now?: () => number
}

/** 固定输出标记：要求模型把优化正文包在里面，便于从夹带的解释文字里精确抽取 */
export const OPTIMIZE_MARKER = 'optimized_prompt'

/** 长度上限系数：优化结果不得比原正文长 20% 以上（避免模型把提示词越改越臃肿） */
export const OPTIMIZE_MAX_RATIO = 1.2

/** 原正文长度 → 允许的优化结果最大长度（向上取整，至少 1） */
export function optimizeLengthLimit(originalBody: string): number {
  const base = String(originalBody ?? '').length
  return Math.max(1, Math.ceil(base * OPTIMIZE_MAX_RATIO))
}

export interface LengthCheck {
  ok: boolean
  error?: { code: 'PROMPT_OPTIMIZE_TOO_LONG'; message: string; detail: { current: number; max: number } }
}

/** 长度闸：优化正文超原长 1.2× 即拒绝 */
export function checkOptimizedLength(originalBody: string, optimized: string): LengthCheck {
  const max = optimizeLengthLimit(originalBody)
  const current = String(optimized ?? '').length
  if (current > max) {
    return {
      ok: false,
      error: {
        code: 'PROMPT_OPTIMIZE_TOO_LONG',
        message: `优化结果过长（${current} > 上限 ${max}，原文 ${String(originalBody ?? '').length} 字的 1.2 倍）`,
        detail: { current, max }
      }
    }
  }
  return { ok: true }
}

export interface FragmentCheck {
  ok: boolean
  error?: {
    code: 'PROMPT_REQUIRED_FRAGMENT_MISSING'
    message: string
    detail: { missing: string[] }
  }
}

/**
 * 红线复验（硬红线，模型无权删改）：
 *   - full：直接核对优化正文是否仍含全部 requiredFragments；
 *   - append：红线在被保留的默认段里，对「默认段 + 优化补充段」整体核对，与主进程落库口径一致。
 */
export function checkRequiredFragments(
  spec: Pick<OptimizePromptSpec, 'requiredFragments' | 'edit'>,
  optimized: string,
  modeOptions: { mode?: 'append' | 'full'; defaultBody?: string } = {}
): FragmentCheck {
  const mode = modeOptions.mode ?? (spec.edit === 'append' ? 'append' : 'full')
  const finalText = mode === 'append' ? `${modeOptions.defaultBody ?? ''}\n\n${optimized}` : String(optimized ?? '')
  const missing = spec.requiredFragments.filter((fragment) => !finalText.includes(fragment))
  if (missing.length) {
    return {
      ok: false,
      error: {
        code: 'PROMPT_REQUIRED_FRAGMENT_MISSING',
        message: `AI 优化结果丢失了必须保留的红线片段：${missing.join(' / ')}`,
        detail: { missing }
      }
    }
  }
  return { ok: true }
}

export interface BuiltMessages {
  conversationKey: string
  messages: Array<{ role: 'system' | 'user'; content: string }>
}

/**
 * 组装发给网关的两条消息。system 锁死输出协议（只给标记包裹的正文、不解释），
 * user 给原正文 + 必保红线 + 该 spec 的编辑语义（append 只优化补充段、full 可整段改写）。
 */
export function buildOptimizeMessages(
  spec: Pick<OptimizePromptSpec, 'id' | 'title' | 'edit' | 'requiredFragments' | 'maxChars'>,
  originalBody: string,
  options: { defaultBody?: string; now?: () => number } = {}
): BuiltMessages {
  const isAppend = spec.edit === 'append'
  const system = [
    '你是提示词工程专家。任务：在不改变该提示词核心职责与硬性约束的前提下，优化其表达，使其更清晰、更可执行。',
    `只输出优化后的正文，并用 <${OPTIMIZE_MARKER}> 与 </${OPTIMIZE_MARKER}> 包裹；`,
    '不要输出任何解释、前言、Markdown 代码块或额外文字。',
    `优化正文不得超过 ${spec.maxChars} 字，且必须原样保留用户列出的每一条「必须保留片段」。`
  ].join('\n')

  const lines: string[] = []
  if (isAppend) {
    lines.push('这是一条「仅可追加」提示词。下面【内置默认段】只读、不可修改，你只能优化【待优化的补充段】。')
    if (options.defaultBody) {
      lines.push(`【内置默认段（保留，勿改）】\n${options.defaultBody}`)
    }
    lines.push(`【待优化的补充段】\n${String(originalBody ?? '')}`)
  } else {
    lines.push('这是一条可整段改写的提示词，请在保留全部硬性约束的前提下重写得更清晰。')
    lines.push(`【待优化正文】\n${String(originalBody ?? '')}`)
  }
  if (spec.requiredFragments.length) {
    lines.push('【必须原样保留的片段，缺任何一条都会被拒收】')
    for (const fragment of spec.requiredFragments) lines.push(`- ${fragment}`)
  }
  const user = lines.join('\n\n')

  const stamp = typeof options.now === 'function' ? options.now() : Date.now()
  return {
    // 独立会话键：与 AI 顾问/资料分析的 sticky 历史隔离，避免优化指令串进业务会话
    conversationKey: `prompt-optimize-${spec.id}-${stamp}`,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]
  }
}

export type ParseResult =
  | { ok: true; text: string }
  | { ok: false; error: { code: 'PLUGIN_OPERATION_FAILED'; message: string } }

/** 从模型输出里抽取标记内正文；标记缺失或内容空白都判失败（绝不返回脏草稿） */
export function parseOptimizedOutput(raw: string): ParseResult {
  const text = String(raw ?? '')
  const open = `<${OPTIMIZE_MARKER}>`
  const close = `</${OPTIMIZE_MARKER}>`
  const start = text.indexOf(open)
  const end = text.indexOf(close)
  if (start === -1 || end === -1 || end <= start) {
    return {
      ok: false,
      error: { code: 'PLUGIN_OPERATION_FAILED', message: 'AI 输出缺少优化结果标记，无法采用' }
    }
  }
  const body = text.slice(start + open.length, end).trim()
  if (!body) {
    return {
      ok: false,
      error: { code: 'PLUGIN_OPERATION_FAILED', message: 'AI 优化结果为空，无法采用' }
    }
  }
  return { ok: true, text: body }
}

/**
 * 优化主流程（不持久化）：
 *   locked 直接拒 → 组装消息 → 调网关（故障抛 PLUGIN_OPERATION_FAILED）→ 解析 → 长度闸 → 红线闸。
 * 任一内容闸不过都返回 {ok:false,error}，由调用方提示用户，草稿不进编辑框。
 */
export async function optimizePrompt(
  spec: OptimizePromptSpec,
  originalBody: string,
  options: OptimizeOptions
): Promise<OptimizeResult> {
  if (spec.edit === 'none') {
    return {
      ok: false,
      error: {
        code: 'PROMPT_NOT_EDITABLE',
        message: spec.lockedReason ?? '该提示词已锁定，不可优化'
      }
    }
  }

  const built = buildOptimizeMessages(spec, originalBody, {
    defaultBody: options.defaultBody,
    now: options.now
  })

  let raw: { text: string; model?: string | null }
  try {
    raw = await options.gateway.chat({
      conversationKey: built.conversationKey,
      messages: built.messages,
      stream: false,
      signal: options.signal
    })
  } catch (e) {
    // 取消 vs 真网关故障必须在这里、包装之前判别——一旦包成 AppError，原始错误名会被固定成 'AppError'，
    // IPC 只看外部 signal.aborted 会把「取消瞬间恰好断线」的真故障误标成用户取消。这里原始错误还在：
    //   - 生产 gatewayClient 中止时抛 AppError(OPENCLAW_TIMEOUT, details.reason='aborted')；
    //   - 标准 fetch/AbortController 中止抛 name='AbortError'（DOMException 同名）；
    //   - 已中止的 signal 是兜底（部分网关直接 reject 一个不带特征的错误，但 signal 确已 abort）。
    // 已知并接受的边界：若网关完全不尊重 signal、abort 后仍**成功返回**合格草稿，这里不做 await 后二次
    // signal 检查，直接采用该草稿（产品口径：已有合格结果就不让用户白等；gatewayClient 正常会销毁 socket，
    // 走不到这条路）。该边界由 test/prompt-optimize.accept.mjs 的 O7 第 5 例显式记录，不是漏测。
    const aborted =
      (e as { details?: { reason?: unknown } })?.details?.reason === 'aborted' ||
      (e as Error)?.name === 'AbortError' ||
      options.signal?.aborted === true
    if (aborted) {
      // 统一宿主合法码，IPC 透传 reason='prompt-optimize-aborted' 供 UI 区分「已取消」与真故障
      throw new AppError(
        ERROR_CODES.PLUGIN_OPERATION_FAILED,
        'AI 优化已取消',
        { reason: 'prompt-optimize-aborted' }
      )
    }
    // 网关本身故障：抛宿主合法码，IPC 可直接转信封（与内容不合格区分开）
    throw new AppError(
      ERROR_CODES.PLUGIN_OPERATION_FAILED,
      `AI 优化请求失败：${(e as Error)?.message ?? e}`,
      { reason: 'prompt-optimize-gateway' }
    )
  }

  const parsed = parseOptimizedOutput(raw.text)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  // 长度基准与落库/红线口径一致：append 比「默认段+补充段」整体，full 比优化正文本身。
  // 否则很短的补充段会让 1.2× 上限误杀正常长度的优化结果。
  const lengthBaseline = spec.edit === 'append' ? `${options.defaultBody ?? ''}\n\n${originalBody}` : originalBody
  const lengthCheck = checkOptimizedLength(lengthBaseline, parsed.text)
  if (!lengthCheck.ok && lengthCheck.error) {
    return { ok: false, error: { code: lengthCheck.error.code, message: lengthCheck.error.message, detail: lengthCheck.error.detail } }
  }

  const fragmentCheck = checkRequiredFragments(spec, parsed.text, {
    mode: spec.edit === 'append' ? 'append' : 'full',
    defaultBody: options.defaultBody
  })
  if (!fragmentCheck.ok && fragmentCheck.error) {
    return { ok: false, error: { code: fragmentCheck.error.code, message: fragmentCheck.error.message, detail: fragmentCheck.error.detail } }
  }

  return { ok: true, draft: { text: parsed.text, model: raw.model ?? null } }
}
