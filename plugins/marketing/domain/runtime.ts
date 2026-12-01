// marketing/runtime.ts —— marketing 域各 Manager 的装配工厂（Phase 3 装箱）
//
// 与 work/runtime.ts 同一套路：本文件只负责「用给定的 database/gateway/路径造出 Manager」，
// 宿主副作用（pdfjs 资产解析、collector 路径、便携 node）由调用方注入。

import { createProjectManager, type ProjectManager } from './projectManager'
import {
  createBusinessManager,
  createWatchlistManager,
  type BusinessManager,
  type WatchlistManager
} from './businessManager'
import { createKnowledgeManager, type KnowledgeManager } from './knowledgeManager'
import { createContextEngine, type ContextEngine } from './contextEngine'
import { createAdvisorManager, type AdvisorManager } from './advisorManager'
import { createContentManager, type ContentManager } from './contentManager'
import { createScanRecognizer, type ScanRecognizer } from './scanRecognizer'
import { createHotManager, type HotManager, type HotSchedule } from './hotManager'
import { createHotScoreManager, type HotScoreManager } from './hotScoreManager'
import { createHotEventClusterer } from './hotEventClusterer'
import { createContentRunManager, type ContentRunManager } from './contentRun'
import { createImageGenService, ImageGenService } from './imageGen'
import type { PromptOverrideMap } from './promptRegistry'
import type { MarketingDatabase } from './database'
import type { GatewayClient } from '../../../plugin-sdk/src/official-gateway'

export type { MarketingDatabase } from './database'

export interface MarketingPdfjsAssets {
  root: string
  cmapsDir: string
  standardFontsDir: string
  workerPath: string
  modulePath: string
}

export interface MarketingRuntimeDeps {
  database: MarketingDatabase
  /** 全应用唯一的 GatewayClient（宿主注入适配器；插件拿不到 token） */
  gateway: GatewayClient
  dataDir: string
  pdfjsAssets: MarketingPdfjsAssets
  /** 运行 collector 的 node（与 db worker 同口径） */
  nodePath: string
  /** resources/collector/index.mjs 绝对路径 */
  collectorScriptPath: string
  /** 每次采集前读 DailyHotApi base URL（v1.22 精神：改配置不重启） */
  getDailyhotBase?: () => string | null
  /** 每次 tick 读采集排班（间隔 1–6h + 休眠窗；改配置无需重启） */
  getSchedule?: () => Partial<HotSchedule> | null
  /** 多模态是否已配置（扫描件识别用） */
  multimodalConfigured?: () => boolean
  /** 生成任务记录开关（ctx.config 注入；缺省 = 开，记录本身 fail-safe 不影响生成） */
  contentRunEnabled?: boolean
  /** M3a 配图：读 Key（safeStorage → 主进程）；没有就 null，由 skill 自带平台检测兜底 */
  readImageApiKey?: () => Promise<string | null>
  /** M3a 配图开关（ctx.config 注入；缺省 = 开；前提不满足会显式降级到提示词卡） */
  imageryEnabled?: boolean
  /** skill 候选目录（装配层给：便携技能目录 / 内置技能目录 / 旧版 ~/.openclaw） */
  imageSkillDirs?: string[]
  /** 提示词覆盖 getter（提示词管理一期：注册表版本/打标；缺省=全部内置默认） */
  promptOverrides?: () => PromptOverrideMap | null
  logger?: (message: string) => void
}

export interface MarketingRuntime {
  projects: ProjectManager
  business: BusinessManager
  watchlist: WatchlistManager
  knowledge: KnowledgeManager
  contextEngine: ContextEngine
  advisor: AdvisorManager
  content: ContentManager
  scan: ScanRecognizer
  hot: HotManager
  hotScore: HotScoreManager
  /** F1：生成任务落库与续跑 */
  contentRun: ContentRunManager
  /** M3a：配图（skill 适配 + 降级阶梯） */
  images: ImageGenService
}

export function createMarketingRuntime(deps: MarketingRuntimeDeps): MarketingRuntime {
  const log = deps.logger ?? (() => undefined)

  const projects = createProjectManager({ database: deps.database, dataDir: deps.dataDir, logger: log })
  const business = createBusinessManager({ database: deps.database, logger: log })
  const watchlist = createWatchlistManager({ database: deps.database, logger: log })
  const knowledge = createKnowledgeManager({
    database: deps.database,
    dataDir: deps.dataDir,
    pdfjsAssets: deps.pdfjsAssets,
    logger: log
  })
  // §五 没有 context pack 通道：引擎产出是主进程内部数据，不注册 IPC（宿主/插件都不暴露）。
  const contextEngine = createContextEngine({
    projectManager: projects,
    businessManager: business,
    knowledgeManager: knowledge,
    watchlistManager: watchlist,
    promptOverrides: deps.promptOverrides,
    logger: log
  })
  const advisor = createAdvisorManager({
    contextEngine,
    gateway: deps.gateway,
    watchlistManager: watchlist,
    promptOverrides: deps.promptOverrides,
    logger: log
  })
  const content = createContentManager({
    database: deps.database,
    contextEngine,
    gateway: deps.gateway,
    promptOverrides: deps.promptOverrides,
    logger: log
  })
  const scan = createScanRecognizer({
    gateway: deps.gateway,
    pdfjsAssets: deps.pdfjsAssets,
    multimodalConfigured: deps.multimodalConfigured,
    logger: log
  })
  const hot = createHotManager({
    database: deps.database,
    collectorScriptPath: deps.collectorScriptPath,
    nodePath: deps.nodePath,
    getDailyhotBase: deps.getDailyhotBase,
    getSchedule: deps.getSchedule,
    logger: log
  })
  // 跨源同事件 AI 聚类：评分前跑一次（结果写 app_meta，hotManager 读取做展示聚合）；
  // 同时让 HotScoreManager 按事件只评一次。
  const hotEventClusterer = createHotEventClusterer({
    database: deps.database,
    gateway: deps.gateway,
    logger: log
  })
  const hotScore = createHotScoreManager({
    database: deps.database,
    contextEngine,
    gateway: deps.gateway,
    clusterer: hotEventClusterer,
    logger: log
  })

  const images = createImageGenService({
    dataDir: deps.dataDir,
    nodePath: deps.nodePath,
    skillDirs: deps.imageSkillDirs ?? ImageGenService.defaultSkillDirs(deps.dataDir),
    readApiKey: deps.readImageApiKey,
    enabled: deps.imageryEnabled !== false,
    logger: log
  })

  const contentRun = createContentRunManager({
    db: deps.database,
    enabled: deps.contentRunEnabled !== false,
    logger: log
  })

  return {
    projects,
    business,
    watchlist,
    knowledge,
    contextEngine,
    advisor,
    content,
    scan,
    hot,
    hotScore,
    contentRun,
    images
  }
}
