// electron/main/services/pluginInstaller.ts —— `.umi-plugin` 安装/更新/回滚/卸载（C2）
//
// 安装顺序固定：验签 → 安全解包到临时目录 → 写 packageDir → 数据快照 → 更新状态。
// 任何一步失败都不碰现有安装；回滚只切版本并恢复对应数据快照。

import AdmZip from 'adm-zip'
import { isSafeRevocationId } from './revocationId'
import { createHash, createPublicKey, verify as verifyEd25519 } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { verifyPluginPackage, type PluginKeyring } from './pluginPackage'
import { canonicalSignaturePayload, fingerprintFromPublicKey, validateSignatureShape } from './pluginPackageFormat'
import type { PluginPermissions, PluginUiDeclaration } from '../kernel/manifest'
import { parseUiDeclaration } from '../kernel/manifest'
import { describePermissions, diffPermissions, normalizePermissionList } from './pluginPermissionText'
import { HOST_API_VERSION, apiVersionSupport, parsePluginPermissions, satisfiesHostRange } from '../kernel/manifest'
import { validateCapabilityConsistency } from '../kernel/capabilityConsistency'
import { removePluginLogs } from './pluginLogSink'

export interface PluginTrustEntry {
  fingerprint: string
  keyId: string
  firstSeen: number
  lastSeen: number
}

export interface PluginTrustState {
  schema: 1
  keys: Record<string, PluginTrustEntry>
}

function trustPath(dataDir: string): string {
  return join(dataDir, 'plugin-trust.json')
}

function readTrust(dataDir: string): PluginTrustState {
  try {
    const parsed = JSON.parse(readFileSync(trustPath(dataDir), 'utf8')) as PluginTrustState
    if (parsed.schema === 1 && parsed.keys && typeof parsed.keys === 'object') return parsed
  } catch {
    // 坏文件按空 trust；安装时重建
  }
  return { schema: 1, keys: {} }
}

function writeTrust(dataDir: string, trust: PluginTrustState): void {
  mkdirSync(dataDir, { recursive: true })
  const file = trustPath(dataDir)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(trust, null, 2), 'utf8')
  renameSync(tmp, file)
}
export interface InstallRecord {
  id: string
  version: string
  name: string
  /** manifest description；列表/详情展示用，缺省为空 */
  description?: string
  packageDir: string
  dataDir: string
  trustLevel: 'official' | 'partner' | 'self'
  keyId: string
  /** 安装时验签得到的 Ed25519 公钥指纹；读 UI 时用它对签名公钥再核对 */
  fingerprint?: string
  enabled: boolean
  /** C2 安装态：正常运行 installed；启动失败/异常 broken（UI 可提示） */
  status?: 'installed' | 'broken'
  /** broken 时的最近错误（脱敏路径并截断） */
  lastError?: string
  /** C3：清单 apiVersion（0 = N-1，运行时显示弃用告警） */
  apiVersion?: number
  installedAt: number
  updatedAt: number
  entry: string
  permissions?: PluginPermissions
  configSchema?: Record<string, unknown>
  /** A：同页插件页面声明（仅可信自签插件可开启 uiTrust） */
  ui?: PluginUiDeclaration
  /** uiTrust 默认 blocked；更新/回滚/换 key/吊销均重置 */
  uiTrust?: 'blocked' | 'allowed'
  uiTrustedAt?: number
  previous?: {
    apiVersion?: number
    version: string
    name?: string
    description?: string
    keyId?: string
    fingerprint?: string
    trustLevel?: 'official' | 'partner' | 'self'
    packageDir: string
    dataDir: string
    backupDir: string | null
    installedAt: number
    permissions?: PluginPermissions
    configSchema?: Record<string, unknown>
    ui?: PluginUiDeclaration
  }
}

export interface InstallState {
  schema: 1
  plugins: Record<string, InstallRecord>
}

export interface InstallOptions {
  dataDir: string
  packageFile: string
  keyring?: PluginKeyring
  allowSelfSigned?: boolean
  tofuFingerprint?: string
  /** 安装页预览时拿到的包 sha256：安装前比对，防止"预览后被换包"（TOCTOU） */
  expectedSha256?: string
  /** 宿主 child 入口；C2 staging 到 <dataDir>/plugin-runtime/<hostVersion>/ */
  stagingChildSource?: string
  /** 实际用于启动的宿主 child 入口（Electron utilityProcess 须在 app 内） */
  hostChildEntry?: string
  hostVersion?: string
  now?: number
  maxBackups?: number
}

function sha256File(file: string): string {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

export type DownloadResult =
  | { ok: true; file: string; bytes: number }
  | { ok: false; code: string; message: string }

type PinnedInit = {
  signal?: AbortSignal
  pinnedAddresses?: Array<{ address: string; family: number }>
}

/** node:https lookup 回调：Node20+ autoSelectFamily 会传 {all:true} 并要求数组 */
export function createPinnedLookup(
  pinned: { address: string; family: number } | Array<{ address: string; family: number }>
) {
  const addresses = Array.isArray(pinned) ? pinned : [pinned]
  const first = addresses[0]
  return (
    _hostname: string,
    options: unknown,
    callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
  ): void => {
    if (!first) {
      callback(new Error('没有可用的已校验地址') as NodeJS.ErrnoException, '', 0)
      return
    }
    if ((options as { all?: boolean } | undefined)?.all) {
      // 多 A/AAAA 全交给 autoSelectFamily/round-robin，第一个不通可回退
      callback(null, addresses)
    } else {
      callback(null, first.address, first.family)
    }
  }
}

/**
 * 默认下载 fetch：把已校验的 IP 传给 node:https 的 lookup（连接 pin 到该地址），
 * 消除「DNS 校验 → fetch 重新解析」的 rebinding 窗口。TLS SNI 仍用 hostname。
 */
export function pinnedNodeFetch(url: string, init?: PinnedInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const pinned = init?.pinnedAddresses
    const req = requestFn(
      parsed,
      {
        method: 'GET',
        headers: { 'user-agent': 'umi-claw-plugin-download/1', 'accept-encoding': 'identity' },
        signal: init?.signal,
        ...(pinned ? { lookup: createPinnedLookup(pinned) } : {})
      },
      (res) => {
        resolve({
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          url: parsed.toString(),
          headers: { get: (name: string) => res.headers[String(name).toLowerCase()]?.toString() ?? null },
          body: Readable.toWeb(res),
          // 3xx 时 node:stream 在 Node20 上 cancel web stream 会抛 ERR_INVALID_STATE，保留原流改为 resume
          __rawResponse: res
        } as unknown as Response)
      }
    )
    req.on('error', reject)
    req.end()
  })
}

export interface DownloadPluginPackageOptions {
  fetchImpl?: typeof fetch
  maxBytes?: number
  timeoutMs?: number
  /** 仅本地开发：允许 http://127.0.0.1|localhost，且最终 URL 仍须为 localhost（默认 false，生产只走 https） */
  allowInsecureLocalhost?: boolean
  expectedSha256?: string
  /** 测试注入；默认 node:dns */
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  /** 最大重定向次数（默认 5） */
  maxRedirects?: number
}

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024

/** 拒绝 SSRF：loopback/私网/链路本地/保留地址（IPv4 与 IPv6） */
export function isPrivateAddress(address: string): boolean {
  let ip = String(address ?? '').toLowerCase().trim()
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
  if (!ip) return true

  // IPv6 字面量：hostname 不含 ':' 时绝不能按 'fc'/'fd' 前缀判断（会误杀 fdroid.org）
  if (ip.includes(':')) {
    if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1') return true
    if (ip.startsWith('::ffff:')) {
      const rest = ip.slice(7)
      if (rest.includes('.')) return isPrivateAddress(rest)
      // ::ffff:7f00:1 → 127.0.0.1
      const hex = rest.split(':')
      if (hex.length === 2) {
        const hi = parseInt(hex[0], 16)
        const lo = parseInt(hex[1], 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
        }
      }
      return false
    }
    // fe80::/10
    if (/^fe[89ab]/.test(ip)) return true
    // fec0::/10 site-local
    if (/^fe[c-f]/.test(ip)) return true
    // fc00::/7 unique local
    if (/^f[cd]/.test(ip)) return true
    // NAT64 / 6to4 / Teredo
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2002:') || ip.startsWith('2001:0')) return true
    return false
  }

  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isAllowedPluginUrl(raw: string, allowInsecureLocalhost: boolean): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  const localhost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && localhost && allowInsecureLocalhost)
}

async function readBodyLimited(
  res: Response,
  maxBytes: number,
  controller: AbortController
): Promise<{ ok: true; body: Buffer } | { ok: false; message: string }> {
  const stream = (res as unknown as { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } }).body
  const reader = typeof stream?.getReader === 'function' ? stream.getReader() : null
  if (reader) {
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            controller.abort()
            try {
              await reader.cancel()
            } catch {
              /* 取消失败也要拒绝 */
            }
            return { ok: false, message: `安装包超过下载上限（${maxBytes} 字节）` }
          }
          chunks.push(Buffer.from(value))
        }
      }
      return { ok: true, body: Buffer.concat(chunks) }
    } catch (e) {
      controller.abort()
      return { ok: false, message: controller.signal.aborted ? '下载超时' : `下载失败：${(e as Error)?.message ?? e}` }
    }
  }
  // 测试/旧 fetch 兜底：没有可读流时只能全量读取后再限流
  const body = Buffer.from(await res.arrayBuffer())
  if (body.byteLength > maxBytes) {
    controller.abort()
    return { ok: false, message: `安装包超过下载上限（${maxBytes} 字节）` }
  }
  return { ok: true, body }
}

/**
 * C2 侧载 URL：只允许 https（localhost 可显式放行 http），**跟随重定向后校验最终 URL**，
 * 下载上限 64MB（流式累计，超限立即 abort），超时 AbortController；
 * 先写临时文件再 rename；expectedSha256 大小写不敏感比较。
 */
export async function downloadPluginPackage(
  url: string,
  targetFile: string,
  options: DownloadPluginPackageOptions = {}
): Promise<DownloadResult> {
  const rawUrl = String(url ?? '').trim()
  if (!rawUrl) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少下载 URL' }
  const allowInsecure = options.allowInsecureLocalhost === true
  if (!isAllowedPluginUrl(rawUrl, allowInsecure)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: '只允许 https 下载（localhost 可显式放行 http）' }
  }
  const targetInput = String(targetFile ?? '').trim()
  if (!targetInput) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少下载目标路径' }
  const target = resolve(targetInput)
  const maxBytes = Math.max(1, Math.min(MAX_DOWNLOAD_BYTES, options.maxBytes ?? MAX_DOWNLOAD_BYTES))
  const timeoutMs = Math.max(1000, Math.min(5 * 60_000, options.timeoutMs ?? 60_000))
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: RequestInit) => pinnedNodeFetch(input, init as PinnedInit))
  if (typeof fetchImpl !== 'function') {
    return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '当前环境没有 fetch，无法下载' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const staging = `${target}.tmp-${process.pid}-${Date.now()}`
  const lookupFn =
    options.lookup ?? ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }))
  const lookupWithTimeout = (hostname: string): Promise<Array<{ address: string; family: number }>> =>
    Promise.race([
      lookupFn(hostname),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs)
      })
    ])
  const maxRedirects = Math.max(0, Math.min(10, options.maxRedirects ?? 5))

  /** 解析并拒绝内网/loopback 目标（localhost 仅在 allowInsecure 时放行 loopback） */
  const resolveAllowed = async (
    u: URL
  ): Promise<{ error: string } | { addresses?: Array<{ address: string; family: number }> }> => {
    const localhost = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    if (localhost && allowInsecure) return {}
    if (isPrivateAddress(u.hostname)) return { error: `不允许访问内网地址：${u.hostname}` }
    try {
      const addresses = await lookupWithTimeout(u.hostname)
      if (!addresses.length) return { error: `域名解析失败：${u.hostname}` }
      const blocked = addresses.find((item) => isPrivateAddress(item.address))
      if (blocked) return { error: `域名解析到内网地址：${u.hostname}` }
      return { addresses }
    } catch (e) {
      return { error: `域名解析失败：${u.hostname}（${(e as Error)?.message ?? e}）` }
    }
  }

  const initialHost = (() => {
    try {
      return new URL(rawUrl).hostname
    } catch {
      return ''
    }
  })()
  const initialLocalhost = initialHost === '127.0.0.1' || initialHost === 'localhost'
  try {
    let current = new URL(rawUrl)
    let res: Response | null = null
    let redirects = 0
    while (true) {
      const resolved = await resolveAllowed(current)
      if ('error' in resolved) {
        controller.abort()
        return { ok: false, code: 'VALIDATION_ERROR', message: resolved.error }
      }
      res = await fetchImpl(current.toString(), {
        signal: controller.signal,
        redirect: 'manual',
        ...(resolved.addresses?.length ? { pinnedAddresses: resolved.addresses } : {})
      } as RequestInit)
      if (!res || typeof res.ok !== 'boolean') {
        return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '下载响应不合法' }
      }
      const status = Number(res.status) || 200
      if (status >= 300 && status < 400 && status !== 304) {
        const location = res.headers?.get?.('location')
        if (!location) {
          controller.abort()
          return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '重定向缺少 Location' }
        }
        if (redirects >= maxRedirects) {
          controller.abort()
          return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '重定向次数过多' }
        }
        // Node20 对 Readable.toWeb 的 cancel 会 ERR_INVALID_STATE；3xx 直接 drain/destroy 原 IncomingMessage
        const rawResponse = (res as unknown as { __rawResponse?: { resume?: () => void; destroy?: () => void } }).__rawResponse
        if (rawResponse?.resume) rawResponse.resume()
        else if (rawResponse?.destroy) rawResponse.destroy()
        redirects++
        current = new URL(String(location), current)
        if (!isAllowedPluginUrl(current.toString(), allowInsecure)) {
          controller.abort()
          return { ok: false, code: 'VALIDATION_ERROR', message: `重定向后 URL 不允许：${current.toString()}` }
        }
        continue
      }
      break
    }
    if (!res) return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '下载响应不合法' }
    // 跟随重定向后必须重新校验最终 URL（防 https→http 降级）
    if (typeof res.url === 'string' && res.url) {
      if (!isAllowedPluginUrl(res.url, allowInsecure)) {
        controller.abort()
        return { ok: false, code: 'VALIDATION_ERROR', message: `重定向后 URL 不允许：${res.url}` }
      }
      let finalHost = ''
      try {
        finalHost = new URL(res.url).hostname
      } catch {
        finalHost = ''
      }
      const finalLocalhost = finalHost === '127.0.0.1' || finalHost === 'localhost'
      // 仅本地开发：初始 URL 与最终 URL 都是 localhost 才放行（防远程 302 打本地服务）
      if (finalHost && isPrivateAddress(finalHost) && !(allowInsecure && initialLocalhost && finalLocalhost)) {
        controller.abort()
        return { ok: false, code: 'VALIDATION_ERROR', message: `最终 URL 指向内网地址：${finalHost}` }
      }
    }
    if (!res.ok) {
      controller.abort()
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `下载失败：HTTP ${res.status}` }
    }
    const declared = Number(res.headers?.get?.('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort()
      return { ok: false, code: 'VALIDATION_ERROR', message: `安装包超过下载上限（${maxBytes} 字节）` }
    }
    const read = await readBodyLimited(res, maxBytes, controller)
    if (!read.ok) return { ok: false, code: read.message.includes('超时') ? 'PLUGIN_OPERATION_FAILED' : 'VALIDATION_ERROR', message: read.message }
    const body = read.body
    if (options.expectedSha256) {
      const actual = createHash('sha256').update(body).digest('hex')
      if (actual.toLowerCase() !== String(options.expectedSha256).toLowerCase()) {
        controller.abort()
        return { ok: false, code: 'VALIDATION_ERROR', message: '安装包 sha256 与预期不一致' }
      }
    }
    try {
      mkdirSync(dirname(target), { recursive: true })
    } catch (e) {
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `创建下载目录失败：${(e as Error)?.message ?? e}` }
    }
    writeFileSync(staging, body)
    rmSync(target, { force: true })
    renameSync(staging, target)
    return { ok: true, file: target, bytes: body.byteLength }
  } catch (e) {
    return {
      ok: false,
      code: 'PLUGIN_OPERATION_FAILED',
      message: controller.signal.aborted ? '下载超时' : `下载失败：${(e as Error)?.message ?? e}`
    }
  } finally {
    clearTimeout(timer)
    try {
      rmSync(staging, { force: true })
    } catch {
      /* 临时文件清理失败不覆盖真实结果 */
    }
  }
}

/** C2 URL 预览下载的临时包 TTL 清理（默认 1h；崩溃残留不会无限增长） */
export function purgePluginDownloads(dataDir: string, ttlMs = 60 * 60 * 1000, now = Date.now()): number {
  const dir = join(dataDir, 'plugin-downloads')
  if (!existsSync(dir)) return 0
  let removed = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const full = join(dir, entry.name)
      try {
        if (now - statSync(full).mtimeMs > ttlMs) {
          rmSync(full, { force: true })
          removed++
        }
      } catch {
        /* 单文件清理失败不影响其它 */
      }
    }
  } catch {
    return removed
  }
  return removed
}

export type InstallResult =
  | { ok: true; record: InstallRecord; updated: boolean }
  | { ok: false; code: string; message: string }

export function installStatePath(dataDir: string): string {
  return join(dataDir, 'plugin-install-state.json')
}

export function readInstallState(dataDir: string): InstallState {
  try {
    const parsed = JSON.parse(readFileSync(installStatePath(dataDir), 'utf8')) as InstallState
    if (parsed.schema === 1 && parsed.plugins && typeof parsed.plugins === 'object') return parsed
  } catch {
    // 坏文件按空状态；安装/更新会整体重写
  }
  return { schema: 1, plugins: {} }
}

function writeInstallState(dataDir: string, state: InstallState): void {
  const file = installStatePath(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  renameSync(tmp, file)
}

/**
 * 安装态 lastError 只给排查线索，不落宿主路径。
 *
 * 为什么按「含分隔符的 token」整体替换，而不是精确解析路径：错误文案可能来自
 * NODE_OPTIONS 注入、realpath、PowerShell 等多种来源，形如 `C:\Program Files\...`、
 * `\\srv\share\...`、`/home/alice/...`；精确匹配容易漏（引号/空格/中文冒号都是坑）。
 * 这里宁可过度脱敏：任何含 `\` 或 `/` 的非空白 token 一律换成 `<path>`。
 */
function redactPathLike(text: string): string {
  return String(text).replace(/[^\s\\/]*[\\/][^\s]*/g, '<path>')
}

/** C2 安装态：记录第三方插件启动失败（broken），UI/运维可据此提示 */
export function markPluginRuntimeStatus(
  dataDir: string,
  pluginId: string,
  status: 'installed' | 'broken',
  message?: string
): boolean {
  const state = readInstallState(dataDir)
  const current = state.plugins[pluginId]
  if (!current) return false
  // 不改 updatedAt：它表示「安装/更新时间」，状态写盘不应该篡改这个语义
  // （当前无消费者；若将来要展示「最近状态变化」，另加 statusUpdatedAt）。
  const next: InstallRecord = {
    ...current,
    status,
    lastError: status === 'broken' ? redactPathLike(String(message ?? '启动失败')).slice(0, 300) : undefined
  }
  writeInstallState(dataDir, { schema: 1, plugins: { ...state.plugins, [pluginId]: next } })
  return true
}

function safeEntryName(name: string): string | null {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null
  const parts = name.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return name
}

function extractPackage(packageFile: string, targetDir: string): { ok: true } | { ok: false; code: string; message: string } {
  let zip: AdmZip
  try {
    zip = new AdmZip(packageFile)
  } catch (e) {
    return { ok: false, code: 'PACKAGE_INVALID_ZIP', message: (e as Error).message }
  }
  const entries = zip.getEntries()
  const seen = new Set<string>()
  for (const entry of entries) {
    if (entry.isDirectory) continue
    const name = safeEntryName(entry.entryName)
    if (!name) return { ok: false, code: 'PACKAGE_UNSAFE_PATH', message: entry.entryName }
    if (seen.has(name.toLowerCase())) return { ok: false, code: 'PACKAGE_DUPLICATE_ENTRY', message: name }
    seen.add(name.toLowerCase())
  }
  const staging = `${targetDir}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(staging, { recursive: true })
    for (const entry of entries) {
      if (entry.isDirectory) continue
      const name = safeEntryName(entry.entryName)!
      const out = resolve(staging, name)
      if (!out.startsWith(resolve(staging) + sep)) {
        return { ok: false, code: 'PACKAGE_UNSAFE_PATH', message: name }
      }
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, entry.getData())
    }
    mkdirSync(dirname(targetDir), { recursive: true })
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 })
    renameSync(staging, targetDir)
    return { ok: true }
  } catch (e) {
    rmSync(staging, { recursive: true, force: true })
    return { ok: false, code: 'PACKAGE_EXTRACT_FAILED', message: (e as Error).message }
  }
}

/** 第三方安装前能力一致性校验（纯函数，供 parseManifest 与验收复用） */
export function checkThirdPartyCapabilityConsistency(
  raw: { id?: string; capabilities?: unknown; inject?: unknown },
  authorizedServices: string[] = []
): 'PACKAGE_MANIFEST_INVALID' | null {
  const pattern = /^host\.[a-z0-9-]+\.v\d+$/
  const strings = (value: unknown, pattern?: RegExp): string[] | null => {
    if (value === undefined) return []
    if (!Array.isArray(value)) return null
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') return null
      if (pattern && !pattern.test(item)) return null
      out.push(item)
    }
    return out
  }
  const capabilities = strings(raw.capabilities, pattern)
  if (capabilities === null) return 'PACKAGE_MANIFEST_INVALID'
  const inject = strings(raw.inject, /^[a-z][a-z0-9-]*$/)
  if (inject === null) return 'PACKAGE_MANIFEST_INVALID'
  const issues = validateCapabilityConsistency(
    { id: raw.id, capabilities, inject },
    { thirdParty: true, authorizedServices }
  )
  return issues.length ? 'PACKAGE_MANIFEST_INVALID' : null
}

const RESERVED_PLUGIN_IDS = new Set(['work', 'marketing', 'hello', 'host', 'plugin', 'system', 'app', 'umi'])

function parseManifest(
  dir: string,
  hostVersion: string
): {
  id: string
  version: string
  name: string
  description?: string
  apiVersion: number
  permissions?: PluginPermissions
  configSchema?: Record<string, unknown>
  ui?: PluginUiDeclaration
} | { code: string } | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')) as {
      id?: string
      version?: string
      name?: string
      description?: string
      apiVersion?: number
      engines?: { host?: string }
      activation?: unknown
      capabilities?: unknown
      inject?: unknown
      permissions?: PluginPermissions
      configSchema?: Record<string, unknown>
      ui?: unknown
    }
    if (!raw.id || !/^[a-z][a-z0-9-]*$/.test(raw.id)) return null
    if (RESERVED_PLUGIN_IDS.has(raw.id)) return { code: 'PLUGIN_ID_RESERVED' }
    let parsedPermissions: PluginPermissions | undefined
    if (raw.permissions !== undefined) {
      // 与内核 parseManifest 同一套校验：fs 安全路径、network 域名、services allowlist、未知键
      const parsed = parsePluginPermissions(raw.permissions, raw.id)
      if (!parsed.ok) {
        // 保留历史语义：非公开服务仍是 PLUGIN_PERMISSION_DENIED（其余按清单非法处理）
        return { code: /services/i.test(parsed.message) ? 'PLUGIN_PERMISSION_DENIED' : 'PACKAGE_MANIFEST_INVALID' }
      }
      parsedPermissions = parsed.value
    }
    // A3a：第三方也不得声明 onDemand / 空 activation（隔离 runtime 不按 activation 启动，声明无意义）
    if (raw.activation !== undefined) {
      if (!Array.isArray(raw.activation) || raw.activation.length === 0) return { code: 'PACKAGE_MANIFEST_INVALID' }
      for (const when of raw.activation) {
        if (when !== 'onStartup') return { code: 'PACKAGE_MANIFEST_INVALID' }
      }
    }
    if (!raw.version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw.version)) return null
    if (!existsSync(join(dir, 'main.js'))) return null
    const apiVersion = raw.apiVersion === undefined ? HOST_API_VERSION : raw.apiVersion
    if (apiVersionSupport(apiVersion, HOST_API_VERSION) === 'unsupported') {
      return { code: 'PLUGIN_INCOMPATIBLE' }
    }
    if (raw.engines?.host && !satisfiesHostRange(hostVersion, raw.engines.host)) {
      return { code: 'PLUGIN_INCOMPATIBLE' }
    }
    const capabilityError = checkThirdPartyCapabilityConsistency(raw, parsedPermissions?.services ?? [])
    if (capabilityError) return { code: capabilityError }
    const parsedUi = parseUiDeclaration(raw.ui, raw.id)
    if (parsedUi) {
      // 声明了 UI 就必须随包提供入口/样式；签名文件集仍由 pack/verify 保证完整
      if (!existsSync(join(dir, parsedUi.entry))) return { code: 'PACKAGE_MANIFEST_INVALID' }
      for (const style of parsedUi.styles ?? []) {
        if (!existsSync(join(dir, style))) return { code: 'PACKAGE_MANIFEST_INVALID' }
      }
    }
    return {
      id: raw.id,
      version: raw.version,
      name: raw.name ?? raw.id,
      description: typeof raw.description === 'string' ? raw.description.slice(0, 500) : undefined,
      apiVersion,
      permissions: parsedPermissions,
      configSchema: raw.configSchema,
      ui: parsedUi
    }
  } catch {
    return null
  }
}

function timestamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

function copyDir(source: string, target: string): void {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else if (entry.isFile()) copyFileSync(from, to)
  }
}

const SNAPSHOT_MANIFEST_SUFFIX = '.manifest.json'
/** 快照目录里区分「插件数据库」与「plugin-data」两个源；回滚时分别还原 */
const SNAPSHOT_CTX_DB_DIR = '__ctx_db'
const toPosix = (p: string): string => p.split(sep).join('/')
export interface SnapshotManifest {
  schema: 1
  pluginId: string
  createdAt: number
  files: Array<{ path: string; sha256: string }>
}

function walkSnapshotFiles(root: string, current = root, out: string[] = []): string[] {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name)
    const rel = toPosix(relative(root, full))
    if (entry.isSymbolicLink()) {
      throw new Error(`快照不允许符号链接：${rel}`)
    }
    if (entry.isDirectory()) walkSnapshotFiles(root, full, out)
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/** 清单路径 = 快照目录同级，避免把 manifest 复制进插件活数据目录 */
function snapshotManifestPath(root: string): string {
  return root + SNAPSHOT_MANIFEST_SUFFIX
}

/** 生成快照清单（路径 + sha256）；C2「快照可校验」 */
export function writeBackupSnapshotManifest(root: string, pluginId: string, createdAt = Date.now()): SnapshotManifest {
  const files = walkSnapshotFiles(root)
    .sort()
    .map((rel) => ({ path: rel, sha256: createHash('sha256').update(readFileSync(join(root, rel))).digest('hex') }))
  const manifest: SnapshotManifest = { schema: 1, pluginId, createdAt, files }
  writeFileSync(snapshotManifestPath(root), JSON.stringify(manifest, null, 2), 'utf8')
  return manifest
}

/** 校验快照：清单存在/结构合法/pluginId 匹配/文件集合精确匹配/逐文件 sha256 一致 */
export function verifyBackupSnapshot(
  root: string,
  expectedPluginId?: string
): { ok: true } | { ok: false; reason: string } {
  let manifest: SnapshotManifest
  try {
    manifest = JSON.parse(readFileSync(snapshotManifestPath(root), 'utf8')) as SnapshotManifest
  } catch {
    return { ok: false, reason: '缺少或无法解析快照清单' }
  }
  if (!manifest || manifest.schema !== 1 || !Array.isArray(manifest.files)) {
    return { ok: false, reason: '快照清单结构不合法' }
  }
  if (expectedPluginId && manifest.pluginId !== expectedPluginId) {
    return { ok: false, reason: `快照插件 id 不匹配：${String(manifest.pluginId)}` }
  }
  const listed = new Map<string, string>()
  for (const item of manifest.files) {
    const rel = String(item?.path ?? '')
    const invalid =
      !rel ||
      rel.startsWith('/') ||
      rel.includes('\\') ||
      /^[A-Za-z]:/.test(rel) ||
      rel.split('/').some((part) => part === '' || part === '.' || part === '..')
    if (invalid) return { ok: false, reason: `快照清单路径不合法：${rel}` }
    if (listed.has(rel)) return { ok: false, reason: `快照清单重复路径：${rel}` }
    listed.set(rel, String(item?.sha256 ?? ''))
  }
  let actual: string[]
  try {
    actual = walkSnapshotFiles(root).sort()
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message ?? String(e) }
  }
  if (actual.length !== listed.size) {
    return { ok: false, reason: `快照文件数不匹配（清单 ${listed.size} / 实际 ${actual.length}）` }
  }
  for (const rel of actual) {
    const expected = listed.get(rel)
    if (!expected) return { ok: false, reason: `快照多出未登记文件：${rel}` }
    let actualHash: string
    try {
      actualHash = createHash('sha256').update(readFileSync(join(root, rel))).digest('hex')
    } catch (e) {
      return { ok: false, reason: `快照文件读取失败：${rel}（${(e as Error)?.message ?? e}）` }
    }
    if (actualHash !== expected) return { ok: false, reason: `快照文件校验失败：${rel}` }
  }
  return { ok: true }
}

/**
 * 调用方必须先 disposeFor(pluginId) 再进入安装器：这里复制的是已关闭的库目录。
 * 若未来有其它入口绕过 runtime，应把“DB 已关闭”作为显式前置条件，不要猜。
 */
function backupData(dataDir: string, pluginId: string, now: number, maxBackups: number): string | null {
  const source = join(dataDir, 'plugin-data', pluginId)
  // ctx.db 不在 plugin-data 下；不一起快照的话回滚只回滚配置，数据库仍停在新版本 schema。
  const dbSource = join(dataDir, 'plugins', pluginId)
  if (!existsSync(source) && !existsSync(dbSource)) return null
  const root = join(dataDir, 'plugin-backups', pluginId)
  mkdirSync(root, { recursive: true })
  const target = join(root, timestamp(now))
  if (existsSync(source)) copyDir(source, target)
  if (existsSync(dbSource)) copyDir(dbSource, join(target, SNAPSHOT_CTX_DB_DIR))
  writeBackupSnapshotManifest(target, pluginId, now)
  const all = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  while (all.length > maxBackups) {
    const oldest = all.shift()!
    rmSync(join(root, oldest), { recursive: true, force: true })
    rmSync(snapshotManifestPath(join(root, oldest)), { force: true })
  }
  return target
}

function stageChild(options: InstallOptions): string {
  const version = options.hostVersion ?? 'unknown'
  const targetDir = join(options.dataDir, 'plugin-runtime', version)
  const target = join(targetDir, 'pluginProcessChild.js')
  if (options.stagingChildSource && existsSync(options.stagingChildSource)) {
    mkdirSync(targetDir, { recursive: true })
    copyFileSync(options.stagingChildSource, target)
  }
  return target
}

/** C8：安装/更新/回滚/卸载审计（JSONL，不落密钥/绝对用户路径） */
export function appendPluginAudit(
  dataDir: string,
  event: {
    action:
      | 'install'
      | 'update'
      | 'rollback'
      | 'uninstall'
      | 'kill-switch'
      | 'safe-mode'
      | 'start'
      | 'stop'
      | 'grant'
      | 'revoke'
      | 'ui-trust'
    id: string
    version?: string
    ok: boolean
    code?: string
    at?: string
  }
): void {
  try {
    const line = JSON.stringify({
      at: event.at ?? new Date().toISOString(),
      action: event.action,
      id: event.id,
      version: event.version,
      ok: event.ok,
      code: event.code
    })
    mkdirSync(dataDir, { recursive: true })
    appendFileSync(join(dataDir, 'plugin-audit.log'), `${line}\n`, 'utf8')
  } catch {
    // 审计写失败不阻断安装；C8 诊断会暴露日志缺失
  }
}

/** C8：诊断快照（不返回密钥内容） */
export function collectPluginDiagnostics(dataDir: string): {
  installed: number
  backups: number
  auditLines: number
  keyring: boolean
  trust: boolean
  revocations: boolean
} {
  const state = readInstallState(dataDir)
  let backups = 0
  try {
    for (const entry of readdirSync(join(dataDir, 'plugin-backups'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      backups += readdirSync(join(dataDir, 'plugin-backups', entry.name), { withFileTypes: true }).filter((e) => e.isDirectory()).length
    }
  } catch {
    // 无备份目录
  }
  let auditLines = 0
  try {
    auditLines = readFileSync(join(dataDir, 'plugin-audit.log'), 'utf8').split('\n').filter(Boolean).length
  } catch {
    // 无审计
  }
  return {
    installed: Object.keys(state.plugins).length,
    backups,
    auditLines,
    keyring: existsSync(join(dataDir, 'plugin-keys.json')),
    trust: existsSync(join(dataDir, 'plugin-trust.json')),
    revocations: existsSync(join(dataDir, 'plugin-revocations.json'))
  }
}

export interface PluginRevocationEntry {
  at: number
  reason: string
  source?: 'local' | 'index' | 'manual'
}

export interface PluginRevocationsState {
  schema: 1
  /** 吊销 keyId（官方/伙伴 keyring 或自签 key） */
  keys: Record<string, PluginRevocationEntry>
  /** 吊销 TOFU 指纹 */
  fingerprints: Record<string, PluginRevocationEntry>
}


function sanitizeRevocationReason(raw: unknown): string {
  const text = String(raw ?? 'revoked').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return (text || 'revoked').slice(0, 200)
}

function emptyRevocations(): PluginRevocationsState {
  return { schema: 1, keys: Object.create(null), fingerprints: Object.create(null) }
}

function normalizeRevocation(value: unknown): PluginRevocationEntry | null {
  if (value === true) return { at: 0, reason: 'legacy', source: 'local' }
  // 旧文件可能写 "true"/1/-1 这类 truthy 值；true 才吊销，0/false/null 不吊销
  if (typeof value === 'string' && value) return { at: 0, reason: 'legacy', source: 'local' }
  if (typeof value === 'number' && value !== 0) return { at: 0, reason: 'legacy', source: 'local' }
  if (value && typeof value === 'object') {
    const raw = value as { at?: unknown; reason?: unknown; source?: unknown }
    const at = Number(raw.at)
    const source =
      raw.source === 'index' || raw.source === 'manual' || raw.source === 'local'
        ? raw.source
        : 'local'
    return {
      at: Number.isFinite(at) && at > 0 && at < 8.64e15 ? at : 0,
      reason: sanitizeRevocationReason(raw.reason),
      source
    }
  }
  return null
}

/** 读取吊销清单（兼容旧 {keys:{id:true}} 布尔格式，归因为 legacy/local） */
export function readPluginRevocations(dataDir: string): PluginRevocationsState {
  const empty = emptyRevocations()
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'plugin-revocations.json'), 'utf8')) as {
      keys?: Record<string, unknown>
      fingerprints?: Record<string, unknown>
    }
    for (const [id, value] of Object.entries(raw.keys ?? {})) {
      const entry = normalizeRevocation(value)
      if (entry && isSafeRevocationId(id)) empty.keys[id] = entry
    }
    for (const [id, value] of Object.entries(raw.fingerprints ?? {})) {
      const entry = normalizeRevocation(value)
      if (entry && isSafeRevocationId(id)) empty.fingerprints[id] = entry
    }
  } catch {
    /* 无文件/坏文件按空 */
  }
  return empty
}

/** 记录吊销归因（reason/at/source）；原子写盘。C4 索引/本地运营共用。 */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 极端环境不支持 SharedArrayBuffer 时退化为忙等一次 */
  }
}

/** 简单跨进程文件锁：wx 创建 + 重试；10s 视为陈旧锁 */
function withRevocationLock<T>(dataDir: string, fn: () => T): T {
  const lock = join(dataDir, 'plugin-revocations.lock')
  mkdirSync(dirname(lock), { recursive: true })
  let acquired = false
  for (let i = 0; i < 50; i++) {
    try {
      closeSync(openSync(lock, 'wx'))
      acquired = true
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') break
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true })
      } catch {
        /* 锁已被释放 */
      }
      sleepSync(10)
    }
  }
  try {
    return fn()
  } finally {
    if (acquired) rmSync(lock, { force: true })
  }
}

export function recordPluginRevocation(
  dataDir: string,
  kind: 'key' | 'fingerprint',
  id: string,
  entry: { reason: string; source?: PluginRevocationEntry['source']; at?: number }
): PluginRevocationsState {
  const normalizedId = String(id ?? '').trim()
  if (!isSafeRevocationId(normalizedId)) throw new Error('吊销 id 不合法')
  const source =
    entry.source === 'index' || entry.source === 'local' || entry.source === 'manual'
      ? entry.source
      : 'manual'
  const at = Number(entry.at)
  const record: PluginRevocationEntry = {
    at: Number.isFinite(at) && at > 0 && at < 8.64e15 ? at : Date.now(),
    reason: sanitizeRevocationReason(entry.reason),
    source
  }
  return withRevocationLock(dataDir, () => {
    const state = readPluginRevocations(dataDir)
    const file = join(dataDir, 'plugin-revocations.json')
    // 坏文件先留证，避免 write 把旧吊销清单直接覆盖（fail-open 风险）
    try {
      if (existsSync(file)) JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`)
      } catch {
        /* 备份失败仍继续写新状态 */
      }
    }
    if (kind === 'key') state.keys[normalizedId] = record
    else state.fingerprints[normalizedId] = record
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    for (let i = 0; i < 3; i++) {
      try {
        renameSync(tmp, file)
        return state
      } catch {
        sleepSync(20)
      }
    }
    renameSync(tmp, file)
    return state
  })
}

function isRevoked(dataDir: string, keyId: string, fingerprint: string): boolean {
  const state = readPluginRevocations(dataDir)
  return Boolean(state.keys[keyId] || state.fingerprints[fingerprint])
}
function isSubsetPermissions(next: PluginPermissions | undefined, previous: PluginPermissions | undefined): boolean {
  const n = next ?? {}
  const p = previous ?? {}
  const normalized = (value: unknown, kind: 'fs' | 'network' | 'http' | 'services'): string[] => normalizePermissionList(kind, value)
  const dims: Array<'services' | 'fs.read' | 'fs.write' | 'network' | 'http'> = ['services', 'fs.read', 'fs.write', 'network', 'http']
  for (const dim of dims) {
    const pick = (source: PluginPermissions): unknown => {
      if (dim === 'services') return source.services
      if (dim === 'network') return source.network
      if (dim === 'http') return source.http
      return dim === 'fs.read' ? source.fs?.read : source.fs?.write
    }
    const kind =
      dim === 'network' ? 'network' : dim === 'http' ? 'http' : dim === 'services' ? 'services' : 'fs'
    const previousValues = normalized(pick(p), kind)
    const nextValues = normalized(pick(n), kind)
    if (nextValues.some((value) => !previousValues.includes(value))) return false
  }
  return true
}

/** 启动/安装前策略检查：kill switch 与吊销对已安装插件同样生效 */
/**
 * C8 安全模式：进程级总闸（出事故时用环境变量启动，不依赖 UI）。
 *
 * 只影响第三方插件（安装/启动统一走 isPluginBlockedByPolicy），官方内置插件不受影响。
 */
export function isPluginSafeModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.UMI_PLUGIN_SAFE_MODE ?? env.UMI_SAFE_MODE ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

export function isPluginBlockedByPolicy(
  dataDir: string,
  record: Pick<InstallRecord, 'keyId' | 'fingerprint'>,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (isPluginSafeModeEnabledFor(dataDir, env)) return 'PLUGIN_SAFE_MODE'
  if (isPluginKillSwitchEnabled(dataDir)) return 'PLUGIN_KILL_SWITCH'
  try {
    const revoked = readPluginRevocations(dataDir)
    if (record.keyId && revoked.keys[record.keyId]) return 'PLUGIN_REVOKED'
    if (record.fingerprint && revoked.fingerprints[record.fingerprint]) return 'PLUGIN_REVOKED'
  } catch {
    // 无吊销文件
  }
  return null
}

// C6 的 configSchema 校验已下沉到纯逻辑模块（不依赖 adm-zip/electron，验收可直接打真模块）；
// 这里只 re-export，保持既有 import 路径（pluginRuntime 从本文件取 validatePluginConfig）不变。
export { validatePluginConfig, stripUnknownPluginConfig } from './pluginConfigSchema'
/**
 * 从 .umi-plugin 包里只读提取 permissions（不验签/不落盘，供安装页预览）。
 * 与安装器/内核共用同一套校验：非法声明返回 {ok:false}，而不是"静默丢弃后显示无权限"。
 */
export function readPackagePermissions(
  packageFile: string
): { ok: true; permissions?: PluginPermissions } | { ok: false; message: string } {
  try {
    const entry = new AdmZip(packageFile).getEntry('plugin.json')
    if (!entry) return { ok: false, message: '安装包缺少 plugin.json' }
    const raw = JSON.parse(entry.getData().toString('utf8')) as { id?: unknown; permissions?: unknown }
    const pluginId = typeof raw.id === 'string' ? raw.id : '<package>'
    const parsed = parsePluginPermissions(raw.permissions, pluginId)
    return parsed.ok ? { ok: true, permissions: parsed.value } : { ok: false, message: parsed.message }
  } catch (e) {
    return { ok: false, message: (e as Error)?.message ?? String(e) }
  }
}

export function inspectPluginPackage(options: {
  packageFile: string
  keyring?: PluginKeyring
  allowSelfSigned?: boolean
  /** 传入 dataDir 才能区分「首次 TOFU」与「已信任更新」（读 plugin-trust.json） */
  dataDir?: string
}):
  | {
      ok: true
      id: string
      version: string
      apiVersion: number
      deprecation?: string
      trust: string
      fingerprint: string
      keyId: string
      tofu: 'new' | 'known'
      /** 包文件 sha256：confirmInstall 时必须回传，安装前比对（防预览后换包） */
      packageSha256: string
      permissions?: PluginPermissions
      permissionSummary: ReturnType<typeof describePermissions>
      permissionDiff?: ReturnType<typeof diffPermissions>
    }
  | { ok: false; code: string; message: string } {
  const verified = verifyPluginPackage(options.packageFile, {
    keyring: options.keyring,
    allowSelfSigned: options.allowSelfSigned
  })
  if (!verified.ok) return verified
  // TOFU 语义是「首次安装显式确认」：已信任的 self key 更新不该再让用户勾一次。
  // 同 keyId 换指纹在 inspect 阶段就拒绝（安装器里也有同一道闸，这里只是提前告知）。
  let tofu: 'new' | 'known' = 'new'
  if (options.dataDir && verified.trust === 'self') {
    const known = readTrust(options.dataDir).keys[verified.signature.keyId]
    if (known) {
      if (known.fingerprint !== verified.fingerprint) {
        return { ok: false, code: 'PACKAGE_TOFU_MISMATCH', message: '自签指纹变化，拒绝安装' }
      }
      tofu = 'known'
    }
  }
  try {
    const raw = JSON.parse(new AdmZip(options.packageFile).getEntry('plugin.json')!.getData().toString('utf8')) as {
      id?: string
      version?: string
      apiVersion?: number
      capabilities?: unknown
      inject?: unknown
    }
    if (!raw.id || !raw.version) return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: '缺少 id/version' }
    const apiVersion = raw.apiVersion === undefined ? HOST_API_VERSION : raw.apiVersion
    if (apiVersionSupport(apiVersion, HOST_API_VERSION) === 'unsupported') {
      return { ok: false, code: 'PLUGIN_INCOMPATIBLE', message: `apiVersion ${apiVersion} 不受支持（仅 N/N-1）` }
    }
    const permissionResult = readPackagePermissions(options.packageFile)
    if (!permissionResult.ok) {
      // 非法权限声明不能预览成"无权限"：必须明确告诉用户安装会被拒绝
      return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: `权限声明非法：${permissionResult.message}` }
    }
    const permissions = permissionResult.permissions
    const capabilityError = checkThirdPartyCapabilityConsistency(raw, permissions?.services ?? [])
    if (capabilityError) {
      return {
        ok: false,
        code: capabilityError,
        message: '插件能力声明非法：capabilities 对应的服务必须在 permissions.services 中，且 inject 只能使用公开服务'
      }
    }
    const permissionSummary = describePermissions(permissions)
    let permissionDiff: ReturnType<typeof diffPermissions> | undefined
    if (options.dataDir) {
      try {
        const existing = readInstallState(options.dataDir).plugins[raw.id]
        // 关键：已安装但之前没申请权限（permissions undefined）也要算 diff，
        // 否则"首次给已有插件加权限"不会提示，用户点确认才被 PLUGIN_PERMISSION_ESCALATION 拦。
        if (existing) permissionDiff = diffPermissions(existing.permissions, permissions)
      } catch {
        // 状态读不到就不展示 diff（不阻断安装预览）
      }
    }
    return {
      ok: true,
      id: raw.id,
      version: raw.version,
      apiVersion,
      ...(apiVersionSupport(apiVersion, HOST_API_VERSION) === 'deprecated'
        ? { deprecation: `apiVersion ${apiVersion} 已弃用，请升级到 ${HOST_API_VERSION}` }
        : {}),
      trust: verified.trust,
      fingerprint: verified.fingerprint,
      keyId: verified.signature.keyId,
      tofu,
      packageSha256: sha256File(options.packageFile),
      permissions,
      permissionSummary,
      permissionDiff
    }
  } catch (e) {
    return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: (e as Error).message }
  }
}
/** C8：kill switch 状态（文件存在即拒绝第三方安装/启动；坏文件按开启处理，安全优先） */
export interface PluginKillSwitchState {
  enabled: boolean
  enabledAt?: string
  reason?: string
}

export function readPluginKillSwitch(dataDir: string): PluginKillSwitchState {
  const file = join(dataDir, 'plugin-kill-switch.json')
  if (!existsSync(file)) return { enabled: false }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { enabledAt?: unknown; reason?: unknown }
    return {
      enabled: true,
      enabledAt: typeof raw.enabledAt === 'string' ? raw.enabledAt : undefined,
      reason: typeof raw.reason === 'string' ? raw.reason : undefined
    }
  } catch {
    return { enabled: true }
  }
}

export interface PluginSafeModeState {
  schema: 1
  enabled: boolean
  reason?: string
  enabledAt?: number
}

/** 文件态安全模式（UI 开关；重启后仍生效）。坏文件按关闭，避免把应用锁死。 */
export function readPluginSafeMode(dataDir: string): PluginSafeModeState {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'plugin-safe-mode.json'), 'utf8')) as {
      enabled?: unknown
      reason?: unknown
      enabledAt?: unknown
    }
    const enabledAt = Number(raw.enabledAt)
    return {
      schema: 1,
      enabled: raw.enabled === true,
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : undefined,
      enabledAt: Number.isFinite(enabledAt) && enabledAt > 0 ? enabledAt : undefined
    }
  } catch {
    // 文件存在但损坏 → fail-closed（安全闸不能因坏文件失效）；缺失才算未开启
    return existsSync(join(dataDir, 'plugin-safe-mode.json'))
      ? { schema: 1, enabled: true, reason: 'safe-mode 文件损坏，按开启处理' }
      : { schema: 1, enabled: false }
  }
}

export function setPluginSafeMode(dataDir: string, enabled: boolean, reason = ''): PluginSafeModeState {
  const state: PluginSafeModeState = enabled
    ? { schema: 1, enabled: true, reason: String(reason ?? '').slice(0, 200), enabledAt: Date.now() }
    : { schema: 1, enabled: false }
  const file = join(dataDir, 'plugin-safe-mode.json')
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  renameSync(tmp, file)
  return state
}

/** 安全模式总判定：环境变量（进程级）优先，其次 UI 文件态 */
export function isPluginSafeModeEnabledFor(dataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isPluginSafeModeEnabled(env) || readPluginSafeMode(dataDir).enabled
}

export function isPluginKillSwitchEnabled(dataDir: string): boolean {
  return existsSync(join(dataDir, 'plugin-kill-switch.json'))
}

/**
 * C8：kill switch（存在即拒绝所有第三方安装/更新/启动）。
 * 原子写：临时文件 + rename；关闭时删文件。返回写入后的状态供 UI 回显。
 */
export function setPluginKillSwitch(
  dataDir: string,
  enabled: boolean,
  reason = ''
): PluginKillSwitchState {
  const file = join(dataDir, 'plugin-kill-switch.json')
  if (!enabled) {
    rmSync(file, { force: true })
    return { enabled: false }
  }
  mkdirSync(dataDir, { recursive: true })
  const state = { enabledAt: new Date().toISOString(), reason }
  const tmp = `${file}.tmp-${process.pid}`
  // fsync 后再 rename：掉电时不留下半截 JSON（rename 只保证不读到中间态）
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, JSON.stringify(state, null, 2))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  return { enabled: true, ...state }
}

interface InstallJournalEntry {
  id: string
  version?: string
  phase: 'install' | 'update'
  startedAt: number
  pid: number
  packageDir?: string
}

interface InstallJournal {
  schema: 1
  entries: Record<string, InstallJournalEntry>
}

function installJournalPath(dataDir: string): string {
  return join(dataDir, 'plugin-install-journal.json')
}

function readInstallJournal(dataDir: string): InstallJournal {
  try {
    const raw = JSON.parse(readFileSync(installJournalPath(dataDir), 'utf8')) as InstallJournal
    if (raw.schema === 1 && raw.entries && typeof raw.entries === 'object') return raw
  } catch {
    /* 无/坏文件按空 */
  }
  return { schema: 1, entries: {} }
}

function writeInstallJournal(dataDir: string, journal: InstallJournal): void {
  const file = installJournalPath(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(journal, null, 2), 'utf8')
  renameSync(tmp, file)
}

/** 打开安装事务：进程崩溃后由 recoverInterruptedInstalls 收尾 */
export function beginInstallTransaction(
  dataDir: string,
  id: string,
  phase: 'install' | 'update',
  packageDir?: string,
  version?: string
): void {
  // journal 只是辅助簿记：写失败不能反噬安装本身
  try {
    const journal = readInstallJournal(dataDir)
    journal.entries[id] = {
      id,
      ...(version ? { version } : {}),
      phase,
      startedAt: Date.now(),
      pid: process.pid,
      ...(packageDir ? { packageDir } : {})
    }
    writeInstallJournal(dataDir, journal)
  } catch {
    /* 忽略：安装主流程继续 */
  }
}

export function endInstallTransaction(dataDir: string, id: string): void {
  try {
    const journal = readInstallJournal(dataDir)
    if (!journal.entries[id]) return
    delete journal.entries[id]
    writeInstallJournal(dataDir, journal)
  } catch {
    /* 忽略：恢复逻辑会用 version/packageDir 判断事务是否已完成 */
  }
}

/**
 * 启动时收尾「上次进程中断留下的事务」：
 * - 已有安装记录 → 标记 broken（lastError 说明安装/更新中断）；
 * - 没有记录但包目录已落 → 删除半装目录；
 * - 同一进程内仍活跃的事务（pid 相同且 <5min）跳过，避免误伤正在安装的请求。
 */
export function recoverInterruptedInstalls(
  dataDir: string,
  now = Date.now()
): { recovered: string[] } {
  const recovered: string[] = []
  const packagesRoot = join(dataDir, 'plugin-packages')

  // 解包阶段崩溃不会写 journal，但会留下 <id>/.staging-*；启动时统一清
  try {
    if (existsSync(packagesRoot)) {
      for (const pluginDir of readdirSync(packagesRoot, { withFileTypes: true })) {
        if (!pluginDir.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(pluginDir.name)) continue
        const dir = join(packagesRoot, pluginDir.name)
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith('.staging-')) continue
          rmSync(join(dir, entry.name), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
        }
      }
    }
  } catch {
    /* 清扫失败不阻断启动 */
  }

  const journal = readInstallJournal(dataDir)
  const state = readInstallState(dataDir)
  let stateChanged = false
  let journalChanged = false
  for (const [key, entry] of Object.entries(journal.entries)) {
    if (!entry || typeof entry !== 'object' || !/^[a-z][a-z0-9-]*$/.test(key)) continue
    const id = key
    const phase = entry.phase === 'update' ? 'update' : 'install'
    const startedAt = Number(entry.startedAt)
    const activeSameProcess =
      Number(entry.pid) === process.pid && Number.isFinite(startedAt) && now - startedAt < 5 * 60 * 1000
    if (activeSameProcess) continue
    const record = state.plugins[id]
    const completed =
      record && typeof entry.version === 'string' && entry.version && record.version === entry.version
    if (completed) {
      // 安装已写状态但 end 失败：事务完成，直接清 journal，不误标 broken
      delete journal.entries[key]
      journalChanged = true
      continue
    }
    if (record) {
      state.plugins[id] = {
        ...record,
        status: 'broken',
        lastError: `上次${phase === 'update' ? '更新' : '安装'}未完成（进程中断）`
      }
      stateChanged = true
    }
    const entryPackageDir = typeof entry.packageDir === 'string' ? entry.packageDir : undefined
    if (entryPackageDir) {
      const target = resolve(entryPackageDir)
      const idRoot = join(packagesRoot, id)
      // 只清该 id 的包目录，且不能是记录当前正在用的目录
      const insideIdRoot =
        target.startsWith(idRoot + sep) ||
        (process.platform === 'win32' && target.toLowerCase().startsWith((idRoot + sep).toLowerCase()))
      if (insideIdRoot && !(record && samePath(target, record.packageDir))) {
        try {
          rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
        } catch {
          /* 清不掉也不阻断启动 */
        }
      }
    }
    delete journal.entries[key]
    journalChanged = true
    recovered.push(id)
  }
  try {
    if (stateChanged) writeInstallState(dataDir, { schema: 1, plugins: state.plugins })
    if (journalChanged) writeInstallJournal(dataDir, journal)
  } catch {
    /* 簿记写失败：下次启动最多重复清理一次，不影响插件启动 */
  }
  return { recovered }
}

export function installPlugin(options: InstallOptions): InstallResult {
  const result = installPluginImpl(options)
  if (!result.ok) {
    appendPluginAudit(options.dataDir, {
      action: 'install',
      id: basename(options.packageFile),
      ok: false,
      code: result.code
    })
  }
  return result
}

function installPluginImpl(options: InstallOptions): InstallResult {
  if (isPluginSafeModeEnabledFor(options.dataDir)) {
    return {
      ok: false,
      code: 'PLUGIN_SAFE_MODE',
      message: '安全模式已开启，禁止安装/更新第三方插件；请关闭环境变量 UMI_PLUGIN_SAFE_MODE 或在管理页关闭安全模式后重试'
    }
  }
  if (isPluginKillSwitchEnabled(options.dataDir)) {
    return { ok: false, code: 'PLUGIN_KILL_SWITCH', message: '第三方插件安装已停用（kill switch）' }
  }
  // TOCTOU：安装页先 inspect（用户看到的是那一刻的包），安装前必须确认文件没被换掉
  if (options.expectedSha256) {
    const actual = sha256File(options.packageFile)
    if (!actual || actual !== options.expectedSha256.toLowerCase()) {
      return { ok: false, code: 'PACKAGE_CHANGED', message: '安装包在预览后被修改，请重新选择安装包并确认权限' }
    }
  }
  const verified = verifyPluginPackage(options.packageFile, {
    keyring: options.keyring,
    allowSelfSigned: options.allowSelfSigned,
    tofuFingerprint: options.tofuFingerprint
  })
  if (!verified.ok) return verified
  if (isRevoked(options.dataDir, verified.signature.keyId, verified.fingerprint)) {
    return { ok: false, code: 'PLUGIN_REVOKED', message: `插件密钥已吊销：${verified.signature.keyId}` }
  }
  if (verified.trust === 'self') {
    // 先只做 TOFU 校验（失败不落任何盘）；指纹写入放到安装全部校验通过之后，
    // 避免「包签名对但 manifest/权限/解包失败」也把指纹记进 plugin-trust.json。
    const trust = readTrust(options.dataDir)
    const known = trust.keys[verified.signature.keyId]
    if (known && known.fingerprint !== verified.fingerprint) {
      return { ok: false, code: 'PACKAGE_TOFU_MISMATCH', message: '自签包指纹变化，拒绝安装' }
    }
  }
  const now = options.now ?? Date.now()
  const id = (() => {
    try {
      return (JSON.parse(new AdmZip(options.packageFile).getEntry('plugin.json')!.getData().toString('utf8')) as { id?: string }).id
    } catch {
      return undefined
    }
  })()
  if (!id) return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: '缺少 id' }
  const state = readInstallState(options.dataDir)
  const existing = state.plugins[id]
  if (existing && existing.keyId !== verified.signature.keyId && verified.trust === 'self') {
    return { ok: false, code: 'PACKAGE_KEY_ID_CHANGED', message: '自签插件更新更换了 keyId，需重新确认信任' }
  }
  const isUpdate = Boolean(existing)
  const stagingDir = join(options.dataDir, 'plugin-packages', id, `.staging-${now}`)
  const extracted = extractPackage(options.packageFile, stagingDir)
  if (!extracted.ok) return extracted
  const manifest = parseManifest(stagingDir, options.hostVersion ?? '5.0.0')
  if (!manifest) {
    rmSync(stagingDir, { recursive: true, force: true })
    return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: 'plugin.json 非法或缺 main.js' }
  }
  if ('code' in manifest) {
    rmSync(stagingDir, { recursive: true, force: true })
    const message =
      manifest.code === 'PLUGIN_ID_RESERVED'
        ? '插件 id 是宿主保留字'
        : manifest.code === 'PLUGIN_INCOMPATIBLE'
          ? 'apiVersion/engines 与宿主不兼容'
          : manifest.code === 'PLUGIN_PERMISSION_DENIED'
            ? '插件申请了未公开服务（permissions.services）'
            : '插件清单非法（capabilities/inject/activation 与宿主契约不一致）'
    return { ok: false, code: manifest.code, message }
  }
  if (existing && !isSubsetPermissions(manifest.permissions, existing.permissions)) {
    rmSync(stagingDir, { recursive: true, force: true })
    return { ok: false, code: 'PLUGIN_PERMISSION_ESCALATION', message: '升级不得扩大权限；请先卸载再安装' }
  }
  if (manifest.id !== id) {
    rmSync(stagingDir, { recursive: true, force: true })
    return { ok: false, code: 'PACKAGE_MANIFEST_INVALID', message: 'id 与包名不一致' }
  }
  // 同版本更新会覆盖 plugin-packages/<id>/<version>，而 previous.packageDir 指向同一目录，
  // 回滚会变成“版本号旧、代码新”的假回滚。要求作者 bump 版本或先卸载。
  if (existing && existing.version === manifest.version) {
    rmSync(stagingDir, { recursive: true, force: true })
    return {
      ok: false,
      // 复用已登记 code（ERROR_CODES 单一真源）；具体原因放 message，UI 直接展示。
      code: 'PLUGIN_OPERATION_FAILED',
      message: `已安装 ${manifest.version}；同版本重装会覆盖回滚快照，请提升版本号或先卸载`
    }
  }
  const finalDir = join(options.dataDir, 'plugin-packages', id, manifest.version)
  if (existsSync(finalDir) && !isUpdate) {
    // 同版本重装：覆盖前先移除旧目录
    rmSync(finalDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 })
  }
  // 进程若在解包/落目录/写状态之间崩溃，下次启动据此把记录标 broken 并清半装目录
  beginInstallTransaction(options.dataDir, id, isUpdate ? 'update' : 'install', finalDir, manifest.version)
  mkdirSync(dirname(finalDir), { recursive: true })
  rmSync(finalDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 })
  renameSync(stagingDir, finalDir)

  const backupDir = isUpdate ? backupData(options.dataDir, id, now, options.maxBackups ?? 5) : null
  const dataDir = join(options.dataDir, 'plugin-data', id)
  mkdirSync(dataDir, { recursive: true })
  const stagedEntry = stageChild({ ...options, hostVersion: options.hostVersion ?? 'unknown' })
  const entry = options.hostChildEntry ?? stagedEntry
  const record: InstallRecord = {
    id,
    version: manifest.version,
    name: manifest.name,
    description: manifest.description,
    packageDir: finalDir,
    dataDir,
    trustLevel: verified.trust,
    status: 'installed',
    apiVersion: manifest.apiVersion,
    keyId: verified.signature.keyId,
    fingerprint: verified.fingerprint,
    // 更新保留用户停用状态；只有首次安装才默认启用。旧实现每次更新都写 true，
    // 会把用户明确停用的插件重新拉起来。
    enabled: existing?.enabled ?? true,
    installedAt: existing?.installedAt ?? now,
    updatedAt: now,
    entry,
    permissions: manifest.permissions,
    configSchema: manifest.configSchema,
    // UI 信任不在更新时继承：UI 代码变了就必须重新开启
    ...(manifest.ui ? { ui: manifest.ui, uiTrust: 'blocked' as const } : {}),
    ...(isUpdate
      ? {
          previous: {
            version: existing.version,
            name: existing.name,
            description: existing.description,
            keyId: existing.keyId,
            fingerprint: existing.fingerprint,
            trustLevel: existing.trustLevel,
            packageDir: existing.packageDir,
            dataDir: existing.dataDir,
            backupDir,
            apiVersion: existing.apiVersion,
            installedAt: existing.installedAt,
            permissions: existing.permissions,
            configSchema: existing.configSchema,
            ui: existing.ui
          }
        }
      : {})
  }
  // 所有可能失败的校验/解包/落目录都过了，才把 TOFU 指纹记下来（审查 #7）
  if (verified.trust === 'self') {
    const trust = readTrust(options.dataDir)
    const known = trust.keys[verified.signature.keyId]
    trust.keys[verified.signature.keyId] = {
      fingerprint: verified.fingerprint,
      keyId: verified.signature.keyId,
      firstSeen: known?.firstSeen ?? now,
      lastSeen: now
    }
    writeTrust(options.dataDir, trust)
  }
  writeInstallState(options.dataDir, {
    schema: 1,
    plugins: { ...state.plugins, [id]: record }
  })
  appendPluginAudit(options.dataDir, {
    action: isUpdate ? 'update' : 'install',
    id,
    version: record.version,
    ok: true
  })
  endInstallTransaction(options.dataDir, id)
  return { ok: true, record, updated: isUpdate }
}

export type RollbackResult =
  | { ok: true; record: InstallRecord }
  | { ok: false; code: string; message: string }

/**
 * 回滚预检：只做无副作用的校验（previous 存在、旧包目录存在、备份快照完整）。
 *
 * 运行时必须先预检、后 stop：单版本插件点回滚时，旧实现会先停进程再发现
 * PLUGIN_NO_PREVIOUS，结果“回滚失败”却把插件留在 stopped。
 */
export function previewRollback(
  dataDir: string,
  pluginId: string
): { ok: true; record: InstallRecord } | { ok: false; code: string; message: string } {
  const state = readInstallState(dataDir)
  const current = state.plugins[pluginId]
  if (!current) return { ok: false, code: 'PLUGIN_NOT_INSTALLED', message: pluginId }
  if (!current.previous) return { ok: false, code: 'PLUGIN_NO_PREVIOUS', message: pluginId }
  if (!existsSync(current.previous.packageDir)) {
    return { ok: false, code: 'PLUGIN_PREVIOUS_MISSING', message: current.previous.packageDir }
  }
  if (current.previous.backupDir) {
    // 已登记快照但目录被 prune/手工删除：不能“版本变旧但数据仍是新版本”地假回滚。
    if (!existsSync(current.previous.backupDir)) {
      return { ok: false, code: 'PLUGIN_PREVIOUS_MISSING', message: `备份快照缺失：${current.previous.backupDir}` }
    }
    const verified = verifyBackupSnapshot(current.previous.backupDir, pluginId)
    if (!verified.ok) {
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `备份快照校验失败：${verified.reason}` }
    }
  }
  return { ok: true, record: current }
}

/**
 * 回滚恢复必须“数据目录 + DB 目录”一起成功或一起回退；分两次替换会出现
 * plugin-data 已旧、DB 仍新的错位状态。先把两份快照都 stage 好，再同时换名；
 * 任一步失败就恢复旧目录。
 */
function restoreSnapshotAtomically(
  dataDir: string,
  pluginId: string,
  snapshotRoot: string,
  pluginDataDir: string
): void {
  const suffix = `${process.pid}-${Date.now()}`
  const dataStaging = `${pluginDataDir}.restore-${suffix}`
  const dataOld = `${pluginDataDir}.rollback-old-${suffix}`
  const dbDir = join(dataDir, 'plugins', pluginId)
  const dbSnapshot = join(snapshotRoot, SNAPSHOT_CTX_DB_DIR)
  const dbStaging = `${dbDir}.restore-${suffix}`
  const dbOld = `${dbDir}.rollback-old-${suffix}`
  const cleanups = [dataStaging, dbStaging, dataOld, dbOld]
  for (const target of cleanups) rmSync(target, { recursive: true, force: true })

  let dataSwapped = false
  let dbSwapped = false
  let dataOldMoved = false
  let dbOldMoved = false
  try {
    mkdirSync(dataStaging, { recursive: true })
    copyDir(snapshotRoot, dataStaging)
    rmSync(join(dataStaging, SNAPSHOT_CTX_DB_DIR), { recursive: true, force: true })
    if (existsSync(dbSnapshot)) {
      mkdirSync(dbStaging, { recursive: true })
      copyDir(dbSnapshot, dbStaging)
    }

    // 两份 staging 都准备好后才换名；旧目录先保留，失败可恢复。
    if (existsSync(pluginDataDir)) {
      renameSync(pluginDataDir, dataOld)
      dataOldMoved = true
    }
    if (existsSync(dbDir)) {
      renameSync(dbDir, dbOld)
      dbOldMoved = true
    }
    renameSync(dataStaging, pluginDataDir)
    dataSwapped = true
    if (existsSync(dbSnapshot)) {
      renameSync(dbStaging, dbDir)
      dbSwapped = true
    }
    // 旧版本没有 ctx.db：DB 目录保持不存在（旧目录在 dbOld，最后删）

    if (dataOldMoved) rmSync(dataOld, { recursive: true, force: true })
    if (dbOldMoved) rmSync(dbOld, { recursive: true, force: true })
  } catch (error) {
    // 先把新目录撤掉，再把旧目录换回来；恢复失败保留 .rollback-old 供人工处理。
    if (dataSwapped) rmSync(pluginDataDir, { recursive: true, force: true })
    if (dbSwapped) rmSync(dbDir, { recursive: true, force: true })
    if (dataOldMoved) {
      try {
        if (existsSync(pluginDataDir)) rmSync(pluginDataDir, { recursive: true, force: true })
        renameSync(dataOld, pluginDataDir)
      } catch {
        /* 保留 old 供人工恢复 */
      }
    }
    if (dbOldMoved) {
      try {
        if (existsSync(dbDir)) rmSync(dbDir, { recursive: true, force: true })
        renameSync(dbOld, dbDir)
      } catch {
        /* 保留 old 供人工恢复 */
      }
    }
    throw error
  } finally {
    for (const target of cleanups) rmSync(target, { recursive: true, force: true })
  }
}

export function rollbackPlugin(dataDir: string, pluginId: string): RollbackResult {
  const preview = previewRollback(dataDir, pluginId)
  if (!preview.ok) {
    appendPluginAudit(dataDir, { action: 'rollback', id: pluginId, ok: false, code: preview.code })
    return preview
  }
  const state = readInstallState(dataDir)
  const current = state.plugins[pluginId]
  if (!current || !current.previous) {
    return { ok: false, code: 'PLUGIN_NO_PREVIOUS', message: pluginId }
  }
  if (current.previous.backupDir && existsSync(current.previous.backupDir)) {
    try {
      restoreSnapshotAtomically(dataDir, pluginId, current.previous.backupDir, current.dataDir)
    } catch (error) {
      appendPluginAudit(dataDir, { action: 'rollback', id: pluginId, ok: false, code: 'PLUGIN_OPERATION_FAILED' })
      return {
        ok: false,
        code: 'PLUGIN_OPERATION_FAILED',
        message: `回滚恢复失败（已保留旧数据目录）：${(error as Error)?.message ?? error}`
      }
    }
  }
  const record: InstallRecord = {
    ...current,
    version: current.previous.version,
    name: current.previous.name ?? current.name,
    description: current.previous.description,
    keyId: current.previous.keyId ?? current.keyId,
    fingerprint: current.previous.fingerprint ?? current.fingerprint,
    trustLevel: current.previous.trustLevel ?? current.trustLevel,
    packageDir: current.previous.packageDir,
    dataDir: current.previous.dataDir,
    apiVersion: current.previous.apiVersion ?? current.apiVersion,
    installedAt: current.previous.installedAt,
    updatedAt: Date.now(),
    status: 'installed',
    lastError: undefined,
    permissions: current.previous.permissions ?? current.permissions,
    configSchema: current.previous.configSchema ?? current.configSchema,
    // 旧版本没有 ui 时必须回到“未声明”，不能把新版 ui 指到旧 packageDir 上
    ui: current.previous.ui,
    // 回滚换版本，UI 代码可能变化，信任必须重新确认
    uiTrust: 'blocked',
    uiTrustedAt: undefined,
    previous: undefined
  }
  writeInstallState(dataDir, { schema: 1, plugins: { ...state.plugins, [pluginId]: record } })
  appendPluginAudit(dataDir, { action: 'rollback', id: pluginId, version: record.version, ok: true })
  return { ok: true, record }
}

/**
 * 安全模式/总开关/强制撤销时把所有插件的 UI 信任收回。
 * 只改安装态，不碰代码；返回被收回的插件数供审计。
 */
export function blockAllPluginUiTrust(dataDir: string): number {
  const state = readInstallState(dataDir)
  let changed = 0
  const plugins: Record<string, InstallRecord> = {}
  for (const [id, record] of Object.entries(state.plugins)) {
    if (record.uiTrust === 'allowed') {
      changed++
      plugins[id] = { ...record, uiTrust: 'blocked', uiTrustedAt: undefined }
    } else {
      plugins[id] = record
    }
  }
  if (changed > 0) writeInstallState(dataDir, { schema: 1, plugins })
  return changed
}

/** 按 keyId 只收回命中吊销的插件，避免“索引里任何历史吊销都清空全部 UI 信任”。 */
export function blockPluginUiTrustByKey(dataDir: string, keyId: string): number {
  const state = readInstallState(dataDir)
  let changed = 0
  const plugins: Record<string, InstallRecord> = {}
  for (const [id, record] of Object.entries(state.plugins)) {
    if ((record.keyId === keyId || record.fingerprint === keyId) && record.uiTrust === 'allowed') {
      changed++
      plugins[id] = { ...record, uiTrust: 'blocked', uiTrustedAt: undefined }
    } else {
      plugins[id] = record
    }
  }
  if (changed > 0) writeInstallState(dataDir, { schema: 1, plugins })
  return changed
}

/** A：只有自签插件允许开启同页 UI；更新/回滚已在 record 构造时重置为 blocked */
export function setPluginUiTrust(
  dataDir: string,
  pluginId: string,
  allowed: boolean
): { ok: true; record: InstallRecord } | { ok: false; code: string; message: string } {
  const state = readInstallState(dataDir)
  const current = state.plugins[pluginId]
  if (!current) return { ok: false, code: 'PLUGIN_NOT_INSTALLED', message: pluginId }
  if (!current.ui) return { ok: false, code: 'PLUGIN_UI_NOT_DECLARED', message: pluginId }
  // 全信任页面不能绕过安全模式/总开关/吊销：读取路径也会再查一次。
  if (allowed) {
    const blocked = isPluginBlockedByPolicy(dataDir, current)
    if (blocked) return { ok: false, code: blocked, message: '当前策略禁止开启插件页面' }
  }
  if (allowed && current.trustLevel !== 'self') {
    return { ok: false, code: 'PLUGIN_UI_TRUST_DENIED', message: '同页 UI 只允许自签插件开启' }
  }
  const record: InstallRecord = {
    ...current,
    uiTrust: allowed ? 'allowed' : 'blocked',
    uiTrustedAt: allowed ? Date.now() : undefined
  }
  writeInstallState(dataDir, { schema: 1, plugins: { ...state.plugins, [pluginId]: record } })
  return { ok: true, record }
}

/**
 * A：读取并校验已安装插件的 UI 文件。
 *
 * 只在 uiTrust=allowed 时返回；SHA-256 对照安装时冻结的 SIGNATURE 文件集，
 * 防止安装后被替换。这里不重复验 Ed25519（安装期已验），但文件内容必须与
 * 签名清单一致。
 */
export function readInstalledUiBundle(
  dataDir: string,
  pluginId: string
): { ok: true; data: { entry: string; code: string; styles: string[]; hash: string } } | { ok: false; code: string; message: string } {
  const state = readInstallState(dataDir)
  const record = state.plugins[pluginId]
  if (!record) return { ok: false, code: 'PLUGIN_NOT_INSTALLED', message: pluginId }
  if (!record.ui) return { ok: false, code: 'PLUGIN_UI_NOT_DECLARED', message: pluginId }
  if (record.uiTrust !== 'allowed') return { ok: false, code: 'PLUGIN_UI_NOT_TRUSTED', message: '插件页面未获信任' }
  const blocked = isPluginBlockedByPolicy(dataDir, record)
  if (blocked) return { ok: false, code: blocked, message: '当前策略禁止加载插件页面' }
  let signature: { files?: Array<{ path?: string; sha256?: string }> }
  try {
    signature = JSON.parse(readFileSync(join(record.packageDir, 'SIGNATURE'), 'utf8'))
  } catch {
    return { ok: false, code: 'PACKAGE_SIGNATURE_INVALID', message: 'SIGNATURE 读取失败' }
  }
  const files = Array.isArray(signature.files) ? signature.files : []
  const readVerified = (rel: string, maxBytes: number): { ok: true; text: string } | { ok: false; code: string; message: string } => {
    const entry = files.find((file) => file.path === rel)
    if (!entry || typeof entry.sha256 !== 'string') {
      return { ok: false, code: 'PACKAGE_FILESET_MISMATCH', message: `UI 文件未签名：${rel}` }
    }
    try {
      const buf = readFileSync(join(record.packageDir, rel))
      if (buf.byteLength > maxBytes) {
        return { ok: false, code: 'PLUGIN_UI_BUNDLE_TOO_LARGE', message: rel }
      }
      const actual = createHash('sha256').update(buf).digest('hex')
      if (actual !== entry.sha256) {
        return { ok: false, code: 'PACKAGE_HASH_MISMATCH', message: rel }
      }
      return { ok: true, text: buf.toString('utf8') }
    } catch {
      return { ok: false, code: 'PLUGIN_UI_BUNDLE_MISSING', message: rel }
    }
  }
  const entry = readVerified(record.ui.entry, 2 * 1024 * 1024)
  if (!entry.ok) return entry
  const styles: string[] = []
  for (const style of record.ui.styles ?? []) {
    const read = readVerified(style, 512 * 1024)
    if (!read.ok) return read
    styles.push(read.text)
  }
  const hash = createHash('sha256')
    .update(entry.text)
    .update(styles.join('\n'))
    .digest('hex')
  return { ok: true, data: { entry: record.ui.entry, code: entry.text, styles, hash } }
}

/**
 * A：读取单个已安装 UI 文件（供 umi-plugin:// 协议使用）。
 *
 * 与 readInstalledUiBundle 的差别：不把代码塞进 IPC，而是按请求逐文件返回；
 * 静态 import/相对 import 都由协议处理器走同一套校验。
 */
export function readInstalledUiFile(
  dataDir: string,
  pluginId: string,
  relPath: string,
  keyring?: PluginKeyring
): { ok: true; data: Buffer; contentType: string } | { ok: false; code: string; message: string } {
  const state = readInstallState(dataDir)
  const record = state.plugins[pluginId]
  if (!record) return { ok: false, code: 'PLUGIN_NOT_INSTALLED', message: pluginId }
  if (!record.ui) return { ok: false, code: 'PLUGIN_UI_NOT_DECLARED', message: pluginId }
  if (record.uiTrust !== 'allowed') return { ok: false, code: 'PLUGIN_UI_NOT_TRUSTED', message: '插件页面未获信任' }
  const blocked = isPluginBlockedByPolicy(dataDir, record)
  if (blocked) return { ok: false, code: blocked, message: '当前策略禁止加载插件页面' }
  // 只允许 UI 目录下的相对路径；签名文件集再做一次精确匹配
  if (!relPath.startsWith('ui/') || relPath.includes('\\') || relPath.includes('..') || /^[A-Za-z]:/.test(relPath)) {
    return { ok: false, code: 'PLUGIN_UI_PATH_INVALID', message: relPath }
  }
  let signature: { files?: Array<{ path?: string; sha256?: string }> }
  let parsedSignature: unknown
  try {
    parsedSignature = JSON.parse(readFileSync(join(record.packageDir, 'SIGNATURE'), 'utf8'))
    signature = parsedSignature as { files?: Array<{ path?: string; sha256?: string }> }
  } catch {
    return { ok: false, code: 'PACKAGE_SIGNATURE_INVALID', message: 'SIGNATURE 读取失败' }
  }
  // 不能只信 packageDir 内的 SHA256 清单（清单和文件都可写）：重验 Ed25519 + 安装指纹。
  const shape = validateSignatureShape(parsedSignature)
  if (!shape.ok) return { ok: false, code: 'PACKAGE_SIGNATURE_INVALID', message: shape.errors.join('; ') }
  const sig = shape.signature
  const publicKeyBase64 = keyring?.keys[sig.keyId]?.publicKey ?? sig.publicKey
  if (!publicKeyBase64) return { ok: false, code: 'PACKAGE_KEY_UNKNOWN', message: sig.keyId }
  let spki: Buffer
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' })
    const signed = verifyEd25519(
      null,
      Buffer.from(canonicalSignaturePayload(sig), 'utf8'),
      key,
      Buffer.from(sig.signature, 'base64')
    )
    if (!signed) return { ok: false, code: 'PACKAGE_SIGNATURE_MISMATCH', message: 'UI 签名不匹配' }
    spki = key.export({ type: 'spki', format: 'der' }) as Buffer
  } catch (e) {
    return { ok: false, code: 'PACKAGE_SIGNATURE_INVALID', message: (e as Error)?.message ?? '签名公钥非法' }
  }
  if (record.fingerprint && fingerprintFromPublicKey(spki) !== record.fingerprint) {
    return { ok: false, code: 'PACKAGE_KEY_FINGERPRINT_MISMATCH', message: sig.keyId }
  }
  const files = Array.isArray(signature.files) ? signature.files : []
  const expected = files.find((file) => file.path === relPath)
  if (!expected || typeof expected.sha256 !== 'string') {
    return { ok: false, code: 'PACKAGE_FILESET_MISMATCH', message: `UI 文件未签名：${relPath}` }
  }
  try {
    const buf = readFileSync(join(record.packageDir, relPath))
    if (buf.byteLength > 4 * 1024 * 1024) {
      return { ok: false, code: 'PLUGIN_UI_BUNDLE_TOO_LARGE', message: relPath }
    }
    const actual = createHash('sha256').update(buf).digest('hex')
    if (actual !== expected.sha256) {
      return { ok: false, code: 'PACKAGE_HASH_MISMATCH', message: relPath }
    }
    const ext = relPath.slice(relPath.lastIndexOf('.')).toLowerCase()
    const contentType = ext === '.css' ? 'text/css' : ext === '.mjs' || ext === '.js' ? 'text/javascript' : 'application/octet-stream'
    return { ok: true, data: buf, contentType }
  } catch {
    return { ok: false, code: 'PLUGIN_UI_BUNDLE_MISSING', message: relPath }
  }
}

export type ExportDataResult =
  | { ok: true; path: string; files: number; bytes: number }
  | { ok: false; code: string; message: string }

/** 宽松 realpath：目标不存在时取最近存在父目录的 realpath 再拼余下路径 */
function realPathLoose(target: string): string {
  let current = resolve(target)
  const rest: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    rest.unshift(basename(current))
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return resolve(base, ...rest)
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const v = resolve(p)
    return process.platform === 'win32' ? v.toLowerCase() : v
  }
  return norm(a) === norm(b)
}

interface ExportRoot {
  /** 真实目录（不存在则跳过） */
  path: string
  /** zip 内前缀（相对 dataDir 的路径，便于回灌） */
  prefix: string
}

/**
 * 导出插件数据（C2「卸载保留/导出数据」）。
 *
 * 插件数据实际分两处：<dataDir>/plugin-data/<id>（config/logs/旧数据）与
 * <dataDir>/plugins/<id>（ctx.db 的 data.db，见 pluginDb）。两处都要打包，
 * zip 内保留相对 dataDir 的路径（plugin-data/<id>/…、plugins/<id>/…）。
 * 只打包普通文件：拒绝符号链接/junction；总大小上限 200MB；目标必须是绝对路径、
 * 且在 dataDir 之外（防覆盖安装态/别的插件数据），realpath + Windows 大小写归一；
 * 先写临时文件再原子 rename。
 */
function exportPluginDataFromRoots(
  dataDir: string,
  pluginId: string,
  roots: ExportRoot[],
  targetFile: string
): ExportDataResult {
  if (!/^[a-z][a-z0-9-]*$/.test(pluginId)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: `插件 id 不合法：${pluginId}` }
  }
  const targetInput = String(targetFile ?? '').trim()
  if (!targetInput) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少导出目标路径' }
  const target = resolve(targetInput)
  if (!isAbsolute(targetInput)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: '导出目标必须是绝对路径' }
  }

  const dataRoot = resolve(dataDir)
  try {
    mkdirSync(dirname(target), { recursive: true })
  } catch (e) {
    return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `创建导出目录失败：${(e as Error)?.message ?? e}` }
  }
  const targetReal = realPathLoose(target)
  const insideData =
    samePath(targetReal, dataRoot) ||
    targetReal.startsWith(dataRoot + sep) ||
    (process.platform === 'win32' && targetReal.toLowerCase().startsWith((dataRoot + sep).toLowerCase()))
  if (insideData) {
    return { ok: false, code: 'VALIDATION_ERROR', message: '导出目标不能位于 Umi 数据目录内' }
  }

  const MAX_BYTES = 200 * 1024 * 1024
  const files: Array<{ rel: string; full: string; size: number }> = []
  let total = 0
  for (const root of roots) {
    const source = resolve(root.path)
    if (!existsSync(source)) continue
    let sourceReal: string
    try {
      sourceReal = realpathSync(source)
    } catch (e) {
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `读取插件数据目录失败：${(e as Error)?.message ?? e}` }
    }
    if (!samePath(sourceReal, source)) {
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: '插件数据目录是符号链接/重解析点，拒绝导出' }
    }
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = toPosix(relative(source, full))
        if (entry.isSymbolicLink()) throw new Error(`插件数据含符号链接，拒绝导出：${root.prefix}/${rel}`)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) {
          const size = statSync(full).size
          total += size
          if (total > MAX_BYTES) throw new Error('插件数据超过 200MB 导出上限')
          files.push({ rel: `${root.prefix}/${rel}`, full, size })
        }
      }
    }
    try {
      walk(source)
    } catch (e) {
      return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: (e as Error)?.message ?? String(e) }
    }
  }

  const staging = `${target}.tmp-${process.pid}-${Date.now()}`
  try {
    const zip = new AdmZip()
    for (const file of files) zip.addFile(file.rel, readFileSync(file.full))
    zip.writeZip(staging)
    rmSync(target, { force: true })
    renameSync(staging, target)
    return { ok: true, path: target, files: files.length, bytes: total }
  } catch (e) {
    rmSync(staging, { force: true })
    return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `导出失败：${(e as Error)?.message ?? e}` }
  }
}

/** 默认目录布局：plugin-data/<id>（config 等）+ plugins/<id>（ctx.db） */
export function exportPluginData(dataDir: string, pluginId: string, targetFile: string): ExportDataResult {
  return exportPluginDataFromRoots(
    dataDir,
    pluginId,
    [
      { path: join(dataDir, 'plugin-data', pluginId), prefix: `plugin-data/${pluginId}` },
      { path: join(dataDir, 'plugins', pluginId), prefix: `plugins/${pluginId}` }
    ],
    targetFile
  )
}

/** 卸载时用安装记录里的 dataDir（可能被老状态自定义），再加固定的 DB 目录 */
export function exportPluginDataForRecord(
  dataDir: string,
  pluginId: string,
  recordDataDir: string | undefined,
  targetFile: string
): ExportDataResult {
  const roots: ExportRoot[] = [
    {
      path: recordDataDir && recordDataDir.trim() ? recordDataDir : join(dataDir, 'plugin-data', pluginId),
      prefix: `plugin-data/${pluginId}`
    },
    { path: join(dataDir, 'plugins', pluginId), prefix: `plugins/${pluginId}` }
  ]
  return exportPluginDataFromRoots(dataDir, pluginId, roots, targetFile)
}

export type UninstallResult = { ok: true } | { ok: false; code: string; message: string }

export function uninstallPlugin(
  dataDir: string,
  pluginId: string,
  keepData = true,
  exportPath?: string
): UninstallResult {
  const state = readInstallState(dataDir)
  const current = state.plugins[pluginId]
  if (!current) return { ok: false, code: 'PLUGIN_NOT_INSTALLED', message: pluginId }
  // 先导出再删：导出失败中止卸载，避免用户数据丢失
  if (!keepData && exportPath) {
    const exported = exportPluginDataForRecord(dataDir, pluginId, current.dataDir, exportPath)
    if (!exported.ok) return { ok: false, code: exported.code, message: exported.message }
  }
  // Windows 上"边删边失败"会留下半删目录（下次启动加载到坏包）。先原子 rename 到 tombstone：
  // rename 失败（目录被进程 cwd/句柄占用）时不删任何文件、不改状态；成功后再删，失败只留 tombstone。
  // 包目录已不存在（用户/清理工具删过，或上次 rename 成功后崩溃）不算占用：直接清状态。
  let tombstone = ''
  if (existsSync(current.packageDir)) {
    tombstone = `${current.packageDir}.deleting-${Date.now()}`
    try {
      renameSync(current.packageDir, tombstone)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? ''
      // ENOENT：并发已被删 → 继续清状态；其余（EPERM/EBUSY/ENOTEMPTY）按占用处理
      if (code !== 'ENOENT') {
        return {
          ok: false,
          code: 'PLUGIN_OPERATION_FAILED',
          message: `卸载失败：包文件被占用（${(error as Error)?.message ?? String(error)}）。请先停用插件或重启 App 后重试`
        }
      }
    }
  }
  const plugins = { ...state.plugins }
  delete plugins[pluginId]
  try {
    writeInstallState(dataDir, { schema: 1, plugins })
  } catch (error) {
    // 状态写失败：尽量把目录改回原名，避免"文件没了、状态还在"的反向不一致
    try {
      if (tombstone) renameSync(tombstone, current.packageDir)
    } catch {
      // 改不回去也只能报错，让上层显示
    }
    return { ok: false, code: 'PLUGIN_OPERATION_FAILED', message: `卸载失败：写入状态失败（${(error as Error)?.message ?? String(error)}）` }
  }
  // 状态已提交：清理失败只留 .deleting-* 目录（不影响插件列表，可下次清理）
  if (tombstone) {
    try {
      rmSync(tombstone, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch {
      // 留待后续清理；不把"已卸载"改回失败
    }
  }
  if (!keepData) {
    try {
      removePluginLogs(join(dataDir, 'logs', 'plugins'), pluginId)
      rmSync(current.dataDir ?? join(dataDir, 'plugin-data', pluginId), {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 100
      })
      // ctx.db 落在 <dataDir>/plugins/<id>（与配置目录不同），必须一起删，否则 keepData=false 仍残留数据库
      rmSync(join(dataDir, 'plugins', pluginId), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      // 快照里的 __ctx_db 也含数据库；keepData=false 必须连快照一起删
      rmSync(join(dataDir, 'plugin-backups', pluginId), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch {
      // 数据目录删失败不影响卸载完成（下次可手动清理）
    }
  }
  appendPluginAudit(dataDir, { action: 'uninstall', id: pluginId, ok: true })
  return { ok: true }
}
