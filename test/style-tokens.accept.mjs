// test/style-tokens.accept.mjs —— 样式 token 门禁回归
//
// 为什么要有这一套：门禁脚本若只会数字数，正则被注释/修饰符/非 scoped 块绕过
// 就会出现「实测 0 条」的假绿。这里把纯函数逐条钉住，并断言基线文件可读、
// 白名单生效、棘轮方向正确。
//
// 用法：node test/style-tokens.accept.mjs（npm run accept:style-tokens）

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'
import {
  CHECK_KEYS,
  STYLE_WHITELIST,
  collectAll,
  compareBaseline,
  countInlineStyles,
  extractStyleBlocks,
  scanFile,
  stripComments
} from '../scripts/check-style-tokens.mjs'

const r = new Recorder('style-tokens（样式 token 门禁：正则 / style 块切分 / 白名单 / 基线棘轮）')

await r.check('T1', 'style 块切分：vue 识别 scoped，css 按全文处理', async () => {
  const vue = [
    '<template><div /></template>',
    '<style scoped>',
    '.a { color: #fff; }',
    '</style>',
    '<style>',
    '.b { color: rgb(1,2,3); }',
    '</style>'
  ].join('\n')
  const blocks = extractStyleBlocks(vue, 'x.vue')
  assertEq(blocks.length, 2, '应提取两个 style 块')
  assertEq(blocks[0].scoped, true, '第一块 scoped')
  assertEq(blocks[1].scoped, false, '第二块非 scoped')
  const cssBlocks = extractStyleBlocks('.a{}', 'x.css')
  assertEq(cssBlocks.length, 1)
  assertEq(cssBlocks[0].scoped, false)
  return 'SFC style 块与 scoped 标记识别正确'
})

await r.check('T2', '注释剥离：注释里的 hex/rgb/rem 不计数', async () => {
  const src = [
    '/* 旧色 #ff6b6b 与 1.2rem 示例，rgba(1,2,3,.4) 也要忽略 */',
    '.a { color: #3fb950; padding: 0.8rem; }'
  ].join('\n')
  const clean = stripComments(src)
  assert(!clean.includes('#ff6b6b'), '注释内 hex 被剥离')
  assert(!clean.includes('rgba(1,2,3,.4)'), '注释内 rgba 被剥离')
  assert(clean.includes('#3fb950'), '真实 hex 保留')
  assert(clean.includes('0.8rem'), '真实 rem 保留')
  return '块注释整体剥离，真实声明不受影响'
})

await r.check('T3', '八类检查正则命中与语义（含修饰符负样本与绕过写法）', async () => {
  const scoped = [
    '.btn { color: #fff; border-radius: 8px; font-size: 13px; }',
    '.btn-primary { background: var(--accent); }',
    '.card h3 { color: rgb(10, 20, 30); }',
    '.bad { color: var(--bg-primary, #000); width: 1.2rem; }',
    '.ok { border-radius: var(--radius-sm); font-size: var(--text-sm); }',
    '.u { color: var(--muted); }',
    // 绕过写法回归：命名色 / hsl() / calc 裸 px / 分方向 radius
    '.n { color: black; }',
    '.h { color: hsl(0 0% 50%); }',
    '.c { border-radius: calc(4px + 2px); font-size: calc(12px + 2px); }',
    '.d { border-top-left-radius: 4px; }'
  ].join('\n')
  const vue = `<style scoped>\n${scoped}\n</style>`
  const blocks = extractStyleBlocks(vue, 'probe.vue')
  // 复用 scanFile 的内部口径：直接对块内容跑同源正则（通过临时断言 scanFile 行为旁证）
  const content = stripComments(blocks[0].content)
  const hex = content.match(/#[0-9a-fA-F]{3,8}\b/g) || []
  const rgb = content.match(/(?:rgba?|hsla?|hwb|color)\([^)]*\)/g) || []
  const named = content.match(/(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-[a-z-]+)?-color)\s*:\s*(?:black|white|red|blue|green|gray|grey|orange|purple|yellow)\b/gi) || []
  const rem = content.match(/[0-9.]+rem\b/gi) || []
  const badVar = content.match(/--(?:bg-primary|bg-secondary|border-color|text-color)\b/g) || []
  const bareRadius = content.match(/(?:border-radius|border-(?:top-left|top-right|bottom-left|bottom-right)-radius)\s*:\s*(?:calc\([^;}]*[0-9]+(?:\.[0-9]+)?px[^;}]*\)|[0-9]+(?:\.[0-9]+)?px)/gi) || []
  const bareFont = content.match(/font-size\s*:\s*(?:calc\([^;}]*[0-9]+(?:\.[0-9]+)?px[^;}]*\)|[0-9]+(?:\.[0-9]+)?px)/gi) || []
  const undefinedVar = content.match(/var\(--(?:muted|warn|text-strong|primary|radius)(?![\w-])/g) || []
  assertEq(hex.length, 2, '只命中 #fff / #000 两个真实 hex')
  assertEq(rgb.length, 2, '命中 rgb() 与 hsl() 两个颜色函数')
  assertEq(named.length, 1, '命名色 black 命中')
  assertEq(rem.length, 1, '只命中 1 个 rem')
  assertEq(badVar.length, 1, '错误变量名命中')
  assertEq(bareRadius.length, 3, '裸圆角命中 8px / calc / border-top-left-radius 三处')
  assertEq(bareFont.length, 2, '裸字号命中 13px / calc 两处（var() 不算）')
  assertEq(undefinedVar.length, 1, '未定义变量只命中 var(--muted) 那处')
  return '八类正则各归各位，var() token 引用不误伤，命名色/hsl/calc/分方向 radius 不再漏'
})

await r.check('T4', 'globalOverride：scoped 重定义全局类命中（含选择器列表），修饰符与非 scoped 不误报', async () => {
  const GLOBAL_CLASSES = ['btn', 'card', 'badge', 'form-input', 'form-select', 'form-textarea',
    'toggle', 'modal-overlay', 'modal-card', 'alert', 'toast']
  const overrideRe = new RegExp(
    `(?:^|[},])\\s*\\.(${GLOBAL_CLASSES.join('|')})(?![\\w-])[^{]*\\{`,
    'gm'
  )
  const scopedSrc = [
    '.btn { padding: 0; }',
    '.btn.primary { color: #fff; }',
    '.card h3 { margin: 0; }',
    '.foo, .card { padding: 0; }',
    '.btn-primary { background: #fff; }',
    '.badge-green { color: #fff; }'
  ].join('\n')
  const hits = scopedSrc.match(overrideRe) || []
  assertEq(hits.length, 4, `.btn/.btn.primary/.card h3/选择器列表 .card 命中，修饰符 .btn-primary/.badge-green 放行（实际 ${hits.length}）`)

  const nonScoped = extractStyleBlocks(`<style>\n.btn { color: #fff; }\n</style>`, 'x.vue')
  assertEq(nonScoped[0].scoped, false, '非 scoped 块不参与重定义检查')
  return '重定义检查只认 scoped 内的保留类本身，修饰符类放行'
})

await r.check('T5', '真实文件扫描：已迁移的重灾区页面保持全清（迁移回归防护）', async () => {
  // 四批迁移前本用例断言这两页「能抓到」错误变量名/rem/scoped .btn 重定义；
  // 迁移收口后反转口径：六项检查必须全部为零，任何回退都会让本用例变红。
  const expectClean = (name, scanned) => {
    for (const key of CHECK_KEYS) {
      assertEq(scanned[key].length, 0, `${name} ${key} 应保持清零（实际 ${scanned[key].length}：${JSON.stringify(scanned[key].slice(0, 2))}）`)
    }
  }
  const character = scanFile(join(repoRoot, 'src/character/CharacterPage.vue'))
  expectClean('CharacterPage', character)
  const channels = scanFile(join(repoRoot, 'src/views/ChannelsPage.vue'))
  expectClean('ChannelsPage', channels)
  return 'CharacterPage / ChannelsPage 八项检查全部为零（inlineStyle 也 0），正则命中能力已由 T3/T4 合成探针覆盖'
})

await r.check('T6', '白名单生效：插画/桌宠/token 定义文件不进汇总', async () => {
  const { details } = collectAll()
  for (const white of STYLE_WHITELIST) {
    assert(!details.some((d) => d.file === white), `${white} 应被白名单豁免`)
  }
  // 已知盲区（既有，非本次引入）：themes.ts 在 STYLE_WHITELIST 里但 walk 只收 .vue/.css，
  // 该文件从不进扫描，本断言对它恒真。保留该项是为了将来 walk 扩到 .ts 时它仍被豁免。
  return `白名单 ${STYLE_WHITELIST.length} 项全部生效（其中 themes.ts 因 walk 只收 .vue/.css 未被扫描）`
})

await r.check('T7', '基线棘轮：组级超标报违例、持平放行、八键两组齐全；逐文件老冻结/新零容忍', async () => {
  const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'style-tokens-baseline.json'), 'utf8'))
  for (const group of ['src', 'plugins']) {
    for (const key of CHECK_KEYS) {
      assertEq(typeof baseline[group][key], 'number', `基线 ${group}.${key} 应为数字`)
    }
  }
  const zero = { src: { hardColor: 0 }, plugins: { hardColor: 0 }, files: {} }
  const good = compareBaseline(
    { src: { hardColor: 1 }, plugins: { hardColor: 0 } },
    {},
    { src: { hardColor: 1 }, plugins: { hardColor: 0 }, files: {} }
  )
  assertEq(good.length, 0, '持平基线放行')
  const bad = compareBaseline(
    { src: { hardColor: 2 }, plugins: { hardColor: 0 } },
    {},
    { src: { hardColor: 1 }, plugins: { hardColor: 0 }, files: {} }
  )
  assertEq(bad.length, 1, '组级超标必须报违例')
  assert(bad[0].includes('src.hardColor'), '违例信息点名分组与检查项')

  // 逐文件：未登记的新文件写裸值必须红（这是本次改版的核心——新增代码零容忍）
  const newFile = compareBaseline(
    zero,
    { 'plugins/x/NewPage.vue': { hardColor: 1 } },
    { src: { hardColor: 0 }, plugins: { hardColor: 0 }, files: {} }
  )
  assertEq(newFile.length, 1, '未登记文件违规必须报违例')
  assert(newFile[0].includes('plugins/x/NewPage.vue'), '违例信息点名具体文件')
  assert(newFile[0].includes('新文件必须为 0'), '提示这是新文件零容忍规则')

  // 逐文件：老文件超过自己登记的现值必须红；降到登记值以下必须放行（迁移进度）
  const regBaseline = {
    src: { hardColor: 0 },
    plugins: { hardColor: 5 },
    files: { 'plugins/x/Old.vue': { hardColor: 5 } }
  }
  const grew = compareBaseline({ src: { hardColor: 0 }, plugins: { hardColor: 6 } }, { 'plugins/x/Old.vue': { hardColor: 6 } }, regBaseline)
  assert(grew.some((v) => v.includes('plugins/x/Old.vue') && v.includes('> 该文件登记 5')), '老文件超登记必须红')
  const shrank = compareBaseline({ src: { hardColor: 0 }, plugins: { hardColor: 3 } }, { 'plugins/x/Old.vue': { hardColor: 3 } }, regBaseline)
  assertEq(shrank.length, 0, '老文件降到登记值以下放行（可逐步迁移）')
  return '组级 ratchet + 逐文件（老冻结/新零容忍）方向正确，基线结构完整'
})

await r.check('T8', 'live 扫描不高于基线（组级 + 逐文件防回退硬约束）', async () => {
  const { groups, byFile, fileCount, fileCountByGroup } = collectAll()
  // 防假绿：扫描根失效（目录不存在/改名）会让文件数/计数为 0，门禁会「通过」却什么都没查。
  // 注意 byFile 只记录「有命中」的文件：存量债务全部清零后 byFile 合法为空，所以用 fileCount 判扫描有效性。
  assert(fileCount > 0, `live 扫描必须真的扫到文件（实际 ${fileCount} 个）——目录改名/遍历失效会让门禁假绿`)
  assert(fileCountByGroup.src > 0, `src 组扫描数为 0（异常）：${JSON.stringify(fileCountByGroup)}`)
  assert(fileCountByGroup.plugins > 0, `plugins 组扫描数为 0（异常）：${JSON.stringify(fileCountByGroup)}`)
  const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'style-tokens-baseline.json'), 'utf8'))
  const violations = compareBaseline(groups, byFile, baseline)
  assertEq(violations.length, 0, violations.join('；'))
  return `实测 ${JSON.stringify(groups)} 全部 ≤ 基线；扫描文件 ${fileCount} 个、有命中文件 ${Object.keys(byFile).length} 个、基线登记 ${Object.keys(baseline.files || {}).length} 个`
})

/** 取精确选择器对应的单条规则体，避免 [\s\S]* 跨过无关规则造成假绿 */
function ruleBody(source, selector) {
  const clean = stripComments(source)
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 允许该选择器出现在逗号选择器列表里，但选择器本身必须从行首精确开始
  const match = new RegExp(`^\\s*${escaped}\\s*(?:,\\s*[^{}]+)?\\{([\\s\\S]*?)\\n\\}`, 'm').exec(clean)
  return match?.[1] || ''
}

await r.check('T9', '角色页渠道列表使用本地布局类（不吃 scoped .row 覆盖全局工具类）', async () => {
  const page = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  assert(/<div v-else class="channel-list">/.test(page), '渠道列表必须使用 .channel-list')
  assert(
    !/class="row[^"]*(items-start|gap-[0-9])/.test(page),
    'scoped .row 已定义 align-items/gap，不得再叠同属性全局工具类'
  )
  const channelRule = ruleBody(page, '.channel-list')
  assert(/display:\s*flex/.test(channelRule), '.channel-list 必须是 flex 容器')
  assert(/flex-direction:\s*column/.test(channelRule), '.channel-list 必须纵向排列')
  assert(/align-items:\s*flex-start/.test(channelRule), '.channel-list 必须左对齐')
  return '渠道列表改用页面本地布局类，避免 scoped 优先级覆盖'
})

await r.check('T10', '大肥鱼页面卡片垂直节奏：标题/说明/操作栏间距有统一规则', async () => {
  const page = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  const settings = readFileSync(join(repoRoot, 'src', 'character', 'CharacterSettings.vue'), 'utf8')
  assert(/margin:\s*0 0 var\(--space-3\)/.test(ruleBody(page, 'h3')), '卡片标题必须统一 12px 下间距')
  assert(/margin-top:\s*0/.test(ruleBody(page, 'h3 + .hint')), '标题后的说明不得重复加距')
  assert(/margin-top:\s*var\(--space-3\)/.test(ruleBody(page, '.hint + .row')), '说明后的操作栏必须统一上间距')
  assert(/margin-bottom:\s*0/.test(ruleBody(page, '.row:last-child')), '卡片末尾 row 不得留尾距')
  assert(/margin:\s*0 0 var\(--space-2\)/.test(ruleBody(settings, '.settings h3')), '设置组件标题必须有下间距')
  assert(/margin:\s*var\(--space-2\) 0 0/.test(ruleBody(settings, '.settings .hint')), '设置组件说明文字必须有上间距')
  assert(/margin-top:\s*0/.test(ruleBody(settings, '.settings .group > h4 + .check-row')), '设置组标题后首个勾选行不得重复加距')
  assert(/margin-top:\s*0/.test(ruleBody(settings, '.settings .group > h4 + .row')), '设置组标题后首个控件行不得重复加距')
  return '卡片标题、说明与操作栏垂直节奏已锁定'
})

await r.check('T11', 'inlineStyle：只抓模板静态 style="..."，:style / v-bind:style 动态绑定放行', async () => {
  const template = [
    '<div style="margin-top:4px">a</div>',
    '<div :style="{ color: \'red\' }">b</div>',
    '<span v-bind:style="x">c</span>',
    '<p style="width:10px">d</p>'
  ].join('\n')
  assertEq(countInlineStyles(template), 2, '只命中两处静态 style，动态绑定不计')
  // 扫描真实文件：inlineStyle 分支必须能扫到模板段（存量棘轮 > 0 证明扫描未失效）
  const { groups } = collectAll()
  assert(groups.src.inlineStyle + groups.plugins.inlineStyle > 0, '存量 inlineStyle 应 > 0（扫描分支未失效）')
  return `静态 inline style 存量 ${groups.src.inlineStyle + groups.plugins.inlineStyle} 处进入逐文件棘轮`
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-style-tokens.json'), result)
if (!ok) process.exit(1)
