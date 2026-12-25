// electron/shared/agentsWorkflowLogs.ts —— 工作流任务日志的纯函数（按会话归档 / 去重 / 上限）
//
// 为什么放 shared：实时事件、历史回补和节点「最近活动」展示必须用同一套归并规则，
// 否则同一消息会被重复展示或按不同口径截断。这里只做纯数据变换，不 import Node/Electron/Vue。

export type WorkflowLogOrigin = 'live' | 'history'

export interface WorkflowLogMessageLike {
  key?: string
  agentId?: string
  role: string
  text: string
  at?: number
  messageId?: string
  messageSeq?: number
  /** 同一 transcript 记录的 sibling display row 组内序号（历史侧）；0/缺省与实时消息共享身份 */
  fragmentIndex?: number
  /** chat.history 的 commentary fallback 行：身份与实时/原消息分开 */
  streamFallback?: boolean
  fallbackId?: string
  fallbackIndex?: number
  /** 会话生命周期（重置/clear 后 sessionId/lifecycleRevision 变化，避免新消息被旧缓存当重复） */
  sessionId?: string
  lifecycleRevision?: string
}

export interface WorkflowLogEntry extends WorkflowLogMessageLike {
  /** 归桶用的会话键；空 key 归 unknown，避免无主日志串到别的会话 */
  sessionKey: string
  origin: WorkflowLogOrigin
}

export interface MergeWorkflowLogsOptions {
  origin?: WorkflowLogOrigin
  maxPerSession?: number
  maxTotal?: number
}

export const WORKFLOW_LOG_LIMIT_PER_SESSION = 200
export const WORKFLOW_LOG_LIMIT_TOTAL = 2000
export const WORKFLOW_LOG_UNKNOWN_SESSION = '__unknown__'

function normalizeLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback
}

export function workflowLogSessionKey(message: Pick<WorkflowLogMessageLike, 'key'>): string {
  const key = typeof message.key === 'string' ? message.key.trim() : ''
  return key || WORKFLOW_LOG_UNKNOWN_SESSION
}

function normalizeMessage(
  message: WorkflowLogMessageLike,
  origin: WorkflowLogOrigin
): WorkflowLogEntry | null {
  if (!message || typeof message !== 'object') return null
  const role =
    typeof message.role === 'string' && message.role.trim() ? message.role.trim() : 'message'
  const text = typeof message.text === 'string' ? message.text : ''
  const entry: WorkflowLogEntry = {
    sessionKey: workflowLogSessionKey(message),
    role,
    text,
    origin
  }
  if (typeof message.key === 'string' && message.key.trim()) entry.key = message.key.trim()
  if (typeof message.agentId === 'string' && message.agentId.trim()) entry.agentId = message.agentId
  if (typeof message.at === 'number' && Number.isFinite(message.at)) entry.at = message.at
  if (typeof message.messageId === 'string' && message.messageId) {
    entry.messageId = message.messageId
  }
  if (typeof message.messageSeq === 'number' && Number.isFinite(message.messageSeq)) {
    entry.messageSeq = message.messageSeq
  }
  if (
    typeof message.fragmentIndex === 'number' &&
    Number.isInteger(message.fragmentIndex) &&
    message.fragmentIndex >= 0
  ) {
    entry.fragmentIndex = message.fragmentIndex
  }
  if (message.streamFallback === true) entry.streamFallback = true
  if (typeof message.fallbackId === 'string' && message.fallbackId) {
    entry.fallbackId = message.fallbackId
  }
  if (
    typeof message.fallbackIndex === 'number' &&
    Number.isInteger(message.fallbackIndex) &&
    message.fallbackIndex >= 0
  ) {
    entry.fallbackIndex = message.fallbackIndex
  }
  if (typeof message.sessionId === 'string' && message.sessionId) {
    entry.sessionId = message.sessionId
  }
  if (typeof message.lifecycleRevision === 'string' && message.lifecycleRevision) {
    entry.lifecycleRevision = message.lifecycleRevision
  }
  return entry
}

/**
 * 只有稳定的消息身份（id 或 seq）才用于去重；都没有时宁可保留重复，也不误删合法消息。
 * 同一记录可投影出多条 display row：fragmentIndex>0 的 sibling 用独立身份保留，
 * 首条（0/缺省）与实时 session.message 共享身份，避免历史/实时重复；
 * commentary fallback 行用 streamFallback + fallbackId/index 独立身份，
 * 不与实时原消息（无 fragmentIndex）互相覆盖。
 */
function identityKeys(entry: WorkflowLogEntry): string[] {
  const keys: string[] = []
  const scope = [
    entry.sessionKey,
    entry.sessionId ?? '',
    entry.lifecycleRevision ?? ''
  ].join('\u0000')
  const fragment = entry.streamFallback
    ? `\u0000fallback\u0000${entry.fallbackId ?? ''}\u0000${entry.fallbackIndex ?? ''}`
    : typeof entry.fragmentIndex === 'number' && entry.fragmentIndex > 0
      ? `\u0000fragment\u0000${entry.fragmentIndex}`
      : ''
  if (entry.messageId) keys.push(`${scope}\u0000id\u0000${entry.messageId}${fragment}`)
  if (typeof entry.messageSeq === 'number' && Number.isFinite(entry.messageSeq)) {
    keys.push(`${scope}\u0000seq\u0000${entry.messageSeq}${fragment}`)
  }
  return keys
}

function trimWorkflowLogs(
  entries: WorkflowLogEntry[],
  maxPerSession: number,
  maxTotal: number
): WorkflowLogEntry[] {
  const keptFromEnd: WorkflowLogEntry[] = []
  const perSession = new Map<string, number>()
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const count = perSession.get(entry.sessionKey) ?? 0
    if (count >= maxPerSession) continue
    perSession.set(entry.sessionKey, count + 1)
    keptFromEnd.push(entry)
    if (keptFromEnd.length >= maxTotal) break
  }
  keptFromEnd.reverse()
  return keptFromEnd
}

/**
 * 合并实时/历史日志：
 * - 按 sessionKey 归桶；id 相同或 seq 相同视为同一消息（历史与实时不重复展示），
 *   同一记录的 sibling display row 靠 fragmentIndex 区分并全部保留
 * - 按时间稳定排序，处理并发事件与历史回补的先后错位
 * - 每会话保留最近 maxPerSession 条，全局保留最近 maxTotal 条
 */
export function mergeWorkflowLogs(
  existing: WorkflowLogEntry[],
  incoming: WorkflowLogMessageLike[],
  options: MergeWorkflowLogsOptions = {}
): WorkflowLogEntry[] {
  const origin = options.origin ?? 'live'
  const maxPerSession = normalizeLimit(
    options.maxPerSession,
    WORKFLOW_LOG_LIMIT_PER_SESSION
  )
  const maxTotal = normalizeLimit(options.maxTotal, WORKFLOW_LOG_LIMIT_TOTAL)
  const merged = Array.isArray(existing) ? [...existing] : []
  const byIdentity = new Map<string, WorkflowLogEntry>()
  for (const entry of merged) {
    for (const identity of identityKeys(entry)) byIdentity.set(identity, entry)
  }
  for (const message of Array.isArray(incoming) ? incoming : []) {
    const entry = normalizeMessage(message, origin)
    if (!entry) continue
    const identities = identityKeys(entry)
    if (identities.some((identity) => byIdentity.has(identity))) continue
    merged.push(entry)
    for (const identity of identities) byIdentity.set(identity, entry)
  }
  const sorted = merged
    .map((entry, index) => ({
      entry,
      index,
      at:
        typeof entry.at === 'number' && Number.isFinite(entry.at)
          ? entry.at
          : Number.MAX_SAFE_INTEGER
    }))
    .sort((left, right) => (left.at === right.at ? left.index - right.index : left.at - right.at))
    .map((item) => item.entry)
  return trimWorkflowLogs(sorted, maxPerSession, maxTotal)
}

export function filterWorkflowLogsBySession(
  entries: WorkflowLogEntry[],
  sessionKey: string
): WorkflowLogEntry[] {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry.sessionKey === sessionKey
  )
}

/** 某会话最近一条活动：日志列表已按时间稳定排序，直接取最后一条即可与列表末尾一致 */
export function latestWorkflowActivity(
  entries: WorkflowLogEntry[],
  sessionKey: string
): WorkflowLogEntry | null {
  const list = Array.isArray(entries) ? entries : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].sessionKey === sessionKey) return list[index]
  }
  return null
}

/** 节点上的「最近活动」预览：空白折叠、按码点截断 */
export function clipWorkflowLogText(text: string, maxChars = 80): string {
  const normalized = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return ''
  const limit = normalizeLimit(maxChars, 80)
  const chars = Array.from(normalized)
  if (chars.length <= limit) return normalized
  return `${chars.slice(0, limit).join('')}…`
}

/** 节点上的「最近活动」预览：空白折叠、按码点截断 */
export function workflowLogPreview(
  entry: WorkflowLogEntry | null | undefined,
  maxChars = 80
): string {
  if (!entry) return ''
  return clipWorkflowLogText(entry.text, maxChars)
}
