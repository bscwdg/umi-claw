// plugins/marketing/ui/chunkDedupe.ts —— 流式增量去重（M2a）
//
// 为什么需要：主进程按 streamId 逐帧推增量（payload 里带单调 index），渲染端在
// 「窗口重载 / 双订阅 / 事件重放」时**可能收到同一 index 两次**。增量是拼接语义，
// 重复一次就多出半句（比丢一句更伤），所以这里按 streamId 维护「已收到的最大 index」。
//
// 边界（刻意做小）：只做去重与顺序保证，**不做缓冲/回放**——「重载后补齐没收到的那几帧」
// 需要主进程环形缓冲 + replay 通道，属 M2b，不在本轮（本轮验收只承诺「不重复」）。
//
// 纯函数模块：不 import electron / 不碰 store，可被 accept 直接打真源码。

export interface ChunkGate {
  /** 该帧是否应被消费（同一 streamId 的 index 必须严格递增） */
  accept(streamId: string, index: unknown): boolean
  /** 一条流结束时释放它的水位（避免长会话里 Map 无限增长） */
  reset(streamId: string): void
  /** 清空全部水位（切商家/停用插件时） */
  clear(): void
}

export function createChunkGate(): ChunkGate {
  const lastIndex = new Map<string, number>()
  return {
    accept(streamId: string, index: unknown): boolean {
      const id = typeof streamId === 'string' ? streamId : ''
      if (!id) return false
      const n = Number(index)
      // index 不可用时保守放行：主进程始终会给数字，这里只是不想「因为一个坏字段吞掉内容」
      if (!Number.isFinite(n)) return true
      const prev = lastIndex.get(id)
      if (prev !== undefined && n <= prev) return false
      lastIndex.set(id, n)
      return true
    },
    reset(streamId: string): void {
      lastIndex.delete(streamId)
    },
    clear(): void {
      lastIndex.clear()
    }
  }
}
