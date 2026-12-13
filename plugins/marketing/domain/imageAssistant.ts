// plugins/marketing/domain/imageAssistant.ts —— AI 配图助手：参考图学风格 + 按文案出方案
//
// 为什么放 domain：两件事都是「模型调用 + 结构化校验」，必须能在纯 Node 里用假 gateway 验收，
// 不能塞进 IPC/UI。模型输出一律按「可能带围栏/解释文字」处理（复用 jsonExtract 的平衡扫描），
// 解析失败显式报错（不静默返回空风格/空方案）。
//
// 依赖边界：gateway 通过构造参数注入（只依赖 4 个方法的窄接口），不 import electron。

import { randomUUID } from 'node:crypto'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import { extractJsonArray, extractJsonObject } from './jsonExtract'
import {
  imageDataPart,
  textPart,
  type GatewayChatMessage,
  type GatewayStreamResult
} from '@umi/plugin-sdk/official-gateway'

/** 窄接口：只取 chat（非流式）；测试用假实现注入 */
export interface ImageAssistantGateway {
  chat(input: {
    projectId?: string
    conversationKey?: string
    messages: GatewayChatMessage[]
    temperature?: number
    signal?: AbortSignal
    idleTimeoutMs?: number
    totalTimeoutMs?: number
  }): Promise<GatewayStreamResult>
}

export interface ImageAssistantOptions {
  gateway: ImageAssistantGateway | null
  logger?: (message: string) => void
}

/** 从参考图学到的风格（保存到本地风格库的结构；id 由学习时生成） */
export interface LearnedImageStyle {
  id: string
  name: string
  tagline: string
  prompt: string
  bestFor: string[]
  source: 'reference'
  palette: string
  fonts: string
  composition: string
  decoration: string
  mood: string
  createdAt: number
}

/** 方案建议（未组装提示词；由渲染端用 imagePlan.composePagePrompt 组装） */
export interface ImagePlanSuggestion {
  styleId: string
  reason: string
  pages: Array<{ role: string; title: string; points: string[]; visual: string }>
}

/** P2：生成后质检评分（0–100；advisory，不阻塞结果展示） */
export interface ImageQualityItem {
  index: number
  score: number
  textAccuracy: number
  composition: number
  appeal: number
  issues: string[]
}

export interface EvaluateImagesInput {
  projectId: string
  /** 生成图 data URL（最多 4 张） */
  images: string[]
  /** 本次提示词/文案摘要，用于判断文字准确性与相关性 */
  brief?: string | null
  signal?: AbortSignal
}

export interface SuggestPlanInput {
  projectId: string
  topic?: string | null
  title?: string | null
  content?: string | null
  count: number
  /** 可用风格（渲染端传，避免 domain 反向依赖 UI 风格库） */
  styles: Array<{ id: string; name: string; tagline: string }>
  /** 可用用途 id（与 ui/imagePlan 的 IMAGE_ROLES 同源） */
  roles: Array<{ id: string; name: string; hint: string }>
}

const STYLE_MAX_IMAGES = 5
const STYLE_PROMPT_MIN = 30
const STYLE_PROMPT_MAX = 800
const PLAN_MAX = 3

function clipText(value: unknown, max: number): string {
  const chars = Array.from(String(value ?? '').trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function requireProjectId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少或非法的 projectId', { field: 'projectId' })
  }
  return id
}

function validateImageDataUrls(images: unknown): string[] {
  if (!Array.isArray(images) || !images.length) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '至少上传 1 张参考图', { field: 'images' })
  }
  if (images.length > STYLE_MAX_IMAGES) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参考图最多 ${STYLE_MAX_IMAGES} 张`, { field: 'images' })
  }
  return images.map((item, index) => {
    const value = typeof item === 'string' ? item.trim() : ''
    if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,/.test(value)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参考图必须是 png/jpeg/webp 图片', {
        field: 'images',
        index
      })
    }
    // 8MB 原图 base64 后约 10.7MB 字符；超过直接拒，避免把巨串塞进 IPC/网关消息
    if (value.length > 11 * 1024 * 1024) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参考图太大（单张 ≤8MB）', {
        field: 'images',
        index
      })
    }
    return value
  })
}

/** 从模型输出里解析风格 JSON；任何字段不合作都显式报错（不造空风格） */
export function parseLearnedStyle(raw: string, now = Date.now()): LearnedImageStyle {
  const block = extractJsonObject(raw)
  if (!block) {
    throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '模型没有返回可解析的风格 JSON', {
      reason: 'style-json-missing'
    })
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(block) as Record<string, unknown>
  } catch {
    throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '模型返回的风格 JSON 不合法', {
      reason: 'style-json-invalid'
    })
  }
  const name = clipText(parsed.name, 20)
  const tagline = clipText(parsed.tagline, 40)
  const prompt = clipText(parsed.prompt, STYLE_PROMPT_MAX)
  if (!name) throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '风格缺少 name', { reason: 'style-field-missing', field: 'name' })
  if (!tagline) {
    throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '风格缺少 tagline', { reason: 'style-field-missing', field: 'tagline' })
  }
  if (Array.from(prompt).length < STYLE_PROMPT_MIN) {
    throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '风格的 prompt 太短，无法复用', {
      reason: 'style-prompt-too-short',
      field: 'prompt'
    })
  }
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return {
    id: `custom-${slug || 'style'}-${now.toString(36)}`,
    name,
    tagline,
    prompt,
    bestFor: ['cover', 'content', 'detail'],
    source: 'reference',
    palette: clipText(parsed.palette, 200),
    fonts: clipText(parsed.fonts, 120),
    composition: clipText(parsed.composition, 200),
    decoration: clipText(parsed.decoration, 120),
    mood: clipText(parsed.mood, 80),
    createdAt: now
  }
}

/** 解析方案建议数组：风格/用途白名单校验 + 字段裁剪；不合格返回空数组由调用方回落 */
export function parsePlanSuggestions(
  raw: string,
  input: Pick<SuggestPlanInput, 'count' | 'styles' | 'roles'>
): ImagePlanSuggestion[] {
  const block = extractJsonArray(raw)
  if (!block) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(block)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const styleIds = new Set(input.styles.map((style) => style.id))
  const roleIds = new Set(input.roles.map((role) => role.id))
  const count = Math.max(1, Math.min(4, Math.floor(Number(input.count) || 1)))
  const fallbackStyle = input.styles[0]?.id ?? ''
  // 用途回落必须来自调用方白名单（不能硬编码，否则绕过传入的 roles 约束）
  const fallbackRoles = input.roles.slice(0, count).map((role) => role.id)
  if (!fallbackRoles.length) fallbackRoles.push('cover')
  const out: ImagePlanSuggestion[] = []
  for (const item of parsed.slice(0, PLAN_MAX)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const styleId = styleIds.has(String(rec.styleId ?? '')) ? String(rec.styleId) : fallbackStyle
    if (!styleId) continue
    const rawPages = Array.isArray(rec.pages) ? rec.pages : []
    const pages: ImagePlanSuggestion['pages'] = []
    for (let i = 0; i < count; i += 1) {
      const pageRec = (rawPages[i] ?? {}) as Record<string, unknown>
      const role = roleIds.has(String(pageRec.role ?? '')) ? String(pageRec.role) : fallbackRoles[i] ?? 'content'
      const points = Array.isArray(pageRec.points)
        ? pageRec.points.map((point) => clipText(point, 20)).filter(Boolean).slice(0, 5)
        : []
      pages.push({
        role,
        title: clipText(pageRec.title, 20),
        points,
        visual: clipText(pageRec.visual, 160)
      })
    }
    const reason = clipText(rec.reason, 60) || '按文案内容推荐'
    out.push({ styleId, reason, pages })
  }
  return out
}

/** 参考图学风格：多模态消息（图片只走 data URI，与网关策略一致） */
export function buildStyleLearnMessages(images: string[]): GatewayChatMessage[] {
  return [
    {
      role: 'system',
      content:
        '你是封面/配图的视觉分析师。用户会给你 1–5 张参考图，请提取可复用的视觉风格。' +
        '只输出一个 JSON 对象，不要解释、不要 markdown 围栏。字段：' +
        '{"name":"风格名(≤20字)","tagline":"一句话说明(≤40字)","prompt":"可直接放进生图提示词的视觉语言(40–800字，写颜色/光线/构图/字体质感/装饰/氛围，不要写具体文案)","palette":"配色","fonts":"字体感","composition":"构图","decoration":"装饰元素","mood":"氛围关键词"}。' +
        '不要输出参考图里的人名、品牌名或原文案；不要编造参考图里没有的元素。'
    },
    {
      role: 'user',
      content: [
        textPart('请分析这些参考图的共同视觉风格，按上面的 JSON 结构输出。'),
        ...images.map((image) => imageDataPart(image))
      ]
    }
  ]
}

/** 按文案出方案：纯文本请求（风格/用途目录由渲染端传入，避免 domain 反向依赖 UI） */
export function buildPlanSuggestMessages(input: SuggestPlanInput): GatewayChatMessage[] {
  const count = Math.max(1, Math.min(4, Math.floor(Number(input.count) || 1)))
  const styles = input.styles
    .map((style) => `${style.id}｜${style.name}｜${style.tagline}`)
    .join('\n')
  const roles = input.roles.map((role) => `${role.id}｜${role.name}｜${role.hint}`).join('\n')
  const content = clipText(input.content, 1200)
  return [
    {
      role: 'system',
      content:
        '你是图文视觉策划。根据用户提供的主题/标题与补充信息，从给定的风格与用途里选配，输出 2–3 套方案。' +
        '只输出 JSON 数组，不要解释、不要 markdown 围栏。每套格式：' +
        '{"styleId":"必须是给定风格 id","reason":"推荐理由(≤60字)","pages":[{"role":"必须是给定用途 id","title":"该页主标题(≤7字，可空)","points":["要点/副标题，最多5条，每条≤20字"],"visual":"画面描述：主体/场景/光线/构图(≤160字)"}]}。' +
        '约束：pages 数量必须等于用户要求的张数；第 1 页通常 cover；不要编造用户没有提供的信息；不要写具体品牌 logo 或促销标签。'
    },
    {
      role: 'user',
      content:
        `文案主题：${clipText(input.topic, 200) || '（未提供）'}\n` +
        `标题：${clipText(input.title, 200) || '（未提供）'}\n` +
        `正文：${content || '（未提供）'}\n` +
        `张数：${count}\n\n可用风格（id｜名称｜说明）：\n${styles}\n\n可用用途（id｜名称｜说明）：\n${roles}`
    }
  ]
}

export interface ImageAssistantService {
  learnStyle(input: { projectId: string; images: string[]; signal?: AbortSignal }): Promise<LearnedImageStyle>
  suggestPlans(input: SuggestPlanInput & { signal?: AbortSignal }): Promise<ImagePlanSuggestion[]>
  evaluateQuality(input: EvaluateImagesInput): Promise<ImageQualityItem[]>
}

export function createImageAssistant(options: ImageAssistantOptions): ImageAssistantService {
  return {
    learnStyle: (input) => learnImageStyle(options, input),
    suggestPlans: (input) => suggestImagePlans(options, input),
    evaluateQuality: (input) => evaluateImages(options, input)
  }
}

/** 参考图学风格：调网关 → 解析校验 */
export async function learnImageStyle(
  options: ImageAssistantOptions,
  input: { projectId: string; images: string[]; signal?: AbortSignal }
): Promise<LearnedImageStyle> {
  const projectId = requireProjectId(input?.projectId)
  const images = validateImageDataUrls(input?.images)
  const gateway = options.gateway
  if (!gateway) {
    throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法从参考图学风格', {
      reason: 'image-assistant-no-gateway'
    })
  }
  const result = await gateway.chat({
    projectId,
    // 对抗审查 F17：每次请求独立会话键，避免同一 project 的多次学风格/不同内容在网关侧
    // 共享 sticky 记忆，把 A 的图片/文案带进 B 的上下文。
    conversationKey: `image-style-learn-${randomUUID()}`,
    messages: buildStyleLearnMessages(images),
    temperature: 0.3,
    ...(input.signal ? { signal: input.signal } : {})
  })
  if (result?.aborted) {
    throw new AppError(ERROR_CODES.OPENCLAW_TIMEOUT, '风格学习已中止', { reason: 'aborted' })
  }
  const style = parseLearnedStyle(result?.text ?? '')
  options.logger?.(`[images] 学到风格 ${style.id}（${style.name}）`)
  return style
}

/** 按文案出方案：调网关 → 解析校验；模型没给出可用方案时返回空数组（UI 回落本地 3 套） */
export async function suggestImagePlans(
  options: ImageAssistantOptions,
  input: SuggestPlanInput & { signal?: AbortSignal }
): Promise<ImagePlanSuggestion[]> {
  const projectId = requireProjectId(input?.projectId)
  if (!Array.isArray(input?.styles) || !input.styles.length) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少可用风格列表', { field: 'styles' })
  }
  if (!Array.isArray(input?.roles) || !input.roles.length) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少可用用途列表', { field: 'roles' })
  }
  const gateway = options.gateway
  if (!gateway) {
    throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法生成方案', {
      reason: 'image-assistant-no-gateway'
    })
  }
  const result = await gateway.chat({
    projectId,
    conversationKey: `image-plan-suggest-${randomUUID()}`,
    messages: buildPlanSuggestMessages(input),
    temperature: 0.7,
    ...(input.signal ? { signal: input.signal } : {})
  })
  if (result?.aborted) {
    throw new AppError(ERROR_CODES.OPENCLAW_TIMEOUT, '方案生成已中止', { reason: 'aborted' })
  }
  return parsePlanSuggestions(result?.text ?? '', input)
}

/** 质检消息：一次最多 4 张，要求逐张输出 0–100 分与可执行问题清单 */
export function buildQualityMessages(images: string[], brief: string | null): GatewayChatMessage[] {
  return [
    {
      role: 'system',
      content:
        '你是封面/配图质检员。对每张图按四个维度打分（0–100）：score=综合、textAccuracy=中文文字准确/无乱码、composition=构图与留白、appeal=信息流点击吸引力。' +
        '只输出 JSON 数组，不要解释/围栏：' +
        '[{"index":0,"score":85,"textAccuracy":90,"composition":80,"appeal":85,"issues":["标题字略小","底部留白不足"]}]。' +
        'issues 最多 3 条、每条 ≤30 字，只写可执行的修改点；没有明显问题就给空数组。不要评价品牌/模特身份。'
    },
    {
      role: 'user',
      content: [
        textPart(`请质检这些图（index 从 0 开始）。本次文案/提示词摘要：${clipText(brief, 500) || '（未提供）'}`),
        ...images.map((image) => imageDataPart(image))
      ]
    }
  ]
}

function clampScore(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** 解析质检数组：坏 JSON 返回 []（质检是 advisory，不阻塞出图）；字段做 clamp/裁剪 */
export function parseImageQuality(raw: string, expectedCount: number): ImageQualityItem[] {
  const block = extractJsonArray(raw)
  if (!block) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(block)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ImageQualityItem[] = []
  const seen = new Set<number>()
  for (let i = 0; i < parsed.length && i < expectedCount; i += 1) {
    const item = parsed[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    // 非数字/缺 score 是模型坏输出：直接跳过，不能伪装成 0 分（对抗审查 F4）
    const scoreValue = rec.score
    const scoreNumber =
      typeof scoreValue === 'number' || (typeof scoreValue === 'string' && scoreValue.trim() !== '')
        ? Number(scoreValue)
        : Number.NaN
    if (!Number.isFinite(scoreNumber)) continue
    const rawIndex = Number(rec.index)
    const index = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < expectedCount ? rawIndex : i
    if (seen.has(index)) continue
    seen.add(index)
    const issues = Array.isArray(rec.issues)
      ? rec.issues
          .map((issue) => clipText(issue, 30))
          .filter(Boolean)
          .slice(0, 3)
      : []
    const score = clampScore(scoreNumber, 0)
    const dimension = (value: unknown): number => {
      const valid =
        typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
      const number = valid ? Number(value) : Number.NaN
      return Number.isFinite(number) ? clampScore(number, score) : score
    }
    out.push({
      index,
      score,
      textAccuracy: dimension(rec.textAccuracy),
      composition: dimension(rec.composition),
      appeal: dimension(rec.appeal),
      issues
    })
  }
  return out.sort((a, b) => a.index - b.index)
}

/** P2：生成后质检（多模态）；模型/解析失败返回 []，由 UI 静默隐藏，不影响出图结果 */
export async function evaluateImages(
  options: ImageAssistantOptions,
  input: EvaluateImagesInput
): Promise<ImageQualityItem[]> {
  const projectId = requireProjectId(input?.projectId)
  // 先截断到 4 张再校验/进消息：避免 5×11MB 的非法大包先被全量扫描（对抗审查 F20）
  const rawImages = Array.isArray(input?.images) ? input.images.slice(0, 4) : input?.images
  const images = validateImageDataUrls(rawImages)
  const gateway = options.gateway
  if (!gateway) {
    throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法质检图片', {
      reason: 'image-assistant-no-gateway'
    })
  }
  const result = await gateway.chat({
    projectId,
    conversationKey: `image-quality-${randomUUID()}`,
    messages: buildQualityMessages(images, input.brief ?? null),
    temperature: 0.2,
    ...(input.signal ? { signal: input.signal } : {})
  })
  if (result?.aborted) return []
  const quality = parseImageQuality(result?.text ?? '', images.length)
  if (!quality.length) options.logger?.('[images] 质检未返回可用评分（已隐藏，不影响出图）')
  return quality
}
