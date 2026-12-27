// test/group-config.accept.mjs —— 群聊策略 → OpenClaw 配置编译验收（4.5）
//
// 验的是 electron/main/services/characterGroupConfig.ts 的纯编译层：
// - channels.qqbot.groups["*"]（回复开关/需要@/历史/群提示词）与 groupPolicy 硬闸；
// - plugins.load.paths / plugins.entries["feiyu-guard"]（随包 hook 插件 + 策略配置）；
// - 4.4 双 agent 迁移：删 feiyu-group 条目与绑定、确保 feiyu 的 qqbot 渠道绑定、
//   保留其它 agent/用户手工绑定。
// 不 spawn CLI、不写盘（applyCharacterGroupPolicy 的落盘路径由真实验收/运行验证）。

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertDeepEq,
  assertEq,
  bundleEntry,
  printResult,
  tmpDir,
  writeJson
} from './_lib.mjs'

const modPath = bundleEntry(
  'electron/main/services/characterGroupConfig.ts',
  'group-config.mjs'
)
const {
  applyCharacterGroupPolicy,
  buildGroupOpenClawPatch,
  buildGuardConfig,
  clearPendingFeiyuBindings,
  desiredBindings,
  guardPluginDir,
  GUARD_PLUGIN_ID
} = await import(pathToFileURL(modPath).href)

const repoRoot = join(__dirname, '..')
const pluginsRoot = join(repoRoot, 'resources', 'openclaw-plugins')
const dataDir = join(repoRoot, 'test', '.tmp', 'group-config-data')

/** 与宿主 GroupSettings 默认值一致（policy-core 的 groupPolicy.ts 是权威定义） */
function defaultGroup(overrides = {}) {
  return {
    replyEnabled: true,
    requireMention: true,
    voiceEnabled: false,
    dailyVoiceCap: 2,
    words: {
      enabled: true,
      action: 'replace',
      replaceWith: '你',
      list: ['宝宝', '宝贝', '亲爱的', '老公', '老婆', '主人']
    },
    memoryIsolated: true,
    historyLimit: 20,
    extraPrompt: '',
    ...overrides
  }
}

function input(group = defaultGroup()) {
  return { dataDir, pluginsRoot, group, timezone: 'Asia/Shanghai' }
}

const r = new Recorder('群聊策略 → OpenClaw 配置（单 agent + feiyu-guard）')

await r.check('G1', '默认策略：qqbot 群配置/回复闸/guard 插件条目 形状正确', () => {
  const { patch } = buildGroupOpenClawPatch(input(), { bindings: [] })
  const qqbot = patch.channels.qqbot
  assertEq(qqbot.groupPolicy, 'open', '群回复默认开 → groupPolicy=open')
  const group = qqbot.groups['*']
  assertEq(group.requireMention, true, '默认必须 @')
  assertEq(group.historyLimit, 20, '默认历史 20')
  assertEq(group.toolPolicy, 'restricted', '群工具策略 restricted（语音由 guard 硬控，不用 none 一刀切）')
  assert(typeof group.prompt === 'string' && group.prompt.includes('群'), '群提示词存在')
  assert(group.prompt.includes('你'), '提示词含称呼规则')
  const entry = patch.plugins.entries[GUARD_PLUGIN_ID]
  assertEq(entry.enabled, true, 'guard 插件启用')
  assertEq(entry.hooks, undefined, 'guard 不读取会话内容，不申请 allowConversationAccess（最小授权）')
  assertDeepEq(entry.config.policy, {
    replyEnabled: true,
    requireMention: true,
    voice: { enabled: false, dailyCap: 2 },
    words: {
      enabled: true,
      action: 'replace',
      replaceWith: '你',
      list: ['宝宝', '宝贝', '亲爱的', '老公', '老婆', '主人']
    },
    memoryIsolated: true,
    historyLimit: 20
  }, 'guard 配置与 GroupSettings 一一对应')
  assertEq(entry.config.version, 1, 'guard 配置版本 v1')
  assertEq(entry.config.statePath, join(dataDir, 'character', 'group-guard-state.json'), '计数状态落在 character 数据目录')
  return '群配置/闸门/插件条目/策略映射 正确'
})

await r.check('G2', '群回复关闭 → groupPolicy=disabled（硬闸，不靠提示词）', () => {
  const { patch } = buildGroupOpenClawPatch(input(defaultGroup({ replyEnabled: false })))
  assertEq(patch.channels.qqbot.groupPolicy, 'disabled', '关回复=disabled')
  assertEq(patch.plugins.entries[GUARD_PLUGIN_ID].config.policy.replyEnabled, false, 'guard 也收到关闭态（双重保险）')
  return 'groupPolicy=disabled + guard 双保险'
})

await r.check('G3', '语音/词表/记忆/历史字段进入 guard 配置', () => {
  const group = defaultGroup({
    voiceEnabled: true,
    dailyVoiceCap: 7,
    words: { enabled: true, action: 'block', replaceWith: '喂', list: ['宝', '老公'] },
    memoryIsolated: false,
    historyLimit: 5,
    extraPrompt: '群里别聊工作'
  })
  const cfg = buildGuardConfig(input(group))
  assertEq(cfg.policy.voice.enabled, true, '语音开')
  assertEq(cfg.policy.voice.dailyCap, 7, '日上限透传')
  assertEq(cfg.policy.words.action, 'block', '词过滤动作 block')
  assertEq(cfg.policy.words.list.length, 2, '词表透传')
  assertEq(cfg.policy.memoryIsolated, false, '记忆隔离可关')
  assertEq(cfg.policy.historyLimit, 5, '历史条数透传')
  const { patch } = buildGroupOpenClawPatch(input(group))
  assert(patch.channels.qqbot.groups['*'].prompt.includes('群里别聊工作'), '额外提示词进群 prompt')
  return '语音/词表/记忆/历史/额外提示词 全部进配置'
})

await r.check('G4', 'plugins.load.paths 追加 guard 目录且保留既有路径（去重）', () => {
  const { patch } = buildGroupOpenClawPatch(input(), {
    loadPaths: ['/opt/other-plugin', guardPluginDir(pluginsRoot)]
  })
  const paths = patch.plugins.load.paths
  assertEq(paths.filter((p) => p === guardPluginDir(pluginsRoot)).length, 1, 'guard 目录只出现一次')
  assert(paths.includes('/opt/other-plugin'), '既有 load path 保留')
  return 'load.paths 合并去重'
})

await r.check('G5', '迁移：删 feiyu-group 条目与绑定，确保 feiyu 的 qqbot 渠道绑定，保留其它绑定', () => {
  const { patch } = buildGroupOpenClawPatch(input(), {
    bindings: [
      { type: 'route', agentId: 'feiyu-group', match: { channel: 'qqbot', peer: { kind: 'group', id: '*' } }, description: 'qqbot peer=group:*' },
      { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' }, description: 'qqbot' },
      { type: 'route', agentId: 'main', match: { channel: 'telegram' } },
      { type: 'route', agentId: 'main', match: { channel: 'qqbot', peer: { kind: 'group', id: 'g1' } } }
    ]
  })
  assertEq(patch.agents.entries['feiyu-group'], null, 'feiyu-group agent 条目置 null 删除')
  const bindings = patch.bindings
  assert(!bindings.some((b) => b.agentId === 'feiyu-group'), 'feiyu-group 绑定被删')
  assert(bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot' && !b.match.peer), 'feiyu qqbot 渠道绑定保留')
  assert(bindings.some((b) => b.agentId === 'main' && b.match.channel === 'telegram'), '其它渠道绑定保留')
  assert(bindings.some((b) => b.agentId === 'main' && b.match.peer), '其它 agent 的 peer 规则保留（用户手工绑定不碰）')
  assert(!bindings.some((b) => 'description' in b), 'CLI 展示字段 description 必须剥离（schema 不接受）')
  return '双 agent 迁移 + 用户绑定保留'
})

await r.check('G6', 'desiredBindings：缺 feiyu qqbot 绑定会补；不重复；空数组也补', () => {
  const withExisting = desiredBindings([
    { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
    { type: 'route', agentId: 'main', match: { channel: 'feishu' } }
  ])
  assertEq(withExisting.filter((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot').length, 1, '不重复添加')
  const empty = desiredBindings([])
  assertDeepEq(empty, [{ type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } }], '空绑定补默认')
  return '补绑定/去重'
})

await r.check('G7', '幂等：同一输入两次编译结果深度相等', () => {
  const a = buildGroupOpenClawPatch(input())
  const b = buildGroupOpenClawPatch(input())
  assertDeepEq(a.patch, b.patch, '同样输入 → 同样 patch')
  return '编译幂等'
})

await r.check('G8', 'qqbot 未配置：只装 guard 插件、不写半截 channels/bindings', () => {
  const { patch, replacePaths } = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: false },
    { bindings: [{ type: 'route', agentId: 'feiyu-group', match: { channel: 'qqbot', peer: { kind: 'group', id: '*' } } }] }
  )
  assertEq(patch.channels, undefined, '不写 channels.qqbot（避免造出缺 appId 的半截配置）')
  assertEq(patch.bindings, undefined, '不碰 bindings（避免把 feiyu 绑到不存在的渠道）')
  assertEq(patch.agents, undefined, '没有 bindings 可迁移时不删 feiyu-group agent（防 schema 整单被拒）')
  assertEq(patch.plugins.entries[GUARD_PLUGIN_ID].enabled, true, 'guard 插件照装')
  assert(!replacePaths.includes('bindings'), 'replacePaths 不含 bindings')
  return '未配置渠道时安全降级'
})

await r.check('G9', 'qqbot 已配置：channels 与 bindings 都写、replacePaths 含 bindings', () => {
  const { patch, replacePaths } = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: true },
    { bindings: [{ type: 'route', agentId: 'main', match: { channel: 'feishu' } }] }
  )
  assertEq(patch.channels.qqbot.groupPolicy, 'open', '渠道已配置才写群策略')
  assert(Array.isArray(patch.bindings), '写 bindings')
  assert(replacePaths.includes('bindings'), 'replacePaths 含 bindings')
  return '已配置渠道时正常写'
})

await r.check('G10', '双真源防护：configManager 不再用 app.json 旧表单覆盖角色管理的群策略', () => {
  const src = readFileSync(join(repoRoot, 'electron', 'main', 'configManager.ts'), 'utf-8')
  assert(src.includes('qqbotManagedByCharacter'), 'configManager 有「角色已管理群策略」判定')
  assert(
    /if \(!qqbotManagedByCharacter\) \{[\s\S]{0,400}?qqCfg\.groupPolicy[\s\S]{0,200}?qqCfg\.requireMention/.test(src),
    '旧表单 groupPolicy/requireMention 写入必须被该判定包住'
  )
  return '旧表单不再覆盖角色页群策略'
})

await r.check('G11', '真实 CLI 形状（无 type、带 description）→ patch 收敛且保留 schema 允许字段', () => {
  // `openclaw agents bindings --json` 的实际输出形状（描述字段为展示用，schema 不接受）
  const cliShape = [
    { agentId: 'feiyu-group', match: { channel: 'qqbot', peer: { kind: 'group', id: '*' } }, description: 'qqbot peer=group:*' },
    { agentId: 'main', match: { channel: 'feishu' }, comment: 'keep me', description: 'feishu' }
  ]
  const cleaned = desiredBindings(cliShape)
  assertEq(cleaned.length, 2, '合法绑定保留 + 补 feiyu qqbot')
  for (const binding of cleaned) {
    assert(!('description' in binding), `description 已剥离：${JSON.stringify(binding)}`)
    assertEq(binding.type, 'route', '缺失 type 补 route')
  }
  assertEq(cleaned.find((b) => b.agentId === 'main')?.comment, 'keep me', 'schema 允许的 comment 保留（不只留三字段）')
  assert(!cleaned.some((b) => b.agentId === 'feiyu-group'), 'feiyu-group 已删')
  assert(cleaned.some((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot'), '补了 feiyu qqbot')
  return 'CLI 输出可直接安全进 config patch'
})

await r.check('G12', 'openclaw.json 存在但 bindings 缺失（视为空数组）：仍补 feiyu qqbot 绑定并清旧 agent', () => {
  const { patch, replacePaths } = buildGroupOpenClawPatch({ ...input(), qqbotConfigured: true }, { bindings: [] })
  assertEq(patch.agents.entries['feiyu-group'], null, '空 bindings 也清 feiyu-group agent 条目')
  assertDeepEq(
    patch.bindings,
    [{ type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } }],
    '补 feiyu 的 qqbot 渠道绑定（新装/清空 bindings 用户也要路由到 feiyu）'
  )
  assert(replacePaths.includes('bindings'), 'replacePaths 含 bindings')
  return '缺失 bindings 按空数组处理'
})

await r.check('G13', '既有 allowlist 保留：开启群回复不静默放开所有群；关闭仍写 disabled', () => {
  const allow = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: true },
    { bindings: [], groupPolicy: 'allowlist' }
  )
  assertEq(allow.patch.channels.qqbot.groupPolicy, 'allowlist', '原 allowlist 保留')
  const off = buildGroupOpenClawPatch(
    { ...input(defaultGroup({ replyEnabled: false })), qqbotConfigured: true },
    { bindings: [], groupPolicy: 'allowlist' }
  )
  assertEq(off.patch.channels.qqbot.groupPolicy, 'disabled', '关群回复仍硬置 disabled')
  const open = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: true },
    { bindings: [], groupPolicy: 'disabled' }
  )
  assertEq(open.patch.channels.qqbot.groupPolicy, 'open', '原 disabled 且开启 → open')
  return '白名单不被静默改写'
})

await r.check('G14', 'applyCharacterGroupPolicy 行为级：不 spawn CLI，直接迁移 openclaw.json（含凭证保留/失败安全）', async () => {
  const root = mkdtempSync(join(tmpDir, 'group-config-apply-'))
  const cfgDir = join(root, 'config', '.openclaw')
  mkdirSync(cfgDir, { recursive: true })
  const cfgPath = join(cfgDir, 'openclaw.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: { entries: { feiyu: { workspace: 'w' }, 'feiyu-group': { workspace: 'wg' } } },
      bindings: [
        { type: 'route', agentId: 'feiyu-group', match: { channel: 'qqbot', peer: { kind: 'group', id: '*' } } },
        { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } }
      ],
      channels: { qqbot: { enabled: true, appId: 'app-1', clientSecretFile: 's.json' } },
      plugins: { load: { paths: ['existing/path'] } }
    }),
    'utf8'
  )
  const res = await applyCharacterGroupPolicy({
    dataDir: root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(res.ok, true, 'apply 成功（无 runtime/无 CLI 也可）')
  const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assertEq(after.agents?.entries?.['feiyu-group'], undefined, 'feiyu-group agent 条目已删')
  assertEq(after.bindings.length, 1, 'bindings 只剩 feiyu 一条')
  assertEq(after.bindings[0].agentId, 'feiyu', '保留 feiyu qqbot 绑定')
  assertEq(after.channels.qqbot.groups['*'].requireMention, true, 'groups["*"] 写入')
  assertEq(after.channels.qqbot.groupPolicy, 'open', '群回复开 → groupPolicy=open')
  assertEq(after.channels.qqbot.appId, 'app-1', '既有 appId 保留')
  assertEq(after.channels.qqbot.clientSecretFile, 's.json', '既有凭证引用保留')
  assert(after.plugins.load.paths.includes(guardPluginDir(pluginsRoot)), 'guard load path 追加')
  assertEq(after.plugins.entries['feiyu-guard'].enabled, true, 'guard 条目启用')
  assertEq(after.plugins.entries['feiyu-guard'].config.version, 1, 'guard config version=1')
  // 安全失败：没有 openclaw.json 时返回 ok:false 且不抛
  const empty = mkdtempSync(join(tmpDir, 'group-config-empty-'))
  const emptyRes = await applyCharacterGroupPolicy({ dataDir: empty, pluginsRoot, group: defaultGroup() })
  assertEq(emptyRes.ok, false, '无 openclaw.json → 安全失败')
  return '真实读改写行为 + 凭证保留 + 安全失败'
})

await r.check('G15', 'feiyu agent 条目不存在：群策略不得补 feiyu 绑定，并清掉悬空绑定', () => {
  const { patch, replacePaths } = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: true },
    {
      bindings: [
        { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
        { type: 'route', agentId: 'main', match: { channel: 'feishu' } }
      ],
      feiyuAgentPresent: false
    }
  )
  assert(Array.isArray(patch.bindings), '有 bindings 时仍写 bindings')
  assert(!patch.bindings.some((b) => b.agentId === 'feiyu'), '无 feiyu 条目时不得保留/补 feiyu 绑定')
  assert(patch.bindings.some((b) => b.agentId === 'main'), '其它 agent 绑定保留')
  assertDeepEq(desiredBindings([], { hasFeiyuAgent: false }), [], '空 bindings + 无 feiyu 条目不补默认绑定')
  assert(replacePaths.includes('bindings'), '声明 bindings 为整体替换路径（本地 merge 亦整体替换数组）')
  return '无条目 → 不补绑定并清理悬空绑定'
})

await r.check('G16', 'applyCharacterGroupPolicy：agents.entries 无 feiyu 时清掉悬空 binding 后可正常落盘', async () => {
  const root = mkdtempSync(join(tmpDir, 'group-config-dangling-'))
  const cfgDir = join(root, 'config', '.openclaw')
  mkdirSync(cfgDir, { recursive: true })
  const cfgPath = join(cfgDir, 'openclaw.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: { entries: { main: {} } },
      bindings: [
        { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
        { type: 'route', agentId: 'main', match: { channel: 'feishu' } }
      ],
      channels: { qqbot: { enabled: true, appId: 'app-1', clientSecretFile: 's.json' } },
      plugins: { load: { paths: ['existing/path'] } }
    }),
    'utf8'
  )
  const res = await applyCharacterGroupPolicy({
    dataDir: root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(res.ok, true, 'apply 成功')
  const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert(!after.bindings.some((b) => b.agentId === 'feiyu'), '悬空 feiyu binding 已清掉')
  assert(after.bindings.some((b) => b.agentId === 'main'), '其它绑定保留')
  assert(after.channels.qqbot.groups['*'], '群策略照常写入')
  return '悬空绑定自愈 + 其它绑定/群策略保留'
})

await r.check('G17', '未配置 qqbot 但 feiyu 条目缺失：仍清掉悬空 feiyu binding，保留其它绑定', () => {
  const { patch, replacePaths } = buildGroupOpenClawPatch(
    { ...input(), qqbotConfigured: false },
    {
      bindings: [
        { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
        { type: 'route', agentId: 'main', match: { channel: 'telegram' } }
      ],
      feiyuAgentPresent: false
    }
  )
  assertEq(patch.channels, undefined, 'qqbot 未配置不写半截 channels')
  assertEq(patch.agents, undefined, 'qqbot 未配置不迁移 feiyu-group agent 条目')
  assert(!patch.bindings.some((b) => b.agentId === 'feiyu'), '悬空 feiyu binding 被清掉')
  assert(patch.bindings.some((b) => b.agentId === 'main'), '其它绑定保留')
  assert(replacePaths.includes('bindings'), '写 bindings 时声明整体替换路径')
  return 'qqbot 未配置场景也能清理悬空绑定'
})

await r.check('G18', '自愈后重建 feiyu 条目：此前被清掉的多渠道 feiyu binding 会恢复', async () => {
  const root = mkdtempSync(join(tmpDir, 'group-config-restore-'))
  const cfgDir = join(root, 'config', '.openclaw')
  mkdirSync(cfgDir, { recursive: true })
  const cfgPath = join(cfgDir, 'openclaw.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: { entries: { main: {} } },
      bindings: [
        { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
        { type: 'route', agentId: 'feiyu', match: { channel: 'feishu' } },
        { type: 'route', agentId: 'main', match: { channel: 'telegram' } }
      ],
      channels: { qqbot: { enabled: true, appId: 'app-1', clientSecretFile: 's.json' } },
      plugins: { load: { paths: ['existing/path'] } }
    }),
    'utf8'
  )
  const first = await applyCharacterGroupPolicy({
    dataDir: root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(first.ok, true, '第一次（feiyu 缺失）落盘成功')
  const cleaned = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert(!cleaned.bindings.some((b) => b.agentId === 'feiyu'), '悬空 feiyu binding 已清掉')

  // 模拟 bootstrap 的官方 config patch 把 feiyu 条目补回来
  cleaned.agents.entries.feiyu = { workspace: 'w' }
  writeFileSync(cfgPath, JSON.stringify(cleaned, null, 2), 'utf8')
  const second = await applyCharacterGroupPolicy({
    dataDir: root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(second.ok, true, '第二次（feiyu 已恢复）落盘成功')
  const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert(after.bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot'), 'qqbot 绑定恢复')
  assert(after.bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'feishu'), '飞书绑定恢复')
  assert(after.bindings.some((b) => b.agentId === 'main' && b.match.channel === 'telegram'), '其它 agent 绑定保留')
  return '多渠道 feiyu binding 在条目恢复后补回'
})

await r.check('G19', 'feiyu 条目键大小写归一：FeiYu 视为已存在，不误删 feiyu binding', async () => {
  const root = mkdtempSync(join(tmpDir, 'group-config-case-'))
  const cfgDir = join(root, 'config', '.openclaw')
  mkdirSync(cfgDir, { recursive: true })
  const cfgPath = join(cfgDir, 'openclaw.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: { entries: { main: {}, FeiYu: { workspace: 'w' } } },
      bindings: [{ type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } }],
      channels: { qqbot: { enabled: true, appId: 'app-1', clientSecretFile: 's.json' } },
      plugins: { load: { paths: ['existing/path'] } }
    }),
    'utf8'
  )
  const res = await applyCharacterGroupPolicy({
    dataDir: root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(res.ok, true, 'apply 成功')
  const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert(after.bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot'), 'feiyu binding 保留')
  return '归一化 key 不误判缺失'
})

await r.check('G20', 'qqbot 未配置时也能恢复非 qqbot 暂存绑定；显式清空后不再复活', async () => {
  const makeRoot = (prefix) => {
    const root = mkdtempSync(join(tmpDir, prefix))
    const cfgDir = join(root, 'config', '.openclaw')
    mkdirSync(cfgDir, { recursive: true })
    const cfgPath = join(cfgDir, 'openclaw.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        agents: { entries: { main: {} } },
        bindings: [
          { type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } },
          { type: 'route', agentId: 'feiyu', match: { channel: 'feishu' } },
          { type: 'route', agentId: 'main', match: { channel: 'telegram' } }
        ],
        plugins: { load: { paths: ['existing/path'] } }
      }),
      'utf8'
    )
    return { root, cfgPath }
  }

  // 1) 缺失 feiyu 时暂存，重建 feiyu 后应恢复飞书绑定，但不能给未配置的 qqbot 造绑定
  const first = makeRoot('group-config-restore-no-qqbot-')
  await applyCharacterGroupPolicy({
    dataDir: first.root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  const cleaned = JSON.parse(readFileSync(first.cfgPath, 'utf8'))
  assert(!cleaned.bindings.some((b) => b.agentId === 'feiyu'), '第一次清理悬空 feiyu 绑定')
  cleaned.agents.entries.feiyu = { workspace: 'w' }
  writeFileSync(first.cfgPath, JSON.stringify(cleaned, null, 2), 'utf8')
  const restoreRes = await applyCharacterGroupPolicy({
    dataDir: first.root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  assertEq(restoreRes.ok, true, '第二次落盘成功')
  const restored = JSON.parse(readFileSync(first.cfgPath, 'utf8'))
  assert(
    restored.bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'feishu'),
    'qqbot 未配置时飞书绑定仍能恢复'
  )
  assert(
    !restored.bindings.some((b) => b.agentId === 'feiyu' && b.match.channel === 'qqbot'),
    'qqbot 未配置时不能补 qqbot 绑定'
  )
  assert(
    restored.bindings.some((b) => b.agentId === 'main' && b.match.channel === 'telegram'),
    '其它 agent 绑定保留'
  )

  // 2) 用户显式清空渠道后，之前暂存的绑定不得在下次 apply 时复活
  const second = makeRoot('group-config-clear-pending-')
  await applyCharacterGroupPolicy({
    dataDir: second.root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  clearPendingFeiyuBindings(second.cfgPath)
  const cleared = JSON.parse(readFileSync(second.cfgPath, 'utf8'))
  cleared.agents.entries.feiyu = { workspace: 'w' }
  writeFileSync(second.cfgPath, JSON.stringify(cleared, null, 2), 'utf8')
  await applyCharacterGroupPolicy({
    dataDir: second.root,
    pluginsRoot,
    group: defaultGroup(),
    timezone: 'Asia/Shanghai'
  })
  const afterClear = JSON.parse(readFileSync(second.cfgPath, 'utf8'))
  assert(
    !afterClear.bindings.some((b) => b.agentId === 'feiyu'),
    '显式清空后暂存绑定不再写回'
  )
  return '非 qqbot 绑定恢复 / 不造 qqbot 绑定 / 清空后不复活 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-group-config.json'), result)
process.exitCode = ok ? 0 : 1
