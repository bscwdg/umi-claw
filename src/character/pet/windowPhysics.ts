// src/character/pet/windowPhysics.ts —— 桌宠窗口拖拽/落下回弹/自动散步的纯物理
//
// 坐标全部是 Electron 的 DIP 屏幕坐标，速度按 px/s；调用方只在动画帧里 step，
// 实际窗口移动由 preload 的 window.move 完成。纯函数没有定时器/rAF，验收可以直接
// 用固定 dt 验证重力、回弹、落地与屏幕边界。

export interface PetWindowRect {
  x: number
  y: number
  width: number
  height: number
}

export type PetWindowMotionMode = 'idle' | 'drag' | 'fall' | 'walk'

export interface PetWindowMotionState {
  x: number
  y: number
  vx: number
  vy: number
  mode: PetWindowMotionMode
  direction: -1 | 0 | 1
  onGround: boolean
  walkRemainingMs: number
}

export interface PetWindowMotionEvents {
  bounced: boolean
  landed: boolean
  hitEdge: boolean
  hitTop: boolean
  walkEnded: boolean
}

export const PET_WINDOW_GRAVITY = 2600
export const PET_WINDOW_BOUNCE = 0.36
export const PET_WINDOW_MIN_BOUNCE_SPEED = 180
export const PET_WINDOW_MAX_SPEED = 3200
export const PET_WINDOW_WALK_SPEED = 72
export const PET_WINDOW_WALK_MIN_MS = 2600
export const PET_WINDOW_WALK_MAX_MS = 5200
export const PET_WINDOW_AUTO_WALK_MIN_MS = 60_000
export const PET_WINDOW_AUTO_WALK_MAX_MS = 110_000
/** 物理动作的仲裁优先级：高于日常/情绪(≤70)，低于摸/喂/拖动等用户互动(80/100)。 */
export const PET_WINDOW_MOTION_PRIORITY = 75
const PET_WINDOW_EDGE_ROOM = 24

export function createPetWindowMotion(rect: PetWindowRect): PetWindowMotionState {
  return {
    x: rect.x,
    y: rect.y,
    vx: 0,
    vy: 0,
    mode: 'idle',
    direction: 0,
    onGround: true,
    walkRemainingMs: 0
  }
}

export function petWindowGroundY(workArea: PetWindowRect, windowHeight: number): number {
  // 工作区比窗口还矮时只能贴顶，不能算出工作区上方的“地面”再把窗口甩出去。
  return workArea.y + Math.max(0, workArea.height - windowHeight)
}

export function clampPetWindowX(
  x: number,
  workArea: PetWindowRect,
  windowWidth: number
): number {
  const max = workArea.x + Math.max(0, workArea.width - windowWidth)
  return Math.min(Math.max(x, workArea.x), max)
}

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(PET_WINDOW_MAX_SPEED, Math.max(-PET_WINDOW_MAX_SPEED, value))
}

/** 开始下落：保留松手速度，水平方向撞到屏幕边后停住，垂直方向受重力。 */
export function beginPetWindowFall(
  state: PetWindowMotionState,
  vx: number,
  vy: number
): PetWindowMotionState {
  return {
    ...state,
    mode: 'fall',
    vx: clampSpeed(vx),
    vy: clampSpeed(vy),
    direction: 0,
    onGround: false,
    walkRemainingMs: 0
  }
}

/** 开始一段有固定时长的自主散步；必须在落地后由组件调用。 */
export function beginPetWindowWalk(
  state: PetWindowMotionState,
  direction: -1 | 1,
  durationMs: number,
  workArea: PetWindowRect,
  windowWidth: number,
  windowHeight: number
): PetWindowMotionState {
  return {
    ...state,
    x: clampPetWindowX(state.x, workArea, windowWidth),
    y: petWindowGroundY(workArea, windowHeight),
    vx: 0,
    vy: 0,
    mode: 'walk',
    direction,
    onGround: true,
    walkRemainingMs: Math.max(1, Math.round(durationMs))
  }
}

function emptyEvents(): PetWindowMotionEvents {
  return {
    bounced: false,
    landed: false,
    hitEdge: false,
    hitTop: false,
    walkEnded: false
  }
}

/**
 * 推进一帧；dtMs 上限 50ms，避免窗口卡顿后一帧飞出屏幕。
 * 返回新状态和一次性事件；调用方负责在 bounced/landed 时切换动作。
 */
export function stepPetWindowMotion(
  state: PetWindowMotionState,
  dtMs: number,
  workArea: PetWindowRect,
  windowWidth: number,
  windowHeight: number
): { state: PetWindowMotionState; events: PetWindowMotionEvents } {
  const events = emptyEvents()
  if (state.mode !== 'fall' && state.mode !== 'walk') {
    return { state, events }
  }
  const clippedMs = Math.max(0, Math.min(50, Number.isFinite(dtMs) ? dtMs : 0))
  const dt = clippedMs / 1000
  if (dt === 0) return { state, events }

  if (state.mode === 'walk') {
    const ground = petWindowGroundY(workArea, windowHeight)
    let x = state.x + state.direction * PET_WINDOW_WALK_SPEED * dt
    const maxX = workArea.x + Math.max(0, workArea.width - windowWidth)
    let hitEdge = false
    if (x <= workArea.x) {
      x = workArea.x
      hitEdge = true
    } else if (x >= maxX) {
      x = maxX
      hitEdge = true
    }
    const remaining = state.walkRemainingMs - clippedMs
    const ended = hitEdge || remaining <= 0
    if (hitEdge) events.hitEdge = true
    if (ended) events.walkEnded = true
    return {
      state: {
        ...state,
        x,
        y: ground,
        vx: 0,
        vy: 0,
        mode: ended ? 'idle' : 'walk',
        direction: ended ? 0 : state.direction,
        onGround: true,
        walkRemainingMs: ended ? 0 : Math.max(0, remaining)
      },
      events
    }
  }

  let { x, y, vx, vy } = state
  vy = Math.min(PET_WINDOW_MAX_SPEED, vy + PET_WINDOW_GRAVITY * dt)
  x += vx * dt
  y += vy * dt

  const maxX = workArea.x + Math.max(0, workArea.width - windowWidth)
  if (x < workArea.x) {
    x = workArea.x
    if (vx < 0) vx = 0
    events.hitEdge = true
  } else if (x > maxX) {
    x = maxX
    if (vx > 0) vx = 0
    events.hitEdge = true
  }

  if (y < workArea.y) {
    y = workArea.y
    if (vy < 0) {
      vy = -vy * 0.25
      events.hitTop = true
      events.bounced = true
    }
  }

  const ground = petWindowGroundY(workArea, windowHeight)
  let mode: PetWindowMotionMode = 'fall'
  let onGround = false
  if (y >= ground) {
    y = ground
    if (vy < 0) {
      // 从地面下方往上甩：夹到地面后保留向上速度，下一帧继续升空；
      // 否则会被当成“落到地面”，松手速度被清零。
      onGround = false
    } else if (vy > PET_WINDOW_MIN_BOUNCE_SPEED) {
      vy = -vy * PET_WINDOW_BOUNCE
      vx *= 0.65
      events.bounced = true
    } else {
      vy = 0
      vx = 0
      mode = 'idle'
      onGround = true
      events.landed = true
    }
  }
  return {
    state: {
      ...state,
      x,
      y,
      vx,
      vy,
      mode,
      direction: 0,
      onGround,
      walkRemainingMs: 0
    },
    events
  }
}

/** 从当前位置选一个还有空间的方向；两边都太窄时返回 0（跳过本次散步）。 */
export function choosePetWalkDirection(
  x: number,
  workArea: PetWindowRect,
  windowWidth: number,
  random: () => number = Math.random
): -1 | 0 | 1 {
  const leftRoom = x - workArea.x
  const rightRoom = workArea.x + Math.max(0, workArea.width - windowWidth) - x
  const canLeft = leftRoom >= PET_WINDOW_EDGE_ROOM
  const canRight = rightRoom >= PET_WINDOW_EDGE_ROOM
  if (!canLeft && !canRight) return 0
  if (!canLeft) return 1
  if (!canRight) return -1
  return random() < 0.5 ? -1 : 1
}

export function randomPetWalkDuration(random: () => number = Math.random): number {
  return Math.round(
    PET_WINDOW_WALK_MIN_MS +
      random() * (PET_WINDOW_WALK_MAX_MS - PET_WINDOW_WALK_MIN_MS)
  )
}

export function randomPetAutoWalkDelay(random: () => number = Math.random): number {
  return Math.round(
    PET_WINDOW_AUTO_WALK_MIN_MS +
      random() * (PET_WINDOW_AUTO_WALK_MAX_MS - PET_WINDOW_AUTO_WALK_MIN_MS)
  )
}
