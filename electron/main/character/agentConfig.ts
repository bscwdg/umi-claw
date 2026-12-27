// electron/main/character/agentConfig.ts —— OpenClaw agent 条目的读取与补丁构造
//
// 只经官方 CLI `config patch` 写 openclaw.json（单写入口，红线 1）；
// 本文件负责「构造补丁 / 读回校验 / 读 agent 目录」，不直接写配置。

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { normalizeAgentId } from '../services/agentIds'

export const CHARACTER_AGENT_ID = 'feiyu'
/** 聊天必须显式路由到 feiyu agent，否则人格/记忆全部空转（审查 P0-1） */
export const CHARACTER_AGENT_MODEL = `openclaw/${CHARACTER_AGENT_ID}`

export interface AgentPatchPayload {
  agents: {
    /** OpenClaw 2026.12 起多 agent roster 必须显式声明 ownership（否则整份配置被判非法） */
    ownership: 'explicit'
    entries: Record<
      string,
      {
        workspace: string
        /** 角色只需要少量技能：清空 allowlist（[] = 不加载任何 skill），显著压缩系统提示 */
        skills: string[]
        /** 关掉 openclaw 内置 memory 检索（角色走 Obsidian MCP；该工具在本机实测无应答且吃 prompt） */
        memory: { search: { enabled: boolean } }
      }
    >
  }
}

export function isValidAgentId(id: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(id)
}

export function buildAgentPatch(
  agentId: string,
  workspace: string
): AgentPatchPayload {
  if (!isValidAgentId(agentId)) throw new Error(`非法 agent id: ${agentId}`)
  if (!workspace) throw new Error('workspace 不能为空')
  return {
    agents: {
      ownership: 'explicit',
      entries: {
        [agentId]: {
          workspace,
          // 性能：19.6k prompt → 12.7k（实测），TTFT 6.8s → 5.3s
          skills: [],
          memory: { search: { enabled: false } }
        }
      }
    }
  }
}

/**
 * OpenClaw 2026.12 的 roster 可用性（不写、不改）：存在 legacy default 标记、或多 agent
 * 但缺 ownership='explicit'，当前配置都会被 schema 判非法。bootstrap 的严格判据要把它算作
 * 未就绪，否则 feiyu 条目已存在时会被跳过自愈，留下永远过不了网关校验的配置。
 */
export function getAgentRosterConfigError(configPath: string): string | null {
  try {
    const parsed = JSON.parse(stripBom(readFileSync(configPath, 'utf8'))) as {
      agents?: { ownership?: unknown; entries?: unknown }
    }
    const agents = parsed?.agents
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return null
    if (Array.isArray((agents as Record<string, unknown>).list)) {
      return '当前配置含旧版 agents.list，需先运行 openclaw doctor --fix 迁移'
    }
    const entries = agents?.entries
    const ownerExplicit = agents.ownership === 'explicit'
    // 无 ownership 时，缺失/空 entries 是 OpenClaw 2026.12 的合法隐式 main 形态；
    // ownership='explicit' 却缺 entries 才是 schema 非法。
    if (entries === undefined || entries === null) {
      return ownerExplicit
        ? '当前配置声明 agents.ownership="explicit" 但缺少 agents.entries，需先运行 openclaw doctor --fix 迁移'
        : null
    }
    if (typeof entries !== 'object' || Array.isArray(entries)) {
      return '当前配置的 agents.entries 不合法，需先运行 openclaw doctor --fix 迁移'
    }
    const values = Object.values(entries)
    if (!values.length) {
      return ownerExplicit
        ? '当前配置声明 agents.ownership="explicit" 但 agents.entries 为空，需先运行 openclaw doctor --fix 迁移'
        : null
    }
    if (
      values.some(
        (entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)
      )
    ) {
      return '当前配置的 agents.entries 含非法条目，需先运行 openclaw doctor --fix 迁移'
    }
    const hasLegacyDefault = values.some(
      (entry) => typeof (entry as Record<string, unknown>).default === 'boolean'
    )
    if (hasLegacyDefault) {
      return '当前配置含旧版 agents.entries.<id>.default 标记，需先运行 openclaw doctor --fix 迁移'
    }
    if (values.length > 1 && agents.ownership !== 'explicit') {
      return '当前配置存在多 agent 但缺少 agents.ownership="explicit"，需先运行 openclaw doctor --fix 迁移'
    }
    return null
  } catch {
    // 读不出/无法解析的配置交给后续 CLI 自己报错；这里不把它误报成 roster 规则问题
    return null
  }
}

export function isAgentRosterConfigValid(configPath: string): boolean {
  return getAgentRosterConfigError(configPath) === null
}

export interface AgentEntryReadResult {
  exists: boolean
  workspace?: string
  error?: string
}

/** 读 openclaw.json 判断 agent 条目是否存在（不写、不改） */
export function readAgentEntry(configPath: string, agentId: string): AgentEntryReadResult {
  try {
    const raw = readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(stripBom(raw)) as {
      agents?: { entries?: Record<string, { workspace?: string }> }
    }
    const entry = parsed?.agents?.entries?.[agentId]
    if (!entry) return { exists: false }
    return {
      exists: true,
      workspace: typeof entry.workspace === 'string' ? entry.workspace : undefined
    }
  } catch (error) {
    return { exists: false, error: (error as Error)?.message ?? String(error) }
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 严格判定「配置里的 agent workspace 就是本次引导要用的那个」。
 *
 * 为什么严格：宽松判据（相等 || endsWith('/feiyu') || endsWith('/workspace-feiyu')）在用户按
 * Setup 指引把 data 目录迁移/复制到新盘后会误命中——旧绝对路径后缀相同，于是 bootstrap 跳过
 * CLI 补丁、不再自愈；网关读旧 workspace、宿主写新 workspace，人格/记忆静默分叉。
 *
 * 为什么相对路径一律 false：resolve() 会把相对路径按宿主进程 cwd 解析，结果不可预期，可能把
 * 「配置里根本没写绝对路径」误判成就绪；宁可 false 多跑一次 CLI 把配置改对（补丁写绝对路径）。
 *
 * 为什么 win32 才转小写：Windows 文件系统大小写不敏感，CLI 可能规范化盘符/目录大小写；
 * Linux/macOS 区分大小写，转小写会把两个不同目录误判为同一个。
 */
export function isAgentWorkspaceStrict(
  entryWorkspace: string | undefined,
  expectedWorkspace: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!entryWorkspace || !expectedWorkspace) return false
  // 相对路径不猜：resolve 依赖 cwd，宁可判不一致让引导跑一次 CLI
  if (!isAbsolute(entryWorkspace) || !isAbsolute(expectedWorkspace)) return false
  const normalize = (p: string): string => {
    const slashed = resolve(p).replace(/\\/g, '/')
    // 去尾斜杠；根目录保留 '/'，避免归一成空串后互相误等
    return slashed.replace(/\/+$/, '') || '/'
  }
  const actual = normalize(entryWorkspace)
  const expected = normalize(expectedWorkspace)
  return platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
}

export interface AgentDirectory {
  /** 配置里声明的 agent id（已按网关口径归一化、去重；跳过非对象 entry） */
  agentIds: string[]
  /** 系统默认 agent（归一化后），没配为 null */
  systemAgentId: string | null
}

/** mtime+size 缓存：modelsResolver 每次 chat 都会调，31KB 配置读一次 0.35ms，但没必要每次都读 */
let directoryCache: { path: string; mtimeMs: number; size: number; value: AgentDirectory } | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 读 openclaw.json 的 agent 目录（不写、不改；读失败按空目录）。
 *
 * 为什么需要：网关在「配了多个 agent」时，通用模型名 \`openclaw\` 会被判定为
 * 「没有明确归属」而直接 400。宿主需要知道有哪些 agent、默认是谁，才能把请求模型
 * 解析成 \`openclaw/<agentId>\`。
 *
 * 口径细节（与网关一致）：只统计**对象** entry（网关 isRecord 会跳过 \`null\`/字符串），
 * id 走 normalizeAgentId（大小写/空格/下划线都能表示，不能表示的跳过）。
 */
export function readAgentDirectory(configPath: string): AgentDirectory {
  try {
    const stat = statSync(configPath)
    if (
      directoryCache &&
      directoryCache.path === configPath &&
      directoryCache.mtimeMs === stat.mtimeMs &&
      directoryCache.size === stat.size
    ) {
      return directoryCache.value
    }
    const parsed = JSON.parse(stripBom(readFileSync(configPath, 'utf8'))) as {
      agents?: {
        entries?: Record<string, unknown>
        defaults?: { systemAgent?: { agentId?: unknown } }
      }
    }
    const entries = parsed?.agents?.entries
    const ids: string[] = []
    const seen = new Set<string>()
    if (isRecord(entries)) {
      for (const [rawId, entry] of Object.entries(entries)) {
        if (!isRecord(entry)) continue
        const id = normalizeAgentId(rawId)
        if (!id || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
      }
    }
    const value: AgentDirectory = {
      agentIds: ids,
      systemAgentId: normalizeAgentId(parsed?.agents?.defaults?.systemAgent?.agentId)
    }
    directoryCache = { path: configPath, mtimeMs: stat.mtimeMs, size: stat.size, value }
    return value
  } catch {
    return { agentIds: [], systemAgentId: null }
  }
}
