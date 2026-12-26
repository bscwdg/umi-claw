// resources/workflow-transcript-reader.mjs —— 只读 OpenClaw agent transcript/归档的 SQLite 读取器
//
// 为什么需要：工作流要在子会话被 cleanup:delete 后仍恢复任务链，但 Gateway 的
// sessions.subscribe / chat.history 都拿不到已删会话的 transcript。这里只读打开：
//   - state DB 的 agent_databases 找到各 Agent 的 openclaw-agent.sqlite；
//   - agent DB 的 transcript_events（按 session 取最近 N 条，zstd 事件解码）；
//   - agent DB 的 session_transcript_archives（已删子会话的归档日志）。
// 任何 DB 不存在、表缺失、解码失败都 fail-open 返回空结果，不影响实时会话图。

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
let DatabaseSync = null
let zstdDecompressSync = null
try {
  DatabaseSync = require('node:sqlite').DatabaseSync
  zstdDecompressSync = require('node:zlib').zstdDecompressSync
} catch {
  /* 老 Node：读取器 fail-open，不阻塞工作流 */
}

const DEFAULT_EVENT_LIMIT = 500

function emptyTranscript(sessionId = '') {
  return { sessionId, maxSeq: null, events: [] }
}

export function createTranscriptReader(stateDbPath, options = {}) {
  let stateDb = null
  let mappingLoaded = false
  let closed = false
  const agentDbPaths = new Map()
  const dbCache = new Map()
  const eventCache = new Map()
  const eventLimit = Number.isFinite(options.eventLimit)
    ? Math.max(1, Math.floor(options.eventLimit))
    : DEFAULT_EVENT_LIMIT

  function openReadOnly(path) {
    if (!DatabaseSync || !path || !existsSync(path)) return null
    try {
      return new DatabaseSync(path, { readOnly: true })
    } catch {
      return null
    }
  }

  function configDir() {
    if (!stateDbPath) return ''
    return dirname(dirname(stateDbPath))
  }

  function refreshAgentDbPaths() {
    agentDbPaths.clear()
    mappingLoaded = true
    if (!stateDbPath) return
    try {
      if (!stateDb) stateDb = openReadOnly(stateDbPath)
      if (!stateDb) return
      const rows = stateDb
        .prepare('select agent_id, path from agent_databases')
        .all()
      const base = configDir()
      for (const row of rows) {
        const agentId = String(row.agent_id ?? '').trim()
        const raw = String(row.path ?? '').trim()
        if (!agentId || !raw) continue
        const normalized = raw.replace(/\\/g, '/')
        agentDbPaths.set(
          agentId,
          isAbsolute(normalized) ? normalized : resolve(base, normalized)
        )
      }
    } catch {
      /* 旧 state DB 无 agent_databases：下面按约定路径回退 */
    }
  }

  function agentDbPath(agentId) {
    if (!mappingLoaded) refreshAgentDbPaths()
    const mapped = agentDbPaths.get(agentId)
    if (mapped) return mapped
    const base = configDir()
    if (!base || !agentId) return ''
    const fallback = join(base, 'agents', agentId, 'agent', 'openclaw-agent.sqlite')
    return existsSync(fallback) ? fallback : ''
  }

  function openAgentDb(agentId) {
    const path = agentDbPath(agentId)
    if (!path) return null
    if (dbCache.has(path)) return dbCache.get(path)
    const db = openReadOnly(path)
    if (db) dbCache.set(path, db)
    return db
  }

  function sessionIdFromKey(db, sessionKey) {
    try {
      const row = db
        .prepare('select current_session_id as id from session_nodes where session_key = ?')
        .get(String(sessionKey ?? ''))
      return row?.id ? String(row.id) : ''
    } catch {
      return ''
    }
  }

  function readSessionTranscript({ sessionKey, agentId, sessionId, limit }) {
    if (closed || !DatabaseSync) return emptyTranscript()
    const db = openAgentDb(agentId)
    if (!db) return emptyTranscript()
    const sid =
      (typeof sessionId === 'string' && sessionId.trim()) ||
      sessionIdFromKey(db, sessionKey)
    if (!sid) return emptyTranscript()
    const maxLimit =
      Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.floor(limit)) : eventLimit
    try {
      const maxRow = db
        .prepare('select max(seq) as maxSeq from transcript_events where session_id = ?')
        .get(sid)
      const maxSeq =
        typeof maxRow?.maxSeq === 'number' && Number.isFinite(maxRow.maxSeq)
          ? maxRow.maxSeq
          : null
      if (maxSeq === null) return emptyTranscript(sid)
      const cacheKey = `${agentId}\u0000${sid}`
      const cached = eventCache.get(cacheKey)
      if (cached && cached.maxSeq === maxSeq && cached.limit === maxLimit) {
        return cached
      }
      const rows = db
        .prepare(
          'select seq, event_json, event_zstd from transcript_events where session_id = ? order by seq desc limit ?'
        )
        .all(sid, maxLimit)
      rows.reverse()
      const events = []
      for (const row of rows) {
        if (typeof row.event_json === 'string' && row.event_json) {
          events.push(row.event_json)
          continue
        }
        if (row.event_zstd && zstdDecompressSync) {
          try {
            events.push(
              zstdDecompressSync(Buffer.from(row.event_zstd)).toString('utf8')
            )
          } catch {
            /* 单条事件损坏时跳过，不让整个会话读取失败 */
          }
        }
      }
      const result = { sessionId: sid, maxSeq, events }
      eventCache.set(cacheKey, { ...result, limit: maxLimit })
      while (eventCache.size > 200) {
        const oldest = eventCache.keys().next().value
        if (oldest === undefined) break
        eventCache.delete(oldest)
      }
      return result
    } catch {
      return emptyTranscript(sid)
    }
  }

  function readArchive({ agentId, sessionKey }) {
    if (closed || !DatabaseSync) return null
    const db = openAgentDb(agentId)
    if (!db) return null
    try {
      const row = db
        .prepare(
          'select session_id, archive_blob, encoding from session_transcript_archives where session_key = ? order by created_at desc limit 1'
        )
        .get(String(sessionKey ?? ''))
      if (!row || !row.archive_blob) return null
      const buffer = Buffer.from(row.archive_blob)
      let jsonl
      if (String(row.encoding ?? '') === 'zstd') {
        if (!zstdDecompressSync) return null
        jsonl = zstdDecompressSync(buffer).toString('utf8')
      } else {
        jsonl = buffer.toString('utf8')
      }
      return {
        sessionId: row.session_id ? String(row.session_id) : '',
        jsonl
      }
    } catch {
      return null
    }
  }

  function clearAgentDbCache() {
    for (const db of dbCache.values()) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
    dbCache.clear()
  }

  function close() {
    if (closed) return
    closed = true
    clearAgentDbCache()
    if (stateDb) {
      try {
        stateDb.close()
      } catch {
        /* ignore */
      }
    }
    stateDb = null
    eventCache.clear()
  }

  return {
    refreshAgentDatabases() {
      mappingLoaded = false
      refreshAgentDbPaths()
      return agentDbPaths
    },
    readSessionTranscript,
    readArchive,
    close
  }
}
