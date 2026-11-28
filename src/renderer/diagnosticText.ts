// src/renderer/diagnosticText.ts —— 「复制诊断信息」文案的唯一生成处（纯函数，可验收）
//
// 为什么单独抽出来：按钮点击在 Vue 组件里，但「哪些字段能进剪贴板」是安全契约——
// 只允许 版本 / 时间 / 错误码 / traceId / runId。**不拼 message、不拼 details**：
// message 可能含会话正文/笔记原文，details 可能含落盘路径；用户把这段贴给客服或群里时
// 这些都不该跟着出去。纯函数让 test/trace-id.accept.mjs 用真源码断言，不必渲染 UI。

export interface DiagnosticCopyInput {
  /** 应用版本（如 5.0.0）；拿不到时显示 unknown */
  version?: string
  /** 失败时刻（ms 时间戳或已格式化字符串） */
  time?: number | string
  /** 错误码（来自信封 error.code，渲染端只按它分支） */
  code?: string
  /** 主进程分配的追踪号 */
  traceId?: string
  /** 关联 runId（有则带） */
  runId?: string
}

/**
 * 单字段白名单：版本/错误码/追踪号都是程序生成的 token，正常只含字母数字与 `._:-`。
 * 含空白、斜杠、反斜杠、引号等一律判为不可外发（防路径/正文顺着 id 字段混出去）。
 * 时间戳的 ISO 形态（`2026-11-28T10:00:00.000Z`）也落在这个字符集里。
 */
export function safeDiagnosticValue(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  return /^[A-Za-z0-9._:+ -]+$/.test(trimmed) ? trimmed : undefined
}

/** 时间：数字按 ISO 输出；字符串只接受白名单形态；都拿不到时 unknown */
function formatTime(time: number | string | undefined): string {
  if (typeof time === 'number' && Number.isFinite(time)) {
    try {
      return new Date(time).toISOString()
    } catch {
      return 'unknown'
    }
  }
  return safeDiagnosticValue(time, 40) ?? 'unknown'
}

/**
 * 复制内容 = 版本 + 时间 + 错误码 + traceId（+ runId，有则带）。
 *
 * 固定文本、固定字段顺序，便于客服/开发照着 grep；不含任何自由文本。
 */
export function buildDiagnosticText(input: DiagnosticCopyInput): string {
  const version = safeDiagnosticValue(input.version) ?? 'unknown'
  const time = formatTime(input.time)
  const code = safeDiagnosticValue(input.code) ?? 'UNKNOWN'
  const traceId = safeDiagnosticValue(input.traceId)
  const runId = safeDiagnosticValue(input.runId)
  const lines = [
    'Umi Claw 诊断信息',
    `版本：${version}`,
    `时间：${time}`,
    `错误码：${code}`,
    `traceId：${traceId ?? '（无）'}`
  ]
  // 「有则带」：没有 runId 就不占一行，避免让人误以为这次一定有 run
  if (runId) lines.push(`runId：${runId}`)
  return lines.join('\n')
}
