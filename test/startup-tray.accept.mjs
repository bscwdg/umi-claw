// test/startup-tray.accept.mjs —— C 小债：index.ts 拆分第七刀（系统托盘）
//
// T1 图标缺失兜底：empty image、不 resize、tooltip 仍设置。
// T2 正常图标：createFromPath + resize 16x16。
// T3 初始（停止）菜单：显示窗口 / 启动服务（先同意再 start）/ 退出。
// T4 状态联动：statusChange(true) → 菜单变「停止服务」，点击调 stop。
// T5 同意被拒：日志记录且不 start；托盘 click 显示并聚焦窗口。
// T6 index 接线：单次调用、旧实现移出、行数继续下降。
//
// 用法：node test/startup-tray.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('electron/main/startup/tray.ts', 'c-tray.mjs')).href)
const r = new Recorder('startup-tray')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

function makeHarness(options = {}) {
  const state = {
    menus: [],
    logs: [],
    started: 0,
    stopped: 0,
    shown: 0,
    focused: 0,
    quitting: false,
    quit: 0,
    tooltip: '',
    clickHandler: null,
    statusHandler: null,
    image: null,
    resize: undefined,
    appQuitCalls: 0,
    order: []
  }
  const win = {
    show: () => state.shown++,
    focus: () => state.focused++
  }
  const tray = {
    setToolTip: (text) => {
      state.tooltip = text
    },
    setContextMenu: (menu) => state.menus.push(menu),
    on: (event, handler) => {
      if (event === 'click') state.clickHandler = handler
    }
  }
  const deps = {
    isPackaged: options.packaged ?? false,
    devIconPath: 'D:/dev/tray.png',
    packagedIconPath: 'C:/app/resources/tray.png',
    exists: () => options.iconExists ?? true,
    nativeImage: {
      createEmpty: () => ({
        isEmpty: () => true,
        resize: (dim) => {
          state.resize = dim
          return { isEmpty: () => true }
        }
      }),
      createFromPath: (path) => {
        if (options.iconThrows) throw new Error('icon boom')
        state.image = path
        return {
          isEmpty: () => false,
          resize: (dim) => {
            state.resize = dim
            return { isEmpty: () => false }
          }
        }
      }
    },
    createTray: (image) => {
      state.trayImage = image
      return tray
    },
    buildMenu: (template) => ({ template }),
    getWindow: () => win,
    clawManager: {
      stop: async () => {
        state.stopped++
      },
      start: async () => {
        state.started++
      },
      on: (event, handler) => {
        if (event === 'statusChange') state.statusHandler = handler
      },
      handleAppQuit: async () => {
        state.appQuitCalls++
        state.order.push('handleAppQuit')
      }
    },
    assertConsent: async () => {
      if (options.consentDenied) throw new Error('consent-required')
    },
    markQuitting: () => {
      state.quitting = true
    },
    quit: () => {
      state.quit++
      state.order.push('quit')
    },
    logger: (message) => state.logs.push(message)
  }
  return { state, deps }
}

function menuItems(state) {
  return state.menus[state.menus.length - 1].template
}

await r.check('T1', '图标缺失：empty image、不 resize、tooltip 设置', () => {
  const { state, deps } = makeHarness({ iconExists: false })
  mod.createAppTray(deps)
  assertEq(state.tooltip, 'Umi Claw', 'tooltip')
  assertEq(state.resize, undefined, '空图不 resize（挂了 resize 也不调用）')
  assertEq(state.trayImage.isEmpty(), true, '使用 empty image')
  assert(state.logs.some((m) => /not found/.test(m)), '记录图标缺失')
  return '图标兜底 ✓'
})

await r.check('T2', '正常图标：createFromPath + resize 16x16', () => {
  const { state, deps } = makeHarness()
  mod.createAppTray(deps)
  assertEq(state.image, deps.devIconPath, '读取 dev 图标（精确路径）')
  assertEq(state.resize.width, 16, 'resize 宽')
  assertEq(state.resize.height, 16, 'resize 高')

  const packaged = makeHarness({ packaged: true })
  mod.createAppTray(packaged.deps)
  assertEq(packaged.state.image, packaged.deps.packagedIconPath, '打包读 packaged 图标')

  const boom = makeHarness({ iconThrows: true })
  mod.createAppTray(boom.deps)
  assertEq(boom.state.trayImage.isEmpty(), true, '图标异常用 empty 兜底')
  assert(boom.state.logs.some((msg) => /Failed to load tray icon/.test(msg)), '记录图标异常')
  return '图标加载 ✓'
})

await r.check('T3', '初始（停止）菜单：显示窗口 / 启动服务（先同意）/ 退出', async () => {
  const { state, deps } = makeHarness()
  mod.createAppTray(deps)
  const items = menuItems(state)
  assertEq(items[0].label, '🔴 OpenClaw 已停止', '初始停止文案')
  assertEq(items[2].label, '显示主窗口', '显示窗口项')
  assertEq(items[3].label, '启动服务', '启动项')
  assertEq(items[5].label, '退出', '退出项')

  items[2].click()
  assertEq(state.shown, 1, '显示窗口')
  assertEq(state.focused, 1, '聚焦窗口')

  await items[3].click()
  assertEq(state.started, 1, '启动服务')

  items[5].click()
  assertEq(state.quitting, true, '标记退出')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(state.appQuitCalls, 1, '退出前冲刷网关')
  assertEq(state.quit, 1, 'app.quit')
  assertEq(state.order.join(','), 'handleAppQuit,quit', '顺序：先冲刷后 quit')
  return '初始菜单 ✓'
})

await r.check('T4', '状态联动：statusChange(true) → 停止服务；点击调 stop', async () => {
  const { state, deps } = makeHarness()
  mod.createAppTray(deps)
  state.statusHandler(true)
  const items = menuItems(state)
  assertEq(items[0].label, '🟢 OpenClaw 运行中', '运行中文案')
  assertEq(items[3].label, '停止服务', '停止项')
  await items[3].click()
  assertEq(state.stopped, 1, '停止服务')
  return '状态联动 ✓'
})

await r.check('T5', '同意被拒：记日志且不 start；托盘 click 显示聚焦', async () => {
  const { state, deps } = makeHarness({ consentDenied: true })
  mod.createAppTray(deps)
  await menuItems(state)[3].click()
  assertEq(state.started, 0, '未同意不启动')
  assert(state.logs.some((m) => /启动被拒/.test(m)), '记启动被拒日志（精确文案）')
  state.clickHandler()
  assertEq(state.shown, 1, 'click 显示')
  assertEq(state.focused, 1, 'click 聚焦')
  return '拒绝/点击 ✓'
})

await r.check('T6', 'index 接线：单次调用、旧实现移出、行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/tray'"), 'index 引入 tray')
  assertEq((index.match(/createAppTray\(/g) ?? []).length, 1, '只调用一次')
  assert(!index.includes('function createTray(): void {\n  // 增加图标加载的错误处理'), '旧实现移出')
  assert(!index.includes('nativeImage.createFromPath'), '旧图标逻辑移出')
  assert(index.includes('function createTray(): void {'), '保留薄包装')
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/第七刀/.test(plan) && /startup\/tray\.ts/.test(plan), 'PLAN 记录第七刀 + 模块名')
  const agents = read('AGENTS.md')
  assert(agents.includes('1,946 行'), 'AGENTS 行数 1,946')
  assert(agents.includes('144 套验收（ACCEPT 138') && agents.includes('139 个 `.accept.mjs`、run-all `ACCEPT` 138 项'), 'AGENTS 计数 144/138/139')
  const readme = read('README.md')
  assert(readme.includes('144 个 run-all 单元（accept×138'), 'README 计数 144/138')
  const lines = index.replace(/\n$/, '').split('\n').length
  // A 方案新增 umi-plugin 协议接线，index 1943→1943；多 Agent 接线 +2 → 1945；
  // 路由握手版本实时读取注入 +1 → 1946（仍 < 2000）
  assert(lines <= 1946, `index 不超过最新基线（${lines} <= 1946）`)
  return `index 第七刀（${lines} 行）✓`
})

await r.check('T7', 'activeTray 保留引用（getActiveTray 可读，防 GC）', () => {
  const { state, deps } = makeHarness()
  const created = mod.createAppTray(deps)
  assertEq(mod.getActiveTray(), created, '模块持有当前托盘引用')
  assert(state.tooltip.length > 0, '托盘已初始化')
  return '引用保留 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-tray.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
