// electron/main/kernel/capabilityConsistency.ts —— capabilities 与 inject 的一致性（A3a）
//
// 为什么要有：manifest 同时声明「需要的能力版本」和「要注入的服务」。两者长期可能漂移：
// - 声明 host.db.v1 却没 inject db → 插件以为能用 DB，实际 ctx.db 不存在；
// - inject 里写未知/内部服务 → 注册期才发现或运行期静默 undefined；
// 这里把映射集中一份，注册期/安装期共用；官方插件与第三方只在「是否允许内部服务」上不同。
//
// 能力分两类：
// - 服务能力：host.db.v1 → db、host.openclaw.v1 → openclaw …，必须 inject 对应服务；
// - 表面能力：host.ipc.v1（registerIpc）/host.jobs.v1（ctx.jobs）/host.ui.slot.v1（renderer 插槽），
//   不要求 inject 服务。

export const CAPABILITY_SERVICE_MAP: Record<string, string> = {
  'host.db.v1': 'db',
  'host.config.v1': 'config',
  'host.openclaw.v1': 'openclaw',
  'host.notifications.v1': 'notifications',
  'host.kv.v1': 'kv',
  'host.secrets.v1': 'secrets',
  'host.http.v1': 'http',
  'host.dialog.v1': 'dialog'
}

/** 不依赖注入服务的“表面能力”：IPC / jobs / UI 插槽由 ctx 直接提供或 renderer 侧使用 */
export const CAPABILITY_SURFACE = new Set(['host.ipc.v1', 'host.jobs.v1', 'host.ui.slot.v1'])

/** 第三方可注入的服务（与 manifest PUBLIC_SERVICE_NAMES 同一口径；内部能力永不对第三方开放） */
export const PUBLIC_INJECT = new Set([
  'host',
  'db',
  'openclaw',
  'notifications',
  'config',
  'kv',
  'secrets',
  'voice',
  'http',
  'dialog'
])
const INTERNAL_INJECT = new Set(['consent', 'abort', 'hostOps', 'legacyDb'])

export type CapabilityIssueKind = 'missing-inject' | 'inject-unknown' | 'inject-internal' | 'inject-not-allowed'

export interface CapabilityIssue {
  kind: CapabilityIssueKind
  detail: string
}

export interface CapabilityCheckOptions {
  /** 第三方（安装器）：inject 只允许公开服务，内部能力直接拒绝 */
  thirdParty?: boolean
  /**
   * 第三方运行期实际注入的服务 = manifest.permissions.services（不是 inject！）。
   * 传了它，服务能力就按“已授权服务”校验；inject 只做格式/allowlist 校验。
   */
  authorizedServices?: string[]
}

/**
 * 校验 capabilities ↔ inject 一致性。
 * - 服务能力必须在 inject 里出现；
 * - inject 必须是 host 或已登记的服务名（第三方还限制公开 allowlist）。
 * 返回空数组 = 一致。
 */
export function validateCapabilityConsistency(
  manifest: { capabilities?: string[]; inject?: string[]; id?: string },
  options: CapabilityCheckOptions = {}
): CapabilityIssue[] {
  const capabilities = manifest.capabilities ?? []
  const inject = manifest.inject ?? []
  const issues: CapabilityIssue[] = []
  const injected = new Set(inject)
  for (const capability of capabilities) {
    const service = CAPABILITY_SERVICE_MAP[capability]
    if (!service) continue
    if (options.thirdParty && options.authorizedServices !== undefined) {
      // 第三方运行期只看 permissions.services；inject 不是生效字段，不能拿它当授权依据
      if (!options.authorizedServices.includes(service)) {
        issues.push({
          kind: 'inject-not-allowed',
          detail: `${capability} 需要权限 services 含 ${service}（第三方运行期只注入 permissions.services）`
        })
      }
      continue
    }
    if (!injected.has(service)) {
      issues.push({
        kind: 'missing-inject',
        detail: `${capability} 需要 inject ${service}（否则 ctx.${service} 不存在）`
      })
    }
  }
  for (const name of inject) {
    if (name === 'host') continue
    if (INTERNAL_INJECT.has(name)) {
      if (options.thirdParty) {
        issues.push({ kind: 'inject-internal', detail: `inject ${name} 是宿主内部能力，不对第三方开放` })
      }
      continue
    }
    if (options.thirdParty) {
      if (!PUBLIC_INJECT.has(name)) {
        issues.push({ kind: 'inject-not-allowed', detail: `inject ${name} 不在第三方公开服务 allowlist` })
      }
      continue
    }
    // 官方：未知服务名由 registry 的 hostServices 校验兜底；这里不重复报
  }
  return issues
}
