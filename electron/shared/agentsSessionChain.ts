// electron/shared/agentsSessionChain.ts —— 会话父链算法（主进程与渲染端共用）
//
// 为什么放 shared：Agent 工作台与主进程测试都要沿 parentSessionKey/spawnedBy 向上找链，
// 不能各写一份导致环/上限语义漂移。纯函数，不 import Node/Electron。

export interface SessionChainLike {
  key: string
  parentSessionKey?: string
  spawnedBy?: string
}

/** 从会话行向上找父链（最多 64 层，防环）；找不到父会话就停在当前节点。 */
export function buildSessionChain<T extends SessionChainLike>(
  sessions: T[],
  startKey: string
): T[] {
  const byKey = new Map(sessions.map((session) => [session.key, session]))
  const chain: T[] = []
  const seen = new Set<string>()
  let current = byKey.get(startKey)
  for (let depth = 0; current && depth < 64; depth++) {
    if (seen.has(current.key)) break
    seen.add(current.key)
    chain.unshift(current)
    const parentKey = current.parentSessionKey ?? current.spawnedBy
    current = parentKey ? byKey.get(parentKey) : undefined
  }
  return chain
}
