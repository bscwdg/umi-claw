// test/content-images.accept.mjs —— 配图资产索引 + 内容中心体验项（M3c-1）
//
// 为什么单独一套：`imagegen` 套件已经很大，这里用**行为锁 + 结构锁**覆盖本轮新增：
//   ① 资产索引：写入/读取/追加/cap 截断补删目录/穿越 runId 守卫/删内容级联/删商家级联/KV 缺省
//   ② 生成 → 落索引：按 level 与 contentId 精确触发（真 image.ts + 假 registrar）
//   ③ 体验项接线：分页真渲染、归档恢复按钮接线、regen 顺序（成功后才关弹窗）、
//      历史配图去重/限量、A11Y、diff 与全文互斥
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')

/** 剥掉行注释与块注释：断言代码表达式时不能被注释"满足"（审查 P2#3） */
function stripComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** 截取顶层函数体（结构锁用；避免跨函数 lazy 匹配造成假锁） */
function sliceFn(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const end = source.indexOf('\nfunction ', start + 1)
  return source.slice(start, end < 0 ? source.length : end)
}

const imagesModPath = bundleEntry('plugins/marketing/domain/contentImages.ts', 'content-images.mjs')
const imagesMod = await import(pathToFileURL(imagesModPath).href)
const { createContentImagesStore, CONTENT_IMAGES_MAX } = imagesMod

const tmpRoot = join(repoRoot, 'test', '.tmp', 'content-images')
const assetsRoot = join(tmpRoot, 'assets')
const r = new Recorder('content-images（M3c-1：配图资产索引 + 内容中心体验项）')

function makeStore(overrides = {}) {
  const mem = new Map()
  const kv = {
    get: async (k) => mem.get(k) ?? null,
    set: async (k, v) => {
      if (v === null) mem.delete(k)
      else mem.set(k, v)
    },
    keys: async () => [...mem.keys()]
  }
  const removed = []
  const store = createContentImagesStore({
    kv,
    assetsRoot,
    exists: () => true,
    removeDir: (dir) => removed.push(dir),
    now: () => 1700000000000,
    ...overrides
  })
  return { store, kv, mem, removed }
}

try {
  await r.check('A1', '写入/读取：只索引可回显资产，按内容隔离，刷新后可列出', async () => {
    rmSync(tmpRoot, { recursive: true, force: true })
    mkdirSync(assetsRoot, { recursive: true })
    const { store } = makeStore()
    const fresh = await store.add('p1', 'c1', {
      runId: 'img-a',
      prompt: '一只猫',
      images: [
        { assetRel: '2026-11-28/a.png', localPath: '/x/a.png', url: 'https://x/a.png' },
        { assetRel: null, localPath: null, url: 'https://x/b.png' }
      ]
    })
    assertEq(fresh.length, 1, '无受控相对路径的资产不索引')
    const listed = await store.list('p1', 'c1')
    assertEq(listed.length, 1, '重开能列出')
    assertEq(listed[0].runId, 'img-a', 'runId 落库')
    assertEq(listed[0].assetRel, '2026-11-28/a.png', 'assetRel 落库')
    assertEq(listed[0].createdAt, 1700000000000, '时间可注入')
    assertEq((await store.list('p1', 'other')).length, 0, '按内容隔离')
    await store.add('p1', 'c1', { runId: 'img-b', prompt: '', images: [{ assetRel: 'b.png', localPath: null, url: '' }] })
    assertEq((await store.list('p1', 'c1')).length, 2, '多次生成是追加')
    return '写入/读取/隔离正确'
  })

  await r.check('A2', `cap=${CONTENT_IMAGES_MAX}：保留最新，且被挤掉 runId 的目录必须一起删`, async () => {
    const { store, removed } = makeStore()
    for (let i = 0; i < CONTENT_IMAGES_MAX + 5; i += 1) {
      await store.add('p2', 'c2', { runId: `cap-${i}`, prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    }
    const listed = await store.list('p2', 'c2')
    assertEq(listed.length, CONTENT_IMAGES_MAX, '按上限截断')
    assertEq(listed[listed.length - 1].runId, `cap-${CONTENT_IMAGES_MAX + 4}`, '保留最新')
    assertEq(removed.length, 5, '被挤掉的 5 个 runId 目录要删（防系统性孤儿）')
    return `cap 生效 + 补删 ${removed.length} 个目录`
  })

  await r.check('A3', '删除守卫：KV 被污染成穿越 runId 时，不删 assets 根之外', async () => {
    const { store, kv } = makeStore()
    const victim = join(tmpRoot, 'victim')
    mkdirSync(victim, { recursive: true })
    await kv.set(
      'content-images:p1:poisoned',
      JSON.stringify([
        { id: 'x#1', projectId: 'p1', contentId: 'poisoned', runId: '../victim', assetRel: 'a.png', localPath: null, url: '', prompt: '', createdAt: 1 }
      ])
    )
    const removedResult = await store.removeForContent('p1', 'poisoned')
    assertEq(removedResult.dirs, 0, '穿越 runId 不触发目录删除')
    assert(existsSync(victim), 'assets 根之外的目录必须完好')
    return '穿越被挡'
  })

  await r.check('A4', '删内容级联 / 删商家级联：清索引与目录', async () => {
    const { store } = makeStore()
    await store.add('p1', 'c1', { runId: 'img-a', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    await store.add('p1', 'c1', { runId: 'img-b', prompt: '', images: [{ assetRel: 'b.png', localPath: null, url: '' }] })
    const del = await store.removeForContent('p1', 'c1')
    assertEq(del.records, 2, '删内容：清 2 条索引')
    assertEq(del.dirs, 2, '删内容：清 2 个目录')
    assertEq((await store.list('p1', 'c1')).length, 0, '索引已清')

    await store.add('p3', 'c9', { runId: 'img-p3', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    await store.add('p3', 'c10', { runId: 'img-p3b', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    const byProject = await store.removeForProject('p3')
    assertEq(byProject.contents, 2, '删商家：清该商家 2 条内容的索引')
    assertEq((await store.list('p3', 'c9')).length, 0, '商家下索引已清')
    return '内容/商家级联都清'
  })

  await r.check('A5', '非法 runId / 非法 id / KV 缺省：拒绝或安全降级', async () => {
    const { store } = makeStore()
    for (const runId of ['../evil', 'a/b', '', 'x'.repeat(80)]) {
      let code = null
      try {
        await store.add('p1', 'c1', { runId, prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `runId=${JSON.stringify(runId)} 必须拒绝`)
    }
    for (const [pid, cid] of [['a:b', 'c'], ['p1', 'c:1']]) {
      let code = null
      try {
        await store.list(pid, cid)
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `id 含冒号必须拒绝（防 KV 键碰撞）`)
    }
    const noKv = createContentImagesStore({ kv: null, assetsRoot })
    assertEq(noKv.isEnabled(), false, '未注入 kv 时索引关闭')
    assertEq((await noKv.list('p1', 'c1')).length, 0, '读不到返回空')
    await noKv.add('p1', 'c1', { runId: 'img-a', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    return '非法输入拒绝 + KV 缺省安全'
  })

  await r.check('A6', '行为：生成 L1 且带 contentId 才落索引；L3/无 contentId 不落', async () => {
    const entryRel = 'test/.tmp/image-ipc-entry.ts'
    const entryAbs = join(repoRoot, entryRel)
    mkdirSync(dirname(entryAbs), { recursive: true })
    writeFileSync(
      entryAbs,
      [
        "export { registerImageIpc, MARKETING_IMAGE_CHANNELS, setImageAssetsStore } from '../../plugins/marketing/main/ipc/image'",
        "export { setChannelRegistrar } from '../../plugins/marketing/main/ipc/channelRegistrar'"
      ].join('\n')
    )
    const ipcMod = await import(pathToFileURL(bundleEntry(entryRel, 'marketing-image-index.mjs')).href)
    const handlers = new Map()
    ipcMod.setChannelRegistrar({
      handle: (channel, fn) => handlers.set(channel, fn),
      handleEvent: (channel, fn) => handlers.set(channel, fn)
    })
    const added = []
    ipcMod.setImageAssetsStore({
      add: async (projectId, contentId, input) => {
        added.push({ projectId, contentId, runId: input.runId })
        return []
      },
      list: async () => []
    })
    let level = 'L1'
    ipcMod.registerImageIpc({
      generate: async () => ({
        level,
        reason: level === 'L1' ? null : 'skill-not-installed',
        images: [{ url: 'https://x/a.png', localPath: '/x/a.png', assetRel: '2026-11-28/a.png', downloadOk: true }],
        cards: [],
        progress: [],
        durationMs: 1
      }),
      readAsset: () => ({ dataUrl: '' })
    })
    ipcMod.setChannelRegistrar(null)
    const generate = handlers.get(ipcMod.MARKETING_IMAGE_CHANNELS.generate)
    await generate('p1', { runId: 'img-run-1', prompts: ['猫'], count: 1, contentId: 'c1' })
    assertEq(added.length, 1, 'L1 + contentId → 落索引')
    assertEq(added[0].runId, 'img-run-1', 'runId 正确')
    await generate('p1', { runId: 'img-run-2', prompts: ['猫'], count: 1 })
    assertEq(added.length, 1, '无 contentId 不落索引（兼容旧调用）')
    level = 'L3'
    await generate('p1', { runId: 'img-run-3', prompts: ['猫'], count: 1, contentId: 'c1' })
    assertEq(added.length, 1, 'L3 不落索引')
    return '按 level/contentId 精确落索引'
  })

  await r.check('A7', '接线：manifest kv / IPC list / 删除与删商家级联 / preload / store / UI 回显', async () => {
    const manifest = JSON.parse(read('plugins/marketing/plugin.json'))
    assert(Array.isArray(manifest.inject) && manifest.inject.includes('kv'), 'manifest 必须 inject kv')
    const imageSrc = read('plugins/marketing/main/ipc/image.ts')
    assert(imageSrc.includes("'marketing:content:images:list'"), 'IPC 要有历史配图 list')
    assert(/setImageAssetsStore/.test(imageSrc), '索引 setter 注入')
    const contentSrc = read('plugins/marketing/main/ipc/content.ts')
    assert(/result\.deleted/.test(contentSrc) && /removeForContent\(projectId, id\)/.test(contentSrc), '删内容：仅 deleted 时级联')
    const marketingSrc = read('plugins/marketing/main/ipc/marketing.ts')
    assert(/removeForProject\(projectId\)/.test(marketingSrc), '删商家要级联清配图')
    const preloadSrc = read('electron/preload/index.ts')
    assert(preloadSrc.includes('marketing:content:images:list'), 'preload 暴露 list')
    const storeSrc = read('plugins/marketing/ui/store.ts')
    assert(/listContentImages/.test(storeSrc), 'store 有 listContentImages')
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    assert(/contentId: c\.id/.test(pageSrc), '生成带归属内容')
    assert(/loadImageHistory/.test(pageSrc), '打开内容回显历史')
    return '接线齐全'
  })

  await r.check('A9', '生成面板：收起只折叠可重开，丢弃才清；错误信息带上游原因；发起新生成时旧结果不可采纳', async () => {
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    assert(/const genCollapsed = ref\(false\)/.test(pageSrc), '要有收起状态')
    assert(/marketing\.contentGen && !genCollapsed/.test(pageSrc), '面板渲染要受收起状态控制')

    // 收起 = 折叠：不能清数据（清掉就再也打不开）
    const closeGen = stripComments(sliceFn(pageSrc, 'closeGen'))
    assert(/genCollapsed\.value = true/.test(closeGen), '收起 = 折叠')
    assert(!/clearGenerate\(/.test(closeGen), '收起不能清掉结果')
    assert(!/contentGen\s*=\s*null/.test(closeGen), '收起不能把 contentGen 置空')
    assert(!/\$reset\(/.test(closeGen), '收起不能 reset store')

    const discardGen = stripComments(sliceFn(pageSrc, 'discardGen'))
    assert(/clearGenerate\(/.test(discardGen), '丢弃才清结果')

    // 重开入口必须和 banner 在同一块里（不能只有文案）
    const bannerIdx = pageSrc.indexOf('v-if="marketing.contentGen && genCollapsed"')
    assert(bannerIdx > 0, '收起后要有 banner 入口')
    const banner = pageSrc.slice(bannerIdx, bannerIdx + 1200)
    assert(banner.includes('重新打开面板'), 'banner 里要有重新打开按钮')
    assert(/genCollapsed = false/.test(banner), '重新打开要能展开（同一块内的绑定）')

    // 发起新生成期间旧结果不可采纳（P2#4）
    assert(/const genStarting = ref\(false\)/.test(pageSrc), '要有「发起中生」状态')
    assert(/采用为正文/.test(pageSrc), '采纳按钮在')
    const adoptBlock = pageSrc.slice(Math.max(0, pageSrc.indexOf('采用为正文') - 500), pageSrc.indexOf('采用为正文'))
    assert(/:disabled="genStarting"/.test(adoptBlock), '采纳按钮要受 genStarting 禁用')
    assert(/genStarting\.value = false/.test(stripComments(sliceFn(pageSrc, 'doGenerate'))), 'doGenerate 结束要复位 genStarting')
    assert(/genStarting\.value = true/.test(stripComments(sliceFn(pageSrc, 'doGenerate'))), 'doGenerate 开始要置位 genStarting')

    // 上游原因：store 的「代码」里要把 details.upstreamMessage 拼进 errorMessage（不是注释）
    const storeCode = stripComments(read('plugins/marketing/ui/store.ts'))
    assert(/upstreamMessage/.test(storeCode), '错误信息要真的读取 upstreamMessage')
    assert(/slot\.errorMessage = upstream/.test(storeCode), '拼进 slot.errorMessage')

    // 5xx 映射成 NOT_READY 时也要带上错误详情
    const errorTextBody = stripComments(sliceFn(pageSrc, 'errorText'))
    assert(/slot\.errorMessage/.test(errorTextBody) && /upstreamSuffix/.test(errorTextBody), 'errorText 通用分支也要附上游原因')
    return '收起/重开/丢弃/genStarting/上游错误信息 均已接线'
  })

  await r.check('A8', '体验项结构锁：分页真渲染 / 恢复按钮接线 / regen 成功后关弹窗 / 历史去重限量 / a11y', async () => {
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    // 分页：必须真的用切片渲染，而不只是定义 computed
    assert(/v-for="c in pagedContents"/.test(pageSrc), '列表必须真的用 pagedContents 渲染')
    // 归档恢复：锁按钮本体（v-else + setStatus('draft')）
    assert(
      /<button v-else[^>]*@click="setStatus\('draft'\)"[^>]*>恢复为草稿</.test(pageSrc),
      '归档态必须有恢复按钮（接线锁）'
    )
    // regen：必须在生成成功之后、try 内关弹窗
    const regen = sliceFn(pageSrc, 'regenOnEditor')
    assert(regen.includes('closeEditor()'), 'regen 要关弹窗')
    assert(
      regen.indexOf('closeEditor()') > regen.indexOf('await marketing.generateContent('),
      'closeEditor 在生成成功之后'
    )
    assert(regen.indexOf('closeEditor()') < regen.indexOf('catch (err)'), 'closeEditor 不能在 catch（失败也关=丢上下文）')
    assert(!/keepSnapshot:\s*true/.test(regen), 'regen 落库不能 keepSnapshot:true（dirty 永不归零）')
    // 历史配图：去重 + 限量 + 缓存跳过
    assert(/visibleImageHistory/.test(pageSrc) && /lastImageRunId/.test(pageSrc), '历史配图要排除本次 run')
    assert(/IMAGE_HISTORY_SHOW/.test(pageSrc), '历史配图要有展示上限')
    assert(/if \(imageHistoryUrls\.value\[key\]\) continue/.test(pageSrc), '已缓存的图不重复读 IPC')
    // a11y
    for (const needle of ['role="dialog"', 'aria-modal="true"', 'aria-labelledby="content-editor-title"']) {
      assert(pageSrc.includes(needle), `弹窗要有 ${needle}`)
    }
    assert(/event\.isComposing/.test(pageSrc), 'ESC 要跳过输入法组合键')
    assert(/focusBeforeEditor/.test(pageSrc), '关闭弹窗要归还焦点')
    // diff 与全文互斥
    assert(/toggleVersionBody/.test(pageSrc), '有「查看全文」入口')
    const toggleDiff = sliceFn(pageSrc, 'toggleDiff')
    assert(/expandedVersion\.value = null/.test(toggleDiff), '对比时收起全文（互斥）')
    const toggleBody = sliceFn(pageSrc, 'toggleVersionBody')
    assert(/diffFor\.value = null/.test(toggleBody), '看全文时收起对比（互斥）')
    // diff 统计真的被用上
    assert(/diffStats\(/.test(pageSrc), 'diffStats 要真的被用（不是死代码）')
    return '体验项结构锁全部命中'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-content-images.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
