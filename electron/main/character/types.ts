// electron/main/character/types.ts —— 大肥鱼角色：类型、常量、默认值
//
// 设计约束（PLAN-FISH-CHARACTER v1.1）：
// - 角色是宿主模块（不是插件）：需要窗口/托盘/语音/网关单例；
// - 数据只走宿主 app_meta 的 fish:v2:* 键，不建表（与 voice 同口径）；
// - 不新增知识库：世界书/热梗/日记全部走既有 Obsidian（MCP 检索）；
// - 默认关闭（D8）：enabled=false 时整段不启动，不影响宿主。

import {
  createDefaultGroupSettings,
  normalizeGroupSettings,
  type GroupSettings
} from './groupPolicy'
import {
  DEFAULT_DEVICE_BRIDGE_SETTINGS,
  normalizeDeviceBridgeSettings,
  type DeviceBridgeSettings
} from '../device/bridgeConfig'

/** IPC 通道（宿主 `character:*` 命名空间，与插件租约互不冲突） */
export const CHARACTER_CHANNELS = {
  statusGet: 'character:status:get',
  stateGet: 'character:state:get',
  settingsGet: 'character:settings:get',
  settingsSet: 'character:settings:set',
  deviceStatus: 'character:device:status',
  deviceList: 'character:device:list',
  deviceApprove: 'character:device:approve',
  deviceUnpair: 'character:device:unpair',
  interact: 'character:interact',
  reset: 'character:reset',
  bootstrapRun: 'character:bootstrap:run',
  bootstrapStatus: 'character:bootstrap:status',
  windowPet: 'character:window:pet',
  windowPetPos: 'character:window:pet:pos',
  chatSend: 'character:chat:send',
  chatCancel: 'character:chat:cancel',
  chatClear: 'character:chat:clear',
  lifeGet: 'character:life:get',
  memoryRunNow: 'character:memory:runNow',
  memoryStatus: 'character:memory:status',
  memoryList: 'character:memory:list',
  memoryRead: 'character:memory:read',
  memorySave: 'character:memory:save',
  memoryDelete: 'character:memory:delete',
  petAppearanceGet: 'character:pet:appearance:get',
  petAppearanceImport: 'character:pet:appearance:import',
  petAppearanceClear: 'character:pet:appearance:clear',
  /** D5 形象包：六态 + 情绪槽位 */
  petAppearancePack: 'character:pet:appearance:pack',
  petAppearanceImportSlot: 'character:pet:appearance:import-slot',
  petAppearanceRemoveSlot: 'character:pet:appearance:remove-slot',
  /** 单槽位预览（dataUrl 懒加载，避免一次 IPC 传 6+12 张大图） */
  petAppearancePreviewSlot: 'character:pet:appearance:preview-slot',
  /** Codex V1/V2 动画宠物包：用户本机导入，活动包写 fish:v2:petPack */
  petPackList: 'character:pet:pack:list',
  petPackImport: 'character:pet:pack:import',
  petPackRemove: 'character:pet:pack:remove',
  petPackSelect: 'character:pet:pack:select',
  petPackActive: 'character:pet:pack:active',
  voiceSend: 'character:voice:send',
  voiceTargetStatus: 'character:voice:target-status',
  voiceTranscribe: 'character:voice:transcribe',
  usageGet: 'character:usage:get',
  exportData: 'character:export',
  deleteData: 'character:delete',
  personaExport: 'character:persona:export',
  personaImport: 'character:persona:import',
  personaOpen: 'character:persona:open',
  knowledgeImport: 'character:knowledge:import',
  knowledgeStatus: 'character:knowledge:status',
  chatChannelsList: 'character:channels:list',
  chatChannelsSet: 'character:channels:set',
  chatChannelsClear: 'character:channels:clear',
  streamChunk: 'character:stream:chunk',
  streamDone: 'character:stream:done',
  streamError: 'character:stream:error',
  emotion: 'character:emotion'
} as const

/** 错误码（渲染端按 code 分支，不读 message） */
export const CHARACTER_ERROR_CODES = {
  NOT_READY: 'CHARACTER_NOT_READY',
  DISABLED: 'CHARACTER_DISABLED',
  STORE_IO: 'CHARACTER_STORE_IO',
  BAD_PAYLOAD: 'CHARACTER_BAD_PAYLOAD',
  RESET_FORBIDDEN: 'CHARACTER_RESET_FORBIDDEN'
} as const
export type CharacterErrorCode =
  (typeof CHARACTER_ERROR_CODES)[keyof typeof CHARACTER_ERROR_CODES]

export class CharacterError extends Error {
  readonly code: CharacterErrorCode
  readonly details?: unknown
  constructor(code: CharacterErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'CharacterError'
    this.code = code
    this.details = details
  }
}

export type CharacterIpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; details?: unknown } }

export function toCharacterEnvelope<T>(data: T): CharacterIpcResult<T> {
  return { ok: true, data }
}

export function toCharacterErrorEnvelope(error: unknown): CharacterIpcResult<never> {
  if (error instanceof CharacterError) {
    return { ok: false, error: { code: error.code, message: error.message, details: error.details } }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    ok: false,
    error: { code: CHARACTER_ERROR_CODES.STORE_IO, message }
  }
}

/** 数据键前缀（PLAN-FISH-CHARACTER §4.1） */
export const FISH_KEY_PREFIX = 'fish:v2:'
export const FISH_KEYS = {
  meta: `${FISH_KEY_PREFIX}meta`,
  state: `${FISH_KEY_PREFIX}state`,
  settings: `${FISH_KEY_PREFIX}settings`,
  unlocks: `${FISH_KEY_PREFIX}unlocks`,
  dedup: `${FISH_KEY_PREFIX}dedup`,
  pet: `${FISH_KEY_PREFIX}pet`,
  petPack: `${FISH_KEY_PREFIX}petPack`,
  petAppearance: `${FISH_KEY_PREFIX}petAppearance`,
  /** 内置许可表情已播种清单（JSON：version + ids）；删除全部数据时复位 */
  stickerSeed: `${FISH_KEY_PREFIX}stickerSeed`,
  chatGen: `${FISH_KEY_PREFIX}chatgen`,
  /** 每日四类模型调用计数 + token 估算（D6） */
  usage: `${FISH_KEY_PREFIX}usage`,
  day: (date: string) => `${FISH_KEY_PREFIX}day:${date}`,
  life: (date: string) => `${FISH_KEY_PREFIX}life:${date}`
} as const

export const CHARACTER_SCHEMA_VERSION = 1

/** 角色数据 KV（4.0 起落 `<dataDir>/character/kv.json`）；value=null 表示删除 */
export interface CharacterKv {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<unknown>
}

export type CharacterStage = 0 | 1 | 2 | 3 | 4
export const CHARACTER_STAGE_LABELS: Record<CharacterStage, string> = {
  0: '初识',
  1: '眼熟',
  2: '熟客',
  3: '自己人',
  4: '搭子以上'
}

/** 称呼：默认「你」；用户设置后立即生效；禁忌名单为空表示不限制 */
export interface CharacterSettings {
  enabled: boolean
  proactive: {
    enabled: boolean
    silenceDays: number
    dailyCap: number
    /** fixed=固定最小间隔；range=每次在 min..max 之间随机 */
    intervalMode: 'fixed' | 'range'
    /** fixed 模式的间隔（分钟） */
    intervalMinutes: number
    /** range 模式的下界（分钟） */
    intervalMinMinutes: number
    /** range 模式的上界（分钟） */
    intervalMaxMinutes: number
    quietFrom: string
    quietTo: string
    contentTypes: string[]
    /** external = 发到「聊天渠道」里已绑定的渠道（自动选最近互动的那个）；app = 只发应用内 */
    channel: 'external' | 'app'
    silentUntil: number
  }
  voice: {
    enabled: boolean
    requestAllowed: boolean
    dailyCap: number
    sttEnabled: boolean
  }
  /**
   * 群聊策略：QQ 群聊行为（单 agent 下由 OpenClaw 群配置 + feiyu-guard 插件执行）。
   * 形状/默认值/校验唯一来源是 groupPolicy.ts 的 GroupSettings v1。
   */
  group: GroupSettings
  memory: { autoEnabled: boolean; confirmImportant: boolean }
  /** 表情包：聊天回复按心情自动配 1 张（默认开；同图 10 分钟冷却由 stickerStore 管） */
  stickers: { enabled: boolean }
  pet: { visible: boolean; size: 'small' | 'medium' | 'large'; clickThrough: boolean }
  safety: { aiDisclosure: boolean; crisisRedirect: boolean; ageConfirmed: boolean }
  relationship: {
    mode: 'companion' | 'sister' | 'lover'
    userName: string
    address: string
    taboo: string[]
  }
  /** 大肥鱼配套硬件设备桥（P3；默认关） */
  deviceBridge: DeviceBridgeSettings
}

/** 设置补丁：每层都是 Partial（mergeCharacterSettings 逐键校验），供 IPC/preload 精确表达嵌套 partial */
export type CharacterSettingsPatch = {
  [K in keyof CharacterSettings]?: CharacterSettings[K] extends object
    ? Partial<CharacterSettings[K]>
    : CharacterSettings[K]
}

export interface CharacterDayGains {
  familiarity: number
  intimacy: number
}

/** 关系状态历史（每次事件/未回衰减一条；保留 200 条 / 30 天） */
export interface CharacterHistoryEntry {
  at: number
  /** 事件类型或 `no-reply.decay` */
  type: string
  source?: 'event' | 'decay'
  familiarity: number
  intimacy: number
}

export interface CharacterState {
  bornAt: number
  stage: CharacterStage
  familiarity: number
  intimacy: number
  streakDays: number
  lastInteractionAt: number
  addressForm: string
  mood: string
  updatedAt: number
  /** 关系日计数：日期键 + 各事件当天已用次数（C05） */
  dayKey?: string
  dayCounters?: Record<string, number>
  /** 当日三轴净增（跨轴日上限：熟悉度 +20 / 亲密度 +10） */
  dayGains?: CharacterDayGains
  /** 未回衰减：最后一次扣减所在的 24h 档位（floor(未回时长/24h)，同一档只扣一次） */
  lastDecayBucket?: number
  /** 状态历史（最近 200 条 / 30 天） */
  history?: CharacterHistoryEntry[]
}

export interface CharacterMeta {
  schemaVersion: number
  days: string[]
  /** life:* 键的日期索引（与 day 分开保留 30 天） */
  lifeDays: string[]
}

/** 宿主/依赖就绪情况（C01 只填 storeReady；C02 补 agent/obsidian/qq） */
export interface CharacterStatus {
  enabled: boolean
  ready: boolean
  storeReady: boolean
  agentReady: boolean
  gatewayReady: boolean
  obsidianReady: boolean
  qqReady: boolean
  ttsReady: boolean
  sttReady: boolean
  memorySearchReady: boolean
  /** 当前聊天会话代际（渲染端用它丢弃旧代际的迟到事件） */
  chatGen?: number
}

export type CharacterVoiceTargetSource = 'config' | 'runtime'
export type CharacterVoiceTargetReason = 'missing-app-creds' | 'missing-openid' | 'not-wired'
export interface CharacterVoiceTargetStatus {
  ready: boolean
  source: CharacterVoiceTargetSource | null
  reason: CharacterVoiceTargetReason | null
}

export type CharacterInteractKind = 'pat' | 'feed'
/** 互动来源：桌宠本体/大肥鱼页/侧栏快捷条/托盘；未知来源归一化为 unknown */
export type CharacterInteractSource = 'pet' | 'page' | 'sidebar' | 'tray' | 'unknown'
export type CharacterChatSession = 'main' | 'night'
export type CharacterInteractInput =
  | { kind: CharacterInteractKind; source?: CharacterInteractSource }
  | { kind: 'dismiss'; bubbleId: string }

/** 桌宠窗口尺寸（DIP）；大小档位来自设置 pet.size */
export const PET_SIZE_MAP: Record<'small' | 'medium' | 'large', { width: number; height: number }> = {
  small: { width: 220, height: 260 },
  medium: { width: 280, height: 330 },
  large: { width: 340, height: 400 }
}

export interface CharacterPetState {
  x: number
  y: number
  width: number
  height: number
  clickThrough: boolean
  visible: boolean
  /** 是否已保存过位置（区分「用户真的拖到 0,0」和「从未设置」） */
  saved?: boolean
}

export function createDefaultPetState(): CharacterPetState {
  const size = PET_SIZE_MAP.medium
  return {
    x: 0,
    y: 0,
    width: size.width,
    height: size.height,
    clickThrough: false,
    visible: false
  }
}

/** 把位置夹到工作区内（多屏/改分辨率后不越界；x/y 为窗口左上角，DIP） */
export function clampPetPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  workArea: { x: number; y: number; width: number; height: number }
): { x: number; y: number } {
  const maxX = workArea.x + Math.max(0, workArea.width - width)
  const maxY = workArea.y + Math.max(0, workArea.height - height)
  return {
    x: Math.round(Math.min(Math.max(x, workArea.x), maxX)),
    y: Math.round(Math.min(Math.max(y, workArea.y), maxY))
  }
}

/** 桌宠窗口显示器/工作区的最小形状；PetWindowController 把 Electron screen 结果注入这里。 */
export interface PetDisplayLike {
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
}

/**
 * 计算桌宠窗口 bounds：未保存位置时贴当前/主屏右下角；尺寸变化或换屏后按工作区夹取。
 * 纯函数，便于验收覆盖「首次显示 / 大小切换不越界 / 多屏偏移」而不依赖 Electron screen。
 */
export function resolvePetWindowBounds(
  state: Pick<CharacterPetState, 'x' | 'y' | 'width' | 'height' | 'saved'>,
  displays: PetDisplayLike[],
  primary: PetDisplayLike
): { x: number; y: number; width: number; height: number } {
  const near =
    displays.find(
      (d) =>
        state.x >= d.bounds.x &&
        state.x < d.bounds.x + d.bounds.width &&
        state.y >= d.bounds.y &&
        state.y < d.bounds.y + d.bounds.height
    ) ?? primary
  const workArea = near.workArea
  const raw = !state.saved
    ? {
        x: workArea.x + workArea.width - state.width - 24,
        y: workArea.y + workArea.height - state.height - 24
      }
    : { x: state.x, y: state.y }
  const clamped = clampPetPosition(raw.x, raw.y, state.width, state.height, workArea)
  return { x: clamped.x, y: clamped.y, width: state.width, height: state.height }
}

/**
 * 设置同步时的位置归属：只有用户拖动尚未确认落库（keepLive）才用控制器内存位置；
 * 其它情况以 manager 为准，删除/重置全部角色数据后旧窗口坐标不会复活。
 */
export function mergePetPositionForSync(
  managerPosition: Pick<CharacterPetState, 'x' | 'y' | 'saved'>,
  livePosition: Pick<CharacterPetState, 'x' | 'y' | 'saved'>,
  keepLive: boolean
): Pick<CharacterPetState, 'x' | 'y' | 'saved'> {
  return keepLive
    ? { x: livePosition.x, y: livePosition.y, saved: livePosition.saved }
    : { x: managerPosition.x, y: managerPosition.y, saved: managerPosition.saved }
}

export interface CharacterResetOptions {
  /** values=只清数值；memory=+日记与关系；all=+agent/bindings/Obsidian 归档（C09 实现） */
  scope?: 'values' | 'memory' | 'all'
  keepPersona?: boolean
}

export type CharacterEvent =
  | { type: 'state'; payload: CharacterState; at: number }
  | { type: 'settings'; payload: CharacterSettings; at: number }
  | { type: 'emotion'; payload: { emotion: string; visualState: string }; at: number }
  | { type: 'bubble'; payload: { text: string }; at: number }
  | {
      type: 'interact'
      payload: { kind: CharacterInteractKind; source: CharacterInteractSource }
      at: number
    }
  | { type: 'reset'; payload: { scope: string }; at: number }

export const DEFAULT_CHARACTER_SETTINGS: CharacterSettings = {
  enabled: false,
  proactive: {
    enabled: false,
    silenceDays: 3,
    dailyCap: 2,
    intervalMode: 'fixed',
    intervalMinutes: 60,
    intervalMinMinutes: 30,
    intervalMaxMinutes: 60,
    quietFrom: '23:30',
    quietTo: '08:00',
    contentTypes: ['morning', 'thinkingOfYou', 'herDay', 'anniversary'],
    channel: 'external',
    silentUntil: 0
  },
  voice: { enabled: true, requestAllowed: true, dailyCap: 10, sttEnabled: true },
  group: createDefaultGroupSettings(),
  memory: { autoEnabled: true, confirmImportant: true },
  stickers: { enabled: true },
  pet: { visible: true, size: 'medium', clickThrough: false },
  safety: { aiDisclosure: true, crisisRedirect: true, ageConfirmed: false },
  relationship: { mode: 'companion', userName: '', address: '你', taboo: [] },
  deviceBridge: { ...DEFAULT_DEVICE_BRIDGE_SETTINGS }
}

export function createDefaultCharacterState(now: number): CharacterState {
  return {
    bornAt: now,
    stage: 0,
    familiarity: 0,
    intimacy: 0,
    streakDays: 0,
    lastInteractionAt: 0,
    addressForm: '你',
    mood: '平静',
    updatedAt: now
  }
}

/** settings.group 可被补丁覆盖的顶层键（新增 GroupSettings 字段时要同步到这里，否则 UI 保存不生效） */
const GROUP_PATCH_KEYS = [
  'replyEnabled',
  'requireMention',
  'voiceEnabled',
  'dailyVoiceCap',
  'memoryIsolated',
  'historyLimit',
  'extraPrompt'
] as const

/** 设置白名单合并：只允许已知字段，数组整体替换，数值夹到合理范围 */
export function mergeCharacterSettings(
  base: CharacterSettings,
  patch: unknown
): CharacterSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const src = patch as Record<string, unknown>
  const out: CharacterSettings = JSON.parse(JSON.stringify(base)) as CharacterSettings
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled

  const proactive = src.proactive as Record<string, unknown> | undefined
  if (proactive && typeof proactive === 'object') {
    const p = out.proactive
    if (typeof proactive.enabled === 'boolean') p.enabled = proactive.enabled
    if (typeof proactive.silenceDays === 'number') p.silenceDays = clamp(proactive.silenceDays, 0, 14)
    if (typeof proactive.dailyCap === 'number') p.dailyCap = clamp(proactive.dailyCap, 0, 60)
    if (proactive.intervalMode === 'fixed' || proactive.intervalMode === 'range') {
      p.intervalMode = proactive.intervalMode
    }
    if (typeof proactive.intervalMinutes === 'number') {
      p.intervalMinutes = clamp(proactive.intervalMinutes, 1, 720)
    }
    if (typeof proactive.intervalMinMinutes === 'number') {
      p.intervalMinMinutes = clamp(proactive.intervalMinMinutes, 1, 720)
    }
    if (typeof proactive.intervalMaxMinutes === 'number') {
      p.intervalMaxMinutes = clamp(proactive.intervalMaxMinutes, 1, 720)
    }
    if (p.intervalMinMinutes > p.intervalMaxMinutes) {
      const tmp = p.intervalMinMinutes
      p.intervalMinMinutes = p.intervalMaxMinutes
      p.intervalMaxMinutes = tmp
    }
    if (typeof proactive.quietFrom === 'string' && isHhMm(proactive.quietFrom)) p.quietFrom = proactive.quietFrom
    if (typeof proactive.quietTo === 'string' && isHhMm(proactive.quietTo)) p.quietTo = proactive.quietTo
    if (Array.isArray(proactive.contentTypes)) {
      p.contentTypes = proactive.contentTypes.filter((x): x is string => typeof x === 'string').slice(0, 20)
    }
    if (proactive.channel === 'external' || proactive.channel === 'app') p.channel = proactive.channel
    // 4.4 改名兼容：旧数据存 'qq'（当时只支持 QQ），语义就是「外部渠道」
    else if (proactive.channel === 'qq') p.channel = 'external'
    if (typeof proactive.silentUntil === 'number') {
      // 上界 14 天：防止一个超大值把主动性永久锁死
      const max = Date.now() + 14 * 86_400_000
      p.silentUntil = Math.min(Math.max(0, proactive.silentUntil), max)
    }
  }

  const voice = src.voice as Record<string, unknown> | undefined
  if (voice && typeof voice === 'object') {
    const v = out.voice
    if (typeof voice.enabled === 'boolean') v.enabled = voice.enabled
    if (typeof voice.requestAllowed === 'boolean') v.requestAllowed = voice.requestAllowed
    if (typeof voice.dailyCap === 'number') v.dailyCap = clamp(voice.dailyCap, 0, 100)
    if (typeof voice.sttEnabled === 'boolean') v.sttEnabled = voice.sttEnabled
  }

  const group = src.group as Record<string, unknown> | undefined
  if (group && typeof group === 'object') {
    // 群聊策略走 groupPolicy 的唯一归一入口：旧数据（4.4 只有 reply/voice/cap）补默认，
    // 新字段夹紧/去重。这里只覆盖补丁里出现的键，words 逐字段合并（UI 会发整份，兼容局部补丁）。
    const current = out.group as unknown as Record<string, unknown>
    const merged: Record<string, unknown> = { ...current }
    for (const key of GROUP_PATCH_KEYS) {
      if (group[key] !== undefined) merged[key] = group[key]
    }
    const words = group.words
    if (words && typeof words === 'object' && !Array.isArray(words)) {
      merged.words = {
        ...(current.words as Record<string, unknown>),
        ...(words as Record<string, unknown>)
      }
    }
    out.group = normalizeGroupSettings(merged)
  }

  const memory = src.memory as Record<string, unknown> | undefined
  if (memory && typeof memory === 'object') {
    if (typeof memory.autoEnabled === 'boolean') out.memory.autoEnabled = memory.autoEnabled
    if (typeof memory.confirmImportant === 'boolean') out.memory.confirmImportant = memory.confirmImportant
  }

  const stickers = src.stickers as Record<string, unknown> | undefined
  if (stickers && typeof stickers === 'object') {
    if (typeof stickers.enabled === 'boolean') out.stickers.enabled = stickers.enabled
  }

  const pet = src.pet as Record<string, unknown> | undefined
  if (pet && typeof pet === 'object') {
    if (typeof pet.visible === 'boolean') out.pet.visible = pet.visible
    if (pet.size === 'small' || pet.size === 'medium' || pet.size === 'large') out.pet.size = pet.size
    if (typeof pet.clickThrough === 'boolean') out.pet.clickThrough = pet.clickThrough
  }

  const safety = src.safety as Record<string, unknown> | undefined
  if (safety && typeof safety === 'object') {
    if (typeof safety.aiDisclosure === 'boolean') out.safety.aiDisclosure = safety.aiDisclosure
    if (typeof safety.crisisRedirect === 'boolean') out.safety.crisisRedirect = safety.crisisRedirect
    if (typeof safety.ageConfirmed === 'boolean') out.safety.ageConfirmed = safety.ageConfirmed
  }

  const rel = src.relationship as Record<string, unknown> | undefined
  if (rel && typeof rel === 'object') {
    const r = out.relationship
    if (rel.mode === 'companion' || rel.mode === 'sister' || rel.mode === 'lover') r.mode = rel.mode
    if (typeof rel.userName === 'string') r.userName = cleanLabel(rel.userName)
    if (typeof rel.address === 'string' && rel.address.trim()) r.address = cleanLabel(rel.address) || '你'
    if (Array.isArray(rel.taboo)) {
      r.taboo = rel.taboo
        .filter((x): x is string => typeof x === 'string')
        .map((x) => cleanLabel(x, 20))
        .filter(Boolean)
        .slice(0, 30)
    }
  }

  const deviceBridge = src.deviceBridge as Record<string, unknown> | undefined
  if (deviceBridge && typeof deviceBridge === 'object') {
    out.deviceBridge = normalizeDeviceBridgeSettings({ ...out.deviceBridge, ...deviceBridge })
  }

  return out
}

function clamp(n: number, min: number, max: number): number {
  if (Number.isNaN(n)) return min
  if (n === Number.POSITIVE_INFINITY) return max
  if (n === Number.NEGATIVE_INFINITY) return min
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** 用户输入消毒：去换行/控制符/花括号（防模板占位符注入），避免把 markdown 结构注入提示词 */
function cleanLabel(value: string, max = 40): string {
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/[{}#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function isHhMm(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}
