// electron/main/agents/harnesses/workBuddyPaths.ts —— WorkBuddy 私有 CLI/凭据路径识别（纯路径判定）
//
// 为什么单独：OpenClaw 网关、CodeBuddy harness 与凭据路径解析都要用同一口径排除 WorkBuddy
// 桌面应用私有目录；口径分散在多处会出现「host 跳过、网关却命中」的漏网。只做路径词法与
// realpath 规范化，不读取任何文件内容。

import { realpathSync } from 'node:fs'

const WORKBUDDY_SEGMENT = /^\.?workbuddy(?:[ -]?ai)?(?:[-_.].*)?$/i

/** 路径的任一目录段/文件名段是 WorkBuddy 私有产物（含 WorkBuddy AI / WorkBuddyAI / .workbuddy） */
export function isWorkBuddyPrivatePath(value: string): boolean {
  const raw = String(value ?? '').trim()
  if (!raw) return false
  const candidates = [raw]
  try {
    candidates.push(realpathSync(raw))
  } catch {
    /* 路径不存在时只做词法判定 */
  }
  return candidates.some((candidate) =>
    candidate
      .split(/[\\/]+/)
      .filter(Boolean)
      .some((segment) => WORKBUDDY_SEGMENT.test(segment))
  )
}

export function commandBasename(command: string): string {
  return (String(command ?? '').trim().split(/[\\/]/).pop() ?? '')
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, '')
}

/** 只对 codebuddy/cbc/workbuddy 系命令做私有目录拒绝，避免误伤其它同目录 CLI */
export function isWorkBuddyPrivateCommandPath(command: string, path: string): boolean {
  const id = commandBasename(command)
  if (!['codebuddy', 'cbc', 'workbuddy', 'workbuddy-desktop'].includes(id)) return false
  return isWorkBuddyPrivatePath(path)
}
