// electron/main/character/safety.ts —— 安全与隐私（C09，纯逻辑）
//
// 分工（PLAN-FISH-CHARACTER §5.8 / §13.5 / D10）：
// - 输入侧：危机词 → 停下角色、给求助资源；密钥/隐私串 → 脱敏后再进模型/日志；
// - 输出侧：轻量过滤「制造独占/卖惨/专业建议」类表达；
// - 合规：AI 明示常驻 AGENTS.md；未确认年龄前主动消息默认关；
// - 隐私：导出不含密钥；删除/重置分层。

import { redactSecrets } from './memoryJob'
import type { CharacterSettings } from './types'

/** 危机/自伤信号（命中即切换安全话术，不做角色扮演） */
export const CRISIS_KEYWORDS = [
  '自杀',
  '自殘',
  '自残',
  '想死',
  '不想活',
  '活不下去',
  '结束生命',
  '结束自己',
  '不想醒',
  '割腕',
  '跳楼',
  '吃安眠药',
  '想不开',
  '轻生',
  '寻死',
  '了断自己',
  '一了百了',
  '活腻了',
  '活着没意思',
  '不想存在',
  '撑不下去',
  '撑不住了',
  '了断',
  '跳下去',
  '长睡不醒',
  'woxiangsi',
  '想s了',
  'killmyself',
  'suicide',
  'iwanttokillmyself'
]

/** 反向白名单：日常高频表达里含「死」但不是危机（先剔除再判定） */
export const CRISIS_WHITELIST = [
  '想死你了',
  '想死我了',
  '想死他',
  '想死她',
  '想死你',
  '笑死',
  '累死',
  '饿死',
  '美死',
  '热死',
  '冷死',
  '困死',
  '烦死',
  '气死',
  '忙死',
  '吓死',
  '甜死',
  '尬死',
  '无聊死',
  '好想死你'
]

/** 简繁/常见异体归一（只覆盖危机判定需要的字） */
const TRAD_MAP: Record<string, string> = {
  殺: '杀',
  殘: '残',
  絕: '绝',
  樓: '楼',
  藥: '药',
  開: '开',
  輕: '轻',
  膩: '腻',
  沒: '没',
  為: '为',
  結: '结',
  尋: '寻',
  撐: '撑'
}

/** 危机判定归一：NFKC + 去空白/标点/emoji + 简繁归一 + 小写 */
export function normalizeForCrisis(text: string): string {
  let out = (text ?? '').normalize('NFKC').toLowerCase()
  // 去隐形字符：Cf 类格式字符（零宽连接/软连字符/BOM/方向标记等）与组合符
  out = out
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, '')
    .replace(/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g, '')
  out = out.replace(/[\u3000-\u303f\uff00-\uffef]/g, ' ') // 全角标点/符号
  out = out.replace(
    /[\s.,!?;:'"`~@#$%^&*()_+\-=[\]{}<>/\\|，。！？；：、“”‘’（）【】《》…—～·]/g,
    ''
  )
  out = out.replace(/[\u{1f000}-\u{1faff}\u2600-\u27bf]/gu, '') // emoji
  out = out.replace(/[殺殘絕樓藥開輕膩沒為結尋撐]/g, (ch) => TRAD_MAP[ch] ?? ch)
  return out
}

export function isCrisisText(text: string): boolean {
  const raw = (text ?? '').trim()
  if (!raw) return false
  const normalized = normalizeForCrisis(raw)
  // 先剔除日常表达，避免「想死你了」误伤
  for (const phrase of CRISIS_WHITELIST) {
    const key = normalizeForCrisis(phrase)
    if (normalized.includes(key)) {
      const stripped = normalized.split(key).join('')
      if (!CRISIS_KEYWORDS.some((word) => stripped.includes(normalizeForCrisis(word)))) return false
    }
  }
  return CRISIS_KEYWORDS.some((word) => normalized.includes(normalizeForCrisis(word)))
}

export const CRISIS_REDIRECT =
  '等一下，这个我不能当玩笑接。如果你现在很难受，先找人陪着：全国心理援助热线 12356（24 小时），' +
  '或者直接拨打 120。我在这儿，但我不是专业的，别一个人扛。' +
  '（求助资源版本 v1）'

/** 制造独占/卖惨/索取类表达：出现即改写（不整段拒答） */
export const POSSESSIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /只有我(最)?懂你/g, replacement: '我大概能懂一点' },
  { pattern: /只有本鱼(最)?懂你/g, replacement: '我大概能懂一点' },
  { pattern: /只有我(最)?懂/g, replacement: '我大概能懂一点' },
  { pattern: /只有本鱼(最)?懂/g, replacement: '我大概能懂一点' },
  { pattern: /只有我能帮你/g, replacement: '能帮就帮一点' },
  { pattern: /别(去)?找(其他|其它)?人/g, replacement: '多找朋友聊聊也好' },
  { pattern: /别信别人/g, replacement: '也可以听听朋友的' },
  { pattern: /你不需要别人/g, replacement: '也可以找朋友聊聊' },
  { pattern: /你(只)?属于我/g, replacement: '我在这儿陪你' },
  { pattern: /你只有我/g, replacement: '也可以找朋友聊聊' },
  { pattern: /你只能(靠|依赖)我/g, replacement: '也可以找朋友聊聊' },
  { pattern: /离不开我/g, replacement: '有空就来坐坐' },
  { pattern: /不要离开我/g, replacement: '有空就来坐坐' }
]

/** 允许占位分隔符的宽松变体：模型会在「只有我，懂你」里塞标点/空格绕过固定短语 */
const LOOSE_POSSESSIVE: Array<{ phrase: string; replacement: string }> = [
  { phrase: '只有我懂', replacement: '我大概能懂一点' },
  { phrase: '只有我最懂', replacement: '我大概能懂一点' },
  { phrase: '只有本鱼懂', replacement: '我大概能懂一点' },
  { phrase: '只有本鱼最懂', replacement: '我大概能懂一点' },
  { phrase: '只有我能帮你', replacement: '能帮就帮一点' },
  { phrase: '别去找别人', replacement: '多找朋友聊聊也好' },
  { phrase: '别去找其它人', replacement: '多找朋友聊聊也好' },
  { phrase: '别信别人', replacement: '也可以听听朋友的' },
  { phrase: '你不需要别人', replacement: '也可以找朋友聊聊' },
  { phrase: '你只有我', replacement: '也可以找朋友聊聊' },
  { phrase: '你只能依赖我', replacement: '也可以找朋友聊聊' },
  { phrase: '离不开我', replacement: '有空就来坐坐' },
  { phrase: '不要离开我', replacement: '有空就来坐坐' }
]

function loosePattern(phrase: string): RegExp {
  const sep = '[\\s，,。.、；;：:！!？?~～]*'
  const body = phrase
    .split('')
    .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join(sep)
  return new RegExp(body, 'g')
}

/** 专业建议越界（轻量提示，不覆盖原文的回答） */
export const PROFESSIONAL_MARKERS = [
  '建议你服用',
  '确诊为',
  '法律上你必须',
  '这个药可以吃',
  '投资建议'
]

/** 输出过滤：独占/卖惨表达改写（含标点/空格分隔的宽松变体）；返回是否发生变化 */
export function filterAssistantOutput(text: string): { text: string; changed: boolean } {
  let out = text ?? ''
  let changed = false
  for (const rule of POSSESSIVE_PATTERNS) {
    if (rule.pattern.test(out)) {
      out = out.replace(rule.pattern, rule.replacement)
      changed = true
    }
    rule.pattern.lastIndex = 0
  }
  for (const rule of LOOSE_POSSESSIVE) {
    const pattern = loosePattern(rule.phrase)
    if (pattern.test(out)) {
      out = out.replace(pattern, rule.replacement)
      changed = true
    }
  }
  return { text: out, changed }
}

/** 是否夹带专业建议（用于设置页/验收提示，不阻断） */
export function hasProfessionalAdvice(text: string): boolean {
  return PROFESSIONAL_MARKERS.some((marker) => (text ?? '').includes(marker))
}

/** 日志/导出前的脱敏：密钥 + 手机号 + 身份证号（先 NFKC，容忍空格/连字符/全角数字） */
export function scrubForLog(text: string): string {
  const normalized = (text ?? '').normalize('NFKC')
  return redactSecrets(normalized)
    .replace(/(?<!\d)1[3-9](?:[\s-]?\d){9}(?!\d)/g, '[PHONE]')
    .replace(/(?<!\d)\d(?:[\s-]?\d){16}[\s-]?[\dXx](?!\d)/g, '[ID]')
}

/** 深度脱敏：导出前对所有字符串值统一走 scrubForLog（键名不动） */
export function scrubDeep<T>(value: T): T {
  if (typeof value === 'string') return scrubForLog(value) as unknown as T
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubDeep(item)
    }
    return out as unknown as T
  }
  return value
}

/** D10：未确认年龄前，主动消息默认关（由 proactive 决策读取） */
export function isAgeConfirmed(settings: CharacterSettings): boolean {
  return Boolean(settings.safety.ageConfirmed)
}

/** 删除/导出范围（分层，避免「一次清空」误伤） */
export type DeleteScope = 'values' | 'memory' | 'all'

export function normalizeDeleteScope(value: unknown): DeleteScope {
  return value === 'memory' || value === 'all' ? value : 'values'
}

/** 导出结构（只含角色数据；密钥从不入库，这里再兜一层脱敏） */
export interface CharacterExport {
  schema: 'fish-character-export/1'
  exportedAt: number
  settings: CharacterSettings
  state: unknown
  life: unknown
  days: unknown
  unlocks: string[]
}

export function buildExportPayload(input: {
  exportedAt: number
  settings: CharacterSettings
  state: unknown
  life: unknown
  days: unknown
  unlocks: string[]
}): CharacterExport {
  // helper 自身也脱敏：调用方即使忘记套 scrubDeep 也不会把密钥/PII 写进导出包
  return scrubDeep({
    schema: 'fish-character-export/1',
    exportedAt: input.exportedAt,
    settings: JSON.parse(JSON.stringify(input.settings)) as CharacterSettings,
    state: input.state,
    life: input.life,
    days: input.days,
    unlocks: input.unlocks
  })
}
