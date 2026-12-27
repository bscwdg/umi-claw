<template>
  <canvas
    ref="canvasEl"
    class="pet-canvas codex-pet-canvas"
    width="600"
    height="600"
    role="img"
    :aria-label="pack.displayName || '大肥鱼'"
  />
</template>

<script setup lang="ts">
// src/character/art/CodexPetCanvas.vue —— Codex V1/V2 宠物包图集播放
//
// V1 9 行动作 / V2 11 行（额外 9/10 行是 16 个顺时针朝向）。行为仍由本宿主的 Companion
// 仲裁：动作名映射到 Codex 标准行；没有对应动作时回退 idle。PetWindow 已改为自定义
// 指针拖拽（不再使用 CSS drag-region），V2 的 9/10 朝向行在 idle 时跟随窗口内指针。
//
// 图集由用户本机导入，不随安装包分发；许可与权利由导入者确认。

import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Companion, type PetBehaviorState } from '../pet/behavior'
import {
  CODEX_CELL_HEIGHT,
  CODEX_CELL_WIDTH,
  codexAnimationForAction,
  codexExpectedDimensions,
  codexFrameAt,
  codexLookCell,
  codexLookDegrees,
  type CodexPetVersion
} from '../pet/codex'

interface CodexPetPackProp {
  id: string
  displayName: string
  dataUrl: string
  spriteVersionNumber: CodexPetVersion
}

interface PetCanvasBubble {
  text: string
  until: number
}

const emit = defineEmits<{
  (e: 'bubble', payload: PetCanvasBubble): void
  (e: 'failed'): void
  (e: 'ready'): void
}>()
const props = withDefaults(
  defineProps<{ pack: CodexPetPackProp; active?: boolean }>(),
  { active: true }
)

const canvasEl = ref<HTMLCanvasElement | null>(null)
let ctx: CanvasRenderingContext2D | null = null
let bitmap: ImageBitmap | null = null
let loadGeneration = 0
let raf = 0
let running = false
let nextFrameAt = 0
let visible = true
let disposed = false
let reducedMotion = false
let motionQuery: MediaQueryList | null = null
let lastBubbleRevision = 0
let lastState: PetBehaviorState
let lookDegrees: number | null = null
let lookUntil = 0
const brain = new Companion()

function disposeBitmap(): void {
  if (!bitmap) return
  const old = bitmap
  bitmap = null
  try {
    old.close()
  } catch {
    /* 已释放 */
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('宠物包图集加载失败'))
    image.src = src
  })
}

function resizeCanvas(): void {
  const canvas = canvasEl.value
  if (!canvas) return
  const width = Math.max(1, window.innerWidth)
  const pixels = Math.max(1, Math.round(width * (window.devicePixelRatio || 1)))
  if (canvas.width !== pixels || canvas.height !== pixels) {
    canvas.width = pixels
    canvas.height = pixels
  }
  if (!ctx) ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(pixels / 600, 0, 0, pixels / 600, 0, 0)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
}

function syncBubble(state: PetBehaviorState): void {
  if (!state.message || state.revision === lastBubbleRevision) return
  lastBubbleRevision = state.revision
  emit('bubble', { text: state.message, until: state.until })
}

function shouldRun(): boolean {
  return !disposed && props.active && visible && bitmap !== null
}

function startLoop(): void {
  if (running || !shouldRun()) return
  running = true
  raf = requestAnimationFrame(draw)
}

function stopLoop(): void {
  running = false
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  nextFrameAt = 0
}

function draw(now: number): void {
  if (!shouldRun()) {
    stopLoop()
    return
  }
  const interval = reducedMotion ? 250 : 1000 / 60
  if (nextFrameAt === 0) nextFrameAt = now
  if (now < nextFrameAt - 1) {
    raf = requestAnimationFrame(draw)
    return
  }
  nextFrameAt += interval
  if (nextFrameAt < now - interval) nextFrameAt = now + interval
  raf = requestAnimationFrame(draw)

  lastState = brain.tick()
  syncBubble(lastState)

  const canvas = canvasEl.value
  if (!canvas || !ctx || !bitmap) return
  const version = props.pack.spriteVersionNumber
  const animation = codexAnimationForAction(lastState.action, version)
  let row = animation.row
  let col = codexFrameAt(animation, Date.now() - lastState.started, reducedMotion)
  if (
    !reducedMotion &&
    version === 2 &&
    lastState.action === 'idle' &&
    lookDegrees !== null &&
    Date.now() <= lookUntil
  ) {
    const look = codexLookCell(lookDegrees, version)
    if (look) {
      row = look.row
      col = look.col
    }
  }
  ctx.clearRect(0, 0, 600, 600)
  ctx.save()
  // 图集是 192x208 的整格角色；等比放进 600 逻辑画布，避免裁切头顶/尾巴。
  const destW = 600 * (CODEX_CELL_WIDTH / CODEX_CELL_HEIGHT)
  ctx.drawImage(
    bitmap,
    col * CODEX_CELL_WIDTH,
    row * CODEX_CELL_HEIGHT,
    CODEX_CELL_WIDTH,
    CODEX_CELL_HEIGHT,
    (600 - destW) / 2,
    0,
    destW,
    600
  )
  ctx.restore()
}

function onMotionPreferenceChange(): void {
  reducedMotion = motionQuery?.matches ?? false
  nextFrameAt = 0
  if (reducedMotion) clearLook()
}

function onPointerMove(event: PointerEvent): void {
  if (!props.active || props.pack.spriteVersionNumber !== 2) return
  const canvas = canvasEl.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const dx = event.clientX - (rect.left + rect.width / 2)
  const dy = event.clientY - (rect.top + rect.height / 2)
  const degrees = codexLookDegrees(dx, dy, Math.max(16, rect.width * 0.08))
  lookDegrees = degrees
  lookUntil = degrees === null ? 0 : Date.now() + 1400
}

function clearLook(): void {
  lookDegrees = null
  lookUntil = 0
}

function onVisibilityChange(): void {
  visible = !document.hidden
  if (visible) {
    resizeCanvas()
    startLoop()
  } else {
    stopLoop()
  }
}

async function loadPackImage(): Promise<void> {
  const generation = ++loadGeneration
  disposeBitmap()
  try {
    const image = await loadImage(props.pack.dataUrl)
    if (generation !== loadGeneration || disposed) return
    const expected = codexExpectedDimensions(props.pack.spriteVersionNumber)
    if (image.naturalWidth !== expected.width || image.naturalHeight !== expected.height) {
      throw new Error('宠物包图集尺寸与 pet.json 版本不一致')
    }
    const next = await createImageBitmap(image)
    if (generation !== loadGeneration || disposed) {
      next.close()
      return
    }
    bitmap = next
    emit('ready')
    startLoop()
  } catch {
    if (generation !== loadGeneration || disposed) return
    emit('failed')
  }
}

onMounted(async () => {
  visible = !document.hidden
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotion = motionQuery.matches
  motionQuery.addEventListener?.('change', onMotionPreferenceChange)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', resizeCanvas)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('blur', clearLook)
  resizeCanvas()
  lastState = brain.snapshot()
  await loadPackImage()
})

onBeforeUnmount(() => {
  disposed = true
  loadGeneration += 1
  stopLoop()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  motionQuery?.removeEventListener('change', onMotionPreferenceChange)
  window.removeEventListener('resize', resizeCanvas)
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('blur', clearLook)
  disposeBitmap()
  ctx = null
})

watch(
  () => props.active,
  (active) => {
    if (active) startLoop()
    else stopLoop()
  }
)

defineExpose({
  interact(kind: string): boolean {
    return brain.interact(kind)
  },
  play(action: string, message = '', duration = 4000, priority = 40): boolean {
    return brain.play(action, message, duration, priority)
  },
  setMode(mode: 'company' | 'focus' | 'quiet', minutes?: number): boolean {
    return brain.setMode(mode, minutes)
  }
})
</script>

<style scoped>
.pet-canvas {
  position: absolute;
  left: 50%;
  bottom: 2.6667vw;
  width: 100vw;
  height: 100vw;
  transform: translateX(-50%);
  pointer-events: none;
  user-select: none;
}
</style>
