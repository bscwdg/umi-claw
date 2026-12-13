// test/image-plan.accept.mjs —— 小红书「一套图方案」：风格库 / 用途编排 / 方案提案 / 提示词组装（纯函数）
//
// 为什么单独一套：内容中心配图从「N 张同风格封面」升级为「封面 + 内容页 + 细节 + 结尾」，
// 方案与提示词全部由 ui/imagePlan.ts 纯函数产出；这里打真源码锁住：
//   ① 风格库丰富（≥12）且每个风格有可用 prompt；用途库齐全（封面/内容/步骤/细节/场景/对比/金句/结尾）
//   ② 默认编排（1 封面、2 封面+内容、3 +细节、4 +结尾）
//   ③ 先提案后生成：2–3 套方案，每套风格/分页/提示词都能直接用
//   ④ 提示词结构：3:4 + 用途 + 文字 + 构图 + 风格 + 负面约束；带参考图时有「图生图」指令
//   ⑤ 换用途/换风格能重算且保留参考图；文案截断不切坏 emoji
//   ⑥「只出封面」coverStudio：1 张=封面、4 张按用途编排、空输入被拒、参考图去重裁剪、runId 合法

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson } from './_lib.mjs'
import { join } from 'node:path'
import { repoRoot } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/ui/imagePlan.ts', 'marketing-image-plan.mjs')
const plan = await import(pathToFileURL(modPath).href)
const {
  IMAGE_STYLES,
  IMAGE_ROLES,
  IMAGE_TITLE_MAX_BY_ROLE,
  defaultRolesForCount,
  buildImagePlanProposals,
  composePagePrompt,
  extractSentences,
  rebuildPagePrompt,
  rebuildPlanPrompts,
  findImageStyle,
  findImageRole,
  pageContentForRole,
  clipImageText,
  isImageTextClipped,
  imageTextLabels,
  parsePromptTextSection
} = plan

// 只出封面：纯逻辑打真源码（新建文件，与 imagePlan 共用同一份风格/用途库）
const coverPath = bundleEntry('plugins/marketing/ui/coverStudio.ts', 'marketing-cover-studio.mjs')
const cover = await import(pathToFileURL(coverPath).href)
const {
  buildCoverStudioPlan,
  createCoverRunId,
  normalizeCoverCount,
  normalizeCoverReferences,
  COVER_RUN_ID_RE,
  COVER_PAGE_REFERENCE_MAX,
  COVER_TOPIC_MAX,
  COVER_TITLE_MAX
} = cover

const r = new Recorder('image-plan（小红书一套图方案：风格/用途/提案/提示词）')

try {
  await r.check('P1', '风格库：≥12 个、id 唯一、prompt 非空、bestFor 引用的用途都真实存在', async () => {
    assert(IMAGE_STYLES.length >= 12, `风格应 ≥12（实际 ${IMAGE_STYLES.length}）`)
    const ids = new Set()
    const roleIds = new Set(IMAGE_ROLES.map((role) => role.id))
    for (const style of IMAGE_STYLES) {
      assert(!ids.has(style.id), `风格 id 不能重复：${style.id}`)
      ids.add(style.id)
      assert(style.name && style.tagline, `${style.id} 缺名称/说明`)
      assert(style.prompt.length >= 20, `${style.id} 的 prompt 太短，不足以约束画面`)
      for (const role of style.bestFor) assert(roleIds.has(role), `${style.id} bestFor 引用未知用途 ${role}`)
    }
    return `${IMAGE_STYLES.length} 个风格`
  })

  await r.check('P2', '用途库：封面/内容/步骤/细节/场景/对比/金句/结尾 齐全，且都有构图与文字规则', async () => {
    const expected = ['cover', 'content', 'steps', 'detail', 'scene', 'compare', 'quote', 'ending']
    for (const id of expected) {
      const role = findImageRole(id)
      assertEq(role.id, id, `缺少用途 ${id}`)
      assert(role.hint && role.composition && role.textRule, `${id} 缺 hint/composition/textRule`)
    }
    assertEq(findImageRole('nope').id, 'cover', '未知用途回落封面（UI 不会崩）')
    return '8 个用途'
  })

  await r.check('P3', '默认编排：1 封面、2 封面+内容、3 +细节、4 +结尾；越界夹紧', async () => {
    assertDeepEq(defaultRolesForCount(1), ['cover'])
    assertDeepEq(defaultRolesForCount(2), ['cover', 'content'])
    assertDeepEq(defaultRolesForCount(3), ['cover', 'content', 'detail'])
    assertDeepEq(defaultRolesForCount(4), ['cover', 'content', 'detail', 'ending'])
    assertDeepEq(defaultRolesForCount(0), ['cover'], '0 张按 1 张')
    assertDeepEq(defaultRolesForCount(9), ['cover', 'content', 'detail', 'ending'], '超过 4 张夹到 4')
    return '默认编排正确'
  })

  await r.check('P4', '先提案后生成：2–3 套方案，每套有风格/理由/逐页提示词，页数=张数', async () => {
    const input = {
      topic: '新手做小红书封面',
      title: '10 分钟做出一张封面',
      content: '先说结论：封面没人点，多半是标题太小。三个关键元素：标题大、主体清楚、留白够。最后记得收藏这套流程。'
    }
    const proposals = buildImagePlanProposals(input, 3)
    assert(proposals.length >= 2 && proposals.length <= 3, `方案数应为 2–3（实际 ${proposals.length}）`)
    const keys = new Set()
    for (const proposal of proposals) {
      assert(!keys.has(proposal.key), `方案 key 重复：${proposal.key}`)
      keys.add(proposal.key)
      assert(proposal.styleId && proposal.styleName && proposal.reason, '方案必须有风格/理由')
      assertEq(proposal.pages.length, 3, '每套方案页数 = 选择张数')
      for (const page of proposal.pages) {
        assert(IMAGE_ROLES.some((role) => role.id === page.role), `未知用途 ${page.role}`)
        assert(page.prompt.includes('3:4 竖版'), '每页提示词都要声明 3:4 竖版')
        assert(page.prompt.includes(findImageStyle(proposal.styleId).name) || page.prompt.includes('【风格】'), '每页提示词要含风格段')
        assert(page.prompt.includes('【不要】'), '每页提示词要有负面约束')
        assert(page.prompt.length <= 3000, '单页提示词不能超过 skill 的 3000 上限')
        // 方案卡片展示完整摘要：封面标题不被 7 字裁剪、内容页显示要点（用户反馈「内容被裁剪」）
        assert(page.summary, '每页要有方案卡摘要（不受 prompt 字数裁剪）')
      }
    }
    assert(
      proposals[0].pages[0].summary.includes('10 分钟做出一张封面'),
      '封面摘要要显示完整标题，而不是只有 7 字'
    )
    assert(
      !proposals[0].pages[0].summary.startsWith('封面：'),
      '摘要不要重复角色名（模板已渲染「封面：」）'
    )
    // 长标题：方案卡展示到 40 字；方案页 title 保留 14 字原文（确认页用来显示「原标题→图上文字」），
    // 真正进 prompt 的主标题仍按封面版式压到 7 字（语义截断）
    const longCover = pageContentForRole('cover', { title: '这是一个特别特别长的封面标题超过十四字还要继续写' }, [])
    assert(longCover.summary.includes('超过十四字'), '方案卡要显示超过 14 字的完整标题')
    assertEq(longCover.title.length, 14, '方案页保留 14 字原文（确认页展示原标题用）')
    const longCoverPrompt = composePagePrompt({
      style: findImageStyle('hand-note'),
      role: findImageRole('cover'),
      title: longCover.title,
      points: longCover.points,
      visual: longCover.visual,
      referenceCount: 0
    })
    const promptTitle = /主标题「([^」]*)」/.exec(longCoverPrompt)
    assert(Boolean(promptTitle), '封面提示词要有主标题段')
    assertEq(Array.from(promptTitle[1]).length <= 7, true, '真正进 prompt 的主标题仍压到 7 字')
    assert(
      proposals[0].pages[1].summary.includes('先说结论'),
      '内容页摘要要显示第一个要点，而不是只有「这篇讲什么」'
    )
    // 8 种用途的摘要都可直接测（卡片展示完整文字，不受 prompt 字数裁剪）
    const roleInput = { topic: '夏日饮品', title: '三分钟做一杯', content: '第一句。第二句。第三句。' }
    const sentences = extractSentences(roleInput.content, 3)
    for (const role of IMAGE_ROLES) {
      const content = pageContentForRole(role.id, roleInput, sentences)
      assert(content.summary.length > 0, `${role.id} 摘要不能为空`)
      assert(!content.summary.startsWith(`${role.name}：`), `${role.id} 摘要不要重复角色名`)
    }
    // 不同方案风格要不同，否则「提案」没意义
    assert(new Set(proposals.map((p) => p.styleId)).size === proposals.length, '方案之间的风格必须不同')
    // P2：账号锁定风格要作为第一套（并去重）
    const locked = buildImagePlanProposals(input, 3, { preferredStyleId: 'dark-gold' })
    assertEq(locked[0].styleId, 'dark-gold', '锁定风格要排第一套')
    assertEq(new Set(locked.map((p) => p.styleId)).size, locked.length, '锁定后仍不重复')
    return `${proposals.length} 套方案`
  })

  await r.check('P5', '提示词结构：封面含主标题、内容页含要点、参考图有图生图指令', async () => {
    const style = findImageStyle('hand-note')
    const cover = composePagePrompt({
      style,
      role: findImageRole('cover'),
      title: '封面没人点',
      points: ['3 个关键元素'],
      visual: '奶油纸张桌面，摊开的笔记本',
      referenceCount: 0
    })
    assert(cover.includes('封面没人点'), '封面主标题要进提示词')
    assert(cover.includes('3 个关键元素'), '副标题要进提示词')
    assert(cover.includes(style.prompt), '风格 prompt 要原样进结构')

    const content = composePagePrompt({
      style,
      role: findImageRole('content'),
      title: '三个关键元素',
      points: ['标题要大', '主体要清楚', '留白要够'],
      visual: '三张信息卡片',
      referenceCount: 0
    })
    for (const point of ['标题要大', '主体要清楚', '留白要够']) assert(content.includes(point), `内容页缺要点：${point}`)

    const withRef = composePagePrompt({
      style,
      role: findImageRole('detail'),
      title: '',
      points: [],
      visual: '把产品放到木质桌面上',
      referenceCount: 2
    })
    assert(withRef.includes('参考图1'), '带参考图必须写清「参考图1是什么、怎么用」')
    assert(withRef.includes('参考图2/3'), '多张参考图要说明第 2/3 张的用途')
    assert(withRef.includes('外观与身份必须保持一致'), '要强调身份/外观一致，避免参考图被改样')
    return '提示词结构正确'
  })

  await r.check('P6', '换用途/换风格：重算对应提示词，参考图不丢；文案截断不切坏 emoji', async () => {
    const base = {
      role: 'cover',
      title: '标题',
      points: ['副标题'],
      visual: '主体画面',
      prompt: 'old',
      references: ['data:image/png;base64,AAA']
    }
    const changedRole = rebuildPagePrompt({ ...base, role: 'detail' }, 'lifestyle-real')
    assertEq(changedRole.role, 'detail')
    assert(changedRole.prompt.includes('细节/特写') || changedRole.prompt.includes('局部'), '换用途要换成细节页的构图')
    assertDeepEq(changedRole.references, base.references, '换用途不能丢参考图')

    const pages = [rebuildPagePrompt({ ...base }, 'lifestyle-real'), rebuildPagePrompt({ ...base, role: 'content' }, 'lifestyle-real')]
    const restyled = rebuildPlanPrompts(pages, 'dark-gold')
    assert(restyled.every((page) => page.prompt.includes(findImageStyle('dark-gold').prompt)), '换风格要全量重算')
    assert(restyled.every((page) => page.references.length === 1), '换风格不能丢参考图')

    const sentences = extractSentences('🎉🎉 第一句。第二句。第三句。')
    assert(sentences.length >= 2, '正文能按句子切分')
    assert(!sentences.some((s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(s)), '截断不能切出孤立代理字符')
    return '重算/截断正确'
  })
  await r.check('P7', '图上文字：语义截断（边界/英文词不硬切）+ 按用途给字数上限 + 提示词解析回读', async () => {
    // 1) 语义截断：有自然边界时在边界断，不切英文单词
    assertEq(clipImageText('vibe coding 大赏 2026', 7), 'vibe', '空格是自然边界，不能切成「vibe co」')
    assertEq(clipImageText('知识大赏｜年度盘点', 7), '知识大赏', '竖线/全角标点要在标点处断，不切「知识大赏｜年」')
    assertEq(clipImageText('短标题', 7), '短标题', '未超限原样返回')
    assertEq(clipImageText('  多余   空白  ', 7), '多余 空白', '空白先归一化')
    assertEq(clipImageText('一年一度知识大赏', 7), '一年一度知识大', '纯中文无边界才允许硬切（不切坏代理对）')
    assertEq(isImageTextClipped('一年一度知识大赏', 7), true, '超限 = 被压缩')
    assertEq(isImageTextClipped('知识大赏', 7), false, '未超限不算压缩')

    // 2) 按用途给上限（以前所有页面都按 7 字切：内容页小标题被无脑切短）
    assertEq(IMAGE_TITLE_MAX_BY_ROLE.cover, 7, '封面 7 字')
    assertEq(IMAGE_TITLE_MAX_BY_ROLE.content, 10, '内容页 10 字')
    assertEq(IMAGE_TITLE_MAX_BY_ROLE.ending, 10, '结尾页 10 字')
    const style = findImageStyle('hand-note')
    const longContentTitle = '三个关键元素清单啊' // 9 字：内容页应完整保留（≤10），不能被切到 7
    const contentPrompt = composePagePrompt({
      style,
      role: findImageRole('content'),
      title: longContentTitle,
      points: ['标题要大'],
      visual: '三张卡片',
      referenceCount: 0
    })
    assert(contentPrompt.includes(longContentTitle), '内容页小标题按 10 字上限，不能沿用封面的 7 字')
    assert(contentPrompt.includes('小标题「'), '内容页标签应为「小标题」而不是「主标题」')
    assert(contentPrompt.includes('要点：'), '内容页要点标签在位')

    // 3) 提示词解析回读：UI 的「图上文字」与实际发送内容同源
    const coverPrompt = composePagePrompt({
      style,
      role: findImageRole('cover'),
      title: '一年一度知识大赏',
      points: ['好书好课一次看够'],
      visual: '主视觉',
      referenceCount: 0
    })
    const parsedCover = parsePromptTextSection(coverPrompt)
    assert(parsedCover, '封面提示词应能解析出【文字】段')
    assertEq(parsedCover.titleLabel, '主标题', '解析出主标题标签')
    assertEq(parsedCover.title, '一年一度知识大', '解析出的主标题 = 实际写进提示词的 7 字')
    assertEq(parsedCover.pointsLabel, '副标题', '解析出副标题标签')
    assertDeepEq(parsedCover.points, ['好书好课一次看够'], '解析出副标题文字')
    // 纯画面页没有【文字】段
    const detailPrompt = composePagePrompt({
      style,
      role: findImageRole('detail'),
      title: '不该出现',
      points: [],
      visual: '局部特写',
      referenceCount: 0
    })
    assertEq(parsePromptTextSection(detailPrompt), null, '细节页不写字 → 解析为空')
    assertDeepEq(imageTextLabels('cover'), { title: '主标题', points: '副标题' }, '封面标签单一真源')
    assertDeepEq(imageTextLabels('ending'), { title: '主文案', points: '行动语' }, '结尾页标签单一真源')
    return '语义截断/按用途上限/解析回读 ✓'
  })
  await r.check('C1', '只出封面：1 张=封面、4 张按默认用途编排；提示词含标题/风格且无商家口吻', async () => {
    const one = buildCoverStudioPlan({ topic: '知识大赏', title: '一年一度知识大赏', count: 1, styleId: 'dark-gold' })
    assertEq(one.pages.length, 1, '1 张只出一页')
    assertEq(one.pages[0].role, 'cover', '1 张固定是封面')
    assertEq(one.styleId, 'dark-gold', '指定风格要生效')
    assert(one.pages[0].prompt.includes('3:4 竖版'), '封面提示词要声明 3:4 竖版')
    assert(one.pages[0].prompt.includes('【风格】'), '提示词要有风格段')
    assert(one.pages[0].prompt.includes(findImageStyle('dark-gold').prompt), '提示词要含所选风格的视觉语言')
    assert(one.pages[0].prompt.includes('一年一度') || one.pages[0].prompt.includes('知识大赏'), '提示词要含标题')
    assert(!/商家/.test(one.pages[0].prompt), '中性入口：提示词不得出现商家口吻')
    assert(one.summary.includes('暗金海报') && one.summary.includes('封面'), '方案摘要要含风格名与用途')

    const four = buildCoverStudioPlan({
      topic: '知识大赏',
      title: '一年一度知识大赏',
      description: '一年一度。好书好课一次看够。',
      count: 4,
      styleId: 'hand-note'
    })
    assertDeepEq(four.pages.map((page) => page.role), ['cover', 'content', 'detail', 'ending'], '4 张按默认用途编排')
    assertEq(four.pages.length, 4, '页数=张数')
    assert(four.pages.every((page) => page.prompt.includes('【不要】')), '每页都要有负面约束')
    assert(four.pages.every((page) => page.references.length === 0), '没传参考图时不带参考图')
    assert(
      four.pages[1].prompt.includes('好书好课') || four.pages[1].prompt.includes('一年一度'),
      '补充描述要进内容页要点'
    )
    assert(four.summary.includes('封面') && four.summary.includes('→'), '方案摘要要能看出用途顺序')
    return '1 张=封面；4 张编排正确'
  })

  await r.check('C2', '只出封面：空主题/标题被拒；张数夹紧、用途去重补齐、参考图去重裁剪、runId 合法', async () => {
    let emptyError = null
    try {
      buildCoverStudioPlan({ topic: '   ', title: '' })
    } catch (e) {
      emptyError = e instanceof Error ? e.message : String(e)
    }
    assert(Boolean(emptyError && /主题|标题/.test(emptyError)), '空主题+空标题必须显式拒绝（不偷偷造空封面）')

    assertEq(normalizeCoverCount(0), 1, '0 张按 1 张')
    assertEq(normalizeCoverCount(9), 4, '超过 4 张夹到 4')
    assertEq(normalizeCoverCount('abc'), 1, '非法张数按 1 张')
    assertEq(buildCoverStudioPlan({ title: '只有标题也行' }).pages.length, 1, '只填标题也能出封面')

    // 用途覆盖：重复去重 + 未知丢弃 + 默认编排补齐（否则张数与提示词条数会对不上）
    const custom = buildCoverStudioPlan({ topic: '知识大赏', count: 3, roleIds: ['detail', 'detail', 'nope', 'quote'] })
    assertDeepEq(custom.pages.map((page) => page.role), ['detail', 'quote', 'cover'], '用途去重/丢弃/补齐')
    assertEq(new Set(custom.pages.map((page) => page.role)).size, custom.pages.length, '页用途不重复')

    // 输入预算：主题/标题按上限裁剪（按 code point，不切坏 emoji）
    const longTopic = buildCoverStudioPlan({ topic: '长'.repeat(80), count: 1 })
    assertEq(Array.from(longTopic.subject).length, COVER_TOPIC_MAX, '主题按上限裁剪')
    const longTitle = buildCoverStudioPlan({ title: '标'.repeat(80), count: 1 })
    assertEq(Array.from(longTitle.title).length, COVER_TITLE_MAX, '标题按上限裁剪')
    assertEq(buildCoverStudioPlan({ topic: '📷'.repeat(40), count: 1 }).pages.length, 1, 'emoji 主题不崩')

    // 未知风格回落第一个内置风格
    assertEq(buildCoverStudioPlan({ topic: 'x', styleId: 'not-exist' }).styleId, IMAGE_STYLES[0].id, '未知风格回落')

    // 参考图：只留合法 dataURL、去重、最多 5 张；单页只带前 3 张（与 domain 每页上限一致）
    const refs = [
      'data:image/png;base64,AAA',
      'data:image/png;base64,AAA',
      'data:image/jpeg;base64,BBB',
      'not-an-image',
      'data:image/gif;base64,GIF',
      'data:image/webp;base64,CCC',
      'data:image/png;base64,DDD',
      'data:image/png;base64,EEE'
    ]
    const withRefs = buildCoverStudioPlan({ topic: '知识大赏', count: 2, references: refs })
    assertEq(withRefs.pages[0].references.length, COVER_PAGE_REFERENCE_MAX, '单页只带前 3 张参考图')
    assertDeepEq(
      withRefs.pages[0].references,
      ['data:image/png;base64,AAA', 'data:image/jpeg;base64,BBB', 'data:image/webp;base64,CCC'],
      '参考图按输入顺序去重后裁剪'
    )
    assert(withRefs.pages[0].prompt.includes('参考图1'), '有参考图时提示词要写清怎么用')
    assert(withRefs.pages[0].prompt.includes('参考图2/3'), '3 张参考图要说明第 2/3 张用途')
    assert(
      withRefs.pages.every((page) => page.references.length === withRefs.pages[0].references.length),
      '参考图逐页复用'
    )
    assertEq(normalizeCoverReferences(['not-an-image']).length, 0, '非图片 dataURL 被过滤')

    // 已学风格（UI 合并后传入）也能被选用
    const customStyle = {
      id: 'custom-knowledge',
      name: '知识手账',
      tagline: '知识卡片感',
      prompt: '奶油色纸张质感，知识卡片排版，手写中文标题，干净留白',
      bestFor: ['cover']
    }
    const customStyled = buildCoverStudioPlan({
      topic: '知识大赏',
      styleId: 'custom-knowledge',
      styles: [...IMAGE_STYLES, customStyle]
    })
    assertEq(customStyled.styleId, 'custom-knowledge', '自定义风格库里的风格可选用')
    assert(customStyled.pages[0].prompt.includes(customStyle.prompt), '自定义风格 prompt 进提示词')

    // runId：会被拼进 assets 目录，必须匹配上游 RUN_ID_RE；同毫秒不同随机也不能撞
    const runId = createCoverRunId(1700000000000, () => 0.123456)
    assert(COVER_RUN_ID_RE.test(runId), `runId 必须匹配上游 RUN_ID_RE：${runId}`)
    assert(runId.startsWith('cover-'), 'runId 用 cover- 前缀')
    const runIds = new Set([
      createCoverRunId(1, () => 0.1),
      createCoverRunId(1, () => 0.2),
      createCoverRunId(1, () => 0.9)
    ])
    assertEq(runIds.size, 3, '同毫秒不同随机也要生成不同 runId')
    return '空输入拒绝 / 用途去重补齐 / 参考图去重裁剪 / runId 合法'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-image-plan.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
