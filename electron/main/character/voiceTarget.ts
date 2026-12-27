// electron/main/character/voiceTarget.ts —— 从角色会话库挑 QQ 语音条目标（纯逻辑）
//
// PLAN-FISH-CHARACTER §5.7：QQ openid 不要求用户手填，运行期从已有会话发现。
// 这里只接受 qqbot 的运行期直接会话（kind=direct），群聊/公开频道不能作为发送目标。

import { parseQqC2cOpenid } from './qqProactiveText'
import { pickProactiveTarget, type ProactiveConversation } from './proactiveTarget'

export function pickQqVoiceOpenid(conversations: readonly ProactiveConversation[]): string | null {
  const target = pickProactiveTarget(conversations, ['qqbot'])
  if (!target || target.kind !== 'direct') return null
  return parseQqC2cOpenid(target.target)
}
