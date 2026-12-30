// test/ui.accept.mjs —— UI 层验收（真源码组件级）
//
// 目标：补上「typecheck/build 只证明能编译」的证据缺口——
// 用**真 .vue 源码** + **真 preload 桥**，在 Node 侧真挂载页面，断言：
//   U1 preload 桥面完整（17 个 work 命名空间 + 流式订阅 + 信封解包语义）
//   U2 今日页挂载：调 work:today:get，渲染出问候/待办/记录
//   U3 工作记录页挂载：调 matters.list + records.list，渲染出记录与来源标记
//   U4 报告页挂载：调 reports.list，渲染出报告行与状态徽标
//   U5 工具箱页挂载：调 tools.list，渲染出六个工具
//   U6 工作设置页挂载：调 profile.get + reminder.isEnabled×2 + wizard.status，
//      渲染出完整度与提醒开关状态
//   U7 Context 页挂载：调 context.snapshot，渲染出资料组成与 dropped
//   U8 向导弹窗挂载：调 wizard.status，渲染工作画像必过页（协议/须知已由各自闸门处理）
//   U9 挂载全程无 Vue 警告（能抓到模板引用不存在字段这类真 bug）
//   U10 流式归并（useWorkStream）：chunk 累积 / done 收口 / 早期 chunk 缓冲
//   U15 OpenClaw 当日总结（v0.18 桥接式）：今日页手动按钮立刻出结果 / 状态一句话 /
//       设置页开关落库 + 连点防抖
//
// 机制：@vue/compiler-sfc 编译真 SFC → esbuild 打包（vue 共享实例）→
//       vue createRenderer 造对象树宿主真挂载 → 注入 window.api 响应。
//
// 用法：node test/ui.accept.mjs（npm run accept:ui）

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson, __dirname, repoRoot, domainUiSrc, waitFor } from './_lib.mjs'
import { parse as parseTemplate } from '@vue/compiler-dom'
import {
  writeStubs, compileVuePage, importPreloadApi, mountPage, esbuildBundle,
  collectRendererChannels, loadWorkIpcChannels, serialize
} from './_ui.mjs'

const r = new Recorder('UI · work 域页面组件级验收')
const stubs = writeStubs()

/** Phase 2 装箱后，工作域页面在 plugins/work/renderer/pages/；统一在这里解析路径 */
const WORK_UI_PREFIX = 'PLUGIN_UI_WORK/'
function resolvePage(file) {
  return file.startsWith(WORK_UI_PREFIX)
    ? domainUiSrc('work', 'pages/' + file.slice(WORK_UI_PREFIX.length))
    : file
}

/** 注入 IPC 响应：channel → 值或 (…args) => 值；同时清空上一轮的调用记录 */
function setIpc(map) {
  globalThis.__ipcResponses = map
  globalThis.__invokes = []
}
/** 记录到的调用 */
function calls() {
  const st = globalThis.__invokes
  return Array.isArray(st) ? st : []
}

let api = null

try {
  // ── U1 真 preload 桥面 ──
  await r.check('U1', '真 preload 桥：17 个 work 命名空间 + 流式订阅 + 信封解包', async () => {
    api = await importPreloadApi({ electronStub: stubs.electronStub, toolkitStub: stubs.toolkitStub })
    const expected = [
      'stream', 'gateway', 'profile', 'matters', 'todos', 'records', 'context',
      'today', 'router', 'reports', 'qa', 'tools', 'knowledge', 'wizard', 'notice',
      'reminder', 'openclawSummary'
    ]
    const missing = expected.filter((k) => !api.work[k])
    assertEq(missing.length, 0, `缺命名空间: ${missing.join(',')}`)
    for (const fn of ['onChunk', 'onDone', 'onError', 'removeAll']) {
      assertEq(typeof api.work.stream[fn], 'function', `stream.${fn}`)
    }
    // 信封解包：成功取 data；失败抛带 code 的错误（不是返回 {ok:false}）
    setIpc({ 'work:profile:get': { profile: { id: 'default' }, completeness: { percent: 0 } } })
    const okVal = await api.work.profile.get()
    assertEq(okVal.profile.id, 'default', '成功解包 data')

    setIpc({ 'work:profile:get': { ok: false, error: { code: 'NOT_FOUND', message: 'x' } } })
    let threw = null
    try { await api.work.profile.get() } catch (e) { threw = e }
    assert(threw, '失败要抛错')
    assertEq(threw.code, 'NOT_FOUND', '抛出的错误带 code（渲染端按 code 分支）')
    return `${expected.length} 命名空间 + 解包语义 ✓`
  })

  // ── 挂载辅助 ──
  async function mount(file, outName, ipcMap, compileOpts = {}) {
    setIpc(ipcMap)
    const bundle = compileVuePage(resolvePage(file), outName, {
    routerStub: stubs.routerStub,
    ...compileOpts
  })
    const mod = await import(pathToFileURL(bundle).href)
    const res = await mountPage(mod.default, { api })
    if (res.mountError) throw new Error('挂载异常: ' + res.mountError.message)
    return res
  }

  // ── U2 今日页 ──
  await r.check('U2', '今日页挂载：调 today.get，渲染问候/待办/记录', async () => {
    const res = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today', {
      'work:today:get': {
        date: '2026-09-23', weekday: 3, greeting: '早上好',
        todos: [
          { id: 't1', title: '写周报', dueDate: '2026-09-23', matterId: null, source: 'manual', overdue: false },
          { id: 't2', title: '遗留事项', dueDate: '2026-09-20', matterId: null, source: 'manual', overdue: true }
        ],
        candidateTodos: [], records: [
          { id: 'r1', content: '完成方案第二版', occurredTime: '09:30', matterId: null }
        ],
        candidateRecords: [],
        report: { exists: false, reportId: null, status: null, canGenerate: false },
        counts: { todos: 2, candidateTodos: 0, records: 1, candidateRecords: 0 }
      }
    })
    const called = calls().map((c) => c.channel)
    assert(called.includes('work:today:get'), `应调 today.get（实际 ${called.join(',')}）`)
    assert(res.html.includes('早上好'), '渲染问候')
    assert(res.html.includes('写周报'), '渲染待办标题')
    assert(res.html.includes('遗留事项'), '渲染逾期待办')
    assert(res.html.includes('完成方案第二版'), '渲染今日记录')
    assert(res.html.includes('09:30'), '渲染记录时间')
    assert(res.html.includes('逾期'), '逾期徽标')
    return '今日页渲染 ✓'
  })

  // ── U3 工作记录页 ──
  await r.check('U3', '工作记录页挂载：调 matters.list + records.list，渲染来源/事项', async () => {
    const res = await mount('PLUGIN_UI_WORK/RecordsPage.vue', 'ui-records', {
      'work:matters:list': [
        { id: 'm1', name: 'Q3活动', status: 'active', color: '#F59E0B', created_at: 1, updated_at: 1 }
      ],
      'work:records:list': [
        {
          id: 'r1', content: '召开 Q3 启动会', occurred_date: '2026-09-23', occurred_time: '14:00',
          source: 'manual', source_ref: null, status: 'confirmed', matter_id: 'm1',
          confirmed_at: 1, filtered_reason: null, created_at: 1, updated_at: 1
        }
      ]
    })
    const called = calls().map((c) => c.channel)
    assert(called.includes('work:matters:list'), '应调 matters.list')
    assert(called.includes('work:records:list'), '应调 records.list')
    assert(res.html.includes('召开 Q3 启动会'), '渲染记录内容')
    assert(res.html.includes('Q3活动'), '渲染事项名（关联成功）')
    assert(res.html.includes('手动'), '渲染来源标记')
    assert(res.html.includes('14:00'), '渲染时间')
    return '记录页渲染 ✓'
  })

  // ── U13 删除工作记录二次确认 ──
  await r.check('U13', '删除工作记录 / 事项均二次确认：同一 ConfirmDialog，先弹窗后删除', async () => {
    const res = await mount(
      'PLUGIN_UI_WORK/RecordsPage.vue',
      'ui-records-del',
      {
        'work:matters:list': [
          { id: 'm1', name: 'Q3活动', status: 'active', color: '#F59E0B', created_at: 1, updated_at: 1 }
        ],
        'work:records:list': [
          {
            id: 'r1', content: '召开 Q3 启动会', occurred_date: '2026-09-23', occurred_time: '14:00',
            source: 'manual', source_ref: null, status: 'confirmed', matter_id: 'm1',
            confirmed_at: 1, filtered_reason: null, created_at: 1, updated_at: 1
          }
        ],
        'work:records:delete': null,
        'work:matters:delete': null
      },
      { realComponents: ['ConfirmDialog.vue'] }
    )
    const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((s) => setTimeout(s, 0)) }
    const allButtons = (root) => {
      const out = []
      const rec = (n) => {
        if (n.tag === 'button') out.push(n)
        for (const c of n.children ?? []) rec(c)
      }
      rec(root)
      return out
    }
    const btnText = (n) =>
      n.children.map((c) => (c.tag === '#text' ? c.text ?? '' : '')).join('').trim()
    const flush = async () => { await ticks() }

    // 点记录行的「删除」：只弹确认框，不产生删除调用
    let delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(delBtns.length, 1, '初始只有记录行一个删除按钮')
    delBtns[0].props.onClick()
    await flush()
    let deletes = calls().filter((c) => c.channel === 'work:records:delete')
    assertEq(deletes.length, 0, '弹窗阶段不得删除')
    const dom = serialize(res.root)
    assert(dom.includes('删除这条工作记录？'), '应显示确认弹窗')
    assert(dom.includes('召开 Q3 启动会'), '弹窗应点名要删的记录')

    // 取消：不删，弹窗关闭（关闭是异步渲染，固定 flush 次数在重负载下会读早）
    allButtons(res.root).find((b) => btnText(b) === '取消')?.props.onClick()
    await flush()
    assertEq(calls().filter((c) => c.channel === 'work:records:delete').length, 0, '取消不删除')
    await waitFor(() => !serialize(res.root).includes('删除这条工作记录？'), {
      timeout: 2000,
      label: 'U13 取消后弹窗关闭'
    })
    assert(!serialize(res.root).includes('删除这条工作记录？'), '取消后弹窗关闭')

    // 重新点删除 → 弹窗内确认：真正删除，带上记录 id
    delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(delBtns.length, 1, '取消后只剩记录行删除按钮')
    delBtns[0].props.onClick()
    await flush()
    // 打开弹窗同样是异步渲染：等标题出现再数按钮
    await waitFor(() => serialize(res.root).includes('删除这条工作记录？'), {
      timeout: 2000,
      label: 'U13 重新打开确认弹窗'
    })
    // 弹窗内的「删除」是此刻第二个同名按钮
    delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(delBtns.length, 2, '弹窗确认按钮出现')
    delBtns[1].props.onClick()
    await flush()
    deletes = calls().filter((c) => c.channel === 'work:records:delete')
    assertEq(deletes.length, 1, '确认后只删一次')
    assertEq(deletes[0].args[0], 'r1', '删除应带上记录 id')

    // 同一个弹窗实例兼管「事项删除」：先展开默认折叠的事项面板
    allButtons(res.root).find((b) => btnText(b) === '管理事项')?.props.onClick()
    await flush()
    let rowDels = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(rowDels.length, 2, '展开后：事项行 + 记录行各一个删除按钮')
    rowDels[0].props.onClick() // 事项区在记录区之前
    await flush()
    await waitFor(() => serialize(res.root).includes('删除这个事项？'), {
      timeout: 2000,
      label: 'U13 事项确认弹窗打开'
    })
    assertEq(calls().filter((c) => c.channel === 'work:matters:delete').length, 0, '事项弹窗阶段不得删除')
    const matterDom = serialize(res.root)
    assert(matterDom.includes('删除这个事项？'), '事项确认弹窗标题')
    assert(matterDom.includes('Q3活动'), '弹窗应点名要删的事项')
    assert(matterDom.includes('工作记录会保留'), '应说明记录保留、仅解绑')

    // 弹窗内的「删除」排在两个行按钮之后
    rowDels = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(rowDels.length, 3, '事项弹窗确认按钮出现')
    rowDels[2].props.onClick()
    await flush()
    const matterDeletes = calls().filter((c) => c.channel === 'work:matters:delete')
    assertEq(matterDeletes.length, 1, '确认后事项只删一次')
    assertEq(matterDeletes[0].args[0], 'm1', '删除应带上事项 id')
    assertEq(calls().filter((c) => c.channel === 'work:records:delete').length, 1, '记录删除数不被事项操作影响')

    return '记录：弹窗不删·取消不删·确认带 id；事项：同一弹窗同口径 ✓'
  })

  // ── U14 删除知识资料二次确认 ──
  await r.check('U14', '删除知识资料二次确认：全系统一的 ConfirmDialog，先弹窗后删除', async () => {
    const res = await mount(
      'PLUGIN_UI_WORK/KnowledgePage.vue',
      'ui-knowledge-del',
      {
        'work:knowledge:list': [
          {
            id: 'k1', title: '报销制度', type: 'text',
            content: '每月 5 号前提交报销单', status: 'ready', source_name: null
          }
        ],
        'work:knowledge:delete': null
      },
      { realComponents: ['ConfirmDialog.vue'] }
    )
    const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((s) => setTimeout(s, 0)) }
    const allButtons = (root) => {
      const out = []
      const rec = (n) => {
        if (n.tag === 'button') out.push(n)
        for (const c of n.children ?? []) rec(c)
      }
      rec(root)
      return out
    }
    const btnText = (n) =>
      n.children.map((c) => (c.tag === '#text' ? c.text ?? '' : '')).join('').trim()
    const flush = async () => { await ticks() }

    // 点行内删除：只弹窗
    let delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(delBtns.length, 1, '初始只有行内一个删除按钮')
    delBtns[0].props.onClick()
    await flush()
    assertEq(calls().filter((c) => c.channel === 'work:knowledge:delete').length, 0, '弹窗阶段不得删除')
    const dom = serialize(res.root)
    assert(dom.includes('删除这条知识资料？'), '应显示确认弹窗')
    assert(dom.includes('报销制度'), '弹窗应点名要删的资料')

    // 取消不删（关闭是异步渲染，重负载下固定 flush 次数会读早）
    allButtons(res.root).find((b) => btnText(b) === '取消')?.props.onClick()
    await flush()
    await waitFor(() => !serialize(res.root).includes('删除这条知识资料？'), {
      timeout: 2000,
      label: 'U14 取消后弹窗关闭'
    })
    assert(!serialize(res.root).includes('删除这条知识资料？'), '取消后弹窗关闭')

    // 确认才删，带知识 id
    delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    delBtns[0].props.onClick()
    await flush()
    await waitFor(() => serialize(res.root).includes('删除这条知识资料？'), {
      timeout: 2000,
      label: 'U14 重新打开确认弹窗'
    })
    delBtns = allButtons(res.root).filter((b) => btnText(b) === '删除')
    assertEq(delBtns.length, 2, '弹窗确认按钮出现')
    delBtns[1].props.onClick()
    await flush()
    const deletes = calls().filter((c) => c.channel === 'work:knowledge:delete')
    assertEq(deletes.length, 1, '确认后只删一次')
    assertEq(deletes[0].args[0], 'k1', '删除应带上资料 id')

    return '知识资料：弹窗不删 · 取消不删 · 确认才删且带 id ✓'
  })

  // ── U4 报告页 ──
  await r.check('U4', '报告页挂载：调 reports.list，默认选中今天，渲染报告行与状态', async () => {
    const pad = (n) => String(n).padStart(2, '0')
    const now = new Date()
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    const res = await mount('PLUGIN_UI_WORK/ReportsPage.vue', 'ui-reports', {
      'work:reports:list': [
        { id: 'p0', type: 'daily', period: today, status: 'draft', created_at: 0, updated_at: 0 },
        { id: 'p1', type: 'daily', period: '2026-09-23', status: 'confirmed', created_at: 1, updated_at: 1 },
        { id: 'p2', type: 'weekly', period: '2026-W39', status: 'draft', created_at: 2, updated_at: 2 }
      ],
      'work:reports:get': (id) => ({
        id, type: 'daily', period: today, status: 'draft',
        content: '', generation_context: null, versions: [], created_at: 0, updated_at: 0
      })
    })
    const called = calls().map((c) => c.channel)
    assert(called.includes('work:reports:list'), '应调 reports.list')
    assert(res.html.includes('2026-09-23'), '渲染日报期')
    assert(res.html.includes('2026-W39'), '渲染周报期')
    assert(res.html.includes('已确认'), '已确认徽标')
    assert(res.html.includes('草稿'), '草稿徽标')
    // 进来默认选中今天：自动 get 今天那行，右栏渲染它而不是空占位
    const getCall = calls().find((c) => c.channel === 'work:reports:get')
    assertEq(getCall?.args[0], 'p0', '应自动选中今天的日报')
    assert(res.html.includes(`日报 · ${today}`), '右栏渲染今天日报')
    return '报告页渲染 ✓'
  })

  // ── U5 工具箱页 ──
  await r.check('U5', '工具箱页挂载：调 tools.list，渲染六工具与类型标记', async () => {
    const res = await mount('PLUGIN_UI_WORK/ToolsPage.vue', 'ui-tools', {
      'work:tools:list': [
        { id: 'minutes', label: '会议纪要', kind: 'productive', needsSource: true, description: '长文本 → 纪要 + 待办' },
        { id: 'polish', label: '润色', kind: 'processing', needsSource: true, description: '改通顺/改语气' },
        { id: 'translate', label: '翻译', kind: 'processing', needsSource: true, description: '中英日互译' }
      ]
    })
    assert(calls().some((c) => c.channel === 'work:tools:list'), '应调 tools.list')
    assert(res.html.includes('会议纪要'), '渲染工具名')
    assert(res.html.includes('润色'), '渲染润色')
    assert(res.html.includes('产出型'), '产出型标记')
    assert(res.html.includes('加工型'), '加工型标记')
    return '工具箱页渲染 ✓'
  })

  // ── U6 设置页 ──
  await r.check('U6', '工作设置页挂载：profile + reminder.isEnabled×2 + wizard.status', async () => {
    const res = await mount('PLUGIN_UI_WORK/SettingsPage.vue', 'ui-settings', {
      'work:profile:get': {
        profile: {
          id: 'default', call_name: '小北', position: '产品经理', department: null,
          company: null, report_to: null, tone: null, report_style: null, industry: null,
          created_at: 1, updated_at: 1
        },
        completeness: { filled: 2, total: 6, percent: 33, missing: ['department', 'company', 'report_to', 'tone'] }
      },
      'work:reminder:isEnabled': (id) => (id === 'morning' ? true : false),
      'work:wizard:status': { consent: true, completed: true, oldDb: null, oldDbDecision: null },
      'work:notice:status': { agreed: true, agreedAt: 1790000000000 }
    })
    const called = calls().map((c) => c.channel)
    assert(called.includes('work:profile:get'), '应调 profile.get')
    assert(called.includes('work:reminder:isEnabled'), '应调 reminder.isEnabled（新通道）')
    assert(called.includes('work:wizard:status'), '应调 wizard.status')
    assert(called.includes('work:notice:status'), '应调 notice.status（工作须知卡）')
    assert(res.html.includes('33%'), '渲染完整度百分比')
    assert(res.html.includes('补上'), '渲染完整度引导（弱存在感）')
    assert(res.html.includes('产品经理'), '渲染画像字段')
    assert(res.html.includes('今日待办汇总'), '渲染 morning 提醒行')
    assert(res.html.includes('生成今日日报'), '渲染 report 提醒行')
    assert(res.html.includes('工作须知'), '渲染工作须知卡（不再是应用用户协议）')
    assert(res.html.includes('同意《工作须知》'), '已同意时反显须知同意时间')
    return '设置页渲染 ✓'
  })

  // ── U7 Context 页 ──
  await r.check('U7', 'Context 页挂载：调 context.snapshot，渲染资料组成与 dropped', async () => {
    const res = await mount('PLUGIN_UI_WORK/ContextPage.vue', 'ui-context2', {
      'work:context:snapshot': {
        scope: 'latest', builtAt: 1790000000000,
        memory_snapshot: {
          profileSummary: '产品经理 · 某公司',
          matters: [{ id: 'm1', name: 'Q3活动' }],
          todos: [{ id: 't1', title: '写周报', dueDate: '2026-09-23' }],
          records: [{ id: 'r1', occurredDate: '2026-09-23', content: '完成方案' }],
          knowledge: [{ id: 'k1', title: '活动SOP', type: 'faq', truncated: false }],
          historyCount: 2, retrievalMode: 'like',
          budget: { mode: 'full', usedTokens: 1200, budgetTokens: 4000, knowledgeIncluded: 1, knowledgeTotal: 3 }
        },
        inputs: { task: 'daily_report', query: null, conversationKey: 'ck1', anchorDate: null },
        dropped: [{ id: 'k9', title: '超长文档', section: 5, reason: 'over-budget' }]
      }
    })
    assert(calls().some((c) => c.channel === 'work:context:snapshot'), '应调 context.snapshot')
    assert(res.html.includes('daily_report'), '渲染任务')
    assert(res.html.includes('Q3活动'), '渲染事项')
    assert(res.html.includes('写周报'), '渲染待办')
    assert(res.html.includes('活动SOP'), '渲染知识库条目')
    assert(res.html.includes('超长文档'), '渲染 dropped 条目（留痕可见）')
    assert(res.html.includes('超预算'), '渲染裁剪原因')
    assert(!res.html.includes('prompt'), '不暴露 prompt 字样（B1）')
    return 'Context 页渲染 ✓'
  })

  // ── U8 向导弹窗 ──
  await r.check('U8', '向导弹窗挂载：调 wizard.status，从工作画像开始（协议/须知已由各自闸门处理）', async () => {
    const res = await mount('src/views/components/WizardModal.vue', 'ui-wizard', {
      'work:wizard:status': { consent: false, completed: false, oldDb: null, oldDbDecision: null }
    })
    assert(calls().some((c) => c.channel === 'work:wizard:status'), '应调 wizard.status')
    assert(res.html.includes('让 AI 认识你'), '渲染工作画像步（向导从第 0 步开始）')
    assert(!res.html.includes('资料默认仅保存在本地'), '向导不再重复展示协议/须知正文')
    assert(!res.html.includes('我已阅读并同意'), '向导不再有协议勾选（同意在各自闸门完成）')

    // 有旧库时第 0 步必须是「旧数据」（不再被已删除的 consent 步干扰步骤序）
    const res2 = await mount('src/views/components/WizardModal.vue', 'ui-wizard-olddb', {
      'work:wizard:status': { consent: true, completed: false, oldDb: { version: '2.0' }, oldDbDecision: null }
    })
    assert(res2.html.includes('检测到旧版本的数据'), '有旧库时向导第 0 步是旧数据')
    assert(res2.html.includes('旧数据'), '步骤指示包含「旧数据」')
    return '向导弹窗渲染 ✓'
  })

  // ── U9 无 Vue 警告/错误 ──
  await r.check('U9', '挂载全程无 Vue 警告/错误（模板引用错字段、指令钩子异常都会被抓到）', async () => {
    const res = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today2', {
      'work:today:get': {
        date: '2026-09-23', weekday: 3, greeting: '下午好',
        todos: [], candidateTodos: [], records: [], candidateRecords: [],
        report: { exists: false, reportId: null, status: null, canGenerate: false },
        counts: { todos: 0, candidateTodos: 0, records: 0, candidateRecords: 0 }
      }
    })
    // 不只抓 [Vue warn]：指令钩子/渲染期异常会以其他前缀打到 console.error
    const bad = res.warnings.filter((w) =>
      /\[Vue warn\]/.test(w) || /Unhandled error/.test(w) || /TypeError|ReferenceError/.test(w)
    )
    assertEq(bad.length, 0, `Vue 警告/错误: ${bad.slice(0, 3).join(' | ')}`)
    return '无 Vue 警告/错误 ✓'
  })

  // ── U10 流式归并 ──
  await r.check('U10', 'useWorkStream：早期 chunk 缓冲 / 累积 / done 收口', async () => {
    // 直接用真 composable 源码（esbuild 打包后 import）
    const bundle = esbuildBundle(
      repoRoot + '/plugins/work/ui/composables/useWorkStream.ts',
      'ui-stream.bundle.mjs',
      { externals: ['vue'] }
    )
    const { useWorkStream } = await import(pathToFileURL(bundle).href)

    // 装一个可控的流事件源
    const handlers = { chunk: [], done: [], error: [] }
    globalThis.window = {
      api: {
        work: {
          stream: {
            onChunk: (cb) => { handlers.chunk.push(cb); return () => {} },
            onDone: (cb) => { handlers.done.push(cb); return () => {} },
            onError: (cb) => { handlers.error.push(cb); return () => {} },
            removeAll: () => {}
          }
        }
      }
    }

    const s = useWorkStream()
    // bind 前先来一个 chunk（模拟 invoke 返回前的早期事件）
    handlers.chunk.forEach((cb) => cb({ runId: 'run1', index: 0, delta: '早' }))
    s.bind('run1')
    assertEq(s.text.value, '早', 'bind 时 flush 早期缓冲')
    handlers.chunk.forEach((cb) => cb({ runId: 'run1', index: 1, delta: '期' }))
    handlers.chunk.forEach((cb) => cb({ runId: 'run2', index: 0, delta: '别人的' }))
    assertEq(s.text.value, '早期', '只累积自己的 runId')
    handlers.done.forEach((cb) => cb({ runId: 'run1', chunks: 2, text: '早期完成', aborted: false }))
    const done = await s.done
    assertEq(done.text, '早期完成', 'done 收口用最终文本')
    assertEq(s.running.value, false, 'done 后 running=false')
    assertEq(s.aborted.value, false, '未中止')
    return '流式归并 ✓'
  })

  // ── U11 通道对齐（mock IPC 测不出的 bug 类型） ──
  //
  // 渲染端调的通道名 vs 主进程真注册的通道名。两者不一致时，mock 验收全绿、
  // typecheck/build 也全绿，但真机一调就报「No handler registered」——
  // 本用例把两边真实集合拉出来对齐。
  await r.check('U11', '通道对齐：渲染端发的通道全部有主进程 handler（反向无孤儿）', async () => {
    // 渲染端：真 preload 桥，逐个叶子函数真调一次，收集实际发出的通道
    globalThis.__invokes = []
    globalThis.__onChannels = []
    setIpc({})
    const { invoked, subscribed } = await collectRendererChannels(api)

    // 主进程：真 ipc/work.ts 注册，收集真实 handler 集合
    globalThis.__handlers = new Map()
    const { registered } = await loadWorkIpcChannels({ electronStub: stubs.electronStub })

    assert(invoked.length >= 55, `渲染端应发出 55+ 通道（实际 ${invoked.length}）`)
    assert(registered.length >= 55, `主进程应注册 55+ handler（实际 ${registered.length}）`)

    // 正向：渲染端会发的，主进程必须都有 handler
    const missing = invoked.filter((ch) => !registered.includes(ch))
    assertEq(missing.length, 0, `渲染端发但主进程未注册: ${missing.join(', ')}`)

    // 订阅通道：主进程推送的必须与渲染端订阅的一致
    for (const ch of ['work:stream:chunk', 'work:stream:done', 'work:stream:error']) {
      assert(subscribed.includes(ch), `渲染端应订阅 ${ch}（实际订阅: ${subscribed.join(',')}）`)
    }

    // 反向：主进程注册的 handler，渲染端应都能触达（防「注册了但没人用」的孤儿通道）
    //
    // Phase 4 起 gateway 面**按域拆分**：宿主只注册 work:gateway:*，
    // marketing:gateway:* 由营销插件在自己的通道租约下注册（停用即摘）。
    // 本套件只加载 work 域 IPC，所以营销通道不应出现在这里（否则说明宿主又代劳了）。
    const marketingGatewayChannels = ['marketing:gateway:status', 'marketing:gateway:ensureReady']
    for (const ch of marketingGatewayChannels) {
      assert(
        !registered.includes(ch),
        `宿主不应再注册 ${ch}（Phase 4 起归营销插件，见 plugin.accept P48）`
      )
    }
    const orphan = registered.filter((ch) => !invoked.includes(ch))
    assertEq(orphan.length, 0, `主进程注册但渲染端无法触达（孤儿）: ${orphan.join(', ')}`)

    return `渲染端 ${invoked.length} 通道 = 主进程 ${registered.length} handler，全对齐 ✓`
  })

  // ── 宿主节点遍历辅助（交互断言用） ──
  function* walk(node) {
    if (!node) return
    yield node
    for (const c of node.children ?? []) yield* walk(c)
  }
  function findTag(root, tag, pred) {
    for (const n of walk(root)) {
      if (n.tag === tag && (!pred || pred(n))) return n
    }
    return null
  }
  function findButton(root, text) {
    for (const n of walk(root)) {
      const label = (n.children ?? []).map((c) => c.text ?? '').join('')
      if (n.tag === 'button' && label.includes(text)) return n
    }
    return null
  }
  const flushTicks = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((s) => setTimeout(s, 0))
  }
  /** epoch ms → datetime-local 控件值（本地时区 YYYY-MM-DDTHH:mm） */
  const toLocalInput = (ts) => {
    const d = new Date(ts)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
  }

  // ── U12 今日页交互 ──
  await r.check('U12', '今日页交互：回车只建待办不跳页 · 问答带原文 · 到点提醒带时间 · 外发未就绪仍调度并给入口', async () => {
    const emptyToday = {
      date: '2026-09-24', weekday: 3, greeting: '早上好',
      todos: [], candidateTodos: [], records: [], candidateRecords: [],
      report: { exists: false, reportId: null, status: null, canGenerate: false },
      counts: { todos: 0, candidateTodos: 0, records: 0, candidateRecords: 0 }
    }
    const res = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today-interact', {
      'work:today:get': emptyToday,
      // 新口径：外发就绪 = 总开关开 + 通道与目标配齐（关着时页面不调度，见第 5 步）
      'work:reminder:getPushConfig': {
        enabled: true, channel: 'feishu', fallbackChannel: null, target: 'u1', fallbackTarget: null
      },
      'work:router:route': (text) => ({ target: 'qa', reason: '兜底', longText: false, text, draft: null }),
      'work:todos:create': null
    })
    globalThis.__routerPushes = []

    const quickInput = findTag(res.root, 'input', (n) => String(n.props.placeholder ?? '').includes('加个待办'))

    // 1) 输入 + 选到期时间 + 回车：只建待办、不跳页（router 判成 qa 也一样）
    quickInput.value = '明天要交方案'
    quickInput.listeners.input[0]({ target: quickInput })
    const dueInput = findTag(res.root, 'input', (n) => n.props.type === 'datetime-local')
    dueInput.value = '2026-09-24T18:00'
    dueInput.listeners.input[0]({ target: dueInput })
    quickInput.props.onKeydown({ key: 'Enter' })
    await flushTicks()
    const creates = calls().filter((c) => c.channel === 'work:todos:create')
    assertEq(creates.length, 1, '回车应调 todos.create')
    assertEq(creates[0].args[0].title, '明天要交方案', '标题为原文')
    assertEq(
      creates[0].args[0].dueAt,
      new Date('2026-09-24T18:00').getTime(),
      'create 携带精确到期时刻'
    )
    assertEq(creates[0].args[0].dueDate, '2026-09-24', '到期日与时刻同步')
    assertEq(globalThis.__routerPushes.length, 0, '回车不产生任何导航')

    // 2) 独立问答按钮：原文带过去作为问题
    quickInput.value = '这个需求怎么做'
    quickInput.listeners.input[0]({ target: quickInput })
    findButton(res.root, '去工作问答').props.onClick()
    assertEq(globalThis.__routerPushes.length, 1, '问答按钮只跳一次')
    assertEq(globalThis.__routerPushes[0].path, '/work/qa', '跳工作问答')
    assertEq(globalThis.__routerPushes[0].query.q, '这个需求怎么做', '原文带过去作为问题')

    // 3) 勾选到点提醒 + 选时间：create 携带 remindAt
    const pushBox = findTag(res.root, 'input', (n) => n.props.type === 'checkbox')
    pushBox.props.onChange({ target: { checked: true } })
    await flushTicks(2)
    // 此刻有两个 datetime-local：到期（恒在）+ 外发（勾选后出现），外发是第二个
    const timeInputs = []
    for (const n of walk(res.root)) {
      if (n.tag === 'input' && n.props.type === 'datetime-local') timeInputs.push(n)
    }
    assertEq(timeInputs.length, 2, '勾选后应有到期 + 外发两个时间输入')
    const timeInput = timeInputs[1]
    // 提醒时间必须晚于「现在」（页面口径：ts <= Date.now() 视为「已过」→ 不带 remindAt），
    // 故取相对时间；写死日期会让本用例随日历过期而必挂
    const remindLocal = toLocalInput(Date.now() + 60 * 60 * 1000)
    timeInput.value = remindLocal
    timeInput.listeners.input[0]({ target: timeInput })
    quickInput.value = '提醒客户回款'
    quickInput.listeners.input[0]({ target: quickInput })
    quickInput.props.onKeydown({ key: 'Enter' })
    await flushTicks()
    const scheduled = calls().filter((c) => c.channel === 'work:todos:create')
    assertEq(scheduled.length, 2, '第二次建待办')
    assertEq(
      scheduled[1].args[0].remindAt,
      new Date(remindLocal).getTime(),
      '勾选到点提醒后 create 携带提醒时间戳'
    )

    // 4) 渠道未配置：弱提示 + 去工作设置外发段落
    const res2 = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today-nopush', {
      'work:today:get': emptyToday,
      'work:reminder:getPushConfig': {
        enabled: false, channel: null, fallbackChannel: null, target: null, fallbackTarget: null
      }
    })
    const box2 = findTag(res2.root, 'input', (n) => n.props.type === 'checkbox')
    box2.props.onChange({ target: { checked: true } })
    await flushTicks(2)
    assert(serialize(res2.root).includes('未配置外发渠道'), '渠道未配置时显示提示')
    findButton(res2.root, '去配置').props.onClick()
    assertEq(globalThis.__routerPushes.at(-1), '/work/settings#push', '去配置直达工作设置外发段落')

    // 5) 通道配好但**外发总开关关着**（v0.17 口径）：提示「外发开关未开启」+ 去开启入口，
    //    但**照样调度**——到点本机通知必达，总开关只管外发（与主进程同口径）
    const res3 = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today-pushoff', {
      'work:today:get': emptyToday,
      'work:reminder:getPushConfig': {
        enabled: false, channel: 'feishu', fallbackChannel: null, target: 'u1', fallbackTarget: null
      },
      'work:router:route': (text) => ({
        target: 'todo_extract', reason: '待办', longText: false, text, draft: null
      }),
      'work:todos:create': null
    })
    const box3 = findTag(res3.root, 'input', (n) => n.props.type === 'checkbox')
    box3.props.onChange({ target: { checked: true } })
    await flushTicks(2)
    assert(serialize(res3.root).includes('外发开关未开启'), '总开关关着时提示「外发开关未开启」')
    assert(findButton(res3.root, '去开启') !== null, '给「去开启」入口（不是「去配置」）')
    findButton(res3.root, '去开启').props.onClick()
    assertEq(globalThis.__routerPushes.at(-1), '/work/settings#push', '去开启同样直达外发段落')

    const times3 = []
    for (const n of walk(res3.root)) {
      if (n.tag === 'input' && n.props.type === 'datetime-local') times3.push(n)
    }
    assertEq(times3.length, 2, '勾选后应有到期 + 提醒两个时间输入')
    times3[0].value = toLocalInput(Date.now() + 30 * 60 * 1000)
    times3[0].listeners.input[0]({ target: times3[0] })
    times3[1].value = toLocalInput(Date.now() + 60 * 60 * 1000)
    times3[1].listeners.input[0]({ target: times3[1] })
    const qi3 = findTag(res3.root, 'input', (n) => String(n.props.placeholder ?? '').includes('加个待办'))
    qi3.value = '开关关着也要记下来'
    qi3.listeners.input[0]({ target: qi3 })
    qi3.props.onKeydown({ key: 'Enter' })
    await flushTicks()
    const created3 = calls().filter((c) => c.channel === 'work:todos:create')
    assertEq(created3.length, 1, '待办本身照建（提醒选项不阻断记录）')
    assertEq(
      created3[0].args[0].remindAt,
      new Date(times3[1].value).getTime(),
      '外发未就绪也照样调度（到点本机通知必达，总开关只管外发）'
    )
    assertEq(created3[0].args[0].title, '开关关着也要记下来', '标题为原文')

    return '回车只建待办 · 问答带文跳转 · 提醒带时间 · 外发未就绪仍调度且给入口 ✓'
  })

  // ── U15 OpenClaw 当日总结（v0.18 桥接式）──
  await r.check('U15', 'OpenClaw 当日总结：手动按钮立刻出结果 · 状态一句话 · 设置页开关落库 + 连点防抖', async () => {
    const emptyToday = {
      date: '2026-09-28', weekday: 1, greeting: '早上好',
      todos: [], candidateTodos: [], records: [], candidateRecords: [],
      report: { exists: false, reportId: null, status: null, canGenerate: false },
      counts: { todos: 0, candidateTodos: 0, records: 0, candidateRecords: 0 }
    }
    const pushOff = {
      enabled: false, channel: null, fallbackChannel: null, target: null, fallbackTarget: null
    }
    const noStatus = {
      enabled: false, date: '2026-09-28', attempts: 0, autoDone: false,
      lastAt: null, lastTrigger: null, lastStatus: null, lastMessage: null, lastProposed: 0
    }

    // 1) 今日页：按钮**永远在**（不受自动开关影响），点击 → runToday → 刷新列表 + 状态一句话
    const res = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today-summary', {
      'work:today:get': emptyToday,
      'work:reminder:getPushConfig': pushOff,
      'work:openclaw-summary:getStatus': noStatus,
      'work:openclaw-summary:runToday': {
        date: '2026-09-28', proposed: 2, duplicates: 0, filtered: 0, empty: false,
        candidateIds: ['c1', 'c2']
      }
    })
    assert(calls().some((c) => c.channel === 'work:openclaw-summary:getStatus'), '进页应读总结状态')
    const btn = findButton(res.root, '让 OpenClaw 总结今天')
    assert(btn !== null, '今日页应有「立刻总结」按钮')
    assert(!serialize(res.root).includes('上次总结失败'), '没有历史记录时不该占版面')
    btn.props.onClick()
    await flushTicks()
    const runs = calls().filter((c) => c.channel === 'work:openclaw-summary:runToday')
    assertEq(runs.length, 1, '点击调一次 runToday')
    assertEq(runs[0].args.length, 0, '手动通道不带入参（一律按手动计，不占自动预算）')
    assertEq(
      calls().filter((c) => c.channel === 'work:today:get').length,
      2,
      'proposed>0 → 刷新列表（新候选立刻可见）'
    )
    assert(serialize(res.root).includes('新增 2 条待确认记录'), '成功后状态行给出结果')

    // 2) 失败态：状态行点名原因 + 提示可重试；再点一次仍能重跑
    const res2 = await mount('PLUGIN_UI_WORK/TodayPage.vue', 'ui-today-summary-fail', {
      'work:today:get': emptyToday,
      'work:reminder:getPushConfig': pushOff,
      'work:openclaw-summary:getStatus': {
        ...noStatus,
        attempts: 3, lastAt: 1790000000000, lastTrigger: 'auto',
        lastStatus: 'error', lastMessage: '网关未就绪'
      },
      'work:openclaw-summary:runToday': { ok: false, error: { code: 'OPENCLAW_NOT_READY', message: '网关未就绪' } }
    })
    await flushTicks()
    const html2 = serialize(res2.root)
    assert(html2.includes('上次总结失败'), '自动失败要在页面上看得见')
    assert(html2.includes('网关未就绪'), '失败原因要点名（不能只显示「失败」）')
    assert(html2.includes('重试'), '要告诉用户可以手动重试')
    // 自动预算耗尽后手动仍可用：按钮不 disabled，点了照样发请求（错误走 toast，不炸页面）
    const btn2 = findButton(res2.root, '让 OpenClaw 总结今天')
    assert(btn2 !== null && btn2.props.disabled !== true, '手动按钮不受自动预算约束')
    btn2.props.onClick()
    await flushTicks()
    assertEq(
      calls().filter((c) => c.channel === 'work:openclaw-summary:runToday').length,
      1,
      '失败后手动再点仍会发一次请求'
    )

    // 3) 设置页开关：change → setAutoEnabled；连点只落一次（并发防抖）
    const res3 = await mount('PLUGIN_UI_WORK/SettingsPage.vue', 'ui-settings-summary', {
      'work:profile:get': {
        profile: { id: 'default', call_name: '小北' },
        completeness: { filled: 1, total: 6, percent: 17, missing: [] }
      },
      'work:reminder:isEnabled': () => false,
      'work:reminder:setEnabled': { enabled: false },
      // 提醒/外发面要给全：缺一个 loadReminders 就中途抛错、push 停在 null，
      // 之后任何一次重渲染都会炸在 push.enabled
      'work:reminder:getTimes': { morning: { hour: 9, minute: 0 }, report: { hour: 18, minute: 30 } },
      'work:reminder:getPushConfig': pushOff,
      'work:reminder:availablePushChannels': [],
      'work:reminder:setPushConfig': (patch) => ({ ...pushOff, ...(patch ?? {}) }),
      'work:reminder:getPushStatus': null,
      'work:wizard:status': { consent: true, completed: true, oldDb: null, oldDbDecision: null },
      'work:openclaw-summary:isAutoEnabled': false,
      'work:openclaw-summary:setAutoEnabled': (enabled) => ({ enabled: enabled === true })
    })
    assert(res3.html.includes('日报时刻前 30 分钟自动总结'), '设置页应说明触发时机（提前 30 分钟）')
    const boxes = []
    for (const n of walk(res3.root)) {
      if (n.tag === 'input' && n.props.type === 'checkbox') boxes.push(n)
    }
    // 页面上有多个 toggle（提醒×2 / 外发 / 自动总结）：逐个派发 change，
    // 只有「自动总结」那一个会打到 setAutoEnabled
    const setCalls = () => calls().filter((c) => c.channel === 'work:openclaw-summary:setAutoEnabled')
    let autoBox = null
    for (const box of boxes) {
      if (typeof box.props.onChange !== 'function') continue
      const before = setCalls().length
      box.props.onChange({ target: { checked: true } })
      await flushTicks(2)
      if (setCalls().length > before) {
        assertEq(autoBox, null, '只应有一个开关打到 setAutoEnabled')
        autoBox = box
      }
    }
    assert(autoBox !== null, '设置页自动总结开关 change → setAutoEnabled')
    assertEq(setCalls()[0].args[0], true, '开关状态原样透传')
    const beforeBurst = setCalls().length
    autoBox.props.onChange({ target: { checked: false } })
    autoBox.props.onChange({ target: { checked: true } })
    await flushTicks(4)
    assertEq(setCalls().length, beforeBurst + 1, '连点并发防抖：只落一次 setAutoEnabled')

    return '手动按钮立刻出结果 · 失败态点名可重试 · 开关落库且防抖 ✓'
  })

  // ── U16 语音页 ──
  await r.check('U16', '语音页挂载：设置 / 精选音色 / 预算 / 克隆列表四路加载', async () => {
    let adapterOnline = true
    const res = await mount('src/views/voice/VoicePage.vue', 'ui-voice', {
      'fish:voice:settings:get': {
        provider: 'volcengine',
        ttsEndpoint: 'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional',
        ttsResourceId: 'seed-tts-2.0',
        cloneEndpoint: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
        cloneResourceId: 'seed-icl-2.0',
        defaultSpeaker: 'zh_female_vv_uranus_bigtts',
        speedRatio: 1,
        emotion: '',
        format: 'mp3',
        sampleRate: 24000,
        autoSpeak: 'off',
        dailyCharLimit: 0,
        cacheLimitMB: 500,
        cloneMode: 'postpaid',
        cloneSpeakerId: '',
        hasTtsKey: true,
        hasCloneKey: false,
        ttsKeyTail: '****1234',
        cloneKeyTail: null,
        encryptionAvailable: true
      },
      'fish:voice:catalog:get': {
        version: '1',
        updatedAt: '2026-10-28',
        provider: 'volcengine',
        model: 'seed-tts-2.0',
        endpoint: '/api/v3/plan/tts/unidirectional',
        source: { title: '在线音色列表', url: 'https://example.invalid' },
        selectionPolicy: [],
        voices: [
          {
            order: 1,
            name: 'Vivi 2.0',
            voiceType: 'zh_female_vv_uranus_bigtts',
            scene: '通用场景',
            gender: 'female',
            languageSummary: '中文',
            capabilities: ['指令遵循'],
            isDefault: true
          }
        ]
      },
      'fish:voice:budget:get': {
        date: '2026-10-29',
        chars: 12,
        requests: 1,
        failures: 0,
        usageTokens: 12
      },
      'fish:voice:clone:list': [],
      // 本机适配器在线：打开「添加本地服务」后应异步填入默认值
      'fish:voice:external:list': [],
      // 注意：结果对象本身也含 ok，必须返回完整信封，否则 stub 会把它当信封解包成 undefined
      'fish:voice:external:probeDraft': () =>
        adapterOnline
          ? { ok: true, data: { ok: true, latencyMs: 1, detail: '服务可达，/models 返回有效 JSON' } }
          : { ok: false, error: { code: 'VOICE_EXTERNAL_UNREACHABLE', message: '本机没有适配器' } }
    })
    const called = calls().map((c) => c.channel)
    assert(called.includes('fish:voice:settings:get'), '应调语音设置')
    assert(called.includes('fish:voice:catalog:get'), '应调精选音色')
    assert(called.includes('fish:voice:budget:get'), '应调预算')
    assert(called.includes('fish:voice:clone:list'), '应调克隆列表')
    assert(res.html.includes('语音设置'), '渲染页面标题')
    assert(res.html.includes('Vivi 2.0'), '渲染精选音色')
    assert(res.html.includes('预设 TTS 已配置'), '渲染 Key 状态')
    assert(res.html.includes('12 / 1'), '渲染今日用量')

    // 打开「本地 TTS 服务」表单：本机适配器可达时才填默认值
    const tabBtn = findButton(res.root, '音色')
    assert(tabBtn, '存在音色 tab')
    tabBtn.props.onClick()
    await flushTicks()
    const addBtn = findButton(res.root, '添加本地服务')
    assert(addBtn, '音色页存在「添加本地服务」')
    addBtn.props.onClick()
    await flushTicks()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const baseInput = findTag(res.root, 'input', (n) =>
      String(n.props.placeholder ?? '').includes('192.168.1.20')
    )
    const modelInput = findTag(res.root, 'input', (n) =>
      String(n.props.placeholder ?? '').includes('tts-1')
    )
    const voiceInput = findTag(res.root, 'input', (n) =>
      String(n.props.placeholder ?? '').includes('voice 名称')
    )
    assert(baseInput, '存在服务地址输入框')
    assertEq(baseInput.value, 'http://127.0.0.1:7862', '探测到适配器后填入默认地址')
    assertEq(modelInput.value, 'tts-1', '探测到适配器后填入默认模型')
    assertEq(voiceInput.value, 'Vivian', '探测到适配器后填入默认音色')
    assert(
      calls().map((c) => c.channel).includes('fish:voice:external:probeDraft'),
      '打开表单会探测本机适配器'
    )

    // 适配器离线：不得预填一个连不上的地址（上一版“默认值”的回归点）
    findButton(res.root, '取消').props.onClick()
    await flushTicks()
    adapterOnline = false
    findButton(res.root, '添加本地服务').props.onClick()
    await flushTicks()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const offlineBase = findTag(res.root, 'input', (n) =>
      String(n.props.placeholder ?? '').includes('192.168.1.20')
    )
    assertEq(offlineBase.value, '', '本机适配器离线时地址保持为空')
    assertEq(offlineBase.props.placeholder, 'http://192.168.1.20:7860', '空表单用占位符给示例地址')

    // 失败保底子单选只在「本地 TTS 实例」通道出现：真实切换 v-if，而非只留字符串
    const channelRadios = []
    for (const node of walk(res.root)) {
      if (node.tag === 'input' && node.props.type === 'radio') channelRadios.push(node)
    }
    const localRadio = channelRadios.find((n) => n.props.value === 'local-external')
    const autoRadio = channelRadios.find((n) => n.props.value === 'auto')
    assert(localRadio && autoRadio, '通道单选项已渲染（自动 + 本地实例）')
    const fireRadio = (node, value) => {
      // vModelRadio 指令的 change 回调读节点自身的 checked/value，不读 event.target
      node.checked = true
      node.value = value
      const handler = node.listeners?.change?.[0] ?? node.props.onChange
      handler({ target: node })
    }
    fireRadio(localRadio, 'local-external')
    await flushTicks()
    // res.html 是挂载时静态快照，交互后必须重新序列化实时树
    const liveHtml = () => serialize(res.root)
    assert(liveHtml().includes('失败保底'), '选本地实例后出现失败保底子单选')
    assert(liveHtml().includes('不降级，直接报错'), '保底子单选含不降级选项')
    fireRadio(autoRadio, 'auto')
    await flushTicks()
    assert(!liveHtml().includes('失败保底'), '切回自动后保底子单选隐藏')
    return '语音页四路加载与概览渲染 ✓'
  })

  // ── U20 渠道页 QQ 机器人卡片（扫码登录 + 手动配置保存）──
  await r.check('U20', '渠道页 QQ 卡片：渲染/扫码前准备/失败留页可见/保存 channels.qqbot', async () => {
    globalThis.__routerPushes = []
    setIpc({
      'config:get': {
        channels: { qqbot: { enabled: true, appId: '102030405', clientSecret: 's3cret' } }
      },
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:getStatuses': [{ key: 'qqbot', configured: true, detail: 'AppID 102030405' }],
      'channels:isPluginInstalled': true,
      // 扫码前置：主进程装缺失插件 + 启用 openclaw-qqbot（只装不启用会把 qqbot 当未安装）
      'channels:prepareQQBotLogin': { success: true, installed: true, enabled: true }
    })
    // preload 的 config/channels 桥返回裸值，而测试桩统一包了 {ok,data}；这里解包后再挂载
    const unwrap = (fn) => async (...args) => {
      const r = await fn(...args)
      return r && typeof r === 'object' && 'ok' in r ? r.data : r
    }
    const pageApi = {
      ...api,
      config: { ...api.config, get: unwrap(api.config.get), save: unwrap(api.config.save) },
      channels: {
        ...api.channels,
        getStatuses: unwrap(api.channels.getStatuses),
        isPluginInstalled: unwrap(api.channels.isPluginInstalled),
        installPlugin: unwrap(api.channels.installPlugin),
        prepareQQBotLogin: unwrap(api.channels.prepareQQBotLogin),
        getPluginPresence: unwrap(api.channels.getPluginPresence),
        ensurePlugin: unwrap(api.channels.ensurePlugin)
      }
    }
    const bundle = compileVuePage('src/views/ChannelsPage.vue', 'ui-channels', {
      routerStub: stubs.routerStub
    })
    const mod = await import(pathToFileURL(bundle).href)
    const res = await mountPage(mod.default, { api: pageApi, flush: 30 })
    assert(!res.mountError, '渠道页挂载无异常')
    assert(res.html.includes('QQ 机器人（官方插件）'), '渲染 QQ 卡片')
    assert(res.html.includes('已配置'), '已配置徽标来自渠道状态')
    assert(res.html.includes('AppID'), '已有配置时卡片自动展开')

    const qrBtn = findButton(res.root, 'QQ 扫码登录')
    assert(qrBtn, '存在「QQ 扫码登录」按钮')
    qrBtn.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const qqCalls = calls().map((c) => c.channel)
    assert(
      qqCalls.includes('channels:prepareQQBotLogin'),
      `扫码前必须调 prepareQQBotLogin（实际 ${qqCalls.join(',')}）`
    )
    const pushed = (globalThis.__routerPushes || []).at(-1)
    assertEq(pushed?.path, '/terminal', '扫码登录跳终端页')
    assertEq(pushed?.query?.autoRun, 'channels login --channel qqbot', '终端自动执行 QQ 扫码登录')

    // prepare 失败：必须留在本页显示具体原因，且不得跳终端跑一次必然失败的 login
    const pushesBeforeFail = (globalThis.__routerPushes || []).length
    setIpc({
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:prepareQQBotLogin': { success: false, installed: true, enabled: false, error: '模拟启用失败' }
    })
    qrBtn.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    assertEq(
      (globalThis.__routerPushes || []).length,
      pushesBeforeFail,
      'prepare 失败时不得自动跳终端（否则只会再跑一遍必然失败的 login）'
    )
    const failHtml = serialize(res.root)
    assert(failHtml.includes('插件准备失败'), '失败原因要留在页面上可见（页面不跳走）')
    assert(failHtml.includes('模拟启用失败'), '页面要展示主进程返回的具体错误')

    // prepare 直接抛异常：同样留页 + 展示原因（不能把异常冒到 Vue 事件层）
    setIpc({
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:prepareQQBotLogin': () => {
        throw new Error('模拟 prepare 抛异常')
      }
    })
    const pushesBeforeThrow = (globalThis.__routerPushes || []).length
    qrBtn.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    assertEq(
      (globalThis.__routerPushes || []).length,
      pushesBeforeThrow,
      'prepare 抛异常时同样不得跳终端'
    )
    const throwHtml = serialize(res.root)
    assert(throwHtml.includes('插件准备失败'), '抛异常也要留页显示失败')
    assert(throwHtml.includes('模拟 prepare 抛异常'), '异常信息要展示给用户')

    // 手动填写 AppID/AppSecret 后保存 → 写入 app.json channels.qqbot（主进程再同步 openclaw.json）
    const saveBtn = findButton(res.root, '保存渠道配置')
    assert(saveBtn, '存在保存按钮')
    saveBtn.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const saved = calls().filter((c) => c.channel === 'config:save').at(-1)
    assert(saved, '保存应调用 config:save')
    assertEq(saved.args[0]?.channels?.qqbot?.appId, '102030405', '保存包含 channels.qqbot.appId')
    assertEq(saved.args[0]?.channels?.qqbot?.clientSecret, 's3cret', '保存包含 channels.qqbot.clientSecret')
    return 'QQ 卡片渲染/扫码前准备/失败留页/保存接线 ✓'
  })

  // ── U29 渠道插件面板：安装/重装入口 + 保存前先确保插件 + 群白名单序列化 ──
  await r.check('U29', '渠道插件：状态/安装按钮/保存前 ensure/群白名单数组', async () => {
    const unwrap = (fn) => async (...args) => {
      const r = await fn(...args)
      return r && typeof r === 'object' && 'ok' in r ? r.data : r
    }
    const presence = [
      { key: 'weixin', label: '微信', installed: true, version: '2.4.10' },
      { key: 'qqbot', label: 'QQ 机器人', installed: true },
      { key: 'feishu', label: '飞书', installed: false },
      { key: 'wecom', label: '企业微信', installed: true },
      { key: 'slack', label: 'Slack', installed: false }
    ]
    setIpc({
      'config:get': {
        channels: {
          feishu: {
            enabled: false,
            appId: 'cli_test',
            appSecret: 'secret_test',
            groupPolicy: 'allowlist',
            groupAllowFrom: ['oc_a', 'oc_b']
          }
        }
      },
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:getStatuses': [],
      'channels:getPluginPresence': presence,
      'channels:ensurePlugin': (key) => ({
        success: true,
        key,
        installed: true,
        installedNow: true,
        enabled: true
      })
    })
    const pageApi = {
      ...api,
      config: { ...api.config, get: unwrap(api.config.get), save: unwrap(api.config.save) },
      channels: {
        ...api.channels,
        getStatuses: unwrap(api.channels.getStatuses),
        getPluginPresence: unwrap(api.channels.getPluginPresence),
        ensurePlugin: unwrap(api.channels.ensurePlugin)
      }
    }
    const bundle = compileVuePage('src/views/ChannelsPage.vue', 'ui-channels-plugins', {
      routerStub: stubs.routerStub
    })
    const mod = await import(pathToFileURL(bundle).href)
    const res = await mountPage(mod.default, { api: pageApi, flush: 30 })
    assert(!res.mountError, '渠道页挂载无异常')
    assert(res.html.includes('渠道插件'), '渲染渠道插件面板')
    assert(res.html.includes('已安装 v2.4.10'), '已安装插件显示版本')
    assert(res.html.includes('未安装'), '缺失插件显示未安装')
    let installButtonCount = 0
    for (const n of walk(res.root)) {
      const label = (n.children ?? []).map((c) => c.text ?? '').join('')
      if (n.tag === 'button' && label.includes('安装')) installButtonCount += 1
    }
    assertEq(installButtonCount, 2, '两个未安装渠道各有一个「安装」按钮')

    // 点「安装」→ 调 channels:ensurePlugin(key=feishu, force=false)
    const installBtn = findButton(res.root, '安装')
    assert(installBtn, '存在安装按钮')
    installBtn.props.onClick()
    await flushTicks()
    const ensureCalls = calls().filter((c) => c.channel === 'channels:ensurePlugin')
    assertEq(ensureCalls.length, 1, '点安装只调一次 ensurePlugin')
    assertEq(ensureCalls[0].args[0], 'feishu', '按行 key 调 ensurePlugin')
    assertEq(ensureCalls[0].args[1], false, '首次安装不传 force')
    assert(serialize(res.root).includes('插件已安装并启用'), '安装成功提示可见')

    // 保存：先 ensurePlugin（主进程只在插件已安装时写 channels.feishu），再 config:save
    const saveBtn = findButton(res.root, '保存渠道配置')
    assert(saveBtn, '存在保存按钮')
    saveBtn.props.onClick()
    await flushTicks(10)
    const tail = calls().filter((c) => ['channels:ensurePlugin', 'config:save'].includes(c.channel))
    assert(tail.length >= 2, '保存至少包含一次 ensurePlugin 与一次 config:save')
    assertEq(tail.at(-2).channel, 'channels:ensurePlugin', '保存流程先确保插件')
    assertEq(tail.at(-1).channel, 'config:save', '确保插件后才写配置')
    const saved = tail.at(-1)
    assertEq(saved.args[0]?.channels?.feishu?.enabled, true, '保存写 enabled:true')
    assertDeepEq(
      saved.args[0]?.channels?.feishu?.groupAllowFrom,
      ['oc_a', 'oc_b'],
      '群白名单按数组写回（逗号分隔字符串 → string[]）'
    )

    // 安装失败：原因必须留在页面可见并可重试
    setIpc({
      'config:get': { channels: {} },
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:getStatuses': [],
      'channels:getPluginPresence': presence,
      'channels:ensurePlugin': () => ({
        success: false,
        key: 'feishu',
        installed: false,
        installedNow: false,
        enabled: false,
        error: '模拟安装失败'
      })
    })
    const failBtn = findButton(res.root, '安装')
    assert(failBtn, '失败后仍可重试（安装按钮仍在）')
    failBtn.props.onClick()
    await flushTicks()
    assert(serialize(res.root).includes('模拟安装失败'), '安装失败原因可见')

    // 升级场景：旧 app.json 的 feishu 没有 groupAllowFrom 字段
    // → 首次保存绝不能写空数组（会覆盖 openclaw.json 里已有白名单，实测会清空群接入）
    setIpc({
      'config:get': {
        channels: {
          feishu: {
            enabled: false,
            appId: 'cli_upgrade',
            appSecret: 'secret_upgrade',
            groupPolicy: 'allowlist'
          }
        }
      },
      'config:save': { appConfigSavedOk: true, openClawSyncOk: true },
      'channels:getStatuses': [],
      'channels:getPluginPresence': presence,
      'channels:ensurePlugin': (key) => ({
        success: true,
        key,
        installed: true,
        installedNow: true,
        enabled: true
      })
    })
    const upgradeRes = await mountPage(mod.default, { api: pageApi, flush: 30 })
    const upgradeSave = findButton(upgradeRes.root, '保存渠道配置')
    assert(upgradeSave, '升级场景存在保存按钮')
    upgradeSave.props.onClick()
    await flushTicks(10)
    const upgradeSaved = calls().filter((c) => c.channel === 'config:save').at(-1)
    assert(upgradeSaved?.args?.[0]?.channels?.feishu, '升级场景保存了飞书配置')
    assertEq(
      Object.prototype.hasOwnProperty.call(
        upgradeSaved.args[0].channels.feishu,
        'groupAllowFrom'
      ),
      false,
      '旧 app.json 没有白名单字段时不得写 groupAllowFrom（否则覆盖已有白名单）'
    )
    return '插件面板/安装/保存顺序/群白名单/升级不清空/失败可见 ✓'
  })

  // ── U26 撤销工作须知：ConfirmDialog 二次确认 → work:notice:revoke（插件自有）→ 状态同步 ──
  // 与宿主 consent:revoke 严格分开：工作区门禁不碰应用「用户协议」。
  await r.check('U26', '撤销工作须知：二次确认后调 work:notice:revoke；未同意时无入口；不碰 consent:revoke', async () => {
    const allButtons = (root) => {
      const out = []
      const rec = (n) => {
        if (n.tag === 'button') out.push(n)
        for (const c of n.children ?? []) rec(c)
      }
      rec(root)
      return out
    }
    const btnText = (n) =>
      n.children.map((c) => (c.tag === '#text' ? c.text ?? '' : '')).join('').trim()
    const settingsMocks = {
      'work:profile:get': {
        profile: { id: 'default', call_name: '小北' },
        completeness: { filled: 1, total: 6, percent: 17, missing: [] }
      },
      'work:reminder:isEnabled': () => false,
      'work:reminder:getTimes': { morning: { hour: 9, minute: 0 }, report: { hour: 18, minute: 30 } },
      'work:reminder:getPushConfig': { enabled: false },
      'work:reminder:availablePushChannels': [],
      'work:reminder:getPushStatus': null,
      'work:openclaw-summary:isAutoEnabled': false,
      'work:notice:revoke': { agreed: false }
    }

    const res = await mount('PLUGIN_UI_WORK/SettingsPage.vue', 'ui-settings-revoke', {
      ...settingsMocks,
      'work:wizard:status': { consent: true, completed: true, oldDb: null, oldDbDecision: null },
      'work:notice:status': { agreed: true, agreedAt: 1790000000000 }
    }, { realComponents: ['ConfirmDialog.vue'] })
    let revokeBtns = allButtons(res.root).filter((b) => btnText(b) === '撤销同意')
    assertEq(revokeBtns.length, 1, '已同意时渲染一个撤销入口')
    revokeBtns[0].props.onClick()
    await flushTicks()
    assertEq(
      calls().filter((c) => c.channel === 'work:notice:revoke').length,
      0,
      '确认弹窗阶段不得调 revoke'
    )
    await waitFor(() => serialize(res.root).includes('撤销工作须知？'), {
      timeout: 2000,
      label: 'U26 撤销确认弹窗'
    })
    revokeBtns = allButtons(res.root).filter((b) => btnText(b) === '撤销同意')
    assertEq(revokeBtns.length, 2, '弹窗确认按钮出现（页面按钮 + 弹窗按钮）')
    revokeBtns[1].props.onClick()
    await flushTicks()
    const revokes = calls().filter((c) => c.channel === 'work:notice:revoke')
    assertEq(revokes.length, 1, '确认后只调一次 work:notice:revoke')
    assertEq(
      calls().filter((c) => c.channel === 'consent:revoke').length,
      0,
      '工作须知撤销不得碰宿主 consent:revoke（两套状态分开）'
    )
    await waitFor(() => !serialize(res.root).includes('撤销同意'), {
      timeout: 2000,
      label: 'U26 撤销后入口消失'
    })
    assert(!serialize(res.root).includes('撤销同意'), '同步未同意状态后撤销入口消失')
    assert(serialize(res.root).includes('尚未同意工作须知'), '撤销后卡片翻转为未同意')

    const res2 = await mount('PLUGIN_UI_WORK/SettingsPage.vue', 'ui-settings-no-notice', {
      ...settingsMocks,
      'work:wizard:status': { consent: false, completed: false, oldDb: null, oldDbDecision: null },
      'work:notice:status': { agreed: false, agreedAt: null }
    }, { realComponents: ['ConfirmDialog.vue'] })
    assertEq(
      allButtons(res2.root).filter((b) => btnText(b) === '撤销同意').length,
      0,
      '未同意时不渲染撤销入口'
    )
    assert(serialize(res2.root).includes('尚未同意工作须知'), '未同意态明确提示（进入任意工作页面即可同意）')
    return '撤销流程：二次确认 + 插件自有通道 + 状态同步 ✓'
  })

  // ── U27 宿主页「关于」协议卡：work 插件停用后仍有查看/撤销入口（对抗审查 P3）──
  await r.check('U27', '关于页宿主级协议卡：状态反显 + 二次确认撤销 + 未同意无入口', async () => {
    const allButtons = (root) => {
      const out = []
      const rec = (n) => {
        if (n.tag === 'button') out.push(n)
        for (const c of n.children ?? []) rec(c)
      }
      rec(root)
      return out
    }
    const btnText = (n) =>
      n.children.map((c) => (c.tag === '#text' ? c.text ?? '' : '')).join('').trim()
    const mountAbout = (outName, consent) => {
      setIpc({
        'app:getVersion': '4.2.0',
        'consent:status': { consent, consentAt: consent ? 1790000000000 : null },
        'consent:revoke': { consent: false }
      })
      const bundle = compileVuePage('src/views/About.vue', outName, {
        routerStub: stubs.routerStub,
        realComponents: ['ConfirmDialog.vue']
      })
      return import(pathToFileURL(bundle).href).then((mod) =>
        mountPage(mod.default, { api, flush: 30 })
      )
    }

    const res = await mountAbout('ui-about-consent', true)
    assert(!res.mountError, '关于页挂载无异常')
    assert(res.html.includes('你已于'), '已同意时反显同意记录（已同意态独有文案，区分未同意态）')
    let revokeBtns = allButtons(res.root).filter((b) => btnText(b) === '撤销同意')
    assertEq(revokeBtns.length, 1, '宿主关于页渲染一个撤销入口')
    revokeBtns[0].props.onClick()
    await flushTicks()
    assertEq(
      calls().filter((c) => c.channel === 'consent:revoke').length,
      0,
      '确认弹窗阶段不得调 revoke'
    )
    await waitFor(() => serialize(res.root).includes('撤销用户协议？'), {
      timeout: 2000,
      label: 'U27 撤销确认弹窗'
    })
    revokeBtns = allButtons(res.root).filter((b) => btnText(b) === '撤销同意')
    assertEq(revokeBtns.length, 2, '弹窗确认按钮出现（页面按钮 + 弹窗按钮）')
    revokeBtns[1].props.onClick()
    await flushTicks()
    const revokes = calls().filter((c) => c.channel === 'consent:revoke')
    assertEq(revokes.length, 1, '确认后只调一次 consent:revoke')
    await waitFor(() => serialize(res.root).includes('尚未同意用户协议'), {
      timeout: 2000,
      label: 'U27 撤销后状态翻转为未同意'
    })

    const res2 = await mountAbout('ui-about-no-consent', false)
    assert(res2.html.includes('尚未同意用户协议'), '未同意时反显警示文案')
    assert(!res2.html.includes('你已于'), '未同意态不得反显已同意记录（锁两态文案区分度）')
    assertEq(
      allButtons(res2.root).filter((b) => btnText(b) === '撤销同意').length,
      0,
      '未同意时不渲染撤销入口'
    )
    assert(!!findButton(res2.root, '查看用户协议'), '查看协议入口始终保留')
    return '宿主级协议卡：不依赖 work 插件，撤销链路完整 ✓'
  })

  // ── U42 工作须知遮罩：未同意时阻断工作区；同意后消失；可返回控制台 ──
  await r.check('U42', '工作须知遮罩：未同意阻断工作区，勾选同意后消失；可返回控制台', async () => {
    // 用自定义路由桩把 useRoute().path 固定成 /work/today（默认桩是 "/"）
    const stubDir = join(__dirname, '.tmp', 'stubs')
    mkdirSync(stubDir, { recursive: true })
    const noticeRouter = join(stubDir, 'vue-router-work-notice.mjs')
    writeFileSync(noticeRouter, [
      'export function useRouter() { return { push(loc) { (globalThis.__routerPushes ||= []).push(loc); }, replace() {}, go() {} } }',
      'export function useRoute() { return { query: {}, params: {}, path: "/work/today", name: null } }',
      'export function createRouter() { return { install() {} } }',
      'export function createWebHashHistory() { return {} }',
      'export default { install() {} }'
    ].join('\n'))
    const gateIpc = {
      'work:notice:status': { agreed: false, agreedAt: null },
      'work:wizard:status': { consent: true, completed: true, oldDb: null, oldDbDecision: null }
    }
    const res = await mount('plugins/work/ui/components/WorkNoticeGate.vue', 'ui-work-notice-gate', {
      ...gateIpc,
      'work:notice:grant': { agreed: true, agreedAt: 1790000000000 }
    }, { routerStub: noticeRouter.replace(/\\/g, '/') })
    assert(calls().some((c) => c.channel === 'work:notice:status'), '应调 notice.status')
    assert(res.html.includes('工作须知'), '渲染须知标题')
    assert(res.html.includes('风险提示'), '必须展示风险提示段')
    assert(res.html.includes('请勿上传'), '风险提示含「请勿上传内部/保密资料」')
    assert(res.html.includes('服务商可能留存'), '风险提示含服务商留存说明')
    assert(res.html.includes('我已阅读并同意本工作须知'), '未同意时渲染勾选')
    const agreeBtn = findButton(res.root, '同意并继续')
    assert(agreeBtn !== null, '渲染同意按钮')
    assertEq(agreeBtn.props.disabled, true, '未勾选时同意按钮禁用（不可绕过）')
    const box = findTag(res.root, 'input', (n) => n.props?.type === 'checkbox')
    assert(box !== null && typeof box.props.onChange === 'function', '渲染须知勾选框')
    box.props.onChange({ target: { checked: true } })
    await flushTicks()
    assertEq(findButton(res.root, '同意并继续').props.disabled, false, '勾选后可点同意')
    findButton(res.root, '同意并继续').props.onClick()
    await flushTicks()
    assert(calls().some((c) => c.channel === 'work:notice:grant'), '同意写 work:notice:grant（插件自有通道）')
    await waitFor(() => !serialize(res.root).includes('我已阅读并同意本工作须知'), {
      timeout: 2000,
      label: 'U42 同意后遮罩消失'
    })
    assert(!serialize(res.root).includes('风险提示'), '同意后遮罩消失，不再遮挡工作区')

    // 未同意时「返回控制台」可离开工作区（侧栏可走，不锁死应用）
    globalThis.__routerPushes = []
    const res2 = await mount('plugins/work/ui/components/WorkNoticeGate.vue', 'ui-work-notice-gate2', gateIpc, {
      routerStub: noticeRouter.replace(/\\/g, '/')
    })
    findButton(res2.root, '返回控制台').props.onClick()
    await flushTicks()
    assertEq((globalThis.__routerPushes || []).at(-1), '/dashboard', '返回控制台跳 /dashboard')

    // 状态读取中：先挡住工作区（避免首帧可操作），且加载态也能离开
    const res3 = await mount('plugins/work/ui/components/WorkNoticeGate.vue', 'ui-work-notice-gate3', {
      'work:notice:status': () => new Promise(() => {})
    }, { routerStub: noticeRouter.replace(/\\/g, '/') })
    assert(res3.html.includes('正在读取工作须知状态'), '加载态渲染读取提示')
    assert(!res3.html.includes('我已阅读并同意本工作须知'), '加载态不渲染同意勾选（先挡住）')
    assert(findButton(res3.root, '返回控制台') !== null, '加载态也可返回控制台')
    return '须知遮罩：阻断/同意/离开/加载态 ✓'
  })
} catch (e) {
  console.error('UI 验收脚本自身异常:', e)
}

// 语音播放依赖 blob: URL（主进程回传字节 → createObjectURL → <audio>）。
// 只写 default-src 'self' 会让 CSP 拦截 blob:，浏览器报
// “Failed to load because no supported source was found”，极易被误判成音频损坏
// 或 TTS 故障。这条用例锁住「media-src 必须放行 blob:」。
await r.check('U17', 'CSP 放行 blob:（否则语音播不出来）', async () => {
  const html = readFileSync(join(repoRoot, 'src/renderer/index.html'), 'utf-8')
  const line = html.split(/\r?\n/).find((l) => l.includes('Content-Security-Policy'))
  assert(line, 'index.html 必须有 CSP')
  const m = line.match(/content="([^"]+)"/)
  assert(m, 'CSP 必须可解析')
  const csp = m[1]
  assert(/media-src[^;]*blob:/.test(csp), 'media-src 必须放行 blob:')
  assert(/img-src[^;]*blob:/.test(csp), 'img-src 必须放行 blob:')
  assert(!/script-src[^;]*blob:/.test(csp), 'script-src 不得放宽（安全底线）')
  return 'CSP 已放行媒体 blob:，且未放宽脚本来源'
})

// ── U18/U19 启动就绪态（2026-10-30 启动优化）────────────────────────────────
await r.check('U18', 'claw store：spawn 前即显示「启动中」，就绪/失败/停止作废/事件清错 各路径正确', async () => {
  const { createPinia, setActivePinia } = await import('pinia')
  const storeMod = await import(
    pathToFileURL(
      esbuildBundle(join(repoRoot, 'src', 'stores', 'claw.ts'), 'ui-claw-store.mjs', {
        externals: ['vue', 'pinia']
      })
    ).href
  )
  const savedWindow = globalThis.window
  try {
    // 场景 A：主进程 start() 在 spawn 前的准备阶段（patch/doctor）挂很久 → 未 resolve 时就必须是「启动中」
    setActivePinia(createPinia())
    let resolveStart = null
    let resolveReady = null
    let statusHandler = null
    globalThis.window = {
      api: {
        claw: {
          start: () => new Promise((resolve) => { resolveStart = resolve }),
          stop: async () => ({ success: true }),
          restart: async () => ({ success: true }),
          status: async () => ({ running: false, port: 3213 }),
          waitReady: () => new Promise((resolve) => { resolveReady = resolve }),
          onLog: () => () => undefined,
          onStatusChange: (cb) => {
            statusHandler = cb
            return () => undefined
          }
        }
      }
    }

    const store = storeMod.useClawStore()
    assertEq(store.running, false, '初始未运行')
    assertEq(store.ready, false, '初始未就绪')
    const startPromise = store.start()
    assertEq(store.running, true, '点击启动后立即进入启动态（不等主进程 spawn）')
    assertEq(store.starting, true, 'spawn 之前的准备阶段也必须显示「启动中」')
    resolveStart?.({ success: true })
    await startPromise
    assertEq(store.ready, false, '未就绪前 ready 必须为 false（关键：不能拿 running 当可用）')
    assertEq(store.starting, true, 'spawn 后、/health 前仍是启动中')
    // 主进程推送：spawn 时刻 + 历史估算 → 阶段/ETA 必须跟着 statusChange 实时更新
    store.setupListeners()
    statusHandler?.({
      running: true,
      starting: true,
      ready: false,
      bootPhase: 'loading',
      startedAt: Date.now(),
      estimateStartupMs: 600_000
    })
    assertEq(store.phase, 'loading', '端口监听后阶段=加载渠道插件')
    assertEq(store.phaseLabel, '加载渠道插件', '加载阶段文案')
    assertEq(store.estimatedStartupMs, 600_000, 'statusChange 同步估算值')
    assert(store.spawnedAt > 0, 'statusChange 同步 spawn 时刻（ETA 基准）')
    assert(
      store.etaRemainingSeconds !== undefined && store.etaRemainingSeconds > 0,
      '加载阶段应显示「预计还需约 N」'
    )
    resolveReady?.({ ready: true, elapsedMs: 1234 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assertEq(store.ready, true, 'waitReady 成功后 ready=true')
    assertEq(store.starting, false, '就绪后不再显示启动中')
    assertEq(store.startupMs, 1234, '记录启动耗时')
    assertEq(store.phase, 'ready', '就绪后阶段=ready')
    // 场景 B：启动中用户主动停止 → 旧的 waitReady 结果必须作废，不能弹「启动失败」
    setActivePinia(createPinia())
    // 场景 A 的 start 桩是「手动 resolve」的一次性 promise，这里换成即成功（否则会复用未决 promise 挂死）
    globalThis.window.api.claw.start = async () => ({ success: true })
    let resolveSlow = null
    globalThis.window.api.claw.waitReady = () => new Promise((resolve) => { resolveSlow = resolve })
    const store3 = storeMod.useClawStore()
    await store3.start()
    await store3.stop()
    resolveSlow?.({ ready: false, error: 'OpenClaw 进程已退出（启动失败）' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assertEq(store3.ready, false, '停止后不会就绪')
    assertEq(store3.starting, false, '停止后退出启动中')
    assertEq(store3.startupError, '', '主动停止不得写回旧等待的失败原因')
    // 场景 C：等待失败 → startupError 透出；随后主进程事件 ready=true 要能翻转并清错
    setActivePinia(createPinia())
    const failReady = { ready: false, error: '启动超时（>1s）' }
    globalThis.window.api.claw.waitReady = async () => failReady
    const store2 = storeMod.useClawStore()
    await store2.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assertEq(store2.ready, false, '失败时 ready 仍为 false')
    assertEq(store2.startupError, '启动超时（>1s）', '失败原因透出给页面')

    store2.setupListeners()
    statusHandler?.({ running: true, ready: true, starting: false, startupMs: 2000 })
    assertEq(store2.ready, true, 'statusChange(ready=true) 能翻转状态')
    assertEq(store2.starting, false, '同步清掉启动中')
    assertEq(store2.startupError, '', '就绪事件要清掉历史失败提示（exit 78 自愈后不能挂红）')
    // 清定时器，避免测试结束还留 ticker
    await store.stop()
    await store3.stop()
    await store2.stop()
    return '准备阶段/就绪/失败/停止作废/事件清错 五条路径都正确'
  } finally {
    globalThis.window = savedWindow
  }
})

await r.check('U19', '就绪态接线：Dashboard 用 ready 门禁、语音页重启后等 waitReady', async () => {
  const dashSrc = readFileSync(join(repoRoot, 'src', 'views', 'Dashboard.vue'), 'utf-8')
  assert(/:disabled="!clawStore\.ready"/.test(dashSrc), '「打开网页」必须等 ready')
  assert(/clawStore\.starting/.test(dashSrc), '启动中状态要在界面上可见')
  assert(/clawStore\.startingSeconds/.test(dashSrc), '展示已等待秒数')
  assert(/已就绪/.test(dashSrc), '就绪提示')

  const voiceSrc = readFileSync(join(repoRoot, 'src', 'views', 'voice', 'VoicePage.vue'), 'utf-8')
  assert(/claw\.waitReady\(/.test(voiceSrc), '语音页重启后要等网关就绪')

  // 主进程/桥接层接线（缺一环就静默掉回「用 running 当可用」）
  const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
  assert(/HOST_IPC\.clawWaitReady/.test(preloadSrc), 'preload 暴露 claw:waitReady')
  // 4.1 WP5-a 起 claw 通道在 ipc/host/claw.ts，不再直接写在 index.ts
  const clawIpcSrc = readFileSync(
    join(repoRoot, 'electron', 'main', 'ipc', 'host', 'claw.ts'),
    'utf-8'
  )
  assert(/ipc\.handle\(\s*HOST_IPC\.clawWaitReady/.test(clawIpcSrc), '主进程（ipc/host/claw.ts）注册 claw:waitReady')
  const clawMgrSrc = readFileSync(join(repoRoot, 'electron', 'main', 'clawManager.ts'), 'utf-8')
  assert(/_fetchHealthOk/.test(clawMgrSrc), 'clawManager 用 /health 探活')
  assert(/async waitReady\(/.test(clawMgrSrc), 'clawManager 提供 waitReady')
  assert(/启动耗时 \$\{/.test(clawMgrSrc), '就绪时记录 spawn→health 耗时日志')

  const storeSrc = readFileSync(join(repoRoot, 'src', 'stores', 'claw.ts'), 'utf-8')
  for (const token of ['ready', 'starting', 'startingSeconds', 'startupMs', 'startupError', 'trackReady']) {
    assert(storeSrc.includes(token), `store 应暴露 ${token}`)
  }
  assert(!storeSrc.includes('waitReadyNow'), '已删除死 API waitReadyNow')
  assert(/readyEpoch/.test(storeSrc), '就绪等待必须带代际（stop 后旧结果作废）')
  // 「Web 控制台」快捷入口也必须走 openWeb()（否则启动中点它照样开空白页）
  const quickLinkOpenWeb = (dashSrc.match(/@click="openWeb(?:\(\))?"/g) || []).length
  assert(quickLinkOpenWeb >= 2, `Web 控制台快捷入口也要走 openWeb 门禁（实际 ${quickLinkOpenWeb} 处）`)
  assert(/readyProbeSeq/.test(clawMgrSrc), '探活必须带代际隔离（旧探针不得写新实例状态）')
  assert(/_probePortOpen/.test(clawMgrSrc), '用 TCP 监听判定「加载插件/渠道」阶段')
  assert(/OPENCLAW_GATEWAY_STARTUP_TRACE/.test(clawMgrSrc), '开启官方启动阶段 trace（排障用）')
  assert(/phaseLabel/.test(storeSrc), 'store 暴露阶段文案')
  assert(/phaseLabel/.test(dashSrc), 'Dashboard 展示当前启动阶段')
  assert(/物化\/加载渠道插件/.test(dashSrc), '加载阶段的提示文案')
  return '就绪态接线完整（含门禁/代际/快捷入口）'
})

await r.check('U21', '二次确认弹窗统一：插件管理/角色页不再用原生 window.confirm（全仓扫描兜底）', async () => {
  const pluginMgrPath = join(repoRoot, 'src', 'views', 'PluginManager.vue')
  const pluginMgrSrc = readFileSync(pluginMgrPath, 'utf-8')
  assert(
    /<ConfirmDialog[\s\S]{0,400}characterConfirmVisible/.test(pluginMgrSrc),
    '大肥鱼停用确认必须和插件卡片用同一套 ConfirmDialog（不能再用原生弹窗）'
  )
  assert(/confirmDisableCharacter/.test(pluginMgrSrc), '确认回调要走 confirmDisableCharacter')
  assert(!/window\.confirm\(/.test(pluginMgrSrc), '插件管理页不得出现原生 window.confirm 调用')

  const characterPath = join(repoRoot, 'src', 'character', 'CharacterPage.vue')
  const characterSrc = readFileSync(characterPath, 'utf-8')
  assert(
    /from '@\/views\/components\/ConfirmDialog\.vue'/.test(characterSrc),
    '角色页必须复用宿主 ConfirmDialog'
  )
  assert(/askConfirm\(/.test(characterSrc), '角色页停用/删除等二次确认统一走 askConfirm')
  assert(!/window\.confirm\(/.test(characterSrc), '角色页不得出现原生 window.confirm 调用')

  // 角色详细设置页（4.3）：§4.2 设置树必须真的能改，不能只靠首启三问。
  // 结构断言（不是 includes 宽匹配）：v-model 路径 + 组件标签 + save 里的 set 调用。
  assert(/<CharacterSettings\b/.test(characterSrc), '角色页模板必须真的挂载 CharacterSettings（不能只 import）')
  assert(/@save="saveDetailSettings"/.test(characterSrc), 'CharacterSettings 的 save 事件要接到 saveDetailSettings')
  assert(/:settings="settingsRaw"/.test(characterSrc), '设置组件应接收 host settings')
  const saveFnStart = characterSrc.indexOf('async function saveDetailSettings')
  assert(saveFnStart >= 0, '角色页应有 saveDetailSettings')
  const saveFnSlice = characterSrc.slice(saveFnStart, saveFnStart + 500)
  assert(
    /window\.api\.character\.settings\.set\(patch\)/.test(saveFnSlice),
    'saveDetailSettings 必须真的调 character.settings.set(patch)'
  )
  const settingsSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterSettings.vue'), 'utf-8')
  const activeFields = [
    ['proactive.enabled', /v-model="draft\.proactive\.enabled"/],
    ['proactive.silenceDays', /v-model\.number="draft\.proactive\.silenceDays"/],
    ['proactive.dailyCap', /v-model\.number="draft\.proactive\.dailyCap"/],
    ['proactive.quietFrom', /v-model="draft\.proactive\.quietFrom"/],
    ['proactive.quietTo', /v-model="draft\.proactive\.quietTo"/],
    ['proactive.channel', /v-model="draft\.proactive\.channel"/],
    ['voice.enabled', /v-model="draft\.voice\.enabled"/],
    ['voice.requestAllowed', /v-model="draft\.voice\.requestAllowed"/],
    ['voice.dailyCap', /v-model\.number="draft\.voice\.dailyCap"/],
    ['voice.sttEnabled', /v-model="draft\.voice\.sttEnabled"[^>]*:disabled="!capabilities\.sttReady"/],
    ['memory.autoEnabled', /v-model="draft\.memory\.autoEnabled"/],
    ['pet.visible', /v-model="draft\.pet\.visible"/],
    ['pet.size', /v-model="draft\.pet\.size"/],
    ['pet.clickThrough', /v-model="draft\.pet\.clickThrough"/],
    ['relationship.mode', /v-model="draft\.relationship\.mode"/],
    ['relationship.userName', /v-model="draft\.relationship\.userName"/],
    ['relationship.address', /v-model="draft\.relationship\.address"/],
    ['relationship.taboo', /v-model="tabooText"/]
  ]
  for (const [field, re] of activeFields) {
    assert(re.test(settingsSrc), `设置页应有可编辑字段 ${field}`)
  }
  // 真正未接线的字段必须显式 disabled + 文案提示，不能做成假开关
  for (const [field, re] of [
    ['memory.confirmImportant', /v-model="draft\.memory\.confirmImportant"[^>]*disabled/],
    ['proactive.contentTypes', /v-model="draft\.proactive\.contentTypes"[^>]*disabled/]
  ]) {
    assert(re.test(settingsSrc), `未接线字段 ${field} 必须 disabled`)
  }
  assert(settingsSrc.includes('未接线') || settingsSrc.includes('暂不生效'), '未接线字段要有文案说明')
  assert(/emit\('save'/.test(settingsSrc), '设置页保存必须走 emit，不能直接摸 window.api')
  assert(!/window\.api/.test(settingsSrc), '设置组件不得直接触 window.api')
  assert(!/window\.confirm\(/.test(settingsSrc), '设置页不得出现原生 window.confirm')
  assert(/markSaved/.test(settingsSrc) && /dirty/.test(settingsSrc), '设置页应有 dirty/markSaved 防止回填覆盖未保存编辑')
  // save() 只发实际持久化字段：未接线字段不能偷偷写回（防止假开关）
  const saveStart = settingsSrc.indexOf('function save()')
  assert(saveStart >= 0, '设置页应有 save()')
  const saveSlice = settingsSrc.slice(saveStart, saveStart + 1600)
  for (const omitted of ['confirmImportant', 'contentTypes', 'safety']) {
    assert(!saveSlice.includes(omitted), 'save() 不应提交未接线字段 ' + omitted)
  }
  assert(/!settings/.test(settingsSrc), '设置未加载时保存按钮应禁用')
  assert(/address\.trim\(\) \|\| '你'/.test(settingsSrc), 'address 空值应兜底「你」')
  assert(/if \(dirty\.value\) return/.test(settingsSrc), 'watch 回填必须真的在 dirty 时跳过（防覆盖未保存编辑）')

  // 人格导入/导出（4.3）：导出人格包 + 导入前二次确认 + 走 character.persona.import
  assert(/导出人格包/.test(characterSrc), '角色页应有人格包导出入口')
  assert(/导入人格包/.test(characterSrc), '角色页应有人格包导入入口')
  assert(/character\.persona\.export/.test(characterSrc), '导出要调 character.persona.export')
  assert(/character\.persona\.import/.test(characterSrc), '导入要调 character.persona.import')
  assert(/askConfirm\(\s*\{\s*title: '导入人格'/.test(characterSrc), '导入人格必须二次确认')
  assert(/请只导入你信任的来源/.test(characterSrc), '导入人格必须提示只信任来源')
  assert(/KNOWN_SLOTS/.test(characterSrc), '导入确认只列已知槽位（未知键过滤）')

  // 知识导入（4.3）：写既有 Obsidian「大肥鱼/<类别>/」，导入后可触发重建索引
  assert(/选择文件并导入/.test(characterSrc), '角色页应有知识导入入口')
  assert(/character\.knowledge\.import/.test(characterSrc), '知识导入要调 character.knowledge.import')
  assert(/rebuildIndex/.test(characterSrc), '知识导入后应提供重建索引入口')
  // 结构断言：按钮真的接了 handler、有限流预检、类别三选、导入调用带 category
  assert(/@click="pickKnowledgeFiles"/.test(characterSrc), '知识导入按钮必须接 pickKnowledgeFiles')
  assert(/@click="rebuildKnowledgeIndex"/.test(characterSrc), '重建索引按钮必须接 rebuildKnowledgeIndex')
  assert(/list\.length > 20/.test(characterSrc) && /file\.size/.test(characterSrc), '渲染端应有数量/体积预检')
  for (const cat of ['世界书', '角色卡', '关系/约定']) {
    assert(
      new RegExp(`<option value="${cat.replace('/', '\\/')}"`).test(characterSrc),
      `知识类别应包含 ${cat}`
    )
  }
  assert(
    /character\.knowledge\.import\(files, knowledgeCategory\.value\)/.test(characterSrc),
    '导入调用必须显式带类别'
  )
  const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
  assert(
    preloadSrc.includes("'character:knowledge:import'"),
    'preload 应暴露 character:knowledge:import'
  )
  assert(
    preloadSrc.includes("'character:persona:import'") && preloadSrc.includes("'character:persona:export'"),
    'preload 应暴露人格导入/导出通道'
  )

  // 知识体检（4.3 P1）：vault/MCP/索引/角色笔记数可见 + 可刷新 + 原因文案
  assert(/character\.knowledge\.status/.test(characterSrc), '知识体检要调 character.knowledge.status')
  assert(/@click="refreshKnowledgeHealth"/.test(characterSrc), '知识体检应有「重新检查」按钮')
  for (const label of ['vault', 'MCP', '索引', '角色笔记']) {
    assert(characterSrc.includes(label), `知识体检应显示 ${label} 状态`)
  }
  assert(/KNOWLEDGE_REASON_TEXT/.test(characterSrc), '知识体检应用原因文案映射')
  assert(/searchable/.test(characterSrc), '知识体检应展示 searchable 判定')
  assert(/不依赖 Obsidian 索引/.test(characterSrc), '角色页应说明最近日记/约定直接进上下文')

  // 记忆/关系管理（4.3 P3）：列表/读取/编辑/单条归档删除
  assert(/记忆与关系/.test(characterSrc), '角色页应有记忆与关系管理卡')
  for (const api of ['character.memory.list', 'character.memory.read', 'character.memory.save', 'character.memory.delete']) {
    assert(characterSrc.includes(api), '记忆管理要调 ' + api)
  }
  assert(/refreshMemoriesGuarded/.test(characterSrc), '记忆管理应能刷新列表（带未保存守卫）')
  assert(/@click="openMemory\('diary'/.test(characterSrc) && /@click="openMemory\('relation'/.test(characterSrc), '日记/关系条目应可打开')
  assert(/@click="saveMemoryEntry"/.test(characterSrc), '日记编辑应有保存按钮')
  assert(/memoryEditorDirty/.test(characterSrc), '日记编辑应有 dirty 守卫')

  // 桌宠形象导入（4.3 P4）：用户自带图片，不用内置画风
  assert(/桌宠形象/.test(characterSrc), '角色页应有桌宠形象卡')
  assert(/character\.pet\.appearance\.get/.test(characterSrc), '应读取当前形象')
  assert(/character\.pet\.appearance\.import/.test(characterSrc), '应能导入自定义图片')
  assert(/character\.pet\.appearance\.clear/.test(characterSrc), '应能恢复默认形象')
  assert(/accept="image\/png,image\/jpeg,image\/webp,image\/gif"/.test(characterSrc), '只接受栅格图（不含 SVG）')
  assert(/file\.size > 8 \* 1024 \* 1024/.test(characterSrc), '导入前应有 8MB 预检')
  assert(/pet-preview-img/.test(characterSrc), '应显示导入形象预览')
  const petWindowSrc = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf-8')
  assert(/pet\.appearance\.get/.test(petWindowSrc), '桌宠窗口应加载自定义形象')
  assert(/custom-pet/.test(petWindowSrc), '桌宠窗口应渲染自定义图片')
  assert(/PetCanvas/.test(petWindowSrc), '没有自定义形象时使用开源动作渲染')
  assert(!/FishState/.test(petWindowSrc), '桌宠窗口不再回退自绘 FishState')
  assert(/PET_PORTRAIT_URL/.test(petWindowSrc), '动作素材加载前显示开源静态立绘')
  assert(/confirmDiscardEdit/.test(characterSrc), '切换/刷新未保存编辑必须二次确认')
  assert(/memo-readonly/.test(characterSrc), '关系笔记应为只读展示（不做假保存按钮）')
  assert(!characterSrc.includes("\${'\${"), '关系摘要不得出现把表达式当字符串拼接的写法')
  assert(/@click="deleteMemoryEntry\('diary'/.test(characterSrc) && /@click="deleteMemoryEntry\('relation'/.test(characterSrc), '日记/关系条目应可删除')
  const preloadAll = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
  for (const ch of ['character:memory:list', 'character:memory:read', 'character:memory:save', 'character:memory:delete']) {
    assert(preloadAll.includes("'" + ch + "'"), 'preload 应暴露 ' + ch)
  }
  assert(
    preloadSrc.includes("'character:knowledge:status'"),
    'preload 应暴露 character:knowledge:status'
  )

  // 全仓渲染端扫描：原生 window.confirm 与自定义弹窗样式/层级/键盘行为不一致，产品口径是统一弹窗
  const offenders = []
  const scan = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        scan(full)
        continue
      }
      if (!/\.(vue|ts)$/.test(name)) continue
      if (/window\.confirm\(/.test(readFileSync(full, 'utf-8'))) offenders.push(full)
    }
  }
  for (const root of ['src', 'plugins']) scan(join(repoRoot, root))
  assert(offenders.length === 0, `仍有原生 window.confirm：${offenders.join(', ')}`)
  return '插件管理/角色页确认弹窗已统一（全仓无 window.confirm）'
})

await r.check('U22', '环境初始化/更新完成后顶部版本状态会刷新：绿色「已更新至最新版本」', async () => {
  const setupSrc = readFileSync(join(repoRoot, 'src', 'views', 'Setup.vue'), 'utf-8')

  // 顶部「已更新至最新版本」必须是成功色（警告色只留给「有新版本」）
  // 样式 token 迁移后 --green/--yellow 别名已收口为 --success/--warning 语义色
  assert(
    /color: updateInfo\.hasUpdate \? 'var\(--warning\)' : 'var\(--success\)'/.test(setupSrc),
    '已最新状态必须用 --success，有新版本才用 --warning'
  )
  assert(/已更新至最新版本/.test(setupSrc), '已最新文案要是「已更新至最新版本」')

  // 初始化成功也要同步更新状态（旧实现只有 startUpdate 同步 → 一键初始化后仍显示旧版本 + 有新版本）
  assert(
    /if \(res\?\.success && envRefreshed\) syncUpdateInfoAfterSuccess\("init"\)/.test(setupSrc),
    '初始化成功后要用磁盘实际版本刷新更新状态'
  )
  assert(/syncUpdateInfoAfterSuccess\("update"\)/.test(setupSrc), '显式更新成功后同样同步')

  // 任务可能在页面卸载期间完成：in-flight 下降沿要兜底刷新，而不是只依赖发起时的回执
  assert(/watch\(taskRunning/.test(setupSrc), '要监听 taskRunning 下降沿兜底刷新顶部状态')
  assert(/onMounted\(async/.test(setupSrc), 'onMounted 要重新检测环境')
  assert(
    /progress\.value\?\.done && !progress\.value\?\.error/.test(setupSrc),
    '挂载时若任务已完成，也要收敛一次状态'
  )

  // 版本比较不能误报：本地仍落后于已知最新时保留黄色提示
  assert(/isVersionAtLeast\(/.test(setupSrc), '需要版本比较守卫（落后不谎报已最新）')

  return '初始化/更新完成后顶部状态会刷新为绿色已最新，且任务跨页面完成也能兜底'
})

await r.check('U23', '控制台按钮文案按动作区分：启动中不再把「停止」按钮写成「停止中…」', async () => {
  const dashPath = join(repoRoot, 'src', 'views', 'Dashboard.vue')
  const dashSrc = readFileSync(dashPath, 'utf-8')

  assert(/pendingAction/.test(dashSrc), '启动/停止/重启要分别记录当前动作（pendingAction）')
  assert(
    /pendingAction === 'start' \? '启动中\.\.\.' : '▶ 启动'/.test(dashSrc),
    '「启动」按钮只在真正启动时显示「启动中…」'
  )
  assert(
    /pendingAction === 'stop' \? '停止中\.\.\.' : '⏹ 停止'/.test(dashSrc),
    '「停止」按钮只在真正停止时显示「停止中…」（启动中必须仍显示「⏹ 停止」）'
  )
  assert(
    /pendingAction === 'restart' \? '重启中…' : '🔄 重启'/.test(dashSrc),
    '「重启」按钮不再把启动中误显示成「启动中…」'
  )
  // 运行态三个按钮（获取 Token / 停止 / 重启）必须同高：统一挂 btn-lg，
  // 否则 token 按钮大、旁边两个小（用户 2026-11-15 反馈）
  assert(
    /<button class="btn btn-success btn-lg" @click="handleFetchToken"/.test(dashSrc),
    '「获取 Token」按钮保持 btn-lg'
  )
  assert(
    /<button class="btn btn-danger btn-lg" @click="handleStop"/.test(dashSrc),
    '「停止」按钮要与获取 Token 同高（btn-lg）'
  )
  assert(
    /<button class="btn btn-lg" @click="handleRestart"/.test(dashSrc),
    '「重启」按钮要与获取 Token 同高（btn-lg）'
  )
  assert(
    !/actionLoading \? '停止中\.\.\.'/.test(dashSrc),
    '不得再用通用 busy 标志决定「停止」按钮文案'
  )
  // 动作结束必须复位，否则按钮会永久卡在「…中」
  const resets = (dashSrc.match(/pendingAction\.value = null/g) || []).length
  assert(resets >= 3, `启动/停止/重启都要复位 pendingAction（实际 ${resets} 处）`)
  assert(
    /const actionLoading = computed\(\(\) => pendingAction\.value !== null\)/.test(dashSrc),
    'actionLoading 必须是 pendingAction 的派生值（只用于禁用，不用于文案）'
  )

  return '按钮文案与真实动作一致（启动中显示「停止」，只有停止中才显示「停止中…」）'
})

// ref 数组的 .value 是 Vue reactive Proxy，Electron IPC 的结构化克隆不能克隆 Proxy，
// 直接传会抛 DataCloneError: An object could not be cloned（用户只看到一句英文报错）。
// 这里锁住「保存聊天渠道」的调用形状：必须 [...chatChannelSelection.value] 解包。
await r.check('U24', '角色页保存聊天渠道：IPC 前解包响应式数组（防 DataCloneError）', async () => {
  const characterPath = join(repoRoot, 'src', 'character', 'CharacterPage.vue')
  const characterSrc = readFileSync(characterPath, 'utf-8')

  assert(
    /chatChannels\.set\(\s*\[\s*\.\.\.chatChannelSelection\.value\s*\]\s*\)/.test(characterSrc),
    'chatChannels.set 必须传 [...chatChannelSelection.value]（解包 Vue Proxy 后才能跨 IPC）'
  )
  assert(
    !/chatChannels\.set\(\s*chatChannelSelection\.value\s*\)/.test(characterSrc),
    '不得把 chatChannelSelection.value 直接传给 IPC（Vue Proxy 无法结构化克隆）'
  )

  return '保存前解包成普通数组 ✓'
})

await r.check('U25', '主动消息接线可见：设置页选「外部渠道」、角色页收到 bubble 会提示', async () => {
  const settingsSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterSettings.vue'), 'utf-8')
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf-8')

  assert(
    /<option\s+value="external">/.test(settingsSrc),
    '设置页「渠道」必须有 external 选项（外部渠道）'
  )
  assert(
    !/<option\s+value="qq">/.test(settingsSrc),
    "设置页不得再有 value=\"qq\"（4.4 起为 external，旧值只在主进程归一）"
  )
  assert(
    /channel:\s*'external'/.test(settingsSrc),
    "草稿默认渠道必须是 'external'"
  )
  assert(
    /event\.type\s*===\s*'bubble'[\s\S]{0,80}showToast\(/.test(pageSrc),
    '角色页 onEvent 收到 bubble 必须 showToast（不依赖桌宠窗口是否可见）'
  )
  return 'external 选项 + bubble 提示 ✓'
})

await r.check('U28', '大肥鱼页面所有卡片统一接入 CollapsibleCard', async () => {
  const componentSrc = readFileSync(join(repoRoot, 'src', 'views', 'components', 'CollapsibleCard.vue'), 'utf-8')
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf-8')
  const settingsSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterSettings.vue'), 'utf-8')

  assert(/defineProps<\{\s*title:\s*string/.test(componentSrc), '公共组件必须接收 title')
  assert(/@click="collapsed = !collapsed"/.test(componentSrc), '折叠按钮必须切换 collapsed')
  assert(/v-show="!collapsed"/.test(componentSrc), '折叠状态必须隐藏卡片正文')
  assert(/:aria-expanded="!collapsed"/.test(componentSrc), '折叠按钮必须暴露 aria-expanded')
  assert(/:aria-controls="bodyId"/.test(componentSrc), '折叠按钮必须关联正文节点')
  assert(/:id="bodyId"/.test(componentSrc), '折叠正文必须有稳定 id')
  assert(/<slot\s*\/>/.test(componentSrc), '公共组件必须保留正文 slot')
  assert(componentSrc.includes('viewBox="0 0 16 16"'), '折叠图标必须使用固定 viewBox 的 SVG')
  assert(componentSrc.includes('transform-origin: center'), '图标必须围绕中心旋转')
  assert(componentSrc.includes('will-change: transform'), '图标旋转层固定，避免点击时布局抖动')
  assert(!componentSrc.includes('⌄'), '不得再用字体字符充当折叠图标')
  assert(componentSrc.includes(':slotted(.hint:first-child)'), '首个 hint 的重复上间距必须归零')
  assert(
    pageSrc.includes("import CollapsibleCard from '@/views/components/CollapsibleCard.vue'"),
    '角色页必须复用公共组件'
  )
  assert(
    settingsSrc.includes("import CollapsibleCard from '@/views/components/CollapsibleCard.vue'"),
    '详细设置必须复用公共组件'
  )
  // 角色页默认只展开「当前状态」「首启三问」；其余卡片全部默认折叠（含详细设置/硬件设备）。
  // 2026-12-31 用户要求：隐私与安全置顶并默认折叠（同意/年龄确认状态收在卡内）。
  // character-pack（task-4；5.1 顶部归档入口）：归档卡在当前状态之前，导入前必须先预览、按分类勾选。
  // D6：新增「今日用量」卡（第 19 张；默认折叠）。
  assertEq((pageSrc.match(/<CollapsibleCard/g) || []).length, 19, '角色页 19 张卡片全部替换')
  assert(!/<section class="card">/.test(pageSrc), '角色页不得残留未折叠的普通卡片')
  assert(
    pageSrc.indexOf('<CollapsibleCard title="隐私与安全" default-collapsed>') >= 0 &&
      pageSrc.indexOf('<CollapsibleCard title="隐私与安全" default-collapsed>') <
        pageSrc.indexOf('<CollapsibleCard title="大肥鱼归档" default-collapsed>'),
    '隐私与安全卡置顶（归档卡之前）并默认折叠'
  )
  assertEq(
    pageSrc.match(/<CollapsibleCard title="([^"]+)"/)?.[1],
    '隐私与安全',
    '隐私与安全必须是页面第一张卡'
  )
  {
    const start = pageSrc.indexOf('<CollapsibleCard title="隐私与安全" default-collapsed>')
    const end = pageSrc.indexOf('<CollapsibleCard', start + 1)
    const privacyBlock = pageSrc.slice(start, end)
    assert(
      privacyBlock.includes('v-model="ageConfirmed"') && privacyBlock.includes('我已满 18 岁'),
      '年龄确认（同意状态）必须在隐私与安全卡内'
    )
  }
  assert(
    pageSrc.indexOf('<CollapsibleCard title="大肥鱼归档" default-collapsed>') >= 0 &&
      pageSrc.indexOf('<CollapsibleCard title="大肥鱼归档" default-collapsed>') <
        pageSrc.indexOf('<CollapsibleCard title="当前状态">'),
    '归档卡位于当前状态之前'
  )
  assert(pageSrc.includes('openArchivePreview(\'zip\')'), '归档卡提供 zip 导入入口')
  assert(pageSrc.includes('openArchivePreview(\'folder\')'), '归档卡提供文件夹导入入口')
  assert(pageSrc.includes('openArchivePreview(\'zip\', true)'), '归档卡提供只导知识快捷入口')
  assert(pageSrc.includes('archiveDialogVisible'), '导入前必须弹预览确认框')
  assert(pageSrc.includes('hasSelectedArchiveTargets'), '预览必须按分类勾选并防止空选')
  assert(pageSrc.includes('packNeedsIndex'), '导入知识后必须提示重建索引')
  assert(!pageSrc.includes('title="资料包（人格 / 知识 / 主动消息 / 记忆）"'), '旧资料包卡已并入顶部归档卡')
  // 5.1 内容管理：三类内容同一套编辑/停用/恢复；表单 + 高级 JSON
  assert(pageSrc.includes("contentTab === 'lifeCards'"), '内容管理含生活卡 tab')
  assert(pageSrc.includes('contentLibrary.list'), '内容管理经通用内容库按 kind 拉取')
  assert(pageSrc.includes('setContentDisabled'), '内置项可停用/恢复')
  assert(pageSrc.includes('openContentEditor'), '内容可新增/编辑')
  assert(pageSrc.includes('高级 JSON'), '内容编辑必须提供高级 JSON')
  assert(pageSrc.includes('applyContentEditorJson'), '高级 JSON 可应用到表单')
  assert(
    /<CollapsibleCard title="主动消息语料" default-collapsed>/.test(pageSrc),
    '主动消息语料默认折叠'
  )
  assert(
    /<CollapsibleCard title="桌宠形象" default-collapsed>/.test(pageSrc),
    '桌宠形象默认折叠'
  )
  assert(
    /<CollapsibleCard title="人格" default-collapsed>/.test(pageSrc),
    '人格（高级单项导入）默认折叠'
  )
  assert(
    /<CollapsibleCard title="备份" default-collapsed>/.test(pageSrc),
    '备份默认折叠'
  )
  assertEq(
    (pageSrc.match(/\sdefault-collapsed(?=>)/g) || []).length,
    17,
    '19 张卡片中除「当前状态」「首启三问」外全部默认折叠'
  )
  const cardHeads = [...pageSrc.matchAll(/<CollapsibleCard title="([^"]+)"([^>]*)>/g)]
  assertEq(cardHeads.length, 19, '解析到 19 张卡片')
  assertDeepEq(
    cardHeads.filter((m) => !/default-collapsed/.test(m[2])).map((m) => m[1]),
    ['当前状态', '首启三问'],
    '只有「当前状态」「首启三问」默认展开'
  )
  assert(
    /<CollapsibleCard title="详细设置" default-collapsed card-class="settings">/.test(settingsSrc),
    '详细设置卡片默认折叠'
  )
  assert(settingsSrc.includes(':deep(.collapsible-body)'), '详细设置保持原有 8px 标题间距')

  // 真挂载：验证 defaultCollapsed、点击切换、aria 关联与 v-show 保留 slot 节点
  const bundle = compileVuePage('test/fixtures/CollapsibleCardHarness.vue', 'ui-collapsible-card', {
    routerStub: stubs.routerStub,
    realComponents: ['CollapsibleCard.vue']
  })
  const harnessMod = await import(pathToFileURL(bundle).href)
  setIpc({})
  const mounted = await mountPage(harnessMod.default, { api })
  if (mounted.mountError) throw new Error('折叠卡片挂载异常: ' + mounted.mountError.message)
  const nodes = []
  const walk = (node) => {
    if (!node || node.tag === '#text') return
    nodes.push(node)
    for (const child of node.children) walk(child)
  }
  walk(mounted.root)
  const buttons = nodes.filter((node) => node.tag === 'button' && node.props['aria-controls'])
  assertEq(buttons.length, 2, '两张测试卡片各有一个折叠按钮')
  const bodyFor = (button) =>
    nodes.find((node) => node.tag === 'div' && node.props.id === button.props['aria-controls'])
  const expandedBody = bodyFor(buttons[0])
  const collapsedBody = bodyFor(buttons[1])
  assert(expandedBody && collapsedBody, '按钮 aria-controls 必须关联正文节点')
  assertEq(buttons[0].props['aria-expanded'], true, '第一张默认展开')
  assertEq(buttons[1].props['aria-expanded'], false, '第二张默认折叠')
  assertEq(expandedBody.style.display !== 'none', true, '默认展开正文可见')
  assertEq(collapsedBody.style.display, 'none', '默认折叠正文隐藏')
  assertEq(
    nodes.some((node) => node.props['data-slot'] === 'collapsed'),
    true,
    '折叠只隐藏正文，slot 节点必须保留（不能用 v-if 卸载）'
  )
  const click = (button) => {
    const handler = button.props.onClick ?? button.listeners.click?.[0]
    assert(typeof handler === 'function', '折叠按钮必须有 click 处理器')
    handler()
  }
  click(buttons[0])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(buttons[0].props['aria-expanded'], false, '点击后切换为折叠')
  assertEq(expandedBody.style.display, 'none', '点击后正文隐藏')
  click(buttons[1])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(buttons[1].props['aria-expanded'], true, '点击后切换为展开')
  assertEq(collapsedBody.style.display !== 'none', true, '点击后正文恢复')
  return '公共组件 + 19 张卡片接入 ✓'
})

// U29：真挂载角色页，走「顶部归档 → 预览 → 只选知识 → 确认导入」真实点击链路。
// 只读代码/字符串断言抓不到 preview IPC 形状错误（上一轮 P0 就是这么漏的）。
await r.check('U34', '角色页归档预览真交互：预览弹窗/只选知识/导入 targets 正确', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  function findButton(root, text) {
    for (const node of walk(root)) {
      if (node.tag !== 'button') continue
      const label = [...walk(node)].map((child) => child.text ?? '').join('')
      if (label.includes(text)) return node
    }
    return null
  }
  const flushTicks = async (n = 6) => {
    for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  function findCardToggle(root, title) {
    for (const node of walk(root)) {
      if (node.tag !== 'section') continue
      if (!String(node.props?.class ?? '').includes('collapsible-card')) continue
      const heading = [...walk(node)]
        .filter((child) => child.tag === 'h3')
        .map((child) => [...walk(child)].map((leaf) => leaf.text ?? '').join(''))
        .join('')
      if (!heading.includes(title)) continue
      return [...walk(node)].find((child) =>
        String(child.props?.class ?? '').includes('collapsible-toggle')
      )
    }
    return null
  }
  function findCardButton(root, title, text) {
    for (const node of walk(root)) {
      if (node.tag !== 'section') continue
      if (!String(node.props?.class ?? '').includes('collapsible-card')) continue
      const heading = [...walk(node)]
        .filter((child) => child.tag === 'h3')
        .map((child) => [...walk(child)].map((leaf) => leaf.text ?? '').join(''))
        .join('')
      if (!heading.includes(title)) continue
      return [...walk(node)].find((child) => {
        if (child.tag !== 'button') return false
        const label = [...walk(child)].map((leaf) => leaf.text ?? '').join('')
        return label.includes(text)
      })
    }
    return null
  }
  const invokes = []
  function findFieldInput(root, label) {
    for (const node of walk(root)) {
      if (!String(node.props?.class ?? '').includes('form-group')) continue
      const labels = [...walk(node)]
        .filter((child) => String(child.props?.class ?? '').includes('form-label'))
        .map((child) => [...walk(child)].map((leaf) => leaf.text ?? '').join(''))
        .join('')
      if (!labels.includes(label)) continue
      return [...walk(node)].find((child) => child.tag === 'input')
    }
    return null
  }
  const preview = async (kind) => {
    invokes.push({ name: 'preview', kind })
    return {
      path: '/tmp/示例归档.zip',
      preview: {
        source: '/tmp/示例归档.zip',
        manifest: { schema: 'umi-character-pack/1', name: '示例归档', createdAt: '2026-11-17T00:00:00+08:00' },
        bytes: 1024,
        counts: {
          persona: 4,
          topics: 1,
          lineGroups: 1,
          lines: 2,
          lifeCards: 1,
          knowledge: 2,
          knowledgeByCategory: { 世界书: 2 },
          overrides: true,
          relations: 1,
          diaries: 1
        },
        warnings: []
      }
    }
  }
  const importResult = {
    source: '/tmp/示例归档.zip',
    counts: {
      persona: [],
      topics: null,
      lines: null,
      lifeCards: 0,
      overridesApplied: false,
      knowledge: 2,
      relations: 0,
      diaries: 0,
      diariesSkipped: 0
    },
    warnings: [],
    errors: [],
    backupPath: '/tmp/backup'
  }
  const importZip = async (path, targets) => {
    invokes.push({ name: 'importZip', path, targets })
    return importResult
  }
  const importFolder = async (path, targets) => {
    invokes.push({ name: 'importFolder', path, targets })
    return importResult
  }

  const asyncStub = async () => ({})
  const character = new Proxy(
    {
      onEvent: () => () => {},
      status: async () => ({
        enabled: true,
        ready: true,
        storeReady: true,
        agentReady: true,
        gatewayReady: true,
        obsidianReady: true,
        qqReady: false,
        ttsReady: false,
        sttReady: false,
        memorySearchReady: false,
        chatGen: 0
      }),
      state: async () => ({ stage: 0, familiarity: 0, intimacy: 0, mood: '平静', addressForm: '你', streakDays: 0 }),
      settings: {
        get: async () => ({
          relationship: { address: '你', mode: 'companion', taboo: [] },
          proactive: { enabled: false },
          safety: { ageConfirmed: true },
          memory: { autoEnabled: false },
          voice: {},
          pet: {}
        }),
        set: async () => ({})
      },
      chat: { onStream: () => () => {}, send: async () => ({}), cancel: async () => ({}), clear: async () => ({}) },
      knowledge: {
        status: async () => ({
          vaultPath: '/vault',
          vaultExists: true,
          obsidianEnabled: true,
          index: { chunkCount: 3, noteCount: 3 },
          characterNotes: 3,
          searchable: true,
          reasons: [],
          warnings: []
        }),
        import: async () => ({ written: [] })
      },
      memory: {
        list: async () => ({ diaries: [], relations: [] }),
        read: async () => ({}),
        save: async () => ({}),
        delete: async () => ({})
      },
      pet: { appearance: { get: async () => null, import: async () => ({}), clear: async () => ({}) } },
      stickers: { list: async () => [], preview: async () => null },
      chatChannels: { list: async () => [], set: async () => [], clear: async () => ({}) },
      content: {
        overview: async () => ({
          topics: [],
          lineGroups: [],
          builtinTopicCount: 0,
          userTopicCount: 0,
          userLineCount: 0
        })
      },
      contentLibrary: {
        list: async () => [],
        overrides: async () => ({ kinds: { lines: { disabledGroups: [], disabledLines: [] } } }),
        upsert: async (kind, item) => {
          invokes.push({ name: 'upsert', kind, item })
          return {}
        },
        remove: async () => true,
        disable: async () => ({}),
        restore: async () => ({})
      },
      persona: {
        export: async () => ({ version: 1, herName: '测试', exportedAt: 0, files: {} }),
        import: async () => ({ written: [] }),
        open: async () => {
          invokes.push({ name: 'personaOpen' })
          return { ok: true, path: '/persona' }
        }
      },
      pack: { preview, importZip, importFolder, export: async () => ({ canceled: true }) }
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop]
        return asyncStub
      }
    }
  )
  const pageApi = {
    character,
    obsidian: {
      openVault: async (path) => {
        invokes.push({ name: 'vaultOpen', path })
        return { ok: true, path: path || '/vault' }
      }
    }
  }

  const bundle = compileVuePage('src/character/CharacterPage.vue', 'ui-character-archive', {
    routerStub: stubs.routerStub,
    realComponents: ['ConfirmDialog.vue', 'CollapsibleCard.vue'],
    stubRelativeVue: true
  })
  const mod = await import(pathToFileURL(bundle).href)
  const mounted = await mountPage(mod.default, { api: pageApi, flush: 24 })
  if (mounted.mountError) throw new Error('角色页挂载异常: ' + mounted.mountError.message)
  await flushTicks(10)

  const openZip = findButton(mounted.root, '导入归档（zip）')
  assert(openZip, '顶部归档卡应有「导入归档（zip）」按钮')
  openZip.props.onClick()
  await flushTicks(12)
  assertEq(invokes.filter((x) => x.name === 'preview').length, 1, '点击后必须调 pack.preview')
  assertEq(invokes.find((x) => x.name === 'preview').kind, 'zip', '预览模式 zip')

  const html = serialize(mounted.root)
  assert(html.includes('示例归档'), '预览弹窗显示归档名')
  assert(html.includes('知识 2 篇'), '预览弹窗显示知识计数')
  assert(html.includes('含停用清单'), '预览弹窗显示停用清单标记')
  assert(
    [...walk(mounted.root)].some((node) =>
      String(node.props?.class ?? '').includes('modal-md')
    ),
    '归档预览弹窗必须用 modal-md（默认 sm 太窄）'
  )

  const onlyKnowledge = findButton(mounted.root, '只选知识')
  assert(onlyKnowledge, '预览弹窗应有「只选知识」')
  onlyKnowledge.props.onClick()
  await flushTicks(4)

  const start = findButton(mounted.root, '开始导入')
  assert(start, '预览弹窗应有「开始导入」确认按钮')
  start.props.onClick()
  await flushTicks(16)
  const imported = invokes.find((x) => x.name === 'importZip')
  assert(imported, '确认后必须调 pack.importZip')
  assertEq(imported.path, '/tmp/示例归档.zip', '导入沿用预览选择的路径')
  assertDeepEq(imported.targets, ['knowledge'], '只选知识时 targets 只能是 knowledge')

  // 顶部「只导入知识」快捷入口：preview 仍走一次，确认后也只传 knowledge
  const quick = findButton(mounted.root, '只导入知识')
  assert(quick, '顶部归档卡应有「只导入知识」')
  quick.props.onClick()
  await flushTicks(12)
  const previews = invokes.filter((x) => x.name === 'preview')
  assertEq(previews.length, 2, '快捷入口也要先预览')
  const start2 = findButton(mounted.root, '开始导入')
  assert(start2, '快捷入口同样弹预览')
  start2.props.onClick()
  await flushTicks(16)
  const imports = invokes.filter((x) => x.name === 'importZip')
  assertEq(imports.length, 2, '快捷入口确认后再导入一次')
  assertDeepEq(imports[1].targets, ['knowledge'], '快捷入口也只导知识')
  assertEq(mounted.warnings.filter((w) => /Unknown|Failed to resolve|Invalid/.test(w)).length, 0, '挂载期无 Vue 解析告警')

  // 内容编辑弹窗：必须是 lg 宽度 + form-group 纵向字段（标签在控件上方），不是横排 archive-target
  const contentCard = findCardToggle(mounted.root, '主动消息语料')
  assert(contentCard, '主动消息语料卡存在')
  contentCard.props.onClick()
  await flushTicks(4)
  const addTopic = findButton(mounted.root, '新增话题')
  assert(addTopic, '内容管理有「新增话题」')
  addTopic.props.onClick()
  await flushTicks(8)
  const modal = [...walk(mounted.root)].find((node) =>
    String(node.props?.class ?? '').includes('modal-lg')
  )
  assert(modal, '内容编辑弹窗必须用 modal-lg（默认 modal-sm 太窄）')
  const formGroups = [...walk(modal)].filter((node) =>
    String(node.props?.class ?? '').includes('form-group')
  )
  assertEq(formGroups.length, 9, `话题编辑应有 9 个 form-group，实际 ${formGroups.length}`)
  const formLabels = [...walk(modal)].filter((node) =>
    String(node.props?.class ?? '').includes('form-label')
  )
  assertEq(formLabels.length, 9, `每个字段应有 form-label，实际 ${formLabels.length}`)
  const fullNodes = [...walk(modal)].filter((node) =>
    /(^|\s)full(\s|$)/.test(String(node.props?.class ?? ''))
  )
  assert(fullNodes.length >= 4, `文本域/复选框/JSON 应跨整行，实际 full 节点 ${fullNodes.length}`)
  const editorArchiveTargets = [...walk(modal)].filter((node) =>
    String(node.props?.class ?? '').includes('archive-target')
  )
  assertEq(editorArchiveTargets.length, 0, '编辑表单不得再用横排 archive-target 布局')

  // 字段绑定/保存链路：改标题 → 保存 → upsert 收到改后的值（防 v-model 字段名写错假绿）
  const titleInput = findFieldInput(modal, '标题')
  assert(titleInput, '编辑弹窗应有标题输入框')
  titleInput.value = '新标题'
  titleInput.listeners.input[0]({ target: titleInput })
  await flushTicks(2)
  const save = findButton(modal, '保存')
  assert(save, '编辑弹窗应有保存按钮')
  save.props.onClick()
  await flushTicks(10)
  const saved = invokes.find((item) => item.name === 'upsert')
  assert(saved, '点保存必须调 contentLibrary.upsert')
  assertEq(saved.kind, 'topics', '保存的是话题')
  assertEq(saved.item.title, '新标题', '标题输入必须写进 upsert item')
  assertEq(saved.item.id, '', '新增话题 id 默认空（由用户填）')

  // 知识/人格「查看文件」：真点击 → 真 IPC 方法
  const knowledgeView = findCardButton(mounted.root, '知识', '查看文件')
  assert(knowledgeView, '知识卡应有「查看文件」按钮')
  knowledgeView.props.onClick()
  await flushTicks(6)
  assert(invokes.some((item) => item.name === 'vaultOpen'), '知识查看应调 obsidian.openVault')
  const personaToggle = findCardToggle(mounted.root, '人格')
  assert(personaToggle, '人格卡应可展开')
  personaToggle.props.onClick()
  await flushTicks(3)
  const personaView = findCardButton(mounted.root, '人格', '查看文件')
  assert(personaView, '人格卡应有「查看文件」按钮')
  personaView.props.onClick()
  await flushTicks(6)
  assert(invokes.some((item) => item.name === 'personaOpen'), '人格查看应调 character.persona.open')
  return '真挂载：预览/导入 targets + lg 表单 + 保存链路 + 查看文件 ✓'
})

await r.check('U35', '知识/人格「查看文件」：按钮、通道与打开路径全链路', async () => {
  const obsSrc = readFileSync(join(repoRoot, 'src', 'views', 'ObsidianPage.vue'), 'utf-8')
  const charSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf-8')
  const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
  const miscSrc = readFileSync(join(repoRoot, 'electron', 'main', 'ipc', 'host', 'misc.ts'), 'utf-8')
  const charIpcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'ipc.ts'), 'utf-8')
  const charTypesSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'types.ts'), 'utf-8')
  const charWiringSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'wiring.ts'), 'utf-8')

  assert(/查看文件/.test(obsSrc), '知识库页 Vault 路径旁应有「查看文件」按钮')
  assert(/async function openVault/.test(obsSrc), '知识库页要接 openVault')
  assert(/@click="openVault"/.test(obsSrc), '知识库页「查看文件」必须绑 openVault')
  assert(/openVault\(cfg\.value\.vaultPath\.trim\(\)\)/.test(obsSrc), '知识库页打开当前草稿路径（未保存也能开对目录）')
  assert(/@click="openKnowledgeFolder"/.test(charSrc), '角色页知识卡「查看文件」必须绑 openKnowledgeFolder')
  assert(/@click="openPersonaFolder"/.test(charSrc), '人格卡「查看文件」必须绑 openPersonaFolder')
  assert(charSrc.includes('window.api.obsidian.openVault()'), '角色页调用 obsidian.openVault')
  assert(/async function openPersonaFolder/.test(charSrc), '人格卡也要有查看文件入口')
  assert(charSrc.includes('window.api.character.persona.open()'), '人格查看调用 character.persona.open')
  assert(preloadSrc.includes('HOST_IPC.obsidianOpenVault'), 'preload 应暴露 obsidian:openVault')
  assert(preloadSrc.includes("'character:persona:open'"), 'preload 应暴露 character:persona:open')
  assert(charTypesSrc.includes("personaOpen: 'character:persona:open'"), 'channel 常量应注册 personaOpen')
  assert(charIpcSrc.includes('CHARACTER_CHANNELS.personaOpen'), 'character ipc 应注册 personaOpen handler')
  assert(/shell\.openPath\(workspaceDir\)/.test(charWiringSrc), '人格查看应打开 workspaceDir')
  assert(miscSrc.includes('HOST_IPC.obsidianOpenVault'), '主进程应注册 obsidian:openVault')
  assert(/shell\.openPath/.test(readFileSync(join(repoRoot, 'electron', 'main', 'obsidian', 'obsidianManager.ts'), 'utf-8')), 'openVault 用系统文件管理器打开')
  return '知识查看文件入口 + IPC 全链路 ✓'
})


await r.check('U36', '本地向量模型：下载安装/离线导入/卸载入口 + IPC 全链路', async () => {
  const obsSrc = readFileSync(join(repoRoot, 'src', 'views', 'ObsidianPage.vue'), 'utf-8')
  const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
  const miscSrc = readFileSync(join(repoRoot, 'electron', 'main', 'ipc', 'host', 'misc.ts'), 'utf-8')
  const managerSrc = readFileSync(join(repoRoot, 'electron', 'main', 'obsidian', 'obsidianManager.ts'), 'utf-8')
  assert(obsSrc.includes('本地模型（需下载）'), '知识库页应有本地模型来源页签')
  assert(/async function installLocalModel/.test(obsSrc), '应有下载安装入口')
  assert(/async function importLocalModel/.test(obsSrc), '应有离线包导入入口')
  assert(/async function confirmRemoveLocalModel/.test(obsSrc), '应有卸载确认链路')
  assert(obsSrc.includes('ConfirmDialog'), '卸载必须走宿主 ConfirmDialog')
  const localModelKeys = {
    status: 'obsidianLocalModelStatus',
    install: 'obsidianLocalModelInstall',
    cancel: 'obsidianLocalModelCancel',
    remove: 'obsidianLocalModelRemove',
    selectZip: 'obsidianLocalModelSelectZip',
    import: 'obsidianLocalModelImport'
  }
  for (const [ch, key] of Object.entries(localModelKeys)) {
    assert(preloadSrc.includes('HOST_IPC.' + key), 'preload 应暴露 obsidian:localModel:' + ch)
    assert(miscSrc.includes('HOST_IPC.' + key), '主进程应注册 obsidian:localModel:' + ch)
  }
  assert(managerSrc.includes('getLocalModelStatus'), 'Manager 应暴露状态查询')
  assert(managerSrc.includes('removeLocalModel'), 'Manager 应暴露卸载')
  assert(managerSrc.includes('isEmbeddingConfigured'), 'Manager 应暴露 embedding 可用性（知识体检用）')
  const indexSrc = readFileSync(join(repoRoot, 'electron', 'main', 'index.ts'), 'utf-8')
  assert(indexSrc.includes("'obsidian:local-model-progress'"), '主进程应把安装进度转发到渲染端')
  assert(/installing: true/.test(obsSrc), '安装点击后应乐观置 installing（否则取消/进度不可达）')
  assert(/onLocalModelProgress/.test(obsSrc), '知识库页应订阅本地模型安装进度')
  assert(/phase === 'downloading'/.test(obsSrc), '进度事件应驱动 installing 状态')
  assert(existsSync(join(repoRoot, 'resources', 'embedding-models', 'local-embedding-manifest.json')), '应内置 direct 清单')
  assert(existsSync(join(repoRoot, 'resources', 'obsidian', 'local-selftest.mjs')), '应内置自检脚本')
  return '本地模型页签/安装/离线导入/卸载 + IPC 全链路 ✓'
})

await r.check('U30', '插件管理页「运行一次/启动」：隔离子进程入口 + 配置 warning 回显 + 错误按 code', async () => {
  const src = readFileSync(join(repoRoot, 'src', 'views', 'PluginManager.vue'), 'utf-8')

  // 按钮必须挂在「已安装插件」卡片里（内置插件没有 run 约定，不给入口）
  const installedStart = src.indexOf('v-for="item in installedList"')
  assert(installedStart >= 0, '已安装插件卡片存在')
  const installedSlice = src.slice(installedStart, installedStart + 2600)
  assert(/\{\{ runBusy/.test(installedSlice), '已安装插件表格应有运行按钮（忙碌态文案）')
  assert(/@click(?:\.prevent)?="runOnce\(item\)"/.test(installedSlice), '操作必须接 runOnce(item)')
  assert(/class="table-link"/.test(installedSlice), '表格操作用轻量文字链接')
  assert(/runBusy === String\(item\.id\)/.test(installedSlice), '运行中按插件 id 禁用（防连点）')
  // 非 running 时给「启动」恢复入口（保存配置重启失败/熔断后会停在 stopped）
  assert(/v-if="isInstalledRunning\(item\)"/.test(installedSlice), 'running 才显示「运行一次」')
  assert(/v-else/.test(installedSlice), '非 running 显示「启动」')
  assert(/@click(?:\.prevent)?="startInstalled\(item\)"/.test(installedSlice), '启动接 startInstalled(item)')
  assert(/startBusy === String\(item\.id\)/.test(installedSlice), '启动中按插件 id 禁用（防连点）')

  const runStart = src.indexOf('async function runOnce')
  assert(runStart >= 0, '应有 runOnce 实现')
  // 只截到 startInstalled 之前：避免把「启动」实现里的异常兜底也算进 runOnce 的断言
  const runEnd = src.indexOf('async function startInstalled', runStart)
  const runSlice = src.slice(runStart, runEnd > runStart ? runEnd : runStart + 2200)
  // 已安装插件都是 utilityProcess：只能走 plugin:isolated:invoke；
  // plugin:<id>:<method> 是 builtin in-process 通道，隔离子进程没有宿主侧 handler
  assert(
    /window\.api\.plugins\.invokeIsolatedEnvelope\(id, 'run'\)/.test(runSlice),
    'run 必须经 plugins.invokeIsolatedEnvelope → plugin:isolated:invoke（原始信封）'
  )
  // contextBridge 会丢 Error 自定义属性：必须按信封 ok/error.code 分支，不能再读 e.code
  assert(/if \(res\.ok\)/.test(runSlice), '成功分支按信封 ok 判断')
  assert(/res\.error\?\.code === 'PLUGIN_NOT_FOUND'/.test(runSlice), 'PLUGIN_NOT_FOUND 按信封 error.code 分支')
  assert(/该插件未提供 run 方法/.test(runSlice), '未注册 run 的提示文案')
  assert(/res\.data/.test(runSlice), '成功数据来自信封 data')
  assert(/运行结果/.test(runSlice), '成功结果写 installNotice')
  assert(/formatRunResult/.test(runSlice), '返回值要格式化/截断')
  assert(/installError\.value/.test(runSlice), '失败写 installError')
  assert(!/\be\.code\b/.test(runSlice), '不得依赖跨桥会丢的 e.code')
  assert(!/\(e as \{ code/.test(runSlice), '不得从异常对象里读 code')
  assert(!/message\.includes\(/.test(runSlice), '错误分支不得读 message（AGENTS §4.2）')

  // 配置保存已搬到查看弹窗；仍要回显 restarted/warning，不能写成「重启失败」
  const detailSrc = readFileSync(join(repoRoot, 'src', 'views', 'components', 'PluginDetailDialog.vue'), 'utf-8')
  const saveStart = detailSrc.indexOf('function saveConfig')
  assert(saveStart >= 0, '详情弹窗 saveConfig 存在')
  const saveSlice = detailSrc.slice(saveStart, saveStart + 800)
  assert(/restarted === false/.test(saveSlice) && /warning/.test(saveSlice), '保存配置要读 restarted/warning')
  assert(/void action\(/.test(saveSlice), '保存走统一 action → refresh')
  assert(!/插件重启失败/.test(saveSlice), '未发起重启时不能写「重启失败」')

  // 「启动」实现：调 preload startInstalled + 刷新 isolated 状态
  const startStart = src.indexOf('async function startInstalled')
  assert(startStart >= 0, '应有 startInstalled 实现')
  const startSlice = src.slice(startStart, startStart + 1200)
  assert(/window\.api\.plugins\.startInstalledEnvelope\(id\)/.test(startSlice), '启动必须走原始信封 startInstalledEnvelope')
  assert(/if \(!res\.ok\)/.test(startSlice), '按信封 ok 分支')
  assert(/res\.error\?\.code/.test(startSlice), '失败按信封 error.code 分支')
  assert(/loadIsolated\(\)/.test(startSlice), '启动后刷新隔离子进程状态')
  assert(/已启动/.test(startSlice), '成功提示「已启动」')
  assert(/installError\.value/.test(startSlice), '失败写 installError')
  assert(!/e\.code/.test(startSlice), '不依赖跨桥会丢的 e.code')

  // 真实 preload 行为：原始信封跨桥不丢 code（这是 contextBridge 下唯一可靠的 code 通道）
  assertEq(typeof api.plugins.invokeIsolatedEnvelope, 'function', 'preload 暴露 invokeIsolatedEnvelope')
  setIpc({
    'plugin:isolated:invoke': {
      ok: false,
      error: { code: 'PLUGIN_NOT_FOUND', message: '插件未注册方法 run' }
    }
  })
  const failure = await api.plugins.invokeIsolatedEnvelope('third', 'run', { x: 1 })
  assertDeepEq(
    failure,
    { ok: false, error: { code: 'PLUGIN_NOT_FOUND', message: '插件未注册方法 run' } },
    '原始失败信封原样返回（code 不丢）'
  )
  const failureCall = calls().find((entry) => entry.channel === 'plugin:isolated:invoke')
  assert(failureCall, '实际走 plugin:isolated:invoke 通道')
  assertDeepEq(
    failureCall.args[0],
    { id: 'third', method: 'run', payload: { x: 1 } },
    '参数形状（id/method/payload）'
  )

  // 成功信封同样原样返回
  setIpc({ 'plugin:isolated:invoke': { ok: true, data: { ran: true } } })
  assertDeepEq(
    await api.plugins.invokeIsolatedEnvelope('third', 'run'),
    { ok: true, data: { ran: true } },
    '成功信封原样返回'
  )

  // 保留原 invokeIsolated（解包 data）兼容其它调用
  setIpc({ 'plugin:isolated:invoke': { ran: true } })
  assertDeepEq(await api.plugins.invokeIsolated('third', 'run'), { ran: true }, 'invokeIsolated 仍解包 data')

  // preload 启动入口：原始信封（跨桥不丢 code）+ 旧解包 API 兼容
  assertEq(typeof api.plugins.startInstalled, 'function', 'preload 暴露 startInstalled')
  assertEq(typeof api.plugins.startInstalledEnvelope, 'function', 'preload 暴露 startInstalledEnvelope')
  setIpc({
    'plugin:isolated:start': {
      ok: false,
      error: { code: 'PLUGIN_OPERATION_FAILED', message: '插件当前处于停用状态' }
    }
  })
  assertDeepEq(
    await api.plugins.startInstalledEnvelope('third'),
    { ok: false, error: { code: 'PLUGIN_OPERATION_FAILED', message: '插件当前处于停用状态' } },
    '启动失败信封原样返回（code 不丢）'
  )
  setIpc({ 'plugin:isolated:start': { ok: true, data: [{ pluginId: 'third', state: 'running' }] } })
  assertDeepEq(
    await api.plugins.startInstalledEnvelope('third'),
    { ok: true, data: [{ pluginId: 'third', state: 'running' }] },
    '启动成功信封原样返回'
  )
  // 保留旧 startInstalled（解包 statuses）兼容其它调用
  setIpc({ 'plugin:isolated:start': [{ pluginId: 'third', state: 'running' }] })
  assertDeepEq(
    await api.plugins.startInstalled('third'),
    [{ pluginId: 'third', state: 'running' }],
    'startInstalled 仍解包 statuses'
  )
  const startCall = calls().find((entry) => entry.channel === 'plugin:isolated:start')
  assert(startCall, 'startInstalled 走 plugin:isolated:start')
  assertDeepEq(startCall.args[0], { id: 'third' }, '启动参数形状 {id}')

  // 主进程 handler：invoke / start 都已在 pluginRuntime 注册（本任务只在已有 IPC 风格上补 start）
  const runtimeSrc = readFileSync(join(repoRoot, 'electron', 'main', 'services', 'pluginRuntime.ts'), 'utf-8')
  assert(/deps\.ipc\.handle\(PLUGIN_IPC\.isolatedInvoke/.test(runtimeSrc), '宿主 invoke handler 已存在')
  assert(/deps\.ipc\.handle\(PLUGIN_IPC\.isolatedStart/.test(runtimeSrc), '宿主 start handler 已注册')
  return '运行一次/启动入口 ✓'
})

// ── U31 控制台状态卡：窄窗按钮不折行（静态样式锁，回归到 flex-wrap 折行即变红） ──
//
// 900×600 最小窗口预算：900 − 侧栏 220 − .content 左右 padding 2×24 ≈ 632，
// .status-card 再扣 2×24 padding + 2px 边框 ≈ 582px。运行态三颗 btn-lg 约 380px，
// 必须恒定占一行；宽度不够时走 <1100px 断点降档（默认 md），而不是把按钮折到第二行。
await r.check('U31', '控制台状态卡：操作区恒定一行、左侧文本让位换行（900×600 预算内）', async () => {
  const dashSrc = readFileSync(join(repoRoot, 'src', 'views', 'Dashboard.vue'), 'utf-8')
  /** 取精确选择器的规则体（含单行规则；先剥注释、选择器从行首精确开始，避免跨规则假绿） */
  const ruleBody = (source, selector) => {
    const clean = source.replace(/\/\*[\s\S]*?\*\//g, '')
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = new RegExp(`^\\s*${escaped}\\s*(?:,\\s*[^{}]+)?\\{([\\s\\S]*?)\\}`, 'm').exec(clean)
    return m?.[1] || ''
  }

  const cardRule = ruleBody(dashSrc, '.status-card')
  assert(/display:\s*flex/.test(cardRule), '.status-card 必须是 flex 容器')
  assert(/flex-wrap:\s*nowrap/.test(cardRule), '状态卡桌面宽度必须 nowrap（flex-wrap:wrap 会把按钮甩到第二行）')
  // 注释里会提到旧写法，先剥注释再判「不得回退」
  const dashClean = dashSrc.replace(/\/\*[\s\S]*?\*\//g, '')
  assert(!/flex-wrap:\s*wrap/.test(dashClean), 'Dashboard 不得再有 flex-wrap: wrap 布局（折行回归）')

  const mainRule = ruleBody(dashSrc, '.status-main')
  assert(/flex:\s*1\b/.test(mainRule), '.status-main 必须 flex:1 吃掉剩余宽度')
  assert(/min-width:\s*0/.test(mainRule), '.status-main 必须 min-width:0（否则内容撑破容器、按钮被挤出）')

  const infoRule = ruleBody(dashSrc, '.status-info')
  assert(/min-width:\s*0/.test(infoRule), '.status-info 必须 min-width:0 让长文案在自己列内换行')

  // 左侧正文保留换行能力：用 nowrap/省略号「藏」溢出会把按钮挤走，属于错误修法
  const subRule = ruleBody(dashSrc, '.status-sub')
  assert(subRule !== '', '.status-sub 需要显式布局规则（可收缩 + 允许换行）')
  assert(!/white-space:\s*nowrap/.test(subRule), '.status-sub 不得 nowrap（会横向溢出）')
  assert(!/text-overflow:\s*ellipsis/.test(subRule), '.status-sub 不得用省略号掩盖溢出')

  const actionsRule = ruleBody(dashSrc, '.status-actions')
  assert(/flex-wrap:\s*nowrap/.test(actionsRule), '.status-actions 必须 nowrap（三颗按钮永远一行）')
  assert(/flex-shrink:\s*0/.test(actionsRule), '.status-actions 不得被压缩')

  const actionBtnRule = ruleBody(dashSrc, '.status-actions .btn')
  assert(/flex-shrink:\s*0/.test(actionBtnRule), '操作区按钮不得收缩')
  assert(/white-space:\s*nowrap/.test(actionBtnRule), '操作区按钮文字不得换行')

  // 宽度不够时降档而不是折行：<1100px 断点把 btn-lg 降回默认 md 档（高度/字号走 token）
  assert(
    /@media\s*\(max-width:\s*1100px\)[\s\S]*?\.status-actions \.btn\s*\{[\s\S]*?height:\s*var\(--control-h-md\)/.test(dashSrc),
    '<1100px 断点必须把操作按钮降为默认 md 档（而不是折行）'
  )
  return '状态卡 nowrap + 左侧换行 + 窄窗降档，900×600 预算内不折行 ✓'
})

// ── U32 用户协议弹窗：底部操作区按钮同一尺寸档（关闭不得小于保存） ──
await r.check('U32', '用户协议弹窗：底部关闭/保存同尺寸档（默认 md），图标按钮不受影响', async () => {
  const src = readFileSync(join(repoRoot, 'src', 'views', 'components', 'UserAgreementModal.vue'), 'utf-8')
  const actions = /<div class="actions">([\s\S]*?)<\/div>/.exec(src)?.[1] || ''
  assert(actions !== '', '弹窗底部必须有 .actions 操作区')
  const buttons = [...actions.matchAll(/<button\b[\s\S]*?>/g)].map((m) => m[0])
  assertEq(buttons.length, 2, `底部操作区应有「关闭」+「保存/同意并继续」两个按钮（实际 ${buttons.length}）`)
  const classOf = (tag) => (tag.match(/class="([^"]*)"/) || ['', ''])[1]
  const classes = buttons.map(classOf)

  assert(classes.every((c) => /\bbtn\b/.test(c)), '两个按钮都必须挂全局 .btn 基类')
  // 同一按钮区只允许一种尺寸档：禁止 btn-sm / btn-lg 与默认混排
  const sized = classes.filter((c) => /\bbtn-(?:sm|lg)\b/.test(c))
  assertEq(sized.length, 0, `底部按钮不得挂 btn-sm/btn-lg（实际 ${JSON.stringify(sized)}）`)
  assert(classes.some((c) => /\bbtn-primary\b/.test(c)), '保存/同意按钮保留主动作色 btn-primary')

  // 关闭按钮与保存同高（--control-h-md = 34px）：允许 btn-ghost 等颜色修饰，但不得带尺寸档
  const closeClass = classes.find((c) => !/\bbtn-primary\b/.test(c))
  assert(closeClass !== undefined, '应有次要动作（关闭）按钮')
  assert(/\bbtn\b/.test(closeClass), '关闭按钮必须挂 .btn 默认档')
  assert(!/\bbtn-(?:sm|lg)\b/.test(closeClass), '关闭按钮不得挂 btn-sm/btn-lg（尺寸档必须与保存一致）')
  assert(!/\bbtn-icon\b/.test(closeClass), '底部关闭按钮是文字按钮，不是图标按钮')

  // 右上角 ✕ 是图标按钮：保留 btn-icon（允许 btn-sm），不要被顺手改成文字按钮同档
  assert(
    /class="btn btn-icon btn-sm"[^>]*title="关闭"/.test(src),
    '右上角 ✕ 保持 btn btn-icon btn-sm（图标按钮例外）'
  )

  // 规范必须写死同口径，否则下个弹窗还会混排
  const guide = readFileSync(join(repoRoot, 'docs', 'ui-style-guide.md'), 'utf-8')
  assert(guide.includes('同一按钮区只允许一种尺寸档'), 'UI 规范必须写明「同一按钮区只允许一种尺寸档」')
  assert(guide.includes('关闭/取消不得小于确认/保存按钮'), 'UI 规范必须写明「关闭/取消不得小于确认/保存按钮」')

  // 全弹窗底部统一默认 md：ConfirmDialog / ModelPicker / Skills 安装弹窗不得再挂 btn-sm
  const footerAudit = [
    ['src/views/components/ConfirmDialog.vue', /<div class="modal-footer">([\s\S]*?)<\/div>/],
    ['src/views/components/ModelPickerModal.vue', /<div class="modal-footer">([\s\S]*?)<\/div>/],
    ['src/views/Skills.vue', /<div class="modal-footer">([\s\S]*?)<\/div>/]
  ]
  for (const [rel, re] of footerAudit) {
    const src = readFileSync(join(repoRoot, rel), 'utf-8')
    const footer = re.exec(src)?.[1] || ''
    assert(footer !== '', rel + ' 应有 modal-footer')
    const tags = [...footer.matchAll(/<button\b[\s\S]*?>/g)].map((m) => m[0])
    assert(tags.length >= 1, rel + ' 底部至少一个按钮')
    for (const tag of tags) {
      const cls = (tag.match(/class="([^"]*)"/) || ['', ''])[1]
      assert(/\bbtn\b/.test(cls), rel + ' 底部按钮必须挂 .btn')
      assert(!/\bbtn-(?:sm|lg)\b/.test(cls), rel + ' 底部按钮必须统一默认 md：' + cls)
    }
  }
  return '底部两钮同挂默认档（34px），所有弹窗口径一致 ✓'
})

await r.check('U33', '数据目录「更改…/立即重启」在环境任务运行期间禁用（taskRunning 闸，对抗审查 P2-6）', async () => {
  const setupSrc = readFileSync(join(repoRoot, 'src', 'views', 'Setup.vue'), 'utf-8')

  // 两个按钮都必须同时挂 dataDirBusy 与 taskRunning：环境任务在跑时禁止改目录/重启
  assert(
    /:disabled="dataDirBusy \|\| taskRunning"\s+@click="chooseDataDir"/.test(setupSrc),
    '「更改…」按钮缺少 taskRunning 禁用闸'
  )
  assert(
    /:disabled="dataDirBusy \|\| taskRunning"\s+@click="restartApp"/.test(setupSrc),
    '「立即重启」按钮缺少 taskRunning 禁用闸'
  )

  return '数据目录两按钮在任务运行期间均禁用 ✓'
})

await r.check('U37', '商家大脑/分镜按行业自适应：AI 工作室不再看到摄影预设词', async () => {
  // 预设词按 project.industry 解析：AI 行业给 AI 词、留空给通用词、摄影行业才给摄影词
  const bundle = esbuildBundle(join(repoRoot, 'plugins/marketing/ui/industryPresets.ts'), 'ui-industry-presets.mjs')
  const presetsMod = await import(pathToFileURL(bundle).href)
  const ai = presetsMod.resolveIndustryPresets('AI 工具教学')
  assertEq(ai.label, 'AI / 科技 / 知识', 'AI 行业要命中 AI 预设组')
  assert(ai.watchlist.includes('AI 工具'), 'AI 行业关注词要有 AI 工具')
  assert(!ai.watchlist.some((w) => w.includes('婚纱')), 'AI 行业不能出现婚纱词')

  const generic = presetsMod.resolveIndustryPresets('')
  assertEq(generic.label, '通用', '行业留空 → 通用组')
  assert(!generic.watchlist.some((w) => w.includes('婚纱')), '行业留空不能默认摄影词')

  const photo = presetsMod.resolveIndustryPresets('婚纱摄影工作室')
  assertEq(photo.label, '摄影', '摄影行业仍命中摄影组')

  // 子串反例：单字关键词不能把「服务/洗衣/包装」判成服饰
  assertEq(presetsMod.resolveIndustryPresets('餐饮服务').label, '餐饮 / 本地生活', '餐饮服务 → 餐饮（不是服饰）')
  assertEq(presetsMod.resolveIndustryPresets('教育服务').label, '教育 / 培训', '教育服务 → 教育')
  assertEq(presetsMod.resolveIndustryPresets('洗衣店').label, '通用', '洗衣店不能误命中服饰（单字「衣」）')
  assertEq(presetsMod.resolveIndustryPresets('包装设计').label, '通用', '包装设计不能误命中服饰（单字「包」）')
  // 具体行业优先 AI：AI 摄影按摄影、K12 辅导不硬套 AI
  assertEq(presetsMod.resolveIndustryPresets('AI 摄影').label, '摄影', 'AI 摄影 → 摄影（具体行业优先）')
  assertEq(presetsMod.resolveIndustryPresets('AI 工具教学').label, 'AI / 科技 / 知识', '纯 AI 服务 → AI 组')
  assertEq(presetsMod.resolveIndustryPresets('茶艺培训').label, '教育 / 培训', '茶艺培训 → 教育（不是餐饮）')
  assertEq(presetsMod.resolveIndustryPresets('retail design').label, '通用', '拉丁词里的 ai 不能命中 AI 组')

  const brain = readFileSync(join(repoRoot, 'plugins/marketing/ui/pages/BusinessBrain.vue'), 'utf8')
  assert(!brain.includes('WATCHLIST_INDUSTRY_PRESETS'), 'BusinessBrain 不能再直接用摄影预设')
  assert(brain.includes('resolveIndustryPresets'), 'BusinessBrain 要按行业解析预设')
  assert(!brain.includes('如 XX 摄影工作室'), '商家名占位符不能写死摄影')

  const ui = readFileSync(join(repoRoot, 'plugins/marketing/ui/pages/ContentCenter.vue'), 'utf8')
  // 业务线不再手选：写死的 4 个 tab 与老板真实行业无关时只会误导（口径从「不写死摄影」升级为「不写死任何选项」）
  assert(!ui.includes("businessLine = 'ai'"), '分镜业务线不能再写死 AI/知识 选项')
  assert(!ui.includes("businessLine === 'photography'"), '分镜业务线不能再写死摄影 tab')
  assert(ui.includes('deriveBusinessLine(marketing.currentProject?.industry'), '业务线要按商家资料行业动态推导')
  assert(ui.includes('BUSINESS_LINE_LABELS'), '行业口径展示要跟随推导结果（不再手选）')
  return 'AI/通用/摄影 分组正确；BusinessBrain/分镜不再写死摄影或业务线选项 ✓'
})

// ── U38~U41 按钮规范静态门禁 ────────────────────────────────────────────────
// 为什么要有：门禁只覆盖少数页面，按钮高度/语义靠人肉记不住。这里对全仓
// .vue 模板做静态扫描（@vue/compiler-dom 解析，零渲染），锁住四件事：
//   U38 三档高度唯一来源 + 禁止内联尺寸 + 禁止未登记的自制按钮类
//   U39 同一按钮区只允许一种尺寸档（含跨 wrapper 的视觉行）+ 输入框同行必须 md
//   U40 删除/移除/卸载/撤销/停用 → btn-danger（切换型按状态动态挂）
//   U41 按钮行间距口径（.btn-row / 上下 ≥12px / 全局 empty-card gap）
const BUTTON_LIGHT_CONTROLS = new Set([
  'tab', 'source-tab', 'seg-btn', 'version-btn', 'chip', 'profile-chip', 'swatch',
  'theme-card', 'title-btn', 'close-btn', 'mini', 'branch', 'ps-item', 'ps-current',
  'hint-link', 'link-btn', 'btn-link', 'prompt-sec-head', 'completeness-nudge', 'round-head',
  // 缩略图右上角的移除角标（16/18px，浮在图片上，不是并排动作按钮）：§3.9 已登记
  'image-ref-remove', 'cover-ref-remove',
  // 接入向导的认证方式选项卡（整卡可点，等价 radio）：§3.9 已登记
  'agent-wizard-option',
  // 工作流日志折叠轨（普通/全屏）的整轨展开按钮（40px 窄轨，height:100%）：§3.9 已登记
  'workflow-logs-expand'
])
const BUTTON_ROW_TOKEN = /^(?:flex|row|actions?|action-row|footer|modal-footer|modal-foot|page-head|section-head|card-head|toolbar|buttons?|btns|controls|status-actions|batch-btns|head-actions|input-with-action|search-row|rec-actions|model-actions|docs-row|quick-bar|agreement-actions|olddb-actions|push-actions|ps-actions|ps-form-actions|gen-actions|edit-actions|suggest-actions|clone-actions|detail-actions|copy-row|next-step-bar|workflow-bar|matter-add|quick-actions)$/

function walkVueDirs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (['node_modules', 'dist', 'dist-electron', '.git', 'test', 'data'].includes(name)) continue
      walkVueDirs(p, out)
    } else if (name.endsWith('.vue')) out.push(p)
  }
  return out
}
function templateStaticAttr(node, name) {
  const p = (node.props || []).find((x) => x.type === 6 && x.name === name)
  return p ? p.value?.content ?? '' : ''
}
function templateBoundAttr(node, name) {
  const p = (node.props || []).find((x) => x.type === 7 && x.name === 'bind' && x.arg?.content === name)
  return p ? p.exp?.content ?? '' : ''
}
function templateClasses(node) {
  return `${templateStaticAttr(node, 'class')} ${templateBoundAttr(node, 'class')}`
    .split(/\s+/).filter(Boolean)
}
function buttonNodeText(node) {
  let out = ''
  for (const c of node.children || []) {
    if (c.type === 2) out += ' ' + (c.content ?? '')
    else if (c.type === 5) out += ' ' + (c.content?.content ?? '')
    else if (c.type === 1) out += ' ' + buttonNodeText(c)
  }
  return out
}
function buttonLabel(node) {
  const text = buttonNodeText(node)
  const quoted = [...text.matchAll(/['"]([^'"]{1,30})['"]/g)].map((m) => m[1]).join(' ')
  const plain = text.replace(/['"][^'"]*['"]/g, ' ')
  return (plain + ' ' + quoted).replace(/[（(][^）)]*[）)]/g, ' ').replace(/\s+/g, ' ').trim()
}
function templateSubtreeHasClass(node, re) {
  if (!node || node.type !== 1) return false
  if (re.test(templateStaticAttr(node, 'class'))) return true
  for (const c of node.children || []) if (templateSubtreeHasClass(c, re)) return true
  return false
}
function templateCountButtons(node) {
  let n = node.type === 1 && node.tag === 'button' ? 1 : 0
  for (const c of node.children || []) if (c.type === 1) n += templateCountButtons(c)
  return n
}
// scoped CSS 里重写按钮尺寸（§2.6）：Dashboard <1100px 响应式降档是 §3.9 已登记例外
function scopedButtonSizeOverrides(files) {
  const out = []
  for (const file of files) {
    const rel = file.slice(repoRoot.length + 1).replace(/\\/g, '/')
    const src = readFileSync(file, 'utf-8')
    for (const style of src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
      const css = style[1].replace(/\/\*[\s\S]*?\*\//g, '')
      for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sel = rule[1].replace(/\s+/g, ' ').trim()
        const body = rule[2]
        if (!/\bbutton\b|(?:^|[\s>+~,])\.btn(?:-(?:sm|lg|icon))?(?![\w-])/.test(sel)) continue
        if (!/(?:^|\;)\s*(height|min-height|padding|font-size|line-height)\s*:/.test(`;${body}`)) continue
        if (/\.status-actions\s+\.btn(?![\w-])/.test(sel)) continue
        out.push(`${rel}: ${sel}`)
      }
    }
  }
  return out
}
function scanAllButtons() {
  const files = [...walkVueDirs(join(repoRoot, 'src')), ...walkVueDirs(join(repoRoot, 'plugins'))]
  const buttons = []
  const inlineStyle = []
  const noClass = []
  for (const file of files) {
    const src = readFileSync(file, 'utf-8')
    let ast
    try { ast = parseTemplate(src) } catch { continue }
    const rel = file.slice(repoRoot.length + 1).replace(/\\/g, '/')
    const visit = (node, parent) => {
      if (!node) return
      if (node.type !== 1) {
        // ROOT / TEMPLATE 容器：继续向下，template 对分组透明
        for (const child of node.children || []) visit(child, parent)
        return
      }
      node.__btnParent = parent
      const tokens = templateClasses(node)
      // .btn 也可能挂在 router-link 等非 button 标签上（语义链接按钮），尺寸规则同样适用
      if (node.tag === 'button' || tokens.includes('btn')) {
        const item = {
          rel,
          line: src.slice(0, node.loc.start.offset).split('\n').length,
          tokens,
          node,
          stat: templateStaticAttr(node, 'class'),
          dyn: templateBoundAttr(node, 'class'),
          style: templateStaticAttr(node, 'style')
        }
        if (node.tag === 'button') buttons.push(item)
        if (/(height|min-height|padding|font-size|line-height|margin)\s*:/.test(item.style)) inlineStyle.push(item)
        if (node.tag === 'button' && !tokens.includes('btn') && !tokens.some((t) => BUTTON_LIGHT_CONTROLS.has(t))) noClass.push(item)
      }
      const passParent = node.tag === 'template' ? parent : node
      for (const child of node.children || []) if (child.type === 1) visit(child, passParent)
    }
    visit(ast, null)
  }
  const isTextButton = (b) => b.tokens.includes('btn') && !b.tokens.includes('btn-icon') && !b.tokens.some((t) => BUTTON_LIGHT_CONTROLS.has(t))
  // 条件渲染的互斥分支（v-if / v-else-if / v-else）不会同时出现，不算「同区两个 primary」
  const isConditional = (b) => (b.node.props || []).some((p) => p.type === 7 && ['if', 'else-if', 'else'].includes(p.name))
  const tierOf = (b) => (b.tokens.includes('btn-sm') ? 'sm' : b.tokens.includes('btn-lg') ? 'lg' : 'md')
  const rowAncestor = (btn) => {
    let p = btn.node.__btnParent
    for (let depth = 0; p && depth < 3; depth++) {
      if (templateClasses(p).some((t) => BUTTON_ROW_TOKEN.test(t))) return p
      p = p.__btnParent
    }
    return null
  }
  // 每个按钮归到最近的视觉行；没有行容器时按直接父级；父级只有单钮时向上找「恰好包住两个按钮」的最近 wrapper，
  // 覆盖「一行两个按钮各自套一层 wrapper」的写法（左右两个 wrapper 不会被判成两个独立按钮区）。
  const groups = new Map()
  for (const b of buttons) {
    let owner = rowAncestor(b) || b.node.__btnParent
    if (owner && templateCountButtons(owner) < 2) {
      let p = owner.__btnParent
      for (let depth = 0; p && depth < 2; depth++) {
        const childCount = (p.children || []).filter((c) => c.type === 1).length
        // 只认「恰好包住两个按钮、且子元素很少」的小 wrapper，避免把同一卡片里不同区块的按钮并成一行
        if (templateCountButtons(p) === 2 && childCount <= 3) { owner = p; break }
        p = p.__btnParent
      }
    }
    if (!owner) continue
    if (!groups.has(owner)) groups.set(owner, [])
    groups.get(owner).push(b)
  }
  const mixedRows = []
  const multiPrimary = []
  for (const list of groups.values()) {
    const text = list.filter(isTextButton)
    if (text.length < 2) continue
    const tiers = [...new Set(text.map(tierOf))]
    if (tiers.length > 1) mixedRows.push({ text, tiers })
    const primaries = text.filter((b) => b.tokens.includes('btn-primary') && !isConditional(b))
    if (primaries.length > 1) multiPrimary.push(primaries)
  }
  // btn-sm 与 form-input/form-select/form-textarea 同一视觉行 = 矮 6px
  const formRowIssues = []
  for (const b of buttons) {
    if (!b.tokens.includes('btn') || tierOf(b) !== 'sm') continue
    let p = b.node.__btnParent
    for (let depth = 0; p && depth < 3; depth++) {
      const isRow = templateClasses(p).some((t) => BUTTON_ROW_TOKEN.test(t))
      if (isRow && templateSubtreeHasClass(p, /\bform-(?:input|select|textarea)\b/)) {
        formRowIssues.push(b)
        break
      }
      p = p.__btnParent
    }
  }
  // 危险动作未挂危险色（切换型允许 :class 动态出现 btn-danger）
  const dangerIssues = []
  for (const b of buttons) {
    if (!b.tokens.includes('btn')) continue
    if (!/(删除|移除|卸载|撤销|停用)/.test(buttonLabel(b.node))) continue
    if (/(?:^|\s)btn-danger(?:\s|$)/.test(b.stat) || /btn-danger/.test(b.dyn)) continue
    dangerIssues.push(b)
  }
  return { buttons, inlineStyle, noClass, mixedRows, multiPrimary, formRowIssues, dangerIssues, scopedOverrides: scopedButtonSizeOverrides(files) }
}
let BUTTON_SCAN = null
const buttonScan = () => (BUTTON_SCAN ??= scanAllButtons())
const fmtButton = (b) => `${b.rel}:${b.line} 「${buttonLabel(b.node).slice(0, 24)}」 class="${b.stat}"`

await r.check('U38', '按钮尺寸口径：三档高度只走 token、无内联尺寸、无未登记自制按钮类', async () => {
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf-8')
  assert(/\.btn\s*\{[^}]*height:\s*var\(--control-h-md\)/s.test(css), '.btn 必须高 34px（--control-h-md）')
  assert(/\.btn-sm\s*\{[^}]*height:\s*var\(--control-h-sm\)/s.test(css), '.btn-sm 必须高 28px（--control-h-sm）')
  assert(/\.btn-lg\s*\{[^}]*height:\s*var\(--control-h-lg\)/s.test(css), '.btn-lg 必须高 40px（--control-h-lg）')
  assert(/\.btn-icon\s*\{[^}]*width:\s*var\(--control-h-md\)/s.test(css), '.btn-icon 必须 34×34')
  assert(/\.btn-icon\.btn-sm\s*\{[^}]*width:\s*var\(--control-h-sm\)/s.test(css), '.btn-icon.btn-sm 必须 28×28')
  assert(/\.btn-row\s*\{[^}]*gap:\s*var\(--space-2\)/s.test(css), '全局 .btn-row 必须存在且 gap 走 --space-2')

  const scan = buttonScan()
  assertEq(scan.inlineStyle.length, 0, '按钮禁止内联 height/padding/font-size/margin：' + scan.inlineStyle.map(fmtButton).join('; '))
  assertEq(scan.noClass.length, 0, '按钮必须是 .btn 体系或登记过的非按钮控件：' + scan.noClass.map(fmtButton).join('; '))
  // scoped CSS 也不准重写按钮尺寸（§3.9 登记的 Dashboard <1100px 响应式降档除外）
  assertEq(scan.scopedOverrides.length, 0, 'scoped CSS 禁止重写 .btn/button 尺寸：' + scan.scopedOverrides.join('; '))
  return `尺寸 token 三档 + .btn-row 就位；${scan.buttons.length} 个按钮：内联尺寸 0、未登记自制类 0 ✓`
})

await r.check('U39', '同一按钮区尺寸档一致：视觉行不混 sm/md/lg、输入框同行必须 md、每区只一个 primary', async () => {
  const scan = buttonScan()
  const mixed = scan.mixedRows.map((g) => g.text.map(fmtButton).join(' + ')).join(' | ')
  assertEq(scan.mixedRows.length, 0, '同一按钮区混排尺寸档：' + mixed)
  assertEq(scan.formRowIssues.length, 0, 'btn-sm 与输入框/下拉框同行（矮 6px）：' + scan.formRowIssues.map(fmtButton).join('; '))
  const multi = scan.multiPrimary.map((g) => g.map(fmtButton).join(' + ')).join(' | ')
  assertEq(scan.multiPrimary.length, 0, '同一按钮区出现多个 btn-primary：' + multi)
  return '视觉行尺寸档唯一、输入框同行按钮均 md、同区 primary 唯一 ✓'
})

await r.check('U40', '危险动作语义：删除/移除/卸载/撤销/停用 → btn-danger（切换型动态挂色）', async () => {
  const scan = buttonScan()
  assertEq(scan.dangerIssues.length, 0, '危险动作未挂 btn-danger：' + scan.dangerIssues.map(fmtButton).join('; '))

  const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
  // 静态危险动作
  assert(/class="btn btn-sm btn-danger"[^>]*@click="askRemove/.test(read('src/views/Skills.vue')), 'Skills「移除」必须是 btn-danger')
  assert(/class="btn btn-danger"\s+@click="removeLocalModel"/.test(read('src/views/ObsidianPage.vue')), 'Obsidian「卸载」必须是 btn-danger')
  assert(/class="btn btn-danger"[\s\S]{0,200}clearImageKeyHandler/.test(read('plugins/marketing/ui/pages/ContentCenter.vue')), '内容中心「清除配图 Key」必须是 btn-danger')
  assert(/class="btn btn-sm btn-danger" @click\.stop="removeItem\(k\)"/.test(read('plugins/marketing/ui/pages/KnowledgeBase.vue')), '资料库「删除」必须是 btn-danger')
  // 切换型：按当前状态动态挂 danger/primary（或 success）
  assert(/gateEnabled \? 'btn-danger' : 'btn-primary'/.test(read('src/views/Logs.vue')), '审批闸门切换必须动态 danger↔primary')
  assert(/granted \? 'btn-danger' : 'btn-primary'/.test(read('src/views/PluginManager.vue')), '插件权限切换必须动态 danger↔primary')
  assert(/proactiveEnabled \? 'btn-danger' : 'btn-primary'/.test(read('src/character/CharacterPage.vue')), '主动消息切换必须动态 danger↔primary')
  assert(/:class="\{ 'btn-success': m\.status !== 'active' \}"/.test(read('plugins/work/ui/pages/RecordsPage.vue')), '事项「归档」不是删除（可恢复），只给「恢复」挂 success，归档保持无修饰')
  // 非危险动作不得染红（清空/重置/缓存不删持久数据）
  assert(/<button class="btn" @click="clearLogs">/.test(read('src/views/Logs.vue')), 'Logs「清空」日志不是删除，保持无修饰 .btn')
  assert(/class="btn" :disabled="busy" @click="clearCache">清理缓存/.test(read('src/views/voice/VoicePage.vue')), '语音「清理缓存」不是危险动作，保持无修饰 .btn')
  return '危险动作全部挂 btn-danger（切换型动态）；清空/缓存保持无修饰 ✓'
})

await r.check('U41', '按钮行间距：.btn-row 统一 gap、按钮行与正文 ≥12px、空态卡 gap 走 token', async () => {
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf-8')
  assert(/\.empty-card\s*\{[^}]*gap:\s*var\(--space-3\)/s.test(css), '全局 .empty-card 的 gap 必须是 --space-3（按钮与正文 ≥12px）')

  const guide = readFileSync(join(repoRoot, 'docs', 'ui-style-guide.md'), 'utf-8')
  for (const phrase of [
    '尺寸档唯一口径', '同行控件同高', '危险动作语义', '按钮行与间距', '已登记的按钮级例外',
    // 2026-12 可读性/组件收口批次：规范必须先写清楚，代码才有判定依据
    '文字三级色', 'page-container', 'Toast 是全局单例', '数据表格', '浮层菜单', '空态 `', '主题可读性门禁'
  ]) {
    assert(guide.includes(phrase), `UI 规范必须写明「${phrase}」`)
  }

  const expectMarginTop = [
    ['src/views/PluginManager.vue', /\.actions\s*\{[^}]*margin-top:\s*var\(--space-3\)/s, '插件管理 .actions 按钮行须与上文隔 12px'],
    ['src/views/Logs.vue', /\.approval-head\s*\{[^}]*margin-bottom:\s*var\(--space-3\)/s, '审批卡头按钮行须与状态正文隔 12px'],
    ['src/views/Skills.vue', /\.update-actions\s*\{[^}]*margin-top:\s*var\(--space-3\)/s, '技能更新按钮行须与勾选列表隔 12px'],
    ['src/views/ChannelsPage.vue', /\.docs-row\s*\{[^}]*gap:\s*var\(--space-2\)/s, '渠道文档按钮行须有 8px 间距'],
    ['plugins/marketing/ui/pages/ContentCenter.vue', /\.gen-actions\s*\{[^}]*gap:\s*var\(--space-2\)/s, '内容中心生成面板按钮行须有 8px 间距']
  ]
  for (const [rel, re, msg] of expectMarginTop) {
    assert(re.test(readFileSync(join(repoRoot, rel), 'utf-8')), msg)
  }

  // 静态内联 margin 表达按钮间距已收编：按钮行内联样式必须在 U38 归零
  const inline = buttonScan().inlineStyle
  assertEq(inline.length, 0, '按钮不得用内联 margin/尺寸表达间距：' + inline.map(fmtButton).join('; '))
  return '按钮行 gap/上下间距走 token；内联间距 0 ✓'
})

// ── U44 Phase 2.6 模型用量卡片：静态结构/口径/分桶/控件/样式门禁（不挂载） ──
await r.check('U44', '模型用量卡片：按调用累计口径/小时天分桶/缓存下拉/未知段可见/零全局样式冲突', async () => {
  const card = readFileSync(join(repoRoot, 'src/views/components/SessionUsageCard.vue'), 'utf8')
  const dash = readFileSync(join(repoRoot, 'src/views/Dashboard.vue'), 'utf8')

  // 挂载位置：在「最新日志」卡片上方（用模板里的组件标签比较，避开 script 区 import 与侧栏同名文案）
  const tplEnd = dash.indexOf('<script')
  const tpl = dash.slice(0, tplEnd > 0 ? tplEnd : dash.length)
  const cardPos = tpl.indexOf('<SessionUsageCard')
  // 真正的日志卡片标题是 <h3>最新日志</h3>（模板里「最新日志」还在别处出现，不能用裸 indexOf）
  const logHeadingPos = tpl.indexOf('<h3>最新日志</h3>')
  assert(cardPos > 0, '模板必须包含 SessionUsageCard 标签')
  assert(logHeadingPos > cardPos, '用量卡片必须在最新日志卡片上方')
  assert(/<SessionUsageCard\s*\/>/.test(tpl), '卡片无 props 挂载（取数与网关就绪无关）')
  assert(/import SessionUsageCard from '@\/views\/components\/SessionUsageCard\.vue'/.test(dash), 'Dashboard 显式 import 卡片')
  // Phase 2.6：数据源是本地 agent 库，与网关 ready 无关 → 旧的 gateway-ready 门禁必须删干净
  assert(!tpl.includes('gateway-ready') && !dash.includes('gatewayReady'), 'Dashboard 不再传 gateway-ready/gatewayReady')
  assert(!card.includes('gatewayReady') && !card.includes('defineProps'), '卡片不再声明 gatewayReady prop')
  assert(!card.includes('网关启动中'), '删掉「网关启动中」未就绪提示态')

  // 口径文案必须显式（PLAN §3.4.1 / Phase 2.6）
  assert(card.includes('模型用量（按调用累计）'), '标题标注按调用累计')
  for (const phrase of ['按调用累加', '单日按小时 / 跨日按天', '合计 = 新输入 + 缓存读 + 输出', '不是账单']) {
    assert(card.includes(phrase), `口径文案缺「${phrase}」`)
  }
  // 旧口径残渣不得回潮（逐调用口径没有「空 tokens 会话/未知日期会话」概念）
  assert(!card.includes('emptyTokenSessions'), '不再有空 tokens 会话单独计数')
  assert(!card.includes('unknownDateSessions'), '不再有未知日期会话计数')

  // 控件：维度切换、模型下拉、1/7/30 天、自定义、缓存时长、刷新
  assert(/quickRanges\s*=\s*\[1,\s*7,\s*30\]/.test(card), '快捷范围 1/7/30 天')
  assert(card.includes('type="date"'), '自定义起止日期控件')
  assert(card.includes("'model'") && card.includes("'plugin'"), '按模型/按插件两种维度')
  assert(/MAX_DAYS\s*=\s*30/.test(card), '范围上限 30 天常量')
  assert(card.includes('spanDays > MAX_DAYS'), '客户端拦截自定义区间 >30 天')
  // 控制流断言（不只看字符串存在）：超界分支必须在任何 IPC 调用之前 return
  const applyBlock = card.slice(card.indexOf('function applyCustom()'), card.indexOf('function applyCustom()') + 600)
  assert(applyBlock.includes('spanDays > MAX_DAYS') && /return/.test(applyBlock), '超界分支含 return 中断')
  assert(!applyBlock.includes('sessionsSummary'), 'applyCustom 不直接发 IPC（校验先于请求）')
  assert(/cacheMinutesOptions\s*=\s*\[5,\s*15,\s*30,\s*60\]/.test(card), '缓存下拉 5/15/30/60 分钟')
  assert(card.includes('umi.sessionUsage.cacheMinutes'), '缓存时长 localStorage key')
  assert(card.includes('refresh: true'), '刷新/重试按钮强制取数（refresh:true）')

  // 插件维度可见说明 + 会话数口径 title（对抗审查修复：不只靠 hover title，触屏也能看到）
  assert(card.includes('（按插件汇总全部模型）'), '插件维度给可见说明「（按插件汇总全部模型）」')
  assert(/v-if="groupBy === 'plugin'"/.test(card), '说明只在插件维度显示')
  assert(card.includes('sessionCountHint'), '会话数有口径提示（title）')
  assert(card.includes('窗口内出现过的不同会话数'), '会话数 title 说明全量口径（跨时段去重）')
  assert(card.includes('同一会话跨时段可能重复计数'), '按模型筛选时提示会话数可能重复')
  // 错误文案指向「本地用量库」（Phase 2.6 数据源已不是 OpenClaw 网关）
  assert(card.includes('本地用量库尚未就绪或读取失败'), 'OPENCLAW_NOT_READY 文案指向本地用量库')
  assert(card.includes('读取本地用量库超时'), 'OPENCLAW_TIMEOUT 文案指向本地用量库')
  // 渲染端缓存上限 8、写入走 rememberSummary（与主进程 LRU 对齐，自定义区间不会无限累积）
  assert(/SUMMARY_CACHE_MAX\s*=\s*8/.test(card), '渲染端缓存上限 8')
  assert(card.includes('rememberSummary('), '缓存写入走 rememberSummary（超限淘汰）')
  // 图表刻度按「柱内堆叠总和」取 max：按单段取会让同一时段多段时柱顶超出 viewBox 被裁
  assert(
    /stackTotals/.test(card) && /Math\.max\(1,\s*\.\.\.stackTotals\.values\(\)\)/.test(card),
    '图表刻度按柱内堆叠总和取 max'
  )

  // 分桶：单日固定 24 根小时柱（含无数据整点），跨日按主进程返回的自然日
  assert(/HOURS_PER_DAY\s*=\s*24/.test(card), 'hour 固定 24 根柱常量')
  assert(card.includes('hourKeysOfDay'), 'hour 桶键由 hourKeysOfDay 铺满一天')
  assert(/Array\.from\(\{\s*length:\s*HOURS_PER_DAY/.test(card), 'hourKeysOfDay 按 HOURS_PER_DAY 生成')
  assert(/view\.bucket !== 'hour'[\s\S]{0,120}view\.bucketKeys/.test(card), 'day 桶直接用主进程返回的连续自然日')
  assert(card.includes('sameLocalDay'), '自定义区间同一天 → hour 推导')

  // 堆叠 SVG + tooltip（逐调用口径字段齐全）
  assert(/<svg[\s\S]*?v-for="bar in chart\.bars"/.test(card), '手写 SVG 堆叠柱状图')
  assert(/<title>\{\{ tooltip\(/.test(card), '每段带 title tooltip')
  const tooltipBlock = card.slice(card.indexOf('function tooltip'), card.indexOf('function tooltip') + 700)
  for (const field of ['cacheReadTokens', 'inputTokens', 'outputTokens', 'totalTokens', 'callCount', 'sessionCount']) {
    assert(tooltipBlock.includes(field), `tooltip 缺字段 ${field}`)
  }
  for (const label of ['调用数：', '缓存读：', '新输入：', '输出：', '合计：', '会话数：']) {
    assert(tooltipBlock.includes(label), `tooltip 缺标签 ${label}`)
  }

  // unknown / __no_model__ 始终可见（不藏进「其它」）
  assert(/FIXED_COLORS[\s\S]*unknown/.test(card) && /FIXED_COLORS[\s\S]*__no_model__/.test(card), 'unknown/未知模型有固定语义色')
  assert(card.includes('segmentsByModel') && card.includes('segmentsByPlugin'), '图例吃两个维度的段列表')
  assert(card.includes('__no_model__') && card.includes('未知模型'), '未知模型占位段参与图例')

  // 三态 + 错误按 code 分支（渲染端禁止 message.includes）
  assert(card.includes('所选范围内暂无调用用量数据'), '空数据态文案')
  assert(card.includes('模型用量暂不可用'), '首帧失败态文案')
  assert(card.includes('正在读取本地用量库'), '无缓存首次加载态')
  for (const code of ['OPENCLAW_NOT_READY', 'OPENCLAW_TIMEOUT', 'VALIDATION_ERROR', 'DB_ERROR']) {
    assert(card.includes(code), `错误码 ${code} 有可读文案（按 code 分支）`)
  }
  assert(card.includes("|| 'UNKNOWN'"), '取 error.code，未知码兜底 UNKNOWN')
  assert(!card.includes('message.includes('), '渲染端禁止 message.includes 判错')
  assert(!/window\.(confirm|alert)\(/.test(card), '禁止 window.confirm/alert')

  // 模块级缓存必须在 <script setup> 之外（否则每次挂载都重建，跨挂载缓存失效）
  const cacheAt = card.indexOf('const SUMMARY_CACHE')
  const setupTagAt = card.lastIndexOf('<script setup')
  assert(cacheAt > 0 && setupTagAt > cacheAt, 'SUMMARY_CACHE 在模块作用域（普通 <script>），挂载不重建')
  assert(/SUMMARY_CACHE\.get\(/.test(card) && /SUMMARY_CACHE\.set\(/.test(card), '缓存有读有写')

  // 样式块不得出现裸 hex（颜色只在脚本常量）、不得 rem、不得重定义全局保留类
  const styleBlocks = [...card.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1])
  const styleCss = styleBlocks.join('\n')
  assert(!/#[0-9a-fA-F]{3,8}\b/.test(styleCss), '样式块无裸 hex 颜色')
  assert(!/[0-9.]+\brem\b/.test(styleCss), '样式块无 rem')
  for (const cls of ['.btn', '.card', '.badge', '.form-input', '.form-select', '.alert', '.toast']) {
    const re = new RegExp(`(?:^|\\})\\s*${cls.replace('.', '\\.')}(?![\\w-])[^{]*\\{`, 'm')
    assert(!re.test(styleCss), `不得在 scoped 重定义全局类 ${cls}`)
  }
  return '卡片结构/口径/分桶/缓存/样式门禁 ✓'
})

// ── U45 Phase 2.6 模型用量卡片：真挂载（新契约 payload + 模块级缓存 + 本地切维度 + 三态） ──
await r.check('U45', '模型用量卡片挂载：新契约参数/同窗口缓存 0 IPC/本地切维/24 小时柱/空态/失败重试', async () => {
  const CH = 'usage:sessions:summary'
  const DAY_MS = 86_400_000
  const usageCalls = () => calls().filter((c) => c.channel === CH)
  const flush = async (n = 8) => {
    for (let i = 0; i < n; i++) await new Promise((s) => setTimeout(s, 0))
  }
  function* walk(node) {
    if (!node) return
    yield node
    for (const c of node.children ?? []) yield* walk(c)
  }
  const textOf = (n) => (n.children ?? []).map((c) => c.text ?? '').join('')
  const findButton = (root, text) => {
    for (const n of walk(root)) if (n.tag === 'button' && textOf(n).includes(text)) return n
    return null
  }
  const optionText = (n) => textOf(n).trim()
  const findSelect = (root, pred) => {
    for (const n of walk(root)) if (n.tag === 'select' && pred(n)) return n
    return null
  }
  const countTag = (root, tag) => [...walk(root)].filter((n) => n.tag === tag).length
  /** 模拟 v-model 下拉：selected 标记 + change 监听（宿主对象树不实现 DOM 的 selected 联动） */
  function fireSelect(select, label) {
    const options = (select.children ?? []).filter((c) => c.tag === 'option')
    const target = options.find((o) => optionText(o) === label)
    assert(target, `下拉缺选项「${label}」`)
    for (const o of options) o.selected = false
    target.selected = true
    const handler = select.listeners?.change?.[0] ?? select.props.onChange
    assert(typeof handler === 'function', '下拉绑定 change 处理器')
    handler({ target: select })
  }

  // 新契约：model/plugin 双维度的逐调用聚合（totalTokens = input + cacheRead + output）
  const pad2 = (n) => String(n).padStart(2, '0')
  const dateKeyOf = (ms) => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  }
  const now = Date.now()
  const today = dateKeyOf(now)
  const yesterday = dateKeyOf(now - DAY_MS)
  const makeBucket = (dim, bucketKey, segment, inputTokens, outputTokens, cacheReadTokens, callCount, sessionCount) => ({
    dim,
    bucketKey,
    segment,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens,
    callCount,
    sessionCount
  })
  const modelBucket = (...args) => makeBucket('model', ...args)
  const pluginBucket = (...args) => makeBucket('plugin', ...args)
  const daySummary = {
    window: { startMs: now - 6 * DAY_MS, endMs: now, days: 7, maxDays: 30 },
    bucket: 'day',
    bucketKeys: [yesterday, today],
    segmentsByModel: ['model-a', 'model-b', '__no_model__'],
    segmentsByPlugin: ['host', 'work'],
    buckets: [
      modelBucket(yesterday, 'model-a', 100, 20, 80, 2, 1),
      modelBucket(today, 'model-a', 150, 30, 120, 3, 2),
      modelBucket(today, 'model-b', 50, 10, 10, 1, 1),
      modelBucket(yesterday, '__no_model__', 0, 0, 0, 0, 0),
      pluginBucket(yesterday, 'host', 150, 30, 100, 3, 1),
      pluginBucket(today, 'work', 150, 30, 110, 3, 3)
    ],
    totals: { inputTokens: 300, outputTokens: 60, cacheReadTokens: 210, totalTokens: 570, callCount: 6, sessionCount: 4 },
    models: ['model-a', 'model-b'],
    fetchedAt: now,
    stale: false
  }
  const refreshedDaySummary = {
    ...daySummary,
    totals: { inputTokens: 350, outputTokens: 60, cacheReadTokens: 220, totalTokens: 630, callCount: 7, sessionCount: 5 },
    fetchedAt: Date.now()
  }
  const emptySummary = {
    window: { startMs: now - 29 * DAY_MS, endMs: now, days: 30, maxDays: 30 },
    bucket: 'day',
    bucketKeys: [],
    segmentsByModel: [],
    segmentsByPlugin: [],
    buckets: [],
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, callCount: 0, sessionCount: 0 },
    models: [],
    fetchedAt: Date.now(),
    stale: false
  }
  const todayStart = (() => {
    const d = new Date(now)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  })()
  const hourKeys = Array.from({ length: 24 }, (_, h) => `${today}T${pad2(h)}`)
  const hourSummary = {
    window: { startMs: todayStart, endMs: now, days: 1, maxDays: 30 },
    bucket: 'hour',
    bucketKeys: hourKeys,
    segmentsByModel: ['model-a'],
    segmentsByPlugin: ['host'],
    buckets: hourKeys.map((key) => modelBucket(key, 'model-a', 10, 0, 0, 1, 1)),
    totals: { inputTokens: 240, outputTokens: 0, cacheReadTokens: 0, totalTokens: 240, callCount: 24, sessionCount: 24 },
    models: ['model-a'],
    fetchedAt: Date.now(),
    stale: false
  }

  // 卡片模块编译一次：模块级 SUMMARY_CACHE 在同一 test 进程里跨挂载存活（生产行为）
  delete globalThis.localStorage // 存储不可用也不能抛（readCacheMinutes try/catch → 默认 30 分钟）
  const cardBundle = compileVuePage('src/views/components/SessionUsageCard.vue', 'ui-session-usage', {
    routerStub: stubs.routerStub
  })
  const cardMod = await import(pathToFileURL(cardBundle).href)
  async function mountCard(mod, ipcMap) {
    setIpc(ipcMap)
    const mounted = await mountPage(mod.default, { api })
    if (mounted.mountError) throw new Error('用量卡片挂载异常: ' + mounted.mountError.message)
    await flush()
    return mounted
  }

  // 1) 首次挂载：1 次 IPC，参数 = 默认 7 天 / day / 30 分钟缓存，且不带 model/refresh
  const first = await mountCard(cardMod, { [CH]: daySummary })
  assertEq(first.warnings.filter((w) => w.includes('[Vue warn]')).length, 0, '挂载无 Vue 警告')
  const firstCalls = usageCalls()
  assertEq(firstCalls.length, 1, '首次挂载只发 1 次 usage:sessions:summary')
  assertDeepEq(
    firstCalls[0].args[0],
    { days: 7, bucket: 'day', maxAgeMs: 30 * 60 * 1000 },
    '首挂参数：days=7 / bucket=day / maxAgeMs=1800000（默认 30 分钟）'
  )
  assert(
    !('model' in firstCalls[0].args[0]) && !('refresh' in firstCalls[0].args[0]),
    '首挂不带 model/refresh（模型筛选、刷新都由本地状态表达）'
  )
  assert(first.html.includes('模型用量（按调用累计）'), '渲染卡片标题')
  assert(first.html.includes('调用 6 次') && first.html.includes('合计 570'), '摘要行渲染调用数/合计')
  assert(first.html.includes('缓存读 210（36.8%）'), '摘要行渲染缓存读占比（210/570）')
  assert(first.html.includes('model-a') && first.html.includes('model-b') && first.html.includes('未知模型'), '图例含两个模型 + 未知模型')
  assert(first.html.includes('5 分钟') && first.html.includes('60 分钟'), '缓存下拉四档渲染')
  assert(countTag(first.root, 'rect') >= 3, '渲染堆叠 rect')
  assert(/<svg/.test(first.html), '渲染 SVG 图表')

  // 2) 同窗口二次挂载：命中模块级缓存 → 0 IPC，且首帧直接有数据（不闪空态）
  const second = await mountCard(cardMod, { [CH]: daySummary })
  assertEq(usageCalls().length, 0, '同窗口二次挂载命中模块级缓存 → 0 IPC')
  assert(second.html.includes('合计 570'), '二次挂载直接渲染缓存数据')

  // 3) 维度/模型/缓存时长都是纯本地状态：切换不新增 IPC
  const storage = new Map()
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  }
  const live = () => serialize(second.root)
  findButton(second.root, '按插件').props.onClick()
  await flush()
  assertEq(usageCalls().length, 0, '切「按插件」纯本地重算，0 IPC')
  assert(live().includes('宿主（host）') && live().includes('工作（work）'), '插件维度图例渲染')
  assert(live().includes('（按插件汇总全部模型）'), '插件维度渲染可见说明「（按插件汇总全部模型）」')
  const sessionSpan = [...walk(second.root)].find(
    (n) => n.tag === 'span' && textOf(n).includes('会话') && String(n.props?.title ?? '').includes('窗口内')
  )
  assert(sessionSpan, '会话数带口径 title（窗口内出现过的不同会话数）')
  const modelSelect = findSelect(second.root, (n) =>
    (n.children ?? []).some((c) => c.tag === 'option' && optionText(c) === '全部模型')
  )
  assert(modelSelect, '模型下拉存在')
  assertEq(modelSelect.props.disabled, true, '插件维度禁用模型下拉')
  findButton(second.root, '按模型').props.onClick()
  await flush()
  assertEq(usageCalls().length, 0, '切回「按模型」仍 0 IPC')

  fireSelect(modelSelect, 'model-a')
  await flush()
  assertEq(usageCalls().length, 0, '改模型下拉 0 IPC（本地筛选）')
  assert(live().includes('合计 500') && live().includes('调用 5 次'), '按模型本地汇总 model-a（500 / 5 次）')
  fireSelect(modelSelect, '全部模型')
  await flush()
  assert(live().includes('合计 570'), '切回全部模型恢复总合计')

  const cacheSelect = findSelect(second.root, (n) =>
    (n.children ?? []).some((c) => c.tag === 'option' && optionText(c) === '5 分钟')
  )
  assert(cacheSelect, '缓存时长下拉存在')
  fireSelect(cacheSelect, '5 分钟')
  await flush()
  assertEq(usageCalls().length, 0, '改缓存时长不触发取数')
  assertEq(storage.get('umi.sessionUsage.cacheMinutes'), '5', '缓存时长持久化到 localStorage')

  // 4) 刷新：refresh:true 强制取数；maxAgeMs 跟随所选缓存时长（5 分钟）
  setIpc({ [CH]: refreshedDaySummary })
  findButton(second.root, '刷新').props.onClick()
  await flush()
  const refreshCalls = usageCalls()
  assertEq(refreshCalls.length, 1, '刷新发 1 次请求')
  assertEq(refreshCalls[0].args[0].refresh, true, '刷新带 refresh:true 强制取数')
  assertEq(refreshCalls[0].args[0].maxAgeMs, 5 * 60 * 1000, '所选缓存 5 分钟 → maxAgeMs=300000')
  assert(live().includes('合计 630'), '刷新后渲染新数据')

  // 5) 空态：callCount=0 渲染明确空态文案（30 天窗口与已有缓存 key 不同 → 真取数）
  setIpc({ [CH]: emptySummary })
  findButton(second.root, '30 天').props.onClick()
  await flush()
  const emptyCalls = usageCalls()
  assertEq(emptyCalls.length, 1, '切 30 天发 1 次请求')
  assertEq(emptyCalls[0].args[0].days, 30, '请求 days=30')
  assertEq(emptyCalls[0].args[0].bucket, 'day', '跨日窗口按天分桶')
  assert(live().includes('所选范围内暂无调用用量数据'), 'callCount=0 渲染空态文案')

  // 6) 单日窗口：bucket=hour + 固定 24 根小时柱（每根 1 段）
  setIpc({ [CH]: hourSummary })
  findButton(second.root, '1 天').props.onClick()
  await flush()
  const hourCalls = usageCalls()
  assertEq(hourCalls.length, 1, '切 1 天发 1 次请求')
  assertEq(hourCalls[0].args[0].days, 1, '请求 days=1')
  assertEq(hourCalls[0].args[0].bucket, 'hour', '单日窗口按小时分桶')
  assertEq(countTag(second.root, 'rect'), 24, '1 天窗口渲染 24 根小时柱')
  assertEq(countTag(second.root, 'g'), 24, '24 个时段分组（含无数据整点）')
  assert(live().includes('00:00') && live().includes('21:00'), '小时轴标签（每 3 小时）')
  assert(live().includes('调用 24 次') && live().includes('合计 240'), '小时汇总渲染')

  // 7) 首帧失败态：全新模块（缓存独立）→ 只按 code 分支渲染 + 重试可恢复
  delete globalThis.localStorage
  const failBundle = compileVuePage('src/views/components/SessionUsageCard.vue', 'ui-session-usage-fail', {
    routerStub: stubs.routerStub
  })
  const failMod = await import(pathToFileURL(failBundle).href)
  const failed = await mountCard(failMod, {
    [CH]: () => {
      const e = new Error('boom')
      e.code = 'OPENCLAW_NOT_READY'
      throw e
    }
  })
  assertEq(usageCalls().length, 1, '失败挂载仍只发 1 次请求')
  assert(failed.html.includes('模型用量暂不可用'), '无缓存首帧失败渲染可读错误态')
  assert(failed.html.includes('OPENCLAW_NOT_READY'), '失败态展示 error.code（按 code 分支）')
  assert(findButton(failed.root, '重试') !== null, '失败态有重试按钮')
  const failedLive = () => serialize(failed.root)
  setIpc({ [CH]: { ...daySummary, fetchedAt: Date.now() } })
  findButton(failed.root, '重试').props.onClick()
  await flush()
  const retryCalls = usageCalls()
  assertEq(retryCalls.length, 1, '重试发 1 次请求')
  assertEq(retryCalls[0].args[0].refresh, true, '重试带 refresh:true')
  assert(failedLive().includes('合计 570'), '重试成功后渲染数据')
  assert(!failedLive().includes('模型用量暂不可用'), '成功后错误态消失')
  return '挂载参数/模块缓存/本地切换/24 小时柱/空态/失败重试 ✓'
})

// ── U46~U48 组件使用门禁（2026-12 样式规范收口）────────────────────────────
// 为什么要有：规范写了组件类，但「该用组件的地方」靠人肉记不住；历史上出现过
// 49 次 showToast 无渲染节点、插件页各造 toast/弹窗、select 误用 form-input 等。
// 这里只做静态扫描，锁住三类最容易回归的结构：
//   U46 Toast 单例 + 全局 ToastHost（页面不得再自建 toast 容器）
//   U47 页面骨架统一 .page-container/.page-head（禁止本地 page-header；Terminal 为文档化例外）
//   U48 弹窗/表单控件必须走全局类（禁本地 modal-mask；select/textarea 不得用 form-input）
function allVueFiles() {
  return [...walkVueDirs(join(repoRoot, 'src')), ...walkVueDirs(join(repoRoot, 'plugins'))]
}
function relPath(abs) {
  return abs.slice(repoRoot.length + 1).replace(/\\/g, '/')
}
function scopedStyleText(src) {
  return [...src.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/g)]
    .filter((m) => /\bscoped\b/.test(m[1]))
    .map((m) => m[2].replace(/\/\*[\s\S]*?\*\//g, ''))
    .join('\n')
}

await r.check('U46', 'Toast 统一：useToast 模块级单例 + App 挂载全局 ToastHost，页面不再自建容器', async () => {
  const useToastSrc = readFileSync(join(repoRoot, 'src', 'composables', 'useToast.ts'), 'utf8')
  assert(/^const toast = ref<ToastState \| null>\(null\)$/m.test(useToastSrc), 'useToast 的 toast 必须是模块级单例（页面共享同一份状态）')
  assert(/export function showToast\(/.test(useToastSrc), '必须导出独立 showToast（页面可只调函数、不拿状态）')
  assert(!/export function useToast[\s\S]{0,400}const toast = ref/.test(useToastSrc), '不得在 useToast 内重新 new ref（会造成提示静默）')

  const app = readFileSync(join(repoRoot, 'src', 'App.vue'), 'utf8')
  assert(/import ToastHost from '@\/views\/components\/ToastHost\.vue'/.test(app), 'App.vue 必须 import ToastHost')
  assert(/<ToastHost\s*\/>/.test(app), 'App.vue 必须挂载 <ToastHost />')
  const host = readFileSync(join(repoRoot, 'src', 'views', 'components', 'ToastHost.vue'), 'utf8')
  assert(host.includes('class="toast-container"'), 'ToastHost 渲染 .toast-container')
  assert(host.includes('role="status"') && host.includes('aria-live="polite"'), 'ToastHost 必须有 role=status + aria-live')
  // 插件经 SDK re-export 宿主 useToast：必须指向同一文件，否则插件提示会落到另一份 ref（静默）
  const sdk = readFileSync(join(repoRoot, 'plugin-sdk', 'src', 'client-official.ts'), 'utf8')
  assert(sdk.includes("export { useToast } from '../../src/composables/useToast'"), 'plugin-sdk 必须 re-export 宿主同一 useToast 模块')

  const toastMod = await import(
    pathToFileURL(bundleEntry('src/composables/useToast.ts', 'ui-use-toast.mjs', { externals: ['vue'] })).href
  )
  assertEq(toastMod.toastDuration('已保存', 'success'), 3500, 'success 提示最短展示 3.5s（原固定 2.5s 太短）')
  assertEq(toastMod.toastDuration('已保存', 'info'), 3500, 'info 提示最短展示 3.5s')
  assertEq(toastMod.toastDuration('较短警告', 'warning'), 5000, 'warning 提示最短展示 5s')
  assertEq(toastMod.toastDuration('较短错误', 'error'), 6500, 'error 提示最短展示 6.5s')
  assertEq(toastMod.toastDuration('错'.repeat(80), 'error'), 7900, '长错误文案按阅读时间延长到 7.9s')
  assertEq(toastMod.toastDuration('错'.repeat(500), 'error'), 12000, '超长文案时长封顶 12s')
  assertEq(toastMod.toastDuration('', 'error'), 6500, '空文案不抛错并回退类型最短时长')
  assertEq(toastMod.resolveToastDuration('已保存', 'success', 5000), 5000, '显式 duration 优先')
  assertEq(toastMod.resolveToastDuration('已保存', 'success', 0), 3500, 'duration=0 回退自动时长')
  assertEq(toastMod.resolveToastDuration('已保存', 'success', -1), 3500, '负数 duration 回退自动时长')
  assertEq(toastMod.resolveToastDuration('已保存', 'success', Number.NaN), 3500, 'NaN duration 回退自动时长')
  assertEq(
    toastMod.resolveToastDuration('已保存', 'success', Number.POSITIVE_INFINITY),
    3500,
    '非有限 duration 回退自动时长'
  )
  // showToast 真接入路径：捕获 setTimeout 的延迟，防纯函数通过但调用处仍写死/忽略第三参数
  const realSetTimeout = globalThis.setTimeout
  const toastDelays = []
  try {
    globalThis.setTimeout = (_fn, ms) => {
      toastDelays.push(ms)
      return 1
    }
    toastMod.showToast('已保存', 'success')
    toastMod.showToast('已保存', 'warning', 5000)
    toastMod.showToast('已保存', 'error', 5000)
    assertDeepEq(toastDelays, [3500, 5000, 5000], 'showToast 用自动时长且显式 duration 生效')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }

  const offenders = []
  for (const file of allVueFiles()) {
    const rel = relPath(file)
    if (rel === 'src/views/components/ToastHost.vue') continue
    const src = readFileSync(file, 'utf8')
    // 按 class token 精确匹配：`plugin-toast` 不算；`class="toast success"` / 单引号也算
    const staticClasses = [...src.matchAll(/class\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => m[1] ?? m[2] ?? '')
    const staticToast = staticClasses.some((v) => v.split(/\s+/).some((t) => t === 'toast' || t === 'toast-container'))
    // 动态 class 只有真的渲染「toast 节点」才算违规（:class="{'toast-ok':x}" 不算）
    const boundClasses = [...src.matchAll(/:class\s*=\s*"([^"]*)"/g)].map((m) => m[1])
    const boundToast = boundClasses.some((v) => /['"]toast(?:-container)?['"]|\btoast\.(?:type|msg)\b/.test(v))
    if (staticToast || boundToast) offenders.push(rel)
  }
  assertEq(offenders.length, 0, '页面不得再自建 toast 容器/裸 toast（统一由 ToastHost 渲染）：' + offenders.join('; '))
  return 'Toast 状态单例 + 全局 ToastHost + 页面零自建 ✓'
})

await r.check('U47', '页面骨架统一：页面根节点 .page-container、页头 .page-head，禁止本地 page-header', async () => {
  const pageFiles = [
    ...readdirSync(join(repoRoot, 'src', 'views'))
      .filter((n) => n.endsWith('.vue') && n !== 'TerminalPage.vue')
      .map((n) => join(repoRoot, 'src', 'views', n)),
    join(repoRoot, 'src', 'views', 'voice', 'VoicePage.vue'),
    join(repoRoot, 'src', 'character', 'CharacterPage.vue'),
    ...reAddDir(join(repoRoot, 'plugins', 'work', 'ui', 'pages')),
    ...reAddDir(join(repoRoot, 'plugins', 'marketing', 'ui', 'pages'))
  ]
  const missingContainer = []
  const missingHead = []
  for (const file of pageFiles) {
    const rel = relPath(file)
    const src = readFileSync(file, 'utf8')
    const head = src.slice(0, 2500)
    const localName = rel.split('/').pop()
    // 根节点必须挂 page-container（Terminal 已在文档里登记为全幅例外，已从列表剔除）
    if (!/<div class="[^"]*\bpage-container\b/.test(head)) missingContainer.push(localName)
    if (!/<(?:header|div) class="[^"]*\bpage-head\b/.test(head)) missingHead.push(localName)
  }
  assertEq(missingContainer.length, 0, '页面根节点未挂 .page-container：' + missingContainer.join('; '))
  assertEq(missingHead.length, 0, '页面未使用全局 .page-head 页头：' + missingHead.join('; '))

  const offenders = []
  for (const file of allVueFiles()) {
    const src = readFileSync(file, 'utf8')
    if (/class="page-header"/.test(src)) offenders.push(relPath(file))
  }
  assertEq(offenders.length, 0, '仍有页面使用本地 .page-header：' + offenders.join('; '))

  // scoped 里不得再定义「裸的」.page-head/.page-sub（允许 `.voice-page .page-head` 这类本地修饰；
  // 选择器列表/嵌套写法 `.page-head, .x {`、`.page-head h1 {` 也算裸定义）
  const redefiners = []
  for (const file of allVueFiles()) {
    const css = scopedStyleText(readFileSync(file, 'utf8'))
    if (/(?:^|\n)\s*\.page-(?:head|sub)\b[^{}]*\{/.test(css)) redefiners.push(relPath(file))
  }
  assertEq(redefiners.length, 0, 'scoped 重定义了全局 .page-head/.page-sub（应改为本地修饰选择器）：' + redefiners.join('; '))
  return `页面骨架统一（${pageFiles.length} 个页面）：page-container/page-head 全挂载、无 page-header ✓`
})

await r.check('U48', '组件化：弹窗用全局 modal-*、select/textarea 用 form-select/form-textarea', async () => {
  const modalOffenders = []
  const formOffenders = []
  for (const file of allVueFiles()) {
    const rel = relPath(file)
    const src = readFileSync(file, 'utf8')
    if (/class="[^"]*\bmodal-mask\b/.test(src) || /class="[^"]*plugin-detail-overlay\b/.test(src)) modalOffenders.push(rel)
    if (/<select[^>]*class="[^"]*\bform-input\b/.test(src) || /<textarea[^>]*class="[^"]*\bform-input\b/.test(src)) formOffenders.push(rel)
  }
  assertEq(modalOffenders.length, 0, '仍有自建 modal-mask/plugin-detail-overlay（应用 .modal-overlay/.modal-card）：' + modalOffenders.join('; '))
  assertEq(formOffenders.length, 0, 'select/textarea 误用 .form-input（应用 .form-select/.form-textarea）：' + formOffenders.join('; '))

  // 表格/弹出菜单/加载圈是全局类，锁住样式入口存在且带 token
  const css = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf8')
  assert(/\.table\s*\{/.test(css) && /\.table-wrap\s*\{/.test(css), '全局 .table/.table-wrap 必须存在')
  assert(/\.popover\s*\{/.test(css) && /\.menu-item\s*\{/.test(css), '全局 .popover/.menu-item 必须存在')
  assert(/\.spinner\s*\{/.test(css), '全局 .spinner 必须存在')
  return '弹窗/表单/表格/菜单/加载圈组件入口与使用口径 ✓'
})

// ── U49 弹窗遮罩点击不关闭（2026-12 收口，防误触）──────────────────────────
// 为什么要有：点遮罩=误触关闭，会丢未保存表单，用户还会以为「点了返回」。关闭入口只
// 保留右上角 ✕ / 弹窗内明确按钮 / 组件自己的 Esc；这里静态扫全仓 .vue（含跨行属性）。
await r.check('U49', '弹窗遮罩不得绑定点击关闭（防误触：只走右上角 ✕/明确按钮/Esc）', async () => {
  const offenders = []
  for (const file of allVueFiles()) {
    const rel = relPath(file)
    const src = readFileSync(file, 'utf8')
    // 只看模板段（<script>/注释里的同字面量不算），class 支持单双引号
    const tplStart = src.indexOf('<template')
    const tplEnd = src.lastIndexOf('</template>')
    if (tplStart < 0 || tplEnd <= tplStart) continue
    const template = src.slice(tplStart, tplEnd)
    for (const tag of template.matchAll(/<[a-zA-Z][^>]*class=(?:"[^"]*\bmodal-overlay\b[^"]*"|'[^']*\bmodal-overlay\b[^']*')[^>]*>/g)) {
      // 任意 click 家族的修饰符链里出现 .self（含 .self.stop / .stop.self、v-on: 写法）都算关闭入口
      const selfClose = Array.from(
        tag[0].matchAll(/(?:@|v-on:)(?:click|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend)((?:\.[\w-]+)*)/g)
      ).some((m) => /(?:^|\.)self(?:\.|$)/.test(m[1]))
      if (selfClose) offenders.push(rel)
    }
  }
  assertEq(offenders.length, 0, '以下弹窗遮罩仍会点击关闭（删掉 @click.self，保留 ✕/取消/ESC）：' + offenders.join('; '))

  // 关键弹窗的关闭入口仍在：ModalShell ✕、PromptCenter 详情抽屉 ✕（原先只靠遮罩关）
  const shell = readFileSync(join(repoRoot, 'plugins/marketing/ui/components/ModalShell.vue'), 'utf8')
  assert(/class="[^"]*\bms-close\b/.test(shell), 'ModalShell 右上角 ✕ 关闭钮在位')
  const promptCenter = readFileSync(join(repoRoot, 'plugins/marketing/ui/pages/PromptCenter.vue'), 'utf8')
  const pcHeadAt = promptCenter.indexOf('class="modal-header pc-detail-head"')
  const pcHead = pcHeadAt >= 0 ? promptCenter.slice(pcHeadAt, pcHeadAt + 500) : ''
  assert(
    pcHead.includes('aria-label="关闭"') && /@click="closeDetail\(\)"/.test(pcHead),
    'PromptCenter 详情抽屉的 ✕ 必须在 .modal-header 里且直连 closeDetail（遮罩不再关闭）'
  )
  assert(/\.pc-detail-head h4\s*\{[^}]*flex:\s*1/s.test(promptCenter), 'PromptCenter 头部标题要 flex:1（✕ 才能真正贴右）')
  return '遮罩点击关闭已清零，关键 ✕ 入口在位 ✓'
})

await r.check('U50', '全局审批弹窗 ApprovalDialog：真挂载展示命令详情/排队，按钮行为与默认尺寸规范', async () => {
  const bundle = compileVuePage('src/views/components/ApprovalDialog.vue', 'ui-approval-dialog', {
    routerStub: stubs.routerStub
  })
  const mod = await import(pathToFileURL(bundle).href)
  const sampleEntry = {
    id: 'plugin:acp-1',
    kind: 'plugin',
    summary: 'ACP agent permission request — 修改文件',
    summaryTruncated: false,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 120_000,
    agent: 'main',
    session: 'agent:main:acp:abc',
    severity: 'warning',
    toolName: 'Edit',
    detail: 'file_path: /repo/src/a.ts\ncontent: console.log("hello-detail-marker")'
  }
  const resolved = []
  const steps = []
  let laterCount = 0
  const res = await mountPage(mod.default, {
    api: {},
    props: {
      visible: true,
      entry: sampleEntry,
      index: 0,
      total: 2,
      busy: false,
      error: '',
      onResolve: (id, d) => resolved.push([id, d]),
      onLater: () => {
        laterCount += 1
      },
      onStep: (delta) => steps.push(delta)
    }
  })
  if (res.mountError) throw new Error('ApprovalDialog 挂载失败：' + res.mountError.message)
  assertEq(res.warnings.length, 0, '渲染无 Vue 警告：' + res.warnings.join(' | '))
  const collect = (node, pred, out = []) => {
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) collect(child, pred, out)
    return out
  }
  const dialogNodes = collect(res.root, (n) => n.props?.role === 'dialog')
  assert(dialogNodes.length === 1 && dialogNodes[0].props['aria-modal'] === 'true', '具备 dialog + aria-modal 语义')
  assert(res.html.includes('hello-detail-marker'), '展示命令/参数详情内容')
  assert(res.html.includes('允许一次') && res.html.includes('拒绝') && res.html.includes('暂不决定'), '三个明确动作按钮')
  assert(res.html.includes('1 / 2'), '多条排队时显示序号与总数')

  const btnText = (n) =>
    (n.children ?? [])
      .map((c) => (c.tag === '#text' ? c.text ?? '' : btnText(c)))
      .join('')
      .trim()
  const buttons = collect(res.root, (n) => n.tag === 'button')
  const findBtn = (text) => buttons.find((b) => btnText(b) === text)
  const click = (node, name) => {
    assert(node, `按钮存在：${name}`)
    assert(typeof node.props?.onClick === 'function', `按钮绑定 click：${name}`)
    node.props.onClick()
  }
  click(findBtn('允许一次'), '允许一次')
  click(findBtn('拒绝'), '拒绝')
  assertDeepEq(
    resolved,
    [['plugin:acp-1', 'allow-once'], ['plugin:acp-1', 'deny']],
    '按钮发出「卡片自身 id + allow-once/deny」（防张冠李戴，不发 allow-always）'
  )
  click(findBtn('暂不决定'), '暂不决定')
  assertEq(laterCount, 1, '暂不决定发出 later（不 resolve）')
  const closeBtn = buttons.find(
    (b) => typeof b.props?.title === 'string' && b.props.title.startsWith('关闭')
  )
  click(closeBtn, '右上角关闭')
  assertEq(laterCount, 2, '右上角 ✕ 也走暂不决定（不丢审批）')
  click(findBtn('下一条'), '下一条')
  assertDeepEq(steps, [1], '下一条发出 step(1)')

  // 底部按钮统一默认 md，仅一个 btn-primary
  const source = readFileSync(join(repoRoot, 'src', 'views', 'components', 'ApprovalDialog.vue'), 'utf8')
  const footer = source.match(/<div class="modal-footer">([\s\S]*?)<\/div>/)?.[1] ?? ''
  assert(footer !== '', '存在 modal-footer')
  const footerTags = [...footer.matchAll(/<button\b[\s\S]*?>/g)].map((m) => m[0])
  assert(footerTags.length >= 2, '底部至少 2 个操作按钮')
  let primaryCount = 0
  for (const tag of footerTags) {
    const cls = (tag.match(/class="([^"]*)"/) || ['', ''])[1]
    assert(/\bbtn\b/.test(cls), '底部按钮挂 .btn：' + cls)
    assert(!/\bbtn-(?:sm|lg)\b/.test(cls), '底部按钮统一默认 md：' + cls)
    if (/\bbtn-primary\b/.test(cls)) primaryCount += 1
  }
  assertEq(primaryCount, 1, '底部最多一个主按钮 .btn-primary')

  // busy 时底部按钮禁用防连点
  const busyRes = await mountPage(mod.default, {
    api: {},
    props: {
      visible: true,
      entry: sampleEntry,
      index: 0,
      total: 1,
      busy: true,
      onResolve: () => {},
      onLater: () => {}
    }
  })
  const footerBtnNodes = buttonsInFooter(busyRes.root)
  assert(footerBtnNodes.length >= 2 && footerBtnNodes.every((b) => b.props.disabled === true), 'busy 时底部按钮全部 disabled')
  const busyAllButtons = collect(busyRes.root, (n) => n.tag === 'button')
  assert(busyAllButtons.every((b) => b.props.disabled === true), 'busy 时包括 ✕/上一条/下一条在内的所有按钮全部 disabled')
  assert(
    !res.html.includes('可展开下方完整参数') && !source.includes('可展开下方完整参数'),
    '摘要截断提示不承诺不存在的展开控件'
  )
  assert(
    source.includes("window.addEventListener('keydown', onKeydown, true)") &&
      source.includes('event.stopImmediatePropagation()') &&
      source.includes('.approval-dialog-closing') &&
      source.includes('pointer-events: none'),
    'Esc 捕获监听拦截双关 + 离场态 pointer-events 禁点静态锁'
  )
  res.app.unmount()
  busyRes.app.unmount()

  // App.vue 接线：挂载 ApprovalDialog、订阅走控制器、通知点击打开弹窗
  const appSrc = readFileSync(join(repoRoot, 'src', 'App.vue'), 'utf8')
  assert(appSrc.includes('ApprovalDialog') && appSrc.includes('<ApprovalDialog'), 'App.vue 挂载 ApprovalDialog')
  assert(appSrc.includes('handlePendingPush'), 'pending 推送进入弹窗控制器')
  assert(appSrc.includes('openApprovalDialogFromNotice') || appSrc.includes('openDialog('), '通知点击触发打开审批弹窗')
  assert(
    appSrc.includes('approvalDialogVisible') &&
      appSrc.includes('!agreementVisible.value') &&
      appSrc.includes('!wizardVisible.value'),
    '协议/向导强制遮罩显示期间不盖审批弹窗（approvalDialogVisible 同时叠加 agreementVisible 与 wizardVisible 判断）'
  )
  return '审批弹窗组件与接线 ✓'
})

await r.check('U51', 'Agent 管理 ACP harness 按钮与模型展示按 label/模型泛化（不再写死初始化 DSH）', async () => {
  const pageSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'AgentsPage.vue'), 'utf8')
  const tplSection = pageSrc.slice(pageSrc.indexOf('class="agents-acp-harness"'), pageSrc.indexOf('class="agents-acp-harness"') + 1600)
  assert(tplSection.includes('acpHarnessButtonText('), '初始化按钮文案走 acpHarnessButtonText 泛化函数')
  assert(!tplSection.includes('初始化 DSH'), '模板按钮不再写死「初始化 DSH」字面量')
  assert(tplSection.includes('formatHarnessModelText('), '模型展示走 formatHarnessModelText 兼容无 provider 场景')
  assert(tplSection.includes('anyHarnessInitBusy('), 'F5：任一 harness 初始化进行中时互斥禁用其它 harness 初始化按钮（防并发停启网关竞争）')
  const crossBusyGuardCount = (pageSrc.match(/acpBusy \|\| anyHarnessInitBusy\(harnessBusy\)/g) || []).length
  assertEq(crossBusyGuardCount, 4, '「初始化 ACP」、接入向导、harness 初始化与一键安装四个入口按钮在对方 busy 时互相禁用（防跨入口并发停启网关/安装竞争）')

  const pure = await import(
    pathToFileURL(bundleEntry('src/views/agents/acpHarnessInit.ts', 'ui-acp-harness-init.mjs')).href
  )
  assertEq(pure.acpHarnessButtonText({ id: 'dsh', label: 'DeepSeek Harness (DSH)' }, false), '初始化 DSH', 'DSH 默认按钮文案保持简短')
  assertEq(pure.acpHarnessButtonText({ id: 'dsh', label: 'DeepSeek Harness (DSH)', harness: { initialized: true } }, false), '重新初始化 DSH', '已初始化 DSH 按钮提示重新初始化')
  assertEq(pure.acpHarnessButtonText({ id: 'claude', label: 'Claude Code' }, false), '初始化 Claude Code', 'Claude 按钮按 label')
  assertEq(pure.acpHarnessButtonText({ id: 'codex', label: 'Codex' }, true), '初始化中…', 'busy 按钮显示初始化中')
  assertEq(pure.acpHarnessButtonText({ id: 'claude', label: '   ' }, false), '初始化 claude', 'label 为空白时兜底用 id，不留尾空格')
  assertEq(pure.anyHarnessInitBusy({ claude: true, codex: false }), true, '任一 harness 初始化中时全局 busy 判定为 true')
  assertEq(pure.anyHarnessInitBusy({ claude: false, dsh: false }), false, '全部空闲时全局 busy 判定为 false')
  assertEq(pure.formatHarnessModelText({ model: 'm-x', provider: 'ark.example.com' }), 'ark.example.com/m-x', '有 provider 时 provider/model')
  assertEq(pure.formatHarnessModelText({ model: 'm-x' }), 'm-x', '无 provider 时仅显示 model 不显示未配置')
  assertEq(pure.formatHarnessModelText({}), '未配置', '无 model 时显示未配置')
  return 'ACP harness 按钮与模型泛化 ✓'
})

await r.check('U52', 'Agent 管理 ACP 一键安装：仅未检测到命令的可安装 Agent 显示按钮，走 acp:install 并刷新状态', async () => {
  const pageSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'AgentsPage.vue'), 'utf8')
  assert(pageSrc.includes('v-if="agent.installable && !agent.detected"'), '仅可安装且未检测到命令的卡片显示一键安装按钮')
  assert(pageSrc.includes('acpInstallButtonText(Boolean(installBusy[agent.id]))'), '按钮文案走 acpInstallButtonText 并带单卡片 busy')
  assert(pageSrc.includes('@click="installAgent(agent.id)"'), '点击调用 installAgent')
  assert(pageSrc.includes('window.api.agents.acp.install(agentId)'), '安装走宿主 IPC acp.install（非渲染端自装）')
  assert(pageSrc.includes('result.status') && pageSrc.includes('loadAcpStatus()'), '安装返回状态直接替换；无状态时刷新')
  assert(pageSrc.includes('anyInstallBusy'), '安装期间与初始化/ACP 配置入口互斥')
  const preload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  assert(preload.includes('call<AcpInstallResultView>(AGENTS_IPC.acpInstall, agentId)'), 'preload 走单一真源 AGENTS_IPC.acpInstall')
  const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'ipc', 'host', 'agents.ts'), 'utf8')
  assert(ipcSrc.includes('deps.client.installAcpAgent(agentId.trim())'), '宿主 IPC 透传 installAcpAgent')
  const pure = await import(
    pathToFileURL(bundleEntry('src/views/agents/acpHarnessInit.ts', 'ui-acp-install-init.mjs')).href
  )
  assertEq(pure.acpInstallButtonText(false), '一键安装', '空闲时按钮文案')
  assertEq(pure.acpInstallButtonText(true), '安装中…', '安装中按钮文案')
  assert(pageSrc.includes('executeAcpInstall<'), '一键安装流程走 executeAcpInstall 纯函数')
  assert(pageSrc.includes('runInstall: () => window.api.agents.acp.install(agentId)'), '流程内调用宿主 IPC')

  const events = []
  const runFlow = (overrides) =>
    pure.executeAcpInstall({
      runInstall: async () => ({ ok: true, message: '安装成功', status: { ready: true } }),
      applyStatus: (status) => events.push(['status', status?.ready]),
      reloadStatus: async () => events.push(['reload']),
      setBannerError: (message) => events.push(['banner', message]),
      toast: (message, kind) => events.push(['toast', kind, message]),
      formatError: (value) => String(value),
      onBusyChange: (busy) => events.push(['busy', busy]),
      pendingHint: '安装中',
      ...overrides
    })
  await runFlow({})
  assertDeepEq(
    events,
    [
      ['busy', true],
      ['banner', ''],
      ['toast', 'info', '安装中'],
      ['status', true],
      ['toast', 'success', '安装成功'],
      ['busy', false]
    ],
    '成功结果带 status 直接替换、不额外 reload、busy 复位'
  )
  events.length = 0
  await runFlow({
    runInstall: async () => ({ ok: true, message: '安装成功' })
  })
  assert(events.some((event) => event[0] === 'reload'), '结果无 status 时刷新 ACP 状态')
  events.length = 0
  await runFlow({
    runInstall: async () => ({ ok: false, message: '安装失败' })
  })
  assert(events.some((event) => event[0] === 'banner' && event[1] === '安装失败'), '失败写横幅')
  assert(events.some((event) => event[0] === 'toast' && event[1] === 'warning'), '失败弹 warning')
  assertDeepEq(events[events.length - 1], ['busy', false], '失败也复位 busy')
  events.length = 0
  await runFlow({
    runInstall: async () => {
      throw new Error('ipc down')
    }
  })
  assert(events.some((event) => event[0] === 'banner' && event[1].includes('ipc down')), '异常写横幅')
  assert(events.some((event) => event[0] === 'toast' && event[1] === 'error'), '异常弹 error')
  assertDeepEq(events[events.length - 1], ['busy', false], '异常也复位 busy')
  return 'ACP 一键安装 UI/IPC 接线 ✓'
})

await r.check('U53', '批次3 UI：名册 ACP 徽标、加入名册入口、ACP Gateway 对话说明与工作流 owner 分组', async () => {
  const pageSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'AgentsPage.vue'), 'utf8')
  const agentsCss = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'agents.css'), 'utf8')
  // 名册卡片与详情都按 runtime.kind==='acp' 显示徽标
  assert(pageSrc.includes("agent.runtime?.kind === 'acp'"), '名册卡片按 runtime.kind 判定 ACP')
  assert(pageSrc.includes('badge-acp'), 'ACP 徽标使用独立 badge-acp 样式类')
  assert(pageSrc.includes('ACP · {{ agent.runtime.acpAgent || agent.id }}'), '卡片徽标显示 harness 名')
  assert(pageSrc.includes('运行时'), '详情区展示运行时行')
  assert(pageSrc.includes('由 ACP harness 自身决定（不覆盖 model）'), 'ACP Agent 模型说明不覆盖 model')
  // 加入名册入口与 IPC
  assert(pageSrc.includes('@click="enrollHarness(agent.id)"'), 'ACP 目录卡片有「加入名册」按钮')
  assert(pageSrc.includes('window.api.agents.acp.enroll('), '加入名册走 preload acp.enroll')
  assert(pageSrc.includes('已入名册'), '已入列 harness 显示已入名册态')
  // 页面提示：让用户看懂「加入名册」与安装/初始化的区别（用户反馈不知道这个按钮干嘛）
  assert(
    pageSrc.includes('class="agents-acp-title-row"') &&
      /class="agents-acp-help"[\s\S]{0,400}?agents-acp-help-trigger/.test(pageSrc),
    'ACP 标题右侧有帮助入口（标题行 + 帮助容器 + 按钮）'
  )
  assert(
    /class="btn btn-icon btn-sm agents-acp-help-trigger"[\s\S]{0,400}?<svg[\s\S]{0,300}?<circle/.test(
      pageSrc
    ) && !/agents-acp-help-trigger[\s\S]{0,300}?>\s*\?\s*</.test(pageSrc),
    '帮助按钮使用内联信息图标（非裸问号字符）'
  )
  assert(
    /class="btn btn-icon btn-sm agents-acp-help-trigger"[^>]*aria-label="这些按钮分别做什么？"[\s\S]{0,400}?<svg[^>]*aria-hidden="true"[^>]*focusable="false"/.test(
      pageSrc
    ),
    '帮助按钮保留可访问名称，装饰性 SVG 对读屏隐藏'
  )
  assert(pageSrc.includes('这些按钮分别做什么？'), '帮助内容标题说明两个动作')
  assert(pageSrc.includes('v-if="acpHelpVisible"'), '帮助浮层默认按需渲染，不常驻占位')
  assert(
    pageSrc.includes('@mouseenter="onAcpHelpEnter"') && pageSrc.includes('@mouseleave="onAcpHelpLeave"'),
    '帮助入口悬停显示/离开隐藏'
  )
  assert(pageSrc.includes('@click="toggleAcpHelpPin"'), '帮助入口点击可固定/收起（悬停时再次点击也能收起）')
  assert(
    pageSrc.includes('acpHelpPinned.value || (acpHelpHover.value && !acpHelpSuppressed.value)'),
    '可见性 = 固定 或 悬停且未被关闭抑制'
  )
  assert(
    pageSrc.includes("window.addEventListener('keydown', handleAcpHelpKeydown)") &&
      pageSrc.includes("document.addEventListener('pointerdown', handleAcpHelpOutside)") &&
      pageSrc.includes("window.removeEventListener('keydown', handleAcpHelpKeydown)") &&
      pageSrc.includes("document.removeEventListener('pointerdown', handleAcpHelpOutside)"),
    '固定帮助可 Esc / 点击外部关闭，并清理监听'
  )
  assert(
    pageSrc.includes(':aria-expanded="acpHelpVisible"') &&
      pageSrc.includes('aria-controls="agents-acp-help-tooltip"') &&
      pageSrc.includes('role="region"'),
    '帮助浮层采用 disclosure 语义（aria-expanded/aria-controls/region）'
  )
  assert(!pageSrc.includes('agents-acp-guide'), '旧常驻引导块已从模板移除')
  assert(!agentsCss.includes('agents-acp-guide'), '旧常驻引导样式已从 CSS 移除')
  assert(pageSrc.includes('把该引擎任命给下方名册里的一个 Agent'), '解释加入名册的含义')
  assert(pageSrc.includes('消息会真正交给这个外部引擎回答，而不是内置模型'), '说明加入名册后的对话效果')
  assert(pageSrc.includes('若名册中已有协调者，还会自动把它加入这些协调者的委派白名单'), '协作授权限定为已有协调者（不夸大）')
  assert(pageSrc.includes('建议顺序：先安装并在终端完成登录'), '给出安装→登录→加入名册顺序')
  assert(pageSrc.includes('本页直接对话会按新配置自动使用新会话'), '直接对话无需重启的口径限定')
  assert(pageSrc.includes('网关侧的协调者委派或在途会话若未生效，重启网关'), '网关侧重启建议限定范围')
  assert(pageSrc.includes('agents-roster-hint'), '名册区有 ACP 徽标说明行')
  assert(pageSrc.includes('紫色'), '名册提示点明紫色 ACP 徽标')
  assert(
    /\.agents-acp\s*\{[^}]*position:\s*relative/s.test(agentsCss),
    '帮助浮层以 ACP 卡片为定位锚点'
  )
  assert(
    /\.agents-acp-help-popover\s*\{[^}]*position:\s*absolute[^}]*left:\s*var\(--space-4\)[^}]*width:\s*min\(560px,\s*calc\(100% - var\(--space-8\)\)\)/s.test(
      agentsCss
    ),
    '浮层绝对定位并约束在卡片内宽（900×600 不横向溢出）'
  )
  assert(
    /\.agents-acp-help-popover\s*\{[^}]*z-index:\s*var\(--z-popover\)/s.test(agentsCss),
    '帮助浮层层级走 token'
  )
  assert(
    /\.agents-acp-help-popover::before\s*\{[^}]*height:\s*var\(--space-2\)/s.test(agentsCss),
    '按钮与浮层之间有悬停鼠标桥'
  )
  assert(/\.agents-acp-help-trigger\s*\{[^}]*border-radius:\s*50%/s.test(agentsCss), '帮助按钮热区保持圆形')
  assert(
    /\.agents-acp-help-trigger\s*\{[^}]*border-color:\s*transparent[^}]*background:\s*transparent/s.test(
      agentsCss
    ),
    '帮助按钮隐藏外层圆环（透明边框/背景），只显示信息图标'
  )
  assert(
    /\.agents-acp-help-trigger\[aria-expanded='true'\]\s*\{[^}]*border-color:\s*transparent[^}]*background:\s*transparent/s.test(
      agentsCss
    ),
    'hover/展开态也保持外层圆环透明'
  )
  assert(
    /\.agents-acp-title-row\s*\{[^}]*gap:\s*var\(--space-1\)/s.test(agentsCss) &&
      /\.agents-acp-help \.agents-acp-help-trigger\s*\{[^}]*justify-content:\s*flex-start/s.test(agentsCss),
    '帮助图标贴近标题左侧（收紧标题行间距并在热区内左对齐）'
  )
  assert(
    /\.agents-acp-help-trigger svg\s*\{[^}]*width:\s*14px[^}]*height:\s*14px/s.test(agentsCss),
    '帮助按钮内联 SVG 图标尺寸固定'
  )
  assert(/\.agents-acp-help-trigger\s*\{[^}]*cursor:\s*pointer/s.test(agentsCss), '可点击帮助按钮使用 pointer 光标')
  // 对抗复审 F1：performCreateAgent 会 reset 清空 pending，必须在调用前保存局部变量再续跑
  assert(
    /const pendingHarness = pendingEnrollHarness\.value[\s\S]{0,400}?performCreateAgent/.test(pageSrc),
    '创建 Agent 前先捕获 pendingEnrollHarness（防 reset 清空导致自动续跑死代码）'
  )
  assert(pageSrc.includes('if (pendingHarness) await enrollHarness(pendingHarness)'), '创建成功后自动续跑 enroll')
  assert(
    /finally \{[\s\S]{0,120}?pendingEnrollHarness\.value = ''/.test(pageSrc),
    'createAgent finally 清理 pending 状态'
  )
  assert(pageSrc.includes("mode: 'persistent'"), '入列默认 persistent 模式')
  assert(pageSrc.includes('allowDelegationFrom: coordinators'), '入列时把现有协调者纳入协作授权')
  assert(pageSrc.includes('Gateway <code>agent</code> 方法'), 'ACP 对话说明明示走 Gateway agent 方法')
  assert(pageSrc.includes('ACP 持久会话与 harness 上下文仍保留'), '清空对话说明只清本地显示、不清除 ACP 持久上下文')

  const preload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  assert(preload.includes('AGENTS_IPC.acpEnroll'), 'preload 使用单一真源 acpEnroll 通道')
  const ipcConstants = readFileSync(join(repoRoot, 'electron', 'shared', 'agentsIpc.ts'), 'utf8')
  assert(ipcConstants.includes("acpEnroll: 'agents:acp:enroll'"), 'IPC 通道常量登记 agents:acp:enroll')
  const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'ipc', 'host', 'agents.ts'), 'utf8')
  assert(ipcSrc.includes('deps.client.enrollAcpAgent(payload)'), '宿主 IPC 透传 enrollAcpAgent')

  // 工作流按 owner 展示：下拉 + 分组 chips + 节点 owner 标签 + 详情
  const wfSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  assert(wfSrc.includes('groupSessionsByOwner'), '工作流页使用 groupSessionsByOwner 纯函数')
  assert(wfSrc.includes('v-model="ownerFilter"'), '提供 Owner 过滤下拉')
  assert(wfSrc.includes('class="workflow-owner-groups"'), '渲染 owner 分组概览')
  assert(wfSrc.includes('@click="selectOwner(group.ownerId)"'), '点击 owner 分组过滤')
  assert(wfSrc.includes('workflow-node-owner'), '节点显示 owner 标签')
  assert(wfSrc.includes('Agent / Owner'), '详情面板显示 Agent/Owner')

  // 共享分组纯函数在 UI 测试里也直接验证一次（与 agents.accept 同源）
  const wf = await import(
    pathToFileURL(bundleEntry('electron/shared/agentsWorkflow.ts', 'ui-workflow-owner.mjs')).href
  )
  const groups = wf.groupSessionsByOwner([
    { key: 'agent:claude:acp:1', agentId: 'claude', ownerType: 'agent' },
    { key: 'agent:main:main', agentId: 'main', ownerType: 'human', ownerLabel: '小明' },
    { key: 'agent:main:sub:2', agentId: 'main' }
  ])
  assertDeepEq(groups.map((g) => g.ownerId), ['claude', 'main'], '分组键为归属 Agent')
  assertEq(groups.find((g) => g.ownerId === 'main').ownerLabel, '小明', '人类 owner 标签进入组')
  return '批次3 名册/入列/对话/owner 工作流 UI 接线 ✓'
})

await r.check('U54', '接入向导初始化失败展示具体根因（不再只给「查看页面顶部」的通用提示）', async () => {
  const wizardSrc = readFileSync(
    join(repoRoot, 'src', 'views', 'agents', 'AgentConnectWizard.vue'),
    'utf8'
  )
  assert(
    wizardSrc.includes("import { formatHarnessInitFailure } from './acpHarnessInit'"),
    '向导引入失败文案格式化纯函数'
  )
  assert(
    wizardSrc.includes('formatHarnessInitFailure(initResult, harnessState.value.error)'),
    '向导用本次初始化结果与 harness.error 生成具体失败原因'
  )
  assert(
    wizardSrc.includes("const initResult = await props.runInit(props.agentId)"),
    '父页面初始化编排把失败消息返回给向导'
  )
  const pure = await import(
    pathToFileURL(bundleEntry('src/views/agents/acpHarnessInit.ts', 'ui-acp-harness-init-failure.mjs')).href
  )
  assertEq(
    pure.formatHarnessInitFailure({ ok: false, message: 'Kimi ACP 握手超时' }, 'stale'),
    '初始化未通过：Kimi ACP 握手超时',
    '优先展示本次初始化返回的失败消息'
  )
  assertEq(
    pure.formatHarnessInitFailure({ ok: true, message: '已就绪' }, '写后校验失败'),
    '初始化未通过：写后校验失败',
    '本次返回 ok 时改用刷新后的 harness.error，避免把成功消息当失败原因'
  )
  assert(
    pure.formatHarnessInitFailure(undefined, '').includes('请查看页面顶部的具体原因'),
    '两者都没有时回退兜底提示'
  )
  return '向导初始化失败原因 ✓'
})

await r.check('U55', '接入向导流程修复：关闭/返回、API Key 失败回到表单、安装检测自动前进、目录按钮按需显示', async () => {
  const wizardSrc = readFileSync(
    join(repoRoot, 'src', 'views', 'agents', 'AgentConnectWizard.vue'),
    'utf8'
  )
  const agentsPageSrc = readFileSync(
    join(repoRoot, 'src', 'views', 'agents', 'AgentsPage.vue'),
    'utf8'
  )
  assert(/class="modal-header agent-wizard-head"[\s\S]{0,400}aria-label="关闭"/.test(wizardSrc), '弹窗头有右上角 ✕ 关闭按钮')
  assert(wizardSrc.includes('返回选择认证方式') && wizardSrc.includes('function backToChoose('), '登录/API Key 步骤可返回选择认证方式')
  assert(
    wizardSrc.includes('function returnStepAfterFailure(') &&
      wizardSrc.includes("verifyReturnStep === 'apikey'") &&
      wizardSrc.includes("verifyReturnStep === 'login'"),
    '验证失败回到发起验证的面板（API Key 失败回 API Key 表单，保留已填内容）'
  )
  assert(
    wizardSrc.includes('watch(detected') && wizardSrc.includes("step.value === 'install'"),
    '检测到已安装后自动从安装页进入认证选择'
  )
  assert(wizardSrc.includes('async function redetect(') && wizardSrc.includes('@click="redetect"'), '重新检测按钮走 redetect 流程')
  assert(
    (wizardSrc.match(/v-if="meta\?\.configSubdir"/g) || []).length === 2,
    '登录/API Key 面板仅在存在配置目录时显示「打开配置目录」'
  )
  assert(
    wizardSrc.includes("meta.value.id === 'codex'") &&
      wizardSrc.includes('与密钥环境变量名（env_key）只能填写一项'),
    'Codex 密钥值与 envKey 互斥在前端拦截'
  )
  assert(wizardSrc.includes('.agent-wizard-head') && !wizardSrc.includes(':deep(.modal-card)'), '弹窗头布局/宽度选择器生效（不再用无效的后代选择器）')
  assert(
    agentsPageSrc.includes(':run-install="installAgent"') &&
      wizardSrc.includes('await props.runInstall(agentId)'),
    '向导安装复用父页面 installAgent（共享 anyInstallBusy 防跨入口并发）'
  )
  assert(
    wizardSrc.includes('let wizardEpoch = 0') &&
      wizardSrc.includes('function isCurrentWizard(') &&
      wizardSrc.includes('if (!isCurrentWizard(epoch, agentId)) return'),
    '向导异步操作按 epoch/agentId 失效，切换 Agent 或关闭后不回写新状态'
  )
  assert(
    /function resetForAgent\(\)[\s\S]{0,500}?busy\.value = false[\s\S]{0,120}?installBusy\.value = false[\s\S]{0,120}?loginStarting\.value = false[\s\S]{0,120}?checking\.value = false[\s\S]{0,120}?saving\.value = false/.test(
      wizardSrc
    ),
    'resetForAgent 完整复位 busy/saving/installBusy/loginStarting/checking'
  )
  assert(
    wizardSrc.includes('supportsClearSaved') &&
      wizardSrc.includes('async function clearSavedCredentials(') &&
      wizardSrc.includes('saveAuthConfig(agentId, {}, true)'),
    'managed-env Agent 支持显式清除已保存凭据'
  )
  const state = await import(
    pathToFileURL(bundleEntry('src/views/agents/agentConnectState.ts', 'ui-agent-connect-state.mjs')).href
  )
  const codexMeta = state.getAgentConnectMeta('codex')
  assert(!state.validateApiForm(codexMeta, { providerId: 'ark', baseUrl: 'https://x', model: 'm' }).ok, 'Codex 密钥值与 envKey 至少一项')
  assert(state.validateApiForm(codexMeta, { providerId: 'ark', baseUrl: 'https://x', model: 'm', apiKey: 'k' }).ok, '只填密钥值通过')
  assert(state.validateApiForm(codexMeta, { providerId: 'ark', baseUrl: 'https://x', model: 'm', envKey: 'ARK_API_KEY' }).ok, '只填 envKey 通过')
  return '向导流程修复 ✓'
})

await r.check('U56', '实时工作流可读性：撑满应用、按会话日志过滤、节点显示 Agent/任务/最新活动', async () => {
  const wfSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  const wfCss = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'workflow.css'), 'utf8')
  assert(
    wfSrc.includes('撑满应用显示流程图') && wfSrc.includes('还原流程图'),
    '实时流程图标题栏有撑满/还原图标按钮'
  )
  assert(
    wfSrc.includes('workflow-card-head-top') &&
      wfCss.includes('.workflow-card-head-top') &&
      /\.workflow-card-head-top\s*\{[^}]*justify-content:\s*space-between/s.test(wfCss),
    '流程图撑满按钮独占标题行最右'
  )
  assert(
    wfSrc.includes('handleExpandedKeydown') && wfSrc.includes("event.key !== 'Escape'"),
    'Esc 可退出撑满'
  )
  assert(
    wfCss.includes('.workflow-main-grid.workflow-main-grid-expanded') &&
      wfCss.includes('top: var(--titlebar-h)'),
    '撑满覆盖内容区且不挡窗口控制'
  )
  assert(
    wfSrc.includes('toggleLogsCollapsed') &&
      wfSrc.includes('向右折叠日志') &&
      wfSrc.includes('workflow-logs-folded') &&
      wfSrc.includes('workflow-logs-title-row') &&
      wfCss.includes('.workflow-main-grid.workflow-logs-collapsed') &&
      wfCss.includes('.workflow-logs-title-row') &&
      /\.workflow-logs-title-row\s*\{[^}]*justify-content:\s*space-between/s.test(wfCss) &&
      wfCss.includes('.workflow-logs-expand'),
    '全屏/普通布局右侧日志可折叠为窄轨并展开，折叠按钮在标题行最右'
  )
  assert(
    wfSrc.includes('applyBackgroundScrollLock') &&
      wfSrc.includes("document.querySelector<HTMLElement>('.content')"),
    '撑满锁真实滚动容器 .content（不只改 body）'
  )
  assert(
    wfSrc.includes("from './workflowLogCache'") &&
      wfSrc.includes('getWorkflowLogCache()') &&
      wfSrc.includes('appendWorkflowLogCache('),
    '日志走应用内按会话缓存'
  )
  assert(
    wfSrc.includes('window.api.agents.workflow.history') &&
      wfSrc.includes('loadSessionHistory') &&
      wfSrc.includes('historyLoadingSelected') &&
      wfSrc.includes('historyErrorSelected'),
    '页面按会话调用 chat.history 回补历史并显示加载/失败状态'
  )
  assert(
    wfSrc.includes('filterWorkflowLogsBySession') &&
      wfSrc.includes('visibleLogs') &&
      wfSrc.includes('function selectNode') &&
      wfSrc.includes("logScope.value = 'session'"),
    '点节点后日志按该会话过滤并保留全部/当前会话切换'
  )
  assert(
    wfSrc.includes('window.api.agents.roster()') &&
      wfSrc.includes('window.api.agents.acp.status()') &&
      wfSrc.includes('session.acp') &&
      wfSrc.includes('agentDisplayName') &&
      wfSrc.includes('agentDisplayMeta'),
    '节点从名册与 ACP 目录读取展示名，ACP 会话优先显示 harness'
  )
  assert(
    wfSrc.includes('workflow-node-task') &&
      wfSrc.includes('sessionTaskLabel') &&
      wfSrc.includes('workflow-node-activity') &&
      wfSrc.includes('latestActivityText'),
    '节点显示任务标题与最近活动'
  )
  assert(
    wfSrc.includes('acpHarnessModels') &&
      wfSrc.includes('formatHarnessModelText') &&
      wfSrc.includes('session.key.startsWith(`agent:${session.agentId}:acp:`)'),
    'ACP 节点模型从 ACP 目录读取，不回退到主 OpenClaw 会话模型'
  )
  assert(
    wfSrc.includes("toolResult: '工具结果'") && wfSrc.includes("developer: '开发者'"),
    '历史工具/开发者角色有中文标签'
  )
  assert(
    wfSrc.includes('[stateFilter, ownerFilter]') &&
      wfSrc.includes('logScope.value === \'session\' && selected.value'),
    'Owner 筛选变化同样校准选中节点；当前筛选丢失选中时日志回退'
  )

  const emitted = []
  const rosterFixture = {
    agents: [
      {
        id: 'main',
        name: '主 Agent',
        isDefault: false,
        isSystemAgent: true,
        bindings: [],
        allowAgents: []
      }
    ],
    systemAgentId: 'main',
    source: 'config',
    warnings: []
  }
  const acpStatusFixture = {
    agents: [
      {
        id: 'claude',
        label: 'Claude Code',
        harness: { provider: 'anthropic', model: 'claude-sonnet-4' }
      },
      {
        id: 'dsh',
        label: 'DeepSeek Harness (DSH)',
        harness: { provider: 'deepseek-account', model: 'deepseek-flash' }
      },
      {
        id: 'codex',
        label: 'Codex'
      }
    ]
  }
  const historyCalls = []
  const workflowApi = {
    ...api,
    agents: {
      ...api.agents,
      roster: async () => rosterFixture,
      acp: {
        ...api.agents.acp,
        status: async () => acpStatusFixture
      },
      workflow: {
        ...api.agents.workflow,
        start: async () => ({ running: true, connected: true, connId: 'wf-test', lastError: '' }),
        stop: async () => ({ running: false, connected: false, connId: '', lastError: '' }),
        status: async () => ({ running: true, connected: true, connId: 'wf-test', lastError: '' }),
        history: async (input) => {
          historyCalls.push(input)
          if (input.sessionKey === 'agent:main:acp:1') {
            return {
              sessionKey: input.sessionKey,
              agentId: input.agentId,
              sessionId: 'sid-claude',
              lifecycleRevision: 'lr-claude',
              messages: [
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'user',
                  text: '历史用户任务',
                  at: 50,
                  messageId: 'h1',
                  messageSeq: 1
                },
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'assistant',
                  text: '历史 commentary 片段',
                  at: 199,
                  messageId: 'm1',
                  messageSeq: 2,
                  streamFallback: true,
                  fallbackId: 'item-m1',
                  fallbackIndex: 0
                },
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'assistant',
                  text: '正在运行 npm test',
                  at: 200,
                  messageId: 'm1',
                  messageSeq: 2,
                  fragmentIndex: 0
                },
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'assistant',
                  text: '历史片段一',
                  at: 120,
                  messageId: 'h2',
                  messageSeq: 3,
                  fragmentIndex: 0
                },
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'assistant',
                  text: '历史片段二',
                  at: 121,
                  messageId: 'h2',
                  messageSeq: 3,
                  fragmentIndex: 1
                }
              ]
            }
          }
          if (input.sessionKey === 'agent:ops:main') {
            return {
              sessionKey: input.sessionKey,
              agentId: input.agentId,
              sessionId: 'sid-ops',
              lifecycleRevision: 'lr-other',
              messages: []
            }
          }
          return { sessionKey: input.sessionKey, agentId: input.agentId, messages: [] }
        },
        onEvent: (cb) => {
          emitted.push(cb)
          return () => {}
        }
      }
    }
  }
  const bundle = compileVuePage('src/views/agents/WorkflowPage.vue', 'ui-workflow-live', {
    routerStub: stubs.routerStub
  })
  const mod = await import(pathToFileURL(bundle).href)
  const res = await mountPage(mod.default, { api: workflowApi, flush: 30 })
  let activeApp = res.app
  let documentQueryPatched = false
  let originalDocumentQuerySelector = null
  try {
    assert(!res.mountError, '工作流页挂载无异常：' + (res.mountError?.message ?? ''))
    assertEq(emitted.length, 1, '页面订阅工作流事件')
    const emit = (event) => emitted.forEach((cb) => cb(event))
    const ticks = async (n = 6) => {
      for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    }
    function* walk(node) {
      if (!node) return
      yield node
      for (const child of node.children ?? []) yield* walk(child)
    }
    const textOf = (node) => [...walk(node)].map((item) => item.text ?? '').join('')
    const classTokens = (node) => String(node?.props?.class ?? '').split(/\s+/).filter(Boolean)
    const buttons = (root) => [...walk(root)].filter((node) => node.tag === 'button')

    emit({
      type: 'snapshot',
      snapshot: {
        sessions: [
          {
            agentId: 'main',
            key: 'agent:main:root',
            sessionId: 'sid-root',
            lifecycleRevision: 'lr-root',
            label: '调度多 Agent',
            modelProvider: 'volcengine-agent-plan',
            model: 'ark-code-latest',
            status: 'active',
            hasActiveRun: true,
            totalTokens: 500,
            updatedAt: 900
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:1',
            sessionId: 'sid-claude',
            lifecycleRevision: 'lr-claude',
            derivedTitle: '修复登录页 ACP 鉴权',
            status: 'running',
            hasActiveRun: true,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            acp: { agent: 'claude', backend: 'acpx', mode: 'persistent' },
            modelProvider: 'volcengine-agent-plan',
            model: 'ark-code-latest',
            lastAssistantMessage: { text: '等待执行测试', timestamp: 150 },
            totalTokens: 1200,
            updatedAt: 1000
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:2',
            sessionId: 'sid-dsh',
            lifecycleRevision: 'lr-dsh',
            label: '检查构建产物',
            status: 'running',
            hasActiveRun: true,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            acp: { agent: 'dsh', backend: 'acpx', mode: 'persistent' },
            modelProvider: 'volcengine-agent-plan',
            model: 'ark-code-latest',
            totalTokens: 800,
            updatedAt: 950
          },
          {
            agentId: 'ops',
            key: 'agent:ops:main',
            sessionId: 'sid-ops',
            lifecycleRevision: 'lr-ops',
            label: '运维检查',
            status: 'running',
            hasActiveRun: true,
            totalTokens: 200,
            updatedAt: 800
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:3',
            sessionId: 'sid-codex',
            lifecycleRevision: 'lr-codex',
            label: 'Codex 任务',
            status: 'running',
            hasActiveRun: true,
            acp: { agent: 'codex', backend: 'acpx', mode: 'persistent' },
            modelProvider: 'volcengine-agent-plan',
            model: 'ark-code-latest',
            lastAssistantMessage: { text: '旧的助手输出', timestamp: 100 },
            lastMessagePreview: '新的用户指令',
            totalTokens: 100,
            updatedAt: 500
          },
          {
            agentId: 'main',
            key: 'agent:main:done',
            sessionId: 'sid-done',
            lifecycleRevision: 'lr-done',
            label: '已完成任务',
            status: 'done',
            totalTokens: 50,
            updatedAt: 400
          }
        ],
        totalCount: 7,
        limitApplied: 6,
        hasMore: true
      }
    })
    await ticks()
    const snapshotHtml = serialize(res.root)
    assert(
      snapshotHtml.includes('Claude Code') && snapshotHtml.includes('DeepSeek Harness (DSH)'),
      'ACP 会话节点显示 harness 展示名（Agent ID 都是 main 时也能分清 claude/dsh）'
    )
    const nodeAria = (node) => String(node?.props?.['aria-label'] ?? '')
    const snapshotNodes = [...walk(res.root)].filter((node) =>
      classTokens(node).includes('workflow-node')
    )
    const claudeSnapshotNode = snapshotNodes.find((node) =>
      nodeAria(node).includes('ACP harness：claude')
    )
    assert(
      claudeSnapshotNode &&
        nodeAria(claudeSnapshotNode).includes('模型：anthropic/claude-sonnet-4'),
      'Claude ACP 节点显示 harness 模型'
    )
    assert(
      !nodeAria(claudeSnapshotNode).includes('模型：volcengine-agent-plan/ark-code-latest'),
      'Claude ACP 节点不回退主 OpenClaw 模型'
    )
    const dshSnapshotNode = snapshotNodes.find((node) =>
      nodeAria(node).includes('ACP harness：dsh')
    )
    assert(
      dshSnapshotNode &&
        nodeAria(dshSnapshotNode).includes('模型：deepseek-account/deepseek-flash'),
      'DSH ACP 节点显示自己的 harness 模型'
    )
    assert(
      !nodeAria(dshSnapshotNode).includes('模型：volcengine-agent-plan/ark-code-latest'),
      'DSH ACP 节点不回退主 OpenClaw 模型'
    )
    const codexSnapshotNode = snapshotNodes.find((node) =>
      nodeAria(node).includes('ACP harness：codex')
    )
    assert(
      codexSnapshotNode &&
        nodeAria(codexSnapshotNode).includes('模型：由 ACP harness 自身决定（不覆盖 model）'),
      '无 harness 模型时显示通用说明而非主模型'
    )
    assert(
      !nodeAria(codexSnapshotNode).includes('模型：volcengine-agent-plan/ark-code-latest'),
      '无 harness 模型时也不回退主 OpenClaw 模型'
    )
    const rootSnapshotNode = snapshotNodes.find((node) =>
      nodeAria(node).includes('会话键：agent:main:root')
    )
    assert(
      rootSnapshotNode &&
        nodeAria(rootSnapshotNode).includes('模型：volcengine-agent-plan/ark-code-latest'),
      '非 ACP 节点仍显示会话模型'
    )
    assert(snapshotHtml.includes('主 Agent') && snapshotHtml.includes('协调者'), '节点显示名册名称与协调者标记')
    assert(
      snapshotHtml.includes('会话：修复登录页 ACP 鉴权'),
      '无 label 时用 derivedTitle 显示会话标题'
    )
    assert(snapshotHtml.includes('等待执行测试'), '无日志时用 lastAssistantMessage 显示最近活动')
    assert(
      snapshotHtml.includes('新的用户指令') && !snapshotHtml.includes('旧的助手输出'),
      '无缓存日志时也按时间选最新：新 lastMessagePreview 覆盖旧 lastAssistantMessage'
    )
    assert(snapshotHtml.includes('已完成任务'), '默认显示全部状态：已完成会话可见')
    assert(
      snapshotHtml.includes('已加载 6') &&
        snapshotHtml.includes('共 7') &&
        snapshotHtml.includes('上限 6'),
      '快照截断说明显示已加载/总数/上限'
    )
    const onlyActiveBtn = buttons(res.root).find((node) => textOf(node).includes('只看运行中'))
    assert(onlyActiveBtn, '存在「只看运行中」筛选按钮')
    onlyActiveBtn.props.onClick()
    await ticks()
    assert(!serialize(res.root).includes('已完成任务'), '只看运行中隐藏已完成会话')
    const allStatesBtn = buttons(res.root).find((node) => textOf(node).includes('全选'))
    assert(allStatesBtn, '存在「全选」状态按钮')
    allStatesBtn.props.onClick()
    await ticks()
    assert(serialize(res.root).includes('已完成任务'), '全选恢复已完成会话')

    emit({
      type: 'session-message',
      message: {
        key: 'agent:main:acp:1',
        agentId: 'main',
        role: 'assistant',
        text: '正在运行 npm test',
        at: 200,
        messageId: 'm1'
      }
    })
    emit({
      type: 'session-message',
      message: {
        key: 'agent:main:acp:2',
        agentId: 'main',
        role: 'assistant',
        text: '正在检查构建产物',
        at: 190,
        messageId: 'm2'
      }
    })
    emit({
      type: 'session-message',
      message: {
        key: 'agent:main:root',
        agentId: 'main',
        role: 'user',
        text: '请并行处理',
        at: 150,
        messageId: 'm0'
      }
    })
    emit({
      type: 'session-message',
      message: {
        key: 'agent:ops:main',
        agentId: 'ops',
        role: 'assistant',
        text: '运维日志',
        at: 140,
        messageId: 'm3'
      }
    })
    await ticks()

    const currentHtml = serialize(res.root)
    assert(
      currentHtml.includes('最新') &&
        currentHtml.includes('正在运行 npm test') &&
        currentHtml.includes('正在检查构建产物'),
      '节点显示最近活动摘要'
    )

    const logsPanel = [...walk(res.root)].find((node) => classTokens(node).includes('workflow-logs'))
    assert(logsPanel, '找到日志面板')
    assert(
      serialize(logsPanel).includes('正在运行 npm test') &&
        serialize(logsPanel).includes('正在检查构建产物') &&
        serialize(logsPanel).includes('请并行处理') &&
        serialize(logsPanel).includes('运维日志'),
      '日志面板初始显示全部会话'
    )
    const claudeNode = [...walk(res.root)]
      .filter((node) => classTokens(node).includes('workflow-node'))
      .find((node) => textOf(node).includes('Claude Code'))
    assert(claudeNode, '找到 Claude 节点')
    assertEq(typeof claudeNode.props.onClick, 'function', '节点有点击处理器')
    claudeNode.props.onClick()
    await ticks()
    assert(
      serialize(logsPanel).includes('正在运行 npm test'),
      '点节点后日志面板保留该会话消息'
    )
    assert(
      !serialize(logsPanel).includes('请并行处理'),
      '点节点后日志面板过滤掉其它会话'
    )
    assert(
      !serialize(logsPanel).includes('正在检查构建产物'),
      '同 Agent ID 的另一个 ACP harness 日志也被过滤掉'
    )
    assert(
      !serialize(logsPanel).includes('运维日志'),
      '点节点后其它 Owner 的会话日志也被过滤掉'
    )
    assert(
      serialize(res.root).includes('anthropic/claude-sonnet-4'),
      '选中 ACP 节点详情显示 harness 模型'
    )
    const claudeLogsHtml = serialize(logsPanel)
    assert(claudeLogsHtml.includes('历史用户任务'), '点节点后加载并展示该会话历史')
    assert(
      claudeLogsHtml.includes('历史片段一') && claudeLogsHtml.includes('历史片段二'),
      '同一 id/seq 的 sibling 历史片段全部保留'
    )
    assert(
      claudeLogsHtml.includes('历史 commentary 片段'),
      '实时原消息已缓存时 history commentary fallback 仍保留'
    )
    assertEq(
      claudeLogsHtml.split('正在运行 npm test').length - 1,
      1,
      '历史与实时同 messageId 去重'
    )
    assert(
      historyCalls.some(
        (call) => call.sessionKey === 'agent:main:acp:1' && call.agentId === 'main'
      ),
      '按会话请求历史日志'
    )
    const allLogsBtn = buttons(logsPanel).find((node) => textOf(node).includes('全部'))
    assert(allLogsBtn, '日志面板存在「全部」按钮')
    allLogsBtn.props.onClick()
    await ticks()
    assert(serialize(logsPanel).includes('请并行处理'), '切回全部后恢复其它会话日志')

    // Owner 过滤后原选中节点不在当前筛选里：选中应回落到新筛选的节点，日志随之切换
    const claudeNodeAgain = [...walk(res.root)]
      .filter((node) => classTokens(node).includes('workflow-node'))
      .find((node) => textOf(node).includes('Claude Code'))
    assert(claudeNodeAgain, '切回全部后仍可定位 Claude 节点')
    claudeNodeAgain.props.onClick()
    await ticks()
    const opsChip = buttons(res.root).find(
      (node) => classTokens(node).includes('workflow-owner-chip') && textOf(node).includes('ops')
    )
    assert(opsChip, '存在 ops Owner 过滤 chip')
    opsChip.props.onClick()
    await ticks()
    assert(
      serialize(logsPanel).includes('运维日志'),
      'Owner 过滤后选中节点回落到 ops，日志随之切换'
    )
    assert(
      !serialize(logsPanel).includes('正在运行 npm test'),
      'Owner 过滤后不再显示旧会话日志'
    )
    assert(
      serialize(logsPanel).includes('会话已变化'),
      '历史响应身份与当前会话不一致时丢弃并提示重试'
    )
    const opsChipAgain = buttons(res.root).find(
      (node) => classTokens(node).includes('workflow-owner-chip') && textOf(node).includes('ops')
    )
    assert(opsChipAgain, '清空 Owner 过滤仍可点 ops chip')
    opsChipAgain.props.onClick()
    await ticks()

    // 旧缓存不能盖过快照里更新的最近消息；更新的实时消息再盖过快照
    emit({
      type: 'session-changed',
      change: {
        rows: [
          {
            agentId: 'main',
            key: 'agent:main:acp:1',
            sessionId: 'sid-claude',
            lifecycleRevision: 'lr-claude',
            derivedTitle: '修复登录页 ACP 鉴权',
            status: 'running',
            hasActiveRun: true,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            acp: { agent: 'claude', backend: 'acpx', mode: 'persistent' },
            lastAssistantMessage: { text: '快照更新后的活动', timestamp: 300 },
            totalTokens: 1200,
            updatedAt: 1100
          }
        ]
      }
    })
    await ticks()
    assert(
      serialize(res.root).includes('快照更新后的活动'),
      '快照里更新的最近消息覆盖较旧的日志缓存'
    )
    emit({
      type: 'session-message',
      message: {
        key: 'agent:main:acp:1',
        agentId: 'main',
        role: 'assistant',
        text: '实时更新后的活动',
        at: 400,
        messageId: 'm4'
      }
    })
    await ticks()
    assert(serialize(res.root).includes('实时更新后的活动'), '更新的实时消息重新成为最近活动')

    emit({
      type: 'session-changed',
      change: {
        rows: [
          {
            agentId: 'main',
            key: 'agent:main:acp:2',
            sessionId: 'sid-dsh',
            lifecycleRevision: 'lr-dsh',
            label: '检查构建产物',
            status: 'running',
            hasActiveRun: true,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            acp: { agent: 'dsh', backend: 'acpx', mode: 'persistent' },
            lastMessagePreview: '用户发来的新指令',
            totalTokens: 800,
            updatedAt: 500
          }
        ]
      }
    })
    await ticks()
    assert(
      serialize(res.root).includes('用户发来的新指令'),
      '缓存日志较旧时用快照 lastMessagePreview（用户消息）作最新活动'
    )

    const grid = [...walk(res.root)].find((node) => classTokens(node).includes('workflow-main-grid'))
    assert(grid, '找到工作流主区')
    const findLogsPanel = () =>
      [...walk(res.root)].find((node) => classTokens(node).includes('workflow-logs'))
    const findButton = (label, root = res.root) =>
      buttons(root).find((node) =>
        Object.values(node.props ?? {}).some(
          (value) => typeof value === 'string' && value.includes(label)
        )
      )
    const expandBtn = findButton('撑满应用')
    assert(expandBtn, '找到撑满应用图标按钮')
    const graphCard = [...walk(res.root)].find((node) =>
      classTokens(node).includes('workflow-graph-card')
    )
    const headTop = [...walk(graphCard)].find((node) =>
      classTokens(node).includes('workflow-card-head-top')
    )
    const headTools = [...walk(graphCard)].find((node) =>
      classTokens(node).includes('workflow-card-tools')
    )
    assert(
      graphCard &&
        headTop &&
        [...walk(headTop)].some((node) => node.tag === 'h2') &&
        findButton('撑满应用', headTop) &&
        headTools &&
        ![...walk(headTools)].some((node) => node.tag === 'button'),
      '流程图撑满按钮位于第一排最右，图例在下一排'
    )
    const logsTitleRow = [...walk(findLogsPanel())].find((node) =>
      classTokens(node).includes('workflow-logs-title-row')
    )
    assert(
      logsTitleRow && [...walk(logsTitleRow)].some((node) => node.tag === 'h2'),
      '实时日志标题与折叠按钮在同一行'
    )
    assert(findButton('向右折叠日志', logsTitleRow), '折叠按钮位于实时日志标题行最右')
    const titleRowChildren = logsTitleRow?.children ?? []
    const titleIndex = titleRowChildren.findIndex((node) => node.tag === 'h2')
    const collapseIndex = titleRowChildren.findIndex(
      (node) =>
        node.tag === 'button' &&
        Object.values(node.props ?? {}).some(
          (value) => typeof value === 'string' && value.includes('向右折叠日志')
        )
    )
    assert(
      titleIndex >= 0 && collapseIndex > titleIndex,
      '折叠按钮排在标题之后（标题行最右）'
    )
    const normalCollapseBtn = findButton('向右折叠日志')
    assert(normalCollapseBtn, '非撑满时也显示向右折叠日志按钮')
    normalCollapseBtn.props.onClick()
    await ticks()
    assert(classTokens(grid).includes('workflow-logs-collapsed'), '普通布局可将日志折叠为右侧窄轨')
    let foldedPanel = findLogsPanel()
    assert(
      foldedPanel && classTokens(foldedPanel).includes('workflow-logs-folded'),
      '普通布局日志面板进入折叠态'
    )
    const normalExpandBtn = findButton('展开日志', foldedPanel)
    assert(normalExpandBtn, '普通布局折叠态有展开日志按钮')
    normalExpandBtn.props.onClick()
    await ticks()
    assert(!classTokens(grid).includes('workflow-logs-collapsed'), '普通布局展开日志后恢复双栏')
    foldedPanel = findLogsPanel()
    assert(
      foldedPanel && !classTokens(foldedPanel).includes('workflow-logs-folded'),
      '普通布局日志面板恢复'
    )
    const fakeScroller = { style: { overflowY: 'auto' } }
    if (globalThis.document) {
      originalDocumentQuerySelector = globalThis.document.querySelector
      globalThis.document.querySelector = (selector) =>
        selector === '.content' ? fakeScroller : null
      documentQueryPatched = true
    }
    const fullscreenBtn = findButton('撑满应用')
    assert(fullscreenBtn, '普通布局仍可撑满应用')
    fullscreenBtn.props.onClick()
    await ticks()
    assert(classTokens(grid).includes('workflow-main-grid-expanded'), '点击图标后主区撑满应用')
    assertEq(fakeScroller.style.overflowY, 'hidden', '撑满锁住 App 真实滚动容器 .content')
    assert(
      Object.values(fullscreenBtn.props ?? {}).some(
        (value) => typeof value === 'string' && value.includes('还原流程图')
      ),
      '撑满后按钮切换为还原态'
    )
    const collapseLogsBtn = buttons(res.root).find((node) =>
      Object.values(node.props ?? {}).some(
        (value) => typeof value === 'string' && value.includes('向右折叠日志')
      )
    )
    assert(collapseLogsBtn, '撑满时有向右折叠日志按钮')
    collapseLogsBtn.props.onClick()
    await ticks()
    assert(classTokens(grid).includes('workflow-logs-collapsed'), '折叠后主区切换为流程图+日志窄轨')
    foldedPanel = findLogsPanel()
    assert(
      foldedPanel && classTokens(foldedPanel).includes('workflow-logs-folded'),
      '日志面板进入折叠态'
    )
    assert(
      !buttons(foldedPanel).some((node) => textOf(node).includes('全部')),
      '折叠态隐藏日志内容和范围按钮'
    )
    assert(!serialize(foldedPanel).includes('实时日志'), '折叠态隐藏日志标题')
    const expandLogsBtn = buttons(foldedPanel).find((node) =>
      Object.values(node.props ?? {}).some(
        (value) => typeof value === 'string' && value.includes('展开日志')
      )
    )
    assert(expandLogsBtn, '折叠态有展开日志按钮')
    expandLogsBtn.props.onClick()
    await ticks()
    assert(!classTokens(grid).includes('workflow-logs-collapsed'), '展开日志后恢复双栏')
    foldedPanel = findLogsPanel()
    assert(
      foldedPanel && !classTokens(foldedPanel).includes('workflow-logs-folded'),
      '展开日志后日志面板恢复'
    )
    assert(
      buttons(foldedPanel).some((node) => textOf(node).includes('全部')),
      '展开日志后范围按钮重新可见'
    )
    assert(serialize(foldedPanel).includes('实时日志'), '展开日志后标题重新可见')
    const collapseAgain = buttons(res.root).find((node) =>
      Object.values(node.props ?? {}).some(
        (value) => typeof value === 'string' && value.includes('向右折叠日志')
      )
    )
    assert(collapseAgain, '恢复后可再次折叠日志')
    collapseAgain.props.onClick()
    await ticks()
    assert(classTokens(grid).includes('workflow-logs-collapsed'), '再次折叠日志')
    for (const listener of res.windowListeners.keydown ?? []) {
      listener({ key: 'Escape', preventDefault() {} })
    }
    await ticks()
    assert(!classTokens(grid).includes('workflow-main-grid-expanded'), 'Esc 退出撑满')
    assert(
      classTokens(grid).includes('workflow-logs-collapsed'),
      '退出撑满后保留用户日志折叠选择'
    )
    foldedPanel = findLogsPanel()
    assert(
      foldedPanel && classTokens(foldedPanel).includes('workflow-logs-folded'),
      '退出撑满后日志仍为折叠窄轨'
    )
    assertEq(fakeScroller.style.overflowY, 'auto', '退出撑满后恢复 .content 滚动')
    const expandAfterExit = findButton('展开日志', foldedPanel)
    assert(expandAfterExit, '退出撑满后可从窄轨展开日志')
    expandAfterExit.props.onClick()
    await ticks()
    assert(!classTokens(grid).includes('workflow-logs-collapsed'), '退出撑满后可在普通布局展开日志')
    foldedPanel = findLogsPanel()
    assert(
      foldedPanel && !classTokens(foldedPanel).includes('workflow-logs-folded'),
      '退出撑满后日志面板恢复'
    )

    // 应用内内存缓存：组件卸载再挂回同一个页面模块，日志仍在
    activeApp.unmount()
    emitted.length = 0
    const remount = await mountPage(mod.default, { api: workflowApi, flush: 30 })
    activeApp = remount.app
    assert(!remount.mountError, '重挂载工作流页无异常：' + (remount.mountError?.message ?? ''))
    const cachedHtml = serialize(remount.root)
    assert(
      cachedHtml.includes('正在运行 npm test') && cachedHtml.includes('运维日志'),
      '应用内日志缓存跨页面重挂载保留'
    )
    assertEq(emitted.length, 1, '重挂载后重新订阅工作流事件')
    const emitRemount = (event) => emitted.forEach((cb) => cb(event))
    emitRemount({
      type: 'snapshot',
      snapshot: {
        sessions: [
          {
            agentId: 'main',
            key: 'agent:main:root',
            sessionId: 'sid-root',
            lifecycleRevision: 'lr-root',
            label: '调度多 Agent',
            status: 'active',
            updatedAt: 900
          }
        ],
        totalCount: 2,
        limitApplied: 1,
        hasMore: true
      }
    })
    await ticks()
    const remountSnapshotHtml = serialize(remount.root)
    assert(
      remountSnapshotHtml.includes('已加载 1') && remountSnapshotHtml.includes('上限 1'),
      '重挂载后快照截断徽标仍显示已加载/上限'
    )
    emitRemount({ type: 'reset' })
    await ticks()
    assert(
      !serialize(remount.root).includes('快照还有更多会话未展示'),
      'reset 清除快照截断徽标'
    )
    assert(!serialize(remount.root).includes('调度多 Agent'), 'reset 清空会话')
  } finally {
    activeApp.unmount()
    if (documentQueryPatched && globalThis.document) {
      globalThis.document.querySelector = originalDocumentQuerySelector
    }
  }
  return '实时工作流可读性（挂载行为）✓'
})

await r.check('U57', '工作流任务链：默认最近任务、步骤/已清理节点、虚线返回边、归档日志与全部任务切换', async () => {
  const wfSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  const wfCss = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'workflow.css'), 'utf8')
  assert(wfSrc.includes('workflow-task-filter') && wfSrc.includes('v-model="taskFilter"'), '任务筛选下拉')
  assert(wfSrc.includes('最近任务') && wfSrc.includes('全部任务'), '任务筛选含最近/全部选项')
  assert(wfSrc.includes('workflow-task-banner') && wfSrc.includes('taskBannerSummary'), '当前任务摘要条')
  assert(
    wfSrc.includes('workflow-edge-return') &&
      wfSrc.includes('marker-end="url(#workflow-return-arrow)"'),
    '返回结果虚线边与箭头'
  )
  assert(
    wfSrc.includes('workflow-node-step') &&
      wfSrc.includes('workflow-node-derived') &&
      wfSrc.includes('已清理') &&
      wfSrc.includes('nodeStep'),
    '节点显示任务步骤与已清理标记'
  )
  assert(
    wfSrc.includes('applyTaskGraph') && wfSrc.includes("event.type === 'task-graph'"),
    '页面消费 task-graph 事件'
  )
  assert(
    wfCss.includes('.workflow-edge-return') &&
      wfCss.includes('.workflow-task-banner') &&
      wfCss.includes('.workflow-node-step') &&
      wfCss.includes('.workflow-task-filter'),
    '任务链样式'
  )
  assert(
    wfSrc.includes('workflow-terminal') &&
      wfSrc.includes('结果汇总') &&
      wfSrc.includes('workflow-node-meta-badges') &&
      wfSrc.includes('workflow-node-meta-tokens'),
    '结果汇总终点盒与两行页脚'
  )
  assert(
    wfCss.includes('.workflow-terminal') &&
      wfCss.includes('.workflow-node-meta-tokens') &&
      /\.workflow-node-meta\s*\{[^}]*flex-wrap:\s*wrap/s.test(wfCss),
    '终点盒样式与页脚换行'
  )
  assert(
    wfSrc.includes('workflow-separator') &&
      wfSrc.includes('layout.separators') &&
      wfCss.includes('.workflow-separator') &&
      /\.workflow-separator\s*\{[^}]*border-top:\s*1px\s+dashed/s.test(wfCss),
    '全部任务视图的对话分隔线使用虚线样式'
  )
  assert(
    /\.workflow-canvas\s*\{[^}]*min-width:\s*100%/s.test(wfCss) &&
      /\.workflow-separator\s*\{[^}]*left:\s*var\(--space-4\)[^}]*right:\s*var\(--space-4\)/s.test(
        wfCss
      ),
    '对话分隔线撑满画布宽度'
  )
  assert(
    wfSrc.includes('layout.channels') &&
      wfSrc.includes('workflow-channel-node') &&
      wfSrc.includes('workflow-edge-channel') &&
      wfSrc.includes('workflow-channel-arrow') &&
      wfCss.includes('.workflow-channel-node') &&
      wfCss.includes('.workflow-edge-channel') &&
      wfCss.includes('.workflow-legend-line-channel'),
    '渠道来源/推送盒与渠道连线'
  )
  assert(
    wfSrc.includes('activeFlowEdges') &&
      wfSrc.includes('workflow-edge-flow') &&
      wfSrc.includes('workflow-motion-paused') &&
      wfCss.includes('@keyframes workflow-edge-flow') &&
      wfCss.includes('@keyframes workflow-node-glow') &&
      wfCss.includes('@keyframes workflow-node-scan') &&
      wfCss.includes('@keyframes workflow-terminal-waiting') &&
      wfCss.includes('prefers-reduced-motion: reduce') &&
      wfCss.includes('.workflow-motion-paused'),
    '运行节点/连线动效与离线、减弱动效降级'
  )

  const emitted = []
  const rosterFixture = {
    agents: [
      {
        id: 'main',
        name: '主 Agent',
        isDefault: false,
        isSystemAgent: true,
        bindings: [],
        allowAgents: []
      }
    ],
    systemAgentId: 'main',
    source: 'config',
    warnings: []
  }
  const acpStatusFixture = {
    agents: [
      {
        id: 'dsh',
        label: 'DeepSeek Harness (DSH)',
        harness: { provider: 'deepseek-account', model: 'deepseek-flash' }
      },
      { id: 'codex', label: 'Codex' }
    ]
  }
  const historyCalls = []
  const workflowApi = {
    ...api,
    agents: {
      ...api.agents,
      roster: async () => rosterFixture,
      acp: {
        ...api.agents.acp,
        status: async () => acpStatusFixture
      },
      workflow: {
        ...api.agents.workflow,
        start: async () => ({ running: true, connected: true, connId: 'wf-task', lastError: '' }),
        stop: async () => ({ running: false, connected: false, connId: '', lastError: '' }),
        status: async () => ({ running: true, connected: true, connId: 'wf-task', lastError: '' }),
        history: async (input) => {
          historyCalls.push(input)
          if (input.sessionKey === 'agent:main:acp:gone-codex') {
            return {
              sessionKey: input.sessionKey,
              agentId: input.agentId,
              sessionId: 'sid-codex-archive',
              messages: [
                {
                  key: input.sessionKey,
                  agentId: input.agentId,
                  role: 'assistant',
                  text: '归档：检查通过',
                  at: 760,
                  messageId: 'archive-1'
                }
              ]
            }
          }
          return { sessionKey: input.sessionKey, agentId: input.agentId, messages: [] }
        },
        onEvent: (cb) => {
          emitted.push(cb)
          return () => {}
        }
      }
    }
  }
  const bundle = compileVuePage('src/views/agents/WorkflowPage.vue', 'ui-workflow-task-chain', {
    routerStub: stubs.routerStub
  })
  const mod = await import(pathToFileURL(bundle).href)
  const res = await mountPage(mod.default, { api: workflowApi, flush: 30 })
  try {
    assert(!res.mountError, '工作流任务链页挂载无异常：' + (res.mountError?.message ?? ''))
    assertEq(emitted.length, 1, '页面订阅工作流事件')
    const emit = (event) => emitted.forEach((cb) => cb(event))
    const ticks = async (n = 6) => {
      for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    }
    function* walk(node) {
      if (!node) return
      yield node
      for (const child of node.children ?? []) yield* walk(child)
    }
    const textOf = (node) => [...walk(node)].map((item) => item.text ?? '').join('')
    const classTokens = (node) => String(node?.props?.class ?? '').split(/\s+/).filter(Boolean)
    const nodesByClass = (root, token) =>
      [...walk(root)].filter((node) => classTokens(node).includes(token))
    const styleOf = (node) => {
      const style = node?.props?.style
      if (!style) return {}
      if (typeof style === 'string') {
        return Object.fromEntries(
          style
            .split(';')
            .map((part) => part.split(':'))
            .filter((parts) => parts.length >= 2)
            .map(([name, ...value]) => [name.trim(), value.join(':').trim()])
        )
      }
      return style
    }
    const topOf = (node) => Number.parseFloat(styleOf(node).top ?? '0') || 0

    emit({
      type: 'snapshot',
      snapshot: {
        sessions: [
          {
            agentId: 'main',
            key: 'agent:main:root',
            sessionId: 'sid-root',
            label: '调度多 Agent',
            status: 'active',
            hasActiveRun: true,
            totalTokens: 500,
            updatedAt: 900
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:live-dsh',
            sessionId: 'sid-live-dsh',
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '写入桌面文档',
            status: 'done',
            acp: { agent: 'dsh' },
            updatedAt: 800
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:running',
            sessionId: 'sid-running',
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '重试写入',
            status: 'running',
            hasActiveRun: true,
            acp: { agent: 'dsh' },
            updatedAt: 850
          },
          {
            agentId: 'ops',
            key: 'agent:ops:other',
            sessionId: 'sid-other',
            label: '无关任务',
            status: 'active',
            hasActiveRun: true,
            updatedAt: 700
          },
          {
            agentId: 'ops',
            key: 'agent:ops:acp:other',
            sessionId: 'sid-other-child',
            parentSessionKey: 'agent:ops:other',
            spawnedBy: 'agent:ops:other',
            spawnDepth: 1,
            label: '无关子会话',
            status: 'running',
            hasActiveRun: true,
            acp: { agent: 'codex' },
            updatedAt: 710
          }
        ],
        totalCount: 5,
        limitApplied: 5,
        hasMore: false
      }
    })
    await ticks()
    emit({
      type: 'task-graph',
      graph: {
        tasks: [
          {
            id: 'run-task-1',
            sessionKey: 'agent:main:root',
            agentId: 'main',
            text: '通过 ACP 使用 dsh 创建天气文档，再让 codex 检查',
            startedAt: 700,
            sourceChannel: { channel: 'openclaw-weixin', accountId: 'wx-main' },
            outboundChannels: [{ channel: 'feishu', accountId: 'acct-feishu' }],
            children: [
              {
                key: 'agent:main:acp:live-dsh',
                parentKey: 'agent:main:root',
                step: 1,
                harness: 'dsh',
                runtime: 'acp',
                taskText: '写入桌面文档',
                spawnedAt: 710,
                completedAt: 720,
                returned: true,
                completionStatus: 'ok',
                resultPreview: '已写入 909 字节',
                live: true,
                derived: false
              },
              {
                key: 'agent:main:acp:running',
                parentKey: 'agent:main:root',
                step: 2,
                harness: 'dsh',
                runtime: 'acp',
                taskText: '重试写入',
                spawnedAt: 730,
                returned: false,
                live: true,
                derived: false
              },
              {
                key: 'agent:main:acp:gone-codex',
                parentKey: 'agent:main:root',
                step: 3,
                harness: 'codex',
                runtime: 'acp',
                taskText: '只读检查文档',
                spawnedAt: 740,
                completedAt: 750,
                returned: true,
                completionStatus: 'ok',
                resultPreview: '检查通过',
                live: false,
                derived: true
              }
            ]
          },
          {
            id: 'run-task-2',
            sessionKey: 'agent:main:root',
            agentId: 'main',
            text: '旧任务：测试 ACP 可用',
            startedAt: 100,
            children: [
              {
                key: 'agent:main:acp:old-gone',
                parentKey: 'agent:main:root',
                step: 1,
                harness: 'dsh',
                runtime: 'acp',
                taskText: '旧任务子会话',
                spawnedAt: 110,
                returned: true,
                completionStatus: 'ok',
                resultPreview: '旧结果',
                live: false,
                derived: true
              }
            ]
          }
        ],
        derivedSessions: [
          {
            agentId: 'main',
            key: 'agent:main:acp:gone-codex',
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '只读检查文档',
            status: 'done',
            derived: true,
            acp: { agent: 'codex' },
            lastAssistantMessage: { text: '检查通过', timestamp: 750 },
            updatedAt: 750
          },
          {
            agentId: 'main',
            key: 'agent:main:acp:old-gone',
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '旧任务子会话',
            status: 'done',
            derived: true,
            acp: { agent: 'dsh' },
            lastAssistantMessage: { text: '旧结果', timestamp: 120 },
            updatedAt: 120
          }
        ],
        channels: [
          {
            sessionKey: 'agent:main:root',
            channel: 'openclaw-weixin',
            accountId: 'wx-main',
            direction: 'in'
          },
          {
            sessionKey: 'agent:main:root',
            channel: 'webchat',
            direction: 'in'
          },
          {
            sessionKey: 'agent:main:root',
            channel: 'feishu',
            accountId: 'default',
            direction: 'in'
          },
          {
            sessionKey: 'agent:main:root',
            channel: 'feishu',
            direction: 'out'
          }
        ]
      }
    })
    await ticks()
    const recentHtml = serialize(res.root)
    assert(recentHtml.includes('通过 ACP 使用 dsh 创建天气文档'), '当前任务摘要显示任务文本')
    assert(
      recentHtml.includes('派发 3 个子会话') && recentHtml.includes('已返回 2 个结果'),
      '当前任务摘要显示派发/返回数量'
    )
    assert(
      recentHtml.includes('写入桌面文档') &&
        recentHtml.includes('只读检查文档') &&
        recentHtml.includes('已清理'),
      '默认最近任务下展示实时与已清理子节点'
    )
    assert(
      !recentHtml.includes('旧任务子会话') && !recentHtml.includes('无关任务'),
      '默认最近任务隐藏旧任务与无关会话'
    )
    assert(
      recentHtml.includes('步骤 1') && recentHtml.includes('步骤 3'),
      '节点显示任务步骤'
    )
    const returnPaths = nodesByClass(res.root, 'workflow-edge-return')
    assertEq(returnPaths.length, 2, '只有已返回的子会话有虚线返回边')
    assertEq(nodesByClass(res.root, 'workflow-node').length, 4, '当前任务图只含主节点与 3 个子节点')
    assertEq(
      nodesByClass(res.root, 'workflow-terminal').length,
      1,
      '当前任务图有 1 个结果汇总终点盒'
    )
    const terminalNode = nodesByClass(res.root, 'workflow-terminal')[0]
    assert(
      textOf(terminalNode).includes('结果汇总') &&
        textOf(terminalNode).includes('已返回 2 / 3'),
      '结果汇总终点盒显示返回进度'
    )
    const subagentStat = nodesByClass(res.root, 'workflow-stat').find((node) =>
      textOf(node).includes('子代理会话')
    )
    assert(subagentStat, '找到子代理会话统计卡')
    const subagentValue = [...walk(subagentStat)].find((node) =>
      classTokens(node).includes('workflow-stat-value')
    )
    assertEq(textOf(subagentValue), '2', '任务视图统计不重复计入已清理派生会话')
    const onlyActiveButton = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('只看运行中')
    )
    assert(onlyActiveButton, 'U57 找到只看运行中按钮')
    onlyActiveButton.props.onClick()
    await ticks()
    const filteredTerminal = nodesByClass(res.root, 'workflow-terminal')[0]
    assert(
      filteredTerminal && textOf(filteredTerminal).includes('已返回 2 / 3'),
      '筛选隐藏未返回子会话后汇总盒仍按完整任务显示进度'
    )
    const selectAllButton = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('全选')
    )
    assert(selectAllButton, 'U57 找到全选按钮')
    selectAllButton.props.onClick()
    await ticks()
    assertEq(
      nodesByClass(res.root, 'workflow-channel-node').length,
      2,
      '根会话按来源/推送渠道各画一个渠道盒'
    )
    const channelNodes = nodesByClass(res.root, 'workflow-channel-node')
    const channelText = channelNodes.map((node) => textOf(node)).join(' ')
    assert(
      channelText.includes('微信') &&
        channelText.includes('来自') &&
        channelText.includes('飞书') &&
        channelText.includes('推送至') &&
        !channelText.includes('webchat'),
      '渠道盒显示来源与推送渠道，Web 控制台不作为消息渠道'
    )
    const channelTitles = channelNodes.map((node) => String(node.props.title ?? ''))
    assert(
      channelTitles.some((title) => title.startsWith('任务消息来自 微信')) &&
        !channelTitles.some((title) => title.startsWith('任务消息来自 飞书')),
      '单任务视图来源只取当前任务，不混入同会话其它任务的来源'
    )
    const channelEdges = nodesByClass(res.root, 'workflow-edge-channel')
    assertEq(channelEdges.length, 2, '来源/推送渠道各有一条渠道连线')
    assert(
      channelEdges.every((node) => /\sH\s+-?[\d.]+\s*$/.test(String(node.props.d ?? ''))),
      '渠道连线以水平直线段收尾'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-separator').length,
      0,
      '单个任务视图只有一条对话链，不画分隔线'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-node-active').length,
      2,
      '运行中节点带 active 动效类'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-edge-flow').length,
      3,
      '仅运行中节点与返回中的连线渲染流动层'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-terminal-waiting').length,
      1,
      '未全部返回的汇总盒带等待动效类'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-node-meta-tokens').length,
      3,
      'Token/深度行只出现在真实会话子节点，任务根节点不冒充会话 Token'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-node-meta-badges').length,
      3,
      '步骤/结果/已清理徽标位于独立一行'
    )
    const spawnPaths = [...walk(res.root)].filter(
      (node) =>
        classTokens(node).includes('workflow-edge') &&
        !classTokens(node).includes('workflow-edge-return') &&
        !classTokens(node).includes('workflow-edge-handoff') &&
        !classTokens(node).includes('workflow-edge-channel')
    )
    assertEq(spawnPaths.length, 3, '当前任务有 3 条派发边')
    assert(
      [...spawnPaths, ...returnPaths].every((node) =>
        /\sH\s+-?[\d.]+\s*$/.test(String(node.props.d ?? ''))
      ),
      '派发/返回边都以水平直线段收尾，箭头方向与线一致'
    )
    const derivedNode = [...walk(res.root)]
      .filter((node) => classTokens(node).includes('workflow-node'))
      .find((node) => textOf(node).includes('只读检查文档'))
    assert(derivedNode, '找到已清理的 Codex 节点')
    derivedNode.props.onClick()
    await ticks()
    assert(
      historyCalls.some(
        (call) =>
          call.sessionKey === 'agent:main:acp:gone-codex' && call.agentId === 'main'
      ),
      '点击已清理节点请求归档历史'
    )
    const logsPanel = [...walk(res.root)].find((node) =>
      classTokens(node).includes('workflow-logs')
    )
    assert(logsPanel, '找到日志面板')
    assert(
      serialize(logsPanel).includes('归档：检查通过'),
      '已清理节点日志面板显示归档消息'
    )

    const selectNodes = [...walk(res.root)].filter((node) => node.tag === 'select')
    const taskSelect = selectNodes.find((node) => {
      const options = (node.children ?? []).filter((child) => child.tag === 'option')
      return options.some((option) => textOf(option).includes('全部任务'))
    })
    assert(taskSelect, '找到任务筛选下拉')
    const fireTaskSelect = (label) => {
      const options = (taskSelect.children ?? []).filter((child) => child.tag === 'option')
      const target = options.find((option) => textOf(option).includes(label))
      assert(target, `任务下拉缺选项「${label}」`)
      for (const option of options) option.selected = false
      target.selected = true
      const handler = taskSelect.listeners?.change?.[0] ?? taskSelect.props.onChange
      assert(typeof handler === 'function', '任务下拉绑定 change 处理器')
      handler({ target: taskSelect })
    }
    fireTaskSelect('全部会话')
    await ticks()
    const allHtml = serialize(res.root)
    assert(
      allHtml.includes('旧任务子会话') &&
        allHtml.includes('无关任务') &&
        allHtml.includes('无关子会话'),
      '切到全部会话后旧任务与无关会话重新出现'
    )
    const separators = nodesByClass(res.root, 'workflow-separator')
    assertEq(separators.length, 1, '全部会话下两个对话根之间画一条虚线分隔')
    assert(
      separators.every(
        (node) => node.tag === 'div' && Number.isFinite(topOf(node)) && topOf(node) > 0
      ),
      '对话分隔线为横向 div，落在对话组之间'
    )
    const allNodes = [...walk(res.root)].filter((node) =>
      classTokens(node).includes('workflow-node')
    )
    const singleParent = allNodes.find((node) => textOf(node).includes('无关任务'))
    const singleChild = allNodes.find((node) => textOf(node).includes('无关子会话'))
    assert(singleParent && singleChild, '找到只有一个子节点的会话')
    assert(
      Math.abs(topOf(singleParent) - topOf(singleChild)) < 0.01,
      '只有一个子节点时父子节点放在同一排'
    )
    assert(!allHtml.includes('当前任务'), '全部会话不显示当前任务摘要条')
    const sessionChannelNodes = nodesByClass(res.root, 'workflow-channel-node')
    assert(
      sessionChannelNodes.length > 0 &&
        sessionChannelNodes.every((node) => textOf(node).includes('会话')),
      '全部会话的渠道盒明确标注为会话级'
    )
    const allSessionsOnlyActive = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('只看运行中')
    )
    assert(allSessionsOnlyActive, '全部会话下找到只看运行中按钮')
    allSessionsOnlyActive.props.onClick()
    await ticks()
    const allSessionsTerminal = nodesByClass(res.root, 'workflow-terminal')[0]
    assert(
      allSessionsTerminal && textOf(allSessionsTerminal).includes('已返回 3 / 4'),
      '全部会话下真实父会话汇总盒按该会话全部任务统计'
    )
    const allSessionsSelectAll = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('全选')
    )
    assert(allSessionsSelectAll, '全部会话下找到全选按钮')
    allSessionsSelectAll.props.onClick()
    await ticks()
    fireTaskSelect('全部任务')
    await ticks()
    const allTasksHtml = serialize(res.root)
    assert(
      allTasksHtml.includes('通过 ACP 使用 dsh 创建天气文档') &&
        allTasksHtml.includes('旧任务：测试 ACP 可用') &&
        !allTasksHtml.includes('无关任务'),
      '全部任务按任务节点展示所有任务，不混入没有用户任务的会话'
    )
    const taskHeadings = nodesByClass(res.root, 'workflow-node-task').map((node) => textOf(node))
    assert(
      taskHeadings.some((text) => text.includes('任务：通过 ACP 使用 dsh')) &&
        taskHeadings.some((text) => text.includes('任务：旧任务：测试 ACP 可用')) &&
        !taskHeadings.some((text) => text.includes('调度多 Agent')),
      '全部任务节点标题使用任务内容而不是会话标题'
    )
    const allTaskChannelNodes = nodesByClass(res.root, 'workflow-channel-node')
    const allTaskTitles = allTaskChannelNodes.map((node) => String(node.props.title ?? ''))
    assertEq(allTaskChannelNodes.length, 2, '全部任务按各任务自己的渠道画盒')
    assert(
      allTaskTitles.every((title) => title.startsWith('任务')) &&
        allTaskTitles.some((title) => title.startsWith('任务消息来自 微信')) &&
        !allTaskTitles.some((title) => title.startsWith('任务消息来自 飞书')),
      '全部任务渠道盒按任务区分来源/推送，不混入会话汇总'
    )
    assert(allTasksHtml.includes('子任务：重试写入'), '任务视图子会话显示子任务内容')
    fireTaskSelect('旧任务：测试 ACP 可用')
    await ticks()
    const oldTaskHtml = serialize(res.root)
    assert(
      oldTaskHtml.includes('旧任务子会话') &&
        !oldTaskHtml.includes('只读检查文档') &&
        !oldTaskHtml.includes('无关任务'),
      '选择具体任务只展示该任务链'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-channel-node').length,
      0,
      '具体任务没有任务级渠道时不回退到会话级渠道'
    )
    fireTaskSelect('最近任务')
    await ticks()
    assert(serialize(res.root).includes('只读检查文档'), '切回最近任务恢复当前任务链')
    emit({
      type: 'task-graph',
      graph: {
        tasks: [
          {
            id: 'run-many-channels',
            sessionKey: 'agent:main:root',
            agentId: 'main',
            text: '多渠道路由',
            startedAt: 999,
            outboundChannels: [
              { channel: 'feishu', accountId: 'a1' },
              { channel: 'weixin', accountId: 'a2' },
              { channel: 'qqbot', accountId: 'a3' },
              { channel: 'telegram', accountId: 'a4' }
            ],
            children: [],
            handoffs: []
          }
        ],
        derivedSessions: [],
        channels: []
      }
    })
    await ticks()
    const manyChannelNodes = nodesByClass(res.root, 'workflow-channel-node')
    assertEq(manyChannelNodes.length, 4, '四个推送渠道画四个渠道盒')
    assert(
      manyChannelNodes.every((node) => topOf(node) >= 16),
      '多渠道路由盒不被画布顶部裁切'
    )
    emit({ type: 'offline' })
    await ticks()
    assert(
      nodesByClass(res.root, 'workflow-motion-paused').length === 1,
      '断开连接后暂停运行动效'
    )
  } finally {
    res.app.unmount()
  }
  return '工作流任务链（挂载行为）✓'
})

await r.check('U58', '工作流关联：未达成标记、尝试分组、交付物点线与箭头', async () => {
  const wfSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  const wfCss = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'workflow.css'), 'utf8')
  assert(
    wfSrc.includes('workflow-edge-handoff') &&
      wfSrc.includes('marker-end="url(#workflow-handoff-arrow)"') &&
      wfSrc.includes('workflow-edge-label'),
    '交付物接力使用独立点线、标签和箭头'
  )
  assert(
    wfSrc.includes('marker-end="url(#workflow-spawn-arrow)"') &&
      wfSrc.includes('marker-end="url(#workflow-return-arrow)"'),
    '派发与返回边都带方向箭头'
  )
  assert(
    wfSrc.includes('workflow-node-outcome-badge') &&
      wfSrc.includes('workflow-node-outcome-failed') &&
      wfSrc.includes('nodeAttemptCount'),
    '节点运行状态之外另挂未达成徽标，并显示尝试序号'
  )
  assert(
    wfSrc.includes("value: 'failed'") &&
      wfSrc.includes("label: '结果未达成'") &&
      wfSrc.includes('handoffSummary'),
    '未达成可筛选，且详情/悬浮可看到交付物接力'
  )
  assert(
    wfSrc.includes('workflow-legend-line-handoff') &&
      wfSrc.includes('点线=任务接力') &&
      wfSrc.includes('结果未达成'),
    '图例说明点线与未达成'
  )
  assert(
    wfCss.includes('.workflow-edge-handoff') &&
    wfCss.includes('.workflow-edge-label') &&
      wfCss.includes('.workflow-node-outcome-badge') &&
      wfCss.includes('.workflow-node-outcome-failed') &&
      wfCss.includes('.workflow-node.workflow-node-active') &&
      wfCss.includes('.workflow-node-error.workflow-node-outcome-failed') &&
      wfCss.includes('.workflow-legend-line-handoff'),
    '关联线/未达成样式'
  )
  const outcomeCssIndex = wfCss.indexOf('.workflow-node-outcome-failed')
  const errorOutcomeCssIndex = wfCss.indexOf('.workflow-node-error.workflow-node-outcome-failed')
  const activeCssIndex = wfCss.indexOf('.workflow-node.workflow-node-active')
  const selectedCssIndex = wfCss.indexOf('.workflow-node.workflow-node-selected')
  assert(
    outcomeCssIndex >= 0 &&
      errorOutcomeCssIndex > outcomeCssIndex &&
      activeCssIndex > errorOutcomeCssIndex &&
      selectedCssIndex > activeCssIndex,
    'CSS 级联顺序：error / active / selected 不被未达成边框覆盖'
  )

  const emitted = []
  const rosterFixture = {
    agents: [
      {
        id: 'main',
        name: '主 Agent',
        isDefault: false,
        isSystemAgent: true,
        bindings: [],
        allowAgents: []
      }
    ],
    systemAgentId: 'main',
    source: 'config',
    warnings: []
  }
  const acpStatusFixture = {
    agents: [
      { id: 'dsh', label: 'DeepSeek Harness (DSH)' },
      { id: 'codex', label: 'Codex' }
    ]
  }
  const workflowApi = {
    ...api,
    agents: {
      ...api.agents,
      roster: async () => rosterFixture,
      acp: {
        ...api.agents.acp,
        status: async () => acpStatusFixture
      },
      workflow: {
        ...api.agents.workflow,
        start: async () => ({ running: true, connected: true, connId: 'wf-assoc', lastError: '' }),
        stop: async () => ({ running: false, connected: false, connId: '', lastError: '' }),
        status: async () => ({ running: true, connected: true, connId: 'wf-assoc', lastError: '' }),
        history: async (input) => ({ sessionKey: input.sessionKey, agentId: input.agentId, messages: [] }),
        onEvent: (cb) => {
          emitted.push(cb)
          return () => {}
        }
      }
    }
  }
  const bundle = compileVuePage('src/views/agents/WorkflowPage.vue', 'ui-workflow-association', {
    routerStub: stubs.routerStub
  })
  const mod = await import(pathToFileURL(bundle).href)
  const res = await mountPage(mod.default, { api: workflowApi, flush: 30 })
  try {
    assert(!res.mountError, '工作流关联页挂载无异常：' + (res.mountError?.message ?? ''))
    const emit = (event) => emitted.forEach((cb) => cb(event))
    const ticks = async (n = 6) => {
      for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    }
    function* walk(node) {
      if (!node) return
      yield node
      for (const child of node.children ?? []) yield* walk(child)
    }
    const textOf = (node) => [...walk(node)].map((item) => item.text ?? '').join('')
    const classTokens = (node) => String(node?.props?.class ?? '').split(/\s+/).filter(Boolean)
    const nodesByClass = (root, token) =>
      [...walk(root)].filter((node) => classTokens(node).includes(token))
    const failedKey = 'agent:main:acp:failed-dsh'
    const liveKey = 'agent:main:acp:live-dsh'
    const codexKey = 'agent:main:acp:codex'
    const artifact = 'C:\\Users\\测试\\Desktop\\最近天气.md'

    emit({
      type: 'snapshot',
      snapshot: {
        sessions: [
          {
            agentId: 'main',
            key: 'agent:main:root',
            sessionId: 'sid-root',
            label: '调度多 Agent',
            status: 'active',
            hasActiveRun: true,
            updatedAt: 900
          },
          {
            agentId: 'main',
            key: liveKey,
            sessionId: 'sid-live-dsh',
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '重试写入',
            status: 'done',
            acp: { agent: 'dsh' },
            updatedAt: 800
          }
        ],
        totalCount: 2,
        limitApplied: 2,
        hasMore: false
      }
    })
    await ticks()
    emit({
      type: 'task-graph',
      graph: {
        tasks: [
          {
            id: 'run-assoc',
            sessionKey: 'agent:main:root',
            agentId: 'main',
            text: 'DSH 写天气后 Codex 检查',
            startedAt: 700,
            children: [
              {
                key: failedKey,
                parentKey: 'agent:main:root',
                step: 1,
                logicalStep: 1,
                attempt: 1,
                attemptCount: 2,
                outcome: 'failed',
                harness: 'dsh',
                runtime: 'acp',
                taskText: '先写天气文档',
                spawnedAt: 710,
                completedAt: 720,
                returned: true,
                completionStatus: 'ok',
                resultPreview: '文件未能创建，因此没有写入字节数。',
                live: false,
                derived: true
              },
              {
                key: liveKey,
                parentKey: 'agent:main:root',
                step: 2,
                logicalStep: 1,
                attempt: 2,
                attemptCount: 2,
                outcome: 'succeeded',
                harness: 'dsh',
                runtime: 'acp',
                taskText: '重试写天气文档',
                spawnedAt: 730,
                completedAt: 740,
                returned: true,
                completionStatus: 'ok',
                resultPreview: `${artifact}，909 字节`,
                live: true,
                derived: false
              },
              {
                key: codexKey,
                parentKey: 'agent:main:root',
                step: 3,
                logicalStep: 2,
                attempt: 1,
                attemptCount: 1,
                outcome: 'succeeded',
                harness: 'codex',
                runtime: 'acp',
                taskText: `只读检查 ${artifact}`,
                spawnedAt: 750,
                completedAt: 760,
                returned: true,
                completionStatus: 'ok',
                resultPreview: '检查通过',
                live: false,
                derived: true
              }
            ],
            handoffs: [{ fromKey: liveKey, toKey: codexKey, artifact }]
          }
        ],
        derivedSessions: [
          {
            agentId: 'main',
            key: failedKey,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '先写天气文档',
            status: 'done',
            derived: true,
            acp: { agent: 'dsh' },
            lastAssistantMessage: {
              text: '文件未能创建，因此没有写入字节数。',
              timestamp: 720
            },
            updatedAt: 720
          },
          {
            agentId: 'main',
            key: codexKey,
            parentSessionKey: 'agent:main:root',
            spawnedBy: 'agent:main:root',
            spawnDepth: 1,
            label: '只读检查',
            status: 'done',
            derived: true,
            acp: { agent: 'codex' },
            lastAssistantMessage: { text: '检查通过', timestamp: 760 },
            updatedAt: 760
          }
        ]
      }
    })
    await ticks()
    const html = serialize(res.root)
    assert(
      html.includes('步骤 1 · 尝试 1/2') &&
        html.includes('步骤 1 · 尝试 2/2') &&
        html.includes('步骤 2'),
      '两次 DSH 显示为步骤 1 的尝试 1/2，Codex 是步骤 2'
    )
    assert(html.includes('点线=任务接力'), '图例显示任务接力')
    assert(html.includes('交付物：最近天气.md'), '接力线标注交付物文件名')
    assertEq(
      nodesByClass(res.root, 'workflow-edge-handoff').length,
      1,
      '存在一条交付物接力线'
    )
    assert(
      nodesByClass(res.root, 'workflow-edge-handoff').every((node) =>
        /\sH\s+-?[\d.]+\s*$/.test(String(node.props.d ?? ''))
      ),
      '接力点线也以水平段收尾'
    )
    assertEq(nodesByClass(res.root, 'workflow-terminal').length, 1, '关联图有结果汇总终点盒')
    assert(
      textOf(nodesByClass(res.root, 'workflow-terminal')[0]).includes('已返回 3 / 3'),
      '全部返回时终点盒显示 3/3'
    )
    assertEq(nodesByClass(res.root, 'workflow-edge-label').length, 1, '存在一个接力线标签')
    assertEq(
      nodesByClass(res.root, 'workflow-node-outcome-badge').length,
      1,
      '未达成节点有独立结果徽标'
    )
    assertEq(
      nodesByClass(res.root, 'workflow-node-outcome-failed').length,
      1,
      '未达成节点有独立边框样式'
    )
    const graphNodes = [...walk(res.root)].filter((node) =>
      classTokens(node).includes('workflow-node')
    )
    const styleOf = (node) => {
      const style = node?.props?.style
      if (!style) return {}
      if (typeof style === 'string') {
        return Object.fromEntries(
          style
            .split(';')
            .map((part) => part.split(':'))
            .filter((parts) => parts.length >= 2)
            .map(([name, ...value]) => [name.trim(), value.join(':').trim()])
        )
      }
      return style
    }
    const topOf = (node) => Number.parseFloat(styleOf(node).top ?? '0') || 0
    const failedNode = graphNodes
      .find((node) => textOf(node).includes('先写天气文档'))
    assert(failedNode, '找到未达成的 DSH 节点')
    const failedStatus = [...walk(failedNode)].find((node) =>
      classTokens(node).includes('workflow-node-status')
    )
    assert(failedStatus && textOf(failedStatus).trim() === '已完成', '运行状态仍显示已完成')
    const failedBadge = [...walk(failedNode)].find((node) =>
      classTokens(node).includes('workflow-node-outcome-badge')
    )
    assert(
      failedBadge && textOf(failedBadge).includes('结果未达成'),
      '任务结果显示结果未达成'
    )
    const liveNode = graphNodes.find((node) => textOf(node).includes('重试写天气文档'))
    assert(liveNode, '找到成功的 DSH 节点')
    const codexNode = graphNodes.find((node) => textOf(node).includes('只读检查'))
    const rootNode = graphNodes.find((node) => textOf(node).includes('DSH 写天气后 Codex 检查'))
    assert(codexNode && rootNode, '找到 Codex 与 main 节点')
    assert(
      Math.abs(topOf(rootNode) - topOf(liveNode)) < 0.01 &&
        topOf(failedNode) < topOf(liveNode) &&
        topOf(liveNode) < topOf(codexNode),
      'main 垂直居中在三个子节点的中间节点同高'
    )
    assert(
      String(liveNode.props['aria-label'] ?? '').includes('交付物接力'),
      '节点工具提示包含交付物接力'
    )
    liveNode.props.onClick()
    await ticks()
    const detailPanel = () =>
      [...walk(res.root)].find(
        (node) =>
          classTokens(node).includes('workflow-detail') && textOf(node).includes('执行详情')
      )
    const liveDetail = serialize(detailPanel())
    assert(
      liveDetail.includes('交付物接力') && liveDetail.includes('Codex'),
      '执行详情显示交付物接力目标'
    )
    failedNode.props.onClick()
    await ticks()
    const detailHtml = serialize(detailPanel())
    assert(
      detailHtml.includes('运行状态') &&
        detailHtml.includes('任务结果') &&
        detailHtml.includes('未达成'),
      '详情区分运行状态与任务结果'
    )
    const onlyActiveBtn = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('只看运行中')
    )
    assert(onlyActiveBtn, '存在只看运行中按钮')
    onlyActiveBtn.props.onClick()
    await ticks()
    assert(!serialize(res.root).includes('先写天气文档'), '只看运行中隐藏未达成节点')
    const failedFilter = [...walk(res.root)].find(
      (node) =>
        node.tag === 'label' &&
        classTokens(node).includes('workflow-filter-item') &&
        textOf(node).includes('结果未达成')
    )
    assert(failedFilter, '存在结果未达成筛选')
    const failedInput = [...walk(failedFilter)].find((node) => node.tag === 'input')
    assert(failedInput, '结果未达成筛选有输入框')
    failedInput.checked = true
    const handler = failedInput.listeners?.change?.[0] ?? failedInput.props.onChange
    assert(typeof handler === 'function', '结果未达成筛选绑定 change')
    handler({ target: { checked: true, value: failedInput.props.value ?? 'failed' } })
    await ticks()
    const filteredHtml = serialize(res.root)
    assert(filteredHtml.includes('先写天气文档'), '结果未达成筛选能显示未达成节点')
    assert(!filteredHtml.includes('只读检查'), '结果未达成筛选隐藏成功节点')
    const allStatesBtn = [...walk(res.root)].find(
      (node) => node.tag === 'button' && textOf(node).includes('全选')
    )
    assert(allStatesBtn, '存在全选按钮')
    allStatesBtn.props.onClick()
    await ticks()
    assert(serialize(res.root).includes('只读检查'), '全选恢复成功节点')
  } finally {
    res.app.unmount()
  }
  return '未达成/尝试分组/交付物接力（挂载行为）✓'
})

function buttonsInFooter(node, inside = false, out = []) {
  const cls = typeof node?.props?.class === 'string' ? node.props.class : ''
  const nowInside = inside || cls.split(/\s+/).includes('modal-footer')
  if (node?.tag === 'button' && nowInside) out.push(node)
  for (const child of node?.children ?? []) buttonsInFooter(child, nowInside, out)
  return out
}

function reAddDir(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((n) => n.endsWith('.vue')).map((n) => join(dir, n))
}

await r.check('U59', '错误提示统一可关闭：DismissibleAlert 带 ✕，页面级 alert-danger 不得再写裸元素', async () => {
  const componentSrc = readFileSync(join(repoRoot, 'src/views/components/DismissibleAlert.vue'), 'utf8')
  assert(
    componentSrc.includes('title="关闭"') &&
      componentSrc.includes('aria-label="关闭"') &&
      componentSrc.includes("emit('dismiss')"),
    'DismissibleAlert 必须渲染带 title/aria-label 的关闭按钮并 emit dismiss'
  )
  const allowRaw = new Set([
    'src/views/components/DiagnosticErrorBar.vue',
    'src/views/voice/VoicePage.vue',
    'src/views/components/ApprovalDialog.vue',
    'src/views/components/ModelPickerModal.vue',
    'src/views/components/PluginDetailDialog.vue',
    'src/views/components/UserAgreementModal.vue',
    'src/views/agents/AgentConnectWizard.vue'
  ])
  const vueFiles = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.vue')) vueFiles.push(full)
    }
  }
  walk(join(repoRoot, 'src'))
  walk(join(repoRoot, 'plugins'))
  const offenders = vueFiles
    .filter((full) => !allowRaw.has(full.slice(repoRoot.length + 1).replace(/\\/g, '/')))
    .filter((full) => readFileSync(full, 'utf8').includes('class="alert alert-danger'))
    .map((full) => full.slice(repoRoot.length + 1))
  assertEq(offenders.length, 0, '以下页面仍用裸 alert-danger（应改用 DismissibleAlert）：' + offenders.join('; '))
  const character = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(
    /<DismissibleAlert[\s\S]{0,200}?v-if="chatChannelsError"[\s\S]{0,200}?@dismiss="chatChannelsError = ''"/.test(character),
    '聊天渠道错误条必须可关闭'
  )
  assert(
    character.includes("上次读取聊天渠道失败，请点击「重新检查」重试。"),
    '关闭聊天渠道错误后要保留「读取失败」占位，不能伪装成没有渠道'
  )
  assert(
    character.includes('chatChannelsLoading && !chatChannels.length'),
    '聊天渠道首次读取中必须显示加载态，不能在 IPC 返回前误报「上次读取失败」'
  )
  return '统一关闭按钮 + 页面级错误条治理通过'
})

await r.check('U60', 'DismissibleAlert 真挂载：页面错误条点 ✕ 后清除调用方错误态', async () => {
  setIpc({
    'work:context:snapshot': {
      ok: false,
      error: { code: 'DB_ERROR', message: '读取上下文失败' }
    }
  })
  const bundle = compileVuePage(resolvePage('PLUGIN_UI_WORK/ContextPage.vue'), 'ui-context-error-close', {
    routerStub: stubs.routerStub,
    realComponents: ['DismissibleAlert.vue']
  })
  const mod = await import(pathToFileURL(bundle).href)
  const res = await mountPage(mod.default, { api })
  if (res.mountError) throw new Error('挂载异常: ' + res.mountError.message)
  assert(res.html.includes('读取上下文失败'), '页面渲染错误条')
  const walk = (node, out = []) => {
    if (node?.tag === 'button') out.push(node)
    for (const child of node?.children ?? []) walk(child, out)
    return out
  }
  const close = walk(res.root).find((button) =>
    (button.children ?? []).some((child) => child.tag === '#text' && String(child.text ?? '').trim() === '✕')
  )
  assert(close, 'DismissibleAlert 渲染 ✕ 关闭按钮')
  assertEq(close.props?.title, '关闭', '关闭按钮 title 可读')
  assertEq(close.props?.['aria-label'], '关闭', '关闭按钮 aria-label 可读')
  close.props?.onClick?.()
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert(!serialize(res.root).includes('读取上下文失败'), '点 ✕ 后错误条消失')
  res.app.unmount()
  return '真实组件关闭交互 ✓'
})

await r.check('U61', '大肥鱼页展示对话内语音状态：关闭/不可用时提示原因并给语音页入口', async () => {
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  assert(
    pageSrc.includes("window.api.fish.voice.openclaw.status()"),
    '角色页必须读取 OpenClaw 对话内语音状态（不能只看 TTS/QQ 渠道）'
  )
  assert(
    pageSrc.includes('const conversationVoiceReady') &&
      pageSrc.includes('<span class="k">对话内语音</span>'),
    '连接自检必须展示「对话内语音」就绪位'
  )
  assert(
    pageSrc.includes('对话内语音（OpenClaw）当前关闭：QQ 里她只会回文字'),
    '对话内语音关闭时必须在互动区展示提示'
  )
  assert(
    pageSrc.includes('对话内语音已开启，但当前不可用'),
    '已开启但通道不可用时必须展示原因'
  )
  assert(
    pageSrc.includes('当前通道：{{ conversationVoiceChannelLabel }}'),
    '生效后要展示当前通道'
  )
  assert(
    pageSrc.includes("bridge: '火山本地桥接（Agent Plan Key）'"),
    'OpenClaw bridge 通道要有中文标签（不能显示裸 bridge）'
  )
  return '对话内语音状态/提示/入口 ✓'
})

await r.check('U62', '大肥鱼页语音条目标状态：无 QQ openid 时入口禁用并提示先发 QQ 消息', async () => {
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  assert(
    pageSrc.includes('window.api.character.voice.targetStatus()'),
    '角色页必须读取 QQ 语音条目标状态（不能只看 TTS/渠道）'
  )
  assert(
    pageSrc.includes(':disabled="busy || !status.enabled || !voiceTarget.ready"'),
    '没有 QQ 私聊 openid 时「发一条语音」必须禁用'
  )
  assert(
    pageSrc.includes('还没有发现 QQ 私聊 openid') && pageSrc.includes('重新检查'),
    '缺 openid 时必须给出可执行提示与重新检查入口'
  )
  assert(
    !pageSrc.includes('语音条没发出去（已降级文字）'),
    '手动测试按钮失败文案不得再谎称已降级文字'
  )
  assert(
    pageSrc.includes('<template v-if="!voiceSendReady">'),
    '「需要 TTS/QQ 渠道」提示必须是独立 v-if 分支，不能挂到新增的 v-if 上导致语音就绪时误显示'
  )
  return '目标状态/禁用/提示/文案 ✓'
})

await r.check('U63', 'Codex 宠物包 UI：导入自动启用、启用/关闭、取消、删除与重置刷新', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  function findButton(root, text) {
    for (const node of walk(root)) {
      if (node.tag !== 'button') continue
      const label = [...walk(node)].map((child) => child.text ?? '').join('')
      if (label.includes(text)) return node
    }
    return null
  }
  const flushTicks = async (n = 12) => {
    for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  function findCardToggle(root, title) {
    for (const node of walk(root)) {
      if (node.tag !== 'section') continue
      if (!String(node.props?.class ?? '').includes('collapsible-card')) continue
      const heading = [...walk(node)]
        .filter((child) => child.tag === 'h3')
        .map((child) => [...walk(child)].map((leaf) => leaf.text ?? '').join(''))
        .join('')
      if (!heading.includes(title)) continue
      return [...walk(node)].find((child) =>
        String(child.props?.class ?? '').includes('collapsible-toggle')
      )
    }
    return null
  }
  const packRows = (root) =>
    [...walk(root)]
      .filter(
        (node) =>
          node.tag === 'div' && String(node.props?.class ?? '').includes('pet-pack-row')
      )
      .map((row) => [...walk(row)].map((node) => node.text ?? '').join(''))
  const packAlpha = {
    id: 'alpha',
    displayName: 'Alpha Pet',
    description: '测试包 A',
    spriteVersionNumber: 1,
    spritesheetPath: 'spritesheet.png',
    bytes: 1024,
    importedAt: 1,
    author: '测试作者'
  }
  const packBeta = {
    id: 'beta',
    displayName: 'Beta Pet',
    description: '测试包 B',
    spriteVersionNumber: 2,
    spritesheetPath: 'spritesheet.webp',
    bytes: 2048,
    importedAt: 2,
    author: '测试作者'
  }
  let packs = [packAlpha, packBeta]
  let activeId = null
  let cancelImport = false
  const handlers = { onEvent: null }
  const calls = []
  const packApi = {
    list: async () => {
      calls.push({ name: 'list' })
      return { packs, activeId }
    },
    import: async (mode) => {
      calls.push({ name: 'import', mode })
      if (cancelImport) return { canceled: true }
      activeId = packAlpha.id
      return { pack: packAlpha, packs, activeId }
    },
    select: async (id) => {
      calls.push({ name: 'select', id })
      activeId = id
      return { packs, activeId }
    },
    remove: async (id) => {
      calls.push({ name: 'remove', id })
      packs = packs.filter((pack) => pack.id !== id)
      if (activeId === id) activeId = null
      return { packs, activeId }
    }
  }
  const asyncStub = async () => ({})
  const character = new Proxy(
    {
      onEvent: (cb) => {
        handlers.onEvent = cb
        return () => {}
      },
      status: async () => ({
        enabled: true,
        ready: true,
        storeReady: true,
        agentReady: true,
        gatewayReady: true,
        obsidianReady: true,
        qqReady: false,
        ttsReady: false,
        sttReady: false,
        memorySearchReady: false,
        chatGen: 0
      }),
      state: async () => ({
        stage: 0,
        familiarity: 0,
        intimacy: 0,
        mood: '平静',
        addressForm: '你',
        streakDays: 0
      }),
      settings: {
        get: async () => ({
          relationship: { address: '你', mode: 'companion', taboo: [] },
          proactive: { enabled: false },
          safety: { ageConfirmed: true },
          memory: { autoEnabled: false },
          voice: {},
          pet: {}
        }),
        set: async () => ({})
      },
      chat: { onStream: () => () => {} },
      knowledge: {
        status: async () => ({
          vaultPath: '/vault',
          vaultExists: true,
          obsidianEnabled: true,
          index: { chunkCount: 0, noteCount: 0 },
          characterNotes: 0,
          searchable: false,
          reasons: [],
          warnings: []
        })
      },
      memory: { list: async () => ({ diaries: [], relations: [] }) },
      pet: {
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => ({
            states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
            emotions: []
          }),
          previewSlot: async () => null
        },
        pack: packApi
      },
      stickers: { list: async () => [], preview: async () => null },
      chatChannels: { list: async () => [] },
      content: {
        overview: async () => ({
          topics: [],
          lineGroups: [],
          builtinTopicCount: 0,
          userTopicCount: 0,
          userLineCount: 0
        })
      },
      contentLibrary: { list: async () => [], overrides: async () => ({ kinds: {} }) },
      pack: {}
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop]
        return asyncStub
      }
    }
  )
  const pageApi = {
    character,
    obsidian: { openVault: async () => ({ ok: true }) }
  }
  const bundle = compileVuePage('src/character/CharacterPage.vue', 'ui-character-codex-pack', {
    routerStub: writeStubs().routerStub,
    realComponents: ['ConfirmDialog.vue', 'CollapsibleCard.vue'],
    stubRelativeVue: true
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const mounted = await mountPage(pageMod.default, { api: pageApi, flush: 30 })
  if (mounted.mountError) throw new Error('角色页挂载异常: ' + mounted.mountError.message)
  await flushTicks(12)
  assert(calls.some((call) => call.name === 'list'), '挂载时读取宠物包列表')
  const toggle = findCardToggle(mounted.root, '桌宠形象')
  assert(toggle, '桌宠形象卡存在')
  toggle.props.onClick()
  await flushTicks(8)

  const importFolder = findButton(mounted.root, '导入宠物包文件夹')
  assert(importFolder, '有导入宠物包文件夹入口')
  importFolder.props.onClick()
  await flushTicks(16)
  assert(calls.some((call) => call.name === 'import' && call.mode === 'folder'), '文件夹导入调 import(folder)')
  assert(serialize(mounted.root).includes('已启用'), '导入后自动启用')
  assert(serialize(mounted.root).includes('Alpha Pet'), '导入后列表刷新')

  const importFile = findButton(mounted.root, '导入 pet.json')
  assert(importFile, '有导入 pet.json 入口')
  importFile.props.onClick()
  await flushTicks(16)
  assert(calls.some((call) => call.name === 'import' && call.mode === 'file'), '文件导入调 import(file)')

  const beforeCancel = calls.filter((call) => call.name === 'import').length
  cancelImport = true
  findButton(mounted.root, '导入宠物包文件夹').props.onClick()
  await flushTicks(16)
  cancelImport = false
  assertEq(
    calls.filter((call) => call.name === 'import').length,
    beforeCancel + 1,
    '取消对话框仍调用 import，但结果被忽略'
  )
  assert(serialize(mounted.root).includes('关闭 Codex 宠物包'), '取消导入不改变已启用状态')

  const builtin = findButton(mounted.root, '关闭 Codex 宠物包')
  assert(builtin, '启用后有「关闭 Codex 宠物包」入口')
  builtin.props.onClick()
  await flushTicks(16)
  assert(calls.some((call) => call.name === 'select' && call.id === null), '关闭调 select(null)')

  const enableButtons = [...walk(mounted.root)].filter((node) => {
    if (node.tag !== 'button') return false
    const label = [...walk(node)].map((child) => child.text ?? '').join('')
    return label.includes('启用')
  })
  assert(enableButtons.length >= 1, '列表有启用按钮')
  enableButtons[enableButtons.length - 1].props.onClick()
  await flushTicks(16)
  assert(calls.some((call) => call.name === 'select' && call.id), '启用调 select(id)')

  const betaRow = [...walk(mounted.root)].find((node) => {
    if (node.tag !== 'div') return false
    if (!String(node.props?.class ?? '').includes('pet-pack-row')) return false
    return [...walk(node)].some((child) => child.text === 'Beta Pet')
  })
  assert(betaRow, 'Beta 宠物包行存在')
  const deleteButton = findButton(betaRow, '删除')
  assert(deleteButton, 'Beta 行有删除按钮')
  deleteButton.props.onClick()
  await flushTicks(8)
  assert(serialize(mounted.root).includes('删除 Codex 宠物包'), '删除先弹确认框')
  const modal = [...walk(mounted.root)].find((node) =>
    String(node.props?.class ?? '').includes('modal-card')
  )
  assert(modal, '确认框存在')
  const confirm = findButton(modal, '删除')
  assert(confirm, '确认框有删除按钮')
  confirm.props.onClick()
  await flushTicks(16)
  assert(calls.some((call) => call.name === 'remove' && call.id === 'beta'), '确认后调 remove(beta)')
  await waitFor(() => packRows(mounted.root).every((text) => !text.includes('Beta Pet')), {
    timeout: 2000,
    label: 'U63 删除后列表移除 Beta'
  })
  assert(packRows(mounted.root).some((text) => text.includes('Alpha Pet')), '其它包保留')
  packs = []
  activeId = null
  handlers.onEvent?.({ type: 'reset', payload: { scope: 'all' }, at: Date.now() })
  await waitFor(() => packRows(mounted.root).length === 0, {
    timeout: 2000,
    label: 'U63 重置后列表为空'
  })
  mounted.app?.unmount()
  await flushTicks(4)
  return '宠物包 UI 导入/取消/启用/关闭/删除/重置刷新 ✓'
})

const result = r.toJSON({})

const ok = printResult(result)
writeJson(__dirname + '/accept-result-ui.json', result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
