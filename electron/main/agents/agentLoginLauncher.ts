// electron/main/agents/agentLoginLauncher.ts —— 生成并拉起「外部终端登录」启动脚本
//
// 为什么用外部终端而不是内嵌 PTY：登录命令多为交互式 TUI（traecli/cline/codebuddy）或会自行打开
// 浏览器的 OAuth 流程，独立终端窗口最贴近用户在官方文档里看到的操作，也避免应用内 PTY 的
// resize/编码/管道限制。脚本内容只来自 agentConnectPresets 的固定白名单，不含任何前端拼接命令。
//
// 安全：写入的命令是常量 command + 固定 args，参数逐个做白名单字符校验；PATH 追加目录由主进程
// 依据用户主目录与预设的相对子目录推导，前端不能注入路径分隔符或命令分隔符。

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AgentLoginSpec } from './agentConnectPresets'

export type LauncherPlatform = 'win32' | 'darwin' | 'linux'

export interface BuildLoginScriptInput {
  spec: AgentLoginSpec
  /** 用户主目录，用于推导 ~/.kimi-code/bin 等额外 PATH 与 cd */
  homeDir: string
  /** 脚本输出目录（通常为 <dataDir>/config/agent-login） */
  outputDir: string
  platform: LauncherPlatform
  /** 可选：启动前注入的环境变量（如密钥）；只允许 KEY=VALUE，VALUE 经平台引号转义 */
  env?: Record<string, string>
  /** 额外绝对 PATH 目录（复用安装器的搜索目录，如 npm 全局目录/TraeCLI/bin） */
  extraPathDirs?: string[]
  /** 启动前清除的托管环境变量名（切换到登录方式时避免旧 API Key 预认证） */
  unsetEnv?: string[]
  /** 脚本文件名前缀（默认 agent id 由调用方传入更安全） */
  fileBase?: string
}

export interface BuiltLoginScript {
  /** 应交给 shell.openPath / open 的脚本绝对路径 */
  scriptPath: string
  /** 平台 */
  platform: LauncherPlatform
}

/** 命令/参数只允许常见 CLI 安全字符，挡住 & | < > ^ " ' 换行等命令拼接 */
const SAFE_TOKEN = /^[A-Za-z0-9_@./:=+\-]+$/

function assertSafeToken(token: string, label: string): void {
  if (!token || !SAFE_TOKEN.test(token)) {
    throw new Error(`非法的登录${label}：${token.slice(0, 40)}`)
  }
}

/** 追加到 PATH 的用户目录：只接受预设里形如 .kimi-code/bin 的相对路径并做基本约束 */
function resolveExtraPathDirs(spec: AgentLoginSpec, homeDir: string): string[] {
  return (spec.extraUserPathDirs ?? []).map((rel) => {
    if (!/^\.[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(rel)) {
      throw new Error(`非法的 PATH 相对目录：${rel}`)
    }
    const parts = rel.split('/')
    if (parts.some((part) => part === '..' || part === '.' || !part)) {
      throw new Error(`非法的 PATH 相对目录：${rel}`)
    }
    return join(homeDir, ...parts)
  })
}

function resolveExtraAbsoluteDirs(input: BuildLoginScriptInput): string[] {
  return (input.extraPathDirs ?? []).map((raw) => {
    const value = String(raw ?? '').trim()
    if (!value || /[\r\n\0"]/.test(value) || !isAbsolute(value)) {
      throw new Error('非法的额外 PATH 目录（必须是绝对路径且不含引号/换行）')
    }
    return value
  })
}

/** POSIX shell 单引号转义：路径/环境变量值都按字面量传入，不解释 $、反引号或引号 */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** cmd 批处理中路径里的 % 写成 %% 防止被当环境变量展开（Windows 路径不允许双引号，无需转义） */
function cmdPathValue(value: string): string {
  return value.replace(/%/g, '%%')
}

/** Windows cmd.exe 特殊字符转义（用于 echo 提示文本） */
function cmdEcho(text: string): string {
  return text.replace(/%/g, '%%').replace(/[&|<>^]/g, '^$&')
}

/** Windows：生成 .cmd，设置 UTF-8 代码页、补 PATH、调用固定命令，结束后 pause 让用户看到结果 */
export function buildWindowsLoginScript(input: BuildLoginScriptInput): BuiltLoginScript {
  const { spec, homeDir, outputDir } = input
  assertSafeToken(spec.command, '命令')
  spec.args.forEach((arg) => assertSafeToken(arg, '参数'))
  mkdirSync(outputDir, { recursive: true })

  const extraDirs = resolveExtraPathDirs(spec, homeDir)
  const lines: string[] = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    `cd /d "${cmdPathValue(homeDir)}"`
  ]
  for (const dir of extraDirs) {
    const safeDir = cmdPathValue(dir)
    lines.push(`if exist "${safeDir}" set "PATH=${safeDir};%PATH%"`)
  }
  for (const dir of resolveExtraAbsoluteDirs(input)) {
    const safeDir = cmdPathValue(dir)
    lines.push(`if exist "${safeDir}" set "PATH=${safeDir};%PATH%"`)
  }
  for (const [key, rawValue] of Object.entries(input.env ?? {})) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`非法环境变量名：${key}`)
    // cmd set "K=V"：值里的双引号需翻倍，% 需转义为 %%，避免提前闭合引号或变量展开
    const value = String(rawValue).replace(/%/g, '%%').replace(/"/g, '""')
    if (/[\r\n]/.test(value)) throw new Error(`环境变量 ${key} 含换行，已拒绝写入登录脚本`)
    lines.push(`set "${key}=${value}"`)
  }
  for (const name of input.unsetEnv ?? []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`非法环境变量名：${name}`)
    lines.push(`set "${name}="`)
  }
  lines.push('')
  lines.push(`echo ${cmdEcho('Umi 正在为你打开 ' + spec.command + ' 登录流程，请按终端或浏览器提示完成授权。')}`)
  if (spec.followUpHint) lines.push(`echo ${cmdEcho(spec.followUpHint)}`)
  lines.push('echo.')
  const argLine = spec.args.length ? ` ${spec.args.join(' ')}` : ''
  lines.push(`call ${spec.command}${argLine}`)
  lines.push('')
  lines.push('echo.')
  lines.push('echo 登录流程已退出。若上方显示成功，可回到 Umi 点击「我已完成，重新检测」。')
  lines.push('pause')

  const base = (input.fileBase ?? 'agent-login').replace(/[^A-Za-z0-9_-]/g, '') || 'agent-login'
  const scriptPath = join(outputDir, `${base}.cmd`)
  writeFileSync(scriptPath, lines.join('\r\n'), { encoding: 'utf8' })
  return { scriptPath, platform: 'win32' }
}

/** POSIX：生成 .command（macOS 可双击/打开终端）或 .sh，补 PATH 后执行固定命令，结束保留窗口 */
export function buildPosixLoginScript(input: BuildLoginScriptInput): BuiltLoginScript {
  const { spec, homeDir, outputDir, platform } = input
  assertSafeToken(spec.command, '命令')
  spec.args.forEach((arg) => assertSafeToken(arg, '参数'))
  mkdirSync(outputDir, { recursive: true })

  const extraDirs = resolveExtraPathDirs(spec, homeDir)
  const lines: string[] = ['#!/usr/bin/env bash', 'set -u', `cd ${shQuote(homeDir)}`]
  for (const dir of extraDirs) lines.push(`[ -d ${shQuote(dir)} ] && export PATH=${shQuote(dir)}:"$PATH"`)
  for (const dir of resolveExtraAbsoluteDirs(input)) {
    lines.push(`[ -d ${shQuote(dir)} ] && export PATH=${shQuote(dir)}:"$PATH"`)
  }
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`非法环境变量名：${key}`)
    lines.push(`export ${key}=${shQuote(value)}`)
  }
  for (const name of input.unsetEnv ?? []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`非法环境变量名：${name}`)
    lines.push(`unset ${name}`)
  }
  lines.push('')
  lines.push(`echo ${shQuote('Umi 正在为你打开 ' + spec.command + ' 登录流程，请按提示完成授权。')}`)
  if (spec.followUpHint) lines.push(`echo ${shQuote(spec.followUpHint)}`)
  lines.push('')
  lines.push(`${spec.command}${spec.args.length ? ' ' + spec.args.map((a) => JSON.stringify(a)).join(' ') : ''}`)
  lines.push('')
  // macOS 用 .command 且由 Terminal 打开；Linux 由调用方选择终端模拟器，末尾保留 shell。
  if (platform === 'darwin') {
    lines.push('echo ""; echo "登录流程已退出，可关闭本窗口并回到 Umi 重新检测。"; read -n 1 -s -r -p "按任意键关闭..."')
  } else {
    lines.push('echo ""; echo "登录流程已退出。"; exec "${SHELL:-/bin/bash}"')
  }

  const base = (input.fileBase ?? 'agent-login').replace(/[^A-Za-z0-9_-]/g, '') || 'agent-login'
  const fileName = platform === 'darwin' ? `${base}.command` : `${base}.sh`
  const scriptPath = join(outputDir, fileName)
  writeFileSync(scriptPath, lines.join('\n'), { encoding: 'utf8' })
  try {
    chmodSync(scriptPath, 0o755)
  } catch {
    // 某些受限文件系统不支持 chmod；通过 `bash <path>` 显式执行仍可运行。
  }
  return { scriptPath, platform }
}

/** 按当前平台构造登录脚本（纯文件写入，不负责打开） */
export function buildLoginScript(input: BuildLoginScriptInput): BuiltLoginScript {
  return input.platform === 'win32' ? buildWindowsLoginScript(input) : buildPosixLoginScript(input)
}

export interface LaunchLoginScriptInput {
  scriptPath: string
  platform: LauncherPlatform
}

/**
 * 真正在独立终端里打开登录脚本。
 * Windows/macOS 交给 shell.openPath（由系统关联到 cmd/Terminal）；Linux 常见桌面并不把 .sh
 * 关联到终端，因此按固定候选终端数组 spawn，参数不走 shell，避免命令注入。
 * 返回空串表示已尝试拉起；无法启动时返回可读错误，由 IPC 转失败信封。
 */
export function launchLoginScript(input: LaunchLoginScriptInput): Promise<string> {
  if (input.platform !== 'linux') return Promise.resolve('')
  const candidates: Array<{ command: string; args: string[] }> = [
    { command: 'x-terminal-emulator', args: ['-e', 'bash', input.scriptPath] },
    { command: 'gnome-terminal', args: ['--', 'bash', input.scriptPath] },
    { command: 'konsole', args: ['-e', 'bash', input.scriptPath] },
    { command: 'xfce4-terminal', args: ['-x', 'bash', input.scriptPath] }
  ]
  return new Promise((resolve) => {
    let index = 0
    const tryNext = (lastError: string) => {
      if (index >= candidates.length) {
        resolve(lastError || '未找到可用的 Linux 终端模拟器（x-terminal-emulator/gnome-terminal/konsole/xfce4-terminal）')
        return
      }
      const candidate = candidates[index]
      index += 1
      try {
        const child = spawn(candidate.command, candidate.args, {
          detached: true,
          stdio: 'ignore'
        })
        child.once('error', (error: NodeJS.ErrnoException) => {
          tryNext(`${candidate.command}: ${error.message}`)
        })
        child.once('spawn', () => {
          child.unref()
          resolve('')
        })
      } catch (error) {
        tryNext(error instanceof Error ? error.message : String(error))
      }
    }
    tryNext('')
  })
}

/** 判断路径是否已存在（供 IPC 层决定是否需要重建） */
export function loginScriptExists(scriptPath: string): boolean {
  return existsSync(scriptPath)
}
