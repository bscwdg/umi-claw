// scripts/probe-gateway-usage.mjs —— 可复跑网关 usage 探针（PLAN-5.0-AI P1-0）
//
// 为什么需要：PLAN 附录 A 的探针证据不能只活在临时文件里。这个脚本把三组探针
// （非流式 / 流式无参数 / 流式 include_usage）固化成可复跑命令，用于 Phase 1 验收
// 和后续回归；不进 `npm run accept`（accept 必须零外部依赖、零网关）。
//
// 用法：
//   node scripts/probe-gateway-usage.mjs
//   node scripts/probe-gateway-usage.mjs --agent feiyu --out data/tmp/gateway-usage.json
//
// 环境变量：UMI_GATEWAY_URL（默认 http://127.0.0.1:3213）、UMI_GATEWAY_TOKEN
// （默认与应用一致的公共固定 token）、UMI_GATEWAY_AGENT（默认 feiyu）。
// 只读探针：不写业务数据；token 不打印、不落盘。

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const DEFAULT_TOKEN = 'https://github.com/bscwdg/umi-claw'

function parseArgs(argv) {
  const out = {
    url: process.env.UMI_GATEWAY_URL || 'http://127.0.0.1:3213',
    token: process.env.UMI_GATEWAY_TOKEN || DEFAULT_TOKEN,
    agent: process.env.UMI_GATEWAY_AGENT || 'feiyu',
    out: '',
    timeoutMs: 120_000
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--url') out.url = argv[++i] ?? out.url
    else if (arg === '--token') out.token = argv[++i] ?? out.token
    else if (arg === '--agent') out.agent = argv[++i] ?? out.agent
    else if (arg === '--out') out.out = argv[++i] ?? ''
    else if (arg === '--timeout-ms') out.timeoutMs = Number(argv[++i]) || out.timeoutMs
  }
  out.url = out.url.replace(/\/+$/, '')
  return out
}

function withTimeout(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, done: () => clearTimeout(timer) }
}

function headers(token) {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`
  }
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input = Number(usage.prompt_tokens)
  const output = Number(usage.completion_tokens)
  const total = Number(usage.total_tokens)
  return {
    prompt_tokens: Number.isFinite(input) ? input : null,
    completion_tokens: Number.isFinite(output) ? output : null,
    total_tokens: Number.isFinite(total) ? total : null,
    cached_tokens: Number.isFinite(Number(usage.cached_tokens)) ? Number(usage.cached_tokens) : null
  }
}

/** 解析 SSE：返回文本、usage 帧数、最后一个 usage/model */
async function consumeSse(body, timeoutMs) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  const started = Date.now()
  let buffer = ''
  let text = ''
  let model = null
  let usage = null
  let usageHits = 0
  let frames = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        frames += 1
        let frame
        try {
          frame = JSON.parse(payload)
        } catch {
          continue
        }
        if (frame?.model) model = String(frame.model)
        if (frame?.usage) {
          usageHits += 1
          usage = frame.usage
        }
        const delta = frame?.choices?.[0]?.delta?.content
        if (typeof delta === 'string') text += delta
      }
      if (Date.now() - started > timeoutMs) throw new Error('SSE 读取超时')
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* 忽略 */
    }
  }
  return { text, model, usage, usageHits, frames, ms: Date.now() - started }
}

async function post(config, body, timeoutMs) {
  const timer = withTimeout(timeoutMs)
  const started = Date.now()
  try {
    const res = await fetch(`${config.url}/v1/chat/completions`, {
      method: 'POST',
      headers: headers(config.token),
      body: JSON.stringify(body),
      signal: timer.signal
    })
    if (!res.ok) {
      const raw = await res.text().catch(() => '')
      return { ok: false, status: res.status, ms: Date.now() - started, error: raw.slice(0, 500) }
    }
    return { ok: true, status: res.status, ms: Date.now() - started, res }
  } catch (e) {
    return { ok: false, status: null, ms: Date.now() - started, error: e?.message ?? String(e) }
  } finally {
    timer.done()
  }
}

async function probeNonStream(config) {
  const body = {
    model: `openclaw/${config.agent}`,
    messages: [{ role: 'user', content: '用一句话回答：1+1 等于几？' }],
    stream: false
  }
  const response = await post(config, body, config.timeoutMs)
  if (!response.ok) return response
  try {
    const json = await response.res.json()
    return {
      ok: true,
      status: response.status,
      ms: response.ms,
      model: typeof json?.model === 'string' ? json.model : null,
      usage: summarizeUsage(json?.usage),
      text: String(json?.choices?.[0]?.message?.content ?? '').slice(0, 200)
    }
  } catch (e) {
    return { ok: false, status: response.status, ms: response.ms, error: `解析响应失败：${e?.message ?? e}` }
  }
}

async function probeStream(config, includeUsage) {
  const body = {
    model: `openclaw/${config.agent}`,
    messages: [{ role: 'user', content: '用一句话回答：1+1 等于几？' }],
    stream: true
  }
  if (includeUsage) body.stream_options = { include_usage: true }
  const response = await post(config, body, config.timeoutMs)
  if (!response.ok) return response
  try {
    const parsed = await consumeSse(response.res.body, config.timeoutMs)
    return {
      ok: true,
      status: response.status,
      ms: response.ms,
      model: parsed.model,
      usage: summarizeUsage(parsed.usage),
      usageHits: parsed.usageHits,
      frames: parsed.frames,
      textLength: parsed.text.length
    }
  } catch (e) {
    return { ok: false, status: response.status, ms: response.ms, error: `解析 SSE 失败：${e?.message ?? e}` }
  }
}

function printSummary(report) {
  console.log(`gateway: ${report.baseUrl}  agent: ${report.agent}`)
  for (const key of ['nonStream', 'streamNoUsage', 'streamIncludeUsage']) {
    const item = report[key]
    if (!item) continue
    const usage = item.usage ? `usage=${item.usage.total_tokens}` : 'usage=null'
    const extra = item.usageHits === undefined ? '' : ` frames=${item.frames} usageHits=${item.usageHits}`
    console.log(`- ${key}: ok=${item.ok} status=${item.status} ${usage}${extra}${item.error ? ` error=${item.error}` : ''}`)
  }
  console.log('')
  console.log('判定：')
  console.log(`- 非流式 usage 非零：${report.nonStream?.usage?.total_tokens > 0 ? 'PASS' : 'FAIL'}`)
  console.log(`- 流式无参数 usage：${report.streamNoUsage?.usageHits === 0 ? '无 usage（预期）' : '有 usage'}`)
  console.log(
    `- 流式 include_usage：${report.streamIncludeUsage?.usage?.total_tokens > 0 ? 'PASS' : 'FAIL'}`
  )
}

async function main() {
  const config = parseArgs(process.argv.slice(2))
  const report = {
    at: new Date().toISOString(),
    baseUrl: config.url,
    agent: config.agent,
    nonStream: null,
    streamNoUsage: null,
    streamIncludeUsage: null
  }
  report.nonStream = await probeNonStream(config)
  report.streamNoUsage = await probeStream(config, false)
  report.streamIncludeUsage = await probeStream(config, true)
  printSummary(report)
  if (config.out) {
    const target = resolve(config.out)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(`\n报告已写入：${target}`)
  }
  const failed =
    !report.nonStream?.ok ||
    !report.streamNoUsage?.ok ||
    !report.streamIncludeUsage?.ok ||
    !(report.streamIncludeUsage?.usage?.total_tokens > 0)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error(`探针自身异常：${e?.stack ?? e}`)
  process.exit(1)
})
