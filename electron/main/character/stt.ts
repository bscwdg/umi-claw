// electron/main/character/stt.ts —— 入站语音转文字的宿主侧降级语义（纯逻辑，可单测）
//
// 转写失败时不能假装听懂：统一返回可显示的兜底文案 + 机器可读 reason；不把供应商原文/凭据
// 透给渲染端或日志。大肥鱼是第一个消费方，QQ/其它渠道复用 character:voice:transcribe。

export const STT_FALLBACK_TEXT = '没听清，能用文字再说一遍吗？'

export interface SttDegrade {
  text: ''
  degraded: true
  reason: string
  fallbackText: string
}

/** 把任意转写错误折叠成安全降级对象（白名单 reason，不透传 message） */
export function toSttDegrade(error: unknown): SttDegrade {
  const maybe = error as { code?: unknown; details?: { reason?: unknown } } | null
  const rawReason = maybe?.details?.reason ?? maybe?.code
  // 只透出本项目语义化错误码（VOICE_*/CHARACTER_*）；供应商 code/英文常量一律归一
  const reason =
    typeof rawReason === 'string' && /^(?:VOICE|CHARACTER)_[A-Z0-9_]{3,64}$/.test(rawReason)
      ? rawReason
      : 'STT_FAILED'
  return { text: '', degraded: true, reason, fallbackText: STT_FALLBACK_TEXT }
}
