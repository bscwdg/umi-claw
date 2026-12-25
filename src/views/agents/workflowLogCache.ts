// src/views/agents/workflowLogCache.ts —— 工作流日志的应用内缓存（只在内存，不落盘）
//
// 为什么放模块级：WorkflowPage 卸载后组件内的 ref 会丢；用户切到别的页面再回来时
// 希望刚收到的任务日志还在。这里按会话保留最近 N 条，应用退出即清空；
// 不使用 localStorage/磁盘，避免把可能含密钥/代码的消息正文复制落盘。

import {
  mergeWorkflowLogs,
  type WorkflowLogEntry,
  type WorkflowLogMessageLike,
  type WorkflowLogOrigin
} from '../../../electron/shared/agentsWorkflowLogs'

let cachedWorkflowLogs: WorkflowLogEntry[] = []

export function getWorkflowLogCache(): WorkflowLogEntry[] {
  return cachedWorkflowLogs
}

export function appendWorkflowLogCache(
  incoming: WorkflowLogMessageLike[],
  origin: WorkflowLogOrigin = 'live'
): WorkflowLogEntry[] {
  cachedWorkflowLogs = mergeWorkflowLogs(cachedWorkflowLogs, incoming, { origin })
  return cachedWorkflowLogs
}

export function clearWorkflowLogCache(): void {
  cachedWorkflowLogs = []
}
