// src/views/pluginIndexUpdates.ts —— C4 签名索引 → 可更新列表
//
// 索引只读；这里只做「已装版本 vs 索引最新版」的纯比较，便于测试与 UI 复用。
// 版本按点分数字比较（第三方插件约定 1.2.3；非数字段按字符串兜底）。

export interface PluginIndexEntryLike {
  id: string
  version: string
  url: string
  sha256?: string
}

export interface PluginIndexUpdate {
  entry: PluginIndexEntryLike
  currentVersion: string | null
}

function parseVersion(value: string): { core: string[]; pre: string[] } {
  const raw = String(value ?? '').split('+')[0]
  const dash = raw.indexOf('-')
  return {
    core: (dash >= 0 ? raw.slice(0, dash) : raw).split('.'),
    pre: dash >= 0 ? raw.slice(dash + 1).split('.') : []
  }
}

export function comparePluginVersion(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const na = Number(va.core[i] ?? 0)
    const nb = Number(vb.core[i] ?? 0)
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na > nb ? 1 : -1
    } else {
      const sa = va.core[i] ?? ''
      const sb = vb.core[i] ?? ''
      if (sa !== sb) return sa > sb ? 1 : -1
    }
  }
  // semver：预发布版本低于同核心的正式版
  if (!va.pre.length && !vb.pre.length) return 0
  if (!va.pre.length) return 1
  if (!vb.pre.length) return -1
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const sa = va.pre[i]
    const sb = vb.pre[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = Number(sa)
    const nb = Number(sb)
    const aNum = Number.isFinite(na)
    const bNum = Number.isFinite(nb)
    if (aNum && bNum) {
      if (na !== nb) return na > nb ? 1 : -1
    } else if (aNum) {
      return -1
    } else if (bNum) {
      return 1
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1
    }
  }
  return 0
}

export function availableIndexUpdates(
  installed: Record<string, { version?: string }> | undefined,
  entries: PluginIndexEntryLike[]
): PluginIndexUpdate[] {
  const latest = new Map<string, PluginIndexEntryLike>()
  for (const entry of entries ?? []) {
    if (!entry?.id || !entry.version) continue
    const current = latest.get(entry.id)
    if (!current || comparePluginVersion(entry.version, current.version) > 0) latest.set(entry.id, entry)
  }
  const out: PluginIndexUpdate[] = []
  for (const [id, entry] of latest) {
    const currentVersion = installed?.[id]?.version ?? null
    if (!currentVersion || comparePluginVersion(entry.version, currentVersion) > 0) {
      out.push({ entry, currentVersion })
    }
  }
  return out.sort((a, b) => (a.entry.id < b.entry.id ? -1 : 1))
}
