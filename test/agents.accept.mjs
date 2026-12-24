// test/agents.accept.mjs —— 多 Agent 管理/协作工作台（P1a–P2）
//
// 只 bundle 真源码，不连真网关、不读写真实 openclaw.json：
//   1) roster/workboard/sessions 纯解析；
//   2) service 用注入 runner/configText 验证 CLI 参数、回退与错误映射；
//   3) IPC 用 fake registrar 验证通道/信封/参数校验。

import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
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
  openClawPaths: 'electron/main/openClawPaths.ts',
  workflow: 'electron/main/agents/workflow.ts',
  workflowRoute: 'electron/main/services/workflowRoute.ts',
  workflowShared: 'electron/shared/agentsWorkflow.ts',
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
const {
  applyDshAcpModelPatch,
  createAcpHarnessClient,
  parseDshApiKeyEnv,
  parseDshConfigDump,
  parseDshCredentials
} = mods.harness
const { buildOpenClawEnv } = mods.openClawPaths
const {
  mapWorkflowSnapshot,
  mapWorkflowChanged,
  mapWorkflowMessage,
  clipWorkflowText
} = mods.workflow
const { createWorkflowRoute } = mods.workflowRoute
const { buildWorkflowForest, summarizeWorkflow } = mods.workflowShared
const { registerAgentsIpc } = mods.ipc
const { AGENTS_IPC, AGENTS_CHAT_EVENTS } = mods.ipcConstants
const routeLib = await import(
  pathToFileURL(join(repoRoot, 'resources', 'workflow-route-lib.mjs')).href
)
const { classifyWorkflowEvent, sanitizeWorkflowEvent, sanitizeWorkflowSnapshot } = routeLib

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
    }
  }
  registerAgentsIpc(ipc, { client: {}, workflow })
  const started = await handlers.get(AGENTS_IPC.workflowStart)(null)
  assertEq(started.ok, true, 'start 信封')
  assertEq(started.data.connected, true, 'start 返回路由状态')
  const status = await handlers.get(AGENTS_IPC.workflowStatus)(null)
  assertEq(status.ok, true, 'status 信封')
  assertEq(status.data.connId, 'c1', 'status 透传')
  const stopped = await handlers.get(AGENTS_IPC.workflowStop)(null)
  assertEq(stopped.ok, true, 'stop 信封')
  assertDeepEq(calls, ['start', 'stop'], 'start/stop 调用顺序')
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
  return '工作流通道 ✓'
})

function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    out[key] = mergeConfig(out[key], value)
  }
  return out
}

await r.check('AC1', 'ACP 状态：检测内置/自定义适配器、acpx 未启用与 Qoder 回退', async () => {
  const client = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () => JSON.stringify({ plugins: { entries: {} } }),
    commandExists: (command) =>
      ['claude', 'codex', 'qodercn', 'qodercli', 'dsh', 'codebuddy'].includes(command),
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
  assertEq(status.agents.length, 5, '五个外部 Agent')
  const qoder = status.agents.find((agent) => agent.id === 'qoder')
  assertEq(qoder.command, 'qodercn', 'Qoder 优先 qodercn')
  assertEq(qoder.detected, true, 'Qoder 命令检测')
  assertEq(qoder.configured, false, 'Qoder 尚未写入配置')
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

  const fallback = createAgentsClient({
    dataDir: 'C:/fake-umi',
    nodePath: 'C:/fake-node',
    configText: () =>
      JSON.stringify({
        acp: { enabled: true, backend: 'acpx' },
        plugins: { entries: { acpx: { enabled: true } } }
      }),
    commandExists: (command) => command === 'qodercli'
  })
  const fallbackStatus = await fallback.getAcpStatus()
  assertEq(fallbackStatus.ready, true, 'acpx + acp 就绪')
  const fallbackQoder = fallbackStatus.agents.find((agent) => agent.id === 'qoder')
  assertEq(fallbackQoder.command, null, 'Qoder 回退 acpx 内置别名')
  assertEq(fallbackQoder.mode, 'builtin', 'Qoder 内置模式')
  assertEq(fallbackQoder.detectedCommand, 'qodercli', 'Qoder 检测到 qodercli')
  assertEq(fallbackQoder.configured, true, 'Qoder 内置别名可用')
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
                qoder: { command: 'qodercn', args: ['--acp'] },
                dsh: { command: 'dsh', args: ['--profile', 'acp'] },
                workbuddy: { command: 'codebuddy', args: ['--acp'] }
              },
              probeAgent: 'qoder'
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

  // 已有 allowedAgents：patch 追加 5 个外部 Agent，保留原顺序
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
  assertDeepEq(
    whitelistPatches[0].acp.allowedAgents,
    ['claude', 'codex', 'qoder', 'dsh', 'workbuddy'],
    'allowedAgents 追加外部 Agent'
  )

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
        acp: { enabled: true, backend: 'acpx' },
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
  const sanitizedSnapshot = sanitizeWorkflowSnapshot({
    subscribed: true,
    list: { sessions: [{ key: 'k', agentId: 'main', huge: 'x' }], totalCount: 1, hasMore: false }
  })
  assertEq(sanitizedSnapshot.list.sessions[0].key, 'k', '快照保留 key')
  assertEq(sanitizedSnapshot.list.sessions[0].huge, undefined, '快照丢弃未知大字段')
  assertEq(sanitizedSnapshot.list.totalCount, 1, '快照保留 totalCount')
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
          parentSessionKey: 'agent:main:root',
          spawnedBy: 'agent:main:root',
          spawnDepth: 1,
          subagentRole: 'worker',
          subagentRunState: 'active',
          hasActiveRun: true,
          activeRunIds: ['run-1', 2],
          totalTokens: 30,
          totalTokensFresh: false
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
  assertEq(clipWorkflowText('a\nb', 1), 'a…', '裁剪保留省略')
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

await r.check('WF5', 'workflowRoute：start/ready/snapshot/changed/message/offline/stop/refresh', () => {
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
    spawn: (_command, _args, options) => {
      spawnCount += 1
      spawnOptions.push(options)
      spawnArgs.push(_args)
      const child = fakeChild()
      children.push(child)
      return child
    },
    restartDelayMs: 5,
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
  assert(!JSON.stringify(spawnArgs[0]).includes('secret-token'), 'token 不进 argv')
  child.stdout.emit('data', `${JSON.stringify({ type: 'reset' })}\n`)
  child.stdout.emit('data', `${JSON.stringify({ type: 'ready', connId: 'conn-1' })}\n`)
  assertEq(route.status().connected, true, 'ready 后 connected')
  assertEq(route.status().connId, 'conn-1', 'connId')
  child.stdout.emit(
    'data',
    `${JSON.stringify({
      type: 'snapshot',
      payload: { subscribed: true, list: { sessions: [{ agentId: 'main', key: 'agent:main:main' }] } }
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

  route.start()
  assertEq(spawnCount, 1, '重复 start 不 spawn')
  assert(child.writes.some((line) => line.includes('"refresh"')), '重复 start 发 refresh')
  route.stop()
  assertEq(route.status().running, false, 'stop 后不再运行')
  assertEq(child.killed, true, 'stop 杀子进程')
  assert(events.some((event) => event.type === 'offline'), 'stop/关闭发 offline')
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
  children[0].stdout.emit('data', `${JSON.stringify({ type: 'error', message: 'boom' })}\n`)
  assertEq(route.status().lastError, 'boom', '记录 lastError')
  children[0].emit('close', 1)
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
  assert(routeScript.includes('resolveGatewayClientVersion'), '握手版本从 OpenClaw 包实时读取')
  assert(!routeScript.includes('2026.11.13'), '不再写死旧客户端版本')
  const stripComments = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert(!/workboard/i.test(stripComments(routeScript)), '路由脚本不碰 Workboard')
  const routeService = readFileSync(
    join(repoRoot, 'electron', 'main', 'services', 'workflowRoute.ts'),
    'utf8'
  )
  assert(!/workboard/i.test(stripComments(routeService)), '路由服务不碰 Workboard')
  const page = readFileSync(join(repoRoot, 'src', 'views', 'agents', 'WorkflowPage.vue'), 'utf8')
  assert(page.includes('workflow.onEvent'), '页面订阅实时事件')
  assert(page.includes('session-message') || page.includes('session.message'), '页面展示消息日志')
  assert(page.includes('contextSessions'), '筛选保留父链上下文节点')
  assert(page.includes('summarizeWorkflow(filteredSessions.value)'), '统计按当前筛选口径')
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
  const startup = readFileSync(join(repoRoot, 'electron', 'main', 'startup', 'agents.ts'), 'utf8')
  assert(startup.includes('createWorkflowRoute') && startup.includes('workflow-route.mjs'), 'startup 创建工作流路由')
  assert(startup.includes('openClawPackageJson'), 'startup 注入 OpenClaw 版本路径')
  return '接线与只读边界 ✓'
})

const result = r.toJSON({ bundles })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-agents.json'), result)
process.exitCode = ok ? 0 : 1
