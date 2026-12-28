<template>
  <div class="pet-root" :class="{ clickThrough }">
    <div
      class="pet-drag"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @lostpointercapture="onPointerCancel"
    >
      <CodexPetCanvas
        v-if="activePack && !codexFailed"
        v-show="!slotImage"
        :key="`${activePack.id}:${activePack.importedAt}`"
        ref="codexCanvasRef"
        :pack="activePack"
        :active="!slotImage"
        @bubble="onPetBubble"
        @ready="codexReady = true"
        @failed="onCodexFailed"
      />
      <PetCanvas
        v-if="builtinEverNeeded && !canvasFailed && !hasUsablePack"
        v-show="builtinVisible"
        ref="petCanvasRef"
        :active="builtinVisible"
        @bubble="onPetBubble"
        @ready="canvasReady = true"
        @failed="onCanvasFailed"
      />
      <img
        v-if="slotImage"
        class="fish-wrap custom-pet"
        :src="slotImage"
        alt="大肥鱼"
        draggable="false"
      />
      <img
        v-else-if="legacyVisible"
        class="fish-wrap custom-pet pet-legacy"
        :src="legacyImage"
        alt="大肥鱼"
        draggable="false"
      />
      <img
        v-if="packPlaceholder"
        class="fish-wrap custom-pet pet-fallback"
        :src="legacyImage || PET_PORTRAIT_URL"
        alt="大肥鱼"
        draggable="false"
      />
      <img
        v-else-if="builtinPlaceholder"
        class="fish-wrap custom-pet pet-fallback"
        :src="PET_PORTRAIT_URL"
        alt="大肥鱼"
        draggable="false"
      />
      <transition name="bubble">
        <div v-if="bubble" class="bubble no-drag" @click="dismissBubble">{{ bubble }}</div>
      </transition>
      <div class="pet-actions no-drag">
        <button class="mini" title="摸摸头" @click.stop="onPat">摸</button>
        <button class="mini" title="投喂" @click.stop="onFeed">喂</button>
        <button class="mini" title="收起" @click.stop="onHide">收</button>
      </div>
      <div v-if="clickThrough" class="through-hint">穿透中 · Ctrl+Alt+F 恢复</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PetCanvas from './art/PetCanvas.vue'
import CodexPetCanvas from './art/CodexPetCanvas.vue'
import { PET_PORTRAIT_URL } from './pet/assets'
import {
  beginPetWindowFall,
  beginPetWindowWalk,
  choosePetWalkDirection,
  createPetWindowMotion,
  PET_WINDOW_MOTION_PRIORITY,
  petWindowGroundY,
  randomPetAutoWalkDelay,
  randomPetWalkDuration,
  stepPetWindowMotion,
  type PetWindowMotionState,
  type PetWindowRect
} from './pet/windowPhysics'

type FishVisualState = 'idle' | 'happy' | 'sleepy' | 'sulk' | 'eat' | 'caught'
type AppearanceSlot = { kind: 'state'; state: FishVisualState } | { kind: 'emotion'; emotion: string }
type AppearancePackView = {
  states: Record<FishVisualState, { name: string; bytes: number } | null>
  emotions: Array<{ emotion: string; name: string; bytes: number }>
}
type CharacterEvent = {
  type?: string
  payload?: { text?: string; kind?: string; source?: string } | null
}
type PetCanvasApi = {
  interact(kind: string): boolean
  play(action: string, message?: string, duration?: number, priority?: number): boolean
}
type ActivePetPackView = {
  id: string
  displayName: string
  description?: string
  spriteVersionNumber: 1 | 2
  bytes: number
  importedAt: number
  dataUrl: string
}
type PetWindowMetricsView = {
  bounds: PetWindowRect
  workArea: PetWindowRect
}
interface PetWindowControlApi {
  metrics?: () => Promise<PetWindowMetricsView | null>
  move?: (x: number, y: number) => Promise<unknown> | undefined
}
interface PetWindowDragState {
  pointerId: number
  grabClientX: number
  grabClientY: number
  targetX: number
  targetY: number
  samples: Array<{ x: number; y: number; t: number }>
  released: boolean
}

/** 当前心情/聊天情绪 → 上游动作名。这里只做展示层映射，不改变角色数值。 */
const STATE_ACTION: Record<FishVisualState, string> = {
  idle: '',
  happy: 'happy',
  sleepy: 'sleep',
  sulk: 'sad',
  eat: 'eat',
  caught: 'surprise'
}
const STATE_ACTION_DURATION: Record<string, number> = {
  happy: 4200,
  sleep: 8200,
  sad: 5200,
  eat: 4800,
  surprise: 3600
}

const state = ref({ mood: '', familiarity: 0, intimacy: 0 })
const clickThrough = ref(false)
const bubble = ref('')
const emotionState = ref<FishVisualState | ''>('')
const emotionKey = ref('')
let bubbleTimer: ReturnType<typeof setTimeout> | null = null
let emotionTimer: ReturnType<typeof setTimeout> | null = null
let offEvent: (() => void) | null = null
let offEmotion: (() => void) | null = null

/** 情绪/六态槽位图；旧版整体图是 legacyImage，Codex 宠物包是 activePack */
const slotImage = ref('')
const legacyImage = ref('')
const activePack = ref<ActivePetPackView | null>(null)
const packView = ref<AppearancePackView | null>(null)
const appearanceLoaded = ref(false)
const slotPreviews = new Map<string, string>()
const SLOT_PREVIEW_MAX_ENTRIES = 6
const SLOT_PREVIEW_MAX_CHARS = 24 * 1024 * 1024
let slotPreviewChars = 0
let appearanceGeneration = 0
let appearanceSyncToken = 0

/** 槽位预览是 data URL；限制缓存，别让 6 态 + 12 情绪把主进程内存叠到上百 MB。 */
function rememberSlotPreview(key: string, preview: string): void {
  const previous = slotPreviews.get(key)
  if (previous !== undefined) {
    slotPreviewChars -= previous.length
    slotPreviews.delete(key)
  }
  slotPreviews.set(key, preview)
  slotPreviewChars += preview.length
  while (
    slotPreviews.size > SLOT_PREVIEW_MAX_ENTRIES ||
    slotPreviewChars > SLOT_PREVIEW_MAX_CHARS
  ) {
    const oldest = slotPreviews.keys().next().value
    if (oldest === undefined) break
    slotPreviewChars -= slotPreviews.get(oldest)?.length ?? 0
    slotPreviews.delete(oldest)
  }
}

const canvasFailed = ref(false)
const canvasReady = ref(false)
const codexFailed = ref(false)
const codexReady = ref(false)
const builtinEverNeeded = ref(false)
const petCanvasRef = ref<PetCanvasApi | null>(null)
const codexCanvasRef = ref<PetCanvasApi | null>(null)

// 视觉优先级：情绪/六态槽位 > 当前 Codex 宠物包 > 旧版整体图 > 内置动画。
const hasUsablePack = computed(() => Boolean(activePack.value) && !codexFailed.value)
const legacyVisible = computed(
  () => !slotImage.value && !hasUsablePack.value && Boolean(legacyImage.value)
)
const builtinVisible = computed(
  () => !slotImage.value && !hasUsablePack.value && !legacyImage.value
)
const packPlaceholder = computed(
  () => !slotImage.value && hasUsablePack.value && !codexReady.value
)
const builtinPlaceholder = computed(
  () => builtinVisible.value && (!canvasReady.value || canvasFailed.value)
)

/** 当前真正在显示的动画播放器：槽位图/旧版图覆盖时不向底层播放动作。 */
function activePlayer(): PetCanvasApi | null {
  if (slotImage.value || legacyVisible.value) return null
  if (hasUsablePack.value) return codexCanvasRef.value
  return petCanvasRef.value
}

// 宠物包生效时内置 PetCanvas 会被 v-if 卸载；重挂时要重新显示静态占位，不能让 canvasReady 沿用旧值。
watch(hasUsablePack, (packActive) => {
  if (packActive) canvasReady.value = false
})

const PET_MOVE_INTERVAL_MS = 30
const PET_DRAG_SAMPLE_MS = 120
let petWindowMotion: PetWindowMotionState = createPetWindowMotion({
  x: 0,
  y: 0,
  width: 280,
  height: 330
})
let petWindowWidth = 280
let petWindowHeight = 330
let petWorkArea: PetWindowRect | null = null
let petDrag: PetWindowDragState | null = null
let petAutoWalkTimer: ReturnType<typeof setTimeout> | null = null
let petMotionRaf = 0
let petInteractionEpoch = 0
let petMotionLastTs = 0
let petDisposed = false
let petLastMoveSent = { x: Number.NaN, y: Number.NaN, at: -Infinity }

const visualState = computed<FishVisualState>(() => {
  if (emotionState.value) return emotionState.value
  const mood = state.value.mood || ''
  if (/饭|吃|饱|投喂/.test(mood)) return 'eat'
  if (/头|开心|喜欢|得意/.test(mood)) return 'happy'
  if (/困|睡|疲惫/.test(mood)) return 'sleepy'
  if (/难|委屈|生气|拒绝/.test(mood)) return 'sulk'
  if (/惊|抓|搞怪/.test(mood)) return 'caught'
  return 'idle'
})

const QUIPS = {
  pat: ['别摸头…会长不高的。', '（甩了甩尾巴）', '哼，勉强让你摸一下。', '本鱼的头只能摸三下。'],
  feed: ['……再来一碗。', '白饭！本鱼的白饭！', '这顿算你懂事。'],
  idle: ['本鱼在摸鱼。', '有事说事，没事陪我发呆。', '（探出头）']
}

function slotKey(slot: AppearanceSlot): string {
  return slot.kind === 'state' ? `state:${slot.state}` : `emotion:${slot.emotion}`
}

function requestPetFrame(callback: (now: number) => void): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback)
  return setTimeout(() => callback(performance.now()), 16) as unknown as number
}

function cancelPetFrame(id: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
  else clearTimeout(id)
}

function stopPetMotionLoop(): void {
  if (petMotionRaf) cancelPetFrame(petMotionRaf)
  petMotionRaf = 0
  petMotionLastTs = 0
}

function startPetMotionLoop(): void {
  if (petMotionRaf || petDisposed || document.hidden) return
  petMotionLastTs = 0
  petMotionRaf = requestPetFrame(petMotionTick)
}

function clearPetAutoWalkTimer(): void {
  if (petAutoWalkTimer) clearTimeout(petAutoWalkTimer)
  petAutoWalkTimer = null
}

/**
 * 桌宠专用 preload 的窗口控制面。主窗 preload 不再暴露窗口物理，这里用局部交叉类型
 * 让渲染端仍能类型安全地访问 pet preload 注入的 window.metrics/move。
 */
function petWindowControl(): PetWindowControlApi | undefined {
  const pet = window.api.character.pet as typeof window.api.character.pet & {
    window?: PetWindowControlApi
  }
  return pet.window
}

function schedulePetAutoWalk(delay = randomPetAutoWalkDelay()): void {
  if (petDisposed) return
  clearPetAutoWalkTimer()
  petAutoWalkTimer = setTimeout(() => {
    petAutoWalkTimer = null
    void maybeStartPetAutoWalk()
  }, delay)
}

async function readPetWindowMetrics(): Promise<PetWindowMetricsView | null> {
  try {
    const metrics = await petWindowControl()?.metrics?.()
    if (metrics?.bounds && metrics?.workArea) return metrics
  } catch {
    /* preload/主进程不可用时退回浏览器坐标系，至少主屏不阻塞 */
  }
  const currentScreen = window.screen as Screen & { availLeft?: number; availTop?: number }
  if (!currentScreen) return null
  const width = window.innerWidth || 280
  const height = window.innerHeight || 330
  const availWidth = currentScreen.availWidth || currentScreen.width
  const availHeight = currentScreen.availHeight || currentScreen.height
  if (!Number.isFinite(width) || !Number.isFinite(height) || !availWidth || !availHeight) {
    return null
  }
  const workArea: PetWindowRect = {
    x: typeof currentScreen.availLeft === 'number' ? currentScreen.availLeft : 0,
    y: typeof currentScreen.availTop === 'number' ? currentScreen.availTop : 0,
    width: availWidth,
    height: availHeight
  }
  return {
    bounds: {
      x: Number.isFinite(window.screenX) ? window.screenX : workArea.x,
      y: Number.isFinite(window.screenY) ? window.screenY : workArea.y,
      width,
      height
    },
    workArea
  }
}

function sendPetWindowMove(x: number, y: number): void {
  const api = petWindowControl()
  if (!api?.move) return
  try {
    const result = api.move(Math.round(x), Math.round(y))
    if (result && typeof result.catch === 'function') {
      void result.catch(() => undefined)
    }
  } catch {
    /* 窗口已销毁/主进程退出时忽略，避免拖拽期间未处理异常 */
  }
}

async function movePetWindowNow(x: number, y: number): Promise<void> {
  const api = petWindowControl()
  if (!api?.move) return
  try {
    await api.move(Math.round(x), Math.round(y))
  } catch {
    /* 窗口已销毁/主进程退出时忽略 */
  }
}

function applyPetWindowMove(now: number, x: number, y: number, force = false): void {
  const rx = Math.round(x)
  const ry = Math.round(y)
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) return
  if (rx === petLastMoveSent.x && ry === petLastMoveSent.y) return
  if (
    !force &&
    Number.isFinite(petLastMoveSent.at) &&
    now - petLastMoveSent.at < PET_MOVE_INTERVAL_MS
  ) {
    return
  }
  petLastMoveSent = { x: rx, y: ry, at: now }
  sendPetWindowMove(rx, ry)
}

function petMotionTick(now: number): void {
  petMotionRaf = 0
  if (petDisposed) return
  const dt = petMotionLastTs ? now - petMotionLastTs : 16
  petMotionLastTs = now

  if (petWindowMotion.mode === 'drag') {
    if (petDrag) {
      applyPetWindowMove(now, petDrag.targetX, petDrag.targetY)
      petMotionRaf = requestPetFrame(petMotionTick)
    } else {
      petMotionLastTs = 0
    }
    return
  }

  if (petWindowMotion.mode === 'fall' || petWindowMotion.mode === 'walk') {
    if (!petWorkArea) {
      petMotionLastTs = 0
      return
    }
    const direction = petWindowMotion.direction
    const result = stepPetWindowMotion(
      petWindowMotion,
      dt,
      petWorkArea,
      petWindowWidth,
      petWindowHeight
    )
    petWindowMotion = result.state
    const ended = petWindowMotion.mode === 'idle'
    applyPetWindowMove(now, petWindowMotion.x, petWindowMotion.y, ended)
    if (result.events.landed) {
      activePlayer()?.play('land', '', 1000, PET_WINDOW_MOTION_PRIORITY)
      schedulePetAutoWalk()
    } else if (result.events.walkEnded) {
      activePlayer()?.play(
        direction < 0 ? 'stop-left' : 'stop-right',
        '',
        420,
        PET_WINDOW_MOTION_PRIORITY
      )
      schedulePetAutoWalk()
    }
    if (ended) petMotionLastTs = 0
    else petMotionRaf = requestPetFrame(petMotionTick)
    return
  }

  petMotionLastTs = 0
}

function rememberPetWindowMetrics(metrics: PetWindowMetricsView): void {
  petWindowWidth = metrics.bounds.width
  petWindowHeight = metrics.bounds.height
  petWorkArea = metrics.workArea
}

/**
 * 初始 24px 底部留白、旧存档、工作区变化或设置改尺寸都会让窗口不在地面。
 * 自动散步只在贴地时启动，所以空闲时先主动落到地面；落地事件会重排散步计时。
 */
async function settlePetWindowToGround(): Promise<boolean> {
  if (petDisposed || document.hidden || petWindowMotion.mode !== 'idle') return false
  const epoch = petInteractionEpoch
  const metrics = await readPetWindowMetrics()
  if (
    petDisposed ||
    document.hidden ||
    petWindowMotion.mode !== 'idle' ||
    epoch !== petInteractionEpoch
  ) {
    return false
  }
  if (!metrics) return false
  rememberPetWindowMetrics(metrics)
  const ground = petWindowGroundY(metrics.workArea, metrics.bounds.height)
  if (Math.abs(metrics.bounds.y - ground) <= 2) return false
  clearPetAutoWalkTimer()
  petWindowMotion = beginPetWindowFall(
    { ...petWindowMotion, x: metrics.bounds.x, y: metrics.bounds.y },
    0,
    0
  )
  activePlayer()?.play('fall', '', 60_000, PET_WINDOW_MOTION_PRIORITY)
  startPetMotionLoop()
  return true
}

/**
 * 设置事件后校正窗口物理几何：尺寸/工作区变了而窗口在走或下落时，旧缓存会让它
 * 按旧地面继续。先停住动作，再从当前坐标重新落地；空闲时只做贴地校正。
 */
async function reconcilePetWindowGeometry(): Promise<void> {
  if (petDisposed || document.hidden || petWindowMotion.mode === 'drag') return
  const metrics = await readPetWindowMetrics()
  if (petDisposed || document.hidden || String(petWindowMotion.mode) === 'drag') return
  if (!metrics) return
  const changed =
    metrics.bounds.width !== petWindowWidth ||
    metrics.bounds.height !== petWindowHeight ||
    !petWorkArea ||
    metrics.workArea.x !== petWorkArea.x ||
    metrics.workArea.y !== petWorkArea.y ||
    metrics.workArea.width !== petWorkArea.width ||
    metrics.workArea.height !== petWorkArea.height
  if (petWindowMotion.mode === 'walk' || petWindowMotion.mode === 'fall') {
    if (!changed) return
    stopPetMotionLoop()
    clearPetAutoWalkTimer()
    petWindowMotion = createPetWindowMotion({
      x: metrics.bounds.x,
      y: metrics.bounds.y,
      width: metrics.bounds.width,
      height: metrics.bounds.height
    })
    rememberPetWindowMetrics(metrics)
    activePlayer()?.play('idle', '', 0, PET_WINDOW_MOTION_PRIORITY)
    if (!(await settlePetWindowToGround()) && !petAutoWalkTimer) schedulePetAutoWalk()
    return
  }
  if (petWindowMotion.mode === 'idle') {
    rememberPetWindowMetrics(metrics)
    const settling = await settlePetWindowToGround()
    if (!settling && !petAutoWalkTimer) schedulePetAutoWalk()
  }
}

async function maybeStartPetAutoWalk(): Promise<void> {
  if (petDisposed || document.hidden || petWindowMotion.mode !== 'idle') return
  const player = activePlayer()
  const epoch = petInteractionEpoch
  const metrics = await readPetWindowMetrics()
  if (
    petDisposed ||
    document.hidden ||
    petWindowMotion.mode !== 'idle' ||
    epoch !== petInteractionEpoch
  ) {
    return
  }
  if (!metrics) {
    schedulePetAutoWalk()
    return
  }
  rememberPetWindowMetrics(metrics)
  const ground = petWindowGroundY(metrics.workArea, metrics.bounds.height)
  if (Math.abs(metrics.bounds.y - ground) > 2) {
    // 没有收到设置/可见性事件的静默工作区变化：先落地，落地 tick 会重排下次散步。
    clearPetAutoWalkTimer()
    petWindowMotion = beginPetWindowFall(
      { ...petWindowMotion, x: metrics.bounds.x, y: metrics.bounds.y },
      0,
      0
    )
    activePlayer()?.play('fall', '', 60_000, PET_WINDOW_MOTION_PRIORITY)
    startPetMotionLoop()
    return
  }
  const direction = choosePetWalkDirection(
    metrics.bounds.x,
    metrics.workArea,
    metrics.bounds.width
  )
  if (direction === 0) {
    schedulePetAutoWalk()
    return
  }
  const duration = randomPetWalkDuration()
  if (
    player &&
    !player.play(direction < 0 ? 'left' : 'right', '', duration, PET_WINDOW_MOTION_PRIORITY)
  ) {
    schedulePetAutoWalk()
    return
  }
  petWindowMotion = beginPetWindowWalk(
    { ...petWindowMotion, x: metrics.bounds.x, y: metrics.bounds.y },
    direction,
    duration,
    metrics.workArea,
    metrics.bounds.width,
    metrics.bounds.height
  )
  startPetMotionLoop()
}

function preparePetForInteraction(): void {
  petInteractionEpoch += 1
  clearPetAutoWalkTimer()
  if (petWindowMotion.mode === 'walk') {
    const direction = petWindowMotion.direction
    petWindowMotion = {
      ...petWindowMotion,
      mode: 'idle',
      direction: 0,
      walkRemainingMs: 0
    }
    stopPetMotionLoop()
    activePlayer()?.play(
      direction < 0 ? 'stop-left' : 'stop-right',
      '',
      420,
      PET_WINDOW_MOTION_PRIORITY
    )
  } else if (petWindowMotion.mode === 'idle') {
    activePlayer()?.play('idle', '', 0, PET_WINDOW_MOTION_PRIORITY)
  }
  if (petWindowMotion.mode === 'idle') schedulePetAutoWalk()
}

function onPetWindowVisibility(): void {
  if (document.hidden) {
    clearPetAutoWalkTimer()
    return
  }
  if (petWindowMotion.mode === 'drag') {
    startPetMotionLoop()
    return
  }
  if (petWindowMotion.mode === 'walk' || petWindowMotion.mode === 'fall') {
    void reconcilePetWindowGeometry().then(() => {
      if (petWindowMotion.mode === 'walk' || petWindowMotion.mode === 'fall') {
        startPetMotionLoop()
      }
    })
    return
  }
  if (petWindowMotion.mode === 'idle') {
    void settlePetWindowToGround().then((settling) => {
      if (!settling && !petAutoWalkTimer) schedulePetAutoWalk()
    })
  }
}

function samplePetDrag(drag: PetWindowDragState, event: PointerEvent): void {
  drag.samples.push({ x: event.screenX, y: event.screenY, t: event.timeStamp })
  const cutoff = event.timeStamp - PET_DRAG_SAMPLE_MS
  while (drag.samples.length > 1 && drag.samples[0].t < cutoff) drag.samples.shift()
}

function petDragVelocity(
  drag: PetWindowDragState,
  now: number
): { vx: number; vy: number } {
  const recent = drag.samples.filter((sample) => now - sample.t <= PET_DRAG_SAMPLE_MS)
  if (recent.length < 2) return { vx: 0, vy: 0 }
  const first = recent[0]
  const last = recent[recent.length - 1]
  const elapsed = last.t - first.t
  if (elapsed <= 0) return { vx: 0, vy: 0 }
  return {
    vx: ((last.x - first.x) / elapsed) * 1000,
    vy: ((last.y - first.y) / elapsed) * 1000
  }
}

async function finishPetDrag(drag: PetWindowDragState, vx: number, vy: number): Promise<void> {
  if (petDisposed || petDrag !== drag) return
  // 最后一次 pointermove 可能被 30ms 节流吞掉；松手前先把窗口落到最终目标，
  // 再读 metrics，否则快速跨屏松手会拿旧显示器工作区把窗口夹回原屏。
  await movePetWindowNow(drag.targetX, drag.targetY)
  const metrics = await readPetWindowMetrics()
  if (petDisposed || petDrag !== drag) return
  petDrag = null
  if (!metrics) {
    petWindowMotion = {
      ...petWindowMotion,
      mode: 'idle',
      direction: 0,
      walkRemainingMs: 0
    }
    stopPetMotionLoop()
    schedulePetAutoWalk()
    return
  }
  petWindowWidth = metrics.bounds.width
  petWindowHeight = metrics.bounds.height
  petWorkArea = metrics.workArea
  petWindowMotion = beginPetWindowFall(
    { ...petWindowMotion, x: drag.targetX, y: drag.targetY },
    vx,
    vy
  )
  activePlayer()?.play('fall', '', 60_000, PET_WINDOW_MOTION_PRIORITY)
  startPetMotionLoop()
}

function onPointerDown(event: PointerEvent): void {
  if (petDisposed || event.button !== 0 || petDrag) return
  const target = event.target as Element | null
  if (target?.closest?.('.no-drag')) return
  const current = event.currentTarget as HTMLElement | null
  try {
    current?.setPointerCapture?.(event.pointerId)
  } catch {
    /* 合成事件/环境不支持 capture 时仍可继续 */
  }
  clearPetAutoWalkTimer()
  petDrag = {
    pointerId: event.pointerId,
    grabClientX: event.clientX,
    grabClientY: event.clientY,
    targetX: event.screenX - event.clientX,
    targetY: event.screenY - event.clientY,
    samples: [{ x: event.screenX, y: event.screenY, t: event.timeStamp }],
    released: false
  }
  petWindowMotion = {
    ...petWindowMotion,
    mode: 'drag',
    direction: 0,
    walkRemainingMs: 0
  }
  petLastMoveSent = { x: Number.NaN, y: Number.NaN, at: -Infinity }
  activePlayer()?.play('drag', '', 60_000, PET_WINDOW_MOTION_PRIORITY)
  startPetMotionLoop()
  event.preventDefault()
}

function onPointerMove(event: PointerEvent): void {
  if (!petDrag || petDrag.released || event.pointerId !== petDrag.pointerId) return
  petDrag.targetX = event.screenX - petDrag.grabClientX
  petDrag.targetY = event.screenY - petDrag.grabClientY
  samplePetDrag(petDrag, event)
}

function releasePetPointer(event: PointerEvent): void {
  const current = event.currentTarget as HTMLElement | null
  try {
    current?.releasePointerCapture?.(event.pointerId)
  } catch {
    /* 已释放 */
  }
}

function onPointerUp(event: PointerEvent): void {
  if (!petDrag || petDrag.released || event.pointerId !== petDrag.pointerId) return
  const drag = petDrag
  drag.released = true
  drag.targetX = event.screenX - drag.grabClientX
  drag.targetY = event.screenY - drag.grabClientY
  samplePetDrag(drag, event)
  const velocity = petDragVelocity(drag, event.timeStamp)
  releasePetPointer(event)
  void finishPetDrag(drag, velocity.vx, velocity.vy)
}

function onPointerCancel(event: PointerEvent): void {
  if (!petDrag || petDrag.released || event.pointerId !== petDrag.pointerId) return
  const drag = petDrag
  drag.released = true
  releasePetPointer(event)
  void finishPetDrag(drag, 0, 0)
}

function onPetWindowBlur(): void {
  if (!petDrag || petDrag.released) return
  const drag = petDrag
  drag.released = true
  void finishPetDrag(drag, 0, 0)
}

onMounted(async () => {
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onPetWindowVisibility)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', onPetWindowBlur)
  }
  offEvent = window.api.character.onEvent(async (event) => {
    const typed = event as CharacterEvent | null
    // 主动消息/解锁提示：桌宠上冒泡
    if (typed && typed.type === 'bubble') {
      showBubble(typed.payload?.text ?? '')
      return
    }
    if (typed && typed.type === 'appearance') {
      // 形象包/整体形象变化后重新解析；动作素材不重新加载
      await reloadAppearance()
      return
    }
    if (typed && typed.type === 'settings') {
      // 尺寸/可见性等设置变化后重新对齐地面，否则自动散步的贴地门槛会永久挡住散步。
      await refresh()
      await reconcilePetWindowGeometry()
      return
    }
    if (typed && typed.type === 'reset') {
      // 删除全部即便在渠道 CLI 阶段失败，KV 也已被 store.reset 清空；必须重新读当前形象/宠物包。
      await refresh()
      await reloadAppearance()
      await reconcilePetWindowGeometry()
      return
    }
    if (typed && typed.type === 'interact') {
      const kind = typed.payload?.kind
      // 桌宠自己的按钮会先本地反应，来源 pet 的广播跳过，避免同一动作播两次。
      if ((kind === 'pat' || kind === 'feed') && typed.payload?.source !== 'pet') {
        playInteractionReaction(kind)
      }
      return
    }
    await refresh()
  })
  offEmotion = window.api.character.onEmotion((payload) => {
    emotionState.value = (payload.visualState as FishVisualState) || ''
    emotionKey.value = payload.emotion || ''
    if (emotionTimer) clearTimeout(emotionTimer)
    emotionTimer = setTimeout(() => {
      emotionState.value = ''
      emotionKey.value = ''
      emotionTimer = null
    }, 8000)
    const player = activePlayer()
    if (player) {
      const action = STATE_ACTION[visualState.value]
      if (action) {
        player.play(action, '', STATE_ACTION_DURATION[action] ?? 4200, 60)
      }
    }
  })
  await refresh()
  await reloadAppearance()
  if (!(await settlePetWindowToGround())) schedulePetAutoWalk()
})

onBeforeUnmount(() => {
  petDisposed = true
  clearPetAutoWalkTimer()
  stopPetMotionLoop()
  petDrag = null
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onPetWindowVisibility)
  }
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('blur', onPetWindowBlur)
  }
  offEvent?.()
  offEvent = null
  offEmotion?.()
  offEmotion = null
  if (bubbleTimer) clearTimeout(bubbleTimer)
  if (emotionTimer) clearTimeout(emotionTimer)
})

watch([visualState, emotionKey], () => {
  void syncCustomImage()
})

async function refresh(): Promise<void> {
  try {
    const settings = await window.api.character.settings.get()
    clickThrough.value = Boolean(settings.pet?.clickThrough)
    state.value = await window.api.character.state()
  } catch {
    /* 窗口不因读取失败而消失 */
  }
}

async function reloadAppearance(): Promise<void> {
  const generation = ++appearanceGeneration
  slotPreviews.clear()
  slotPreviewChars = 0
  let legacy = ''
  let pack: AppearancePackView | null = null
  let active: ActivePetPackView | null = null
  try {
    const appearance = await window.api.character.pet.appearance.get()
    if (generation !== appearanceGeneration) return
    if (appearance && appearance.kind === 'image') legacy = appearance.dataUrl
  } catch {
    /* 读不到整体形象就只用形象包/内置 */
  }
  try {
    pack = (await window.api.character.pet.appearance.pack()) as AppearancePackView
  } catch {
    pack = null
  }
  try {
    active = (await window.api.character.pet.pack?.active?.()) ?? null
  } catch {
    active = null
  }
  if (generation !== appearanceGeneration) return
  const previousKey = activePack.value
    ? `${activePack.value.id}:${activePack.value.importedAt}`
    : ''
  const nextKey = active ? `${active.id}:${active.importedAt}` : ''
  // 新包/换包/上次失败都重新加载；同一包在普通形象变动时保持 ready，避免无意义重载。
  if (previousKey !== nextKey || codexFailed.value) {
    codexFailed.value = false
    codexReady.value = false
  }
  legacyImage.value = legacy
  packView.value = pack
  activePack.value = active
  appearanceLoaded.value = true
  await syncCustomImage(generation)
}

async function syncCustomImage(generation = appearanceGeneration): Promise<void> {
  if (!appearanceLoaded.value) return
  // 每次按当前状态重新解析取一个 token：waiter 只认最后一次，避免慢的“开心”预览
  // 覆盖已经切到的“疲惫”/内置结果。
  const token = ++appearanceSyncToken
  const pack = packView.value
  const candidates: AppearanceSlot[] = []
  if (emotionKey.value) {
    const exists = pack?.emotions.some((item) => item.emotion === emotionKey.value)
    if (exists) candidates.push({ kind: 'emotion', emotion: emotionKey.value })
  }
  if (pack?.states[visualState.value]) candidates.push({ kind: 'state', state: visualState.value })

  let image = ''
  for (const slot of candidates) {
    const key = slotKey(slot)
    const cached = slotPreviews.get(key)
    if (cached) {
      image = cached
      break
    }
    try {
      const preview = await window.api.character.pet.appearance.previewSlot(slot)
      if (generation !== appearanceGeneration || token !== appearanceSyncToken) return
      if (preview) {
        rememberSlotPreview(key, preview)
        image = preview
        break
      }
    } catch {
      /* 槽位文件丢失/读取失败 → 继续回退 */
    }
  }
  if (generation !== appearanceGeneration || token !== appearanceSyncToken) return
  slotImage.value = image
  // 只有最终确认「没有槽位图、没有宠物包、没有旧版整体图」才挂载内置动画；
  // 槽位预览 IPC 未返回前绝不能先裁整包图集。一旦挂过就保持，避免情绪图消失时反复加载。
  if (!image && !legacyImage.value && !hasUsablePack.value) {
    builtinEverNeeded.value = true
  }
}

function onPetBubble(payload: { text: string; until: number }): void {
  if (!payload?.text) return
  const duration = Math.max(1800, Math.min(6000, payload.until - Date.now()))
  showBubble(payload.text, duration)
}

function onCanvasFailed(): void {
  canvasFailed.value = true
  showBubble('动画素材加载失败，已切换静态立绘。')
}

function onCodexFailed(): void {
  codexFailed.value = true
  codexReady.value = false
  // 宠物包失败时按 槽位 → 旧版整体图 → 内置 回退。
  if (!slotImage.value && !legacyImage.value) builtinEverNeeded.value = true
  showBubble('动画宠物包加载失败，已回退。')
}

async function onPat(): Promise<void> {
  preparePetForInteraction()
  await applyInteraction('pat')
}

async function onFeed(): Promise<void> {
  preparePetForInteraction()
  await applyInteraction('feed')
}

/** 桌面宠物的互动反应：页面/侧栏/托盘与桌宠自己的按钮共用，来源判断在事件层做。 */
function playInteractionReaction(kind: 'pat' | 'feed'): void {
  const player = activePlayer()
  if (!player) {
    showBubble(pick(kind === 'pat' ? QUIPS.pat : QUIPS.feed))
    return
  }
  player.interact(kind === 'pat' ? 'pet' : 'feed')
}

async function applyInteraction(kind: 'pat' | 'feed'): Promise<void> {
  playInteractionReaction(kind)
  try {
    state.value = await window.api.character.interact({ kind, source: 'pet' })
  } catch {
    if (!activePlayer()) showBubble(pick(QUIPS.idle))
  }
}

async function onHide(): Promise<void> {
  preparePetForInteraction()
  try {
    // 与右键菜单「收起」一致：持久化可见性，避免任意设置变更后弹回来
    await window.api.character.settings.set({ pet: { visible: false } } as never)
  } catch {
    /* 忽略：窗口可能已销毁 */
  }
  try {
    await window.api.character.pet.hide()
  } catch {
    /* 忽略 */
  }
}

function dismissBubble(): void {
  bubble.value = ''
  if (bubbleTimer) clearTimeout(bubbleTimer)
  bubbleTimer = null
}

function pick(list: string[]): string {
  return list[Math.floor(Math.random() * list.length)]
}

function showBubble(text: string, duration = 6000): void {
  bubble.value = text
  if (bubbleTimer) clearTimeout(bubbleTimer)
  bubbleTimer = setTimeout(() => {
    bubble.value = ''
    bubbleTimer = null
  }, duration)
}
</script>

<style scoped>
.pet-root {
  width: 100vw;
  height: 100vh;
  background: transparent;
  overflow: hidden;
  user-select: none;
}
.pet-drag {
  width: 100%;
  height: 100%;
  position: relative;
  cursor: grab;
  touch-action: none;
}
.fish-wrap {
  width: 100%;
  height: 100%;
}
.custom-pet {
  position: relative;
  z-index: 1;
  object-fit: contain;
  padding: 4%;
  box-sizing: border-box;
  filter: drop-shadow(0 8px 14px rgba(0, 0, 0, 0.32));
  -webkit-user-drag: none;
}
.pet-fallback {
  position: absolute;
  left: 50%;
  bottom: 2.6667vw;
  width: 100vw;
  height: 100vw;
  transform: translateX(-50%);
  padding: 0;
  pointer-events: none;
}
.bubble {
  position: absolute;
  left: 8%;
  right: 8%;
  top: 4%;
  z-index: 2;
  padding: 8px 12px;
  border-radius: 12px;
  background: rgba(20, 26, 38, 0.94);
  border: 1px solid #3b6fd4;
  color: #e8ecf4;
  font-size: 13px;
  line-height: 1.5;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
  word-break: break-word;
}
.through-hint {
  position: absolute;
  left: 50%;
  bottom: 6px;
  z-index: 2;
  transform: translateX(-50%);
  padding: 2px 8px;
  border-radius: 8px;
  background: rgba(13, 18, 28, 0.8);
  color: #ffcf6b;
  font-size: 11px;
  white-space: nowrap;
  pointer-events: none;
}
.pet-actions {
  position: absolute;
  right: 4px;
  bottom: 4px;
  z-index: 2;
  display: flex;
  gap: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease;
}
.pet-root:hover .pet-actions,
.pet-root:has(.pet-actions :focus-visible) .pet-actions {
  opacity: 1;
  pointer-events: auto;
}
.pet-root.clickThrough .pet-actions,
.pet-root.clickThrough:hover .pet-actions,
.pet-root.clickThrough:has(.pet-actions :focus-visible) .pet-actions {
  opacity: 0;
  pointer-events: none;
}
.mini {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 1px solid #3b6fd4;
  background: rgba(20, 26, 38, 0.9);
  color: #cfe0ff;
  font-size: 11px;
  line-height: 1;
  padding: 0;
  cursor: pointer;
}
.mini:hover {
  background: #3b6fd4;
  color: #fff;
}
.bubble-enter-active,
.bubble-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}
.bubble-enter-from,
.bubble-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
