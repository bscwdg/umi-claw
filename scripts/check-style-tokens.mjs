// scripts/check-style-tokens.mjs —— 样式 token 门禁（零依赖，对齐 check-boundaries.mjs）
//
// 为什么独立脚本而不是 eslint：本机 NODE_ENV=production 时 npm i -D 会删掉
// devDependencies（check-boundaries.mjs 头注已实测记录），零依赖脚本不受影响。
//
// 检查（只扫 <style> 块与 .css 文件，不扫 script 里的颜色常量）：
//   1. hardColor        hex / rgb() / rgba() 裸值
//   2. rem              rem 单位（全项目只用 px）
//   3. badVarName       不存在的旧变量名（--bg-primary/--bg-secondary/--border-color/--text-color）
//   4. globalOverride   scoped 样式重定义全局保留类（.btn/.card/.badge/.form-*/.toggle/.modal-*/.alert/.toast）
//   5. bareRadius       border-radius 裸 px（应走 --radius-*）
//   6. bareFontSize     font-size 裸 px（应走 --text-*、--text-lg 等）
//   7. undefinedVar     var() 里引用了不存在的变量名（--muted/--warn/--primary/--text-strong/--radius）：
//                       fallback 会永久生效，主题切换对它是死代码（浅色主题常年看不到真实主题色）
//   8. inlineStyle      模板里的静态 style="..."（规范 §1.5 只允许 :style 动态绑定）；存量按
//                       逐文件棘轮只准降，新文件/新页面必须为 0
//   以上**八项**对未登记的新文件全部零容忍（写 rem 或重定义全局类一样会红）。
//
// 白名单整体豁免：SVG 插画、透明桌宠窗、token 定义文件。
//
// 棘轮口径（2026-12 改版：全局计数 → 逐文件白名单）：
//   - src 组：按组校验（已全部归零，保持满强度）；
//   - plugins 组：**逐文件**校验——已登记文件冻结在案（各项 ≤ 登记值），**未登记的新文件四项必须 0**。
//     为什么这样改：旧的全局计数 ratchet 下，新增任何一个插件页面写样式都会把总量顶高，只剩
//     「放宽全局基线（掩盖）」或「不敢写样式」两条路，ratchet 退化成页面数计数器。逐文件后，
//     存量欠账逐文件可见（没被掩盖），新增代码才是真零容忍；改完一个文件把它从基线删掉即是迁移进度。
//   组级总和保留作双保险（防跨文件腾挪式回退），只准降不准升。--update 重写本文件。
//
// 用法：node scripts/check-style-tokens.mjs [--update] [--json]

import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const baselinePath = join(repoRoot, 'scripts', 'style-tokens-baseline.json')

/** 整体豁免文件（相对仓库根，正斜杠） */
export const STYLE_WHITELIST = [
  'src/character/art/FishState.vue',
  'src/character/PetWindow.vue',
  'src/assets/style.css',
  'src/theme/themes.ts'
]

/** scoped 中禁止重定义的全局保留类（负向先行排除 .btn-primary 这类修饰符） */
const GLOBAL_CLASSES = [
  'btn', 'card', 'badge', 'form-input', 'form-select', 'form-textarea',
  'toggle', 'modal-overlay', 'modal-card', 'modal-header', 'modal-body', 'modal-footer',
  'alert', 'toast', 'table', 'table-wrap', 'popover', 'menu-item', 'spinner',
  'form-grid', 'card-head', 'card-title', 'card-subtitle', 'empty-card',
  'empty-title', 'empty-desc', 'section-title', 'page-container', 'page-head', 'page-sub'
]

export const CHECK_KEYS = [
  'hardColor', 'rem', 'badVarName', 'globalOverride', 'bareRadius', 'bareFontSize', 'undefinedVar', 'inlineStyle'
]

/** 剥离 /* * / 块注释（样式块内唯一合法注释形式） */
export function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 提取 vue SFC 的 style 块；非 vue 文件按全文处理 */
export function extractStyleBlocks(src, filename) {
  if (!filename.endsWith('.vue')) {
    return [{ content: src, scoped: false }]
  }
  const blocks = []
  const re = /<style([^>]*)>([\s\S]*?)<\/style>/gi
  let m
  while ((m = re.exec(src)) !== null) {
    blocks.push({ content: m[2], scoped: /\bscoped\b/.test(m[1]) })
  }
  return blocks
}

/** 计算子串在全文中的 1 起始行号 */
function lineOf(src, index) {
  return src.slice(0, index).split('\n').length
}

function collect(regex, content, baseOffset, file) {
  const out = []
  for (const m of content.matchAll(regex)) {
    out.push({ file, line: lineOf(content, m.index) + (baseOffset ?? 0), match: m[0].trim() })
  }
  return out
}

const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g
// 颜色函数族：rgb/rgba/hsl/hsla/hwb/color()（审查探针发现只认 rgb() 会被 hsl() 绕过）
const RGB_RE = /(?:rgba?|hsla?|hwb|color)\([^)]*\)/g
// 命名色：`color: red` / `background: black` 这类同样绕过 token 体系
const NAMED_COLOR_RE = /(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-[a-z-]+)?-color|fill|stroke)\s*:\s*(?:black|white|red|blue|green|gray|grey|orange|purple|yellow|pink|brown|cyan|magenta|lime|navy|teal|silver|maroon|olive|aqua|fuchsia)\b/gi
const REM_RE = /[0-9.]+rem\b/gi
const BAD_VAR_RE = /--(?:bg-primary|bg-secondary|border-color|text-color)\b/g
// 「凭空发明 token」：这些名字在全项目任何 :root/themes.ts 里都不存在，var() 的 fallback 会永远生效。
// 与 badVarName 分工：那条管旧命名迁移，这条管新造的名字；negative lookahead 放行 --primary-color 这类未来扩展。
const UNDEFINED_VAR_RE = /var\(--(?:muted|warn|text-strong|primary|radius)(?![\w-])/g
// 裸 px 正则：允许冒号前后空白与小数（font-size: 13.5px / font-size : 14px 也要抓）——
// 否则「新文件零容忍」留一个只要写小数或加空格就能绕过的口子。
// calc(4px + 2px) 与分方向 border-*-radius 也算裸值（审查探针发现旧正则会被这两种写法绕过）。
const BARE_RADIUS_RE =
  /(?:border-radius|border-(?:top-left|top-right|bottom-left|bottom-right)-radius)\s*:\s*(?:calc\([^;}]*[0-9]+(?:\.[0-9]+)?px[^;}]*\)|[0-9]+(?:\.[0-9]+)?px)/gi
const BARE_FONT_RE =
  /font-size\s*:\s*(?:calc\([^;}]*[0-9]+(?:\.[0-9]+)?px[^;}]*\)|[0-9]+(?:\.[0-9]+)?px)/gi
const OVERRIDE_RE = new RegExp(
  `(?:^|[},])\\s*\\.(${GLOBAL_CLASSES.join('|')})(?![\\w-])[^{]*\\{`,
  'gm'
)
// 静态 inline style：只认模板里的 `style="..."`，`:style` / `v-bind:style` 是动态绑定，放行。
// 模板切片取 <template>…</template>，避免把 script 字符串里的示例算进来。
const INLINE_STYLE_RE = /\sstyle\s*=\s*("[^"]*"|'[^']*')/g

/** 统计模板里静态 style 的处数（导出给 accept 测试做纯函数回归） */
export function countInlineStyles(template) {
  return [...String(template).matchAll(INLINE_STYLE_RE)].length
}

/** 取 SFC 的模板段；不是 .vue 返回空串（CSS 文件没有模板） */
function templateSection(src, filename) {
  if (!filename.endsWith('.vue')) return ''
  const open = src.indexOf('<template>')
  if (open < 0) return ''
  const close = src.lastIndexOf('</template>')
  return close > open ? src.slice(open, close) : ''
}

/**
 * 扫描单文件，返回八项命中数组（已剥注释、已按 style 块切分；inlineStyle 扫模板段）。
 * 白名单文件由上层过滤，本函数不判白名单。
 */
export function scanFile(absPath) {
  const rel = relative(repoRoot, absPath).replace(/\\/g, '/')
  const raw = readFileSync(absPath, 'utf8')
  const result = Object.fromEntries(CHECK_KEYS.map((k) => [k, []]))
  const blocks = extractStyleBlocks(raw, absPath)
  // 静态 inline style 只可能在模板里出现，单独统计（每出现一次算一处）
  const template = templateSection(raw, absPath)
  for (const m of template.matchAll(INLINE_STYLE_RE)) {
    result.inlineStyle.push({ file: rel, line: lineOf(template, m.index), match: m[0].trim() })
  }

  for (const block of blocks) {
    const content = stripComments(block.content)
    result.hardColor.push(...collect(HEX_RE, content, 0, rel))
    result.hardColor.push(...collect(RGB_RE, content, 0, rel))
    result.hardColor.push(...collect(NAMED_COLOR_RE, content, 0, rel))
    result.rem.push(...collect(REM_RE, content, 0, rel))
    result.badVarName.push(...collect(BAD_VAR_RE, content, 0, rel))
    result.undefinedVar.push(...collect(UNDEFINED_VAR_RE, content, 0, rel))
    result.bareRadius.push(...collect(BARE_RADIUS_RE, content, 0, rel))
    result.bareFontSize.push(...collect(BARE_FONT_RE, content, 0, rel))
    if (block.scoped) {
      result.globalOverride.push(...collect(OVERRIDE_RE, content, 0, rel))
    }
  }
  return result
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'dist-electron' || name.startsWith('.')) continue
    const abs = join(dir, name)
    const st = readdirSafeStat(abs)
    if (st?.isDirectory()) walk(abs, out)
    else if (/\.(vue|css)$/.test(name)) out.push(abs)
  }
  return out
}

function readdirSafeStat(abs) {
  try { return statSync(abs) } catch { return null }
}

function isWhitelisted(rel) {
  return STYLE_WHITELIST.includes(rel)
}

/** 全仓扫描，按 src / plugins 两组汇总计数，并返回逐文件计数（byFile，仅含非零文件） */
export function collectAll() {
  const files = [
    ...walk(join(repoRoot, 'src')),
    ...walk(join(repoRoot, 'plugins'))
  ]
  const groups = {
    src: emptySummary(),
    plugins: emptySummary()
  }
  const byFile = {}
  const details = []
  const fileCountByGroup = { src: 0, plugins: 0 }
  let fileCount = 0
  for (const abs of files) {
    const rel = relative(repoRoot, abs).replace(/\\/g, '/')
    if (isWhitelisted(rel)) continue
    fileCount += 1
    const scanned = scanFile(abs)
    const group = rel.startsWith('plugins/') ? 'plugins' : 'src'
    fileCountByGroup[group] += 1
    const perFile = emptySummary()
    let hasHit = false
    for (const key of CHECK_KEYS) {
      const n = scanned[key].length
      groups[group][key] += n
      perFile[key] = n
      if (n) {
        hasHit = true
        details.push(...scanned[key])
      }
    }
    if (hasHit) byFile[rel] = perFile
  }
  return { groups, byFile, details, fileCount, fileCountByGroup }
}

function emptySummary() {
  return Object.fromEntries(CHECK_KEYS.map((k) => [k, 0]))
}

function readBaseline() {
  return JSON.parse(readFileSync(baselinePath, 'utf8'))
}

/**
 * 棘轮校验：
 *   - src 组按组比（清零后应保持 0）；
 *   - plugins 组双保险：组级总和 ≤ 基线总和，且**逐文件**——已登记文件各项 ≤ 其登记值，
 *     未登记文件（新文件）各项必须 0。
 * 返回违例列表（空 = 通过）。
 */
export function compareBaseline(groups, byFile, baseline) {
  const violations = []
  for (const group of ['src', 'plugins']) {
    const base = baseline[group]
    if (!base) {
      violations.push(`基线缺少分组 ${group}`)
      continue
    }
    for (const key of CHECK_KEYS) {
      const actual = groups[group]?.[key] ?? 0
      const allowed = base[key] ?? 0
      if (actual > allowed) {
        violations.push(`${group}.${key} 实测 ${actual} > 基线 ${allowed}`)
      }
    }
  }
  // 逐文件：老文件冻结在案，新文件零容忍
  const registered = baseline.files || {}
  for (const [rel, counts] of Object.entries(byFile || {})) {
    const allowed = registered[rel]
    for (const key of CHECK_KEYS) {
      const actual = counts[key] ?? 0
      if (!actual) continue
      if (!allowed) {
        violations.push(`${rel}: ${key} 实测 ${actual}，新文件必须为 0（不得写裸值/裸 px）`)
        continue
      }
      const limit = allowed[key] ?? 0
      if (actual > limit) {
        violations.push(`${rel}: ${key} 实测 ${actual} > 该文件登记 ${limit}`)
      }
    }
  }
  return violations
}

const BASELINE_NOTE =
  '样式 token 门禁基线（scripts/check-style-tokens.mjs）：只准降不准升；' +
  '白名单见脚本 STYLE_WHITELIST（FishState 插画 / PetWindow 透明桌宠 / token 定义文件）；' +
  'plugins 组按「逐文件白名单」棘轮（2026-12 起）：files 里的文件冻结在案（各项 ≤ 登记值），' +
  '未登记的新文件八项必须 0；某文件降到 0 后 --update 会自动把它从 files 移除，即迁移进度。' +
  '--update 遇「未登记新文件带违规」会拒绝，需 --allow-new-file --note "<原因>" 显式登记。'

function writeBaseline(groups, byFile, note) {
  const payload = {
    src: groups.src,
    plugins: groups.plugins,
    // 逐文件登记：只登记有命中的文件（降到 0 的文件自动从基线消失，即迁移进度）
    files: Object.fromEntries(
      Object.entries(byFile)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([rel, counts]) => [rel, Object.fromEntries(CHECK_KEYS.filter((k) => counts[k]).map((k) => [k, counts[k]]))])
    ),
    _note: note || BASELINE_NOTE
  }
  writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

/** --update 的闸：未登记文件带违规必须显式 --allow-new-file --note 才登记（防「一条命令把新债洗白」） */
function unregisteredOffenders(byFile, baseline) {
  const registered = baseline.files || {}
  const out = []
  for (const [rel, counts] of Object.entries(byFile)) {
    if (registered[rel]) continue
    const hits = CHECK_KEYS.filter((k) => counts[k])
    if (hits.length) out.push({ rel, hits: hits.map((k) => `${k}×${counts[k]}`).join(', ') })
  }
  return out
}

// 直接执行时跑主流程；被 test/style-tokens.accept.mjs import 时不执行
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { groups, byFile, details } = collectAll()
  if (process.argv.includes('--update')) {
    const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : { files: {} }
    const offenders = unregisteredOffenders(byFile, baseline)
    if (offenders.length) {
      const noteIdx = process.argv.indexOf('--note')
      const givenNote = noteIdx >= 0 ? String(process.argv[noteIdx + 1] ?? '').trim() : ''
      if (!process.argv.includes('--allow-new-file')) {
        console.error('\n✗ 拒绝把「未登记新文件」的违规写进基线（新文件八项必须为 0，请改样式或显式登记）：')
        for (const o of offenders) console.error(`  - ${o.rel}: ${o.hits}`)
        console.error('  若确属存量迁移/改名，用 --allow-new-file --note "<原因>" 并写进提交信息')
        process.exit(1)
      }
      if (!givenNote) {
        console.error('\n✗ --allow-new-file 必须同时给 --note "<原因>"')
        process.exit(1)
      }
      const stamp = new Date().toISOString().slice(0, 10)
      writeBaseline(groups, byFile, `${baseline._note || BASELINE_NOTE} | ${stamp} 新增登记（--allow-new-file）: ${givenNote}`)
      console.log('[style-tokens] 基线已更新（含新增登记）：', JSON.stringify(groups), `files=${Object.keys(byFile).length}`)
      process.exit(0)
    }
    writeBaseline(groups, byFile)
    console.log('[style-tokens] 基线已更新：', JSON.stringify(groups), `files=${Object.keys(byFile).length}`)
    process.exit(0)
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ groups, byFile, details }, null, 2))
    process.exit(0)
  }
  const baseline = readBaseline()
  const violations = compareBaseline(groups, byFile, baseline)
  console.log('[style-tokens] 实测：', JSON.stringify(groups))
  if (violations.length) {
    console.error('[style-tokens] ❌ 门禁失败（只允许下调基线，修复样式或经评审后 --update）：')
    for (const v of violations) console.error('  - ' + v)
    process.exit(1)
  }
  console.log(`[style-tokens] ✅ 老文件冻结在案（${Object.keys(byFile).length} 个）、新文件零违规`)
}
