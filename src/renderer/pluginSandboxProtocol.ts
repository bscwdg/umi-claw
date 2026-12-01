// src/renderer/pluginSandboxProtocol.ts —— Phase-3 第三方 UI 沙箱协议（C7 spike）
//
// 结论（C7）：第三方 UI 不进入宿主 Vue 树，而是放进 **sandboxed iframe**：
// - sandbox 只给 `allow-scripts`（无 allow-same-origin / popups / top-navigation / forms）；
// - 宿主与 iframe 只通过 postMessage JSON RPC 通信，消息必须校验来源 window、类型、id 与体积；
// - 主题只注入 token 白名单（`--umi-*`），路由回退/导航由宿主接管（不允许 iframe 直接改 hash）；
// - iframe 文档固定 CSP：default-src 'none'，仅允许内联样式/脚本与 data: 图片。
//
// 本文件是纯逻辑（可单测）；Vue 组件只负责 iframe 生命周期与事件绑定。

export const SANDBOX_PROTOCOL_VERSION = 1
export const SANDBOX_MAX_PAYLOAD_BYTES = 256 * 1024
export const SANDBOX_MAX_ID_LENGTH = 64
export const SANDBOX_MAX_ROUTE_LENGTH = 200

const TOKEN_KEY_RE = /^--umi-[a-z0-9-]{1,64}$/
// 主题值用白名单而不是黑名单：只允许颜色/数字/长度/var() 这类普通 CSS 值；
// 反斜杠转义（\75 rl）、注释（/*）、url()/expression()/javascript: 全部拒绝。
const TOKEN_VALUE_RE = /^[\w\s#%(),.+-]{1,200}$/
const TOKEN_VALUE_FORBIDDEN = /url|expression|javascript|\\|\/\*|@import|<\/?|[;{}]/i
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const METHODS_RESERVED = new Set(['__proto__', 'prototype', 'constructor'])

export type SandboxTheme = Record<string, string>

export interface SandboxHostOptions {
  /** 目标 iframe 的 contentWindow（来源校验用） */
  getFrameWindow: () => Window | null
  /** 发回 iframe 的消息 */
  postMessage: (message: unknown) => void
  /** 插件 id（只做诊断/授权上下文；实际调用仍由宿主按 id 收窄） */
  pluginId?: string
  /** 允许 iframe 调用的 main 侧方法 allowlist；缺省空 = 全部拒绝 */
  allowedMethods?: readonly string[]
  /** 允许插件调用的服务方法（插件自己的 main 侧方法；宿主再按插件 id 收窄） */
  invoke: (method: string, payload: unknown) => Promise<unknown>
  /** 允许的宿主路由（iframe 只能请求跳转到白名单） */
  allowedRoutes: readonly string[]
  onNavigate?: (path: string) => void
  onResize?: (height: number) => void
  onReady?: () => void
  maxPayloadBytes?: number
  /** 允许的 event.origin；sandbox 无 allow-same-origin 时为 'null' */
  expectedOrigin?: string
}

export interface SandboxHostBridge {
  handle: (event: MessageEvent) => void
  sendInit: (theme: SandboxTheme, locale?: string) => void
  dispose: () => void
}

interface FrameMessageBase {
  protocol: number
}

export type FrameToHostMessage =
  | (FrameMessageBase & { type: 'ready' })
  | (FrameMessageBase & { type: 'invoke'; id: string; method: string; payload?: unknown })
  | (FrameMessageBase & { type: 'navigate'; path: string })
  | (FrameMessageBase & { type: 'resize'; height: number })

/** 主题只接受 `--umi-*` 键与安全值：杜绝把任意 CSS/选择器注入宿主或 iframe */
export function sanitizeSandboxTheme(raw: unknown): SandboxTheme {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: SandboxTheme = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const token = String(key).trim()
    if (!TOKEN_KEY_RE.test(token)) continue
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || text.length > 200) continue
    if (!TOKEN_VALUE_RE.test(text)) continue
    if (TOKEN_VALUE_FORBIDDEN.test(text)) continue
    out[token] = text
  }
  return out
}

function themeCss(theme: SandboxTheme): string {
  const entries = Object.entries(theme)
  if (!entries.length) return ''
  return `:root{${entries.map(([key, value]) => `${key}:${value}`).join(';')};}`
}

/**
 * 生成 iframe 文档：宿主只注入主题变量 + 固定 CSP；插件自己的 HTML/JS 原样放进去，
 * 由 sandbox + CSP 双重限制（spike 阶段 script-src 允许 inline；正式版需改 nonce + 构建产物）。
 */
export function buildSandboxDocument(pluginHtml: string, theme: SandboxTheme): string {
  const safeTheme = sanitizeSandboxTheme(theme)
  const csp = [
    "default-src 'none'",
    "img-src data:",
    "style-src 'unsafe-inline'",
    "script-src 'unsafe-inline'",
    "connect-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
  return [
    '<!DOCTYPE html>',
    '<html><head>',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta charset="utf-8">',
    `<style>html,body{margin:0;padding:0;background:var(--umi-bg,transparent);color:var(--umi-fg,#222);}${themeCss(safeTheme)}</style>`,
    '</head><body>',
    pluginHtml,
    '</body></html>'
  ].join('')
}

function isFrameMessage(value: unknown): value is FrameToHostMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const msg = value as Record<string, unknown>
  if (msg.protocol !== SANDBOX_PROTOCOL_VERSION) return false
  if (msg.type === 'ready') return true
  if (msg.type === 'invoke') {
    return (
      typeof msg.id === 'string' &&
      ID_RE.test(msg.id) &&
      typeof msg.method === 'string' &&
      msg.method.length > 0 &&
      msg.method.length <= SANDBOX_MAX_ID_LENGTH
    )
  }
  if (msg.type === 'navigate') {
    return typeof msg.path === 'string' && msg.path.length > 0 && msg.path.length <= SANDBOX_MAX_ROUTE_LENGTH
  }
  if (msg.type === 'resize') return typeof msg.height === 'number' && Number.isFinite(msg.height)
  return false
}

function payloadBytes(value: unknown): number {
  if (!isSerializableSandboxValue(value)) return Number.POSITIVE_INFINITY
  try {
    return new TextEncoder().encode(JSON.stringify(value ?? null)).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * payload 只允许 structured-clone 里可 JSON 化的简单类型（普通对象/数组/字符串/数字/布尔/null）；
 * ArrayBuffer/Blob/Map/Set/函数/循环引用一律拒绝——否则 JSON.stringify 会退化成 {} 绕过体积上限。
 */
export function isSerializableSandboxValue(value: unknown, depth = 0): boolean {
  if (depth > 20) return false
  if (value === null || value === undefined) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value)
  if (type !== 'object') return false
  if (Array.isArray(value)) return value.every((item) => isSerializableSandboxValue(item, depth + 1))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(value as Record<string, unknown>).every((item) =>
    isSerializableSandboxValue(item, depth + 1)
  )
}

export function createSandboxHostBridge(options: SandboxHostOptions): SandboxHostBridge {
  const maxPayloadBytes = options.maxPayloadBytes ?? SANDBOX_MAX_PAYLOAD_BYTES
  let disposed = false

  return {
    sendInit(theme, locale) {
      if (disposed) return
      options.postMessage({
        protocol: SANDBOX_PROTOCOL_VERSION,
        type: 'init',
        theme: sanitizeSandboxTheme(theme),
        locale: typeof locale === 'string' ? locale.slice(0, 32) : 'zh-CN'
      })
    },

    handle(event) {
      if (disposed) return
      const frame = options.getFrameWindow()
      // 只认自己的 iframe window + 预期 origin（opaque origin 为 'null'）
      if (!frame || event.source !== frame) return
      if (event.origin !== (options.expectedOrigin ?? 'null')) return
      if (!isFrameMessage(event.data)) return
      const msg = event.data
      if (msg.type === 'ready') {
        try {
          options.onReady?.()
        } catch {
          /* 插件回调失败不能影响宿主消息循环 */
        }
        return
      }
      if (msg.type === 'navigate') {
        if (!options.allowedRoutes.includes(msg.path)) {
          options.postMessage({
            protocol: SANDBOX_PROTOCOL_VERSION,
            type: 'rejected',
            reason: 'route-not-allowed',
            path: msg.path
          })
          return
        }
        try {
          options.onNavigate?.(msg.path)
        } catch {
          /* ignore */
        }
        return
      }
      if (msg.type === 'resize') {
        const height = Math.max(0, Math.min(4096, Math.floor(msg.height)))
        try {
          options.onResize?.(height)
        } catch {
          /* 尺寸回调失败不影响协议 */
        }
        return
      }
      // invoke：先过方法 allowlist（空 = 全拒），再校验 payload 类型/体积
      const method = msg.method
      const methodAllowed =
        Boolean(method) &&
        method.length <= SANDBOX_MAX_ID_LENGTH &&
        !METHODS_RESERVED.has(method) &&
        !method.includes(':') &&
        (options.allowedMethods ?? []).includes(method)
      if (!methodAllowed) {
        options.postMessage({
          protocol: SANDBOX_PROTOCOL_VERSION,
          type: 'invoke-result',
          id: msg.id,
          ok: false,
          error: 'method-not-allowed'
        })
        return
      }
      if (payloadBytes(msg.payload) > maxPayloadBytes) {
        options.postMessage({
          protocol: SANDBOX_PROTOCOL_VERSION,
          type: 'invoke-result',
          id: msg.id,
          ok: false,
          error: 'payload-too-large'
        })
        return
      }
      void options
        .invoke(msg.method, msg.payload)
        .then((data) => {
          if (disposed) return
          options.postMessage({
            protocol: SANDBOX_PROTOCOL_VERSION,
            type: 'invoke-result',
            id: msg.id,
            ok: true,
            data
          })
        })
        .catch((error: unknown) => {
          if (disposed) return
          options.postMessage({
            protocol: SANDBOX_PROTOCOL_VERSION,
            type: 'invoke-result',
            id: msg.id,
            ok: false,
            error: error instanceof Error ? error.name : 'invoke-failed'
          })
        })
    },

    dispose() {
      disposed = true
    }
  }
}
