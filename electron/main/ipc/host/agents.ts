// electron/main/ipc/host/agents.ts —— 多 Agent 管理与协作工作台宿主 IPC
//
// 只做参数校验 + 统一信封；CLI/配置读取在 electron/main/agents/service.ts。
// 不 import electron，可用 fake registrar 直接打行为。

import { AGENTS_CHAT_EVENTS, AGENTS_IPC } from '../../../shared/agentsIpc'
import { AppError, ERROR_CODES, toErrorEnvelope } from '../../services/errors'
import { isValidWorkboardCardId } from '../../agents/workboard'
import type { AgentsClient } from '../../agents/service'
import type { AgentsChatEvent } from '../../agents/types'
import type { AgentsChatService } from '../../agents/chat'
import type { WorkflowRoute } from '../../services/workflowRoute'
import { withTracedIpc, type HostIpcRegistrar } from './types'

export interface AgentsIpcDeps {
  client: AgentsClient
  chat?: AgentsChatService
  workflow?: WorkflowRoute
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data }
}

function fail(error: unknown): { ok: false; error: ReturnType<typeof toErrorEnvelope> } {
  return { ok: false, error: toErrorEnvelope(error) }
}

function sendChatEvent(event: unknown, chatEvent: AgentsChatEvent): void {
  const sender = (
    event as
      | { sender?: { isDestroyed?: () => boolean; send?: (channel: string, payload: unknown) => void } }
      | null
      | undefined
  )?.sender
  if (!sender || typeof sender.send !== 'function' || sender.isDestroyed?.()) return
  const channel =
    chatEvent.kind === 'chunk'
      ? AGENTS_CHAT_EVENTS.chunk
      : chatEvent.kind === 'done'
        ? AGENTS_CHAT_EVENTS.done
        : AGENTS_CHAT_EVENTS.error
  sender.send(channel, chatEvent)
}

export function registerAgentsIpc(ipc: HostIpcRegistrar, deps: AgentsIpcDeps): void {
  ipc = withTracedIpc(ipc)

  ipc.handle(AGENTS_IPC.rosterList, async () => {
    try {
      return ok(await deps.client.listRoster())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardStatus, async () => {
    try {
      return ok(await deps.client.getWorkboardStatus())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardList, async () => {
    try {
      return ok(await deps.client.listWorkboardCards())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardShow, async (_event, cardId: unknown) => {
    try {
      if (typeof cardId !== 'string' || !isValidWorkboardCardId(cardId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '任务 ID 不合法')
      }
      return ok(await deps.client.getWorkboardCard(cardId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.sessionsList, async () => {
    try {
      return ok(await deps.client.listSessions())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.collaborationSet, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.updateCollaboration(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpEnroll, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.enrollAcpAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.defaultSet, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.setDefaultAgent(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentUpdate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.updateAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createAgent(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.agentDelete, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.deleteAgent(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.teamCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createTeam(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.channelsGet, async (_event, agentId: unknown) => {
    try {
      return ok(await deps.client.getAgentChannels(agentId))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.channelsSet, async (_event, agentId: unknown, desired: unknown) => {
    try {
      return ok(await deps.client.setAgentChannels(agentId, desired))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardEnable, async () => {
    try {
      return ok(await deps.client.enableWorkboard())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workboardCreate, async (_event, payload: unknown) => {
    try {
      return ok(await deps.client.createWorkboardCard(payload))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.chatSend, async (event, payload: unknown) => {
    try {
      const chat = deps.chat
      if (!chat) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '直接对话能力尚未接线')
      return ok(await chat.send(payload, (chatEvent) => sendChatEvent(event, chatEvent)))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.chatCancel, async (_event, payload: unknown) => {
    try {
      const chat = deps.chat
      if (!chat) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '直接对话能力尚未接线')
      const runId =
        payload && typeof payload === 'object'
          ? (payload as { runId?: unknown }).runId
          : undefined
      if (typeof runId !== 'string' || !runId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 runId')
      }
      return ok({ cancelled: chat.cancel(runId.trim()) })
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpStatus, async () => {
    try {
      return ok(await deps.client.getAcpStatus())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpSetup, async () => {
    try {
      return ok(await deps.client.setupAcp())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpHarnessInit, async (_event, agentId: unknown) => {
    try {
      if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      return ok(await deps.client.initializeAcpHarness(agentId.trim()))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.acpInstall, async (_event, agentId: unknown) => {
    try {
      if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Agent ID 不合法')
      }
      return ok(await deps.client.installAcpAgent(agentId.trim()))
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStart, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      workflow.start()
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStop, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      workflow.stop()
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.workflowStatus, async () => {
    try {
      const workflow = deps.workflow
      if (!workflow) throw new AppError(ERROR_CODES.OPENCLAW_NOT_READY, '工作流观察尚未接线')
      return ok(workflow.status())
    } catch (error) {
      return fail(error)
    }
  })

  ipc.handle(AGENTS_IPC.sessionsAbort, async (_event, sessionKey: unknown) => {
    try {
      return ok(await deps.client.abortSession(sessionKey))
    } catch (error) {
      return fail(error)
    }
  })
}
