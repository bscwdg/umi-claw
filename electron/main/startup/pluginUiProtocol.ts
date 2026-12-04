// electron/main/startup/pluginUiProtocol.ts —— A：umi-plugin:// 协议（只服务已信任插件的 ui/）
//
// 为什么单独一个协议：插件包在 <dataDir>/plugin-packages/<id>/<version>/，不在
// renderer 的 app:// 根目录里；同时不能把 UI 代码塞进 IPC 字符串（大文件/缓存/相对
// import 都不好处理）。协议处理器只做三件事：
//   1. 解析 <id>/<相对路径>，交给 readInstalledUiFile 校验 uiTrust + SIGNATURE + sha256；
//   2. 路径穿越/未签名/哈希不匹配一律 403/404；
//   3. 返回带 Content-Type 的字节。
// 它不判断插件 UI 运行时权限；A 的信任边界是“是否允许加载”（uiTrust），
// 加载后的代码与宿主同页同权，这一点写在 ADR 里。

export interface PluginUiProtocolDeps {
  dataDir: () => string
  register: (scheme: string, handler: (request: { url: string }) => Promise<Response>) => void
  readFile: (
    dataDir: string,
    pluginId: string,
    relPath: string
  ) => { ok: true; data: Buffer; contentType: string } | { ok: false; code: string; message: string }
  logger?: (message: string) => void
}

const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/

export interface ParsedPluginUiUrl {
  pluginId: string
  relPath: string
  /** 可选版本前缀：/v/<version>/ui/...，用于让相对 import 也换 URL（module map 不会复用旧子模块） */
  version?: string
}

export function parsePluginUiUrl(rawUrl: string): ParsedPluginUiUrl | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'umi-plugin:') return null
  const pluginId = url.hostname.toLowerCase()
  if (!PLUGIN_ID.test(pluginId)) return null
  let segments: string[]
  try {
    segments = url.pathname
      .replace(/^\/+/, '')
      .split('/')
      .filter(Boolean)
      .map((part) => decodeURIComponent(part))
  } catch {
    return null
  }
  let version: string | undefined
  if (segments[0] === 'v') {
    version = segments[1]
    segments = segments.slice(2)
    if (!version || !/^[A-Za-z0-9._-]{1,64}$/.test(version)) return null
  }
  const relPath = segments.join('/')
  if (!relPath || !relPath.startsWith('ui/') || relPath.includes('\\') || relPath.includes('..')) return null
  return version ? { pluginId, relPath, version } : { pluginId, relPath }
}

export function registerPluginUiProtocol(deps: PluginUiProtocolDeps): void {
  deps.register('umi-plugin', async (request) => {
    const parsed = parsePluginUiUrl(request.url)
    if (!parsed) return new Response('Forbidden', { status: 403 })
    const result = deps.readFile(deps.dataDir(), parsed.pluginId, parsed.relPath)
    if (!result.ok) {
      deps.logger?.(`[plugin-ui] ${parsed.pluginId}/${parsed.relPath}: ${result.code} ${result.message}`)
      const status = result.code === 'PLUGIN_UI_NOT_TRUSTED' ? 403 : 404
      return new Response(status === 403 ? 'Forbidden' : 'Not Found', { status })
    }
    return new Response(new Uint8Array(result.data), {
      status: 200,
      headers: {
        'Content-Type': result.contentType,
        'Cache-Control': 'no-store',
        // renderer 从 app:// 跨 origin 动态 import；显式放行，避免被 CORS 拦。
        'Access-Control-Allow-Origin': '*'
      }
    })
  })
}
