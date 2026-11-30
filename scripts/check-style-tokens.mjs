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
//   以上**六项**对未登记的新文件全部零容忍（写 rem 或重定义全局类一样会红）。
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
  'toggle', 'modal-overlay', 'modal-card', 'alert', 'toast'
]

export const CHECK_KEYS = [
  'hardColor', 'rem', 'badVarName', 'globalOverride', 'bareRadius', 'bareFontSize'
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
const RGB_RE = /rgba?\([^)]*\)/g
const REM_RE = /[0-9.]+rem\b/gi
const BAD_VAR_RE = /--(?:bg-primary|bg-secondary|border-color|text-color)\b/g
// 裸 px 正则：允许冒号前后空白与小数（font-size: 13.5px / font-size : 14px 也要抓）——
// 否则「新文件零容忍」留一个只要写小数或加空格就能绕过的口子。
const BARE_RADIUS_RE = /border-radius\s*:\s*([0-9]+(?:\.[0-9]+)?)px/gi
const BARE_FONT_RE = /font-size\s*:\s*([0-9]+(?:\.[0-9]+)?)px/gi
const OVERRIDE_RE = new RegExp(
  `(?:^|\\})\\s*\\.(${GLOBAL_CLASSES.join('|')})(?![\\w-])[^{]*\\{`,
  'gm'
)

/**
 * 扫描单文件，返回六项命中数组（已剥注释、已按 style 块切分）。
 * 白名单文件由上层过滤，本函数不判白名单。
 */
export function scanFile(absPath) {
  const rel = relative(repoRoot, absPath).replace(/\\/g, '/')
  const raw = readFileSync(absPath, 'utf8')
  const result = Object.fromEntries(CHECK_KEYS.map((k) => [k, []]))
  const blocks = extractStyleBlocks(raw, absPath)

  for (const block of blocks) {
    const content = stripComments(block.content)
    result.hardColor.push(...collect(HEX_RE, content, 0, rel))
    result.hardColor.push(...collect(RGB_RE, content, 0, rel))
    result.rem.push(...collect(REM_RE, content, 0, rel))
    result.badVarName.push(...collect(BAD_VAR_RE, content, 0, rel))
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
  for (const abs of files) {
    const rel = relative(repoRoot, abs).replace(/\\/g, '/')
    if (isWhitelisted(rel)) continue
    const scanned = scanFile(abs)
    const group = rel.startsWith('plugins/') ? 'plugins' : 'src'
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
  return { groups, byFile, details }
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
  '未登记的新文件六项必须 0；某文件降到 0 后 --update 会自动把它从 files 移除，即迁移进度。' +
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
        console.error('\n✗ 拒绝把「未登记新文件」的违规写进基线（新文件六项必须为 0，请改样式或显式登记）：')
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
