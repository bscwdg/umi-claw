// electron/main/services/approvalAudit.ts —— 审批审计文件的位置与「删除全部数据」清理策略
//
// 为什么单独：审计路径由宿主写进 umi-approval 插件配置（approvalGateConfig），
// 清理动作发生在角色「删除全部数据」链路；两处必须同源，否则路径一漂移就会把审计
// 残留在用户数据目录里（用户以为删干净了，实际还有安全决定记录）。
//
// 策略（与 PLAN P0-3 一致）：
//   - 「删除全部数据」（scope=all）→ 删除审计与它的轮转文件；
//   - values/memory 轻量删除、以及卸载但保留数据 → 保留审计（安全记录，不属于可清缓存）。
// 只负责"算路径"，删除动作复用 legacyGroupCleanup 的 removePathsCollectingFailures。

import { join } from 'node:path'

export const APPROVAL_AUDIT_FILENAME = 'approval-audit.jsonl'
/** guard.mjs 的审计轮转后缀（>1MB rename 成 .1），删除全部时一并清 */
export const APPROVAL_AUDIT_ROTATED_SUFFIX = '.1'

export function approvalAuditPath(dataDir: string): string {
  return join(dataDir, APPROVAL_AUDIT_FILENAME)
}

/**
 * 「删除全部数据」需要清理的审计路径；deleteAll=false 返回空数组（保留）。
 * 返回绝对路径，调用方逐个 rm（不存在视为已清理）。
 */
export function approvalAuditCleanupPaths(dataDir: string, deleteAll: boolean): string[] {
  if (!deleteAll) return []
  const base = approvalAuditPath(dataDir)
  return [base, `${base}${APPROVAL_AUDIT_ROTATED_SUFFIX}`]
}
