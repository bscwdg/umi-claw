// test/device-protocol.accept.mjs —— 大肥鱼设备协议 v1 纯核心验收（P0）
//
// 覆盖：消息解析/序列化/字段校验、16KB 控制上限、USB CDC 长度前缀帧、PCM 分块。
// 零 npm 依赖，bundle 真源码 electron/main/device/protocol.ts。

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/device/protocol.ts', 'device-protocol.mjs')).href
)

const {
  DEVICE_PROTOCOL_VERSION,
  DEVICE_MAX_CONTROL_BYTES,
  DEVICE_MAX_CHUNK_BYTES,
  DEVICE_MAX_AUDIO_BYTES,
  DEVICE_MAX_FRAME_BYTES,
  DeviceProtocolError,
  parseDeviceMessage,
  parseHostMessage,
  encodeMessage,
  encodeSerialFrame,
  SerialFrameDecoder,
  splitPcmChunks
} = mod

const r = new Recorder('device-protocol')

function assertThrows(fn, label) {
  let thrown = null
  try {
    fn()
  } catch (error) {
    thrown = error
  }
  assert(Boolean(thrown), `${label} 应抛错`)
  assert(thrown instanceof DeviceProtocolError, `${label} 应抛 DeviceProtocolError`)
  return thrown
}

/** 属性顺序不参与比较（解析器构造顺序与手写期望不必一致） */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])])
    )
  }
  return value
}

await r.check('D1', '常量与设备 → 主机消息解析/序列化往返', () => {
  assertEq(DEVICE_PROTOCOL_VERSION, 1, '协议版本')
  assertEq(DEVICE_MAX_AUDIO_BYTES, 1_920_000, '60s 音频上限')
  assertEq(DEVICE_MAX_CHUNK_BYTES, 4096, '单块上限')
  assertEq(DEVICE_MAX_CONTROL_BYTES, 16 * 1024, '控制消息上限')
  assertEq(DEVICE_MAX_FRAME_BYTES, 64 * 1024, '单帧上限')

  const messages = [
    { type: 'hello', protocol: 1, deviceId: 'feiyu-001', name: '桌面机', firmware: '0.1.0', capabilities: ['mic'] },
    { type: 'auth', deviceId: 'feiyu-001', token: 'abc' },
    { type: 'ping', ts: 123 },
    { type: 'audio_start', turnId: 't-1', format: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    { type: 'audio_end', turnId: 't-1' },
    { type: 'cancel', turnId: 't-1', reason: 'user' }
  ]
  for (const message of messages) {
    const parsed = parseDeviceMessage(encodeMessage(message))
    assertDeepEq(canonical(parsed), canonical(message), `设备消息往返 ${message.type}`)
  }
  return '6 类设备消息 ✓'
})

await r.check('D2', '主机 → 设备消息解析/序列化往返', () => {
  const messages = [
    { type: 'pair_required', deviceId: 'feiyu-001' },
    { type: 'pair_approved', deviceId: 'feiyu-001', token: 'tok' },
    { type: 'ready', protocol: 1, deviceId: 'feiyu-001', hostVersion: '5.2.3' },
    { type: 'pong', ts: 99 },
    { type: 'stt_result', turnId: 't-1', text: '你好' },
    { type: 'reply_text', turnId: 't-1', text: '好呀', emotion: '开心', blocked: false },
    { type: 'tts_start', turnId: 't-1', format: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    { type: 'tts_end', turnId: 't-1' },
    { type: 'state', state: 'speaking', turnId: 't-1' },
    { type: 'error', turnId: 't-1', code: 'TTS_NOT_READY', message: '未配置', retryable: true },
    { type: 'aborted', turnId: 't-1' }
  ]
  for (const message of messages) {
    const parsed = parseHostMessage(encodeMessage(message))
    assertDeepEq(canonical(parsed), canonical(message), `主机消息往返 ${message.type}`)
  }
  return '11 类主机消息 ✓'
})

await r.check('D3', '非法消息/字段全部拒绝，不透传坏数据', () => {
  assertThrows(() => parseDeviceMessage('not json'), '非 JSON')
  assertThrows(() => parseDeviceMessage({ type: 'nope' }), '未知设备消息')
  assertThrows(() => parseDeviceMessage({ type: 'hello', protocol: 1 }), 'hello 缺 deviceId')
  assertThrows(
    () => parseDeviceMessage({ type: 'hello', protocol: 1, deviceId: 'bad id!' }),
    'deviceId 非法字符'
  )
  assertThrows(
    () => parseDeviceMessage({ type: 'hello', protocol: 1, deviceId: 'a'.repeat(65) }),
    'deviceId 超长'
  )
  assertThrows(() => parseDeviceMessage({ type: 'auth', deviceId: 'dev', token: '' }), '空 token')
  assertThrows(
    () => parseDeviceMessage({ type: 'audio_start', turnId: 't-1', format: 'pcm_s16le', sampleRate: '16000', channels: 1 }),
    'sampleRate 非数字'
  )
  assertThrows(
    () => parseDeviceMessage({ type: 'audio_start', turnId: 'bad id', format: 'pcm_s16le', sampleRate: 16000, channels: 1 }),
    'turnId 非法'
  )
  assertThrows(() => parseHostMessage({ type: 'state', state: 'busy' }), '非法 state')
  assertThrows(() => parseHostMessage({ type: 'error', code: 'bad-code' }), '非法 error code')
  assertThrows(() => parseHostMessage({ type: 'ready', protocol: '1' }), 'protocol 非数字')
  assertThrows(() => parseHostMessage({ type: 'unknown' }), '未知主机消息')
  return '拒绝 12 类坏输入 ✓'
})

await r.check('D4', '控制消息 16KB UTF-8 上限', () => {
  // ASCII 16KB 以内可发；超过 16KB 字节直接拒绝（按 UTF-8 字节，不按字符数）
  const okText = 'a'.repeat(15000)
  const ok = parseHostMessage({ type: 'reply_text', turnId: 't-1', text: okText })
  assertEq(ok.text.length, okText.length, '16KB 内可解析')
  const tooLong = JSON.stringify({
    type: 'stt_result',
    turnId: 't-1',
    text: 'a'.repeat(DEVICE_MAX_CONTROL_BYTES)
  })
  assertThrows(() => parseHostMessage(tooLong), '控制消息超 16KB')
  // 多字节字符按 UTF-8 字节数计，不按字符数计
  const chineseOver = JSON.stringify({ type: 'reply_text', turnId: 't-1', text: '啊'.repeat(6000) })
  assert(Buffer.byteLength(chineseOver, 'utf8') > DEVICE_MAX_CONTROL_BYTES, '测试样本确实超过 16KB 字节')
  assertThrows(() => parseHostMessage(chineseOver), '中文超字节上限')
  return 'UTF-8 字节口径 ✓'
})

await r.check('D5', 'USB CDC 长度前缀帧：往返/粘包/半包/超限/坏类型', () => {
  const json = Buffer.from('{"type":"ping"}', 'utf8')
  const pcm = Buffer.alloc(1280, 7)
  const f1 = encodeSerialFrame('json', json)
  const f2 = encodeSerialFrame('pcm', pcm)
  // 头部：4 字节大端长度 + 类型
  assertEq(Buffer.from(f1).readUInt32BE(0), json.length, '长度只含载荷')
  assertEq(f1[4], 0, 'JSON 类型 0')
  assertEq(f2[4], 1, 'PCM 类型 1')
  assertEq(Buffer.from(f1).subarray(5).toString('utf8'), json.toString('utf8'), '载荷完整')

  const decoder = new SerialFrameDecoder()
  const sticky = Buffer.concat([f1, f2])
  const frames = decoder.push(sticky)
  assertEq(frames.length, 2, '粘包拆出两帧')
  assertEq(frames[0].kind, 'json', '第 1 帧类型')
  assertEq(frames[0].payload.length, json.length, '第 1 帧长度')
  assertEq(frames[1].kind, 'pcm', '第 2 帧类型')
  assertEq(frames[1].payload.length, 1280, '第 2 帧长度')
  assertEq(frames[1].payload[0], 7, '第 2 帧内容')

  const partial = decoder.push(f2.subarray(0, 7))
  assertEq(partial.length, 0, '半包不产出')
  const rest = decoder.push(f2.subarray(7))
  assertEq(rest.length, 1, '补齐后产出一帧')
  assertEq(rest[0].payload.length, 1280, '补齐长度')

  assertThrows(() => encodeSerialFrame('json', Buffer.alloc(DEVICE_MAX_FRAME_BYTES + 1)), '编码超 64KB')
  assertThrows(() => decoder.push(Buffer.from([0, 0, 0, 1, 9, 0])), '未知帧类型')

  // 长度字段超限时立即拒绝，不缓存无限增长
  const badLength = Buffer.alloc(5)
  badLength.writeUInt32BE(DEVICE_MAX_FRAME_BYTES + 1, 0)
  badLength[4] = 0
  assertThrows(() => decoder.push(badLength), '解码长度超 64KB')
  return '帧编解码 ✓'
})

await r.check('D6', 'PCM 分块：40ms=1280 字节、尾巴保留、参数校验', () => {
  const pcm = Buffer.alloc(3000, 3)
  const chunks = splitPcmChunks(pcm)
  assertEq(chunks.length, 3, '3000 字节切 3 块')
  assertEq(chunks[0].length, 1280, '第 1 块 1280')
  assertEq(chunks[1].length, 1280, '第 2 块 1280')
  assertEq(chunks[2].length, 440, '尾巴 440')
  assertEq(chunks.reduce((sum, c) => sum + c.length, 0), 3000, '总量守恒')
  assertThrows(() => splitPcmChunks(pcm, 0), 'chunk 0')
  assertThrows(() => splitPcmChunks(pcm, 5000), 'chunk 超 4KB')
  assertEq(splitPcmChunks(new Uint8Array(0)).length, 0, '空音频不产块')
  return '分块 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-device-protocol.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
