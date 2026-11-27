// tools/approval-spike/guard.mjs —— 工具审批闸门【实验原型，不随包、不启用】
//
// 为什么放在 tools/ 而不是 resources/：对抗审查 P0 指出"随包但不在 plugins.load.paths、
// 没有 entries、宿主没有任何注入"= 默认不存在，而且原生 scope 契约不合法。审批面没接之前，
// 放进安装包只会让维护者误以为有闸门。这里作为 spike 证据保留，等审批面（Gateway WS
// 客户端或 Control UI）接好后再提升到 resources/openclaw-plugins/ 并标 experimental。
//
// 机制：OpenClaw 原生 before_tool_call 返回 { requireApproval }（Gateway 生成 pending、
// 超时/未知决定/无审批面一律拒绝）。本文件只做"风险分类 + 审计"，不做审批调度。
//
// 已核实契约（OpenClaw 2026.11.1 docs/plugins/plugin-permission-requests.md）：
//   - title ≤80、description ≤512、severity warning|critical、timeout 默认 120s/上限 600s；
//   - allowedDecisions 只给 allow-once/deny（不做 durable allow-always）；
//   - scope 只有 message-send / payment / external-post / standing-grant 四种，
//     message-send 必须带 recipientCount>=1；**非法 scope 会让审批持久化失败**，
//     所以 exec/file-write/config 这类没有合法 kind 的动作一律**不带 scope**；
//   - 无审批面 = 立即 expire(no-approval-route)（不是"卡到超时"）。
//
// 已知边界：这是"命令/工具名模式摩擦层"，不是 DLP/沙箱；变量拼接、编码、脚本内部调用、
// MCP 任意实现都绕得过去（见 test/approval-gate.accept.mjs 的绕过矩阵，故意保留为 EXPECTED）。
// 配置：{ version:1, auditPath, policy:{fileWrite,fileDelete,message,config} }；version≠1 fail-open。

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export const PLUGIN_ID = 'umi-approval'
export const CONFIG_VERSION = 1
const TITLE_MAX = 80
const DESC_MAX = 512
const TARGET_MAX = 120
const AUDIT_MAX_BYTES = 1024 * 1024
const AUDIT_ROTATED = 1

export function parseConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.version !== CONFIG_VERSION) return null
  const policy = raw.policy && typeof raw.policy === 'object' ? raw.policy : {}
  return {
    auditPath: typeof raw.auditPath === 'string' ? raw.auditPath : '',
    policy: {
      fileWrite: policy.fileWrite !== false,
      fileDelete: policy.fileDelete !== false,
      message: policy.message !== false,
      config: policy.config !== false
    }
  }
}

function clip(text, max) {
  const value = stripUnsafe(text)
  if (value.length <= max) return value
  // 按码点截断，避免切出半个代理对
  const points = Array.from(value)
  return points.length <= max ? value : `${points.slice(0, max - 1).join('')}…`
}

/** 去换行/控制字符，并把常见凭据形态打码（审批面和审计都不该带密钥） */
function stripUnsafe(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, 'Bearer ***')
    .replace(/((?:api[_-]?key|access[_-]?key|token|password|passwd|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1***')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
}

function firstString(params, keys) {
  for (const key of keys) {
    const value = params?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join(' ')
  }
  return ''
}

/** apply_patch 的真实参数是 input 补丁文本；从 "*** Update File: x" 里抽路径 */
function pathsFromPatch(input) {
  const paths = []
  for (const match of String(input ?? '').matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
    const path = match[1]?.trim()
    if (path) paths.push(path)
  }
  return paths
}

/** 删除/覆盖特征：宁宽勿窄（误报只是多一次审批；漏报是数据丢失） */
const DESTRUCTIVE_EXEC = new RegExp(
  [
    String.raw`(^|[\s;&|])(?:\S*[\/\\])?rm\s+[^\n]*?-[a-z]*[rf]`,
    String.raw`(^|[\s;&|])\\\\?rm\s`,
    String.raw`Remove-Item\b`,
    String.raw`(^|[\s;&|])del\s`,
    String.raw`(^|[\s;&|])rd\s+\/s`,
    String.raw`find\b[^\n]*-delete`,
    String.raw`git\s+clean\s+-[^\n]*f`,
    String.raw`xargs\b[^\n]*\brm\b`,
    String.raw`(?:python\d?|node)\b[^\n]*(?:os\.remove|shutil\.rmtree|fs\.rmSync|unlinkSync)`,
    String.raw`truncate\s+--size`,
    String.raw`dd\s+if=[^\n]*of=`,
    String.raw`format\b[^\n]*\s[a-z]:`
  ].join('|'),
  'i'
)

function classify(event, config) {
  const tool = String(event?.toolName ?? '').toLowerCase()
  const params = event?.params && typeof event.params === 'object' ? event.params : {}
  const derivedPaths = Array.isArray(event?.derivedPaths)
    ? event.derivedPaths.filter((item) => typeof item === 'string')
    : []
  if (!tool) return null

  // Code Mode 的外层执行参数是 JS 而不是 command，必须在 exec 分支之前判
  if (String(event?.toolKind ?? '').toLowerCase() === 'code_mode_exec' || tool === 'code_mode') {
    return {
      title: '执行 Code Mode 脚本',
      description: '将以代码方式执行工具编排，可能包含删除/外发/配置变更；批准后才会执行。',
      severity: 'critical',
      target: '(code mode script)'
    }
  }

  if (tool === 'exec' || tool === 'shell' || tool === 'terminal') {
    if (!config.policy.fileDelete) return null
    const command = firstString(params, ['command', 'cmd', 'script'])
    if (!command || !DESTRUCTIVE_EXEC.test(command)) return null
    return {
      title: '执行删除/覆盖命令',
      description: `命令：${clip(command, 160)}。可能删除或覆盖文件；批准后才会执行。`,
      severity: 'critical',
      target: command
    }
  }

  if (tool === 'write' || tool === 'edit' || tool === 'apply_patch' || tool === 'create_file' || tool === 'delete' || tool === 'move') {
    if (!config.policy.fileWrite) return null
    const patchPaths = pathsFromPatch(params.input)
    const target =
      derivedPaths[0] ||
      patchPaths[0] ||
      firstString(params, ['path', 'filePath', 'file', 'target', 'from']) ||
      ''
    const critical = tool === 'delete' || tool === 'move' || tool === 'apply_patch'
    return {
      title: tool === 'apply_patch' ? '应用文件补丁' : critical ? '删除/移动文件' : '写入文件',
      description: `目标：${clip(target || '未提供路径', TARGET_MAX)}。会改动磁盘文件。`,
      severity: critical ? 'critical' : 'warning',
      target
    }
  }

  // 本产品最关键的外发通道：qqbot_platform_api 可直接 POST /v2/users/<id>/messages
  if (tool === 'qqbot_platform_api') {
    if (!config.policy.message) return null
    const method = String(params.method ?? '').toUpperCase()
    const path = firstString(params, ['path', 'url', 'endpoint'])
    const sending = method === 'POST' || /\/messages|\/files/i.test(path)
    if (!sending) return null
    const target = firstString(params, ['user_id', 'group_id', 'openid']) || path
    return {
      title: '调用 QQ 平台 API 外发',
      description: `接口：${clip(path || 'unknown', 80)}；目标：${clip(target, TARGET_MAX)}。会向 QQ 用户/群发送内容。`,
      severity: 'warning',
      target,
      scope: target ? { kind: 'message-send', target: clip(target, 128), recipientCount: 1 } : undefined
    }
  }

  const messageTool =
    /(^|_)(message|mail|sms|email|reply|send)(_|$)/.test(tool) ||
    ['message', 'sessions_send', 'conversations_send', 'send_message'].includes(tool)
  if (messageTool && !/(react|edit|delete|read|get|list)/.test(tool)) {
    if (!config.policy.message) return null
    const target = firstString(params, ['to', 'target', 'channel', 'conversationId', 'recipient', 'user_id'])
    const recipientList = Array.isArray(params?.recipients)
      ? params.recipients.filter((item) => typeof item === 'string')
      : []
    const recipientCount = recipientList.length > 0 ? recipientList.length : target ? 1 : 0
    // 契约：message-send 必须 recipientCount>=1；拿不到目标就不带 scope（审批仍会弹）
    const scope =
      recipientCount >= 1
        ? {
            kind: 'message-send',
            target: clip(target || 'unknown', 128),
            recipientCount,
            ...(recipientList.length
              ? { recipients: recipientList.slice(0, 5).map((item) => clip(item, 128)) }
              : {})
          }
        : undefined
    return {
      title: '对外发送消息',
      description: `工具：${clip(tool, 40)}；收件方：${clip(target || '未提供', TARGET_MAX)}。消息会离开本机。`,
      severity: 'warning',
      target,
      scope
    }
  }

  if (tool === 'plugins' || tool === 'plugin' || tool === 'extensions') {
    if (!config.policy.config) return null
    const action = firstString(params, ['action', 'operation', 'command'])
    if (/list|get|read|status|info/i.test(action)) return null
    return {
      title: '安装/启用插件代码',
      description: `操作：${clip(action || 'unknown', 60)}。插件代码会以宿主权限运行。`,
      severity: 'critical',
      target: firstString(params, ['id', 'name', 'path'])
    }
  }

  if (tool === 'browser') {
    const action = firstString(params, ['action', 'command', 'operation'])
    if (!/open|navigate|click|type|press|evaluate|submit|upload/i.test(action)) return null
    return {
      title: '操作浏览器',
      description: `动作：${clip(action, 60)}。可能以你已登录的浏览器身份操作网页。`,
      severity: 'warning',
      target: firstString(params, ['url', 'target', 'selector'])
    }
  }

  if (tool === 'cron' || tool === 'gateway') {
    if (!config.policy.config) return null
    return {
      title: tool === 'gateway' ? '修改网关' : '创建/修改定时任务',
      description: `工具：${clip(tool, 40)}；目标：${clip(firstString(params, ['id', 'name', 'action']) || 'unknown', TARGET_MAX)}。`,
      severity: 'critical',
      target: firstString(params, ['id', 'name', 'action'])
    }
  }

  if (tool.startsWith('mcp__') && /delete|remove|write|send|exec|update|create|post|patch|upload|merge|close/i.test(tool)) {
    return {
      title: '调用 MCP 写操作',
      description: `MCP 工具：${clip(tool, 60)}。第三方服务的写操作可能不可撤销。`,
      severity: 'warning',
      target: clip(tool, TARGET_MAX)
    }
  }

  if (/config|settings/.test(tool) && !/config_?get|config_?read|get_config|read_config/.test(tool)) {
    if (!config.policy.config) return null
    return {
      title: '修改配置',
      description: `工具：${clip(tool, 40)}；目标：${clip(firstString(params, ['path', 'key', 'name']) || '未提供', TARGET_MAX)}。`,
      severity: 'critical',
      target: firstString(params, ['path', 'key', 'name'])
    }
  }

  return null
}

function rotateAudit(path) {
  try {
    const size = statSync(path).size
    if (size <= AUDIT_MAX_BYTES) return
    renameSync(path, `${path}.${AUDIT_ROTATED}`)
  } catch {
    // 文件不存在/被占用：继续 append（写失败会在下面兜底）
  }
}

function appendAudit(auditPath, line) {
  if (!auditPath) return
  try {
    mkdirSync(dirname(auditPath), { recursive: true })
    rotateAudit(auditPath)
    appendFileSync(auditPath, `${JSON.stringify(line)}\n`, 'utf8')
  } catch (error) {
    // 审计写失败不阻断审批，但要留日志（网关日志能查到）
    console.warn(`[${PLUGIN_ID}] approval audit 写入失败：${(error && error.message) || error}`)
  }
}

/** 注册钩子；返回 handler 便于 accept 直接打（不依赖 OpenClaw 运行时） */
export function registerApproval(api) {
  const config = parseConfig(api?.pluginConfig)
  if (!config) {
    console.warn(`[${PLUGIN_ID}] 配置版本不是 ${CONFIG_VERSION}，不注册审批规则（fail-open）`)
    return null
  }

  const handler = async (event) => {
    const risk = classify(event, config)
    if (!risk) return undefined
    const tool = String(event?.toolName ?? '')
    const requestedAt = new Date().toISOString()
    return {
      requireApproval: {
        title: clip(risk.title, TITLE_MAX),
        description: clip(risk.description, DESC_MAX),
        severity: risk.severity,
        // 不做 durable allow-always：一次同意不永久放行
        allowedDecisions: ['allow-once', 'deny'],
        timeoutMs: 120_000,
        ...(risk.scope ? { scope: risk.scope } : {}),
        onResolution(decision) {
          appendAudit(config.auditPath, {
            requestedAt,
            decidedAt: new Date().toISOString(),
            tool: clip(tool, 64),
            decision: clip(decision, 32),
            severity: risk.severity,
            target: clip(risk.target, TARGET_MAX),
            sessionKey: clip(event?.sessionKey ?? '', 100)
          })
        }
      }
    }
  }

  try {
    // 比 feiyu-guard 更早跑：先弹审批；后续低优先级 hook 仍可 block（block 不能被审批覆盖）
    api.on('before_tool_call', handler, { priority: 10 })
  } catch {
    api.on('before_tool_call', handler)
  }
  return handler
}
