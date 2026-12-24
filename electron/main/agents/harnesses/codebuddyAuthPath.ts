// electron/main/agents/harnesses/codebuddyAuthPath.ts —— CodeBuddy Code 登录凭据文件定位（官方独立包）
//
// 为什么单独：CodeBuddy CLI 的凭据默认落在 <平台数据根>/CodeBuddyExtension/Data/Public/auth/*.info，
// 而网关的 HOME/USERPROFILE 被隔离到便携目录；不改写 USERPROFILE 的前提下只能把真实凭据文件经
// CODEBUDDY_AUTH_FILE_PATH 指给子进程。这里只做路径解析/文件枚举，不读取不解析凭据内容。

import { existsSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isWorkBuddyPrivatePath } from './workBuddyPaths'

export interface CodeBuddyAuthPathDeps {
  listDir?: (dirPath: string) => string[]
  mtimeMs?: (filePath: string) => number
  fileExists?: (filePath: string) => boolean
}

function defaultListDir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function defaultMtimeMs(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

function defaultFileExists(filePath: string): boolean {
  try {
    return existsSync(filePath)
  } catch {
    return false
  }
}

/** CodeBuddy CLI 的 sharedDataPath/auth 目录（与官方包 FilePathServiceImpl 一致） */
export function defaultCodeBuddyAuthDir(
  homeDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return join(homeDir, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }
  if (platform === 'darwin') {
    return join(
      homeDir,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    )
  }
  return join(homeDir, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
}

function absoluteAuthOverride(raw: string | undefined, homeDir: string): string | null {
  const value = (raw ?? '').trim().replace(/^"(.*)"$/s, '$1').trim()
  if (!value) return null
  const expanded =
    value === '~'
      ? homeDir
      : value.startsWith('~/') || value.startsWith('~\\')
        ? join(homeDir, value.slice(2))
        : value
  if (!isAbsolute(expanded)) return null
  return resolve(expanded)
}

/**
 * 解析 CodeBuddy 真实登录凭据文件：
 * 1) 显式 CODEBUDDY_AUTH_FILE_PATH（只接受绝对路径，与官方 CLI 一致）；
 * 2) 否则在平台 shared auth 目录取最新的、没有 .logged-out 标记的 *.info。
 * 无凭据时返回 null（不伪造路径）。
 */
export function resolveCodeBuddyAuthFilePath(options: {
  env?: NodeJS.ProcessEnv
  homeDir: string
  platform?: NodeJS.Platform
  deps?: CodeBuddyAuthPathDeps
}): string | null {
  const env = options.env ?? process.env
  const homeDir = options.homeDir
  const platform = options.platform ?? process.platform
  const deps: Required<CodeBuddyAuthPathDeps> = {
    listDir: options.deps?.listDir ?? defaultListDir,
    mtimeMs: options.deps?.mtimeMs ?? defaultMtimeMs,
    fileExists: options.deps?.fileExists ?? defaultFileExists
  }
  const fromEnv = absoluteAuthOverride(env.CODEBUDDY_AUTH_FILE_PATH, homeDir)
  if (fromEnv) {
    // 显式覆盖也必须排除 WorkBuddy 桌面凭据（含 .workbuddy/auth 与 workbuddy-desktop.info）
    if (isWorkBuddyPrivatePath(fromEnv)) return null
    return deps.fileExists(`${fromEnv}.logged-out`) ? null : fromEnv
  }

  const authDir = defaultCodeBuddyAuthDir(homeDir, platform)
  // 同一 sharedData/auth 目录下也会出现 WorkBuddy 桌面端自己的凭据（如 workbuddy-desktop.info）；
  // 本模块只服务官方独立 CodeBuddy Code，必须排除，不能把 WorkBuddy 凭据喂给 codebuddy CLI。
  const names = deps
    .listDir(authDir)
    .filter((name) => name.toLowerCase().endsWith('.info') && !/workbuddy/i.test(name))
  const candidates = names
    .map((name) => join(authDir, name))
    .filter((filePath) => !deps.fileExists(`${filePath}.logged-out`))
  if (!candidates.length) return null
  candidates.sort((a, b) => deps.mtimeMs(b) - deps.mtimeMs(a))
  return candidates[0]
}
