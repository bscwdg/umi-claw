// electron/main/character/agentPatchRunner.ts —— 用官方 CLI 写 agent 条目（主进程用）
//
// `openclaw agents add` 在非交互环境会卡住（历史实测），改用
// `openclaw config patch --file <tmp>`：非交互、带 schema 校验、单次落盘。
// 失败只影响角色引导，不抛给宿主。

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOpenClawCliRunner } from '../services/openClawCli'
import type { CliRunResult, CliRunner, CliRunnerOptions } from '../services/openClawCli'
import { buildAgentPatch, CHARACTER_AGENT_ID } from './agentConfig'

export { createOpenClawCliRunner }
export type { CliRunResult, CliRunner, CliRunnerOptions }

export interface ApplyAgentPatchOptions {
  runner: CliRunner
  tmpDir: string
  agentId?: string
  workspace: string
}

/** 删除 agent 条目（uninstall/all 删除用）：官方 config patch 置 null */
export async function removeAgentEntry(options: {
  runner: CliRunner
  tmpDir: string
  agentId?: string
}): Promise<{ ok: boolean; error?: string }> {
  const agentId = options.agentId ?? CHARACTER_AGENT_ID
  const patchPath = join(options.tmpDir, `character-agent-remove-${agentId}.json5`)
  try {
    mkdirSync(options.tmpDir, { recursive: true })
    writeFileSync(
      patchPath,
      `${JSON.stringify({ agents: { entries: { [agentId]: null } } })}\n`,
      'utf8'
    )
    const result = await options.runner.run(['config', 'patch', '--file', patchPath])
    if (result.code !== 0) return { ok: false, error: `config patch 失败（exit ${result.code}）` }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) }
  } finally {
    try {
      rmSync(patchPath, { force: true })
    } catch {
      /* ignore */
    }
  }
}

export interface ApplyAgentPatchResult {
  ok: boolean
  error?: string
}

/** 写临时补丁 → `config patch --file` → 清理临时文件 */
export async function applyAgentPatch(
  options: ApplyAgentPatchOptions
): Promise<ApplyAgentPatchResult> {
  const agentId = options.agentId ?? CHARACTER_AGENT_ID
  const patchPath = join(options.tmpDir, `character-agent-${agentId}.json5`)
  try {
    mkdirSync(options.tmpDir, { recursive: true })
    writeFileSync(patchPath, `${JSON.stringify(buildAgentPatch(agentId, options.workspace))}\n`, 'utf8')
    const result = await options.runner.run(['config', 'patch', '--file', patchPath])
    if (result.code !== 0) {
      // 只回退出码，不把 CLI stderr 原样带进 UI/日志（可能含路径/凭据片段）
      return { ok: false, error: `config patch 失败（exit ${result.code}）` }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) }
  } finally {
    try {
      rmSync(patchPath, { force: true })
    } catch {
      /* ignore */
    }
  }
}
