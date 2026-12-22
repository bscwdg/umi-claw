// electron/main/agents/chat.ts —— Agent 直接对话（网关流式，按 agent 路由）
//
// 为什么不用 Workboard / 子代理当入口：Workboard dispatch 受沙箱限制，直接和 coordinator
// 对话才是启动团队/子代理的可靠方式。聊天走 Gateway 的 OpenAI 兼容流，模型固定
// `openclaw/<agentId>`，会话键按 agent 隔离；长任务默认给 10 分钟空闲预算，避免短超时。

import type { GatewayApi, GatewayStreamHandle } from '../services/gateway/types'
import { normalizeAgentId } from '../services/agentIds'
import { AppError, ERROR_CODES } from '../services/errors'
import { asRecord } from './parse'
import type { AgentsChatEvent, AgentsChatSendResultView } from './types'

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
}

export interface AgentsChatService {
  send(input: unknown, emit: (event: AgentsChatEvent) => void): Promise<AgentsChatSendResultView>
  cancel(runId: string): boolean
}

export function createAgentsChatService(options: AgentsChatServiceOptions): AgentsChatService {
  const active = new Map<string, GatewayStreamHandle>()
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
