// test/character.voice.accept.mjs —— D8 入站语音 STT（豆包单向流式）+ 大肥鱼首个消费方
//
// 覆盖：
// V1 协议编解码（full client request / audio-only / full server response / error frame）；
// V2 转写成功：连接头带 Key/Resource/Connect-Id，音频分片+负包，最终文本；
// V3 失败降级：服务端错误码、超时、无语音（空结果）都映射到可降级错误码；
// V4 语音设置：STT 默认值/严格 patch/非法端点拒绝/sttReady 推导；
// V5 VoiceManager.transcribe：开关关闭、缺 Key、成功（注入假连接）；
// V6 角色消费方：toSttDegrade 白名单 reason + recordSttInbound 记账；
// V7 接线锁：voice IPC/preload、VoicePage STT 卡片、角色通道/能力位/设置页、wiring/host 注入；
// V8 能力位推导（sttReady 只认语音事实）；V9 WebSocket 帧编解码（mask/126/粘包/半帧）。
//
// 用法：node test/character.voice.accept.mjs

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const sttMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/core/stt.ts', 'stt.mjs')).href)
const settingsMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/core/settings.ts', 'stt-settings.mjs')).href)
const errorsMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/core/errors.ts', 'stt-errors.mjs')).href)
const managerMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/core/manager.ts', 'stt-manager.mjs')).href)
const storageMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/core/storage.ts', 'stt-storage.mjs')).href)
const catalogMod = await import(pathToFileURL(bundleEntry('electron/main/fish/voice/providers/volcengineCatalog.ts', 'stt-catalog.mjs')).href)
const characterSttMod = await import(pathToFileURL(bundleEntry('electron/main/character/stt.ts', 'character-stt.mjs')).href)
const characterTypesMod = await import(pathToFileURL(bundleEntry('electron/main/character/types.ts', 'character-types.mjs')).href)
const characterStoreMod = await import(pathToFileURL(bundleEntry('electron/main/character/store.ts', 'character-store.mjs')).href)
const characterManagerMod = await import(pathToFileURL(bundleEntry('electron/main/character/manager.ts', 'character-manager.mjs')).href)

const {
  STT_DEFAULT_ENDPOINT,
  STT_DEFAULT_RESOURCE,
  STT_SAMPLE_RATE,
  encodeAudioFrame,
  encodeFullClientRequest,
  encodeWsFrame,
  decodeWsFrames,
  parseServerFrame,
  transcribeDoubaoPcm,
  webSocketAccept
} = sttMod
const { normalizeVoiceSettings, applyVoiceSettingsPatch, withVoiceKeyStatus, DEFAULT_VOICE_SETTINGS } = settingsMod
const { VOICE_ERROR_CODES } = errorsMod
const { createVoiceManager } = managerMod
const { MemoryVoiceStorage } = storageMod
const { getVoiceCatalog } = catalogMod
const { STT_FALLBACK_TEXT, toSttDegrade } = characterSttMod

const r = new Recorder('character.voice')
const catalog = getVoiceCatalog()

function bytes(buf) {
  return Buffer.from(buf)
}

/** 服务端 full server response 帧（未压缩 JSON） */
function serverResultFrame(text, final = true) {
  const json = Buffer.from(JSON.stringify({ result: { text } }))
  const header = Buffer.from([0x11, final ? 0x93 : 0x91, 0x10, 0x00])
  const seq = Buffer.alloc(4)
  seq.writeUInt32BE(1)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(json.length)
  return Buffer.concat([header, seq, size, json])
}

function serverErrorFrame(code, message) {
  const body = Buffer.from(message)
  const header = Buffer.from([0x11, 0xf0, 0x10, 0x00])
  const codeBuf = Buffer.alloc(4)
  codeBuf.writeUInt32BE(code)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(body.length)
  return Buffer.concat([header, codeBuf, size, body])
}

function fakeConnect(behavior) {
  const state = { sent: [], headers: null, url: null, closed: false }
  const connect = async ({ url, headers }) => {
    state.url = url
    state.headers = headers
    const socket = {
      handlers: { onMessage: () => undefined, onError: () => undefined, onClose: () => undefined },
      send(data) {
        state.sent.push(bytes(data))
        if (state.sent.length >= 2) setTimeout(() => behavior(socket, state), 0)
      },
      close() {
        state.closed = true
      }
    }
    return socket
  }
  return { state, connect }
}

const PCM = Buffer.alloc(12_800, 1) // 400ms 16k/16bit

await r.check('V1', '协议编解码：full client request / audio-only 负包 / full server response / error frame', () => {
  const full = encodeFullClientRequest({ audio: { format: 'pcm' }, request: { model_name: 'bigmodel' } })
  assertEq(full[0], 0x11, 'version=1 header size=4')
  assertEq(full[1], 0x10, 'message type=full client / flags=0')
  assertEq(full[2], 0x10, 'JSON serialization / no compression')
  assertEq(bytes(full).readUInt32BE(4), full.length - 8, 'payload size 大端')
  assertEq(JSON.parse(bytes(full).subarray(8).toString('utf8')).request.model_name, 'bigmodel', 'JSON 可解析')

  const normal = encodeAudioFrame(new Uint8Array([1, 2, 3]), false)
  const last = encodeAudioFrame(new Uint8Array([4]), true)
  assertEq(normal[1], 0x20, 'audio-only 非负包 flags=0')
  assertEq(last[1], 0x22, '最后一包 flags=2')
  assertEq(bytes(normal).readUInt32BE(4), 3, '音频长度')

  const parsed = parseServerFrame(serverResultFrame('你好呀', true))
  assertEq(parsed.kind, 'result', '解析 result 帧')
  assertEq(parsed.text, '你好呀', '解析文本')
  assertEq(parsed.final, true, 'flags=3 为最终包')
  const interim = parseServerFrame(serverResultFrame('你好', false))
  assertEq(interim.final, false, 'flags=1 非最终包')
  const err = parseServerFrame(serverErrorFrame(45000002, '空音频'))
  assertEq(err.kind, 'error', '解析错误帧')
  assertEq(err.code, 45000002, '错误码')
  assert(err.message.includes('空音频'), '错误信息')
  assertEq(STT_DEFAULT_ENDPOINT, 'wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_nostream', '默认端点')
  assertEq(STT_DEFAULT_RESOURCE, 'volc.seedasr.sauc.duration', '默认 Resource')
  assertEq(STT_SAMPLE_RATE, 16000, '16k 采样率')
  // flags=0：无 sequence 的 full server response（size 紧跟 header）
  {
    const json = Buffer.from(JSON.stringify({ result: { text: '无序号' } }))
    const header = Buffer.from([0x11, 0x90, 0x10, 0x00])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(json.length)
    const parsedNoSeq = parseServerFrame(Buffer.concat([header, size, json]))
    assertEq(parsedNoSeq.kind, 'result', 'flags=0 解析 result')
    assertEq(parsedNoSeq.text, '无序号', 'flags=0 文本')
  }
  // result 数组分支（分段结果拼接）
  {
    const json = Buffer.from(JSON.stringify({ result: [{ text: '你' }, { text: '好' }] }))
    const header = Buffer.from([0x11, 0x93, 0x10, 0x00])
    const seq = Buffer.alloc(4)
    const size = Buffer.alloc(4)
    size.writeUInt32BE(json.length)
    assertEq(parseServerFrame(Buffer.concat([header, seq, size, json])).text, '你好', 'result 数组拼接')
  }
  assertEq(
    webSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
    'RFC6455 accept 向量'
  )
  return '协议编解码 ✓'
})

await r.check('V2', '转写成功：连接带 Key/Resource/Connect-Id，分片+负包，最终文本返回', async () => {
  const { state, connect } = fakeConnect((socket) => {
    socket.handlers.onMessage(serverResultFrame('今天也要摸鱼', true))
  })
  const text = await transcribeDoubaoPcm({
    apiKey: 'sk-test-key',
    endpoint: STT_DEFAULT_ENDPOINT,
    resourceId: STT_DEFAULT_RESOURCE,
    pcm: PCM,
    connect,
    chunkDelayMs: 0
  })
  assertEq(text, '今天也要摸鱼', '返回最终文本')
  assertEq(state.url, STT_DEFAULT_ENDPOINT, '连接端点')
  assertEq(state.headers['X-Api-Key'], 'sk-test-key', 'X-Api-Key 复用语音 Key')
  assertEq(state.headers['X-Api-Resource-Id'], STT_DEFAULT_RESOURCE, 'Resource 头')
  assert(typeof state.headers['X-Api-Connect-Id'] === 'string' && state.headers['X-Api-Connect-Id'].length > 0, 'Connect-Id')
  assert(state.sent.length >= 3, '至少 full request + 2 个音频包')
  assertEq(state.sent[0][1], 0x10, '首包是 full client request')
  assertEq(state.sent[state.sent.length - 1][1], 0x22, '末包带负包标志')
  assertEq(state.closed, true, '结束后关闭连接')
  return '转写成功 ✓'
})

await r.check('V3', '失败降级：服务端错误 / 超时 / 空结果都映射为可降级错误码', async () => {
  const { connect: errorConnect } = fakeConnect((socket) => {
    socket.handlers.onMessage(serverErrorFrame(45000001, '请求参数无效'))
  })
  let providerError = null
  try {
    await transcribeDoubaoPcm({
      apiKey: 'k',
      endpoint: STT_DEFAULT_ENDPOINT,
      resourceId: STT_DEFAULT_RESOURCE,
      pcm: PCM,
      connect: errorConnect,
      timeoutMs: 500
    })
  } catch (error) {
    providerError = error
  }
  assertEq(providerError?.code, VOICE_ERROR_CODES.PROVIDER_ERROR, '服务端错误 → PROVIDER_ERROR')
  assert(providerError.message.includes('45000001'), '错误信息带服务端错误码')

  const { connect: silentConnect } = fakeConnect(() => undefined)
  let timeoutError = null
  try {
    await transcribeDoubaoPcm({
      apiKey: 'k',
      endpoint: STT_DEFAULT_ENDPOINT,
      resourceId: STT_DEFAULT_RESOURCE,
      pcm: PCM,
      connect: silentConnect,
      timeoutMs: 40
    })
  } catch (error) {
    timeoutError = error
  }
  assertEq(timeoutError?.code, VOICE_ERROR_CODES.TIMEOUT, '无响应 → TIMEOUT')

  const { connect: closeConnect } = fakeConnect((socket) => {
    socket.handlers.onClose()
  })
  let emptyError = null
  try {
    await transcribeDoubaoPcm({
      apiKey: 'k',
      endpoint: STT_DEFAULT_ENDPOINT,
      resourceId: STT_DEFAULT_RESOURCE,
      pcm: PCM,
      connect: closeConnect,
      timeoutMs: 500
    })
  } catch (error) {
    emptyError = error
  }
  assertEq(emptyError?.code, VOICE_ERROR_CODES.STT_NO_SPEECH, '无文本 → STT_NO_SPEECH')

  let noKey = null
  try {
    await transcribeDoubaoPcm({
      apiKey: '',
      endpoint: STT_DEFAULT_ENDPOINT,
      resourceId: STT_DEFAULT_RESOURCE,
      pcm: PCM,
      connect: silentConnect
    })
  } catch (error) {
    noKey = error
  }
  assertEq(noKey?.code, VOICE_ERROR_CODES.KEY_REQUIRED, '缺 Key → KEY_REQUIRED')

  // 连接本身永不 settle（如服务端回 401 但不是 upgrade）：必须被总超时打断，不能永久挂起
  let connectHang = null
  const started = Date.now()
  try {
    await transcribeDoubaoPcm({
      apiKey: 'k',
      endpoint: STT_DEFAULT_ENDPOINT,
      resourceId: STT_DEFAULT_RESOURCE,
      pcm: PCM,
      connect: () => new Promise(() => undefined),
      timeoutMs: 40
    })
  } catch (error) {
    connectHang = error
  }
  assertEq(connectHang?.code, VOICE_ERROR_CODES.TIMEOUT, '连接挂起 → TIMEOUT')
  assert(Date.now() - started < 500, '连接挂起在超时预算内返回（不永久挂起）')

  // 未知消息类型但服务端标了 final：应立刻收口（STT_NO_SPEECH），不能等总超时
  {
    const { connect: otherFinalConnect } = fakeConnect((socket) => {
      const frame = Buffer.from([0x11, 0xb3, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00])
      socket.handlers.onMessage(frame)
    })
    const startedOther = Date.now()
    let otherFinal = null
    try {
      await transcribeDoubaoPcm({
        apiKey: 'k',
        endpoint: STT_DEFAULT_ENDPOINT,
        resourceId: STT_DEFAULT_RESOURCE,
        pcm: PCM,
        connect: otherFinalConnect,
        timeoutMs: 500
      })
    } catch (error) {
      otherFinal = error
    }
    assertEq(otherFinal?.code, VOICE_ERROR_CODES.STT_NO_SPEECH, '未知 final 帧 → STT_NO_SPEECH')
    assert(Date.now() - startedOther < 400, '未知 final 帧立即收口（不等超时）')
  }

  let noAudio = null
  try {
    await transcribeDoubaoPcm({ apiKey: 'k', endpoint: STT_DEFAULT_ENDPOINT, resourceId: STT_DEFAULT_RESOURCE, pcm: new Uint8Array(), connect: silentConnect })
  } catch (error) {
    noAudio = error
  }
  assertEq(noAudio?.code, VOICE_ERROR_CODES.INVALID_INPUT, '空音频 → INVALID_INPUT')
  return '失败降级 ✓'
})

await r.check('V4', '语音设置：STT 默认值 / 严格 patch / 非法端点拒绝 / sttReady 推导', () => {
  const defaults = normalizeVoiceSettings({}, catalog)
  assertEq(defaults.sttEnabled, false, 'STT 默认关')
  assertEq(defaults.sttEndpoint, STT_DEFAULT_ENDPOINT, '默认端点')
  assertEq(defaults.sttResourceId, STT_DEFAULT_RESOURCE, '默认 Resource')
  assertEq(DEFAULT_VOICE_SETTINGS.sttEnabled, false, 'DEFAULT 同步')

  const enabled = applyVoiceSettingsPatch(defaults, { sttEnabled: true, sttEndpoint: 'wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_nostream', sttResourceId: 'volc.seedasr.sauc.duration' }, catalog)
  assertEq(enabled.sttEnabled, true, 'patch 可开启')
  assertEq(enabled.sttEndpoint, STT_DEFAULT_ENDPOINT, 'patch 端点')

  let bad = null
  try {
    applyVoiceSettingsPatch(defaults, { sttEndpoint: 'wss://evil.example.com/api/v3/plan/x' }, catalog)
  } catch (error) {
    bad = error
  }
  assertEq(bad?.code, VOICE_ERROR_CODES.INVALID_INPUT, '非官方域名拒绝')
  let badScheme = null
  try {
    applyVoiceSettingsPatch(defaults, { sttEndpoint: 'https://openspeech.bytedance.com/api/v3/plan/x' }, catalog)
  } catch (error) {
    badScheme = error
  }
  assertEq(badScheme?.code, VOICE_ERROR_CODES.INVALID_INPUT, '非 wss 拒绝')

  let badPath = null
  try {
    applyVoiceSettingsPatch(
      defaults,
      { sttEndpoint: 'wss://openspeech.bytedance.com/api/v3/tts/unidirectional' },
      catalog
    )
  } catch (error) {
    badPath = error
  }
  assertEq(badPath?.code, VOICE_ERROR_CODES.INVALID_INPUT, '非 plan 路径拒绝（tts 路径不得当 STT）')

  const ready = withVoiceKeyStatus(
    { ...defaults, sttEnabled: true },
    { encryptionAvailable: true, tts: { hasKey: true, tail: '1234' }, clone: { hasKey: false, tail: null } }
  )
  assertEq(ready.sttReady, true, '开关开 + Key → sttReady')
  const noKey = withVoiceKeyStatus(
    { ...defaults, sttEnabled: true },
    { encryptionAvailable: true, tts: { hasKey: false, tail: null }, clone: { hasKey: false, tail: null } }
  )
  assertEq(noKey.sttReady, false, '无 Key → 未就绪')
  return '设置 ✓'
})

await r.check('V5', 'VoiceManager.transcribe：开关关闭/缺 Key 拒绝，成功时注入连接可用', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'umi-voice-stt-'))
  const keys = { tts: 'sk-voice-key' }
  const secrets = {
    async get(kind) {
      return keys[kind] ?? null
    },
    async set(kind, value) {
      keys[kind] = value
    },
    async clear(kind) {
      delete keys[kind]
    },
    async status() {
      return {
        encryptionAvailable: true,
        tts: { hasKey: Boolean(keys.tts), tail: keys.tts ? keys.tts.slice(-4) : null },
        clone: { hasKey: false, tail: null }
      }
    }
  }
  const { connect, state } = fakeConnect((socket) => socket.handlers.onMessage(serverResultFrame('收到啦', true)))
  const manager = createVoiceManager({
    storage: new MemoryVoiceStorage(),
    secrets,
    cacheDir,
    catalog,
    now: () => Date.UTC(2026, 10, 1),
    fetchImpl: async () => {
      throw new Error('不应该走 fetch')
    },
    sttConnect: connect
  })
  try {
    let disabled = null
    try {
      await manager.transcribe({ pcmBase64: PCM.toString('base64') })
    } catch (error) {
      disabled = error
    }
    assertEq(disabled?.code, VOICE_ERROR_CODES.STT_DISABLED, '默认关 → STT_DISABLED')
    assertEq(manager.isSttReady(), false, '未开启时未就绪')

    await manager.updateSettings({ sttEnabled: true })
    assertEq(manager.isSttReady(), true, '开启 + Key → 就绪')
    let tooBig = null
    try {
      await manager.transcribe({ pcmBase64: Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString('base64') })
    } catch (error) {
      tooBig = error
    }
    assertEq(tooBig?.code, VOICE_ERROR_CODES.INVALID_INPUT, '超 2MB 音频拒绝')
    const result = await manager.transcribe({ pcmBase64: PCM.toString('base64') })
    assertEq(result.text, '收到啦', 'manager 返回文本')
    assert(typeof result.durationMs === 'number', '返回耗时')
    assertEq(state.sent[0][1], 0x10, 'manager 走真实协议编码')

    await manager.clearKey('tts')
    let noKey = null
    try {
      await manager.transcribe({ pcmBase64: PCM.toString('base64') })
    } catch (error) {
      noKey = error
    }
    assertEq(noKey?.code, VOICE_ERROR_CODES.KEY_REQUIRED, '缺 Key → KEY_REQUIRED')
    assertEq(manager.isSttReady(), false, 'clearKey 后未就绪')
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
  return 'VoiceManager ✓'
})

await r.check('V6', '角色消费方：降级对象只暴露白名单 reason + recordSttInbound 记账', async () => {
  assertEq(STT_FALLBACK_TEXT, '没听清，能用文字再说一遍吗？', '统一兜底文案')
  const degrade = toSttDegrade({ code: 'VOICE_STT_NO_SPEECH', message: '服务端内部细节不要外泄' })
  assertEq(degrade.degraded, true, 'degraded 标记')
  assertEq(degrade.reason, 'VOICE_STT_NO_SPEECH', '白名单 reason')
  assertEq(degrade.text, '', '不透出文本')
  assert(!JSON.stringify(degrade).includes('服务端内部细节'), '不透传供应商 message')
  const weird = toSttDegrade({ code: 'not-a-code; drop table', message: 'x' })
  assertEq(weird.reason, 'STT_FAILED', '非法 reason 归一')
  const numeric = toSttDegrade({ code: '45000001', message: 'x' })
  assertEq(numeric.reason, 'STT_FAILED', '纯数字供应商 code 不作为对外 reason')
  const details = toSttDegrade({
    code: 'CHARACTER_NOT_READY',
    details: { reason: 'VOICE_STT_NO_SPEECH' },
    message: 'x'
  })
  assertEq(details.reason, 'VOICE_STT_NO_SPEECH', '空文本降级保留 STT_NO_SPEECH 语义')

  const kv = new Map()
  const store = new characterStoreMod.CharacterStore({
    kv: {
      async get(key) {
        return kv.has(key) ? kv.get(key) : null
      },
      async set(key, value) {
        if (value === null) kv.delete(key)
        else kv.set(key, value)
      }
    },
    now: () => Date.UTC(2026, 10, 1)
  })
  const manager = new characterManagerMod.CharacterManager({ store, now: () => Date.UTC(2026, 10, 1) })
  await manager.init()
  await manager.updateSettings({ enabled: true })
  const before = await manager.getState()
  const applied = await manager.recordSttInbound('我想你了')
  const after = await manager.getState()
  assertEq(applied.touched, true, 'recordSttInbound 真的记了一次互动（touched）')
  assertEq(after.lastInteractionAt, Date.UTC(2026, 10, 1), 'STT 互动把 lastInteractionAt 更新到当前时间')
  assert(after.lastInteractionAt > before.lastInteractionAt, 'lastInteractionAt 严格前进')
  assertEq((await manager.getUsage()).calls.chat, 0, 'STT 不计 chat token（它是入站转写）')
  return '角色消费方 ✓'
})

await r.check('V7', '接线锁：voice IPC/preload、VoicePage STT 卡片、角色通道/能力位/设置页、wiring/host 注入', () => {
  const voiceIpc = readFileSync(join(repoRoot, 'electron/main/fish/voice/ipc.ts'), 'utf8')
  assert(voiceIpc.includes("transcribe: 'fish:voice:transcribe'"), 'voice IPC 通道')
  assert(voiceIpc.includes('VOICE_CHANNELS.transcribe'), 'voice IPC handler')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'fish:voice:transcribe'"), 'preload 暴露 voice.transcribe')
  const page = readFileSync(join(repoRoot, 'src/views/voice/VoicePage.vue'), 'utf8')
  assert(page.includes('语音转文字（入站 STT）'), '语音页有 STT 卡片')
  assert(page.includes('sttForm.enabled'), 'STT 开关绑定')
  assert(page.includes('saveSttSettings'), 'STT 保存函数')
  assert(page.includes('VOICE_STT_ENDPOINT'), 'STT 默认端点来自单一真源')

  const types = readFileSync(join(repoRoot, 'electron/main/character/types.ts'), 'utf8')
  assert(types.includes("voiceTranscribe: 'character:voice:transcribe'"), '角色 STT 通道')
  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes('CHARACTER_CHANNELS.voiceTranscribe'), '角色 STT handler')
  assert(ipc.includes('toSttDegrade'), '失败走统一降级')
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(wiring.includes('deps.stt'), 'wiring 注入 STT')
  assert(wiring.includes('settings.voice.sttEnabled'), '角色尊重语音页 STT 开关')
  assert(wiring.includes('recordSttInbound(text)'), '转写成功记关系')
  assert(
    wiring.indexOf('recordSttInbound') > wiring.indexOf('if (!text)'),
    'recordSttInbound 必须在文本非空守卫之后（失败不伪造互动）'
  )
  assert(wiring.includes('sttReady: deps.sttReady'), '角色 status 有 sttReady')
  const host = readFileSync(join(repoRoot, 'electron/main/services/characterHost.ts'), 'utf8')
  assert(host.includes('isSttReady'), 'host 注入 sttReady')
  assert(host.includes('voiceManager!.transcribe'), 'host 注入 transcribe')
  const capabilities = readFileSync(join(repoRoot, 'src/character/capabilities.ts'), 'utf8')
  assert(capabilities.includes('sttReady'), '能力位含 sttReady')
  const settingsPage = readFileSync(join(repoRoot, 'src/character/CharacterSettings.vue'), 'utf8')
  assert(/v-model="draft\.voice\.sttEnabled"[^>]*:disabled="!capabilities\.sttReady"/.test(settingsPage), '角色设置页开关由能力位控制')
  assert(settingsPage.includes('sttEnabled: draft.voice.sttEnabled'), '保存包含 sttEnabled')
  return '接线锁 ✓'
})

await r.check('V8', '能力位推导：sttReady 只认语音设置事实，不恒真也不误判', async () => {
  const capsMod = await import(
    pathToFileURL(bundleEntry('src/character/capabilities.ts', 'character-caps.mjs')).href
  )
  const input = (sttReady) => ({
    character: {
      voice: { hasTtsKey: true, hasCloneKey: false, sttReady },
      activatedCloneCount: 0,
      configuredChannelKeys: []
    }
  })
  assertEq(capsMod.deriveCapabilities(input(true)).character.sttReady, true, '语音事实就绪 → 能力位 true')
  assertEq(capsMod.deriveCapabilities(input(false)).character.sttReady, false, '语音事实未就绪 → 能力位 false')
  assertEq(capsMod.deriveCapabilities(input(undefined)).character.sttReady, false, '缺字段按 false')
  return '能力位 ✓'
})
await r.check('V9', 'WebSocket 帧编解码：mask/长度 126/二进制往返可还原', () => {
  const small = Buffer.from([1, 2, 3, 4, 5])
  const smallDecoded = decodeWsFrames(Buffer.from(encodeWsFrame(0x2, small)))
  assertEq(smallDecoded.frames.length, 1, '小帧解析一帧')
  assertEq(smallDecoded.frames[0].opcode, 0x2, 'opcode 二进制')
  assertEq(Buffer.from(smallDecoded.frames[0].payload).toString('hex'), small.toString('hex'), '小帧内容往返')
  assertEq(smallDecoded.rest.length, 0, '无剩余')

  const medium = Buffer.alloc(200, 7)
  const mediumDecoded = decodeWsFrames(Buffer.from(encodeWsFrame(0x2, medium)))
  assertEq(mediumDecoded.frames[0].payload.length, 200, '126 长度扩展解析')
  assertEq(mediumDecoded.frames[0].payload[199], 7, '长帧内容')

  // 两个帧粘包 + 半个尾帧：应解析出两帧并保留剩余
  const two = Buffer.concat([
    Buffer.from(encodeWsFrame(0x2, Buffer.from([9]))),
    Buffer.from(encodeWsFrame(0x9, Buffer.from([1, 2]))),
    Buffer.from([0x82, 0xff])
  ])
  const decodedTwo = decodeWsFrames(two)
  assertEq(decodedTwo.frames.length, 2, '粘包解析两帧')
  assertEq(decodedTwo.frames[1].opcode, 0x9, 'ping 帧 opcode')
  assertEq(decodedTwo.rest.length, 2, '不完整尾帧留在 rest')
  return 'WebSocket 帧 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character.voice.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
