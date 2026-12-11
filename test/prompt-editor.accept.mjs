// test/prompt-editor.accept.mjs —— 提示词管理二期 2a-2：设置页纯逻辑 + 风险确认 + diff/回滚 验收
//
// 2a-2 的渲染页面 PromptCenter.vue 很薄，可测规则全部抽到 ui/promptEditor.ts（纯函数、零 Vue 依赖）。
// 本套件打真源码断言这些规则，Vue 组件本身的契约（插件内 ModalShell/无 window.confirm/样式类）另在 ui.accept 守。
//
// 锁住的承诺：
//   E1 风险分级：改护栏类（security）= 高风险必须弹确认；改角度 = 中；改平台规则 append = 中；
//      locked（none）根本不允许进入编辑；返回的风险文案要说明「影响此后每一次 AI 产出」
//   E2 编辑锁交互态：未锁可直接进编辑；已锁必须先验 PIN，PIN 入口只在写动作前出现，查看永不被挡
//   E3 保存前校验汇总：把一期 requiredFragments/maxChars/edit 级别翻译成 UI 可展示的错误清单，
//      红线片段缺失逐条列出，超长按 trim 后给当前/上限字符数；locked 直接禁写；
//      append 口径与主进程一致（默认段+补充段整体核对，defaultBody 走独立入参，夹具与 specView 同形）
//   E4 版本组织：把 record.revisions 整理成「新→旧」视图，标出 active、origin(user/ai)、
//      回滚候选只列保留窗口内版本，已丢弃版本不出现在可回滚列表
//   E4b append 草稿初始值：initialDraft 只预填补充段（默认段不进编辑框，杜绝保存时默认段重复落库）
//   E5 diff 接线：复用 versionDiff.diffLines，给「当前生效版 vs 编辑草稿」生成行级 diff，
//      无变化时返回空 add/del（用于禁用保存按钮）
//   E6 风险确认是写操作的唯一闸门：buildSavePlan 在未确认高风险时拒绝产出保存计划，
//      确认后才允许调用 IPC（这里只验证纯函数闸门，不碰真实 IPC）；三条 .security 护栏锁死为高风险
//   E7 Vue 页面合规契约：插件内弹窗（不 import 宿主组件）/无 window.confirm/按 code 分支/PIN 不回显
//   E8 接线契约：路由导航注册、IPC 桥十方法（含 abort 取消）、页面只经 hostBridge 且复用纯逻辑（含 initialDraft/defaultBody 接线）
//   E9 保存两段式决策 decideSaveRequest：高风险合法草稿→confirm（弹窗可达，P0 回归）、
//      中风险→save、缺 PIN/非法草稿→block，风险闸与 PIN/校验闸解耦
//   E10 编辑锁设置决策 decideLockAction：首次设 PIN 必须两次逐字一致（防手滑设错解不开）、
//      格式 6-12 位字母数字、已锁改 PIN 要旧 PIN 且同样二次一致、新 PIN 留空 = 用当前 PIN 解除
//   E11 忘记 PIN 恢复决策 decideRecoveryAction：恢复码/新 PIN 前置校验，恢复码对错不在 UI 判；
//      页面恢复区入口、lockRecover 通道、preload 绑定、旧文案移除的静态契约
//
// 用法：node test/prompt-editor.accept.mjs（npm run accept:prompt-editor）

import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { Recorder, assert, assertEq, bundleEntry, printResult, writeJson, __dirname } from './_lib.mjs'
import { join } from 'node:path'

const r = new Recorder('prompt-editor（提示词设置页：风险分级/锁交互/校验汇总/版本组织/diff 闸门）')

const editorPath = bundleEntry('plugins/marketing/ui/promptEditor.ts', 'prompt-editor.mjs')
const editor = await import(pathToFileURL(editorPath).href)

/** 读仓库内文本文件（Vue 源码契约断言用，与营销页既有套件同套路） */
function read(rel) {
  return readFileSync(join(__dirname, '..', rel), 'utf8')
}

/**
 * 去掉块注释、整行行注释、HTML 注释（保留字符串字面量里的 // 不易，本仓 .vue 断言目标不含此类歧义）。
 * 关键作用：防止「把真调用注释掉、只留关键字在注释里」让 includes 类断言假绿（审查发现的 E8 护栏失效）。
 * HTML 注释必须一起剥：Vue 模板里把整块按钮 <!-- --> 掉，模板文本仍在源码里但运行时已不渲染。
 */
function stripComments(src) {
  return src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

// 构造一条接近真实的 spec 夹具（字段与主进程 specView 对齐）
const securitySpec = {
  id: 'content.security',
  task: 'content-draft',
  title: '内容护栏',
  description: '约束内容生成的事实红线',
  edit: 'full',
  requiredFragments: ['只能引用', '不许编一个数字', '只输出文案成品本身'],
  maxChars: 4000,
  lockedReason: null
}
const angleSpec = {
  id: 'content.angle.direct',
  task: 'content-draft',
  title: '直给角度',
  description: '开头即卖点',
  edit: 'full',
  requiredFragments: [],
  maxChars: 400,
  lockedReason: null
}
const platformSpec = {
  id: 'platform.xiaohongshu',
  task: 'platform-rule',
  title: '小红书平台规则',
  description: '发布方式与合规红线',
  edit: 'append',
  requiredFragments: ['合规红线', '发布方式'],
  maxChars: 10000,
  lockedReason: null
}
const lockedSpec = {
  id: 'shooting.contract',
  task: 'shooting-script',
  title: '分镜 JSON 契约',
  description: '解析器依赖的固定结构',
  edit: 'none',
  requiredFragments: [],
  maxChars: 2000,
  lockedReason: '该提示词是分镜解析器依赖的 JSON 契约，锁定不可编辑'
}
// 平台规则的内置默认正文（模拟主进程 get 通道 res.data.defaultBody，真实数据走独立入参而非 spec 字段）
const platformDefaultBody = '内置平台规则正文：必须遵守合规红线，并按规定的发布方式执行，不得违规。'
// advisor 护栏（append）的默认正文，覆盖审查发现的最高优先级 append 护栏场景
const advisorSpec = {
  id: 'advisor.security',
  task: 'advisor-qa',
  title: '顾问护栏',
  description: '顾问回答的事实红线',
  edit: 'append',
  requiredFragments: ['不许编造', '只基于资料'],
  maxChars: 8000,
  lockedReason: null
}
const advisorDefaultBody = '顾问默认护栏：不许编造事实，只基于资料回答。'

try {
  // ── E1 风险分级 ──
  await r.check('E1', '风险分级：security=高、角度/平台=中、locked 不可编辑，文案提示影响面', async () => {
    const high = editor.assessRisk(securitySpec)
    assertEq(high.level, 'high', '护栏类是高风险')
    assert(high.requireConfirm === true, '高风险必须二次确认')
    assert(/每一次|所有|此后/.test(high.message), '高风险文案要说明影响面')
    const midAngle = editor.assessRisk(angleSpec)
    assertEq(midAngle.level, 'medium', '角度是中风险')
    const midPlatform = editor.assessRisk(platformSpec)
    assertEq(midPlatform.level, 'medium', '平台规则是中风险')
    const locked = editor.assessRisk(lockedSpec)
    assertEq(locked.level, 'locked', 'none 级别判为 locked')
    assert(locked.canEdit === false, 'locked 不可进入编辑')
    assert(locked.lockedReason.includes('JSON'), 'locked 要带锁定原因给 UI 展示')
    return '四类编辑级别风险分级正确 ✓'
  })

  // ── E2 编辑锁交互态 ──
  await r.check('E2', '编辑锁交互：未锁可编辑；已锁写动作要 PIN；查看永不被挡', async () => {
    const unlocked = editor.lockGate({ locked: false })
    assertEq(unlocked.canView, true, '未锁可查看')
    assertEq(unlocked.canEditWithoutPin, true, '未锁免 PIN 编辑')
    assertEq(unlocked.needPinForWrite, false, '未锁写动作不要 PIN')
    const lockedGate = editor.lockGate({ locked: true })
    assertEq(lockedGate.canView, true, '上锁后仍可查看（锁只挡写）')
    assertEq(lockedGate.canEditWithoutPin, false, '上锁后不能免 PIN 编辑')
    assertEq(lockedGate.needPinForWrite, true, '上锁后写动作必须带 PIN')
    // PIN 输入态：空 PIN 不应被当成「已验证」
    assertEq(editor.lockGate({ locked: true, pin: '' }).pinReady, false, '空 PIN 不算就绪')
    assertEq(editor.lockGate({ locked: true, pin: 'abc123' }).pinReady, true, '非空 PIN 才算就绪')
    return '锁交互态正确，查看与写入分离 ✓'
  })

  // ── E3 保存前校验汇总 ──
  await r.check('E3', '校验汇总：红线缺失逐条列、超长带字数、locked 禁写、合法通过', async () => {
    // 缺两条红线
    const missingTwo = editor.validateDraft(securitySpec, '随便写，编数字也行。')
    assertEq(missingTwo.ok, false, '缺红线不通过')
    const missingFragments = missingTwo.errors.filter((e) => e.code === 'PROMPT_REQUIRED_FRAGMENT_MISSING')
    assertEq(missingFragments.length, 3, '三条红线都缺应逐条列出（实际 ' + missingFragments.length + '）')
    // 合法 full（含全部红线）
    const good =
      '你是撰稿人。只能引用资料，不许编一个数字。最后只输出文案成品本身。'
    const okRes = editor.validateDraft(securitySpec, good)
    assertEq(okRes.ok, true, '含全部红线应通过')
    assertEq(okRes.errors.length, 0, '通过时无错误')
    // 超长（angleSpec 上限 400）
    const longBody = 'x'.repeat(angleSpec.maxChars + 1)
    const tooLong = editor.validateDraft(angleSpec, longBody)
    assertEq(tooLong.ok, false, '超长不通过')
    const lenErr = tooLong.errors.find((e) => e.code === 'PROMPT_BODY_TOO_LONG')
    assert(lenErr, '应有超长错误码')
    assert(lenErr.detail.current === angleSpec.maxChars + 1, '超长错误带当前字数')
    assert(lenErr.detail.max === angleSpec.maxChars, '超长错误带上限')
    // trim 边界（审查建议①）：有效字符恰为上限、首尾带空白时按 trim 后长度判定，应通过（不被误拒）
    const boundary = '  ' + 'x'.repeat(angleSpec.maxChars) + '  '
    const boundaryRes = editor.validateDraft(angleSpec, boundary)
    assertEq(boundaryRes.ok, true, 'trim 后等于上限应通过（长度口径与主进程一致）')
    // 空正文
    const empty = editor.validateDraft(angleSpec, '   ')
    assertEq(empty.errors.some((e) => e.code === 'PROMPT_BODY_REQUIRED'), true, '空白正文判空')
    // locked 禁写
    const lockedRes = editor.validateDraft(lockedSpec, '{"a":1}')
    assertEq(lockedRes.ok, false, 'locked 不可写')
    assertEq(lockedRes.errors[0].code, 'PROMPT_NOT_EDITABLE', 'locked 错误码')
    // append 口径与主进程一致（B1a 回归）：补充段不含红线词，但默认段含红线，整体核对应通过。
    // 关键：defaultBody 走独立入参（真实 get 通道字段），spec 与 specView 同形、不含任何额外字段。
    const appendOk = editor.validateDraft(platformSpec, '我的额外补充要求，没有重复红线词。', {
      mode: 'append',
      defaultBody: platformDefaultBody
    })
    assertEq(appendOk.ok, true, 'append 正常补充段必须能通过（红线在只读默认段里）')
    // advisor 护栏同为 append，同样不能被假拒（审查点名的最高优先级场景）
    const advisorOk = editor.validateDraft(advisorSpec, '补充一条顾问语气要求。', {
      mode: 'append',
      defaultBody: advisorDefaultBody
    })
    assertEq(advisorOk.ok, true, 'advisor append 护栏正常补充应通过')
    // 反例：漏传 defaultBody（模拟接线断开）时，append 必须暴露红线缺失而不是静默放行
    const disconnected = editor.validateDraft(platformSpec, '我的补充', { mode: 'append' })
    assertEq(disconnected.ok, false, '未接默认段时 append 要能暴露红线缺失（防接线回退）')
    assert(
      disconnected.errors.some((e) => e.code === 'PROMPT_REQUIRED_FRAGMENT_MISSING'),
      'append 红线缺失走同一错误码'
    )
    return '校验汇总与一期错误码对齐，append/full 口径与主进程一致 ✓'
  })

  // ── E4 版本组织 ──
  await r.check('E4', '版本组织：新→旧、标 active/origin，回滚候选只含保留窗口', async () => {
    const record = {
      active: 2,
      revisions: [
        { v: 1, mode: 'full', body: '第一版', at: 1000, origin: 'user' },
        { v: 2, mode: 'full', body: '第二版', at: 2000, origin: 'ai' }
      ]
    }
    const view = editor.buildVersionView(record)
    assertEq(view.items.length, 2, '两版都在')
    assertEq(view.items[0].v, 2, '新→旧：第一个是 v2')
    assertEq(view.items[0].isActive, true, 'v2 是 active')
    assertEq(view.items[0].origin, 'ai', '标注 AI 来源')
    assertEq(view.items[1].isActive, false, 'v1 非 active')
    // 回滚候选：窗口内、且不是当前 active
    const rollbackable = view.items.filter((it) => it.canRollback)
    assertEq(rollbackable.length, 1, '只有非 active 的 v1 可回滚')
    assertEq(rollbackable[0].v, 1, '回滚候选是 v1')
    // 模拟裁剪：record 里只剩 v3..v5，回滚到 v1 必须不可选
    const trimmed = {
      active: 5,
      revisions: [
        { v: 3, mode: 'full', body: 'v3', at: 3, origin: 'user' },
        { v: 4, mode: 'full', body: 'v4', at: 4, origin: 'user' },
        { v: 5, mode: 'full', body: 'v5', at: 5, origin: 'user' }
      ]
    }
    const trimmedView = editor.buildVersionView(trimmed)
    const versions = trimmedView.items.map((it) => it.v)
    assert(!versions.includes(1) && !versions.includes(2), '已丢弃版本不出现在视图')
    // 无覆盖记录
    const emptyView = editor.buildVersionView(null)
    assertEq(emptyView.items.length, 0, '无记录时空视图')
    assertEq(emptyView.usesDefault, true, '无记录时标记用默认')
    return '版本组织与回滚窗口正确 ✓'
  })

  // ── E4b append 草稿初始值（B1b 回归：默认段不得重复落库） ──
  await r.check('E4b', 'initialDraft：append 只预填补充段、full 预填全文、无覆盖补充段为空', async () => {
    const appendRecord = {
      active: 2,
      revisions: [
        { v: 1, mode: 'append', body: '第一次补充', at: 1, origin: 'user' },
        { v: 2, mode: 'append', body: '第二次补充', at: 2, origin: 'user' }
      ]
    }
    const resolved = `${platformDefaultBody}\n\n第二次补充`
    // append：编辑框只取 active 补充段，绝不能是含默认段的生效全文（否则保存会再拼一次默认段）
    const appendDraft = editor.initialDraft(platformSpec, appendRecord, resolved)
    assertEq(appendDraft, '第二次补充', 'append 草稿只含补充段')
    assert(!appendDraft.includes(platformDefaultBody), 'append 草稿不得含默认段（防重复落库）')
    // append 但无覆盖记录：补充段为空，等用户追加
    const freshAppend = editor.initialDraft(platformSpec, null, platformDefaultBody)
    assertEq(freshAppend, '', '无覆盖的 append 草稿为空')
    // full：编辑框即最终全文，直接用生效正文
    const fullRecord = { active: 1, revisions: [{ v: 1, mode: 'full', body: '完整改写正文', at: 1, origin: 'user' }] }
    const fullDraft = editor.initialDraft(angleSpec, fullRecord, '完整改写正文')
    assertEq(fullDraft, '完整改写正文', 'full 草稿预填生效全文')
    // full 无覆盖：预填内置默认
    const fullFresh = editor.initialDraft(angleSpec, null, '内置角度默认正文')
    assertEq(fullFresh, '内置角度默认正文', 'full 无覆盖时预填默认正文')
    return 'append/full 草稿初始语义正确，默认段不会重复落库 ✓'
  })

  // ── E5 diff 接线 ──
  await r.check('E5', 'diff：当前版 vs 草稿出行级差异；无变化时空 add/del（可据此禁用保存）', async () => {
    const current = '第一行\n第二行\n第三行'
    const changed = '第一行\n第二行改了\n第三行\n新增行'
    const d = editor.diffDraft(current, changed)
    assert(Array.isArray(d.rows), '返回行数组')
    assert(d.rows.some((row) => row.type === 'del' && row.text.includes('第二行')), '应识别删除行')
    assert(d.rows.some((row) => row.type === 'add' && row.text.includes('第二行改了')), '应识别新增/修改行')
    assert(d.hasChanges === true, '有差异时 hasChanges=true')
    const same = editor.diffDraft(current, current)
    assertEq(same.hasChanges, false, '完全相同 hasChanges=false')
    assertEq(same.rows.filter((row) => row.type !== 'same').length, 0, '无差异时无 add/del')
    return 'diff 接线正确，可驱动保存按钮禁用态 ✓'
  })

  // ── E6 高风险确认闸门 ──
  await r.check('E6', '保存计划闸门：高风险未确认拒绝产出；确认后/低风险可产出，带正确 mode 与 PIN', async () => {
    const draft = '改后的护栏正文，只能引用资料，不许编一个数字，只输出文案成品本身。'
    // 高风险未确认
    const blocked = editor.buildSavePlan(securitySpec, draft, { confirmed: false, pin: null })
    assertEq(blocked.allowed, false, '高风险未确认必须拦截')
    assertEq(blocked.reason, 'RISK_NOT_CONFIRMED', '拦截原因明确')
    // 高风险已确认
    const allowed = editor.buildSavePlan(securitySpec, draft, { confirmed: true, pin: null })
    assertEq(allowed.allowed, true, '确认后放行')
    assertEq(allowed.plan.id, 'content.security', '计划带正确 id')
    assertEq(allowed.plan.mode, 'full', 'full 编辑级别透传')
    assertEq(allowed.plan.body, draft, '计划带草稿正文')
    // 中风险不需要确认
    const angleDraft = '角度草稿正文'
    const mid = editor.buildSavePlan(angleSpec, angleDraft, { confirmed: false, pin: null })
    assertEq(mid.allowed, true, '中风险无需强制确认')
    // 上锁时计划必须携带 PIN
    const lockedPlan = editor.buildSavePlan(angleSpec, angleDraft, { confirmed: false, pin: 'abc123', locked: true })
    assertEq(lockedPlan.plan.pin, 'abc123', '上锁时计划透传 PIN 给 IPC')
    const noPinLocked = editor.buildSavePlan(angleSpec, angleDraft, { confirmed: false, pin: '', locked: true })
    assertEq(noPinLocked.allowed, false, '上锁但没给 PIN 拦截')
    assertEq(noPinLocked.reason, 'PIN_REQUIRED', '缺 PIN 原因明确')
    // append 计划：mode 必须是 append，且带 defaultBody 后正常补充能产出保存计划（B1a 端到端闸门）
    const appendPlan = editor.buildSavePlan(platformSpec, '我的补充段', {
      confirmed: false,
      pin: null,
      defaultBody: platformDefaultBody
    })
    assertEq(appendPlan.allowed, true, 'append 正常补充应能产出保存计划')
    assertEq(appendPlan.plan.mode, 'append', 'append 规格透传 append mode')
    assertEq(appendPlan.plan.body, '我的补充段', '计划只携带补充段（默认段由主进程拼接，不重复）')
    // 高风险 id 后缀锁死：三条护栏 id 都必须判 high（防未来新增护栏 id 不含 .security 而静默降级）
    for (const guardId of ['advisor.security', 'content.security', 'shooting.security']) {
      const guardSpec = { ...angleSpec, id: guardId, edit: 'full' }
      assertEq(editor.assessRisk(guardSpec).level, 'high', `${guardId} 必须是高风险`)
    }
    return '写操作闸门正确，确认/PIN 是保存前置条件，append/高风险口径锁死 ✓'
  })

  // ── E9 保存两段式决策（P0 回归：高风险必须能进入 confirm，不能被预检静默拦下） ──
  await r.check('E9', 'decideSaveRequest：高风险→confirm、中风险→save、缺 PIN/非法草稿→block', async () => {
    // 高风险 full（含全部红线的合法草稿）：预检跳过风险闸，单独由 assessRisk 决定弹窗
    const highDraft = '改后的护栏正文，只能引用资料，不许编一个数字，只输出文案成品本身。'
    const high = editor.decideSaveRequest(securitySpec, highDraft, { locked: false })
    assertEq(high.action, 'confirm', '高风险合法草稿必须进入确认弹窗（P0：不能静默 return）')
    // 高风险 append（advisor）同样要能进弹窗，不能因预检 confirmed:false 被拦
    const highAppend = editor.decideSaveRequest(advisorSpec, '补充语气要求。', {
      locked: false,
      defaultBody: advisorDefaultBody
    })
    assertEq(highAppend.action, 'confirm', '高风险 append 也要进入确认弹窗')
    // 中风险合法草稿：直接保存，不弹窗
    const mid = editor.decideSaveRequest(angleSpec, '角度草稿正文', { locked: false })
    assertEq(mid.action, 'save', '中风险直接保存')
    // 上锁但没给 PIN：block/PIN_REQUIRED（即使是高风险，PIN 闸先于弹窗）
    const noPin = editor.decideSaveRequest(securitySpec, highDraft, { locked: true, pin: '' })
    assertEq(noPin.action, 'block', '上锁缺 PIN 阻断')
    assertEq(noPin.reason, 'PIN_REQUIRED', '阻断原因是缺 PIN')
    // 草稿不合法（缺红线）：block/VALIDATION_FAILED，高风险也不弹窗
    const badDraft = editor.decideSaveRequest(securitySpec, '随便写，编数字也行。', { locked: false })
    assertEq(badDraft.action, 'block', '非法草稿阻断')
    assertEq(badDraft.reason, 'VALIDATION_FAILED', '阻断原因是校验失败')
    // 上锁且给了 PIN 的高风险合法草稿：仍应进入 confirm（PIN 满足后回到风险弹窗）
    const pinHigh = editor.decideSaveRequest(securitySpec, highDraft, { locked: true, pin: 'abc123' })
    assertEq(pinHigh.action, 'confirm', 'PIN 满足后高风险照常弹窗')
    // PIN×风险矩阵补全：中风险 + 上锁缺 PIN → block/PIN_REQUIRED（PIN 闸独立于风险等级生效）
    const midNoPin = editor.decideSaveRequest(angleSpec, '角度草稿正文', { locked: true, pin: '' })
    assertEq(midNoPin.action, 'block', '中风险上锁缺 PIN 也要阻断')
    assertEq(midNoPin.reason, 'PIN_REQUIRED', '中风险缺 PIN 的原因是 PIN_REQUIRED 而非校验失败')
    // 中风险 + 上锁且给 PIN → 直接 save（无需风险弹窗，PIN 满足即放行）
    const midPin = editor.decideSaveRequest(angleSpec, '角度草稿正文', { locked: true, pin: 'abc123' })
    assertEq(midPin.action, 'save', '中风险给 PIN 后直接保存')
    return '两段式保存决策正确，高风险弹窗可达，PIN/校验闸与风险闸解耦 ✓'
  })

  // ── E10 编辑锁设置/解除决策（首次设 PIN 必须两次一致）──
  await r.check('E10', 'decideLockAction：首次设 PIN 两次必须逐字一致、格式校验；改 PIN 要旧 PIN；留空=解除', async () => {
    // 首次开启（未锁）：空 PIN / 漏确认 / 两次不一致 / 格式非法都必须拦下
    assertEq(editor.decideLockAction({ locked: false }).reason, 'NEW_PIN_REQUIRED', '首次必须设置 PIN')
    const mismatch = editor.decideLockAction({ locked: false, newPin: 'abc123', confirmPin: 'abc124' })
    assertEq(mismatch.action, 'block', '两次不一致必须拦下')
    assertEq(mismatch.reason, 'PIN_MISMATCH', '不一致原因可区分（UI 据此提示）')
    assertEq(
      editor.decideLockAction({ locked: false, newPin: 'abc123' }).reason,
      'PIN_MISMATCH',
      '漏填确认按不一致处理（不能默认放行）'
    )
    assertEq(
      editor.decideLockAction({ locked: false, newPin: 'abc123 ', confirmPin: 'abc123' }).reason,
      'PIN_MISMATCH',
      '尾随空格不能被 trim 掉当成一致'
    )
    assertEq(
      editor.decideLockAction({ locked: false, newPin: 'ab', confirmPin: 'ab' }).reason,
      'PIN_FORMAT',
      '过短拦截（与主进程 PIN_RE 同口径）'
    )
    assertEq(
      editor.decideLockAction({ locked: false, newPin: 'abcdefghijklm', confirmPin: 'abcdefghijklm' }).reason,
      'PIN_FORMAT',
      '过 12 位拦截'
    )
    assertEq(
      editor.decideLockAction({ locked: false, newPin: 'abc 123', confirmPin: 'abc 123' }).reason,
      'PIN_FORMAT',
      '含空格拦截'
    )
    const firstSet = editor.decideLockAction({ locked: false, newPin: 'abc123', confirmPin: 'abc123' })
    assertEq(firstSet.action, 'set', '一致且合法 → 设置')
    assertEq(firstSet.oldPin, null, '首次设置不要求旧 PIN')
    assertEq(firstSet.pin, 'abc123', '透传新 PIN')

    // 已锁：改 PIN 要旧 PIN + 两次一致；新 PIN 留空 = 解除
    const noCurrent = editor.decideLockAction({ locked: true, newPin: 'abc123', confirmPin: 'abc123' })
    assertEq(noCurrent.action, 'block', '已锁改 PIN 缺当前 PIN 必须拦下')
    assertEq(noCurrent.reason, 'PIN_REQUIRED', '缺当前 PIN 原因明确')
    const change = editor.decideLockAction({ locked: true, currentPin: 'old123', newPin: 'new123', confirmPin: 'new123' })
    assertEq(change.action, 'set', '改 PIN 通过')
    assertEq(change.oldPin, 'old123', '改 PIN 必须把旧 PIN 带给主进程验证')
    const changeMismatch = editor.decideLockAction({
      locked: true,
      currentPin: 'old123',
      newPin: 'new123',
      confirmPin: 'new124'
    })
    assertEq(changeMismatch.reason, 'PIN_MISMATCH', '改 PIN 同样要求两次一致')
    const clear = editor.decideLockAction({ locked: true, currentPin: 'old123' })
    assertEq(clear.action, 'clear', '新 PIN 留空 = 解除')
    assertEq(clear.pin, 'old123', '解除要带当前 PIN 给主进程验')
    assertEq(editor.decideLockAction({ locked: true }).reason, 'PIN_REQUIRED', '解除必须给当前 PIN')

    // 额外分支：已锁 + 新 PIN 只有空格 = 解除（与 UI 的 trim 口径一致）；解除忽略确认框；
    // 当前 PIN 只有空格视为未填；12 位边界合法；中文/前导空格拦截（与主进程 PIN_RE 同口径）
    const clearSpaces = editor.decideLockAction({ locked: true, currentPin: 'old123', newPin: '   ', confirmPin: '   ' })
    assertEq(clearSpaces.action, 'clear', '新 PIN 只有空格按「留空=解除」处理')
    const clearIgnoresConfirm = editor.decideLockAction({ locked: true, currentPin: 'old123', confirmPin: 'abc123' })
    assertEq(clearIgnoresConfirm.action, 'clear', '解除不要求确认框')
    const currentSpaces = editor.decideLockAction({ locked: true, currentPin: '   ' })
    assertEq(currentSpaces.reason, 'PIN_REQUIRED', '当前 PIN 只有空格视为未填')
    const twelve = editor.decideLockAction({ locked: false, newPin: 'abcdefghijkl', confirmPin: 'abcdefghijkl' })
    assertEq(twelve.action, 'set', '12 位合法边界通过')
    const cjk = editor.decideLockAction({ locked: false, newPin: 'abc中文', confirmPin: 'abc中文' })
    assertEq(cjk.reason, 'PIN_FORMAT', '中文拦截')
    const leadSpace = editor.decideLockAction({ locked: false, newPin: ' abc123', confirmPin: ' abc123' })
    assertEq(leadSpace.reason, 'PIN_FORMAT', '前导空格拦截')

    // 页面接线：二次确认不能只写在文案里，必须是真输入框 + 真决策函数
    const vueCode = stripComments(read('plugins/marketing/ui/pages/PromptCenter.vue'))
    assert(/decideLockAction\(/.test(vueCode), '页面提交必须经 decideLockAction 纯逻辑')
    assert(/v-model="lockDialog\.confirmPin"/.test(vueCode), '设置 PIN 必须有二次确认输入框')
    assert(/confirmPin:\s*lockDialog\.confirmPin/.test(vueCode), '二次确认值必须真的进决策（不能只渲染不校验）')
    assert(/if \(decision\.action === 'block'\)/.test(vueCode), '决策拦截时必须留在弹窗里提示，不能先关窗再报错')
    // 复审补强：确认框显隐条件必须与「未锁必填 / 已锁填了新 PIN 才要」一致。只匹配模板字符串不够——
    // 把 showPinConfirm 改坏（首次永远不显示确认框 → 永远 MISMATCH → 根本设不了 PIN）纯函数测试是绿的
    assert(
      /const showPinConfirm = computed\(\(\) => !lock\.locked \|\| lockDialog\.newPin\.trim\(\)\.length > 0\)/.test(vueCode),
      '确认框显隐：未锁必现、已锁填了新 PIN 才现'
    )
    assert(/v-if="showPinConfirm"/.test(vueCode), '确认输入框必须受 showPinConfirm 控制（不能被别的条件替换）')
    // 锁提示不能无条件渲染：未锁时没有「当前 PIN」输入框、按钮是「开启锁定」，
    // 「输入当前 PIN → 点解除锁定」的说明只在已锁时才指向真实存在的控件
    assert(/v-if="lock\.locked"[\s\S]{0,80}?要关闭编辑锁/.test(vueCode), '「关闭方式」说明只在已锁时显示')
    // 旧 PIN 打错不丢表单：关窗必须发生在 IPC 成功之后（失败分支 return 保留弹窗与已填内容）
    assert(/lockDialog\.open = false[\s\S]{0,40}?await loadAll\(\)/.test(vueCode), '成功路径才关窗，失败保留表单')
    // PIN 形态与主进程同口径：两份正则字面量必须一致，主进程放宽/收紧不能无声通过
    for (const [label, rel] of [
      ['UI', 'plugins/marketing/ui/promptEditor.ts'],
      ['主进程', 'plugins/marketing/main/ipc/promptLock.ts']
    ]) {
      assert(read(rel).includes('/^[A-Za-z0-9]{6,12}$/'), 'PIN 正则与主进程同口径：' + label)
    }
    return '编辑锁设置/解除决策正确，首次设 PIN 强制二次一致 ✓'
  })

  // ── E7 Vue 页面合规契约（与营销页既有套件同套路：读真源码，不挂载） ──
  await r.check('E7', 'PromptCenter.vue：插件内弹窗（不 import 宿主组件）、无 window.confirm/alert、按 code 分支、PIN 不回显', async () => {
    const vue = read('plugins/marketing/ui/pages/PromptCenter.vue')
    // 去注释后的真源码：注释掉真调用不该让契约断言假绿（与 E8 同口径）
    const vueCode = stripComments(vue)
    // 插件 UI 不得 import 宿主渲染端组件：pluginUiHostImport ratchet 4/4，PROGRESS-4.0:3080 明确
    // 「插件内联实现，不 import 宿主 ConfirmDialog；将来组件下沉共享层再改回统一组件」。
    assert(!/from\s+['"]@\/views/.test(vueCode), '插件页面不得 import 宿主渲染端组件（@/views/*）')
    assert(!/<ConfirmDialog/.test(vueCode), '不得使用宿主 ConfirmDialog 组件')
    // 三处弹窗（高风险保存、回滚/还原、编辑锁）用插件内 ModalShell 承载
    const modalCount = (vueCode.match(/<ModalShell/g) || []).length
    assert(modalCount >= 3, `至少 3 个插件内弹窗（风险/回滚还原/锁），实际 ${modalCount}`)
    // 结构：每个弹窗都要有独立的按钮行（取消 + 确认），防只留确认按钮的误触实现
    const actionRows = (vueCode.match(/class="pc-dialog-actions"/g) || []).length
    assertEq(actionRows, modalCount, '每个弹窗都要有独立按钮行（取消/确认）')
    const cancelCount = (vueCode.match(/>取消<|>再想想</g) || []).length
    assert(cancelCount >= 3, `每个弹窗都要有取消/再想想按钮，实际 ${cancelCount}`)
    // 层级：必须显式高于详情抽屉（全局 .modal-overlay 用 var(--z-modal)），否则确认框被抽屉盖住且不可点。
    // 逐块解析而不是全局计数——全局计数可被「删掉某个弹窗的 z-index、再给别的元素补一个」绕过（对抗审查 N1）。
    const modalBlocks = vueCode.split(/<ModalShell/).slice(1)
    assertEq(modalBlocks.length, modalCount, 'ModalShell 块数应与标签计数一致')
    // 门禁值从 style.css 真源解析，避免 2000/2001 双份硬编码（对抗审查建议 2）
    const styleCss = read('src/assets/style.css')
    const zModalMatch = styleCss.match(/--z-modal:\s*(\d+)/)
    assert(zModalMatch, 'style.css 必须定义 --z-modal（详情抽屉层级真源）')
    const zModal = Number(zModalMatch[1])
    for (const [i, block] of modalBlocks.entries()) {
      const head = block.slice(0, block.indexOf('>'))
      const zMatch = head.match(/:z-index="(\d+)"/)
      assert(zMatch, `第 ${i + 1} 个弹窗必须显式传 :z-index`)
      assert(Number(zMatch[1]) > zModal, `第 ${i + 1} 个弹窗层级必须高于 --z-modal(${zModal})，实际 ${zMatch[1]}`)
    }
    // 结构：弹窗必须直接挂在 .pc 下（4 空格缩进），防被包裹层困在更低的层叠上下文（对抗审查 N2）
    // 已知限制：源码静态断言只能校验「写法 + 缩进」，无法计算真实层叠上下文——把整块包进带 z-index
    // 的 div 而缩进不变时本断言仍会绿。改动弹窗模板嵌套后需人工确认层级（浏览器里看确认框是否可点）。
    const topLevelModals = (vueCode.match(/\n    <ModalShell/g) || []).length
    assertEq(topLevelModals, modalBlocks.length, 'ModalShell 必须是 .pc 的直接子节点（不被包裹层困住）')
    assert(!/window\.(confirm|alert)\s*\(/.test(vueCode), '禁止 window.confirm/alert')
    assert(!/message\.includes\s*\(/.test(vueCode), '错误分支按 code，禁止 message.includes')
    // 错误都读 res.error.code / res.error.message，不字符串匹配
    assert(/res\?\.error\?\.message|res\.error\.message/.test(vueCode), '失败走统一信封 error.message')
    // PIN 输入框必须是 password 类型且 autocomplete=off，页面不缓存明文 PIN 到列表/快照
    assert(/type="password"[^>]*autocomplete="off"|autocomplete="off"[^>]*type="password"/.test(vueCode), 'PIN 输入为 password 且关自动填充')
    assert(!/console\.log/.test(vueCode), '页面不打印日志（防 PIN 泄露）')
    return '页面合规契约满足 ✓'
  })

  // ── E8 接线契约：路由/导航/IPC 桥/纯逻辑/AI 优化接线齐全 ──
  await r.check('E8', '路由导航注册、IPC 桥十一方法、hostBridge 唯一入口、AI 优化 origin 与取消接线', async () => {
    const renderer = read('plugins/marketing/renderer.ts')
    assert(renderer.includes("path: '/marketing/prompts'"), '路由注册 /marketing/prompts')
    assert(renderer.includes("to: '/marketing/prompts'"), '导航项注册')
    assert(renderer.includes("import('./ui/pages/PromptCenter.vue')"), '路由懒加载真页面')
    const pluginJson = JSON.parse(read('plugins/marketing/plugin.json'))
    assert(pluginJson.contributes.routes.includes('/marketing/prompts'), 'plugin.json contributes.routes 含新路由')
    const vue = read('plugins/marketing/ui/pages/PromptCenter.vue')
    // 去注释后的真源码（含剥 HTML 注释）：防止「真调用被注释/整块模板被注释、关键字只留在注释里」的假绿
    const vueCode = stripComments(vue)
    assert(vueCode.includes("import { marketingApi } from '../../../shared/hostBridge'"), '只经 hostBridge 访问宿主')
    // 去注释后的真源码：防止「真调用被注释、关键字只留在注释里」的假绿（对抗审查发现的弱断言）
    // 注：vueCode 已在上面定义
    // 十一个 IPC 方法都被页面用到（list/get/save/rollback/reset/optimize/abort/lockStatus/lockSet/lockClear/lockRecover）
    for (const method of ['list', 'get', 'save', 'rollback', 'reset', 'optimize', 'abort', 'lockStatus', 'lockSet', 'lockClear', 'lockRecover']) {
      assert(vueCode.includes(`prompt.${method}(`), `页面应真实调用 prompt.${method}（去注释后仍在）`)
    }
    // 2b AI 优化：草稿制 + origin 接线
    assert(/function requestOptimize/.test(vueCode), '页面必须有 requestOptimize 处理函数')
    assert(/prompt\.optimize\(/.test(vueCode), '优化必须走 prompt.optimize 通道')
    // 取消接线（去注释后匹配，杜绝注释假绿）：有 cancelOptimize、真调 prompt.abort、按 reason 分支
    assert(/function cancelOptimize[\s\S]{0,200}?prompt\.abort\(\s*\)/.test(vueCode), 'cancelOptimize 函数体内必须真调 prompt.abort()')
    assert(/prompt-optimize-aborted/.test(vueCode), '取消必须按 reason 分支（不靠 message 文案）')
    // 取消按钮只在 optimizing 态出现（v-if/v-else 两态切换），且不与发起优化共用一个可误触按钮
    assert(/v-if="!optimizing"[\s\S]{0,400}?requestOptimize\(\)/.test(vueCode), '非优化态显示「AI 优化」按钮')
    assert(/v-else[\s\S]{0,300}?cancelOptimize\(\)/.test(vueCode), '优化态切换为「取消优化」按钮')
    assert(/origin:\s*draftIsAi\.value\s*\?\s*'ai'\s*:\s*'user'/.test(vueCode), '保存按草稿来源透传 origin（AI 草稿标 ai）')
    assert(/@input="draftIsAi\s*=\s*false"/.test(vueCode), '手动改草稿必须把来源重置为 user')
    // R2#5：AI 草稿来源的完整生命周期——openDetail 复位、AI 成功置真、手改回假、保存按此透传
    assert(/draftIsAi\.value\s*=\s*false/.test(vueCode), '打开详情时 draftIsAi 必须复位（防跨提示词串态）')
    assert(/draftIsAi\.value\s*=\s*true/.test(vueCode), 'AI 优化成功才把草稿标成 ai 来源')
    assert(/optimizing\.value\s*=\s*true/.test(vueCode) && /finally\s*\{[\s\S]{0,80}?optimizing\.value\s*=\s*false/.test(vueCode), 'optimizing 态要在 finally 复位，防按钮永久禁用')
    // preload 桥也要有 optimize 且 save 签名含 origin
    const preload = read('electron/preload/index.ts')
    assert(/marketing:prompt:optimize/.test(preload), 'preload 注册 optimize 通道')
    assert(/marketing:prompt:abort/.test(preload), 'preload 注册 abort 通道')
    assert(/origin\?:\s*'user'\s*\|\s*'ai'/.test(preload), 'preload save 签名含 origin')
    // 页面必须复用纯逻辑模块（规则单一真源，不在组件里另写一套）
    for (const fn of ['assessRisk', 'buildSavePlan', 'buildVersionView', 'decideSaveRequest', 'diffDraft', 'initialDraft', 'lockGate', 'validateDraft']) {
      assert(vueCode.includes(fn), `页面应复用纯逻辑 ${fn}`)
    }
    // P0 回归：requestSave 必须经 decideSaveRequest 两段式决策，不能再用 confirmed:false 预检导致风险弹窗不可达
    assert(/function requestSave[\s\S]{0,400}?decideSaveRequest\(/.test(vueCode), 'requestSave 必须走 decideSaveRequest（守高风险弹窗可达）')
    assert(!/requestSave[\s\S]{0,300}?confirmed:\s*false/.test(vueCode), 'requestSave 不得用 confirmed:false 预检（P0 静默 return 根因）')
    // B1b 回归：openDetail 必须经 initialDraft 初始化草稿，不能把生效全文直接塞进可编辑框
    assert(/detail\.draft\s*=\s*initialDraft\(/.test(vueCode), '草稿初始化必须走 initialDraft（防 append 默认段重复落库）')
    // B1a 回归：校验必须把真实 defaultBody 接进纯逻辑，不能依赖 specView 不存在的字段
    assert(!/defaultBodyPlaceholder/.test(vueCode), '页面不得引用 specView 不返回的 defaultBodyPlaceholder')
    assert(/defaultBody:\s*detail\.defaultBody/.test(vueCode), '校验必须透传 IPC 返回的 defaultBody')
    return '路由/导航/IPC/纯逻辑接线齐全 ✓'
  })

  // ── E11 忘记 PIN：恢复区纯函数 + 页面/主进程/preload 静态契约 ──
  await r.check('E11', 'decideRecoveryAction：恢复码/新 PIN 前置校验（恢复码对错不在 UI 判）；恢复入口/通道/preload 静态锁', async () => {
    // 恢复码空（含纯空白）：必须要求填写，且先于「新 PIN 空」判断
    assertEq(editor.decideRecoveryAction({}).reason, 'RECOVERY_REQUIRED', '全空时先要求恢复密码')
    assertEq(editor.decideRecoveryAction({ recoveryCode: '   ' }).reason, 'RECOVERY_REQUIRED', '恢复码纯空白按未填')
    // 恢复码有值、新 PIN 空/纯空白：要求新 PIN
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'https://github.com/bscwdg/umi-claw' }).reason,
      'NEW_PIN_REQUIRED',
      '恢复码填了但新 PIN 空，要求新 PIN'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: '   ', confirmPin: '   ' }).reason,
      'NEW_PIN_REQUIRED',
      '新 PIN 纯空白按未填'
    )
    // 两次不一致（含漏填确认、尾随空格）：拦下且原因可区分
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abc123', confirmPin: 'abc124' }).reason,
      'PIN_MISMATCH',
      '两次新 PIN 不一致必须拦下'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abc123' }).reason,
      'PIN_MISMATCH',
      '漏填确认按不一致处理'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abc123 ', confirmPin: 'abc123' }).reason,
      'PIN_MISMATCH',
      '尾随空格不能被 trim 成一致'
    )
    // 格式与主进程 PIN_RE 同口径（6-12 位字母/数字）
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'ab', confirmPin: 'ab' }).reason,
      'PIN_FORMAT',
      '过短拦截'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abcdefghijklm', confirmPin: 'abcdefghijklm' }).reason,
      'PIN_FORMAT',
      '过 12 位拦截'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abc 123', confirmPin: 'abc 123' }).reason,
      'PIN_FORMAT',
      '含空格拦截'
    )
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: 'x', newPin: 'abc中文', confirmPin: 'abc中文' }).reason,
      'PIN_FORMAT',
      '中文拦截'
    )
    // 合法：产出 reset，恢复码原样透传（不做大小写/尾斜杠归一化——归一化只在主进程定义一次）
    const url = '  HTTPS://GitHub.com/BSCWDG/UMI-CLAW//  '
    const ok = editor.decideRecoveryAction({ recoveryCode: url, newPin: 'new456', confirmPin: 'new456' })
    assertEq(ok.action, 'reset', '合法输入产出 reset')
    assertEq(ok.recoveryCode, url, '恢复码原样交给主进程比对（UI 不归一化）')
    assertEq(ok.pin, 'new456', '新 PIN 透传')
    assertEq(
      editor.decideRecoveryAction({ recoveryCode: '随便填的恢复码', newPin: 'abc123', confirmPin: 'abc123' }).action,
      'reset',
      'UI 不判恢复码对错：任何非空恢复码都放行到主进程'
    )

    // 页面接线：恢复入口 + 真调 IPC + 旧文案移除 + 恢复密码提示指向项目地址
    const vueCode = stripComments(read('plugins/marketing/ui/pages/PromptCenter.vue'))
    assert(/忘记 PIN/.test(vueCode), '编辑锁弹窗要有「忘记 PIN？」入口')
    assert(!/没有自助找回入口/.test(vueCode), '旧文案「没有自助找回入口」必须改掉')
    assert(/decideRecoveryAction\(/.test(vueCode), '恢复区提交必须经 decideRecoveryAction 纯逻辑')
    assert(/prompt\.lockRecover\(/.test(vueCode), '恢复区必须真实调用 lockRecover 通道')
    assert(/recoveryCode:\s*decision\.recoveryCode/.test(vueCode), '恢复码必须取自纯函数决策结果')
    assert(/pin:\s*decision\.pin/.test(vueCode), '新 PIN 必须取自纯函数决策结果')
    assert(/https:\/\/github\.com\/bscwdg\/umi-claw/.test(vueCode), '恢复密码提示必须指向项目地址')
    assert(/v-model="lockDialog\.recoveryCode"/.test(vueCode), '恢复码是真输入框')
    assert(/v-model="lockDialog\.recoverPin"/.test(vueCode), '新 PIN 是真输入框')
    assert(/v-model="lockDialog\.recoverConfirmPin"/.test(vueCode), '新 PIN 有二次确认输入框')
    assert(/prompt-recovery-mismatch/.test(vueCode), '恢复码错误按 reason 分支提示（不靠 message 文案）')
    assert(!/window\.(confirm|alert)\s*\(/.test(vueCode), '恢复流程同样禁止 window.confirm/alert')

    // 主进程静态锁：通道名、恢复码常量、timingSafeEqual 比对
    const promptIpc = stripComments(read('plugins/marketing/main/ipc/prompt.ts'))
    assert(
      /lockRecover:\s*'marketing:prompt:lock:recover'/.test(promptIpc),
      'prompt.ts 必须注册 marketing:prompt:lock:recover 通道'
    )
    assert(/resetPinWithRecovery\(/.test(promptIpc), '通道必须调 lock.resetPinWithRecovery')
    // 去注释后再断言：注释里的 timingSafeEqual / reason 不能把变异实现（=== 或改 reason）放绿
    const lockSrc = stripComments(read('plugins/marketing/main/ipc/promptLock.ts'))
    assert(
      /PROMPT_LOCK_RECOVERY_CODE\s*=\s*'https:\/\/github\.com\/bscwdg\/umi-claw'/.test(lockSrc),
      '恢复码常量必须是项目地址'
    )
    assert(
      /function recoveryCodeMatches\([\s\S]{0,400}?timingSafeEqual/.test(lockSrc),
      '恢复码比对函数体必须用 timingSafeEqual（防注释/其它函数满足）'
    )
    assert(
      /function resetPinWithRecovery\([\s\S]{0,1400}?prompt-recovery-mismatch/.test(lockSrc),
      '重置函数体内必须定义错码 reason'
    )
    assert(
      /if \(!\(await isLocked\(\)\)\)[\s\S]{0,200}?prompt-not-locked/.test(lockSrc),
      '未上锁时必须拒绝恢复重置（不能静默上锁）'
    )
    // UI 契约：恢复入口/表单只在已锁时出现；成功分支先判失败再关窗并清明文
    assert(
      /v-if="lock\.locked"[\s\S]{0,160}?class="pc-recover-entry"/.test(vueCode),
      '恢复入口只在已锁时渲染'
    )
    assert(
      /v-if="lock\.locked && lockDialog\.recoverOpen"[\s\S]{0,160}?class="pc-recover-form"/.test(vueCode),
      '恢复表单只在已锁且展开时渲染'
    )
    assert(
      /function doRecoveryReset\([\s\S]{0,1600}?if \(!res\?\.ok\)[\s\S]{0,900}?return[\s\S]{0,400}?lockDialog\.open = false/.test(vueCode),
      '失败分支必须先 return，不能被关窗逻辑绕过'
    )
    assert(
      /lockDialog\.open = false[\s\S]{0,300}?lockDialog\.recoveryCode = ''/.test(vueCode),
      '成功后要清掉明文恢复码'
    )
    assert(
      /lockDialog\.recoverPin = ''/.test(vueCode) && /lockDialog\.recoverConfirmPin = ''/.test(vueCode),
      '成功后要同时清掉明文新 PIN（不能只清恢复码）'
    )
    assert(
      /lockDialog\.currentPin = ''/.test(vueCode) &&
        /lockDialog\.newPin = ''/.test(vueCode) &&
        /lockDialog\.confirmPin = ''/.test(vueCode),
      '成功后常规 PIN 字段也要清空（切恢复区前可能填过）'
    )
    // 恢复区展开时必须隐藏常规改 PIN 表单（两个「新 PIN」同屏易填错）
    assert(
      /v-if="!lockDialog\.recoverOpen"[\s\S]{0,400}?v-model="lockDialog\.newPin"/.test(vueCode),
      '恢复区展开时要隐藏常规新 PIN 表单'
    )

    // preload 桥（Lead 统一接线）：通道 + 入参形状（去注释后断言，注释不能假绿）
    const preload = stripComments(read('electron/preload/index.ts'))
    assert(/marketing:prompt:lock:recover/.test(preload), 'preload 注册 lock:recover 通道')
    assert(
      /lockRecover:\s*\(input: \{ recoveryCode: string; pin: string \}\)/.test(preload),
      'preload lockRecover 入参含 recoveryCode/pin'
    )
    return '恢复决策各分支正确，页面/通道/preload 静态契约齐全 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('SETUP', '脚本前置（模块打包与加载）', () => {
    throw e
  })
}

const result = r.toJSON({ bundle: editorPath })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-prompt-editor.json'), result)
console.log('结果已写入 test/accept-result-prompt-editor.json')
process.exit(ok ? 0 : 1)
