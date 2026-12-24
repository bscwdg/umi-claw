// src/views/logsMerge.ts —— 日志页历史环缓冲与实时日志的合并去重
//
// 为什么单独：日志页的合并规则（同一 time 在历史/实时各出现一次要折叠，真重复要保留）
// 需要能被验收直接 bundle 测试，不能埋在组件 onMounted 里。

import type { LogEntry } from '../stores/claw'

/**
 * 每个来源各自按 type|time|line 计数：同一 base 在两个来源各出现一次都是 #1，合并后折叠；
 * 某一来源出现 N 次真重复则保留 #1..#N。结果按 time 稳定排序。
 */
export function mergeLogEntries(history: LogEntry[], live: LogEntry[]): LogEntry[] {
  const merged = new Map<string, LogEntry>()
  for (const source of [history, live]) {
    const occurrences = new Map<string, number>()
    for (const entry of source) {
      const base = `${entry.type}|${entry.time}|${entry.line}`
      const nth = (occurrences.get(base) ?? 0) + 1
      occurrences.set(base, nth)
      merged.set(`${base}#${nth}`, entry)
    }
  }
  return [...merged.values()].sort((a, b) => a.time - b.time)
}
