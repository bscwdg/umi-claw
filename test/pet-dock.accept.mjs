// test/pet-dock.accept.mjs —— 侧栏桌宠收起态迷你入口（显示时彻底隐藏）
//
// 用户 2026-12-28 的新要求（替代此前“紧凑触发条+三按钮浮层”方案 B）：
// - 桌宠显示中：侧栏不出现任何桌宠快捷块（不再有「大肥鱼桌宠 / 显示中」这一行）；
// - 桌宠收起后：在这里出现一个小小的大肥鱼角色，从侧栏右缘只探出一半（露出一个侧边）；
// - 鼠标悬停（或键盘聚焦）滑出并显示「放她自由」，点击即可重新显示桌宠；
// - 不依赖 JS 悬停状态/Teleport/计时器，纯 CSS :hover/:focus-visible 控制滑出与提示。
//
// 本脚本锁静态结构/样式/接线；真实 hover 滑出与点击显示由 dev 真机 CDP 复核。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const suite = new Recorder('pet-dock')
const appPath = join(repoRoot, 'src', 'App.vue')
const app = readFileSync(appPath, 'utf8')
const css = (app.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? ''
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
const templateStart = app.indexOf('<template>')
const templateEnd = app.lastIndexOf('</template>')
const template =
  templateStart >= 0 && templateEnd > templateStart
    ? app.slice(templateStart + '<template>'.length, templateEnd)
    : ''
const templateNoComments = template.replace(/<!--[\s\S]*?-->/g, '')
const dockMarker = 'class="pet-dock"'
const dockMarkerIdx = templateNoComments.indexOf(dockMarker)
const dockStart = dockMarkerIdx >= 0 ? templateNoComments.lastIndexOf('<div', dockMarkerIdx) : -1
const dockEnd = dockMarkerIdx >= 0 ? templateNoComments.indexOf('</div>', dockMarkerIdx) : -1
const dockBlock =
  dockStart >= 0 && dockEnd > dockStart
    ? templateNoComments.slice(dockStart, dockEnd + '</div>'.length)
    : ''
const asideStart = templateNoComments.indexOf('<aside')
const asideEnd = templateNoComments.indexOf('</aside>')
const dockInAside =
  asideStart >= 0 && asideEnd > asideStart && dockStart > asideStart && dockStart < asideEnd

/** 取某段 CSS 规则体（找不到返回空串，便于断言失败时给出明确原因） */
function ruleBody(source, selector) {
  const start = source.indexOf(selector)
  if (start < 0) return ''
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  return open >= 0 && close > open ? source.slice(open + 1, close) : ''
}

await suite.check('D1', '显示时侧栏无桌宠入口；仅收起后渲染 .pet-dock 小角色（不再有旧触发条/浮层）', () => {
  assert(dockBlock.length > 0, '存在 .pet-dock 迷你入口')
  assert(
    /<div\s+v-if="characterNavKnown && characterNavEnabled && !characterPetVisible"\s+class="pet-dock"\s*>/.test(
      dockBlock
    ),
    '入口仅在角色启用且桌宠收起（!characterPetVisible）时渲染；显示中整块消失'
  )
  assert(dockInAside, '入口仍在侧栏 <aside> 内（复用原位置，不 Teleport 到 body）')
  assert(
    !templateNoComments.includes('class="pet-quick"') &&
      !templateNoComments.includes('pet-quick-flyout') &&
      !templateNoComments.includes('petQuickFlyoutVisible'),
    '旧紧凑触发条与三按钮浮层模板已移除'
  )
  assert(
    !app.includes('usePetQuickFlyout') &&
      !app.includes('petQuickCleanup') &&
      !app.includes('attachPetQuickGlobals'),
    '旧浮层状态机/全局监听接线已移除'
  )
  assert(
    !templateNoComments.includes('<Teleport to="body">'),
    '不再需要 Teleport 逃生侧栏裁剪（小角色本来就要被侧栏裁出「露出侧边」效果）'
  )
  return '显示隐藏与结构 ✓'
})

await suite.check('D2', '小角色放大：按钮挂 .btn/.btn-lg、立绘用大肥鱼 portrait、可访问名称「放她自由」', () => {
  assert(dockBlock.includes('class="btn btn-lg pet-dock-trigger"'), '入口按钮挂全局 btn + btn-lg（放大一档，不裸造按钮类）')
  assert(dockBlock.includes('type="button"'), '按钮类型明确')
  assert(dockBlock.includes('aria-label="放她自由：显示大肥鱼桌宠"'), '可访问名称说明点击会显示桌宠')
  assert(
    /<span class="pet-dock-tip" aria-hidden="true">放她自由<\/span>/.test(dockBlock),
    '悬停滑出的提示文字是「放她自由」'
  )
  assert(
    /<img[^>]*class="pet-dock-portrait"[^>]*:src="PET_PORTRAIT_URL"[^>]*alt=""[^>]*draggable="false"/.test(
      dockBlock
    ),
    '小角色使用大肥鱼立绘 portrait.webp，alt 留空（按钮已有可访问名称）、不可拖拽'
  )
  assert(
    app.includes("import { PET_PORTRAIT_URL } from '@/character/pet/assets'"),
    '立绘 URL 复用 pet/assets 的 PET_PORTRAIT_URL'
  )
  assert(dockBlock.includes(':disabled="characterQuickBusy"'), '显示请求进行中禁用入口，避免重复点击')
  assert(dockBlock.includes('@click="toggleCharacterPetVisible"'), '点击走显示/收起桌宠逻辑（收起态下即显示桌宠）')
  assert(
    !app.includes('quickCharacterInteract') && !app.includes("source: 'sidebar'"),
    '侧栏旧摸/喂快捷互动与 sidebar 来源已移除（互动仍保留在桌宠窗与大肥鱼页）'
  )
  return '按钮/立绘/文案 ✓'
})

await suite.check('D3', '放大后悬停/聚焦滑出：立绘 2x、提示更大、悬停不出现底盒（透明），token 合规', () => {
  const dock = ruleBody(cssNoComments, '.pet-dock {')
  const trigger = ruleBody(cssNoComments, '.pet-dock-trigger {')
  const tip = ruleBody(cssNoComments, '.pet-dock-tip {')
  const portrait = ruleBody(cssNoComments, '.pet-dock-portrait {')
  assert(
    /display:\s*flex;/.test(dock) &&
      /justify-content:\s*flex-end;/.test(dock) &&
      /overflow:\s*hidden;/.test(dock),
    '.pet-dock 右对齐并裁切（右侧露出小角色的一部分，形成「侧边」）'
  )
  assert(
    !/border/.test(dock) && !/padding/.test(dock),
    '.pet-dock 不再有边框/内边距（去掉围住角色的条带/盒子；底部仍由 footer 分隔线收口）'
  )
  assert(
    /transform:\s*translateX\(var\(--space-8\)\)/.test(trigger) &&
      /background:\s*transparent;/.test(trigger) &&
      /border-color:\s*transparent;/.test(trigger),
    'rest 状态向右探出一截（translateX space-8，放大后仍只露侧边）且无按钮底色/边框'
  )
  const hoverRule = ruleBody(cssNoComments, '.pet-dock:hover .pet-dock-trigger')
  assert(
    /\.pet-dock:hover \.pet-dock-trigger,\s*\.pet-dock-trigger:focus-visible\s*\{[^}]*gap:\s*var\(--space-2\);[^}]*background:\s*transparent;[^}]*border-color:\s*transparent;[^}]*transform:\s*translateX\(0\);/s.test(
      cssNoComments
    ),
    '悬停或键盘聚焦时滑回原位、保持透明（无底盒）并留出更大间距'
  )
  assert(
    /background:\s*transparent;/.test(hoverRule) &&
      /border-color:\s*transparent;/.test(hoverRule) &&
      !/background:\s*var\(--bg-elevated\)/.test(hoverRule),
    '悬停/聚焦不画底色盒子（旧版 --bg-elevated 胶囊已去掉）'
  )
  assert(
    /max-width:\s*0;/.test(tip) && /opacity:\s*0;/.test(tip) && /white-space:\s*nowrap;/.test(tip),
    '提示默认收起（max-width:0 + opacity:0）占位为 0，不挤压侧栏'
  )
  assert(
    /\.pet-dock:hover \.pet-dock-tip,\s*\.pet-dock-trigger:focus-visible \.pet-dock-tip\s*\{[^}]*max-width:\s*96px;[^}]*opacity:\s*1;/s.test(
      cssNoComments
    ),
    '悬停/聚焦时提示滑出显示（max-width 96px + opacity 1）'
  )
  assert(
    /width:\s*40px;/.test(portrait) && /height:\s*40px;/.test(portrait) && /object-fit:\s*contain;/.test(portrait),
    '小角色立绘放大到 40px（约 2x）并保持比例'
  )
  assert(!/font-size:/.test(trigger) && !/line-height:/.test(trigger), '不重写按钮字号/行高（U38 语义）')
  assert(!/\.pet-quick/.test(cssNoComments), '旧 .pet-quick* 样式已清理')
  assert(!/\.popover[.\s]/.test(cssNoComments), '不覆写全局 .popover 类')
  assert(!/\sstyle="/.test(dockBlock), '无静态 inline style')
  assert(
    /font-size:\s*var\(--text-base\);/.test(tip) && /color:\s*var\(--text-primary\);/.test(tip),
    '「放她自由」文字用正常 14px（--text-base）并走主题 token，不再放大'
  )
  assert(
    !/background:/.test(tip) && !/border/.test(tip),
    '提示文字本身无背景/边框（不再出现盒子）'
  )
  return '滑出/裁切/样式 ✓'
})

await suite.check('D4', '接线与保持：显示/收起逻辑复用、可见性仍从设置同步、旧浮层文件已删除、页面/桌宠窗仍可收起', () => {
  const toggleStart = app.indexOf('async function toggleCharacterPetVisible')
  const toggleSlice = toggleStart >= 0 ? app.slice(toggleStart, toggleStart + 600) : ''
  assert(
    /api\.character\.settings\.set\(\{\s*pet:\s*\{\s*visible:\s*!characterPetVisible\.value\s*\}\s*\}\)/.test(
      toggleSlice
    ),
    '点击小角色通过 character.settings.set 切到 pet.visible=true'
  )
  const navStart = app.indexOf('async function refreshCharacterNav')
  const navSlice = navStart >= 0 ? app.slice(navStart, navStart + 900) : ''
  assert(
    /const settings = await api\.character\.settings\.get\(\)/.test(navSlice) &&
      /characterPetVisible\.value = Boolean\(settings\.pet\?\.visible\)/.test(navSlice),
    '侧栏入口可见性仍由 refreshCharacterNav 同步角色设置'
  )
  assert(
    !existsSync(join(repoRoot, 'src', 'character', 'petQuickFlyout.ts')),
    '旧浮层状态机文件已删除（不再保留死代码）'
  )
  assert(!app.includes("petQuick"), 'App.vue 无旧 petQuick* 残留')
  assert(!app.includes('onPetQuick'), 'App.vue 无旧浮层事件处理残留')
  const page = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  const petWindow = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf8')
  assert(
    /<button(?=[^>]*class="[^"]*btn-outline[^"]*")(?=[^>]*@click="togglePetVisibility")[^>]*>\s*\{\{\s*petVisible \? '收起桌宠' : '显示桌宠'\s*\}\}/.test(
      page
    ),
    '大肥鱼页仍保留显示/收起桌宠按钮（收起后侧边小角色才出现）'
  )
  assert(petWindow.includes('@click.stop="onHide"') && petWindow.includes('>收</button>'), '桌宠窗仍保留「收」按钮')
  return '接线/保留 ✓'
})

const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(repoRoot, 'test', 'accept-result-pet-dock.json'), result)
process.exit(ok ? 0 : 1)
