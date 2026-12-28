// electron/main/character/voiceTarget.ts —— QQ 私聊凭据与目标解析（纯逻辑）
//
// PLAN-FISH-CHARACTER §5.7：QQ openid 不要求用户手填，运行期从已有会话发现。
// 这里只接受 qqbot 的运行期直接会话（kind=direct），群聊/公开频道不能作为发送目标。
// 表情包发送/目标查询用 resolveQqC2cCreds，顺序：
//   1) 显式完整凭据（配置/环境变量里的 appId+32位 clientSecret+openid）优先（目标 openid 不同则覆盖）；
//   2) 调用方给了目标的 openid（如主动补图要跟文字发同一会话）时，用 App 凭据 + 该 openid；
//   3) 否则用 App 凭据 + 从最近 QQ 私聊会话发现的 openid；没有会话报 missing-openid，
//      读会话本身失败单独报 conversation-read-failed（不误导用户去发消息）。
// 注意：语音条 resolveVoiceCreds 仍在 wiring.ts（复用本文件 pickQqVoiceOpenid），未与本函数合并；
// 调整凭据口径时两边都要同步（已知漂移点，见 PROGRESS 已知边界）。

import type { QqBotCreds } from './qqVoice'
import { parseQqC2cOpenid } from './qqProactiveText'
import { pickProactiveTarget, type ProactiveConversation, type ProactiveTarget } from './proactiveTarget'

export interface QqAppCreds {
  appId: string
  clientSecret: string
}

export type QqCredsReason = 'missing-app-creds' | 'missing-openid' | 'conversation-read-failed'

export interface QqCredsResolution {
  creds: QqBotCreds | null
  /** config=完整显式凭据；runtime=App 凭据+会话发现；target=App 凭据+调用方指定会话目标 */
  source: 'config' | 'runtime' | 'target' | null
  reason: QqCredsReason | null
}

export function pickQqVoiceOpenid(conversations: readonly ProactiveConversation[]): string | null {
  const target = pickProactiveTarget(conversations, ['qqbot'])
  if (!target || target.kind !== 'direct') return null
  return parseQqC2cOpenid(target.target)
}

/**
 * QQ C2C 凭据解析（纯函数，I/O 由调用方注入 readConversations）。
 * 不抛异常：读会话失败按「没有可用会话」处理，绝不把异常带进发送主链路。
 */
export async function resolveQqC2cCreds(input: {
  configuredCreds: QqBotCreds | null
  appCreds: QqAppCreds | null
  /** 指定发送目标 openid（例如主动补图必须跟文字同一会话）；给了它就不再从会话库猜 */
  targetOpenid?: string | null
  readConversations?: () => Promise<ProactiveConversation[]>
}): Promise<QqCredsResolution> {
  const configured = input.configuredCreds ?? null
  if (configured) {
    // 调用方显式指定目标时，目标优先于配置里的 openid（语音/表情包不能发错人）
    const targetOpenid = input.targetOpenid?.trim() ?? ''
    if (!targetOpenid || targetOpenid === configured.openid) {
      return { creds: configured, source: 'config', reason: null }
    }
    return {
      creds: {
        appId: configured.appId,
        clientSecret: configured.clientSecret,
        openid: targetOpenid
      },
      source: 'target',
      reason: null
    }
  }
  const app = input.appCreds ?? null
  if (!app) return { creds: null, source: null, reason: 'missing-app-creds' }
  const targetOpenid = input.targetOpenid?.trim() ?? ''
  if (targetOpenid) {
    return {
      creds: { appId: app.appId, clientSecret: app.clientSecret, openid: targetOpenid },
      source: 'target',
      reason: null
    }
  }
  let conversations: readonly ProactiveConversation[] = []
  try {
    conversations = (await input.readConversations?.()) ?? []
  } catch {
    // 读会话失败 ≠ 没有会话：区分出来，避免 UI 指引用户「先去发一句话」却治不了库锁/路径问题
    return { creds: null, source: null, reason: 'conversation-read-failed' }
  }
  const openid = pickQqVoiceOpenid(conversations)
  if (!openid) return { creds: null, source: null, reason: 'missing-openid' }
  return {
    creds: { appId: app.appId, clientSecret: app.clientSecret, openid },
    source: 'runtime',
    reason: null
  }
}

/** openid 展示遮罩：列表/提示只露出首尾几位，不把完整 openid 带给渲染端或日志 */
export function maskQqOpenid(openid: unknown): string {
  const raw = String(openid ?? '').trim()
  if (!raw) return ''
  if (raw.length <= 4) return '***'
  if (raw.length <= 8) return `${raw.slice(0, 1)}…`
  return `${raw.slice(0, 4)}…${raw.slice(-4)}`
}

/** 凭据失败的可读原因（不含 secret/openid） */
export function qqCredsErrorDetail(reason: QqCredsReason | 'not-wired' | null): string {
  if (reason === 'missing-openid') return 'QQ 私聊 openid 未发现（先在 QQ 私聊给大肥鱼发一句话）'
  if (reason === 'missing-app-creds') return 'QQ AppID/AppSecret 不完整（需有效 AppID 与 32 位 AppSecret）'
  if (reason === 'conversation-read-failed') {
    return '读取 QQ 会话记录失败（运行时或会话库异常），请稍后重试'
  }
  if (reason === 'not-wired') return 'QQ 发送能力未接线'
  return 'QQ 凭据不完整'
}

/**
 * 主动补图目标判定：只有「刚成功发送文字的同一会话」是 QQ 私聊才返回其 openid；
 * 非 QQ、群聊（kind=group）、无目标一律 null（宁可不发补图，也不发错会话）。
 */
export function pickProactiveStickerOpenid(target: ProactiveTarget | null): string | null {
  if (!target || target.channel !== 'qqbot' || target.kind !== 'direct') return null
  return parseQqC2cOpenid(target.target)
}
