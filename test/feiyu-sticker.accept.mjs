// test/feiyu-sticker.accept.mjs —— 随包 OpenClaw 工具插件 feiyu-sticker 验收
//
// 纯 Node、零 npm 依赖：
// - 直接 import resources/openclaw-plugins/feiyu-sticker/{policy,runner,plugin}.mjs（真源码）；
// - 用 fake api / fake ctx.delivery.send 驱动真实工具注册与执行（不连网关/QQ）；
// - 用临时目录打真实 fs 的选图/冷却/暂存/状态回滚/配置编译（characterGroupConfig.ts）。
// 覆盖：manifest/package 形状、fail-closed 配置、路径穿越消毒、情绪/关键词/冷却选图、
//       feiyu+qqbot 工具门控、C2C/群聊发送、群总闸、失败回滚冷却/use 不涨、暂存白名单目录、
//       宿主配置编译（plugins.load.paths + entries["feiyu-sticker"]）、清理路径/注入接线锁。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  writeJson
} from './_lib.mjs'

const pluginDir = join(repoRoot, 'resources', 'openclaw-plugins', 'feiyu-sticker')
const policyMod = await import(pathToFileURL(join(pluginDir, 'policy.mjs')).href)
const runnerMod = await import(pathToFileURL(join(pluginDir, 'runner.mjs')).href)
const pluginMod = await import(pathToFileURL(join(pluginDir, 'plugin.mjs')).href)
const groupConfigMod = await import(
  pathToFileURL(bundleEntry('electron/main/services/characterGroupConfig.ts', 'feiyu-sticker-group-config.mjs'))
)

const {
  STICKER_PLUGIN_VERSION,
  STICKER_TOOL_NAME,
  STICKER_COOLDOWN_MS,
  parseStickerToolConfig,
  parseStickerRecords,
  normalizeEmotionQuery,
  summarizeEmotions,
  resolveStickerSelection,
  buildToolDescription,
  parseQqTargetScope,
  normalizeToolQuery
} = policyMod
const { createStickerToolRunner } = runnerMod
const { isFeiyuStickerContext, registerFeiyuSticker } = pluginMod
const {
  STICKER_PLUGIN_ID,
  buildGroupOpenClawPatch,
  buildStickerPluginConfig,
  applyCharacterGroupPolicy,
  stickerPluginDir
} = groupConfigMod

const suite = new Recorder('feiyu-sticker')
const roots = []

function mkRoot(name) {
  const root = mkdtempSync(join(tmpDir, `feiyu-sticker-${name}-`))
  roots.push(root)
  return root
}

function pngBytes(seed = 1) {
  const body = Buffer.alloc(16)
  body.fill(seed % 256)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    body
  ])
}

function makeConfig(root, overrides = {}) {
  return {
    version: STICKER_PLUGIN_VERSION,
    stickersDir: join(root, 'data', 'character', 'stickers'),
    metaPath: join(root, 'data', 'character', 'stickers.json'),
    statePath: join(root, 'data', 'character', 'sticker-channel-state.json'),
    mediaCacheDir: join(root, 'config', '.openclaw', 'media', 'feiyu-stickers'),
    stickersEnabled: true,
    policy: { replyEnabled: true },
    ...overrides
  }
}

function seedStickers(root, items) {
  const config = makeConfig(root)
  mkdirSync(config.stickersDir, { recursive: true })
  const records = items.map((item, index) => {
    const record = {
      id: item.id ?? `sticker-${index + 1}`,
      name: item.name ?? `表情${index + 1}`,
      file: item.file ?? `${item.id ?? `sticker-${index + 1}`}.png`,
      format: item.format ?? 'png',
      size: item.bytes ? item.bytes.length : 42,
      hash: 'h'.repeat(64),
      emotion: item.emotion ?? 'happy',
      tags: item.tags ?? [],
      use: item.use ?? 0,
      enabled: item.enabled !== false,
      createdAt: 1,
      lastUsedAt: item.lastUsedAt ?? 0,
      cooldownUntil: item.cooldownUntil ?? 0
    }
    if (item.bytes) writeFileSync(join(config.stickersDir, record.file), item.bytes)
    return record
  })
  writeFileSync(config.metaPath, JSON.stringify(records, null, 2), 'utf8')
  return records
}

function makeCtx(overrides = {}) {
  const sends = []
  return {
    sends,
    ctx: {
      agentId: 'feiyu',
      sessionKey: 'agent:feiyu:qqbot:direct:OPENID',
      deliveryContext: { channel: 'qqbot', to: 'qqbot:c2c:OPENID', accountId: 'default' },
      delivery: {
        send: async (payload) => {
          sends.push(payload)
        }
      },
      ...overrides
    }
  }
}

function readStateFile(config) {
  try {
    return JSON.parse(readFileSync(config.statePath, 'utf8'))
  } catch {
    return null
  }
}

// ── F1 插件清单/包配置：工具声明、配置 schema、入口扩展 ─────────────────────────
await suite.check('F1', 'plugin manifest/package：contracts.tools、configSchema.additionalProperties、入口声明', () => {
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'openclaw.plugin.json'), 'utf8'))
  assertEq(manifest.id, STICKER_PLUGIN_ID, 'manifest id 与宿主常量一致')
  assertEq(manifest.activation?.onStartup, true, '启动时注册')
  assertEq(manifest.contracts?.tools?.includes(STICKER_TOOL_NAME), true, '声明工具名 feiyu_send_sticker')
  assertEq(manifest.configSchema?.additionalProperties, true, 'configSchema 允许扩展字段')
  assertEq(manifest.configSchema?.type, 'object', 'configSchema 是对象')
  const schemaProps = manifest.configSchema?.properties ?? {}
  for (const key of ['version', 'stickersDir', 'metaPath', 'statePath', 'mediaCacheDir', 'stickersEnabled', 'policy']) {
    assert(Object.prototype.hasOwnProperty.call(schemaProps, key), `configSchema 声明字段 ${key}`)
  }
  assert(
    Boolean(schemaProps.policy?.properties?.replyEnabled),
    'configSchema 声明 policy.replyEnabled（群总闸）'
  )
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  assertEq(pkg.name, STICKER_PLUGIN_ID, 'package name 一致')
  assertEq(pkg.type, 'module', 'ESM 插件')
  assertEq(pkg.openclaw?.extensions?.includes('./index.mjs'), true, '扩展入口指向 index.mjs')
  const entry = readFileSync(join(pluginDir, 'index.mjs'), 'utf8')
  assert(entry.includes("from 'openclaw/plugin-sdk/plugin-entry'"), '入口用官方 plugin-entry SDK')
  assert(entry.includes('registerFeiyuSticker(api)'), '入口调用注册函数')
  return 'manifest/package ✓'
})

// ── F2 配置/贴纸消毒：fail-closed、路径穿越、字段约束 ───────────────────────────
await suite.check('F2', '配置 fail-closed 与贴纸记录消毒：版本/路径/非法文件记录全部拒绝', () => {
  const root = mkRoot('config')
  const base = makeConfig(root)
  assertEq(parseStickerToolConfig(base)?.version, 1, '合法配置解析成功')
  assertEq(parseStickerToolConfig({ ...base, version: 2 }), null, 'version≠1 → null（不注册工具）')
  assertEq(parseStickerToolConfig({ ...base, statePath: '' }), null, '缺路径 → null')
  assertEq(parseStickerToolConfig(null), null, 'null 配置 → null')
  assertEq(parseStickerToolConfig({ ...base, stickersEnabled: false })?.stickersEnabled, false, '可关闭表情包总开关')
  assertEq(parseStickerToolConfig({ ...base, policy: { replyEnabled: false } })?.policy.replyEnabled, false, '群总闸透传')

  const raw = JSON.stringify([
    { id: 'ok1', name: '开心鱼', file: 'ok1.png', format: 'png', emotion: 'happy', tags: ['摸鱼'], use: 2, enabled: true, size: 10, lastUsedAt: 1, cooldownUntil: 0 },
    { id: '../evil', name: 'bad-id', file: 'ok1.png', format: 'png', enabled: true },
    { id: 'bad2', name: 'bad-file', file: '../evil.png', format: 'png', enabled: true },
    { id: 'bad3', name: 'bad-format', file: 'x.exe', format: 'exe', enabled: true },
    { id: 'bad4', name: 'traversal', file: 'a..b.png', format: 'png', enabled: true },
    { id: 'bad5', name: 'not-enabled', file: 'ok1.png', format: 'png', enabled: 'yes' },
    { id: '__proto__', name: 'proto', file: 'ok1.png', format: 'png', enabled: true },
    { id: 'constructor', name: 'ctor', file: 'ok1.png', format: 'png', enabled: true },
    { id: 'ok2', name: '  ', file: 'ok2.webp', format: 'WEBP', emotion: 'happy', tags: ['x', 'x', 1], use: -1, enabled: true }
  ])
  const records = parseStickerRecords(raw)
  assertEq(records.length, 2, '只保留 2 条合法记录')
  assertEq(records[0].id, 'ok1', '合法记录保留')
  assertEq(records[0].tags.join(','), '摸鱼', 'tags 正常')
  assertEq(records[0].use, 2, 'use 保留')
  const second = records[1]
  assertEq(second.id, 'ok2', '第二条合法记录保留')
  assertEq(second.name, '表情', '空名称回退「表情」')
  assertEq(second.format, 'webp', '格式统一小写')
  assertEq(second.use, 0, '负数 use 归零')
  assertEq(second.tags.join(','), 'x', '标签去重去非字符串')
  assertEq(parseStickerRecords('not json').length, 0, '坏 JSON 返回空数组不抛')
  assertEq(parseStickerRecords('{"a":1}').length, 0, '非数组返回空数组')
  return '配置/记录消毒 ✓'
})

// ── F3 情绪映射与选图：中文情绪、关键词、冷却、停用、排序 ───────────────────────
await suite.check('F3', '情绪映射/选图：中文情绪与关键词匹配、冷却与停用过滤、按使用次数轮换', () => {
  assertEq(normalizeEmotionQuery('开心'), 'happy', '开心→happy')
  assertEq(normalizeEmotionQuery('害羞'), 'shy', '害羞→shy')
  assertEq(normalizeEmotionQuery('生气'), 'angry', '生气→angry')
  assertEq(normalizeEmotionQuery('难过'), 'sad', '难过→sad')
  assertEq(normalizeEmotionQuery('惊讶'), 'surprised', '惊讶→surprised')
  assertEq(normalizeEmotionQuery('想你'), 'miss', '想你→miss')
  assertEq(normalizeEmotionQuery('困'), 'sleepy', '困→sleepy')
  assertEq(normalizeEmotionQuery('不困'), '', '中性否定不映射')
  assertEq(normalizeEmotionQuery('摸鱼'), '摸鱼', '未知词按自定义情绪保留')
  assertEq(normalizeEmotionQuery('HAPPY'), 'happy', '英文大小写')
  assertEq(parseQqTargetScope('qqbot:c2c:OPENID', 'agent:feiyu:qqbot:direct:OPENID'), 'c2c', 'c2c 目标')
  assertEq(parseQqTargetScope('qqbot:group:G1', 'agent:feiyu:qqbot:group:G1'), 'group', 'group 目标')
  assertEq(parseQqTargetScope('qqbot:channel:123', ''), 'channel', '频道目标单独识别')
  assertEq(parseQqTargetScope('user:c2c:OPENID', ''), 'c2c', 'user 包装前缀')
  assertEq(parseQqTargetScope('unknown-target', 'agent:feiyu:qqbot:group:G1'), 'group', '按 sessionKey 兜底判群')
  assertEq(parseQqTargetScope('unknown-target', ''), 'unknown', '判不出不猜')
  assertEq(
    parseQqTargetScope('a'.repeat(32), 'agent:feiyu:qqbot:group:G1'),
    'group',
    '裸目标 + 群 sessionKey 优先按群处理（不误判私聊绕过群门控）'
  )
  assertEq(parseQqTargetScope('a'.repeat(32), ''), 'c2c', '裸 32hex 无 sessionKey 时按私聊兼容')
  assertDeepEq(
    normalizeToolQuery({ emotion: ' 开心 ', keyword: '摸鱼', target: 'evil' }),
    { emotion: '开心', keyword: '摸鱼' },
    '参数白名单（不接受目标/路径参数）'
  )
  assertEq(normalizeToolQuery({ query: '吃饭' }).keyword, '吃饭', 'query 别名接关键词')

  const records = parseStickerRecords(
    JSON.stringify([
      { id: 'h1', name: '第一条', file: 'h1.png', format: 'png', emotion: 'happy', tags: ['摸鱼'], use: 0, enabled: true, lastUsedAt: 0, cooldownUntil: 0 },
      { id: 'h2', name: '第二条', file: 'h2.png', format: 'png', emotion: 'happy', tags: ['吃饭'], use: 0, enabled: true, lastUsedAt: 0, cooldownUntil: 0 },
      { id: 's1', name: '害羞鱼', file: 's1.png', format: 'png', emotion: 'shy', tags: [], use: 0, enabled: true, lastUsedAt: 0, cooldownUntil: 0 },
      { id: 'off', name: '停用', file: 'off.png', format: 'png', emotion: 'happy', tags: [], use: 0, enabled: false, lastUsedAt: 0, cooldownUntil: 0 },
      { id: 'cool', name: '冷却', file: 'cool.png', format: 'png', emotion: 'happy', tags: [], use: 0, enabled: true, lastUsedAt: 0, cooldownUntil: 9999999999999 }
    ])
  )
  const now = 1760000000000
  assertEq(
    summarizeEmotions(records, { now }).map(([e, n]) => `${e}:${n}`).join(','),
    'happy:2,shy:1',
    '可用情绪摘要排除停用/冷却'
  )
  assertEq(summarizeEmotions(records).map(([e, n]) => `${e}:${n}`).join(','), 'happy:3,shy:1', '不传 now 时统计全部启用项')
  const pick = (query, state = { version: 1, entries: {} }) =>
    resolveStickerSelection(records, state, query, now)
  assertEq(pick({ emotion: '害羞' }).record.id, 's1', '中文情绪匹配')
  assertEq(pick({ keyword: '摸鱼' }).record.id, 'h1', '标签关键词匹配')
  assertEq(pick({ keyword: '第二条' }).record.id, 'h2', '名称关键词匹配')
  assertEq(pick({ emotion: '开心' }).record.id, 'h1', '同情绪按 id 稳定排序')
  assertEq(pick({ emotion: '生气' }).reason, 'no-match', '没有该情绪 → no-match')
  assertEq(pick({ emotion: '开心', keyword: '吃饭' }).record.id, 'h2', '情绪+关键词同时生效')
  const notCoolingH1 = { version: 1, entries: { h1: { use: 0, lastSentAt: 0, cooldownUntil: now + 600000 } } }
  assertEq(pick({ emotion: 'happy' }, notCoolingH1).record.id, 'h2', '渠道冷却中的不选')
  const allCooling = {
    version: 1,
    entries: {
      h1: { use: 0, lastSentAt: 0, cooldownUntil: now + 600000 },
      h2: { use: 0, lastSentAt: 0, cooldownUntil: now + 600000 },
      s1: { use: 0, lastSentAt: 0, cooldownUntil: now + 600000 }
    }
  }
  assertEq(pick({}, allCooling).reason, 'all-cooling', '全部冷却 → all-cooling')
  assertEq(pick({}, allCooling).ok, false, '不可选明确失败')
  const moreUsed = { version: 1, entries: { h1: { use: 5, lastSentAt: 0, cooldownUntil: 0 } } }
  assertEq(pick({ emotion: 'happy' }, moreUsed).record.id, 'h2', '优先用得少的（宿主 use + 渠道 use 合并）')
  assertEq(pick({}, { version: 1, entries: {} }).ok, true, '不传参数也能挑到可用表情')
  assertEq(resolveStickerSelection([], {}, {}, now).reason, 'empty', '空库 → empty')
  assert(buildToolDescription(records).includes('happy(3张)'), '工具描述包含当前启用的情绪张数')
  const toolDescription = buildToolDescription(records)
  assert(toolDescription.includes('轮换'), '工具描述说明选图按使用次数轮换')
  assert(!toolDescription.includes('随机'), '工具描述不误称随机挑图')
  return '情绪/选图 ✓'
})

// ── F4 工具注册门控：仅 feiyu + qqbot 会话；配置无效不注册 ──────────────────────
await suite.check('F4', 'registerFeiyuSticker：仅 feiyu 的 qqbot 会话拿到工具，其它 agent/渠道返回 null，无效配置不注册', () => {
  const root = mkRoot('register')
  seedStickers(root, [{ id: 'h1', emotion: 'happy', bytes: pngBytes(3) }])
  const config = makeConfig(root)
  const registered = []
  const api = {
    pluginConfig: config,
    logger: { warn() {} },
    registerTool(factory, opts) {
      registered.push({ factory, opts })
    }
  }
  assertEq(registerFeiyuSticker(api), true, '合法配置注册成功')
  assertEq(registered.length, 1, '注册一个工具')
  assertEq(registered[0].opts?.name, STICKER_TOOL_NAME, '工具名正确')
  assert(registered[0].opts?.promptGuidance?.includes(STICKER_TOOL_NAME), '带 promptGuidance 教学')
  const factory = registered[0].factory
  assertEq(factory({ agentId: 'main', deliveryContext: { channel: 'qqbot', to: 'qqbot:c2c:O' } }), null, 'main agent 不给工具')
  assertEq(factory({ agentId: 'feiyu', deliveryContext: { channel: 'feishu', to: 'feishu:oc_1' } }), null, '非 qqbot 渠道不给工具')
  assertEq(factory({ agentId: 'feiyu', messageChannel: 'webchat', deliveryContext: { to: 'x' } }), null, 'App/网页聊天不给工具')
  assertEq(factory({ agentId: 'feiyu', deliveryContext: { channel: 'qqbot', to: '' } }), null, '缺目标不给工具')
  const tool = factory({
    agentId: 'feiyu',
    sessionKey: 'agent:feiyu:qqbot:direct:O',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:c2c:O' }
  })
  assert(tool && tool.name === STICKER_TOOL_NAME, 'feiyu qqbot 私聊拿到工具')
  assert(tool.description.includes('happy(1张)'), '工具描述按当前库生成情绪清单')
  assertEq(tool.parameters?.additionalProperties, false, '参数不允许额外字段')
  const groupTool = factory({
    agentId: 'feiyu',
    sessionKey: 'agent:feiyu:qqbot:group:G',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G' }
  })
  assert(groupTool && groupTool.name === STICKER_TOOL_NAME, 'feiyu qqbot 群聊也拿到工具')
  assert(isFeiyuStickerContext({ sessionKey: 'agent:feiyu:qqbot:direct:O', messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to: 'qqbot:c2c:O' } }), 'sessionKey 兜底识别 feiyu')

  const badRegistered = []
  const badApi = {
    pluginConfig: { ...config, version: 2 },
    logger: { warn() {} },
    registerTool() {
      badRegistered.push(1)
    }
  }
  assertEq(registerFeiyuSticker(badApi), false, 'version≠1 不注册')
  assertEq(badRegistered.length, 0, '无效配置零注册（fail-closed）')
  return '注册门控 ✓'
})

// ── F5 执行成功：官方 ctx.delivery.send(mediaUrl)、暂存白名单目录、冷却/use 正确 ──
await suite.check('F5', 'execute 成功：发到当前 ctx.delivery.send，仅 mediaUrl；白名单目录暂存；冷却期间不再发；use 成功后只 +1', async () => {
  const root = mkRoot('send')
  const bytes = pngBytes(7)
  seedStickers(root, [{ id: 'h1', name: '开心鱼', emotion: 'happy', bytes }])
  const config = makeConfig(root)
  let now = 1760000000000
  const logs = []
  const runner = createStickerToolRunner({ config, now: () => now, logger: (m) => logs.push(m) })
  const { ctx, sends } = makeCtx()
  const first = await runner.execute({ params: { emotion: '开心' }, ctx })
  assertEq(first.details.ok, true, '发送成功 details.ok')
  assertEq(sends.length, 1, '投递一次')
  assertEq(Object.keys(sends[0]).join(','), 'mediaUrl', '只传官方 delivery.send({ mediaUrl })，不带 text/其它参数')
  assert(sends[0].mediaUrl.includes('feiyu-stickers'), '暂存到媒体白名单目录')
  assert(sends[0].mediaUrl.endsWith('h1.png'), '暂存文件名 id.扩展名')
  assertEq(readFileSync(sends[0].mediaUrl).equals(bytes), true, '暂存文件字节与贴纸一致')
  assert(first.content[0].text.includes('已将表情包「开心鱼」发送到当前 QQ 会话'), '成功文本告知模型已发出')
  assert(first.content[0].text.includes('不要输出 MEDIA:') || first.content[0].text.includes('不要再发送图片'), '提示模型不要重复发图')
  assertEq(first.details.scope, 'c2c', 'details 标明私聊 scope')
  let state = readStateFile(config)
  assertEq(state.entries.h1.use, 1, '成功一次 use=1（不双加）')
  assertEq(state.entries.h1.cooldownUntil, now + STICKER_COOLDOWN_MS, '成功后写 10 分钟冷却')

  const second = await runner.execute({ params: { emotion: 'happy' }, ctx })
  assertEq(second.details.ok, false, '冷却期内不再发')
  assertEq(second.details.reason, 'all-cooling', '明确 all-cooling')
  assert(second.content[0].text.includes('冷却'), '告诉模型冷却中')
  assertEq(sends.length, 1, '冷却期没有第二次投递')
  assertEq(readStateFile(config).entries.h1.use, 1, '失败尝试不增加 use')

  now += STICKER_COOLDOWN_MS + 1
  const third = await runner.execute({ params: {}, ctx })
  assertEq(third.details.ok, true, '冷却过期后可再次发送')
  assertEq(sends.length, 2, '再次投递')
  assertEq(readStateFile(config).entries.h1.use, 2, '第二次成功 use=2')
  assertEq(readStateFile(config).entries.h1.lastSentAt, now, '记录最近发送时间')
  assertEq(readStateFile(config).entries.h1.cooldownUntil, now + STICKER_COOLDOWN_MS, '刷新冷却')
  return '执行成功链路 ✓'
})

// ── F6 范围与群总闸：群聊允许/关闭；频道/未知拒绝，都不调 delivery ──────────────
await suite.check('F6', 'execute 范围闸门：群聊受 replyEnabled 控制；频道/未知目标拒绝且不调 delivery', async () => {
  const root = mkRoot('scope')
  seedStickers(root, [{ id: 'h1', emotion: 'happy', bytes: pngBytes(8) }])
  const config = makeConfig(root)
  const group = makeCtx({
    sessionKey: 'agent:feiyu:qqbot:group:G1',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G1' }
  })
  const okRunner = createStickerToolRunner({ config, now: () => 1760000000000 })
  const groupResult = await okRunner.execute({ params: {}, ctx: group.ctx })
  assertEq(groupResult.details.ok, true, '群聊回复开时允许发表情包')
  assertEq(groupResult.details.scope, 'group', 'details 标明群聊')
  assertEq(group.sends.length, 1, '群聊投递一次')

  const offRunner = createStickerToolRunner({
    config: makeConfig(root, { policy: { replyEnabled: false } }),
    now: () => 1760000000000
  })
  const groupOff = makeCtx({
    sessionKey: 'agent:feiyu:qqbot:group:G2',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G2' }
  })
  const blocked = await offRunner.execute({ params: {}, ctx: groupOff.ctx })
  assertEq(blocked.details.ok, false, '群回复关闭时拒绝')
  assertEq(blocked.details.reason, 'group-replies-disabled', '明确 group-replies-disabled')
  assertEq(groupOff.sends.length, 0, '关闭时不投递')

  const channelCtx = makeCtx({
    sessionKey: 'agent:feiyu:qqbot:channel:C1',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:channel:C1' }
  })
  const channelBlocked = await okRunner.execute({ params: {}, ctx: channelCtx.ctx })
  assertEq(channelBlocked.details.ok, false, 'QQ 频道（Guild）不支持')
  assertEq(channelBlocked.details.reason, 'unsupported-target', '原因明确')
  assertEq(channelCtx.sends.length, 0, '频道不投递')

  const unknownCtx = makeCtx({
    sessionKey: 'agent:feiyu:unrelated',
    deliveryContext: { channel: 'qqbot', to: 'weird' }
  })
  const unknownBlocked = await okRunner.execute({ params: {}, ctx: unknownCtx.ctx })
  assertEq(unknownBlocked.details.reason, 'unsupported-target', '判不出的目标拒绝')
  assertEq(unknownCtx.sends.length, 0, '未知目标不投递')

  const noDelivery = makeCtx({ delivery: undefined })
  const noDeliveryResult = await okRunner.execute({ params: {}, ctx: noDelivery.ctx })
  assertEq(noDeliveryResult.details.ok, false, '缺 delivery 能力时拒绝而不是抛')
  assertEq(noDeliveryResult.details.reason, 'delivery-unavailable', '原因明确')

  const disabledRunner = createStickerToolRunner({
    config: makeConfig(root, { stickersEnabled: false }),
    now: () => 1760000000000
  })
  const { ctx: disabledCtx, sends: disabledSends } = makeCtx()
  const disabled = await disabledRunner.execute({ params: {}, ctx: disabledCtx })
  assertEq(disabled.details.ok, false, '表情包总开关关闭时拒绝')
  assertEq(disabled.details.reason, 'stickers-disabled', '原因 stickers-disabled')
  assertEq(disabledSends.length, 0, '关闭时不投递')
  return '范围/群总闸 ✓'
})

// ── F7 失败路径：投递失败/文件缺失/坏状态/坏元数据，均不抛且回滚冷却 ─────────────
await suite.check('F7', '失败回滚：delivery 失败/文件缺失回滚冷却且不加 use；坏状态/坏元数据降级不抛', async () => {
  const root = mkRoot('fail')
  seedStickers(root, [
    { id: 'h1', emotion: 'happy', bytes: pngBytes(11) },
    { id: 'missing', name: '缺文件', emotion: 'shy', file: 'missing.png' }
  ])
  const config = makeConfig(root)
  let now = 1760000000000
  const logs = []
  const runner = createStickerToolRunner({ config, now: () => now, logger: (m) => logs.push(m) })
  const failCtx = makeCtx({
    delivery: {
      send: async () => {
        throw new Error('QQ rejected')
      }
    }
  })
  const failed = await runner.execute({ params: { emotion: 'happy' }, ctx: failCtx.ctx })
  assertEq(failed.details.ok, false, '投递失败不抛')
  assertEq(failed.details.reason, 'send-failed', '原因 send-failed')
  assert(failed.content[0].text.includes('没有发出图片'), '文本如实说没发出')
  assertEq(failCtx.sends.length, 0, '失败时 send 抛错前未计入 sends')
  let state = readStateFile(config)
  assertEq(state.entries.h1.use, 0, '失败不增加 use')
  assertEq(state.entries.h1.cooldownUntil, now + STICKER_COOLDOWN_MS, '失败写 10 分钟退避冷却')
  assertEq(state.entries.h1.lastSentAt, now, '失败推进 lastSentAt（轮换排序）')
  assertEq(logs.some((l) => l.includes('投递失败')), true, '记录失败日志')

  // 退避到期后可以重试成功
  now += STICKER_COOLDOWN_MS + 1
  const retryCtx = makeCtx()
  const retried = await runner.execute({ params: { emotion: 'happy' }, ctx: retryCtx.ctx })
  assertEq(retried.details.ok, true, '退避到期后可重发')
  assertEq(retryCtx.sends.length, 1, '重试成功投递')

  // 贴纸文件缺失：stage 失败 → 回滚、不调 delivery
  const missingCtx = makeCtx()
  const missing = await runner.execute({ params: { emotion: 'shy' }, ctx: missingCtx.ctx })
  assertEq(missing.details.ok, false, '文件缺失不发送')
  assertEq(missing.details.reason, 'file-missing', '原因 file-missing')
  assertEq(missingCtx.sends.length, 0, '文件缺失不调 delivery')
  state = readStateFile(config)
  assertEq(state.entries.missing?.cooldownUntil ?? 0, now + STICKER_COOLDOWN_MS, '文件缺失写退避冷却')
  assertEq(state.entries.missing?.lastSentAt ?? 0, now, '文件缺失推进 lastSentAt')
  assertEq(state.entries.missing?.use ?? 0, 0, '文件缺失不加 use')

  // 状态文件损坏：按空状态继续（不抛）
  writeFileSync(config.statePath, '{broken json', 'utf8')
  const corruptStateCtx = makeCtx()
  const afterCorrupt = await runner.execute({ params: { emotion: 'happy' }, ctx: corruptStateCtx.ctx })
  assertEq(afterCorrupt.details.ok, true, '坏状态文件按空状态继续发')
  assertEq(corruptStateCtx.sends.length, 1, '坏状态也能投递')

  // 元数据损坏：按空库返回 empty，不抛
  writeFileSync(config.metaPath, 'not json', 'utf8')
  const badMeta = await runner.execute({ params: { emotion: 'happy' }, ctx: makeCtx().ctx })
  assertEq(badMeta.details.ok, false, '坏元数据不发送')
  assertEq(badMeta.details.reason, 'empty', '按空库 empty')
  return '失败/降级回滚 ✓'
})

// ── F8 并发选同一张：锁内占用不同贴纸；CAS 不被旧回滚误清 ───────────────────────
await suite.check('F8', '并发占用与 CAS：两张同情绪并发各占一张；旧回滚不清理新冷却', async () => {
  const root = mkRoot('concurrent')
  seedStickers(root, [
    { id: 'h1', emotion: 'happy', bytes: pngBytes(21) },
    { id: 'h2', emotion: 'happy', bytes: pngBytes(22) }
  ])
  const config = makeConfig(root)
  const runner = createStickerToolRunner({ config, now: () => 1760000000000 })
  const a = makeCtx()
  const b = makeCtx()
  const [ra, rb] = await Promise.all([
    runner.execute({ params: { emotion: 'happy' }, ctx: a.ctx }),
    runner.execute({ params: { emotion: 'happy' }, ctx: b.ctx })
  ])
  assertEq(ra.details.ok, true, '并发 A 成功')
  assertEq(rb.details.ok, true, '并发 B 成功')
  assertEq(ra.details.id === rb.details.id, false, '并发不会发同一张贴纸')
  assertEq(a.sends.length + b.sends.length, 2, '两次投递到各自 ctx')
  const stateAfter = readStateFile(config)
  assertEq(stateAfter.entries.h1.cooldownUntil > 1760000000000, true, 'h1 冷却占用写入')
  assertEq(stateAfter.entries.h2.cooldownUntil > 1760000000000, true, 'h2 冷却占用写入')

  // 旧回滚（CAS 不匹配）不得清掉已前进的新冷却：模拟一个已过期的 rollback
  const root2 = mkRoot('cas')
  seedStickers(root2, [{ id: 'c1', emotion: 'happy', bytes: pngBytes(23) }])
  const config2 = makeConfig(root2)
  let now2 = 1760000000000
  const runner2 = createStickerToolRunner({ config: config2, now: () => now2 })
  const reserved = await runner2._internal.pickAndReserve({ emotion: 'happy' })
  assertEq(reserved.ok, true, '占用成功')
  // 模拟新冷却已写入（成功提交）后，一个过时的回滚请求携带旧令牌到达
  await runner2._internal.commitSent('c1', reserved.reservationId)
  const before = readStateFile(config2).entries.c1.cooldownUntil
  const beforeLastSent = readStateFile(config2).entries.c1.lastSentAt
  now2 += 1000
  await runner2._internal.releaseReservation('c1', reserved.reservationId, 0)
  const after = readStateFile(config2).entries.c1.cooldownUntil
  assertEq(after, before, 'CAS 不匹配时保留新冷却')
  assertEq(readStateFile(config2).entries.c1.lastSentAt, beforeLastSent, 'CAS 不匹配时不改写 lastSentAt')
  assertEq(readStateFile(config2).entries.c1.use, 1, '使用计数不受旧回滚影响')
  return '并发/CAS ✓'
})

// ── F9 宿主配置编译：load.paths + entries["feiyu-sticker"]、总闸/开关透传 ────────
await suite.check('F9', '宿主配置同步：feiyu-sticker 进 plugins.load.paths/entries，路径与开关正确且保留既有配置', async () => {
  const root = mkRoot('host-config')
  const dataDir = join(root, 'data')
  const pluginsRoot = join(repoRoot, 'resources', 'openclaw-plugins')
  const group = {
    replyEnabled: false,
    requireMention: true,
    voiceEnabled: false,
    dailyVoiceCap: 2,
    words: { enabled: true, action: 'replace', replaceWith: '你', list: ['宝宝'] },
    memoryIsolated: true,
    historyLimit: 20,
    extraPrompt: ''
  }
  const { patch } = buildGroupOpenClawPatch(
    { dataDir, pluginsRoot, group, timezone: 'Asia/Shanghai', stickersEnabled: false },
    { loadPaths: ['/existing/plugin', stickerPluginDir(pluginsRoot)], bindings: [] }
  )
  assert(patch.plugins.load.paths.includes(stickerPluginDir(pluginsRoot)), 'sticker 插件目录进 load.paths')
  assertEq(patch.plugins.load.paths.filter((p) => p === stickerPluginDir(pluginsRoot)).length, 1, 'load.paths 去重')
  assert(patch.plugins.load.paths.includes('/existing/plugin'), '保留既有插件路径')
  const entry = patch.plugins.entries[STICKER_PLUGIN_ID]
  assertEq(entry?.enabled, true, 'feiyu-sticker 条目启用')
  assertEq(entry?.config?.version, 1, '插件配置 version=1')
  assertEq(entry?.config?.stickersDir, join(dataDir, 'character', 'stickers'), '贴纸目录指向宿主库')
  assertEq(entry?.config?.metaPath, join(dataDir, 'character', 'stickers.json'), '元数据路径')
  assertEq(entry?.config?.statePath, join(dataDir, 'character', 'sticker-channel-state.json'), '独立渠道状态路径')
  assertEq(
    entry?.config?.mediaCacheDir,
    join(dataDir, 'config', '.openclaw', 'media', 'feiyu-stickers'),
    '媒体暂存目录在 .openclaw/media 下（核心+qqbot 双白名单）'
  )
  assertEq(entry?.config?.stickersEnabled, false, '表情包关闭态透传')
  assertEq(entry?.config?.policy?.replyEnabled, false, '群回复关闭态透传')
  assert(patch.plugins.entries['feiyu-guard'], 'guard 条目仍同时写入')
  // 宿主编译出的条目配置必须能被插件真实解析（两边形状不能漂移）
  const parsedForPlugin = parseStickerToolConfig(entry.config)
  assertEq(parsedForPlugin?.version, 1, '宿主配置能被插件 parseStickerToolConfig 解析')
  assertEq(parsedForPlugin?.stickersEnabled, false, '解析后保留表情包开关')
  assertEq(parsedForPlugin?.policy?.replyEnabled, false, '解析后保留群总闸')
  assertEq(parsedForPlugin?.mediaCacheDir, entry.config.mediaCacheDir, '解析后路径一致')

  const defaultConfig = buildStickerPluginConfig({ dataDir, pluginsRoot, group })
  assertEq(defaultConfig.stickersEnabled, true, '缺省 stickersEnabled=true')

  // applyCharacterGroupPolicy 真读写临时 openclaw.json：迁移并保留既有字段/路径
  const cfgDir = join(dataDir, 'config', '.openclaw')
  mkdirSync(cfgDir, { recursive: true })
  const cfgPath = join(cfgDir, 'openclaw.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: { entries: { feiyu: { workspace: 'w' } } },
      bindings: [{ type: 'route', agentId: 'feiyu', match: { channel: 'qqbot' } }],
      channels: { qqbot: { enabled: true, appId: 'app-1', clientSecret: 's'.repeat(32) } },
      plugins: { load: { paths: ['existing/path'] }, entries: { 'feiyu-guard': { enabled: true, config: { version: 1 } } } }
    }),
    'utf8'
  )
  const res = await applyCharacterGroupPolicy({ dataDir, pluginsRoot, group, timezone: 'Asia/Shanghai' })
  assertEq(res.ok, true, 'applyCharacterGroupPolicy 成功')
  const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert(after.plugins.load.paths.includes(stickerPluginDir(pluginsRoot)), '落盘后有 sticker load path')
  assert(after.plugins.load.paths.includes('existing/path'), '既有路径保留')
  assertEq(after.plugins.entries['feiyu-sticker']?.enabled, true, '落盘后条目启用')
  assertEq(after.plugins.entries['feiyu-sticker']?.config?.version, 1, '落盘后配置 version=1')
  assertEq(after.plugins.entries['feiyu-sticker']?.config?.stickersEnabled, true, '未传 stickersEnabled 时默认开')
  assertEq(after.plugins.entries['feiyu-sticker']?.config?.policy?.replyEnabled, false, '群总闸=false 落盘')
  assertEq(after.channels.qqbot?.appId, 'app-1', '既有渠道凭证字段保留')
  return '宿主配置同步 ✓'
})

// ── F10 接线锁：host 注入开关、删除全部清理、插件文件与 guard 不混 ───────────────
await suite.check('F10', '接线锁：characterHost 传 stickersEnabled、删除全部清理渠道状态/暂存目录、插件职责独立', () => {
  const hostSrc = readFileSync(join(repoRoot, 'electron/main/services/characterHost.ts'), 'utf8')
  assert(
    hostSrc.includes('stickersEnabled: settings.enabled !== false && settings.stickers?.enabled !== false'),
    'characterHost 将角色启用态+表情包开关编译进插件配置'
  )
  const cleanupSrc = readFileSync(join(repoRoot, 'electron/main/character/legacyGroupCleanup.ts'), 'utf8')
  assert(cleanupSrc.includes("'sticker-channel-state.json'"), '删除全部清理渠道状态文件')
  assert(cleanupSrc.includes("'media', 'feiyu-stickers'"), '删除全部清理媒体暂存目录')
  const groupCfgSrc = readFileSync(join(repoRoot, 'electron/main/services/characterGroupConfig.ts'), 'utf8')
  assert(groupCfgSrc.includes("STICKER_PLUGIN_ID = 'feiyu-sticker'"), '宿主插件 id 单一来源')
  assert(groupCfgSrc.includes('buildStickerPluginConfig(input)'), '群策略同步编译插件配置')
  assert(
    groupCfgSrc.includes('[...new Set([...(current.loadPaths ?? []), pluginDir, stickerDir])]'),
    'load.paths 同时保留 guard 与 sticker'
  )
  const guardRunner = readFileSync(join(pluginDir, 'runner.mjs'), 'utf8')
  assert(!guardRunner.includes('clientSecret'), '插件代码不接触凭据/secret')
  assert(!guardRunner.includes('access_token'), '插件代码不自行取 token')
  assert(guardRunner.includes("ctx.delivery.send({ mediaUrl: stagedPath })"), '发送只走官方 ctx.delivery.send')
  assert(guardRunner.includes('STICKER_MAX_STATE_ENTRIES'), '渠道状态有界（不会无限增长）')
  assert(!guardRunner.includes('writeFileSync(config.metaPath'), '插件绝不写宿主 stickers.json')
  return '接线锁 ✓'
})

// ── F11 失败轮换：失败过的贴纸被排到后面，不饿死其它同情绪贴纸 ─────────────────
await suite.check('F11', '失败轮换：两张同情绪时失败过的图退避/排序后移，下一次优先发另一张', async () => {
  const root = mkRoot('rotate')
  seedStickers(root, [
    { id: 'a1', name: 'A1', emotion: 'happy', bytes: pngBytes(41) },
    { id: 'b1', name: 'B1', emotion: 'happy', bytes: pngBytes(42) }
  ])
  const config = makeConfig(root)
  let now = 1760000000000
  const runner = createStickerToolRunner({ config, now: () => now })
  let failFirst = true
  const sent = []
  const ctx = {
    agentId: 'feiyu',
    sessionKey: 'agent:feiyu:qqbot:direct:O',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:c2c:O' },
    delivery: {
      send: async (payload) => {
        sent.push(payload)
        if (failFirst) {
          failFirst = false
          throw new Error('first send failed')
        }
      }
    }
  }
  const failed = await runner.execute({ params: { emotion: 'happy' }, ctx })
  assertEq(failed.details.ok, false, '第一次发送失败')
  const failedId = failed.details.id
  assert(failedId, '失败结果记录尝试的贴纸 id')
  const state = readStateFile(config)
  assertEq(state.entries[failedId].use, 0, '失败不记 use')
  assertEq(state.entries[failedId].lastSentAt, now, '失败推进 lastSentAt')
  now += STICKER_COOLDOWN_MS + 1
  const second = await runner.execute({ params: { emotion: 'happy' }, ctx })
  assertEq(second.details.ok, true, '退避到期后重试成功')
  assert(second.details.id !== failedId, '优先挑另一张（失败过的 lastSentAt 已推进，不再永远居前）')
  assertEq(sent.length, 2, '两次调用各尝试一次投递')
  return '失败轮换 ✓'
})

// ── F12 加固：stageFile 越界拒绝、state 原型键过滤、投递错误日志脱敏 ─────────────
await suite.check('F12', '加固：stageFile 拒绝越界文件、state 原型污染键过滤、投递日志脱敏 openid/路径', async () => {
  const root = mkRoot('hardening')
  seedStickers(root, [{ id: 'h1', name: '正常', emotion: 'happy', bytes: pngBytes(51) }])
  const config = makeConfig(root)
  const runner = createStickerToolRunner({ config, now: () => 1760000000000 })
  // stickersDir 之外的文件：即便绕过 parseStickerRecords 直接打 stageFile，也必须被拒绝
  // 注意 ../ 相对 stickersDir（root/data/character/stickers），必须写到它的上一级才存在
  writeFileSync(join(config.stickersDir, '..', 'outside.png'), pngBytes(52))
  let escapeError = null
  try {
    runner._internal.stageFile({ id: 'evil', file: '../outside.png', format: 'png' })
  } catch (error) {
    escapeError = error
  }
  assert(escapeError && escapeError.code === 'file-missing', 'stageFile 拒绝 stickersDir 外的文件')
  const staged = runner._internal.stageFile({ id: 'h1', file: 'h1.png', format: 'png' })
  assert(staged.includes('feiyu-stickers') && staged.endsWith('h1.png'), '合法贴纸正常暂存')
  // 目录联接/符号链接越界：字面量前缀在 stickersDir 内，但 realpath 指向外面 → 必须拒绝
  const outsideDir = join(root, 'outside-dir')
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(outsideDir, 'evil.png'), pngBytes(53))
  let linkCreated = false
  try {
    symlinkSync(outsideDir, join(config.stickersDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    linkCreated = true
  } catch {
    linkCreated = false
  }
  if (linkCreated) {
    let linkError = null
    try {
      runner._internal.stageFile({ id: 'evil2', file: 'link/evil.png', format: 'png' })
    } catch (error) {
      linkError = error
    }
    assert(linkError && linkError.code === 'file-missing', 'stageFile 经 realpath 拒绝目录联接/符号链接越界')
  }

  // state 文件里的 __proto__/constructor 键：读取后不得改原型、不得进入 entries
  writeFileSync(
    config.statePath,
    '{"version":1,"entries":{"__proto__":{"use":999},"constructor":{"use":5},"h1":{"use":1,"lastSentAt":0,"cooldownUntil":0}}}',
    'utf8'
  )
  const state = await runner._internal.readState()
  assertEq(Object.getPrototypeOf(state.entries), null, 'state entries 无原型（Object.create(null)）')
  assertEq(Object.prototype.hasOwnProperty.call(state.entries, '__proto__'), false, '过滤 __proto__ 键')
  assertEq(Object.prototype.hasOwnProperty.call(state.entries, 'constructor'), false, '过滤 constructor 键')
  assertEq(state.entries.h1.use, 1, '合法状态保留')
  assertEq(({}).use, undefined, '全局 Object 原型未被污染')

  // 投递错误含 openid/本地路径：日志只留占位符，不泄原文
  const openid32 = 'A'.repeat(32)
  const logs = []
  const logRunner = createStickerToolRunner({
    config: makeConfig(root),
    now: () => 1760000060001,
    logger: (message) => logs.push(message)
  })
  const failCtx = makeCtx({
    delivery: {
      send: async () => {
        throw new Error(`boom openid=${openid32} file=C:\\Users\\secret\\x.png`)
      }
    }
  })
  const failed = await logRunner.execute({ params: { emotion: 'happy' }, ctx: failCtx.ctx })
  assertEq(failed.details.ok, false, '投递失败返回失败')
  const allLogs = logs.join('\n')
  assert(!allLogs.includes(openid32), '日志不含 openid 原文')
  assert(!allLogs.includes('Users\\secret') && !allLogs.includes('x.png'), '日志不含本地完整路径')
  assert(allLogs.includes('<id>') && allLogs.includes('<path>'), '日志使用占位符脱敏')
  return '加固 ✓'
})

const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(repoRoot, 'test', 'accept-result-feiyu-sticker.json'), result)
for (const root of roots) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* cleanup best effort */
  }
}
process.exit(ok ? 0 : 1)
