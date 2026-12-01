// electron/main/character/petAppearance.ts —— 桌宠形象自定义（4.3 P4）
//
// 为什么需要它：内置 SVG 鱼的形象不可能让所有人满意；与其让 AI「画」，不如让用户直接导入自己的
// PNG/JPEG/WebP/GIF（动图会动）。这里只做**白名单栅格图**：不接 SVG（可带脚本）、限大小、按魔数
// 校验真实类型，文件落在 `<dataDir>/character/pet-appearance/`，元数据由调用方存 KV。
// 纯 Node（不 import electron），可直接单测。

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { CharacterError } from './types'

export const PET_APPEARANCE_MAX_BYTES = 8 * 1024 * 1024
export const PET_APPEARANCE_DIR = 'pet-appearance'
/** 六态槽位（与 FishState 的视觉状态一致）：每个槽位最多 1 张 */
export const APPEARANCE_STATES = ['idle', 'happy', 'sleepy', 'sulk', 'eat', 'caught'] as const
export type AppearanceState = (typeof APPEARANCE_STATES)[number]
/** 情绪槽位上限：最多 12 张（用户 2026-12 口径） */
export const APPEARANCE_EMOTION_MAX = 12
export const APPEARANCE_PACK_FILE = 'pack.json'

export type PetAppearanceMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface PetAppearanceMeta {
  /** 文件名（已消毒，落在 pet-appearance 目录内） */
  file: string
  mime: PetAppearanceMime
  importedAt: number
  bytes: number
}

export type PetAppearanceState =
  | { kind: 'builtin' }
  | { kind: 'image'; meta: PetAppearanceMeta; dataUrl: string }

/** 继承 CharacterError：IPC 信封才会透传 BAD_PAYLOAD/NOT_READY */
export class PetAppearanceError extends CharacterError {
  constructor(code: 'CHARACTER_BAD_PAYLOAD' | 'CHARACTER_NOT_READY', message: string) {
    super(code, message)
    this.name = 'CharacterError'
  }
}

/** 魔数嗅探：只认真正的栅格图，不信任客户端给的 mime/扩展名（SVG/HTML 一律拒绝）。
 * 按常见签名做完整校验（PNG 8 字节、GIF87a/89a、JPEG SOI、WebP RIFF+WEBP），属纵深防御。 */
export function sniffImageMime(buf: Buffer): PetAppearanceMime | null {
  if (buf.length < 12) return null
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  const gif = buf.toString('ascii', 0, 6)
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'
  const riff = buf.toString('ascii', 0, 4) === 'RIFF'
  const webp = buf.toString('ascii', 8, 12) === 'WEBP'
  if (riff && webp) return 'image/webp'
  return null
}

/** 文件名消毒：只留 basename 的安全字符，去掉 Windows 不接受的尾部点/空格，加时间戳防撞名 */
export function sanitizeAppearanceName(name: string, now: number): string {
  const raw = String(name ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.trim()
  const base = (raw || 'pet-image')
    .replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80)
  const safe = base || 'pet-image'
  return `${now}-${safe}`
}

/** 解码 base64（接受 data URL 前缀），失败/空/超限都拒绝。
 * 长度预检放在正则/解码之前：恶意 renderer 传超大串时不能先分配几倍内存再拒绝。 */
export function decodeAppearanceBase64(raw: string): Buffer {
  const text = String(raw ?? '')
  const withoutPrefix = text.replace(/^data:[^;]+;base64,/, '').trim()
  if (!withoutPrefix) throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '图片数据为空')
  const maxBase64Chars = Math.ceil(PET_APPEARANCE_MAX_BYTES / 3) * 4 + 8
  if (withoutPrefix.length > maxBase64Chars) {
    throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '图片过大（最多 8MB）')
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(withoutPrefix)) {
    throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '图片数据不是合法 base64')
  }
  const buf = Buffer.from(withoutPrefix, 'base64')
  if (buf.length <= 0) throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '图片数据为空')
  if (buf.length > PET_APPEARANCE_MAX_BYTES) {
    throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '图片过大（最多 8MB）')
  }
  return buf
}

/** 清空 pet-appearance 目录里的文件（保留 keep 指定的那一个；不递归、不越界） */
export function clearPetAppearanceDir(baseDir: string, keep: string | null = null): void {
  const dir = join(baseDir, PET_APPEARANCE_DIR)
  if (!existsSync(dir)) return
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (keep && name === keep) continue
    try {
      rmSync(join(dir, basename(name)), { force: true })
    } catch {
      /* 单个删除失败不影响其它 */
    }
  }
}

/** 校验 + 落盘；返回元数据（调用方负责存 KV） */
export function savePetAppearance(
  baseDir: string,
  input: { name: string; dataBase64: string; now: number }
): PetAppearanceMeta {
  const buf = decodeAppearanceBase64(input.dataBase64)
  const mime = sniffImageMime(buf)
  if (!mime) {
    throw new PetAppearanceError(
      'CHARACTER_BAD_PAYLOAD',
      '只支持 PNG / JPEG / WebP / GIF 图片（不支持 SVG）'
    )
  }
  const dir = join(baseDir, PET_APPEARANCE_DIR)
  mkdirSync(dir, { recursive: true })
  const file = sanitizeAppearanceName(input.name, input.now)
  writeFileSync(join(dir, file), buf)
  // 只清理「旧版单张」的旧文件：保留新文件、pack.json 与 pack 引用的槽位图（形象包不受影响）
  pruneLegacyFiles(baseDir, file)
  return { file, mime, importedAt: input.now, bytes: buf.length }
}

/** 读成 data URL 供渲染端展示；文件丢失/损坏返回内置形象 */
export function loadPetAppearance(baseDir: string, meta: PetAppearanceMeta | null): PetAppearanceState {
  if (!meta || !meta.file) return { kind: 'builtin' }
  // KV 可被本地编辑：mime 只接受白名单，避免被篡改成任意 MIME
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(meta.mime)) {
    return { kind: 'builtin' }
  }
  const abs = join(baseDir, PET_APPEARANCE_DIR, basename(meta.file))
  if (!existsSync(abs)) return { kind: 'builtin' }
  try {
    const size = statSync(abs).size
    if (size <= 0 || size > PET_APPEARANCE_MAX_BYTES) return { kind: 'builtin' }
    const buf = readFileSync(abs)
    if (buf.length <= 0 || buf.length > PET_APPEARANCE_MAX_BYTES) return { kind: 'builtin' }
    return { kind: 'image', meta, dataUrl: `data:${meta.mime};base64,${buf.toString('base64')}` }
  } catch {
    return { kind: 'builtin' }
  }
}

/** 删除旧版「单张整体形象」文件（只删 meta 指向的文件；不动形象包） */
export function removePetAppearanceFile(baseDir: string, meta: PetAppearanceMeta | null): void {
  if (!meta?.file) return
  const abs = join(baseDir, PET_APPEARANCE_DIR, basename(meta.file))
  try {
    rmSync(abs, { force: true })
  } catch {
    /* 已删除/权限问题都不阻断恢复默认 */
  }
}

// ── 形象包 v1（六态 6 张 + 情绪 ≤12 张，单图 ≤8MB）─────────────────────────────
//
// 为什么单独存 pack.json 而不是塞 KV：文件与元数据必须一起原子更新（导入/删除后立刻
// prune 孤儿文件）；KV 仍保留旧的「单张整体形象」（v1 兼容），pack 是新增的槽位能力。

export type AppearanceSlot =
  | { kind: 'state'; state: AppearanceState }
  | { kind: 'emotion'; emotion: string }

export interface AppearancePack {
  version: 1
  states: Partial<Record<AppearanceState, PetAppearanceMeta>>
  emotions: Record<string, PetAppearanceMeta>
}

export function emptyAppearancePack(): AppearancePack {
  return { version: 1, states: {}, emotions: {} }
}

/**
 * 情绪键校验：只允许中文/字母数字/下划线/连字符，长度 1–12；
 * 拒绝路径分隔符、Windows 非法字符、`.`/`..`、原型键；非法返回 ''（调用方报 BAD_PAYLOAD）。
 * 不做截断：截断会让两个不同长名碰撞覆盖。
 */
export function sanitizeAppearanceEmotion(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (!text || text.length > 12) return ''
  if (!/^[\w\u4e00-\u9fa5-]+$/.test(text)) return ''
  if (text === '.' || text === '..') return ''
  if (text === '__proto__' || text === 'constructor' || text === 'prototype') return ''
  return text
}

function isAppearanceState(raw: unknown): raw is AppearanceState {
  return typeof raw === 'string' && (APPEARANCE_STATES as readonly string[]).includes(raw)
}

function packFilePath(baseDir: string): string {
  return join(baseDir, PET_APPEARANCE_DIR, APPEARANCE_PACK_FILE)
}

function isSafeMeta(raw: unknown): raw is PetAppearanceMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const meta = raw as Partial<PetAppearanceMeta>
  return (
    typeof meta.file === 'string' &&
    Boolean(meta.file) &&
    typeof meta.mime === 'string' &&
    typeof meta.importedAt === 'number' &&
    typeof meta.bytes === 'number' &&
    Number.isFinite(meta.importedAt) &&
    Number.isFinite(meta.bytes)
  )
}

/** 读 pack.json；坏文件/坏条目一律丢弃（不崩），情绪超 12 条截断 */
export function readAppearancePack(baseDir: string): AppearancePack {
  const file = packFilePath(baseDir)
  if (!existsSync(file)) return emptyAppearancePack()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppearancePack>
    const pack = emptyAppearancePack()
    const states = raw?.states
    if (states && typeof states === 'object' && !Array.isArray(states)) {
      for (const state of APPEARANCE_STATES) {
        const meta = (states as Record<string, unknown>)[state]
        if (isSafeMeta(meta)) pack.states[state] = meta
      }
    }
    const emotions = raw?.emotions
    if (emotions && typeof emotions === 'object' && !Array.isArray(emotions)) {
      for (const [key, meta] of Object.entries(emotions as Record<string, unknown>)) {
        const emotion = sanitizeAppearanceEmotion(key)
        if (!emotion || !isSafeMeta(meta)) continue
        if (Object.keys(pack.emotions).length >= APPEARANCE_EMOTION_MAX) break
        pack.emotions[emotion] = meta
      }
    }
    return pack
  } catch {
    return emptyAppearancePack()
  }
}

function writeAppearancePack(baseDir: string, pack: AppearancePack): void {
  const dir = join(baseDir, PET_APPEARANCE_DIR)
  mkdirSync(dir, { recursive: true })
  const file = packFilePath(baseDir)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(pack, null, 2)}\n`, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    writeFileSync(file, readFileSync(tmp))
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** 只删除某个槽位替换/删除前的旧文件（不动旧版单张形象与其它槽位） */
function deleteSlotFile(baseDir: string, meta: PetAppearanceMeta | undefined): void {
  if (!meta?.file) return
  const abs = join(baseDir, PET_APPEARANCE_DIR, basename(meta.file))
  try {
    rmSync(abs, { force: true })
  } catch {
    /* 单文件删除失败不影响 pack 更新 */
  }
}
/** 槽位文件后缀（按魔数选，不信任客户端扩展名） */
function appearanceExt(mime: PetAppearanceMime): string {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/gif') return 'gif'
  return 'webp'
}

/** 导入某个槽位：校验大小/魔数 → 落盘 → 更新 pack.json → prune 旧文件 */
export function saveAppearanceSlot(
  baseDir: string,
  input: { slot: AppearanceSlot; name: string; dataBase64: string; now: number }
): AppearancePack {
  const buf = decodeAppearanceBase64(input.dataBase64)
  const mime = sniffImageMime(buf)
  if (!mime) {
    throw new PetAppearanceError(
      'CHARACTER_BAD_PAYLOAD',
      '只支持 PNG / JPEG / WebP / GIF 图片（不支持 SVG）'
    )
  }
  const slot = input.slot
  const pack = readAppearancePack(baseDir)
  let key = ''
  let previous: PetAppearanceMeta | undefined
  let emotionKey = ''
  if (slot.kind === 'state') {
    if (!isAppearanceState(slot.state)) {
      throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '未知的形象槽位')
    }
    key = `state-${slot.state}`
  } else {
    emotionKey = sanitizeAppearanceEmotion(slot.emotion)
    if (!emotionKey) {
      throw new PetAppearanceError(
        'CHARACTER_BAD_PAYLOAD',
        '情绪名不合法（1-12 个字符，只能中文/字母/数字/下划线/连字符）'
      )
    }
    if (
      !Object.prototype.hasOwnProperty.call(pack.emotions, emotionKey) &&
      Object.keys(pack.emotions).length >= APPEARANCE_EMOTION_MAX
    ) {
      throw new PetAppearanceError(
        'CHARACTER_BAD_PAYLOAD',
        `情绪形象最多 ${APPEARANCE_EMOTION_MAX} 张，请先删除再导入`
      )
    }
    key = `emotion-${emotionKey}`
  }
  const dir = join(baseDir, PET_APPEARANCE_DIR)
  mkdirSync(dir, { recursive: true })
  const file = `${key}-${sanitizeAppearanceName(input.name, input.now)}.${appearanceExt(mime)}`
  const abs = join(dir, file)
  // 纵深防御：即便 sanitize 被绕过，也绝不允许写到 pet-appearance 之外
  if (!abs.startsWith(dir + sep)) {
    throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '非法形象文件名')
  }
  writeFileSync(abs, buf)
  const meta: PetAppearanceMeta = { file, mime, importedAt: input.now, bytes: buf.length }
  if (slot.kind === 'state') {
    previous = pack.states[slot.state]
    pack.states[slot.state] = meta
  } else {
    previous = pack.emotions[emotionKey]
    pack.emotions[emotionKey] = meta
  }
  try {
    writeAppearancePack(baseDir, pack)
  } catch (error) {
    // pack 没写成功时不能留下没人引用的新图
    try {
      rmSync(abs, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  // 只删被替换的旧文件：旧版「单张整体形象」与其它槽位不受影响
  if (previous?.file && previous.file !== meta.file) deleteSlotFile(baseDir, previous)
  return pack
}

/** 删除某个槽位：先提交 pack 再删图；pack 写失败时不让 meta 指向已删文件 */
export function removeAppearanceSlot(baseDir: string, slot: AppearanceSlot): AppearancePack {
  const pack = readAppearancePack(baseDir)
  let previous: PetAppearanceMeta | undefined
  if (slot?.kind === 'state' && isAppearanceState(slot.state)) {
    previous = pack.states[slot.state]
    delete pack.states[slot.state]
  } else if (slot?.kind === 'emotion') {
    const emotionKey = sanitizeAppearanceEmotion(slot.emotion)
    if (!emotionKey) throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '情绪名不合法')
    previous = pack.emotions[emotionKey]
    delete pack.emotions[emotionKey]
  } else {
    throw new PetAppearanceError('CHARACTER_BAD_PAYLOAD', '未知的形象槽位')
  }
  writeAppearancePack(baseDir, pack)
  deleteSlotFile(baseDir, previous)
  return pack
}

/** 清空形象包：先写空 pack，再只删 pack 引用过的文件与 pack.json（不动旧单张整体形象） */
export function clearAppearancePack(baseDir: string): AppearancePack {
  const current = readAppearancePack(baseDir)
  const pack = emptyAppearancePack()
  writeAppearancePack(baseDir, pack)
  for (const meta of Object.values(current.states)) deleteSlotFile(baseDir, meta)
  for (const meta of Object.values(current.emotions)) deleteSlotFile(baseDir, meta)
  try {
    rmSync(join(baseDir, PET_APPEARANCE_DIR, APPEARANCE_PACK_FILE), { force: true })
  } catch {
    /* ignore */
  }
  return pack
}

export interface AppearanceSlotMetaView {
  name: string
  bytes: number
}

export interface AppearancePackView {
  /** 六态：有图返回元数据（dataUrl 由 previewSlot 懒加载），无图 null；键固定为 APPEARANCE_STATES */
  states: Record<AppearanceState, AppearanceSlotMetaView | null>
  /** 情绪槽位：按 pack 顺序，最多 12 个（dataUrl 由 previewSlot 懒加载） */
  emotions: Array<{ emotion: string } & AppearanceSlotMetaView>
}

/**
 * 渲染端视图：只返回槽位元数据（不暴露文件名/路径/dataUrl）。
 * 为什么不在 pack 里塞 dataUrl：6 态 + 12 情绪 × 8MB 最大 192MB，一次 IPC 会把主进程/渲染端拖死；
 * 预览走 previewSlot 按槽位懒加载。
 */
export function loadAppearancePackView(baseDir: string): AppearancePackView {
  const pack = readAppearancePack(baseDir)
  const states = {} as Record<AppearanceState, AppearanceSlotMetaView | null>
  for (const state of APPEARANCE_STATES) {
    const meta = pack.states[state]
    states[state] = meta ? { name: meta.file, bytes: meta.bytes } : null
  }
  const emotions = Object.keys(pack.emotions).map((emotion) => {
    const meta = pack.emotions[emotion]
    return { emotion, name: meta.file, bytes: meta.bytes }
  })
  return { states, emotions }
}

/** 单槽位预览（dataUrl）：按需调用，避免一次性把全部大图塞进 IPC */
export function previewAppearanceSlot(baseDir: string, slot: AppearanceSlot): string | null {
  const pack = readAppearancePack(baseDir)
  let meta: PetAppearanceMeta | undefined
  if (slot?.kind === 'state' && isAppearanceState(slot.state)) meta = pack.states[slot.state]
  else if (slot?.kind === 'emotion') meta = pack.emotions[sanitizeAppearanceEmotion(slot.emotion)]
  if (!meta) return null
  return loadSlotDataUrl(baseDir, meta)
}

function loadSlotDataUrl(baseDir: string, meta: PetAppearanceMeta): string | null {
  const loaded = loadPetAppearance(baseDir, meta)
  return loaded.kind === 'image' ? loaded.dataUrl : null
}

/** 清理旧版单张形象的旧文件（保留新单张 + pack.json + pack 引用的图） */
function pruneLegacyFiles(baseDir: string, keepFile: string): void {
  const dir = join(baseDir, PET_APPEARANCE_DIR)
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  const pack = readAppearancePack(baseDir)
  const keep = new Set<string>([APPEARANCE_PACK_FILE, basename(keepFile)])
  for (const meta of Object.values(pack.states)) if (meta?.file) keep.add(basename(meta.file))
  for (const meta of Object.values(pack.emotions)) if (meta?.file) keep.add(basename(meta.file))
  for (const name of names) {
    if (keep.has(name)) continue
    try {
      rmSync(join(dir, basename(name)), { force: true })
    } catch {
      /* 单个失败不影响导入 */
    }
  }
}