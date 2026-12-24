// electron/main/services/runtimeIntegrity.ts —— Windows 便携 Node 完整性级别检测与修复
//
// 为什么单独：便携 Node 放在 <dataDir>/runtime 下会继承父目录的强制完整性标签。
// 目录被 Codex Windows 沙箱等工具标成 Low 后，网关和它启动的 ACP 子进程会继承
// Low 完整性：读得了 Medium 文件却写不了（本机表现为 ~/.dsh/profiles/acp/cordis.yml
// 的 EPERM）。这里只校验并修正 Umi 自己管理的 node.exe，不改用户目录的 ACL/标签。
//
// 检测走 node 子进程的实际进程完整性（whoami /groups 输出里的 SID，不依赖本地化文案），
// 修复后再复检；非 Windows / 文件不存在时不做任何修改。

import { execFile } from 'child_process'
import { existsSync, lstatSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'

export type NodeIntegrityLevel = 'low' | 'medium' | 'high' | 'system' | 'unknown'

export interface NodeIntegrityOptions {
  /** 便携 Node 应位于 <expectedDataDir>/runtime/node-<platform>-<arch>/node.exe；防误改外部路径 */
  expectedDataDir: string
  /** 测试注入；默认 node:child_process.execFile */
  execFileImpl?: typeof execFile
  timeoutMs?: number
  /** 测试注入；默认 process.platform */
  platform?: NodeJS.Platform
  /** 调用方总超时取消信号；abort 时结束在途 whoami/icacls 子进程 */
  signal?: AbortSignal
}

export interface NodeIntegrityCheckResult {
  ok: boolean
  level: NodeIntegrityLevel
  detail?: string
}

export interface NodeRuntimeIntegrityResult extends NodeIntegrityCheckResult {
  /** 是否实际写入了 Medium 标签（调用方据此判断已运行的旧进程是否还可信） */
  changed: boolean
}

const LEVEL_RANK: Record<NodeIntegrityLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  system: 3,
  unknown: -1
}

const SID_LEVELS: Record<string, NodeIntegrityLevel> = {
  '0': 'low', // Untrusted，比 Low 更低；按 Low 处理并提升
  '4096': 'low',
  '8192': 'medium',
  '12288': 'high',
  '16384': 'system'
}

// node -e 里用 process.argv[1] 取 whoami 路径；不要把脚本内容拼进 shell。
const DETECT_SCRIPT = [
  "const cp = require('node:child_process')",
  "const out = cp.execFileSync(process.argv[1], ['/groups'], { encoding: 'utf8', windowsHide: true })",
  'process.stdout.write(out)'
].join('\n')

function system32(name: string): string {
  const envRoot = process.env.SystemRoot || process.env.windir
  const root = envRoot && isAbsolute(envRoot) ? envRoot : 'C:\\Windows'
  const candidate = join(root, 'System32', name)
  return existsSync(candidate) ? candidate : join('C:\\Windows', 'System32', name)
}

function errorText(error: unknown, stderr?: unknown): string {
  const stderrText = String(stderr ?? '').trim()
  if (stderrText) return stderrText.slice(-400)
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.trim().slice(-400)
}

function parseIntegrityLevel(output: string): NodeIntegrityLevel {
  const levels: NodeIntegrityLevel[] = []
  const re = /S-1-16-(\d+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(output)) !== null) {
    const level = SID_LEVELS[match[1]]
    if (level && !levels.includes(level)) levels.push(level)
  }
  if (levels.length === 0) return 'unknown'
  // restricted token 可能同时带多个标签；取最低的有效级别
  return levels.reduce((lowest, level) =>
    LEVEL_RANK[level] < LEVEL_RANK[lowest] ? level : lowest
  )
}

export function isNodeIntegrityAtLeastMedium(value: unknown): boolean {
  return value === 'medium' || value === 'high' || value === 'system'
}

function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  execFileImpl: typeof execFile,
  signal?: AbortSignal
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; detail: string }> {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        command,
        args,
        { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', signal },
        (error, stdout, stderr) => {
          if (error) {
            resolve({ ok: false, detail: errorText(error, stderr) || '进程退出失败' })
            return
          }
          resolve({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        }
      )
    } catch (error) {
      resolve({ ok: false, detail: errorText(error) || '执行失败' })
    }
  })
}

export async function detectNodeIntegrity(
  nodePath: string,
  options: NodeIntegrityOptions
): Promise<NodeIntegrityCheckResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return { ok: true, level: 'unknown' }
  if (!existsSync(nodePath)) {
    return { ok: false, level: 'unknown', detail: `便携 Node 不存在：${nodePath}` }
  }
  try {
    const expectedNodePath = join(
      resolve(options.expectedDataDir),
      'runtime',
      `node-${platform}-${process.arch}`,
      'node.exe'
    )
    const actualNodePath = resolve(nodePath)
    const normalize = (value: string): string =>
      platform === 'win32' ? value.toLowerCase() : value
    if (normalize(actualNodePath) !== normalize(expectedNodePath)) {
      return {
        ok: false,
        level: 'unknown',
        detail: `便携 Node 不在预期位置（需要 ${expectedNodePath}），拒绝修改完整性标签`
      }
    }
    // 路径中的 runtime / node-* 若是指向别处的 junction，真实目标可能不在 Umi 数据目录内。
    let cursor = resolve(options.expectedDataDir)
    for (const part of ['runtime', `node-${platform}-${process.arch}`, 'node.exe']) {
      cursor = join(cursor, part)
      const entry = lstatSync(cursor)
      if (entry.isSymbolicLink()) {
        return {
          ok: false,
          level: 'unknown',
          detail: `便携 Node 路径含符号链接/ junction：${cursor}，拒绝修改完整性标签`
        }
      }
    }
    const stat = lstatSync(nodePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, level: 'unknown', detail: '便携 Node 不是普通文件（拒绝修改完整性标签）' }
    }
    if (stat.nlink > 1) {
      return { ok: false, level: 'unknown', detail: '便携 Node 存在多个硬链接，拒绝修改完整性标签' }
    }
  } catch (error) {
    return { ok: false, level: 'unknown', detail: `读取便携 Node 状态失败：${errorText(error)}` }
  }
  const timeoutMs = options.timeoutMs ?? 8000
  const result = await runCommand(
    nodePath,
    ['-e', DETECT_SCRIPT, system32('whoami.exe')],
    timeoutMs,
    options.execFileImpl ?? execFile,
    options.signal
  )
  if (!result.ok) {
    return { ok: false, level: 'unknown', detail: `完整性检测失败：${result.detail}` }
  }
  const level = parseIntegrityLevel(result.stdout)
  if (level === 'unknown') {
    return { ok: false, level, detail: '无法从 whoami 输出识别完整性级别' }
  }
  return { ok: true, level }
}

export async function ensureNodeRuntimeIntegrity(
  nodePath: string,
  options: NodeIntegrityOptions
): Promise<NodeRuntimeIntegrityResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return { ok: true, changed: false, level: 'unknown' }

  const first = await detectNodeIntegrity(nodePath, options)
  if (!first.ok) return { ...first, changed: false }
  if (isNodeIntegrityAtLeastMedium(first.level)) return { ...first, changed: false }

  const timeoutMs = options.timeoutMs ?? 8000
  const setResult = await runCommand(
    system32('icacls.exe'),
    [nodePath, '/setintegritylevel', 'Medium'],
    timeoutMs,
    options.execFileImpl ?? execFile,
    options.signal
  )
  if (!setResult.ok) {
    return {
      ok: false,
      changed: false,
      level: first.level,
      detail: `设置便携 Node Medium 完整性失败：${setResult.detail}`
    }
  }

  const second = await detectNodeIntegrity(nodePath, options)
  if (!second.ok) return { ...second, changed: true }
  if (!isNodeIntegrityAtLeastMedium(second.level)) {
    return {
      ok: false,
      changed: true,
      level: second.level,
      detail: '已设置 Medium 标签但便携 Node 仍以 Low 运行；请检查应用或父目录的完整性级别'
    }
  }
  return { ...second, changed: true }
}
