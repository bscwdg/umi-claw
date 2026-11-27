// electron/main/ipc/host/approvals.ts —— 审批面 IPC（pending 列表 / 批准 / 拒绝）
//
// 为什么单独一个 registrar：审批面是"用户做安全决定"的入口，必须和埋点/诊断等
// 宿主能力分开，做参数校验 + 信封 + 只支持 allow-once/deny（不做永久放行）。
// 底层走 services/approvalClient（OpenClaw CLI approvals），不自己连 Gateway WS。

import type { ErrorCode } from '../../services/errors'
import type { ApprovalClient, ApprovalDecision } from '../../services/approvalClient'
import type { HostIpcRegistrar } from './types'

export const APPROVAL_CHANNELS = {
  list: 'approvals:list',
  resolve: 'approvals:resolve',
  status: 'approvals:status'
} as const

export interface ApprovalIpcDeps {
  client: ApprovalClient
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } }

const DECISIONS: ApprovalDecision[] = ['allow-once', 'deny']

function fail(code: ErrorCode, message: string): Envelope<never> {
  return { ok: false, error: { code, message } }
}

export function registerApprovalIpc(ipc: HostIpcRegistrar, deps: ApprovalIpcDeps): void {
  ipc.handle(APPROVAL_CHANNELS.status, () => {
    const status = deps.client.gateStatus()
    return { ok: true, data: status }
  })

  ipc.handle(APPROVAL_CHANNELS.list, async () => {
    const result = await deps.client.list()
    if (result.ok) return { ok: true, data: { approvals: result.approvals } }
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
    const result = await deps.client.resolve(id, decision as ApprovalDecision)
    return result.ok ? { ok: true, data: { resolved: true } } : fail('DB_ERROR', result.message)
  })
}
