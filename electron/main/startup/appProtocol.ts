// electron/main/startup/appProtocol.ts —— 自定义 app:// 协议（渲染端静态资源）
//
// 为什么从 index.ts 拆出：这段同时是「URL → 磁盘路径」的安全边界（路径穿越 403）和
// Content-Type 映射，放在启动编排里无法单独验证。拆纯函数 + 注册函数后：
// - resolveAppProtocolPath 只做归一化/边界检查（可对任意 URL 断言 403）；
// - registerAppProtocol 只负责读文件/拼 Response，index 一行注册；
// - Windows 下的反斜杠穿越（app://x/..\..\..）由 resolve 规范化 + 前缀检查挡住。
//
// 已知边界：outDir 内的 junction/symlink 可指向目录外（路径前缀检查不会 realpath）。
// 与 HEAD 旧实现同等；仅在「本地可写安装目录 + 预置链接」时可利用，后续可加 realpath 复核。

import { readFileSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'

export interface AppProtocolRequestLike {
  url: string
}

export type AppProtocolPathResult =
  | { ok: true; filePath: string }
  | { ok: false; reason: 'forbidden' }

/**
 * app:// URL → 磁盘绝对路径。
 *
 * - 去掉开头的所有 `/` 与 `\\`（app:///assets/x 会得到 /assets/x，Windows join 会当绝对路径）；
 * - 空路径 → renderer/index.html；
 * - 去掉 `?`/`#`；
 * - resolve 后必须落在 outDir 内（含 outDir 本身），否则 403。
 */
export function resolveAppProtocolPath(rawUrl: string, outDir: string): AppProtocolPathResult {
  let urlPath = rawUrl.replace('app://', '')
  while (urlPath.startsWith('/') || urlPath.startsWith('\\')) {
    urlPath = urlPath.substring(1)
  }
  if (urlPath === '' || urlPath === '/') {
    urlPath = 'renderer/index.html'
  }
  urlPath = urlPath.split('?')[0].split('#')[0]

  const filePath = resolve(outDir, urlPath)
  if (filePath !== outDir && !filePath.startsWith(outDir + sep)) {
    return { ok: false, reason: 'forbidden' }
  }
  return { ok: true, filePath }
}

/** 扩展名 → Content-Type（Vite dev 的 JS 模块必须 text/javascript，否则浏览器拒绝） */
export function contentTypeFor(filePath: string): string {
  const ext = parse(filePath).ext
  if (ext === '.js' || ext === '.mjs') return 'text/javascript'
  if (ext === '.css') return 'text/css'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.json') return 'application/json'
  if (ext === '.png') return 'image/png'
  // 内置桌宠动作图集：WebP（alpha）由渲染端解码。
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  return 'text/html'
}

export interface RegisterAppProtocolDeps {
  /** __dirname（dist-electron/main）；outDir = resolve(join(appRoot,'..')) */
  appRoot: string
  handle(scheme: string, handler: (request: AppProtocolRequestLike) => Promise<Response>): void
  logger?: (message: string) => void
}

export function registerAppProtocol(deps: RegisterAppProtocolDeps): void {
  const outDir = resolve(join(deps.appRoot, '..'))
  const log = deps.logger ?? ((m: string) => console.error(m))

  deps.handle('app', async (request) => {
    const resolved = resolveAppProtocolPath(request.url, outDir)
    if (!resolved.ok) return new Response('Forbidden', { status: 403 })
    try {
      const data = readFileSync(resolved.filePath)
      return new Response(data, {
        headers: { 'Content-Type': contentTypeFor(resolved.filePath) }
      })
    } catch (error) {
      log(`[Protocol] 无法读取文件: ${resolved.filePath} ${(error as Error)?.message ?? error}`)
      return new Response('Not Found', { status: 404 })
    }
  })
}
