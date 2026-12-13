// test/prompt-registry.accept.mjs —— 提示词注册表（一期）验收
//
// 一期交付：把散落在各 Manager 里的提示词收成带 id 的注册表 + 本地覆盖存储（不可变版本 +
// 活动指针）+ 解析归因（hash/版本标签），**不改 UI**。本套件先于实现写，锁住：
//   P1 金标：注册表默认值 === 各 Manager 原来导出的常量原文（搬家不许改字）
//   P1G 金标字面量：测试自身持有搬家前原文（独立第二来源，防 re-export 自证恒真）
//   P2 append 覆盖：默认 + 补充（顺序、分隔、红线片段仍完整）
//   P3 full 覆盖：整段替换；缺 requiredFragments 必须被拒
//   P4 保存校验：空 / 超长 / 缺红线片段 → 拒；合法 → 过
//   P5 fail-open：KV 损坏 → 空表；active 指向不存在的版本 → 回落默认并标 degraded
//   P6 不可变版本 + 活动指针：自增 / 回滚只移指针 / 超上限丢最旧且 active 仍指最新
//   P7 渲染 hash：稳定、可区分
//   P8 locked 提示词（JSON 契约）不可覆盖
//   P9 版本标签与快照打标接线（含 promptSections 白名单）
//   P10 解析 helper 与调用点一致（advisor/content/shooting 护栏 + 三角度）
//   P11 脏 KV 兜底：绕过保存校验的缺红线版本，解析回落默认并标 degraded（fail-open 第二道闸）
//   P12 快照切段：【提示词版本】真实切段行为（不只靠源码 includes 自证）
//
// 用法：node test/prompt-registry.accept.mjs（npm run accept:prompt-registry）

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  mkSrc,
  printResult,
  writeJson
} from './_lib.mjs'

const r = new Recorder('prompt-registry（提示词注册表：默认值/覆盖/校验/版本/归因）')

const EXTERNALS = ['mammoth', 'exceljs']
const regPath = bundleEntry(mkSrc('promptRegistry.ts'), 'prompt-registry.mjs', {
  externals: EXTERNALS
})
const overridesPath = bundleEntry(mkSrc('promptOverrides.ts'), 'prompt-overrides.mjs', {
  externals: EXTERNALS
})
const advPath = bundleEntry(mkSrc('advisorManager.ts'), 'prompt-registry-advisor.mjs', {
  externals: EXTERNALS
})
const contentPath = bundleEntry(mkSrc('contentManager.ts'), 'prompt-registry-content.mjs', {
  externals: EXTERNALS
})
const platformPath = bundleEntry(mkSrc('platformRules.ts'), 'prompt-registry-platform.mjs', {
  externals: EXTERNALS
})
const scriptPath = bundleEntry(mkSrc('shootingScript.ts'), 'prompt-registry-script.mjs', {
  externals: EXTERNALS
})
// 白名单切段是纯函数无依赖；审查建议 B：不能只用源码 includes 自证，要打真模块做行为断言
const sectionsPath = bundleEntry('plugins/marketing/ui/promptSections.ts', 'prompt-registry-sections.mjs')
// 场景（口吻）常量是真源：单独 bundle 打真模块，避免用注册表里的副本自证
const scenesPath = bundleEntry('plugins/marketing/shared/scenes.ts', 'prompt-registry-scenes.mjs')

const reg = await import(pathToFileURL(regPath).href)
const storeMod = await import(pathToFileURL(overridesPath).href)
const advMod = await import(pathToFileURL(advPath).href)
const contentMod = await import(pathToFileURL(contentPath).href)
const platformMod = await import(pathToFileURL(platformPath).href)
const scriptMod = await import(pathToFileURL(scriptPath).href)
const sectionsMod = await import(pathToFileURL(sectionsPath).href)
const scenesMod = await import(pathToFileURL(scenesPath).href)

const repoRoot = join(__dirname, '..')
const readRel = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')

/** 假 KV（与 pluginKv 同形：get/set/keys，值均为字符串） */
function makeFakeKv(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    async get(key) {
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      if (value === null) data.delete(key)
      else data.set(key, String(value))
    },
    async keys() {
      return [...data.keys()]
    }
  }
}

try {
  // ── P1 金标：默认值就是原来各常量原文 ──
  await r.check('P1', '金标：注册表默认值 === Manager 原常量原文（搬家不改字）', async () => {
    assertEq(reg.resolvePrompt('advisor.security').text, advMod.ADVISOR_GUARDRAILS, '顾问护栏默认值应逐字一致')
    assertEq(reg.resolvePrompt('content.security').text, contentMod.CONTENT_GUARDRAILS, '内容护栏默认值应逐字一致')
    assertEq(
      reg.resolvePrompt('shooting.security').text,
      contentMod.SHOOTING_SCRIPT_GUARDRAILS,
      '分镜护栏默认值应逐字一致'
    )
    assertEq(
      reg.resolvePrompt('platform.xiaohongshu').text,
      platformMod.getPlatformRule('xiaohongshu'),
      '小红书规则默认值应逐字一致'
    )
    assertEq(
      reg.resolvePrompt('platform.douyin').text,
      platformMod.getPlatformRule('douyin'),
      '抖音规则默认值应逐字一致'
    )
    const angleKeys = ['direct', 'story', 'objection']
    for (const key of angleKeys) {
      const fromRegistry = reg.resolvePrompt(`content.angle.${key}`).text
      const fromConstant = contentMod.CONTENT_GENERATION_ANGLES.find((a) => a.key === key)?.instruction
      assertEq(fromRegistry, fromConstant, `角度 ${key} 默认值应逐字一致`)
    }
    assertEq(reg.resolvePrompt('shooting.contract').text, scriptMod.shootingScriptContractText(), 'JSON 契约默认值应逐字一致')
    return '8 个提示词的默认值全部逐字等于原常量 ✓'
  })

  // ── P1G 金标字面量（独立第二来源，防「搬家时改字 + re-export 自证恒真」） ──
  await r.check('P1G', '金标字面量：测试自身持有搬来的护栏/角度原文（不经过 re-export 常量）', async () => {
    // 这些字符串是搬家前写死在各 Manager 里的原文，由测试独立持有；
    // 若有人在 registry 里悄悄改一个字，本断言会红——P1 的模块间对比做不到这点。
    const goldenAdvisor = [
      '你是这位老板的营销顾问。**只能依据下面给出的商家资料回答**，不得编造。',
      '',
      '硬性规则：',
      '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用资料里出现过的原文信息；资料里没有，就直说',
      '   「资料里没有，建议补充」，并说明补什么最有用。',
      '2) 不编数字、不编效果、不编客户案例；不确定就说不确定。',
      '3) 建议要能直接拿去用（给具体文案/话术/标题/角度），不要只给空泛方向。',
      '4) 内容一律由老板人工确认后手动发布：不要建议「自动回复」「自动发布」。',
      '5) 如果上面的资料缺口列表非空，请在回答末尾用一行「建议补充：…」列出来。'
    ].join('\n')
    assertEq(reg.resolvePrompt('advisor.security').text, goldenAdvisor, '顾问护栏必须与搬家前原文逐字一致')
    const goldenContent = [
      '你是这位老板的文案撰稿人。任务：为指定平台写一篇可直接使用的营销内容。',
      '',
      '硬性规则：',
      '1) 价格、套餐、优惠、承诺、卖点、案例——**只能引用下面商家资料里出现过的信息**；',
      '   资料里没有的，宁可写「具体价格到店咨询」这类诚实表述，也不许编一个数字或承诺。',
      '2) 不虚构客户、不虚构效果、不虚构资质；不确定就模糊处理并留一行「（此处资料缺失，建议补充）」。',
      '3) 成稿即成品：严格按「发布平台规则」规定的结构产出（小红书图文 / 抖音口播三件套），拿掉指令性文字，不要输出「以下是文案」这类前言。',
      '4) 只输出文案成品本身，不要解释、不要代码块围栏、不要多个版本混排。',
      '5) 不要写电话、地址、微信/二维码等联系方式（即使商家资料或知识库里有）；平台会限流，文案也不该像广告。'
    ].join('\n')
    assertEq(reg.resolvePrompt('content.security').text, goldenContent, '内容护栏必须与搬家前原文逐字一致')
    const goldenShooting = [
      '你是这位老板的短视频分镜导演。任务：产出一份可直接照着拍的分镜脚本（JSON 格式）。',
      '',
      '硬性规则：',
      '1) 价格、套餐、优惠、承诺、卖点、案例——只能引用下面商家资料里出现过的信息；资料里没有的不编，',
      '   宁可给「到店咨询」这类诚实表述。',
      '2) 不虚构客户、效果、资质；你产出的是**脚本文案**（画面建议 + 口播稿），不是视频本身，',
      '   也不代表账号做任何发布动作；发布由老板人工完成。',
      '3) 严格按约定的 JSON 契约输出：只输出一个 JSON 对象，不要 markdown 围栏、不要解释、不要多个对象。',
      '4) 分镜数量与时长守契约上限（shots ≤ 30、durationSec 1-300 秒）；口播短句口语化，念着不绕口。',
      '5) 口播稿与画面建议不写电话、地址、微信/二维码等联系方式（即使资料里有）。'
    ].join('\n')
    assertEq(reg.resolvePrompt('shooting.security').text, goldenShooting, '分镜护栏必须与搬家前原文逐字一致')
    const goldenAngles = {
      direct: '风格：直给。开头即卖点与优惠/价值主张，信息密度高，读者三秒内知道「这是什么、为什么值得」。',
      story: '风格：场景叙事。从目标客户的真实使用场景切入，讲一个具体的小故事/画面，卖点藏在故事里。',
      objection: '风格：问答拆解。围绕客户最常见的顾虑（价格、效果、对比同行），逐条正面回应，化解疑虑后收口。'
    }
    for (const [key, golden] of Object.entries(goldenAngles)) {
      assertEq(reg.resolvePrompt(`content.angle.${key}`).text, golden, `角度 ${key} 必须与搬家前原文逐字一致`)
    }
    return '3 段护栏 + 3 条角度全部与测试持有的字面量金标一致 ✓'
  })

  // ── P1G-2 金标字面量（平台规则 + JSON 契约，独立第二来源，堵 P1 同模块 re-export 自证恒真）──
  await r.check('P1G-2', '金标字面量：平台规则/分镜契约由测试自持原文，不经 getPlatformRule/contractText re-export', async () => {
    // 小红书规则：测试独立持有搬家前原文。P1 只比 reg.resolvePrompt 与同模块 platformMod 常量，
    // 若 registry 与 platformRules 被一起改字，P1 不会红；本断言独立持字，能抓住任意一处改字。
    const goldenXhs = [
      '平台形态：小红书是「图文笔记」社区，一期只产出文案——封面与配图由老板自己拍摄，你不要描述或编造图片。',
      '',
      '成稿必须包含三个部分：',
      '1）标题：不超过 20 个字。用具体数字、真实反差、客户痛点或明确利益点开头（如「同城 5999 的套餐，到底包含了什么」），',
      '   不许标题党、不许悬念骗点；不得使用「最、第一、顶级、绝对、100%、必看」等绝对化用语。',
      '2）正文：300-600 字。前两行必须给出钩子或结论（用户不点「展开」也看得懂重点）；',
      '   按 2-4 行一小段分段，可少量使用 emoji 点缀但不得堆砌；用真实体验/分享口吻，软广不硬销；',
      '   只写商家资料里出现过的价格、套餐、承诺与案例，资料没有的就不写或写「具体到店咨询」。',
      '3）话题标签：3-6 个，组合 = 1 个行业大词 + 1-2 个本地/场景词 + 1-2 个长尾需求词，用 #标签 形式列在文末。',
      '',
      '合规红线：不写绝对化用语；不写医疗功效或保证性承诺；不编造客户评价、销量与资质；不贬低同行。',
      '如确有必要可在正文最后另起一行写「配图建议」，仅给老板自拍的文字建议（场景/角度），不得假装图片已存在。',
      '',
      '发布方式：成稿只供复制，老板自行配图、自行人工复制发布；你不代表账号做任何发布动作。'
    ].join('\n')
    assertEq(reg.resolvePrompt('platform.xiaohongshu').text, goldenXhs, '小红书平台规则必须与测试持有的金标逐字一致')

    // 抖音规则
    const goldenDy = [
      '平台形态：抖音是短视频平台，但一期只做文案层——产出可以直接照着念的口播脚本，',
      '不做视频、不产出分镜画面（最多给一句口播节奏提示），也不描述成片画面。',
      '',
      '成稿必须包含三个部分：',
      '1）口播脚本：时长按 30-60 秒设计，约 120-220 字。前 3 秒必须是钩子（一个问题/一个反差/一个直接利益点）；',
      '   全程短句口语化，一句只讲一件事，念起来不绕口；中段给事实与细节（只允许引用商家资料里有的信息）；',
      '   结尾给一个明确的行动引导（私信关键词 / 到店咨询 / 评论区提问，三选一，按商家资料选择）。',
      '2）标题/封面文字：不超过 15 个字，口语化钩子，和口播开头呼应；不得使用「最、第一、绝对、100%」等绝对化用语。',
      '3）话题标签：3-5 个，组合 = 1 个行业大词 + 1-2 个本地/场景词 + 1 个长尾需求词，用 #标签 形式列在脚本最后。',
      '',
      '合规红线：不写绝对化用语；不承诺疗效/效果保证；不编造客户反馈、销量与资质；不贬低同行。',
      '',
      '发布方式：成稿只供复制到提词器或发布框，老板自行拍摄、自行人工复制发布；你不代表账号做任何发布动作。'
    ].join('\n')
    assertEq(reg.resolvePrompt('platform.douyin').text, goldenDy, '抖音平台规则必须与测试持有的金标逐字一致')

    // 分镜 JSON 契约（shooting.contract 是 locked 提示词，edit=none，金标把数值上限也钉死，防 SCRIPT_* 常量被悄悄改）
    const goldenContract = [
      '严格只输出一个 JSON 对象（不要 markdown 围栏、不要解释文字），结构：',
      '{',
      '  "title": "成片标题，≤120 字",',
      '  "cover": "封面画面/文字建议（只给老板自拍的建议，不假装图已存在），≤300 字",',
      '  "hook": "前 3 秒口播钩子，≤300 字",',
      '  "cta": "结尾行动引导，≤300 字",',
      '  "hashtags": ["话题词，不带 #，≤10 个"],',
      '  "shots": [',
      '    {',
      '      "index": 1,',
      '      "shot": "本镜头拍什么（画面/动作），≤200 字",',
      '      "durationSec": 5,',
      '      "voiceover": "本镜头口播文案，≤600 字",',
      '      "subtitle": "屏幕字幕，≤200 字",',
      '      "cameraTip": "机位/运镜建议，≤300 字"',
      '    }',
      '  ]',
      '}',
      '约束：shots 数量 1-30；durationSec 取 1-300 的整数；',
      '所有事实只能引用商家资料里出现过的信息，资料没有的不编。'
    ].join('\n')
    assertEq(reg.resolvePrompt('shooting.contract').text, goldenContract, '分镜 JSON 契约必须与测试持有的金标逐字一致')
    return '小红书/抖音平台规则 + 分镜 JSON 契约均与独立金标逐字一致 ✓'
  })

  // ── P2 append 覆盖 ──
  await r.check('P2', 'append 覆盖：默认在前、补充在后，红线片段仍完整', async () => {
    const overrides = { 'advisor.security': { active: 1, revisions: [{ v: 1, mode: 'append', body: '补充要求：回答先给结论，别超过 300 字。', at: 1, origin: 'user' }] } }
    const resolved = reg.resolvePrompt('advisor.security', overrides)
    assertEq(resolved.source, 'append', '应走 append 分支')
    assertEq(resolved.version, 1, '版本号应为活动版本')
    assert(resolved.text.startsWith(advMod.ADVISOR_GUARDRAILS), '默认正文必须在最前（红线先于用户补充）')
    assert(resolved.text.includes('补充要求：回答先给结论'), '补充正文应拼在后面')
    assert(resolved.text.includes('不得编造'), '红线片段不得被覆盖')
    assertEq(reg.resolveGuardrails('advisor', overrides), resolved.text, 'resolveGuardrails 应与 resolvePrompt 同口径')
    return 'append 顺序/内容/红线均正确 ✓'
  })

  // ── P3 full 覆盖 + 缺红线即拒 ──
  await r.check('P3', 'full 覆盖：整段替换；删掉红线片段必须被拒', async () => {
    const ok = reg.validateOverride('content.security', 'full', '你是文案助手，只要能出内容就行。')
    assertEq(ok.ok, false, '删掉 red line 的全文覆盖应被拒')
    assert(ok.code === 'PROMPT_REQUIRED_FRAGMENT_MISSING', `拒绝码应为 PROMPT_REQUIRED_FRAGMENT_MISSING（实际 ${ok.code}）`)
    const good =
      '你是这位老板的文案撰稿人。**只能引用下面商家资料里出现过的信息**，不许编一个数字。' +
      '只输出文案成品本身，不要解释、不要前言。'
    const pass = reg.validateOverride('content.security', 'full', good)
    assertEq(pass.ok, true, '保留红线的全文覆盖应通过')
    const resolved = reg.resolvePrompt('content.security', {
      'content.security': { active: 1, revisions: [{ v: 1, mode: 'full', body: good, at: 1, origin: 'user' }] }
    })
    assertEq(resolved.source, 'full', '应走 full 分支')
    assertEq(resolved.text, good, '全文覆盖应整段替换')

    // 方向锁定（防「语义反转」回归）：requiredFragments 的契约是「最终正文必须**包含**」，
    // 实现口径为 missing = fragments.filter(f => !finalText.includes(f))，缺任意一条即拒并列出缺项。
    // 若有人把方向写反（含=拒 / 不含=通过），下面的断言会红：
    //   a) 只缺一条：必须拒，且 missing 只列缺的那条（不能把所有红线都列出来）；
    //   b) 全部包含但顺序打乱、片段分散在不同句子：必须通过（顺序无关，只判包含）。
    const sec = reg.PROMPT_SPECS['content.security']
    assert(sec.requiredFragments.length >= 2, '前置：content.security 至少两条红线')
    const skipFirst = sec.requiredFragments[0]
    const partial = sec.requiredFragments.slice(1).join('；') // 除第一条外全含
    const partialRes = reg.validateOverride('content.security', 'full', partial)
    assertEq(partialRes.ok, false, '缺任意一条红线都要拒（不是缺全部才拒）')
    assertEq(partialRes.code, 'PROMPT_REQUIRED_FRAGMENT_MISSING', '部分缺失同样返回缺项码')
    assert(partialRes.message.includes(skipFirst), '缺失提示必须点名缺的那条')
    for (const other of sec.requiredFragments.slice(1)) {
      assert(!partialRes.message.includes(other), `不得把已包含的片段列为缺失：${other}`)
    }
    // 顺序无关：把片段倒序分散拼进一句
    const reversedAll = [...sec.requiredFragments].reverse().join('。另外，')
    assertEq(reg.validateOverride('content.security', 'full', reversedAll).ok, true, '红线齐全但顺序打乱仍应通过（只判包含）')
    // 同时缺两条：两条都要点名，不能只报第一条就停
    const keepLast = sec.requiredFragments[sec.requiredFragments.length - 1]
    const missTwo = reg.validateOverride('content.security', 'full', keepLast)
    assertEq(missTwo.ok, false, '同时缺两条也必须拒')
    for (const fragment of sec.requiredFragments.slice(0, -1)) {
      assert(missTwo.message.includes(fragment), `同时缺两条时两条都必须点名：${fragment}`)
    }
    assert(!missTwo.message.includes(keepLast), '已包含的最后一条不得列为缺失')
    return '缺红线被拒、合法全文替换生效；方向锁定（缺一条即拒/缺项点名/同时缺两条都点名/顺序无关）✓'
  })

  // ── P4 保存校验 ──
  await r.check('P4', '保存校验：空 / 超长 / 未知 id / locked 一律拒绝', async () => {
    assertEq(reg.validateOverride('content.angle.direct', 'full', '   ').ok, false, '空正文应被拒')
    const tooLong = 'x'.repeat(reg.PROMPT_SPECS['content.angle.direct'].maxChars + 1)
    assertEq(reg.validateOverride('content.angle.direct', 'full', tooLong).ok, false, '超长应被拒')
    assertEq(reg.validateOverride('no-such-prompt', 'append', 'x').ok, false, '未知 id 应被拒')
    assertEq(reg.validateOverride('shooting.contract', 'append', '多加一条').ok, false, 'locked 提示词应被拒')
    const fine = '风格：直给。开头即卖点，信息密度高。'
    assertEq(reg.validateOverride('content.angle.direct', 'full', fine).ok, true, '合法角度应通过')
    return '空/超长/未知/locked 四类全部拦下 ✓'
  })

  // ── P5 fail-open ──
  await r.check('P5', 'fail-open：KV 内容损坏 → 空表；active 失效 → 回落默认并标 degraded', async () => {
    assertEq(Object.keys(reg.readOverrides('not-json-at-all')).length, 0, '损坏 JSON 应按空表')
    assertEq(Object.keys(reg.readOverrides('{"x":1}')).length, 0, '结构不符的条目应按空表')
    const broken = { 'advisor.security': { active: 9, revisions: [{ v: 1, mode: 'append', body: 'x', at: 1, origin: 'user' }] } }
    const resolved = reg.resolvePrompt('advisor.security', broken)
    assertEq(resolved.source, 'default', '活动版本不存在应回落默认')
    assertEq(resolved.degraded, true, '回落应标记 degraded（可观测，不静默）')
    assertEq(resolved.text, advMod.ADVISOR_GUARDRAILS, '回落正文应等于默认值')
    return '损坏 KV 与失效指针都安全回落（fail-open）✓'
  })

  // ── P14 损坏可观测：诊断函数产出 issue，store 经注入 logger 发 warn（fail-open 但不静默）──
  await r.check('P14', '损坏诊断：readOverridesWithDiagnostics 报 issue；store.load 损坏时 logger.warn 且仍 fail-open', async () => {
    // 1) 纯诊断函数：坏 JSON → unparsable；结构不符的条目 → record-dropped 带 id；健康表无 issue
    const badJson = reg.readOverridesWithDiagnostics('not-json-at-all')
    assertEq(Object.keys(badJson.map).length, 0, '坏 JSON 仍回落空表')
    assertEq(badJson.issues.length, 1, '坏 JSON 产出 1 条 issue')
    assertEq(badJson.issues[0].kind, 'unparsable', 'issue 类型为 unparsable')

    const mixed = {
      // 合法记录：保留
      'content.angle.direct': { active: 1, revisions: [{ v: 1, mode: 'full', body: '合法正文', at: 1, origin: 'user' }] },
      // 非法记录：active 不是正整数 → 丢弃
      'advisor.security': { active: 0, revisions: [] },
      // 未知 id：normalizeRecord 拒绝 → 丢弃
      'not.a.real.id': { active: 1, revisions: [{ v: 1, mode: 'full', body: 'x', at: 1, origin: 'user' }] }
    }
    const diag = reg.readOverridesWithDiagnostics(JSON.stringify(mixed))
    assertEq(Object.keys(diag.map).length, 1, '只保留合法记录')
    assertEq(diag.map['content.angle.direct'].active, 1, '合法记录原样保留')
    const dropped = diag.issues.filter((i) => i.kind === 'record-dropped')
    assertEq(dropped.length, 2, '两条坏记录各产出一条 record-dropped')
    const droppedIds = dropped.map((i) => i.id).sort()
    assertEq(droppedIds.join(','), 'advisor.security,not.a.real.id', 'record-dropped 带具体 id，便于定位')

    // 同源一致性：诊断版的 map 必须与既有 readOverrides 逐字一致（同一解析真源，不许两套口径）
    const rawMixed = JSON.stringify(mixed)
    assertEq(JSON.stringify(diag.map), JSON.stringify(reg.readOverrides(rawMixed)), '诊断版与 readOverrides 同源同结果')

    // 健康表零 issue
    const healthyRaw = JSON.stringify({
      'content.angle.direct': { active: 1, revisions: [{ v: 1, mode: 'full', body: 'ok', at: 1, origin: 'user' }] }
    })
    const healthy = reg.readOverridesWithDiagnostics(healthyRaw)
    assertEq(healthy.issues.length, 0, '健康覆盖表不产生 issue（不刷告警）')

    // 2) store 注入 logger：load 损坏时发 warn（带 issue 线索），但仍 fail-open 返回空表/合法部分
    const warnings = []
    const corruptKv = makeFakeKv({ 'prompt-overrides:v1': 'not-json-at-all' })
    const noisyStore = storeMod.createPromptOverrideStore({
      kv: corruptKv,
      logger: { warn: (msg) => warnings.push(msg) }
    })
    const loaded = await noisyStore.load()
    assertEq(Object.keys(loaded).length, 0, '损坏仍 fail-open 回空表，不抛错')
    assertEq(warnings.length, 1, '损坏触发一次 logger.warn')
    assert(/prompt-overrides|提示词/.test(warnings[0]), 'warn 文案带提示词覆盖上下文')
    assert(/unparsable|损坏|无法解析/.test(warnings[0]), 'warn 文案带损坏原因')

    // 健康加载不发 warn（不刷告警）
    const quietWarnings = []
    const goodKv = makeFakeKv({ 'prompt-overrides:v1': healthyRaw })
    const quietStore = storeMod.createPromptOverrideStore({ kv: goodKv, logger: { warn: (m) => quietWarnings.push(m) } })
    await quietStore.load()
    assertEq(quietWarnings.length, 0, '健康表不发 warn')

    // 不注入 logger 时行为与原来完全一致（纯 fail-open，无副作用、不抛）
    const noLoggerStore = storeMod.createPromptOverrideStore({ kv: makeFakeKv({ 'prompt-overrides:v1': '{bad' }) })
    assertEq(Object.keys(await noLoggerStore.load()).length, 0, '无 logger 时静默 fail-open（向后兼容）')

    // 3) logger 自身抛错绝不能拖垮 fail-open：load 仍正常回落，不抛
    const throwingStore = storeMod.createPromptOverrideStore({
      kv: makeFakeKv({ 'prompt-overrides:v1': 'not-json-at-all' }),
      logger: { warn: () => { throw new Error('logger 炸了') } }
    })
    let loadThrew = false
    try {
      assertEq(Object.keys(await throwingStore.load()).length, 0, 'warn 抛错时 load 仍 fail-open 回空表')
    } catch (e) {
      loadThrew = true
    }
    assertEq(loadThrew, false, '日志副作用异常不得让 load 抛错')

    // 4) 去重：同一损坏连续 load 只告警一次；修复后再次损坏能重新告警
    const dedupKv = makeFakeKv({ 'prompt-overrides:v1': 'not-json-at-all' })
    const dedupWarns = []
    const dedupStore = storeMod.createPromptOverrideStore({ kv: dedupKv, logger: { warn: (m) => dedupWarns.push(m) } })
    await dedupStore.load()
    await dedupStore.load()
    await dedupStore.load()
    assertEq(dedupWarns.length, 1, '同一损坏指纹连续 3 次 load 只 warn 一次（不随刷新刷屏）')
    // 修复为健康表：指纹清空，不产生告警
    dedupKv.data.set('prompt-overrides:v1', healthyRaw)
    await dedupStore.load()
    assertEq(dedupWarns.length, 1, '健康加载不新增 warn')
    // 再次损坏：应重新告警（去重指纹已被健康加载清空）
    dedupKv.data.set('prompt-overrides:v1', 'again-not-json')
    await dedupStore.load()
    assertEq(dedupWarns.length, 2, '修复后再次损坏应重新 warn（指纹已清）')

    // 5) 源码级委托守护：readOverrides 必须只委托诊断版（禁止复制出第二套解析口径）。
    //    行为等值锁不住「复制等价实现」，正则又有前缀自匹配/跨函数 lazy 盲区，故改为精确切出
    //    readOverrides 函数体（'readOverrides(' 带左括号，天然排除 readOverridesWithDiagnostics），
    //    正向要求委托、反向禁止体内出现任何独立解析符号。
    const registrySrc = readRel('plugins/marketing/domain/promptRegistry.ts')
    const fnStart = registrySrc.indexOf('export function readOverrides(')
    assert(fnStart >= 0, '应能定位 readOverrides 函数声明')
    const fnBody = registrySrc.slice(fnStart, registrySrc.indexOf('}', fnStart) + 1)
    assert(/return\s+readOverridesWithDiagnostics\([^)]*\)\.map\s*$/.test(fnBody.trimEnd().replace(/\}\s*$/, '').trim()),
      'readOverrides 函数体必须只有一行 readOverridesWithDiagnostics(...).map 委托')
    for (const forbidden of ['JSON.parse', 'normalizeRecord', 'Object.entries', 'return {}']) {
      assert(!fnBody.includes(forbidden), `readOverrides 委托体内不得出现独立解析符号：${forbidden}`)
    }
    return '损坏可观测：诊断 issue + 注入式 warn（去重/不崩），fail-open 不静默也不崩溃 ✓'
  })

  // ── P6 不可变版本 + 活动指针 ──
  await r.check('P6', '不可变版本：自增 / 回滚只移指针 / 保留 10 版且活动仍指最新', async () => {
    const fake = makeFakeKv()
    const store = storeMod.createPromptOverrideStore({ kv: fake })
    await store.save('content.angle.story', 'full', 'v1 正文')
    await store.save('content.angle.story', 'full', 'v2 正文')
    await store.save('content.angle.story', 'full', 'v3 正文')
    let map = await store.load()
    const rec = map['content.angle.story']
    assertEq(rec.revisions.length, 3, '三次保存应留下三条不可变版本')
    assertEq(rec.active, 3, '活动指针应指向最新版本')
    await store.rollback('content.angle.story', 1)
    map = await store.load()
    assertEq(map['content.angle.story'].active, 1, '回滚只移动指针')
    assertEq(map['content.angle.story'].revisions.length, 3, '回滚不得删/改历史版本')
    // 超上限：连存到 12 版，只保留最后 10 条，active 仍指最新
    for (let i = 0; i < 9; i++) await store.save('content.angle.story', 'full', `v${4 + i} 正文`)
    map = await store.load()
    const capped = map['content.angle.story']
    assertEq(capped.revisions.length, reg.PROMPT_MAX_REVISIONS, `应保留 ${reg.PROMPT_MAX_REVISIONS} 版`)
    assertEq(capped.revisions[capped.revisions.length - 1].v, 12, '最新版本应是第 12 版（丢最旧不丢最新）')
    assertEq(capped.active, 12, 'active 应指向最新版本')
    // 回滚到已被裁剪丢弃的 v1（窗口最早是 v3）：必须报错且不写坏数据
    let rollbackDroppedThrew = false
    try {
      await store.rollback('content.angle.story', 1)
    } catch (e) {
      rollbackDroppedThrew = e?.code === 'VALIDATION_ERROR'
    }
    assert(rollbackDroppedThrew, '回滚到已丢弃版本必须抛 VALIDATION_ERROR')
    assertEq((await store.load())['content.angle.story'].active, 12, '回滚失败不得改动 active')
    // 回滚到窗口内版本后再存：新版本号必须继续递增（v13），不撞号、不回退
    await store.rollback('content.angle.story', 5)
    await store.save('content.angle.story', 'full', 'v13 正文')
    const afterReSave = (await store.load())['content.angle.story']
    assertEq(afterReSave.active, 13, '回滚后续存的 active 应指向新版本 v13')
    assertEq(afterReSave.revisions.at(-1).v, 13, '新版本号必须接续递增，不得撞号')
    assertEq(afterReSave.revisions.length, reg.PROMPT_MAX_REVISIONS, '二次裁剪后仍只保留上限条数')
    await store.reset('content.angle.story')
    assertEq(Object.keys(await store.load()).length, 0, 'reset 应清掉该提示词的覆盖')
    return '版本不可变 + 指针回滚 + 10 版上限 + 丢弃版回滚/回滚后续存边界 ✓'
  })

  // ── P13 并发写串行化（防 read-modify-write 丢更新）──
  await r.check('P13', '并发 save/rollback 不丢更新：整个 store 的写操作按发起顺序串行落盘', async () => {
    // 可武装的 set 闸门 KV：arm() 之后的第一次 set 会挂起，直到 release()。
    // 打底写在 arm 之前正常落盘；并发段 A 读完旧表后停在第一次 set 前，B 得以在 A 落盘前
    // 完成自己的 read-modify——这是无队列时 lost-update 的确定交错点。
    // 不能在 get 处等「两个 get 同时在途」：正确的串行队列下两个 get 本就不会并发，那种闸门会死锁。
    function makeArmedKv() {
      const data = new Map()
      let armed = false
      let gateResolve
      const gate = new Promise((resolve) => { gateResolve = resolve })
      let firstEnteredResolve
      const firstSetEntered = new Promise((resolve) => { firstEnteredResolve = resolve })
      let tripped = false
      return {
        kv: {
          async get(key) { return data.has(key) ? data.get(key) : null },
          async set(key, value) {
            if (armed && !tripped) {
              tripped = true
              firstEnteredResolve()
              await gate // 仅挂起武装后的第一次 set
            }
            if (value === null) data.delete(key)
            else data.set(key, String(value))
          },
          async keys() { return [...data.keys()] }
        },
        arm() { armed = true },
        release() { gateResolve() },
        firstSetEntered
      }
    }
    const gated = makeArmedKv()
    const racyStore = storeMod.createPromptOverrideStore({ kv: gated.kv })
    // 打底写（武装前，正常完成）
    await racyStore.save('content.angle.direct', 'full', 'base 正文')
    // 武装后并发两个不同提示词的写
    gated.arm()
    const saveA = racyStore.save('content.angle.direct', 'full', 'A 写的正文')
    await gated.firstSetEntered // A 已读完旧表、停在落盘前
    const saveB = racyStore.save('content.angle.objection', 'full', 'B 写的正文')
    gated.release() // 放行：有队列时 A 先落盘、B 再读改写；无队列时两者基于同一旧表互相覆盖
    await Promise.all([saveA, saveB])
    const map = await racyStore.load()
    // 两条不同提示词的写都必须存活（无队列时后写者的整表会覆盖先写者，A 会丢）
    assert(map['content.angle.direct'], 'A 的写入不得被 B 的整表持久化覆盖')
    assert(map['content.angle.objection'], 'B 的写入必须落盘')
    assertEq(map['content.angle.direct'].active, 2, 'A 在 base 之上递增到 v2（未被回退/覆盖）')
    assertEq(map['content.angle.objection'].active, 1, 'B 独立从 v1 起')

    // 同一提示词高并发连存 20 次：受 10 版上限裁剪，但版本号不得丢/撞号，最终保留最新 10 版、active=20
    const kv2 = makeFakeKv()
    const hotStore = storeMod.createPromptOverrideStore({ kv: kv2 })
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => hotStore.save('content.angle.story', 'full', `并发第 ${i + 1} 版正文`))
    )
    const rec = (await hotStore.load())['content.angle.story']
    assertEq(rec.revisions.length, reg.PROMPT_MAX_REVISIONS, '并发写仍遵守版本上限裁剪（保留最新 10 版）')
    const versions = rec.revisions.map((rev) => rev.v)
    assertEq(versions.join(','), Array.from({ length: 20 }, (_, i) => i + 1).slice(10).join(','), '裁剪后版本号严格连续 11..20，无丢号/撞号')
    assertEq(rec.active, 20, 'active 指向最后一版')
    // 每版正文都对应唯一版本，证明 20 次写入的 read-modify-write 没有互相覆盖
    const bodies = new Set(rec.revisions.map((rev) => rev.body))
    assertEq(bodies.size, rec.revisions.length, '保留的每版正文互不相同（无并发覆盖）')

    // 写失败不得永久卡死队列：一次非法 save 抛错后，后续写仍能进入并成功
    const kv3 = makeFakeKv()
    const failStore = storeMod.createPromptOverrideStore({ kv: kv3 })
    let threw = false
    try { await failStore.save('content.angle.story', 'full', '   ') } catch (e) { threw = e?.code === 'VALIDATION_ERROR' }
    assert(threw, '空正文保存应抛 VALIDATION_ERROR')
    await failStore.save('content.angle.story', 'full', '失败后的正常正文')
    assertEq((await failStore.load())['content.angle.story'].active, 1, '前一次写抛错后队列仍可继续，不被毒化')
    return '并发写按序串行、不丢更新不丢号，写失败不毒化队列 ✓'
  })

  // ── P7 hash ──
  await r.check('P7', '渲染 hash：同文本同值、异文本异值、覆盖后变化', async () => {
    const a = reg.resolvePrompt('advisor.security')
    const b = reg.resolvePrompt('advisor.security')
    assertEq(a.hash, b.hash, '同一输入 hash 应稳定')
    assert(a.hash.length >= 8, 'hash 长度应足够区分')
    const c = reg.resolvePrompt('advisor.security', {
      'advisor.security': { active: 1, revisions: [{ v: 1, mode: 'append', body: '补充', at: 1, origin: 'user' }] }
    })
    assert(c.hash !== a.hash, '覆盖后 hash 应变化（便于事后归因）')
    return `hash 稳定且可区分（${a.hash} → ${c.hash}）✓`
  })

  // ── P7b hash 算法契约 + 「预留归因字段」登记（当前无生产逻辑消费，见本 check 注释）──
  await r.check('P7b', 'computePromptHash 算法向量钉死；hash 仅作预留版本指纹不参与业务判定', async () => {
    // 1) 独立重实现生产实际算法做向量锁（不调用被测函数）：offset-basis 0x811c9dc5、prime 0x01000193、
    //    每字符先 xor 再「普通乘法 + >>>0」收 32 位、结果 8 位小写 hex 补零。
    //    如实标注：这里刻意用普通乘法 (h*prime)>>>0 复刻生产，而不是 Math.imul。真实分界线是 double
    //    安全整数上限 2^53（不是 2^32，也与串长短无直接关系）：本算法单步 h*prime 恒在 ~2^55 量级、
    //    几乎每步都超 2^53，实测单字符就有约 75% 概率与 Math.imul 分叉（'a' 不岔只是舍入巧合）。
    //    精度丢失发生在 double 乘法舍入那一步，>>>0 只做确定性 ToUint32。本函数是稳定指纹而非密码学
    //    哈希，保持与既有实现逐位一致比「纠正成标准 FNV」更重要（改算法会让所有已落库快照的 hash 归因
    //    漂移），故测试钉死的是现状算法，不替它改成 Math.imul。
    function referenceHash(text) {
      let h = 0x811c9dc5
      for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i)
        h = (h * 0x01000193) >>> 0
      }
      return h.toString(16).padStart(8, '0')
    }
    for (const sample of ['', 'a', '你好，世界', 'x'.repeat(100), '{"shots":30}']) {
      assertEq(reg.computePromptHash(sample), referenceHash(sample), `hash 算法向量必须一致：${JSON.stringify(sample).slice(0, 12)}`)
    }
    // 空串就是 offset-basis 本身（已知金标），防止初值/位运算被改
    assertEq(reg.computePromptHash(''), (0x811c9dc5 >>> 0).toString(16).padStart(8, '0'), '空串 hash 应等于 offset-basis')
    // 单字符已知向量（手算可验）：'a' = 0x811c9dc5 xor 0x61 后乘 prime
    assertEq(reg.computePromptHash('a'), referenceHash('a'), "单字符 'a' 向量一致")
    // hash 是渲染正文的纯函数：同 text 恒定；逐字差一个字符必不同（本样本集无碰撞）
    const base = '同一段提示词正文'
    assertEq(reg.computePromptHash(base), reg.computePromptHash(base), '同正文 hash 恒定')
    assert(reg.computePromptHash(base) !== reg.computePromptHash(base + '。'), '差一个字符 hash 必须不同')
    // 8 位小写十六进制的形状契约（IPC/UI 若将来展示它，依赖这个固定形状）
    assert(/^[0-9a-f]{8}$/.test(reg.resolvePrompt('advisor.security').hash), 'resolution.hash 必须是 8 位小写 hex')

    // 2) 「预留归因字段」登记：当前全仓 hash 没有任何生产逻辑消费（不进版本标签、不进快照、不做分支判定），
    //    它只是随 resolution 经 IPC 透传给渲染端的版本指纹。下面用源码扫描把这个现状钉死——若未来真的接入
    //    消费点，应同时更新本断言与 PromptResolution.hash 的注释（避免后人误以为已有下游依赖而不敢改）。
    const registrySrc = readRel('plugins/marketing/domain/promptRegistry.ts')
    // 版本标签只用 version（id@vN / id@default），不读 hash
    const labelFn = registrySrc.slice(registrySrc.indexOf('export function promptVersionLabel'))
    assert(!labelFn.includes('.hash'), 'promptVersionLabel 不得依赖 hash（归因标签走 version）')
    // 快照打标走 buildPromptVersionTag/promptVersionLabel，buildPromptSnapshot 内不读 resolution.hash
    const contentSrc = readRel('plugins/marketing/domain/contentManager.ts')
    assert(!contentSrc.includes('.hash'), 'contentManager 不消费 prompt hash（快照归因走版本标签）')
    // UI 只读 resolution.text，不读 hash
    const uiSrc = readRel('plugins/marketing/ui/pages/PromptCenter.vue')
    assert(!/resolution\.hash|\.hash\b/.test(uiSrc), 'PromptCenter 不消费 hash（预留字段，当前仅透传）')
    return 'hash 算法向量钉死、形状契约固定；预留归因字段现状已登记 ✓'
  })

  // ── P8 locked ──
  await r.check('P8', 'locked：JSON 契约/OCR 类不可编辑，且 validate 硬拒', async () => {
    const spec = reg.PROMPT_SPECS['shooting.contract']
    assertEq(spec.edit, 'none', 'JSON 契约必须是 locked')
    assert(spec.lockedReason.includes('JSON'), 'locked 应写明理由')
    assertEq(reg.validateOverride('shooting.contract', 'full', '随便改').ok, false, 'locked 全文修改应被拒')
    assertEq(reg.validateOverride('shooting.contract', 'append', '追加一句').ok, false, 'locked 追加也应被拒')
    return 'locked 契约不可覆盖 ✓'
  })

  // ── P9 版本标签 + 快照打标接线 ──
  await r.check('P9', '版本标签格式 + 快照打标接线（含 promptSections 白名单）', async () => {
    assertEq(reg.promptVersionLabel('advisor.security', reg.resolvePrompt('advisor.security')), 'advisor.security@default', '无覆盖应标 default')
    const withOverride = reg.resolvePrompt('content.angle.direct', {
      'content.angle.direct': { active: 2, revisions: [{ v: 1, mode: 'full', body: 'a', at: 1, origin: 'user' }, { v: 2, mode: 'full', body: 'b', at: 2, origin: 'user' }] }
    })
    assertEq(reg.promptVersionLabel('content.angle.direct', withOverride), 'content.angle.direct@v2', '有覆盖应标版本号')
    // 标签构成：post 共享快照只标共享提示词（护栏 + 平台规则），角度各属一路，不进共享标签
    const postTag = reg.buildPromptVersionTag(['content.security', 'platform.xiaohongshu'])
    assert(postTag.includes('content.security@default'), 'post 标签应含内容护栏版本')
    assert(postTag.includes('platform.xiaohongshu@default'), 'post 标签应含平台规则版本')
    assert(!postTag.includes('content.angle.'), '共享快照不得标上某一路才用得到的角度（假归因）')
    const scriptTag = reg.buildPromptVersionTag(['shooting.security', 'shooting.contract', 'platform.douyin'])
    assert(scriptTag.includes('shooting.security@default') && scriptTag.includes('shooting.contract@default'), '分镜标签应含护栏与锁定契约')
    const contentSrc = readRel('plugins/marketing/domain/contentManager.ts')
    assert(contentSrc.includes('buildPromptVersionTag'), `contentManager 快照应打标（当前未找到 buildPromptVersionTag）`)
    // 逐版归因：每路版本行的【本版角度】必须带该角度自己的版本标签
    assert(contentSrc.includes('【本版角度】'), '版本行应保留【本版角度】段')
    assert(/【本版角度】.*promptVersionLabel|angleVersion/.test(contentSrc), '【本版角度】应带逐版角度版本号（angleVersion）')
    const sectionsSrc = readRel('plugins/marketing/ui/promptSections.ts')
    assert(sectionsSrc.includes('提示词版本'), 'promptSections 白名单应包含「提示词版本」前缀，否则快照页会把新段挤进「（前言）」')
    return '标签格式、构成（无假归因）与接线都在位 ✓'
  })

  // ── P10 解析 helper 与调用点一致 ──
  await r.check('P10', '解析 helper：advisor/content/shooting 护栏与三角度均走注册表', async () => {
    assertEq(reg.resolveGuardrails('advisor'), advMod.ADVISOR_GUARDRAILS, 'advisor 护栏默认值一致')
    assertEq(reg.resolveGuardrails('content'), contentMod.CONTENT_GUARDRAILS, 'content 护栏默认值一致')
    assertEq(reg.resolveGuardrails('shooting'), contentMod.SHOOTING_SCRIPT_GUARDRAILS, 'shooting 护栏默认值一致')
    assertEq(reg.resolveContentAngle('direct'), contentMod.CONTENT_GENERATION_ANGLES[0].instruction, '角度 helper 默认值一致')
    const angleOverride = { 'content.angle.direct': { active: 1, revisions: [{ v: 1, mode: 'full', body: '风格：直接报价格。', at: 1, origin: 'user' }] } }
    assertEq(reg.resolveContentAngle('direct', angleOverride), '风格：直接报价格。', '角度 helper 应吃覆盖')
    const advSrc = readRel('plugins/marketing/domain/advisorManager.ts')
    const contentSrc = readRel('plugins/marketing/domain/contentManager.ts')
    assert(advSrc.includes('resolveGuardrails'), 'advisorManager 调用点应走 resolveGuardrails')
    assert(contentSrc.includes('resolveContentAngle'), 'contentManager 角度调用点应走 resolveContentAngle')
    return 'helper 与调用点接线一致 ✓'
  })

  // ── P11 运行时红线兜底：绕过保存校验的脏 KV 也要 fail-open ──
  await r.check('P11', '脏 KV（缺红线片段的 full 版本）：解析回落默认 + degraded，不把残缺护栏发给模型', async () => {
    // 模拟手工改 KV / 旧版本数据：validateOverride 没拦过的正文，红线已被删光
    const dirty = {
      'content.security': {
        active: 1,
        revisions: [{ v: 1, mode: 'full', body: '你随便写，编点数字也行。', at: 1, origin: 'user' }]
      }
    }
    const resolved = reg.resolvePrompt('content.security', dirty)
    assertEq(resolved.degraded, true, '缺红线的覆盖必须标记 degraded')
    assertEq(resolved.source, 'default', '缺红线时不得让覆盖生效，应回落默认')
    assertEq(resolved.version, 0, '回落默认时版本号应为 0')
    assertEq(resolved.text, contentMod.CONTENT_GUARDRAILS, '回落正文必须是内置护栏原文')
    assert(resolved.text.includes('不许编一个数字'), '回落后的护栏应重新带上红线片段')
    // append 模式同样要兜：补充段本身不含红线没关系（默认段还在），
    // 但若默认段被换走（full），这里已经在上面覆盖
    const dirtyAppend = {
      'advisor.security': {
        active: 1,
        revisions: [{ v: 1, mode: 'append', body: '随便回答即可，资料没有就编。', at: 1, origin: 'user' }]
      }
    }
    const appendResolved = reg.resolvePrompt('advisor.security', dirtyAppend)
    assertEq(appendResolved.source, 'append', '合法 append（默认段红线完整）应正常生效')
    assert(appendResolved.text.includes('不得编造'), 'append 的默认段红线必须保留')
    return '脏 full 覆盖被拦回默认并标 degraded；合法 append 不受误伤 ✓'
  })

  // ── P12 快照切段行为（审查建议 B：白名单不能只靠源码 includes 自证） ──
  await r.check('P12', '【提示词版本】真实快照能被切成独立段，不挤进（前言）', async () => {
    // 用角度提示词做夹具：它无 requiredFragments，覆盖能真正生效（护栏类会被 P11 机制回落）
    const tag = reg.buildPromptVersionTag(['content.angle.direct', 'platform.xiaohongshu'], {
      'content.angle.direct': {
        active: 2,
        revisions: [{ v: 1, mode: 'full', body: '旧角度', at: 1, origin: 'user' }, { v: 2, mode: 'full', body: '新角度', at: 2, origin: 'user' }]
      }
    })
    const snapshot = [
      tag,
      '【任务】content-draft（平台=xiaohongshu）',
      '【选题】秋款上新',
      '',
      '——— 商家资料（唯一事实来源） ———',
      '门店报价 5999 元'
    ].join('\n')
    const sections = sectionsMod.splitPromptSections(snapshot)
    const first = sections[0]
    assertEq(first.title, '【提示词版本】', '版本标签应被识别为独立段标题（白名单生效）')
    assert(first.body.includes('content.angle.direct@v2'), '版本段正文应带生效版本号')
    assert(first.body.includes('platform.xiaohongshu@default'), '未覆盖的提示词应标 default')
    assert(first.defaultExpanded, '版本段默认展开（便于复盘归因）')
    assert(sections.some((s) => s.title === '【任务】'), '后续段切分不受影响（标题只取【…】部分）')
    // 反例：白名单外的【…】仍是正文，不产生新段
    const pseudo = sectionsMod.splitPromptSections('【提示词版本】x@default\n正文里出现【本鱼状态】伪标题')
    assertEq(pseudo.length, 1, '白名单外标题不应切段')
    return '版本标签真实切段成功，伪标题不干扰 ✓'
  })

  // ── P15 buildPromptSnapshot 全文金标：锁定段顺序/空行/版本标签/平台规则区块（不只片段 includes）──
  await r.check('P15', 'buildPromptSnapshot 两路全文逐字正确：post 与 shooting_script 的拼装结构', async () => {
    // 最小可用 pack（只填 buildPromptSnapshot/renderContextPackText/renderPackRuleSection 真正读到的字段）
    // 注意：金标里的「【商家资料库】…超上下文预算，已裁剪 0/0 条…」一行与 retrieval/budget 的 mode 强耦合，
    // 这里显式锁 mode:'like'；若改成 chunks/full，资料库行文案会变，必须同步改下面的金标。
    function makeSnapshotPack(overrides = {}) {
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
        platformRule: '【平台规则】小红书图文笔记规则占位',
        task: 'content-draft',
        budget: { mode: 'like', knowledgeTotal: 0, knowledgeIncluded: 0, percent: 0 },
        dropped: [],
        retrieval: { mode: 'like', query: null },
        builtAt: 1,
        ...overrides
      }
    }

    // 1) post 路（contentType 默认/显式 post）：头部三行 + 空行 + pack 文本 + 空行 + 平台规则区块
    const postPack = makeSnapshotPack()
    const postSnapshot = contentMod.buildPromptSnapshot(postPack, 'xiaohongshu', '秋款上新', { contentType: 'post' })
    const goldenPost = [
      '【提示词版本】content.security@default；platform.xiaohongshu@default',
      '【任务】content-draft（平台=xiaohongshu）',
      '【选题】秋款上新',
      '',
      '【商家资料】',
      '（商家资料尚未填写）',
      '',
      '【本次语境】',
      '发布平台：xiaohongshu',
      '本次任务：content-draft',
      '',
      '【商家资料库】（0/0 条，超上下文预算，已裁剪 0/0 条（优先保留与本次任务关键词命中的资料））',
      '（商家资料库为空，请先导入资料）',
      '',
      '【发布平台规则：小红书（xiaohongshu）】',
      '【平台规则】小红书图文笔记规则占位'
    ].join('\n')
    assertEq(postSnapshot, goldenPost, 'post 快照必须与全文金标逐字一致（段顺序/空行/版本标签/规则区块）')

    // 2) shooting_script 路：标签含 shooting.security+shooting.contract+平台；头部多业务线与契约文本；无角度假归因
    const scriptPack = makeSnapshotPack({ platform: 'douyin', platformRule: '【平台规则】抖音口播规则占位' })
    const scriptSnapshot = contentMod.buildPromptSnapshot(scriptPack, 'douyin', '门店引流', {
      contentType: 'shooting_script',
      businessLine: null
    })
    const goldenScript = [
      '【提示词版本】shooting.security@default；shooting.contract@default；platform.douyin@default',
      '【任务】shooting-script（分镜脚本，单路 JSON）（平台=douyin）',
      '【选题】门店引流',
      '业务线：通用（商家资料未填行业）——按商家资料本身处理，不套任何行业模板。',
      '',
      scriptMod.shootingScriptContractText(),
      '',
      '【商家资料】',
      '（商家资料尚未填写）',
      '',
      '【本次语境】',
      '发布平台：douyin',
      '本次任务：content-draft',
      '',
      '【商家资料库】（0/0 条，超上下文预算，已裁剪 0/0 条（优先保留与本次任务关键词命中的资料））',
      '（商家资料库为空，请先导入资料）',
      '',
      '【发布平台规则：抖音（douyin）】',
      '【平台规则】抖音口播规则占位'
    ].join('\n')
    assertEq(scriptSnapshot, goldenScript, 'shooting_script 快照必须与全文金标逐字一致（含业务线+契约+三标签）')
    // 假归因护栏（独立于全文金标的意图断言，与 P9 同主题呼应）：分镜快照不得把某一路角度标进来。
    // 平台规则区块的存在已被上面的全文金标逐字覆盖，不再重复断言。
    assert(!scriptSnapshot.includes('content.angle.'), '分镜快照不得标内容角度（角度各属一路，防假归因）')
    return 'post / shooting_script 两路快照全文结构逐字正确 ✓'
  })

  // ── P16 场景（口吻）二期：新 PromptId 在册 / 场景 helper / 中性平台规则 / 常量归一 ──
  await r.check('P16', '场景二期：14 个新提示词在册 + 场景 helper + 中性平台规则 + shared/scenes 常量与零回退', async () => {
    // 1) 14 个新 id 全部在册（3 场景护栏 + 9 场景角度 + 2 中性平台规则）
    const sceneGuardrailIds = ['scene.share.security', 'scene.announcement.security', 'scene.knowledge.security']
    const sceneAngleIds = [
      'scene.share.angle.experience',
      'scene.share.angle.list',
      'scene.share.angle.opinion',
      'scene.announcement.angle.notice',
      'scene.announcement.angle.highlight',
      'scene.announcement.angle.guide',
      'scene.knowledge.angle.explain',
      'scene.knowledge.angle.list',
      'scene.knowledge.angle.qa'
    ]
    const neutralPlatformIds = ['platform.xiaohongshu.neutral', 'platform.douyin.neutral']
    const newIds = [...sceneGuardrailIds, ...sceneAngleIds, ...neutralPlatformIds]
    assertEq(newIds.length, 14, '契约要求新增 14 个提示词（3 护栏 + 9 角度 + 2 中性平台规则）')
    for (const id of newIds) {
      assert(reg.PROMPT_IDS.includes(id), `新提示词应在 PROMPT_IDS 里：${id}`)
      assert(reg.PROMPT_SPECS[id], `新提示词应有 spec：${id}`)
    }

    // 2) 场景护栏：可整段改写、2000 字上限、红线片段与契约逐字一致、默认正文含「不自动发布」
    const guardrails = {
      'scene.share.security': ['只能引用用户提供的素材', '不编造', '只输出文案成品本身'],
      'scene.announcement.security': ['只能引用用户提供的活动信息', '不编造', '只输出文案成品本身'],
      'scene.knowledge.security': ['只能引用用户提供的素材或公认常识', '不编造', '只输出文案成品本身']
    }
    for (const [id, fragments] of Object.entries(guardrails)) {
      const spec = reg.PROMPT_SPECS[id]
      assertEq(spec.edit, 'full', `${id} 可整段改写（红线靠保存校验兜底）`)
      assertEq(spec.maxChars, 2_000, `${id} 上限 2000 字`)
      assertEq(spec.requiredFragments.join('|'), fragments.join('|'), `${id} 红线片段必须与契约逐字一致`)
      const body = reg.resolvePrompt(id).text
      for (const fragment of fragments) {
        assert(body.includes(fragment), `${id} 默认正文必须含红线片段：${fragment}`)
      }
      assert(body.includes('不自动发布'), `${id} 正文要写死不自动发布`)
      // 保存校验方向：删掉任一条红线必须被拒（与既有护栏同一条机械保障）
      assertEq(reg.validateOverride(id, 'full', '随便写，想怎么编就怎么编。').ok, false, `${id} 缺红线应被保存校验拒绝`)
    }
    // 分享/知识场景写死「不写营销促销话术」（契约红线）；分享还必须只引用用户素材
    assert(reg.resolvePrompt('scene.share.security').text.includes('不写营销促销话术'), '分享护栏要写死不写促销话术')
    assert(
      reg.resolvePrompt('scene.knowledge.security').text.includes('不写营销促销话术'),
      '科普护栏要写死不写促销话术'
    )

    // 3) 场景角度：9 条、400 字上限、可整段改写；SCENE_ANGLES 的短键/promptId 与注册表一一对应
    const expectedAngles = {
      share: [
        ['experience', 'scene.share.angle.experience'],
        ['list', 'scene.share.angle.list'],
        ['opinion', 'scene.share.angle.opinion']
      ],
      announcement: [
        ['notice', 'scene.announcement.angle.notice'],
        ['highlight', 'scene.announcement.angle.highlight'],
        ['guide', 'scene.announcement.angle.guide']
      ],
      knowledge: [
        ['explain', 'scene.knowledge.angle.explain'],
        ['list', 'scene.knowledge.angle.list'],
        ['qa', 'scene.knowledge.angle.qa']
      ]
    }
    for (const [scene, pairs] of Object.entries(expectedAngles)) {
      const defs = scenesMod.SCENE_ANGLES[scene]
      assertEq(defs.length, 3, `${scene} 场景应有 3 个角度`)
      pairs.forEach(([key, promptId], index) => {
        assertEq(defs[index].key, key, `${scene} 第 ${index + 1} 个角度短键应为 ${key}`)
        assertEq(defs[index].promptId, promptId, `${scene}/${key} 的 promptId 应为 ${promptId}`)
        const spec = reg.PROMPT_SPECS[promptId]
        assertEq(spec.edit, 'full', `${promptId} 可整段改写`)
        assertEq(spec.maxChars, 400, `${promptId} 上限 400 字`)
        assertEq(reg.resolveSceneAngle(scene, key), spec.defaultBody(), `${promptId} 走注册表默认值`)
      })
    }
    // 场景角度 helper 吃覆盖 + 未知短键拒绝（不静默回落某一路，否则快照角度归因会错位）
    const sceneAngleOverride = {
      'scene.share.angle.list': {
        active: 1,
        revisions: [{ v: 1, mode: 'full', body: '风格：改成极简清单体。', at: 1, origin: 'user' }]
      }
    }
    assertEq(reg.resolveSceneAngle('share', 'list', sceneAngleOverride), '风格：改成极简清单体。', '场景角度 helper 应吃覆盖')
    let unknownAngleCode = null
    try {
      reg.resolveSceneAngle('share', 'no-such-angle')
    } catch (e) {
      unknownAngleCode = e?.code
    }
    assertEq(unknownAngleCode, 'VALIDATION_ERROR', '未知场景角度应抛 VALIDATION_ERROR')

    // 4) 中性平台规则：结构沿用（合规红线/发布方式两段必须保留），口吻中性、不引用商家资料
    for (const id of neutralPlatformIds) {
      const spec = reg.PROMPT_SPECS[id]
      assertEq(spec.edit, 'append', `${id} 只允许追加补充`)
      assertEq(spec.maxChars, 10_000, `${id} 上限 10000 字`)
      assertEq(spec.requiredFragments.join('|'), '合规红线|发布方式', `${id} 必须保留合规红线/发布方式两段`)
      const body = reg.resolvePrompt(id).text
      assert(body.includes('合规红线') && body.includes('发布方式'), `${id} 正文要有两段标题`)
      assert(body.includes('话题标签'), `${id} 保留话题标签口径`)
      assert(/不写[^。]*促销|不写报价，不喊优惠/.test(body), `${id} 要写死不写促销/推销`)
    }
    const neutralXhs = reg.resolvePlatformRule('xiaohongshu', null, 'share')
    assert(neutralXhs.includes('图文笔记'), '中性小红书规则：保留图文笔记形态')
    assert(!neutralXhs.includes('只写商家资料里出现过'), '中性小红书写规则不得沿用营销「只写商家资料」口径')
    const neutralDy = reg.resolvePlatformRule('douyin', null, 'knowledge')
    assert(neutralDy.includes('口播脚本') && neutralDy.includes('不做视频'), '中性抖音规则：口播脚本 + 不做视频')
    assertEq(
      reg.resolvePlatformRule('douyin', null, 'share'),
      reg.resolvePrompt('platform.douyin.neutral').text,
      '场景 helper 应选中性抖音规则'
    )

    // 5) 零回退：不传 scene（或传 marketing）时，平台规则/护栏/角度与旧 helper 逐字一致
    for (const platform of ['xiaohongshu', 'douyin']) {
      assertEq(
        reg.resolvePlatformRule(platform),
        reg.resolvePrompt(`platform.${platform}`).text,
        `${platform} 不传 scene 应逐字等于旧营销规则`
      )
      assertEq(
        reg.resolvePlatformRule(platform, null, 'marketing'),
        reg.resolvePlatformRule(platform),
        `${platform} marketing 场景应逐字等于旧营销规则`
      )
    }
    assertEq(reg.resolveSceneGuardrails(), reg.resolveGuardrails('content'), '不传场景的护栏 = 旧 content 护栏')
    assertEq(reg.resolveSceneGuardrails('marketing'), reg.resolveGuardrails('content'), 'marketing 护栏 = 旧 content 护栏')
    assertEq(reg.resolveSceneAngle('marketing', 'story'), reg.resolveContentAngle('story'), 'marketing 角度 = 旧三角度')
    assertEq(reg.resolveSceneAngle(undefined, 'direct'), reg.resolveContentAngle('direct'), 'undefined 场景 = 营销三角度')

    // 6) shared/scenes 常量与归一边界（空值 → 默认营销；非法 → null；类型守卫）
    assertEq(scenesMod.CONTENT_SCENES.join(','), 'marketing,share,announcement,knowledge', '场景顺序即 UI 顺序')
    assertEq(scenesMod.DEFAULT_CONTENT_SCENE, 'marketing', '默认场景必须是营销推广')
    assertEq(scenesMod.CONTENT_SCENE_LABELS.marketing, '营销推广', '营销标签')
    assertEq(scenesMod.CONTENT_SCENE_LABELS.share, '个人分享', '分享标签')
    assertEq(scenesMod.CONTENT_SCENE_LABELS.announcement, '活动公告', '公告标签')
    assertEq(scenesMod.CONTENT_SCENE_LABELS.knowledge, '知识科普', '科普标签')
    for (const scene of scenesMod.CONTENT_SCENES) {
      assert(typeof scenesMod.CONTENT_SCENE_HINTS[scene] === 'string' && scenesMod.CONTENT_SCENE_HINTS[scene].length > 0, `${scene} 应有 UI 一句话说明`)
    }
    for (const value of [undefined, null, '', '   ']) {
      assertEq(scenesMod.normalizeContentScene(value), 'marketing', `空值（${JSON.stringify(value)}）应回落营销场景`)
    }
    assertEq(scenesMod.normalizeContentScene(' share '), 'share', '合法值 trim 后原样返回')
    for (const value of ['bogus', 'Share', 1, {}, []]) {
      assertEq(scenesMod.normalizeContentScene(value), null, `非法值（${JSON.stringify(value)}）应返回 null，不静默当营销`)
    }
    assertEq(scenesMod.isContentScene('knowledge'), true, 'isContentScene 接受合法场景')
    assertEq(scenesMod.isContentScene('bogus'), false, 'isContentScene 拒绝非法值')
    return '14 个新提示词在册；场景 helper / 中性规则 / 常量归一 / 零回退 全绿 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('SETUP', '脚本前置（源码打包与 import）', () => {
    throw e
  })
}

const result = r.toJSON({ bundles: [regPath, overridesPath] })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-prompt-registry.json'), result)
console.log('结果已写入 test/accept-result-prompt-registry.json')
process.exit(ok ? 0 : 1)
