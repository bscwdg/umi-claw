// electron/main/character/ipc.ts —— character:* 通道注册（宿主命名空间）
//
// 统一信封 {ok:true,data} | {ok:false,error}，错误码见 types.ts。
// 返回 disposer：停用/退出时摘除handler（与插件通道同口径）。

import { BrowserWindow, dialog, ipcMain, nativeImage, screen } from 'electron'
import { readFileSync, statSync } from 'node:fs'
import { toSttDegrade } from './stt'
import {
  CHARACTER_CHANNELS,
  CharacterError,
  CHARACTER_ERROR_CODES,
  clampPetPosition,
  toCharacterEnvelope,
  toCharacterErrorEnvelope,
  type CharacterInteractInput,
  type CharacterResetOptions,
  type CharacterVoiceTargetStatus
} from './types'
import { CHARACTER_STICKER_CHANNELS } from './stickerStore'
import { CHARACTER_BACKUP_CHANNELS } from './backupBundle'
import { CHARACTER_CONTENT_CHANNELS } from './contentStore'
import {
  CHARACTER_CONTENT_LIBRARY_CHANNELS,
  type ContentLibraryKind
} from './contentLibrary'
import {
  CHARACTER_PACK_CHANNELS,
  PACK_TARGETS,
  type CharacterPackTarget
} from './packBundle'
import type { CharacterManager } from './manager'
import type { PetWindowController } from './petWindow'
import type { CharacterChatService } from './chat'
import { traceIpcCall } from '../services/trace'
import type { DeviceBridgeControl } from '../device/bridgeConfig'
import { DEVICE_ID_PATTERN } from '../device/protocol'

export type CharacterIpcDisposer = () => void

export interface CharacterIpcDeps {
  pet?: PetWindowController | null
  chat?: CharacterChatService | null
  /** 语音条发送（C08；由 wiring 组装 TTS→SILK→QQ，失败降级文字） */
  /** 入站语音转文字（D8）：由 wiring 注入；失败返回降级对象而不是抛给渲染端 */
  stt?: { transcribe: (payload: unknown) => Promise<unknown> }
  deliverVoice?: (
    text: string,
    requested: boolean
  ) => Promise<{ delivered: boolean; channel: 'qq' | 'text'; error?: string }>
  /** QQ 语音条凭据就绪状态（显式配置 / 运行期从最近 QQ 私聊发现 openid） */
  voiceTargetStatus?: () => Promise<CharacterVoiceTargetStatus>
  /** 大肥鱼配套硬件设备桥（P3；由宿主 startup 注入） */
  deviceBridge?: DeviceBridgeControl
  /** 人格包导出/导入（4.3）：由 wiring 提供 workspace 读写 */
  persona?: {
    export: () => Promise<unknown>
    import: (raw: unknown) => Promise<{ written: string[]; backupDir?: string | null }>
    /** 在系统文件管理器里打开人格 workspace（SOUL/IDENTITY/AGENTS/USER 等） */
    open?: () => Promise<unknown>
  }
  /** 知识导入（4.3）：把用户文件写进 Obsidian 大肥鱼/<类别>/，不新增知识库 */
  knowledge?: {
    import: (payload: unknown) => Promise<{ written: string[] }>
    /** 知识体检：vault/MCP/索引/角色笔记数（4.3） */
    status?: () => unknown
  }
  /** 桌宠形象（4.3 P4）：用户直接导入 PNG/JPEG/WebP/GIF；不传 SVG */
  petAppearance?: {
    get: () => Promise<unknown>
    import: (payload: unknown) => Promise<unknown>
    clear: () => Promise<unknown>
    /** D5 形象包（六态 + 情绪槽位） */
    pack: () => Promise<unknown>
    importSlot: (payload: unknown) => Promise<unknown>
    removeSlot: (slot: unknown) => Promise<unknown>
    previewSlot: (slot: unknown) => Promise<unknown>
  }
  /** Codex V1/V2 动画宠物包：本机导入，活动包由 KV 记录 */
  petPack?: {
    list: () => Promise<unknown>
    import: (sourcePath: string) => Promise<unknown>
    remove: (id: string) => Promise<unknown>
    select: (id: string | null) => Promise<unknown>
    active: () => Promise<unknown>
  }
  /** 记忆/关系管理（4.3 P3）：只读列表 + 单条读取 + 日记编辑 + 单条归档删除 */
  memoryAdmin?: {
    list: () => unknown
    read: (target: unknown) => unknown
    save: (payload: unknown) => unknown
    delete: (target: unknown) => unknown
  }
  /** 多端聊天渠道（4.3）：用官方 CLI 管理 OpenClaw bindings，把渠道消息路由到 feiyu */
  chatChannels?: {
    list: () => Promise<unknown>
    set: (channels: unknown) => Promise<unknown>
    clear: () => Promise<unknown>
  }
  /** 表情包（4.4）：导入/列表/元数据修改/归档删除/手动测试发送 */
  stickers?: {
    list: () => Promise<unknown>
    /** 返回 { filePath, name, format, size }（缩略图由 IPC 层用 nativeImage 生成，不把大图塞给渲染端） */
    preview: (id: string) => Promise<unknown>
    import: (payload: unknown) => Promise<unknown>
    update: (payload: unknown) => Promise<unknown>
    delete: (id: string) => Promise<unknown>
    send: (target: unknown) => Promise<unknown>
    /** 发送测试当前目标（只读查询，不发送） */
    sendTarget?: () => Promise<unknown>
    /** 聊天回复按心情挑一张（宿主侧已判 settings.stickers.enabled 与 10 分钟冷却）；无合适图返回 null */
    pickForMood: (mood: string, replyId?: string) => Promise<unknown>
  }
  /** 单文件备份（4.4）：不传路径时由 IPC 层弹保存/选择框 */
  backup?: {
    defaultExportPath: () => string
    export: (path?: string) => Promise<unknown>
    import: (path: string) => Promise<unknown>
  }
  /** 每日用量（D6） */
  usage?: { get: () => Promise<unknown> }
  /** 统一资料包 v1（5.0）：人格/知识/主动消息/记忆 一键导入导出，导入前由 wiring 整包备份 */
  pack?: {
    export: (outputDir: string) => Promise<unknown>
    /** 只解析不写盘；导入前给渲染端确认 */
    preview: (kind: 'folder' | 'zip', source: string) => Promise<unknown>
    importFolder: (packDir: string, targets?: readonly CharacterPackTarget[]) => Promise<unknown>
    importZip: (zipPath: string, targets?: readonly CharacterPackTarget[]) => Promise<unknown>
  }
  /** 用户主动消息语料库（话题/台词查看/导入/删除；内置只读，用户语料独立落盘） */
  content?: {
    overview: () => Promise<unknown>
    importTopics: (raw: unknown) => Promise<unknown>
    importLines: (raw: unknown) => Promise<unknown>
    deleteTopic: (id: string) => Promise<unknown>
    deleteLine: (group: string, index: number) => Promise<unknown>
    reset: (kind: 'topics' | 'lines' | 'all') => Promise<unknown>
    exportMerged: () => Promise<unknown>
  }
  /** 通用内容库 facade（话题/台词/生活卡增删改 + 内置停用/恢复；UI 与未来 agent 工具共用） */
  contentLibrary?: {
    list: (kind: ContentLibraryKind) => Promise<unknown[]>
    upsert: (kind: ContentLibraryKind, item: unknown) => Promise<unknown>
    remove: (kind: ContentLibraryKind, key: string) => Promise<boolean>
    disable: (kind: ContentLibraryKind, key: string, disabled: boolean) => Promise<unknown>
    restore: (kind?: ContentLibraryKind) => Promise<unknown>
    overrides: () => Promise<unknown>
  }
}

/** 表情包缩略图最大原图字节：超过就不做 base64 兜底（GIF/WebP 走不到 nativeImage 缩放） */
const STICKER_PREVIEW_MAX_FALLBACK_BYTES = 3 * 1024 * 1024

/** 缩略图：PNG/JPEG 用 nativeImage 缩到 96px；GIF/WebP（nativeImage 不支持）原图 base64 兜底 */
function buildStickerPreview(target: {
  filePath?: unknown
  format?: unknown
}): { dataUrl: string | null; thumbnail: boolean } {
  const filePath = typeof target?.filePath === 'string' ? target.filePath : ''
  if (!filePath) return { dataUrl: null, thumbnail: false }
  try {
    const image = nativeImage.createFromPath(filePath)
    if (!image.isEmpty()) {
      const resized = image.resize({ width: 96, quality: 'good' })
      return { dataUrl: resized.toDataURL(), thumbnail: true }
    }
  } catch {
    /* 落到 base64 兜底 */
  }
  try {
    if (statSync(filePath).size > STICKER_PREVIEW_MAX_FALLBACK_BYTES) {
      return { dataUrl: null, thumbnail: false }
    }
    const format = typeof target?.format === 'string' ? target.format : ''
    const mime =
      format === 'gif' ? 'image/gif' : format === 'webp' ? 'image/webp' : format === 'jpg' ? 'image/jpeg' : 'image/png'
    return {
      dataUrl: `data:${mime};base64,${readFileSync(filePath).toString('base64')}`,
      thumbnail: false
    }
  } catch {
    return { dataUrl: null, thumbnail: false }
  }
}

/** 归档预览/导入共用的宿主侧选择框；返回 null 表示用户取消 */
async function pickPackSource(kind: 'folder' | 'zip'): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow()
  const options =
    kind === 'folder'
      ? {
          title: '选择大肥鱼归档文件夹（含 manifest.json 的目录）',
          properties: ['openDirectory'] as Array<'openDirectory'>
        }
      : {
          title: '选择大肥鱼归档 zip',
          properties: ['openFile'] as Array<'openFile'>,
          filters: [{ name: 'Zip 归档包', extensions: ['zip'] }]
        }
  const result = win
    ? await dialog.showOpenDialog(win, options as never)
    : await dialog.showOpenDialog(options as never)
  return result.canceled ? null : (result.filePaths?.[0] ?? null)
}

/** Codex 宠物包：选文件夹或选其中 pet.json；返回 null 表示用户取消 */
async function pickPetPackSource(mode: 'folder' | 'file'): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow()
  const options =
    mode === 'file'
      ? {
          title: '选择 Codex 宠物包 pet.json',
          properties: ['openFile'] as Array<'openFile'>,
          filters: [{ name: 'Codex 宠物包清单', extensions: ['json'] }]
        }
      : {
          title: '选择 Codex 宠物包文件夹（含 pet.json 与 spritesheet.webp）',
          properties: ['openDirectory'] as Array<'openDirectory'>
        }
  const result = win
    ? await dialog.showOpenDialog(win, options as never)
    : await dialog.showOpenDialog(options as never)
  return result.canceled ? null : (result.filePaths?.[0] ?? null)
}

/** 只保留合法目标；不传 = undefined（全部）；传空数组 = 一个都不导入；非数组直接拒 */
function readPackTargets(raw: unknown): CharacterPackTarget[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '导入目标必须是数组')
  }
  const allowed = new Set<string>(PACK_TARGETS)
  return raw.filter(
    (item): item is CharacterPackTarget => typeof item === 'string' && allowed.has(item)
  )
}

export function registerCharacterIpc(
  manager: CharacterManager,
  deps: CharacterIpcDeps = {}
): CharacterIpcDisposer {
  const channels = Object.values(CHARACTER_CHANNELS)

  const handle = <T>(channel: string, fn: (...args: unknown[]) => Promise<T> | T): void => {
    // trace：character:* 全部通道都走这里注册；失败信封在出口补 traceId（H1）
    ipcMain.handle(channel, (_event, ...args: unknown[]) =>
      traceIpcCall(async () => {
        try {
          return toCharacterEnvelope(await fn(...args))
        } catch (error) {
          return toCharacterErrorEnvelope(error)
        }
      })
    )
  }

  handle(CHARACTER_CHANNELS.statusGet, () => ({
    ...manager.getStatus(),
    chatGen: deps.chat?.getGeneration() ?? 0
  }))
  handle(CHARACTER_CHANNELS.stateGet, () => manager.getState())
  handle(CHARACTER_CHANNELS.settingsGet, () => manager.getSettings())
  handle(CHARACTER_CHANNELS.settingsSet, (patch) => manager.updateSettings(patch))
  handle(CHARACTER_CHANNELS.deviceStatus, () => {
    if (!deps.deviceBridge) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '设备桥未接线')
    }
    return deps.deviceBridge.status()
  })
  handle(CHARACTER_CHANNELS.deviceList, () => {
    if (!deps.deviceBridge) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '设备桥未接线')
    }
    return deps.deviceBridge.listDevices()
  })
  handle(CHARACTER_CHANNELS.deviceApprove, (payload) => {
    if (!deps.deviceBridge) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '设备桥未接线')
    }
    const payloadObj = (payload ?? null) as { deviceId?: unknown; codeConfirmed?: unknown } | null
    const deviceId = payloadObj?.deviceId
    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, 'deviceId 非法')
    }
    // WP-B：只接受严格布尔 true 的码确认；渲染端无法透传任何内部跳过确认的标志
    const codeConfirmed = payloadObj?.codeConfirmed === true
    return { approved: deps.deviceBridge.approvePairing(deviceId, { codeConfirmed }) }
  })
  handle(CHARACTER_CHANNELS.deviceUnpair, (payload) => {
    if (!deps.deviceBridge) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '设备桥未接线')
    }
    const deviceId = (payload as { deviceId?: unknown } | null)?.deviceId
    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, 'deviceId 非法')
    }
    return { unpaired: deps.deviceBridge.unpair(deviceId) }
  })
  // 4.3：外部渠道聊天绑定（渠道消息 → feiyu agent）；写操作只允许在启用态
  handle(CHARACTER_CHANNELS.chatChannelsList, () => {
    if (!deps.chatChannels) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天渠道功能未接线')
    }
    return deps.chatChannels.list()
  })
  handle(CHARACTER_CHANNELS.chatChannelsSet, (channels) => {
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    if (!deps.chatChannels) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天渠道功能未接线')
    }
    return deps.chatChannels.set(channels)
  })
  handle(CHARACTER_CHANNELS.chatChannelsClear, () => {
    if (!deps.chatChannels) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天渠道功能未接线')
    }
    return deps.chatChannels.clear()
  })
  handle(CHARACTER_CHANNELS.interact, (input) =>
    manager.interact((input ?? {}) as CharacterInteractInput)
  )
  handle(CHARACTER_CHANNELS.reset, (options) =>
    manager.reset((options ?? {}) as CharacterResetOptions)
  )
  handle(CHARACTER_CHANNELS.bootstrapRun, async () => {
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    return manager.runBootstrap()
  })
  handle(CHARACTER_CHANNELS.bootstrapStatus, () => manager.getBootstrapStatus())
  handle(CHARACTER_CHANNELS.windowPet, async (payload) => {
    const pet = deps.pet
    if (!pet) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '桌宠窗口尚未接线')
    const raw = (payload ?? {}) as { action?: string; value?: unknown; x?: unknown; y?: unknown }
    const action = raw.action
    // D8：未启用时整段不启动；只允许 hide 收尾，其他动作一律拒绝
    if (!manager.isEnabled() && action !== 'hide') {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    if (action === 'show') pet.show()
    else if (action === 'hide') pet.hide()
    else if (action === 'toggle') pet.toggle()
    else if (action === 'clickThrough') {
      // 严格布尔：字符串 'false' 不能变成 true
      const on = raw.value === true
      // 先落盘再应用：落盘失败时不会出现「已穿透但没有逃生热键」的死局
      await manager.updateSettings({ pet: { clickThrough: on } })
      pet.applyClickThrough(on)
    } else if (action === 'metrics') {
      const state = pet.getState()
      return {
        visible: pet.isOpen(),
        clickThrough: state.clickThrough,
        metrics: pet.getMetrics()
      }
    } else if (action === 'move') {
      if (
        typeof raw.x !== 'number' ||
        typeof raw.y !== 'number' ||
        !Number.isFinite(raw.x) ||
        !Number.isFinite(raw.y)
      ) {
        throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '移动需要有限数字 x/y')
      }
      pet.moveTo(raw.x, raw.y)
      const state = pet.getState()
      return { visible: pet.isOpen(), clickThrough: state.clickThrough }
    } else {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '未知的桌宠窗口动作')
    }
    const state = pet.getState()
    return { visible: pet.isOpen(), clickThrough: state.clickThrough }
  })
  handle(CHARACTER_CHANNELS.windowPetPos, async (payload) => {
    const pet = deps.pet
    if (!pet) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '桌宠窗口尚未接线')
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    const raw = (payload ?? {}) as { x?: unknown; y?: unknown }
    if (
      typeof raw.x !== 'number' ||
      typeof raw.y !== 'number' ||
      !Number.isFinite(raw.x) ||
      !Number.isFinite(raw.y)
    ) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '位置需要有限数字 x/y')
    }
    const current = await manager.getPetState()
    const x = raw.x
    const y = raw.y
    const displays = screen.getAllDisplays()
    const primary = screen.getPrimaryDisplay()
    const near = displays.find(
      (d) =>
        x >= d.bounds.x &&
        x < d.bounds.x + d.bounds.width &&
        y >= d.bounds.y &&
        y < d.bounds.y + d.bounds.height
    )
    const workArea = (near ?? primary).workArea
    const clamped = clampPetPosition(
      Math.round(x),
      Math.round(y),
      current.width,
      current.height,
      workArea
    )
    const next = await manager.savePetState({ x: clamped.x, y: clamped.y })
    pet.applyState({ x: next.x, y: next.y, saved: true })
    return next
  })
  // 聊天：send 需要拿到调用方 webContents 才能推流式事件，所以不走通用 handle 包装
  ipcMain.handle(CHARACTER_CHANNELS.chatSend, async (event, payload) => {
    try {
      if (!manager.isEnabled()) {
        throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
      }
      const chat = deps.chat
      if (!chat) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天尚未接线')
      const input = (payload ?? {}) as { text?: unknown; session?: unknown }
      const result = await chat.send(
        // 渲染端不能指定来源：IPC 永远是应用来源，设备桥在宿主侧单独传 device
        { text: input.text, session: input.session, source: 'app' },
        (streamEvent) => {
          if (event.sender.isDestroyed()) return
          const channel =
            streamEvent.kind === 'chunk'
              ? CHARACTER_CHANNELS.streamChunk
              : streamEvent.kind === 'done'
                ? CHARACTER_CHANNELS.streamDone
                : CHARACTER_CHANNELS.streamError
          event.sender.send(channel, streamEvent)
        }
      )
      return toCharacterEnvelope(result)
    } catch (error) {
      return toCharacterErrorEnvelope(error)
    }
  })
  ipcMain.handle(CHARACTER_CHANNELS.chatCancel, async (_event, payload) => {
    try {
      const chat = deps.chat
      if (!chat) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天尚未接线')
      const runId = (payload as { runId?: unknown } | undefined)?.runId
      if (typeof runId !== 'string' || !runId) {
        throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少 runId')
      }
      return toCharacterEnvelope({ cancelled: chat.cancel(runId) })
    } catch (error) {
      return toCharacterErrorEnvelope(error)
    }
  })
  ipcMain.handle(CHARACTER_CHANNELS.chatClear, async () => {
    try {
      const chat = deps.chat
      if (!chat) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '聊天尚未接线')
      const result = await chat.clear()
      // status 与流事件必须同一个 gen：清空后立刻回写缓存
      manager.noteChatGen(result.gen)
      return toCharacterEnvelope(result)
    } catch (error) {
      return toCharacterErrorEnvelope(error)
    }
  })
  // 「她的一天」：默认今天；只读，不触发外发
  handle(CHARACTER_CHANNELS.lifeGet, (payload) => {
    const date = (payload as { date?: unknown } | undefined)?.date
    return manager.getLife(typeof date === 'string' ? date : undefined)
  })
  handle(CHARACTER_CHANNELS.memoryStatus, () => manager.getMemoryStatus())
  handle(CHARACTER_CHANNELS.memoryRunNow, async () => {
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    return manager.maybeRunDailyMemory(undefined, true)
  })
  // 记忆/关系管理（4.3 P3）：列表/读取/保存日记/单条归档删除；未接线抛 NOT_READY
  const requireMemoryAdmin = () => {
    if (!deps.memoryAdmin) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '记忆管理功能未接线')
    }
    return deps.memoryAdmin
  }
  // 桌宠形象（4.3 P4）：导入/恢复默认；未接线抛 NOT_READY
  const requirePetAppearance = () => {
    if (!deps.petAppearance) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '桌宠形象功能未接线')
    }
    return deps.petAppearance
  }
  const requirePetPack = () => {
    if (!deps.petPack) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, 'Codex 宠物包功能未接线')
    }
    return deps.petPack
  }
  handle(CHARACTER_CHANNELS.petAppearanceGet, () => requirePetAppearance().get())
  handle(CHARACTER_CHANNELS.petAppearanceImport, (payload) => requirePetAppearance().import(payload))
  handle(CHARACTER_CHANNELS.petAppearanceClear, () => requirePetAppearance().clear())
  handle(CHARACTER_CHANNELS.petAppearancePack, () => requirePetAppearance().pack())
  handle(CHARACTER_CHANNELS.petAppearanceImportSlot, (payload) =>
    requirePetAppearance().importSlot(payload ?? {})
  )
  handle(CHARACTER_CHANNELS.petAppearanceRemoveSlot, (slot) => requirePetAppearance().removeSlot(slot))
  handle(CHARACTER_CHANNELS.petAppearancePreviewSlot, (slot) =>
    requirePetAppearance().previewSlot(slot)
  )
  handle(CHARACTER_CHANNELS.petPackList, () => requirePetPack().list())
  handle(CHARACTER_CHANNELS.petPackActive, () => requirePetPack().active())
  handle(CHARACTER_CHANNELS.petPackImport, async (payload) => {
    const api = requirePetPack()
    const raw = (payload ?? {}) as { path?: unknown; mode?: unknown }
    const supplied = typeof raw.path === 'string' ? raw.path.trim() : ''
    const source = supplied || (await pickPetPackSource(raw.mode === 'file' ? 'file' : 'folder'))
    if (!source) return { canceled: true }
    return api.import(source)
  })
  handle(CHARACTER_CHANNELS.petPackRemove, (id) => requirePetPack().remove(String(id ?? '')))
  handle(CHARACTER_CHANNELS.petPackSelect, (id) =>
    requirePetPack().select(id === null || id === undefined ? null : String(id))
  )

  handle(CHARACTER_CHANNELS.usageGet, () => {
    if (!deps.usage) throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '用量统计未接线')
    return deps.usage.get()
  })
  handle(CHARACTER_CHANNELS.memoryList, () => requireMemoryAdmin().list())
  handle(CHARACTER_CHANNELS.memoryRead, (payload) => requireMemoryAdmin().read(payload))
  handle(CHARACTER_CHANNELS.memorySave, (payload) => requireMemoryAdmin().save(payload))
  handle(CHARACTER_CHANNELS.memoryDelete, (payload) => requireMemoryAdmin().delete(payload))

  handle(CHARACTER_CHANNELS.voiceSend, async (payload) => {
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    const rawText = (payload as { text?: unknown } | undefined)?.text
    const text = typeof rawText === 'string' ? rawText.slice(0, 120) : '本鱼在呢。'
    const decision = await manager.decideVoiceFor(text, true)
    if (!decision.send) {
      return { delivered: false, channel: 'text' as const, reason: decision.reason }
    }
    // 判定发生在预留之前，避免「先自增再判满」导致 cap=1 永远发不出
    const claimed = await manager.claimVoiceSlot()
    if (!claimed.ok) {
      return { delivered: false, channel: 'text' as const, reason: claimed.reason ?? 'daily-cap' }
    }
    if (!deps.deliverVoice) {
      await manager.releaseVoiceSlot()
      return { delivered: false, channel: 'text' as const, reason: 'not-wired' }
    }
    const result = await deps.deliverVoice(text, decision.requested)
    if (!result.delivered) await manager.releaseVoiceSlot()
    return { ...result, reason: decision.reason }
  })
  handle(CHARACTER_CHANNELS.voiceTranscribe, async (payload) => {
    if (!manager.isEnabled()) {
      throw new CharacterError(CHARACTER_ERROR_CODES.DISABLED, '大肥鱼未启用')
    }
    if (!deps.stt) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '入站语音转文字未接线')
    }
    try {
      return await deps.stt.transcribe(payload ?? {})
    } catch (error) {
      // 转写失败诚实降级：只回安全兜底文案 + 机器可读 reason（不透传供应商原文）
      return toSttDegrade(error)
    }
  })
  handle(CHARACTER_CHANNELS.voiceTargetStatus, async () => {
    if (!deps.voiceTargetStatus) {
      return { ready: false, source: null, reason: 'not-wired' } satisfies CharacterVoiceTargetStatus
    }
    return deps.voiceTargetStatus()
  })
  handle(CHARACTER_CHANNELS.exportData, () => manager.exportData())
  handle(CHARACTER_CHANNELS.personaExport, () => {
    if (!deps.persona) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '人格包功能未接线')
    }
    return deps.persona.export()
  })
  handle(CHARACTER_CHANNELS.personaImport, (raw) => {
    if (!deps.persona) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '人格包功能未接线')
    }
    return deps.persona.import(raw)
  })
  handle(CHARACTER_CHANNELS.personaOpen, () => {
    if (!deps.persona?.open) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '人格文件查看未接线')
    }
    return deps.persona.open()
  })
  handle(CHARACTER_CHANNELS.knowledgeStatus, () => {
    if (!deps.knowledge?.status) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '知识体检功能未接线')
    }
    return deps.knowledge.status()
  })
  handle(CHARACTER_CHANNELS.knowledgeImport, (payload) => {
    if (!deps.knowledge) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '知识导入功能未接线')
    }
    return deps.knowledge.import(payload)
  })
  handle(CHARACTER_CHANNELS.deleteData, (payload) =>
    manager.deleteData((payload as { scope?: unknown } | undefined)?.scope)
  )

  // ── 4.4 表情包（宿主模块自带通道：types.ts 的 CHARACTER_CHANNELS 正在被并行改动） ──
  const requireStickers = () => {
    if (!deps.stickers) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '表情包功能未接线')
    }
    return deps.stickers
  }
  handle(CHARACTER_STICKER_CHANNELS.list, () => requireStickers().list())
  handle(CHARACTER_STICKER_CHANNELS.preview, async (payload) => {
    const id = (payload as { id?: unknown } | undefined)?.id
    if (typeof id !== 'string' || !id) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少表情包 id')
    }
    const target = (await requireStickers().preview(id)) as
      | { filePath?: unknown; format?: unknown; name?: unknown }
      | null
    if (!target) return null
    return { ...buildStickerPreview(target), name: target.name ?? '' }
  })
  handle(CHARACTER_STICKER_CHANNELS.import, (payload) => requireStickers().import(payload ?? {}))
  handle(CHARACTER_STICKER_CHANNELS.pickImport, async () => {
    const stickers = requireStickers()
    const win = BrowserWindow.getFocusedWindow()
    const options = {
      title: '选择表情包图片（可多选）',
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options as never)
      : await dialog.showOpenDialog(options as never)
    if (result.canceled || !result.filePaths?.length) return { canceled: true }
    return stickers.import({ paths: result.filePaths })
  })
  handle(CHARACTER_STICKER_CHANNELS.update, (payload) => requireStickers().update(payload))
  handle(CHARACTER_STICKER_CHANNELS.delete, (payload) => {
    const id = (payload as { id?: unknown } | undefined)?.id
    if (typeof id !== 'string' || !id) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少表情包 id')
    }
    return requireStickers().delete(id)
  })
  handle(CHARACTER_STICKER_CHANNELS.send, (payload) => requireStickers().send(payload ?? {}))
  handle(CHARACTER_STICKER_CHANNELS.mood, async (payload) => {
    const p = payload as { mood?: unknown; replyId?: unknown } | null
    const mood = String(p?.mood ?? '')
    const replyId = typeof p?.replyId === 'string' ? p.replyId : undefined
    const target = (await requireStickers().pickForMood(mood, replyId)) as
      | { filePath: string; name?: string; format?: string; size?: number }
      | null
    if (!target) return null
    return { ...buildStickerPreview(target), name: target.name ?? '' }
  })
  // 发送目标提示：只查最近 QQ 私聊会话，不发消息
  handle(CHARACTER_STICKER_CHANNELS.sendTarget, () => {
    const stickers = requireStickers()
    if (typeof stickers.sendTarget !== 'function') {
      return { ok: false, reason: 'no-creds', detail: '表情包发送目标查询未接线' }
    }
    return stickers.sendTarget()
  })

  // ── 用户主动消息语料库：内置只读 + 用户语料查看/导入/删除 ──
  const requireContent = () => {
    if (!deps.content) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '语料库功能未接线')
    }
    return deps.content
  }
  handle(CHARACTER_CONTENT_CHANNELS.overview, () => requireContent().overview())
  handle(CHARACTER_CONTENT_CHANNELS.importTopics, (raw) => requireContent().importTopics(raw))
  handle(CHARACTER_CONTENT_CHANNELS.importLines, (raw) => requireContent().importLines(raw))
  handle(CHARACTER_CONTENT_CHANNELS.deleteTopic, (payload) => {
    const id = (payload as { id?: unknown } | undefined)?.id
    if (typeof id !== 'string' || !id) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少话题 id')
    }
    return requireContent().deleteTopic(id)
  })
  handle(CHARACTER_CONTENT_CHANNELS.deleteLine, (payload) => {
    const p = payload as { group?: unknown; index?: unknown } | undefined
    const group = typeof p?.group === 'string' ? p.group : ''
    const index = typeof p?.index === 'number' ? p.index : Number.NaN
    if (!group || !Number.isInteger(index) || index < 0) {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少台词组名或合法下标')
    }
    return requireContent().deleteLine(group, index)
  })
  handle(CHARACTER_CONTENT_CHANNELS.reset, (payload) => {
    const kind = (payload as { kind?: unknown } | undefined)?.kind
    if (kind !== 'topics' && kind !== 'lines' && kind !== 'all') {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '非法重置范围')
    }
    return requireContent().reset(kind)
  })
  handle(CHARACTER_CONTENT_CHANNELS.exportMerged, () => requireContent().exportMerged())

  // ── 通用内容库：话题/台词/生活卡的增删改 + 内置停用/恢复（UI 与未来 agent 工具共用）──
  const requireLibrary = () => {
    if (!deps.contentLibrary) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '内容库功能未接线')
    }
    return deps.contentLibrary
  }
  const readKind = (raw: unknown): ContentLibraryKind => {
    if (raw !== 'topics' && raw !== 'lines' && raw !== 'lifeCards') {
      throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '未知内容类型（topics/lines/lifeCards）')
    }
    return raw
  }
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.list, (payload) => {
    const kind = readKind((payload as { kind?: unknown } | undefined)?.kind)
    return requireLibrary().list(kind)
  })
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.upsert, (payload) => {
    const raw = (payload ?? {}) as { kind?: unknown; item?: unknown }
    return requireLibrary().upsert(readKind(raw.kind), raw.item)
  })
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.remove, (payload) => {
    const raw = (payload ?? {}) as { kind?: unknown; key?: unknown }
    const key = typeof raw.key === 'string' ? raw.key : ''
    if (!key) throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少内容 key')
    return requireLibrary().remove(readKind(raw.kind), key)
  })
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.disable, (payload) => {
    const raw = (payload ?? {}) as { kind?: unknown; key?: unknown; disabled?: unknown }
    const key = typeof raw.key === 'string' ? raw.key : ''
    if (!key) throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, '缺少内容 key')
    return requireLibrary().disable(readKind(raw.kind), key, raw.disabled !== false)
  })
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.restore, (payload) => {
    const kind = (payload as { kind?: unknown } | undefined)?.kind
    return requireLibrary().restore(kind === undefined ? undefined : readKind(kind))
  })
  handle(CHARACTER_CONTENT_LIBRARY_CHANNELS.overrides, () => requireLibrary().overrides())

  // ── 4.4 单文件备份（zip）：导出/导入都不把路径交给渲染端拼，选择框在宿主侧 ──
  const requireBackup = () => {
    if (!deps.backup) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '备份功能未接线')
    }
    return deps.backup
  }
  handle(CHARACTER_BACKUP_CHANNELS.export, async (payload) => {
    const backup = requireBackup()
    const rawPath = (payload as { path?: unknown } | undefined)?.path
    let target = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!target) {
      const win = BrowserWindow.getFocusedWindow()
      const options = {
        title: '导出大肥鱼备份',
        defaultPath: backup.defaultExportPath(),
        filters: [{ name: 'Zip 备份', extensions: ['zip'] }]
      }
      const result = win
        ? await dialog.showSaveDialog(win, options as never)
        : await dialog.showSaveDialog(options as never)
      if (result.canceled || !result.filePath) return { canceled: true }
      target = result.filePath
    }
    return backup.export(target)
  })
  handle(CHARACTER_BACKUP_CHANNELS.import, async (payload) => {
    const backup = requireBackup()
    const rawPath = (payload as { path?: unknown } | undefined)?.path
    let source = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!source) {
      const win = BrowserWindow.getFocusedWindow()
      const options = {
        title: '选择大肥鱼备份 zip',
        properties: ['openFile'] as Array<'openFile'>,
        filters: [{ name: 'Zip 备份', extensions: ['zip'] }]
      }
      const result = win
        ? await dialog.showOpenDialog(win, options as never)
        : await dialog.showOpenDialog(options as never)
      if (result.canceled || !result.filePaths?.[0]) return { canceled: true }
      source = result.filePaths[0]
    }
    return backup.import(source)
  })

  // ── 统一资料包 v1（5.0）：导出/导入都只在宿主侧弹框选目录，不把路径拼装交给渲染端 ──
  const requirePack = () => {
    if (!deps.pack) {
      throw new CharacterError(CHARACTER_ERROR_CODES.NOT_READY, '资料包功能未接线')
    }
    return deps.pack
  }
  handle(CHARACTER_PACK_CHANNELS.export, async (payload) => {
    const pack = requirePack()
    const rawPath = (payload as { path?: unknown } | undefined)?.path
    let target = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!target) {
      const win = BrowserWindow.getFocusedWindow()
      const options = {
        title: '选择资料包导出位置（会在其中新建「大肥鱼资料包-时间」文件夹）',
        properties: ['openDirectory'] as Array<'openDirectory'>
      }
      const result = win
        ? await dialog.showOpenDialog(win, options as never)
        : await dialog.showOpenDialog(options as never)
      if (result.canceled || !result.filePaths?.[0]) return { canceled: true }
      target = result.filePaths[0]
    }
    return pack.export(target)
  })
  handle(CHARACTER_PACK_CHANNELS.preview, async (payload) => {
    const pack = requirePack()
    const raw = (payload ?? {}) as { kind?: unknown; path?: unknown }
    const kind: 'folder' | 'zip' = raw.kind === 'folder' ? 'folder' : 'zip'
    const source = typeof raw.path === 'string' && raw.path.trim()
      ? raw.path.trim()
      : await pickPackSource(kind)
    if (!source) return { canceled: true }
    const preview = await pack.preview(kind, source)
    // preload/UI 契约：{ path, preview }；不能只返回摘要，否则渲染端拿不到来源路径
    return { path: source, preview }
  })
  handle(CHARACTER_PACK_CHANNELS.importFolder, async (payload) => {
    const pack = requirePack()
    const raw = (payload ?? {}) as { path?: unknown; targets?: unknown }
    const source = typeof raw.path === 'string' && raw.path.trim()
      ? raw.path.trim()
      : await pickPackSource('folder')
    if (!source) return { canceled: true }
    return pack.importFolder(source, readPackTargets(raw.targets))
  })
  handle(CHARACTER_PACK_CHANNELS.importZip, async (payload) => {
    const pack = requirePack()
    const raw = (payload ?? {}) as { path?: unknown; targets?: unknown }
    const source = typeof raw.path === 'string' && raw.path.trim()
      ? raw.path.trim()
      : await pickPackSource('zip')
    if (!source) return { canceled: true }
    return pack.importZip(source, readPackTargets(raw.targets))
  })

  // 本文件额外注册的通道（types.ts 的 CHARACTER_CHANNELS 之外的），disposer 也要摘干净
  const extraChannels = [
    ...Object.values(CHARACTER_STICKER_CHANNELS),
    ...Object.values(CHARACTER_BACKUP_CHANNELS),
    ...Object.values(CHARACTER_PACK_CHANNELS),
    ...Object.values(CHARACTER_CONTENT_LIBRARY_CHANNELS)
  ]

  return () => {
    for (const channel of [...channels, ...extraChannels]) ipcMain.removeHandler(channel)
  }
}
