// test/image-assistant.accept.mjs —— P1：参考图学风格 + AI 方案建议 + 本地风格库（纯函数/假网关）
//
// 为什么单独一套：这两条链路都调模型，但**不能**在验收里调真模型；用假 gateway 打真源码锁：
//   ① 学风格：消息含多模态图片、解析围栏 JSON、字段校验、失败显式报错（不造空风格）
//   ② 方案建议：风格/用途白名单校验、张数对齐、坏 JSON 回落空数组（UI 回落本地 3 套）
//   ③ 风格库：KV 读写、同 id 覆盖、坏数据跳过、上限、删除
// 零 npm 依赖：node: 内置 + test/_lib.mjs。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const assistantPath = bundleEntry('plugins/marketing/domain/imageAssistant.ts', 'marketing-image-assistant.mjs')
const assistant = await import(pathToFileURL(assistantPath).href)
const stylesPath = bundleEntry('plugins/marketing/domain/imageStyles.ts', 'marketing-image-styles.mjs')
const stylesMod = await import(pathToFileURL(stylesPath).href)

const r = new Recorder('image-assistant（参考图学风格 / AI 方案 / 本地风格库）')

function okResult(text) {
  return { text, chunks: 1, usage: null, model: 'fake', aborted: false, ms: 1 }
}

function fakeGateway(handler) {
  const calls = []
  return {
    calls,
    async chat(input) {
      calls.push(input)
      return handler(input)
    }
  }
}

function memKv() {
  const data = new Map()
  return {
    data,
    async get(key) {
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      if (value === null) data.delete(key)
      else data.set(key, value)
    }
  }
}

const image = (n) => `data:image/png;base64,${Buffer.from(`img-${n}`).toString('base64')}`

try {
  await r.check('Q1', '学风格：多模态消息（图只走 data URI）、围栏 JSON 可解析、id 合法', async () => {
    const gateway = fakeGateway(() =>
      okResult(
        '这是分析：\n```json\n' +
          JSON.stringify({
            name: '奶油手账风',
            tagline: '奶油纸张 + 手写标题，温暖治愈',
            prompt: '奶油色纸张质感，细方格线，手写中文标题，暖橙点缀，胶带与印章装饰，自然窗光，真实纸张纹理，画面干净',
            palette: '奶油白 + 暖橙',
            fonts: '手写体',
            composition: '主体居左下，右上留标题区',
            decoration: '胶带、印章、手绘小图标',
            mood: '温暖治愈'
          }) +
          '\n```'
      )
    )
    const style = await assistant.learnImageStyle({ gateway, logger: () => {} }, { projectId: 'p1', images: [image(1), image(2)] })
    assertEq(style.name, '奶油手账风')
    assertEq(style.source, 'reference')
    assert(/^custom-[a-z0-9-]+$/.test(style.id), `id 形状不对：${style.id}`)
    assertEq(gateway.calls.length, 1, '只调一次模型')
    const messages = gateway.calls[0].messages
    const user = messages.find((m) => m.role === 'user')
    assert(Array.isArray(user.content), '学风格消息必须是多模态分片')
    const images = user.content.filter((part) => part.type === 'image_url')
    assertEq(images.length, 2, '两张参考图都要进消息')
    assert(images.every((part) => part.image_url.url.startsWith('data:image/')), '图片只走 data URI')
    assert(/^image-style-learn-/.test(gateway.calls[0].conversationKey), '独立会话键（不污染聊天/sticky 记忆）')
    // 唯一性：同一毫秒连续两次调用也不能共用会话（用 randomUUID，不能只靠时间戳）
    await assistant.learnImageStyle({ gateway }, { projectId: 'p1', images: [image(1)] })
    assert(
      gateway.calls[0].conversationKey !== gateway.calls[1].conversationKey,
      '两次学风格必须使用不同会话键'
    )
    return '多模态学风格消息正确'
  })

  await r.check('Q2', '学风格：坏 JSON/缺字段/prompt 太短/图片非法/无网关 全部显式报错', async () => {
    const good = {
      name: '风格',
      tagline: '说明',
      prompt: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
    }
    const cases = [
      { raw: '没有 JSON', code: 'FILE_PARSE_ERROR', label: '无 JSON' },
      { raw: JSON.stringify({ ...good, name: '' }), code: 'FILE_PARSE_ERROR', label: '缺 name' },
      { raw: JSON.stringify({ ...good, tagline: '' }), code: 'FILE_PARSE_ERROR', label: '缺 tagline' },
      { raw: JSON.stringify({ ...good, prompt: '太短' }), code: 'FILE_PARSE_ERROR', label: 'prompt 太短' }
    ]
    for (const item of cases) {
      let code = null
      try {
        assistant.parseLearnedStyle(item.raw)
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, item.code, `${item.label} 应报 ${item.code}`)
    }
    // 图片非法 / 空 / 超过 5 张
    const gateway = fakeGateway(() => okResult('{}'))
    for (const images of [[], ['not-image'], [image(1), image(2), image(3), image(4), image(5), image(6)]]) {
      let code = null
      try {
        await assistant.learnImageStyle({ gateway }, { projectId: 'p1', images })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `非法图片列表应拒绝（${images.length} 张）`)
    }
    // 无网关：SETUP_REQUIRED
    let setupCode = null
    try {
      await assistant.learnImageStyle({ gateway: null }, { projectId: 'p1', images: [image(1)] })
    } catch (e) {
      setupCode = e?.code ?? null
    }
    assertEq(setupCode, 'SETUP_REQUIRED', '网关未就绪回 SETUP_REQUIRED')
    return '学风格错误路径完整'
  })

  await r.check('Q3', '方案建议：白名单校验/张数对齐/坏 JSON 回落空数组；消息含风格与用途 id', async () => {
    const styles = [
      { id: 'lifestyle-real', name: '生活实拍', tagline: '真实' },
      { id: 'hand-note', name: '手绘笔记', tagline: '纸张' }
    ]
    const roles = [
      { id: 'cover', name: '封面', hint: '点击' },
      { id: 'content', name: '内容页', hint: '要点' },
      { id: 'detail', name: '细节', hint: '特写' }
    ]
    const modelJson = JSON.stringify([
      {
        styleId: 'hand-note',
        reason: '干货适合手绘',
        pages: [
          { role: 'cover', title: '封面标题', points: ['副标题'], visual: '纸张桌面' },
          { role: 'content', title: '三个要点', points: ['A', 'B', 'C'], visual: '三张卡片' },
          { role: 'detail', title: '', points: [], visual: '产品特写' }
        ]
      },
      { styleId: 'not-exist', reason: '未知风格', pages: [{ role: 'bad-role', title: '兜底', points: [], visual: '兜底画面' }] }
    ])
    const gateway = fakeGateway(() => okResult(modelJson))
    const proposals = await assistant.suggestImagePlans(
      { gateway },
      { projectId: 'p1', topic: '封面', title: '标题', content: '正文', count: 3, styles, roles }
    )
    assertEq(proposals.length, 2, '两套方案都要解析出来')
    assertEq(proposals[0].styleId, 'hand-note', '合法风格保留')
    assertEq(proposals[0].pages.length, 3, '页数与 count 对齐')
    assertEq(proposals[0].pages[1].role, 'content', '合法用途保留')
    assertEq(proposals[1].styleId, 'lifestyle-real', '未知风格回落第一个')
    assertEq(proposals[1].pages[0].role, 'cover', '未知用途回落 cover')
    assertEq(proposals[1].pages.length, 3, '不足的页要补齐')
    const promptText = gateway.calls[0].messages.find((m) => m.role === 'user').content
    assert(promptText.includes('lifestyle-real') && promptText.includes('hand-note'), '消息里要带可用风格 id')
    assert(promptText.includes('cover') && promptText.includes('detail'), '消息里要带可用用途 id')

    // 坏 JSON / 空数组 → []（UI 回落本地 3 套）
    assertDeepEq(assistant.parsePlanSuggestions('不是 JSON', { count: 3, styles, roles }), [])
    const emptyGateway = fakeGateway(() => okResult('[]'))
    assertDeepEq(
      await assistant.suggestImagePlans({ gateway: emptyGateway }, { projectId: 'p1', count: 2, styles, roles }),
      [],
      '模型给空数组时返回空（不伪造方案）'
    )
    // 缺 style 列表：VALIDATION_ERROR
    let code = null
    try {
      await assistant.suggestImagePlans({ gateway }, { projectId: 'p1', count: 2, styles: [], roles })
    } catch (e) {
      code = e?.code ?? null
    }
    assertEq(code, 'VALIDATION_ERROR', '缺可用风格要拒绝')
    return '方案解析/校验正确'
  })

  await r.check('Q5', '账号级风格锁定：按 project 读/写/清、非法 id 拒绝、锁定数据损坏时写路径 fail-closed', async () => {
    const kv = memKv()
    const store = stylesMod.createImageStylesStore({ kv })
    assertEq(await store.getProjectStyle('p1'), null, '初始未锁')
    assertEq(await store.setProjectStyle('p1', 'lifestyle-real'), 'lifestyle-real', '可锁定内置风格')
    assertEq(await store.getProjectStyle('p1'), 'lifestyle-real', '读取锁定')
    assertEq(await store.setProjectStyle('p2', 'custom-cream-abc'), 'custom-cream-abc', '可锁定学到的风格')
    assertEq(await store.setProjectStyle('p1', null), null, '可取消锁定')
    assertEq(await store.getProjectStyle('p1'), null, '取消后为未锁')
    assertEq(await store.getProjectStyle('p2'), 'custom-cream-abc', '别的 project 不受影响')
    for (const [pid, sid] of [
      ['../p', 'lifestyle-real'],
      ['.', 'lifestyle-real'],
      ['..', 'lifestyle-real'],
      ['p1', '../x'],
      ['p1', 'UPPER'],
      ['p1', 'a b']
    ]) {
      let code = null
      try {
        await store.setProjectStyle(pid, sid)
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `非法锁定入参必须拒绝：${pid} / ${sid}`)
    }
    // 上限裁剪按「最近写入」：更新过的 p0 不能被后来的 p100 挤掉
    for (let i = 0; i < stylesMod.IMAGE_STYLE_LOCK_MAX; i += 1) {
      await store.setProjectStyle(`p${i}`, 'lifestyle-real')
    }
    await store.setProjectStyle('p0', 'dark-gold')
    await store.setProjectStyle(`p${stylesMod.IMAGE_STYLE_LOCK_MAX}`, 'hand-note')
    assertEq(await store.getProjectStyle('p0'), 'dark-gold', '最近更新的锁定不能被裁掉')
    // 锁定数据损坏：get 按未锁，set 拒绝；但「清除锁定」必须留恢复路径
    const corruptKv = memKv()
    await corruptKv.set(stylesMod.IMAGE_STYLE_LOCK_KEY, '{bad')
    const corruptStore = stylesMod.createImageStylesStore({ kv: corruptKv })
    assertEq(await corruptStore.getProjectStyle('p1'), null, '损坏锁定数据 get 按未锁')
    let corruptCode = null
    try {
      await corruptStore.setProjectStyle('p1', 'lifestyle-real')
    } catch (e) {
      corruptCode = e?.code ?? null
    }
    assertEq(corruptCode, 'FILE_PARSE_ERROR', '损坏锁定数据写路径拒绝')
    assertEq(await corruptStore.setProjectStyle('p1', null), null, '损坏时允许「清除锁定」恢复')
    assertEq(await corruptKv.get(stylesMod.IMAGE_STYLE_LOCK_KEY), '{}', '清除后写回空映射')
    return '账号风格锁定正确'
  })

  await r.check('Q6', '生成后质检：多模态消息、分数 clamp、issues 裁剪、坏 JSON 返回空、无网关拒绝', async () => {
    const gateway = fakeGateway(() =>
      okResult(
        JSON.stringify([
          { index: 0, score: 120, textAccuracy: -5, composition: 80, appeal: 95, issues: ['标题字略小', 'x'.repeat(50)] }
        ])
      )
    )
    const items = await assistant.evaluateImages(
      { gateway },
      { projectId: 'p1', images: [image(1), image(2)], brief: '封面标题「没人点」' }
    )
    assertEq(items.length, 1, '解析出 1 条评分')
    assertEq(items[0].score, 100, '分数上限 clamp 到 100')
    assertEq(items[0].textAccuracy, 0, '分数下限 clamp 到 0')
    assertEq(items[0].issues.length, 2, '两条非空 issue 都保留（最多 3 条）')
    assertEq(Array.from(items[0].issues[1]).length, 30, 'issues 单条裁剪到 30 字')
    const messages = gateway.calls[0].messages
    const user = messages.find((m) => m.role === 'user')
    assertEq(user.content.filter((part) => part.type === 'image_url').length, 2, '两张图都进多模态消息')
    assert(
      user.content.some((part) => part.type === 'text' && part.text.includes('没人点')),
      '质检消息要带本次文案摘要'
    )
    assert(/^image-quality-/.test(gateway.calls[0].conversationKey), '质检用独立会话键')
    // 非对象/缺 score：跳过，不能显示成 0 分
    assertDeepEq(assistant.parseImageQuality('[1,null,{"score":90},{"score":"abc"}]', 4).map((i) => i.score), [90], '坏条目跳过（只留合法 90 分）')
    assertDeepEq(assistant.parseImageQuality('[{"score":null},{"score":""},{"score":false}]', 3), [], 'null/空串/false 都跳过')
    // 坏 JSON / 空对象 → []，不阻塞出图
    const badGateway = fakeGateway(() => okResult('没有 JSON'))
    assertDeepEq(
      await assistant.evaluateImages({ gateway: badGateway }, { projectId: 'p1', images: [image(1)] }),
      [],
      '坏 JSON 返回空数组'
    )
    let setupCode = null
    try {
      await assistant.evaluateImages({ gateway: null }, { projectId: 'p1', images: [image(1)] })
    } catch (e) {
      setupCode = e?.code ?? null
    }
    assertEq(setupCode, 'SETUP_REQUIRED', '无网关回 SETUP_REQUIRED')
    return '质检解析/降级正确'
  })

  await r.check('Q4', '本地风格库：KV 读写/同 id 覆盖/坏数据跳过/删除/非法 id 拒绝', async () => {
    const kv = memKv()
    const store = stylesMod.createImageStylesStore({ kv })
    const base = {
      id: 'custom-cream-abc',
      name: '奶油手账',
      tagline: '奶油纸张 + 手写',
      prompt: '奶油色纸张质感，细方格线，手写中文标题，暖橙点缀，胶带与印章装饰，自然窗光，真实纸张纹理，画面干净',
      bestFor: ['cover', 'content'],
      source: 'reference',
      palette: '奶油白',
      fonts: '手写体',
      composition: '左下方主体',
      decoration: '胶带',
      mood: '温暖',
      createdAt: 1
    }
    assertEq((await store.list()).length, 0, '初始为空')
    assertEq((await store.save(base)).length, 1, '保存成功')
    assertEq((await store.save({ ...base, name: '奶油手账2', createdAt: 2 }))[0].name, '奶油手账2', '同 id 覆盖而不是重复')
    assertEq((await store.list()).length, 1, '仍只有一条')
    // 坏数据跳过：手工写坏数组
    await kv.set(stylesMod.IMAGE_STYLES_KEY, JSON.stringify([base, { id: 'bad' }]))
    assertEq((await store.list()).length, 1, '单条坏数据跳过，不影响好数据')
    // 非法 id / prompt 太短拒绝
    for (const bad of [{ ...base, id: 'xxx' }, { ...base, prompt: '短' }]) {
      let code = null
      try {
        await store.save(bad)
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', '非法风格应拒绝')
    }
    // 删除
    await kv.set(stylesMod.IMAGE_STYLES_KEY, JSON.stringify([base]))
    assertEq((await store.remove(base.id)).length, 0, '删除后为空')
    // 上限：最多 30 条
    for (let i = 0; i < stylesMod.IMAGE_STYLES_MAX + 5; i += 1) {
      await store.save({ ...base, id: `custom-s${i}`, name: `风格${i}` })
    }
    assertEq((await store.list()).length, stylesMod.IMAGE_STYLES_MAX, '按上限截断')
    // 读失败必须 fail-closed：save/remove 不得用空列表覆盖用户风格库（复核新问题）
    const failKv = memKv()
    await failKv.set(stylesMod.IMAGE_STYLES_KEY, JSON.stringify([base]))
    const originalGet = failKv.get
    failKv.get = async () => {
      throw new Error('kv read failed')
    }
    const failStore = stylesMod.createImageStylesStore({ kv: failKv })
    let saveCode = null
    try {
      await failStore.save({ ...base, id: 'custom-new', createdAt: 3 })
    } catch (e) {
      saveCode = e?.code ?? null
    }
    assertEq(saveCode, 'PLUGIN_OPERATION_FAILED', '读 KV 失败时 save 必须拒绝（不能覆盖库）')
    let removeCode = null
    try {
      await failStore.remove(base.id)
    } catch (e) {
      removeCode = e?.code ?? null
    }
    assertEq(removeCode, 'PLUGIN_OPERATION_FAILED', '读 KV 失败时 remove 必须拒绝（不能清空库）')
    failKv.get = originalGet
    assertEq((await failStore.list()).length, 1, '读失败后原有风格仍在')
    // 数据损坏/非数组：写路径同样 fail-closed，list() 才 fail-open
    for (const badRaw of ['{not json', '{"a":1}']) {
      const corruptKv = memKv()
      await corruptKv.set(stylesMod.IMAGE_STYLES_KEY, badRaw)
      const corruptStore = stylesMod.createImageStylesStore({ kv: corruptKv })
      assertEq((await corruptStore.list()).length, 0, `list 对损坏数据 fail-open（${badRaw}）`)
      let corruptCode = null
      try {
        await corruptStore.save({ ...base, id: 'custom-corrupt', createdAt: 4 })
      } catch (e) {
        corruptCode = e?.code ?? null
      }
      assertEq(corruptCode, 'FILE_PARSE_ERROR', `损坏数据时 save 必须拒绝（${badRaw}）`)
      assertEq(await corruptKv.get(stylesMod.IMAGE_STYLES_KEY), badRaw, '拒绝后不得覆盖原值')
    }
    return '风格库读写/覆盖/上限正确'
  })

  await r.check('Q7', '中性措辞：三条 system prompt 不再预设「商家/小红书」，JSON 契约字段仍完整', async () => {
    const styles = [{ id: 'lifestyle-real', name: '生活实拍', tagline: '真实' }]
    const roles = [
      { id: 'cover', name: '封面', hint: '点击' },
      { id: 'content', name: '内容页', hint: '要点' }
    ]
    const messageSets = [
      assistant.buildStyleLearnMessages([image(1)]),
      assistant.buildPlanSuggestMessages({
        projectId: 'p1',
        topic: '知识大赏',
        title: '一年一度',
        content: '正文',
        count: 2,
        styles,
        roles
      }),
      assistant.buildQualityMessages([image(1)], '封面标题')
    ]
    const systemTexts = messageSets.map((messages) => {
      const system = messages.find((message) => message.role === 'system')
      return String(system?.content ?? '')
    })
    for (const [index, text] of systemTexts.entries()) {
      assert(text.length > 30, `第 ${index + 1} 条 system prompt 不能为空`)
      assert(!text.includes('商家'), `第 ${index + 1} 条 system prompt 不得再有商家口吻`)
      assert(!text.includes('小红书'), `第 ${index + 1} 条 system prompt 不得预设小红书平台`)
    }
    // 只改措辞，不改 JSON 契约：字段名必须仍在（解析逻辑零改动）
    for (const field of ['"name"', '"tagline"', '"prompt"', '"palette"', '"fonts"', '"composition"', '"decoration"', '"mood"']) {
      assert(systemTexts[0].includes(field), `学风格 JSON 契约字段仍要保留 ${field}`)
    }
    for (const field of ['"styleId"', '"reason"', '"pages"', '"role"', '"title"', '"points"', '"visual"']) {
      assert(systemTexts[1].includes(field), `出方案 JSON 契约字段仍要保留 ${field}`)
    }
    for (const field of ['"index"', '"score"', '"textAccuracy"', '"composition"', '"appeal"', '"issues"']) {
      assert(systemTexts[2].includes(field), `质检 JSON 契约字段仍要保留 ${field}`)
    }
    // 解析链路不受措辞影响：同样的模型输出仍能通过原有校验
    const parsed = assistant.parseLearnedStyle(
      JSON.stringify({
        name: '中性风格',
        tagline: '说明',
        prompt: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
      })
    )
    assertEq(parsed.name, '中性风格', '中性 prompt 不影响原有解析')
    return 'system prompt 中性且 JSON 契约完整'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-image-assistant.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
