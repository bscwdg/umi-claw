// electron/main/services/pluginHttpService.ts —— 第三方插件 ctx.services.http 的宿主代理（PLAN-5.0 B3）
//
// 为什么不让插件直连：第三方进程只拿到 JSON RPC，网络出口必须经宿主，才能做
// 域名 allowlist、协议/方法/体积/超时限制，并把 Key/宿主凭据挡在插件之外。
// 关键约束：
// - 只允许 https；URL 不得带 credential；
// - 每次请求先过权限 broker（manifest permissions.http 或兼容的 permissions.network）；
// - 不跟随 3xx：避免通过重定向跳到未授权域；
// - 请求体 ≤1MB、响应体 ≤1MB（超出按截断返回，不把整包读进内存后再判）；
// - 请求头/响应头都过滤 Host/Cookie/Set-Cookie/Location 等敏感项。

import { AppError, ERROR_CODES } from './errors'
import type { PermissionAction, PermissionDecision } from './pluginPermissions'

export const PLUGIN_HTTP_TIMEOUT_MS = 15_000
export const PLUGIN_HTTP_MAX_REQUEST_BYTES = 1024 * 1024
export const PLUGIN_HTTP_MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_HEADERS = 32
const MAX_HEADER_VALUE = 4096
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'proxy-connection'
])
const RETURNED_RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'etag', 'last-modified'])

export interface PluginHttpFetchInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface PluginHttpFetchResult {
  status: number
  headers: Record<string, string>
  body: string
}

export interface PluginHttpServiceOptions {
  pluginId: string
  /** 权限判定：由宿主 broker 提供（http 或兼容 network allowlist） */
  check: (action: PermissionAction) => PermissionDecision
  /** 可注入（测试用）；默认 globalThis.fetch */
  fetchImpl?: (input: string, init?: Record<string, unknown>) => Promise<Response>
  timeoutMs?: number
  maxRequestBytes?: number
  maxResponseBytes?: number
}

export interface PluginHttpService {
  fetch: (input: PluginHttpFetchInput) => Promise<PluginHttpFetchResult>
}

function deny(reason: string): never {
  throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, `网络访问被拒绝：${reason}`, { reason })
}

/** 解析并校验 URL：仅 https、无 credential、host 交给 broker 判定 */
export function parsePluginHttpUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch 缺少 url')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch url 非法')
  }
  if (url.protocol !== 'https:') {
    throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, 'http.fetch 只允许 https')
  }
  if (url.username || url.password) {
    throw new AppError(ERROR_CODES.PLUGIN_PERMISSION_DENIED, 'http.fetch url 不得携带凭据')
  }
  return url
}

export function sanitizePluginHttpRequestHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch headers 必须是对象')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_HEADERS) {
    throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch headers 过多')
  }
  const out: Record<string, string> = {}
  for (const [key, value] of entries) {
    const name = String(key).trim().toLowerCase()
    if (!/^[a-z0-9-]{1,64}$/.test(name)) continue
    if (FORBIDDEN_REQUEST_HEADERS.has(name)) continue
    if (typeof value !== 'string') continue
    if (value.length > MAX_HEADER_VALUE) continue
    out[name] = value
  }
  return out
}

export function sanitizePluginHttpResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of headers.entries()) {
    const name = key.toLowerCase()
    if (!RETURNED_RESPONSE_HEADERS.has(name)) continue
    out[name] = value.length > MAX_HEADER_VALUE ? value.slice(0, MAX_HEADER_VALUE) : value
  }
  return out
}

export function createPluginHttpService(options: PluginHttpServiceOptions): PluginHttpService {
  const timeoutMs = options.timeoutMs ?? PLUGIN_HTTP_TIMEOUT_MS
  const maxRequestBytes = options.maxRequestBytes ?? PLUGIN_HTTP_MAX_REQUEST_BYTES
  const maxResponseBytes = options.maxResponseBytes ?? PLUGIN_HTTP_MAX_RESPONSE_BYTES
  const fetchImpl =
    options.fetchImpl ??
    ((input: string, init?: Record<string, unknown>) =>
      (globalThis.fetch as unknown as (input: string, init?: Record<string, unknown>) => Promise<Response>)(
        input,
        init
      ))

  return {
    async fetch(input) {
      if (!input || typeof input !== 'object') {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch 参数必须是对象')
      }
      const url = parsePluginHttpUrl(input.url)
      const method = String(input.method ?? 'GET').toUpperCase()
      if (!ALLOWED_METHODS.has(method)) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `http.fetch 不支持方法：${method}`)
      }
      // host 带显式端口（默认 443 时 URL.host 省略端口）：allowlist 也可写 host:port，避免同域任意端口 SSRF
      const decision = options.check({ type: 'http', host: url.host.toLowerCase() })
      if (!decision.allowed) deny(decision.reason)

      const headers = sanitizePluginHttpRequestHeaders(input.headers)
      let body: string | undefined
      if (input.body !== undefined) {
        if (method === 'GET' || method === 'HEAD') {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `${method} 不允许 body`)
        }
        if (typeof input.body !== 'string') {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, 'http.fetch body 必须是字符串')
        }
        if (Buffer.byteLength(input.body, 'utf8') > maxRequestBytes) {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `http.fetch body 超过 ${maxRequestBytes} 字节`)
        }
        body = input.body
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetchImpl(url.toString(), {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: controller.signal
        })
        // 手动重定向：不跟随，避免跳到未授权域；也不把 Location 透给插件
        const resultHeaders = sanitizePluginHttpResponseHeaders(response.headers)
        let text = ''
        if (method !== 'HEAD' && response.body) {
          const reader = response.body.getReader()
          let total = 0
          const chunks: Uint8Array[] = []
          while (total < maxResponseBytes) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            const remaining = maxResponseBytes - total
            const slice = value.length > remaining ? value.subarray(0, remaining) : value
            chunks.push(slice)
            total += slice.length
          }
          if (total >= maxResponseBytes) {
            try {
              await reader.cancel()
            } catch {
              /* ignore */
            }
          }
          text = Buffer.concat(chunks).toString('utf8')
        }
        return { status: response.status, headers: resultHeaders, body: text }
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') {
          throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `http.fetch 超时（${timeoutMs}ms）`)
        }
        const message = (error as Error)?.message ?? String(error)
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, `http.fetch 失败：${message}`)
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
