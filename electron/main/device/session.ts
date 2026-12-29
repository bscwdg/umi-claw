// electron/main/device/session.ts —— 单设备连接的业务会话（传输无关，P1 核心）
//
// 负责鉴权门控、音频回合、STT→聊天→TTS 编排、取消/断线/半双工；不 import electron/ws。
// 传输层（WS/串口/云中继）只负责把文本/二进制帧送进 handleJson/handlePcm。
// 语音、聊天、TTS 全部由注入的 pipeline 提供，设备桥不复制角色模块逻辑。

import {
  DEVICE_AUDIO_FORMAT,
  DEVICE_CHANNELS,
  DEVICE_MAX_AUDIO_BYTES,
  DEVICE_MAX_CHUNK_BYTES,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SAMPLE_RATE,
  DeviceProtocolError,
  encodeMessage,
  parseDeviceMessage,
  splitPcmChunks,
  type DeviceState,
  type HostToDeviceMessage
} from './protocol'
import {
  DeviceBridgeError,
  deviceErrorMessage,
  deviceRetryable,
  toDeviceBridgeError,
  type DeviceErrorStage
} from './errors'
import type { DevicePairingPolicy } from './pairing'

export interface DeviceVoiceReply {
  text: string
  emotion?: string
  blocked?: boolean
  aborted?: boolean
}

export interface DeviceVoiceChatHandle {
  done: Promise<DeviceVoiceReply>
  cancel: () => void
}

export interface DeviceVoicePipeline {
  transcribe: (pcm: Uint8Array) => Promise<{ text: string }>
  chat: (text: string) => DeviceVoiceChatHandle
  /**
   * 返回 null 表示不朗读：用户关闭大肥鱼语音，或回复剔除括号动作/标点/emoji 后
   * 没有可朗读文本；两种都只发 reply_text 后回 idle，不发 tts_* 也不报错。
   */
  synthesize: (
    text: string,
    options?: { signal?: AbortSignal }
  ) => Promise<{ pcm: Uint8Array; sampleRate: number } | null>
}

export interface DeviceSessionTransport {
  sendJson: (message: HostToDeviceMessage) => boolean | void
  sendPcm: (chunk: Uint8Array) => void
  /** 协议要求的关闭（鉴权失败/超大帧）；传输层可选实现 */
  close?: () => void
}

export interface DeviceSessionOptions {
  pairing: DevicePairingPolicy
  pipeline: DeviceVoicePipeline
  transport: DeviceSessionTransport
  hostVersion?: string
  /** 未鉴权连接等待配对/鉴权的上限；到点关闭让设备重连重新登记（默认 5 分钟） */
  pairingTimeoutMs?: number
  maxAudioBytes?: number
  logger?: (message: string) => void
}

interface ActiveTurn {
  turnId: string
  chunks: Uint8Array[]
  bytes: number
  abort: AbortController
  chatCancel: (() => void) | null
  processing: boolean
  finished: boolean
}

/** reply_text 文本的 JSON 字节预算（留出 turnId/emotion/字段名与 16KB 控制帧余量） */
const MAX_REPLY_JSON_BYTES = 12_000

/**
 * 按 JSON 转义后的 UTF-8 字节数截断回复文本：
 * - 用 for..of 按码点遍历，避免把 emoji/surrogate pair 切成孤立代理；
 * - 控制字符按 JSON 转义后的长度计，保证 reply_text 不超 16KB 控制帧；
 * - 截断后尽量补 '…'（放不下就不补）。
 */
function truncateReplyForControlFrame(text: string): string {
  const encoder = new TextEncoder()
  const encodedLength = (padding: string): number =>
    encoder.encode(JSON.stringify(padding).slice(1, -1)).byteLength
  let used = 0
  let out = ''
  for (const ch of text) {
    const size = encodedLength(ch)
    if (used + size > MAX_REPLY_JSON_BYTES) break
    out += ch
    used += size
  }
  if (out.length === text.length) return text
  const ellipsis = '…'
  if (used + encodedLength(ellipsis) <= MAX_REPLY_JSON_BYTES) return `${out}${ellipsis}`
  return out
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export class DeviceSession {
  private readonly options: DeviceSessionOptions
  private deviceId: string | null = null
  private deviceName: string | null = null
  private firmware: string | null = null
  private authenticated = false
  private closed = false
  private active: ActiveTurn | null = null
  private authTimer: NodeJS.Timeout | null = null

  constructor(options: DeviceSessionOptions) {
    this.options = options
  }

  /** 传输层送来的 JSON 控制消息；非法消息回 PROTOCOL_ERROR 并关闭会话，不抛出到事件循环 */
  async handleJson(raw: string): Promise<void> {
    if (this.closed) return
    let message
    try {
      message = parseDeviceMessage(raw)
    } catch (error) {
      this.logger(
        `[device] 丢弃非法控制消息: ${
          error instanceof DeviceProtocolError ? error.message : String(error)
        }`
      )
      this.sendError('PROTOCOL_ERROR')
      this.closeTransport()
      this.dispose()
      return
    }

    switch (message.type) {
      case 'hello': {
        if (this.active) {
          this.sendError('PROTOCOL_ERROR')
          return
        }
        if (message.protocol !== DEVICE_PROTOCOL_VERSION) {
          this.sendError('PROTOCOL_ERROR')
          return
        }
        this.deviceId = message.deviceId
        this.deviceName = message.name ?? null
        this.firmware = message.firmware ?? null
        this.authenticated = false
        const awaitingApproval = this.options.pairing.isAwaitingApproval?.(message.deviceId) ?? false
        if (!this.options.pairing.isPaired(message.deviceId) && !awaitingApproval) {
          if (
            !this.options.pairing.registerPending(message.deviceId, {
              ...(message.name ? { name: message.name } : {}),
              ...(message.firmware ? { firmware: message.firmware } : {})
            })
          ) {
            this.sendError('RATE_LIMITED')
            return
          }
          this.sendJson({ type: 'pair_required', deviceId: message.deviceId })
        } else if (awaitingApproval) {
          // 设备在收到 pair_approved 后断线重连：重发同一批准 token（仅内存持有）
          const token = this.options.pairing.getApprovalToken?.(message.deviceId) ?? null
          if (token) {
            this.sendJson({ type: 'pair_approved', deviceId: message.deviceId, token })
          }
        }
        this.scheduleAuthTimeout()
        return
      }
      case 'auth': {
        if (!this.deviceId || message.deviceId !== this.deviceId) {
          this.failAuth()
          return
        }
        if (!this.options.pairing.verify(message.deviceId, message.token)) {
          this.failAuth()
          return
        }
        this.authenticated = true
        this.clearAuthTimer()
        this.sendJson({
          type: 'ready',
          protocol: DEVICE_PROTOCOL_VERSION,
          deviceId: message.deviceId,
          ...(this.options.hostVersion ? { hostVersion: this.options.hostVersion } : {})
        })
        return
      }
      case 'ping': {
        this.sendJson({ type: 'pong', ...(message.ts !== undefined ? { ts: message.ts } : {}) })
        return
      }
      case 'audio_start': {
        if (!this.authenticated) {
          this.failAuth(message.turnId)
          return
        }
        if (this.active) {
          this.sendError('BUSY', message.turnId)
          return
        }
        if (
          message.format !== DEVICE_AUDIO_FORMAT ||
          message.sampleRate !== DEVICE_SAMPLE_RATE ||
          message.channels !== DEVICE_CHANNELS
        ) {
          this.sendError('AUDIO_FORMAT_UNSUPPORTED', message.turnId)
          return
        }
        this.active = {
          turnId: message.turnId,
          chunks: [],
          bytes: 0,
          abort: new AbortController(),
          chatCancel: null,
          processing: false,
          finished: false
        }
        this.sendState('listening', message.turnId)
        return
      }
      case 'audio_end': {
        const turn = this.active
        if (!turn || turn.turnId !== message.turnId || turn.processing) {
          this.sendError('PROTOCOL_ERROR', message.turnId)
          return
        }
        if (turn.bytes % 2 !== 0) {
          this.failActive(
            turn,
            new DeviceBridgeError(
              'AUDIO_FORMAT_UNSUPPORTED',
              deviceErrorMessage('AUDIO_FORMAT_UNSUPPORTED')
            )
          )
          return
        }
        turn.processing = true
        this.sendState('thinking', turn.turnId)
        const pcm = concatChunks(turn.chunks, turn.bytes)
        turn.chunks = []
        void this.runTurn(turn, pcm)
        return
      }
      case 'cancel': {
        if (this.active && (!message.turnId || this.active.turnId === message.turnId)) {
          this.cancelActive()
          return
        }
        if (this.active && message.turnId && message.turnId !== this.active.turnId) {
          this.sendError('PROTOCOL_ERROR', message.turnId)
          return
        }
        this.sendState('idle')
        return
      }
    }
  }

  /** 设备列表/服务层查询当前连接的设备身份（未收到 hello 时返回 null） */
  getDeviceInfo(): {
    deviceId: string | null
    name?: string
    firmware?: string
    authenticated: boolean
  } {
    return {
      deviceId: this.deviceId,
      ...(this.deviceName ? { name: this.deviceName } : {}),
      ...(this.firmware ? { firmware: this.firmware } : {}),
      authenticated: this.authenticated
    }
  }

  /** 主机批准后把一次性 token 下发给当前仍在等配对的设备（不落日志） */
  sendPairApproved(token: string): boolean {
    if (this.closed || this.authenticated || !this.deviceId) return false
    return this.sendJson({ type: 'pair_approved', deviceId: this.deviceId, token })
  }

  /** 传输层送来的二进制 PCM 块（只允许在 audio_start 与 audio_end 之间） */
  handlePcm(chunk: Uint8Array): void {
    if (this.closed) return
    if (!(chunk instanceof Uint8Array)) return
    const turn = this.active
    // 未鉴权、未开始录音或回合已进入处理阶段：丢弃，不把非法字节堆进内存
    if (!this.authenticated || !turn || turn.processing) return
    if (chunk.byteLength === 0) return
    if (chunk.byteLength % 2 !== 0) {
      this.failActive(
        turn,
        new DeviceBridgeError(
          'AUDIO_FORMAT_UNSUPPORTED',
          deviceErrorMessage('AUDIO_FORMAT_UNSUPPORTED')
        )
      )
      return
    }
    if (chunk.byteLength > DEVICE_MAX_CHUNK_BYTES) {
      this.failActive(
        turn,
        new DeviceBridgeError('AUDIO_TOO_LARGE', deviceErrorMessage('AUDIO_TOO_LARGE'))
      )
      return
    }
    const maxAudioBytes = this.options.maxAudioBytes ?? DEVICE_MAX_AUDIO_BYTES
    if (turn.bytes + chunk.byteLength > maxAudioBytes) {
      this.failActive(
        turn,
        new DeviceBridgeError('AUDIO_TOO_LONG', deviceErrorMessage('AUDIO_TOO_LONG'))
      )
      return
    }
    turn.chunks.push(chunk.slice())
    turn.bytes += chunk.byteLength
  }

  /** 设备断线/宿主停用：中止在途回合，之后不再发送任何帧 */
  dispose(): void {
    if (this.closed) return
    this.clearAuthTimer()
    const turn = this.active
    if (turn) {
      turn.finished = true
      this.active = null
      turn.chatCancel?.()
      turn.chatCancel = null
      turn.abort.abort()
    }
    this.closed = true
  }

  /** 传输层发现单帧超过 64KB 时调用：先回 PROTOCOL_ERROR，再关闭连接 */
  handleOversizeFrame(): void {
    if (this.closed) return
    this.sendError('PROTOCOL_ERROR')
    this.closeTransport()
    this.dispose()
  }

  private async runTurn(turn: ActiveTurn, pcm: Uint8Array): Promise<void> {
    let stage: DeviceErrorStage = 'stt'
    try {
      const stt = await this.options.pipeline.transcribe(pcm)
      if (!this.isCurrent(turn)) return
      const text = String(stt?.text ?? '').trim()
      if (!text) {
        this.failActive(
          turn,
          new DeviceBridgeError('STT_NO_SPEECH', deviceErrorMessage('STT_NO_SPEECH'), true)
        )
        return
      }
      this.sendJson({ type: 'stt_result', turnId: turn.turnId, text })

      stage = 'chat'
      const chat = this.options.pipeline.chat(text)
      turn.chatCancel = chat.cancel
      if (!this.isCurrent(turn)) {
        chat.cancel()
        return
      }
      const reply = await chat.done
      if (!this.isCurrent(turn)) return
      if (reply.aborted) {
        this.finishAborted(turn)
        return
      }
      const replyText = truncateReplyForControlFrame(String(reply.text ?? ''))
      this.sendJson({
        type: 'reply_text',
        turnId: turn.turnId,
        text: replyText,
        ...(reply.emotion !== undefined ? { emotion: reply.emotion } : {}),
        ...(reply.blocked !== undefined ? { blocked: reply.blocked } : {})
      })

      stage = 'tts'
      const audio = await this.options.pipeline.synthesize(replyText, {
        signal: turn.abort.signal
      })
      if (!this.isCurrent(turn)) return
      if (audio === null) {
        this.finishActive(turn)
        return
      }
      if (audio.sampleRate !== DEVICE_SAMPLE_RATE) {
        throw new DeviceBridgeError(
          'TTS_FORMAT_UNSUPPORTED',
          deviceErrorMessage('TTS_FORMAT_UNSUPPORTED')
        )
      }
      if (audio.pcm.byteLength % 2 !== 0) {
        throw new DeviceBridgeError(
          'TTS_FORMAT_UNSUPPORTED',
          deviceErrorMessage('TTS_FORMAT_UNSUPPORTED')
        )
      }
      this.sendState('speaking', turn.turnId)
      this.sendJson({
        type: 'tts_start',
        turnId: turn.turnId,
        format: DEVICE_AUDIO_FORMAT,
        sampleRate: DEVICE_SAMPLE_RATE,
        channels: DEVICE_CHANNELS
      })
      for (const chunk of splitPcmChunks(audio.pcm)) {
        if (!this.isCurrent(turn)) return
        this.sendPcm(chunk)
      }
      if (!this.isCurrent(turn)) return
      this.sendJson({ type: 'tts_end', turnId: turn.turnId })
      this.finishActive(turn)
    } catch (error) {
      if (!this.isCurrent(turn)) return
      this.failActive(turn, toDeviceBridgeError(error, stage))
    }
  }

  private isCurrent(turn: ActiveTurn): boolean {
    return !this.closed && this.active === turn && !turn.finished
  }

  private finishActive(turn: ActiveTurn): void {
    if (!this.isCurrent(turn)) return
    turn.finished = true
    turn.chatCancel = null
    this.active = null
    this.sendState('idle', turn.turnId)
  }

  private finishAborted(turn: ActiveTurn): void {
    if (!this.isCurrent(turn)) return
    turn.finished = true
    turn.chatCancel = null
    this.active = null
    this.sendAborted(turn.turnId)
    this.sendState('idle', turn.turnId)
  }

  private failActive(turn: ActiveTurn, error: DeviceBridgeError): void {
    if (!this.isCurrent(turn)) return
    turn.finished = true
    this.active = null
    turn.chatCancel = null
    turn.abort.abort()
    this.sendError(error.code, turn.turnId, error.message)
    this.sendState('idle', turn.turnId)
  }

  private failAuth(turnId?: string): void {
    this.authenticated = false
    this.sendError('AUTH_FAILED', turnId)
    this.closeTransport()
    this.dispose()
  }

  private closeTransport(): void {
    try {
      this.options.transport.close?.()
    } catch {
      /* 关闭失败由传输层 close 事件兜底 */
    }
  }

  private cancelActive(): void {
    const turn = this.active
    if (!turn) return
    turn.finished = true
    this.active = null
    turn.chatCancel?.()
    turn.chatCancel = null
    turn.abort.abort()
    this.sendAborted(turn.turnId)
    this.sendState('idle', turn.turnId)
  }

  private sendError(
    code: Parameters<typeof deviceErrorMessage>[0],
    turnId?: string,
    message = deviceErrorMessage(code)
  ): void {
    this.sendJson({
      type: 'error',
      code,
      message,
      retryable: deviceRetryable(code),
      ...(turnId !== undefined ? { turnId } : {})
    })
  }

  private sendState(state: DeviceState, turnId?: string): void {
    this.sendJson({ type: 'state', state, ...(turnId !== undefined ? { turnId } : {}) })
  }

  private sendAborted(turnId: string): void {
    this.sendJson({ type: 'aborted', turnId })
  }

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer)
      this.authTimer = null
    }
  }

  private scheduleAuthTimeout(): void {
    this.clearAuthTimer()
    const timeoutMs = this.options.pairingTimeoutMs ?? 5 * 60 * 1000
    if (!(timeoutMs > 0)) return
    this.authTimer = setTimeout(() => {
      this.authTimer = null
      if (this.closed || this.authenticated) return
      this.logger('[device] 等待设备鉴权超时，关闭连接')
      this.closeTransport()
      this.dispose()
    }, timeoutMs)
    this.authTimer.unref?.()
  }

  private sendJson(message: HostToDeviceMessage): boolean {
    if (this.closed) return false
    try {
      // 先校验体积再交给传输层，避免超大的控制消息已经发出后才发现
      encodeMessage(message)
      return this.options.transport.sendJson(message) !== false
    } catch (error) {
      this.logger(`[device] 发送控制消息失败: ${(error as Error)?.message ?? String(error)}`)
      return false
    }
  }

  private sendPcm(chunk: Uint8Array): void {
    if (this.closed) return
    try {
      this.options.transport.sendPcm(chunk)
    } catch (error) {
      this.logger(`[device] 发送音频失败: ${(error as Error)?.message ?? String(error)}`)
    }
  }

  private logger(message: string): void {
    try {
      this.options.logger?.(message)
    } catch {
      /* 日志失败不影响会话 */
    }
  }
}

export function createDeviceSession(options: DeviceSessionOptions): DeviceSession {
  return new DeviceSession(options)
}
