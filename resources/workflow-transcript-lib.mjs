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
const MAX_SESSION_CHANNELS = 200
// 任务结果只做“结论级”判断：ACP harness 常以 status=ok 正常结束，但结果文本可能明确说目标
// 没达成（例如 DSH 因工作区限制“文件未能创建”）。先剥离开头的告警行（如 Codex 诊断日志
// 告警），成功结论（检查通过/已修复）优先于叙述中引用的失败词，失败词只认首尾的结论区域。
const TASK_SUCCESS_RESULT_PATTERNS = [
  /(?:所有|全部)?检查(?:结论)?[：:]?\s*(?:\*\*)?(?:通过|正常|无误)/,
  /(?:审查|核对|验证|测试)(?:结论)?[：:]?\s*(?:\*\*)?(?:通过|正常|无误)/,
  /(?:已经|已|并)(?:修复|修正|解决|处理)/,
  /\btask (?:completed|finished) successfully\b/i,
  /\b(?:all )?checks? (?:passed|succeeded)\b/i
]
const TASK_EXPLICIT_FAILURE_PATTERNS = [
  /(?:任务|目标|检查|测试|验证|核对|审查)(?:结果)?[：:]?\s*(?:\*\*)?(?:没有?通过|没通过|未通过|不通过|失败|没达成|未达成|没完成|未完成)/,
  /(?:未通过|不通过|失败|没通过|没有通过)(?:了)?(?:检查|测试|验证|核对|审查)/,
  /(?:检查|审查|核对|验证|测试)(?:结论)?[：:]?\s*(?:\*\*)?(?:不通过|未通过|失败)/
]
const TASK_FAILURE_RESULT_PATTERNS = [
  /(?:文件|文档|报告|内容)(?:仍然)?(?:未能|没能|无法|没有|未)(?:成功)?(?:创建|写入|保存|生成)/,
  /(?:未能|没能|无法|未成功|不能|未)(?:成功)?(?:创建|写入|保存|生成)(?!任何)/,
  /(?:创建|写入|保存|生成)失败/,
  /未生成(?:报告|文件|内容)/,
  /(?:写入|创建|保存)被拒绝|拒绝(?:写入|创建)/,
  /\bpermission denied\b/i,
  /\bcannot write\b/i,
  /\bfailed to\s+(?:create|write|save|generate)\b/i,
  /\bunable to\s+(?:create|write|save|generate)\b/i,
  /\bcould not\s+(?:create|write|save|generate)\b/i,
  /\bcouldn'?t\s+(?:create|write|save|generate)\b/i,
  /\bcan'?t\s+(?:create|write|save|generate)\b/i,
  /\b(?:file|document|report)\s+(?:was\s+)?not\s+(?:created|written|saved|generated)\b/i
]
const WORKFLOW_FILE_EXTENSIONS =
  'md|markdown|mdx|txt|text|json|jsonl|jsonc|yaml|yml|csv|tsv|log|js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|py|sh|ps1|cmd|bat|html|htm|css|scss|sass|less|styl|pdf|docx?|xlsx?|pptx?|png|jpg|jpeg|gif|svg|zip|tar|gz|7z|ini|toml|xml|sql|db|env|lock'
const WORKFLOW_FILE_TOKEN_PATTERN = new RegExp(
  `[^\\s\`"'<>|，。；：、()（）【】\\[\\]{}]+\\.(?:${WORKFLOW_FILE_EXTENSIONS})`,
  'gi'
)
const WORKFLOW_BROAD_PATH_PATTERN =
  /(?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n`"'<>|*?，。；：、()（）【】]+?\.(?:md|markdown|mdx|txt|text|json|jsonl|jsonc|yaml|yml|csv|tsv|log|js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|py|sh|ps1|cmd|bat|html|htm|css|scss|sass|less|styl|pdf|docx?|xlsx?|pptx?|png|jpg|jpeg|gif|svg|zip|tar|gz|7z|ini|toml|xml|sql|db|env|lock)/gi
const WORKFLOW_FILE_NAME_PATTERN = new RegExp(`\\.(?:${WORKFLOW_FILE_EXTENSIONS})$`, 'i')
const TASK_RETRY_SIGNAL_PATTERN =
  /(?:重试|重新|再试|再次|上次|重来|再执行|retry|try again|last time)/i
const GENERIC_WORKFLOW_FILE_NAMES = new Set([
  'readme.md',
  'readme.txt',
  'license.md',
  'changelog.md',
  'contributing.md',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'index.js',
  'index.ts',
  'index.vue',
  'main.ts',
  'main.js'
])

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

function safeDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function channelKey(ref) {
  return `${ref.channel}\u0000${ref.accountId ?? ''}`
}

/**
 * 任务来源渠道：渠道入站消息把渠道放在 __openclaw.transport.channel，
 * webchat 等控制台消息放在 requesterOrigin.messageProvider。
 */
function readInboundChannel(message) {
  const openclaw = asRecord(message?.__openclaw)
  const transport = asRecord(openclaw.transport)
  const requesterOrigin = asRecord(openclaw.requesterOrigin)
  const channel = asString(transport.channel) || asString(requesterOrigin.messageProvider)
  if (!channel) return null
  const accountId =
    asString(requesterOrigin.accountId) || asString(requesterOrigin.account)
  return {
    channel: clipText(channel, 64),
    ...(accountId ? { accountId: clipText(accountId, 128) } : {})
  }
}

/**
 * 推送渠道：OpenClaw 的 outbound-delivery 记录写在 assistant 消息的 idempotencyKey。
 * 定时任务直推的 key 带渠道/账号/收件人；message-tool 推送的 key 只有工具 id，
 * 渠道由 readOutboundToolChannels 从 message 工具调用里补。
 */
function readOutboundChannel(message) {
  const idempotencyKey = asString(message?.idempotencyKey)
  if (!idempotencyKey.startsWith('outbound-delivery:cron-direct-delivery:')) return null
  const matched =
    /^outbound-delivery:cron-direct-delivery:v1:cron:[^:]+:[^:]+:([^:]+)(?::([^:]*))?/.exec(
      idempotencyKey
    )
  if (!matched) return null
  const channel = clipText(safeDecode(matched[1] || ''), 64)
  if (!channel) return null
  const accountId = clipText(safeDecode(matched[2] || ''), 128)
  return {
    channel,
    ...(accountId ? { accountId } : {})
  }
}

/** message 工具（或 dispatch_action id=message）的 send 调用带 channel/accountId ——
 *  message-tool 的 outbound-delivery key 不带渠道，目标渠道要从这里补。 */
function readOutboundToolChannels(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const channels = []
  for (const part of content) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue
    if (asString(part.type) !== 'toolCall') continue
    const name = asString(part.name)
    let args = asRecord(part.arguments)
    if (name === 'dispatch_action') {
      if (asString(args.id) !== 'message') continue
      args = asRecord(args.args)
    } else if (name !== 'message') {
      continue
    }
    const action = asString(args.action)
    if (action && action !== 'send') continue
    const channel = asString(args.channel)
    if (!channel) continue
    const accountId = asString(args.accountId)
    channels.push({
      channel: clipText(channel, 64),
      ...(accountId ? { accountId: clipText(accountId, 128) } : {})
    })
  }
  return channels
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
  const channels = { inbound: new Map(), outbound: new Map() }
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
    const inboundChannel = readInboundChannel(record.message)
    if (inboundChannel) {
      channels.inbound.set(channelKey(inboundChannel), inboundChannel)
    }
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
        ...(inboundChannel ? { sourceChannel: inboundChannel } : {}),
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

  for (const record of records) {
    if (!record.message) continue
    const outboundChannelsForRecord = []
    const outboundChannel = readOutboundChannel(record.message)
    if (outboundChannel) {
      outboundChannelsForRecord.push(outboundChannel)
    }
    for (const toolChannel of readOutboundToolChannels(record.message)) {
      outboundChannelsForRecord.push(toolChannel)
    }
    if (!outboundChannelsForRecord.length) continue
    let taskRecord = null
    const runId = runIdOfMessage(record.message)
    if (runId) taskRecord = runToTask.get(runId) || null
    if (!taskRecord) {
      const deliveryKey = asString(record.message.idempotencyKey)
      if (deliveryKey.startsWith('outbound-delivery:')) {
        const candidateId = deliveryKey
          .slice('outbound-delivery:'.length)
          .split(':')[0]
        taskRecord = taskRecordById.get(candidateId) || null
        if (!taskRecord) {
          const deliverySegments = deliveryKey.split(':').map(safeDecode)
          for (const [id, candidate] of taskRecordById) {
            if (id && deliverySegments.includes(id)) {
              taskRecord = candidate
              break
            }
          }
        }
      }
    }
    for (const outbound of outboundChannelsForRecord) {
      channels.outbound.set(channelKey(outbound), outbound)
      if (!taskRecord) continue
      const task = taskRecord.task
      const list = Array.isArray(task.outboundChannels)
        ? task.outboundChannels
        : (task.outboundChannels = [])
      if (!list.some((item) => channelKey(item) === channelKey(outbound))) {
        list.push({ ...outbound })
      }
    }
  }

  return {
    sessionKey,
    agentId,
    sessionId,
    tasks,
    channels: {
      inbound: [...channels.inbound.values()],
      outbound: [...channels.outbound.values()]
    }
  }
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
 * 运行状态 ≠ 任务结果：DSH 可能以 status=ok 正常结束，但结果文本明确说目标没达成
 * （例如“文件未能创建，因此没有写入字节数”）。这个判断用于节点上的“未达成”标记与重试分组。
 */
function latestPatternMatchIndex(text, patterns) {
  let latest = -1
  for (const pattern of patterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    const regex = new RegExp(pattern.source, flags)
    for (const match of text.matchAll(regex)) {
      if (match.index !== undefined) latest = Math.max(latest, match.index)
    }
  }
  return latest
}

function maskQuotedTaskText(text) {
  return asString(text).replace(/“[^”]*”|"[^"]*"|`[^`]*`/g, (match) => ' '.repeat(match.length))
}

function isTaskFailureReference(text, index, length) {
  const before = text.slice(Math.max(0, index - 40), index)
  const after = text.slice(index + length, index + length + 40)
  const hasVerbBefore = /(?:修复|解决|处理|分析|定位|找到|排查|确认|已完成)/.test(before)
  const hasVerbAfter = /(?:已经|已|并)(?:修复|解决|处理)/.test(after)
  const hasReference =
    /(?:问题|原因|根因|日志|报错|错误|分析|环境问题)/.test(after) ||
    /是[^。；\n]{0,12}问题/.test(after)
  return hasReference && (hasVerbBefore || hasVerbAfter)
}

function latestConclusiveFailureIndex(text, patterns) {
  let latest = -1
  for (const pattern of patterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    const regex = new RegExp(pattern.source, flags)
    for (const match of text.matchAll(regex)) {
      if (match.index === undefined) continue
      if (isTaskFailureReference(text, match.index, match[0].length)) continue
      latest = Math.max(latest, match.index)
    }
  }
  return latest
}

function classifyTaskOutcome(child) {
  const status = normalizeCompletionStatus(child.completionStatus)
  if (status !== 'done' && status !== 'unknown') return 'failed'
  const result = asString(child.resultPreview).trim()
  if (!result) return status === 'done' ? 'succeeded' : 'unknown'
  // 成功结论只看引号外的内容；失败结论看完整内容（JSON/代码块里的失败也是失败），
  // 但“已修复/已定位/分析 … 的问题/原因”里的失败词按引用而非本次结论处理。
  const successIndex = latestPatternMatchIndex(
    maskQuotedTaskText(result),
    TASK_SUCCESS_RESULT_PATTERNS
  )
  const readOnlyReview = /只读(?:检查|审查|核对|验证|测试)完成|处于只读模式/.test(result)
  const explicitFailureIndex = latestConclusiveFailureIndex(
    result,
    TASK_EXPLICIT_FAILURE_PATTERNS
  )
  const fileFailureIndex = readOnlyReview
    ? -1
    : latestConclusiveFailureIndex(result, TASK_FAILURE_RESULT_PATTERNS)
  const failureIndex = Math.max(explicitFailureIndex, fileFailureIndex)
  if (status === 'unknown') {
    // 没有明确运行结论时，文本本身不是“成功”证据；只接受明确的失败结论。
    return failureIndex >= 0 && (successIndex < 0 || failureIndex > successIndex)
      ? 'failed'
      : 'unknown'
  }
  if (failureIndex >= 0 && (successIndex < 0 || failureIndex > successIndex)) return 'failed'
  return 'succeeded'
}

function childHarnessKey(child) {
  return asString(child.harness) || asString(child.runtime)
}

function normalizeWorkflowTaskText(text) {
  return asString(text)
    .toLowerCase()
    .replace(/[\s，。；：、,.!?;:()（）【】\[\]{}“”‘’"']/g, '')
}

function workflowTaskTextSimilarity(left, right) {
  const a = asString(left).toLowerCase().replace(/\s+/g, '')
  const b = asString(right).toLowerCase().replace(/\s+/g, '')
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 3 || b.length < 3) return 0
  const grams = (text) => {
    const result = new Set()
    for (let index = 0; index + 2 < text.length; index += 1) {
      result.add(text.slice(index, index + 3))
    }
    return result
  }
  const leftGrams = grams(a)
  const rightGrams = grams(b)
  let overlap = 0
  for (const gram of leftGrams) if (rightGrams.has(gram)) overlap += 1
  return (2 * overlap) / (leftGrams.size + rightGrams.size)
}

function workflowFileName(token) {
  return asString(token).split(/[\\/]/).pop() || ''
}

function workflowPathHasDirectory(token) {
  const value = asString(token)
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value) || value.startsWith('\\\\')
}

function normalizeWorkflowPath(token) {
  return asString(token).trim().replace(/[\\/]+/g, '\\').toLowerCase()
}

function commonWorkflowSuffix(left, right) {
  let length = 0
  while (
    length < left.length &&
    length < right.length &&
    left[left.length - 1 - length] === right[right.length - 1 - length]
  ) {
    length += 1
  }
  return length > 0 ? left.slice(left.length - length) : ''
}

function workflowPathsMatch(left, right) {
  const leftName = workflowFileName(left).toLowerCase()
  const rightName = workflowFileName(right).toLowerCase()
  if (!leftName || !rightName) return false
  let namesMatch = leftName === rightName
  if (
    !namesMatch &&
    (!workflowPathHasDirectory(left) || !workflowPathHasDirectory(right))
  ) {
    // 中文任务文案可能紧贴文件名（“已写入最近天气.md”/“请检查最近天气.md”），
    // 两边都去掉全中文的多余前缀后若指向同一个带扩展名的文件名，则视为同一文件；
    // 多出来的前缀含 ASCII 时（data.md vs a.md）不匹配。
    const suffix = commonWorkflowSuffix(leftName, rightName)
    if (suffix && WORKFLOW_FILE_NAME_PATTERN.test(suffix)) {
      const leftPrefix = leftName.slice(0, leftName.length - suffix.length)
      const rightPrefix = rightName.slice(0, rightName.length - suffix.length)
      if (
        /^[\u3400-\u9fff]*$/.test(leftPrefix) &&
        /^[\u3400-\u9fff]*$/.test(rightPrefix)
      ) {
        namesMatch = true
      }
    }
  }
  if (!namesMatch) return false
  if (!workflowPathHasDirectory(left) || !workflowPathHasDirectory(right)) return true
  const leftPath = normalizeWorkflowPath(left)
  const rightPath = normalizeWorkflowPath(right)
  if (leftPath === rightPath) return true
  // 结果文本里未加引号的空格路径可能只抽出后半段；同 basename 且尾部包含时仍视为同一文件。
  return leftPath.includes(rightPath) || rightPath.includes(leftPath)
}

function extractWorkflowArtifacts(text) {
  const source = asString(text)
  const artifacts = new Map()
  const add = (token) => {
    const cleaned = asString(token)
      .trim()
      .replace(/^[\s`"'“”‘’（(【\[\]{}]+/, '')
      .replace(/[\s`"'“”‘’）)】\]}。，；：、,;:!?！？]+$/, '')
    if (!cleaned) return
    const name = workflowFileName(cleaned)
    if (!name || !WORKFLOW_FILE_NAME_PATTERN.test(name)) return
    const key = normalizeWorkflowPath(cleaned)
    if (!artifacts.has(key)) artifacts.set(key, cleaned)
  }
  for (const match of source.matchAll(/`([^`]+)`/g)) add(match[1])
  for (const match of source.matchAll(/[“"]([^”"]+)[”"]/g)) add(match[1])
  for (const match of source.matchAll(WORKFLOW_BROAD_PATH_PATTERN)) add(match[0])
  for (const match of source.matchAll(WORKFLOW_FILE_TOKEN_PATTERN)) add(match[0])
  return [...artifacts.values()]
}

function sharedWorkflowFile(leftText, rightText) {
  const left = extractWorkflowArtifacts(leftText)
  const right = extractWorkflowArtifacts(rightText)
  let genericMatch = null
  for (const leftArtifact of left) {
    for (const rightArtifact of right) {
      if (!workflowPathsMatch(leftArtifact, rightArtifact)) continue
      const name = workflowFileName(leftArtifact).toLowerCase()
      if (!GENERIC_WORKFLOW_FILE_NAMES.has(name)) return { name, generic: false }
      if (!genericMatch) genericMatch = { name, generic: true }
    }
  }
  return genericMatch
}

function isWorkflowRetryAttempt(previous, current) {
  if (!previous || previous.outcome !== 'failed') return false
  const previousHarness = childHarnessKey(previous)
  if (!previousHarness || previousHarness !== childHarnessKey(current)) return false
  const previousText = asString(previous.taskText)
  const currentText = asString(current.taskText)
  // 同 harness 的下一次派发不一定是重试：文本完全相同、带重试信号且措辞相近，
  // 或共享非通用文件名且措辞相近，才合并为同一逻辑步骤的尝试。
  if (!previousText || !currentText) return false
  if (normalizeWorkflowTaskText(previousText) === normalizeWorkflowTaskText(currentText)) {
    return true
  }
  const similarity = workflowTaskTextSimilarity(previousText, currentText)
  if (
    (TASK_RETRY_SIGNAL_PATTERN.test(previousText) || TASK_RETRY_SIGNAL_PATTERN.test(currentText)) &&
    similarity >= 0.25
  ) {
    return true
  }
  const shared = sharedWorkflowFile(previousText, currentText)
  return Boolean(shared && !shared.generic && similarity >= 0.5)
}

function matchWorkflowArtifact(sourceText, targetText) {
  const targetArtifacts = extractWorkflowArtifacts(targetText)
  if (!targetArtifacts.length) return ''
  for (const sourceArtifact of extractWorkflowArtifacts(sourceText)) {
    for (const targetArtifact of targetArtifacts) {
      if (workflowPathsMatch(sourceArtifact, targetArtifact)) return sourceArtifact
    }
  }
  return ''
}

/**
 * 同一任务里：上一步失败、下一步同 harness → 合成同一步的尝试 2/3…；
 * 只有上一步成功结果里的交付物路径被下一步提示引用时，才产生一条“任务接力”关系。
 */
function buildWorkflowHandoffs(children) {
  const groups = new Map()
  for (const child of children) {
    const list = groups.get(child.logicalStep)
    if (list) list.push(child)
    else groups.set(child.logicalStep, [child])
  }
  const steps = [...groups.keys()].sort((left, right) => left - right)
  const handoffs = []
  for (let index = 0; index < steps.length - 1; index += 1) {
    const fromGroup = groups.get(steps[index])
    const toGroup = groups.get(steps[index + 1])
    const source = [...fromGroup].reverse().find((child) => child.outcome === 'succeeded')
    const target =
      [...toGroup].reverse().find((child) => child.outcome === 'succeeded') || toGroup[0]
    if (!source || !target) continue
    const targetText = asString(target.taskText)
    const artifact = matchWorkflowArtifact(source.resultPreview, targetText)
    if (!artifact) continue
    handoffs.push({ fromKey: source.key, toKey: target.key, artifact })
  }
  return handoffs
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
  const sessionChannels = []
  const seenChannelKeys = new Set()
  const pushSessionChannel = (sessionKey, direction, ref) => {
    const key = asString(sessionKey)
    const channel = asString(ref?.channel)
    if (!key || !channel || sessionChannels.length >= MAX_SESSION_CHANNELS) return
    const accountId = asString(ref?.accountId)
    const dedupe = `${key}\u0000${direction}\u0000${channel}\u0000${accountId}`
    if (seenChannelKeys.has(dedupe)) return
    seenChannelKeys.add(dedupe)
    sessionChannels.push({
      sessionKey: key,
      channel: clipText(channel, 64),
      ...(accountId ? { accountId: clipText(accountId, 128) } : {}),
      direction
    })
  }
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (!entry) continue
    const entryChannels = asRecord(entry.channels)
    const entrySessionKey =
      asString(entry.sessionKey) || asString(entry.tasks?.[0]?.sessionKey)
    for (const direction of ['in', 'out']) {
      const list = direction === 'in' ? entryChannels.inbound : entryChannels.outbound
      if (!Array.isArray(list)) continue
      for (const ref of list) pushSessionChannel(entrySessionKey, direction, ref)
    }
    if (!Array.isArray(entry.tasks)) continue
    for (const task of entry.tasks) {
      const parent = liveByKey.get(task.sessionKey) || null
      const children = (Array.isArray(task.children) ? task.children : []).map((child) => ({
        ...child,
        parentKey: task.sessionKey,
        live: liveByKey.has(child.key),
        derived: !liveByKey.has(child.key),
        returned: child.returned === true,
        step: child.step,
        outcome: classifyTaskOutcome(child)
      }))
      let logicalStep = 0
      let previousChild = null
      for (const child of children) {
        const isRetry = isWorkflowRetryAttempt(previousChild, child)
        if (isRetry) {
          child.logicalStep = previousChild.logicalStep
          child.attempt = (previousChild.attempt || 1) + 1
        } else {
          logicalStep += 1
          child.logicalStep = logicalStep
          child.attempt = 1
        }
        previousChild = child
      }
      const attemptsByStep = new Map()
      for (const child of children) {
        attemptsByStep.set(child.logicalStep, (attemptsByStep.get(child.logicalStep) || 0) + 1)
      }
      for (const child of children) {
        child.attemptCount = attemptsByStep.get(child.logicalStep) || 1
      }
      const handoffs = buildWorkflowHandoffs(children)
      tasks.push({
        id: task.id,
        sessionKey: task.sessionKey,
        agentId: task.agentId || parent?.agentId || '',
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        text: task.text || '',
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        ...(task.sourceChannel ? { sourceChannel: task.sourceChannel } : {}),
        ...(Array.isArray(task.outboundChannels) && task.outboundChannels.length
          ? { outboundChannels: task.outboundChannels.slice(0, 8) }
          : {}),
        children,
        handoffs
      })
    }
  }
  tasks.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
  const keptTasks = []
  let sizeBudget = 0
  for (const task of tasks) {
    const children = task.children.slice(0, MAX_CHILDREN_PER_TASK)
    const keptChildKeys = new Set(children.map((child) => child.key))
    const handoffs = (Array.isArray(task.handoffs) ? task.handoffs : []).filter(
      (handoff) => keptChildKeys.has(handoff.fromKey) && keptChildKeys.has(handoff.toKey)
    )
    const estimated =
      task.text.length +
      300 +
      (task.sourceChannel?.channel.length ?? 0) +
      (task.sourceChannel?.accountId?.length ?? 0) +
      (task.outboundChannels ?? []).reduce(
        (sum, channel) =>
          sum + (channel.channel?.length ?? 0) + (channel.accountId?.length ?? 0) + 80,
        0
      ) +
      children.reduce(
        (sum, child) =>
          sum + (child.taskText?.length ?? 0) + (child.resultPreview?.length ?? 0) + 300,
        0
      ) +
      handoffs.reduce((sum, handoff) => sum + (handoff.artifact?.length ?? 0) + 200, 0)
    if (keptTasks.length > 0 && sizeBudget + estimated > MAX_TASK_GRAPH_CHARS) break
    if (keptTasks.length >= MAX_TASKS) break
    sizeBudget += estimated
    keptTasks.push({ ...task, children, handoffs })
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
  const derivedSessions = [...derivedByKey.values()].slice(0, MAX_DERIVED_SESSIONS)
  const availableKeys = new Set(liveByKey.keys())
  for (const session of derivedSessions) availableKeys.add(session.key)
  // derivedSessions 有上限；被截掉的节点在页面上不存在，不能再留下指向它们的接力线。
  const tasksWithVisibleHandoffs = keptTasks.map((task) => {
    const handoffs = task.handoffs.filter(
      (handoff) => availableKeys.has(handoff.fromKey) && availableKeys.has(handoff.toKey)
    )
    return handoffs.length === task.handoffs.length ? task : { ...task, handoffs }
  })
  // 渠道也会进 task-graph 载荷；沿用同一字符预算，避免 200 条渠道绕过 MAX_TASK_GRAPH_CHARS。
  const keptChannels = []
  let channelBudget = Math.max(0, MAX_TASK_GRAPH_CHARS - sizeBudget)
  // 与任务列表策略一致：预算再紧也至少保留第一条，允许预算最多超出这一条。
  for (const channel of sessionChannels) {
    const estimated =
      channel.sessionKey.length +
      channel.channel.length +
      (channel.accountId?.length ?? 0) +
      120
    if (keptChannels.length > 0 && channelBudget < estimated) break
    keptChannels.push(channel)
    channelBudget -= estimated
  }
  return { tasks: tasksWithVisibleHandoffs, derivedSessions, channels: keptChannels }
}
