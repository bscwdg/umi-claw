// electron/main/services/openclawService.ts —— 插件 ctx.services.openclaw 适配器（脱敏/会话隔离）

import { randomUUID } from 'node:crypto'
import type { OpenClawApi, OpenClawUsage } from '../kernel'
import { ERROR_CODES, errorCodeOf } from './errors'

/**
 * 第三方可见的就绪摘要（与 plugin-sdk `OpenClawStatusV1` 同形）。
 *
 * 为什么单独映射：宿主 getStatus 返回 GatewayStatusSnapshot，带 port/baseUrl，
 * lastError.details 里还可能带宿主路径/端口；这些都不该进第三方进程。
 */
export interface OpenClawStatusSummary {
  ready: boolean
  endpointsEnabled: boolean
  lastError?: { code: string; message: string }
}

/**
 * 第三方可见的网关错误文案：固定映射，**不拼原始 message**。
 * gatewayClient 的 message 会把 http://127.0.0.1:3213、内网 IP、UNC/盘符路径拼进去，
 * 任何「清洗原始串」的写法都容易漏（引号/等号/IPv6 变体），所以直接按 code 给安全文案。
 */
function safeOpenClawErrorMessage(code: string | null): string {
  switch (code) {
    case 'OPENCLAW_NOT_READY':
      return '网关未就绪'
    case 'OPENCLAW_AUTH_ERROR':
      return '网关鉴权失败'
    case 'OPENCLAW_TIMEOUT':
      return '网关超时'
    case 'VALIDATION_ERROR':
      return '参数不合法'
    default:
      return '网关异常'
  }
}

export interface OpenClawStreamHandle {
  iterator: AsyncIterable<unknown> & AsyncIterator<unknown>
  result: Promise<{
    text: string
    chunks: number
    aborted: boolean
    usage?: OpenClawUsage | null
    model?: string | null
  }>
  cancel: () => void
}

export type OpenClawStreamPoll =
  | { done: false; value: unknown; waiting?: boolean }
  | { done: true; result: { text: string; chunks: number; aborted: boolean } }

export interface OpenClawStreamingApi extends OpenClawApi {
  /** 第三方事件流 RPC：开流返回 token，后续由子进程 poll/cancel（不把 handle 过 JSON RPC） */
  startStream(input: Parameters<OpenClawApi['chat']>[0]): Promise<{ token: string }>
  pollStream(token: string, waitMs?: number): Promise<OpenClawStreamPoll>
  cancelStream(token: string): Promise<{ cancelled: boolean }>
}

interface StreamSession {
  pluginId: string
  iterator: AsyncIterator<unknown>
  result: Promise<{ text: string; chunks: number; aborted: boolean }>
  queue: unknown[]
  waiters: Array<() => void>
  done: boolean
  final: { text: string; chunks: number; aborted: boolean } | null
  error: unknown
  cancelled: boolean
  createdAt: number
  lastActiveAt: number
  cancel: () => void
}

/** 进程级流会话：adapter 每次 resolve 都会新建，状态不能挂在闭包里 */
const STREAM_SESSIONS = new Map<string, StreamSession>()
const STREAM_TTL_MS = 10 * 60 * 1000
/** 每插件并发流上限 / 全局上限：防恶意插件开大量 SSE 把宿主拖垮 */
const MAX_STREAMS_PER_PLUGIN = 4
const MAX_STREAMS_TOTAL = 64
const MAX_QUEUE_CHUNKS = 2000

/** 停用/卸载插件时主动取消它所有流（pluginRuntime 调用） */
export function cancelOpenClawStreams(pluginId: string): number {
  let cancelled = 0
  for (const [token, session] of STREAM_SESSIONS) {
    if (session.pluginId !== pluginId) continue
    session.cancelled = true
    try {
      session.cancel()
    } catch {
      /* 取消失败不影响停用 */
    }
    STREAM_SESSIONS.delete(token)
    cancelled++
  }
  return cancelled
}

function pruneStreamSessions(now = Date.now()): void {
  for (const [token, session] of STREAM_SESSIONS) {
    if (now - session.lastActiveAt > STREAM_TTL_MS) {
      STREAM_SESSIONS.delete(token)
      try {
        session.cancel()
      } catch {
        /* 过期清理不抛 */
      }
    }
  }
}


function startPump(session: StreamSession): void {
  const wake = (): void => {
    while (session.waiters.length) session.waiters.shift()!()
  }
  void (async () => {
    try {
      while (true) {
        const next = await session.iterator.next()
        if (next.done) break
        session.queue.push(next.value)
        if (session.queue.length > MAX_QUEUE_CHUNKS) {
          session.cancelled = true
          try {
            session.cancel()
          } catch {
            /* ignore */
          }
          break
        }
        wake()
      }
      const final = await session.result.catch((e) => {
        if (!session.cancelled) throw e
        return { text: '', chunks: 0, aborted: true }
      })
      session.final = session.cancelled ? { ...final, aborted: true } : final
    } catch (e) {
      if (session.cancelled) session.final = { text: '', chunks: 0, aborted: true }
      else session.error = e
    } finally {
      session.done = true
      wake()
    }
  })()
}

function toOpenClawStatusSummary(status: {
  ready?: unknown
  endpointsEnabled?: unknown
  lastError?: { code?: unknown; message?: unknown } | null
}): OpenClawStatusSummary {
  const summary: OpenClawStatusSummary = {
    ready: status.ready === true,
    endpointsEnabled: status.endpointsEnabled === true
  }
  if (status.lastError) {
    const code = String(status.lastError.code ?? 'OPENCLAW_NOT_READY')
    summary.lastError = { code, message: safeOpenClawErrorMessage(code) }
  }
  return summary
}

/**
 * OpenClaw 能力：包一层唯一的 GatewayClient（单例约束不变）。
 * 插件拿不到 token、拿不到网关进程控制权，只能「问状态 / 聊天 / 流式」。
 * isolated=true（第三方）时 status/ensureReady 只回公开摘要，官方 builtin 行为不变。
 *
 * 兼容两种注入形状（生产/测试都真实存在）：
 * - GatewayClient：有 getStatus / createChatStream（index.ts 的直接注入、单测）；
 * - OpenClawApi：只有 status / ensureReady / chat / stream（生产 pluginRuntime 会把
 *   index.ts 的 `openclaw: () => createOpenClawService(getWorkGatewayClient)` 再包一层，
 *   此时外层 getGateway() 拿到的就是这种形状；写死 getStatus/createChatStream 会 TypeError）。
 */
export function createOpenClawService(
  getGateway: () => any,
  pluginId = 'plugin',
  isolated = false
): OpenClawStreamingApi {
  // 第三方强制会话隔离：GatewayClient.resolveConversationUser 在无显式 conversationKey
  // 时会用 projectId 拼 conv:<projectId>:*（宿主/其它插件会话），所以 isolated 时必须
  // 剥掉 projectId，并保证键一定落在 conv:plugin:<id>:*（没有键也要合成 default，
  // 否则 inner 可能退回 projectId/默认解析）。
  const scope = <T extends { conversationKey?: string; projectId?: string }>(input: T): T => {
    if (!isolated) return input
    const { projectId: _drop, ...rest } = input
    const key = String(rest.conversationKey ?? '')
    const own = 'conv:plugin:' + pluginId + ':'
    const conversationKey = !key ? own + 'default' : key.startsWith(own) ? key : own + key.replace(/^conv:(plugin:[^:]+:)?/, '')
    return { ...rest, conversationKey } as T
  }
  // 官方（builtin）是宿主自己调的，保留全量；第三方只拿公开摘要。
  const summarize = (status: unknown): unknown => (isolated ? toOpenClawStatusSummary(status as never) : status)
  return {
    status: async () => {
      const gateway = getGateway()
      const status =
        typeof gateway.getStatus === 'function' ? await gateway.getStatus() : await gateway.status()
      return summarize(status) as never
    },
    async ensureReady() {
      // 双保险：bridge 已对第三方禁掉 ensureReady（会触发网关拉起并返回全量状态），
      // 这里仍脱敏一次，防止将来绕过 bridge 直接拿到 adapter 对象。
      const status = await getGateway().ensureReady()
      return summarize(status) as never
    },
    async chat(input) {
      try {
        // scope() 也放进 try：chat(undefined/null) 的 TypeError 也要变成固定安全文案，
        // 不能漏出原始异常口径。
        const scoped = { ...scope(input), stream: false }
        const res = await getGateway().chat(scoped)
        // 本轮只接官方内置插件；第三方 public 面 chat 不承诺 usage（避免和 isolated stream 不对称）。
        if (isolated) return { text: res.text, model: res.model }
        return { text: res.text, model: res.model, usage: res.usage ?? null }
      } catch (e) {
        if (!isolated) throw e
        // 第三方只拿 code + 固定安全文案：原始 message 可能含 URL/内网 IP/宿主路径。
        const code = errorCodeOf(e)
        const wrapped = new Error(safeOpenClawErrorMessage(code)) as Error & { code: string }
        wrapped.code = code ?? ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw wrapped
      }
    },
    stream(input) {
      if (isolated) {
        // 第三方走 startStream/pollStream/cancelStream（handle 不能过 JSON RPC）；
        // 直接调 stream 说明用错面，明确报错而不是静默丢流。
        const err = new Error('第三方插件请使用 openclaw.stream（事件流 RPC 已支持）') as Error & { code: string }
        err.code = ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw err
      }
      // builtin 保持原逻辑：GatewayClient 用 createChatStream，inner OpenClawApi 只有 stream。
      const gateway = getGateway()
      const scoped = { ...scope(input), stream: true }
      const handle =
        typeof gateway.createChatStream === 'function'
          ? gateway.createChatStream(scoped)
          : gateway.stream(scoped)
      return {
        iterator: handle.iterator,
        result: handle.result.then((r: { text: string; chunks?: number; aborted?: boolean; usage?: OpenClawUsage | null; model?: string | null }) => ({
          text: r.text,
          chunks: r.chunks ?? 0,
          aborted: r.aborted === true,
          usage: r.usage ?? null,
          model: r.model ?? null
        })),
        cancel: () => handle.cancel()
      }
    },
    async startStream(input) {
      if (!isolated) {
        const err = new Error('startStream/pollStream 只用于第三方事件流') as Error & { code: string }
        err.code = ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw err
      }
      pruneStreamSessions()
      let own = 0
      for (const session of STREAM_SESSIONS.values()) if (session.pluginId === pluginId) own++
      if (own >= MAX_STREAMS_PER_PLUGIN || STREAM_SESSIONS.size >= MAX_STREAMS_TOTAL) {
        const err = new Error('并发流数量超限，请先取消不用的流') as Error & { code: string }
        err.code = ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw err
      }
      const scoped = { ...scope(input), stream: true }
      const gateway = getGateway()
      const handle: OpenClawStreamHandle =
        typeof gateway.createChatStream === 'function' ? gateway.createChatStream(scoped) : gateway.stream(scoped)
      const token = randomUUID()
      const session: StreamSession = {
        pluginId,
        iterator: handle.iterator as AsyncIterator<unknown>,
        result: Promise.resolve(handle.result).then((r: { text?: unknown; chunks?: unknown; aborted?: unknown }) => ({
          text: String(r?.text ?? ''),
          chunks: Number(r?.chunks ?? 0),
          aborted: r?.aborted === true
        })),
        queue: [],
        waiters: [],
        done: false,
        final: null,
        error: null,
        cancelled: false,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        cancel: () => handle.cancel()
      }
      session.result.catch(() => undefined)
      STREAM_SESSIONS.set(token, session)
      startPump(session)
      return { token }
    },
    async pollStream(token, waitMs = 5000) {
      const session = STREAM_SESSIONS.get(token)
      if (!session || session.pluginId !== pluginId) {
        const err = new Error('流不存在或不属于该插件') as Error & { code: string }
        err.code = ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw err
      }
      session.lastActiveAt = Date.now()
      const safeError = (e: unknown): never => {
        if (!isolated) throw e
        const code = errorCodeOf(e)
        const wrapped = new Error(safeOpenClawErrorMessage(code)) as Error & { code: string }
        wrapped.code = code ?? ERROR_CODES.PLUGIN_OPERATION_FAILED
        throw wrapped
      }
      const take = (): OpenClawStreamPoll | undefined => {
        if (session.queue.length) return { done: false as const, value: session.queue.shift() }
        if (session.error) {
          STREAM_SESSIONS.delete(token)
          safeError(session.error)
        }
        if (session.done) {
          STREAM_SESSIONS.delete(token)
          return {
            done: true as const,
            result: session.final ?? { text: '', chunks: 0, aborted: session.cancelled }
          }
        }
        return undefined
      }
      const immediate = take()
      if (immediate !== undefined) return immediate as OpenClawStreamPoll
      const timeout = Math.max(0, Math.min(10_000, Number(waitMs) || 0))
      await new Promise<void>((resolve) => {
        let settled = false
        const wakeUp = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          const at = session.waiters.indexOf(wakeUp)
          if (at >= 0) session.waiters.splice(at, 1)
          resolve()
        }
        const timer = setTimeout(wakeUp, timeout)
        session.waiters.push(wakeUp)
      })
      const after = take()
      if (after !== undefined) return after as OpenClawStreamPoll
      return { done: false as const, value: undefined, waiting: true }
    },
    async cancelStream(token) {
      const session = STREAM_SESSIONS.get(token)
      if (!session || session.pluginId !== pluginId) return { cancelled: false }
      session.cancelled = true
      session.lastActiveAt = Date.now()
      try {
        session.cancel()
      } catch {
        /* 取消失败不影响调用方 */
      }
      return { cancelled: true }
    }
  }
}
