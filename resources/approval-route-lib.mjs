// resources/approval-route-lib.mjs —— 审批 WS 路由的纯函数（可单测，不依赖 WebSocket）
//
// 为什么单独拆：approval-route.mjs 要跑在随包绿色 Node 里（Node 26 才有全局 WebSocket），
// 纯函数放这里，accept 用普通 Node import 就能测事件→条目的归一化，不必启动网关。

const FORBIDDEN = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g
const MAX_SUMMARY = 2000

export function clipText(value, max = 200) {
  const text = String(value ?? '')
    .replace(FORBIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const points = Array.from(text)
  if (points.length <= max) return { text, truncated: false }
  return { text: points.slice(0, max).join(''), truncated: true }
}

/** detail 详情：保留换行与制表符便于阅读命令/文件内容，去掉其它控制字符、零宽与双向控制字符 */
const MAX_DETAIL = 4000
const FORBIDDEN_EXCEPT_WS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad\ufeff]/g

function clipDetail(value, max = MAX_DETAIL) {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(FORBIDDEN_EXCEPT_WS, ' ')
    .trim()
  const points = Array.from(text)
  return { text: points.slice(0, max).join(''), truncated: points.length > max }
}

/** 事件/记录 → 统一审批条目；id 非法返回 null（防 UI/命令注入） */
export function normalizeApproval(raw, kindHint = 'plugin') {
  if (!raw || typeof raw !== 'object') return null
  const record = raw.request && typeof raw.request === 'object' ? raw.request : raw.approval && typeof raw.approval === 'object' ? raw.approval : raw
  const id = typeof raw.id === 'string' ? raw.id : typeof raw.approvalId === 'string' ? raw.approvalId : ''
  if (!/^[^-\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,511}$/.test(id)) return null
  const title = record.title ?? record.summary ?? record.presentation?.title ?? '(无标题)'
  const description = record.description ?? record.presentation?.description ?? ''
  const body = description ? `${title} — ${description}` : title
  const summary = clipText(body, MAX_SUMMARY)
  const kind = typeof raw.approvalKind === 'string' ? raw.approvalKind : typeof raw.kind === 'string' ? raw.kind : kindHint
  const createdAtMs = typeof raw.createdAtMs === 'number' ? raw.createdAtMs : typeof record.createdAtMs === 'number' ? record.createdAtMs : null
  const expiresAtMs = typeof raw.expiresAtMs === 'number' ? raw.expiresAtMs : typeof record.expiresAtMs === 'number' ? record.expiresAtMs : null
  const toolName = typeof record.toolName === 'string' ? clipText(record.toolName, 64).text : ''
  // 非字符串对象形式的 detail 也 JSON.stringify 兜底展示，不静默丢弃参数详情
  let rawDetail = ''
  if (typeof record.detail === 'string') rawDetail = record.detail
  else if (record.detail && typeof record.detail === 'object') {
    try {
      rawDetail = JSON.stringify(record.detail)
    } catch {
      rawDetail = ''
    }
  }
  const detail = rawDetail ? clipDetail(rawDetail) : null
  return {
    id,
    kind: clipText(kind, 32).text,
    summary: summary.text,
    summaryTruncated: summary.truncated,
    createdAtMs,
    expiresAtMs,
    agent: clipText(record.agentId ?? record.agent ?? '', 80).text,
    session: clipText(record.sessionKey ?? record.session ?? '', 120).text,
    severity: clipText(record.severity ?? 'warning', 16).text,
    ...(toolName ? { toolName } : {}),
    ...(detail ? { detail: detail.text, detailTruncated: detail.truncated } : {})
  }
}

/** 收到的 *.approval.requested 事件 → {kind, entry}；不认识的返回 null */
export function normalizeRequestedEvent(event) {
  if (!event || typeof event !== 'object') return null
  const name = typeof event.event === 'string' ? event.event : ''
  if (!name.endsWith('.approval.requested')) return null
  const kind = name.replace(/\.approval\.requested$/, '')
  const entry = normalizeApproval(event.payload, kind)
  return entry ? { kind, entry } : null
}

/** 收到的 *.approval.resolved 事件 → {kind, id, decision}；不认识的返回 null */
export function normalizeResolvedEvent(event) {
  if (!event || typeof event !== 'object') return null
  const name = typeof event.event === 'string' ? event.event : ''
  if (!name.endsWith('.approval.resolved')) return null
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
  const id = typeof payload.id === 'string' ? payload.id : ''
  if (!id) return null
  return {
    kind: name.replace(/\.approval\.resolved$/, ''),
    id,
    decision: clipText(payload.decision ?? '', 32).text
  }
}

/** 允许做 list 对账的审批 kind → 对应网关 list 方法；未知 kind 返回 null（绝不跨命名空间对账误删） */
export function listMethodForApprovalKind(kind) {
  const map = {
    plugin: 'plugin.approval.list',
    exec: 'exec.approval.list',
    'system-agent': 'openclaw.approval.list'
  }
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(map, kind) ? map[kind] : null
}

/** 严格提取 list 返回的数组；响应形状非预期（非数组且无 approvals 数组）返回 null（绝不当空表触发全量删除） */
export function extractListItemsStrict(payload) {
  if (Array.isArray(payload)) return payload
  if (payload && typeof payload === 'object' && Array.isArray(payload.approvals)) return payload.approvals
  return null
}

/** 解析 helper 的 stdin 控制行：{type:'resolve',id,decision} */
export function parseControlLine(line) {
  try {
    const payload = JSON.parse(String(line ?? ''))
    if (!payload || payload.type !== 'resolve') return null
    const id = String(payload.id ?? '').trim()
    const decision = String(payload.decision ?? '')
    if (!/^[^-\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,511}$/.test(id)) return null
    if (!['allow-once', 'deny'].includes(decision)) return null
    return { id, decision }
  } catch {
    return null
  }
}
