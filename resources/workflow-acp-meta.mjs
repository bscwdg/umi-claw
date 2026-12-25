// resources/workflow-acp-meta.mjs —— 工作流路由读取 OpenClaw state DB 的 ACP 元数据（只读、fail-open）
//
// 为什么单独拆：网关 2026.12.18 的 GatewaySessionRow / SessionRowSchema 都不暴露 acp；
// acp_sessions 在 <state>/openclaw.sqlite 里。把 SQLite 打开/查询/失败降级封装在这儿，
// route 脚本只拿一个 Map，accept 可以用临时库真测。

import { createRequire } from 'node:module'
import { buildAcpMetaMap } from './workflow-route-lib.mjs'

const require = createRequire(import.meta.url)
let DatabaseSync = null
try {
  DatabaseSync = require('node:sqlite').DatabaseSync
} catch {
  /* 老 Node 没有 node:sqlite：调用方得到空 Map，工作流继续工作 */
}

export function createAcpMetaReader(dbPath) {
  let db = null
  let meta = new Map()
  return {
    refresh() {
      if (!DatabaseSync || !dbPath) return meta
      try {
        if (!db) db = new DatabaseSync(dbPath, { readOnly: true })
        const rows = db
          .prepare('select session_key, agent, backend, mode, state from acp_sessions')
          .all()
        meta = buildAcpMetaMap(rows)
      } catch {
        try {
          db?.close()
        } catch {
          /* ignore */
        }
        db = null
      }
      return meta
    },
    close() {
      try {
        db?.close()
      } catch {
        /* ignore */
      }
      db = null
    }
  }
}
