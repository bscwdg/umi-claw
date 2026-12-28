// test/pet-quick-flyout.accept.mjs —— 侧栏桌宠快捷浮层状态机行为验收（方案 B）
//
// 真源码：src/character/petQuickFlyout.ts（Vue 响应式，但 DOM/时钟/视口全部可注入）。
// 用假时钟 + 假节点真实驱动：悬停/跨入浮层延时取消、点击 pin（含鼠标 hover 已打开场景与触屏首击）、
// Esc 焦点策略、点外部、busy 导致 focusout 不误关、动作后补焦点、定位夹取/翻到下方、
// attach/detach 监听与计时器清理、路由切换关闭。
// App.vue 的模板绑定与既有 A36 契约由 test/pet-quick-hover.accept.mjs 静态锁。

import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  writeJson,
  __dirname
} from './_lib.mjs'
import { join } from 'node:path'

const { ref, nextTick } = await import('vue')
const { usePetQuickFlyout } = await import(
  pathToFileURL(bundleEntry('src/character/petQuickFlyout.ts', 'pet-quick-flyout.mjs', { externals: ['vue'] })).href
)

const suite = new Recorder('pet-quick-flyout')

function fakeTimers() {
  const items = []
  let elapsed = 0
  return {
    items,
    setTimeout(fn, ms) {
      const id = { fn, ms, at: elapsed + ms, cleared: false }
      items.push(id)
      return id
    },
    clearTimeout(id) {
      if (id && typeof id === 'object') id.cleared = true
    },
    tick(ms) {
      elapsed += ms
      const due = items.filter((t) => !t.cleared && t.at <= elapsed)
      for (const t of due) {
        t.cleared = true
        t.fn()
      }
    }
  }
}

function makeNode(doc, rect, extra = {}) {
  const node = {
    _children: [],
    focusCalls: 0,
    getBoundingClientRect: () => ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top
    }),
    contains(target) {
      if (!target) return false
      if (target === node) return true
      return node._children.some(
        (child) => child === target || (typeof child.contains === 'function' && child.contains(target))
      )
    },
    focus() {
      node.focusCalls += 1
      doc.activeElement = node
    },
    ...extra
  }
  return node
}

function makeEventBus() {
  return {
    listeners: new Map(),
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    count(type) {
      return (this.listeners.get(type) ?? []).length
    },
    dispatch(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event)
    }
  }
}

function setup(overrides = {}) {
  const timers = fakeTimers()
  const fakeDoc = { activeElement: null, body: {}, ...makeEventBus() }
  // 主窗实际可视高度较大（live 实测浮层 top=910 未被夹取）；定位夹取在 T6 单独改小视口验证
  const fakeWin = { innerWidth: 1280, innerHeight: 1000, ...makeEventBus() }
  const petVisible = ref(true)
  const busy = ref(false)
  const options = {
    petVisible,
    busy,
    timers,
    viewport: () => ({ width: fakeWin.innerWidth, height: fakeWin.innerHeight }),
    document: fakeDoc,
    window: fakeWin,
    ...overrides
  }
  const ctl = usePetQuickFlyout(options)
  const outside = makeNode(fakeDoc, { left: 400, top: 300, width: 10, height: 10 })
  const trigger = makeNode(fakeDoc, { left: 12, top: 954, width: 28, height: 28 })
  const btn1 = makeNode(fakeDoc, { left: 20, top: 915, width: 48, height: 28 })
  const btn2 = makeNode(fakeDoc, { left: 76, top: 915, width: 48, height: 28 })
  const btn3 = makeNode(fakeDoc, { left: 132, top: 915, width: 48, height: 28 })
  const buttons = [btn1, btn2, btn3]
  const popover = makeNode(
    fakeDoc,
    { left: 12, top: 910, width: 192, height: 38 },
    {
      offsetWidth: 192,
      offsetHeight: 38,
      querySelector(selector) {
        if (!selector.includes('button')) return null
        return buttons.find((b) => !b.disabled) ?? null
      }
    }
  )
  popover._children.push(...buttons)
  const root = makeNode(fakeDoc, { left: 12, top: 954, width: 195, height: 37 })
  root._children.push(trigger)
  ctl.rootRef.value = root
  ctl.triggerRef.value = trigger
  ctl.popoverRef.value = popover
  return {
    ctl,
    timers,
    fakeDoc,
    fakeWin,
    root,
    trigger,
    popover,
    btn1,
    btn2,
    btn3,
    outside,
    petVisible,
    busy
  }
}

await suite.check('T1', '悬停展开/160ms 延时收起/跨入浮层取消计时器（防闪烁）', async () => {
  const s = setup()
  assertEq(s.ctl.visible.value, false, '初始关闭')
  s.ctl.onTriggerEnter()
  assertEq(s.ctl.visible.value, true, '悬停触发条展开')
  assertEq(s.ctl.flyoutStyle.value.left, '12px', 'left 与触发条对齐')
  assertEq(s.ctl.flyoutStyle.value.top, '910px', '浮层在触发条上方（954 - 38 - 6）')

  s.ctl.onTriggerLeave()
  assertEq(s.ctl.visible.value, true, '移出后不立即关闭')
  s.timers.tick(159)
  assertEq(s.ctl.visible.value, true, '159ms 仍打开')
  s.timers.tick(1)
  assertEq(s.ctl.visible.value, false, '160ms 后收起')

  // 鼠标从触发条移到浮层：取消关闭计时
  s.ctl.onTriggerEnter()
  s.ctl.onTriggerLeave()
  s.ctl.onFlyoutEnter()
  s.timers.tick(1000)
  assertEq(s.ctl.visible.value, true, '进入浮层取消关闭计时器')
  s.ctl.onFlyoutLeave()
  s.timers.tick(159)
  assertEq(s.ctl.visible.value, true, '离开浮层后同样延时')
  s.timers.tick(1)
  assertEq(s.ctl.visible.value, false, '离开浮层 160ms 后收起')
  return '悬停/延时 ✓'
})

await suite.check('T2', '点击 pin：hover 已打开时点击仍固定（真实鼠标/触屏首击不误关）；再点关闭', async () => {
  const s = setup()
  s.ctl.onTriggerEnter() // 模拟真实鼠标/触屏首击的 mouseenter
  assertEq(s.ctl.visible.value, true, 'hover 已打开')
  s.ctl.onTriggerClick()
  await nextTick()
  assertEq(s.ctl.pinned.value, true, 'hover 打开时点击应 pin，而不是关闭')
  assertEq(s.ctl.visible.value, true, 'pin 后仍打开')
  assertEq(s.fakeDoc.activeElement, s.btn1, '聚焦首个可用动作按钮')
  assert(s.btn1.focusCalls >= 1, '实际调用了 focus')

  s.ctl.onTriggerClick()
  await nextTick()
  assertEq(s.ctl.visible.value, false, '已 pin 时再点击关闭')
  assertEq(s.ctl.pinned.value, false, '关闭后取消 pin')

  // 关闭态点击：直接 pin 展开 + 聚焦
  s.ctl.onTriggerClick()
  await nextTick()
  assertEq(s.ctl.visible.value, true, '关闭态点击展开')
  assertEq(s.ctl.pinned.value, true, '关闭态点击进入 pin')
  assertEq(s.fakeDoc.activeElement, s.btn1, '关闭态点击同样聚焦首个可用按钮')
  return '点击 pin ✓'
})

await suite.check('T3', 'Esc 关闭：焦点在浮层内才还焦点给触发钮；hover 打开且焦点在别处不抢焦点', async () => {
  const s = setup()
  s.ctl.onTriggerEnter()
  s.ctl.onTriggerClick()
  await nextTick()
  s.fakeDoc.activeElement = s.btn2
  const esc1 = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true } }
  s.ctl.onGlobalKeydown(esc1)
  await nextTick()
  assertEq(esc1.prevented, true, 'Esc 阻止默认行为')
  assertEq(s.ctl.visible.value, false, 'Esc 关闭浮层')
  assertEq(s.fakeDoc.activeElement, s.trigger, '焦点在浮层内时还焦点给触发钮')

  // hover 打开、焦点在外部：只收起，不抢焦点
  s.ctl.onTriggerEnter()
  s.fakeDoc.activeElement = s.outside
  const triggerFocusBefore = s.trigger.focusCalls
  const esc2 = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true } }
  s.ctl.onGlobalKeydown(esc2)
  assertEq(s.ctl.visible.value, false, 'hover 打开时 Esc 也关闭')
  assertEq(s.trigger.focusCalls, triggerFocusBefore, '焦点在别处时不被 Esc 抢回触发钮')
  assertEq(s.fakeDoc.activeElement, s.outside, '外部焦点保持不动')

  // 非 Escape 不处理
  s.ctl.onTriggerEnter()
  s.ctl.onGlobalKeydown({ key: 'Enter', preventDefault() {} })
  assertEq(s.ctl.visible.value, true, '非 Esc 键不关闭')
  return 'Esc 焦点策略 ✓'
})

await suite.check('T4', '点外部关闭：同时识别触发区与 Teleport 浮层两个根；点浮层内按钮不误关', async () => {
  const s = setup()
  s.ctl.onTriggerEnter()
  s.ctl.onGlobalPointerDown({ target: s.btn2 })
  assertEq(s.ctl.visible.value, true, '点浮层内按钮不算外部点击')
  s.ctl.onGlobalPointerDown({ target: s.root })
  assertEq(s.ctl.visible.value, true, '点触发区不算外部点击')
  s.ctl.onGlobalPointerDown({ target: s.outside })
  assertEq(s.ctl.visible.value, false, '点外部关闭')
  // 已关闭时点外部无副作用
  s.ctl.onGlobalPointerDown({ target: s.outside })
  assertEq(s.ctl.visible.value, false, '关闭态点外部保持关闭')
  return '外部点击 ✓'
})

await suite.check('T5', 'focusout：Tab 离开关闭；busy（按钮被 disabled）导致焦点丢失不误关；动作后补焦点', async () => {
  const s = setup()
  s.ctl.onTriggerEnter()
  s.ctl.onTriggerClick()
  await nextTick()
  // 焦点在浮层内移动：不关闭
  s.ctl.onFlyoutFocusOut({ relatedTarget: s.btn2 })
  assertEq(s.ctl.visible.value, true, '浮层内焦点移动不关')
  s.ctl.onFlyoutFocusOut({ relatedTarget: s.trigger })
  assertEq(s.ctl.visible.value, true, '焦点回到触发区不关')
  // Tab 离开浮层：关闭
  s.fakeDoc.activeElement = s.outside
  s.ctl.onFlyoutFocusOut({ relatedTarget: s.outside })
  assertEq(s.ctl.visible.value, false, '焦点移出触发区/浮层关闭')
  assertEq(s.fakeDoc.activeElement, s.outside, 'Tab 离开后焦点留在外部元素（不抢回触发钮）')

  // busy 期间按钮 disabled，焦点掉到 body（relatedTarget=null）：不得关闭
  s.ctl.onTriggerClick()
  await nextTick()
  s.busy.value = true
  s.ctl.onFlyoutFocusOut({ relatedTarget: null })
  assertEq(s.ctl.visible.value, true, 'busy 引起 focusout 不关闭浮层')
  // 动作完成（busy=false）后焦点在 body → 补回首个可用按钮
  s.fakeDoc.activeElement = s.fakeDoc.body
  s.busy.value = false
  s.ctl.restoreFocusIfLost()
  await nextTick()
  assertEq(s.fakeDoc.activeElement, s.btn1, '动作完成后焦点丢失则补回首个可用按钮')

  // 所有动作按钮都禁用时补焦点回触发钮
  s.btn1.disabled = true
  s.btn2.disabled = true
  s.btn3.disabled = true
  s.fakeDoc.activeElement = s.fakeDoc.body
  s.ctl.restoreFocusIfLost()
  await nextTick()
  assertEq(s.fakeDoc.activeElement, s.trigger, '没有可用动作按钮时补焦点回触发钮')

  // 浮层已关闭时动作收尾不抢焦点：busy 中点击外部关闭，焦点在被吞到 body 的情况下也不应被拉回
  s.busy.value = true
  s.fakeDoc.activeElement = s.fakeDoc.body
  s.ctl.onGlobalPointerDown({ target: s.outside })
  assertEq(s.ctl.visible.value, false, 'busy 期间点外部关闭浮层')
  const triggerFocusBeforeClose = s.trigger.focusCalls
  s.busy.value = false
  s.ctl.restoreFocusIfLost()
  await nextTick()
  assertEq(s.fakeDoc.activeElement, s.fakeDoc.body, '浮层已关闭时动作收尾不抢回焦点')
  assertEq(s.trigger.focusCalls, triggerFocusBeforeClose, '不触发触发钮 focus')
  return 'focusout/busy ✓'
})

await suite.check('T6', '定位：视口左右/上下夹取、上方放不下翻到下方、浮层未渲染用默认尺寸、resize 重定位', async () => {
  const s = setup()
  // 上方空间不足 → 翻到触发条下方
  s.root._children = [s.trigger]
  const lowRect = { left: 12, top: 10, width: 195, height: 37 }
  s.root.getBoundingClientRect = () => ({ ...lowRect, right: 207, bottom: 47, x: 12, y: 10 })
  s.ctl.onTriggerEnter()
  assertEq(s.ctl.flyoutStyle.value.top, '53px', '上方放不下时显示在触发条下方（10+37+6）')
  // 右边界夹取
  s.root.getBoundingClientRect = () => ({ left: 1270, top: 500, width: 195, height: 37, right: 1465, bottom: 537, x: 1270, y: 500 })
  s.ctl.onTriggerEnter()
  assertEq(s.ctl.flyoutStyle.value.left, '1080px', 'right 越界时夹到视口内（1280-192-8）')
  // resize 到更小视口：重定位被夹取
  s.fakeWin.innerWidth = 900
  s.ctl.onViewportChange()
  assertEq(s.ctl.flyoutStyle.value.left, '700px', 'resize 后按新视口夹取（900-192-8）')
  // 浮层指针为空时按默认 192x40 估算
  s.ctl.onTriggerEnter()
  const savedPopover = s.ctl.popoverRef.value
  s.ctl.popoverRef.value = null
  s.fakeWin.innerWidth = 1280
  s.fakeWin.innerHeight = 1000
  s.root.getBoundingClientRect = () => ({ left: 12, top: 954, width: 195, height: 37, right: 207, bottom: 991, x: 12, y: 954 })
  s.ctl.onTriggerEnter()
  assertEq(s.ctl.flyoutStyle.value.top, '908px', '未渲染时按 40px 高度估算（954-40-6）')
  s.ctl.popoverRef.value = savedPopover
  s.fakeWin.innerHeight = 800
  return '定位夹取 ✓'
})

await suite.check('T7', 'attach/detach：监听注册/移除、计时器清理、路由切换关闭、resize 只在可见时重定位', async () => {
  const s = setup()
  const detach = s.ctl.attach()
  assertEq(s.fakeDoc.count('pointerdown'), 1, '注册 document pointerdown')
  assertEq(s.fakeWin.count('keydown'), 1, '注册 window keydown')
  assertEq(s.fakeWin.count('resize'), 1, '注册 window resize')

  // 通过注册的监听实际触发：外部 pointerdown 关闭
  s.ctl.onTriggerEnter()
  s.fakeDoc.dispatch('pointerdown', { target: s.outside })
  assertEq(s.ctl.visible.value, false, '监听触发外部点击关闭')
  // resize 仅可见时重定位
  s.ctl.onTriggerEnter()
  s.fakeWin.innerWidth = 1000
  s.fakeWin.dispatch('resize', {})
  assertEq(s.ctl.flyoutStyle.value.left, '12px', 'resize 后仍在视口内')
  // 路由切换关闭
  s.ctl.onRouteChange()
  assertEq(s.ctl.visible.value, false, '路由切换关闭浮层')
  // detach 清理监听 + 计时器
  s.ctl.onTriggerEnter()
  s.ctl.onTriggerLeave() // 产生关闭计时器
  assert(s.timers.items.length > 0, '存在计时器')
  detach()
  assertEq(s.fakeDoc.count('pointerdown'), 0, '移除 pointerdown 监听')
  assertEq(s.fakeWin.count('keydown'), 0, '移除 keydown 监听')
  assertEq(s.fakeWin.count('resize'), 0, '移除 resize 监听')
  assert(s.timers.items.every((t) => t.cleared), 'detach 清除未触发计时器')
  s.timers.tick(1000)
  assertEq(s.ctl.visible.value, true, '被清理的计时器不会再改状态')
  return 'attach/detach ✓'
})

await suite.check('T8', '标题状态：触发钮可访问标题跟随桌宠显示/收起', async () => {
  const s = setup()
  assert(s.ctl.triggerTitle.value.includes('显示中'), '初始标题为显示中')
  s.petVisible.value = false
  await nextTick()
  assert(s.ctl.triggerTitle.value.includes('已收起'), '收起后标题同步')
  return '标题状态 ✓'
})

const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-pet-quick-flyout.json'), result)
process.exit(ok ? 0 : 1)
