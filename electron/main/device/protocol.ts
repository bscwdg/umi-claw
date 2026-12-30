// electron/main/device/protocol.ts —— 大肥鱼设备协议 v1 的纯校验/编解码核心
//
// 为什么单独成文件：协议要同时服务 WebSocket、USB CDC 与云中继，不能在传输层里
// 写业务判断。本文件不 import electron/ws，验收可用零依赖 Node 真源码 bundle 跑。
// 帧格式与消息定义以 doc/DEVICE-PROTOCOL.md 为准。

export const DEVICE_PROTOCOL_VERSION = 1
export const DEVICE_AUDIO_FORMAT = 'pcm_s16le'
export const DEVICE_SAMPLE_RATE = 16000
export const DEVICE_CHANNELS = 1
export const DEVICE_AUDIO_CHUNK_BYTES = 1280
export const DEVICE_MAX_CHUNK_BYTES = 4096
export const DEVICE_MAX_AUDIO_BYTES = 1_920_000
export const DEVICE_MAX_FRAME_BYTES = 64 * 1024
export const DEVICE_MAX_CONTROL_BYTES = 16 * 1024
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
export const TURN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
/* 配对短认证码协商用的 base64url 随机串（16B → 22 字符，放宽到 64 兼容未来更长 nonce） */
export const PAIR_NONCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
export const PAIR_CODE_PATTERN = /^[0-9]{6}$/
export const PAIR_CODE_TTL_SEC = 300

export type DeviceState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error'
export type DeviceErrorCode =
  | 'PROTOCOL_ERROR'
  | 'AUTH_FAILED'
  | 'PAIR_PENDING'
  | 'PAIR_CODE_MISMATCH'
  | 'BUSY'
  | 'RATE_LIMITED'
  | 'AUDIO_TOO_LONG'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_FORMAT_UNSUPPORTED'
  | 'STT_DISABLED'
  | 'STT_NOT_READY'
  | 'STT_FAILED'
  | 'STT_NO_SPEECH'
  | 'CHAT_DISABLED'
  | 'CHAT_NOT_READY'
  | 'CHAT_FAILED'
  | 'TTS_NOT_READY'
  | 'TTS_FORMAT_UNSUPPORTED'
  | 'TTS_FAILED'
  | 'INTERNAL_ERROR'

export class DeviceProtocolError extends Error {
  readonly code = 'PROTOCOL_ERROR'
  constructor(message: string) {
    super(message)
    this.name = 'DeviceProtocolError'
  }
}

export interface HelloMessage {
  type: 'hello'
  protocol: number
  deviceId: string
  name?: string
  firmware?: string
  capabilities?: string[]
  /** 设备为本次配对协商新生成的一次性 base64url nonce（能力 pair_code_v1） */
  pairNonce?: string
}

export interface AuthMessage {
  type: 'auth'
  deviceId: string
  token: string
}

export interface PingMessage {
  type: 'ping'
  ts?: number
}

export interface AudioStartMessage {
  type: 'audio_start'
  turnId: string
  format: string
  sampleRate: number
  channels: number
}

export interface AudioEndMessage {
  type: 'audio_end'
  turnId: string
}

export interface CancelMessage {
  type: 'cancel'
  turnId?: string
  reason?: string
}

export type DeviceToHostMessage =
  | HelloMessage
  | AuthMessage
  | PingMessage
  | AudioStartMessage
  | AudioEndMessage
  | CancelMessage

export interface PairRequiredMessage {
  type: 'pair_required'
  deviceId?: string
  /** 宿主为本次协商生成的一次性 base64url challenge */
  challenge?: string
  /** 应在设备屏与宿主 UI 上核对一致的 6 位十进制码（宿主显示用；设备自行派生） */
  code?: string
  codeTtlSec?: number
}

export interface PairApprovedMessage {
  type: 'pair_approved'
  deviceId?: string
  token: string
  /** 回带本次配对的 challenge，设备校验一致后才保存 token（绑定协商会话） */
  challenge?: string
}

export interface ReadyMessage {
  type: 'ready'
  protocol: number
  deviceId?: string
  hostVersion?: string
}

export interface PongMessage {
  type: 'pong'
  ts?: number
}

export interface SttResultMessage {
  type: 'stt_result'
  turnId: string
  text: string
}

export interface ReplyTextMessage {
  type: 'reply_text'
  turnId: string
  text: string
  emotion?: string
  blocked?: boolean
}

export interface TtsStartMessage {
  type: 'tts_start'
  turnId: string
  format: string
  sampleRate: number
  channels: number
}

export interface TtsEndMessage {
  type: 'tts_end'
  turnId: string
}

export interface StateMessage {
  type: 'state'
  state: DeviceState
  turnId?: string
}

export interface ErrorMessage {
  type: 'error'
  code: DeviceErrorCode
  message?: string
  retryable?: boolean
  /** RATE_LIMITED 时建议设备多少秒后重试（正整数） */
  retryAfterSec?: number
  turnId?: string
}

export interface AbortedMessage {
  type: 'aborted'
  turnId: string
}

export type HostToDeviceMessage =
  | PairRequiredMessage
  | PairApprovedMessage
  | ReadyMessage
  | PongMessage
  | SttResultMessage
  | ReplyTextMessage
  | TtsStartMessage
  | TtsEndMessage
  | StateMessage
  | ErrorMessage
  | AbortedMessage

export type DeviceProtocolMessage = DeviceToHostMessage | HostToDeviceMessage

const DEVICE_TYPES = new Set([
  'hello',
  'auth',
  'ping',
  'audio_start',
  'audio_end',
  'cancel'
])

const HOST_TYPES = new Set([
  'pair_required',
  'pair_approved',
  'ready',
  'pong',
  'stt_result',
  'reply_text',
  'tts_start',
  'tts_end',
  'state',
  'error',
  'aborted'
])

const STATES = new Set<DeviceState>(['idle', 'listening', 'thinking', 'speaking', 'error'])
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requireString(
  value: unknown,
  field: string,
  { max = 4096, min = 1 }: { max?: number; min?: number } = {}
): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new DeviceProtocolError(`${field} 非法`)
  }
  return value
}

function optionalString(
  value: unknown,
  field: string,
  max = 4096
): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, field, { max, min: 0 })
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw new DeviceProtocolError(`${field} 非法`)
  }
  return value
}

function requirePattern(
  value: unknown,
  field: string,
  pattern: RegExp,
  max = 64
): string {
  if (typeof value !== 'string' || value.length > max || !pattern.test(value)) {
    throw new DeviceProtocolError(`${field} 非法`)
  }
  return value
}

function optionalBoundedInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  const n = requireFiniteNumber(value, field)
  if (!Number.isInteger(n) || n < min || n > max) throw new DeviceProtocolError(`${field} 非法`)
  return n
}

function requireTurnId(value: unknown): string {
  if (typeof value !== 'string' || !TURN_ID_PATTERN.test(value)) {
    throw new DeviceProtocolError('turnId 非法')
  }
  return value
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DeviceProtocolError(`${field} 非法`)
  }
  return value
}

function optionalTs(value: unknown): number | undefined {
  if (value === undefined) return undefined
  return requireFiniteNumber(value, 'ts')
}

function requireBoolean(value: unknown, field: string, optional = false): boolean | undefined {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'boolean') throw new DeviceProtocolError(`${field} 非法`)
  return value
}

/** 解析并校验设备 → 主机的控制消息；非法直接抛 DeviceProtocolError */
export function parseDeviceMessage(raw: unknown): DeviceToHostMessage {
  const value = typeof raw === 'string' ? decodeJson(raw) : raw
  if (!isRecord(value)) throw new DeviceProtocolError('消息必须是 JSON 对象')
  const type = requireString(value.type, 'type', { max: 64 })
  if (!DEVICE_TYPES.has(type)) throw new DeviceProtocolError(`未知的设备消息类型：${type}`)
  switch (type) {
    case 'hello':
      return {
        type: 'hello',
        protocol: requireFiniteNumber(value.protocol, 'protocol'),
        deviceId: requireId(value.deviceId, 'deviceId'),
        ...(optionalString(value.name, 'name', 128) !== undefined
          ? { name: optionalString(value.name, 'name', 128) }
          : {}),
        ...(optionalString(value.firmware, 'firmware', 64) !== undefined
          ? { firmware: optionalString(value.firmware, 'firmware', 64) }
          : {}),
        ...(value.capabilities !== undefined ? { capabilities: parseCapabilities(value.capabilities) } : {}),
        ...(value.pairNonce !== undefined
          ? { pairNonce: requirePattern(value.pairNonce, 'pairNonce', PAIR_NONCE_PATTERN, 64) }
          : {})
      }
    case 'auth':
      return {
        type: 'auth',
        deviceId: requireId(value.deviceId, 'deviceId'),
        token: requireString(value.token, 'token', { max: 512 })
      }
    case 'ping':
      return { type: 'ping', ...(value.ts !== undefined ? { ts: optionalTs(value.ts)! } : {}) }
    case 'audio_start':
      return {
        type: 'audio_start',
        turnId: requireTurnId(value.turnId),
        format: requireString(value.format, 'format', { max: 32 }),
        sampleRate: requireFiniteNumber(value.sampleRate, 'sampleRate'),
        channels: requireFiniteNumber(value.channels, 'channels')
      }
    case 'audio_end':
      return { type: 'audio_end', turnId: requireTurnId(value.turnId) }
    case 'cancel':
      return {
        type: 'cancel',
        ...(value.turnId !== undefined ? { turnId: requireTurnId(value.turnId) } : {}),
        ...(value.reason !== undefined ? { reason: requireString(value.reason, 'reason', { max: 128 }) } : {})
      }
  }
  throw new DeviceProtocolError('不可达')
}

/** 解析并校验主机 → 设备的控制消息 */
export function parseHostMessage(raw: unknown): HostToDeviceMessage {
  const value = typeof raw === 'string' ? decodeJson(raw) : raw
  if (!isRecord(value)) throw new DeviceProtocolError('消息必须是 JSON 对象')
  const type = requireString(value.type, 'type', { max: 64 })
  if (!HOST_TYPES.has(type)) throw new DeviceProtocolError(`未知的主机消息类型：${type}`)
  switch (type) {
    case 'pair_required':
      return {
        type: 'pair_required',
        ...(value.deviceId !== undefined ? { deviceId: requireId(value.deviceId, 'deviceId') } : {}),
        ...(value.challenge !== undefined
          ? { challenge: requirePattern(value.challenge, 'challenge', PAIR_NONCE_PATTERN, 64) }
          : {}),
        ...(value.code !== undefined
          ? { code: requirePattern(value.code, 'code', PAIR_CODE_PATTERN, 6) }
          : {}),
        ...(value.codeTtlSec !== undefined
          ? { codeTtlSec: optionalBoundedInt(value.codeTtlSec, 'codeTtlSec', 1, 3600)! }
          : {})
      }
    case 'pair_approved':
      return {
        type: 'pair_approved',
        token: requireString(value.token, 'token', { max: 512 }),
        ...(value.deviceId !== undefined ? { deviceId: requireId(value.deviceId, 'deviceId') } : {}),
        ...(value.challenge !== undefined
          ? { challenge: requirePattern(value.challenge, 'challenge', PAIR_NONCE_PATTERN, 64) }
          : {})
      }
    case 'ready':
      return {
        type: 'ready',
        protocol: requireFiniteNumber(value.protocol, 'protocol'),
        ...(value.deviceId !== undefined ? { deviceId: requireId(value.deviceId, 'deviceId') } : {}),
        ...(optionalString(value.hostVersion, 'hostVersion', 64) !== undefined
          ? { hostVersion: optionalString(value.hostVersion, 'hostVersion', 64) }
          : {})
      }
    case 'pong':
      return { type: 'pong', ...(value.ts !== undefined ? { ts: optionalTs(value.ts)! } : {}) }
    case 'stt_result':
      return {
        type: 'stt_result',
        turnId: requireTurnId(value.turnId),
        text: requireString(value.text, 'text', { max: 16_000, min: 0 })
      }
    case 'reply_text':
      return {
        type: 'reply_text',
        turnId: requireTurnId(value.turnId),
        text: requireString(value.text, 'text', { max: 16_000, min: 0 }),
        ...(value.emotion !== undefined
          ? { emotion: requireString(value.emotion, 'emotion', { max: 64, min: 0 }) }
          : {}),
        ...(value.blocked !== undefined ? { blocked: requireBoolean(value.blocked, 'blocked') } : {})
      }
    case 'tts_start':
      return {
        type: 'tts_start',
        turnId: requireTurnId(value.turnId),
        format: requireString(value.format, 'format', { max: 32 }),
        sampleRate: requireFiniteNumber(value.sampleRate, 'sampleRate'),
        channels: requireFiniteNumber(value.channels, 'channels')
      }
    case 'tts_end':
      return { type: 'tts_end', turnId: requireTurnId(value.turnId) }
    case 'state':
      if (typeof value.state !== 'string' || !STATES.has(value.state as DeviceState)) {
        throw new DeviceProtocolError('state 非法')
      }
      return {
        type: 'state',
        state: value.state as DeviceState,
        ...(value.turnId !== undefined ? { turnId: requireTurnId(value.turnId) } : {})
      }
    case 'error': {
      const code = requireString(value.code, 'code', { max: 64 })
      if (!ERROR_CODE_RE.test(code)) throw new DeviceProtocolError('error code 非法')
      return {
        type: 'error',
        code: code as DeviceErrorCode,
        ...(value.message !== undefined
          ? { message: requireString(value.message, 'message', { max: 512, min: 0 }) }
          : {}),
        ...(value.retryable !== undefined
          ? { retryable: requireBoolean(value.retryable, 'retryable') }
          : {}),
        ...(value.retryAfterSec !== undefined
          ? { retryAfterSec: optionalBoundedInt(value.retryAfterSec, 'retryAfterSec', 1, 3600)! }
          : {}),
        ...(value.turnId !== undefined ? { turnId: requireTurnId(value.turnId) } : {})
      }
    }
    case 'aborted':
      return { type: 'aborted', turnId: requireTurnId(value.turnId) }
  }
  throw new DeviceProtocolError('不可达')
}

function parseCapabilities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16) throw new DeviceProtocolError('capabilities 非法')
  return value.map((item) => requireString(item, 'capabilities[]', { max: 64 }))
}

function decodeJson(raw: string): unknown {
  if (new TextEncoder().encode(raw).byteLength > DEVICE_MAX_CONTROL_BYTES) {
    throw new DeviceProtocolError('控制消息超过 16KB 上限')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new DeviceProtocolError('控制消息不是合法 JSON')
  }
}

/** 序列化控制消息；也检查体积上限 */
export function encodeMessage(message: DeviceProtocolMessage): string {
  const text = JSON.stringify(message)
  if (new TextEncoder().encode(text).byteLength > DEVICE_MAX_CONTROL_BYTES) {
    throw new DeviceProtocolError('控制消息超过 16KB 上限')
  }
  return text
}

export type FrameKind = 'json' | 'pcm'

export const FRAME_KIND_JSON = 0
export const FRAME_KIND_PCM = 1

function kindToByte(kind: FrameKind): number {
  return kind === 'json' ? FRAME_KIND_JSON : FRAME_KIND_PCM
}

function byteToKind(byte: number): FrameKind {
  if (byte === FRAME_KIND_JSON) return 'json'
  if (byte === FRAME_KIND_PCM) return 'pcm'
  throw new DeviceProtocolError(`未知的帧类型：${byte}`)
}

/**
 * USB CDC 组帧：4 字节大端载荷长度（不含头） + 1 字节类型 + 载荷。
 * 云中继/WS 不强制套此帧；设备与宿主的串口传输使用它。
 */
export function encodeSerialFrame(kind: FrameKind, payload: Uint8Array): Uint8Array {
  if (!(payload instanceof Uint8Array)) throw new DeviceProtocolError('payload 必须是字节数组')
  if (payload.byteLength > DEVICE_MAX_FRAME_BYTES) {
    throw new DeviceProtocolError('单帧超过 64KB 上限')
  }
  const out = new Uint8Array(5 + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, payload.byteLength, false)
  out[4] = kindToByte(kind)
  out.set(payload, 5)
  return out
}

export interface DecodedFrame {
  kind: FrameKind
  payload: Uint8Array
}

/** 串口字节流拆帧器：允许任意分片/粘包，超限或坏类型直接抛错并 reset 由调用方决定 */
export class SerialFrameDecoder {
  private pending: Uint8Array = new Uint8Array(0)

  push(chunk: Uint8Array): DecodedFrame[] {
    if (!(chunk instanceof Uint8Array)) throw new DeviceProtocolError('chunk 必须是字节数组')
    if (chunk.byteLength === 0) return []
    const merged = new Uint8Array(this.pending.byteLength + chunk.byteLength)
    merged.set(this.pending, 0)
    merged.set(chunk, this.pending.byteLength)
    const frames: DecodedFrame[] = []
    let offset = 0
    while (merged.byteLength - offset >= 5) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset, merged.byteLength - offset)
      const length = view.getUint32(0, false)
      if (length > DEVICE_MAX_FRAME_BYTES) {
        this.pending = new Uint8Array(0)
        throw new DeviceProtocolError('单帧超过 64KB 上限')
      }
      const kind = byteToKind(merged[offset + 4])
      const total = 5 + length
      if (merged.byteLength - offset < total) break
      frames.push({ kind, payload: merged.slice(offset + 5, offset + total) })
      offset += total
    }
    this.pending = offset === 0 ? merged : merged.slice(offset)
    return frames
  }

  reset(): void {
    this.pending = new Uint8Array(0)
  }
}

/** 把 PCM 切成 20–40ms 小块的纯函数，供 TTS/模拟器复用 */
export function splitPcmChunks(
  pcm: Uint8Array,
  chunkBytes = DEVICE_AUDIO_CHUNK_BYTES
): Uint8Array[] {
  if (!(pcm instanceof Uint8Array)) throw new DeviceProtocolError('pcm 必须是字节数组')
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > DEVICE_MAX_CHUNK_BYTES) {
    throw new DeviceProtocolError('chunkBytes 必须在 1..4096 之间')
  }
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < pcm.byteLength; offset += chunkBytes) {
    chunks.push(pcm.slice(offset, offset + chunkBytes))
  }
  return chunks
}
