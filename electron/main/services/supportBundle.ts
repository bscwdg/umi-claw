// electron/main/services/supportBundle.ts —— 一键诊断包（zip，默认脱敏、默认不含日志）
//
// 为什么要有：排障时用户只能截图/复制日志，既慢又容易把密钥和路径带出来。
//
// 安全默认（对抗审查后改）：
//   - **默认不包含日志**。日志里可能有会话/笔记正文（实测 gateway.err.log 就有），
//     必须由用户在导出前显式勾选；勾选后仍会把疑似含正文的行整行替换。
//   - 配置按 key 名单递归脱敏；JSON/Basic/Digest/Cookie/JWT/PEM/URL query 都有专门规则；
//     绝对路径（盘符/UNC/正斜杠/JSON 转义/mnt/home）、邮箱、手机号替换。
//   - 这是"默认脱敏"，不是匿名化：不保证覆盖所有未知格式，README 会明确写、并要求发送前自查。
//   - 不含会话内容/知识库原文/密钥原文；任何读文件失败只跳过该段，不阻断整包。
//   - zip 先写临时文件再 rename；entry 名做字符白名单；IPC 单飞防并发弹框。
//
// H1 起 meta.json 可携带本次导出的 traceId / runId（便于把诊断包和某次 IPC 失败/某次
// 生成对上号）。两者只接受白名单字符（`[A-Za-z0-9._:-]`，≤64），非法值整项丢弃——
// 宁可少一个字段，也不让路径/正文顺着"诊断标识"混进包里。

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import AdmZip from 'adm-zip'

export interface SupportBundleDeps {
  dataDir: () => string
  appVersion: string
  platform: string
  arch: string
  nodeVersion: string
  electronVersion: string
  /** 宿主配置（原样传入，内部脱敏） */
  getConfig: () => unknown
  /** 埋点汇总（可选；调用方应传 skipAudit=true 避免全量读审计） */
  getTelemetrySummary?: () => unknown
  now?: () => number
  maxLogLines?: number
  maxLogFiles?: number
  maxAuditLines?: number
}

export interface SupportBundleOptions {
  /** 是否包含日志尾部；默认 false（日志可能含正文） */
  includeLogs?: boolean
  /** 本次导出的 IPC traceId（可选；白名单清洗后进 meta.json） */
  traceId?: string
  /** 关联的 runId（可选；白名单清洗后进 meta.json） */
  runId?: string
}

/**
 * 诊断标识白名单：只保留程序生成的 id 形态（UUID / runId / 错误码）。
 *
 * 为什么必须洗：traceId/runId 会从 IPC/渲染端一路传进来，若不作限制，`C:\Users\...`
 * 或整段会话正文也能塞进 meta.json —— 诊断包"默认脱敏"的承诺就破了。
 */
export function safeTraceValue(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  return /^[A-Za-z0-9._:-]+$/.test(trimmed) ? trimmed : undefined
}

export interface SupportBundleEntry {
  name: string
  content: string
}

export interface SupportBundleResult {
  zipPath: string
  entries: string[]
  bytes: number
  redactions: number
  logFiles: number
  auditLines: number
  includesTelemetry: boolean
  includesLogs: boolean
}

/** 敏感 key：只放过明确是诊断计数的 token 字段（maxTokens/contextTokens/tokenizer 等） */
export function isSecretKey(key: string): boolean {
  if (/^(?:(?:max|min|context|output|input|total)[_-]?tokens?|tokenizer|token[_-]?budget|tokensPerSecond|tokenCount)$/i.test(key)) {
    return false
  }
  return /(api[-_]?key|access[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key|signature)/i.test(key)
}

const SECRET_WORDS =
  '(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|cookie|credential|private[_-]?key|signature)'

// 所有正则在长行上都要线性收敛：EMAIL 限长、手机号用固定长度、路径用字符类前进
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g
const PHONE = /\b1[3-9]\d{9}\b/g
const JWT = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{3,}/g
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
const JSON_SECRET = new RegExp(`"([^"\\\\]{0,64}${SECRET_WORDS}[^"\\\\]{0,64})"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|[^,}\\]\\s]+)`, 'gi')
const BARE_SECRET = new RegExp(`([A-Za-z0-9_.-]{0,48}${SECRET_WORDS}[A-Za-z0-9_.-]{0,48})\\s*[:=]\\s*["']?([^\\s"',;}]{3,})`, 'gi')
const AUTH_HEADER = /((?:proxy-)?authorization\s*:\s*)([^\r\n]+)/gi
const COOKIE_HEADER = /((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi
const URL_SECRET = /([?&](?:key|token|access_token|refresh_token|signature|sig|apikey|api_key|secret|password)=)[^&\s"'<>]+/gi

/** 日志行含疑似正文时整行替换（raw_params 是 OpenClaw 的 tool/memory 入参，里面是笔记原文） */
const LOG_CONTENT_LINE = /"(?:raw_params|content|messages?|prompt|reply|args|text|input|output)"\s*:/i

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 把任意文本里的密钥/绝对路径/邮箱/手机号替换掉；返回替换次数 */
export function redactText(input: string, extraPaths: string[] = []): { text: string; count: number } {
  let text = String(input ?? '')
  let count = 0
  const replace = (pattern: RegExp, replacement: (match: string) => string) => {
    text = text.replace(pattern, (match) => {
      count += 1
      return replacement(match)
    })
  }
  // 已知路径优先（用户目录/数据目录），避免被后续通用规则切成半截
  for (const path of [...extraPaths].filter(Boolean).sort((a, b) => b.length - a.length)) {
    replace(new RegExp(escapeRegExp(path), 'gi'), () => '<PATH>')
  }
  replace(PEM, () => '***')
  replace(JWT, () => '***')
  replace(AUTH_HEADER, (match) => `${match.split(':')[0]}: ***`)
  replace(COOKIE_HEADER, (match) => `${match.split(':')[0]}: ***`)
  replace(JSON_SECRET, () => '"***": "***"')
  replace(BARE_SECRET, (match) => `${match.split(/[:=]/)[0]}=***`)
  replace(URL_SECRET, (match) => `${match.split('=')[0]}=***`)

  // 路径：UNC → JSON 转义盘符 → 盘符正/反斜杠 → POSIX/挂载点 → %USERPROFILE%
  replace(/\\\\[^\\/\s"'<>|]+[\\/][^\r\n"'<>|]*/g, () => '<PATH>')
  replace(/[A-Za-z]:\\\\[^\s"'<>|]*/g, () => '<PATH>')
  replace(/[A-Za-z]:[\\/](?:[^\\/\r\n"'<>|]+[\\/])*[^\\/\r\n"'<>|]*/g, () => '<PATH>')
  replace(/(?:\/(?:Users|home|mnt|var|opt|srv|etc|tmp))\/[^\s"'<>|]+/g, () => '<PATH>')
  replace(/%USERPROFILE%[^\s"'<>|]*/gi, () => '<PATH>')

  // 邮箱/手机号逐行处理并限长：长行跳过，避免正则回溯把主进程卡死
  text = text
    .split('\n')
    .map((line) => {
      if (!line || line.length > 4096) return line
      let out = line
      if (out.includes('@')) {
        out = out.replace(EMAIL, () => {
          count += 1
          return '<EMAIL>'
        })
      }
      out = out.replace(PHONE, () => {
        count += 1
        return '<PHONE>'
      })
      return out
    })
    .join('\n')
  return { text, count }
}

/** 配置递归脱敏；返回替换次数。原对象不被修改。 */
export function redactConfig(config: unknown, extraPaths: string[] = [], depth = 0): { value: unknown; count: number } {
  if (depth > 8) return { value: { __truncated: 'depth>8' }, count: 0 }
  if (config === null || typeof config !== 'object') {
    if (typeof config === 'string') {
      const result = redactText(config, extraPaths)
      return { value: result.text, count: result.count }
    }
    return { value: config, count: 0 }
  }
  if (Array.isArray(config)) {
    let count = 0
    const value = config.map((item) => {
      const result = redactConfig(item, extraPaths, depth + 1)
      count += result.count
      return result.value
    })
    return { value, count }
  }
  let count = 0
  const value: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(config as Record<string, unknown>)) {
    if (isSecretKey(key)) {
      value[key] = '***'
      count += 1
      continue
    }
    const result = redactConfig(raw, extraPaths, depth + 1)
    value[key] = result.value
    count += result.count
  }
  return { value, count }
}

/** 只读文件尾部（避免整份读入）；短读时只取实际读到的字节，不写未初始化内存 */
function readTail(file: string, maxBytes = 256 * 1024): string {
  try {
    const size = statSync(file).size
    if (size <= maxBytes) return readFileSync(file, 'utf8')
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.allocUnsafe(maxBytes)
      const bytesRead = readSync(fd, buffer, 0, maxBytes, size - maxBytes)
      if (!bytesRead || bytesRead <= 0) return ''
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

function lastLines(text: string, maxLines: number): string[] {
  if (!text) return []
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-maxLines)
}

function listLogFiles(dir: string, maxFiles: number): string[] {
  const found: string[] = []
  const walk = (current: string, depth: number): void => {
    try {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          if (depth > 0) walk(full, depth - 1)
        } else if (/\.log(?:\.\d+)?$/i.test(entry.name)) {
          found.push(full)
        }
      }
    } catch {
      /* 目录不可读时跳过 */
    }
  }
  walk(dir, 1)
  return found
    .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxFiles)
    .map((item) => item.path)
}

/** entry 名白名单：只留字母数字点下划线横线与 /，防跨平台解压器把反斜杠当目录 */
function safeEntryName(name: string): string {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .map((part) => part.replace(/[^A-Za-z0-9._-]/g, '_'))
    .join('/')
}

export function createSupportBundle(deps: SupportBundleDeps) {
  const now = deps.now ?? (() => Date.now())
  const maxLogLines = deps.maxLogLines ?? 50
  const maxLogFiles = deps.maxLogFiles ?? 3
  const maxAuditLines = deps.maxAuditLines ?? 100

  function collect(options: SupportBundleOptions = {}): {
    entries: SupportBundleEntry[]
    redactions: number
    logFiles: number
    auditLines: number
    includesTelemetry: boolean
    includesLogs: boolean
  } {
    const includeLogs = options.includeLogs === true
    // 诊断标识：旧调用方不传 → meta.json / README 与旧版逐字节一致；非法形态整项丢弃
    const traceId = safeTraceValue(options.traceId)
    const runId = safeTraceValue(options.runId)
    const dataDir = deps.dataDir()
    const home = process.env.USERPROFILE || process.env.HOME || ''
    const extraPaths = [dataDir, home].filter(Boolean)
    const entries: SupportBundleEntry[] = []
    const sections: string[] = []
    const omitted: string[] = []
    let redactions = 0
    let logFiles = 0
    let auditLines = 0
    let includesTelemetry = false

    entries.push({
      name: 'meta.json',
      content: JSON.stringify(
        {
          bundleVersion: 1,
          generatedAt: new Date(now()).toISOString(),
          appVersion: deps.appVersion,
          platform: deps.platform,
          arch: deps.arch,
          node: deps.nodeVersion,
          electron: deps.electronVersion,
          includeLogs,
          ...(traceId ? { traceId } : {}),
          ...(runId ? { runId } : {}),
          redaction: 'keys/paths/emails/phones replaced; logs are opt-in and tail-only'
        },
        null,
        2
      )
    })
    sections.push('meta.json')

    try {
      const redacted = redactConfig(deps.getConfig(), extraPaths)
      redactions += redacted.count
      entries.push({ name: 'config.redacted.json', content: JSON.stringify(redacted.value, null, 2) })
      sections.push('config.redacted.json')
    } catch (error) {
      const redacted = redactText(`读取配置失败：${String(error)}`, extraPaths)
      redactions += redacted.count
      entries.push({ name: 'config.redacted.json', content: JSON.stringify({ error: redacted.text }) })
      sections.push('config.redacted.json')
    }

    if (includeLogs) {
      for (const file of listLogFiles(join(dataDir, 'logs'), maxLogFiles)) {
        const lines = lastLines(readTail(file), maxLogLines)
        if (!lines.length) continue
        // 疑似正文行整行替换（日志里 raw_params/content 是笔记原文）
        const cleaned = lines.map((line) => {
          if (!LOG_CONTENT_LINE.test(line)) return line
          redactions += 1
          return '<REDACTED_LINE: 疑似会话/正文内容>'
        })
        const redacted = redactText(cleaned.join('\n'), extraPaths)
        redactions += redacted.count
        const name = `logs/${safeEntryName(basename(dirname(file)))}-${safeEntryName(basename(file))}`
        entries.push({ name, content: redacted.text })
        logFiles += 1
      }
      if (logFiles > 0) sections.push('logs/*')
      else omitted.push('logs（没有可读日志）')
    } else {
      omitted.push('logs（默认不含：可能含会话/笔记正文）')
    }

    try {
      const auditPath = join(dataDir, 'plugin-audit.log')
      const tail = lastLines(readTail(auditPath), maxAuditLines)
      if (tail.length) {
        auditLines = tail.length
        const redacted = redactText(tail.join('\n'), extraPaths)
        redactions += redacted.count
        entries.push({ name: 'plugin-audit.tail.jsonl', content: redacted.text })
        sections.push('plugin-audit.tail.jsonl')
      } else {
        omitted.push('plugin-audit（无文件/为空）')
      }
    } catch {
      omitted.push('plugin-audit（读取失败）')
    }

    if (deps.getTelemetrySummary) {
      try {
        const summary = deps.getTelemetrySummary()
        if (summary !== undefined) {
          // summary 现在含 provider/model 自由文本：进包前同样过脱敏（不假设白名单字段一定安全）
          const redacted = redactText(JSON.stringify(summary, null, 2), extraPaths)
          redactions += redacted.count
          entries.push({ name: 'telemetry.summary.json', content: redacted.text })
          includesTelemetry = true
          sections.push('telemetry.summary.json')
        }
      } catch {
        omitted.push('telemetry.summary（读取失败）')
      }
    } else {
      omitted.push('telemetry.summary（未启用）')
    }

    entries.push({
      name: 'README.txt',
      content: [
        'umiClaw 诊断包（bundleVersion=1）',
        '',
        `包含：${sections.join('、') || '（仅说明）'}`,
        `未包含：${omitted.join('；') || '无'}`,
        '',
        '已做常规脱敏：API Key/Token/密码/Authorization/Cookie/JWT/PEM、绝对路径、邮箱、手机号。',
        '注意：这是"默认脱敏"，不保证覆盖所有未知格式；日志/审计里仍可能有业务文本或可识别信息，',
        '发送给他人前请自己打开 zip 逐项确认。',
        '',
        ...(traceId || runId
          ? [
              `诊断标识：${[
                traceId ? `traceId=${traceId}` : '',
                runId ? `runId=${runId}` : ''
              ]
                .filter(Boolean)
                .join('；')}`,
              ''
            ]
          : []),
        `includeLogs=${includeLogs}；生成时间：${new Date(now()).toISOString()}`
      ].join('\n')
    })

    return { entries, redactions, logFiles, auditLines, includesTelemetry, includesLogs: includeLogs }
  }

  /** 生成 zip（临时文件 + rename，失败清理）；返回条目/字节/脱敏计数 */
  function build(zipPath: string, options: SupportBundleOptions = {}): SupportBundleResult {
    const collected = collect(options)
    mkdirSync(dirname(zipPath), { recursive: true })
    const temp = `${zipPath}.tmp-${process.pid}`
    try {
      const zip = new AdmZip()
      for (const entry of collected.entries) zip.addFile(safeEntryName(entry.name), Buffer.from(entry.content, 'utf8'))
      zip.writeZip(temp)
      renameSync(temp, zipPath)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // 清理失败不掩盖原始错误
      }
      throw error
    }
    let bytes = 0
    try {
      bytes = statSync(zipPath).size
    } catch {
      bytes = 0
    }
    return {
      zipPath,
      entries: collected.entries.map((entry) => safeEntryName(entry.name)),
      bytes,
      redactions: collected.redactions,
      logFiles: collected.logFiles,
      auditLines: collected.auditLines,
      includesTelemetry: collected.includesTelemetry,
      includesLogs: collected.includesLogs
    }
  }

  return { collect, build }
}
