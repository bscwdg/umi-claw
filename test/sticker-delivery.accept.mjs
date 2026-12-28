// test/sticker-delivery.accept.mjs —— 表情包 QQ 发送链路行为验收（凭据发现/冷却/目标/协议）
//
// 纯 Node、零 npm 依赖，打真源码（esbuild 仅作 CLI）：
//   electron/main/character/{voiceTarget,proactiveSender,stickerStore,stickerSender}.ts
// 覆盖：App 凭据+会话 openid 发现、显式目标优先、openid 遮罩、冷却占用/回滚/计数、
//       主动外发目标单次消费、QQ JSON file_data 上传与错误 detail、接线锁。
// 不连真实 QQ：sendSticker 一律用 mock fetch。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  tmpDir,
  writeJson
} from './_lib.mjs'

const storeMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/stickerStore.ts', 'sticker-store-delivery.mjs'))
)
const senderMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/stickerSender.ts', 'sticker-sender-delivery.mjs'))
)
const voiceTargetMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/voiceTarget.ts', 'voice-target-delivery.mjs'))
)
const proactiveMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/proactiveSender.ts', 'proactive-sender-delivery.mjs'))
)

const {
  createStickerStore,
  STICKER_COOLDOWN_MS,
  CHARACTER_STICKER_CHANNELS
} = storeMod
const { sendSticker, QQ_STICKER_FILE_TYPE, QQ_STICKER_MSG_TYPE } = senderMod
const {
  resolveQqC2cCreds,
  maskQqOpenid,
  qqCredsErrorDetail,
  pickQqVoiceOpenid,
  pickProactiveStickerOpenid
} = voiceTargetMod
const { createProactiveSender, readConversationsFromDb, readConversationsFromDbStrict } = proactiveMod

const repoRoot = join(__dirname, '..')
const suite = new Recorder('sticker-delivery')
const roots = []

function mkRoot(name) {
  const root = mkdtempSync(join(tmpDir, `sticker-delivery-${name}-`))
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

function writePng(root, name, seed) {
  mkdirSync(join(root, 'src'), { recursive: true })
  const fp = join(root, 'src', name)
  writeFileSync(fp, pngBytes(seed))
  return fp
}

const APP = { appId: 'app-1', clientSecret: 's'.repeat(32) }
const CONV_DIRECT = {
  channel: 'qqbot',
  target: 'qqbot:c2c:OPENID_OWNER',
  kind: 'direct',
  updatedAt: 200
}
const CONV_GROUP = {
  channel: 'qqbot',
  target: 'qqbot:group:GROUP_1',
  kind: 'group',
  updatedAt: 999
}

// ── D1 凭据解析：显式配置优先 / 指定目标优先 / App 凭据+会话发现 / 失败原因 ────────
await suite.check('D1', 'QQ C2C 凭据解析：配置/目标/会话发现/缺凭据原因（不抛异常）', async () => {
  const configured = {
    appId: 'cfg-app',
    clientSecret: 'c'.repeat(32),
    openid: 'CONFIG_OPENID'
  }
  const fromConfig = await resolveQqC2cCreds({
    configuredCreds: configured,
    appCreds: APP,
    readConversations: async () => [CONV_DIRECT]
  })
  assertEq(fromConfig.source, 'config', '完整显式凭据优先')
  assertEq(fromConfig.creds.openid, 'CONFIG_OPENID', '用配置里的 openid')
  assertEq(fromConfig.reason, null, '无失败原因')

  // 主动补图：文字实际发给目标 A，就不能被配置里的固定 openid B 覆盖
  const targeted = await resolveQqC2cCreds({
    configuredCreds: configured,
    appCreds: APP,
    targetOpenid: 'TARGET_OPENID'
  })
  assertEq(targeted.source, 'target', '指定目标优先于配置 openid')
  assertEq(targeted.creds.openid, 'TARGET_OPENID', '发到文字实际目标')
  assertEq(targeted.creds.appId, 'cfg-app', '沿用 App 凭据')

  // 只有 App 凭据（无 openid 配置）：从最近 QQ 私聊会话发现，群聊比私聊新也不抢
  const discovered = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP,
    readConversations: async () => [CONV_GROUP, CONV_DIRECT]
  })
  assertEq(discovered.source, 'runtime', '运行期发现来源')
  assertEq(discovered.creds.openid, 'OPENID_OWNER', '只从 qqbot 私聊会话发现 openid')
  assertEq(discovered.creds.appId, APP.appId, 'AppID 来自 App 凭据')

  const onlyGroup = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP,
    readConversations: async () => [CONV_GROUP]
  })
  assertEq(onlyGroup.creds, null, '只有群会话 → 没有私聊目标')
  assertEq(onlyGroup.reason, 'missing-openid', '明确报 missing-openid')

  const noApp = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: null,
    readConversations: async () => [CONV_DIRECT]
  })
  assertEq(noApp.creds, null, '没有 App 凭据发不了')
  assertEq(noApp.reason, 'missing-app-creds', '明确报 missing-app-creds')

  const readsFail = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP,
    readConversations: async () => {
      throw new Error('sqlite lock')
    }
  })
  assertEq(readsFail.creds, null, '读会话异常不抛')
  assertEq(readsFail.reason, 'conversation-read-failed', '读会话异常单独报 conversation-read-failed')

  const noReader = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP
  })
  assertEq(noReader.reason, 'missing-openid', '没有会话读取器也不猜 openid')

  let silentReads = 0
  const silent = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP,
    targetOpenid: 'TARGET_ONLY',
    readConversations: async () => {
      silentReads += 1
      return []
    }
  })
  assertEq(silent.creds.openid, 'TARGET_ONLY', '有目标 openid 时无需读会话')
  assertEq(silentReads, 0, '有目标 openid 时不触发会话读取')

  // 主动补图目标判定（纯函数）：只有刚成功文字外发的 qqbot direct 才允许补图
  assertEq(
    pickProactiveStickerOpenid({ channel: 'qqbot', target: 'qqbot:c2c:OPENID_A', kind: 'direct', updatedAt: 1 }),
    'OPENID_A',
    'QQ 私聊目标解析出 openid'
  )
  assertEq(
    pickProactiveStickerOpenid({ channel: 'qqbot', target: 'qqbot:group:G', kind: 'group', updatedAt: 1 }),
    null,
    '群聊目标不允许主动补图'
  )
  assertEq(
    pickProactiveStickerOpenid({ channel: 'feishu', target: 'feishu:oc_F', kind: 'direct', updatedAt: 1 }),
    null,
    '非 QQ 渠道不允许补图'
  )
  assertEq(pickProactiveStickerOpenid(null), null, '无目标不允许补图')
  return '凭据解析 ✓'
})

// ── D2 openid 遮罩 / 失败文案不泄漏标识 ───────────────────────────────────────
await suite.check('D2', 'openid 遮罩不泄漏完整值；失败文案给出可执行原因', () => {
  const oid = 'A'.repeat(16) + 'B'.repeat(16) // 32 位
  const masked = maskQqOpenid(oid)
  assertEq(masked, 'AAAA…BBBB', '只露首尾 4 位')
  assert(!masked.includes(oid), '遮罩结果不含完整 openid')
  assertEq(maskQqOpenid(''), '', '空值安全')
  assertEq(maskQqOpenid('short'), 's…', '短值也遮罩（不露完整值）')
  assertEq(maskQqOpenid('ab'), '***', '极短值不露出任何字符')
  assertEq(maskQqOpenid('a'), '***', '单字符不露出')
  assert(!maskQqOpenid('abcdef').includes('abcdef'), '6 位短值不泄漏完整值')
  assert(maskQqOpenid(undefined) === '', 'undefined 安全')

  const noApp = qqCredsErrorDetail('missing-app-creds')
  assert(noApp.includes('AppID') && noApp.includes('AppSecret'), '缺 App 凭据说清要填什么')
  assert(!noApp.includes(oid), '失败文案不含 openid')
  const noOpenid = qqCredsErrorDetail('missing-openid')
  assert(noOpenid.includes('QQ 私聊'), '缺 openid 给出先私聊发一句的指引')
  assert(
    qqCredsErrorDetail('conversation-read-failed').includes('失败'),
    '读会话失败有独立原因（不误报缺 openid）'
  )
  assertEq(qqCredsErrorDetail(null), 'QQ 凭据不完整', '兜底文案')
  return '遮罩/文案 ✓'
})

// ── D3 发送器：JSON file_data 上传 + 被动参数 + 错误 detail 含 QQ code ────────────
await suite.check('D3', 'QQ 直发：JSON file_data 上传、被动 payload、错误 detail 带 code 且不泄漏密钥', async () => {
  const root = mkRoot('send')
  const srcBytes = pngBytes(23)
  const file = join(root, 'src', 'd.png')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(file, srcBytes)

  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('getAppAccessToken')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok-delivery' }) }
    }
    if (String(url).endsWith('/files')) {
      return { ok: true, status: 200, json: async () => ({ file_info: 'fi_d1' }) }
    }
    return { ok: true, status: 200, json: async () => ({ id: 'msg_d1' }) }
  }
  const result = await sendSticker({
    creds: { appId: 'app-x', clientSecret: 'x'.repeat(32), openid: 'openid-x' },
    filePath: file,
    format: 'png',
    msgId: 'inbound-1',
    msgSeq: 2,
    fetchImpl
  })
  assertEq(result.ok, true, '发送成功')
  assertEq(result.messageId, 'msg_d1', '返回 message id')
  assertEq(result.fileInfo, 'fi_d1', '返回 file_info')

  const upload = calls.find((c) => c.url.endsWith('/files'))
  assert(upload, '有上传调用')
  assertEq(
    upload.url,
    'https://api.sgroup.qq.com/v2/users/openid-x/files',
    '上传走 C2C /v2/users/<openid>/files'
  )
  assertEq(upload.init.method, 'POST', '上传 POST')
  assertEq(upload.init.headers['Content-Type'], 'application/json', '上传是 JSON')
  assert(String(upload.init.headers.Authorization).startsWith('QQBot tok-delivery'), '鉴权头')
  assert(typeof upload.init.body === 'string', 'JSON 字符串 body')
  const uploadPayload = JSON.parse(upload.init.body)
  assertEq(uploadPayload.file_type, QQ_STICKER_FILE_TYPE, 'file_type=1')
  assertEq(uploadPayload.srv_send_msg, false, '只上传不自动发')
  assert(Buffer.from(uploadPayload.file_data, 'base64').equals(srcBytes), 'file_data 解码等于原图')
  assertEq(Object.hasOwn(uploadPayload, 'file'), false, '没有 multipart file 字段')

  const send = calls.find((c) => c.url.endsWith('/messages'))
  assert(send, '有发送调用')
  assertEq(send.url, 'https://api.sgroup.qq.com/v2/users/openid-x/messages', '发送走同一 openid')
  assertEq(send.init.headers['Content-Type'], 'application/json', '发送是 JSON')
  const payload = JSON.parse(send.init.body)
  assertEq(payload.msg_type, QQ_STICKER_MSG_TYPE, 'msg_type=7')
  assertEq(payload.media.file_info, 'fi_d1', '带 file_info')
  assertEq(payload.msg_id, 'inbound-1', '被动回复带 msg_id')
  assertEq(payload.msg_seq, 2, '被动回复带 msg_seq')

  // 上传失败：detail 带 HTTP 状态 + QQ code + message，且不回显 secret/token
  const failUpload = await sendSticker({
    creds: { appId: 'app-x', clientSecret: 'secret-should-not-leak', openid: 'openid-x' },
    filePath: file,
    format: 'png',
    fetchImpl: async (url) => {
      if (String(url).includes('getAppAccessToken')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-should-not-leak' }) }
      }
      return {
        ok: false,
        status: 400,
        json: async () => ({ code: 40093010, message: 'upload url error' })
      }
    }
  })
  assertEq(failUpload.ok, false, '上传失败不抛')
  assertEq(failUpload.reason, 'upload-failed', 'reason=upload-failed')
  assert(failUpload.detail.includes('400'), 'detail 带 HTTP 400')
  assert(failUpload.detail.includes('40093010'), 'detail 带 QQ code')
  assert(failUpload.detail.includes('upload url error'), 'detail 带 QQ message')
  const uploadDetail = JSON.stringify(failUpload)
  assert(!uploadDetail.includes('secret-should-not-leak'), 'detail 不泄漏 clientSecret')
  assert(!uploadDetail.includes('tok-should-not-leak'), 'detail 不泄漏 access_token')

  // 发送失败：detail 带 code，reason=send-failed
  const failSend = await sendSticker({
    creds: { appId: 'app-x', clientSecret: 'y'.repeat(32), openid: 'openid-x' },
    filePath: file,
    format: 'png',
    fetchImpl: async (url) => {
      if (String(url).includes('getAppAccessToken')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-2' }) }
      }
      if (String(url).endsWith('/files')) {
        return { ok: true, status: 200, json: async () => ({ file_info: 'fi_2' }) }
      }
      return { ok: false, status: 403, json: async () => ({ code: 304003, message: 'proactive quota' }) }
    }
  })
  assertEq(failSend.ok, false, '发送失败不抛')
  assertEq(failSend.reason, 'send-failed', 'reason=send-failed')
  assert(failSend.detail.includes('403') && failSend.detail.includes('304003'), '发送失败 detail 带 HTTP+code')
  return '发送器协议/错误 ✓'
})

// ── D4 冷却语义：占冷却不改 use；失败退避+轮换；成功 markUsed 只 +1 ──────────────
await suite.check('D4', 'pickAndReserve 只占冷却不加 use；失败推进 lastUsedAt 并退避不可立即重发；markUsed +1 不双加', async () => {
  const root = mkRoot('reserve')
  const dataDir = join(root, 'data')
  let now = 1_760_000_000_000
  const store = createStickerStore({ dataDir, now: () => now })
  const imported = await store.import({ paths: [writePng(root, 'one.png', 61)] })
  const id = imported.imported[0].id
  await store.update(id, { emotion: 'happy' })

  const reserved = await store.pickAndReserve('happy')
  assert(reserved, '能挑到')
  assertEq(reserved.id, id, '挑到唯一一张')
  assertEq(reserved.use, 0, '占冷却时不加 use')
  assertEq(reserved.previousCooldownUntil, 0, '记录占用前冷却')
  assertEq(reserved.cooldownUntil, now + STICKER_COOLDOWN_MS, '写入 10 分钟冷却')
  const afterReserve = await store.get(id)
  assertEq(afterReserve.use, 0, '落盘后 use 仍为 0')
  assertEq(afterReserve.cooldownUntil, now + STICKER_COOLDOWN_MS, '落盘冷却')
  assertEq(await store.pickAndReserve('happy'), null, '冷却期间并发/再次挑不到')

  // 发送失败：不加 use，但推进 lastUsedAt + 10 分钟退避（不能立刻重发同一张，也不能永远只挑它）
  await store.releaseReservation(id, reserved.cooldownUntil, reserved.previousCooldownUntil)
  const afterRelease = await store.get(id)
  assertEq(afterRelease.cooldownUntil, now + STICKER_COOLDOWN_MS, '失败写入 10 分钟退避冷却')
  assertEq(afterRelease.lastUsedAt, now, '失败推进 lastUsedAt（用于轮换排序）')
  assertEq(afterRelease.use, 0, '失败不增加 use')
  assertEq(await store.pickByEmotion('happy'), null, '退避期内不立刻重发同一张')
  now += STICKER_COOLDOWN_MS + 1
  assert((await store.pickByEmotion('happy'))?.id === id, '退避过期后可再次挑选')

  // 发送成功：markUsed 只 +1
  const second = await store.pickAndReserve('happy')
  const successAt = now + 1000
  await store.markUsed(id, successAt)
  const afterUsed = await store.get(id)
  assertEq(afterUsed.use, 1, '成功一次 use 只 +1（不双加）')
  assertEq(afterUsed.cooldownUntil, successAt + STICKER_COOLDOWN_MS, '成功后的冷却从发送时间起算')
  assert(reserved.id === second.id, '同图再次占用')

  // 坏图不会饿死其它图：两张同情绪，失败一张后下一次挑的是另一张
  const root2 = mkRoot('rotate')
  const dataDir2 = join(root2, 'data')
  let now2 = 1_760_000_000_000
  const store2 = createStickerStore({ dataDir: dataDir2, now: () => now2 })
  const imported2 = await store2.import({
    paths: [writePng(root2, 'ra.png', 71), writePng(root2, 'rb.png', 72)]
  })
  for (const record of imported2.imported) await store2.update(record.id, { emotion: 'happy' })
  const failedPick = await store2.pickAndReserve('happy')
  assert(failedPick, '两张时能挑到第一张')
  await store2.releaseReservation(
    failedPick.id,
    failedPick.cooldownUntil,
    failedPick.previousCooldownUntil
  )
  now2 += STICKER_COOLDOWN_MS + 1
  const nextPick = await store2.pickAndReserve('happy')
  assert(nextPick && nextPick.id !== failedPick.id, '失败过的图（lastUsedAt 更新）排在后面，轮换到另一张')
  assertEq((await store2.get(failedPick.id)).use, 0, '失败过的那张 use 仍为 0')
  return '冷却/计数/退避轮换 ✓'
})

// ── D5 CAS 回滚边界：过期 expected 不覆盖新占用（不使用 markUsed 制造假绿场景） ──
await suite.check('D5', 'releaseReservation 按 CAS：过期 expected 不回滚新占用（新冷却更大且 lastUsedAt 未变）', async () => {
  const root = mkRoot('cas')
  const dataDir = join(root, 'data')
  let now = 1_760_000_000_000
  const store = createStickerStore({ dataDir, now: () => now })
  const imported = await store.import({ paths: [writePng(root, 'cas.png', 62)] })
  const id = imported.imported[0].id
  await store.update(id, { emotion: 'happy' })

  const first = await store.pickAndReserve('happy')
  assert(first, '第一次占用成功')
  // 第一次失败：推进 lastUsedAt + 10 分钟退避（此时 lastUsedAt > 0，sanitize 会用 lastUsedAt 回填冷却）
  await store.releaseReservation(id, first.cooldownUntil, first.previousCooldownUntil)
  const afterFail = await store.get(id)
  assertEq(afterFail.lastUsedAt, now, '失败推进 lastUsedAt')
  assertEq(afterFail.cooldownUntil, now + STICKER_COOLDOWN_MS, '失败退避 10 分钟')
  // 退避到期后第二次新占用（冷却 E2 更大，但 lastUsedAt 保持为第一次失败时间）
  now += STICKER_COOLDOWN_MS + 1
  const second = await store.pickAndReserve('happy')
  assert(second, '第二次占用成功')
  const e2 = second.cooldownUntil
  assert(e2 > first.cooldownUntil, '新占用冷却晚于旧占用（CAS 场景成立）')
  const lastUsedAfterReserve = (await store.get(id)).lastUsedAt
  // 再把时间推进 1 秒，旧的失败回滚带着过期的 expected 迟到
  now += 1000
  await store.releaseReservation(id, first.cooldownUntil, first.previousCooldownUntil)
  const stillNew = await store.get(id)
  assertEq(stillNew.cooldownUntil, e2, 'CAS 不匹配时保留新占用冷却（旧回滚无效）')
  assertEq(stillNew.lastUsedAt, lastUsedAfterReserve, '旧回滚不得改写新占用的 lastUsedAt')
  assertEq(stillNew.use, 0, 'CAS 失败不影响 use')
  return 'CAS 回滚边界 ✓'
})

// ── D6 主动外发目标单次消费：成功才记录、失败清空、超时失效、锁定会话准确 ────────
await suite.check('D6', 'proactiveSender.consumeLastDeliveredTarget：单次消费/失败清空/超时/锁定会话', async () => {
  let now = 1_760_000_000_000
  const makeRunner = (codeSeq) => {
    let i = 0
    return {
      run: async () => ({ code: codeSeq[i++] ?? 0, stdout: '', stderr: '' })
    }
  }
  const sender = createProactiveSender({
    dataDir: join(mkRoot('proactive'), 'data'),
    nodePath: 'node',
    now: () => now,
    runner: makeRunner([0, 1, 0]),
    readBoundChannels: async () => ['feishu', 'qqbot'],
    readConversations: async () => [
      { channel: 'feishu', target: 'feishu:oc_F1', kind: 'direct', updatedAt: 900, conversationId: 'conv-fs' },
      { channel: 'qqbot', target: 'qqbot:c2c:OID', kind: 'direct', updatedAt: 100, conversationId: 'conv-qq' }
    ]
  })
  assertEq(await sender.send('第一条'), true, '第一条成功')
  const first = sender.consumeLastDeliveredTarget()
  assert(first, '成功后有目标')
  assertEq(first.channel, 'feishu', '记录实际选中渠道')
  assertEq(first.target, 'feishu:oc_F1', '记录实际目标')
  assertEq(sender.consumeLastDeliveredTarget(), null, '目标只能消费一次')

  // 失败发送必须清空旧目标，不能拿到上一次成功目标
  assertEq(await sender.send('第二条'), false, '第二条失败')
  assertEq(sender.consumeLastDeliveredTarget(), null, '失败后没有可消费目标')

  // 锁定会话：目标必须是锁定会话而不是最近会话
  assertEq(await sender.send('锁定发', 'conv-qq'), true, '锁定会话发送成功')
  const locked = sender.consumeLastDeliveredTarget()
  assertEq(locked.target, 'qqbot:c2c:OID', '锁定会话目标准确')
  assertEq(locked.channel, 'qqbot', '渠道准确')

  // 生产 QQ 直发分支（wiring 注入 sendDirect）：成功才记录目标；失败清空且不落 CLI
  const directCalls = []
  let directOk = true
  const directSender = createProactiveSender({
    dataDir: join(mkRoot('proactive-direct'), 'data'),
    nodePath: 'node',
    now: () => now,
    runner: { run: async () => ({ code: 0, stdout: '', stderr: '' }) },
    readBoundChannels: async () => ['qqbot'],
    readConversations: async () => [
      { channel: 'qqbot', target: 'qqbot:c2c:OID_DIRECT', kind: 'direct', updatedAt: 1 }
    ],
    sendDirect: async (target, text) => {
      directCalls.push({ target, text })
      return directOk
    }
  })
  assertEq(await directSender.send('走 QQ 直发'), true, 'QQ 直发成功')
  const directTarget = directSender.consumeLastDeliveredTarget()
  assertEq(directTarget?.channel, 'qqbot', '直发成功记录 qqbot 渠道')
  assertEq(directTarget?.target, 'qqbot:c2c:OID_DIRECT', '直发成功记录实际目标')
  assertEq(directSender.consumeLastDeliveredTarget(), null, '直发目标单次消费')
  directOk = false
  assertEq(await directSender.send('直发失败'), false, 'QQ 直发失败')
  assertEq(directSender.consumeLastDeliveredTarget(), null, '直发失败不残留旧目标')
  assertEq(directCalls.length, 2, '两次都走 sendDirect（生产路径）')

  // 超时：超过 maxAge 后目标失效
  const timeoutSender = createProactiveSender({
    dataDir: join(mkRoot('proactive-timeout'), 'data'),
    nodePath: 'node',
    now: () => now,
    runner: makeRunner([0]),
    readBoundChannels: async () => ['qqbot'],
    readConversations: async () => [
      { channel: 'qqbot', target: 'qqbot:c2c:OID2', kind: 'direct', updatedAt: 1 }
    ]
  })
  assertEq(await timeoutSender.send('稍后'), true, '发送成功')
  now += 120_001
  assertEq(timeoutSender.consumeLastDeliveredTarget(), null, '过期目标不可用')
  return '目标单次消费 ✓'
})

// ── D7 接线锁：生产不再用裸 voice.creds 直发贴纸；新通道/提示存在 ────────────────
await suite.check('D7', '生产接线：表情包不再裸用 deps.voice.creds()、主动补图用同一目标、目标提示与 IPC 接线', () => {
  const wiring = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(
    !/\bcreds:\s*deps\.voice\?\.creds\(\) \?\? null/.test(wiring),
    'sendSticker 调用不得再裸用 deps.voice.creds()（缺 openid 必失败）'
  )
  assert(wiring.includes('resolveStickerCreds(openid)'), '主动补图按文字实际目标 openid 解析凭据')
  const proactiveBlock = wiring.slice(
    wiring.indexOf('sendProactiveSticker'),
    wiring.indexOf('generateDiary: deps.generateDiary')
  )
  assert(
    proactiveBlock.includes('const deliveredTarget = proactiveSender.consumeLastDeliveredTarget()') &&
      proactiveBlock.includes('const openid = pickProactiveStickerOpenid(deliveredTarget)'),
    '主动补图：消费文字实际外发目标后用纯函数判定 qqbot 私聊 openid'
  )
  assert(proactiveBlock.includes('creds: credsResolution.creds'), '主动补图发送使用解析出的凭据（同 openid）')
  assert(proactiveBlock.includes('resolveStickerCreds(openid)'), '主动补图按同一会话 openid 解析凭据')
  assert(proactiveBlock.includes('releaseReservation('), '主动补图失败回滚/退避占用')
  assert(
    proactiveBlock.includes('自定义 sendProactive 未提供实际目标会话'),
    '自定义 sendProactive 跳过补图时明确告警（不静默）'
  )
  assert(wiring.includes('readConversationsFromDbStrict('), '表情包凭据发现使用严格读取（区分失败与无会话）')
  assert(wiring.includes("'conversation-read-failed'"), '手动测试/目标查询透传 conversation-read-failed')
  assert(wiring.includes('targetPreview: maskQqOpenid'), '发送结果返回遮罩后的目标')
  assert(wiring.includes('sendTarget: async () =>'), 'wiring 提供 sendTarget 查询')

  const ipc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipc.includes('CHARACTER_STICKER_CHANNELS.sendTarget'), 'IPC 注册 sendTarget 通道')
  assert(ipc.includes('sendTarget?: () => Promise<unknown>'), 'IPC deps 类型包含可选 sendTarget')
  const preload = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preload.includes("'character:stickers:sendTarget'"), 'preload 暴露 sendTarget')
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(page.includes('stickerTargetHint'), '表情包页展示发送目标提示')
  assert(page.includes("'missing-openid'"), '页面能映射 missing-openid')
  assert(page.includes("'conversation-read-failed'"), '页面能映射 conversation-read-failed')
  assert(page.includes("reason: 'query-failed'"), '目标查询失败显示暂时无法读取（不停在读取中）')
  assert(page.includes('window.api.character.stickers.sendTarget()'), '页面刷新目标提示')
  assert(
    CHARACTER_STICKER_CHANNELS.sendTarget === 'character:stickers:sendTarget',
    '通道命名符合 <domain>:<entity>:<method>'
  )
  assert(
    pickQqVoiceOpenid([CONV_DIRECT]) === 'OPENID_OWNER' &&
      pickQqVoiceOpenid([CONV_GROUP]) === null,
    '既有 pickQqVoiceOpenid 语义未变'
  )
  return '接线锁 ✓'
})

// ── D8 会话读取严格/兼容接口：读失败可区分，旧接口行为不变 ─────────────────────
await suite.check('D8', '会话读取严格/兼容接口：缺 node 报失败、缺 db 走空会话（→missing-openid）；旧接口失败仍回空数组', async () => {
  const root = mkRoot('strict-reader')
  const missingNode = join(root, 'no-node.exe')
  const missingDb = join(root, 'no.sqlite')
  const strictNode = await readConversationsFromDbStrict(missingNode, missingDb, ['qqbot'], () => {}, '测试')
  assertEq(strictNode.ok, false, '缺便携 Node → ok:false')
  assertEq(strictNode.reason, 'node-missing', '原因 node-missing')
  assertEq(strictNode.conversations.length, 0, '失败返回空会话')
  const fakeNode = join(root, 'node.exe')
  writeFileSync(fakeNode, 'stub', 'utf8')
  const strictDb = await readConversationsFromDbStrict(fakeNode, missingDb, ['qqbot'], () => {}, '测试')
  assertEq(strictDb.ok, true, '缺会话库是正常「还没聊过」态（不报读取失败）')
  assertEq(strictDb.conversations.length, 0, '缺会话库返回空会话')
  assertEq(strictDb.reason, undefined, '缺会话库不带失败 reason')
  // db-missing → 上层应走 missing-openid（指引先私聊发一句），而不是 conversation-read-failed
  const mapped = await resolveQqC2cCreds({
    configuredCreds: null,
    appCreds: APP,
    readConversations: async () => {
      const result = await readConversationsFromDbStrict(fakeNode, missingDb, ['qqbot'], () => {}, '测试')
      if (!result.ok) throw new Error(result.reason ?? 'read-failed')
      return result.conversations
    }
  })
  assertEq(mapped.reason, 'missing-openid', '缺会话库映射为 missing-openid（符合新用户初始态）')
  const noChannels = await readConversationsFromDbStrict(missingNode, missingDb, [], () => {}, '测试')
  assertEq(noChannels.ok, true, '无需查询渠道时 ok:true')
  const legacy = await readConversationsFromDb(missingNode, missingDb, ['qqbot'], () => {}, '测试')
  assertEq(legacy.length, 0, '旧接口失败仍回空数组（兼容既有调用方）')
  return '严格/兼容读取 ✓'
})

const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-sticker-delivery.json'), result)
for (const root of roots) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响结果 */
  }
}
process.exit(ok ? 0 : 1)
