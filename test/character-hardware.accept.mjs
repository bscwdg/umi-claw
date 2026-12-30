// test/character-hardware.accept.mjs —— 大肥鱼「硬件设备」设置区（P3 UI + 宿主接线）
//
// 覆盖：设备桥设置默认值/合并、UI 默认折叠与字段、preload/IPC 通道、角色→设备桥接线。
// 零 npm 依赖；UI 只做真源码接线锁，设置模型走 bundle 真源码。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const typesMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/types.ts', 'character-hardware-types.mjs')).href
)
const bridgeConfigMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/bridgeConfig.ts', 'character-hardware-bridge-config.mjs')).href
)
const controllerMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/bridgeController.ts', 'character-hardware-bridge-controller.mjs')).href
)
const lanMod = await import(
  pathToFileURL(bundleEntry('electron/main/device/lanAddress.ts', 'character-hardware-lan-address.mjs')).href
)

const { CHARACTER_CHANNELS, DEFAULT_CHARACTER_SETTINGS, mergeCharacterSettings } = typesMod
const { DEFAULT_DEVICE_BRIDGE_SETTINGS, normalizeDeviceBridgeSettings, describeDeviceBridgeAddress } =
  bridgeConfigMod
const { createDeviceBridgeController } = controllerMod
const { listLanAddresses, privateIPv4Rank, isVirtualInterfaceName } = lanMod
const r = new Recorder('character-hardware')

await r.check('H1', '设备桥设置默认关闭、合并/夹紧/坏端口回退', () => {
  assertEq(CHARACTER_CHANNELS.deviceStatus, 'character:device:status', 'IPC 通道名')
  assertEq(DEFAULT_CHARACTER_SETTINGS.deviceBridge.enabled, false, '默认关闭')
  assertEq(DEFAULT_CHARACTER_SETTINGS.deviceBridge.bindLan, false, '默认仅本机')
  assertEq(DEFAULT_CHARACTER_SETTINGS.deviceBridge.port, 17321, '默认端口')
  assertEq(DEFAULT_DEVICE_BRIDGE_SETTINGS.port, 17321, 'bridgeConfig 默认端口')

  const enabled = mergeCharacterSettings(DEFAULT_CHARACTER_SETTINGS, {
    deviceBridge: { enabled: true, bindLan: true, port: 18000 }
  })
  assertEq(enabled.deviceBridge.enabled, true, '合并 enabled')
  assertEq(enabled.deviceBridge.bindLan, true, '合并 bindLan')
  assertEq(enabled.deviceBridge.port, 18000, '合并 port')
  assertEq(
    mergeCharacterSettings(DEFAULT_CHARACTER_SETTINGS, { deviceBridge: { port: 70000 } }).deviceBridge.port,
    17321,
    '越界端口回退'
  )
  assertEq(
    mergeCharacterSettings(DEFAULT_CHARACTER_SETTINGS, { deviceBridge: { port: 0 } }).deviceBridge.port,
    17321,
    '0 端口回退'
  )
  assertEq(
    mergeCharacterSettings(DEFAULT_CHARACTER_SETTINGS, { deviceBridge: { port: 'abc' } }).deviceBridge.port,
    17321,
    '非数字端口回退'
  )
  assertEq(normalizeDeviceBridgeSettings({ enabled: 1 }).enabled, false, '非布尔 enabled 不当真')
  return '设置模型 ✓'
})

await r.check('H2', '硬件设备 UI：默认折叠、开关/局域网/端口、状态与刷新按钮', () => {
  const component = readFileSync(join(repoRoot, 'src/character/CharacterHardware.vue'), 'utf8')
  assert(component.includes('<CollapsibleCard title="硬件设备" :default-collapsed="true">'), '默认折叠')
  assert(component.includes('启用大肥鱼设备桥'), '启用开关')
  assert(component.includes('允许局域网连接'), '局域网开关')
  assert(component.includes('监听端口'), '端口输入')
  assert(component.includes('设备桥状态：'), '状态展示')
  assert(component.includes('连接地址：'), '连接地址展示')
  assert(component.includes('addressText'), '状态行用真实连接地址（0.0.0.0 时替换为局域网 IP）')
  assert(component.includes('describeDeviceBridgeAddress'), '连接地址/提示走可验收的纯函数')
  assert(/v-if="addressText"/.test(component), '未运行（无连接地址）时不拼出空地址')
  assert(!component.includes('0.0.0.0（请用电脑局域网 IP 连接）'), '不再展示看不懂的 0.0.0.0 占位地址')
  assert(component.includes('已连接'), '连接数展示')
  assert(component.includes('刷新状态'), '刷新按钮')
  assert(component.includes("emit('save'"), '保存事件')
  assert(component.includes('deviceBridge:'), '保存 deviceBridge 补丁')
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(page.includes("import CharacterHardware from './CharacterHardware.vue'"), '角色页引入硬件区')
  assert(page.includes('<CharacterHardware'), '角色页渲染硬件区')
  assert(page.includes(':status="deviceBridgeStatus"'), '传入设备桥状态')
  assert(page.includes('@save="saveHardwareSettings"'), '保存硬件设置')
  assert(page.includes('window.api.character.device.status()'), '读取设备桥状态')
  return 'UI 接线 ✓'
})

await r.check('H2b', '局域网 IP 枚举：过滤回环/IPv6/链路本地/虚拟网卡并去重，真实网卡私网优先', () => {
  assertEq(privateIPv4Rank('192.168.31.63'), 0, '192.168 优先')
  assertEq(privateIPv4Rank('10.0.0.8'), 1, '10 次之')
  assertEq(privateIPv4Rank('172.20.1.5'), 2, '172.16-31 再次')
  assertEq(privateIPv4Rank('203.0.113.9'), 3, '公网地址最后')
  assertEq(isVirtualInterfaceName('vEthernet (WSL)'), true, 'WSL 虚拟网卡识别')
  assertEq(isVirtualInterfaceName('VMware Network Adapter VMnet8'), true, 'VMware 虚拟网卡识别')
  assertEq(isVirtualInterfaceName('WLAN'), false, 'Wi-Fi 不是虚拟网卡')
  assertEq(isVirtualInterfaceName('以太网'), false, '以太网不是虚拟网卡')
  const list = listLanAddresses({
    loop: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.20.1.5' }],
    'VMware Network Adapter VMnet1': [
      { family: 'IPv4', internal: false, address: '172.20.1.5' },
      { family: 'IPv4', internal: false, address: '192.168.56.1' }
    ],
    WLAN: [
      { family: 'IPv4', internal: false, address: '192.168.31.63' },
      { family: 'IPv4', internal: false, address: '192.168.31.63' },
      { family: 'IPv4', internal: false, address: '169.254.10.2' },
      { family: 'IPv6', internal: false, address: 'fe80::1' }
    ],
    以太网: [{ family: 4, internal: false, address: '10.0.0.8' }],
    wan: [{ family: 'IPv4', internal: false, address: '203.0.113.9' }]
  })
  assertEq(
    list.join(','),
    '192.168.31.63,10.0.0.8,203.0.113.9',
    '真实网卡保留、虚拟网卡不混入，非回环 IPv4 去重且私网优先'
  )
  assertEq(
    listLanAddresses({
      'VMware Network Adapter VMnet8': [{ family: 'IPv4', internal: false, address: '192.168.126.1' }]
    }).join(','),
    '192.168.126.1',
    '只有虚拟网卡时兜底展示，不返回空列表'
  )
  return '局域网 IP 枚举 ✓'
})

await r.check('H2c', '设备桥连接地址/提示：运行中 0.0.0.0 展示局域网 IP；未运行不提示连接', () => {
  const base = {
    available: true,
    running: true,
    host: '0.0.0.0',
    port: 17321,
    lanAddresses: ['192.168.31.63'],
    connections: 0,
    envOverride: false,
    devTokenConfigured: true,
    settingsEnabled: true,
    bindLan: true
  }
  const running = describeDeviceBridgeAddress(base)
  assertEq(running.text, '192.168.31.63:17321', '0.0.0.0 替换为真实局域网 IP:端口')
  assert(running.hint.includes('同一局域网'), '提示设备连接局域网地址')
  assertEq(
    describeDeviceBridgeAddress({ ...base, lanAddresses: [] }).text,
    '未检测到局域网 IP',
    '没有有效局域网地址时给出明确文案'
  )
  assertEq(
    describeDeviceBridgeAddress({ ...base, lanAddresses: undefined }).text,
    '未检测到局域网 IP',
    '旧 main 无 lanAddresses 字段时安全降级'
  )
  assertEq(
    describeDeviceBridgeAddress({ ...base, running: false }).text,
    '',
    '未运行时不再展示连接地址'
  )
  assertEq(
    describeDeviceBridgeAddress({ ...base, running: false }).hint,
    '',
    '未运行时不再提示「设备请连接」'
  )
  const loopback = describeDeviceBridgeAddress({ ...base, host: '127.0.0.1', lanAddresses: [] })
  assertEq(loopback.text, '127.0.0.1:17321', '回环监听展示本机地址')
  assert(loopback.hint.includes('设备连不上'), '回环监听明确提示设备连不上')
  assertEq(
    describeDeviceBridgeAddress({ ...base, host: '192.168.1.20', lanAddresses: [] }).text,
    '192.168.1.20:17321',
    '显式局域网 host 直接展示'
  )
  return '地址/提示口径 ✓'
})

await r.check('H3', 'preload/IPC 通道：character:device:status + 设置保存后同步设备桥', () => {
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("character:device:status"), 'preload 通道')
  assert(preload.includes('device: {'), 'preload device 命名空间')
  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes('CHARACTER_CHANNELS.deviceStatus'), 'IPC handler 注册')
  assert(ipc.includes('设备桥未接线'), '未接线友好错误')
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(wiring.includes('deviceBridge: deps.deviceBridge'), 'wiring 注入设备桥')
  assert(
    wiring.includes('deps.deviceBridge?.applySettings(event.payload.deviceBridge)'),
    '设置事件统一同步（保存/重载/重置）'
  )
  const host = readFileSync(join(repoRoot, 'electron/main/services/characterHost.ts'), 'utf8')
  assert(host.includes('deviceBridge: src.deviceBridge'), 'characterHost 透传设备桥')
  const index = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(index.includes('isCharacterEnabled: () => characterManager?.isEnabled()'), '设备桥跟随角色启用')
  assert(index.includes('applySettings(settings.deviceBridge)'), '启动时应用角色保存的设备桥设置')
  return '通道/接线 ✓'
})

await r.check('H4', '设备桥默认关闭且不再被旧设置缺失破坏', () => {
  const old = JSON.parse(JSON.stringify(DEFAULT_CHARACTER_SETTINGS))
  delete old.deviceBridge
  // 旧数据（无 deviceBridge）经 merge 不覆盖默认值
  const merged = mergeCharacterSettings(
    { ...DEFAULT_CHARACTER_SETTINGS, deviceBridge: { ...DEFAULT_DEVICE_BRIDGE_SETTINGS } },
    old
  )
  assertEq(merged.deviceBridge.enabled, false, '旧数据保持默认关闭')
  return '旧数据兼容 ✓'
})

await r.check('H5', '设备桥控制器：默认关闭/设置启停/角色门控/打包门控/env 覆盖/端口切换', async () => {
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
  const makeFactory = () => {
    const created = []
    const createService = (opts) => {
      const svc = {
        opts,
        running: false,
        connections: 0,
        async start() {
          svc.running = true
          return { host: opts.host, port: opts.port }
        },
        async stop() {
          svc.running = false
        },
        status() {
          return { running: svc.running, host: opts.host, port: opts.port, connections: svc.connections }
        }
      }
      created.push(svc)
      return svc
    }
    return { createService, created }
  }
  const base = (extra = {}) => ({
    voiceManager,
    env: { UMI_DEVICE_BRIDGE_DEV_TOKEN: 'tok' },
    isPackaged: false,
    isCharacterEnabled: () => true,
    listLanAddresses: () => ['192.168.31.63'],
    createService: makeFactory().createService,
    ...extra
  })

  // 默认关闭：设置 enabled=false 时即使 voice/token 齐也不启动
  const f1 = makeFactory()
  const c1 = createDeviceBridgeController(base({ createService: f1.createService }))
  await c1.attachVoiceTurn(voiceTurn)
  assertEq(f1.created.length, 0, '默认关闭不启动')
  assertEq(c1.status().reason, 'disabled', '默认关闭原因')
  await c1.applySettings({ enabled: true, bindLan: false, port: 17321 })
  assertEq(f1.created.length, 1, '设置启用后启动')
  assertEq(f1.created[0].opts.host, '127.0.0.1', '默认回环')
  assertEq(f1.created[0].opts.port, 17321, '端口传给服务')
  assertEq(c1.status().running, true, '状态运行')
  assertEq(c1.status().lanAddresses.join(','), '192.168.31.63', '状态携带局域网可连接地址')
  await c1.applySettings({ enabled: true, bindLan: true, port: 18000 })
  assertEq(f1.created.length, 2, 'host/port 变化时重启')
  assertEq(f1.created[0].running, false, '旧服务已停')
  assertEq(f1.created[1].opts.host, '0.0.0.0', '局域网绑定')
  assertEq(f1.created[1].opts.port, 18000, '新端口')
  await c1.applySettings({ enabled: false, bindLan: true, port: 18000 })
  assertEq(f1.created[1].running, false, '关闭后停服务')
  assertEq(c1.status().running, false, '状态停止')
  await c1.stop()

  // 角色停用门控
  let charOn = false
  const f2 = makeFactory()
  const c2 = createDeviceBridgeController(
    base({ isCharacterEnabled: () => charOn, createService: f2.createService })
  )
  await c2.attachVoiceTurn(voiceTurn)
  await c2.applySettings({ enabled: true, bindLan: false, port: 17321 })
  assertEq(f2.created.length, 0, '角色停用不启动')
  assertEq(c2.status().reason, 'character-disabled', '角色停用原因')
  charOn = true
  await c2.applySettings({ enabled: true, bindLan: false, port: 17321 })
  assertEq(f2.created.length, 1, '角色启用后启动')
  await c2.stop()

  // 打包态门控（即使 env + settings 都要求开）
  const f3 = makeFactory()
  const c3 = createDeviceBridgeController(
    base({
      isPackaged: true,
      env: { UMI_DEVICE_BRIDGE: '1', UMI_DEVICE_BRIDGE_DEV_TOKEN: 'tok' },
      createService: f3.createService
    })
  )
  await c3.attachVoiceTurn(voiceTurn)
  await c3.applySettings({ enabled: true, bindLan: true, port: 17321 })
  assertEq(f3.created.length, 0, '打包态不启动')
  assertEq(c3.status().reason, 'dev-only', '打包态原因')
  await c3.stop()

  // env 覆盖：HOST 覆盖 bindLan，PORT 覆盖设置端口
  const f4 = makeFactory()
  const c4 = createDeviceBridgeController(
    base({
      env: {
        UMI_DEVICE_BRIDGE: '1',
        UMI_DEVICE_BRIDGE_DEV_TOKEN: 'tok',
        UMI_DEVICE_BRIDGE_HOST: '0.0.0.0',
        UMI_DEVICE_BRIDGE_PORT: '18001'
      },
      createService: f4.createService
    })
  )
  await c4.attachVoiceTurn(voiceTurn)
  assertEq(f4.created.length, 1, 'env 启用直接启动')
  assertEq(f4.created[0].opts.host, '0.0.0.0', 'env host 生效')
  assertEq(f4.created[0].opts.port, 18001, 'env port 生效')
  assertEq(c4.status().envOverride, true, 'env 覆盖标记')
  await c4.applySettings({ enabled: false, bindLan: false, port: 17321 })
  assertEq(f4.created[0].running, true, 'env 启用时设置关闭不停止（开发覆盖）')
  await c4.stop()
  return '控制器行为 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-hardware.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
