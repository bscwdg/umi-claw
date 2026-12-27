// electron/main/character/builtinStickers.ts —— 内置许可表情包的首次播种与索引
//
// 为什么要播种而不是把 33 张图永远写死在代码里：
// 用户库仍复用现有 stickers/ + stickers.json 的发送/冷却/备份/编辑链路，避免再造一套
// 只读素材层；播种只做一次，标记记在角色 KV，单张删除后正常启动不会复活；全量 reset
// 会复位标记并按当前索引补齐缺失帧。
// 这里只接受 `stickers.v1.json` 中作者/许可明确为 codex-deepseek-pet 署名许可的条目，
// 资源文件在落库前会校验 sha256，防止打包产物被替换后仍冒充许可素材。

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sha256Bytes, STICKER_MAX_BYTES, type StickerStore } from './stickerStore'
import { FISH_KEYS, type CharacterKv } from './types'

export const BUILTIN_STICKER_LICENSE = '大肥鱼项目署名许可 1.0'
export const BUILTIN_STICKER_AUTHOR = 'YunYueSama'
export const BUILTIN_STICKER_SCHEMA = 'fish-builtin-stickers/1'

export interface BuiltinStickerEntry {
  id: string
  name: string
  emotion: string
  sourceEmotion: string
  file: string
  sha256: string
  context: string
  sourceAtlas: string
  sourceFrame: number
  sourceColumns: number
  tags: string[]
}

export interface BuiltinStickerManifest {
  schema: string
  version: number
  author: string
  license: string
  licenseFile: string
  sourceCommit: string
  source: string
  note: string
  stickers: BuiltinStickerEntry[]
}

export interface BuiltinStickerSeedResult {
  /** 本次遍历到、但标记里还没有的内置条目数 */
  pending: number
  /** 本次从资源导入并写好标题/情绪的 id */
  seeded: string[]
  /** 用户库里已有相同 sha256（或并发已出现）的 id */
  present: string[]
  /** 资源缺失/哈希不符/写入失败，未写入标记，下次启动重试 */
  failed: Array<{ id: string; reason: string }>
  total: number
}

export interface BuiltinStickerSeedOptions {
  store: StickerStore
  kv: CharacterKv
  /** resources/character 目录（personaSourceDir 的父目录） */
  characterDir: string
  logger?: (message: string) => void
}

interface StickerSeedMarker {
  version: number
  ids: string[]
}

const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/i
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.webp$/
const SHA256_HEX = /^[0-9a-f]{64}$/i

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function parseMarker(raw: string | null): StickerSeedMarker {
  if (!raw) return { version: 0, ids: [] }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; ids?: unknown }
    const version =
      typeof parsed.version === 'number' && Number.isFinite(parsed.version) && parsed.version >= 0
        ? Math.floor(parsed.version)
        : 0
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((id): id is string => typeof id === 'string' && SAFE_ID.test(id))
      : []
    return { version, ids: [...new Set(ids)] }
  } catch {
    return { version: 0, ids: [] }
  }
}

/**
 * 读并严格校验随包索引。这里抛错是故意的：调用方会降级为「不播种」，
 * 而不是把来源/许可不明的文件塞进用户表情库。
 */
export function readBuiltinStickerManifest(characterDir: string): BuiltinStickerManifest {
  const raw = readFileSync(join(characterDir, 'stickers.v1.json'), 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('内置表情索引不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('内置表情索引不是对象')
  }
  const src = parsed as Record<string, unknown>
  if (src.schema !== BUILTIN_STICKER_SCHEMA) throw new Error('内置表情索引 schema 不匹配')
  if (
    typeof src.version !== 'number' ||
    !Number.isInteger(src.version) ||
    src.version < 1
  ) {
    throw new Error('内置表情索引版本非法')
  }
  if (src.author !== BUILTIN_STICKER_AUTHOR) throw new Error('内置表情索引作者不在许可白名单')
  if (src.license !== BUILTIN_STICKER_LICENSE) throw new Error('内置表情索引许可不在白名单')
  if (!Array.isArray(src.stickers) || src.stickers.length === 0) {
    throw new Error('内置表情索引没有条目')
  }
  const ids = new Set<string>()
  const files = new Set<string>()
  const hashes = new Set<string>()
  const stickers: BuiltinStickerEntry[] = []
  for (const rawItem of src.stickers) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error('内置表情条目不是对象')
    }
    const item = rawItem as Record<string, unknown>
    if (!nonEmptyString(item.id) || !SAFE_ID.test(item.id)) throw new Error('内置表情 id 非法')
    if (!nonEmptyString(item.name)) throw new Error(`内置表情 ${item.id} 缺少名称`)
    if (!nonEmptyString(item.emotion) || !nonEmptyString(item.sourceEmotion)) {
      throw new Error(`内置表情 ${item.id} 缺少情绪`)
    }
    if (!nonEmptyString(item.file) || !SAFE_FILE.test(item.file)) {
      throw new Error(`内置表情 ${item.id} 文件非法`)
    }
    if (!nonEmptyString(item.sha256) || !SHA256_HEX.test(item.sha256)) {
      throw new Error(`内置表情 ${item.id} 缺少 sha256`)
    }
    if (
      typeof item.sourceFrame !== 'number' ||
      !Number.isInteger(item.sourceFrame) ||
      item.sourceFrame < 0 ||
      typeof item.sourceColumns !== 'number' ||
      !Number.isInteger(item.sourceColumns) ||
      item.sourceColumns < 1
    ) {
      throw new Error(`内置表情 ${item.id} 缺少帧来源`)
    }
    if (!nonEmptyString(item.context) || !nonEmptyString(item.sourceAtlas)) {
      throw new Error(`内置表情 ${item.id} 缺少上下文或图集`)
    }
    const id = item.id
    const file = item.file
    const hash = item.sha256.toLowerCase()
    if (ids.has(id)) throw new Error(`内置表情 id 重复：${id}`)
    if (files.has(file)) throw new Error(`内置表情文件重复：${file}`)
    if (hashes.has(hash)) throw new Error(`内置表情 sha256 重复：${id}`)
    ids.add(id)
    files.add(file)
    hashes.add(hash)
    const tags = Array.isArray(item.tags)
      ? item.tags.filter((tag): tag is string => nonEmptyString(tag))
      : []
    stickers.push({
      id,
      name: item.name.trim(),
      emotion: item.emotion.trim(),
      sourceEmotion: item.sourceEmotion.trim(),
      file,
      sha256: hash,
      context: item.context.trim(),
      sourceAtlas: item.sourceAtlas.trim(),
      sourceFrame: item.sourceFrame,
      sourceColumns: item.sourceColumns,
      tags
    })
  }
  return {
    schema: src.schema,
    version: src.version,
    author: src.author,
    license: src.license,
    licenseFile: typeof src.licenseFile === 'string' ? src.licenseFile : '',
    sourceCommit: typeof src.sourceCommit === 'string' ? src.sourceCommit : '',
    source: typeof src.source === 'string' ? src.source : '',
    note: typeof src.note === 'string' ? src.note : '',
    stickers
  }
}

function readMarker(ids: string[], version: number): string {
  return JSON.stringify({ version, ids: [...new Set(ids)].sort() })
}

/**
 * 把尚未播种的许可表情导入用户库。幂等且可重入：
 * - 标记里已有的 id 永远跳过，用户删除后不会复活；
 * - 用户库里已有同 sha256 时记为 present，不覆盖其标题/情绪；
 * - 失败条目写日志但不写标记，下次启动重试（元数据失败会先尝试撤销刚导入记录；
 *   update + remove 同时失败的磁盘级双失败会保留默认记录，登记为已知边界）。
 */
export async function seedBuiltinStickers(
  options: BuiltinStickerSeedOptions
): Promise<BuiltinStickerSeedResult> {
  const { store, kv, characterDir, logger } = options
  const manifest = readBuiltinStickerManifest(characterDir)
  const marker = parseMarker(await kv.get(FISH_KEYS.stickerSeed))
  const markerIds = new Set(marker.ids)
  const pending = manifest.stickers.filter((entry) => !markerIds.has(entry.id))
  const result: BuiltinStickerSeedResult = {
    pending: pending.length,
    seeded: [],
    present: [],
    failed: [],
    total: 0
  }

  if (!pending.length) {
    if (marker.version !== manifest.version) {
      await kv.set(FISH_KEYS.stickerSeed, readMarker(marker.ids, manifest.version))
    }
    result.total = (await store.list()).length
    return result
  }

  const existing = await store.list()
  const existingHashes = new Set(existing.map((record) => record.hash))
  const toImport: Array<{ entry: BuiltinStickerEntry; bytes: Buffer }> = []
  for (const entry of pending) {
    const path = join(characterDir, 'stickers', entry.file)
    try {
      const info = statSync(path)
      if (!info.isFile() || info.size > STICKER_MAX_BYTES) {
        result.failed.push({ id: entry.id, reason: '资源文件不存在或超过大小上限' })
        continue
      }
      const bytes = readFileSync(path)
      const hash = sha256Bytes(bytes)
      if (hash !== entry.sha256) {
        result.failed.push({ id: entry.id, reason: '资源文件 sha256 与索引不一致' })
        continue
      }
      if (existingHashes.has(hash)) {
        result.present.push(entry.id)
        continue
      }
      // 用已校验的字节交给 store，而不是再传路径：避免校验与二次读取之间被替换（TOCTOU）。
      toImport.push({ entry, bytes })
    } catch {
      result.failed.push({ id: entry.id, reason: '资源文件不可读' })
    }
  }

  if (toImport.length) {
    const importResult = await store.import({
      files: toImport.map((item) => ({
        name: item.entry.file,
        dataBase64: item.bytes.toString('base64')
      }))
    })
    const importedByHash = new Map(
      importResult.imported.map((record) => [record.hash, record] as const)
    )
    const after = await store.list()
    const afterHashes = new Set(after.map((record) => record.hash))
    for (const item of toImport) {
      const { entry } = item
      const imported = importedByHash.get(entry.sha256)
      if (imported) {
        try {
          await store.update(imported.id, {
            name: entry.name,
            emotion: entry.emotion,
            tags: entry.tags,
            enabled: true
          })
          result.seeded.push(entry.id)
        } catch (error) {
          // 元数据写失败时撤销刚导入的记录；否则下次会按 hash 视为 present，
          // 永远留下英文默认名/空情绪/空标签，与“失败重试”的契约相反。
          try {
            await store.remove(imported.id)
          } catch {
            /* update+remove 双失败：记录可能保留默认名/空情绪，登记为已知磁盘故障边界 */
          }
          result.failed.push({
            id: entry.id,
            reason: `写入表情元数据失败：${(error as Error)?.message ?? String(error)}`
          })
        }
        continue
      }
      if (afterHashes.has(entry.sha256)) {
        // 另一路并发导入/上一次失败后留下的同图记录：视为已经存在，避免重复。
        result.present.push(entry.id)
      } else {
        result.failed.push({ id: entry.id, reason: '导入表情库失败' })
      }
    }
  }

  result.total = (await store.list()).length
  const nextIds = [...markerIds, ...result.present, ...result.seeded]
  if (
    marker.version !== manifest.version ||
    nextIds.length !== marker.ids.length ||
    result.seeded.length > 0 ||
    result.present.length > 0
  ) {
    await kv.set(FISH_KEYS.stickerSeed, readMarker(nextIds, manifest.version))
  }
  if (result.seeded.length) {
    logger?.(`[character] 内置许可表情已载入 ${result.seeded.length} 张`)
  }
  if (result.failed.length) {
    logger?.(
      `[character] 内置表情载入失败 ${result.failed.length} 张（下次重试）：` +
        result.failed.slice(0, 3).map((item) => `${item.id}:${item.reason}`).join('；')
    )
  }
  return result
}
