// electron/main/services/approvalClient.ts —— 审批面（读 pending / 批准 / 拒绝）
//
// 为什么用 CLI 而不是自己连 Gateway WS：OpenClaw 2026.11.1 提供 `openclaw approvals
// pending --json` 与 `openclaw approvals resolve <id> <allow-once|deny> --json`，
// 走的是同一套 authenticated approvals RPC（含 operator.approvals 授权），
// 宿主不必复刻 WebSocket 握手/设备认证/重连。代价是每次查询要起一个 CLI 子进程
// （随包绿色 Node 启动约 1–2s），所以页面只在打开时轮询、且限制超时。
//
// 关键坑（对抗审查 P0）：App 网关端口是 3213，而 OpenClaw CLI 默认探 18789；
// 必须通过 `OPENCLAW_GATEWAY_PORT` 告诉 CLI，否则审批面永远连不上、还误报"网关未运行"。
//
// 安全边界：
//   - spawn 参数数组，不经过 shell；id/decision 先做白名单校验（id 不允许以 - 开头，防被当 flag）；
//   - CLI 输出只取白名单字段（id/kind/summary/createdAtMs/expiresAtMs/agent/session），
//     summary 去控制字符/零宽/bidi 并保留完整内容（2000 码点），原始 JSON 不落日志；
//   - 只支持 allow-once / deny（不做 durable allow-always，避免"一次同意永久放行"）；
//   - 只读/超时/网关未启动都返回可读 code，不抛到宿主；超时文案明确"结果未知"。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildOpenClawEnv } from '../openClawPaths'

export interface ApprovalEntry {
  id: string
  kind: string
  summary: string
  /** 摘要是否被截断（UI 需要提示"查看完整"） */
  summaryTruncated: boolean
  createdAtMs: number | null
  expiresAtMs: number | null
  agent: string
  session: string
}

export type ApprovalDecision = 'allow-once' | 'deny'
export interface ApprovalListResult {
  ok: true
  approvals: ApprovalEntry[]
}
export interface ApprovalFailure {
  ok: false
  code: 'GATEWAY_UNREACHABLE' | 'CLI_TIMEOUT' | 'CLI_FAILED' | 'PARSE_FAILED' | 'VALIDATION_ERROR'
  message: string
}

export interface ApprovalGateStatus {
  /** openclaw.json 里 plugins.entries["umi-approval"].enabled === true 且 load.paths 含插件目录 */
  enabled: boolean
  loadPathPresent: boolean
  entryPresent: boolean
}

export interface ApprovalClientDeps {
  dataDir: () => string
  nodePath: () => string
  /** App 网关端口（默认 3213）；必须传给 CLI，否则 CLI 会探 18789 */
  port?: () => number
  /** 测试注入；默认 spawn 随包 Node 跑 openclaw.mjs */
  run?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd: string }) => Promise<{ code: number; stdout: string; stderr: string }>
  /** pending 查询超时（CLI 冷启动 1–2s，默认 20s） */
  listTimeoutMs?: number
  /** resolve 超时（CLI 内部 get+resolve，默认 45s） */
  resolveTimeoutMs?: number
}

const DECISIONS: ApprovalDecision[] = ['allow-once', 'deny']
/** 审批 id 是 CLI 给的不透明 token；只防"空/控制字符/以 - 开头（会被当 flag）" */
const ID_PATTERN = /^[^-\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,511}$/
const MAX_APPROVALS = 50
const MAX_SUMMARY = 2000
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad]/g

function clip(text: unknown, max: number): { text: string; truncated: boolean } {
  const value = String(text ?? '')
    .replace(FORBIDDEN_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const points = Array.from(value)
  if (points.length <= max) return { text: value, truncated: false }
  return { text: points.slice(0, max).join(''), truncated: true }
}

function clipText(text: unknown, max: number): string {
  return clip(text, max).text
}

function normalizeEntry(raw: unknown): ApprovalEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!ID_PATTERN.test(id)) return null
  const createdAtMs = typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs) ? item.createdAtMs : null
  const expiresAtMs = typeof item.expiresAtMs === 'number' && Number.isFinite(item.expiresAtMs) ? item.expiresAtMs : null
  const summary = clip(item.summary ?? item.title ?? '(无摘要)', MAX_SUMMARY)
  return {
    id,
    kind: clipText(item.kind ?? 'plugin', 32),
    summary: summary.text,
    summaryTruncated: summary.truncated,
    createdAtMs,
    expiresAtMs,
    agent: clipText(item.agent ?? item.agentId ?? '', 80),
    session: clipText(item.session ?? item.sessionKey ?? '', 120)
  }
}

function isGatewayUnreachable(message: string): boolean {
  return /ECONNREFUSED|not reachable|gateway not running|无法连接|未运行/i.test(message)
}

/** 解析 CLI 输出：优先 JSON（{ok:true,approvals:[...]} 或数组），失败时给可读 code */
export function parseApprovalsOutput(stdout: string): { ok: true; approvals: ApprovalEntry[] } | ApprovalFailure {
  const text = String(stdout ?? '').trim()
  if (!text) return { ok: false, code: 'PARSE_FAILED', message: 'CLI 没有输出' }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, code: 'PARSE_FAILED', message: 'CLI 输出不是 JSON' }
  }
  if (payload && typeof payload === 'object' && (payload as { ok?: unknown }).ok === false) {
    const error = (payload as { error?: { message?: unknown; type?: unknown } }).error
    const message = typeof error?.message === 'string' ? error.message : 'CLI 返回失败'
    if (isGatewayUnreachable(message)) {
      return { ok: false, code: 'GATEWAY_UNREACHABLE', message: 'OpenClaw 网关未运行或端口不匹配，审批面不可用' }
    }
    return { ok: false, code: 'CLI_FAILED', message: clipText(message, 200) }
  }
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { approvals?: unknown })?.approvals)
      ? (payload as { approvals: unknown[] }).approvals
      : null
  if (!list) return { ok: false, code: 'PARSE_FAILED', message: 'CLI 输出缺少 approvals 数组' }
  const approvals = list.map(normalizeEntry).filter((item): item is ApprovalEntry => item !== null).slice(0, MAX_APPROVALS)
  return { ok: true, approvals }
}

/** 从 openclaw.json 读 Gateway token（审批 WS 路由用）；失败回落固定 token */
export function readGatewayToken(dataDir: string): string {
  try {
    const file = join(dataDir, 'config', '.openclaw', 'openclaw.json')
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { gateway?: { auth?: { token?: unknown } } }
    const token = raw?.gateway?.auth?.token
    if (typeof token === 'string' && token) return token
  } catch {
    // 回落固定 token（与 openClawPaths.GATEWAY_TOKEN 同口径）
  }
  return 'https://github.com/bscwdg/umi-claw'
}

/** 从 openclaw.json 读审批闸门是否启用（不加载/不重启，只读文件） */
export function readApprovalGateStatus(dataDir: string): ApprovalGateStatus {
  try {
    const file = join(dataDir, 'config', '.openclaw', 'openclaw.json')
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      plugins?: { load?: { paths?: unknown }; entries?: Record<string, { enabled?: unknown }> }
    }
    const paths = Array.isArray(raw?.plugins?.load?.paths) ? raw.plugins.load.paths.map(String) : []
    const entry = raw?.plugins?.entries?.['umi-approval']
    return {
      loadPathPresent: paths.some((item) => item.includes('umi-approval')),
      entryPresent: Boolean(entry),
      enabled: entry?.enabled === true
    }
  } catch {
    return { enabled: false, loadPathPresent: false, entryPresent: false }
  }
}

export function createApprovalClient(deps: ApprovalClientDeps) {
  const listTimeoutMs = deps.listTimeoutMs ?? 20_000
  const resolveTimeoutMs = deps.resolveTimeoutMs ?? 45_000

  const run =
    deps.run ??
    ((command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd: string }) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        let stdout = ''
        let stderr = ''
        let settled = false
        const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        // 必须声明 utf8：逐 chunk String(chunk) 在多字节字符跨块时会出 U+FFFD
        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            child.kill()
          } catch {
            // 忽略 kill 失败
          }
          resolve({ code: -1, stdout, stderr })
        }, options.timeoutMs)
        child.stdout?.on('data', (chunk: string) => {
          stdout += chunk
        })
        child.stderr?.on('data', (chunk: string) => {
          stderr += chunk
        })
        child.on('error', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ code: -2, stdout, stderr })
        })
        child.on('close', (code) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ code: typeof code === 'number' ? code : -3, stdout, stderr })
        })
      }))

  const cliEntry = (dataDir: string): string => join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs')

  const execute = async (args: string[], timeoutMs: number) => {
    const dataDir = deps.dataDir()
    const nodePath = deps.nodePath()
    // 注入了 run（测试）时不再校验本地文件，便于纯单测
    if (!deps.run && (!nodePath || !existsSync(nodePath))) return { code: -2, stdout: '', stderr: '' }
    const port = deps.port?.() ?? 3213
    try {
      return await run(nodePath, [cliEntry(dataDir), ...args], {
        env: {
          ...buildOpenClawEnv(dataDir, nodePath),
          // P0：CLI 默认探 18789；App 网关在 3213，必须显式传端口
          OPENCLAW_GATEWAY_PORT: String(port)
        },
        timeoutMs,
        cwd: join(dataDir, 'openclaw')
      })
    } catch {
      return { code: -2, stdout: '', stderr: '' }
    }
  }

  async function list(): Promise<ApprovalListResult | ApprovalFailure> {
    const result = await execute(['approvals', 'pending', '--json'], listTimeoutMs)
    if (result.code === -1) return { ok: false, code: 'CLI_TIMEOUT', message: `审批查询超时（>${listTimeoutMs}ms）` }
    if (result.code === -2) return { ok: false, code: 'CLI_FAILED', message: '无法启动 OpenClaw CLI（检查随包 Node 是否就绪）' }
    return parseApprovalsOutput(result.stdout)
  }

  async function resolve(id: string, decision: ApprovalDecision): Promise<{ ok: true } | ApprovalFailure> {
    const normalizedId = String(id ?? '').trim()
    if (!ID_PATTERN.test(normalizedId)) return { ok: false, code: 'VALIDATION_ERROR', message: '审批 id 非法' }
    if (!DECISIONS.includes(decision)) return { ok: false, code: 'VALIDATION_ERROR', message: '只支持 allow-once / deny' }
    const result = await execute(['approvals', 'resolve', normalizedId, decision, '--json'], resolveTimeoutMs)
    if (result.code === -1) {
      return { ok: false, code: 'CLI_TIMEOUT', message: `审批提交超时（>${resolveTimeoutMs}ms）：结果未知，请先刷新列表确认后再决定` }
    }
    if (result.code === -2) return { ok: false, code: 'CLI_FAILED', message: '无法启动 OpenClaw CLI（检查随包 Node 是否就绪）' }
    const text = String(result.stdout ?? '').trim()
    if (text) {
      try {
        const payload = JSON.parse(text) as { ok?: unknown; error?: { message?: unknown } }
        if (payload?.ok === false) {
          const message = typeof payload.error?.message === 'string' ? payload.error.message : '审批提交失败'
          if (isGatewayUnreachable(message)) {
            return { ok: false, code: 'GATEWAY_UNREACHABLE', message: 'OpenClaw 网关未运行或端口不匹配，审批面不可用' }
          }
          return { ok: false, code: 'CLI_FAILED', message: clipText(message, 200) }
        }
        return { ok: true }
      } catch {
        // 非 JSON 但 exit 0：按成功处理（CLI 人类输出）；exit!=0 才失败
      }
    }
    if (result.code !== 0) return { ok: false, code: 'CLI_FAILED', message: clipText(result.stderr || '审批提交失败', 200) }
    return { ok: true }
  }

  function gateStatus(): ApprovalGateStatus {
    return readApprovalGateStatus(deps.dataDir())
  }

  return { list, resolve, gateStatus, decisions: DECISIONS }
}

export type ApprovalClient = ReturnType<typeof createApprovalClient>
