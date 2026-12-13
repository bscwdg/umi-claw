// test/content-images.accept.mjs —— 配图资产索引 + 内容中心体验项（M3c-1）
//
// 为什么单独一套：`imagegen` 套件已经很大，这里用**行为锁 + 结构锁**覆盖本轮新增：
//   ① 资产索引：写入/读取/追加/cap 截断补删目录/穿越 runId 守卫/删内容级联/删商家级联/KV 缺省
//   ② 生成 → 落索引：按 level 与 contentId 精确触发（真 image.ts + 假 registrar）
//   ③ 体验项接线：分页真渲染、归档恢复按钮接线、regen 顺序（成功后才关弹窗）、
//      历史配图去重/限量、A11Y、diff 与全文互斥
//   ④ 只出封面资产：封面记录 + 保留策略（20 次/30 天）+ 启动清扫 cover-* 悬空目录（不碰 img-*）
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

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

    // 逐张提示词：每张图存自己的词（部分失败时成功图的 promptIndex 不是 0，不能按成功顺序取词）
    await store.add('p1', 'c-multi', {
      runId: 'img-multi',
      prompt: 'run 级兜底',
      prompts: ['第一张的词', '第二张的词', '第三张的词'],
      images: [
        { assetRel: 'm1.png', localPath: null, url: '', promptIndex: 0 },
        { assetRel: 'm2.png', localPath: null, url: '', promptIndex: 2 }
      ]
    })
    const multi = await store.list('p1', 'c-multi')
    assertDeepEq(multi.map((item) => item.prompt), ['第一张的词', '第三张的词'], '每张历史记录按 promptIndex 存自己的提示词')
    // 空串位置不能被 filter 挤掉：prompts=['', 'B'] 且 promptIndex=1 时必须取到 B
    await store.add('p1', 'c-gap', {
      runId: 'img-gap',
      prompt: 'run 级兜底',
      prompts: ['', 'B'],
      images: [{ assetRel: 'g1.png', localPath: null, url: '', promptIndex: 1 }]
    })
    const gap = await store.list('p1', 'c-gap')
    assertEq(gap[0].prompt, 'B', '空串占位不能让后续 promptIndex 错位')
    return '写入/读取/隔离/逐张提示词正确'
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
        "export { registerImageIpc, MARKETING_IMAGE_CHANNELS, setImageAssetsStore, setCoverImagesStore } from '../../plugins/marketing/main/ipc/image'",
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
    const coverAdds = []
    ipcMod.setCoverImagesStore({
      add: async (input) => {
        coverAdds.push(input)
        return []
      }
    })
    ipcMod.registerImageIpc({
      generate: async () => ({
        level,
        reason: level === 'L1' ? null : 'skill-not-installed',
        images: [{ url: 'https://x/a.png', localPath: '/x/a.png', assetRel: '2026-11-28/a.png', downloadOk: true }],
        composedPrompts: ['猫'],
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
    level = 'L1'
    // 只出封面：无 contentId + cover-* runId → 落封面记录（内容索引不落）；img-* 不落封面记录
    await generate('p1', { runId: 'cover-a1-b2', prompts: ['知识大赏封面'], count: 1 })
    assertEq(added.length, 1, '封面不落内容索引')
    assertEq(coverAdds.length, 1, '封面生成落封面记录')
    assertEq(coverAdds[0].runId, 'cover-a1-b2', '封面记录 runId 正确')
    assert(Array.isArray(coverAdds[0].prompts) && coverAdds[0].prompts.length === 1, '封面记录带逐页提示词')
    await generate('p1', { runId: 'img-run-4', prompts: ['猫'], count: 1 })
    assertEq(coverAdds.length, 1, '普通无归属配图（img-*）不落封面记录')
    level = 'L3'
    await generate('p1', { runId: 'cover-l3-b2', prompts: ['猫'], count: 1 })
    assertEq(coverAdds.length, 1, 'L3 不出图 → 不落封面记录')
    return '按 level/contentId/runId 精确落索引或封面记录'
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

  await r.check('A10', '生成步骤推导：资料包 → 生成 → 落库 → 采用（含流式/部分/失败/已采用）', async () => {
    const modPath = bundleEntry('plugins/marketing/ui/generationSteps.ts', 'generation-steps.mjs')
    const mod = await import(pathToFileURL(modPath).href)
    const { deriveGenerationSteps, nextContentAction, previousContentAction, CONTENT_WORKFLOW_STAGES, contentWorkflowIndex } = mod

    const angle = (over = {}) => ({ streaming: false, done: false, aborted: false, errorCode: null, text: '', ...over })
    const base = { knowledgeIncluded: 3, knowledgeTotal: 5, packReady: true, adoptedCount: 0, streaming: false }

    // 还没开始
    const idle = deriveGenerationSteps({ ...base, packReady: false, angles: [] })
    assertEq(idle.length, 4, '固定 4 步')
    assertEq(idle[0].status, 'pending', '资料包没就绪时不能显示已完成')
    assert(idle[0].detail.includes('3/5'), '资料包显示注入条数')
    assertEq(idle[1].status, 'pending', '没角度时生成 = pending')
    // 场景模式（非营销）：不注入商家资料，步骤条不能再说「商家资料库暂无资料」
    const sceneIdle = deriveGenerationSteps({ ...base, scene: 'share', knowledgeIncluded: 0, knowledgeTotal: 0, angles: [] })
    assert(sceneIdle[0].detail.includes('场景模式'), '非营销场景资料包步显示场景模式')
    assert(!sceneIdle[0].detail.includes('商家资料库'), '非营销场景不得说商家资料库')
    const marketingIdle = deriveGenerationSteps({ ...base, scene: 'marketing', knowledgeIncluded: 0, knowledgeTotal: 0, angles: [] })
    assert(marketingIdle[0].detail.includes('商家资料库'), '营销场景保持旧文案（含空库提示）')

    // 流式中：一路在流、两路还没返回
    const streaming = deriveGenerationSteps({
      ...base,
      streaming: true,
      angles: [angle({ streaming: true, text: '已经写了 12 个字' }), angle(), angle()]
    })
    assertEq(streaming[1].status, 'active', '生成中')
    assert(streaming[1].detail.includes('流式输出中'), '步骤条要显示流式输出中')
    assertEq(streaming[2].status, 'pending', '一版都没完成时落库 = pending')
    assertEq(streaming[3].status, 'pending', '未落库时采用 = pending')

    // 部分完成
    const partial = deriveGenerationSteps({
      ...base,
      streaming: true,
      angles: [angle({ done: true, text: 'a' }), angle({ done: true, text: 'b' }), angle({ streaming: true, text: 'c' })]
    })
    assert(partial[1].detail.includes('2/3'), '显示已返回 2/3')
    assertEq(partial[2].status, 'active', '部分落库 = active')

    // 全部完成 → 采用步骤变 active（提示用户点采用）
    const done = deriveGenerationSteps({
      ...base,
      angles: [angle({ done: true, text: 'a' }), angle({ done: true, text: 'b' }), angle({ done: true, text: 'c' })]
    })
    assertEq(done[1].status, 'done', '生成完成')
    assertEq(done[2].status, 'done', '落库完成')
    assertEq(done[3].status, 'active', '待采用 = active')
    assert(done[3].detail.includes('采用为正文'), '待采用时给出动作提示')

    // 已采用
    const adopted = deriveGenerationSteps({
      ...base,
      adoptedCount: 1,
      angles: [angle({ done: true, text: 'a' }), angle({ done: true, text: 'b' }), angle({ done: true, errorCode: 'DB_ERROR', text: '' })]
    })
    assertEq(adopted[3].status, 'done', '已采用 = done')
    assert(adopted[1].detail.includes('2/3'), '部分失败也要如实显示成功数')

    // 全失败
    const failed = deriveGenerationSteps({
      ...base,
      angles: [angle({ done: true, errorCode: 'OPENCLAW_TIMEOUT' }), angle({ done: true, errorCode: 'DB_ERROR' })]
    })
    assertEq(failed[1].status, 'failed', '全失败 = failed')
    assertEq(failed[2].status, 'failed', '没落库 = failed')

    // 中止（用户点停止）：中止 ≠ 成功，也不等于失败；主进程不落库
    const allAborted = deriveGenerationSteps({
      ...base,
      angles: [angle({ done: true, aborted: true }), angle({ done: true, aborted: true }), angle({ done: true, aborted: true })]
    })
    assertEq(allAborted[1].status, 'failed', '全部中止 = 未完成')
    assert(allAborted[1].detail.includes('已停止'), '全部中止要写明「已停止」')
    assertEq(allAborted[2].status, 'failed', '中止不落库 → 落库步 failed')
    assert(allAborted[2].detail.includes('0/3'), '中止时已落库 0 版')

    // 部分中止 + 部分成功：成功数要扣掉中止的版本
    const partialAborted = deriveGenerationSteps({
      ...base,
      angles: [angle({ done: true, text: 'a' }), angle({ done: true, text: 'b' }), angle({ done: true, aborted: true })]
    })
    assertEq(partialAborted[1].status, 'done', '有成功版本时生成步 done')
    assert(partialAborted[1].detail.includes('2/3'), '成功数 2/3（不是 3/3）')
    assert(partialAborted[1].detail.includes('中止'), '要标注 1 版中止')
    assert(partialAborted[2].detail.includes('2/3'), '落库 2/3（中止版不落库）')

    // 下一步动作映射
    const cases = {
      draft: ['submit-review', '提交审核'],
      review: ['approve', '审核通过'],
      approved: ['publish', '标记已发布'],
      published: ['done', '已完成'],
      archived: ['restore', '恢复为草稿'],
      weird: ['unknown', '状态未知']
    }
    for (const [status, [key, label]] of Object.entries(cases)) {
      const action = nextContentAction(status)
      assertEq(action.key, key, `status=${status} 的动作 key`)
      assert(action.label.includes(label), `status=${status} 的动作文案含「${label}」`)
      assert(action.hint.length > 0, '每个动作都要有 hint')
    }
    assertEq(CONTENT_WORKFLOW_STAGES.length, 4, '流水线 4 段')
    // 上一步：review/approved/published 有，draft/archived 没有
    const prevCases = {
      draft: null,
      review: 'restore',
      approved: 'submit-review',
      published: 'approve',
      archived: null
    }
    for (const [status, expectedKey] of Object.entries(prevCases)) {
      const action = previousContentAction(status)
      if (expectedKey === null) {
        assertEq(action, null, `status=${status} 不应有上一步`)
      } else {
        assertEq(action?.key, expectedKey, `status=${status} 的上一步 key`)
        assert(action?.label.includes('上一步'), '上一步按钮文案要明确')
      }
    }
    assertEq(contentWorkflowIndex('draft'), 0, 'draft 在第 1 段')
    assertEq(contentWorkflowIndex('published'), 3, 'published 在第 4 段')
    assertEq(contentWorkflowIndex('archived'), -1, 'archived 不在流水线')
    return '步骤/下一步/流水线推导正确'
  })

  await r.check('A11', '界面接线：步骤条/下一步入口/工作流条/流式字数/生成记录自动刷新', async () => {
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    const code = stripComments(pageSrc)
    // 步骤条
    assert(/class="step-bar"/.test(code) && /genSteps/.test(code), '生成面板要有步骤条')
    assert(/deriveGenerationSteps\(/.test(code), '步骤由纯函数推导（不是模板里堆 v-if）')
    // 流式可见
    assert(/slot\.text\.length/.test(code), '流式时要显示已接收字数')
    const storeSrc = read('plugins/marketing/ui/store.ts')
    assert(/slot\.text \+=/.test(stripComments(storeSrc)), 'store 逐段追加 delta（真流式）')
    // 采用后下一步
    assert(/openAdoptedEditor/.test(code), '采用后要有「打开编辑」入口')
    const nextBarIdx = code.indexOf('next-step-bar')
    assert(nextBarIdx > 0, '要有下一步提示条')
    assert(/已采用为正文/.test(code) && /提交审核/.test(code), '提示里要写清下一步链路')
    // 编辑弹窗工作流
    assert(/class="workflow-bar"/.test(code) && /CONTENT_WORKFLOW_STAGES/.test(code), '编辑弹窗要有状态流水线')
    assert(/runEditorNext\(/.test(code) && /nextContentAction\(/.test(code), '下一步按钮走统一动作映射')
    assert(
      /v-if="editorPrevious"/.test(code) && /@click="runEditorPrevious\(\)"/.test(code),
      '上一步按钮必须真的渲染（不只查函数名）'
    )
    const blockingComputed = code.match(/const imagePlanBlocking = computed\(\(\) => \{([\s\S]*?)\n\}\)/)
    assert(Boolean(blockingComputed), '找到 imagePlanBlocking computed')
    assert(
      /editorNext\.value\?\.key/.test(blockingComputed[1]) &&
        /submit-review/.test(blockingComputed[1]) &&
        /approve/.test(blockingComputed[1]) &&
        /publish/.test(blockingComputed[1]) &&
        /imageProposalOpen/.test(blockingComputed[1]) &&
        /imageConfirmOpen/.test(blockingComputed[1]),
      '门禁要依赖 editorNext key（提交/通过/发布）与提案/确认页状态'
    )
    // 顶部 workflow-bar 与底部 edit-actions 必须分别受门禁约束（分开截，防止底部命中冒充顶部）
    const workflowBody = pageSrc.slice(
      pageSrc.indexOf('class="workflow-bar"'),
      pageSrc.indexOf('class="workflow-bar"') + 1600
    )
    assert(
      /class="btn btn-primary"[\s\S]{0,240}?:disabled="saving \|\| imagePlanBlocking"/.test(workflowBody),
      '顶部「下一步」必须受门禁约束'
    )
    const editActionsBody = pageSrc.slice(
      pageSrc.indexOf('class="edit-actions"'),
      pageSrc.indexOf('class="edit-actions"') + 1600
    )
    assert(
      (editActionsBody.match(/:disabled="saving \|\| imagePlanBlocking"/g) ?? []).length >= 3,
      '底部提交/审核/发布按钮都要受门禁约束'
    )
    const codeNoComments = stripComments(pageSrc)
    assert(
      /v-if="imagePlanBlocking"[^>]*class="alert alert-warning/.test(codeNoComments) &&
        /配图方案还没选/.test(codeNoComments),
      '黄色提示必须真的渲染（不能靠注释通过）'
    )
    assert(/\{\{\s*pg\.summary \|\|/.test(code), '方案卡要真的用 summary 展示完整文字')
    const prevBody = stripComments(sliceFn(pageSrc, 'runEditorPrevious'))
    assert(
      /editorPrevious\.value/.test(prevBody) && /action\.key/.test(prevBody),
      '上一步动作必须消费 previousContentAction 的 key（不能手写死映射）'
    )
    // 采纳后直接给「打开编辑」按钮（不用去别处找）
    assert(
      /adopted\[slot\.streamId\] === true"[\s\S]{0,220}打开编辑/.test(pageSrc) &&
        /@click="openAdoptedEditor\(\)"/.test(pageSrc),
      '采纳后要出现直接打开编辑的按钮'
    )
    // 生成记录自动刷新（DB 已 done，UI 必须刷新）——锁「watch 块体里真的调了 loadRuns」
    assert(/scheduleRunsPoll/.test(code), '要有生成记录轮询（否则一直显示生成中）')
    assert(
      /watch\(\s*\(\) => marketing\.contentGenStreaming,[\s\S]{0,400}loadRuns\(\)/.test(code),
      '流式结束的 watch 块体里要真的调用 loadRuns（不能只提到名字）'
    )
    // 轮询生命周期守卫（卸载后不得重生、切商家要清）
    assert(/runsDisposed/.test(code), '轮询要有卸载守卫')
    const schedBody = sliceFn(pageSrc, 'scheduleRunsPoll')
    assert(/runDisposed|if \(runsDisposed\) return/.test(schedBody), 'scheduleRunsPoll 首行要有 runsDisposed 守卫')
    // 两个新入口的接线（不能只锁函数存在）
    assert(/@click="openAdoptedEditor\(\)"/.test(pageSrc), '「打开编辑」按钮要接 openAdoptedEditor')
    assert(/@click="runEditorNext\(\)"/.test(pageSrc), '「下一步」按钮要接 runEditorNext')
    // 资料包不能恒 done：UI 要传 packReady
    assert(/packReady:/.test(pageSrc), '步骤条要传 packReady（生成失败时不能显示资料包已完成）')
    return '步骤/下一步/流式/轮询 接线齐全'
  })

  await r.check('A12', 'run 结果判定：中止 ≠ 失败；全 rejected 必须算 failed（否则记录显示已取消且无重试）', async () => {
    const modPath = bundleEntry('plugins/marketing/domain/runOutcome.ts', 'run-outcome.mjs')
    const mod = await import(pathToFileURL(modPath).href)
    const derive = mod.deriveGenerationOutcome

    const ok = derive([
      { status: 'fulfilled', value: { aborted: false } },
      { status: 'fulfilled', value: { aborted: false } }
    ])
    assertEq(ok.ok, true, '全部成功 = ok')
    assertEq(ok.cancelled, false, '不是取消')

    const cancelled = derive([
      { status: 'fulfilled', value: { aborted: true } },
      { status: 'fulfilled', value: { aborted: true } }
    ])
    assertEq(cancelled.cancelled, true, '全部中止 = cancelled')
    assertEq(cancelled.errorCode, null, '取消没有 errorCode')

    // 关键回归：三路全 reject（模型/网关整体失败）不能记成 cancelled
    const failed = derive([
      { status: 'rejected', reason: { code: 'OPENCLAW_NOT_READY' } },
      { status: 'rejected', reason: { code: 'DB_ERROR' } },
      { status: 'rejected', reason: null }
    ])
    assertEq(failed.ok, false, '全失败不是 ok')
    assertEq(failed.cancelled, false, '全失败不能算取消（否则 UI 无重试入口）')
    assertEq(failed.errorCode, 'OPENCLAW_NOT_READY', '取第一个失败码')

    const mixed = derive([
      { status: 'fulfilled', value: { aborted: false } },
      { status: 'rejected', reason: { code: 'OPENCLAW_TIMEOUT' } },
      { status: 'fulfilled', value: { aborted: true } }
    ])
    assertEq(mixed.cancelled, false, '有失败时优先算失败')
    assertEq(mixed.errorCode, 'OPENCLAW_TIMEOUT', '失败码透传')

    const partialAbort = derive([
      { status: 'fulfilled', value: { aborted: false } },
      { status: 'fulfilled', value: { aborted: true } }
    ])
    assertEq(partialAbort.ok, true, '部分中止但有成功版本：任务不算失败')
    assertEq(partialAbort.cancelled, false, '不是整体取消')
    return '中止/失败/混合/部分中止 判定正确'
  })

  await r.check('A13', '已通过/已发布：复制正文+复制配图；驳回后收弹窗；动作行按钮高度统一；历史图重开回显', async () => {
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    const code = stripComments(pageSrc)

    // 复制正文 / 复制配图（已通过或已发布时出现）
    assert(/editor\.status === 'approved' \|\| editor\.status === 'published'/.test(code), '复制按钮只在已通过/已发布出现')
    assert(/copyEditorText\(\)/.test(code) && /copyEditorImage\(\)/.test(code), '两个复制按钮要接 handler')
    assert(/navigator\.clipboard\.writeText\(/.test(code), '复制正文走 clipboard.writeText')
    assert(/new ClipboardItem\(/.test(code) && /'image\/png'/.test(code), '复制配图走 ClipboardItem PNG')
    assert(/dataUrlToPngBlob/.test(code), 'jpeg 要先转 PNG（剪贴板只收 PNG）')

    // 驳回后收弹窗：否则流式结果被弹窗挡住
    const reject = stripComments(sliceFn(pageSrc, 'rejectAndRewrite'))
    assert(/closeEditor\(\)/.test(reject), '驳回成功后要收起弹窗（看得到流式结果）')

    // 动作行按钮高度统一：主行不得再混用 btn-sm
    const actionRowMatch = code.match(/class="edit-actions">([\s\S]*?)<\/div>/)
    assert(Boolean(actionRowMatch), '找到动作行')
    assert(!/btn-sm/.test(actionRowMatch[1]), '动作行内按钮不得混用 btn-sm（高度不一致）')

    // 历史配图重开回显：reset 要清 lastImageRunId；过滤只在本次结果存在时才排除
    const reset = stripComments(sliceFn(pageSrc, 'resetImageState'))
    assert(/lastImageRunId\.value = null/.test(reset), '打开/关闭时必须清「本次 run」，否则历史图被误过滤')
    assert(
      /!\(imageResult\.value\?\.level === 'L1' && item\.runId === lastImageRunId\.value\)/.test(code),
      '只有本次 L1 结果在场时才排除同 run（L3 不能藏掉历史）'
    )
    assert(/lastImageRunId\.value = null/.test(stripComments(sliceFn(pageSrc, 'executeImageGeneration'))), '新一轮开始要清上一次 runId')

    // 复制按钮必须真的渲染出来（不是只留 handler）
    assert(
      /<button class="btn" title="[^"]*" @click="copyEditorText\(\)">\s*复制正文/.test(pageSrc),
      '「复制正文」按钮要真的渲染'
    )
    assert(
      /<button\s+class="btn"\s+title="[^"]*"\s+:disabled="copyingImage \|\| imageBusy"\s+@click="copyEditorImage\(\)"/.test(pageSrc),
      '「复制配图」按钮要真的渲染，且生成中禁用'
    )
    assert(/latestImageDataUrl[\s\S]{0,600}level === 'L1'[\s\S]{0,200}return null/.test(code), '本次 L1 在场时不得回落历史图')

    // 顺序回归：任何 watch 都不得在 confirmDialog 声明之前引用它
    // （曾因写在声明前导致 setup 里 TDZ：Cannot access 'confirmDialog' before initialization → 白屏）
    const codeNoComments = stripComments(pageSrc)
    const confirmDecl = codeNoComments.indexOf('const confirmDialog = reactive')
    assert(confirmDecl > 0, '找到 confirmDialog 声明')
    const scriptStart = codeNoComments.indexOf('<script setup')
    assert(scriptStart >= 0, '找到 script setup')
    const beforeDecl = codeNoComments.slice(scriptStart, confirmDecl)
    assert(
      !/watch\s*\([\s\S]{0,400}?confirmDialog/.test(beforeDecl),
      'confirmDialog 声明前不得有 watch 引用它（任何写法都会 TDZ；函数体懒引用不算）'
    )
    const confirmWatch = codeNoComments.indexOf('() => confirmDialog.open')
    assert(confirmWatch > confirmDecl, 'confirmDialog 的 watch 必须写在声明之后')

    // 按钮高度：workflow 主按钮与 Key 行不得再用 btn-sm（只保留紧凑区的 btn-sm）
    // 2026-12-12：主按钮新增「配图方案未选」门禁，disabled 变成 saving || imagePlanBlocking；
    // 断言改为前缀匹配，仍锁「class 是 .btn.btn-primary + disabled 以 saving 开头」，防止退化成 btn-sm。
    assert(/class="btn btn-primary"\s*\n\s*:disabled="saving/.test(pageSrc), 'workflow 主按钮要用 .btn（不得 btn-sm）')
    const keyRow = pageSrc.slice(pageSrc.indexOf('@click="saveImageKey()"') - 300, pageSrc.indexOf('@click="saveImageKey()"'))
    assert(!/btn-sm/.test(keyRow), '配图 Key 行按钮不得用 btn-sm（与输入框同高）')
    // 生图方案：先提案（风格 + 分页 + 每页文字）→ 逐页确认（用途/提示词/参考图）
    assert(/v-model="imagePromptDraft"/.test(pageSrc), '配图区要有可编辑的补充描述输入框')
    assert(/buildImagePlanProposals\(/.test(code), '要能生成 2–3 套方案（先提案后生成）')
    assert(/imageProposalOpen/.test(pageSrc) && /applyImageProposal\(p\)/.test(pageSrc), '方案卡片可选中进入逐页确认')
    assert(/imagePlanPages/.test(pageSrc) && /IMAGE_ROLES/.test(pageSrc), '逐页用途（封面/内容页/细节/对比…）要接线')
    assert(/onImagePageRoleChange/.test(pageSrc), '换用途要重算该页提示词')
    assert(/IMAGE_STYLES/.test(code), '丰富风格库要接线（整组可换风格）')
    assert(/onPageReferenceChange/.test(pageSrc) && /image-ref-input/.test(pageSrc), '逐页可上传参考图（图生图）')
    assert(/imagePromptConfirmDrafts/.test(code), '确认页要展示每页实际发送的提示词')
    assert(/promptMode: 'final'/.test(code), '确认后按最终提示词原样发送')
    assert(/references: imagePlanPages\.value\.map/.test(code), '参考图要随生成请求下发')
    assert(/@click="confirmGenerateImages\(\)"/.test(pageSrc), '确认页要有「确认生成」')
    assert(/lastUsedImagePrompt/.test(pageSrc), '本次实际提示词要可见')
    assert(/@click="resetImagePrompt\(\)">恢复默认/.test(pageSrc), '恢复默认按钮要真的渲染')
    assert(
      /v-if="rec\.prompt"[\s\S]{0,200}@click="useHistoryPrompt\(rec\)"/.test(pageSrc),
      '历史配图要有真的「用此提示词」按钮'
    )
    assert(/res\.composedPrompt/.test(code), '成功后要显示主进程回传的实际发送值')
    assert(/imageSentPrompts/.test(code), '结果区要逐张列出实际发送的提示词')
    assert(/@input="imagePromptEdited = true"/.test(pageSrc), '补充描述手改标记要接线')
    assert(
      /imagePromptEdited\.value \? imagePromptDraft\.value\.trim\(\) : ''/.test(code),
      '手改补充描述要作为整组补充要求'
    )
    // maxlength 必须与归一化上限一致
    assert(/:maxlength="IMAGE_PROMPT_MAX"/.test(pageSrc), '输入框 maxlength 要用 IMAGE_PROMPT_MAX')
    // 清位锁：reset 与失败分支都要清「本次发送提示词」
    assert(/lastUsedImagePrompt\.value = ''/.test(stripComments(sliceFn(pageSrc, 'resetImageState'))), 'reset 要清本次提示词')
    assert(
      /lastUsedImagePrompt\.value = ''/.test(stripComments(sliceFn(pageSrc, 'executeImageGeneration'))),
      '生成失败要清本次提示词'
    )
    // 顺序锁：先判丢弃，再落 ref（否则在途响应会写进别的弹窗）
    const genBody = stripComments(sliceFn(pageSrc, 'executeImageGeneration'))
    const guardIdx = genBody.indexOf('seq !== imageSeq')
    const draftIdx = genBody.indexOf('lastUsedImagePrompt.value = res.composedPrompt')
    assert(guardIdx > 0 && draftIdx > guardIdx, '提示词赋值必须在丢弃判断之后')
    // 复制按钮：说明改 hover title，不再占一行文字；行有外边距。
    // e877f2b（按钮规范收口）起间距迁移到 token（旧 6px/10px 违反 guide「按钮行上下 ≥12」），
    // 断言同步为 var(--space-3)/var(--space-4)，并做三件事防松：去注释后匹配、只允许一条规则
    // （后写的重复 .copy-row 会覆盖前面的 margin）、交叉校验 token 真源（var 未定义时浏览器按
    // invalid 处理、实际 margin 变 0，只看 var 写法会假绿）。
    const pageCode = stripComments(pageSrc)
    assert(/class="copy-row"/.test(pageCode), '复制按钮行用 copy-row（带外边距）')
    const copyRowRuleCount = (pageCode.match(/\.copy-row\s*\{/g) || []).length
    assertEq(copyRowRuleCount, 1, 'copy-row 只能有一条样式规则（重复规则会覆盖外边距）')
    assert(
      /\.copy-row \{[^}]*margin: var\(--space-3\) 0 var\(--space-4\)/.test(pageCode),
      'copy-row 外边距要用 token（--space-3 / --space-4）'
    )
    const styleTokens = read('src/assets/style.css')
    assert(/--space-3:\s*12px/.test(styleTokens), '--space-3 必须在 style.css 定义为 12px（否则 var 未定义 → margin 实际为 0）')
    assert(/--space-4:\s*16px/.test(styleTokens), '--space-4 必须在 style.css 定义为 16px（否则 var 未定义 → margin 实际为 0）')
    assert(!/粘贴到小红书\/抖音（配图会以 PNG 写入剪贴板）/.test(pageSrc), '不能再用一行文字当说明')
    assert(/title="复制正文，可直接粘贴到小红书\/抖音发布页"/.test(pageSrc), '复制正文要有 hover 提示')
    assert(/title="把配图以 PNG 写入剪贴板，可直接粘贴到发布页"/.test(pageSrc), '复制配图要有 hover 提示')
    // 当时提示词：分段折叠 + 复制全文
    assert(
      /class="prompt-section"[\s\S]{0,400}@click="togglePromptSection\(i\)"/.test(pageSrc),
      '当时提示词要真的按段折叠（模板锁，不只函数存在）'
    )
    assert(/class="prompt-head"[\s\S]{0,400}复制全文/.test(pageSrc), '要有「复制全文」按钮')
    assert(/@click="copyPromptText\(\)"/.test(pageSrc), '复制全文要接 copyPromptText')
    assert(/v-for="\(sent, i\) in imageSentPrompts"/.test(pageSrc), '要逐张显示实际发送的提示词')
    assert(/\{\{ sent \}\}/.test(pageSrc), '实际发送提示词要渲染出来')
    // 2026-12 对抗审查修补：空条目不许静默少生成；await 后必须再判丢弃（防关窗后仍付费）
    assert(/prompts\.some\(\(p\) => !p\)/.test(code), '确认页空提示词要拦截（不能静默少生成）')
    assert(
      /await loadImageKeyStatus\(\)[\s\S]{0,300}?seq !== imageSeq/.test(genBody),
      'await 之后必须再判一次丢弃（否则关窗/切内容仍会发起付费生成）'
    )
    // 部分失败：结果图带 promptIndex、失败张要标出来；L3 不显示「实际发送」
    assert(/img\.promptIndex \?\? i/.test(pageSrc), '结果图按 promptIndex 标「第几张」（失败时不能按成功顺序错位）')
    assert(/failedIndexes/.test(pageSrc), '未生成张要标出来')
    assert(
      /imageResult\?\.level === 'L1' && imageSentPrompts\.length/.test(pageSrc),
      'L3 语义是「未生成」，不能显示「实际发送」列表'
    )
    // 结果返回后的三道丢弃判断都要在：提示词/结果/图片 URL 任一提前落 ref 都会造成 A 的结果写进 B（M4）
    const seqGuardCount = (genBody.match(/seq !== imageSeq/g) || []).length
    assert(seqGuardCount >= 4, `结果处理路径至少要 4 处 seq 守卫（实际 ${seqGuardCount}）`)
    for (const assign of [
      'lastUsedImagePrompt.value = res.composedPrompt',
      'imageDataUrls.value = urls',
      'imageResult.value = res'
    ]) {
      const at = genBody.indexOf(assign)
      assert(at > 0, `找不到赋值：${assign}`)
      assert(genBody.lastIndexOf('seq !== imageSeq', at) > 0, `${assign} 之前必须有 seq 丢弃判断`)
    }
    // 部分失败：保留确认页草稿 + 不能承诺「只重试失败的张」（实际是全量重生成）
    assert(/if \(failed > 0\)/.test(genBody), '部分失败要分支处理（不能无条件清草稿）')
    assert(/重新请求全部/.test(pageSrc), '部分失败的提示要如实说明会重新请求全部张数')
    // 生成中不允许改张数/编辑确认草稿/无提示覆盖草稿
    assert(/:disabled="imageBusy"[\s\S]{0,80}?@click="setImageCount\(n\)"/.test(pageSrc), '生成中张数选择要禁用')
    assert(/imageConfirmOpen\.value \|\| imageProposalOpen\.value\)[\s\S]{0,160}?方案页已打开/.test(code), '方案/确认页已打开时再点生成要提示，不能静默覆盖')
    // 生成中关闭必须二次确认（IPC 已发出后无法停止计费）
    assert(/if \(imageBusy\.value\)[\s\S]{0,200}?openConfirm\(/.test(stripComments(sliceFn(pageSrc, 'requestCloseEditor'))), '生成中关闭要二次确认')
    // 确认页上限用共享常量（=600），不能继续硬编码
    assert(/:maxlength="IMAGE_FINAL_PROMPT_MAX"/.test(pageSrc), '确认页 textarea 上限要用共享常量')
    // 全部成功后 600 字最终词不能丢：保存上次确认方案 + 内容快照，重开确认页复用
    assert(/lastConfirmedImagePlan/.test(code), '要保存上次确认的整套方案')
    assert(
      /lastConfirmedImagePlan\.value\.length === count[\s\S]{0,200}?lastConfirmedImageSnapshot\.value === snapshotOf\(c\)/.test(
        code
      ),
      '内容未变、张数一致时才复用上次确认方案'
    )
    // 生成中关闭：必须同时提示未保存正文也会丢（不能只提示图片）
    assert(
      /dirtyHint[\s\S]{0,400}?openConfirm\(/.test(stripComments(sliceFn(pageSrc, 'requestCloseEditor'))),
      '生成中关闭要把 dirty 提示合并进确认文案'
    )
    // 2026-12-11 用户反馈：文案生成失败/网关未就绪时仍能进空草稿点配图，流程不对
    const storeSrc = read('plugins/marketing/ui/store.ts')
    assert(
      /waitGatewayReady/.test(storeSrc) && /gateway\.ensureReady\(\)/.test(storeSrc),
      '发起生成前必须先等 OpenClaw 就绪（启动/维护中不白建草稿）'
    )
    assert(/gatewayWaiting/.test(storeSrc) && /gatewayWaiting/.test(pageSrc), '等待网关要有可见态（页面能显示并停止）')
    assert(/停止等待/.test(pageSrc), '等待网关时可停止，避免一直转圈')
    assert(
      /imageCopyReady/.test(pageSrc) && /文案还没生成成功，暂时不能生成配图/.test(pageSrc),
      '空草稿（生成失败占位）不允许配图'
    )
    assert(/allowMissingDraft: true/.test(pageSrc), '重试允许在空草稿已被清理时回落新建')
    assert(/failedRefreshTimer/.test(pageSrc), '失败清理后要补一次刷新，空草稿才能从列表消失')
    // P1：参考图学风格 + AI 方案建议接线
    const storeCode = read('plugins/marketing/ui/store.ts')
    assert(/learnImageStyle\b/.test(storeCode) && /suggestImagePlans\b/.test(storeCode), 'store 要暴露学风格/AI 方案方法')
    assert(/styles\.learn/.test(storeCode) && /planSuggest/.test(storeCode), 'store 要调 styles.learn / planSuggest 通道')
    assert(/从参考图学风格/.test(pageSrc) && /styleLearnDraft/.test(pageSrc), '页面要有「从参考图学风格」面板')
    assert(/AI 按文案再出方案/.test(pageSrc) && /suggestPlansByAI/.test(pageSrc), '方案页要有 AI 再出方案按钮')
    assert(/applyReferencesToAllPages/.test(pageSrc), '参考图支持应用到全部页（一致性）')
    assert(/allImageStyles/.test(pageSrc), '风格下拉要合并「内置 + 学到的」风格')
    const mainSrc = read('plugins/marketing/main.ts')
    assert(
      /createImageAssistant/.test(mainSrc) && /setImageAssistant/.test(mainSrc),
      'main.ts 要装配 AI 助手（学风格/方案）'
    )
    assert(
      /createImageStylesStore/.test(mainSrc) && /setImageStylesStore/.test(mainSrc),
      'main.ts 要装配本地风格库（插件 KV）'
    )
    // P2：账号风格锁定 / 封面 A/B / 质检 / 发布包
    assert(/getImageStyleLock/.test(storeCode) && /setImageStyleLock/.test(storeCode), 'store 要暴露账号风格锁定')
    assert(/锁定为账号默认/.test(pageSrc) && /toggleImageStyleLock/.test(pageSrc), '确认页要能锁定账号默认风格')
    assert(/封面 A\/B 试稿/.test(pageSrc) && /applyAbVariant/.test(pageSrc), '确认页要支持封面 A/B 试稿并回填')
    assert(/evaluateImageQuality/.test(storeCode) && /runImageQuality/.test(pageSrc), '生成后要自动质检评分')
    assert(/exportImagePackage/.test(storeCode) && /exportCurrentImages/.test(pageSrc), '结果区要能导出发布包')
    // A/B 状态失效必须覆盖换风格/换用途/重新提案/恢复默认/改张数（对抗审查 F1）
    for (const fn of [
      'reopenImageProposals',
      'onImagePlanStyleChange',
      'onImagePageRoleChange',
      'resetImageConfirmDrafts',
      'setImageCount'
    ]) {
      assert(
        /clearAbMode\(/.test(stripComments(sliceFn(pageSrc, fn))),
        `${fn} 必须清 A/B 状态（否则旧 A/B 页回填新方案）`
      )
    }
    const executeBody = stripComments(sliceFn(pageSrc, 'executeImageGeneration'))
    assert(/imageAbReady\.value = false/.test(executeBody), '新生成开始要复位 A/B ready（F3）')
    assert(/imageQualitySeq \+= 1/.test(executeBody), '新生成要作废旧质检响应（F9）')
    const abBody = stripComments(sliceFn(pageSrc, 'applyAbVariant'))
    assert(/role: 'cover'/.test(abBody), 'A/B 回填必须同时补 role=cover（F16）')
    assert(
      /const selectedPrompt = imagePlanPages\.value\[index\]\?\.prompt/.test(abBody) &&
        /prompt: selectedPrompt/.test(abBody),
      'A/B 选版要真正使用用户改后的词（只读 drafts 不用会假绿）'
    )
    // 顺序锁：必须先 clearAbMode 再取页，否则会把 A/B 封面写回正稿
    for (const fn of ['onImagePageRoleChange', 'removePageReference']) {
      const body = stripComments(sliceFn(pageSrc, fn))
      const clearIdx = body.indexOf('clearAbMode(')
      const readIdx = body.indexOf('imagePlanPages.value[index]')
      assert(clearIdx >= 0 && readIdx > clearIdx, `${fn} 必须先清 A/B 再取页（P2-3）`)
    }
    // 早退守卫之后才清 A/B：否则早退会丢恢复点
    const openBody = stripComments(sliceFn(pageSrc, 'openImagePromptConfirm'))
    assert(
      openBody.indexOf('clearAbMode(false)') > openBody.indexOf('方案页已打开'),
      'openImagePromptConfirm 的 A/B 清理必须在早退守卫之后（P2-1）'
    )
    assert(/setImageStyleLock\(pid, null\)/.test(stripComments(sliceFn(pageSrc, 'deleteLearnedStyle'))), '删除学到的风格要清账号锁（F5）')
    assert(/cancelCoverAb\(\)/.test(stripComments(sliceFn(pageSrc, 'onPageReferenceChange'))), 'A/B 中上传参考图要先退出 A/B（不静默丢图）')
    {
      const body = stripComments(sliceFn(pageSrc, 'onPageReferenceChange'))
      const cancelIdx = body.indexOf('cancelCoverAb()')
      const readIdx = body.indexOf('imagePlanPages.value[index]')
      assert(cancelIdx >= 0 && readIdx > cancelIdx, 'onPageReferenceChange 必须先退出 A/B 再取页（否则丢图）')
    }
    for (const fn of ['onPageReferenceChange', 'removePageReference', 'applyReferencesToAllPages', 'applyImageProposal']) {
      assert(/clearAbMode\(/.test(stripComments(sliceFn(pageSrc, fn))), `${fn} 必须清 A/B 状态`)
    }
    assert(
      /if \(!imageAbMode\.value\) \{[\s\S]{0,160}lastConfirmedImagePlan/.test(code),
      'A/B 试稿不能写进上次正稿（F16）'
    )
    const imageSrc = read('plugins/marketing/main/ipc/image.ts')
    for (const channel of ['styles:lock:get', 'styles:lock:set', 'images:quality', 'images:export']) {
      assert(imageSrc.includes(channel), `image IPC 要有 ${channel} 常量`)
    }
    for (const handler of ['quality', 'export', 'stylesLockGet', 'stylesLockSet']) {
      assert(
        new RegExp(`channelHandle\\(\\s*MARKETING_IMAGE_CHANNELS\\.${handler}`).test(imageSrc),
        `MARKETING_IMAGE_CHANNELS.${handler} 必须真的注册 handler`
      )
    }
    assert(/setImageExportDataDir/.test(mainSrc), 'main.ts 要注入导出 dataDir')
    // 对抗审查修复：状态/竞态的行为锁（防「字符串还在但逻辑被改坏」）
    assert(
      /String\(c\.title \?\? ''\)\.trim\(\)/.test(code),
      '配图门禁要允许「只写标题」的草稿（P1-6）'
    )
    assert(
      /finalPrompts\[index\] \?\? page\.prompt/.test(code),
      '确认生成时要把 drafts 回写方案页（否则复用丢逐页改词，F1）'
    )
    assert(/lastConfirmedImageStyleId/.test(code), '复用上次方案要同时恢复 styleId（F13）')
    assert(
      /gatewayWaitCancelled = true[\s\S]{0,120}gatewayWaiting\.value = false/.test(stripComments(storeCode)),
      'clearGenerate 要复位等待态（否则切商家后卡在等待，P1-5）'
    )
    assert(/genStarting/.test(pageSrc), '生成/重试按钮要绑 genStarting（防连点开第二轮，P2-2）')
    assert(
      /editor\.value\?\.id !== editorId/.test(code),
      '参考图 FileReader/在途响应要校验内容身份（P2-4/P2-12）'
    )
    assert(/imageRefPending/.test(code), '参考图读取在途要禁用确认生成（P2-4）')
    assert(/image-plan-pages/.test(pageSrc), '方案卡片要展示每页文字（P2-5）')
    const retryBody = stripComments(sliceFn(pageSrc, 'retryRun'))
    assert(
      /genStarting\.value = true/.test(retryBody) && /genStarting\.value = false/.test(retryBody),
      'retryRun 必须自己置位/复位 genStarting（否则重试连点仍可开第二轮，复核发现）'
    )
    const preloadSrc = read('electron/preload/index.ts')
    for (const channel of [
      'marketing:content:images:styles:list',
      'marketing:content:images:styles:save',
      'marketing:content:images:styles:remove',
      'marketing:content:images:styles:learn',
      'marketing:content:images:styles:lock:get',
      'marketing:content:images:styles:lock:set',
      'marketing:content:images:quality',
      'marketing:content:images:export',
      'marketing:content:images:plan:suggest'
    ]) {
      assert(preloadSrc.includes(channel), `preload 要暴露 ${channel}`)
    }
    return '复制/驳回收窗/按钮高度/历史回显/生图提示词 均已处理'
  })

  await r.check('A15', '生图提示词：从选题+正文首句派生短描述（≤160 字），可归一化/回落默认', async () => {
    const modPath = bundleEntry('plugins/marketing/ui/imagePrompt.ts', 'image-prompt.mjs')
    const mod = await import(pathToFileURL(modPath).href)
    const { deriveImagePrompt, deriveImagePrompts, normalizeImagePrompt, IMAGE_PROMPT_MAX } = mod

    const derived = deriveImagePrompt({
      topic: 'umiclaw的宣传',
      title: '标题兜底',
      content: '先说结论：不敲命令行，也能在自己电脑上把 AI 用起来。后面还有很多正文不应当被拼进来。'
    })
    assert(derived.includes('umiclaw的宣传'), '包含选题（主体）')
    assert(derived.includes('先说结论'), '包含正文首句作为画面线索')
    assert(!derived.includes('后面还有很多正文'), '不能把整段正文拼进来（只取首句）')
    assert(derived.length <= IMAGE_PROMPT_MAX, '总长 ≤ 160 字')
    assert(/封面|小红书/.test(derived), '带封面取向')
    assert(!/[#*`>_]/.test(derived), '不带 markdown 记号')

    const noContent = deriveImagePrompt({ topic: '夏日饮品' })
    assert(noContent.startsWith('夏日饮品'), '空正文回落选题')
    assert(noContent.length <= IMAGE_PROMPT_MAX, '空正文也不超长')
    const noSubject = deriveImagePrompt({})
    assert(noSubject.includes('封面主题'), '没有选题/标题时默认主体用中性「封面主题」')

    // 用户输入：空 → 默认；空白压平；超长截断；markdown 链接取文字
    assertEq(normalizeImagePrompt('', 'fallback'), 'fallback', '空输入回落默认')
    assertEq(normalizeImagePrompt('     ', 'fallback'), 'fallback', '纯空白回落默认')
    assertEq(normalizeImagePrompt('  主体   清晰  ', 'x'), '主体 清晰', '空白压平')
    const long = normalizeImagePrompt('画面'.repeat(200), 'x')
    assertEq(long.length, IMAGE_PROMPT_MAX, '超长按上限截断')
    assertEq(normalizeImagePrompt('[主体](https://a.com) **场景**', 'x'), '主体 场景', '去 markdown 记号/链接')

    // 追加句回填必须还原成草稿（否则再生成会叠加两次，审查 P7 反例）
    const sharedPath = bundleEntry('plugins/marketing/shared/promptText.ts', 'prompt-text.mjs')
    const shared = await import(pathToFileURL(sharedPath).href)
    const note = shared.SINGLE_PROMPT_NOTE
    const composed = '一只猫。' + note
    assertEq(shared.stripComposedPrompt(composed), '一只猫', '回填要剥掉追加句')
    assert(!shared.stripComposedPrompt(composed).includes('画面比例'), '剥掉后不含比例句')
    assertEq(shared.stripComposedPrompt('一只猫。' + note + '。' + note), '一只猫', '重复追加也能还原')

    // 长标题不能把风格后缀整体切掉（审查 P6）
    const longTitle = '很长的标题'.repeat(30)
    const longDerived = deriveImagePrompt({ title: longTitle })
    assert(longDerived.length <= IMAGE_PROMPT_MAX, '长标题仍 ≤ 160')
    assert(longDerived.endsWith('（画面干净，主题突出，封面构图）'), '长标题也要保留风格后缀')
    // emoji 不能切出孤立代理字符（真实代理区间 + 足够长的用例，确保触发截断）
    const emojiDerived = deriveImagePrompt({ topic: "📷".repeat(80), content: "🎉".repeat(300) })
    const hasLoneSurrogate = (text) => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1)
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true
          i += 1
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true
        }
      }
      return false
    }
    assert(hasLoneSurrogate(emojiDerived) === false, '不能切出孤立代理字符')
    assert(Array.from(emojiDerived).length <= IMAGE_PROMPT_MAX + 1, 'emoji 用例确实触发截断且不超限')
    assert(emojiDerived.endsWith('（画面干净，主题突出，封面构图）'), 'emoji 用例也保后缀')
    // topic 只有空白时要回落到 title
    const blankTopic = deriveImagePrompt({ topic: '   ', title: '夏日饮品' })
    assert(blankTopic.startsWith('夏日饮品'), '空白选题回落标题')
    // 正文首句截断 60 字
    const longSentence = deriveImagePrompt({ topic: 't', content: '一'.repeat(200) + '。后面' })
    assert(!longSentence.includes('二'), '只取首句')
    assert(longSentence.length <= IMAGE_PROMPT_MAX, '首句超长仍受总上限约束')

    // 多张：逐张派生 + 与 domain 共用的组装函数（确认页=实际发送值）
    const multi = deriveImagePrompts({ topic: '夏日饮品', content: '第一句。第二句。第三句。' }, 3)
    assertEq(multi.length, 3, '选 3 张要派生 3 条描述')
    assert(multi[0].includes('第一句'), '第 1 张用正文首句')
    assert(multi[1].includes('第二句') && multi[2].includes('第三句'), '后续张取正文后续句子作不同线索')
    assert(multi.every((text) => text.length <= IMAGE_PROMPT_MAX), '每条都受 160 上限约束')
    assertEq(deriveImagePrompts({}, 2).length, 2, '空内容也要给出可编辑的条目数')

    const composedList = shared.composePromptList(['甲', '乙'], 3)
    assertEq(composedList.length, 3, 'composePromptList 按 count 补齐')
    assert(composedList[2].startsWith('甲'), '描述不足 count 时循环取用')
    assert(composedList.every((text) => text.includes(note)), '每条都追加固定画面句')
    assertEq(shared.composeSinglePrompt('一只猫。'), '一只猫。' + note, '描述末尾已有句号时不重复')
    assertEq(shared.stripComposedPrompt(composedList[0]), '甲', '组装结果能被回填还原')
    return '生图提示词派生/归一化/边界正确'
  })

  await r.check('A16', '当时提示词分段：按【段名】切段计字数，知识库/角色状态默认折叠', async () => {
    const modPath = bundleEntry('plugins/marketing/ui/promptSections.ts', 'prompt-sections.mjs')
    const mod = await import(pathToFileURL(modPath).href)
    const { splitPromptSections, initialPromptExpanded } = mod

    const snapshot = [
      '【任务】content-draft（平台=xiaohongshu）',
      '【选题】umiclaw的宣传',
      '',
      '【商家资料】',
      '名称：UMISI AI工作室',
      '',
      '【商家知识库】（4/4 条，全部注入）',
      '[1] 《README》',
      '很长很长的知识库正文……',
      '',
      '【本版角度】干货：讲清楚步骤',
      '前言部分'
    ].join('\n')
    const sections = splitPromptSections(snapshot)
    const titles = sections.map((s) => s.title)
    assert(titles.includes('【任务】'), '切出【任务】')
    assert(titles.includes('【商家资料】'), '切出【商家资料】')
    assert(titles.includes('【商家知识库】'), '切出【商家知识库】')
    assert(titles.includes('【本版角度】'), '切出【本版角度】')
    const kb = sections.find((s) => s.title === '【商家知识库】')
    assert(!kb.defaultExpanded, '知识库默认折叠')
    assertEq(kb.body.includes('【本版角度】'), false, '段正文不串下一段')
    assertEq(sections.find((s) => s.title === '【任务】').defaultExpanded, true, '任务默认展开')
    assertEq(sections.find((s) => s.title === '【商家资料】').defaultExpanded, true, '资料默认展开')
    const totalChars = sections.reduce((sum, s) => sum + s.chars, 0)
    assert(totalChars > snapshot.length * 0.5 && totalChars <= snapshot.length, '各段字数合计不超过原文（空白被裁）')

    // 行内引用【...】不能当段标题（知识库正文里经常出现）
    const inline = splitPromptSections('【任务】x\n正文里提到【商家资料】这个词，不应切段')
    assertEq(inline.length, 1, '行内【】不切段')
    assert(inline[0].body.includes('【商家资料】'), '行内【】保留在正文')

    // 真实平台规则段名 23 字（小红书）必须切出来（审查 P1）
    const platformRule = splitPromptSections(
      '【商家知识库】（1/1 条）\n内容\n【发布平台规则：小红书（xiaohongshu）】\n标题≤20字'
    )
    assert(
      platformRule.some((s) => s.title.startsWith('【发布平台规则')),
      '23 字平台规则段要切出来'
    )
    assert(platformRule.find((s) => s.title === '【商家知识库】').body.includes('内容'), '知识库正文保留')
    // 行首但非白名单的伪标题（知识库里的【本鱼状态】）不能切段（审查 P2）
    const pseudo = splitPromptSections('【商家知识库】（1/1 条）\n正文\n【本鱼状态】\n状态正文\n【本版角度】x')
    assertEq(pseudo.length, 2, '伪标题不切段：知识库 + 本版角度')
    assert(pseudo[0].body.includes('【本鱼状态】'), '伪标题保留在知识库正文')
    assert(pseudo[0].body.includes('状态正文'), '伪标题后的正文仍属于知识库')

    // 新段名【商家资料库】（改名后生成的新快照）也要识别 + 默认折叠
    const renamed = splitPromptSections('【商家资料库】（4/4 条，全部注入）\n正文\n【本版角度】x')
    assertEq(renamed[0].title, '【商家资料库】', '新段名要切出来')
    assertEq(renamed[0].defaultExpanded, false, '商家资料库默认折叠')
    // 旧快照的【商家知识库】仍兼容（历史版本不能打不开）
    assert(splitPromptSections('【商家知识库】\n正文')[0].title === '【商家知识库】', '旧段名兼容')
    const noHeading = splitPromptSections('纯文本没有段标题')
    assertEq(noHeading.length, 1, '无段标题时只有一段')
    assertEq(noHeading[0].title, '（前言）', '无标题记为前言')
    assertEq(splitPromptSections('').length, 0, '空快照返回空数组')

    const expanded = initialPromptExpanded(sections)
    assertEq(expanded[sections.indexOf(kb)], false, '默认展开状态：知识库收起')
    assertEq(expanded[0], true, '默认展开状态：第一段展开')
    return '提示词分段/折叠规则正确'
  })

  await r.check(
    'A17',
    '只出封面资产：记录/保留策略（20 次、30 天）/启动清扫 cover-* 悬空目录，不碰 img-*',
    async () => {
      const mod = await import(
        pathToFileURL(bundleEntry('plugins/marketing/domain/coverImages.ts', 'cover-images.mjs')).href
      )
      const {
        createCoverImagesStore,
        COVER_IMAGES_MAX,
        COVER_IMAGE_MAX_AGE_MS,
        isCoverRunId,
        shouldRecordCover
      } = mod

      // 行为 1：add N+1 次 → 只保留 N 条，最旧目录被删（保留策略要真的动目录，不只截数组）
      const root = join(tmpRoot, 'covers')
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root, { recursive: true })
      const removed = []
      const mem = new Map()
      const kv = {
        get: async (k) => mem.get(k) ?? null,
        set: async (k, v) => {
          if (v === null) mem.delete(k)
          else mem.set(k, v)
        }
      }
      let clock = 1_700_000_000_000
      const makeStore = () =>
        createCoverImagesStore({
          kv,
          assetsRoot: root,
          now: () => clock,
          removeDir: (dir) => {
            removed.push(dir)
            rmSync(dir, { recursive: true, force: true })
          }
        })
      const store = makeStore()
      for (let i = 0; i <= COVER_IMAGES_MAX; i += 1) {
        const runId = `cover-t${i}-a`
        mkdirSync(join(root, runId), { recursive: true })
        clock = 1_700_000_000_000 + i * 1000
        await store.add({ runId, prompts: [`提示词${i}`], images: [{ assetRel: 'p.jpg', localPath: null }] })
      }
      const list = await store.list()
      assertEq(list.length, COVER_IMAGES_MAX, `最多保留 ${COVER_IMAGES_MAX} 次封面`)
      assertEq(list[0].runId, `cover-t${COVER_IMAGES_MAX}-a`, '最新记录在前')
      assertEq(list[0].count, 1, '记录张数')
      assertEq(list[0].assetRel, 'p.jpg', '记录首图路径')
      assertEq(existsSync(join(root, 'cover-t0-a')), false, '超限的最旧目录已删')
      assertEq(removed.length >= 1, true, '保留策略真的删了目录')

      // 行为 2：30 天后新生成 → 旧记录全部剪枝（无新生成时由启动清扫剪）
      clock += COVER_IMAGE_MAX_AGE_MS + 1000
      mkdirSync(join(root, 'cover-new-a'), { recursive: true })
      await store.add({ runId: 'cover-new-a', prompts: ['新'], images: [] })
      assertDeepEq(
        (await store.list()).map((item) => item.runId),
        ['cover-new-a'],
        '超过 30 天的记录被剪枝'
      )

      // 行为 3：KV 损坏 fail-open（不抛、按空表）
      mem.set('cover-images:v1', 'not-json')
      assertEq((await store.list()).length, 0, 'KV 损坏按空表，不影响生成')

      // 行为 4：启动清扫——保留被引用的 cover、删悬空 cover、绝不碰 img-*
      const sweepRoot = join(tmpRoot, 'covers-sweep')
      rmSync(sweepRoot, { recursive: true, force: true })
      mkdirSync(join(sweepRoot, 'cover-keep-a'), { recursive: true })
      mkdirSync(join(sweepRoot, 'cover-stale-a'), { recursive: true })
      mkdirSync(join(sweepRoot, 'img-content-a'), { recursive: true })
      const mem2 = new Map()
      const kv2 = {
        get: async (k) => mem2.get(k) ?? null,
        set: async (k, v) => {
          if (v === null) mem2.delete(k)
          else mem2.set(k, v)
        }
      }
      let clock2 = Date.now()
      const store2 = createCoverImagesStore({
        kv: kv2,
        assetsRoot: sweepRoot,
        now: () => clock2,
        removeDir: (dir) => rmSync(dir, { recursive: true, force: true })
      })
      await store2.add({ runId: 'cover-keep-a', prompts: ['keep'], images: [] })
      clock2 = Date.now() + 7 * 60 * 60 * 1000 // 超过悬空目录最小保留期 6h
      const swept = await store2.sweepOrphans()
      assertEq(existsSync(join(sweepRoot, 'cover-keep-a')), true, '被记录引用的封面目录保留')
      assertEq(existsSync(join(sweepRoot, 'cover-stale-a')), false, '悬空 cover 目录被清扫')
      assertEq(existsSync(join(sweepRoot, 'img-content-a')), true, '内容配图 img-* 目录不受影响')
      assertEq(swept.orphans, 1, '悬空目录计数')
      assertEq(store2.isEnabled(), true, 'KV 注入时启用')
      assertEq((await createCoverImagesStore({ kv: null, assetsRoot: sweepRoot }).sweepOrphans()).orphans, 0, 'KV 未注入时清扫不动作（防误删）')

      // 行为 5：类型守卫 / 判定方向 / 非 cover runId 拒绝
      assertEq(isCoverRunId('cover-abc-1'), true, 'cover-* 认作封面')
      assertEq(isCoverRunId('img-abc-1'), false, 'img-* 不是封面')
      assertEq(isCoverRunId('../cover-a-b'), false, '路径穿越不是封面')
      assertEq(shouldRecordCover({ contentId: '', runId: 'cover-a-b', level: 'L1' }), true, '无 contentId 的 L1 封面要记录')
      assertEq(shouldRecordCover({ contentId: 'c1', runId: 'cover-a-b', level: 'L1' }), false, '有 contentId 走内容索引')
      assertEq(shouldRecordCover({ contentId: '', runId: 'cover-a-b', level: 'L3' }), false, 'L3 不出图不记录')
      assertEq(shouldRecordCover({ contentId: '', runId: 'img-a-b', level: 'L1' }), false, 'img-* 不记录')
      let bad = null
      try {
        await store2.add({ runId: 'img-x-y', prompts: [], images: [] })
      } catch (e) {
        bad = e
      }
      assertEq(bad?.code, 'VALIDATION_ERROR', '非 cover-* 记录被拒')

      // 结构锁：IPC 生成成功后写记录 + 插件激活时建店并启动清扫
      const imageSrc = read('plugins/marketing/main/ipc/image.ts')
      assert(/setCoverImagesStore/.test(imageSrc), 'image.ts 暴露封面记录 setter')
      assert(/shouldRecordCover\(/.test(imageSrc) && /coverImages\.add\(/.test(imageSrc), 'L1 封面生成后写记录')
      const mainSrc = read('plugins/marketing/main.ts')
      assert(/createCoverImagesStore/.test(mainSrc), 'main.ts 创建封面记录店')
      assert(/sweepOrphans\(\)/.test(mainSrc), 'main.ts 激活时启动清扫')
      return '保留 20 次/30 天 + 启动清扫 cover-*（不碰 img-*）+ 接线齐全'
    }
  )

  await r.check(
    'A18',
    '配图确认页「图上文字」提示：解析最终提示词（与发送同源），压缩/改词时提示可改',
    async () => {
      const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
      assert(/parsePromptTextSection/.test(pageSrc), '确认页要解析提示词里的图文字')
      assert(/imagePageTextHints/.test(pageSrc), '逐页图上文字提示状态在位')
      assert(pageSrc.includes('图上文字'), '确认页要显示「图上文字」预览')
      assert(
        /imagePageTextHints\[i\]\?\.clipped/.test(pageSrc),
        '与方案标题/要点不一致时要显示可操作提示（压缩或用户改过提示词）'
      )
      assert(/imageTextClipped|image-text-clipped/.test(pageSrc), '压缩提示用独立告警样式')
      // 解析函数来自 imagePlan 单一真源（不在页面里另写一套）
      const planSrc = read('plugins/marketing/ui/imagePlan.ts')
      assert(/export function parsePromptTextSection/.test(planSrc), '解析函数由 imagePlan 导出')
      assert(/export function clipImageText/.test(planSrc), '语义截断由 imagePlan 导出')
      return '图上文字解析/提示/样式接线齐全'
    }
  )

  await r.check('A14', 'ModalShell 键盘/焦点接线：挂载注册、ESC 关闭、输入法跳过、卸载摘监听并归还焦点', async () => {
    const modPath = bundleEntry('plugins/marketing/ui/modalA11y.ts', 'modal-a11y.mjs')
    const mod = await import(pathToFileURL(modPath).href)

    const events = []
    let handler = null
    let focusCalls = 0
    let restoreTarget = 'unset'
    const env = {
      addKeydown: (h) => { handler = h; events.push('add') },
      removeKeydown: (h) => { if (h === handler) events.push('remove') },
      captureFocus: () => 'trigger-button',
      focusPanel: () => { focusCalls += 1 },
      restoreFocus: (target) => { restoreTarget = target }
    }
    let escapes = 0
    const a11y = mod.createModalA11y(env, () => { escapes += 1 })

    a11y.open()
    assertEq(focusCalls, 1, '打开要聚焦面板')
    assert(events.filter((e) => e === 'add').length === 1, '打开要注册 keydown（只一次）')
    let prevented = 0
    handler({ key: 'Escape', isComposing: false, preventDefault: () => { prevented += 1 } })
    assertEq(escapes, 1, 'ESC 要触发关闭')
    assertEq(prevented, 1, 'ESC 要 preventDefault')
    handler({ key: 'Escape', isComposing: true, preventDefault: () => { prevented += 1 } })
    assertEq(escapes, 1, '输入法组合态的 ESC 不能关弹窗')
    handler({ key: 'Enter', preventDefault: () => {} })
    assertEq(escapes, 1, '非 ESC 键不关')

    a11y.open()
    assertEq(events.filter((e) => e === 'add').length, 1, '重复 open 幂等（不重复注册）')

    a11y.close()
    assertEq(restoreTarget, 'trigger-button', '关闭要归还焦点给打开前元素')
    assert(events.includes('remove'), '关闭要摘掉 keydown')
    assertEq(escapes, 1, '已关闭后再按 ESC 不再触发')
    a11y.close()
    assertEq(events.filter((e) => e === 'remove').length, 1, '重复 close 幂等')

    // 再开一次：监听要能重新挂上（对应重开弹窗）
    a11y.open()
    assertEq(events.filter((e) => e === 'add').length, 2, '重开要重新注册监听')
    a11y.close()
    return '挂载/ESC/组合态/幂等/焦点归还 均正确'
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
    // a11y：已收进 ModalShell（挂载即打开）
    const modalSrc = read('plugins/marketing/ui/components/ModalShell.vue')
    for (const needle of ['role="dialog"', 'aria-modal="true"', 'aria-labelledby']) {
      assert(modalSrc.includes(needle), `ModalShell 要有 ${needle}`)
    }
    assert(/a11y\.open\(\)/.test(modalSrc) && /a11y\.close\(\)/.test(modalSrc), '挂载/卸载要接 a11y')
    assert(!/watch\(\s*\(\) =>/.test(modalSrc), '不得再用 watch(visible) 接线')
    // env 接线锁：ESC 再次「装上但没接」的回归必须红（addKeydown 空操作/restoreFocus 空操作）
    assert(/addEventListener\('keydown'/.test(modalSrc), 'ModalShell 必须真的注册 keydown')
    assert(/removeEventListener\('keydown'/.test(modalSrc), 'ModalShell 必须真的摘掉 keydown')
    assert(/captureFocus/.test(modalSrc) && /panelRef\.value\?\.focus\(\)/.test(modalSrc), '打开要捕获焦点并聚焦面板')
    assert(/restoreFocus/.test(modalSrc) && /instanceof HTMLElement\) target\.focus\(\)/.test(modalSrc), '关闭要真的归还焦点')
    assert(/<ModalShell v-if="editor"/.test(pageSrc), '内容中心要用统一弹窗外壳')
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
