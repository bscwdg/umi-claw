// electron/main/agents/chat.ts —— Agent 直接对话（网关流式，按 agent 路由）
//
// 为什么不用 Workboard / 子代理当入口：Workboard dispatch 受沙箱限制，直接和 coordinator
// 对话才是启动团队/子代理的可靠方式。聊天走 Gateway 的 OpenAI 兼容流，模型固定
// `openclaw/<agentId>`，会话键按 agent 隔离；长任务默认给 10 分钟空闲预算，避免短超时。

import type { GatewayApi, GatewayStreamHandle } from '../services/gateway/types'
import { normalizeAgentId } from '../services/agentIds'
import { AppError, ERROR_CODES } from '../services/errors'
import { asRecord } from './parse'
import {
  acpRuntimeFingerprint,
  buildDirectAcpSessionKey,
  type AcpChatRunner
} from './acpChat'
import type { AgentRuntimeView, AgentsChatEvent, AgentsChatSendResultView } from './types'

const DEFAULT_MAX_INPUT_LENGTH = 8000
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000

export interface AgentsChatServiceOptions {
  gateway: Pick<GatewayApi, 'createChatStream'>
  logger?: (message: string) => void
  now?: () => number
  idleTimeoutMs?: number
  maxInputLength?: number
  /** 由专属页面托管的 Agent（如大肥鱼）：通用直接对话入口不允许绕过 */
  blockedAgents?: string[]
  /**
   * 解析目标 Agent 的配置 runtime（来自 roster 的 agents.entries.<id>.runtime）。
   * 返回 kind:'acp' 时该 Agent 走 acpRunner（Gateway `agent` 方法），不走 OpenAI 流。
   */
  resolveRuntime?: (agentId: string) => AgentRuntimeView | undefined | Promise<AgentRuntimeView | undefined>
  /** ACP 名册 Agent 的 Gateway `agent` 直连运行器（含 ACP runtime 防冒充校验） */
  acpRunner?: Pick<AcpChatRunner, 'runTurn'>
  /** 停止 ACP run 时的网关侧兜底：sessions.abort 终止已受理的 harness run（best-effort） */
  abortAcpSession?: (sessionKey: string) => Promise<boolean>
}

export interface AgentsChatService {
  send(input: unknown, emit: (event: AgentsChatEvent) => void): Promise<AgentsChatSendResultView>
  cancel(runId: string): boolean
}

interface ActiveAcpRun {
  abort: AbortController
  sessionKey: string
}

export function createAgentsChatService(options: AgentsChatServiceOptions): AgentsChatService {
  const active = new Map<string, GatewayStreamHandle>()
  const activeAcp = new Map<string, ActiveAcpRun>()
  const cancelled = new Set<string>()
  const blockedAgents = new Set<string>(
    (options.blockedAgents ?? [])
      .map((agentId) => normalizeAgentId(agentId))
      .filter((agentId): agentId is string => Boolean(agentId))
  )
  let seq = 0

  const safeEmit = (emit: (event: AgentsChatEvent) => void, event: AgentsChatEvent): void => {
    try {
      emit(event)
    } catch (error) {
      options.logger?.(
        `[agents-chat] 流事件推送失败: ${(error as Error)?.message ?? String(error)}`
      )
    }
  }

  const pump = async (
    runId: string,
    agentId: string,
    handle: GatewayStreamHandle,
    emit: (event: AgentsChatEvent) => void
  ): Promise<void> => {
    let full = ''
    // 先挂 catch：迭代器可能先抛出，此时不再有未处理的 result rejection
    const resultPromise = handle.result.catch(() => null)
    try {
      for await (const delta of handle.iterator) {
        if (cancelled.has(runId)) break
        const piece = typeof delta?.delta === 'string' ? delta.delta : ''
        if (!piece) continue
        full += piece
        safeEmit(emit, { runId, agentId, kind: 'chunk', text: piece })
      }
      const result = await resultPromise
      const aborted = cancelled.has(runId) || result?.aborted === true
      const finalText = full || (typeof result?.text === 'string' ? result.text : '')
      safeEmit(emit, {
        runId,
        agentId,
        kind: 'done',
        text: finalText,
        ...(aborted ? { aborted: true } : {})
      })
    } catch (error) {
      if (cancelled.has(runId)) {
        safeEmit(emit, { runId, agentId, kind: 'done', text: full, aborted: true })
      } else {
        safeEmit(emit, {
          runId,
          agentId,
          kind: 'error',
          error: (error as Error)?.message ?? String(error)
        })
      }
    } finally {
      active.delete(runId)
      cancelled.delete(runId)
    }
  }

  return {
    async send(input: unknown, emit: (event: AgentsChatEvent) => void): Promise<AgentsChatSendResultView> {
      const payload = asRecord(input)
      if (!payload) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参数不合法')
      const rawAgentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : ''
      const agentId = normalizeAgentId(rawAgentId)
      if (!agentId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      if (blockedAgents.has(agentId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该 Agent 请在专属页面聊天')
      }
      const text = typeof payload.text === 'string' ? payload.text.trim() : ''
      if (!text) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '消息不能为空')
      const maxLength = options.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH
      if (text.length > maxLength) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `消息过长（上限 ${maxLength} 字）`)
      }

      // ACP 名册 Agent：走 Gateway `agent` 方法（acpRunner 建 full 会话、不传 model、
      // 回查 acp meta 防内置模型冒充）。与普通流一致：后台执行、立即返回 runId，终态走
      // done/error 事件；ACP 一次性返回终态文本，不伪造逐字 chunk。
      const runtime = await options.resolveRuntime?.(agentId)
      if (runtime?.kind === 'acp') {
        if (!options.acpRunner) {
          throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, 'ACP 直连能力尚未接线')
        }
        const runId = `agents-chat-acp-${options.now?.() ?? Date.now()}-${(seq += 1)}`
        // 键随 harness/cwd/mode 指纹变化：ACP 配置变更后不复用 pin 旧 runtime 的会话。
        const conversationKey = buildDirectAcpSessionKey(
          agentId,
          acpRuntimeFingerprint({
            acpAgent: runtime.acpAgent ?? agentId,
            mode: runtime.mode,
            cwd: runtime.cwd
          })
        )
        const abort = new AbortController()
        activeAcp.set(runId, { abort, sessionKey: conversationKey })
        cancelled.delete(runId)
        void (async () => {
          try {
            const turn = await options.acpRunner!.runTurn({
              agentId,
              harnessAgent: runtime.acpAgent ?? agentId,
              text,
              sessionKey: conversationKey,
              ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
              signal: abort.signal
            })
            if (cancelled.has(runId) || abort.signal.aborted) {
              safeEmit(emit, { runId, agentId, kind: 'done', text: turn.text, aborted: true })
            } else {
              safeEmit(emit, { runId, agentId, kind: 'done', text: turn.text })
            }
          } catch (error) {
            if (cancelled.has(runId) || abort.signal.aborted) {
              safeEmit(emit, { runId, agentId, kind: 'done', text: '', aborted: true })
            } else {
              // 与普通流分支一致：错误只经事件下发，send 的 request/response 已 resolve。
              safeEmit(emit, {
                runId,
                agentId,
                kind: 'error',
                error: (error as Error)?.message ?? String(error)
              })
            }
          } finally {
            activeAcp.delete(runId)
            cancelled.delete(runId)
          }
        })()
        return { runId, agentId, conversationKey }
      }

      const conversationKey = `conv:agents:${agentId}:main`
      const runId = `agents-chat-${options.now?.() ?? Date.now()}-${(seq += 1)}`
      const handle = options.gateway.createChatStream({
        conversationKey,
        messages: [{ role: 'user', content: text }],
        stream: true,
        model: `openclaw/${agentId}`,
        // 长任务可能长时间没有新文本；空闲预算给足，不设置整体超时。
        idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
      })
      active.set(runId, handle)
      void pump(runId, agentId, handle, emit)
      return { runId, agentId, conversationKey }
    },

    cancel(runId: string): boolean {
      const acpRun = activeAcp.get(runId)
      if (acpRun) {
        cancelled.add(runId)
        try {
          acpRun.abort.abort()
        } catch {
          /* ignore */
        }
        // 杀等待进程不会停网关已受理的 run；best-effort 另发 sessions.abort（不 await，取消要立即返回）
        if (options.abortAcpSession) {
          void options.abortAcpSession(acpRun.sessionKey).catch(() => {
            /* 网关侧 abort 失败不阻断本地停止 */
          })
        }
        return true
      }
      const handle = active.get(runId)
      if (!handle) return false
      cancelled.add(runId)
      try {
        handle.cancel()
      } catch {
        /* ignore */
      }
      return true
    }
  }
}
