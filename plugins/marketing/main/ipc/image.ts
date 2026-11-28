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
//
// 失败统一信封；`reason`/`source` 放 data 供渲染端按值分支（不解析 message）。

import { channelHandle } from './channelRegistrar'
import { AppError, ERROR_CODES, toErrorEnvelope, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import { isArkKey, type ImageApiKeySource, type ImageGenResult, type ImageGenService } from '../../domain/imageGen'

export type ImageIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_IMAGE_CHANNELS = {
  generate: 'marketing:content:images:generate',
  assetRead: 'marketing:content:images:asset:read',
  keyStatus: 'marketing:content:images:key:status',
  keySet: 'marketing:content:images:key:set',
  keyClear: 'marketing:content:images:key:clear'
} as const

export interface ImageGeneratePayload {
  runId: string
  prompts: string[]
  count: number
  size?: '2K' | '3K'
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
  channelHandle(MARKETING_IMAGE_CHANNELS.generate, (_projectId: string, payload: ImageGeneratePayload) =>
    wrap<ImageGenResult>(() =>
      images.generate({
        runId: String(payload?.runId ?? ''),
        prompts: Array.isArray(payload?.prompts) ? payload.prompts : [],
        count: Number(payload?.count),
        size: payload?.size === '3K' ? '3K' : '2K'
      })
    )
  )
  channelHandle(MARKETING_IMAGE_CHANNELS.assetRead, (runId: string, relPath: string) =>
    wrap(() => images.readAsset(runId, relPath))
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
