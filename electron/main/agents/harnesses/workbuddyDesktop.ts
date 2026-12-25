// electron/main/agents/harnesses/workbuddyDesktop.ts —— WorkBuddy 桌面版自带私有 CLI 的安装定位与 ACP 启动器生成
//
// 为什么单独：WorkBuddy 桌面版不自带 PATH 命令，CLI 位于版本化目录且是 Node 脚本；Umi 需要
// 找到它、用便携 Node 生成 launcher，并以 --acp --serve 启动（私有 lite 包不带独立 --acp
// stdio 入口，--serve 同时会开本机随机端口；launcher 过滤掉 HTTP 横幅，只转发 JSON）。
// 仅显式启用 WorkBuddy 独立 Agent 时使用；CodeBuddy 官方包排除 WorkBuddy 私有路径的规则不变。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export interface WorkBuddyDesktopInstall {
  root: string
  version: string
  cliPath: string
  nodePath: string
}

export interface WorkBuddyAcpTarget {
  command: string
  args: string[]
  detected: boolean
  detectedCommand?: string
}

export interface WorkBuddyResolveOptions {
  dataDir: string
  nodePath: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  /** 验收/测试注入固定安装根，避免扫描真实磁盘 */
  installRoots?: string[]
}

const WORKBUDDY_ACP_ARGS = [
  '--acp',
  '--serve',
  '--port',
  '0',
  '--host',
  '127.0.0.1',
  '--acp-transport',
  'stdio',
  '--permission-mode',
  'default',
  '--subagent-permission-mode',
  'default'
] as const

export const WORKBUDDY_LAUNCHER_TEMPLATE_VERSION = 'v1'
const WORKBUDDY_LAUNCHER_MARKER = `// umi-workbuddy-launcher ${WORKBUDDY_LAUNCHER_TEMPLATE_VERSION}`
const WORKBUDDY_INSTALL_CACHE_TTL_MS = 30_000
let workBuddyInstallCache: {
  key: string
  at: number
  value: WorkBuddyDesktopInstall | null
} | null = null

function envValue(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

function versionNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return []
  }
}

function workBuddyNodePath(homeDir: string): string | null {
  if (!homeDir) return null
  const versionsDir = join(homeDir, '.workbuddy', 'binaries', 'node', 'versions')
  const current = (() => {
    try {
      return readFileSync(join(versionsDir, 'current'), 'utf8').trim()
    } catch {
      return ''
    }
  })()
  if (current) {
    const candidate = join(versionsDir, current, 'node.exe')
    if (isFile(candidate)) return candidate
  }
  for (const version of versionNames(versionsDir)) {
    const candidate = join(versionsDir, version, 'node.exe')
    if (isFile(candidate)) return candidate
  }
  return null
}

function candidateRoots(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  installRoots?: string[]
): string[] {
  if (installRoots) return installRoots.filter((root) => root.trim()).map((root) => root.trim())
  if (platform !== 'win32') return []
  const roots: string[] = []
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed) roots.push(trimmed)
  }
  const programFiles = envValue(env, 'ProgramFiles', 'PROGRAMFILES')
  const programFilesX86 = envValue(env, 'ProgramFiles(x86)', 'PROGRAMFILES(X86)')
  const localAppData = envValue(env, 'LOCALAPPDATA')
  const variants = ['WorkBuddy', 'WorkBuddy AI', 'WorkBuddyAI']
  if (programFiles) for (const name of variants) add(join(programFiles, name))
  if (programFilesX86) for (const name of variants) add(join(programFilesX86, name))
  if (localAppData) {
    for (const name of variants) {
      add(join(localAppData, 'Programs', name))
      add(join(localAppData, name))
    }
  }
  for (let code = 67; code <= 90; code += 1) {
    const drive = String.fromCharCode(code)
    for (const name of variants) {
      add(`${drive}:\\Program Files\\${name}`)
      add(`${drive}:\\Program Files (x86)\\${name}`)
    }
  }
  const seen = new Set<string>()
  return roots.filter((root) => {
    const key = root.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 找到 WorkBuddy 桌面版自带的私有 codebuddy CLI 与它自己的 Node。
 * 只做文件系统快检，不启动任何进程；`installRoots` 仅用于验收隔离，生产不传。
 */
export function findWorkBuddyDesktopInstall(
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    homeDir?: string
    installRoots?: string[]
  } = {}
): WorkBuddyDesktopInstall | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir =
    options.homeDir?.trim() ||
    envValue(env, 'USERPROFILE', 'HOME') ||
    ''
  if (platform !== 'win32') return null
  const cacheKey = options.installRoots
    ? ''
    : JSON.stringify([
        platform,
        homeDir,
        envValue(env, 'ProgramFiles', 'PROGRAMFILES') ?? '',
        envValue(env, 'ProgramFiles(x86)', 'PROGRAMFILES(X86)') ?? '',
        envValue(env, 'LOCALAPPDATA') ?? ''
      ])
  if (cacheKey && workBuddyInstallCache) {
    if (
      workBuddyInstallCache.key === cacheKey &&
      Date.now() - workBuddyInstallCache.at < WORKBUDDY_INSTALL_CACHE_TTL_MS
    ) {
      return workBuddyInstallCache.value
    }
  }
  const nodePath = workBuddyNodePath(homeDir)
  if (!nodePath) {
    if (cacheKey) workBuddyInstallCache = { key: cacheKey, at: Date.now(), value: null }
    return null
  }
  for (const root of candidateRoots(env, platform, options.installRoots)) {
    if (!isDirectory(root)) continue
    const versionsDir = join(root, 'versions')
    for (const version of versionNames(versionsDir)) {
      const cliPath = join(
        versionsDir,
        version,
        'resources',
        'app.asar.unpacked',
        'cli',
        'bin',
        'codebuddy'
      )
      if (isFile(cliPath)) {
        const install = { root, version, cliPath, nodePath }
        if (cacheKey) workBuddyInstallCache = { key: cacheKey, at: Date.now(), value: install }
        return install
      }
    }
    const directCli = join(
      root,
      'resources',
      'app.asar.unpacked',
      'cli',
      'bin',
      'codebuddy'
    )
    if (isFile(directCli)) {
      const install = { root, version: 'direct', cliPath: directCli, nodePath }
      if (cacheKey) workBuddyInstallCache = { key: cacheKey, at: Date.now(), value: install }
      return install
    }
  }
  if (cacheKey) workBuddyInstallCache = { key: cacheKey, at: Date.now(), value: null }
  return null
}

export function workBuddyLauncherPath(dataDir: string): string {
  return join(dataDir, 'config', 'acp-harnesses', 'workbuddy-launcher.mjs')
}

export function workBuddyAcpArgs(): string[] {
  return [...WORKBUDDY_ACP_ARGS]
}

/**
 * 生成 launcher 文本。WorkBuddy lite 包的 `--acp --serve` 会往 stdout 打 HTTP 服务横幅
 * （含随机口令）；ACP 客户端需要干净的 NDJSON，因此这里只转发可解析的 JSON 行。
 */
export function buildWorkBuddyLauncherScript(nodePath: string, cliPath: string): string {
  return [
    WORKBUDDY_LAUNCHER_MARKER,
    "import { spawn } from 'node:child_process'",
    `const WORKBUDDY_NODE = ${JSON.stringify(nodePath)}`,
    `const WORKBUDDY_CLI = ${JSON.stringify(cliPath)}`,
    "const child = spawn(WORKBUDDY_NODE, [WORKBUDDY_CLI, ...process.argv.slice(2)], {",
    "  env: { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' },",
    "  stdio: ['inherit', 'pipe', 'inherit'],",
    "  windowsHide: true",
    "})",
    "let buffer = ''",
    "function emit(line) {",
    "  const trimmed = line.trim()",
    "  if (!trimmed) return",
    "  try {",
    "    const parsed = JSON.parse(trimmed)",
    "    if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && ('id' in parsed || 'method' in parsed)) process.stdout.write(`${trimmed}\\n`)",
    "  } catch {",
    "    // 丢弃 WorkBuddy 私有 lite 包的 HTTP 横幅/日志，避免污染 ACP NDJSON",
    "  }",
    "}",
    "child.stdout.setEncoding('utf8')",
    "child.stdout.on('data', (chunk) => {",
    "  buffer += chunk",
    "  let index = buffer.indexOf('\\n')",
    "  while (index >= 0) {",
    "    emit(buffer.slice(0, index))",
    "    buffer = buffer.slice(index + 1)",
    "    index = buffer.indexOf('\\n')",
    "  }",
    "})",
    "child.stdout.on('end', () => { if (buffer.trim()) emit(buffer) })",
    "child.on('error', (error) => {",
    "  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`)",
    "  process.exit(1)",
    "})",
    "child.on('close', (code) => process.exit(code ?? 1))",
    "for (const signal of ['SIGINT', 'SIGTERM']) {",
    "  process.once(signal, () => { try { child.kill(signal) } catch {} process.exit(0) })",
    "}"
  ].join('\n') + '\n'
}

function writeIfChanged(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') === content) return
  } catch {
    /* 文件不存在或不可读时重写 */
  }
  mkdirSync(dirname(path), { recursive: true })
  const pending = `${path}.${process.pid}.${randomUUID()}.umi-tmp`
  writeFileSync(pending, content, 'utf8')
  renameSync(pending, path)
}

/**
 * 为独立 WorkBuddy ACP Agent 生成/刷新 launcher 并返回启动目标。
 * command 用 Umi 便携 Node，args[0] 是 launcher；WorkBuddy 自己的 Node/CLI 路径写进 launcher。
 */
export function ensureWorkBuddyAcpTarget(
  options: WorkBuddyResolveOptions
): WorkBuddyAcpTarget | null {
  if (!options.nodePath.trim() || !isFile(options.nodePath)) return null
  const install = findWorkBuddyDesktopInstall({
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir,
    installRoots: options.installRoots
  })
  if (!install) return null
  const launcherPath = workBuddyLauncherPath(options.dataDir)
  writeIfChanged(
    launcherPath,
    buildWorkBuddyLauncherScript(install.nodePath, install.cliPath)
  )
  return {
    command: options.nodePath,
    args: [launcherPath, ...WORKBUDDY_ACP_ARGS],
    detected: true,
    detectedCommand: options.nodePath
  }
}
