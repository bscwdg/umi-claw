// src/views/agents/acpHarnessInit.ts —— ACP harness 初始化的界面流程（依赖注入纯函数）
//
// 为什么抽出来：失败时不能立刻 loadAcpStatus 覆盖刚返回的 harness 状态（loadAcpStatus 会清空
// acpError 并用旧 detect 结果整体替换 acpStatus，把首次超时的真实根因冲掉）。这个分支约束此前
// 只靠静态正则断言容易假绿；抽成纯流程函数后，验收可直接注入 spy 断言「失败 0 次 reload、
// 保留 result.status、横幅写入 message、busy 必定复位」，组件只负责绑定状态。

export interface AcpHarnessInitTarget<TStatus> {
  harness?: TStatus
}

export interface AcpHarnessInitFlowDeps<
  TStatus,
  TResult extends { ok: boolean; message: string; status: TStatus }
> {
  runInit: () => Promise<TResult>
  findTarget: () => AcpHarnessInitTarget<TStatus> | undefined
  reloadStatus: () => Promise<void>
  setBannerError: (message: string) => void
  toast: (message: string, kind: 'success' | 'warning' | 'error' | 'info') => void
  formatError: (value: unknown) => string
  onBusyChange?: (busy: boolean) => void
  /** 进入初始化时的等待提示（冷启动 + 写后校验可能超过 1 分钟）；空串不弹 */
  pendingHint?: string
}

export async function executeAcpHarnessInit<
  TStatus,
  TResult extends { ok: boolean; message: string; status: TStatus }
>(deps: AcpHarnessInitFlowDeps<TStatus, TResult>): Promise<void> {
  deps.onBusyChange?.(true)
  deps.setBannerError('')
  if (deps.pendingHint) deps.toast(deps.pendingHint, 'info')
  try {
    const result = await deps.runInit()
    const target = deps.findTarget()
    if (target) target.harness = result.status
    if (result.ok) {
      deps.toast(result.message, 'success')
      try {
        await deps.reloadStatus()
      } catch {
        /* 成功后的状态刷新失败不改写初始化已成功的结论与提示 */
      }
    } else {
      deps.setBannerError(result.message)
      deps.toast(result.message, 'warning')
    }
  } catch (value) {
    const message = deps.formatError(value)
    deps.setBannerError(message)
    deps.toast(message, 'error')
  } finally {
    deps.onBusyChange?.(false)
  }
}
