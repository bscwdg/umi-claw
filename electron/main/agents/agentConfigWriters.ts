// electron/main/agents/agentConfigWriters.ts —— Agent 第三方模型/密钥配置的保守合并写入器
//
// 为什么单独：向导收集到的 BaseURL/Key/模型必须落进各家 CLI 的真实配置，但绝不能整文件覆盖，
// 否则会删掉用户已有的 hooks/permissions/mcp 等配置。这里按 agent 类型做「读 → 合并指定字段 →
// 备份 → 原子写」，并保证密钥不进返回值、不进日志。纯 Node fs，不 import electron，便于验收打真源码。

import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface ClaudeAuthConfigInput {
  kind: 'claude-settings-json'
  /** ~/.claude 目录绝对路径 */
  configDir: string
  baseUrl?: string
  /** 写入 env.ANTHROPIC_AUTH_TOKEN（优先于 apiKey 的 Bearer 风格） */
  token?: string
  /** 写入 env.ANTHROPIC_API_KEY */
  apiKey?: string
  model?: string
}

export interface CodexAuthConfigInput {
  kind: 'codex-config-toml'
  /** ~/.codex 目录绝对路径 */
  configDir: string
  providerId: string
  baseUrl: string
  model?: string
  /** 写入 [model_providers.<id>] env_key（仅变量名，不写密钥值） */
  envKey?: string
  wireApi?: string
  /**
   * 高级兼容：写入 experimental_bearer_token 行内密钥。
   * 与 Codex 原生 config.toml 形态一致；写前备份，读取状态时由 harness 脱敏。
   */
  bearerToken?: string
}

export interface KimiAuthConfigInput {
  kind: 'kimi-config-toml'
  configDir: string
  providerId: string
  /** provider.type：anthropic / openai / openai_responses / kimi / google-genai / bedrock */
  providerType?: string
  baseUrl: string
  apiKey?: string
  model: string
}

export type AgentAuthConfigInput =
  | ClaudeAuthConfigInput
  | CodexAuthConfigInput
  | KimiAuthConfigInput

export interface AgentAuthConfigResult {
  ok: boolean
  /** 实际写入的配置文件绝对路径 */
  configPath: string
  /** 写入前备份路径（首次写时原文件可能不存在，则为空） */
  backupPath?: string
  /** 本次变更的非密钥字段名（不含密钥值），供 UI 展示 */
  changedFields: string[]
  /** 非阻断告警（如 JSONC 注释在对象重写时被移除） */
  warnings?: string[]
}

/** 简单 JSONC 剥离：只去 // 行注释与块注释，保留字符串内内容（Qoder settings 允许 JSONC） */
export function stripJsonComments(text: string): string {
  let out = ''
  let i = 0
  let inString: '"' | "'" | null = null
  let escaped = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = ch as '"' | "'"
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** 只把 ENOENT 当作文件不存在；权限/磁盘等读错误必须中止写入，避免把空对象写回覆盖用户配置 */
function readFileIfExists(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return ''
    throw new Error(`读取配置文件失败，已拒绝写入：${path}`)
  }
}

function readJsonObject(path: string): Record<string, unknown> {
  const raw = readFileIfExists(path)
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(raw))
  } catch {
    // 不回传 JSON.parse 的片段：错误文本可能包含密钥尾部
    throw new Error(`配置文件不是合法 JSON，已拒绝写入：${path}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件顶层不是 JSON 对象，已拒绝写入以免破坏配置')
  }
  return parsed as Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/** 原子写：同目录临时文件 + rename，避免写一半被 CLI/网关读到半截 JSON */
function writeJsonAtomic(path: string, data: Record<string, unknown>): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}

function backupExisting(path: string): string | undefined {
  try {
    statSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw new Error(`检查配置文件失败，已拒绝写入：${path}`)
  }
  const backupPath = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    copyFileSync(path, backupPath)
  } catch {
    throw new Error(`备份配置文件失败，已拒绝写入：${path}`)
  }
  try {
    chmodSync(backupPath, 0o600)
  } catch {
    /* 受限文件系统不支持 chmod 时保留原文件权限语义 */
  }
  return backupPath
}

function nonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** 粗检 JSON/JSONC 文本是否含注释（字符串外的 // 或 / *），用于在重写前明确告知注释会丢失 */
function containsJsonComment(text: string): boolean {
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) return true
  }
  return false
}

/** 合并写 Claude ~/.claude/settings.json；密钥字段只记录“已更新”，不回传值 */
export function writeClaudeAuthConfig(input: ClaudeAuthConfigInput): AgentAuthConfigResult {
  if (!input.configDir || !input.configDir.trim()) throw new Error('缺少 Claude 配置目录')
  const configPath = join(input.configDir, 'settings.json')
  const originalText = readFileIfExists(configPath)
  const settings = readJsonObject(configPath)
  const env = isRecord(settings.env) ? { ...settings.env } : {}
  const changedFields: string[] = []
  const warnings: string[] = []
  if (containsJsonComment(originalText)) {
    warnings.push('原 settings.json 含 JSONC 注释，表单保存会按标准 JSON 重写并移除注释；原文件已备份。')
  }

  if (nonEmpty(input.baseUrl)) {
    env.ANTHROPIC_BASE_URL = input.baseUrl.trim()
    changedFields.push('env.ANTHROPIC_BASE_URL')
  }
  if (nonEmpty(input.token)) {
    env.ANTHROPIC_AUTH_TOKEN = input.token.trim()
    changedFields.push('env.ANTHROPIC_AUTH_TOKEN')
    // Claude Code 以 AUTH_TOKEN 优先：写出 token 时清掉旧 API_KEY（即使本次未填 apiKey）。
    delete env.ANTHROPIC_API_KEY
  } else if (nonEmpty(input.apiKey)) {
    env.ANTHROPIC_API_KEY = input.apiKey.trim()
    // 反向切换同理：清掉旧 AUTH_TOKEN，否则新 API_KEY 会被旧 token 静默覆盖。
    delete env.ANTHROPIC_AUTH_TOKEN
    changedFields.push('env.ANTHROPIC_API_KEY')
  }
  if (nonEmpty(input.model)) {
    settings.model = input.model.trim()
    changedFields.push('model')
    // 与 parseClaudeSettings 的优先级一致：env.ANTHROPIC_MODEL 优先于顶层 model；
    // 第三方端点通常要求显式 env 模型名，两处都写保证不同版本 Claude Code 都能读到。
    env.ANTHROPIC_MODEL = input.model.trim()
    changedFields.push('env.ANTHROPIC_MODEL')
  }

  if (changedFields.length === 0) throw new Error('没有需要写入的有效字段')
  settings.env = env

  const backupPath = backupExisting(configPath)
  writeJsonAtomic(configPath, settings)
  return {
    ok: true,
    configPath,
    ...(backupPath ? { backupPath } : {}),
    changedFields,
    ...(warnings.length ? { warnings } : {})
  }
}

/** TOML 基本字符串转义（反斜杠/引号/控制字符） */
function tomlString(value: string): string {
  return JSON.stringify(value)
}

/** 合法 TOML 裸键或引号键 */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

interface TomlLineInfo {
  /** 物理行号 */
  index: number
  /** 该行是否处于多行字符串内部（含多行字符串起始行之后的行） */
  inMultilineString: boolean
  /** 非字符串/非注释区解析出的表路径；数组表标记 isArrayTable */
  tablePath?: string[]
  isArrayTable?: boolean
  /** 非字符串/非注释区解析出的键（仅该行是键值行时） */
  key?: string
}

/** 在物理行内找多行字符串结束分隔符；基本字符串 """ 的分隔符前若是奇数个反斜杠则被转义 */
function findUnescapedTripleDelimiter(
  line: string,
  delimiter: '"""' | "'''",
  from: number
): number {
  if (delimiter === "'''") return line.indexOf(delimiter, from)
  for (let i = from; i <= line.length - delimiter.length; i += 1) {
    if (line[i] === '\\') {
      i += 1
      continue
    }
    if (line.startsWith(delimiter, i)) return i
  }
  return -1
}

/** 解析引号/裸 TOML 键段；引号段内允许出现点号 */
function parseTomlKeySegment(rawSegment: string): string {
  const segment = rawSegment.trim()
  if (segment.startsWith('"') && segment.endsWith('"')) {
    try {
      return JSON.parse(segment) as string
    } catch {
      return segment.slice(1, -1)
    }
  }
  if (segment.startsWith("'") && segment.endsWith("'")) return segment.slice(1, -1)
  return segment
}

/** 按点号拆分表头路径，尊重引号内的点号与转义 */
function parseTomlHeaderPath(inner: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === '"') {
      current += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch as '"' | "'"
      current += ch
      continue
    }
    if (ch === '.') {
      parts.push(parseTomlKeySegment(current))
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(parseTomlKeySegment(current))
  return parts
}

interface ParsedTomlHeader {
  path: string[]
  isArrayTable: boolean
}

/** 从物理行解析 [table] / [[array-table]]，只承认字符串/注释外的行首表头 */
function parseTomlHeaderLine(line: string): ParsedTomlHeader | null {
  const trimmed = line.trimStart()
  if (!trimmed.startsWith('[')) return null
  const isArrayTable = trimmed.startsWith('[[')
  const openCount = isArrayTable ? 2 : 1
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = openCount; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch as '"' | "'"
      continue
    }
    if (ch === '#') return null
    if (ch === ']') {
      const closeCount = isArrayTable && line[i + 1] === ']' ? 2 : 1
      // i 当前是第一个 ]；双括号时跳过第二个，表头内容截到第一个 ] 之前
      const inner = line.slice(openCount, i)
      if (closeCount === 2) i += 1
      return { path: parseTomlHeaderPath(inner), isArrayTable }
    }
  }
  return null
}

/** 解析行首键名（含引号键）；调用方需已确认该行不在多行字符串内部 */
function parseTomlLineKey(line: string): string | undefined {
  const match = /^\s*([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*=/.exec(line)
  if (!match) return undefined
  return parseTomlKeySegment(match[1])
}

/**
 * 扫描 TOML 物理行并维护多行字符串状态。
 * 关键：注释中的三引号、多行字符串内的 `model = "x"`、`[fake.table]` 都不能被当成真实配置。
 */
function scanTomlLines(text: string): TomlLineInfo[] {
  const lines = text.split(/\r?\n/)
  const infos: TomlLineInfo[] = []
  let multiDelimiter: '"""' | "'''" | null = null
  // 多行数组/内联表中的行不是表头也不是顶层/表内键；只跟踪字符串外的方括号深度
  let arrayDepth = 0

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    let inMultilineString = Boolean(multiDelimiter)
    let remainder = raw

    if (multiDelimiter) {
      const close = findUnescapedTripleDelimiter(raw, multiDelimiter, 0)
      if (close < 0) {
        infos.push({ index, inMultilineString: true })
        continue
      }
      multiDelimiter = null
      inMultilineString = false
      // 闭合分隔符之后的本行剩余内容继续按普通 TOML 扫描
      remainder = raw.slice(close + 3)
    }

    let lineWasInsideValue = arrayDepth > 0
    let quote: '"' | "'" | null = null
    let escaped = false
    let bracketDelta = 0
    for (let i = 0; i < remainder.length; i += 1) {
      const ch = remainder[i]
      if (quote === '"') {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quote = null
        continue
      }
      if (quote === "'") {
        if (ch === "'") quote = null
        continue
      }
      if (ch === '#') break
      if (ch === '"' || ch === "'") {
        const three = remainder.slice(i, i + 3)
        if (three === '"""' || three === "'''") {
          const delimiter = three as '"""' | "'''"
          const close = findUnescapedTripleDelimiter(remainder, delimiter, i + 3)
          if (close < 0) {
            multiDelimiter = delimiter
            break
          }
          // 同一行内的多行字符串闭合后继续按普通 TOML 扫描剩余内容，不进入单行字符串状态。
          i = close + 2
          continue
        }
        quote = ch as '"' | "'"
        continue
      }
      if (ch === '[') bracketDelta += 1
      else if (ch === ']') bracketDelta -= 1
    }

    const info: TomlLineInfo = { index, inMultilineString }
    if (!lineWasInsideValue && !multiDelimiter && inMultilineString === false) {
      const header = parseTomlHeaderLine(remainder)
      if (header) {
        info.tablePath = header.path
        info.isArrayTable = header.isArrayTable
        bracketDelta = 0
      } else {
        info.key = parseTomlLineKey(remainder)
      }
    }
    arrayDepth = Math.max(0, arrayDepth + bracketDelta)
    infos.push(info)
  }
  return infos
}

function tableHeaderMatches(info: TomlLineInfo, tablePath: string[]): boolean {
  if (!info.tablePath || info.isArrayTable) return false
  return info.tablePath.length === tablePath.length && info.tablePath.every((part, i) => part === tablePath[i])
}

/** 定位普通 [table] 段；遇到同名数组表或重复表时拒绝保守改写 */
function findTomlTableRange(
  infos: TomlLineInfo[],
  tablePath: string[]
): { header: number; end: number } | null {
  let header = -1
  for (const info of infos) {
    if (info.tablePath && info.isArrayTable && tableHeaderMatches({ ...info, isArrayTable: false }, tablePath)) {
      throw new Error('目标配置使用 [[数组表]]，无法安全合并；请在终端/编辑器中手动更新该 provider')
    }
    if (tableHeaderMatches(info, tablePath)) {
      if (header >= 0) throw new Error('目标表在 TOML 中重复定义，配置文件可能已损坏；已拒绝写入')
      header = info.index
    }
  }
  if (header < 0) return null
  let end = infos.length
  for (const info of infos) {
    if (info.index > header && info.tablePath) {
      end = info.index
      break
    }
  }
  return { header, end }
}

/**
 * 在指定 TOML 表内 upsert 一个标量键；表不存在则在文件末尾追加。
 * 只做行级保守改写：命中已存在键就替换该行，否则在表尾追加；不触碰其它表、注释与多行字符串。
 */
function upsertTomlTableKey(
  text: string,
  tablePath: string[],
  key: string,
  renderedValue: string
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const infos = scanTomlLines(text)
  const range = findTomlTableRange(infos, tablePath)
  const renderedLine = `${tomlKey(key)} = ${renderedValue}`
  if (!range) {
    const prefix = text.length && !text.endsWith('\n') ? eol : ''
    const tableHeader = `[${tablePath.map(tomlKey).join('.')}]`
    return `${text}${prefix}${tableHeader}${eol}${renderedLine}${eol}`
  }
  for (const info of infos) {
    if (info.index > range.header && info.index < range.end && info.key === key) {
      lines[info.index] = renderedLine
      return lines.join(eol)
    }
  }
  let insertAt = range.end
  while (insertAt - 1 > range.header && lines[insertAt - 1].trim() === '') insertAt -= 1
  lines.splice(insertAt, 0, renderedLine)
  return lines.join(eol)
}

/** 删除指定 TOML 表内的标量键行（表不存在或键不存在时原样返回）；不触碰多行字符串与其它表 */
function removeTomlTableKey(text: string, tablePath: string[], key: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const infos = scanTomlLines(text)
  const range = findTomlTableRange(infos, tablePath)
  if (!range) return text
  const removeIndexes = new Set(
    infos
      .filter((info) => info.index > range.header && info.index < range.end && info.key === key)
      .map((info) => info.index)
  )
  if (removeIndexes.size === 0) return text
  const lines = text.split(/\r?\n/)
  return lines.filter((_, index) => !removeIndexes.has(index)).join(eol)
}

/** 在文件顶层（任何普通/数组表之前）upsert 一个键；多行字符串内的假键不会被命中 */
function upsertTomlTopKey(text: string, key: string, renderedValue: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const infos = scanTomlLines(text)
  let firstTable = lines.length
  for (const info of infos) {
    if (info.tablePath) {
      firstTable = info.index
      break
    }
  }
  const renderedLine = `${tomlKey(key)} = ${renderedValue}`
  for (const info of infos) {
    if (info.index < firstTable && !info.inMultilineString && info.key === key) {
      lines[info.index] = renderedLine
      return lines.join(eol)
    }
  }
  lines.splice(firstTable, 0, renderedLine)
  return lines.join(eol)
}

function writeTextAtomic(path: string, text: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}

/** 合并写 Codex ~/.codex/config.toml 的 model/model_provider 与 [model_providers.<id>] */
export function writeCodexAuthConfig(input: CodexAuthConfigInput): AgentAuthConfigResult {
  if (!input.configDir?.trim()) throw new Error('缺少 Codex 配置目录')
  const providerId = input.providerId.trim()
  if (!/^[A-Za-z0-9_-]+$/.test(providerId)) throw new Error('Provider 名称只能含字母数字、下划线与连字符')
  if (!input.baseUrl.trim()) throw new Error('缺少 Base URL')
  const envKeyName = input.envKey?.trim() ?? ''
  const bearerToken = input.bearerToken?.trim() ?? ''
  if (envKeyName && bearerToken) {
    throw new Error('密钥值（experimental_bearer_token）与密钥环境变量名（env_key）只能填写一项')
  }

  const configPath = join(input.configDir, 'config.toml')
  let text = readFileIfExists(configPath)
  const changedFields: string[] = []
  text = upsertTomlTopKey(text, 'model_provider', tomlString(providerId))
  changedFields.push('model_provider')
  if (input.model?.trim()) {
    text = upsertTomlTopKey(text, 'model', tomlString(input.model.trim()))
    changedFields.push('model')
  }
  const table = ['model_providers', providerId]
  text = upsertTomlTableKey(text, table, 'name', tomlString(providerId))
  text = upsertTomlTableKey(text, table, 'base_url', tomlString(input.baseUrl.trim()))
  changedFields.push(`model_providers.${providerId}.base_url`)
  if (input.wireApi?.trim()) {
    text = upsertTomlTableKey(text, table, 'wire_api', tomlString(input.wireApi.trim()))
    changedFields.push(`model_providers.${providerId}.wire_api`)
  }
  if (envKeyName) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(envKeyName)) throw new Error('环境变量名应为大写字母/数字/下划线')
    text = upsertTomlTableKey(text, table, 'env_key', tomlString(envKeyName))
    text = removeTomlTableKey(text, table, 'experimental_bearer_token')
    changedFields.push(`model_providers.${providerId}.env_key`)
  }
  if (bearerToken) {
    text = upsertTomlTableKey(text, table, 'experimental_bearer_token', tomlString(bearerToken))
    text = removeTomlTableKey(text, table, 'env_key')
    changedFields.push(`model_providers.${providerId}.experimental_bearer_token`)
  }

  const backupPath = backupExisting(configPath)
  writeTextAtomic(configPath, text)
  return { ok: true, configPath, ...(backupPath ? { backupPath } : {}), changedFields }
}

/** 找出 Kimi 目标表内与新 api_key 互斥的旧认证项（含 oauth 子表） */
function conflictingKimiAuthEntries(
  infos: TomlLineInfo[],
  tablePath: string[],
  forbiddenKeys: string[]
): string[] {
  const found = new Set<string>()
  const range = findTomlTableRange(infos, tablePath)
  if (range) {
    for (const info of infos) {
      if (
        info.index > range.header &&
        info.index < range.end &&
        info.key &&
        forbiddenKeys.includes(info.key)
      ) {
        found.add(info.key)
      }
    }
  }
  for (const info of infos) {
    if (!info.tablePath || info.tablePath.length <= tablePath.length) continue
    if (
      tablePath.every((part, index) => info.tablePath![index] === part) &&
      info.tablePath[tablePath.length] === 'oauth'
    ) {
      found.add(`[${info.tablePath.join('.')}]`)
    }
  }
  return [...found]
}

/**
 * 合并写 Kimi ~/.kimi-code/config.toml：
 * default_model=<alias>，[models.<alias>] provider/model，[providers.<id>] type/base_url/api_key。
 * 模型别名固定取 providerId-model 安全片段，避免重复和非法 TOML 键。
 */
export function writeKimiAuthConfig(input: KimiAuthConfigInput): AgentAuthConfigResult {
  if (!input.configDir?.trim()) throw new Error('缺少 Kimi 配置目录')
  const providerId = input.providerId.trim()
  const model = input.model.trim()
  if (!/^[A-Za-z0-9_-]+$/.test(providerId)) throw new Error('Provider 名称只能含字母数字、下划线与连字符')
  if (!model) throw new Error('缺少模型 ID')
  if (!input.baseUrl.trim()) throw new Error('缺少 Base URL')
  const KIMI_PROVIDER_TYPES = new Set([
    'kimi',
    'anthropic',
    'openai',
    'openai_responses',
    'google-genai',
    'bedrock'
  ])
  const providerType = (input.providerType?.trim() || 'anthropic').toLowerCase()
  if (!KIMI_PROVIDER_TYPES.has(providerType)) {
    throw new Error('Kimi 接口协议类型只支持 kimi / anthropic / openai / openai_responses / google-genai / bedrock')
  }

  const configPath = join(input.configDir, 'config.toml')
  let text = readFileIfExists(configPath)
  const alias = `${providerId}-${model}`.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 64)
  if (input.apiKey?.trim()) {
    const infos = scanTomlLines(text)
    const providerConflicts = conflictingKimiAuthEntries(
      infos,
      ['providers', providerId],
      ['api_key_env', 'oauth', 'registry']
    )
    if (providerConflicts.length > 0) {
      throw new Error(
        `Kimi provider ${providerId} 已有 ${providerConflicts.join(' / ')}，与写入 api_key 互斥；请先在 config.toml 手动移除旧认证项`
      )
    }
    const modelConflicts = conflictingKimiAuthEntries(
      infos,
      ['models', alias],
      ['api_key', 'api_key_env', 'oauth']
    )
    if (modelConflicts.length > 0) {
      throw new Error(
        `Kimi 模型 ${alias} 已有 ${modelConflicts.join(' / ')}，会覆盖 provider 的 api_key；请先在 config.toml 手动移除旧认证项`
      )
    }
  }
  const changedFields: string[] = []

  text = upsertTomlTopKey(text, 'default_model', tomlString(alias))
  changedFields.push('default_model')
  text = upsertTomlTableKey(text, ['models', alias], 'provider', tomlString(providerId))
  text = upsertTomlTableKey(text, ['models', alias], 'model', tomlString(model))
  text = upsertTomlTableKey(text, ['models', alias], 'base_url', tomlString(input.baseUrl.trim()))
  changedFields.push(`models.${alias}`)

  text = upsertTomlTableKey(text, ['providers', providerId], 'type', tomlString(providerType))
  text = upsertTomlTableKey(text, ['providers', providerId], 'base_url', tomlString(input.baseUrl.trim()))
  changedFields.push(`providers.${providerId}.type`, `providers.${providerId}.base_url`)
  if (input.apiKey?.trim()) {
    text = upsertTomlTableKey(text, ['providers', providerId], 'api_key', tomlString(input.apiKey.trim()))
    changedFields.push(`providers.${providerId}.api_key`)
  }

  const backupPath = backupExisting(configPath)
  writeTextAtomic(configPath, text)
  return { ok: true, configPath, ...(backupPath ? { backupPath } : {}), changedFields }
}

/** 统一入口：按 kind 分派 */
export function writeAgentAuthConfig(input: AgentAuthConfigInput): AgentAuthConfigResult {
  switch (input.kind) {
    case 'claude-settings-json':
      return writeClaudeAuthConfig(input)
    case 'codex-config-toml':
      return writeCodexAuthConfig(input)
    case 'kimi-config-toml':
      return writeKimiAuthConfig(input)
    default: {
      // 编译期穷尽检查：新增 kind 时必须在此实现
      const exhaustive: never = input
      throw new Error(`暂不支持的配置写入类型：${(exhaustive as { kind?: string }).kind ?? 'unknown'}`)
    }
  }
}
