import { EventEmitter } from 'events'
import { join, dirname, delimiter as pathDelimiter } from 'path'
import { existsSync, mkdirSync, createWriteStream, rmSync, writeFileSync, readFileSync, readdirSync, statSync, copyFileSync, renameSync, appendFileSync, cpSync, symlinkSync, realpathSync } from 'fs'
import { exec, execFile } from 'child_process'
import { promisify } from 'util'
import { createHash } from 'crypto'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { ConfigManager } from './configManager'
import { SkillSyncService } from './skillSyncService'
import { GATEWAY_TOKEN, openClawPaths } from './openClawPaths'
import { applyWebhookMigrationMarker, findLegacyWebhookChannels } from './openclawWebhookMarker'
import { subprocessRegistry } from './subprocessRegistry'
import { ensureNodeRuntimeIntegrity } from './services/runtimeIntegrity'
import {
  getChannelPluginPresence,
  isChannelPluginInstalled,
  listManagedProjectDirs,
  npmPluginSpec,
  pluginInstallLockKey,
  resolveManagedPluginDir,
  withPluginInstallLock
} from './claw/channelPlugins'
import { ensureOpenClawJunctionPatch } from './claw/openclawJunctionPatch'
import type { ChannelPluginPresence } from '../../src/types/channels'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)

/**
 * npm 子进程统一使用应用自己的缓存目录。
 *
 * 不能只继承 process.env：从低权限/沙箱环境启动时，用户级
 * %LOCALAPPDATA%\npm-cache 可能只读，npm 查版本会以 EPERM 失败。
 */
export function buildNpmRuntimeEnv(input: {
  dataDir: string
  nodeBinDir: string
  baseEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const baseEnv = input.baseEnv ?? process.env
  const out: NodeJS.ProcessEnv = {}
  let inheritedPath = ''
  for (const [key, value] of Object.entries(baseEnv)) {
    const lower = key.toLowerCase()
    if (lower === 'path') {
      if (!inheritedPath && value) inheritedPath = value
      continue
    }
    // Windows 环境变量大小写不敏感；必须清掉旧 cache 的所有大小写变体，
    // 否则 npm 可能优先采用用户级 NPM_CONFIG_CACHE。
    if (lower === 'npm_config_cache') continue
    out[key] = value
  }
  out.PATH = `${input.nodeBinDir}${pathDelimiter}${inheritedPath}`
  out.npm_config_cache = join(input.dataDir, 'config', '.npm-cache')
  return out
}

export interface DownloadProgress {
  stage: string
  step: string
  percent: number
  speed?: string
  downloaded?: number
  total?: number
  done: boolean
  error?: string
}

export interface EnvInfo {
  nodeInstalled: boolean
  nodeVersion?: string
  openClawInstalled: boolean
  openClawVersion?: string
  /**
   * 基础渠道插件是否就绪（保留旧语义：只看微信受管插件）。
   * Setup 的「环境已就绪」闸门依赖它，不能因为某个按需渠道缺失就把环境判成未初始化。
   */
  channelsInstalled: boolean
  /** 全部渠道插件安装态；按需渠道（飞书/企微/Slack 等）缺了只影响展示，不影响闸门 */
  channelPlugins?: ChannelPluginPresence[]
  dataDir: string
  diskFree?: number
}

const MIRRORS = {
  nodeBase: [
    'https://npmmirror.com/mirrors/node',
    'https://nodejs.org/dist'
  ],
  npm: 'https://registry.npmmirror.com'
}

const OFFICIAL_REGISTRY = { name: '官方源', url: 'https://registry.npmjs.org/' };

const DOMESTIC_MIRRORS = [
  { name: '淘宝/阿里云镜像源', url: 'https://registry.npmmirror.com/' },
  { name: '腾讯云镜像源', url: 'https://mirrors.cloud.tencent.com/' },
  { name: '华为云镜像源', url: 'https://mirrors.huaweicloud.com/repository/npm/' },
];


const clawVersion = {
  name: "openclaw-runtime",
  version: "1.0.0",
  dependencies: {
    openclaw: "latest",
    "@slack/web-api": "latest",
    "@slack/bolt": "latest",
    "@larksuiteoapi/node-sdk": "latest",
    "@tencent-weixin/openclaw-weixin": "latest",
  },
}

// OpenClaw 当前的 Node 引擎要求（取自 openclaw@latest 的 engines.node）。
// 2026.10.6 起为 >=24.22.1 <25 || >=26.12.1；OpenClaw 安装前会执行 preinstall
// 引擎检查，不满足直接退出码 1，且换镜像源重试毫无意义（确定性失败）。
// 上游再次抬高门槛时改这里即可 —— 安装失败时的错误兜底还会再解析一次。
export const OPENCLAW_NODE_RANGE = '>=24.22.1 <25 || >=26.12.1'

// 新装环境内置的默认 Node 版本（最新 LTS，同时作为离线兜底）：必须满足上面的引擎要求。
// 必须与 src/views/Setup.vue 的 isNodeCompatible 保持一致。
export const NODE_VERSION = 'v26.15.1'

// OpenClaw 微信渠道插件的 npm 包名，也是 openclaw plugins install 的目标 spec。
const WEIXIN_PLUGIN_PACKAGE = '@tencent-weixin/openclaw-weixin'
// QQ 机器人官方插件（腾讯 connect 团队维护）；同样通过 openclaw plugins install 装入受管目录。
const QQBOT_PLUGIN_PACKAGE = '@tencent-connect/openclaw-qqbot'

/**
 * OpenClaw 更新前的回滚快照描述：live 为当前路径，backup 为同卷改名后的快照路径。
 * 同卷 rename 瞬时完成、不复制不额外占空间，更新成功删快照，失败改回来即完成回滚。
 */
interface OpenClawUpdateSnapshot {
  coreModules: string
  coreModulesBackup: string
  lockFile: string
  lockFileBackup: string
  managedRoot: string
  managedRootBackup: string
  hasCoreModules: boolean
  hasLockFile: boolean
  hasManagedRoot: boolean
}

/**
 * 复刻 OpenClaw 内部 `safePathSegmentHashed`，用于计算受管 npm 插件目录名。
 * 逻辑必须与 OpenClaw 保持一致，否则算出的目录名对不上会导致检测失效。
 */
function safePathSegmentHashed(input: string): string {
  const trimmed = input.trim()
  const base = trimmed
    .replace(/[\\/]/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
  const normalized = base.length > 0 ? base : 'skill'
  const safe = normalized === '.' || normalized === '..' ? 'skill' : normalized
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 10)
  if (safe !== trimmed) return `${safe.length > 50 ? safe.slice(0, 50) : safe}-${hash}`
  if (safe.length > 60) return `${safe.slice(0, 50)}-${hash}`
  return safe
}

/**
 * 语义化版本号比较：a > b 返回 1，a < b 返回 -1，相等返回 0。
 * 忽略预发布标签，仅比较主版本段的数字部分。
 */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v.replace(/^v/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0
    const nb = pb[i] ?? 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

function safeMove(src: string, dest: string) {
  try {
    if (existsSync(dest)) {
      rmSync(dest, { recursive: true, force: true })
    }
    renameSync(src, dest)
  } catch (err) {
    console.warn('rename failed, fallback to copy:', err)
    copyDir(src, dest)
    rmSync(src, { recursive: true, force: true })
  }
}

function copyDir(src: string, dest: string) {
  if (!existsSync(dest)) {
    mkdirSync(dest, { recursive: true })
  }
  for (const file of readdirSync(src)) {
    const s = join(src, file)
    const d = join(dest, file)
    if (statSync(s).isDirectory()) {
      copyDir(s, d)
    } else {
      copyFileSync(s, d)
    }
  }
}

/** 归一化版本号：允许用户输入 26.15.1，统一补成 v26.15.1 */
function normalizeNodeVersion(input: string): string {
  const t = input.trim()
  return /^\d+\.\d+\.\d+/.test(t) ? `v${t}` : t
}

/** 解析版本号为 [major, minor, patch]，缺失段补 0；无法解析返回 null。 */
function parseVersionParts(version: string): number[] | null {
  const m = version.trim().replace(/^v/, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  if (!m) return null
  return [
    parseInt(m[1], 10),
    m[2] === undefined ? 0 : parseInt(m[2], 10),
    m[3] === undefined ? 0 : parseInt(m[3], 10)
  ]
}

function compareVersionParts(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return 1
    if ((a[i] ?? 0) < (b[i] ?? 0)) return -1
  }
  return 0
}

function testComparator(v: number[], op: string, target: number[]): boolean {
  const c = compareVersionParts(v, target)
  switch (op) {
    case '>=':
      return c >= 0
    case '>':
      return c > 0
    case '<=':
      return c <= 0
    case '<':
      return c < 0
    default:
      return c === 0
  }
}

/**
 * 判断版本是否满足引擎区间（npm semver 的子集，够用即可）。
 *
 * 支持：`||` 或、空格连接的 AND、`>= > <= < = ^ ~`，以及 `24` / `24.22` / `24.x`
 * 这类不完整版本。例：'>=24.22.1 <25 || >=26.12.1'。
 * 预发布标签忽略，只比 major.minor.patch。
 */
export function satisfiesNodeRange(version: string, range: string): boolean {
  const v = parseVersionParts(version)
  if (!v) return false
  return range.split('||').some((alt) => {
    const tokens = alt.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return true
    return tokens.every((token) => {
      const m = token.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/)
      if (!m) return false
      const op = m[1] ?? ''
      const raw = m[2].trim().replace(/^v/, '')
      const nums = parseVersionParts(raw)
      if (!nums) return false
      const given = raw.split('.').filter((p) => /^\d+$/.test(p)).length
      const lo = [...nums]

      if (op === '^' || op === '~') {
        const upper = [...lo]
        const bump = op === '^' ? 0 : 1
        upper[bump] += 1
        for (let i = bump + 1; i < 3; i++) upper[i] = 0
        return testComparator(v, '>=', lo) && testComparator(v, '<', upper)
      }
      if (op === '>' || op === '<' || op === '>=' || op === '<=') {
        return testComparator(v, op, lo)
      }
      // 无运算符或 '='：完整版本比相等；不完整版本按该前缀的整段区间处理
      if (given >= 3) return testComparator(v, '=', lo)
      if (given === 0) return true
      for (let i = given; i < 3; i++) lo[i] = 0
      const upper = [...lo]
      upper[given - 1] += 1
      for (let i = given; i < 3; i++) upper[i] = 0
      return testComparator(v, '>=', lo) && testComparator(v, '<', upper)
    })
  })
}

/** 便携 Node 是否满足 OpenClaw 当前的引擎要求。 */
export function satisfiesOpenClawNodeRange(version: string): boolean {
  return satisfiesNodeRange(version, OPENCLAW_NODE_RANGE)
}

/**
 * 从 Node 版本索引里挑默认安装版本：
 * 先在满足 OpenClaw 引擎要求的版本里选最新 LTS；如果该区间没有 LTS，才退回最新的兼容版本。
 */
export function pickPreferredNodeVersion(releases: unknown, range: string): string | null {
  const compatible: Array<{ version: string; lts: boolean }> = []
  for (const item of Array.isArray(releases) ? releases : []) {
    if (!item || typeof item !== 'object') continue
    const record = item as { version?: unknown; lts?: unknown }
    if (typeof record.version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(record.version)) continue
    if (!satisfiesNodeRange(record.version, range)) continue
    compatible.push({
      version: record.version,
      lts: typeof record.lts === 'string' && record.lts.length > 0
    })
  }
  if (compatible.length === 0) return null
  const lts = compatible.filter((item) => item.lts)
  const pool = lts.length > 0 ? lts : compatible
  pool.sort((a, b) => compareVersions(b.version, a.version))
  return pool[0].version
}

/**
 * 从 OpenClaw preinstall 的报错里取出要求的 Node 区间：
 * `[openclaw] error: this OpenClaw release requires Node >=24.22.1 <25 || >=26.12.1.`
 */
export function parseRequiredNodeRange(text: string): string | null {
  const m = text.match(/this OpenClaw release requires Node\s+([^\r\n]+)/i)
  if (!m) return null
  const range = m[1].trim().replace(/[.。]+$/, '')
  return /\d/.test(range) ? range : null
}

/**
 * OpenClaw 安装脚本因 Node 引擎不满足而失败。
 * 这是确定性失败，与镜像源无关；携带要求的区间供上层自动升级运行时后重试。
 */
class OpenClawEngineMismatchError extends Error {
  readonly requiredRange: string
  constructor(requiredRange: string) {
    super(`OpenClaw 需要 Node ${requiredRange}，当前便携运行时版本不满足`)
    this.name = 'OpenClawEngineMismatchError'
    this.requiredRange = requiredRange
  }
}

function getNodeDownloadUrl(useMirror: boolean, version: string = NODE_VERSION): string {
  const platform = process.platform
  const arch = process.arch
  const base = useMirror ? MIRRORS.nodeBase[0] : MIRRORS.nodeBase[1]

  if (platform === 'win32') {
    return `${base}/${version}/node-${version}-win-${arch === 'arm64' ? 'arm64' : 'x64'}.zip`
  } else if (platform === 'darwin') {
    return `${base}/${version}/node-${version}-darwin-${arch}.tar.gz`
  } else {
    return `${base}/${version}/node-${version}-linux-${arch === 'arm64' ? 'arm64' : 'x64'}.tar.xz`
  }
}

export class DownloadManager extends EventEmitter {
  private configManager: ConfigManager
  private abortController: AbortController | null = null

  constructor(configManager: ConfigManager) {
    super()
    this.configManager = configManager
  }

  // 🟢 专门增加的方法：强行把调试日志写入磁盘，解决 console.log 看不到的问题
  private _writeDebugLog(message: string): void {
    try {
      const dataDir = this.configManager.getDataDir();
      const logDir = join(dataDir, 'logs');
      if (!existsSync(logDir)) {
        mkdirSync(logDir, { recursive: true });
      }
      const logFile = join(logDir, 'runtime-debug.log');
      const timeStr = new Date().toISOString();
      appendFileSync(logFile, `[${timeStr}] ${message}\n`, 'utf-8');
    } catch (e) {
      // 保底防止写日志本身挂掉
    }
  }

  async checkEnvironment(): Promise<EnvInfo> {
    const dataDir = this.configManager.getDataDir()
    const nodePath = this.configManager.getNodePath()
    const clawPath = join(dataDir, 'openclaw', 'node_modules', '.bin', 'openclaw')
    // OpenClaw 只识别它自己受管的插件目录（.openclaw/npm/projects/<hash>/node_modules/...）；
    // 仅装进 openclaw/node_modules 的副本不会被 channels 命令识别，因此以受管目录为准。
    // 判定统一走渠道插件注册表：要求包内 package.json 完整（空目录/残缺包不算已安装）。
    const configDir = openClawPaths.configDir(dataDir)
    const weixinPluginPath = this._getWeixinManagedPluginDir()
    const channelPlugins = getChannelPluginPresence(configDir)

    this._writeDebugLog(`[CheckEnv] nodePath: ${nodePath}, exist: ${existsSync(nodePath)}`);
    this._writeDebugLog(`[CheckEnv] clawPath: ${clawPath}, exist: ${existsSync(clawPath)}`);
    this._writeDebugLog(`[CheckEnv] weixinPluginPath: ${weixinPluginPath}, exist: ${existsSync(weixinPluginPath)}`);
    this._writeDebugLog(
      `[CheckEnv] channelPlugins: ${channelPlugins
        .map((p) => `${p.key}=${p.installed ? 'yes' : 'no'}`)
        .join(', ')}`
    );

    const info: EnvInfo = {
      nodeInstalled: existsSync(nodePath),
      openClawInstalled: existsSync(clawPath),
      // 保留旧语义：基础环境闸门只看微信（初始化流程保证它存在）。
      // 其它渠道缺失只体现在 channelPlugins，避免把「飞书没装」误判成环境未初始化。
      channelsInstalled: isChannelPluginInstalled(configDir, 'weixin'),
      channelPlugins,
      dataDir
    }

    if (info.nodeInstalled) {
      try {
        const { stdout } = await execAsync(`"${nodePath}" --version`)
        info.nodeVersion = stdout.trim()
      } catch (e: any) {
        this._writeDebugLog(`[CheckEnv Error] 获取 Node 版本失败: ${e.message}`);
      }
    }

    if (info.openClawInstalled) {
      try {
        const pkgPath = join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'package.json')
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
          info.openClawVersion = pkg.version
        }
      } catch { }
    }

    return info
  }

  async getEnvInfo(): Promise<EnvInfo> {
    return this.checkEnvironment()
  }

  /**
   * 解析受管微信插件所在的包目录：OpenClaw 2026.12.18 可能装进
   * `<hash>__openclaw-generation__g-...` 项目目录，优先返回实际存在的目标包目录供
   * `checkEnvironment` 环境诊断展示；未装完整包时回退 `<safePathSegmentHashed(pkg)>`
   * 传统哈希路径。安装前清理与安装后验收分别走 listManagedProjectDirs 和 isChannelPluginInstalled。
   */
  private _getWeixinManagedPluginDir(): string {
    const openClawConfigDir = openClawPaths.configDir(this.configManager.getDataDir())
    return resolveManagedPluginDir(
      openClawConfigDir,
      'weixin',
      safePathSegmentHashed(WEIXIN_PLUGIN_PACKAGE)
    )
  }

  /**
   * 通过 OpenClaw 自身的 `plugins install` 把微信渠道插件装进受管目录，
   * 这样 `channels login` 才会识别为“已安装”。
   * 仅把插件安装进 openclaw/node_modules 是不够的。
   */
  private async _installWeixinChannelPlugin(useMirror: boolean, force = false): Promise<boolean> {
    const dataDir = this.configManager.getDataDir()
    return withPluginInstallLock(pluginInstallLockKey(dataDir, WEIXIN_PLUGIN_PACKAGE), () =>
      this._installWeixinChannelPluginUnlocked(useMirror, force)
    )
  }

  private async _installWeixinChannelPluginUnlocked(useMirror: boolean, force = false): Promise<boolean> {
    const dataDir = this.configManager.getDataDir()
    const nodePath = this.configManager.getNodePath()
    const clawJsPath = openClawPaths.clawJs(dataDir)

    if (!existsSync(nodePath) || !existsSync(clawJsPath)) {
      this._writeDebugLog('[InstallWeixinPlugin] Node 或 OpenClaw 尚未就绪，跳过受管插件安装')
      return false
    }

    const openClawConfigDir = openClawPaths.configDir(dataDir)
    const managedProjects = listManagedProjectDirs(openClawConfigDir, 'weixin')
    const alreadyInstalled = isChannelPluginInstalled(openClawPaths.configDir(dataDir), 'weixin')
    // 受管目录存在但包不完整（安装回滚/半拷贝，含 generation 项目目录）：普通 plugins install
    // 会报 already exists，必须清掉旧项目目录再装；只有「包完整」才算已安装、可跳过。
    if (force || (!alreadyInstalled && managedProjects.length > 0)) {
      if (!force) {
        this._writeDebugLog('[InstallWeixinPlugin] 受管目录残缺，清理后重新安装')
      }
      // 更新场景：清掉全部匹配的受管插件项目目录，强制 plugins install 重新拉取最新版本。
      let cleanupFailed = false
      for (const projectDir of managedProjects) {
        try {
          if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true })
        } catch (e: any) {
          this._writeDebugLog(`[InstallWeixinPlugin] 清理旧受管插件目录失败: ${e.message}`)
          cleanupFailed = true
        }
      }
      if (cleanupFailed) {
        this._writeDebugLog('[InstallWeixinPlugin] 旧受管目录未能清理，中止安装（避免验收命中旧包假成功）')
        return false
      }
    } else if (alreadyInstalled) {
      this._writeDebugLog('[InstallWeixinPlugin] 受管微信插件已存在，跳过安装')
      return true
    }

    const nodeBinDir = dirname(nodePath)
    const configDir = join(dataDir, 'config')
    // 依次尝试国内镜像源，最后回落官方源；任一源装出受管目录即视为成功。
    const registries = useMirror
      ? [...DOMESTIC_MIRRORS.map((m) => m.url), OFFICIAL_REGISTRY.url]
      : [OFFICIAL_REGISTRY.url]

    this._progress('装配渠道', '正在将微信渠道插件安装到 OpenClaw 受管目录...', 88)

    for (const registry of registries) {
      // 受管安装会拉起 npm：必须与 checkLatestVersion / _installOpenClaw 走同一套
      // npm env（应用内 cache + 便携 Node 顶 PATH），否则用户级 npm-cache 只读时
      // 会以 EPERM 失败（实测 2026-11-07 微信/QQ 受管安装均因此失败）。
      const env = buildNpmRuntimeEnv({
        dataDir,
        nodeBinDir,
        baseEnv: {
          ...process.env,
          HOME: configDir,
          USERPROFILE: configDir,
          OPENCLAW_CONFIG_DIR: join(configDir, '.openclaw'),
          OPENCLAW_DATA_DIR: join(dataDir, 'data'),
          npm_config_registry: registry,
          NODE_ENV: 'production'
        }
      })

      const cmd = `"${nodePath}" "${clawJsPath}" plugins install "${npmPluginSpec(WEIXIN_PLUGIN_PACKAGE)}@latest"`
      this._writeDebugLog(`[InstallWeixinPlugin] 执行受管插件安装 (registry=${registry}): ${cmd}`)

      try {
        await execAsync(cmd, { cwd: join(dataDir, 'openclaw'), env, maxBuffer: 1024 * 1024 * 64 })
      } catch (err: any) {
        // OpenClaw 安装成功时也可能因为无关的配置告警返回非零码，故以受管目录是否生成为准。
        this._writeDebugLog(`[InstallWeixinPlugin] plugins install 返回异常 (registry=${registry}): ${err.message}`)
      }

      if (isChannelPluginInstalled(openClawPaths.configDir(dataDir), 'weixin')) {
        this._writeDebugLog(`[InstallWeixinPlugin] 受管微信插件安装成功 (registry=${registry})`)
        return true
      }
      this._writeDebugLog(`[InstallWeixinPlugin] 该镜像源未生成受管目录，尝试下一个源`)
    }

    // 所有源的 plugins install 都失败：最常见原因是可执行目录所在卷（如 U 盘 exFAT/FAT32）
    // 无法创建 openclaw 的 node_modules junction 链接，导致 OpenClaw 回滚安装。
    // 兜底：用真实目录拷贝手动组装受管插件目录，绕开对文件系统链接能力的依赖。
    this._writeDebugLog('[InstallWeixinPlugin] plugins install 全部失败，改用手动拷贝组装受管目录')
    this._progress('装配渠道', '正在以兼容模式组装微信渠道插件（可能较慢）...', 89)
    try {
      const assembled = this._assembleWeixinPluginManually()
      if (assembled) {
        this._writeDebugLog('[InstallWeixinPlugin] 手动组装受管微信插件成功')
        this._progress('装配渠道', '微信渠道插件已装配完成', 90)
        return true
      }
    } catch (e: any) {
      this._writeDebugLog(`[InstallWeixinPlugin] 手动组装失败: ${e.message}`)
    }

    // 仍失败：不中断初始化。点击“扫码登录”时 channels login 交互流会再次引导下载插件作为兜底。
    this._writeDebugLog('[InstallWeixinPlugin] 手动组装亦未成功，已跳过（登录时可再引导安装）')
    this._progress('装配渠道', '微信渠道插件将在首次扫码登录时自动补装', 90)
    return false
  }

  /**
   * 安装/刷新 QQ 机器人官方插件到 OpenClaw 受管目录。
   *
   * 与微信插件同一条受管安装通道；区别是 QQ 插件依赖较多、没有手动拷贝兜底，
   * 安装失败只记录日志并在 UI 提示“扫码登录时可再补装”，不阻断环境初始化。
   */
  private async _installQQBotChannelPlugin(useMirror: boolean, force = false): Promise<boolean> {
    const dataDir = this.configManager.getDataDir()
    return withPluginInstallLock(pluginInstallLockKey(dataDir, QQBOT_PLUGIN_PACKAGE), () =>
      this._installQQBotChannelPluginUnlocked(useMirror, force)
    )
  }

  private async _installQQBotChannelPluginUnlocked(useMirror: boolean, force = false): Promise<boolean> {
    const dataDir = this.configManager.getDataDir()
    const nodePath = this.configManager.getNodePath()
    const clawJsPath = openClawPaths.clawJs(dataDir)

    if (!existsSync(nodePath) || !existsSync(clawJsPath)) {
      this._writeDebugLog('[InstallQQBotPlugin] Node 或 OpenClaw 尚未就绪，跳过受管插件安装')
      return false
    }

    const openClawConfigDir = openClawPaths.configDir(dataDir)
    const managedProjects = listManagedProjectDirs(openClawConfigDir, 'qqbot')
    const alreadyInstalled = isChannelPluginInstalled(openClawPaths.configDir(dataDir), 'qqbot')
    // 与微信同口径：目录存在但包不完整 → 清掉重装；包完整才跳过
    if (force || (!alreadyInstalled && managedProjects.length > 0)) {
      if (!force) {
        this._writeDebugLog('[InstallQQBotPlugin] 受管目录残缺，清理后重新安装')
      }
      let cleanupFailed = false
      for (const projectDir of managedProjects) {
        try {
          if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true })
        } catch (e: any) {
          this._writeDebugLog(`[InstallQQBotPlugin] 清理旧受管插件目录失败: ${e.message}`)
          cleanupFailed = true
        }
      }
      if (cleanupFailed) {
        this._writeDebugLog('[InstallQQBotPlugin] 旧受管目录未能清理，中止安装（避免验收命中旧包假成功）')
        return false
      }
    } else if (alreadyInstalled) {
      this._writeDebugLog('[InstallQQBotPlugin] 受管 QQ 机器人插件已存在，跳过安装')
      return true
    }

    const nodeBinDir = dirname(nodePath)
    const configDir = join(dataDir, 'config')
    const registries = useMirror
      ? [...DOMESTIC_MIRRORS.map((m) => m.url), OFFICIAL_REGISTRY.url]
      : [OFFICIAL_REGISTRY.url]

    this._progress('装配渠道', '正在将 QQ 机器人插件安装到 OpenClaw 受管目录...', 89)

    for (const registry of registries) {
      // 同微信受管安装：npm 缓存必须落应用内，否则用户级 npm-cache 只读时 EPERM。
      const env = buildNpmRuntimeEnv({
        dataDir,
        nodeBinDir,
        baseEnv: {
          ...process.env,
          HOME: configDir,
          USERPROFILE: configDir,
          OPENCLAW_CONFIG_DIR: join(configDir, '.openclaw'),
          OPENCLAW_DATA_DIR: join(dataDir, 'data'),
          npm_config_registry: registry,
          NODE_ENV: 'production'
        }
      })

      const cmd = `"${nodePath}" "${clawJsPath}" plugins install "${npmPluginSpec(QQBOT_PLUGIN_PACKAGE)}@latest"`
      this._writeDebugLog(`[InstallQQBotPlugin] 执行受管插件安装 (registry=${registry}): ${cmd}`)

      try {
        await execAsync(cmd, { cwd: join(dataDir, 'openclaw'), env, maxBuffer: 1024 * 1024 * 64 })
      } catch (err: any) {
        this._writeDebugLog(`[InstallQQBotPlugin] plugins install 返回异常 (registry=${registry}): ${err.message}`)
      }

      if (isChannelPluginInstalled(openClawPaths.configDir(dataDir), 'qqbot')) {
        this._writeDebugLog(`[InstallQQBotPlugin] 受管 QQ 机器人插件安装成功 (registry=${registry})`)
        return true
      }
      this._writeDebugLog('[InstallQQBotPlugin] 该镜像源未生成受管目录，尝试下一个源')
    }

    this._writeDebugLog('[InstallQQBotPlugin] 插件安装未完成，已跳过（首次扫码登录时可再补装）')
    this._progress('装配渠道', 'QQ 机器人插件将在首次扫码登录时自动补装', 90)
    return false
  }

  /**
   * 手动组装 OpenClaw 受管微信插件目录（拷贝兜底方案）。
   * 当 `plugins install` 因文件系统不支持 junction 而回滚时使用。
   *
   * 目标结构：
   *   <configDir>/npm/projects/<hash>/
   *     package.json                       （受管项目清单）
   *     node_modules/
   *       .package-lock.json               （锁文件，可选）
   *       @tencent-weixin/openclaw-weixin/  （插件包，含其 node_modules/openclaw 真实拷贝）
   *       zod, qrcode-terminal, ...         （插件运行时依赖）
   *
   * 所有内容均从核心 npm 已装好的 data/openclaw/node_modules 拷贝而来。
   */
  private _assembleWeixinPluginManually(): boolean {
    const dataDir = this.configManager.getDataDir()
    const coreNodeModules = join(dataDir, 'openclaw', 'node_modules')
    const openClawSrc = join(coreNodeModules, 'openclaw')
    const pluginSrc = join(coreNodeModules, ...WEIXIN_PLUGIN_PACKAGE.split('/'))

    if (!existsSync(join(pluginSrc, 'package.json')) || !existsSync(join(openClawSrc, 'package.json'))) {
      this._writeDebugLog('[AssembleWeixin] 核心 node_modules 缺少插件包或 openclaw 宿主包，无法手动组装')
      return false
    }

    // 受管项目目录：手动兜底固定用 <configDir>/npm/projects/<hash>（不依赖包路径反推），
    // 并先清掉残留的旧受管项目（含 generation 目录），避免新旧项目并存让解析挑到旧包。
    const openClawConfigDir = openClawPaths.configDir(dataDir)
    const projectDir = join(
      openClawConfigDir,
      'npm',
      'projects',
      safePathSegmentHashed(WEIXIN_PLUGIN_PACKAGE)
    )
    const projectNodeModules = join(projectDir, 'node_modules')

    // 从零重建，避免残留的坏链接干扰。
    let cleanupFailed = false
    for (const staleDir of listManagedProjectDirs(openClawConfigDir, 'weixin')) {
      try {
        if (existsSync(staleDir)) rmSync(staleDir, { recursive: true, force: true })
      } catch (e: any) {
        this._writeDebugLog(`[AssembleWeixin] 清理残留受管目录失败（继续清理其余）: ${e.message}`)
        cleanupFailed = true
      }
    }
    try {
      if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true })
    } catch (e: any) {
      this._writeDebugLog(`[AssembleWeixin] 清理旧项目目录失败: ${e.message}`)
      cleanupFailed = true
    }
    if (cleanupFailed) {
      this._writeDebugLog('[AssembleWeixin] 旧受管目录未能全部清理，中止手动组装（避免验收命中旧包）')
      return false
    }
    mkdirSync(projectNodeModules, { recursive: true })

    // 1. 受管项目清单 package.json（声明插件依赖）。
    const projectManifest = {
      private: true,
      dependencies: {
        [WEIXIN_PLUGIN_PACKAGE]: this._readPackageVersion(pluginSrc) || 'latest'
      }
    }
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify(projectManifest, null, 2))

    // 2. 拷贝插件包本身。
    const pluginDest = join(projectNodeModules, ...WEIXIN_PLUGIN_PACKAGE.split('/'))
    mkdirSync(dirname(pluginDest), { recursive: true })
    cpSync(pluginSrc, pluginDest, { recursive: true })

    // 3. 拷贝插件运行时依赖（从核心 node_modules 顶层解析插件 package.json 里的 dependencies）。
    const pluginDeps = this._readPackageDependencies(pluginSrc)
    for (const depName of pluginDeps) {
      const depSrc = join(coreNodeModules, ...depName.split('/'))
      if (!existsSync(depSrc)) {
        this._writeDebugLog(`[AssembleWeixin] 依赖 ${depName} 不在核心 node_modules，跳过`)
        continue
      }
      const depDest = join(projectNodeModules, ...depName.split('/'))
      mkdirSync(dirname(depDest), { recursive: true })
      cpSync(depSrc, depDest, { recursive: true })
    }

    // 4. 关键：把宿主 openclaw 真实拷贝进插件的 node_modules/openclaw（替代 junction）。
    const openClawDest = join(pluginDest, 'node_modules', 'openclaw')
    mkdirSync(dirname(openClawDest), { recursive: true })
    try {
      if (existsSync(openClawDest)) rmSync(openClawDest, { recursive: true, force: true })
      const linkTarget = (() => { try { return realpathSync(openClawSrc) } catch { return openClawSrc } })()
      symlinkSync(linkTarget, openClawDest, 'junction')
    } catch (e: any) {
      this._writeDebugLog(`[AssembleWeixin] junction fallback to copy: ${e.message}`)
      try {
        if (existsSync(openClawDest)) rmSync(openClawDest, { recursive: true, force: true })
      } catch { /* ignore */ }
      cpSync(openClawSrc, openClawDest, { recursive: true })
    }

    return isChannelPluginInstalled(openClawConfigDir, 'weixin')
  }

  /** 读取指定包目录 package.json 的 version。 */
  private _readPackageVersion(pkgDir: string): string | null {
    try {
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8'))
      return typeof pkg.version === 'string' ? pkg.version : null
    } catch {
      return null
    }
  }

  /** 读取指定包目录 package.json 的 dependencies 名称列表（不含 peerDependencies）。 */
  private _readPackageDependencies(pkgDir: string): string[] {
    try {
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8'))
      return pkg.dependencies && typeof pkg.dependencies === 'object'
        ? Object.keys(pkg.dependencies)
        : []
    } catch {
      return []
    }
  }

  async initEnvironment(options: { useMirror?: boolean } = {}): Promise<{ success: boolean; error?: string }> {
    const { useMirror = true } = options
    this.abortController = new AbortController()

    this._writeDebugLog('--- 开始初始化环境 ---');

    try {
      const info = await this.checkEnvironment()

      if (!info.nodeInstalled) {
        const targetNode = await this._pickNodeVersionFor(OPENCLAW_NODE_RANGE, useMirror)
        if (!targetNode) {
          throw new Error(
            `未找到满足 OpenClaw 引擎要求的 Node.js 版本（${OPENCLAW_NODE_RANGE}），请检查网络或手动安装`
          )
        }
        await this._downloadNode(useMirror, targetNode)
      } else {
        // 已装 Node 不满足新版 OpenClaw 引擎要求（如 v24.21.0 对 2026.10.6）：
        // 先自动升级内置 Node，否则 preinstall 引擎检查必然失败。
        const ensured = await this._ensureNodeRuntimeFor(OPENCLAW_NODE_RANGE, useMirror)
        if (!ensured.ok) {
          throw new Error(ensured.error || 'Node.js 运行时升级失败')
        }
        if (!ensured.upgraded) {
          this._progress('运行环境', 'Node.js 运行时已就绪', 20)
        }
      }

      if (!info.openClawInstalled || !info.channelsInstalled) {
        await this._installOpenClawWithNodeRecovery(useMirror)
      } else {
        this._progress('运行环境', 'OpenClaw 核心及渠道插件均已安装', 90)
      }

      // 首次初始化还没进入过网关启动流程，插件抓取 worker 仍是未打补丁的上游代码；
      // 先幂等热修再装渠道插件，否则 npm 下载成功后也会在依赖 junction 自检处回滚。
      await this._ensureJunctionPatchBeforeCoreCommand('渠道插件安装前')
      // 无论核心是否重装，只要受管微信插件缺失就补装（核心已装、仅缺插件时也能命中）。
      // 该方法内部会判断插件是否已存在，存在则直接跳过。
      await this._installWeixinChannelPlugin(useMirror)
      // QQ 机器人插件：非阻断，失败时登录阶段可再补装
      await this._installQQBotChannelPlugin(useMirror)

      await this._installBuiltinSkills()
      this._progress('完成', '恭喜，全套环境初始化部署成功！', 100, true)
      return { success: true }
    } catch (err: any) {
      this._writeDebugLog(`[InitEnvironment Error] 异常中断: ${err.message}`);
      if (err.name === 'AbortError') {
        return { success: false, error: '用户取消了安装' }
      }
      this._progressError(err.message)
      return { success: false, error: err.message }
    }
  }

  /**
   * 更新链路（安装新核心 → update repair / doctor）同样会加载插件抓取产物。
   * 在跑任何会触发 doctor 的核心命令之前，先幂等补上 junction 兼容补丁，
   * 否则新核心上的 update repair 仍会报 PluginDependencyLinkError（对抗审查 B1）。
   * 失败只写 debug 日志，不阻断更新。
   */
  private async _ensureJunctionPatchBeforeCoreCommand(reason: string): Promise<void> {
    try {
      const summary = await ensureOpenClawJunctionPatch(
        {
          log: (line, type) =>
            this._writeDebugLog(`[JunctionPatch${type === 'stderr' ? '/stderr' : ''}] ${line}`)
        },
        this.configManager.getDataDir()
      )
      this._writeDebugLog(
        `[JunctionPatch] ${reason}：scanned=${summary.scanned} patched=${summary.patched} ` +
          `already=${summary.alreadyPatched} unsupported=${summary.unsupported} errors=${summary.errors}`
      )
    } catch (err: any) {
      this._writeDebugLog(
        `[JunctionPatch] ${reason} 失败（不阻断更新/doctor）：${err?.message ?? String(err)}`
      )
    }
  }

  /**
   * 一键更新 OpenClaw 核心及渠道插件到最新版本。
   *
   * 兜底策略（对齐 OpenClaw v2026.9.1「升级失败自动回滚 npm 候选版本」）：
   * 1. 更新前把现有核心 node_modules、锁文件、受管插件目录整体改名快照
   *    （同卷 rename，不复制、不额外占空间）；
   * 2. 候选版本安装后做可用性冒烟（CLI --version、核心版本可读）；
   * 3. 安装或冒烟失败 → 自动改名回滚到原版本，回报 rolledBack=true；
   * 4. 本方法成功时保留快照；由 IPC 层执行 doctor 迁移：迁移失败调
   *    restoreOpenClawBackup() 回滚候选版本，迁移通过才调
   *    discardOpenClawBackup() 删除快照。
   * 用户配置 openclaw.json 与密钥引用不在安装目录内，更新全程不动。
   */
  async updateOpenClaw(options: { useMirror?: boolean } = {}): Promise<{
    success: boolean
    error?: string
    warning?: string
    /** 更新失败后是否已自动回滚到原可用版本 */
    rolledBack?: boolean
    /** 更新在动手前就中止（如 Node 预检未过）：环境原封不动，可安全重启网关 */
    unchanged?: boolean
    previousVersion?: string
    currentVersion?: string
  }> {
    const { useMirror = true } = options
    this.abortController = new AbortController()
    this._writeDebugLog('--- 开始更新 OpenClaw ---')

    let before: EnvInfo
    try {
      before = await this.checkEnvironment()
    } catch (err: any) {
      this._progressError(err.message)
      return { success: false, error: err.message }
    }
    if (!before.nodeInstalled) {
      return { success: false, error: 'Node.js 运行时尚未安装，请先完成环境初始化' }
    }
    const previousVersion = before.openClawVersion

    let snapshot: OpenClawUpdateSnapshot | null = null
    try {
      // 更新链路也必须过 Node 引擎预检：新版 OpenClaw 会抬高 engines.node，
      // 旧运行时会被 preinstall 直接拒掉（2026.10.6 要求 >=24.22.1）。
      // 放在建快照之前 —— 升级 Node 失败时环境原封不动，不需要回滚。
      const ensured = await this._ensureNodeRuntimeFor(OPENCLAW_NODE_RANGE, useMirror)
      if (!ensured.ok) {
        const error = ensured.error || 'Node.js 运行时升级失败'
        this._progressError(error)
        // 快照还没建、核心一行没动：标 unchanged 让 IPC 层照常把网关拉回来
        return { success: false, error, previousVersion, unchanged: true }
      }

      this._progress('检查更新', '正在为当前可用版本创建回滚快照...', 8)
      snapshot = await this._snapshotOpenClawForUpdate()

      // 快照已把旧 node_modules 整体挪走，候选版本直接安装到原路径，
      // forceOnline 强制 npm 联网重新解析并拉取 latest（否则会沿用旧版本）。
      await this._installOpenClawWithNodeRecovery(useMirror, 0, true)

      // 候选版本冒烟：核心版本可读，且 CLI 能正常启动（防止装出残缺包）。
      const candidate = await this.checkEnvironment()
      if (!candidate.openClawInstalled || !candidate.openClawVersion) {
        throw new Error('候选版本安装不完整：未找到 OpenClaw 核心文件')
      }
      await this._smokeTestOpenClaw(candidate.openClawVersion)

      // update repair 内部会跑 doctor（加载插件 doctor contract → 插件抓取产物），
      // 新核心刚装好还是未补丁状态，先补一次再收敛插件（对抗审查 B1）。
      await this._ensureJunctionPatchBeforeCoreCommand('update repair 前')

      // 官方插件/状态收敛：doctor 修复 + 按新核心重装全部受管插件。
      // 这是旧更新链路缺失的关键一步 —— 只换核心时，.openclaw/npm/projects 里
      // 与新核心不匹配或缺包的插件会让 doctor 退 1、网关冷启动卡几分钟补装后
      // degraded 运行。先收敛，再做启动探针。
      this._progress('装配插件', '正在收敛已安装插件与更新遗留状态（openclaw update repair）...', 87)
      const repairReady = await this._runUpdateRepair(useMirror)

      // update repair 可能重装/回滚核心包，收敛完成后再补一次，确保 IPC 层随后
      // 的 doctor 迁移与网关启动读到的是已补丁文件（对抗审查 B1）。
      await this._ensureJunctionPatchBeforeCoreCommand('update repair 后')

      // 更新核心后同步刷新受管微信插件，保证渠道登录持续可用。
      const pluginReady = await this._installWeixinChannelPlugin(useMirror, true)
      // 更新核心后补装缺失的受管 QQ 机器人插件（不 force 删除，失败不阻断更新）
      // 不 force 删除旧插件：更新失败/registry 抖动时不至于把已可用的 QQ 插件弄丢；
      // 版本收敛交给 openclaw update repair。
      const qqbotReady = await this._installQQBotChannelPlugin(useMirror)
      await this._installBuiltinSkills()

      // 冒烟与插件装配均通过，候选版本可用；快照暂不删除——
      // IPC 层还要执行 doctor 迁移，迁移失败需据此回滚（见 restoreOpenClawBackup）。

      const currentVersion = candidate.openClawVersion
      const upToDate = previousVersion && currentVersion === previousVersion

      const warnings: string[] = []
      if (!pluginReady) {
        warnings.push('微信渠道插件刷新未完成，将在首次扫码登录时自动补装')
      }
      if (!qqbotReady) {
        warnings.push('QQ 机器人插件刷新未完成，将在首次扫码登录时自动补装')
      }
      if (!repairReady) {
        warnings.push(
          'OpenClaw 插件收敛（update repair）未完成，缺失插件可能在首次启动时延迟补装；可稍后重试更新'
        )
      }
      this._progress(
        '完成',
        upToDate
          ? `已是最新版本 v${currentVersion}`
          : `更新成功：v${previousVersion ?? '未知'} → v${currentVersion ?? '未知'}`,
        100,
        true
      )
      return {
        success: true,
        previousVersion,
        currentVersion,
        warning: warnings.length ? warnings.join('；') : undefined
      }
    } catch (err: any) {
      this._writeDebugLog(`[UpdateOpenClaw Error] 异常中断: ${err.message}`)
      const restore = await this._restoreOpenClawSnapshot(snapshot)
      if (restore.restored) {
        const rolledBackVersion = restore.version ?? previousVersion
        const msg =
          `更新失败：${err.message}。已自动回滚到原版本 v${rolledBackVersion ?? '未知'}，` +
          '当前环境可继续使用，可稍后重试更新'
        this._writeDebugLog(`[UpdateOpenClaw] 已自动回滚: ${msg}`)
        this._progressError(msg)
        return {
          success: false,
          error: msg,
          rolledBack: true,
          previousVersion,
          currentVersion: rolledBackVersion
        }
      }
      const error = restore.error
        ? `更新失败：${err.message}；且自动回滚失败：${restore.error}，请检查日志后重试`
        : err.message
      this._progressError(error)
      return { success: false, error, previousVersion }
    }
  }

  /**
   * 更新前快照：把核心 node_modules 与 package-lock.json rename 到
   * *.update-backup（同卷改名瞬时完成）。
   *
   * **受管插件根（.openclaw/npm）不再纳入快照**。它是用户数据而不是核心二进制：
   * 旧实现把整个 npm 根挪走，装完新核心只装回微信一个插件，其余插件
   * （feishu/wecom/deepseek/…）只能靠 OpenClaw 延迟收敛 —— 一旦收敛没跑，
   * doctor 就会带着一堆 missing-package-dir 警告退 1，网关冷启动还要花几分钟
   * 尝试补装后 degraded 运行。插件改由装完核心后的 `openclaw update repair`
   * 显式收敛（见 _runUpdateRepair），回滚也只回滚核心、不动插件目录。
   *
   * managedRoot* 字段保留：仅用于在成功后识别并清理旧版本逻辑遗留的
   * npm.update-backup 残留（见 _discardOpenClawSnapshot）。
   */
  private async _snapshotOpenClawForUpdate(): Promise<OpenClawUpdateSnapshot> {
    const dataDir = this.configManager.getDataDir()
    const openClawDir = join(dataDir, 'openclaw')
    const coreModules = join(openClawDir, 'node_modules')
    const coreModulesBackup = join(openClawDir, 'node_modules.update-backup')
    const lockFile = join(openClawDir, 'package-lock.json')
    const lockFileBackup = join(openClawDir, 'package-lock.update-backup.json')
    const managedRoot = join(openClawPaths.configDir(dataDir), 'npm')
    const managedRootBackup = join(openClawPaths.configDir(dataDir), 'npm.update-backup')

    // 大目录改名走带重试的版本：Windows 杀软实时扫描可能造成瞬时 EPERM/EBUSY。
    const moveDirToBackup = async (live: string, backup: string): Promise<boolean> => {
      try {
        if (existsSync(live)) {
          if (existsSync(backup)) rmSync(backup, { recursive: true, force: true })
          await this._renameWithRetry(live, backup, 'snapshot')
          return true
        }
        // live 缺失但备份存在（上次更新崩溃残留）：保留备份作为回滚点
        return existsSync(backup)
      } catch (e: any) {
        this._writeDebugLog(`[UpdateSnapshot] 快照失败 ${live} -> ${backup}: ${e.message}`)
        return false
      }
    }

    const moveFileToBackup = (live: string, backup: string): boolean => {
      try {
        if (existsSync(live)) {
          if (existsSync(backup)) rmSync(backup, { force: true })
          renameSync(live, backup)
          return true
        }
        return existsSync(backup)
      } catch (e: any) {
        this._writeDebugLog(`[UpdateSnapshot] 快照失败 ${live} -> ${backup}: ${e.message}`)
        return false
      }
    }

    const snapshot: OpenClawUpdateSnapshot = {
      coreModules,
      coreModulesBackup,
      lockFile,
      lockFileBackup,
      managedRoot,
      managedRootBackup,
      hasCoreModules: await moveDirToBackup(coreModules, coreModulesBackup),
      hasLockFile: moveFileToBackup(lockFile, lockFileBackup),
      hasManagedRoot: false
    }
    this._writeDebugLog(
      `[UpdateSnapshot] core=${snapshot.hasCoreModules}, lock=${snapshot.hasLockFile}, ` +
        `managed=${snapshot.hasManagedRoot}`
    )
    return snapshot
  }

  /**
   * 丢弃回滚快照。snapshot 为 null 时按固定备份路径自动发现
   * （供 IPC 层 doctor 迁移通过后调用）。快照残留不影响新版本运行。
   */
  private _discardOpenClawSnapshot(snapshot: OpenClawUpdateSnapshot | null): void {
    const dataDir = this.configManager.getDataDir()
    const openClawDir = join(dataDir, 'openclaw')
    const backups = [
      snapshot?.coreModulesBackup ?? join(openClawDir, 'node_modules.update-backup'),
      snapshot?.lockFileBackup ?? join(openClawDir, 'package-lock.update-backup.json'),
      snapshot?.managedRootBackup ??
        join(openClawPaths.configDir(dataDir), 'npm.update-backup')
    ]
    for (const backup of backups) {
      try {
        if (existsSync(backup)) rmSync(backup, { recursive: true, force: true })
      } catch (e: any) {
        // 快照残留不影响新版本运行，下次更新会自动清理
        this._writeDebugLog(`[UpdateSnapshot] 清理快照失败 ${backup}: ${e.message}`)
      }
    }
  }

  /** IPC 层在更新后 doctor 迁移通过时调用：候选版本正式生效，删除回滚快照。 */
  discardOpenClawBackup(): { success: boolean; error?: string } {
    try {
      this._discardOpenClawSnapshot(null)
      return { success: true }
    } catch (e: any) {
      this._writeDebugLog(`[UpdateSnapshot] doctor 通过后清理快照失败: ${e.message}`)
      return { success: false, error: e.message }
    }
  }

  /**
   * 回滚：把 *.update-backup 快照改回原路径，丢弃残缺的候选版本。
   * 回滚前结束占用便携 Node 的进程，避免 Windows 文件锁导致改名失败。
   * snapshot 为 null 时按固定备份路径自动发现（供 IPC 层 doctor 失败后调用）。
   */
  private async _restoreOpenClawSnapshot(
    snapshot: OpenClawUpdateSnapshot | null
  ): Promise<{ restored: boolean; version?: string; error?: string }> {
    const dataDir = this.configManager.getDataDir()
    const openClawDir = join(dataDir, 'openclaw')
    const coreModules = snapshot?.coreModules ?? join(openClawDir, 'node_modules')
    const coreModulesBackup =
      snapshot?.coreModulesBackup ?? join(openClawDir, 'node_modules.update-backup')
    const lockFile = snapshot?.lockFile ?? join(openClawDir, 'package-lock.json')
    const lockFileBackup =
      snapshot?.lockFileBackup ?? join(openClawDir, 'package-lock.update-backup.json')
    // 只有核心 / lock 快照在时回滚才有意义；受管插件根已不再纳入快照，
    // 单凭旧逻辑遗留的 npm.update-backup 不能触发「回滚成功」的结论。
    if (![coreModulesBackup, lockFileBackup].some(existsSync)) {
      return { restored: false, error: '未找到更新前的版本快照' }
    }

    this._progress('回滚', '更新未完成，正在恢复到原有可用版本...', 96)
    try {
      await this._stopRuntimeProcesses()

      const restoreOne = async (live: string, backup: string, label: string): Promise<void> => {
        if (!existsSync(backup)) return
        if (existsSync(live)) rmSync(live, { recursive: true, force: true })
        await this._renameWithRetry(backup, live, label)
      }
      await restoreOne(coreModules, coreModulesBackup, 'rollback-core')
      await restoreOne(lockFile, lockFileBackup, 'rollback-lock')

      const info = await this.checkEnvironment()
      if (!info.openClawVersion) {
        return { restored: false, error: '快照已恢复但 OpenClaw 核心版本仍无法读取' }
      }
      this._writeDebugLog(`[UpdateRollback] 回滚完成，版本 v${info.openClawVersion}`)
      return { restored: true, version: info.openClawVersion }
    } catch (e: any) {
      this._writeDebugLog(`[UpdateRollback] 回滚失败: ${e.message}`)
      return { restored: false, error: e.message }
    }
  }

  /** IPC 层在更新成功但 doctor 迁移失败时调用：回滚候选 npm 版本。 */
  async restoreOpenClawBackup(): Promise<{
    restored: boolean
    version?: string
    error?: string
  }> {
    return this._restoreOpenClawSnapshot(null)
  }

  /**
   * 候选版本冒烟：以便携 Node 执行 openclaw --version。
   * 仅能读到 package.json 不代表 dist 完整可运行，CLI 能启动才算候选可用，
   * 冒烟失败会抛出异常，由调用方触发自动回滚。
   */
  private async _smokeTestOpenClaw(version: string): Promise<void> {
    const dataDir = this.configManager.getDataDir()
    const nodePath = this.configManager.getNodePath()
    const clawJsPath = openClawPaths.clawJs(dataDir)
    const nodeBinDir = dirname(nodePath)
    this._progress('部署核心', `正在校验新版本 v${version} 可运行...`, 86)
    try {
      const { stdout } = await execFileAsync(nodePath, [clawJsPath, '--version'], {
        cwd: openClawPaths.installDir(dataDir),
        env: {
          ...process.env,
          PATH: `${nodeBinDir}${pathDelimiter}${process.env.PATH || ''}`,
          NODE_ENV: 'production'
        },
        timeout: 30000,
        maxBuffer: 1024 * 1024
      })
      this._writeDebugLog(`[UpdateSmokeTest] openclaw --version => ${stdout.trim()}`)
    } catch (e: any) {
      const reason = String(e?.message || e).split('\n')[0]
      throw new Error(`候选版本冒烟运行失败（openclaw --version）：${reason}`)
    }
  }

  /**
   * 执行官方 `openclaw update repair --yes --json --no-restart`：
   * 收敛半途而废的更新、跑 doctor 修复、按新核心重装全部受管插件。
   *
   * 必须在「新核心已装好、网关未启动」的窗口执行：repair 自身会尝试停启它
   * 接管的服务，--no-restart 让它不要自己拉起网关（生命周期由 App 管理）。
   *
   * 网络策略与微信插件安装一致：国内镜像先行，失败再回落官方源。
   * 返回 false 只作警告，不直接判更新失败 —— 最终可用性仍由启动探针裁决。
   */
  private async _runUpdateRepair(useMirror: boolean): Promise<boolean> {
    const dataDir = this.configManager.getDataDir()
    const nodePath = this.configManager.getNodePath()
    const clawJsPath = openClawPaths.clawJs(dataDir)

    if (!existsSync(nodePath) || !existsSync(clawJsPath)) {
      this._writeDebugLog('[UpdateRepair] Node 或 OpenClaw 尚未就绪，跳过插件收敛')
      return false
    }

    // repair 内的 doctor 阶段必须独占状态库。IPC 层虽然已先 clawManager.stop()，
    // 但网关派生的 worker 可能残留占库 —— 与回滚路径同一手段，按便携 Node
    // 可执行路径清干净（注册表内常驻进程先走优雅停止）。
    await this._stopRuntimeProcesses()

    const nodeBinDir = dirname(nodePath)
    const configDir = join(dataDir, 'config')
    const registries = useMirror
      ? [...DOMESTIC_MIRRORS.map((m) => m.url), OFFICIAL_REGISTRY.url]
      : [OFFICIAL_REGISTRY.url]

    for (const registry of registries) {
      // update repair 会做插件收敛（内部拉 npm）：与受管安装同一套 npm env，
      // 否则用户级 npm-cache 只读时更新链路仍会 EPERM。
      const env = buildNpmRuntimeEnv({
        dataDir,
        nodeBinDir,
        baseEnv: {
          ...process.env,
          HOME: configDir,
          USERPROFILE: configDir,
          OPENCLAW_CONFIG_DIR: join(configDir, '.openclaw'),
          OPENCLAW_DATA_DIR: join(dataDir, 'data'),
          npm_config_registry: registry,
          NODE_ENV: 'production'
        }
      })
      this._writeDebugLog(`[UpdateRepair] 执行 openclaw update repair (registry=${registry})`)
      try {
        const { stdout, stderr } = await execFileAsync(
          nodePath,
          [clawJsPath, 'update', 'repair', '--yes', '--json', '--no-restart'],
          {
            cwd: openClawPaths.installDir(dataDir),
            env,
            // 实测完整收敛（doctor ~10min + 插件重装 ~3min + 配置收敛 ~15min）
            // 可能接近 30 分钟。超时只是兜底，绝不能中途杀掉正在迁移/重装的进程，
            // 否则非 0 退出还会触发镜像源重试、再跑一遍完整流程。
            timeout: 40 * 60 * 1000,
            maxBuffer: 16 * 1024 * 1024
          }
        )
        const tail = (stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ')
        this._writeDebugLog(`[UpdateRepair] 收敛完成 (registry=${registry})：${tail || '无输出'}`)
        if (stderr) this._writeDebugLog(`[UpdateRepair] stderr: ${stderr.trim().slice(0, 2000)}`)
        return true
      } catch (e: any) {
        const reason = String(e?.message || e).split('\n')[0]
        this._writeDebugLog(
          `[UpdateRepair] 失败 (registry=${registry}, code=${e?.code ?? 'n/a'}): ${reason}`
        )
      }
    }
    return false
  }

  /**
   * 查询 npm 上 openclaw 的最新版本，并与本地已安装版本对比。
   * @returns currentVersion 本地版本；latestVersion 远端最新版本；hasUpdate 是否有可用更新
   */
  async checkLatestVersion(options: { useMirror?: boolean } = {}): Promise<{
    success: boolean
    error?: string
    currentVersion?: string
    latestVersion?: string
    hasUpdate?: boolean
  }> {
    const { useMirror = true } = options
    try {
      const nodePath = this.configManager.getNodePath()
      if (!existsSync(nodePath)) {
        throw new Error('Node.js 运行时尚未安装，请先完成环境初始化')
      }

      const info = await this.checkEnvironment()
      const currentVersion = info.openClawVersion

      const nodeBinDir = dirname(nodePath)
      const npmPath = process.platform === 'win32'
        ? join(nodeBinDir, 'npm.cmd')
        : join(nodeBinDir, 'npm')
      const registry = useMirror ? DOMESTIC_MIRRORS[0].url : OFFICIAL_REGISTRY.url
      const cmd = `"${npmPath}" view openclaw version --registry ${registry}`
      const dataDir = this.configManager.getDataDir()
      mkdirSync(join(dataDir, 'config', '.npm-cache'), { recursive: true })

      const { stdout } = await execAsync(cmd, {
        env: buildNpmRuntimeEnv({ dataDir, nodeBinDir })
      })
      const latestVersion = stdout.trim()
      if (!latestVersion) {
        throw new Error('未能解析 npm 返回的版本号')
      }

      const hasUpdate = !currentVersion || compareVersions(latestVersion, currentVersion) > 0
      this._writeDebugLog(`[CheckLatest] 本地: ${currentVersion ?? '未装'}, 最新: ${latestVersion}, 有更新: ${hasUpdate}`)
      return { success: true, currentVersion, latestVersion, hasUpdate }
    } catch (err: any) {
      this._writeDebugLog(`[CheckLatest Error] ${err.message}`)
      return { success: false, error: err.message }
    }
  }

  /**
   * 查询可安装的 Node 版本：每个大版本仅取最新一个；LTS 优先，
   * 另补一个最新的非 LTS 当前版本；并标记是否满足 OpenClaw 引擎要求。
   */
  async getNodeVersions(options: { useMirror?: boolean } = {}): Promise<{
    success: boolean
    error?: string
    /** 推荐稳定版：满足 OpenClaw 要求的最新 LTS 版本号 */
    recommended?: string
    versions?: {
      version: string
      lts: string | false
      compatible: boolean
      recommended: boolean
    }[]
  }> {
    const useMirror = options.useMirror ?? true
    const bases = useMirror ? MIRRORS.nodeBase : [MIRRORS.nodeBase[1]]
    let lastErr = ''

    for (const base of bases) {
      try {
        const resp = await fetch(`${base}/index.json`, {
          signal: AbortSignal.timeout(15_000)
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const list = (await resp.json()) as Array<{
          version: string
          lts?: string | false
        }>

        const newestLtsByMajor = new Map<number, { version: string; lts: string | false }>()
        let newestCurrent: { version: string; lts: string | false } | null = null

        for (const item of list) {
          if (!/^v\d+\.\d+\.\d+$/.test(item.version)) continue
          const major = parseInt(item.version.slice(1).split('.')[0], 10)
          if (major < 22) continue
          if (item.lts) {
            if (!newestLtsByMajor.has(major)) {
              newestLtsByMajor.set(major, { version: item.version, lts: item.lts })
            }
          } else if (
            !newestCurrent ||
            compareVersions(item.version, newestCurrent.version) > 0
          ) {
            newestCurrent = { version: item.version, lts: false }
          }
        }

        const picked = [...newestLtsByMajor.values()]
        if (
          newestCurrent &&
          !newestLtsByMajor.has(
            parseInt(newestCurrent.version.slice(1).split('.')[0], 10)
          )
        ) {
          picked.push(newestCurrent)
        }
        picked.sort((a, b) => compareVersions(b.version, a.version))

        const versions = picked.slice(0, 8).map((item) => ({
          version: item.version,
          lts: item.lts,
          compatible: satisfiesOpenClawNodeRange(item.version),
          recommended: false
        }))
        // 推荐稳定版：优先「满足 OpenClaw 要求的最新 LTS」，
        // 没有兼容 LTS 时才退而求其次选最新兼容版本。
        const recommended =
          versions.find((item) => item.lts && item.compatible) ||
          versions.find((item) => item.compatible)
        if (recommended) recommended.recommended = true

        return { success: true, recommended: recommended?.version, versions }
      } catch (e: any) {
        lastErr = e.message
        this._writeDebugLog(`[NodeVersions] ${base} 获取失败: ${lastErr}`)
      }
    }

    return { success: false, error: `获取 Node 版本列表失败：${lastErr}` }
  }

  /**
   * 将内置便携 Node 更新/切换到指定版本。
   * 流程：校验版本 → 结束占用便携 Node 的进程 → 下载（镜像→官方兜底）→
   * 解压到暂存目录并校验版本 → 备份旧目录后切换 → 失败自动回滚。
   * 调用方（IPC 层）需先停止 OpenClaw 网关，成功后按需重启。
   */
  async updateNodeRuntime(options: { version?: string; useMirror?: boolean } = {}): Promise<{
    success: boolean
    error?: string
    /** 非致命问题（如更新成功但网关重启失败），由 UI 附加展示 */
    warning?: string
    previousVersion?: string
    currentVersion?: string
  }> {
    const target = normalizeNodeVersion(options.version || NODE_VERSION)
    if (!/^v\d+\.\d+\.\d+(-[\w.]+)?$/.test(target)) {
      return { success: false, error: `版本号格式不正确：${options.version}（示例：v26.15.1）` }
    }
    const useMirror = options.useMirror ?? true
    this.abortController = new AbortController()
    this._writeDebugLog(`--- 开始更新 Node: ${target} ---`)

    const dataDir = this.configManager.getDataDir()
    const platform = process.platform
    const arch = process.arch
    const runtimeRoot = join(dataDir, 'runtime')
    const runtimeDir = join(runtimeRoot, `node-${platform}-${arch}`)
    const nodeExeRelPath = platform === 'win32' ? 'node.exe' : join('bin', 'node')
    const currentNodePath = join(runtimeDir, nodeExeRelPath)
    const stagingDir = join(runtimeRoot, `node-${platform}-${arch}.new`)
    const backupDir = join(runtimeRoot, `node-${platform}-${arch}.bak`)
    const archiveSuffix =
      platform === 'win32' ? '.zip' : platform === 'darwin' ? '.tar.gz' : '.tar.xz'
    const archiveName = `node-${target}-${platform}-${arch}${archiveSuffix}`
    const destFile = join(runtimeRoot, archiveName)

    try {
      let previousVersion: string | undefined
      if (existsSync(currentNodePath)) {
        const { stdout } = await execAsync(`"${currentNodePath}" --version`)
        previousVersion = stdout.trim()
        if (previousVersion === target) {
          this._progress('Node.js', `当前已是 Node ${target}，无需更新`, 100, true)
          return { success: true, previousVersion, currentVersion: target }
        }
      }

      this._progress('Node.js', '正在停止占用 Node 运行时的进程...', 5)
      await this._stopRuntimeProcesses()

      // 下载：国内镜像失败自动回落官方源
      const urls = useMirror
        ? [getNodeDownloadUrl(true, target), getNodeDownloadUrl(false, target)]
        : [getNodeDownloadUrl(false, target)]
      let downloaded = false
      let lastErr = ''
      for (const url of urls) {
        try {
          this._progress('Node.js', `正在下载 Node.js ${target}...`, 10)
          await this._downloadFile(url, destFile, (pct, speed) => {
            this._progress(
              'Node.js',
              `下载 Node.js ${target} ... ${speed}`,
              10 + Math.floor(pct * 50)
            )
          })
          downloaded = true
          break
        } catch (e: any) {
          lastErr = e.message
          this._writeDebugLog(`[UpdateNode] 下载失败 ${url}: ${lastErr}`)
        }
      }
      if (!downloaded) throw new Error(`Node ${target} 下载失败：${lastErr}`)

      this._progress('Node.js', '正在解压新版本运行时...', 65)
      // 清理上一次失败留下的暂存目录与 node-vX 解压残留
      for (const stale of [
        stagingDir,
        join(runtimeRoot, `node-${target}-${platform}-${arch}`)
      ]) {
        try {
          if (existsSync(stale)) rmSync(stale, { recursive: true, force: true })
        } catch (e: any) {
          this._writeDebugLog(`[UpdateNode] 清理残留 ${stale} 失败: ${e.message}`)
        }
      }
      this._writeDebugLog(`[UpdateNode] 解压前 runtime 目录内容: ${readdirSync(runtimeRoot).join(', ')}`)
      await this._extractNodeArchive(destFile, stagingDir, target)
      try { rmSync(destFile, { force: true }) } catch { /* 安装包清理失败可忽略 */ }

      const stagingNodePath = join(stagingDir, nodeExeRelPath)
      const { stdout: verifyOut } = await execAsync(`"${stagingNodePath}" --version`)
      if (verifyOut.trim() !== target) {
        throw new Error(`版本校验失败：期望 ${target}，实际 ${verifyOut.trim()}`)
      }
      this._writeDebugLog(`[UpdateNode] 暂存版本校验通过 ${verifyOut.trim()}`)

      // 切换：旧目录改名备份 → 暂存目录就位；任一步失败都尝试回滚。
      this._progress('Node.js', '正在切换运行时版本...', 85)
      await this._stopRuntimeProcesses()
      try {
        if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true })
      } catch (e: any) {
        this._writeDebugLog(`[UpdateNode] 清理历史备份失败: ${e.message}`)
      }

      const hadOldRuntime = existsSync(runtimeDir)
      let movedOld = false
      try {
        if (hadOldRuntime) {
          await this._renameWithRetry(runtimeDir, backupDir, 'old-to-bak')
          movedOld = true
        }
        await this._renameWithRetry(stagingDir, runtimeDir, 'staging-to-live')

        const { stdout: after } = await execAsync(`"${currentNodePath}" --version`)
        if (after.trim() !== target) throw new Error(`切换后版本异常：${after.trim()}`)
      } catch (e: any) {
        // 回滚：恢复旧目录，丢弃未完成的新目录
        try {
          if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true })
          if (movedOld && existsSync(backupDir)) {
            await this._renameWithRetry(backupDir, runtimeDir, 'rollback')
          }
        } catch (rollbackErr: any) {
          this._writeDebugLog(`[UpdateNode] 回滚失败: ${rollbackErr.message}`)
        }
        throw new Error(`运行时切换失败，已恢复旧版本：${e.message}`)
      }

      // 切换成功后清理旧版本（失败仅记录，.bak 不影响程序运行）
      // 新解压的 node.exe 会继承父目录的完整性标签（Low 会让网关/ACP 写不了 ~/.dsh 等目录）；
      // 切换成功后立即复检并尝试修成 Medium，失败只记录，不把已完成的更新判成失败。
      try {
        const integrity = await ensureNodeRuntimeIntegrity(currentNodePath, {
          expectedDataDir: dataDir,
          timeoutMs: 2000
        })
        if (!integrity.ok) {
          this._writeDebugLog(
            `[UpdateNode] 运行时完整性修复失败：${integrity.detail || integrity.level}`
          )
        } else if (integrity.changed) {
          this._writeDebugLog('[UpdateNode] 已将便携 Node 完整性修复为 Medium')
        }
      } catch (error: any) {
        this._writeDebugLog(`[UpdateNode] 运行时完整性检查异常：${error?.message ?? String(error)}`)
      }
      try {
        if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true })
      } catch (e: any) {
        this._writeDebugLog(`[UpdateNode] 旧版本备份清理失败（不影响使用）: ${e.message}`)
      }

      this._writeDebugLog(`[UpdateNode Success] ${previousVersion ?? '未安装'} -> ${target}`)
      this._progress(
        'Node.js',
        `Node.js 更新成功：${previousVersion ?? '未安装'} → ${target}`,
        100,
        true
      )
      return { success: true, previousVersion, currentVersion: target }
    } catch (err: any) {
      this._writeDebugLog(`[UpdateNode Error] ${err.message}`)
      try {
        if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true })
      } catch { /* ignore */ }
      this._progressError(err.message)
      return { success: false, error: err.message }
    }
  }

  /**
   * 结束所有正在运行「便携 Node 目录内 node」的进程（OpenClaw 网关、
   * Obsidian 索引器等）。按可执行文件全路径精确匹配，避免误杀系统 Node。
   */
  private async _stopRuntimeProcesses(): Promise<void> {
    const nodePath = this.configManager.getNodePath()
    // 先逐个优雅停止注册表内的常驻子进程（work DB Worker 需要
    // wal_checkpoint(TRUNCATE) + close，硬杀会留下 -wal/-shm 残骸）。
    // 顺序：注册表 gracefulStop（上限 3s）→ 再按 ExecutablePath 精确 taskkill 兜底。
    try {
      const stops = await subprocessRegistry.stopAll(3000)
      for (const s of stops) {
        if (!s.ok) {
          this._writeDebugLog(`[UpdateNode] ${s.name}(pid=${s.pid}) 优雅停止未成功: ${s.error}`)
        } else {
          this._writeDebugLog(`[UpdateNode] ${s.name}(pid=${s.pid}) 已优雅停止`)
        }
      }
    } catch (e: any) {
      this._writeDebugLog(`[UpdateNode] 注册表优雅停止出错（可忽略）: ${e.message}`)
    }
    if (!existsSync(nodePath)) return
    try {
      if (process.platform === 'win32') {
        // PowerShell 单引号字符串中用 '' 转义单引号
        const escapedPath = nodePath.replace(/'/g, "''")
        const psScript =
          `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
          `Where-Object { $_.ExecutablePath -ieq '${escapedPath}' } | ` +
          `Select-Object -ExpandProperty ProcessId) -join ','`
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          { windowsHide: true, maxBuffer: 1024 * 1024 }
        )
        const pids = stdout
          .trim()
          .split(/[,\s]+/)
          .filter(Boolean)
          .map((n) => parseInt(n, 10))
          .filter((n) => n > 0)
        for (const pid of pids) {
          try {
            await execFileAsync('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
              windowsHide: true
            })
          } catch { /* 进程可能已退出 */ }
        }
        if (pids.length) {
          this._writeDebugLog(`[UpdateNode] 已结束占用便携 Node 的进程 PID: ${pids.join(', ')}`)
        }
      } else {
        // macOS / Linux：按可执行文件完整路径匹配命令行
        try {
          await execAsync(`pkill -f "${nodePath.replace(/"/g, '\\"')}"`)
        } catch { /* 无匹配进程时 pkill 返回非零，忽略 */ }
      }
    } catch (e: any) {
      this._writeDebugLog(`[UpdateNode] 检查占用进程时出错（可忽略）: ${e.message}`)
    }
  }
  /**
   * 专用解压：把 Node 压缩包解压到 stagingDir 并校验 node 可执行文件存在。
   * 相比通用 _extractArchive：先解压到唯一临时目录，再带重试地 rename 到
   * stagingDir（Defender/安全软件扫描会瞬时锁定新解压的 node.exe，导致
   * EPERM/EBUSY，重试可绕过），全过程写调试日志，失败时附带目录清单。
   */
  private async _extractNodeArchive(
    archivePath: string,
    stagingDir: string,
    expectedVersion: string
  ): Promise<void> {
    const platform = process.platform
    const parent = dirname(stagingDir)
    const nodeRelPath = platform === 'win32' ? 'node.exe' : join('bin', 'node')
    const tmpExtract = join(parent, `.extract-${Date.now()}`)

    try {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true })
      mkdirSync(tmpExtract, { recursive: true })

      if (platform === 'win32') {
        const { default: AdmZip } = await import('adm-zip')
        const zip = new AdmZip(archivePath)
        const entries = zip.getEntries()
        const nodeEntry = entries.find((e) =>
          e.entryName.replace(/\\/g, '/').endsWith(`/${nodeRelPath}`)
        )
        this._writeDebugLog(
          `[ExtractNode] zip 条目数 ${entries.length}，node 条目: ${nodeEntry?.entryName ?? '未找到'}`
        )
        if (!nodeEntry) {
          throw new Error('压缩包中未找到 node.exe 条目，下载可能已损坏或被安全软件拦截')
        }
        zip.extractAllTo(tmpExtract, true)
      } else {
        const flag = archivePath.endsWith('.xz') ? 'J' : 'z'
        await execAsync(`tar -x${flag}f "${archivePath}" -C "${tmpExtract}"`)
      }

      // 压缩包内通常有一层 node-vX-platform-arch 顶层目录；定位真正的内容根
      const tops = readdirSync(tmpExtract)
      this._writeDebugLog(`[ExtractNode] 临时解压目录顶层内容: ${tops.join(', ') || '(空)'}`)
      let contentRoot = tmpExtract
      if (tops.length === 1 && statSync(join(tmpExtract, tops[0])).isDirectory()) {
        contentRoot = join(tmpExtract, tops[0])
      }

      const contentNodePath = join(contentRoot, nodeRelPath)
      if (!existsSync(contentNodePath)) {
        // 兜底：深度 3 层内搜索 node 可执行文件，记录其真实位置
        const found = this._findFile(contentRoot, platform === 'win32' ? 'node.exe' : 'node', 3)
        this._writeDebugLog(`[ExtractNode] 预期路径无 node，深度搜索结果: ${found ?? '无'}`)
        throw new Error(
          `解压后未找到 ${nodeRelPath}（临时目录顶层: ${tops.join(', ') || '空'}），可能被安全软件拦截`
        )
      }

      // 带重试地移动到 stagingDir（安全软件扫描会造成瞬时占用）
      await this._renameWithRetry(contentRoot, stagingDir, 'staging')
      if (contentRoot !== tmpExtract) {
        try { rmSync(tmpExtract, { recursive: true, force: true }) } catch { /* ignore */ }
      }

      if (!existsSync(join(stagingDir, nodeRelPath))) {
        throw new Error(
          `移动到暂存目录后 ${nodeRelPath} 丢失，暂存目录内容: ${readdirSync(stagingDir).join(', ')}`
        )
      }
      this._writeDebugLog(`[ExtractNode] 解压校验通过: ${stagingDir} (${expectedVersion})`)
    } catch (e: any) {
      this._writeDebugLog(`[ExtractNode Error] ${e.message}`)
      throw e
    } finally {
      try { if (existsSync(tmpExtract)) rmSync(tmpExtract, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  /** 在 root 下最多 maxDepth 层内按文件名查找（不走软链），找到返回绝对路径。 */
  private _findFile(root: string, targetName: string, maxDepth: number): string | null {
    if (maxDepth < 0 || !existsSync(root)) return null
    for (const name of readdirSync(root)) {
      const full = join(root, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isFile() && name === targetName) return full
      if (st.isDirectory()) {
        const hit = this._findFile(full, targetName, maxDepth - 1)
        if (hit) return hit
      }
    }
    return null
  }

  /**
   * rename 带重试：Windows 上安全软件实时扫描新文件会导致 EPERM/EBUSY/EACCES，
   * 等待锁释放后重试；全部失败则降级为复制。每一步都写日志。
   */
  private async _renameWithRetry(src: string, dest: string, label: string): Promise<void> {
    const transient = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])
    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
        renameSync(src, dest)
        this._writeDebugLog(`[Rename ${label}] 成功: ${src} -> ${dest}`)
        return
      } catch (e: any) {
        this._writeDebugLog(`[Rename ${label}] 第 ${attempt} 次失败 (${e.code || 'UNKNOWN'}): ${e.message}`)
        if (!transient.has(e.code) || attempt === 8) break
        await new Promise((r) => setTimeout(r, 500 * attempt))
      }
    }
    // 降级：复制（同样可能遇到占用，给 3 轮）
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        copyDir(src, dest)
        this._writeDebugLog(`[Rename ${label}] rename 不可用，复制成功: ${src} -> ${dest}`)
        return
      } catch (e: any) {
        this._writeDebugLog(`[Rename ${label}] 复制第 ${attempt} 次失败: ${e.message}`)
        if (attempt === 3) throw e
        await new Promise((r) => setTimeout(r, 1000 * attempt))
      }
    }
  }

  private async _downloadNode(useMirror: boolean, version: string = NODE_VERSION): Promise<void> {
    const dataDir = this.configManager.getDataDir()
    const platform = process.platform
    const arch = process.arch
    const runtimeDir = join(dataDir, 'runtime', `node-${platform}-${arch}`)

    mkdirSync(runtimeDir, { recursive: true })

    const url = getNodeDownloadUrl(useMirror, version)
    const fileName = url.split('/').pop()!
    const destFile = join(dataDir, 'runtime', fileName)

    this._writeDebugLog(`[DownloadNode] 开始下载 Node, URL: ${url}, Dest: ${destFile}`);

    this._progress('Node.js', `正在下载内置 Node.js ${version}...`, 5)

    await this._downloadFile(url, destFile, (pct, speed) => {
      this._progress('Node.js', `下载中... 速度: ${speed}`, Math.floor(pct * 15))
    })

    this._progress('Node.js', '正在解压缩并配置运行时环境...', 15)
    await this._extractArchive(destFile, join(dataDir, 'runtime'), runtimeDir, fileName)

    try { rmSync(destFile) } catch { }

    // 新解压的 node.exe 可能继承 data 目录的 Low 完整性标签；这里复检并尝试修成 Medium。
    try {
      const integrity = await ensureNodeRuntimeIntegrity(this.configManager.getNodePath(), {
        expectedDataDir: dataDir,
        timeoutMs: 2000
      })
      if (!integrity.ok) {
        this._writeDebugLog(
          `[DownloadNode] 运行时完整性修复失败：${integrity.detail || integrity.level}`
        )
      } else if (integrity.changed) {
        this._writeDebugLog('[DownloadNode] 已将便携 Node 完整性修复为 Medium')
      }
    } catch (error: any) {
      this._writeDebugLog(`[DownloadNode] 运行时完整性检查异常：${error?.message ?? String(error)}`)
    }

    this._writeDebugLog(`[DownloadNode Success] Node.js 解压配置成功，存在状态: ${existsSync(this.configManager.getNodePath())}`);
    this._progress('Node.js', 'Node.js 运行时环境配置成功', 20)
  }

  /**
   * 确保便携 Node 满足给定引擎区间，不满足则自动升级内置运行时。
   *
   * 目标版本优先从镜像索引挑满足区间的最新 LTS；索引不可用或无兼容版本时回退内置
   * 默认版本（仅在它自身也满足区间时有效），避免用户被“请手动升级 Node”卡死。
   */
  private async _ensureNodeRuntimeFor(
    range: string,
    useMirror: boolean
  ): Promise<{ ok: boolean; version?: string; error?: string; upgraded?: boolean }> {
    const nodePath = this.configManager.getNodePath()
    if (!existsSync(nodePath)) {
      return { ok: false, error: 'Node.js 运行时尚未安装，请先完成环境初始化' }
    }

    let current: string
    try {
      const { stdout } = await execAsync(`"${nodePath}" --version`)
      current = stdout.trim()
    } catch (e: any) {
      return { ok: false, error: `读取 Node 版本失败：${e.message}` }
    }
    if (satisfiesNodeRange(current, range)) return { ok: true, version: current }

    const target = await this._pickNodeVersionFor(range, useMirror)
    if (!target) {
      return {
        ok: false,
        version: current,
        error: `新版 OpenClaw 需要 Node ${range}，但镜像源未提供满足条件的版本，请稍后重试或手动指定 Node 版本`
      }
    }

    this._writeDebugLog(`[NodeRange] ${current} 不满足 ${range}，自动升级到 ${target}`)
    this._progress(
      '运行环境',
      `当前 Node ${current} 不满足新版本要求（需要 ${range}），正在自动升级到 ${target}...`,
      10
    )
    const upgraded = await this.updateNodeRuntime({ version: target, useMirror })
    if (!upgraded.success) {
      return {
        ok: false,
        version: current,
        error: `新版 OpenClaw 需要 Node ${range}，自动升级 Node 运行时失败：${upgraded.error || '未知原因'}`
      }
    }
    const after = upgraded.currentVersion ?? target
    if (!satisfiesNodeRange(after, range)) {
      return { ok: false, version: after, error: `升级后 Node ${after} 仍不满足要求 ${range}` }
    }
    return { ok: true, version: after, upgraded: true }
  }

  /**
   * 为给定引擎区间挑选可下载的 Node 版本：最新兼容 LTS 优先；索引不可用或没有
   * 兼容版本时回退到内置默认版本（它本身也必须满足该区间，否则返回 null）。
   */
  private async _pickNodeVersionFor(range: string, useMirror: boolean): Promise<string | null> {
    const bases = useMirror ? MIRRORS.nodeBase : [MIRRORS.nodeBase[1]]
    for (const base of bases) {
      try {
        // 这条查询在更新/初始化的关键路径上，源站卡住会让整个任务无期限挂起
        const resp = await fetch(`${base}/index.json`, {
          signal: AbortSignal.timeout(15_000)
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const list = await resp.json()
        const picked = pickPreferredNodeVersion(list, range)
        if (picked) return picked
      } catch (e: any) {
        this._writeDebugLog(`[NodeRange] 读取 Node 版本索引失败 ${base}: ${e.message}`)
      }
    }
    return satisfiesNodeRange(NODE_VERSION, range) ? NODE_VERSION : null
  }

  /**
   * 安装核心，并在撞到 OpenClaw 的 Node 引擎闸门时自动升级运行时后重试一次。
   *
   * 引擎错误是确定性失败，和镜像源无关：原实现会把它当成「镜像源异常」，
   * 白跑剩下两个源各几分钟才回滚。这里改为先升级 Node 再重装。
   */
  private async _installOpenClawWithNodeRecovery(
    useMirror: boolean,
    mirrorIndex?: number,
    forceOnline = false
  ): Promise<void> {
    try {
      await this._installOpenClaw(useMirror, mirrorIndex, forceOnline)
    } catch (err: any) {
      if (!(err instanceof OpenClawEngineMismatchError)) throw err

      const ensured = await this._ensureNodeRuntimeFor(err.requiredRange, useMirror)
      if (!ensured.ok) {
        throw new Error(
          `新版 OpenClaw 需要 Node ${err.requiredRange}，自动升级内置 Node 运行时失败：${ensured.error || '未知原因'}`
        )
      }

      // 上一轮 npm 可能留下半装目录，清掉重装（更新场景的旧版本在快照里）。
      const openClawDir = join(this.configManager.getDataDir(), 'openclaw')
      for (const p of [join(openClawDir, 'node_modules'), join(openClawDir, 'package-lock.json')]) {
        try {
          if (existsSync(p)) rmSync(p, { recursive: true, force: true })
        } catch (e: any) {
          this._writeDebugLog(`[InstallOpenClaw] 重试前清理失败 ${p}: ${e.message}`)
        }
      }

      this._progress('部署核心', `Node ${ensured.version ?? ''} 已就绪，正在重新部署核心服务...`, 30)
      await this._installOpenClaw(useMirror, mirrorIndex, forceOnline)
    }
  }

  private async _installOpenClaw(useMirror: boolean, mirrorIndex?: number, forceOnline = false): Promise<void> {
    const dataDir = this.configManager.getDataDir();
    const nodePath = this.configManager.getNodePath();

    const nodeBinDir = dirname(nodePath);
    const npmPath = process.platform === 'win32'
      ? join(nodeBinDir, 'npm.cmd')
      : join(nodeBinDir, 'npm');

    const openClawDir = join(dataDir, 'openclaw');
    mkdirSync(openClawDir, { recursive: true });

    let activeRegistry: { name: string; url: string };
    if (!useMirror) {
      activeRegistry = OFFICIAL_REGISTRY;
    } else {
      const currentIdx = mirrorIndex ?? 0;
      if (currentIdx >= DOMESTIC_MIRRORS.length) {
        this._progress('部署核心', '❌ 所有指定镜像源安装均尝试失败！', 100);
        this._writeDebugLog('[InstallOpenClaw Error] 所有镜像源均已尝试，全数失败。');
        throw new Error('渠道及核心依赖安装失败：国内镜像源响应超时，请检查外网连接。');
      }
      activeRegistry = DOMESTIC_MIRRORS[currentIdx];
    }

    this._writeDebugLog(`[InstallOpenClaw] 当前使用的源: ${activeRegistry.name}, 路径: ${activeRegistry.url}`);
    this._writeDebugLog(`[InstallOpenClaw] 准备调用的 npmPath: ${npmPath}, 存在状态: ${existsSync(npmPath)}`);

    if (useMirror && (mirrorIndex ?? 0) > 0) {
      const nodeModulesPath = join(openClawDir, 'node_modules');
      const lockFilePath = join(openClawDir, 'package-lock.json');
      try {
        if (existsSync(nodeModulesPath)) rmSync(nodeModulesPath, { recursive: true, force: true });
        if (existsSync(lockFilePath)) rmSync(lockFilePath, { force: true });
      } catch (cleanupErr: any) {
        this._writeDebugLog(`[Clean Error] 清理残余失败: ${cleanupErr.message}`);
      }
    }

    writeFileSync(
      join(openClawDir, 'package.json'),
      JSON.stringify(clawVersion, null, 2)
    );

    const isOfficial = activeRegistry.url === OFFICIAL_REGISTRY.url;
    // 更新场景强制联网并显式安装 latest，绕过缓存与已装版本判断
    const cacheFlag = forceOnline
      ? '--prefer-online'
      : isOfficial
      ? '--no-cache'
      : '--prefer-offline';
    const explicitLatest = forceOnline
      ? ' openclaw@latest "@tencent-weixin/openclaw-weixin@latest"'
      : '';
    const cmd = `"${npmPath}" install${explicitLatest} --registry ${activeRegistry.url} ${cacheFlag} --no-audit --no-fund`;

    this._writeDebugLog(`[InstallOpenClaw] 最终执行生成的命令行: ${cmd}`);

    this._progress('部署核心', `正在通过 [${activeRegistry.name}] 统一部署核心服务及渠道插件...`, 30);

    let currentPercent = 30;

   const installSuccess = await new Promise<boolean>((resolve, reject) => {
      // 1. 注入环境变量，解决找不到 node 命令的根本问题
      const proc = exec(cmd, {
        cwd: openClawDir,
        env: buildNpmRuntimeEnv({ dataDir, nodeBinDir })
      });

      let lastLine = '';
      // 引擎报错可能出现在任意一段 stderr 里（后面还会跟 npm 的清理告警），
      // 只留最后一行会漏掉，所以保留一小段尾部用于识别。
      let stderrTail = '';
      // 🟢 2. 定义安全的智能解码器
      const decodeChunk = (chunk: any) => {
        try {
          const encoding = process.platform === 'win32' ? 'gbk' : 'utf-8';
          return new TextDecoder(encoding).decode(chunk).trim();
        } catch {
          return chunk.toString().trim();
        }
      };

      // 🟢 3. 正常输出流解码
      proc.stdout?.on('data', (d: any) => {
        lastLine = decodeChunk(d);
        if (currentPercent < 80) {
          currentPercent += 1;
        }
        this._progress('部署核心', `[${activeRegistry.name}] ${lastLine.slice(0, 60)}`, currentPercent);
      });

      // 🟢 4. 错误输出流解码（精准修复点：把原本的 d: string 改为 d: any，并调用解码器）
      proc.stderr?.on('data', (d: any) => {
        lastLine = decodeChunk(d);
        stderrTail = `${stderrTail}\n${lastLine}`.slice(-8192);
        this._writeDebugLog(`[NPM STDERR] ${lastLine}`);
      });

      // 5. spawn 失败兜底：进程根本没起来时 exit 不会触发，必须监听 error，否则 Promise 永不 settle
      proc.on('error', (err) => {
        this._writeDebugLog(`[NPM Spawn Error] 进程启动失败: ${err.message}`);
        reject(new Error(`npm 进程启动失败: ${err.message}`));
      });

      proc.on('exit', (code) => {
        this._writeDebugLog(`[NPM EXIT] 进程退出，退出码 (code): ${code}`);
        if (code === 0) resolve(true);
        else {
          this._writeDebugLog(`[安装失败详细归档] [${activeRegistry.name}] 退出码: ${code}, 截获最后一行提示: ${lastLine}`);

          // Node 引擎不满足是确定性失败：换镜像源只会再失败一次，
          // 先抛给上层升级运行时后重试（见 _installOpenClawWithNodeRecovery）。
          const engineRange = parseRequiredNodeRange(`${lastLine}\n${stderrTail}`);
          if (engineRange) {
            this._writeDebugLog(`[InstallOpenClaw] Node 引擎不满足，跳过镜像重试: 需要 ${engineRange}`);
            reject(new OpenClawEngineMismatchError(engineRange));
            return;
          }

          if (useMirror) {
            const nextIndex = (mirrorIndex ?? 0) + 1;
            if (nextIndex >= DOMESTIC_MIRRORS.length) {
              reject(new Error(`❌ 统一部署失败，底层抛出 (code ${code}): ${lastLine}`))
            } else {
              resolve(false);
            }
          } else {
            reject(new Error(`npm install 运行终止 (code ${code}): ${lastLine}`))
          }
        }
      });
    });

    if (!installSuccess) {
      const nextIdx = (mirrorIndex ?? 0) + 1;
      this._progress('部署核心', `⚠️ 当前镜像源异常，正在为您自动热切换到下一个备用国内源...`, 30);
      return await this._installOpenClaw(true, nextIdx, forceOnline);
    }

    this._progress('部署核心', `核心服务及渠道组件 [${activeRegistry.name}] 同步部署成功`, 85);
    this._ensureOpenClawConfig()
  }

  private async _installBuiltinSkills(): Promise<void> {
    this._progress('装配技能', '正在获取云端技能列表...', 92)
    // 这里不要发 100%：100% 留给最终“完成”事件（携带 done=true），
    // 否则进度条到 100% 但 done 仍为 false，UI 会一直显示“正在拼命装配”。
    try {
      const sync = new SkillSyncService(this.configManager)
      const result = await sync.syncFromRemote({
        externalSignal: this.abortController?.signal,
        onProgress: (stepText, p01) => {
          // p01 ∈ [0,1] 映射到 93~97，98 收尾
          this._progress('装配技能', stepText, 93 + Math.round(p01 * 4))
        }
      })
      this._writeDebugLog(
        `[SkillSync] installed=${result.installed.length} skipped=${result.skipped.length} failed=${result.failed.length}`
      )
      if (result.failed.length > 0) {
        this._progress(
          '装配技能',
          `云端技能同步完成：新装 ${result.installed.length} 个、跳过 ${result.skipped.length} 个、失败 ${result.failed.length} 个`,
          98
        )
      } else {
        this._progress(
          '装配技能',
          `云端技能同步完成：新装 ${result.installed.length} 个、跳过 ${result.skipped.length} 个`,
          98
        )
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err // 用户取消必须上抛，initEnvironment catch 会识别
      // 非致命降级：网络/仓库不可达不影响初始化整体成功，可稍后在技能管理页手动重试
      this._writeDebugLog(`[SkillSync] 非致命失败: ${err?.message || err}`)
      this._progress('装配技能', '云端技能拉取失败，不影响使用，可稍后在技能管理页重试', 98)
    }
  }

  private _ensureOpenClawConfig(): void {
    try {
      const dataDir = this.configManager.getDataDir()
      const configDir = openClawPaths.configDir(dataDir)
      if (!existsSync(configDir)) {
        mkdirSync(configDir, { recursive: true })
      }
      // 仅承担全新安装时的「首文件创建」：不带任何 meta（lastTouchedVersion 等由
      // OpenClaw 官方写入器自动盖戳，显式写会被 config patch 拒绝），也不写已退役的
      // models.timeout（新版 provider 级超时是 timeoutSeconds，由 _syncOpenClawConfig 注入）。
      // 文件一旦存在，后续所有变更都走官方 config patch 通道，这里不再参与。
      // ⚠️ 骨架口径必须与 configManager._syncOpenClawConfig 的首文件分支（892 起）保持一致——
      // 两处都是「首文件创建」的生产者，任一改动都要同步另一边，否则「openclaw.json 被删但
      // 运行时还在」的重建路径会缺节点（历史教训：曾漏掉 channels.openclaw-weixin）。
      const fullSecureConfig = {
        "gateway": {
          "mode": "local",
          "auth": { "mode": "token", "token": GATEWAY_TOKEN },
        },
        "channels": {
          "openclaw-weixin": {
            "enabled": true,
            "provider": "@tencent-weixin/openclaw-weixin",
            "config": {
              "appId": "",
              "appSecret": ""
            }
          }
        },
        "skills": { "entries": {} },
        // v2026.10.x 起插件开关统一挂 plugins.entries.<id>（旧的 plugins.<id> 直挂是非法键）；
        // bonjour 在网关 spawn 时已由 OPENCLAW_DISABLE_BONJOUR 环境变量关闭，不必落配置。
        "plugins": {
          "entries": {
            "openclaw-weixin": { "enabled": true }
          }
        },
      }
      // 与 configManager 首文件分支同口径：没有 legacyWebhook 时带上 webhook 迁移完成标记，
      // 否则装了历史渠道插件的用户每次启动都会重跑 OpenClaw 的 legacy webhook 迁移（约 3 分钟）。
      if (findLegacyWebhookChannels(fullSecureConfig).length === 0) {
        applyWebhookMigrationMarker(fullSecureConfig as unknown as Record<string, unknown>)
      }
      const configContent = JSON.stringify(fullSecureConfig, null, 2)
      const filePath = join(configDir, 'openclaw.json')
      if (!existsSync(filePath)) {
        writeFileSync(filePath, configContent, 'utf-8')
        this._writeDebugLog('[Init Config] 成功生成保底配置文件: openclaw.json');
      }
    } catch (err: any) {
      this._writeDebugLog(`[Init Config Error] 初始化配置文件失败: ${err.message}`);
    }
  }

  private async _downloadFile(
    url: string,
    dest: string,
    onProgress?: (pct: number, speed: string) => void
  ): Promise<void> {
    const response = await fetch(url, { signal: this.abortController?.signal })
    if (!response.ok) throw new Error(`下载失败: HTTP ${response.status}`)
    if (!response.body) throw new Error('下载失败: 响应无内容流')

    const total = Number(response.headers.get('content-length') || 0)
    let downloaded = 0
    let lastTime = Date.now()
    let lastBytes = 0

    // 通过 Transform 流统计已下载字节并节流上报进度，pipeline 自动处理背压与异常销毁
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        downloaded += chunk.length
        const now = Date.now()
        if (now - lastTime > 500) {
          const speed = ((downloaded - lastBytes) / ((now - lastTime) / 1000) / 1024 / 1024).toFixed(1)
          const pct = total ? downloaded / total : 0
          onProgress?.(pct, `${speed} MB/s`)
          lastTime = now
          lastBytes = downloaded
        }
        callback(null, chunk)
      }
    })

    await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(dest))
  }

  private async _extractArchive(file: string, outDir: string, finalDir: string, fileName: string): Promise<void> {
    const platform = process.platform

    if (platform === 'win32' && fileName.endsWith('.zip')) {
      const { default: AdmZip } = await import('adm-zip').catch((e) => {
        this._writeDebugLog(`[Zip Error] 缺少 adm-zip 依赖: ${e.message}`);
        throw new Error('需要 adm-zip 依赖来解压 zip 文件')
      })
      const zip = new AdmZip(file)
      zip.extractAllTo(outDir, true)
      await new Promise(r => setTimeout(r, 500))
      const extracted = join(outDir, fileName.replace('.zip', ''))
      if (existsSync(extracted) && extracted !== finalDir) {
        safeMove(extracted, finalDir)
      }
    } else {
      const flag = fileName.endsWith('.xz') ? 'J' : 'z'
      await execAsync(`tar -x${flag}f "${file}" -C "${outDir}"`)
      const baseName = fileName.replace(/\.(tar\.(gz|xz)|zip)$/, '')
      const extracted = join(outDir, baseName)
      if (existsSync(extracted) && extracted !== finalDir) {
        safeMove(extracted, finalDir)
      }
    }
  }

  private _progress(stage: string, step: string, percent: number, done = false): void {
    const progress: DownloadProgress = { stage, step, percent, done }
    this.emit('progress', progress)
  }

  private _progressError(error: string): void {
    const progress: DownloadProgress = {
      stage: '错误',
      step: error,
      percent: 0,
      done: true,
      error
    }
    this.emit('progress', progress)
  }
}
