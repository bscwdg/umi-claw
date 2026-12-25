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
  /** 需要改网关配置/网关 env 的 harness（如 Claude/Codex）用停启网关包装 runInit；不传则原样直跑（DSH 不变） */
  prepareRun?: (action: () => Promise<TResult>) => Promise<TResult>
}

/** 初始化按钮文案按 label 泛化：DSH 保持简短「初始化 DSH / 重新初始化 DSH」，其它显示自身 label */
export function acpHarnessButtonText(
  agent: { id: string; label: string; harness?: { initialized?: boolean } | null },
  busy = false
): string {
  if (busy) return '初始化中…'
  const label = typeof agent.label === 'string' ? agent.label.trim() : ''
  const shortName = agent.id === 'dsh' ? 'DSH' : label || agent.id
  return agent.harness?.initialized ? `重新初始化 ${shortName}` : `初始化 ${shortName}`
}

/** 是否有任一 harness 正在初始化（需要停启网关的初始化串行执行，按钮据此全局互斥防并发 stop/start 竞争） */
export function anyHarnessInitBusy(busyMap: Record<string, boolean | undefined>): boolean {
  return Object.values(busyMap ?? {}).some(Boolean)
}

/** 应用内一键安装按钮文案（安装过程可能持续数分钟） */
export function acpInstallButtonText(busy = false): string {
  return busy ? '安装中…' : '一键安装'
}

/** harness 模型行文本：provider 可缺省，model 存在时不再因缺 provider 误显「未配置」 */
export function formatHarnessModelText(h: {
  model?: string | null
  provider?: string | null
}): string {
  const model = typeof h.model === 'string' ? h.model.trim() : ''
  if (!model) return '未配置'
  const provider = typeof h.provider === 'string' ? h.provider.trim() : ''
  return provider ? `${provider}/${model}` : model
}

/** 向导内展示初始化失败的具体原因：优先本次初始化返回的失败消息，其次读刷新后的 harness.error */
export function formatHarnessInitFailure(
  initResult: { ok: boolean; message: string } | null | undefined,
  harnessError?: string | null
): string {
  const initMessage = initResult && !initResult.ok ? (initResult.message ?? '').trim() : ''
  const detail = initMessage || (typeof harnessError === 'string' ? harnessError.trim() : '')
  return detail
    ? `初始化未通过：${detail}`
    : '初始化未通过：请查看页面顶部的具体原因，或重试登录/修正配置。'
}

export async function executeAcpHarnessInit<
  TStatus,
  TResult extends { ok: boolean; message: string; status: TStatus }
>(deps: AcpHarnessInitFlowDeps<TStatus, TResult>): Promise<{ ok: boolean; message: string }> {
  deps.onBusyChange?.(true)
  deps.setBannerError('')
  if (deps.pendingHint) deps.toast(deps.pendingHint, 'info')
  try {
    const result = await (deps.prepareRun ? deps.prepareRun(() => deps.runInit()) : deps.runInit())
    const target = deps.findTarget()
    if (target) target.harness = result.status
    if (result.ok) {
      deps.toast(result.message, 'success')
      try {
        await deps.reloadStatus()
      } catch {
        /* 成功后的状态刷新失败不改写初始化已成功的结论与提示 */
      }
      return { ok: true, message: result.message }
    } else {
      deps.setBannerError(result.message)
      deps.toast(result.message, 'warning')
      return { ok: false, message: result.message }
    }
  } catch (value) {
    const message = deps.formatError(value)
    deps.setBannerError(message)
    deps.toast(message, 'error')
    return { ok: false, message }
  } finally {
    deps.onBusyChange?.(false)
  }
}

export interface AcpInstallFlowDeps<
  TStatus,
  TResult extends { ok: boolean; message: string; status?: TStatus }
> {
  runInstall: () => Promise<TResult>
  applyStatus: (status: TStatus | undefined) => void
  reloadStatus: () => Promise<void>
  setBannerError: (message: string) => void
  toast: (message: string, kind: 'success' | 'warning' | 'error' | 'info') => void
  formatError: (value: unknown) => string
  onBusyChange?: (busy: boolean) => void
  pendingHint?: string
}

/** 一键安装流程：结果带 status 直接替换，否则刷新；失败保留按钮并展示服务端原因，busy 必复位 */
export async function executeAcpInstall<
  TStatus,
  TResult extends { ok: boolean; message: string; status?: TStatus }
>(deps: AcpInstallFlowDeps<TStatus, TResult>): Promise<{ ok: boolean; message: string }> {
  deps.onBusyChange?.(true)
  deps.setBannerError('')
  if (deps.pendingHint) deps.toast(deps.pendingHint, 'info')
  try {
    const result = await deps.runInstall()
    deps.applyStatus(result.status)
    if (!result.status) {
      try {
        await deps.reloadStatus()
      } catch {
        /* 状态刷新失败不改写安装结果 */
      }
    }
    if (result.ok) {
      deps.toast(result.message, 'success')
    } else {
      deps.setBannerError(result.message)
      deps.toast(result.message, 'warning')
    }
    return { ok: result.ok, message: result.message }
  } catch (value) {
    const message = deps.formatError(value)
    deps.setBannerError(message)
    deps.toast(message, 'error')
    return { ok: false, message }
  } finally {
    deps.onBusyChange?.(false)
  }
}
