// electron/main/ipc/host/approvals.ts —— 审批面 IPC（pending / allow-once / deny / gate 开关）
//
// 为什么单独一个 registrar：审批面是"用户做安全决定"的入口，必须和埋点/诊断等
// 宿主能力分开，做参数校验 + 信封 + 只支持 allow-once/deny（不做永久放行）。
// 优先走常驻审批路由（services/approvalRoute，真正能被 OpenClaw 投递）；路由未连接时
// 回退 CLI 只读查询（approvalClient），保证页面不白屏、但明确提示路由未连接。

import type { ErrorCode } from '../../services/errors'
import type { ApprovalClient, ApprovalDecision } from '../../services/approvalClient'
import type { ApprovalRoute } from '../../services/approvalRoute'
import { withTracedIpc, type HostIpcRegistrar } from './types'

export const APPROVAL_CHANNELS = {
  list: 'approvals:list',
  resolve: 'approvals:resolve',
  status: 'approvals:status',
  setGate: 'approvals:set-gate'
} as const

export interface ApprovalIpcDeps {
  client: ApprovalClient
  route?: ApprovalRoute
  /** 写 openclaw.json 启用/停用 umi-approval（启用前 IPC 会先检查 route.connected） */
  setGate?: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } }

const DECISIONS: ApprovalDecision[] = ['allow-once', 'deny']

function fail(code: ErrorCode, message: string): Envelope<never> {
  return { ok: false, error: { code, message } }
}

export function registerApprovalIpc(ipc: HostIpcRegistrar, deps: ApprovalIpcDeps): void {
  // trace：审批面的 fail() 信封在 IPC 出口统一补 traceId（排障时能和通知/日志对号）
  ipc = withTracedIpc(ipc)

  const routeStatus = () => deps.route?.status() ?? { connected: false, connId: '', pending: 0, lastError: '' }

  ipc.handle(APPROVAL_CHANNELS.status, () => {
    const gate = deps.client.gateStatus()
    const status = routeStatus()
    return { ok: true, data: { ...gate, routeConnected: status.connected, routeLastError: status.lastError, pending: status.pending } }
  })

  ipc.handle(APPROVAL_CHANNELS.list, async () => {
    const status = routeStatus()
    if (deps.route && status.connected) {
      return { ok: true, data: { approvals: deps.route.list(), source: 'route' } }
    }
    const result = await deps.client.list()
    if (result.ok) return { ok: true, data: { approvals: result.approvals, source: 'cli' } }
    const code: ErrorCode = result.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : 'DB_ERROR'
    return fail(code, result.message)
  })

  ipc.handle(APPROVAL_CHANNELS.resolve, async (_event, payload: { id?: unknown; decision?: unknown }) => {
    const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
    const decision = payload?.decision
    if (!id) return fail('VALIDATION_ERROR', '缺少审批 id')
    if (typeof decision !== 'string' || !DECISIONS.includes(decision as ApprovalDecision)) {
      return fail('VALIDATION_ERROR', 'decision 只支持 allow-once / deny')
    }
    const status = routeStatus()
    if (deps.route && status.connected) {
      const result = await deps.route.resolve(id, decision as ApprovalDecision)
      return result.ok ? { ok: true, data: { resolved: true } } : fail('DB_ERROR', result.message ?? '审批提交失败')
    }
    const result = await deps.client.resolve(id, decision as ApprovalDecision)
    return result.ok ? { ok: true, data: { resolved: true } } : fail('DB_ERROR', result.message)
  })

  ipc.handle(APPROVAL_CHANNELS.setGate, async (_event, payload: { enabled?: unknown }) => {
    if (typeof payload?.enabled !== 'boolean') return fail('VALIDATION_ERROR', 'enabled 必须是布尔值')
    if (!deps.setGate) return fail('DB_ERROR', '审批闸门配置入口未启用')
    if (payload.enabled && !routeStatus().connected) {
      // 没有常驻路由时启用会让危险调用被 no-approval-route 立即拒绝
      return fail('DB_ERROR', '审批路由未连接（网关未运行或仍在启动），不能启用审批闸门')
    }
    // 停用前把当前 pending 全部拒绝，避免停用后仍挂着永远不会被处理的审批
    if (!payload.enabled && deps.route?.status().connected) {
      for (const item of deps.route.list()) await deps.route.resolve(item.id, 'deny').catch(() => undefined)
    }
    const result = await deps.setGate(payload.enabled)
    if (!result.ok) return fail('DB_ERROR', result.message ?? '更新审批闸门失败')
    // 只有网关 health 确认插件已加载，才算启用成功（防"配置开、实际没拦"）
    if (payload.enabled && deps.route) {
      const loaded = await deps.route.checkGateLoaded()
      if (!loaded) return fail('DB_ERROR', '配置已写入，但网关未确认 umi-approval 已加载；请重启网关后重试')
    }
    return { ok: true, data: { enabled: payload.enabled } }
  })
}