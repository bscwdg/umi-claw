// electron/main/fish/voice/core/stt.ts —— 入站语音转文字（豆包 ASR 2.0 单向流式）
//
// 为什么自己实现 WebSocket：仓里没有 ws 依赖，Electron main 的 Node 也没有「带自定义 Header 的
// 全局 WebSocket」。这里用 node:https 的 upgrade 事件完成握手 + 手写最小帧编解码，只依赖内置模块；
// 协议细节（4 字节头 / payload size / full client request / audio-only / full server response）
// 见豆包「大模型流式语音识别」文档，鉴权复用语音页的同一把火山 Key（X-Api-Key）。
//
// 纯逻辑（encode*/parse*）直接可单测；网络层通过 injectable connect 注入假 socket，验收不联网。

import { createHash, randomUUID } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { VOICE_ERROR_CODES, VoiceError } from './errors'

export const STT_DEFAULT_ENDPOINT =
  'wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_nostream'
export const STT_DEFAULT_RESOURCE = 'volc.seedasr.sauc.duration'
export const STT_SAMPLE_RATE = 16000
export const STT_TIMEOUT_MS = 30_000
/** 单向流式建议单包 100–200ms；16k/16bit/单声道 ≈ 6400B/200ms */
const STT_CHUNK_BYTES = 6400

const MSG_FULL_CLIENT = 0x1
const MSG_AUDIO_ONLY = 0x2
const MSG_FULL_SERVER = 0x9
const MSG_ERROR = 0xf

/** 发送帧头：version=1、header size=4、message type、flags、serialization、compression */
function encodeHeader(messageType: number, flags: number, serialization: number): Uint8Array {
  return new Uint8Array([0x11, (messageType << 4) | (flags & 0x0f), serialization << 4, 0x00])
}

function writeUint32(value: number): Uint8Array {
  const out = new Uint8Array(4)
  const view = new DataView(out.buffer)
  view.setUint32(0, value, false)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** full client request：4B 头 + 4B payload size + JSON（不压缩） */
export function encodeFullClientRequest(payload: Record<string, unknown>): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(payload))
  return concatBytes(encodeHeader(MSG_FULL_CLIENT, 0, 1), writeUint32(json.length), json)
}

/** audio-only request：flags=2 表示最后一包（负包） */
export function encodeAudioFrame(pcm: Uint8Array, last: boolean): Uint8Array {
  return concatBytes(encodeHeader(MSG_AUDIO_ONLY, last ? 2 : 0, 0), writeUint32(pcm.length), pcm)
}

export interface ParsedSttFrame {
  kind: 'result' | 'error' | 'other'
  text?: string
  final: boolean
  code?: number
  message?: string
}

/** 解析服务端二进制帧（支持 full server response / error message） */
export function parseServerFrame(payload: Uint8Array): ParsedSttFrame {
  if (payload.length < 4) return { kind: 'other', final: false }
  const messageType = (payload[1] >> 4) & 0x0f
  const flags = payload[1] & 0x0f
  if (messageType === MSG_ERROR) {
    if (payload.length < 12) return { kind: 'error', final: true, message: 'STT 错误帧过短' }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
    const code = view.getUint32(4, false)
    const size = view.getUint32(8, false)
    const body = payload.subarray(12, Math.min(12 + size, payload.length))
    let message = ''
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { message?: unknown; error?: unknown }
      message = String(parsed.message ?? parsed.error ?? '')
    } catch {
      message = new TextDecoder().decode(body)
    }
    return { kind: 'error', final: true, code, message }
  }
  if (messageType !== MSG_FULL_SERVER) return { kind: 'other', final: false }
  const hasSequence = (flags & 0x1) !== 0
  const final = (flags & 0x2) !== 0 || (flags & 0x3) === 0x3
  const sizeOffset = hasSequence ? 8 : 4
  if (payload.length < sizeOffset + 4) return { kind: 'other', final: false }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const size = view.getUint32(sizeOffset, false)
  const body = payload.subarray(sizeOffset + 4, Math.min(sizeOffset + 4 + size, payload.length))
  let text = ''
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as {
      result?: { text?: unknown } | Array<{ text?: unknown }>
    }
    if (Array.isArray(parsed.result)) {
      text = parsed.result
        .map((item) => (typeof item?.text === 'string' ? item.text : ''))
        .join('')
    } else if (parsed.result && typeof parsed.result.text === 'string') {
      text = parsed.result.text
    }
  } catch {
    return { kind: 'other', final }
  }
  return { kind: 'result', text: text.trim(), final }
}

/** 一帧的完整 WebSocket 数据（客户端必须 mask） */
export function encodeWsFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const mask = new Uint8Array([0x12, 0x34, 0x56, 0x78])
  let header: Uint8Array
  if (payload.length < 126) {
    header = new Uint8Array([0x80 | opcode, 0x80 | payload.length])
  } else if (payload.length < 65536) {
    header = new Uint8Array([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  } else {
    const len = payload.length
    header = new Uint8Array([0x80 | opcode, 0x80 | 127, 0, 0, 0, 0, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])
  }
  const masked = new Uint8Array(payload.length)
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i % 4]
  return concatBytes(header, mask, masked)
}

export interface DecodedWsFrame {
  opcode: number
  payload: Uint8Array
}

export function decodeWsFrames(buffer: Uint8Array): { frames: DecodedWsFrame[]; rest: Uint8Array } {
  const frames: DecodedWsFrame[] = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]
    const b1 = buffer[offset + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buffer.length) break
      len = (buffer[pos] << 8) | buffer[pos + 1]
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break
      const view = new DataView(buffer.buffer, buffer.byteOffset + pos, 8)
      len = Number(view.getBigUint64(0, false))
      pos += 8
    }
    const maskBytes = masked ? buffer.subarray(pos, pos + 4) : null
    if (masked) pos += 4
    if (pos + len > buffer.length) break
    const payload = buffer.subarray(pos, pos + len)
    frames.push({
      opcode,
      payload: maskBytes
        ? payload.map((byte, index) => byte ^ maskBytes[index % 4])
        : new Uint8Array(payload)
    })
    offset = pos + len
  }
  return { frames, rest: buffer.subarray(offset) }
}

export interface SttSocketHandlers {
  onMessage: (data: Uint8Array) => void
  onError: (error: Error) => void
  onClose: () => void
}

export interface SttSocket {
  send: (data: Uint8Array) => void
  close: () => void
  handlers: SttSocketHandlers
}

export interface SttConnectOptions {
  url: string
  headers: Record<string, string>
}

export type SttConnect = (options: SttConnectOptions) => Promise<SttSocket>

/** 默认网络层：https upgrade 握手 + 最小 WebSocket 帧。失败抛 VOICE_PROVIDER_ERROR。 */
/** RFC6455 握手 accept：sha1(key + GUID) base64（导出便于单测；连接时也用它校验服务端） */
export function webSocketAccept(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
}
export const connectDoubaoStt: SttConnect = async ({ url, headers }) => {
  const wsUrl = new URL(url)
  const key = randomUUID()
  const expectedAccept = webSocketAccept(key)
  return await new Promise<SttSocket>((resolve, reject) => {
    const req = httpsRequest({
      protocol: 'https:',
      hostname: wsUrl.hostname,
      port: wsUrl.port || 443,
      path: `${wsUrl.pathname}${wsUrl.search}`,
      method: 'GET',
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key
      }
    })
    req.on('upgrade', (res, socket, head) => {
      // 握手校验：Sec-WebSocket-Accept 不符 = 中间人/代理错误，不能把音频发过去
      if (String(res.headers['sec-websocket-accept'] ?? '') !== expectedAccept) {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
        reject(new VoiceError(VOICE_ERROR_CODES.PROVIDER_ERROR, 'STT WebSocket 握手校验失败'))
        return
      }
      const headBytes = new Uint8Array(head?.byteLength ?? 0)
      if (head?.byteLength) headBytes.set(head)
      let buffer: Uint8Array<ArrayBuffer> = headBytes
      const handlers: SttSocketHandlers = {
        onMessage: () => undefined,
        onError: () => undefined,
        onClose: () => undefined
      }
      const flush = (): void => {
        const { frames, rest } = decodeWsFrames(buffer)
        buffer = new Uint8Array(rest)
        for (const frame of frames) {
          if (frame.opcode === 0x8) {
            handlers.onClose()
            return
          }
          if (frame.opcode === 0x9) {
            socket.write(encodeWsFrame(0xa, frame.payload))
            continue
          }
          if (frame.opcode === 0x1 || frame.opcode === 0x2) handlers.onMessage(frame.payload)
        }
      }
      socket.on('data', (chunk: Buffer) => {
        const copy = new Uint8Array(chunk.byteLength)
        copy.set(chunk)
        buffer = concatBytes(buffer, copy)
        flush()
      })
      socket.on('error', (error: Error) => handlers.onError(error))
      socket.on('close', () => handlers.onClose())
      resolve({
        handlers,
        send: (data) => socket.write(encodeWsFrame(0x2, data)),
        close: () => {
          try {
            socket.end()
          } catch {
            /* ignore */
          }
        }
      })
    })
    // 401/403/429 等：服务端回普通 HTTP 响应而不是 101，必须立刻失败（否则永久挂起）
    req.on('response', (res) => {
      try {
        res.resume()
      } catch {
        /* ignore */
      }
      reject(
        new VoiceError(
          VOICE_ERROR_CODES.PROVIDER_ERROR,
          `STT WebSocket 握手失败（HTTP ${res.statusCode ?? 0}）`
        )
      )
    })
    req.setTimeout(15_000, () => {
      req.destroy()
      reject(new VoiceError(VOICE_ERROR_CODES.TIMEOUT, 'STT WebSocket 握手超时'))
    })
    req.on('error', (error: Error) => {
      reject(new VoiceError(VOICE_ERROR_CODES.EXTERNAL_UNREACHABLE, `STT 连接失败: ${error.message}`))
    })
    req.end()
  })
}

export interface TranscribePcmInput {
  apiKey: string
  endpoint: string
  resourceId: string
  pcm: Uint8Array
  sampleRate?: number
  language?: string
  timeoutMs?: number
  connect?: SttConnect
  /** 测试/提速用：包间等待；默认 0（单向流式对包间隔不敏感，真实网络受背压约束） */
  chunkDelayMs?: number
  logger?: (message: string) => void
}

/** 单向流式转写：连接 → full client request → 分片音频 → 负包 → 等最终结果 */
export async function transcribeDoubaoPcm(input: TranscribePcmInput): Promise<string> {
  if (!input.apiKey) {
    throw new VoiceError(VOICE_ERROR_CODES.KEY_REQUIRED, 'STT 需要先配置语音 Key')
  }
  if (!input.pcm || input.pcm.length === 0) {
    throw new VoiceError(VOICE_ERROR_CODES.INVALID_INPUT, '没有可识别的音频')
  }
  const connect = input.connect ?? connectDoubaoStt
  const endpoint = input.endpoint || STT_DEFAULT_ENDPOINT
  const resourceId = input.resourceId || STT_DEFAULT_RESOURCE
  const headers: Record<string, string> = {
    'X-Api-Key': input.apiKey,
    'X-Api-Resource-Id': resourceId,
    'X-Api-Connect-Id': randomUUID()
  }
  const timeoutMs = input.timeoutMs ?? STT_TIMEOUT_MS
  // 连接本身也要受总超时约束：401/403/429 等场景服务端会回普通 HTTP 响应而非 upgrade，
  // 只等 upgrade/error 会让 promise 永久挂起（用户看到「正在听…」不降级）。
  let timedOut = false
  let connectTimer: NodeJS.Timeout | null = null
  const socket = await Promise.race([
    connect({ url: endpoint, headers }),
    new Promise<never>((_resolve, rejectConnect) => {
      connectTimer = setTimeout(() => {
        timedOut = true
        rejectConnect(new VoiceError(VOICE_ERROR_CODES.TIMEOUT, `STT 连接超时（>${timeoutMs}ms）`))
      }, timeoutMs)
    })
  ]).finally(() => {
    if (connectTimer) clearTimeout(connectTimer)
  })
  if (timedOut) {
    try {
      socket.close()
    } catch {
      /* ignore */
    }
  }
  return await new Promise<string>((resolve, reject) => {
    let settled = false
    let latestText = ''
    let finalSeen = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* ignore */
      }
      if (error) reject(error)
      else if (latestText.trim()) resolve(latestText.trim())
      else reject(new VoiceError(VOICE_ERROR_CODES.STT_NO_SPEECH, '没有识别到语音内容'))
    }
    const timer = setTimeout(() => {
      finish(new VoiceError(VOICE_ERROR_CODES.TIMEOUT, `STT 超时（>${timeoutMs}ms）`))
    }, timeoutMs)
    socket.handlers.onMessage = (data) => {
      const frame = parseServerFrame(data)
      if (frame.kind === 'error') {
        finish(
          new VoiceError(
            VOICE_ERROR_CODES.PROVIDER_ERROR,
            `STT 服务返回错误${frame.code ? `（${frame.code}）` : ''}: ${frame.message ?? ''}`.trim()
          )
        )
        return
      }
      if (frame.kind === 'result' && frame.text) latestText = frame.text
      if (frame.kind === 'result' && frame.final) {
        finalSeen = true
        finish()
        return
      }
      // 无法解析但已标记 final 的帧：立即收口，不能白等到总超时
      if (frame.kind === 'other' && frame.final) finish()
    }
    socket.handlers.onError = (error) => {
      finish(new VoiceError(VOICE_ERROR_CODES.PROVIDER_ERROR, `STT 网络错误: ${error.message}`))
    }
    socket.handlers.onClose = () => {
      if (!settled && !finalSeen && !latestText.trim()) finish()
      else finish()
    }
    // 1) full client request
    socket.send(
      encodeFullClientRequest({
        user: { uid: 'umi-claw' },
        audio: {
          format: 'pcm',
          codec: 'raw',
          rate: input.sampleRate ?? STT_SAMPLE_RATE,
          bits: 16,
          channel: 1,
          ...(input.language ? { language: input.language } : {})
        },
        request: {
          model_name: 'bigmodel',
          enable_itn: true,
          enable_punc: true,
          result_type: 'full'
        }
      })
    )
    // 2) 音频分片（最后一片带负包标志）
    const chunks: Uint8Array[] = []
    for (let offset = 0; offset < input.pcm.length; offset += STT_CHUNK_BYTES) {
      chunks.push(input.pcm.subarray(offset, Math.min(offset + STT_CHUNK_BYTES, input.pcm.length)))
    }
    const sendChunks = async (): Promise<void> => {
      // 默认 10ms 包间让步：避免长音频一次性同步 write 撑爆 socket/上游（真实链路有背压）
      const delay = typeof input.chunkDelayMs === 'number' ? Math.max(0, input.chunkDelayMs) : 10
      for (let i = 0; i < chunks.length; i += 1) {
        if (settled) return
        socket.send(encodeAudioFrame(chunks[i], i === chunks.length - 1))
        if (delay > 0 && i < chunks.length - 1) {
          await new Promise((r) => setTimeout(r, delay))
        }
      }
    }
    void sendChunks().catch((error: Error) => {
      finish(new VoiceError(VOICE_ERROR_CODES.PROVIDER_ERROR, `STT 发送音频失败: ${error.message}`))
    })
  })
}
