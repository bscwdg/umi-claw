// plugins/marketing/domain/coverImages.ts —— 「只出封面」资产记录 + 保留策略
//
// 为什么需要：内容中心的普通配图有 contentId，生成成功后写「内容 → 图片」索引，删内容/删商家
// 时按索引级联清 `assets/<runId>/`；而封面工作室刻意**不建内容记录、不传 contentId**，所以
// `assets/cover-*` 没有任何索引，删除链路永远够不着它，只会越积越多（终审登记的已知限制）。
//
// 这里的做法（不改「只出封面」的产品口径）：
//   1) 封面生成成功后单独记一条「封面记录」（runId / 时间 / 逐页提示词 / 首图路径）；
//   2) 保留策略：最多 COVER_IMAGES_MAX 次、最多 COVER_IMAGE_MAX_AGE_MS 天，超出的记录连同
//      `assets/cover-*` 目录一起删；
//   3) 启动时清扫：只认 `cover-*` 前缀的目录，未被记录引用的（崩溃/旧版本残留）且超过
//      COVER_ORPHAN_MIN_AGE_MS 的删掉；内容配图的 `img-*` 目录永不触碰。
//
// 边界：纯 Node（不 import electron），kv / fs / 时钟可注入，便于验收直接打真源码。
// 封面记录不是内容索引：它只服务「清理与容量上限」，不进内容列表、不做历史回显（后续可加）。

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'

/** 插件 KV 单键（整张封面记录表；容量上限 20 条，值很小） */
export const COVER_IMAGES_KV_KEY = 'cover-images:v1'
/** 最多保留多少次封面生成（1–4 张/次） */
export const COVER_IMAGES_MAX = 20
/** 记录最长保留时间（30 天）；超龄记录在生成或启动清扫时删 */
export const COVER_IMAGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/**
 * 未被记录引用的封面目录，至少留多久才允许清扫。
 * 为什么不是立刻清：生成落盘与「写记录」之间有极短窗口，进程恰好被杀会留下「图在、记录没写」；
 * 留一个时间窗再清，避免把用户还没看到的结果秒删。
 */
export const COVER_ORPHAN_MIN_AGE_MS = 6 * 60 * 60 * 1000
/** 单条提示词入库上限（4 张 × 2k 字符 ≈ 8KB，KV 值可控） */
export const COVER_PROMPT_MAX = 2_000
/**
 * 封面 runId 形状：`cover-<base36 时间>-<base36 随机>`（见 ui/coverStudio.ts 的 createCoverRunId）。
 * 清扫只认这个前缀，内容配图的 `img-*` 一律不碰。
 */
export const COVER_RUN_ID_RE = /^cover-[a-z0-9]+-[a-z0-9]+$/

export interface CoverImageRecord {
  runId: string
  createdAt: number
  /** 逐页提示词（点击「用这组词重出」/排障时用；不是渲染端强需求） */
  prompts: string[]
  /** 首图相对 assets 根的路径（多张时按 runId 整目录删，不逐张记） */
  assetRel: string | null
  localPath: string | null
  /** 本次实际生成的张数（部分失败时可能少于请求张数） */
  count: number
}

export interface CoverImagesKvLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<void>
}

export interface CoverImagesOptions {
  /** 宿主插件 KV（未注入时记录/清扫功能自动关闭，只影响清理，不影响生成） */
  kv: CoverImagesKvLike | null
  /** `<dataDir>/plugins/marketing/assets` */
  assetsRoot: string
  now?: () => number
  /** 删目录（默认 fs.rmSync 递归；测试可注入记录） */
  removeDir?: (dir: string) => void
  logger?: (message: string) => void
}

export interface CoverImageInput {
  runId: string
  prompts?: string[]
  images?: Array<{ assetRel?: string | null; localPath?: string | null }>
}

export interface CoverSweepResult {
  /** 按保留策略删掉的记录数（目录一并删） */
  pruned: number
  /** 清扫掉的悬空 cover 目录数 */
  orphans: number
  /** 清扫过程中有失败（尽力而为，不抛） */
  failed: boolean
}

/** runId 是否封面专用（前缀/形状严格校验，拼路径前也能挡穿越） */
export function isCoverRunId(value: unknown): value is string {
  return typeof value === 'string' && COVER_RUN_ID_RE.test(value.trim())
}

/**
 * 这次生成是否该记「封面记录」：L1 真出图 + 没有 contentId（不建内容记录）+ runId 是封面形状。
 * 抽成纯函数给 IPC 层调用，验收不用起真 skill 也能锁判定方向。
 */
export function shouldRecordCover(input: {
  contentId?: string | null
  runId: string
  level: string
}): boolean {
  if (input?.level !== 'L1') return false
  const contentId = typeof input?.contentId === 'string' ? input.contentId.trim() : ''
  if (contentId) return false
  return isCoverRunId(input?.runId)
}

function clipPrompt(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, COVER_PROMPT_MAX) : ''
}

function normalizeRecord(value: unknown): CoverImageRecord | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  const runId = typeof rec.runId === 'string' ? rec.runId.trim() : ''
  if (!isCoverRunId(runId)) return null
  const createdAt = Number(rec.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null
  const prompts = Array.isArray(rec.prompts)
    ? rec.prompts.map((item) => clipPrompt(item)).filter((item) => item.length > 0)
    : []
  return {
    runId,
    createdAt,
    prompts,
    assetRel: typeof rec.assetRel === 'string' && rec.assetRel.trim() ? rec.assetRel.trim() : null,
    localPath: typeof rec.localPath === 'string' && rec.localPath.trim() ? rec.localPath.trim() : null,
    count: Number.isInteger(rec.count) && Number(rec.count) >= 0 ? Number(rec.count) : 0
  }
}

function sortNewestFirst(list: CoverImageRecord[]): CoverImageRecord[] {
  return [...list].sort((a, b) => b.createdAt - a.createdAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
}

export class CoverImagesStore {
  private readonly kv: CoverImagesKvLike | null
  private readonly assetsRoot: string
  private readonly now: () => number
  private readonly removeDir: (dir: string) => void
  private readonly logger?: (message: string) => void

  constructor(options: CoverImagesOptions) {
    if (!options || typeof options !== 'object' || !options.assetsRoot) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'CoverImagesStore 缺少 assetsRoot')
    }
    this.kv = options.kv ?? null
    this.assetsRoot = resolve(options.assetsRoot)
    this.now = options.now ?? (() => Date.now())
    this.removeDir =
      options.removeDir ??
      ((dir: string) => {
        rmSync(dir, { recursive: true, force: true })
      })
    this.logger = options.logger
  }

  isEnabled(): boolean {
    return this.kv !== null
  }

  /** 当前保留的封面记录（新→旧）；KV 缺失/损坏按空表（fail-open，不影响生成） */
  async list(): Promise<CoverImageRecord[]> {
    if (!this.kv) return []
    try {
      const raw = await this.kv.get(COVER_IMAGES_KV_KEY)
      if (!raw) return []
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return []
      const map = new Map<string, CoverImageRecord>()
      for (const item of parsed) {
        const rec = normalizeRecord(item)
        if (!rec) continue
        const previous = map.get(rec.runId)
        // 同 runId 只留最新的一条（理论上不会出现；坏数据时也不让列表重复）
        if (!previous || rec.createdAt > previous.createdAt) map.set(rec.runId, rec)
      }
      return sortNewestFirst([...map.values()])
    } catch (e) {
      this.logger?.(`[images] 封面记录读取失败（按空处理）：${(e as Error)?.message ?? e}`)
      return []
    }
  }

  /**
   * 记录一次封面生成并执行保留策略。
   * 顺序：先落 KV → 再删超限目录。这样 KV 写失败时不会先删文件；删目录失败也只是留到
   * 下次启动清扫，不会丢记录。
   */
  async add(input: CoverImageInput): Promise<CoverImageRecord[]> {
    const runId = typeof input?.runId === 'string' ? input.runId.trim() : ''
    if (!isCoverRunId(runId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '封面记录只接受 cover-* 的 runId', {
        field: 'runId',
        reason: 'not-cover-run'
      })
    }
    const images = Array.isArray(input?.images) ? input.images : []
    const first = images.find((img) => typeof img?.assetRel === 'string' && img.assetRel.trim())
    const record: CoverImageRecord = {
      runId,
      createdAt: this.now(),
      prompts: (Array.isArray(input?.prompts) ? input.prompts : [])
        .map((item) => clipPrompt(item))
        .filter((item) => item.length > 0)
        .slice(0, 4),
      assetRel: first?.assetRel?.trim() ?? null,
      localPath:
        (first?.localPath && first.localPath.trim()) ||
        (images.find((img) => typeof img?.localPath === 'string' && img.localPath.trim())?.localPath?.trim() ?? null),
      count: images.length
    }
    const current = await this.list()
    const { kept, dropped } = pruneByRetention([record, ...current.filter((item) => item.runId !== runId)], this.now())
    // 先写 KV（失败则整次记录放弃，不删任何目录）
    if (this.kv) await this.kv.set(COVER_IMAGES_KV_KEY, JSON.stringify(kept))
    for (const item of dropped) this.deleteRunDir(item.runId)
    if (dropped.length) {
      this.logger?.(`[images] 封面保留策略清理 ${dropped.length} 次（上限 ${COVER_IMAGES_MAX} 次 / ${Math.round(COVER_IMAGE_MAX_AGE_MS / 86_400_000)} 天）`)
    }
    return kept
  }

  /** 删除一次封面记录及其目录（供未来「封面历史」删除入口用；当前无 UI 调用） */
  async remove(runId: string): Promise<boolean> {
    if (!isCoverRunId(runId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '封面记录只接受 cover-* 的 runId', {
        field: 'runId',
        reason: 'not-cover-run'
      })
    }
    const current = await this.list()
    const next = current.filter((item) => item.runId !== runId)
    if (next.length === current.length) return false
    if (this.kv) await this.kv.set(COVER_IMAGES_KV_KEY, JSON.stringify(next))
    this.deleteRunDir(runId)
    return true
  }

  /**
   * 启动清扫：删超龄记录 + 删悬空 cover 目录。
   * 只扫 `assets/cover-*`，`img-*`（内容配图，有内容索引负责）不碰；全程尽力而为不抛。
   */
  async sweepOrphans(): Promise<CoverSweepResult> {
    const result: CoverSweepResult = { pruned: 0, orphans: 0, failed: false }
    if (!this.kv) return result
    let records: CoverImageRecord[] = []
    try {
      records = await this.list()
    } catch (e) {
      result.failed = true
      this.logger?.(`[images] 封面清扫：读记录失败，跳过（${(e as Error)?.message ?? e}）`)
      return result
    }
    // 1) 超龄记录剪枝（没有新生成时也要生效）
    const { kept, dropped } = pruneByRetention(records, this.now())
    if (dropped.length) {
      try {
        await this.kv.set(COVER_IMAGES_KV_KEY, JSON.stringify(kept))
        for (const item of dropped) this.deleteRunDir(item.runId)
        result.pruned = dropped.length
      } catch (e) {
        // 剪枝没落盘就不能继续扫悬空目录：KV 里这些记录还在，删了目录会变成「记录指向空目录」
        result.failed = true
        this.logger?.(`[images] 封面清扫：剪枝落盘失败，跳过悬空目录扫描（${(e as Error)?.message ?? e}）`)
        return result
      }
    }
    // 2) 悬空目录：不在记录里、且超过最小保留期
    const referenced = new Set(kept.map((item) => item.runId))
    let entries: string[] = []
    try {
      entries = readdirSync(this.assetsRoot)
    } catch {
      // assets 目录还不存在（从没生成过）：正常
      return result
    }
    const minAge = COVER_ORPHAN_MIN_AGE_MS
    for (const name of entries) {
      if (!isCoverRunId(name) || referenced.has(name)) continue
      const dir = resolve(this.assetsRoot, name)
      if (dirname(dir) !== this.assetsRoot) continue
      try {
        const stat = statSync(dir)
        if (!stat.isDirectory()) continue
        if (this.now() - stat.mtimeMs < minAge) continue
        this.removeDir(dir)
        result.orphans += 1
      } catch (e) {
        result.failed = true
        this.logger?.(`[images] 封面清扫失败 ${name}（${(e as Error)?.message ?? e}）`)
      }
    }
    if (result.orphans || result.pruned) {
      this.logger?.(`[images] 封面清扫：剪枝 ${result.pruned} 次、悬空目录 ${result.orphans} 个`)
    }
    return result
  }

  /** 删一个 runId 目录（带形状 + 直接子目录守卫；失败只记日志） */
  private deleteRunDir(runId: string): void {
    if (!isCoverRunId(runId)) return
    const dir = resolve(this.assetsRoot, runId)
    if (dirname(dir) !== this.assetsRoot) return
    if (!existsSync(dir)) return
    try {
      this.removeDir(dir)
    } catch (e) {
      this.logger?.(`[images] 封面目录删除失败 ${runId}（${(e as Error)?.message ?? e}）`)
    }
  }
}

/** 保留策略：按新→旧保留 MAX 条 / MAX_AGE 天内；返回被淘汰的记录（由调用方删目录） */
function pruneByRetention(
  list: CoverImageRecord[],
  now: number
): { kept: CoverImageRecord[]; dropped: CoverImageRecord[] } {
  const sorted = sortNewestFirst(list)
  const kept: CoverImageRecord[] = []
  const dropped: CoverImageRecord[] = []
  for (const item of sorted) {
    if (kept.length >= COVER_IMAGES_MAX || now - item.createdAt > COVER_IMAGE_MAX_AGE_MS) {
      dropped.push(item)
    } else {
      kept.push(item)
    }
  }
  return { kept, dropped }
}

export function createCoverImagesStore(options: CoverImagesOptions): CoverImagesStore {
  return new CoverImagesStore(options)
}
