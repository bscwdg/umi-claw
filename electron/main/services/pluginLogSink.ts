// electron/main/services/pluginLogSink.ts —— 第三方插件日志落盘（PLAN-5.0 C8 运营最小集分项）
//
// 为什么需要：子进程日志目前只转发到宿主 console，出事故时用户/支持拿不到现场。
// 这里按插件落到 `<dataDir>/logs/plugins/<id>.log`，并做最小脱敏与轮转：
// - 行首 `[plugin:<id>]` 路由；解析不出 id 的落 `host.log`；
// - 去 ANSI、逐行时间戳、单行截断、密钥/token 正则脱敏（宁可多抹，不把明文留在盘上）；
// - 按大小轮转 `*.log.1..N`，默认 1MB × 3 份；
// - 纯 Node、无 electron 依赖，可单测；写盘失败静默（日志不能拖垮插件），首次失败回调告警。

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export interface PluginLogSinkOptions {
  logDir: string
  /** 单文件上限（默认 1MB） */
  maxBytes?: number
  /** 轮转保留份数（默认 3） */
  maxFiles?: number
  /** 首次写盘/轮转失败通知（之后静默，避免刷屏） */
  onError?: (message: string) => void
}

export interface PluginLogSink {
  append(line: string): void
  /** 排障/测试：读当前文件（最多 maxBytes） */
  read(pluginId: string): string
  filePath(pluginId: string): string
}

const DEFAULT_MAX_BYTES = 1024 * 1024
const DEFAULT_MAX_FILES = 3
const MAX_LINE = 2000
// CSI（含 SGR）/ OSC / 单字符 ESC
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)?|[@-_])/g

/**
 * PII 保留期清理：删除超过 retentionDays 的插件日志（含轮转 .log.N）。
 * 口径说明：按**文件 mtime** 判定、默认 7 天、只在插件子系统启动时执行一次；
 * 持续写入的文件 mtime 会一直更新，所以不保证「7 天后旧内容一定消失」。
 * retentionDays 夹在 1–90；0/NaN 回落默认 7。
 */
export function purgeOldPluginLogs(logDir: string, retentionDays = 7, now = Date.now()): number {
  const days = Math.max(1, Math.min(90, Number(retentionDays) || 7))
  const cutoff = now - days * 24 * 60 * 60 * 1000
  let removed = 0
  let names: string[] = []
  try {
    names = readdirSync(logDir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!/\.log(?:\.\d+)?$/i.test(name)) continue
    const file = join(logDir, name)
    try {
      if (statSync(file).mtimeMs < cutoff) {
        unlinkSync(file)
        removed++
      }
    } catch {
      /* 单个文件失败不影响其余清理 */
    }
  }
  return removed
}

/** 插件 id 只允许安全字符；`../`、空格、盘符等一律归到 host.log */
export function safeLogId(raw: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : 'host'
}

function redactQuoted(text: string): string {
  // JSON / 引号形态：{"apiKey":"...","password": "..."} / `'secret': '...'`
  return text.replace(
    /("(?:[A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|authorization)[A-Za-z0-9_-]*)"\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    '$1"***"'
  )
}

function redactKeyValue(text: string): string {
  // key=value / key: value；值允许引号/空格（如 password=correct horse）
  return text.replace(
    /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)[A-Za-z0-9_.-]*\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
    '$1***'
  )
}

export function sanitizeLogLine(line: string): string {
  let text = String(line ?? '').replace(ANSI_RE, '').replace(/\r/g, '')
  // 多行：逐行脱敏（时间戳由 append 逐行加，这里不合并/不伪造）
  text = text
    .split('\n')
    .map((part) => part.trimEnd())
    .filter(Boolean)
    .join('\n')
  text = redactQuoted(text)
  text = redactKeyValue(text)
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{3,})/g, 'sk-***')
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***')
  return text.length > MAX_LINE ? text.slice(0, MAX_LINE) + '…' : text
}

/** 从宿主转发日志里解析插件 id（supervisor 前缀 `[plugin:<id>]`） */
export function pluginIdFromLine(line: string): string {
  const m = /\[plugin:([^\]]+)\]/.exec(String(line))
  return safeLogId(m ? m[1] : 'host')
}


export interface PluginLogSinkWithRemove extends PluginLogSink {
  remove(pluginId: string): void
}

export function createPluginLogSink(options: PluginLogSinkOptions): PluginLogSinkWithRemove {
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES)
  const maxFiles = Math.max(1, Math.min(20, options.maxFiles ?? DEFAULT_MAX_FILES))
  let reportedError = false
  const report = (message: string): void => {
    if (reportedError) return
    reportedError = true
    try {
      options.onError?.(message)
    } catch {
      /* 告警失败也不能影响调用方 */
    }
  }

  const filePath = (pluginId: string): string => join(options.logDir, `${safeLogId(pluginId)}.log`)

  const rotate = (file: string): void => {
    for (let i = maxFiles; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`
      const to = `${file}.${i}`
      try {
        if (existsSync(from)) {
          if (i === maxFiles) rmSync(to, { force: true })
          renameSync(from, to)
        }
      } catch (e) {
        report(`插件日志轮转失败 ${to}: ${(e as Error)?.message ?? e}`)
      }
    }
  }

  /** 清理某插件的全部日志（卸载 keepData=false 时调用；路径规则与 filePath 一致） */
  const remove = (pluginId: string): void => {
    const file = filePath(pluginId)
    for (let i = 0; i <= maxFiles; i++) rmSync(i === 0 ? file : `${file}.${i}`, { force: true })
  }

  return {
    append(line: string): void {
      const text = sanitizeLogLine(line)
      if (!text) return
      const pluginId = pluginIdFromLine(text)
      const file = filePath(pluginId)
      try {
        mkdirSync(options.logDir, { recursive: true })
        const lines = text.split('\n')
        const entry = lines.map((part) => `${new Date().toISOString()} ${part}`).join('\n') + '\n'
        let size = 0
        try {
          size = statSync(file).size
        } catch {
          size = 0
        }
        if (size + Buffer.byteLength(entry) > maxBytes) rotate(file)
        appendFileSync(file, entry, 'utf8')
      } catch (e) {
        report(`插件日志写入失败 ${file}: ${(e as Error)?.message ?? e}`)
      }
    },
    read(pluginId: string): string {
      try {
        return readFileSync(filePath(pluginId), 'utf8')
      } catch {
        return ''
      }
    },
    filePath,
    remove
  }
}

/** 宿主 logger 双写：console/原始 logger + 文件 sink（pluginRuntime 与测试共用） */
export function createPluginLogger(
  rawLogger: (line: string) => void,
  sink: PluginLogSink
): (line: string) => void {
  return (line: string): void => {
    try {
      rawLogger(line)
    } catch {
      /* 宿主 logger 失败不影响插件 */
    }
    sink.append(line)
  }
}

/** 列出某插件的日志文件（卸载清理/诊断包用） */
export function listPluginLogFiles(logDir: string, pluginId: string): string[] {
  const id = safeLogId(pluginId)
  try {
    return readdirSync(logDir)
      .filter((name) => name === `${id}.log` || new RegExp(`^${id}\\.log\\.\\d+$`).test(name))
      .map((name) => join(logDir, name))
  } catch {
    return []
  }
}

/** 删除某插件的全部日志文件 */
export function removePluginLogs(logDir: string, pluginId: string): void {
  for (const file of listPluginLogFiles(logDir, pluginId)) {
    rmSync(file, { force: true })
  }
}

