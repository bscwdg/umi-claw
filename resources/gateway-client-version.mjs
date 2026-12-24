// resources/gateway-client-version.mjs —— WS 路由握手用的客户端版本解析
//
// 为什么：approval-route / workflow-route 曾各自写死 CLIENT_VERSION（2026.11.1 / 2026.11.13），
// 网关会把这些常驻路由识别成旧客户端。宿主通过 UMI_OPENCLAW_PACKAGE_JSON 注入当前安装的
// OpenClaw package.json 路径；每次握手重新读取 version，核心升级后也不会残留旧版本号。

import { readFileSync } from 'node:fs'

export const OPENCLAW_PACKAGE_JSON_ENV = 'UMI_OPENCLAW_PACKAGE_JSON'

/**
 * 从宿主注入的 OpenClaw package.json 读取当前版本。
 * 读不到时返回 unknown 而不是旧版本号，避免继续伪装成旧客户端。
 */
export function resolveGatewayClientVersion(env = process.env) {
  const packageJson = typeof env[OPENCLAW_PACKAGE_JSON_ENV] === 'string'
    ? env[OPENCLAW_PACKAGE_JSON_ENV].trim()
    : ''
  if (packageJson) {
    try {
      const parsed = JSON.parse(readFileSync(packageJson, 'utf8'))
      if (parsed && typeof parsed.version === 'string') {
        const version = parsed.version.trim()
        if (version) return version
      }
    } catch {
      // 版本文件缺失/损坏不能阻断路由启动；它只影响握手展示与兼容提示。
    }
  }
  return 'unknown'
}
