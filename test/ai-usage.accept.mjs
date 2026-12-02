// test/ai-usage.accept.mjs —— PLAN-5.0-AI P1-3：统一 usage 标准化
//
// 只打纯函数：网关 snake_case → AiUsage camelCase，缺失不伪造 0，source/scope/complete 可追踪。

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, writeJson, __dirname } from './_lib.mjs'

const mod = await import(pathToFileURL(bundleEntry('electron/main/services/aiUsage.ts', 'ai-usage.mjs')).href)
const { fromGatewayUsage } = mod

const r = new Recorder('PLAN-5.0-AI · AiUsage 标准化')

await r.check('A1', 'snake_case → camelCase；total 缺失时用 input+output 兜底；raw 保留', () => {
  const raw = {
    prompt_tokens: 17257,
    completion_tokens: 2,
    cached_tokens: 16384
  }
  const usage = fromGatewayUsage(raw, { source: 'stream-final-turn', model: 'openclaw/feiyu' })
  assertEq(usage.inputTokens, 17257, 'inputTokens')
  assertEq(usage.outputTokens, 2, 'outputTokens')
  assertEq(usage.totalTokens, 17259, 'totalTokens 缺失时求和')
  assertEq(usage.model, 'openclaw/feiyu', 'model 透传')
  assertEq(usage.source, 'stream-final-turn', 'source')
  assertEq(usage.scope, 'single-model-turn', 'scope 默认单次调用')
  assertEq(usage.complete, false, 'complete 默认 false')
  assertEq(usage.raw?.cached_tokens, 16384, 'raw 保留 cached_tokens')
  assert(usage.raw !== raw, 'raw 必须是副本，不能共享引用')
  return 'camelCase + 兜底 + raw ✓'
})

await r.check('A2', '原始 usage 缺失：不伪造 0，source/scope=unknown、complete=false、model 保留', () => {
  const usage = fromGatewayUsage(null, { source: 'stream-final-turn', model: 'openclaw/main' })
  assertEq(usage.inputTokens, null, 'inputTokens 缺失为 null')
  assertEq(usage.outputTokens, null, 'outputTokens 缺失为 null')
  assertEq(usage.totalTokens, null, 'totalTokens 缺失为 null')
  assertEq(usage.source, 'unknown', '缺 raw 时 source 必须是 unknown')
  assertEq(usage.scope, 'unknown', '缺 raw 时 scope 必须是 unknown')
  assertEq(usage.complete, false, 'complete=false')
  assertEq(usage.model, 'openclaw/main', 'model 仍保留')
  return '缺失显式 null ✓'
})

await r.check('A3', '非法 token 值：负数/NaN/字符串一律 null，不当 0', () => {
  const usage = fromGatewayUsage({
    prompt_tokens: -1,
    completion_tokens: Number.NaN,
    total_tokens: '99'
  })
  assertEq(usage.inputTokens, null, '负数 → null')
  assertEq(usage.outputTokens, null, 'NaN → null')
  assertEq(usage.totalTokens, null, '字符串 → null')
  return '非法值不伪造 ✓'
})

await r.check('A4', 'source/scope/complete 可按调用路径显式设置', () => {
  const nonStream = fromGatewayUsage(
    { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
    { source: 'non-stream-response', model: 'openclaw/main', scope: 'single-model-turn', complete: false }
  )
  assertEq(nonStream.source, 'non-stream-response', 'non-stream source')
  assertEq(nonStream.totalTokens, 11, 'total 原样')
  const agentRun = fromGatewayUsage(
    { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
    { source: 'stream-final-turn', scope: 'agent-run', complete: true }
  )
  assertEq(agentRun.scope, 'agent-run', 'scope 可显式设置')
  assertEq(agentRun.complete, true, 'complete 可显式设置')
  return '路径语义可设置 ✓'
})

await r.check('A5', '只缺 total 时求和；input/output 任一缺失则不硬凑 total', () => {
  const onlyBoth = fromGatewayUsage({ prompt_tokens: 3, completion_tokens: 4 })
  assertEq(onlyBoth.totalTokens, 7, '两项都有 → 求和')
  const onlyInput = fromGatewayUsage({ prompt_tokens: 3 })
  assertEq(onlyInput.totalTokens, null, '缺 output 不硬凑')
  return 'total 兜底边界 ✓'
})

await r.check('A6', '零值保留为 0（0 是合法值，不是缺失）', () => {
  const usage = fromGatewayUsage(
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { source: 'non-stream-response' }
  )
  assertEq(usage.inputTokens, 0, '0 保留')
  assertEq(usage.totalTokens, 0, '0 保留')
  assertDeepEq(usage.raw, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, 'raw 原样')
  return '0 ≠ 缺失 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-ai-usage.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
