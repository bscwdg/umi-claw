// electron/main/agents/harnesses/harnessIo.ts —— Claude/Codex harness 共用的 DI 默认 IO 与小工具
//
// 为什么集中：各 harness 的 readText/writeText/env/homeDir 默认实现必须与 DSH 语义一致
// （readText 仅 ENOENT 返回 null，权限/占用错误抛出；writeText 临时文件 + rename 原子写）。
// 全部不 import electron，文件系统/env 读取只出现在默认 DI 兜底，方便验收注入假文件表。

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { probeAcpHarness, redactAcpDiagnosticText } from './acpProbe'
import type { AcpProbeExtraOptions, AcpProbeResult } from './types'
import type { AcpHarnessClientOptions } from './types'

export interface HarnessIo {
  env: (name: string) => string | undefined
  homeDir: () => string
  cwd: () => string
  readText: (path: string) => string | null
  writeText: (path: string, content: string) => void
  removeText: (path: string) => void
  fileExists: (path: string) => boolean
  ensureSandboxDir: (dirPath: string) => void
  now: () => number
  nodePath: string
  probe: (
    command: string,
    args: string[],
    cwd: string,
    timeoutMs?: number,
    extra?: AcpProbeExtraOptions
  ) => Promise<AcpProbeResult>
}

export function createHarnessIo(options: AcpHarnessClientOptions): HarnessIo {
  return {
    env: options.env ?? ((name: string) => process.env[name]),
    homeDir: options.homeDir ?? homedir,
    cwd: options.cwd ?? (() => process.cwd()),
    readText:
      options.readText ??
      ((path: string): string | null => {
        try {
          return readFileSync(path, 'utf8')
        } catch (error) {
          if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            return null
          }
          throw error
        }
      }),
    writeText:
      options.writeText ??
      ((path: string, content: string): void => {
        mkdirSync(dirname(path), { recursive: true })
        const temp = `${path}.${process.pid}.umi-harness.tmp`
        writeFileSync(temp, content, 'utf8')
        renameSync(temp, path)
      }),
    removeText:
      options.removeText ??
      ((path: string): void => {
        try {
          unlinkSync(path)
        } catch (error) {
          if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }),
    fileExists:
      options.fileExists ??
      ((path: string): boolean => {
        try {
          return existsSync(path)
        } catch {
          return false
        }
      }),
    ensureSandboxDir:
      options.ensureSandboxDir ??
      ((dirPath: string): void => {
        mkdirSync(dirPath, { recursive: true })
        // Windows 上 Claude/Codex 沙箱子进程在 Low 完整性下运行，父目录为 Medium 时会被 No-Write-Up 拒绝写入
        // （实测 Codex SQLite state runtime 初始化失败、Claude Write .tmp EPERM）。显式给目录标低完整性（best-effort 不抛错）。
        if (process.platform === 'win32') {
          try {
            execFileSync('icacls', [dirPath, '/setintegritylevel', '(OI)(CI)L'], {
              stdio: 'ignore',
              windowsHide: true,
              timeout: 10_000
            })
          } catch {
            /* 非 NTFS 或无权限时静默降级，后续真跑验证会给出真实结果 */
          }
        }
      }),
    now: options.now ?? (() => Date.now()),
    nodePath: options.nodePath ?? process.execPath,
    probe: options.probe ?? probeAcpHarness
  }
}

/** 密钥只在内存做单向散列用于比对「验证记录是否还对应同一密钥」，绝不保存原值 */
export function sha256Short(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24)
}

/** ~ 展开：统一用正斜杠拼接交给 resolve 规范化，跨平台一致 */
export function expandHomeDir(input: string, homeDir: string): string {
  const value = input.trim()
  if (value === '~') return homeDir
  if (value.startsWith('~/') || value.startsWith('~\\')) return `${homeDir}/${value.slice(2)}`
  return value
}

/**
 * 外部抛出的错误消息先过统一脱敏再截断，防 stderr/异常文本把密钥带进 UI。
 * 可选 secretLiterals 传调用方内存里已知的真实密钥原值：在正则脱敏之前做字面量替换（`split/join`），
 * 即使密钥是不带 sk-/ark- 前缀、无 key= 上下文（正则认不出）的裸 UUID 或随机串，也 100% 不会落盘或进 UI。
 */
export function redactedMessageWithSecrets(error: unknown, secretLiterals: readonly string[] = []): string {
  let raw = error instanceof Error && error.message ? error.message : String(error)
  for (const secret of secretLiterals) {
    if (typeof secret !== 'string') continue
    if (secret.length >= 4) raw = raw.split(secret).join('***')
    const trimmed = secret.trim()
    if (trimmed.length >= 4 && trimmed !== secret) raw = raw.split(trimmed).join('***')
  }
  return redactAcpDiagnosticText(raw).replace(/\s+/g, ' ').trim().slice(0, 360)
}

export function redactedMessage(error: unknown): string {
  return redactedMessageWithSecrets(error)
}
