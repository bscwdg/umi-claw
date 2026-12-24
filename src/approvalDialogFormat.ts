// src/approvalDialogFormat.ts —— 审批请求 detail 参数的可读预览（纯函数）
//
// 为什么单独：acpx 把 ACP `session/request_permission` 的 `toolCall` 原对象 JSON.stringify 后放进 detail，
// 直接塞 `<pre>` 会给用户看一整坨紧凑 JSON。优先提取 `rawInput` 并把 `command`/`file_path` 等关键执行字段
// 排在最前、给更宽的字段预算；缺失时退回顶层短字段并跳过 `content`/`rawOutput` 大字段；非 JSON 原样展示。
// 总文本始终限长，并通过 *WithMeta 把「格式层发生截断」显式告知 UI（不能只在 route 层截断时才提示）。

const DEFAULT_MAX_CHARS = 3600
const NORMAL_FIELD_VALUE_CHARS = 600
const PRIORITY_FIELD_VALUE_CHARS = 2000
const PRIORITY_KEYS = ['command', 'cmd', 'script', 'file_path', 'filePath', 'path', 'cwd']

function isPriorityKey(key: string): boolean {
  return PRIORITY_KEYS.includes(key)
}

function clipText(value: string, max: number): { text: string; truncated: boolean } {
  const chars = Array.from(value)
  if (chars.length <= max) return { text: value, truncated: false }
  return { text: `${chars.slice(0, max).join('')}\n…（字段已截断）`, truncated: true }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function formatEntries(
  obj: Record<string, unknown>,
  skipKeys: Set<string>
): { lines: string[]; truncated: boolean } {
  // 关键执行字段（command/path 等）排最前，避免排在后面的危险命令被总长度截掉
  const keys = Object.keys(obj).sort((a, b) => {
    const pa = isPriorityKey(a) ? 0 : 1
    const pb = isPriorityKey(b) ? 0 : 1
    return pa - pb
  })
  const lines: string[] = []
  let truncated = false
  for (const key of keys) {
    if (skipKeys.has(key)) continue
    const value = obj[key]
    if (value === undefined) continue
    const budget = isPriorityKey(key) ? PRIORITY_FIELD_VALUE_CHARS : NORMAL_FIELD_VALUE_CHARS
    if (typeof value === 'string') {
      const clipped = clipText(value, budget)
      if (clipped.truncated) truncated = true
      lines.push(clipped.text.includes('\n') ? `${key}:\n${clipped.text}` : `${key}: ${clipped.text}`)
    } else if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      lines.push(`${key}: ${String(value)}`)
    } else {
      let serialized = ''
      try {
        serialized = JSON.stringify(value)
      } catch {
        serialized = '[不可序列化对象]'
      }
      const clipped = clipText(serialized, budget)
      if (clipped.truncated) truncated = true
      lines.push(`${key}: ${clipped.text}`)
    }
  }
  return { lines, truncated }
}

export function formatApprovalDetailWithMeta(
  detail: string | null | undefined,
  maxChars = DEFAULT_MAX_CHARS
): { text: string; truncated: boolean } {
  if (!detail || typeof detail !== 'string') return { text: '', truncated: false }
  const trimmed = detail.trim()
  if (!trimmed) return { text: '', truncated: false }
  const limit = Number.isFinite(maxChars) && maxChars > 40 ? Math.floor(maxChars) : DEFAULT_MAX_CHARS

  let formatted = ''
  let truncated = false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isPlainObject(parsed)) {
      const rawInput = parsed.rawInput
      const built = isPlainObject(rawInput) && Object.keys(rawInput).length > 0
        ? formatEntries(rawInput, new Set())
        : formatEntries(parsed, new Set(['content', 'rawOutput', 'locations']))
      truncated = built.truncated
      formatted = built.lines.length ? built.lines.join('\n\n') : trimmed
    } else {
      formatted = trimmed
    }
  } catch {
    formatted = trimmed
  }

  const clipped = clipText(formatted, limit)
  return {
    text: clipped.text,
    truncated: truncated || clipped.truncated
  }
}

export function formatApprovalDetail(detail: string | null | undefined, maxChars?: number): string {
  return formatApprovalDetailWithMeta(detail, maxChars).text
}
