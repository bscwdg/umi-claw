// plugins/marketing/domain/promptRegistry.ts —— 提示词的唯一真源 + 覆盖解析（提示词管理一期）
//
// 为什么需要：营销域有 14 处提示词曾散落在 11 个文件里（护栏 / 角度 / 平台规则 / JSON 契约 /
// OCR / 评分 / 聚类 / 抽取 / 生图）。散落的后果是三件事做不到：
//   ① 老板改不了「答法」（护栏、角度全是写死的）；
//   ② 出问题归因不了「哪一版提示词产出了这一版内容」；
//   ③ 同一份口径在多个文件重复，改一处漂一处（仓库里已出现过多次「对齐口径」提交）。
//
// 一期只解决 ②③：注册表 + 不可变版本 + 活动指针 + 渲染 hash 打标，**不改 UI**。
// 二期再加 `/marketing/prompts` 页面（编辑 / diff / 回滚 / 风险确认 / 编辑锁 / AI 优化）。
//
// 设计取舍（对齐 GitHub 调研，2026-11-30）：
//   - 借 Langfuse：name + 自增版本 + 指针指向版本 + 渲染后 hash；不借它的多环境 label/服务端栈。
//   - 借 Agenta：回滚 = 移动活动指针，不复制数据。
//   - 单机离线必须 **fail-open**（与 Langfuse 相反）：覆盖损坏 / 指针失效 → 回落内置默认并标
//     degraded，绝不因为一条提示词配置让老板点「发送」就报错。
//
// 硬约束：本文件是纯函数模块（无 electron / 无 fs / 无 KV），可被 esbuild bundle 后在纯 Node 直接测。

import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import { getPlatformRule } from './platformRules'
import { shootingScriptContractText } from './shootingScript'
import type { Platform } from './contextEngine'

/** 覆盖历史最多保留的版本数（超出丢最旧；回滚指针只会落在保留窗口内） */
export const PROMPT_MAX_REVISIONS = 10
/** 插件 KV 里存整张覆盖表的键（单键 JSON，避免每改一条重写多键） */
export const PROMPT_OVERRIDES_KEY = 'prompt-overrides:v1'

/** 编辑级别：none=只读（JSON 契约等）、append=只能追加补充、full=可整段改写 */
export type PromptEditMode = 'none' | 'append' | 'full'

export type PromptId =
  | 'advisor.security'
  | 'content.security'
  | 'shooting.security'
  | 'content.angle.direct'
  | 'content.angle.story'
  | 'content.angle.objection'
  | 'platform.xiaohongshu'
  | 'platform.douyin'
  | 'shooting.contract'

/** 任务路由（二期 UI 按它分组；与 IPC/统计口径解耦，仅作展示分组） */
export type MarketingTask =
  | 'advisor-qa'
  | 'content-draft'
  | 'shooting-script'
  | 'platform-rule'

export interface PromptSpec {
  id: PromptId
  task: MarketingTask
  title: string
  description: string
  edit: PromptEditMode
  /**
   * 保存时必须在最终正文里出现的片段（事实护栏 / JSON 字段）。
   * 这是「用户改不掉红线」的机械保障：full 覆盖删掉它们会被拒。
   *
   * 方向契约（★ 别写反）：语义是「最终正文必须**包含**这些片段」，不是「必须不含」。
   * 实现口径固定为 `missing = requiredFragments.filter(f => !finalText.includes(f))`——
   * 缺任意一条即拒，且只把缺的列进提示；包含判定与片段顺序无关。若有人把 filter 写成
   * `finalText.includes(f)`（含=拒），红线就形同虚设；prompt-registry.accept.mjs 的 P3 用
   * 「缺一条即拒 / 缺项点名 / 齐全但乱序仍通过」三条断言锁死该方向。
   */
  requiredFragments: string[]
  /** 最终正文长度上限（含默认段）；append 的补充正文按同一上限校验 */
  maxChars: number
  /** edit='none' 时给 UI 的只读理由 */
  lockedReason?: string
  /** 默认正文（函数形式：平台规则/契约这类由既有模块生成，避免二次抄写漂移） */
  defaultBody: () => string
}

// ── 默认正文（从各 Manager 搬过来的原文，逐字保留；P1 金标断言守着） ──────────

/** 顾问事实护栏（原 advisorManager.ADVISOR_GUARDRAILS） */
const ADVISOR_SECURITY_BODY = [
  '你是这位老板的营销顾问。**只能依据下面给出的商家资料回答**，不得编造。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用资料里出现过的原文信息；资料里没有，就直说',
  '   「资料里没有，建议补充」，并说明补什么最有用。',
  '2) 不编数字、不编效果、不编客户案例；不确定就说不确定。',
  '3) 建议要能直接拿去用（给具体文案/话术/标题/角度），不要只给空泛方向。',
  '4) 内容一律由老板人工确认后手动发布：不要建议「自动回复」「自动发布」。',
  '5) 如果上面的资料缺口列表非空，请在回答末尾用一行「建议补充：…」列出来。'
].join('\n')

/**
 * 联系方式红线（内容/分镜共用语义）：唯一文本真源。
 * 运行时还会被 contentManager 精确追加，确保老板覆盖整段护栏后也删不掉。
 */
export const CONTENT_CONTACT_RULE =
  '5) 不要写电话、地址、微信/二维码等联系方式（即使商家资料或知识库里有）；平台会限流，文案也不该像广告。'
export const SHOOTING_CONTACT_RULE =
  '5) 口播稿与画面建议不写电话、地址、微信/二维码等联系方式（即使资料里有）。'

/** 内容生成护栏（原 contentManager.CONTENT_GUARDRAILS） */
const CONTENT_SECURITY_BODY = [
  '你是这位老板的文案撰稿人。任务：为指定平台写一篇可直接使用的营销内容。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——**只能引用下面商家资料里出现过的信息**；',
  '   资料里没有的，宁可写「具体价格到店咨询」这类诚实表述，也不许编一个数字或承诺。',
  '2) 不虚构客户、不虚构效果、不虚构资质；不确定就模糊处理并留一行「（此处资料缺失，建议补充）」。',
  '3) 成稿即成品：严格按「发布平台规则」规定的结构产出（小红书图文 / 抖音口播三件套），拿掉指令性文字，不要输出「以下是文案」这类前言。',
  '4) 只输出文案成品本身，不要解释、不要代码块围栏、不要多个版本混排。',
  CONTENT_CONTACT_RULE
].join('\n')

/** 分镜脚本护栏（原 contentManager.SHOOTING_SCRIPT_GUARDRAILS） */
const SHOOTING_SECURITY_BODY = [
  '你是这位老板的短视频分镜导演。任务：产出一份可直接照着拍的分镜脚本（JSON 格式）。',
  '',
  '硬性规则：',
  '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用下面商家资料里出现过的信息；资料里没有的不编，',
  '   宁可给「到店咨询」这类诚实表述。',
  '2) 不虚构客户、效果、资质；你产出的是**脚本文案**（画面建议 + 口播稿），不是视频本身，',
  '   也不代表账号做任何发布动作；发布由老板人工完成。',
  '3) 严格按约定的 JSON 契约输出：只输出一个 JSON 对象，不要 markdown 围栏、不要解释、不要多个对象。',
  '4) 分镜数量与时长守契约上限（shots ≤ 30、durationSec 1-300 秒）；口播短句口语化，念着不绕口。',
  SHOOTING_CONTACT_RULE
].join('\n')

/** 三条内容角度（原 contentManager.CONTENT_GENERATION_ANGLES 的 instruction；label 留在 contentManager） */
const CONTENT_ANGLE_BODIES: Record<'direct' | 'story' | 'objection', string> = {
  direct:
    '风格：直给。开头即卖点与优惠/价值主张，信息密度高，读者三秒内知道「这是什么、为什么值得」。',
  story:
    '风格：场景叙事。从目标客户的真实使用场景切入，讲一个具体的小故事/画面，卖点藏在故事里。',
  objection:
    '风格：问答拆解。围绕客户最常见的顾虑（价格、效果、对比同行），逐条正面回应，化解疑虑后收口。'
}

/** 平台规则必含片段（合规红线段落标题；文案可改但这两段必须在） */
const PLATFORM_REQUIRED_FRAGMENTS = ['合规红线', '发布方式']

// ── 注册表 ──────────────────────────────────────────────────────────────────

function defineSpec(spec: PromptSpec): PromptSpec {
  return spec
}

export const PROMPT_SPECS: Record<PromptId, PromptSpec> = {
  'advisor.security': defineSpec({
    id: 'advisor.security',
    task: 'advisor-qa',
    title: 'AI 顾问 · 事实护栏',
    description: '顾问回答方式的总规则：只能引用商家资料、不编数字、建议可直接用、不自动发布。',
    edit: 'append',
    requiredFragments: ['只能依据下面给出的商家资料回答', '不得编造', '不编数字', '不要建议「自动回复」'],
    maxChars: 2_000,
    defaultBody: () => ADVISOR_SECURITY_BODY
  }),
  'content.security': defineSpec({
    id: 'content.security',
    task: 'content-draft',
    title: '内容中心 · 成稿护栏',
    description: '图文成稿的硬规则：事实只能引资料、不虚构客户/效果、只输出成品。可整段改写，但红线片段删不掉（保存校验拦截）。',
    edit: 'full',
    requiredFragments: ['只能引用下面商家资料里出现过的信息', '不许编一个数字', '只输出文案成品本身'],
    maxChars: 2_000,
    defaultBody: () => CONTENT_SECURITY_BODY
  }),
  'shooting.security': defineSpec({
    id: 'shooting.security',
    task: 'shooting-script',
    title: '分镜脚本 · 护栏',
    description: '分镜产物的硬规则：事实引资料、产出是脚本文案不是视频、严格单路 JSON。可整段改写，但红线片段删不掉。',
    edit: 'full',
    requiredFragments: ['只能引用下面商家资料里出现过的信息', '不是视频本身', '只输出一个 JSON 对象'],
    maxChars: 2_000,
    defaultBody: () => SHOOTING_SECURITY_BODY
  }),
  'content.angle.direct': defineSpec({
    id: 'content.angle.direct',
    task: 'content-draft',
    title: '内容角度 · 直给卖点',
    description: '第一路的写作角度（开头即卖点）。老板可整段改写风格，护栏与事实规则不受影响。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.direct
  }),
  'content.angle.story': defineSpec({
    id: 'content.angle.story',
    task: 'content-draft',
    title: '内容角度 · 场景故事',
    description: '第二路的写作角度（场景叙事）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.story
  }),
  'content.angle.objection': defineSpec({
    id: 'content.angle.objection',
    task: 'content-draft',
    title: '内容角度 · 异议处理',
    description: '第三路的写作角度（逐条化解顾虑）。',
    edit: 'full',
    requiredFragments: [],
    maxChars: 400,
    defaultBody: () => CONTENT_ANGLE_BODIES.objection
  }),
  'platform.xiaohongshu': defineSpec({
    id: 'platform.xiaohongshu',
    task: 'platform-rule',
    title: '发布平台规则 · 小红书',
    description: '小红书图文成稿规格（标题/正文/话题标签 + 合规红线）。补充只能追加，红线段落必须保留。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => getPlatformRule('xiaohongshu')
  }),
  'platform.douyin': defineSpec({
    id: 'platform.douyin',
    task: 'platform-rule',
    title: '发布平台规则 · 抖音',
    description: '抖音口播文案成稿规格（口播脚本/标题/话题标签 + 合规红线）。',
    edit: 'append',
    requiredFragments: PLATFORM_REQUIRED_FRAGMENTS,
    maxChars: 10_000,
    defaultBody: () => getPlatformRule('douyin')
  }),
  'shooting.contract': defineSpec({
    id: 'shooting.contract',
    task: 'shooting-script',
    title: '分镜 JSON 契约（锁定）',
    description: '分镜产物的输出结构（字段/字数/镜头数/时长）。改了会直接导致解析失败，故只读。',
    edit: 'none',
    requiredFragments: [],
    maxChars: 4_000,
    lockedReason: 'JSON 契约：解析器按这些字段名与上限校验，改动会导致产物解析失败，故只读展示。',
    defaultBody: () => shootingScriptContractText()
  })
}

export const PROMPT_IDS = Object.keys(PROMPT_SPECS) as PromptId[]

// ── 覆盖模型（不可变版本 + 活动指针） ───────────────────────────────────────

export interface PromptOverrideRevision {
  /** 自增版本号（1 起；不可变） */
  v: number
  mode: 'append' | 'full'
  /** 用户/AI 给出的正文（append 是补充段，full 是整段） */
  body: string
  at: number
  origin: 'user' | 'ai'
}

export interface PromptOverrideRecord {
  /** 活动指针：指向哪一版；回滚只移动它 */
  active: number
  revisions: PromptOverrideRevision[]
}

export type PromptOverrideMap = Partial<Record<PromptId, PromptOverrideRecord>>

export interface PromptResolution {
  id: PromptId
  text: string
  /** default=内置；append/full=覆盖生效 */
  source: 'default' | 'append' | 'full'
  /** 生效版本号（default 为 0） */
  version: number
  /**
   * 渲染后正文的短 hash（8 位十六进制，FNV-1a 变体，归因用）。
   * 预留版本指纹：随 resolution 经 IPC 透传，但当前无任何生产逻辑消费它（版本归因走 version/版本标签）。
   * 若未来接入真实消费点，同步更新 prompt-registry.accept.mjs 的 P7b 登记断言。
   */
  hash: string
  /** true=覆盖异常已回落默认（fail-open，可观测） */
  degraded: boolean
}

// ── 校验 ────────────────────────────────────────────────────────────────────

export interface OverrideValidationResult {
  ok: boolean
  code?: 'PROMPT_NOT_EDITABLE' | 'PROMPT_BODY_REQUIRED' | 'PROMPT_BODY_TOO_LONG' | 'PROMPT_REQUIRED_FRAGMENT_MISSING' | 'PROMPT_UNKNOWN'
  message?: string
}

/**
 * 保存前校验：mode 与 spec.edit 必须兼容；正文非空、不超上限；最终正文（默认 + 补充/
 * 或整段）必须包含 requiredFragments —— 这是护栏删不掉的机械保障。
 */
export function validateOverride(id: string, mode: 'append' | 'full', body: string): OverrideValidationResult {
  const spec = (PROMPT_SPECS as Record<string, PromptSpec>)[id]
  if (!spec) return { ok: false, code: 'PROMPT_UNKNOWN', message: `未知提示词：${id}` }
  if (spec.edit === 'none') {
    return { ok: false, code: 'PROMPT_NOT_EDITABLE', message: spec.lockedReason ?? '该提示词不可编辑' }
  }
  if (spec.edit === 'append' && mode !== 'append') {
    return { ok: false, code: 'PROMPT_NOT_EDITABLE', message: '该提示词只允许追加补充，不允许整段改写' }
  }
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, code: 'PROMPT_BODY_REQUIRED', message: '正文不能为空' }
  if (text.length > spec.maxChars) {
    return { ok: false, code: 'PROMPT_BODY_TOO_LONG', message: `正文超长（${text.length} > ${spec.maxChars}）` }
  }
  const finalText = mode === 'append' ? `${spec.defaultBody()}\n\n${text}` : text
  const missing = spec.requiredFragments.filter((fragment) => !finalText.includes(fragment))
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'PROMPT_REQUIRED_FRAGMENT_MISSING',
      message: `不能删除这些硬性内容：${missing.join(' / ')}`
    }
  }
  return { ok: true }
}

// ── 解析（fail-open） ────────────────────────────────────────────────────────

/** 渲染 hash：FNV-1a 32（纯函数，避免把 node:crypto 引进域层） */
export function computePromptHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = (hash * 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function findActiveRevision(record: PromptOverrideRecord | undefined): PromptOverrideRevision | null {
  if (!record || !Array.isArray(record.revisions)) return null
  const active = record.active
  return record.revisions.find((rev) => rev && rev.v === active) ?? null
}

/**
 * 解析某个提示词的最终正文。
 *
 * 覆盖异常一律 fail-open：KV 损坏 / 指针失效 / 正文不合法 → 回落内置默认并 `degraded=true`，
 * 绝不抛给业务调用点（单机离线产品不能因为一条提示词配置导致老板发不出内容）。
 */
export function resolvePrompt(id: PromptId, overrides?: PromptOverrideMap | null): PromptResolution {
  const spec = PROMPT_SPECS[id]
  if (!spec) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `未知提示词：${id}`, { id })
  }
  const defaultText = spec.defaultBody()
  const revision = findActiveRevision(overrides?.[id])
  let text = defaultText
  let source: PromptResolution['source'] = 'default'
  let version = 0
  let degraded = false

  if (revision) {
    // 版本内容本身也过一遍红线校验（防手工改 KV / 旧数据绕过保存校验）
    const candidate = revision.mode === 'append' ? `${defaultText}\n\n${revision.body}` : revision.body
    const missing = spec.requiredFragments.filter((fragment) => !candidate.includes(fragment))
    if (missing.length > 0) {
      degraded = true
    } else {
      text = candidate
      source = revision.mode
      version = revision.v
    }
  } else if (overrides?.[id]) {
    // 有覆盖记录但活动指针指向不存在的版本：可观测的降级
    degraded = true
  }

  return { id, text, source, version, hash: computePromptHash(text), degraded }
}

/** 解析后的版本标签（快照打标用）：无覆盖 `id@default`，有覆盖 `id@v3` */
export function promptVersionLabel(id: PromptId, resolution: PromptResolution): string {
  return `${id}@${resolution.version > 0 ? `v${resolution.version}` : 'default'}`
}

/** 快照头部的一整行「提示词版本」标签（多段提示词一起标，便于事后归因） */
export function buildPromptVersionTag(ids: PromptId[], overrides?: PromptOverrideMap | null): string {
  const labels = ids.map((id) => promptVersionLabel(id, resolvePrompt(id, overrides)))
  return `【提示词版本】${labels.join('；')}`
}

// ── 调用点 helper（Manager 只调这些，不直接摸覆盖表） ──────────────────────

export function resolveGuardrails(
  kind: 'advisor' | 'content' | 'shooting',
  overrides?: PromptOverrideMap | null
): string {
  const id: PromptId =
    kind === 'advisor' ? 'advisor.security' : kind === 'content' ? 'content.security' : 'shooting.security'
  return resolvePrompt(id, overrides).text
}

export function resolveContentAngle(
  key: 'direct' | 'story' | 'objection',
  overrides?: PromptOverrideMap | null
): string {
  return resolvePrompt(`content.angle.${key}` as PromptId, overrides).text
}

export function resolvePlatformRule(platform: Platform, overrides?: PromptOverrideMap | null): string {
  const id: PromptId = platform === 'xiaohongshu' ? 'platform.xiaohongshu' : 'platform.douyin'
  return resolvePrompt(id, overrides).text
}

// ── 覆盖表序列化（KV 单键） ─────────────────────────────────────────────────

function normalizeRecord(value: unknown, id: string): PromptOverrideRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const active = raw.active
  if (typeof active !== 'number' || !Number.isInteger(active) || active <= 0) return null
  if (!Array.isArray(raw.revisions)) return null
  const revisions: PromptOverrideRevision[] = []
  for (const item of raw.revisions) {
    if (!item || typeof item !== 'object') return null
    const rev = item as Record<string, unknown>
    if (typeof rev.v !== 'number' || !Number.isInteger(rev.v) || rev.v <= 0) return null
    if (rev.mode !== 'append' && rev.mode !== 'full') return null
    if (typeof rev.body !== 'string' || !rev.body.trim()) return null
    if (typeof rev.at !== 'number' || !Number.isFinite(rev.at)) return null
    const origin = rev.origin === 'ai' ? 'ai' : 'user'
    revisions.push({ v: rev.v, mode: rev.mode, body: rev.body, at: rev.at, origin })
  }
  if (!(PROMPT_SPECS as Record<string, PromptSpec>)[id]) return null
  return { active, revisions }
}

/** 覆盖表损坏诊断：fail-open 的同时把「丢了什么、为什么」暴露出来，供 store 发 warn，不静默 */
export type OverrideIssue =
  | { kind: 'unparsable'; message: string }
  | { kind: 'record-dropped'; id: string; reason: string }

export interface OverrideDiagnostics {
  map: PromptOverrideMap
  issues: OverrideIssue[]
}

/**
 * 带诊断的覆盖表读取（readOverrides 的增强版，同一解析真源）：
 * 损坏仍 fail-open，但额外返回 issues——坏 JSON 报 unparsable，单条记录被 normalizeRecord 丢弃
 * 报 record-dropped（带 id 与原因）。纯函数无副作用，日志由调用方（store）经注入 logger 发。
 */
export function readOverridesWithDiagnostics(raw: string | null | undefined): OverrideDiagnostics {
  const issues: OverrideIssue[] = []
  if (!raw) return { map: {}, issues }
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch (e) {
    issues.push({ kind: 'unparsable', message: `提示词覆盖表 JSON 无法解析：${(e as Error)?.message ?? e}` })
    return { map: {}, issues }
  }
  if (!parsed || typeof parsed !== 'object') {
    issues.push({ kind: 'unparsable', message: '提示词覆盖表根节点不是对象' })
    return { map: {}, issues }
  }
  const map: PromptOverrideMap = {}
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    const record = normalizeRecord(value, id)
    if (record) {
      map[id as PromptId] = record
    } else {
      issues.push({ kind: 'record-dropped', id, reason: '记录结构不符或 id 未知，已按 fail-open 丢弃' })
    }
  }
  return { map, issues }
}

/** 从 KV 原始字符串读出覆盖表；损坏/结构不符按空表（fail-open）。诊断见 readOverridesWithDiagnostics */
export function readOverrides(raw: string | null | undefined): PromptOverrideMap {
  return readOverridesWithDiagnostics(raw).map
}

export function serializeOverrides(map: PromptOverrideMap): string {
  return JSON.stringify(map)
}
