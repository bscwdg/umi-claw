// electron/main/services/agentIds.ts —— OpenClaw agent id 归一化（与网关同口径）
//
// 为什么需要单独一份：网关在归一化 agent id 后会用它拼模型名（`openclaw/<agentId>`）。
// 宿主如果用自己的「严」规则过滤（例如只允许小写字母开头），会把这些**合法**配置误判成
// 「没有可用 agent」，从而回落到通用名 `openclaw` —— 多 agent 配置下网关直接 400
// （实测：`Multiple agents are configured, but this operation has no explicit owner`）。
//
// 归一化规则按 openclaw 实测口径：trim → 小写 → 非 `[a-z0-9_-]` 一律替成 `-`
// → 去首尾 `-` → 截 64；归一化后为空 = 不可表示，调用方跳过。
// 纯函数，无 IO，便于验收直接打行为。

export const AGENT_ID_MAX_LENGTH = 64

/** 归一化一个 agent id；不可表示时返回 null */
export function normalizeAgentId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, AGENT_ID_MAX_LENGTH)
  return id || null
}

/** 归一化 + 去重（保持首次出现顺序） */
export function normalizeAgentIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const item of raw) {
    const id = normalizeAgentId(item)
    if (id) seen.add(id)
  }
  return [...seen]
}
