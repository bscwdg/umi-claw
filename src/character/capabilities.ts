// src/character/capabilities.ts —— 配置 → 能力位派生（C1）
//
// 为什么要有这一层：角色页/设置页过去各自读「宿主状态 + 语音设置」判断能不能用，
// 于是出现同一类漂移——入口一直显示，点了才报错：
//   1) status.ttsReady 只表示语音模块是否初始化，不看 TTS Key 是否保存；
//      Key 删掉后它仍是 true，「发一条语音」入口照旧出现，点击才失败；
//   2) 群聊语音开关只看设置项，不看 QQ 渠道是否真的配置；
//   3) 克隆入口只看页面有没有数据，不看克隆 Key/已转正声线。
// 这里把「配置事实」折叠成唯一能力位，UI 只读布尔位：Key 一删，能力位自动 false，入口随之消失。
//
// 约束（验收锁死）：
// - 纯函数：不 import electron、不读 env/文件/时钟、无副作用、不缓存；
// - 能力位只能由入参配置推导，调用方不得直接传布尔能力位进来。

/** 语音设置视图里参与能力判定的配置事实（来自 fish:voice:settings:get） */
export interface VoiceCapabilitySource {
  /** TTS Key 是否已保存（VoiceSettingsView.hasTtsKey） */
  hasTtsKey: boolean
  /** 克隆管理 Key 是否已保存（VoiceSettingsView.hasCloneKey） */
  hasCloneKey: boolean
  /** 入站 STT 是否就绪（VoiceSettingsView.sttReady：开关开 + Key 已存） */
  sttReady?: boolean
}

/** 角色侧能力位推导输入：全部是既有配置/状态事实，不是能力位 */
export interface CharacterCapabilityInput {
  voice: VoiceCapabilitySource
  /** 已转正（activated）的克隆音色条数；0 = 还没有可用的克隆声线 */
  activatedCloneCount: number
  /** 渠道运行状态里 configured=true 的渠道 key（channels:getStatuses 的真实配置口径） */
  configuredChannelKeys: readonly string[]
}

/** 营销侧能力位推导输入：app.json 里的模型服务商列表（配置事实，不是能力位） */
export interface MarketingProviderSource {
  id: string
  apiKey: string
  model: string
  enabled: boolean
}

export interface MarketingCapabilityInput {
  providers: readonly MarketingProviderSource[]
}

export interface CapabilityInput {
  character: CharacterCapabilityInput
  /** 当前页面不涉及营销时可省略：不读任何隐藏配置，营销能力位按未配置产出 false */
  marketing?: MarketingCapabilityInput
}

/** 角色能力位：入口可见性只允许读这里 */
export interface CharacterAbilities {
  ttsReady: boolean
  cloneReady: boolean
  qqVoiceReady: boolean
  /** 入站 STT 就绪 = 语音页开关打开且已存 Key（所有渠道共用） */
  sttReady: boolean
}

/** 营销能力位：videoGen 恒 false（生成视频功能尚未提供，配置开不出来） */
export interface MarketingAbilities {
  imageGen: boolean
  videoGen: boolean
}

export interface Capabilities {
  character: CharacterAbilities
  marketing: MarketingAbilities
}

/**
 * 支持「语音条」的渠道：只有 QQ 机器人能上传 SILK 语音文件（见 qqVoice.ts 的
 * `/v2/users/<id>/files` + file_type=3）。飞书/企微/微信即使已配置也不支持，
 * 不能把 status.qqReady（任一外部渠道就绪）直接当成语音就绪。
 */
const VOICE_CHANNEL_KEYS: readonly string[] = ['qqbot']

/**
 * 生图模型 id 特征：官方预设（electron/main/modelConfig.ts）目前全是文本模型，
 * 所以 imageGen 现在推导结果恒为 false。以后接入 seedream 等生图模型时只改这张表，
 * 能力位与 UI 入口不用动。seedance 是视频模型，故意不列进来。
 */
const IMAGE_GEN_MODEL_PATTERNS: readonly RegExp[] = [
  /seedream/i,
  /dall-e/i,
  /gpt-image/i,
  /\bflux\b/i,
  /wanx|wan2/i,
  /qwen-image/i,
  /kling/i,
  /hunyuan-image/i,
  /midjourney/i,
  /stable-diffusion|sdxl/i
]

function isReadyImageProvider(provider: MarketingProviderSource): boolean {
  if (!provider || provider.enabled !== true) return false
  const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : ''
  const model = typeof provider.model === 'string' ? provider.model.trim() : ''
  if (!apiKey || !model) return false
  return IMAGE_GEN_MODEL_PATTERNS.some((pattern) => pattern.test(model))
}

function deriveCharacter(input: CharacterCapabilityInput | undefined): CharacterAbilities {
  const voice = input?.voice
  const hasTtsKey = voice?.hasTtsKey === true
  const hasCloneKey = voice?.hasCloneKey === true
  const rawCloneCount = input?.activatedCloneCount
  // 非有限值/负数一律当 0：坏数据不能让「克隆已就绪」假绿
  const cloneCount =
    typeof rawCloneCount === 'number' && Number.isFinite(rawCloneCount) && rawCloneCount > 0
      ? Math.floor(rawCloneCount)
      : 0
  const channels = Array.isArray(input?.configuredChannelKeys) ? input.configuredChannelKeys : []
  return {
    ttsReady: hasTtsKey,
    // 克隆要同时具备「管理/合成 Key」和「已转正的克隆声线」：只训练未转正不可用
    cloneReady: hasCloneKey && cloneCount > 0,
    qqVoiceReady: channels.some((key) => VOICE_CHANNEL_KEYS.includes(key)),
    // STT 与 TTS 共用 Key：就绪由语音页设置（开关 + Key）推导，不在这里重复判断 Key
    sttReady: voice?.sttReady === true
  }
}

function deriveMarketing(input: MarketingCapabilityInput | undefined): MarketingAbilities {
  const providers = Array.isArray(input?.providers) ? input.providers : []
  return {
    imageGen: providers.some(isReadyImageProvider),
    // 生成视频还没实现：无论配置了什么视频模型都不放行，避免出现「配了就能用」的假入口
    videoGen: false
  }
}

/** 只推导角色能力位（角色页/设置页用；与营销页互不依赖） */
export function deriveCharacterCapabilities(
  input: CharacterCapabilityInput | undefined
): CharacterAbilities {
  return deriveCharacter(input)
}

/** 只推导营销能力位（营销页用；只吃模型服务商配置，不依赖角色状态） */
export function deriveMarketingCapabilities(
  input: MarketingCapabilityInput | undefined
): MarketingAbilities {
  return deriveMarketing(input)
}

/**
 * 配置 → 能力位（唯一入口，UI 只读返回值）。
 *
 * @example
 * // 角色页：TTS Key 没了 → ttsReady=false → 语音入口消失（不是点了才报错）
 * const capabilities = deriveCapabilities({ character: { voice: { hasTtsKey: false, hasCloneKey: true }, activatedCloneCount: 1, configuredChannelKeys: ['qqbot'] } })
 * capabilities.character.ttsReady // false
 */
export function deriveCapabilities(input: CapabilityInput): Capabilities {
  return {
    character: deriveCharacterCapabilities(input?.character),
    marketing: deriveMarketingCapabilities(input?.marketing)
  }
}
