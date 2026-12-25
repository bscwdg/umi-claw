// electron/main/agents/acpChat.ts —— ACP 名册 Agent 的 Gateway `agent` 直连与 runtime 证据校验
//
// 为什么单独成模块：ACP 名册 Agent（agents.entries.<id>.runtime.type='acp'）不能走
// chat.ts 原来的 OpenAI 兼容流（model=`openclaw/<id>` 是内置模型路由，会让内置模型冒充
// ACP 回答）。OpenClaw 契约（docs/cli/agent.md、docs/tools/acp-agents/bindings.md、
// docs/gateway/permission-modes.md）：
//   - Gateway `agent` 方法按 agent 配置的 runtime 把该轮交给 ACP harness；
//   - 不能传显式 model（显式 --model 会把尚未成为 ACP 的新会话钉在内置 runtime）；
//   - read-only/guarded/workspace 权限或沙箱会话会被强制留在内置 runtime，新会话必须
//     permissionMode='full'（full 需 operator.admin；本机 shared token 具备完整 scope）；
//   - 会话是否真为 ACP 不能只看会话键（内置模型也可能被构造出形似键），必须核对会话行 acp meta。
//
// 本模块只做纯数据构造/校验与可注入的 runner 编排：真实 CLI 传输由 deps.call 注入，
// 验收用假 call 打行为，不连真网关。

import { AppError, ERROR_CODES } from '../services/errors'
import { normalizeAgentId } from '../services/agentIds'
import { asRecord, asString } from './parse'

/**
 * ACP harness 会话键判定（`agent:<id>:acp:<...>`）。
 * 两个形似前缀必须排除：
 *   - `acp-bridge:` 是 `openclaw acp` stdio 桥的普通模型会话，不是 ACP harness；
 *   - `acp:binding:` 是持久渠道绑定的内部键，不是一次 harness 对话会话。
 */
export function isAcpSessionKey(key: unknown): boolean {
  const value = asString(key)
  if (!value) return false
  const match = /^agent:([^:]+):(.+)$/.exec(value)
  if (!match) return false
  const rest = match[2]
  if (!rest.startsWith('acp:')) return false
  if (rest.startsWith('acp-bridge:')) return false
  if (rest.startsWith('acp:binding:')) return false
  return true
}

/**
 * 同一 ACP Agent 直接对话面板复用的稳定会话键：persistent harness 的多轮上下文绑定在
 * 稳定 ACP 会话上，不能每条消息换随机键（否则退化成无记忆单轮）。
 *
 * 可选 runtimeFingerprint：enroll 的 harness/cwd/mode 变化后，旧 ACP 会话仍 pin 在原
 * runtime/cwd（docs/cli/agent.md：已 ACP 会话保持 ACP，cwd 在创建时固定），因此让键随
 * 配置版本变化，配置变更后的下一轮自然落到新 ACP 会话；无指纹时用固定 umi-direct。
 */
export function buildDirectAcpSessionKey(agentId: string, runtimeFingerprint?: string): string {
  const id = normalizeAgentId(agentId) || agentId.trim().toLowerCase()
  if (!runtimeFingerprint) return `agent:${id}:acp:umi-direct`
  const suffix = runtimeFingerprint
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `agent:${id}:acp:umi-direct-${suffix || 'default'}`
}

/** 由影响 ACP 会话 runtime 绑定的字段（harness/cwd/mode）生成短指纹（纯函数，不引 node:crypto 便于打包） */
export function acpRuntimeFingerprint(runtime: {
  acpAgent?: string
  cwd?: string
  mode?: string
}): string {
  const raw = `${runtime.acpAgent ?? ''}|${runtime.mode ?? 'persistent'}|${runtime.cwd ?? ''}`
  let hash = 5381
  for (let i = 0; i < raw.length; i += 1) {
    hash = ((hash << 5) + hash + raw.charCodeAt(i)) >>> 0
  }
  return hash.toString(36)
}

export interface AcpRuntimeEvidence {
  /** 会话行带非空 acp meta（ACP harness 会话的权威证据） */
  isAcp: boolean
  backend?: string
  harnessAgent?: string
  mode?: string
  state?: string
}

/** 从 sessions.describe/list 会话行提取 ACP runtime 证据；无 acp meta 时 isAcp=false */
export function pickAcpRuntimeEvidence(sessionRow: unknown): AcpRuntimeEvidence {
  const row = asRecord(sessionRow)
  const acp = asRecord(row?.acp)
  if (!acp) return { isAcp: false }
  const backend = asString(acp.backend)
  const harnessAgent = asString(acp.agent)
  const mode = asString(acp.mode)
  const state = asString(acp.state)
  return {
    isAcp: true,
    ...(backend ? { backend } : {}),
    ...(harnessAgent ? { harnessAgent } : {}),
    ...(mode ? { mode } : {}),
    ...(state ? { state } : {})
  }
}

export interface VerifyAcpEvidenceOptions {
  /** 目标名册 Agent（会话 owner 必须是它） */
  expectedAgentId: string
  /** 期望的 ACP harness 名（runtime.acp.agent）；传入时会话 acp.agent 必须存在且一致 */
  expectedHarnessAgent?: string
}

export type VerifyAcpEvidenceResult =
  | { ok: true; evidence: AcpRuntimeEvidence }
  | { ok: false; reason: string }

function normalizeComparableId(value: string | undefined): string {
  if (!value) return ''
  return normalizeAgentId(value) || value.trim().toLowerCase()
}

/**
 * 防「内置模型冒充 ACP」的硬校验，以下条件同时满足才放行：
 * 1) 会话键是 ACP harness 键（agent:<id>:acp:<会话>，排除 bridge/binding）；
 * 2) 会话 owner(agentId，兼容 owner.id) 与目标一致；
 * 3) 会话行带非空 acp meta（只凭键不算数）；
 * 4) 若指定期望 harness，则 acp.agent 必须存在且精确一致（缺失也拒绝，不能静默放行）。
 */
export function verifyAcpRuntimeEvidence(
  sessionRow: unknown,
  options: VerifyAcpEvidenceOptions
): VerifyAcpEvidenceResult {
  const row = asRecord(sessionRow)
  const expectedAgentId = normalizeComparableId(options.expectedAgentId)
  const key = asString(row?.key)
  const owner = asRecord(row?.owner)
  const ownerActor = asRecord(owner?.actor)
  const agentId = normalizeComparableId(
    asString(row?.agentId) ?? asString(ownerActor?.id) ?? asString(owner?.id)
  )
  if (!key || !isAcpSessionKey(key)) {
    return { ok: false, reason: '会话键不是 ACP harness 会话（缺少 :acp: 段或为 bridge/binding 键）' }
  }
  if (!agentId || agentId !== expectedAgentId) {
    return { ok: false, reason: 'ACP 会话 owner 与目标 Agent 不一致' }
  }
  const evidence = pickAcpRuntimeEvidence(row)
  if (!evidence.isAcp) {
    return { ok: false, reason: '会话行缺少 acp runtime 元数据，无法确认由 ACP harness 执行' }
  }
  if (options.expectedHarnessAgent) {
    const expectedHarness = normalizeComparableId(options.expectedHarnessAgent)
    const actualHarness = normalizeComparableId(evidence.harnessAgent)
    // 缺失 acp.agent 同样拒绝：否则「有 acp meta 但不知道是哪个 harness」会被当成目标 harness。
    if (!actualHarness || actualHarness !== expectedHarness) {
      return { ok: false, reason: '会话 acp.agent 缺失或与配置的 ACP harness 不一致' }
    }
  }
  return { ok: true, evidence }
}

export interface BuildAgentTurnParamsInput {
  agentId: string
  text: string
  sessionKey: string
  idempotencyKey: string
  /** 仅用于测试/显式需要时的整体超时（秒）；默认不传，保持长任务无整体超时 */
  timeoutSeconds?: number
}

/**
 * 构造 Gateway `agent` 方法参数。刻意不含 model/provider/thinking 等可能钉住内置
 * runtime 的覆盖字段；这些 Agent 的模型由 agents.entries.<id>.runtime + harness 自身决定。
 */
export function buildAgentTurnParams(input: BuildAgentTurnParamsInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    message: input.text.trim(),
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    createSessionIfMissing: true,
    idempotencyKey: input.idempotencyKey
  }
  if (typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds > 0) {
    params.timeout = Math.floor(input.timeoutSeconds)
  }
  return params
}

export interface BuildSessionCreateParamsInput {
  agentId: string
  sessionKey: string
  cwd?: string
}

/**
 * 构造 sessions.create 参数。
 *
 * 注意（审查 P0-1）：随包 2026.12.18 的 SessionsCreateParamsSchema 是 closedObject，
 * 只有 permissionMode，**没有 sandboxMode**（sandboxMode 是 sessions.patch 的字段），
 * 传额外字段会被 INVALID_REQUEST 拒绝。全新本地会话默认不受沙箱限制，ACP harness 需要的
 * 「非沙箱 + Full access」由 permissionMode='full' 表达；网关侧 cwd 另有 workspace  containment。
 */
export function buildSessionCreateParams(input: BuildSessionCreateParamsInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    key: input.sessionKey,
    agentId: input.agentId,
    permissionMode: 'full'
  }
  if (input.cwd && input.cwd.trim()) params.cwd = input.cwd.trim()
  return params
}

/** 从 Gateway `agent` 最终响应提取助手文本（result.payloads[].text 拼接，兼容 result.text） */
export function parseAgentTurnResult(response: unknown): {
  text: string
  runId?: string
  sessionKey?: string
  status?: string
} {
  const root = asRecord(response)
  const status = asString(root?.status)
  const runId = asString(root?.runId)
  const sessionKey = asString(root?.sessionKey)
  const result = asRecord(root?.result)
  const payloads = Array.isArray(result?.payloads) ? result.payloads : []
  const parts: string[] = []
  for (const raw of payloads) {
    const payload = asRecord(raw)
    const text = asString(payload?.text)
    if (text) parts.push(text)
  }
  if (!parts.length) {
    const direct = asString(result?.text) ?? asString(root?.text)
    if (direct) parts.push(direct)
  }
  return {
    text: parts.join('\n').trim(),
    ...(runId ? { runId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(status ? { status } : {})
  }
}

export interface AcpTurnInput {
  agentId: string
  harnessAgent: string
  text: string
  cwd?: string
  /** 覆盖稳定会话键（测试用）；默认 agent:<id>:acp:umi-direct */
  sessionKey?: string
  /** 取消信号：chat 服务停止时 abort 底层 CLI/WS 调用 */
  signal?: AbortSignal
}

export interface AcpTurnResult {
  text: string
  runId?: string
  sessionKey: string
  verified: AcpRuntimeEvidence
}

export interface AcpGatewayCall {
  (method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>
}

export interface CreateAcpChatRunnerOptions {
  /** 真实传输：经 `openclaw gateway call` 调用方法（含 --expect-final/--timeout） */
  call: AcpGatewayCall
  /** 幂等键生成（测试可注入固定序列）；默认时间戳+随机 */
  newId?: () => string
  /** 轮次结束后回查 ACP meta 的重试次数与间隔（accepted→meta 落库有延迟） */
  verifyRetries?: number
  verifyRetryDelayMs?: number
}

function defaultNewId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * ACP 直连编排：sessions.create(full) → agent（无 model，expect-final 等终态）→
 * sessions.describe 回查（带短重试）硬校验。任何一步证据不足都抛错，绝不把内置模型
 * 的回答当作 ACP 回答返回。
 */
export function createAcpChatRunner(options: CreateAcpChatRunnerOptions) {
  const newId = options.newId ?? defaultNewId
  const verifyRetries = options.verifyRetries ?? 3
  const verifyRetryDelayMs = options.verifyRetryDelayMs ?? 400

  const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })

  async function describeWithRetry(sessionKey: string, agentId: string, signal?: AbortSignal): Promise<unknown> {
    let lastRow: unknown
    for (let attempt = 0; attempt <= verifyRetries; attempt += 1) {
      if (signal?.aborted) return lastRow
      let described: unknown
      try {
        described = await options.call(
          'sessions.describe',
          { key: sessionKey, agentId },
          signal ? { signal } : undefined
        )
      } catch {
        described = undefined
      }
      const record = asRecord(described)
      const row =
        record && (record.acp || record.key || record.agentId)
          ? described
          : (record?.session ?? described)
      if (row) {
        lastRow = row
        // acp meta 落库可能晚于 agent 终态：拿到 meta 立即返回，否则短重试。
        if (asRecord(row)?.acp) return row
      }
      if (attempt < verifyRetries) await abortableSleep(verifyRetryDelayMs, signal)
    }
    // describe 不支持/失败时用 sessions.list 精确找该键兜底（不再只取前 50 后盲找）
    try {
      const list = await options.call('sessions.list', { agentId, limit: 200 }, signal ? { signal } : undefined)
      const root = asRecord(list)
      const nestedList = asRecord(root?.list)
      const rows: unknown[] = Array.isArray(root?.sessions)
        ? (root.sessions as unknown[])
        : Array.isArray(nestedList?.sessions)
          ? (nestedList.sessions as unknown[])
          : []
      const found = rows.find((item) => asString(asRecord(item)?.key) === sessionKey)
      if (found) return found
    } catch {
      /* list 兜底失败落到 lastRow/undefined */
    }
    return lastRow
  }

  async function runTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
    const agentId = normalizeAgentId(input.agentId) || input.agentId.trim()
    const harnessAgent = input.harnessAgent.trim()
    const text = input.text.trim()
    if (!agentId || !harnessAgent) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ACP Agent 配置不完整')
    }
    if (!text) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '消息不能为空')

    const idem = newId()
    const sessionKey = input.sessionKey?.trim() || buildDirectAcpSessionKey(agentId)

    // 1) 建全新 full 权限会话；已存在则忽略（稳定键复用，多轮上下文在同一 ACP 会话）
    try {
      await options.call(
        'sessions.create',
        buildSessionCreateParams({ agentId, sessionKey, cwd: input.cwd }),
        input.signal ? { signal: input.signal } : undefined
      )
    } catch (error) {
      const message = (error as Error)?.message ?? ''
      if (!/exist|duplicate|already/i.test(message)) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `创建 ACP 会话失败：${message || '未知错误'}`)
      }
    }

    // 2) 调 Gateway agent 方法（不传 model；CLI 传输带 --expect-final 等终态）
    let response: unknown
    try {
      response = await options.call(
        'agent',
        buildAgentTurnParams({ agentId, text, sessionKey, idempotencyKey: `umi-acp-${idem}` }),
        input.signal ? { signal: input.signal } : undefined
      )
    } catch (error) {
      if (input.signal?.aborted) throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'ACP 对话已取消')
      throw new AppError(
        ERROR_CODES.PLUGIN_OPERATION_FAILED,
        `ACP Agent 对话失败：${(error as Error)?.message ?? '网关调用失败'}`
      )
    }

    const parsed = parseAgentTurnResult(response)
    if (parsed.status && parsed.status !== 'ok') {
      const root = asRecord(response)
      const errRecord = asRecord(root?.error)
      const message = asString(errRecord?.message) ?? parsed.status
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `ACP Agent 运行未成功：${message}`)
    }
    if (!parsed.text) {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'ACP Agent 未返回终态文本（可能仍在运行或被提前确认）')
    }

    // 3) 回查会话行，硬校验确为 ACP runtime（带 meta 落库重试）
    const row = await describeWithRetry(sessionKey, agentId, input.signal)
    const verification = verifyAcpRuntimeEvidence(row, {
      expectedAgentId: agentId,
      expectedHarnessAgent: harnessAgent
    })
    if (!verification.ok) {
      throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `会话未确认为 ACP runtime，已阻止返回：${verification.reason}`)
    }

    return {
      text: parsed.text,
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      sessionKey,
      verified: verification.evidence
    }
  }

  return { runTurn }
}

export type AcpChatRunner = ReturnType<typeof createAcpChatRunner>
