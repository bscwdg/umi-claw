// test/device-bridge.accept.mjs —— 大肥鱼设备桥 P1 验收（协议会话 + 配对 + 语音适配 + 来源隔离）
//
// 覆盖：
// B1 配对登记/token 哈希/过期/上限/开发 token；
// B2 握手/鉴权/ping，未鉴权拒绝音频；
// B3 完整回合：STT → 大肥鱼聊天 → TTS PCM 分包，半双工/忙时拒绝；
// B4 取消/断线/错误映射/音频上限/格式错误；
// B5 voicePipeline：STT 适配、聊天来源固定 device、TTS 强制 cloud 16k + WAV 校验；
// B6 聊天来源标识在 CharacterChatService/IPC/wiring 的接线锁。
// 零 npm 依赖，bundle 真源码。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  waitFor,
  writeJson
} from './_lib.mjs'

const pairingMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/pairing.ts', 'device-pairing.mjs')).href
)
const sessionMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/session.ts', 'device-session.mjs')).href
)
const pipelineMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/voicePipeline.ts', 'device-voice-pipeline.mjs')).href
)
const errorsMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/errors.ts', 'device-errors.mjs')).href
)
const chatMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/chat.ts', 'device-chat.mjs')).href
)
const bridgeConfigMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/bridgeConfig.ts', 'device-bridge-config.mjs')).href
)

const { DevicePairingRegistry } = pairingMod
const { DeviceSession } = sessionMod
const { createDeviceVoicePipeline, stripStageDirections } = pipelineMod
const { toDeviceBridgeError } = errorsMod
const { CharacterChatService } = chatMod
const { resolveDeviceBridgeHost, resolveDeviceBridgePort, isLoopbackHost } = bridgeConfigMod

const r = new Recorder('device-bridge')

function makeWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function makeTransport() {
  const json = []
  const pcm = []
  let closeCalls = 0
  return {
    json,
    pcm,
    get closeCalls() {
      return closeCalls
    },
    transport: {
      sendJson: (m) => json.push(m),
      sendPcm: (chunk) => pcm.push(Buffer.from(chunk)),
      close: () => {
        closeCalls += 1
      }
    }
  }
}

function makePipeline(overrides = {}) {
  const calls = { transcribe: 0, chat: [], synthesize: [] }
  const pipeline = {
    transcribe: async () => {
      calls.transcribe += 1
      return { text: '你好大肥鱼' }
    },
    chat: (text) => {
      calls.chat.push(text)
      return {
        done: Promise.resolve({ text: '我听见啦', emotion: '开心', blocked: false, aborted: false }),
        cancel: () => undefined
      }
    },
    synthesize: async (text) => {
      calls.synthesize.push(text)
      return { pcm: Buffer.alloc(3000, 7), sampleRate: 16000 }
    },
    ...overrides
  }
  return { pipeline, calls }
}

async function handshake(session, deviceId = 'feiyu-sim') {
  await session.handleJson(
    JSON.stringify({ type: 'hello', protocol: 1, deviceId, firmware: 'sim-0.1' })
  )
  await session.handleJson(JSON.stringify({ type: 'auth', deviceId, token: 'dev-token' }))
  return deviceId
}

await r.check('B1', '配对登记：token 只存哈希、待批准 5 分钟/最多 8 个、解除吊销', () => {
  let clock = 1_000
  const registry = new DevicePairingRegistry({ pendingTtlMs: 1000, maxPending: 2, now: () => clock })
  assertEq(registry.registerPending('dev-a'), true, '登记 pending')
  assertEq(registry.registerPending('dev-a'), true, '重复 pending 幂等')
  assertEq(registry.isPending('dev-a'), true, 'pending 状态')
  assertEq(registry.registerPending('dev-b'), true, '第 2 个 pending')
  assertEq(registry.registerPending('dev-c'), false, '超过上限拒绝')
  clock = 1_000 + 1000
  assertEq(registry.isPending('dev-a'), false, '到期后 pending 失效')
  assertEq(registry.approve('dev-a'), null, '过期 pending 不能批准')
  assertEq(registry.registerPending('dev-a'), true, '重新登记')
  // B1 是无码旧流程的登记/哈希测试，显式 legacy 批准（默认安全路径要求 confirmCode）
  const approved = registry.approve('dev-a', { legacy: true })
  assert(Boolean(approved?.token), '批准后下发一次性 token')
  assertEq(approved.token.length >= 32, true, 'token 足够长')
  assertEq(registry.isPaired('dev-a'), false, '批准后先等设备 auth 确认')
  assertEq(registry.isAwaitingApproval('dev-a'), true, '批准后进入待设备确认')
  assertEq(registry.listPaired().length, 0, '未 auth 前不写 paired')
  assertEq(registry.listPending()[0]?.approved, true, '待配对列表显示等待设备确认')
  assertEq(registry.rollbackApproval('dev-a'), true, '发送失败/取消可回滚为待批准')
  assertEq(registry.isAwaitingApproval('dev-a'), false, '回滚后不再等待确认')
  assertEq(registry.isPending('dev-a'), true, '回滚后回到待批准')
  const approved2 = registry.approve('dev-a', { legacy: true })
  assert(Boolean(approved2?.token), '回滚后可重新批准')
  assertEq(registry.approve('dev-a'), null, '待确认状态不能重复批准')
  assertEq(registry.listPending()[0]?.approved, true, '重新批准后等待设备确认')
  assertEq(registry.verify('dev-a', approved2.token), true, '设备 auth 成功后确认配对')
  assertEq(registry.isPaired('dev-a'), true, 'auth 成功后已配对')
  assertEq(registry.verify('dev-a', `${approved2.token}x`), false, '错误 token 拒绝')
  assertEq(registry.verify('dev-b', approved2.token), false, 'token 不能串设备')
  assertEq(registry.listPaired().length, 1, '已配对列表只有一台')
  assert(!JSON.stringify(registry.listPaired()).includes(approved2.token), '列表不暴露 token')
  assertEq(registry.approve('dev-a'), null, '已配对设备不能再次批准 pending')
  assertEq(registry.unpair('dev-a'), true, '解除配对')
  assertEq(registry.verify('dev-a', approved2.token), false, '解除后 token 失效')

  const dev = new DevicePairingRegistry({ devToken: 'dev-token' })
  assertEq(dev.isPaired('anything-goes'), false, '开发 token 不把设备标记为已配对')
  assertEq(dev.verify('anything-goes', 'dev-token'), true, '开发 token 正确')
  assertEq(dev.verify('anything-goes', 'wrong'), false, '开发 token 错误拒绝')
  const failing = new DevicePairingRegistry({ onPairedChange: () => false })
  failing.registerPending('fail-dev')
  const failApproved = failing.approve('fail-dev', { legacy: true })
  assertEq(failing.verify('fail-dev', failApproved.token), false, '持久化失败时拒绝确认配对')
  assertEq(failing.isPaired('fail-dev'), false, '持久化失败不落 paired')
  assertEq(failing.isAwaitingApproval('fail-dev'), true, '持久化失败保留待确认')
  return '配对/token 哈希/过期 ✓'
})

await r.check('B2', '握手/鉴权：未鉴权拒绝音频；错误 token AUTH_FAILED；ping→pong', async () => {
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })
  const { pipeline } = makePipeline()

  // 未鉴权直接发 audio_start：AUTH_FAILED 并关闭/停用会话
  const t0 = makeTransport()
  const session0 = new DeviceSession({ pairing: registry, pipeline, transport: t0.transport })
  await session0.handleJson(
    JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'feiyu-sim' })
  )
  await session0.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-0', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  assertEq(t0.json.at(-1).type, 'error', '未鉴权音频报错')
  assertEq(t0.json.at(-1).code, 'AUTH_FAILED', 'AUTH_FAILED')
  assertEq(t0.closeCalls, 1, '未鉴权音频后关闭连接')

  // 错误 token：关闭/停用后不能在同一会话里补正确 token
  const t1 = makeTransport()
  const session1 = new DeviceSession({ pairing: registry, pipeline, transport: t1.transport })
  await session1.handleJson(JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'feiyu-sim' }))
  await session1.handleJson(JSON.stringify({ type: 'auth', deviceId: 'feiyu-sim', token: 'bad' }))
  assertEq(t1.json.at(-1).code, 'AUTH_FAILED', '错误 token 拒绝')
  assertEq(t1.closeCalls, 1, '鉴权失败后要求传输层关闭连接')
  await session1.handleJson(JSON.stringify({ type: 'auth', deviceId: 'feiyu-sim', token: 'dev-token' }))
  assertEq(t1.json.some((m) => m.type === 'ready'), false, 'AUTH_FAILED 后会话已停用，补 token 不再 ready')

  // 正确 token：新会话回 ready，JSON ping→pong
  const t = makeTransport()
  const session = new DeviceSession({ pairing: registry, pipeline, transport: t.transport })
  await session.handleJson(JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'feiyu-sim' }))
  await session.handleJson(JSON.stringify({ type: 'auth', deviceId: 'feiyu-sim', token: 'dev-token' }))
  assertEq(t.json.at(-1).type, 'ready', '正确 token 回 ready')
  assertEq(t.json.at(-1).protocol, 1, '协议版本')
  await session.handleJson(JSON.stringify({ type: 'ping', ts: 42 }))
  assertEq(t.json.at(-1).type, 'pong', '心跳应答')
  assertEq(t.json.at(-1).ts, 42, 'ts 回显')

  // 未知设备（非开发 token 模式）走配对，不处理音频
  const t2 = makeTransport()
  const registry2 = new DevicePairingRegistry()
  const session2 = new DeviceSession({ pairing: registry2, pipeline, transport: t2.transport })
  await session2.handleJson(JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'dev-new' }))
  assertEq(t2.json.at(-1).type, 'pair_required', '未知设备回 pair_required')
  assertEq(registry2.isPending('dev-new'), true, '进入 pending')
  return '握手/鉴权 ✓'
})

await r.check('B3', '完整回合：STT→聊天→TTS PCM 分包；状态/文本/音频顺序正确', async () => {
  const t = makeTransport()
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })
  const { pipeline, calls } = makePipeline()
  const session = new DeviceSession({ pairing: registry, pipeline, transport: t.transport })
  await handshake(session)

  const audio = Buffer.alloc(2000, 3)
  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-1', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session.handlePcm(audio.subarray(0, 1000))
  session.handlePcm(audio.subarray(1000))
  await session.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-1' }))
  await waitFor(() => t.json.at(-1)?.type === 'state' && t.json.at(-1)?.state === 'idle', {
    label: '回回合结束'
  })

  const types = t.json.map((m) => `${m.type}:${m.state ?? m.turnId ?? ''}`)
  assert(types.includes('state:listening'), '有 listening 状态')
  assert(types.includes('state:thinking'), '有 thinking 状态')
  assert(types.includes('stt_result:t-1'), '有 stt_result')
  assert(types.includes('reply_text:t-1'), '有 reply_text')
  assert(types.includes('state:speaking'), '有 speaking 状态')
  assert(types.includes('tts_start:t-1'), '有 tts_start')
  assert(types.includes('tts_end:t-1'), '有 tts_end')
  assertEq(t.json.find((m) => m.type === 'stt_result').text, '你好大肥鱼', 'STT 文本')
  assertEq(t.json.find((m) => m.type === 'reply_text').text, '我听见啦', '聊天文本')
  assertEq(t.json.find((m) => m.type === 'reply_text').emotion, '开心', '情绪透传')
  assertEq(calls.transcribe, 1, 'STT 调一次')
  assertEq(calls.chat[0], '你好大肥鱼', '聊天用 STT 文本')
  assertEq(calls.synthesize[0], '我听见啦', 'TTS 用回复文本')
  assertEq(t.pcm.length, 3, '3000 字节切成 3 块')
  assertEq(t.pcm[0].length, 1280, '第 1 块 1280')
  assertEq(t.pcm[1].length, 1280, '第 2 块 1280')
  assertEq(t.pcm[2].length, 440, '尾块 440')
  assertEq(Buffer.concat(t.pcm).equals(Buffer.alloc(3000, 7)), true, 'TTS PCM 原样送达')
  return '完整回合 ✓'
})

await r.check('B4', '忙时拒绝/格式错误/超时上限/取消与断线中止', async () => {
  const t = makeTransport()
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })
  let cancelCalls = 0
  let resolveChat
  const { pipeline } = makePipeline({
    chat: () => ({
      done: new Promise((resolve) => {
        resolveChat = resolve
      }),
      cancel: () => {
        cancelCalls += 1
      }
    })
  })
  const session = new DeviceSession({
    pairing: registry,
    pipeline,
    transport: t.transport,
    maxAudioBytes: 100
  })
  await handshake(session)

  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-bad', format: 'mp3', sampleRate: 16000, channels: 1 })
  )
  assertEq(t.json.at(-1).code, 'AUDIO_FORMAT_UNSUPPORTED', '错误格式拒绝')

  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-long', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session.handlePcm(Buffer.alloc(60, 1))
  session.handlePcm(Buffer.alloc(60, 1))
  const longErr = [...t.json].reverse().find((m) => m.type === 'error')
  assertEq(longErr?.code, 'AUDIO_TOO_LONG', 'AUDIO_TOO_LONG')
  assertEq(t.json.at(-1).type, 'state', '错误后回状态')
  assertEq(t.json.at(-1).state, 'idle', '错误后 idle')
  await session.handleJson(JSON.stringify({ type: 'cancel', turnId: 't-long' }))

  const audio = Buffer.alloc(20, 2)
  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-2', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session.handlePcm(audio)
  await session.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-2' }))
  await waitFor(() => t.json.some((m) => m.type === 'stt_result' && m.turnId === 't-2'), {
    label: '等待进入 chat'
  })
  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-busy', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  assertEq(t.json.at(-1).code, 'BUSY', '回合中再开新回合清 BUSY')
  await session.handleJson(JSON.stringify({ type: 'cancel', turnId: 't-2' }))
  assertEq(cancelCalls, 1, '取消调用聊天 cancel')
  assertEq(t.json.at(-2).type, 'aborted', '回 aborted')
  assertEq(t.json.at(-2).turnId, 't-2', 'aborted turnId')
  assertEq(t.json.at(-1).state, 'idle', '取消后 idle')
  // 取消后聊天迟到完成也不得再发 reply/TTS
  resolveChat({ text: '迟到的回复', aborted: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assertEq(t.json.some((m) => m.type === 'reply_text' && m.turnId === 't-2'), false, '取消后不再发回复')

  // 超单块 4KB
  const t3 = makeTransport()
  const session3 = new DeviceSession({ pairing: registry, pipeline: makePipeline().pipeline, transport: t3.transport })
  await handshake(session3)
  await session3.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-3', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session3.handlePcm(Buffer.alloc(4098, 1))
  assertEq([...t3.json].reverse().find((m) => m.type === 'error')?.code, 'AUDIO_TOO_LARGE', '单块超 4KB')
  // 奇数 PCM 字节（不是 16bit 样本对齐）
  await session3.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-odd', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session3.handlePcm(Buffer.alloc(3, 1))
  assertEq(
    [...t3.json].reverse().find((m) => m.type === 'error')?.code,
    'AUDIO_FORMAT_UNSUPPORTED',
    '奇数 PCM 字节拒绝'
  )
  // 单帧超 64KB 的传输层入口
  const t5 = makeTransport()
  const session5 = new DeviceSession({ pairing: registry, pipeline: makePipeline().pipeline, transport: t5.transport })
  session5.handleOversizeFrame()
  assertEq(t5.json.at(-1).type, 'error', '超大帧回 error')
  assertEq(t5.json.at(-1).code, 'PROTOCOL_ERROR', '超大帧 PROTOCOL_ERROR')
  assertEq(t5.closeCalls, 1, '超大帧关闭连接')
  // dispose 中止在途，不再发送
  const t4 = makeTransport()
  let transcribeCalled = 0
  const { pipeline: p4 } = makePipeline({
    transcribe: () => {
      transcribeCalled += 1
      return new Promise(() => undefined)
    }
  })
  const session4 = new DeviceSession({ pairing: registry, pipeline: p4, transport: t4.transport })
  await handshake(session4)
  await session4.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-4', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session4.handlePcm(Buffer.alloc(20, 1))
  await session4.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-4' }))
  session4.dispose()
  const count = t4.json.length
  await new Promise((resolve) => setTimeout(resolve, 20))
  assertEq(t4.json.length, count, 'dispose 后不再发送')
  assertEq(transcribeCalled, 1, '停用时 STT 已被调用（无取消信号，仅丢弃）')
  return '取消/断线/上限 ✓'
})

await r.check('B5', '错误映射：STT 无语音/聊天失败/TTS 失败都折叠成稳定 code', async () => {
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })
  const cases = [
    {
      name: 'STT 无语音',
      pipeline: makePipeline({ transcribe: async () => ({ text: '' }) }).pipeline,
      expect: 'STT_NO_SPEECH'
    },
    {
      name: 'STT 未就绪',
      pipeline: makePipeline({
        transcribe: async () => {
          const error = new Error('x')
          error.code = 'CHARACTER_NOT_READY'
          throw error
        }
      }).pipeline,
      expect: 'STT_NOT_READY'
    },
    {
      name: '聊天失败',
      pipeline: makePipeline({
        chat: () => ({ done: Promise.reject(Object.assign(new Error('x'), { code: 'CHARACTER_NOT_READY' })), cancel: () => undefined })
      }).pipeline,
      expect: 'CHAT_NOT_READY'
    },
    {
      name: 'TTS 失败',
      pipeline: makePipeline({
        synthesize: async () => {
          const error = new Error('x')
          error.code = 'VOICE_KEY_REQUIRED'
          throw error
        }
      }).pipeline,
      expect: 'TTS_NOT_READY'
    }
  ]
  for (const item of cases) {
    const t = makeTransport()
    const session = new DeviceSession({ pairing: registry, pipeline: item.pipeline, transport: t.transport })
    await handshake(session)
    await session.handleJson(
      JSON.stringify({ type: 'audio_start', turnId: 't-e', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
    )
    session.handlePcm(Buffer.alloc(20, 1))
    await session.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-e' }))
    await waitFor(() => t.json.some((m) => m.type === 'error'), { label: item.name })
    const err = t.json.find((m) => m.type === 'error')
    assertEq(err.code, item.expect, `${item.name} → ${item.expect}`)
    assert(Boolean(err.message), '错误有安全文案')
    assert(!String(err.message).includes('x'), '不透传原始错误 message')
    assertEq(t.json.at(-1).type, 'state', '错误后回状态')
    assertEq(t.json.at(-1).state, 'idle', '错误后 idle')
  }
  return '4 类错误映射 ✓'
})

await r.check('B6', 'voicePipeline：STT base64、聊天固定 device/主会话、TTS 强制 cloud 16k + WAV 校验', async () => {
  assertEq(stripStageDirections('（甩尾巴）好呀(mic)'), '好呀', 'TTS 前剔除括号动作（全角/半角）')
  assertEq(stripStageDirections('（只做动作）'), '', '纯动作文本剔除后为空')
  assertEq(stripStageDirections('（（嵌套）里）外'), '外', '嵌套括号按动作整段剔除')
  assertEq(stripStageDirections('前面（未闭合 好呀'), '前面', '未闭合括号按动作处理到末尾')
  const captured = { transcribe: null, chat: null, speak: null, ttsEnabled: null }
  let speakCalls = 0
  const pcmIn = Buffer.alloc(64, 9)
  const wav = makeWav(Buffer.alloc(320, 4), 16000)
  const voiceManager = {
    speak: async (input) => {
      speakCalls += 1
      captured.speak = input
      return { audioId: 'audio-1' }
    },
    readAudio: async () => ({ mime: 'audio/wav', bytes: wav }),
    cancel: async () => undefined
  }
  const voiceTurn = {
    sttReady: async () => true,
    ttsEnabled: async () => {
      captured.ttsEnabled = true
      return true
    },
    transcribe: async (input) => {
      captured.transcribe = input
      return { text: '你听见了吗' }
    },
    chat: (input) => {
      captured.chat = input
      return {
        done: Promise.resolve({
          text: '（甩尾巴）听见了',
          emotion: '开心',
          blocked: false,
          aborted: false
        }),
        cancel: () => undefined
      }
    }
  }
  const pipeline = createDeviceVoicePipeline({ voiceTurn, voiceManager })
  const stt = await pipeline.transcribe(pcmIn)
  assertEq(stt.text, '你听见了吗', 'STT 返回文本')
  assertEq(captured.transcribe.pcmBase64, Buffer.from(pcmIn).toString('base64'), 'PCM 以 base64 传入')

  const chat = pipeline.chat('你听见了吗')
  const reply = await chat.done
  assertEq(captured.chat.source, 'device', '聊天来源固定 device')
  assertEq(captured.chat.session, 'main', '使用主会话')
  assertEq(captured.chat.text, '你听见了吗', '聊天文本')
  assertEq(reply.text, '（甩尾巴）听见了', '聊天原文保留括号动作')
  assertEq(reply.emotion, '开心', '情绪')
  assertEq(reply.blocked, false, 'blocked 透传')

  const result = await pipeline.synthesize('（把奇怪的东西翻来覆去地看）听见了')
  assertEq(captured.speak.text, '听见了', 'TTS 不朗读括号动作')
  assertEq(captured.speak.options.format, 'pcm', 'TTS format pcm')
  assertEq(captured.speak.options.sampleRate, 16000, 'TTS 16k')
  assertEq(captured.speak.options.engine, 'cloud', 'TTS 强制 cloud')
  assert(Boolean(captured.speak.jobId), 'TTS 带 jobId 以便取消')
  assertEq(result.sampleRate, 16000, '解析后采样率 16k')
  assertEq(result.pcm.length, 320, '剥掉 WAV 头')
  assertEq(result.pcm[0], 4, 'PCM 内容')
  const beforeNull = speakCalls
  assertEq(
    await pipeline.synthesize('（只做动作）'),
    null,
    '纯动作不给 TTS 合成'
  )
  assertEq(await pipeline.synthesize('（甩尾巴）。'), null, '纯动作+标点不合成')
  assertEq(await pipeline.synthesize('（笑）🐟'), null, '纯动作+emoji 不合成')
  assertEq(await pipeline.synthesize(''), null, '空文本不合成')
  assertEq(speakCalls, beforeNull, '纯动作/空文本不调用 speak')

  // 真实 session 层：reply_text 保留括号动作（截断后的原样文本），只有 TTS 入参被过滤
  const beforeReplySpeak = speakCalls
  const tReply = makeTransport()
  const registryReply = new DevicePairingRegistry({ devToken: 'dev-token' })
  const replySession = new DeviceSession({
    pairing: registryReply,
    pipeline,
    transport: tReply.transport
  })
  await handshake(replySession)
  await replySession.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-reply', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  replySession.handlePcm(Buffer.alloc(20, 1))
  await replySession.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-reply' }))
  await waitFor(() => tReply.json.at(-1)?.type === 'state' && tReply.json.at(-1)?.state === 'idle', {
    label: '括号动作回复回合结束'
  })
  assertEq(
    tReply.json.find((m) => m.type === 'reply_text').text,
    '（甩尾巴）听见了',
    'reply_text 保留括号动作原文'
  )
  assertEq(captured.speak.text, '听见了', '实际会话 TTS 过滤括号动作')
  assertEq(speakCalls, beforeReplySpeak + 1, '实际会话只合成一次')
  assertEq(tReply.json.some((m) => m.type === 'tts_start'), true, '实际会话有 tts_start')
  assertEq(tReply.json.some((m) => m.type === 'tts_end'), true, '实际会话有 tts_end')
  assertEq(tReply.json.some((m) => m.type === 'error'), false, '实际会话无 error')

  const notWav = createDeviceVoicePipeline({
    voiceTurn: { ...voiceTurn, ttsEnabled: async () => true },
    voiceManager: { ...voiceManager, readAudio: async () => ({ mime: 'audio/mpeg', bytes: Buffer.from([1, 2, 3]) }) }
  })
  let notWavCode = ''
  try {
    await notWav.synthesize('x')
  } catch (error) {
    notWavCode = error.code
  }
  assertEq(notWavCode, 'TTS_FORMAT_UNSUPPORTED', '非 WAV 拒绝')

  const wrongRate = createDeviceVoicePipeline({
    voiceTurn: { ...voiceTurn, ttsEnabled: async () => true },
    voiceManager: {
      ...voiceManager,
      readAudio: async () => ({ mime: 'audio/wav', bytes: makeWav(Buffer.alloc(320, 1), 24000) })
    }
  })
  let wrongRateCode = ''
  try {
    await wrongRate.synthesize('x')
  } catch (error) {
    wrongRateCode = error.code
  }
  assertEq(wrongRateCode, 'TTS_FORMAT_UNSUPPORTED', '24k WAV 拒绝')

  const disabled = createDeviceVoicePipeline({
    voiceTurn: { ...voiceTurn, ttsEnabled: async () => false },
    voiceManager
  })
  assertEq(await disabled.synthesize('x'), null, '大肥鱼语音关闭时不朗读')
  const noVoice = createDeviceVoicePipeline({ voiceTurn, voiceManager: null })
  let noVoiceCode = ''
  try {
    await noVoice.synthesize('x')
  } catch (error) {
    noVoiceCode = error.code
  }
  assertEq(noVoiceCode, 'TTS_NOT_READY', '无语音管理器 → TTS_NOT_READY')

  const settingError = createDeviceVoicePipeline({
    voiceTurn: {
      ...voiceTurn,
      ttsEnabled: async () => {
        throw new Error('settings read failed')
      }
    },
    voiceManager
  })
  let settingErrorCode = ''
  try {
    await settingError.synthesize('x')
  } catch (error) {
    settingErrorCode = error.code
  }
  assertEq(settingErrorCode, 'TTS_NOT_READY', '语音开关读取失败 → TTS_NOT_READY')

  let capturedSpeak
  let cancelJobId = ''
  let rejectSpeak
  const abortManager = {
    speak: (input) => {
      capturedSpeak = input
      return new Promise((_resolve, reject) => {
        rejectSpeak = reject
      })
    },
    readAudio: async () => ({ mime: 'audio/wav', bytes: wav }),
    cancel: async (jobId) => {
      cancelJobId = jobId
      rejectSpeak(new Error('cancelled'))
    }
  }
  const abortPipeline = createDeviceVoicePipeline({ voiceTurn, voiceManager: abortManager })
  const controller = new AbortController()
  const pendingSynth = abortPipeline.synthesize('取消测试', { signal: controller.signal })
  await waitFor(() => capturedSpeak, { label: 'speak 已调用' })
  controller.abort()
  await waitFor(() => cancelJobId, { label: 'cancel 被调用' })
  assertEq(cancelJobId, capturedSpeak.jobId, 'cancel 使用同一 jobId')
  assertEq(await pendingSynth, null, '取消后 synthesize 返回 null')
  return '语音适配 ✓'
})

await r.check('B7', '聊天来源标识：send 输入 source 透传给 onMessage，默认 app', async () => {
  const seen = []
  const waiters = []
  const fakeChat = async () => ({
    iterator: (async function* () {
      yield { index: 0, delta: '好的' }
    })(),
    result: Promise.resolve({ aborted: false, text: '好的' }),
    cancel: () => undefined
  })
  const svc = new CharacterChatService({
    chat: fakeChat,
    store: { readChatGeneration: async () => 1, writeChatGeneration: async () => undefined },
    onMessage: (_text, _refId, _userText, _promptText, source) => {
      seen.push(source)
      const w = waiters.shift()
      if (w) w()
    }
  })
  const waitSeen = async (count) => {
    while (seen.length < count) await new Promise((resolve) => waiters.push(resolve))
  }
  await svc.send({ text: '在吗', session: 'main', source: 'device' }, () => undefined)
  await waitSeen(1)
  assertEq(seen[0], 'device', 'device 来源透传')
  await svc.send({ text: '在吗', session: 'main' }, () => undefined)
  await waitSeen(2)
  assertEq(seen[1], 'app', '缺省来源 app')
  // 安全拦截在 onMessage 之前返回，仍不触发 onMessage
  const blocked = new CharacterChatService({
    chat: fakeChat,
    store: { readChatGeneration: async () => 1, writeChatGeneration: async () => undefined },
    screenInput: () => ({ blocked: true, reply: '先照顾好自己' }),
    onMessage: () => seen.push('should-not-happen')
  })
  await blocked.send({ text: '难受', session: 'main', source: 'device' }, () => undefined)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert(!seen.includes('should-not-happen'), '安全拦截不记账')
  return '来源标识 ✓'
})

await r.check('B8', '接线锁：设备来源跳过 QQ 语音、IPC 固定 app、index 两条路径 attach、启动开关', () => {
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(wiring.includes("if (source !== 'device' && deliverVoiceFn && isVoiceRequest(userText))"), '设备来源整段跳过 QQ 语音分支')
  assert(wiring.includes('ttsEnabled: async () =>'), 'voiceTurn 暴露 ttsEnabled')
  assert(wiring.includes('recordSttInbound(text)'), '转写成功记账保留')
  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes("source: 'app'"), 'IPC 固定应用来源')
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('wireDeviceBridge(character)'), '3s 超时迟到路径 attach')
  assert(index.includes('wireDeviceBridge(characterResult)'), '即时路径 attach')
  assert(index.includes("step('停止设备桥'"), '退出先停设备桥')
  const startup = readFileSync(join(repoRoot, 'electron/main/startup/deviceBridge.ts'), 'utf8')
  assert(startup.includes('createDeviceBridgeService'), 'startup 注入真实 WS 服务')
  assert(startup.includes("createService: createDeviceBridgeService"), '服务工厂注入')
  const controller = readFileSync(join(repoRoot, 'electron/main/device/bridgeController.ts'), 'utf8')
  assert(controller.includes('UMI_DEVICE_BRIDGE'), '开发开关')
  assert(controller.includes('!options.isPackaged'), '打包态禁用开发开关')
  assert(controller.includes('resolveDeviceBridgeHost(env)'), 'host 从环境变量解析')
  assert(/options\.createService\(\{[\s\S]*?\bhost,\s*\n\s*devToken,/.test(controller), 'host 传入设备桥服务')
  const service = readFileSync(join(repoRoot, 'electron/main/services/deviceBridge.ts'), 'utf8')
  assert(service.includes('maxPayload: DEVICE_MAX_FRAME_BYTES'), 'WS 单帧上限')
  assert(service.includes('createDeviceSession'), '传输层复用会话核心')
  const sim = readFileSync(join(repoRoot, 'scripts/device-sim.mjs'), 'utf8')
  assert(sim.includes("type: 'hello'") && sim.includes("type: 'audio_start'"), '模拟设备有握手/录音')
  return '接线锁 ✓'
})

await r.check('B9', '错误码真实映射（VOICE_STT_NO_SPEECH/角色停用）与长回复截断一致', async () => {
  assertEq(
    toDeviceBridgeError({ code: 'VOICE_STT_NO_SPEECH' }, 'stt').code,
    'STT_NO_SPEECH',
    '真实 VoiceError 无语音 → STT_NO_SPEECH'
  )
  assertEq(
    toDeviceBridgeError({ code: 'CHARACTER_DISABLED' }, 'stt').code,
    'STT_DISABLED',
    '角色停用（STT 阶段）→ STT_DISABLED'
  )
  assertEq(
    toDeviceBridgeError({ code: 'CHARACTER_DISABLED' }, 'chat').code,
    'CHAT_DISABLED',
    '角色停用（聊天阶段）→ CHAT_DISABLED'
  )
  assertEq(
    toDeviceBridgeError(
      { code: 'CHARACTER_NOT_READY', details: { reason: 'VOICE_STT_DISABLED' } },
      'stt'
    ).code,
    'STT_DISABLED',
    '角色 STT 开关关闭 → STT_DISABLED'
  )
  assertEq(
    toDeviceBridgeError(
      { code: 'CHARACTER_NOT_READY', details: { reason: 'VOICE_STT_NO_SPEECH' } },
      'stt'
    ).code,
    'STT_NO_SPEECH',
    '角色空文本理由 → STT_NO_SPEECH'
  )
  assertEq(
    toDeviceBridgeError({ code: 'VOICE_KEY_REQUIRED' }, 'tts').code,
    'TTS_NOT_READY',
    'TTS 缺 Key → TTS_NOT_READY'
  )

  const longReply = '鱼'.repeat(5000)
  const t = makeTransport()
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })
  const { pipeline, calls } = makePipeline({
    chat: () => ({
      done: Promise.resolve({ text: longReply, blocked: false, aborted: false }),
      cancel: () => undefined
    })
  })
  const session = new DeviceSession({ pairing: registry, pipeline, transport: t.transport })
  await handshake(session)
  await session.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-long-reply', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  session.handlePcm(Buffer.alloc(20, 1))
  await session.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-long-reply' }))
  await waitFor(() => t.json.at(-1)?.type === 'state' && t.json.at(-1)?.state === 'idle', {
    label: '长回复回合结束'
  })
  const reply = t.json.find((m) => m.type === 'reply_text')
  assertEq(reply.text.length, 4000, 'reply_text 截断到 4000 字')
  assertEq(calls.synthesize[0].length, 4000, 'TTS 与 reply_text 使用同一截断文本')
  for (const item of [
    { label: 'ASCII', text: 'a'.repeat(5000), expected: 5000 },
    { label: 'emoji', text: '😀'.repeat(5000), expected: 6000 },
    { label: 'control', text: '\u0000'.repeat(5000), expected: 2000 }
  ]) {
    const tCase = makeTransport()
    const { pipeline: pCase, calls: cCase } = makePipeline({
      chat: () => ({
        done: Promise.resolve({ text: item.text, blocked: false, aborted: false }),
        cancel: () => undefined
      })
    })
    const sCase = new DeviceSession({ pairing: registry, pipeline: pCase, transport: tCase.transport })
    await handshake(sCase)
    await sCase.handleJson(
      JSON.stringify({ type: 'audio_start', turnId: `t-${item.label}`, format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
    )
    sCase.handlePcm(Buffer.alloc(20, 1))
    await sCase.handleJson(JSON.stringify({ type: 'audio_end', turnId: `t-${item.label}` }))
    await waitFor(() => tCase.json.at(-1)?.type === 'state' && tCase.json.at(-1)?.state === 'idle', {
      label: `${item.label} 长回复回合结束`
    })
    const replyCase = tCase.json.find((m) => m.type === 'reply_text')
    assertEq(replyCase.text.length, item.expected, `${item.label} 按 JSON 字节预算截断`)
    assertEq(cCase.synthesize[0].length, item.expected, `${item.label} TTS 与文本一致`)
    assert(!/[\uD800-\uDFFF]/.test(replyCase.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), `${item.label} 不产生孤立代理`)
  }
  return '真实错误映射/截断 ✓'
})

await r.check('B10', '会话边界：TTS 关闭只发文本、超 16KB 控制消息关闭、回合中 hello 拒绝、奇数 TTS PCM 拒绝', async () => {
  const registry = new DevicePairingRegistry({ devToken: 'dev-token' })

  // 大肥鱼语音关闭：reply_text + idle，无 tts_*、无 error
  const tOff = makeTransport()
  const off = new DeviceSession({
    pairing: registry,
    pipeline: makePipeline({ synthesize: async () => null }).pipeline,
    transport: tOff.transport
  })
  await handshake(off)
  await off.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-off', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  off.handlePcm(Buffer.alloc(20, 1))
  await off.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-off' }))
  await waitFor(() => tOff.json.at(-1)?.type === 'state' && tOff.json.at(-1)?.state === 'idle', {
    label: 'TTS 关闭回合结束'
  })
  assertEq(tOff.json.some((m) => m.type === 'reply_text'), true, 'TTS 关闭仍下发文本')
  assertEq(tOff.json.some((m) => m.type === 'tts_start'), false, 'TTS 关闭不发 tts_start')
  assertEq(tOff.json.some((m) => m.type === 'error'), false, 'TTS 关闭不报错')

  // 控制消息超 16KB：PROTOCOL_ERROR 后关闭
  const tLong = makeTransport()
  const longSession = new DeviceSession({
    pairing: registry,
    pipeline: makePipeline().pipeline,
    transport: tLong.transport
  })
  await longSession.handleJson(JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'over' }))
  await longSession.handleJson(
    JSON.stringify({
      type: 'auth',
      deviceId: 'over',
      token: 'dev-token',
      padding: 'a'.repeat(20_000)
    })
  )
  assertEq(tLong.json.at(-1)?.code, 'PROTOCOL_ERROR', '超 16KB 控制消息 PROTOCOL_ERROR')
  assertEq(tLong.closeCalls, 1, '超 16KB 控制消息关闭连接')

  // 回合进行中重发 hello：拒绝且不破坏当前回合
  const tHello = makeTransport()
  const helloSession = new DeviceSession({
    pairing: registry,
    pipeline: makePipeline().pipeline,
    transport: tHello.transport
  })
  await handshake(helloSession)
  await helloSession.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-mid', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  await helloSession.handleJson(JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'other' }))
  assertEq(tHello.json.at(-1)?.type, 'error', '回合中 hello 被拒绝')
  assertEq(tHello.json.at(-1)?.code, 'PROTOCOL_ERROR', '回合中 hello PROTOCOL_ERROR')

  // 奇数 TTS PCM：TTS_FORMAT_UNSUPPORTED
  const tOdd = makeTransport()
  const odd = new DeviceSession({
    pairing: registry,
    pipeline: makePipeline({
      synthesize: async () => ({ pcm: Buffer.alloc(301, 1), sampleRate: 16000 })
    }).pipeline,
    transport: tOdd.transport
  })
  await handshake(odd)
  await odd.handleJson(
    JSON.stringify({ type: 'audio_start', turnId: 't-odd-tts', format: 'pcm_s16le', sampleRate: 16000, channels: 1 })
  )
  odd.handlePcm(Buffer.alloc(20, 1))
  await odd.handleJson(JSON.stringify({ type: 'audio_end', turnId: 't-odd-tts' }))
  await waitFor(() => tOdd.json.some((m) => m.type === 'error'), { label: '奇数 TTS PCM 报错' })
  assertEq(
    tOdd.json.find((m) => m.type === 'error')?.code,
    'TTS_FORMAT_UNSUPPORTED',
    '奇数 TTS PCM 拒绝'
  )
  return '会话边界 ✓'
})

await r.check('B11', '宿主 LAN 配置解析：默认回环、空白回退、显式 host/端口、非回环识别', () => {
  assertEq(resolveDeviceBridgeHost({}), '127.0.0.1', '缺省回环')
  assertEq(resolveDeviceBridgeHost({ UMI_DEVICE_BRIDGE_HOST: '   ' }), '127.0.0.1', '空白回退回环')
  assertEq(resolveDeviceBridgeHost({ UMI_DEVICE_BRIDGE_HOST: ' 0.0.0.0 ' }), '0.0.0.0', '显式 host 生效')
  assertEq(resolveDeviceBridgePort({}), 17321, '默认端口')
  assertEq(resolveDeviceBridgePort({ UMI_DEVICE_BRIDGE_PORT: '18000' }), 18000, '显式端口')
  assertEq(resolveDeviceBridgePort({ UMI_DEVICE_BRIDGE_PORT: '0' }), 17321, '非法端口回退')
  assertEq(resolveDeviceBridgePort({ UMI_DEVICE_BRIDGE_PORT: '70000' }), 17321, '越界端口回退')
  assertEq(isLoopbackHost('127.0.0.1'), true, '127.0.0.1 回环')
  assertEq(isLoopbackHost('localhost'), true, 'localhost 回环')
  assertEq(isLoopbackHost('::1'), true, 'IPv6 回环')
  assertEq(isLoopbackHost('0.0.0.0'), false, '0.0.0.0 非回环')
  assertEq(isLoopbackHost('192.168.1.20'), false, 'LAN IP 非回环')
  return 'LAN 配置解析 ✓'
})

await r.check('B12', '真实配对：pending 元数据 → pair_approved → auth ready；记录可导出/恢复', async () => {
  const registry = new DevicePairingRegistry()
  const t = makeTransport()
  const { pipeline } = makePipeline()
  const session = new DeviceSession({ pairing: registry, pipeline, transport: t.transport })
  await session.handleJson(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      deviceId: 'dev-pair',
      name: 'Feiyu Lab',
      firmware: '0.2.0'
    })
  )
  assertEq(t.json.at(-1)?.type, 'pair_required', '未配对先回 pair_required')
  const pending = registry.listPending()
  assertEq(pending.length, 1, 'pending 列表有 1 台')
  assertEq(pending[0].deviceId, 'dev-pair', 'pending deviceId')
  assertEq(pending[0].name, 'Feiyu Lab', 'pending name')
  assertEq(pending[0].firmware, '0.2.0', 'pending firmware')

  // B12 走旧的无码握手（hello 无 pairNonce），显式 legacy 批准并由会话定向下发
  const approved = registry.approve('dev-pair', { legacy: true })
  assert(Boolean(approved?.token), '批准返回一次性 token')
  assertEq(session.sendPairApproved(approved.token, approved.challenge), true, '会话下发 pair_approved')
  const approvedMsg = t.json.find((m) => m.type === 'pair_approved')
  assertEq(approvedMsg?.token, approved.token, 'pair_approved 带 token')
  // legacy 无码路径没有 challenge；session.sendPairApproved 第二参为 undefined 时不下发该字段
  assertEq(approvedMsg?.challenge, undefined, 'legacy 批准不带 challenge（新协商路径才带）')
  await session.handleJson(
    JSON.stringify({ type: 'auth', deviceId: 'dev-pair', token: approved.token })
  )
  assertEq(t.json.at(-1)?.type, 'ready', 'auth 后 ready')

  const paired = registry.listPaired()
  assertEq(paired.length, 1, 'paired 列表有 1 台')
  assertEq(paired[0].name, 'Feiyu Lab', 'paired name 保留')
  const exported = registry.exportPairedRecords()
  assertEq(exported.length, 1, '导出配对记录')
  assertEq(exported[0].tokenHash.length, 64, '导出只含 64 位哈希')
  assert(!JSON.stringify(exported).includes(approved.token), '导出不含明文 token')
  const restored = new DevicePairingRegistry()
  assertEq(restored.loadPairedRecords(JSON.parse(JSON.stringify(exported))), 1, '恢复记录')
  assertEq(restored.verify('dev-pair', approved.token), true, '恢复后原 token 可校验')
  assertEq(restored.verify('dev-pair', 'wrong-token'), false, '恢复后错 token 拒绝')
  const mixed = new DevicePairingRegistry({ devToken: 'dev-token' })
  mixed.loadPairedRecords(exported)
  assertEq(mixed.verify('dev-pair', approved.token), true, '已配对设备优先校验自身 token')
  assertEq(mixed.verify('dev-pair', 'dev-token'), false, '已配对设备不接受开发 token 冒充')
  assertEq(mixed.verify('unpaired-device', 'dev-token'), true, '未配对设备仍可走开发 token')
  const tTimeout = makeTransport()
  const timeoutRegistry = new DevicePairingRegistry()
  const timeoutSession = new DeviceSession({
    pairing: timeoutRegistry,
    pipeline: makePipeline().pipeline,
    transport: tTimeout.transport,
    pairingTimeoutMs: 20
  })
  await timeoutSession.handleJson(
    JSON.stringify({ type: 'hello', protocol: 1, deviceId: 'dev-timeout' })
  )
  await waitFor(() => tTimeout.closeCalls >= 1, { label: '未鉴权超时关闭连接' })
  assertEq(timeoutRegistry.isPending('dev-timeout'), true, '超时关闭后 pending 仍保留到 TTL')
  return '真实配对/持久化边界 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-device-bridge.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
