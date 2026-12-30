// test/device-pairing.accept.mjs —— 真实配对的持久化 / 控制器 / IPC / WP-B 协商加固
//
// 覆盖：
// P1 pairingStore 原子读写、只允许哈希、坏记录跳过；
// P2 设备桥控制器在无开发 token 时可启动，透传列表/批准（含 codeConfirmed）/解除/清理；
// P3 硬件设备 UI + IPC + preload 的配对接线锁（WP-B 只锁 IPC/preload 透传，卡片 UI 属 WP-C）；
// P4 码协商绑定 canonical session、定向批准、同 ID 第二条连接拿不到 token、断线重新协商；
// P5 配对状态机 beginPairingSession/confirmCode/定向 token/过期/legacy 后备；
// P6 auth 连续失败限流 RATE_LIMITED + retryAfterSec、成功清零；
// P7 连接级限流（同 IP 新连接在传输层被拒）；
// P8 hello 级限流；P9 pending 列表 TTL/字段口径（paired 不泄漏码）。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket as FakeWebSocket } from './fixtures/fake-ws.mjs'
import {
  Recorder,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  waitFor,
  writeJson
} from './_lib.mjs'

const storeMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/pairingStore.ts', 'device-pairing-store.mjs')).href
)
const controllerMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/bridgeController.ts', 'device-pairing-controller.mjs')).href
)
const pairCodeMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/pairCode.ts', 'device-pairing-pair-code.mjs')).href
)
const { readPairingStore, writePairingStore } = storeMod
const { createDeviceBridgeController } = controllerMod
const { derivePairCode, formatPairCodeForDisplay } = pairCodeMod
const r = new Recorder('device-pairing')

await r.check('P1', '配对记录文件：原子写/读回、只落哈希、坏文件/坏条目降级', () => {
  const dir = mkdtempSync(join(tmpDir, 'pairing-'))
  const file = join(dir, 'device-bridge.json')
  try {
    assertEq(readPairingStore(file).length, 0, '文件不存在返回空')
    const tokenHash = 'a'.repeat(64)
    writePairingStore(file, [
      {
        deviceId: 'feiyu-esp32',
        tokenHash,
        pairedAt: 123,
        name: '大肥鱼',
        firmware: '0.3.0',
        token: 'should-not-be-written'
      }
    ])
    const raw = readFileSync(file, 'utf8')
    assert(raw.includes(tokenHash), '文件包含哈希')
    assert(!raw.includes('should-not-be-written'), '绝不写明文 token')
    const loaded = readPairingStore(file)
    assertEq(loaded.length, 1, '读回 1 条')
    assertEq(loaded[0].name, '大肥鱼', 'name 保留')
    assertEq(loaded[0].firmware, '0.3.0', 'firmware 保留')
    assertEq(loaded[0].tokenHash, tokenHash, 'tokenHash 保留')

    // 覆盖写 + 坏记录跳过
    writePairingStore(file, [
      { deviceId: 'ok-device', tokenHash, pairedAt: 1 },
      { deviceId: 'bad-device', tokenHash: 'zz', pairedAt: 1 },
      { deviceId: 'bad/id', tokenHash, pairedAt: 1 }
    ])
    const filtered = readPairingStore(file)
    assertEq(filtered.length, 1, '坏记录被跳过')
    assertEq(filtered[0].deviceId, 'ok-device', '保留有效记录')
    writePairingStore(file, [])
    assertEq(readPairingStore(file).length, 0, '允许清空')
    writeFileSync(file, '{bad-json', 'utf8')
    assertEq(readPairingStore(file).length, 0, '损坏 JSON 降级为空，不阻断启动')
    return '存储边界 ✓'
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await r.check('P2', '控制器：无开发 token 也可启动配对模式，list/approve/unpair/clear 透传', async () => {
  const voiceTurn = {
    sttReady: async () => true,
    ttsEnabled: async () => true,
    transcribe: async () => ({ text: 'x' }),
    chat: () => ({ done: Promise.resolve({ text: 'x', aborted: false }), cancel: () => undefined })
  }
  const voiceManager = {
    speak: async () => ({ audioId: 'a' }),
    readAudio: async () => ({ mime: 'audio/wav', bytes: new Uint8Array() }),
    cancel: async () => undefined
  }
  let created = 0
  let approved = []
  let approvedOpts = []
  let unpaired = []
  let cleared = 0
  const createService = () => {
    created += 1
    return {
      start: async () => ({ host: '127.0.0.1', port: 17321 }),
      stop: async () => undefined,
      status: () => ({ running: true, host: '127.0.0.1', port: 17321, connections: 0 }),
      listDevices: () => [
        { deviceId: 'feiyu-esp32', paired: true, pending: false, online: true }
      ],
      approvePairing: (deviceId, opts) => {
        approved.push(deviceId)
        approvedOpts.push(opts)
        return true
      },
      unpair: (deviceId) => {
        unpaired.push(deviceId)
        return true
      },
      clearPairings: () => {
        cleared += 1
        return true
      }
    }
  }
  const controller = createDeviceBridgeController({
    voiceManager,
    env: {},
    isPackaged: false,
    isCharacterEnabled: () => true,
    createService
  })
  await controller.attachVoiceTurn(voiceTurn)
  const status = await controller.applySettings({ enabled: true, bindLan: false, port: 17321 })
  assertEq(created, 1, '无开发 token 时设置启用即可启动')
  assertEq(status.running, true, '状态 running')
  assertEq(status.available, true, '语音/角色就绪即可用')
  assertEq(status.devTokenConfigured, false, '无开发 token 标记')
  assertEq(controller.listDevices().length, 1, 'listDevices 透传')
  assertEq(controller.approvePairing('feiyu-esp32'), true, 'approvePairing 透传')
  assertEq(controller.approvePairing('feiyu-esp32', { codeConfirmed: true }), true, '带确认批准透传')
  assertEq(controller.unpair('feiyu-esp32'), true, 'unpair 透传')
  assertEq(controller.clearPairings(), true, 'clearPairings 透传')
  assertEq(approved.join(','), 'feiyu-esp32,feiyu-esp32', '批准收到 deviceId')
  assertEq(approvedOpts[1]?.codeConfirmed, true, 'codeConfirmed 透传到 service')
  assertEq(unpaired.join(','), 'feiyu-esp32', '解除收到 deviceId')
  assertEq(cleared, 1, '清理收到调用')
  await controller.applySettings({ enabled: false, bindLan: false, port: 17321 })
  await controller.stop()
  return '控制器配对透传 ✓'
})

await r.check('P3', '硬件设备 UI/API：待配对/已配对列表、批准/解除按钮与 IPC/preload', () => {
  const component = readFileSync(join(repoRoot, 'src/character/CharacterHardware.vue'), 'utf8')
  assert(component.includes('待配对设备'), '待配对设备区')
  assert(component.includes('已配对设备'), '已配对设备区')
  // WP-C：按钮文案改为「码一致，批准配对」（兼容旧无码固件时回落「仍要批准配对」）
  assert(component.includes('码一致，批准配对'), '码一致批准按钮文案')
  assert(component.includes('解除配对'), '解除按钮')
  assert(component.includes("emit('approve'"), 'approve 事件')
  assert(/approve:\s*\[deviceId:\s*string,\s*options:\s*\{\s*codeConfirmed:\s*true\s*\}\]/.test(component),
    'approve emit 签名带 codeConfirmed:true')
  assert(component.includes('codeConfirmed: true'), '点击批准时携带 codeConfirmed:true')
  assert(component.includes("emit('unpair'"), 'unpair 事件')
  assert(component.includes('deviceLabel'), '显示设备名/ID')
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(page.includes(':devices="deviceBridgeDevices"'), '角色页传设备列表')
  assert(page.includes('@approve="approveDevicePairing"'), '批准接线')
  assert(page.includes('@unpair="unpairDevice"'), '解除接线')
  assert(page.includes('window.api.character.device.list()'), '读取设备列表')
  // WP-C：CharacterPage 把第二参 { codeConfirmed } 透传给 preload
  assert(/async function approveDevicePairing\(\s*deviceId:\s*string,\s*options[^)]*\)/.test(page),
    'approveDevicePairing 接收 options')
  assert(/device\.approve\(\s*deviceId,\s*\{\s*codeConfirmed:\s*options\?\.codeConfirmed\s*===\s*true\s*\}\s*\)/.test(page),
    'CharacterPage 透传 codeConfirmed 到 preload')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'character:device:list'"), 'list 通道')
  assert(preload.includes("'character:device:approve'"), 'approve 通道')
  assert(preload.includes("'character:device:unpair'"), 'unpair 通道')
  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceList'), 'IPC list handler')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceApprove'), 'IPC approve handler')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceUnpair'), 'IPC unpair handler')
  // WP-B：IPC 只接受严格布尔 codeConfirmed 并透传；禁止把内部跳过确认的提权标志从渲染端传入
  assert(/codeConfirmed\s*===\s*true/.test(ipc), 'IPC 白名单读取 payload.codeConfirmed === true')
  assert(!/legacy/.test(ipc), 'IPC 不接受/不透传内部提权标志（legacy 零命中）')
  assert(/approve:\s*\(deviceId:\s*string,\s*opts\?:/.test(preload), 'preload approve 支持 opts 入参')
  assert(
    /codeConfirmed:\s*opts\?\.codeConfirmed\s*===\s*true/.test(preload),
    'preload 仅透传布尔 codeConfirmed'
  )
  const controller = readFileSync(join(repoRoot, 'electron/main/device/bridgeController.ts'), 'utf8')
  assert(controller.includes('approvePairing'), '控制器 approve')
  assert(controller.includes('clearPairings'), '控制器清理')
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(wiring.includes('clearPairings'), '删除全部时清设备配对')
  assert(wiring.includes('devicePairingFilePath'), '删除全部时清配对文件')
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('pairingPath: devicePairingFilePath(configManager.getDataDir())'), '启动时传入配对文件路径')
  assert(index.includes('devicePairingFilePath(configManager.getDataDir())'), '配对文件路径单一来源')
  assert(index.includes('deleteAllCleanupPaths'), '宿主删除全部清理路径')
  return 'UI/API 接线 ✓'
})

// 构造一个 fake-ws 驱动的真实 service；P4/P6/P7 共用。options.rateLimits 可注入小阈值。
async function startFakePairingService(options = {}) {
  const serviceMod = await import(
    pathToFileURL(
      bundleEntry('electron/main/services/deviceBridge.ts', `pairing-service-${options.tag ?? 'fake'}.mjs`, {
        alias: [`ws=${join(repoRoot, 'test/fixtures/fake-ws.mjs').replace(/\\/g, '/')}`]
      })
    ).href
  )
  const dir = mkdtempSync(join(tmpDir, `pairing-${options.tag ?? 'svc'}-`))
  const file = join(dir, 'device-bridge.json')
  const voiceTurn = {
    sttReady: async () => true,
    ttsEnabled: async () => true,
    transcribe: async () => ({ text: 'x' }),
    chat: () => ({ done: Promise.resolve({ text: 'x', aborted: false }), cancel: () => undefined })
  }
  const voiceManager = {
    speak: async () => ({ audioId: 'a' }),
    readAudio: async () => ({ mime: 'audio/wav', bytes: new Uint8Array() }),
    cancel: async () => undefined
  }
  globalThis.__dshFakeWsServers = []
  let failSave = false
  const service = serviceMod.createDeviceBridgeService({
    voiceTurn,
    voiceManager,
    port: 17321,
    host: '127.0.0.1',
    devToken: options.devToken ?? '',
    hostVersion: 'test',
    ...(options.now ? { now: options.now } : {}),
    ...(options.rateLimits ? { rateLimits: options.rateLimits } : {}),
    loadPairedRecords: () => readPairingStore(file),
    savePairedRecords: (records) => {
      if (failSave) throw new Error('disk full')
      writePairingStore(file, records)
    },
    logger: () => undefined
  })
  await service.start()
  const server = globalThis.__dshFakeWsServers.at(-1)
  const connect = (remoteAddress = '127.0.0.1') => {
    // B1：必须在 emit('connection') 之前把 remoteAddress 放进 req（真实 ws 给
    // (ws, req)，req.socket.remoteAddress 可用）；不能先 connect() 再挂 _socket，
    // 因为 fake 夹具在 connect() 内已同步 emit connection。
    const socket = new FakeWebSocket()
    const req = { socket: { remoteAddress } }
    server.emit('connection', socket, req)
    return socket
  }
  const send = (socket, message) =>
    socket.emit('message', Buffer.from(JSON.stringify(message), 'utf8'), false)
  const decode = (socket) => socket.sent.map((buf) => JSON.parse(buf.toString('utf8')))
  return {
    service,
    file,
    dir,
    server,
    connect,
    send,
    decode,
    setFailSave: (v) => {
      failSave = v
    },
    async stop() {
      await service.stop()
      delete globalThis.__dshFakeWsServers
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

await r.check('P4', '真实服务（fake ws）：码协商绑定原 session、定向批准、同 ID 冒领拿不到 token、断线重新协商', async () => {
  const env = await startFakePairingService({ tag: 'p4' })
  const { service, connect, send, decode } = env
  try {
    assert(Boolean(env.server?.connect), '服务创建了 fake WebSocketServer')

    // —— 受害者连接：带 pairNonce 的 hello，进入码协商 ——
    const victim = connect('192.168.31.78')
    const nonce = 'MDEyMzQ1Njc4OWFiY2RlZg'
    send(victim, {
      type: 'hello', protocol: 1, deviceId: 'dev-sim', name: 'Sim', firmware: '0.4', pairNonce: nonce
    })
    await waitFor(() => decode(victim).some((m) => m.type === 'pair_required'), { label: 'victim pair_required' })
    const required = decode(victim).find((m) => m.type === 'pair_required')
    assert(typeof required.challenge === 'string' && required.challenge.length >= 8, 'pair_required 带 challenge')
    assertEq(required.code, derivePairCode(nonce, required.challenge), '宿主下发的 code 与派生一致（供 UI 显示）')
    assertEq(required.codeTtlSec, 300, 'codeTtlSec=300')

    const pending = service.listDevices()
    assertEq(pending[0]?.pending, true, '待配对设备进入列表')
    assertEq(pending[0]?.pairCode, required.code, '列表 pending 带 canonical pairCode')
    assertEq(pending[0]?.codeConfirmed, false, '未确认前 codeConfirmed=false')
    assert(typeof pending[0]?.codeExpiresAt === 'number', 'pending 带 codeExpiresAt')
    assertEq(pending[0]?.paired, false, '未 approved/auth 前不标 paired')

    // 未 confirmCode 的批准被拒（新契约：不能跳过码确认）
    assertEq(service.approvePairing('dev-sim'), false, '未确认码时 approve 被拒')

    // —— 攻击者：同 deviceId 的第二条【并发】连接（不同 pairNonce → 独立 challenge/code） ——
    // B2 裁决：首连接是 canonical 协商会话；并发的后连接只在本连接获得独立 challenge，
    // 不替换 registry/列表绑定的 canonical 码，批准只定向发给 canonical（最早在线）会话。
    const attacker = connect('192.168.31.99')
    const attackerNonce = 'YW5vdGhlcjE2Ynl0ZXMhISEhISEhISE'
    send(attacker, {
      type: 'hello', protocol: 1, deviceId: 'dev-sim', name: 'Sim', firmware: '0.4', pairNonce: attackerNonce
    })
    await waitFor(() => decode(attacker).some((m) => m.type === 'pair_required'), { label: 'attacker pair_required' })
    const attackerRequired = decode(attacker).find((m) => m.type === 'pair_required')
    assert(/^[A-Za-z0-9_-]{8,64}$/.test(attackerRequired.challenge), '攻击者 challenge 合法')
    assertEq(
      attackerRequired.code,
      derivePairCode(attackerNonce, attackerRequired.challenge),
      '攻击者会话的 code 由其自己的 nonce/challenge 正确派生'
    )
    assert(attackerRequired.challenge !== required.challenge, '冒名会话拿到不同 challenge')
    assert(attackerRequired.code !== required.code, '冒名会话显示不同码（用户不会确认）')
    // 关键：canonical 列表仍是受害者首连接的码，没被后到的攻击者连接替换
    const canonicalAfterSecondHello = service.listDevices().find((d) => d.deviceId === 'dev-sim')
    assertEq(canonicalAfterSecondHello.pairCode, required.code, '并发二连不替换 canonical 列表码')
    assertEq(canonicalAfterSecondHello.codeConfirmed, false, 'canonical 仍待确认')

    // 用户核对的是设备（受害者 canonical）屏上的码：approve 只定向发给 canonical victim
    assertEq(service.approvePairing('dev-sim', { codeConfirmed: true }), true, '确认码后批准')
    await waitFor(() => decode(victim).some((m) => m.type === 'pair_approved'), { label: 'victim pair_approved' })
    const approvedMessage = decode(victim).find((m) => m.type === 'pair_approved')
    assertEq(approvedMessage.challenge, required.challenge, 'pair_approved 回带受害者 challenge')

    // 攻击者连接被当作重复配对连接关闭，且收不到 pair_approved/token
    await waitFor(() => attacker.readyState === 3, { label: '攻击者重复连接被关闭' })
    assertEq(
      decode(attacker).some((m) => m.type === 'pair_approved'),
      false,
      '冒名连接收不到 pair_approved'
    )
    assertEq(readPairingStore(env.file).length, 0, '仅批准、设备未 auth 前不写盘')
    assertEq(service.listDevices()[0]?.paired, false, '仅批准时列表不标 paired')

    // 受害者用定向收到的 token auth → ready → 落盘
    send(victim, { type: 'auth', deviceId: 'dev-sim', token: approvedMessage.token })
    await waitFor(() => decode(victim).some((m) => m.type === 'ready'), { label: 'ready' })
    assertEq(readPairingStore(env.file).length, 1, 'auth 成功后写盘')
    assertEq(readPairingStore(env.file)[0].deviceId, 'dev-sim', '写盘设备 ID')
    assert(!JSON.stringify(readPairingStore(env.file)).includes(approvedMessage.token), '写盘不含 token')
    const pairedView = service.listDevices().find((d) => d.deviceId === 'dev-sim')
    assertEq(pairedView?.paired, true, 'auth 成功后列表 paired')
    assertEq(pairedView?.pairCode, undefined, '已配对设备绝不返回 pairCode')
    assertEq(pairedView?.codeConfirmed, undefined, '已配对设备绝不返回 codeConfirmed')
    assertEq(pairedView?.codeExpiresAt, undefined, '已配对设备绝不返回 codeExpiresAt')

    // —— 解除配对：写盘失败时返回 false，不能假报成功 ——
    env.setFailSave(true)
    assertEq(service.unpair('dev-sim'), false, '写盘失败时 unpair 返回 false')
    assertEq(service.listDevices()[0]?.paired, true, '写盘失败时保留 paired')
    env.setFailSave(false)
    assertEq(service.unpair('dev-sim'), true, '恢复正常后 unpair 成功')
    await waitFor(() => victim.readyState === 3, { label: 'unpair 断开连接' })
    assertEq(readPairingStore(env.file).length, 0, '解除后记录为空')
    assertEq(service.listDevices().length, 0, '解除后设备列表为空')

    // —— 批准后断线、auth 前断开：新连接 hello 不再重发旧 token，而是重新协商 ——
    const re = await startFakePairingService({ tag: 'p4b' })
    try {
      const first = re.connect()
      send(first, { type: 'hello', protocol: 1, deviceId: 'dev-re', pairNonce: nonce })
      await waitFor(() => re.decode(first).some((m) => m.type === 'pair_required'), { label: 'first required' })
      const firstRequired = re.decode(first).find((m) => m.type === 'pair_required')
      assertEq(re.service.approvePairing('dev-re', { codeConfirmed: true }), true, '批准')
      await waitFor(() => re.decode(first).some((m) => m.type === 'pair_approved'), { label: 'first approved' })
      const oldToken = re.decode(first).find((m) => m.type === 'pair_approved').token
      first.close()
      await waitFor(() => first.readyState === 3, { label: '断开原批准连接' })

      const second = re.connect()
      send(second, { type: 'hello', protocol: 1, deviceId: 'dev-re', pairNonce: attackerNonce })
      await waitFor(() => re.decode(second).some((m) => m.type === 'pair_required'), { label: '新连接重新协商' })
      const newRequired = re.decode(second).find((m) => m.type === 'pair_required')
      assertEq(
        re.decode(second).some((m) => m.type === 'pair_approved'),
        false,
        '新连接 hello 不再收到重发的 pair_approved（旧漏洞已堵）'
      )
      assert(/^[A-Za-z0-9_-]{8,64}$/.test(newRequired.challenge ?? ''), '新连接得到合法新 challenge')
      assert(
        newRequired.challenge !== firstRequired.challenge,
        '同一 service 内重连 challenge 不同于该设备首次协商（重新 challenge）'
      )
      assertEq(
        newRequired.code,
        derivePairCode(attackerNonce, newRequired.challenge),
        '重连 code 按新 challenge 派生'
      )
      // 旧批准 token 已随重新协商失效
      send(second, { type: 'auth', deviceId: 'dev-re', token: oldToken })
      await waitFor(() => re.decode(second).some((m) => m.type === 'error'), { label: '旧 token 被拒' })
      const err = re.decode(second).find((m) => m.type === 'error')
      assertEq(err.code, 'AUTH_FAILED', '旧 token 鉴权失败')
    } finally {
      await re.stop()
    }
  } finally {
    await env.stop()
  }
  return '定向协商/反冒领/断线重协商 ✓'
})

await r.check('P5', '配对状态机（registry）：beginPairingSession/confirmCode/定向 token/过期/legacy 后备', async () => {
  const pairingMod = await import(
    pathToFileURL(bundleEntry('electron/main/device/pairing.ts', 'device-pairing-state.mjs')).href
  )
  const { DevicePairingRegistry } = pairingMod
  let clock = 5_000
  const registry = new DevicePairingRegistry({ pendingTtlMs: 1000, maxPending: 8, now: () => clock })

  // 首次协商：生成 challenge+code，绑定 sessionId
  const begun = registry.beginPairingSession('dev-x', {
    pairNonce: 'MDEyMzQ1Njc4OWFiY2RlZg',
    sessionId: 'sess-1',
    meta: { name: 'X' }
  })
  assert(/^[A-Za-z0-9_-]{8,64}$/.test(begun?.challenge ?? ''), 'challenge 为合法 base64url')
  assert(/^[0-9]{6}$/.test(begun.code), '返回 6 位 code')
  assertEq(begun.code, derivePairCode('MDEyMzQ1Njc4OWFiY2RlZg', begun.challenge), 'code 派生正确')
  assertEq(begun.codeTtlSec, 300, 'beginPairingSession 返回 codeTtlSec=300')

  // 错误 session 不能确认码
  assertEq(registry.confirmCode('dev-x', 'sess-other'), false, 'sessionId 不匹配不能 confirm')
  assertEq(registry.confirmCode('dev-x', 'sess-1'), true, '绑定 session 确认成功')

  // 未确认不能 approve（默认安全路径）
  const fresh = new DevicePairingRegistry({ now: () => clock })
  fresh.beginPairingSession('dev-y', { pairNonce: 'MDEyMzQ1Njc4OWFiY2RlZg', sessionId: 'sy' })
  assertEq(fresh.approve('dev-y'), null, '未 confirmCode 的 approve 被拒')

  // 确认后 approve：approval 携带 sessionId/challenge，可按 session 取 token
  const approved = registry.approve('dev-x')
  assert(Boolean(approved?.token), 'confirm 后 approve 返回 token')
  const scoped = registry.getApprovalTokenForSession('dev-x', 'sess-1')
  assertEq(scoped?.token, approved.token, '原 session 可取 token')
  assertEq(scoped?.challenge, begun.challenge, '定向 token 带 challenge')
  assertEq(registry.getApprovalTokenForSession('dev-x', 'sess-2'), null, '非绑定 session 取不到 token')

  // 旧的「任意新 hello 重发 token」接口已移除（防止回退到漏洞语义）
  assertEq(typeof registry.getApprovalToken, 'undefined', 'getApprovalToken 已删除')

  // 过期码不能 confirm / approve
  clock += 1001
  assertEq(registry.confirmCode('dev-x', 'sess-1'), false, '过期后不能 confirm')
  assertEq(registry.getApprovalTokenForSession('dev-x', 'sess-1'), null, '过期 approval 取不到 token')

  // legacy 显式后备（开发 token / 旧测试）：无码也可 approve，但必须显式传 legacy:true
  const legacy = new DevicePairingRegistry({ now: () => clock })
  legacy.registerPending('dev-legacy')
  assertEq(legacy.approve('dev-legacy'), null, '默认不允许无码 approve')
  const legacyApproved = legacy.approve('dev-legacy', { legacy: true })
  assert(Boolean(legacyApproved?.token), '显式 legacy:true 可批准（旧固件/开发后备）')

  // 同一设备重新 begin 会替换旧协商（新 challenge/code/session），旧 session 失效
  const re = new DevicePairingRegistry({ now: () => clock })
  const first = re.beginPairingSession('dev-z', { pairNonce: 'MDEyMzQ1Njc4OWFiY2RlZg', sessionId: 'a' })
  re.confirmCode('dev-z', 'a')
  re.approve('dev-z')
  const second = re.beginPairingSession('dev-z', { pairNonce: 'YW5vdGhlcjE2Ynl0ZXMhISEhISEhISE', sessionId: 'b' })
  assert(second.challenge !== first.challenge, '重新协商生成新 challenge')
  assertEq(re.getApprovalTokenForSession('dev-z', 'a'), null, '旧 approval 被新协商替换，旧 session 取不到')
  return '配对状态机 ✓'
})

await r.check('P6', '限流接线：auth 连续失败返回 RATE_LIMITED+retryAfterSec，成功清零', async () => {
  // 极小阈值 + 可快进时钟：5 次失败进 60s 冷却；这里用 3 次/200ms 便于验证恢复
  let now = 1_000_000
  const env = await startFakePairingService({
    tag: 'p6',
    devToken: 'dev-token',
    rateLimits: {
      now: () => now,
      authMaxFailures: 3,
      authCooldownMs: 200,
      authBackoffFactor: 2,
      authMaxCooldownMs: 1_000
    }
  })
  try {
    const { connect, send, decode, service } = env
    const attempt = async (token) => {
      const ws = connect('10.0.0.6')
      send(ws, { type: 'hello', protocol: 1, deviceId: 'dev-rate' })
      await waitFor(
        () => decode(ws).some((m) => m.type === 'pair_required' || m.type === 'ready' || m.type === 'error'),
        { label: 'hello 响应' }
      )
      // 只统计发送 auth 之后的【新增帧】，避免被 hello 阶段已有的 error 帧满足等待
      const beforeAuth = decode(ws).length
      send(ws, { type: 'auth', deviceId: 'dev-rate', token })
      await waitFor(
        () => decode(ws).slice(beforeAuth).some((m) => m.type === 'error' || m.type === 'ready'),
        { label: 'auth 结果（仅新增帧）' }
      )
      const newMessages = decode(ws).slice(beforeAuth)
      return { ws, newMessages, messages: decode(ws) }
    }

    // 前 3 次错误 token：第 3 次失败进入冷却
    for (let i = 1; i <= 3; i += 1) {
      const { ws, newMessages } = await attempt('wrong-token')
      const err = newMessages.filter((m) => m.type === 'error').at(-1)
      if (i < 3) {
        assertEq(err.code, 'AUTH_FAILED', `第 ${i} 次普通失败 AUTH_FAILED`)
      } else {
        assertEq(err.code, 'RATE_LIMITED', '第 3 次失败触发 RATE_LIMITED')
        assert(typeof err.retryAfterSec === 'number' && err.retryAfterSec >= 1, '第 3 次带 retryAfterSec')
      }
      await waitFor(() => ws.readyState === 3, { label: 'auth 失败关闭连接' })
    }

    // 冷却期内即使 token 正确也直接 RATE_LIMITED（不校验），且必须带 retryAfterSec
    const blocked = await attempt('dev-token')
    const blockedErr = blocked.newMessages.filter((m) => m.type === 'error').at(-1)
    assertEq(blockedErr.code, 'RATE_LIMITED', '冷却期 auth 被限流')
    assert(
      typeof blockedErr.retryAfterSec === 'number' && blockedErr.retryAfterSec >= 1,
      '冷却拒绝帧带数值 retryAfterSec（不能只在日志里）'
    )
    await waitFor(() => blocked.ws.readyState === 3, { label: '限流连接关闭' })

    // 快进过冷却：成功 auth（开发 token）清零，随后错误计数重新开始
    now += 201
    const ok = await attempt('dev-token')
    assert(ok.messages.some((m) => m.type === 'ready'), '冷却到期后正确 token 成功 ready')
    // 开发 token 不写 paired
    assertEq(service.listDevices().some((d) => d.paired), false, '开发 token 不产生 paired 记录')

    // 成功清零后第一次错误不应立即 RATE_LIMITED
    const afterReset = await attempt('wrong-again')
    const resetErr = afterReset.newMessages.filter((m) => m.type === 'error').at(-1)
    assertEq(resetErr.code, 'AUTH_FAILED', '成功清零后失败计数重置（首次为 AUTH_FAILED）')
  } finally {
    await env.stop()
  }
  return 'auth 限流接线 ✓'
})

await r.check('P7', '连接级限流：同 IP 新连接超阈值在传输层被拒', async () => {
  const env = await startFakePairingService({
    tag: 'p7',
    rateLimits: { connectionMaxEvents: 2, connectionWindowMs: 60_000 }
  })
  try {
    const { connect, send, decode } = env
    const a = connect('10.1.1.1')
    const b = connect('10.1.1.1')
    send(a, { type: 'hello', protocol: 1, deviceId: 'c1' })
    send(b, { type: 'hello', protocol: 1, deviceId: 'c2' })
    await waitFor(() => decode(a).some((m) => m.type === 'pair_required'), { label: 'conn a' })
    await waitFor(() => decode(b).some((m) => m.type === 'pair_required'), { label: 'conn b' })

    // 第 3 条同 IP 连接在 connection 阶段被关闭，不创建会话、不响应 hello
    const c = connect('10.1.1.1')
    await waitFor(() => c.readyState === 3, { label: '第 3 条连接被关闭' })
    send(c, { type: 'hello', protocol: 1, deviceId: 'c3' })
    assertEq(decode(c).length, 0, '被限流连接收不到任何业务帧')

    // 不同 IP 不受影响（key 含 IP）
    const other = connect('10.2.2.2')
    send(other, { type: 'hello', protocol: 1, deviceId: 'c4' })
    await waitFor(() => decode(other).some((m) => m.type === 'pair_required'), { label: 'other IP 放行' })
  } finally {
    await env.stop()
  }
  return '连接级限流 ✓'
})

await r.check('P8', 'hello 级限流：同 key 超阈值回 RATE_LIMITED 且不进入配对协商', async () => {
  const env = await startFakePairingService({
    tag: 'p8',
    // 连接阈值给足，只让 hello 阈值生效（同 IP 多连接不受连接级干扰）
    rateLimits: { connectionMaxEvents: 100, helloMaxEvents: 2, helloWindowMs: 60_000 }
  })
  try {
    const { connect, send, decode } = env
    const helloOnce = async (deviceId) => {
      const ws = connect('10.3.3.3')
      send(ws, { type: 'hello', protocol: 1, deviceId })
      await waitFor(
        () => decode(ws).some((m) => m.type === 'pair_required' || m.type === 'error'),
        { label: `hello ${deviceId}` }
      )
      return { ws, msgs: decode(ws) }
    }
    // hello 限流 key=`${ip}|${deviceId}`（计划 §18.3.4）：同一设备高频 hello 超阈值即拒；
    // 换 IP 由连接级/key 隔离覆盖（见 P7），换 deviceId 视为另一设备的独立计数桶。
    const h1 = await helloOnce('h-flood')
    assert(h1.msgs.some((m) => m.type === 'pair_required'), 'hello 1 放行并协商')
    const h2 = await helloOnce('h-flood')
    assert(h2.msgs.some((m) => m.type === 'pair_required'), 'hello 2 放行（阈值内）')
    const h3 = await helloOnce('h-flood')
    const err = h3.msgs.find((m) => m.type === 'error')
    assertEq(err?.code, 'RATE_LIMITED', 'hello 3 超窗口被 RATE_LIMITED')
    assert(
      typeof err.retryAfterSec === 'number' && err.retryAfterSec >= 1,
      'hello 限流带 retryAfterSec'
    )
    assertEq(
      h3.msgs.some((m) => m.type === 'pair_required'),
      false,
      '被限流的 hello 不进入配对协商'
    )
  } finally {
    await env.stop()
  }
  return 'hello 限流接线 ✓'
})

await r.check('P9', 'pending 列表 TTL：过期后不返回码字段/项消失；码字段只在 TTL 内暴露', async () => {
  let now = 2_000_000
  const env = await startFakePairingService({
    tag: 'p9',
    now: () => now,
    rateLimits: { pendingTtlMs: 1_000 }
  })
  try {
    const { connect, send, decode, service } = env
    const ws = connect()
    send(ws, {
      type: 'hello', protocol: 1, deviceId: 'ttl-dev', pairNonce: 'MDEyMzQ1Njc4OWFiY2RlZg'
    })
    await waitFor(() => decode(ws).some((m) => m.type === 'pair_required'), { label: 'ttl pair_required' })
    const before = service.listDevices().find((d) => d.deviceId === 'ttl-dev')
    assertEq(before?.pending, true, 'TTL 内 pending')
    assert(/^[0-9]{6}$/.test(before?.pairCode ?? ''), 'TTL 内暴露 pairCode')
    assert(typeof before?.codeExpiresAt === 'number', '暴露 codeExpiresAt')

    // 推进超过 pending TTL：registry.prunePending 清掉 pending（含码），列表不再出现该设备
    now += 1_001
    const after = service.listDevices().find((d) => d.deviceId === 'ttl-dev')
    assertEq(after, undefined, '过期 pending 被剪除，列表无该设备（码不泄漏）')
  } finally {
    await env.stop()
  }
  return 'pending TTL/字段口径 ✓'
})

await r.check('P10', '已批准未 auth 窗口：同 ID 并发 hello 不得删除/接管原 approval（防 DoS+冒领）', async () => {
  const env = await startFakePairingService({ tag: 'p10' })
  try {
    const { connect, send, decode, service } = env
    const victim = connect('10.9.9.9')
    send(victim, {
      type: 'hello', protocol: 1, deviceId: 'dev-take', pairNonce: 'MDEyMzQ1Njc4OWFiY2RlZg'
    })
    await waitFor(() => decode(victim).some((m) => m.type === 'pair_required'), { label: 'victim required' })
    const victimRequired = decode(victim).find((m) => m.type === 'pair_required')

    assertEq(service.approvePairing('dev-take', { codeConfirmed: true }), true, '批准 canonical victim')
    await waitFor(() => decode(victim).some((m) => m.type === 'pair_approved'), { label: 'victim approved' })
    const victimApproved = decode(victim).find((m) => m.type === 'pair_approved')
    assertEq(victimApproved.challenge, victimRequired.challenge, '批准绑定 victim challenge')

    // victim 仍在线、尚未 auth；攻击者第二条连接发 hello（同 deviceId，不同 nonce）
    const attacker = connect('10.9.9.10')
    send(attacker, {
      type: 'hello', protocol: 1, deviceId: 'dev-take', pairNonce: 'YW5vdGhlcjE2Ynl0ZXMhISEhISEhISE'
    })
    await waitFor(() => decode(attacker).some((m) => m.type === 'pair_required'), { label: 'attacker required' })

    // 关键：原 approval 不得被并发 hello 删除——victim 持原 token 必须仍能 auth 成功
    const beforeAuth = decode(victim).length
    send(victim, { type: 'auth', deviceId: 'dev-take', token: victimApproved.token })
    await waitFor(
      () => decode(victim).slice(beforeAuth).some((m) => m.type === 'ready' || m.type === 'error'),
      { label: 'victim auth 结果' }
    )
    const victimAuth = decode(victim).slice(beforeAuth)
    assert(victimAuth.some((m) => m.type === 'ready'), '已批准的原会话不被并发 hello 破坏（auth ready）')
    assert(!victimAuth.some((m) => m.type === 'error'), 'victim 不应收到 AUTH_FAILED（封堵接管型 DoS）')

    // victim 已 paired；攻击者再尝试批准必须失败，且攻击者始终拿不到 pair_approved
    assertEq(service.approvePairing('dev-take', { codeConfirmed: true }), false, '已 paired 后批准被拒')
    assertEq(
      decode(attacker).some((m) => m.type === 'pair_approved'),
      false,
      '攻击者连接收不到 pair_approved/token'
    )
  } finally {
    await env.stop()
  }
  return '批准后并发 hello 不接管 ✓'
})

await r.check('P11', '连接关闭清理其未批准 pending：单连接多 deviceId 断连后不占槽残留（P2-1）', async () => {
  const env = await startFakePairingService({ tag: 'p11' })
  try {
    const { connect, send, decode, service } = env
    const ws = connect('10.11.0.1')
    // 同一条连接用两个不同 deviceId 发 hello（每个都进 pending，且绑定同一 sessionId）
    for (const deviceId of ['slot-a', 'slot-b']) {
      send(ws, { type: 'hello', protocol: 1, deviceId })
      await waitFor(() => decode(ws).some((m) => m.type === 'pair_required'), { label: `${deviceId} required` })
    }
    const idsBefore = service.listDevices().map((d) => d.deviceId).sort()
    assert(idsBefore.includes('slot-a') && idsBefore.includes('slot-b'), '两条 pending 都在列表')

    // 连接关闭：finishConnection 按 sessionId 清理该连接创建的未批准 pending
    ws.close()
    await waitFor(() => ws.readyState === 3, { label: '关闭占槽连接' })
    const idsAfter = service.listDevices().map((d) => d.deviceId)
    assertEq(idsAfter.includes('slot-a'), false, 'slot-a pending 已随连接清理')
    assertEq(idsAfter.includes('slot-b'), false, 'slot-b pending 已随连接清理')

    // 清理后槽位释放：新真实设备可正常进入配对（不会被残留槽位 RATE_LIMITED）
    const fresh = connect('10.11.0.2')
    send(fresh, { type: 'hello', protocol: 1, deviceId: 'slot-real' })
    await waitFor(() => decode(fresh).some((m) => m.type === 'pair_required'), { label: '新设备配对' })
    assertEq(service.listDevices().some((d) => d.deviceId === 'slot-real' && d.pending), true, '槽位释放后新设备可配对')
  } finally {
    await env.stop()
  }
  return '断连清理 pending ✓'
})

await r.check('P12', 'WP-C 码卡片 UI：3+3 大号码/核对提示/过期离线文案/格式化函数', () => {
  // 格式化纯函数：3+3 分组、保留前导零、非法输入安全为空
  assertEq(formatPairCodeForDisplay('483920'), '483 920', '6 位码 3+3 分组')
  assertEq(formatPairCodeForDisplay('048213'), '048 213', '前导零不丢')
  assertEq(formatPairCodeForDisplay('12345'), '', '非 6 位返回空')
  assertEq(formatPairCodeForDisplay(undefined), '', 'undefined 安全为空')

  const component = readFileSync(join(repoRoot, 'src/character/CharacterHardware.vue'), 'utf8')
  // 大号码展示：使用格式化函数、等宽数字样式类
  assert(component.includes('formatPairCodeForDisplay'), '组件引用码格式化函数')
  assert(/class="[^"]*pair-code[^"]*"/.test(component), '大号码带 pair-code 样式类')
  assert(component.includes('pairCodeText(device)'), '模板通过 pairCodeText 取展示码')
  // 核对提示文案
  assert(component.includes('请核对设备屏幕显示的 6 位数字'), '核对提示')
  assert(component.includes('一致后再点'), '提示一致后确认')
  // 码过期/设备离线的等待文案
  assert(component.includes('等待设备重新生成配对码'), '过期/无码时等待重新生成')
  // 有码时按钮明确「码一致」，无码（旧固件）时回退仍可批准但文案不同，避免卡死旧流程
  assert(component.includes('码一致，批准配对'), '有码主按钮文案')
  assert(/仍要批准配对|批准配对（旧固件|无配对码）/.test(component), '无码旧固件回退按钮文案')
  // 码过期（codeExpiresAt）时禁止批准，避免对失效码确认
  assert(/codeExpired|isPairCodeExpired/.test(component), '有码过期判定')
  // 不使用 window.confirm/alert 真实调用（AGENTS 渲染端禁令；注释里的说明不算）
  assert(!/window\.(confirm|alert)\s*\(/.test(component), '硬件卡片不用 window.confirm/alert')

  // CharacterPage 把 options 透传（再次锁端到端调用形状）
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(page.includes('approveDevicePairing'), '页面存在批准处理函数')
  assert(!/window\.(confirm|alert)\s*\(/.test(page), '角色页不用 window.confirm/alert 真实调用')
  return 'WP-C 码卡片 UI 契约 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-device-pairing.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
