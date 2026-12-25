// electron/main/openClawPaths.ts —— OpenClaw 网关/便携运行时路径与外部 ACP harness home 环境解析
//
// 为什么集中：宿主、网关子进程与外部 CLI（DSH/Kimi/Claude/Codex/Qoder CN/TRAE/Cline/CodeBuddy）
// 必须对「真实用户配置目录」保持同一口径；网关 HOME 被隔离到便携目录后，由这里统一钉住各 CLI
// 的 home 环境变量，只解析目录/文件路径，绝不包含任何密钥值。
import { existsSync, readFileSync, realpathSync } from 'fs'
import { delimiter, join, dirname, isAbsolute, resolve } from 'path'
import { homedir } from 'os'
import { resolveCodeBuddyAuthFilePath } from './agents/harnesses/codebuddyAuthPath'
import { isWorkBuddyPrivatePath } from './agents/harnesses/workBuddyPaths'
import { asRecord, stripBom } from './agents/parse'

/**
 * OpenClaw 网关鉴权 token。
 * 之前散落在 clawManager/configManager/downloadManager 三处硬编码，
 * 现统一到此处，避免出现不一致。
 */
export const GATEWAY_TOKEN = 'https://github.com/bscwdg/umi-claw'

/**
 * 统一的 OpenClaw 目录/文件路径解析。
 * 所有主进程模块都应通过这里派生路径，避免多处重复拼接
 * 'openclaw/node_modules/openclaw/dist/index.js' 之类的长字符串。
 */
export const openClawPaths = {
  /** OpenClaw 运行时安装目录（即 spawn 时的 cwd） */
  installDir: (dataDir: string) => join(dataDir, 'openclaw'),

  /** OpenClaw 核心库入口 index.js */
  clawJs: (dataDir: string) =>
    join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'dist', 'index.js'),

  /** 随包安装的绿色 Node 可执行文件（config patch / doctor 等子进程统一走它） */
  nodeBinary: (dataDir: string) => {
    const nodeDir = join(dataDir, 'runtime', 'node-' + process.platform + '-' + process.arch)
    return process.platform === 'win32'
      ? join(nodeDir, 'node.exe')
      : join(nodeDir, 'bin', 'node')
  },

  /** 内置技能所在目录 */
  builtinSkillsDir: (dataDir: string) =>
    join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'skills'),

  /** 便携式 HOME 目录（config/） */
  portableHome: (dataDir: string) => join(dataDir, 'config'),

  /** OpenClaw 配置目录（config/.openclaw/） */
  configDir: (dataDir: string) => join(dataDir, 'config', '.openclaw'),

  /** openclaw.json 完整路径 */
  openClawConfig: (dataDir: string) =>
    join(dataDir, 'config', '.openclaw', 'openclaw.json'),

  /** 已安装 OpenClaw 核心包清单（读取当前 CLI/网关版本用） */
  openClawPackageJson: (dataDir: string) =>
    join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'package.json'),

  /**
   * 插件在 OpenClaw 状态目录下的私有数据目录（config/.openclaw/<pluginId>/）。
   * 插件用 `resolveStateDir()/openclaw-weixin` 这类路径存登录态，而 resolveStateDir()
   * 取 HOME/.openclaw —— 网关的 HOME 被设为 config/，因此落点就在这里。
   */
  pluginStateDir: (dataDir: string, pluginId: string) =>
    join(dataDir, 'config', '.openclaw', pluginId),

  /** 便携式技能目录（config/.openclaw/skills/） */
  portableSkillsDir: (dataDir: string) =>
    join(dataDir, 'config', '.openclaw', 'skills'),

  /** 技能版本 manifest（config/.openclaw/skill-manifest.json），云端同步/更新时记录已装版本 */
  skillManifest: (dataDir: string) =>
    join(dataDir, 'config', '.openclaw', 'skill-manifest.json'),

  /** OpenClaw 数据目录（data/） */
  openClawData: (dataDir: string) => join(dataDir, 'data'),

  /** Obsidian 集成数据目录（向量库 + 状态文件） */
  obsidianDir: (dataDir: string) => join(dataDir, 'config', '.openclaw', 'obsidian'),

  /** Obsidian 向量库文件 */
  obsidianDb: (dataDir: string) => join(dataDir, 'config', '.openclaw', 'obsidian', 'index.db')
}

/** 把 Windows 反斜杠统一成正斜杠，兼容 OpenClaw / Node 内部处理 */
export const toPosix = (p: string) => p.replace(/\\/g, '/')

function sameFsPath(left: string, right: string): boolean {
  try {
    if (!isAbsolute(left) || !isAbsolute(right)) return false
    const a = resolve(left)
    const b = resolve(right)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return false
  }
}

/**
 * acpx 加载用户 Claude settings 的门禁：必须同时满足
 * 1) agents.claude 指向 Umi 生成的守卫 launcher（而不是内置/自定义命令）；
 * 2) launcher 文件仍带 Umi 守卫标记（含 session/set_mode 与 default 模式锁定）。
 * 这样 ACPX_CLAUDE_INCLUDE_USER_SETTINGS 只作用于 Umi 已接管审批模式的 Claude 会话，
 * 未初始化或用户自定义 Claude 不会因本 env 注入用户 settings 的 env/allow/hooks 等。
 * adapter 自身对 user permissions.defaultMode 的继承是既有行为，不由本门禁改变。
 */
function isUmiClaudeGuardLauncherConfigured(dataDir: string, nodePath: string): boolean {
  try {
    const root = asRecord(
      JSON.parse(stripBom(readFileSync(openClawPaths.openClawConfig(dataDir), 'utf8')))
    )
    const entries = asRecord(asRecord(root?.plugins)?.entries)
    const acpx = asRecord(entries?.acpx)
    const config = asRecord(acpx?.config)
    const agents = asRecord(config?.agents)
    const claude = asRecord(agents?.claude)
    const command = typeof claude?.command === 'string' ? claude.command : ''
    const rawArgs = claude?.args
    const launcherPath = join(
      dataDir,
      'config',
      'acp-harnesses',
      'claude-agent-acp-umi-launcher.mjs'
    )
    if (!command || !Array.isArray(rawArgs) || rawArgs.length !== 1 || typeof rawArgs[0] !== 'string') {
      return false
    }
    if (!sameFsPath(command, nodePath) || !sameFsPath(rawArgs[0], launcherPath)) return false
    const launcherText = readFileSync(launcherPath, 'utf8')
    return (
      launcherText.startsWith('// umi-claude-launcher-') &&
      launcherText.includes('session/set_mode') &&
      launcherText.includes("modeId: 'default'")
    )
  } catch {
    return false
  }
}

/**
 * 构建 OpenClaw 子进程共享的基础环境变量。
 *
 * 收敛此前散落在 index.ts / clawManager.ts / channelManager.ts 三处的重复拼装，
 * 统一 HOME/USERPROFILE/OPENCLAW_CONFIG_DIR/OPENCLAW_DATA_DIR/DSH_HOME、PATH 隔离（绿色 Node 顶到最前）
 * 以及 NODE_ENV。调用方可在此基础上 spread 自己的特有变量（如 PORT、GATEWAY_MODE 等）。
 *
 * npm_config_cache 也在这里统一落到 `<dataDir>/config/.npm-cache`：OpenClaw 子进程
 * 在插件缺失时会自己拉起 npm，不能让它写宿主机用户级缓存（可能只读，实测 EPERM）。
 *
 * @param dataDir  数据目录（configManager.getDataDir()）
 * @param nodePath 绿色 node 可执行文件绝对路径（用于把其 bin 目录顶到 PATH 最前）
 * @param extra    额外覆盖的环境变量
 */
export function buildOpenClawEnv(
  dataDir: string,
  nodePath: string,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const configDir = toPosix(openClawPaths.configDir(dataDir))
  const portableHome = toPosix(openClawPaths.portableHome(dataDir))
  const openClawData = toPosix(openClawPaths.openClawData(dataDir))

  const nodeBinDir = dirname(nodePath)
  const pathDelimiter = delimiter
  // 常见 CLI 安装目录（npm 全局目录、TraeCLI bin）补到 PATH 尾部（仅磁盘存在且不在原 PATH 时追加，
  // 保持便携 Node 仍在最前）：Electron 快捷方式启动时主进程 PATH 可能未刷新新装目录。
  const existingPathKeys = new Set(
    String(process.env.PATH || '')
      .split(pathDelimiter)
      .map((entry) => (process.platform === 'win32' ? entry.trim().toLowerCase() : entry.trim()))
      .filter(Boolean)
  )
  const appendedExtraDirs: string[] = []
  for (const dir of defaultAcpExtraSearchDirs(process.env)) {
    try {
      if (!existsSync(dir)) continue
    } catch {
      continue
    }
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (existingPathKeys.has(key)) continue
    existingPathKeys.add(key)
    appendedExtraDirs.push(dir)
  }
  const isolatedPath = [nodeBinDir, process.env.PATH || '', ...appendedExtraDirs]
    .filter(Boolean)
    .join(pathDelimiter)
  const acpHomeEnv = resolveAcpHarnessHomeEnv({ dataDir })

  // npm 子进程统一用便携目录里的缓存（与 downloadManager.buildNpmRuntimeEnv 同口径）。
  // 从低权限/沙箱/管理员环境继承来的用户级 %LOCALAPPDATA%\npm-cache 可能不可写：
  // OpenClaw 在插件缺失时会自己拉起 npm（`channels login` 的兜底安装、`plugins install`），
  // 写用户级 cache 直接 EPERM → npm view 超时 → 渠道插件装不上（实测见 runtime-debug.log）。
  // Windows 环境变量不区分大小写，必须清掉旧 cache 的所有大小写变体，否则 npm 可能
  // 优先采用继承来的 NPM_CONFIG_CACHE。
  const baseEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === 'npm_config_cache') continue
    // 宿主 ambient 的 CODEBUDDY_AUTH_FILE_PATH 可能指向 WorkBuddy 私有凭据；绝不原样带进网关，
    // 只允许下面 acpHomeEnv 解析出的合法凭据路径（找不到就不注入）。
    if (key.toLowerCase() === 'codebuddy_auth_file_path') continue
    // 权限/配置选择类 ambient 环境变量不进入网关 env，避免绕过 harness 的 default 审批约束；
    // ACPX_CLAUDE_INCLUDE_USER_SETTINGS 只能由下方“已配置 Umi Claude 守卫 launcher”的条件重新开启。
    const lowerKey = key.toLowerCase()
    if (
      lowerKey === 'qodercn_permission_mode' ||
      lowerKey === 'qoder_permission_mode' ||
      lowerKey === 'trae_profile' ||
      lowerKey === 'traecli_profile' ||
      lowerKey === 'traex_profile' ||
      lowerKey === 'acpx_claude_include_user_settings'
    ) {
      continue
    }
    if (value !== undefined) baseEnv[key] = value
  }

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: isolatedPath,
    HOME: portableHome,
    USERPROFILE: portableHome,
    // 网关 HOME 被隔离到 dataDir/config；但外部 dsh CLI 登录态/配置在用户真实 home。
    // acpx 拉起的 dsh 继承网关 env，这里显式钉住 DSH_HOME，保证与宿主 harness 检测
    // 读的是同一份 ~/.dsh（否则两边分别看 config/.dsh 与真实 home，状态永远对不上）。
    // CODEX_HOME/CLAUDE_CONFIG_DIR/QODER*/TRAE_HOME 同理：由 resolveAcpHarnessHomeEnv 钉到用户真实目录，
    // 其中 CODEX_HOME 指向源配置根供 OpenClaw prepareIsolatedCodexHome 复制配置，Codex wrapper 子进程会自行覆盖隔离。
    ...acpHomeEnv,
    // acpx 的 Claude ACP 运行时默认只加载 project/local 设置，不加载用户 ~/.claude/settings.json；
    // Umi 的 Claude 登录和模型配置就在用户 settings 的 env 里。不开启时，OpenClaw 聊天的
    // sessions_spawn(runtime=acp, agentId=claude) 会报 Authentication required。
    // 只在 acpx.claude 已指向 Umi 守卫 launcher 且 launcher 文件确实是 Umi 生成时才开启，
    // 避免未初始化/自定义 Claude 路径（没有 launcher 的 default 审批锁定）继承用户 settings。
    OPENCLAW_CONFIG_DIR: configDir,
    OPENCLAW_DATA_DIR: openClawData,
    npm_config_cache: toPosix(join(dataDir, 'config', '.npm-cache')),
    NODE_ENV: 'production',
    ...extra
  }
  // extra 也不能绕过门禁：先统一清掉（含大小写变体），再只在守卫通过时写入。
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'acpx_claude_include_user_settings') delete env[key]
  }
  if (isUmiClaudeGuardLauncherConfigured(dataDir, nodePath)) {
    env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = '1'
  }
  return env
}

/**
 * 解析网关/DSH 共用的 DSH_HOME：展开 `~`、相对路径以 dataDir 为基准、统一绝对路径。
 * 网关 HOME 被隔离到 dataDir/config，不规范化会让 acpx 拉起的 dsh 与宿主 harness 看两份配置。
 */
export function resolveDshHome(
  dataDir: string,
  envValue: string | undefined = process.env.DSH_HOME
): string {
  const raw = (envValue ?? '').trim()
  const expanded = raw
    ? raw === '~'
      ? homedir()
      : raw.startsWith('~/') || raw.startsWith('~\\')
        ? join(homedir(), raw.slice(2))
        : raw
    : join(homedir(), '.dsh')
  return resolve(dataDir, expanded)
}

/** 常见 ACP CLI 额外安装/查找目录（从给定 env 派生，不直接修改 PATH） */
export function defaultAcpExtraSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = []
  const appData = env.APPDATA?.trim()
  if (appData) dirs.push(join(appData, 'npm'))
  const localAppData = env.LOCALAPPDATA?.trim()
  if (localAppData) dirs.push(join(localAppData, 'Programs', 'TraeCLI', 'bin'))
  // Kimi Code CLI 官方安装脚本（install.ps1/install.sh）默认安装到 ~/.kimi-code/bin 并写用户 PATH；
  // 已运行的 Umi 进程 PATH 不会刷新，这里补进搜索目录，安装后无需重启即可检测并运行 kimi。
  const userHome =
    process.platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim()
  if (userHome) dirs.push(join(userHome, '.kimi-code', 'bin'))
  // 非 Windows：应用内一键安装的 npm 前缀是 ~/.local，TRAE 官方脚本也装到 ~/.local/bin
  if (process.platform !== 'win32') {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim()
    if (home) dirs.push(join(home, '.local', 'bin'))
  }
  return dirs
}

function normalizeHomePathForCompare(value: string, platform: NodeJS.Platform): string {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

/** 已存在的目录先解真实路径（防 junction/符号链接别名让两配置根串到同一物理目录），不存在再回退原路径 */
function canonicalDirForCompare(value: string): string {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

function resolveHomeDirValue(
  raw: string | undefined,
  dataDir: string,
  homeDir: string,
  defaultSubdir: string
): string {
  const value = (raw ?? '').trim()
  const expanded = value
    ? value === '~'
      ? homeDir
      : value.startsWith('~/') || value.startsWith('~\\')
        ? join(homeDir, value.slice(2))
        : value
    : join(homeDir, defaultSubdir)
  return resolve(dataDir, expanded)
}

function findQoderConflictText(
  env: Record<string, string>,
  homeDir: string,
  platform: NodeJS.Platform
): string | null {
  const qGlobal = env.QODER_CONFIG_DIR ?? ''
  const qCn = env.QODERCN_CONFIG_DIR ?? ''
  if (!qGlobal || !qCn) return 'Qoder 国际版/国内版配置目录缺失'
  const norm = (v: string) => normalizeHomePathForCompare(canonicalDirForCompare(v), platform)
  const globalDefault = norm(resolve(homeDir, '.qoder'))
  const cnDefault = norm(resolve(homeDir, '.qoder-cn'))
  if (norm(qGlobal) === norm(qCn)) {
    return 'Qoder 国际版与国内版配置目录指向同一目录（凭据互不兼容，禁止共用）'
  }
  if (norm(qCn) === globalDefault) {
    return 'Qoder 国内版（qoderclicn）配置目录指向了国际版 ~/.qoder（读到国际版凭据可能被清），已回退 ~/.qoder-cn'
  }
  if (norm(qGlobal) === cnDefault) {
    return 'Qoder 国际版配置目录指向了国内版 ~/.qoder-cn（凭据可能互清），已回退各自默认目录'
  }
  return null
}

/**
 * 检查 Qoder 国际版（QODER_CONFIG_DIR）与国内版（QODERCN_CONFIG_DIR）目录是否串根/同根。
 * 红线：Qoder CN 二进制若读到国际版凭据目录可能清空凭据，两个变量必须各自独立且互不指向对方默认根。
 */
export function inspectQoderHomeConflict(
  env: Record<string, string>,
  homeDir: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  return findQoderConflictText(env, homeDir, platform)
}

/**
 * 解析网关侧各外部 ACP harness 的真实 home 环境变量（HOME/USERPROFILE 被隔离到便携目录后仍读用户配置）。
 * 只解析目录/凭据文件路径，绝不包含任何密钥/token 值；检测到 Qoder 两版目录冲突时强制回退各自安全默认。
 */
export function resolveAcpHarnessHomeEnv(options: {
  dataDir: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): Record<string, string> {
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const result: Record<string, string> = {
    DSH_HOME: resolveHomeDirValue(env.DSH_HOME, options.dataDir, homeDir, '.dsh'),
    CODEX_HOME: resolveHomeDirValue(env.CODEX_HOME, options.dataDir, homeDir, '.codex'),
    CLAUDE_CONFIG_DIR: resolveHomeDirValue(env.CLAUDE_CONFIG_DIR, options.dataDir, homeDir, '.claude'),
    QODER_CONFIG_DIR: resolveHomeDirValue(env.QODER_CONFIG_DIR, options.dataDir, homeDir, '.qoder'),
    QODERCN_CONFIG_DIR: resolveHomeDirValue(env.QODERCN_CONFIG_DIR, options.dataDir, homeDir, '.qoder-cn'),
    TRAE_HOME: resolveHomeDirValue(env.TRAE_HOME, options.dataDir, homeDir, '.trae'),
    // Kimi Code 2.x 读 KIMI_CODE_HOME（默认 ~/.kimi-code）；KIMI_SHARE_DIR/~/.kimi 是旧 kimi-cli 数据目录，
    // 在 2.x 作为迁移来源。两者都钉到真实用户目录，避免网关隔离 HOME 后旧 CLI/迁移找不到真实数据。
    KIMI_CODE_HOME: resolveHomeDirValue(env.KIMI_CODE_HOME, options.dataDir, homeDir, '.kimi-code'),
    KIMI_SHARE_DIR: resolveHomeDirValue(env.KIMI_SHARE_DIR, options.dataDir, homeDir, '.kimi')
  }
  if (findQoderConflictText(result, homeDir, platform)) {
    result.QODER_CONFIG_DIR = resolve(homeDir, '.qoder')
    result.QODERCN_CONFIG_DIR = resolve(homeDir, '.qoder-cn')
  }
  // TRAE CLI 的两个目录：共享根 TRAE_HOME 与私有运行目录 TRAECLI_HOME（默认 <TRAE_HOME>/cli）。
  // CLI 的登录凭据在 <TRAECLI_HOME>/auth.json；只钉 TRAE_HOME 而让 TRAECLI_HOME 继承宿主 env
  // 会让网关与宿主 harness 看两份登录态。
  result.TRAECLI_HOME = env.TRAECLI_HOME?.trim()
    ? resolveHomeDirValue(env.TRAECLI_HOME, options.dataDir, homeDir, '.trae/cli')
    : resolve(result.TRAE_HOME, 'cli')
  // Cline CLI 的 CLINE_DIR / CLINE_DATA_DIR：默认 ~/.cline/data，网关 HOME 隔离后必须显式钉住。
  result.CLINE_DIR = resolveHomeDirValue(env.CLINE_DIR, options.dataDir, homeDir, '.cline')
  result.CLINE_DATA_DIR = env.CLINE_DATA_DIR?.trim()
    ? resolveHomeDirValue(env.CLINE_DATA_DIR, options.dataDir, homeDir, '.cline/data')
    : resolve(result.CLINE_DIR, 'data')
  // CodeBuddy Code 的配置根是 ~/.codebuddy；登录凭据在平台 sharedData 的 CodeBuddyExtension/auth/*.info，
  // 网关 USERPROFILE 被隔离，因此把真实凭据文件经 CODEBUDDY_AUTH_FILE_PATH 指给子进程（只给路径，不读值）。
  const codebuddyConfigDir = resolveHomeDirValue(
    env.CODEBUDDY_CONFIG_DIR,
    options.dataDir,
    homeDir,
    '.codebuddy'
  )
  result.CODEBUDDY_CONFIG_DIR = isWorkBuddyPrivatePath(codebuddyConfigDir)
    ? resolve(homeDir, '.codebuddy')
    : codebuddyConfigDir
  const codebuddyAuthFile = resolveCodeBuddyAuthFilePath({ env, homeDir, platform })
  if (codebuddyAuthFile) result.CODEBUDDY_AUTH_FILE_PATH = codebuddyAuthFile
  return result
}
