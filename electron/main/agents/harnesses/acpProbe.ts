// electron/main/agents/harnesses/acpProbe.ts —— 通用 ACP stdio 探针、子进程运行与诊断脱敏（harness 无关）
//
// 为什么单独：ACP initialize + session/new 握手探针、超时/早退诊断脱敏与子进程拉起对所有外部 harness 通用，
// 与具体 DSH profile/credentials 格式解耦；后续 Claude/Codex/Qoder harness 复用同一探针与脱敏规则。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { CliRunResult } from '../../services/openClawCli'
import type { AcpProbeExtraOptions, AcpProbeResult } from './types'

const DIAGNOSTIC_TEXT_MAX_CHARS = 360
const STDERR_BUFFER_MAX_BYTES = 32 * 1024
const STDERR_SUMMARY_MAX_CHARS = 200
const STRIPPED_HOST_ENV_KEYS = [
  'QODERCN_PERMISSION_MODE',
  'QODER_PERMISSION_MODE',
  'TRAE_PROFILE',
  'TRAECLI_PROFILE',
  'TRAEX_PROFILE',
  'CODEBUDDY_AUTH_FILE_PATH'
]

export function stripHostDangerousEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    if (STRIPPED_HOST_ENV_KEYS.includes(key.toUpperCase())) delete env[key]
  }
  return env
}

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

export function errorText(error: unknown): string {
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

export function runHarnessCommand(
  command: string,
  args: string[],
  timeoutMs = 30_000,
  extra?: { env?: Record<string, string | undefined>; cwd?: string }
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams
    try {
      let mergedEnv: NodeJS.ProcessEnv | undefined
      if (extra?.env) {
        mergedEnv = stripHostDangerousEnv({ ...process.env })
        for (const [key, value] of Object.entries(extra.env)) {
          if (typeof value === 'string') mergedEnv[key] = value
        }
      }
      child = spawnHarnessCommand(command, args, {
        ...(extra?.cwd ? { cwd: extra.cwd } : {}),
        ...(mergedEnv ? { env: mergedEnv } : {})
      })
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
export const ACP_PROBE_TIMEOUT_MS = 60_000

const MAX_PROMPT_TEXT_CHARS = 16_000

// 导出供验收直接用本地 fake ACP 子进程打真探针（短 timeoutMs 测超时分支，不等 60s）；
// 可选第 5 参数 extra：注入子进程 env 覆盖、或执行最小 session/prompt 验证（权限请求一律回 cancelled）。
export function probeAcpHarness(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = ACP_PROBE_TIMEOUT_MS,
  extra?: AcpProbeExtraOptions
): Promise<AcpProbeResult> {
  return new Promise((resolve, reject) => {
    const promptText = extra?.prompt && typeof extra.prompt.text === 'string' ? extra.prompt.text.trim() : ''
    const wantPrompt = Boolean(promptText)
    let child: ChildProcessWithoutNullStreams
    try {
      let mergedEnv: NodeJS.ProcessEnv | undefined
      if (extra?.env) {
        mergedEnv = stripHostDangerousEnv({ ...process.env })
        for (const [key, value] of Object.entries(extra.env)) {
          if (typeof value === 'string') mergedEnv[key] = value
        }
      }
      child = spawnHarnessCommand(command, args, { cwd, ...(mergedEnv ? { env: mergedEnv } : {}) })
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
    const promptChunks: string[] = []
    let promptChars = 0
    let activePromptSessionId: string | undefined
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
      const phase = wantPrompt ? '验证' : '握手'
      fail(
        new Error(
          summary
            ? `ACP ${phase}超时（${Math.round(timeoutMs / 1000)}s），stderr 末尾：${summary}`
            : `ACP ${phase}超时（${Math.round(timeoutMs / 1000)}s）`
        )
      )
    }, timeoutMs)
    const writeMessage = (obj: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`)
      } catch {
        /* stdin 关闭时由 close/error 统一收口 */
      }
    }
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
        // 先区分「服务端发来的请求/通知（带 method）」与「对我们请求的响应」：
        // 否则服务端请求恰好与我们的数字 id 同号时会被误当响应 resolve 掉我们的 Promise。
        if (typeof message.method === 'string') {
          if (message.method === 'session/update') {
            const params = asPlainRecord(message.params)
            const update = asPlainRecord(params?.update)
            // 非当前 prompt 会话的 update（历史回放/其它会话通知）不计入验证回复文本
            if (
              activePromptSessionId &&
              params?.sessionId === activePromptSessionId &&
              update &&
              update.sessionUpdate === 'agent_message_chunk'
            ) {
              const content = asPlainRecord(update.content)
              if (
                content &&
                content.type === 'text' &&
                typeof content.text === 'string' &&
                promptChars < MAX_PROMPT_TEXT_CHARS
              ) {
                const slice = content.text.slice(0, MAX_PROMPT_TEXT_CHARS - promptChars)
                promptChunks.push(slice)
                promptChars += slice.length
              }
            }
          }
          if (
            (typeof message.id === 'number' || typeof message.id === 'string') &&
            message.id !== null
          ) {
            // 安全红线：探针中收到任何权限请求一律回 cancelled，绝不替用户批准工具执行；
            // 其它反向请求（terminal/fs 等，clientCapabilities 已声明不支持）回 -32601 防对端挂起。
            if (message.method === 'session/request_permission') {
              writeMessage({
                jsonrpc: '2.0',
                id: message.id,
                result: { outcome: { outcome: 'cancelled' } }
              })
            } else {
              writeMessage({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32601, message: 'Method not supported in Umi probe' }
              })
            }
          }
          continue
        }
        if (typeof message.id !== 'number') continue
        if (!('result' in message) && !('error' in message)) continue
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

        let stopReason: string | null = null
        if (wantPrompt && sessionId) {
          activePromptSessionId = sessionId
          const prompted = (await request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: promptText }]
          })) as { stopReason?: unknown } | null | undefined
          stopReason =
            prompted && typeof prompted.stopReason === 'string' ? prompted.stopReason : null
        }
        if (sessionId) {
          // session/close 是收尾礼仪：部分适配器不支持或不回包，绝不能让它把已完成的握手/验证拖成超时
          let closeTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              request('session/close', { sessionId }).catch(() => undefined),
              new Promise((resolveRace) => {
                closeTimer = setTimeout(resolveRace, 1000)
              })
            ])
          } catch {
            /* 关闭失败不阻断结果返回 */
          } finally {
            if (closeTimer) clearTimeout(closeTimer)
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
          models: uniqueModels,
          ...(wantPrompt ? { promptReply: { stopReason, text: promptChunks.join('') } } : {})
        })
      } catch (error) {
        fail(error instanceof Error ? error : new Error(errorText(error)))
      }
    })()
  })
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
