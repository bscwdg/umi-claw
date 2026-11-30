// test/prompt-optimize.accept.mjs —— 提示词管理二期 2b：AI 优化按钮纯逻辑验收
//
// 2b 的 AI 优化只「产出草稿、绝不自动落库」：用户点按钮 → 主进程调网关 → 纯模块解析/复验 →
// 返回草稿进编辑框 → 用户自己决定是否保存（保存时才走 2a 的校验 + origin='ai'）。
// 本套件打真源码断言 domain/promptOptimizer.ts 的全部可测规则，不接真实网关（网关用假实现注入）。
//
// 锁住的承诺：
//   O1 消息组装：system 明确「只输出优化后正文、用固定标记包裹、不解释」；user 带原正文与红线清单；
//      append 规格要告知「这是补充段、默认段不可动」，full 规格告知可整段改写但必须保留红线。
//   O2 输出解析：从 <optimized_prompt> 标记里取正文；标记缺失/正文空白 → 抛可识别错误（不返回脏草稿）；
//      容错处理标记外的解释文字（只取标记内）。
//   O3 长度护栏：优化结果不得超过原正文长度的 1.2 倍（向上取整），超过 → 拒绝采用并报错。
//   O4 红线复验（硬红线）：full 模式优化结果必须仍含全部 requiredFragments，缺任意一条 → 拒绝采用；
//      append 模式按「默认段+优化补充段」整体复验（红线在默认段里，天然满足也要真的核对）。
//   O5 端到端（假网关）：optimizePrompt 调一次 gateway.chat、用独立 conversationKey 不串顾问历史、
//      成功返回 {text, model} 且不落库（不接收任何 store，从签名上保证）；网关抛错时抛 PLUGIN_OPERATION_FAILED。
//   O6 fail-open 边界：网关返回不可解析/超长/缺红线内容时 optimizePrompt 返回 {ok:false,error:{code}}，
//      由 IPC 翻译成宿主信封，绝不能把垃圾文本当成优化草稿静默塞给用户；locked 规格直接拒绝。
//
// 用法：node test/prompt-optimize.accept.mjs（npm run accept:prompt-optimize）

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, writeJson, __dirname } from './_lib.mjs'
import { join } from 'node:path'

const r = new Recorder('prompt-optimize（AI 优化：消息组装/输出解析/1.2× 长度/红线复验/不落库）')

const modPath = bundleEntry('plugins/marketing/domain/promptOptimizer.ts', 'prompt-optimize.mjs')
const mod = await import(pathToFileURL(modPath).href)

// 与主进程 specView 同形的夹具（8 字段，无生产不存在的字段）
const fullSpec = {
  id: 'content.security',
  task: 'content-draft',
  title: '内容护栏',
  description: '事实红线',
  edit: 'full',
  requiredFragments: ['只能引用', '不许编一个数字', '只输出文案成品本身'],
  maxChars: 4000,
  lockedReason: null
}
const appendSpec = {
  id: 'platform.xiaohongshu',
  task: 'platform-rule',
  title: '小红书平台规则',
  description: '发布方式',
  edit: 'append',
  requiredFragments: ['合规红线', '发布方式'],
  maxChars: 10000,
  lockedReason: null
}
const lockedSpec = {
  id: 'shooting.contract',
  task: 'shooting-script',
  title: '分镜契约',
  description: '固定结构',
  edit: 'none',
  requiredFragments: [],
  maxChars: 2000,
  lockedReason: 'JSON 契约锁定'
}

const originalBody = '你是撰稿人。只能引用资料，不许编一个数字。最后只输出文案成品本身。'

try {
  // ── O1 消息组装 ──
  await r.check('O1', '消息组装：system 约束输出格式、user 带原文+红线；append/full 语义区分', async () => {
    const fullMsg = mod.buildOptimizeMessages(fullSpec, originalBody)
    assert(Array.isArray(fullMsg.messages) && fullMsg.messages.length === 2, 'system+user 两条消息')
    assertEq(fullMsg.messages[0].role, 'system', '首条 system')
    assertEq(fullMsg.messages[1].role, 'user', '次条 user')
    assert(/<optimized_prompt>/.test(fullMsg.messages[0].content), 'system 要求固定标记包裹')
    assert(/不要解释|只输出|不得输出/.test(fullMsg.messages[0].content), 'system 禁止解释性文字')
    assert(fullMsg.messages[1].content.includes(originalBody), 'user 带原正文')
    for (const f of fullSpec.requiredFragments) {
      assert(fullMsg.messages[1].content.includes(f), `user 带红线片段：${f}`)
    }
    assert(/改写|重写/.test(fullMsg.messages[1].content), 'full 告知可整段改写')
    const appendMsg = mod.buildOptimizeMessages(appendSpec, '我的补充段', {
      defaultBody: '内置默认段含合规红线与发布方式。'
    })
    assert(/补充|追加|不要修改默认|默认段/.test(appendMsg.messages[1].content), 'append 告知只优化补充段、默认段不动')
    assert(appendMsg.messages[1].content.includes('我的补充段'), 'append user 带补充段原文')
    // 独立会话键，不污染顾问 sticky 历史
    assert(typeof fullMsg.conversationKey === 'string' && fullMsg.conversationKey.length > 0, '带独立 conversationKey')
    assert(/prompt-optimize/.test(fullMsg.conversationKey), '会话键标识为 prompt-optimize 用途')
    return '消息组装与 append/full 语义正确 ✓'
  })

  // ── O2 输出解析 ──
  await r.check('O2', '输出解析：取标记内正文、容错标记外文字；缺失/空白给可识别失败结果', async () => {
    const clean = mod.parseOptimizedOutput('好的，这是结果：\n<optimized_prompt>\n优化后的正文。\n</optimized_prompt>')
    assertEq(clean.ok, true, '合法标记解析成功')
    assertEq(clean.text.trim(), '优化后的正文。', '只取标记内、容忍标记外解释')
    const direct = mod.parseOptimizedOutput('<optimized_prompt>只有标记的正文</optimized_prompt>')
    assertEq(direct.ok, true, '纯标记直接取')
    assertEq(direct.text, '只有标记的正文', '纯标记正文正确')
    // 缺失标记
    const missing = mod.parseOptimizedOutput('我没法优化，给点别的吧')
    assertEq(missing.ok, false, '缺标记判失败')
    assertEq(missing.error.code, 'PLUGIN_OPERATION_FAILED', '解析失败用统一操作码')
    // 标记内空白
    const blank = mod.parseOptimizedOutput('<optimized_prompt>   \n  </optimized_prompt>')
    assertEq(blank.ok, false, '标记内空白判失败，不返回脏草稿')
    assertEq(blank.error.code, 'PLUGIN_OPERATION_FAILED', '空白失败码一致')
    // 嵌套标记：锁定 indexOf 首对语义——取第一个开标记到第一个闭标记之间（含内层标记字符串），
    // 不做递归解析；行为若未来改成「取最内层」会被这条断言抓住。
    const nested = mod.parseOptimizedOutput('<optimized_prompt>外层<optimized_prompt>内层</optimized_prompt>尾巴</optimized_prompt>')
    assertEq(nested.ok, true, '嵌套标记仍可解析（取首对）')
    assertEq(nested.text, '外层<optimized_prompt>内层', '嵌套取首个开/闭标记之间，不递归')
    // 多标记：取第一对，后续标记原样留在正文之外（不拼接、不取最后一对）
    const multi = mod.parseOptimizedOutput('<optimized_prompt>第一版</optimized_prompt> 一些解释 <optimized_prompt>第二版</optimized_prompt>')
    assertEq(multi.ok, true, '多标记可解析')
    assertEq(multi.text, '第一版', '多标记固定取第一对，防 indexOf 语义无声漂移')
    // 只有开标记、缺闭标记
    const openOnly = mod.parseOptimizedOutput('<optimized_prompt>没有闭标记的正文')
    assertEq(openOnly.ok, false, '缺闭标记判失败')
    return '输出解析严格、脏输入不泄漏，嵌套/多标记语义锁定 ✓'
  })

  // ── O3 长度护栏 1.2× ──
  await r.check('O3', '长度护栏：优化结果超原长 1.2×（向上取整）拒绝采用', async () => {
    const short = '短'
    const limit = mod.optimizeLengthLimit(short)
    assertEq(limit, Math.ceil(short.length * 1.2), '上限=原长×1.2 向上取整')
    assertEq(limit, 2, '1 字 ×1.2 向上取整=2')
    // 恰好等于上限允许
    const atLimit = 'x'.repeat(limit)
    assertEq(mod.checkOptimizedLength(short, atLimit).ok, true, '等于上限允许')
    // 超 1 拒绝
    const over = 'x'.repeat(limit + 1)
    const res = mod.checkOptimizedLength(short, over)
    assertEq(res.ok, false, '超上限拒绝')
    assertEq(res.error.code, 'PROMPT_OPTIMIZE_TOO_LONG', '超长专用错误码')
    assert(res.error.detail.current === over.length && res.error.detail.max === limit, '带当前/上限字数')
    // 真实长度场景：100 字原文上限 120
    const body100 = 'a'.repeat(100)
    assertEq(mod.optimizeLengthLimit(body100), 120, '100 字上限 120')
    return '1.2× 长度护栏正确 ✓'
  })

  // ── O4 红线复验 ──
  await r.check('O4', '红线复验：full 缺红线拒绝；append 按默认段+补充段整体核对', async () => {
    // full：含全部红线通过
    const goodFull = '优化版：只能引用资料，不许编一个数字，只输出文案成品本身。'
    const ok = mod.checkRequiredFragments(fullSpec, goodFull)
    assertEq(ok.ok, true, 'full 含全部红线通过')
    // full：缺一条拒绝并列出缺失项
    const badFull = '优化版：只能引用资料，只输出文案成品本身。'
    const bad = mod.checkRequiredFragments(fullSpec, badFull)
    assertEq(bad.ok, false, 'full 缺红线拒绝')
    assertEq(bad.error.code, 'PROMPT_REQUIRED_FRAGMENT_MISSING', '复用一期红线错误码')
    assert(Array.isArray(bad.error.detail.missing) && bad.error.detail.missing.includes('不许编一个数字'), '列出缺失红线')
    // append：补充段本身不含红线，但默认段含 → 整体通过
    const appendOk = mod.checkRequiredFragments(appendSpec, '我额外的补充要求', {
      mode: 'append',
      defaultBody: '内置默认段：合规红线与发布方式都在这里。'
    })
    assertEq(appendOk.ok, true, 'append 默认段含红线，补充段不带也通过')
    // append：默认段也缺（异常）→ 整体拒绝
    const appendBad = mod.checkRequiredFragments(appendSpec, '补充', { mode: 'append', defaultBody: '被破坏的默认段' })
    assertEq(appendBad.ok, false, 'append 默认段缺红线也要拦截')
    return '红线复验硬红线生效，append/full 口径与主进程一致 ✓'
  })

  // ── O5 端到端（假网关，不落库）──
  await r.check('O5', 'optimizePrompt：调一次网关、独立会话键、返回草稿不落库；网关故障抛统一码', async () => {
    const calls = []
    const fakeGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '<optimized_prompt>' + originalBody + '</optimized_prompt>', model: 'fake-model-1' }
      }
    }
    const out = await mod.optimizePrompt(fullSpec, originalBody, { gateway: fakeGateway })
    assertEq(out.ok, true, '成功结果 ok=true')
    assertEq(calls.length, 1, '只调一次网关')
    assert(/prompt-optimize/.test(calls[0].conversationKey), '用独立会话键')
    assertEq(calls[0].stream, false, '非流式调用')
    assertEq(out.draft.text, originalBody, '返回解析后的草稿正文')
    assertEq(out.draft.model, 'fake-model-1', '透传模型名')
    assert(!('store' in out) && !('store' in out.draft), '返回结构不含任何持久化句柄（设计上不落库）')
    // 网关抛错 → 包成 PLUGIN_OPERATION_FAILED（这是宿主合法码，IPC 可直接转信封）
    const boomGateway = { async chat() { throw new Error('gateway down') } }
    let threw = null
    try { await mod.optimizePrompt(fullSpec, originalBody, { gateway: boomGateway }) } catch (e) { threw = e }
    assert(threw, '网关故障要抛错（与规则拒绝区分）')
    assertEq(threw.code, 'PLUGIN_OPERATION_FAILED', '网关故障包装成统一错误码')
    return '端到端只产草稿不落库，故障与规则拒绝分流 ✓'
  })

  // ── O6 fail-open：不可解析/超长/缺红线/locked 一律拒绝采用（结构化 error，不抛、不塞草稿）──
  await r.check('O6', 'fail-open：脏内容/超长/缺红线返回 ok:false 带码；locked 直接拒绝', async () => {
    const dirty = { async chat() { return { text: '没有标记的一堆乱讲', model: 'm' } } }
    const r1 = await mod.optimizePrompt(fullSpec, originalBody, { gateway: dirty })
    assertEq(r1.ok, false, '不可解析 → 拒绝')
    assertEq(r1.error.code, 'PLUGIN_OPERATION_FAILED', '解析失败码')

    const tooLongGateway = {
      async chat() { return { text: '<optimized_prompt>' + '啰'.repeat(originalBody.length * 2) + '</optimized_prompt>', model: 'm' } }
    }
    const r2 = await mod.optimizePrompt(fullSpec, originalBody, { gateway: tooLongGateway })
    assertEq(r2.ok, false, '超长 → 拒绝采用')
    assertEq(r2.error.code, 'PROMPT_OPTIMIZE_TOO_LONG', '超长专用码')

    const dropFragment = {
      async chat() { return { text: '<optimized_prompt>只能引用资料，只输出文案成品本身。</optimized_prompt>', model: 'm' } }
    }
    const r3 = await mod.optimizePrompt(fullSpec, originalBody, { gateway: dropFragment })
    assertEq(r3.ok, false, '缺红线 → 拒绝采用')
    assertEq(r3.error.code, 'PROMPT_REQUIRED_FRAGMENT_MISSING', '缺红线复用一期码')

    // locked 规格根本不调网关、直接拒绝
    let chatCalled = false
    const r4 = await mod.optimizePrompt(lockedSpec, '{}', {
      gateway: { async chat() { chatCalled = true; return { text: '' } } }
    })
    assertEq(r4.ok, false, 'locked 拒绝优化')
    assertEq(r4.error.code, 'PROMPT_NOT_EDITABLE', 'locked 复用一期不可编辑码')
    assertEq(chatCalled, false, 'locked 不触发任何网关调用（省 token）')

    // append 成功路径：默认段含红线，优化补充段通过
    const appendGateway = {
      async chat() { return { text: '<optimized_prompt>更精炼的补充要求</optimized_prompt>', model: 'm' } }
    }
    const r5 = await mod.optimizePrompt(appendSpec, '我的补充段', {
      gateway: appendGateway,
      defaultBody: '内置默认段：合规红线与发布方式都在这里。'
    })
    assertEq(r5.ok, true, 'append 优化补充段成功')
    assertEq(r5.draft.text, '更精炼的补充要求', 'append 草稿只含优化后的补充段')

    // append 长度基准锁死：基准是「默认段+补充段」整体而非短补充段，否则 9 字优化会被 5 字×1.2 误杀。
    // 用一个相对补充段超长、但相对整体仍在 1.2× 内的优化结果，验证基准取整体。
    const longDefault = '内置默认段：' + '规'.repeat(200) + '，合规红线与发布方式都在这里。'
    const longish = { async chat() { return { text: '<optimized_prompt>' + '补'.repeat(20) + '</optimized_prompt>', model: 'm' } } }
    const r6 = await mod.optimizePrompt(appendSpec, '补充', { gateway: longish, defaultBody: longDefault })
    assertEq(r6.ok, true, 'append 长度按整体基准，不被短补充段的 1.2× 误杀')
    return 'fail-open 三道闸 + locked 拦截 + append 成功，脏草稿到不了用户 ✓'
  })

  // ── O7 取消判别：AbortError/aborted reason/已中止 signal → aborted；普通故障 → gateway（两者严格分流）──
  await r.check('O7', 'optimizePrompt 取消与真网关故障严格分流：aborted 不吞真故障，错误 reason 可区分', async () => {
    // 1) 标准 AbortError（DOMException 同名）→ aborted
    const abortErrGw = {
      async chat() {
        const e = new Error('The operation was aborted')
        e.name = 'AbortError'
        throw e
      }
    }
    let threw = null
    try { await mod.optimizePrompt(fullSpec, originalBody, { gateway: abortErrGw }) } catch (e) { threw = e }
    assert(threw, 'AbortError 要抛错')
    assertEq(threw.code, 'PLUGIN_OPERATION_FAILED', '统一宿主码')
    assertEq(threw.details?.reason, 'prompt-optimize-aborted', 'AbortError 标 aborted')

    // 2) 生产 gatewayClient 形态：AppError(..., details.reason='aborted') → aborted
    const reasonAbortGw = {
      async chat() {
        const e = new Error('OPENCLAW_TIMEOUT')
        e.name = 'AppError'
        e.details = { reason: 'aborted' }
        throw e
      }
    }
    let threw2 = null
    try { await mod.optimizePrompt(fullSpec, originalBody, { gateway: reasonAbortGw }) } catch (e) { threw2 = e }
    assertEq(threw2?.details?.reason, 'prompt-optimize-aborted', "details.reason='aborted' 标 aborted")

    // 3) 取消与断线同帧：signal 已 abort，网关抛的是普通 NetworkError。此时不靠错误名、按 signal 兜底判为
    //    取消——对用户而言「我点了取消」语义正确（而不是报一个看不懂的网络故障）。锁定该兜底行为。
    const controller = new AbortController()
    const networkAfterAbortGw = {
      async chat() {
        controller.abort() // 模拟取消与断线同帧：先 abort，再抛普通网络错误
        throw new Error('network down')
      }
    }
    let threw3 = null
    try {
      await mod.optimizePrompt(fullSpec, originalBody, { gateway: networkAfterAbortGw, signal: controller.signal })
    } catch (e) { threw3 = e }
    assertEq(threw3?.details?.reason, 'prompt-optimize-aborted', 'signal 已 abort 时普通错误也归取消（取消优先语义）')

    // 4) 真故障对照组：signal 未 abort、普通 Error → gateway，绝不标 aborted
    const plainGw = { async chat() { throw new Error('ECONNREFUSED') } }
    let threw4 = null
    try { await mod.optimizePrompt(fullSpec, originalBody, { gateway: plainGw }) } catch (e) { threw4 = e }
    assertEq(threw4?.details?.reason, 'prompt-optimize-gateway', '普通连接错误标 gateway 而非 aborted')
    assert(threw4?.message.includes('ECONNREFUSED'), '真故障保留原始 message 便于诊断')

    // 5) 已接受边界（记录，非缺陷）：signal 已 abort，但网关不尊重 signal、仍返回合法草稿 → ok=true。
    //    生产 gatewayClient 会监听 signal 并销毁 socket（不会走到这里），只有替换/第三方网关不检查 signal 时才会。
    //    产品口径：网关既然已返回合格草稿就采用，不额外丢弃（丢弃只会让用户白等一次再重来）。
    const controller2 = new AbortController()
    controller2.abort()
    const ignoreSignalGw = {
      async chat() { return { text: `<optimized_prompt>${originalBody}</optimized_prompt>`, model: 'm' } }
    }
    const ignored = await mod.optimizePrompt(fullSpec, originalBody, { gateway: ignoreSignalGw, signal: controller2.signal })
    assertEq(ignored.ok, true, '已接受边界：网关不尊重 signal 时仍采用其合格草稿（有注释记录，非要静默）')
    return 'AbortError/aborted reason/signal 兜底 → aborted；普通故障 → gateway；不尊重 signal 的网关按已接受边界处理 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('SETUP', '脚本前置（模块打包与加载）', () => {
    throw e
  })
}

const result = r.toJSON({ bundle: modPath })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-prompt-optimize.json'), result)
console.log('结果已写入 test/accept-result-prompt-optimize.json')
process.exit(ok ? 0 : 1)
