<template>
  <ModalShell title="只出封面" width="820px" :z-index="2001" @close="requestClose">
    <!-- 顶部说明：这个入口只出图，不写文案/不建内容记录/不读商家资料 -->
    <div class="text-sm text-muted cover-hint">
      按主题/标题直接出封面：不写文案、不建内容记录、不注入商家资料；逐页提示词可改，确认后才生成（1–4 张，逐张计费）。
    </div>

    <div v-if="!projectId" class="alert alert-warning cover-gap">
      还没有选择商家。先到侧边栏或商家大脑选择一个商家，再回来出封面。
    </div>

    <template v-else>
      <DismissibleAlert v-if="errorText" type="danger" class="cover-gap" @dismiss="errorText = ''">{{ errorText }}</DismissibleAlert>

      <!-- 第一步：输入表单（结果页也允许退回改词重生成，所以 form 在 result 阶段隐藏） -->
      <div v-if="stage !== 'result'" class="cover-form">
        <div class="cover-field">
          <label class="cover-label">主题</label>
          <input
            v-model="topic"
            class="form-input"
            :maxlength="COVER_TOPIC_MAX"
            placeholder="这张封面讲什么，例：知识大赏"
            :disabled="generating"
          />
        </div>
        <div class="cover-field">
          <label class="cover-label">标题</label>
          <input
            v-model="title"
            class="form-input"
            :maxlength="COVER_TITLE_MAX"
            placeholder="画面上的主标题（可选，标题/主题至少填一个）"
            :disabled="generating"
          />
          <!-- 提前告知版式压缩：真正压成什么，下一步的「图上文字」会从提示词解析出来 -->
          <div class="text-sm text-muted cover-hint">
            封面主标题按版式压到 7 字（超出会按语义压缩、不硬切单词），下一步可看到图上实际文字
          </div>
        </div>
        <div class="cover-field cover-field-block">
          <label class="cover-label">补充画面描述（可选）</label>
          <textarea
            v-model="description"
            class="form-textarea"
            rows="3"
            :maxlength="COVER_DESCRIPTION_MAX"
            placeholder="主体 / 场景 / 光线 / 想传达的感觉；也会当作多张时的内容页要点"
            :disabled="generating"
          />
        </div>

        <div class="cover-row">
          <span class="cover-label">张数</span>
          <div class="tabs cover-count-tabs" role="tablist" aria-label="生成张数">
            <button
              v-for="n in 4"
              :key="n"
              type="button"
              class="tab"
              role="tab"
              :aria-selected="count === n"
              :class="{ on: count === n }"
              :disabled="generating"
              @click="setCount(n)"
            >
              {{ n }} 张
            </button>
          </div>
          <span class="text-sm text-muted">
            {{ count === 1 ? '只出 1 张封面' : `封面 + ${count - 1} 张同主题页面（按用途编排）` }}
          </span>
        </div>

        <div class="cover-row">
          <span class="cover-label">风格</span>
          <select v-model="styleId" class="form-select cover-style-select" :disabled="generating || metaLoading">
            <option v-for="style in allStyles" :key="style.id" :value="style.id">{{ style.name }}</option>
          </select>
          <span class="text-sm text-muted">{{ currentStyleTagline }}</span>
        </div>

        <div class="cover-row cover-ref-row">
          <span class="cover-label">参考图</span>
          <label class="btn btn-sm cover-ref-upload" :class="{ disabled: generating }">
            上传参考图
            <input
              type="file"
              accept=".png,.jpg,.jpeg,.webp"
              multiple
              class="cover-ref-input"
              :disabled="generating"
              @change="onReferenceFiles"
            />
          </label>
          <span class="text-sm text-muted">{{ references.length }}/{{ COVER_REFERENCE_MAX }} 张（可选，逐页复用；生成时每页只用前 3 张，单张 ≤8MB）</span>
          <button v-if="references.length" type="button" class="btn btn-sm" :disabled="generating" @click="clearReferences()">
            清空
          </button>
        </div>
        <div v-if="references.length" class="cover-ref-thumbs">
          <span v-for="(ref, index) in references" :key="index" class="cover-ref-thumb-wrap">
            <img :src="ref" alt="参考图" class="cover-ref-thumb" />
            <button type="button" class="cover-ref-remove" :disabled="generating" @click="removeReference(index)">×</button>
          </span>
        </div>

        <div class="cover-row cover-key-row">
          <span class="cover-label">配图 Key</span>
          <span class="text-sm text-muted">（{{ keyStatusBrief }}）</span>
          <span v-if="keyStatus.loaded && keyStatus.source === 'none'" class="text-sm text-muted">
            没检测到可用的火山方舟 Key 时，只会返回提示词卡，不会出图
          </span>
        </div>

        <div class="cover-actions">
          <button
            v-if="stage === 'form'"
            type="button"
            class="btn btn-primary"
            :disabled="!canBuild || generating || metaLoading || refPending > 0"
            @click="buildPreview()"
          >
            {{ metaLoading ? '加载中…' : '下一步：预览提示词' }}
          </button>
          <button v-else type="button" class="btn" :disabled="generating" @click="stage = 'form'">返回修改</button>
          <button type="button" class="btn" :disabled="generating" @click="emit('close')">取消</button>
        </div>
      </div>

      <!-- 第二步：逐页提示词确认（生成前必须看到最终提示词并确认） -->
      <div v-if="stage === 'confirm' && plan" class="cover-confirm">
        <div class="text-sm text-muted">{{ plan.summary }}</div>
        <div v-for="(page, index) in plan.pages" :key="index" class="cover-page">
          <div class="cover-page-head">
            <strong>第 {{ index + 1 }} 页 · {{ page.roleName }}</strong>
            <span class="text-sm text-muted">{{ page.summary }}</span>
            <span v-if="page.references.length" class="text-sm text-muted">参考图 {{ page.references.length }} 张</span>
          </div>
          <textarea
            v-model="promptDrafts[index]"
            class="form-textarea"
            rows="4"
            :maxlength="IMAGE_FINAL_PROMPT_MAX"
            :disabled="generating"
            placeholder="这一页的最终提示词（可改；生成时原样发送）"
          />
          <!-- 图上实际文字：从最终提示词解析，和真正发送的内容同源；压缩/改词都会在这里体现 -->
          <div v-if="pageTextHints[index]" class="text-sm cover-text-hint">
            <span class="text-muted">图上文字：{{ pageTextHints[index]?.preview }}</span>
            <span v-if="pageTextHints[index]?.clipped" class="cover-text-clipped">
              （与方案标题/要点不完全一致：按用途压缩，或你改过提示词；可直接改上方提示词调整）
            </span>
          </div>
          <div v-else class="text-sm text-muted cover-text-hint">这一页不出文字（纯画面）</div>
        </div>
        <div class="cover-actions">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="generating || refPending > 0 || !canConfirm"
            @click="confirmGenerate()"
          >
            {{ generating ? '生成中…' : `确认生成 ${promptDrafts.length} 张` }}
          </button>
          <button type="button" class="btn" :disabled="generating" @click="stage = 'form'">返回修改</button>
          <button type="button" class="btn" :disabled="generating" @click="emit('close')">取消</button>
        </div>
        <div v-if="generating" class="text-sm text-muted cover-gap">
          逐张生成中·已用 {{ elapsedSeconds }} 秒：完成后一次性回填图片；期间请勿关闭窗口。
        </div>
        <div v-if="readError" class="alert alert-warning cover-gap">{{ readError }}</div>
      </div>

      <!-- 第三步：结果（L1 图 / L3 提示词卡） -->
      <div v-if="stage === 'result' && result" class="cover-result">
        <div class="text-sm">
          <template v-if="result.level === 'L3'">
            <span class="text-muted">未生成图片（{{ reasonText }}）。下面是提示词，可复制到任意生图工具：</span>
          </template>
          <template v-else>
            <span class="text-muted">已生成 {{ result.images.length }} 张（耗时 {{ result.durationMs }}ms）</span>
            <span v-if="(result.failedCount ?? 0) > 0" class="text-sm text-muted">
              · {{ result.failedCount }} 张未生成（可修改提示词后重新生成）
            </span>
          </template>
        </div>
        <div v-if="result.level === 'L1'" class="cover-result-grid">
          <div v-for="(img, index) in result.images" :key="index" class="cover-result-item">
            <div class="text-sm text-muted">第 {{ (img.promptIndex ?? index) + 1 }} 张</div>
            <img
              v-if="img.assetRel && imageUrls[img.assetRel]"
              :src="imageUrls[img.assetRel]"
              alt="封面"
              class="cover-result-img"
            />
            <div v-else class="text-sm text-muted">
              {{ img.downloadOk ? '图片已落盘（路径见下）' : '下载失败，可用原链接' }}
            </div>
            <div v-if="img.localPath" class="text-sm cover-path">{{ img.localPath }}</div>
            <div v-if="!img.downloadOk && img.url" class="text-sm cover-path">{{ img.url }}</div>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="!img.assetRel || !imageUrls[img.assetRel] || copyingKey === img.assetRel"
              @click="copyImage(img)"
            >
              {{ copyingKey === img.assetRel ? '复制中…' : '复制图片' }}
            </button>
          </div>
        </div>
        <div v-if="result.level === 'L3'" class="cover-cards">
          <div v-for="(card, index) in result.cards" :key="index" class="cover-card">
            <div class="text-sm text-muted">{{ card.note }} · {{ card.aspect }}</div>
            <div class="text-sm cover-card-prompt">{{ card.prompt }}</div>
            <button type="button" class="btn btn-sm" @click="copyPrompt(card.prompt)">复制提示词</button>
          </div>
        </div>
        <div v-if="readError" class="alert alert-warning cover-gap">{{ readError }}</div>
        <div class="cover-actions">
          <button type="button" class="btn btn-primary" :disabled="generating" @click="restart()">再生成一组</button>
          <button type="button" class="btn" @click="emit('close')">关闭</button>
        </div>
      </div>
    </template>
  </ModalShell>
</template>

<script setup lang="ts">
// plugins/marketing/ui/components/CoverStudio.vue —— 「只出封面」弹窗：主题/标题 + 风格 → 逐页提示词确认 → 生成 1–4 张封面
//
// 为什么独立成弹窗而不是塞进内容中心：用户有时只想做一张封面（例：给「知识大赏」出一张），
// 不想先写文案、也不想留下内容记录。所以这里不碰 contents，只调配图接口且不传归属内容。
//
// 契约：无 props，挂载即打开；关闭只 emit('close')（由调用方 v-if 卸载）。
// 逻辑都收在纯函数 ../coverStudio.ts（可单测），组件只负责表单/确认/结果三段交互。

import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useMarketingStore, MarketingIpcError, type ImageGenResultView, type LearnedImageStyleView } from '../store'
import { IMAGE_STYLES, parsePromptTextSection, type ImageStyle } from '../imagePlan'
import {
  COVER_DESCRIPTION_MAX,
  COVER_REFERENCE_MAX,
  COVER_TITLE_MAX,
  COVER_TOPIC_MAX,
  buildCoverStudioPlan,
  createCoverRunId,
  type CoverStudioPlan
} from '../coverStudio'
import { IMAGE_FINAL_PROMPT_MAX } from '../../shared/promptText'
import { useToast } from '@umi/plugin-sdk/client-official'
import ModalShell from './ModalShell.vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'

const emit = defineEmits<{ (e: 'close'): void }>()

/**
 * 关闭入口（✕/ESC/遮罩/取消统一走这里）：
 * 生成中关闭会丢弃已计费的结果并留下孤儿图，所以生成中拒绝关闭；完成后按钮本身才可用。
 */
function requestClose(): void {
  if (generating.value) {
    showToast('封面生成中，完成后才能关闭（已发出的生成请求会计费）', 'warning')
    return
  }
  emit('close')
}

const marketing = useMarketingStore()
const { showToast } = useToast()

const projectId = computed(() => marketing.currentProjectId)

// ── 表单状态 ────────────────────────────────────────────────────────────────
const topic = ref('')
const title = ref('')
const description = ref('')
const count = ref(1)
const styleId = ref(IMAGE_STYLES[0].id)
const references = ref<string[]>([])
const refPending = ref(0)

// ── 风格库 / Key 状态（增强能力：读失败不影响内置风格与出提示词卡） ─────────────
const learnedStyles = ref<LearnedImageStyleView[]>([])
const allStyles = computed<ImageStyle[]>(() => [
  ...IMAGE_STYLES,
  ...learnedStyles.value.map((style) => ({
    id: style.id,
    name: style.name,
    tagline: style.tagline,
    prompt: style.prompt,
    bestFor: style.bestFor as ImageStyle['bestFor']
  }))
])
const metaLoading = ref(true)
const keyStatus = ref({
  loaded: false,
  source: 'none' as 'plugin' | 'model' | 'none',
  available: true
})
const keyStatusBrief = computed(() => {
  if (!keyStatus.value.loaded) return '检查中'
  if (keyStatus.value.source === 'plugin') return '已单独配置'
  if (keyStatus.value.source === 'model') return '复用模型 Key'
  if (!keyStatus.value.available) return '未配置 · 本机不可保存'
  return '未配置'
})
const currentStyleTagline = computed(() => allStyles.value.find((style) => style.id === styleId.value)?.tagline ?? '')

// ── 三段式流程：form（填表）→ confirm（逐页提示词）→ result（出图/提示词卡） ──
const stage = ref<'form' | 'confirm' | 'result'>('form')
const plan = ref<CoverStudioPlan | null>(null)
const promptDrafts = ref<string[]>([])
const generating = ref(false)
const errorText = ref('')
const result = ref<ImageGenResultView | null>(null)
const imageUrls = ref<Record<string, string>>({})
const readError = ref('')
const copyingKey = ref('')
// 生成中的秒表：后端逐张跑完才一次性返回，期间用耗时给用户「还在跑」的反馈
const elapsedSeconds = ref(0)
let elapsedTimer: ReturnType<typeof setInterval> | null = null
function stopElapsed(): void {
  if (elapsedTimer) {
    clearInterval(elapsedTimer)
    elapsedTimer = null
  }
}
function startElapsed(): void {
  stopElapsed()
  elapsedSeconds.value = 0
  elapsedTimer = setInterval(() => {
    elapsedSeconds.value += 1
  }, 1000)
}

const canBuild = computed(() => Boolean(topic.value.trim() || title.value.trim()))
/** 张数=页数：任一提示词为空都不允许确认（主进程 final 模式要求条数与张数一一对应） */
const canConfirm = computed(
  () => promptDrafts.value.length === plan.value?.pages.length && promptDrafts.value.every((text) => text.trim())
)

/**
 * 逐页「图上实际文字」：从最终提示词解析（与真正发送的内容同源）。
 * 为什么需要：封面主标题按版式会压到 7 字、副标题 15 字；用户看不到压成了什么就会觉得
 * 「标题被乱切」。这里把实际会画在图上的字摆出来，不一致时提示可以直接改提示词。
 */
const pageTextHints = computed<Array<{ preview: string; clipped: boolean } | null>>(() =>
  (plan.value?.pages ?? []).map((page, index) => {
    const parsed = parsePromptTextSection(promptDrafts.value[index] ?? '')
    if (!parsed) return null
    const parts: string[] = []
    if (parsed.title) parts.push(`${parsed.titleLabel}「${parsed.title}」`)
    if (parsed.points.length) {
      parts.push(`${parsed.pointsLabel}：${parsed.points.map((point) => `「${point}」`).join('、')}`)
    }
    if (!parts.length) return null
    const sourceTitle = String(page.title ?? '').trim()
    const sourcePoints = (page.points ?? []).map((point) => String(point).trim()).filter(Boolean)
    const titleChanged = Boolean(sourceTitle && parsed.title && sourceTitle !== parsed.title)
    const pointsChanged =
      sourcePoints.length > 0 &&
      (sourcePoints.length !== parsed.points.length || sourcePoints.some((point, i) => point !== parsed.points[i]))
    return { preview: parts.join(' / '), clipped: titleChanged || pointsChanged }
  })
)

const IMAGE_REASON_TEXT: Record<string, string> = {
  'imagery-disabled': '配图功能已关闭',
  'skill-not-installed': '未安装 Seedream 技能（可到「技能」页安装）',
  'skill-no-api-key': '没有可用的火山方舟 Key（Seedream 仅支持方舟 Agent Plan）',
  'skill-failed': '技能调用失败',
  'skill-empty-result': '技能没有返回图片',
  'bad-count': '张数不合法'
}
const reasonText = computed(() => {
  const reason = result.value?.reason ?? ''
  return IMAGE_REASON_TEXT[reason] ?? reason ?? '未知原因'
})

function setCount(next: number): void {
  if (generating.value) return
  count.value = Math.max(1, Math.min(4, next))
}

// ── 参考图：png/jpg/webp、单张 ≤8MB、最多 5 张、转 dataURL ────────────────────
function onReferenceFiles(event: Event): void {
  const input = event.target as HTMLInputElement | null
  const files = Array.from(input?.files ?? [])
  if (input) input.value = ''
  if (!files.length) return
  const remain = COVER_REFERENCE_MAX - references.value.length
  if (remain <= 0) {
    showToast(`最多上传 ${COVER_REFERENCE_MAX} 张参考图`, 'warning')
    return
  }
  for (const file of files.slice(0, remain)) {
    // accept 只是提示：gif/heic 不能等到生成时才报错（与主进程同一 MIME 口径）
    if (!/^image\/(?:png|jpeg|jpg|webp)$/i.test(file.type)) {
      showToast(`「${file.name}」不是 png/jpg/webp，已跳过`, 'warning')
      continue
    }
    if (file.size > 8 * 1024 * 1024) {
      showToast(`「${file.name}」超过 8MB，已跳过`, 'warning')
      continue
    }
    refPending.value += 1
    const reader = new FileReader()
    reader.onload = () => {
      refPending.value = Math.max(0, refPending.value - 1)
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      if (!dataUrl.startsWith('data:image/')) return
      if (references.value.length >= COVER_REFERENCE_MAX) return
      if (references.value.includes(dataUrl)) return
      references.value.push(dataUrl)
    }
    reader.onerror = () => {
      refPending.value = Math.max(0, refPending.value - 1)
    }
    reader.readAsDataURL(file)
  }
}

function removeReference(index: number): void {
  if (generating.value) return
  references.value.splice(index, 1)
}

function clearReferences(): void {
  if (generating.value) return
  references.value = []
}

// ── 组装提示词：纯逻辑在 coverStudio.ts，这里只把错误变成可读提示 ──────────────
function buildPreview(): void {
  if (generating.value) return
  try {
    plan.value = buildCoverStudioPlan({
      topic: topic.value,
      title: title.value,
      description: description.value,
      count: count.value,
      styleId: styleId.value,
      styles: allStyles.value,
      references: references.value
    })
    promptDrafts.value = plan.value.pages.map((page) => page.prompt)
    errorText.value = ''
    stage.value = 'confirm'
  } catch (e) {
    errorText.value = e instanceof Error && e.message ? e.message : '生成提示词失败'
    showToast(errorText.value, 'warning')
  }
}

let disposed = false
onBeforeUnmount(() => {
  disposed = true
  stopElapsed()
})

/** dataURL → PNG Blob：Chromium 剪贴板图片只接受 image/png（jpeg 要转一次） */
async function dataUrlToPngBlob(dataUrl: string): Promise<Blob> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas 不可用')
  ctx.drawImage(img, 0, 0)
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片转换失败'))), 'image/png')
  })
}

async function copyImage(img: ImageGenResultView['images'][number]): Promise<void> {
  const dataUrl = img.assetRel ? imageUrls.value[img.assetRel] ?? '' : ''
  if (!dataUrl) {
    showToast('这张图没有可复制的图片数据，可用本地路径打开', 'warning')
    return
  }
  copyingKey.value = img.assetRel ?? ''
  try {
    const blob = await dataUrlToPngBlob(dataUrl)
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    showToast('封面已复制（PNG）', 'success')
  } catch {
    showToast('复制图片失败：可用图片的本地路径手动插入', 'error')
  } finally {
    copyingKey.value = ''
  }
}

async function copyPrompt(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    showToast('提示词已复制', 'success')
  } catch {
    showToast('复制失败，请手动选中文本', 'error')
  }
}

async function confirmGenerate(): Promise<void> {
  if (generating.value) return
  const pid = projectId.value
  if (!pid) {
    showToast('还没有选择商家，无法生成封面', 'warning')
    return
  }
  const finalPrompts = promptDrafts.value.map((prompt) => prompt.trim())
  // 每一条都必须是最终值：空条目静默过滤会让「选 3 张」只生成 2 张（主进程 final 模式也会拒）
  if (!finalPrompts.length || finalPrompts.some((prompt) => !prompt)) {
    showToast('有提示词为空，请补全或返回修改后再生成', 'warning')
    return
  }
  generating.value = true
  startElapsed()
  errorText.value = ''
  readError.value = ''
  imageUrls.value = {}
  result.value = null
  const runId = createCoverRunId()
  try {
    const res = await marketing.generateImages(pid, {
      runId,
      prompts: finalPrompts,
      count: finalPrompts.length,
      promptMode: 'final',
      references: plan.value?.pages.map((page) => page.references) ?? []
      // 刻意不传归属内容：只出封面，不建内容记录、不往任何内容下挂资产
    })
    // 关窗/卸载后在途响应直接丢弃，别往已销毁的组件里写结果
    if (disposed) return
    // L1：先把落盘图读成 dataURL，再一次性置 result（避免「结果已出、图还没读」的窗口）
    const urls: Record<string, string> = {}
    if (res.level === 'L1') {
      for (const img of res.images) {
        if (!img.assetRel) continue
        try {
          urls[img.assetRel] = await marketing.readImageAsset(runId, img.assetRel)
        } catch {
          // 单张读失败不阻塞其它，但要让用户看到（否则「已落盘」是死胡同）
          readError.value = '有图片没能读取出来，可用下面的本地路径直接打开'
        }
      }
    }
    if (disposed) return
    imageUrls.value = urls
    result.value = res
    stage.value = 'result'
    if (res.level === 'L1') {
      const failed = res.failedCount ?? 0
      if (failed > 0) {
        showToast(`${res.images.length} 张成功、${failed} 张失败；可改提示词后重新生成`, 'warning')
      } else {
        showToast(`已生成 ${res.images.length} 张封面`, 'success')
      }
    } else {
      showToast('未生成图片，已给出提示词卡（可复制到任意生图工具）', 'warning')
    }
  } catch (e) {
    if (disposed) return
    const detail = e instanceof Error ? e.message : String(e)
    errorText.value = e instanceof MarketingIpcError ? e.message : `生成封面失败：${detail || '未知错误'}`
    showToast(errorText.value, 'error')
  } finally {
    generating.value = false
    stopElapsed()
  }
}

/** 再生成一组：回到表单并清结果；主题/标题/风格/参考图保留，方便改词重试 */
function restart(): void {
  result.value = null
  imageUrls.value = {}
  readError.value = ''
  errorText.value = ''
  stage.value = 'form'
}

// ── 元信息：已学风格 + 账号锁定默认风格 + 配图 Key 状态 ────────────────────────
async function loadMeta(): Promise<void> {
  metaLoading.value = true
  const pid = marketing.currentProjectId
  if (!pid) {
    keyStatus.value.loaded = true
    metaLoading.value = false
    return
  }
  try {
    learnedStyles.value = await marketing.listLearnedImageStyles()
  } catch {
    // 风格库是增强能力：读失败不影响内置风格
    learnedStyles.value = []
  }
  try {
    const status = await marketing.getImageKeyStatus()
    keyStatus.value.source = status.source
    keyStatus.value.available = status.available
  } catch {
    keyStatus.value.source = 'none'
  } finally {
    keyStatus.value.loaded = true
  }
  try {
    // 项目锁定的默认风格优先（在已学风格加载之后读，才能把学到的风格也选上）
    const lock = await marketing.getImageStyleLock(pid)
    if (marketing.currentProjectId === pid && lock && allStyles.value.some((style) => style.id === lock)) {
      styleId.value = lock
    }
  } catch {
    /* 未锁/读取失败就用第一个内置风格 */
  }
  metaLoading.value = false
}

onMounted(() => {
  void loadMeta()
})
</script>

<style scoped>
.cover-hint {
  margin-bottom: var(--space-3);
  line-height: var(--leading-relaxed);
}
.cover-gap {
  margin: var(--space-3) 0;
}
.cover-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.cover-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.cover-field .form-input {
  flex: 1;
}
.cover-field-block {
  align-items: flex-start;
  flex-direction: column;
  gap: var(--space-1);
}
.cover-field-block .form-textarea {
  width: 100%;
}
.cover-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.cover-label {
  flex: none;
  min-width: 4.5em;
  font-size: var(--text-sm);
  color: var(--text-muted);
}
.cover-count-tabs .tab:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.cover-style-select {
  min-width: 10em;
}
.cover-ref-row {
  align-items: center;
}
.cover-ref-upload {
  position: relative;
  overflow: hidden;
}
.cover-ref-upload.disabled {
  opacity: 0.5;
  pointer-events: none;
}
.cover-ref-input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}
.cover-ref-thumbs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.cover-ref-thumb-wrap {
  position: relative;
  display: inline-flex;
}
.cover-ref-thumb {
  width: 72px;
  height: 72px;
  object-fit: cover;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border);
}
.cover-ref-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: var(--text-xs);
  line-height: 1;
  cursor: pointer;
}
.cover-key-row {
  margin-top: var(--space-1);
}
.cover-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-top: var(--space-3);
}
.cover-confirm {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.cover-page {
  border: 1px solid var(--border);
  border-radius: var(--radius-md, 8px);
  padding: var(--space-2) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.cover-page-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex-wrap: wrap;
}
/* 逐页「图上文字」提示：与提交的提示词同源解析；被压缩/改词时用告警色提示可改 */
.cover-text-hint {
  margin-top: var(--space-1);
  line-height: var(--leading-relaxed);
}
.cover-text-clipped {
  color: var(--yellow);
}
.cover-result {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.cover-result-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--space-3);
}
.cover-result-item {
  border: 1px solid var(--border);
  border-radius: var(--radius-md, 8px);
  padding: var(--space-2);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.cover-result-img {
  width: 100%;
  max-height: 320px;
  object-fit: contain;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-sunken, transparent);
}
.cover-path {
  word-break: break-all;
}
.cover-cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.cover-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md, 8px);
  padding: var(--space-2) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.cover-card-prompt {
  word-break: break-all;
}
</style>
