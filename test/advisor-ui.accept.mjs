// test/advisor-ui.accept.mjs —— 顾问面板 store 层验收（渲染端状态机，打真 store.ts）
//
// 为什么需要这一套：`test/advisor.accept.mjs` 只打主进程（A1–A10），`test/ui.accept.mjs`
// 不含 AdvisorPanel，对 `plugins/marketing/ui/store.ts` 的顾问流状态机**零断言**。
// 2026-11-30 两轮对抗审查发现：①「停止早于 ask 返回」的迟到返回会覆盖新一轮 streamId
// （后者 chunk/done 被过滤、计时器永不停止）；②无 ask 入口守卫时连发两轮会把两路增量
// 写进同一条 assistant、并 abort 掉新一轮；③clearAdvisor 只清消息不复位生成态/计时。
// 这些缺陷只有 store 层跑得出来，因此在这里用真源码 + 假桥锁住：
//   U1 状态三态：PACKING → THINKING → 首个非空增量后清空；done 收口
//   U2 空 delta（usage/finish 帧）不清状态、不停表
//   U3 done 停表：无增量直接 done 也要停表并归零，1.3s 后不再增长（interval 未泄漏）
//   U4 abort-before-streamId：迟到 streamId 恰好 abort 一次、不复活生成态、只收尾自己那条
//   U5 致命顺序竞态：B 先回、A 后迟到 → A 只断自己，B 的增量继续被接受
//   U6 ask 入口守卫：生成中再发一轮必须 VALIDATION_ERROR，不插新消息、不动在途流
//   U7 clearAdvisor：清空消息并复位生成态与计时（独立于前序状态）
//   U8 过期 ask 失败：不写状态、不弹错（静默返回给调用方）
//
// 机制：esbuild 把真 store.ts 打成 ESM（vue/pinia external，落在仓库内 test/.tmp，
// 裸 import 解析到同一 node_modules → 与测试用同一 pinia 实例），用真 pinia 起 store，
// `window.api.marketing` 注入假桥（记录 ask/abort、可手动 resolve/reject/派发事件）。
//
// 用法：node test/advisor-ui.accept.mjs（npm run accept:advisor-ui）

import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  sleep,
  writeJson
} from './_lib.mjs'

const r = new Recorder('advisor-ui（顾问面板 store 状态机：状态三态 / 计时 / 停止竞态 / 入口守卫）')

const storePath = bundleEntry('plugins/marketing/ui/store.ts', 'advisor-ui-store.mjs', {
  externals: ['pinia', 'vue']
})

const piniaMod = await import('pinia')
const storeMod = await import(pathToFileURL(storePath).href)
const { createPinia, setActivePinia } = piniaMod
const { useMarketingStore } = storeMod

/** 假桥：可控的 ask 挂起队列 + 事件订阅 + abort 记录 */
function makeBridge() {
  const calls = { asks: [], aborts: [] }
  const pending = []
  const subs = { chunk: [], done: [], error: [] }
  const advisor = {
    ask(req) {
      calls.asks.push(req)
      return new Promise((resolve, reject) => pending.push({ resolve, reject, req }))
    },
    async abort(streamId) {
      calls.aborts.push(streamId)
      return { ok: true, data: { aborted: true } }
    },
    onChunk(handler) {
      subs.chunk.push(handler)
      return () => undefined
    },
    onDone(handler) {
      subs.done.push(handler)
      return () => undefined
    },
    onError(handler) {
      subs.error.push(handler)
      return () => undefined
    }
  }
  globalThis.window = { api: { marketing: { advisor } } }
  return {
    calls,
    pending,
    /** 当前最近一次 ask 在队列里的下标 */
    index() {
      return pending.length - 1
    },
    chunk(payload) {
      for (const handler of subs.chunk) handler(payload)
    },
    done(payload) {
      for (const handler of subs.done) handler(payload)
    },
    error(payload) {
      for (const handler of subs.error) handler(payload)
    },
    resolveAsk(index, streamId, pack = null) {
      const entry = pending[index]
      if (!entry) throw new Error(`没有第 ${index} 个挂起的 ask（当前 ${pending.length}）`)
      entry.resolve({ ok: true, data: { streamId, pack } })
    },
    rejectAsk(index, message = 'upstream failed') {
      const entry = pending[index]
      if (!entry) throw new Error(`没有第 ${index} 个挂起的 ask（当前 ${pending.length}）`)
      entry.reject(new Error(message))
    }
  }
}

/** 微任务冲刷：让 ask 的 await 链走完 */
async function flush(times = 3) {
  for (let i = 0; i < times; i++) await Promise.resolve()
  await sleep(0)
}

/** 断言某段调用必须以 VALIDATION_ERROR 拒绝（带超时：守卫缺失时调用会一直挂起，必须快速失败） */
async function assertRejectsWithValidation(fn, message) {
  try {
    await Promise.race([
      fn(),
      sleep(400).then(() => {
        throw new Error('__TIMEOUT__')
      })
    ])
  } catch (e) {
    if (e?.message === '__TIMEOUT__') throw new Error(`断言失败: ${message}（没有拒绝，调用一直挂起）`)
    assertEq(e?.code, 'VALIDATION_ERROR', message)
    return
  }
  throw new Error(`断言失败: ${message}（没有拒绝）`)
}

try {
  setActivePinia(createPinia())
  const bridge = makeBridge()
  const marketing = useMarketingStore()

  const lastAssistant = () => marketing.advisorMessages[marketing.advisorMessages.length - 1]

  /**
   * 每条断言前复位：某条失败时不要把「还在生成」的脏状态漏给下一条
   * （否则一个竞态失败会级联成入口守卫异常，掩盖真正的红点）
   */
  async function settle() {
    if (marketing.advisorStreaming) await marketing.stopAdvisor()
    marketing.clearAdvisor()
  }

  // ── U1 状态三态 ──
  await r.check('U1', '状态三态：PACKING → THINKING → 首个非空增量后清空；done 收口', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '客户嫌贵怎么回？')
    // ask 还没返回：状态必须是「正在整理商家资料」
    assertEq(lastAssistant().status, '正在整理商家资料…', 'ask 挂起时应显示整理资料')
    assertEq(marketing.advisorStreaming, true, 'ask 挂起时应处于生成中')
    await flush()
    assertEq(bridge.calls.asks.length, 1, '应发一次 advisor.ask')
    bridge.resolveAsk(bridge.index(), 's1')
    await flush()
    assertEq(lastAssistant().status, 'AI 正在思考…', '拿到 streamId 后应切到思考')
    bridge.chunk({ streamId: 's1', index: 0, delta: '先给结论：' })
    assertEq(lastAssistant().status, null, '首个非空增量应清空状态')
    assertEq(lastAssistant().content, '先给结论：', '增量应写入正文')
    bridge.done({ streamId: 's1', text: '先给结论：', aborted: false })
    await flush()
    assertEq(marketing.advisorStreaming, false, 'done 后应结束生成态')
    await asking
    return 'PACKING → THINKING → 清空，done 收口 ✓'
  })

  // ── U2 空 delta 不清状态、不停表 ──
  await r.check('U2', '空 delta（usage/finish 帧）不清状态、不停表', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '再问一个')
    await flush()
    bridge.resolveAsk(bridge.index(), 's2')
    await flush()
    assertEq(lastAssistant().status, 'AI 正在思考…', '空流之前应处于思考态')
    bridge.chunk({ streamId: 's2', index: 0, delta: '' })
    assertEq(lastAssistant().status, 'AI 正在思考…', '空 delta 不应清状态')
    await sleep(1200)
    assert(marketing.advisorElapsedSeconds >= 1, '空 delta 不应停表（应继续计时）')
    bridge.chunk({ streamId: 's2', index: 1, delta: '好' })
    assertEq(lastAssistant().status, null, '非空增量才清状态')
    bridge.done({ streamId: 's2', text: '好', aborted: false })
    await flush()
    await asking
    return '空 delta 保持思考态且继续计时 ✓'
  })

  // ── U3 done 停表（无增量路径） ──
  await r.check('U3', 'done 停表：无增量直接 done 也要停表并归零，1.3s 后不再增长', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '第三个问题')
    await flush()
    bridge.resolveAsk(bridge.index(), 's3')
    await flush()
    await sleep(1200)
    assert(marketing.advisorElapsedSeconds >= 1, '等待期间应已计时')
    bridge.done({ streamId: 's3', text: '', aborted: false })
    await flush()
    assertEq(marketing.advisorElapsedSeconds, 0, 'done 停表应立即归零')
    await sleep(1300)
    assertEq(marketing.advisorElapsedSeconds, 0, 'done 之后 1.3s 仍应保持 0（interval 未泄漏）')
    await asking
    return '无增量 done：停表 + 归零 + 不增长 ✓'
  })

  // ── U4 abort-before-streamId ──
  await r.check('U4', '停止早于 ask 返回：迟到 streamId 恰好 abort 一次、不复活生成态', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '第四个问题')
    await flush()
    const index = bridge.index()
    await marketing.stopAdvisor()
    assertEq(marketing.advisorStreaming, false, '停止后应立刻结束生成态')
    bridge.resolveAsk(index, 's4')
    await flush()
    assertEq(bridge.calls.aborts.filter((id) => id === 's4').length, 1, '迟到 streamId 应恰好 abort 一次')
    assertEq(marketing.advisorStreaming, false, '迟到返回不得把生成态复活')
    assertEq(lastAssistant().streaming, false, '自己那条气泡应收尾')
    assertEq(lastAssistant().aborted, true, '自己那条气泡应标记已中止')
    await asking
    return '迟到 streamId abort 恰 1 次，生成态保持结束 ✓'
  })

  // ── U5 致命顺序竞态：B 先回，A 后迟到 ──
  await r.check('U5', '竞态（致命顺序）：B 先回、A 后迟到 → A 只断自己，B 的流继续有效', async () => {
    await settle()
    const askingA = marketing.askAdvisor('probe-project', '问题 A')
    await flush()
    const aIndex = bridge.index()
    await marketing.stopAdvisor()
    const askingB = marketing.askAdvisor('probe-project', '问题 B')
    await flush()
    const bIndex = bridge.index()
    // B 先返回并开始吐字
    bridge.resolveAsk(bIndex, 'sb')
    await flush()
    bridge.chunk({ streamId: 'sb', index: 0, delta: 'B 的回答' })
    assertEq(lastAssistant().content, 'B 的回答', 'B 的增量应被接受')
    // A 迟到返回：只能断自己，不能覆盖 B 的 streamId
    bridge.resolveAsk(aIndex, 'sa')
    await flush()
    assertEq(bridge.calls.aborts.filter((id) => id === 'sa').length, 1, 'A 的迟到 streamId 应恰好 abort 一次')
    bridge.chunk({ streamId: 'sb', index: 1, delta: '（续）' })
    assertEq(lastAssistant().content, 'B 的回答（续）', 'A 迟到后 B 的后续增量仍须被接受')
    bridge.done({ streamId: 'sb', text: 'B 的回答（续）', aborted: false })
    await flush()
    assertEq(marketing.advisorStreaming, false, 'B done 后应结束生成态')
    await askingA
    await askingB
    return 'B 先回 + A 迟到：A 只断自己，B 增量不丢 ✓'
  })

  // ── U6 ask 入口守卫 ──
  await r.check('U6', 'ask 入口守卫：生成中再发一轮 → VALIDATION_ERROR，不插新消息、不动在途流', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '第五个问题')
    await flush()
    // 先记下**第一条** ask 的下标：守卫失效时第二条也会入队，
    // 收尾必须收第一条，否则 await asking 会永久挂起（失败变成挂死）
    const firstIndex = bridge.index()
    const countBefore = marketing.advisorMessages.length
    await assertRejectsWithValidation(
      () => marketing.askAdvisor('probe-project', '抢跑的问题'),
      '生成中再发一轮应被拒绝（避免两路增量写进同一条 assistant）'
    )
    assertEq(marketing.advisorMessages.length, countBefore, '被拒绝时不应插入新消息')
    // 收尾：停掉在途流（迟到返回走 stale 分支）
    await marketing.stopAdvisor()
    bridge.resolveAsk(firstIndex, 's6')
    await flush()
    await asking
    return '入口守卫生效（不插消息、不动在途流）✓'
  })

  // ── U7 clearAdvisor 独立复位 ──
  await r.check('U7', 'clearAdvisor：生成中清空也要复位生成态与计时（独立于前序状态）', async () => {
    await settle()
    const asking = marketing.askAdvisor('probe-project', '第六个问题')
    await flush()
    bridge.resolveAsk(bridge.index(), 's7')
    await flush()
    await sleep(1200)
    assert(marketing.advisorElapsedSeconds >= 1, '清空前应已计时（制造非零前提）')
    assertEq(marketing.advisorStreaming, true, '清空前应处于生成中')
    marketing.clearAdvisor()
    assertEq(marketing.advisorMessages.length, 0, '清空后不应残留消息')
    assertEq(marketing.advisorElapsedSeconds, 0, '清空后计时应归零')
    assertEq(marketing.advisorStreaming, false, '清空后不应仍是生成态')
    await flush()
    assertEq(marketing.advisorMessages.length, 0, '迟到返回不应把消息写回')
    await asking
    return '清空后消息/计时/生成态全部复位，迟到返回不写回 ✓'
  })

  // ── U8 过期 ask 失败静默 ──
  await r.check('U8', '过期 ask 失败：不写 error 状态、不抛给调用方（不再误弹「提问失败」）', async () => {
    await settle()
    const askingA = marketing.askAdvisor('probe-project', '问题 A2')
    await flush()
    const aIndex = bridge.index()
    await marketing.stopAdvisor()
    const askingB = marketing.askAdvisor('probe-project', '问题 B2')
    await flush()
    const bIndex = bridge.index()
    bridge.rejectAsk(aIndex, 'late failure')
    await flush()
    assertEq(marketing.advisorError, null, '过期失败不应写 error（否则会盖掉新一轮）')
    assertEq(lastAssistant().errorCode, null, '过期失败不应写到后一轮气泡')
    await askingA
    // B 正常收口
    bridge.resolveAsk(bIndex, 'sb2')
    await flush()
    bridge.chunk({ streamId: 'sb2', index: 0, delta: 'ok' })
    bridge.done({ streamId: 'sb2', text: 'ok', aborted: false })
    await flush()
    assertEq(marketing.advisorStreaming, false, 'B 应收口')
    await askingB
    return '过期失败静默返回，新一轮不受影响 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  r.check('SETUP', '脚本前置（store 打包与挂载）', () => {
    throw e
  })
}

const result = r.toJSON({ bundle: storePath })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-advisor-ui.json'), result)
console.log('结果已写入 test/accept-result-advisor-ui.json')
process.exit(ok ? 0 : 1)
