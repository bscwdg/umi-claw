// electron/main/services/telemetryBridge.ts —— 聊天首答埋点的单点桥
//
// 为什么用桥而不是给每个 GatewayClient 构造器加参数：gatewayClient 由宿主与插件各自
// 创建（都经同一工厂），把 TelemetryService 穿进去会改动 3 处调用面与契约；
// 桥只暴露「记一次首答」，宿主启动时注入 sink，没注入时是 no-op（纯 Node 可测）。
//
// 口径（对抗审查后修）：
//   - 只记第一次「非中止、非空」的成功调用；整个安装周期只记一次（靠 first-chat.json 去重）。
//   - 流式才有 TTFT（首个增量）；非流式只有总时长，ttftMs 留空，UI 不得再叫它 TTFT。

import type { TelemetryService } from './telemetry'

let sink: TelemetryService | null = null
/** 本进程内已经尝试记录过；跨进程靠 sink.hasFirstChat() 判断 */
let recordedThisRun = false

export function setTelemetrySink(service: TelemetryService | null): void {
  sink = service
  recordedThisRun = false
}

export function recordChatSuccess(info: {
  /** 流式：首个增量耗时；非流式不传（不要把总时长冒充 TTFT） */
  ttftMs?: number | null
  totalMs: number
  model?: string | null
  stream?: boolean
}): void {
  if (!sink || recordedThisRun) return
  recordedThisRun = true
  try {
    if (sink.hasFirstChat()) return
    sink.record('first_chat_success', {
      ttftMs: typeof info.ttftMs === 'number' ? Math.max(0, Math.round(info.ttftMs)) : undefined,
      totalMs: Math.max(0, Math.round(info.totalMs)),
      model: info.model ?? undefined,
      stream: info.stream === true
    })
  } catch {
    // 埋点失败不能影响聊天主路径
  }
}
