// test/agents.accept.mjs —— 多 Agent 管理/协作工作台（P1a–P2）
//
// 只 bundle 真源码，不连真网关、不读写真实 openclaw.json：
//   1) roster/workboard/sessions 纯解析；
//   2) service 用注入 runner/configText 验证 CLI 参数、回退与错误映射；
//   3) IPC 用 fake registrar 验证通道/信封/参数校验。

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  writeJson,
  __dirname
} from './_lib.mjs'

const bundles = {
  roster: 'electron/main/agents/roster.ts',
  workboard: 'electron/main/agents/workboard.ts',
  sessions: 'electron/main/agents/sessions.ts',
  service: 'electron/main/agents/service.ts',
  chat: 'electron/main/agents/chat.ts',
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
const { registerAgentsIpc } = mods.ipc
const { AGENTS_IPC, AGENTS_CHAT_EVENTS } = mods.ipcConstants

const r = new Recorder('多 Agent 管理/协作工作台（P1a–P2）')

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

const result = r.toJSON({ bundles })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-agents.json'), result)
process.exitCode = ok ? 0 : 1
