// test/device-pairing.accept.mjs —— P3 真实配对的宿主持久化 / 控制器 / UI 接线
//
// 覆盖：
// P1 pairingStore 原子读写、只允许哈希、坏记录跳过；
// P2 设备桥控制器在无开发 token 时可启动，并透传设备列表/批准/解除/清理；
// P3 硬件设备 UI + IPC + preload 的配对接线锁。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
const { readPairingStore, writePairingStore } = storeMod
const { createDeviceBridgeController } = controllerMod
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
      approvePairing: (deviceId) => {
        approved.push(deviceId)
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
  assertEq(controller.unpair('feiyu-esp32'), true, 'unpair 透传')
  assertEq(controller.clearPairings(), true, 'clearPairings 透传')
  assertEq(approved.join(','), 'feiyu-esp32', '批准收到 deviceId')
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
  assert(component.includes('批准配对'), '批准按钮')
  assert(component.includes('解除配对'), '解除按钮')
  assert(component.includes("emit('approve'"), 'approve 事件')
  assert(component.includes("emit('unpair'"), 'unpair 事件')
  assert(component.includes('deviceLabel'), '显示设备名/ID')
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(page.includes(':devices="deviceBridgeDevices"'), '角色页传设备列表')
  assert(page.includes('@approve="approveDevicePairing"'), '批准接线')
  assert(page.includes('@unpair="unpairDevice"'), '解除接线')
  assert(page.includes('window.api.character.device.list()'), '读取设备列表')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'character:device:list'"), 'list 通道')
  assert(preload.includes("'character:device:approve'"), 'approve 通道')
  assert(preload.includes("'character:device:unpair'"), 'unpair 通道')
  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceList'), 'IPC list handler')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceApprove'), 'IPC approve handler')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceUnpair'), 'IPC unpair handler')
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

await r.check('P4', '真实服务（fake ws）：配对批准需 auth 才落盘、列表/解除、写盘失败不伪装成功', async () => {
  const serviceMod = await import(
    pathToFileURL(
      bundleEntry('electron/main/services/deviceBridge.ts', 'pairing-service-fake.mjs', {
        alias: [`ws=${join(repoRoot, 'test/fixtures/fake-ws.mjs').replace(/\\/g, '/')}`]
      })
    ).href
  )
  const dir = mkdtempSync(join(tmpDir, 'pairing-service-'))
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
  let saveCalls = 0
  let failSave = false
  const service = serviceMod.createDeviceBridgeService({
    voiceTurn,
    voiceManager,
    port: 17321,
    host: '127.0.0.1',
    devToken: '',
    hostVersion: 'test',
    loadPairedRecords: () => readPairingStore(file),
    savePairedRecords: (records) => {
      saveCalls += 1
      if (failSave) throw new Error('disk full')
      writePairingStore(file, records)
    },
    logger: () => undefined
  })
  try {
    await service.start()
    const server = globalThis.__dshFakeWsServers.at(-1)
    assert(Boolean(server?.connect), '服务创建了 fake WebSocketServer')
    let ws = server.connect()
    const send = (message) =>
      ws.emit('message', Buffer.from(JSON.stringify(message), 'utf8'), false)
    const decode = () => ws.sent.map((buf) => JSON.parse(buf.toString('utf8')))
    send({ type: 'hello', protocol: 1, deviceId: 'dev-sim', name: 'Sim', firmware: '0.4' })
    await waitFor(() => decode().some((m) => m.type === 'pair_required'), { label: 'pair_required' })
    const pending = service.listDevices()
    assertEq(pending[0]?.pending, true, '待配对设备进入列表')
    assertEq(pending[0]?.name, 'Sim', '列表带设备名')
    assertEq(pending[0]?.paired, false, '未 approved/auth 前不标 paired')

    assertEq(service.approvePairing('dev-sim'), true, '批准发给在线待配对设备')
    await waitFor(() => decode().some((m) => m.type === 'pair_approved'), { label: 'pair_approved' })
    const approvedMessage = decode().find((m) => m.type === 'pair_approved')
    assertEq(readPairingStore(file).length, 0, '仅批准、设备未 auth 前不写盘')
    assertEq(service.listDevices()[0]?.paired, false, '仅批准时列表不标 paired')

    // 批准后目标连接在 auth 前断开：重连 hello 应重发 pair_approved，不能卡 5 分钟
    ws.close()
    await waitFor(() => ws.readyState === 3, { label: '批准后断开目标连接' })
    ws = server.connect()
    send({ type: 'hello', protocol: 1, deviceId: 'dev-sim', name: 'Sim', firmware: '0.4' })
    await waitFor(() => decode().some((m) => m.type === 'pair_approved'), { label: '重连后重发 pair_approved' })
    const resent = decode().find((m) => m.type === 'pair_approved')
    assertEq(resent.token, approvedMessage.token, '重连后重发同一批准 token')

    send({ type: 'auth', deviceId: 'dev-sim', token: resent.token })
    await waitFor(() => decode().some((m) => m.type === 'ready'), { label: 'ready' })
    assertEq(readPairingStore(file).length, 1, 'auth 成功后写盘')
    assertEq(readPairingStore(file)[0].deviceId, 'dev-sim', '写盘设备 ID')
    assert(!JSON.stringify(readPairingStore(file)).includes(approvedMessage.token), '写盘不含 token')
    assertEq(service.listDevices()[0]?.paired, true, 'auth 成功后列表 paired')

    // 解除配对：写盘失败时返回 false，不能假报成功
    failSave = true
    assertEq(service.unpair('dev-sim'), false, '写盘失败时 unpair 返回 false')
    assertEq(service.listDevices()[0]?.paired, true, '写盘失败时保留 paired')
    failSave = false
    assertEq(service.unpair('dev-sim'), true, '恢复正常后 unpair 成功')
    await waitFor(() => ws.readyState === 3, { label: 'unpair 断开连接' })
    assertEq(readPairingStore(file).length, 0, '解除后记录为空')
    assertEq(service.listDevices().length, 0, '解除后设备列表为空')
  } finally {
    await service.stop()
    delete globalThis.__dshFakeWsServers
    rmSync(dir, { recursive: true, force: true })
  }
  return '服务配对链路 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-device-pairing.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
