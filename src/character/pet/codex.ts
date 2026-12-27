// src/character/pet/codex.ts —— Codex V1/V2 宠物图集帧表与动作映射
//
// 图集固定 8 列、单格 192x208：
//   V1 1536x1872（9 行），V2 1536x2288（11 行；9/10 行是 16 个顺时针朝向）。
// 行与帧时长来自 hatch-pet-v2 `references/animation-rows.md`（awesome-codex-pet@1ccd4ac7，
// 并在 doc/PROGRESS-4.0.md 2026-12-28 条目列出）；上游 guide 的校验器帧数与该表有冲突，
// 播放器按 hatch-pet 表实现：
// 行 0 idle / 1 running-right / 2 running-left / 3 waving / 4 jumping /
// 5 failed / 6 waiting / 7 running / 8 review。V1 只有前 9 行。

export type CodexPetVersion = 1 | 2

export const CODEX_COLUMNS = 8
export const CODEX_CELL_WIDTH = 192
export const CODEX_CELL_HEIGHT = 208
export const CODEX_STANDARD_ROWS = 9

export function codexExpectedDimensions(version: CodexPetVersion): {
  width: number
  height: number
} {
  return version === 2 ? { width: 1536, height: 2288 } : { width: 1536, height: 1872 }
}

export type CodexAnimationName =
  | 'idle'
  | 'runningRight'
  | 'runningLeft'
  | 'waving'
  | 'jumping'
  | 'failed'
  | 'waiting'
  | 'running'
  | 'review'

export interface CodexAnimation {
  name: CodexAnimationName
  row: number
  frames: number
  durations: number[]
  loop: boolean
}

function row(
  name: CodexAnimationName,
  rowIndex: number,
  durations: number[]
): CodexAnimation {
  return { name, row: rowIndex, frames: durations.length, durations, loop: true }
}

/** 9 个标准行的帧时长（V1/V2 共用；V2 另有两行朝向）。 */
export const CODEX_ANIMATIONS: Record<CodexAnimationName, CodexAnimation> = {
  idle: row('idle', 0, [280, 110, 110, 140, 140, 320]),
  runningRight: row('runningRight', 1, [120, 120, 120, 120, 120, 120, 120, 220]),
  runningLeft: row('runningLeft', 2, [120, 120, 120, 120, 120, 120, 120, 220]),
  waving: row('waving', 3, [140, 140, 140, 280]),
  jumping: row('jumping', 4, [140, 140, 140, 140, 280]),
  failed: row('failed', 5, [140, 140, 140, 140, 140, 140, 140, 240]),
  waiting: row('waiting', 6, [150, 150, 150, 150, 150, 260]),
  running: row('running', 7, [120, 120, 120, 120, 120, 220]),
  review: row('review', 8, [150, 150, 150, 150, 150, 280])
}

const ACTION_TO_ANIMATION: Record<string, CodexAnimationName> = {
  idle: 'idle',
  'story-recover': 'idle',
  sleep: 'idle',
  curl: 'idle',
  breathe: 'idle',
  shift: 'idle',
  settle: 'idle',
  wake: 'waiting',
  peek: 'waiting',
  hungry: 'waiting',
  think: 'review',
  review: 'review',
  proud: 'waving',
  happy: 'waving',
  wave: 'waving',
  satisfied: 'waving',
  jump: 'jumping',
  surprise: 'jumping',
  shock: 'jumping',
  land: 'jumping',
  fall: 'jumping',
  drag: 'jumping',
  sad: 'failed',
  sorry: 'failed',
  pout: 'failed',
  protest: 'failed',
  eat: 'running',
  sneak: 'running',
  dance: 'running',
  hum: 'running',
  'meal-break': 'running',
  'token-game': 'running',
  'tail-sway': 'running',
  stretch: 'running',
  right: 'runningRight',
  left: 'runningLeft'
}

export function codexAnimationForAction(
  action: string,
  _version: CodexPetVersion = 2
): CodexAnimation {
  // 普通对象字面量会把 constructor/__proto__ 等原型键暴露成“动作”；只认自有键。
  const mapped = Object.prototype.hasOwnProperty.call(ACTION_TO_ANIMATION, action)
    ? ACTION_TO_ANIMATION[action]
    : 'idle'
  return CODEX_ANIMATIONS[mapped]
}

/** 当前时刻应显示的列（0..frames-1）；按住 60fps 的帧时间表采样。 */
export function codexFrameAt(
  animation: CodexAnimation,
  elapsedMs: number,
  reducedMotion = false
): number {
  if (animation.frames <= 0 || animation.durations.length === 0) return 0
  if (reducedMotion) return 0
  const total = animation.durations.reduce((sum, value) => sum + value, 0)
  if (total <= 0) return 0
  let elapsed = Math.max(0, elapsedMs)
  if (animation.loop) elapsed %= total
  let cursor = 0
  for (let i = 0; i < animation.durations.length; i += 1) {
    cursor += animation.durations[i]
    if (elapsed < cursor) return i
  }
  return animation.durations.length - 1
}

/**
 * 指针方向（0° 朝上，顺时针）→ V2 的 16 个朝向格。
 * V1 没有朝向行，返回 null（调用方回退标准动画）。
 */
export function codexLookCell(
  degrees: number,
  version: CodexPetVersion
): { row: number; col: number; index: number } | null {
  if (version !== 2 || !Number.isFinite(degrees)) return null
  const norm = ((degrees % 360) + 360) % 360
  const index = Math.round(norm / 22.5) % 16
  return { row: 9 + Math.floor(index / 8), col: index % 8, index }
}

/** 屏幕坐标差（x 向右、y 向下）→ 顺时针角度；落在死区内返回 null。 */
export function codexLookDegrees(dx: number, dy: number, deadzone: number): number | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null
  if (Math.hypot(dx, dy) < Math.abs(deadzone)) return null
  const degrees = (Math.atan2(dx, -dy) * 180) / Math.PI
  return (degrees + 360) % 360
}
