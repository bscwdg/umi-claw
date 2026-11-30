// test/content-revise.accept.mjs —— M1：审核驳回闭环（上一版正文定点改 + 服务端修订记账）
//
// 为什么单独一套：驳回不是「把状态改回 draft」那么简单——真正决定可用性的是
// **下一次生成的 prompt 里有没有上一版正文**。只给意见，模型只能整篇重写（对照项目就栽在这），
// 所以这里直接打真 buildGenerationMessages 的产物文本。
//
// 修订序号在 v6 之后是**服务端记账**（contents.revision_count），不再由渲染端按 ai 版本行数推导：
// 一次图文生成并行落 3 条 ai 版本，用行数会让首轮生成完就显示「已到上限」（对抗审查 Z3）。
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const contentPath = bundleEntry('plugins/marketing/domain/contentManager.ts', 'revise-content-manager.mjs', {
  // 与 content.accept 同口径：重型文档解析库外置（本套用不到），其余真源码全打进来
  externals: ['mammoth', 'exceljs']
})
const mod = await import(pathToFileURL(contentPath).href)
const {
  buildGenerationMessages,
  buildShootingScriptMessages,
  resolveRevision,
  CONTENT_MAX_REVISIONS,
  CONTENT_REVISION_DRAFT_MAX,
  CONTENT_REVISION_FEEDBACK_MAX
} = mod

/** 最小可用 ContextPack：只填 renderContextPackText / renderPackRuleSection 真正读到的字段 */
function makePack(overrides = {}) {
  return {
    projectId: 'p1',
    projectName: '测试商家',
    projectIndustry: null,
    business: null,
    businessSummary: null,
    businessCompleteness: { missing: [], filled: 0, required: 4 },
    knowledge: [],
    watchlist: [],
    customer: null,
    platform: 'xiaohongshu',
    platformRule: '【平台规则】小红书图文笔记',
    task: 'content-draft',
    budget: { knowledgeTotal: 0, knowledgeIncluded: 0, percent: 0 },
    dropped: [],
    retrieval: { mode: 'like', query: null },
    builtAt: 1,
    ...overrides
  }
}

const ANGLE = { key: 'a', label: '直给卖点', instruction: '先给结论再展开' }

/** 取消息正文（多模态 parts → 纯文本）；不要用 JSON.stringify：它会转义引号，含 JSON 的断言会假失败 */
function textOf(message) {
  const content = message?.content
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('')
  return typeof content === 'string' ? content : ''
}

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')

const r = new Recorder('content-revise（M1：驳回闭环——上一版正文进 prompt + 服务端修订记账）')

try {
  await r.check('M1-R1', '首次生成不含修订区块（没给 feedback 就不该出现「修订」字样）', async () => {
    const messages = buildGenerationMessages(makePack(), 'xiaohongshu', 'AI 写真', ANGLE, 'snapshot')
    const text = textOf(messages.find((m) => m.role === 'user'))
    assert(!text.includes('次修订'), '首次生成不应出现修订区块')
    assert(text.includes('选题/主题：AI 写真'), '选题仍在')
    return '首次生成无修订区块'
  })

  await r.check('M1-R2', '驳回后：上一版正文 + 驳回意见都进 prompt，且明确「只改指出的问题」', async () => {
    const previousDraft = '上一版正文：到店拍一套，含三套造型，价格 399。'
    const messages = buildGenerationMessages(makePack(), 'xiaohongshu', 'AI 写真', ANGLE, 'snapshot', {
      revision: 1,
      previousDraft,
      feedback: '第二段太长，价格别写在正文里'
    })
    const text = textOf(messages.find((m) => m.role === 'user'))
    assert(text.includes('第 1 次修订'), '必须写明第几次修订')
    assert(text.includes('只改用户指出的问题'), '必须约束「定点改」而不是整篇重写')
    assert(text.includes('价格别写在正文里'), '驳回意见必须进 prompt')
    assert(text.includes(previousDraft), '上一版正文必须进 prompt（否则模型只能重写）')
    return '意见 + 上版正文都在'
  })

  await r.check('M1-R3', '分镜脚本路径同样带修订（否则脚本驳回后只能重写整份 JSON）', async () => {
    const messages = buildShootingScriptMessages(makePack(), 'douyin', '探店口播', 'photography', {
      revision: 2,
      previousDraft: '{"shots":[{"no":1}]}',
      feedback: '第二个镜头换成门头'
    })
    const text = textOf(messages.find((m) => m.role === 'user'))
    assert(text.includes('第 2 次修订'), '脚本也要写修订序号')
    assert(text.includes('第二个镜头换成门头'), '脚本驳回意见要进 prompt')
    assert(text.includes('{"shots":[{"no":1}]}'), '上一版脚本 JSON 要进 prompt')
    return '脚本路径也带修订'
  })

  await r.check('M1-R4', '修订序号服务端记账：无意见=0 不算修订；有意见=库里次数+1；到上限显式报错', async () => {
    assertEq(resolveRevision(0, null), 0, '没带意见（普通生成/重试）不算修订')
    assertEq(resolveRevision(2, null), 0, '带再多次数也不影响普通生成')
    assertEq(resolveRevision(0, '改第二段'), 1, '第 1 次驳回 → 1')
    assertEq(resolveRevision(1, '再改'), 2, '第 2 次驳回 → 2')
    assertEq(resolveRevision(CONTENT_MAX_REVISIONS - 1, '最后一次'), CONTENT_MAX_REVISIONS, '上限值本身允许')

    let overCode = null
    try {
      resolveRevision(CONTENT_MAX_REVISIONS, '再来一次')
    } catch (e) {
      overCode = e?.code ?? null
    }
    assertEq(overCode, 'VALIDATION_ERROR', `第 ${CONTENT_MAX_REVISIONS + 1} 次必须拒绝`)

    // 坏数据（负数/NaN）按 0 起算，不允许把已计数算成负数或抛裸错
    assertEq(resolveRevision(-5, '改'), 1, '负数按 0 起算')
    assertEq(resolveRevision(Number.NaN, '改'), 1, 'NaN 按 0 起算')
    return `上限 ${CONTENT_MAX_REVISIONS} 次（服务端记账）`
  })

  await r.check('M1-R5', '接线：主进程按 contents.revision_count 记账；渲染端不再用 ai 版本行数推导序号', async () => {
    assert(CONTENT_REVISION_DRAFT_MAX > 0 && CONTENT_REVISION_DRAFT_MAX <= 20_000, '上版正文上限合理')
    assert(CONTENT_REVISION_FEEDBACK_MAX > 0 && CONTENT_REVISION_FEEDBACK_MAX <= 2_000, '意见上限合理')

    const managerSrc = read('plugins/marketing/domain/contentManager.ts')
    assert(/revision_count/.test(managerSrc), '主进程必须读写 revision_count')
    assert(/resolveRevision\(storedRevision, feedback\)/.test(managerSrc), '序号由 resolveRevision 计算')
    // 第 7 参数 promptOverrides 由 3fee439（提示词管理一期）引入：生成时把覆盖表带下去，append/full 才生效。
    // 断言同步到完整签名，避免「参数演进后契约测试假红」。
    assert(
      /buildGenerationMessages\(pack, platform, topic, angle, promptSnapshot, revisionCtx, overrides\)/.test(managerSrc),
      'post 路径要传 revisionCtx（+ 覆盖表 overrides）'
    )
    assert(
      /buildShootingScriptMessages\(pack, platform, topic, businessLine, revisionCtx, overrides\)/.test(managerSrc),
      '脚本路径要传 revisionCtx（+ 覆盖表 overrides）'
    )

    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    assert(
      !/versions\.value\.filter\(\(v\) => v\.source === 'ai'\)\.length/.test(pageSrc),
      '渲染端不得再按 ai 版本行数推导序号'
    )
    assert(/revision_count/.test(pageSrc), '渲染端应读服务端记的次数做展示/预判')

    // 迁移与副本必须同时存在（否则生产库上没有这一列）
    const migration = read('plugins/marketing/migrations/004_revision.sql')
    assert(/ALTER TABLE contents ADD COLUMN revision_count/.test(migration), '迁移 004 加列')
    const copy = read('resources/plugins/marketing/migrations/004_revision.sql')
    assertEq(copy.trim(), migration.trim(), 'plugin:gen 副本与源一致')

    // 行为断言（不只查「参数传了」）：overrides 真的改变 system 正文。
    // 否则把第 7 参改成 `const overrides = null` 这类「文本还在、行为已丢」的退化仍会绿。
    const sysText = (msgs) => textOf(msgs.find((m) => m.role === 'system'))
    const basePack = makePack()
    const noOverrideSystem = sysText(buildGenerationMessages(basePack, 'xiaohongshu', 'AI 写真', ANGLE, 'snapshot'))
    const marker = '覆盖表标记：只能引用下面商家资料里出现过的信息，不许编一个数字，只输出文案成品本身。'
    const overrideMap = {
      'content.security': {
        active: 1,
        revisions: [{ v: 1, mode: 'full', body: marker, at: 1, origin: 'user' }]
      }
    }
    const withOverrideSystem = sysText(
      buildGenerationMessages(basePack, 'xiaohongshu', 'AI 写真', ANGLE, 'snapshot', null, overrideMap)
    )
    assert(!noOverrideSystem.includes('覆盖表标记'), '不传 overrides 时 system 用内置默认（不得出现覆盖正文）')
    assert(withOverrideSystem.includes('覆盖表标记'), '传 overrides 后 system 必须换成覆盖正文（否则提示词覆盖不生效）')
    return '服务端记账 + 渲染端只读；overrides 行为生效'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
// 与其余套件一致写 test/（不写 .tmp：那会被清掉，对账脚本找不到）
writeJson(join(repoRoot, 'test', 'accept-result-content-revise.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
