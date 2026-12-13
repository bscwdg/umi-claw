// plugins/marketing/main/ipc/image.ts —— 配图面 IPC（M3a）
//
// 为什么单开文件：仍是为了不动 `main/ipc/content.ts`（那里有「content 面 9 通道不新增」的契约断言）。
//
// 五条通道：
//   - `marketing:content:images:generate`    生成配图（1–4 张；L1 真出图 / L3 提示词卡）
//   - `marketing:content:images:asset:read`  读回本地图片 → dataURL
//   - `marketing:content:images:key:status`  Key 来源（plugin=单独配置 / model=复用模型配置 / none）
//   - `marketing:content:images:key:set`     写 Key（safeStorage，**永不落配置/日志**）
//   - `marketing:content:images:key:clear`   清除单独配置（清除后自动回落到模型配置）
//   - `marketing:content:images:list`        某条内容的历史配图（刷新/重开后还能看到）
//
// 失败统一信封；`reason`/`source` 放 data 供渲染端按值分支（不解析 message）。

import { channelHandle } from './channelRegistrar'
import { AppError, ERROR_CODES, toErrorEnvelope, type ErrorEnvelope } from '@umi/plugin-sdk/official-errors'
import { isArkKey, type ImageApiKeySource, type ImageGenResult, type ImageGenService } from '../../domain/imageGen'
import type { ContentImageRecord, ContentImagesStore } from '../../domain/contentImages'
import { shouldRecordCover, type CoverImagesStore } from '../../domain/coverImages'
import type { ImageAssistantService, ImagePlanSuggestion, LearnedImageStyle, SuggestPlanInput } from '../../domain/imageAssistant'
import type { ImageStylesStore } from '../../domain/imageStyles'
import { exportPublishPackage, type ExportImageRef } from '../../domain/imageExport'

export type ImageIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_IMAGE_CHANNELS = {
  generate: 'marketing:content:images:generate',
  assetRead: 'marketing:content:images:asset:read',
  keyStatus: 'marketing:content:images:key:status',
  keySet: 'marketing:content:images:key:set',
  keyClear: 'marketing:content:images:key:clear',
  list: 'marketing:content:images:list',
  // P1：本地风格库（从参考图学到的风格） + AI 方案建议
  stylesList: 'marketing:content:images:styles:list',
  stylesSave: 'marketing:content:images:styles:save',
  stylesRemove: 'marketing:content:images:styles:remove',
  stylesLearn: 'marketing:content:images:styles:learn',
  stylesLockGet: 'marketing:content:images:styles:lock:get',
  stylesLockSet: 'marketing:content:images:styles:lock:set',
  planSuggest: 'marketing:content:images:plan:suggest',
  // P2：生成后质检评分（advisory，不阻塞出图）
  quality: 'marketing:content:images:quality',
  // P2：批量导出发布包（图片 + 文案 + manifest）
  export: 'marketing:content:images:export'
} as const

/**
 * 资产索引（可选）。用 setter 注入而不是给 registerImageIpc 加参数：
 * 既有的「通道/接线」断言按固定调用形状锁着，加参数会连带改断言；setter 与
 * `setContentRunManager` 同一套路。
 */
let imageAssets: ContentImagesStore | null = null

export function setImageAssetsStore(store: ContentImagesStore | null): void {
  imageAssets = store
}

/** P1：AI 助手（学风格/出方案）与本地风格库，同样用 setter 注入，保持 registerImageIpc 形状不变 */
let imageAssistant: ImageAssistantService | null = null
let imageStyles: ImageStylesStore | null = null
/**
 * 只出封面的资产记录（终审登记项：封面不建内容记录 → 没有 contentId 索引 → 需要单独的
 * 记录 + 保留策略 + 启动清扫，否则 `assets/cover-*` 永远清不掉）。同样用 setter 注入。
 */
let coverImages: CoverImagesStore | null = null

/** P2：导出数据根（<dataDir>）；由 main.ts 装配时注入，避免给 registerImageIpc 加参数 */
let imageExportDataDir: string | null = null

export function setCoverImagesStore(store: CoverImagesStore | null): void {
  coverImages = store
}

export function setImageExportDataDir(dir: string | null): void {
  imageExportDataDir = dir
}

export function setImageAssistant(assistant: ImageAssistantService | null): void {
  imageAssistant = assistant
}

export function setImageStylesStore(store: ImageStylesStore | null): void {
  imageStyles = store
}

export interface ImageGeneratePayload {
  runId: string
  prompts: string[]
  count: number
  size?: '2K' | '3K'
  /** raw=用户描述（主进程追加画面句）；final=确认页里用户最终确认的完整提示词（原样发送） */
  promptMode?: 'raw' | 'final'
  /** 逐页参考图（data URL，与 prompts 对齐；有值时走 Seedream 图生图） */
  references?: string[][]
  /** 归属内容：生成成功后把资产索引到这条内容下（缺省不索引，兼容旧调用） */
  contentId?: string | null
}

/** 参考图校验：只接受 png/jpeg/webp 的 data URL，单张 ≤8MB（base64 后约 10.7MB 字符） */
const REF_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/
const REF_DATA_URL_MAX = 11 * 1024 * 1024

/**
 * 把渲染端传来的逐页参考图规整成 `string[][]`：
 * - 非法格式/超大 → VALIDATION_ERROR（不把任意字符串塞进子进程配置）；
 * - 条数与 count 不一致的尾部忽略；每页最多 3 张。
 */
function normalizeReferences(input: unknown, rawCount: unknown): string[][] | undefined {
  if (!Array.isArray(input)) return undefined
  // 先校验 count：这是 renderer 输入，Infinity/1e6 会让下面的循环挂死主进程（对抗审查 F2）
  const count = Number(rawCount)
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '配图张数只能是 1–4', { field: 'count', actual: rawCount })
  }
  const total = Math.min(count, input.length)
  const out: string[][] = []
  for (let i = 0; i < total; i += 1) {
    const page = input[i]
    if (!Array.isArray(page) || !page.length) {
      out.push([])
      continue
    }
    const refs: string[] = []
    for (const item of page.slice(0, 3)) {
      const value = typeof item === 'string' ? item.trim() : ''
      if (!REF_DATA_URL_RE.test(value)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参考图必须是 png/jpeg/webp 图片', {
          field: 'references',
          index: i
        })
      }
      if (value.length > REF_DATA_URL_MAX) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参考图太大（单张 ≤8MB）', {
          field: 'references',
          index: i
        })
      }
      refs.push(value)
    }
    out.push(refs)
  }
  // 头部 count 与 references 长度不一致时用空页补齐（domain final 模式仍会校验 prompts 条数）
  while (out.length < count) out.push([])
  return out.some((page) => page.length) ? out : undefined
}

/** 当前模型与配图的关系（不含 Key 本体） */
export interface ImageModelCapability {
  arkProvider: boolean
  provider: string
  model: string
  hasArkKey: boolean
}

/** Key 状态：只回来源，**永不回 Key 本体** */
export interface ImageKeyStatus {
  configured: boolean
  source: ImageApiKeySource
  capability: ImageModelCapability | null
}

/** IPC 返回形状：状态 + 本机是否支持单独保存 Key（false 时只能复用模型配置） */
export type ImageKeyStatusResult = ImageKeyStatus & { available: boolean }

/** Key 存储适配（由插件 main.ts 用 ctx.services.secrets / hostOps 拼出来） */
export interface ImageKeyStore {
  /** 本机是否支持 safeStorage 加密（Linux 无 keyring 时为 false） */
  available(): boolean
  status(): Promise<ImageKeyStatus>
  set(value: string): Promise<void>
  clear(): Promise<void>
}

async function wrap<T>(fn: () => Promise<T> | T): Promise<ImageIpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

/** 入参对象校验（畸形直调回 VALIDATION_ERROR，不被兜成 DB_ERROR） */
function requireObject(input: unknown, channel: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${channel} 的入参必须是对象`, { reason: 'bad-input' })
  }
  return input as Record<string, unknown>
}

export function registerImageIpc(images: ImageGenService, keyStore?: ImageKeyStore): void {
  channelHandle(MARKETING_IMAGE_CHANNELS.generate, async (projectId: string, payload: ImageGeneratePayload) =>
    wrap<ImageGenResult>(async () => {
      const result = await images.generate({
        runId: String(payload?.runId ?? ''),
        prompts: Array.isArray(payload?.prompts) ? payload.prompts : [],
        count: Number(payload?.count),
        size: payload?.size === '3K' ? '3K' : '2K',
        promptMode: payload?.promptMode === 'final' ? 'final' : 'raw',
        referenceImages: normalizeReferences(payload?.references, payload?.count)
      })
      // 落索引失败不影响本次出图（图已落盘、本次也能显示）；下次打开内容时才会缺历史
      const contentId = typeof payload?.contentId === 'string' ? payload.contentId.trim() : ''
      if (contentId && result.level === 'L1' && imageAssets) {
        try {
          // domain 一定回 composedPrompts；对老版本/测试夹具缺失做兜底，避免整条索引失败
          const firstPrompt =
            result.composedPrompts?.[0] ||
            result.composedPrompt ||
            (Array.isArray(payload?.prompts) ? payload.prompts[0] ?? '' : '')
          await imageAssets.add(projectId, contentId, {
            runId: String(payload?.runId ?? ''),
            // 存**实际发给模型**的完整提示词（run 级兜底；逐张词在 prompts 里）
            prompt: firstPrompt,
            // 逐张提示词：历史记录是每张图一条，store 按图片的 promptIndex 取对应那条，
            // 这样部分失败/逐张不同词时「用此提示词」不会拿错
            prompts: result.composedPrompts,
            images: result.images.map((img) => ({
              assetRel: img.assetRel,
              localPath: img.localPath,
              url: img.url,
              promptIndex: img.promptIndex
            }))
          })
        } catch (e) {
          // 只记日志，不把「索引失败」当生成失败
          console.warn('[images] 资产索引写入失败：', (e as Error)?.message ?? e)
        }
      }
      // 只出封面：没有 contentId 走不了上面的内容索引，单独记「封面记录」供保留策略/启动清扫
      // （不建内容记录、不进内容列表，只解决 assets/cover-* 无主的问题）
      const runId = String(payload?.runId ?? '')
      if (coverImages && shouldRecordCover({ contentId, runId, level: result.level })) {
        try {
          await coverImages.add({
            runId,
            prompts: result.composedPrompts ?? [],
            images: result.images.map((img) => ({ assetRel: img.assetRel, localPath: img.localPath }))
          })
        } catch (e) {
          // 记录失败不影响出图（图已落盘、本次能显示）；无记录的目录会在下次启动清扫时回收
          console.warn('[images] 封面记录写入失败：', (e as Error)?.message ?? e)
        }
      }
      return result
    })
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.assetRead, (runId: string, relPath: string) =>
    wrap(() => images.readAsset(runId, relPath))
  )

  // 历史配图：刷新/重开内容后仍能回显（之前只有「本次响应」有路径）
  channelHandle(MARKETING_IMAGE_CHANNELS.list, (projectId: string, contentId: string) =>
    wrap<ContentImageRecord[]>(async () => (imageAssets ? imageAssets.list(projectId, contentId) : []))
  )

  channelHandle(MARKETING_IMAGE_CHANNELS.keyStatus, () =>
    wrap<ImageKeyStatusResult>(() =>
      keyStore
        ? keyStore.status().then((status) => ({ ...status, available: keyStore.available() }))
        : Promise.resolve({ configured: false, source: 'none' as const, available: false, capability: null })
    )
  )
  // 参数形状必须与 preload 一致：keySet(value) 只发一个参数（Key 是插件级，不需要 projectId）
  channelHandle(MARKETING_IMAGE_CHANNELS.keySet, (value: string) =>
    wrap<{ saved: true }>(async () => {
      // 显式查 safeStorage 能力：不可用时「保存成功」是假的（加密文件写不进去）
      if (!keyStore) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '当前环境不支持安全存储密钥', {
          reason: 'secrets-unavailable'
        })
      }
      if (!keyStore.available()) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '本机不支持安全存储（无系统钥匙串），无法单独保存配图 Key；可改用模型配置里的 Ark Key', {
          reason: 'secrets-unavailable'
        })
      }
      const key = typeof value === 'string' ? value.trim() : ''
      // 早失败：Seedream/方舟只认 ark- 前缀，非 ark 的 key 存了也只会 401
      if (!isArkKey(key)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '配图 Key 必须以 ark- 开头', { field: 'apiKey' })
      }
      await keyStore.set(key)
      return { saved: true as const }
    })
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.keyClear, () =>
    wrap<{ cleared: true }>(async () => {
      // 不可用时不能「假装清掉」：加密文件还在，钥匙串恢复后 Key 会复活
      if (keyStore && !keyStore.available()) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '本机不支持安全存储，无法清除配图 Key', {
          reason: 'secrets-unavailable'
        })
      }
      await keyStore?.clear()
      return { cleared: true as const }
    })
  )

  // ── P1：本地风格库（从参考图学到） ──
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesList, () =>
    wrap<LearnedImageStyle[]>(async () => (imageStyles ? imageStyles.list() : []))
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesSave, (input: { style: LearnedImageStyle }) =>
    wrap<LearnedImageStyle[]>(async () => {
      const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.stylesSave)
      if (!imageStyles) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持本地风格库', {
          reason: 'plugin-kv-unavailable'
        })
      }
      return imageStyles.save(arg.style)
    })
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesRemove, (id: string) =>
    wrap<LearnedImageStyle[]>(async () => {
      if (!imageStyles) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持本地风格库', {
          reason: 'plugin-kv-unavailable'
        })
      }
      return imageStyles.remove(id)
    })
  )

  // ── P2：生成后质检评分 ──
  channelHandle(MARKETING_IMAGE_CHANNELS.quality, (projectId: string, input: { images: string[]; brief?: string | null }) =>
    wrap(async () => {
      const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.quality)
      if (!imageAssistant) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法质检图片', {
          reason: 'image-assistant-no-gateway'
        })
      }
      return imageAssistant.evaluateQuality({
        projectId: String(projectId ?? ''),
        images: Array.isArray(arg.images) ? (arg.images as string[]) : [],
        brief: (arg.brief as string | null | undefined) ?? null
      })
    })
  )

  // ── P2：批量导出发布包 ──
  channelHandle(
    MARKETING_IMAGE_CHANNELS.export,
    (
      projectId: string,
      input: {
        contentId: string
        runId: string
        images: ExportImageRef[]
        title?: string | null
        content?: string | null
        platform?: string | null
        tags?: string | null
      }
    ) =>
      wrap(async () => {
        const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.export)
        if (!imageExportDataDir) {
          throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持导出发布包', {
            reason: 'image-export-unavailable'
          })
        }
        return exportPublishPackage({
          dataDir: imageExportDataDir,
          projectId: String(projectId ?? ''),
          contentId: String(arg.contentId ?? ''),
          runId: String(arg.runId ?? ''),
          images: Array.isArray(arg.images) ? (arg.images as ExportImageRef[]) : [],
          title: (arg.title as string | null | undefined) ?? null,
          content: (arg.content as string | null | undefined) ?? null,
          platform: (arg.platform as string | null | undefined) ?? null,
          tags: (arg.tags as string | null | undefined) ?? null
        })
      })
  )

  // ── P2：账号级默认风格锁定（按 project） ──
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesLockGet, (projectId: string) =>
    wrap<string | null>(async () => (imageStyles ? imageStyles.getProjectStyle(String(projectId ?? '')) : null))
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesLockSet, (projectId: string, input: { styleId: string | null }) =>
    wrap<string | null>(async () => {
      const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.stylesLockSet)
      if (!imageStyles) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持本地风格库', {
          reason: 'plugin-kv-unavailable'
        })
      }
      return imageStyles.setProjectStyle(
        String(projectId ?? ''),
        arg.styleId === null || arg.styleId === undefined ? null : String(arg.styleId)
      )
    })
  )

  // ── P1：从参考图学风格 ──
  channelHandle(MARKETING_IMAGE_CHANNELS.stylesLearn, (projectId: string, input: { images: string[] }) =>
    wrap<LearnedImageStyle>(async () => {
      const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.stylesLearn)
      if (!imageAssistant) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法从参考图学风格', {
          reason: 'image-assistant-no-gateway'
        })
      }
      return imageAssistant.learnStyle({
        projectId: String(projectId ?? ''),
        images: Array.isArray(arg.images) ? (arg.images as string[]) : []
      })
    })
  )

  // ── P1：AI 按文案出方案（失败时渲染端回落本地 3 套） ──
  channelHandle(MARKETING_IMAGE_CHANNELS.planSuggest, (projectId: string, input: SuggestPlanInput) =>
    wrap<ImagePlanSuggestion[]>(async () => {
      const arg = requireObject(input, MARKETING_IMAGE_CHANNELS.planSuggest)
      if (!imageAssistant) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法生成方案', {
          reason: 'image-assistant-no-gateway'
        })
      }
      return imageAssistant.suggestPlans({
        projectId: String(projectId ?? ''),
        topic: (arg.topic as string | null | undefined) ?? null,
        title: (arg.title as string | null | undefined) ?? null,
        content: (arg.content as string | null | undefined) ?? null,
        count: Number(arg.count),
        styles: Array.isArray(arg.styles) ? (arg.styles as SuggestPlanInput['styles']) : [],
        roles: Array.isArray(arg.roles) ? (arg.roles as SuggestPlanInput['roles']) : []
      })
    })
  )
}
