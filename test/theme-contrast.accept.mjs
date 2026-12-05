// test/theme-contrast.accept.mjs —— 主题可读性（WCAG 对比度）门禁
//
// 为什么要有这一套：主题色是按 mix() 公式从背景色「算」出来的，用户还能自定义任意底色。
// 只看代码「像不像深色主题」不行——旧版 `--text-muted` 在 7 个预设下只有 2.4~2.9:1，
// `--text-on-accent` 写死 #fff，carbon 主题（accent 接近纯白）主按钮文字几乎不可见。
// 这里对每个预设 + 代表性自定义主题真实调用 buildThemeVars()，逐条核算 WCAG 对比度，
// 把「文字看得清」变成可回归的断言，而不是目视一次就算。
//
// 阈值：普通文字 AA 4.5:1；主文字/次级文字按 TEXT_CONTRAST_TARGETS（7 / 6）留余量。
//
// 用法：node test/theme-contrast.accept.mjs（npm run accept:theme-contrast）

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const themeBundle = bundleEntry('src/theme/themes.ts', 'theme-contrast.mjs')
const {
  THEME_PRESETS,
  TEXT_CONTRAST_TARGETS,
  MIN_TEXT_CONTRAST,
  buildThemeVars,
  bestContrastOn,
  contrastRatio
} = await import(pathToFileURL(themeBundle).href)

const r = new Recorder('theme-contrast（主题对比度：7 预设 + 自定义底色 + 实底前景 + 首帧兜底）')

/** 文本色挂载的背景层：base/surface/elevated/overlay 四个常见表面都算一遍（overlay 是最不利的一侧） */
const SURFACE_KEYS = ['--bg-base', '--bg-surface', '--bg-elevated', '--bg-overlay']

/** 解析 #rrggbb 或 rgba(r, g, b, a) */
function parseColor(input) {
  const text = String(input).trim()
  if (text.startsWith('#')) {
    const hex = text.slice(1)
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex
    const num = parseInt(full, 16)
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255, a: 1 }
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(text)
  if (!m) throw new Error(`无法解析颜色：${input}`)
  const parts = m[1].split(',').map((x) => Number(x.trim()))
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

/** 半透明前景叠在不透明背景上的实际颜色（badge/语义按钮的 *-muted 底） */
function composite(fg, bg) {
  const f = parseColor(fg)
  const b = parseColor(bg)
  const alpha = f.a ?? 1
  return {
    r: f.r * alpha + b.r * (1 - alpha),
    g: f.g * alpha + b.g * (1 - alpha),
    b: f.b * alpha + b.b * (1 - alpha)
  }
}

const ratio = (fg, bg) => contrastRatio(typeof fg === 'string' ? parseColor(fg) : fg, typeof bg === 'string' ? parseColor(bg) : bg)
const round = (n) => Math.round(n * 100) / 100

function scanTheme(label, vars) {
  const failures = []
  const surfaces = SURFACE_KEYS.map((key) => [key, vars[key]])
  const targets = [
    ['--text-primary', TEXT_CONTRAST_TARGETS.primary],
    ['--text-secondary', TEXT_CONTRAST_TARGETS.secondary],
    ['--text-muted', TEXT_CONTRAST_TARGETS.muted]
  ]
  for (const [token, target] of targets) {
    for (const [surfaceKey, surface] of surfaces) {
      const actual = ratio(vars[token], surface)
      if (actual < target) failures.push(`${label} ${token} on ${surfaceKey} = ${round(actual)} < ${target}`)
    }
  }
  return failures
}

await r.check('TC1', '7 个内置预设：text-primary/secondary/muted 在 base/surface/elevated/overlay 上均达标', async () => {
  const failures = []
  for (const preset of THEME_PRESETS) {
    failures.push(...scanTheme(preset.id, buildThemeVars(preset.base, preset.accent)))
  }
  assertEq(failures.length, 0, failures.join('；') || '全部预设达标')
  return `7 预设 × 4 表面 × 3 级文字全部 ≥ ${TEXT_CONTRAST_TARGETS.muted}:1（主文字 ${TEXT_CONTRAST_TARGETS.primary}、次级 ${TEXT_CONTRAST_TARGETS.secondary}）`
})

await r.check('TC2', '文字层级不塌陷：primary > secondary > muted（elevated 上逐主题成立）', async () => {
  const failures = []
  for (const preset of THEME_PRESETS) {
    const vars = buildThemeVars(preset.base, preset.accent)
    const surface = vars['--bg-elevated']
    const p = ratio(vars['--text-primary'], surface)
    const s = ratio(vars['--text-secondary'], surface)
    const m = ratio(vars['--text-muted'], surface)
    if (!(p > s && s > m)) failures.push(`${preset.id}: ${round(p)}/${round(s)}/${round(m)}`)
  }
  assertEq(failures.length, 0, '层级次序必须 primary > secondary > muted：' + failures.join('；'))
  return '三级文字对比度严格递减，弱化文字仍高于 AA'
})

await r.check('TC3', '实底前景色：accent / 语义色上的文字按亮度自动取黑或白且 ≥4.5', async () => {
  const failures = []
  const semanticKeys = ['success', 'danger', 'warning', 'info']
  for (const preset of THEME_PRESETS) {
    const vars = buildThemeVars(preset.base, preset.accent)
    const pairs = [
      ['--accent', '--text-on-accent'],
      ['--accent-hover', '--text-on-accent']
    ]
    for (const key of semanticKeys) pairs.push([`--${key}`, `--text-on-${key}`])
    for (const [bgKey, fgKey] of pairs) {
      const actual = ratio(vars[fgKey], vars[bgKey])
      if (actual < MIN_TEXT_CONTRAST) failures.push(`${preset.id} ${fgKey} on ${bgKey} = ${round(actual)}`)
    }
  }
  assertEq(failures.length, 0, '实底前景不达标：' + failures.join('；'))

  // 黑白选择逻辑本身：纯白/纯黑 accent 必须选到反色，而不是固定白字
  assertEq(bestContrastOn('#ffffff'), '#000000', '纯白 accent 必须用黑字')
  assertEq(bestContrastOn('#000000'), '#ffffff', '纯黑 accent 必须用白字')
  return '7 预设的 accent/语义实底前景全部 ≥4.5:1；纯白/纯黑 accent 反向取色正确'
})

await r.check('TC4', '语义色文字 on *-muted 底（徽标/语义按钮/提示条）≥4.5', async () => {
  const failures = []
  for (const preset of THEME_PRESETS) {
    const vars = buildThemeVars(preset.base, preset.accent)
    for (const key of ['success', 'danger', 'warning', 'info']) {
      for (const surfaceKey of SURFACE_KEYS) {
        const bg = composite(vars[`--${key}-muted`], vars[surfaceKey])
        const actual = ratio(vars[`--${key}`], bg)
        if (actual < MIN_TEXT_CONTRAST) failures.push(`${preset.id} ${key} on ${surfaceKey}+muted = ${round(actual)}`)
      }
      // 提示条正文用 --text-primary 叠 muted 底，也必须清楚
      const bg = composite(vars[`--${key}-muted`], vars['--bg-elevated'])
      const body = ratio(vars['--text-primary'], bg)
      if (body < MIN_TEXT_CONTRAST) failures.push(`${preset.id} text-primary on ${key}-muted = ${round(body)}`)
    }
  }
  assertEq(failures.length, 0, failures.join('；'))
  return '语义色与提示正文在半透明底上全部 ≥4.5:1（含浅色 light/paper）'
})

await r.check('TC5', '自定义主题：常见深浅底色达标；中灰底色 best-effort 仍 ≥4.5（不允许隐形）', async () => {
  // 严格组：常见深/浅底色，要求三级文字/ accent 前景在四个表面上全部达目标
  const cases = [
    ['纯白底 + 亮橙', '#ffffff', '#f0883e'],
    ['纯黑底 + 近白 accent', '#000000', '#e6edf3'],
    ['米纸底 + 棕 accent', '#fdf6e3', '#c2703d'],
    ['深蓝底 + 亮蓝 accent', '#1e1e2e', '#89b4fa'],
    ['深绿底 + 绿 accent', '#0b1f17', '#4ade80']
  ]
  const failures = []
  for (const [label, base, accent] of cases) {
    const vars = buildThemeVars(base, accent)
    for (const surfaceKey of SURFACE_KEYS) {
      for (const token of ['--text-primary', '--text-secondary', '--text-muted', '--accent-text']) {
        const actual = ratio(vars[token], vars[surfaceKey])
        if (actual < MIN_TEXT_CONTRAST) failures.push(`${label} ${token} on ${surfaceKey} = ${round(actual)}`)
      }
    }
    const onAccent = ratio(vars['--text-on-accent'], vars['--accent'])
    if (onAccent < MIN_TEXT_CONTRAST) failures.push(`${label} text-on-accent = ${round(onAccent)}`)
  }
  // 中灰组：数学上无法同时满足 7/6/4.5（最亮面黑字也只有约 5.3），要求「最差表面仍 ≥4.5」的 best-effort，
  // 不允许出现旧实现那种「只按 overlay 调、在 base 上只剩 1.3」的隐形控件。
  const midGray = [
    ['中灰 50%', '#808080', '#f0883e'],
    ['浅灰 60%', '#999999', '#89b4fa'],
    ['深灰 33%', '#555555', '#4ade80']
  ]
  for (const [label, base, accent] of midGray) {
    const vars = buildThemeVars(base, accent)
    for (const surfaceKey of SURFACE_KEYS) {
      for (const token of ['--text-primary', '--text-secondary', '--text-muted', '--accent-text']) {
        const actual = ratio(vars[token], vars[surfaceKey])
        if (actual < MIN_TEXT_CONTRAST) failures.push(`${label} ${token} on ${surfaceKey} = ${round(actual)}（best-effort 失败）`)
      }
    }
  }
  assertEq(failures.length, 0, failures.join('；'))
  return `自定义 ${cases.length} 组严格达标；${midGray.length} 组中灰底四级文字均 ≥4.5:1（多表面 maximin 兜底）`
})

await r.check('TC6', '首帧静态兜底：style.css :root 与默认 dark 预设逐字一致，且新前景 token 唯一声明', async () => {
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf8')
  /** 取 :root 内某变量的**最后一次**声明：层叠时后者生效，last-match 才能防「重复声明导致假绿」 */
  const pickAll = (name) => [...css.matchAll(new RegExp(`--${name}\\s*:\\s*([^;]+);`, 'g'))].map((m) => m[1].trim())
  const pick = (name) => {
    const values = pickAll(name)
    assert(values.length > 0, `style.css :root 缺少 --${name}`)
    return values[values.length - 1]
  }
  const base = pick('bg-base')
  const surface = pick('bg-surface')
  const elevated = pick('bg-elevated')
  const overlay = pick('bg-overlay')
  const failures = []
  for (const [token, target] of [
    ['text-primary', TEXT_CONTRAST_TARGETS.primary],
    ['text-secondary', TEXT_CONTRAST_TARGETS.secondary],
    ['text-muted', TEXT_CONTRAST_TARGETS.muted]
  ]) {
    const fg = pick(token)
    for (const [name, bg] of [['base', base], ['surface', surface], ['elevated', elevated], ['overlay', overlay]]) {
      const actual = ratio(fg, bg)
      if (actual < target) failures.push(`${token} on ${name} = ${round(actual)}`)
    }
  }
  for (const key of ['success', 'danger', 'warning', 'info']) {
    const actual = ratio(pick(`text-on-${key}`), pick(key))
    if (actual < MIN_TEXT_CONTRAST) failures.push(`text-on-${key} = ${round(actual)}`)
  }
  const accent = pick('accent')
  for (const accentBg of [accent, pick('accent-hover')]) {
    const actual = ratio(pick('text-on-accent'), accentBg)
    if (actual < MIN_TEXT_CONTRAST) failures.push(`text-on-accent on ${accentBg} = ${round(actual)}`)
  }
  assertEq(failures.length, 0, '首帧静态 token 不达标：' + failures.join('；'))

  // 新 token 必须真的写在 :root，不能只靠 themes.ts 运行时补（首帧会闪一下白/黑）；
  // 且每个 token 只能声明一次——重复声明会让「后者生效、测试取到前者」的假绿出现。
  for (const name of ['accent-text', 'text-on-accent', 'text-on-success', 'text-on-danger', 'text-on-warning', 'text-on-info', 'blend-white']) {
    assertEq(pickAll(name).length, 1, `--${name} 在 style.css 中必须恰好声明一次（实际 ${pickAll(name).length}）`)
  }

  // 静态兜底必须与默认 dark 预设的运行时派生值逐字一致，否则首帧会先闪一下旧配色
  const dark = buildThemeVars('#0f1117', '#f0883e')
  for (const token of ['--text-primary', '--text-secondary', '--text-muted']) {
    assertEq(pick(token.slice(2)), dark[token], `style.css 的 ${token} 必须与 dark 预设派生值一致`)
  }
  return '静态 :root 与默认 dark 预设逐字一致；新前景 token 均唯一声明并达标'
})

await r.check('TC7', '全局组件已切到动态前景 token：toast 不再写死白字、导航角标吃 text-on-danger', async () => {
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf8')
  const toastRule = (name) => new RegExp(`\\.toast\\.${name}\\s*\\{[^}]*\\}`, 's').exec(css)?.[0] || ''
  for (const [name, token] of [['success', '--text-on-success'], ['error', '--text-on-danger'], ['warning', '--text-on-warning']]) {
    const rule = toastRule(name)
    assert(rule.includes(`color: var(${token})`), `.toast.${name} 必须用 ${token} 动态前景色（实际：${rule}）`)
    assert(!/color:\s*#fff\b/.test(rule), `.toast.${name} 不得再写死白字`)
  }
  const app = readFileSync(join(repoRoot, 'src', 'App.vue'), 'utf8')
  assert(/\.nav-badge\s*\{[^}]*background:\s*var\(--danger\)[^}]*color:\s*var\(--text-on-danger\)/s.test(app), '侧栏角标必须是 danger 实底 + text-on-danger 前景')
  // danger 实底的前景必须用 on-danger：2026-12 审查发现关闭钮 hover 误用 text-on-accent，
  // 在 light/paper（text-on-accent=黑）下变成黑字压深红 2.27:1。
  assert(/\.close-btn:hover\s*\{[^}]*background:\s*var\(--danger\)[^}]*color:\s*var\(--text-on-danger\)/s.test(app), '标题栏关闭钮 hover 必须是 danger 实底 + text-on-danger 前景')
  assert(toastRule('info').includes('color: var(--text-on-info)'), '.toast.info 必须用 text-on-info 动态前景色')
  return 'toast四态 / 导航角标 / 关闭钮均按实底亮度取可读前景'
})

await r.check('TC9', '用法门禁：`color: var(--accent)` 只允许出现在 token 定义文件（文字必须走 --accent-text）', async () => {
  const offenders = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === 'dist-electron' || name.startsWith('.')) continue
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) { walk(abs); continue }
      if (!/\.(vue|css)$/.test(name)) continue
      const rel = abs.slice(repoRoot.length + 1).replace(/\\/g, '/')
      if (rel === 'src/assets/style.css') continue
      const src = readFileSync(abs, 'utf8')
      // 负向 lookbehind 排除 accent-color / border-color / background-color
      if (/(?<![-a-z])color:\s*var\(--accent\)/.test(src)) offenders.push(rel)
    }
  }
  walk(join(repoRoot, 'src'))
  walk(join(repoRoot, 'plugins'))
  assertEq(offenders.length, 0, '仍有 `color: var(--accent)`（浅色主题下 2.0-2.6:1，应用 --accent-text）：' + offenders.join('; '))
  return '全仓 accent 当文字已统一 accent-text，accent 仅作实底/描边 ✓'
})

await r.check('TC8', '页面宽度口径：.page-container 不做 1200px 居中（与 work/marketing 插件页同样满宽）', async () => {
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf8')
  const rule = /\.page-container\s*\{([^}]*)\}/s.exec(css)?.[1] || ''
  assert(rule, '.page-container 必须存在')
  assert(!/max-width\s*:/.test(rule), '.page-container 不得再设 max-width（窗口最大化时左右留白过多）')
  assert(!/margin\s*:\s*0\s+auto/.test(rule), '.page-container 不得再居中')
  assert(/width:\s*100%/.test(rule), '.page-container 必须吃满可用宽度')
  assert(!/--content-max-w/.test(css), '全局居中上限变量已废弃，不得残留引用')
  return '宿主页与插件页同宽，不再有 1200px 居中留白'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-theme-contrast.json'), result)
if (!ok) process.exit(1)
