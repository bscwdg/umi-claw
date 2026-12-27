<template>
  <canvas
    ref="canvasEl"
    class="pet-canvas"
    width="600"
    height="600"
    role="img"
    aria-label="大肥鱼"
  />
</template>

<script setup lang="ts">
// src/character/art/PetCanvas.vue —— 内置开源大肥鱼 60fps 序列帧渲染
//
// 形象/动作素材来自 codex-deepseek-pet（大肥鱼项目署名许可 1.0，见
// resources/character/licenses/codex-deepseek-pet/）。动作采样/行为仲裁按上游实现
// 移植到 src/character/pet/{motion,behavior}.ts；这里只负责加载图集、按时间采样、
// 画到透明 canvas，并在动作有台词时通过 bubble 事件交给桌宠窗口显示。
//
// 不做鼠标命中/自己的窗口移动：当前桌宠外壳保留 CSS 拖拽区域，互动经由父组件按钮与事件完成。
// 这样第一阶段先保证「会动」与开源素材可替换，窗口物理后续再单独接入。

import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Companion, type PetBehaviorState } from '../pet/behavior'
import { clips, sample, transition, type PetPose } from '../pet/motion'
import { PET_ATLAS_COLUMNS, PET_ATLAS_NAMES, petAtlasUrl } from '../pet/assets'

interface PetCanvasBubble {
  text: string
  until: number
}

const emit = defineEmits<{
  (e: 'bubble', payload: PetCanvasBubble): void
  (e: 'failed'): void
  (e: 'ready'): void
}>()
const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true })

const canvasEl = ref<HTMLCanvasElement | null>(null)
let ctx: CanvasRenderingContext2D | null = null
let frames: Record<string, Record<number, ImageBitmap>> | null = null
let raf = 0
let running = false
let nextFrameAt = 0
let visible = true
let disposed = false
let reducedMotion = false
let motionQuery: MediaQueryList | null = null
let lastPose: PetPose | null = null
let poseKey = ''
let transitionFrom: PetPose | null = null
let transitionAt = 0
let lastBubbleRevision = 0
let lastState: PetBehaviorState
const brain = new Companion()

function closeFramesMap(map: Record<string, Record<number, ImageBitmap>>): void {
  for (const byFrame of Object.values(map)) {
    for (const bitmap of Object.values(byFrame)) {
      try {
        bitmap.close()
      } catch {
        /* 已释放 */
      }
    }
  }
}

function disposeFrames(): void {
  if (!frames) return
  const all = frames
  frames = null
  closeFramesMap(all)
}

/** 需要预裁的帧：优先只裁 clips 用到的帧，避免整张 4096 大图常驻显存 */
function neededFrames(): Map<string, Set<number>> {
  const needed = new Map<string, Set<number>>()
  const add = (atlas: string, frame: number): void => {
    const set = needed.get(atlas) ?? new Set<number>()
    set.add(frame)
    needed.set(atlas, set)
  }
  for (const c of Object.values(clips)) {
    if (c.atlas === 'legacy') {
      for (const frame of c.frames) {
        add(frame >= 16 ? 'expressions' : 'actions', frame % 16)
      }
    } else {
      for (const frame of c.frames) add(c.atlas, frame)
    }
  }
  // 眨眼使用 idle-front 的第 1 帧；转身使用 motion-turn 的 0..7 帧
  add('idle-front', 1)
  for (let i = 0; i < 8; i += 1) add('motion-turn', i)
  return needed
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(`动作素材加载失败: ${src}`))
    image.src = src
  })
}

async function loadPetAssets(): Promise<void> {
  // 已知成本（2026-12-27 第二轮审查）：完整动作集预裁为 ImageBitmap 后常驻约 219 MiB；
  // 仅停用/销毁桌宠（组件卸载）才 disposeFrames；隐藏窗口不释放。已在 PROGRESS 登记接受并排期。
  const needed = neededFrames()
  const loaded: Record<string, Record<number, ImageBitmap>> = {}
  try {
    for (const name of PET_ATLAS_NAMES) {
      if (disposed) {
        closeFramesMap(loaded)
        return
      }
      const wanted = needed.get(name)
      if (!wanted?.size) continue
      const image = await loadImage(petAtlasUrl(name))
      if (disposed) {
        closeFramesMap(loaded)
        return
      }
      const columns = PET_ATLAS_COLUMNS[name]
      const cell = image.naturalWidth / columns
      if (!Number.isFinite(cell) || cell <= 0 || image.naturalHeight % cell !== 0) {
        throw new Error(`动作图集尺寸不合法: ${name}`)
      }
      const surface = document.createElement('canvas')
      surface.width = image.naturalWidth
      surface.height = image.naturalHeight
      const surfaceCtx = surface.getContext('2d')
      if (!surfaceCtx) throw new Error('无法创建动作图集画布')
      surfaceCtx.drawImage(image, 0, 0)
      loaded[name] = {}
      for (const frame of wanted) {
        const sx = (frame % columns) * cell
        const sy = Math.floor(frame / columns) * cell
        if (sx + cell > surface.width || sy + cell > surface.height) {
          throw new Error(`动作帧越界: ${name}#${frame}`)
        }
        const bitmap = await createImageBitmap(surface, sx, sy, cell, cell, {
          premultiplyAlpha: 'none'
        })
        if (disposed) {
          bitmap.close()
          closeFramesMap(loaded)
          return
        }
        loaded[name][frame] = bitmap
      }
      surface.width = 1
      surface.height = 1
    }
    if (disposed) {
      closeFramesMap(loaded)
      return
    }
    frames = loaded
  } catch (error) {
    // 任一张图失败时前面的帧已经分配；这里显式关闭，别把失败路径留给 GC 兜底。
    closeFramesMap(loaded)
    throw error
  }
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
  return !disposed && props.active && visible && frames !== null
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
  // 高刷屏不让渲染超过 60fps；减少动效时降到 4fps（仍保留状态切换）。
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

  const elapsed = Date.now() - lastState.started
  let pose = sample(lastState.action, elapsed, reducedMotion, lastState.recovery)
  const identity = `${lastState.action}:${pose.atlas}`
  if (identity !== poseKey) {
    poseKey = identity
    transitionFrom = lastPose
    transitionAt = now
  }
  if (!reducedMotion) pose = transition(transitionFrom, pose, now - transitionAt)

  const canvas = canvasEl.value
  if (!canvas || !ctx || !frames) return
  const frame = pose.blink > 0.35 ? 1 : pose.frame
  const bitmap = frames[pose.atlas]?.[frame]
  ctx.clearRect(0, 0, 600, 600)
  if (!bitmap) return
  ctx.save()
  ctx.globalAlpha = 1
  ctx.translate(300 + pose.x, 560 + pose.y)
  ctx.rotate(pose.rotation)
  ctx.scale((pose.flip ? -1 : 1) * pose.scaleX, pose.scaleY)
  // 每帧都是完整角色，头、躯干和四肢一起活动；眨眼也不叠加局部眼片。
  ctx.drawImage(bitmap, -300, -560, 600, 600)
  ctx.restore()
  lastPose = pose
}

function onMotionPreferenceChange(): void {
  reducedMotion = motionQuery?.matches ?? false
  nextFrameAt = 0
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

onMounted(async () => {
  visible = !document.hidden
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotion = motionQuery.matches
  motionQuery.addEventListener?.('change', onMotionPreferenceChange)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', resizeCanvas)
  resizeCanvas()
  try {
    await loadPetAssets()
  } catch {
    if (!disposed) emit('failed')
    return
  }
  if (disposed) return
  lastState = brain.snapshot()
  emit('ready')
  startLoop()
})

onBeforeUnmount(() => {
  disposed = true
  stopLoop()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  motionQuery?.removeEventListener('change', onMotionPreferenceChange)
  window.removeEventListener('resize', resizeCanvas)
  disposeFrames()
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
