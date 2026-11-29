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
import { AppError, ERROR_CODES, toErrorEnvelope, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import { isArkKey, type ImageApiKeySource, type ImageGenResult, type ImageGenService } from '../../domain/imageGen'
import type { ContentImageRecord, ContentImagesStore } from '../../domain/contentImages'

export type ImageIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_IMAGE_CHANNELS = {
  generate: 'marketing:content:images:generate',
  assetRead: 'marketing:content:images:asset:read',
  keyStatus: 'marketing:content:images:key:status',
  keySet: 'marketing:content:images:key:set',
  keyClear: 'marketing:content:images:key:clear',
  list: 'marketing:content:images:list'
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

export interface ImageGeneratePayload {
  runId: string
  prompts: string[]
  count: number
  size?: '2K' | '3K'
  /** 归属内容：生成成功后把资产索引到这条内容下（缺省不索引，兼容旧调用） */
  contentId?: string | null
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

export function registerImageIpc(images: ImageGenService, keyStore?: ImageKeyStore): void {
  channelHandle(MARKETING_IMAGE_CHANNELS.generate, async (projectId: string, payload: ImageGeneratePayload) =>
    wrap<ImageGenResult>(async () => {
      const result = await images.generate({
        runId: String(payload?.runId ?? ''),
        prompts: Array.isArray(payload?.prompts) ? payload.prompts : [],
        count: Number(payload?.count),
        size: payload?.size === '3K' ? '3K' : '2K'
      })
      // 落索引失败不影响本次出图（图已落盘、本次也能显示）；下次打开内容时才会缺历史
      const contentId = typeof payload?.contentId === 'string' ? payload.contentId.trim() : ''
      if (contentId && result.level === 'L1' && imageAssets) {
        try {
          await imageAssets.add(projectId, contentId, {
            runId: String(payload?.runId ?? ''),
            // 存**实际发给模型**的完整提示词（含比例/构图句），历史「用此提示词」才有意义
            prompt: result.composedPrompt || (Array.isArray(payload?.prompts) ? payload.prompts[0] ?? '' : ''),
            images: result.images.map((img) => ({
              assetRel: img.assetRel,
              localPath: img.localPath,
              url: img.url
            }))
          })
        } catch (e) {
          // 只记日志，不把「索引失败」当生成失败
          console.warn('[images] 资产索引写入失败：', (e as Error)?.message ?? e)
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
}
