// electron/main/kernel/serviceAllowlist.ts —— 第三方公开服务 allowlist（单一真源）

/**
 * 第三方可申请/可注入的服务名。
 *
 * 为什么单独成文件：manifest 校验与 capabilities↔inject 一致性校验都要用它；
 * 之前 capabilityConsistency 手抄了一份，A3a 收口时漏掉 config 就会让两处口径漂移。
 * 注意：config 不在公开清单里——第三方 ctx.config 是宿主**无条件注入**的启动快照
 * （不受 permissions.services 门控），保存走宿主 plugin:config:set。
 */
export const PUBLIC_SERVICE_NAMES = [
  'db',
  'openclaw',
  'notifications',
  'kv',
  'secrets',
  'voice',
  'http',
  'dialog'
] as const
