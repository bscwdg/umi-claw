// test/pet-quick-hover.accept.mjs —— 侧栏桌宠快捷操作浮层（方案 B）验收
//
// 纯 Node、零 npm 依赖，直接读真实源码 src/App.vue：
// - 紧凑触发条只留图标按钮 + 标题 + 状态；三个动作按钮收进 Teleport 到 body 的 .popover 浮层；
// - 悬停/移出延时关闭/点击 pin/Esc/点外部/路由切换关闭；键盘可聚焦（不用 opacity:0 藏按钮）；
// - 侧栏 overflow:hidden 不再裁剪浮层（Teleport + fixed .popover + 视口夹取）；
// - 不改动 A36 锁定的原按钮 handler/disabled/source 字面量。
// 状态机真行为由 test/pet-quick-flyout.accept.mjs（假时钟/假 DOM）与 dev 真机真实鼠标复核；
// 本脚本只做静态契约与结构锁。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const suite = new Recorder('pet-quick-hover')
const appPath = join(repoRoot, 'src', 'App.vue')
const src = readFileSync(appPath, 'utf8')
const css = (src.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? ''
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
// 根模板里还有嵌套 <template v-if/v-for>，不能用非贪婪正则（会截在第一段嵌套 </template>）；
// 取最后一个 </template> 之前、第一个 <template> 之后才是完整根模板。
const templateStart = src.indexOf('<template>')
const templateEnd = src.lastIndexOf('</template>')
const template =
  templateStart >= 0 && templateEnd > templateStart
    ? src.slice(templateStart + '<template>'.length, templateEnd)
    : ''
const templateNoComments = template.replace(/<!--[\s\S]*?-->/g, '')

/** 取某段标记之间的源码（找不到返回空串，便于断言失败时给出明确原因） */
function sliceBetween(text, start, end) {
  const a = text.indexOf(start)
  if (a < 0) return ''
  const b = text.indexOf(end, a + start.length)
  return b < 0 ? text.slice(a) : text.slice(a, b)
}

const compactBlock = sliceBetween(templateNoComments, 'ref="petQuickRootRef"', '</aside>')
const flyoutBlock = sliceBetween(templateNoComments, '<Teleport to="body">', '</Teleport>')

await suite.check('Q1', '侧栏只保留紧凑触发条：图标按钮 + 标题 + 状态，鼠标悬停监听在触发条上', () => {
  assert(compactBlock.length > 0, '存在 .pet-quick 触发条')
  assert(
    compactBlock.includes('ref="petQuickRootRef"'),
    '触发条根节点有 ref（定位/外部点击判定用）'
  )
  assert(
    compactBlock.includes('@mouseenter="onPetQuickTriggerEnter"') &&
      compactBlock.includes('@mouseleave="onPetQuickTriggerLeave"') &&
      compactBlock.includes('@click="togglePetQuickPin"') &&
      compactBlock.includes('type="button"'),
    '触发条整体监听鼠标悬停/移出'
  )
  assert(compactBlock.includes('petQuickTriggerRef'), '存在触发按钮 ref')
  assert(
    compactBlock.includes('class="btn btn-icon btn-sm pet-quick-trigger"'),
    '触发按钮是有 btn 类的小图标按钮（过 U38，不裸造 button 类）'
  )
  assert(
    compactBlock.includes('aria-label="大肥鱼桌宠快捷操作"') &&
      compactBlock.includes('aria-controls="pet-quick-flyout"') &&
      compactBlock.includes(':aria-expanded="petQuickFlyoutVisible"') &&
      compactBlock.includes(':title="petQuickTriggerTitle"'),
    '触发按钮有完整可访问名称/展开态/提示'
  )
  assert(
    compactBlock.includes('class="pet-quick-title"') &&
      compactBlock.includes('class="pet-quick-state"') &&
      compactBlock.includes("{{ characterPetVisible ? '显示中' : '已收起' }}"),
    '折叠态仍显示标题入口与桌宠当前状态（显示中/已收起）'
  )
  assert(!compactBlock.includes('pet-quick-actions'), '三个动作按钮已移出侧栏文档流（避免 hover 撑高抖动）')
  assert(!compactBlock.includes('tabindex="-1"'), '侧栏触发条不排键盘（键鼠均可达）')
  return '紧凑触发条 ✓'
})

await suite.check('Q2', '三个动作按钮在 Teleport 浮层中：全局 .popover、不裁剪、原 A36 字面量保留', () => {
  assert(templateNoComments.includes('<Teleport to="body">'), '浮层 Teleport 到 body（逃出侧栏 overflow:hidden）')
  assert(flyoutBlock.length > 0, 'Teleport 块存在')
  assert(flyoutBlock.includes('v-if="petQuickFlyoutVisible"'), '浮层按可见态 v-if 挂载（隐藏时不进 Tab 顺序）')
  assert(flyoutBlock.includes('id="pet-quick-flyout"'), '浮层 id 与 aria-controls 对应')
  assert(flyoutBlock.includes('ref="petQuickPopoverRef"'), '浮层根节点有 ref（外部点击/焦点判定）')
  assert(
    flyoutBlock.includes('class="popover pet-quick-flyout"'),
    '用全局 .popover 皮 + 本地布局类（不自造新浮层皮肤）'
  )
  assert(flyoutBlock.includes('role="group"') && flyoutBlock.includes('aria-label="桌宠快捷操作"'), '交互浮层用 region/group 而非 tooltip/menu')
  assert(flyoutBlock.includes(':style="petQuickFlyoutStyle"'), '定位走动态 :style（不写静态 style）')
  assert(!/\sstyle="/.test(flyoutBlock), '无静态 style 属性（style-tokens 门禁）')
  assert(flyoutBlock.includes('@mouseenter="cancelPetQuickClose"'), '浮层进入取消关闭计时')
  assert(flyoutBlock.includes('@focusin="cancelPetQuickClose"'), '浮层内焦点进入取消关闭计时')
  assert(flyoutBlock.includes('@mouseleave="schedulePetQuickClose"'), '浮层移出延时收起')
  assert(flyoutBlock.includes('@focusout="onPetQuickFocusOut"'), '键盘 Tab 离开浮层收起')
  assert(!flyoutBlock.includes('opacity:'), '不用 opacity:0 藏按钮（键盘可聚焦）')
  assert(
    flyoutBlock.includes('@click="toggleCharacterPetVisible"') &&
      flyoutBlock.includes('@click="quickCharacterInteract(\'pat\')"') &&
      flyoutBlock.includes('@click="quickCharacterInteract(\'feed\')"'),
    '原按钮 handler 字面量保留（A36 契约不破）'
  )
  assert(
    flyoutBlock.includes(':disabled="characterQuickBusy || !characterPetVisible"'),
    '摸/喂禁用条件原样保留（A36 契约）'
  )
  assertEq((flyoutBlock.match(/class="btn btn-sm"/g) ?? []).length, 3, '浮层恰有三个 btn btn-sm 动作按钮')
  assertEq((flyoutBlock.match(/<button/g) ?? []).length, 3, '浮层内恰有三个按钮（无隐藏占位按钮）')
  return 'Teleport 浮层 ✓'
})

await suite.check('Q3', 'App.vue 接线状态机 composable；只主壳挂监听、卸载清理、动作后补焦点（行为由 T1-T8 驱动）', () => {
  const flyoutSrc = readFileSync(join(repoRoot, 'src', 'character', 'petQuickFlyout.ts'), 'utf8')
  assert(src.includes("import { usePetQuickFlyout } from '@/character/petQuickFlyout'"), 'App.vue 引入浮层状态机')
  assert(
    src.includes('} = usePetQuickFlyout({') &&
      src.includes('petVisible: characterPetVisible') &&
      src.includes('busy: characterQuickBusy'),
    '状态机注入桌宠可见性与动作 busy'
  )
  const requiredAliases = [
    'rootRef: petQuickRootRef',
    'triggerRef: petQuickTriggerRef',
    'popoverRef: petQuickPopoverRef',
    'visible: petQuickFlyoutVisible',
    'flyoutStyle: petQuickFlyoutStyle',
    'triggerTitle: petQuickTriggerTitle',
    'onTriggerEnter: onPetQuickTriggerEnter',
    'onTriggerLeave: onPetQuickTriggerLeave',
    'onFlyoutEnter: cancelPetQuickClose',
    'onFlyoutLeave: schedulePetQuickClose',
    'onFlyoutFocusOut: onPetQuickFocusOut',
    'onTriggerClick: togglePetQuickPin',
    'onRouteChange: onPetQuickRouteChange',
    'attach: attachPetQuickGlobals',
    'dispose: disposePetQuickFlyout',
    'restoreFocusIfLost: restorePetQuickFocusIfLost'
  ]
  for (const alias of requiredAliases) assert(src.includes(alias), `App.vue 解构别名：${alias}`)
  assert(!src.includes('petQuickSuppressed'), '已移除无效的 suppressed 死状态')
  assert(
    (src.match(/restorePetQuickFocusIfLost\(\)/g) ?? []).length >= 2,
    '显示/互动动作完成后都调用补焦点（防 disabled focusout 丢焦点）'
  )
  const mountStart = src.indexOf('if (isPetWindow.value) return')
  const attachStart = src.indexOf('const detachPetQuickGlobals = attachPetQuickGlobals()')
  assert(
    mountStart >= 0 && attachStart > mountStart,
    '全局监听 attach 只在主壳 onMounted（桌宠窗提前 return 之后）'
  )
  assert(src.includes('() => onPetQuickRouteChange()'), '路由切换委托状态机关闭')
  assert(
    src.includes('detachPetQuickGlobals()') &&
      src.includes('disposePetQuickFlyout()') &&
      src.includes('stopPetQuickRouteWatch()'),
    'onUnmounted 清理移除监听/清计时器/停路由 watch'
  )
  assert(src.includes('const stopPetQuickRouteWatch = watch(') && src.includes('petQuickCleanup?.()'), '清理挂载在 onUnmounted')

  // 状态机源码的关键边界（真行为由 test/pet-quick-flyout.accept.mjs T1-T8 用假时钟/假 DOM 驱动）
  assert(flyoutSrc.includes('const visible = computed(() => pinned.value || hover.value)'), '可见性 = pinned || hover（无死状态）')
  assert(
    /if \(pinned\.value\) \{\s*close\(false\)\s*return\s*\}\s*pinned\.value = true/.test(flyoutSrc),
    '点击按 pinned 判断：hover 已打开时点击仍 pin（真实鼠标/触屏首击不误关）'
  )
  assert(flyoutSrc.includes('if (options.busy.value) return'), 'busy 导致 focusout 不关闭浮层')
  assert(flyoutSrc.includes('CLOSE_DELAY_MS = 160') && flyoutSrc.includes('setTimeout('), '移出延时 160ms')
  assert(
    flyoutSrc.includes('rootRef.value?.contains(target) || popoverRef.value?.contains(target)'),
    '点外部关闭同时识别触发区与浮层两个根'
  )
  assert(
    flyoutSrc.includes('const focusWithin = Boolean('),
    'Esc 仅在焦点位于触发区/浮层内时才还焦点（不抢外部焦点）'
  )
  assert(flyoutSrc.includes('button:not([disabled])'), '打开后聚焦首个可用按钮')
  assert(
    flyoutSrc.includes('viewportWidth - width - DEFAULT_MARGIN') &&
      flyoutSrc.includes('viewportHeight - height - DEFAULT_MARGIN'),
    '浮层定位按视口宽高夹取'
  )
  assert(
    flyoutSrc.includes('rect.top - height - 6') && flyoutSrc.includes('rect.bottom + 6'),
    '优先显示在触发条上方，放不下翻到下方'
  )
  assert(
    flyoutSrc.includes("addEventListener('pointerdown', onGlobalPointerDown)") &&
      flyoutSrc.includes("removeEventListener('pointerdown', onGlobalPointerDown)") &&
      flyoutSrc.includes("addEventListener('keydown', onGlobalKeydown)") &&
      flyoutSrc.includes("addEventListener('resize', onViewportChange)"),
    'attach 注册/移除全局监听'
  )
  const behaviorTest = readFileSync(join(repoRoot, 'test', 'pet-quick-flyout.accept.mjs'), 'utf8')
  assert(behaviorTest.includes("suite.check('T1'") && behaviorTest.includes("suite.check('T8'"), '行为验收 T1-T8 存在')
  return 'App 接线/状态机边界 ✓'
})

await suite.check('Q4', '样式：本地类不覆写全局 .popover、透明鼠标桥、标题省略、无 focus 自动常显', () => {
  assert(
    /\.pet-quick-flyout\s*\{[^}]*width:\s*192px;[^}]*gap:\s*var\(--space-1\);/s.test(cssNoComments),
    '.pet-quick-flyout 固定宽度与间距（本地布局类）'
  )
  assert(
    /\.pet-quick-flyout::before\s*\{[^}]*content:\s*'';[^}]*position:\s*absolute;[^}]*height:\s*var\(--space-2\);/s.test(
      cssNoComments
    ),
    '透明鼠标桥伪元素存在（侧栏到浮层过缝不闪）'
  )
  assert(
    !/\.popover[.\s]/.test(cssNoComments),
    'scoped 样式不以 .popover 开头覆写全局类（style-tokens globalOverride 红线）'
  )
  assert(
    /\.pet-quick-head\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*var\(--space-2\);/s.test(
      cssNoComments
    ),
    '标题行用 flex+gap（不再 space-between 拉开三按钮）'
  )
  assert(
    /\.pet-quick-title\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s.test(
      cssNoComments
    ),
    '标题可省略（窄侧栏不撑破）'
  )
  assert(
    /\.pet-quick-state\s*\{[^}]*flex-shrink:\s*0;[^}]*color:\s*var\(--text-muted\);[^}]*font-size:\s*var\(--text-xs\);/s.test(
      cssNoComments
    ),
    '状态标签不压缩、颜色/字号走 token'
  )
  assert(
    /\.pet-quick-flyout[^{]*\{[^}]*\}/s.test(cssNoComments) &&
      !/:focus\b/.test(cssNoComments),
    '浮层不由 :focus 常显（hover/点击控制显隐，键盘走 click/Enter pin）'
  )
  assert(
    /\.pet-quick-trigger\s*\{[^}]*flex-shrink:\s*0;[^}]*\}/s.test(cssNoComments) &&
      !/\.pet-quick-trigger\s*\{[^}]*(font-size|line-height)/s.test(cssNoComments),
    '触发钮只保持 flex-shrink，不越权覆写按钮字号/行高（避免 U38 语义旁路）'
  )
  // 关键 A36/A38 边界：侧栏不应照抄桌宠窗口的 opacity:0 + tabindex=-1 隐藏按钮
  assert(
    !/\.pet-quick-flyout[^{]*\{[^}]*opacity:\s*0/s.test(cssNoComments),
    '浮层按钮不靠 opacity:0 隐藏'
  )
  return '样式契约 ✓'
})

await suite.check('Q5', '不破坏既有 A36/导航等契约：原边界串仍在，桌宠窗不做无关改动', () => {
  assert(src.includes('class="pet-quick"'), 'A36 的 class="pet-quick" 字面量仍在')
  assert(src.includes('characterPetVisible'), 'A36 的状态变量仍在')
  assert(src.includes('toggleCharacterPetVisible'), 'A36 的显示/收起 handler 仍在')
  assert(src.includes('quickCharacterInteract'), 'A36 的互动 handler 仍在')
  assert(src.includes("source: 'sidebar'"), 'A36 的侧栏互动来源字面量仍在')
  assert(src.includes('@click="toggleCharacterPetVisible"'), 'A36 的收起点击串仍在')
  assert(src.includes('@click="quickCharacterInteract(\'pat\')"'), 'A36 的摸点击串仍在')
  assert(src.includes('@click="quickCharacterInteract(\'feed\')"'), 'A36 的喂点击串仍在')
  assert(src.includes(':disabled="characterQuickBusy || !characterPetVisible"'), 'A36 的禁用条件仍在')
  const refreshIdx = src.indexOf('async function refreshCharacterNav')
  const refreshSlice = src.slice(refreshIdx, refreshIdx + 900)
  assert(refreshSlice.includes('const settings = await api.character.settings.get()'), 'A36 refreshCharacterNav 前段不变')
  assert(
    refreshSlice.includes('characterPetVisible.value = Boolean(settings.pet?.visible)'),
    'A36 refreshCharacterNav 状态赋值不变'
  )
  assert(!src.includes('window.alert(') && !src.includes('window.confirm('), '无 window.confirm/alert')
  return '既有契约保持 ✓'
})

const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(repoRoot, 'test', 'accept-result-pet-quick-hover.json'), result)
process.exit(ok ? 0 : 1)
