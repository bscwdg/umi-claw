// test/image-plan.accept.mjs —— 小红书「一套图方案」：风格库 / 用途编排 / 方案提案 / 提示词组装（纯函数）
//
// 为什么单独一套：内容中心配图从「N 张同风格封面」升级为「封面 + 内容页 + 细节 + 结尾」，
// 方案与提示词全部由 ui/imagePlan.ts 纯函数产出；这里打真源码锁住：
//   ① 风格库丰富（≥12）且每个风格有可用 prompt；用途库齐全（封面/内容/步骤/细节/场景/对比/金句/结尾）
//   ② 默认编排（1 封面、2 封面+内容、3 +细节、4 +结尾）
//   ③ 先提案后生成：2–3 套方案，每套风格/分页/提示词都能直接用
//   ④ 提示词结构：3:4 + 用途 + 文字 + 构图 + 风格 + 负面约束；带参考图时有「图生图」指令
//   ⑤ 换用途/换风格能重算且保留参考图；文案截断不切坏 emoji

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson } from './_lib.mjs'
import { join } from 'node:path'
import { repoRoot } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/ui/imagePlan.ts', 'marketing-image-plan.mjs')
const plan = await import(pathToFileURL(modPath).href)
const {
  IMAGE_STYLES,
  IMAGE_ROLES,
  defaultRolesForCount,
  buildImagePlanProposals,
  composePagePrompt,
  extractSentences,
  rebuildPagePrompt,
  rebuildPlanPrompts,
  findImageStyle,
  findImageRole,
  pageContentForRole
} = plan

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
    // 长标题：方案卡展示到 40 字（图上标题仍 7 字），不能只留 14 字
    const longCover = pageContentForRole('cover', { title: '这是一个特别特别长的封面标题超过十四字还要继续写' }, [])
    assert(longCover.summary.includes('超过十四字'), '方案卡要显示超过 14 字的完整标题')
    assertEq(longCover.title.length, 7, '进 prompt 的标题仍压到 7 字')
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
