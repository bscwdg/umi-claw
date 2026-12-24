// electron/main/agents/harness.ts —— 外部 ACP harness 状态检测与初始化（当前仅 DSH）
//
// 为什么单独：OpenClaw acpx 只负责“把命令接进来”，DSH 能不能真正工作还取决于
// 本机 dsh 的 acp profile、provider/model 与鉴权。这里读取 DSH 自己的配置/凭据
// 判断状态（不写 openclaw.json；`--dump-config` 可能触发 DSH 自身规范化 profile 文件）；
// 初始化只写 DSH acp profile 的 provider/model。
// 验收通过注入 run/probe/readText/writeText 打真源码，不连接真实 DSH。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { CliRunResult } from '../services/openClawCli'
import { createCommandExists, findExecutableOnPath } from './acp'
import type {
  AcpHarnessAuthState,
  AcpHarnessInitResultView,
  AcpHarnessStatusView
} from './types'

export interface AcpHarnessTarget {
  id: string
  command: string
  args: string[]
  detected: boolean
  /** acpx 运行时 DSH 的 invocation cwd（agent workspace），用于读 <cwd>/.env 与探针 cwd */
  workspace?: string
}

export interface AcpHarnessClient {
  detect(target: AcpHarnessTarget): Promise<AcpHarnessStatusView | null>
  initialize(target: AcpHarnessTarget): Promise<AcpHarnessInitResultView | null>
}

export interface AcpProbeResult {
  agentInfo: { name?: string; version?: string }
  authMethods: string[]
  current: { provider: string; model: string } | null
  models: Array<{ provider: string; model: string }>
}

export interface AcpHarnessClientOptions {
  commandExists?: (command: string) => boolean
  findCommand?: (command: string) => string | null
  run?: (command: string, args: string[], timeoutMs?: number) => Promise<CliRunResult>
  probe?: (
    command: string,
    args: string[],
    cwd: string,
    timeoutMs?: number
  ) => Promise<AcpProbeResult>
  readText?: (path: string) => string | null
  writeText?: (path: string, content: string) => void
  removeText?: (path: string) => void
  env?: (name: string) => string | undefined
  homeDir?: () => string
  cwd?: () => string
}

export interface DshCredentialsState {
  account: boolean
  apiKey: boolean
}

export interface DshModelConfig {
  provider?: string
  model?: string
  disabled?: boolean
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function stripInlineComment(value: string): string {
  if (value.trim().startsWith('#')) return ''
  return value.replace(/\s+#.*$/, '')
}

/** 引号感知的标量解析：引号内 # 不当注释，未加引号才按「空白+#」截断 */
function parseYamlScalar(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]
    let out = ''
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        out += trimmed[i + 1]
        i += 1
        continue
      }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") {
        out += "'"
        i += 1
        continue
      }
      if (ch === quote) return out
      out += ch
    }
    return stripInlineComment(trimmed).trim()
  }
  return stripInlineComment(trimmed).trim()
}

interface ParsedDshEntry {
  provider?: string
  model?: string
  apiKeyEnv?: string
  disabled?: boolean
}

/** 解析 dump 中指定 id 的 config 字段（acp / llm-deepseek）。 */
function parseDshEntryFields(text: string, targetId: string): ParsedDshEntry {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  interface EntryState extends ParsedDshEntry {
    id: string
    entryIndent: number
    entryFieldIndent: number | null
    inConfig: boolean
    configIndent: number
    configFieldIndent: number | null
  }
  let current: EntryState | null = null
  const matched: EntryState[] = []
  const finish = (): void => {
    if (current && current.id === targetId) matched.push(current)
    current = null
  }
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const idMatch = line.match(/^(\s*)-\s+id:\s*(.+?)\s*$/)
    if (idMatch && (!current || indent <= current.entryIndent)) {
      finish()
      current = {
        id: parseYamlScalar(idMatch[2]),
        entryIndent: indent,
        entryFieldIndent: null,
        inConfig: false,
        configIndent: -1,
        configFieldIndent: null
      }
      continue
    }
    // 其它字段开头的列表项（例如 `- name:`）同样是新条目边界，避免把下一条的 config 漏进当前条目
    if (current && indent <= current.entryIndent && /^\s*-\s+/.test(line)) {
      finish()
      continue
    }
    if (!current) continue
    if (indent <= current.entryIndent) continue
    if (current.entryFieldIndent === null) {
      current.entryFieldIndent = indent
    }
    if (indent === current.entryFieldIndent) {
      const entryField = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
      if (!entryField) continue
      if (entryField[1] === 'disabled') {
        const value = parseYamlScalar(entryField[2])
        if (value === 'true') current.disabled = true
        else if (value === 'false') current.disabled = false
        else if (value.startsWith('!!js')) {
          // DSH 的 !!js 表达式可能嵌套在 dump 里；无法求值时按禁用处理（fail-closed，不自动改配置）
          const literal = value.match(/^!!js\s+['"]?(true|false)['"]?$/)
          current.disabled = literal ? literal[1] === 'true' : true
        }
        current.inConfig = false
        continue
      }
      if (entryField[1] === 'config' && /^(?:#.*)?$/.test(entryField[2].trim())) {
        current.inConfig = true
        current.configIndent = indent
        current.configFieldIndent = null
        continue
      }
      current.inConfig = false
      continue
    }
    if (!current.inConfig || indent <= current.configIndent) continue
    if (current.configFieldIndent === null) {
      current.configFieldIndent = indent
    }
    if (indent !== current.configFieldIndent) continue
    const field = trimmed.match(/^(provider|model|apiKeyEnv):\s*(.*)$/)
    if (!field) continue
    const value = parseYamlScalar(field[2])
    if (!value) continue
    if (field[1] === 'provider') current.provider = value
    else if (field[1] === 'model') current.model = value
    else current.apiKeyEnv = value
  }
  finish()
  const entry = matched.at(-1)
  if (!entry) return {}
  return {
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    ...(entry.disabled === true ? { disabled: true } : {})
  }
}

/** 解析 `dsh --profile acp --dump-config` 中 acp 条目的 provider/model/disabled。 */
export function parseDshConfigDump(text: string): DshModelConfig {
  const entry = parseDshEntryFields(text, 'acp')
  return {
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.disabled ? { disabled: true } : {})
  }
}

/** 解析 `dsh --profile acp --dump-config` 中 llm-deepseek 条目的 apiKeyEnv。 */
export function parseDshApiKeyEnv(text: string): string | undefined {
  return parseDshEntryFields(text, 'llm-deepseek').apiKeyEnv
}

function isNonEmptyScalar(value: string): boolean {
  const trimmed = stripQuotes(value).trim()
  return Boolean(trimmed) && trimmed !== '~' && trimmed.toLowerCase() !== 'null'
}

/** 只读凭据文件的键名/kind，绝不读取/返回具体密钥值。 */
export function parseDshCredentials(
  text: string,
  apiKeyName = 'DEEPSEEK_API_KEY'
): DshCredentialsState {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  let section: 'records' | 'refs' | null = null
  let childIndent: number | null = null
  let currentRecord: string | null = null
  let currentRecordKind: string | null = null
  let currentRecordFieldIndent: number | null = null
  let account = false
  let apiKey = false
  const finishRecord = (): void => {
    if (
      currentRecord === 'deepseek-account-platform/default' &&
      currentRecordKind === 'grant'
    ) {
      account = true
    }
  }
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      finishRecord()
      currentRecord = null
      currentRecordKind = null
      currentRecordFieldIndent = null
      childIndent = null
      const top = line.match(/^([A-Za-z0-9_-]+):\s*(?:#.*)?$/)
      section = top
        ? top[1] === 'records'
          ? 'records'
          : top[1] === 'refs'
            ? 'refs'
            : null
        : null
      continue
    }
    if (!section) continue
    if (childIndent === null) childIndent = indent
    if (indent === childIndent) {
      if (line.trimStart().startsWith('-')) continue
      finishRecord()
      const child = line.trimStart().match(/^([^\s#][^:]*):(.*)$/)
      if (!child) {
        currentRecord = null
        currentRecordKind = null
        continue
      }
      const key = stripQuotes(child[1])
      if (section === 'records') {
        currentRecord = key
        currentRecordKind = null
        currentRecordFieldIndent = null
      } else {
        currentRecord = null
        currentRecordKind = null
        currentRecordFieldIndent = null
        if (key === apiKeyName && isNonEmptyScalar(stripInlineComment(child[2]).trim())) {
          apiKey = true
        }
      }
      continue
    }
    if (indent < childIndent) continue
    if (section === 'records' && currentRecord === 'deepseek-account-platform/default') {
      if (currentRecordFieldIndent === null) currentRecordFieldIndent = indent
      if (indent !== currentRecordFieldIndent) continue
      const kindMatch = line.trimStart().match(/^kind:\s*(.+)$/)
      if (kindMatch) currentRecordKind = stripQuotes(stripInlineComment(kindMatch[1]))
    }
  }
  finishRecord()
  return { account, apiKey }
}

type DotenvKeyState = 'absent' | 'empty' | 'set'

function dotenvKeyState(text: string, key: string): DotenvKeyState {
  let state: DotenvKeyState = 'absent'
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match || match[1] !== key) continue
    state = isNonEmptyScalar(stripInlineComment(match[2]).trim()) ? 'set' : 'empty'
  }
  return state
}

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : JSON.stringify(value)
}

/**
 * 把 provider/model 写入 DSH acp profile 的 cordis.patch.yml。
 * - 无 acp 条目：移除空列表 `[]` 后追加；
 * - 已有只含 id/config/provider/model 的 acp 条目：替换；
 * - 已有带其它字段的自定义 acp 条目：返回 null，拒绝覆盖用户配置。
 */
export function applyDshAcpModelPatch(
  existing: string | null | undefined,
  provider: string,
  model: string
): string | null {
  const lines = String(existing ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const block = [
    '- id: acp',
    '  config:',
    `    provider: ${yamlScalar(provider)}`,
    `    model: ${yamlScalar(model)}`
  ]
  const acpIdLines: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (/(?:^|[^A-Za-z0-9_-])id:\s*['"]?acp['"]?(?=[\s}\],#]|$)/.test(lines[i])) {
      acpIdLines.push(i)
    }
  }
  if (acpIdLines.length > 1) return null
  if (acpIdLines.length === 1) {
    const start = acpIdLines[0]
    // 非顶层、带引号/行内注释或其它形状的 acp 条目一律拒绝，避免写出重复覆盖。
    if (!/^-\s+id:\s*acp\s*$/.test(lines[start])) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^-\s+/.test(lines[i])) {
        end = i
        break
      }
    }
    const custom = lines.slice(start, end).some((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      return !/^(?:-\s+id:\s+acp|config:|provider:\s+(?:"[^"]*"|'[^']*'|[^\s#]+)|model:\s+(?:"[^"]*"|'[^']*'|[^\s#]+))$/.test(
        trimmed
      )
    })
    if (custom) return null
    const next = [...lines.slice(0, start), ...block, ...lines.slice(end)]
    return `${next.join('\n').replace(/\n+$/, '')}\n`
  }
  // 没有 acp 条目时只允许空列表或顶层 YAML 列表；顶层 mapping/文档标记直接拒绝。
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const bare = stripInlineComment(trimmed)
    if (bare === '[]' || bare.startsWith('-')) continue
    if (line.length === line.trimStart().length) return null
  }
  const filtered = lines.filter((line) => {
    if (line.length !== line.trimStart().length) return true
    return stripInlineComment(line.trim()) !== '[]'
  })
  while (filtered.length && filtered[filtered.length - 1].trim() === '') filtered.pop()
  const head = filtered.join('\n')
  return `${head ? `${head}\n` : ''}${block.join('\n')}\n`
}

const DIAGNOSTIC_TEXT_MAX_CHARS = 360
const STDERR_BUFFER_MAX_BYTES = 32 * 1024
const STDERR_SUMMARY_MAX_CHARS = 200

/**
 * ACP 诊断脱敏（探针错误与 stderr 摘要共用同一规则，避免两套正则网眼不一致）。
 * 不变量：任何长度截断都必须发生在本函数之后——脱敏后密钥只剩 *** 或 Bearer *** 短占位符，
 * 之后再 slice 也只会切到占位符，不可能切出半截密钥。
 */
// 赋值/Bearer 用「正则定位关键字 + 线性字符扫描值边界」，不用多分支贪婪正则：后者在未闭合引号场景
// 会把下一字段的开引号误当闭引号、连下一字段的 key= 前缀一起吞掉，导致下一值失去上下文而漏脱敏。
const SECRET_KEYWORD_RE =
  /(?<![A-Za-z0-9_])((?:[A-Za-z0-9]+_)*(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|bearer|authorization))(?![A-Za-z0-9_-])/gi
const SCHEME_VALUE_RE = /^(?:Bearer|Basic|token)[ \t]+/i

function isSpaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t'
}

function skipSpaceChars(text: string, start: number): number {
  let p = start
  while (p < text.length && isSpaceChar(text[p])) p += 1
  return p
}

/**
 * 闭引号之后紧跟的必须是结构边界（空白、逗号、}、]、相邻引号或文末），
 * 否则该引号只是串内拼接引号（典型如外层再包一层引号产生的 ""KEY"" / ""KEY"），不能当空串 "" 提前闭合。
 */
function isAfterQuoteBoundary(text: string, idx: number): boolean {
  if (idx >= text.length) return true
  const ch = text[idx]
  // 注意不含 ; ) | \：误判为闭引号的代价只是把这几个标点一并遮进 ***（过遮），
  // 而切早会让后面紧跟的密钥体裸露。分隔主要靠空白与 JSON 结构括号/逗号。
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === ',' ||
    ch === '}' ||
    ch === ']' ||
    ch === '"' ||
    ch === "'"
  )
}

/** 从值起点 k 计算值结束位置（不含后续分隔符）：支持裸引号与转义引号 \" 两种值；未闭合兜底到行尾；裸值到空白或 , } ] ; 为止 */
function valueEndAt(text: string, k: number, lineEnd: number): number {
  if (k >= lineEnd) return k
  const first = text[k]
  // 转义 JSON 字符串值（形如 \"...\"）：闭引号是成对的 \"，闭引号后同样需结构边界；未闭合遮到行尾
  if (first === '\\' && (text[k + 1] === '"' || text[k + 1] === "'")) {
    const quote = text[k + 1]
    let p = k + 2
    while (p < lineEnd) {
      if (text[p] === '\\') {
        if (text[p + 1] === quote && isAfterQuoteBoundary(text, p + 2)) return p + 2
        p += 2
        continue
      }
      if (text[p] === quote && isAfterQuoteBoundary(text, p + 1)) return p + 1
      p += 1
    }
    return lineEnd
  }
  if (first === '"' || first === "'") {
    let p = k + 1
    while (p < lineEnd) {
      const ch = text[p]
      if (ch === '\\' && p + 1 < lineEnd) {
        p += 2
        continue
      }
      if (ch === first && isAfterQuoteBoundary(text, p + 1)) return p + 1
      p += 1
    }
    // 未闭合引号：直接遮到行尾（宁可把同行后续内容一并遮住，也绝不因猜字段边界切早而漏出密钥）
    return lineEnd
  }
  let p = k
  while (p < lineEnd) {
    const ch = text[p]
    // 逗号/括号/分号也是 JSON/紧凑参数结构分隔符：停在它们之前，保证二次脱敏幂等（不把 ,code=... 根因吞进 ***）
    if (isSpaceChar(ch) || ch === '\n' || ch === '\r' || ch === ',' || ch === '}' || ch === ']' || ch === ';') break
    p += 1
  }
  return p
}

/** 扫描脱敏 Authorization/Bearer/key=value：每次从已遮掉的值末尾继续（lastIndex=cursor），绝不回头二次匹配 */
function maskAssignmentsAndTokens(text: string): string {
  let out = ''
  let cursor = 0
  SECRET_KEYWORD_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SECRET_KEYWORD_RE.exec(text)) !== null) {
    if (m.index < cursor) continue
    const keyword = m[1]
    const lower = keyword.toLowerCase()
    const afterKey = m.index + m[0].length
    const nl = text.indexOf('\n', afterKey)
    const lineEnd = nl < 0 ? text.length : nl
    let valueStart = -1
    let replacement = ''

    if (lower === 'bearer') {
      const p = skipSpaceChars(text, afterKey)
      if (p > afterKey && p < lineEnd) {
        valueStart = p
        replacement = 'Bearer ***'
      }
    }
    // 通用 :/= 赋值分支（同时兜底非 header 形态的 bearer= / "bearer": ...）
    if (valueStart < 0) {
      // 键名后允许闭合引号（"token": 或 \"token\" 的尾部）
      let p = afterKey
      if (text.startsWith('\\"', p) || text.startsWith("\\'", p)) p += 2
      else if (text[p] === '"' || text[p] === "'") p += 1
      p = skipSpaceChars(text, p)
      if (text[p] === ':' || text[p] === '=') {
        p = skipSpaceChars(text, p + 1)
        if (p < lineEnd) {
          valueStart = p
          if (lower === 'authorization') {
            replacement = 'Authorization=***'
            // Authorization: Bearer xxx 需把 scheme 与其后的 token 一起遮住（裸 token 分支到空白会停）
            const scheme = SCHEME_VALUE_RE.exec(text.slice(p, lineEnd))
            if (scheme) {
              valueStart = skipSpaceChars(text, p + scheme[0].length)
              if (valueStart >= lineEnd) valueStart = p
            }
          } else if (lower === 'bearer') {
            replacement = 'Bearer ***'
          } else {
            replacement = `${keyword}=***`
          }
        }
      }
    }

    if (valueStart < 0) {
      // 非赋值/非 Bearer 普通文本（如 'token is ...'）：原样保留到关键字末尾，游标推进防死循环
      out += text.slice(cursor, afterKey)
      cursor = afterKey
      SECRET_KEYWORD_RE.lastIndex = cursor
      continue
    }
    // 若替换区间为空或 valueEnd<=valueStart 至少推进到关键字末尾
    const end = Math.max(valueEndAt(text, valueStart, lineEnd), valueStart)
    const spanEnd = Math.max(end, afterKey)
    out += text.slice(cursor, m.index) + replacement
    cursor = spanEnd
    SECRET_KEYWORD_RE.lastIndex = cursor
  }
  return out + text.slice(cursor)
}

export function redactAcpDiagnosticText(text: string): string {
  // 不做任何原文引号改写：转义 JSON 的 \" 键/值分隔由扫描器原生识别，避免前处理误把值内 \" 变成真闭引号。
  return maskAssignmentsAndTokens(String(text ?? ''))
    .replace(/(?<![A-Za-z0-9_])(?:sk|ark)-[^\s"']+/g, '***')
    .replace(
      /(?<![A-Za-z0-9_])(?:sk|rk)_live_[A-Za-z0-9]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|xox[baprs]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
      '***'
    )
}

function errorText(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error ?? '')
  // 保尾截断而非前截：根因错误码/模型名通常在最后一行末尾，前截 200 会把它切掉
  const clean = redactAcpDiagnosticText(raw).replace(/\s+/g, ' ').trim()
  return clean.length > DIAGNOSTIC_TEXT_MAX_CHARS
    ? clean.slice(-DIAGNOSTIC_TEXT_MAX_CHARS).trim()
    : clean
}

/**
 * 从原始 stderr 字节尾部生成摘要：
 * 1) 若环形缓冲发生过截断，先跳过窗口第一个值边界字节（空白/引号/逗号/分号/括号）——跳过部分已完全不在输出里，
 *    保留部分从完整 token 起点开始；若 32KB 内连一个边界字节都没有则返回空摘要，绝不带残缺 token；
 * 2) 解码兼容 UTF-8 与 Windows cmd.exe 的 OEM（GBK/CP936）报错；
 * 3) 先整段脱敏、压缩空白，最后才保留末尾 200 字符。
 */
function summarizeStderrTail(raw: Buffer, truncated: boolean): string {
  let buf = raw
  if (truncated && buf.length > 0) {
    let start = -1
    for (let i = 0; i < buf.length; i += 1) {
      const byte = buf[i]
      // 空白 + 引号/逗号/分号/括号等值结束边界：跳到第一个边界之后，丢弃窗口开头的残缺 token；
      // 紧凑 JSON 无空格时引号/逗号同样能把窗口首的半截密钥整段跳过。
      const isBoundary =
        byte === 32 ||
        byte === 9 ||
        byte === 10 ||
        byte === 13 ||
        byte === 34 ||
        byte === 39 ||
        byte === 44 ||
        byte === 59 ||
        byte === 93 ||
        byte === 125
      if (isBoundary) {
        start = i + 1
        break
      }
    }
    // 32KB 内连一个值边界都没有（超长无分隔连续串）：宁可不显示 stderr 摘要，也绝不带残缺 token
    if (start < 0) return ''
    buf = buf.subarray(start)
  }
  if (!buf.length) return ''
  // 0x0A 在 UTF-8 与 GBK 的多字节序列里都不会出现，按字节切行绝对安全；
  // 逐行独立 UTF-8 → GBK 回退，兼容 Node(UTF-8) 与 cmd.exe(GBK) 混流输出不乱码。
  const lines: string[] = []
  let lineStart = 0
  for (let i = 0; i <= buf.length; i += 1) {
    if (i !== buf.length && buf[i] !== 10) continue
    const slice = buf.subarray(lineStart, i)
    lineStart = i + 1
    if (!slice.length) continue
    let text = slice.toString('utf8')
    if (text.includes('\uFFFD')) {
      try {
        const gbk = new TextDecoder('gbk').decode(slice)
        if (!gbk.includes('\uFFFD')) text = gbk
      } catch {
        /* TextDecoder('gbk') 不可用时保留 UTF-8 结果 */
      }
    }
    lines.push(text)
  }
  // 若密钥跨行（极端 base64 换行）也先拼回再脱敏；截断一律放在脱敏之后
  const redacted = redactAcpDiagnosticText(lines.join('\n')).replace(/\s+/g, ' ').trim()
  if (!redacted) return ''
  return redacted.length > STDERR_SUMMARY_MAX_CHARS
    ? redacted.slice(-STDERR_SUMMARY_MAX_CHARS).trim()
    : redacted
}

function quoteCmdArg(value: string): string {
  if (value === '') return '""'
  if (!/[\s"&|<>^()%!]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

function spawnHarnessCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv }
): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') {
    // Windows 上 npm 全局命令是 .cmd；通过 cmd.exe 启动，避免 spawn 直接 EINVAL。
    const line = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(' ')
    // /s 要求整串再包一层引号；windowsVerbatimArguments 防止 Node 二次转义导致含空格路径失败。
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: true,
      windowsHide: true
    })
  }
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true
  })
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (process.platform === 'win32' && child.pid) {
    // 只杀 cmd 包装进程会留下真正的 dsh 子进程，按进程树终止。
    const fallback = (): void => {
      try {
        child.kill()
      } catch {
        /* 进程可能已退出 */
      }
    }
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    })
    killer.on('error', fallback)
    killer.on('close', (code) => {
      if (code !== 0) fallback()
    })
    return
  }
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM')
    else child.kill()
  } catch {
    try {
      child.kill()
    } catch {
      /* 进程可能已退出 */
    }
  }
}

function runHarnessCommand(
  command: string,
  args: string[],
  timeoutMs = 30_000
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnHarnessCommand(command, args, {})
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: errorText(error) })
      return
    }
    try {
      child.stdin.end()
    } catch {
      /* stdin 可能已关闭 */
    }
    let stdout = ''
    let stderr = ''
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let settled = false
    const finish = (result: CliRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish({ code: -1, stdout, stderr: `${stderr}\n执行超时`.trim() })
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 2_000_000) stdout += outDecoder.write(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 20_000) stderr += errDecoder.write(chunk)
    })
    child.on('error', (error) => finish({ code: -1, stdout, stderr: errorText(error) }))
    child.on('close', (code) => {
      stdout += outDecoder.end()
      stderr += errDecoder.end()
      finish({ code: code ?? -1, stdout, stderr })
    })
  })
}

function parseModelValue(value: unknown): { provider: string; model: string } | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string' &&
        parsed[0] &&
        parsed[1]
      ) {
        return { provider: parsed[0], model: parsed[1] }
      }
    } catch {
      return null
    }
  }
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const provider = trimmed.slice(0, slash).trim()
    const model = trimmed.slice(slash + 1).trim()
    if (provider && model) return { provider, model }
  }
  return null
}

function collectModelValues(options: unknown, out: Array<{ provider: string; model: string }>): void {
  if (!Array.isArray(options)) return
  for (const item of options) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const parsed = parseModelValue(record.value)
      if (parsed) out.push(parsed)
      if (Array.isArray(record.options)) collectModelValues(record.options, out)
    }
  }
}

// 一个预算要包住 DSH 冷启动整棵插件树 + initialize + session/new（含联网拉模型列表）+ session/close；
// 本机 IO 抖动或模型列表请求慢时 30s 偶发不够，放宽到 60s 减少冷启动被超时强杀的假失败。
const ACP_PROBE_TIMEOUT_MS = 60_000

// 导出供验收直接用本地 fake ACP 子进程打真探针（短 timeoutMs 测超时分支，不等 60s）
export function probeAcpHarness(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = ACP_PROBE_TIMEOUT_MS
): Promise<AcpProbeResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnHarnessCommand(command, args, { cwd })
    } catch (error) {
      reject(new Error(errorText(error) || '启动 ACP harness 失败'))
      return
    }
    let buffer = ''
    const decoder = new StringDecoder('utf8')
    // stderr 只留原始字节末尾 32KB 环形缓冲；脱敏推迟到生成摘要时对整段统一做（见 summarizeStderrTail）
    let stderrBytes = Buffer.alloc(0)
    let stderrTruncated = false
    let settled = false
    let nextId = 1
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >()
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const waiter of pending.values()) waiter.reject(error)
      pending.clear()
      killProcessTree(child)
      reject(error)
    }
    const finish = (value: AcpProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const waiter of pending.values()) waiter.reject(new Error('ACP 探针已结束'))
      pending.clear()
      try {
        child.stdin.end()
      } catch {
        /* stdin 可能已关闭 */
      }
      killProcessTree(child)
      resolve(value)
    }
    const timer = setTimeout(() => {
      const summary = summarizeStderrTail(stderrBytes, stderrTruncated)
      fail(
        new Error(
          summary
            ? `ACP 握手超时（${Math.round(timeoutMs / 1000)}s），stderr 末尾：${summary}`
            : `ACP 握手超时（${Math.round(timeoutMs / 1000)}s）`
        )
      )
    }, timeoutMs)
    const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      new Promise((resolveRequest, rejectRequest) => {
        const id = nextId++
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        } catch (error) {
          pending.delete(id)
          rejectRequest(new Error(errorText(error) || '写入 ACP 请求失败'))
        }
      })
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk)
      if (buffer.length > 2_000_000) {
        fail(new Error('ACP harness 输出过大'))
        return
      }
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        let message: Record<string, unknown>
        try {
          message = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (typeof message.id !== 'number') continue
        const waiter = pending.get(message.id)
        if (!waiter) continue
        pending.delete(message.id)
        const error = message.error as { message?: unknown } | undefined
        if (error) {
          waiter.reject(
            new Error(
              typeof error.message === 'string' && error.message.trim()
                ? errorText(error.message)
                : 'ACP harness 返回错误'
            )
          )
        } else {
          waiter.resolve(message.result)
        }
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const combined = Buffer.concat([stderrBytes, chunk])
      stderrBytes =
        combined.length > STDERR_BUFFER_MAX_BYTES
          ? combined.subarray(combined.length - STDERR_BUFFER_MAX_BYTES)
          : combined
      if (combined.length > STDERR_BUFFER_MAX_BYTES) stderrTruncated = true
    })
    child.stdin.on('error', () => {
      /* harness 提前退出时 stdin 可能 EPIPE；由 close/error 统一收口 */
    })
    child.on('error', (error) => fail(new Error(errorText(error) || '启动 ACP harness 失败')))
    child.on('close', (code) => {
      if (settled) return
      const summary = summarizeStderrTail(stderrBytes, stderrTruncated)
      const exitPart = typeof code === 'number' ? `退出码 ${code}` : ''
      const detail = [exitPart, summary ? `stderr 末尾：${summary}` : '']
        .filter(Boolean)
        .join('，')
      fail(new Error(detail ? `ACP harness 提前退出（${detail}）` : 'ACP harness 提前退出'))
    })

    void (async () => {
      try {
        const initialized = (await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'umi-acp-probe', version: '1.0.0' }
        })) as {
          agentInfo?: { name?: unknown; version?: unknown }
          authMethods?: unknown
        }
        const created = (await request('session/new', {
          cwd,
          mcpServers: []
        })) as {
          sessionId?: unknown
          configOptions?: unknown
        }
        let sessionId: string | undefined
        if (typeof created.sessionId === 'string' && created.sessionId) {
          sessionId = created.sessionId
        }
        const modelOption = Array.isArray(created.configOptions)
          ? (created.configOptions as Array<Record<string, unknown>>).find(
              (option) => option.id === 'model' || option.category === 'model'
            )
          : undefined
        const models: Array<{ provider: string; model: string }> = []
        if (modelOption) collectModelValues(modelOption.options, models)
        const uniqueModels = models.filter(
          (item, index, list) =>
            list.findIndex(
              (other) => other.provider === item.provider && other.model === item.model
            ) === index
        )
        const current = modelOption ? parseModelValue(modelOption.currentValue) : null
        const authMethods = Array.isArray(initialized.authMethods)
          ? initialized.authMethods
              .map((item) => {
                if (item && typeof item === 'object') {
                  const id = (item as Record<string, unknown>).id
                  return typeof id === 'string' ? id : ''
                }
                return ''
              })
              .filter(Boolean)
          : []
        if (sessionId) {
          try {
            await request('session/close', { sessionId })
          } catch {
            /* 关闭失败不阻断状态读取 */
          }
        }
        finish({
          agentInfo: {
            ...(typeof initialized.agentInfo?.name === 'string'
              ? { name: initialized.agentInfo.name }
              : {}),
            ...(typeof initialized.agentInfo?.version === 'string'
              ? { version: initialized.agentInfo.version }
              : {})
          },
          authMethods,
          current,
          models: uniqueModels
        })
      } catch (error) {
        fail(error instanceof Error ? error : new Error(errorText(error)))
      }
    })()
  })
}

function describeAuth(auth: DshCredentialsState): string {
  const parts: string[] = []
  if (auth.account) parts.push('已登录 DeepSeek 账号')
  if (auth.apiKey) parts.push('已配置 DEEPSEEK_API_KEY')
  if (!parts.length) return '未检测到 DeepSeek 账号登录或 DEEPSEEK_API_KEY'
  return parts.join('，')
}

function describeAuthForProvider(provider: string, auth: DshCredentialsState): string {
  if (provider === 'deepseek-official') {
    if (auth.apiKey) return '已配置 DEEPSEEK_API_KEY'
    if (auth.account) return '已登录 DeepSeek 账号，但当前模型需要 DEEPSEEK_API_KEY'
    return '未检测到 DEEPSEEK_API_KEY'
  }
  if (provider === 'deepseek-account') {
    if (auth.account) return '已登录 DeepSeek 账号'
    if (auth.apiKey) return '已配置 DEEPSEEK_API_KEY，但当前模型需要 DeepSeek 账号登录'
    return '未检测到 DeepSeek 账号登录'
  }
  return describeAuth(auth)
}

function providerAuthState(
  provider: string,
  auth: DshCredentialsState
): AcpHarnessAuthState {
  if (provider === 'deepseek-official') return auth.apiKey ? 'ready' : 'missing'
  if (provider === 'deepseek-account') return auth.account ? 'ready' : 'missing'
  return 'unknown'
}

function authHint(provider: string, auth: DshCredentialsState): string {
  if (provider === 'deepseek-official') {
    return auth.account
      ? '当前模型需要 DEEPSEEK_API_KEY；可初始化切换到已登录的 DeepSeek 账号'
      : '请在 DSH 中登录 DeepSeek 账号或配置 DEEPSEEK_API_KEY 后重试'
  }
  if (provider === 'deepseek-account') {
    return auth.apiKey
      ? '当前模型需要 DeepSeek 账号登录；可初始化切换到已配置的 API Key 模型'
      : '请在 DSH 中登录 DeepSeek 账号或配置 DEEPSEEK_API_KEY 后重试'
  }
  return '当前版本仅自动检测 DeepSeek 账号/API Key provider，请确认 DSH 模型配置'
}

function selectTargetModel(
  probe: AcpProbeResult,
  auth: DshCredentialsState
): { provider: string; model: string } | null {
  const providers = new Set(probe.models.map((item) => item.provider))
  const firstFor = (provider: string): { provider: string; model: string } | null => {
    const hit = probe.models.find((item) => item.provider === provider)
    return hit ? { provider: hit.provider, model: hit.model } : null
  }
  if (auth.account && providers.has('deepseek-account')) {
    const hit = firstFor('deepseek-account')
    if (hit) return hit
  }
  if (auth.apiKey && providers.has('deepseek-official')) {
    const hit = firstFor('deepseek-official')
    if (hit) return hit
  }
  return null
}

export function createAcpHarnessClient(options: AcpHarnessClientOptions = {}): AcpHarnessClient {
  const commandExists = options.commandExists ?? createCommandExists()
  const findCommand =
    options.findCommand ??
    ((command: string) =>
      findExecutableOnPath(command, process.env.PATH ?? '', process.platform))
  const run = options.run ?? runHarnessCommand
  const probe = options.probe ?? probeAcpHarness
  const readText =
    options.readText ??
    ((path: string): string | null => {
      try {
        return readFileSync(path, 'utf8')
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          return null
        }
        throw error
      }
    })
  const writeText =
    options.writeText ??
    ((path: string, content: string): void => {
      mkdirSync(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.umi-init.tmp`
      writeFileSync(temp, content, 'utf8')
      renameSync(temp, path)
    })
  const removeText =
    options.removeText ??
    ((path: string): void => {
      unlinkSync(path)
    })
  const env = options.env ?? ((name: string) => process.env[name])
  const homeDir = options.homeDir ?? homedir
  const cwd = options.cwd ?? (() => process.cwd())
  const verificationFailures = new Set<string>()
  const failureKey = (profileName: string, provider: string, model: string): string =>
    `${profileName}:${provider}/${model}`

  const dshHomeFor = (): string => {
    const configured = env('DSH_HOME')?.trim()
    const expandHome = (value: string): string => {
      if (value === '~') return homeDir()
      if (value.startsWith('~/') || value.startsWith('~\\')) {
        return join(homeDir(), value.slice(2))
      }
      return value
    }
    const target = configured ? expandHome(configured) : join(homeDir(), '.dsh')
    return resolve(cwd(), target)
  }
  const profileNameFromArgs = (args: string[]): string => {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--profile' && args[i + 1]?.trim()) return args[i + 1].trim()
      if (args[i].startsWith('--profile=')) {
        const value = args[i].slice('--profile='.length).trim()
        if (value) return value
      }
    }
    return 'acp'
  }
  const profileDir = (profileName: string): string =>
    join(dshHomeFor(), 'profiles', profileName)
  const profileJsonPath = (profileName: string): string =>
    join(profileDir(profileName), 'package.json')
  const patchPath = (profileName: string): string =>
    join(profileDir(profileName), 'cordis.patch.yml')
  const credentialsPath = (): string => join(dshHomeFor(), '.credentials.yaml')

  const readAuth = (
    apiKeyName = 'DEEPSEEK_API_KEY',
    workspace?: string
  ): DshCredentialsState => {
    const parsed = parseDshCredentials(readText(credentialsPath()) ?? '', apiKeyName)
    const processEnv = env(apiKeyName)
    // DSH 的 loadLayeredEnv 优先级：process.env > 调用 cwd .env > DSH_HOME/.env（后层不覆盖前层，
    // 空值也会锁住该变量）；不能简单 OR 各层，否则 workspace 空值 + home 有值会误报已配置。
    const workspaceState = workspace
      ? dotenvKeyState(readText(join(workspace, '.env')) ?? '', apiKeyName)
      : 'absent'
    const homeState = dotenvKeyState(readText(join(dshHomeFor(), '.env')) ?? '', apiKeyName)
    let envKeyConfigured: boolean
    if (processEnv !== undefined && processEnv.length > 0) envKeyConfigured = true
    else if (workspaceState !== 'absent') envKeyConfigured = workspaceState === 'set'
    else envKeyConfigured = homeState === 'set'
    return {
      account: parsed.account,
      // 只读 acpx 实际使用的 workspace 的 .env（与运行时 cwd 同源），不再把 dataDir/.env 算进来。
      apiKey: parsed.apiKey || envKeyConfigured
    }
  }

  const targetDetails = (
    target: AcpHarnessTarget
  ): { command: string; args: string[]; profileName: string; workspace: string } => {
    const command = target.command.trim() || 'dsh'
    const args = target.args.length ? target.args : ['--profile', 'acp']
    const workspace = target.workspace?.trim() || cwd()
    return { command, args, profileName: profileNameFromArgs(args), workspace }
  }
  const executableFor = (command: string): string => findCommand(command) ?? command

  const detectDsh = async (target: AcpHarnessTarget): Promise<AcpHarnessStatusView> => {
    const { command, args, profileName } = targetDetails(target)
    const installed = commandExists(command)
    if (!installed) {
      return {
        id: 'dsh',
        installed: false,
        profilePresent: false,
        initialized: false,
        authState: 'unknown',
        authDetail: '未检测到 dsh',
        accountLoggedIn: false,
        apiKeyConfigured: false,
        ready: false,
        hint: '未检测到 dsh；请先安装 @deepseek-ai/dsh（npm i -g @deepseek-ai/dsh）'
      }
    }
    const profilePresent = readText(profileJsonPath(profileName)) !== null
    const dotenvWorkspace = target.workspace?.trim() || undefined
    let auth = readAuth(undefined, dotenvWorkspace)
    const base = (
      currentAuth: DshCredentialsState,
      apiKeyEnv = 'DEEPSEEK_API_KEY'
    ): AcpHarnessStatusView => ({
      id: 'dsh',
      installed,
      profilePresent,
      initialized: false,
      authState: 'unknown',
      authDetail: describeAuth(currentAuth),
      accountLoggedIn: currentAuth.account,
      apiKeyConfigured: currentAuth.apiKey,
      apiKeyEnv,
      ready: false
    })
    if (!profilePresent) {
      return {
        ...base(auth),
        hint: `点击「初始化 DSH」创建 ${profileName} profile 并校验模型/认证`
      }
    }
    let dump: CliRunResult
    try {
      // 状态检测单独限时：DSH 卡住时不能拖垮整个 ACP 状态页。
      dump = await run(executableFor(command), [...args, '--dump-config'], 5000)
    } catch (error) {
      dump = { code: -1, stdout: '', stderr: errorText(error) }
    }
    if (dump.code !== 0) {
      return {
        ...base(auth),
        error: '读取 DSH 配置失败',
        hint: '请确认 `dsh --profile acp` 能在本机正常启动'
      }
    }
    const dumpText = String(dump.stdout ?? '')
    const apiKeyEnv = parseDshApiKeyEnv(dumpText) ?? 'DEEPSEEK_API_KEY'
    if (apiKeyEnv !== 'DEEPSEEK_API_KEY') auth = readAuth(apiKeyEnv, dotenvWorkspace)
    const config = parseDshConfigDump(dumpText)
    const initialized = Boolean(config.provider && config.model) && !config.disabled
    if (!config.provider || !config.model) {
      return {
        ...base(auth, apiKeyEnv),
        error: '未能从 DSH 配置解析 provider/model',
        hint: '请检查 DSH acp profile 的模型配置'
      }
    }
    const provider = config.provider
    const model = config.model
    if (config.disabled) {
      return {
        ...base(auth, apiKeyEnv),
        provider,
        model,
        acpDisabled: true,
        error: 'DSH acp 已被禁用',
        hint: '请在 DSH 配置中启用 acp 后再初始化'
      }
    }
    const authState = providerAuthState(provider, auth)
    const blocked = verificationFailures.has(failureKey(profileName, provider, model))
    return {
      ...base(auth, apiKeyEnv),
      initialized,
      provider,
      model,
      authState,
      authDetail: describeAuthForProvider(provider, auth),
      ready: authState === 'ready' && !blocked,
      ...(blocked
        ? {
            error: '上次 ACP 握手校验失败，尚未恢复',
            hint: '请点击「初始化 DSH」重新校验模型配置'
          }
        : authState !== 'ready'
          ? { hint: authHint(provider, auth) }
          : {})
    }
  }

  const failed = (
    status: AcpHarnessStatusView,
    changed: boolean,
    message: string
  ): AcpHarnessInitResultView => ({
    status,
    changed,
    ok: false,
    message
  })

  const initializeDsh = async (
    target: AcpHarnessTarget
  ): Promise<AcpHarnessInitResultView> => {
    const { command, args, profileName, workspace } = targetDetails(target)
    let status = await detectDsh(target)
    if (!status.installed) {
      return failed(status, false, '未检测到 dsh；请先安装 @deepseek-ai/dsh 后重试')
    }
    if (status.acpDisabled) {
      return failed(status, false, 'DSH acp 已被禁用；请先在 DSH 配置中启用后重试')
    }
    if (status.ready) {
      return { status, changed: false, ok: true, message: 'DSH ACP 已就绪，无需初始化' }
    }
    let changed = false
    let profileCreated = false
    if (!status.profilePresent) {
      let created: CliRunResult
      try {
        created = await run(executableFor(command), [...args, '--help'], 30_000)
      } catch (error) {
        created = { code: -1, stdout: '', stderr: errorText(error) }
      }
      let profileReady = false
      if (created.code === 0) {
        try {
          profileReady = readText(profileJsonPath(profileName)) !== null
        } catch {
          profileReady = false
        }
      }
      if (!profileReady) {
        return failed(status, false, '创建 DSH acp profile 失败，请确认 dsh 可正常执行')
      }
      profileCreated = true
      changed = true
      status = await detectDsh(target)
      if (status.acpDisabled) {
        return failed(status, changed, 'DSH acp 已被禁用；请先在 DSH 配置中启用后重试')
      }
      if (status.ready) {
        return {
          status,
          changed,
          ok: true,
          message: `已创建 DSH ${profileName} profile；DSH ACP 已就绪`
        }
      }
    }
    let probeResult: AcpProbeResult
    try {
      probeResult = await probe(executableFor(command), args, workspace, ACP_PROBE_TIMEOUT_MS)
    } catch (error) {
      const message = `DSH ACP 握手失败：${errorText(error) || '未知错误'}`
      return failed({ ...status, ready: false, error: message }, changed, message)
    }
    const auth = readAuth(
      status.apiKeyEnv ?? 'DEEPSEEK_API_KEY',
      target.workspace?.trim() || undefined
    )
    const targetModel = selectTargetModel(probeResult, auth)
    if (!targetModel) {
      return failed(
        status,
        changed,
        '未找到已认证的 DSH 模型：请在 DSH 中登录 DeepSeek 账号或配置 DEEPSEEK_API_KEY 后重试'
      )
    }
    let wrote = false
    let appliedPatchPath = ''
    let previousPatch: string | null = null
    const failedKey = failureKey(profileName, targetModel.provider, targetModel.model)
    if (status.provider !== targetModel.provider || status.model !== targetModel.model) {
      appliedPatchPath = patchPath(profileName)
      try {
        previousPatch = readText(appliedPatchPath)
      } catch {
        return failed(
          status,
          changed,
          '读取 DSH acp profile 失败，已中止写入；请检查文件权限后重试'
        )
      }
      const nextPatch = applyDshAcpModelPatch(
        previousPatch,
        targetModel.provider,
        targetModel.model
      )
      if (nextPatch === null) {
        return failed(
          status,
          changed,
          '检测到 DSH acp profile 已有自定义配置，未自动覆盖；请手动设置 provider/model'
        )
      }
      try {
        writeText(appliedPatchPath, nextPatch)
      } catch {
        return failed(status, changed, '写入 DSH acp profile 失败，请检查目录权限')
      }
      wrote = true
      changed = true
    }
    const rollback = (): boolean => {
      if (!wrote) return true
      try {
        if (previousPatch !== null) writeText(appliedPatchPath, previousPatch)
        else removeText(appliedPatchPath)
        return true
      } catch {
        return false
      }
    }
    let verify: AcpProbeResult
    try {
      verify = await probe(executableFor(command), args, workspace, ACP_PROBE_TIMEOUT_MS)
    } catch (error) {
      const restored = rollback()
      verificationFailures.add(failedKey)
      if (wrote && restored) changed = profileCreated
      const reason = errorText(error) || '未知错误'
      const finalStatus = await detectDsh(target)
      finalStatus.ready = false
      finalStatus.error = restored
        ? `DSH ACP 握手校验失败：${reason}`
        : `DSH ACP 握手校验失败且 acp profile 回滚失败：${reason}`
      // 横幅/Toast 读的是 result.message，必须与卡片 error 一样带上脱敏后的 stderr 根因
      const message = restored
        ? `DSH 初始化未完成：写入后 ACP 握手校验失败（${reason}）`
        : `DSH 初始化未完成：写后校验失败且回滚失败，请手动检查 DSH acp profile（${reason}）`
      return failed(finalStatus, changed, message)
    }
    const verified =
      verify.current?.provider === targetModel.provider &&
      verify.current?.model === targetModel.model
    if (!verified) {
      const restored = rollback()
      verificationFailures.add(failedKey)
      if (wrote && restored) changed = profileCreated
      const finalStatus = await detectDsh(target)
      finalStatus.ready = false
      finalStatus.error = restored
        ? 'DSH ACP 会话未采用目标模型'
        : 'DSH ACP 会话未采用目标模型，且 acp profile 回滚失败'
      return failed(
        finalStatus,
        changed,
        restored
          ? `DSH 初始化未完成：${targetModel.provider}/${targetModel.model} 未被 ACP 会话采用`
          : 'DSH 初始化未完成：模型未采用且回滚失败，请手动检查 DSH acp profile'
      )
    }
    const finalStatus = await detectDsh(target)
    const authState = providerAuthState(targetModel.provider, auth)
    finalStatus.initialized = true
    finalStatus.provider = targetModel.provider
    finalStatus.model = targetModel.model
    finalStatus.accountLoggedIn = auth.account
    finalStatus.apiKeyConfigured = auth.apiKey
    finalStatus.authState = authState
    finalStatus.authDetail = describeAuthForProvider(targetModel.provider, auth)
    finalStatus.ready = authState === 'ready'
    finalStatus.error = undefined
    if (authState !== 'ready') {
      finalStatus.hint = authHint(targetModel.provider, auth)
      return failed(
        finalStatus,
        changed,
        `DSH 初始化未完成：${targetModel.provider} 认证不可用`
      )
    }
    finalStatus.hint = undefined
    for (const key of [...verificationFailures]) {
      if (key.startsWith(`${profileName}:`)) verificationFailures.delete(key)
    }
    return {
      status: finalStatus,
      changed,
      ok: true,
      message: wrote
        ? `已初始化 DSH：使用 ${targetModel.provider}/${targetModel.model}`
        : `DSH 已就绪：${targetModel.provider}/${targetModel.model}`
    }
  }

  return {
    async detect(target: AcpHarnessTarget): Promise<AcpHarnessStatusView | null> {
      if (target.id !== 'dsh') return null
      return detectDsh(target)
    },
    async initialize(target: AcpHarnessTarget): Promise<AcpHarnessInitResultView | null> {
      if (target.id !== 'dsh') return null
      return initializeDsh(target)
    }
  }
}
