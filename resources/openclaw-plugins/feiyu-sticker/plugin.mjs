// resources/openclaw-plugins/feiyu-sticker/plugin.mjs —— 工具注册（可用 fake api 做行为验收）
//
// 只对 feiyu agent 的 qqbot 会话暴露 feiyu_send_sticker：
// - main 或其它 agent、App 内聊天/webchat、其它渠道都返回 null（不注册工具）；
// - 发送走 ctx.delivery.send({ mediaUrl })，目标固定为当前会话的 deliveryContext（跑不到别的会话）；
// - 配置 version≠1/路径不全时入口不注册任何工具（fail-closed，发送能力不能放行未知配置）。

import {
  STICKER_TOOL_NAME,
  buildToolDescription,
  parseStickerToolConfig
} from './policy.mjs'
import { createStickerToolRunner } from './runner.mjs'

export function isFeiyuStickerContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return false
  const agentId = String(ctx.agentId ?? '').trim().toLowerCase()
  const isFeiyu =
    agentId.length > 0
      ? agentId === 'feiyu'
      : /^agent:feiyu(?=:|$)/i.test(String(ctx.sessionKey ?? ''))
  if (!isFeiyu) return false
  const channel = String(ctx.deliveryContext?.channel ?? ctx.messageChannel ?? '')
    .trim()
    .toLowerCase()
  if (channel !== 'qqbot') return false
  const to = ctx.deliveryContext?.to
  return typeof to === 'string' && to.trim().length > 0
}

export function registerFeiyuSticker(api) {
  // 旧网关/误加载：没有工具注册 API 时不抛错、不注册（fail-closed）
  if (!api || typeof api.registerTool !== 'function') return false
  const config = parseStickerToolConfig(api?.pluginConfig)
  if (!config) {
    try {
      api?.logger?.warn?.(
        '[feiyu-sticker] 配置缺失/不支持（version≠1 或路径不全），不注册发图工具'
      )
    } catch {
      /* 日志失败不影响加载 */
    }
    return false
  }
  const log = (message) => {
    try {
      if (typeof api?.logger?.warn === 'function') api.logger.warn(message)
      else if (typeof api?.logger === 'function') api.logger(message)
    } catch {
      /* 日志失败不影响发送 */
    }
  }
  const runner = createStickerToolRunner({ config, logger: log })

  api.registerTool(
    (ctx) => {
      if (!isFeiyuStickerContext(ctx)) return null
      const description = buildToolDescription(runner.readRecordsForDescription())
      return {
        name: STICKER_TOOL_NAME,
        label: '发送大肥鱼表情包',
        description,
        parameters: {
          type: 'object',
          properties: {
            emotion: {
              type: 'string',
              description:
                '情绪词（可选）：happy/shy/angry/sad/surprised/miss/sleepy 或中文 开心/害羞/生气/难过/惊讶/想你/困；优先选工具描述里列出的库内可用情绪。'
            },
            keyword: {
              type: 'string',
              description: '按表情名称或标签搜索的关键词（可选），例如 摸鱼、吃饭。'
            }
          },
          additionalProperties: false
        },
        async execute(_toolCallId, params) {
          return runner.execute({ params, ctx })
        }
      }
    },
    {
      name: STICKER_TOOL_NAME,
      promptGuidance:
        '用户在 QQ 里让你发个表情包/发表情回应时，调用 feiyu_send_sticker 把表情包发到当前会话；一次只发一张，成功后用一句短话回应即可；工具说没发出去就如实告诉用户，不要假装已发。不要用 exec/qqbot_platform_api 或 MEDIA: 自己拼发图。'
    }
  )
  return true
}
