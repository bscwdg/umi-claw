// plugins/marketing/domain/imageExport.ts —— P2：批量导出「发布包」（图 + 文案 + 清单）
//
// 为什么先落文件夹而不是 zip：宿主没有 zip 依赖，发布包的目标是「用户拿去发」；
// 文件夹可直接在资源管理器里看/拖，后续要 zip 只在同一目录再加一步，不改变契约。
//
// 安全：projectId/contentId/runId/assetRel 全部白名单 + 解析后前缀校验（防 ../ 与绝对路径）；
// 只复制图片扩展名，只写固定文件名，不把用户文本拼进路径。

import { copyFile, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const RUN_ID_RE = /^img-[A-Za-z0-9._-]{1,80}$/
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i
const EXPORT_IMAGES_MAX = 12
const EXPORT_TEXT_MAX = 100_000

export interface ExportImageRef {
  assetRel: string
  promptIndex?: number
}

export interface ExportPublishPackageInput {
  dataDir: string
  projectId: string
  contentId: string
  runId: string
  images: ExportImageRef[]
  title?: string | null
  content?: string | null
  platform?: string | null
  tags?: string | null
  now?: number
}

export interface ExportPublishPackageResult {
  dir: string
  files: string[]
  imageCount: number
}

function clip(value: unknown, max: number): string {
  const chars = Array.from(String(value ?? '').trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function requireId(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!ID_RE.test(text) || text === '.' || text === '..') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 非法`, { field })
  }
  return text
}

function safeAssetRel(value: unknown): string {
  const rel = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  if (!rel || isAbsolute(rel) || rel.split('/').some((part) => part === '..' || part === '.' || !part)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '图片相对路径非法', { field: 'images.assetRel' })
  }
  if (!IMAGE_EXT_RE.test(rel)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '只支持 png/jpg/webp 图片', { field: 'images.assetRel' })
  }
  return rel
}

function assertInside(root: string, target: string, field: string): void {
  const base = resolve(root)
  const full = resolve(target)
  if (full !== base && !full.startsWith(base + sep)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 路径越界`, { field })
  }
}

/** 导出发布包：图片复制到 images/，正文写 文案.md，元数据写 manifest.json */
export async function exportPublishPackage(input: ExportPublishPackageInput): Promise<ExportPublishPackageResult> {
  const dataDir = typeof input?.dataDir === 'string' ? input.dataDir.trim() : ''
  if (!dataDir) throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 dataDir', { field: 'dataDir' })
  const projectId = requireId(input.projectId, 'projectId')
  const contentId = requireId(input.contentId, 'contentId')
  const runId = typeof input.runId === 'string' ? input.runId.trim() : ''
  if (!RUN_ID_RE.test(runId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'runId 非法', { field: 'runId' })
  }
  if (!Array.isArray(input.images) || !input.images.length) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, '没有可导出的图片', { field: 'images' })
  }
  if (input.images.length > EXPORT_IMAGES_MAX) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `一次最多导出 ${EXPORT_IMAGES_MAX} 张`, { field: 'images' })
  }
  const assetsRoot = join(dataDir, 'plugins', 'marketing', 'assets', runId)
  const exportsBase = join(dataDir, 'exports', projectId)
  const stamp = new Date(input.now ?? Date.now()).toISOString().replace(/[:.]/g, '-')
  // 同毫秒也加随机后缀：两次导出不能互相覆盖（对抗审查 F10）
  const targetDir = join(exportsBase, `${contentId}-${stamp}-${randomUUID().slice(0, 6)}`)
  assertInside(join(dataDir, 'exports'), targetDir, 'targetDir')

  // 先把全部入参/资产校验完，再建目录：失败导出不留下空 images/（对抗审查 F6）
  const prepared: Array<{ source: string; file: string; assetRel: string; promptIndex: number | null }> = []
  const seen = new Set<string>()
  let totalBytes = 0
  for (let i = 0; i < input.images.length; i += 1) {
    const assetRel = safeAssetRel(input.images[i]?.assetRel)
    if (seen.has(assetRel)) continue
    seen.add(assetRel)
    const source = join(assetsRoot, ...assetRel.split('/'))
    assertInside(assetsRoot, source, 'assetRel')
    let size = 0
    let realSource = ''
    try {
      const info = await stat(source)
      if (!info.isFile()) throw new Error('not-file')
      size = info.size
      realSource = await realpath(source)
    } catch {
      throw new AppError(ERROR_CODES.NOT_FOUND, `图片不存在：${assetRel}`, { field: 'images.assetRel' })
    }
    // 软链守卫：realpath 后仍必须在 assets/<runId> 内（与 asset:read 同口径，对抗审查 F12）
    const realRoot = await realpath(assetsRoot).catch(() => assetsRoot)
    assertInside(realRoot, realSource, 'assetRel')
    if (size <= 0 || size > 30 * 1024 * 1024) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `图片大小异常：${assetRel}`, { field: 'images.assetRel' })
    }
    totalBytes += size
    if (totalBytes > 60 * 1024 * 1024) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '导出图片总量不能超过 60MB', { field: 'images' })
    }
    const ext = extname(assetRel).toLowerCase() || '.jpg'
    const file = `images/${String(i + 1).padStart(2, '0')}${ext}`
    const rawPromptIndex = Number(input.images[i]?.promptIndex)
    prepared.push({
      source: realSource,
      file,
      assetRel,
      promptIndex: Number.isInteger(rawPromptIndex) && rawPromptIndex >= 0 && rawPromptIndex < 128 ? rawPromptIndex : null
    })
  }

  const imagesDir = join(targetDir, 'images')
  await mkdir(imagesDir, { recursive: true })
  try {
    const files: string[] = []
    const manifestImages: Array<{ file: string; assetRel: string; promptIndex: number | null }> = []
    for (const item of prepared) {
      await copyFile(item.source, join(targetDir, ...item.file.split('/')))
      files.push(item.file)
      manifestImages.push({ file: item.file, assetRel: item.assetRel, promptIndex: item.promptIndex })
    }

    const title = clip(input.title, 200) || '未命名内容'
    const platform = clip(input.platform, 40)
    const tags = clip(input.tags, 500)
    const body = clip(input.content, EXPORT_TEXT_MAX)
    const doc = [`# ${title}`, platform ? `平台：${platform}` : '', tags ? `标签：${tags}` : '', '', body || '（正文为空）']
      .filter((line) => line !== '')
      .join('\n')
    await writeFile(join(targetDir, '文案.md'), doc, 'utf8')
    files.push('文案.md')
    const manifest = {
      app: 'Umi Claw',
      exportedAt: new Date(input.now ?? Date.now()).toISOString(),
      projectId,
      contentId,
      runId,
      platform: platform || null,
      title,
      tags: tags || null,
      imageCount: manifestImages.length,
      images: manifestImages
    }
    await writeFile(join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    files.push('manifest.json')
    return { dir: targetDir, files, imageCount: manifestImages.length }
  } catch (error) {
    // 复制/写盘中途失败：清掉半成品目录，不把残缺发布包留给用户
    await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** 删内容/商家时清掉该内容导出的发布包（exports/<projectId>/<contentId>-*）；返回删除目录数 */
export async function removeContentExports(input: {
  dataDir: string
  projectId: string
  contentId: string
  now?: number
}): Promise<number> {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  const contentId = typeof input.contentId === 'string' ? input.contentId.trim() : ''
  if (!ID_RE.test(projectId) || !ID_RE.test(contentId)) return 0
  const base = join(input.dataDir, 'exports', projectId)
  assertInside(join(input.dataDir, 'exports'), base, 'exports')
  let removed = 0
  try {
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(base, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!entry.name.startsWith(`${contentId}-`)) continue
      await rm(join(base, entry.name), { recursive: true, force: true })
      removed += 1
    }
  } catch {
    /* 目录不存在/不可读：删除是尽力而为 */
  }
  return removed
}

/** 导出目录的展示名（仅用于 toast，不参与路径拼接） */
export function exportDirName(dir: string): string {
  return basename(dir) || '发布包'
}
