// test/plugin-openclaw-stream.accept.mjs —— B 事件流 RPC：第三方 openclaw.stream
//
// S1 宿主适配器：start/poll/cancel 把 AsyncIterator 拆成 JSON 分片；result 元数据；token 隔离。
// S2 服务桥：start/poll/cancel 允许，裸 stream 仍拒绝（handle 过不了 RPC）。
// S3 子进程代理：createChildRuntime 真跑插件 activate→invoke→stream，经 service RPC 组装 iterator。
//
// 用法：node test/plugin-openclaw-stream.accept.mjs

import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson } from './_lib.mjs'

const svcMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/openclawService.ts', 'c-openclaw-stream.mjs')).href
)
const bridgeMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginServiceBridge.ts', 'c-service-bridge.mjs')).href
)
const childMod = await import(
  pathToFileURL(bundleEntry('electron/main/kernel/pluginProcessChild.ts', 'c-plugin-child.mjs')).href
)
const r = new Recorder('plugin-openclaw-stream')

function fakeGateway() {
  const state = { cancelled: 0 }
  const handle = {
    iterator: (async function* () {
      yield 'a'
      yield 'b'
    })(),
    result: Promise.resolve({ text: 'ab', chunks: 2, aborted: false }),
    cancel: () => {
      state.cancelled++
    }
  }
  return { state, gateway: { createChatStream: () => handle } }
}

async function drain(adapter, token, max = 10) {
  const values = []
  for (let i = 0; i < max; i++) {
    const poll = await adapter.pollStream(token, 50)
    if (poll.done) return { values, result: poll.result }
    if (poll.waiting) continue
    values.push(poll.value)
  }
  throw new Error('poll 未在预算内结束')
}

await r.check('S1', '宿主适配器：分片/result/cancel/token 隔离', async () => {
  const { state, gateway } = fakeGateway()
  const adapter = svcMod.createOpenClawService(() => gateway, 'p1', true)
  const { token } = await adapter.startStream({ conversationKey: 'x' })
  assert(typeof token === 'string' && token.length > 10, '返回 token')
  const { values, result } = await drain(adapter, token)
  assertDeepEq(values, ['a', 'b'], '分片顺序')
  assertDeepEq(result, { text: 'ab', chunks: 2, aborted: false }, 'result 元数据')

  const missing = await (async () => {
    try {
      await adapter.pollStream(token, 10)
      return ''
    } catch (e) {
      return e.message
    }
  })()
  assert(/流不存在/.test(missing), '完成后 token 作废')

  const second = await adapter.startStream({ conversationKey: 'x' })
  const other = svcMod.createOpenClawService(() => gateway, 'p2', true)
  const denied = await (async () => {
    try {
      await other.pollStream(second.token, 10)
      return ''
    } catch (e) {
      return e.message
    }
  })()
  assert(/不属于该插件/.test(denied), '跨插件 token 拒绝')
  assertDeepEq(await adapter.cancelStream(second.token), { cancelled: true }, '取消返回')
  assertEq(state.cancelled, 1, '调用底层 cancel')

  const builtin = svcMod.createOpenClawService(() => gateway, 'p', false)
  const bad = await (async () => {
    try {
      await builtin.startStream({})
      return ''
    } catch (e) {
      return e.message
    }
  })()
  assert(/只用于第三方/.test(bad), 'builtin 不走 startStream')
  return '宿主流适配器 ✓'
})

await r.check('S2', '服务桥：start/poll/cancel 允许，裸 stream 拒绝', async () => {
  const calls = []
  const bridge = bridgeMod.createPluginServiceBridge({
    broker: { check: () => ({ allowed: true, reason: 'test' }) },
    resolveService: () => ({
      startStream: async (input) => {
        calls.push(['start', input])
        return { token: 't' }
      },
      pollStream: async () => {
        calls.push(['poll'])
        return { done: false, value: 'v' }
      },
      cancelStream: async () => {
        calls.push(['cancel'])
        return { cancelled: true }
      },
      stream: () => {
        throw new Error('must not be reachable')
      }
    })
  })
  assertDeepEq(await bridge.call('p', 'openclaw', 'startStream', [{ conversationKey: 'x' }]), { token: 't' }, 'start 透传')
  assertDeepEq(await bridge.call('p', 'openclaw', 'pollStream', ['t']), { done: false, value: 'v' }, 'poll 透传')
  assertDeepEq(await bridge.call('p', 'openclaw', 'cancelStream', ['t']), { cancelled: true }, 'cancel 透传')
  const denied = await (async () => {
    try {
      await bridge.call('p', 'openclaw', 'stream', [{}])
      return ''
    } catch (e) {
      return e.message
    }
  })()
  assert(/不对第三方开放|未提供/.test(denied), '裸 stream 仍拒绝')
  assertEq(calls.length, 3, '只调了三个流方法')
  return '桥接允许/拒绝 ✓'
})

await r.check('S3', '子进程代理：start→poll→iterator/result 端到端', async () => {
  const sent = []
  let pollCount = 0
  let cancelled = 0
  const runtime = childMod.createChildRuntime({
    send: (message) => sent.push(message),
    loadMain: async () => ({
      activate(ctx) {
        ctx.registerIpc('go', async () => {
          const handle = await ctx.services.openclaw.stream({ conversationKey: 'conv:plugin:p:x' })
          const chunks = []
          for await (const chunk of handle.iterator) chunks.push(chunk)
          const result = await handle.result
          return { chunks, result }
        })
      }
    })
  })
  const serviceCount = () => sent.filter((m) => m.type === 'service').length
  const reply = (message, data, ok = true) =>
    runtime.handle({ type: 'service-result', id: message.id, ok, data })
  const loop = (async () => {
    for (let i = 0; i < 200; i++) {
      for (const message of sent.filter((m) => m.type === 'service' && !m.answered)) {
        message.answered = true
        if (message.method === 'startStream') reply(message, { token: 'tok-1' })
        else if (message.method === 'pollStream') {
          pollCount++
          if (pollCount === 1) reply(message, { done: false, value: 'a' })
          else if (pollCount === 2) reply(message, { done: false, value: 'b' })
          else reply(message, { done: true, result: { text: 'ab', chunks: 2, aborted: false } })
        } else if (message.method === 'cancelStream') {
          cancelled++
          reply(message, { cancelled: true })
        } else reply(message, {})
      }
      const result = sent.find((m) => m.type === 'result' && m.id === 1)
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error('等待 result 超时: ' + JSON.stringify(sent.slice(-20)))
  })()

  await runtime.handle({ type: 'init', pluginId: 'p', mainPath: 'unused', hostVersion: '1', services: ['openclaw'] })
  await runtime.handle({ type: 'activate' })
  await runtime.handle({ type: 'invoke', id: 1, method: 'go' })
  const result = await loop
  assertEq(result.ok, true, 'invoke 成功')
  assertDeepEq(result.data.chunks, ['a', 'b'], 'iterator 收到分片')
  assertDeepEq(result.data.result, { text: 'ab', chunks: 2, aborted: false }, 'result 元数据')
  assertEq(pollCount, 3, 'poll 次数')
  assertEq(cancelled, 0, '正常结束不 cancel')
  runtime.dispose()
  return '子进程端到端 ✓'
})

await r.check('S4', '会话键隔离 + 每插件上限 + cancel→aborted + 停用清理', async () => {
  const captured = []
  const { gateway } = fakeGateway()
  const wrapped = {
    createChatStream: (input) => {
      captured.push(input)
      return gateway.createChatStream()
    }
  }
  const adapter = svcMod.createOpenClawService(() => wrapped, 'p4', true)
  const first = await adapter.startStream({ projectId: 'proj-x', conversationKey: 'raw-key' })
  assertEq(captured[0].projectId, undefined, 'projectId 被剥离')
  assert(captured[0].conversationKey.startsWith('conv:plugin:p4:'), '会话键归一到插件命名空间')
  assertEq(captured[0].stream, true, '强制 stream=true')

  for (let i = 0; i < 3; i++) await adapter.startStream({ conversationKey: 'x' })
  const denied = await (async () => {
    try {
      await adapter.startStream({ conversationKey: 'x' })
      return ''
    } catch (e) {
      return e.message
    }
  })()
  assert(/并发流数量超限/.test(denied), '每插件 4 条上限')
  assertEq(svcMod.cancelOpenClawStreams('p4'), 4, '停用清理取消全部流')
  assertEq(svcMod.cancelOpenClawStreams('p4'), 0, '重复清理幂等')
  void first
  return '隔离/上限/清理 ✓'
})

await r.check('S5', 'cancel 后 result 以 aborted=true 结束（不抛流不存在）', async () => {
  const { state, gateway } = fakeGateway()
  const adapter = svcMod.createOpenClawService(() => gateway, 'p9', true)
  const { token } = await adapter.startStream({ conversationKey: 'x' })
  assertDeepEq(await adapter.cancelStream(token), { cancelled: true }, '取消成功')
  assertEq(state.cancelled, 1, '底层 cancel 被调')
  let result = null
  for (let i = 0; i < 20; i++) {
    const poll = await adapter.pollStream(token, 20)
    if (poll.done) {
      result = poll.result
      break
    }
  }
  assert(result, '取消后仍能读到 done')
  assertEq(result.aborted, true, '取消语义为 aborted=true')
  return '取消语义 ✓'
})

const out = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-openclaw-stream.json`, out)
const ok = printResult(out)
process.exit(ok ? 0 : 1)
