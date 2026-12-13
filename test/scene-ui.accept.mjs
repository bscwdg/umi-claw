// test/scene-ui.accept.mjs —— 内容中心「口吻/场景」+「只出封面」入口（源码级接线锁）
//
// 为什么要单独一套：场景功能横跨四层——shared/scenes.ts（常量真源）→ store（类型/映射/透传）
// → main/ipc（回传生效场景 + 重试游标）→ 页面（tab/素材输入/面板摘要）。任何一层漏传，
// 表现都是「界面上选了个人分享，生成出来还是商家广告」，而单看某一层全是绿的。
// 所以这里既打真源码（bundle 后行为断言），也静态核对每一层的接线字面量。
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')

/** 截取 `startMarker` 到 `endMarker` 之间的源码；找不到返回空串（断言会直接红，不会假绿） */
function between(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker)
  if (start < 0) return ''
  const end = src.indexOf(endMarker, start + startMarker.length)
  return end < 0 ? src.slice(start) : src.slice(start, end)
}

/** 截取一个 interface/type 声明块：到行首的 `}` 为止（内部 inline 泛型的花括号不会截断） */
function blockOf(src, startMarker) {
  const start = src.indexOf(startMarker)
  if (start < 0) return ''
  const end = src.indexOf('\n}', start)
  return end < 0 ? '' : src.slice(start, end + 2)
}

const r = new Recorder('scene-ui（内容中心口吻/场景 + 只出封面入口接线）')

try {
  // ── S1：shared/scenes.ts 常量真源（bundle 真源码做行为断言） ──
  const scenesPath = bundleEntry('plugins/marketing/shared/scenes.ts', 'marketing-scenes.mjs')
  const scenes = await import(pathToFileURL(scenesPath).href)
  const scenesSrc = read('plugins/marketing/shared/scenes.ts')

  await r.check('S1', 'scenes.ts 四场景常量/labels/hints/角度表都真实导出且值正确', async () => {
    assertEq(
      JSON.stringify(scenes.CONTENT_SCENES),
      JSON.stringify(['marketing', 'share', 'announcement', 'knowledge']),
      '场景枚举顺序固定（UI tab 顺序 + 主进程校验白名单）'
    )
    assertEq(scenes.DEFAULT_CONTENT_SCENE, 'marketing', '默认场景是营销推广')
    const labels = scenes.CONTENT_SCENE_LABELS
    assertEq(labels.marketing, '营销推广', 'marketing 文案')
    assertEq(labels.share, '个人分享', 'share 文案')
    assertEq(labels.announcement, '活动公告', 'announcement 文案')
    assertEq(labels.knowledge, '知识科普', 'knowledge 文案')
    for (const scene of scenes.CONTENT_SCENES) {
      const hint = scenes.CONTENT_SCENE_HINTS[scene]
      assert(typeof hint === 'string' && hint.trim().length > 0, `${scene} 场景要有说明文案（UI 的 tab title）`)
    }
    assertEq(scenes.isContentScene('marketing'), true, 'isContentScene 认营销')
    assertEq(scenes.isContentScene('share'), true, 'isContentScene 认个人分享')
    assertEq(scenes.isContentScene('ads'), false, 'isContentScene 拒绝未知值')
    assertEq(scenes.isContentScene(null), false, 'isContentScene 拒绝 null（旧数据缺列时不能崩）')
    // 边界口径（见 scenes.ts 注释）：缺省/空白回默认营销（旧客户端不传场景零回退），
    // 拼错的非法值才返回 null 交给主进程显式报错——静默当归一会悄悄注入商家资料。
    assertEq(scenes.normalizeContentScene('share'), 'share', '合法场景原样返回')
    assertEq(scenes.normalizeContentScene('nope'), null, '非法场景返回 null（不静默归一）')
    assertEq(scenes.normalizeContentScene(undefined), 'marketing', '缺省场景回落默认营销（旧客户端兼容）')
    assertEq(scenes.normalizeContentScene('  '), 'marketing', '纯空白按缺省处理')
    for (const scene of ['share', 'announcement', 'knowledge']) {
      const angles = scenes.SCENE_ANGLES[scene]
      assert(Array.isArray(angles) && angles.length > 0, `${scene} 要有写作角度表（否则三路流开不出来）`)
      for (const def of angles) {
        assert(typeof def.key === 'string' && def.key.trim(), `${scene} 角度要有稳定 key`)
        assert(typeof def.label === 'string' && def.label.trim(), `${scene} 角度要有中文 label`)
        assert(typeof def.promptId === 'string' && def.promptId.trim(), `${scene} 角度要有 promptId（提示词可覆盖）`)
      }
    }
    assert(scenes.SCENE_ANGLES.marketing === undefined, '营销角度沿用 CONTENT_GENERATION_ANGLES，不塞进 SCENE_ANGLES')
    assert(/export type ContentScene|export type SceneAngleDef/.test(scenesSrc), '类型导出在位（跨 tsconfig 的类型契约）')
    return `${scenes.CONTENT_SCENES.length} 场景 / labels / hints / 3 张角度表`
  })

  // ── S2：页面 UI 文案与交互（场景 tab、素材输入、面板摘要） ──
  const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')

  await r.check('S2', '内容中心：四场景 tab + 非营销隐藏分镜/补充 + 素材 textarea + 场景模式摘要', async () => {
    // 四个中文名不靠页面里的字面量/注释：S1 已用 bundle 真源码锁 CONTENT_SCENE_LABELS 的值，
    // 这里锁「模板确实按 shared 常量渲染」（否则把 label 写死成别的文字也能绿）
    const sceneTabBlock = between(
      pageSrc,
      '<div class="tabs" role="tablist" aria-label="口吻/场景">',
      '<span class="text-sm text-muted scene-hint"'
    )
    assert(sceneTabBlock.includes('{{ CONTENT_SCENE_LABELS[s] }}'), '场景 tab 文案由 CONTENT_SCENE_LABELS[s] 渲染（单一真源）')
    assert(/v-for="s in CONTENT_SCENES"/.test(sceneTabBlock), '场景 tab 由 CONTENT_SCENES 驱动')
    assert(/role="tab"/.test(sceneTabBlock) && /:aria-selected="contentScene === s"/.test(sceneTabBlock), '场景 tab 有 tab 语义 + aria-selected')
    assert(/from '\.\.\/\.\.\/shared\/scenes'/.test(pageSrc), '页面的场景常量来自 shared/scenes（单一真源）')
    assert(/const contentScene = ref<ContentScene>\(DEFAULT_CONTENT_SCENE\)/.test(pageSrc), '默认场景取 DEFAULT_CONTENT_SCENE')
    assert(pageSrc.includes('素材/要点'), '非营销场景要显示「素材/要点」输入')
    assert(
      /v-if="contentScene !== 'marketing'"[\s\S]{0,700}sceneMaterials/.test(pageSrc),
      '素材 textarea 要 v-model=sceneMaterials（且只在非营销场景显示）'
    )
    assert(pageSrc.includes('AI 只用这里的事实，不会编'), '素材 placeholder 要讲清「只吃这里的事实」')
    assert(
      /v-if="contentScene === 'marketing'"[\s\S]{0,220}分镜脚本/.test(pageSrc),
      '非营销场景要隐藏「分镜脚本」选项（没有商家资料可拆镜头）'
    )
    assert(
      /v-if="contentScene === 'marketing'"[\s\S]{0,220}补充/.test(pageSrc),
      '非营销场景要隐藏「补充」行（事实来源是素材）'
    )
    assert(/这次想做什么内容/.test(pageSrc), '非营销场景的选题 placeholder 改用中性文案')
    assert(
      /contentGen\.scene !== 'marketing'[\s\S]{0,240}场景模式：本次不注入商家资料/.test(pageSrc),
      '生成面板非营销场景显示「场景模式：本次不注入商家资料」（不显示商家资料/缺口）'
    )
    assert(/场景：\{\{ sceneLabelOf\(editor\.scene\) \}\}/.test(pageSrc), '编辑器顶部要显示场景徽标')
    assert(/sceneLabelOf\(c\.scene\)/.test(pageSrc), '内容列表用同一套场景中文名')
    const setSceneBody = between(pageSrc, 'function setScene(', 'const genError')
    assert(setSceneBody.includes("contentType.value = 'post'"), '切到非营销场景时强制回图文（隐藏的脚本选项不能仍生效）')
    // 切商家必须清场景/素材：沿用上一家的非营销口吻会把内容写到错误的事实来源上
    const lastWatch = pageSrc.lastIndexOf('() => marketing.currentProjectId')
    const watchWindow = lastWatch < 0 ? '' : pageSrc.slice(lastWatch, lastWatch + 1600)
    assert(watchWindow.includes('contentScene.value = DEFAULT_CONTENT_SCENE'), '切商家要复位场景')
    assert(watchWindow.includes("sceneMaterials.value = ''"), '切商家要清空素材')
    return '四 tab / 素材输入 / 场景模式摘要 / 切商家复位'
  })

  // ── S3：生成/重试/修订/编辑器重生成的 scene+materials 透传 ──
  await r.check('S3', '生成/重试/驳回重写/编辑器重生成一律带 scene+materials；编辑器草稿显式映射', async () => {
    const doGenerateBody = between(pageSrc, 'async function doGenerate(', '/** 已通过/已发布时的复制动作')
    assert(doGenerateBody.includes('scene: contentScene.value'), 'doGenerate 要透传当前场景')
    assert(/materials: isMarketingScene \? null : sceneMaterials\.value\.trim\(\) \|\| null/.test(doGenerateBody), '非营销场景透传手填素材')
    assert(doGenerateBody.includes("const contentTypeToUse = isMarketingScene ? contentType.value : 'post'"), '场景模式只发图文类型')

    const regenBody = between(pageSrc, 'async function regenOnEditor(', '// 二次确认（插件内联')
    assert(regenBody.includes('scene: e.scene'), '编辑器重生成用草稿自己的场景')
    assert(regenBody.includes('materials: e.materials'), '编辑器重生成用草稿自己的素材')

    const retryBody = between(pageSrc, 'async function retryRun(', '// ── M1：驳回并按意见重写')
    // 缺字段必须「省略 key」而不是传 null：主进程把显式 null 当「用户清空素材」
    assert(retryBody.includes('...(typeof cursor.scene === \'string\' ? { scene: cursor.scene } : {})'), '重试从游标复原场景（缺失时省略 key）')
    assert(retryBody.includes('...(typeof cursor.materials === \'string\' ? { materials: cursor.materials } : {})'), '重试从游标复原素材（缺失时省略 key）')
    assert(!/scene: typeof cursor\.scene === 'string' \? cursor\.scene : null/.test(retryBody), '场景缺失时不得传 null（会擦掉行上素材）')

    const rejectBody = between(pageSrc, 'async function rejectAndRewrite(', '// ── M3a：配图')
    assert(rejectBody.includes('scene: c.scene'), '驳回重写带场景')
    assert(rejectBody.includes('materials: c.materials'), '驳回重写带素材')

    const openEditorBody = between(pageSrc, 'async function openEditor(', 'async function loadVersionsFor')
    assert(openEditorBody.includes('scene: isContentScene(c.scene) ? c.scene : DEFAULT_CONTENT_SCENE'), '打开编辑器要显式映射场景（像 revision_count）')
    assert(openEditorBody.includes('materials: c.materials'), '打开编辑器要显式映射素材')
    assert(pageSrc.includes('revision_count: c.revision_count'), '既有 revision_count 映射不得被覆盖掉')
    return '生成/重试/修订/重生成/编辑器映射全部带 scene+materials'
  })

  // ── S4：只出封面入口接线（CoverStudio 由并行任务提供，页面只负责开关） ──
  await r.check('S4', '「只出封面」按钮 + coverOpen 状态 + CoverStudio v-if/@close 接线', async () => {
    assert(pageSrc.includes('只出封面'), '页面上要有「只出封面」入口')
    assert(/const coverOpen = ref\(false\)/.test(pageSrc), 'coverOpen 开关状态在位')
    assert(/import CoverStudio from '\.\.\/components\/CoverStudio\.vue'/.test(pageSrc), '要 import CoverStudio 组件')
    assert(
      /<CoverStudio v-if="coverOpen" @close="coverOpen = false" \/>/.test(pageSrc),
      'CoverStudio 用 v-if 挂载、@close 关掉（组件无 props，自己渲染 ModalShell）'
    )
    assert(/@click="coverOpen = true"/.test(pageSrc), '按钮点击要打开封面工作室')
    const coverOpenLine = pageSrc.indexOf('只出封面')
    assert(coverOpenLine > 0 && coverOpenLine < pageSrc.indexOf('编辑内容'), '入口在页头（打开页面即可见）')
    return '按钮/状态/组件/@close 全部接线'
  })

  // ── S5：store 类型 + 映射 + 生成结果透传 ──
  const storeSrc = read('plugins/marketing/ui/store.ts')
  await r.check('S5', 'store：ContentItem/各 payload 带 scene+materials；toContentItem 映射；generateContent 回填场景', async () => {
    const itemBlock = blockOf(storeSrc, 'export interface ContentItem {')
    assert(/scene: string/.test(itemBlock), 'ContentItem.scene: string')
    assert(/materials: string \| null/.test(itemBlock), 'ContentItem.materials: string | null')
    const createBlock = blockOf(storeSrc, 'export interface CreateContentPayload {')
    assert(/scene\?: string \| null/.test(createBlock), 'CreateContentPayload.scene?')
    assert(/materials\?: string \| null/.test(createBlock), 'CreateContentPayload.materials?')
    const updateBlock = blockOf(storeSrc, 'export interface UpdateContentPayload {')
    assert(/scene\?: string/.test(updateBlock), 'UpdateContentPayload.scene?')
    assert(/materials\?: string \| null/.test(updateBlock), 'UpdateContentPayload.materials?')
    const specBlock = blockOf(storeSrc, 'export interface ContentGenerateSpec {')
    assert(/scene\?: string \| null/.test(specBlock), 'ContentGenerateSpec.scene?')
    assert(/materials\?: string \| null/.test(specBlock), 'ContentGenerateSpec.materials?')
    assert(/scene: string/.test(blockOf(storeSrc, 'export interface ContentGenState {')), 'ContentGenState.scene 在位')
    assert(/scene: string/.test(blockOf(storeSrc, 'export interface ContentGenerateResult {')), 'ContentGenerateResult.scene 在位')

    const toItemBody = between(storeSrc, 'function toContentItem(', 'function toContentVersion(')
    assert(/scene: typeof row\?\.scene === 'string' && row\.scene \? row\.scene : 'marketing'/.test(toItemBody), 'toContentItem 映射 scene（缺省营销兜底）')
    assert(/materials: row\?\.materials \?\? null/.test(toItemBody), 'toContentItem 映射 materials')

    const genBody = between(storeSrc, 'async function generateContent(', 'async function stopGenerate(')
    assert(genBody.includes('content.generate(projectId, spec)'), 'generateContent 原样把 spec（含 scene/materials）交给 IPC')
    assert(/scene: String\(res\.data\?\.scene \?\? 'marketing'\)/.test(genBody), '生成结果把主进程回传的 scene 放进 contentGen')
    assert(genBody.includes('scene: contentGen.value.scene'), '返回值也带 scene（面板据此换摘要）')
    return 'store 类型/映射/生成结果全部带场景'
  })

  // ── S6：main/ipc 回传生效场景 + 重试游标 ──
  await r.check('S6', 'main/ipc/content.ts：ContentGenerateResult 带 scene 并从 run.scene 回传；cursor 带 scene/materials', async () => {
    const ipcSrc = read('plugins/marketing/main/ipc/content.ts')
    const resultBlock = blockOf(ipcSrc, 'export interface ContentGenerateResult {')
    assert(/scene: string/.test(resultBlock), 'ContentGenerateResult 增 scene 字段')
    assertEq((ipcSrc.match(/scene: run\.scene/g) ?? []).length, 2, '生成结果 + 重试游标两处都从 run.scene 回传')
    assert(/materials: run\.materials/.test(ipcSrc), '重试游标带 materials（重试不退回营销口吻）')
    return 'IPC 结果/游标都带场景'
  })

  // ── S7：自锁——新套件必须注册进全量验收 ──
  await r.check('S7', 'scripts/run-all-accept.mjs 已注册 test/scene-ui.accept.mjs（否则 npm run accept 不跑它）', async () => {
    const runAllSrc = read('scripts/run-all-accept.mjs')
    assert(runAllSrc.includes("'test/scene-ui.accept.mjs'"), '全量验收要包含本套件')
    return '已注册'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-scene-ui.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
