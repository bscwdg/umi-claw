// electron/main/agents/acpArgSafety.ts —— CLI 型 ACP Agent 的启动参数安全规范化（唯一真源）
//
// 为什么单独：harness 初始化、readAcpStatus 与 buildAcpConfigPatch 都要用同一套规则判断
// 「启动参数是否会打开自动审批 / 串到国际版配置 / 用危险沙箱」。各 CLI 的文档化参数形状不同，
// 统一收口在这里；任何危险值一律拒绝（ok:false），安全但缺少强制项时补上默认值。

import { commandBasename, isWorkBuddyPrivatePath } from './harnesses/workBuddyPaths'

export interface AcpArgNormalizeResult {
  ok: boolean
  args: string[]
  reason?: string
}

export const ACP_ARG_SAFE_COMMANDS: Record<string, string[]> = {
  qoder: ['qoderclicn', 'qodercn'],
  trae: ['traecli'],
  cline: ['cline'],
  codebuddy: ['codebuddy', 'cbc']
}

export function isSafeAcpCommand(agentId: string, command: string): boolean {
  const allowed = ACP_ARG_SAFE_COMMANDS[agentId]
  if (!allowed) return true
  return allowed.includes(commandBasename(command))
}

/** 配置里的命令来源校验（返回 null 表示可接受） */
export function acpCommandIssue(agentId: string, command: string): string | null {
  const allowed = ACP_ARG_SAFE_COMMANDS[agentId]
  const raw = String(command ?? '').trim()
  if (!allowed || !raw) return null
  if (agentId === 'codebuddy' && isWorkBuddyPrivatePath(raw)) {
    return '检测到 WorkBuddy 私有 codebuddy 命令；Umi 只接受官方独立包 @tencent-ai/codebuddy-code（codebuddy / cbc）'
  }
  if (!allowed.includes(commandBasename(raw))) {
    return `${agentId} 只接受官方命令 ${allowed.join(' / ')}（当前配置命令：${raw}）`
  }
  return null
}

function reject(reason: string): AcpArgNormalizeResult {
  return { ok: false, args: [], reason }
}

const QODER_SAFE_REASON =
  'Qoder 启动参数包含跳过审批/配置根重定向项（只允许 --acp 与 --permission-mode default；禁止 --yolo、--dangerously-skip-permissions、auto/bypass_permissions、--config-dir、--settings、--allowed-tools）'
const TRAE_SAFE_REASON =
  'TRAE 启动参数包含跳过审批/危险沙箱/配置覆盖项（只允许 --permission-mode default；禁止 -y/--yolo、auto/bypass_permissions、never、danger-full-access、--config、--profile、--allowed-tool）'
const CLINE_SAFE_REASON =
  'Cline 启动参数包含自动批准/配置根覆盖项（禁止 -y/--yolo、--auto-approve true、--auto-approve-all、--config、--data-dir）'
const CODEBUDDY_SAFE_REASON =
  'CodeBuddy 启动参数包含跳过审批/设置覆盖项（只允许 --permission-mode default 与 --subagent-permission-mode default；禁止 -y、bypassPermissions、auto、--settings、--setting-sources）'
const KIMI_SAFE_REASON =
  'Kimi Code 启动参数只允许 kimi acp（禁止 -y/--yolo/--auto/--yes/--auto-approve 以及其它覆盖配置或指定会话的参数）'

function normalizeQoderArgs(args: string[]): AcpArgNormalizeResult {
  const out = [...args]
  let sawMode = false
  for (let i = 0; i < out.length; i += 1) {
    const arg = out[i]
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      return reject(QODER_SAFE_REASON)
    }
    if (
      arg === '--yolo' ||
      arg.startsWith('--yolo=') ||
      arg === '--dangerously-skip-permissions' ||
      arg.startsWith('--dangerously-skip-permissions=') ||
      arg === '--config-dir' ||
      arg.startsWith('--config-dir=') ||
      arg === '--settings' ||
      arg.startsWith('--settings=') ||
      arg === '--allowed-tools' ||
      arg.startsWith('--allowed-tools=') ||
      arg === '--agents' ||
      arg.startsWith('--agents=') ||
      arg === '--agent' ||
      arg.startsWith('--agent=') ||
      arg === '--setting-sources' ||
      arg.startsWith('--setting-sources=') ||
      arg === '--cwd' ||
      arg.startsWith('--cwd=') ||
      arg === '--workspace' ||
      arg.startsWith('--workspace=') ||
      arg === '--add-dir' ||
      arg.startsWith('--add-dir=') ||
      arg === '-w' ||
      arg.startsWith('-w=') ||
      arg === '--worktree' ||
      arg.startsWith('--worktree=')
    ) {
      return reject(QODER_SAFE_REASON)
    }
    if (arg === '--permission-mode') {
      const value = out[i + 1]
      if (!value || value.trim().toLowerCase() !== 'default') return reject(QODER_SAFE_REASON)
      sawMode = true
      i += 1
      continue
    }
    if (arg.startsWith('--permission-mode=')) {
      if (arg.slice('--permission-mode='.length).trim().toLowerCase() !== 'default') {
        return reject(QODER_SAFE_REASON)
      }
      sawMode = true
    }
  }
  if (!sawMode) out.push('--permission-mode', 'default')
  return { ok: true, args: out }
}

function normalizeTraeArgs(args: string[]): AcpArgNormalizeResult {
  const out = [...args]
  let sawMode = false
  for (let i = 0; i < out.length; i += 1) {
    const arg = out[i]
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      return reject(TRAE_SAFE_REASON)
    }
    if (
      arg === '-y' ||
      arg.startsWith('-y=') ||
      arg === '--yolo' ||
      arg.startsWith('--yolo=') ||
      arg === '--dangerously-bypass-approvals-and-sandbox' ||
      arg.startsWith('--dangerously-bypass-approvals-and-sandbox=') ||
      arg === '--dangerously-bypass-hook-trust' ||
      arg === '-c' ||
      arg === '--config' ||
      arg.startsWith('--config=') ||
      arg === '-p' ||
      arg === '--profile' ||
      arg.startsWith('--profile=') ||
      arg === '--allowed-tool' ||
      arg.startsWith('--allowed-tool=') ||
      arg.startsWith('-s=') ||
      arg.startsWith('-a=') ||
      arg.startsWith('-c=') ||
      arg.startsWith('-p=') ||
      arg === '-C' ||
      arg.startsWith('-C=') ||
      arg === '--cd' ||
      arg.startsWith('--cd=') ||
      arg === '-w' ||
      arg.startsWith('-w=') ||
      arg === '--worktree' ||
      arg.startsWith('--worktree=') ||
      arg === '--add-dir' ||
      arg.startsWith('--add-dir=')
    ) {
      return reject(TRAE_SAFE_REASON)
    }
    if (arg === '--permission-mode') {
      const value = out[i + 1]
      if (!value || value.trim().toLowerCase() !== 'default') return reject(TRAE_SAFE_REASON)
      sawMode = true
      i += 1
      continue
    }
    if (arg.startsWith('--permission-mode=')) {
      if (arg.slice('--permission-mode='.length).trim().toLowerCase() !== 'default') {
        return reject(TRAE_SAFE_REASON)
      }
      sawMode = true
      continue
    }
    if (arg === '-a' || arg === '--ask-for-approval') {
      const value = out[i + 1]
      if (!value || value.trim().toLowerCase() !== 'on-request') return reject(TRAE_SAFE_REASON)
      i += 1
      continue
    }
    if (arg.startsWith('--ask-for-approval=')) {
      if (arg.slice('--ask-for-approval='.length).trim().toLowerCase() !== 'on-request') {
        return reject(TRAE_SAFE_REASON)
      }
      continue
    }
    if (arg === '-s' || arg === '--sandbox') {
      const value = out[i + 1]
      const normalized = value?.trim().toLowerCase() ?? ''
      if (!normalized || !['read-only', 'workspace-write'].includes(normalized)) {
        return reject(TRAE_SAFE_REASON)
      }
      i += 1
      continue
    }
    if (arg.startsWith('--sandbox=')) {
      const normalized = arg.slice('--sandbox='.length).trim().toLowerCase()
      if (!['read-only', 'workspace-write'].includes(normalized)) {
        return reject(TRAE_SAFE_REASON)
      }
    }
  }
  if (!sawMode) out.unshift('--permission-mode', 'default')
  return { ok: true, args: out }
}

function isFalseBoolean(value: string | undefined): boolean {
  return ['false', '0', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase())
}

function normalizeClineArgs(args: string[]): AcpArgNormalizeResult {
  const out = [...args]
  for (let i = 0; i < out.length; i += 1) {
    const arg = out[i]
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      return reject(CLINE_SAFE_REASON)
    }
    if (
      arg === '-y' ||
      arg.startsWith('-y=') ||
      /^-[A-Za-z]*y[A-Za-z]*$/.test(arg) ||
      arg === '--yolo' ||
      arg.startsWith('--yolo=') ||
      arg === '--auto-approve-all' ||
      arg.startsWith('--auto-approve-all=') ||
      arg === '--config' ||
      arg.startsWith('--config=') ||
      arg === '--data-dir' ||
      arg.startsWith('--data-dir=') ||
      arg === '-c' ||
      arg.startsWith('-c=') ||
      arg === '--cwd' ||
      arg.startsWith('--cwd=') ||
      arg === '--worktree' ||
      arg.startsWith('--worktree=') ||
      arg === '--add-dir' ||
      arg.startsWith('--add-dir=') ||
      arg === '-z' ||
      arg === '--zen' ||
      arg.startsWith('--zen=')
    ) {
      return reject(CLINE_SAFE_REASON)
    }
    if (arg === '--auto-approve') {
      const value = out[i + 1]
      if (value === undefined || !isFalseBoolean(value)) return reject(CLINE_SAFE_REASON)
      i += 1
      continue
    }
    if (arg.startsWith('--auto-approve=')) {
      const value = arg.slice('--auto-approve='.length)
      if (!isFalseBoolean(value)) return reject(CLINE_SAFE_REASON)
    }
  }
  return { ok: true, args: out }
}

function normalizeCodebuddyArgs(args: string[]): AcpArgNormalizeResult {
  const out = [...args]
  let sawMode = false
  let sawSubagentMode = false
  for (let i = 0; i < out.length; i += 1) {
    const arg = out[i]
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      return reject(CODEBUDDY_SAFE_REASON)
    }
    if (
      arg === '-y' ||
      arg.startsWith('-y=') ||
      arg === '--dangerously-skip-permissions' ||
      arg.startsWith('--dangerously-skip-permissions=') ||
      arg === '--allow-dangerously-skip-permissions' ||
      arg.startsWith('--allow-dangerously-skip-permissions=') ||
      arg === '--settings' ||
      arg.startsWith('--settings=') ||
      arg === '--setting-sources' ||
      arg.startsWith('--setting-sources=') ||
      arg === '--agents' ||
      arg.startsWith('--agents=') ||
      arg === '--agent' ||
      arg.startsWith('--agent=') ||
      arg === '--worktree' ||
      arg.startsWith('--worktree=') ||
      arg === '--add-dir' ||
      arg.startsWith('--add-dir=') ||
      arg === '--cwd' ||
      arg.startsWith('--cwd=') ||
      arg === '-w' ||
      arg.startsWith('-w=')
    ) {
      return reject(CODEBUDDY_SAFE_REASON)
    }
    if (
      arg === '--permission-mode' ||
      arg === '--subagent-permission-mode' ||
      arg === '--permission-mode-before-plan'
    ) {
      const value = out[i + 1]
      if (!value || value.trim().toLowerCase() !== 'default') return reject(CODEBUDDY_SAFE_REASON)
      if (arg === '--permission-mode') sawMode = true
      else if (arg === '--subagent-permission-mode') sawSubagentMode = true
      i += 1
      continue
    }
    if (
      arg.startsWith('--permission-mode=') ||
      arg.startsWith('--subagent-permission-mode=') ||
      arg.startsWith('--permission-mode-before-plan=')
    ) {
      const value = arg.slice(arg.indexOf('=') + 1)
      if (value.trim().toLowerCase() !== 'default') return reject(CODEBUDDY_SAFE_REASON)
      if (arg.startsWith('--permission-mode=')) sawMode = true
      else if (arg.startsWith('--subagent-permission-mode=')) sawSubagentMode = true
    }
  }
  if (!sawMode) out.push('--permission-mode', 'default')
  if (!sawSubagentMode) out.push('--subagent-permission-mode', 'default')
  return { ok: true, args: out }
}

function normalizeKimiArgs(args: string[]): AcpArgNormalizeResult {
  // 默认内置别名本来就是 kimi acp；用户自定义项只接受同一形状，避免借参数开启自动放行或换配置根。
  if (args.length === 0) return { ok: true, args: [] }
  if (args.length === 1 && args[0] === 'acp') return { ok: true, args: [...args] }
  return reject(KIMI_SAFE_REASON)
}

/** 未知 Agent 返回 null（保持既有 Claude/Codex 等自定义命令原样） */
export function normalizeAcpAgentArgs(agentId: string, args: string[]): AcpArgNormalizeResult | null {
  if (agentId === 'qoder') return normalizeQoderArgs(args)
  if (agentId === 'trae') return normalizeTraeArgs(args)
  if (agentId === 'cline') return normalizeClineArgs(args)
  if (agentId === 'codebuddy') return normalizeCodebuddyArgs(args)
  if (agentId === 'kimi') return normalizeKimiArgs(args)
  return null
}
