// electron/shared/agentsWorkflow.ts —— 工作流页的纯图/统计算法（主进程与渲染端共用）
//
// 为什么放 shared：渲染端要按同一套父链规则画流程图、算 Token/活跃数，不能复制一份
// 会和主进程漂移；这里只用纯函数与结构类型，不 import Node/Electron。

export interface WorkflowSessionLike {
  key: string
  agentId?: string
  parentSessionKey?: string
  spawnedBy?: string
  status?: string
  hasActiveRun?: boolean
  activeRunIds?: string[]
  subagentRunState?: string
  subagentRole?: string
  spawnDepth?: number
  totalTokens?: number
  totalTokensFresh?: boolean
  /** 会话 owner 投影（批次 3 工作流按 owner 分组）；缺省回退 agentId */
  ownerId?: string
  ownerType?: 'agent' | 'human' | 'system'
  ownerLabel?: string
}

export interface WorkflowOwnerGroup<T extends WorkflowSessionLike = WorkflowSessionLike> {
  /** 分组键：会话归属 Agent（agentId，缺省回退 ownerId，再缺省 'unknown'） */
  ownerId: string
  ownerType?: 'agent' | 'human' | 'system'
  ownerLabel?: string
  sessions: T[]
}

/**
 * 按 owner 把会话分组（工作流页「按 owner 展示」）。
 *
 * 这里的 owner 是「拥有该会话的 OpenClaw Agent」（与 ACP harness 名分离，见
 * docs/tools/acp-agents/controls.md「Session owner and harness」），因此分组键恒为
 * agentId；ownerId/ownerType/ownerLabel 是更细的会话 owner 投影（可能是人类负责人），
 * 只用于组内展示，不用来拆组——否则同一 Agent 的 main 与 subagent 会被人类 owner id 拆散。
 * - 分组顺序按各组首个会话在输入中出现的顺序稳定排列。
 * - 组标签：优先该组出现的人类 owner label（负责人），否则用 ownerId/agentId。
 */
export function groupSessionsByOwner<T extends WorkflowSessionLike>(
  sessions: T[]
): WorkflowOwnerGroup<T>[] {
  const groups = new Map<string, WorkflowOwnerGroup<T>>()
  const order: string[] = []
  for (const session of sessions) {
    const ownerKey = session.agentId || session.ownerId || 'unknown'
    let group = groups.get(ownerKey)
    if (!group) {
      group = { ownerId: ownerKey, sessions: [] }
      groups.set(ownerKey, group)
      order.push(ownerKey)
    }
    group.sessions.push(session)
    if (!group.ownerType && session.ownerType) group.ownerType = session.ownerType
    // 人类负责人标签作为组展示名（同一 Agent 下取首个非空人类 label）
    if (session.ownerType === 'human' && session.ownerLabel && !group.ownerLabel) {
      group.ownerLabel = session.ownerLabel
    } else if (!group.ownerLabel && session.ownerLabel && session.ownerType !== 'human') {
      group.ownerLabel = session.ownerLabel
    }
  }
  return order.map((id) => groups.get(id)!)
}

export interface WorkflowGraphNode<T extends WorkflowSessionLike = WorkflowSessionLike> {
  session: T
  depth: number
  parentKey: string | null
  childKeys: string[]
}

export interface WorkflowForest<T extends WorkflowSessionLike = WorkflowSessionLike> {
  nodes: WorkflowGraphNode<T>[]
  roots: string[]
}

export interface WorkflowStatsView {
  total: number
  active: number
  subagents: number
  totalTokens: number
  freshTokens: number
}

/** 会话 → 父链森林（成环时断开一处，父缺失当根） */
export function buildWorkflowForest<T extends WorkflowSessionLike>(
  sessions: T[]
): WorkflowForest<T> {
  const nodes = new Map<string, WorkflowGraphNode<T>>()
  const order = sessions.map((session) => session.key)
  for (const session of sessions) {
    nodes.set(session.key, { session, depth: 0, parentKey: null, childKeys: [] })
  }
  const rawParent = new Map<string, string>()
  for (const session of sessions) {
    const parent = session.parentSessionKey ?? session.spawnedBy
    if (parent && parent !== session.key && nodes.has(parent)) rawParent.set(session.key, parent)
  }
  const resolved = new Set<string>()
  const resolving = new Set<string>()
  const resolveDepth = (key: string): number => {
    const node = nodes.get(key)
    if (!node) return 0
    if (resolved.has(key)) return node.depth
    if (resolving.has(key)) return 0
    resolving.add(key)
    const parentKey = rawParent.get(key)
    if (parentKey && !resolving.has(parentKey)) {
      const parentNode = nodes.get(parentKey)
      if (parentNode) {
        node.parentKey = parentKey
        node.depth = resolveDepth(parentKey) + 1
        parentNode.childKeys.push(key)
      }
    }
    resolving.delete(key)
    resolved.add(key)
    return node.depth
  }
  for (const key of order) resolveDepth(key)
  return {
    nodes: order.map((key) => nodes.get(key)!).filter(Boolean),
    roots: order.filter((key) => nodes.get(key)?.parentKey === null)
  }
}

export function summarizeWorkflow(sessions: WorkflowSessionLike[]): WorkflowStatsView {
  let active = 0
  let subagents = 0
  let totalTokens = 0
  let freshTokens = 0
  for (const session of sessions) {
    const isActive =
      session.hasActiveRun === true ||
      (session.activeRunIds?.length ?? 0) > 0 ||
      session.status === 'active' ||
      session.status === 'running' ||
      session.subagentRunState === 'active'
    if (isActive) active += 1
    if (
      session.subagentRole ||
      session.key.includes(':subagent:') ||
      (session.spawnDepth ?? 0) > 0
    ) {
      subagents += 1
    }
    if (typeof session.totalTokens === 'number') {
      totalTokens += session.totalTokens
      if (session.totalTokensFresh === true) freshTokens += session.totalTokens
    }
  }
  return { total: sessions.length, active, subagents, totalTokens, freshTokens }
}
