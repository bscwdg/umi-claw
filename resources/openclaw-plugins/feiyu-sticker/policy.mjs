// resources/openclaw-plugins/feiyu-sticker/policy.mjs —— 表情包工具纯策略函数（零依赖）
//
// 为什么单独一层：配置解析、贴纸记录消毒、情绪别名、选图打分、QQ 目标类型判定都是纯逻辑，
// 不碰 fs/网络/DOM，accept 可以直接 import 本文件做行为断言；runner.mjs 负责 I/O 编排。
// fail-closed：配置 version≠1 或路径不全时 parseStickerToolConfig 返回 null，入口不注册工具
// （发送能力不能像 guard 那样 fail-open 放行未知配置）。

export const STICKER_PLUGIN_VERSION = 1
export const STICKER_TOOL_NAME = 'feiyu_send_sticker'
export const STICKER_COOLDOWN_MS = 10 * 60_000
export const STICKER_MAX_BYTES = 10 * 1024 * 1024
export const STICKER_FORMATS = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp'])
export const STICKER_MAX_STATE_ENTRIES = 400

const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value, max = 200) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim().slice(0, max)
}

function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 解析宿主编译的插件配置；version 必须为 1 且四个路径齐全，否则 null（不注册工具） */
export function parseStickerToolConfig(raw) {
  if (!isRecord(raw)) return null
  if (raw.version !== STICKER_PLUGIN_VERSION) return null
  const stickersDir = cleanString(raw.stickersDir, 1000)
  const metaPath = cleanString(raw.metaPath, 1000)
  const statePath = cleanString(raw.statePath, 1000)
  const mediaCacheDir = cleanString(raw.mediaCacheDir, 1000)
  if (!stickersDir || !metaPath || !statePath || !mediaCacheDir) return null
  const policy = isRecord(raw.policy) ? raw.policy : {}
  return {
    version: STICKER_PLUGIN_VERSION,
    stickersDir,
    metaPath,
    statePath,
    mediaCacheDir,
    stickersEnabled: raw.stickersEnabled !== false,
    policy: {
      replyEnabled: policy.replyEnabled !== false
    }
  }
}

/**
 * 消毒 stickers.json（宿主单写、插件只读）。
 * 任何带路径分隔符/.. /非法字符的记录直接丢弃，绝不让工具把贴纸目录外的文件发出去。
 */
export function parseStickerRecords(rawText) {
  let parsed
  try {
    parsed = JSON.parse(String(rawText ?? '').replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out = []
  for (const item of parsed) {
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const file = typeof item.file === 'string' ? item.file.trim() : ''
    const format = typeof item.format === 'string' ? item.format.trim().toLowerCase() : ''
    if (!SAFE_ID_RE.test(id) || id.includes('..')) continue
    if (UNSAFE_KEYS.has(id)) continue
    if (!SAFE_FILE_RE.test(file) || file.includes('..')) continue
    if (!STICKER_FORMATS.includes(format)) continue
    // 插件只服务「可发送」的贴纸：未启用的记录直接丢弃（少一条攻击面、工具描述也不受影响）
    if (item.enabled !== true) continue
    const name = cleanString(item.name, 80) || '表情'
    const emotion = cleanString(item.emotion, 32).toLowerCase()
    const tags = Array.isArray(item.tags)
      ? Array.from(
          new Set(
            item.tags
              .map((tag) => cleanString(tag, 24))
              .filter(Boolean)
          )
        ).slice(0, 12)
      : []
    out.push({
      id,
      name,
      file,
      format,
      size: nonNegativeInt(item.size),
      emotion,
      tags,
      use: nonNegativeInt(item.use),
      enabled: true,
      lastUsedAt: nonNegativeInt(item.lastUsedAt),
      cooldownUntil: nonNegativeInt(item.cooldownUntil)
    })
  }
  return out
}

export const STICKER_EMOTION_CANONICAL = Object.freeze([
  'happy',
  'shy',
  'angry',
  'sad',
  'surprised',
  'miss',
  'sleepy'
])

/** 中文/英文/口语情绪 → 规范情绪词（或原样返回小写自定义词）；识别不了时返回 '' */
export function normalizeEmotionQuery(raw) {
  const value = cleanString(raw, 40).toLowerCase()
  if (!value) return ''
  if (STICKER_EMOTION_CANONICAL.includes(value)) return value
  // 否定优先：不困/不生气等中性否定不反选
  if (/不困|不生气|不难过|不害羞|别生气|别难过/.test(value)) return ''
  if (/不开心|不高兴|不喜欢|不舒服|没意思|不好笑/.test(value)) return 'sad'
  if (/害羞|脸红|撒娇|不好意思|^shy$/.test(value)) return 'shy'
  if (/生气|气死|愤怒|恼火|烦死|讨厌|^angry$/.test(value)) return 'angry'
  if (/难过|伤心|失落|哭|委屈|沮丧|^sad$/.test(value)) return 'sad'
  if (/惊讶|吃惊|震惊|意外|搞怪|^surprised$/.test(value)) return 'surprised'
  if (/想念|想你|思念|等你|^miss$/.test(value)) return 'miss'
  if (/好困|犯困|困(?!难)|想睡|睡了|晚安|疲惫|^sleepy$/.test(value)) return 'sleepy'
  if (/开心|高兴|快乐|笑|哈哈|愉快|满足|得意|兴奋|卖萌|^happy$/.test(value)) return 'happy'
  return value
}

/**
 * 情绪摘要（按张数降序）。
 * 传 now（可再传渠道 state）时只统计当前真正可发的；不传时统计全部启用项（工具描述总览用）。
 */
export function summarizeEmotions(records, options = {}) {
  const at = Number.isFinite(options.now) ? Math.floor(options.now) : undefined
  const state = options.state
  const counts = new Map()
  for (const record of records) {
    if (!record || record.enabled !== true || !record.emotion) continue
    if (at !== undefined && record.cooldownUntil > at) continue
    if (at !== undefined && state) {
      const entry = stateEntry(state, record.id)
      if (entry && Number.isFinite(entry.cooldownUntil) && entry.cooldownUntil > at) continue
    }
    counts.set(record.emotion, (counts.get(record.emotion) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

function emotionSummaryText(records) {
  const parts = summarizeEmotions(records).map(([emotion, count]) => `${emotion}(${count}张)`)
  return parts.length ? parts.join('、') : '（无）'
}

function stateEntry(state, id) {
  const entries = isRecord(state) && isRecord(state.entries) ? state.entries : {}
  const entry = entries[id]
  return isRecord(entry) ? entry : null
}

/**
 * 纯选择：从 records + 渠道独立状态里挑一张可用表情。
 * 可用 = enabled 且 宿主冷却与渠道冷却都已过期；优先用得少、最近没用过的；id 作为稳定兜底排序。
 * 返回 { ok:true, record } 或 { ok:false, reason:'empty'|'all-cooling'|'no-match', detail, availableEmotions }。
 */
export function resolveStickerSelection(records, state, query, now) {
  const list = Array.isArray(records) ? records : []
  const params = isRecord(query) ? query : {}
  const at = Number.isFinite(now) ? Math.floor(now) : Date.now()
  const enabled = list.filter((record) => record && record.enabled === true)
  const availableEmotions = summarizeEmotions(list, { now: at, state })
  if (!enabled.length) {
    return {
      ok: false,
      reason: 'empty',
      detail: '表情包库为空或全部未启用',
      availableEmotions
    }
  }
  const isAvailable = (record) => {
    if (record.cooldownUntil > at) return false
    const entry = stateEntry(state, record.id)
    return !entry || (Number.isFinite(entry.cooldownUntil) ? entry.cooldownUntil : 0) <= at
  }
  const pool = enabled.filter(isAvailable)
  const rawEmotion = cleanString(params.emotion, 40)
  const requestedEmotion = rawEmotion ? normalizeEmotionQuery(rawEmotion) : ''
  const keyword = cleanString(
    params.keyword ?? params.query ?? params.tag ?? params.name ?? params.text,
    60
  ).toLowerCase()

  const matchesEmotion = (record, emotion) =>
    Boolean(emotion) &&
    (record.emotion === emotion ||
      record.name.toLowerCase().includes(emotion) ||
      record.tags.some((tag) => tag.toLowerCase().includes(emotion)))

  const matchesKeyword = (record, kw) =>
    Boolean(kw) &&
    (record.name.toLowerCase().includes(kw) ||
      record.emotion.includes(kw) ||
      record.tags.some((tag) => tag.toLowerCase().includes(kw)))

  const applyFilters = (list) => {
    let result = list
    if (requestedEmotion) {
      result = result.filter((record) => matchesEmotion(record, requestedEmotion))
    }
    if (keyword) {
      result = result.filter((record) => matchesKeyword(record, keyword))
    }
    return result
  }
  const candidates = applyFilters(pool)
  if (!candidates.length) {
    // 区分「根本没有匹配的字/情绪」与「有匹配但都在冷却」：避免工具误导模型换情绪
    const ignoredCooldown = applyFilters(enabled)
    if (!ignoredCooldown.length) {
      return {
        ok: false,
        reason: 'no-match',
        detail: requestedEmotion
          ? `没有匹配情绪「${rawEmotion}」的表情包`
          : `没有匹配「${keyword}」的表情包`,
        availableEmotions
      }
    }
    return {
      ok: false,
      reason: 'all-cooling',
      detail: '可用表情包都在 10 分钟冷却中（或正在发送）',
      availableEmotions
    }
  }
  const effectiveUse = (record) =>
    record.use + (stateEntry(state, record.id)?.use ?? 0)
  const effectiveLastSent = (record) =>
    Math.max(record.lastUsedAt, stateEntry(state, record.id)?.lastSentAt ?? 0)
  const sorted = [...candidates].sort(
    (a, b) =>
      effectiveUse(a) - effectiveUse(b) ||
      effectiveLastSent(a) - effectiveLastSent(b) ||
      a.id.localeCompare(b.id)
  )
  return { ok: true, record: sorted[0], availableEmotions }
}

/** 工具描述（每轮按当前贴纸库生成情绪清单，模型不用猜） */
export function buildToolDescription(records) {
  const summary = emotionSummaryText(records)
  return [
    '从大肥鱼本地表情包库挑一张图片，直接发送到当前 QQ 会话（私聊/群聊都发到当前会话）。',
    `当前表情库情绪与张数：${summary}。`,
    '何时调用：用户在 QQ 里明确让你「发个表情包 / 发表情 / 用某个情绪的表情回应」时调用。',
    '参数：emotion 可选（情绪词 happy/shy/angry/sad/surprised/miss/sleepy 或中文 开心/害羞/生气/难过/惊讶/想你/困，优先选上面列出的情绪）；keyword 可选（按表情名称或标签找，例如 摸鱼/吃饭）。两者都不传则按使用次数/最近使用轮换挑一张（优先用得少的）。',
    '限制：一次只发一张；同一张 10 分钟内不重复。',
    '调用成功后图片已经发出：请只用一句简短自然的话回应，不要再调用本工具发第二张，也不要输出 MEDIA: 指令；若工具返回未发送，请如实告诉用户没发出来，不要假装已发送。'
  ].join('\n')
}

/** 失败时告诉模型可换的情绪/如实说明（不含路径与内部细节） */
export function buildSelectionFailureText(result) {
  const summary = Array.isArray(result?.availableEmotions) && result.availableEmotions.length
    ? result.availableEmotions.map(([emotion, count]) => `${emotion}(${count}张)`).join('、')
    : '（无）'
  if (result?.reason === 'empty') {
    return `表情包库为空或全部未启用，没有发送图片。请如实告诉用户还没导入/启用表情包（当前可用情绪：${summary}）。`
  }
  if (result?.reason === 'all-cooling') {
    return `可用表情包都在 10 分钟冷却中，没有发送图片。请如实说明可以稍后再发（当前可用情绪：${summary}）。`
  }
  return `没有找到匹配的表情包（${result?.detail ?? '无匹配'}），没有发送图片。当前可用情绪：${summary}。可以换一个上面列出的情绪重试一次；仍失败就如实告诉用户。`
}

/**
 * QQ 目标类型：只把明确的 c2c/私聊与 group/群聊视为可发图，其它（频道/无法判定）一律拒绝。
 * 支持 qqbot:c2c:/qqbot:group:/c2c:/group:/裸 32hex/UUID，以及 reason 兜底的 sessionKey 形状。
 */
export function parseQqTargetScope(to, sessionKey) {
  let value = cleanString(to, 300).toLowerCase()
  let changed = true
  while (changed) {
    changed = false
    if (value.startsWith('qqbot:')) {
      value = value.slice('qqbot:'.length)
      changed = true
    }
    if (value.startsWith('user:')) {
      value = value.slice('user:'.length)
      changed = true
    }
  }
  if (value.startsWith('group:')) return 'group'
  if (value.startsWith('c2c:')) return 'c2c'
  if (value.startsWith('channel:')) return 'channel'
  const key = cleanString(sessionKey, 500).toLowerCase()
  // 裸 32hex/UUID 不直接当私聊：qqbot 真实目标带 qqbot:c2c:/qqbot:group: 前缀；
  // 若偶发裸目标，先用 sessionKey 判群/频道，避免把群目标误判成私聊绕过群回复门控。
  if (
    /^[0-9a-f]{32}$/.test(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  ) {
    if (key.includes(':group:')) return 'group'
    if (key.includes(':channel:') || key.includes(':guild:')) return 'channel'
    return 'c2c'
  }
  if (key.includes(':group:')) return 'group'
  if (key.includes(':channel:') || key.includes(':guild:')) return 'channel'
  if (key.includes(':direct:') || key.includes(':c2c:')) return 'c2c'
  return 'unknown'
}

/** 工具参数标准化：只留白名单字段与限长字符串（不接受路径/目标/账号等自由参数） */
export function normalizeToolQuery(params) {
  const p = isRecord(params) ? params : {}
  const pick = (...keys) => {
    for (const key of keys) {
      const value = p[key]
      if (typeof value === 'string' && value.trim()) return cleanString(value, 60)
    }
    return ''
  }
  return {
    emotion: pick('emotion'),
    keyword: pick('keyword', 'query', 'tag', 'name', 'text')
  }
}
