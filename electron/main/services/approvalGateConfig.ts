// electron/main/services/approvalGateConfig.ts —— 启用/停用审批闸门（写 openclaw.json）
//
// 为什么需要它：`umi-approval` 随包但默认关闭。用户在「运行日志 → 待审批」里确认后，
// 才把插件目录加进 `plugins.load.paths`、写 `plugins.entries["umi-approval"]`。
// 写盘走官方 `config patch`（schema 校验 + 串行队列），不直接改文件。
//
// 关键前提（对抗审查 P0）：必须先有常驻审批投递路由（services/approvalRoute）在线，
// 否则 OpenClaw 会 no-approval-route 立即拒绝。IPC 层在启用前检查 route.connected。
// 插件配置属于热重载，不需要重启网关。
//
// 边界：只改 plugins.load.paths / plugins.entries["umi-approval"]；插件目录必须存在；
// 读不到/解析不了现有 openclaw.json 时拒绝写（不猜、不覆盖）。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyOpenClawConfigPatch } from '../openClawConfigWriter'
import { openClawPaths } from '../openClawPaths'
import { approvalAuditPath } from './approvalAudit'

export const APPROVAL_PLUGIN_ID = 'umi-approval'
export const APPROVAL_PLUGIN_VERSION = 1

export interface ApprovalGateTarget {
  dataDir: string
  pluginDir: string
  auditPath: string
}

export interface ApprovalGatePatch {
  patch: Record<string, unknown>
  replacePaths: string[]
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as Record<string, unknown>
  } catch {
    return null
  }
}

/** 纯函数：生成 enable/disable 的 merge patch（不写盘，便于测试） */
export function buildApprovalGatePatch(
  current: Record<string, unknown> | null,
  target: ApprovalGateTarget,
  enabled: boolean
): ApprovalGatePatch {
  const plugins = (current?.plugins && typeof current.plugins === 'object' ? current.plugins : {}) as Record<string, unknown>
  const load = (plugins.load && typeof plugins.load === 'object' ? plugins.load : {}) as Record<string, unknown>
  const currentPaths = Array.isArray(load.paths) ? load.paths.filter((item): item is string => typeof item === 'string') : []
  const paths = [...new Set([...currentPaths, target.pluginDir])]
  const entries = (plugins.entries && typeof plugins.entries === 'object' ? plugins.entries : {}) as Record<string, unknown>
  const currentEntry = (entries[APPROVAL_PLUGIN_ID] && typeof entries[APPROVAL_PLUGIN_ID] === 'object'
    ? entries[APPROVAL_PLUGIN_ID]
    : {}) as Record<string, unknown>
  return {
    patch: {
      plugins: {
        load: { paths },
        entries: {
          [APPROVAL_PLUGIN_ID]: {
            ...currentEntry,
            enabled,
            // beta：四类动作都弹审批（用户显式开启）；后续可按 ADR 收窄
            config: {
              version: APPROVAL_PLUGIN_VERSION,
              auditPath: target.auditPath,
              policy: { fileWrite: true, fileDelete: true, message: false, config: false }
            }
          }
        }
      }
    },
    replacePaths: []
  }
}

export interface ApprovalGateApplyResult {
  ok: boolean
  message?: string
}

/** 读当前配置 → 生成 patch → 官方 config patch 写盘；插件热重载，不需重启 */
export async function applyApprovalGateConfig(target: ApprovalGateTarget, enabled: boolean): Promise<ApprovalGateApplyResult> {
  if (enabled && !existsSync(target.pluginDir)) {
    return { ok: false, message: `审批插件目录不存在：${target.pluginDir}` }
  }
  const configPath = openClawPaths.openClawConfig(target.dataDir)
  // 读与写在同一个官方串行队列内：并发写者（如群策略）不会因旧快照被覆盖。
  let readError = ''
  const result = await applyOpenClawConfigPatch(
    target.dataDir,
    () => {
      const current = readJson(configPath)
      if (!current) {
        readError = '读取 openclaw.json 失败（文件缺失或不是合法 JSON），拒绝覆盖'
        return {}
      }
      return buildApprovalGatePatch(current, target, enabled).patch
    },
    { replacePaths: [] }
  )
  if (readError) return { ok: false, message: readError }
  if (!result.ok) {
    if (result.kind === 'timeout') return { ok: false, message: '写入 openclaw.json 超时：结果未知，请重启网关后确认' }
    return { ok: false, message: `写入 openclaw.json 失败：${result.error ?? result.kind ?? '未知错误'}` }
  }
  return { ok: true }
}

export function approvalGateTarget(dataDir: string, resourcesRoot: string): ApprovalGateTarget {
  return {
    dataDir,
    pluginDir: join(resourcesRoot, 'openclaw-plugins', APPROVAL_PLUGIN_ID),
    // 审计路径与「删除全部数据」清理同源（services/approvalAudit），避免两处各拼一份
    auditPath: approvalAuditPath(dataDir)
  }
}