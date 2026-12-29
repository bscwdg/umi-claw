// electron/main/character/wiring.ts —— 角色模块唯一接线点
//
// index.ts 只调用一次 registerCharacter()；其余模块不直接 import 本目录以外的东西。
// 初始化失败只降级角色自身，绝不阻断宿主启动（红线 2）。

import { globalShortcut, screen, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { CharacterManager } from './manager'
import { registerCharacterIpc, type CharacterIpcDisposer } from './ipc'
import { CharacterStore } from './store'
import { applyAgentPatch, createOpenClawCliRunner, removeAgentEntry } from './agentPatchRunner'
import { createProactiveSender, readConversationsFromDb, readConversationsFromDbStrict } from './proactiveSender'
import {
  CHARACTER_AGENT_ID,
  CHARACTER_AGENT_MODEL,
  isAgentRosterConfigValid,
  isAgentWorkspaceStrict,
  readAgentEntry
} from './agentConfig'
import { loadPersonaTemplates, runBootstrap } from './bootstrap'
import { parseLifeDeck, type LifeDeck } from './contentCards'
import { createEmptyContentDeck, parseContentDeck, type ContentDeck } from './contentEngine'
import { deliverVoice, type QqBotCreds } from './qqVoice'
import { sendQqProactiveText, parseQqC2cOpenid } from './qqProactiveText'
import {
  maskQqOpenid,
  pickProactiveStickerOpenid,
  pickQqVoiceOpenid,
  qqCredsErrorDetail,
  resolveQqC2cCreds
} from './voiceTarget'
import { readRecentChat } from './recentChat'
import { legacyGroupCleanupPaths, removePathsCollectingFailures } from './legacyGroupCleanup'
import { isVoiceRequest } from './voicePolicy'
import { formatSearchContext, looksLikeRecallQuery, withTimeout } from './searchContext'
import { buildMemoryContext, recallDates } from './memoryRecall'
import { composePersonaFiles, exportPersonaPackage, importPersonaPackage, writeManagedFiles } from './persona'
import { validateKnowledgeImport, writeKnowledgeFiles } from './knowledgeImport'
import { archiveWorkspaceMemory, deleteMemory, listMemories, readMemory, saveMemoryDiary } from './memoryAdmin'
import { devicePairingFilePath } from '../device/pairingStore'
import {
  clearAllChatChannels,
  clearChatChannels,
  listChatChannels,
  setChatChannels
} from './channelBindings'
import {
  loadAppearancePackView,
  loadPetAppearance,
  previewAppearanceSlot,
  removeAppearanceSlot,
  removePetAppearanceFile,
  saveAppearanceSlot,
  savePetAppearance,
  type AppearanceSlot,
  type PetAppearanceMeta
} from './petAppearance'
import {
  getActivePetPack,
  importPetPack,
  isSafePetPackId,
  listPetPacks,
  petPackExists,
  removePetPack
} from './petPack'
import { clearPetUserDataForScope } from './petUserData'
import { PetWindowController, type PetMenuAction } from './petWindow'
import {
  CharacterChatService,
  type CharacterChatFn,
  type CharacterChatSource,
  type CharacterChatStreamEvent
} from './chat'
import {
  createReplyDeduper,
  createStickerStore,
  mapMoodToEmotion,
  type StickerImportInput,
  type StickerUpdatePatch
} from './stickerStore'
import { seedBuiltinStickers } from './builtinStickers'
import { createContentStore } from './contentStore'
import { createContentLibrary } from './contentLibrary'
import { sendSticker } from './stickerSender'
import { estimateTokens } from './usage'
import { createBackupBundle } from './backupBundle'
import {
  importPack,
  readPackDir,
  readPackZip,
  snapshotCurrent,
  summarizePack,
  type CharacterPackPlan,
  type CharacterPackTarget
} from './packBundle'
import type { GenerateProactiveText } from './proactiveWriter'
import type { DeleteScope } from './safety'
import {
  CHARACTER_CHANNELS,
  CharacterError,
  CHARACTER_ERROR_CODES,
  clampPetPosition,
  FISH_KEYS,
  mergePetPositionForSync,
  type CharacterEvent,
  type CharacterKv,
  type CharacterChatSession,
  type CharacterSettings
} from './types'
import type { DeviceBridgeControl } from '../device/bridgeConfig'

/** 点击穿透的逃生热键（穿透开启时注册；关掉即注销） */
export const CLICK_THROUGH_SHORTCUT = 'CommandOrControl+Alt+F'

export interface CharacterCliConfig {
  nodePath: string
  cliPath: string
  env: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
}

export interface CharacterPetWindowConfig {
  preloadPath: string
  devRendererUrl?: string
  prodRendererUrl: string
}

export interface CharacterWiringDeps {
  /** 宿主 app_meta KV（work.db；与 voice 同库同口径） */
  kv: CharacterKv
  /**
   * 角色 KV 批量读写（4.4 单文件备份用）。
   * 只有 CharacterKvStore 提供；缺省则备份功能显示「未接线」（其它功能不受影响）。
   */
  kvBulk?: {
    readAll: () => Promise<Record<string, string>>
    writeMany: (entries: Record<string, string | null>) => Promise<unknown>
  }
  /** 应用数据目录（<dataDir>/config/.openclaw/workspace-feiyu 在这里） */
  dataDir: string
  /** 人格模板目录（开发态 app/resources/character/persona；打包态 resources/...） */
  personaSourceDir: string
  /** openclaw.json 路径（只读校验 agent 条目） */
  configPath: string
  /** 用户显式清空渠道或删除全部数据时，清掉群策略自愈暂存的旧 feiyu 绑定 */
  clearPendingGroupBindings?: (configPath: string) => void
  /** 官方 CLI 子进程配置 */
  cli: CharacterCliConfig
  /** gateway 聊天函数（index.ts 用 workGatewayClient.createChatStream 注入；缺省则聊天不可用） */
  chat?: CharacterChatFn
  /** 角色 agent 模型路由（默认 openclaw/feiyu） */
  chatModel?: string
  /** 桌宠窗口配置（C03）；缺省则不建窗口 */
  petWindow?: CharacterPetWindowConfig
  /** 桌宠菜单里的「聊两句 / 设置」回调（由 index.ts 聚焦主窗） */
  onPetAction?: (action: PetMenuAction) => void
  /** 主动消息外发（缺省走 proactiveSender：发到最近聊天的已绑定渠道；不做则只发应用内气泡） */
  sendProactive?: (message: { text: string; channel: 'external' | 'app' }) => Promise<boolean>
  /** 日记生成（index.ts 用 gateway 非流式 chat + openclaw/feiyu） */
  generateDiary?: (prompt: string, meta: { date: string }) => Promise<string>
  /** 主动消息 agent 改写（feiyu 一次性生成；失败时 manager 回退模板） */
  generateProactiveText?: GenerateProactiveText
  /** 预检索（性能）：像在问过去/笔记时由宿主直接查 Obsidian，命中片段注入本轮上下文 */
  searchKnowledge?: (
    query: string
  ) => Promise<Array<{ path: string; content: string; score: number }>>
  /** 语音条（C08）：TTS 出 16k WAV + QQ 凭据；缺省则语音条不可用（降级文字） */
  voice?: {
    speakPcm: (text: string) => Promise<Uint8Array>
    creds: () => QqBotCreds | null
    encodeSilk?: (pcm: Uint8Array, sampleRate: number) => Promise<Uint8Array>
  }
  /** QQ App 凭据（appId/clientSecret）；主动文本直发时 openid 从会话 target 取 */
  qqAppCreds?: () => { appId: string; clientSecret: string } | null
  /** 既有 Obsidian vault 路径（只在其下建 `大肥鱼/`，不新增知识库） */
  obsidianVaultPath?: () => string | undefined
  /** 知识体检（4.3）：vault/MCP/索引/角色笔记数；由宿主装配，缺省则 UI 显示未接线 */
  knowledgeStatus?: () => unknown
  gatewayReady?: () => boolean
  qqReady?: () => boolean
  ttsReady?: () => boolean
  /** 入站语音转文字（豆包单向流式）：由宿主注入，角色只消费并记账 */
  stt?: {
    transcribe: (input: {
      pcmBase64: string
      sampleRate?: number
      language?: string
    }) => Promise<{ text: string; durationMs?: number }>
  }
  /** STT 是否就绪（语音页开关 + Key）；缺省按未就绪 */
  sttReady?: () => boolean
  /** 大肥鱼配套硬件设备桥（P3；由宿主 startup 注入） */
  deviceBridge?: DeviceBridgeControl
  memorySearchReady?: () => boolean
  /**
   * 群聊策略同步（4.5）：把 settings.group 编译成 OpenClaw 配置（qqbot groups + guard 插件）。
   * 由宿主在 index.ts/services.characterHost 注入（写盘是宿主能力，角色模块不自写 openclaw.json）。
   * 缺省则跳过（纯测试装配/降级场景），失败只记日志，不阻塞启动与设置保存。
   */
  syncGroupPolicy?: (settings: CharacterSettings) => Promise<void>
  /**
   * 「删除全部数据」（scope=all）额外清理的宿主级路径（P0-3：审批审计等）。
   * 由 index.ts 注入——角色模块不直接 import 其它宿主模块；scope 非 all 由注入方返回空数组。
   */
  deleteAllCleanupPaths?: (scope: DeleteScope) => string[]
  logger?: (message: string) => void
  onEvent?: (event: CharacterEvent) => void
  now?: () => number
}

export interface CharacterVoiceTurnReply {
  text: string
  emotion?: string
  blocked?: boolean
  aborted?: boolean
}

export interface CharacterVoiceTurnChatHandle {
  /** 等待本轮聊天完成；取消后 resolve 为 aborted=true */
  done: Promise<CharacterVoiceTurnReply>
  cancel: () => void
}

/**
 * 设备桥消费的大肥鱼语音回合窄接口。
 * STT/聊天/安全筛选/关系与用量记账全部留在角色模块内，设备桥不重拼。
 */
export interface CharacterVoiceTurn {
  sttReady: () => Promise<boolean>
  /** 大肥鱼语音总开关 + 角色启用；false 时设备桥只发文本不朗读 */
  ttsEnabled: () => Promise<boolean>
  transcribe: (input: { pcmBase64: string }) => Promise<{ text: string; durationMs?: number }>
  chat: (input: {
    text: string
    session?: CharacterChatSession
    source?: CharacterChatSource
  }) => CharacterVoiceTurnChatHandle
}

export interface CharacterWiringResult {
  manager: CharacterManager | null
  /** 设备桥/其它宿主模块调用大肥鱼 STT+聊天的窄接口；角色降级时为 null */
  voiceTurn?: CharacterVoiceTurn | null
  dispose: () => Promise<void>
}

/** 幂等：同一进程只允许一份角色装配（重复调用返回已注册实例，避免第二次静默失效） */
let activeWiring: Promise<CharacterWiringResult> | null = null

export function registerCharacter(deps: CharacterWiringDeps): Promise<CharacterWiringResult> {
  if (activeWiring) return activeWiring
  activeWiring = registerCharacterInternal(deps)
    .then((result) => {
      // 降级（manager=null）不缓存：允许调用方修复环境后重试
      if (!result.manager) activeWiring = null
      return result
    })
    .catch((error) => {
      activeWiring = null
      throw error
    })
  return activeWiring
}

async function registerCharacterInternal(
  deps: CharacterWiringDeps
): Promise<CharacterWiringResult> {
  const logger = deps.logger ?? ((message: string) => console.log(message))
  let ipcDisposer: CharacterIpcDisposer | null = null
  let pet: PetWindowController | null = null
  let managerRef: CharacterManager | null = null

  const updateShortcut = (on: boolean): void => {
    try {
      const registered = globalShortcut.isRegistered(CLICK_THROUGH_SHORTCUT)
      if (on && !registered) {
        const ok = globalShortcut.register(CLICK_THROUGH_SHORTCUT, () => {
          pet?.applyClickThrough(false)
          void managerRef
            ?.updateSettings({ pet: { clickThrough: false } })
            .catch(() => undefined)
        })
        if (!ok) {
          // 逃生热键注册失败时绝不能保持穿透，否则用户被锁在窗外
          logger('[character] 穿透逃生热键注册失败，已自动关闭穿透')
          pet?.applyClickThrough(false)
          void managerRef?.updateSettings({ pet: { clickThrough: false } }).catch(() => undefined)
        }
      } else if (!on && registered) {
        globalShortcut.unregister(CLICK_THROUGH_SHORTCUT)
      }
    } catch (error) {
      logger(`[character] 穿透逃生热键注册失败: ${(error as Error)?.message ?? String(error)}`)
      pet?.applyClickThrough(false)
      void managerRef?.updateSettings({ pet: { clickThrough: false } }).catch(() => undefined)
    }
  }

  try {
    const store = new CharacterStore({ kv: deps.kv, now: deps.now })
    const workspaceDir = join(deps.dataDir, 'config', '.openclaw', 'workspace-feiyu')

    // 4.4 表情包：图片落 <dataDir>/character/stickers/，元数据 stickers.json；
    // 发送复用 qqVoice 的 token/JSON 上传栈（credential 只读 openclaw.json）
    const stickerStore = createStickerStore({ dataDir: deps.dataDir, now: deps.now })
    // 内置许可表情只播种一次；标记记在 KV，用户删除后不复活。资源缺失/索引被替换时
    // 只降级为「没有内置图」，不能阻断角色模块初始化（红线 2）。
    try {
      await seedBuiltinStickers({
        store: stickerStore,
        kv: deps.kv,
        characterDir: dirname(deps.personaSourceDir),
        logger: deps.logger
      })
    } catch (error) {
      deps.logger?.(
        `[character] 内置表情包载入失败（不阻塞初始化）：${(error as Error)?.message ?? String(error)}`
      )
    }
    // 服务端「每轮回复最多 1 张」幂等（UI 传 runId；有界 FIFO）
    const stickerReplyDeduper = createReplyDeduper(200)
    // 用户主动消息语料：内置 resources 只读 + 用户文件合并（contentStore 纯 Node，可被验收打真源码）
    const loadBuiltinContentDeck = async (): Promise<ContentDeck> => {
      try {
        const dir = join(dirname(deps.personaSourceDir), 'cards')
        return parseContentDeck({
          topics: JSON.parse(readFileSync(join(dir, 'topics.v1.json'), 'utf8')),
          lines: JSON.parse(readFileSync(join(dir, 'lines.v1.json'), 'utf8'))
        })
      } catch (error) {
        logger(
          `[character] 内置话题/台词内容包加载失败，退回空包: ${(error as Error)?.message ?? String(error)}`
        )
        return createEmptyContentDeck()
      }
    }
    const loadBuiltinLifeDeck = async (): Promise<LifeDeck> => {
      try {
        const file = join(dirname(deps.personaSourceDir), 'cards', 'life-cards.v1.json')
        return parseLifeDeck(JSON.parse(readFileSync(file, 'utf8')))
      } catch (error) {
        logger(
          `[character] 内置生活卡加载失败，退回空卡池: ${(error as Error)?.message ?? String(error)}`
        )
        return { schema: 'fish-life-cards/1', version: '0.0.0', cards: [] }
      }
    }
    const contentStore = createContentStore({
      dataDir: deps.dataDir,
      loadBuiltin: loadBuiltinContentDeck,
      loadBuiltinLife: loadBuiltinLifeDeck,
      logger
    })
    // 通用内容库 facade：IPC/UI 与未来的 agent 工具都经它做「列出/新增/删除/停用/恢复」，
    // 避免每种内容类型各写一套 CRUD；新增内容类型只需扩展 contentLibrary。
    const contentLibrary = createContentLibrary({ store: contentStore, logger })
    // 4.4 单文件备份：zip 内含 manifest + kv(settings/state/day) + 人格 + workspace 日记 + 表情包，
    // 不含密钥/token/截图/日志；kvBulk 缺省时降级为「未接线」，不影响角色其它功能
    const backupBundle = deps.kvBulk
      ? createBackupBundle({
          dataDir: deps.dataDir,
          workspaceDir,
          kv: deps.kvBulk,
          now: deps.now,
          logger
        })
      : null

    // 桌宠自定义形象：文件在 <dataDir>/character/pet-appearance/，元数据在 KV（4.3 P4）
    const petAppearanceBase = join(deps.dataDir, 'character')
    const readActivePetPackId = async (): Promise<string | null> => {
      try {
        const raw = await deps.kv.get(FISH_KEYS.petPack)
        return isSafePetPackId(raw) ? raw : null
      } catch {
        return null
      }
    }
    // 导入/删除/启用共享一条串行队列：remove 与 select 交错时不能把刚启用的 KV 又清空。
    let petPackQueue: Promise<unknown> = Promise.resolve()
    const withPetPackQueue = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = petPackQueue.then(fn, fn)
      petPackQueue = run.then(
        () => undefined,
        () => undefined
      )
      return run
    }
    const readPetAppearanceMeta = async (): Promise<PetAppearanceMeta | null> => {
      try {
        const raw = await deps.kv.get(FISH_KEYS.petAppearance)
        if (!raw) return null
        const parsed = JSON.parse(raw) as Partial<PetAppearanceMeta>
        if (
          typeof parsed?.file !== 'string' ||
          !parsed.file ||
          typeof parsed?.mime !== 'string' ||
          typeof parsed?.importedAt !== 'number' ||
          typeof parsed?.bytes !== 'number'
        ) {
          return null
        }
        return {
          file: parsed.file,
          mime: parsed.mime as PetAppearanceMeta['mime'],
          importedAt: parsed.importedAt,
          bytes: parsed.bytes
        }
      } catch {
        return null
      }
    }
    const broadcastPetAppearance = (): void => {
      try {
        pet?.broadcast('character:event', { type: 'appearance', at: Date.now() })
      } catch {
        /* 桌宠窗口可能还没创建 */
      }
    }
    // 官方 CLI 子进程（渠道绑定 / 引导 / 主动外发共用；先于 manager 创建，供外发闭包使用）
    const runner = createOpenClawCliRunner(deps.cli)
    // QQ 会话库路径（语音/表情包共用；只读，由便携 Node 的 node:sqlite 打开）
    const voiceAgentDbPath = join(
      deps.dataDir,
      'config',
      '.openclaw',
      'agents',
      CHARACTER_AGENT_ID,
      'agent',
      'openclaw-agent.sqlite'
    )
    // 表情包发送/目标查询：优先配置里的完整凭据，否则 App 凭据 + 最近 QQ 私聊会话发现的 openid
    // （PLAN-FISH-CHARACTER §5.7：openid 不要求用户手填，运行期从会话发现；与语音条同口径）
    let warnedCustomProactiveSticker = false
    const resolveStickerCreds = (targetOpenid?: string | null) =>
      resolveQqC2cCreds({
        configuredCreds: deps.voice?.creds() ?? null,
        appCreds: deps.qqAppCreds?.() ?? null,
        ...(targetOpenid ? { targetOpenid } : {}),
        readConversations: async () => {
          // 区分「没有会话」与「读取失败」：后者直接抛给纯函数报 conversation-read-failed
          const result = await readConversationsFromDbStrict(
            deps.cli.nodePath,
            voiceAgentDbPath,
            ['qqbot'],
            logger,
            '表情包'
          )
          if (!result.ok) throw new Error(result.reason ?? 'read-failed')
          return result.conversations
        }
      })
    const proactiveSender = createProactiveSender({
      dataDir: deps.dataDir,
      nodePath: deps.cli.nodePath,
      runner,
      logger,
      // qqbot 不在 OpenClaw CLI 的 channel 列表里；主动文本直接走 QQBot C2C API
      sendDirect: async (target, text) => {
        const appCreds = deps.qqAppCreds?.() ?? null
        const openid = parseQqC2cOpenid(target.target)
        if (!appCreds || !openid) {
          logger('[character] 主动消息 QQ 直发失败：缺少 App 凭据或目标 openid')
          return false
        }
        const result = await sendQqProactiveText({
          creds: { ...appCreds, openid },
          target: target.target,
          text
        })
        if (!result.ok) {
          logger(`[character] 主动消息 QQ 直发失败：${result.reason ?? 'unknown'}`)
          return false
        }
        logger('[character] 主动消息 QQ 直发成功')
        return true
      }
    })
    // 删除全量时再摘 agent 条目（bootstrap 接线在下方，先留可调用位）
    let removeAgentEntryFn: (() => Promise<unknown>) | null = null
    // 群聊策略同步（4.5）：settings 变更（onEvent）与 bootstrap 各触发一次；串行执行，
    // 避免两次配置写并发（openclaw 写盘队列与 CLI config patch 不共享同一把锁）。
    // 写盘实现由宿主注入：角色模块不直接碰 openclaw.json（分层约定 / PLAN-4.0 §17.2）。
    let groupPolicySyncChain: Promise<void> = Promise.resolve()
    // bootstrap 在途时先把 settings 事件挂起：bootstrap 收尾会用最新 settings 同步一次，
    // 否则「启用角色」会在 runBootstrap 的 CLI config patch 同时再写一次 openclaw.json（4.4 踩过撞锁）。
    let bootstrapping = false
    let groupSyncAfterBootstrap = false
    const requestGroupPolicySync = (settings: CharacterSettings): Promise<void> => {
      const sync = deps.syncGroupPolicy
      if (!sync) return groupPolicySyncChain
      groupPolicySyncChain = groupPolicySyncChain.then(async () => {
        try {
          await sync(settings)
        } catch (error) {
          logger(`[character] 群聊策略同步失败: ${(error as Error)?.message ?? String(error)}`)
        }
      })
      return groupPolicySyncChain
    }
    const manager = new CharacterManager({
      store,
      now: deps.now,
      logger,
      onEvent: (event) => {
        if (event.type === 'settings') {
          // 保存/重载/重置设置都走事件，统一在这里同步群聊策略（与 persona 同步同一时机）
          if (bootstrapping) groupSyncAfterBootstrap = true
          else void requestGroupPolicySync(event.payload)
          void syncPet()
          void deps.deviceBridge?.applySettings(event.payload.deviceBridge).catch((error) =>
            logger(`[character] 设备桥设置同步失败: ${(error as Error)?.message ?? String(error)}`)
          )
        }
        if (event.type === 'reset') void chatService?.reloadGeneration().catch(() => undefined)
        // 桌宠窗口也要收到状态/设置事件（尺寸/表情/可见性同步）
        if (event.type === 'emotion') {
          pet?.broadcast(CHARACTER_CHANNELS.emotion, event.payload)
        } else {
          pet?.broadcast('character:event', event)
        }
        deps.onEvent?.(event)
      },
      clampPosition: (x, y, width, height) => {
        const displays = screen.getAllDisplays()
        const primary = screen.getPrimaryDisplay()
        const near = displays.find(
          (d) =>
            x >= d.bounds.x &&
            x < d.bounds.x + d.bounds.width &&
            y >= d.bounds.y &&
            y < d.bounds.y + d.bounds.height
        )
        return clampPetPosition(x, y, width, height, (near ?? primary).workArea)
      },
      // 生活卡：内置 + 用户覆盖 + 停用清单，统一由 contentStore 合并；编辑后 invalidateLifeDeck 生效
      loadLifeDeck: async () => contentStore.exportLifeMerged(),
      // 话题/台词内容包：内置 resources 只读语料 + 用户语料合并；用户文件缺失/损坏由 contentStore 回落，不阻断主动消息
      loadContentDeck: async () => contentStore.mergeForEngine(),
      writeLifeDoc: async (text) => {
        writeFileSync(join(workspaceDir, 'fish', 'LIFE.md'), text, 'utf8')
      },
      // 外发：发到「聊天渠道」里绑定的渠道，选最近聊天的那个；失败由 manager 降级气泡。
      // deps.sendProactive 仍可注入（测试/宿主自定义），生产走下面的默认实现。
      sendProactive:
        deps.sendProactive ??
        (async (message) => {
          if (message.channel === 'app') return false
          return proactiveSender.send(message.text, message.conversationId)
        }),
      // 文字送达后偶尔补一张表情包（仅 QQ 外部渠道；无匹配/无凭据/用户关了表情包返回 false，不重试）
      sendProactiveSticker: async ({ emotion }) => {
        // 先取走「刚发送成功的文字」实际目标：必须跟文字发同一个 QQ 私聊会话（不是配置里固定的 openid）
        const deliveredTarget = proactiveSender.consumeLastDeliveredTarget()
        try {
          const settings = await manager.getSettings()
          if (!settings.stickers?.enabled) return false
        } catch {
          return false
        }
        const openid = pickProactiveStickerOpenid(deliveredTarget)
        if (!openid) {
          // 可选依赖 deps.sendProactive 被自定义注入时无法提供实际目标 → 补图明确跳过（只告警一次）
          if (deps.sendProactive && !warnedCustomProactiveSticker) {
            warnedCustomProactiveSticker = true
            logger('[character] 主动表情包跳过：自定义 sendProactive 未提供实际目标会话，无法保证同会话补图')
          }
          return false
        }
        const credsResolution = await resolveStickerCreds(openid)
        if (!credsResolution.creds) {
          logger(`[character] 主动表情包未发送：${qqCredsErrorDetail(credsResolution.reason)}`)
          return false
        }
        // 先原子占用冷却再发网络：避免网络窗口内聊天自动配图又挑到同一张
        const record = await stickerStore.pickAndReserve(emotion)
        if (!record) return false
        const result = await sendSticker({
          creds: credsResolution.creds,
          filePath: join(stickerStore.paths().dir, record.file),
          format: record.format
        })
        if (!result.ok) {
          await stickerStore.releaseReservation(
            record.id,
            record.cooldownUntil,
            record.previousCooldownUntil
          )
          logger(`[character] 主动表情包发送失败：${result.reason ?? 'unknown'}`)
          return false
        }
        await stickerStore.markUsed(record.id)
        return true
      },
      generateDiary: deps.generateDiary,
      generateProactiveText: deps.generateProactiveText,
      // 主动消息选话题前读最近真实聊天（只读 transcript_events；失败降级为空）
      readRecentChat: () =>
        readRecentChat({
          nodePath: deps.cli.nodePath,
          now: (deps.now ?? Date.now)(),
          dbPath: join(
            deps.dataDir,
            'config',
            '.openclaw',
            'agents',
            CHARACTER_AGENT_ID,
            'agent',
            'openclaw-agent.sqlite'
          ),
          limit: 8
        }),
      readWorkspaceMemory: async (date) => {
        try {
          return readFileSync(join(workspaceDir, 'memory', `${date}.md`), 'utf8')
        } catch {
          return null
        }
      },
      writeWorkspaceMemory: async (date, text) => {
        const dir = join(workspaceDir, 'memory')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${date}.md`), text, 'utf8')
      },
      writeObsidianDiary: async (relPath, text) => {
        const vault = deps.obsidianVaultPath?.()?.trim()
        if (!vault) throw new Error('未配置 Obsidian vault，日记只写 workspace')
        const target = join(vault, ...relPath.split('/'))
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, text, 'utf8')
      },
      obsidianAvailable: () => Boolean(deps.obsidianVaultPath?.()?.trim()),
      deleteWorkspaceFiles: async (scope) => {
        if (scope === 'values') return
        // 日记：从 Obsidian 日记目录移到 归档/<时间戳>，不直接删用户笔记
        const vault = deps.obsidianVaultPath?.()?.trim()
        if (vault) {
          const archiveDir = join(vault, '大肥鱼', '归档', String(Date.now()))
          const diaryDir = join(vault, '大肥鱼', '日记')
          if (existsSync(diaryDir)) {
            try {
              mkdirSync(archiveDir, { recursive: true })
              for (const file of readdirSync(diaryDir)) {
                renameSync(join(diaryDir, file), join(archiveDir, file))
              }
            } catch (error) {
              logger(`[character] 日记归档失败: ${(error as Error)?.message ?? String(error)}`)
            }
          }
          // 约定/大事记（含知识导入的目录形态）也是「记忆」：删除记忆必须一并归档，
          // 否则本地召回/知识检索仍会读到（4.3 P2 复核 P2-4）
          for (const rel of ['关系/约定.md', '关系/约定', '关系/大事记.md', '关系/大事记']) {
            const abs = join(vault, '大肥鱼', ...rel.split('/'))
            if (!existsSync(abs)) continue
            try {
              mkdirSync(archiveDir, { recursive: true })
              renameSync(abs, join(archiveDir, basename(abs)))
            } catch (error) {
              logger(`[character] ${rel} 归档失败: ${(error as Error)?.message ?? String(error)}`)
            }
          }
        }
        // workspace：STATE/LIFE/memory 一定清；全量删除才动人格文件
        // 删除失败不能静默：Windows 文件占用/权限不足时 rmSync 会抛，否则 UI 会误报「全部删除成功」
        const failedRemovals: string[] = []
        const removeSafe = (path: string): void => {
          try {
            rmSync(path, { force: true, recursive: true })
          } catch (error) {
            failedRemovals.push(`${basename(path)}：${(error as Error)?.message ?? String(error)}`)
          }
        }
        // §13.1-4：全量删除时先把 openclaw.json 的 feiyu 条目和渠道绑定摘掉。
        // CLI 失败发生在任何文件删除之前；但 manager 已先 store.reset（既有顺序），
        // 因此失败时 KV 可能已重置、文件/agent 保留，由 manager 回 warning 给 UI。
        if (scope === 'all') {
          try {
            await clearAllChatChannels(runner)
          } catch (error) {
            const message = (error as Error)?.message ?? String(error)
            logger(`[character] 清理渠道绑定失败，已中止删除全部: ${message}`)
            throw new Error(`清理渠道绑定失败，未完成删除全部：${message}`)
          }
          deps.clearPendingGroupBindings?.(deps.configPath)
          if (removeAgentEntryFn) {
            try {
              const result = (await removeAgentEntryFn()) as { ok?: boolean; error?: string } | undefined
              if (result && result.ok === false) {
                // 不能静默：删除 all 后 agent 条目必须消失（§13.1-4）
                throw new Error(result.error ?? 'agent 条目删除失败')
              }
            } catch (error) {
              logger(`[character] 删除 agent 条目失败: ${(error as Error)?.message ?? String(error)}`)
              throw error
            }
          }
        }
        // 4.3 数据安全修复：批量删除不再硬删 workspace 日记，而是归档到 memory-archive/<ts>/memory
        // （无 Obsidian vault 时 workspace 是唯一副本；归档失败也不回退硬删）
        try {
          const archived = archiveWorkspaceMemory(workspaceDir, deps.now ? deps.now() : Date.now())
          if (archived) logger(`[character] workspace 日记已归档: ${archived}`)
        } catch (error) {
          logger(
            `[character] workspace 日记归档失败（保留原目录，不硬删）: ${(error as Error)?.message ?? String(error)}`
          )
          failedRemovals.push(`workspace 日记归档：${(error as Error)?.message ?? String(error)}`)
        }
        removeSafe(join(workspaceDir, 'fish', 'STATE.md'))
        removeSafe(join(workspaceDir, 'fish', 'LIFE.md'))
        // 4.5：4.4 双 agent 遗留（workspace-feiyu-group / agents/feiyu-group）与 feiyu-guard
        // 群语音计数状态只在「删除全部数据」时清（helper 内按 scope 判定；不存在视为已清理）。
        // 失败收集进 failedRemovals → manager 转 warning，不阻断开头的删除主流程。
        failedRemovals.push(
          ...removePathsCollectingFailures(legacyGroupCleanupPaths(deps.dataDir, scope))
        )
        // 删除全部：先清内存里的配对记录，再由宿主清理配对文件；写盘失败也强制清内存
        if (scope === 'all') {
          try {
            const cleared = await deps.deviceBridge?.clearPairings?.(true)
            if (cleared === false) failedRemovals.push('设备配对清理失败')
          } catch (error) {
            const message = (error as Error)?.message ?? String(error)
            logger(`[character] 清理设备配对失败: ${message}`)
            failedRemovals.push(`设备配对清理：${message}`)
          }
          // 必须纳入 failedRemovals：Windows EBUSY 时“删除全部”不能静默保留配对哈希
          removeSafe(devicePairingFilePath(deps.dataDir))
        }
        // P0-3：审批审计是安全记录，只在「删除全部数据」时清（values/memory 与卸载保留数据都保留）。
        // 失败只记日志、不并入 failedRemovals：审计文件可能被运行中的网关短暂占用（Windows EBUSY），
        // 不能因此把「用户数据已删完」的删除全部判成失败；日志也不带完整路径。
        if (deps.deleteAllCleanupPaths) {
          for (const target of deps.deleteAllCleanupPaths(scope)) {
            try {
              rmSync(target, { force: true })
            } catch (error) {
              deps.logger?.(
                `[character] 审批审计清理失败（不影响删除全部）：${basename(target)} ${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}`
              )
            }
          }
        }
        if (scope === 'all') {
          for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md']) {
            removeSafe(join(workspaceDir, file))
          }
          removeSafe(join(workspaceDir, '.fish-managed.json'))
          // 人格备份里也是用户数据（USER.md 等）：全量删除必须一起清，否则"删除全部"不彻底
          removeSafe(join(workspaceDir, '.persona-backup'))
          // 用户语料/停用清单/生活卡都在 character/content；删除全部必须一并清，否则重建后仍停用/仍有旧卡
          removeSafe(join(deps.dataDir, 'character', 'content'))
          // 自定义形象（整体/六态/情绪）与 Codex 宠物包都属于用户数据：删除全部时整目录清理。
          // 抽到纯 Node helper，验收可直接造目录验证真实删除；KV 引用同一处清掉并广播。
          await clearPetUserDataForScope({
            characterDir: petAppearanceBase,
            scope,
            remove: removeSafe,
            kv: deps.kv,
            onCleared: broadcastPetAppearance
          })
        }
        if (failedRemovals.length) {
          throw new Error(`部分文件清理失败：${failedRemovals.join('；')}`)
        }
      }
    })
    managerRef = manager
    // 状态自检改为实时求值：配置改完不用重跑初始化，页面「连接自检」立刻反映
    // 与 bootstrap 同口径：条目存在且 workspace 指向角色工作区
    // agent 就绪判定：bootstrap 报告与「连接自检」实时 flags 必须同一口径
    const isAgentConfigured = (): boolean => {
      const entry = readAgentEntry(deps.configPath, CHARACTER_AGENT_ID)
      if (!entry.exists || !entry.workspace) return false
      const normalize = (p: string): string =>
        p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const actual = normalize(entry.workspace)
      const expected = normalize(workspaceDir)
      // CLI 可能规范化路径（大小写/相对/多余 ./）：末尾同名目录也算就绪
      return (
        actual === expected ||
        actual.endsWith(`/${CHARACTER_AGENT_ID}`) ||
        actual.endsWith('/workspace-feiyu')
      )
    }
    // 严格判据：只给「是否跳过 CLI 补丁」用，要求 feiyu.workspace 与本次引导 workspace 精确一致。
    // 判据本身下沉到 agentConfig.isAgentWorkspaceStrict（纯函数，验收矩阵可直接覆盖）；
    // 这里只保留读配置 + exists 检查：迁移 data 目录后旧绝对路径必须判 false 才能跑 CLI 自愈。
    const isAgentConfiguredStrict = (): boolean => {
      const entry = readAgentEntry(deps.configPath, CHARACTER_AGENT_ID)
      if (!entry.exists || !entry.workspace) return false
      return (
        isAgentWorkspaceStrict(entry.workspace, workspaceDir) &&
        isAgentRosterConfigValid(deps.configPath)
      )
    }
    manager.setStatusProviders({
      ...(deps.gatewayReady ? { gatewayReady: deps.gatewayReady } : {}),
      ...(deps.qqReady ? { qqReady: deps.qqReady } : {}),
      ...(deps.ttsReady ? { ttsReady: deps.ttsReady } : {}),
      ...(deps.sttReady ? { sttReady: deps.sttReady } : {}),
      ...(deps.memorySearchReady ? { memorySearchReady: deps.memorySearchReady } : {}),
      agentReady: isAgentConfigured,
      obsidianReady: () => {
        const vault = deps.obsidianVaultPath?.()?.trim()
        return Boolean(vault && existsSync(join(vault, '大肥鱼')))
      }
    })
    await manager.init()

    // 统一资料包 v1（5.0）：导出走「合并后 deck」（含内置）；导入前用 snapshotCurrent 生成
    // **完整资料包目录**（persona + 合并后话题/台词 + vault 知识/关系 + 日记）到 <dataDir>/backups，
    // 覆盖导入会改写的全部内容（zip 备份不含 Obsidian 知识与用户语料，恢复不了同 id 话题覆盖）。
    const packPreImportBackup = async (): Promise<string> => {
      const backupsRoot = join(deps.dataDir, 'backups')
      try {
        mkdirSync(backupsRoot, { recursive: true })
        const snapshot = snapshotCurrent({
          workspaceDir,
          vaultDir: deps.obsidianVaultPath?.(),
          dataDir: deps.dataDir,
          deck: await contentStore.exportMerged(),
          lifeDeck: await contentStore.exportLifeMerged(),
          overrides: await contentStore.exportOverrides(),
          outputDir: backupsRoot,
          now: deps.now ? deps.now() : Date.now()
        })
        return snapshot.dir
      } catch (error) {
        throw new CharacterError(
          CHARACTER_ERROR_CODES.STORE_IO,
          `导入前自动备份失败，已中止资料包导入：${(error as Error)?.message ?? String(error)}`
        )
      }
    }
    const importPackPlan = async (plan: CharacterPackPlan, targets?: readonly CharacterPackTarget[]) => {
      // 停用角色后不向 workspace/vault 写任何东西（含归档包导入）：先启用再导入
      if (!manager.isEnabled()) {
        throw new CharacterError(
          CHARACTER_ERROR_CODES.NOT_READY,
          '角色未启用：先在「详细设置」启用，再导入归档'
        )
      }
      const backupPath = await packPreImportBackup()
      const result = await importPack({
        workspaceDir,
        vaultDir: deps.obsidianVaultPath?.(),
        plan,
        targets,
        content: {
          importTopics: (raw) => contentStore.importTopics(raw),
          importLines: (raw) => contentStore.importLines(raw),
          importLifeCards: (raw) => contentStore.importLifeDeck(raw),
          importOverrides: (raw) => contentStore.importOverrides(raw)
        },
        now: deps.now ? deps.now() : Date.now(),
        logger
      })
      // 话题/台词/生活卡/停用清单都可能改过进程内缓存；两类缓存都失效，下一次 tick 立刻生效
      manager.invalidateContentDeck()
      manager.invalidateLifeDeck()
      return { ...result, backupPath }
    }

    // 语音条（C08）：TTS 16k WAV → SILK → QQ；失败降级文字，不重试
    type VoiceTargetReason = 'missing-app-creds' | 'missing-openid' | 'not-wired'
    const resolveVoiceCreds = async (): Promise<{
      creds: QqBotCreds | null
      source: 'config' | 'runtime' | null
      reason: VoiceTargetReason | null
    }> => {
      if (!deps.voice) {
        return { creds: null, source: null, reason: 'not-wired' }
      }
      // 显式配置/环境变量里的完整凭据优先；没有 openid 时按计划从最近 QQ 私聊会话发现。
      const configured = deps.voice.creds() ?? null
      if (configured) return { creds: configured, source: 'config', reason: null }
      const app = deps.qqAppCreds?.() ?? null
      if (!app) return { creds: null, source: null, reason: 'missing-app-creds' }
      const conversations = await readConversationsFromDb(
        deps.cli.nodePath,
        voiceAgentDbPath,
        ['qqbot'],
        logger,
        '语音条'
      )
      const openid = pickQqVoiceOpenid(conversations)
      if (!openid) return { creds: null, source: null, reason: 'missing-openid' }
      return {
        creds: { appId: app.appId, clientSecret: app.clientSecret, openid },
        source: 'runtime',
        reason: null
      }
    }
    const voiceCredsErrorMessage = (reason: VoiceTargetReason | null): string => {
      if (reason === 'missing-openid') return 'QQ 私聊 openid 未发现（先在 QQ 给大肥鱼发一句话）'
      if (reason === 'missing-app-creds') return 'QQ 凭据不完整（appId/clientSecret）'
      if (reason === 'not-wired') return '语音服务未接线'
      return 'QQ 凭据不完整'
    }
    const voiceTargetStatus = async (): Promise<{
      ready: boolean
      source: 'config' | 'runtime' | null
      reason: VoiceTargetReason | null
    }> => {
      const resolved = await resolveVoiceCreds()
      return {
        ready: Boolean(resolved.creds),
        source: resolved.source,
        reason: resolved.reason
      }
    }
    let voiceSeq = 0
    // 串行化语音发送：msg_seq 的读取-自增不能并发（QQ 会因重复 seq 拒收）
    let voiceQueue: Promise<unknown> = Promise.resolve()
    const deliverVoiceFn = deps.voice
      ? async (
          text: string
        ): Promise<{ delivered: boolean; channel: 'qq' | 'text'; error?: string }> => {
          const run = voiceQueue.then(async () => {
            try {
              const resolved = await resolveVoiceCreds()
              if (!resolved.creds) {
                return {
                  delivered: false,
                  channel: 'text' as const,
                  error: voiceCredsErrorMessage(resolved.reason)
                }
              }
              const result = await deliverVoice({
                text,
                creds: resolved.creds,
                speakPcm: deps.voice!.speakPcm,
                encodeSilk: deps.voice!.encodeSilk,
                seq: voiceSeq
              })
              voiceSeq = result.seq
              return { delivered: result.delivered, channel: result.channel, error: result.error }
            } catch (error) {
              return {
                delivered: false,
                channel: 'text' as const,
                error: (error as Error)?.message ?? String(error)
              }
            }
          })
          voiceQueue = run.catch(() => undefined)
          return run
        }
      : undefined

    // 聊天（C04）：会话键 conv:fish:<session>:<gen>；清空 = 轮换代际
    let chat: CharacterChatService | null = null
    if (deps.chat) {
      chat = new CharacterChatService({
        chat: deps.chat,
        store: {
          readChatGeneration: () => store.readChatGeneration(),
          writeChatGeneration: (gen) => store.writeChatGeneration(gen)
        },
        onEmotion: (emotion, visualState) => {
          void manager.applyChatEmotion(emotion, visualState).catch(() => undefined)
        },
        onMessage: (text, refId, userText, promptText, source) => {
          // promptText 含【本鱼状态】+ 记忆预检索，比只估 userText 更接近真实输入
          void manager
            .recordUsage('chat', estimateTokens(promptText || userText) + estimateTokens(text))
            .catch((error) => logger(`[character] 用量记录失败: ${(error as Error)?.message ?? String(error)}`))
          void manager
            .applyRelationshipEvent({ type: 'chat.message', refId })
            .catch((error) =>
              logger(`[character] 聊天记账失败: ${(error as Error)?.message ?? String(error)}`)
            )
          // 失败/被中止的调用也算一次（token 未知，只计次数），避免「失败烧 token 看不见」
          // 用户明确要语音：按策略发语音条；失败只降级文字（聊天文本已经展示）
          // 设备来源整段跳过：不发 QQ 语音、不扣 QQ 语音配额/记 voice.request
          if (source !== 'device' && deliverVoiceFn && isVoiceRequest(userText)) {
            void (async () => {
              try {
                const decision = await manager.decideVoiceFor(text, true)
                if (!decision.send) return
                const claimed = await manager.claimVoiceSlot()
                if (!claimed.ok) return
                const result = await deliverVoiceFn(text)
                if (result.delivered) {
                  await manager.applyRelationshipEvent({
                    type: 'voice.request',
                    refId: `v:${refId}`
                  })
                } else {
                  await manager.releaseVoiceSlot()
                }
              } catch (error) {
                logger(`[character] 语音条失败（已降级文字）: ${(error as Error)?.message ?? String(error)}`)
              }
            })()
          }
        },
        onFailure: (userText) => {
          // token 未知：只计一次失败调用，避免「失败也在烧 token」完全不可见
          void manager
            .recordUsage('chat', estimateTokens(userText))
            .catch((error) => logger(`[character] 用量记录失败: ${(error as Error)?.message ?? String(error)}`))
        },
        // 安全闸门：危机词不进模型；输出侧改写独占/卖惨表达
        screenInput: (text) => manager.screenInbound(text),
        filterOutput: (text) => manager.filterAssistantText(text),
        contextProvider: async (text: string) => {
          // 每轮注入的短上下文：称呼 + 阶段 + 今日活动（≤300 字，让 C05/C06 对对话可见）
          const parts: string[] = []
          try {
            const settings = await manager.getSettings()
            const state = await manager.getState()
            const life = await manager.getLife()
            const address = settings.relationship.address || '你'
            const activity = life.day?.activity ?? ''
            const stageLabels = ['初识', '眼熟', '熟客', '自己人', '搭子以上']
            parts.push(
              `称呼：${address}；阶段：${stageLabels[state.stage] ?? '初识'}；心情：${
                state.mood || '平静'
              }${activity ? `；今天：${activity}` : ''}`.slice(0, 300)
            )
          } catch {
            /* 状态读失败不影响对话 */
          }
          // 结构化记忆：像在问过去时，先直接读本地最近日记 + 约定/大事记（不依赖 MCP/索引），
          // 再叠加语义检索；MCP 没配好也不会变金鱼。
          let localMemory = ''
          if (looksLikeRecallQuery(text)) {
            try {
              localMemory = buildMemoryContext({
                workspaceDir,
                vaultPath: deps.obsidianVaultPath?.(),
                now: deps.now ? deps.now() : Date.now()
              })
              if (localMemory) parts.push(localMemory)
            } catch {
              /* 本地记忆读失败不影响对话 */
            }
          }
          // 预检索：像在问过去/笔记时，宿主直接查 Obsidian（200–500ms），
          // 把命中片段注入本轮，省掉模型 tool_search → search_notes 的 40s+ 链路。
          if (deps.searchKnowledge && looksLikeRecallQuery(text)) {
            try {
              const hits = await withTimeout(deps.searchKnowledge(text), 1200)
              // 本地记忆块已包含「最近 5 天」日记：只去重这些日期，旧日记（如去年今天）保留，
              // 否则「更早的日记」会被整段误删（4.3 P2 复核）。
              const recentDates = new Set(
                recallDates(deps.now ? deps.now() : Date.now(), 5).map((date) => date)
              )
              const deduped = localMemory
                ? (hits ?? []).filter((hit) => {
                    const path = String(hit.path ?? '').replace(/\\/g, '/')
                    const match = /^大肥鱼\/日记\/(\d{4}-\d{2}-\d{2})\.md$/.exec(path)
                    return !(match && recentDates.has(match[1]))
                  })
                : (hits ?? [])
              const context = formatSearchContext(deduped)
              if (context) parts.push(context)
            } catch {
              /* 预检索失败就退回让模型自己决定是否检索 */
            }
          }
          return parts.length ? parts.join('\n\n') : null
        },
        model: deps.chatModel ?? CHARACTER_AGENT_MODEL,
        now: deps.now,
        logger
      })
      await chat.init()
    }
    const chatService = chat

    // 设备桥窄接口：复用角色自己的 STT 门控/记账与 CharacterChatService 的流式事件，
    // 不把安全筛查、上下文注入、关系/用量记账复制到设备桥。
    const voiceTurn: CharacterVoiceTurn | null = chatService
      ? {
          sttReady: async () => {
            if (!manager.isEnabled() || !deps.stt) return false
            try {
              const settings = await manager.getSettings()
              const globalReady = deps.sttReady ? deps.sttReady() : true
              return Boolean(settings.voice.sttEnabled && globalReady)
            } catch {
              return false
            }
          },
          ttsEnabled: async () => {
            if (!manager.isEnabled()) return false
            const settings = await manager.getSettings()
            return Boolean(settings.voice.enabled)
          },
          transcribe: async (input) => {
            if (!manager.isEnabled()) {
              throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
            }
            if (!deps.stt) {
              throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '入站语音转文字未接线')
            }
            const settings = await manager.getSettings()
            if (!settings.voice.sttEnabled) {
              throw new CharacterError(
                CHARACTER_ERROR_CODES.NOT_READY,
                '入站语音转文字未开启（设置里打开后重试）',
                { reason: 'VOICE_STT_DISABLED' }
              )
            }
            const pcmBase64 = typeof input?.pcmBase64 === 'string' ? input.pcmBase64 : ''
            if (!pcmBase64) {
              throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少音频数据')
            }
            const result = await deps.stt.transcribe({ pcmBase64 })
            const text = String(result?.text ?? '').trim()
            if (!text) {
              throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '没有识别到语音内容', {
                reason: 'VOICE_STT_NO_SPEECH'
              })
            }
            // 转写成功才记关系（失败不伪造互动）
            void manager.recordSttInbound(text).catch((error) =>
              logger(`[character] STT 关系记账失败: ${(error as Error)?.message ?? String(error)}`)
            )
            return {
              text,
              ...(typeof result?.durationMs === 'number' ? { durationMs: result.durationMs } : {})
            }
          },
          chat: (input) => {
            if (!manager.isEnabled()) {
              return {
                done: Promise.reject(
                  new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
                ),
                cancel: () => undefined
              }
            }
            let resolveDone!: (reply: CharacterVoiceTurnReply) => void
            let rejectDone!: (reason?: unknown) => void
            const done = new Promise<CharacterVoiceTurnReply>((resolve, reject) => {
              resolveDone = resolve
              rejectDone = reject
            })
            let settled = false
            let runId: string | null = null
            let cancelRequested = false
            const finish = (fn: () => void): void => {
              if (settled) return
              settled = true
              fn()
            }
            const emit = (event: CharacterChatStreamEvent): void => {
              if (event.kind === 'done') {
                finish(() =>
                  resolveDone({
                    text: event.text ?? '',
                    ...(event.emotion !== undefined ? { emotion: event.emotion } : {}),
                    ...(event.blocked !== undefined ? { blocked: event.blocked } : {}),
                    aborted: Boolean(event.aborted)
                  })
                )
              } else if (event.kind === 'error') {
                finish(() =>
                  rejectDone(
                    new CharacterError(
                      CHARACTER_ERROR_CODES.STORE_IO,
                      event.error ?? '聊天流失败'
                    )
                  )
                )
              }
            }
            void (async () => {
              try {
                const result = await chatService.send(
                  {
                    text: input?.text,
                    session: input?.session,
                    // 设备桥调用默认 device；只有显式 app 时才按应用来源处理
                    source: input?.source === 'app' ? 'app' : 'device'
                  },
                  emit
                )
                runId = result.runId
                // send 返回 runId 之前就收到 cancel：返回后立即补取消
                if (cancelRequested) chatService.cancel(runId)
              } catch (error) {
                finish(() => rejectDone(error))
              }
            })()
            return {
              done,
              cancel: () => {
                if (settled) return
                cancelRequested = true
                if (runId) chatService.cancel(runId)
              }
            }
          }
        }
      : null

    // 桌宠窗口（C03）：单例、透明置顶、位置记忆；停用时销毁
    if (deps.petWindow) {
      const initialPet = await manager.getPetState()
      pet = new PetWindowController({
        preloadPath: deps.petWindow.preloadPath,
        devRendererUrl: deps.petWindow.devRendererUrl,
        prodRendererUrl: deps.petWindow.prodRendererUrl,
        initialState: initialPet,
        onPositionChange: (x, y) => manager.savePetState({ x, y }).then(() => undefined),
        onAction: (action) => void handlePetAction(action),
        onClosed: () => undefined
      })
      if (manager.isEnabled() && initialPet.visible) pet.show()
      updateShortcut(manager.isEnabled() && initialPet.clickThrough)
    }

    const tmpDir = join(deps.dataDir, 'cache')

    ipcDisposer = registerCharacterIpc(manager, {
      pet,
      chat: chatService,
      deliverVoice: deliverVoiceFn,
      voiceTargetStatus,
      deviceBridge: deps.deviceBridge,
      // 入站语音转文字：所有渠道共用；失败在 IPC 层转成「没听清」降级文案
      stt: deps.stt
        ? {
            transcribe: async (payload) => {
              const input = (payload ?? {}) as {
                pcmBase64?: unknown
                sampleRate?: unknown
                language?: unknown
              }
              const settings = await manager.getSettings()
              if (!settings.voice.sttEnabled) {
                throw new CharacterError(
                  CHARACTER_ERROR_CODES.NOT_READY,
                  '入站语音转文字未开启（设置里打开后重试）'
                )
              }
              if (typeof input.pcmBase64 !== 'string' || !input.pcmBase64) {
                throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少音频数据')
              }
              const result = await deps.stt!.transcribe({
                pcmBase64: input.pcmBase64,
                ...(typeof input.sampleRate === 'number' ? { sampleRate: input.sampleRate } : {}),
                ...(typeof input.language === 'string' ? { language: input.language } : {})
              })
              const text = String(result?.text ?? '').trim()
              if (!text) {
                throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '没有识别到语音内容', {
                  reason: 'VOICE_STT_NO_SPEECH'
                })
              }
              // 转写成功才记关系（失败不伪造互动）
              void manager.recordSttInbound(text).catch((error) =>
                logger(`[character] STT 关系记账失败: ${(error as Error)?.message ?? String(error)}`)
              )
              return { ...result, text }
            }
          }
        : undefined,
      // 4.3：外部渠道聊天（OpenClaw bindings）；渠道配置只经官方 CLI，不直接写 openclaw.json
      chatChannels: {
        list: () => listChatChannels(runner),
        set: async (channels) => {
          const result = await setChatChannels(runner, channels)
          deps.clearPendingGroupBindings?.(deps.configPath)
          return result
        },
        clear: async () => {
          const result = await clearChatChannels(runner)
          deps.clearPendingGroupBindings?.(deps.configPath)
          return result
        }
      },
      // 4.3 P4 桌宠形象：用户直接导入栅格图（PNG/JPEG/WebP/GIF），不提供 SVG
      petAppearance: {
        get: async () => loadPetAppearance(petAppearanceBase, await readPetAppearanceMeta()),
        // D5 形象包：六态 6 张 + 情绪 ≤12 张（单图 ≤8MB/白名单格式由 petAppearance 校验）
        pack: async () => loadAppearancePackView(petAppearanceBase),
        previewSlot: async (slot: unknown) => {
          const s = slot as AppearanceSlot
          if (!s || (s.kind !== 'state' && s.kind !== 'emotion')) return null
          return previewAppearanceSlot(petAppearanceBase, s)
        },
        importSlot: async (payload) => {
          const p = payload as { slot?: AppearanceSlot; name?: unknown; dataBase64?: unknown }
          const slot = p?.slot
          if (!slot || (slot.kind !== 'state' && slot.kind !== 'emotion')) {
            throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少形象槽位')
          }
          saveAppearanceSlot(petAppearanceBase, {
            slot,
            name: String(p?.name ?? 'pet-image'),
            dataBase64: String(p?.dataBase64 ?? ''),
            now: deps.now ? deps.now() : Date.now()
          })
          broadcastPetAppearance()
          return loadAppearancePackView(petAppearanceBase)
        },
        removeSlot: async (rawSlot: unknown) => {
          const slot = rawSlot as AppearanceSlot
          if (!slot || (slot.kind !== 'state' && slot.kind !== 'emotion')) {
            throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少形象槽位')
          }
          removeAppearanceSlot(petAppearanceBase, slot)
          broadcastPetAppearance()
          return loadAppearancePackView(petAppearanceBase)
        },
        import: async (payload) => {
          const p = payload as { name?: unknown; dataBase64?: unknown }
          const previous = await readPetAppearanceMeta()
          const meta = savePetAppearance(petAppearanceBase, {
            name: String(p?.name ?? 'pet-image'),
            dataBase64: String(p?.dataBase64 ?? ''),
            now: deps.now ? deps.now() : Date.now()
          })
          // 只删旧的整体形象文件：不会动形象包（pack.json/六态/情绪图）
          if (previous?.file && previous.file !== meta.file) removePetAppearanceFile(petAppearanceBase, previous)
          await deps.kv.set(FISH_KEYS.petAppearance, JSON.stringify(meta))
          broadcastPetAppearance()
          return loadPetAppearance(petAppearanceBase, meta)
        },
        clear: async () => {
          const meta = await readPetAppearanceMeta()
          // 只清旧版「整体形象」；六态/情绪形象包由各槽位单独删除，互不误伤
          removePetAppearanceFile(petAppearanceBase, meta)
          await deps.kv.set(FISH_KEYS.petAppearance, null)
          broadcastPetAppearance()
          return { kind: 'builtin' as const }
        }
      },
      // Codex V1/V2 动画宠物包：只读当前包给桌宠；导入/删除/启用在主窗角色页
      petPack: {
        list: () =>
          withPetPackQueue(async () =>
            listPetPacks(petAppearanceBase, await readActivePetPackId())
          ),
        import: (source: unknown) =>
          withPetPackQueue(async () => {
            const pack = importPetPack(
              petAppearanceBase,
              String(source ?? ''),
              deps.now ? deps.now() : Date.now()
            )
            await deps.kv.set(FISH_KEYS.petPack, pack.id)
            broadcastPetAppearance()
            return {
              pack,
              ...listPetPacks(petAppearanceBase, await readActivePetPackId())
            }
          }),
        remove: (rawId: unknown) =>
          withPetPackQueue(async () => {
            const id = String(rawId ?? '')
            removePetPack(petAppearanceBase, id)
            // 删除后再读一次，避免和并发 select 抢写；Windows 目录名大小写不敏感，按同口径比较。
            const active = await readActivePetPackId()
            if (active && active.toLowerCase() === id.toLowerCase()) {
              await deps.kv.set(FISH_KEYS.petPack, null)
            }
            broadcastPetAppearance()
            return listPetPacks(petAppearanceBase, await readActivePetPackId())
          }),
        select: (rawId: unknown) =>
          withPetPackQueue(async () => {
            if (rawId === null) {
              await deps.kv.set(FISH_KEYS.petPack, null)
            } else {
              const id = String(rawId ?? '')
              if (!isSafePetPackId(id) || !petPackExists(petAppearanceBase, id)) {
                throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '宠物包不存在')
              }
              await deps.kv.set(FISH_KEYS.petPack, id)
            }
            broadcastPetAppearance()
            return listPetPacks(petAppearanceBase, await readActivePetPackId())
          }),
        active: () =>
          withPetPackQueue(async () =>
            getActivePetPack(petAppearanceBase, await readActivePetPackId())
          )
      },
      // 每日用量（D6）：四类模型调用计数 + token 估算
      usage: { get: () => manager.getUsage() },
      // 4.3 人格包：只读写 workspace 的 4 个用户人格文件；导入前备份、导入后不受模板覆盖
      persona: {
        export: async () => exportPersonaPackage(workspaceDir),
        import: async (raw) => importPersonaPackage(workspaceDir, raw),
        open: async () => {
          mkdirSync(workspaceDir, { recursive: true })
          const error = await shell.openPath(workspaceDir)
          return error
            ? { ok: false, path: workspaceDir, error }
            : { ok: true, path: workspaceDir }
        }
      },
      // 4.3 P3 记忆/关系管理：列表/读取/日记编辑/单条归档删除（id 必须来自列表白名单）
      memoryAdmin: {
        list: () =>
          listMemories({
            workspaceDir,
            vaultPath: deps.obsidianVaultPath?.(),
            now: deps.now ? deps.now() : Date.now(),
            days: 30
          }),
        read: (target) =>
          readMemory(
            {
              workspaceDir,
              vaultPath: deps.obsidianVaultPath?.(),
              now: deps.now ? deps.now() : Date.now(),
              days: 30
            },
            target as { kind: 'diary' | 'relation'; id: string }
          ),
        save: (payload) => {
          const p = payload as { kind?: unknown; id?: unknown; content?: unknown }
          if (p?.kind !== 'diary') throw new Error('只能编辑日记')
          return saveMemoryDiary(workspaceDir, String(p.id ?? ''), String(p.content ?? ''))
        },
        delete: (target) =>
          deleteMemory(
            {
              workspaceDir,
              vaultPath: deps.obsidianVaultPath?.(),
              now: deps.now ? deps.now() : Date.now()
            },
            target as { kind: 'diary' | 'relation'; id: string }
          )
      },
      // 4.3 知识导入：只写既有 Obsidian vault 的 `大肥鱼/<类别>/`，不新增知识库
      knowledge: {
        ...(deps.knowledgeStatus ? { status: () => deps.knowledgeStatus!() } : {}),
        import: async (payload) => {
          // 停用角色后不写 Obsidian/知识（手动导入也不例外，避免「停用后仍新增索引」）
          if (!manager.isEnabled()) {
            throw new CharacterError(
              CHARACTER_ERROR_CODES.NOT_READY,
              '角色未启用：先在「详细设置」启用，再导入知识'
            )
          }
          const vault = deps.obsidianVaultPath?.()?.trim()
          if (!vault) {
            throw new CharacterError(
              CHARACTER_ERROR_CODES.NOT_READY,
              '未配置 Obsidian vault（先在「知识库」页选择 vault）'
            )
          }
          if (!existsSync(vault)) {
            throw new CharacterError(
              CHARACTER_ERROR_CODES.NOT_READY,
              'Obsidian vault 目录不存在，请先在「知识库」页重新选择'
            )
          }
          const { category, files } = validateKnowledgeImport(payload)
          return writeKnowledgeFiles(vault, category, files)
        }
      },
      // 4.4 表情包：导入（优先本地路径）/列表/缩略图/元数据/归档删除/手动测试发送
      stickers: {
        list: () => stickerStore.list(),
        preview: (id: string) => stickerStore.previewTarget(id),
        import: (payload) => stickerStore.import((payload ?? {}) as StickerImportInput),
        update: (payload) => {
          const p = (payload ?? {}) as { id?: unknown; patch?: unknown }
          if (typeof p.id !== 'string' || !p.id) {
            throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少表情包 id')
          }
          return stickerStore.update(p.id, (p.patch ?? {}) as StickerUpdatePatch)
        },
        delete: (id: string) => stickerStore.remove(id),
        // 手动测试：id 或 emotion 选一张 → QQ 直发（主动消息，不带 msg_id）
        // 主动消息接表情包（按情绪自动挑图）由 manager/proactive 侧接线，这里只提供发送能力
        send: async (target) => {
          const t = (target ?? {}) as { id?: unknown; emotion?: unknown }
          const record =
            typeof t.id === 'string' && t.id
              ? await stickerStore.get(t.id)
              : typeof t.emotion === 'string' && t.emotion
                ? await stickerStore.pickByEmotion(t.emotion)
                : null
          if (!record) return { ok: false, reason: 'sticker-not-found' }
          if (!record.enabled) {
            return { ok: false, reason: 'sticker-disabled', id: record.id, name: record.name }
          }
          // 与语音条同源：优先配置里的完整凭据，否则 App 凭据 + 最近 QQ 私聊会话发现的 openid
          // （不要求用户手填 openid；找不到会话时明确返回 missing-openid，不让人去渠道页白配）
          const credsResolution = await resolveStickerCreds()
          if (!credsResolution.creds) {
            return {
              ok: false,
              reason:
                credsResolution.reason === 'missing-openid'
                  ? 'missing-openid'
                  : credsResolution.reason === 'conversation-read-failed'
                    ? 'conversation-read-failed'
                    : 'no-creds',
              detail: qqCredsErrorDetail(credsResolution.reason),
              id: record.id,
              name: record.name
            }
          }
          const result = await sendSticker({
            creds: credsResolution.creds,
            filePath: join(stickerStore.paths().dir, record.file),
            format: record.format
          })
          if (result.ok) await stickerStore.markUsed(record.id)
          return {
            ...result,
            id: record.id,
            name: record.name,
            targetPreview: maskQqOpenid(credsResolution.creds.openid)
          }
        },
        // 发送测试目标提示（只读查询，不发送；遮罩 openid，避免把完整标识带到渲染端）
        sendTarget: async () => {
          const credsResolution = await resolveStickerCreds()
          if (!credsResolution.creds) {
            return {
              ok: false,
              reason:
                credsResolution.reason === 'missing-openid'
                  ? 'missing-openid'
                  : credsResolution.reason === 'conversation-read-failed'
                    ? 'conversation-read-failed'
                    : 'no-creds',
              detail: qqCredsErrorDetail(credsResolution.reason)
            }
          }
          return {
            ok: true,
            targetPreview: maskQqOpenid(credsResolution.creds.openid),
            source: credsResolution.source
          }
        },
        // 聊天回复自动配图：默认开（settings.stickers.enabled），命中冷却/无合适图返回 null，不阻塞回复
        pickForMood: async (mood: string, replyId?: string) => {
          try {
            if (!stickerReplyDeduper(String(replyId ?? ''))) return null
            const settings = await manager.getSettings()
            if (!settings.stickers?.enabled) return null
            // 渲染端只传本轮 event.emotion；为空时用宿主当前 mood（后端权威），不回退渲染端缓存
            const targetMood = mood || (await manager.getState()).mood
            const emotion = mapMoodToEmotion(targetMood)
            if (!emotion) return null
            // 先原子占用冷却（pick+reserve 同一把锁），再读缩略图；预览失败回滚冷却、不计数
            const record = await stickerStore.pickAndReserve(emotion)
            if (!record) return null
            const preview = await stickerStore.previewTarget(record.id)
            if (!preview) {
              await stickerStore.releaseReservation(
                record.id,
                record.cooldownUntil,
                record.previousCooldownUntil
              )
              return null
            }
            await stickerStore.markUsed(record.id)
            return preview
          } catch {
            return null
          }
        }
      },
      // 用户主动消息语料库：查看/导入/删除（内置只读，用户语料独立落盘）
      content: {
        overview: () => contentStore.overview(),
        // 任何用户语料变更都让 manager 的进程内内容包缓存失效，下一轮主动消息立即读到新合并结果
        importTopics: async (raw: unknown) => {
          const result = await contentStore.importTopics(raw)
          manager.invalidateContentDeck()
          return result
        },
        importLines: async (raw: unknown) => {
          const result = await contentStore.importLines(raw)
          manager.invalidateContentDeck()
          return result
        },
        deleteTopic: async (id: string) => {
          const changed = await contentStore.deleteUserTopic(id)
          if (changed) manager.invalidateContentDeck()
          return changed
        },
        deleteLine: async (group: string, index: number) => {
          const changed = await contentStore.deleteUserLine(group, index)
          if (changed) manager.invalidateContentDeck()
          return changed
        },
        reset: async (kind: 'topics' | 'lines' | 'all') => {
          const result = await contentStore.resetUser(kind)
          if (result.topics > 0 || result.lines > 0) manager.invalidateContentDeck()
          return result
        },
        exportMerged: () => contentStore.exportMerged()
      },
      // 通用内容库：编辑/停用/恢复后按 kind 让对应缓存失效；话题/台词→内容包，生活卡→生活卡池
      contentLibrary: {
        list: (kind) => contentLibrary.list(kind),
        upsert: async (kind, item) => {
          const result = await contentLibrary.upsert(kind, item)
          if (kind === 'lifeCards') manager.invalidateLifeDeck()
          else manager.invalidateContentDeck()
          return result
        },
        remove: async (kind, key) => {
          const changed = await contentLibrary.remove(kind, key)
          if (changed) {
            if (kind === 'lifeCards') manager.invalidateLifeDeck()
            else manager.invalidateContentDeck()
          }
          return changed
        },
        disable: async (kind, key, disabled) => {
          const overrides = await contentLibrary.disable(kind, key, disabled)
          if (kind === 'lifeCards') manager.invalidateLifeDeck()
          else manager.invalidateContentDeck()
          return overrides
        },
        restore: async (kind) => {
          const overrides = await contentLibrary.restore(kind)
          if (kind === undefined || kind === 'lifeCards') manager.invalidateLifeDeck()
          if (kind === undefined || kind !== 'lifeCards') manager.invalidateContentDeck()
          return overrides
        },
        overrides: () => contentLibrary.overrides()
      },
      // 4.4 单文件备份：export/import 的路径由 IPC 层弹框选择，这里只做打包/恢复
      ...(backupBundle
        ? {
            backup: {
              defaultExportPath: () => backupBundle.defaultExportPath(),
              export: (path?: string) => backupBundle.exportTo(path),
              import: async (path: string) => {
                const result = await backupBundle.importFrom(path)
                try {
                  await manager.reloadFromStore()
                  return { ...result, restartRequired: false }
                } catch (error) {
                  logger(`[character] 备份恢复后重载内存态失败: ${(error as Error)?.message ?? String(error)}`)
                  return result
                }
              }
            }
          }
        : {}),
      // 统一资料包 v1（5.0）：人格/知识/主动消息/记忆 一次导入；导出内容 = 当前（含内置）全量。
      // 不依赖 backupBundle（kvBulk 缺失也能用）；导入前备份由 packPreImportBackup 用 snapshot 完成。
      pack: {
        export: async (outputDir: string) =>
          snapshotCurrent({
            workspaceDir,
            vaultDir: deps.obsidianVaultPath?.(),
            dataDir: deps.dataDir,
            deck: await contentStore.exportMerged(),
            lifeDeck: await contentStore.exportLifeMerged(),
            overrides: await contentStore.exportOverrides(),
            outputDir,
            now: deps.now ? deps.now() : Date.now()
          }),
        preview: async (kind: 'folder' | 'zip', source: string) =>
          summarizePack(kind === 'folder' ? readPackDir(source) : readPackZip(source)),
        importFolder: (packDir: string, targets?: readonly CharacterPackTarget[]) =>
          importPackPlan(readPackDir(packDir), targets),
        importZip: (zipPath: string, targets?: readonly CharacterPackTarget[]) =>
          importPackPlan(readPackZip(zipPath), targets)
      }
    })

    // 设置/互动后 ≤300ms 合并重写人格文件（STATE.md 即时；用户改过的 SOUL/AGENTS 保留）。
    // 4.5 起群聊不再写独立 workspace：群规则随人格文件的受管段 + OpenClaw 群配置下发。
    manager.setPersonaSyncRunner(async () => {
      const templates = loadPersonaTemplates(deps.personaSourceDir)
      const settings = await manager.getSettings()
      const files = composePersonaFiles({
        settings,
        state: await manager.getState(),
        templates
      })
      writeManagedFiles(workspaceDir, files)
    })

    // 引导接线：官方 CLI 写 agent 条目；人格文件走受管写入
    removeAgentEntryFn = () => removeAgentEntry({ runner, tmpDir, agentId: CHARACTER_AGENT_ID })
    manager.setBootstrapRunner(async () => {
      // 引导期间挂起 settings 触发的群策略同步（避免与下面 ensureAgentEntry 的 CLI patch 并发写配置）
      bootstrapping = true
      try {
        // 先同步一次群策略，清掉历史失败遗留的悬空 feiyu 绑定：
        // 官方 config patch 会先校验现有配置，binding 引用不存在的 agent 时 patch 根本无法自愈。
        await requestGroupPolicySync(await manager.getSettings())
        const report = await runBootstrap({
          workspaceDir,
          personaSourceDir: deps.personaSourceDir,
          getSettings: () => manager.getSettings(),
          getState: () => manager.getState(),
          obsidianVaultPath: deps.obsidianVaultPath?.(),
          ensureAgentEntry: (ws) =>
            applyAgentPatch({
              runner,
              tmpDir,
              agentId: CHARACTER_AGENT_ID,
              workspace: ws,
              configPath: deps.configPath
            }),
          agentConfigured: isAgentConfigured,
          // 跳不跳 CLI 用严格判据；宽松判据只供状态展示（agentReady），两者不要混用
          agentConfiguredStrict: isAgentConfiguredStrict,
          gatewayReady: deps.gatewayReady,
          qqReady: deps.qqReady,
          ttsReady: deps.ttsReady,
          memorySearchReady: deps.memorySearchReady,
          logger,
          now: deps.now
        })
        // 引导后同步一次群聊策略（单 agent + 群配置；写盘失败只记日志，由注入实现兜底）
        await requestGroupPolicySync(await manager.getSettings())
        return report
      } finally {
        bootstrapping = false
        // 引导期间有设置变更：用最新值补一次同步（否则用户"保存了但没生效"）
        if (groupSyncAfterBootstrap) {
          groupSyncAfterBootstrap = false
          await requestGroupPolicySync(await manager.getSettings())
        }
      }
    })

    let proactiveTimer: NodeJS.Timeout | null = null
    const stopProactive = (): void => {
      if (proactiveTimer) clearInterval(proactiveTimer)
      proactiveTimer = null
    }
    const startProactive = (): void => {
      if (proactiveTimer) return
      proactiveTimer = setInterval(() => {
        void manager.runProactiveTick().catch((error) => {
          logger(`[character] 主动性 tick 失败: ${(error as Error)?.message ?? String(error)}`)
        })
        // 未回消息衰减（12h 起，每天最多一次；内部幂等）
        void manager.runNoReplyDecay().catch((error) => {
          logger(`[character] 未回衰减 tick 失败: ${(error as Error)?.message ?? String(error)}`)
        })
        // 23:00 窗口内跑每日记忆（失败会按 5 分钟间隔重试，最多 3 次）
        void manager.maybeRunDailyMemory().catch((error) => {
          logger(`[character] 每日记忆 tick 失败: ${(error as Error)?.message ?? String(error)}`)
        })
      }, 30_000)
    }

    // 已启用（用户上次开着）：启动后静默补一次引导 + 校正桌宠可见性 + 生成今天的生活
    if (manager.isEnabled()) {
      void manager.runBootstrap().catch((error) => {
        logger(`[character] 启动引导失败（不影响主流程）: ${(error as Error)?.message ?? String(error)}`)
      })
      void manager.ensureDailyLife().catch(() => undefined)
        void manager.runNoReplyDecay().catch(() => undefined)
      startProactive()
      await syncPet()
    }

    async function syncPet(): Promise<void> {
      if (!pet) return
      try {
        const settings = await manager.getSettings()
        if (!settings.enabled) {
          // 停用 = 收起窗口（不销毁控制器，重新启用可重建）
          pet.close()
          updateShortcut(false)
          stopProactive()
          return
        }
        const petState = await manager.getPetState()
        const livePet = pet.getState()
        // 只有用户拖动尚未落库时才以控制器实时位置为准；其余用 manager 的权威状态，
        // 这样 deleteData('all')/reset('all') 清掉 pet 后旧窗口坐标不会在本次会话复活。
        const livePosition = mergePetPositionForSync(
          petState,
          livePet,
          pet.isPositionDirty()
        )
        pet.applyState({
          ...petState,
          ...livePosition,
          visible: Boolean(settings.enabled && settings.pet.visible)
        })
        updateShortcut(Boolean(settings.enabled && settings.pet.clickThrough))
        startProactive()
        void manager.ensureDailyLife().catch(() => undefined)
        void manager.runNoReplyDecay().catch(() => undefined)
      } catch (error) {
        logger(`[character] 桌宠状态同步失败: ${(error as Error)?.message ?? String(error)}`)
      }
    }

    async function handlePetAction(action: PetMenuAction): Promise<void> {
      try {
        if (action === 'hide') {
          pet?.hide()
          await manager.updateSettings({ pet: { visible: false } })
          return
        }
        if (action === 'quiet') {
          const until = (deps.now ?? Date.now)() + 3 * 86_400_000
          await manager.updateSettings({ proactive: { silentUntil: until } })
          return
        }
        deps.onPetAction?.(action)
      } catch (error) {
        logger(`[character] 桌宠菜单动作失败: ${(error as Error)?.message ?? String(error)}`)
      }
    }

    return {
      manager,
      voiceTurn,
      dispose: async () => {
        try {
          if (globalShortcut.isRegistered(CLICK_THROUGH_SHORTCUT)) {
            globalShortcut.unregister(CLICK_THROUGH_SHORTCUT)
          }
        } catch {
          /* ignore */
        }
        ipcDisposer?.()
        ipcDisposer = null
        chatService?.cancelAll()
        stopProactive()
        manager.dispose()
        pet?.destroy()
        pet = null
        activeWiring = null
      }
    }
  } catch (error) {
    logger(
      `[character] 初始化失败，角色功能降级（不影响主流程）: ${
        (error as Error)?.message ?? String(error)
      }`
    )
    ipcDisposer?.()
    pet?.destroy()
    return { manager: null, voiceTurn: null, dispose: async () => undefined }
  }
}
