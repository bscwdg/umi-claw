// test/image-export.accept.mjs —— P2：批量导出发布包（图 + 文案 + manifest + 路径安全）
//
// 零 npm 依赖：真源码 + 临时目录。锁住：
//   ① 图片按 images/01.jpg 复制、文案.md 含标题/正文/标签、manifest.json 字段完整
//   ② projectId/contentId/runId/assetRel 白名单 + 解析后前缀校验（../、绝对路径、非图片扩展名都拒）
//   ③ 缺图 NOT_FOUND、空图/超 12 张 VALIDATION_ERROR、重复 assetRel 去重
//   ④ 导出目录在 <dataDir>/exports/<projectId>/ 下，不写到别处

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/domain/imageExport.ts', 'marketing-image-export.mjs')
const { exportPublishPackage, exportDirName, removeContentExports } = await import(pathToFileURL(modPath).href)

const tmpRoot = join(repoRoot, 'test', '.tmp', 'image-export')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
const dataDir = join(tmpRoot, 'data')
const assetsRoot = join(dataDir, 'plugins', 'marketing', 'assets', 'img-run-1')
mkdirSync(join(assetsRoot, '2026-12-11'), { recursive: true })
writeFileSync(join(assetsRoot, '2026-12-11', 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
writeFileSync(join(assetsRoot, '2026-12-11', 'content.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

const r = new Recorder('image-export（发布包导出：图片/文案/manifest/路径安全）')

try {
  await r.check('E1', '导出：图片复制到 images/、文案.md、manifest.json 字段与内容正确', async () => {
    const out = await exportPublishPackage({
      dataDir,
      projectId: 'proj-1',
      contentId: 'content-1',
      runId: 'img-run-1',
      images: [
        { assetRel: '2026-12-11/cover.jpg', promptIndex: 0 },
        { assetRel: '2026-12-11/content.png', promptIndex: 1 }
      ],
      title: '封面没人点？先改标题',
      content: '第一段正文。\n第二段正文。',
      platform: 'xiaohongshu',
      tags: '封面、选题',
      now: Date.UTC(2026, 11, 11, 12, 0, 0)
    })
    assertEq(out.imageCount, 2, '导出 2 张')
    assert(out.dir.includes(join('exports', 'proj-1')), `导出目录应在 exports/proj-1 下：${out.dir}`)
    assertEq(statSync(join(out.dir, 'images', '01.jpg')).size, 4, '第一张按 01 原名复制')
    assertEq(statSync(join(out.dir, 'images', '02.png')).size, 4, '第二张按 02 原名复制')
    const doc = readFileSync(join(out.dir, '文案.md'), 'utf8')
    assert(doc.includes('封面没人点？先改标题'), '文案.md 含标题')
    assert(doc.includes('第一段正文'), '文案.md 含正文')
    assert(doc.includes('封面、选题'), '文案.md 含标签')
    assertEq(exportDirName(out.dir).startsWith('content-1-'), true, '目录名含 contentId')
    const manifest = JSON.parse(readFileSync(join(out.dir, 'manifest.json'), 'utf8'))
    assertEq(manifest.projectId, 'proj-1', 'manifest projectId')
    assertEq(manifest.contentId, 'content-1', 'manifest contentId')
    assertEq(manifest.runId, 'img-run-1', 'manifest runId')
    assertEq(manifest.imageCount, 2, 'manifest imageCount')
    assertEq(manifest.images[0].promptIndex, 0, 'manifest 保留 promptIndex')
    assertEq(manifest.images[1].file, 'images/02.png', 'manifest 文件相对路径')
    return '发布包结构正确'
  })

  await r.check('E2', '路径安全：../、绝对路径、非图片扩展名一律拒绝，且不落任何文件', async () => {
    const cases = [
      ['../evil.jpg', '相对路径穿越'],
      ['/abs/evil.jpg', '绝对路径'],
      ['2026-12-11/evil.txt', '非图片扩展名'],
      ['2026-12-11//cover.jpg', '重复斜杠'],
      ['', '空路径']
    ]
    for (const [assetRel, label] of cases) {
      let code = null
      try {
        await exportPublishPackage({
          dataDir,
          projectId: 'proj-1',
          contentId: 'content-2',
          runId: 'img-run-1',
          images: [{ assetRel }],
          title: 'x'
        })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `${label} 必须拒绝`)
    }
    // 不存在的资产：NOT_FOUND
    let notFound = null
    try {
      await exportPublishPackage({
        dataDir,
        projectId: 'proj-1',
        contentId: 'content-2',
        runId: 'img-run-1',
        images: [{ assetRel: '2026-12-11/missing.jpg' }],
        title: 'x'
      })
    } catch (e) {
      notFound = e?.code ?? null
    }
    assertEq(notFound, 'NOT_FOUND', '缺图走 NOT_FOUND')
    // 空图 / 超上限：VALIDATION_ERROR
    for (const images of [[], Array.from({ length: 13 }, (_, i) => ({ assetRel: `a/${i}.jpg` }))]) {
      let code = null
      try {
        await exportPublishPackage({ dataDir, projectId: 'proj-1', contentId: 'content-2', runId: 'img-run-1', images })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', '空/超上限必须拒绝')
    }
    // 非法 id
    for (const bad of [{ projectId: '../p' }, { contentId: '..' }, { runId: 'not-img' }]) {
      let code = null
      try {
        await exportPublishPackage({
          dataDir,
          runId: 'img-run-1',
          projectId: 'p',
          contentId: 'c',
          images: [{ assetRel: 'x.jpg' }],
          ...bad
        })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `非法 id 必须拒绝：${JSON.stringify(bad)}`)
    }
    // 对抗审查 F6：先校验后建目录，失败导出不能留半成品目录
    const exportsDir = join(dataDir, 'exports', 'proj-1')
    let exportDirs = []
    try {
      exportDirs = readdirSync(exportsDir)
    } catch {
      exportDirs = []
    }
    assert(
      !exportDirs.some((name) => name.startsWith('content-2-')),
      `失败的导出不得留下目录（实际：${exportDirs.join(',')}）`
    )
    return '路径/入参安全 ✓'
  })

  await r.check('E3', '重复 assetRel 去重；导出目录唯一（同一内容多次导出不互相覆盖）', async () => {
    const base = {
      dataDir,
      projectId: 'proj-1',
      contentId: 'content-3',
      runId: 'img-run-1',
      images: [{ assetRel: '2026-12-11/cover.jpg', promptIndex: 0 }],
      title: '重复'
    }
    const first = await exportPublishPackage({ ...base, now: Date.UTC(2026, 11, 11, 12, 0, 0) })
    const second = await exportPublishPackage({ ...base, now: Date.UTC(2026, 11, 11, 12, 0, 1) })
    assert(first.dir !== second.dir, '两次导出目录不同')
    const dup = await exportPublishPackage({
      ...base,
      images: [
        { assetRel: '2026-12-11/cover.jpg' },
        { assetRel: '2026-12-11/cover.jpg' }
      ],
      now: Date.UTC(2026, 11, 11, 12, 0, 2)
    })
    assertEq(dup.imageCount, 1, '同一 assetRel 只导出一次')
    return '去重/唯一目录 ✓'
  })
  await r.check('E4', '删除内容级联清理发布包：只删该 contentId 的导出目录，不误删别的', async () => {
    const base = {
      dataDir,
      projectId: 'proj-1',
      runId: 'img-run-1',
      images: [{ assetRel: '2026-12-11/cover.jpg' }]
    }
    const keep = await exportPublishPackage({ ...base, contentId: 'content-keep', title: '保留' })
    const drop = await exportPublishPackage({ ...base, contentId: 'content-drop', title: '删除' })
    assert(statSync(drop.dir).isDirectory(), '待删目录存在')
    const removed = await removeContentExports({ dataDir, projectId: 'proj-1', contentId: 'content-drop' })
    assertEq(removed, 1, '只删 1 个目录')
    let gone = false
    try {
      statSync(drop.dir)
    } catch {
      gone = true
    }
    assert(gone, '目标导出目录已删除')
    assert(statSync(keep.dir).isDirectory(), '别的 contentId 导出不受影响')
    return '级联清理 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-image-export.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
