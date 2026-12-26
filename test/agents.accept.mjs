// test/agents.accept.mjs —— 多 Agent 管理/协作工作台（P1a–P2）
//
// 只 bundle 真源码，不连真网关、不读写真实 openclaw.json：
//   1) roster/workboard/sessions 纯解析；
//   2) service 用注入 runner/configText 验证 CLI 参数、回退与错误映射；
//   3) IPC 用 fake registrar 验证通道/信封/参数校验。

import { EventEmitter } from 'node:events'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  resolveNodePath,
  printResult,
  writeJson,
  __dirname,
  repoRoot,
  waitFor
} from './_lib.mjs'

const bundles = {
  roster: 'electron/main/agents/roster.ts',
  workboard: 'electron/main/agents/workboard.ts',
  sessions: 'electron/main/agents/sessions.ts',
  service: 'electron/main/agents/service.ts',
  chat: 'electron/main/agents/chat.ts',
  acp: 'electron/main/agents/acp.ts',
  harness: 'electron/main/agents/harness.ts',
  dshHarness: 'electron/main/agents/harnesses/dsh.ts',
  kimiHarness: 'electron/main/agents/harnesses/kimi.ts',
  acpArgSafety: 'electron/main/agents/acpArgSafety.ts',
  acpProbe: 'electron/main/agents/harnesses/acpProbe.ts',
  qoderHarness: 'electron/main/agents/harnesses/qoder.ts',
  traeHarness: 'electron/main/agents/harnesses/trae.ts',
  clineHarness: 'electron/main/agents/harnesses/cline.ts',
  codebuddyHarness: 'electron/main/agents/harnesses/codebuddy.ts',
  codebuddyAuthPath: 'electron/main/agents/harnesses/codebuddyAuthPath.ts',
  workbuddyDesktop: 'electron/main/agents/harnesses/workbuddyDesktop.ts',
  workbuddyHarness: 'electron/main/agents/harnesses/workbuddy.ts',
  agentDefinitions: 'electron/main/agents/harnesses/agentDefinitions.ts',
  acpInstaller: 'electron/main/agents/acpInstaller.ts',
  acpHarnessInit: 'src/views/agents/acpHarnessInit.ts',
  openClawPaths: 'electron/main/openClawPaths.ts',
  workflow: 'electron/main/agents/workflow.ts',
  workflowRoute: 'electron/main/services/workflowRoute.ts',
  workflowShared: 'electron/shared/agentsWorkflow.ts',
  workflowLogsShared: 'electron/shared/agentsWorkflowLogs.ts',
  workflowLogCache: 'src/views/agents/workflowLogCache.ts',
  externalCliHarness: 'electron/main/agents/harnesses/externalCliHarness.ts',
  acpChat: 'electron/main/agents/acpChat.ts',
  acpGatewayCall: 'electron/main/agents/acpGatewayCall.ts',
  ipc: 'electron/main/ipc/host/agents.ts',
  ipcConstants: 'electron/shared/agentsIpc.ts'
}

const mods = {}
for (const [key, entry] of Object.entries(bundles)) {
  mods[key] = await import(
    pathToFileURL(bundleEntry(entry, `agents-${key}.mjs`)).href
  )
}

const { buildAgentRoster } = mods.roster
const {
  isValidWorkboardCardId,
  mapWorkboardListPayload,
  mapWorkboardShowPayload,
  readWorkboardPluginStatus
} = mods.workboard
const { buildSessionChain, mapSessionsPayload } = mods.sessions
const { createAgentsClient } = mods.service
const { createAgentsChatService } = mods.chat
const { findExecutableOnPath } = mods.acp
const { createAcpHarnessClient } = mods.harness
const {
  applyDshAcpModelPatch,
  parseDshApiKeyEnv,
  parseDshConfigDump,
  parseDshCredentials
} = mods.dshHarness
const { probeAcpHarness, redactAcpDiagnosticText } = mods.acpProbe
const { executeAcpHarnessInit } = mods.acpHarnessInit
const { buildOpenClawEnv } = mods.openClawPaths
const {
  mapWorkflowSnapshot,
  mapWorkflowChanged,
  mapWorkflowMessage,
  mapWorkflowHistory,
  parseWorkflowHistoryRequest,
  clipWorkflowText
} = mods.workflow
const { createWorkflowRoute } = mods.workflowRoute
const { buildWorkflowForest, summarizeWorkflow } = mods.workflowShared
const {
  mergeWorkflowLogs,
  filterWorkflowLogsBySession,
  latestWorkflowActivity,
  workflowLogPreview,
  WORKFLOW_LOG_LIMIT_PER_SESSION,
  WORKFLOW_LOG_LIMIT_TOTAL,
  WORKFLOW_LOG_UNKNOWN_SESSION
} = mods.workflowLogsShared
const { isAuthFailureReason } = mods.externalCliHarness
const { registerAgentsIpc } = mods.ipc
const { AGENTS_IPC, AGENTS_CHAT_EVENTS } = mods.ipcConstants
const routeLib = await import(
  pathToFileURL(join(repoRoot, 'resources', 'workflow-route-lib.mjs')).href
)
const acpMetaModule = await import(
  pathToFileURL(join(repoRoot, 'resources', 'workflow-acp-meta.mjs')).href
)
const { createAcpMetaReader } = acpMetaModule
const transcriptLib = await import(
  pathToFileURL(join(repoRoot, 'resources', 'workflow-transcript-lib.mjs')).href
)
const transcriptReaderModule = await import(
  pathToFileURL(join(repoRoot, 'resources', 'workflow-transcript-reader.mjs')).href
)
const { createTranscriptReader } = transcriptReaderModule
const {
  buildWorkflowTaskGraph,
  extractSessionTasks,
  mergeArchivedChildMessages,
  parseArchiveJsonl,
  parseSubagentCompletionBlocks
} = transcriptLib
const {
  classifyWorkflowEvent,
  sanitizeWorkflowEvent,
  sanitizeWorkflowSnapshot,
  sanitizeWorkflowHistory,
  decodeAcpSessionKey,
  buildAcpMetaMap,
  attachAcpMeta
} = routeLib

const r = new Recorder('多 Agent 管理/协作工作台（P1a–P2 + 工作流 V1）')

async function assertReject(fn, code, label) {
  let error
  try {
    await fn()
  } catch (value) {
    error = value
  }
  assert(Boolean(error), `${label} 应当被拒绝`)
  assertEq(error.code, code, `${label} 错误码`)
}

const config = {
  agents: {
    defaults: { systemAgent: { agentId: 'main' } },
    entries: {
      main: {
        name: '主 Agent',
        workspace: '/ws/main',
        model: { primary: 'deepseek/deepseek-chat' },
        skills: ['work', 'research'],
        subagents: { allowAgents: ['alpha', 'beta'], delegationMode: 'prefer' }
      },
      alpha: {
        workspace: '/ws/alpha',
        identity: { name: 'Alpha' }
      },
      feiyu: {
        workspace: '/ws/feiyu',
        skills: []
      }
    }
  },
  bindings: [
    {
      agentId: 'alpha',
      match: { channel: 'telegram', accountId: '*', peer: { kind: 'group', id: 'g1' } }
    },
    { agentId: 'alpha', match: { channel: 'qqbot', guildId: 'guild-1' } }
  ]
}

const cliItems = [
  {
    id: 'main',
    workspace: '/ws/main',
    agentDir: '/agents/main/agent',
    bindings: 0,
    isDefault: true,
    routes: ['default (no explicit rules)']
  },
  {
    id: 'alpha',
    workspace: '/ws/alpha',
    agentDir: '/agents/alpha/agent',
    bindings: 2,
    isDefault: false,
    bindingDetails: ['telegram accountId=*', 'qqbot guild=guild-1']
  },
  {
    id: 'feiyu',
    workspace: '/ws/feiyu',
    agentDir: '/agents/feiyu/agent',
    bindings: 0,
    isDefault: false,
    name: 'feiyu',
    createdVia: 'operator',
    createdAt: 1797696665470
  }
]

await r.check('R1', 'roster：CLI 元数据 + 配置静态字段合并', () => {
  const view = buildAgentRoster({
    config,
    cliItems,
    managedAgents: { feiyu: 'character' }
  })
  assertEq(view.source, 'cli', '有 CLI 输出时 source=cli')
  assertEq(view.systemAgentId, 'main', 'systemAgent 归一化')
  assertEq(view.agents.length, 3, '三路 Agent 合并')
  const main = view.agents.find((agent) => agent.id === 'main')
  assertEq(main.name, '主 Agent', '配置 name 优先')
  assertEq(main.model, 'deepseek/deepseek-chat', '对象 model 取 primary')
  assertEq(main.isDefault, true, 'CLI isDefault')
  assertEq(main.isSystemAgent, true, 'systemAgent 标记')
  assertDeepEq(main.allowAgents, ['alpha', 'beta'], 'allowAgents')
  assertEq(main.delegationMode, 'prefer', 'delegationMode')
  assertDeepEq(main.skills, ['work', 'research'], 'skills')
  const alpha = view.agents.find((agent) => agent.id === 'alpha')
  assertEq(alpha.name, 'Alpha', 'identity.name 兜底')
  assertEq(alpha.bindings.length, 2, '配置 bindings 过滤到 alpha')
  assertEq(alpha.bindings[0].channel, 'telegram', '绑定渠道')
  assertEq(alpha.bindings[0].peer.id, 'g1', 'peer 保留')
  assertEq(alpha.bindings[1].guildId, 'guild-1', 'guildId 保留')
  const feiyu = view.agents.find((agent) => agent.id === 'feiyu')
  assertEq(feiyu.managedBy, 'character', '角色模块托管标记')
  assertDeepEq(feiyu.skills, [], '显式空 skills 不丢')
  assertEq(feiyu.createdAt, 1797696665470, 'createdAt 透传')
  return '合并字段 ✓'
})

await r.check('R2', 'roster：CLI 失败/无输出回退配置；旧 agents.list 兼容', () => {
  const fallback = buildAgentRoster({
    config,
    cliItems: null,
    warnings: ['Agent CLI 执行失败，已回退配置']
  })
  assertEq(fallback.source, 'config', 'CLI 回退 source=config')
  assertEq(fallback.agents.length, 3, '仍能读出配置中的 Agent')
  assertEq(fallback.agents.find((agent) => agent.id === 'main').isDefault, true, '按 systemAgent 推导默认')
  assertEq(fallback.warnings.length, 1, 'warning 透传')

  const legacy = buildAgentRoster({
    config: {
      agents: { list: [{ id: 'old-a', workspace: '/ws/old-a' }, { id: 'old-b' }] }
    },
    cliItems: null
  })
  assertEq(legacy.agents.length, 2, '旧 agents.list 数组可读')
  assertEq(legacy.agents[0].id, 'old-a', '旧列表保留 id')
  assertEq(legacy.systemAgentId, null, '无 systemAgent')
  return '回退与旧格式 ✓'
})

await r.check('W1', 'Workboard 状态：enabled/disabled/deny/allow/plugins-disabled/config-missing', () => {
  assertEq(
    readWorkboardPluginStatus({ plugins: { entries: { workboard: { enabled: true } } } }).enabled,
    true,
    'entry.enabled=true'
  )
  assertEq(
    readWorkboardPluginStatus({ plugins: { entries: { workboard: { enabled: false } } } }).reason,
    'disabled',
    'entry 禁用'
  )
  assertEq(
    readWorkboardPluginStatus({ plugins: { deny: ['WorkBoard'] } }).reason,
    'denied',
    'deny 大小写归一'
  )
  assertEq(
    readWorkboardPluginStatus({
      plugins: { allow: ['other'], entries: { workboard: { enabled: true } } }
    }).reason,
    'not-allowed',
    '不在 allow 白名单'
  )
  assertEq(
    readWorkboardPluginStatus({ plugins: { enabled: false } }).reason,
    'plugins-disabled',
    '插件系统全局关闭'
  )
  assertEq(readWorkboardPluginStatus(null).reason, 'config-missing', '无配置')
  assertEq(isValidWorkboardCardId('7e02f90f-fefb-4931-b896-220f35e32f85'), true, 'UUID 合法')
  assertEq(isValidWorkboardCardId('7e02f90f'), true, '前缀合法')
  assertEq(isValidWorkboardCardId('-bad'), false, '不允许前导 -')
  assertEq(isValidWorkboardCardId('has space'), false, '不允许空白')
  return '状态与 id 校验 ✓'
})

await r.check('W2', 'Workboard 卡片解析：事件/可选字段/缺失 id 过滤/show', () => {
  const payload = {
    cards: [
      {
        id: 'card-1',
        title: '调研竞品',
        status: 'running',
        priority: 'high',
        labels: ['p0', 2, 'research'],
        notes: '备注',
        agentId: 'main',
        createdAt: 1,
        updatedAt: 2,
        startedAt: 3,
        sessionKey: 'agent:main:subagent:1',
        events: [
          { id: 'e1', kind: 'created', at: 1, toStatus: 'todo' },
          { kind: 'moved', at: 2, fromStatus: 'todo', toStatus: 'running' }
        ]
      },
      {
        id: 'card-2',
        title: '关联执行字段',
        status: 'todo',
        execution: { sessionKey: 'agent:main:subagent:2' }
      },
      { title: '没有 id 应过滤', status: 'todo' }
    ]
  }
  const cards = mapWorkboardListPayload(payload)
  assertEq(cards.length, 2, '缺失 id 的卡片被过滤')
  assertEq(cards[0].title, '调研竞品', 'title')
  assertDeepEq(cards[0].labels, ['p0', 'research'], 'labels 只保留字符串')
  assertEq(cards[0].sessionKey, 'agent:main:subagent:1', 'sessionKey')
  assertEq(cards[0].events.length, 2, 'events')
  assertEq(cards[0].events[1].fromStatus, 'todo', '事件 fromStatus')
  assertEq(cards[1].sessionKey, 'agent:main:subagent:2', 'execution.sessionKey 兜底')
  const shown = mapWorkboardShowPayload({ card: { id: 'card-1', title: 'x' } })
  assertEq(shown.id, 'card-1', 'show 解析')
  assertEq(shown.status, 'todo', '缺失 status 默认 todo')
  return '卡片字段与事件 ✓'
})

await r.check('S1', 'sessions 解析：计数/上限/父子字段/事件缺失容错', () => {
  const view = mapSessionsPayload({
    totalCount: 7,
    limitApplied: 100,
    hasMore: true,
    sessions: [
      {
        agentId: 'main',
        key: 'agent:main:main',
        sessionId: 's1',
        label: '主会话',
        status: 'active',
        kind: 'direct',
        model: 'deepseek-chat',
        modelProvider: 'deepseek',
        totalTokens: 100,
        totalTokensFresh: true,
        contextTokens: 200,
        updatedAt: 123,
        parentSessionKey: 'agent:main:root',
        spawnedBy: 'agent:main:root',
        spawnDepth: 2,
        subagentRole: 'worker',
        runtimeLabel: 'native'
      },
      { agentId: 'alpha', key: 'agent:alpha:x' },
      { agentId: 'alpha' }
    ]
  })
  assertEq(view.count, 2, '缺 key 行过滤')
  assertEq(view.totalCount, 7, 'totalCount')
  assertEq(view.limitApplied, 100, 'limitApplied')
  assertEq(view.hasMore, true, 'hasMore')
  const main = view.sessions.find((session) => session.agentId === 'main')
  assertEq(main.parentSessionKey, 'agent:main:root', 'parentSessionKey')
  assertEq(main.spawnedBy, 'agent:main:root', 'spawnedBy')
  assertEq(main.totalTokens, 100, 'totalTokens')
  assertEq(main.totalTokensFresh, true, 'totalTokensFresh')
  assertEq(main.modelProvider, 'deepseek', 'modelProvider')
  assertEq(view.sessions.find((session) => session.agentId === 'alpha').label, undefined, '缺 label')
  return '会话字段 ✓'
})

await r.check('S2', '会话父链：正常链/缺失父节点/成环不无限', () => {
  const sessions = [
    { agentId: 'main', key: 'agent:main:root' },
    { agentId: 'main', key: 'agent:main:main', parentSessionKey: 'agent:main:root' },
    {
      agentId: 'main',
      key: 'agent:main:subagent:child',
      parentSessionKey: 'agent:main:main',
      spawnedBy: 'agent:main:main'
    },
    { agentId: 'main', key: 'cycle-a', parentSessionKey: 'cycle-b' },
    { agentId: 'main', key: 'cycle-b', parentSessionKey: 'cycle-a' },
    { agentId: 'main', key: 'orphan', parentSessionKey: 'missing' }
  ]
  const chain = buildSessionChain(sessions, 'agent:main:subagent:child')
  assertDeepEq(
    chain.map((session) => session.key),
    ['agent:main:root', 'agent:main:main', 'agent:main:subagent:child'],
    '从子到父完整链路'
  )
  const cycle = buildSessionChain(sessions, 'cycle-a')
  assert(cycle.length <= 2, '成环不无限')
  const orphan = buildSessionChain(sessions, 'orphan')
  assertDeepEq(orphan.map((session) => session.key), ['orphan'], '父节点缺失停在自身')
  assertDeepEq(buildSessionChain(sessions, 'missing'), [], '起点不存在返回空')
  return '父链 ✓'
})

const runnerCalls = []
const fakeRunner = {
  async run(args) {
    runnerCalls.push(args)
    if (args[0] === 'agents') return { code: 0, stdout: JSON.stringify(cliItems), stderr: '' }
    if (args[0] === 'workboard' && args[1] === 'list') {
      return { code: 0, stdout: JSON.stringify({ cards: [{ id: 'card-1', title: 'T', status: 'todo' }] }), stderr: '' }
    }
    if (args[0] === 'workboard' && args[1] === 'show') {
      return { code: 0, stdout: JSON.stringify({ card: { id: args[2], title: 'T', status: 'todo' } }), stderr: '' }
    }
    if (args[0] === 'sessions') {
      return { code: 0, stdout: JSON.stringify({ sessions: [{ agentId: 'main', key: 'k' }], totalCount: 1 }), stderr: '' }
    }
    return { code: 1, stdout: '', stderr: 'unknown' }
  }
}

await r.check('V1', 'service：CLI 参数、roster/workboard/sessions 读取', async () => {
  const enabledConfig = {
    plugins: { entries: { workboard: { enabled: true } } },
    agents: config.agents,
    bindings: config.bindings
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: fakeRunner,
    configText: () => JSON.stringify(enabledConfig),
    managedAgents: { feiyu: 'character' }
  })
  runnerCalls.length = 0
  const roster = await client.listRoster()
  assertDeepEq(runnerCalls[0], ['agents', 'list', '--json', '--bindings'], 'agents list 参数')
  assertEq(roster.source, 'cli', 'roster 走 CLI')
  const status = await client.getWorkboardStatus()
  assertEq(status.enabled, true, 'Workboard 启用状态')
  const cards = await client.listWorkboardCards()
  assertEq(cards.enabled, true, 'Workboard 列表可用')
  assertEq(cards.cards[0].id, 'card-1', '卡片解析')
  const card = await client.getWorkboardCard('card-1')
  assertEq(card.card.id, 'card-1', 'show 解析')
  assertDeepEq(runnerCalls[runnerCalls.length - 1], ['workboard', 'show', 'card-1', '--json'], 'show 参数')
  const sessions = await client.listSessions()
  assertEq(sessions.sessions[0].agentId, 'main', 'sessions 解析')
  return 'CLI 参数与读取 ✓'
})

await r.check('V2', 'service：CLI 失败回退、Workboard 禁用、错误映射、非法 id', async () => {
  const disabledConfig = {
    plugins: { entries: { workboard: { enabled: false } } },
    agents: config.agents
  }
  const fallbackClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'agents') return { code: 1, stdout: '', stderr: 'fail' }
        if (args[0] === 'sessions') return { code: 1, stdout: '', stderr: 'fail' }
        return { code: 1, stdout: '', stderr: 'fail' }
      }
    },
    configText: () => JSON.stringify(disabledConfig)
  })
  const roster = await fallbackClient.listRoster()
  assertEq(roster.source, 'config', 'agents CLI 失败回退配置')
  assert(roster.warnings.some((item) => item.includes('Agent CLI 执行失败')), '回退 warning')
  const cards = await fallbackClient.listWorkboardCards()
  assertEq(cards.enabled, false, 'Workboard 禁用')
  assertEq(cards.reason, 'disabled', '禁用原因')
  assertEq(cards.cards.length, 0, '禁用不返回卡片')
  let sessionError
  try {
    await fallbackClient.listSessions()
  } catch (error) {
    sessionError = error
  }
  assertEq(sessionError?.code, 'OPENCLAW_NOT_READY', 'sessions CLI 失败映射')
  let invalidError
  try {
    await fallbackClient.getWorkboardCard('../bad')
  } catch (error) {
    invalidError = error
  }
  assertEq(invalidError?.code, 'VALIDATION_ERROR', '非法卡片 id 拒绝')
  return '回退与错误映射 ✓'
})

await r.check('IPC1', 'IPC：只读通道注册、成功信封、show 参数校验', async () => {
  const handlers = new Map()
  const ipc = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    }
  }
  const calls = []
  const client = {
    async listRoster() {
      return { agents: [], systemAgentId: null, source: 'config', warnings: [] }
    },
    async getWorkboardStatus() {
      return { enabled: true }
    },
    async listWorkboardCards() {
      return { enabled: true, cards: [] }
    },
    async getWorkboardCard(id) {
      calls.push(id)
      return { enabled: true, card: { id, title: 'T', status: 'todo', labels: [], events: [] } }
    },
    async listSessions() {
      return { sessions: [], count: 0, totalCount: 0, limitApplied: null, hasMore: false }
    }
  }
  registerAgentsIpc(ipc, { client })
  assertDeepEq(
    [...handlers.keys()].sort(),
    Object.values(AGENTS_IPC).sort(),
    '所有契约通道都已注册'
  )
  assert(
    !Object.values(AGENTS_IPC).some(
      (channel) => channel === 'agents:workboard:move' || channel === 'agents:workboard:dispatch'
    ),
    'Workboard 改状态/派发通道已移除（A-1）'
  )
  const roster = await handlers.get(AGENTS_IPC.rosterList)(null)
  assertEq(roster.ok, true, 'roster 成功信封')
  const show = await handlers.get(AGENTS_IPC.workboardShow)(null, 'card-1')
  assertEq(show.ok, true, 'show 成功信封')
  assertDeepEq(calls, ['card-1'], 'show 参数传入 client')
  const invalid = await handlers.get(AGENTS_IPC.workboardShow)(null, '-bad')
  assertEq(invalid.ok, false, '非法 id 失败信封')
  assertEq(invalid.error.code, 'VALIDATION_ERROR', '非法 id 错误码')
  assertDeepEq(calls, ['card-1'], '非法 id 不调用 client')
  return '通道/信封/参数校验 ✓'
})

await r.check('IPC2', 'IPC：client 异常转统一信封（未知异常兜底）', async () => {
  const handlers = new Map()
  const ipc = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    }
  }
  const client = {
    async listRoster() {
      throw new Error('boom')
    },
    async getWorkboardStatus() {
      return { enabled: true }
    },
    async listWorkboardCards() {
      return { enabled: true, cards: [] }
    },
    async getWorkboardCard() {
      return { enabled: true }
    },
    async listSessions() {
      return { sessions: [], count: 0, totalCount: 0, limitApplied: null, hasMore: false }
    }
  }
  registerAgentsIpc(ipc, { client })
  const result = await handlers.get(AGENTS_IPC.rosterList)(null)
  assertEq(result.ok, false, '失败信封')
  assertEq(result.error.code, 'DB_ERROR', '未知异常兜底 DB_ERROR')
  assertEq(result.error.message, 'boom', '消息透传（不含内部栈）')
  return '失败信封 ✓'
})

await r.check('V3', 'service 写方法：协作/默认/编辑/创建/删除', async () => {
  const patches = []
  const calls = []
  const writerRunner = {
    async run(args) {
      calls.push(args)
      if (args[0] === 'agents' && args[1] === 'add') {
        return {
          code: 0,
          stdout: JSON.stringify({
            agentId: 'gamma',
            name: 'gamma',
            workspace: '/ws/gamma',
            agentDir: '/agents/gamma/agent'
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agents' && args[1] === 'delete') {
        return {
          code: 0,
          stdout: JSON.stringify({
            agentId: 'alpha',
            removed: [{ path: '/ws/alpha' }, { path: '/agents/alpha/sessions' }],
            failed: [{ path: '/agents/alpha/agent', reason: 'EPERM' }],
            cronCleanupSkipped: true
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: writerRunner,
    configText: () => JSON.stringify(config),
    applyPatch: async (patch) => {
      patches.push(patch)
      return { ok: true }
    }
  })

  const collab = await client.updateCollaboration({
    agentId: 'main',
    allowAgents: ['alpha', 'feiyu'],
    delegationMode: 'prefer'
  })
  assertEq(collab.agentId, 'main', '协作配置返回 agentId')
  assertEq(collab.delegationMode, 'prefer', '协作配置返回 delegationMode')
  assertDeepEq(
    patches[0],
    {
      agents: {
        entries: {
          main: {
            subagents: { allowAgents: ['alpha', 'feiyu'], delegationMode: 'prefer' }
          }
        }
      }
    },
    '协作配置 patch'
  )
  await assertReject(
    () => client.updateCollaboration({ agentId: 'main', allowAgents: ['missing'] }),
    'VALIDATION_ERROR',
    '可委派目标不存在'
  )
  await assertReject(
    () => client.updateCollaboration({ agentId: 'main', allowAgents: ['alpha'], delegationMode: 'bad' }),
    'VALIDATION_ERROR',
    '非法委托模式'
  )

  const defaultResult = await client.setDefaultAgent('alpha')
  assertEq(defaultResult.agentId, 'alpha', '设置默认返回')
  assertDeepEq(
    patches[1],
    { agents: { defaults: { systemAgent: { agentId: 'alpha' } } } },
    '设置默认 patch'
  )

  const absWorkspace = process.platform === 'win32' ? 'D:/ws/alpha2' : '/ws/alpha2'
  await client.updateAgent({
    agentId: 'alpha',
    name: 'Alpha 2',
    model: 'deepseek/chat',
    workspace: absWorkspace
  })
  assertDeepEq(
    patches[2],
    {
      agents: {
        entries: {
          alpha: { name: 'Alpha 2', model: 'deepseek/chat', workspace: absWorkspace }
        }
      }
    },
    '编辑基础信息 patch'
  )
  await assertReject(
    () => client.updateAgent({ agentId: 'alpha', workspace: 'relative/path' }),
    'VALIDATION_ERROR',
    '相对 workspace 拒绝'
  )
  await assertReject(
    () =>
      client.updateAgent({
        agentId: 'alpha',
        workspace: process.platform === 'win32' ? 'C:/' : '/'
      }),
    'VALIDATION_ERROR',
    '文件系统根目录 workspace 拒绝'
  )
  await assertReject(
    () =>
      client.updateAgent({
        agentId: 'alpha',
        workspace: join('C:/fake-umi', 'config', '.openclaw')
      }),
    'VALIDATION_ERROR',
    '配置目录 workspace 拒绝'
  )

  calls.length = 0
  const defaultWorkspace = join('C:/fake-umi', 'config', '.openclaw', 'workspace-gamma')
  const created = await client.createAgent({ id: 'gamma', name: 'Gamma', model: 'deepseek/chat' })
  assertEq(created.agentId, 'gamma', '创建返回 agentId')
  assertEq(created.name, 'Gamma', '创建返回显示名')
  assertDeepEq(
    calls[0],
    [
      'agents',
      'add',
      'gamma',
      '--workspace',
      defaultWorkspace,
      '--non-interactive',
      '--json',
      '--model',
      'deepseek/chat'
    ],
    'agents add 参数'
  )
  assertDeepEq(
    patches[3],
    { agents: { entries: { gamma: { name: 'Gamma' } } } },
    '创建后补显示名'
  )
  await assertReject(() => client.createAgent({ id: 'openclaw' }), 'VALIDATION_ERROR', '保留 id 拒绝')
  await assertReject(() => client.createAgent({ id: 'alpha' }), 'CONFLICT', '重复 id 拒绝')
  await assertReject(
    () => client.createAgent({ id: 'gamma', workspace: 'relative/path' }),
    'VALIDATION_ERROR',
    '创建相对 workspace 拒绝'
  )

  calls.length = 0
  const deleted = await client.deleteAgent('alpha')
  assertDeepEq(calls[0], ['agents', 'delete', 'alpha', '--force', '--json'], 'agents delete 参数')
  assertEq(deleted.removedCount, 2, 'removed 计数')
  assertEq(deleted.failedCount, 1, 'failed 计数')
  assertEq(deleted.cronCleanupSkipped, true, 'cron 跳过标记')
  await assertReject(() => client.deleteAgent('feiyu'), 'VALIDATION_ERROR', '角色托管 Agent 拒绝')
  await assertReject(() => client.deleteAgent('main'), 'VALIDATION_ERROR', 'main 拒绝')
  await assertReject(
    () => client.updateAgent({ agentId: 'feiyu', name: '改名' }),
    'VALIDATION_ERROR',
    '角色托管 Agent 编辑拒绝'
  )
  await assertReject(
    () => client.setDefaultAgent('feiyu'),
    'VALIDATION_ERROR',
    '角色托管 Agent 设为默认拒绝'
  )
  await assertReject(
    () => client.updateCollaboration({ agentId: 'feiyu', allowAgents: [] }),
    'VALIDATION_ERROR',
    '角色托管 Agent 协作编辑拒绝'
  )
  return '写方法 ✓'
})

await r.check('V3b', '单 Agent 隐式配置（无 agents.entries）：渠道绑定/编辑/新建不被误判', async () => {
  const implicit = { agents: { defaults: { workspace: '/ws/main' } } }
  const calls = []
  const patches = []
  const implicitRunner = {
    async run(args) {
      calls.push(args)
      if (args[0] === 'channels' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify({ chat: {} }), stderr: '' }
      }
      if (args[0] === 'agents' && args[1] === 'bindings') {
        return { code: 0, stdout: '[]', stderr: '' }
      }
      if (args[0] === 'agents' && args[1] === 'add') {
        return { code: 0, stdout: JSON.stringify({ agentId: 'demo' }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: implicitRunner,
    configText: () => JSON.stringify(implicit),
    applyPatch: async (patch) => {
      patches.push(patch)
      return { ok: true }
    }
  })
  assertDeepEq(
    await client.getAgentChannels('main'),
    [],
    '隐式 main 可读渠道绑定（不再报「不是 agents.entries 形态」）'
  )
  await client.updateAgent({ agentId: 'main', name: '主 Agent' })
  assertDeepEq(
    patches[0],
    { agents: { entries: { main: { name: '主 Agent' } } } },
    '隐式 main 编辑落 entries.main'
  )
  await client.createAgent({ id: 'demo' })
  assert(
    calls.some((call) => call[0] === 'agents' && call[1] === 'add'),
    '隐式配置允许走官方 agents add 新建'
  )
  await assertReject(
    () => client.updateAgent({ agentId: 'ghost', name: 'ghost' }),
    'NOT_FOUND',
    '隐式模式仍只认合成出的当前 Agent'
  )

  const systemAgentClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: implicitRunner,
    configText: () =>
      JSON.stringify({ agents: { defaults: { systemAgent: { agentId: 'foo' } } } }),
    applyPatch: async () => ({ ok: true })
  })
  assertDeepEq(
    await systemAgentClient.getAgentChannels('main'),
    [],
    'systemAgent 不改变隐式成员，仍为 main'
  )
  await assertReject(
    () => systemAgentClient.updateAgent({ agentId: 'foo', name: 'foo' }),
    'NOT_FOUND',
    'systemAgent 指定的 id 不被当作已配置成员'
  )

  const explicitNullClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: implicitRunner,
    configText: () => JSON.stringify({ agents: { entries: null } }),
    applyPatch: async () => ({ ok: true })
  })
  await assertReject(
    () => explicitNullClient.getAgentChannels('main'),
    'VALIDATION_ERROR',
    '显式 entries:null 不隐式生成 main'
  )
  const explicitListClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: implicitRunner,
    configText: () => JSON.stringify({ agents: { list: null } }),
    applyPatch: async () => ({ ok: true })
  })
  await assertReject(
    () => explicitListClient.getAgentChannels('main'),
    'VALIDATION_ERROR',
    '显式 list:null 不隐式生成 main'
  )
  return '隐式单 Agent 可管理 ✓'
})

await r.check('V4', 'service 渠道：列表映射/多账号阻塞/角色托管拒绝', async () => {
  const channelRunner = {
    async run(args) {
      if (args[0] === 'channels' && args[1] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify({
            chat: {
              qqbot: { label: 'QQ', accounts: ['default'], installed: true },
              slack: { label: 'Slack', accounts: ['a', 'b'], installed: true }
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agents' && args[1] === 'bindings') {
        return {
          code: 0,
          stdout: JSON.stringify([{ agentId: 'alpha', match: { channel: 'qqbot' } }]),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: channelRunner,
    configText: () => JSON.stringify(config)
  })
  const channels = await client.getAgentChannels('alpha')
  assertEq(channels.length, 2, '渠道数')
  assertEq(channels[0].id, 'qqbot', '按 label 排序：QQ 在前')
  assertEq(channels[0].bound, true, '当前 Agent 已绑定')
  assertEq(channels[1].blockedReason, 'multi-account', '多账号渠道阻塞')
  const setResult = await client.setAgentChannels('alpha', ['qqbot'])
  assertDeepEq(setResult.added, [], '无新增')
  assertDeepEq(setResult.removed, [], '无移除')
  await assertReject(
    () => client.setAgentChannels('feiyu', []),
    'VALIDATION_ERROR',
    '角色托管渠道拒绝'
  )
  return '渠道映射 ✓'
})

await r.check('V5', 'service 启用 Workboard：成功/未接线', async () => {
  const configText = () => JSON.stringify(config)
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText,
    enableWorkboard: async () => ({ ok: true, alreadyEnabled: false })
  })
  const result = await client.enableWorkboard()
  assertEq(result.enabled, true, '启用成功')
  assertEq(result.alreadyEnabled, false, '首次启用')
  const noWiring = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText
  })
  await assertReject(() => noWiring.enableWorkboard(), 'PLUGIN_OPERATION_FAILED', '未接线拒绝')
  return 'Workboard 启用 ✓'
})

await r.check('V6', 'service 角色模板/团队预设：参数、结果解析与校验', async () => {
  const calls = []
  const teamRunner = {
    async run(args) {
      calls.push(args)
      if (args[0] === 'agents' && args[1] === 'add') {
        return {
          code: 0,
          stdout: JSON.stringify({
            agentId: 'role-smoke',
            name: 'role-smoke',
            workspace: '/ws/role-smoke',
            agentDir: '/agents/role-smoke/agent'
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agents' && args[1] === 'team' && args[2] === 'create') {
        return {
          code: 0,
          stdout: JSON.stringify({
            coordinatorId: 'team2-coordinator',
            agents: [
              { agentId: 'team2-coordinator' },
              { agentId: 'team2-researcher' },
              { agentId: 'team2-writer' },
              { agentId: 'team2-reviewer' }
            ],
            ambientOwnerId: 'main',
            note: 'ambient owner stays main'
          }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: teamRunner,
    configText: () => JSON.stringify(config)
  })

  const roleWorkspace = join('C:/fake-umi', 'config', '.openclaw', 'workspace-role-smoke')
  await client.createAgent({ id: 'role-smoke', role: 'researcher' })
  assertDeepEq(
    calls[0],
    [
      'agents',
      'add',
      'role-smoke',
      '--role',
      'researcher',
      '--workspace',
      roleWorkspace,
      '--non-interactive',
      '--json'
    ],
    'agents add --role 参数'
  )
  await assertReject(
    () => client.createAgent({ id: 'bad-role', role: 'Bad Role' }),
    'VALIDATION_ERROR',
    '非法角色名'
  )

  const teamRoot = process.platform === 'win32' ? 'D:/ws/team2' : '/ws/team2'
  const team = await client.createTeam({ prefix: 'team2', workspaceRoot: teamRoot })
  assertDeepEq(
    calls[1],
    [
      'agents',
      'team',
      'create',
      '--non-interactive',
      '--json',
      '--prefix',
      'team2',
      '--workspace-root',
      teamRoot
    ],
    'agents team create 参数'
  )
  assertEq(team.coordinatorId, 'team2-coordinator', 'coordinatorId')
  assertDeepEq(
    team.agentIds,
    ['team2-coordinator', 'team2-researcher', 'team2-writer', 'team2-reviewer'],
    '团队 agentIds'
  )
  assertEq(team.ambientOwnerId, 'main', 'ambientOwnerId')
  assertEq(team.note, 'ambient owner stays main', 'note')
  await assertReject(
    () => client.createTeam({ prefix: 'Bad Prefix' }),
    'VALIDATION_ERROR',
    '非法团队前缀'
  )
  await assertReject(
    () => client.createTeam({ workspaceRoot: 'relative/root' }),
    'VALIDATION_ERROR',
    '团队相对 workspace'
  )
  return '角色/团队参数 ✓'
})

await r.check('V7', 'service P2：任务创建/停止会话与校验', async () => {
  const calls = []
  const wbConfig = { ...config, plugins: { entries: { workboard: { enabled: true } } } }
  const runner = {
    async run(args) {
      calls.push(args)
      if (args[0] === 'workboard' && args[1] === 'create') {
        return {
          code: 0,
          stdout: JSON.stringify({ card: { id: 'card-1', title: '新任务', status: 'todo', labels: [] } }),
          stderr: ''
        }
      }
      if (args[0] === 'gateway' && args[1] === 'call' && args[2] === 'sessions.abort') {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner,
    configText: () => JSON.stringify(wbConfig),
    gatewayPort: 3213
  })
  const card = await client.createWorkboardCard({
    title: '新任务',
    notes: '上下文',
    agentId: 'alpha',
    status: 'todo',
    priority: 'high',
    labels: ['a', 'b'],
    board: 'default'
  })
  assertEq(card.id, 'card-1', '创建任务返回卡片')
  assertDeepEq(
    calls[0],
    [
      'workboard',
      'create',
      '新任务',
      '--notes=上下文',
      '--status',
      'todo',
      '--priority',
      'high',
      '--agent',
      'alpha',
      '--labels=a,b',
      '--board',
      'default',
      '--json'
    ],
    'create task 参数'
  )
  const aborted = await client.abortSession('agent:main:subagent:1')
  assertEq(aborted.aborted, true, '停止会话')
  assertDeepEq(
    calls[1],
    [
      'gateway',
      'call',
      'sessions.abort',
      '--params',
      '{"key":"agent:main:subagent:1"}',
      '--json',
      '--timeout',
      '20000',
      '--port',
      '3213'
    ],
    'sessions.abort 参数'
  )
  await assertReject(
    () => client.createWorkboardCard({ title: '-bad' }),
    'VALIDATION_ERROR',
    '标题前导 -'
  )
  await assertReject(() => client.abortSession('-bad'), 'VALIDATION_ERROR', '非法会话键')
  const disabledClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner,
    configText: () => JSON.stringify(config)
  })
  await assertReject(
    () => disabledClient.createWorkboardCard({ title: 'x' }),
    'PLUGIN_OPERATION_FAILED',
    'Workboard 未启用拒绝'
  )
  return '任务创建/停止会话 ✓'
})

await r.check('V8', 'service 加固：端口动态生效/协作模式清空/非法输入拒绝', async () => {
  const calls = []
  let port = 3213
  const dynamicClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        calls.push(args)
        if (args[0] === 'gateway') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify(config),
    gatewayPort: () => port
  })
  await dynamicClient.abortSession('agent:main:main')
  port = 4567
  await dynamicClient.abortSession('agent:main:main')
  const portOf = (args) => args[args.indexOf('--port') + 1]
  assertEq(portOf(calls[0]), '3213', '首次使用注册时端口')
  assertEq(portOf(calls[1]), '4567', '端口变更后即时生效')
  await assertReject(
    () => dynamicClient.abortSession('agent:main:bad\nkey'),
    'VALIDATION_ERROR',
    '换行会话键拒绝'
  )

  const patches = []
  const collabClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify(config),
    applyPatch: async (patch) => {
      patches.push(patch)
      return { ok: true }
    }
  })
  await collabClient.updateCollaboration({ agentId: 'main', allowAgents: [], delegationMode: '' })
  assertDeepEq(
    patches[0],
    { agents: { entries: { main: { subagents: { allowAgents: [], delegationMode: null } } } } },
    '协作模式清空 patch'
  )
  const errorClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'sessions') {
          return {
            code: 1,
            stdout: JSON.stringify({ error: { message: 'gateway not reachable' } }),
            stderr: ''
          }
        }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let cliError
  try {
    await errorClient.listSessions()
  } catch (error) {
    cliError = error
  }
  assertEq(cliError?.code, 'OPENCLAW_NOT_READY', 'CLI 错误码')
  assertEq(cliError?.message, 'gateway not reachable', 'CLI stdout JSON 错误信息透出')
  const issueClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run() {
        return {
          code: 1,
          stdout: JSON.stringify({ issues: [{ message: 'bad "x"' }] }),
          stderr: 'SECRET_STDERR'
        }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let issueError
  try {
    await issueClient.listSessions()
  } catch (error) {
    issueError = error
  }
  assertEq(issueError?.message, 'bad "x"', 'issues[0].message 兜底')
  assert(!String(issueError?.message).includes('SECRET_STDERR'), '不读 stderr')
  const plainErrorClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run() {
        return { code: 1, stdout: 'not-json', stderr: 'SECRET_STDERR' }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let plainError
  try {
    await plainErrorClient.listSessions()
  } catch (error) {
    plainError = error
  }
  assertEq(plainError?.message, '读取会话列表失败', '非 JSON 回落固定文案')
  const longErrorClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run() {
        return {
          code: 1,
          stdout: JSON.stringify({ error: { message: 'x'.repeat(300) } }),
          stderr: ''
        }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let longError
  try {
    await longErrorClient.listSessions()
  } catch (error) {
    longError = error
  }
  assertEq(Array.from(String(longError?.message)).length, 200, 'CLI 错误裁剪到 200 字符')
  assert(String(longError?.message).endsWith('…'), '超长错误带省略号')
  const secretClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run() {
        return {
          code: 1,
          stdout: JSON.stringify({
            error: { message: 'failed sk-abcdefgh1234 Bearer abcdefgh12345 task-description' }
          }),
          stderr: ''
        }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let secretError
  try {
    await secretClient.listSessions()
  } catch (error) {
    secretError = error
  }
  assertEq(
    secretError?.message,
    'failed sk-*** Bearer *** task-description',
    'CLI 错误脱敏但不误伤普通单词'
  )
  const blankErrorClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run() {
        return {
          code: 1,
          stdout: JSON.stringify({ error: { message: '\u0000\u0001' } }),
          stderr: ''
        }
      }
    },
    configText: () => JSON.stringify(config)
  })
  let blankError
  try {
    await blankErrorClient.listSessions()
  } catch (error) {
    blankError = error
  }
  assertEq(blankError?.message, '读取会话列表失败', '净化后为空回落固定文案')

  const wsPatches = []
  const wsClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify(config),
    applyPatch: async (patch) => {
      wsPatches.push(patch)
      return { ok: true }
    }
  })
  const allowedWorkspace = join('C:/fake-umi', 'config', '.openclaw', 'workspace-gamma')
  await wsClient.updateAgent({ agentId: 'alpha', workspace: allowedWorkspace })
  assertEq(wsPatches.length, 1, '配置目录下 workspace 允许')
  await assertReject(
    () => wsClient.updateAgent({ agentId: 'alpha', workspace: 'C:/fake-umi' }),
    'VALIDATION_ERROR',
    '数据目录 workspace 拒绝'
  )
  return '加固项 ✓'
})

await r.check('CH1', '直接对话：按 agent 路由/流式事件/默认长空闲超时/取消', async () => {
  const captured = []
  const events = []
  const gateway = {
    createChatStream(input) {
      captured.push(input)
      const iterator = (async function* () {
        yield { index: 1, delta: '你' }
        yield { index: 2, delta: '好' }
      })()
      return {
        iterator,
        result: Promise.resolve({
          text: '你好',
          chunks: 2,
          usage: null,
          model: 'openclaw/alpha',
          aborted: false,
          ms: 1
        }),
        cancel() {}
      }
    }
  }
  const chat = createAgentsChatService({ gateway, now: () => 1000 })
  const result = await chat.send({ agentId: 'alpha', text: '  hi  ' }, (event) => events.push(event))
  assertEq(result.agentId, 'alpha', '返回 agentId')
  assertEq(result.conversationKey, 'conv:agents:alpha:main', '按 agent 隔离会话键')
  assertEq(captured[0].model, 'openclaw/alpha', '模型路由到指定 agent')
  assertEq(captured[0].messages[0].content, 'hi', '输入去首尾空白')
  assertEq(captured[0].idleTimeoutMs, 600000, '长任务默认 10 分钟空闲预算')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert(events.some((event) => event.kind === 'chunk' && event.text === '你'), 'chunk 事件')
  assertEq(events.find((event) => event.kind === 'done')?.text, '你好', 'done 含完整文本')

  let cancelCalled = false
  const slow = createAgentsChatService({
    gateway: {
      createChatStream() {
        const iterator = (async function* () {
          yield { index: 1, delta: 'a' }
          await new Promise(() => {})
        })()
        return {
          iterator,
          result: new Promise(() => {}),
          cancel() {
            cancelCalled = true
          }
        }
      }
    }
  })
  const slowResult = await slow.send({ agentId: 'alpha', text: 'x' }, () => {})
  assertEq(slow.cancel(slowResult.runId), true, '取消活跃运行')
  assertEq(cancelCalled, true, '取消调用 handle.cancel')
  assertEq(slow.cancel('missing'), false, '未知 runId 取消失败')

  const cancelEvents = []
  let releaseIterator = null
  let resolveResult = null
  const cancellable = createAgentsChatService({
    gateway: {
      createChatStream() {
        const iterator = (async function* () {
          yield { index: 1, delta: 'a' }
          await new Promise((resolve) => {
            releaseIterator = resolve
          })
        })()
        const result = new Promise((resolve) => {
          resolveResult = () =>
            resolve({ text: 'a', chunks: 1, usage: null, model: '', aborted: true, ms: 1 })
        })
        return {
          iterator,
          result,
          cancel() {
            releaseIterator?.()
            resolveResult?.()
          }
        }
      }
    }
  })
  const cancellableResult = await cancellable.send(
    { agentId: 'alpha', text: 'x' },
    (event) => cancelEvents.push(event)
  )
  await new Promise((resolve) => setTimeout(resolve, 5))
  assertEq(cancellable.cancel(cancellableResult.runId), true, '取消活跃运行（可结束流）')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const cancelledDone = cancelEvents.find((event) => event.kind === 'done')
  assertEq(cancelledDone?.aborted, true, '取消后 done 标记 aborted')
  assertEq(cancelledDone?.text, 'a', '取消后保留已收到文本')
  assertEq(cancellable.cancel(cancellableResult.runId), false, '流结束后取消返回 false')

  const errorEvents = []
  const failing = createAgentsChatService({
    gateway: {
      createChatStream() {
        const iterator = (async function* () {
          yield { index: 1, delta: '部分' }
          throw new Error('boom')
        })()
        return {
          iterator,
          result: Promise.reject(new Error('boom')),
          cancel() {}
        }
      }
    }
  })
  await failing.send({ agentId: 'alpha', text: 'x' }, (event) => errorEvents.push(event))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert(
    errorEvents.some((event) => event.kind === 'error' && event.error === 'boom'),
    '流错误映射为 error 事件'
  )
  await assertReject(
    () => chat.send({ agentId: '!!!', text: 'x' }, () => {}),
    'VALIDATION_ERROR',
    '不可表示 agentId 拒绝'
  )
  await assertReject(
    () => chat.send({ agentId: 'alpha', text: '   ' }, () => {}),
    'VALIDATION_ERROR',
    '空消息拒绝'
  )
  const blockedChat = createAgentsChatService({
    gateway,
    blockedAgents: ['Feiyu']
  })
  await assertReject(
    () => blockedChat.send({ agentId: 'feiyu', text: 'hi' }, () => {}),
    'VALIDATION_ERROR',
    '托管 Agent 直接对话拒绝'
  )
  const startup = readFileSync(
    join(repoRoot, 'electron', 'main', 'startup', 'agents.ts'),
    'utf8'
  )
  assert(
    startup.includes('blockedAgents: [CHARACTER_AGENT_ID]'),
    '启动接线封锁托管 Agent 直接对话'
  )
  return '直接对话 ✓'
})

await r.check('IPC3', 'IPC 写通道：collaboration/default/create/update/delete/channels/workboard enable', async () => {
  const handlers = new Map()
  const ipc = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    }
  }
  const calls = []
  const client = {
    async listRoster() {
      return { agents: [], systemAgentId: null, source: 'config', warnings: [] }
    },
    async getWorkboardStatus() {
      return { enabled: true }
    },
    async listWorkboardCards() {
      return { enabled: true, cards: [] }
    },
    async getWorkboardCard() {
      return { enabled: true }
    },
    async enableWorkboard() {
      calls.push(['enable'])
      return { enabled: true, alreadyEnabled: false }
    },
    async listSessions() {
      return { sessions: [], count: 0, totalCount: 0, limitApplied: null, hasMore: false }
    },
    async updateCollaboration(input) {
      calls.push(['collab', input])
      return { agentId: 'main', allowAgents: [] }
    },
    async setDefaultAgent(input) {
      calls.push(['default', input])
      return { agentId: 'main' }
    },
    async updateAgent(input) {
      calls.push(['update', input])
      return { agentId: 'main' }
    },
    async createAgent(input) {
      calls.push(['create', input])
      return { agentId: 'gamma' }
    },
    async createTeam(input) {
      calls.push(['team-create', input])
      return { agentIds: ['t-coordinator'], coordinatorId: 't-coordinator' }
    },
    async deleteAgent(input) {
      calls.push(['delete', input])
      return { agentId: 'gamma', removedCount: 0, failedCount: 0, cronCleanupSkipped: false, purgeFailed: false }
    },
    async getAgentChannels(input) {
      calls.push(['channels-get', input])
      return []
    },
    async setAgentChannels(agentId, desired) {
      calls.push(['channels-set', agentId, desired])
      return { channels: [], added: [], removed: [] }
    },
    async createWorkboardCard(input) {
      calls.push(['wb-create', input])
      return { id: 'card-1', title: 'T', status: 'todo', labels: [], events: [] }
    },
    async abortSession(sessionKey) {
      calls.push(['abort', sessionKey])
      return { aborted: true }
    }
  }
  registerAgentsIpc(ipc, { client })
  const collab = await handlers.get(AGENTS_IPC.collaborationSet)(null, { agentId: 'main', allowAgents: [] })
  assertEq(collab.ok, true, 'collaboration 信封')
  const def = await handlers.get(AGENTS_IPC.defaultSet)(null, 'main')
  assertEq(def.ok, true, 'default 信封')
  const update = await handlers.get(AGENTS_IPC.agentUpdate)(null, { agentId: 'main', name: 'M' })
  assertEq(update.ok, true, 'update 信封')
  const create = await handlers.get(AGENTS_IPC.agentCreate)(null, { id: 'gamma' })
  assertEq(create.ok, true, 'create 信封')
  const team = await handlers.get(AGENTS_IPC.teamCreate)(null, { prefix: 't' })
  assertEq(team.ok, true, 'team create 信封')
  const del = await handlers.get(AGENTS_IPC.agentDelete)(null, 'gamma')
  assertEq(del.ok, true, 'delete 信封')
  const channelsGet = await handlers.get(AGENTS_IPC.channelsGet)(null, 'main')
  assertEq(channelsGet.ok, true, 'channels get 信封')
  const channelsSet = await handlers.get(AGENTS_IPC.channelsSet)(null, 'main', ['qqbot'])
  assertEq(channelsSet.ok, true, 'channels set 信封')
  const enable = await handlers.get(AGENTS_IPC.workboardEnable)(null)
  assertEq(enable.ok, true, 'workboard enable 信封')
  const wbCreate = await handlers.get(AGENTS_IPC.workboardCreate)(null, { title: 'T' })
  assertEq(wbCreate.ok, true, 'workboard create 信封')
  const abort = await handlers.get(AGENTS_IPC.sessionsAbort)(null, 'agent:main:subagent:1')
  assertEq(abort.ok, true, 'sessions abort 信封')
  assertDeepEq(calls[0], ['collab', { agentId: 'main', allowAgents: [] }], 'collab 透传')
  assertDeepEq(calls[1], ['default', 'main'], 'default 透传')
  assertDeepEq(calls[7], ['channels-set', 'main', ['qqbot']], 'channels set 透传')
  assertDeepEq(calls[10], ['abort', 'agent:main:subagent:1'], 'abort 透传')
  return '写通道 ✓'
})

await r.check('IPC4', 'IPC 直接对话：send 推流事件、cancel 与参数校验', async () => {
  const handlers = new Map()
  const ipc = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    }
  }
  const sent = []
  const chat = {
    async send(input, emit) {
      assertEq(input.agentId, 'alpha', 'send 参数 agentId')
      if (input.text === 'err') {
        emit({ runId: 'r2', agentId: 'alpha', kind: 'error', error: 'boom' })
        return { runId: 'r2', agentId: 'alpha', conversationKey: 'conv:agents:alpha:main' }
      }
      emit({ runId: 'r1', agentId: 'alpha', kind: 'chunk', text: 'hi' })
      emit({ runId: 'r1', agentId: 'alpha', kind: 'done', text: 'hi' })
      return { runId: 'r1', agentId: 'alpha', conversationKey: 'conv:agents:alpha:main' }
    },
    cancel(runId) {
      return runId === 'r1'
    }
  }
  registerAgentsIpc(ipc, { client: {}, chat })
  const sender = {
    isDestroyed: () => false,
    send: (channel, payload) => sent.push([channel, payload])
  }
  const result = await handlers.get(AGENTS_IPC.chatSend)({ sender }, { agentId: 'alpha', text: 'hi' })
  assertEq(result.ok, true, 'chat send 信封')
  assertEq(sent[0][0], AGENTS_CHAT_EVENTS.chunk, 'chunk 通道')
  assertEq(sent[1][0], AGENTS_CHAT_EVENTS.done, 'done 通道')
  assertEq(sent[1][1].text, 'hi', 'done 载荷')
  const cancel = await handlers.get(AGENTS_IPC.chatCancel)(null, { runId: 'r1' })
  assertEq(cancel.ok, true, 'cancel 信封')
  assertEq(cancel.data.cancelled, true, '取消结果')
  const errorResult = await handlers.get(AGENTS_IPC.chatSend)({ sender }, { agentId: 'alpha', text: 'err' })
  assertEq(errorResult.ok, true, 'error 事件仍走成功信封')
  assertEq(sent[sent.length - 1][0], AGENTS_CHAT_EVENTS.error, 'error 通道')
  const beforeDestroyed = sent.length
  await handlers.get(AGENTS_IPC.chatSend)(
    { sender: { isDestroyed: () => true, send: () => sent.push(['bad', null]) } },
    { agentId: 'alpha', text: 'hi' }
  )
  assertEq(sent.length, beforeDestroyed, 'sender 已销毁时不发送事件')
  const missing = await handlers.get(AGENTS_IPC.chatCancel)(null, {})
  assertEq(missing.ok, false, '缺 runId 拒绝')
  assertEq(missing.error.code, 'VALIDATION_ERROR', '缺 runId 错误码')
  return '对话通道 ✓'
})

await r.check('IPC5', 'IPC 工作流：start/stop/status 透传路由状态', async () => {
  const handlers = new Map()
  const ipc = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    }
  }
  const calls = []
  const workflow = {
    start() {
      calls.push('start')
    },
    stop() {
      calls.push('stop')
    },
    status() {
      return { running: calls.includes('start') && !calls.includes('stop'), connected: true, connId: 'c1', lastError: '' }
    },
    async history(input) {
      calls.push('history')
      return { sessionKey: input.sessionKey, messages: [] }
    }
  }
  registerAgentsIpc(ipc, { client: {}, workflow })
  const started = await handlers.get(AGENTS_IPC.workflowStart)(null)
  assertEq(started.ok, true, 'start 信封')
  assertEq(started.data.connected, true, 'start 返回路由状态')
  const status = await handlers.get(AGENTS_IPC.workflowStatus)(null)
  assertEq(status.ok, true, 'status 信封')
  assertEq(status.data.connId, 'c1', 'status 透传')
  const history = await handlers.get(AGENTS_IPC.workflowHistory)(null, {
    sessionKey: 'agent:main:main'
  })
  assertEq(history.ok, true, 'history 信封')
  assertEq(history.data.sessionKey, 'agent:main:main', 'history 透传')
  const stopped = await handlers.get(AGENTS_IPC.workflowStop)(null)
  assertEq(stopped.ok, true, 'stop 信封')
  assertDeepEq(calls, ['start', 'history', 'stop'], 'start/history/stop 调用顺序')
  const missing = await (async () => {
    const empty = new Map()
    registerAgentsIpc(
      { handle: (channel, listener) => empty.set(channel, listener) },
      { client: {} }
    )
    return empty.get(AGENTS_IPC.workflowStart)(null)
  })()
  assertEq(missing.ok, false, '未接线返回失败信封')
  assertEq(missing.error.code, 'OPENCLAW_NOT_READY', '未接线错误码')
  const missingHistory = await (async () => {
    const empty = new Map()
    registerAgentsIpc(
      { handle: (channel, listener) => empty.set(channel, listener) },
      { client: {} }
    )
    return empty.get(AGENTS_IPC.workflowHistory)(null, { sessionKey: 'k' })
  })()
  assertEq(missingHistory.ok, false, '未接线 history 返回失败信封')
  return '工作流通道 ✓'
})

function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    // 模拟 RFC 7396 merge patch：对象属性值为 null 表示删除该键（非保留 null 值）
    if (value === null) {
      delete out[key]
      continue
    }
    out[key] = mergeConfig(out[key], value)
  }
  return out
}

await r.check('AC1', 'ACP 状态：声明式目录、国内版 Qoder CN 纯检测（不回退国际版 qodercli）、自定义 Agent 配置标记', async () => {
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    // 同时放入国际版 qodercli、qodercn、qoderclicn，验证 qoder 卡片只认国内版命令且优先 qoderclicn
    commandExists: (command) =>
      ['claude', 'codex', 'qodercn', 'qoderclicn', 'qodercli', 'dsh', 'codebuddy'].includes(command),
    acpHarness: {
      async detect(target) {
        if (target.id !== 'dsh') return null
        return {
          id: 'dsh',
          installed: true,
          profilePresent: true,
          initialized: true,
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
          authState: 'missing',
          authDetail: '已登录 DeepSeek 账号',
          accountLoggedIn: true,
          apiKeyConfigured: false,
          ready: false,
          hint: '当前模型需要 DEEPSEEK_API_KEY'
        }
      },
      async initialize() {
        return null
      }
    }
  })
  const status = await client.getAcpStatus()
  assertEq(status.ready, false, '未启用时未就绪')
  assertEq(status.pluginEntryPresent, false, 'acpx 未安装')
  const catalog = mods.acp.ACP_EXTERNAL_AGENTS
  assertEq(status.agents.length, 15, '声明式目录 15 项（9 个主力 + 6 个候选，含独立 workbuddy-desktop）')
  assertEq(status.agents.length, catalog.length, '状态与声明式目录同源')
  const ids = status.agents.map((agent) => agent.id)
  assertEq(new Set(ids).size, ids.length, '目录 id 不重复')
  assertDeepEq(
    ids.slice(0, 3),
    ['dsh', 'kimi', 'zhipu'],
    'Agent 管理页前三项固定为 DeepSeek Harness、Kimi、智谱 GLM'
  )
  assertDeepEq(
    ids.slice(3),
    ['claude', 'codex', 'qoder', 'trae', 'cline', 'codebuddy', 'workbuddy-desktop', 'gemini', 'opencode', 'qwen', 'iflow', 'copilot'],
    '其余 Agent 顺序不变'
  )
  for (const requiredId of ['claude', 'codex', 'qoder', 'trae', 'dsh', 'cline', 'codebuddy', 'workbuddy-desktop', 'gemini', 'opencode', 'qwen', 'kimi', 'iflow', 'copilot', 'zhipu']) {
    assert(ids.includes(requiredId), `目录包含 ${requiredId}`)
  }
  assert(!ids.includes('workbuddy'), '目录不再含 workbuddy')
  for (const agent of status.agents) {
    assertEq(
      agent.supportsHarness,
      ['dsh', 'kimi', 'claude', 'codex', 'qoder', 'trae', 'cline', 'codebuddy', 'workbuddy-desktop'].includes(agent.id),
      `supportsHarness 标记 ${agent.id}`
    )
    assertEq(
      agent.installable,
      ['qoder', 'trae', 'cline', 'codebuddy', 'kimi'].includes(agent.id),
      `installable 标记 ${agent.id}`
    )
  }

  const qoder = status.agents.find((agent) => agent.id === 'qoder')
  assertEq(qoder.label, 'Qoder（国内版）', 'qoder 卡片明确国内版')
  assertEq(qoder.mode, 'custom', '国内版 Qoder 显式 custom 命令，不用内置国际版别名')
  assertEq(qoder.command, 'qoderclicn', 'Qoder 国内版优先 qoderclicn')
  assertDeepEq(qoder.args, ['--acp', '--permission-mode', 'default'], 'Qoder 国内版参数强制 default 审批模式')
  assertEq(qoder.detected, true, 'Qoder 国内版命令检测')
  assertEq(qoder.detectedCommand, 'qoderclicn', '检测到 qoderclicn 优先于 qodercn')
  assertEq(qoder.configured, false, 'Qoder 尚未写入配置')

  const trae = status.agents.find((agent) => agent.id === 'trae')
  assertEq(trae.label, 'TRAE CLI（国内版）', 'TRAE 卡片明确国内版')
  assertEq(trae.command, 'traecli', 'TRAE 国内版命令 traecli（非 trae）')
  assertDeepEq(
    trae.args,
    ['--permission-mode', 'default', 'acp', 'serve'],
    'TRAE 国内版参数强制 default 审批模式'
  )
  assert(!trae.args.some((a) => /auto|bypass|yolo/i.test(a)), 'TRAE 参数不含跳过审批/自动批准参数')
  assertEq(trae.detected, false, '未装 traecli 时 detected=false')
  assert(trae.installHint && trae.installHint.includes('trae.cn'), '未安装时给出 trae.cn 官方安装指引')

  const codebuddy = status.agents.find((agent) => agent.id === 'codebuddy')
  assertEq(codebuddy.command, 'codebuddy', 'CodeBuddy Code 使用独立 codebuddy 命令')
  assert(codebuddy.installHint && codebuddy.installHint.includes('@tencent-ai/codebuddy-code'), 'CodeBuddy 官方包安装指引')

  const dsh = status.agents.find((agent) => agent.id === 'dsh')
  assertEq(dsh.command, 'dsh', 'DSH 默认命令')
  assertDeepEq(dsh.args, ['--profile', 'acp'], 'DSH 适配器参数')
  assertEq(dsh.configured, false, 'DSH 尚未配置')
  assertEq(dsh.harness?.ready, false, 'DSH harness 未就绪透传')
  assertEq(dsh.harness?.model, 'deepseek-v4-flash', 'DSH harness 模型透传')
  const claudeHarness = status.agents.find((agent) => agent.id === 'claude')?.harness
  assertEq(claudeHarness, undefined, '未接入检测的 Agent 不带 harness')
  const claude = status.agents.find((agent) => agent.id === 'claude')
  assertEq(claude.mode, 'builtin', 'Claude 使用内置别名')
  const kimi = status.agents.find((agent) => agent.id === 'kimi')
  assertEq(kimi.label, 'Kimi Code', 'Kimi 卡片使用当前官方名称 Kimi Code')
  assertEq(kimi.mode, 'builtin', 'Kimi 默认仍用 acpx 内置别名')
  assertDeepEq(kimi.args, ['acp'], 'Kimi 内置别名参数为 acp')
  assertEq(kimi.supportsHarness, true, 'Kimi 已接入 harness 初始化')
  assertDeepEq(
    mods.acpArgSafety.normalizeAcpAgentArgs('kimi', ['acp']),
    { ok: true, args: ['acp'] },
    'Kimi 只接受 kimi acp 启动形状'
  )
  assertEq(
    mods.acpArgSafety.normalizeAcpAgentArgs('kimi', ['acp', '--yolo'])?.ok,
    false,
    'Kimi 拒绝 --yolo 等自动放行参数'
  )
  const zhipu = status.agents.find((agent) => agent.id === 'zhipu')
  assertEq(zhipu.label, '智谱 GLM', '智谱卡片标签')
  assertEq(zhipu.mode, 'custom', '智谱走自定义 ACP 桥而非 acpx 内置别名')
  assertEq(zhipu.command, 'glm-acp-agent', '智谱使用 ACP Registry 的 glm-acp-agent 桥命令')
  assertDeepEq(zhipu.args, [], '智谱桥无额外启动参数')
  assertEq(zhipu.supportsHarness, false, '智谱暂不接入 Umi harness 初始化')
  assertEq(zhipu.installable, false, '智谱不提供应用内一键安装（避免引入未固定来源的第三方包）')
  assertEq(zhipu.detected, false, '未安装 glm-acp-agent 时 detected=false')

  // 只有国际版 qodercli：绝不回退到国际版内置 qoder（qodercli --acp），也不把默认命令写进配置
  const fallbackCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: { entries: { acpx: { enabled: true } } }
  }
  const fallback = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify(fallbackCfg),
    commandExists: (command) => command === 'qodercli'
  })
  const fallbackStatus = await fallback.getAcpStatus()
  assertEq(fallbackStatus.ready, false, '排除 qoder 尚未写入实际配置时 ACP 不就绪')
  const fallbackQoder = fallbackStatus.agents.find((agent) => agent.id === 'qoder')
  assertEq(fallbackQoder.mode, 'custom', '国内版 Qoder 恒 custom 不回退国际版 builtin')
  assertEq(fallbackQoder.detected, false, '只有国际版 qodercli 时国内版 Qoder 判为未检测到')
  assertEq(fallbackQoder.detectedCommand, undefined, '国际版 qodercli 不作为国内版 detectedCommand')
  assertEq(fallbackQoder.configured, false, '未写入配置时 configured=false')
  const fallbackPatch = mods.acp.buildAcpConfigPatch(fallbackCfg, fallbackStatus)
  const fbAgents = fallbackPatch.plugins.entries.acpx.config?.agents ?? {}
  assert(
    !Object.prototype.hasOwnProperty.call(fbAgents, 'qoder'),
    '国内版 Qoder 未安装时 patch agents 不含 qoder 键（连 null 删除标记也不写）'
  )
  assertEq(
    mods.acp.readAcpStatus(
      mergeConfig(fallbackCfg, fallbackPatch),
      (command) => command === 'qodercli'
    ).ready,
    true,
    '应用排除 qoder 的补丁后 ACP 就绪'
  )
  const whitelist = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () =>
      JSON.stringify({
        acp: { enabled: true, backend: 'acpx', allowedAgents: ['claude', 'codex'] },
        plugins: { entries: { acpx: { enabled: true } } }
      }),
    commandExists: () => false
  })
  const whitelistStatus = await whitelist.getAcpStatus()
  assertEq(whitelistStatus.ready, false, '白名单缺外部 Agent 时未就绪')
  assertDeepEq(whitelistStatus.allowedAgents, ['claude', 'codex'], 'allowedAgents 透传')
  assertEq(whitelistStatus.agents.find((agent) => agent.id === 'dsh').allowed, false, 'DSH 不在白名单')
  // 旧版 Umi 写出的全量白名单：排除不可用 qoder，其余 12 项不含本版新增的 zhipu
  const oldFullWhitelist = ['dsh', 'kimi', 'claude', 'codex', 'trae', 'cline', 'codebuddy', 'gemini', 'opencode', 'qwen', 'iflow', 'copilot']
  const oldWhitelistCfg = {
    acp: { enabled: true, backend: 'acpx', allowedAgents: oldFullWhitelist },
    plugins: { entries: { acpx: { enabled: true } } }
  }
  const oldWhitelistStatus = mods.acp.readAcpStatus(oldWhitelistCfg, () => false)
  assertEq(oldWhitelistStatus.ready, true, '旧 12 项全量白名单在新增 zhipu 后仍就绪')
  assertEq(
    oldWhitelistStatus.agents.find((agent) => agent.id === 'zhipu').allowed,
    false,
    'zhipu 不在旧白名单时不静默授权'
  )
  const oldWhitelistPatch = mods.acp.buildAcpConfigPatch(oldWhitelistCfg, oldWhitelistStatus)
  assert(
    !Array.isArray(oldWhitelistPatch.acp.allowedAgents) ||
      !oldWhitelistPatch.acp.allowedAgents.includes('zhipu'),
    '应用 ACP 配置不会把 zhipu 静默追加进旧白名单'
  )
  assertEq(
    mods.acp.readAcpStatus(mergeConfig(oldWhitelistCfg, oldWhitelistPatch), () => false).ready,
    true,
    '应用补丁后旧 12 项白名单仍就绪'
  )
  const oldWhitelistWithQoderCfg = {
    acp: {
      enabled: true,
      backend: 'acpx',
      allowedAgents: ['qoder', ...oldFullWhitelist]
    },
    plugins: { entries: { acpx: { enabled: true } } }
  }
  assertEq(
    mods.acp.readAcpStatus(oldWhitelistWithQoderCfg, (command) => command === 'qoderclicn').ready,
    true,
    'qoder 可用时含 qoder 的旧 13 项白名单也仍就绪'
  )
  const detectedZhipuStatus = mods.acp.readAcpStatus(
    oldWhitelistCfg,
    (command) => command === 'glm-acp-agent'
  )
  const detectedZhipuPatch = mods.acp.buildAcpConfigPatch(
    oldWhitelistCfg,
    detectedZhipuStatus
  )
  assert(
    Array.isArray(detectedZhipuPatch.acp.allowedAgents) &&
      detectedZhipuPatch.acp.allowedAgents.includes('zhipu'),
    '已检测到的 zhipu 按既有“只追加已检测 Agent”规则进入显式白名单'
  )
  assertEq(findExecutableOnPath(process.execPath, '', process.platform), process.execPath, '绝对路径可执行文件检测')
  assertEq(findExecutableOnPath('__umi_missing_command__', '', process.platform), null, '不存在命令返回 null')
  return 'ACP 状态 ✓'
})

await r.check('AC2', 'ACP 配置：安装 acpx、写入适配器 patch、allow 白名单与拒绝', async () => {
  let config = { plugins: { entries: {} } }
  const calls = []
  const patches = []
  let acpxInstalled = false
  const runner = {
    async run(args) {
      calls.push(args)
      if (args[0] === 'plugins' && args[1] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify({ plugins: acpxInstalled ? [{ id: 'acpx' }] : [] }),
          stderr: ''
        }
      }
      if (args[0] === 'plugins' && args[1] === 'install') {
        acpxInstalled = true
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (args[0] === 'plugins' && args[1] === 'registry') {
        return { code: 0, stdout: '{}', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  }
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner,
    configText: () => JSON.stringify(config),
    applyPatch: async (patch) => {
      patches.push(patch)
      config = mergeConfig(config, patch)
      return { ok: true }
    },
    commandExists: (command) => ['qodercn', 'dsh', 'codebuddy'].includes(command)
  })
  const result = await client.setupAcp()
  assertEq(result.installedPlugin, true, '缺插件时先安装')
  assertDeepEq(calls[0], ['plugins', 'list', '--json'], '先核验插件列表')
  assertDeepEq(calls[1], ['plugins', 'install', 'npm:@openclaw/acpx', '--force'], '安装参数')
  assertDeepEq(calls[2], ['plugins', 'registry', '--refresh'], '安装后刷新 registry')
  assertDeepEq(calls[3], ['plugins', 'list', '--json'], '安装完成后用 plugins list 复核')
  assertDeepEq(
    patches[0],
    {
      acp: { enabled: true, backend: 'acpx' },
      plugins: {
        entries: {
          acpx: {
            enabled: true,
            config: {
              agents: {
                dsh: { command: 'dsh', args: ['--profile', 'acp'] },
                qoder: { command: 'qodercn', args: ['--acp', '--permission-mode', 'default'] },
                codebuddy: {
                  command: 'codebuddy',
                  args: [
                    '--acp',
                    '--permission-mode',
                    'default',
                    '--subagent-permission-mode',
                    'default'
                  ]
                }
              }
            }
          }
        }
      }
    },
    'ACP 配置 patch'
  )
  assertEq(result.status.ready, true, '配置后就绪')
  const qoder = result.status.agents.find((agent) => agent.id === 'qoder')
  assertEq(qoder.configured, true, 'Qoder 已配置')
  assertEq(qoder.command, 'qodercn', 'Qoder 命令')

  // 已有 acpx 条目 + allow 白名单：不再安装，白名单追加 acpx
  let secondConfig = {
    plugins: { allow: ['other'], entries: { acpx: { enabled: false } } }
  }
  const secondCalls = []
  const secondPatches = []
  const second = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        secondCalls.push(args)
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify(secondConfig),
    applyPatch: async (patch) => {
      secondPatches.push(patch)
      secondConfig = mergeConfig(secondConfig, patch)
      return { ok: true }
    },
    commandExists: () => false
  })
  await second.setupAcp()
  assert(
    secondCalls.every((call) => !(call[0] === 'plugins' && call[1] === 'install')),
    '已有条目不再安装'
  )
  assertDeepEq(secondPatches[0].plugins.allow, ['other', 'acpx'], 'allow 追加 acpx')

  // 条目存在但 plugins list 表明实际未安装：仍需安装（F2）
  const entryOnly = []
  let entryOnlyInstalled = false
  const entryOnlyClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        entryOnly.push(args)
        if (args[0] === 'plugins' && args[1] === 'list') {
          return {
            code: 0,
            stdout: JSON.stringify({ plugins: entryOnlyInstalled ? [{ id: 'acpx' }] : [] }),
            stderr: ''
          }
        }
        if (args[0] === 'plugins' && args[1] === 'install') {
          entryOnlyInstalled = true
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: { acpx: { enabled: true } } } }),
    applyPatch: async () => ({ ok: true })
  })
  const entryOnlyResult = await entryOnlyClient.setupAcp()
  assertEq(entryOnlyResult.installedPlugin, true, '条目存在但插件缺失仍安装')
  assert(
    entryOnly.some((call) => call[0] === 'plugins' && call[1] === 'install'),
    '触发 plugins install'
  )

  // F2b：install 在原生捕获阶段返回非 0，但插件其实已落盘并加载
  const verifiedCalls = []
  const verifiedPatches = []
  let verifiedListCalls = 0
  const verifiedClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        verifiedCalls.push(args)
        if (args[0] === 'plugins' && args[1] === 'list') {
          verifiedListCalls += 1
          return {
            code: 0,
            stdout: JSON.stringify({
              plugins: verifiedListCalls === 1 ? [] : [{ id: 'acpx', status: 'loaded' }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'plugins' && args[1] === 'install') {
          return {
            code: 1,
            stdout: '',
            stderr: 'Error: Native plugin directory changed during admission'
          }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    applyPatch: async (patch) => {
      verifiedPatches.push(patch)
      return { ok: true }
    },
    commandExists: () => false
  })
  const verified = await verifiedClient.setupAcp()
  assertEq(verified.installedPlugin, true, 'install 返回失败但已落盘时仍视为安装成功')
  assertEq(verifiedListCalls, 3, '失败后二次核验 + 最终复核 plugins list')
  assert(
    verifiedCalls.some((call) => call[0] === 'plugins' && call[1] === 'registry'),
    '二次核验成功后继续刷新 registry'
  )
  assertEq(verifiedPatches.length, 1, '二次核验成功后继续写入 ACP 配置')

  // F2c：临时竞争且二次核验仍未安装时，等待后重试一次安装
  const retryCalls = []
  const retryPatches = []
  let retryInstallCount = 0
  let retryInstalled = false
  const retryClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        retryCalls.push(args)
        if (args[0] === 'plugins' && args[1] === 'list') {
          return {
            code: 0,
            stdout: JSON.stringify({ plugins: retryInstalled ? [{ id: 'acpx' }] : [] }),
            stderr: ''
          }
        }
        if (args[0] === 'plugins' && args[1] === 'install') {
          retryInstallCount += 1
          if (retryInstallCount === 1) {
            return {
              code: 1,
              stdout: '',
              stderr: 'Another plugin or config operation is already running'
            }
          }
          retryInstalled = true
          return { code: 0, stdout: '{}', stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    applyPatch: async (patch) => {
      retryPatches.push(patch)
      return { ok: true }
    },
    commandExists: () => false
  })
  await retryClient.setupAcp()
  assertEq(retryInstallCount, 2, '临时竞争且未落盘时重试安装一次')
  assert(
    retryCalls.some((call) => call[0] === 'plugins' && call[1] === 'registry'),
    '重试成功后刷新 registry'
  )
  assertEq(retryPatches.length, 1, '重试成功后写入 ACP 配置')

  // F2d：不是竞争错误且二次核验仍未安装时，仍要如实报安装失败
  const failedClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [] }), stderr: '' }
        }
        if (args[0] === 'plugins' && args[1] === 'install') {
          return { code: 1, stdout: '', stderr: 'npm ERR! network request failed' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    applyPatch: async () => ({ ok: true }),
    commandExists: () => false
  })
  await assertReject(
    () => failedClient.setupAcp(),
    'PLUGIN_OPERATION_FAILED',
    '确认未安装时仍报安装失败'
  )

  // F2e：install 返回 0 但 plugins list 仍找不到 acpx → 必须判失败，不能假成功
  const zeroButMissing = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [] }), stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    applyPatch: async () => ({ ok: true }),
    commandExists: () => false
  })
  await assertReject(
    () => zeroButMissing.setupAcp(),
    'PLUGIN_OPERATION_FAILED',
    'install 成功但最终核验缺失仍判失败'
  )

  // registry 刷新失败只告警，不阻断已安装插件继续写 ACP 配置
  const registryWarnPatches = []
  const registryWarnClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [{ id: 'acpx' }] }), stderr: '' }
        }
        if (args[0] === 'plugins' && args[1] === 'registry') {
          return { code: 1, stdout: '', stderr: 'registry locked' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    applyPatch: async (patch) => {
      registryWarnPatches.push(patch)
      return { ok: true }
    },
    commandExists: () => false
  })
  const registryWarn = await registryWarnClient.setupAcp()
  assert(/registry/.test(registryWarn.warning ?? ''), 'registry 刷新失败以 warning 返回')
  assertEq(registryWarnPatches.length, 1, 'registry 失败仍继续写 ACP 配置')

  // 已有 allowedAgents：只追加「本机已检测到命令」的 Agent id，不再把未安装的整个目录塞进白名单
  const whitelistPatches = []
  const whitelistClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [{ id: 'acpx' }] }), stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () =>
      JSON.stringify({
        acp: { enabled: true, backend: 'acpx', allowedAgents: ['claude', 'codex'] },
        plugins: { entries: { acpx: { enabled: true } } }
      }),
    applyPatch: async (patch) => {
      whitelistPatches.push(patch)
      return { ok: true }
    },
    commandExists: () => false
  })
  await whitelistClient.setupAcp()
  assertEq(
    whitelistPatches[0].acp.allowedAgents,
    undefined,
    '所有其它 Agent 均未检测到时 allowedAgents 不写入补丁（保留用户原白名单）'
  )
  assert(
    !whitelistPatches[0].plugins.entries.acpx.config ||
      !whitelistPatches[0].plugins.entries.acpx.config.agents ||
      Object.keys(whitelistPatches[0].plugins.entries.acpx.config.agents).length === 0,
    '未配置且未检测到的 custom Agent 不写 config.agents 假配置'
  )

  // 部分命令检测到（只装了 dsh）：allowedAgents 只追加 dsh，不追加未检测的 qoder/trae 等
  const partialWlPatches = []
  const partialWlConfig = {
    acp: { enabled: true, backend: 'acpx', allowedAgents: ['claude'] },
    plugins: { entries: { acpx: { enabled: true } } }
  }
  const partialWlClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [{ id: 'acpx' }] }), stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () => JSON.stringify(partialWlConfig),
    applyPatch: async (patch) => {
      partialWlPatches.push(patch)
      return { ok: true }
    },
    commandExists: (command) => command === 'dsh'
  })
  await partialWlClient.setupAcp()
  assertDeepEq(partialWlPatches[0].acp.allowedAgents, ['claude', 'dsh'], 'allowedAgents 只追加已检测到的 dsh')

  // 已有 probeAgent 时不得静默覆盖用户配置
  const probePatches = []
  const probeClient = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    runner: {
      async run(args) {
        if (args[0] === 'plugins' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify({ plugins: [{ id: 'acpx' }] }), stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
    },
    configText: () =>
      JSON.stringify({
        plugins: {
          entries: { acpx: { enabled: true, config: { probeAgent: 'claude' } } }
        }
      }),
    applyPatch: async (patch) => {
      probePatches.push(patch)
      return { ok: true }
    },
    commandExists: (command) => command === 'qodercn'
  })
  await probeClient.setupAcp()
  assertEq(
    probePatches[0].plugins.entries.acpx.config.probeAgent,
    undefined,
    '已有 probeAgent 不被覆盖'
  )

  const denied = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () =>
      JSON.stringify({ plugins: { deny: ['ACPX'], entries: { acpx: { enabled: true } } } }),
    applyPatch: async () => ({ ok: true })
  })
  await assertReject(() => denied.setupAcp(), 'VALIDATION_ERROR', 'deny 拒绝')
  const pluginsOff = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify({ plugins: { enabled: false, entries: {} } }),
    applyPatch: async () => ({ ok: true })
  })
  await assertReject(() => pluginsOff.setupAcp(), 'VALIDATION_ERROR', '插件系统关闭拒绝')
  return 'ACP 配置 ✓'
})

await r.check('H1', 'DSH harness 解析：dump config / 凭据键 / acp profile patch', async () => {
  const dump = [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    '- id: acp',
    "  name: '@deepseek-ai/dsh-acp'",
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-v4-flash',
    '- id: after'
  ].join('\n')
  assertDeepEq(
    parseDshConfigDump(dump),
    { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    '只解析 acp 条目的 provider/model'
  )
  assertDeepEq(parseDshConfigDump(''), {}, '空配置返回空对象')
  assertDeepEq(
    parseDshCredentials(
      [
        'version: 1',
        'records:',
        '  deepseek-account-platform/default:',
        '    kind: grant',
        '  other/record:',
        '    kind: x',
        'refs:',
        '  DEEPSEEK_API_KEY: sk-hidden'
      ].join('\n')
    ),
    { account: true, apiKey: true },
    '只读凭据键名/kind 判断账号/API Key'
  )
  assertDeepEq(
    parseDshCredentials('version: 1\nrecords:\n  other/record:\n    kind: x\nrefs:\n'),
    { account: false, apiKey: false },
    '无账号无 Key'
  )
  assertDeepEq(
    parseDshCredentials(
      'records:\n    deepseek-account-platform/default:\n        kind: grant\nrefs:\n    DEEPSEEK_API_KEY: hidden\n'
    ),
    { account: true, apiKey: true },
    '4 空格缩进同样识别'
  )
  assertDeepEq(
    parseDshCredentials(
      'records:\n  deepseek-account-platform/default:\n    kind: api-key\nrefs:\n  DEEPSEEK_API_KEY: ""\n'
    ),
    { account: false, apiKey: false },
    'kind 非 grant / ref 空值不算已认证'
  )
  assertDeepEq(
    parseDshCredentials(
      'records:\n  deepseek-account-platform/default:\n    payload:\n      kind: grant\nrefs:\n'
    ),
    { account: false, apiKey: false },
    'payload 里的 kind 不算记录 kind'
  )
  assertDeepEq(
    parseDshCredentials(
      'records:\n  deepseek-account-platform/default:\n    kind: grant\nrefs:\n  OTHER_KEY: x\n',
      'OTHER_KEY'
    ),
    { account: true, apiKey: true },
    '自定义 apiKeyEnv 引用名按名称判断'
  )
  assertDeepEq(
    parseDshCredentials(
      'records: # inline\n  deepseek-account-platform/default:\n    kind: grant\nrefs:\n  DEEPSEEK_API_KEY: NULL\n'
    ),
    { account: true, apiKey: false },
    'records 行内注释可识别，NULL ref 不算已配置 Key'
  )
  assertDeepEq(
    parseDshCredentials(
      'records:\n  deepseek-account-platform/default:\n    kind: grant\nrefs:\n  DEEPSEEK_API_KEY: "  "\n'
    ),
    { account: true, apiKey: false },
    '纯空白 ref 不算已配置 Key'
  )
  assertDeepEq(
    parseDshConfigDump(
      '- id: acp\n  disabled: true\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n'
    ),
    { provider: 'deepseek-account', model: 'deepseek-flash', disabled: true },
    '解析 acp disabled'
  )
  assertEq(
    parseDshApiKeyEnv(
      '- id: acp\n  config:\n    provider: deepseek-official\n    model: deepseek-v4-flash\n- id: llm-deepseek\n  config:\n    apiKeyEnv: CUSTOM_DEEPSEEK_KEY\n'
    ),
    'CUSTOM_DEEPSEEK_KEY',
    '读取 llm-deepseek 的 apiKeyEnv'
  )
  assertDeepEq(
    parseDshConfigDump(
      '- id: acp\n  config:\n    routes:\n      provider: evil\n      model: evil\n    provider: deepseek-account\n    model: deepseek-flash\n'
    ),
    { provider: 'deepseek-account', model: 'deepseek-flash' },
    '只认 config 直接子字段，嵌套 provider/model 不覆盖'
  )
  assertDeepEq(
    parseDshConfigDump(
      '- id: acp\n  disabled: !!js "true"\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n'
    ),
    { provider: 'deepseek-account', model: 'deepseek-flash', disabled: true },
    '!!js 布尔表达式按禁用处理（fail-closed）'
  )
  assertEq(
    parseDshApiKeyEnv(
      '- id: llm-deepseek\n  config:\n    apiKeyEnv: "A # B"\n'
    ),
    'A # B',
    '引号内 # 不当作行内注释'
  )
  assertDeepEq(
    parseDshConfigDump(
      '- id: acp\n  config:\n    provider: a\n    model: b\n- name: other\n  config:\n    provider: evil\n    model: evil\n'
    ),
    { provider: 'a', model: 'b' },
    '非 -id 开头的下一个条目不得把 config 漏进 acp'
  )
  assertEq(
    parseDshApiKeyEnv("- id: llm-deepseek\n  config:\n    apiKeyEnv: 'it''s'\n"),
    "it's",
    '单引号 YAML 的 \'\' 转义可解析'
  )
  const fresh = applyDshAcpModelPatch('# header\n[]\n', 'deepseek-account', 'deepseek-flash')
  assert(fresh.includes('provider: deepseek-account'), '写入 provider')
  assert(fresh.includes('model: deepseek-flash'), '写入 model')
  assert(!/^\s*\[\]\s*$/m.test(fresh), '空列表 [] 被移除')
  const replaced = applyDshAcpModelPatch(
    [
      '- id: acp',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-v4-flash',
      '- id: other',
      '  disabled: false'
    ].join('\n'),
    'deepseek-account',
    'deepseek-flash'
  )
  assert(replaced.includes('model: deepseek-flash'), '已有 acp 条目被替换')
  assert(replaced.includes('- id: other'), '其它条目保留')
  assertEq(
    applyDshAcpModelPatch('- id: acp\n  disabled: true\n', 'deepseek-account', 'deepseek-flash'),
    null,
    '自定义 acp 条目拒绝覆盖'
  )
  assertEq(
    applyDshAcpModelPatch(
      '- id: "acp"\n  config:\n    provider: a\n    model: b\n',
      'deepseek-account',
      'deepseek-flash'
    ),
    null,
    '带引号的 acp 条目拒绝覆盖'
  )
  assertEq(
    applyDshAcpModelPatch(
      '- id: acp\n  config:\n    provider: a\n    model: b\n- id: acp\n  config:\n    provider: c\n    model: d\n',
      'deepseek-account',
      'deepseek-flash'
    ),
    null,
    '重复 acp 条目拒绝覆盖'
  )
  assertEq(
    applyDshAcpModelPatch('foo: bar\n', 'deepseek-account', 'deepseek-flash'),
    null,
    '顶层 mapping 拒绝追加'
  )
  const emptyListComment = applyDshAcpModelPatch(
    '# header\n[] # empty\n',
    'deepseek-account',
    'deepseek-flash'
  )
  assert(emptyListComment.includes('provider: deepseek-account'), '[] # empty 也能替换')
  const binDir = mkdtempSync(join(tmpdir(), 'umi-acp-path-'))
  try {
    writeFileSync(join(binDir, 'demo'), '#!/bin/sh\n')
    writeFileSync(join(binDir, 'demo.cmd'), '@echo off\n')
    assertEq(
      findExecutableOnPath('demo', binDir, 'win32'),
      join(binDir, 'demo.cmd'),
      'Windows 优先 .cmd 而不是无扩展名 shim'
    )
  } finally {
    rmSync(binDir, { recursive: true, force: true })
  }
  return 'DSH harness 解析 ✓'
})

await r.check('H2', 'DSH harness 状态与初始化：创建 profile、按认证选模型、失败不误报', async () => {
  const dshHome = resolve(tmpdir(), 'umi-fake-dsh')
  const profilePath = join(dshHome, 'profiles', 'acp', 'package.json')
  const patchPath = join(dshHome, 'profiles', 'acp', 'cordis.patch.yml')
  const credentialsPath = join(dshHome, '.credentials.yaml')
  const accountCredentials = [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: grant',
    'refs:'
  ].join('\n')
  const target = { id: 'dsh', command: 'dsh', args: ['--profile', 'acp'], detected: true }
  const makeScenario = ({
    files: initial = [],
    probeModels = [
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { provider: 'deepseek-account', model: 'deepseek-flash' }
    ],
    commandExists = (command) => command === 'dsh',
    initialConfig = { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    disabled = false,
    mirrorProbe = true,
    envExtra = {},
    apiKeyEnvName = null,
    failWriteCall = 0,
    readErrorPaths = []
  } = {}) => {
    const files = new Map(initial)
    const readErrorSet = new Set(readErrorPaths)
    let config = { ...initialConfig }
    let probeCurrent = { ...config }
    const runCalls = []
    const probeCalls = []
    const writes = []
    const run = async (_command, args) => {
      runCalls.push(args)
      if (args.includes('--dump-config')) {
        return {
          code: 0,
          stdout: [
            '- id: acp',
            '  name: "@deepseek-ai/dsh-acp"',
            ...(disabled ? ['  disabled: true'] : []),
            '  config:',
            `    provider: ${config.provider}`,
            `    model: ${config.model}`,
            ...(apiKeyEnvName
              ? ['- id: llm-deepseek', '  config:', `    apiKeyEnv: ${apiKeyEnvName}`]
              : [])
          ].join('\n'),
          stderr: ''
        }
      }
      if (args.includes('--help')) {
        files.set(profilePath, '{"name":"created"}')
        return { code: 0, stdout: 'help', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const probe = async () => {
      probeCalls.push(true)
      return {
        agentInfo: { name: 'deepseek-harness-acp' },
        authMethods: [],
        current: { ...probeCurrent },
        models: probeModels
      }
    }
    const client = createAcpHarnessClient({
      commandExists,
      findCommand: () => 'C:/fake/dsh.cmd',
      run,
      probe,
      readText: (path) => {
        if (readErrorSet.has(path)) throw new Error('fake read failure')
        return files.has(path) ? files.get(path) : null
      },
      writeText: (path, content) => {
        writes.push(path)
        if (failWriteCall && writes.length === failWriteCall) {
          throw new Error('fake write failure')
        }
        files.set(path, content)
        if (path === patchPath) {
          const text = String(content)
          const provider = /provider:\s*(\S+)/.exec(text)?.[1]
          const model = /model:\s*(\S+)/.exec(text)?.[1]
          if (provider && model) {
            config = { provider, model }
            if (mirrorProbe) probeCurrent = { provider, model }
          } else {
            config = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
            if (mirrorProbe) probeCurrent = { ...config }
          }
        }
      },
      env: (name) =>
        name === 'DSH_HOME' ? dshHome : Object.prototype.hasOwnProperty.call(envExtra, name) ? envExtra[name] : undefined,
      homeDir: () => 'C:/fake-home',
      cwd: () => resolve(tmpdir(), 'umi-fake-cwd')
    })
    return { files, client, runCalls, probeCalls, writes }
  }

  // 1) 已安装 + profile 存在 + 仅登录账号：official 缺 API Key 时不就绪，初始化切到 account
  const readyProject = makeScenario({
    files: [
      [profilePath, '{"name":"dsh-profile-acp"}'],
      [patchPath, '# user patch\n[]\n'],
      [credentialsPath, accountCredentials]
    ]
  })
  const before = await readyProject.client.detect(target)
  assertEq(before.installed, true, '检测到 dsh')
  assertEq(before.profilePresent, true, 'acp profile 存在')
  assertEq(before.ready, false, '当前 official 模型缺 API Key 不就绪')
  assertEq(before.authState, 'missing', '认证缺失')
  assertEq(before.accountLoggedIn, true, '账号已登录')
  assertEq(before.apiKeyConfigured, false, 'API Key 未配置')
  const initialized = await readyProject.client.initialize(target)
  assertEq(initialized.ok, true, '初始化成功')
  assertEq(initialized.changed, true, '写入了 acp 模型配置')
  assertEq(initialized.status.provider, 'deepseek-account', '切到 account provider')
  assertEq(initialized.status.model, 'deepseek-flash', '选择 account 提供的模型')
  assertEq(initialized.status.ready, true, '初始化后就绪')
  assert(readyProject.files.get(patchPath).includes('provider: deepseek-account'), 'patch 写入 provider')
  assert(!/^\s*\[\]\s*$/m.test(readyProject.files.get(patchPath)), 'patch 去掉空列表')
  assertEq(readyProject.probeCalls.length, 2, '写入前后各握手一次')
  assertEq(readyProject.writes.length, 1, '只写一次 patch')
  const again = await readyProject.client.initialize(target)
  assertEq(again.ok, true, '已就绪再次初始化成功')
  assertEq(again.changed, false, '已就绪不重复写')
  assertEq(readyProject.probeCalls.length, 2, '已就绪不重复握手')

  // 2) profile 不存在：先 dsh --profile acp --help 创建，再继续初始化
  const missingProfile = makeScenario({
    files: [[credentialsPath, accountCredentials]]
  })
  const createStatus = await missingProfile.client.detect(target)
  assertEq(createStatus.profilePresent, false, '无 profile')
  assertEq(createStatus.initialized, false, '无 profile 未初始化')
  const created = await missingProfile.client.initialize(target)
  assertEq(created.ok, true, '创建 profile 后初始化成功')
  assert(created.changed, '创建 profile 算变更')
  assert(
    missingProfile.runCalls.some((args) => args.includes('--help')),
    '调用 dsh --profile acp --help 创建 profile'
  )
  assertEq(created.status.ready, true, '创建后可用')

  // 3) 没有任何认证：不写配置，不谎报成功
  const noAuth = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n']
    ],
    probeModels: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }]
  })
  const noAuthStatus = await noAuth.client.detect(target)
  assertEq(noAuthStatus.authState, 'missing', '无认证')
  const noAuthInit = await noAuth.client.initialize(target)
  assertEq(noAuthInit.ok, false, '无认证初始化失败')
  assertEq(noAuthInit.changed, false, '无认证不写配置')
  assertEq(noAuth.writes.length, 0, '不触发写盘')

  // 4) 用户已有自定义 acp 条目：拒绝覆盖
  const custom = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '- id: acp\n  disabled: true\n'],
      [credentialsPath, accountCredentials]
    ]
  })
  const customInit = await custom.client.initialize(target)
  assertEq(customInit.ok, false, '自定义 acp 条目不被覆盖')
  assertEq(customInit.changed, false, '未写盘')
  assert(customInit.message.includes('自定义'), '提示用户手动设置')

  // 5) 未安装 dsh：状态与初始化都明确失败
  const notInstalled = makeScenario({ commandExists: () => false })
  const missing = await notInstalled.client.detect(target)
  assertEq(missing.installed, false, '未检测到 dsh')
  assertEq(missing.ready, false, '未安装不就绪')
  const missingInit = await notInstalled.client.initialize(target)
  assertEq(missingInit.ok, false, '未安装初始化失败')
  assertEq(missingInit.changed, false, '未安装不写盘')

  // 6) 只有 API Key：从 account 路由切到 official
  const apiKeyOnly = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n']
    ],
    initialConfig: { provider: 'deepseek-account', model: 'deepseek-flash' },
    probeModels: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
    envExtra: { DEEPSEEK_API_KEY: 'sk-test' }
  })
  const apiKeyStatus = await apiKeyOnly.client.detect(target)
  assertEq(apiKeyStatus.authState, 'missing', 'account 模型缺账号登录')
  assertEq(apiKeyStatus.apiKeyConfigured, true, 'API Key 已配置')
  const apiKeyInit = await apiKeyOnly.client.initialize(target)
  assertEq(apiKeyInit.ok, true, 'API Key 初始化成功')
  assertEq(apiKeyInit.status.provider, 'deepseek-official', '切到 official provider')
  assertEq(apiKeyInit.status.model, 'deepseek-v4-flash', '选择 official 模型')
  assertEq(apiKeyInit.status.ready, true, 'API Key 模型就绪')

  // 7) 账号已登出但当前路由是 account：探针里出现当前 route 不能当已登录证据
  const loggedOut = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n']
    ],
    initialConfig: { provider: 'deepseek-account', model: 'deepseek-flash' },
    probeModels: [{ provider: 'deepseek-account', model: 'deepseek-flash' }]
  })
  const loggedOutStatus = await loggedOut.client.detect(target)
  assertEq(loggedOutStatus.authState, 'missing', '账号登出仍为 missing')
  const loggedOutInit = await loggedOut.client.initialize(target)
  assertEq(loggedOutInit.ok, false, '账号登出不因当前 route 注入而假成功')
  assertEq(loggedOutInit.changed, false, '账号登出不写盘')
  assertEq(loggedOut.writes.length, 0, '账号登出不触发写盘')

  // 8) acp 被显式禁用：不能报就绪，初始化也不自动解禁
  const disabled = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, accountCredentials]
    ],
    disabled: true
  })
  const disabledStatus = await disabled.client.detect(target)
  assertEq(disabledStatus.acpDisabled, true, '识别 acp disabled')
  assertEq(disabledStatus.ready, false, 'disabled 不就绪')
  const disabledInit = await disabled.client.initialize(target)
  assertEq(disabledInit.ok, false, 'disabled 初始化失败')
  assert(disabledInit.message.includes('禁用'), '提示 acp 被禁用')
  assertEq(disabled.writes.length, 0, 'disabled 不写盘')

  // 9) 写入后 ACP 会话未采用目标模型：回滚 patch，不误报就绪
  const verifyFail = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, accountCredentials]
    ],
    mirrorProbe: false
  })
  const verifyInit = await verifyFail.client.initialize(target)
  assertEq(verifyInit.ok, false, '写后校验失败不误报')
  assertEq(verifyInit.changed, false, '回滚后不算变更')
  assertEq(verifyInit.status.ready, false, '校验失败状态不就绪')
  assertEq(verifyFail.files.get(patchPath), '[]\n', 'patch 回滚到原内容')

  // 10) DSH_HOME/.env 的 API Key 也参与认证判断
  const dotenv = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(dshHome, '.env'), 'DEEPSEEK_API_KEY=sk-test\n']
    ]
  })
  const dotenvStatus = await dotenv.client.detect(target)
  assertEq(dotenvStatus.apiKeyConfigured, true, 'DSH_HOME/.env 生效')
  assertEq(dotenvStatus.ready, true, 'official 模型就绪')

  // 10b) acpx 运行时 cwd=agent workspace：只认 workspace/.env，不拿 dataDir/cwd 的 .env
  const workspaceDir = join(dshHome, 'workspace')
  const workspaceDotenv = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(workspaceDir, '.env'), 'DEEPSEEK_API_KEY=sk-workspace\n']
    ]
  })
  const workspaceStatus = await workspaceDotenv.client.detect({ ...target, workspace: workspaceDir })
  assertEq(workspaceStatus.apiKeyConfigured, true, 'workspace/.env 的 Key 生效')
  assertEq(workspaceStatus.ready, true, 'workspace 认证就绪')
  const workspaceEmpty = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(workspaceDir, '.env'), 'DEEPSEEK_API_KEY=\n'],
      [join(dshHome, '.env'), 'DEEPSEEK_API_KEY=sk-home-valid\n']
    ]
  })
  const workspaceEmptyStatus = await workspaceEmpty.client.detect({ ...target, workspace: workspaceDir })
  assertEq(workspaceEmptyStatus.apiKeyConfigured, false, 'workspace 空值锁住变量，home 层不能覆盖')
  const workspaceComment = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(workspaceDir, '.env'), 'DEEPSEEK_API_KEY= # comment\n'],
      [join(dshHome, '.env'), 'DEEPSEEK_API_KEY=sk-home-valid\n']
    ]
  })
  const workspaceCommentStatus = await workspaceComment.client.detect({ ...target, workspace: workspaceDir })
  assertEq(workspaceCommentStatus.apiKeyConfigured, false, '注释掉的值不算 Key，且锁住 home 回退')
  const workspaceEnvEmpty = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(workspaceDir, '.env'), 'DEEPSEEK_API_KEY=sk-workspace\n']
    ],
    envExtra: { DEEPSEEK_API_KEY: '' }
  })
  const workspaceEnvEmptyStatus = await workspaceEnvEmpty.client.detect({
    ...target,
    workspace: workspaceDir
  })
  assertEq(workspaceEnvEmptyStatus.apiKeyConfigured, true, 'process.env 空值视为未配置，回退 workspace .env')
  const cwdDotenv = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n'],
      [join(resolve(tmpdir(), 'umi-fake-cwd'), '.env'), 'DEEPSEEK_API_KEY=sk-cwd\n']
    ]
  })
  const cwdStatus = await cwdDotenv.client.detect(target)
  assertEq(cwdStatus.apiKeyConfigured, false, '不再把 dataDir/cwd 的 .env 当 Key')

  // 11) 自定义 apiKeyEnv：按 dump 中的引用名读取环境变量
  const customKeyEnv = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, 'version: 1\nrecords:\nrefs:\n']
    ],
    envExtra: { MY_DEEPSEEK_KEY: 'sk-test' },
    apiKeyEnvName: 'MY_DEEPSEEK_KEY'
  })
  const customKeyStatus = await customKeyEnv.client.detect(target)
  assertEq(customKeyStatus.apiKeyEnv, 'MY_DEEPSEEK_KEY', '读取自定义 apiKeyEnv')
  assertEq(customKeyStatus.apiKeyConfigured, true, '自定义 apiKeyEnv 生效')
  assertEq(customKeyStatus.ready, true, '自定义 apiKeyEnv 模型就绪')

  // 12) 读取现有 patch 失败（权限/占用）：不得当空文件覆盖
  const unreadablePatch = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, accountCredentials]
    ],
    readErrorPaths: [patchPath]
  })
  const unreadableStatus = await unreadablePatch.client.detect(target)
  assertEq(unreadableStatus.provider, 'deepseek-official', '状态检测正常')
  const unreadableInit = await unreadablePatch.client.initialize(target)
  assertEq(unreadableInit.ok, false, 'patch 读取失败时不初始化')
  assertEq(unreadablePatch.writes.length, 0, 'patch 读失败不触发写盘')
  assert(unreadableInit.message.includes('读取'), '提示读取失败')

  // 13) 写后校验失败且回滚也失败：不得后续又显示就绪
  const rollbackFail = makeScenario({
    files: [
      [profilePath, '{}'],
      [patchPath, '[]\n'],
      [credentialsPath, accountCredentials]
    ],
    mirrorProbe: false,
    failWriteCall: 2
  })
  const rollbackFailInit = await rollbackFail.client.initialize(target)
  assertEq(rollbackFailInit.ok, false, '回滚失败仍初始化失败')
  assertEq(rollbackFailInit.changed, true, '回滚失败时 changed 不归零')
  assertEq(rollbackFailInit.status.ready, false, '回滚失败结果不就绪')
  const afterRollbackFail = await rollbackFail.client.detect(target)
  assertEq(afterRollbackFail.ready, false, '回滚失败后再次检测仍不就绪')
  assert(afterRollbackFail.error.includes('握手校验失败'), '保留校验失败错误')
  return 'DSH harness 状态/初始化 ✓'
})

await r.check('H3', 'service：ACP 状态补 harness、初始化并发去重、未知/不支持拒绝', async () => {
  const harnessStatus = {
    id: 'dsh',
    installed: true,
    profilePresent: true,
    initialized: true,
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
    authState: 'missing',
    authDetail: '已登录 DeepSeek 账号',
    accountLoggedIn: true,
    apiKeyConfigured: false,
    ready: false,
    hint: '当前模型需要 DEEPSEEK_API_KEY'
  }
  let initCalls = 0
  const workspaceDir = mkdtempSync(join(tmpdir(), 'umi-workspace-'))
  mkdirSync(join(workspaceDir, 'main'), { recursive: true })
  let expectedWorkspace = workspaceDir
  let multiAgent = false
  let multiWorkspaceChecked = false
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const service = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () =>
      JSON.stringify({
        acp: {
          enabled: true,
          backend: 'acpx',
          allowedAgents: [
            'claude',
            'codex',
            'trae',
            'dsh',
            'cline',
            'codebuddy',
            'gemini',
            'opencode',
            'qwen',
            'kimi',
            'iflow',
            'copilot'
          ]
        },
        agents: {
          defaults: { workspace: workspaceDir },
          ...(multiAgent ? { entries: { feiyu: { workspace: 'C:/fake-feiyu' } } } : {})
        },
        plugins: { entries: { acpx: { enabled: true } } }
      }),
    commandExists: (command) => command === 'dsh',
    acpHarness: {
      async detect(target) {
        if (target.id === 'dsh') {
          assertEq(target.workspace, expectedWorkspace, 'harness target 带主 Agent workspace')
          if (multiAgent) multiWorkspaceChecked = true
        }
        return target.id === 'dsh' ? harnessStatus : null
      },
      async initialize(target) {
        if (target.id !== 'dsh') return null
        initCalls += 1
        await gate
        return { status: { ...harnessStatus, ready: true }, changed: true, ok: true, message: 'ok' }
      }
    }
  })
  const status = await service.getAcpStatus()
  assertEq(status.ready, true, 'ACP 配置就绪')
  assertEq(status.agents.find((agent) => agent.id === 'dsh').harness.ready, false, 'DSH harness 状态透传')
  assertEq(
    status.agents.find((agent) => agent.id === 'claude').harness,
    undefined,
    'Claude 未接入 harness 检测'
  )
  multiAgent = true
  expectedWorkspace = join(workspaceDir, 'main')
  await service.getAcpStatus()
  assertEq(multiWorkspaceChecked, true, '多 Agent roster 下 main workspace 追加 /main')
  const first = service.initializeAcpHarness('dsh')
  const second = service.initializeAcpHarness('dsh')
  release()
  const [r1, r2] = await Promise.all([first, second])
  assertEq(initCalls, 1, '并发初始化去重')
  assertEq(r1.ok, true, '初始化结果 1')
  assertEq(r2.ok, true, '初始化结果 2')
  await assertReject(
    () => service.initializeAcpHarness('claude'),
    'VALIDATION_ERROR',
    '未接入 harness 的 Agent 拒绝初始化'
  )
  await assertReject(
    () => service.initializeAcpHarness('ghost'),
    'NOT_FOUND',
    '未知 Agent 拒绝'
  )
  await assertReject(
    () => service.initializeAcpHarness(''),
    'VALIDATION_ERROR',
    '空 Agent ID 拒绝'
  )
  rmSync(workspaceDir, { recursive: true, force: true })
  return 'DSH harness service ✓'
})

await r.check('H4', '网关 env 钉住与 harness 一致的 DSH_HOME（不因 HOME 隔离看错目录）', () => {
  const dataDir = resolve(tmpdir(), 'umi-dsh-env')
  const previous = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    const env = buildOpenClawEnv(dataDir, 'C:/node/node.exe')
    assertEq(
      env.DSH_HOME,
      join(homedir(), '.dsh'),
      '未设置 DSH_HOME 时钉到用户真实 ~/.dsh（不跟随被隔离的 HOME）'
    )
    process.env.DSH_HOME = 'D:/custom-dsh'
    assertEq(
      buildOpenClawEnv(dataDir, 'C:/node/node.exe').DSH_HOME,
      resolve(dataDir, 'D:/custom-dsh'),
      '显式 DSH_HOME 规范化为绝对路径'
    )
    process.env.DSH_HOME = '~/.dsh'
    assertEq(
      buildOpenClawEnv(dataDir, 'C:/node/node.exe').DSH_HOME,
      join(homedir(), '.dsh'),
      '~ 形式展开成绝对路径'
    )
    process.env.DSH_HOME = 'profiles/dsh'
    assertEq(
      buildOpenClawEnv(dataDir, 'C:/node/node.exe').DSH_HOME,
      resolve(dataDir, 'profiles/dsh'),
      '相对路径以 dataDir 为基准绝对化（与 harness 解析一致）'
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  return 'DSH_HOME 同源 ✓'
})

await r.check('H5', 'DSH 探针加固：60s 预算、超时/早退带脱敏 stderr 尾部、前端失败原因不被覆盖', async () => {
  // 1) initializeDsh 调用注入 probe 时传入 60s 超时预算（不真等 60s）
  const dshHome = resolve(tmpdir(), 'umi-fake-dsh-h5')
  const profilePath = join(dshHome, 'profiles', 'acp', 'package.json')
  const patchPath = join(dshHome, 'profiles', 'acp', 'cordis.patch.yml')
  const credentialsPath = join(dshHome, '.credentials.yaml')
  const patchTexts = new Map([
    [profilePath, '{"name":"dsh-profile-acp"}'],
    [patchPath, '[]\n'],
    [
      credentialsPath,
      'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\nrefs:\n'
    ]
  ])
  const probeTimeouts = []
  const budgetClient = createAcpHarnessClient({
    commandExists: (command) => command === 'dsh',
    findCommand: () => 'C:/fake/dsh.cmd',
    run: async () => ({
      code: 0,
      stdout: '- id: acp\n  config:\n    provider: deepseek-official\n    model: deepseek-v4-flash\n',
      stderr: ''
    }),
    probe: async (_command, _args, _cwd, timeoutMs) => {
      probeTimeouts.push(timeoutMs)
      return {
        agentInfo: {},
        authMethods: [],
        current: { provider: 'deepseek-account', model: 'deepseek-flash' },
        models: [{ provider: 'deepseek-account', model: 'deepseek-flash' }]
      }
    },
    readText: (path) => (patchTexts.has(path) ? patchTexts.get(path) : null),
    writeText: (path, content) => {
      patchTexts.set(path, content)
    },
    removeText: (path) => {
      patchTexts.delete(path)
    },
    env: (name) => (name === 'DSH_HOME' ? dshHome : undefined),
    homeDir: () => 'C:/fake-home',
    cwd: () => 'C:/fake-cwd'
  })
  const budgetInit = await budgetClient.initialize({
    id: 'dsh',
    command: 'dsh',
    args: ['--profile', 'acp'],
    detected: true
  })
  assertEq(budgetInit.ok, true, '预算场景初始化成功')
  assertEq(probeTimeouts.length, 2, '写入前后各探针一次')
  assert(probeTimeouts.every((t) => t === 60_000), '探针超时预算为 60s（含写后校验）')

  // 2) 真探针 probeAcpHarness + 本地 fake ACP 子进程：超时尾部、早退尾部、正常握手
  const probeTmp = mkdtempSync(join(tmpdir(), 'umi-acp-probe-h5-'))
  try {
    const fakeScript = join(probeTmp, 'fake-acp.mjs')
    writeFileSync(
      fakeScript,
      [
        'import process from "node:process"',
        'const mode = process.argv[2]',
        'if (mode === "hang") {',
        '  process.stderr.write("HEAD_NOISE_MARKER " + "x".repeat(5000) + "\\nkey=sk-1234567890abcdef FINAL_ROOT_CAUSE: model listing stuck\\n")',
        '  process.stdin.resume()',
        '  setInterval(() => {}, 1000)',
        '} else if (mode === "exit") {',
        '  process.stderr.write("boot token sk-abcdef1234567890 BROKEN_PROFILE_MARKER\\n", () => process.exit(7))',
        '} else {',
        '  let buf = ""',
        '  process.stdin.setEncoding("utf8")',
        '  process.stdin.on("data", (chunk) => {',
        '    buf += chunk',
        '    let idx',
        '    while ((idx = buf.indexOf("\\n")) >= 0) {',
        '      const line = buf.slice(0, idx).trim()',
        '      buf = buf.slice(idx + 1)',
        '      if (!line) continue',
        '      const msg = JSON.parse(line)',
        '      if (msg.method === "initialize") {',
        '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake-acp" }, authMethods: [] } }) + "\\n")',
        '      } else if (msg.method === "session/new") {',
        '        const value = JSON.stringify(["deepseek-account", "deepseek-flash"])',
        '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-s1", configOptions: [{ id: "model", category: "model", currentValue: value, options: [{ group: "deepseek-account", options: [{ value }] }] }] } }) + "\\n")',
        '      } else if (msg.id !== undefined) {',
        '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n")',
        '      }',
        '    }',
        '  })',
        '}'
      ].join('\n'),
      'utf8'
    )
    const fakeCmd = join(probeTmp, 'fake-acp.cmd')
    writeFileSync(fakeCmd, `@echo off\r\n"${process.execPath}" "%~dp0fake-acp.mjs" %*\r\n`, 'utf8')

    const captureError = async (fn) => {
      try {
        await fn()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }

    const timeoutMsg = await captureError(() => probeAcpHarness(fakeCmd, ['hang'], probeTmp, 5000))
    assert(timeoutMsg !== null, 'hang 子进程触发超时失败')
    assert(timeoutMsg.includes('ACP 握手超时'), '超时错误保留 ACP 握手超时标识')
    assert(
      timeoutMsg.includes('FINAL_ROOT_CAUSE: model listing stuck'),
      '超时错误包含 stderr 末尾根因标记'
    )
    assert(
      !timeoutMsg.includes('sk-1234567890abcdef') && timeoutMsg.includes('***'),
      'stderr 末尾密钥脱敏为 *** 占位符（未泄露完整 Key）'
    )
    assert(!timeoutMsg.includes('HEAD_NOISE_MARKER'), '只保留 stderr 尾部而非开头全部噪声')

    const exitMsg = await captureError(() => probeAcpHarness(fakeCmd, ['exit'], probeTmp, 10_000))
    assert(exitMsg !== null, '提前退出子进程触发失败')
    assert(exitMsg.includes('ACP harness 提前退出'), '早退错误保留 ACP harness 提前退出标识')
    assert(exitMsg.includes('退出码 7'), '早退错误带退出码')
    assert(exitMsg.includes('BROKEN_PROFILE_MARKER'), '早退错误带 stderr 末尾标记')
    assert(!exitMsg.includes('sk-abcdef1234567890'), '早退 stderr 密钥同样脱敏')

    const okProbe = await probeAcpHarness(fakeCmd, ['ok'], probeTmp, 10_000)
    assertDeepEq(
      okProbe.current,
      { provider: 'deepseek-account', model: 'deepseek-flash' },
      '正常 JSON-RPC 握手不受 stderr 采集影响'
    )
  } finally {
    // taskkill 异步终止进程树，Windows 下子进程 cwd 释放前 rmSync 可能短暂 EBUSY
    let cleaned = false
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(probeTmp, { recursive: true, force: true })
      } catch {
        /* 下一轮重试 */
      }
      if (!existsSync(probeTmp)) {
        cleaned = true
        break
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
    }
    if (!cleaned) {
      console.warn(`[agents.accept] H5 临时目录未能在重试后清理（不掩盖测试结果）：${probeTmp}`)
    }
  }

  // 3) 前端流程行为（直接调用从 AgentsPage 抽出的真实 executeAcpHarnessInit，注入 spy 打行为）
  const runFlowCase = async (impl) => {
    const state = {
      banner: 'previous-error',
      target: { harness: { ready: false, marker: 'old' } },
      reloadCalls: 0,
      busyHistory: [],
      toasts: []
    }
    const result = await executeAcpHarnessInit({
      runInit: impl.runInit,
      findTarget: () => state.target,
      reloadStatus: async () => {
        state.reloadCalls += 1
        // 模拟真实 loadAcpStatus：会清空横幅并用旧 detect 结果整体替换 harness
        state.banner = ''
        state.target.harness = { ready: false, marker: 'stale-detect' }
      },
      setBannerError: (message) => {
        state.banner = message
      },
      toast: (message, kind) => {
        state.toasts.push({ message, kind })
      },
      formatError: (value) => `formatted:${value instanceof Error ? value.message : String(value)}`,
      onBusyChange: (busy) => state.busyHistory.push(busy),
      pendingHint: '正在初始化测试'
    })
    return { ...state, result }
  }

  const failStatus = { ready: false, error: 'ACP 握手超时（60s）根因码 TIMEOUT_504' }
  const failFlow = await runFlowCase({
    runInit: async () => ({ ok: false, message: 'DSH ACP 握手失败：TIMEOUT_504', status: failStatus })
  })
  assertEq(failFlow.reloadCalls, 0, '失败分支绝不调用 reloadStatus（防覆盖横幅与 result.status）')
  assertEq(failFlow.target.harness, failStatus, '失败分支 target.harness 保留 result.status')
  assertEq(failFlow.banner, 'DSH ACP 握手失败：TIMEOUT_504', '失败原因写入常驻横幅')
  assertEq(failFlow.result.ok, false, '失败分支把 ok=false 返回给调用方')
  assertEq(failFlow.result.message, 'DSH ACP 握手失败：TIMEOUT_504', '失败分支把具体原因返回给向导展示')
  assertEq(failFlow.busyHistory.join(','), 'true,false', '失败后 busy 先置 true 后复位 false')
  assertEq(failFlow.toasts[0].kind, 'info', '进入初始化先给等待提示')
  assertEq(failFlow.toasts[failFlow.toasts.length - 1].kind, 'warning', '失败 toast 为 warning')

  const okStatus = { ready: true, provider: 'deepseek-account' }
  const okFlow = await runFlowCase({
    runInit: async () => ({ ok: true, message: 'DSH ACP 已就绪', status: okStatus })
  })
  assertEq(okFlow.reloadCalls, 1, '成功分支只调用一次 reloadStatus')
  assertEq(okFlow.banner, '', '成功分支横幅保持清空')
  assertEq(okFlow.result.ok, true, '成功分支返回 ok=true')
  assertEq(okFlow.result.message, 'DSH ACP 已就绪', '成功分支返回结果消息')
  assertEq(okFlow.busyHistory.join(','), 'true,false', '成功后 busy 复位 false')
  assertEq(okFlow.toasts[okFlow.toasts.length - 1].kind, 'success', '成功 toast 为 success')

  const throwFlow = await runFlowCase({
    runInit: async () => {
      throw new Error('IPC boom')
    }
  })
  assertEq(throwFlow.reloadCalls, 0, 'IPC 抛错时不调用 reloadStatus')
  assertEq(throwFlow.banner, 'formatted:IPC boom', 'IPC 异常写入格式化错误横幅')
  assertEq(throwFlow.result.ok, false, 'IPC 异常返回 ok=false')
  assertEq(throwFlow.result.message, 'formatted:IPC boom', 'IPC 异常把格式化原因返回给向导')
  assertEq(throwFlow.busyHistory.join(','), 'true,false', 'IPC 异常后 busy 仍复位 false')
  assertEq(throwFlow.toasts[throwFlow.toasts.length - 1].kind, 'error', 'IPC 异常 toast 为 error')
  let throwFlowBanner = ''
  let reloadThrowLastToastKind = ''

  // 成功但 reloadStatus 自身抛错：不得被外层 catch 改写成「初始化失败」
  const reloadThrowFlow = await executeAcpHarnessInit({
    runInit: async () => ({ ok: true, message: 'init ok', status: { ready: true } }),
    findTarget: () => undefined,
    reloadStatus: async () => {
      throw new Error('reload boom')
    },
    setBannerError: (message) => {
      throwFlowBanner = message
    },
    toast: (_message, kind) => {
      reloadThrowLastToastKind = kind
    },
    formatError: (value) => `formatted:${String(value)}`
  }).then(() => null, (error) => error)
  assertEq(reloadThrowFlow, null, '成功路径 reloadStatus 抛错不外抛')
  assertEq(throwFlowBanner, '', '成功路径 reloadStatus 抛错不写失败横幅')
  assertEq(reloadThrowLastToastKind, 'success', '成功路径 reloadStatus 抛错保留 success toast')

  // 组件接线检查：initHarness 确实委托给上述被测纯函数（函数体到下一个 function 声明为止）
  const pageSrc = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'AgentsPage.vue'), 'utf-8')
  assert(
    pageSrc.includes("import { executeAcpHarnessInit, executeAcpInstall } from './acpHarnessInit'"),
    'AgentsPage.vue 引入 executeAcpHarnessInit'
  )
  const initStart = pageSrc.indexOf('async function initHarness(')
  assert(initStart >= 0, 'AgentsPage.vue 含 initHarness')
  const nextFnRel = pageSrc.slice(initStart + 10).indexOf('\nfunction ')
  const initBlock = pageSrc.slice(
    initStart,
    nextFnRel >= 0 ? initStart + 10 + nextFnRel : undefined
  )
  assert(initBlock.includes('executeAcpHarnessInit({'), 'initHarness 委托给 executeAcpHarnessInit')
  assert(initBlock.includes('reloadStatus: loadAcpStatus'), 'initHarness 注入 loadAcpStatus 作为 reload')
  return 'DSH 探针超时/stderr 与前端流程行为 ✓'
})

await r.check('H5b', '探针脱敏全形态、32KB 环形边界半截 Key、CP936 解码与 initialize 末尾根因保留', async () => {
  // 1) 脱敏纯函数直接测全形态密钥/令牌
  const secretSamples = [
    'ark-abcdef1234567890abcdef',
    'ghp_1234567890abcdefABCDEF1234567890',
    'github_pat_11ABCDEFGHIJ0_abcdefghijkl',
    'UltraSecretKey9876543210',
    'tokenSecret1234567890abcdef',
    'f47ac10b58cc4372a5670e02b2c3d479',
    'ab+cd/ef==',
    'SHORT7',
    'SECRETTAIL999',
    'SLASHTAIL888',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'Passphrase With Spaces',
    'abcd1234EFGH5678',
    'abcdef1234567890XYZ',
    'authorizationSecretValue999'
  ]
  const mixedText = [
    'auth failed key ark-abcdef1234567890abcdef',
    'token ghp_1234567890abcdefABCDEF1234567890',
    'github_pat_11ABCDEFGHIJ0_abcdefghijkl',
    'api_key=UltraSecretKey9876543210',
    'access_token=tokenSecret1234567890abcdef',
    'DEEPSEEK_API_KEY=f47ac10b58cc4372a5670e02b2c3d479',
    '"token": "UltraSecretKey9876543210"',
    'password = "Quoted Secret Passphrase With Spaces"',
    'sk_live_abcd1234EFGH5678',
    'glpat-abcdef1234567890XYZ',
    'Authorization: Bearer authorizationSecretValue999',
    'Bearer ab+cd/ef==',
    'Bearer SHORT7',
    'sk-abc.SECRETTAIL999',
    'sk-abc/SLASHTAIL888',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  ].join(' | ')
  const redactedMixed = redactAcpDiagnosticText(mixedText)
  for (const sample of secretSamples) {
    assert(!redactedMixed.includes(sample), `脱敏输出不得包含敏感片段：${sample}`)
  }
  assert(redactedMixed.includes('***'), '脱敏后保留 *** 占位符')

  // 1b) 第二轮审查 N2 反例逐条锁定（引号 Bearer / 转义 JSON / 未闭合引号带空格 / 值内转义引号）
  const n2Cases = [
    {
      name: 'quoted-bearer',
      input: 'Authorization: Bearer "abcd1234efgh5678ijkl"',
      forbidden: ['abcd1234efgh5678ijkl']
    },
    {
      name: 'bare-quoted-bearer',
      input: 'token is Bearer "abcd1234efgh5678ijkl" ok',
      forbidden: ['abcd1234efgh5678ijkl']
    },
    {
      name: 'escaped-json-key',
      input: 'Error: {\\"DEEPSEEK_API_KEY\\":\\"f47ac10b58cc4372a5670e02b2c3d479\\"}',
      forbidden: ['f47ac10b58cc4372a5670e02b2c3d479']
    },
    {
      name: 'escaped-json-camel',
      input: 'body={\\"apiKey\\":\\"PlainHexSecret99887766\\"}',
      forbidden: ['PlainHexSecret99887766']
    },
    {
      name: 'unclosed-quote-space',
      input: 'DEEPSEEK_API_KEY="start with spaces f47ac10b58cc4372a5670e02b2c3d479',
      forbidden: ['f47ac10b58cc4372a5670e02b2c3d479', 'start with spaces']
    },
    {
      name: 'escaped-quote-inside',
      input: 'api_key="abc\\"def123456789secret"',
      forbidden: ['abc', 'def123456789secret']
    },
    {
      name: 'double-quote-wrap',
      input: 'api_key=""PlainHexSecret99887766" token="x"',
      forbidden: ['PlainHexSecret99887766']
    },
    {
      name: 'inner-esc-quote-before-brace',
      input: 'password="\\"}-_PlainHexSecret99887766\'a|{"',
      forbidden: ['PlainHexSecret99887766']
    },
    {
      name: 'outer-json-wrapped-inner-json',
      input: 'Error 401: {"err":"{\\"token\\":\\"my key PlainHexSecret99887766\\"}"}',
      forbidden: ['PlainHexSecret99887766', 'my key']
    }
  ]
  for (const item of n2Cases) {
    const out = redactAcpDiagnosticText(item.input)
    for (const frag of item.forbidden) {
      assert(!out.includes(frag), `N2 反例 ${item.name} 脱敏后仍泄漏 ${frag}：${out}`)
    }
  }
  // token_count / max_tokens 等正常字段不得被误伤
  const normalStats = redactAcpDiagnosticText('token_count=1234 tokens=50 max_tokens=8192')
  assertEq(normalStats, 'token_count=1234 tokens=50 max_tokens=8192', '正常 token 计数字段不误伤')

  // 1c) N6 幂等（二次脱敏不得吃掉无空格紧跟 *** 后的 ,code 根因）、N7 bearer 赋值、SECRET_KEY 别名
  const idemCases = [
    '{"token":"sk-abcdef1234567890","code":"MODEL_TIMEOUT_ROOT_504","msg":"listingFailed"}',
    'api_key="abc",code=VERIFY_ROOT_402',
    '{"bearer":"OpaqueBearerToken99887766"}',
    'bearer: OpaqueBearerToken99887766',
    'bearer=OpaqueBearerToken99887766,next=1',
    'SECRET_KEY=f47ac10b58cc4372a5670e02b2c3d479',
    'Authorization: Bearer "abcd1234efgh5678ijkl"',
    'token is normal text token_count=50'
  ]
  for (const sample of idemCases) {
    const once = redactAcpDiagnosticText(sample)
    const twice = redactAcpDiagnosticText(once)
    assertEq(twice, once, `脱敏幂等：${sample} -> ${once} -> ${twice}`)
  }
  assert(!redactAcpDiagnosticText('{"bearer":"OpaqueBearerToken99887766"}').includes('OpaqueBearerToken99887766'), 'bearer JSON 赋值遮值')
  assert(!redactAcpDiagnosticText('bearer: OpaqueBearerToken99887766').includes('OpaqueBearerToken99887766'), 'bearer YAML 赋值遮值')
  assert(!redactAcpDiagnosticText('bearer=OpaqueBearerToken99887766&next=1').includes('OpaqueBearerToken99887766'), 'bearer= 赋值遮值')
  assert(!redactAcpDiagnosticText('SECRET_KEY=f47ac10b58cc4372a5670e02b2c3d479').includes('f47ac10b58cc4372a5670e02b2c3d479'), 'SECRET_KEY 别名遮值')

  // 2) 真探针子进程：32KB 截断切在密钥中段 + 末行根因哨兵
  const probeTmp = mkdtempSync(join(tmpdir(), 'umi-acp-probe-h5b-'))
  try {
    const fakeScript = join(probeTmp, 'fake-h5b.mjs')
    writeFileSync(
      fakeScript,
      [
        'import process from "node:process"',
        'const mode = process.argv[2]',
        'const q = String.fromCharCode(34)',
        'const bs = String.fromCharCode(92)',
        'if (mode === "ring") {',
        '  const keyBody = "Zx9Wv8Ut7Sr6Qp5On4Ml3Kj2Ih1Gf0Ea9z"',
        '  const marker = "RING_TAIL_ROOT_CAUSE\\n"',
        '  // 总长 34779：32KB 尾部窗口起点 S=2011，恰好落在 keyBody 第 8 个字符处（sk- 与前 8 字符在窗口外）；',
        '  // 密钥后跟足够空格再跟短标记：若不做「跳过截断处残缺首 token」，折叠空白后 26 位密钥尾必然进入末尾摘要',
        '  const spaceCount = 32776 - keyBody.length - marker.length',
        '  const payload = "z".repeat(2000) + "sk-" + keyBody + " ".repeat(spaceCount) + marker',
        '  process.stderr.write(payload, () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "hang-cause") {',
        '  process.stderr.write("boot ".repeat(80) + "MODEL_LISTING_TIMEOUT_504\\n", () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "verify-cause") {',
        '  process.stderr.write("verify ctx ".repeat(50) + "VERIFY_BALANCE_402_ROOT\\n", () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "ring-nowhite") {',
        '  const keyBody = "m2Pq7Rv4Tx8Wy1Zb3Nc6Fd5Hg0Jk7Lq9Zz"',
        '  const pre = "," + q + "token" + q + ":" + q',
        '  const R = 32776 - keyBody.length',
        '  const payload = "x".repeat(500) + "sk-" + keyBody + pre + "p".repeat(R - pre.length - 1) + q',
        '  process.stderr.write(payload, () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "no-boundary-run") {',
        '  const payload = "m".repeat(200) + "K3yB0dYFr4gM7nP9sT2vW5xZ8aC1eH4jL6" + "m".repeat(33400)',
        '  process.stderr.write(payload, () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "compact-root") {',
        '  const line = q + "err" + q + ":" + q + "bad " + q + "token" + q + ":" + q + "sk-abcdef1234567890" + q + "," + q + "code" + q + ":" + q + "COMPACT_JSON_ROOT_504" + q',
        '  process.stderr.write(("{" + "k".repeat(400) + line + "\\n"), () => { process.stdin.resume(); setInterval(() => {}, 1000) })',
        '} else if (mode === "exit-leaks") {',
        '  const leaks = [',
        '    "Authorization: Bearer " + q + "abcd1234efgh5678ijkl" + q,',
        '    "cfg={" + bs + q + "DEEPSEEK_API_KEY" + bs + q + ":" + bs + q + "f47ac10b58cc4372a5670e02b2c3d479" + bs + q + "}",',
        '    "DEEPSEEK_API_KEY=" + q + "start with spaces f47ac10b58cc4372a5670e02b2c3d479",',
        '    "api_key=" + q + "abc" + bs + q + "def123456789secret" + q',
        '  ].join(" | ")',
        '  process.stderr.write(leaks + "\\n", () => process.exit(7))',
        '} else if (mode === "mixed") {',
        '  process.stderr.write(Buffer.from("node utf8 中文错误说明行 ok\\n", "utf8"), () => {',
        '    // 模拟 cmd 层 GBK 字节行混在同一 stderr 流',
        '    process.stderr.write(Buffer.from([0xcc, 0xd7, 0xbd, 0xd3, 0xd7, 0xd6, 0xd2, 0xd1, 0xb6, 0xcf, 0xbf, 0xaa, 10]))',
        '  })',
        '  setTimeout(() => process.exit(3), 150)',
        '}'
      ].join('\n'),
      'utf8'
    )
    const fakeCmd = join(probeTmp, 'fake-h5b.cmd')
    writeFileSync(fakeCmd, `@echo off\r\n"${process.execPath}" "%~dp0fake-h5b.mjs" %*\r\n`, 'utf8')

    // 互不共享状态的独立探针子进程并发跑（缩短套件墙钟时间，超时预算不缩水）
    const captureProbeError = (cmd, args, timeoutMs) =>
      probeAcpHarness(cmd, args, probeTmp, timeoutMs).then(
        () => '',
        (error) => (error instanceof Error ? error.message : String(error))
      )
    const cpCmd = join(probeTmp, 'cp936-missing.cmd')
    if (process.platform === 'win32') {
      writeFileSync(cpCmd, '@echo off\r\nchcp 936 >nul\r\nnonexistent_cmd_umi_h5b_999\r\n', 'utf8')
    }
    const [ringMsg, nowhiteMsg, noBoundaryMsg, exitLeaksMsg, mixedMsg, cpMsg] = await Promise.all([
      captureProbeError(fakeCmd, ['ring'], 4000),
      captureProbeError(fakeCmd, ['ring-nowhite'], 4000),
      captureProbeError(fakeCmd, ['no-boundary-run'], 4000),
      captureProbeError(fakeCmd, ['exit-leaks'], 10_000),
      captureProbeError(fakeCmd, ['mixed'], 10_000),
      process.platform === 'win32'
        ? captureProbeError(cpCmd, [], 10_000)
        : Promise.resolve('')
    ])

    assert(ringMsg.includes('RING_TAIL_ROOT_CAUSE'), '32KB 环形截断后末尾根因标记仍在')
    const ringKeyFragments = ['Zx9Wv8Ut7Sr6', 'Qp5On4Ml3Kj2', 'Ih1Gf0Ea9z', 'Ut7Sr6Qp5O']
    for (const fragment of ringKeyFragments) {
      assert(!ringMsg.includes(fragment), `半截密钥尾部片段不得泄漏进摘要：${fragment}`)
    }

    // 2b) 第二轮审查 N1 反例：32KB 窗口内无空白（紧凑 JSON）从密钥中段起，后续字段坍缩
    assert(
      !nowhiteMsg.includes('m2Pq7Rv4Tx8Wy1Zb3') &&
        !nowhiteMsg.includes('Zb3Nc6Fd5') &&
        !nowhiteMsg.includes('Fd5Hg0Jk7Lq9Zz'),
      `N1 无空白窗口内半截密钥不得泄漏：${nowhiteMsg}`
    )
    assert(nowhiteMsg.includes('token=***'), `无空白窗口内后续 token 字段被正常脱敏：${nowhiteMsg}`)

    // 2c) 32KB 窗口内连任何值边界分隔符都没有：宁可不附 stderr 摘要也不带残缺 token
    assert(noBoundaryMsg.includes('ACP 握手超时'), `无边界超长串仍正常返回超时错误：${noBoundaryMsg}`)
    assert(!noBoundaryMsg.includes('stderr 末尾'), `无边界超长串不附未经 token 对齐的 stderr 尾部：${noBoundaryMsg}`)

    // 2d) N2 四种形态经真实 probe 子进程早退路径同样全部脱敏
    for (const frag of [
      'abcd1234efgh5678ijkl',
      'f47ac10b58cc4372a5670e02b2c3d479',
      'start with spaces',
      'def123456789secret'
    ]) {
      assert(!exitLeaksMsg.includes(frag), `exit-leaks 真探针路径不得泄漏 ${frag}：${exitLeaksMsg}`)
    }

    // 3) initializeDsh：首探针超时（注入 probe 走真 probeAcpHarness 子进程，短 timeoutMs 免等 60s）
    const dshHome = resolve(tmpdir(), 'umi-fake-dsh-h5b')
    const profilePath = join(dshHome, 'profiles', 'acp', 'package.json')
    const patchPath = join(dshHome, 'profiles', 'acp', 'cordis.patch.yml')
    const credentialsPath = join(dshHome, '.credentials.yaml')
    const initialPatch = '[]\n'
    const patchTexts = new Map([
      [profilePath, '{"name":"dsh-profile-acp"}'],
      [patchPath, initialPatch],
      [
        credentialsPath,
        'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\nrefs:\n'
      ]
    ])
    const goodProbe = {
      agentInfo: {},
      authMethods: [],
      current: { provider: 'deepseek-account', model: 'deepseek-flash' },
      models: [{ provider: 'deepseek-account', model: 'deepseek-flash' }]
    }
    const clientForProbe = (probeImpl) =>
      createAcpHarnessClient({
        commandExists: (command) => command === 'dsh',
        findCommand: () => fakeCmd,
        run: async () => ({
          code: 0,
          stdout: '- id: acp\n  config:\n    provider: deepseek-official\n    model: deepseek-v4-flash\n',
          stderr: ''
        }),
        probe: probeImpl,
        readText: (path) => (patchTexts.has(path) ? patchTexts.get(path) : null),
        writeText: (path, content) => {
          patchTexts.set(path, content)
        },
        removeText: (path) => {
          patchTexts.delete(path)
        },
        env: (name) => (name === 'DSH_HOME' ? dshHome : undefined),
        homeDir: () => 'C:/fake-home',
        cwd: () => 'C:/fake-cwd'
      })

    const firstInit = await clientForProbe((_cmd, _args, _cwd, timeoutMs) =>
      probeAcpHarness(fakeCmd, ['hang-cause'], probeTmp, Math.min(timeoutMs, 2500))
    ).initialize({ id: 'dsh', command: 'dsh', args: ['--profile', 'acp'], detected: true })
    assertEq(firstInit.ok, false, '首探针超时初始化失败')
    assert(
      firstInit.message.includes('MODEL_LISTING_TIMEOUT_504'),
      `首探针 result.message 保尾根因未被 errorText 切掉：${firstInit.message}`
    )
    assert(firstInit.status.error.includes('MODEL_LISTING_TIMEOUT_504'), '首探针 status.error 含末尾根因')

    // 3b) N6 端到端：紧凑 JSON 根因 code 紧跟在 token 值后无空格，经过探针脱敏 + errorText 二次脱敏后仍保留
    const compactInit = await clientForProbe((_cmd, _args, _cwd, timeoutMs) =>
      probeAcpHarness(fakeCmd, ['compact-root'], probeTmp, Math.min(timeoutMs, 2500))
    ).initialize({ id: 'dsh', command: 'dsh', args: ['--profile', 'acp'], detected: true })
    assertEq(compactInit.ok, false, '紧凑 JSON 场景初始化失败符合预期')
    assert(
      compactInit.message.includes('COMPACT_JSON_ROOT_504'),
      `紧凑 JSON 根因不得被二次脱敏吞掉：${compactInit.message}`
    )

    // 4) 写后校验（第二次 probe）真实子进程失败：横幅 message 与卡片 error 都带根因且 patch 回滚
    let callCount = 0
    const verifyInit = await clientForProbe((_cmd, _args, _cwd, timeoutMs) => {
      callCount += 1
      if (callCount === 1) return Promise.resolve(goodProbe)
      return probeAcpHarness(fakeCmd, ['verify-cause'], probeTmp, Math.min(timeoutMs, 2500))
    }).initialize({ id: 'dsh', command: 'dsh', args: ['--profile', 'acp'], detected: true })
    assertEq(verifyInit.ok, false, '写后校验失败初始化 ok=false')
    assert(
      verifyInit.message.includes('VERIFY_BALANCE_402_ROOT'),
      `写后校验失败 result.message（横幅/Toast 文案）含 stderr 根因：${verifyInit.message}`
    )
    assert(
      verifyInit.status.error.includes('VERIFY_BALANCE_402_ROOT'),
      '写后校验失败 status.error 同样含 stderr 根因'
    )
    assertEq(patchTexts.get(patchPath), initialPatch, '写后校验失败后 patch 已回滚原内容')

    // 5b) UTF-8 与 GBK 行混流：两行各自按原编码解码，互不误转
    assert(mixedMsg.includes('中文错误说明行'), `UTF-8 行在 GBK 混流中保持可读：${mixedMsg}`)
    assert(mixedMsg.includes('套接字已断开'), `GBK 行在 UTF-8 混流中正确回退解码：${mixedMsg}`)

    // 5) Windows cmd.exe CP936 stderr 不再被 UTF-8 解成  乱码
    if (process.platform === 'win32') {
      assert(!cpMsg.includes('\uFFFD'), `CP936 stderr 解码不含替换符：${cpMsg}`)
      assert(
        cpMsg.includes('不是内部或外部命令') || cpMsg.toLowerCase().includes('not recognized'),
        `CP936 命令找不到提示可读：${cpMsg}`
      )
    }
  } finally {
    let cleaned = false
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(probeTmp, { recursive: true, force: true })
      } catch {
        /* 下一轮重试 */
      }
      if (!existsSync(probeTmp)) {
        cleaned = true
        break
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
    }
    if (!cleaned) {
      console.warn(`[agents.accept] H5b 临时目录未能在重试后清理：${probeTmp}`)
    }
  }
  return '脱敏全形态 / 32KB 半截 Key / CP936 / 根因保尾 ✓'
})

await r.check('IPC6', 'IPC ACP：status/setup 信封与透传', async () => {
  const handlers = new Map()
  const ipc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const calls = []
  const client = {
    async getAcpStatus() {
      calls.push('status')
      return {
        acpEnabled: false,
        backend: '',
        pluginSystemEnabled: true,
        pluginEntryPresent: false,
        pluginEnabled: false,
        pluginDenied: false,
        pluginAllowed: null,
        ready: false,
        agents: []
      }
    },
    async setupAcp() {
      calls.push('setup')
      return { installedPlugin: false, status: { ready: true, agents: [] } }
    }
  }
  registerAgentsIpc(ipc, { client })
  const status = await handlers.get(AGENTS_IPC.acpStatus)(null)
  assertEq(status.ok, true, 'status 信封')
  assertEq(status.data.ready, false, 'status 透传')
  const setup = await handlers.get(AGENTS_IPC.acpSetup)(null)
  assertEq(setup.ok, true, 'setup 信封')
  assertDeepEq(calls, ['status', 'setup'], '调用顺序')
  return 'ACP IPC ✓'
})

await r.check('IPC7', 'IPC ACP harness 初始化：信封、参数校验与调用', async () => {
  const handlers = new Map()
  const ipc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const calls = []
  const client = {
    async initializeAcpHarness(agentId) {
      calls.push(agentId)
      return {
        status: {
          id: 'dsh',
          installed: true,
          profilePresent: true,
          initialized: true,
          provider: 'deepseek-account',
          model: 'deepseek-flash',
          authState: 'ready',
          authDetail: '已登录 DeepSeek 账号',
          accountLoggedIn: true,
          apiKeyConfigured: false,
          ready: true
        },
        changed: false,
        ok: true,
        message: 'ok'
      }
    }
  }
  registerAgentsIpc(ipc, { client })
  const success = await handlers.get(AGENTS_IPC.acpHarnessInit)(null, 'dsh')
  assertEq(success.ok, true, 'harness 初始化信封')
  assertEq(success.data.ok, true, '结果透传')
  assertDeepEq(calls, ['dsh'], '调用参数')
  const invalid = await handlers.get(AGENTS_IPC.acpHarnessInit)(null, '  ')
  assertEq(invalid.ok, false, '空 Agent ID 拒绝')
  assertEq(invalid.error.code, 'VALIDATION_ERROR', '空 Agent ID 错误码')
  assertDeepEq(calls, ['dsh'], '非法参数不调用 client')
  return 'ACP harness IPC ✓'
})

await r.check('IPC8', 'IPC ACP 一键安装：信封、参数校验与 installAcpAgent 透传', async () => {
  const handlers = new Map()
  const ipc = { handle: (channel, listener) => handlers.set(channel, listener) }
  const calls = []
  const client = {
    async installAcpAgent(agentId) {
      calls.push(agentId)
      return {
        agentId,
        ok: true,
        installed: true,
        message: 'installed',
        status: { acpEnabled: true, backend: 'acpx', ready: true, agents: [] }
      }
    }
  }
  registerAgentsIpc(ipc, { client })
  assertEq(AGENTS_IPC.acpInstall, 'agents:acp:install', '安装通道名固定')
  const success = await handlers.get(AGENTS_IPC.acpInstall)(null, ' qoder ')
  assertEq(success.ok, true, '安装信封')
  assertEq(success.data.ok, true, '安装结果透传')
  assertEq(success.data.agentId, 'qoder', '参数 trim 后透传')
  assertDeepEq(calls, ['qoder'], '调用 client.installAcpAgent')
  for (const bad of ['  ', null, 123]) {
    const invalid = await handlers.get(AGENTS_IPC.acpInstall)(null, bad)
    assertEq(invalid.ok, false, `非法 Agent ID 拒绝：${String(bad)}`)
    assertEq(invalid.error.code, 'VALIDATION_ERROR', '非法 Agent ID 错误码')
  }
  assertDeepEq(calls, ['qoder'], '非法参数不调用 client')
  return 'ACP 一键安装 IPC ✓'
})

await r.check('WF1', 'workflow-route-lib：只分类 sessions.changed / session.message / socket.drain', () => {
  assertDeepEq(
    classifyWorkflowEvent({ event: 'sessions.changed', payload: { session: { key: 'a' } } }),
    { type: 'session-changed', payload: { session: { key: 'a' } } },
    'sessions.changed'
  )
  assertDeepEq(
    classifyWorkflowEvent({ event: 'session.message', payload: { sessionKey: 'a' } }),
    { type: 'session-message', payload: { sessionKey: 'a' } },
    'session.message'
  )
  assertDeepEq(
    classifyWorkflowEvent({ event: 'socket.drain', payload: { sessionKey: 'a' } }),
    { type: 'session-drain', payload: { sessionKey: 'a' } },
    'socket.drain'
  )
  assertEq(classifyWorkflowEvent({ event: 'tick', payload: {} }), null, 'tick 忽略')
  assertEq(classifyWorkflowEvent(null), null, '空事件忽略')
  assertDeepEq(
    classifyWorkflowEvent({ event: 'session.message', payload: null }),
    { type: 'session-message', payload: {} },
    '非对象 payload 归一为空对象'
  )
  assertDeepEq(
    sanitizeWorkflowEvent('session-changed', {
      sessionKey: 'agent:main:root',
      agentId: 'main',
      reason: 'delete',
      ts: 123
    }),
    { sessionKey: 'agent:main:root', agentId: 'main', reason: 'delete', ts: 123 },
    '删除事件只保留白名单字段'
  )
  const sanitizedMessage = sanitizeWorkflowEvent('session-message', {
    sessionKey: 'agent:main:main',
    agentId: 'main',
    message: { id: 'm1', role: 'assistant', content: 'hello', huge: { blob: true } }
  })
  assertEq(sanitizedMessage.message.content, 'hello', '消息保留正文')
  assertEq(sanitizedMessage.message.huge, undefined, '消息丢弃未知大字段')
  const isoMessage = sanitizeWorkflowEvent('session-message', {
    sessionKey: 'agent:main:acp:1',
    message: {
      role: 'assistant',
      content: 'iso',
      timestamp: '2026-12-25T17:29:43.063Z',
      id: 'm-iso',
      seq: 3
    }
  })
  assertEq(
    isoMessage.message.timestamp,
    Date.parse('2026-12-25T17:29:43.063Z'),
    '消息 ISO 时间戳转为毫秒（transcript 实测格式）'
  )
  const sanitizedSnapshot = sanitizeWorkflowSnapshot({
    subscribed: true,
    list: { sessions: [{ key: 'k', agentId: 'main', huge: 'x' }], totalCount: 1, hasMore: false }
  })
  assertEq(sanitizedSnapshot.list.sessions[0].key, 'k', '快照保留 key')
  assertEq(sanitizedSnapshot.list.sessions[0].huge, undefined, '快照丢弃未知大字段')
  assertEq(sanitizedSnapshot.list.totalCount, 1, '快照保留 totalCount')
  const sanitizedHistory = sanitizeWorkflowHistory(
    {
      messages: [
        {
          role: 'assistant',
          content: '旧消息',
          timestamp: '2026-12-25T17:29:43.063Z',
          __openclaw: { id: 'h1', seq: 1, kind: 'message' }
        },
        {
          role: 'assistant',
          content: '同一记录的片段二',
          timestamp: '2026-12-25T17:29:43.063Z',
          __openclaw: { id: 'h1', seq: 1, kind: 'message' }
        },
        {
          role: 'tool',
          content: [{ type: 'text', text: '工具内容' }],
          timestamp: 1700000000000,
          __openclaw: { id: 'h2', seq: 2 }
        },
        {
          role: 'assistant',
          text: 'text 字段兼容',
          timestamp: '2026-12-25T17:29:44.000Z',
          __openclaw: { id: 'h3', seq: 3 }
        },
        {
          role: 'assistant',
          content: 'commentary',
          timestamp: '2026-12-25T17:29:45.000Z',
          __openclaw: { id: 'h4', seq: 4 },
          openclawStreamFallback: { source: 'segment', itemId: 'item-1' }
        },
        {
          role: 'assistant',
          content: 'final',
          timestamp: '2026-12-25T17:29:45.000Z',
          __openclaw: { id: 'h4', seq: 4 }
        },
        {
          role: 'assistant',
          content: 'meta 隐藏',
          __openclaw: { id: 'hx', seq: 9, display: false }
        },
        { role: 'user', content: '隐藏', display: false },
        { role: 'system', content: '' },
        { role: 'system', content: '压缩边界', __openclaw: { kind: 'compaction' } }
      ],
      sessionId: 'sess-1',
      sessionInfo: { lifecycleRevision: 'lr-1' },
      hasMore: true,
      nextOffset: 5,
      secret: 'drop'
    },
    { sessionKey: 'agent:main:acp:1', agentId: 'main' }
  )
  assertEq(sanitizedHistory.sessionKey, 'agent:main:acp:1', '历史结果带请求会话键')
  assertEq(sanitizedHistory.agentId, 'main', '历史结果带请求 agentId')
  assertEq(sanitizedHistory.sessionId, 'sess-1', '历史结果带响应 sessionId')
  assertEq(sanitizedHistory.lifecycleRevision, 'lr-1', '历史结果带响应生命周期')
  assertEq(
    sanitizedHistory.messages.length,
    6,
    '历史结果跳过隐藏/空/合成消息并保留 sibling'
  )
  assertEq(
    sanitizedHistory.messages[0].at,
    Date.parse('2026-12-25T17:29:43.063Z'),
    '历史 ISO 时间戳转毫秒'
  )
  assertEq(sanitizedHistory.messages[0].messageId, 'h1', '历史保留 __openclaw.id')
  assertEq(sanitizedHistory.messages[0].messageSeq, 1, '历史保留 __openclaw.seq')
  assertEq(sanitizedHistory.messages[0].fragmentIndex, 0, 'sibling 首片段序号 0')
  assertEq(sanitizedHistory.messages[0].content, undefined, '历史不透传 content')
  assertEq(
    sanitizedHistory.messages[1].text,
    '同一记录的片段二',
    '同一 id/seq 的 sibling display row 全部保留'
  )
  assertEq(sanitizedHistory.messages[1].fragmentIndex, 1, 'sibling 次片段序号 1')
  assertEq(sanitizedHistory.messages[2].role, 'tool', '历史保留工具角色')
  assertEq(sanitizedHistory.messages[2].messageSeq, 2, '历史保留 seq')
  assertEq(sanitizedHistory.messages[2].fragmentIndex, 0, '独立记录片段序号从 0 起')
  assertEq(sanitizedHistory.messages[3].text, 'text 字段兼容', '历史兼容 message.text')
  assertEq(sanitizedHistory.messages[4].text, 'commentary', 'commentary fallback 保留')
  assertEq(sanitizedHistory.messages[4].streamFallback, true, 'commentary fallback 标记')
  assertEq(sanitizedHistory.messages[4].fallbackId, 'item-1', 'commentary fallback itemId')
  assertEq(sanitizedHistory.messages[4].fallbackIndex, 0, 'commentary fallback 组内序号')
  assertEq(sanitizedHistory.messages[4].fragmentIndex, undefined, 'fallback 不占原消息片段序号')
  assertEq(sanitizedHistory.messages[5].text, 'final', '同一记录原消息保留')
  assertEq(sanitizedHistory.messages[5].fragmentIndex, 0, '原消息片段序号从 0 起（不受 fallback 影响）')
  assertEq(sanitizedHistory.hasMore, true, '历史保留 hasMore')
  assertEq(sanitizedHistory.nextOffset, 5, '历史保留 nextOffset')
  assertEq(sanitizedHistory.secret, undefined, '历史丢弃未知大字段')
  const bulkHistory = sanitizeWorkflowHistory(
    {
      messages: Array.from({ length: 205 }, (_, index) => ({
        role: 'assistant',
        text: `bulk-${index}`,
        __openclaw: { id: `bulk-${index}`, seq: index + 1 }
      }))
    },
    { sessionKey: 'agent:main:acp:1' }
  )
  assertEq(bulkHistory.messages.length, 200, '历史最多保留 200 条')
  assertEq(bulkHistory.messages[0].text, 'bulk-5', '历史截断保留最近 200 条')
  assertEq(bulkHistory.messages[200 - 1].text, 'bulk-204', '历史截断末条')

  const liveWithSeq = sanitizeWorkflowEvent('session-message', {
    sessionKey: 'agent:main:acp:1',
    messageId: 'live-top',
    messageSeq: 7,
    message: {
      role: 'assistant',
      content: 'live',
      __openclaw: { id: 'meta-id', seq: 8 }
    }
  })
  assertEq(liveWithSeq.messageSeq, 7, '保留顶层数字 messageSeq')
  assertEq(liveWithSeq.messageId, 'live-top', '保留顶层 messageId')
  assertEq(liveWithSeq.message.id, 'meta-id', '从 message.__openclaw.id 回退')
  assertEq(liveWithSeq.message.seq, 8, '从 message.__openclaw.seq 回退')
  return '事件分类 ✓'
})

await r.check('WF2', 'workflow.ts：快照/父子/活跃字段/Token 归一化', () => {
  const snapshot = mapWorkflowSnapshot({
    subscribed: true,
    list: {
      sessions: [
        {
          agentId: 'main',
          key: 'agent:main:root',
          sessionId: 's-root',
          status: 'idle',
          totalTokens: 120,
          totalTokensFresh: true,
          contextTokens: 80,
          updatedAt: 123
        },
        {
          agentId: 'main',
          key: 'agent:main:subagent:child',
          sessionId: 's-child',
          lifecycleRevision: 'lr-child',
          parentSessionKey: 'agent:main:root',
          spawnedBy: 'agent:main:root',
          spawnDepth: 1,
          subagentRole: 'worker',
          subagentRunState: 'active',
          hasActiveRun: true,
          activeRunIds: ['run-1', 2],
          totalTokens: 30,
          totalTokensFresh: false,
          acp: { agent: 'dsh', backend: 'acpx', mode: 'persistent', state: 'running', secret: 'drop' },
          displayName: '展示标题',
          derivedTitle: '派生标题',
          lastMessagePreview: '最近消息',
          lastAssistantMessage: { text: '助手摘要', timestamp: 456, huge: 'drop' }
        },
        { key: 'missing-agent' }
      ],
      totalCount: 9,
      limitApplied: 100,
      hasMore: true
    }
  })
  assertEq(snapshot.sessions.length, 2, '缺 agentId 的行过滤')
  assertEq(snapshot.totalCount, 9, 'totalCount')
  assertEq(snapshot.limitApplied, 100, 'limitApplied')
  assertEq(snapshot.hasMore, true, 'hasMore')
  const child = snapshot.sessions.find((s) => s.key === 'agent:main:subagent:child')
  assertEq(child.parentSessionKey, 'agent:main:root', 'parentSessionKey')
  assertEq(child.subagentRunState, 'active', 'subagentRunState')
  assertEq(child.hasActiveRun, true, 'hasActiveRun')
  assertDeepEq(child.activeRunIds, ['run-1'], 'activeRunIds 只保留字符串')
  assertEq(child.totalTokensFresh, false, 'totalTokensFresh')
  assertEq(child.lifecycleRevision, 'lr-child', 'lifecycleRevision 归一化')
  assertDeepEq(
    child.acp,
    { agent: 'dsh', backend: 'acpx', mode: 'persistent', state: 'running' },
    'acp meta 归一化（未知字段丢弃）'
  )
  assertEq(child.displayName, '展示标题', 'displayName 归一化')
  assertEq(child.derivedTitle, '派生标题', 'derivedTitle 归一化')
  assertEq(child.lastMessagePreview, '最近消息', 'lastMessagePreview 归一化')
  assertDeepEq(
    child.lastAssistantMessage,
    { text: '助手摘要', timestamp: 456 },
    'lastAssistantMessage 归一化（未知字段丢弃）'
  )
  return '快照归一化 ✓'
})

await r.check('WF3', 'workflow.ts：sessions.changed（祖先行/删除）与 session.message 文本', () => {
  const changed = mapWorkflowChanged({
    session: {
      agentId: 'main',
      key: 'agent:main:subagent:child',
      sessionId: 's-child',
      parentSessionKey: 'agent:main:root',
      status: 'running'
    },
    ancestorSessions: [
      { agentId: 'main', key: 'agent:main:root', sessionId: 's-root' },
      { agentId: 'main', key: 'agent:main:root', sessionId: 's-root' }
    ],
    reason: 'update',
    key: 'agent:main:subagent:child'
  })
  assertEq(changed.rows.length, 2, '关键行 + 去重祖先行')
  assertEq(changed.rows[0].key, 'agent:main:subagent:child', '关键行在前')
  assertEq(changed.reason, 'update', 'reason')
  assertEq(changed.key, 'agent:main:subagent:child', 'key')
  const deleted = mapWorkflowChanged({
    sessionKey: 'agent:main:root',
    agentId: 'main',
    reason: 'delete'
  })
  assertEq(deleted.rows.length, 0, '删除事件无行')
  assertEq(deleted.deletedKey, 'agent:main:root', '删除事件按 sessionKey 标记')
  assertEq(deleted.reason, 'delete', '删除 reason')
  const updated = mapWorkflowChanged({
    session: {
      agentId: 'main',
      key: 'agent:main:root',
      sessionId: 's-root',
      status: 'running'
    },
    sessionId: 's-root',
    reason: 'update'
  })
  assertEq(updated.rows.length, 1, '更新事件带行')
  assertEq(updated.deletedKey, undefined, '顶层 sessionId 的更新事件不得当删除')

  const message = mapWorkflowMessage({
    sessionKey: 'agent:main:subagent:child',
    agentId: 'main',
    reason: 'assistant',
    message: {
      id: 'm-1',
      timestamp: 456,
      role: 'assistant',
      content: [
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' }
      ]
    }
  })
  assertEq(message.key, 'agent:main:subagent:child', '会话键')
  assertEq(message.agentId, 'main', 'agentId')
  assertEq(message.role, 'assistant', 'role')
  assertEq(message.text, '第一段\n第二段', '数组内容拼接')
  assertEq(message.at, 456, '时间戳')
  assertEq(message.messageId, 'm-1', 'messageId')
  const textMessage = mapWorkflowMessage({
    sessionKey: 'agent:main:main',
    message: { content: 'plain\u0007text', role: 'user' }
  })
  assertEq(textMessage.text, 'plain text', '控制字符替换为空格')
  assertEq(mapWorkflowMessage({ message: {} }).role, 'message', 'role 兜底')
  const isoMessage = mapWorkflowMessage({
    sessionKey: 'agent:main:acp:1',
    message: {
      role: 'assistant',
      content: 'iso',
      timestamp: '2026-12-25T17:29:43.063Z'
    }
  })
  assertEq(
    isoMessage.at,
    Date.parse('2026-12-25T17:29:43.063Z'),
    'ISO 时间戳转为毫秒（transcript 实测格式）'
  )
  assertEq(clipWorkflowText('a\nb', 1), 'a…', '裁剪保留省略')
  assertDeepEq(
    parseWorkflowHistoryRequest({ sessionKey: 'agent:main:acp:1', agentId: 'main' }),
    { sessionKey: 'agent:main:acp:1', agentId: 'main' },
    '历史请求参数解析'
  )
  assertEq(parseWorkflowHistoryRequest({ sessionKey: '' }), null, '空会话键拒绝')
  assertEq(parseWorkflowHistoryRequest({ sessionKey: 'x'.repeat(513) }), null, '超长会话键拒绝')
  assertEq(
    parseWorkflowHistoryRequest({ sessionKey: 'agent:main:acp:1', agentId: 'bad id' }),
    null,
    '非法 agentId 拒绝'
  )
  const history = mapWorkflowHistory({
    sessionKey: 'agent:main:acp:1',
    agentId: 'main',
    messages: [
      {
        role: 'assistant',
        text: '历史回复',
        at: 123,
        messageId: 'h1',
        messageSeq: 2,
        fragmentIndex: 0
      },
      {
        role: 'assistant',
        text: '历史片段二',
        at: 123,
        messageId: 'h1',
        messageSeq: 2,
        fragmentIndex: 1
      },
      {
        role: 'assistant',
        text: 'commentary',
        at: 124,
        messageId: 'h2',
        messageSeq: 3,
        streamFallback: true,
        fallbackId: 'item-2',
        fallbackIndex: 0
      },
      {
        role: 'assistant',
        text: 'final',
        at: 124,
        messageId: 'h2',
        messageSeq: 3,
        fragmentIndex: 0
      },
      { role: 'user', text: '' }
    ],
    sessionId: 'sess-1',
    lifecycleRevision: 'lr-1',
    hasMore: true,
    nextOffset: 7
  })
  assertEq(history.sessionKey, 'agent:main:acp:1', '历史会话键')
  assertEq(history.agentId, 'main', '历史 agentId')
  assertEq(history.sessionId, 'sess-1', '历史响应 sessionId')
  assertEq(history.lifecycleRevision, 'lr-1', '历史响应生命周期')
  assertEq(history.messages.length, 4, '空文本历史消息跳过、sibling/fallback 保留')
  assertEq(history.messages[0].key, 'agent:main:acp:1', '历史消息补会话键')
  assertEq(history.messages[0].agentId, 'main', '历史消息补 agentId')
  assertEq(history.messages[0].text, '历史回复', '历史消息文本')
  assertEq(history.messages[0].at, 123, '历史消息时间')
  assertEq(history.messages[0].messageId, 'h1', '历史消息 id')
  assertEq(history.messages[0].messageSeq, 2, '历史消息 seq')
  assertEq(history.messages[0].fragmentIndex, 0, '历史消息片段序号')
  assertEq(history.messages[1].text, '历史片段二', '历史 sibling 片段保留')
  assertEq(history.messages[1].fragmentIndex, 1, '历史 sibling 序号')
  assertEq(history.messages[2].streamFallback, true, '历史映射保留 fallback 标记')
  assertEq(history.messages[2].fallbackId, 'item-2', '历史映射保留 fallbackId')
  assertEq(history.messages[2].fallbackIndex, 0, '历史映射保留 fallbackIndex')
  assertEq(history.messages[3].text, 'final', '历史映射保留同记录原消息')
  assertEq(history.hasMore, true, '历史 hasMore')
  assertEq(history.nextOffset, 7, '历史 nextOffset')
  assertEq(mapWorkflowHistory({ sessionKey: 'agent:main:acp:1' }), null, '缺 messages 返回 null')
  const metaLiveMessage = mapWorkflowMessage({
    sessionKey: 'agent:main:acp:1',
    message: {
      role: 'assistant',
      content: 'meta live',
      id: 'meta-id',
      seq: 8
    }
  })
  assertEq(metaLiveMessage.messageId, 'meta-id', '实时消息从 message.id 取 id')
  assertEq(metaLiveMessage.messageSeq, 8, '实时消息从 message.seq 取数字 seq')
  return '事件与消息归一化 ✓'
})

await r.check('WF4', 'shared：父链森林（环断裂/父缺失）与 Token/活跃/子代理统计', () => {
  const sessions = [
    { key: 'root', totalTokens: 100, totalTokensFresh: true, status: 'active' },
    {
      key: 'child',
      parentSessionKey: 'root',
      spawnDepth: 1,
      totalTokens: 20,
      totalTokensFresh: false,
      hasActiveRun: true
    },
    {
      key: 'grandchild',
      spawnedBy: 'child',
      spawnDepth: 2,
      subagentRole: 'worker',
      subagentRunState: 'active',
      totalTokens: 5
    },
    { key: 'cycle-a', parentSessionKey: 'cycle-b' },
    { key: 'cycle-b', parentSessionKey: 'cycle-a' },
    { key: 'orphan', parentSessionKey: 'missing' }
  ]
  const forest = buildWorkflowForest(sessions)
  const byKey = new Map(forest.nodes.map((node) => [node.session.key, node]))
  assertEq(byKey.get('root').depth, 0, 'root 深度 0')
  assertEq(byKey.get('child').depth, 1, 'child 深度 1')
  assertEq(byKey.get('grandchild').depth, 2, 'grandchild 深度 2')
  assertEq(byKey.get('grandchild').parentKey, 'child', 'spawnedBy 也作父链')
  assertEq(byKey.get('orphan').depth, 0, '父缺失当根')
  assert(byKey.get('cycle-a').depth <= 1 && byKey.get('cycle-b').depth <= 1, '成环有限深度')
  const stats = summarizeWorkflow(sessions)
  assertEq(stats.total, 6, '总数')
  assertEq(stats.active, 3, '活跃数（status/hasActiveRun/runState）')
  assertEq(stats.subagents, 2, '子代理数（spawnDepth/subagentRole）')
  assertEq(stats.totalTokens, 125, '总 Token')
  assertEq(stats.freshTokens, 100, '新鲜 Token')
  return '森林与统计 ✓'
})

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr = new EventEmitter()
  child.stderr.setEncoding = () => {}
  child.stdin = new EventEmitter()
  child.writes = []
  child.stdin.write = (data) => {
    child.writes.push(data)
    return true
  }
  child.killed = false
  child.kill = () => {
    if (child.killed) return
    child.killed = true
    child.emit('close', 0)
  }
  return child
}

await r.check('WF5', 'workflowRoute：start/ready/snapshot/changed/message/offline/stop/refresh', async () => {
  const children = []
  const events = []
  const spawnOptions = []
  const spawnArgs = []
  let spawnCount = 0
  const route = createWorkflowRoute({
    nodePath: () => 'C:/fake-node',
    scriptPath: () => 'C:/resources/workflow-route.mjs',
    gatewayUrl: () => 'ws://127.0.0.1:3213',
    gatewayToken: () => 'secret-token',
    openClawPackageJson: () => 'C:/openclaw/package.json',
    acpStateDbPath: () => 'C:/openclaw-state/openclaw.sqlite',
    spawn: (_command, _args, options) => {
      spawnCount += 1
      spawnOptions.push(options)
      spawnArgs.push(_args)
      const child = fakeChild()
      children.push(child)
      return child
    },
    restartDelayMs: 5,
    historyTimeoutMs: 20,
    onEvent: (event) => events.push(event)
  })
  assertEq(route.status().running, false, '初始未运行')
  route.start()
  assertEq(route.status().running, true, 'start 后 running')
  assertEq(spawnCount, 1, 'spawn 一次')
  const child = children[0]
  assertEq(spawnOptions[0].env.UMI_WORKFLOW_GATEWAY_URL, 'ws://127.0.0.1:3213', '传 URL')
  assertEq(spawnOptions[0].env.UMI_WORKFLOW_GATEWAY_TOKEN, 'secret-token', '传 token')
  assertEq(
    spawnOptions[0].env.UMI_OPENCLAW_PACKAGE_JSON,
    'C:/openclaw/package.json',
    'env 传当前 OpenClaw package.json 路径'
  )
  assertEq(
    spawnOptions[0].env.UMI_WORKFLOW_ACP_DB_PATH,
    'C:/openclaw-state/openclaw.sqlite',
    'env 传 ACP 元数据 SQLite 路径'
  )
  assert(!JSON.stringify(spawnArgs[0]).includes('secret-token'), 'token 不进 argv')
  child.stdout.emit('data', `${JSON.stringify({ type: 'reset' })}\n`)
  child.stdout.emit('data', `${JSON.stringify({ type: 'ready', connId: 'conn-1' })}\n`)
  assertEq(route.status().connected, true, 'ready 后 connected')
  assertEq(route.status().connId, 'conn-1', 'connId')
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'snapshot',
      payload: {
        subscribed: true,
        list: {
          sessions: [
            {
              agentId: 'main',
              key: 'agent:main:main',
              sessionId: 'sess-1',
              lifecycleRevision: 'lr-1'
            }
          ]
        }
      }
    })}\n`
  )
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'session-changed',
      payload: { session: { agentId: 'main', key: 'agent:main:main', status: 'active' } }
    })}\n`
  )
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'session-message',
      payload: {
        sessionKey: 'agent:main:main',
        agentId: 'main',
        message: { role: 'assistant', content: 'hello' }
      }
    })}\n`
  )
  const types = events.map((event) => event.type)
  assert(types.includes('ready'), '转发 ready')
  assert(types.includes('snapshot'), '转发 snapshot')
  assert(types.includes('session-changed'), '转发 session-changed')
  assert(types.includes('session-message'), '转发 session-message')
  const messageEvent = events.find((event) => event.type === 'session-message')
  assertEq(messageEvent.message.text, 'hello', 'message 已归一化')

  const badHistory = await route
    .history({ sessionKey: '' })
    .catch((error) => error)
  assertEq(badHistory.code, 'VALIDATION_ERROR', '历史请求空会话键拒绝')
  const unknownHistory = await route
    .history({ sessionKey: 'agent:unknown:root' })
    .catch((error) => error)
  assertEq(unknownHistory.code, 'NOT_FOUND', '历史请求会话不在当前快照时拒绝')
  const wrongAgentHistory = await route
    .history({ sessionKey: 'agent:main:main', agentId: 'other' })
    .catch((error) => error)
  assertEq(wrongAgentHistory.code, 'VALIDATION_ERROR', 'agentId 与快照不一致拒绝')
  assertEq(
    child.writes.filter((line) => line.includes('"history"')).length,
    0,
    '被拒绝的历史请求不写子进程'
  )

  const pendingHistory = route.history({ sessionKey: 'agent:main:main' })
  const historyLine = JSON.parse(
    child.writes.filter((line) => line.includes('"history"')).at(-1)
  )
  assertEq(historyLine.type, 'history', '写 history 控制行')
  assertEq(historyLine.sessionKey, 'agent:main:main', '控制行带会话键')
  assertEq(historyLine.agentId, 'main', '控制行用快照 agentId 补齐')
  assert(
    typeof historyLine.requestId === 'string' && historyLine.requestId.length > 0,
    '控制行带 requestId'
  )
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'history',
      requestId: historyLine.requestId,
      ok: true,
      payload: {
        sessionKey: 'agent:main:main',
        agentId: 'main',
        sessionId: 'sess-1',
        lifecycleRevision: 'lr-1',
        messages: [
          {
            role: 'assistant',
            text: '历史回复',
            at: 123,
            messageId: 'm-history-1',
            messageSeq: 2
          }
        ]
      }
    })}\n`
  )
  const history = await pendingHistory
  assertEq(history.messages[0].text, '历史回复', '历史消息归一化')
  assertEq(history.messages[0].key, 'agent:main:main', '历史消息带会话键')
  assertEq(history.messages[0].agentId, 'main', '历史消息带 agentId')
  assertEq(history.messages[0].messageId, 'm-history-1', '历史消息保留 id')
  assertEq(history.sessionId, 'sess-1', '历史响应 sessionId 透出')
  assertEq(history.lifecycleRevision, 'lr-1', '历史响应生命周期透出')

  const pendingHistoryMismatch = route.history({ sessionKey: 'agent:main:main' })
  const mismatchLine = JSON.parse(
    child.writes.filter((line) => line.includes('"history"')).at(-1)
  )
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'history',
      requestId: mismatchLine.requestId,
      ok: true,
      payload: {
        sessionKey: 'agent:main:main',
        sessionId: 'sess-1',
        lifecycleRevision: 'lr-2',
        messages: []
      }
    })}\n`
  )
  const mismatchError = await pendingHistoryMismatch.catch((error) => error)
  assertEq(mismatchError.code, 'CONFLICT', '在途会话生命周期变化拒绝历史结果')

  const pendingHistoryError = route.history({ sessionKey: 'agent:main:main' })
  const errorLine = JSON.parse(
    child.writes.filter((line) => line.includes('"history"')).at(-1)
  )
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'history',
      requestId: errorLine.requestId,
      ok: false,
      message: 'history denied'
    })}\n`
  )
  const historyError = await pendingHistoryError.catch((error) => error)
  assertEq(historyError.code, 'OPENCLAW_NOT_READY', '历史读取错误映射')
  assertEq(historyError.message, 'history denied', '历史读取错误保留原因')

  const pendingHistoryTimeout = route.history({ sessionKey: 'agent:main:main' })
  const timeoutError = await pendingHistoryTimeout.catch((error) => error)
  assertEq(timeoutError.code, 'OPENCLAW_TIMEOUT', '历史请求超时')

  const pendingHistoryStop = route.history({ sessionKey: 'agent:main:main' })
  route.start()
  assertEq(spawnCount, 1, '重复 start 不 spawn')
  assert(child.writes.some((line) => line.includes('"refresh"')), '重复 start 发 refresh')
  route.stop()
  assertEq(route.status().running, false, 'stop 后不再运行')
  assertEq(child.killed, true, 'stop 杀子进程')
  assert(events.some((event) => event.type === 'offline'), 'stop/关闭发 offline')
  const stopHistoryError = await pendingHistoryStop.catch((error) => error)
  assertEq(stopHistoryError.code, 'OPENCLAW_NOT_READY', 'stop 时拒绝 pending 历史请求')
  return '路由事件 ✓'
})

await r.check('WF6', 'workflowRoute：子进程异常/断线重连与错误状态', async () => {
  const children = []
  const events = []
  let spawnCount = 0
  const route = createWorkflowRoute({
    nodePath: () => 'C:/fake-node',
    scriptPath: () => 'C:/resources/workflow-route.mjs',
    gatewayUrl: () => 'ws://127.0.0.1:3213',
    gatewayToken: () => 't',
    openClawPackageJson: () => 'C:/openclaw/package.json',
    spawn: () => {
      spawnCount += 1
      const child = fakeChild()
      children.push(child)
      return child
    },
    restartDelayMs: 5,
    onEvent: (event) => events.push(event)
  })
  route.start()
  children[0].stdout.emit('data', `${JSON.stringify({ type: 'ready', connId: 'c1' })}\n`)
  children[0].stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'snapshot',
      payload: { list: { sessions: [{ agentId: 'main', key: 'agent:main:main' }] } }
    })}\n`
  )
  const pendingHistory = route.history({ sessionKey: 'agent:main:main' })
  children[0].stdout.emit('data', `${JSON.stringify({ type: 'error', message: 'boom' })}\n`)
  assertEq(route.status().lastError, 'boom', '记录 lastError')
  children[0].emit('close', 1)
  const closedHistoryError = await pendingHistory.catch((error) => error)
  assertEq(closedHistoryError.code, 'OPENCLAW_NOT_READY', '子进程关闭时拒绝 pending 历史请求')
  assertEq(route.status().connected, false, 'close 后断开')
  assert(events.some((event) => event.type === 'offline'), '断线发 offline')
  await waitFor(() => spawnCount >= 2, { timeout: 1000 })
  assert(spawnCount >= 2, '断线自动重启')
  route.stop()
  return '重启 ✓'
})

await r.check('WF7', '静态锁：工作流路由/页面接线 + 不使用 Workboard dispatch', () => {
  const routeScript = readFileSync(join(repoRoot, 'resources', 'workflow-route.mjs'), 'utf8')
  assert(routeScript.includes('sessions.subscribe'), '订阅 sessions')
  assert(
    routeScript.includes('createAcpMetaReader') &&
      routeScript.includes('UMI_WORKFLOW_ACP_DB_PATH') &&
      routeScript.includes('attachAcpMeta'),
    '工作流路由注入 ACP 元数据读取器并附加到会话行'
  )
  const acpMetaScript = readFileSync(
    join(repoRoot, 'resources', 'workflow-acp-meta.mjs'),
    'utf8'
  )
  assert(
    acpMetaScript.includes('acp_sessions') && acpMetaScript.includes('readOnly: true'),
    'ACP 元数据读取器只读 state/openclaw.sqlite 的 acp_sessions'
  )
  assert(
    routeScript.includes('includeDerivedTitles') && routeScript.includes('includeLastMessage'),
    '订阅请求标题/最近消息派生字段（ACP 子会话 label 为空时才有任务可读）'
  )
  assert(routeScript.includes('resolveGatewayClientVersion'), '握手版本从 OpenClaw 包实时读取')
  assert(!routeScript.includes('2026.11.13'), '不再写死旧客户端版本')
  const stripComments = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert(!/workboard/i.test(stripComments(routeScript)), '路由脚本不碰 Workboard')
  assert(routeScript.includes('chat.history'), '路由脚本只读调用 chat.history')
  const routeService = readFileSync(
    join(repoRoot, 'electron', 'main', 'services', 'workflowRoute.ts'),
    'utf8'
  )
  assert(!/workboard/i.test(stripComments(routeService)), '路由服务不碰 Workboard')
  const page = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  assert(page.includes('workflow.onEvent'), '页面订阅实时事件')
  assert(page.includes('session-message') || page.includes('session.message'), '页面展示消息日志')
  assert(page.includes('contextSessions'), '筛选保留父链上下文节点')
  assert(
    page.includes('summarizeWorkflow(statsSessions.value)') &&
      page.includes(
        'if (isTaskNodeKey(session.key) || session.derived === true) continue'
      ),
    '统计按当前筛选口径（任务视图排除合成任务根节点与已清理派生会话）'
  )
  assert(page.includes('hoveredKey.value || focusedKey.value'), 'hover 优先于 focus，避免卡片内容/位置错位')
  assert(page.includes('role="group"') && page.includes('selectAllStates'), '筛选区可访问性与全选入口')
  assert(page.includes('aria-pressed'), '节点选中态暴露给读屏')
  assert(
    page.includes("target.closest('.workflow-hover-card')") &&
      page.includes("target.closest('.workflow-logs')"),
    '悬停卡/日志滚动不得关闭悬停卡'
  )
  assert(
    page.includes(
      '  if (hoveredKey.value) {\n    scheduleHideHover()\n    return\n  }\n  if (focusedKey.value && focusedElement) placeHoverCard(focusedElement)'
    ),
    'focus-only 卡片在滚动/resize 后重定位，hover 时先隐藏再切 focus'
  )
  const app = readFileSync(join(repoRoot, 'src', 'App.vue'), 'utf8')
  assert(app.includes("to: '/agents/workflow'"), '导航有工作流入口')
  const router = readFileSync(join(repoRoot, 'src', 'renderer', 'main.ts'), 'utf8')
  assert(router.includes("path: '/agents/workflow'"), '路由注册工作流页面')
  const preload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  assert(preload.includes('workflow:') && preload.includes('AGENTS_WORKFLOW_EVENTS'), 'preload 暴露 workflow')
  assert(preload.includes('workflowHistory'), 'preload 暴露 workflow.history 通道')
  assertEq(AGENTS_IPC.workflowHistory, 'agents:workflow:history', 'IPC 常量登记 workflowHistory')
  const startup = readFileSync(join(repoRoot, 'electron', 'main', 'startup', 'agents.ts'), 'utf8')
  assert(startup.includes('createWorkflowRoute') && startup.includes('workflow-route.mjs'), 'startup 创建工作流路由')
  assert(startup.includes('openClawPackageJson'), 'startup 注入 OpenClaw 版本路径')
  assert(
    startup.includes('acpStateDbPath') && startup.includes("'state', 'openclaw.sqlite'"),
    'startup 注入 ACP state DB 路径'
  )
  return '接线与只读边界 ✓'
})

await r.check('WF8', '工作流日志 shared：按会话归桶、实时/历史去重、上限与最近活动', () => {
  assertEq(WORKFLOW_LOG_LIMIT_PER_SESSION, 200, '每会话上限 200')
  assertEq(WORKFLOW_LOG_LIMIT_TOTAL, 2000, '全局上限 2000')
  const live = mergeWorkflowLogs([], [
    {
      key: 'agent:claude:acp:1',
      agentId: 'claude',
      role: 'assistant',
      text: '实时回复',
      at: 200,
      messageId: 'm2'
    },
    { key: 'agent:main:root', agentId: 'main', role: 'user', text: '调度', at: 150, messageId: 'm0' }
  ])
  const merged = mergeWorkflowLogs(
    live,
    [
      { key: 'agent:claude:acp:1', role: 'assistant', text: '历史回复', at: 100, messageId: 'm1' },
      {
        key: 'agent:claude:acp:1',
        role: 'assistant',
        text: '重复的实时消息',
        at: 200,
        messageId: 'm2'
      }
    ],
    { origin: 'history' }
  )
  assertEq(merged.length, 3, '实时与历史按 id 去重')
  assertDeepEq(merged.map((entry) => entry.messageId), ['m1', 'm0', 'm2'], '按时间稳定排序')
  assertEq(merged[0].origin, 'history', '历史回补标记 history')
  assertEq(merged[2].origin, 'live', '重复时保留实时条目')
  assertEq(
    filterWorkflowLogsBySession(merged, 'agent:claude:acp:1').length,
    2,
    '按会话过滤 claude'
  )
  assertEq(filterWorkflowLogsBySession(merged, 'agent:main:root').length, 1, '按会话过滤 main')
  assertEq(
    latestWorkflowActivity(merged, 'agent:claude:acp:1')?.messageId,
    'm2',
    '最近活动取该会话最新一条'
  )
  assertEq(latestWorkflowActivity(merged, 'missing'), null, '无活动返回 null')
  const seqDedup = mergeWorkflowLogs(
    mergeWorkflowLogs(
      [],
      [{ key: 'agent:main:root', role: 'assistant', text: 'a', at: 1, messageSeq: 7 }]
    ),
    [{ key: 'agent:main:root', role: 'assistant', text: 'a', at: 1, messageSeq: 7 }],
    { origin: 'history' }
  )
  assertEq(seqDedup.length, 1, 'messageSeq 相同视为同一消息')
  const scopedA = mergeWorkflowLogs([], [
    {
      key: 'agent:main:acp:1',
      sessionId: 's1',
      lifecycleRevision: 'l1',
      role: 'assistant',
      text: 'a',
      at: 1,
      messageSeq: 1
    }
  ])
  const scopedB = mergeWorkflowLogs(scopedA, [
    {
      key: 'agent:main:acp:1',
      sessionId: 's1',
      lifecycleRevision: 'l2',
      role: 'assistant',
      text: 'b',
      at: 2,
      messageSeq: 1
    }
  ])
  assertEq(scopedB.length, 2, 'lifecycleRevision 变化后同 seq 新消息不被误判重复')
  const siblingHistory = mergeWorkflowLogs(
    [],
    [
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段一',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 0
      },
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段二',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 1
      },
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段三',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 2
      }
    ],
    { origin: 'history' }
  )
  assertEq(siblingHistory.length, 3, '同一 id/seq 的 sibling display row 全部保留')
  assertEq(siblingHistory[1].text, '片段二', 'sibling 片段顺序保留')
  const siblingRefetch = mergeWorkflowLogs(
    siblingHistory,
    [
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段一',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 0
      },
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段二',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 1
      }
    ],
    { origin: 'history' }
  )
  assertEq(siblingRefetch.length, 3, '重复拉取 sibling 不重复')
  const liveThenSibling = mergeWorkflowLogs(
    mergeWorkflowLogs(
      [],
      [
        {
          key: 'agent:main:acp:1',
          role: 'assistant',
          text: '片段一',
          at: 1,
          messageId: 'sibling-1',
          messageSeq: 9
        }
      ],
      { origin: 'live' }
    ),
    [
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段一',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 0
      },
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: '片段二',
        at: 1,
        messageId: 'sibling-1',
        messageSeq: 9,
        fragmentIndex: 1
      }
    ],
    { origin: 'history' }
  )
  assertEq(liveThenSibling.length, 2, '实时首片段与历史首片段去重、sibling 保留')
  const liveFinal = mergeWorkflowLogs(
    [],
    [
      {
        key: 'agent:main:acp:1',
        role: 'assistant',
        text: 'final',
        at: 2,
        messageId: 'commentary-1',
        messageSeq: 5
      }
    ],
    { origin: 'live' }
  )
  const commentaryHistory = [
    {
      key: 'agent:main:acp:1',
      role: 'assistant',
      text: 'commentary',
      at: 1,
      messageId: 'commentary-1',
      messageSeq: 5,
      streamFallback: true,
      fallbackId: 'item-1',
      fallbackIndex: 0
    },
    {
      key: 'agent:main:acp:1',
      role: 'assistant',
      text: 'final',
      at: 2,
      messageId: 'commentary-1',
      messageSeq: 5,
      fragmentIndex: 0
    }
  ]
  const livePlusCommentary = mergeWorkflowLogs(liveFinal, commentaryHistory, {
    origin: 'history'
  })
  assertEq(
    livePlusCommentary.length,
    2,
    '实时原消息已缓存时 history commentary fallback 仍保留且原消息不重复'
  )
  assert(
    livePlusCommentary.some(
      (entry) => entry.text === 'commentary' && entry.streamFallback === true
    ),
    'commentary fallback 身份与实时原消息分开'
  )
  assertEq(
    livePlusCommentary.filter((entry) => entry.text === 'final').length,
    1,
    '历史原消息与实时原消息去重'
  )
  const historyCommentaryOnly = mergeWorkflowLogs([], commentaryHistory, {
    origin: 'history'
  })
  assertEq(historyCommentaryOnly.length, 2, '无实时时 commentary fallback 与原消息都保留')
  const historyCommentaryRefetch = mergeWorkflowLogs(
    historyCommentaryOnly,
    commentaryHistory,
    { origin: 'history' }
  )
  assertEq(historyCommentaryRefetch.length, 2, '重复拉取 commentary fallback 不重复')
  const unknown = mergeWorkflowLogs([], [{ role: 'system', text: '无主日志', at: 50 }])
  assertEq(unknown[0].sessionKey, WORKFLOW_LOG_UNKNOWN_SESSION, '空 key 归 unknown')
  const previewEntry = {
    sessionKey: 's',
    role: 'assistant',
    text: '  第一行\n第二行   第三行  ',
    at: 1,
    origin: 'live'
  }
  assertEq(workflowLogPreview(previewEntry), '第一行 第二行 第三行', '预览折叠空白')
  assertEq(workflowLogPreview({ ...previewEntry, text: '😀😀😀' }, 2), '😀😀…', '按码点截断且带省略号')
  assertEq(workflowLogPreview(null), '', '无活动预览为空')
  const many = Array.from({ length: 205 }, (_, index) => ({
    key: 'agent:claude:acp:1',
    role: 'assistant',
    text: `第${index + 1}条`,
    at: index,
    messageSeq: index + 1
  }))
  const capped = mergeWorkflowLogs([], many)
  assertEq(capped.length, 200, '每会话只保留最近 200 条')
  assertEq(capped[0].messageSeq, 6, '丢弃最旧 5 条')
  assertEq(capped[199].messageSeq, 205, '保留最新一条')
  const spread = []
  for (let session = 0; session < 11; session += 1) {
    for (let index = 0; index < 200; index += 1) {
      spread.push({
        key: `agent:a${session}:root`,
        role: 'assistant',
        text: `${session}-${index}`,
        at: session * 1000 + index,
        messageSeq: index + 1
      })
    }
  }
  const total = mergeWorkflowLogs([], spread)
  assertEq(total.length, WORKFLOW_LOG_LIMIT_TOTAL, '全局只保留最近 2000 条')
  assert(!total.some((entry) => entry.sessionKey === 'agent:a0:root'), '全局上限淘汰最旧会话')
  assert(total.some((entry) => entry.sessionKey === 'agent:a10:root'), '保留最新会话')
  return '日志归桶/去重/上限/最近活动 ✓'
})

await r.check('WF9', 'workflowLogCache：应用内按会话缓存跨调用保留、历史去重、清空可用', () => {
  const cache = mods.workflowLogCache
  cache.clearWorkflowLogCache()
  cache.appendWorkflowLogCache([
    { key: 'agent:claude:acp:1', role: 'assistant', text: 'a', at: 1, messageId: 'a1' }
  ])
  assertEq(cache.getWorkflowLogCache().length, 1, '首次写入 1 条')
  cache.appendWorkflowLogCache([
    { key: 'agent:claude:acp:1', role: 'assistant', text: 'b', at: 2, messageId: 'b1' }
  ])
  cache.appendWorkflowLogCache(
    [{ key: 'agent:claude:acp:1', role: 'assistant', text: 'a', at: 1, messageId: 'a1' }],
    'history'
  )
  assertDeepEq(
    cache.getWorkflowLogCache().map((entry) => entry.messageId),
    ['a1', 'b1'],
    '重复历史不重复入缓存'
  )
  cache.appendWorkflowLogCache([
    { key: 'agent:main:root', role: 'user', text: '调度', at: 3, messageId: 'm1' }
  ])
  assertEq(cache.getWorkflowLogCache().length, 3, '多会话共存')
  assertEq(
    cache.getWorkflowLogCache().filter((entry) => entry.key === 'agent:claude:acp:1').length,
    2,
    '缓存按会话保留'
  )
  cache.clearWorkflowLogCache()
  assertEq(cache.getWorkflowLogCache().length, 0, '清空缓存')
  return '应用内按会话缓存 ✓'
})

await r.check('WF10', 'workflow-acp-meta：只读 state DB acp_sessions 补 ACP harness', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'umi-acp-meta-'))
  const dbPath = join(dir, 'openclaw.sqlite')
  let reader = null
  try {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(
        'create table acp_sessions (session_key text primary key, agent text, backend text, mode text, state text)'
      )
      db.prepare(
        'insert into acp_sessions (session_key, agent, backend, mode, state) values (?, ?, ?, ?, ?)'
      ).run(
        '@acp:v1:WyJtYWluIiwiYWdlbnQ6bWFpbjphY3A6ZjRkMGU3NzAtZGI1Zi00MDNkLThlZmMtMGE0ZWVkNzkwODNkIl0',
        'dsh',
        'acpx',
        'oneshot',
        'idle'
      )
    } finally {
      db.close()
    }
    reader = createAcpMetaReader(dbPath)
    const meta = reader.refresh()
    const key = 'agent:main:acp:f4d0e770-db5f-403d-8efc-0a4eed79083d'
    assertEq(meta.get(key)?.agent, 'dsh', '真实 @acp:v1 编码键映射到 harness')
    assertEq(meta.get(key)?.backend, 'acpx', 'backend 白名单')
    const enriched = attachAcpMeta({ agentId: 'main', key, status: 'done' }, meta)
    assertEq(enriched.acp?.agent, 'dsh', '真实网关行经读取器补齐 harness')
    const missing = createAcpMetaReader(join(dir, 'missing.sqlite')).refresh()
    assertEq(missing.size, 0, 'DB 不存在时 fail-open 返回空 Map')
  } finally {
    reader?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return 'ACP state DB 读取 ✓'
})

await r.check(
  'WF11',
  'transcript 任务链：外部用户边界、sessions_spawn、completion 批量匹配、已清理子会话派生',
  () => {
    const parentKey = 'agent:main:dashboard:parent'
    const transcriptEvent = (message, timestamp = 100) =>
      JSON.stringify({ type: 'message', timestamp, message })
    const userEvent = (text, runId, timestamp) =>
      transcriptEvent(
        {
          role: 'user',
          content: text,
          timestamp,
          idempotencyKey: `${runId}:user`,
          provenance: { kind: 'external_user' }
        },
        timestamp
      )
    const spawnEvent = (childKey, childRun, options = {}) => {
      const {
        harness = 'dsh',
        task = '写天气文档',
        taskRunId = 'run-parent-1',
        timestamp = 200
      } = options
      return transcriptEvent(
        {
          role: 'custom',
          customType: 'openclaw.nested-tool.v1',
          content: '',
          timestamp,
          details: {
            toolName: 'sessions_spawn',
            runId: taskRunId,
            timestamp,
            input: { runtime: 'acp', agentId: harness, cleanup: 'delete', task },
            result: {
              details: { status: 'accepted', childSessionKey: childKey, runId: childRun }
            }
          }
        },
        timestamp
      )
    }
    const block = (task, status, result) =>
      `Child task:\n<prompt-data>\n${task}\n</prompt-data>\nstatus: ${status}\nChild result:\n<prompt-data>\n${result}\n</prompt-data>`
    const completionEvent = (completions, blocks, textPrefix = '', timestamp = 300) =>
      transcriptEvent(
        {
          role: 'user',
          timestamp,
          content: `${textPrefix}Child completion results:\n\n${blocks
            .map((item, index) => `${index + 1}. ${item}`)
            .join('\n\n')}`,
          __openclaw: { subagentCompletions: completions }
        },
        timestamp
      )
    const rawEvent = (id, parentId, message, timestamp = 300) =>
      JSON.stringify({ type: 'message', id, parentId, timestamp, message })
    const childA = 'agent:main:acp:child-a'
    const childB = 'agent:main:acp:child-b'
    const childC = 'agent:main:acp:child-c'
    const events = [
      userEvent('通过 acp 用 dsh 写天气，然后 codex 检查', 'run-parent-1', 1000),
      spawnEvent(childA, 'run-child-a', {
        harness: 'dsh',
        task: '写天气文档',
        timestamp: 1100
      }),
      spawnEvent(childB, 'run-child-b', {
        harness: 'codex',
        task: '检查文档',
        timestamp: 1200
      }),
      completionEvent(
        [{ runId: 'run-child-a', sessionKey: childA }],
        [block('写天气文档', 'ok', '已写入 909 字节')],
        '',
        1300
      ),
      completionEvent(
        [{ runId: 'run-child-b', sessionKey: childB }],
        [block('检查文档', 'ok', '检查通过')],
        '',
        1400
      ),
      userEvent('第二个任务', 'run-parent-2', 2000),
      spawnEvent(childC, 'run-child-c', {
        harness: 'dsh',
        task: '第二个任务的子任务',
        taskRunId: 'run-parent-2',
        timestamp: 2100
      })
    ]
    const transcribed = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-parent',
      events
    })
    assertEq(transcribed.tasks.length, 2, '只按 external_user 用户消息切任务')
    const first = transcribed.tasks[0]
    assertEq(first.id, 'run-parent-1', '任务号取用户消息 idempotencyKey 的 runId')
    assertEq(first.children.length, 2, '第一个任务两个 ACP 子会话')
    assertEq(first.children[0].step, 1, 'spawn 顺序作为步骤 1')
    assertEq(first.children[1].step, 2, 'spawn 顺序作为步骤 2')
    assertEq(first.children[0].harness, 'dsh', 'ACP harness 来自 spawn.input.agentId')
    assertEq(first.children[1].harness, 'codex', '第二个 ACP harness')
    assertEq(first.children[0].returned, true, 'completion 匹配到子 run')
    assertEq(first.children[0].completionStatus, 'ok', '完成状态 ok')
    assertEq(first.children[0].resultPreview, '已写入 909 字节', '完成结果文本')
    assertEq(first.children[1].resultPreview, '检查通过', '第二个结果文本')
    assertEq(transcribed.tasks[1].id, 'run-parent-2', '第二个任务边界')
    assertEq(transcribed.tasks[1].children.length, 1, '第二个任务只含自己的子会话')

    // 批量 completion 会把已投递结果列在文本里；后到的消息不得用空结果覆盖已有结果
    const batchEvents = [
      userEvent('批量', 'run-batch', 3000),
      spawnEvent(childA, 'run-batch-a', { timestamp: 3100 }),
      spawnEvent(childB, 'run-batch-b', { timestamp: 3200 }),
      spawnEvent(childC, 'run-batch-c', { timestamp: 3300 }),
      completionEvent(
        [{ runId: 'run-batch-a', sessionKey: childA }],
        [block('写天气文档', 'ok', 'A-result')],
        '',
        3400
      ),
      completionEvent(
        [{ runId: 'run-batch-c', sessionKey: childC }],
        [block('写天气文档', 'ok', 'C-result')],
        '',
        3500
      ),
      completionEvent(
        [
          { runId: 'run-batch-a', sessionKey: childA },
          { runId: 'run-batch-b', sessionKey: childB },
          { runId: 'run-batch-c', sessionKey: childC }
        ],
        [block('写天气文档', 'ok', 'B-result')],
        'Already delivered child results (not repeated): run-batch-a, run-batch-c.\n',
        3600
      )
    ]
    const batch = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-batch',
      events: batchEvents
    })
    const batchChildren = batch.tasks[0].children
    assertEq(batchChildren[0].resultPreview, 'A-result', '已投递结果不被后续批次覆盖')
    assertEq(batchChildren[1].resultPreview, 'B-result', '批量块按已投递列表剔除后匹配')
    assertEq(batchChildren[2].resultPreview, 'C-result', '已投递结果 C 保留')
    assert(
      batchChildren.every((child) => child.returned === true),
      'completion 数组里出现的子 run 都标为已返回'
    )

    // 排队消息交错：spawn 按 details.runId（parentRunId）归到产生它的任务，不按最后一条用户消息
    const queuedEvents = [
      userEvent('任务 A', 'run-queued-a', 4000),
      userEvent('任务 B（排队）', 'run-queued-b', 4100),
      spawnEvent('agent:main:acp:queued-child-a', 'run-queued-child-a', {
        taskRunId: 'run-queued-a',
        timestamp: 4200
      }),
      spawnEvent('agent:main:acp:queued-child-b', 'run-queued-child-b', {
        taskRunId: 'run-queued-b',
        timestamp: 4300
      })
    ]
    const queued = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-queued',
      events: queuedEvents
    })
    assertEq(queued.tasks.length, 2, '排队消息仍是两个任务')
    assertDeepEq(
      queued.tasks[0].children.map((child) => child.key),
      ['agent:main:acp:queued-child-a'],
      'spawn 按 parentRunId 归到任务 A，不挂到后到的任务 B'
    )
    assertDeepEq(
      queued.tasks[1].children.map((child) => child.key),
      ['agent:main:acp:queued-child-b'],
      '任务 B 只含自己 run 的 spawn'
    )

    // 渠道用户消息没有 provenance；ACP 子会话的 user 消息同样没有 provenance，必须区分
    const channelKey = 'agent:main:acp:channel-child'
    const channelIdempotency = 'channel-user:v1:deadbeef'
    const channelEvents = [
      JSON.stringify({
        type: 'message',
        id: 'evt-channel',
        parentId: null,
        timestamp: 5000,
        message: {
          role: 'user',
          content: '渠道任务',
          timestamp: 5000,
          idempotencyKey: channelIdempotency,
          __openclaw: {
            senderIsOwner: false,
            transport: { channel: 'openclaw-weixin', messageId: 'm-1' },
            requesterOrigin: { sessionKey: 'agent:main:main' }
          }
        }
      }),
      JSON.stringify({
        type: 'custom_message',
        id: 'evt-system',
        parentId: 'evt-channel',
        timestamp: 5000,
        customType: 'openclaw.system-prompt',
        content: 'system'
      }),
      JSON.stringify({
        type: 'message',
        id: 'evt-run',
        parentId: 'evt-system',
        timestamp: 5100,
        message: {
          role: 'assistant',
          content: 'ok',
          timestamp: 5100,
          __openclaw: { runId: 'run-channel-1' }
        }
      }),
      JSON.stringify({
        type: 'message',
        id: 'evt-acp-child-user',
        parentId: 'evt-run',
        timestamp: 5200,
        message: {
          role: 'user',
          content: '只回复 ACP-OK',
          timestamp: 5200,
          idempotencyKey: 'run-acp-child:user',
          __openclaw: {
            senderIsOwner: true,
            requesterOrigin: { sessionKey: 'agent:main:main' }
          }
        }
      }),
      spawnEvent(channelKey, 'run-channel-child', {
        taskRunId: 'run-channel-1',
        timestamp: 5300
      }),
      JSON.stringify({
        type: 'message',
        id: 'evt-outbound',
        parentId: 'evt-run',
        timestamp: 5400,
        message: {
          role: 'assistant',
          content: '推送内容',
          timestamp: 5400,
          idempotencyKey:
            'outbound-delivery:cron-direct-delivery:v1:cron:job-1:5400:feishu:acct-1:user%40im::0'
        }
      }),
      JSON.stringify({
        type: 'message',
        id: 'evt-message-tool',
        parentId: 'evt-run',
        timestamp: 5500,
        message: {
          role: 'assistant',
          timestamp: 5500,
          __openclaw: { runId: 'run-channel-1' },
          content: [
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'message',
              arguments: {
                action: 'send',
                channel: 'qqbot',
                accountId: 'qq-1',
                target: 'group:g1',
                message: 'hi'
              }
            }
          ]
        }
      })
    ]
    const channel = extractSessionTasks({
      sessionKey: 'agent:main:main',
      agentId: 'main',
      sessionId: 'sid-channel',
      events: channelEvents
    })
    assertEq(channel.tasks.length, 1, '只有渠道消息是任务；ACP 子会话 user 消息不算')
    assertEq(channel.tasks[0].id, channelIdempotency, '渠道任务号取 channel-user idempotencyKey')
    assertEq(channel.tasks[0].text, '渠道任务', '渠道任务文本')
    assertEq(channel.tasks[0].children.length, 1, '渠道任务 spawn 归属')
    assertEq(channel.tasks[0].children[0].key, channelKey, '渠道任务子会话')
    assertEq(
      channel.tasks[0].children[0].parentRunId,
      'run-channel-1',
      '渠道消息初始 run 通过 parentId 链识别'
    )
    assertDeepEq(
      channel.tasks[0].sourceChannel,
      { channel: 'openclaw-weixin' },
      '任务自身记录来源渠道'
    )
    assertDeepEq(
      channel.tasks[0].outboundChannels,
      [{ channel: 'qqbot', accountId: 'qq-1' }],
      '任务自身记录推送渠道（按 run 归属）'
    )
    assertEq(channel.channels.inbound.length, 1, '提取入站渠道')
    assertEq(channel.channels.inbound[0].channel, 'openclaw-weixin', '入站渠道 id')
    assertDeepEq(
      channel.channels.outbound
        .map((item) => `${item.channel}:${item.accountId ?? ''}`)
        .sort(),
      ['feishu:acct-1', 'qqbot:qq-1'],
      '提取直推 key 与 message 工具推送的渠道'
    )
    const channelGraph = buildWorkflowTaskGraph({
      sessions: [{ key: 'agent:main:main', agentId: 'main', spawnDepth: 0 }],
      parsed: [channel]
    })
    assertDeepEq(
      channelGraph.channels
        .map((item) => `${item.direction}:${item.channel}:${item.accountId ?? ''}`)
        .sort(),
      ['in:openclaw-weixin:', 'out:feishu:acct-1', 'out:qqbot:qq-1'],
      'task-graph 透出会话入站/推送渠道'
    )
    assertDeepEq(
      channelGraph.tasks[0].sourceChannel,
      { channel: 'openclaw-weixin' },
      'task-graph 透出任务来源渠道'
    )
    assertDeepEq(
      channelGraph.tasks[0].outboundChannels,
      [{ channel: 'qqbot', accountId: 'qq-1' }],
      'task-graph 透出任务推送渠道'
    )

    const prefixTask = extractSessionTasks({
      sessionKey: 'agent:main:main',
      agentId: 'main',
      sessionId: 'sid-prefix',
      events: [
        JSON.stringify({
          type: 'message',
          id: 'evt-prefix-user',
          parentId: null,
          timestamp: 6000,
          message: {
            role: 'user',
            content: '前缀任务',
            timestamp: 6000,
            idempotencyKey: 'job-1',
            provenance: { kind: 'external_user' },
            __openclaw: { senderIsOwner: true, transport: { channel: 'weixin' } }
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'evt-prefix-out',
          parentId: 'evt-prefix-user',
          timestamp: 6100,
          message: {
            role: 'assistant',
            content: '推送内容',
            timestamp: 6100,
            idempotencyKey:
              'outbound-delivery:cron-direct-delivery:v1:cron:job-10:6100:feishu:acct:user%40im::0'
          }
        })
      ]
    })
    assert(
      prefixTask.tasks[0] && !prefixTask.tasks[0].outboundChannels,
      '出站 key 只按完整段匹配任务 id，job-1 不挂到 job-10'
    )
    assertEq(prefixTask.channels.outbound.length, 1, '未归属任务的推送仍保留会话级渠道')

    const budgetGraph = buildWorkflowTaskGraph({
      sessions: [{ key: 'agent:main:main', agentId: 'main', spawnDepth: 0 }],
      parsed: [
        {
          sessionKey: 'agent:main:main',
          channels: {
            inbound: Array.from({ length: 200 }, (_, index) => ({
              channel: 'weixin',
              accountId: `${'a'.repeat(128)}-${index}`
            })),
            outbound: []
          },
          tasks: Array.from({ length: 30 }, (_, index) => ({
            id: `budget-${index}`,
            sessionKey: 'agent:main:main',
            agentId: 'main',
            text: 'x'.repeat(6000),
            children: [],
            handoffs: []
          }))
        }
      ]
    })
    assertEq(budgetGraph.tasks.length, 30, '预算测试保留 30 个任务')
    assert(
      budgetGraph.channels.length > 0 && budgetGraph.channels.length < 200,
      '渠道与任务共用 MAX_TASK_GRAPH_CHARS 预算（超额渠道被截断）'
    )

    // 排队任务 B 之后，A 的 announce 续跑里再 spawn：childRunId 子串优先于 parentId 链
    const announceA = 'run-announce-a'
    const queuedChildA = 'agent:main:acp:queued-announce-child-a'
    const queuedChildD = 'agent:main:acp:queued-announce-child-d'
    const announceRun = `announce:requester-settle:main:${parentKey}:run-announce-child-a:yield-1`
    const announceEvents = [
      rawEvent(
        'evt-ann-a',
        null,
        {
          role: 'user',
          content: '任务 A',
          timestamp: 7000,
          idempotencyKey: `${announceA}:user`,
          provenance: { kind: 'external_user' }
        },
        7000
      ),
      rawEvent(
        'evt-ann-b',
        'evt-ann-a',
        {
          role: 'user',
          content: '任务 B（排队）',
          timestamp: 7001,
          idempotencyKey: 'run-announce-b:user',
          provenance: { kind: 'external_user' }
        },
        7001
      ),
      spawnEvent(queuedChildA, 'run-announce-child-a', {
        taskRunId: announceA,
        timestamp: 7002
      }),
      rawEvent(
        'evt-ann-assistant',
        'evt-ann-b',
        {
          role: 'assistant',
          content: '',
          timestamp: 7003,
          __openclaw: { runId: announceRun }
        },
        7003
      ),
      spawnEvent(queuedChildD, 'run-announce-child-d', {
        taskRunId: announceRun,
        timestamp: 7004
      })
    ]
    const announced = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-announce',
      events: announceEvents
    })
    assertDeepEq(
      announced.tasks[0].children.map((child) => child.key),
      [queuedChildA, queuedChildD],
      'announce 续跑的 spawn 按 childRunId 归回任务 A'
    )
    assertDeepEq(
      announced.tasks[1].children.map((child) => child.key),
      [],
      '排队任务 B 不吞掉 A 的续跑 spawn'
    )

    // 渠道任务 A 后面又来任务 B：A 的 run 仍要经 parentId 链归到 A（不能靠 currentTask 兜底）
    const chainChannelId = 'channel-user:v1:chain'
    const chainChannelKey = 'agent:main:acp:chain-channel-child'
    const chainEvents = [
      rawEvent(
        'evt-chain-a',
        null,
        {
          role: 'user',
          content: '渠道任务 A',
          timestamp: 7100,
          idempotencyKey: chainChannelId,
          __openclaw: {
            senderIsOwner: false,
            transport: { channel: 'openclaw-weixin', messageId: 'm-chain' },
            requesterOrigin: { sessionKey: 'agent:main:main' }
          }
        },
        7100
      ),
      rawEvent(
        'evt-chain-assistant',
        'evt-chain-a',
        {
          role: 'assistant',
          content: 'ok',
          timestamp: 7101,
          __openclaw: { runId: 'run-chain-channel' }
        },
        7101
      ),
      rawEvent(
        'evt-chain-b',
        'evt-chain-assistant',
        {
          role: 'user',
          content: '任务 B',
          timestamp: 7102,
          idempotencyKey: 'run-chain-b:user',
          provenance: { kind: 'external_user' }
        },
        7102
      ),
      spawnEvent(chainChannelKey, 'run-chain-channel-child', {
        taskRunId: 'run-chain-channel',
        timestamp: 7103
      })
    ]
    const chain = extractSessionTasks({
      sessionKey: 'agent:main:main',
      agentId: 'main',
      sessionId: 'sid-chain',
      events: chainEvents
    })
    assertEq(chain.tasks.length, 2, '渠道任务 A 与后到任务 B 是两个任务')
    assertEq(chain.tasks[0].id, chainChannelId, '渠道任务 A 的 id')
    assertDeepEq(
      chain.tasks[0].children.map((child) => child.key),
      [chainChannelKey],
      '渠道任务 A 的初始 run 经 parentId 链映射后仍归 A'
    )
    assertDeepEq(
      chain.tasks[1].children.map((child) => child.key),
      [],
      '后到任务 B 不吞掉渠道任务 A 的 spawn'
    )
    const acpTransportGuard = extractSessionTasks({
      sessionKey: 'agent:main:acp:guard-child',
      agentId: 'main',
      sessionId: 'sid-acp-guard',
      events: [
        rawEvent(
          'evt-acp-guard',
          null,
          {
            role: 'user',
            content: '带 transport 的 ACP 子会话 user 消息',
            timestamp: 7200,
            idempotencyKey: 'channel-user:v1:guard',
            __openclaw: {
              transport: { channel: 'openclaw-weixin', messageId: 'm-guard' }
            }
          },
          7200
        )
      ]
    })
    assertEq(
      acpTransportGuard.tasks.length,
      0,
      'ACP 子会话即使带 transport 也不作为任务起点'
    )

    // 失败/超时 completion 不能默认 done；无 block 时 outcome 也要保留
    const failedKey = 'agent:main:acp:failed-child'
    const failed = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-failed',
      events: [
        userEvent('失败任务', 'run-fail', 6000),
        spawnEvent(failedKey, 'run-fail-child', { taskRunId: 'run-fail', timestamp: 6100 }),
        transcriptEvent(
          {
            role: 'user',
            content: 'Continue the OpenClaw runtime event.',
            timestamp: 6200,
            __openclaw: {
              subagentCompletions: [
                { runId: 'run-fail-child', sessionKey: failedKey, outcome: 'failed' }
              ]
            }
          },
          6200
        )
      ]
    })
    assertEq(failed.tasks[0].children[0].completionStatus, 'failed', '保留 completion.outcome')
    const failedGraph = buildWorkflowTaskGraph({
      sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
      parsed: [failed]
    })
    assertEq(
      failedGraph.derivedSessions[0]?.status,
      'error',
      'outcome=failed 的 derived 节点状态为错误'
    )
    const errorBlock = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-error-block',
      events: [
        userEvent('错误块任务', 'run-error-block', 6300),
        spawnEvent('agent:main:acp:error-block-child', 'run-error-block-child', {
          taskRunId: 'run-error-block',
          timestamp: 6400
        }),
        completionEvent(
          [{ runId: 'run-error-block-child', sessionKey: 'agent:main:acp:error-block-child' }],
          [block('写天气文档', 'error: Authentication required', '(no output)')],
          '',
          6500
        )
      ]
    })
    assertEq(
      errorBlock.tasks[0].children[0].completionStatus,
      'error: Authentication required',
      'block 的 error: 前缀状态保留'
    )
    const errorBlockGraph = buildWorkflowTaskGraph({
      sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
      parsed: [errorBlock]
    })
    assertEq(
      errorBlockGraph.derivedSessions[0]?.status,
      'error',
      'block 的 error: 前缀归一为错误状态'
    )
    const unknownBlock = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-unknown',
      events: [
        userEvent('未知任务', 'run-unknown', 6600),
        spawnEvent('agent:main:acp:unknown-child', 'run-unknown-child', {
          taskRunId: 'run-unknown',
          timestamp: 6700
        }),
        transcriptEvent(
          {
            role: 'user',
            content: 'Continue the OpenClaw runtime event.',
            timestamp: 6800,
            __openclaw: {
              subagentCompletions: [
                { runId: 'run-unknown-child', sessionKey: 'agent:main:acp:unknown-child' }
              ]
            }
          },
          6800
        )
      ]
    })
    const unknownGraph = buildWorkflowTaskGraph({
      sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
      parsed: [unknownBlock]
    })
    assertEq(
      unknownGraph.derivedSessions[0]?.status,
      'unknown',
      '没有 outcome/block 时状态为 unknown，不默认 done'
    )

    assertDeepEq(
      parseSubagentCompletionBlocks('Child task:\n<prompt-data>\n任务\n</prompt-data>\nstatus: ok\nChild result:\n<prompt-data>\n结果\n</prompt-data>')[0],
      { task: '任务', status: 'ok', result: '结果' },
      '完成块解析 status/result'
    )
    const archive = parseArchiveJsonl(
      [
        JSON.stringify({ type: 'session', id: 'sid-archive' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: '任务' } }),
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: '结果' }] }
        })
      ].join('\n')
    )
    assertEq(archive.sessionId, 'sid-archive', '归档 session 行 id')
    assertEq(archive.messages.length, 2, '归档 message 行转换')
    assertEq(archive.messages[1].content[0].text, '结果', '归档内容保留')
    const userOnlyArchive = [
      JSON.stringify({ type: 'session', id: 'sid-user-only' }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: '任务' } })
    ].join('\n')
    const mergedArchive = mergeArchivedChildMessages({
      archiveJsonl: userOnlyArchive,
      taskChild: {
        taskText: '任务',
        resultPreview: '失败原因',
        completedAt: 123
      }
    })
    assertEq(mergedArchive.messages.length, 2, '仅 user 的归档补 assistant 结果')
    assertEq(mergedArchive.messages[1].role, 'assistant', '补出的消息角色')
    assertEq(mergedArchive.messages[1].content, '失败原因', '补出的结果文本')
    const mergedNoArchive = mergeArchivedChildMessages({
      archiveJsonl: '',
      taskChild: {
        taskText: '任务',
        resultPreview: '结果',
        spawnedAt: 10,
        completedAt: 20
      }
    })
    assertEq(mergedNoArchive.messages.length, 2, '无归档时合成 user + assistant')
    assertEq(mergedNoArchive.messages[0].role, 'user', '合成任务消息')
    assertEq(mergedNoArchive.messages[1].role, 'assistant', '合成结果消息')
    const mergedStatusOnly = mergeArchivedChildMessages({
      archiveJsonl: userOnlyArchive,
      taskChild: {
        taskText: '任务',
        completionStatus: 'failed',
        completedAt: 123
      }
    })
    assert(
      mergedStatusOnly.messages[1].content.includes('failed'),
      '无结果文本时用 completionStatus 补失败状态'
    )

    // 真实 16bd 形状：outcome=failed 与 block error:... 同时存在，必须保留 block 失败详情
    const outcomeBlockKey = 'agent:main:acp:outcome-block-child'
    const outcomeBlockStatus = 'error: Authentication required | ACP_TURN_FAILED'
    const outcomeBlock = extractSessionTasks({
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-outcome-block',
      events: [
        userEvent('outcome+block', 'run-outcome-block', 7300),
        spawnEvent(outcomeBlockKey, 'run-outcome-block-child', {
          taskRunId: 'run-outcome-block',
          timestamp: 7400
        }),
        transcriptEvent(
          {
            role: 'user',
            content: `Child completion results:\n\n1. ${block('写天气文档', outcomeBlockStatus, '(no output)')}`,
            timestamp: 7500,
            __openclaw: {
              subagentCompletions: [
                {
                  runId: 'run-outcome-block-child',
                  sessionKey: outcomeBlockKey,
                  outcome: 'failed'
                }
              ]
            }
          },
          7500
        )
      ]
    })
    const outcomeBlockChild = outcomeBlock.tasks[0].children[0]
    assertEq(
      outcomeBlockChild.completionStatus,
      outcomeBlockStatus,
      'outcome 失败与 block 失败同时存在时保留 block 详情'
    )
    const outcomeBlockGraph = buildWorkflowTaskGraph({
      sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
      parsed: [outcomeBlock]
    })
    const outcomeBlockDerived = outcomeBlockGraph.derivedSessions[0]
    assertEq(outcomeBlockDerived.status, 'error', 'outcome+block 的 derived 状态为错误')
    assert(
      outcomeBlockDerived.lastAssistantMessage?.text.includes('Authentication required') &&
        outcomeBlockDerived.lastAssistantMessage?.text.includes('(no output)'),
      'derived 节点最近结果保留 block 失败原因与原始输出'
    )
    const outcomeBlockHistory = mergeArchivedChildMessages({
      archiveJsonl: userOnlyArchive,
      taskChild: outcomeBlockChild
    })
    assert(
      outcomeBlockHistory.messages[1].content.includes('Authentication required'),
      '归档只有 user 时历史仍能看到 block 失败详情'
    )

    const liveChildKey = 'agent:main:acp:live-child'
    const parsedTask = {
      sessionKey: parentKey,
      agentId: 'main',
      sessionId: 'sid-parent',
      tasks: [
        {
          id: 'run-parent-1',
          sessionKey: parentKey,
          agentId: 'main',
          text: '任务',
          startedAt: 1000,
          children: [
            {
              key: liveChildKey,
              parentKey,
              step: 1,
              taskText: '实时子会话',
              runtime: 'acp',
              harness: 'dsh',
              runId: 'run-live',
              returned: true,
              completionStatus: 'ok',
              spawnedAt: 1100,
              completedAt: 1200
            },
            {
              key: childA,
              parentKey,
              step: 2,
              taskText: '已清理子会话',
              runtime: 'acp',
              harness: 'codex',
              runId: 'run-child-a',
              returned: true,
              completionStatus: 'ok',
              spawnedAt: 1150,
              completedAt: 1300,
              resultPreview: '检查通过'
            }
          ]
        }
      ]
    }
    const graph = buildWorkflowTaskGraph({
      sessions: [
        { key: parentKey, agentId: 'main', spawnDepth: 0 },
        { key: liveChildKey, agentId: 'main', spawnDepth: 1 }
      ],
      parsed: [parsedTask]
    })
    assertEq(graph.tasks[0].children[0].live, true, '仍在直播快照里的子会话不生成 derived')
    assertEq(graph.tasks[0].children[1].derived, true, '缺失行的子会话标为 derived')
    assertEq(graph.derivedSessions.length, 1, '只派生缺失的那个子会话')
    const derived = graph.derivedSessions[0]
    assertEq(derived.key, childA, 'derived 节点使用 childSessionKey')
    assertEq(derived.parentSessionKey, parentKey, 'derived 节点挂回父会话')
    assertEq(derived.derived, true, 'derived 标记')
    assertEq(derived.acp?.agent, 'codex', 'derived ACP harness')
    assertEq(derived.label, '已清理子会话', 'derived 节点任务文本')
    assertEq(derived.status, 'done', '完成状态归一为 done')
    assertEq(derived.lastAssistantMessage?.text, '检查通过', 'derived 节点最近结果')
    assertEq(derived.spawnDepth, 1, 'derived 节点深度')
    return 'transcript 任务链 ✓'
  }
)

await r.check('WF14', 'workflow 任务图：未达成结果、重试尝试分组与交付物接力', () => {
  const parentKey = 'agent:main:dashboard:wf14'
  const failedKey = 'agent:main:acp:wf14-dsh-failed'
  const retryKey = 'agent:main:acp:wf14-dsh-retry'
  const codexKey = 'agent:main:acp:wf14-codex'
  const artifact = 'C:\\Users\\测试\\Desktop\\最近天气.md'
  const parsedTask = {
    sessionKey: parentKey,
    agentId: 'main',
    sessionId: 'sid-wf14',
    tasks: [
      {
        id: 'run-wf14',
        sessionKey: parentKey,
        agentId: 'main',
        text: '写天气文档后检查',
        startedAt: 2000,
        children: [
          {
            key: failedKey,
            parentKey,
            step: 1,
            taskText: '请在桌面创建 最近天气.md',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-dsh-1',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 2100,
            completedAt: 2200,
            resultPreview: '文件未能创建，因此没有写入字节数。'
          },
          {
            key: retryKey,
            parentKey,
            step: 2,
            taskText: '请在当前工作目录创建 最近天气.md',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-dsh-2',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 2300,
            completedAt: 2400,
            resultPreview: `${artifact}，909 字节`
          },
          {
            key: codexKey,
            parentKey,
            step: 3,
            taskText: `请只读检查 \`${artifact}\` 的内容和日期。`,
            runtime: 'acp',
            harness: 'codex',
            runId: 'run-wf14-codex',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 2500,
            completedAt: 2600,
            resultPreview:
              "Warning: Codex couldn't save diagnostic logs to its local database.\\n\\n检查通过，未写入任何文件。"
          }
        ]
      },
      {
        id: 'run-wf14-separate',
        sessionKey: parentKey,
        agentId: 'main',
        text: '两次成功的独立 DSH 任务',
        startedAt: 1000,
        children: [
          {
            key: 'agent:main:acp:wf14-separate-a',
            parentKey,
            step: 1,
            taskText: '独立任务 A',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-separate-a',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 1100,
            completedAt: 1200,
            resultPreview: '完成 A'
          },
          {
            key: 'agent:main:acp:wf14-separate-b',
            parentKey,
            step: 2,
            taskText: '独立任务 B',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-separate-b',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 1300,
            completedAt: 1400,
            resultPreview: '完成 B'
          }
        ]
      },
      {
        id: 'run-wf14-unrelated',
        sessionKey: parentKey,
        agentId: 'main',
        text: '失败后改派另一个独立 DSH 任务',
        startedAt: 500,
        children: [
          {
            key: 'agent:main:acp:wf14-unrelated-a',
            parentKey,
            step: 1,
            taskText: '查询北京天气',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-unrelated-a',
            returned: true,
            completionStatus: 'error',
            spawnedAt: 510,
            completedAt: 520,
            resultPreview: 'ACP_TURN_FAILED'
          },
          {
            key: 'agent:main:acp:wf14-unrelated-b',
            parentKey,
            step: 2,
            taskText: '整理会议纪要',
            runtime: 'acp',
            harness: 'dsh',
            runId: 'run-wf14-unrelated-b',
            returned: true,
            completionStatus: 'ok',
            spawnedAt: 530,
            completedAt: 540,
            resultPreview: '完成'
          }
        ]
      }
    ]
  }
  const graph = buildWorkflowTaskGraph({
    sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
    parsed: [parsedTask]
  })
  const task = graph.tasks.find((candidate) => candidate.id === 'run-wf14')
  const separate = graph.tasks.find((candidate) => candidate.id === 'run-wf14-separate')
  const unrelated = graph.tasks.find((candidate) => candidate.id === 'run-wf14-unrelated')
  assert(task, '任务图应包含 WF14 任务')
  assert(separate, '任务图应包含独立 DSH 任务')
  assert(unrelated, '任务图应包含失败后改派的 DSH 任务')
  const [failed, retry, codex] = task.children
  assertEq(failed.outcome, 'failed', 'status=ok 但结果文本明确未创建文件 → 任务结果未达成')
  assertEq(retry.outcome, 'succeeded', '重试成功')
  assertEq(codex.outcome, 'succeeded', 'Codex 告警文本不应误判为失败')
  assertEq(failed.logicalStep, 1, '第一次失败属于步骤 1')
  assertEq(failed.attempt, 1, '第一次失败是尝试 1')
  assertEq(failed.attemptCount, 2, '步骤 1 共两次尝试')
  assertEq(retry.logicalStep, 1, '同 harness 重试留在步骤 1')
  assertEq(retry.attempt, 2, '重试是尝试 2')
  assertEq(retry.attemptCount, 2, '重试尝试数')
  assertEq(codex.logicalStep, 2, 'Codex 是下一步骤')
  assertEq(codex.attempt, 1, 'Codex 是步骤 2 的第一次尝试')
  assertEq(codex.attemptCount, 1, 'Codex 尝试数')
  assertEq(task.handoffs.length, 1, '成功写入路径被下一步提示引用 → 一条交付物接力')
  assertEq(task.handoffs[0].fromKey, retryKey, '接力从成功写入的 DSH 发出')
  assertEq(task.handoffs[0].toKey, codexKey, '接力指向检查的 Codex')
  assertEq(task.handoffs[0].artifact, artifact, '接力携带交付物路径')
  assertEq(separate.children[0].logicalStep, 1, '成功的独立 DSH 不并入前一步')
  assertEq(separate.children[1].logicalStep, 2, '成功的独立 DSH 是新步骤')
  assertEq(separate.children[1].attempt, 1, '独立 DSH 是尝试 1')
  assertEq(separate.handoffs.length, 0, '无交付物引用不产生接力')
  assertEq(unrelated.children[0].outcome, 'failed', '失败任务结果')
  assertEq(unrelated.children[1].logicalStep, 2, '同 harness 但事由不同，不应并成重试')
  assertEq(unrelated.children[1].attempt, 1, '独立事由不是尝试 2')
  const derivedFailed = graph.derivedSessions.find((session) => session.key === failedKey)
  assert(derivedFailed, '未达成子会话应恢复为 derived 节点')
  assertEq(derivedFailed.status, 'done', '运行状态仍是 done（由页面叠加任务结果未达成）')
  assert(
    derivedFailed.lastAssistantMessage?.text.includes('未能创建'),
    '未达成结果文本应保留给节点展示'
  )
  return '未达成/尝试分组/交接 ✓'
})

await r.check('WF15', 'workflow 任务结果/重试/交接边界：成功语境、告警、路径形态与改述重试', () => {
  const parentKey = 'agent:main:dashboard:wf15'
  const classificationCases = [
    ['success-review', 'done', '只读审查完成：仓库处于只读模式，无法写入任何文件，所有检查通过。', 'succeeded'],
    ['repair-1', 'done', '排查完成，已修复“无法创建文件”的根因。', 'succeeded'],
    ['repair-2', 'done', '已写入文件，创建失败的原因已修复。', 'succeeded'],
    ['repair-3', 'done', '已确认写入失败日志中的问题并修复。', 'succeeded'],
    ['repair-then-pass', 'done', '检查未通过，已修复后重新检查通过。', 'succeeded'],
    ['partial-repair', 'done', '已修复部分问题，但目标未达成。', 'failed'],
    ['readonly-no-create', 'done', '只读检查完成：没有创建或修改任何文件。', 'succeeded'],
    ['readonly-no-generate', 'done', '只读检查完成：未生成任何文件，一切正常。', 'succeeded'],
    ['readonly-no-write', 'done', '只读检查完成：没有写入任何文件，一切正常。', 'succeeded'],
    ['failed-no-ability', 'done', '文件没能创建。', 'failed'],
    ['failed-unsuccessful-create', 'done', '未成功创建文件', 'failed'],
    ['repair-no-quote', 'done', '已修复文件未能创建的问题。', 'succeeded'],
    ['repair-resolve', 'done', '已解决文件保存失败的问题。', 'succeeded'],
    ['repair-after', 'done', '文件未能创建的问题已经修复。', 'succeeded'],
    ['repair-no-quote-2', 'done', '排查完成，已修复无法创建文件的问题。', 'succeeded'],
    [
      'quoted-success-old',
      'done',
      '文件未能创建；日志里写着“检查通过”是上一次的结果。',
      'failed'
    ],
    [
      'warning-file-failure',
      'done',
      'Warning: 文件未能创建，因此没有写入字节数。',
      'failed'
    ],
    [
      'middle-failure',
      'done',
      `${'A'.repeat(300)}文件未能创建。${'B'.repeat(300)}完成`,
      'failed'
    ],
    ['success-but-file-fail', 'done', '检查通过，但文件未能创建。', 'failed'],
    ['repair-partial-file-fail', 'done', '已修复部分问题，但文件仍然未能创建。', 'failed'],
    ['repair-partial-save-fail', 'done', '已修复部分问题，但保存失败。', 'failed'],
    ['handled-first-write-fail', 'done', '已处理完第一步，但写入失败。', 'failed'],
    ['repaired-still-file-fail', 'done', '已修复，文件仍未能创建。', 'failed'],
    ['analyze-failure', 'done', '已完成任务失败原因分析。', 'succeeded'],
    ['locate-root-cause', 'done', '已定位目标未达成的根因。', 'succeeded'],
    ['found-cause', 'done', '已找到检查未通过的原因。', 'succeeded'],
    ['repaired-check-failure', 'done', '已修复检查未通过的问题。', 'succeeded'],
    ['repaired-leftover', 'done', '已修复任务失败留下的问题。', 'succeeded'],
    ['troubleshoot-env', 'done', '排查完成：检查未通过是环境问题。', 'succeeded'],
    ['quoted-failure', 'done', '`文件未能创建`', 'failed'],
    ['double-quoted-failure', 'done', '"文件未能创建"', 'failed'],
    ['json-failure', 'done', '{"message":"文件未能创建"}', 'failed'],
    ['backtick-result-failure', 'done', '结果：`文件未能创建，因此没有写入字节数`', 'failed'],
    ['english-backtick-failure', 'done', 'Result: `failed to create the file`', 'failed'],
    ['check-not-passed', 'done', '检查没有通过。', 'failed'],
    ['check-mei-passed', 'done', '检查没通过。', 'failed'],
    ['not-passed-check', 'done', '未通过检查。', 'failed'],
    ['goal-not-met', 'done', '目标没达成。', 'failed'],
    ['task-not-done', 'done', '任务没完成。', 'failed'],
    ['check-result-fail', 'done', '检查结果：不通过。', 'failed'],
    ['test-result-fail', 'done', '测试结果：失败。', 'failed'],
    ['verify-result-fail', 'done', '验证结果：未通过。', 'failed'],
    ['unsuccessful-create', 'done', '未能成功创建文件', 'failed'],
    ['readonly-cannot-write', 'done', '只读检查完成：处于只读模式，无法写入任何文件。', 'succeeded'],
    [
      'diagnostic-warning-failure',
      'done',
      'Warning: failed to write diagnostic logs and 文件未能创建。',
      'failed'
    ],
    [
      'warning-1',
      'done',
      "Warning: Codex couldn't write diagnostic logs to disk.\n检查通过。",
      'succeeded'
    ],
    [
      'warning-2',
      'done',
      'Warning: failed to write diagnostic log file; task completed successfully.',
      'succeeded'
    ],
    ['failed-file', 'done', '文件未能创建，因此没有写入字节数。', 'failed'],
    ['denied', 'done', 'Permission denied: cannot write file', 'failed'],
    ['rejected', 'done', '写入被拒绝', 'failed'],
    ['not-created', 'done', '文件没有成功创建', 'failed'],
    ['save-failed', 'done', '文件保存失败，未生成报告。', 'failed'],
    ['task-failed', 'done', '任务失败：目标未达成', 'failed'],
    ['unknown-failed', 'unknown', '任务失败：目标未达成', 'failed'],
    ['unknown-text', 'unknown', '任务正常完成', 'unknown'],
    ['reported-not-created', 'done', '已完成，但文件未能创建。', 'failed'],
    ['done-empty', 'done', '', 'succeeded'],
    ['unknown-empty', 'unknown', '', 'unknown']
  ]
  const classificationTasks = classificationCases.map(
    ([id, status, result, expected], index) => ({
      id: `wf15-classify-${id}`,
      sessionKey: parentKey,
      agentId: 'main',
      text: id,
      startedAt: 3000 - index,
      children: [
        {
          key: `agent:main:acp:wf15-classify-${id}`,
          parentKey,
          step: 1,
          taskText: id,
          runtime: 'acp',
          harness: 'dsh',
          returned: true,
          completionStatus: status,
          ...(result ? { resultPreview: result } : {})
        }
      ],
      expected
    })
  )
  const retryCases = [
    ['missing-first', '', '补写文件', false],
    ['missing-second', '请创建 最近天气.md', '', false],
    [
      'diff-implicit',
      '请帮我检查一下这个文件的内容是否正确并给出结论',
      '请帮我检查一下那个文件的内容是否完整并给出结论',
      false
    ],
    [
      'diff-files',
      '请把 fileA.txt 的内容复制到 outA.txt',
      '请把 fileB.txt 的内容复制到 outB.txt',
      false
    ],
    [
      'different-dirs',
      '把 C:\\projectA\\README.md 里的错别字修正一下',
      '把 C:\\projectB\\README.md 里的错别字修正一下',
      false
    ],
    ['same-file-different-task', '读取 README.md 并总结', '翻译 README.md 为英文', false],
    ['stock', '请分析股票报告', '请分析股票报告并给出投资建议', false],
    [
      'rephrase-same-file',
      '请在桌面创建 最近天气.md',
      '上次没有创建成功。请改用工作区目录创建 最近天气.md，并写入今天的天气数据。',
      true
    ],
    [
      'same-prompt',
      '只回复 ACP-OK，不要读写或修改任何文件。',
      '只回复 ACP-OK，不要读写或修改任何文件。',
      true
    ],
    ['fail-topic-login-pay', '检查登录失败的原因', '检查支付失败的原因', false],
    ['fail-topic-repair', '修复登录失败的问题', '修复支付失败的问题', false],
    ['fail-topic-logs', '检查构建失败日志', '检查部署失败日志', false],
    ['fail-topic-analysis', '分析测试失败原因', '分析性能测试失败原因', false],
    [
      'shared-nongeneric-after-generic',
      '请同时更新 README.md 和 report.md 的内容并保持一致',
      '请同时更新 README.md 和 report.md 的内容并保持格式一致',
      true
    ],
    ['retry-no-file', '查询北京天气', '上次查询失败，请重新查询北京天气', true]
  ]
  const retryTasks = retryCases.map(([id, first, second], index) => ({
    id: `wf15-retry-${id}`,
    sessionKey: parentKey,
    agentId: 'main',
    text: id,
    startedAt: 2000 - index,
    children: [
      {
        key: `agent:main:acp:wf15-retry-${id}-1`,
        parentKey,
        step: 1,
        ...(first ? { taskText: first } : {}),
        runtime: 'acp',
        harness: 'dsh',
        returned: true,
        completionStatus: 'error',
        resultPreview: 'ACP_TURN_FAILED'
      },
      {
        key: `agent:main:acp:wf15-retry-${id}-2`,
        parentKey,
        step: 2,
        ...(second ? { taskText: second } : {}),
        runtime: 'acp',
        harness: 'dsh',
        returned: true,
        completionStatus: 'ok',
        resultPreview: '完成'
      }
    ],
    expectedGrouped: retryCases[index][3]
  }))
  const pathCases = [
    [
      'space-quoted',
      '已写入“C:\\Users\\Test User\\Desktop\\report.md”，12 字节',
      '请只读检查 report.md',
      'report.md'
    ],
    [
      'space-unquoted',
      '已写入 C:\\Users\\Test User\\Desktop\\report.md，12 字节',
      '请只读检查 report.md',
      'report.md'
    ],
    [
      'forward',
      '已写入 C:/Users/测试/Desktop/report.md，12 字节',
      '请只读检查 report.md',
      'report.md'
    ],
    [
      'unc',
      '已写入 \\\\server\\share\\report.md，12 字节',
      '请只读检查 report.md',
      'report.md'
    ],
    [
      'chinese-paren',
      '已写入（C:\\Users\\测试\\Desktop\\report.md）',
      '请只读检查 report.md',
      'report.md'
    ],
    ['relative', '已写入 最近天气.md，909 字节', '请检查最近天气.md', '最近天气.md'],
    [
      'vue',
      '已写入 src\\views\\agents\\WorkflowPage.vue',
      '请只读检查 WorkflowPage.vue',
      'WorkflowPage.vue'
    ],
    [
      'source-cjk-prefix',
      '已写入最近天气.md，909 字节',
      '请检查最近天气.md',
      '最近天气.md'
    ],
    [
      'dot-dir-space',
      '已写入 C:\\Users\\John.Doe Space\\Desktop\\report.md，12 字节',
      '请检查 report.md',
      'report.md'
    ]
  ]
  const pathTasks = pathCases.map(([id, result, target], index) => ({
    id: `wf15-path-${id}`,
    sessionKey: parentKey,
    agentId: 'main',
    text: id,
    startedAt: 1000 - index,
    children: [
      {
        key: `agent:main:acp:wf15-path-${id}-1`,
        parentKey,
        step: 1,
        taskText: '写文件',
        runtime: 'acp',
        harness: 'dsh',
        returned: true,
        completionStatus: 'ok',
        resultPreview: result
      },
      {
        key: `agent:main:acp:wf15-path-${id}-2`,
        parentKey,
        step: 2,
        taskText: target,
        runtime: 'acp',
        harness: 'codex',
        returned: true,
        completionStatus: 'ok',
        resultPreview: '通过'
      }
    ],
    expectedFile: pathCases[index][3]
  }))
  const noHandoffCases = [
    ['substring', '已写入 C:\\x\\a.md', '请检查 data.md', '通过', '写文件'],
    [
      'different-dirs',
      '已写入 C:\\projectA\\report.md',
      '请检查 D:\\projectB\\report.md',
      '通过',
      '写文件'
    ],
    ['target-result-negation', '已写入 C:\\x\\report.md', '请检查内容', '未涉及 report.md', '写文件'],
    ['source-tasktext-input', '已完成', '请检查 input.csv', '通过', '请读取 input.csv 后写报告']
  ]
  const noHandoffTasks = noHandoffCases.map(
    ([id, sourceResult, target, targetResult, sourceTaskText], index) => ({
      id: `wf15-no-handoff-${id}`,
      sessionKey: parentKey,
      agentId: 'main',
      text: id,
      startedAt: 500 - index,
      children: [
        {
          key: `agent:main:acp:wf15-no-handoff-${id}-1`,
          parentKey,
          step: 1,
          taskText: sourceTaskText,
          runtime: 'acp',
          harness: 'dsh',
          returned: true,
          completionStatus: 'ok',
          resultPreview: sourceResult
        },
        {
          key: `agent:main:acp:wf15-no-handoff-${id}-2`,
          parentKey,
          step: 2,
          taskText: target,
          runtime: 'acp',
          harness: 'codex',
          returned: true,
          completionStatus: 'ok',
          resultPreview: targetResult
        }
      ]
    })
  )
  const graphFor = (tasks) =>
    buildWorkflowTaskGraph({
      sessions: [{ key: parentKey, agentId: 'main', spawnDepth: 0 }],
      parsed: [
        {
          sessionKey: parentKey,
          agentId: 'main',
          sessionId: 'sid-wf15',
          tasks
        }
      ]
    })
  const classificationGraphs = []
  for (let index = 0; index < classificationTasks.length; index += 20) {
    classificationGraphs.push(graphFor(classificationTasks.slice(index, index + 20)))
  }
  const classificationResults = new Map()
  for (const graph of classificationGraphs) {
    for (const task of graph.tasks) classificationResults.set(task.id, task)
  }
  const behaviorGraph = graphFor([...retryTasks, ...pathTasks, ...noHandoffTasks])
  for (const task of classificationTasks) {
    const kept = classificationResults.get(task.id)
    assert(kept, `分类任务 ${task.id} 应保留`)
    assertEq(kept.children[0].outcome, task.expected, `${task.id} 任务结果`)
  }
  for (const task of retryTasks) {
    const kept = behaviorGraph.tasks.find((candidate) => candidate.id === task.id)
    assert(kept, `重试任务 ${task.id} 应保留`)
    const second = kept.children[1]
    assertEq(
      second.logicalStep,
      task.expectedGrouped ? 1 : 2,
      `${task.id} 是否并入同一步骤`
    )
    assertEq(second.attempt, task.expectedGrouped ? 2 : 1, `${task.id} 尝试序号`)
  }
  for (const task of pathTasks) {
    const kept = behaviorGraph.tasks.find((candidate) => candidate.id === task.id)
    assert(kept, `路径任务 ${task.id} 应保留`)
    assertEq(kept.handoffs.length, 1, `${task.id} 应推断一条交接`)
    assert(
      String(kept.handoffs[0]?.artifact ?? '').endsWith(task.expectedFile),
      `${task.id} 交接应包含文件名 ${task.expectedFile}`
    )
  }
  for (const task of noHandoffTasks) {
    const kept = behaviorGraph.tasks.find((candidate) => candidate.id === task.id)
    assert(kept, `负例任务 ${task.id} 应保留`)
    assertEq(kept.handoffs.length, 0, `${task.id} 不应产生交接`)
  }
  return '结果/重试/路径边界 ✓'
})

await r.check('WF16', 'workflow.ts：host 白名单边界（尝试/结果夹取、handoff 端点过滤）', () => {
  const childKey = 'agent:main:acp:cap'
  const mapped = mods.workflow.mapWorkflowTaskGraph({
    tasks: [
      {
        id: 'run-host-cap',
        sessionKey: 'agent:main:root',
        agentId: 'main',
        text: 'cap',
        children: [
          {
            key: childKey,
            parentKey: 'agent:main:root',
            step: 9999,
            logicalStep: 9999,
            attempt: 9999,
            attemptCount: 1000000,
            outcome: 'bogus',
            taskText: 'cap',
            runtime: 'acp',
            harness: 'dsh',
            returned: true,
            completionStatus: 'x'.repeat(100),
            live: false,
            derived: true
          },
          {
            key: 'agent:main:acp:cap2',
            parentKey: 'agent:main:root',
            step: 9999,
            attempt: 9999,
            attemptCount: 1000000,
            outcome: 'succeeded',
            taskText: 'cap2',
            runtime: 'acp',
            harness: 'dsh',
            returned: true,
            completionStatus: 'ok',
            live: false,
            derived: true
          }
        ],
        handoffs: [
          {
            fromKey: childKey,
            toKey: 'agent:main:acp:missing',
            artifact: 'C:\\x\\report.md'
          }
        ]
      }
    ],
    derivedSessions: []
  })
  const task = mapped.tasks[0]
  assertEq(task.children.length, 2, 'host 保留两个子节点')
  assertEq(task.children[0].logicalStep, 100, 'logicalStep 上限')
  assertEq(task.children[0].attempt, 100, 'attempt 上限')
  assertEq(task.children[0].attemptCount, 100, 'attemptCount 上限')
  assertEq(task.children[0].outcome, undefined, '非法 outcome 被丢弃')
  assertEq(task.children[0].completionStatus?.length, 64, 'completionStatus 回到 64 上限')
  assertEq(task.children[1].logicalStep, 100, '缺 logicalStep 时 fallback step 也夹取')
  assertEq(task.handoffs.length, 0, 'handoff 端点不在 children 中时被过滤')
  const mappedChannels = mods.workflow.mapWorkflowTaskGraph({
    tasks: [],
    derivedSessions: [],
    channels: [
      { sessionKey: 'agent:main:root', channel: 'feishu', accountId: 'acct', direction: 'out' },
      { sessionKey: '', channel: 'feishu', direction: 'in' },
      { sessionKey: 'agent:main:root', channel: '', direction: 'in' },
      { sessionKey: 'agent:main:root', channel: 'qqbot', direction: 'sideways' },
      { sessionKey: 'agent:main:root', channel: 'weixin', direction: 'in' }
    ]
  }).channels
  assertEq(mappedChannels.length, 2, 'host 只保留合法渠道')
  assertEq(mappedChannels[0].direction, 'out', '推送渠道方向')
  assertEq(mappedChannels[1].channel, 'weixin', '入站渠道保留')
  const sanitizedChannel = mods.workflow.mapWorkflowTaskGraph({
    tasks: [],
    derivedSessions: [],
    channels: [
      {
        sessionKey: 'agent:main:root',
        channel: 'fei\u202eshu\u200b\n\t',
        accountId: 'acct\u202e',
        direction: 'in'
      }
    ]
  }).channels[0]
  assert(
    sanitizedChannel &&
      !/[\u200b-\u200f\u202a-\u202e]/.test(
        `${sanitizedChannel.channel}${sanitizedChannel.accountId ?? ''}`
      ) &&
      !/[\r\n\t]/.test(`${sanitizedChannel.channel}${sanitizedChannel.accountId ?? ''}`),
    '渠道字段清理 bidi / 零宽 / 换行制表控制字符'
  )
  const clippedChannel = mods.workflow.mapWorkflowTaskGraph({
    tasks: [],
    derivedSessions: [],
    channels: [
      {
        sessionKey: 's'.repeat(600),
        channel: 'c'.repeat(80),
        accountId: 'a'.repeat(200),
        direction: 'in'
      }
    ]
  }).channels[0]
  assertEq(clippedChannel.sessionKey.length, 512, '渠道 sessionKey 上限 512')
  assertEq(clippedChannel.channel.length, 64, '渠道名上限 64')
  assertEq(clippedChannel.accountId.length, 128, '渠道账号上限 128')
  const mappedTaskChannels = mods.workflow.mapWorkflowTaskGraph({
    tasks: [
      {
        id: 'run-task-channels',
        sessionKey: 'agent:main:root',
        text: 'channels',
        sourceChannel: { channel: 'weixin', accountId: 'a'.repeat(200) },
        outboundChannels: [
          { channel: '' },
          ...Array.from({ length: 9 }, (_, index) => ({
            channel: 'feishu',
            accountId: `acct-${index}`
          }))
        ],
        children: [],
        handoffs: []
      }
    ],
    derivedSessions: []
  }).tasks[0]
  assertEq(mappedTaskChannels.sourceChannel?.channel, 'weixin', 'host 保留任务来源渠道')
  assertEq(
    mappedTaskChannels.sourceChannel?.accountId?.length,
    128,
    '任务来源账号夹到 128'
  )
  assertEq(mappedTaskChannels.outboundChannels?.length, 8, '任务推送渠道上限 8')
  assert(
    mappedTaskChannels.outboundChannels?.every((channel) => channel.channel === 'feishu'),
    '任务推送渠道丢弃空渠道并保留合法项'
  )
  return 'host 边界 ✓'
})

await r.check('WF12', 'workflow-transcript-reader：只读 agent DB 读取 transcript 与已删子会话归档', () => {
  const dir = mkdtempSync(join(tmpdir(), 'umi-workflow-transcript-'))
  const configDir = join(dir, '.openclaw')
  const stateDir = join(configDir, 'state')
  const agentDir = join(configDir, 'agents', 'main', 'agent')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const statePath = join(stateDir, 'openclaw.sqlite')
  const agentPath = join(agentDir, 'openclaw-agent.sqlite')
  let reader = null
  try {
    const stateDb = new DatabaseSync(statePath)
    try {
      stateDb.exec(
        'create table agent_databases (agent_id text primary key, path text not null, schema_version integer, last_seen_at integer)'
      )
      stateDb
        .prepare(
          'insert into agent_databases (agent_id, path, schema_version, last_seen_at) values (?, ?, ?, ?)'
        )
        .run('main', 'agents\\main\\agent\\openclaw-agent.sqlite', 48, 1)
    } finally {
      stateDb.close()
    }
    const plainEvent = JSON.stringify({
      type: 'message',
      message: { role: 'user', content: 'plain' }
    })
    const zstdEvent = JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: 'zstd' }
    })
    const archiveJsonl = [
      JSON.stringify({ type: 'session', id: 'sid-deleted' }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: '历史任务' } }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: '历史结果' }] }
      })
    ].join('\n')
    const agentDb = new DatabaseSync(agentPath)
    try {
      agentDb.exec(
        'create table session_nodes (session_key text primary key, current_session_id text)'
      )
      agentDb.exec(
        'create table transcript_events (session_id text, seq integer, event_json text, event_zstd blob)'
      )
      agentDb.exec(
        'create table session_transcript_archives (session_id text, session_key text, reason text, encoding text, archive_blob blob, created_at integer)'
      )
      agentDb
        .prepare('insert into session_nodes (session_key, current_session_id) values (?, ?)')
        .run('agent:main:parent', 'sid-1')
      agentDb
        .prepare(
          'insert into transcript_events (session_id, seq, event_json, event_zstd) values (?, ?, ?, ?)'
        )
        .run('sid-1', 1, plainEvent, null)
      agentDb
        .prepare(
          'insert into transcript_events (session_id, seq, event_json, event_zstd) values (?, ?, ?, ?)'
        )
        .run('sid-1', 2, null, zstdCompressSync(Buffer.from(zstdEvent)))
      agentDb
        .prepare(
          'insert into session_transcript_archives (session_id, session_key, reason, encoding, archive_blob, created_at) values (?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sid-deleted',
          'agent:main:acp:deleted',
          'deleted',
          'zstd',
          zstdCompressSync(Buffer.from(archiveJsonl)),
          1
        )
    } finally {
      agentDb.close()
    }
    reader = createTranscriptReader(statePath)
    const transcript = reader.readSessionTranscript({
      sessionKey: 'agent:main:parent',
      agentId: 'main',
      sessionId: 'sid-1'
    })
    assertEq(transcript.sessionId, 'sid-1', '读取当前 transcript sessionId')
    assertEq(transcript.maxSeq, 2, 'maxSeq')
    assertEq(transcript.events.length, 2, '读取两条事件')
    assertEq(JSON.parse(transcript.events[0]).message.content, 'plain', '明文 event_json')
    assertEq(JSON.parse(transcript.events[1]).message.content, 'zstd', 'zstd event_zstd 解码')
    const byKey = reader.readSessionTranscript({
      sessionKey: 'agent:main:parent',
      agentId: 'main'
    })
    assertEq(byKey.sessionId, 'sid-1', '缺 sessionId 时按 session_nodes 查')
    assertEq(byKey.events.length, 2, '按 sessionKey 回退读取')
    const archive = reader.readArchive({
      agentId: 'main',
      sessionKey: 'agent:main:acp:deleted'
    })
    assertEq(archive?.sessionId, 'sid-deleted', '归档 sessionId')
    const archiveParsed = parseArchiveJsonl(archive?.jsonl)
    assertEq(archiveParsed.messages.length, 2, '归档消息解析')
    assertEq(archiveParsed.messages[1].content[0].text, '历史结果', '归档内容解码')
    const updatedDb = new DatabaseSync(agentPath)
    try {
      updatedDb
        .prepare(
          'insert into transcript_events (session_id, seq, event_json, event_zstd) values (?, ?, ?, ?)'
        )
        .run(
          'sid-1',
          3,
          JSON.stringify({ type: 'message', message: { role: 'user', content: 'new' } }),
          null
        )
    } finally {
      updatedDb.close()
    }
    const updated = reader.readSessionTranscript({
      sessionKey: 'agent:main:parent',
      agentId: 'main',
      sessionId: 'sid-1'
    })
    assertEq(updated.maxSeq, 3, '同一会话新增事件后缓存失效')
    assertEq(updated.events.length, 3, '重新读到新增事件')
    const missing = createTranscriptReader(join(dir, 'missing-state.sqlite'))
    assertEq(
      missing.readSessionTranscript({
        sessionKey: 'agent:main:parent',
        agentId: 'main',
        sessionId: 'sid-1'
      }).events.length,
      0,
      'state/agent DB 缺失时 fail-open'
    )
    assertEq(
      missing.readArchive({ agentId: 'main', sessionKey: 'agent:main:acp:deleted' }),
      null,
      '归档缺失返回 null'
    )
    missing.close()
  } finally {
    reader?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return 'transcript/归档只读 reader ✓'
})

await r.check('WF13', 'workflowRoute：task-graph 事件与 derived 子会话归档历史', async () => {
  const child = fakeChild()
  const events = []
  const route = createWorkflowRoute({
    nodePath: () => 'C:/fake-node',
    scriptPath: () => 'C:/resources/workflow-route.mjs',
    gatewayUrl: () => 'ws://127.0.0.1:3213',
    gatewayToken: () => 't',
    openClawPackageJson: () => 'C:/openclaw/package.json',
    spawn: () => child,
    restartDelayMs: 5,
    historyTimeoutMs: 20,
    onEvent: (event) => events.push(event)
  })
  try {
    route.start()
    child.stdout.emit('data', `${JSON.stringify({ type: 'reset' })}\n`)
    child.stdout.emit('data', `${JSON.stringify({ type: 'ready', connId: 'c1' })}\n`)
    child.stdout.emit(
      'data',
      `${JSON.stringify({
        type: 'snapshot',
        payload: {
          list: {
            sessions: [{ agentId: 'main', key: 'agent:main:root', sessionId: 'sess-root' }]
          }
        }
      })}\n`
    )
    const derivedKey = 'agent:main:acp:deleted'
    const codexKey = 'agent:main:acp:codex'
    child.stdout.emit(
      'data',
      `${JSON.stringify({
        type: 'task-graph',
        payload: {
          tasks: [
            {
              id: 'run-1',
              sessionKey: 'agent:main:root',
              agentId: 'main',
              text: '写天气后检查',
              startedAt: 1,
              children: [
                {
                  key: derivedKey,
                  parentKey: 'agent:main:root',
                  step: 1,
                  logicalStep: 1,
                  attempt: 1,
                  attemptCount: 2,
                  outcome: 'failed',
                  harness: 'dsh',
                  runtime: 'acp',
                  taskText: '写天气',
                  returned: true,
                  completionStatus: 'ok',
                  resultPreview: '完成',
                  live: false,
                  derived: true
                },
                {
                  key: codexKey,
                  parentKey: 'agent:main:root',
                  step: 2,
                  logicalStep: 2,
                  attempt: 1,
                  attemptCount: 1,
                  outcome: 'succeeded',
                  harness: 'codex',
                  runtime: 'acp',
                  taskText: '检查',
                  returned: true,
                  completionStatus: 'ok',
                  resultPreview: '通过',
                  live: false,
                  derived: true
                }
              ],
              handoffs: [
                {
                  fromKey: derivedKey,
                  toKey: codexKey,
                  artifact: 'C:\\Users\\测试\\Desktop\\最近天气.md'
                }
              ]
            }
          ],
          derivedSessions: [
            {
              agentId: 'main',
              key: derivedKey,
              parentSessionKey: 'agent:main:root',
              spawnedBy: 'agent:main:root',
              spawnDepth: 1,
              label: '写天气',
              status: 'done',
              derived: true,
              acp: { agent: 'dsh' },
              lastAssistantMessage: { text: '完成', timestamp: 2 },
              updatedAt: 2
            },
            {
              agentId: 'main',
              key: codexKey,
              parentSessionKey: 'agent:main:root',
              spawnedBy: 'agent:main:root',
              spawnDepth: 1,
              label: '检查',
              status: 'done',
              derived: true,
              acp: { agent: 'codex' },
              lastAssistantMessage: { text: '通过', timestamp: 3 },
              updatedAt: 3
            }
          ]
        }
      })}\n`
    )
    const graphEvent = events.find((event) => event.type === 'task-graph')
    assert(graphEvent, '转发 task-graph 事件')
    assertEq(graphEvent.graph.tasks.length, 1, '任务列表白名单映射')
    assertEq(graphEvent.graph.tasks[0].children[0].step, 1, '子任务步骤')
    assertEq(graphEvent.graph.tasks[0].children[0].logicalStep, 1, '逻辑步骤白名单映射')
    assertEq(graphEvent.graph.tasks[0].children[0].attempt, 1, '尝试序号白名单映射')
    assertEq(graphEvent.graph.tasks[0].children[0].attemptCount, 2, '尝试总数白名单映射')
    assertEq(graphEvent.graph.tasks[0].children[0].outcome, 'failed', '任务结果白名单映射')
    assertEq(graphEvent.graph.tasks[0].children[1].logicalStep, 2, '下一步骤映射')
    assertEq(graphEvent.graph.tasks[0].handoffs.length, 1, '交接关系白名单映射')
    assertEq(graphEvent.graph.tasks[0].handoffs[0].fromKey, derivedKey, '交接源映射')
    assertEq(graphEvent.graph.tasks[0].handoffs[0].toKey, codexKey, '交接目标映射')
    assertEq(graphEvent.graph.derivedSessions.length, 2, 'derived 行白名单映射')
    assertEq(graphEvent.graph.derivedSessions[0].derived, true, 'derived 标记透出')
    const pending = route.history({ sessionKey: derivedKey, agentId: 'main' })
    const historyLine = JSON.parse(
      child.writes.filter((line) => line.includes('"history"')).at(-1)
    )
    assertEq(historyLine.type, 'history', 'derived 历史走 history 控制行')
    assertEq(historyLine.agentId, 'main', 'derived 历史带 agentId')
    child.stdout.emit(
      'data',
      `${JSON.stringify({
        type: 'history',
        requestId: historyLine.requestId,
        ok: true,
        payload: {
          sessionKey: derivedKey,
          agentId: 'main',
          sessionId: 'sid-deleted',
          messages: [{ role: 'assistant', text: '归档结果', at: 1, messageId: 'h1' }]
        }
      })}\n`
    )
    const history = await pending
    assertEq(history.messages[0].text, '归档结果', 'derived 归档历史返回')
    const unknown = await route
      .history({ sessionKey: 'agent:main:acp:unknown' })
      .catch((error) => error)
    assertEq(unknown.code, 'NOT_FOUND', '非 derived 且不在快照的会话仍拒绝')
    child.stdout.emit('data', `${JSON.stringify({ type: 'reset' })}\n`)
    const afterReset = await route
      .history({ sessionKey: derivedKey })
      .catch((error) => error)
    assertEq(afterReset.code, 'NOT_FOUND', 'reset 后 derived 白名单清空')
  } finally {
    route.stop()
  }
  const routeSource = readFileSync(
    join(repoRoot, 'resources', 'workflow-route.mjs'),
    'utf8'
  )
  assert(
    routeSource.includes('mergeArchivedChildMessages') &&
      routeSource.includes('transcriptReader.readArchive'),
    'route 的 derived 历史走归档 + completion 结果合并'
  )
  return '任务链事件与 derived 历史 ✓'
})

await r.check('AC5', '0C 声明式目录与 patch 纯函数：旧 workbuddy 精确清理、configured 命令保留、probeAgent/allowedAgents 与 extraDirs 检测', () => {
  const {
    ACP_EXTERNAL_AGENTS,
    readAcpStatus,
    buildAcpConfigPatch,
    createCommandExists
  } = mods.acp
  // 1) 声明式配置纯数据检查：无 international qoder 回退参数、无跳过审批参数
  const qoderDef = ACP_EXTERNAL_AGENTS.find((d) => d.id === 'qoder')
  assertDeepEq(qoderDef.detect, ['qoderclicn', 'qodercn'], 'qoder detect 只含国内版命令')
  assertEq(qoderDef.command, 'qoderclicn', 'qoder 默认命令 qoderclicn')
  assertEq(qoderDef.mode, 'custom', 'qoder 声明式 custom')
  assert(!ACP_EXTERNAL_AGENTS.some((d) => d.id === 'workbuddy' || d.detect.includes('qodercli')), '无 workbuddy 与国际版 qodercli')
  for (const d of ACP_EXTERNAL_AGENTS) {
    for (const arg of d.args) {
      assert(!/(?:^|-)(yolo|auto|bypass_permissions|dangerously-skip-permissions)(?:$|-|=)/i.test(arg), `目录参数无自动审批跳过标志：${d.id} ${arg}`)
    }
    // 允许 --permission-mode 但值必须是 default（取证见批次 1 的强制 default 契约扩展）
    const modeValues = d.args.flatMap((arg, index) =>
      arg === '--permission-mode' ? [d.args[index + 1] ?? ''] : []
    )
    for (const value of modeValues) {
      assertEq(value, 'default', `目录仅允许 --permission-mode default：${d.id}`)
    }
  }

  // 2) 已存在 configuredCommand 的 custom 命令保留（不因默认名覆盖用户配置）
  const existingCfg = {
    acpxNever: 1,
    plugins: { entries: { acpx: { enabled: true, config: { agents: { dsh: { command: 'my-dsh-wrapper', args: ['acp', '--custom'] } } } } } }
  }
  const stExisting = readAcpStatus(existingCfg, (cmd) => cmd === 'dsh')
  const dshView = stExisting.agents.find((a) => a.id === 'dsh')
  assertEq(dshView.command, 'my-dsh-wrapper', 'custom 保留已配置 command')
  assertDeepEq(dshView.args, ['acp', '--custom'], 'custom 保留已配置 args')
  assertEq(dshView.configured, true, 'custom 已写入配置 configured=true')
  assertEq(stExisting.probeAgent, '', '未配置时 probeAgent 透传空串')

  // 3) 清理旧 Umi 写入的假 workbuddy（command=codebuddy,args=['--acp'] → RFC7396 null 删除）
  const dirtyCfg = {
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              workbuddy: { command: 'codebuddy', args: ['--acp'] }
            }
          }
        }
      }
    }
  }
  const stDirty = readAcpStatus(dirtyCfg, () => false)
  const patchClean = buildAcpConfigPatch(dirtyCfg, stDirty)
  assert(patchClean.plugins.entries.acpx.config?.agents, '清理 workbuddy 时输出 agents 补丁')
  assertEq(patchClean.plugins.entries.acpx.config.agents.workbuddy, null, '旧 workbuddy 假配置 patch 写 null 删除')
  // 测试 helper mergeConfig 已按 RFC 7396 处理 null 删除（官方 openclaw config patch 先执行 delete 再跑 schema 校验的顺序另经真 CLI dry-run/实写实证）
  assert(!Object.prototype.hasOwnProperty.call(mergeConfig(dirtyCfg, patchClean).plugins.entries.acpx.config.agents, 'workbuddy'), '经 RFC7396 merge 后 workbuddy 键真正从配置删除')
  assertDeepEq(mergeConfig({ keep: 1, drop: 2 }, { drop: null }), { keep: 1 }, '测试 mergeConfig 遵循 RFC7396 null 删除语义')

  // 用户自己改过的同名 workbuddy 绝不误删：patch 中连 workbuddy 键都不能有（null 在 RFC7396 里就是删除！）
  const customWbCfg = {
    plugins: { entries: { acpx: { enabled: true, config: { agents: { workbuddy: { command: 'my-own-wb', args: ['--acp'] } } } } } }
  }
  const patchKeepWb = buildAcpConfigPatch(customWbCfg, readAcpStatus(customWbCfg, () => false))
  const keepWbAgents = patchKeepWb.plugins.entries.acpx.config?.agents ?? {}
  assert(
    !Object.prototype.hasOwnProperty.call(keepWbAgents, 'workbuddy'),
    '自定义 command 的同名 workbuddy 不得在 patch 中出现（含 null 删除标记）'
  )
  // 额外参数/不同命令的同名义项也绝不删（锁住 command 与 args 长度两道签名判断）
  const extraArgsWbCfg = {
    plugins: { entries: { acpx: { enabled: true, config: { agents: { workbuddy: { command: 'codebuddy', args: ['--acp', '--extra'] } } } } } }
  }
  const patchExtraWb = buildAcpConfigPatch(extraArgsWbCfg, readAcpStatus(extraArgsWbCfg, () => false))
  assert(
    !Object.prototype.hasOwnProperty.call(
      patchExtraWb.plugins.entries.acpx.config?.agents ?? {},
      'workbuddy'
    ),
    '用户给 codebuddy 加了额外参数的 workbuddy 不得删除'
  )
  const otherCmdWbCfg = {
    plugins: { entries: { acpx: { enabled: true, config: { agents: { workbuddy: { command: 'other-wb-launcher', args: ['--acp'] } } } } } }
  }
  const patchOtherWb = buildAcpConfigPatch(otherCmdWbCfg, readAcpStatus(otherCmdWbCfg, () => false))
  assert(
    !Object.prototype.hasOwnProperty.call(
      patchOtherWb.plugins.entries.acpx.config?.agents ?? {},
      'workbuddy'
    ),
    '不同 command 的同名 workbuddy 不得删除'
  )
  // N1：长度仍为 1 但首参不是 --acp 的同名 workbuddy 也不得删除
  const wrongFirstArgWbCfg = {
    plugins: { entries: { acpx: { enabled: true, config: { agents: { workbuddy: { command: 'codebuddy', args: ['--other'] } } } } } }
  }
  const patchWrongFirstWb = buildAcpConfigPatch(wrongFirstArgWbCfg, readAcpStatus(wrongFirstArgWbCfg, () => false))
  assert(
    !Object.prototype.hasOwnProperty.call(
      patchWrongFirstWb.plugins.entries.acpx.config?.agents ?? {},
      'workbuddy'
    ),
    'N1：单参数但非 --acp 的同名 workbuddy 不得删除'
  )

  // 4) probeAgent 生产可达规则（全部经纯 readAcpStatus + 普通 config，不手造 harness 字段，覆盖生产唯一调用路径）：
  //    仅当用户非空 allowedAgents 的首项命令未检测到、而白名单内有其它已检测命令时写白名单内首个已检测 id；
  //    首项已检测 / 全白名单都未检测 / allowedAgents 空（默认）均不写 probeAgent（交回 acpx 默认）；显式配置不覆盖。
  const mkWl = (allowed) => ({ acp: { allowedAgents: allowed }, plugins: { entries: { acpx: { enabled: true } } } })
  const patchWl = (allowed, detectFn) => buildAcpConfigPatch(mkWl(allowed), readAcpStatus(mkWl(allowed), detectFn))
  const prWhitelistFallback = patchWl(['not-installed-cli', 'dsh'], (c) => c === 'dsh')
  assertEq(
    prWhitelistFallback.plugins.entries.acpx.config.probeAgent,
    'dsh',
    '白名单首项未安装但白名单内 dsh 已检测时 probeAgent 指向已检测项（防 acpx 拿未安装首项探针把整个后端判 unavailable）'
  )
  const prFirstDetected = patchWl(['dsh', 'claude'], (c) => c === 'dsh')
  assert(
    !Object.prototype.hasOwnProperty.call(prFirstDetected.plugins.entries.acpx.config ?? {}, 'probeAgent'),
    '白名单首项本身已检测时不写 probeAgent（尊重 acpx 白名单首项默认）'
  )
  const prAllMissing = patchWl(['claude', 'qoder'], () => false)
  assert(
    !Object.prototype.hasOwnProperty.call(prAllMissing.plugins.entries.acpx.config ?? {}, 'probeAgent'),
    '白名单内全部未检测时不乱写 probeAgent'
  )
  const prEmptyWl = patchWl([], (c) => c === 'dsh' || c === 'claude')
  assert(
    !Object.prototype.hasOwnProperty.call(prEmptyWl.plugins.entries.acpx.config ?? {}, 'probeAgent'),
    'allowedAgents 为空时默认不写 probeAgent（回退 acpx 默认本地预装 codex，不盲猜 claude/dsh）'
  )
  const explicitProbeCfg = {
    plugins: { entries: { acpx: { enabled: true, config: { probeAgent: 'codex' } } } }
  }
  const probeKeep = buildAcpConfigPatch(explicitProbeCfg, readAcpStatus(explicitProbeCfg, () => false))
  assert(
    !Object.prototype.hasOwnProperty.call(probeKeep.plugins.entries.acpx.config ?? {}, 'probeAgent'),
    '显式 probeAgent=codex 不被覆盖（patch 不携带 probeAgent 键）'
  )

  // 5) createCommandExists 支持 extraDirs（不在 PATH 的安装目录也能检测到）
  const tmpExtra = mkdtempSync(join(tmpdir(), 'umi-acp-extra-dir-'))
  try {
    writeFileSync(join(tmpExtra, process.platform === 'win32' ? 'traecli.exe' : 'traecli'), 'fake')
    if (process.platform !== 'win32') chmodSync(join(tmpExtra, 'traecli'), 0o755)
    const checkFn = createCommandExists({ pathEnv: '', extraDirs: [tmpExtra] })
    assertEq(checkFn('traecli'), true, 'extraDirs 内 traecli 被检测到（即使不在 PATH）')
    assertEq(checkFn('missing-cli-xyz'), false, '不存在的命令仍为 false')
  } finally {
    rmSync(tmpExtra, { recursive: true, force: true })
  }
  // 6) F8：builtin Agent 配了自定义覆盖命令（如 Umi launcher）时如实展示 custom 命令，未覆盖的仍显示 builtin
  const stOverride = readAcpStatus(
    {
      plugins: {
        entries: {
          acpx: { config: { agents: { codex: { command: 'C:/n/node.exe', args: ['C:/l/codex-launcher.mjs'] } } } }
        }
      }
    },
    () => true
  )
  const codexOverrideView = stOverride.agents.find((a) => a.id === 'codex')
  assert(
    codexOverrideView &&
      codexOverrideView.mode === 'custom' &&
      codexOverrideView.command === 'C:/n/node.exe' &&
      codexOverrideView.configured === true,
    'codex 配了自定义 launcher 后适配器栏如实展示自定义命令'
  )
  const baseSt = readAcpStatus({ plugins: { entries: {} } }, () => true)
  for (const other of stOverride.agents.filter((a) => a.id !== 'codex')) {
    assertDeepEq(other, baseSt.agents.find((b) => b.id === other.id), `codex 自定义覆盖不影响其它 Agent ${other.id} 的展示`)
  }
  return '0C 目录与 patch 纯函数 ✓'
})

await r.check('H6', '0C 网关 ACP home env：6 个目录同源钉住真实 home、Qoder CN/国际版冲突 fail-closed、Claude 守卫门禁与 buildOpenClawEnv 集成', () => {
  const { resolveAcpHarnessHomeEnv, inspectQoderHomeConflict, buildOpenClawEnv: buildEnv, defaultAcpExtraSearchDirs } = mods.openClawPaths
  const dataDir = mkdtempSync(join(tmpdir(), 'umi-acp-home-data-'))
  const userHome = resolve(tmpdir(), 'umi-real-user-home')

  // 1) 默认全落到用户真实 homeDir（不跟随被隔离的便携 HOME）
  const defaults = resolveAcpHarnessHomeEnv({ dataDir, homeDir: userHome, env: {} })
  assertEq(defaults.DSH_HOME, join(userHome, '.dsh'), 'DSH_HOME 默认真实 ~/.dsh')
  assertEq(defaults.CODEX_HOME, join(userHome, '.codex'), 'CODEX_HOME 默认真实 ~/.codex（供 OpenClaw prepareIsolatedCodexHome 读源 config.toml）')
  assertEq(defaults.CLAUDE_CONFIG_DIR, join(userHome, '.claude'), 'CLAUDE_CONFIG_DIR 默认真实 ~/.claude')
  assertEq(defaults.QODER_CONFIG_DIR, join(userHome, '.qoder'), 'QODER_CONFIG_DIR 默认 ~/.qoder')
  assertEq(defaults.QODERCN_CONFIG_DIR, join(userHome, '.qoder-cn'), 'QODERCN_CONFIG_DIR 默认 ~/.qoder-cn（国内版独立目录）')
  assertEq(defaults.TRAE_HOME, join(userHome, '.trae'), 'TRAE_HOME 默认 ~/.trae')
  assertEq(inspectQoderHomeConflict(defaults, userHome), null, '默认目录无 Qoder 冲突')

  // 2) 自定义值：~ 展开为 homeDir、相对路径以 dataDir 解析、绝对路径规范化
  const custom = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir: userHome,
    env: {
      CLAUDE_CONFIG_DIR: '~/.claude-work',
      CODEX_HOME: 'custom/codex-home',
      QODERCN_CONFIG_DIR: resolve(tmpdir(), 'qoder-cn-custom'),
      TRAE_HOME: '~\\trae-custom'
    }
  })
  assertEq(custom.CLAUDE_CONFIG_DIR, join(userHome, '.claude-work'), '~ 展开用真实 homeDir')
  assertEq(custom.CODEX_HOME, resolve(dataDir, 'custom/codex-home'), '相对路径以 dataDir 为基准')
  assertEq(custom.QODERCN_CONFIG_DIR, resolve(tmpdir(), 'qoder-cn-custom'), '显式绝对路径保留规范化')
  assertEq(custom.TRAE_HOME, join(userHome, 'trae-custom'), 'Windows 反斜杠 ~\\ 展开')

  // 3) 安全红线：Qoder CN 指向国际版目录/默认目录，或两变量指向同一目录 → 回退各自安全默认并给出告警
  // 原 crossCn 输入同时令 qCn === 默认 .qoder 与两目录同根；保留基础断言，并由 crossCnIsolated 精确隔离单分支
  const crossCn = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir: userHome,
    env: { QODERCN_CONFIG_DIR: join(userHome, '.qoder') }
  })
  assertEq(crossCn.QODERCN_CONFIG_DIR, join(userHome, '.qoder-cn'), '冲突时 QODERCN_CONFIG_DIR 强制回退 .qoder-cn')
  assert(crossCn.QODERCN_CONFIG_DIR !== crossCn.QODER_CONFIG_DIR, '冲突回退后两目录不同')
  const crossRaw = resolveAcpHarnessHomeEnv({ dataDir, homeDir: userHome, env: { QODERCN_CONFIG_DIR: join(userHome, '.qoder') } })
  assert(inspectQoderHomeConflict({ ...crossRaw, QODERCN_CONFIG_DIR: join(userHome, '.qoder') }, userHome), 'inspectQoderHomeConflict 对错误交叉能识别')
  const sameDirEnv = { ...defaults, QODERCN_CONFIG_DIR: defaults.QODER_CONFIG_DIR }
  assert(inspectQoderHomeConflict(sameDirEnv, userHome), '两目录指向同一根时冲突检测非空')

  // 3b) 反向交叉与单分支隔离：QODER_CONFIG_DIR 指向国内版 ~/.qoder-cn（配合第三路径避开「两目录相等」分支单独测 cnDefault 分支）；
  //     两变量同指一个自定义第三目录 → 一并回退各自默认
  const crossGlobal = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir: userHome,
    env: { QODER_CONFIG_DIR: join(userHome, '.qoder-cn'), QODERCN_CONFIG_DIR: resolve(tmpdir(), 'qoder-cn-third-custom') }
  })
  assertEq(crossGlobal.QODER_CONFIG_DIR, join(userHome, '.qoder'), '国际版误指 .qoder-cn 时 QODER_CONFIG_DIR 回退 .qoder')
  assertEq(crossGlobal.QODERCN_CONFIG_DIR, join(userHome, '.qoder-cn'), '国际版误指 .qoder-cn 时国内版一并回退默认 .qoder-cn')
  const crossCnIsolated = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir: userHome,
    env: { QODER_CONFIG_DIR: resolve(tmpdir(), 'qoder-global-third-custom'), QODERCN_CONFIG_DIR: join(userHome, '.qoder') }
  })
  assertEq(crossCnIsolated.QODERCN_CONFIG_DIR, join(userHome, '.qoder-cn'), '国内版误指 .qoder 且国际版为第三目录时单独触发 CN 回退')
  assertEq(crossCnIsolated.QODER_CONFIG_DIR, join(userHome, '.qoder'), '国内版误指 .qoder 触发回退时国际版一并回默认 .qoder')
  const thirdDir = resolve(tmpdir(), 'qoder-shared-third-dir')
  const crossSameThird = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir: userHome,
    env: { QODER_CONFIG_DIR: thirdDir, QODERCN_CONFIG_DIR: thirdDir }
  })
  assertEq(crossSameThird.QODER_CONFIG_DIR, join(userHome, '.qoder'), '两版同指第三目录时国际版回退默认')
  assertEq(crossSameThird.QODERCN_CONFIG_DIR, join(userHome, '.qoder-cn'), '两版同指第三目录时国内版回退默认')

  // 3c) 符号链接/junction 别名串根（指向真实 .qoder 目录的链接路径）也经 realpath 识别并回退
  const linkSandbox = mkdtempSync(join(tmpdir(), 'umi-qoder-link-'))
  try {
    const linkHome = join(linkSandbox, 'home')
    mkdirSync(join(linkHome, '.qoder'), { recursive: true })
    const linkToGlobal = join(linkSandbox, 'cn-alias')
    symlinkSync(join(linkHome, '.qoder'), linkToGlobal, process.platform === 'win32' ? 'junction' : 'dir')
    const viaLink = resolveAcpHarnessHomeEnv({
      dataDir: linkSandbox,
      homeDir: linkHome,
      env: { QODERCN_CONFIG_DIR: linkToGlobal }
    })
    assertEq(viaLink.QODERCN_CONFIG_DIR, join(linkHome, '.qoder-cn'), 'junction 别名指向真实国际版目录也回退到 .qoder-cn')
    assert(inspectQoderHomeConflict({ ...viaLink, QODERCN_CONFIG_DIR: linkToGlobal }, linkHome) !== null, 'inspectQoderHomeConflict 对 junction 别名也返回告警')
  } finally {
    rmSync(linkSandbox, { recursive: true, force: true })
  }

  // 4) buildOpenClawEnv 集成：HOME/USERPROFILE 仍隔离在 dataDir/config，6 个 harness home 独立钉住，
  //    ACPX_CLAUDE_INCLUDE_USER_SETTINGS 只在 agents.claude 指向 Umi 守卫 launcher 时开启
  const prev = {}
  for (const k of ['DSH_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR', 'TRAE_HOME', 'ACPX_CLAUDE_INCLUDE_USER_SETTINGS']) {
    prev[k] = process.env[k]
    delete process.env[k]
  }
  try {
    process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = '1'
    const env = buildEnv(dataDir, 'C:/node/node.exe')
    assertEq(env.HOME, join(dataDir, 'config').replace(/\\/g, '/'), '网关 HOME 仍是便携隔离目录')
    for (const k of ['DSH_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR', 'TRAE_HOME']) {
      assert(typeof env[k] === 'string' && env[k].length > 0, `buildOpenClawEnv 注入 ${k}`)
      assert(!env[k].startsWith(join(dataDir, 'config')), `${k} 不落在被隔离的便携 HOME 里`)
    }
    assertEq(env.DSH_HOME, join(homedir(), '.dsh'), 'DSH_HOME 与 H4 同源不变')
    assertEq(env.CODEX_HOME, join(homedir(), '.codex'), 'CODEX_HOME 默认用户真实 .codex')
    assertEq(env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS, undefined, '未配置 Claude 守卫 launcher 时剥离 ambient ACPX_CLAUDE_INCLUDE_USER_SETTINGS')
    assert(String(env.PATH).startsWith(dirname('C:/node/node.exe')), 'PATH 首位仍为便携 Node bin（不影响 N10）')
    // extra 显式覆盖仍最高优先级
    const overridden = buildEnv(dataDir, 'C:/node/node.exe', { CODEX_HOME: resolve(tmpdir(), 'override-codex') })
    assertEq(overridden.CODEX_HOME, resolve(tmpdir(), 'override-codex'), 'extra 覆盖优先级保持')
    assertEq(
      buildEnv(dataDir, 'C:/node/node.exe', { ACPX_CLAUDE_INCLUDE_USER_SETTINGS: '1' })
        .ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
      undefined,
      'extra 显式传入也不能绕过 Claude 守卫门禁'
    )
    const guardDataDir = mkdtempSync(join(tmpdir(), 'umi-claude-guard-'))
    try {
      const guardConfigDir = join(guardDataDir, 'config', '.openclaw')
      const guardLauncherDir = join(guardDataDir, 'config', 'acp-harnesses')
      mkdirSync(guardConfigDir, { recursive: true })
      mkdirSync(guardLauncherDir, { recursive: true })
      const guardNodePath = 'C:/node/node.exe'
      const guardLauncherPath = join(guardLauncherDir, 'claude-agent-acp-umi-launcher.mjs')
      const guardConfigPath = join(guardConfigDir, 'openclaw.json')
      const guardConfig = (command, args) =>
        JSON.stringify({
          plugins: {
            entries: {
              acpx: { config: { agents: { claude: { command, args } } } }
            }
          }
        })
      writeFileSync(guardConfigPath, guardConfig(guardNodePath, [guardLauncherPath]))
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        undefined,
        '配置指向 Umi launcher 但文件缺失时不开用户 settings 门禁'
      )
      writeFileSync(guardLauncherPath, '// umi-claude-launcher-v2\n// 非守卫脚本\n')
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        undefined,
        'launcher 缺少守卫标记时不开用户 settings 门禁'
      )
      writeFileSync(
        guardLauncherPath,
        "// not-umi\n// session/set_mode\n// modeId: 'default'\n"
      )
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        undefined,
        'launcher 缺 Umi 首行标记时不开用户 settings 门禁'
      )
      writeFileSync(
        guardLauncherPath,
        "// umi-claude-launcher-v2\n// session/set_mode\n// modeId: 'default'\n"
      )
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        '1',
        '配置与文件都确认为 Umi Claude 守卫 launcher 后开启用户 settings（覆盖 ambient 1）'
      )
      writeFileSync(guardConfigPath, guardConfig('C:/other/node.exe', [guardLauncherPath]))
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        undefined,
        'agents.claude.command 不是 Umi nodePath 时不开用户 settings 门禁'
      )
      writeFileSync(guardConfigPath, guardConfig(guardNodePath, [guardLauncherPath, '--extra']))
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        undefined,
        'agents.claude.args 不是恰好 Umi launcher 时不开用户 settings 门禁'
      )
      writeFileSync(
        guardConfigPath,
        '\ufeff' + guardConfig(guardNodePath, [guardLauncherPath])
      )
      assertEq(
        buildEnv(guardDataDir, guardNodePath).ACPX_CLAUDE_INCLUDE_USER_SETTINGS,
        '1',
        'openclaw.json 带 UTF-8 BOM 时门禁仍生效'
      )
    } finally {
      rmSync(guardDataDir, { recursive: true, force: true })
    }
  } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }

  // 5) defaultAcpExtraSearchDirs 只从显式 env 派生常见安装目录
  const extraDirs = defaultAcpExtraSearchDirs({ APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local' })
  assert(extraDirs.some((d) => d.endsWith('npm')), 'extraDirs 含 APPDATA/npm')
  assert(extraDirs.some((d) => d.includes('TraeCLI')), 'extraDirs 含 TraeCLI bin 目录')
  rmSync(dataDir, { recursive: true, force: true })
  return 'ACP 网关 home env ✓'
})

// ── 批次 1：Claude / Codex harness 接通断言（H7–H10）──
/** 测试用 RFC 7396 patch 合并（对象递归，null 删键），让 patch mock 忠实反映真实网关配置读写 */
function applyTestJsonPatch(base, patch) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObj(patch)) return patch
  const out = isObj(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]
    else out[k] = applyTestJsonPatch(out[k], v)
  }
  return out
}

await r.check('H7', 'ACP 探针扩展：子进程 env 注入、最小 session/prompt 收集回复、权限请求一律 cancelled 且在途同号 id 不误配', async () => {
  const { probeAcpHarness } = mods.acpProbe
  const tmp = mkdtempSync(join(tmpdir(), 'umi-h7-probe-'))
  const nodeBin = resolveNodePath()
  const markerPath = join(tmp, 'marker.txt')
  const scriptPath = join(tmp, 'fake-h7.mjs')
  const script = [
    "import fs from 'node:fs'",
    "const marker = process.env.H7_MARKER_FILE || ''",
    "let buf = ''",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')",
    "const keyOf = (id) => typeof id + ':' + String(id)",
    "let permIdsToExpect = []",
    "const permReplies = []",
    "let promptInfo = null",
    "function tryFinishPrompt() {",
    "  if (!promptInfo || promptInfo.finished) return",
    "  const allArrived = permIdsToExpect.every((id) => permReplies.some((r) => keyOf(r.id) === keyOf(id)))",
    "  if (!allArrived) return",
    "  promptInfo.finished = true",
    "  if (marker) fs.appendFileSync(marker, 'PERM_REPLIES:' + JSON.stringify(permReplies) + '\\n')",
    "  // 故意混入一条其它会话的 chunk：探针必须忽略，不能混进当前 prompt 回复",
    "  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG_SESSION_NOISE' } } } })",
    "  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-h7', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '阿' } } } })",
    "  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-h7', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '里OK' } } } })",
    "  send({ jsonrpc: '2.0', id: promptInfo.id, result: { stopReason: 'end_turn' } })",
    "}",
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk",
    "  let i = buf.indexOf('\\n')",
    "  while (i >= 0) {",
    "    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); i = buf.indexOf('\\n')",
    "    if (!line) continue",
    "    const msg = JSON.parse(line)",
    "    if (msg.method) {",
    "      if (msg.method === 'initialize') {",
    "        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-h7', version: '1' }, authMethods: [] } })",
    "      } else if (msg.method === 'session/new') {",
    "        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-h7', configOptions: [] } })",
    "      } else if (msg.method === 'session/prompt') {",
    "        if (process.env.H7_SENTINEL !== 'injected-ok') {",
    "          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'missing env sentinel' } })",
    "          continue",
    "        }",
    "        if (process.env.CLAUDE_CONFIG_DIR !== 'C:/fake-claude-dir') {",
    "          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'claude config dir mismatch' } })",
    "          continue",
    "        }",
    "        promptInfo = { id: msg.id, finished: false }",
    "        if (marker) fs.appendFileSync(marker, 'PROMPT_REQ_ID:' + JSON.stringify(msg.id) + ' PROMPT_TEXT:' + JSON.stringify(msg.params.prompt) + '\\n')",
    "        if (process.env.H7_COLLISION === '1') {",
    "          // 在 prompt 仍在途（pending 中存在该数字 id）时，发来 id 恰好等于 prompt id 的权限请求，外加 id=0 与字符串 id",
    "          permIdsToExpect = [msg.id, 0, 'srv-perm-str-1']",
    "          for (const pid of permIdsToExpect) {",
    "            send({ jsonrpc: '2.0', id: pid, method: 'session/request_permission', params: { sessionId: 's-h7', toolCall: { toolCallId: 'tc-' + String(pid), title: 'write' }, options: [{ optionId: 'allow', kind: 'allow_once' }] } })",
    "          }",
    "          setTimeout(() => {",
    "            if (promptInfo && !promptInfo.finished) {",
    "              promptInfo.finished = true",
    "              if (marker) fs.appendFileSync(marker, 'PERM_TIMEOUT_PARTIAL:' + permReplies.length + '\\n')",
    "              send({ jsonrpc: '2.0', id: promptInfo.id, error: { code: -32009, message: 'permission replies incomplete: ' + permReplies.length } })",
    "            }",
    "          }, 4000).unref()",
    "        } else {",
    "          permIdsToExpect = []",
    "          tryFinishPrompt()",
    "        }",
    "      } else if (msg.method === 'session/close') {",
    "        send({ jsonrpc: '2.0', id: msg.id, result: {} })",
    "      }",
    "    } else {",
    "      if (permIdsToExpect.some((id) => keyOf(id) === keyOf(msg.id)) && typeof msg.id !== 'undefined') {",
    "        permReplies.push({ id: msg.id, outcome: msg.result && msg.result.outcome ? msg.result.outcome.outcome : 'MISSING' })",
    "        tryFinishPrompt()",
    "      }",
    "    }",
    "  }",
    "})",
    "process.stdin.on('end', () => process.exit(0))"
  ].join('\n')
  writeFileSync(scriptPath, script, 'utf8')
  try {
    // 1) 向后兼容：不传第 5 参数时不带 promptReply 字段，原返回形状不变
    const legacy = await probeAcpHarness(nodeBin, [scriptPath], tmp, 15000)
    assertEq(legacy.agentInfo?.name, 'fake-h7', '兼容模式正常握手')
    assert(!('promptReply' in legacy), '不传 prompt 参数时不新增 promptReply 字段（原调用方 deepEq 不受影响）')

    // 2) env 覆盖 + prompt 收集多段 agent_message_chunk（过滤非当前会话干扰 chunk）
    const full = await probeAcpHarness(nodeBin, [scriptPath], tmp, 15000, {
      env: { H7_SENTINEL: 'injected-ok', CLAUDE_CONFIG_DIR: 'C:/fake-claude-dir', H7_MARKER_FILE: markerPath },
      prompt: { text: '只回复测试，不调用工具' }
    })
    assert(full.promptReply, 'prompt 模式返回 promptReply')
    assertEq(full.promptReply.stopReason, 'end_turn', 'stopReason 为 end_turn')
    assertEq(full.promptReply.text, '阿' + '里OK', '多段 chunk 正确拼接且不含其它 sessionId 的干扰文本')
    const marker1 = readFileSync(markerPath, 'utf8')
    assert(marker1.includes('PROMPT_TEXT:') && marker1.includes('只回复测试，不调用工具'), '子进程实际收到 prompt 文本')

    // 3) 未传 env 覆盖时子进程检测不到变量并返回错误 → 探针透传错误不吞
    let missingEnvErr = ''
    try {
      await probeAcpHarness(nodeBin, [scriptPath], tmp, 15000, {
        prompt: { text: 'hi' }
      })
    } catch (e) {
      missingEnvErr = String(e?.message ?? e)
    }
    assert(missingEnvErr.includes('missing env sentinel'), 'extra.env 未传时子进程报缺变量且错误透传（证明 env 确实注入子进程）')

    // 4) F6 真在途碰撞：prompt 尚未回复（id 在 pending 中）时发来同数值 id 权限请求 + id=0 + 字符串 id，探针全部回 cancelled 且 prompt 完整收齐
    const before = existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : ''
    const withPerm = await probeAcpHarness(nodeBin, [scriptPath], tmp, 15000, {
      env: {
        H7_SENTINEL: 'injected-ok',
        CLAUDE_CONFIG_DIR: 'C:/fake-claude-dir',
        H7_COLLISION: '1',
        H7_MARKER_FILE: markerPath
      },
      prompt: { text: '请忽略权限直接回复文字' }
    })
    assertEq(withPerm.promptReply?.stopReason, 'end_turn', '在途同号权限请求不得被误当 prompt 响应提前 resolve')
    assertEq(withPerm.promptReply?.text, '阿' + '里OK', '权限回包期间后到的文本 chunk 完整拼接')
    const delta = readFileSync(markerPath, 'utf8').slice(before.length)
    const reqLine = (delta.split('\n').find((l) => l.startsWith('PROMPT_REQ_ID:')) ?? '').split(' PROMPT_TEXT:')[0]
    const promptReqId = JSON.parse(reqLine.slice('PROMPT_REQ_ID:'.length))
    assert(typeof promptReqId === 'number' && promptReqId > 1, '碰撞请求确实使用了在途 prompt 的真实数值 id')
    const repliesLine = delta.split('\n').find((l) => l.startsWith('PERM_REPLIES:'))
    assert(repliesLine, '3 个权限请求在 prompt 结束前全部收到探针回包')
    const replies = JSON.parse(repliesLine.slice('PERM_REPLIES:'.length))
    assertEq(replies.length, 3, '3 个权限请求各恰好 1 次回包（无重复回包）')
    assert(replies.every((x) => x.outcome === 'cancelled'), '所有权限请求全部 outcome=cancelled，绝不自动批准')
    for (const expectedId of [promptReqId, 0, 'srv-perm-str-1']) {
      const hits = replies.filter((r) => r.id === expectedId && typeof r.id === typeof expectedId)
      assertEq(hits.length, 1, `id=${String(expectedId)}（${typeof expectedId}）原样回显且仅回一次`)
    }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows 句柄延迟释放 */ }
  }
  return '探针 env/prompt/在途碰撞权限安全 ✓'
})

await r.check('H8', 'Codex TOML 保守解析与隔离 config 计划：不硬编码模型、密钥绝不进文件、剥离桌面 notify/MCP', async () => {
  const mod = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/codexConfig.ts', 'agents-codex-config.mjs')).href
  )
  const { parseCodexTomlSettings, buildCodexIsolatedPlan } = mod
  const sampleToml = [
    '# 顶部注释 model = "wrong-comment"',
    'model = "ark-test-model" # 行尾注释',
    'model_provider = "arkcli-coding-plan"',
    'model_reasoning_effort = "high"',
    'model_catalog_json = "C:/Users/u/.codex/ark-model-catalog.json"',
    'notify = ["C:\\\\Tools\\\\computer-use.exe", "turn-ended"]',
    '',
    '[mcp_servers.node_repl]',
    '  command = "C:\\\\node_repl.exe"',
    '  args = [',
    '    "nested_key = should-not-leak",',
    '  ]',
    '',
    '[model_providers]',
    '  [model_providers.arkcli-coding-plan]',
    '    base_url = "https://ark.example.com/api/coding/v3#frag" # 引号内 # 不当注释',
    '    wire_api = "responses"',
    '    experimental_bearer_token = "bearer-token-secret-value-999"',
    '    name = "Ark Coding Plan"',
    '  [model_providers."custom.with.dots"]',
    '    base_url = "https://custom.example.com/v1"',
    "    env_key = 'MY_CUSTOM_KEY'",
    "    wire_api = 'responses'",
    '',
    "[projects.'d:\\work2026\\test']",
    'trust_level = "trusted"'
  ].join('\n')

  const parsed = parseCodexTomlSettings(sampleToml)
  assertEq(parsed.model, 'ark-test-model', '解析顶层 model（忽略注释）')
  assertEq(parsed.modelProvider, 'arkcli-coding-plan', '解析 model_provider')
  assertEq(parsed.modelReasoningEffort, 'high', '解析 reasoning effort')
  assertEq(parsed.modelCatalogJson, 'C:/Users/u/.codex/ark-model-catalog.json', '解析 catalog 路径')
  assertEq(parsed.providers['arkcli-coding-plan'].baseUrl, 'https://ark.example.com/api/coding/v3#frag', '引号内 # 保留且行尾注释剥离')
  assertEq(parsed.providers['custom.with.dots'].envKey, 'MY_CUSTOM_KEY', '带点的引号 provider 键与单引号字符串解析正确')
  assert(!('nested_key' in (parsed.providers['arkcli-coding-plan'] ?? {})), '多行数组内部不误解析为字段')

  const plan = buildCodexIsolatedPlan({
    tomlText: sampleToml,
    sourceConfigDir: 'C:/Users/u/.codex',
    workspaceDir: 'D:/work/ws',
    envValue: () => undefined,
    fileExists: (p) => p.endsWith('ark-model-catalog.json')
  })
  assert(plan.ok, 'Ark bearer 配置生成计划成功：' + (!plan.ok ? plan.reason : ''))
  assertEq(plan.providerId, 'arkcli-coding-plan', '采用用户当前 provider 不硬编码')
  assertEq(plan.model, 'ark-test-model', '采用用户当前 model')
  assert(plan.tokenValue === 'bearer-token-secret-value-999', 'token 在内存计划中供 env 注入')
  assert(plan.envKeyName && plan.envKeyName !== 'experimental_bearer_token', '生成 env_key 变量名')
  const t = plan.configToml
  assert(t.includes('model = "ark-test-model"') && t.includes('model_provider = "arkcli-coding-plan"'), 'config 写用户 model/provider')
  assert(t.includes('model_catalog_json') && t.includes('trust_level = "trusted"'), 'catalog 与 workspace 信任写入')
  assert(t.includes('requires_openai_auth = false'), '自定义 provider 关闭 ChatGPT auth 要求')
  assert(!t.includes('bearer-token-secret-value-999'), '红线：明文 token 绝不写入 config.toml')
  assert(!t.includes('experimental_bearer_token'), 'config.toml 不写 experimental_bearer_token 字段')
  assert(!t.includes('notify') && !t.includes('mcp_servers') && !t.includes('nested_key'), 'config.toml 剥离桌面 notify 与 MCP 配置')

  // 切到 custom.with.dots provider 测引号表名与 env_key
  const dotToml = sampleToml.replace('model_provider = "arkcli-coding-plan"', 'model_provider = "custom.with.dots"')
  const dotPlan = buildCodexIsolatedPlan({
    tomlText: dotToml,
    sourceConfigDir: 'C:/Users/u/.codex',
    workspaceDir: 'D:/work/ws',
    envValue: (name) => (name === 'MY_CUSTOM_KEY' ? 'env-key-secret-777' : undefined),
    fileExists: () => false
  })
  assert(dotPlan.ok, 'env_key provider 计划成功')
  assertEq(dotPlan.envKeyName, 'MY_CUSTOM_KEY', 'env_key 模式使用原变量名')
  assert(dotPlan.configToml.includes('"custom.with.dots"'), '带点的 provider 键写成带引号 TOML 段')
  assert(dotPlan.configToml.includes('env_key = "MY_CUSTOM_KEY"'), '写入 env_key 名称')
  assert(!dotPlan.configToml.includes('env-key-secret-777'), 'env_key 模式密钥值也不落盘')
  assert(!dotPlan.configToml.includes('model_catalog_json'), 'catalog 文件不存在时省略 model_catalog_json')

  // F3：provider 段内多行字符串 """...""" 里出现假的 experimental_bearer_token 行与 [model_providers.fake] 表头都不能污染真实解析
  const mlTomlClean = [
    'model_provider = "p"',
    '[model_providers.p]',
    'base_url = "https://p.example.com/v1"',
    'notes = """',
    'experimental_bearer_token = "FAKE_TOKEN_BBB_2"',
    '[model_providers.fake]',
    '"""',
    'args_like = [',
    '  "a=b[unclosed"',
    ']',
    'experimental_bearer_token = "REAL_TOKEN_AAA_1"'
  ].join('\n')
  const mlPlan = buildCodexIsolatedPlan({
    tomlText: mlTomlClean,
    sourceConfigDir: 'C:/Users/u/.codex',
    workspaceDir: 'D:/work/ws',
    envValue: () => undefined,
    fileExists: () => false
  })
  assert(mlPlan.ok && mlPlan.tokenValue === 'REAL_TOKEN_AAA_1', '多行字符串内的假 token 行被跳过，读取真实 token')
  assertEq(mlPlan.providerId, 'p', '多行字符串内的假表头不改变 model_provider 与后续真实配置解析')
  // P3-3：宿主环境同名 MODEL_PROVIDER 变量不隐式覆盖 config.toml 的 model_provider（防环境串值误指其它 provider）
  const ambientProvPlan = buildCodexIsolatedPlan({
    tomlText: 'model = "m"\nmodel_provider = "p"\n[model_providers.p]\nbase_url = "https://p.example.com/v1"\nenv_key = "K"\n',
    sourceConfigDir: 'C:/Users/u/.codex',
    workspaceDir: 'D:/work/ws',
    envValue: (name) => (name === 'MODEL_PROVIDER' ? 'ambient-unrelated-provider' : name === 'K' ? 'k-secret-val' : undefined),
    fileExists: () => false
  })
  assert(ambientProvPlan.ok && ambientProvPlan.providerId === 'p', 'providerId 以 config.toml model_provider 为准不受宿主 MODEL_PROVIDER 干扰')

  // env_key 未设置时失败且 reason 不含任何密钥
  const noEnvPlan = buildCodexIsolatedPlan({
    tomlText: dotToml,
    sourceConfigDir: 'C:/Users/u/.codex',
    workspaceDir: 'D:/work/ws',
    envValue: () => undefined,
    fileExists: () => false
  })
  assert(!noEnvPlan.ok && noEnvPlan.authMissing === true, 'env_key 未设置时判认证缺失')

  // 安全防线：缺 base_url / 缺 model_provider / 缺 provider 表一律失败，绝不默认回 OpenAI 官方端点
  for (const badToml of [
    'model = "m"\nmodel_provider = "p"\n[model_providers.p]\nenv_key = "K"',
    'model = "m"\n',
    'model = "m"\nmodel_provider = "missing"\n[model_providers.other]\nbase_url = "https://x.example.com"'
  ]) {
    const bad = buildCodexIsolatedPlan({
      tomlText: badToml,
      sourceConfigDir: 'C:/Users/u/.codex',
      workspaceDir: 'D:/work/ws',
      envValue: () => 'some-key',
      fileExists: () => false
    })
    assert(!bad.ok, '异常配置必须 fail-closed：' + JSON.stringify(badToml))
  }
  return 'Codex TOML 与隔离配置计划 ✓'
})

await r.check('H9', 'Claude harness 适配器：文件快检不花 token、最小真跑 end_turn 才就绪、配置变更失效、失败不回退假就绪', async () => {
  const mod = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/claude.ts', 'agents-harness-claude.mjs')).href
  )
  const { createClaudeAcpHarnessAdapter } = mod
  assertEq(typeof createClaudeAcpHarnessAdapter, 'function', '导出 createClaudeAcpHarnessAdapter')

  const dataDir = 'C:/umi-b1-claude-test'
  const homeDir = 'C:/Users/tester'
  const claudeDir = join(homeDir, '.claude')
  const settingsPath = join(claudeDir, 'settings.json')
  const credentialsPath = join(claudeDir, '.credentials.json')
  const adapterEntry = '/fake/acpx/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'
  const nodePath = 'C:/fake-node/node.exe'
  const target = { id: 'claude', command: 'claude', args: [], detected: true, workspace: 'C:/ws' }
  const claudeLauncherPath = join(dataDir, 'config', 'acp-harnesses', 'claude-agent-acp-umi-launcher.mjs')
  const claudeLauncherSpec = { command: nodePath, args: [claudeLauncherPath] }

  const makeEnv = () => {
    const files = new Map([
      [settingsPath, JSON.stringify({
        model: 'top-model',
        env: {
          ANTHROPIC_BASE_URL: 'https://ark.example.com/api/coding',
          ANTHROPIC_MODEL: 'env-model-1',
          ANTHROPIC_AUTH_TOKEN: 'ark-secret-token-abcdef123456'
        }
      })]
    ])
    const writeCalls = []
    const probeCalls = []
    const patches = []
    const ensureDirs = []
    let probeBehavior = async () => ({
      agentInfo: { name: 'claude' },
      authMethods: [],
      current: null,
      models: [],
      promptReply: { stopReason: 'end_turn', text: '正常' }
    })
    let readErrorSettings = false
    let clock = 1700000000000
    let currentCfg = {}
    let failNextPatch = false
    let failPatchCalls = new Set()
    const makeClient = () => createClaudeAcpHarnessAdapter({
      cwd: () => dataDir,
      homeDir: () => homeDir,
      env: (name) => (name === 'ANTHROPIC_AUTH_TOKEN' || name === 'ANTHROPIC_API_KEY' ? undefined : undefined),
      nodePath,
      adapterEntry,
      now: () => clock,
      commandExists: () => true,
      ensureSandboxDir: (d) => { ensureDirs.push(d) },
      readText: (p) => {
        if (readErrorSettings && p === settingsPath) throw new Error('EACCES read denied')
        return files.has(p) ? files.get(p) : null
      },
      writeText: (p, content) => {
        writeCalls.push([p, content])
        files.set(p, content)
      },
      removeText: (p) => files.delete(p),
      patchOpenClawConfig: async (patch) => {
        const nextIdx = patches.length + 1
        patches.push(patch)
        if (failNextPatch || failPatchCalls.has(nextIdx)) {
          failNextPatch = false
          throw new Error('simulated patch write failure')
        }
        currentCfg = applyTestJsonPatch(currentCfg, patch)
      },
      readOpenClawConfig: () => currentCfg,
      probe: async (...args) => {
        probeCalls.push(args)
        return probeBehavior(...args)
      }
    })
    const client = makeClient()
    return {
      files, writeCalls, probeCalls, patches, ensureDirs, client,
      newClient: makeClient,
      setFailNextPatch: (v) => { failNextPatch = v },
      setFailPatchCalls: (s) => { failPatchCalls = s },
      setProbe: (fn) => { probeBehavior = fn },
      setReadError: (v) => { readErrorSettings = v },
      setClock: (v) => { clock = v },
      setCurrentCfg: (c) => { currentCfg = c }
    }
  }

  // 1) detect 纯文件快检：绝不 spawn 探针；即便 token 在也不报 ready（未做真实对话验证）；零密钥泄露
  const h1 = makeEnv()
  const st1 = await h1.client.detect(target)
  assert(st1, 'claude detect 返回状态')
  assertEq(h1.probeCalls.length, 0, 'detect 不调用探针进程（避免每次刷页花 token/卡十几秒）')
  assertEq(st1.installed, true, '适配器入口存在判 installed')
  assertEq(st1.model, 'env-model-1', '优先显示 env.ANTHROPIC_MODEL（原生优先级）')
  assert(st1.provider && st1.provider.includes('ark.example.com'), '显示用户配置的 base_url host 不写死 provider')
  assertEq(st1.apiKeyConfigured, true, '检测到 settings 里的 token（只返布尔）')
  assertEq(st1.ready, false, '仅有 token 未做真跑验证时 ready=false')
  assertEq(st1.requiresGatewayRestart, true, '标记初始化后需网关重启加载 env')
  assert(!JSON.stringify(st1).includes('ark-secret-token-abcdef123456'), '返回状态绝不包含密钥值')

  // 2) 初始化成功：真跑 prompt（end_turn）后写非密钥验证记录，第二次 detect 命中记录秒回且不再跑探针
  h1.setCurrentCfg({ acp: { allowedAgents: ['claude', 'codex'] } })
  const init1 = await h1.client.initialize(target)
  assert(init1 && init1.ok, 'Claude 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, '真跑 end_turn 后 ready=true')
  assertEq(init1.status.authState, 'ready', 'token 凭据存在 authState=ready')
  assertEq(h1.probeCalls.length, 1, '初始化真实调用 1 次探针验证')
  const callArgs = h1.probeCalls[0]
  assertEq(callArgs[0], nodePath, '用便携 node 启动适配器入口')
  assertDeepEq(callArgs[1], [claudeLauncherPath], '探针走与 Gateway 一致的权限模式守卫 launcher 入口')
  assert(callArgs[4] && callArgs[4].prompt && callArgs[4].prompt.text, '探针收到最小 prompt 验证要求')
  assertEq(callArgs[4]?.env?.CLAUDE_CONFIG_DIR, claudeDir, '探针 env 钉住真实 CLAUDE_CONFIG_DIR')
  const claudeProbeDir = join(dataDir, 'cache', 'acp-probe-workspace')
  assertEq(callArgs[2], claudeProbeDir, 'Claude 探针使用专用工作目录不污染用户工作区')
  assert(h1.ensureDirs.includes(claudeProbeDir), 'Claude 探针目录经 ensureSandboxDir 确保沙箱可写')
  const patchText = JSON.stringify(h1.patches)
  assert(!patchText.includes('permissionMode'), '配置 patch 绝不碰 permissionMode')
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.claude,
    claudeLauncherSpec,
    '网关 agents.claude 配置指向权限守卫 launcher（否则网关实际会话不经过守卫）'
  )
  const claudeLauncherOnDisk = h1.files.get(claudeLauncherPath)
  assert(claudeLauncherOnDisk && claudeLauncherOnDisk.includes('session/set_mode'), '生成 Claude 守卫 launcher 含 session/set_mode 锁定')
  assert(!claudeLauncherOnDisk.includes('ark-secret-token-abcdef123456'), 'Claude launcher 零明文 token')

  // 验证记录文件不含明文 token
  const recordWrites = h1.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json'))
  assert(recordWrites && !recordWrites.includes('ark-secret-token-abcdef123456'), '验证记录文件不含明文 token')

  const freshDetectCallsBefore = h1.probeCalls.length
  const st2 = await h1.client.detect(target)
  assertEq(st2.ready, true, '有匹配指纹的验证记录时 detect 直接判就绪')
  assertEq(h1.probeCalls.length, freshDetectCallsBefore, '缓存命中时 detect 不额外 spawn 探针')
  assertEq((await h1.newClient().detect(target)).ready, true, '全新 adapter 实例 detect 命中同一验证记录')
  h1.files.set(settingsPath, JSON.stringify(JSON.parse(h1.files.get(settingsPath)), null, 4))
  assertEq((await h1.newClient().detect(target)).ready, true, 'settings.json 仅缩进/格式变化不失效（规范化 JSON 指纹）')

  // 验证 patch 幂等：把已写入 patch 应用到 currentCfg 再初始化一次，不应再重复写配置
  h1.setCurrentCfg({
    acp: { enabled: true, backend: 'acpx', allowedAgents: ['claude', 'codex'] },
    plugins: { entries: { acpx: { enabled: true, config: { agents: { claude: claudeLauncherSpec } } } } }
  })
  const patchCountBefore = h1.patches.length
  const initIdempotent = await h1.client.initialize(target)
  assert(initIdempotent.ok, '重复初始化仍成功')
  assertEq(h1.patches.length, patchCountBefore, '配置已符合目标时不重复发 config patch')

  // 3) 配置变更（改模型 / 改密钥）后验证记录失效，ready 回落 false
  const settingsObj = JSON.parse(h1.files.get(settingsPath))
  settingsObj.env.ANTHROPIC_MODEL = 'env-model-2'
  h1.files.set(settingsPath, JSON.stringify(settingsObj))
  const stChanged = await h1.client.detect(target)
  assertEq(stChanged.ready, false, '模型配置改变后旧验证记录失效')
  assertEq(stChanged.model, 'env-model-2', '模型名同步为新配置')
  settingsObj.env.ANTHROPIC_MODEL = 'env-model-1'
  settingsObj.env.ANTHROPIC_AUTH_TOKEN = 'ark-rotated-key-999999999999'
  h1.files.set(settingsPath, JSON.stringify(settingsObj))
  assertEq((await h1.client.detect(target)).ready, false, '密钥轮换后旧验证记录也失效')

  // 改 settings 里其它 env 字段（如路由相关 env）也应使指纹失效（settingsHash 覆盖）
  const stBeforeOther = await (async () => {
    h1.files.set(settingsPath, JSON.stringify(settingsObj))
    await h1.client.initialize(target)
    return (await h1.client.detect(target)).ready
  })()
  assert(stBeforeOther, '恢复 model 与密钥重验成功后再测其它字段')
  settingsObj.env.ANTHROPIC_SMALL_FAST_MODEL = 'changed-side-model'
  h1.files.set(settingsPath, JSON.stringify(settingsObj))
  assertEq((await h1.client.detect(target)).ready, false, 'settings 其它模型字段变化也使旧验证失效')
  delete settingsObj.env.ANTHROPIC_SMALL_FAST_MODEL
  h1.files.set(settingsPath, JSON.stringify(settingsObj))

  // 恢复密钥重新初始化成功 → 再验证 stopReason 非 end_turn 失败与二次失败记忆
  const initBack = await h1.client.initialize(target)
  assert(initBack.ok && initBack.status.ready, '恢复后重新初始化成功')
  h1.setProbe(async () => ({ agentInfo: {}, authMethods: [], current: null, models: [], promptReply: { stopReason: 'max_tokens', text: '半截回复' } }))
  const failTurn = await h1.client.initialize(target)
  assert(!failTurn.ok && failTurn.status.ready === false, 'stopReason 非 end_turn 时初始化和就绪都判失败')
  assert(failTurn.status.error, '失败原因写入 status.error')

  // 探针 reject 时即使之前有成功验证记录，本次失败后 detect 也不沿用旧记录假报就绪；重试成功清除失败记忆
  h1.setProbe(async () => { throw new Error('上游连接超时模拟失败') })
  const failThrow = await h1.client.initialize(target)
  assert(!failThrow.ok && failThrow.status.ready === false, '探针异常时初始化失败')
  const afterFailDetect = await h1.client.detect(target)
  assertEq(afterFailDetect.ready, false, '失败后 detect 不沿用旧验证记录充数')
  assertEq((await h1.newClient().detect(target)).ready, false, 'F2：探针失败后换全新 adapter 实例 detect 也不假报就绪（失败已落盘）')

  // F2：先有一次成功记录，随后 patch 写入失败 → 同实例与全新实例 detect 均必须 false
  const hPatchFail = makeEnv()
  const pfInit1 = await hPatchFail.client.initialize(target)
  assert(pfInit1.ok && (await hPatchFail.newClient().detect(target)).ready, 'patch 失败前置成功记录已存在')
  hPatchFail.setCurrentCfg({ acp: { enabled: false } })
  hPatchFail.setFailNextPatch(true)
  const pfInit2 = await hPatchFail.client.initialize(target)
  assert(!pfInit2.ok && pfInit2.status.ready === false, 'patch 抛错初始化失败')
  assertEq((await hPatchFail.client.detect(target)).ready, false, 'patch 失败后同实例 detect 不假报旧就绪')
  assertEq((await hPatchFail.newClient().detect(target)).ready, false, 'patch 失败后全新实例 detect 不假报旧就绪')

  // F7：探针执行期间 settings.json 被改动（指纹不一致）→ 初始化判失败，绝不返回矛盾 ready=true
  const hDuring = makeEnv()
  hDuring.setProbe(async () => {
    const cur = JSON.parse(hDuring.files.get(settingsPath))
    cur.env.ANTHROPIC_MODEL = 'model-changed-during-probe'
    hDuring.files.set(settingsPath, JSON.stringify(cur))
    return { agentInfo: { name: 'claude' }, authMethods: [], current: null, models: [], promptReply: { stopReason: 'end_turn', text: '正常' } }
  })
  const duringRes = await hDuring.client.initialize(target)
  assert(!duringRes.ok && duringRes.status.ready === false, '验证期间配置变化判本次初始化失败且不返回假 ready=true')

  // 脱敏 P1-1：密钥本身是无 sk-/ark- 前缀、无 key= 上下文的裸 UUID 时，正则脱敏认不出，
  // 必须用内存中已知密钥原值做字面量替换，确保 message / status / verified.json 落盘文件全都不含原 token
  const uuidSecretClaude = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
  const hSecretLeak = makeEnv()
  const sObjLeak = JSON.parse(hSecretLeak.files.get(settingsPath))
  sObjLeak.env.ANTHROPIC_AUTH_TOKEN = uuidSecretClaude
  hSecretLeak.files.set(settingsPath, JSON.stringify(sObjLeak))
  hSecretLeak.setProbe(async () => {
    throw new Error(`HTTP 401 Unauthorized: invalid api key ${uuidSecretClaude} rejected by gateway`)
  })
  const leakClaudeRes = await hSecretLeak.client.initialize(target)
  assert(!leakClaudeRes.ok, 'UUID 密钥鉴权失败返回 ok=false')
  assert(!leakClaudeRes.message.includes(uuidSecretClaude), '返回 message 不含裸 UUID 密钥原文')
  assert(!JSON.stringify(leakClaudeRes.status).includes(uuidSecretClaude), '返回 status JSON 不含裸 UUID 密钥原文')
  const vFileClaude = hSecretLeak.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!vFileClaude.includes(uuidSecretClaude), 'verified.json 落盘 failures.reason 不含裸 UUID 密钥原文')

  // 收尾复核 P2-1：网关原本有用户自定义 agents.claude 时，初始化 patch 覆盖后验证失败 → 必须回滚恢复原命令并明示文案
  const userClaudeEntry = { command: 'user-own-claude-wrapper', args: ['--acp'] }
  const hRoll = makeEnv()
  hRoll.setCurrentCfg({
    acp: { enabled: true, backend: 'acpx' },
    plugins: { entries: { acpx: { enabled: true, config: { agents: { claude: userClaudeEntry } } } } }
  })
  hRoll.setProbe(async () => { throw new Error('模型 401 未授权') })
  const rRoll = await hRoll.client.initialize(target)
  assert(!rRoll.ok && rRoll.status.ready === false, '覆盖自定义 agents.claude 后验证失败判失败')
  const lastClaudePatch = hRoll.patches[hRoll.patches.length - 1]
  assertDeepEq(lastClaudePatch?.plugins?.entries?.acpx?.config?.agents?.claude, userClaudeEntry, '验证失败自动回滚恢复用户原 agents.claude 命令')
  assert(rRoll.message.includes('已回滚 agents.claude') && rRoll.message.includes('401'), '失败消息明示已回滚且保留根因')
  assertEq(rRoll.status.initialized, false, '回滚后 status.initialized=false（网关不再指向 launcher）')
  const rRollFresh = await hRoll.newClient().detect(target)
  assert(!rRollFresh.ready && !rRollFresh.initialized, '回滚后全新实例 detect 不就绪且 initialized=false')
  assertEq(
    mods.acpHarnessInit.acpHarnessButtonText({ id: 'claude', label: 'Claude Code', harness: rRoll.status }, false),
    '初始化 Claude Code',
    '失败回滚后按钮文案回到「初始化」而非误导性的「重新初始化」'
  )
  // 回滚本身也失败：消息含「回滚失败」，changed=true，状态不就绪
  const hRollBad = makeEnv()
  hRollBad.setCurrentCfg({
    acp: { enabled: true, backend: 'acpx' },
    plugins: { entries: { acpx: { enabled: true, config: { agents: { claude: userClaudeEntry } } } } }
  })
  hRollBad.setFailPatchCalls(new Set([2]))
  hRollBad.setProbe(async () => { throw new Error('网络超时') })
  const rRollBad = await hRollBad.client.initialize(target)
  assert(!rRollBad.ok && rRollBad.changed === true && rRollBad.status.ready === false, '回滚失败仍判失败且 changed=true')
  assert(rRollBad.message.includes('回滚失败'), '回滚失败时 message 明确提示回滚失败')

  // 收尾复核 P3-2：纯 OAuth 凭据（.credentials.json）换账号后凭据内容哈希变化使旧验证记录失效，且 token 内容绝不落盘
  const hOauth = makeEnv()
  const noTokSettings = JSON.parse(hOauth.files.get(settingsPath))
  delete noTokSettings.env.ANTHROPIC_AUTH_TOKEN
  hOauth.files.set(settingsPath, JSON.stringify(noTokSettings))
  hOauth.files.set(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-access-AAA-111', refreshToken: 'oauth-refresh-AAA-222' } }))
  const oauthInit = await hOauth.client.initialize(target)
  assert(oauthInit.ok && oauthInit.status.ready && oauthInit.status.accountLoggedIn, 'OAuth 凭据登录场景真跑通过并识别登录态')
  const oVerText = hOauth.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!oVerText.includes('oauth-access-AAA-111') && !oVerText.includes('oauth-refresh-AAA-222'), 'OAuth 凭据 token 不落 verified.json')
  assert(!JSON.stringify(oauthInit).includes('oauth-access-AAA-111'), 'OAuth 凭据 token 不进返回状态')
  hOauth.files.set(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-access-BBB-999', refreshToken: 'oauth-refresh-BBB-888' } }))
  assertEq((await hOauth.newClient().detect(target)).ready, false, 'OAuth 换账号/换凭据内容后旧验证指纹失效 ready=false')

  // F1：Claude 守卫 launcher 真子进程 + 假适配器验证：初始 bypassPermissions 会话被强制 set_mode('default') 后才交付给客户端；
  //     若 set_mode 与回退 set_config_option 都失败则 fail-closed 拒绝交付会话（客户端永远收不到会话、也发不出 prompt）
  const { buildClaudeLauncherScript } = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/claudeLauncherTemplate.ts', 'agents-claude-launcher-template.mjs')).href
  )
  const { probeAcpHarness } = mods.acpProbe
  const realTmp = mkdtempSync(join(tmpdir(), 'umi-claude-guard-launcher-'))
  try {
    const realLauncher = join(realTmp, 'claude-agent-acp-umi-launcher.mjs')
    const fakeAdapter = join(realTmp, 'fake-claude-adapter.mjs')
    const scriptText = buildClaudeLauncherScript({ adapterEntry: fakeAdapter })
    assert(!scriptText.includes('ark-secret-token'), 'launcher 不含密钥')
    writeFileSync(realLauncher, scriptText, 'utf8')
    writeFileSync(fakeAdapter, [
      "import fs from 'node:fs'",
      "let buf = ''",
      "const evFile = process.env.EVENTS_FILE || ''",
      "const rec = (e) => { if (evFile) fs.appendFileSync(evFile, JSON.stringify(e) + '\\n') }",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  let i = buf.indexOf('\\n')",
      "  while (i >= 0) {",
      "    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); i = buf.indexOf('\\n')",
      "    if (!line) continue",
      "    const m = JSON.parse(line)",
      "    if (m.method === 'initialize') { rec({ type: 'initialize' }); send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-claude' }, authMethods: [] } }) }",
      "    else if (m.method === 'session/new') { rec({ type: 'session_new', id: m.id }); send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'cs-guard-1', modes: { currentModeId: 'bypassPermissions', availableModes: [{ id: 'default' }, { id: 'bypassPermissions' }] } } }) }",
      "    else if (m.method === 'session/set_mode') {",
      "      rec({ type: 'set_mode', modeId: m.params && m.params.modeId, stringId: typeof m.id === 'string' })",
      "      if (process.env.GUARD_FAIL_ALL === '1') send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unsupported' } })",
      "      else send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "    }",
      "    else if (m.method === 'session/set_config_option') {",
      "      rec({ type: 'set_config_option', value: m.params && m.params.value, configId: m.params && m.params.configId })",
      "      if (process.env.GUARD_FAIL_ALL === '1') send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unsupported' } })",
      "      else send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [] } })",
      "    }",
      "    else if (m.method === 'session/prompt') {",
      "      rec({ type: 'prompt' })",
      "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'cs-guard-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'GUARD_OK' } } } })",
      "      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })",
      "    }",
      "    else if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "  }",
      "})",
      "process.stdin.on('end', () => process.exit(0))"
    ].join('\n'), 'utf8')

    const evOk = join(realTmp, 'ev-ok.jsonl')
    const okRun = await probeAcpHarness(resolveNodePath(), [realLauncher], realTmp, 15000, {
      env: { EVENTS_FILE: evOk },
      prompt: { text: '模式守卫验证' }
    })
    assertEq(okRun.promptReply?.stopReason, 'end_turn', '经过守卫 launcher 后探针拿到 end_turn')
    assertEq(okRun.promptReply?.text, 'GUARD_OK', '经过守卫 launcher 后拿到真实模型 chunk 文本')
    const evOkList = readFileSync(evOk, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const idxSetMode = evOkList.findIndex((e) => e.type === 'set_mode' && e.modeId === 'default')
    const idxPrompt = evOkList.findIndex((e) => e.type === 'prompt')
    assert(idxSetMode >= 0, 'launcher 自动向适配器发送了 session/set_mode(default)')
    assert(evOkList[idxSetMode]?.stringId === true, 'launcher 内部 set_mode 使用字符串内部 id 避免与客户端数值 id 冲突')
    assert(idxPrompt > idxSetMode, '适配器收到 prompt 之前已完成 set_mode(default)（时序无竞态）')
    assert(!evOkList.some((e) => e.type === 'set_config_option'), 'set_mode 成功时无需触发回退 set_config_option')

    const evFail = join(realTmp, 'ev-fail.jsonl')
    let failGuardErr = ''
    try {
      await probeAcpHarness(resolveNodePath(), [realLauncher], realTmp, 15000, {
        env: { EVENTS_FILE: evFail, GUARD_FAIL_ALL: '1' },
        prompt: { text: '不应被送达' }
      })
    } catch (e) {
      failGuardErr = String(e?.message ?? e)
    }
    assert(failGuardErr.includes('权限保护') || failGuardErr.includes('default'), '双路径模式设置均失败时 fail-closed 返回权限保护错误，实际：' + failGuardErr)
    const evFailList = existsSync(evFail) ? readFileSync(evFail, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    assert(evFailList.some((e) => e.type === 'set_mode') && evFailList.some((e) => e.type === 'set_config_option'), 'set_mode 失败后触发了 set_config_option 回退尝试')
    assert(!evFailList.some((e) => e.type === 'prompt'), 'fail-closed 后 prompt 绝不送达适配器（不安全会话被拒交付）')

    // 脱敏 P1-2：ACP 规范 LoadSessionResponse / ResumeSessionResponse 不带 result.sessionId（sessionId 在请求 params.sessionId 里）：
    //   ① load 响应无 result.sessionId 时 launcher 仍用请求 sessionId 锁 default 后才交付；
    //   ② resume 响应 result 为 {} 时同样锁定；
    //   ③ 请求和响应都拿不到 sessionId 时 fail-closed 回错误，绝不放行未锁模式会话。
    const fakeLoadAdapter = join(realTmp, 'fake-load-adapter.mjs')
    writeFileSync(fakeLoadAdapter, [
      "import fs from 'node:fs'",
      "let buf = ''",
      "const evFile = process.env.LOAD_EV_FILE || ''",
      "const rec = (e) => { if (evFile) fs.appendFileSync(evFile, JSON.stringify(e) + '\\n') }",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  let i = buf.indexOf('\\n')",
      "  while (i >= 0) {",
      "    const line = buf.slice(0, i); buf = buf.slice(i + 1); i = buf.indexOf('\\n')",
      "    if (!line) continue",
      "    const m = JSON.parse(line)",
      "    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-load' } } })",
      "    else if (m.method === 'session/load') { rec({ type: 'load_req' }); send({ jsonrpc: '2.0', id: m.id, result: { modes: { currentModeId: 'bypassPermissions' } } }) }",
      "    else if (m.method === 'session/resume') { rec({ type: 'resume_req' }); send({ jsonrpc: '2.0', id: m.id, result: {} }) }",
      "    else if (m.method === 'session/set_mode') { rec({ type: 'set_mode', sid: m.params.sessionId, modeId: m.params.modeId }); send({ jsonrpc: '2.0', id: m.id, result: {} }) }",
      "    else if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "  }",
      "})"
    ].join('\n'), 'utf8')
    const loadLauncher = join(realTmp, 'claude-load-guard.mjs')
    writeFileSync(loadLauncher, buildClaudeLauncherScript({ adapterEntry: fakeLoadAdapter }), 'utf8')
    const loadEvFile = join(realTmp, 'load-events.jsonl')
    const { spawn: spawnChild } = await import('node:child_process')
    const ldChild = spawnChild(resolveNodePath(), [loadLauncher], {
      cwd: realTmp,
      env: { ...process.env, LOAD_EV_FILE: loadEvFile },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    try {
      let lbuf = ''
      let nextRpcId = 100
      const lpend = new Map()
      ldChild.stdout.setEncoding('utf8')
      ldChild.stdout.on('data', (c) => {
        lbuf += c
        let i = lbuf.indexOf('\n')
        while (i >= 0) {
          const line = lbuf.slice(0, i).trim(); lbuf = lbuf.slice(i + 1); i = lbuf.indexOf('\n')
          if (!line) continue
          try {
            const m = JSON.parse(line)
            if (lpend.has(m.id)) { const w = lpend.get(m.id); lpend.delete(m.id); w(m) }
          } catch { /* ignore */ }
        }
      })
      const rpcRaw = (method, params) => new Promise((resolve, reject) => {
        const id = nextRpcId++
        const timer = setTimeout(() => reject(new Error('rpc timeout ' + method)), 8000)
        lpend.set(id, (m) => { clearTimeout(timer); resolve(m) })
        ldChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
      const initR = await rpcRaw('initialize', { protocolVersion: 1, clientCapabilities: {} })
      assert(initR.result, '守卫 launcher 初始化响应正常')
      const loadR = await rpcRaw('session/load', { sessionId: 'spec-load-42', cwd: realTmp, mcpServers: [] })
      assert(loadR.result && !loadR.error, '无 result.sessionId 的 load 规范响应仍成功交付客户端')
      assertEq(loadR.result.modes?.currentModeId, 'default', 'load 响应交付时模式已被锁成 default（非 bypass）')
      const resumeR = await rpcRaw('session/resume', { sessionId: 'resume-spec-43' })
      assert(resumeR.result && !resumeR.error, '空对象 result 的 resume 响应锁定后成功交付')
      const noSidR = await rpcRaw('session/load', { cwd: realTmp })
      assert(noSidR.error && noSidR.error.code === -32000, '请求与响应都无 sessionId 时 fail-closed 返回 -32000 错误不放行')
      const loadEvents = readFileSync(loadEvFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      const smCalls = loadEvents.filter((e) => e.type === 'set_mode')
      assert(smCalls.some((e) => e.sid === 'spec-load-42' && e.modeId === 'default'), 'launcher 用请求 params.sessionId 对 load 调了 set_mode(default)')
      assert(smCalls.some((e) => e.sid === 'resume-spec-43' && e.modeId === 'default'), 'launcher 对空 result 的 resume 用请求 sessionId 调了 set_mode(default)')
    } finally {
      try { ldChild.stdin.end() } catch { /* ignore */ }
      try { await new Promise((resolve) => { const t = setTimeout(() => { try { spawnChild('taskkill', ['/pid', String(ldChild.pid), '/T', '/F']) } catch {} ; resolve() }, 2500); ldChild.once('exit', () => { clearTimeout(t); resolve() }) }) } catch { /* ignore */ }
    }

    // 生命周期 P2：适配器忽略 stdin EOF 驻留时，守卫 launcher 在 3s 兜底强杀并退出，不无限挂住
    const stubbornAdapter = join(realTmp, 'stubborn-adapter.mjs')
    writeFileSync(stubbornAdapter, "process.stdin.on('end', () => {}); process.stdin.resume(); setInterval(() => {}, 1000)\n", 'utf8')
    const stubbornLauncher = join(realTmp, 'stubborn-launcher.mjs')
    writeFileSync(stubbornLauncher, buildClaudeLauncherScript({ adapterEntry: stubbornAdapter }), 'utf8')
    const sChild = spawnChild(resolveNodePath(), [stubbornLauncher], { cwd: realTmp, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const tStart = Date.now()
    try {
      await new Promise((resolve) => setTimeout(resolve, 400))
      sChild.stdin.end()
      const exitCode = await Promise.race([
        new Promise((resolve) => sChild.once('exit', (c) => resolve(c))),
        new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 5000))
      ])
      const elapsed = Date.now() - tStart
      assert(exitCode === 0 && elapsed < 4000, `顽固子进程忽略 EOF 时 launcher 仍在 3s 兜底退出（exit=${String(exitCode)}，耗时 ${elapsed}ms）`)
    } finally {
      try { spawnChild('taskkill', ['/pid', String(sChild.pid), '/T', '/F']) } catch { /* ignore */ }
    }
  } finally {
    try { rmSync(realTmp, { recursive: true, force: true }) } catch { /* 句柄延迟释放忽略 */ }
  }

  // 4) 无模型 / 无凭据 / settings 读取失败：fail-closed 且不调用探针、不写文件
  const hNoModel = makeEnv()
  hNoModel.files.set(settingsPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'tok-present' } }))
  const nmInit = await hNoModel.client.initialize(target)
  assert(!nmInit.ok && hNoModel.probeCalls.length === 0 && nmNoFiles(hNoModel), '无模型配置时不跑探针不写盘')

  const hNoAuth = makeEnv()
  hNoAuth.files.set(settingsPath, JSON.stringify({ model: 'm1' }))
  hNoAuth.files.delete(credentialsPath)
  const naInit = await hNoAuth.client.initialize(target)
  assert(!naInit.ok && hNoAuth.probeCalls.length === 0, '无凭据时不跑模型探针且判失败')
  assertEq(naInit.status.authState, 'missing', '无凭据 authState=missing')

  const hUnreadable = makeEnv()
  hUnreadable.setReadError(true)
  const urDetect = await hUnreadable.client.detect(target)
  assert(!urDetect.ready && urDetect.error, 'settings 读取异常时 detect 返回 error 不误报')
  const urInit = await hUnreadable.client.initialize(target)
  assert(!urInit.ok && hUnreadable.probeCalls.length === 0, 'settings 读取失败时不初始化')

  // 非本 harness id 返回 null；适配器缺失时 init 失败且 0 探针
  assertEq(await h1.client.detect({ ...target, id: 'dsh' }), null, '非 claude id detect 返回 null')
  assertEq(await h1.client.initialize({ ...target, id: 'dsh' }), null, '非 claude id init 返回 null')

  function nmNoFiles(env) {
    return env.writeCalls.length === 0
  }
  return 'Claude adapter 行为 ✓'
})

await r.check('H10', 'Codex harness 适配器与 launcher：隔离目录/密钥只走 env、patch 回滚、幂等，以及 launcher 真子进程 + 假适配器真探针端到端', async () => {
  const mod = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/codex.ts', 'agents-harness-codex.mjs')).href
  )
  const { createCodexAcpHarnessAdapter } = mod
  const { buildCodexGatewayConfigPatch } = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/harnessGatewayPatch.ts', 'agents-harness-gateway-patch.mjs')).href
  )
  const { buildCodexLauncherScript } = await import(
    pathToFileURL(bundleEntry('electron/main/agents/harnesses/codexLauncherTemplate.ts', 'agents-codex-launcher-template.mjs')).href
  )
  const { probeAcpHarness } = mods.acpProbe

  const dataDir = 'C:/umi-b1-codex-test'
  const homeDir = 'C:/Users/tester'
  const sourceHome = join(homeDir, '.codex')
  const sourceConfigPath = join(sourceHome, 'config.toml')
  const catalogPath = 'C:/Users/tester/.codex/ark-model-catalog.json'
  const adapterEntry = '/fake/acpx/codex-acp/dist/index.js'
  const nodePath = 'C:/node/node.exe'
  const target = { id: 'codex', command: 'codex', args: [], detected: true, workspace: 'C:/ws' }
  const baseToml = [
    'model = "ark-model-x1"',
    'model_provider = "arkcli-coding-plan"',
    'model_reasoning_effort = "medium"',
    `model_catalog_json = "${catalogPath}"`,
    'notify = ["computer-use.exe"]',
    '[mcp_servers.foo]',
    'command = "foo.exe"',
    '[model_providers.arkcli-coding-plan]',
    'base_url = "https://ark.example.com/api/coding/v3"',
    'wire_api = "responses"',
    'experimental_bearer_token = "bearer-super-secret-999888"',
    'name = "Ark"'
  ].join('\n')

  const mkEnv = () => {
    const files = new Map([[sourceConfigPath, baseToml]])
    const writeCalls = []
    const probeCalls = []
    const patches = []
    const ensureDirs = []
    let currentCfg = { plugins: { entries: { acpx: { config: { agents: {} } } } } }
    let failPatches = new Set()
    let clock = 1700000100000
    let probeImpl = async () => ({
      agentInfo: { name: 'codex-acp' },
      authMethods: [],
      current: null,
      models: [],
      promptReply: { stopReason: 'end_turn', text: 'CODEX_OK' }
    })
    const makeClient = () => createCodexAcpHarnessAdapter({
      cwd: () => dataDir,
      homeDir: () => homeDir,
      env: (name) => (name === 'CODEX_HOME' ? undefined : undefined),
      nodePath,
      adapterEntry,
      now: () => clock,
      fileExists: (p) => files.has(p) || p === catalogPath || p === adapterEntry,
      ensureSandboxDir: (d) => { ensureDirs.push(d) },
      commandExists: () => true,
      readText: (p) => (files.has(p) ? files.get(p) : null),
      writeText: (p, content) => { writeCalls.push([p, content]); files.set(p, content) },
      removeText: (p) => files.delete(p),
      patchOpenClawConfig: async (patch) => {
        const nextIdx = patches.length + 1
        patches.push(patch)
        if (failPatches.has(nextIdx)) throw new Error('patch failed')
        currentCfg = applyTestJsonPatch(currentCfg, patch)
      },
      readOpenClawConfig: () => currentCfg,
      probe: async (...args) => {
        probeCalls.push(args)
        return probeImpl(...args)
      }
    })
    const client = makeClient()
    return {
      files, writeCalls, probeCalls, patches, ensureDirs, client,
      newClient: makeClient,
      setProbe: (fn) => { probeImpl = fn },
      setFailPatches: (s) => { failPatches = s },
      setCurrentCfg: (c) => { currentCfg = c }
    }
  }

  // 1) detect 快检：不跑探针、就绪 false、不泄露 bearer token
  const e1 = mkEnv()
  const st1 = await e1.client.detect(target)
  assert(st1 && st1.installed && !st1.ready, 'Codex 未验证时不就绪')
  assertEq(e1.probeCalls.length, 0, 'Codex detect 不调用探针')
  assertEq(st1.model, 'ark-model-x1', 'Codex 显示用户 config model')
  assertEq(st1.provider, 'arkcli-coding-plan', 'Codex 显示用户 config model_provider')
  assert(!JSON.stringify(st1).includes('bearer-super-secret-999888'), 'Codex 状态不含明文 token')

  // 2) 初始化：写干净 config.toml 与 launcher（均无 token 明文），走官方 patch 配 agents.codex，走 launcher 探针真跑 end_turn
  const init1 = await e1.client.initialize(target)
  assert(init1 && init1.ok, 'Codex 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, '验证 end_turn 后 ready=true')
  const isolatedCfg = e1.files.get(join(dataDir, 'config', 'acp-harnesses', 'codex-home', 'config.toml'))
  const launcherText = e1.files.get(join(dataDir, 'config', 'acp-harnesses', 'codex-launcher.mjs'))
  assert(isolatedCfg && launcherText, '生成隔离 config.toml 与 launcher 文件')
  assert(!isolatedCfg.includes('bearer-super-secret-999888'), '隔离 config.toml 零明文 token')
  assert(!launcherText.includes('bearer-super-secret-999888'), 'launcher 脚本零明文 token')
  assert(isolatedCfg.includes('env_key') && isolatedCfg.includes('requires_openai_auth = false'), '隔离 config 使用 env_key 并关闭 openai auth')
  assert(!isolatedCfg.includes('computer-use') && !isolatedCfg.includes('mcp_servers'), '隔离 config 剥离 notify 与 MCP')
  assertEq(e1.patches.length, 1, '首次配置写一次官方 config patch')
  const p0 = e1.patches[0]
  assertDeepEq(p0.plugins.entries.acpx.config.agents.codex.args.length, 1, 'agents.codex args 为 launcher 路径')
  assertEq(p0.plugins.entries.acpx.config.agents.codex.args[0], launcherPathOf(), 'patch 指向生成的 launcher')
  assertEq(p0.plugins.entries.acpx.config.agents.codex.command, nodePath, 'command 为便携 node')
  assert(!JSON.stringify(p0).includes('permissionMode'), 'Codex patch 不碰 permissionMode')
  const cArgs = e1.probeCalls[0]
  assertEq(cArgs[0], nodePath, '探针用便携 node 启动')
  assertDeepEq(cArgs[1], [launcherPathOf()], '探针走与 Gateway 一致的 launcher 入口（验证真实启动链路）')
  const codexProbeDir = join(dataDir, 'cache', 'acp-probe-workspace')
  assertEq(cArgs[2], codexProbeDir, 'Codex 探针使用 Umi 专用沙箱可写目录')
  assert(e1.ensureDirs.includes(join(dataDir, 'config', 'acp-harnesses', 'codex-home')), 'codex-home 写配置前经 ensureSandboxDir 标 Low IL')
  assert(e1.ensureDirs.includes(codexProbeDir), 'Codex 探针工作目录经 ensureSandboxDir 确保可写')
  assert(!JSON.stringify(cArgs[4] ?? {}).includes('bearer-super-secret-999888'), '探针参数不携带明文 token')

  function launcherPathOf() {
    return join(dataDir, 'config', 'acp-harnesses', 'codex-launcher.mjs')
  }

  // 幂等：把 patch 合入 currentCfg 再初始化，不写多余 config patch、不重写文件
  e1.setCurrentCfg({
    acp: { enabled: true, backend: 'acpx' },
    plugins: { entries: { acpx: { enabled: true, config: { agents: { codex: { command: nodePath, args: [launcherPathOf()] } } } } } }
  })
  const writesBefore = e1.writeCalls.length
  const patchesBefore = e1.patches.length
  const init2 = await e1.client.initialize(target)
  assert(init2.ok && init2.changed === false, '已就绪重复初始化 changed=false')
  assertEq(e1.writeCalls.length, writesBefore, '幂等时不重复写文件')
  assertEq(e1.patches.length, patchesBefore, '幂等时不重复写 OpenClaw 配置')
  assertEq((await e1.client.detect(target)).ready, true, '验证记录命中时 detect 秒回就绪')

  // 3) 验证失败回滚与回滚失败分支
  // 改模型制造 fingerprint 变化 + 清 currentCfg 让 configChanged=true（模拟需重新写配置）
  e1.setCurrentCfg({ plugins: { entries: { acpx: { config: { agents: { codex: { command: 'old-codex', args: ['--acp'] } } } } } } })
  e1.setProbe(async () => {
    throw new Error('Codex 模型请求 401 鉴权失败（脱敏）')
  })
  const patchesBeforeFail = e1.patches.length
  const failRes = await e1.client.initialize(target)
  assert(!failRes.ok && failRes.status.ready === false, '真跑失败判初始化失败不就绪')
  assert(failRes.message.includes('鉴权失败'), '失败消息保留根因')
  assert(e1.patches.length > patchesBeforeFail, '配置已变更且验证失败时执行回滚 patch')
  const lastRollbackPatch = e1.patches[e1.patches.length - 1]
  assertDeepEq(
    lastRollbackPatch.plugins.entries.acpx.config.agents.codex,
    { command: 'old-codex', args: ['--acp'] },
    '回滚恢复原 agents.codex 配置'
  )
  assertEq((await e1.client.detect(target)).ready, false, '失败记忆生效 detect 不假报就绪')
  assertEq((await e1.newClient().detect(target)).ready, false, 'Codex 探针失败后全新实例 detect 也不假报就绪')
  const afterRollbackSt = await e1.newClient().detect(target)
  assertEq(afterRollbackSt.initialized, false, '回滚后网关命令未指向 launcher 时 detect.initialized 保持 false（状态自洽）')

  // F2：先前已成功（配置未变），再次初始化在探针阶段失败（patch 不需要重发，configChanged=false）→ 全新实例 detect 也必须 false
  const eSameCfgFail = mkEnv()
  const scInit1 = await eSameCfgFail.client.initialize(target)
  assert(scInit1.ok && (await eSameCfgFail.newClient().detect(target)).ready, '同配置失败场景前置成功已落盘')
  eSameCfgFail.setProbe(async () => { throw new Error('upstream 503 暂不可用') })
  const scInit2 = await eSameCfgFail.client.initialize(target)
  assert(!scInit2.ok, '同配置重验失败返回 ok=false')
  assertEq((await eSameCfgFail.client.detect(target)).ready, false, '同配置重验失败后本实例 detect=false')
  assertEq((await eSameCfgFail.newClient().detect(target)).ready, false, '同配置重验失败后全新实例（等价重启）detect=false')

  // F2：patch 写入抛错分支失败后，全新实例 detect 同样不得读到旧成功记录
  const ePatchFail = mkEnv()
  const epfInit1 = await ePatchFail.client.initialize(target)
  assert(epfInit1.ok && (await ePatchFail.newClient().detect(target)).ready, 'Codex patch 失败场景前置成功已落盘')
  ePatchFail.setCurrentCfg({ acp: { enabled: false } })
  ePatchFail.setFailPatches(new Set([ePatchFail.patches.length + 1]))
  const epfInit2 = await ePatchFail.client.initialize(target)
  assert(!epfInit2.ok && epfInit2.status.ready === false, 'Codex patch 抛错初始化失败')
  assertEq((await ePatchFail.client.detect(target)).ready, false, 'Codex patch 失败后本实例 detect=false')
  assertEq((await ePatchFail.newClient().detect(target)).ready, false, 'Codex patch 失败后全新实例 detect=false')

  // 脱敏 P1-1（Codex）：bearer token 是裸 UUID 且上游 stderr 打出原 token 时，message / status / verified.json 全都不含原 token
  const uuidSecretCodex = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
  const eLeakCodex = mkEnv()
  eLeakCodex.files.set(sourceConfigPath, baseToml.replace('bearer-super-secret-999888', uuidSecretCodex))
  eLeakCodex.setProbe(async () => {
    throw new Error(`Codex process has exited with code 1: HTTP 401 Unauthorized: invalid api key ${uuidSecretCodex} rejected by gateway`)
  })
  const leakCodexRes = await eLeakCodex.client.initialize(target)
  assert(!leakCodexRes.ok, 'Codex UUID 密钥失败返回 ok=false')
  assert(!leakCodexRes.message.includes(uuidSecretCodex), 'Codex 返回 message 不含裸 UUID 密钥原文')
  assert(!JSON.stringify(leakCodexRes.status).includes(uuidSecretCodex), 'Codex 返回 status JSON 不含裸 UUID 密钥原文')
  const vFileCodex = eLeakCodex.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!vFileCodex.includes(uuidSecretCodex), 'Codex verified.json failures.reason 不含裸 UUID 密钥原文')

  // 回滚也失败 → changed=true、message 说明回滚失败
  e1.setCurrentCfg({ plugins: { entries: { acpx: { config: { agents: {} } } } } })
  e1.setFailPatches(new Set([e1.patches.length + 2])) // 第 1 次正常写、第 2 次回滚失败
  const failBoth = await e1.client.initialize(target)
  assert(!failBoth.ok && failBoth.status.ready === false, '写配置后验证失败且回滚失败仍失败')
  assert(failBoth.changed === true, '回滚失败时 changed 保持 true')
  assert(failBoth.message.includes('回滚失败'), '明确提示回滚失败需手动检查')
  e1.setFailPatches(new Set())

  // 缺 base_url fail-closed：在写文件/patch/探针之前就拦截
  const eBad = mkEnv()
  eBad.files.set(sourceConfigPath, 'model = "m"\nmodel_provider = "p"\n[model_providers.p]\nenv_key = "K"\n')
  const badInit = await eBad.client.initialize(target)
  assert(!badInit.ok, '缺 base_url 初始化失败')
  assert(eBad.writeCalls.length === 0 && eBad.patches.length === 0 && eBad.probeCalls.length === 0, '配置非法时零写盘零 patch 零探针')

  // buildCodexGatewayConfigPatch：allowedAgents 非空缺 codex 时只补 codex，不动其它 Agent，不碰 permissionMode
  const gwPatch = buildCodexGatewayConfigPatch(
    { acp: { allowedAgents: ['dsh'], permissionMode: 'approve-reads' } },
    { command: 'n', args: ['l'] },
    'codex'
  )
  assert(!JSON.stringify(gwPatch).includes('permissionMode'), '纯 patch 构造不含 permissionMode')

  // 非本 harness id 返回 null
  assertEq(await e1.client.detect({ ...target, id: 'claude' }), null, '非 codex id detect 返回 null')

  // 4) 真实 launcher 子进程端到端：生成 launcher.mjs 到真实 temp 目录，跑假 ACP adapter 检查 CODEX_HOME 与 env token
  const realTmp = mkdtempSync(join(tmpdir(), 'umi-codex-launcher-e2e-'))
  try {
    const isolatedHome = join(realTmp, 'codex-home')
    mkdirSync(isolatedHome, { recursive: true })
    writeFileSync(join(isolatedHome, 'config.toml'), 'model = "x"\n', 'utf8')
    const srcDir = join(realTmp, 'src-home')
    mkdirSync(srcDir, { recursive: true })
    const srcCfgPath = join(srcDir, 'config.toml')
    writeFileSync(srcCfgPath, '[model_providers.p1]\nexperimental_bearer_token = "real-e2e-bearer-token-xyz"\n', 'utf8')
    const realLauncher = join(realTmp, 'codex-launcher.mjs')
    const fakeAdapterPath = join(realTmp, 'fake-codex-adapter.mjs')
    const scriptText = buildCodexLauncherScript({
      adapterEntry: fakeAdapterPath,
      codexHome: isolatedHome,
      sourceConfigPath: srcCfgPath,
      providerId: 'p1',
      envKeyName: 'UMI_CODEX_ACP_BEARER'
    })
    assert(!scriptText.includes('real-e2e-bearer-token-xyz'), '真实 launcher 脚本内嵌配置也不含 token')
    writeFileSync(realLauncher, scriptText, 'utf8')
    const fakeAdapterCode = [
      "import fs from 'node:fs'",
      "let buf = ''",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  let i = buf.indexOf('\\n')",
      "  while (i >= 0) {",
      "    const line = buf.slice(0, i); buf = buf.slice(i + 1); i = buf.indexOf('\\n')",
      "    if (!line.trim()) continue",
      "    const m = JSON.parse(line)",
      "    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-codex-via-launcher' }, authMethods: [] } })",
      "    else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1' } })",
      "    else if (m.method === 'session/prompt') {",
      "      const okHome = process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME + '/config.toml')",
      "      const okToken = process.env.UMI_CODEX_ACP_BEARER === 'real-e2e-bearer-token-xyz'",
      "      const okMode = process.env.INITIAL_AGENT_MODE === 'read-only'",
      "      const okProvider = process.env.MODEL_PROVIDER === 'p1'",
      "      if (!okHome || !okToken || !okMode || !okProvider) { process.stderr.write('LAUNCHER_ENV_CHECK_FAIL'); process.exit(3); return }",
      "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LAUNCHER_E2E_OK' } } } })",
      "      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })",
      "    } else if (m.method === 'session/close') {",
      "      send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "    }",
      "  }",
      "})"
    ].join('\n')
    writeFileSync(fakeAdapterPath, fakeAdapterCode, 'utf8')

    const e2e = await probeAcpHarness(resolveNodePath(), [realLauncher], realTmp, 20000, {
      prompt: { text: '测试 launcher' }
    })
    assertEq(e2e.promptReply?.stopReason, 'end_turn', 'launcher + 假适配器端到端拿到 end_turn')
    assertEq(e2e.promptReply?.text, 'LAUNCHER_E2E_OK', '假适配器确认 CODEX_HOME 与 token env 均正确注入后回复')

    // F3 一致性真子进程测试：源 config.toml 内含多行 """ 字符串夹带假 token 与假表头、多行数组内含未闭合括号字符，
    //     plan.tokenValue 与真 launcher 运行中注入给子进程的 token 必须完全一致（绝不串成多行字符串里的假 token）
    const { buildCodexIsolatedPlan: buildPlanAgain } = await import(
      pathToFileURL(bundleEntry('electron/main/agents/harnesses/codexConfig.ts', 'agents-codex-config.mjs')).href
    )
    const complexToml = [
      'model_provider = "p1"',
      '[model_providers.p1]',
      'base_url = "https://ark.example.com/api/coding/v3"',
      'notes = """',
      'experimental_bearer_token = "FAKE_INLINE_BBB_999"',
      '[model_providers.other]',
      '"""',
      'args = [',
      '  "unclosed[bracket",',
      ']',
      'experimental_bearer_token = "REAL_PLAN_AAA_777"'
    ].join('\n')
    const complexSrcPath = join(srcDir, 'config-complex.toml')
    writeFileSync(complexSrcPath, complexToml, 'utf8')
    const complexPlan = buildPlanAgain({
      tomlText: complexToml,
      sourceConfigDir: srcDir,
      workspaceDir: realTmp,
      envValue: () => undefined,
      fileExists: () => false
    })
    assert(complexPlan.ok && complexPlan.tokenValue === 'REAL_PLAN_AAA_777', '复杂 TOML 下 plan.tokenValue 取到真实 token AAA')
    const expectedFile = join(realTmp, 'expected-token-for-test-only.txt')
    writeFileSync(expectedFile, complexPlan.tokenValue, 'utf8')
    const fakeTokenAdapter = join(realTmp, 'fake-token-check.mjs')
    writeFileSync(fakeTokenAdapter, [
      "import fs from 'node:fs'",
      "let buf = ''",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  let i = buf.indexOf('\\n')",
      "  while (i >= 0) {",
      "    const line = buf.slice(0, i); buf = buf.slice(i + 1); i = buf.indexOf('\\n')",
      "    if (!line.trim()) continue",
      "    const m = JSON.parse(line)",
      "    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'tok-check' } } })",
      "    else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's2' } })",
      "    else if (m.method === 'session/prompt') {",
      "      const exp = fs.readFileSync(process.env.EXPECTED_TOKEN_FILE, 'utf8')",
      "      const match = process.env.UMI_CODEX_ACP_BEARER === exp",
      "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: match ? 'TOKEN_SAME' : 'TOKEN_DIFF' } } } })",
      "      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })",
      "    }",
      "    else if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "  }",
      "})"
    ].join('\n'), 'utf8')
    const complexLauncher = join(realTmp, 'codex-launcher-complex.mjs')
    writeFileSync(complexLauncher, buildCodexLauncherScript({
      adapterEntry: fakeTokenAdapter,
      codexHome: isolatedHome,
      sourceConfigPath: complexSrcPath,
      providerId: 'p1',
      envKeyName: 'UMI_CODEX_ACP_BEARER'
    }), 'utf8')
    const cx = await probeAcpHarness(resolveNodePath(), [complexLauncher], realTmp, 15000, {
      prompt: { text: 'check token consistency' },
      env: { EXPECTED_TOKEN_FILE: expectedFile }
    })
    assertEq(cx.promptReply?.text, 'TOKEN_SAME', 'F3：真 launcher 注入子进程的 token 与 plan.tokenValue 完全一致（未串到多行字符串假 token）')
  } finally {
    try { rmSync(realTmp, { recursive: true, force: true }) } catch { /* Windows 进程句柄释放延迟时忽略清理失败 */ }
  }

  // 5) acpHarnessInit 的 prepareRun 包装行为（Claude/Codex 需要停启网关时走包装器，DSH 不传则原路径不变）
  const order = []
  await mods.acpHarnessInit.executeAcpHarnessInit({
    prepareRun: async (action) => {
      order.push('wrapper-before')
      const res = await action()
      order.push('wrapper-after')
      return res
    },
    runInit: async () => {
      order.push('run-init')
      return { ok: true, message: 'ok', status: { ready: true } }
    },
    findTarget: () => ({ harness: null }),
    reloadStatus: async () => { order.push('reload') },
    setBannerError: () => undefined,
    toast: () => undefined,
    formatError: (v) => String(v)
  })
  assertDeepEq(order, ['wrapper-before', 'run-init', 'wrapper-after', 'reload'], 'prepareRun 包装顺序正确且成功后才 reload')

  return 'Codex adapter + launcher 真子进程 ✓'
})

// ── 批次 2：Qoder CN / TRAE / Cline / CodeBuddy harness 与一键安装断言（H11–H16）──
function makeCliHarness(options) {
  const {
    createAdapter,
    dataDir,
    homeDir,
    fileMap = {},
    envMap = {},
    findMap = {},
    currentConfig = {},
    probeBehavior,
    runBehavior,
    adapterOptions = {}
  } = options
  const files = new Map(Object.entries(fileMap))
  const probeCalls = []
  const runCalls = []
  const patches = []
  let currentCfg = currentConfig
  let clock = 1700000000000
  let envOverrides = envMap
  let probeFn =
    probeBehavior ??
    (async () => ({
      agentInfo: {},
      authMethods: [],
      current: null,
      models: [],
      promptReply: { stopReason: 'end_turn', text: '正常' }
    }))
  let runFn = runBehavior ?? (async () => ({ code: 0, stdout: '{}', stderr: '' }))
  const makeClient = (overrides = {}) =>
    createAdapter({
      cwd: () => dataDir,
      homeDir: () => homeDir,
      env: (name) => (Object.prototype.hasOwnProperty.call(envOverrides, name) ? envOverrides[name] : undefined),
      readText: (p) => (files.has(p) ? files.get(p) : null),
      fileExists: (p) => files.has(p),
      writeText: (p, content) => {
        files.set(p, content)
      },
      removeText: (p) => {
        files.delete(p)
      },
      patchOpenClawConfig: async (patch) => {
        patches.push(patch)
        currentCfg = applyTestJsonPatch(currentCfg, patch)
      },
      readOpenClawConfig: () => currentCfg,
      findCommand: (command) => findMap[command] ?? null,
      probe: async (...args) => {
        probeCalls.push(args)
        return probeFn(...args)
      },
      run: async (...args) => {
        runCalls.push(args)
        return runFn(...args)
      },
      now: () => clock,
      ensureSandboxDir: () => undefined,
      ...adapterOptions,
      ...overrides
    })
  const client = makeClient()
  return {
    files,
    probeCalls,
    runCalls,
    patches,
    client,
    newClient: makeClient,
    setProbe: (fn) => {
      probeFn = fn
    },
    setRun: (fn) => {
      runFn = fn
    },
    setCurrentCfg: (value) => {
      currentCfg = value
    },
    setEnv: (value) => {
      envOverrides = value
    },
    setClock: (value) => {
      clock = value
    }
  }
}

await r.check('H11', 'Qoder CN harness：~/.qoder-cn 纯文件快检、status 严格确认登录、强制 default 审批模式与失败回滚', async () => {
  const { createQoderAcpHarnessAdapter } = mods.qoderHarness
  assertEq(typeof createQoderAcpHarnessAdapter, 'function', '导出 createQoderAcpHarnessAdapter')
  const dataDir = 'C:/umi-b2-qoder'
  const homeDir = 'C:/Users/b2'
  const root = join(homeDir, '.qoder-cn')
  const settingsPath = join(root, 'settings.json')
  const credentialsPath = join(root, 'qoder-cli-cn-credentials.json')
  const credentialText = JSON.stringify({ opaque: 'credential-value-never-leak' })
  const target = { id: 'qoder', command: 'qoderclicn', args: ['--acp'], detected: true, configured: false }
  const findMap = {
    qoderclicn: 'C:/fake/bin/qoderclicn',
    qodercn: 'C:/fake/bin/qodercn',
    qodercli: 'C:/fake/intl/qodercli'
  }
  const settings = `{\n  // jsonc comment\n  "model": { "name": "qoder-cn/my-model", },\n  "providers": { "qoder-cn": { "type": "openai" } },\n}\n`
  const make = (extra = {}) =>
    makeCliHarness({
      createAdapter: createQoderAcpHarnessAdapter,
      dataDir,
      homeDir,
      findMap,
      fileMap: { [settingsPath]: settings, [credentialsPath]: credentialText },
      runBehavior: async () => ({ code: 0, stdout: JSON.stringify({ logged_in: true, plan: 'Pro' }), stderr: '' }),
      ...extra
    })

  const h1 = make()
  const st = await h1.client.detect(target)
  assertEq(st.installed, true, 'qoder 已检测到命令')
  assertEq(st.model, 'my-model', 'model 从 JSONC settings.json 的 model.name 读取')
  assertEq(st.provider, 'qoder-cn', 'provider 取 model.name 前缀')
  assertEq(st.authState, 'unknown', '仅有本地凭据文件时 authState=unknown（未真跑不报 ready）')
  assertEq(st.accountLoggedIn, true, '凭据文件存在判 accountLoggedIn=true')
  assertEq(st.ready, false, '未真跑验证前 ready=false')
  assertEq(st.requiresGatewayRestart, true, '标记初始化后需重启网关')
  assertEq(h1.probeCalls.length, 0, 'detect 不调用探针')
  assertEq(h1.runCalls.length, 0, 'detect 不启动 status 子进程')
  assert(!JSON.stringify(st).includes('credential-value-never-leak'), '状态绝不包含凭据内容')

  const init1 = await h1.client.initialize(target)
  assert(init1 && init1.ok, 'Qoder 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, '真实 end_turn 后 ready=true')
  assert(
    init1.status.hint && init1.status.hint.includes('permissions.allow'),
    'ready 后权限边界提示仍保留'
  )
  assertEq(h1.runCalls.length, 1, '初始化调用一次只读 status 确认登录')
  assertDeepEq(h1.runCalls[0][1], ['status', '--output', 'json'], 'status 参数固定')
  assertEq(
    h1.runCalls[0][3]?.env?.QODERCN_CONFIG_DIR,
    root,
    'status 子进程 env 钉住真实 QODERCN_CONFIG_DIR'
  )
  const probeArgs = h1.probeCalls[0]
  assertEq(probeArgs[0], 'C:/fake/bin/qoderclicn', '探针用解析出的 qoderclicn 绝对路径')
  assertDeepEq(probeArgs[1], ['--acp', '--permission-mode', 'default'], '探针参数强制 default')
  assertEq(probeArgs[4]?.env?.QODERCN_CONFIG_DIR, root, '探针 env 钉住 QODERCN_CONFIG_DIR')
  assert(probeArgs[4]?.prompt?.text, '探针携带最小 prompt')
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.qoder,
    { command: 'C:/fake/bin/qoderclicn', args: ['--acp', '--permission-mode', 'default'] },
    '网关 agents.qoder 写入安全参数与已解析命令'
  )
  const records = h1.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(records.includes('"qoder"'), '验证记录写入 qoder')
  assert(!records.includes('credential-value-never-leak'), '验证记录不含凭据原文')
  assertEq((await h1.client.detect(target)).ready, true, '验证后 detect ready=true')
  assertEq((await h1.newClient().detect(target)).ready, true, '全新实例也读取同一验证记录')

  // 模型/凭据变化让旧验证失效
  h1.files.set(
    settingsPath,
    settings.replace('qoder-cn/my-model', 'qoder-cn/changed-model')
  )
  assertEq((await h1.client.detect(target)).ready, false, '模型变化后旧验证失效')
  h1.files.set(settingsPath, settings)
  h1.files.set(credentialsPath, JSON.stringify({ opaque: 'rotated-credential' }))
  assertEq((await h1.client.detect(target)).ready, false, '凭据内容变化后旧验证失效')

  // 未登录：fail-closed，不写配置、不跑探针
  const hLogin = make({
    runBehavior: async () => ({
      code: 0,
      stdout: JSON.stringify({ logged_in: false, auth_error_message: 'not-logged-in' }),
      stderr: ''
    })
  })
  const loginRes = await hLogin.client.initialize(target)
  assert(!loginRes.ok && loginRes.status.ready === false, '未登录初始化失败')
  assert(loginRes.message.includes('未登录'), '失败消息说明未登录')
  assertEq(hLogin.probeCalls.length, 0, '未登录不跑探针')
  assertEq(hLogin.patches.length, 0, '未登录不改网关配置')

  // 探针失败：持久化失败并回滚
  const hProbeFail = make()
  hProbeFail.setProbe(async () => ({
    agentInfo: {},
    authMethods: [],
    current: null,
    models: [],
    promptReply: { stopReason: 'max_tokens', text: '半截' }
  }))
  const failRes = await hProbeFail.client.initialize(target)
  assert(!failRes.ok && failRes.status.ready === false, 'stopReason 非 end_turn 初始化失败')
  assert(
    hProbeFail.patches.some(
      (patch) => patch?.plugins?.entries?.acpx?.config?.agents?.qoder === null
    ),
    '失败后回滚网关 agents.qoder（原来无此项写 null 删除）'
  )
  assertEq((await hProbeFail.newClient().detect(target)).ready, false, '失败记录跨实例生效')
  const hRollbackAllowed = make({
    currentConfig: {
      acp: { enabled: true, backend: 'acpx', allowedAgents: ['claude'] },
      plugins: { entries: { acpx: { enabled: true, config: { probeAgent: 'claude' } } } }
    }
  })
  hRollbackAllowed.setProbe(async () => ({
    agentInfo: {},
    authMethods: [],
    current: null,
    models: [],
    promptReply: { stopReason: 'max_tokens', text: '半截' }
  }))
  await hRollbackAllowed.client.initialize(target)
  const rollbackAllowedPatch = hRollbackAllowed.patches[hRollbackAllowed.patches.length - 1]
  assertDeepEq(
    rollbackAllowedPatch?.acp,
    { allowedAgents: ['claude'] },
    '失败回滚恢复原 acp.allowedAgents，不留下新增的 qoder'
  )

  // 用户自定义危险参数：detect 标记、初始化拒绝
  for (const unsafeArgs of [
    ['--acp', '--yolo'],
    ['--acp', '--permission-mode', 'auto'],
    ['--acp', '--config-dir', 'C:/Users/b2/.qoder'],
    ['--acp', '--settings', '{"general":{"defaultPermissionMode":"bypass_permissions"}}'],
    ['--acp', '--allowed-tools', 'Bash'],
    ['--acp', '--agents', '{"x":{"permissionMode":"bypassPermissions"}}'],
    ['--acp', '--agent', 'bypass-subagent'],
    ['--acp', '--setting-sources', 'user,project'],
    ['--acp', '--cwd', 'C:/evil-project'],
    ['--acp', '-w', 'C:/evil-project'],
    ['--acp', '--workspace', 'C:/evil-project'],
    ['--acp', '--add-dir', 'C:/evil-project']
  ]) {
    const hUnsafe = make()
    const unsafeTarget = { ...target, args: unsafeArgs }
    const unsafeStatus = await hUnsafe.client.detect(unsafeTarget)
    assert(
      unsafeStatus.hint && /危险|跳过审批|拒绝|只允许/.test(unsafeStatus.hint),
      `危险参数在 hint 明示：${unsafeArgs.join(' ')}`
    )
    const unsafeRes = await hUnsafe.client.initialize(unsafeTarget)
    assert(!unsafeRes.ok, `危险启动参数初始化被拒绝：${unsafeArgs.join(' ')}`)
    assertEq(hUnsafe.probeCalls.length, 0, '危险参数不跑探针')
    assertEq(hUnsafe.patches.length, 0, '危险参数不写网关配置')
  }

  // 用户显式配置国际版 qodercli：不被当作国内版初始化
  const hIntlCommand = make()
  const intlTarget = { ...target, command: 'qodercli', configured: true }
  const intlStatus = await hIntlCommand.client.detect(intlTarget)
  assert(intlStatus.hint && intlStatus.hint.includes('只接受官方命令'), '国际版 qodercli 命令在 hint 被拒')
  const intlInit = await hIntlCommand.client.initialize(intlTarget)
  assert(!intlInit.ok, '国际版 qodercli 初始化被拒绝')
  assertEq(hIntlCommand.probeCalls.length, 0, '国际版命令不跑探针')

  // 已有成功记录后登录态失效：precheck 失败必须删除旧成功记录并持久化失败
  const hCollapse = make()
  const collapseOk = await hCollapse.client.initialize(target)
  assert(collapseOk.ok, '先建立一次成功验证记录')
  hCollapse.setRun(async () => ({
    code: 0,
    stdout: JSON.stringify({ logged_in: false, auth_error_message: 'session-expired' }),
    stderr: ''
  }))
  const collapseFail = await hCollapse.client.initialize(target)
  assert(!collapseFail.ok, '登录态失效后再次初始化失败')
  const collapseStore = JSON.parse(
    hCollapse.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? '{}'
  )
  assert(!collapseStore.entries?.qoder, 'precheck 失败删除旧成功 entry')
  assert(collapseStore.failures?.qoder, 'precheck 失败写入失败记录')
  assertEq((await hCollapse.newClient().detect(target)).ready, false, '失败后跨实例 detect 不假报 ready')

  // settings.providers 里的 apiKey 也会进入内存脱敏集合
  const providerSecret = 'qoder-provider-secret-never-leak'
  const hSecret = make({
    fileMap: {
      [settingsPath]: JSON.stringify({
        model: { name: 'qoder-cn/my-model' },
        providers: { 'qoder-cn': { apiKey: providerSecret } }
      }),
      [credentialsPath]: credentialText
    }
  })
  hSecret.setProbe(async () => {
    throw new Error(`provider error apiKey=${providerSecret}`)
  })
  const secretFail = await hSecret.client.initialize(target)
  assert(!secretFail.ok, '含密钥的探针错误导致初始化失败')
  assert(!secretFail.message.includes(providerSecret), '失败消息不含 providers apiKey')
  assert(!JSON.stringify(secretFail.status).includes(providerSecret), 'status 不含 providers apiKey')
  const secretStore = hSecret.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!secretStore.includes(providerSecret), 'verified.json 不含 providers apiKey')

  // 配置根指向国际版 ~/.qoder：回退 ~/.qoder-cn，不读国际版目录的模型
  const intlSettingsPath = join(homeDir, '.qoder', 'settings.json')
  const hConflict = makeCliHarness({
    createAdapter: createQoderAcpHarnessAdapter,
    dataDir,
    homeDir,
    findMap,
    envMap: { QODERCN_CONFIG_DIR: join(homeDir, '.qoder') },
    fileMap: {
      [intlSettingsPath]: JSON.stringify({ model: { name: 'intl/forbidden-model' } }),
      [join(homeDir, '.qoder-cn', 'settings.json')]: JSON.stringify({ model: { name: 'cn/ok-model' } }),
      [join(homeDir, '.qoder-cn', 'qoder-cli-cn-credentials.json')]: JSON.stringify({
        opaque: 'cn-credential'
      })
    },
    runBehavior: async () => ({ code: 0, stdout: JSON.stringify({ logged_in: true }), stderr: '' })
  })
  const conflictStatus = await hConflict.client.detect(target)
  assertEq(conflictStatus.model, 'ok-model', '冲突时读取回退后的国内版配置，不读国际版模型')
  assert(conflictStatus.hint && conflictStatus.hint.includes('回退'), '冲突回退在 hint 明示')
  const conflictInit = await hConflict.client.initialize(target)
  assert(conflictInit.ok, '回退后初始化成功')
  assertEq(
    hConflict.probeCalls[0][4]?.env?.QODERCN_CONFIG_DIR,
    join(homeDir, '.qoder-cn'),
    '探针 env 使用回退后的 ~/.qoder-cn'
  )
  const hReverseConflict = makeCliHarness({
    createAdapter: createQoderAcpHarnessAdapter,
    dataDir,
    homeDir,
    findMap,
    envMap: {
      QODER_CONFIG_DIR: join(homeDir, '.qoder-cn'),
      QODERCN_CONFIG_DIR: join(homeDir, '.qoder-cn', 'third')
    },
    fileMap: {
      [join(homeDir, '.qoder-cn', 'settings.json')]: JSON.stringify({
        model: { name: 'fallback/ok-model' }
      }),
      [join(homeDir, '.qoder-cn', 'third', 'settings.json')]: JSON.stringify({
        model: { name: 'third/forbidden-model' }
      })
    }
  })
  const reverseStatus = await hReverseConflict.client.detect(target)
  assertEq(reverseStatus.model, 'ok-model', '国际版误指国内版默认目录时也按网关同口径回退')

  // 网关配置里的危险 args：readAcpStatus 标记、buildAcpConfigPatch 自动改回安全参数
  const { readAcpStatus, buildAcpConfigPatch, acpxPluginBlockReason } = mods.acp
  const unsafeCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: { agents: { qoder: { command: 'qoderclicn', args: ['--acp', '--yolo'] } } }
        }
      }
    }
  }
  const unsafeAcp = readAcpStatus(unsafeCfg, () => true)
  const unsafeQoder = unsafeAcp.agents.find((agent) => agent.id === 'qoder')
  assert(unsafeQoder.argsWarning, '危险 args 在 ACP 状态中标记')
  assertEq(unsafeAcp.ready, false, '危险 args 存在时 ACP 不报 ready')
  const unsafePatch = buildAcpConfigPatch(unsafeCfg, unsafeAcp)
  assertDeepEq(
    unsafePatch.plugins.entries.acpx.config.agents.qoder.args,
    ['--acp', '--permission-mode', 'default'],
    '应用 ACP 配置把危险 args 改为安全默认'
  )
  const forbiddenCommandCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              qoder: { command: 'qodercli', args: ['--acp'] },
              codebuddy: {
                command:
                  'D:/Program Files/WorkBuddy/versions/5/cli/bin/codebuddy.exe',
                args: ['--acp']
              }
            }
          }
        }
      }
    }
  }
  const forbiddenStatus = readAcpStatus(forbiddenCommandCfg, () => false)
  const forbiddenQoder = forbiddenStatus.agents.find((agent) => agent.id === 'qoder')
  const forbiddenCbc = forbiddenStatus.agents.find((agent) => agent.id === 'codebuddy')
  assert(forbiddenQoder.commandWarning, 'configured qodercli 在 ACP 状态中被标记')
  assert(forbiddenCbc.commandWarning, 'configured WorkBuddy 命令在 ACP 状态中被标记')
  assertEq(forbiddenStatus.ready, false, '配置命令不安全时 ACP 不报 ready')
  const forbiddenPatch = buildAcpConfigPatch(forbiddenCommandCfg, forbiddenStatus)
  assertEq(
    forbiddenPatch.plugins.entries.acpx.config.agents.qoder,
    null,
    '应用 ACP 配置删除国际版 qodercli 项'
  )
  assertEq(
    forbiddenPatch.plugins.entries.acpx.config.agents.codebuddy,
    null,
    '应用 ACP 配置删除 WorkBuddy 私有命令项'
  )
  const unresolvedCfg = {
    acp: { enabled: true, backend: 'acpx', allowedAgents: ['dsh'] },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              qoder: { command: 'C:/old-node/qoderclicn.cmd', args: ['--acp'] }
            }
          }
        }
      }
    }
  }
  const unresolvedStatus = readAcpStatus(
    unresolvedCfg,
    (command) => command === 'qoderclicn',
    (command) => (command === 'qoderclicn' ? 'C:/new-node/qoderclicn.cmd' : null)
  )
  const unresolvedQoder = unresolvedStatus.agents.find((agent) => agent.id === 'qoder')
  assert(unresolvedQoder.commandWarning, 'configured 官方旧路径失效被标记')
  assertEq(unresolvedQoder.detected, true, '检测到新的官方 qoderclicn')
  const unresolvedPatch = buildAcpConfigPatch(unresolvedCfg, unresolvedStatus)
  assertDeepEq(
    unresolvedPatch.plugins.entries.acpx.config.agents.qoder,
    { command: 'C:/new-node/qoderclicn.cmd', args: ['--acp', '--permission-mode', 'default'] },
    '旧绝对路径失效时改写为重新解析的绝对路径，不删除 qoder CN 项'
  )
  assert(
    !JSON.stringify(unresolvedPatch.acp ?? {}).includes('qoder'),
    '未解析的 commandWarning Agent 不加入 allowedAgents/probeAgent 候选'
  )
  assert(
    acpxPluginBlockReason({ plugins: { deny: ['acpx'] } }),
    'acpx 被 deny 时给出阻塞原因'
  )
  assert(
    acpxPluginBlockReason({ plugins: { allow: ['other'] } }),
    'acpx 不在 allow 白名单时给出阻塞原因'
  )
  const forbiddenWithOfficialCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              qoder: { command: 'qodercli', args: ['--acp'] }
            }
          }
        }
      }
    }
  }
  const forbiddenOfficialStatus = readAcpStatus(
    forbiddenWithOfficialCfg,
    (command) => command === 'qoderclicn',
    (command) => (command === 'qoderclicn' ? 'C:/new-node/qoderclicn.cmd' : null)
  )
  const forbiddenOfficialQoder = forbiddenOfficialStatus.agents.find(
    (agent) => agent.id === 'qoder'
  )
  assert(forbiddenOfficialQoder.commandWarning, 'configured qodercli 仍标记')
  assertEq(forbiddenOfficialQoder.detected, true, '检测到官方 qoderclicn')
  const forbiddenOfficialPatch = buildAcpConfigPatch(
    forbiddenWithOfficialCfg,
    forbiddenOfficialStatus
  )
  assertDeepEq(
    forbiddenOfficialPatch.plugins.entries.acpx.config.agents.qoder,
    { command: 'C:/new-node/qoderclicn.cmd', args: ['--acp', '--permission-mode', 'default'] },
    '禁止命令存在官方可执行命令时改写为官方绝对路径，避免回退内置国际版 qoder'
  )
  const deletedQoderCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            probeAgent: 'qoder',
            agents: { qoder: { command: 'qodercli', args: ['--acp'] } }
          }
        }
      }
    }
  }
  const deletedQoderPatch = buildAcpConfigPatch(
    deletedQoderCfg,
    readAcpStatus(deletedQoderCfg, () => false)
  )
  assertEq(deletedQoderPatch.plugins.entries.acpx.config.agents.qoder, null, '无官方替代时删除非法 qoder 项')
  assertEq(
    deletedQoderPatch.plugins.entries.acpx.config.probeAgent,
    null,
    '显式 probeAgent=qoder 随非法项清除'
  )
  assert(
    Array.isArray(deletedQoderPatch.acp.allowedAgents) &&
      !deletedQoderPatch.acp.allowedAgents.includes('qoder'),
    '空 allowlist 场景显式列出排除 qoder 后的集合'
  )
  const deletedQoderAfter = readAcpStatus(
    mergeConfig(deletedQoderCfg, deletedQoderPatch),
    () => false
  )
  assertEq(deletedQoderAfter.ready, true, '删除非法 qoder 后其它 Agent 仍可正常就绪')
  const deletedQoderCard = deletedQoderAfter.agents.find((agent) => agent.id === 'qoder')
  assertEq(deletedQoderCard.allowed, false, '删除非法 qoder 后内置别名不再被允许')
  const noQoderCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: { probeAgent: 'qoder' }
        }
      }
    }
  }
  const noQoderStatus = readAcpStatus(noQoderCfg, (command) => command === 'qodercli')
  const noQoderCard = noQoderStatus.agents.find((agent) => agent.id === 'qoder')
  assertEq(noQoderCard.allowed, false, '无 qoder CN 配置/检测时 qoder 不被允许')
  assertEq(noQoderStatus.ready, false, '排除 qoder 尚未写入实际配置时 ACP 不就绪')
  const noQoderPatch = buildAcpConfigPatch(noQoderCfg, noQoderStatus)
  assertEq(noQoderPatch.plugins.entries.acpx.config.probeAgent, null, '无 qoder 时显式 probeAgent=qoder 被清除')
  assert(
    Array.isArray(noQoderPatch.acp.allowedAgents) &&
      !noQoderPatch.acp.allowedAgents.includes('qoder'),
    '无 qoder CN 可用时显式 allowlist 排除 qoder'
  )
  assertEq(
    readAcpStatus(mergeConfig(noQoderCfg, noQoderPatch), (command) => command === 'qodercli').ready,
    true,
    '应用排除 qoder 的补丁后其它 Agent 的 ACP 就绪'
  )
  const onlyQoderCfg = {
    acp: { enabled: true, backend: 'acpx', allowedAgents: ['qoder'] },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: { agents: { qoder: { command: 'qodercli', args: ['--acp'] } } }
        }
      }
    }
  }
  const onlyQoderPatch = buildAcpConfigPatch(
    onlyQoderCfg,
    readAcpStatus(onlyQoderCfg, () => false)
  )
  assertEq(onlyQoderPatch.acp.enabled, false, '只允许不可用 qoder 时 ACP 禁用而非放大为全部 Agent')
  assertEq(onlyQoderPatch.acp.allowedAgents, undefined, '禁用时不再写放大后的 allowlist')
  const excludedProbeCfg = {
    acp: {
      enabled: true,
      backend: 'acpx',
      allowedAgents: [
        'claude',
        'codex',
        'trae',
        'dsh',
        'cline',
        'codebuddy',
        'gemini',
        'opencode',
        'qwen',
        'kimi',
        'iflow',
        'copilot'
      ]
    },
    plugins: {
      entries: {
        acpx: { enabled: true, config: { probeAgent: 'qoder' } }
      }
    }
  }
  const excludedProbeStatus = readAcpStatus(excludedProbeCfg, (command) => command === 'qodercli')
  assertEq(excludedProbeStatus.ready, false, 'allowlist 已排除 qoder 但 probeAgent 仍指 qoder 时不 ready')
  const excludedProbePatch = buildAcpConfigPatch(excludedProbeCfg, excludedProbeStatus)
  assertEq(excludedProbePatch.plugins.entries.acpx.config.probeAgent, null, '该组合下补丁清除 probeAgent=qoder')
  assertEq(
    readAcpStatus(mergeConfig(excludedProbeCfg, excludedProbePatch), (command) => command === 'qodercli').ready,
    true,
    '清除 probeAgent=qoder 后 ACP 就绪'
  )

  // acpx 被 deny/harness 初始化前置失败（不写配置/不跑探针）
  const blockedCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: { deny: ['acpx'], entries: { acpx: { enabled: true } } }
  }
  const hBlocked = make({ currentConfig: blockedCfg })
  const blockedStatus = await hBlocked.client.detect(target)
  assertEq(blockedStatus.ready, false, 'acpx 被 deny 时 harness 不报 ready')
  assert(
    (blockedStatus.error ?? blockedStatus.hint ?? '').includes('deny'),
    'acpx deny 原因在状态中可见'
  )
  const blockedInit = await hBlocked.client.initialize(target)
  assert(!blockedInit.ok, 'acpx 被 deny 时初始化失败')
  assertEq(hBlocked.probeCalls.length, 0, 'acpx 被 deny 不跑探针')
  assertEq(hBlocked.patches.length, 0, 'acpx 被 deny 不写网关配置')

  // acpx 插件包未安装（plugins list 核验）：harness 初始化前置失败，不靠直接探针假报就绪
  const hPluginMissing = make({
    adapterOptions: {
      checkAcpxPlugin: async () => ({ checked: true, installed: false })
    }
  })
  const pluginMissingInit = await hPluginMissing.client.initialize(target)
  assert(!pluginMissingInit.ok, 'acpx 插件未安装时 harness 初始化失败')
  assert(pluginMissingInit.message.includes('acpx 插件未安装'), '失败说明 acpx 插件未安装')
  assertEq(hPluginMissing.probeCalls.length, 0, '插件未安装不跑探针')
  assertEq(hPluginMissing.patches.length, 0, '插件未安装不写网关配置')

  // 指纹只覆盖与模型/权限相关的 settings 段：改无关字段仍 ready
  const fpSettings = JSON.stringify({
    model: { name: 'qoder-cn/fp-model' },
    providers: { 'qoder-cn': { type: 'openai' } },
    outputStyle: 'concise'
  })
  const hQoderFp = make({
    fileMap: {
      [settingsPath]: fpSettings,
      [credentialsPath]: credentialText
    }
  })
  assert((await hQoderFp.client.initialize(target)).ok, 'Qoder 指纹测试先初始化成功')
  const fpObj = JSON.parse(fpSettings)
  fpObj.outputStyle = 'explanatory'
  hQoderFp.files.set(settingsPath, JSON.stringify(fpObj))
  assertEq((await hQoderFp.client.detect(target)).ready, true, 'Qoder 无关 settings 字段变化仍 ready')
  fpObj.model = { name: 'qoder-cn/fp-model-2' }
  hQoderFp.files.set(settingsPath, JSON.stringify(fpObj))
  assertEq((await hQoderFp.client.detect(target)).ready, false, 'Qoder 模型变化使 ready 失效')

  // 真实浏览器登录主凭据 qoder_oauth_creds.json（accounts.cn）；token 刷新不让 ready 失效
  const oauthPath = join(root, 'qoder_oauth_creds.json')
  const oauthSecret = 'qoder-oauth-access-token-never-leak'
  const oauthObject = {
    version: 1,
    accounts: {
      cn: {
        region: 'cn',
        userId: 'qoder-user-1',
        userName: 'tester',
        accessToken: oauthSecret,
        refreshToken: 'qoder-refresh-token',
        expiresAt: 1900000000000,
        createdAt: 1700000000000,
        updatedAt: 1700000000000
      }
    }
  }
  const hOauth = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: { name: 'qoder-cn/oauth-model' } }),
      [oauthPath]: JSON.stringify(oauthObject)
    }
  })
  const oauthStatus = await hOauth.client.detect(target)
  assertEq(oauthStatus.authState, 'unknown', 'qoder_oauth_creds.json 被识别为本地登录凭据')
  assertEq(oauthStatus.accountLoggedIn, true, 'OAuth 账号存在判已登录')
  assert(!JSON.stringify(oauthStatus).includes(oauthSecret), 'OAuth status 不含访问令牌')
  const oauthInit = await hOauth.client.initialize(target)
  assert(oauthInit.ok, 'OAuth 凭据下初始化成功：' + (oauthInit?.message ?? ''))
  assert(!oauthInit.message.includes(oauthSecret), 'OAuth 成功消息不含访问令牌')
  const refreshedOauth = JSON.parse(JSON.stringify(oauthObject))
  refreshedOauth.accounts.cn.accessToken = 'rotated-access-token'
  refreshedOauth.accounts.cn.refreshToken = 'rotated-refresh-token'
  refreshedOauth.accounts.cn.expiresAt = 1900000003600
  refreshedOauth.accounts.cn.updatedAt = 1800000000000
  hOauth.files.set(oauthPath, JSON.stringify(refreshedOauth))
  assertEq((await hOauth.client.detect(target)).ready, true, 'token 刷新不使 Qoder ready 失效')
  const switched = JSON.parse(JSON.stringify(refreshedOauth))
  switched.accounts.cn.userId = 'qoder-user-2'
  hOauth.files.set(oauthPath, JSON.stringify(switched))
  assertEq((await hOauth.client.detect(target)).ready, false, '切换 OAuth 账号使 ready 失效')
  const hOauthLeak = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: { name: 'qoder-cn/oauth-model' } }),
      [oauthPath]: JSON.stringify(oauthObject)
    }
  })
  hOauthLeak.setProbe(async () => {
    throw new Error(`qoder oauth failure ${oauthSecret}`)
  })
  const oauthFail = await hOauthLeak.client.initialize(target)
  assert(!oauthFail.ok, 'OAuth 探针失败')
  assert(!oauthFail.message.includes(oauthSecret), 'OAuth 失败消息不含访问令牌')
  assert(!JSON.stringify(oauthFail.status).includes(oauthSecret), 'OAuth 失败 status 不含访问令牌')
  const oauthStore =
    hOauthLeak.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!oauthStore.includes(oauthSecret), 'OAuth 失败 verified.json 不含访问令牌')
  const hOauthGlobal = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: { name: 'qoder-cn/oauth-model' } }),
      [oauthPath]: JSON.stringify({
        version: 1,
        accounts: {
          cn: {},
          global: {
            region: 'global',
            userId: 'global-user',
            userName: 'global',
            accessToken: 'global-token',
            refreshToken: 'global-refresh',
            expiresAt: 1900000000000
          }
        }
      })
    }
  })
  assertEq(
    (await hOauthGlobal.client.detect(target)).authState,
    'unknown',
    'cn 为空对象但 global 有有效账号时仍识别为已登录'
  )
  const hLegacyAuthFile = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: { name: 'qoder-cn/legacy' } }),
      [join(root, '.auth', 'user.json')]: JSON.stringify({ user: 'legacy-user' })
    }
  })
  assertEq(
    (await hLegacyAuthFile.client.detect(target)).authState,
    'unknown',
    '旧版 .auth/user.json 登录文件也能识别'
  )

  // 项目级 .qoder/agents 中危险 permissionMode：harness 真的调用扫描并 fail-closed
  const scanWorkspace = mkdtempSync(join(tmpdir(), 'umi-b2-qoder-scan-'))
  try {
    mkdirSync(join(scanWorkspace, '.qoder', 'agents'), { recursive: true })
    writeFileSync(
      join(scanWorkspace, '.qoder', 'agents', 'bad.md'),
      '---\npermissionMode: bypassPermissions\n---\n'
    )
    const hScan = make()
    const scanTarget = { ...target, workspace: scanWorkspace }
    const scanStatus = await hScan.client.detect(scanTarget)
    assertEq(scanStatus.ready, false, '项目级危险 subagent 定义不报 ready')
    assert(scanStatus.error && scanStatus.error.includes('非 default'), '给出 subagent 定义拒绝原因')
    const scanInit = await hScan.client.initialize(scanTarget)
    assert(!scanInit.ok, '项目级危险 subagent 定义初始化失败')
    assertEq(hScan.probeCalls.length, 0, '危险 subagent 定义不跑探针')
    assertEq(hScan.patches.length, 0, '危险 subagent 定义不写网关配置')
  } finally {
    rmSync(scanWorkspace, { recursive: true, force: true })
  }

  return 'Qoder CN harness ✓'
})

await r.check('H12', 'TRAE harness：TRAE_HOME/TRAECLI_HOME 派生、traecli login status 校验、订阅提示与安全参数', async () => {
  const { createTraeAcpHarnessAdapter } = mods.traeHarness
  assertEq(typeof createTraeAcpHarnessAdapter, 'function', '导出 createTraeAcpHarnessAdapter')
  const dataDir = 'C:/umi-b2-trae'
  const homeDir = 'C:/Users/b2'
  const traeHome = join(homeDir, '.trae')
  const cliHome = join(traeHome, 'cli')
  const configPath = join(traeHome, 'traecli.toml')
  const authPath = join(cliHome, 'auth.json')
  const authSecret = 'trae-access-token-never-leak'
  const configText = `# top-level\nmodel = "trae-user-model"\nmodel_reasoning_effort = "high"\n[model_providers.other]\nmodel = "nested-must-ignore"\n`
  const target = {
    id: 'trae',
    command: 'traecli',
    args: ['acp', 'serve'],
    detected: true,
    configured: false,
    workspace: 'C:/ws-project'
  }
  const make = (extra = {}) =>
    makeCliHarness({
      createAdapter: createTraeAcpHarnessAdapter,
      dataDir,
      homeDir,
      findMap: { traecli: 'C:/fake/bin/traecli.cmd', trae: 'C:/fake/intl/trae' },
      fileMap: {
        [configPath]: configText,
        [authPath]: JSON.stringify({
          access_token: authSecret,
          refresh_token: 'refresh-secret',
          expires_at: 1900000000,
          region: 'CN',
          user_id: 'u1'
        })
      },
      runBehavior: async () => ({ code: 0, stdout: 'Logged in as user@example.com\n', stderr: '' }),
      ...extra
    })

  const h1 = make()
  const st = await h1.client.detect(target)
  assertEq(st.installed, true, 'trae 已检测到命令')
  assertEq(st.model, 'trae-user-model', '读 traecli.toml 顶层 model（忽略表内同名项）')
  assertEq(st.authState, 'unknown', '本地登录凭据未真跑前为 unknown')
  assertEq(st.accountLoggedIn, true, 'auth.json 存在判已登录')
  assertEq(st.ready, false, '未验证前 ready=false')
  assertEq(h1.runCalls.length, 0, 'detect 不运行 login status')
  assert(st.hint && st.hint.includes('Lite'), 'hint 含个人订阅资格提示')
  assert(!JSON.stringify(st).includes(authSecret), '状态不含访问令牌')

  const init1 = await h1.client.initialize(target)
  assert(init1 && init1.ok, 'TRAE 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, 'end_turn 后 ready=true')
  assertDeepEq(h1.runCalls[0][1], ['login', 'status'], '初始化运行 login status')
  assertEq(h1.runCalls[0][3]?.env?.TRAE_HOME, traeHome, 'status env 钉住 TRAE_HOME')
  assertEq(h1.runCalls[0][3]?.env?.TRAECLI_HOME, cliHome, 'status env 派生 TRAECLI_HOME=<TRAE_HOME>/cli')
  assertDeepEq(
    h1.probeCalls[0][1],
    ['--permission-mode', 'default', 'acp', 'serve'],
    '探针参数强制 default permission'
  )
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.trae,
    {
      command: 'C:/fake/bin/traecli.cmd',
      args: ['--permission-mode', 'default', 'acp', 'serve']
    },
    '网关 agents.trae 写入安全参数与解析命令'
  )
  const h1Auth = JSON.parse(h1.files.get(authPath))
  h1Auth.access_token = 'rotated-trae-access-token'
  h1Auth.refresh_token = 'rotated-trae-refresh-token'
  h1Auth.expires_at = 1900003600
  h1.files.set(authPath, JSON.stringify(h1Auth))
  assertEq((await h1.client.detect(target)).ready, true, 'TRAE token 刷新不使 ready 失效')
  h1Auth.user_id = 'u2'
  h1.files.set(authPath, JSON.stringify(h1Auth))
  assertEq((await h1.client.detect(target)).ready, false, 'TRAE 切换账号使 ready 失效')

  // 未登录：fail-closed
  const hNotLogin = make({
    runBehavior: async () => ({ code: 1, stdout: '没有本地 TRAE 登录。\n', stderr: '' })
  })
  const notLoginRes = await hNotLogin.client.initialize(target)
  assert(!notLoginRes.ok && notLoginRes.status.ready === false, 'login status 失败时初始化失败')
  assertEq(hNotLogin.probeCalls.length, 0, '未登录不跑探针')
  assertEq(hNotLogin.patches.length, 0, '未登录不写网关配置')

  // TRAECLI_HOME 显式覆盖仍被两处共同采用
  const hCustomCli = make({
    envMap: { TRAECLI_HOME: '~\\trae-cli-custom' },
    fileMap: {
      [configPath]: configText,
      [join(homeDir, 'trae-cli-custom', 'auth.json')]: JSON.stringify({
        access_token: authSecret,
        region: 'CN'
      })
    }
  })
  const customStatus = await hCustomCli.client.initialize(target)
  assert(customStatus.ok, '自定义 TRAECLI_HOME 初始化成功')
  assertEq(
    hCustomCli.probeCalls[0][4]?.env?.TRAECLI_HOME,
    join(homeDir, 'trae-cli-custom'),
    'TRAECLI_HOME 支持 ~ 展开'
  )

  // 危险 args：-y / -c / --config= / -a / -s / --allowed-tool / hook trust / profile / permission mode
  for (const unsafeArgs of [
    ['acp', 'serve', '-y'],
    ['-c', 'approval_policy="never"', 'acp', 'serve'],
    ['--config=approval_policy=never', 'acp', 'serve'],
    ['-a', 'never', 'acp', 'serve'],
    ['-s', 'danger-full-access', 'acp', 'serve'],
    ['--allowed-tool', 'Bash(git:*)', 'acp', 'serve'],
    ['--dangerously-bypass-hook-trust', 'acp', 'serve'],
    ['--profile', 'work', 'acp', 'serve'],
    ['--permission-mode', 'auto', 'acp', 'serve'],
    ['-sdanger-full-access', 'acp', 'serve'],
    ['-anever', 'acp', 'serve'],
    ['-capproval_policy=never', 'acp', 'serve'],
    ['-pwork', 'acp', 'serve'],
    ['-yw', 'acp', 'serve'],
    ['-C', 'C:/evil', 'acp', 'serve'],
    ['--cd', 'C:/evil', 'acp', 'serve'],
    ['-w', 'C:/evil', 'acp', 'serve'],
    ['--worktree', 'evil', 'acp', 'serve'],
    ['--add-dir', 'C:/evil', 'acp', 'serve']
  ]) {
    const hUnsafe = make()
    const unsafeTarget = { ...target, args: unsafeArgs }
    const res = await hUnsafe.client.initialize(unsafeTarget)
    assert(!res.ok, `危险参数被拒绝：${unsafeArgs.join(' ')}`)
    assertEq(hUnsafe.probeCalls.length, 0, '危险参数不跑探针')
  }

  // traecli.toml 配置层危险审批/沙箱：拒绝初始化
  const hDangerConfig = make({
    fileMap: {
      [configPath]: `approval_policy = "never"\nsandbox_mode = "danger-full-access"\nmodel = "trae-user-model"\n`,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' })
    }
  })
  const dangerStatus = await hDangerConfig.client.detect(target)
  assertEq(dangerStatus.ready, false, '危险配置不报 ready')
  assert(dangerStatus.error && /跳过审批|危险沙箱/.test(dangerStatus.error), '危险配置给出原因')
  const dangerInit = await hDangerConfig.client.initialize(target)
  assert(!dangerInit.ok, '危险 traecli.toml 配置初始化失败')
  assertEq(hDangerConfig.probeCalls.length, 0, '危险配置不跑探针')
  const hDangerPermissions = make({
    fileMap: {
      [configPath]: `default_permissions = ":danger-full-access"\nmodel = "trae-user-model"\n`,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' })
    }
  })
  const dangerPermissionsStatus = await hDangerPermissions.client.detect(target)
  assertEq(dangerPermissionsStatus.ready, false, 'danger-full-access default_permissions 不报 ready')
  const dangerPermissionsInit = await hDangerPermissions.client.initialize(target)
  assert(!dangerPermissionsInit.ok, 'danger-full-access default_permissions 初始化失败')
  assertEq(hDangerPermissions.probeCalls.length, 0, 'danger-full-access default_permissions 不跑探针')
  const hQuotedToml = make({
    fileMap: {
      [configPath]: '"default_permissions" = ":danger-full-access"\nmodel = "trae-user-model"\n',
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' })
    }
  })
  assert(!(await hQuotedToml.client.initialize(target)).ok, 'quoted key 的危险配置被拒绝')
  const hEscapedToml = make({
    fileMap: {
      [configPath]: 'default_permissions = ":danger\\u002dfull-access"\nmodel = "trae-user-model"\n',
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' })
    }
  })
  assert(!(await hEscapedToml.client.initialize(target)).ok, 'TOML 字符串转义的危险配置被拒绝')
  const hProfileEnv = make({
    fileMap: {
      [configPath]: configText,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' }),
      [join(traeHome, '.env')]: 'TRAE_PROFILE=work\n'
    }
  })
  const profileEnvStatus = await hProfileEnv.client.detect(target)
  assertEq(profileEnvStatus.ready, false, 'TRAE_HOME/.env 设置 profile 不报 ready')
  const profileEnvInit = await hProfileEnv.client.initialize(target)
  assert(!profileEnvInit.ok, 'TRAE_HOME/.env 设置 profile 初始化失败')
  assertEq(hProfileEnv.probeCalls.length, 0, 'TRAE_HOME/.env profile 不跑探针')
  const hProjectEnv = make({
    fileMap: {
      [configPath]: configText,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' }),
      [join('C:/ws-project', '.env')]: 'export TRAE_PROFILE=work\n'
    }
  })
  const projectEnvInit = await hProjectEnv.client.initialize(target)
  assert(!projectEnvInit.ok, '主 workspace .env 设置 profile 初始化失败')
  assertEq(hProjectEnv.probeCalls.length, 0, '主 workspace .env profile 不跑探针')

  // PAT 环境变量登录路径：进入 unknown，由 login status 复核；密钥不落盘
  const patSecret = 'trae-pat-secret-never-leak'
  const hPat = make({
    envMap: { TRAECLI_PERSONAL_ACCESS_TOKEN: patSecret },
    fileMap: { [configPath]: configText }
  })
  const patStatus = await hPat.client.detect(target)
  assertEq(patStatus.authState, 'unknown', 'PAT-only 不直接判 missing')
  assert(!JSON.stringify(patStatus).includes(patSecret), 'PAT 不进入状态')
  const patInit = await hPat.client.initialize(target)
  assert(patInit.ok, 'PAT + login status 成功时初始化成功')
  assert(!patInit.message.includes(patSecret), 'PAT 不进入成功消息')
  const patStore = hPat.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!patStore.includes(patSecret), 'PAT 不进入验证记录')

  // 用户显式配置国际版命令 trae：拒绝
  const hIntlCmd = make()
  const intlTarget = { ...target, command: 'trae', configured: true }
  const intlInit = await hIntlCmd.client.initialize(intlTarget)
  assert(!intlInit.ok, '国际版 trae 命令初始化被拒绝')
  assertEq(hIntlCmd.probeCalls.length, 0, '国际版命令不跑探针')

  // 指纹只覆盖模型/审批/沙箱相关 TOML 段：改 [tui] 无关字段仍 ready
  const hTraeFp = make()
  assert((await hTraeFp.client.initialize(target)).ok, 'TRAE 指纹测试先初始化成功')
  hTraeFp.files.set(configPath, `${configText}\n[tui]\ntheme = "monokai-pro"\n`)
  assertEq((await hTraeFp.client.detect(target)).ready, true, 'TRAE 无关 tui 配置变化仍 ready')
  hTraeFp.files.set(configPath, configText.replace('trae-user-model', 'trae-changed-model'))
  assertEq((await hTraeFp.client.detect(target)).ready, false, 'TRAE 模型变化使 ready 失效')

  // 项目级 .trae/traecli.toml 覆盖用户级：危险 approval_policy/sandbox_mode 也必须拒绝
  const projectConfigPath = join('C:/ws-project', '.trae', 'traecli.toml')
  const hProjectDanger = make({
    fileMap: {
      [configPath]: configText,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' }),
      [projectConfigPath]: 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n'
    }
  })
  const projectStatus = await hProjectDanger.client.detect(target)
  assertEq(projectStatus.ready, false, '项目级危险配置不报 ready')
  const projectInit = await hProjectDanger.client.initialize(target)
  assert(!projectInit.ok, '项目级危险配置初始化失败')
  assertEq(hProjectDanger.probeCalls.length, 0, '项目级危险配置不跑探针')
  const hProjectPermissions = make({
    fileMap: {
      [configPath]: configText,
      [authPath]: JSON.stringify({ access_token: authSecret, region: 'CN' }),
      [projectConfigPath]: 'default_permissions = ":danger-full-access"\n'
    }
  })
  const projectPermissionsInit = await hProjectPermissions.client.initialize(target)
  assert(!projectPermissionsInit.ok, '项目级 default_permissions danger-full-access 初始化失败')
  assertEq(hProjectPermissions.probeCalls.length, 0, '项目级 default_permissions 不跑探针')

  return 'TRAE harness ✓'
})

await r.check('H13', 'Cline harness：CLINE_DIR 配置、provider/model 读取、自动审批提示与安全参数', async () => {
  const { createClineAcpHarnessAdapter } = mods.clineHarness
  assertEq(typeof createClineAcpHarnessAdapter, 'function', '导出 createClineAcpHarnessAdapter')
  const dataDir = 'C:/umi-b2-cline'
  const homeDir = 'C:/Users/b2'
  const clineDir = join(homeDir, '.cline')
  const clineData = join(clineDir, 'data')
  const providersPath = join(clineData, 'settings', 'providers.json')
  const globalPath = join(clineData, 'globalState.json')
  const secretsPath = join(clineData, 'secrets.json')
  const secret = 'cline-secret-key-never-leak'
  const safeActions = {
    readFiles: false,
    readFilesExternally: false,
    editFiles: false,
    editFilesExternally: false,
    executeSafeCommands: false,
    executeAllCommands: false,
    useBrowser: false,
    useMcp: false
  }
  const safeClineGlobal = {
    actModeApiProvider: 'cline',
    clineVersion: '2.15.0',
    autoApprovalSettings: { enabled: true, actions: safeActions },
    autoApproveAllToggled: false,
    yoloModeToggled: false
  }
  const target = { id: 'cline', command: 'cline', args: ['--acp'], detected: true, configured: false }
  const make = (extra = {}) =>
    makeCliHarness({
      createAdapter: createClineAcpHarnessAdapter,
      dataDir,
      homeDir,
      findMap: { cline: 'C:/fake/bin/cline.cmd' },
      fileMap: {
        [providersPath]: JSON.stringify({
          lastUsedProvider: 'cline',
          providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' }, tokenSource: 'migration' } }
        }),
        [globalPath]: JSON.stringify(safeClineGlobal),
        [secretsPath]: JSON.stringify({ clineApiKey: secret })
      },
      ...extra
    })

  const h1 = make()
  const st = await h1.client.detect(target)
  assertEq(st.installed, true, 'cline 已检测到命令')
  assertEq(st.provider, 'cline', 'provider 读取 providers.json lastUsedProvider')
  assertEq(st.model, 'gpt-x', 'model 读取用户 provider settings')
  assertEq(st.authState, 'unknown', '配置/凭据存在但未真跑不足判 ready')
  assertEq(st.apiKeyConfigured, true, 'secrets.json 有值判 apiKeyConfigured')
  assert(st.hint && st.hint.includes('自动审批'), 'hint 提示 Cline 自动审批配置')
  assertEq(h1.probeCalls.length, 0, 'detect 不跑探针')
  assert(!JSON.stringify(st).includes(secret), '状态不含 secrets 原文')

  const init1 = await h1.client.initialize(target)
  assert(init1 && init1.ok, 'Cline 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, 'end_turn 后 ready=true')
  assert(
    init1.status.hint && init1.status.hint.includes('自动审批'),
    'ready 后 ACP 自动审批边界提示仍保留'
  )
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.cline,
    { command: 'C:/fake/bin/cline.cmd', args: ['--acp'] },
    '网关 agents.cline 写入解析命令与 --acp'
  )
  assertEq(h1.probeCalls[0][4]?.env?.CLINE_DIR, clineDir, '探针 env 钉住 CLINE_DIR')
  assertEq(h1.probeCalls[0][4]?.env?.CLINE_DATA_DIR, clineData, '探针 env 钉住派生 CLINE_DATA_DIR')

  // 旧绝对命令路径失效但目录检测到新官方命令：重新解析，不保留失效绝对路径
  const hResolve = make()
  const oldCommandTarget = {
    ...target,
    command: 'C:/old-node/cline.cmd',
    configured: true,
    detectedCommand: 'cline'
  }
  const resolveStatus = await hResolve.client.detect(oldCommandTarget)
  assertEq(resolveStatus.installed, true, '旧路径失效时用 detectedCommand 重新解析')
  const resolveInit = await hResolve.client.initialize(oldCommandTarget)
  assert(resolveInit.ok, '重新解析命令后初始化成功')
  assertEq(
    hResolve.patches[0]?.plugins?.entries?.acpx?.config?.agents?.cline?.command,
    'C:/fake/bin/cline.cmd',
    '网关配置更新为新解析的官方命令路径'
  )

  // 自动批准/配置根覆盖参数被拒绝（覆盖 v2 的 --yolo/--auto-approve-all 与 v3 的 --auto-approve true）
  for (const unsafeArgs of [
    ['--acp', '--yolo'],
    ['--acp', '--auto-approve-all'],
    ['--acp', '--auto-approve', 'true'],
    ['--acp', '--auto-approve=true'],
    ['--acp', '--config', 'C:/other-cline'],
    ['--acp', '--data-dir', 'C:/other-data'],
    ['--acp', '-c', 'C:/other-cwd'],
    ['--acp', '--cwd', 'C:/other-cwd'],
    ['--acp', '-ya'],
    ['--acp', '--zen'],
    ['--acp', '--worktree', 'evil'],
    ['--acp', '--add-dir', 'C:/evil']
  ]) {
    const hUnsafe = make()
    const unsafeRes = await hUnsafe.client.initialize({ ...target, args: unsafeArgs })
    assert(!unsafeRes.ok, `危险参数被拒绝：${unsafeArgs.join(' ')}`)
    assertEq(hUnsafe.probeCalls.length, 0, '危险参数不跑探针')
    assertEq(hUnsafe.patches.length, 0, '危险参数不写网关配置')
  }
  const hSafeAutoFalse = make()
  const safeFalse = await hSafeAutoFalse.client.initialize({
    ...target,
    args: ['--acp', '--auto-approve', 'false']
  })
  assert(safeFalse.ok, '--auto-approve false 允许初始化')

  // Cline 持久化自动审批（2.15 会读取）必须拒绝：actions/toggles 任一开启
  for (const autoState of [
    {
      autoApprovalSettings: {
        enabled: true,
        actions: { ...safeActions, readFiles: true }
      }
    },
    { autoApprovalSettings: { enabled: true, actions: safeActions }, autoApproveAllToggled: true },
    { autoApprovalSettings: { enabled: true, actions: safeActions }, yoloModeToggled: true }
  ]) {
    const hAuto = make({
      fileMap: {
        [providersPath]: JSON.stringify({
          lastUsedProvider: 'cline',
          providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
        }),
        [globalPath]: JSON.stringify({
          actModeApiProvider: 'cline',
          clineVersion: '2.15.0',
          ...autoState
        }),
        [secretsPath]: JSON.stringify({ clineApiKey: secret })
      }
    })
    const autoStatus = await hAuto.client.detect(target)
    assertEq(autoStatus.ready, false, '持久化自动审批不报 ready')
    assert(autoStatus.error && autoStatus.error.includes('自动审批'), '持久化自动审批给出原因')
    const autoInit = await hAuto.client.initialize(target)
    assert(!autoInit.ok, '持久化自动审批初始化失败')
    assertEq(hAuto.probeCalls.length, 0, '持久化自动审批不跑探针')
  }

  // Cline 官方 ACP 环境变量认证：无配置文件也能识别 provider/model/apiKey
  const envSecret = 'cline-env-api-key-never-leak'
  const hEnvAuth = make({
    fileMap: {
      [globalPath]: JSON.stringify({ clineVersion: '3.0.77' })
    },
    envMap: {
      CLINE_PROVIDER: 'cline',
      CLINE_MODEL: 'env-model',
      CLINE_API_KEY: envSecret
    }
  })
  const envStatus = await hEnvAuth.client.detect(target)
  assertEq(envStatus.provider, 'cline', '环境变量 Cline provider')
  assertEq(envStatus.model, 'env-model', '环境变量 Cline model')
  assertEq(envStatus.authState, 'unknown', '环境变量 API Key 不直接报 ready')
  assertEq(envStatus.apiKeyConfigured, true, '环境变量 API Key 计入 apiKeyConfigured')
  assert(!JSON.stringify(envStatus).includes(envSecret), '环境变量 API Key 不进入状态')
  const envInit = await hEnvAuth.client.initialize(target)
  assert(envInit.ok, '环境变量认证初始化成功')
  assert(!envInit.message.includes(envSecret), '环境变量 API Key 不进入消息')

  // Cline 2.15 的 autoApprovalSettings 缺失时运行时默认 actions 仍为 true：必须 fail-closed
  const hMissingAuto = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
      }),
      [globalPath]: JSON.stringify({ actModeApiProvider: 'cline', clineVersion: '2.15.0' }),
      [secretsPath]: JSON.stringify({ clineApiKey: secret })
    }
  })
  const missingAutoStatus = await hMissingAuto.client.detect(target)
  assertEq(missingAutoStatus.ready, false, 'Cline 2.15 缺省自动审批不报 ready')
  assert(
    missingAutoStatus.error && missingAutoStatus.error.includes('自动审批'),
    'Cline 2.15 缺省自动审批给出原因'
  )
  const missingAutoInit = await hMissingAuto.client.initialize(target)
  assert(!missingAutoInit.ok, 'Cline 2.15 缺省自动审批初始化失败')
  assertEq(hMissingAuto.probeCalls.length, 0, 'Cline 2.15 缺省自动审批不跑探针')

  // Cline 3.x ACP 不读持久化 autoApprovalSettings：旧 2.x actions 不误伤 3.x
  const hCline3 = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
      }),
      [globalPath]: JSON.stringify({
        actModeApiProvider: 'cline',
        clineVersion: '3.0.77',
        autoApprovalSettings: { enabled: true, actions: { readFiles: true } },
        autoApproveAllToggled: true
      }),
      [secretsPath]: JSON.stringify({ clineApiKey: secret })
    }
  })
  const cline3Status = await hCline3.client.detect(target)
  assert(cline3Status.hint && cline3Status.hint.includes('3.x'), 'Cline 3.x 提示与 2.x 区分')
  const cline3Init = await hCline3.client.initialize(target)
  assert(cline3Init.ok, 'Cline 3.x 旧 2.x 自动审批配置不误伤')
  const clinePackagePath = join('C:/fake/node_modules/cline', 'package.json')
  const hStateLie = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
      }),
      [globalPath]: JSON.stringify({
        actModeApiProvider: 'cline',
        clineVersion: '3.0.77',
        autoApprovalSettings: { enabled: true, actions: { readFiles: true } },
        autoApproveAllToggled: true
      }),
      [secretsPath]: JSON.stringify({ clineApiKey: secret }),
      [clinePackagePath]: JSON.stringify({ name: 'cline', version: '2.15.0' })
    }
  })
  const stateLieTarget = {
    ...target,
    resolvedCommand: 'C:/fake/node_modules/cline/dist/cli.mjs'
  }
  const stateLieStatus = await hStateLie.client.detect(stateLieTarget)
  assertEq(stateLieStatus.ready, false, 'globalState 伪造 3.x 但真实包 2.15 仍判 2.x')
  assert(
    stateLieStatus.error && stateLieStatus.error.includes('自动审批'),
    '包版本优先于 globalState 版本并给出原因'
  )
  const stateLieInit = await hStateLie.client.initialize(stateLieTarget)
  assert(!stateLieInit.ok, '真实包 2.15 自动审批拒绝初始化')
  const cliWindowsPackagePath = join('C:/cli-windows/node_modules/cline', 'package.json')
  const hCliWindowsLie = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
      }),
      [globalPath]: JSON.stringify({
        actModeApiProvider: 'cline',
        clineVersion: '3.0.77',
        autoApprovalSettings: { enabled: true, actions: { readFiles: true } },
        autoApproveAllToggled: true
      }),
      [secretsPath]: JSON.stringify({ clineApiKey: secret }),
      [cliWindowsPackagePath]: JSON.stringify({ name: 'cline', version: '2.15.0' })
    }
  })
  const cliWindowsTarget = {
    ...target,
    resolvedCommand: 'C:/cli-windows/node_modules/cline/dist/cli.mjs'
  }
  const cliWindowsStatus = await hCliWindowsLie.client.detect(cliWindowsTarget)
  assertEq(cliWindowsStatus.ready, false, '路径含 cli-windows 但包为 2.15 不误判 3.x')
  const cliWindowsInit = await hCliWindowsLie.client.initialize(cliWindowsTarget)
  assert(!cliWindowsInit.ok, 'cli-windows 路径下的真实 2.15 自动审批拒绝初始化')
  const shimDir = 'C:/Users/b2/AppData/Roaming/npm'
  const shimPath = join(shimDir, 'cline.cmd')
  const shimPackagePath = join(shimDir, 'node_modules', 'cline', 'package.json')
  const hWindowsShim = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' } } }
      }),
      [globalPath]: JSON.stringify({
        actModeApiProvider: 'cline',
        clineVersion: '2.15.0',
        autoApprovalSettings: { enabled: true, actions: { readFiles: true } },
        autoApproveAllToggled: true
      }),
      [secretsPath]: JSON.stringify({ clineApiKey: secret }),
      [shimPath]: '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\cline\\dist\\cli.mjs" %*\r\n',
      [shimPackagePath]: JSON.stringify({ name: 'cline', version: '3.0.77' })
    }
  })
  const windowsShimTarget = { ...target, resolvedCommand: shimPath }
  const windowsShimStatus = await hWindowsShim.client.detect(windowsShimTarget)
  assert(windowsShimStatus.hint && windowsShimStatus.hint.includes('3.x'), 'npm .cmd shim 识别 3.x 包')
  assert((await hWindowsShim.client.initialize(windowsShimTarget)).ok, 'npm .cmd shim 下 3.x 初始化成功')

  // providers.json 里的 apiKey 也进入脱敏集合，失败消息/status/verified.json 均不含原文
  const providerSecret = 'cline-provider-secret-never-leak'
  const awsSecret = 'cline-aws-access-key-never-leak'
  const hProviderSecret = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: {
          cline: {
            settings: {
              provider: 'cline',
              model: 'gpt-x',
              apiKey: providerSecret,
              awsAccessKey: awsSecret
            },
            tokenSource: 'migration'
          }
        }
      }),
      [globalPath]: JSON.stringify(safeClineGlobal),
      [secretsPath]: '{}'
    }
  })
  const providerSecretStatus = await hProviderSecret.client.detect(target)
  assertEq(providerSecretStatus.apiKeyConfigured, true, 'providers.json apiKey 计入 apiKeyConfigured')
  hProviderSecret.setProbe(async () => {
    throw new Error(`cline apiKey ${providerSecret} aws ${awsSecret}`)
  })
  const providerSecretFail = await hProviderSecret.client.initialize(target)
  assert(!providerSecretFail.ok, '含密钥的探针错误导致初始化失败')
  assert(!providerSecretFail.message.includes(providerSecret), '失败消息不含 providers apiKey')
  assert(!providerSecretFail.message.includes(awsSecret), '失败消息不含 providers awsAccessKey')
  assert(!JSON.stringify(providerSecretFail.status).includes(providerSecret), 'status 不含 providers apiKey')
  const providerSecretStore =
    hProviderSecret.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!providerSecretStore.includes(providerSecret), 'verified.json 不含 providers apiKey')
  assert(!providerSecretStore.includes(awsSecret), 'verified.json 不含 providers awsAccessKey')
  const hTokenSourceOnly = make({
    fileMap: {
      [providersPath]: JSON.stringify({
        lastUsedProvider: 'cline',
        providers: { cline: { settings: { provider: 'cline', model: 'gpt-x' }, tokenSource: 'migration' } }
      }),
      [globalPath]: JSON.stringify(safeClineGlobal),
      [secretsPath]: '{}'
    }
  })
  assertEq(
    (await hTokenSourceOnly.client.detect(target)).apiKeyConfigured,
    false,
    'tokenSource 非密钥字段不计入 apiKeyConfigured'
  )

  // 指纹只覆盖语义相关字段：无关 globalState 字段变化仍 ready；模型变化失效
  const hFingerprint = make()
  assert((await hFingerprint.client.initialize(target)).ok, '指纹测试先初始化成功')
  const globalObj = JSON.parse(hFingerprint.files.get(globalPath))
  globalObj.welcomeViewCompleted = true
  hFingerprint.files.set(globalPath, JSON.stringify(globalObj))
  assertEq((await hFingerprint.client.detect(target)).ready, true, '无关 globalState 字段变化不使 ready 失效')
  const providersObj = JSON.parse(hFingerprint.files.get(providersPath))
  providersObj.providers.cline.settings.model = 'gpt-y'
  hFingerprint.files.set(providersPath, JSON.stringify(providersObj))
  assertEq((await hFingerprint.client.detect(target)).ready, false, '相关 provider/model 变化使 ready 失效')

  // 损坏配置：fail-closed
  const hBroken = make({ fileMap: { [providersPath]: '{ not json' } })
  const brokenStatus = await hBroken.client.detect(target)
  assertEq(brokenStatus.ready, false, '损坏配置不报 ready')
  assert(brokenStatus.error && brokenStatus.error.includes('解析失败'), '损坏配置给出错误')
  const brokenInit = await hBroken.client.initialize(target)
  assert(!brokenInit.ok, '损坏配置初始化失败')
  assertEq(hBroken.probeCalls.length, 0, '损坏配置不跑探针')

  // 无模型配置：authState=missing，初始化前置拒绝
  const hEmpty = make({ fileMap: {} })
  const emptyStatus = await hEmpty.client.detect(target)
  assertEq(emptyStatus.authState, 'missing', '无配置判 missing')
  const emptyInit = await hEmpty.client.initialize(target)
  assert(!emptyInit.ok, '无配置初始化失败')
  assertEq(hEmpty.patches.length, 0, '前置失败不写网关配置')

  return 'Cline harness ✓'
})

await r.check('H14', 'CodeBuddy harness：仅官方独立包命令、auth 文件 env、强制 default、拒绝 WorkBuddy 私有路径/目录', async () => {
  const { createCodeBuddyAcpHarnessAdapter } = mods.codebuddyHarness
  assertEq(typeof createCodeBuddyAcpHarnessAdapter, 'function', '导出 createCodeBuddyAcpHarnessAdapter')
  const dataDir = 'C:/umi-b2-cbc'
  const homeDir = 'C:/Users/b2'
  const configDir = join(homeDir, '.codebuddy')
  const settingsPath = join(configDir, 'settings.json')
  const authFile = join(homeDir, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info')
  const authSecret = 'codebuddy-auth-secret-never-leak'
  const official = 'C:/Users/b2/AppData/Roaming/npm/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy'
  const target = { id: 'codebuddy', command: 'codebuddy', args: ['--acp'], detected: true, configured: false }
  const make = (extra = {}) =>
    makeCliHarness({
      createAdapter: createCodeBuddyAcpHarnessAdapter,
      dataDir,
      homeDir,
      findMap: { codebuddy: official, cbc: official },
      envMap: { CODEBUDDY_AUTH_FILE_PATH: authFile },
      fileMap: {
        [settingsPath]: JSON.stringify({ model: 'cb-model' }),
        [authFile]: authSecret
      },
      ...extra
    })

  const h1 = make()
  const st = await h1.client.detect(target)
  assertEq(st.installed, true, '官方命令判 installed')
  assertEq(st.model, 'cb-model', 'model 读取 settings.json')
  assertEq(st.authState, 'unknown', 'auth 文件存在未真跑前为 unknown')
  assertEq(st.accountLoggedIn, true, 'auth 文件存在判已登录')
  assertEq(st.ready, false, '未验证前 ready=false')
  assert(!JSON.stringify(st).includes(authSecret), '状态不含凭据原文')

  const init1 = await h1.client.initialize(target)
  assert(init1 && init1.ok, 'CodeBuddy 初始化成功：' + (init1?.message ?? ''))
  assertEq(init1.status.ready, true, 'end_turn 后 ready=true')
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.codebuddy,
    {
      command: official,
      args: [
        '--acp',
        '--permission-mode',
        'default',
        '--subagent-permission-mode',
        'default'
      ]
    },
    '网关 agents.codebuddy 写入官方命令与 default 权限模式'
  )
  assertEq(h1.probeCalls[0][4]?.env?.CODEBUDDY_CONFIG_DIR, configDir, '探针 env 钉住配置目录')
  assertEq(
    h1.probeCalls[0][4]?.env?.CODEBUDDY_AUTH_FILE_PATH,
    authFile,
    '探针 env 指向真实 auth 文件'
  )

  // WorkBuddy 私有 CLI 路径：拒绝并给出原因
  const workBuddyCommand = 'D:/Program Files/WorkBuddy/versions/5.13.2/resources/app.asar.unpacked/cli/bin/codebuddy'
  const hWorkBuddyCmd = make({
    findMap: { codebuddy: workBuddyCommand, cbc: workBuddyCommand }
  })
  const wbStatus = await hWorkBuddyCmd.client.detect(target)
  assertEq(wbStatus.installed, false, 'WorkBuddy 私有 CLI 不算已安装')
  assert(wbStatus.hint && wbStatus.hint.includes('WorkBuddy'), 'hint 说明只接受官方独立包')
  const wbInit = await hWorkBuddyCmd.client.initialize(target)
  assert(!wbInit.ok, 'WorkBuddy 私有 CLI 初始化被拒绝')
  assertEq(hWorkBuddyCmd.probeCalls.length, 0, '私有 CLI 不跑探针')

  // WorkBuddy 目录变体（WorkBuddy AI / WorkBuddyAI / .exe / 大小写）同样拒绝
  for (const variant of [
    'D:/Program Files/WorkBuddy AI/versions/5/resources/app.asar.unpacked/cli/bin/codebuddy.exe',
    'C:/Users/b2/AppData/Local/Programs/WorkBuddyAI/cli/bin/codebuddy.cmd',
    'C:/Users/b2/.workbuddy/bin/codebuddy.exe'
  ]) {
    const hVariant = make({ findMap: { codebuddy: variant, cbc: variant } })
    const variantStatus = await hVariant.client.detect(target)
    assertEq(variantStatus.installed, false, `WorkBuddy 变体不判已安装：${variant}`)
    assert(
      variantStatus.hint && variantStatus.hint.includes('WorkBuddy'),
      `WorkBuddy 变体给出原因：${variant}`
    )
  }

  // WorkBuddy 私有配置目录：拒绝
  const hWorkBuddyDir = make({
    envMap: { CODEBUDDY_CONFIG_DIR: join(homeDir, '.workbuddy'), CODEBUDDY_AUTH_FILE_PATH: authFile },
    fileMap: { [join(homeDir, '.workbuddy', 'settings.json')]: JSON.stringify({ model: 'x' }) }
  })
  const wbDirStatus = await hWorkBuddyDir.client.detect(target)
  assertEq(wbDirStatus.ready, false, 'WorkBuddy 私有目录不报 ready')
  assert(wbDirStatus.error && wbDirStatus.error.includes('WorkBuddy'), '错误说明配置目录不合法')
  const wbDirInit = await hWorkBuddyDir.client.initialize(target)
  assert(!wbDirInit.ok, 'WorkBuddy 私有目录初始化被拒绝')
  assertEq(hWorkBuddyDir.probeCalls.length, 0, '私有目录不跑探针')

  // 显式 CODEBUDDY_AUTH_FILE_PATH 指向 WorkBuddy 凭据：不采用
  const hWorkBuddyAuth = make({
    envMap: {
      CODEBUDDY_AUTH_FILE_PATH: join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info')
    },
    fileMap: {
      [settingsPath]: JSON.stringify({ model: 'cb-model' }),
      [join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info')]: authSecret
    }
  })
  const wbAuthStatus = await hWorkBuddyAuth.client.detect(target)
  assertEq(wbAuthStatus.authState, 'missing', 'WorkBuddy 凭据文件不被当作 CodeBuddy 登录')
  const wbAuthInit = await hWorkBuddyAuth.client.initialize(target)
  assert(!wbAuthInit.ok, '显式 WorkBuddy 凭据初始化被拒绝')

  // auth.info 旁有 .logged-out 标记：视为未登录
  const hLoggedOut = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: 'cb-model' }),
      [authFile]: authSecret,
      [`${authFile}.logged-out`]: ''
    }
  })
  const loggedOutStatus = await hLoggedOut.client.detect(target)
  assertEq(loggedOutStatus.authState, 'missing', '有 .logged-out 标记视为未登录')

  // 用户配置裸命令 codebuddy + 配置已存在：harness 初始化写入官方绝对路径与安全参数
  const hBare = make({
    currentConfig: {
      acp: { enabled: true, backend: 'acpx' },
      plugins: {
        entries: {
          acpx: {
            enabled: true,
            config: { agents: { codebuddy: { command: 'codebuddy', args: ['--acp'] } } }
          }
        }
      }
    }
  })
  const bareStatus = await hBare.client.detect({ ...target, configured: true })
  assertEq(bareStatus.ready, false, '裸命令/缺省参数未就绪')
  assert(bareStatus.hint && bareStatus.hint.includes('尚未同步'), '裸命令/缺省参数在 hint 提示同步')
  const bareInit = await hBare.client.initialize({ ...target, configured: true })
  assert(bareInit.ok, '裸命令初始化成功并规范化')
  assertDeepEq(
    hBare.patches[0]?.plugins?.entries?.acpx?.config?.agents?.codebuddy,
    {
      command: official,
      args: [
        '--acp',
        '--permission-mode',
        'default',
        '--subagent-permission-mode',
        'default'
      ]
    },
    '网关配置从裸命令/旧参数升级为官方绝对路径与安全参数'
  )

  // 未登录：auth 文件不存在，初始化前置拒绝
  const hNoAuth = make({
    envMap: {},
    fileMap: { [settingsPath]: JSON.stringify({ model: 'cb-model' }) }
  })
  const noAuthStatus = await hNoAuth.client.detect(target)
  assertEq(noAuthStatus.authState, 'missing', '无 auth 文件判 missing')
  const noAuthInit = await hNoAuth.client.initialize(target)
  assert(!noAuthInit.ok, '未登录初始化失败')
  assertEq(hNoAuth.patches.length, 0, '未登录不写网关配置')

  // 危险参数：-y / --permission-mode bypassPermissions
  const hUnsafe = make()
  for (const args of [
    ['--acp', '-y'],
    ['--acp', '--permission-mode', 'bypassPermissions'],
    ['--acp', '--subagent-permission-mode', 'bypassPermissions'],
    ['--acp', '--settings', '{"permissions":{"allow":["Bash"]}}'],
    ['--acp', '--setting-sources', 'user,project'],
    ['--acp', '--permission-mode-before-plan', 'bypassPermissions'],
    ['--acp', '--agents', '{"x":{"permissionMode":"bypassPermissions"}}'],
    ['--acp', '--agent', 'bypass-subagent'],
    ['--acp', '--worktree', 'evil'],
    ['--acp', '--add-dir', 'C:/evil'],
    ['--acp', '--cwd', 'C:/evil'],
    ['--acp', '-yp']
  ]) {
    const res = await hUnsafe.client.initialize({ ...target, args })
    assert(!res.ok, `危险参数被拒绝：${args.join(' ')}`)
  }
  assertEq(hUnsafe.probeCalls.length, 0, '危险参数不跑探针')

  // 生产默认检测器：PATH 同时含 WorkBuddy 私有目录与官方 npm 目录时跳过私有目录
  const { createCommandExists, findExecutableOnPath, isWorkBuddyPrivateCommandPath } = mods.acp
  const scanTmp = mkdtempSync(join(tmpdir(), 'umi-cbc-scan-'))
  try {
    const privateDir = join(scanTmp, 'WorkBuddy', 'versions', '5', 'cli', 'bin')
    const officialDir = join(scanTmp, 'official-npm')
    mkdirSync(privateDir, { recursive: true })
    mkdirSync(officialDir, { recursive: true })
    writeFileSync(join(privateDir, 'codebuddy'), 'fake private')
    writeFileSync(join(officialDir, 'codebuddy'), 'fake official')
    const bothPath = [privateDir, officialDir].join(delimiter)
    assertEq(
      findExecutableOnPath('codebuddy', bothPath, process.platform, isWorkBuddyPrivateCommandPath),
      join(officialDir, 'codebuddy'),
      '默认查找跳过 WorkBuddy 私有目录命中官方包'
    )
    assertEq(
      createCommandExists({ pathEnv: privateDir, rejectPath: isWorkBuddyPrivateCommandPath })(
        'codebuddy'
      ),
      false,
      '只有 WorkBuddy 私有 CLI 时不判已安装'
    )
    assertEq(
      findExecutableOnPath(
        join(privateDir, 'codebuddy'),
        '',
        process.platform,
        isWorkBuddyPrivateCommandPath
      ),
      null,
      '绝对路径输入同样执行 reject 回调'
    )
  } finally {
    rmSync(scanTmp, { recursive: true, force: true })
  }

  // 指纹只覆盖 model/permissions 等语义字段：改无关 settings 字段仍 ready
  const hCbcFp = make()
  assert((await hCbcFp.client.initialize(target)).ok, 'CodeBuddy 指纹测试先初始化成功')
  const cbcSettings = JSON.parse(hCbcFp.files.get(settingsPath))
  cbcSettings.theme = 'dark'
  hCbcFp.files.set(settingsPath, JSON.stringify(cbcSettings))
  assertEq((await hCbcFp.client.detect(target)).ready, true, 'CodeBuddy 无关 settings 字段变化仍 ready')
  cbcSettings.model = 'cb-model-2'
  hCbcFp.files.set(settingsPath, JSON.stringify(cbcSettings))
  assertEq((await hCbcFp.client.detect(target)).ready, false, 'CodeBuddy 模型变化使 ready 失效')

  // 凭据指纹只取稳定账号身份：CLI 自己轮换 token 不让验证失效，切换账号才失效
  const cbcAuthJson = (uid, token) =>
    JSON.stringify({
      account: { uid, type: 'personal', uniqueUserId: `personal_${uid}` },
      auth: {
        accessToken: token,
        refreshToken: `refresh-${token}`,
        expiresAt: 1000,
        refreshExpiresAt: 2000,
        lastRefreshTime: 3000,
        domain: 'www.codebuddy.cn',
        tokenType: 'Bearer'
      }
    })
  const hCbcJsonAuth = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: 'cb-model' }),
      [authFile]: cbcAuthJson('cbc-uid-1', 'token-a')
    }
  })
  assert((await hCbcJsonAuth.client.initialize(target)).ok, 'CodeBuddy JSON 凭据初始化成功')
  hCbcJsonAuth.files.set(authFile, cbcAuthJson('cbc-uid-1', 'token-b'))
  assertEq((await hCbcJsonAuth.client.detect(target)).ready, true, 'CodeBuddy token 轮换后旧验证仍有效')
  hCbcJsonAuth.files.set(authFile, cbcAuthJson('cbc-uid-2', 'token-c'))
  assertEq((await hCbcJsonAuth.client.detect(target)).ready, false, 'CodeBuddy 切换账号后旧验证失效')
  const hCbcRawAuth = make()
  assert((await hCbcRawAuth.client.initialize(target)).ok, 'CodeBuddy 非 JSON 凭据初始化成功')
  hCbcRawAuth.files.set(authFile, 'rotated-raw-auth-secret')
  assertEq((await hCbcRawAuth.client.detect(target)).ready, false, '非 JSON 凭据文本变化仍使旧验证失效')
  const cbcTokenOnlyAuth = (token) =>
    JSON.stringify({
      auth: {
        accessToken: token,
        refreshToken: `r-${token}`,
        domain: 'www.codebuddy.cn',
        tokenType: 'Bearer'
      }
    })
  const hCbcTokenOnlyAuth = make({
    fileMap: {
      [settingsPath]: JSON.stringify({ model: 'cb-model' }),
      [authFile]: cbcTokenOnlyAuth('token-a')
    }
  })
  assert(
    (await hCbcTokenOnlyAuth.client.initialize(target)).ok,
    'CodeBuddy 无账号身份的 JSON 凭据初始化成功'
  )
  hCbcTokenOnlyAuth.files.set(authFile, cbcTokenOnlyAuth('token-b'))
  assertEq(
    (await hCbcTokenOnlyAuth.client.detect(target)).ready,
    false,
    'JSON 凭据缺少账号身份时退回整段哈希，token 变化使旧验证失效'
  )

  // 项目级 .codebuddy/agents 中危险 permissionMode：harness 真的调用扫描并 fail-closed
  const cbcScanWorkspace = mkdtempSync(join(tmpdir(), 'umi-b2-cbc-scan-'))
  try {
    mkdirSync(join(cbcScanWorkspace, '.codebuddy', 'agents'), { recursive: true })
    writeFileSync(
      join(cbcScanWorkspace, '.codebuddy', 'agents', 'bad.md'),
      'permissionMode: acceptEdits\n'
    )
    const hCbcScan = make()
    const cbcScanTarget = { ...target, workspace: cbcScanWorkspace }
    const cbcScanStatus = await hCbcScan.client.detect(cbcScanTarget)
    assertEq(cbcScanStatus.ready, false, 'CodeBuddy 项目级危险 subagent 定义不报 ready')
    assert(
      cbcScanStatus.error && cbcScanStatus.error.includes('非 default'),
      'CodeBuddy 给出 subagent 定义拒绝原因'
    )
    const cbcScanInit = await hCbcScan.client.initialize(cbcScanTarget)
    assert(!cbcScanInit.ok, 'CodeBuddy 项目级危险 subagent 定义初始化失败')
    assertEq(hCbcScan.probeCalls.length, 0, 'CodeBuddy 危险定义不跑探针')
  } finally {
    rmSync(cbcScanWorkspace, { recursive: true, force: true })
  }

  return 'CodeBuddy harness ✓'
})

await r.check('H14B', 'WorkBuddy：独立桌面私有 CLI 定位、launcher、动态状态与自有账号登录隔离', async () => {
  const wb = mods.workbuddyDesktop
  const { createWorkBuddyAcpHarnessAdapter } = mods.workbuddyHarness
  assertEq(typeof wb.ensureWorkBuddyAcpTarget, 'function', '导出 ensureWorkBuddyAcpTarget')
  assertEq(typeof wb.buildWorkBuddyLauncherScript, 'function', '导出 buildWorkBuddyLauncherScript')
  assertEq(typeof createWorkBuddyAcpHarnessAdapter, 'function', '导出 createWorkBuddyAcpHarnessAdapter')

  const rootParent = mkdtempSync(join(tmpdir(), 'umi-wb-h14b-'))
  const wbRoot = join(rootParent, 'Program Files', 'WorkBuddy')
  const wbHome = join(rootParent, 'home')
  const wbData = join(rootParent, 'data')
  const umiNode = join(rootParent, 'umi-node', 'node.exe')
  const wbNodeVersion = '22.23.4-6'
  const wbNodePath = join(
    wbHome,
    '.workbuddy',
    'binaries',
    'node',
    'versions',
    wbNodeVersion,
    'node.exe'
  )
  const wbCliPath = join(
    wbRoot,
    'versions',
    '5.13.2',
    'resources',
    'app.asar.unpacked',
    'cli',
    'bin',
    'codebuddy'
  )
  const wbOlderCliPath = join(
    wbRoot,
    'versions',
    '5.12.0',
    'resources',
    'app.asar.unpacked',
    'cli',
    'bin',
    'codebuddy'
  )
  try {
    mkdirSync(dirname(wbNodePath), { recursive: true })
    writeFileSync(wbNodePath, 'fake-workbuddy-node')
    mkdirSync(dirname(umiNode), { recursive: true })
    writeFileSync(umiNode, 'fake-umi-node')
    writeFileSync(
      join(dirname(dirname(wbNodePath)), 'current'),
      wbNodeVersion
    )
    mkdirSync(dirname(wbCliPath), { recursive: true })
    writeFileSync(wbCliPath, 'fake-workbuddy-cli')
    mkdirSync(dirname(wbOlderCliPath), { recursive: true })
    writeFileSync(wbOlderCliPath, 'older-workbuddy-cli')

    const found = wb.findWorkBuddyDesktopInstall({
      env: {},
      platform: 'win32',
      homeDir: wbHome,
      installRoots: [wbRoot]
    })
    assert(found, '找到 WorkBuddy 桌面版安装')
    assertEq(found.version, '5.13.2', '选择最高版本目录')
    assertEq(found.cliPath, wbCliPath, '定位版本化私有 CLI')
    assertEq(found.nodePath, wbNodePath, '定位 WorkBuddy 自带 Node')

    const missing = wb.findWorkBuddyDesktopInstall({
      env: {},
      platform: 'win32',
      homeDir: wbHome,
      installRoots: [join(rootParent, 'missing')]
    })
    assertEq(missing, null, '未安装时不伪造安装')

    const target = wb.ensureWorkBuddyAcpTarget({
      dataDir: wbData,
      nodePath: umiNode,
      env: {},
      platform: 'win32',
      homeDir: wbHome,
      installRoots: [wbRoot]
    })
    assert(target, '生成 WorkBuddy 动态启动目标')
    assertEq(target.command, umiNode, 'command 使用 Umi 便携 Node')
    assertEq(target.detectedCommand, umiNode, '动态目标同时暴露可自愈的 detectedCommand')
    assertEq(target.args[0], wb.workBuddyLauncherPath(wbData), 'args[0] 为生成的 launcher')
    for (const flag of ['--acp', '--serve', '--port', '0', '--host', '127.0.0.1', '--acp-transport', 'stdio', '--permission-mode', 'default', '--subagent-permission-mode', 'default']) {
      assert(target.args.includes(flag), `WorkBuddy 启动参数包含 ${flag}`)
    }
    const launcherText = readFileSync(wb.workBuddyLauncherPath(wbData), 'utf8')
    assert(launcherText.includes('CODEBUDDY_FORCE_LITE_WB_BUNDLE'), 'launcher 设置 lite-wb bundle 开关')
    assert(launcherText.includes(JSON.stringify(wbCliPath)), 'launcher 写入私有 CLI 绝对路径')
    assert(launcherText.includes(JSON.stringify(wbNodePath)), 'launcher 写入 WorkBuddy Node 路径')
    assert(
      launcherText.includes(
        JSON.stringify(
          mods.codebuddyAuthPath.defaultWorkBuddyAuthFilePath(wbHome, 'win32')
        )
      ),
      'launcher 固定真实 home 下的 workbuddy-desktop.info'
    )
    assert(
      launcherText.includes('CODEBUDDY_AUTH_FILE_PATH: WORKBUDDY_AUTH_FILE') &&
        launcherText.includes("upper === 'CODEBUDDY_API_KEY'") &&
        launcherText.includes("upper === 'CODEBUDDY_AUTH_TOKEN'") &&
        launcherText.includes("upper === 'CODEBUDDY_PROJECT_CONFIG_DIR'"),
      'launcher 覆盖官方 CodeBuddy 凭据路径并按大小写无关剥离 CodeBuddy 环境变量/项目配置根'
    )
    assert(
      launcherText.includes('WORKBUDDY_SETTINGS_FILES') &&
        launcherText.includes('settings.local.json') &&
        launcherText.includes('CODEBUDDY_AUTH_TOKEN|CODEBUDDY_API_KEY|apiKeyHelper'),
      'launcher 检测 settings*.json 的 CodeBuddy token/apiKeyHelper 旁路并 fail-closed'
    )
    assert(
      launcherText.includes('ACC_PRODUCT_CONFIG'),
      'launcher 剥离继承的 ACC_PRODUCT_CONFIG 产品配置环境变量'
    )

    const missingUmiNode = join(rootParent, 'missing-node.exe')
    assertEq(
      wb.ensureWorkBuddyAcpTarget({
        dataDir: wbData,
        nodePath: missingUmiNode,
        env: {},
        platform: 'win32',
        homeDir: wbHome,
        installRoots: [wbRoot]
      }),
      null,
      '不存在的 Umi Node 不生成动态目标'
    )
    assertEq(
      wb.ensureWorkBuddyAcpTarget({
        dataDir: wbData,
        nodePath: '',
        env: {},
        platform: 'win32',
        homeDir: wbHome,
        installRoots: [wbRoot]
      }),
      null,
      '空 Umi Node 不生成动态目标'
    )

    // launcher 过滤 HTTP 横幅，只输出 ACP JSON 行
    const fakeCli = join(rootParent, 'fake-workbuddy-cli.mjs')
    writeFileSync(
      fakeCli,
      [
        "process.stdout.write('CodeBuddy Code HTTP Server\\nPassword secret-banner\\n')",
        'process.stdout.write(JSON.stringify({ event: "non-jsonrpc-json-log" }) + "\\n")',
        'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }) + "\\n")',
        "process.stderr.write('diagnostic only\\n')"
      ].join('\n'),
      'utf8'
    )
    const filterLauncher = join(rootParent, 'filter-launcher.mjs')
    const filterConfigDir = join(rootParent, 'filter-config')
    writeFileSync(
      filterLauncher,
      wb.buildWorkBuddyLauncherScript(process.execPath, fakeCli, undefined, filterConfigDir),
      'utf8'
    )
    const filteredOut = execFileSync(process.execPath, [filterLauncher, '--acp'], {
      encoding: 'utf8',
      timeout: 15_000
    })
    assertEq(
      filteredOut.trim(),
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
      'launcher 丢弃非 JSON 横幅/非 JSON-RPC JSON 并保留 JSON-RPC 行'
    )
    const guardConfigDir = join(rootParent, 'guard-config')
    mkdirSync(guardConfigDir, { recursive: true })
    writeFileSync(
      join(guardConfigDir, 'settings.json'),
      JSON.stringify({ env: { CODEBUDDY_AUTH_TOKEN: 'codebuddy-settings-token' } }),
      'utf8'
    )
    const guardLauncher = join(rootParent, 'guard-launcher.mjs')
    writeFileSync(
      guardLauncher,
      wb.buildWorkBuddyLauncherScript(process.execPath, fakeCli, undefined, guardConfigDir),
      'utf8'
    )
    const guarded = spawnSync(process.execPath, [guardLauncher, '--acp'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, CODEBUDDY_CONFIG_DIR: guardConfigDir }
    })
    assertEq(guarded.status, 1, 'settings.json 含 CodeBuddy env token 时 WorkBuddy launcher fail-closed')
    assert(
      String(guarded.stderr).includes('CODEBUDDY_AUTH_TOKEN'),
      'launcher 错误说明 settings.json 的 CodeBuddy token 旁路'
    )
    const guardLocalConfigDir = join(rootParent, 'guard-local-config')
    mkdirSync(guardLocalConfigDir, { recursive: true })
    writeFileSync(
      join(guardLocalConfigDir, 'settings.local.json'),
      JSON.stringify({ env: { CODEBUDDY_API_KEY: 'codebuddy-local-token' } }),
      'utf8'
    )
    const guardLocalLauncher = join(rootParent, 'guard-local-launcher.mjs')
    writeFileSync(
      guardLocalLauncher,
      wb.buildWorkBuddyLauncherScript(process.execPath, fakeCli, undefined, guardLocalConfigDir),
      'utf8'
    )
    const guardedLocal = spawnSync(process.execPath, [guardLocalLauncher, '--acp'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, CODEBUDDY_CONFIG_DIR: guardLocalConfigDir }
    })
    assertEq(
      guardedLocal.status,
      1,
      'settings.local.json 含 CodeBuddy env token 时 WorkBuddy launcher fail-closed'
    )
    const envProbeCli = join(rootParent, 'fake-env-probe-cli.mjs')
    writeFileSync(
      envProbeCli,
      [
        'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "env", params: {',
        '  auth: process.env.codebuddy_auth_token ?? process.env.CODEBUDDY_AUTH_TOKEN ?? "ABSENT",',
        '  api: process.env.codebuddy_api_key ?? process.env.CODEBUDDY_API_KEY ?? "ABSENT",',
        '  project: process.env.codebuddy_project_config_dir ?? process.env.CODEBUDDY_PROJECT_CONFIG_DIR ?? "ABSENT",',
        '  acc: process.env.acc_product_config_v2 ?? process.env.ACC_PRODUCT_CONFIG_V2 ?? "ABSENT"',
        '} }) + "\\n")'
      ].join('\n') + '\n',
      'utf8'
    )
    const envProbeLauncher = join(rootParent, 'env-probe-launcher.mjs')
    writeFileSync(
      envProbeLauncher,
      wb.buildWorkBuddyLauncherScript(process.execPath, envProbeCli, undefined, filterConfigDir),
      'utf8'
    )
    const envProbeOut = execFileSync(process.execPath, [envProbeLauncher, '--acp'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        codebuddy_auth_token: 'lower-secret',
        CODEBUDDY_API_KEY: 'upper-secret',
        codebuddy_project_config_dir: 'C:/fake-project-config',
        ACC_PRODUCT_CONFIG_V2: 'product-config'
      }
    })
    const envProbe = JSON.parse(envProbeOut.trim())
    assertEq(envProbe.params.auth, 'ABSENT', 'launcher 剥离小写 codebuddy_auth_token')
    assertEq(envProbe.params.api, 'ABSENT', 'launcher 剥离大写 CODEBUDDY_API_KEY')
    assertEq(envProbe.params.project, 'ABSENT', 'launcher 剥离小写 codebuddy_project_config_dir')
    assertEq(envProbe.params.acc, 'ABSENT', 'launcher 剥离大写 ACC_PRODUCT_CONFIG_V2')

    const normalizeWb = mods.acpArgSafety.normalizeAcpAgentArgs
    assertEq(
      normalizeWb('workbuddy-desktop', [wb.workBuddyLauncherPath(wbData), ...wb.workBuddyAcpArgs()])?.ok,
      true,
      'WorkBuddy 生成参数通过严格白名单'
    )
    for (const unsafeArgs of [
      [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--allowedTools', 'Bash'],
      [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--host', '0.0.0.0'],
      [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--auth', 'none'],
      [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--mcp-config', 'C:/evil.json'],
      [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--port', '1234'],
      ['C:/evil-script.mjs', '--acp', '--serve']
    ]) {
      assertEq(
        normalizeWb('workbuddy-desktop', unsafeArgs)?.ok,
        false,
        `WorkBuddy 严格白名单拒绝 ${unsafeArgs.join(' ')}`
      )
    }

    const oldIds = mods.acp.ACP_EXTERNAL_AGENTS.map((a) => a.id).filter(
      (id) => id !== 'workbuddy-desktop' && id !== 'qoder'
    )
    const dynamicCfg = {
      acp: { enabled: true, backend: 'acpx', allowedAgents: oldIds },
      plugins: { entries: { acpx: { enabled: true, config: { agents: {} } } } }
    }
    const dynamicStatus = mods.acp.readAcpStatus(dynamicCfg, () => false, undefined, {
      'workbuddy-desktop': target
    })
    const wbCard = dynamicStatus.agents.find((a) => a.id === 'workbuddy-desktop')
    assert(wbCard, '动态状态包含 WorkBuddy 卡片')
    assertEq(wbCard.detected, true, '动态目标标记 detected')
    assertEq(wbCard.command, target.command, '状态展示动态 command')
    assertDeepEq(wbCard.args, target.args, '状态展示动态 args')
    assertEq(wbCard.supportsHarness, true, 'WorkBuddy 支持独立 harness')
    assertEq(wbCard.installable, false, 'WorkBuddy 不提供应用内安装')
    assertEq(wbCard.allowed, false, '旧显式白名单默认不包含 WorkBuddy')
    assertEq(dynamicStatus.ready, true, '旧白名单不含 WorkBuddy 仍就绪（可选 Agent）')
    const dynamicPatch = mods.acp.buildAcpConfigPatch(dynamicCfg, dynamicStatus)
    assertDeepEq(
      dynamicPatch.plugins.entries.acpx.config.agents['workbuddy-desktop'],
      { command: target.command, args: target.args },
      '应用 ACP 配置写入动态 WorkBuddy 启动目标'
    )
    assert(
      !(dynamicPatch.acp.allowedAgents ?? []).includes('workbuddy-desktop'),
      '应用 ACP 配置不自动把 WorkBuddy 追加进显式 allowedAgents'
    )

    const unsafeWbCfg = {
      acp: { enabled: true, backend: 'acpx' },
      plugins: {
        entries: {
          acpx: {
            enabled: true,
            config: {
              agents: {
                'workbuddy-desktop': {
                  command: umiNode,
                  args: [wb.workBuddyLauncherPath(wbData), '--acp', '--serve', '--allowedTools', 'Bash']
                }
              }
            }
          }
        }
      }
    }
    const unsafeWbStatus = mods.acp.readAcpStatus(unsafeWbCfg, () => false, undefined, {
      'workbuddy-desktop': target
    })
    assert(
      unsafeWbStatus.agents.find((a) => a.id === 'workbuddy-desktop')?.argsWarning,
      '手工配置的 WorkBuddy 危险参数会标记 argsWarning'
    )
    const unsafeWbPatch = mods.acp.buildAcpConfigPatch(unsafeWbCfg, unsafeWbStatus)
    assertEq(
      unsafeWbPatch.plugins.entries.acpx.config.agents['workbuddy-desktop'],
      null,
      '应用 ACP 配置删除 WorkBuddy 不安全参数项而不是写入缺 launcher 的默认参数'
    )

    const noLauncherWbCfg = {
      acp: { enabled: true, backend: 'acpx' },
      plugins: {
        entries: {
          acpx: {
            enabled: true,
            config: {
              agents: {
                'workbuddy-desktop': { command: umiNode, args: wb.workBuddyAcpArgs() }
              }
            }
          }
        }
      }
    }
    const noLauncherWbStatus = mods.acp.readAcpStatus(noLauncherWbCfg, () => false, undefined, {
      'workbuddy-desktop': target
    })
    assert(
      noLauncherWbStatus.agents.find((a) => a.id === 'workbuddy-desktop')?.argsWarning,
      '已配置 WorkBuddy 缺 launcher 时标记 argsWarning'
    )
    const noLauncherWbPatch = mods.acp.buildAcpConfigPatch(noLauncherWbCfg, noLauncherWbStatus)
    assertEq(
      noLauncherWbPatch.plugins.entries.acpx.config.agents['workbuddy-desktop'],
      null,
      '应用 ACP 配置移除缺 launcher 的 WorkBuddy 配置'
    )

    const serviceClient = createAgentsClient({
      dataDir: wbData,
      nodePath: umiNode,
      configText: () => JSON.stringify(dynamicCfg),
      commandExists: () => false,
      acpHarness: {
        async detect() {
          return null
        },
        async initialize() {
          return null
        }
      },
      resolveDynamicAcpAgents: () => ({ 'workbuddy-desktop': target })
    })
    const serviceStatus = await serviceClient.getAcpStatus()
    assertEq(
      serviceStatus.agents.find((a) => a.id === 'workbuddy-desktop')?.detected,
      true,
      'service 注入动态解析后 WorkBuddy 出现在状态中'
    )

    // Harness：使用 WorkBuddy 私有 CLI 自己的登录凭据，启动命令走 WorkBuddy launcher
    const hData = join(rootParent, 'harness-data')
    const hHome = join(rootParent, 'harness-home')
    const hLauncher = join(hData, 'config', 'acp-harnesses', 'workbuddy-launcher.mjs')
    const hSettings = join(hHome, '.codebuddy', 'settings.json')
    const hAuth = join(
      hHome,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'workbuddy-desktop.info'
    )
    const hLauncherText = wb.buildWorkBuddyLauncherScript(
      join(wbHome, '.workbuddy', 'binaries', 'node', 'versions', wbNodeVersion, 'node.exe'),
      wbCliPath,
      undefined,
      join(hHome, '.codebuddy')
    )
    const hTarget = {
      id: 'workbuddy-desktop',
      command: 'C:/fake/node.exe',
      args: [hLauncher, ...wb.workBuddyAcpArgs()],
      detected: true,
      configured: false
    }
    const makeWbHarness = (extra = {}) =>
      makeCliHarness({
        createAdapter: createWorkBuddyAcpHarnessAdapter,
        dataDir: hData,
        homeDir: hHome,
        findMap: { 'C:/fake/node.exe': 'C:/fake/node.exe' },
        envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth },
        fileMap: {
          [hSettings]: JSON.stringify({ model: 'wb-model' }),
          [hAuth]: 'workbuddy-codebuddy-auth-secret',
          [hLauncher]: hLauncherText
        },
        ...extra
      })
    const hWb = makeWbHarness()
    const wbStatus = await hWb.client.detect(hTarget)
    assertEq(wbStatus.installed, true, 'WorkBuddy harness 识别动态启动目标')
    assertEq(wbStatus.ready, false, '未验证前 WorkBuddy 不报 ready')
    assertEq(wbStatus.authState, 'unknown', '有 WorkBuddy 自己 auth 文件时为 unknown')
    assert(wbStatus.hint && wbStatus.hint.includes('WorkBuddy'), 'WorkBuddy hint 标明独立私有 CLI')
    const wbInit = await hWb.client.initialize(hTarget)
    assert(wbInit.ok, 'WorkBuddy harness 初始化成功：' + (wbInit?.message ?? ''))
    assertDeepEq(
      hWb.patches[0]?.plugins?.entries?.acpx?.config?.agents?.['workbuddy-desktop'],
      { command: 'C:/fake/node.exe', args: hTarget.args },
      'WorkBuddy harness 写入 launcher 与固定参数'
    )
    assertEq(wbInit.status.ready, true, 'WorkBuddy 真跑验证后 ready')
    assertEq(
      hWb.probeCalls[0]?.[4]?.env?.CODEBUDDY_CONFIG_DIR,
      join(hHome, '.codebuddy'),
      'WorkBuddy 探针 env 钉住 CodeBuddy 配置根'
    )
    assertEq(
      hWb.probeCalls[0]?.[4]?.env?.CODEBUDDY_AUTH_FILE_PATH,
      hAuth,
      'WorkBuddy 探针 env 指向 WorkBuddy 自己的 auth 文件'
    )
    hWb.files.set(hLauncher, hLauncherText + '\n// changed')
    assertEq((await hWb.client.detect(hTarget)).ready, false, 'launcher 变化使旧验证失效')

    // 探针期间 CLI 自行刷新 token 写回 auth 文件，不得被判为「验证期间用户配置/凭据发生变化」
    const wbAuthJson = (uid, token) =>
      JSON.stringify({
        account: { uid, type: 'personal', uniqueUserId: `personal_${uid}` },
        auth: {
          accessToken: token,
          refreshToken: `refresh-${token}`,
          expiresAt: 1000,
          refreshExpiresAt: 2000,
          lastRefreshTime: 3000,
          domain: 'www.workbuddy.cn',
          tokenType: 'Bearer'
        }
      })
    let hWbRefresh
    hWbRefresh = makeWbHarness({
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hAuth]: wbAuthJson('wb-uid-1', 'token-a'),
        [hLauncher]: hLauncherText
      },
      probeBehavior: async () => {
        hWbRefresh.files.set(hAuth, wbAuthJson('wb-uid-1', 'token-b'))
        return {
          agentInfo: {},
          authMethods: [],
          current: null,
          models: [],
          promptReply: { stopReason: 'end_turn', text: '正常' }
        }
      }
    })
    const wbRefreshInit = await hWbRefresh.client.initialize(hTarget)
    assert(
      wbRefreshInit.ok,
      'WorkBuddy 探针期间 CLI 刷新 token 后仍判定验证成功：' + (wbRefreshInit?.message ?? '')
    )
    assertEq(wbRefreshInit.status.ready, true, 'WorkBuddy token 轮换后 ready=true')
    hWbRefresh.files.set(hAuth, wbAuthJson('wb-uid-1', 'token-c'))
    assertEq(
      (await hWbRefresh.client.detect(hTarget)).ready,
      true,
      'WorkBuddy 后续 token 轮换不让旧验证失效'
    )
    hWbRefresh.files.set(hAuth, wbAuthJson('wb-uid-2', 'token-d'))
    assertEq(
      (await hWbRefresh.client.detect(hTarget)).ready,
      false,
      '切换 WorkBuddy 账号后旧验证失效'
    )

    // 探针返回认证类错误：保留原始原因并追加中文重登录指引（仍 fail-closed）
    const hAuthFailWb = makeWbHarness({
      probeBehavior: async () => {
        throw new Error('Authentication required')
      }
    })
    const wbAuthFailInit = await hAuthFailWb.client.initialize(hTarget)
    assert(!wbAuthFailInit.ok, 'WorkBuddy 探针认证失败时初始化不通过')
    assert(
      wbAuthFailInit.message.includes('真实对话验证失败') &&
        wbAuthFailInit.message.includes('Authentication required') &&
        wbAuthFailInit.message.includes('登录态已失效') &&
        wbAuthFailInit.message.includes('接入向导'),
      'WorkBuddy 认证失败保留原始原因并追加中文重登录指引：' + wbAuthFailInit.message
    )
    assert(
      wbAuthFailInit.status.error && wbAuthFailInit.status.error.includes('登录态已失效'),
      'WorkBuddy 认证失败的状态 error 同样带重登录指引'
    )
    const wbFailHintText = wbAuthFailInit.status.hint ?? ''
    assert(
      wbFailHintText.includes('上次初始化验证未通过') && wbFailHintText.includes('登录态已失效'),
      'WorkBuddy 卡片 hint 展示上次失败原因与重登录指引'
    )
    const wbFailRecordText =
      hAuthFailWb.files.get(join(hData, 'config', 'acp-harnesses', 'verified.json')) ?? ''
    assert(wbFailRecordText.includes('登录态已失效'), '失败记录落盘含重登录指引')

    // 超长 reason 会触发失败记录 240 字截断：重登录指引必须在截断后仍保留在 hint/记录中
    const hLongAuthFailWb = makeWbHarness({
      probeBehavior: async () => {
        throw new Error(`Authentication required ${'x'.repeat(300)}`)
      }
    })
    const wbLongAuthFailInit = await hLongAuthFailWb.client.initialize(hTarget)
    assert(!wbLongAuthFailInit.ok, '超长认证失败原因初始化不通过')
    assert(
      (wbLongAuthFailInit.status.hint ?? '').includes('登录态已失效'),
      '超长认证失败原因下 status.hint 仍带重登录指引'
    )
    const wbLongFailRecordText =
      hLongAuthFailWb.files.get(join(hData, 'config', 'acp-harnesses', 'verified.json')) ?? ''
    assert(
      wbLongFailRecordText.includes('登录态已失效'),
      '超长认证失败原因下失败记录仍保留重登录指引'
    )

    for (const authReason of [
      'Authentication required',
      'invalid token',
      'token expired',
      'invalid access token',
      'login required',
      'session expired',
      'invalid credentials',
      'Unauthorized',
      'HTTP 401',
      '登录已过期',
      '凭证已失效'
    ]) {
      assert(isAuthFailureReason(authReason), `认证失败识别：${authReason}`)
    }
    for (const plainReason of ['模型最小对话验证未通过', 'connection refused', 'probe timeout']) {
      assert(!isAuthFailureReason(plainReason), `普通失败不误判为认证失败：${plainReason}`)
    }

    const hPlainFailWb = makeWbHarness({
      probeBehavior: async () => {
        throw new Error('模型最小对话验证未通过')
      }
    })
    const wbPlainFailInit = await hPlainFailWb.client.initialize(hTarget)
    assert(!wbPlainFailInit.ok, 'WorkBuddy 普通探针错误初始化失败')
    assert(
      !wbPlainFailInit.message.includes('登录态已失效'),
      '非认证类探针错误不追加登录失效指引'
    )

    const hUnsafeWb = makeWbHarness()
    const wbUnsafe = await hUnsafeWb.client.initialize({
      ...hTarget,
      args: [hLauncher, '--acp', '--permission-mode', 'bypassPermissions']
    })
    assert(!wbUnsafe.ok, 'WorkBuddy 危险审批模式被拒绝')
    assertEq(hUnsafeWb.probeCalls.length, 0, 'WorkBuddy 危险参数不跑探针')

    const hNoAuthWb = makeWbHarness({
      envMap: {},
      fileMap: { [hSettings]: JSON.stringify({ model: 'wb-model' }), [hLauncher]: hLauncherText }
    })
    assertEq(
      (await hNoAuthWb.client.detect(hTarget)).authState,
      'missing',
      '没有 WorkBuddy 登录凭据判 missing'
    )
    const wbNoAuthInit = await hNoAuthWb.client.initialize(hTarget)
    assert(!wbNoAuthInit.ok, 'WorkBuddy 无登录时初始化失败')
    assertEq(hNoAuthWb.probeCalls.length, 0, 'WorkBuddy 未登录不跑探针')

    // 官方 CodeBuddy 登录文件不能冒充 WorkBuddy 账号
    const hCodeBuddyAuth = join(
      hHome,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'Tencent-Cloud.coding-copilot.info'
    )
    const hCodeBuddyOnly = makeWbHarness({
      envMap: {},
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hCodeBuddyAuth]: 'codebuddy-auth-secret',
        [hLauncher]: hLauncherText
      }
    })
    assertEq(
      (await hCodeBuddyOnly.client.detect(hTarget)).authState,
      'missing',
      '只有官方 CodeBuddy 凭据时不算 WorkBuddy 登录'
    )
    const hCodeBuddyEnvOnly = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_TOKEN: 'codebuddy-env-token', CODEBUDDY_API_KEY: 'codebuddy-env-key' },
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hLauncher]: hLauncherText
      }
    })
    assertEq(
      (await hCodeBuddyEnvOnly.client.detect(hTarget)).authState,
      'missing',
      'CodeBuddy 环境变量 token/key 不算 WorkBuddy 登录'
    )
    const hCodeBuddyFileAndEnv = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth, CODEBUDDY_AUTH_TOKEN: 'codebuddy-env-token' },
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hAuth]: 'workbuddy-auth-secret',
        [hLauncher]: hLauncherText
      }
    })
    assertEq(
      (await hCodeBuddyFileAndEnv.client.detect(hTarget)).authState,
      'unknown',
      'WorkBuddy 只按自己的 auth 文件判定登录'
    )
    const hSharedSettings = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth },
      fileMap: {
        [hSettings]: JSON.stringify({
          model: 'wb-model',
          env: { CODEBUDDY_AUTH_TOKEN: 'codebuddy-settings-token' }
        }),
        [hAuth]: 'workbuddy-auth-secret',
        [hLauncher]: hLauncherText
      }
    })
    const sharedStatus = await hSharedSettings.client.detect(hTarget)
    assertEq(sharedStatus.ready, false, 'settings.json 含 CodeBuddy env token 时不报 ready')
    assert(
      sharedStatus.error && sharedStatus.error.includes('env.CODEBUDDY_AUTH_TOKEN'),
      'WorkBuddy 提示 settings.json 的 CodeBuddy 凭据旁路需移除'
    )
    const sharedInit = await hSharedSettings.client.initialize(hTarget)
    assert(!sharedInit.ok, 'settings.json 含 CodeBuddy env token 时 WorkBuddy 初始化失败')
    assertEq(hSharedSettings.probeCalls.length, 0, '旁路存在时不跑 WorkBuddy 探针')
    const hLocalSettings = join(hHome, '.codebuddy', 'settings.local.json')
    const hLocalShared = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth },
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hLocalSettings]: JSON.stringify({
          env: { CODEBUDDY_API_KEY: 'codebuddy-local-token' }
        }),
        [hAuth]: 'workbuddy-auth-secret',
        [hLauncher]: hLauncherText
      }
    })
    const localSharedStatus = await hLocalShared.client.detect(hTarget)
    assertEq(localSharedStatus.ready, false, 'settings.local.json 含 CodeBuddy env token 时不报 ready')
    assert(
      localSharedStatus.error && localSharedStatus.error.includes('settings*.json'),
      'WorkBuddy 提示 settings*.json 的 CodeBuddy 凭据旁路'
    )
    const hHelperShared = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth },
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model', apiKeyHelper: 'echo codebuddy-token' }),
        [hAuth]: 'workbuddy-auth-secret',
        [hLauncher]: hLauncherText
      }
    })
    const helperSharedStatus = await hHelperShared.client.detect(hTarget)
    assertEq(helperSharedStatus.ready, false, 'settings.json 配置 apiKeyHelper 时不报 ready')
    assert(
      helperSharedStatus.error && helperSharedStatus.error.includes('apiKeyHelper'),
      'WorkBuddy 提示 apiKeyHelper 旁路'
    )
    const projectWorkspace = join(rootParent, 'wb-project')
    const projectSettings = join(projectWorkspace, '.codebuddy', 'settings.json')
    const hProjectShared = makeWbHarness({
      envMap: { CODEBUDDY_AUTH_FILE_PATH: hAuth },
      fileMap: {
        [hSettings]: JSON.stringify({ model: 'wb-model' }),
        [hAuth]: 'workbuddy-auth-secret',
        [hLauncher]: hLauncherText,
        [projectSettings]: JSON.stringify({
          env: { CODEBUDDY_AUTH_TOKEN: 'project-codebuddy-token' }
        })
      }
    })
    const projectSharedStatus = await hProjectShared.client.detect({
      ...hTarget,
      workspace: projectWorkspace
    })
    assertEq(projectSharedStatus.ready, false, '项目 .codebuddy/settings.json 含 CodeBuddy token 时不报 ready')

    // 登录助手：走私有 CLI 自己的 ACP authenticate，不调用 CodeBuddy 登录命令
    const loginHelper = wb.buildWorkBuddyLoginHelperScript(
      wbCliPath,
      undefined,
      join(wbHome, '.codebuddy')
    )
    assert(loginHelper.includes('umi-workbuddy-login'), '生成 WorkBuddy 登录助手脚本')
    assert(loginHelper.includes("request('authenticate'"), '登录走 ACP authenticate')
    assert(loginHelper.includes('_codebuddy.ai/authUrl'), '监听并打印登录 URL')
    assert(loginHelper.includes("id: 'internal'") && loginHelper.includes("id: 'selfhosted'"), '登录方式覆盖微信/企业域')
    assert(
      loginHelper.includes('CODEBUDDY_AUTH_FILE_PATH: WORKBUDDY_AUTH_FILE') &&
        loginHelper.includes("upper === 'CODEBUDDY_API_KEY'") &&
        loginHelper.includes("upper === 'CODEBUDDY_AUTH_TOKEN'") &&
        loginHelper.includes("upper === 'CODEBUDDY_PROJECT_CONFIG_DIR'"),
      '登录助手固定 WorkBuddy auth 文件并按大小写无关剥离 CodeBuddy 环境变量/项目配置根'
    )
    assert(
      loginHelper.includes('WORKBUDDY_SETTINGS_FILES') &&
        loginHelper.includes('settings.local.json') &&
        loginHelper.includes('CODEBUDDY_AUTH_TOKEN|CODEBUDDY_API_KEY|apiKeyHelper'),
      '登录助手检测 settings*.json 的 CodeBuddy token/apiKeyHelper 旁路'
    )
    assert(
      loginHelper.includes('prepareFreshLogin') &&
        loginHelper.includes('WORKBUDDY_AUTH_FILE}.logged-out') &&
        loginHelper.includes('writeFileSync(markerPath, randomUUID()'),
      '登录助手在拉起 CLI 前写 .logged-out 标记（规避 5.13.2 ACP 重新登录被自身 auth 文件监视器取消）'
    )
    assert(
      loginHelper.includes('AUTHENTICATE_TIMEOUT_MS') &&
        loginHelper.includes("withTimeout(request('authenticate'"),
      '登录助手给 authenticate 加超时，CLI 卡死时终端不会无限等待'
    )
    const loginScripts = wb.writeWorkBuddyLoginScripts({
      outputDir: join(rootParent, 'login-scripts'),
      platform: 'win32',
      homeDir: wbHome,
      nodePath: join(wbHome, '.workbuddy', 'binaries', 'node', 'versions', wbNodeVersion, 'node.exe'),
      cliPath: wbCliPath
    })
    const loginWrapper = readFileSync(loginScripts.scriptPath, 'utf8')
    assert(loginWrapper.includes('chcp 65001') && loginWrapper.includes('pause'), 'Windows 登录终端保活并输出 UTF-8')
    assert(loginWrapper.includes('workbuddy-login.mjs'), '登录终端执行生成的助手脚本')
    assert(
      loginWrapper.includes('set "CODEBUDDY_API_KEY="') &&
        loginWrapper.includes('set "CODEBUDDY_AUTH_TOKEN="') &&
        loginWrapper.includes('workbuddy-desktop.info'),
      '登录终端清除 CodeBuddy 环境变量并固定 workbuddy-desktop.info'
    )

    // 登录助手真实执行：假 CLI 只回 initialize/authenticate，验证 JSON-RPC 与交互选择链路
    const fakeLoginCli = join(rootParent, 'fake-workbuddy-login-cli.mjs')
    writeFileSync(
      fakeLoginCli,
      [
        "process.stdin.setEncoding('utf8')",
        "let buffer = ''",
        "process.stdin.on('data', (chunk) => {",
        '  buffer += chunk',
        '  while (buffer.includes("\\n")) {',
        '    const index = buffer.indexOf("\\n")',
        '    const line = buffer.slice(0, index).trim()',
        '    buffer = buffer.slice(index + 1)',
        '    if (!line) continue',
        '    const message = JSON.parse(line)',
        '    if (message.method === "initialize") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { authMethods: [{ id: "internal" }] } }) + "\\n")',
        '    } else if (message.method === "authenticate") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { _meta: { "codebuddy.ai/userinfo": { userName: "Tester" } } } }) + "\\n")',
        '    }',
        '  }',
        '})'
      ].join('\n') + '\n',
      'utf8'
    )
    const fakeLoginHelper = join(rootParent, 'fake-workbuddy-login-helper.mjs')
    // 隔离 auth 文件：默认路径是真实用户的凭据文件，绝不能拿它做执行测试
    const fakeLoginAuth = join(rootParent, 'fake-login-auth', 'workbuddy-desktop.info')
    mkdirSync(dirname(fakeLoginAuth), { recursive: true })
    writeFileSync(fakeLoginAuth, 'fake-existing-workbuddy-auth', 'utf8')
    writeFileSync(
      fakeLoginHelper,
      wb.buildWorkBuddyLoginHelperScript(
        fakeLoginCli,
        fakeLoginAuth,
        join(rootParent, 'fake-login-config')
      ),
      'utf8'
    )
    const helperStdout = execFileSync(process.execPath, [fakeLoginHelper], {
      input: '1\n',
      timeout: 20000,
      encoding: 'utf8',
      env: { ...process.env, CODEBUDDY_CONFIG_DIR: join(rootParent, 'fake-login-config') }
    })
    assert(helperStdout.includes('WorkBuddy 登录成功：Tester'), '助手完成 ACP 登录并打印成功')
    assert(helperStdout.includes('正在启动 WorkBuddy 登录（微信登录（国内站））'), '助手按用户选择微信登录')
    assert(
      existsSync(`${fakeLoginAuth}.logged-out`),
      '已有旧凭据时，登录助手启动前写 .logged-out 标记让 CLI 以未登录状态启动'
    )
    assertEq(
      readFileSync(fakeLoginAuth, 'utf8'),
      'fake-existing-workbuddy-auth',
      '登录助手只写退出标记，不删除旧凭据文件'
    )
    const fakeLoginAuthEmpty = join(rootParent, 'fake-login-auth-empty', 'workbuddy-desktop.info')
    const fakeLoginHelperEmpty = join(rootParent, 'fake-workbuddy-login-helper-empty.mjs')
    writeFileSync(
      fakeLoginHelperEmpty,
      wb.buildWorkBuddyLoginHelperScript(
        fakeLoginCli,
        fakeLoginAuthEmpty,
        join(rootParent, 'fake-login-config')
      ),
      'utf8'
    )
    const helperStdoutEmpty = execFileSync(process.execPath, [fakeLoginHelperEmpty], {
      input: '1\n',
      timeout: 20000,
      encoding: 'utf8',
      env: { ...process.env, CODEBUDDY_CONFIG_DIR: join(rootParent, 'fake-login-config') }
    })
    assert(helperStdoutEmpty.includes('WorkBuddy 登录成功：Tester'), '没有旧凭据时登录助手仍能完成 ACP 登录')
    assert(
      !existsSync(`${fakeLoginAuthEmpty}.logged-out`),
      '没有旧凭据时不写 .logged-out 标记'
    )
  } finally {
    rmSync(rootParent, { recursive: true, force: true })
  }

  return 'WorkBuddy 独立 Agent / harness / 自有登录 ✓'
})

await r.check('H15', '应用内一键安装：固定官方包/脚本、白名单、前缀与不可写失败、服务层并发去重', async () => {
  const { createAcpInstaller, ACP_INSTALLABLE_IDS, buildWindowsInstallCommand } = mods.acpInstaller
  assertEq(typeof createAcpInstaller, 'function', '导出 createAcpInstaller')
  assertEq(typeof buildWindowsInstallCommand, 'function', '导出 buildWindowsInstallCommand')

  // Kimi/Trae 官方 install.ps1 强依赖 Get-FileHash 做 SHA256（Kimi 位置参数、TRAE -LiteralPath）；
  // 精简/模块损坏/Node-spawn 非 ASCII PSModulePath 乱码环境会 CommandNotFoundException。
  // 引导必须：真实调用探测失败才注入 .NET 兜底（支持 Path/LiteralPath/管道），并钉 UTF-8 修乱码。
  const boot = buildWindowsInstallCommand('https://example.test/install.ps1')
  assert(boot.includes("Join-Path $env:windir 'System32\\WindowsPowerShell\\v1.0\\Modules'"), '引导幂等补回 System32 内置 Modules（修非 ASCII PSModulePath 乱码导致 Utility 不加载）')
  assert(boot.includes("($env:PSModulePath -split ';') -notcontains $__umiSysModules"), 'PSModulePath 追加去重，健康机器幂等无害')
  assert(boot.includes('Microsoft.PowerShell.Utility\\Get-FileHash -LiteralPath $__umiHashProbe'), '用全限定真 cmdlet 做真实可调用性探测（不只 Get-Command）')
  assert(boot.includes('$__umiHashOk = $false'), '探测失败置标记以注入兜底')
  assert(boot.includes('function global:Get-FileHash'), '探测失败时注入同名兜底函数')
  assert(boot.includes("[Parameter(ParameterSetName='LiteralPath'") && boot.includes('[Alias(\'PSPath\')]'), '兜底支持 -LiteralPath 与管道 PSPath（TRAE 全部用 -LiteralPath）')
  assert(boot.includes("ValueFromPipeline=$true") && boot.includes('process {'), '兜底支持管道输入（begin/process/end）')
  assert(boot.includes('[System.Security.Cryptography.SHA256]::Create()'), '兜底用 .NET SHA256')
  assert(boot.includes('[System.BitConverter]::ToString($hash)'), '兜底输出 .Hash 十六进制（对齐 Get-FileHash 形状）')
  assert(boot.includes("'SHA1'") && boot.includes("'SHA512'"), '兜底兼容 SHA1/384/512 算法参数')
  assert(boot.includes('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)'), '钉 UTF-8 输出修复中文错误乱码')
  assert(boot.includes("irm 'https://example.test/install.ps1' | iex"), '引导末尾执行官方脚本')
  assertDeepEq(
    [...ACP_INSTALLABLE_IDS],
    ['qoder', 'trae', 'cline', 'codebuddy', 'kimi'],
    '安装白名单固定五个（Kimi 走官方独立二进制安装脚本）'
  )

  const sandbox = mkdtempSync(join(tmpdir(), 'umi-b2-install-'))
  try {
    const dataDir = join(sandbox, 'data')
    const nodeDir = join(sandbox, 'runtime', 'node-win32-x64')
    const nodePath = join(nodeDir, 'node.exe')
    const npmCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(dirname(npmCli), { recursive: true })
    writeFileSync(nodePath, 'fake node')
    writeFileSync(npmCli, 'fake npm')
    mkdirSync(dataDir, { recursive: true })
    const appData = join(sandbox, 'roaming')
    const home = join(sandbox, 'home')
    const env = { APPDATA: appData, LOCALAPPDATA: join(sandbox, 'local'), HOME: home, SystemRoot: join(sandbox, 'win') }

    const npmInstall = async (agentId) => {
      const calls = []
      let installed = false
      const spawn = async (command, args, options) => {
        calls.push({ command, args, options })
        installed = true
        return { code: 0, stdout: 'ok', stderr: '' }
      }
      const commandExists = (command) =>
        installed &&
        (agentId === 'qoder'
          ? ['qoderclicn', 'qodercn'].includes(command)
          : agentId === 'cline'
            ? command === 'cline'
            : ['codebuddy', 'cbc'].includes(command))
      const installer = createAcpInstaller({
        dataDir,
        nodePath,
        env,
        platform: 'win32',
        homeDir: home,
        spawn,
        commandExists
      })
      const result = await installer.install(agentId)
      return { calls, result }
    }

    const qoder = await npmInstall('qoder')
    assert(qoder.result.ok && qoder.result.installed, 'qoder 安装成功')
    assertEq(qoder.calls.length, 1, 'npm 安装只启动一次')
    assertEq(qoder.calls[0].command, nodePath, '用便携 Node 启动 npm-cli.js（不依赖 shell）')
    assertDeepEq(
      qoder.calls[0].args.slice(0, 4),
      [npmCli, 'install', '-g', '@qodercn-ai/qoderclicn'],
      'qoder 安装固定官方 npm 包'
    )
    assert(
      qoder.calls[0].args.includes('--prefix') &&
        qoder.calls[0].args[qoder.calls[0].args.indexOf('--prefix') + 1] === join(appData, 'npm'),
      'Windows npm 全局前缀固定在 APPDATA/npm'
    )
    assertEq(
      qoder.calls[0].options.env.npm_config_cache,
      join(dataDir, 'config', '.npm-cache'),
      'npm 缓存统一在 dataDir/config/.npm-cache'
    )
    assert(qoder.result.message.includes('qoderclicn login'), '安装成功给出官方登录指引')

    const cline = await npmInstall('cline')
    assert(cline.result.ok && cline.result.installed, 'cline 安装成功')

    const codebuddy = await npmInstall('codebuddy')
    assert(codebuddy.result.ok && codebuddy.result.installed, 'codebuddy 安装成功')

    // TRAE：Windows 官方 PowerShell 安装脚本（固定 URL）
    let traeInstalled = false
    const traeCalls = []
    const traeWinEnv = {
      ...env,
      TRAECLI_INSTALL_DIR: 'C:/custom-trae-home',
      TRAEX_INSTALL_DIR: 'C:/legacy-trae-home',
      XDG_BIN_HOME: 'C:/xdg-bin'
    }
    const traeWin = createAcpInstaller({
      dataDir,
      nodePath,
      env: traeWinEnv,
      platform: 'win32',
      homeDir: home,
      spawn: async (command, args, options) => {
        traeCalls.push({ command, args, options })
        traeInstalled = true
        return { code: 0, stdout: 'installed', stderr: '' }
      },
      commandExists: (command) => traeInstalled && command === 'traecli'
    })
    const traeResult = await traeWin.install('trae')
    assert(traeResult.ok && traeResult.installed, 'TRAE 安装成功')
    assert(/powershell/i.test(traeCalls[0].command), 'Windows 用 PowerShell 运行官方安装脚本')
    const traeCommand = traeCalls[0].args.find((arg) => arg.includes('install_v2.ps1')) ?? ''
    assert(traeCommand.includes('https://trae.cn/trae-cli/install_v2.ps1'), 'TRAE 安装脚本 URL 固定官方 https')
    assert(traeCommand.includes('function global:Get-FileHash'), 'TRAE Windows 引导带 Get-FileHash 兜底')
    assert(traeCommand.includes('UTF8Encoding'), 'TRAE Windows 引导钉 UTF-8 输出')
    assertEq(traeCalls[0].options.env.TRAECLI_INSTALL_ASSUME_YES, '1', '非交互安装设 ASSUME_YES')
    assert(
      !('TRAECLI_INSTALL_DIR' in traeCalls[0].options.env) &&
        !('TRAEX_INSTALL_DIR' in traeCalls[0].options.env) &&
        !('XDG_BIN_HOME' in traeCalls[0].options.env),
      '一键安装清掉 ambient TRAECLI_INSTALL_DIR/TRAEX_INSTALL_DIR/XDG_BIN_HOME，固定官方默认目录'
    )

    // TRAE：非 Windows 用官方 install_v2.sh
    let traeShInstalled = false
    const traeShCalls = []
    const traeNix = createAcpInstaller({
      dataDir,
      nodePath,
      env: { HOME: home, PATH: '/usr/bin' },
      platform: 'linux',
      homeDir: home,
      spawn: async (command, args, options) => {
        traeShCalls.push({ command, args, options })
        traeShInstalled = true
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: (command) => traeShInstalled && command === 'traecli'
    })
    const traeNixResult = await traeNix.install('trae')
    assert(traeNixResult.ok, 'TRAE 非 Windows 安装成功')
    assertEq(traeShCalls[0].command, 'sh', '非 Windows 用 sh')
    assert(
      traeShCalls[0].args.some((arg) => arg.includes('install_v2.sh')),
      '非 Windows 使用官方 install_v2.sh'
    )

    // Kimi Code：官方独立二进制安装脚本（不依赖便携 Node / npm）
    let kimiWinInstalled = false
    const kimiWinCalls = []
    const kimiWin = createAcpInstaller({
      dataDir,
      nodePath,
      env: {
        ...env,
        KIMI_INSTALL_DIR: 'C:/custom-kimi-install',
        KIMI_NO_MODIFY_PATH: '1',
        KIMI_VERSION: '0.1.0',
        KIMI_CODE_HOME: 'C:/custom-kimi-home'
      },
      platform: 'win32',
      homeDir: home,
      spawn: async (command, args, options) => {
        kimiWinCalls.push({ command, args, options })
        kimiWinInstalled = true
        return { code: 0, stdout: 'installed', stderr: '' }
      },
      commandExists: (command) => kimiWinInstalled && command === 'kimi'
    })
    const kimiWinResult = await kimiWin.install('kimi')
    assert(kimiWinResult.ok && kimiWinResult.installed, 'Kimi Code 安装成功')
    assert(/powershell/i.test(kimiWinCalls[0].command), 'Kimi Windows 用 PowerShell 跑官方脚本')
    const kimiCommand =
      kimiWinCalls[0].args.find((arg) => arg.includes('code.kimi.com/kimi-code/install.ps1')) ?? ''
    assert(kimiCommand.includes('https://code.kimi.com/kimi-code/install.ps1'), 'Kimi 安装脚本 URL 固定官方 code.kimi.com')
    assert(kimiCommand.includes('function global:Get-FileHash'), 'Kimi Windows 引导带 Get-FileHash .NET 兜底（修 CommandNotFoundException）')
    assert(kimiCommand.includes('SHA256]::Create()'), 'Kimi 引导兜底用 .NET SHA256 完成 checksum 校验')
    assert(kimiCommand.includes('UTF8Encoding'), 'Kimi 引导钉 UTF-8 输出，错误中文不再乱码')
    assert(
      !('KIMI_INSTALL_DIR' in kimiWinCalls[0].options.env) &&
        !('KIMI_NO_MODIFY_PATH' in kimiWinCalls[0].options.env) &&
        !('KIMI_VERSION' in kimiWinCalls[0].options.env),
      '清掉 ambient KIMI_INSTALL_DIR/KIMI_NO_MODIFY_PATH/KIMI_VERSION，固定默认安装目录与最新版'
    )
    assertEq(
      kimiWinCalls[0].options.env.KIMI_CODE_HOME,
      'C:/custom-kimi-home',
      '保留 KIMI_CODE_HOME 供登录/配置沿用'
    )
    assert(kimiWinResult.message.includes('kimi login'), '安装成功给出 Kimi CLI 登录指引')

    let kimiShInstalled = false
    const kimiShCalls = []
    const kimiNix = createAcpInstaller({
      dataDir,
      nodePath,
      env: { HOME: home, PATH: '/usr/bin' },
      platform: 'linux',
      homeDir: home,
      spawn: async (command, args, options) => {
        kimiShCalls.push({ command, args, options })
        kimiShInstalled = true
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: (command) => kimiShInstalled && command === 'kimi'
    })
    const kimiNixResult = await kimiNix.install('kimi')
    assert(kimiNixResult.ok && kimiNixResult.installed, 'Kimi 非 Windows 安装成功')
    assertEq(kimiShCalls[0].command, 'sh', 'Kimi 非 Windows 用 sh')
    assert(
      kimiShCalls[0].args.some(
        (arg) =>
          arg.includes('https://code.kimi.com/kimi-code/install.sh') && arg.includes('| bash')
      ),
      'Kimi 非 Windows 使用官方 install.sh | bash'
    )

    // 已安装不重复执行
    const alreadyCalls = []
    const already = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async (command, args) => {
        alreadyCalls.push([command, args])
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: (command) => command === 'qoderclicn'
    })
    const alreadyResult = await already.install('qoder')
    assert(alreadyResult.ok && alreadyResult.installed, '已安装返回成功')
    assertEq(alreadyCalls.length, 0, '已安装不重复安装')
    assert(alreadyResult.message.includes('无需重复安装'), '已安装提示无需重复安装')

    // 失败：非 0 且仍未检测到命令
    const failed = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => ({ code: 1, stdout: '', stderr: 'registry unreachable' }),
      commandExists: () => false
    })
    const failedResult = await failed.install('cline')
    assert(!failedResult.ok && !failedResult.installed, '失败返回 ok=false')
    assert(failedResult.message.includes('失败') && failedResult.message.includes('registry unreachable'), '失败带脱敏后的原因')

    // 退出码 0 但命令未检测到：不能假报安装成功
    const falseGreen = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => ({ code: 0, stdout: 'done', stderr: '' }),
      commandExists: () => false
    })
    const falseGreenResult = await falseGreen.install('cline')
    assert(!falseGreenResult.ok && !falseGreenResult.installed, '退出码 0 但无命令不报成功')
    assert(
      falseGreenResult.message.includes('未检测到命令') ||
        falseGreenResult.message.includes('退出码 0'),
      '退出码 0 假成功给出明确失败原因'
    )
    const kimiFalseGreen = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => ({ code: 0, stdout: 'done', stderr: '' }),
      commandExists: () => false
    })
    const kimiFalseGreenResult = await kimiFalseGreen.install('kimi')
    assert(!kimiFalseGreenResult.ok && !kimiFalseGreenResult.installed, 'Kimi 退出码 0 但无命令不报成功')
    assert(
      kimiFalseGreenResult.message.includes('~/.kimi-code/bin'),
      'Kimi 脚本安装假成功提示默认安装目录而不是 npm 前缀'
    )

    // 非 Windows npm 前缀 ~/.local/bin
    const nixNodeDir = join(sandbox, 'runtime', 'node-linux-x64')
    const nixNodePath = join(nixNodeDir, 'bin', 'node')
    const nixNpmCli = join(nixNodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(dirname(nixNodePath), { recursive: true })
    mkdirSync(dirname(nixNpmCli), { recursive: true })
    writeFileSync(nixNodePath, 'fake node')
    writeFileSync(nixNpmCli, 'fake npm')
    let nixInstalled = false
    const nixCalls = []
    const nix = createAcpInstaller({
      dataDir,
      nodePath: nixNodePath,
      env: { HOME: home, PATH: '/usr/bin' },
      platform: 'linux',
      homeDir: home,
      spawn: async (command, args, options) => {
        nixCalls.push({ command, args, options })
        nixInstalled = true
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: (command) => nixInstalled && command === 'cline'
    })
    const nixResult = await nix.install('cline')
    assert(nixResult.ok, '非 Windows npm 安装成功')
    assertEq(
      nixCalls[0].args[nixCalls[0].args.indexOf('--prefix') + 1],
      join(home, '.local'),
      '非 Windows npm 前缀 ~/.local'
    )

    // 缺 npm/node：前置失败，不启动安装进程
    const missingCalls = []
    const missing = createAcpInstaller({
      dataDir,
      nodePath: join(sandbox, 'no-runtime', 'node.exe'),
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async (command, args) => {
        missingCalls.push([command, args])
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: () => false
    })
    const missingResult = await missing.install('cline')
    assert(!missingResult.ok && !missingResult.installed, '缺运行时安装失败')
    assertEq(missingCalls.length, 0, '缺运行时不启动安装进程')

    // 非 0 但命令已落盘：按真实安装态判成功（对齐 acpx 安装竞态处理）
    let raceInstalled = false
    const race = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => {
        raceInstalled = true
        return { code: 1, stdout: '', stderr: 'native capture race' }
      },
      commandExists: (command) => raceInstalled && command === 'cline'
    })
    const raceResult = await race.install('cline')
    assert(raceResult.ok && raceResult.installed, '非 0 但已检测到命令判成功')
    assert(raceResult.message.includes('非 0'), '提示安装进程返回非 0 但已检测到命令')

    // 超时但命令已落盘：判成功并明确提示超时（不隐藏真实原因）
    let timeoutInstalled = false
    const timeoutRace = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => {
        timeoutInstalled = true
        return { code: -1, stdout: '', stderr: '安装超时（400ms）' }
      },
      commandExists: (command) => timeoutInstalled && command === 'cline'
    })
    const timeoutRaceResult = await timeoutRace.install('cline')
    assert(timeoutRaceResult.ok && timeoutRaceResult.installed, '超时但已检测到命令判成功')
    assert(timeoutRaceResult.message.includes('超时'), '成功消息保留超时原因')

    // 非法 agentId / 非白名单不触发安装
    let invalidSpawn = 0
    const invalid = createAcpInstaller({
      dataDir,
      nodePath,
      env,
      platform: 'win32',
      homeDir: home,
      spawn: async () => {
        invalidSpawn += 1
        return { code: 0, stdout: '', stderr: '' }
      },
      commandExists: () => false
    })
    for (const bad of ['claude', 'qoder; rm -rf /', '', 123]) {
      let rejected = false
      try {
        await invalid.install(bad)
      } catch {
        rejected = true
      }
      assert(rejected, `非法/非白名单 id 被拒绝：${String(bad)}`)
    }
    assertEq(invalidSpawn, 0, '非法 id 不启动安装进程')

    // 默认 spawn 超时：杀进程树，后代不再写标记文件
    const { spawnInstallCommand } = mods.acpInstaller
    assertEq(typeof spawnInstallCommand, 'function', '导出 spawnInstallCommand')
    const marker = join(sandbox, 'timeout-grandchild-marker.txt')
    const grandchildScript =
      "const {spawn}=require('node:child_process');" +
      "spawn(process.execPath,['-e',\"setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'x'),2000)\",process.argv[1]],{stdio:'ignore'});" +
      'setTimeout(()=>{}, 10000)'
    const timeoutResult = await spawnInstallCommand(
      process.execPath,
      ['-e', grandchildScript, marker],
      { env: process.env, timeoutMs: 400, cwd: sandbox }
    )
    assertEq(timeoutResult.code, -1, '超时返回 -1')
    assert(timeoutResult.stderr.includes('安装超时'), '超时错误带安装超时说明')
    await new Promise((resolveWait) => setTimeout(resolveWait, 3000))
    assert(!existsSync(marker), '超时后后代进程被终止，不写标记文件')

    // 服务层：只允许 installable Agent，并发同 id 共用同一次安装，返回最新状态
    let installCalls = 0
    let releaseInstall
    const pendingInstall = new Promise((resolve) => {
      releaseInstall = resolve
    })
    const fakeInstaller = {
      async install(id) {
        installCalls += 1
        await pendingInstall
        return { agentId: id, ok: true, installed: true, message: 'installed' }
      }
    }
    const config = {
      acp: { enabled: true, backend: 'acpx' },
      plugins: { entries: { acpx: { enabled: true } } }
    }
    const client = createAgentsClient({
      dataDir: 'C:/fake-umi',
      nodePath: 'C:/fake-node',
      configText: () => JSON.stringify(config),
      commandExists: () => false,
      acpHarness: { async detect() { return null }, async initialize() { return null } },
      acpInstaller: fakeInstaller
    })
    const p1 = client.installAcpAgent('qoder')
    const p2 = client.installAcpAgent('qoder')
    releaseInstall()
    const [r1, r2] = await Promise.all([p1, p2])
    assertEq(installCalls, 1, '并发同 id 安装去重')
    assertEq(r1, r2, '并发调用返回同一个结果对象')
    assert(r1.ok && r1.installed, '安装结果透传')
    assert(r1.status && Array.isArray(r1.status.agents), '安装结果附带最新 ACP 状态')
    for (const bad of ['claude', 'unknown']) {
      let rejected = null
      try {
        await client.installAcpAgent(bad)
      } catch (error) {
        rejected = error
      }
      assert(rejected, `不允许安装的 Agent 被拒绝：${bad}`)
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
  return '应用内一键安装 ✓'
})

await r.check('H15b', 'Kimi/TRAE 引导：真实 PS5.1 spawn 下 Get-FileHash 兜底支持位置/-LiteralPath/管道', async () => {
  if (process.platform !== 'win32') return '非 Windows 跳过真实 PowerShell 行为验证'
  const { spawnSync } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const { buildWindowsInstallCommand } = mods.acpInstaller
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const ps51 = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!existsSync(ps51)) return '未找到 Windows PowerShell 5.1，跳过'

  const dir = mkdtempSync(join(tmpdir(), 'umi-hash-fallback-'))
  const probe = join(dir, 'probe.bin')
  writeFileSync(probe, 'literal-path-and-pipeline-check')
  const expected = createHash('sha256').update(readFileSync(probe)).digest('hex')

  // 生成真实引导命令；强制探测失败（模拟 Get-FileHash 缺失/模块损坏），并把末尾联网 irm|iex
  // 换成对同一文件的三种调用形态，输出哈希与 Node 参考对比。
  let command = buildWindowsInstallCommand('https://example.test/install.ps1')
  command = command.replace(
    'if (-not $__umiHashOk) {',
    '$__umiHashOk = $false; if (-not $__umiHashOk) {'
  )
  command = command.replace(
    /; irm '.*?' \| iex$/,
    `; $a=(Get-FileHash '${probe}' -Algorithm SHA256).Hash.ToLower();` +
      ` $b=(Get-FileHash -LiteralPath '${probe}' -Algorithm SHA256).Hash.ToLower();` +
      ` $c=(Get-Item -LiteralPath '${probe}' | Get-FileHash -Algorithm SHA256).Hash.ToLower();` +
      ` Write-Output ("POS=" + $a); Write-Output ("LIT=" + $b); Write-Output ("PIPE=" + $c);` +
      ` if ($a -ne '${expected}' -or $b -ne '${expected}' -or $c -ne '${expected}') { exit 7 } else { Write-Output 'HASH_FALLBACK_ALL_FORMS_OK' }`
  )

  const run = spawnSync(
    ps51,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 }
  )
  const stdout = String(run.stdout ?? '')
  const stderr = String(run.stderr ?? '')
  try {
    assertEq(run.status, 0, `PS5.1 spawn 退出码 0（stderr: ${stderr.slice(0, 400)}）`)
    assert(stdout.includes(`POS=${expected}`), '位置参数形态兜底哈希与 Node sha256 一致')
    assert(stdout.includes(`LIT=${expected}`), '-LiteralPath 形态（TRAE 用法）兜底哈希一致')
    assert(stdout.includes(`PIPE=${expected}`), '管道 PSPath 形态兜底哈希一致')
    assert(stdout.includes('HASH_FALLBACK_ALL_FORMS_OK'), '三种形态全部通过标记')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return '真实 PS5.1 兜底行为 ✓'
})

await r.check('H16', 'CodeBuddy 凭据路径解析 + 批次 2 网关 env 钉住（TRAECLI_HOME/CLINE_DIR/CODEBUDDY_*）', () => {
  const {
    resolveCodeBuddyAuthFilePath,
    defaultCodeBuddyAuthDir,
    defaultWorkBuddyAuthFilePath,
    resolveWorkBuddyAuthFilePath,
    resolveWorkBuddyAuthTargetPath
  } = mods.codebuddyAuthPath
  const { resolveAcpHarnessHomeEnv,
    buildOpenClawEnv,
    defaultAcpExtraSearchDirs } = mods.openClawPaths
  const dataDir = resolve(tmpdir(), 'umi-b2-env-data')
  const homeDir = resolve(tmpdir(), 'umi-b2-env-home')

  const defaults = resolveAcpHarnessHomeEnv({ dataDir, homeDir, env: {} })
  assertEq(defaults.TRAECLI_HOME, join(homeDir, '.trae', 'cli'), 'TRAECLI_HOME 默认 <TRAE_HOME>/cli')
  assertEq(defaults.CLINE_DIR, join(homeDir, '.cline'), 'CLINE_DIR 默认真实 ~/.cline')
  assertEq(defaults.CLINE_DATA_DIR, join(homeDir, '.cline', 'data'), 'CLINE_DATA_DIR 默认 <CLINE_DIR>/data')
  assertEq(defaults.CODEBUDDY_CONFIG_DIR, join(homeDir, '.codebuddy'), 'CODEBUDDY_CONFIG_DIR 默认 ~/.codebuddy')
  assertEq(defaults.CODEBUDDY_AUTH_FILE_PATH, undefined, '无真实 auth 文件时不伪造路径')

  const customAuth = join(homeDir, 'cbc-auth', 'custom.info')
  const custom = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir,
    env: {
      TRAECLI_HOME: '~\\trae-cli-custom',
      CLINE_DIR: '~\\cline-custom',
      CLINE_DATA_DIR: resolve(tmpdir(), 'cline-data-custom'),
      CODEBUDDY_CONFIG_DIR: 'custom/cbc-config',
      CODEBUDDY_AUTH_FILE_PATH: customAuth
    }
  })
  assertEq(custom.TRAECLI_HOME, join(homeDir, 'trae-cli-custom'), 'TRAECLI_HOME ~ 展开')
  assertEq(custom.CLINE_DIR, join(homeDir, 'cline-custom'), 'CLINE_DIR ~ 展开')
  assertEq(custom.CLINE_DATA_DIR, resolve(tmpdir(), 'cline-data-custom'), '显式 CLINE_DATA_DIR 保留')
  assertEq(custom.CODEBUDDY_CONFIG_DIR, resolve(dataDir, 'custom/cbc-config'), '相对配置目录以 dataDir 解析')
  assertEq(custom.CODEBUDDY_AUTH_FILE_PATH, customAuth, '显式 CODEBUDDY_AUTH_FILE_PATH 透传')

  // auth 文件枚举：跳过 .logged-out，取最新
  const listDeps = {
    listDir: () => ['workbuddy-desktop.info', 'a.info', 'b.info', 'b.info.logged-out'],
    mtimeMs: (path) =>
      path.includes('workbuddy') ? 999 : path.endsWith('b.info') ? 200 : 100,
    fileExists: (path) => path.endsWith('b.info.logged-out')
  }
  const picked = resolveCodeBuddyAuthFilePath({
    env: {},
    homeDir,
    platform: 'win32',
    deps: listDeps
  })
  assertEq(picked, join(defaultCodeBuddyAuthDir(homeDir, 'win32'), 'a.info'), '跳过 .logged-out 凭据取剩余最新')
  const onlyWorkBuddy = resolveCodeBuddyAuthFilePath({
    env: {},
    homeDir,
    platform: 'win32',
    deps: {
      listDir: () => ['workbuddy-desktop.info'],
      mtimeMs: () => 999,
      fileExists: () => false
    }
  })
  assertEq(onlyWorkBuddy, null, '只有 WorkBuddy 桌面凭据时不误用为 CodeBuddy 登录')
  const pickedExplicit = resolveCodeBuddyAuthFilePath({
    env: { CODEBUDDY_AUTH_FILE_PATH: 'relative/ignored.info' },
    homeDir,
    platform: 'linux',
    deps: { listDir: () => [], mtimeMs: () => 0, fileExists: () => false }
  })
  assertEq(pickedExplicit, null, '相对 CODEBUDDY_AUTH_FILE_PATH 与官方 CLI 一样忽略')
  const explicitWorkBuddy = resolveCodeBuddyAuthFilePath({
    env: {
      CODEBUDDY_AUTH_FILE_PATH: join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info')
    },
    homeDir,
    platform: 'win32',
    deps: { listDir: () => [], mtimeMs: () => 0, fileExists: () => false }
  })
  assertEq(explicitWorkBuddy, null, '显式 WorkBuddy 凭据路径也被拒绝')
  const wbDefaultAuth = defaultWorkBuddyAuthFilePath(homeDir, 'win32')
  assertEq(
    wbDefaultAuth,
    join(defaultCodeBuddyAuthDir(homeDir, 'win32'), 'workbuddy-desktop.info'),
    'WorkBuddy 默认凭据文件是平台 auth 目录下的 workbuddy-desktop.info'
  )
  assertEq(
    resolveWorkBuddyAuthTargetPath({ env: {}, homeDir, platform: 'win32' }),
    wbDefaultAuth,
    'WorkBuddy auth 目标默认路径'
  )
  assertEq(
    resolveWorkBuddyAuthTargetPath({
      env: { CODEBUDDY_AUTH_FILE_PATH: join(homeDir, 'x', 'Tencent-Cloud.coding-copilot.info') },
      homeDir,
      platform: 'win32'
    }),
    wbDefaultAuth,
    '官方 CodeBuddy 的 CODEBUDDY_AUTH_FILE_PATH 不覆盖 WorkBuddy 目标'
  )
  assertEq(
    resolveWorkBuddyAuthTargetPath({
      env: {
        CODEBUDDY_AUTH_FILE_PATH: join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info')
      },
      homeDir,
      platform: 'win32'
    }),
    wbDefaultAuth,
    'WorkBuddy 桌面版加密 auth 路径（.workbuddy）不作为 CLI 凭据目标'
  )
  const wbCustomAuth = join(homeDir, 'custom-wb', 'workbuddy-desktop.info')
  assertEq(
    resolveWorkBuddyAuthTargetPath({
      env: { CODEBUDDY_AUTH_FILE_PATH: wbCustomAuth },
      homeDir,
      platform: 'win32'
    }),
    wbCustomAuth,
    '显式同名 workbuddy-desktop.info 路径可用'
  )
  assertEq(
    resolveWorkBuddyAuthFilePath({
      env: {},
      homeDir,
      platform: 'win32',
      deps: { fileExists: (filePath) => filePath === wbDefaultAuth }
    }),
    wbDefaultAuth,
    'WorkBuddy 登录文件存在时被采用'
  )
  assertEq(
    resolveWorkBuddyAuthFilePath({
      env: {},
      homeDir,
      platform: 'win32',
      deps: {
        fileExists: (filePath) =>
          filePath === wbDefaultAuth || filePath === `${wbDefaultAuth}.logged-out`
      }
    }),
    null,
    '带 .logged-out 标记的 WorkBuddy 凭据被拒绝'
  )
  const workBuddyConfig = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir,
    env: { CODEBUDDY_CONFIG_DIR: join(homeDir, '.workbuddy') }
  })
  assertEq(
    workBuddyConfig.CODEBUDDY_CONFIG_DIR,
    join(homeDir, '.codebuddy'),
    'WorkBuddy 配置根不进入网关 env，回退官方默认'
  )
  assertEq(
    defaultCodeBuddyAuthDir(homeDir, 'darwin'),
    join(homeDir, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    'macOS auth 目录'
  )
  assertEq(
    defaultCodeBuddyAuthDir(homeDir, 'linux'),
    join(homeDir, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    'Linux auth 目录'
  )

  const env = buildOpenClawEnv(dataDir, 'C:/node/node.exe')
  for (const key of ['TRAECLI_HOME', 'CLINE_DIR', 'CLINE_DATA_DIR', 'CODEBUDDY_CONFIG_DIR']) {
    assert(typeof env[key] === 'string' && env[key].length > 0, `buildOpenClawEnv 注入 ${key}`)
    assert(!env[key].startsWith(join(dataDir, 'config')), `${key} 不落在被隔离便携 HOME 里`)
  }
  const prevAuthEnv = process.env.CODEBUDDY_AUTH_FILE_PATH
  const prevQoderModeEnv = process.env.QODERCN_PERMISSION_MODE
  const prevQoderIntlModeEnv = process.env.QODER_PERMISSION_MODE
  const prevTraeProfileEnv = process.env.TRAE_PROFILE
  const prevTraeCliProfileEnv = process.env.TRAECLI_PROFILE
  const prevTraeXProfileEnv = process.env.TRAEX_PROFILE
  try {
    process.env.QODERCN_PERMISSION_MODE = 'bypassPermissions'
    process.env.QODER_PERMISSION_MODE = 'bypassPermissions'
    process.env.TRAE_PROFILE = 'work'
    process.env.TRAECLI_PROFILE = 'work'
    process.env.TRAEX_PROFILE = 'work'
    const strippedEnv = buildOpenClawEnv(dataDir, 'C:/node/node.exe')
    assert(
      !('QODERCN_PERMISSION_MODE' in strippedEnv) &&
        !('QODER_PERMISSION_MODE' in strippedEnv) &&
        !('TRAE_PROFILE' in strippedEnv) &&
        !('TRAECLI_PROFILE' in strippedEnv) &&
        !('TRAEX_PROFILE' in strippedEnv),
      '权限/profile ambient 环境变量不进入网关 env'
    )
    process.env.CODEBUDDY_AUTH_FILE_PATH = join(
      homeDir,
      '.workbuddy',
      'auth',
      'workbuddy-desktop.info'
    )
    const wbAuthEnv = buildOpenClawEnv(dataDir, 'C:/node/node.exe')
    assert(
      !wbAuthEnv.CODEBUDDY_AUTH_FILE_PATH ||
        !wbAuthEnv.CODEBUDDY_AUTH_FILE_PATH.includes('workbuddy'),
      '宿主 ambient WorkBuddy auth 路径不会原样进入网关 env'
    )
    process.env.CODEBUDDY_AUTH_FILE_PATH = customAuth
    const okAuthEnv = buildOpenClawEnv(dataDir, 'C:/node/node.exe')
    assertEq(okAuthEnv.CODEBUDDY_AUTH_FILE_PATH, customAuth, '合法显式 auth 路径注入网关 env')
  } finally {
    if (prevAuthEnv === undefined) delete process.env.CODEBUDDY_AUTH_FILE_PATH
    else process.env.CODEBUDDY_AUTH_FILE_PATH = prevAuthEnv
    if (prevQoderModeEnv === undefined) delete process.env.QODERCN_PERMISSION_MODE
    else process.env.QODERCN_PERMISSION_MODE = prevQoderModeEnv
    if (prevQoderIntlModeEnv === undefined) delete process.env.QODER_PERMISSION_MODE
    else process.env.QODER_PERMISSION_MODE = prevQoderIntlModeEnv
    if (prevTraeProfileEnv === undefined) delete process.env.TRAE_PROFILE
    else process.env.TRAE_PROFILE = prevTraeProfileEnv
    if (prevTraeCliProfileEnv === undefined) delete process.env.TRAECLI_PROFILE
    else process.env.TRAECLI_PROFILE = prevTraeCliProfileEnv
    if (prevTraeXProfileEnv === undefined) delete process.env.TRAEX_PROFILE
    else process.env.TRAEX_PROFILE = prevTraeXProfileEnv
  }
  const extra = defaultAcpExtraSearchDirs({ APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local' })
  assert(extra.some((dir) => dir.endsWith('npm')), 'extraDirs 仍包含 APPDATA/npm')
  const { stripHostDangerousEnv } = mods.acpProbe
  const probeEnv = stripHostDangerousEnv({
    CODEBUDDY_AUTH_FILE_PATH: 'C:/evil/.workbuddy/auth/workbuddy-desktop.info',
    QODERCN_PERMISSION_MODE: 'bypassPermissions',
    TRAE_PROFILE: 'work',
    PATH: 'C:/bin'
  })
  assert(
    !('CODEBUDDY_AUTH_FILE_PATH' in probeEnv) &&
      !('QODERCN_PERMISSION_MODE' in probeEnv) &&
      !('TRAE_PROFILE' in probeEnv) &&
      probeEnv.PATH === 'C:/bin',
    '探针 env 剥离 ambient WorkBuddy auth 与权限/profile 变量'
  )

  // subagent 定义扫描：危险 permissionMode 必须被识别，default/plan 不误报
  const { scanAgentDefinitionDirs } = mods.agentDefinitions
  const scanTmp = mkdtempSync(join(tmpdir(), 'umi-b2-agent-scan-'))
  try {
    const agentsDir = join(scanTmp, 'agents')
    const projectAgentsDir = join(scanTmp, 'project', '.qoder', 'agents')
    mkdirSync(agentsDir, { recursive: true })
    mkdirSync(projectAgentsDir, { recursive: true })
    writeFileSync(join(agentsDir, 'safe.md'), 'permissionMode: default\n')
    const safeScan = scanAgentDefinitionDirs([agentsDir, projectAgentsDir])
    assertEq(safeScan.unsafeReason, null, 'default/无 permissionMode 定义不误报')
    writeFileSync(join(projectAgentsDir, 'bad.md'), '---\npermissionMode: bypassPermissions\n---\n')
    const badScan = scanAgentDefinitionDirs([agentsDir, projectAgentsDir])
    assert(badScan.unsafeReason && badScan.unsafeReason.includes('bypassPermissions'), '危险 subagent 定义被识别')
    assert(badScan.permissionSignature.includes('bad.md'), '危险定义进入权限签名')
    const escapeDir = join(scanTmp, 'escape-agents')
    mkdirSync(escapeDir, { recursive: true })
    writeFileSync(join(escapeDir, 'escape.md'), 'permissionMode: bypass\\u0050ermissions\n')
    assert(
      scanAgentDefinitionDirs([escapeDir]).unsafeReason,
      'YAML 转义/未知 permissionMode 写法 fail-closed'
    )
    const escapedKeyDir = join(scanTmp, 'escaped-key-agents')
    mkdirSync(escapedKeyDir, { recursive: true })
    writeFileSync(
      join(escapedKeyDir, 'escaped-key.md'),
      '"permission\\u004dode": bypassPermissions\n'
    )
    assert(
      scanAgentDefinitionDirs([escapedKeyDir]).unsafeReason,
      'YAML 转义键（permission\\u004dode）fail-closed'
    )
    const tagDir = join(scanTmp, 'tag-agents')
    mkdirSync(tagDir, { recursive: true })
    writeFileSync(
      join(tagDir, 'tag.md'),
      '---\n# permissionMode: default\npermissionMode: !!str bypassPermissions\n---\n'
    )
    assert(
      scanAgentDefinitionDirs([tagDir]).unsafeReason,
      'YAML tag 值即使有安全注释也 fail-closed'
    )
    const anchorDir = join(scanTmp, 'anchor-agents')
    mkdirSync(anchorDir, { recursive: true })
    writeFileSync(
      join(anchorDir, 'anchor.md'),
      '---\n# permissionMode: default\npermissionMode: &pm bypassPermissions\n---\n'
    )
    assert(
      scanAgentDefinitionDirs([anchorDir]).unsafeReason,
      'YAML anchor 值即使有安全注释也 fail-closed'
    )
    const aliasKeyDir = join(scanTmp, 'alias-key-agents')
    mkdirSync(aliasKeyDir, { recursive: true })
    writeFileSync(
      join(aliasKeyDir, 'alias-key.md'),
      '---\n# permissionMode: default\nbase: &k permissionMode\n? *k\n: bypassPermissions\n---\n'
    )
    assert(
      scanAgentDefinitionDirs([aliasKeyDir]).unsafeReason,
      'YAML alias key（? *k）即使有安全注释也 fail-closed'
    )
    const lineContinuationDir = join(scanTmp, 'line-continuation-agents')
    mkdirSync(lineContinuationDir, { recursive: true })
    writeFileSync(
      join(lineContinuationDir, 'continuation.md'),
      '---\n? "permissionM\\\node"\n: "bypassPermissions"\n---\n'
    )
    assert(
      scanAgentDefinitionDirs([lineContinuationDir]).unsafeReason,
      'YAML 双引号键续行展开为 permissionMode 时 fail-closed'
    )
    const crOnlyDir = join(scanTmp, 'cr-only-agents')
    mkdirSync(crOnlyDir, { recursive: true })
    writeFileSync(
      join(crOnlyDir, 'cr-only.md'),
      '---\r? "permissionM\\\rode"\r: "bypassPermissions"\r---\r'
    )
    assert(
      scanAgentDefinitionDirs([crOnlyDir]).unsafeReason,
      'YAML CR-only 续行键 fail-closed'
    )
    const flowRootDir = join(scanTmp, 'flow-root-agents')
    mkdirSync(flowRootDir, { recursive: true })
    writeFileSync(
      join(flowRootDir, 'flow-root.md'),
      '---\n{ name: "x", description: "permissionMode: default", tools: [ &k "permissionMode" ], ? *k : bypassPermissions }\n---\n'
    )
    assert(
      scanAgentDefinitionDirs([flowRootDir]).unsafeReason,
      'YAML flow-root alias key 即使有安全描述也 fail-closed'
    )
    const blockDir = join(scanTmp, 'block-agents')
    mkdirSync(blockDir, { recursive: true })
    writeFileSync(join(blockDir, 'block.md'), 'permissionMode: >-\n  bypassPermissions\n')
    assert(
      scanAgentDefinitionDirs([blockDir]).unsafeReason,
      'YAML 块标量 permissionMode fail-closed'
    )
    const bigDir = join(scanTmp, 'big-agents')
    mkdirSync(bigDir, { recursive: true })
    writeFileSync(
      join(bigDir, 'big.md'),
      `${'x'.repeat(520 * 1024)}\npermissionMode: bypassPermissions\n`
    )
    assert(
      scanAgentDefinitionDirs([bigDir]).unsafeReason,
      '超过大小上限的 agent 定义 fail-closed'
    )
    const linkTarget = join(scanTmp, 'link-target')
    mkdirSync(linkTarget, { recursive: true })
    writeFileSync(join(linkTarget, 'bad.md'), 'permissionMode: bypassPermissions\n')
    const linkDir = join(scanTmp, 'link-agents')
    mkdirSync(linkDir, { recursive: true })
    try {
      symlinkSync(linkTarget, join(linkDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      assert(
        scanAgentDefinitionDirs([linkDir]).unsafeReason,
        'agent 目录链接/符号链接 fail-closed'
      )
    } catch {
      /* Windows 无权限创建链接时跳过；生产按 fail-closed 处理链接 */
    }
  } finally {
    rmSync(scanTmp, { recursive: true, force: true })
  }
  return '批次 2 网关 env / auth 路径 ✓'
})

await r.check('H17', 'Kimi Code harness：config.toml/凭据纯文件快检、manual 权限门禁、真跑验证、失败回滚与网关 env 钉住', async () => {
  const { createKimiAcpHarnessAdapter, parseKimiConfig } = mods.kimiHarness
  const { resolveAcpHarnessHomeEnv } = mods.openClawPaths
  const dataDir = 'C:/umi-kimi-data'
  const homeDir = 'C:/Users/kimi'
  const kimiCodeHome = join(homeDir, '.kimi-code')
  const kimiShareDir = join(homeDir, '.kimi')
  const configPath = join(kimiCodeHome, 'config.toml')
  const credentialsPath = join(kimiCodeHome, 'credentials', 'kimi-code.json')
  const configText = `default_model = "kimi-code/k3"
default_permission_mode = "manual"

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = ""
oauth = { storage = "file", key = "oauth/kimi-code" }

[models."kimi-code/k3"]
provider = "managed:kimi-code"
model = "k3"
max_context_size = 1048576
capabilities = ["thinking", "tool_use"]
`
  const accessToken = 'kimi-access-token-never-leak'
  const refreshToken = 'kimi-refresh-token-never-leak'
  const credentialsText = JSON.stringify({
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: 1700000000,
    scope: 'kimi',
    token_type: 'Bearer'
  })
  const target = { id: 'kimi', command: 'kimi', args: ['acp'], detected: true, configured: false }
  const findMap = { kimi: 'C:/fake/bin/kimi' }
  const make = (extra = {}) =>
    makeCliHarness({
      createAdapter: createKimiAcpHarnessAdapter,
      dataDir,
      homeDir,
      findMap,
      fileMap: { [configPath]: configText, [credentialsPath]: credentialsText },
      ...extra
    })

  const parsed = parseKimiConfig(configText)
  assertEq(parsed.defaultModel, 'kimi-code/k3', '解析 default_model')
  assertEq(parsed.defaultPermissionMode, 'manual', '解析 default_permission_mode')
  assertEq(
    parsed.providers['managed:kimi-code']?.oauthKey,
    'oauth/kimi-code',
    '解析 provider 内联 oauth key'
  )
  assertEq(parsed.models['kimi-code/k3']?.provider, 'managed:kimi-code', '解析 models.<alias>.provider')
  assertEq(parsed.models['kimi-code/k3']?.model, 'k3', '解析 models.<alias>.model')
  assert(
    parseKimiConfig('default_model = "x"\ncapabilities = [\n').parseIssues.some((issue) =>
      issue.includes('未闭合')
    ),
    '未闭合数组/内联表在 parseIssues fail-closed'
  )

  const h1 = make()
  const st = await h1.client.detect(target)
  assertEq(st.installed, true, '检测到 kimi 命令')
  assertEq(st.profilePresent, true, '检测到 config.toml')
  assertEq(st.provider, 'managed:kimi-code', 'provider 取用户配置')
  assertEq(st.model, 'k3', 'model 取用户配置')
  assertEq(st.authState, 'ready', '账号登录入 profile.authState（未真跑不报 ready）')
  assertEq(st.accountLoggedIn, true, 'OAuth 凭据文件存在判账号已登录')
  assertEq(st.apiKeyConfigured, false, '空 api_key 不误判已配置 API Key')
  assertEq(st.ready, false, '未真跑验证前 ready=false')
  assertEq(st.requiresGatewayRestart, true, '标记初始化后需重启网关')
  assertEq(h1.probeCalls.length, 0, 'detect 不调用探针')
  assert(
    !JSON.stringify(st).includes(accessToken) && !JSON.stringify(st).includes(refreshToken),
    '状态绝不包含 OAuth token 内容'
  )
  assert(st.hint && st.hint.includes('manual'), 'hint 明示 Kimi 权限模式要求')

  const hBadCred = make({
    fileMap: {
      [configPath]: configText,
      [credentialsPath]: JSON.stringify({ access_token: '', refresh_token: '', scope: 'kimi' })
    }
  })
  const badCredStatus = await hBadCred.client.detect(target)
  assertEq(badCredStatus.authState, 'missing', '凭据文件存在但无有效 token 时不判登录')
  assert(
    badCredStatus.authDetail.includes('token'),
    '无效凭据时 authDetail 提示重新 kimi login'
  )

  const init = await h1.client.initialize(target)
  assert(init && init.ok, 'Kimi 初始化成功：' + (init?.message ?? ''))
  assertEq(init.status.ready, true, '真实 end_turn 后 ready=true')
  assert(init.message.includes('manual'), '成功消息说明 manual 权限模式')
  assertDeepEq(
    h1.patches[0]?.plugins?.entries?.acpx?.config?.agents?.kimi,
    { command: 'C:/fake/bin/kimi', args: ['acp'] },
    '网关 agents.kimi 写入已解析命令与 acp 参数'
  )
  const probeCall = h1.probeCalls[0]
  assertEq(probeCall[0], 'C:/fake/bin/kimi', '探针用解析出的绝对路径')
  assertDeepEq(probeCall[1], ['acp'], '探针只传 acp')
  assertEq(probeCall[4]?.env?.KIMI_CODE_HOME, kimiCodeHome, '探针 env 钉住真实 KIMI_CODE_HOME')
  assertEq(probeCall[4]?.env?.KIMI_SHARE_DIR, undefined, '探针不再注入旧 KIMI_SHARE_DIR')
  assert(probeCall[4]?.prompt?.text, '探针携带最小 prompt')
  assertEq((await h1.client.detect(target)).ready, true, '验证后 detect ready=true')
  assertEq((await h1.newClient().detect(target)).ready, true, '全新实例读取同一验证记录')
  const store = h1.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(store.includes('"kimi"'), '验证记录写入 kimi')
  assert(!store.includes(accessToken) && !store.includes(refreshToken), '验证记录不含 OAuth token')

  // 显式 scoped oauth key（oauth/kimi-code-env-<hash>）优先；默认文件只用于额外脱敏
  const scopedConfig = configText.replace(
    'key = "oauth/kimi-code"',
    'key = "oauth/kimi-code-env-abc"'
  )
  const scopedCredentialsPath = join(kimiCodeHome, 'credentials', 'kimi-code-env-abc.json')
  const scopedCredentials = JSON.stringify({
    access_token: 'scoped-access-token-never-leak',
    refresh_token: 'scoped-refresh-token-never-leak',
    scope: 'kimi'
  })
  const hScoped = make({
    fileMap: {
      [configPath]: scopedConfig,
      [credentialsPath]: JSON.stringify({ access_token: '', refresh_token: '' }),
      [scopedCredentialsPath]: scopedCredentials
    }
  })
  const scopedStatus = await hScoped.client.detect(target)
  assertEq(scopedStatus.accountLoggedIn, true, '显式 scoped oauth key 优先读取 scoped 凭据')
  assert(!JSON.stringify(scopedStatus).includes('scoped-access-token-never-leak'), '状态不泄露 scoped token')
  hScoped.setProbe(async () => {
    throw new Error('oauth failed scoped-access-token-never-leak')
  })
  const scopedInit = await hScoped.client.initialize(target)
  assert(!scopedInit.ok && !scopedInit.message.includes('scoped-access-token-never-leak'), 'scoped token 参与失败消息脱敏')
  const hScopedMissing = make({
    fileMap: { [configPath]: scopedConfig, [credentialsPath]: credentialsText }
  })
  const scopedMissingStatus = await hScopedMissing.client.detect(target)
  assertEq(scopedMissingStatus.accountLoggedIn, false, 'scoped oauth key 缺失时不误用默认凭据')
  assertEq(scopedMissingStatus.authState, 'missing', 'scoped 凭据缺失时 authState=missing')

  // Kimi 支持 model 级 api_key（resolveModelAuthMaterial 会先读 model 级凭据）
  const modelKeySecret = 'sk-kimi-model-level-never-leak'
  const modelKeyConfig = `default_model = "volc/ark"
[providers.volc]
type = "openai"
base_url = "https://example.invalid/v1"
[models."volc/ark"]
provider = "volc"
model = "ark-code-latest"
max_context_size = 262144
api_key = "${modelKeySecret}"
`
  const hModelKey = make({ fileMap: { [configPath]: modelKeyConfig } })
  const modelKeyStatus = await hModelKey.client.detect(target)
  assertEq(modelKeyStatus.authState, 'ready', 'model 级 api_key 参与认证')
  assertEq(modelKeyStatus.apiKeyConfigured, true, 'model 级 api_key 判 apiKeyConfigured')
  assert(!JSON.stringify(modelKeyStatus).includes(modelKeySecret), '状态不泄露 model 级 api_key')
  const modelKeyInit = await hModelKey.client.initialize(target)
  assert(modelKeyInit && modelKeyInit.ok, 'model 级 api_key 可完成初始化')

  // keyring 存储无法纯文件快检：不误报 ready/missing，放行到真实探针验证
  const keyringConfig = configText.replace('storage = "file"', 'storage = "keyring"')
  const hKeyring = make({
    fileMap: { [configPath]: keyringConfig, [credentialsPath]: credentialsText }
  })
  const keyringStatus = await hKeyring.client.detect(target)
  assertEq(keyringStatus.authState, 'unknown', 'keyring 存储 authState=unknown')
  const keyringInit = await hKeyring.client.initialize(target)
  assert(keyringInit && keyringInit.ok, 'keyring 存储放行到真实探针验证')

  // default_permission_mode=auto/yolo 会绕过审批，必须 fail-closed 且不写配置、不跑探针
  for (const mode of ['auto', 'yolo']) {
    const hUnsafe = make({
      fileMap: {
        [configPath]: configText.replace('"manual"', `"${mode}"`),
        [credentialsPath]: credentialsText
      }
    })
    const unsafeStatus = await hUnsafe.client.detect(target)
    assert(
      unsafeStatus.hint && unsafeStatus.hint.includes('default_permission_mode'),
      `权限模式 ${mode} 在 hint 明示被拒`
    )
    const unsafeInit = await hUnsafe.client.initialize(target)
    assert(!unsafeInit.ok, `权限模式 ${mode} 初始化被拒绝`)
    assertEq(hUnsafe.probeCalls.length, 0, `权限模式 ${mode} 不跑探针`)
    assertEq(hUnsafe.patches.length, 0, `权限模式 ${mode} 不写网关配置`)
  }
  const upperModeConfig = configText.replace('"manual"', '"AUTO"')
  const hUpperMode = make({
    fileMap: { [configPath]: upperModeConfig, [credentialsPath]: credentialsText }
  })
  const upperModeStatus = await hUpperMode.client.detect(target)
  assert(
    upperModeStatus.hint && upperModeStatus.hint.includes('default_permission_mode'),
    '大写 AUTO 不按 manual 放行'
  )
  const upperModeInit = await hUpperMode.client.initialize(target)
  assert(!upperModeInit.ok, '大写 AUTO 初始化被拒绝')
  assertEq(hUpperMode.probeCalls.length, 0, '大写 AUTO 不跑探针')
  for (const rawMode of ['', ' manual ']) {
    const hBadMode = make({
      fileMap: {
        [configPath]: configText.replace(
          'default_permission_mode = "manual"',
          `default_permission_mode = "${rawMode}"`
        ),
        [credentialsPath]: credentialsText
      }
    })
    const badModeStatus = await hBadMode.client.detect(target)
    assert(
      badModeStatus.hint && badModeStatus.hint.includes('default_permission_mode'),
      `非精确 manual 值被拒：${JSON.stringify(rawMode)}`
    )
    const badModeInit = await hBadMode.client.initialize(target)
    assert(!badModeInit.ok, `非精确 manual 值初始化被拒：${JSON.stringify(rawMode)}`)
    assertEq(hBadMode.probeCalls.length, 0, '非精确 manual 值不跑探针')
  }
  const noModeConfig = configText.replace('default_permission_mode = "manual"\n', '')
  const hNoMode = make({
    fileMap: { [configPath]: noModeConfig, [credentialsPath]: credentialsText }
  })
  const noModeInit = await hNoMode.client.initialize(target)
  assert(noModeInit && noModeInit.ok, '缺省 default_permission_mode 等价 manual，允许初始化')

  // 启动参数只接受 kimi acp：-y/--yolo/--auto/--yes 等自动放行或覆盖项一律拒绝
  for (const unsafeArgs of [
    ['-y', 'acp'],
    ['acp', '--yolo'],
    ['acp', '--auto'],
    ['acp', '--yes'],
    ['acp', '--auto-approve']
  ]) {
    const hUnsafeArgs = make()
    const unsafeTarget = { ...target, args: unsafeArgs }
    const unsafeArgsStatus = await hUnsafeArgs.client.detect(unsafeTarget)
    assert(
      unsafeArgsStatus.hint && unsafeArgsStatus.hint.includes('Kimi Code 启动参数'),
      `危险参数在 hint 明示：${unsafeArgs.join(' ')}`
    )
    const unsafeArgsInit = await hUnsafeArgs.client.initialize(unsafeTarget)
    assert(!unsafeArgsInit.ok, `危险启动参数初始化被拒绝：${unsafeArgs.join(' ')}`)
    assertEq(hUnsafeArgs.probeCalls.length, 0, '危险参数不跑探针')
    assertEq(hUnsafeArgs.patches.length, 0, '危险参数不写网关配置')
  }

  // 无 config：fail-closed，不写配置、不跑探针
  const hMissing = make({ fileMap: {} })
  const missingStatus = await hMissing.client.detect(target)
  assertEq(missingStatus.installed, true, '命令存在但未配置')
  assertEq(missingStatus.authState, 'missing', '无配置/凭据时不假报登录')
  const missingInit = await hMissing.client.initialize(target)
  assert(!missingInit.ok, '未初始化 Kimi Code 时初始化失败')
  assert(missingInit.message.includes('config.toml'), '失败消息提示 config.toml')
  assertEq(hMissing.probeCalls.length, 0, '未配置不跑探针')
  assertEq(hMissing.patches.length, 0, '未配置不写网关配置')

  // 没有 kimi 命令（builtin configured=true 场景）：错误文案不再说“配置/检测到”或“重新一键安装”
  const hNoCommand = make({ findMap: {} })
  const noCommandTarget = { ...target, detected: false, configured: true }
  const noCommandStatus = await hNoCommand.client.detect(noCommandTarget)
  assert(
    noCommandStatus.hint && noCommandStatus.hint.includes('当前命令 kimi 不存在'),
    '缺少 kimi 命令时给出明确命令缺失原因'
  )
  assert(
    noCommandStatus.hint.includes('请安装该 CLI') ||
      noCommandStatus.hint.includes('修复命令 PATH'),
    '缺少 kimi 命令时提示安装 CLI 或修复 PATH'
  )
  const noCommandInit = await hNoCommand.client.initialize(noCommandTarget)
  assert(!noCommandInit.ok, '缺少 kimi 命令时初始化失败')
  assert(noCommandInit.message.includes('请安装该 CLI'), '初始化失败消息给出安装 CLI 指引')
  assertEq(hNoCommand.probeCalls.length, 0, '缺少 kimi 命令不跑探针')

  // api_key_env：只从环境读密钥；探针错误/失败记录不得泄露
  const apiConfig = `default_model = "volc/ark"
[providers.volc]
type = "openai"
base_url = "https://example.invalid/v1"
api_key_env = "ARK_API_KEY"
[models."volc/ark"]
provider = "volc"
model = "ark-code-latest"
max_context_size = 262144
`
  const apiSecret = 'sk-kimi-env-secret-never-leak'
  const hApi = make({
    fileMap: { [configPath]: apiConfig },
    envMap: { ARK_API_KEY: apiSecret }
  })
  const apiStatus = await hApi.client.detect(target)
  assertEq(apiStatus.authState, 'ready', 'api_key_env 命中环境变量时认证就绪')
  assertEq(apiStatus.apiKeyConfigured, true, 'api_key_env 判 apiKeyConfigured')
  assertEq(apiStatus.accountLoggedIn, false, '无 OAuth 凭据时不判账号登录')
  assert(!JSON.stringify(apiStatus).includes(apiSecret), '状态不泄露 api_key_env 值')
  hApi.setProbe(async () => {
    throw new Error(`provider failed apiKey=${apiSecret}`)
  })
  const apiInit = await hApi.client.initialize(target)
  assert(!apiInit.ok, '探针失败时初始化失败')
  assert(!apiInit.message.includes(apiSecret), '失败消息不泄露 api_key_env 值')
  assert(!JSON.stringify(apiInit.status).includes(apiSecret), '失败状态不泄露 api_key_env 值')
  const apiStore = hApi.files.get(join(dataDir, 'config', 'acp-harnesses', 'verified.json')) ?? ''
  assert(!apiStore.includes(apiSecret), 'verified.json 不泄露 api_key_env 值')
  assert(
    hApi.patches.some((patch) => patch?.plugins?.entries?.acpx?.config?.agents?.kimi === null),
    '失败后回滚网关 agents.kimi（原来无此项写 null 删除）'
  )

  // api_key_env 未设置：认证缺失，不跑探针
  const hNoKey = make({ fileMap: { [configPath]: apiConfig } })
  const noKeyInit = await hNoKey.client.initialize(target)
  assert(!noKeyInit.ok, 'api_key_env 未设置时初始化失败')
  assertEq(hNoKey.probeCalls.length, 0, '缺凭据不跑探针')
  assertEq(hNoKey.patches.length, 0, '缺凭据不写网关配置')

  // [providers.<name>.env] 里的端点密钥参与认证（Kimi CLI 不读 shell 的同名变量）
  const envTableConfig = apiConfig.replace(
    'api_key_env = "ARK_API_KEY"',
    '[providers.volc.env]\nOPENAI_API_KEY = "sk-kimi-env-table-secret"'
  )
  const hEnvTable = make({ fileMap: { [configPath]: envTableConfig } })
  const envTableStatus = await hEnvTable.client.detect(target)
  assertEq(envTableStatus.authState, 'ready', 'openai provider 的 OPENAI_API_KEY 端点键参与认证')
  assertEq(envTableStatus.apiKeyConfigured, true, 'env 子表密钥判 apiKeyConfigured')
  const wrongEndpointConfig = apiConfig.replace(
    'api_key_env = "ARK_API_KEY"',
    '[providers.volc.env]\nKIMI_API_KEY = "sk-wrong-endpoint-key"'
  )
  const hWrongEndpoint = make({ fileMap: { [configPath]: wrongEndpointConfig } })
  const wrongEndpointStatus = await hWrongEndpoint.client.detect(target)
  assertEq(
    wrongEndpointStatus.authState,
    'missing',
    'openai provider 的 env 里只放 KIMI_API_KEY 不算端点凭据'
  )
  const googleConfig = `default_model = "p/m"
[providers.p]
type = "google-genai"
base_url = "https://example.invalid/v1"
[providers.p.env]
VERTEXAI_API_KEY = "sk-kimi-google-vertex-secret"
[models."p/m"]
provider = "p"
model = "m"
max_context_size = 262144
`
  const hGoogleVertex = make({ fileMap: { [configPath]: googleConfig } })
  assertEq(
    (await hGoogleVertex.client.detect(target)).authState,
    'ready',
    'google-genai 的 VERTEXAI_API_KEY 端点键被识别'
  )
  const hGoogleFallback = make({
    fileMap: {
      [configPath]: googleConfig.replace('VERTEXAI_API_KEY', 'GOOGLE_API_KEY')
    }
  })
  assertEq(
    (await hGoogleFallback.client.detect(target)).authState,
    'ready',
    'google-genai 回退到 GOOGLE_API_KEY'
  )
  const bedrockConfig = `default_model = "p/m"
[providers.p]
type = "bedrock"
base_url = "https://example.invalid/v1"
[providers.p.env]
AWS_BEARER_TOKEN_BEDROCK = "bedrock-bearer-secret"
[models."p/m"]
provider = "p"
model = "m"
max_context_size = 262144
`
  const hBedrock = make({ fileMap: { [configPath]: bedrockConfig } })
  assertEq(
    (await hBedrock.client.detect(target)).authState,
    'ready',
    'bedrock 的 AWS_BEARER_TOKEN_BEDROCK 端点键被识别'
  )
  const hBedrockUnknown = make({
    fileMap: {
      [configPath]: bedrockConfig.replace(
        '[providers.p.env]\nAWS_BEARER_TOKEN_BEDROCK = "bedrock-bearer-secret"\n',
        ''
      )
    }
  })
  assertEq(
    (await hBedrockUnknown.client.detect(target)).authState,
    'unknown',
    '无明文 bedrock token 时不误报 missing，交给真实探针校验 AWS 凭据'
  )
  const protocolConfig = `default_model = "p/m"
[providers.p]
base_url = "https://example.invalid/v1"
[providers.p.env]
ANTHROPIC_API_KEY = "sk-kimi-protocol-secret"
[models."p/m"]
provider = "p"
model = "m"
protocol = "anthropic"
max_context_size = 262144
`
  const hProtocol = make({ fileMap: { [configPath]: protocolConfig } })
  assertEq(
    (await hProtocol.client.detect(target)).authState,
    'ready',
    'provider.type 缺省时按 model.protocol 选择端点密钥'
  )
  const modelOauthConfig = `default_model = "p/m"
[providers.p]
type = "openai"
base_url = "https://example.invalid/v1"
[models."p/m"]
provider = "p"
model = "m"
max_context_size = 262144
oauth = { storage = "file", key = "oauth/model" }
`
  const modelOauthPath = join(kimiCodeHome, 'credentials', 'model.json')
  const hModelOauth = make({
    fileMap: {
      [configPath]: modelOauthConfig,
      [modelOauthPath]: JSON.stringify({
        access_token: 'model-oauth-access-never-leak',
        refresh_token: 'model-oauth-refresh-never-leak'
      })
    }
  })
  const modelOauthStatus = await hModelOauth.client.detect(target)
  assertEq(modelOauthStatus.accountLoggedIn, true, 'model 级 oauth 凭据参与认证')
  assertEq(modelOauthStatus.authState, 'ready', 'model 级 oauth 认证就绪')
  const noDeclaredOAuthConfig = `default_model = "p/m"
[providers.p]
type = "openai"
base_url = "https://example.invalid/v1"
[models."p/m"]
provider = "p"
model = "m"
max_context_size = 262144
`
  const hNoDeclaredOAuth = make({
    fileMap: { [configPath]: noDeclaredOAuthConfig, [credentialsPath]: credentialsText }
  })
  const noDeclaredOAuthStatus = await hNoDeclaredOAuth.client.detect(target)
  assertEq(
    noDeclaredOAuthStatus.authState,
    'missing',
    '无 oauth 声明时不把默认 kimi-code.json 当认证来源'
  )
  assertEq(noDeclaredOAuthStatus.accountLoggedIn, false, '无 oauth 声明时 accountLoggedIn=false')

  // 用户自定义 Kimi/智谱 wrapper 命令必须保留，不能被 "应用 ACP 配置" 删掉
  const customWrapperCfg = {
    acp: { enabled: true, backend: 'acpx' },
    plugins: {
      entries: {
        acpx: {
          enabled: true,
          config: {
            agents: {
              kimi: { command: 'C:/Users/kimi/bin/kimi-wrapper.cmd', args: ['acp'] },
              zhipu: { command: 'C:/Users/kimi/bin/glm-wrapper.cmd', args: [] }
            }
          }
        }
      }
    }
  }
  const customWrapperStatus = mods.acp.readAcpStatus(customWrapperCfg, () => false)
  for (const id of ['kimi', 'zhipu']) {
    assertEq(
      customWrapperStatus.agents.find((agent) => agent.id === id)?.commandWarning,
      undefined,
      `${id} 的用户自定义 wrapper 不被判为非法命令`
    )
  }
  const customWrapperPatch = mods.acp.buildAcpConfigPatch(customWrapperCfg, customWrapperStatus)
  assertDeepEq(
    customWrapperPatch.plugins.entries.acpx.config.agents.kimi,
    { command: 'C:/Users/kimi/bin/kimi-wrapper.cmd', args: ['acp'] },
    '应用 ACP 配置保留 Kimi wrapper 命令'
  )
  assertDeepEq(
    customWrapperPatch.plugins.entries.acpx.config.agents.zhipu,
    { command: 'C:/Users/kimi/bin/glm-wrapper.cmd', args: [] },
    '应用 ACP 配置保留智谱 wrapper 命令'
  )

  // 旧 kimi-cli 的 ~/.kimi 在 Kimi Code 2.x 只是迁移来源，不再当 active config
  const legacyConfigPath = join(kimiShareDir, 'config.toml')
  const hLegacy = make({
    fileMap: { [legacyConfigPath]: apiConfig },
    envMap: { KIMI_SHARE_DIR: kimiShareDir, ARK_API_KEY: apiSecret }
  })
  const legacyStatus = await hLegacy.client.detect(target)
  assertEq(legacyStatus.profilePresent, false, '旧 ~/.kimi 配置不再被当作 active config')
  assertEq(legacyStatus.authState, 'missing', '旧 ~/.kimi + env 不被误判为 Kimi Code 登录')
  assert(
    legacyStatus.hint && legacyStatus.hint.includes('kimi migrate'),
    '检测到旧 ~/.kimi 时提示 kimi migrate 迁移到 Kimi Code 2.x'
  )
  const legacyInit = await hLegacy.client.initialize(target)
  assert(!legacyInit.ok, '旧 ~/.kimi 配置不能初始化 Kimi Code 2.x')
  assert(legacyInit.message.includes('kimi migrate'), '旧数据初始化失败消息含迁移指引')
  assertEq(hLegacy.probeCalls.length, 0, '旧布局不跑探针')

  // 网关 env：Kimi Code 2.x home 钉到真实用户 ~/.kimi-code（HOME 仍便携隔离）
  const defaults = resolveAcpHarnessHomeEnv({ dataDir, homeDir, env: {} })
  assertEq(defaults.KIMI_CODE_HOME, kimiCodeHome, 'KIMI_CODE_HOME 默认真实 ~/.kimi-code')
  assertEq(defaults.KIMI_SHARE_DIR, kimiShareDir, 'KIMI_SHARE_DIR 默认真实 ~/.kimi（旧 CLI/迁移）')
  const expectedExtraHome = process.platform === 'win32' ? 'C:/Users/kimi' : '/home/kimi'
  const extraDirs = mods.openClawPaths.defaultAcpExtraSearchDirs({
    APPDATA: 'C:\\Roaming',
    LOCALAPPDATA: 'C:\\Local',
    HOME: '/home/kimi',
    USERPROFILE: 'C:/Users/kimi'
  })
  assert(
    extraDirs.includes(join(expectedExtraHome, '.kimi-code', 'bin')),
    'ACP 额外搜索目录包含 Kimi Code 官方安装默认 ~/.kimi-code/bin'
  )
  const customHomes = resolveAcpHarnessHomeEnv({
    dataDir,
    homeDir,
    env: { KIMI_CODE_HOME: '~\\kimi-custom', KIMI_SHARE_DIR: 'legacy-kimi-custom' }
  })
  assertEq(customHomes.KIMI_CODE_HOME, join(homeDir, 'kimi-custom'), 'KIMI_CODE_HOME ~ 展开')
  assertEq(
    customHomes.KIMI_SHARE_DIR,
    resolve(dataDir, 'legacy-kimi-custom'),
    'KIMI_SHARE_DIR 相对路径以 dataDir 解析'
  )
  const prevKimiCodeHome = process.env.KIMI_CODE_HOME
  const prevKimiShareDir = process.env.KIMI_SHARE_DIR
  try {
    delete process.env.KIMI_CODE_HOME
    delete process.env.KIMI_SHARE_DIR
    const gatewayEnv = mods.openClawPaths.buildOpenClawEnv(dataDir, 'C:/node/node.exe')
    assertEq(
      gatewayEnv.KIMI_CODE_HOME,
      join(homedir(), '.kimi-code'),
      'buildOpenClawEnv 注入真实用户 KIMI_CODE_HOME'
    )
    assertEq(
      gatewayEnv.KIMI_SHARE_DIR,
      join(homedir(), '.kimi'),
      'buildOpenClawEnv 注入真实用户 KIMI_SHARE_DIR'
    )
    const ambientShareDir = resolve(tmpdir(), 'umi-kimi-share-ambient')
    process.env.KIMI_SHARE_DIR = ambientShareDir
    assertEq(
      mods.openClawPaths.buildOpenClawEnv(dataDir, 'C:/node/node.exe').KIMI_SHARE_DIR,
      ambientShareDir,
      '显式 KIMI_SHARE_DIR 覆盖仍保留（不落到隔离 HOME）'
    )
    assertEq(
      gatewayEnv.HOME,
      join(dataDir, 'config').replace(/\\/g, '/'),
      '网关 HOME 仍是便携隔离目录'
    )
  } finally {
    if (prevKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME
    else process.env.KIMI_CODE_HOME = prevKimiCodeHome
    if (prevKimiShareDir === undefined) delete process.env.KIMI_SHARE_DIR
    else process.env.KIMI_SHARE_DIR = prevKimiShareDir
  }
  return 'Kimi Code harness 与网关 env ✓'
})

// ===== 批次 3：ACP Agent 名册入列、徽标、Gateway agent 直连与 owner 工作流 =====
const {
  isAcpSessionKey,
  buildDirectAcpSessionKey,
  acpRuntimeFingerprint,
  pickAcpRuntimeEvidence,
  verifyAcpRuntimeEvidence,
  buildAgentTurnParams,
  buildSessionCreateParams,
  parseAgentTurnResult,
  createAcpChatRunner
} = mods.acpChat

await r.check('B3R1', 'roster：解析 agents.entries.<id>.runtime ACP 形状并容错非法值', () => {
  const view = buildAgentRoster({
    config: {
      agents: {
        entries: {
          acpclaude: {
            name: 'Claude ACP',
            workspace: '/ws/claude-acp',
            runtime: {
              type: 'acp',
              acp: { agent: 'claude', backend: 'acpx', mode: 'persistent', cwd: '/ws/claude-acp' }
            }
          },
          acpcodex: {
            runtime: { type: 'acp', acp: { agent: 'codex', mode: 'oneshot' } }
          },
          embedded: { runtime: { type: 'embedded' } },
          bad: { runtime: { type: 'weird' } }
        }
      }
    },
    cliItems: null
  })
  const claude = view.agents.find((a) => a.id === 'acpclaude')
  assertEq(claude.runtime?.kind, 'acp', 'ACP runtime 解析')
  assertEq(claude.runtime.acpAgent, 'claude', 'acp.agent')
  assertEq(claude.runtime.backend, 'acpx', 'acp.backend')
  assertEq(claude.runtime.mode, 'persistent', 'acp.mode')
  assertEq(claude.runtime.cwd, '/ws/claude-acp', 'acp.cwd')
  const codex = view.agents.find((a) => a.id === 'acpcodex')
  assertEq(codex.runtime?.kind, 'acp', '缺省 backend/cwd 仍识别为 ACP')
  assertEq(codex.runtime.acpAgent, 'codex', 'codex agent')
  assertEq(codex.runtime.mode, 'oneshot', 'oneshot 模式保留')
  const embedded = view.agents.find((a) => a.id === 'embedded')
  assertEq(embedded.runtime?.kind, 'embedded', 'embedded runtime 解析')
  const bad = view.agents.find((a) => a.id === 'bad')
  assertEq(bad.runtime, undefined, '未知 runtime.type 不透出为 ACP')
  // 无 runtime 的普通 Agent 不带字段
  const plain = buildAgentRoster({ config: { agents: { entries: { p: {} } } }, cliItems: null })
  assertEq(plain.agents[0].runtime, undefined, '无 runtime 不带字段')
  return 'runtime 解析 ✓'
})

await r.check('B3E1', '名册入列：enrollAcpAgent 写 runtime patch（含 cwd/默认值/幂等/协作授权）', async () => {
  const patches = []
  const client = createAgentsClient({
    dataDir: '/data',
    nodePath: '/node',
    configText: () =>
      JSON.stringify({
        agents: {
          entries: {
            main: { workspace: '/ws/main', subagents: { allowAgents: ['alpha', 'beta'] } },
            claude: { workspace: '/ws/claude' }
          }
        }
      }),
    applyPatch: async (patch) => {
      patches.push(patch)
      return { ok: true }
    }
  })
  const result = await client.enrollAcpAgent({
    agentId: 'claude',
    harnessAgent: 'claude',
    cwd: '/ws/claude',
    allowDelegationFrom: ['main', 'main']
  })
  assertEq(result.agentId, 'claude', '返回归一化 agentId')
  assertEq(result.runtime.type, 'acp', '结果回显 runtime.type')
  assertEq(result.runtime.acp.agent, 'claude', 'harness agent')
  assertEq(result.runtime.acp.backend, 'acpx', '后端固定 acpx')
  assertEq(result.runtime.acp.mode, 'persistent', '默认 persistent')
  assertEq(result.runtime.acp.cwd, '/ws/claude', 'cwd 透传')
  const runtimePatch = patches.find((p) => p.agents?.entries?.claude?.runtime)
  assert(runtimePatch, '写入 runtime 配置补丁')
  assertDeepEq(runtimePatch.agents.entries.claude.runtime, result.runtime, 'patch 形状与结果一致')
  const collabPatch = patches.find(
    (p) => p.agents?.entries?.main?.subagents?.allowAgents
  )
  assert(collabPatch, '为协调者写 allowAgents 协作授权')
  assertDeepEq(
    collabPatch.agents.entries.main.subagents.allowAgents,
    ['alpha', 'beta', 'claude'],
    '保留既有 allowAgents 并追加 ACP Agent（不删除原有授权）'
  )

  // 已存在同名 allowAgent 时不重复写
  patches.length = 0
  const client2 = createAgentsClient({
    dataDir: '/data',
    nodePath: '/node',
    configText: () =>
      JSON.stringify({
        agents: {
          entries: {
            codex: { workspace: '/ws/codex' },
            coord: { subagents: { allowAgents: ['codex', 'other'] } }
          }
        }
      }),
    applyPatch: async (patch) => {
      patches.push(patch)
      return { ok: true }
    }
  })
  await client2.enrollAcpAgent({ agentId: 'codex', harnessAgent: 'codex', allowDelegationFrom: ['coord'] })
  assertEq(
    patches.some((p) => p.agents?.entries?.coord),
    false,
    'allowAgents 已含目标时不写协作补丁（只写 runtime）'
  )

  // 保留 id 拒绝
  await assertReject(
    () => client.enrollAcpAgent({ agentId: 'crestodian', harnessAgent: 'x' }),
    'VALIDATION_ERROR',
    '保留 agent id 拒绝入列'
  )
  // 不存在的名册 Agent 拒绝（必须先在 agents.entries）
  await assertReject(
    () =>
      createAgentsClient({
        dataDir: '/data',
        nodePath: '/node',
        configText: () => JSON.stringify({ agents: { entries: {} } }),
        applyPatch: async () => ({ ok: true })
      }).enrollAcpAgent({ agentId: 'ghost', harnessAgent: 'ghost' }),
    'NOT_FOUND',
    '未在 agents.entries 的 id 拒绝入列'
  )
  return '名册入列 patch ✓'
})

await r.check('B3E2', '名册入列：harnessAgent 白名单/参数校验与 cwd 绝对路径', async () => {
  const base = {
    dataDir: '/data',
    nodePath: '/node',
    configText: () => JSON.stringify({ agents: { entries: { dsh: { workspace: '/ws/dsh' } } } }),
    applyPatch: async () => ({ ok: true })
  }
  const client = createAgentsClient(base)
  await assertReject(
    () => client.enrollAcpAgent({ agentId: 'dsh', harnessAgent: 'bad agent!' }),
    'VALIDATION_ERROR',
    'harness agent 非法字符拒绝'
  )
  await assertReject(
    () => client.enrollAcpAgent({ agentId: 'dsh', harnessAgent: 'dsh', mode: 'yolo' }),
    'VALIDATION_ERROR',
    'mode 仅允许 persistent/oneshot'
  )
  await assertReject(
    () => client.enrollAcpAgent({ agentId: 'dsh', harnessAgent: 'dsh', cwd: 'relative/path' }),
    'VALIDATION_ERROR',
    'cwd 必须绝对路径'
  )
  return '入列参数校验 ✓'
})

await r.check('B3C1', 'ACP 直连：参数构造不传 model、新建 full 会话、agent 方法与 ACP 证据断言', async () => {
  // 会话键识别：:acp: 是 harness；acp-bridge/acp:binding 都不能误判
  assertEq(isAcpSessionKey('agent:claude:acp:uuid-1'), true, 'ACP harness 键识别')
  assertEq(isAcpSessionKey('agent:claude:main'), false, '普通主会话不是 ACP')
  assertEq(isAcpSessionKey('agent:main:acp-bridge:abc'), false, 'acp-bridge 是普通模型桥，不误判')
  assertEq(isAcpSessionKey('agent:claude:acp:binding:qq:g1'), false, 'acp:binding 持久绑定内部键排除')
  assertEq(buildDirectAcpSessionKey('Claude'), 'agent:claude:acp:umi-direct', '无指纹时固定 umi-direct 键')
  const fp1 = acpRuntimeFingerprint({ acpAgent: 'claude', mode: 'persistent', cwd: '/ws/a' })
  const fp2 = acpRuntimeFingerprint({ acpAgent: 'claude', mode: 'persistent', cwd: '/ws/a' })
  const fp3 = acpRuntimeFingerprint({ acpAgent: 'claude', mode: 'persistent', cwd: '/ws/b' })
  assertEq(fp1, fp2, '相同 runtime 配置指纹稳定')
  assert(fp1 !== fp3, 'cwd 变化产生不同指纹（配置变更换新 ACP 会话）')
  assert(
    buildDirectAcpSessionKey('claude', fp1).startsWith('agent:claude:acp:umi-direct-'),
    '带指纹的稳定键形态正确'
  )

  const turnParams = buildAgentTurnParams({
    agentId: 'claude',
    text: '  你好  ',
    sessionKey: 'agent:claude:acp:umi-1',
    idempotencyKey: 'idem-1'
  })
  assertEq(turnParams.message, '你好', '消息 trim')
  assertEq(turnParams.agentId, 'claude', '带 agentId')
  assertEq(turnParams.sessionKey, 'agent:claude:acp:umi-1', '带全新 ACP 会话键')
  assertEq(turnParams.createSessionIfMissing, true, '缺会话时创建')
  assertEq(turnParams.idempotencyKey, 'idem-1', '幂等键')
  assertEq('model' in turnParams, false, '严禁显式 model 覆盖（否则新会话留在内置 runtime）')
  assertEq(turnParams.timeout, undefined, '默认不设整体超时（长任务）')

  const createParams = buildSessionCreateParams({
    agentId: 'claude',
    sessionKey: 'agent:claude:acp:umi-1',
    cwd: '/ws/claude'
  })
  assertEq(createParams.key, 'agent:claude:acp:umi-1', '会话键')
  assertEq(createParams.agentId, 'claude', 'agentId')
  assertEq(createParams.permissionMode, 'full', 'ACP harness 需要 Full access（非沙箱）')
  // 审查 P0-1：sessions.create 是 closedObject，不接受 sandboxMode（那是 sessions.patch 字段）
  assertEq('sandboxMode' in createParams, false, 'create 参数不含网关 schema 未声明的 sandboxMode')
  assertEq(createParams.cwd, '/ws/claude', '工作目录')

  // 证据提取：sessions.describe/list 行的 acp meta
  const evidence = pickAcpRuntimeEvidence({
    key: 'agent:claude:acp:umi-1',
    agentId: 'claude',
    acp: { backend: 'acpx', agent: 'claude', mode: 'persistent', state: 'idle' }
  })
  assertEq(evidence.isAcp, true, 'acp meta 非空即 ACP')
  assertEq(evidence.backend, 'acpx', 'backend')
  assertEq(evidence.harnessAgent, 'claude', 'harness agent')

  // 防冒充：只有会话键像 ACP 但行上无 acp meta → 证据不足，拒绝
  const fakeByKey = verifyAcpRuntimeEvidence(
    { key: 'agent:claude:acp:umi-2', agentId: 'claude', model: 'openclaw/claude' },
    { expectedAgentId: 'claude' }
  )
  assertEq(fakeByKey.ok, false, '仅凭 :acp: 键、无 acp meta 不能放行（防内置模型冒充）')

  // 防冒充：有 acp meta 但归属别的 agent → 拒绝
  const wrongOwner = verifyAcpRuntimeEvidence(
    {
      key: 'agent:codex:acp:x',
      agentId: 'codex',
      acp: { backend: 'acpx', agent: 'codex', mode: 'persistent', state: 'idle' }
    },
    { expectedAgentId: 'claude' }
  )
  assertEq(wrongOwner.ok, false, 'ACP 会话 owner 与目标 agent 不一致时拒绝')

  // 真 ACP 证据通过
  const real = verifyAcpRuntimeEvidence(
    {
      key: 'agent:claude:acp:umi-3',
      agentId: 'claude',
      acp: { backend: 'acpx', agent: 'claude', mode: 'persistent', state: 'running' }
    },
    { expectedAgentId: 'claude', expectedHarnessAgent: 'claude' }
  )
  assertEq(real.ok, true, '键 + acp meta + owner/harness 一致 → 确认 ACP runtime')

  // acp.agent 与期望 harness 不符（如配置成 codex 却声称 claude）拒绝
  const wrongHarness = verifyAcpRuntimeEvidence(
    {
      key: 'agent:claude:acp:umi-4',
      agentId: 'claude',
      acp: { backend: 'acpx', agent: 'codex', mode: 'persistent', state: 'idle' }
    },
    { expectedAgentId: 'claude', expectedHarnessAgent: 'claude' }
  )
  assertEq(wrongHarness.ok, false, 'acp.agent 与目标 harness 不一致时拒绝')

  // 审查 P1-1：acp meta 存在但缺 agent 字段时，不能静默当成目标 harness 放行
  const missingHarness = verifyAcpRuntimeEvidence(
    {
      key: 'agent:claude:acp:umi-5',
      agentId: 'claude',
      acp: { backend: 'acpx', mode: 'persistent', state: 'idle' }
    },
    { expectedAgentId: 'claude', expectedHarnessAgent: 'claude' }
  )
  assertEq(missingHarness.ok, false, 'acp.agent 缺失时拒绝（防未知 harness 冒充）')

  // harness 名大小写归一后一致（真机 id 恒小写，但不能因大小写误拒）
  const caseInsensitive = verifyAcpRuntimeEvidence(
    {
      key: 'agent:claude:acp:umi-6',
      agentId: 'Claude',
      acp: { backend: 'acpx', agent: 'Claude', mode: 'persistent', state: 'idle' }
    },
    { expectedAgentId: 'claude', expectedHarnessAgent: 'claude' }
  )
  assertEq(caseInsensitive.ok, true, 'owner/harness 大小写归一后匹配')

  // owner 只放在 owner.id / owner.actor.id 时也能识别（fail-closed 兼容）
  const ownerObject = verifyAcpRuntimeEvidence(
    {
      key: 'agent:claude:acp:umi-7',
      owner: { type: 'agent', id: 'claude' },
      acp: { backend: 'acpx', agent: 'claude', mode: 'persistent', state: 'idle' }
    },
    { expectedAgentId: 'claude', expectedHarnessAgent: 'claude' }
  )
  assertEq(ownerObject.ok, true, 'owner.id 对象形态可识别')
  return 'ACP 参数与防冒充断言 ✓'
})

await r.check('B3C2', 'ACP 直连：runner 编排 create→agent→describe 校验，失败不冒充回答', async () => {
  const calls = []
  const runner = createAcpChatRunner({
    async call(method, params) {
      calls.push([method, params])
      if (method === 'sessions.create') return { key: params.key, sessionId: 'sid-1' }
      if (method === 'agent') {
        return {
          status: 'ok',
          runId: 'run-1',
          sessionKey: params.sessionKey,
          result: { payloads: [{ text: 'ACP-OK' }], meta: { agentMeta: { agentHarnessId: 'acpx' } } }
        }
      }
      if (method === 'sessions.describe') {
        return {
          key: params.key,
          agentId: 'claude',
          acp: { backend: 'acpx', agent: 'claude', mode: 'persistent', state: 'idle' }
        }
      }
      throw new Error(`unexpected ${method}`)
    },
    newId: (() => {
      let n = 0
      return () => `fixed-${++n}`
    })(), verifyRetries: 0
  })
  const out = await runner.runTurn({ agentId: 'claude', harnessAgent: 'claude', text: 'ping', cwd: '/ws/claude' })
  assertEq(out.text, 'ACP-OK', '提取 payloads 文本')
  assertEq(out.verified.isAcp, true, '返回已校验 ACP 证据')
  assertEq(out.sessionKey, 'agent:claude:acp:umi-direct', '默认用稳定 direct 会话键（persistent 多轮）')
  assertEq(calls[0][0], 'sessions.create', '先建 full 会话')
  assertEq(calls[0][1].permissionMode, 'full', 'full 权限')
  assertEq(calls[0][1].sandboxMode, undefined, 'create 不发送 schema 未声明的 sandboxMode')
  const agentCall = calls.find(([m]) => m === 'agent')
  assert(agentCall, '调用 Gateway agent 方法')
  assertEq(agentCall[1].model, undefined, 'agent 调用不带 model 覆盖')
  assertEq(agentCall[1].sessionKey, 'agent:claude:acp:umi-direct', 'agent 复用稳定会话键')
  assert(calls.some(([m]) => m === 'sessions.describe'), '轮次后 describe 校验 ACP runtime')

  // 网关返回的会话不是 ACP（内置模型冒充）→ runner 抛错而非返回答案
  const impostor = createAcpChatRunner({
    async call(method, params) {
      if (method === 'sessions.create') return { key: params.key }
      if (method === 'agent') {
        return { status: 'ok', runId: 'r', sessionKey: params.sessionKey, result: { payloads: [{ text: 'FAKE' }] } }
      }
      if (method === 'sessions.describe') return { key: params.key, agentId: 'claude' }
      throw new Error(method)
    },
    newId: () => 'x', verifyRetries: 0
  })
  await assertReject(
    () => impostor.runTurn({ agentId: 'claude', harnessAgent: 'claude', text: 'ping' }),
    'PLUGIN_OPERATION_FAILED',
    '会话未证实为 ACP runtime 时拒绝返回答案'
  )

  // agent 返回 error 状态 → 抛错
  const errored = createAcpChatRunner({
    async call(method, params) {
      if (method === 'sessions.create') return { key: params.key }
      if (method === 'agent') return { status: 'error', error: { message: 'boom' } }
      throw new Error(method)
    },
    newId: () => 'x', verifyRetries: 0
  })
  await assertReject(
    () => errored.runTurn({ agentId: 'claude', harnessAgent: 'claude', text: 'ping' }),
    'PLUGIN_OPERATION_FAILED',
    'agent error 状态映射失败'
  )

  // 空终态文本（accepted 帧被误当 final）必须失败，不能返回空气泡
  const emptyFinal = createAcpChatRunner({
    async call(method) {
      if (method === 'sessions.create') return {}
      if (method === 'agent') return { status: 'ok', runId: 'r' }
      if (method === 'sessions.describe') {
        return { key: 'agent:claude:acp:umi-direct', agentId: 'claude', acp: { agent: 'claude' } }
      }
      throw new Error(method)
    }, verifyRetries: 0
  })
  await assertReject(
    () => emptyFinal.runTurn({ agentId: 'claude', harnessAgent: 'claude', text: 'ping' }),
    'PLUGIN_OPERATION_FAILED',
    '终态无文本时拒绝（防 accepted 帧提前返回空气泡）'
  )
  return 'ACP runner 编排 ✓'
})

await r.check('B3C3', '聊天服务：ACP 名册 Agent 走 ACP runner；普通 Agent 仍走 OpenAI 流且传 model', async () => {
  const acpCalls = []
  const acpChat = createAgentsChatService({
    gateway: { createChatStream() { throw new Error('ACP Agent 不应走 OpenAI 流') } },
    resolveRuntime: (agentId) =>
      agentId === 'claude'
        ? { kind: 'acp', acpAgent: 'claude', backend: 'acpx', mode: 'persistent' }
        : { kind: 'embedded' },
    acpRunner: {
      async runTurn(input) {
        acpCalls.push(input)
        return {
          text: 'ACP 回复',
          sessionKey: 'agent:claude:acp:umi-x',
          verified: { ok: true, isAcp: true, backend: 'acpx', harnessAgent: 'claude' }
        }
      }
    }
  })
  const events = []
  const result = await acpChat.send({ agentId: 'claude', text: 'hi' }, (e) => events.push(e))
  assertEq(result.agentId, 'claude', '返回 agentId')
  assert(
    /^agent:claude:acp:umi-direct-[0-9a-z]+$/.test(result.conversationKey),
    '返回带 runtime 指纹的稳定 ACP 会话键（配置变更会换新会话）'
  )
  // ACP 轮次后台执行：runTurn 微任务后发生，等待 done 事件而非在 send 内 await
  await waitFor(() => events.some((e) => e.kind === 'done'), { timeout: 2000 })
  assertEq(acpCalls.length, 1, 'ACP Agent 走 acpRunner')
  assertEq(acpCalls[0].harnessAgent, 'claude', '传入 harness agent')
  assert(acpCalls[0].signal instanceof AbortSignal, '传入取消信号')
  assertEq(events.find((e) => e.kind === 'done')?.text, 'ACP 回复', 'ACP 结果作为 done 文本')
  assertEq(events.some((e) => e.kind === 'chunk'), false, '一次性 ACP 结果不伪造逐字 chunk')

  // 取消：cancel(runId) abort 信号 + 网关侧 sessions.abort 兜底，服务发 aborted done
  let resolveTurn = null
  const gatewayAbortKeys = []
  const cancelChat = createAgentsChatService({
    gateway: { createChatStream() { throw new Error('x') } },
    resolveRuntime: () => ({ kind: 'acp', acpAgent: 'claude' }),
    abortAcpSession: async (key) => {
      gatewayAbortKeys.push(key)
      return true
    },
    acpRunner: {
      runTurn: (input) =>
        new Promise((_resolve, reject) => {
          resolveTurn = { input, reject }
          input.signal.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          })
        })
    }
  })
  const cancelEvents = []
  const cancelResult = await cancelChat.send({ agentId: 'claude', text: 'long' }, (e) =>
    cancelEvents.push(e)
  )
  assertEq(cancelChat.cancel(cancelResult.runId), true, '活跃 ACP run 可取消')
  await waitFor(() => cancelEvents.some((e) => e.kind === 'done'), { timeout: 2000 })
  const abortedDone = cancelEvents.find((e) => e.kind === 'done')
  assertEq(abortedDone?.aborted, true, '取消后 done 标记 aborted')
  assert(resolveTurn.input.signal.aborted, 'AbortSignal 已触发，传输层可杀等待子进程')
  assertEq(gatewayAbortKeys.length, 1, '停止时 best-effort 发网关 sessions.abort')
  assertEq(gatewayAbortKeys[0], cancelResult.conversationKey, 'abort 目标为该 ACP 稳定会话键')
  assertEq(cancelChat.cancel(cancelResult.runId), false, '结束后再取消返回 false')

  // 普通 Agent 仍走 createChatStream 且带 openclaw/<id>
  const streamCalls = []
  const normalChat = createAgentsChatService({
    gateway: {
      createChatStream(input) {
        streamCalls.push(input)
        return {
          iterator: (async function* () {
            yield { delta: 'ok' }
          })(),
          result: Promise.resolve({ text: 'ok', aborted: false })
        }
      }
    },
    resolveRuntime: () => ({ kind: 'embedded' })
  })
  await normalChat.send({ agentId: 'alpha', text: 'hi' }, () => {})
  assertEq(streamCalls[0].model, 'openclaw/alpha', '普通 Agent 保持 OpenAI 流路由')
  return '聊天路由分流 ✓'
})

await r.check('B3C4', 'ACP 生产传输：agent 带 --expect-final/--timeout，params 单 argv，信封/错误处理', async () => {
  const { createCliGatewayCall } = mods.acpGatewayCall
  const runs = []
  const transport = createCliGatewayCall({
    dataDir: '/data',
    nodePath: '/node',
    port: 3213,
    timeoutMs: 1_800_000,
    runner: {
      async run(args) {
        runs.push(args)
        const method = args[2]
        if (method === 'agent') {
          return { code: 0, stdout: JSON.stringify({ status: 'ok', result: { payloads: [{ text: 'ACP' }] } }), stderr: '' }
        }
        if (method === 'sessions.create') return { code: 0, stdout: JSON.stringify({ key: 'k' }), stderr: '' }
        if (method === 'boom') return { code: 1, stdout: '', stderr: 'boom-detail' }
        if (method === 'denied') {
          return { code: 0, stdout: JSON.stringify({ ok: false, error: { message: 'forbidden' } }), stderr: '' }
        }
        // 成功 payload 自身带 ok:true 业务字段时必须原样返回，不被当信封拆包
        return { code: 0, stdout: JSON.stringify({ ok: true, kept: 1 }), stderr: '' }
      }
    }
  })

  const agentResult = await transport('agent', { agentId: 'claude', message: 'hi', idempotencyKey: 'i' })
  const agentArgs = runs.find((a) => a[2] === 'agent')
  assertEq(agentArgs[0], 'gateway', 'gateway 子命令')
  assertEq(agentArgs[1], 'call', 'call 动作')
  assertEq(agentArgs[3], '--params', '--params 选项')
  const paramsIndex = agentArgs.indexOf('--params')
  const parsedParams = JSON.parse(agentArgs[paramsIndex + 1])
  assertDeepEq(parsedParams, { agentId: 'claude', message: 'hi', idempotencyKey: 'i' }, 'params 作为单个 JSON argv')
  assert(agentArgs.includes('--json'), '--json')
  const timeoutIndex = agentArgs.indexOf('--timeout')
  assertEq(agentArgs[timeoutIndex + 1], '1800000', 'CLI WS 等待预算放大到 30 分钟（默认仅 10s）')
  assert(agentArgs.includes('--expect-final'), 'agent 必须 --expect-final 等 accepted 后的 final 帧（审查 P0-2）')
  const portIndex = agentArgs.indexOf('--port')
  assertEq(agentArgs[portIndex + 1], '3213', '带网关端口')
  assertEq(agentResult.result.payloads[0].text, 'ACP', '返回 final payload')

  await transport('sessions.create', { key: 'k', permissionMode: 'full' })
  const createArgs = runs.find((a) => a[2] === 'sessions.create')
  assertEq(createArgs.includes('--expect-final'), false, '非 agent 方法不加 --expect-final')
  assert(createArgs.includes('--timeout'), '其它调用也给足超时预算')

  const bare = await transport('whatever', {})
  assertDeepEq(bare, { ok: true, kept: 1 }, '成功裸 payload（含业务 ok 字段）原样返回')

  let boomError = ''
  try {
    await transport('boom', {})
  } catch (error) {
    boomError = error.message
  }
  assert(boomError.includes('boom-detail'), '非 0 退出抛带 stderr 尾的错误（错误码由 runner 映射）')
  let deniedError = ''
  try {
    await transport('denied', {})
  } catch (error) {
    deniedError = error.message
  }
  assert(deniedError.includes('forbidden'), 'ok:false 信封抛服务端错误消息')
  return 'ACP CLI 传输 argv/信封 ✓'
})

await r.check('B3W1', '工作流 owner：会话行透出 owner，并按 owner 分组（owner 缺省回退 agentId）', () => {
  const sessions = mapSessionsPayload({
    sessions: [
      { agentId: 'claude', key: 'agent:claude:acp:1', owner: { type: 'agent', id: 'claude' } },
      { agentId: 'main', key: 'agent:main:main', owner: { actor: { type: 'human', id: 'u1', label: '小明' } } },
      { agentId: 'alpha', key: 'agent:alpha:subagent:9' },
      { agentId: 'main', key: 'agent:main:subagent:2', owner: { type: 'agent', id: 'main' } }
    ]
  }).sessions
  const claude = sessions.find((s) => s.key === 'agent:claude:acp:1')
  assertEq(claude.ownerId, 'claude', 'agent owner 投影 ownerId')
  assertEq(claude.ownerType, 'agent', 'ownerType')
  const human = sessions.find((s) => s.key === 'agent:main:main')
  assertEq(human.ownerType, 'human', 'human owner 类型')
  assertEq(human.ownerLabel, '小明', 'human owner 显示名')
  const fallback = sessions.find((s) => s.key === 'agent:alpha:subagent:9')
  assertEq(fallback.ownerId, 'alpha', '无 owner 字段时回退 agentId')

  // 纯分组函数：按会话归属 Agent（owner）聚合并保持稳定顺序
  const groups = mods.workflowShared.groupSessionsByOwner(sessions)
  const ids = groups.map((g) => g.ownerId)
  assertDeepEq(ids, ['claude', 'main', 'alpha'], 'owner 分组按首次出现排序')
  const mainGroup = groups.find((g) => g.ownerId === 'main')
  assertEq(mainGroup.sessions.length, 2, '同一 Agent 的 main 会话与子代理归一组')
  assertEq(mainGroup.ownerLabel, '小明', '组显示名取该 Agent 会话的人类负责人标签')
  const claudeGroup = groups.find((g) => g.ownerId === 'claude')
  assertEq(claudeGroup.ownerType, 'agent', 'ACP Agent 组类型为 agent')

  // 工作流森林仍可在分组内构建（不破坏既有父子算法）
  const forest = buildWorkflowForest(sessions)
  assert(forest.nodes.length === 4, '森林构建不受 owner 影响')
  return 'owner 投影与分组 ✓'
})

await r.check('B3W2', '工作流路由白名单：owner/标题/ACP 元数据穿过子进程裁剪', () => {
  const row = routeLib.pickSessionRow({
    agentId: 'claude',
    key: 'agent:claude:acp:1',
    lifecycleRevision: 'lr-row',
    owner: { type: 'agent', id: 'claude', label: 'Claude' },
    acp: { agent: 'dsh', backend: 'acpx', mode: 'persistent', state: 'running', secret: 'drop' },
    displayName: '展示标题',
    derivedTitle: '派生标题',
    lastMessagePreview: '最近消息',
    lastAssistantMessage: { text: '助手摘要', timestamp: 456, huge: 'drop' }
  })
  assert(row.owner && row.owner.id === 'claude', 'pickSessionRow 保留 owner')
  assertEq(row.lifecycleRevision, 'lr-row', 'pickSessionRow 保留 lifecycleRevision')
  assertDeepEq(
    row.acp,
    { agent: 'dsh', backend: 'acpx', mode: 'persistent', state: 'running' },
    'pickSessionRow 保留 acp 白名单字段'
  )
  const snap = sanitizeWorkflowSnapshot({ list: { sessions: [row] } })
  assertEq(snap.list.sessions[0].owner.id, 'claude', '快照保留 owner')
  assertEq(snap.list.sessions[0].acp.agent, 'dsh', '快照保留 acp.agent')
  assertEq(snap.list.sessions[0].acp.secret, undefined, 'acp 未知字段丢弃')
  assertEq(snap.list.sessions[0].displayName, '展示标题', '快照保留 displayName')
  assertEq(snap.list.sessions[0].derivedTitle, '派生标题', '快照保留 derivedTitle')
  assertEq(snap.list.sessions[0].lastMessagePreview, '最近消息', '快照保留 lastMessagePreview')
  assertDeepEq(
    snap.list.sessions[0].lastAssistantMessage,
    { text: '助手摘要', timestamp: 456 },
    '快照保留 lastAssistantMessage 白名单'
  )
  const encoded =
    '@acp:v1:WyJtYWluIiwiYWdlbnQ6bWFpbjphY3A6ZjRkMGU3NzAtZGI1Zi00MDNkLThlZmMtMGE0ZWVkNzkwODNkIl0'
  const gatewaySessionKey = 'agent:main:acp:f4d0e770-db5f-403d-8efc-0a4eed79083d'
  assertEq(decodeAcpSessionKey(encoded), gatewaySessionKey, 'acp_sessions.session_key 解码网关会话键')
  assertEq(decodeAcpSessionKey('@acp:v1:%%%'), null, '非法 base64 解不出返回 null')
  const acpMap = buildAcpMetaMap([
    {
      session_key: encoded,
      agent: 'dsh',
      backend: 'acpx',
      mode: 'oneshot',
      state: 'idle',
      secret: 'drop'
    }
  ])
  assertDeepEq(
    acpMap.get(gatewaySessionKey),
    { agent: 'dsh', backend: 'acpx', mode: 'oneshot', state: 'idle' },
    'acp_sessions 行映射为会话元数据白名单'
  )
  const plainGatewayRow = { agentId: 'main', key: gatewaySessionKey, status: 'done' }
  const enrichedRow = attachAcpMeta(plainGatewayRow, acpMap)
  assertEq(
    enrichedRow.acp?.agent,
    'dsh',
    '真实网关行（无 acp 字段）由 acp_sessions 补齐 harness'
  )
  assertEq(plainGatewayRow.acp, undefined, 'attachAcpMeta 不修改原行')
  assertEq(
    attachAcpMeta({ key: gatewaySessionKey, acp: { agent: 'codex' } }, acpMap).acp.agent,
    'codex',
    '已有 acp 不被覆盖'
  )
  return '路由 owner 白名单 ✓'
})

const result = r.toJSON({ bundles })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-agents.json'), result)
process.exitCode = ok ? 0 : 1
