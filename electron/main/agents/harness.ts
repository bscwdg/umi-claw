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

function errorText(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error ?? '')
  return raw
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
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

const ACP_PROBE_TIMEOUT_MS = 30_000

function probeAcpHarness(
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
    const timer = setTimeout(() => fail(new Error('ACP 握手超时')), timeoutMs)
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
                ? error.message
                : 'ACP harness 返回错误'
            )
          )
        } else {
          waiter.resolve(message.result)
        }
      }
    })
    child.stderr.on('data', () => {
      /* stderr 可能含环境信息，不进入错误文案 */
    })
    child.stdin.on('error', () => {
      /* harness 提前退出时 stdin 可能 EPIPE；由 close/error 统一收口 */
    })
    child.on('error', (error) => fail(new Error(errorText(error) || '启动 ACP harness 失败')))
    child.on('close', () => {
      if (!settled) fail(new Error('ACP harness 提前退出'))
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
      const finalStatus = await detectDsh(target)
      finalStatus.ready = false
      finalStatus.error = restored
        ? `DSH ACP 握手校验失败：${errorText(error) || '未知错误'}`
        : 'DSH ACP 握手校验失败，且 acp profile 回滚失败'
      return failed(
        finalStatus,
        changed,
        restored
          ? 'DSH 初始化未完成：写入后 ACP 握手校验失败'
          : 'DSH 初始化未完成：写后校验失败且回滚失败，请手动检查 DSH acp profile'
      )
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
