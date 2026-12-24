import { app,dialog } from 'electron'
import { join, dirname, basename, resolve, sep } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, renameSync, rmSync } from 'fs'
import AdmZip from 'adm-zip'
import { OFFICIAL_MODEL_PRESETS, toOpenClawProviderKey, pruneReservedOpenClawProviderRefs, isReservedOpenClawProviderKey } from './modelConfig'
import { ModelPresetService, type PresetInfo, type RefreshResult } from './modelPresets'
import { GATEWAY_TOKEN, openClawPaths } from './openClawPaths'
import { ensurePortableNpmrc } from './portableNpmConfig'
import { readDataDirOverride, resolveDataDirWithUsableOverride, validateDataDir } from './dataDirBootstrap'
import { applyOpenClawConfigPatch, buildJsonMergePatch, collectLossyIdArrayReplacePaths, runSerializedOpenClawConfigWrite, type OpenClawPatchResult } from './openClawConfigWriter'
import {
  applyWebhookMigrationMarker,
  ensureWebhookMigrationMarkerFile,
  findLegacyWebhookChannels,
  type EnsureWebhookMarkerResult
} from './openclawWebhookMarker'
import type { ObsidianConfig } from './obsidian/types'
import { isChannelPluginInstalled } from './claw/channelPlugins'
import { buildFeishuChannelPatch } from './claw/feishuChannelConfig'
import type { ChannelPluginKey } from '../../src/types/channels'

/**
 * 技能版本 manifest 的单条记录（skill-manifest.json）。
 * key 为 zip 文件名 stem（与云端 versions.json 的 key 一致，作为唯一锚点）；
 * 磁盘目录名与 openclaw.json skills.entries 的键一律用 actualDir。
 */
export interface SkillManifestEntry {
  /** 安装/更新时的版本号；取不到记 'unknown' */
  version: string
  /** 安装/更新时间（ISO 字符串） */
  installedAt: string
  /** 实际落盘目录名（规范包按 zip 顶层目录名落盘，可能与 key 不同） */
  actualDir: string
}

export interface PresetModel {
  id: string
  name?: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  compat?: Record<string, any>
  [key: string]: any
}

export interface ModelProvider {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  model: string
  enabled: boolean,
  configName: string,
  customModels?: PresetModel[]
  /** Provider 请求超时（秒），写入 openclaw.json 的 models.providers.<id>.timeoutSeconds；国内模型卡顿建议调大 */
  timeoutSeconds?: number
  /** 获取模型列表的接口地址：完整 URL 或路径（如 /models），留空默认 {baseUrl}/models，仅本应用测试/拉取用 */
  modelsListUrl?: string
}

export interface AppConfig {
  activeProvider: string
  providers: ModelProvider[]
  port: number
  autoStart: boolean
  launchOnBoot: boolean
  minimizeToTray: boolean
  /** 退出应用时是否保留网关在后台运行（下次启动直接复用，跳过冷启动） */
  keepGatewayOnQuit: boolean
  closeAction: 'ask' | 'tray' | 'exit'
  useChineseMirror: boolean
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  language: 'zh-CN' | 'en-US'
  theme: string
  themeBase?: string
  themeAccent?: string
  channels?: Record<string, Record<string, unknown>>
  obsidian?: ObsidianConfig
}

const DEFAULT_PROVIDERS: ModelProvider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-flash',
    enabled: true,
    configName: 'DEEPSEEK_DEFAULT_PROVIDERS',
  },
  {
    id: 'volcengine', //
    name: '豆包 (字节跳动)',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: '',
    model: 'doubao-seed-evolving',
    enabled: false,
    configName: 'DOUBAO_ARK_PROVIDERS',
  },
  {
    id: 'volcengine-agent-plan',
    name: '火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiKey: '',
    model: 'ark-code-latest',
    enabled: false,
    configName: 'VOLCENGINE_DEFAULT_PROVIDERS',
  },
  {
    id: 'bailian', // ✅ 保持原样，不改为 qwen
    name: '通义千问 (阿里云)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen4-max',
    enabled: false,
    configName: 'QWEN_DASHSCOPE_PROVIDERS',
  },
  {
    id: 'bailian-token-plan',
    name: '千问百炼 (阿里云)',
    baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    apiKey: '',
    model: 'qwen4-max',
    enabled: false,
    configName: 'QWEN_BAILIAN_DEFAULT_PROVIDERS',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: '',
    model: 'glm-5.4',
    enabled: false,
    configName: 'ZHIPU_DEFAULT_PROVIDERS',
  },
  {
    id: 'kimi',
    name: 'Kimi (月之暗面)',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: '',
    model: 'kimi-k3.1-pro',
    enabled: false,
    configName: 'KIMI_DEFAULT_PROVIDERS',
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    baseUrl: 'https://api.minimax.chat/v1',
    apiKey: '',
    model: 'MiniMax-M4',
    enabled: false,
    configName: 'MINIMAX_DEFAULT_PROVIDERS',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    enabled: false,
    configName: 'SILICONFLOW_DEFAULT_PROVIDERS',
  },
  {
    id: 'longCat',
    name: '美团',
    baseUrl: 'https://api.longcat.chat/openai', 
    apiKey: '',
    model: 'LongCat-2.6-Flash-Preview',
    enabled: false,
    configName: 'LONGCAT_DEFAULT_PROVIDERS',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-6.3-astra',
    enabled: false,
    configName: 'OPENAI_DEFAULT_PROVIDERS',
  },
  {
    id: 'anthropic',
    name: 'Claude (Anthropic)',
    baseUrl: 'https://api.anthropic.com', // 🔧 修正：去掉 /v1，官方标准 BaseUrl 不带
    apiKey: '',
    model: 'claude-fable-5-2',
    enabled: false,
    configName: 'ANTHROPIC_DEFAULT_PROVIDERS',
  },
  {
    id: 'custom',
    name: '自定义',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'ollama',
    model: 'llama3',
    enabled: false,
    configName: 'CUSTOM_DEFAULT_PROVIDERS',
  },
  {
    id: 'volcengine-coding-plan',
    name: '火山方舟 Coding Plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    apiKey: '',
    model: 'ark-code-latest',
    enabled: false,
    configName: 'VOLCENGINE_CODING_PLAN_PROVIDERS',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: '',
    model: 'gemini-helium',
    enabled: false,
    configName: 'GEMINI_DEFAULT_PROVIDERS',
  },
];

// 上一次内置快照的默认模型（2026-12-23 更新前）。老用户 app.json 里保存的旧默认值
// 若已从新快照移除，会落入「激活模型不在预设里 → 补最小 8192/4096 元数据」的降级路径；
// 这里仅在「等于旧默认 + 新预设已没有该模型 + 用户没把它加进 customModels」时迁到新默认。
const PREVIOUS_DEFAULT_MODELS: Record<string, string> = {
  DEEPSEEK_DEFAULT_PROVIDERS: 'deepseek-v4-flash',
  QWEN_DASHSCOPE_PROVIDERS: 'qwen3.7-max',
  QWEN_BAILIAN_DEFAULT_PROVIDERS: 'qwen3.6-plus',
  ZHIPU_DEFAULT_PROVIDERS: 'glm-5.2',
  KIMI_DEFAULT_PROVIDERS: 'kimi-k2.6',
  MINIMAX_DEFAULT_PROVIDERS: 'MiniMax-M3',
  SILICONFLOW_DEFAULT_PROVIDERS: 'deepseek-ai/DeepSeek-V4',
  LONGCAT_DEFAULT_PROVIDERS: 'LongCat-2.0',
  OPENAI_DEFAULT_PROVIDERS: 'gpt-4o-mini',
  ANTHROPIC_DEFAULT_PROVIDERS: 'claude-sonnet-4-6'
}

// 使用深拷贝函数确保默认配置不会被意外修改
const getDeepCopyDefaultConfig = (): AppConfig => ({
  activeProvider: 'deepseek',
  providers: DEFAULT_PROVIDERS.map(p => ({ ...p })),
  port: 3213,
  autoStart: false,
  launchOnBoot: false,
  minimizeToTray: true,
  keepGatewayOnQuit: false,
  closeAction: 'ask',
  useChineseMirror: true,
  logLevel: 'info',
  language: 'zh-CN',
  theme: 'dark'
})

const DEFAULT_CONFIG = getDeepCopyDefaultConfig()

export class ConfigManager {
  private dataDir: string
  private configPath: string
  private config: AppConfig
  private openClawConfigPath: string
  private portableSkillsDir: string
  /** 技能版本 manifest（记录云端同步/导入的技能版本，供更新比对） */
  private skillManifestPath: string
  /** 官方模型预设服务（overlay → 内置快照加载 + 「拉取最新」在线更新） */
  private modelPresets: ModelPresetService
  /** 已保存但本次启动不可用的数据目录覆盖（移动盘未就绪时降级；null=没有覆盖或可用） */
  private dataDirOverrideUnusable: string | null = null
  /** Obsidian MCP 注入器：返回 mcp.servers.obsidian 配置，未启用返回 null */
  private obsidianMcpInjector: (() => Record<string, unknown> | null) | null = null
  /** OpenClaw 对话内语音（tts 块）注入器：返回待写入的 tts 配置，未启用返回 null */
  private openClawTtsInjector: (() => Record<string, unknown> | null | undefined) | null = null

  setObsidianMcpInjector(fn: (() => Record<string, unknown> | null) | null): void {
    this.obsidianMcpInjector = fn
  }

  /**
   * 注入 OpenClaw 	ts 配置块（硬规则 25：语音能力走底座自带通道）。
   * 注入的是非密字段（auto / provider / resourceId / speakerVoice）；
   * **apiKey 故意不进来**——它只存在于 safeStorage，由网关启动时以环境变量注入。
   */
  setOpenClawTtsInjector(fn: (() => Record<string, unknown> | null | undefined) | null): void {
    this.openClawTtsInjector = fn
  }

  constructor() {
    // 确定数据目录
    // 优先级：CLAW_DATA_DIR 环境变量 > data-location 覆盖 > 便携模式 > 默认规则
    // - 覆盖目录：环境初始化页「更改…」写入 <userData>/data-location.json（5.0 新增），
    //   重启后生效；旧数据不会被自动迁移/删除，用户可自行复制
    // - 便携模式：exe 同级存在 data 文件夹时启用（U 盘携带等场景），
    //   数据跟随程序，更新直接替换程序文件即可
    // - 普通安装默认：%APPDATA%\UmiClaw\data（与安装目录分离，
    //   NSIS 更新时会清空安装目录，数据放安装目录内会被删、也容易被其他程序占用卡住更新）
    // - 设置 CLAW_DATA_DIR 可让本地安装版与开发环境共享同一份 data，
    //   便于使用 openclaw（需通过带环境变量的启动脚本运行，避免双实例同时写同一份数据）
    // 注意 userData 的位置由外壳（electron/main/index.ts）在构造本类之前定向，与 dataDir 无关；
    // 因此覆盖文件不会随数据目录搬走，改目录后仍能被读到。
    const userDataDir = app.getPath('userData')
    const portableDataDir = app.isPackaged
      ? join(dirname(app.getPath('exe')), 'data')
      : null
    const candidates = {
      env: process.env.CLAW_DATA_DIR,
      override: readDataDirOverride(userDataDir),
      portable: portableDataDir && existsSync(portableDataDir) ? portableDataDir : null,
      appData: app.isPackaged ? join(app.getPath('appData'), 'UmiClaw', 'data') : null,
      dev: app.isPackaged ? null : join(process.cwd(), 'data')
    }
    // 覆盖目录可能指向已拔出的移动硬盘/U 盘：只按优先级取会让 _ensureDirectories 抛错、
    // 应用直接起不来。这里先校验可用性，不可用就降级到下一优先级（保留覆盖文件，
    // 磁盘恢复后重启即可回到用户选定目录），并把原因留给环境页提示。
    const resolved = resolveDataDirWithUsableOverride(candidates, (dir) => validateDataDir(dir).ok)
    if (resolved.overrideUnusable) {
      this.dataDirOverrideUnusable = resolved.overrideUnusable
      console.warn(
        `[ConfigManager] 已保存的数据目录当前不可用（已临时回退默认目录）：${resolved.overrideUnusable}`
      )
    }
    this.dataDir = resolved.dataDir

    // 设置配置文件路径
    this.configPath = join(this.dataDir, 'config', 'app.json')
    this.openClawConfigPath = openClawPaths.openClawConfig(this.dataDir)
    this.portableSkillsDir = openClawPaths.portableSkillsDir(this.dataDir)
    this.skillManifestPath = openClawPaths.skillManifest(this.dataDir)
    // 初始化目录结构
    this._ensureDirectories()

    // 加载官方模型预设（overlay → 内置快照）。必须先于 _load()：
    // _load 的动态服务商合并依赖预设 meta
    this.modelPresets = new ModelPresetService(this.dataDir)
    this.modelPresets.loadLocal()

    // 加载配置
    this.config = this._load()

    // 便携 npm userconfig：OpenClaw 的插件安装会删掉 env 里的 npm_config_cache，
    // 只有 HOME/.npmrc 能覆盖到真正的 `npm install`（详见 portableNpmConfig.ts）。
    this._refreshPortableNpmrc()

    // 初始同步 OpenClaw 配置（走官方 config patch，需运行时已安装；未安装则跳过，
    // env 初始化完成后由首次网关启动前的同步兜底）。构造函数不能 await，失败仅告警。
    if (existsSync(openClawPaths.nodeBinary(this.dataDir)) && existsSync(openClawPaths.clawJs(this.dataDir))) {
      this.syncOpenClawConfig().catch((err) => {
        console.warn('[ConfigManager] 构造期初始同步 openclaw.json 失败（不阻断使用）:', err?.message || err)
      })
    }
  }

  /**
   * 获取当前配置的深拷贝，防止外部修改内部状态
   */
  getConfig(): AppConfig {
    return JSON.parse(JSON.stringify(this.config))
  }

  /**
   * 保存部分配置更新
   * @param partial 部分配置对象
   * @returns 更新后的完整配置
   */
  async saveConfig(partial: Partial<AppConfig>, opts?: { skipSync?: boolean }): Promise<AppConfig & { openClawSyncOk?: boolean; openClawSyncError?: string; appConfigSavedOk?: boolean; appConfigSaveError?: string }> {
    // 1. 深度合并基础字段
    this.config = {
      ...this.config,
      ...partial,
      // 2. 安全深拷贝处理 providers
      providers: partial.providers
        ? partial.providers.map(p => ({ ...p }))
        : this.config.providers
    }

    // 3. 必须恢复 app.json 本身的持久化写入。落盘失败不能静默——否则前端 toast「已保存」
    //    但 app.json 实际没写进去，重启后用户改动丢失。把失败标志随返回值透出，由 IPC/前端提示。
    const persist = this._persistAppConfig()

    // 4. 同步衍生配置（官方 CLI 校验后写入）。app.json 已落盘（不丢用户设置），但 openclaw.json
    //    可能因 schema 被官方拒绝；不能静默——否则用户以为 key/渠道已生效、实则网关没拿到。
    //    把同步结果随返回值带出，由 IPC/前端提示；启动路径另有 doctor 自愈兼底。
    //    skipSync：纯 UI 偏好（如 closeAction）不进 openclaw.json，无需触发 config patch——
    //    退出路径 fire-and-forget 一次冷启动约 12s 的 spawn、quitApp 不等，留个持有 state 库的孤儿进程。
    let sync: { ok: boolean; error?: string }
    if (opts?.skipSync) {
      sync = { ok: true }
    } else {
      sync = await this.syncOpenClawConfig()
      if (!sync.ok) console.error('[ConfigManager] saveConfig 同步 openclaw.json 被拒:', sync.error)
    }

    return {
      ...this.getConfig(),
      appConfigSavedOk: persist.ok,
      ...(persist.ok ? {} : { appConfigSaveError: persist.error }),
      openClawSyncOk: sync.ok,
      ...(sync.ok ? {} : { openClawSyncError: sync.error })
    }
  }

  /**
   * 持久化 app.json。落盘失败不静默、也不抛异常中断流程，以 { ok, error } 透出由调用方携带。
   * saveConfig / resetConfig 共用，保证「保存」与「重置」走同一套写入 + 失败透出逻辑。
   */
  private _persistAppConfig(): { ok: boolean; error?: string } {
    try {
      writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf-8')
      // 「国内镜像」开关可能刚被保存：同步刷新 .npmrc 的 registry/cache。
      this._refreshPortableNpmrc()
      return { ok: true }
    } catch (err) {
      const error = (err as Error)?.message || String(err)
      console.error('[ConfigManager] 保存 app.json 失败:', err)
      return { ok: false, error }
    }
  }

  /** 幂等刷新便携 npm userconfig（失败只告警：它只影响 npm 拉包，不影响应用启动）。 */
  private _refreshPortableNpmrc(): void {
    const result = ensurePortableNpmrc(this.dataDir, {
      useChineseMirror: this.config.useChineseMirror !== false
    })
    if (!result.ok) {
      console.warn('[ConfigManager] 写便携 .npmrc 失败（npm 可能仍写用户级缓存）:', result.error)
    }
  }

  /**
   * 重置配置为默认值
   */
  async resetConfig(): Promise<AppConfig & { openClawSyncOk?: boolean; openClawSyncError?: string; appConfigSavedOk?: boolean; appConfigSaveError?: string }> {
    this.config = getDeepCopyDefaultConfig()
    // 恢复默认不丢「拉取最新」带来的动态服务商（DEFAULT_CONFIG 是静态快照，不含动态项）
    this._appendDynamicPresetProviders(this.config.providers)
    // 「重置」语义应为持久化：仅改内存 + 同步网关会导致重启后 UI 回到旧值、两边对不上。
    // 与 saveConfig 同一套落盘 + 失败透出逻辑；落盘失败随返回值透出，由 IPC/前端提示。
    const persist = this._persistAppConfig()
    // 同步失败不静默，把状态随返回值透出，由 IPC/前端像保存一样提示警告
    const sync = await this.syncOpenClawConfig()
    if (!sync.ok) console.error('[ConfigManager] resetConfig 同步 openclaw.json 被拒:', sync.error)
    return {
      ...this.getConfig(),
      appConfigSavedOk: persist.ok,
      ...(persist.ok ? {} : { appConfigSaveError: persist.error }),
      openClawSyncOk: sync.ok,
      ...(sync.ok ? {} : { openClawSyncError: sync.error })
    }
  }

  getDataDir(): string {
    return this.dataDir
  }

  /** 已保存但本次启动不可用的覆盖目录（供环境页提示「磁盘未就绪，已临时回退」） */
  getDataDirOverrideUnusable(): string | null {
    return this.dataDirOverrideUnusable
  }

  /**
   * 启动网关前兜底补齐 legacy webhook 迁移完成标记（OpenClaw 对外部管理配置的官方要求）。
   *
   * 为什么应用要自己写：OpenClaw 只在迁移**无 warning** 时记录
   * `meta.migrations.webhookListeners`；而迁移需要动态加载 telegram/feishu/msteams/
   * nextcloud-talk 的插件 doctor 契约，在 Windows 上可能因符号链接权限/文件占用失败
   * （EPERM symlink / copy path changed）→ 标记永远写不进去 → 每次启动重跑约 3 分钟。
   *
   * 幂等 + 可回滚：已带标记时零写入；需要补写时先备份原文件
   * （`openclaw.json.webhook-marker-bak.<时间戳>`），再临时文件原子替换。
   */
  async ensureWebhookMigrationMarker(): Promise<EnsureWebhookMarkerResult> {
    // 与官方 config patch 共用同一条「按 config 路径串行」的写入队列，
    // 避免 read→modify→write 与 patch 的读/写交错导致 lost update（覆盖标记或用户配置）。
    return runSerializedOpenClawConfigWrite(this.openClawConfigPath, () =>
      ensureWebhookMigrationMarkerFile(this.openClawConfigPath)
    )
  }

  /**
   * 按需在 openclaw.json 里启用一个「已安装」插件（走官方 config patch 通道）。
   *
   * 为什么需要它（QQ 扫码登录死锁）：OpenClaw 的 `channels login --channel <id>`
   * 只认**已加载**的渠道插件；`plugins.entries.<id>.enabled = false` 时它把该渠道
   * 当成未安装，转而现场从 npm 装（用户级 npm-cache 不可写时必然 EPERM），最后报
   * 「Channel "xxx" does not support login」。而本应用原逻辑只在拿到凭据后才写
   * enabled=true —— 扫码拿凭据又必须先启用插件，形成死锁。
   *
   * 只写 enabled 一个键：已启用时读文件直接返回（零 spawn），未启用才走官方
   * config patch（schema 校验 + 原子写 + meta 由官方盖戳）。
   */
  async ensureOpenClawPluginEnabled(
    pluginId: string
  ): Promise<{ ok: boolean; alreadyEnabled: boolean; error?: string }> {
    const cfg = this._readOpenClawConfig(null, (e) =>
      console.warn('[ConfigManager] 读取 openclaw.json 失败，无法判断插件启用态:', e)
    )
    if (!cfg || typeof cfg !== 'object') {
      return { ok: false, alreadyEnabled: false, error: 'openclaw.json 不存在或无法解析' }
    }
    const plugins = (cfg as Record<string, any>).plugins
    if (plugins && typeof plugins === 'object' && plugins.enabled === false) {
      return {
        ok: false,
        alreadyEnabled: false,
        error: 'OpenClaw 插件系统已被全局关闭（plugins.enabled=false），请先恢复插件系统后再试'
      }
    }
    // allow/deny 是加载闸门（OpenClaw enablePluginInConfig 同口径）：只写 entry.enabled
    // 会被它们拦住，导致「patch 成功但插件仍不加载」的假成功。
    // OpenClaw 会把 plugin id 归一化成小写后再比对，这里同口径，避免大小写差异漏判。
    const normalizedId = pluginId.trim().toLowerCase()
    const allow = Array.isArray(plugins?.allow)
      ? plugins.allow.map((id: unknown) => String(id).trim().toLowerCase())
      : []
    const deny = Array.isArray(plugins?.deny)
      ? plugins.deny.map((id: unknown) => String(id).trim().toLowerCase())
      : []
    if (deny.includes(normalizedId)) {
      return {
        ok: false,
        alreadyEnabled: false,
        error: `插件 ${pluginId} 在 plugins.deny 黑名单里，需先从黑名单移除`
      }
    }
    if (allow.length > 0 && !allow.includes(normalizedId)) {
      return {
        ok: false,
        alreadyEnabled: false,
        error: `插件 ${pluginId} 不在 plugins.allow 白名单里，需先加入白名单`
      }
    }
    const entries =
      plugins && typeof plugins === 'object' && plugins.entries && typeof plugins.entries === 'object'
        ? plugins.entries
        : undefined
    const existing = entries ? entries[pluginId] : undefined
    if (existing && typeof existing === 'object' && existing.enabled === true) {
      return { ok: true, alreadyEnabled: true }
    }

    const result = await applyOpenClawConfigPatch(this.dataDir, {
      plugins: { entries: { [pluginId]: { enabled: true } } }
    })
    if (!result.ok) {
      return {
        ok: false,
        alreadyEnabled: false,
        error: result.error || 'openclaw config patch 启用插件失败'
      }
    }
    return { ok: true, alreadyEnabled: false }
  }

  /**
   * 只读返回 openclaw.json 的 channels 节点（网关真实运行时配置）。
   *
   * 与 getConfig().channels 不同：后者是 app.json 里 UI 表单的副本，只有 feishu 会被
   * _syncOpenClawConfig 注入到 openclaw.json；插件型渠道（如扫码接入的企微机器人）只
   * 存在于 openclaw.json。文件缺失/损坏/BOM 时返回空对象，绝不抛错。
   */
  getOpenClawChannels(): Record<string, Record<string, unknown>> {
    const cfg = this._readOpenClawConfig(null, (e) =>
      console.warn('[ConfigManager] 读取 openclaw.json channels 失败:', e)
    )
    const channels = cfg?.channels
    return channels && typeof channels === 'object' ? channels : {}
  }

  /**
   * 受管渠道插件是否完整安装（统一走 claw/channelPlugins 的注册表判定）。
   *
   * 为什么不用「目录名前缀」：安装回滚/半拷贝会留下空项目目录，旧判定会误以为已安装，
   * 于是把 channels.<id> 写进 openclaw.json，网关启动时以 unknown channel id 拒绝整份配置。
   * 读目录失败一律当未安装：宁可不写，也不能把网关写坏。
   */
  private _isManagedChannelPluginInstalled(key: ChannelPluginKey): boolean {
    try {
      return isChannelPluginInstalled(dirname(this.openClawConfigPath), key)
    } catch {
      return false
    }
  }

  /**
   * 同步 openclaw.json，供启动流程在 spawn 前调用，确保凭证/模型/渠道是最新的。
   * 内部等价于 _syncOpenClawConfig，对外暴露一个稳定入口，避免 clawManager 重复实现。
   *
   * @param opts.reloadFromDisk doctor --fix 就地收敛了 openclaw.json 之后，内存里的 this.config
   *   仍是加载时的旧快照；直接重试会基于旧快照重算 merge patch，把 doctor 刚修掉的退役键/旧结构
   *   重新写回去（doctor 白跑，下次启动再次触发 exit 78）。传 true 时先 `this.config = this._load()`
   *   重读 app.json 使内存快照刷新，再基于最新快照计算补丁。
   *   说明：doctor 只收敛 openclaw.json、不碰 app.json；这里重读 app.json 是防御性刷新（万一外部
   *   工具/手改也动了 app.json），常规同步不要开。
   */
  async syncOpenClawConfig(
    opts?: { reloadFromDisk?: boolean }
  ): Promise<{ ok: boolean; error?: string; kind?: 'rejected' | 'timeout' | 'process' }> {
    if (opts?.reloadFromDisk) {
      try {
        this.config = this._load()
      } catch (err) {
        console.warn('[ConfigManager] sync 前重读磁盘配置失败，沿用内存快照:', (err as Error)?.message || err)
      }
    }
    return this._syncOpenClawConfig()
  }

  /**
   * 「拉取最新」：从 Gitee 上游拉取最新官方模型预设并立即生效（无需重启）。
   * 成功后把新增的动态服务商合并进 providers：有新增则 saveConfig({}) 持久化并
   * 同步 openclaw.json；无新增（仅模型更新）也重写 openclaw.json，让已填 key 的
   * provider 立即拿到新模型列表。失败时本地数据分毫不动。
   */
  async refreshModelPresets(): Promise<RefreshResult> {
    const result = await this.modelPresets.fetchLatest()
    if (result.success) {
      const added = this._appendDynamicPresetProviders(this.config.providers)
      if (added.length) {
        // saveConfig({}) 会把当前 providers 落盘并触发官方 config patch 同步
        await this.saveConfig({})
        result.addedProviders = added
      } else {
        await this.syncOpenClawConfig()
      }
    }
    return result
  }

  /** 预设来源信息（overlay / 内置快照 / 空），供配置页展示 */
  getModelPresetsInfo(): PresetInfo {
    return this.modelPresets.getInfo()
  }

  /**
   * 把预设 meta 中的动态服务商追加进 providers 列表（幂等，两条 _load 返回路径与
   * resetConfig 共用）。只新增：同 configName 或同 id 已存在时跳过，
   * 永不覆盖用户已填 key 的行；持久化由调用方在 this.config 就绪后负责。
   * @returns 本次实际新增的 [providerId, label] 列表
   */
  private _appendDynamicPresetProviders(providers: ModelProvider[]): Array<{ id: string; label: string }> {
    const meta = this.modelPresets.getMeta()
    const added: Array<{ id: string; label: string }> = []
    for (const [configName, m] of Object.entries(meta)) {
      if (providers.some((p) => p.configName === configName || p.id === m.providerId)) continue
      const body = OFFICIAL_MODEL_PRESETS[configName]
      if (!body || !Array.isArray(body.models)) continue
      providers.push({
        id: m.providerId,
        name: m.label,
        baseUrl: String(body.baseUrl || ''),
        apiKey: '',
        model: body.models[0]?.id ? String(body.models[0].id) : '',
        enabled: false,
        configName,
      })
      added.push({ id: m.providerId, label: m.label })
    }
    return added
  }

  /**
   * 解析 provider 请求超时（秒）：合法正数采用用户值（上限 86400/天），
   * 无效或未填时默认 900 秒（15 分钟）。主路径与预设缺失的 fallback 路径共用，
   * 保证两种情况下写入 openclaw.json 的超时行为一致。
   */
  private _resolveTimeoutSeconds(p: ModelProvider): number {
    const timeoutSeconds = Number(p.timeoutSeconds)
    return Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? Math.min(Math.round(timeoutSeconds), 86400)
      : 900
  }

  /**
   * 把用户自定义模型合并进预设模型列表（去重，自定义覆盖同 id 预设）。
   * 同时做 OpenClaw model schema 规范化：name 缺失/空白用 id 兜底；
   * input/contextWindow/maxTokens/cost 缺失补最小合法默认，避免自定义模型
   * 被网关 Zod 校验拒绝（仅补缺失项，用户显式值保留）。
   */
  private _mergeCustomModels(baseModels: any[], customModels?: PresetModel[]): any[] {
    const merged = Array.isArray(baseModels) ? baseModels.map((m) => ({ ...m })) : []
    if (!Array.isArray(customModels)) return merged
    for (const rawCm of customModels) {
      if (!rawCm || !rawCm.id) continue
      const cm = {
        input: ['text'],
        contextWindow: 8192,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...rawCm,
        name: (rawCm.name && String(rawCm.name).trim()) ? rawCm.name : rawCm.id,
      }
      const idx = merged.findIndex((m: any) => m && m.id === cm.id)
      if (idx >= 0) {
        merged[idx] = { ...merged[idx], ...cm }
      } else {
        merged.push(cm)
      }
    }
    return merged
  }

  /**
   * 读取 modelConfig.ts 中某个服务商的官方预设模型列表
   * @param configName 例如 'DEEPSEEK_DEFAULT_PROVIDERS'
   * @returns 模型数组 [{ id, name, contextWindow, maxTokens, input, reasoning }]
   */
  getPresetModels(configName: string): Array<Record<string, any>> {
    const preset = OFFICIAL_MODEL_PRESETS[configName]
    if (!preset || !Array.isArray(preset.models)) {
      return []
    }
    return JSON.parse(JSON.stringify(preset.models))
  }

  getNodePath(): string {
    return openClawPaths.nodeBinary(this.dataDir)
  }

  /**
   * 安全读取并解析 openclaw.json；文件不存在或解析失败时返回传入的兜底对象
   * @param fallback 读取失败时返回的兜底配置
   * @param onError 解析失败时的可选日志回调
   */
  /**
   * Read and parse openclaw.json, tolerating a UTF-8 BOM prefix.
   * Some editors (e.g. Windows Notepad) or external writers may prepend a BOM,
   * which makes JSON.parse throw "Unexpected token". Strip it defensively.
   */
  private _parseOpenClawJsonRaw(): any {
    let text = readFileSync(this.openClawConfigPath, 'utf-8')
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1)
    }
    return JSON.parse(text)
  }
  private _readOpenClawConfig(fallback: any, onError?: (e: unknown) => void): any {
    if (!existsSync(this.openClawConfigPath)) {
      return fallback
    }
    try {
      const parsed = this._parseOpenClawJsonRaw()
      if (parsed && typeof parsed === 'object') {
        return parsed
      }
    } catch (e) {
      onError?.(e)
    }
    return fallback
  }

  /**
   * 解析 SKILL.md 的 YAML Front Matter，返回顶层标量字段（只读，绝不写文件）。
   * 旧的单行正则只认 `key: value` 一种写法，以下情况全部会「读不出来」：
   * - description 用双引号/单引号且跨行（含 \"、\\ 转义，单引号 '' 转义）
   * - block scalar：`description: >-` 或 `|` 后续若干缩进行折叠
   * - plain 标量跨行续行、值尾带 ` #` 行内注释
   * - BOM、分隔行尾部空白、CRLF
   * 只解析顶层（无缩进）key: value；嵌套 map/list 行跳过。
   * 起始分隔符必须是文件第一行（前面不放宽空行，否则正文里偶然出现的 --- 会被误判）；
   * 结束分隔符缺失时容错解析到文件末尾。任何异常返回 {}。
   */
  private _parseFrontMatter(content: string): Record<string, string> {
    let text = content
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const head = text.match(/^---[ \t]*\r?\n/)
    if (!head) return {}
    const rest = text.slice(head[0].length)
    const end = rest.match(/\r?\n---[ \t]*(?:\r?\n|$)/)
    const block = end ? rest.slice(0, end.index) : rest

    const fields: Record<string, string> = {}
    const lines = block.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      // 只认顶层（无缩进）的 key: 形式；嵌套行/注释行/列表项自然跳过
      const kv = line.match(/^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$/)
      if (!kv) continue
      const key = kv[1]
      const raw = kv[2] ?? ''
      if (raw === '') {
        fields[key] = ''
        continue
      }

      if (raw.startsWith('"')) {
        // 双引号标量：行内没有未转义闭合引号就续接后续行
        let buf = raw.slice(1)
        let j = i
        while (!this._doubleQuoteClosed(buf) && j + 1 < lines.length) {
          j++
          buf += '\n' + lines[j]
        }
        fields[key] = this._decodeDoubleQuoted(buf)
        i = j
        continue
      }

      if (raw.startsWith("'")) {
        // 单引号标量：'' 是 YAML 转义的单引号
        let buf = raw.slice(1)
        let j = i
        while (!this._singleQuoteClosed(buf) && j + 1 < lines.length) {
          j++
          buf += '\n' + lines[j]
        }
        fields[key] = this._decodeSingleQuoted(buf)
        i = j
        continue
      }

      // block scalar：> / | 后可带 chomping 指示符 -/+/空
      const blockScalar = raw.match(/^([>|])([+-]?)[ \t]*$/)
      if (blockScalar) {
        const gathered: string[] = []
        let j = i + 1
        while (j < lines.length) {
          const l = lines[j]
          // 空行属于 block；非空且不缩进 → block 结束
          if (l.trim() !== '' && !/^\s/.test(l)) break
          gathered.push(l)
          j++
        }
        fields[key] = this._decodeBlockScalar(
          gathered,
          blockScalar[1] as '>' | '|',
          blockScalar[2] as '' | '-' | '+'
        )
        i = j - 1
        continue
      }

      // plain 标量：剥行内注释；后续缩进的非空行是续行，折叠为空格
      let value = this._stripInlineYamlComment(raw)
      let j = i + 1
      while (j < lines.length && /^\s+\S/.test(lines[j])) {
        value += ' ' + this._stripInlineYamlComment(lines[j].trim())
        j++
      }
      fields[key] = value.trim()
      i = j - 1
    }
    return fields
  }

  /** 从 front-matter 中取单个字段；空值/未出现返回 undefined */
  private _parseFrontMatterField(content: string, field: string): string | undefined {
    const value = this._parseFrontMatter(content)[field]
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }

  /** buf（已去掉开头引号）中是否存在未被反斜杠转义的闭合双引号 */
  private _doubleQuoteClosed(buf: string): boolean {
    for (let k = 0; k < buf.length; k++) {
      if (buf[k] === '\\') {
        k++
        continue
      }
      if (buf[k] === '"') return true
    }
    return false
  }

  /** buf（已去掉开头引号）中是否存在闭合单引号（'' 为转义，不算闭合） */
  private _singleQuoteClosed(buf: string): boolean {
    for (let k = 0; k < buf.length; k++) {
      if (buf[k] === "'") {
        if (buf[k + 1] === "'") {
          k++
          continue
        }
        return true
      }
    }
    return false
  }

  /**
   * 解码双引号标量内容（到闭合引号为止）：
   * 常见转义 \n \t \r \" \\；行尾反斜杠为续行（吞掉换行）；
   * 裸换行折叠为空格（CRLF 算一个）。水平连续空白压缩。
   */
  private _decodeDoubleQuoted(buf: string): string {
    let out = ''
    for (let k = 0; k < buf.length; k++) {
      const ch = buf[k]
      if (ch === '"') break
      if (ch === '\\') {
        const n = buf[k + 1]
        if (n === undefined) break
        if (n === 'n') out += '\n'
        else if (n === 't') out += '\t'
        else if (n === 'r') out += '\r'
        else if (n === '"') out += '"'
        else if (n === '\\') out += '\\'
        else if (n === '\n') {
          /* 续行：吞掉换行 */
        } else if (n === '\r') {
          if (buf[k + 2] === '\n') k++
        } else {
          out += n // 未列举的转义保守保留原字符
        }
        k++
      } else if (ch === '\r' || ch === '\n') {
        out += ' '
        if (ch === '\r' && buf[k + 1] === '\n') k++
      } else {
        out += ch
      }
    }
    return out.replace(/[ \t]+/g, ' ').trim()
  }

  /** 解码单引号标量内容：'' → '；裸换行折叠为空格 */
  private _decodeSingleQuoted(buf: string): string {
    let out = ''
    for (let k = 0; k < buf.length; k++) {
      const ch = buf[k]
      if (ch === "'") {
        if (buf[k + 1] === "'") {
          out += "'"
          k++
          continue
        }
        break
      }
      if (ch === '\r' || ch === '\n') {
        out += ' '
        if (ch === '\r' && buf[k + 1] === '\n') k++
      } else {
        out += ch
      }
    }
    return out.replace(/[ \t]+/g, ' ').trim()
  }

  /**
   * 解码 block scalar。缩进取第一非空行的前导空白长度，统一去掉。
   * | 保留换行；> 把相邻非空行折叠为空格、空行产生换行（空行连续则保留段落间隔）。
   * chomping（-/+/空）只影响尾部换行数——返回前整体 trim，差异对最终值无影响，
   * 参数保留以便对齐 YAML 语义。
   */
  private _decodeBlockScalar(
    gathered: string[],
    style: '>' | '|',
    _chomping: '' | '-' | '+'
  ): string {
    let indent = -1
    for (const l of gathered) {
      if (l.trim() !== '') {
        indent = (l.match(/^[ \t]*/) as RegExpMatchArray)[0].length
        break
      }
    }
    if (indent < 0) return ''
    const body = gathered.map((l) => (l.trim() === '' ? '' : l.slice(indent)))
    if (style === '|') {
      return body.join('\n').replace(/^\n+/, '').trim()
    }
    let out = ''
    let started = false
    let prevBlank = false
    for (const l of body) {
      if (l === '') {
        if (started) {
          out += '\n'
          prevBlank = true
        }
        continue
      }
      if (!started) {
        out = l
        started = true
      } else if (prevBlank) {
        out += l
        prevBlank = false
      } else {
        out += ' ' + l
      }
    }
    return out.trim()
  }

  /** 剥掉 plain 标量的行内注释：YAML 注释必须以 # 开头且位于行首或空白之后 */
  private _stripInlineYamlComment(s: string): string {
    const at = s.search(/(?:^|\s)#/)
    return at >= 0 ? s.slice(0, at) : s
  }

  /**
   * Atomically write text to a path: write to a temp file then rename over the target.
   * Prevents readers from seeing a half-written file and reduces multi-writer races.
   */
  private _atomicWriteFileSync(targetPath: string, content: string): void {
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmpPath, content, 'utf-8')
    try {
      renameSync(tmpPath, targetPath)
    } catch (renameErr) {
      // 某些文件系统（exFAT/FAT32 等）对「rename 覆盖已存在文件」支持不佳，回退为直接写目标文件。
      // 回退写入成功即视为整体成功——不再抛出 rename 错误，否则调用方会误判「同步失败」而文件其实已落盘。
      try {
        writeFileSync(targetPath, content, 'utf-8')
      } finally {
        try { if (existsSync(tmpPath)) { renameSync(tmpPath, `${tmpPath}.stale`) } } catch { /* ignore */ }
      }
    }
  }

  /**
   * 确保所有必要的目录存在
   */
  private _ensureDirectories(): void {
    const dirs = [
      this.dataDir,
      join(this.dataDir, 'config'),
      openClawPaths.configDir(this.dataDir),
      this.portableSkillsDir,
      join(this.dataDir, 'logs')
    ]

    for (const dir of dirs) {
      if (!existsSync(dir)) {
        try {
          mkdirSync(dir, { recursive: true })
        } catch (err) {
          console.error(`[ConfigManager] 创建目录失败: ${dir}`, err)
          // 如果关键目录创建失败，可能需要抛出错误或采取降级策略
          throw new Error(`Failed to create directory: ${dir}`)
        }
      }
    }
  }

  /**
   * 加载配置
   */
  private _load(): AppConfig {
    try {
      if (existsSync(this.configPath)) {
        const raw = readFileSync(this.configPath, 'utf-8')
        const saved = JSON.parse(raw) as Partial<AppConfig>

        // 验证基本结构，防止损坏的 JSON 导致崩溃
        if (!saved || typeof saved !== 'object') {
          throw new Error('Invalid config format')
        }

        // 合并默认值
        // 优化：增加对 saved.providers 元素的类型检查，防止脏数据导致崩溃
        const savedProviders = Array.isArray(saved.providers) ? saved.providers : []

        const mergedProviders = DEFAULT_PROVIDERS.map((def) => {
          const saved_p = savedProviders.find((p: any) => p && typeof p === 'object' && p.id === def.id)
          // 如果找到保存的配置且是对象，则合并，否则使用默认值
          if (!saved_p) return def
          const merged = { ...def, ...saved_p }
          const legacyDefault = PREVIOUS_DEFAULT_MODELS[def.configName]
          if (
            legacyDefault &&
            merged.configName === def.configName &&
            merged.model === legacyDefault &&
            merged.model !== def.model
          ) {
            const preset = OFFICIAL_MODEL_PRESETS[def.configName]
            const presetHasModel =
              Array.isArray(preset?.models) && preset.models.some((m: any) => m?.id === merged.model)
            const customHasModel =
              Array.isArray(saved_p.customModels) &&
              saved_p.customModels.some((m: any) => m?.id === merged.model)
            if (!presetHasModel && !customHasModel) merged.model = def.model
          }
          return merged
        })
        // 追加保存了但不在 DEFAULT_PROVIDERS 里的 provider（例如「拉取最新」带来的
        // 新服务商）：否则重启时会被下面的默认合并静默丢弃，用户已填的 apiKey 随之丢失。
        // 只复活预设 meta 中仍存在的官方动态服务商（configName 或 providerId 命中），
        // 避免历史版本遗留的已下线 provider（UI 无删除入口）被静默永久带回列表
        const presetMeta = this.modelPresets.getMeta()
        const metaProviderIds = new Set(Object.values(presetMeta).map((m) => m.providerId))
        for (const sp of savedProviders) {
          if (!sp || typeof sp !== 'object') continue
          if (typeof sp.id !== 'string' || !sp.id) continue
          if (typeof sp.name !== 'string') continue
          const isDynamicPreset =
            (typeof sp.configName === 'string' && Object.prototype.hasOwnProperty.call(presetMeta, sp.configName)) ||
            metaProviderIds.has(sp.id)
          if (!isDynamicPreset) continue
          if (!mergedProviders.some((p) => p.id === sp.id)) {
            mergedProviders.push(sp as ModelProvider)
          }
        }
        // 合并「拉取最新」带来的动态服务商（幂等；只新增，永不覆盖已填 key 的行）
        this._appendDynamicPresetProviders(mergedProviders)
        return {
          ...DEFAULT_CONFIG,
          ...saved,
          providers: mergedProviders
        }
      }
    } catch (err) {
      console.warn('[ConfigManager] 加载配置失败，使用默认配置', err)
      // 备份损坏的文件以便调试
      try {
        const backupPath = `${this.configPath}.bak.${Date.now()}`
        if (existsSync(this.configPath)) {
          // 修复：使用导入的 copyFileSync 而不是动态 require
          copyFileSync(this.configPath, backupPath)
          console.log(`[ConfigManager] 已备份损坏的配置文件至: ${backupPath}`)
        }
      } catch (e) {
        // 忽略备份失败
        console.error('[ConfigManager] 备份配置文件失败', e)
      }
    }

    // 返回全新的默认配置副本
    const defaults = getDeepCopyDefaultConfig()
    this._appendDynamicPresetProviders(defaults.providers)
    return defaults
  }

  /**
   * 同步更新 OpenClaw 配置。
   *
   * 写入通道：既有文件一律走官方 CLI `openclaw config patch`（openClawConfigWriter），
   * 由官方写入器做整份 schema 校验 + 旧键迁移 + meta 自动盖戳；本方法只负责计算
   * 「原配置 → 目标配置」的最小 merge patch。全新安装、文件尚不存在时才直接落首文件骨架。
   */
private async _syncOpenClawConfig(): Promise<{ ok: boolean; error?: string; kind?: 'rejected' | 'timeout' | 'process' }> {
  try {
    const workspacePath = join(openClawPaths.configDir(this.dataDir), 'workspace')

    let existingConfig: any = {
      agents: { defaults: {} },
      gateway: { mode: "local", auth: { mode: "token", token: GATEWAY_TOKEN } },
      // 与 downloadManager._ensureOpenClawConfig 的首文件骨架保持同一口径（gateway/skills/plugins/
      // channels.openclaw-weixin 一致；本处额外带 agents/models/wizard 基础骨架）。两处都是「首文件创建」
      // 的生产者，关键节点（尤其 channels.openclaw-weixin）任一改动要同步另一边，否则「openclaw.json
      // 被删但运行时还在」的重建路径会缺节点（历史教训：曾漏掉 channels.openclaw-weixin）。
      channels: {
        "openclaw-weixin": {
          enabled: true,
          provider: "@tencent-weixin/openclaw-weixin",
          config: { appId: "", appSecret: "" }
        }
      },
      plugins: { entries: { "openclaw-weixin": { "enabled": true } } },
      skills: { entries: {} },
      wizard: {
        "lastRunAt": new Date().toISOString(),
        "lastRunVersion": "2026.6.8",
        "lastRunCommand": "doctor",
        "lastRunMode": "local"
      }
    }

    // 读取已有 openclaw.json：只读一次并复用解析结果，避免「守卫读一遍、兜底再读一遍」之间的
    // TOCTOU 窗口——若文件在两次读之间被截断，守卫通过而兜底返回骨架，反而会用骨架覆盖真实配置
    // （正是守卫想防的 clobber）。
    let parsedExisting: any = null
    if (existsSync(this.openClawConfigPath)) {
      try {
        parsedExisting = this._parseOpenClawJsonRaw()
        if (!parsedExisting || typeof parsedExisting !== 'object') parsedExisting = null
      } catch (parseErr) {
        console.error('[ConfigManager] openclaw.json parse failed; skip sync to avoid overwriting config with skeleton', parseErr)
        // 确定性的配置损坏（非法 JSON）：doctor --fix 是官方收敛入口，归为 rejected
        // 让启动链路走 doctor，而不是当成瞬时失败带病拉起网关。
        return {
          ok: false,
          kind: 'rejected',
          error: 'openclaw.json 解析失败，已跳过同步以免骨架覆盖真实配置'
        }
      }
    }
    // 变更前留底：existingConfig 必须是 parsedExisting 的深拷贝，而非同一引用。
    // 否则后续所有原地变更都直接落在 parsedExisting 上，最后 buildJsonMergePatch(parsedExisting,
    // existingConfig) 是同引用自比较、diff 恒为 null → 跳过 spawn 返回 ok:true，既有安装的同步
    // 全部空操作（改 key/超时/渠道/退役键剥离都进不了 openclaw.json，却提示已同步）。
    // 数据源自 JSON 反序列化，structuredClone 安全。
    existingConfig = parsedExisting ? structuredClone(parsedExisting) : existingConfig

    // ----- 保证基础骨架存在 -----
    existingConfig.agents = existingConfig.agents || {}
    existingConfig.agents.defaults = existingConfig.agents.defaults || {}
    existingConfig.agents.defaults.workspace = workspacePath
    existingConfig.agents.defaults.models = existingConfig.agents.defaults.models || {}

    existingConfig.gateway = existingConfig.gateway || {}
    existingConfig.gateway.mode = "local"
    existingConfig.gateway.auth = existingConfig.gateway.auth || {}
    existingConfig.gateway.auth = {
      ...existingConfig.gateway.auth,
      mode: "token",
      token: GATEWAY_TOKEN
    }

    // ----- Gateway HTTP 端点开关（Commit 01：默认化 + 老用户迁移）-----
    // 实测：`gateway.http.endpoints.chatCompletions.enabled` 是 OpenAI 兼容面
    // （`GET /v1/models` / `POST /v1/chat/completions`）的总开关，默认 **false**
    // （关闭时 `/v1/models` → 404），且 `reloadKind = hot`（改完无需重启网关）。
    // 3.0 的 AI 调用链全部依赖它，所以由应用自己在这里写默认值——
    // 这正是配置生成与同步的唯一入口，新装与老用户（原本没有 http 段）同一条路径覆盖。
    // 幂等：只写这一个叶子键；`gateway` 段其余字段（含用户自加的）一律保留。
    existingConfig.gateway.http = existingConfig.gateway.http || {}
    existingConfig.gateway.http.endpoints = existingConfig.gateway.http.endpoints || {}
    const existingChatCompletions = existingConfig.gateway.http.endpoints.chatCompletions
    existingConfig.gateway.http.endpoints.chatCompletions = {
      ...(existingChatCompletions && typeof existingChatCompletions === 'object'
        ? existingChatCompletions
        : {}),
      enabled: true
    }

    existingConfig.models = existingConfig.models || {}
    existingConfig.models.mode = "merge"
    existingConfig.models.providers = existingConfig.models.providers || {}

    existingConfig.skills = existingConfig.skills || {}
    existingConfig.skills.entries = existingConfig.skills.entries || {}

    // ----- 🔥 核心改动：遍历 providers，使用 configName 从 OFFICIAL_MODEL_PRESETS 获取配置 -----
    const allProviders = this.config.providers || []
    for (const p of allProviders) {
      if (!p.apiKey || p.apiKey.trim() === '') {
        continue
      }

      // 直接用 configName 作为键（例如 'DEEPSEEK_DEFAULT_PROVIDERS'）获取预设
      const providerConfig = OFFICIAL_MODEL_PRESETS[p.configName]
      if (providerConfig) {
        const officialBody = JSON.parse(JSON.stringify(providerConfig)) // 深拷贝
        // 覆盖用户自定义的 baseUrl 和 apiKey
        officialBody.baseUrl = p.baseUrl || officialBody.baseUrl
        officialBody.apiKey = p.apiKey
        officialBody.api = officialBody.api || "openai-completions"
        // 请求超时：合法正数写入 provider 级 timeoutSeconds（OpenClaw 原生字段，
        // 国内慢模型卡顿可调大）；无效/未填时默认 900 秒（15 分钟），
        // 显式落盘保证默认值生效，也避免下方 {...旧值, ...officialBody}
        // 合并残留上次设置的旧超时
        officialBody.timeoutSeconds = this._resolveTimeoutSeconds(p)
        // 合并用户自定义模型（去重，自定义覆盖同 id 预设；并做 schema 规范化）
        officialBody.models = this._mergeCustomModels(
          Array.isArray(officialBody.models) ? officialBody.models : [],
          p.customModels
        )
        // 融合技能（如果预设中包含 skills）
        if (officialBody.skills) {
          const incomingSkills = officialBody.skills.entries || officialBody.skills
          existingConfig.skills.entries = {
            ...existingConfig.skills.entries,
            ...incomingSkills
          }
        }

        // 使用避让后的安全 key 作为 provider 的键（与后续 primary 拼接一致），
        // 避免与 OpenClaw 外部 provider 目录重名而触发插件强制安装。
        const providerKey = toOpenClawProviderKey(p.id)
        existingConfig.models.providers[providerKey] = {
          ...existingConfig.models.providers[providerKey],
          ...officialBody
        }
      } else {
        // 预设缺失（如内置快照损坏且从未拉取成功）：用 provider 自身数据合成最小 body，
        // 避免 keyed provider 从 openclaw.json 静默消失导致网关不可用
        console.warn(`[ConfigManager] 未找到 configName: ${p.configName} 对应的预设配置，使用 provider 数据合成最小配置`)
        // 与主路径保持一致：默认超时 900 秒，并合入用户自定义模型（schema 规范化），
        // 避免降级场景下行为分叉
        const fallbackBaseModels = p.model
          ? [{
              id: p.model,
              name: p.model,
              input: ['text'],
              contextWindow: 8192,
              maxTokens: 4096,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
            }]
          : []
        const fallbackBody: any = {
          baseUrl: p.baseUrl,
          apiKey: p.apiKey,
          api: 'openai-completions',
          timeoutSeconds: this._resolveTimeoutSeconds(p),
          models: this._mergeCustomModels(fallbackBaseModels, p.customModels)
        }
        const fallbackKey = toOpenClawProviderKey(p.id)
        existingConfig.models.providers[fallbackKey] = {
          ...existingConfig.models.providers[fallbackKey],
          ...fallbackBody
        }
      }
    }

    // ----- 处理激活模型 Primary 与可切换范围 -----
    const activeProvider = this.config.providers.find((p) => p.id === this.config.activeProvider)
    const activeReady =
      activeProvider && activeProvider.model && activeProvider.apiKey && activeProvider.apiKey.trim() !== ''
    if (activeReady) {
      const pId = toOpenClawProviderKey(activeProvider.id)
      const fullModelKey = `${pId}/${activeProvider.model}`

      // 自洽性兜底：OpenClaw 校验要求 primary 引用的模型必须在 models.providers[pId].models[]
      // 里注册，否则 patch 被整单拒绝、网关起不来（报错见「Unknown model ... Add {id,name} to
      // models.providers[].models[]」）。激活模型可能不在官方预设列表里（例如用户手填模型、
      // 或旧配置遗留的默认模型），也没被用户加进 customModels——上方 provider 注入只保证
      // 预设+自定义模型在册，不保证激活项。
      // 这里确保激活模型一定注册一条（已存在则不动，缺失才补最小条目）。
      // 注意：此前 P0 空操作（同引用自比较→diff 恒 null）让 patch 从不真正发出，这个不一致一直被
      // 掩盖；P0 修复后 patch 真实落盘，必须保证目标配置自洽才能过官方校验。
      const providerNode = existingConfig.models?.providers?.[pId]
      if (providerNode && typeof providerNode === 'object') {
        providerNode.models = Array.isArray(providerNode.models) ? providerNode.models : []
        const modelId = activeProvider.model
        const alreadyRegistered = providerNode.models.some((m: any) => m && m.id === modelId)
        if (!alreadyRegistered) {
          providerNode.models.push({
            id: modelId,
            name: modelId,
            input: ['text'],
            contextWindow: 8192,
            maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          })
        }
      }

      existingConfig.agents.defaults.model = { primary: fullModelKey }
      existingConfig.agents.defaults.models[fullModelKey] =
        existingConfig.agents.defaults.models[fullModelKey] || {}
    } else {
      // 激活方未配置 Key/模型：清掉可能残留的 primary，
      // OpenClaw 会从已配置 provider 回退解析默认模型
      delete existingConfig.agents.defaults.model
    }

    // 切换范围仅限当前激活服务商（产品决策）：modelPolicy.allow 写一条
    // <safeKey>/* 通配，OpenClaw 内用 /model 即可在该服务商的全部模型
    // （预设+自定义，见 models.providers）间切换，无需重启——网关会监听
    // openclaw.json 热加载。若不写 modelPolicy，单条 models 记录会被 OpenClaw
    // 按 legacy 规则迁移成单模型白名单，/model 切换会被直接拒绝。
    if (activeReady) {
      const pId = toOpenClawProviderKey(activeProvider.id)
      existingConfig.agents.defaults.modelPolicy = {
        ...(existingConfig.agents.defaults.modelPolicy || {}),
        allow: [`${pId}/*`]
      }
    } else {
      // 无激活服务商时清掉残留白名单，避免旧限制把 /model 锁死
      delete existingConfig.agents.defaults.modelPolicy
    }

    // ----- 清理累积残留（只写不清会导致 openclaw.json 持续膨胀）-----
    // 1) models.providers：以「当前已填 apiKey 的 provider 安全 key 集合」为白名单，
    //    删除曾启用、现已清空 key 或从列表移除的 provider 残留。保留 id 键已由
    //    pruneReservedOpenClawProviderRefs 处理，这里处理其余普通 provider。
    const liveProviderKeys = new Set(
      (this.config.providers || [])
        .filter(p => p.apiKey && p.apiKey.trim() !== '')
        .map(p => toOpenClawProviderKey(p.id))
    )
    if (existingConfig.models?.providers) {
      for (const key of Object.keys(existingConfig.models.providers)) {
        if (!liveProviderKeys.has(key) && !isReservedOpenClawProviderKey(key)) {
          // 保留 id 不删（交给 prune 流程统一判定），其余不在白名单的一律清理
          delete existingConfig.models.providers[key]
        }
      }
    }
    // 2) agents.defaults.models：只保留当前激活服务商的模型键，
    //    删除历史切换 provider 累积下来的旧模型键。
    {
      const keepKey = activeReady
        ? `${toOpenClawProviderKey(activeProvider.id)}/${activeProvider.model}`
        : null
      const modelsMap = existingConfig.agents?.defaults?.models
      if (modelsMap && typeof modelsMap === 'object') {
        for (const key of Object.keys(modelsMap)) {
          if (key !== keepKey && !isReservedOpenClawProviderKey(key.split('/')[0])) {
            delete modelsMap[key]
          }
        }
      }
    }

    // 清理多余字段
    if (existingConfig.models) delete existingConfig.models.timeout
    if (existingConfig.plugins) {
      delete existingConfig.plugins.bonjour
      delete (existingConfig.plugins as any)['talk-voice']

      // remove stale plugin entries that are actually model providers
      // (they live under models.providers, not as installed plugins)
      if (existingConfig.plugins.entries) {
        const providerIds = new Set((this.config.providers || []).map(p => p.id))
        for (const key of Object.keys(existingConfig.plugins.entries)) {
          if (providerIds.has(key)) {
            delete existingConfig.plugins.entries[key]
          }
        }
      }
    }

    // 自愈：清理旧版本/旧配置里会触发 OpenClaw 外部 provider 插件安装的冲突残留
    // （models.providers 下的保留 id 键、agents.defaults.models 下命中前缀的模型键）。
    pruneReservedOpenClawProviderRefs(existingConfig)

    // channel config injection (native channels such as feishu)
    existingConfig.channels = existingConfig.channels || {}

    const uiChannels = this.config.channels || {}
    // 飞书的写/删/跳过决策收在纯函数里（可行为级验收，见 test/feishu-channel-config.accept.mjs）：
    // - app.json 没有飞书条目 → 不碰 openclaw.json（否则会删掉 channels login 向导写入的配置）
    // - 插件未安装时绝不写 channels.feishu（OpenClaw 会以 unknown channel id 拒绝整份配置）
    const feishuPatch = buildFeishuChannelPatch({
      ui: uiChannels.feishu as Record<string, unknown> | undefined,
      existing: existingConfig.channels.feishu as Record<string, unknown> | undefined,
      pluginInstalled: this._isManagedChannelPluginInstalled('feishu')
    })
    if (feishuPatch.action === 'delete') {
      delete existingConfig.channels.feishu
    } else if (feishuPatch.action === 'write') {
      existingConfig.channels.feishu = feishuPatch.channel
      if (feishuPatch.enablePlugin) {
        existingConfig.plugins = existingConfig.plugins || {}
        existingConfig.plugins.entries = existingConfig.plugins.entries || {}
        existingConfig.plugins.entries.feishu = {
          ...(existingConfig.plugins.entries.feishu || {}),
          enabled: true
        }
      }
    }

    // QQ 机器人（官方插件 @tencent-connect/openclaw-qqbot）：
    // 扫码登录由插件直接写 channels.qqbot；UI 表单有 AppID+AppSecret 时覆盖凭证，
    // 表单为空（扫码用户）时仍允许只更新群策略，但绝不能删除已有绑定。
    // 注意：插件未安装时不能写 channels.qqbot —— OpenClaw 会以「unknown channel id」拒绝整份配置，
    // 进而导致网关不 spawn；此时只保存 app.json，等插件装好后的下次同步再注入。
    const qqCfg = uiChannels.qqbot as Record<string, unknown> | undefined
    const qqPluginInstalled = this._isManagedChannelPluginInstalled('qqbot')
    if (qqCfg && qqCfg.enabled && qqPluginInstalled) {
      const appId = String(qqCfg.appId ?? '').trim()
      const clientSecret = String(qqCfg.clientSecret ?? '').trim()
      const existingQQ = existingConfig.channels.qqbot as Record<string, unknown> | undefined
      const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
      const hasAccountCreds =
        !!existingQQ &&
        !!existingQQ.accounts &&
        typeof existingQQ.accounts === 'object' &&
        Object.values(existingQQ.accounts as Record<string, unknown>).some(
          (acc) =>
            !!acc &&
            typeof acc === 'object' &&
            (nonEmpty((acc as Record<string, unknown>).appId) ||
              nonEmpty((acc as Record<string, unknown>).clientSecretFile))
        )
      const hasExistingCreds =
        !!existingQQ &&
        (nonEmpty(existingQQ.appId) || nonEmpty(existingQQ.clientSecretFile) || hasAccountCreds)
      if ((appId && clientSecret) || hasExistingCreds) {
        const qqbot: Record<string, unknown> = { ...(existingQQ || {}), enabled: true }
        if (appId && clientSecret) {
          qqbot.appId = appId
          qqbot.clientSecret = clientSecret
        }
        // 群聊策略在 4.5 起由角色页 GroupPolicy 单一管理（写 channels.qqbot.groupPolicy +
        // groups["*"]，见 services/characterGroupConfig.ts）。一旦存在角色管理的 groups["*"]，
        // 这里就不能再用 app.json 里的旧表单值覆盖，否则改「群里是否回复」会被下一次配置
        // 保存悄悄改回去（双真源）。旧用户尚未写过群策略时保持旧行为。
        const qqbotGroups = existingQQ?.groups
        const qqbotManagedByCharacter =
          !!qqbotGroups &&
          typeof qqbotGroups === 'object' &&
          !!(qqbotGroups as Record<string, unknown>)['*']
        if (!qqbotManagedByCharacter) {
          if (qqCfg.groupPolicy) qqbot.groupPolicy = qqCfg.groupPolicy
          const requireMention = qqCfg.requireMention ?? qqCfg.defaultRequireMention
          if (requireMention !== undefined) qqbot.defaultRequireMention = Boolean(requireMention)
        }
        // OpenClaw 2026.10.9 的 qqbot channelHostConfig 要求 allowFrom 非空且不能是 "*"；
        // 缺省用官方最小配置的 openclaw:approval-disabled（不放开陌生人私聊）。
        if (!Array.isArray(qqbot.allowFrom) || qqbot.allowFrom.length === 0) {
          qqbot.allowFrom = ['openclaw:approval-disabled']
        }
        if (!nonEmpty(qqbot.dmPolicy)) qqbot.dmPolicy = 'open'
        existingConfig.channels.qqbot = qqbot

        existingConfig.plugins = existingConfig.plugins || {}
        existingConfig.plugins.entries = existingConfig.plugins.entries || {}
        existingConfig.plugins.entries['openclaw-qqbot'] = {
          ...(existingConfig.plugins.entries['openclaw-qqbot'] || {}),
          enabled: true
        }
      }
    }

    // meta 完全归官方写入器自动管理（lastTouchedVersion / migrations 钉）：
    // 显式写 lastTouchedVersion 会被 config patch 直接拒绝；lastTouchedAt 已在
    // v2026.10.x 退役（tier-eval tranche），残留即 exit 78。这里只剥离退役键，
    // 版本戳由接下来的官方写入自动盖。
    if (existingConfig.meta && typeof existingConfig.meta === 'object') {
      delete existingConfig.meta.lastTouchedAt
    }

    // 注入 Obsidian MCP server 配置（由 ObsidianManager 提供）
    this._injectObsidianMcp(existingConfig)
    // 注入对话内语音 tts 块（由语音设置提供）
    this._injectOpenClawTts(existingConfig)

    if (!parsedExisting) {
      // 首文件骨架只带必要的 meta：版本戳交给官方写入器自动盖；
      // 但若没有 legacyWebhook 端点需要迁移，就带上 legacy webhook 迁移完成标记——
      // 否则装了 telegram/feishu/msteams/nextcloud-talk 渠道的用户每次启动都会重跑
      // 官方迁移（插件 doctor 契约在 Windows 上可能因符号链接权限/文件占用加载失败，
      // 实测单次约 3 分钟）。有 legacyWebhook 时保留官方迁移，不补标记。
      if (findLegacyWebhookChannels(existingConfig).length === 0) {
        applyWebhookMigrationMarker(existingConfig as Record<string, unknown>)
      }
      const content = JSON.stringify(existingConfig, null, 2)
      this._atomicWriteFileSync(this.openClawConfigPath, content)
      console.log('[ConfigManager] openclaw.json 首文件骨架已创建，后续同步走官方 config patch。')
      this._archiveLegacyAuthProfiles()
      return { ok: true }
    }

    // 既有文件：原配置 → 目标配置生成最小 merge patch（删除项为 null），交官方 CLI 一次校验写入。
    // 非法补丁整单被拒、原文件不动——此时绝不 spawn 网关（否则必 exit 78），由调用方展示原因。
    const patch = buildJsonMergePatch(parsedExisting, existingConfig)
    if (!patch) {
      this._archiveLegacyAuthProfiles()
      return { ok: true }
    }
    // 模型数组（models.providers[].models）按 id 合并的语义在官方 2026.10.x 收紧了：
    // 补丁里的数组若会移除既有条目，整单被拒（exit 1「Refusing to replace ...」），
    // 必须逐条带 --replace-path 声明整体替换意图。本应用是这些数组的唯一作者，
    // 目标列表即权威列表（预设 + 自定义模型 + 激活模型补录），所以对确实会移除条目的
    // 数组显式声明替换。历史坑：激活模型补录会在 provider.models 里留下预设没有的条目
    // （如旧版本默认的 deepseek-v4-flash），下次保存（切服务商/加自定义模型/换 key）的目标数组不再
    // 包含它 → 整个补丁被拒 → 界面上「保存成功但模型没生效」，且此后每次保存都会同样失败。
    const replacePaths = collectLossyIdArrayReplacePaths(parsedExisting, existingConfig)
    const result: OpenClawPatchResult = await applyOpenClawConfigPatch(this.dataDir, patch, { replacePaths })
    if (!result.ok) {
      console.error('[ConfigManager] openclaw.json 同步被官方写入器拒绝:', result.error)
      return { ok: false, error: result.error, kind: result.kind }
    }
    console.log('[ConfigManager] openclaw.json 已通过官方 config patch 同步。')

    // 归档 legacy 凭证文件 auth-profiles.json：OpenClaw v2026.9.x 以 SQLite 为凭证规范
    // 存储，遗留的 auth-profiles.json 会触发 AuthProfileMigrationRequiredError，
    // 拦截全部模型服务商鉴权（apiKey 已内嵌于 openclaw.json 的 models.providers，此文件多余）。
    this._archiveLegacyAuthProfiles()
    return { ok: true }
  } catch (err: any) {
    console.error('[ConfigManager] 同步 OpenClaw 配置失败:', err.message)
    // 内部异常（读 workspace / IO 失败等）：明确归类为 process，
    // 不与 schema 拒绝混淆，也不靠 kind=undefined 的隐式默认。
    return { ok: false, kind: 'process', error: err.message }
  }
}

/**
 * 注入 Obsidian MCP server 配置到 openclaw.json 的 mcp.servers.obsidian。
 * 由 ObsidianManager 通过 setObsidianMcpInjector 提供生成器；未启用则移除已存在的 obsidian 条目。
 */
private _injectObsidianMcp(existingConfig: any): void {
  if (!this.obsidianMcpInjector) return
  existingConfig.mcp = existingConfig.mcp || {}
  existingConfig.mcp.servers = existingConfig.mcp.servers || {}
  const obsidianCfg = this.obsidianMcpInjector()
  if (obsidianCfg) {
    existingConfig.mcp.servers.obsidian = obsidianCfg
  } else if (existingConfig.mcp.servers.obsidian) {
    delete existingConfig.mcp.servers.obsidian
  }
  // 清理空节点：只删空的 servers，不删 mcp 本身——mcp 上未来可能挂其他字段
  //（timeout 等），整删会把它们一起抹掉。
  if (existingConfig.mcp.servers && Object.keys(existingConfig.mcp.servers).length === 0) {
    delete existingConfig.mcp.servers
  }
}

/**
 * 注入 OpenClaw 	ts 配置块。
 *
 * 未启用（conversationTts=off）或没有 tts Key 时**移除已有 tts 块**：
 * 「关掉」必须是能力整体下线，而不是留一份配好的配置等用户再点 /tts on。
 */
private _injectOpenClawTts(existingConfig: any): void {
  if (!this.openClawTtsInjector) return
  const ttsCfg = this.openClawTtsInjector()
  // 三态：undefined = 状态未知（启动早期快照尚未加载）→ 原样不动；
  // null = 明确关闭 → 只移除本应用管理的 provider，保留 personas/其他 provider；
  // 对象 = 合并写入（不整段替换）。
  if (ttsCfg === undefined) return
  const existing =
    existingConfig.tts && typeof existingConfig.tts === 'object' && !Array.isArray(existingConfig.tts)
      ? existingConfig.tts
      : {}
  const providers =
    existing.providers && typeof existing.providers === 'object' && !Array.isArray(existing.providers)
      ? { ...existing.providers }
      : {}

  if (!ttsCfg) {
    delete providers.volcengine
    delete providers['tts-local-cli']
    const next = { ...existing, auto: 'off' }
    if (Object.keys(providers).length) next.providers = providers
    else delete next.providers
    if (Object.keys(next).length) existingConfig.tts = next
    else delete existingConfig.tts
    return
  }

  // 本应用只管理自己写入的 provider；其他 provider / personas / fallback 原样保留。
  delete providers.volcengine
  delete providers['tts-local-cli']
  Object.assign(providers, ttsCfg.providers ?? {})
  existingConfig.tts = {
    ...existing,
    auto: ttsCfg.auto,
    provider: ttsCfg.provider,
    providers
  }
}

/**
 * 归档 legacy 凭证文件 auth-profiles.json（<configDir>/agents/main/agent/auth-profiles.json）。
 *
 * 背景：OpenClaw v2026.9.x 起以 openclaw-agent.sqlite 为凭证规范存储，启动时若发现
 * 遗留的 auth-profiles.json 且 SQLite 凭证库为空，会抛 AuthProfileMigrationRequiredError
 * 并拦截 bailian/custom/deepseek/longcat/volcengine 等全部服务商鉴权。
 * 此前 _syncAuthProfiles 每次保存配置都以 legacy flat 格式重写该文件，导致反复触发。
 *
 * 修复：不再写入该文件（API Key 本就随 models.providers 写入 openclaw.json），
 * 并将历史残留改名为 OpenClaw 认可的「已迁移」命名（*.migrated-* 前缀，官方迁移
 * 诊断逻辑会将其视为 retired 文件忽略）。幂等：文件不存在时为空操作。
 */
private _archiveLegacyAuthProfiles(): void {
  try {
    const agentAuthDir = join(openClawPaths.configDir(this.dataDir), 'agents', 'main', 'agent')
    const authProfilesPath = join(agentAuthDir, 'auth-profiles.json')
    if (!existsSync(authProfilesPath)) return
    const archivedPath = join(
      agentAuthDir,
      `auth-profiles.json.migrated-${new Date().toISOString().replace(/[:.]/g, '-')}-umiclaw`
    )
    renameSync(authProfilesPath, archivedPath)
    console.warn('[ConfigManager] 已归档 legacy auth-profiles.json:', archivedPath)
  } catch (err: any) {
    // 归档失败不阻断主流程：下次启动/保存配置时会重试
    console.warn('[ConfigManager] 归档 auth-profiles.json 失败:', err.message)
  }
}
  getRuntimeDir() {
    return join(
      this.getDataDir(),
      'runtime'
    )
  }
  /**
   * 🟢 [方向 A] 供前端 Skills 页面调用：全量扫描本地便携式子目录，解析并返回技能列表
   */
  public getInstalledSkills(): Array<{ id: string; name: string; description: string; enabled: boolean }> {
    const list: any[] = []
    try {
      // 1. 安全检查：如果便携目录不存在，直接返回空列表
      if (!existsSync(this.portableSkillsDir)) {
        return list
      }

      // 2. 读取 openclaw.json 里的全局技能开关状态，用来做前端对齐
      let enabledSkillsMap: Record<string, any> = {}
      const parsedForSkills = this._readOpenClawConfig(null, (e) =>
        console.warn('[ConfigManager] 匹配技能开关时读取 openclaw.json 失败', e)
      )
      if (parsedForSkills) {
        // 从 skills.entries 节点获取已启用的映射表
        enabledSkillsMap = parsedForSkills?.skills?.entries || parsedForSkills?.skills || {}
      }

      // 3. 扫描父目录下的所有子文件夹（即每个独立的 Skill 包）
      const entries = readdirSync(this.portableSkillsDir, { withFileTypes: true })

      for (const entry of entries) {
        // 以点开头的目录是内部目录（如 staging 更新残留 .staging-*），不属于技能
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const skillFolderId = entry.name // 文件夹名作为唯一 ID（例如 "pdf-helper"）
          const skillMdPath = join(this.portableSkillsDir, skillFolderId, 'SKILL.md')

          // 默认兜底信息，防止某些 Skill 没有写标准声明导致崩溃
          let skillName = skillFolderId
          let skillDescription = "暂无描述信息。"

          // 4. 如果根部存在 SKILL.md，开始硬核解析它的 Front Matter
          if (existsSync(skillMdPath)) {
            try {
              const fileContent = readFileSync(skillMdPath, 'utf-8')
              skillName = this._parseFrontMatterField(fileContent, 'name') ?? skillName
              skillDescription =
                this._parseFrontMatterField(fileContent, 'description') ?? skillDescription
            } catch (mdErr) {
              console.error(`[ConfigManager] 解析 ${skillFolderId}/SKILL.md 失败:`, mdErr)
            }
          }

          // 5. 组装成前端开箱即用的标准 JSON 结构
          list.push({
            id: skillFolderId,                     // 用于命令行的目录标识
            name: skillName,                       // 页面显示的技能名称
            description: skillDescription,         // 页面显示的描述
            enabled: enabledSkillsMap[skillFolderId]?.enabled ?? false // 默认没在配置里的算关闭
          })
        }
      }
    } catch (err) {
      console.error('[ConfigManager] 全量扫描本地 Skill 失败:', err)
    }

    console.log(`[ConfigManager] 本地 Skills 扫描完成，共找到 ${list.length} 个技能。`)
    return list
  }
  /**
   * 🟢 供前端 Skills 页面调用：控制某个本地 Skill 的启用/禁用开关
   * @param skillId 技能的唯一标识（即文件夹名，例如 "pdf-helper"）
   * @param enabled 目标状态：true 开启，false 关闭
   */
  /**
   * 供前端 Skills 页面调用：控制某个本地 Skill 的启用/禁用开关。
   * 经官方 config patch 写入 skills.entries.<id>，落盘前过整份 schema 校验。
   * @param skillId 技能的唯一标识（即文件夹名，例如 "pdf-helper"）
   * @param enabled 目标状态：true 开启，false 关闭
   */
  public async toggleSkillStatus(skillId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    // 目录名白名单：开关值最终进入 patch 路径，挡掉 ../ 之类的注入
    if (typeof skillId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skillId)) {
      return { ok: false, error: '非法的技能 ID' }
    }
    if (!existsSync(this.openClawConfigPath)) {
      return { ok: false, error: 'openclaw.json 尚不存在，请先完成环境初始化' }
    }
    try {
      // 官方写入器递归合并 skills.entries：只动这一个键，其余配置原样保留
      const patch = { skills: { entries: { [skillId]: { enabled } } } }
      const result = await applyOpenClawConfigPatch(this.dataDir, patch)
      if (!result.ok) {
        console.error(`[ConfigManager] 切换技能 [${skillId}] 开关失败:`, result.error)
        return { ok: false, error: result.error }
      }
      console.log(`[ConfigManager] 本地技能 [${skillId}] 状态已成功切换为: ${enabled}`)
      return { ok: true }
    } catch (err: any) {
      console.error(`[ConfigManager] 切换技能 [${skillId}] 开关失败:`, err)
      return { ok: false, error: err.message || '切换失败' }
    }
  }

  /**
   * 🟢 供前端 Skills 页面调用：移除本地便携技能。
   * 删除技能目录，并清理 openclaw.json 的开关条目与 skill-manifest.json 台账。
   * 开关/台账清理失败仅 warn（技能目录已删，主结果不受影响）；目录删除失败把原因原样带回。
   */
  public async removeSkill(skillId: string): Promise<{ success: boolean; error?: string }> {
    // 目录名白名单：与 _resolveZipTarget 的落盘命名同口径，挡掉 ../、.. 等穿越
    if (typeof skillId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skillId)) {
      return { success: false, error: '非法的技能 ID' }
    }
    const resolvedSkillsRoot = resolve(this.portableSkillsDir)
    const skillDir = resolve(resolvedSkillsRoot, skillId)
    if (!skillDir.startsWith(resolvedSkillsRoot + sep)) {
      return { success: false, error: '非法的技能路径' }
    }
    try {
      if (!existsSync(skillDir)) return { success: false, error: '技能目录不存在' }

      // 1. 删目录（Windows 下被 gateway / 杀软占用会 EPERM，原样把原因带回前端）
      rmSync(skillDir, { recursive: true, force: true })

      // 2. 清 openclaw.json 开关条目（非致命）
      await this._removeSkillConfigEntry(skillId)

      // 3. 清 manifest 台账（非致命）
      this._removeSkillManifestEntry(skillId)

      console.log(`[ConfigManager] 本地技能 [${skillId}] 已移除`)
      return { success: true }
    } catch (err: any) {
      console.error('[ConfigManager] 移除本地技能失败:', err)
      return { success: false, error: err.message || '移除过程中发生未知错误' }
    }
  }

  /**
   * 删除 openclaw.json 里指定技能的开关条目（官方 config patch 通道）。
   * 兼容两种历史结构：skills.entries.<id>（现口径）与 skills.<id>（旧口径）。
   * 非致命：读/写失败仅 warn，绝不影响已成功的目录删除。
   */
  private async _removeSkillConfigEntry(skillId: string): Promise<void> {
    try {
      if (!existsSync(this.openClawConfigPath)) return
      const cfg = this._parseOpenClawJsonRaw()
      if (!cfg || typeof cfg !== 'object') return
      const patch: any = { skills: {} }
      const entries = cfg.skills?.entries
      if (entries && typeof entries === 'object' && entries[skillId] !== undefined) {
        patch.skills.entries = { [skillId]: null }
      }
      // 旧口径：开关直接挂在 skills 下（且不是 entries 等保留键）
      // 必须排除保留键：若曾导入过目录名为 "entries" 的技能，不排除就会发出 {skills:{entries:null}}
      // 把全部技能开关一次性清掉。与 _migrateSkillEnabledState 的 oldName !== 'entries' 同款守卫。
      if (skillId !== 'entries' && cfg.skills && typeof cfg.skills === 'object' && cfg.skills[skillId] !== undefined) {
        patch.skills[skillId] = null
      }
      if (!patch.skills.entries && patch.skills[skillId] === undefined) return
      const result = await applyOpenClawConfigPatch(this.dataDir, patch)
      if (result.ok) console.log(`[ConfigManager] 已清除技能 [${skillId}] 的开关条目`)
      else console.warn(`[ConfigManager] 清除技能 [${skillId}] 开关条目失败（不影响移除）:`, result.error)
    } catch (err) {
      console.warn(`[ConfigManager] 清除技能 [${skillId}] 开关条目失败（不影响移除）:`, err)
    }
  }

  /**
   * 删除 skill-manifest.json 里指向该技能的台账条目：
   * key 同名条目，以及 actualDir 指向该目录的条目（规范包 key ≠ 目录名）。
   * 非致命：失败仅 warn。
   */
  private _removeSkillManifestEntry(skillId: string): void {
    try {
      const manifest = this.getSkillManifest()
      let changed = false
      if (Object.prototype.hasOwnProperty.call(manifest, skillId)) {
        delete manifest[skillId]
        changed = true
      }
      for (const [key, entry] of Object.entries(manifest)) {
        if (entry?.actualDir === skillId) {
          delete manifest[key]
          changed = true
        }
      }
      if (changed) {
        this._writeSkillManifest(manifest)
        console.log(`[ConfigManager] 已清除技能 [${skillId}] 的 manifest 台账`)
      }
    } catch (err) {
      console.warn(`[ConfigManager] 清除技能 [${skillId}] manifest 台账失败（不影响移除）:`, err)
    }
  }

  /**
   * 🟢 供前端 Skills 页面调用：弹出文件选择框，选择 zip 包并自动解压到便携 skills 目录
   */
  public async importSkillZip(): Promise<{ success: boolean; error?: string }> {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: '选择 OpenClaw 技能压缩包 (.zip)',
        filters: [{ name: 'Zip Archives', extensions: ['zip'] }],
        properties: ['openFile']
      })

      if (canceled || filePaths.length === 0) {
        return { success: false, error: '用户取消了选择' }
      }

      const zipPath = filePaths[0]
      // 获取压缩包本来的文件名（去掉 .zip），作为无根目录时的备用文件夹名
      const zipFileName = basename(zipPath, '.zip')

      const result = this.installSkillZipData(readFileSync(zipPath), zipFileName)
      if (result.success && !result.exists) {
        // 手动导入也记 manifest 台账：key = zip 文件名 stem；SKILL.md 无 version 时记 'unknown'
        // （若恰好与云端同名同 stem，后续更新检测可正常比对）
        this.recordSkillInstalled(zipFileName, result.version ?? 'unknown', result.skillId ?? zipFileName)
      }
      return { success: result.success, error: result.error }

    } catch (err: any) {
      console.error('[ConfigManager] 导入 Skill 压缩包失败:', err)
      return { success: false, error: err.message || '解压安装过程中发生未知错误' }
    }
  }

  // ───────────────────────── 技能版本 manifest ─────────────────────────

  /**
   * 读取技能版本 manifest。文件不存在 / BOM / JSON 非法 / 结构非法时
   * 降级返回 {}（全量已装技能会被云端同步视为「版本未记录 → 可更新」），不抛异常。
   */
  public getSkillManifest(): Record<string, SkillManifestEntry> {
    try {
      if (!existsSync(this.skillManifestPath)) return {}
      let text = readFileSync(this.skillManifestPath, 'utf-8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, SkillManifestEntry> = {}
      for (const [key, val] of Object.entries(parsed)) {
        const v = val as any
        if (v && typeof v === 'object' && typeof v.version === 'string' && typeof v.actualDir === 'string') {
          out[key] = { version: v.version, installedAt: String(v.installedAt ?? ''), actualDir: v.actualDir }
        }
      }
      return out
    } catch (err) {
      console.warn('[ConfigManager] 读取技能 manifest 失败，视为空台账:', err)
      return {}
    }
  }

  /** 原子写入 manifest（复用 _atomicWriteFileSync 的 tmp + rename 策略） */
  private _writeSkillManifest(manifest: Record<string, SkillManifestEntry>): void {
    mkdirSync(dirname(this.skillManifestPath), { recursive: true })
    this._atomicWriteFileSync(this.skillManifestPath, JSON.stringify(manifest, null, 2))
  }

  /**
   * 合并写入单条安装/更新记录。台账只是辅助数据，任何异常仅 warn 吞掉，
   * 绝不影响已成功的安装/更新主流程。
   */
  public recordSkillInstalled(skillKey: string, version: string, actualDir: string): void {
    try {
      const manifest = this.getSkillManifest()
      manifest[skillKey] = { version: version || 'unknown', installedAt: new Date().toISOString(), actualDir }
      this._writeSkillManifest(manifest)
    } catch (err) {
      console.warn(`[ConfigManager] 记录技能 [${skillKey}] 版本到 manifest 失败（不影响安装）:`, err)
    }
  }

  // ───────────────────────── zip 包安装/更新 ─────────────────────────

  /**
   * 解析 zip 包结构：定位 SKILL.md、判定规范包（自带顶层文件夹）或平铺包，
   * 并算出应落盘的目录名（平铺包按 SKILL.md name，frontmatter 不可信已做合法化）。
   * installSkillZipData 与 updateSkillZipData 共用，保证落盘目录名判定逻辑只有一份。
   */
  private _resolveZipTarget(
    zip: AdmZip,
    fallbackName: string
  ): { ok: true; dirName: string; hasParentFolder: boolean; skillMdContent: string | null } | { ok: false; error: string } {
    // 深度扫描：定位 SKILL.md 并摸清它的底层结构
    let skillMdEntry: any = null
    let hasParentFolder = false
    let detectedFolderName = ''

    for (const entry of zip.getEntries()) {
      if (entry.entryName.endsWith('SKILL.md')) {
        skillMdEntry = entry
        const parts = entry.entryName.split('/')
        // 如果切开大于 1，说明形如 "pdf-helper/SKILL.md"，天然自带了父文件夹
        if (parts.length > 1 && parts[0] !== '') {
          hasParentFolder = true
          detectedFolderName = parts[0]
        }
        break
      }
    }

    if (!skillMdEntry) {
      return { ok: false, error: '不合法的 Skill 包：未检测到 SKILL.md 文件！' }
    }

    let skillMdContent: string | null = null
    try {
      skillMdContent = skillMdEntry.getData().toString('utf8')
    } catch { /* 内容读不出时 version 解析降级为 undefined，不阻断安装 */ }

    if (hasParentFolder) {
      return { ok: true, dirName: detectedFolderName, hasParentFolder: true, skillMdContent }
    }

    // 平铺包：解析 SKILL.md 里的 name 作为专属文件夹名
    let targetSkillName = fallbackName
    try {
      if (skillMdContent) {
        targetSkillName = this._parseFrontMatterField(skillMdContent, 'name') ?? targetSkillName
      }
    } catch (e) {
      console.warn('[ConfigManager] 从平铺的 SKILL.md 中解析 name 失败，改用压缩包名')
    }
    // 目录名安全合法化：frontmatter 不可信，防 `name: ../../evil` 目录穿越
    if (targetSkillName === '.' || targetSkillName === '..' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(targetSkillName)) {
      console.warn(`[ConfigManager] SKILL.md name 非法 (${targetSkillName})，回退为 zip 文件名`)
      targetSkillName = fallbackName
    }
    return { ok: true, dirName: targetSkillName, hasParentFolder: false, skillMdContent }
  }

  /**
   * zip 包安装核心：解析缓冲区中的技能压缩包并解压落盘到便携 skills 目录。
   * 手动导入（importSkillZip）与云端技能同步（SkillSyncService）共用这一份逻辑。
   * @param data zip 文件内容
   * @param fallbackName zip 文件名（去 .zip），平铺包解析不出 name 时作为目录名兜底
   * @param opts.overwrite 目标技能目录已存在时是否覆盖；云端同步传 false 以保护用户已改过的技能
   */
  public installSkillZipData(
    data: Buffer,
    fallbackName: string,
    opts?: { overwrite?: boolean }
  ): { success: boolean; skillId?: string; exists?: boolean; version?: string; error?: string } {
    const overwrite = opts?.overwrite !== false
    try {
      const zip = new AdmZip(data)

      // 0. zip-slip 校验：任一 entry 落点越出技能目录即整体拒绝
      const slipProblem = this._validateZipEntries(zip, this.portableSkillsDir)
      if (slipProblem) return { success: false, error: `不合法的 Skill 包：${slipProblem}` }

      const target = this._resolveZipTarget(zip, fallbackName)
      if (!target.ok) return { success: false, error: target.error }

      mkdirSync(this.portableSkillsDir, { recursive: true })

      // SKILL.md 顶层 version 字段（可能没有），供调用方记 manifest 台账
      const version = target.skillMdContent
        ? this._parseFrontMatterField(target.skillMdContent, 'version')
        : undefined

      // 智能化分流解压机制
      if (target.hasParentFolder) {
        // 🔹 情况 A：压缩包本身很规范，里面已经套了文件夹 (如 pdf-helper/SKILL.md)
        if (!overwrite && existsSync(join(this.portableSkillsDir, target.dirName))) {
          return { success: true, exists: true, skillId: target.dirName, version: version ?? undefined }
        }
        // 直接解压释放到父目录，adm-zip 会完整保留 pdf-helper 文件夹
        zip.extractAllTo(this.portableSkillsDir, true)
        console.log(`[ConfigManager] 规范包解压完成，保留了原有目录: ${target.dirName}`)
        return { success: true, skillId: target.dirName, version: version ?? undefined }
      }

      // 🔹 情况 B：压缩包不规范，文件全平铺在根部 (如 📂zip根部/SKILL.md)
      // 拼接出它应该去的合规子目录绝对路径：data/config/.openclaw/skills/pdf-helper
      const finalSkillDir = join(this.portableSkillsDir, target.dirName)
      if (!overwrite && existsSync(finalSkillDir)) {
        return { success: true, exists: true, skillId: target.dirName, version: version ?? undefined }
      }

      // 强行把整个压缩包的所有内容，解压释放到这个新建的独立子目录下
      zip.extractAllTo(finalSkillDir, true)
      console.log(`[ConfigManager] 平铺包解压完成，已自动为其创建合规子目录: ${target.dirName}`)
      return { success: true, skillId: target.dirName, version: version ?? undefined }

    } catch (err: any) {
      console.error('[ConfigManager] 安装 Skill 包失败:', err)
      return { success: false, error: err.message || '解压安装过程中发生未知错误' }
    }
  }

  /**
   * staging 安全更新：解压到临时目录 → 校验 → 旧目录改名让位 → 新目录改名就位 → 清理。
   * 与 installSkillZipData(overwrite:true) 的原地覆盖不同：不残留旧文件、失败自动回滚不留残骸。
   * @param skillKey manifest key（= versions.json key = zip 文件名 stem），仅用于 staging 临时目录命名
   * @param previousActualDir 上一次安装的实际落盘目录名（manifest.actualDir）；
   *        与本次目录名不同时按新名落盘，并迁移 openclaw.json 里的 enabled 开关
   */
  public updateSkillZipData(
    data: Buffer,
    skillKey: string,
    previousActualDir?: string
  ): { success: boolean; actualDir?: string; version?: string; error?: string } {
    // staging 目录名中的 key 按白名单消毒，防注入路径
    const safeKey = /^[A-Za-z0-9._-]+$/.test(skillKey) ? skillKey : 'skill'
    const stagingDir = join(this.portableSkillsDir, `.staging-${Date.now()}-${safeKey}`)
    const trashDir = join(this.portableSkillsDir, `.staging-old-${Date.now()}-${safeKey}`)
    try {
      const zip = new AdmZip(data)

      const slipProblem = this._validateZipEntries(zip, this.portableSkillsDir)
      if (slipProblem) return { success: false, error: `不合法的 Skill 包：${slipProblem}` }

      const target = this._resolveZipTarget(zip, skillKey)
      if (!target.ok) return { success: false, error: target.error }
      const { dirName, hasParentFolder, skillMdContent } = target

      mkdirSync(this.portableSkillsDir, { recursive: true })
      mkdirSync(stagingDir, { recursive: true })

      // 解压到 staging：规范包内容落在 staging/<dirName>/，平铺包直接在 staging 根部
      zip.extractAllTo(stagingDir, true)
      const payloadDir = hasParentFolder ? join(stagingDir, dirName) : stagingDir
      if (!existsSync(join(payloadDir, 'SKILL.md'))) {
        return { success: false, error: '不合法的 Skill 包：未检测到 SKILL.md 文件！' }
      }

      const newDir = join(this.portableSkillsDir, dirName)
      // 旧目录位置：上次目录名与本次不同时，旧内容在 previousActualDir 下
      const oldDir =
        previousActualDir && previousActualDir !== dirName && existsSync(join(this.portableSkillsDir, previousActualDir))
          ? join(this.portableSkillsDir, previousActualDir)
          : newDir

      // 三段式换目录（Windows 下 renameSync 不能覆盖已存在目录）：
      // 旧目录 → trash，payload → 原位；payload 就位失败则把 trash 回滚回去
      let movedOld = false
      if (existsSync(oldDir)) {
        renameSync(oldDir, trashDir)
        movedOld = true
      }
      try {
        renameSync(payloadDir, newDir)
      } catch (renameErr) {
        if (movedOld) {
          try { renameSync(trashDir, oldDir) } catch { /* 回滚失败仅记录，旧数据仍在 trash 目录 */ }
        }
        throw renameErr
      }
      // 就位成功：清掉 trash 与 staging 残余（规范包 staging 下已空，平铺包 staging 本身已挪走）
      try { rmSync(trashDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
      try { if (stagingDir !== payloadDir) rmSync(stagingDir, { recursive: true, force: true }) } catch { /* ignore */ }

      // 目录名变化时迁移 openclaw.json 的 enabled 开关（非致命，失败仅 warn）。
      // 注意：这里用 void 丢弃 Promise（fire-and-forget）——改名后立即返回，迁移 patch 走串行队列
      // 异步落地。若网关在迁移 patch 完成前启动，新目录名的技能开关会短暂回退默认；属「云端技能
      // 更新改名」的窄路径，不阻断，重启后下次同步会收敛。
      if (oldDir !== newDir) {
        void this._migrateSkillEnabledState(basename(oldDir), dirName)
      }

      const version = skillMdContent ? this._parseFrontMatterField(skillMdContent, 'version') : undefined
      console.log(`[ConfigManager] 技能 [${skillKey}] staging 更新完成，落盘目录: ${dirName}`)
      return { success: true, actualDir: dirName, version: version ?? undefined }

    } catch (err: any) {
      console.error('[ConfigManager] staging 更新技能失败:', err)
      // 尽力清理临时目录，不留残骸
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* ignore */ }
      try { rmSync(trashDir, { recursive: true, force: true }) } catch { /* ignore */ }
      return { success: false, error: err.message || '更新过程中发生未知错误' }
    }
  }

  /**
   * 目录名变化时，把 openclaw.json skills.entries 里旧目录名的开关条目搬到新名下。
   * 非致命：写失败仅 warn，绝不影响更新结果。经官方 config patch 通道写入。
   */
  private async _migrateSkillEnabledState(oldName: string, newName: string): Promise<void> {
    try {
      const cfg = this._readOpenClawConfig(null)
      if (!cfg || !cfg.skills) return
      const inEntries =
        cfg.skills.entries && typeof cfg.skills.entries === 'object' && cfg.skills.entries[oldName] !== undefined
      const inLegacy = !inEntries && cfg.skills[oldName] !== undefined && oldName !== 'entries'
      if (!inEntries && !inLegacy) return
      const entry = inEntries ? cfg.skills.entries[oldName] : cfg.skills[oldName]
      const patch: any = inEntries
        ? { skills: { entries: { [oldName]: null, [newName]: entry } } }
        : { skills: { [oldName]: null, [newName]: entry } }
      const result = await applyOpenClawConfigPatch(this.dataDir, patch)
      if (result.ok) {
        console.log(`[ConfigManager] 技能目录改名 ${oldName} → ${newName}，enabled 状态已迁移`)
      } else {
        console.warn('[ConfigManager] 迁移技能 enabled 状态失败（不影响更新）:', result.error)
      }
    } catch (err) {
      console.warn('[ConfigManager] 迁移技能 enabled 状态失败（不影响更新）:', err)
    }
  }

  /**
   * zip-slip 纵深防御：遍历全部 entry，任一落点越出 destDir 即拒绝。
   * 跳过 macOS 打包垃圾项（__MACOSX/、.DS_Store）。返回 null 表示校验通过。
   */
  private _validateZipEntries(zip: AdmZip, destDir: string): string | null {
    const resolvedDest = resolve(destDir)
    for (const entry of zip.getEntries()) {
      const name = entry.entryName
      if (!name || name.startsWith('__MACOSX/') || name === '.DS_Store' || name.endsWith('/.DS_Store')) continue
      if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split(/[\\/]/).includes('..')) {
        return `条目路径越界 (${name})`
      }
      const target = resolve(resolvedDest, name)
      if (target !== resolvedDest && !target.startsWith(resolvedDest + sep)) {
        return `条目路径越界 (${name})`
      }
    }
    return null
  }

  /**
   * 供云端技能同步做跳过预检：本地技能目录是否已存在
   */
  public hasLocalSkill(skillId: string): boolean {
    return existsSync(join(this.portableSkillsDir, skillId))
  }
}
