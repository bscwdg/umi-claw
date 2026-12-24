// electron/main/services/telemetry.ts —— 本地北极星埋点（不联网、可关闭、可导出）
//
// 为什么要有：5.x 的北极星（首启→首答、7 日复启、安装成功率）此前全是「未测」；
// 没有埋点，所有目标只能拍脑袋。这里只做本地 JSONL：不上报、不含会话内容/绝对路径/密钥，
// 字段按事件白名单落盘，用户可在「运行指标」页关闭。
//
// 关键口径（对抗审查后修）：
//   - 白名单是最小可用集：只保留真正会发出的 6 个事件（首启/会话/网关就绪/首答/模型配置/
//     插件安装结果），避免"定义了从不发"的死代码。
//   - 首启/首答写 meta.json（write-once），不从可轮转的事件日志反推，轮转不会让安装日漂移。
//   - config 损坏按"关闭"处理（隐私 fail-closed）；写入用临时文件 + rename 原子落盘。
//   - 任何读写异常都不抛到宿主（埋点不能影响启动/聊天/安装）；唯一例外是用户主动
//     setEnabled 写失败——必须让 UI 看到"没关掉"。

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

/** 事件 → 允许落盘的字段。空数组表示该事件没有字段。 */
export const TELEMETRY_EVENTS = {
  app_first_launch: [],
  session_start: [],
  gateway_ready: ['spawnToReadyMs', 'readyMetric'],
  first_chat_success: ['ttftMs', 'totalMs', 'model', 'stream'],
  /** 模型配置变化：只记 provider/model 与"是否配了 key"，不落 key/baseUrl */
  model_configured: ['provider', 'model', 'source', 'configured'],
  /** 插件安装/更新结果：从 IPC 安装入口发，id/version/trust 均可公开（本地文件） */
  plugin_install_result: ['action', 'id', 'version', 'trust', 'ok', 'code']
} as const

export type TelemetryEventName = keyof typeof TELEMETRY_EVENTS

export interface TelemetrySummary {
  enabled: boolean
  /** 首次启动时间（ISO）；meta.json 缺失且事件也被轮转掉时为 null */
  firstLaunchAt: string | null
  /** 已安装天数（按 24h 向下取整） */
  daysSinceFirst: number | null
  sessions: number
  /** 本地自然日去重 */
  distinctDays: number
  /** 首次启动满 7 天后是否再次启动 */
  returnedAfter7d: boolean
  firstChat: { at: string; ttftMs: number | null; totalMs: number | null; stream: boolean } | null
  gateway: { samples: number; p50Ms: number } | null
  /** 最近一次模型配置变化（字段来自 model_configured 事件，不含 key/baseUrl） */
  modelConfigured: { at: string; provider: string; model: string; source: string; configured: boolean } | null
  /** 插件安装/更新结果计数（来自 plugin_install_result 事件，与审计口径独立） */
  pluginInstall: { attempts: number; ok: number; failed: number; successRate: number | null }
  pluginAudit: {
    attempts: number
    ok: number
    failed: number
    successRate: number | null
    byAction: Record<string, number>
  }
  events: number
}

export interface TelemetryOptions {
  /** 数据目录（延迟取：数据目录可能被改，重启后生效） */
  dataDir: () => string
  /** 当前时间（ms），测试注入 */
  now?: () => number
  /** 应用版本，随事件落盘便于按版本对比 */
  appVersion?: string
  /** 单文件轮转阈值（字节），默认 1MB */
  maxBytes?: number
  /** 保留多少个历史文件，默认 3 */
  maxFiles?: number
}

export interface TelemetryService {
  record: (name: TelemetryEventName, fields?: Record<string, unknown>) => void
  /** 启动时调用一次：首启 meta + 本次会话事件 */
  startSession: () => void
  summary: (options?: { skipAudit?: boolean }) => TelemetrySummary
  isEnabled: () => boolean
  /** 写失败会抛错：UI 必须知道"没关掉"，不能静默 */
  setEnabled: (enabled: boolean) => void
  /** 是否已经记过首答（轻量：只查 meta，不扫审计日志） */
  hasFirstChat: () => boolean
}

const MAX_STRING = 80

export function emptySummary(enabled: boolean): TelemetrySummary {
  return {
    enabled,
    firstLaunchAt: null,
    daysSinceFirst: null,
    sessions: 0,
    distinctDays: 0,
    returnedAfter7d: false,
    firstChat: null,
    gateway: null,
    modelConfigured: null,
    pluginInstall: { attempts: 0, ok: 0, failed: 0, successRate: null },
    pluginAudit: { attempts: 0, ok: 0, failed: 0, successRate: null, byAction: {} },
    events: 0
  }
}

function dayDiff(fromIso: string, nowMs: number): number {
  const from = Date.parse(fromIso)
  if (!Number.isFinite(from)) return 0
  return Math.max(0, Math.floor((nowMs - from) / 86_400_000))
}

/** 本地自然日（与页面的「自然日」口径一致；不用 UTC 日期） */
function localDayKey(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function median(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b)
  const middle = Math.floor(ordered.length / 2)
  if (ordered.length === 0) return 0
  if (ordered.length % 2 === 1) return ordered[middle]
  return (ordered[middle - 1] + ordered[middle]) / 2
}

export function createTelemetry(options: TelemetryOptions): TelemetryService {
  const now = options.now ?? (() => Date.now())
  const maxBytes = options.maxBytes ?? 1024 * 1024
  const maxFiles = options.maxFiles ?? 3
  const dir = () => join(options.dataDir(), 'telemetry')
  const eventsPath = () => join(dir(), 'events.jsonl')
  const configPath = () => join(dir(), 'config.json')
  const metaPath = () => join(dir(), 'meta.json')
  const chatMetaPath = () => join(dir(), 'first-chat.json')
  const auditPath = () => join(options.dataDir(), 'plugin-audit.log')

  function writeAtomic(target: string, content: string): void {
    const temp = `${target}.tmp-${process.pid}`
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, target)
  }

  function readJson<T>(path: string): T | null {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T
    } catch {
      return null
    }
  }

  function isEnabled(): boolean {
    try {
      if (!existsSync(configPath())) return true
      const parsed = readJson<{ enabled?: unknown }>(configPath())
      // config 损坏按关闭处理（隐私 fail-closed）：宁可少收，不可静默恢复采集
      if (!parsed) return false
      return parsed.enabled !== false
    } catch {
      return false
    }
  }

  function setEnabled(enabled: boolean): void {
    mkdirSync(dir(), { recursive: true })
    writeAtomic(configPath(), JSON.stringify({ enabled: enabled === true }))
  }

  function readFirstLaunchMeta(): string | null {
    const parsed = readJson<{ firstLaunchAt?: unknown }>(metaPath())
    return parsed && typeof parsed.firstLaunchAt === 'string' ? parsed.firstLaunchAt : null
  }

  function rotateIfNeeded(nextBytes: number): void {
    const target = eventsPath()
    try {
      if (!existsSync(target)) return
      if (statSync(target).size + nextBytes <= maxBytes) return
    } catch {
      return
    }
    try {
      // 从旧到新滚动：先挪最旧的一代，避免中途失败删掉还在用的文件
      for (let index = maxFiles; index >= 1; index -= 1) {
        const source = index === 1 ? target : `${target}.${index - 1}`
        const destination = `${target}.${index}`
        if (!existsSync(source)) continue
        if (existsSync(destination)) rmSync(destination, { force: true })
        renameSync(source, destination)
      }
    } catch {
      // 轮转失败就继续写当前文件（宁可文件变大，也不丢事件）
    }
  }

  function sanitize(fields: Record<string, unknown> | undefined, allowed: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (!fields) return out
    for (const key of allowed) {
      const value = fields[key]
      if (value === undefined || value === null) continue
      if (typeof value === 'string') out[key] = value.slice(0, MAX_STRING)
      else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
      else if (typeof value === 'boolean') out[key] = value
      // 对象/数组/NaN/Infinity 直接丢弃：埋点不接受嵌套结构
    }
    return out
  }

  function record(name: TelemetryEventName, fields?: Record<string, unknown>): void {
    try {
      if (!isEnabled()) return
      const allowed = TELEMETRY_EVENTS[name]
      if (!allowed) return
      const at = new Date(now()).toISOString()
      const line = JSON.stringify({ at, name, v: options.appVersion ?? 'unknown', ...sanitize(fields, allowed) })
      mkdirSync(dir(), { recursive: true })
      rotateIfNeeded(Buffer.byteLength(line) + 1)
      appendFileSync(eventsPath(), `${line}\n`, 'utf8')
      if (name === 'first_chat_success' && !existsSync(chatMetaPath())) {
        writeAtomic(chatMetaPath(), JSON.stringify({ at }))
      }
    } catch {
      // 埋点失败不影响宿主
    }
  }

  function readEvents(): Array<Record<string, unknown>> {
    const target = eventsPath()
    const files = [target]
    for (let index = 1; index <= maxFiles; index += 1) files.push(`${target}.${index}`)
    const events: Array<Record<string, unknown>> = []
    for (const file of files) {
      try {
        if (!existsSync(file)) continue
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>
            if (parsed && typeof parsed.at === 'string' && typeof parsed.name === 'string') events.push(parsed)
          } catch {
            // 坏行跳过：不因一行损坏丢整份统计
          }
        }
      } catch {
        // 读不到就跳过
      }
    }
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)))
    return events
  }

  function readPluginAudit(): TelemetrySummary['pluginAudit'] {
    const result: TelemetrySummary['pluginAudit'] = {
      attempts: 0,
      ok: 0,
      failed: 0,
      successRate: null,
      byAction: {}
    }
    try {
      const lines = readFileSync(auditPath(), 'utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as { action?: string; ok?: boolean }
          const action = String(entry.action ?? 'unknown')
          result.byAction[action] = (result.byAction[action] ?? 0) + 1
          // 口径：只算首次安装与更新；rollback/uninstall 不进分母（rollback 失败目前不写审计）
          if (action !== 'install' && action !== 'update') continue
          result.attempts += 1
          if (entry.ok) result.ok += 1
          else result.failed += 1
        } catch {
          // 坏行跳过
        }
      }
      result.successRate = result.attempts > 0 ? result.ok / result.attempts : null
    } catch {
      // 没有审计文件
    }
    return result
  }

  function summary(options: { skipAudit?: boolean } = {}): TelemetrySummary {
    const enabled = isEnabled()
    try {
      const events = readEvents()
      const out = emptySummary(enabled)
      out.events = events.length
      const firstLaunchEvent = events.find((event) => event.name === 'app_first_launch')
      const firstSession = events.find((event) => event.name === 'session_start')
      out.firstLaunchAt =
        readFirstLaunchMeta() ??
        (typeof firstLaunchEvent?.at === 'string' ? firstLaunchEvent.at : undefined) ??
        (typeof firstSession?.at === 'string' ? firstSession.at : undefined) ??
        null
      if (out.firstLaunchAt) out.daysSinceFirst = dayDiff(out.firstLaunchAt, now())

      const sessions = events.filter((event) => event.name === 'session_start')
      out.sessions = sessions.length
      out.distinctDays = new Set(sessions.map((event) => localDayKey(String(event.at))).filter(Boolean)).size
      if (out.firstLaunchAt) {
        const firstMs = Date.parse(out.firstLaunchAt)
        out.returnedAfter7d = sessions.some((event) => {
          const at = Date.parse(String(event.at))
          return Number.isFinite(at) && at - firstMs >= 7 * 86_400_000
        })
      }

      const chatMeta = readJson<{ at?: unknown }>(chatMetaPath())
      const chatEvent = events.find((event) => event.name === 'first_chat_success')
      const chatAt =
        (chatMeta && typeof chatMeta.at === 'string' ? chatMeta.at : undefined) ??
        (typeof chatEvent?.at === 'string' ? chatEvent.at : undefined)
      if (chatAt) {
        out.firstChat = {
          at: chatAt,
          ttftMs: typeof chatEvent?.ttftMs === 'number' ? chatEvent.ttftMs : null,
          totalMs: typeof chatEvent?.totalMs === 'number' ? chatEvent.totalMs : null,
          stream: chatEvent?.stream === true
        }
      }

      // 只统计 core-ready 口径样本：旧版本 spawnToReadyMs 是 /health 假就绪，不能混进 p50
      const boots = events
        .filter(
          (event) =>
            event.name === 'gateway_ready' &&
            event.readyMetric === 'core-ready' &&
            typeof event.spawnToReadyMs === 'number'
        )
        .map((event) => Number(event.spawnToReadyMs))
      if (boots.length) out.gateway = { samples: boots.length, p50Ms: median(boots) }

      const modelEvent = [...events].reverse().find((event) => event.name === 'model_configured')
      if (modelEvent) {
        out.modelConfigured = {
          at: String(modelEvent.at ?? ''),
          provider: String(modelEvent.provider ?? ''),
          model: String(modelEvent.model ?? ''),
          source: String(modelEvent.source ?? ''),
          configured: modelEvent.configured === true
        }
      }

      const installEvents = events.filter((event) => event.name === 'plugin_install_result')
      const installOk = installEvents.filter((event) => event.ok === true).length
      out.pluginInstall = {
        attempts: installEvents.length,
        ok: installOk,
        failed: installEvents.length - installOk,
        successRate: installEvents.length ? installOk / installEvents.length : null
      }

      // 诊断包导出时传 skipAudit：避免为一份汇总全量读几十 MB 的 plugin-audit.log
      if (!options.skipAudit) out.pluginAudit = readPluginAudit()
      return out
    } catch {
      return emptySummary(enabled)
    }
  }

  function hasFirstChat(): boolean {
    try {
      return existsSync(chatMetaPath())
    } catch {
      return false
    }
  }

  function startSession(): void {
    try {
      if (!isEnabled()) return
      if (!readFirstLaunchMeta()) {
        mkdirSync(dir(), { recursive: true })
        writeAtomic(metaPath(), JSON.stringify({ firstLaunchAt: new Date(now()).toISOString() }))
        record('app_first_launch', {})
      }
      record('session_start', {})
    } catch {
      // 埋点失败不影响启动
    }
  }

  return { record, startSession, summary, isEnabled, setEnabled, hasFirstChat }
}
