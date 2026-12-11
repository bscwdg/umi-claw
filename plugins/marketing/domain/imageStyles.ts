// plugins/marketing/domain/imageStyles.ts —— 本地「学到的风格」库（插件 KV 持久化）
//
// 为什么要存本地：从参考图学到的风格是用户资产（配色/字体/构图），要跨内容复用；
// 不能写进代码，也不能落到 openclaw 配置。用插件 KV（宿主持久化、按插件命名空间隔离）。
//
// 边界：纯 Node 可测；kv 注入内存假实现；校验在入口一次做完（id 白名单、长度上限、总数上限）。
// 读口径：list() 是展示路径，读坏按空数组（不影响内置 12 个风格）；save/remove 是写路径，
// 读失败/数据损坏必须拒绝写入，避免用空列表覆盖用户风格库。

import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import type { LearnedImageStyle } from './imageAssistant'

export const IMAGE_STYLES_KEY = 'image-styles:v1'
export const IMAGE_STYLES_MAX = 30
const STYLE_ID_RE = /^custom-[a-z0-9-]{1,40}$/
const BEST_FOR_MAX = 4

export interface ImageStylesKvLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<void>
}

export interface ImageStylesOptions {
  kv: ImageStylesKvLike | null
  logger?: (message: string) => void
}

function clip(value: unknown, max: number): string {
  const chars = Array.from(String(value ?? '').trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function normalizeStyle(input: unknown): LearnedImageStyle {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格必须是对象', { field: 'style' })
  }
  const rec = input as Record<string, unknown>
  const id = String(rec.id ?? '').trim()
  if (!STYLE_ID_RE.test(id)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格 id 非法（只接受 custom-…）', { field: 'style.id' })
  }
  const name = clip(rec.name, 20)
  const tagline = clip(rec.tagline, 40)
  const prompt = clip(rec.prompt, 800)
  if (!name) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格缺少 name', { field: 'style.name' })
  if (!tagline) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格缺少 tagline', { field: 'style.tagline' })
  if (Array.from(prompt).length < 30) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格 prompt 太短', { field: 'style.prompt' })
  }
  const bestFor = Array.isArray(rec.bestFor)
    ? rec.bestFor
        .map((item) => String(item).trim())
        .filter((item) => /^[a-z]{3,10}$/.test(item))
        .slice(0, BEST_FOR_MAX)
    : []
  return {
    id,
    name,
    tagline,
    prompt,
    bestFor: bestFor.length ? bestFor : ['cover', 'content', 'detail'],
    source: 'reference',
    palette: clip(rec.palette, 200),
    fonts: clip(rec.fonts, 120),
    composition: clip(rec.composition, 200),
    decoration: clip(rec.decoration, 120),
    mood: clip(rec.mood, 80),
    createdAt: Number.isFinite(Number(rec.createdAt)) ? Number(rec.createdAt) : Date.now()
  }
}

export interface ImageStylesStore {
  isEnabled(): boolean
  list(): Promise<LearnedImageStyle[]>
  /** 新增/覆盖（同 id 覆盖）；返回最新列表 */
  save(input: unknown): Promise<LearnedImageStyle[]>
  remove(id: string): Promise<LearnedImageStyle[]>
}

export function createImageStylesStore(options: ImageStylesOptions): ImageStylesStore {
  const { kv, logger } = options
  // 串行化读-改-写：宿主 KV 只保证单次写原子，不保证两次 save 的 read→write 不交错；
  // 并发的「学风格保存」会互相覆盖（对抗审查 F16）。队列失败也要继续放行后续任务。
  let writeChain: Promise<unknown> = Promise.resolve()
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => undefined)
    return next
  }
  async function readAll(strict: boolean): Promise<LearnedImageStyle[]> {
    if (!kv) {
      if (strict) {
        throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持本地风格库', {
          reason: 'plugin-kv-unavailable'
        })
      }
      return []
    }
    let raw: string | null
    try {
      raw = await kv.get(IMAGE_STYLES_KEY)
    } catch {
      if (strict) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '读取风格库失败，已拒绝修改（避免覆盖）', {
          reason: 'image-styles-read-failed'
        })
      }
      return []
    }
    if (!raw) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      if (strict) {
        throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '风格库数据损坏，已拒绝修改', {
          reason: 'image-styles-corrupt'
        })
      }
      return []
    }
    if (!Array.isArray(parsed)) {
      if (strict) {
        throw new AppError(ERROR_CODES.FILE_PARSE_ERROR, '风格库数据损坏，已拒绝修改', {
          reason: 'image-styles-corrupt'
        })
      }
      return []
    }
    const out: LearnedImageStyle[] = []
    for (const item of parsed) {
      try {
        out.push(normalizeStyle(item))
      } catch {
        /* 单条坏数据跳过：风格库是增强能力，不能因一条坏数据整库不可用 */
      }
    }
    return out.slice(-IMAGE_STYLES_MAX)
  }

  /** 展示用：读失败按空数组（不影响内置 12 个风格） */
  async function list(): Promise<LearnedImageStyle[]> {
    return readAll(false)
  }

  /** 写前读：读失败/损坏必须抛错，不能把空列表写回去覆盖用户风格库（对抗复核新问题） */
  async function readForWrite(): Promise<LearnedImageStyle[]> {
    return readAll(true)
  }

  async function write(styles: LearnedImageStyle[]): Promise<LearnedImageStyle[]> {
    if (!kv) {
      throw new AppError(ERROR_CODES.SETUP_REQUIRED, '当前环境不支持本地风格库', {
        reason: 'plugin-kv-unavailable'
      })
    }
    await kv.set(IMAGE_STYLES_KEY, JSON.stringify(styles))
    return styles
  }

  async function save(input: unknown): Promise<LearnedImageStyle[]> {
    const style = normalizeStyle(input)
    return serialize(async () => {
      const current = await readForWrite()
      const next = current.filter((item) => item.id !== style.id)
      next.push(style)
      logger?.(`[images] 保存学到风格 ${style.id}（共 ${next.length} 个）`)
      return write(next.slice(-IMAGE_STYLES_MAX))
    })
  }

  async function remove(id: string): Promise<LearnedImageStyle[]> {
    const target = String(id ?? '').trim()
    if (!STYLE_ID_RE.test(target)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '风格 id 非法', { field: 'id' })
    }
    return serialize(async () => {
      const current = await readForWrite()
      return write(current.filter((item) => item.id !== target))
    })
  }

  return { isEnabled: () => kv !== null, list, save, remove }
}
