// electron/main/agents/harnesses/workbuddyDesktop.ts —— WorkBuddy 桌面版自带私有 CLI 的安装定位与 ACP 启动器生成
//
// 为什么单独：WorkBuddy 桌面版不自带 PATH 命令，CLI 位于版本化目录且是 Node 脚本；Umi 需要
// 找到它、用便携 Node 生成 launcher，并以 --acp --serve 启动（私有 lite 包不带独立 --acp
// stdio 入口，--serve 同时会开本机随机端口；launcher 过滤掉 HTTP 横幅，只转发 JSON）。
// 仅显式启用 WorkBuddy 独立 Agent 时使用；CodeBuddy 官方包排除 WorkBuddy 私有路径的规则不变。

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultWorkBuddyAuthFilePath, resolveWorkBuddyAuthTargetPath } from './codebuddyAuthPath'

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

const WORKBUDDY_LAUNCHER_TEMPLATE_VERSION = 'v2'
const WORKBUDDY_LAUNCHER_MARKER = `// umi-workbuddy-launcher ${WORKBUDDY_LAUNCHER_TEMPLATE_VERSION}`
const WORKBUDDY_LOGIN_TEMPLATE_VERSION = 'v2'
const WORKBUDDY_LOGIN_MARKER = `// umi-workbuddy-login ${WORKBUDDY_LOGIN_TEMPLATE_VERSION}`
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
 * 生成 WorkBuddy 启动前的 settings.json 凭据旁路检查。
 * WorkBuddy 只用私有 CLI 自己的 workbuddy-desktop.info；共享的 ~/.codebuddy/settings.json
 * 里如果配置了 CodeBuddy 的 env token，CLI 会把它当认证凭据（与 CodeBuddy 串用），这里 fail-closed。
 */
function workBuddySettingsTokenGuardLines(configDir: string): string[] {
  return [
    "import { readFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    `const WORKBUDDY_CONFIG_DIR = ${JSON.stringify(configDir)}`,
    "const WORKBUDDY_CONFIG_ROOT = process.env.CODEBUDDY_CONFIG_DIR?.trim() || WORKBUDDY_CONFIG_DIR",
    'const WORKBUDDY_SETTINGS_FILES = [',
    "  join(WORKBUDDY_CONFIG_ROOT, 'settings.json'),",
    "  join(WORKBUDDY_CONFIG_ROOT, 'settings.local.json'),",
    "  join(process.cwd(), '.codebuddy', 'settings.json'),",
    "  join(process.cwd(), '.codebuddy', 'settings.local.json')",
    ']',
    'for (const settingsFile of WORKBUDDY_SETTINGS_FILES) {',
    "  let settingsText = ''",
    '  try {',
    "    settingsText = readFileSync(settingsFile, 'utf8')",
    '  } catch (error) {',
    "    if (error && error.code === 'ENOENT') continue",
    "    process.stderr.write(`WorkBuddy 读取 ${settingsFile} 失败：${error.message || String(error)}\\n`)",
    '    process.exit(1)',
    '  }',
    '  if (/"(?:CODEBUDDY_AUTH_TOKEN|CODEBUDDY_API_KEY|apiKeyHelper)"\\s*:/.test(settingsText)) {',
    "    process.stderr.write(`WorkBuddy 拒绝使用 ${settingsFile}：其中含 CodeBuddy 凭据（env.CODEBUDDY_AUTH_TOKEN / env.CODEBUDDY_API_KEY / apiKeyHelper），WorkBuddy 不使用；请移除后重试\\n`)",
    '    process.exit(1)',
    '  }',
    '}'
  ]
}

/**
 * 生成 launcher 文本。WorkBuddy lite 包的 `--acp --serve` 会往 stdout 打 HTTP 服务横幅
 * （含随机口令）；ACP 客户端需要干净的 NDJSON，因此这里只转发可解析的 JSON 行。
 */
export function buildWorkBuddyLauncherScript(
  nodePath: string,
  cliPath: string,
  authFilePath: string = defaultWorkBuddyAuthFilePath(homedir(), process.platform),
  configDir: string = join(homedir(), '.codebuddy')
): string {
  return [
    WORKBUDDY_LAUNCHER_MARKER,
    "import { spawn } from 'node:child_process'",
    ...workBuddySettingsTokenGuardLines(configDir),
    `const WORKBUDDY_NODE = ${JSON.stringify(nodePath)}`,
    `const WORKBUDDY_CLI = ${JSON.stringify(cliPath)}`,
    `const WORKBUDDY_AUTH_FILE = ${JSON.stringify(authFilePath)}`,
    "const WORKBUDDY_ENV = { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1', CODEBUDDY_AUTH_FILE_PATH: WORKBUDDY_AUTH_FILE }",
    "for (const key of Object.keys(WORKBUDDY_ENV)) {",
    "  const upper = key.toUpperCase()",
    "  if (upper === 'CODEBUDDY_API_KEY' || upper === 'CODEBUDDY_AUTH_TOKEN' || upper === 'CODEBUDDY_PROJECT_CONFIG_DIR' || upper.startsWith('ACC_PRODUCT_CONFIG')) delete WORKBUDDY_ENV[key]",
    "}",
    "const child = spawn(WORKBUDDY_NODE, [WORKBUDDY_CLI, ...process.argv.slice(2)], {",
    "  env: WORKBUDDY_ENV,",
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

/**
 * 生成 WorkBuddy 私有 CLI 的 ACP 登录助手脚本。
 *
 * 为什么不是普通 CLI 登录命令：WorkBuddy 私有 CLI 没有 login 子命令，也没有 TUI bundle；
 * 登录入口是 ACP 的 authenticate（iOA/外部浏览器/微信/企业域），由 CLI 自己打开浏览器授权。
 * 桌面版登录态在 ~/.workbuddy/auth 下加密且只能由桌面进程解密，不能直接复用；这里让 CLI
 * 用 WorkBuddy 自己的账号重新登录，并把凭据写回它自己读取的 workbuddy-desktop.info。
 *
 * 已知 CLI 缺陷（5.13.2 实测）：已有会话时 ACP authenticate 会先 logout 再 login，但 logout
 * 写出的 .logged-out 会被同进程 auth 文件监视器（75ms 去抖）读回并触发空会话，取消 1s 后
 * 刚开始的 token 轮询（日志 `sign in error: CanceledError`，随后 authenticate 永久等待）。
 * 因此在拉起 CLI 前由 Umi 写好 .logged-out 标记，让 CLI 启动时就是未登录状态，authenticate
 * 直接走首次登录，不再触发 CLI 自身的 logout-first 路径。
 */
export function buildWorkBuddyLoginHelperScript(
  cliPath: string,
  authFilePath: string = defaultWorkBuddyAuthFilePath(homedir(), process.platform),
  configDir: string = join(homedir(), '.codebuddy')
): string {
  return [
    WORKBUDDY_LOGIN_MARKER,
    "import { spawn } from 'node:child_process'",
    "import { createInterface } from 'node:readline'",
    "import { existsSync, mkdirSync, writeFileSync } from 'node:fs'",
    "import { dirname } from 'node:path'",
    "import { randomUUID } from 'node:crypto'",
    ...workBuddySettingsTokenGuardLines(configDir),
    `const WORKBUDDY_CLI = ${JSON.stringify(cliPath)}`,
    `const WORKBUDDY_AUTH_FILE = ${JSON.stringify(authFilePath)}`,
    "const WORKBUDDY_ACP_ARGS = ['--acp', '--serve', '--port', '0', '--host', '127.0.0.1', '--acp-transport', 'stdio', '--permission-mode', 'default', '--subagent-permission-mode', 'default']",
    "const WORKBUDDY_ENV = { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1', CODEBUDDY_AUTH_FILE_PATH: WORKBUDDY_AUTH_FILE }",
    "for (const key of Object.keys(WORKBUDDY_ENV)) {",
    "  const upper = key.toUpperCase()",
    "  if (upper === 'CODEBUDDY_API_KEY' || upper === 'CODEBUDDY_AUTH_TOKEN' || upper === 'CODEBUDDY_PROJECT_CONFIG_DIR' || upper.startsWith('ACC_PRODUCT_CONFIG')) delete WORKBUDDY_ENV[key]",
    "}",
    'const METHODS = [',
    "  { id: 'internal', label: '微信登录（国内站）' },",
    "  { id: 'external', label: '浏览器账号登录（Google/GitHub）' },",
    "  { id: 'iOA', label: '企业 SSO（iOA）' },",
    "  { id: 'selfhosted', label: '企业域登录' }",
    ']',
    'const AUTHENTICATE_TIMEOUT_MS = 360000',
    'const rl = createInterface({ input: process.stdin, output: process.stdout })',
    'function ask(question) {',
    '  return new Promise((resolveAnswer) => rl.question(question, (value) => resolveAnswer(value)))',
    '}',
    '// CLI 已有会话时 logout 写出的 .logged-out 会被自己的 auth 文件监视器读回并取消刚开始的登录；',
    '// 先写退出标记，让 CLI 启动时就是未登录状态（只写标记，不删除旧凭据文件）。',
    'function prepareFreshLogin() {',
    '  if (!existsSync(WORKBUDDY_AUTH_FILE)) return',
    '  const markerPath = `${WORKBUDDY_AUTH_FILE}.logged-out`',
    '  try {',
    '    mkdirSync(dirname(WORKBUDDY_AUTH_FILE), { recursive: true })',
    "    writeFileSync(markerPath, randomUUID(), 'utf8')",
    '  } catch (error) {',
    '    throw new Error(`写入 WorkBuddy 退出标记失败：${error instanceof Error ? error.message : String(error)}`)',
    '  }',
    '}',
    "let buffer = ''",
    'let nextId = 1',
    'let finished = false',
    'let child',
    'const pending = new Map()',
    'function cleanup() {',
    "  for (const entry of pending.values()) entry.reject(new Error('WorkBuddy 登录进程已退出'))",
    '  pending.clear()',
    '  rl.close()',
    '}',
    'function handleLine(line) {',
    '  const text = line.trim()',
    '  if (!text) return',
    '  let message',
    '  try { message = JSON.parse(text) } catch { return }',
    "  if (!message || typeof message !== 'object') return",
    '  if (message.id && pending.has(message.id)) {',
    '    const entry = pending.get(message.id)',
    '    pending.delete(message.id)',
    "    if (message.error) entry.reject(new Error(message.error.message || '请求失败'))",
    '    else entry.resolve(message.result)',
    '    return',
    '  }',
    "  if (message.method === '_codebuddy.ai/authUrl' && message.params && typeof message.params.authUrl === 'string') {",
    "    console.log('')",
    "    console.log('请在浏览器中完成 WorkBuddy 账号登录；如果浏览器没有自动打开，请手动访问：')",
    '    console.log(message.params.authUrl)',
    '  }',
    '}',
    'function startChild() {',
    '  child = spawn(process.execPath, [WORKBUDDY_CLI, ...WORKBUDDY_ACP_ARGS], {',
    '    cwd: process.cwd(),',
    '    env: WORKBUDDY_ENV,',
    "    stdio: ['pipe', 'pipe', 'inherit'],",
    '    windowsHide: true',
    '  })',
    "  child.on('error', (error) => {",
    '    console.error(`启动 WorkBuddy 私有 CLI 失败：${error instanceof Error ? error.message : String(error)}`)',
    '    process.exitCode = 1',
    '    finished = true',
    '    cleanup()',
    '  })',
    "  child.on('close', (code) => {",
    '    if (!finished) {',
    "      console.error(`WorkBuddy 私有 CLI 提前退出（退出码 ${code ?? '未知'}）`)",
    '      process.exitCode = 1',
    '    }',
    '    cleanup()',
    '  })',
    "  child.stdout.setEncoding('utf8')",
    "  child.stdout.on('data', (chunk) => {",
    '    buffer += chunk',
    "    let index = buffer.indexOf('\\n')",
    '    while (index >= 0) {',
    '      handleLine(buffer.slice(0, index))',
    '      buffer = buffer.slice(index + 1)',
    "      index = buffer.indexOf('\\n')",
    '    }',
    '  })',
    '}',
    'function request(method, params) {',
    '  const id = nextId++',
    '  return new Promise((resolveRequest, rejectRequest) => {',
    '    pending.set(id, { resolve: resolveRequest, reject: rejectRequest })',
    "    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\\n`)",
    '  })',
    '}',
    'function withTimeout(promise, ms, label) {',
    '  let timer',
    '  return Promise.race([',
    '    promise,',
    '    new Promise((_resolve, reject) => {',
    '      timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)}s），请重新打开登录终端再试`)), ms)',
    '    })',
    '  ]).finally(() => { clearTimeout(timer) })',
    '}',
    'async function main() {',
    "  const answer = (await ask('请选择 WorkBuddy 登录方式：\\n' + METHODS.map((item, index) => `  ${index + 1}. ${item.label}`).join('\\n') + '\\n输入序号后回车（默认 1）：')).trim()",
    '  const method = METHODS[Number(answer) - 1] || METHODS[0]',
    '  rl.close()',
    '  prepareFreshLogin()',
    '  startChild()',
    '  console.log(`正在启动 WorkBuddy 登录（${method.label}）…`)',
    "  await request('initialize', {",
    '    protocolVersion: 1,',
    '    clientCapabilities: {},',
    "    clientInfo: { name: 'umi-workbuddy-login', version: '1.0.0' }",
    '  })',
    "  const result = await withTimeout(request('authenticate', { methodId: method.id }), AUTHENTICATE_TIMEOUT_MS, 'WorkBuddy 登录')",
    "  const user = result && result._meta && result._meta['codebuddy.ai/userinfo']",
    "  console.log(`WorkBuddy 登录成功${user && user.userName ? `：${user.userName}` : ''}`)",
    '}',
    "main().catch((error) => {",
    "  console.error(`WorkBuddy 登录失败：${error instanceof Error ? error.message : String(error)}`)",
    '  process.exitCode = 1',
    '}).finally(() => {',
    '  finished = true',
    "  try { child?.stdin?.end(); child?.kill() } catch {}",
    '})',
    "process.on('SIGINT', () => { try { child?.kill() } catch {} process.exit(0) })"
  ].join('\n') + '\n'
}

function quoteCmdPath(value: string): string {
  return `"${value.replace(/%/g, '%%').replace(/"/g, '""')}"`
}

function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildWorkBuddyLoginTerminalScript(input: {
  platform: 'win32' | 'darwin' | 'linux'
  homeDir: string
  nodePath: string
  helperPath: string
  /** 与 harness/launcher 使用的 WorkBuddy auth 文件路径一致；缺省按 homeDir 推导 */
  authFilePath?: string
}): string {
  const authFilePath = input.authFilePath ?? defaultWorkBuddyAuthFilePath(input.homeDir, input.platform)
  if (input.platform === 'win32') {
    const authValue = authFilePath.replace(/%/g, '%%').replace(/"/g, '""')
    return (
      [
        '@echo off',
        'chcp 65001 >nul',
        'setlocal',
        `cd /d ${quoteCmdPath(input.homeDir)}`,
        'set "CODEBUDDY_API_KEY="',
        'set "CODEBUDDY_AUTH_TOKEN="',
        `set "CODEBUDDY_AUTH_FILE_PATH=${authValue}"`,
        `${quoteCmdPath(input.nodePath)} ${quoteCmdPath(input.helperPath)}`,
        'set "UMI_WB_LOGIN_EXIT=%ERRORLEVEL%"',
        'echo.',
        'if not "%UMI_WB_LOGIN_EXIT%"=="0" echo WorkBuddy 登录未完成（退出码 %UMI_WB_LOGIN_EXIT%）。',
        'echo 完成后请回到 Umi 点击「我已完成，重新检测」。',
        'pause',
        'exit /b %UMI_WB_LOGIN_EXIT%'
      ].join('\r\n') + '\r\n'
    )
  }
  return (
    [
      '#!/usr/bin/env bash',
      'set -u',
      `cd ${quotePosixArg(input.homeDir)}`,
      'unset CODEBUDDY_API_KEY CODEBUDDY_AUTH_TOKEN',
      `export CODEBUDDY_AUTH_FILE_PATH=${quotePosixArg(authFilePath)}`,
      `${quotePosixArg(input.nodePath)} ${quotePosixArg(input.helperPath)}`,
      'echo',
      'echo "完成后请回到 Umi 点击「我已完成，重新检测」。"',
      input.platform === 'darwin'
        ? 'echo ""; echo "登录流程已退出，可关闭本窗口。"; read -n 1 -s -r -p "按任意键关闭..."'
        : 'echo ""; echo "登录流程已退出。"; exec "${SHELL:-/bin/bash}"'
    ].join('\n') + '\n'
  )
}

/** 写出 WorkBuddy 登录助手与终端启动脚本，返回两个绝对路径 */
export function writeWorkBuddyLoginScripts(options: {
  outputDir: string
  platform: 'win32' | 'darwin' | 'linux'
  homeDir: string
  nodePath: string
  cliPath: string
  env?: NodeJS.ProcessEnv
}): { helperPath: string; scriptPath: string } {
  mkdirSync(options.outputDir, { recursive: true })
  const authFilePath = resolveWorkBuddyAuthTargetPath({
    env: options.env ?? process.env,
    homeDir: options.homeDir,
    platform: options.platform
  })
  const configDir = join(options.homeDir, '.codebuddy')
  const helperPath = join(options.outputDir, 'workbuddy-login.mjs')
  writeIfChanged(helperPath, buildWorkBuddyLoginHelperScript(options.cliPath, authFilePath, configDir))
  const scriptName =
    options.platform === 'win32'
      ? 'login-workbuddy-desktop.cmd'
      : options.platform === 'darwin'
        ? 'login-workbuddy-desktop.command'
        : 'login-workbuddy-desktop.sh'
  const scriptPath = join(options.outputDir, scriptName)
  writeIfChanged(
    scriptPath,
    buildWorkBuddyLoginTerminalScript({
      platform: options.platform,
      homeDir: options.homeDir,
      nodePath: options.nodePath,
      helperPath,
      authFilePath
    })
  )
  if (options.platform !== 'win32') {
    try {
      chmodSync(scriptPath, 0o755)
    } catch {
      /* 受限文件系统不支持可执行位时仍可用 bash 显式执行 */
    }
  }
  return { helperPath, scriptPath }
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
  const authFilePath = resolveWorkBuddyAuthTargetPath({
    env: options.env ?? process.env,
    homeDir: options.homeDir ?? homedir(),
    platform: options.platform ?? process.platform
  })
  writeIfChanged(
    launcherPath,
    buildWorkBuddyLauncherScript(
      install.nodePath,
      install.cliPath,
      authFilePath,
      join(options.homeDir ?? homedir(), '.codebuddy')
    )
  )
  return {
    command: options.nodePath,
    args: [launcherPath, ...WORKBUDDY_ACP_ARGS],
    detected: true,
    detectedCommand: options.nodePath
  }
}
