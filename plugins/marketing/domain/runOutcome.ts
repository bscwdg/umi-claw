// plugins/marketing/domain/runOutcome.ts —— 三路生成结果 → run 记录状态（纯函数，可测）
//
// 为什么单独抽：原先这段判定写在 `main/ipc/content.ts` 的 IIFE 里，且有个真实缺陷——
// 三路**全部失败**（rejected）时，`every(item => rejected || aborted)` 也为 true，
// 于是被记成 `cancelled`：生成记录显示「已取消」、errorCode 为空，UI 只对 `failed` 给重试按钮，
// 用户遇到整体失败时既看不到原因也没有重试入口（对抗审查 #4）。
//
// 语义：
//   - ok        ：全部 fulfilled 且都没 aborted
//   - cancelled ：全部 fulfilled 且**都** aborted（用户点停止）
//   - failed    ：其余（含任一 rejected；失败优先于中止）
//   - errorCode ：第一个 rejected 的 code（没有就 null）

export interface SettledStreamLike {
  status: 'fulfilled' | 'rejected'
  value?: { aborted?: boolean } | null
  reason?: { code?: string } | null
}

export interface GenerationOutcome {
  ok: boolean
  cancelled: boolean
  errorCode: string | null
}

export function deriveGenerationOutcome(settled: SettledStreamLike[]): GenerationOutcome {
  const list = Array.isArray(settled) ? settled : []
  const rejected = list.find((item) => item.status === 'rejected')
  if (rejected) {
    const code = typeof rejected.reason?.code === 'string' && rejected.reason.code ? rejected.reason.code : null
    return { ok: false, cancelled: false, errorCode: code }
  }
  if (list.length > 0 && list.every((item) => item.status === 'fulfilled' && item.value?.aborted === true)) {
    return { ok: false, cancelled: true, errorCode: null }
  }
  return { ok: true, cancelled: false, errorCode: null }
}
