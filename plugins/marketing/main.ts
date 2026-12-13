// plugins/marketing/main.ts —— 营销域插件（Phase 3）
//
// 装配顺序：插件库 migrate → createMarketingRuntime → 注册 marketing:* / advisor / scan / content / hot 通道。
// 默认启用（承接 3.0/2.0 已有功能；用户可在能力中心关闭）。

import type { PluginContext } from '@umi/plugin-sdk/official'
import { definePlugin } from '@umi/plugin-sdk/official'
import { createMarketingRuntime, type MarketingRuntime } from './domain/runtime'
import { setChannelRegistrar } from './main/ipc/channelRegistrar'
import { registerMarketingIpc } from './main/ipc/marketing'
import { registerAdvisorIpc } from './main/ipc/advisor'
import { registerScanIpc } from './main/ipc/scan'
import { registerContentIpc } from './main/ipc/content'
import { registerContentRunIpc } from './main/ipc/contentRun'
import { registerImageIpc, setCoverImagesStore, setImageAssetsStore, setImageAssistant, setImageExportDataDir, setImageStylesStore } from './main/ipc/image'
import { createContentImagesStore } from './domain/contentImages'
import { createCoverImagesStore } from './domain/coverImages'
import { createImageAssistant } from './domain/imageAssistant'
import { createImageStylesStore } from './domain/imageStyles'
import { pickImageApiKey } from './domain/imageGen'
import { setContentImagesStore, setContentRunManager, setContentExportDataDir } from './main/ipc/content'
import { setKnowledgeAnalysis } from './main/ipc/marketing'
import { createKnowledgeAnalysisStore } from './domain/knowledgeAnalysis'
import { createKnowledgeAnalyzer } from './domain/knowledgeAnalyzer'
import { setProjectImagesStore } from './main/ipc/marketing'
import { registerHotIpc } from './main/ipc/hot'
// 排班配置键唯一真源在域层常量，main.ts 只读它（IPC 读写用的是同一个）
import { HOT_SCHEDULE_CONFIG_KEY } from './domain/hotManager'
import { registerMarketingGatewayIpc } from './main/ipc/gateway'
import { abortAllAdvisorStreams } from './main/ipc/advisor'
import { abortAllContentGenerations } from './main/ipc/content'
import { abortAllScanStreams } from './main/ipc/scan'
import { abortAllPromptOptimizes } from './main/ipc/prompt'
import { join } from 'node:path'
import { resolvePdfjsAssets, resolveResourcesRoot } from '@umi/plugin-sdk/official-knowledge'
import { buildOpenClawGateway } from './gatewayAdapter'
import { createPromptOverrideStore } from './domain/promptOverrides'
import type { PromptOverrideMap } from './domain/promptRegistry'
import { registerPromptIpc } from './main/ipc/prompt'
import { createPromptLock } from './main/ipc/promptLock'
import {
  clearLegacyImportRetry,
  registerLegacyImportRetry,
  importTableData,
  MARKETING_TABLES,
  HOST_APP_META_PREFIXES
} from '@umi/plugin-sdk/official-import'

let runtime: MarketingRuntime | null = null

/** 停用/清理时统一收尾：在途 collector、Advisor/扫描件/内容生成的 SSE 全部中止 */
function stopBackgroundWork(marketing: MarketingRuntime): void {
  const attempt = (label: string, fn: () => number): void => {
    try {
      const n = fn()
      if (n > 0) console.log(`[marketing] 停用：已中止 ${n} 个${label}`)
    } catch (e) {
      console.warn(`[marketing] 停用中止${label}失败：`, (e as Error)?.message ?? e)
    }
  }
  attempt('热点采集', () => marketing.hot.cancelActiveCollectors())
  attempt('Advisor 流', () => abortAllAdvisorStreams())
  attempt('扫描件识别', () => abortAllScanStreams())
  attempt('内容生成', () => abortAllContentGenerations())
  attempt('提示词优化', () => abortAllPromptOptimizes())
}

/**
 * 插件库 API → plugins/marketing/main/ipc/marketing.ts 需要的 DatabaseClient 形状。
 *
 * 该文件只用到 dbStatus / ping / metaGet / metaSet / request 五个方法；
 * 其余依赖（project/business/knowledge）都走 Manager，不直接碰库。
 */
function databaseFacade(db: NonNullable<PluginContext['services']['db']>) {
  return {
    dbStatus: async (options?: { initialize?: boolean }) => ({
      path: db.path,
      schemaVersion: 0,
      tableCount: 0,
      initialized: true,
      ...options
    }),
    ping: async () => true,
    metaGet: (key: string) => db.metaGet(key),
    metaSet: (key: string, value: string | null) => db.metaSet(key, value),
    request: (method: string, params?: Record<string, unknown>) => db.request(method, params)
  }
}

export default definePlugin({
  async activate(ctx) {
    const db = ctx.services.db
    const openclaw = ctx.services.openclaw
    const hostOps = ctx.services.hostOps
    // 4.2 B3：后台任务中止登记（宿主退出时统一调用，不再反向依赖本插件内部函数）
    const abort = ctx.services.abort

    if (!db || !openclaw || !hostOps) {
      throw new Error('marketing 插件缺少必需服务（db / openclaw / hostOps）')
    }

    await db.migrate()

    // R24 回归：ctx.host.paths.resourcesPath 是 Electron 的 process.resourcesPath
    // （dev = node_modules/electron/dist/resources），不是本仓 resources/ 资产根。
    // collector / pdfjs 都在 resources/ 下，必须按 dev(appPath/resources) / 安装包
    // (resourcesPath/resources) 双路径解析，否则 dev 下会算出不存在的 collector 路径。
    const assetRoots = {
      isPackaged: ctx.host.paths.isPackaged,
      appPath: ctx.host.paths.appPath,
      resourcesPath: ctx.host.paths.resourcesPath
    }
    const resourcesRoot = resolveResourcesRoot(assetRoots)

    // 提示词管理一期：激活时从插件 KV 读覆盖表（不可变版本 + 活动指针）。
    // 读失败 fail-open 成空表——一条提示词配置坏掉不能挡住老板发内容（与注册表同一红线）。
    // 写路径（编辑/回滚/还原）在二期 IPC 落地，一期只读、只做解析归因与快照打标。
    const promptStore = createPromptOverrideStore({ kv: ctx.services.kv ?? null, logger: ctx.logger })
    let promptOverrideMap: PromptOverrideMap = {}
    try {
      promptOverrideMap = await promptStore.load()
    } catch (e) {
      ctx.logger.warn(`[marketing] 提示词覆盖加载失败，回落内置默认: ${String(e)}`)
    }
    // 运行时 Manager 读这一个闭包变量；二期 IPC（registerPromptIpc）复用同一个 promptStore，
    // 每次写盘成功经 onPersist 回调刷新这里——保证改词后本进程 AI 立即用新版，不用重启。
    const getPromptOverrides = (): PromptOverrideMap => promptOverrideMap

    const marketing = createMarketingRuntime({
      database: db,
      gateway: buildOpenClawGateway(openclaw),
      dataDir: ctx.host.dataDir,
      pdfjsAssets: resolvePdfjsAssets(assetRoots),
      nodePath: ctx.host.paths.nodePath,
      collectorScriptPath: join(resourcesRoot, 'collector', 'index.mjs'),
      // 栅格化前预检：没配多模态模型就直接返回，别先花几秒解码 PDF（Phase 4 审查 #7）
      multimodalConfigured: ctx.services.hostOps
        ? () => ctx.services.hostOps!.isMultimodalConfigured()
        : undefined,
      getDailyhotBase: () => ctx.services.config?.get('dailyhotBase') ?? null,
      // v1.34：采集排班（间隔 1–6h + 休眠窗）走插件配置；每 tick 现读，保存后无需重启。
      // 键用域层常量（与 main/ipc/hot.ts 的读写同源），别在这里重写字面量，否则改名会静默失效
      getSchedule: () =>
        (ctx.services.config?.get(HOT_SCHEDULE_CONFIG_KEY) as
          | { intervalHours?: number; sleepStart?: string | null; sleepEnd?: string | null }
          | undefined) ?? null,
      // F1：生成记录默认开（记录 fail-safe，不影响生成）；配置显式 false 时完全静默
      contentRunEnabled: ctx.services.config?.get('contentRunEnabled') !== false,
      // M3a：配图 Key 独立配置优先；没配就复用模型配置页里 ark- 前缀的 Key。
      // 只经 env 交给 skill 子进程（不落盘、不进命令行），见 imageGen 的安全红线。
      readImageApiKey: async () => (await resolveImageKey()).key,
      imageryEnabled: ctx.services.config?.get('imageryEnabled') !== false,
      promptOverrides: getPromptOverrides,
      logger: (m) => ctx.logger.info(m)
    })

    // 资料分析（phase 1）：结果存插件 KV（不改表结构）；分析用非流式 chat，一次一份串行。
    // 未注入服务时通道返回「未启用」，不影响导入/生成。
    const analysisStore = createKnowledgeAnalysisStore({ kv: ctx.services.kv ?? null })
    // phase 2/3：内容生成用分析结果做 doc_type 过滤 / keywords 加权 / 分块检索
    marketing.contextEngine.setKnowledgeAnalysisSource(analysisStore)
    // phase 3 尾巴：热点评分用资料分析 keywords 做选题匹配（分析结果只读，不写业务数据）
    marketing.hotScore.setAnalysisKeywords(async (projectId, limit = 20) => {
      const records = await analysisStore.list(projectId)
      const seen = new Set<string>()
      for (const record of records) {
        // 与内容生成同一口径：角色类资料的关键词不进商家选题匹配
        if (record.status !== 'done' || record.docType === 'character') continue
        for (const keyword of record.keywords) seen.add(keyword)
      }
      return [...seen].slice(0, limit)
    })
    const analysisGateway = buildOpenClawGateway(openclaw)
    const knowledgeAnalyzer = createKnowledgeAnalyzer({
      gateway: analysisGateway,
      store: analysisStore,
      logger: (m) => ctx.logger.info(m)
    })
    // 插件停用/退出：中止在途分析（不让它继续烧 token，也不把结果写回已清 KV）
    ctx.onDispose(() => knowledgeAnalyzer.abortAll())

    // M3c-1：配图资产索引（内容 → 图片记录）。用插件 KV 持久化，避免加表带来的
    // db-worker 白名单 / MARKETING_TABLES 断言连锁改动；KV 未注入时索引自动关闭。
    const contentImages = createContentImagesStore({
      kv: ctx.services.kv ?? null,
      assetsRoot: join(ctx.host.dataDir, 'plugins', 'marketing', 'assets'),
      logger: (m) => ctx.logger.info(m)
    })
    // 只出封面：封面不建内容记录 → 没有 contentId 索引，单独记「封面记录」+ 保留策略，
    // 并在激活时清扫崩溃/旧版本留下的悬空 `assets/cover-*`（内容配图的 img-* 不碰）。
    const coverImages = createCoverImagesStore({
      kv: ctx.services.kv ?? null,
      assetsRoot: join(ctx.host.dataDir, 'plugins', 'marketing', 'assets'),
      logger: (m) => ctx.logger.info(m)
    })
    // P1：本地「学到的风格」库（插件 KV；未注入时自动关闭，内置 12 个风格仍可用）
    const imageStyleStore = createImageStylesStore({
      kv: ctx.services.kv ?? null,
      logger: (m) => ctx.logger.info(m)
    })

    // M3a：配图 Key 设置入口（Key 只走 safeStorage；状态只回来源不回本体）
    //
    // 生成链路（readImageApiKey）与设置页（status）共用这一个裁决函数：
    // 分开写两份一旦漂移，就会出「UI 显示已配置、生成时却拿不到 Key」的鬼故事。
    // hostOps 已在 activate 开头断言过（缺服务直接抛），这里用局部变量而不是 `ctx.services.hostOps?`；
    // 两个回退方法是**可选**能力（宿主/第三方实现可能没有），所以只对方法判空。
    const secrets = ctx.services.secrets
    const resolveImageKey = async (): Promise<{ key: string | null; source: 'plugin' | 'model' | 'none' }> => {
      const pluginKey = secrets ? await secrets.get('imageApiKey').catch(() => null) : null
      const modelKey = hostOps.resolveImageApiKey
        ? await hostOps.resolveImageApiKey().catch(() => null)
        : null
      return pickImageApiKey(pluginKey, modelKey)
    }

    const imageKeyStore = {
      available: () => secrets?.available?.() === true,
      async status() {
        const resolved = await resolveImageKey()
        // 当前选择的模型与配图的关系（只在 marketing 暴露：第三方拿不到 describeImageModel）
        const capability = hostOps.describeImageModel
          ? await hostOps.describeImageModel().catch(() => null)
          : null
        return { configured: Boolean(resolved.key), source: resolved.source, capability }
      },
      async set(value: string) {
        if (!secrets) {
          throw new Error('当前环境不支持安全存储密钥（safeStorage 不可用）')
        }
        await secrets.set('imageApiKey', value)
      },
      async clear() {
        if (secrets) await secrets.clear('imageApiKey')
      }
    }
    // 宿主不再直读营销插件库：会话键 resolver 由插件注册（A3a）。
    ctx.onDispose(
      hostOps.registerConversationKeyResolver(async (projectId) => {
        const project = await marketing.projects.getProject(projectId)
        return project.conversation_key
      })
    )

    // 旧库数据一次性导入（只读 umi-claw.db → 插件库）：后台跑，失败不写标记
    const legacy = ctx.services.legacyDb
    if (legacy) {
      const runLegacyImport = (force = false) =>
        importTableData({
          source: { request: (method, params) => legacy.list(method.split('.')[0], params) },
          target: db,
          pluginDataDir: join(ctx.host.dataDir, 'plugins', 'marketing'),
          tables: MARKETING_TABLES,
          skipKeyPrefixes: HOST_APP_META_PREFIXES,
          force,
          logger: (line) => ctx.logger.info(line)
        })
      void runLegacyImport().catch((e) =>
        ctx.logger.warn('旧库数据导入失败（可点顶部横幅重试）', e)
      )
      // 4.0.2 P2：宿主的「重试导入」按钮经 services 注册表调到这里
      registerLegacyImportRetry('marketing', async () => {
        const result = await runLegacyImport(true)
        ctx.logger.info('旧库数据导入重试完成：' + JSON.stringify(result.counts))
      })
      // 激活失败时内核只跑 disposers（不调 deactivate）：必须靠 onDispose 摘掉执行器
      ctx.onDispose(() => clearLegacyImportRetry('marketing'))
    }

    // 所有 marketing:* 通道走同一注册器：停用插件时由内核统一摘除
    setChannelRegistrar({
      handle: (channel, fn) =>
        ctx.registerChannelIpc(channel, (_payload, _event, args) => fn(...((args ?? []) as unknown[]))),
      handleEvent: (channel, fn) =>
        ctx.registerChannelIpc(channel, (_payload, event, args) =>
          fn(event as never, ...((args ?? []) as unknown[]))
        )
    })

    // 激活后立刻尝试一次（不阻塞激活：失败只记日志）
    void marketing.hot.tickDue().catch(() => undefined)

    // F1：把上次进程留下的 running 收口成 failed（「死在半路」必须能识别）。
    // 不 await：激活总预算 5000ms，扫描只是收尾工作，失败也不能把插件打成 failed。
    void marketing.contentRun
      .recoverOnStartup()
      .catch((e) => ctx.logger.warn('生成记录启动扫描失败（不影响激活）', e))

    try {
      const facade = databaseFacade(db) as never
      registerMarketingIpc(
        facade,
        marketing.projects,
        marketing.business,
        marketing.watchlist,
        marketing.knowledge
      )
      registerAdvisorIpc(marketing.advisor)
      registerScanIpc(marketing.scan, marketing.knowledge)
      registerContentIpc(marketing.content)
      // F1：生成记录单独注入（保持 registerContentIpc 的调用形状不被测试契约锁打断）
      setContentRunManager(marketing.contentRun)
      // M3c-1：删内容 / 删商家时级联清配图索引与文件
      setContentImagesStore(contentImages)
      setProjectImagesStore(contentImages)
      registerContentRunIpc(marketing.contentRun)
      registerImageIpc(marketing.images, imageKeyStore)
      // P1：参考图学风格 + AI 方案建议（都走同一个 openclaw 窄网关，失败显式降级）
      setImageAssistant(
        createImageAssistant({
          gateway: buildOpenClawGateway(openclaw),
          logger: (m) => ctx.logger.info(m)
        })
      )
      setImageStylesStore(imageStyleStore)
      // P2：导出发布包落到 <dataDir>/exports/<projectId>/...
      setImageExportDataDir(ctx.host.dataDir)
      setContentExportDataDir(ctx.host.dataDir)
      // M3c-1：生成成功后把资产索引到内容下（刷新/重开后还能看到历史配图）
      setImageAssetsStore(contentImages)
      // 只出封面：生成成功后写封面记录（保留策略/启动清扫靠它）；同时启动时扫一遍悬空目录
      setCoverImagesStore(coverImages)
      void coverImages
        .sweepOrphans()
        .catch((e) => ctx.logger.warn('封面资产清扫失败（不影响激活）', e))
      registerHotIpc(marketing.hot, marketing.hotScore, { config: ctx.services.config ?? null })
      // 资料分析：列表/单篇/批量（分析与导入解耦，导入成功由 UI 触发）
      setKnowledgeAnalysis(analysisStore, knowledgeAnalyzer)
      // marketing:gateway:* 也归本插件（宿主不再代劳，停用即摘）
      registerMarketingGatewayIpc(buildOpenClawGateway(openclaw))
      // 提示词管理二期 2a-1：覆盖写入 IPC + 编辑锁（PIN 走 safeStorage，命名空间见 §6 密钥约定）。
      // store 复用上面 activate 建的同一个实例，onPersist 把最新覆盖表刷回 Manager 闭包。
      const promptLock = createPromptLock({
        secrets: ctx.services.secrets ?? null,
        secretKey: 'plugin:marketing:promptEditPin'
      })
      registerPromptIpc({
        kv: ctx.services.kv ?? null,
        lock: promptLock,
        store: promptStore,
        // 2b AI 优化：复用同一个 openclaw 窄网关（与 gateway IPC 同构造，每次独立适配器实例）
        gateway: buildOpenClawGateway(openclaw),
        onPersist: (overrides) => {
          promptOverrideMap = overrides
        }
      })
    } catch (e) {
      setChannelRegistrar(null)
      throw e
    }

    // 热点后台采集：60s 一轮，随插件启停（宿主不再持有定时器）
    ctx.jobs.every(
      60_000,
      async () => {
        try {
          const summary = await marketing.hot.tickDue()
          if (summary) {
            ctx.logger.info(`[hot] 定时采集 total=${summary.topicsTotal} +${summary.inserted}`)
          }
        } catch (e) {
          ctx.logger.warn('[hot] 定时采集失败', { message: (e as Error)?.message ?? String(e) })
        }
      },
      { name: 'hot-tick' }
    )

    // 系统唤醒后立即补一轮（宿主把 powerMonitor.resume 广播成 onResume）
    const offResume = ctx.host.onResume?.(() => {
      void marketing.hot.tickDue().catch((e) => ctx.logger.warn('[hot] 唤醒补采失败', { message: String(e) }))
    })
    if (offResume) ctx.onDispose(offResume)

    // 注册阶段结束：复位注册器，避免宿主后续注册自己的通道时被劫持（审查 P0#1）
    setChannelRegistrar(null)

    runtime = marketing
    ctx.logger.info(`营销域就绪（库 ${db.path}）`)

    // 4.2 B3：把「中止本插件后台任务」登记给宿主（停用时自动摘除）
    if (abort) {
      ctx.onDispose(
        abort.register('marketing', () => {
          let n = 0
          const attempt = (fn: () => number): void => {
            try {
              n += fn()
            } catch {
              /* 尽力而为 */
            }
          }
          attempt(() => marketing.hot.cancelActiveCollectors())
          attempt(() => abortAllAdvisorStreams())
          attempt(() => abortAllScanStreams())
          attempt(() => abortAllContentGenerations())
          attempt(() => abortAllPromptOptimizes())
          return n
        })
      )
    }

    return () => {
      // 停用要把后台任务一起收掉：collector 最长 45s、SSE 还在烧 token，
      // 而通道已摘除（用户连停止按钮都点不了）——必须先 abort 再让内核 dispose 库（审查 #5）。
      clearLegacyImportRetry('marketing')
      stopBackgroundWork(marketing)
      runtime = null
      setChannelRegistrar(null)
    }
  },
  deactivate() {
    clearLegacyImportRetry('marketing')
    if (runtime) stopBackgroundWork(runtime)
    runtime = null
    setChannelRegistrar(null)
  }
})
