// electron/main/agents/acpInstaller.ts —— 外部 ACP CLI 应用内一键安装（固定官方包/官方脚本）
//
// 为什么单独：Qoder CN / Cline / CodeBuddy 用官方 npm 包、TRAE 与 Kimi Code 用官方安装脚本，
// 安装动作只在这里执行；agentId 必须命中固定白名单，命令/包名/脚本 URL 全部是常量，绝不把用户
// 输入拼进 shell。安装只发生在用户显式点击后，detect 永不触发网络或安装。

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { ACP_EXTERNAL_AGENTS, createFindCommand, isWorkBuddyPrivateCommandPath } from './acp'
import { defaultAcpExtraSearchDirs } from '../openClawPaths'
import { redactedMessage } from './harnesses/harnessIo'
import type { AcpInstallResultView } from './types'

export const ACP_INSTALLABLE_IDS = ['qoder', 'trae', 'cline', 'codebuddy', 'kimi'] as const

export interface AcpInstallCommandResult {
  code: number | null
  stdout: string
  stderr: string
}

export interface AcpInstallSpawnOptions {
  env: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs: number
}

export type AcpInstallSpawn = (
  command: string,
  args: string[],
  options: AcpInstallSpawnOptions
) => Promise<AcpInstallCommandResult>

export interface AcpInstallerOptions {
  dataDir: string
  nodePath: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  spawn?: AcpInstallSpawn
  commandExists?: (command: string) => boolean
  findCommand?: (command: string) => string | null
}

export interface AcpInstaller {
  install(agentId: unknown): Promise<AcpInstallResultView>
}

const INSTALL_TIMEOUT_MS = 10 * 60_000
const MAX_CAPTURE_CHARS = 64 * 1024

const NPM_PACKAGES: Record<string, string> = {
  qoder: '@qodercn-ai/qoderclicn',
  cline: 'cline',
  codebuddy: '@tencent-ai/codebuddy-code'
}

const LOGIN_GUIDANCE: Record<string, string> = {
  qoder: '请在终端运行 qoderclicn login 完成登录（若命令未找到请重开终端或把安装目录加入 PATH）',
  trae: '请在终端运行 traecli 进入 TUI 后输入 /login 完成登录（traecli login status 查状态；若命令未找到请重开终端或把安装目录加入 PATH）',
  cline: '请在终端运行 cline auth 完成模型配置（若命令未找到请重开终端或把安装目录加入 PATH）',
  codebuddy: '请在终端运行 codebuddy 并在登录界面选择中国站/国际站/企业域（若命令未找到请重开终端或把安装目录加入 PATH）',
  kimi: '请在终端运行 kimi login 完成登录（首次运行 kimi 后也可用 /login；Windows 需先安装 Git for Windows；若命令未找到请重开终端或把 ~/.kimi-code/bin 加入 PATH）'
}

const TRAE_INSTALL_PS1 = 'https://trae.cn/trae-cli/install_v2.ps1'
const TRAE_INSTALL_SH = 'https://trae.cn/trae-cli/install_v2.sh'
const KIMI_INSTALL_PS1 = 'https://code.kimi.com/kimi-code/install.ps1'
const KIMI_INSTALL_SH = 'https://code.kimi.com/kimi-code/install.sh'

/**
 * Windows 跑官方 install.ps1 的统一引导前缀（拼在 `-Command` 字符串最前）。
 *
 * 两个真机坑（Kimi/Trae 的 install.ps1 都用 Get-FileHash 做 SHA256 校验，调用形态不同：
 * Kimi 用位置参数 `Get-FileHash $f -Algorithm`，TRAE 9 处全用 `Get-FileHash -LiteralPath $f`）：
 *  1) Node/Electron spawn 出的 PS 5.1 在「非 ASCII 用户名 + 重定向环境块」时，PSModulePath
 *     里的中文用户模块目录可能乱码、Microsoft.PowerShell.Utility 不自动加载，于是
 *     Get-FileHash 抛 CommandNotFoundException（用户实测乱码同源）；精简系统/杀软篡改模块目录/
 *     模块损坏也会让该命令缺失或「Get-Command 命中但调用失败」。这里先做一次真实可调用性探测，
 *     失败才注入同名 .NET 兜底函数（同时支持 -Path 位置参数、-LiteralPath 与管道 PSPath），
 *     输出形状与 Get-FileHash 一致（.Hash）；健康机器探测成功，完全不覆盖原 cmdlet。
 *  2) PS 5.1 重定向输出默认按系统 ANSI(GBK) 编码，Node 按 UTF-8 解码导致中文错误乱码；
 *     显式把 Output/[Console] 编码钉成 UTF-8，错误详情可被正确展示与脱敏。
 *
 * 全部是固定常量，不含用户输入；各片段用真实换行拼接（spawn 以单个 argv 传 -Command，
 * 不经 shell，换行安全），保证 `[CmdletBinding()] param()` 是函数块首条语句。
 */
const WINDOWS_PS_BOOTSTRAP = [
  "$ErrorActionPreference='Stop'",
  '[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12',
  "try { [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}",
  // 根治一类真实环境问题：Node/Electron 重定向 spawn 时，PS5.1 可能把含非 ASCII（中文用户名）
  // 的 PSModulePath 按错误代码页解码成乱码，导致 System32 内置模块目录丢失、Microsoft.PowerShell.Utility
  // 不自动加载（Get-FileHash CommandNotFound 同源）。把系统内置 Modules 目录幂等补回（纯增量，健康机无害）。
  "$__umiSysModules = Join-Path $env:windir 'System32\\WindowsPowerShell\\v1.0\\Modules'",
  "if (($env:PSModulePath -split ';') -notcontains $__umiSysModules) { $env:PSModulePath = ($__umiSysModules + ';' + $env:PSModulePath) }",
  // 真实可调用性探测：建一个空文件并用全限定内置 cmdlet 算哈希；任何失败（命令缺失/模块损坏）
  // 都把标记置 false，从而注入 .NET 兜底。健康机器这一步成功，不覆盖原命令。
  '$__umiHashProbe = Join-Path $env:TEMP ("umi-hash-probe-" + [guid]::NewGuid().ToString("N"))',
  '$__umiHashOk = $false',
  'try { [System.IO.File]::WriteAllText($__umiHashProbe, ""); [void](Microsoft.PowerShell.Utility\\Get-FileHash -LiteralPath $__umiHashProbe -Algorithm SHA256 -ErrorAction Stop); $__umiHashOk = $true } catch { $__umiHashOk = $false }',
  'finally { try { Remove-Item -LiteralPath $__umiHashProbe -Force -ErrorAction SilentlyContinue } catch {} }',
  'if (-not $__umiHashOk) {',
  '  function global:Get-FileHash {',
  '    [CmdletBinding(DefaultParameterSetName="Path")]',
  "    param([Parameter(Position=0,ParameterSetName='Path',ValueFromPipeline=$true,ValueFromPipelineByPropertyName=$true)][string[]]$Path,",
  "          [Parameter(ParameterSetName='LiteralPath',ValueFromPipelineByPropertyName=$true)][Alias('PSPath')][string[]]$LiteralPath,",
  "          [string]$Algorithm='SHA256')",
  '    begin {',
  '      $algo = switch ($Algorithm.ToUpperInvariant()) {',
  "        'SHA1' { [System.Security.Cryptography.SHA1]::Create() }",
  "        'SHA256' { [System.Security.Cryptography.SHA256]::Create() }",
  "        'SHA384' { [System.Security.Cryptography.SHA384]::Create() }",
  "        'SHA512' { [System.Security.Cryptography.SHA512]::Create() }",
  '        default { throw "unsupported hash algorithm: $Algorithm" }',
  '      }',
  '    }',
  '    process {',
  '      $targets = @()',
  '      if ($LiteralPath) { $targets += $LiteralPath }',
  // 管道绑定的 PSPath 可能带 `Microsoft.PowerShell.Core\FileSystem::` 前缀，Resolve-Path -LiteralPath 能处理。
  '      if ($Path) { $targets += $Path }',
  '      foreach ($p in $targets) {',
  '        $resolved = (Resolve-Path -LiteralPath $p).ProviderPath',
  '        $fs = [System.IO.File]::OpenRead($resolved)',
  '        try { $hash = $algo.ComputeHash($fs) } finally { $fs.Dispose() }',
  "        $hex = ([System.BitConverter]::ToString($hash) -replace '-','').ToLowerInvariant()",
  '        [pscustomobject]@{ Algorithm=$Algorithm.ToUpperInvariant(); Hash=$hex; Path=$resolved }',
  '      }',
  '    }',
  '    end { $algo.Dispose() }',
  '  }',
  '}'
].join('\n')

/** 构造 Windows PowerShell 5.1 执行官方安装脚本的 `-Command`（含引导 + irm|iex） */
export function buildWindowsInstallCommand(scriptUrl: string): string {
  return `${WINDOWS_PS_BOOTSTRAP}; irm '${scriptUrl}' | iex`
}

function appendTail(current: string, chunk: string): string {
  const next = current + chunk
  return next.length > MAX_CAPTURE_CHARS ? next.slice(next.length - MAX_CAPTURE_CHARS) : next
}

export function spawnInstallCommand(
  command: string,
  args: string[],
  options: AcpInstallSpawnOptions
): Promise<AcpInstallCommandResult> {
  return new Promise((resolvePromise) => {
    const isWindows = process.platform === 'win32'
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        env: options.env,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: !isWindows
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: redactedMessage(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const finish = (result: AcpInstallCommandResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const killTree = (): Promise<void> =>
      new Promise((resolveKill) => {
        let done = false
        const finishKill = (): void => {
          if (done) return
          done = true
          clearTimeout(fallback)
          resolveKill()
        }
        const fallback = setTimeout(() => {
          try {
            child.kill()
          } catch {
            /* 进程可能已退出 */
          }
          finishKill()
        }, 5000)
        if (isWindows && options.env.ComSpec) {
          const killer = spawn(
            options.env.ComSpec,
            ['/d', '/s', '/c', `taskkill /pid ${child.pid ?? 0} /T /F`],
            { stdio: 'ignore', windowsHide: true }
          )
          killer.on('close', finishKill)
          killer.on('error', () => {
            try {
              child.kill()
            } catch {
              /* 进程可能已退出 */
            }
            finishKill()
          })
          return
        }
        try {
          if (child.pid) process.kill(-child.pid, 'SIGTERM')
          else child.kill('SIGTERM')
        } catch {
          try {
            child.kill('SIGTERM')
          } catch {
            /* 进程可能已退出 */
          }
        }
        setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* 进程组可能已退出 */
          }
        }, 2000)
        child.once('close', finishKill)
      })
    const timer = setTimeout(() => {
      timedOut = true
      const timeoutMessage = `${stderr}\n安装超时（${options.timeoutMs}ms）`
      void killTree().then(() => finish({ code: -1, stdout, stderr: timeoutMessage }))
    }, options.timeoutMs)
    child.stdout?.on('data', (chunk) => {
      stdout = appendTail(stdout, String(chunk))
    })
    child.stderr?.on('data', (chunk) => {
      stderr = appendTail(stderr, String(chunk))
    })
    child.on('error', (error) => {
      if (timedOut) return
      finish({ code: -1, stdout, stderr: redactedMessage(error) })
    })
    child.on('close', (code) => {
      if (timedOut) return
      finish({ code: typeof code === 'number' ? code : -1, stdout, stderr })
    })
  })
}

function npmCliPath(nodePath: string): string {
  const binDir = dirname(nodePath)
  const candidates = [
    join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(binDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

function npmBinDir(prefix: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? prefix : join(prefix, 'bin')
}

function npmPrefixFor(env: NodeJS.ProcessEnv, homeDir: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    return appData ? resolve(appData, 'npm') : resolve(homeDir, '.npm-global')
  }
  return resolve(homeDir, '.local')
}

function npmInstallEnv(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  nodePath: string
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'npm_config_cache') continue
    if (value !== undefined) out[key] = value
  }
  const binDir = dirname(nodePath)
  out.PATH = `${binDir}${delimiter}${env.PATH ?? ''}`
  out.npm_config_cache = join(dataDir, 'config', '.npm-cache')
  return out
}

function detectionCommands(agentId: string): string[] {
  return ACP_EXTERNAL_AGENTS.find((agent) => agent.id === agentId)?.detect ?? []
}

export function createAcpInstaller(options: AcpInstallerOptions): AcpInstaller {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? homedir()
  const dataDir = options.dataDir
  const nodePath = options.nodePath
  const spawnCommand = options.spawn ?? spawnInstallCommand
  const npmPrefix = npmPrefixFor(env, homeDir, platform)
  const traeBinDir =
    platform === 'win32'
      ? join(env.LOCALAPPDATA?.trim() || join(homeDir, 'AppData', 'Local'), 'Programs', 'TraeCLI', 'bin')
      : join(homeDir, '.local', 'bin')
  const extraDirs = [
    ...defaultAcpExtraSearchDirs(env),
    npmBinDir(npmPrefix, platform),
    traeBinDir
  ]
  const findCommand =
    options.findCommand ??
    createFindCommand({
      pathEnv: env.PATH ?? '',
      extraDirs,
      rejectPath: isWorkBuddyPrivateCommandPath
    })
  const commandExists = options.commandExists ?? ((command: string) => Boolean(findCommand(command)))

  const installedFor = (agentId: string): boolean =>
    detectionCommands(agentId).some((command) => {
      try {
        return commandExists(command)
      } catch {
        return false
      }
    })

  return {
    async install(rawAgentId: unknown): Promise<AcpInstallResultView> {
      const agentId = typeof rawAgentId === 'string' ? rawAgentId.trim() : ''
      if (!agentId || !(ACP_INSTALLABLE_IDS as readonly string[]).includes(agentId)) {
        throw new Error('该 ACP Agent 不支持应用内一键安装')
      }
      const definition = ACP_EXTERNAL_AGENTS.find((agent) => agent.id === agentId)
      const label = definition?.label ?? agentId
      if (installedFor(agentId)) {
        return {
          agentId,
          ok: true,
          installed: true,
          message: `已检测到 ${label} 命令，无需重复安装`
        }
      }

      let command: string
      let args: string[]
      let envForInstall: NodeJS.ProcessEnv
      if (agentId === 'trae') {
        if (platform === 'win32') {
          const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows'
          const candidate = join(
            systemRoot,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe'
          )
          command = existsSync(candidate) ? candidate : 'powershell.exe'
          args = [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            buildWindowsInstallCommand(TRAE_INSTALL_PS1)
          ]
        } else {
          command = 'sh'
          args = ['-c', `curl -fsSL '${TRAE_INSTALL_SH}' | sh`]
        }
        // 一键安装固定落到官方默认目录（Windows %LOCALAPPDATA%/Programs/TraeCLI/bin、非 Windows ~/.local/bin），
        // 这些目录已在 ACP 搜索/PATH 里；清掉用户 ambient 的 TRAECLI_INSTALL_DIR，避免装到 Umi 找不到的位置。
        const traeEnv: NodeJS.ProcessEnv = {}
        for (const [key, value] of Object.entries(env)) {
          const lower = key.toLowerCase()
          if (
            lower === 'traecli_install_dir' ||
            lower === 'traex_install_dir' ||
            lower === 'xdg_bin_home'
          ) {
            continue
          }
          if (value !== undefined) traeEnv[key] = value
        }
        traeEnv.TRAECLI_INSTALL_ASSUME_YES = '1'
        envForInstall = traeEnv
      } else if (agentId === 'kimi') {
        if (platform === 'win32') {
          const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows'
          const candidate = join(
            systemRoot,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe'
          )
          command = existsSync(candidate) ? candidate : 'powershell.exe'
          args = [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            buildWindowsInstallCommand(KIMI_INSTALL_PS1)
          ]
        } else {
          command = 'sh'
          args = ['-c', `curl -fsSL '${KIMI_INSTALL_SH}' | bash`]
        }
        // 官方脚本默认把独立二进制装到 ~/.kimi-code/bin 并写用户 PATH；清掉 ambient 安装目录/跳过 PATH/
        // 旧版本 pin，固定装默认目录的最新版（目录已加入 defaultAcpExtraSearchDirs）；KIMI_CODE_HOME 保留，
        // 供登录/配置沿用。
        const kimiEnv: NodeJS.ProcessEnv = {}
        for (const [key, value] of Object.entries(env)) {
          const lower = key.toLowerCase()
          if (
            lower === 'kimi_install_dir' ||
            lower === 'kimi_no_modify_path' ||
            lower === 'kimi_version'
          ) {
            continue
          }
          if (value !== undefined) kimiEnv[key] = value
        }
        envForInstall = kimiEnv
      } else {
        const packageName = NPM_PACKAGES[agentId]
        const npmCli = npmCliPath(nodePath)
        if (!existsSync(npmCli)) {
          return {
            agentId,
            ok: false,
            installed: false,
            message: `安装 ${label} 失败：便携 Node 中未找到 npm（${npmCli}），请先完成运行环境初始化`
          }
        }
        if (!existsSync(nodePath)) {
          return {
            agentId,
            ok: false,
            installed: false,
            message: `安装 ${label} 失败：未找到 Node.js 运行时（${nodePath}）`
          }
        }
        command = nodePath
        args = [
          npmCli,
          'install',
          '-g',
          packageName,
          '--prefix',
          npmPrefix,
          '--no-audit',
          '--no-fund',
          '--loglevel=error'
        ]
        envForInstall = npmInstallEnv(env, dataDir, nodePath)
      }

      const result = await spawnCommand(command, args, {
        env: envForInstall,
        cwd: dataDir,
        timeoutMs: INSTALL_TIMEOUT_MS
      })
      const installed = installedFor(agentId)
      if (installed) {
        const warn =
          result.code === 0
            ? ''
            : result.code === -1
              ? '（安装进程超时/失败，但已检测到命令）'
              : '（安装进程返回非 0，但已检测到命令）'
        return {
          agentId,
          ok: true,
          installed: true,
          message: `已安装 ${label}${warn}；${LOGIN_GUIDANCE[agentId] ?? '请按官方指引完成登录'}`
        }
      }
      if (result.code === 0) {
        const installDirHint =
          agentId === 'kimi'
            ? '默认安装目录 ~/.kimi-code/bin'
            : agentId === 'trae'
              ? platform === 'win32'
                ? '默认安装目录 %LOCALAPPDATA%/Programs/TraeCLI/bin'
                : '默认安装目录 ~/.local/bin'
              : `npm 安装前缀 ${npmPrefix}`
        return {
          agentId,
          ok: false,
          installed: false,
          message: `安装 ${label} 未检测到命令：安装进程退出码 0，但 Umi 未在 PATH/安装目录中找到 ${detectionCommands(agentId).join(' / ')}（请检查${installDirHint}、安装日志或终端 PATH）`
        }
      }
      const detail = redactedMessage(`${result.stderr ?? ''} ${result.stdout ?? ''}`.trim())
      return {
        agentId,
        ok: false,
        installed: false,
        message: `安装 ${label} 失败${detail ? `：${detail}` : `（退出码 ${result.code ?? '未知'}）`}`
      }
    }
  }
}
