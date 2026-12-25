// electron/main/agents/agentManagedEnv.ts —— 环境变量型 Agent 密钥的本机托管存储
//
// 为什么单独：TRAE/CodeBuddy/智谱/Gemini/Qwen 等 CLI 只认约定环境变量，没有统一可合并的配置文件。
// 向导把这些密钥明文保存在 <dataDir>/config/agent-connect/env.json（POSIX 权限 0600；Windows 依赖
// 用户目录 ACL），不写进 openclaw.json，也不进入诊断包；启动时注入 process.env，使宿主 harness 探针与
// buildOpenClawEnv 拉起的网关/ACP 子进程同源可见。返回值与日志永远只含变量名，不含值。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface ManagedAgentEnvStore {
  /** 环境变量名 → 值 */
  values: Record<string, string>
}

export function managedEnvStorePath(dataDir: string): string {
  return join(dataDir, 'config', 'agent-connect', 'env.json')
}

function parseManagedEnvStore(raw: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const values = (parsed as { values?: unknown }).values
    if (!values || typeof values !== 'object' || Array.isArray(values)) return null
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string') return null
      out[key] = value
    }
    return out
  } catch {
    return null
  }
}

/** 读取托管环境变量；文件缺失/损坏按空存储处理，避免阻断应用启动 */
export function loadManagedAgentEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  try {
    return parseManagedEnvStore(readFileSync(filePath, 'utf8')) ?? {}
  } catch {
    return {}
  }
}

/** 合并写入环境变量；空字符串表示删除该变量，其它值覆盖。返回非密钥的变更变量名 */
export function saveManagedAgentEnv(
  filePath: string,
  updates: Record<string, string>
): { path: string; changedEnvNames: string[] } {
  let current: Record<string, string> = {}
  if (existsSync(filePath)) {
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch {
      throw new Error('读取托管环境变量文件失败，已拒绝覆盖')
    }
    const parsed = parseManagedEnvStore(raw)
    if (!parsed) {
      // 损坏文件不能按空存储合并：否则保存一个新 Agent 的密钥会覆盖掉其它 Agent 的凭据
      throw new Error('托管环境变量文件损坏，已拒绝覆盖；请先备份并修复该文件')
    }
    current = parsed
  }
  const changedEnvNames: string[] = []
  for (const [rawKey, value] of Object.entries(updates)) {
    const key = rawKey.trim()
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`非法环境变量名：${key}`)
    if (typeof value !== 'string') continue
    if (!value.trim()) {
      if (key in current) {
        delete current[key]
        changedEnvNames.push(key)
      }
      continue
    }
    if (current[key] !== value) {
      current[key] = value
      changedEnvNames.push(key)
    }
  }
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.env-${process.pid}-${Date.now()}.tmp`)
  const payload: ManagedAgentEnvStore = { values: current }
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
  return { path: filePath, changedEnvNames }
}
