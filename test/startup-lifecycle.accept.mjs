// test/startup-lifecycle.accept.mjs —— C 小债：index.ts 拆分第八刀（窗口关闭/退出/开机自启）
//
// L1 quitApp：顺序 标记→kill 终端→handleAppQuit→quit；handleAppQuit 失败也要 quit。
// L2 开机自启：darwin/win32 调用；linux 跳过；抛错被捕获记录。
// L3 关闭策略：已退出放行；minimizeToTray=false 一律退出；exit/tray/ask 三态；
//    ask 待确认只 prevent；无窗口 ask 直接退出。
// L4 index 接线：薄包装、旧实现移出、行数下降、PLAN/AGENTS 计数。
//
// 用法：node test/startup-lifecycle.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('electron/main/startup/lifecycle.ts', 'c-lifecycle.mjs')).href)
const r = new Recorder('startup-lifecycle')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

await r.check('L1', 'quitApp：顺序 + 网关失败仍 quit', async () => {
  const order = []
  mod.quitApp({
    markQuitting: () => order.push('mark'),
    killTerminals: () => order.push('kill'),
    handleAppQuit: async () => {
      order.push('appQuit')
    },
    quit: () => order.push('quit')
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertDeepEq(order, ['mark', 'kill', 'appQuit', 'quit'], '退出顺序')

  const failedOrder = []
  const failureLogs = []
  mod.quitApp({
    markQuitting: () => failedOrder.push('mark'),
    killTerminals: () => undefined,
    handleAppQuit: async () => {
      throw new Error('gateway stop failed')
    },
    quit: () => failedOrder.push('quit'),
    logger: (message, error) => failureLogs.push([message, (error).message])
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert(failedOrder.includes('quit'), 'handleAppQuit 失败仍 quit（finally）')
  assert(failureLogs.some((entry) => /停止网关失败/.test(entry[0]) && /gateway stop failed/.test(entry[1])), '失败原因被记录')
  return '退出流程 ✓'
})

await r.check('L2', '开机自启：darwin/win32 调用；linux 跳过；异常记录', () => {
  for (const platform of ['darwin', 'win32']) {
    const calls = []
    mod.applyLoginItemSettings(true, {
      platform,
      setLoginItemSettings: (settings) => calls.push(settings)
    })
    assertDeepEq(calls, [{ openAtLogin: true, openAsHidden: true }], `${platform} 调用`)
  }
  const linux = []
  mod.applyLoginItemSettings(true, {
    platform: 'linux',
    setLoginItemSettings: (settings) => linux.push(settings)
  })
  assertEq(linux.length, 0, 'linux 跳过')

  const offCalls = []
  mod.applyLoginItemSettings(false, {
    platform: 'win32',
    setLoginItemSettings: (settings) => offCalls.push(settings)
  })
  assertDeepEq(offCalls, [{ openAtLogin: false, openAsHidden: false }], 'launchOnBoot=false 映射')

  const logs = []
  mod.applyLoginItemSettings(false, {
    platform: 'win32',
    setLoginItemSettings: () => {
      throw new Error('registry denied')
    },
    logger: (message, error) => logs.push([message, (error).message])
  })
  assert(logs.some((entry) => /开机自启失败/.test(entry[0])), '异常被记录')
  return '开机自启 ✓'
})

await r.check('L3', '关闭策略：已退出/托盘/退出/询问/无托盘', () => {
  const makeEvent = () => {
    const state = { prevented: 0 }
    return {
      state,
      event: {
        preventDefault: () => state.prevented++
      }
    }
  }
  let quit = 0
  let hid = 0
  let shown = 0
  let focused = 0
  const sent = []
  const order = []
  let destroyed = false
  let pending = false
  const win = {
    isDestroyed: () => destroyed,
    hide: () => hid++,
    show: () => {
      shown++
      order.push('show')
    },
    focus: () => {
      focused++
      order.push('focus')
    },
    webContents: {
      send: (channel) => {
        sent.push(channel)
        order.push('send')
      }
    }
  }
  const baseDeps = (config, window = win) => ({
    isQuitting: () => false,
    getConfig: () => config,
    quitApp: () => quit++,
    getWindow: () => window,
    isCloseConfirmPending: () => pending,
    setCloseConfirmPending: (value) => {
      pending = value
    }
  })

  // 已退出：放行
  let ev = makeEvent()
  mod.handleWindowClose(ev.event, { ...baseDeps({}), isQuitting: () => true })
  assertEq(ev.state.prevented, 0, '已退出不 prevent')
  assertEq(quit, 0, '已退出不 quit')

  // minimizeToTray=false：一律退出
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ minimizeToTray: false, closeAction: 'tray' }))
  assertEq(ev.state.prevented, 1, '无托盘 prevent')
  assertEq(quit, 1, '无托盘退出')

  // exit
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'exit' }))
  assertEq(quit, 2, 'exit 退出')

  // tray
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'tray' }))
  assertEq(ev.state.prevented, 1, 'tray prevent')
  assertEq(hid, 1, 'tray 隐藏窗口')
  assertEq(quit, 2, 'tray 不退出')

  // ask：有窗口 → 发确认、pending、show/focus
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'ask' }))
  assertEq(ev.state.prevented, 1, 'ask prevent')
  assertEq(shown, 1, 'ask show')
  assertEq(focused, 1, 'ask focus')
  assertDeepEq(sent, ['window:close-request'], 'ask 发渲染确认')
  assertDeepEq(order, ['show', 'focus', 'send'], 'show→focus→send 顺序')
  assertEq(pending, true, 'ask 标记 pending')

  // ask：默认（未配置 closeAction）同样走确认，不是 exit
  pending = false
  const askShown = shown
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({}))
  assertEq(shown, askShown + 1, '默认走 ask（show）')

  // ask：已 pending → 只 prevent，不重复 show/focus/send
  const shownBefore = shown
  const focusedBefore = focused
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'ask' }))
  assertEq(sent.length, 2, 'pending 不重复发（默认 ask 那次 +1）')
  assertEq(shown, shownBefore, 'pending 不再 show')
  assertEq(focused, focusedBefore, 'pending 不再 focus')

  // ask：已销毁窗口 → 直接退出
  pending = false
  destroyed = true
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'ask' }))
  assertEq(ev.state.prevented, 1, '已销毁窗口 prevent')
  assertEq(quit, 3, '已销毁窗口 ask 退出')

  // ask：无窗口 → 直接退出
  pending = false
  destroyed = false
  ev = makeEvent()
  mod.handleWindowClose(ev.event, baseDeps({ closeAction: 'ask' }, null))
  assertEq(ev.state.prevented, 1, '无窗口 prevent')
  assertEq(quit, 4, '无窗口 ask 退出')
  return '关闭策略 ✓'
})

await r.check('L4', 'index 接线：薄包装 + 行数下降 + PLAN/AGENTS 计数', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/lifecycle'"), 'index 引入 lifecycle')
  assert(/function quitApp\(\): void \{\n  quitAppImpl\(\{/.test(index), 'quitApp 薄包装')
  assert(/function applyLoginItemSettings\(launchOnBoot: boolean\): void \{\n  applyLoginItemSettingsImpl/.test(index), '开机自启薄包装')
  assert(/function handleWindowClose\(e: Electron\.Event\): void \{\n  handleWindowCloseImpl\(e, \{/.test(index), '关闭处理薄包装')
  assert(!/if \(closeAction === 'tray'\) \{/.test(index), '旧关闭实现移出')
  const lines = index.replace(/\n$/, '').split('\n').length
  // A 方案新增 umi-plugin 协议接线，index 1943→1943；多 Agent 接线 +2 → 1945；
  // 路由握手版本实时读取注入 +1 → 1946（仍 < 2000）
  assert(lines <= 1946, `index 不超过最新基线（${lines} <= 1946）`)
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/第八刀/.test(plan) && /startup\/lifecycle\.ts/.test(plan), 'PLAN 记录第八刀 + 模块名')
  const agents = read('AGENTS.md')
  assert(agents.includes('1,946 行'), 'AGENTS 行数 1,946')
  assert(agents.includes('143 套验收（ACCEPT 137') && agents.includes('138 个 `.accept.mjs`、run-all `ACCEPT` 137 项'), 'AGENTS 计数 143/137/138')
  const readme = read('README.md')
  assert(readme.includes('143 个 run-all 单元（accept×137'), 'README 计数 143/137')
  return `index 第八刀（${lines} 行）✓`
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-lifecycle.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
