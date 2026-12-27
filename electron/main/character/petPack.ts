// electron/main/character/petPack.ts —— Codex V1/V2 动画宠物包（用户本机导入）
//
// Codex 宠物包只有 pet.json + spritesheet.webp：
//   V1 1536x1872（8x9，192x208/格），spriteVersionNumber 省略或 1；
//   V2 1536x2288（8x11，192x208/格），spriteVersionNumber 必须为 2。
// 这里只做本机导入/校验/存储，不把用户包写进安装包；纯 Node，可直接单测。
// 官方契约参考：https://github.com/gmskywalker/codex-pet-creation-guide

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { CHARACTER_ERROR_CODES, CharacterError } from './types'
import { sniffImageMime, type PetAppearanceMime } from './petAppearance'

export const PET_PACK_DIR = 'pet-packs'
export const PET_PACK_MANIFEST = 'pet.json'
export const PET_PACK_MAX_BYTES = 20 * 1024 * 1024
export const PET_PACK_MAX_MANIFEST_BYTES = 64 * 1024
const PET_IMPORT_TEMP_TTL_MS = 10 * 60_000
export const CODEX_PET_COLUMNS = 8
export const CODEX_PET_CELL_WIDTH = 192
export const CODEX_PET_CELL_HEIGHT = 208

export type CodexPetVersion = 1 | 2
export type PetPackMime = Extract<PetAppearanceMime, 'image/png' | 'image/webp'>

export interface PetPackManifest {
  id: string
  displayName: string
  description: string
  spriteVersionNumber: CodexPetVersion
  /** 归一化后的安全文件名；导入前可能为空（未写/PetX 默认 spritesheet.webp） */
  spritesheetPath: string
  author?: string
  license?: string
}

export interface PetPackView {
  id: string
  displayName: string
  description: string
  spriteVersionNumber: CodexPetVersion
  spritesheetPath: string
  bytes: number
  importedAt: number
  author?: string
  license?: string
}

export interface ActivePetPackView extends PetPackView {
  mime: PetPackMime
  dataUrl: string
}

export interface PetPackListView {
  packs: PetPackView[]
  activeId: string | null
}

export interface PetPackImportResult extends PetPackListView {
  pack: PetPackView
}

function bad(message: string): never {
  throw new CharacterError(CHARACTER_ERROR_CODES.BAD_PAYLOAD, message)
}

/** Windows 记事本/旧工具常写 UTF-8 BOM；官方校验器按 utf-8-sig 读，这里保持一致。 */
function parsePackJson(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}

function hasWindowsReservedStem(name: string): boolean {
  const stem = name.split('.')[0]?.trim().toLowerCase() ?? ''
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/.test(stem)
}

export function isSafePetPackId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= 64 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) &&
    !raw.includes('..') &&
    !raw.endsWith('.') &&
    !hasWindowsReservedStem(raw)
  )
}

function isSafeSpritePath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const name = raw.trim()
  if (!name || name.length > 200) return false
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return false
  if (name === '.' || name === '..' || name.endsWith('.') || name.endsWith(' ')) return false
  if (hasWindowsReservedStem(name)) return false
  if (basename(name) !== name) return false
  const lower = name.toLowerCase()
  return lower.endsWith('.webp') || lower.endsWith('.png')
}

function clipText(raw: unknown, max: number, fallback = ''): string {
  if (typeof raw !== 'string') return fallback
  const text = raw.trim().replace(/\u0000/g, '')
  return text.slice(0, max)
}

/** pet.json → 严格白名单结构。未知字段丢弃，长度夹紧；id/路径/版本不合法直接拒绝。 */
export function validatePetPackManifest(raw: unknown): PetPackManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('pet.json 必须是对象')
  const input = raw as Record<string, unknown>
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!isSafePetPackId(id)) {
    bad('宠物包 id 不合法（1-64 位字母/数字/._-，以字母或数字开头，不能含路径）')
  }
  let version: CodexPetVersion = 1
  if (input.spriteVersionNumber !== undefined && input.spriteVersionNumber !== null) {
    if (input.spriteVersionNumber === 2) version = 2
    else if (input.spriteVersionNumber === 1) version = 1
    else bad('spriteVersionNumber 只能是 1 或 2')
  }
  let spritePath = ''
  if (input.spritesheetPath !== undefined && input.spritesheetPath !== null) {
    if (!isSafeSpritePath(input.spritesheetPath)) {
      bad('spritesheetPath 只能是同一目录下的 .webp / .png 文件名，不能含路径')
    }
    spritePath = input.spritesheetPath.trim()
  }
  return {
    id,
    displayName: clipText(input.displayName, 80, id) || id,
    description: clipText(input.description, 200),
    spriteVersionNumber: version,
    spritesheetPath: spritePath,
    ...(typeof input.author === 'string' && input.author.trim()
      ? { author: clipText(input.author, 80) }
      : {}),
    ...(typeof input.license === 'string' && input.license.trim()
      ? { license: clipText(input.license, 80) }
      : {})
  }
}

export function codexExpectedDimensions(version: CodexPetVersion): {
  width: number
  height: number
  rows: number
} {
  return version === 2
    ? { width: 1536, height: 2288, rows: 11 }
    : { width: 1536, height: 1872, rows: 9 }
}

/** 读取 PNG / WebP 的实际像素尺寸（只认真实文件头，不解码像素）。 */
export function readCodexImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null
  const mime = sniffImageMime(buf)
  if (mime === 'image/png') {
    if (buf.toString('ascii', 12, 16) !== 'IHDR') return null
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (mime !== 'image/webp') return null
  // WebP 的 VP8X / VP8 / VP8L 都可能出现在 chunk 流里；逐个找尺寸头。
  let offset = 12
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const data = offset + 8
    if (
      (fourcc === 'VP8X' && data + 10 > buf.length) ||
      (fourcc === 'VP8 ' && data + 10 > buf.length) ||
      (fourcc === 'VP8L' && data + 5 > buf.length)
    ) {
      return null
    }
    if (fourcc === 'VP8X' && data + 10 <= buf.length) {
      const width = 1 + buf.readUIntLE(data + 4, 3)
      const height = 1 + buf.readUIntLE(data + 7, 3)
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (fourcc === 'VP8 ' && data + 10 <= buf.length) {
      // VP8 keyframe 起始码是字节 9d 01 2a；不能用 ASCII 字符串比较（会变成控制字符）。
      if (buf[data + 3] !== 0x9d || buf[data + 4] !== 0x01 || buf[data + 5] !== 0x2a) return null
      const width = buf.readUInt16LE(data + 6) & 0x3fff
      const height = buf.readUInt16LE(data + 8) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (fourcc === 'VP8L' && data + 5 <= buf.length) {
      if (buf[data] !== 0x2f) return null
      const bits = buf.readUInt32LE(data + 1)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >>> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : null
    }
    const next = data + size + (size & 1)
    if (next <= offset) return null
    offset = next
  }
  return null
}

function readFileHead(file: string, maxBytes = 16 * 1024): Buffer {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const read = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function safePackRoot(baseDir: string): string {
  return resolve(join(baseDir, PET_PACK_DIR))
}

function safePackDir(baseDir: string, id: string): string {
  if (!isSafePetPackId(id)) bad('宠物包 id 不合法')
  const root = safePackRoot(baseDir)
  const dir = resolve(join(root, id))
  if (dir !== join(root, id) || !dir.startsWith(root + sep)) bad('宠物包路径越界')
  return dir
}

function safeSpriteFile(dir: string, name: string): string {
  if (!isSafeSpritePath(name)) bad('宠物包图集文件名不合法')
  const root = resolve(dir)
  const file = resolve(join(root, name))
  if (file !== join(root, name) || !file.startsWith(root + sep)) bad('宠物包图集路径越界')
  return file
}

function expectedFromVersion(version: CodexPetVersion): { width: number; height: number } {
  const expected = codexExpectedDimensions(version)
  return { width: expected.width, height: expected.height }
}

function assertImageDimensions(
  buf: Buffer,
  version: CodexPetVersion,
  label: string
): PetPackMime {
  const mime = sniffImageMime(buf)
  if (mime !== 'image/png' && mime !== 'image/webp') {
    bad(`${label}只支持 PNG / WebP 图集`)
  }
  const dimensions = readCodexImageDimensions(buf)
  if (!dimensions) bad(`${label}无法读取图集尺寸`)
  const expected = expectedFromVersion(version)
  if (dimensions.width !== expected.width || dimensions.height !== expected.height) {
    bad(
      `${label}尺寸必须是 ${expected.width}x${expected.height}（V${version}，8 列 × ${version === 2 ? 11 : 9} 行），实际 ${dimensions.width}x${dimensions.height}`
    )
  }
  return mime
}

function readSourceManifest(sourcePath: string): {
  dir: string
  manifestPath: string
  manifest: PetPackManifest
} {
  const rawPath = String(sourcePath ?? '').trim()
  if (!rawPath) bad('缺少宠物包路径')
  const source = resolve(rawPath)
  let info
  try {
    info = lstatSync(source)
  } catch {
    bad('找不到宠物包文件或文件夹')
  }
  let dir = ''
  let manifestPath = ''
  if (info.isDirectory()) {
    dir = source
    manifestPath = join(dir, PET_PACK_MANIFEST)
  } else if (info.isFile() && basename(source).toLowerCase() === PET_PACK_MANIFEST) {
    dir = dirname(source)
    manifestPath = source
  } else {
    bad('请选择宠物包文件夹，或其中的 pet.json')
  }
  let manifestInfo
  try {
    manifestInfo = lstatSync(manifestPath)
  } catch {
    bad('宠物包缺少 pet.json')
  }
  if (!manifestInfo.isFile() || manifestInfo.size <= 0 || manifestInfo.size > PET_PACK_MAX_MANIFEST_BYTES) {
    bad('pet.json 为空、不是文件或超过 64KB')
  }
  let parsed: unknown
  try {
    parsed = parsePackJson(readFileSync(manifestPath, 'utf8'))
  } catch {
    bad('pet.json 不是合法 JSON')
  }
  return { dir, manifestPath, manifest: validatePetPackManifest(parsed) }
}

function findSourceSprite(dir: string, manifest: PetPackManifest): { name: string; file: string } {
  const candidates = manifest.spritesheetPath
    ? [manifest.spritesheetPath]
    : ['spritesheet.webp', 'spritesheet.png']
  for (const name of candidates) {
    try {
      const file = safeSpriteFile(dir, name)
      const info = lstatSync(file)
      if (info.isFile()) return { name, file }
    } catch {
      /* 继续找下一个候选；路径/文件问题在最终错误里统一提示 */
    }
  }
  bad('宠物包缺少 spritesheet.webp（或 manifest 指定的 .webp/.png 图集）')
}

function readPackViewFromDir(dir: string): PetPackView | null {
  try {
    // listPetPacks 只读目录项；active 读取同样必须拒绝 junction/符号链接，避免把外部图集读进来。
    if (!lstatSync(dir).isDirectory()) return null
    if (!lstatSync(dirname(dir)).isDirectory()) return null
    const manifestPath = join(dir, PET_PACK_MANIFEST)
    const manifestInfo = lstatSync(manifestPath)
    if (!manifestInfo.isFile() || manifestInfo.size <= 0 || manifestInfo.size > PET_PACK_MAX_MANIFEST_BYTES) {
      return null
    }
    const manifest = validatePetPackManifest(parsePackJson(readFileSync(manifestPath, 'utf8')))
    if (manifest.id !== basename(dir)) return null
    const spriteFile = safeSpriteFile(dir, manifest.spritesheetPath)
    const info = lstatSync(spriteFile)
    if (!info.isFile() || info.size <= 0 || info.size > PET_PACK_MAX_BYTES) return null
    const head = readFileHead(spriteFile)
    const mime = sniffImageMime(head)
    if (mime !== 'image/png' && mime !== 'image/webp') return null
    const dimensions = readCodexImageDimensions(head)
    const expected = expectedFromVersion(manifest.spriteVersionNumber)
    if (!dimensions || dimensions.width !== expected.width || dimensions.height !== expected.height) {
      return null
    }
    return {
      ...manifest,
      bytes: info.size,
      importedAt: statSync(dir).mtimeMs
    }
  } catch {
    return null
  }
}

/** 列表只返回元数据，不把 20MB 图集塞进 IPC。 */
export function listPetPacks(baseDir: string, activeId: string | null = null): PetPackListView {
  const root = safePackRoot(baseDir)
  if (!existsSync(root)) return { packs: [], activeId: null }
  try {
    if (!lstatSync(root).isDirectory()) return { packs: [], activeId: null }
  } catch {
    return { packs: [], activeId: null }
  }
  let names: string[] = []
  try {
    names = readdirSync(root)
  } catch {
    return { packs: [], activeId: null }
  }
  const packs: PetPackView[] = []
  for (const name of names) {
    if (!isSafePetPackId(name)) continue
    let info
    try {
      info = lstatSync(join(root, name))
    } catch {
      continue
    }
    if (!info.isDirectory()) continue
    const view = readPackViewFromDir(join(root, name))
    if (view) packs.push(view)
  }
  packs.sort((a, b) => b.importedAt - a.importedAt || a.id.localeCompare(b.id))
  const active = activeId && packs.some((pack) => pack.id === activeId) ? activeId : null
  return { packs, activeId: active }
}

/** 导入并校验一个 Codex 宠物包；同 id 不覆盖。 */
export function importPetPack(
  baseDir: string,
  sourcePath: string,
  now: number = Date.now()
): PetPackView {
  const { dir, manifest } = readSourceManifest(sourcePath)
  const sprite = findSourceSprite(dir, manifest)
  const spriteInfo = lstatSync(sprite.file)
  if (spriteInfo.size <= 0 || spriteInfo.size > PET_PACK_MAX_BYTES) {
    bad(`图集大小必须在 1 字节到 ${Math.round(PET_PACK_MAX_BYTES / 1024 / 1024)}MB 之间`)
  }
  const imageBytes = readFileSync(sprite.file)
  if (imageBytes.length > PET_PACK_MAX_BYTES) bad('图集超过 20MB')
  assertImageDimensions(imageBytes, manifest.spriteVersionNumber, '宠物包图集')
  const normalized: PetPackManifest = {
    ...manifest,
    spritesheetPath: sprite.name
  }
  const root = safePackRoot(baseDir)
  try {
    const rootInfo = lstatSync(root)
    if (!rootInfo.isDirectory()) bad('宠物包根目录必须是本机普通目录')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      if (error instanceof CharacterError) throw error
      bad('无法读取宠物包根目录')
    }
  }
  mkdirSync(root, { recursive: true })
  cleanupStaleImportDirs(root, now)
  const existing = readdirSync(root).map((name) => name.toLowerCase())
  if (existing.includes(normalized.id.toLowerCase())) {
    bad(`已存在 id 为「${normalized.id}」的宠物包，请先删除后再导入`)
  }
  const finalDir = safePackDir(baseDir, normalized.id)
  const tmpDir = join(
    root,
    `.import-${process.pid}-${now}-${Math.random().toString(36).slice(2)}`
  )
  try {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(
      join(tmpDir, PET_PACK_MANIFEST),
      `${JSON.stringify(normalized, null, 2)}\n`,
      'utf8'
    )
    writeFileSync(join(tmpDir, sprite.name), imageBytes)
    renameSync(tmpDir, finalDir)
  } catch (error) {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* 清理失败不覆盖原始错误 */
    }
    if (existsSync(finalDir)) bad(`已存在 id 为「${normalized.id}」的宠物包`)
    throw error
  }
  return { ...normalized, bytes: imageBytes.length, importedAt: now }
}

/** 进程崩溃/断电可能留下 .import-*；下次导入顺手回收，避免永久占盘。 */
function cleanupStaleImportDirs(root: string, now: number): void {
  let names: string[] = []
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith('.import-')) continue
    const dir = join(root, name)
    try {
      const info = lstatSync(dir)
      if (!info.isDirectory() || now - info.mtimeMs < PET_IMPORT_TEMP_TTL_MS) continue
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 回收失败不影响正常导入；不会误删仍在写入的年轻临时目录。 */
    }
  }
}

export function removePetPack(baseDir: string, id: string): void {
  if (!isSafePetPackId(id)) bad('宠物包 id 不合法')
  try {
    if (!lstatSync(safePackRoot(baseDir)).isDirectory()) return
  } catch {
    return
  }
  const dir = safePackDir(baseDir, id)
  let info
  try {
    info = lstatSync(dir)
  } catch {
    return
  }
  if (!info.isDirectory()) bad('宠物包路径不是目录')
  rmSync(dir, { recursive: true, force: true })
}

/** 只按「当前启用 id」读取图集；文件被删/损坏返回 null，让桌宠回退。 */
export function getActivePetPack(
  baseDir: string,
  activeId: string | null
): ActivePetPackView | null {
  if (!activeId || !isSafePetPackId(activeId)) return null
  const dir = safePackDir(baseDir, activeId)
  const view = readPackViewFromDir(dir)
  if (!view) return null
  try {
    const file = safeSpriteFile(dir, view.spritesheetPath)
    const info = lstatSync(file)
    if (!info.isFile() || info.size <= 0 || info.size > PET_PACK_MAX_BYTES) return null
    const bytes = readFileSync(file)
    if (bytes.length > PET_PACK_MAX_BYTES) return null
    const mime = assertImageDimensions(bytes, view.spriteVersionNumber, '宠物包图集')
    return { ...view, mime, dataUrl: `data:${mime};base64,${bytes.toString('base64')}` }
  } catch {
    return null
  }
}

export function petPackExists(baseDir: string, id: string): boolean {
  if (!isSafePetPackId(id)) return false
  return listPetPacks(baseDir, null).packs.some((pack) => pack.id === id)
}
