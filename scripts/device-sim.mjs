#!/usr/bin/env node
// scripts/device-sim.mjs —— 大肥鱼设备协议电脑端模拟设备（P0/P1 联调用）
//
// 用法：
//   $env:UMI_DEVICE_BRIDGE_DEV_TOKEN='...'
//   node scripts/device-sim.mjs --input speech.wav --output reply.wav
//
// 行为：ws 连接宿主 → hello/auth → 等 ready → 按 40ms 分块发送 16k/16bit/mono PCM →
// 收 stt_result / reply_text / TTS PCM → 写 WAV（可选 --play 用 Windows SoundPlayer 播放）。
// 不是生产代码；协议以 doc/DEVICE-PROTOCOL.md 与 electron/main/device/protocol.ts 为准。

import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')

function parseArgs(argv) {
  const out = {
    url: process.env.UMI_DEVICE_BRIDGE_URL || `ws://127.0.0.1:${process.env.UMI_DEVICE_BRIDGE_PORT || '17321'}`,
    deviceId: 'feiyu-sim',
    name: '设备模拟器',
    firmware: 'sim-0.1',
    token: process.env.UMI_DEVICE_BRIDGE_DEV_TOKEN || '',
    input: '',
    output: join(process.cwd(), 'device-sim-reply.wav'),
    chunkMs: 40,
    silenceMs: 0,
    play: false,
    reconnect: false,
    timeoutMs: 120_000
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`${arg} 缺少参数`)
      i += 1
      return value
    }
    switch (arg) {
      case '--url': out.url = next(); break
      case '--device-id': out.deviceId = next(); break
      case '--name': out.name = next(); break
      case '--token': out.token = next(); break
      case '--input': out.input = next(); break
      case '--output': out.output = next(); break
      case '--chunk-ms': out.chunkMs = Math.max(0, Number(next()) || 0); break
      case '--silence-ms': out.silenceMs = Math.max(0, Number(next()) || 0); break
      case '--timeout-ms': out.timeoutMs = Math.max(1000, Number(next()) || 120_000); break
      case '--play': out.play = true; break
      case '--reconnect': out.reconnect = true; break
      case '--help':
      case '-h':
        console.log(
          '用法: node scripts/device-sim.mjs --input <16k mono 16bit wav|pcm> [--output reply.wav] [--url ws://127.0.0.1:17321] [--token <dev token>] [--chunk-ms 40] [--silence-ms 500] [--reconnect] [--play]'
        )
        process.exit(0)
      default:
        throw new Error(`未知参数: ${arg}`)
    }
  }
  return out
}

const SAMPLE_RATE = 16000
const CHANNELS = 1
const BITS = 16
const MAX_AUDIO_BYTES = 60 * SAMPLE_RATE * 2

function readWavPcm(bytes) {
  if (bytes.byteLength < 44) throw new Error('WAV 过短')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 || bytes[9] !== 0x41 || bytes[10] !== 0x56 || bytes[11] !== 0x45
  ) {
    throw new Error('不是合法 WAV（缺少 RIFF/WAVE 头）')
  }
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bits = 0
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ') {
      const format = view.getUint16(offset + 8, true)
      channels = view.getUint16(offset + 10, true)
      sampleRate = view.getUint32(offset + 12, true)
      bits = view.getUint16(offset + 22, true)
      if (format !== 1 && format !== 0xfffe) throw new Error(`不支持的 WAV 编码: ${format}`)
      if (channels !== CHANNELS) throw new Error(`只支持单声道 WAV，实际 ${channels}`)
      if (bits !== BITS) throw new Error(`只支持 16bit WAV，实际 ${bits}`)
      if (sampleRate !== SAMPLE_RATE) throw new Error(`只支持 16kHz WAV，实际 ${sampleRate}`)
    }
    if (id === 'data') {
      if (!sampleRate || !channels || !bits) throw new Error('WAV 缺少有效 fmt 块')
      return bytes.slice(offset + 8, Math.min(bytes.byteLength, offset + 8 + size))
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('WAV 缺少 data 块')
}

function wavHeader(dataLength) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataLength, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(CHANNELS, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * CHANNELS * 2, 28)
  header.writeUInt16LE(CHANNELS * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataLength, 40)
  return header
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const args = parseArgs(process.argv.slice(2))
if (!args.input && args.silenceMs <= 0) {
  console.error('需要 --input <wav|pcm> 或 --silence-ms <毫秒>')
  process.exit(1)
}
// 避免上一轮残留的输出被误判成本轮成功产物
try {
  rmSync(args.output, { force: true })
} catch {
  /* 清理失败不影响后续写入 */
}

let inputPcm
if (args.silenceMs > 0) {
  inputPcm = Buffer.alloc(Math.floor((args.silenceMs / 1000) * SAMPLE_RATE * 2))
} else {
  const raw = readFileSync(args.input)
  inputPcm = extname(args.input).toLowerCase() === '.wav' ? readWavPcm(raw) : raw
}
if (inputPcm.byteLength > MAX_AUDIO_BYTES) {
  console.error(`输入音频过大：${inputPcm.byteLength} 字节，上限 ${MAX_AUDIO_BYTES}`)
  process.exit(1)
}
if (inputPcm.byteLength % 2 !== 0) {
  console.error('PCM 字节数必须为偶数（16bit 样本）')
  process.exit(1)
}

function makeTurnId() {
  return `sim-${Date.now().toString(36)}`
}

function connectOnce(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(args.url, { maxPayload: 64 * 1024 })
    const state = {
      ready: false,
      authSent: false,
      ttsChunks: [],
      ttsTurn: '',
      replied: false,
      finished: false,
      error: null
    }
    const timer = setTimeout(() => {
      state.error = new Error(`等待设备回合超时（${args.timeoutMs}ms）`)
      ws.terminate()
    }, args.timeoutMs)

    const sendJson = (message) => ws.send(JSON.stringify(message))
    const sendHello = () => {
      sendJson({
        type: 'hello',
        protocol: 1,
        deviceId: args.deviceId,
        name: args.name,
        firmware: args.firmware,
        capabilities: ['mic', 'speaker', 'screen']
      })
    }
    const sendAuth = (value) => {
      if (state.authSent || !value) return
      state.authSent = true
      sendJson({ type: 'auth', deviceId: args.deviceId, token: value })
    }
    const sendPcm = async (turnId) => {
      sendJson({
        type: 'audio_start',
        turnId,
        format: 'pcm_s16le',
        sampleRate: SAMPLE_RATE,
        channels: CHANNELS
      })
      const chunkBytes = 1280
      for (let offset = 0; offset < inputPcm.byteLength; offset += chunkBytes) {
        const chunk = inputPcm.slice(offset, offset + chunkBytes)
        ws.send(chunk, { binary: true })
        if (args.chunkMs > 0) await sleep(args.chunkMs)
      }
      sendJson({ type: 'audio_end', turnId })
    }

    ws.on('open', () => {
      sendHello()
      if (token) sendAuth(token)
    })
    ws.on('error', (error) => {
      state.error = error
    })
    ws.on('close', () => {
      clearTimeout(timer)
      if (state.error) reject(state.error)
      else if (!state.finished) reject(new Error(`连接在回合完成前关闭（ready=${state.ready}）`))
      else resolve({ token })
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (!state.ttsTurn) {
          state.error = new Error('收到二进制音频但不在 tts_start 之后')
          ws.close()
          return
        }
        state.ttsChunks.push(Buffer.from(data))
        return
      }
      let message
      try {
        message = JSON.parse(data.toString('utf8'))
      } catch {
        state.error = new Error('主机发来非法 JSON')
        ws.close()
        return
      }
      switch (message.type) {
        case 'pair_required':
          console.log('[sim] 主机要求配对：请在 P3 大肥鱼设置页批准（P1 请用开发 token）')
          break
        case 'pair_approved':
          console.log('[sim] 已收到配对 token（仅存内存）')
          token = message.token
          sendAuth(token)
          break
        case 'ready': {
          state.ready = true
          console.log(`[sim] ready: protocol=${message.protocol} host=${message.hostVersion ?? '?'}`)
          const turnId = makeTurnId()
          state.ttsTurn = ''
          sendPcm(turnId).catch((error) => {
            state.error = error
            ws.close()
          })
          break
        }
        case 'state':
          console.log(`[sim] state=${message.state}`)
          if (
            message.state === 'idle' &&
            state.ready &&
            state.ttsTurn === '' &&
            state.replied &&
            !state.error
          ) {
            state.finished = true
            ws.close()
          }
          break
        case 'stt_result':
          console.log(`[sim] STT: ${message.text}`)
          break
        case 'reply_text':
          state.replied = true
          console.log(`[sim] 回复: ${message.text}${message.blocked ? ' (安全拦截)' : ''}`)
          break
        case 'tts_start':
          state.ttsTurn = message.turnId
          state.ttsChunks = []
          state.ttsFormat = message
          break
        case 'tts_end': {
          const turn = state.ttsTurn
          state.ttsTurn = ''
          if (!turn) break
          const pcm = Buffer.concat(state.ttsChunks)
          writeFileSync(args.output, Buffer.concat([wavHeader(pcm.byteLength), pcm]))
          console.log(`[sim] TTS: ${pcm.byteLength} 字节 PCM → ${args.output}`)
          if (args.play) playWav(args.output)
          break
        }
        case 'error':
          console.error(`[sim] 主机错误 ${message.code}: ${message.message ?? ''}`)
          // 任何主机错误都算模拟设备联调失败，不能以退出码 0 伪装成功
          state.error = new Error(`主机错误 ${message.code}`)
          ws.close(1000, 'host error')
          break
        case 'ping':
          sendJson({ type: 'pong', ...(message.ts !== undefined ? { ts: message.ts } : {}) })
          break
        case 'aborted':
          console.log(`[sim] 回合被中止: ${message.turnId}`)
          break
        case 'pong':
          break
        default:
          console.error(`[sim] 未识别的主机消息: ${message.type}`)
      }
    })
  })
}

function playWav(path) {
  try {
    if (process.platform === 'win32') {
      const escaped = path.replace(/'/g, "''")
      spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `(New-Object System.Media.SoundPlayer '${escaped}').PlaySync()`],
        { stdio: 'inherit', timeout: 120_000 }
      )
    } else {
      console.log('[sim] 非 Windows 平台请手动播放输出 WAV')
    }
  } catch (error) {
    console.error(`[sim] 播放失败: ${error?.message ?? String(error)}`)
  }
}

try {
  let token = args.token
  const first = await connectOnce(token)
  token = first?.token ?? token
  if (args.reconnect) {
    console.log('[sim] 模拟断线重连……')
    await sleep(300)
    await connectOnce(token)
  }
  console.log('[sim] 完成')
} catch (error) {
  console.error(`[sim] 失败: ${error?.message ?? String(error)}`)
  process.exit(1)
}
