// electron/main/device/errors.ts —— 设备桥稳定错误码与映射
//
// 设备只认协议里的稳定 code，不解析供应商错误原文；这里把 Voice/Character 层的
// 错误折叠成设备可见 code，并把 message 收敛成安全文案。

import type { DeviceErrorCode } from './protocol'

export type DeviceErrorStage = 'stt' | 'chat' | 'tts' | 'internal'

const ERROR_CODES: ReadonlySet<string> = new Set<DeviceErrorCode>([
  'PROTOCOL_ERROR',
  'AUTH_FAILED',
  'PAIR_PENDING',
  'PAIR_CODE_MISMATCH',
  'BUSY',
  'RATE_LIMITED',
  'AUDIO_TOO_LONG',
  'AUDIO_TOO_LARGE',
  'AUDIO_FORMAT_UNSUPPORTED',
  'STT_DISABLED',
  'STT_NOT_READY',
  'STT_FAILED',
  'STT_NO_SPEECH',
  'CHAT_DISABLED',
  'CHAT_NOT_READY',
  'CHAT_FAILED',
  'TTS_NOT_READY',
  'TTS_FORMAT_UNSUPPORTED',
  'TTS_FAILED',
  'INTERNAL_ERROR'
])

export function isDeviceErrorCode(value: unknown): value is DeviceErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
}

export class DeviceBridgeError extends Error {
  readonly code: DeviceErrorCode
  readonly retryable: boolean

  constructor(code: DeviceErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'DeviceBridgeError'
    this.code = code
    this.retryable = retryable
  }
}

/** 面向设备的固定中文文案（不携带供应商原文/密钥/路径） */
export function deviceErrorMessage(code: DeviceErrorCode): string {
  switch (code) {
    case 'PROTOCOL_ERROR':
      return '设备消息格式不正确'
    case 'AUTH_FAILED':
      return '设备鉴权失败，请重新配对'
    case 'PAIR_PENDING':
      return '等待主机批准配对'
    case 'PAIR_CODE_MISMATCH':
      return '配对码不一致，请核对设备屏幕上的数字'
    case 'BUSY':
      return '上一轮对话尚未结束'
    case 'RATE_LIMITED':
      return '操作过于频繁，请稍后再试'
    case 'AUDIO_TOO_LONG':
      return '录音过长'
    case 'AUDIO_TOO_LARGE':
      return '音频数据过大'
    case 'AUDIO_FORMAT_UNSUPPORTED':
      return '不支持的音频格式'
    case 'STT_DISABLED':
      return '语音转文字未开启'
    case 'STT_NOT_READY':
      return '语音转文字暂不可用'
    case 'STT_FAILED':
      return '语音转文字失败'
    case 'STT_NO_SPEECH':
      return '没有识别到语音内容'
    case 'CHAT_DISABLED':
      return '大肥鱼未启用'
    case 'CHAT_NOT_READY':
      return '聊天暂不可用'
    case 'CHAT_FAILED':
      return '聊天失败'
    case 'TTS_NOT_READY':
      return '语音合成暂不可用'
    case 'TTS_FORMAT_UNSUPPORTED':
      return '语音合成格式不兼容'
    case 'TTS_FAILED':
      return '语音合成失败'
    case 'INTERNAL_ERROR':
      return '内部错误'
  }
}

export function deviceRetryable(code: DeviceErrorCode): boolean {
  switch (code) {
    case 'BUSY':
    case 'RATE_LIMITED':
    case 'STT_FAILED':
    case 'STT_NO_SPEECH':
    case 'CHAT_FAILED':
    case 'TTS_FAILED':
      return true
    default:
      return false
  }
}

/**
 * 把流水线错误映射成稳定设备错误；适配器可以直接抛 DeviceBridgeError 精确指定 code，
 * 否则按阶段兜底（不把 error.message 透给设备）。
 */
export function toDeviceBridgeError(
  error: unknown,
  stage: DeviceErrorStage = 'internal'
): DeviceBridgeError {
  if (error instanceof DeviceBridgeError) return error
  const candidate = error as {
    code?: unknown
    details?: { reason?: unknown } | null
  } | null
  const rawCode = typeof candidate?.code === 'string' ? candidate.code : ''
  const reason =
    candidate?.details && typeof candidate.details === 'object' && typeof candidate.details.reason === 'string'
      ? candidate.details.reason
      : ''

  if (isDeviceErrorCode(rawCode)) {
    return new DeviceBridgeError(rawCode, deviceErrorMessage(rawCode), deviceRetryable(rawCode))
  }

  let code: DeviceErrorCode
  if (stage === 'stt') {
    if (rawCode === 'VOICE_STT_NO_SPEECH') code = 'STT_NO_SPEECH'
    else if (rawCode === 'CHARACTER_DISABLED') code = 'STT_DISABLED'
    else if (rawCode === 'CHARACTER_NOT_READY' && reason === 'VOICE_STT_NO_SPEECH') code = 'STT_NO_SPEECH'
    else if (rawCode === 'CHARACTER_NOT_READY' && reason === 'VOICE_STT_DISABLED') code = 'STT_DISABLED'
    else if (rawCode === 'CHARACTER_NOT_READY' || rawCode === 'VOICE_STT_DISABLED' || rawCode === 'VOICE_KEY_REQUIRED') {
      code = rawCode === 'VOICE_STT_DISABLED' ? 'STT_DISABLED' : 'STT_NOT_READY'
    } else if (rawCode === 'CHARACTER_BAD_PAYLOAD') code = 'STT_FAILED'
    else code = 'STT_FAILED'
  } else if (stage === 'chat') {
    if (rawCode === 'CHARACTER_DISABLED') code = 'CHAT_DISABLED'
    else if (rawCode === 'CHARACTER_NOT_READY') code = 'CHAT_NOT_READY'
    else code = 'CHAT_FAILED'
  } else if (stage === 'tts') {
    if (rawCode === 'VOICE_KEY_REQUIRED' || rawCode === 'VOICE_STT_DISABLED') code = 'TTS_NOT_READY'
    else if (rawCode === 'EXTERNAL_BAD_RESPONSE') code = 'TTS_FORMAT_UNSUPPORTED'
    else code = 'TTS_FAILED'
  } else {
    code = 'INTERNAL_ERROR'
  }
  return new DeviceBridgeError(code, deviceErrorMessage(code), deviceRetryable(code))
}
