// plugins/marketing/domain/contentImages.ts —— 配图资产索引（M3c-1）
//
// 为什么需要一个索引：配图文件落在 `<dataDir>/plugins/marketing/assets/<runId>/`，但渲染端
// 只拿到「本次响应」里的路径。刷新页面/重开内容后，图还在盘上却没人知道它属于哪条内容，
// 于是既看不到历史配图，删内容也不会清图（孤儿目录越积越多）。
//
// 为什么不加表：加 `content_images` 表要同步 db-worker 列白名单 / marketingSchema /
// MARKETING_TABLES（plugin.accept 有「11 张表」断言），成本与风险都高于收益。这里用插件 KV
// （宿主持久化、按插件命名空间隔离）做「内容 → 图片」索引，单条内容一个 key，删除内容时
// 级联删索引与文件目录。等真要按资产维度查询（比如素材库）再升级成表。
//
// 边界：纯 Node（不 import electron），kv / fs / 时钟全部注入，便于验收直接打真源码。

import { existsSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'
import { IMAGE_FINAL_PROMPT_MAX } from '../shared/promptText'

/** 单条内容最多保留多少张配图索引（防止 KV 值无限长） */
export const CONTENT_IMAGES_MAX = 60
/** 单条历史记录的提示词上限：与生图确认页 textarea 共用同一常量，避免入库即截断 */
export const CONTENT_IMAGE_PROMPT_MAX = IMAGE_FINAL_PROMPT_MAX

/** runId 白名单：它会拼进文件路径（删除目录时尤其要防穿越） */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const KEY_PREFIX = 'content-images:'

export interface ContentImageRecord {
  id: string
  projectId: string
  contentId: string
  /** 生成时用的 runId（= assets 下的目录名） */
  runId: string
  /** 相对 assets 根的可读路径（asset:read 用它） */
  assetRel: string
  localPath: string | null
  url: string
  prompt: string
  createdAt: number
}

export interface ContentImagesKvLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<void>
  /** 列键（删商家时按前缀清理；宿主 kv 已提供，测试可省略） */
  keys?(): Promise<string[]>
}

export interface ContentImagesOptions {
  /** 宿主插件 KV（未注入时索引功能自动关闭，只影响「历史配图」，不影响生成） */
  kv: ContentImagesKvLike | null
  /** `<dataDir>/plugins/marketing/assets` */
  assetsRoot: string
  now?: () => number
  /** 删目录（默认 fs.rmSync 递归；测试注入空实现避免动真盘） */
  removeDir?: (dir: string) => void
  exists?: (path: string) => boolean
  logger?: (message: string) => void
}

export interface ContentImageInput {
  runId: string
  /** run 级兜底提示词（逐张生成后由下方 prompts/promptIndex 覆盖） */
  prompt: string
  /**
   * 逐张提示词（与 images[].promptIndex 对齐）。
   * 为什么需要：一次生成 N 张、每张提示词可以不同；历史记录是「每张图一条」，
   * 只存 run 级第一条会让第 2/3 张的「用此提示词」拿错词。
   */
  prompts?: string[]
  images: Array<{ assetRel: string | null; localPath: string | null; url: string; promptIndex?: number }>
}

/** projectId/contentId 白名单：它们会拼进 KV 键，避免 `a:b` 之类碰撞与超长键 */
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/

function keyOf(projectId: string, contentId: string): string {
  return `${KEY_PREFIX}${projectId}:${contentId}`
}

function requireId(value: unknown, field: string): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `缺少 ${field}`, { field })
  if (!ID_RE.test(id)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 非法（只允许字母数字与 ._-）`, { field })
  }
  return id
}

export class ContentImagesStore {
  private readonly kv: ContentImagesKvLike | null
  private readonly assetsRoot: string
  private readonly now: () => number
  private readonly removeDir: (dir: string) => void
  private readonly exists: (path: string) => boolean
  private readonly logger?: (message: string) => void

  constructor(options: ContentImagesOptions) {
    this.kv = options.kv ?? null
    this.assetsRoot = resolve(options.assetsRoot)
    this.now = options.now ?? (() => Date.now())
    this.removeDir =
      options.removeDir ??
      ((dir: string) => {
        rmSync(dir, { recursive: true, force: true })
      })
    this.exists = options.exists ?? ((path: string) => existsSync(path))
    this.logger = options.logger
  }

  isEnabled(): boolean {
    return this.kv !== null
  }

  /** 某条内容的历史配图（按时间正序；KV 读坏按空处理，不影响生成） */
  async list(projectId: string, contentId: string): Promise<ContentImageRecord[]> {
    const pid = requireId(projectId, 'projectId')
    const cid = requireId(contentId, 'contentId')
    if (!this.kv) return []
    try {
      const raw = await this.kv.get(keyOf(pid, cid))
      if (!raw) return []
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed
        .filter((item): item is ContentImageRecord => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          ...item,
          projectId: pid,
          contentId: cid
        }))
    } catch (e) {
      this.logger?.(`[images] 读索引失败（按空处理）：${(e as Error)?.message ?? e}`)
      return []
    }
  }

  /** 生成成功后落索引；返回本次新增记录（KV 不可用时返回空数组，不抛） */
  async add(projectId: string, contentId: string, input: ContentImageInput): Promise<ContentImageRecord[]> {
    const pid = requireId(projectId, 'projectId')
    const cid = requireId(contentId, 'contentId')
    const runId = typeof input?.runId === 'string' ? input.runId.trim() : ''
    if (!RUN_ID_RE.test(runId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'runId 非法', { field: 'runId' })
    }
    const prompt = typeof input?.prompt === 'string' ? input.prompt.slice(0, CONTENT_IMAGE_PROMPT_MAX) : ''
    const promptList = (Array.isArray(input?.prompts) ? input.prompts : []).map((item) =>
      // 保留位置、不 filter：空串被挤掉会让后续下标整体前移，promptIndex 取词就会错位
      typeof item === 'string' ? item.slice(0, CONTENT_IMAGE_PROMPT_MAX) : ''
    )
    const images = Array.isArray(input?.images) ? input.images : []
    const createdAt = this.now()
    const fresh: ContentImageRecord[] = []
    images.forEach((img, index) => {
      const assetRel = typeof img?.assetRel === 'string' ? img.assetRel : ''
      const url = typeof img?.url === 'string' ? img.url : ''
      // 只索引「能回显」的资产：有受控相对路径；没有就只剩远程链接，意义不大
      if (!assetRel) return
      // 每张图存自己的提示词：优先用 promptIndex 对齐逐张提示词，缺省才回落 run 级 prompt。
      // 部分失败时 result.images 只含成功图，按成功顺序取词会错位，必须用原始下标（promptIndex）。
      const promptIndex = Number.isInteger(img?.promptIndex) ? Number(img!.promptIndex) : index
      // 空串按「该位置没有词」处理，回落 run 级兜底（不能把空串写进历史）
      const ownPrompt = promptList[promptIndex] || prompt
      fresh.push({
        id: `${runId}#${index}`,
        projectId: pid,
        contentId: cid,
        runId,
        assetRel,
        localPath: typeof img?.localPath === 'string' ? img.localPath : null,
        url,
        prompt: ownPrompt,
        createdAt
      })
    })
    if (!fresh.length || !this.kv) return fresh
    const previous = await this.list(pid, cid)
    const merged = previous.concat(fresh)
    const kept = merged.slice(-CONTENT_IMAGES_MAX)
    // 被 cap 挤掉的最旧记录如果仍是某个 runId 的唯一引用，必须连目录一起删：
    // 否则「cap 截断」会系统性地制造孤儿目录（审查 R2）。
    const dropped = merged.slice(0, Math.max(0, merged.length - kept.length))
    if (dropped.length) {
      const keptRunIds = new Set(kept.map((item) => item.runId))
      const orphanRunIds = new Set(
        dropped.map((item) => item.runId).filter((rid) => typeof rid === 'string' && !keptRunIds.has(rid))
      )
      for (const runId of orphanRunIds) this.removeRunDir(runId)
    }
    await this.kv.set(keyOf(pid, cid), JSON.stringify(kept))
    return fresh
  }

  /**
   * 删除内容的级联：先删索引，再删对应 assets/<runId> 目录（同一个 runId 可能有多张图）。
   * 文件删失败不阻塞内容删除（用户意图是删内容，残留文件交给后续清理）。
   */
  async removeForContent(projectId: string, contentId: string): Promise<{ records: number; dirs: number }> {
    const pid = requireId(projectId, 'projectId')
    const cid = requireId(contentId, 'contentId')
    if (!this.kv) return { records: 0, dirs: 0 }
    const records = await this.list(pid, cid)
    await this.kv.set(keyOf(pid, cid), null)
    const runIds = new Set(
      records.map((item) => item.runId).filter((rid): rid is string => typeof rid === 'string' && RUN_ID_RE.test(rid))
    )
    let dirs = 0
    for (const runId of runIds) {
      if (this.removeRunDir(runId)) dirs += 1
    }
    return { records: records.length, dirs }
  }

  /**
   * 删商家的级联：按 KV 前缀清掉该商家所有内容的索引与目录。
   * 之前只处理「删内容」，删商家会留下整棵 assets 与死键（审查 R2）。
   */
  async removeForProject(projectId: string): Promise<{ contents: number; records: number; dirs: number }> {
    const pid = requireId(projectId, 'projectId')
    if (!this.kv?.keys) return { contents: 0, records: 0, dirs: 0 }
    const prefix = `${KEY_PREFIX}${pid}:`
    let contents = 0
    let records = 0
    let dirs = 0
    for (const key of await this.kv.keys()) {
      if (!key.startsWith(prefix)) continue
      const contentId = key.slice(prefix.length)
      if (!ID_RE.test(contentId)) continue
      const removed = await this.removeForContent(pid, contentId)
      contents += 1
      records += removed.records
      dirs += removed.dirs
    }
    return { contents, records, dirs }
  }

  /** 删一个 runId 目录（带前缀守卫）；返回是否真的删了 */
  private removeRunDir(runId: string): boolean {
    if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return false
    const dir = resolve(join(this.assetsRoot, runId))
    // 目录守卫：只允许删 assets 根之下的 runId 目录
    if (dir === this.assetsRoot || !dir.startsWith(this.assetsRoot + sep)) return false
    try {
      if (!this.exists(dir)) return false
      this.removeDir(dir)
      return true
    } catch (e) {
      this.logger?.(`[images] 删除资产目录失败（忽略）：${runId} ${(e as Error)?.message ?? e}`)
      return false
    }
  }
}

export function createContentImagesStore(options: ContentImagesOptions): ContentImagesStore {
  return new ContentImagesStore(options)
}
