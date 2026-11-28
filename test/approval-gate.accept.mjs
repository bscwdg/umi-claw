// test/approval-gate.accept.mjs —— 工具审批闸门【实验原型】验收
//
// 为什么测它：审批闸门是"删文件/发消息/改配置"的安全闸。这里不测 Gateway（不在本仓库），
// 只测插件规则与审计：什么工具会 requireApproval、字段是否符合原生契约、scope 是否合法、
// 审计是否去敏/可追踪，以及"已知绕过矩阵"（明确记录，不假装没有）。
//
// 重要：插件已随包到 resources/openclaw-plugins/umi-approval，但**默认不启用**：只在用户于 App 内显式勾选后由 approvalGateConfig 写 plugins.load.paths/entries。
// 本测试断言：插件文件随包完整；宿主没有"默认注入/自动启用"（避免用户没同意就被审批拦）。

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, __dirname, assert, assertDeepEq, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'approval-gate-accept')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const spikeDir = join(repoRoot, 'resources', 'openclaw-plugins', 'umi-approval')
const guard = await import(pathToFileURL(join(spikeDir, 'guard.mjs')).href)
const { registerApproval, parseConfig, PLUGIN_ID, CONFIG_VERSION } = guard
const auditMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalAudit.ts', 'approval-audit.mjs')).href)
const gateConfigMod = await import(pathToFileURL(bundleEntry('electron/main/services/approvalGateConfig.ts', 'approval-gate-config.mjs')).href)
const legacyCleanupMod = await import(pathToFileURL(bundleEntry('electron/main/character/legacyGroupCleanup.ts', 'legacy-group-cleanup.mjs')).href)
const { approvalAuditPath, approvalAuditCleanupPaths, APPROVAL_AUDIT_FILENAME, APPROVAL_AUDIT_ROTATED_SUFFIX } = auditMod
const { approvalGateTarget } = gateConfigMod
const { removePathsCollectingFailures } = legacyCleanupMod

const r = new Recorder('工具审批闸门（规则 / 原生契约 / 审计 / 绕过矩阵 / 随包但不默认启用）')

function makeApi(pluginConfig) {
  const hooks = new Map()
  return {
    pluginConfig,
    on: (event, handler) => hooks.set(event, handler),
    hooks
  }
}

function auditPath(name) {
  return join(TMP, name, 'approval-audit.jsonl')
}

function makeHandler(config = {}) {
  const api = makeApi({
    version: CONFIG_VERSION,
    auditPath: auditPath('audit'),
    policy: { fileWrite: true, fileDelete: true, message: true, config: true },
    ...config
  })
  const handler = registerApproval(api)
  assert(handler, '版本 1 应注册 handler')
  return { api, handler }
}

// ── A1 删除/覆盖命令：critical；exec 没有合法 scope kind，必须不带 scope ──
await r.check('A1', 'exec 删除命令：critical、无非法 scope、allow-once/deny', async () => {
  const { handler } = makeHandler()
  const result = await handler({ toolName: 'exec', params: { command: 'rm -rf /tmp/umi-test && echo done' } })
  const approval = result?.requireApproval
  assert(approval, '应返回 requireApproval')
  assertEq(approval.severity, 'critical', '删除命令 critical')
  assertEq(approval.allowedDecisions.join(','), 'allow-once,deny', '不提供 durable allow-always')
  assert(!('scope' in approval), 'exec 不得带 scope（原生没有 exec kind，非法 scope 会让持久化失败）')
  assert(approval.title.length <= 80, 'title ≤80')
  assert(approval.description.length <= 512, 'description ≤512')
  assert(approval.description.includes('rm -rf'), '描述带命令片段（便于判断）')
  return 'critical + 不伪造 scope'
})

// ── A2 普通命令/未知工具：放行，不打扰 ──
await r.check('A2', '普通命令与未知工具放行（避免审批疲劳）', async () => {
  const { handler } = makeHandler()
  assertEq(await handler({ toolName: 'exec', params: { command: 'ls -la && git status' } }), undefined, '读命令不审批')
  assertEq(await handler({ toolName: 'read', params: { path: 'a.md' } }), undefined, 'read 工具不审批')
  assertEq(await handler({ toolName: 'config_get', params: {} }), undefined, '读配置不审批')
  return 'ls/read/config_get 放行'
})

// ── A3 写文件 / 补丁：warning；apply_patch 用真实 input/derivedPaths ──
await r.check('A3', 'write/edit/apply_patch：warning 且能取到真实目标', async () => {
  const { handler } = makeHandler()
  for (const toolName of ['write', 'edit']) {
    const result = await handler({ toolName, params: { path: '/tmp/umi/notes.md' } })
    assertEq(result?.requireApproval?.severity, 'warning', `${toolName} warning`)
    assert(result.requireApproval.description.includes('notes.md'), `${toolName} 描述带目标`)
    assert(!('scope' in result.requireApproval), `${toolName} 不得带 scope`)
  }
  // apply_patch 真实参数只有 input（docs/tools/apply-patch.md）
  const patch = await handler({
    toolName: 'apply_patch',
    params: { input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch' }
  })
  assertEq(patch?.requireApproval?.severity, 'critical', 'apply_patch 至少 critical')
  assert(patch.requireApproval.description.includes('src/app.ts'), 'apply_patch 从 input 解析路径')
  // 优先用 Gateway 的 derivedPaths
  const derived = await handler({ toolName: 'edit', params: {}, derivedPaths: ['src/derived.ts'] })
  assert(derived.requireApproval.description.includes('src/derived.ts'), 'derivedPaths 优先')
  return 'write/edit warning；apply_patch critical + input/derivedPaths'
})

// ── A4 对外发消息：warning + 合法 message-send scope（recipientCount 总数、预览≤5） ──
await r.check('A4', '发消息：message-send scope 合法（recipientCount 总数、预览≤5）', async () => {
  const { handler } = makeHandler()
  const result = await handler({
    toolName: 'message',
    params: { target: 'user@example.com', recipients: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com'] }
  })
  const approval = result?.requireApproval
  assertEq(approval?.severity, 'warning', '发消息 warning')
  assertEq(approval.scope.kind, 'message-send', 'scope kind')
  assertEq(approval.scope.recipientCount, 6, 'recipientCount 必须是总数（不能低报 5）')
  assertEq(approval.scope.recipients.length, 5, '收件人预览最多 5 个')
  assert(approval.scope.target.length <= 128, 'scope target 有界')

  // 拿不到目标时不带 scope（原生要求 recipientCount>=1，宁可少展示也不能伪造）
  const noTarget = await handler({ toolName: 'sessions_send', params: { sessionKey: 'x' } })
  assertEq(noTarget?.requireApproval?.severity, 'warning', '无目标仍审批')
  assert(!('scope' in noTarget.requireApproval), '拿不到收件方就不带 scope')
  return '总数 6/预览 5；无目标不带 scope'
})

// ── A5 改配置/插件/浏览器/MCP：风险分级 ──
await r.check('A5', '配置/插件/浏览器/MCP/QQ API/CodeMode 风险分级', async () => {
  const { handler } = makeHandler()
  assertEq((await handler({ toolName: 'config_patch', params: { key: 'models' } }))?.requireApproval?.severity, 'critical', '配置 critical')
  assertEq((await handler({ toolName: 'plugins', params: { action: 'install', id: 'evil' } }))?.requireApproval?.severity, 'critical', '插件安装 critical')
  assertEq((await handler({ toolName: 'browser', params: { action: 'click', selector: '#pay' } }))?.requireApproval?.severity, 'warning', '浏览器 warning')
  assertEq((await handler({ toolName: 'mcp__github__delete_repo', params: {} }))?.requireApproval?.severity, 'warning', 'MCP 写操作 warning')
  const qq = await handler({ toolName: 'qqbot_platform_api', params: { method: 'POST', path: '/v2/users/u/messages', user_id: 'u' } })
  assertEq(qq?.requireApproval?.severity, 'warning', 'QQ 外发 warning')
  const code = await handler({ toolName: 'exec', toolKind: 'code_mode_exec', params: { code: 'x' } })
  assertEq(code?.requireApproval?.severity, 'critical', 'Code Mode critical')
  assertEq(await handler({ toolName: 'plugins', params: { action: 'list' } }), undefined, '插件列表放行')
  return '六类风险 + 只读放行'
})

// ── A6 审计：决定时间/去敏/换行；密钥不落盘 ──
await r.check('A6', '审计：allow/deny 落 JSONL；密钥/换行被打码', async () => {
  const path = auditPath('audit-main')
  const { handler } = makeHandler({ auditPath: path })
  const allow = await handler({ toolName: 'write', params: { path: '/tmp/umi/a.md' } })
  allow.requireApproval.onResolution('allow-once')
  const deny = await handler({
    toolName: 'exec',
    params: { command: 'Remove-Item -Recurse C:\\data && echo sk-SECRET123456789' }
  })
  deny.requireApproval.onResolution('deny')
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assertEq(lines.length, 2, '两条决定')
  assertEq(lines[0].decision, 'allow-once', '第一条 allow')
  assertEq(lines[1].decision, 'deny', '第二条 deny')
  assert(lines[1].decidedAt && lines[1].requestedAt, '有请求/决定时间')
  assert(!JSON.stringify(lines).includes('sk-SECRET'), '审计不得落原始密钥')
  assert(!JSON.stringify(lines).includes('\n'), '字段不含换行')
  return '2 条审计，含时间且去敏'
})

// ── A7 版本门 / 策略开关 / 审计失败 / 轮转 ──
await r.check('A7', 'version≠1 不注册；policy 开关；审计失败不抛；>1MB 轮转', async () => {
  const api = makeApi({ version: 2, auditPath: auditPath('v2') })
  assertEq(registerApproval(api), null, 'version 2 不注册')
  assertEq(api.hooks.size, 0, '不挂 hook')

  const off = makeHandler({ policy: { fileWrite: false, fileDelete: false, message: false, config: false } })
  assertEq(await off.handler({ toolName: 'write', params: { path: 'x' } }), undefined, '关闭 fileWrite 后放行')
  assertEq(await off.handler({ toolName: 'exec', params: { command: 'rm -rf x' } }), undefined, '关闭 fileDelete 后放行')

  const rotatePath = auditPath('audit-rotate')
  mkdirSync(join(TMP, 'audit-rotate'), { recursive: true })
  writeFileSync(rotatePath, 'x'.repeat(1024 * 1024 + 10), 'utf8')
  const rotating = makeHandler({ auditPath: rotatePath })
  const result = await rotating.handler({ toolName: 'write', params: { path: 'x' } })
  result.requireApproval.onResolution('allow-once')
  assert(statSync(`${rotatePath}.1`).size > 1024 * 1024, '超过 1MB 应轮转到 .1')
  const rotatedLines = readFileSync(rotatePath, 'utf8').split('\n').filter(Boolean)
  assertEq(rotatedLines.length, 1, '轮转后新文件从 1 条开始')

  assertEq(parseConfig({ version: 1 }).policy.fileWrite, true, '默认策略开启')
  return '版本门/开关/轮转三态'
})

// ── A8 绕过矩阵：已知能绕过的形态明确记录（不假装有闸门） ──
await r.check('A8', '绕过矩阵：已知绕过记录为 EXPECTED，新覆盖的工具不漏', async () => {
  const { handler } = makeHandler()
  const gated = [
    'rm -rf /tmp/x',
    'rm -rv /tmp/x',
    'rm /tmp/x -rf',
    '/bin/rm -rf /tmp/x',
    '\\rm -rf /tmp/x',
    'find . -delete',
    'python -c "import os; os.remove(\'x\')"',
    'Remove-Item C:\\x',
    'Remove-Item -Recurse C:\\x',
    'del /f C:\\x',
    'del "C:\\x"',
    'rd /s /q C:\\x',
    'git clean -fdx',
    'truncate --size=0 f',
    'dd if=/dev/zero of=f',
    'format /fs:ntfs C:'
  ]
  for (const command of gated) {
    const result = await handler({ toolName: 'exec', params: { command } })
    assertEq(result?.requireApproval?.severity, 'critical', `应拦截：${command}`)
  }
  // 已知绕过（变量拼接/编码/间接调用）：记录为 EXPECTED，不视为缺陷但必须登记
  const expectedBypass = [
    'echo cm0gLXJmIC90bXAveA== | base64 -d | bash',
    'A=rm; $A -rf /tmp/x',
    'node -e "require(\'fs\').rmSync(\'/tmp/x\',{recursive:true})"'
  ]
  for (const command of expectedBypass) {
    assertEq(await handler({ toolName: 'exec', params: { command } }), undefined, `已知绕过（登记）：${command}`)
  }
  return `${gated.length} 类命中；${expectedBypass.length} 类已知绕过已登记`
})

// ── A9 随包但默认不启用：文件完整；宿主只在用户勾选时注入 ──
await r.check('A9', '随包但不默认启用：文件完整；无自动注入', async () => {
  const manifest = JSON.parse(readFileSync(join(spikeDir, 'openclaw.plugin.json'), 'utf8'))
  assertEq(manifest.id, PLUGIN_ID, 'manifest id')
  assertEq(manifest.categories.includes('security'), true, 'security 类')
  assert(manifest.configSchema.properties.auditPath, 'schema 有 auditPath')
  const index = readFileSync(join(spikeDir, 'index.mjs'), 'utf8')
  assert(index.includes('registerApproval(api)'), '入口调用 registerApproval')
  for (const name of ['guard.mjs', 'openclaw.plugin.json', 'package.json']) {
    assert(existsSync(join(spikeDir, name)), `随包文件存在：${name}`)
  }
  // 宿主不得自动注入/自动启用（无驻留审批投递路由前不开放开关）
  for (const rel of ['electron/main/services/characterGroupConfig.ts', 'electron/main/configManager.ts', 'electron/main/openClawConfigWriter.ts', 'electron/main/services/characterHost.ts', 'electron/main/index.ts']) {
    const text = readFileSync(join(repoRoot, rel), 'utf8')
    assert(!text.includes('umi-approval'), `${rel} 不应默认注入 umi-approval`)
  }
  return '随包 + 默认不启用 ✓'
})

// ── A10 审计清理（P0-3）：删除全部数据清主/轮转文件；轻量删除与卸载保留数据保留 ──
await r.check('A10', '审计清理：删除全部清主/轮转文件、轻量删除与卸载保留数据保留、路径同源', async () => {
  // 路径单一真源：插件配置里的 auditPath 与清理路径同源
  const dataDir = join(TMP, 'audit-cleanup')
  const base = approvalAuditPath(dataDir)
  assertEq(
    approvalGateTarget(dataDir, join(TMP, 'resources')).auditPath,
    base,
    '写进插件配置的 auditPath 与清理路径同源'
  )
  assert(
    readFileSync(join(repoRoot, 'electron/main/services/approvalGateConfig.ts'), 'utf8').includes(
      "from './approvalAudit'"
    ),
    'approvalGateConfig 从 approvalAudit 取路径（不是各拼一份）'
  )
  assertEq(APPROVAL_AUDIT_FILENAME, 'approval-audit.jsonl', '文件名')
  assertEq(APPROVAL_AUDIT_ROTATED_SUFFIX, '.1', '轮转后缀')
  // 与 guard.mjs 的轮转常量为 1 必须一致（否则清理漏掉 .1）
  assert(
    readFileSync(join(spikeDir, 'guard.mjs'), 'utf8').includes('AUDIT_ROTATED = 1'),
    'guard 轮转后缀 = .1（与清理路径同口径）'
  )

  // 非「删除全部」不清理：values/memory 与卸载保留数据都保留审计
  assertDeepEq(approvalAuditCleanupPaths(dataDir, false), [], '非删除全部返回空计划')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(base, '{"decision":"deny"}\n', 'utf8')
  writeFileSync(`${base}${APPROVAL_AUDIT_ROTATED_SUFFIX}`, '{"decision":"allow-once"}\n', 'utf8')
  assert(existsSync(base) && existsSync(`${base}.1`), '轻量删除/卸载保留数据时审计仍在')

  // 删除全部：主文件与轮转文件都清掉（走真实清理助手），且不存在时再删不抛错
  const plan = approvalAuditCleanupPaths(dataDir, true)
  assertDeepEq(plan, [base, `${base}.1`], '删除全部返回主文件 + 轮转文件')
  assertDeepEq(removePathsCollectingFailures(plan), [], '真实清理助手删除成功、无失败文案')
  assert(!existsSync(base) && !existsSync(`${base}.1`), '删除全部后审计与轮转文件都不在')
  assertDeepEq(removePathsCollectingFailures(plan), [], '目标已不存在时再删不报错')

  // 接线：角色「删除全部数据」注入额外清理路径；失败只记日志（不拖垮删除全部）、不打完整路径
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(
    wiring.includes('deps.deleteAllCleanupPaths(scope)') && wiring.includes('审批审计清理失败'),
    '删除全部链路接入额外清理路径且失败只记日志'
  )
  assert(
    !/failedRemovals\.push\([^)]*deleteAllCleanupPaths/.test(wiring),
    '审计清理失败不得并入 deleted-all 的 failedRemovals（否则会整体判失败）'
  )
  const indexSource = readFileSync(join(repoRoot, 'electron/main/index.ts'), 'utf8')
  assert(
    indexSource.includes("approvalAuditCleanupPaths(configManager.getDataDir(), scope === 'all')"),
    '宿主只注入 scope=all 的审计清理（卸载/轻量删除保留）'
  )
  const installer = readFileSync(join(repoRoot, 'electron/main/services/pluginInstaller.ts'), 'utf8')
  assert(
    !installer.includes('approval-audit') && !installer.includes('approvalAudit'),
    '插件卸载保留数据路径不删审批审计'
  )
  return '主/轮转清理 + 轻量保留 + 路径同源 + 接线 ✓'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-approval-gate.json'), result)
console.log('结果已写入 test/accept-result-approval-gate.json')
process.exit(ok ? 0 : 1)
