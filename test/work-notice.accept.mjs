// test/work-notice.accept.mjs —— 工作须知（插件自有闸门）验收
//
// 背景：应用「用户协议」与工作「须知」是两份不同作用域的文档——
//   应用协议 = 宿主单源 consent（不同意整个应用不能用，启动网关前硬闸门）；
//   工作须知 = work 插件自有状态（只门禁工作区，撤销不碰网关/应用协议）。
// 本套件锁住：状态读写、键名隔离、IPC/preload/UI 接线、向导不再承担协议、应用协议仍在。
//
// 打真源码：esbuild 把 plugins/work/domain/noticeManager.ts 打成临时 ESM 后 import，
// 用内存 fake app_meta 注入（不建库、不连 DB），纯 Node 可跑。
//
// 用法：node test/work-notice.accept.mjs

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('plugins/work/domain/noticeManager.ts', 'work-notice-manager.mjs')).href)
const { createWorkNoticeManager, WORK_NOTICE_META } = mod
const runtimeMod = await import(
  pathToFileURL(bundleEntry('plugins/work/domain/noticeGate.ts', 'work-notice-gate.mjs')).href
)
const { createNoticeGatedAutoTasks } = runtimeMod

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')

/** 内存版 app_meta（模拟 work 插件库；metaSet(null) 与真库一致：upsert 成 NULL，不删行） */
function makeDb(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    async metaGet(key) {
      return map.has(key) ? map.get(key) : null
    },
    async metaSet(key, value) {
      map.set(key, value)
      return { changes: 1 }
    },
    _dump: () => Object.fromEntries(map)
  }
}

const r = new Recorder('工作须知（插件自有闸门，仅门禁工作区）')

// ── W1 空库未同意；grant 落库；幂等保留首次时间 ──
await r.check('W1', 'status 空库=未同意；grant 落库可回读；重复同意保留首次时间', async () => {
  const db = makeDb()
  let clock = 1000
  const mgr = createWorkNoticeManager({ database: db, now: () => clock })
  const s0 = await mgr.status()
  assertEq(s0.agreed, false, '空库应未同意（老用户升级首次进工作区会弹一次）')
  assertEq(s0.agreedAt, null, '空库无同意时间')

  const g = await mgr.grant()
  assertEq(g.agreed, true, 'grant 返回已同意')
  assertEq(g.agreedAt, 1000, '首次时间 = now')
  const s1 = await mgr.status()
  assertEq(s1.agreed, true, '落库后可读回')
  assertEq(s1.agreedAt, 1000, '时间已持久化')

  clock = 5000
  const g2 = await mgr.grant()
  assertEq(g2.agreedAt, 1000, '重复同意保留首次时间（与 consent 服务同口径）')
  assertEq(WORK_NOTICE_META.AGREED_AT, 'work_notice_agreed_at', '键名固定')
  return '空库未同意 → grant → 幂等 ✓'
})

// ── W2 revoke 清记录（工作区立即不可用；不碰应用协议/网关） ──
await r.check('W2', 'revoke 清记录；撤销后 status=未同意', async () => {
  const db = makeDb()
  const mgr = createWorkNoticeManager({ database: db, now: () => 9 })
  await mgr.grant()
  assertEq((await mgr.status()).agreed, true, '前置：已同意')
  const rv = await mgr.revoke()
  assertEq(rv.agreed, false, '撤销返回未同意')
  const s = await mgr.status()
  assertEq(s.agreed, false, '撤销后未同意')
  assertEq(s.agreedAt, null, '撤销后无时间')
  // 真库 metaSet(null) 是 upsert 成 NULL（不是删行）：断言值语义，而不是键不存在
  assertEq(await db.metaGet('work_notice_agreed_at'), null, '记录被清成 NULL（与真库 metaSet 语义一致）')
  return 'revoke 清记录 ✓'
})

// ── W3 键名隔离：不复用应用协议的迁移源 wizard_consent ──
await r.check('W3', '键名隔离：只写 work_notice_agreed_at，绝不复用 wizard_consent', async () => {
  const db = makeDb()
  const mgr = createWorkNoticeManager({ database: db, now: () => 1 })
  await mgr.grant()
  const dump = db._dump()
  assert('work_notice_agreed_at' in dump, '只写工作须知键')
  assert(!('wizard_consent' in dump) && !('wizard_consent_at' in dump), '不得写应用协议迁移源键（否则宿主迁移会误读）')

  const src = read('plugins/work/domain/noticeManager.ts')
  // 注释里可以解释「为什么不复用」，代码里不得出现该键
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert(!/wizard_consent/.test(code), 'noticeManager 代码不得引用 wizard_consent（注释解释不算）')
  return '键名与宿主 consent 完全隔离 ✓'
})

// ── W4 IPC 接线：work:notice:status|grant|revoke + deps.notice ──
await r.check('W4', 'IPC 接线：work:notice:* 三通道注册，WorkIpcDeps 含 notice', async () => {
  const src = read('plugins/work/main/ipc/work.ts')
  for (const ch of ['work:notice:status', 'work:notice:grant', 'work:notice:revoke']) {
    assert(src.includes(`'${ch}'`), `缺通道 ${ch}`)
  }
  assert(/notice:\s*WorkNoticeManager/.test(src), 'WorkIpcDeps 应声明 notice: WorkNoticeManager')
  assert(/WORK_NOTICE_CHANNELS\.(status|grant|revoke)/.test(src), '应注册 notice 三通道 handler')
  assert(/notice\s*\}/.test(src) || /notice,/.test(src), 'registerWorkIpc 应解构 notice')
  return 'IPC 三通道 + deps 接线 ✓'
})

// ── W5 preload 桥面：api.work.notice.* 与 IPC 通道一致 ──
await r.check('W5', 'preload 桥面：api.work.notice.status/grant/revoke 与 IPC 通道名一致', async () => {
  const pre = read('electron/preload/index.ts')
  for (const ch of ['work:notice:status', 'work:notice:grant', 'work:notice:revoke']) {
    assert(pre.includes(`'${ch}'`), `preload 缺 ${ch}`)
  }
  assert(/notice:\s*\{/.test(pre), 'preload 应有 work.notice 命名空间')
  return 'preload 桥面对齐 ✓'
})

// ── W6 门禁接线：renderer 贡献内容区插槽 + App 渲染 + 只挡 /work 且含风险提示 ──
await r.check('W6', '门禁接线：renderer 贡献 content.overlay、App 渲染插槽、遮罩只挡 /work 且含风险提示', async () => {
  const renderer = read('plugins/work/renderer.ts')
  assert(/'content\.overlay':\s*WorkNoticeGate/.test(renderer), 'work renderer 应贡献 content.overlay 遮罩')

  const app = read('src/App.vue')
  assert(/pluginSlots\['content\.overlay'\]/.test(app), 'App.vue 应在内容区渲染 content.overlay 插槽')
  assert(/class="content-view"/.test(app), 'App.vue 内容区应有稳定包裹层 .content-view（inert 作用点）')
  // A1：向导会写 work 数据，打开前必须先过「工作须知」（首启/同意协议两处共用同一守卫）
  assert(/await continueOnboardingIfAllowed\(\)/.test(app), 'App 首启/同意协议后应走统一向导守卫')
  assert(/api\.work\.notice\.status\(\)/.test(app), '向导守卫必须读工作须知状态')
  assert(/if \(!notice\?\.agreed\) return/.test(app), '未同意工作须知时不得打开向导')
  assert(/const consent = await api\.consent\.status\(\)/.test(app), '向导守卫必须同时判应用协议')
  assert(/if \(!consent\.consent\) return/.test(app), '应用协议撤销后不得打开向导')

  const setup = read('src/views/Setup.vue')
  assert(/window\.api\.work\.notice\.status\(\)/.test(setup), 'Setup「进入控制台」也必须先判工作须知')
  assert(/window\.api\.consent\.status\(\)/.test(setup), 'Setup「进入控制台」还必须判应用协议（向导入口一次判全）')

  const gate = read('plugins/work/ui/components/WorkNoticeGate.vue')
  assert(/startsWith\('\/work'\)/.test(gate), '遮罩只对 /work 路由生效（侧栏离开不受影响）')
  assert(/position:\s*fixed/.test(gate), '遮罩固定定位（不随内容滚动漂移）')
  assert(/left:\s*var\(--sidebar-w\)/.test(gate) && /top:\s*var\(--titlebar-h\)/.test(gate), '遮罩按侧栏/标题栏 token 贴内容区，不盖侧栏')
  assert(/if \(!noticeLoaded\.value\) return true/.test(gate), '状态未读到先挡住工作区（避免首帧可操作）')
  // inert 必须作用在稳定包裹层（.content-view），否则 transition(out-in) 换节点会漏
  assert(/querySelector\('\.content-view'\)/.test(gate), 'inert 作用在 App 稳定包裹层 .content-view')
  assert(/view as HTMLElement\)\.inert = on/.test(gate), '包裹层被设 inert（键盘/读屏不可穿透）')
  assert(/role="dialog"/.test(gate) && /aria-modal="true"/.test(gate), '遮罩具备 dialog 语义（读屏可感知）')
  assert(/正在读取工作须知状态/.test(gate) && /返回控制台/.test(gate), '加载态可离开工作区（不锁死应用）')
  assert(/openWizard\(\)/.test(gate) && /isOnboardingCompleted\(\)/.test(gate), '同意须知后接续首启向导')
  assert(/consentGranted\.value/.test(gate), '接续向导前必须仍持有应用协议同意')

  // 遮罩定位依赖的布局 token 必须真实存在（否则 left:auto，左侧可操作）
  const style = read('src/assets/style.css')
  assert(/--sidebar-w:\s*\d+px/.test(style), '--sidebar-w 布局 token 必须存在')
  assert(/--titlebar-h:\s*\d+px/.test(style), '--titlebar-h 布局 token 必须存在')
  assert(gate.includes('风险提示'), '遮罩必须含风险提示段')
  assert(gate.includes('请勿上传或粘贴'), '风险提示含“请勿上传内部/保密资料”')
  assert(gate.includes('服务商可能留存'), '风险提示含服务商留存说明')
  assert(gate.includes('其官网'), '风险提示含“到官网查看服务商协议”')
  assert(gate.includes('返回控制台'), '未同意时可返回控制台（不锁死应用）')
  assert(gate.includes('我已阅读并同意本工作须知'), '未同意时提供勾选同意')

  const composable = read('plugins/work/ui/composables/useWorkNoticeGate.ts')
  assert(/workApi\(\)\.notice\.status\(\)/.test(composable), '状态读 work:notice:status')
  assert(/workApi\(\)\.notice\.grant\(\)/.test(composable), '同意写 work:notice:grant')
  assert(/workApi\(\)\.notice\.revoke\(\)/.test(composable), '撤销写 work:notice:revoke')
  return '遮罩/插槽/通道接线 ✓'
})

// ── W7 向导不再承担协议；设置页卡改为工作须知 ──
await r.check('W7', '向导不再展示协议页；工作设置卡改为「工作须知」并撤销走插件通道', async () => {
  const wizard = read('src/views/components/WizardModal.vue')
  assert(!/id:\s*'consent'/.test(wizard), '向导不得再有 consent 步骤')
  assert(!wizard.includes('隐私说明'), '向导不得再出现「隐私说明」步')
  assert(!wizard.includes('我已阅读并同意上述说明'), '向导不得再展示协议勾选')
  assert(!wizard.includes('window.api.consent'), '向导不得再读写宿主 consent（应用协议只由宿主弹窗负责）')

  const page = read('plugins/work/ui/pages/SettingsPage.vue')
  assert(page.includes('工作须知'), '设置页应有「工作须知」卡')
  assert(!/撤销用户协议/.test(page), '设置页不得再出现「撤销用户协议」（应用协议入口在关于页）')
  assert(/workApi\(\)\.notice\.revoke\(\)/.test(read('plugins/work/ui/composables/useWorkNoticeGate.ts')), '撤销走 notice 通道')

  // 应用协议只由宿主 consent:* / 宿主弹窗负责：插件侧写通道已删（防止绕过宿主弹窗）
  const workIpc = read('plugins/work/main/ipc/work.ts')
  const preload = read('electron/preload/index.ts')
  for (const legacy of ['work:wizard:grantConsent', 'work:wizard:revokeConsent', 'work:wizard:ensureConsent']) {
    assert(!workIpc.includes(`'${legacy}'`), `插件不得再注册应用协议写通道 ${legacy}`)
    assert(!preload.includes(`'${legacy}'`), `preload 不得再暴露应用协议写通道 ${legacy}`)
  }

  // 向导先 complete（manager 校验应用协议）再写第一条待办（防止无同意先落 work 数据）
  const completeAt = wizard.indexOf('work.wizard.complete()')
  const todoAt = wizard.indexOf('work.todos.create(')
  assert(completeAt > 0 && todoAt > 0 && completeAt < todoAt, '向导应先 complete 再写待办（应用协议前置）')
  return '向导去协议页 + 设置卡改须知 + 插件侧写通道已删 ✓'
})

// ── W8 应用协议仍在：宿主单源 consent 未被本次改造动摇 ──
await r.check('W8', '应用协议仍在：UserAgreementModal 保留阻断式「用户协议」，宿主 consent 单源未动', async () => {
  const modal = read('src/views/components/UserAgreementModal.vue')
  assert(modal.includes('用户协议'), '弹窗标题保留「用户协议」')
  assert(modal.includes('我已阅读并同意本用户协议'), '勾选文案明确同意「本用户协议」')
  assert(modal.includes('同意后才能使用本应用'), '阻断式口径保留（不同意不能用应用）')
  assert(!modal.includes('不是整库'), '工作专属承诺已移出应用协议（放到工作须知）')

  const host = read('electron/main/index.ts')
  assert(/createConsentService/.test(host), '宿主 consent 服务仍在')
  assert(/registerConsentIpc/.test(host), '宿主 consent 通道仍注册')
  assert(/consent:\s*consent\s*\?\?\s*undefined/.test(read('plugins/work/main.ts')), 'work 仍把宿主 consent 透传给向导（应用协议不受影响）')
  const manifest = JSON.parse(read('plugins/work/plugin.json'))
  assert(manifest.inject.includes('consent'), 'work 仍声明 consent 注入（向导完成前置仍受应用协议约束）')
  return '应用协议与宿主单源保持 ✓'
})

// ── W9 自动任务门禁（行为级）：未同意/读失败不发外发、不调模型；同意才放行 ──
await r.check('W9', '自动任务门禁（行为级）：未同意时不外发/不自动生成/不总结，同意后各放行一次', async () => {
  const calls = { pusher: 0, draft: 0, summary: 0 }
  const deps = {
    pusher: async () => { calls.pusher += 1; return { ok: true } },
    generateDailyDraft: async () => { calls.draft += 1; return { status: 'generated', reportId: 'r1' } },
    summarizeDaily: async () => {
      calls.summary += 1
      return { status: 'done', date: '2026-12-01', proposed: 1 }
    }
  }
  const noticeOf = (mode) => ({
    async status() {
      if (mode === 'throw') throw new Error('db down')
      return { agreed: mode === 'agreed', agreedAt: mode === 'agreed' ? 123 : null, revokedAt: null }
    }
  })
  const dest = { channel: 'feishu', target: 't1' }

  // 未同意：三处都必须短路，零调用
  let gated = createNoticeGatedAutoTasks(noticeOf('denied'), deps)
  assertEq((await gated.pusher('report', { title: 'x', body: 'y' }, dest)).ok, false, '未同意外发应被跳过')
  assertEq((await gated.generateDailyDraft()).status, 'error', '未同意自动生成应被跳过')
  assertEq((await gated.summarizeDaily()).status, 'skipped', '未同意当日总结应被跳过')
  assertEq(calls.pusher + calls.draft + calls.summary, 0, '未同意时三处依赖零调用')

  // 读状态抛错：按未同意（宁严勿松）
  gated = createNoticeGatedAutoTasks(noticeOf('throw'), deps)
  await gated.pusher('report', { title: 'x', body: 'y' }, dest)
  await gated.generateDailyDraft()
  await gated.summarizeDaily()
  assertEq(calls.pusher + calls.draft + calls.summary, 0, '读失败按未同意，仍零调用')

  // 同意后：三处各放行一次（证明不是一刀切屏蔽）
  gated = createNoticeGatedAutoTasks(noticeOf('agreed'), deps)
  assertEq((await gated.pusher('report', { title: 'x', body: 'y' }, dest)).ok, true, '同意后外发放行')
  assertEq((await gated.generateDailyDraft()).status, 'generated', '同意后自动生成放行')
  assertEq((await gated.summarizeDaily()).status, 'done', '同意后当日总结放行')
  assertEq(calls.pusher, 1, 'pusher 恰一次')
  assertEq(calls.draft, 1, '自动生成恰一次')
  assertEq(calls.summary, 1, '当日总结恰一次')

  // runtime 必须使用该门禁件注入（不得内联重建、不得先调后用）
  const runtime = read('plugins/work/domain/runtime.ts')
  assert(/createNoticeGatedAutoTasks\(notice,/.test(runtime), 'runtime 应构造门禁件')
  assert(/pusher:\s*autoTasks\.pusher/.test(runtime), 'reminder.pusher 必须走门禁件')
  assert(/generateDailyDraft:\s*autoTasks\.generateDailyDraft/.test(runtime), '日报自动生成必须走门禁件')
  assert(/summarizeDaily:\s*autoTasks\.summarizeDaily/.test(runtime), '当日总结必须走门禁件')
  assert(!/pusher:\s*async/.test(runtime), '不得内联重建 pusher（防止「先外发后判」写法）')
  return '自动任务（模型/外发）门禁行为级通过；本地通知不经过该门禁 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-work-notice.json'), result)
console.log('结果已写入 test/accept-result-work-notice.json')
process.exit(ok ? 0 : 1)
