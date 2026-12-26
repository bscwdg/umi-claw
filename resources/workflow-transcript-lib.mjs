// resources/workflow-transcript-lib.mjs —— 从 OpenClaw transcript / 归档重建工作流任务链的纯函数
//
// 为什么需要：ACP 子会话用 cleanup=delete 结束后，session_nodes 行和 acp_sessions 一起消失，
// sessions.subscribe 只剩父会话；父会话 transcript 里仍留着 sessions_spawn 的嵌套工具事件
// （details.result.childSessionKey/runId）和子会话 completion 消息。
// 这里只做纯解析/匹配/拼装，不碰 SQLite、WebSocket 或文件，route 子进程与 accept 共用。

const FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g
const MAX_TASK_TEXT = 1000
const MAX_CHILD_TEXT = 1000
const MAX_RESULT_TEXT = 1000
const MAX_TASKS = 30
const MAX_DERIVED_SESSIONS = 100
const MAX_CHILDREN_PER_TASK = 50
const MAX_TASK_GRAPH_CHARS = 200_000

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function clipText(value, max) {
  const text = String(value ?? '')
    .replace(FORBIDDEN, ' ')
    .replace(/\r\n?/g, '\n')
    .trim()
  const points = Array.from(text)
  if (points.length <= max) return text
  return `${points.slice(0, max).join('')}…`
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function readContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw) parts.push(raw)
      continue
    }
    const part = asRecord(raw)
    const text = asString(part.text) || asString(part.content)
    if (text) parts.push(text)
  }
  return parts.join('\n')
}

function parseEvent(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 任务起点：webchat/dashboard 的 external_user 用户消息，或渠道入站消息（真实数据里
 * channel-user 消息没有 provenance，但带 __openclaw.transport）。ACP 子会话收到的
 * spawn 任务消息同样没有 provenance，既没有 channel-user: 前缀也没有 transport，不能算任务。
 */
function isTaskStartMessage(message, sessionKey) {
  if (asString(message.role) !== 'user') return false
  const provenanceKind = asString(asRecord(message.provenance).kind)
  if (provenanceKind === 'external_user') return true
  if (asString(sessionKey).includes(':acp:')) return false
  const idempotencyKey = asString(message.idempotencyKey)
  if (idempotencyKey.startsWith('channel-user:')) return true
  if (provenanceKind) return false
  const openclaw = asRecord(message.__openclaw)
  if (Array.isArray(openclaw.subagentCompletions)) return false
  return Object.keys(asRecord(openclaw.transport)).length > 0
}

function initialRunIdOfTaskMessage(message) {
  const idempotencyKey = asString(message.idempotencyKey).trim()
  if (idempotencyKey.endsWith(':user')) return idempotencyKey.slice(0, -':user'.length)
  return asString(asRecord(message.__openclaw).runId)
}

function taskIdOf(message, eventId, index) {
  const idempotencyKey = asString(message.idempotencyKey).trim()
  if (idempotencyKey.endsWith(':user')) return idempotencyKey.slice(0, -':user'.length)
  if (idempotencyKey) return idempotencyKey
  const runId = asString(asRecord(message.__openclaw).runId)
  if (runId) return runId
  const messageId = asString(message.id)
  return messageId || eventId || `task-${index + 1}`
}

function runIdOfMessage(message) {
  return (
    asString(asRecord(message.__openclaw).runId) ||
    asString(asRecord(message.details).runId)
  )
}

function isContinuationRunId(runId) {
  const value = asString(runId)
  return value.startsWith('announce:') || value.includes(':requester-settle:')
}

function isFailureStatus(status) {
  const value = asString(status).trim().toLowerCase()
  return (
    value.startsWith('error') ||
    value === 'failed' ||
    value === 'fail' ||
    value === 'failure' ||
    value === 'timeout' ||
    value === 'killed' ||
    value === 'aborted' ||
    value === 'interrupted'
  )
}

function resolveCompletionStatus(outcome, blockStatus) {
  const out = asString(outcome).trim().toLowerCase()
  const block = asString(blockStatus).trim()
  if (block && isFailureStatus(block)) return block
  if (isFailureStatus(out)) return out
  if (block) return block
  if (out) return out
  return ''
}

function setCompletionStatus(spawn, status) {
  const next = clipText(status, 512)
  if (!next) return
  const existing = asString(spawn.completionStatus).trim()
  if (!existing) {
    spawn.completionStatus = next
    return
  }
  if (next.toLowerCase() === 'unknown') return
  if (existing.toLowerCase() === 'unknown') {
    spawn.completionStatus = next
    return
  }
  if (isFailureStatus(existing) && isFailureStatus(next)) {
    if (next.length > existing.length) spawn.completionStatus = next
    return
  }
  if (isFailureStatus(next) && !isFailureStatus(existing)) {
    spawn.completionStatus = next
  } else if (!isFailureStatus(existing) && !isFailureStatus(next)) {
    spawn.completionStatus = next
  }
}

function completionDetailText(taskChild) {
  const result = asString(taskChild?.resultPreview)
  const status = asString(taskChild?.completionStatus)
  if (!result && !status) return ''
  if (!result) return `子会话状态：${status}`
  if (status && isFailureStatus(status) && !result.includes(status)) {
    return `子会话状态：${status}\n${result}`
  }
  return result
}

/** sessions_spawn 的 accepted 结果可能在 result.details，也可能只在 content[].text JSON 里 */
function readSpawnResultMeta(result) {
  const direct = asRecord(result)
  if (asString(direct.childSessionKey)) return direct
  const details = asRecord(direct.details)
  if (asString(details.childSessionKey)) return details
  if (Array.isArray(direct.content)) {
    for (const raw of direct.content) {
      const part = asRecord(raw)
      const text = asString(part.text) || asString(part.content)
      if (!text) continue
      try {
        const parsed = asRecord(JSON.parse(text))
        if (asString(parsed.childSessionKey)) return parsed
      } catch {
        /* 非 JSON 片段忽略 */
      }
    }
  }
  return details
}

function parseSpawn(message, event) {
  const details = asRecord(message.details)
  if (asString(details.toolName) !== 'sessions_spawn') return null
  const input = asRecord(details.input)
  const result = readSpawnResultMeta(details.result)
  const childSessionKey = asString(result.childSessionKey)
  if (!childSessionKey.startsWith('agent:')) return null
  const runtime = asString(input.runtime)
  const harness = runtime === 'acp' ? asString(input.agentId) : ''
  const taskText =
    asString(input.task) || asString(input.taskName) || ''
  return {
    key: childSessionKey,
    parentKey: '',
    step: 0,
    taskText: clipText(taskText, MAX_CHILD_TEXT),
    runtime,
    ...(harness ? { harness } : {}),
    ...(asString(input.cleanup) ? { cleanup: asString(input.cleanup) } : {}),
    runId: asString(result.runId),
    parentRunId: asString(details.runId),
    ...(toMs(details.timestamp) !== undefined
      ? { spawnedAt: toMs(details.timestamp) }
      : toMs(details.startedAt) !== undefined
        ? { spawnedAt: toMs(details.startedAt) }
        : toMs(message.timestamp) !== undefined
          ? { spawnedAt: toMs(message.timestamp) }
          : toMs(event.timestamp) !== undefined
            ? { spawnedAt: toMs(event.timestamp) }
            : {}),
    returned: false
  }
}

/** 解析父会话里的子会话完成通知块（每个 Child task/status/Child result 一组） */
export function parseSubagentCompletionBlocks(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const blocks = []
  const pattern =
    /(?:^|\n)\s*(?:\d+\.\s*)?Child task:\s*\n+\s*<prompt-data>\s*\n([\s\S]*?)\n\s*<\/prompt-data>\s*\n+\s*status:\s*([^\n]+)\s*\n+\s*Child result:\s*\n+\s*<prompt-data>\s*\n([\s\S]*?)\n\s*<\/prompt-data>/g
  let match
  while ((match = pattern.exec(source))) {
    blocks.push({
      task: match[1].trim(),
      status: match[2].trim(),
      result: match[3].trim()
    })
  }
  if (blocks.length) return blocks
  const resultIndex = source.indexOf('Child result:')
  if (resultIndex < 0) return []
  const statusMatch = source.match(/\nstatus:\s*([^\n]+)/)
  const rest = source.slice(resultIndex + 'Child result:'.length)
  const promptMatch = rest.match(/<prompt-data>\s*\n?([\s\S]*?)\n?\s*<\/prompt-data>/)
  return [
    {
      task: '',
      status: statusMatch?.[1]?.trim() ?? '',
      result: (promptMatch?.[1] ?? rest).trim()
    }
  ]
}

function parseCompletion(message, event) {
  const openclaw = asRecord(message.__openclaw)
  const rawList = Array.isArray(openclaw.subagentCompletions)
    ? openclaw.subagentCompletions
    : []
  const completions = rawList
    .map((raw) => {
      const item = asRecord(raw)
      const runId = asString(item.runId)
      const sessionKey = asString(item.sessionKey)
      const outcome = asString(item.outcome).trim().toLowerCase()
      return runId || sessionKey
        ? { runId, sessionKey, ...(outcome ? { outcome } : {}) }
        : null
    })
    .filter(Boolean)
  if (!completions.length) return null
  const text = readContentText(message.content) || asString(message.text)
  const blocks = parseSubagentCompletionBlocks(text)
  const alreadyDelivered = []
  const deliveredLine =
    /Already delivered child results \(not repeated\):\s*([^\n]+)/.exec(text)
  if (deliveredLine) {
    for (const token of deliveredLine[1].split(/[,;\s]+/)) {
      const value = token.trim().replace(/[.,;]+$/, '')
      if (/^[A-Za-z0-9:_-]{8,}$/.test(value)) alreadyDelivered.push(value)
    }
  }
  const completedAt = toMs(message.timestamp) ?? toMs(event.timestamp)
  return {
    completions,
    blocks,
    alreadyDelivered,
    ...(completedAt !== undefined ? { completedAt } : {})
  }
}

/**
 * 把一个实时会话的 transcript events（chronological）解析成任务列表。
 * 任务边界：webchat/dashboard 的 external_user 消息，或渠道入站消息（没有 provenance
 * 但带 transport / channel-user: 前缀）。spawn 优先按 details.runId 找到产生它的任务，
 * 其次按 parentId 链找任务起点，最后才回退到最近的任务（排队消息交错时不能只看“最近”）。
 */
export function extractSessionTasks({ sessionKey, agentId, sessionId, events }) {
  const list = Array.isArray(events) ? events : []
  const records = []
  const recordsByEventId = new Map()
  const recordsByMessageId = new Map()
  for (let index = 0; index < list.length; index += 1) {
    const event = parseEvent(list[index])
    if (!event) continue
    const message = asRecord(event.message)
    const hasMessage = Object.keys(message).length > 0
    const record = {
      index,
      event,
      message: hasMessage ? message : null,
      eventId: asString(event.id),
      parentId: asString(event.parentId)
    }
    records.push(record)
    if (record.eventId) recordsByEventId.set(record.eventId, record)
    if (hasMessage) {
      const messageId = asString(message.id)
      if (messageId) recordsByMessageId.set(messageId, record)
    }
  }

  const tasks = []
  const taskRecordById = new Map()
  const taskRecordByStartEventId = new Map()
  const taskRecordByStartMessageId = new Map()
  const runToTask = new Map()
  const mapRun = (runId, taskRecord) => {
    if (!runId || !taskRecord || runToTask.has(runId)) return
    runToTask.set(runId, taskRecord)
  }
  for (const record of records) {
    if (record.event.type !== 'message' || !record.message) continue
    if (!isTaskStartMessage(record.message, sessionKey)) continue
    const id = taskIdOf(record.message, record.eventId, record.index)
    let taskRecord = taskRecordById.get(id)
    if (!taskRecord) {
      const task = {
        id,
        sessionKey,
        agentId,
        sessionId,
        text: clipText(
          readContentText(record.message.content) || asString(record.message.text),
          MAX_TASK_TEXT
        ),
        ...(toMs(record.message.timestamp) !== undefined
          ? { startedAt: toMs(record.message.timestamp) }
          : toMs(record.event.timestamp) !== undefined
            ? { startedAt: toMs(record.event.timestamp) }
            : {}),
        children: []
      }
      taskRecord = { task }
      tasks.push(task)
      taskRecordById.set(id, taskRecord)
    }
    const initialRunId = initialRunIdOfTaskMessage(record.message)
    if (initialRunId) mapRun(initialRunId, taskRecord)
    if (record.eventId) taskRecordByStartEventId.set(record.eventId, taskRecord)
    const messageId = asString(record.message.id)
    if (messageId) taskRecordByStartMessageId.set(messageId, taskRecord)
  }

  const findTaskByChain = (record) => {
    let current = record
    const seen = new Set()
    for (let depth = 0; current && depth < 1000; depth += 1) {
      if (current.eventId) {
        const byEvent = taskRecordByStartEventId.get(current.eventId)
        if (byEvent) return byEvent
      }
      if (current.message) {
        const messageId = asString(current.message.id)
        if (messageId) {
          const byMessage = taskRecordByStartMessageId.get(messageId)
          if (byMessage) return byMessage
        }
      }
      if (!current.parentId || seen.has(current.parentId)) break
      seen.add(current.parentId)
      current =
        recordsByEventId.get(current.parentId) ||
        recordsByMessageId.get(current.parentId) ||
        null
    }
    return null
  }

  // 运行级归属：assistant / nested-tool 事件带 runId，沿 parentId 链回溯到任务起点。
  // 这同时覆盖 channel 消息（没有 idempotencyKey runId）和 announce 续跑（包含子 runId）。
  for (const record of records) {
    if (record.event.type !== 'message' || !record.message) continue
    const runId = runIdOfMessage(record.message)
    if (!runId || runToTask.has(runId) || isContinuationRunId(runId)) continue
    const taskRecord = findTaskByChain(record)
    if (taskRecord) mapRun(runId, taskRecord)
  }

  const spawnByRun = new Map()
  const spawnBySession = new Map()
  const completions = []
  let currentTask = null
  const findTaskForParentRun = (parentRunId) => {
    if (!parentRunId) return null
    let matched = null
    for (const [childRunId, spawn] of spawnByRun) {
      if (!parentRunId.includes(childRunId)) continue
      const taskRecord = taskRecordById.get(spawn.taskId)
      if (!taskRecord) continue
      if (matched && matched !== taskRecord) return null
      matched = taskRecord
    }
    if (matched) return matched
    return runToTask.get(parentRunId) || null
  }
  for (const record of records) {
    if (record.event.type !== 'message' || !record.message) continue
    if (isTaskStartMessage(record.message, sessionKey)) {
      const id = taskIdOf(record.message, record.eventId, record.index)
      currentTask = taskRecordById.get(id) || currentTask
      continue
    }
    const spawn = parseSpawn(record.message, record.event)
    if (spawn) {
      const taskRecord =
        findTaskForParentRun(spawn.parentRunId) ||
        (isContinuationRunId(spawn.parentRunId) ? null : findTaskByChain(record)) ||
        currentTask
      if (taskRecord) {
        const task = taskRecord.task
        if (!task.children.some((child) => child.key === spawn.key)) {
          spawn.taskId = task.id
          spawn.step = task.children.length + 1
          spawn.parentKey = sessionKey
          task.children.push(spawn)
          if (spawn.runId) {
            mapRun(spawn.runId, taskRecord)
            if (!spawnByRun.has(spawn.runId)) spawnByRun.set(spawn.runId, spawn)
          }
          if (!spawnBySession.has(spawn.key)) spawnBySession.set(spawn.key, spawn)
        }
      }
      continue
    }
    const completion = parseCompletion(record.message, record.event)
    if (completion) completions.push(completion)
  }

  const findSpawn = (completion) =>
    (completion.runId && spawnByRun.get(completion.runId)) ||
    (completion.sessionKey && spawnBySession.get(completion.sessionKey)) ||
    null
  for (const batch of completions) {
    const completedAt = toMs(batch.completedAt)
    for (const completion of batch.completions) {
      const spawn = findSpawn(completion)
      if (!spawn) continue
      spawn.returned = true
      if (spawn.completedAt === undefined && completedAt !== undefined) {
        spawn.completedAt = completedAt
      }
    }
    let remaining = batch.completions
    if (
      batch.blocks.length &&
      batch.blocks.length !== batch.completions.length &&
      batch.alreadyDelivered.length
    ) {
      remaining = batch.completions.filter(
        (completion) => !batch.alreadyDelivered.includes(completion.runId)
      )
    }
    let pairs = []
    if (batch.blocks.length && batch.blocks.length === remaining.length) {
      pairs = remaining.map((completion, index) => ({
        completion,
        block: batch.blocks[index]
      }))
    } else if (batch.blocks.length === 1 && batch.completions.length === 1) {
      pairs = [{ completion: batch.completions[0], block: batch.blocks[0] }]
    }
    const paired = new Set(pairs.map((pair) => pair.completion))
    for (const pair of pairs) {
      const spawn = findSpawn(pair.completion)
      if (!spawn) continue
      const status = resolveCompletionStatus(pair.completion.outcome, pair.block.status)
      if (status) setCompletionStatus(spawn, status)
      const result = clipText(pair.block.result, MAX_RESULT_TEXT)
      if (result) spawn.resultPreview = result
    }
    for (const completion of batch.completions) {
      if (paired.has(completion)) continue
      const spawn = findSpawn(completion)
      if (!spawn) continue
      const status = resolveCompletionStatus(completion.outcome, '')
      if (status) setCompletionStatus(spawn, status)
    }
  }

  return { sessionKey, agentId, sessionId, tasks }
}

/** 归档 transcript JSONL（OpenClaw session_transcript_archives）→ 消息数组 */
export function parseArchiveJsonl(jsonl) {
  let sessionId = ''
  const messages = []
  for (const line of String(jsonl ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!event || typeof event !== 'object') continue
    if (event.type === 'session') {
      const id = asString(event.id)
      if (id) sessionId = id
      continue
    }
    if (event.type === 'message') {
      const message = asRecord(event.message)
      if (Object.keys(message).length) messages.push(message)
    }
  }
  return { sessionId, messages }
}

/**
 * 归档 + 父会话 completion 结果合并：真实删除子会话的归档有时只有 user 消息
 * （例如失败/无输出），这时至少要把 completion 里拿到的结果或状态补成 assistant 消息，
 * 否则点节点看历史只剩任务 prompt。无归档时也按 taskText / resultPreview 合成。
 */
export function mergeArchivedChildMessages({ archiveJsonl, taskChild }) {
  const parsed = parseArchiveJsonl(archiveJsonl)
  const messages = [...parsed.messages]
  const hasAssistant = messages.some((message) => asString(message.role) === 'assistant')
  const fallbackText = completionDetailText(taskChild)
  const hasUser = messages.some((message) => asString(message.role) === 'user')
  if (!hasAssistant && fallbackText) {
    if (!hasUser && asString(taskChild?.taskText)) {
      messages.push({
        role: 'user',
        content: taskChild.taskText,
        ...(taskChild.spawnedAt !== undefined ? { timestamp: taskChild.spawnedAt } : {})
      })
    }
    messages.push({
      role: 'assistant',
      content: fallbackText,
      ...(taskChild?.completedAt !== undefined ? { timestamp: taskChild.completedAt } : {})
    })
  } else if (!messages.length && asString(taskChild?.taskText)) {
    messages.push({
      role: 'user',
      content: taskChild.taskText,
      ...(taskChild?.spawnedAt !== undefined ? { timestamp: taskChild.spawnedAt } : {})
    })
  }
  return { sessionId: parsed.sessionId, messages }
}

function agentIdFromSessionKey(key) {
  const match = /^agent:([^:]+):/.exec(String(key ?? ''))
  return match?.[1] ?? ''
}

function normalizeCompletionStatus(status) {
  const value = asString(status).trim().toLowerCase()
  if (!value || value === 'unknown') return 'unknown'
  if (isFailureStatus(value)) {
    if (value.startsWith('timeout')) return 'timeout'
    if (value.startsWith('killed')) return 'killed'
    if (value.startsWith('aborted')) return 'aborted'
    if (value.startsWith('interrupted')) return 'interrupted'
    return 'error'
  }
  if (
    value === 'ok' ||
    value === 'done' ||
    value === 'completed' ||
    value === 'success' ||
    value === 'succeeded'
  ) {
    return 'done'
  }
  return 'unknown'
}

function makeDerivedSession(parent, child) {
  const agentId = agentIdFromSessionKey(child.key) || parent.agentId || 'unknown'
  const acp =
    child.runtime === 'acp' && child.harness ? { agent: child.harness } : undefined
  const at = child.completedAt ?? child.spawnedAt
  const status = normalizeCompletionStatus(child.completionStatus)
  const fallbackText =
    completionDetailText(child) || (status !== 'done' ? `子会话状态：${status}` : '')
  return {
    agentId,
    key: child.key,
    parentSessionKey: parent.key,
    spawnedBy: parent.key,
    spawnDepth: (Number(parent.spawnDepth) || 0) + 1,
    label: child.taskText || '未命名子任务',
    status,
    derived: true,
    hasActiveRun: false,
    ...(at !== undefined ? { updatedAt: at } : {}),
    ...(fallbackText
      ? {
          lastAssistantMessage: {
            text: fallbackText,
            ...(child.completedAt !== undefined ? { timestamp: child.completedAt } : {})
          }
        }
      : {}),
    ...(acp ? { acp } : {})
  }
}

/**
 * 把各会话的任务列表合并成页面要的 task-graph：
 * - tasks 按 startedAt 倒序（最近任务在前）；
 * - 已被 cleanup:delete 删掉行、但父 transcript 有 spawn 记录的子会话 → derivedSessions；
 * - 仍在直播快照里的子会话只标记 live，不重复生成行。
 */
export function buildWorkflowTaskGraph({ sessions, parsed }) {
  const liveByKey = new Map(
    (Array.isArray(sessions) ? sessions : [])
      .filter((session) => session && typeof session.key === 'string')
      .map((session) => [session.key, session])
  )
  const tasks = []
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (!entry || !Array.isArray(entry.tasks)) continue
    for (const task of entry.tasks) {
      const parent = liveByKey.get(task.sessionKey) || null
      const children = (Array.isArray(task.children) ? task.children : []).map((child) => ({
        ...child,
        parentKey: task.sessionKey,
        live: liveByKey.has(child.key),
        derived: !liveByKey.has(child.key),
        returned: child.returned === true,
        step: child.step
      }))
      tasks.push({
        id: task.id,
        sessionKey: task.sessionKey,
        agentId: task.agentId || parent?.agentId || '',
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        text: task.text || '',
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        children
      })
    }
  }
  tasks.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
  const keptTasks = []
  let sizeBudget = 0
  for (const task of tasks) {
    const children = task.children.slice(0, MAX_CHILDREN_PER_TASK)
    const estimated =
      task.text.length +
      300 +
      children.reduce(
        (sum, child) =>
          sum + (child.taskText?.length ?? 0) + (child.resultPreview?.length ?? 0) + 300,
        0
      )
    if (keptTasks.length > 0 && sizeBudget + estimated > MAX_TASK_GRAPH_CHARS) break
    if (keptTasks.length >= MAX_TASKS) break
    sizeBudget += estimated
    keptTasks.push({ ...task, children })
  }
  const derivedByKey = new Map()
  for (const task of keptTasks) {
    const parent = liveByKey.get(task.sessionKey)
    if (!parent) continue
    for (const child of task.children) {
      if (child.live || derivedByKey.has(child.key)) continue
      derivedByKey.set(child.key, makeDerivedSession(parent, child))
    }
  }
  return {
    tasks: keptTasks,
    derivedSessions: [...derivedByKey.values()].slice(0, MAX_DERIVED_SESSIONS)
  }
}
