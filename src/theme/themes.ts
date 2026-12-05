/**
 * 主题系统：根据主色（背景色 + 强调色）派生出一整套 CSS 变量，
 * 并根据背景明度自动选择可读的字体颜色，避免深色字配深色底等问题。
 *
 * 2026-12 可读性收口（为什么这么改）：
 * - 旧 `--text-muted` 只朝背景混合 32%/35%，实测 7 个预设下对比度仅 2.4~2.9:1，
 *   远低于 WCAG AA 普通文字 4.5:1；插件页大量用它当说明文字，用户反馈「太浅看不清」。
 *   现在 text 三级色统一走「派生候选 + 多表面（base/surface/elevated/overlay）取最差值的对比度兜底」：
 *   7 个预设与常见深/浅自定义底色都不低于目标值；50% 中灰等极端底色数学上无法同时满足 7/6/4.5，
 *   走 best-effort（最差表面仍 ≥4.5），语义色在这种底色下不保证对比度（不推荐中灰底）。
 * - 旧 `--text-on-accent` 在 style.css 里写死 #fff；但预设 accent 都是亮色，
 *   白字对比度 2.5:1 左右，carbon 主题（accent=#e6edf3）几乎不可见。现在按 accent 亮度
 *   在纯黑/纯白里自动选对比度更高的一侧。
 * - 语义色同时承担「文字色」与「浅底/描边」两种角色：深色主题用更亮的一套基础色，
 *   浅色主题用更暗的一套，保证 `语义色文字 on 语义色-muted 底` 也 ≥4.5:1（徽标/按钮/提示）。
 */

/** 语义色键名：基础色 + 三个衍生（hover / 半透明底 / 描边）+ 实底前景色 */
type SemanticKey = 'success' | 'danger' | 'warning' | 'info'
type SemanticThemeKeys =
  | `--${SemanticKey}`
  | `--${SemanticKey}-hover`
  | `--${SemanticKey}-muted`
  | `--${SemanticKey}-border`
  | `--text-on-${SemanticKey}`

export interface ThemeVars {
  '--bg-base': string
  '--bg-surface': string
  '--bg-elevated': string
  '--bg-overlay': string
  '--border': string
  '--border-muted': string
  '--text-primary': string
  '--text-secondary': string
  '--text-muted': string
  '--accent': string
  '--accent-hover': string
  '--accent-muted': string
  /** accent 作为前景（文字/图标/focus 描边）时的颜色：按对比度兜底压暗/提亮，保证 ≥4.5:1 */
  '--accent-text': string
  /** accent 实底上的文字色：按 accent 亮度自动选黑/白（不再写死 #fff） */
  '--text-on-accent': string
  '--shadow': string
  '--shadow-sm': string
  /** 语义色：浅/深主题各一套基础色，与品牌 accent 解耦（红恒为危险、绿恒为成功） */
  '--success': string
  '--success-hover': string
  '--success-muted': string
  '--success-border': string
  '--danger': string
  '--danger-hover': string
  '--danger-muted': string
  '--danger-border': string
  '--warning': string
  '--warning-hover': string
  '--warning-muted': string
  '--warning-border': string
  '--info': string
  '--info-hover': string
  '--info-muted': string
  '--info-border': string
  /** 语义色实底（toast / 实心徽标）上的文字色，同样按对比度自动取黑/白 */
  '--text-on-success': string
  '--text-on-danger': string
  '--text-on-warning': string
  '--text-on-info': string
}

export interface ThemePreset {
  id: string
  name: string
  /** 主背景色 */
  base: string
  /** 强调色 */
  accent: string
}

/** 内置主题预设 */
export const THEME_PRESETS: ThemePreset[] = [
  { id: 'dark', name: '经典深色', base: '#0f1117', accent: '#f0883e' },
  { id: 'midnight', name: '午夜蓝', base: '#0d1b2a', accent: '#4ea8de' },
  { id: 'forest', name: '深林绿', base: '#0e1a14', accent: '#3fb950' },
  { id: 'plum', name: '暗夜紫', base: '#161022', accent: '#bc8cff' },
  { id: 'carbon', name: '纯碳黑', base: '#000000', accent: '#e6edf3' },
  { id: 'light', name: '明亮白', base: '#ffffff', accent: '#f0883e' },
  { id: 'paper', name: '米纸色', base: '#f5f1e8', accent: '#c2703d' }
]

export const DEFAULT_THEME_ID = 'dark'

/**
 * 文字对比度目标（WCAG AA：普通文字 4.5:1）。
 * 主文字要求更高一档，保证标题/正文在浅色纸面等低对比主题下也清晰；
 * 次级与弱化文字都不得低于 AA 4.5（旧规范允许 muted 更淡，但那正是「看不清」的根因）。
 */
export const TEXT_CONTRAST_TARGETS = {
  primary: 7,
  secondary: 6,
  muted: 4.5
} as const

/** 语义色文字/图形的最低对比度（文字 4.5:1；描边/图形 3:1 由 border alpha 单独控制） */
export const MIN_TEXT_CONTRAST = 4.5

/* ── 颜色工具 ─────────────────────────────────────────────── */

function clamp(value: number, min = 0, max = 255): number {
  return Math.min(max, Math.max(min, value))
}

interface Rgb {
  r: number
  g: number
  b: number
}

function hexToRgb(hex: string): Rgb {
  let value = hex.replace('#', '').trim()
  if (value.length === 3) {
    value = value
      .split('')
      .map((c) => c + c)
      .join('')
  }
  const num = parseInt(value, 16)
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255
  }
}

function rgbToHex({ r, g, b }: Rgb): string {
  const toHex = (n: number): string => clamp(Math.round(n)).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/** 相对亮度 (0 暗 - 1 亮)，用于判断浅色/深色主题与对比度 */
function luminance({ r, g, b }: Rgb): number {
  const srgb = [r, g, b].map((v) => {
    const channel = v / 255
    return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2]
}

/** WCAG 2.x 对比度（1~21）。导出给 accept 测试复算，避免测试另抄一份公式。 */
export function contrastRatio(foreground: Rgb | string, background: Rgb | string): number {
  const fg = typeof foreground === 'string' ? hexToRgb(foreground) : foreground
  const bg = typeof background === 'string' ? hexToRgb(background) : background
  const a = luminance(fg)
  const b = luminance(bg)
  const hi = Math.max(a, b)
  const lo = Math.min(a, b)
  return (hi + 0.05) / (lo + 0.05)
}

/** 朝白色（amount>0）或黑色（amount<0）混合，amount 范围 -1~1 */
function mix(rgb: Rgb, amount: number): Rgb {
  const target = amount >= 0 ? 255 : 0
  const ratio = Math.abs(amount)
  return {
    r: rgb.r + (target - rgb.r) * ratio,
    g: rgb.g + (target - rgb.g) * ratio,
    b: rgb.b + (target - rgb.b) * ratio
  }
}

function withAlpha(rgb: Rgb, alpha: number): string {
  return `rgba(${Math.round(rgb.r)}, ${Math.round(rgb.g)}, ${Math.round(rgb.b)}, ${alpha})`
}

const PURE_WHITE: Rgb = { r: 255, g: 255, b: 255 }
const PURE_BLACK: Rgb = { r: 0, g: 0, b: 0 }

/**
 * 在纯黑/纯白里选与背景对比度更高的一侧：用于 accent / 语义色 **实底上的文字**。
 * 为什么不用固定白字：预设 accent 都是亮色，白字只有约 2.5:1；carbon 主题 accent 接近纯白，
 * 白字等于隐形。实底上的文字由这个函数动态决定，任何主题都能读清。
 */
export function bestContrastOn(background: Rgb | string): string {
  const bg = typeof background === 'string' ? hexToRgb(background) : background
  return contrastRatio(PURE_WHITE, bg) >= contrastRatio(PURE_BLACK, bg) ? '#ffffff' : '#000000'
}

/**
 * 对比度兜底（多表面 maximin）：候选前景色要在**所有**常见表面（base/surface/elevated/overlay）
 * 上达到目标；达不到时朝黑/白两端中「最差表面仍更清楚」的一侧走。
 *
 * 为什么不能只对一个表面兜底：中灰自定义底色（如 #808080）下 base 与 overlay 分布在候选色两侧，
 * 只按 overlay 调出来的灰在 base 上可能只有 1.3:1。按四个表面取最小值后，
 * 中灰底会收敛到黑字（最差面约 5.3:1），不会再出现「理论有兜底、实际更浅」。
 */
function minContrast(foreground: Rgb, backgrounds: Rgb[]): number {
  let min = Infinity
  for (const bg of backgrounds) min = Math.min(min, contrastRatio(foreground, bg))
  return min
}

function ensureContrast(foreground: Rgb, backgrounds: Rgb[], target: number): Rgb {
  // 统一先量化到 8bit：输出就是 hex，浮点候选/浮点背景达标但取整后可能掉下阈值
  const fg = hexToRgb(rgbToHex(foreground))
  const bgs = backgrounds.map((bg) => hexToRgb(rgbToHex(bg)))
  if (minContrast(fg, bgs) >= target) return fg
  // 选「最差表面最好」的一端：纯白 or 纯黑
  const useWhite = minContrast(PURE_WHITE, bgs) >= minContrast(PURE_BLACK, bgs)
  const endpoint = useWhite ? PURE_WHITE : PURE_BLACK
  for (let step = 1; step <= 200; step++) {
    const candidate = mix(fg, ((useWhite ? 1 : -1) * step) / 200)
    const rounded = hexToRgb(rgbToHex(candidate))
    if (minContrast(rounded, bgs) >= target) return rounded
  }
  // 目标不可达（如中灰底要求 7:1）：返回两端中综合最优的一侧，绝不返回更差的中间值
  return endpoint
}

/**
 * 语义色基础值：深/浅主题两套。
 * 深色主题取更亮的一套（红 #ff8b85、绿 #56d364…），浅色主题取更暗的一套（#8e1519、#0c4a26…）：
 * 这样「语义色文字 on 语义色-muted 底」（徽标 / 语义按钮 / 提示条）也能到 4.5:1，
 * 而不是只在纯背景上勉强达标。色相不变，只调明度。
 */
const SEMANTIC_BASES: Record<SemanticKey, { dark: string; light: string }> = {
  success: { dark: '#56d364', light: '#0c4a26' },
  danger: { dark: '#ffa39e', light: '#8e1519' },
  warning: { dark: '#e3b341', light: '#6b4200' },
  info: { dark: '#79b8ff', light: '#0a4b8f' }
}

/**
 * 派生一组语义色变量（每组 4 个衍生 + 实底前景色）。
 * muted/border 的 alpha 浅深两套：浅底上同透明度视觉偏淡；深色主题把 muted 从 .15 降到 .10，
 * 避免半透明底把同色系文字的对比度再拉低一档。
 */
function buildSemanticVars(isLight: boolean): Pick<ThemeVars, SemanticThemeKeys> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(SEMANTIC_BASES) as SemanticKey[]) {
    const baseRgb = hexToRgb(isLight ? SEMANTIC_BASES[key].light : SEMANTIC_BASES[key].dark)
    const hoverRgb = mix(baseRgb, isLight ? -0.15 : 0.15)
    out[`--${key}`] = rgbToHex(baseRgb)
    out[`--${key}-hover`] = rgbToHex(hoverRgb)
    out[`--${key}-muted`] = withAlpha(baseRgb, isLight ? 0.12 : 0.1)
    out[`--${key}-border`] = withAlpha(baseRgb, isLight ? 0.35 : 0.4)
    out[`--text-on-${key}`] = bestContrastOn(baseRgb)
  }
  return out as Pick<ThemeVars, SemanticThemeKeys>
}

/**
 * 根据背景色与强调色派生整套主题变量。
 * 关键点：字体颜色依据背景明度自适应（深底用浅字，浅底用深字），且经对比度兜底。
 */
export function buildThemeVars(base: string, accent: string): ThemeVars {
  const baseRgb = hexToRgb(base)
  const accentRgb = hexToRgb(accent)
  const isLight = luminance(baseRgb) > 0.5

  // 表层颜色：深色主题往亮处叠加，浅色主题往暗处叠加
  const step = isLight ? -1 : 1
  const surface = mix(baseRgb, step * 0.05)
  const elevated = mix(baseRgb, step * 0.1)
  const overlay = mix(baseRgb, step * 0.14)
  const border = mix(baseRgb, step * 0.24)
  const borderMuted = mix(baseRgb, step * 0.12)

  // 字体颜色候选：浅色底用近黑字，深色底用近白字；再按文字层级做多表面对比度兜底。
  // 参考背景取 base/surface/elevated/overlay 四个常见表面（取最差值），避免中灰底只按一面兜底失效。
  const surfaces = [baseRgb, surface, elevated, overlay]
  const textPrimary = ensureContrast(isLight ? mix(baseRgb, -0.86) : mix(baseRgb, 0.9), surfaces, TEXT_CONTRAST_TARGETS.primary)
  const textSecondary = ensureContrast(isLight ? mix(baseRgb, -0.55) : mix(baseRgb, 0.55), surfaces, TEXT_CONTRAST_TARGETS.secondary)
  const textMuted = ensureContrast(isLight ? mix(baseRgb, -0.35) : mix(baseRgb, 0.32), surfaces, TEXT_CONTRAST_TARGETS.muted)

  // accent 作为前景（链接/导航激活/描边）时也要够读；作为实底时前景由 bestContrastOn 决定。
  const accentText = ensureContrast(accentRgb, surfaces, MIN_TEXT_CONTRAST)
  // hover 面同样要保证「accent 实底上的文字」可读：浅色主题 accent 变暗后黑字可能掉到 4.5 以下，
  // 这里按当前前景色反向校正 hover（宁可 hover 更亮/更暗，也不让按钮文字在悬停时变糊）。
  const onAccentRgb = hexToRgb(bestContrastOn(accentRgb))
  const accentHover = ensureContrast(mix(accentRgb, isLight ? -0.15 : 0.18), [onAccentRgb], MIN_TEXT_CONTRAST)

  const shadowStrength = isLight ? 0.12 : 0.4
  const shadowStrengthSm = isLight ? 0.08 : 0.25

  return {
    '--bg-base': rgbToHex(baseRgb),
    '--bg-surface': rgbToHex(surface),
    '--bg-elevated': rgbToHex(elevated),
    '--bg-overlay': rgbToHex(overlay),
    '--border': rgbToHex(border),
    '--border-muted': rgbToHex(borderMuted),
    '--text-primary': rgbToHex(textPrimary),
    '--text-secondary': rgbToHex(textSecondary),
    '--text-muted': rgbToHex(textMuted),
    '--accent': rgbToHex(accentRgb),
    '--accent-hover': rgbToHex(accentHover),
    '--accent-muted': withAlpha(accentRgb, 0.15),
    '--accent-text': rgbToHex(accentText),
    '--text-on-accent': bestContrastOn(accentRgb),
    '--shadow': `0 4px 24px rgba(0,0,0,${shadowStrength})`,
    '--shadow-sm': `0 2px 8px rgba(0,0,0,${shadowStrengthSm})`,
    ...buildSemanticVars(isLight)
  }
}

export interface ResolvedTheme {
  id: string
  base: string
  accent: string
  vars: ThemeVars
}

/**
 * 解析主题配置：支持内置预设 id，或 base/accent 自定义颜色。
 */
export function resolveTheme(input?: {
  themeId?: string
  themeBase?: string
  themeAccent?: string
}): ResolvedTheme {
  const themeId = input?.themeId || DEFAULT_THEME_ID

  if (themeId === 'custom' && input?.themeBase && input?.themeAccent) {
    return {
      id: 'custom',
      base: input.themeBase,
      accent: input.themeAccent,
      vars: buildThemeVars(input.themeBase, input.themeAccent)
    }
  }

  const preset =
    THEME_PRESETS.find((t) => t.id === themeId) ??
    THEME_PRESETS.find((t) => t.id === DEFAULT_THEME_ID)!

  return {
    id: preset.id,
    base: preset.base,
    accent: preset.accent,
    vars: buildThemeVars(preset.base, preset.accent)
  }
}
