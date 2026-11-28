// plugins/marketing/main/ipc/image.ts —— 配图面 IPC（M3a）
//
// 为什么单开文件：仍是为了不动 `main/ipc/content.ts`（那里有「content 面 9 通道不新增」的契约断言）。
//
// 两条通道：
//   - `marketing:content:images:generate`  生成配图（1–4 张；L1 真出图 / L3 提示词卡）
//   - `marketing:content:images:asset:read` 读回本地图片 → dataURL（渲染端 <img> 直接可用）
//
// 失败统一信封；`reason` 放 details 供渲染端按值分支（不解析 message）。

import { channelHandle } from './channelRegistrar'
import { toErrorEnvelope, type ErrorEnvelope } from '../../../../plugin-sdk/src/official-errors'
import type { ImageGenResult, ImageGenService } from '../../domain/imageGen'

export type ImageIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_IMAGE_CHANNELS = {
  generate: 'marketing:content:images:generate',
  assetRead: 'marketing:content:images:asset:read'
} as const

export interface ImageGeneratePayload {
  runId: string
  prompts: string[]
  count: number
  size?: '2K' | '3K'
}

async function wrap<T>(fn: () => Promise<T> | T): Promise<ImageIpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

export function registerImageIpc(images: ImageGenService): void {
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
}
