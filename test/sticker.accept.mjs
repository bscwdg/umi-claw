// test/sticker.accept.mjs —— 4.4 表情包库 + QQ 图片发送 + 单文件备份/导入 验收
//
// 纯 Node（零 npm 依赖，esbuild 只作为 CLI 被调用），打真源码：
//   electron/main/character/{stickerStore,stickerSender,backupBundle}.ts
//   electron/main/character/builtinStickers.ts（随包许可表情的首次播种）
// 覆盖：魔数校验 / sha256 去重 / 导入列表 / 删除归档 / json 落盘 /
//       QQ 上传 file_type=1 与 msg_type=7 payload（mock fetch，不真发）/
//       zip 导出导入 roundtrip（kv/settings/stickers 元数据）/ zip-slip / 缺 manifest / 失败回滚/
//       内置许可表情索引、首次播种、去重/标记、许可与资源哈希校验（S18-S23）。
//
// 为什么自己写 zip：验收脚本零 npm 依赖，不能 import adm-zip；这里用「存储模式」手写
// 最小 zip（local header + central directory + EOCD + CRC32），正好验证备份导入能读标准 zip。

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  repoRoot,
  tmpDir,
  writeJson
} from './_lib.mjs'

const storeMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/stickerStore.ts', 'sticker-store.mjs'))
)
const senderMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/stickerSender.ts', 'sticker-sender.mjs'))
)
const backupMod = await import(
  pathToFileURL(
    // adm-zip 里有「运行时 require 内置模块」的写法（和 mammoth 同类），打进 ESM 会变成
    // "Dynamic require of fs is not supported"；标成 external 由 Node 按 CJS 加载。
    bundleEntry('electron/main/character/backupBundle.ts', 'sticker-backup.mjs', {
      externals: ['adm-zip']
    })
  )
)
const builtinMod = await import(
  pathToFileURL(
    bundleEntry('electron/main/character/builtinStickers.ts', 'builtin-stickers.mjs')
  )
)
const characterTypesMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/types.ts', 'sticker-character-types.mjs'))
)
const characterStoreMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/store.ts', 'sticker-character-store.mjs'))
)

const {
  createStickerStore,
  detectImageFormat,
  sanitizeStickerFileName,
  sanitizeStickerRecord,
  sha256Bytes,
  stickerPaths,
  STICKER_MAX_BYTES,
  STICKER_MAX_COUNT,
  STICKER_COOLDOWN_MS,
  STICKER_EMOTIONS,
  createReplyDeduper,
  mapMoodToEmotion,
  selectStickerForEmotion
} = storeMod
const { sendSticker, isPassiveReply, normalizeMsgSeq, QQ_STICKER_MSG_TYPE, QQ_STICKER_FILE_TYPE } =
  senderMod
const {
  createBackupBundle,
  pickKvForBackup,
  isSafeArchiveEntryName,
  backupStamp,
  BACKUP_KIND,
  BACKUP_VERSION
} = backupMod
const { readBuiltinStickerManifest, seedBuiltinStickers } = builtinMod
const { FISH_KEYS } = characterTypesMod
const { CharacterStore } = characterStoreMod

const suite = new Recorder('sticker')
const roots = []

/** 独立的临时数据根（每轮自建、结束时统一清理，避免互相污染） */
function mkRoot(name) {
  const root = join(tmpDir, `sticker-${name}-${process.pid}-${Date.now()}`)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  roots.push(root)
  return root
}

/** 最小 PNG（魔数 + 内容由 seed 决定；够魔数校验用，不做真实解码） */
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
function jpgBytes(seed = 1) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`jpeg-${seed}`, 'utf8'),
    Buffer.alloc(16, seed % 256)
  ])
}
function gifBytes(seed = 1) {
  return Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16, seed % 256)])
}
function webpBytes(seed = 1) {
  const body = Buffer.alloc(16, seed % 256)
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'ascii'), body])
}

function writeTempFile(root, name, bytes) {
  mkdirSync(root, { recursive: true })
  const abs = join(root, name)
  writeFileSync(abs, bytes)
  return abs
}

/** 假 KV：模拟 CharacterKvStore 的批量读写（备份/回滚都走它） */
function makeKv(initial) {
  const map = new Map(Object.entries(initial ?? {}))
  return {
    bridge: {
      readAll: async () => Object.fromEntries(map.entries()),
      writeMany: async (entries) => {
        for (const [key, value] of Object.entries(entries ?? {})) {
          if (value === null) map.delete(key)
          else map.set(key, value)
        }
      }
    },
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, value),
    del: (key) => map.delete(key),
    snapshot: () => Object.fromEntries(map.entries())
  }
}

// ── 手写存储模式 zip（仅供「恶意/缺失 manifest」用例；正常导出走 adm-zip） ──────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data ?? '')
    const crc = crc32(dataBuf)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    const localOffset = offset
    locals.push(local, nameBuf, dataBuf)
    offset += local.length + nameBuf.length + dataBuf.length
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(localOffset, 42)
    centrals.push(central, nameBuf)
  }
  const localBuf = Buffer.concat(locals)
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(localBuf.length, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([localBuf, centralBuf, end])
}

function manifestJson(overrides = {}) {
  return JSON.stringify({
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    createdAt: new Date(1760000000000).toISOString(),
    createdAtMs: 1760000000000,
    platform: 'win32',
    arch: 'x64',
    ...overrides
  })
}

// ── S1 魔数 / 文件名安全 ─────────────────────────────────────────────────────
await suite.check('S1', '魔数识别只认 PNG/JPEG/GIF/WebP；文件名白名单拒绝路径穿越', async () => {
  assertEq(detectImageFormat(pngBytes(1)), 'png', 'PNG')
  assertEq(detectImageFormat(jpgBytes(1)), 'jpg', 'JPEG')
  assertEq(detectImageFormat(gifBytes(1)), 'gif', 'GIF')
  assertEq(detectImageFormat(webpBytes(1)), 'webp', 'WebP')
  assertEq(detectImageFormat(Buffer.from('hello world!!!')), null, '文本不是图片')
  assertEq(detectImageFormat(pngBytes(1).subarray(0, 6)), null, '过短拒绝')
  assertEq(sanitizeStickerFileName('abc123.png'), 'abc123.png', '合法文件名')
  assertEq(sanitizeStickerFileName('abc123.jpeg'), null, '只认 png/jpg/gif/webp 后缀')
  for (const bad of ['../evil.png', 'a/b.png', 'C:\\evil.png', '/etc/passwd.png', 'x.exe', 'ok.png.txt']) {
    assertEq(sanitizeStickerFileName(bad), null, `拒绝 ${bad}`)
  }
  assertEq(
    sanitizeStickerRecord({ id: 'abc', file: '../evil.png', format: 'png', size: 1, hash: 'f'.repeat(64) }),
    null,
    '记录里的路径穿越被丢弃'
  )
  return '魔数/文件名正确'
})

// ── S2 导入：成功/去重/非图片/超大逐条 reason ────────────────────────────────
await suite.check('S2', '导入逐条校验：成功 + sha256 去重 + 非图片 + 超大，失败带 reason', async () => {
  const root = mkRoot('import')
  const dataDir = join(root, 'data')
  const srcDir = join(root, 'src')
  const png = writeTempFile(srcDir, '开心.png', pngBytes(1))
  const dup = writeTempFile(srcDir, '开心副本.png', pngBytes(1))
  const txt = writeTempFile(srcDir, 'note.txt', Buffer.from('not an image', 'utf8'))
  const big = Buffer.concat([pngBytes(2), Buffer.alloc(STICKER_MAX_BYTES)])
  const huge = writeTempFile(srcDir, 'huge.png', big)

  const store = createStickerStore({ dataDir, now: () => 1760000000000 })
  const result = await store.import({ paths: [png, dup, txt, huge] })
  assertEq(result.imported.length, 1, '只导入 1 张')
  assertEq(result.failed.length, 3, '3 条失败')
  const reasons = result.failed.map((item) => item.reason).join('\n')
  assert(/重复/.test(reasons), '重复项有 reason')
  assert(/不是支持的图片/.test(reasons), '非图片有 reason')
  assert(/10MB/.test(reasons), '超大文件有 reason')
  const list = await store.list()
  assertEq(list.length, 1, '列表 1 张')
  assertEq(list[0].name, '开心', '名称来自文件名（去扩展名）')
  assertEq(list[0].format, 'png', '格式来自魔数')
  assertEq(list[0].enabled, true, '默认启用')
  assertEq(list[0].emotion, '', '情绪默认空')
  assertEq(list[0].tags.length, 0, '标签默认空')
  assertEq(list[0].size, pngBytes(1).length, 'size 记录实际字节数')
  assertEq(list[0].file, `${list[0].id}.png`, '文件名 = id.格式（宿主生成）')
  const metaPath = join(dataDir, 'character', 'stickers.json')
  assert(existsSync(metaPath), '元数据 json 落盘')
  const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8'))
  assertEq(rawMeta.length, 1, 'json 与列表一致')
  // 同一张图重新 import 一次：去重（不重复写文件）
  const again = await store.import({ paths: [png] })
  assertEq(again.imported.length, 0, '重复导入不新增')
  assertEq(again.failed.length, 1, '重复导入返回失败 reason')
  return '导入/去重/逐条失败正确'
})

// ── S3 base64 导入 + 200 张上限 ──────────────────────────────────────────────
await suite.check('S3', 'base64 导入可用；超过 200 张上限逐条拒绝', async () => {
  const root = mkRoot('cap')
  const dataDir = join(root, 'data')
  const store = createStickerStore({ dataDir, now: () => 1760000000000 })
  const files = []
  for (let i = 0; i < STICKER_MAX_COUNT + 1; i += 1) {
    files.push({
      name: `表情-${i}.gif`,
      dataBase64: `data:image/gif;base64,${gifBytes(i + 1).toString('base64')}`
    })
  }
  const result = await store.import({ files })
  assertEq(result.imported.length, STICKER_MAX_COUNT, `最多 ${STICKER_MAX_COUNT} 张`)
  assertEq(result.failed.length, 1, '多出的 1 张失败')
  assert(/上限/.test(result.failed[0].reason), '失败 reason 说明上限')
  const list = await store.list()
  assertEq(list.length, STICKER_MAX_COUNT, '列表与上限一致')
  // 再导入任何一张都失败
  const oneMore = await store.import({ files: [{ name: 'x.gif', dataBase64: gifBytes(999).toString('base64') }] })
  assertEq(oneMore.imported.length, 0, '已在 200 张时不再导入')
  return 'base64/上限正确'
})

// ── S4 update 消毒 + 新实例读回 ──────────────────────────────────────────────
await suite.check('S4', 'update 只改白名单字段并消毒；换实例从磁盘读回', async () => {
  const root = mkRoot('update')
  const dataDir = join(root, 'data')
  const src = writeTempFile(join(root, 'src'), 'a.png', pngBytes(3))
  const store = createStickerStore({ dataDir, now: () => 1760000000000 })
  const imported = await store.import({ paths: [src] })
  const id = imported.imported[0].id
  const updated = await store.update(id, {
    name: '  笑死{哈哈}  ',
    emotion: ' HAPPY ',
    tags: [' 猫猫 ', '猫猫', '', 'meme', '#tag'],
    enabled: false
  })
  assertEq(updated.name, '笑死 哈哈', '名称去花括号/压空白')
  assertEq(updated.emotion, 'happy', '情绪小写化')
  assertEq(updated.tags.join(','), '猫猫,meme,tag', '标签去重/去空/去井号')
  assertEq(updated.enabled, false, 'enabled 生效')
  assertEq(updated.hash.length, 64, 'hash 不被 patch 改坏')
  // 新实例（模拟重启）从磁盘读：数据一致
  const store2 = createStickerStore({ dataDir })
  const reloaded = await store2.get(id)
  assertEq(reloaded.name, '笑死 哈哈', '换实例读回名称')
  assertEq(reloaded.enabled, false, '换实例读回 enabled')
  assertEq(reloaded.emotion, 'happy', '换实例读回情绪')
  return 'update/持久化正确'
})

// ── S5 删除 = 归档（不硬删）+ 情绪挑选 ──────────────────────────────────────
await suite.check('S5', '删除归档到 stickers-archive；pickByEmotion 跳过未启用/冷却', async () => {
  const root = mkRoot('delete')
  const dataDir = join(root, 'data')
  const srcDir = join(root, 'src')
  const store = createStickerStore({ dataDir, now: () => 1760000000000 })
  const imported = await store.import({
    paths: [writeTempFile(srcDir, 'a.png', pngBytes(11)), writeTempFile(srcDir, 'b.png', pngBytes(12))]
  })
  assertEq(imported.imported.length, 2, '两张导入成功')
  const [first, second] = imported.imported
  await store.update(first.id, { emotion: 'happy' })
  await store.update(second.id, { emotion: 'happy' })
  // 第一张用得多 → 第二张优先；再禁用第二张 → 只能选第一张
  await store.markUsed(first.id, 1760000000001)
  let picked = await store.pickByEmotion('HAPPY')
  assertEq(picked.id, second.id, '优先用得少的那张')
  await store.update(second.id, { enabled: false })
  picked = await store.pickByEmotion('happy')
  assertEq(picked, null, '第一张仍在 10 分钟冷却内 → 挑不到（不是继续发同一张）')
  const storeLater = createStickerStore({ dataDir, now: () => 1760000000001 + STICKER_COOLDOWN_MS })
  picked = await storeLater.pickByEmotion('happy')
  assertEq(picked.id, first.id, '冷却到期后可再挑到（未启用的仍不参与）')

  const removed = await store.remove(second.id)
  assert(existsSync(removed.archivedTo), '归档目录已创建')
  const archivedFiles = readFileSync(join(removed.archivedTo, 'stickers.json'), 'utf8')
  assert(archivedFiles.includes(second.id), '归档目录保留元数据（可找回）')
  assert(existsSync(join(removed.archivedTo, second.file)), '归档目录保留原图')
  assert(!existsSync(join(dataDir, 'character', 'stickers', second.file)), '原目录已移除图')
  const remaining = await store.list()
  assertEq(remaining.length, 1, '列表只剩 1 张')
  assertEq(remaining[0].id, first.id, '剩下的是第一张')
  return '归档删除/情绪挑选正确'
})

// ── S6 QQ 主动发送：JSON file_data(file_type=1) 上传 → 发 msg_type=7 ────────────
await suite.check('S6', 'QQ 主动发图：JSON file_data 上传 file_type=1，发送 msg_type=7 + media.file_info', async () => {
  const root = mkRoot('send')
  const srcBytes = pngBytes(21)
  const file = writeTempFile(join(root, 'src'), 's.png', srcBytes)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('getAppAccessToken')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok-sticker' }) }
    }
    if (String(url).endsWith('/files')) {
      return { ok: true, status: 200, json: async () => ({ file_info: 'fi_sticker_1' }) }
    }
    return { ok: true, status: 200, json: async () => ({ id: 'msg_sticker_1' }) }
  }
  const result = await sendSticker({
    creds: { appId: 'sticker-app-active', clientSecret: 's'.repeat(32), openid: 'openid-1' },
    filePath: file,
    format: 'png',
    fetchImpl
  })
  assertEq(result.ok, true, '发送成功')
  assertEq(result.messageId, 'msg_sticker_1', '返回 message id')
  const uploadCall = calls.find((call) => call.url.endsWith('/files'))
  assert(uploadCall, '有上传调用')
  assertEq(
    uploadCall.url,
    'https://api.sgroup.qq.com/v2/users/openid-1/files',
    '上传必须走 C2C /v2/users/<openid>/files'
  )
  assertEq(uploadCall.init.method, 'POST', '上传用 POST')
  assertEq(uploadCall.init.headers['Content-Type'], 'application/json', '上传必须 JSON（不是 multipart/form-data）')
  assert(
    String(uploadCall.init.headers.Authorization ?? '').startsWith('QQBot '),
    '上传带 QQBot 鉴权头'
  )
  assert(typeof uploadCall.init.body === 'string', '上传 body 是 JSON 字符串')
  const uploadPayload = JSON.parse(uploadCall.init.body)
  assertEq(uploadPayload.file_type, 1, 'file_type=1（图片，字面量锁协议）')
  assertEq(uploadPayload.srv_send_msg, false, 'srv_send_msg=false：只上传不自动发')
  assert(typeof uploadPayload.file_data === 'string' && uploadPayload.file_data.length > 0, 'file_data 为非空 base64')
  assertEq(uploadPayload.file_data, srcBytes.toString('base64'), 'file_data 精确等于原图 base64（无多余字符）')
  assert(!('url' in uploadPayload), '本地图片上传不带 url 字段')
  const sendCall = calls.find((call) => call.url.endsWith('/messages'))
  assertEq(
    sendCall.url,
    'https://api.sgroup.qq.com/v2/users/openid-1/messages',
    '发送必须走同一 C2C openid 的 /messages'
  )
  const payload = JSON.parse(sendCall.init.body)
  assertEq(payload.msg_type, 7, 'msg_type=7（字面量锁协议）')
  assertEq(QQ_STICKER_FILE_TYPE, 1, 'QQ_STICKER_FILE_TYPE 常量=1')
  assertEq(QQ_STICKER_MSG_TYPE, 7, 'QQ_STICKER_MSG_TYPE 常量=7')
  assertEq(payload.media.file_info, 'fi_sticker_1', '带 file_info')
  assertEq('msg_id' in payload, false, '主动消息不带 msg_id')
  assertEq('msg_seq' in payload, false, '主动消息不带 msg_seq')
  assert(String(sendCall.init.headers.Authorization).startsWith('QQBot '), '鉴权头')
  return '主动发图链路正确'
})

// ── S7 QQ 被动回复：msg_id/event_id + msg_seq ────────────────────────────────
await suite.check('S7', 'QQ 被动回复：msgId/eventId + msg_seq，payload 正确', async () => {
  const root = mkRoot('passive')
  const file = writeTempFile(join(root, 'src'), 'j.jpg', jpgBytes(31))
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('getAppAccessToken')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok-passive' }) }
    }
    if (String(url).endsWith('/files')) {
      return { ok: true, status: 200, json: async () => ({ file_info: 'fi_passive' }) }
    }
    return { ok: true, status: 200, json: async () => ({ id: 'msg_passive' }) }
  }
  assertEq(isPassiveReply({}), false, '无 id = 主动')
  assertEq(isPassiveReply({ msgId: 'm1' }), true, 'msgId = 被动')
  assertEq(isPassiveReply({ eventId: 'e1' }), true, 'eventId = 被动')
  assertEq(normalizeMsgSeq(0), 1, '非法 seq 回落 1')
  assertEq(normalizeMsgSeq(3), 3, '合法 seq 保留')

  const byMsg = await sendSticker({
    creds: { appId: 'sticker-app-passive', clientSecret: 's'.repeat(32), openid: 'openid-2' },
    filePath: file,
    format: 'jpg',
    msgId: 'msg_001',
    msgSeq: 3,
    fetchImpl
  })
  assertEq(byMsg.ok, true, 'msg_id 被动回复成功')
  let payload = JSON.parse(calls.find((call) => call.url.endsWith('/messages')).init.body)
  assertEq(payload.msg_id, 'msg_001', '带 msg_id')
  assertEq(payload.msg_seq, 3, '带 msg_seq')
  assertEq(payload.msg_type, 7, 'msg_type=7')

  calls.length = 0
  const byEvent = await sendSticker({
    creds: { appId: 'sticker-app-passive', clientSecret: 's'.repeat(32), openid: 'openid-2' },
    filePath: file,
    format: 'jpg',
    eventId: 'event_001',
    fetchImpl
  })
  assertEq(byEvent.ok, true, 'event_id 被动回复成功')
  payload = JSON.parse(calls.find((call) => call.url.endsWith('/messages')).init.body)
  assertEq(payload.event_id, 'event_001', '带 event_id')
  assertEq(payload.msg_seq, 1, '缺省 seq=1')
  return '被动回复 payload 正确'
})

// ── S8 发送失败：明确 reason，不抛异常 ──────────────────────────────────────
await suite.check('S8', '发送失败返回明确 reason（无凭据/文件丢失/格式不符/HTTP 失败）', async () => {
  const root = mkRoot('send-fail')
  const file = writeTempFile(join(root, 'src'), 's.png', pngBytes(41))
  const noCreds = await sendSticker({ creds: null, filePath: file })
  assertEq(noCreds.ok, false, '无凭据失败')
  assertEq(noCreds.reason, 'no-creds', 'reason=no-creds')

  const missing = await sendSticker({
    creds: { appId: 'a', clientSecret: 'b', openid: 'c' },
    filePath: join(root, 'nope.png')
  })
  assertEq(missing.reason, 'file-missing', 'reason=file-missing')

  const mismatch = await sendSticker({
    creds: { appId: 'a', clientSecret: 'b', openid: 'c' },
    filePath: file,
    format: 'gif'
  })
  assertEq(mismatch.reason, 'format-mismatch', '记录格式与魔数不符 → 拒绝')

  const httpFail = await sendSticker({
    creds: { appId: 'sticker-app-fail', clientSecret: 'c'.repeat(32), openid: 'openid-3' },
    filePath: file,
    format: 'png',
    fetchImpl: async (url) => {
      if (String(url).includes('getAppAccessToken')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) }
      }
      return { ok: false, status: 400, json: async () => ({ message: 'bad request' }) }
    }
  })
  assertEq(httpFail.ok, false, 'HTTP 失败不抛异常')
  assertEq(httpFail.reason, 'upload-failed', '上传失败 reason')
  assert(/400/.test(httpFail.detail ?? ''), 'detail 带 HTTP 状态')
  return '失败 reason 正确'
})

// ── S9 zip 导出：白名单 kv / 人格 / 日记 / 表情包 ────────────────────────────
await suite.check('S9', 'zip 导出：manifest + kv 白名单 + persona + memory + stickers', async () => {
  const root = mkRoot('export')
  const dataDir = join(root, 'data')
  const workspaceDir = join(dataDir, 'config', '.openclaw', 'workspace-feiyu')
  mkdirSync(join(workspaceDir, 'memory'), { recursive: true })
  writeFileSync(join(workspaceDir, 'SOUL.md'), '# 灵魂\n用户手写内容\n', 'utf8')
  writeFileSync(join(workspaceDir, 'AGENTS.md'), '# AGENTS\n用户内容\n', 'utf8')
  writeFileSync(join(workspaceDir, 'memory', '2026-01-02.md'), '今天的日记\n', 'utf8')
  writeFileSync(join(workspaceDir, 'memory', 'not-a-date.md'), '非日记文件\n', 'utf8')

  const kv = makeKv({
    'fish:v2:settings': JSON.stringify({ enabled: true, relationship: { address: '宝宝' } }),
    'fish:v2:state': JSON.stringify({ stage: 2, familiarity: 40 }),
    'fish:v2:day:2026-01-02': JSON.stringify({ pat: 1 }),
    'fish:v2:meta': JSON.stringify({ version: 1, days: ['2026-01-02'], lifeDays: [] }),
    'fish:v2:chatgen': JSON.stringify({ gen: 3 }),
    'fish:v2:petAppearance': JSON.stringify({ file: 'local.png' }),
    'fish:v2:apiKey': 'sk-test-must-not-be-backed-up'
  })
  const stickerStore = createStickerStore({ dataDir })
  const srcDir = join(root, 'src')
  const imported = await stickerStore.import({ paths: [writeTempFile(srcDir, '开心.png', pngBytes(51))] })
  assertEq(imported.imported.length, 1, '预置 1 张表情包')

  const zipPath = join(root, 'character-backup.zip')
  const bundle = createBackupBundle({ dataDir, workspaceDir, kv: kv.bridge, now: () => 1760000000000 })
  const result = await bundle.exportTo(zipPath)
  assert(existsSync(zipPath), 'zip 已生成')
  assertEq(result.path, zipPath, '返回路径')
  assert(result.bytes > 0, 'zip 非空')
  assertEq(result.counts.kv, 4, 'kv 只含 settings/state/meta/day（不含 chatgen/petAppearance/apiKey）')
  assertEq(result.counts.persona, 2, 'SOUL + AGENTS')
  assertEq(result.counts.memory, 1, '只打包日期命名的日记')
  assertEq(result.counts.stickers, 1, '表情包 1 张')
  // 直接读 zip 字节层面确认 manifest 存在（存储/压缩都可能，只查魔数与文件尾不可靠，交给导入用例）
  const exported = readFileSync(zipPath)
  assertEq(exported.subarray(0, 2).toString('ascii'), 'PK', '是标准 zip')
  return `导出正确（${result.bytes} 字节）`
})

// ── S10 zip 导入 roundtrip：kv/persona/memory/stickers 恢复 + 导入前备份 ──────
await suite.check('S10', 'zip roundtrip：恢复 kv/人格/日记/表情包；导入前自动备份；不含密钥', async () => {
  const root = mkRoot('roundtrip')
  const dataDir = join(root, 'data')
  const workspaceDir = join(dataDir, 'config', '.openclaw', 'workspace-feiyu')
  mkdirSync(join(workspaceDir, 'memory'), { recursive: true })
  writeFileSync(join(workspaceDir, 'SOUL.md'), '# 灵魂 v1\n', 'utf8')
  writeFileSync(join(workspaceDir, 'memory', '2026-02-03.md'), '二月三日的日记\n', 'utf8')
  const kv = makeKv({
    'fish:v2:settings': JSON.stringify({ enabled: true, relationship: { address: '宝宝' } }),
    'fish:v2:state': JSON.stringify({ stage: 3, familiarity: 66 }),
    'fish:v2:day:2026-02-03': JSON.stringify({ pat: 2 })
  })
  const stickerStore = createStickerStore({ dataDir })
  const srcDir = join(root, 'src')
  const imported = await stickerStore.import({ paths: [writeTempFile(srcDir, '开心.png', pngBytes(61))] })
  const stickerId = imported.imported[0].id
  await stickerStore.update(stickerId, { emotion: 'happy', tags: ['猫猫'] })

  const zipPath = join(root, 'backup.zip')
  const bundle = createBackupBundle({ dataDir, workspaceDir, kv: kv.bridge, now: () => 1760000000000 })
  await bundle.exportTo(zipPath)

  // r1 场景：当前机器已有内置 marker，但恢复的是不含 marker 的旧备份；
  // 恢复时必须显式清掉当前残留，否则下次启动不会补内置帧。
  kv.set('fish:v2:stickerSeed', JSON.stringify({ version: 1, ids: ['stale'] }))

  // 破坏现有数据：设置改成停用、删人格、删日记、删表情包
  kv.set('fish:v2:settings', JSON.stringify({ enabled: false }))
  kv.del('fish:v2:state')
  rmSync(join(workspaceDir, 'SOUL.md'), { force: true })
  rmSync(join(workspaceDir, 'memory', '2026-02-03.md'), { force: true })
  await stickerStore.remove(stickerId)
  assertEq((await stickerStore.list()).length, 0, '导入前表情包已清空')

  const restored = await bundle.importFrom(zipPath)
  const settings = JSON.parse(kv.get('fish:v2:settings'))
  assertEq(settings.enabled, true, 'settings 恢复')
  assertEq(settings.relationship.address, '宝宝', 'settings 嵌套字段恢复')
  assertEq(JSON.parse(kv.get('fish:v2:state')).stage, 3, 'state 恢复')
  assertEq(JSON.parse(kv.get('fish:v2:day:2026-02-03')).pat, 2, '按日 day 恢复')
  assertEq(readFileSync(join(workspaceDir, 'SOUL.md'), 'utf8'), '# 灵魂 v1\n', '人格文件恢复')
  assert(existsSync(join(workspaceDir, 'memory', '2026-02-03.md')), '日记恢复')
  const list = await stickerStore.list()
  assertEq(list.length, 1, '表情包恢复')
  assertEq(list[0].id, stickerId, '表情包 id 一致')
  assertEq(list[0].emotion, 'happy', '表情包情绪元数据恢复')
  assertEq(list[0].tags.join(','), '猫猫', '表情包标签恢复')
  assert(existsSync(join(dataDir, 'character', 'stickers', list[0].file)), '表情包文件恢复')
  assertEq(
    kv.get('fish:v2:stickerSeed') ?? null,
    null,
    '旧备份缺内置种子标记时显式置空，下次启动可补内置帧'
  )
  assertEq(restored.restartRequired, true, 'kv 恢复后需重启让 manager 内存态一致')
  assert(existsSync(restored.backupPath), '导入前自动备份 zip 存在')
  assertEq(restored.restored.kv.length, 4, '恢复 3 个 kv 键 + 显式种子标记')

  // 新备份（带 marker）恢复时不应被置空。
  kv.set('fish:v2:stickerSeed', JSON.stringify({ version: 1, ids: ['keep'] }))
  const markerZip = join(root, 'backup-with-marker.zip')
  await bundle.exportTo(markerZip)
  kv.set('fish:v2:stickerSeed', null)
  await bundle.importFrom(markerZip)
  assertEq(
    JSON.parse(kv.get('fish:v2:stickerSeed') ?? 'null')?.ids?.join(','),
    'keep',
    '带种子标记的新备份恢复后保留标记'
  )
  return 'roundtrip 正确'
})

// ── S11 zip-slip 防护 ───────────────────────────────────────────────────────
await suite.check('S11', 'zip-slip：越界条目整包拒绝，不写任何外部文件', async () => {
  const root = mkRoot('slip')
  const dataDir = join(root, 'data')
  const workspaceDir = join(dataDir, 'config', '.openclaw', 'workspace-feiyu')
  mkdirSync(workspaceDir, { recursive: true })
  const kv = makeKv({})
  const bundle = createBackupBundle({ dataDir, workspaceDir, kv: kv.bridge, now: () => 1760000000000 })
  for (const evil of ['../evil.txt', 'character/../../evil.txt', 'C:/evil.txt', '/abs-evil.txt', 'a\\\\b.txt']) {
    const zipPath = join(root, `slip-${Math.abs(crc32(Buffer.from(evil)))}.zip`)
    writeFileSync(
      zipPath,
      makeZip([
        { name: 'manifest.json', data: manifestJson() },
        { name: 'character/kv.json', data: JSON.stringify({ 'fish:v2:settings': '{}' }) },
        { name: evil, data: 'pwned' }
      ])
    )
    let error = null
    try {
      await bundle.importFrom(zipPath)
    } catch (e) {
      error = e
    }
    assert(error, `恶意条目应被拒绝：${evil}`)
    assert(/zip-slip|路径非法|越界/.test(String(error.message)), `拒绝原因可读：${evil}`)
  }
  // 任何变体都不得在 dataDir 之外落盘
  assert(!existsSync(join(root, 'evil.txt')), '根目录没有 evil.txt')
  assert(!existsSync(join(dataDir, 'evil.txt')), 'dataDir 没有 evil.txt')
  assert(!existsSync(join(root, 'data', 'config', 'evil.txt')), 'workspace 上级没有 evil.txt')
  assertEq(isSafeArchiveEntryName('../x.png'), false, '工具函数拒绝 ../')
  assertEq(isSafeArchiveEntryName('stickers/a.png'), true, '工具函数接受正常路径')
  // 另一个维度：manifest 正常但缺 manifest 也要拒绝
  const noManifest = join(root, 'no-manifest.zip')
  writeFileSync(
    noManifest,
    makeZip([{ name: 'character/kv.json', data: JSON.stringify({ 'fish:v2:settings': '{}' }) }])
  )
  let noManifestError = null
  try {
    await bundle.importFrom(noManifest)
  } catch (e) {
    noManifestError = e
  }
  assert(noManifestError, '缺 manifest 必须拒绝')
  assert(/manifest/.test(String(noManifestError.message)), '缺 manifest 的提示可读')
  // 版本不支持
  const badVersion = join(root, 'bad-version.zip')
  writeFileSync(
    badVersion,
    makeZip([
      { name: 'manifest.json', data: manifestJson({ version: BACKUP_VERSION + 1 }) },
      { name: 'character/kv.json', data: '{}' }
    ])
  )
  let versionError = null
  try {
    await bundle.importFrom(badVersion)
  } catch (e) {
    versionError = e
  }
  assert(versionError, '版本不支持必须拒绝')
  assert(/版本/.test(String(versionError.message)), '版本提示可读')
  return 'zip-slip/缺 manifest/版本校验正确'
})

// ── S12 导入失败回滚：kv/人格/日记回到导入前 ─────────────────────────────────
await suite.check('S12', '恢复中途失败 → 已恢复的 kv/人格/日记回滚，现有数据不被写坏', async () => {
  const root = mkRoot('rollback')
  const dataDir = join(root, 'data')
  const workspaceDir = join(dataDir, 'config', '.openclaw', 'workspace-feiyu')
  mkdirSync(join(workspaceDir, 'memory'), { recursive: true })
  writeFileSync(join(workspaceDir, 'SOUL.md'), '旧人格\n', 'utf8')
  const kv = makeKv({
    'fish:v2:settings': JSON.stringify({ enabled: true, relationship: { address: '旧称呼' } })
  })
  const bundle = createBackupBundle({ dataDir, workspaceDir, kv: kv.bridge, now: () => 1760000000000 })

  // 准备一个正常备份包（用临时目录导出，避免影响被测 dataDir）
  const srcRoot = join(root, 'src-data')
  const srcWorkspace = join(srcRoot, 'config', '.openclaw', 'workspace-feiyu')
  mkdirSync(join(srcWorkspace, 'memory'), { recursive: true })
  writeFileSync(join(srcWorkspace, 'SOUL.md'), '新人格\n', 'utf8')
  writeFileSync(join(srcWorkspace, 'memory', '2026-03-04.md'), '新日记\n', 'utf8')
  const srcKv = makeKv({
    'fish:v2:settings': JSON.stringify({ enabled: false, relationship: { address: '新称呼' } })
  })
  const srcBundle = createBackupBundle({
    dataDir: srcRoot,
    workspaceDir: srcWorkspace,
    kv: srcKv.bridge,
    now: () => 1760000000000
  })
  const zipPath = join(root, 'ok.zip')
  await srcBundle.exportTo(zipPath)

  // 让表情包元数据写盘必失败：把 <character>/stickers.json 做成目录
  mkdirSync(join(dataDir, 'character', 'stickers.json'), { recursive: true })

  let error = null
  try {
    await bundle.importFrom(zipPath)
  } catch (e) {
    error = e
  }
  assert(error, '导入应失败')
  assert(/回滚/.test(String(error.message)), '失败信息说明已回滚')
  assertEq(
    JSON.parse(kv.get('fish:v2:settings')).relationship.address,
    '旧称呼',
    'kv 回滚到导入前'
  )
  assertEq(readFileSync(join(workspaceDir, 'SOUL.md'), 'utf8'), '旧人格\n', '人格文件回滚')
  assert(!existsSync(join(workspaceDir, 'memory', '2026-03-04.md')), '导入新增的日记被回滚删除')
  return '失败回滚正确'
})

// ── S13 冷却：markUsed 写 10 分钟冷却，期间不再挑中同一张 ────────────────────
await suite.check('S13', '同图 10 分钟冷却：markUsed 落盘 cooldownUntil，期间 pick 跳过', async () => {
  const root = mkRoot('cooldown')
  const dataDir = join(root, 'data')
  const src = writeTempFile(join(root, 'src'), 'c.png', pngBytes(31))
  let now = 1760000000000
  const store = createStickerStore({ dataDir, now: () => now })
  const imported = await store.import({ paths: [src] })
  const record = imported.imported[0]
  await store.update(record.id, { emotion: 'happy' })
  assertEq(record.cooldownUntil, 0, '未使用时无冷却')
  await store.markUsed(record.id, now)
  const used = await store.get(record.id)
  assertEq(used.use, 1, 'use +1')
  assertEq(used.cooldownUntil, now + 600_000, '冷却 = 使用时间 + 10 分钟（字面量）')

  now += 9 * 60_000
  assertEq(await store.pickByEmotion('happy'), null, '9 分钟内挑不到（同图不重复发）')
  now += 2 * 60_000
  const picked = await store.pickByEmotion('happy')
  assertEq(picked.id, record.id, '超过 10 分钟可再次挑到')
  return '冷却 ✓'
})

// ── S14 心情映射 / 设置默认开 / 聊天自动配图接线锁 ───────────────────────────
await suite.check('S14', 'mood→emotion 映射（否定/歧义/英文）、默认开、纯选择行为、接线锁', async () => {
  assertEq(mapMoodToEmotion('被摸头了'), 'happy', '摸头 → happy')
  assertEq(mapMoodToEmotion('有点想你'), 'miss', '想 → miss')
  assertEq(mapMoodToEmotion('困得不行'), 'sleepy', '困 → sleepy')
  assertEq(mapMoodToEmotion('累死了'), 'sleepy', '累死了 → sleepy')
  assertEq(mapMoodToEmotion('害羞了'), 'shy', '害羞 → shy')
  assertEq(mapMoodToEmotion('搞怪'), 'surprised', '搞怪 → surprised')
  assertEq(mapMoodToEmotion('卖萌'), 'happy', '卖萌 → happy')
  assertEq(mapMoodToEmotion('HAPPY'), 'happy', '英文情绪词也认')
  assertEq(mapMoodToEmotion('不开心'), 'sad', '否定：不开心不得命中 happy')
  assertEq(mapMoodToEmotion('不喜欢你'), 'sad', '否定：不喜欢不得命中 happy')
  assertEq(mapMoodToEmotion('困难'), '', '「困难」不得命中 sleepy')
  assertEq(mapMoodToEmotion('哼歌'), '', '「哼歌」不得命中 angry')
  assertEq(mapMoodToEmotion('不困'), '', '中性否定：不困 → 不发')
  assertEq(mapMoodToEmotion('不讨厌'), '', '中性否定：不讨厌 → 不发')
  assertEq(mapMoodToEmotion('别生气'), '', '中性否定：别生气 → 不发')
  assertEq(mapMoodToEmotion('不难过'), '', '中性否定：不难过 → 不发')
  assertEq(mapMoodToEmotion('不害羞'), '', '中性否定：不害羞 → 不发')
  assertEq(mapMoodToEmotion('气死了'), 'angry', '气死 → angry')
  assertEq(mapMoodToEmotion('平静'), '', '无关键词 → 不发（宁可不发不乱发）')
  assertEq(mapMoodToEmotion(''), '', '空文本不映射')

  // 纯选择行为（不是“源码里有 if”）：停用/冷却/情绪不符都不选
  const base = {
    id: 'x',
    name: 'x',
    file: 'x.png',
    format: 'png',
    size: 10,
    hash: 'h',
    emotion: 'happy',
    tags: [],
    use: 0,
    enabled: true,
    createdAt: 1,
    lastUsedAt: 0,
    cooldownUntil: 0
  }
  assertEq(selectStickerForEmotion([base], 'happy', 1000)?.id, 'x', '正常可选中')
  assertEq(selectStickerForEmotion([{ ...base, enabled: false }], 'happy', 1000), null, '停用不选')
  assertEq(selectStickerForEmotion([{ ...base, cooldownUntil: 2000 }], 'happy', 1000), null, '冷却中不选')
  assertEq(selectStickerForEmotion([base], 'angry', 1000), null, '情绪不符不选')
  const usedMore = { ...base, id: 'a', use: 3, lastUsedAt: 10 }
  const usedLess = { ...base, id: 'b', use: 0, lastUsedAt: 20 }
  assertEq(selectStickerForEmotion([usedMore, usedLess], 'happy', 1000)?.id, 'b', '优先用得少的')

  const typesMod = await import(
    pathToFileURL(bundleEntry('electron/main/character/types.ts', 'sticker-types.mjs'))
  )
  assertEq(typesMod.DEFAULT_CHARACTER_SETTINGS.stickers.enabled, true, '表情包默认开')
  const merged = typesMod.mergeCharacterSettings(typesMod.DEFAULT_CHARACTER_SETTINGS, {
    stickers: { enabled: false }
  })
  assertEq(merged.stickers.enabled, false, '设置补丁可关闭')
  const bad = typesMod.mergeCharacterSettings(typesMod.DEFAULT_CHARACTER_SETTINGS, {
    stickers: { enabled: 'no' }
  })
  assertEq(bad.stickers.enabled, true, '坏类型不覆盖默认值')

  assertEq(storeMod.CHARACTER_STICKER_CHANNELS.mood, 'character:stickers:mood', 'IPC 通道已登记')
  const ipcSrc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  assert(ipcSrc.includes('CHARACTER_STICKER_CHANNELS.mood'), 'IPC 处理 mood 通道')
  const wiringSrc = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(wiringSrc.includes('if (!settings.stickers?.enabled) return null'), '聊天侧开关是精确否定条件')
  assert(wiringSrc.includes('if (!settings.stickers?.enabled) return false'), '主动侧开关是精确否定条件')
  assert(wiringSrc.includes('pickAndReserve('), '发送前原子占用冷却')
  assert(wiringSrc.includes('mood || (await manager.getState()).mood'), '空 emotion 回退后端当前 mood')
  assert(wiringSrc.includes('createReplyDeduper'), '服务端每轮回复幂等')
  const preloadSrc = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  assert(preloadSrc.includes("'character:stickers:mood'"), 'preload 暴露 mood 通道')
  assert(preloadSrc.includes('replyId'), 'preload 传本轮 runId')
  const pageSrc = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(pageSrc.includes('attachMoodSticker'), '聊天回复后自动配图')
  assert(pageSrc.includes('<img v-if="m.sticker"'), '聊天气泡模板渲染表情包')
  const settingsSrc = readFileSync(join(repoRoot, 'src/character/CharacterSettings.vue'), 'utf8')
  assert(settingsSrc.includes('v-model="draft.stickers.enabled"'), '设置页渲染开关（checkbox）')
  assert(settingsSrc.includes('<h4>表情包</h4>'), '设置页有表情包分组')
  return '心情映射/选择/设置/接线 ✓'
})

await suite.check('S15', '配图安全：危机/中止/空回复不配图、挂本轮气泡、IPC 不返路径', async () => {
  const page = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(/!event\.aborted\s*&&\s*!event\.blocked/.test(page), '危机/中止回复不配图')
  assert(page.includes("finishedText !== '……'"), '空占位回复不配图')
  assert(!page.includes('event.emotion || state.value.mood'), '不用渲染端旧 state.mood 兜底')
  assert(page.includes('event.emotion ?? \'\''), '只用本轮 event.emotion（空时后端回退）')
  assert(page.includes('bubble.sticker = picked.dataUrl'), '表情包挂本轮气泡（不 push 新气泡）')
  assert(page.includes('messages.value.includes(bubble)'), '异步回来校验气泡仍在列表')
  assert(page.includes('activeGen.value !== gen'), '异步回来校验代际未变')
  assertEq((page.match(/attachMoodSticker\(/g) ?? []).length, 2, 'attach 只有定义 + 单次调用（每轮最多 1 张）')

  const chatSrc = readFileSync(join(repoRoot, 'electron/main/character/chat.ts'), 'utf8')
  assert(chatSrc.includes('blocked: true'), '安全闸门 done 带 blocked 标记')
  assert(chatSrc.includes('parsedResult.emotion'), '最终 result 的 emotion 也要兜底')

  const ipcSrc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  const moodStart = ipcSrc.indexOf('CHARACTER_STICKER_CHANNELS.mood')
  const moodEnd = ipcSrc.indexOf('})', moodStart)
  const moodBlock = ipcSrc.slice(moodStart, moodEnd)
  assert(moodBlock.includes('buildStickerPreview(target)'), 'IPC 只用缩略预览构造响应')
  assert(!/return\s*\{[^}\n]*filePath/.test(moodBlock), 'IPC 响应不直接返回本地路径')

  const wiringSrc = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  const proactiveStart = wiringSrc.indexOf('sendProactiveSticker')
  const proactiveBlock = wiringSrc.slice(proactiveStart, proactiveStart + 1500)
  assert(proactiveBlock.includes('if (!settings.stickers?.enabled) return false'), '主动消息表情包受开关控制（精确条件）')
  assert(proactiveBlock.includes('pickAndReserve('), '主动消息发送前占冷却')
  return '配图安全/接线 ✓'
})

await suite.check('S16', '旧数据冷却回溯 + 每轮回复幂等去重（纯函数行为）', async () => {
  const root = mkRoot('dcooldown')
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'character', 'stickers'), { recursive: true })
  writeFileSync(join(dataDir, 'character', 'stickers', 'legacy1.png'), pngBytes(51))
  // 模拟 D4 之前的旧 stickers.json：只有 lastUsedAt，没有 cooldownUntil
  writeFileSync(
    join(dataDir, 'character', 'stickers.json'),
    JSON.stringify([
      {
        id: 'legacy1',
        name: '旧图',
        file: 'legacy1.png',
        format: 'png',
        size: 10,
        hash: 'a'.repeat(64),
        emotion: 'happy',
        tags: [],
        use: 1,
        enabled: true,
        createdAt: 1,
        lastUsedAt: 1_760_000_000_000
      }
    ])
  )
  const store = createStickerStore({ dataDir, now: () => 1_760_000_030_000 })
  const list = await store.list()
  assertEq(list.length, 1, '旧记录读入')
  assertEq(list[0].cooldownUntil, 1_760_000_000_000 + STICKER_COOLDOWN_MS, '旧数据按 lastUsedAt 回填冷却')
  assertEq(await store.pickByEmotion('happy'), null, '升级后仍在冷却（不会立刻重发）')

  const dedupe = createReplyDeduper(2)
  assertEq(dedupe('run-1'), true, '首次 run-1 允许')
  assertEq(dedupe('run-1'), false, '同一 run 再来拒绝')
  assertEq(dedupe('run-2'), true, '不同 run 允许')
  assertEq(dedupe('run-3'), true, '超界后新 run 允许')
  assertEq(dedupe('run-1'), true, 'FIFO 淘汰后可再次出现（有界内存）')
  return '冷却回溯/幂等 ✓'
})

await suite.check('S17', '原子 pickAndReserve：同一张图并发只被占用一次', async () => {
  const root = mkRoot('reserve')
  const dataDir = join(root, 'data')
  const srcDir = join(root, 'src')
  const now = 1_760_000_000_000
  const store = createStickerStore({ dataDir, now: () => now })
  const imported = await store.import({
    paths: [
      writeTempFile(srcDir, 'a.png', pngBytes(41)),
      writeTempFile(srcDir, 'b.png', pngBytes(42))
    ]
  })
  for (const record of imported.imported) await store.update(record.id, { emotion: 'happy' })
  const [first, second] = await Promise.all([
    store.pickAndReserve('happy'),
    store.pickAndReserve('happy')
  ])
  assert(first && second, '并发两次都能占到（两张库存）')
  assert(first.id !== second.id, '并发不会占到同一张')
  const third = await store.pickAndReserve('happy')
  assertEq(third, null, '两张都冷却后第三次无图可选')
  return '原子占用 ✓'
})

await suite.check('S18', '内置许可表情：索引/图片/许可文件自洽，只含 33 张署名许可帧', async () => {
  const characterDir = join(repoRoot, 'resources', 'character')
  const manifest = readBuiltinStickerManifest(characterDir)
  assertEq(manifest.stickers.length, 33, '内置条目固定为 33')
  assert(manifest.author === 'YunYueSama', '作者为 YunYueSama')
  assert(manifest.license === '大肥鱼项目署名许可 1.0', '许可为署名许可 1.0')
  assert(
    manifest.licenseFile === 'licenses/codex-deepseek-pet/STICKERS.md',
    '修改说明路径固定'
  )
  assert(
    existsSync(join(characterDir, manifest.licenseFile)),
    '内置表情修改说明文件在位'
  )
  const provenance = readFileSync(join(characterDir, manifest.licenseFile), 'utf8')
  assert(provenance.includes('YunYueSama') && provenance.includes('大肥鱼项目署名许可 1.0'), '修改说明声明作者/许可')
  assert(provenance.includes('dafeiyu-bot'), '修改说明保留元数据来源')
  const stickerDir = join(characterDir, 'stickers')
  const dirEntries = readdirSync(stickerDir)
  const manifestFiles = manifest.stickers.map((item) => item.file).sort()
  assertEq(dirEntries.length, 33, '随包内置表情目录只有 33 个文件')
  assertEq(
    JSON.stringify([...dirEntries].sort()),
    JSON.stringify(manifestFiles),
    '随包内置表情目录与索引精确一致（无额外文件/无其它来源示例）'
  )
  const files = dirEntries.filter((name) => name.endsWith('.webp'))
  assertEq(files.length, 33, '随包内置表情文件数为 33')
  assertEq(new Set(manifest.stickers.map((item) => item.file)).size, 33, '文件不重复')
  assert(
    existsSync(join(characterDir, 'licenses', 'dafeiyu-bot', 'LICENSE')),
    'dafeiyu-bot MIT 元数据许可随包'
  )
  for (const item of manifest.stickers) {
    assert(provenance.includes(`\`${item.id}\``), `逐帧来源表覆盖：${item.id}`)
    assert(item.id.startsWith('whale-'), `限定为鲸鱼娘来源帧：${item.id}`)
    assert(STICKER_EMOTIONS.includes(item.emotion), `情绪可被挑选：${item.id}/${item.emotion}`)
    assert(item.tags.includes('内置') && item.tags.includes('许可允许'), `内置标签在位：${item.id}`)
    const abs = join(characterDir, 'stickers', item.file)
    const bytes = readFileSync(abs)
    assert(bytes.length > 12, `表情文件非空：${item.file}`)
    assert(
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
        bytes.subarray(8, 12).toString('ascii') === 'WEBP',
      `表情为 WebP：${item.file}`
    )
    assert(sha256Bytes(bytes) === item.sha256, `sha256 一致：${item.file}`)
  }
  return '33 张许可表情索引 ✓'
})

await suite.check('S19', '内置表情播种：首次导入 33 张、二次幂等、用户删除后不复活', async () => {
  const root = mkRoot('builtin')
  const dataDir = join(root, 'data')
  const characterDir = join(repoRoot, 'resources', 'character')
  const store = createStickerStore({ dataDir })
  const kv = makeKv()
  const logger = []
  const first = await seedBuiltinStickers({
    store,
    kv,
    characterDir,
    logger: (message) => logger.push(message)
  })
  assertEq(first.pending, 33, '首次遍历 33 个内置条目')
  assertEq(first.seeded.length, 33, '首次导入 33 张')
  assertEq(first.present.length, 0, '没有已存在的重复')
  assertEq(first.failed.length, 0, '首次无失败')
  assertEq(first.total, 33, '库总数 33')
  const list = await store.list()
  const hello = list.find((record) => record.name === '在听')
  assert(hello, '标题保留上游中文名')
  assertEq(hello.emotion, 'happy', 'neutral 映射到现有可挑选情绪')
  assert(hello.tags.includes('内置') && hello.tags.includes('许可允许'), '内置/许可标签落库')
  const marker = JSON.parse(kv.snapshot()['fish:v2:stickerSeed'])
  assertEq(marker.version, 1, '标记记录索引版本')
  assertEq(marker.ids.length, 33, '标记记录 33 个内置 id')
  const second = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(second.pending, 0, '二次没有待播种条目')
  assertEq(second.seeded.length, 0, '二次不重复导入')
  assertEq(second.total, 33, '二次总数不变')
  await store.remove(hello.id)
  const third = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(third.pending, 0, '用户删除内置图后标记仍生效')
  assertEq(third.total, 32, '删除后不被启动复活')
  assert(logger.length >= 1, '首次播种有日志')
  return '首次播种/幂等/删除保持 ✓'
})

await suite.check('S20', '内置表情接线：用户库重复不复制、删除标记后仍不重复、wiring 已接入', async () => {
  const root = mkRoot('builtin-dedupe')
  const dataDir = join(root, 'data')
  const characterDir = join(repoRoot, 'resources', 'character')
  const store = createStickerStore({ dataDir })
  const kv = makeKv()
  const preimport = await store.import({
    paths: [join(characterDir, 'stickers', 'whale-hello.webp')]
  })
  assertEq(preimport.imported.length, 1, '用户先导入同图')
  const first = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(first.total, 33, '同图用户记录存在时总数仍为 33')
  assert(first.present.includes('whale-hello'), '重复图记为 present')
  const marker = JSON.parse(kv.snapshot()['fish:v2:stickerSeed'])
  assert(marker.ids.includes('whale-hello'), '用户已有同图也写入内置标记')
  await kv.set('fish:v2:stickerSeed', null)
  const afterReset = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(afterReset.total, 33, '标记被清后仍按 sha256 去重')
  assertEq(afterReset.seeded.length, 0, '标记被清后不重复写入')
  assertEq(afterReset.present.length, 33, '全部识别为已有')

  const wiringSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'wiring.ts'), 'utf8')
  assert(wiringSrc.includes('seedBuiltinStickers({'), 'wiring 启动时调用播种')
  assert(wiringSrc.includes('stickerStore'), '播种使用同一表情库实例')
  const typeSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'types.ts'), 'utf8')
  assert(typeSrc.includes('stickerSeed:'), 'KV 标记键存在')
  const storeSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'store.ts'), 'utf8')
  assert(storeSrc.includes('FISH_KEYS.stickerSeed, null'), '删除全部数据会复位种子标记')
  const backupSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'backupBundle.ts'), 'utf8')
  assert(backupSrc.includes("'fish:v2:stickerSeed'"), '备份白名单包含种子标记')
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  assert(pageSrc.includes('33 张许可允许'), '表情包页说明内置 33 张许可表情')
  assert(pageSrc.includes('删除后不会自动复活'), '表情包页说明删除内置图后的语义')
  assert(
    pageSrc.includes('删除全部数据会重置内置种子') && pageSrc.includes('库已满 200 张'),
    '表情包页说明全量删除/容量边界'
  )
  const aboutSrc = readFileSync(join(repoRoot, 'src', 'views', 'About.vue'), 'utf8')
  assert(
    aboutSrc.includes('33 张表情素材') && aboutSrc.includes('dafeiyu-bot'),
    '关于页声明内置表情与 dafeiyu-bot 元数据许可'
  )
  return '去重/接线/备份 ✓'
})

await suite.check('S21', '删除全部数据会清种子标记；备份白名单保留该标记', async () => {
  const marker = JSON.stringify({ version: 1, ids: ['whale-hello'] })
  const kv = makeKv({ [FISH_KEYS.stickerSeed]: marker })
  const characterStore = new CharacterStore({ kv })
  await characterStore.reset('all')
  assertEq(kv.get(FISH_KEYS.stickerSeed) ?? null, null, 'reset(all) 清掉内置表情种子标记')
  const picked = pickKvForBackup({
    [FISH_KEYS.stickerSeed]: marker,
    'fish:v2:apiKey': 'sk-test-must-not-be-backed-up'
  })
  assert(FISH_KEYS.stickerSeed in picked, '备份白名单包含内置表情种子标记')
  assert(!('fish:v2:apiKey' in picked), '备份不包含密钥')
  return '种子标记清理/备份 ✓'
})

await suite.check('S22', '内置表情白名单与资源校验：非白名单许可/哈希不符都不落库', async () => {
  const root = mkRoot('builtin-integrity')
  const characterDir = join(root, 'character')
  mkdirSync(join(characterDir, 'stickers'), { recursive: true })
  const fileName = 'whale-test.webp'
  const bytes = webpBytes(9)
  writeFileSync(join(characterDir, 'stickers', fileName), bytes)
  const manifest = {
    schema: 'fish-builtin-stickers/1',
    version: 1,
    author: 'YunYueSama',
    license: '大肥鱼项目署名许可 1.0',
    licenseFile: 'licenses/codex-deepseek-pet/STICKERS.md',
    sourceCommit: 'test',
    source: 'test',
    note: 'test',
    stickers: [
      {
        id: 'whale-test',
        name: '测试',
        emotion: 'happy',
        sourceEmotion: 'joy',
        file: fileName,
        sha256: sha256Bytes(bytes),
        context: '测试',
        sourceAtlas: 'assets/whale/expressions.png',
        sourceFrame: 0,
        sourceColumns: 4,
        tags: ['内置']
      }
    ]
  }
  writeFileSync(join(characterDir, 'stickers.v1.json'), JSON.stringify(manifest), 'utf8')
  let rejectedLicense = false
  writeFileSync(
    join(characterDir, 'stickers.v1.json'),
    JSON.stringify({ ...manifest, license: 'MIT' }),
    'utf8'
  )
  try {
    readBuiltinStickerManifest(characterDir)
  } catch {
    rejectedLicense = true
  }
  assert(rejectedLicense, '非白名单许可的索引被拒绝')

  writeFileSync(join(characterDir, 'stickers.v1.json'), JSON.stringify(manifest), 'utf8')
  writeFileSync(join(characterDir, 'stickers', fileName), webpBytes(10))
  const store = createStickerStore({ dataDir: join(root, 'data') })
  const kv = makeKv()
  const result = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(result.failed.length, 1, '哈希不符的资源被拒绝')
  assertEq(result.total, 0, '被拒绝资源没有进入用户库')
  const markerRaw = kv.get('fish:v2:stickerSeed')
  const marker = markerRaw ? JSON.parse(markerRaw) : { ids: [] }
  assert(!marker.ids.includes('whale-test'), '失败条目不写入种子标记')
  return '许可白名单/哈希校验 ✓'
})

await suite.check('S23', '元数据写入失败会撤销刚导入的记录，下次启动仍能重试', async () => {
  const root = mkRoot('builtin-rollback')
  const characterDir = join(root, 'character')
  mkdirSync(join(characterDir, 'stickers'), { recursive: true })
  const fileName = 'whale-test.webp'
  const bytes = webpBytes(11)
  writeFileSync(join(characterDir, 'stickers', fileName), bytes)
  const manifest = {
    schema: 'fish-builtin-stickers/1',
    version: 1,
    author: 'YunYueSama',
    license: '大肥鱼项目署名许可 1.0',
    licenseFile: 'licenses/codex-deepseek-pet/STICKERS.md',
    sourceCommit: 'test',
    source: 'test',
    note: 'test',
    stickers: [
      {
        id: 'whale-test',
        name: '测试',
        emotion: 'happy',
        sourceEmotion: 'joy',
        file: fileName,
        sha256: sha256Bytes(bytes),
        context: '测试',
        sourceAtlas: 'assets/whale/expressions.png',
        sourceFrame: 0,
        sourceColumns: 4,
        tags: ['内置']
      }
    ]
  }
  writeFileSync(join(characterDir, 'stickers.v1.json'), JSON.stringify(manifest), 'utf8')
  const dataDir = join(root, 'data')
  const store = createStickerStore({ dataDir })
  const failingStore = {
    ...store,
    update: async () => {
      throw new Error('模拟磁盘满')
    }
  }
  const kv = makeKv()
  const first = await seedBuiltinStickers({ store: failingStore, kv, characterDir })
  assertEq(first.seeded.length, 0, '元数据失败不计入成功')
  assertEq(first.failed.length, 1, '元数据失败进入 failed')
  assertEq(first.total, 0, '失败后刚导入的记录被撤销')
  assertEq((await store.list()).length, 0, '数据目录确实没有残留记录')
  const markerRaw = kv.get('fish:v2:stickerSeed')
  const marker = markerRaw ? JSON.parse(markerRaw) : { ids: [] }
  assert(!marker.ids.includes('whale-test'), '失败条目不写入种子标记')
  const second = await seedBuiltinStickers({ store, kv, characterDir })
  assertEq(second.seeded.length, 1, '下次启动可重新导入并写元数据')
  assertEq(second.total, 1, '重试后库中 1 张')
  const record = (await store.list())[0]
  assertEq(record.name, '测试', '元数据名已补齐')
  assertEq(record.emotion, 'happy', '元数据情绪已补齐')
  return '元数据失败回滚/重试 ✓'
})
const result = suite.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-sticker.json'), result)
for (const root of roots) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响结论 */
  }
}
if (!ok) process.exit(1)
