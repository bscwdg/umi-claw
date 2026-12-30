// test/character-appearance.accept.mjs —— D5 形象包 + 开源动作引擎（六态 + 情绪槽位）
//
// 打真源码 electron/main/character/{petAppearance,petPack}.ts 与 src/character/pet/{motion,behavior,assets,codex}.ts：
// 六态槽位、情绪上限、魔数/大小/格式校验、旧单张形象兼容（双向）、pack.json 坏数据降级、
// 路径穿越/原型键/非法槽位拒绝、删槽位原子性、懒加载预览、动作/行为采样与 IPC/preload/UI 接线锁；
// A19-A24 覆盖 Codex V1/V2 宠物包校验/存储/当前包/帧表/优先级/失败回退与删除全部行为清理；
// A25-A38 覆盖窗口拖拽/落下回弹/自动散步纯物理、控制器移动/夹取、指针事件链、
// 60–110s 定时、初始非贴地/设置改尺寸/工作区变化贴地、快速跨屏松手与动作优先级、
// 桌宠 preload 首帧注入透明根样式、页面/侧栏互动事件触发桌宠动作且桌宠来源去重、
// 大肥鱼页/侧栏显示收起与快捷互动接线、设置草稿对可见性的同步、桌宠快捷按钮悬停显示。
//
// 用法：node test/character-appearance.accept.mjs

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, tmpDir, waitFor, writeJson } from './_lib.mjs'
import { compileVuePage, mountPage, serialize, writeStubs } from './_ui.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/character/petAppearance.ts', 'appearance.mjs')).href
)
const motionMod = await import(
  pathToFileURL(bundleEntry('src/character/pet/motion.ts', 'pet-motion.mjs')).href
)
const behaviorMod = await import(
  pathToFileURL(bundleEntry('src/character/pet/behavior.ts', 'pet-behavior.mjs')).href
)
const assetsMod = await import(
  pathToFileURL(bundleEntry('src/character/pet/assets.ts', 'pet-assets.mjs')).href
)
const boundsMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/types.ts', 'character-pet-bounds.mjs')).href
)
const petPackMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/petPack.ts', 'character-pet-pack.mjs')).href
)
const codexMod = await import(
  pathToFileURL(bundleEntry('src/character/pet/codex.ts', 'codex-pet-frames.mjs')).href
)
const petUserDataMod = await import(
  pathToFileURL(bundleEntry('electron/main/character/petUserData.ts', 'character-pet-user-data.mjs')).href
)
const windowPhysicsMod = await import(
  pathToFileURL(bundleEntry('src/character/pet/windowPhysics.ts', 'pet-window-physics.mjs')).href
)

const {
  APPEARANCE_STATES,
  APPEARANCE_EMOTION_MAX,
  APPEARANCE_PACK_FILE,
  PET_APPEARANCE_MAX_BYTES,
  PET_APPEARANCE_DIR,
  clearAppearancePack,
  loadAppearancePackView,
  loadPetAppearance,
  previewAppearanceSlot,
  readAppearancePack,
  removeAppearanceSlot,
  saveAppearanceSlot,
  savePetAppearance,
  sniffImageMime
} = mod
const { clips, sample, blinkAt } = motionMod
const { Companion } = behaviorMod
const { PET_ATLAS_NAMES, PET_ATLAS_COLUMNS } = assetsMod
const { DEFAULT_CHARACTER_SETTINGS, FISH_KEYS, mergePetPositionForSync, resolvePetWindowBounds } = boundsMod
const {
  PET_PACK_DIR,
  PET_PACK_MANIFEST,
  PET_PACK_MAX_BYTES,
  codexExpectedDimensions: codexPackExpectedDimensions,
  getActivePetPack,
  importPetPack,
  isSafePetPackId,
  listPetPacks,
  readCodexImageDimensions,
  removePetPack,
  validatePetPackManifest
} = petPackMod
const {
  codexAnimationForAction,
  codexExpectedDimensions,
  codexFrameAt,
  codexLookCell,
  codexLookDegrees
} = codexMod
const { clearPetUserDataForScope } = petUserDataMod
const {
  beginPetWindowFall,
  beginPetWindowWalk,
  choosePetWalkDirection,
  createPetWindowMotion,
  petWindowGroundY,
  randomPetAutoWalkDelay,
  randomPetWalkDuration,
  stepPetWindowMotion
} = windowPhysicsMod

const r = new Recorder('character-appearance')
const root = join(tmpDir, 'appearance-' + process.pid)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

// base 即 wiring 的 petAppearanceBase（<dataDir>/character），文件落 <base>/pet-appearance/
function appearanceDir(base) {
  return join(base, PET_APPEARANCE_DIR)
}

function pngBytes(tag = 0, size = 64) {
  const buf = Buffer.alloc(Math.max(12, size), 0)
  buf[0] = 0x89
  buf[1] = 0x50
  buf[2] = 0x4e
  buf[3] = 0x47
  buf[4] = 0x0d
  buf[5] = 0x0a
  buf[6] = 0x1a
  buf[7] = 0x0a
  buf[8] = tag & 0xff
  return buf
}

function gifBytes(tag = 0) {
  const buf = Buffer.alloc(32, 0)
  buf.write('GIF89a', 0, 'ascii')
  buf[6] = tag & 0xff
  return buf
}

function jpegBytes(tag = 0) {
  const buf = Buffer.alloc(64, 0)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = tag & 0xff
  return buf
}

function b64(buf) {
  return buf.toString('base64')
}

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
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/** 生成真实可解码的 RGBA PNG（全透明，用于尺寸校验）。 */
function makePng(width, height) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc((width * 4 + 1) * height)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function fakeWebpHeader(width, height) {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf[20] = 0x10
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf
}

function makeCodexPackSource(baseDir, id, version, opts = {}) {
  const dir = join(baseDir, id)
  mkdirSync(dir, { recursive: true })
  const dims =
    version === 2 ? { width: 1536, height: 2288 } : { width: 1536, height: 1872 }
  const spriteName = opts.spriteName ?? 'spritesheet.png'
  writeFileSync(join(dir, spriteName), makePng(opts.width ?? dims.width, opts.height ?? dims.height))
  const manifest = {
    id: opts.id ?? id,
    displayName: opts.displayName ?? `测试宠物 ${id}`,
    description: opts.description ?? '测试用 Codex 宠物包',
    ...(version === 2 || opts.explicitVersion ? { spriteVersionNumber: version } : {}),
    ...(opts.omitSpritePath ? {} : { spritesheetPath: spriteName }),
    author: 'tester',
    license: 'test-only'
  }
  if (opts.extraManifest) Object.assign(manifest, opts.extraManifest)
  writeFileSync(join(dir, 'pet.json'), JSON.stringify(manifest, null, 2))
  return dir
}

function captureError(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  return null
}

function stateSlot(state) {
  return { kind: 'state', state }
}

function emotionSlot(emotion) {
  return { kind: 'emotion', emotion }
}

await r.check('A1', '六态槽位：导入后视图只给元数据，预览按槽位懒加载 dataUrl', () => {
  const base = join(root, 'a1')
  for (let i = 0; i < APPEARANCE_STATES.length; i += 1) {
    saveAppearanceSlot(base, {
      slot: stateSlot(APPEARANCE_STATES[i]),
      name: `state-${i}.png`,
      dataBase64: b64(pngBytes(i)),
      now: 1000 + i
    })
  }
  const pack = readAppearancePack(base)
  assertEq(Object.keys(pack.states).length, 6, '六态全部落 pack')
  assertEq(APPEARANCE_STATES.join(','), 'idle,happy,sleepy,sulk,eat,caught', '六态槽位名固定')
  const view = loadAppearancePackView(base)
  for (const state of APPEARANCE_STATES) {
    assert(view.states[state]?.bytes > 0, `${state} 视图有元数据（bytes）`)
    assert(!('dataUrl' in view.states[state]), '视图不一次性带 dataUrl')
    const preview = previewAppearanceSlot(base, stateSlot(state))
    assert(preview?.startsWith('data:image/png;base64,'), `${state} 预览可懒加载`)
  }
  const files = readdirSync(appearanceDir(base))
  assert(files.includes(APPEARANCE_PACK_FILE), 'pack.json 落盘')
  assertEq(files.filter((name) => name !== APPEARANCE_PACK_FILE).length, 6, '6 张图片文件')
  return '六态槽位 ✓'
})

await r.check('A2', '情绪槽位：最多 12 张；满额后拒绝新增、可更新已有；删除后可再导入', () => {
  const base = join(root, 'a2')
  for (let i = 0; i < APPEARANCE_EMOTION_MAX; i += 1) {
    saveAppearanceSlot(base, {
      slot: emotionSlot(`情绪${i}`),
      name: `e${i}.gif`,
      dataBase64: b64(gifBytes(i)),
      now: 2000 + i
    })
  }
  let view = loadAppearancePackView(base)
  assertEq(view.emotions.length, 12, '12 个情绪槽位')
  assertEq(previewAppearanceSlot(base, emotionSlot('情绪0'))?.startsWith('data:image/gif'), true, '情绪预览')

  let rejected = null
  try {
    saveAppearanceSlot(base, {
      slot: emotionSlot('第13个'),
      name: 'e13.png',
      dataBase64: b64(pngBytes(13)),
      now: 3000
    })
  } catch (e) {
    rejected = e
  }
  assertEq(rejected?.code, 'CHARACTER_BAD_PAYLOAD', '第 13 个情绪拒绝')
  assert(rejected.message.includes('12'), '错误信息含上限数字')

  saveAppearanceSlot(base, {
    slot: emotionSlot('情绪0'),
    name: 'e0-new.gif',
    dataBase64: b64(gifBytes(99)),
    now: 3001
  })
  assertEq(readAppearancePack(base).emotions['情绪0'].bytes, 32, '已有情绪可替换')

  removeAppearanceSlot(base, emotionSlot('情绪3'))
  saveAppearanceSlot(base, {
    slot: emotionSlot('第13个'),
    name: 'e13.png',
    dataBase64: b64(pngBytes(14)),
    now: 3002
  })
  view = loadAppearancePackView(base)
  assertEq(view.emotions.length, 12, '删除后可补到 12')
  return '情绪上限 ✓'
})

await r.check('A3', '校验：合法 PNG 8MB 接受/+1 拒绝、魔数白名单、空数据/未知槽位拒绝', () => {
  const base = join(root, 'a3')
  const maxPng = pngBytes(1, PET_APPEARANCE_MAX_BYTES)
  const okPack = saveAppearanceSlot(base, {
    slot: stateSlot('idle'),
    name: 'max.png',
    dataBase64: b64(maxPng),
    now: 4000
  })
  assertEq(okPack.states.idle.bytes, PET_APPEARANCE_MAX_BYTES, '8MB 合法 PNG 接受')

  let err = null
  try {
    saveAppearanceSlot(base, {
      slot: stateSlot('happy'),
      name: 'big.png',
      dataBase64: b64(pngBytes(2, PET_APPEARANCE_MAX_BYTES + 1)),
      now: 4001
    })
  } catch (e) {
    err = e
  }
  assertEq(err?.code, 'CHARACTER_BAD_PAYLOAD', '超过 8MB 拒绝')
  assert(err.message.includes('8MB'), '错误信息含 8MB')

  for (const [label, bytes] of [
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['HTML', Buffer.from('<html><script>alert(1)</script></html>')]
  ]) {
    let rejected = null
    try {
      saveAppearanceSlot(base, { slot: stateSlot('happy'), name: `${label}.png`, dataBase64: b64(bytes), now: 4002 })
    } catch (e) {
      rejected = e
    }
    assertEq(rejected?.code, 'CHARACTER_BAD_PAYLOAD', `${label} 被拒（不支持 SVG）`)
  }
  const gifBase = join(root, 'a3b')
  saveAppearanceSlot(gifBase, { slot: stateSlot('idle'), name: 'a.gif', dataBase64: b64(gifBytes(1)), now: 4100 })
  saveAppearanceSlot(gifBase, { slot: stateSlot('happy'), name: 'a.jpg', dataBase64: b64(jpegBytes(1)), now: 4101 })
  assertEq(sniffImageMime(gifBytes(0)), 'image/gif', '魔数识别 GIF')
  assertEq(sniffImageMime(jpegBytes(0)), 'image/jpeg', '魔数识别 JPEG')

  let emptyRejected = null
  try {
    saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'empty.png', dataBase64: '', now: 4003 })
  } catch (e) {
    emptyRejected = e
  }
  assertEq(emptyRejected?.code, 'CHARACTER_BAD_PAYLOAD', '空数据拒绝')

  let badSlot = null
  try {
    saveAppearanceSlot(base, { slot: stateSlot('no-such-state'), name: 'x.png', dataBase64: b64(pngBytes(1)), now: 4004 })
  } catch (e) {
    badSlot = e
  }
  assertEq(badSlot?.code, 'CHARACTER_BAD_PAYLOAD', '未知六态槽位拒绝')
  return '校验 ✓'
})

await r.check('A4', '文件生命周期：替换删旧图、删除删文件、清空只清 pack（不动旧单张）', () => {
  const base = join(root, 'a4')
  saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'old.png', dataBase64: b64(pngBytes(1)), now: 5000 })
  const oldFile = readAppearancePack(base).states.idle.file
  saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'new.png', dataBase64: b64(pngBytes(2)), now: 5001 })
  const newFile = readAppearancePack(base).states.idle.file
  assert(oldFile !== newFile, '替换后文件名不同')
  assert(!existsSync(join(appearanceDir(base), oldFile)), '旧图被删')
  assert(existsSync(join(appearanceDir(base), newFile)), '新图存在')

  removeAppearanceSlot(base, stateSlot('idle'))
  assert(!existsSync(join(appearanceDir(base), newFile)), '删除槽位删文件')
  assertEq(Object.keys(readAppearancePack(base).states).length, 0, 'pack 条目移除')

  const legacy = savePetAppearance(base, { name: 'whole.png', dataBase64: b64(pngBytes(3)), now: 5002 })
  saveAppearanceSlot(base, { slot: emotionSlot('开心'), name: 'h.png', dataBase64: b64(pngBytes(4)), now: 5003 })
  const packEmotionFile = readAppearancePack(base).emotions['开心'].file
  clearAppearancePack(base)
  assert(!existsSync(join(appearanceDir(base), packEmotionFile)), 'pack 槽位文件被清')
  assert(existsSync(join(appearanceDir(base), legacy.file)), '旧单张图片未被 clearPack 删除')
  assertEq(readAppearancePack(base).emotions['开心'], undefined, 'pack 清空')
  return '文件生命周期 ✓'
})

await r.check('A5', '坏数据降级：pack.json 非法 JSON / 非法条目 / 超 12 情绪都安全处理', () => {
  const base = join(root, 'a5')
  const dir = appearanceDir(base)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, APPEARANCE_PACK_FILE), '{not-json', 'utf8')
  assertEq(loadAppearancePackView(base).states.idle, null, '非法 JSON → 空视图')

  const emotions = {}
  for (let i = 0; i < 20; i += 1) {
    emotions[`e${i}`] = { file: `e${i}.png`, mime: 'image/png', importedAt: 1, bytes: 10 }
  }
  writeFileSync(
    join(dir, APPEARANCE_PACK_FILE),
    JSON.stringify({
      version: 1,
      states: {
        idle: { file: 'missing.png', mime: 'image/png', importedAt: 1, bytes: 10 },
        happy: { file: '', mime: 'image/png', importedAt: 1, bytes: 10 },
        bad: { file: 'x.png', mime: 'image/png' }
      },
      emotions
    }),
    'utf8'
  )
  const pack = readAppearancePack(base)
  assertEq(Object.keys(pack.emotions).length, APPEARANCE_EMOTION_MAX, '情绪超限截断到 12')
  assertEq(pack.states.happy, undefined, '空文件名条目丢弃')
  assert(loadAppearancePackView(base).states.idle, '文件缺失但元数据仍可见')
  assertEq(previewAppearanceSlot(base, stateSlot('idle')), null, '文件缺失 → 预览 null')
  return '坏数据降级 ✓'
})

await r.check('A6', '旧单张形象双向兼容：先 pack 后 legacy 不破坏 pack；文件互不误删', () => {
  const base = join(root, 'a6')
  saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'idle.png', dataBase64: b64(pngBytes(8)), now: 6000 })
  saveAppearanceSlot(base, { slot: stateSlot('happy'), name: 'happy.png', dataBase64: b64(pngBytes(9)), now: 6001 })
  const legacy = savePetAppearance(base, { name: 'legacy.png', dataBase64: b64(pngBytes(7)), now: 6002 })
  assertEq(loadPetAppearance(base, legacy).kind, 'image', '旧单张可加载')
  const packAfter = readAppearancePack(base)
  assertEq(Object.keys(packAfter.states).length, 2, 'legacy 导入不破坏 pack 六态')
  assert(previewAppearanceSlot(base, stateSlot('idle'))?.startsWith('data:'), 'pack 预览仍可用')
  assert(existsSync(join(appearanceDir(base), legacy.file)), 'legacy 文件存在')
  assert(existsSync(join(appearanceDir(base), packAfter.states.happy.file)), 'pack 文件存在')
  return '旧数据兼容（双向）✓'
})

await r.check('A7', '安全：情绪名穿越/原型键/非法字符/超长/非法删除都拒绝', () => {
  const base = join(root, 'a7')
  const badEmotions = [
    '..\\..\\..\\..\\',
    '../x',
    'a/b',
    'a:b',
    '__proto__',
    'constructor',
    'a'.repeat(13),
    'a*b',
    'a?b',
    'a|b'
  ]
  for (const emotion of badEmotions) {
    let rejected = null
    try {
      saveAppearanceSlot(base, { slot: emotionSlot(emotion), name: 'x.png', dataBase64: b64(pngBytes(1)), now: 7000 })
    } catch (e) {
      rejected = e
    }
    assertEq(rejected?.code, 'CHARACTER_BAD_PAYLOAD', `非法情绪名拒绝：${JSON.stringify(emotion)}`)
  }
  const rootFiles = existsSync(root) ? readdirSync(root) : []
  assert(!rootFiles.includes('x.png.png') && !rootFiles.includes('x.png'), '未在 base 根留下越界文件')

  for (const slot of [
    { kind: 'state', state: 'bogus' },
    { kind: 'emotion', emotion: '' },
    { kind: 'emotion', emotion: '../x' },
    null
  ]) {
    let rejected = null
    try {
      removeAppearanceSlot(base, slot)
    } catch (e) {
      rejected = e
    }
    assertEq(rejected?.code, 'CHARACTER_BAD_PAYLOAD', `非法删除槽位拒绝：${JSON.stringify(slot)}`)
  }
  return '安全校验 ✓'
})

await r.check('A8', '删槽位原子性：pack 写失败时不得先删图', () => {
  const base = join(root, 'a8')
  saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'idle.png', dataBase64: b64(pngBytes(1)), now: 8000 })
  const pack = readAppearancePack(base)
  const file = pack.states.idle.file
  const packPath = join(appearanceDir(base), APPEARANCE_PACK_FILE)
  // 只读 pack.json：readAppearancePack 仍可读，但 tmp+rename 覆盖会 EPERM（Windows 实测）
  chmodSync(packPath, 0o444)
  let failed = null
  try {
    removeAppearanceSlot(base, stateSlot('idle'))
  } catch (e) {
    failed = e
  } finally {
    try {
      chmodSync(packPath, 0o666)
    } catch {
      /* ignore */
    }
  }
  assert(failed, 'pack 写失败时 remove 抛错')
  assert(existsSync(join(appearanceDir(base), file)), '图片未被提前删除')
  assertEq(readAppearancePack(base).states.idle?.file, file, 'pack 仍指向原图（未变成“meta 指向已删图”）')
  return '删槽位原子性 ✓'
})

await r.check('A9', '读回防护：磁盘上超大文件不会被预览', () => {
  const base = join(root, 'a9')
  saveAppearanceSlot(base, { slot: stateSlot('idle'), name: 'idle.png', dataBase64: b64(pngBytes(1)), now: 9000 })
  const pack = readAppearancePack(base)
  const file = join(appearanceDir(base), pack.states.idle.file)
  writeFileSync(file, Buffer.alloc(PET_APPEARANCE_MAX_BYTES + 1, 0))
  assertEq(previewAppearanceSlot(base, stateSlot('idle')), null, '超大文件预览拒绝')
  return '读回防护 ✓'
})

await r.check('A10', '接线锁：IPC 通道/handler、wiring 注入、preload 暴露、UI 六态逐项与懒预览', () => {
  const typesSrc = readFileSync(join(repoRoot, 'electron/main/character/types.ts'), 'utf8')
  for (const channel of [
    'character:pet:appearance:pack',
    'character:pet:appearance:import-slot',
    'character:pet:appearance:remove-slot',
    'character:pet:appearance:preview-slot'
  ]) {
    assert(typesSrc.includes(channel), `通道已登记：${channel}`)
  }
  const ipcSrc = readFileSync(join(repoRoot, 'electron/main/character/ipc.ts'), 'utf8')
  for (const handler of [
    'petAppearancePack',
    'petAppearanceImportSlot',
    'petAppearanceRemoveSlot',
    'petAppearancePreviewSlot'
  ]) {
    assert(ipcSrc.includes(`CHARACTER_CHANNELS.${handler}`), `ipc 注册 ${handler}`)
  }

  const wiringSrc = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  assert(/pack: async \(\) => loadAppearancePackView/.test(wiringSrc), 'wiring pack 只给视图元数据')
  assert(wiringSrc.includes('previewAppearanceSlot('), 'wiring 懒预览')
  assert(/clear:[\s\S]{0,800}removePetAppearanceFile/.test(wiringSrc), 'legacy clear 只删旧单张')
  assert(!/clear:[\s\S]{0,800}clearAppearancePack/.test(wiringSrc), 'legacy clear 不再清 pack')

  const preloadSrc = readFileSync(join(repoRoot, 'electron/preload/index.ts'), 'utf8')
  for (const channel of [
    'character:pet:appearance:pack',
    'character:pet:appearance:import-slot',
    'character:pet:appearance:remove-slot',
    'character:pet:appearance:preview-slot'
  ]) {
    assert(preloadSrc.includes(channel), `preload 暴露 ${channel}`)
  }

  const pageSrc = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  for (const state of APPEARANCE_STATES) {
    assert(pageSrc.includes(`{ key: '${state}'`), `UI 含六态 ${state}`)
  }
  assert(/previewSlot\(/.test(pageSrc), 'UI 懒预览调用')
  assert(pageSrc.includes('appearancePreviews'), 'UI 预览缓存')
  assert(pageSrc.includes('btn btn-danger'), '危险按钮走 danger 语义')
  assert(pageSrc.includes('askConfirm('), '删除有确认')
  assert(pageSrc.includes('不会动六态/情绪形象'), '整体形象文案说明不影响形象包')
  return '接线锁 ✓'
})

await r.check('A11', '开源动作引擎：图集全覆盖、帧/眨眼/转向采样、动作仲裁可注入时钟', () => {
  const used = new Set()
  for (const c of Object.values(clips)) {
    if (c.atlas === 'legacy') {
      for (const frame of c.frames) used.add(frame >= 16 ? 'expressions' : 'actions')
    } else {
      used.add(c.atlas)
    }
  }
  assertEq(
    [...used].sort().join(','),
    [...PET_ATLAS_NAMES].sort().join(','),
    'clips 引用的图集与随包 16 张完全一致'
  )
  for (const name of PET_ATLAS_NAMES) {
    const file = join(repoRoot, 'src', 'renderer', 'public', 'character-pet', `${name}.webp`)
    assert(existsSync(file), `图集文件在位：${name}.webp`)
    assert(PET_ATLAS_COLUMNS[name] >= 2, `${name} 列数有效`)
  }
  assert(existsSync(join(repoRoot, 'src', 'renderer', 'public', 'character-pet', 'portrait.webp')), '静态立绘在位')

  const idle = sample('idle', 0)
  assertEq(idle.atlas, 'idle-front', 'idle 使用 idle-front')
  assertEq(idle.columns, 2, 'idle-front 两列')
  assertEq(blinkAt(5100) > 0.99, true, '眨眼曲线在窗口内闭合')
  assert(sample('idle', 5100).blink > 0.99, 'idle 采样带眨眼')
  assertEq(sample('right', 100).atlas, 'motion-turn', '起步 600ms 先转向')
  const walk = sample('left', 700)
  assertEq(walk.atlas, 'inbetween-walk', '转向后进入步态')
  assertEq(walk.walking, true, '步态标记')
  assertEq(walk.flip, true, '向左镜像')
  assert(sample('happy', 0).atlas === 'dense-wave', 'happy 映射到整身挥手动作')
  assertEq(sample('no-such-action', 0).atlas, 'idle-front', '未知动作回退 idle')

  let now = 100000
  const brain = new Companion({ now: () => now, random: () => 0.5 })
  assertEq(brain.action, 'idle', '初始 idle')
  assertEq(brain.play('happy', '你好', 4000, 80), true, '可播动作')
  assertEq(brain.snapshot().message, '你好', '台词随动作')
  assertEq(brain.play('not-an-action', '', 1000, 80), false, '未知动作拒绝')
  now += 50000
  brain.tick()
  assertEq(brain.action, 'idle', '动作到期回待机')
  const fed = new Companion({ now: () => now, random: () => 0.5 })
  const fullness = fed.fullness
  assertEq(fed.interact('feed'), true, '投喂动作')
  assertEq(fed.action, 'eat', '投喂播放吃白饭')
  assert(fed.fullness > fullness, '投喂增加饱腹（行为自有计数，不写角色关系）')
  assertEq(fed.interact('no-such-kind'), false, '未知互动拒绝')
  return '动作采样与仲裁 ✓'
})

await r.check('A12', '接线锁：petWindow 入口、只读形象 preload、开源渲染组件、设置解禁且落盘', () => {
  const indexSrc = readFileSync(join(repoRoot, 'electron', 'main', 'index.ts'), 'utf8')
  assert(indexSrc.includes('petWindow: {'), 'index 传入 petWindow')
  assert(indexSrc.includes("'../preload/pet.js'"), '桌宠 preload 指向 pet.js')
  assert(indexSrc.includes('app://renderer/index.html#/character-pet'), '桌宠生产地址')
  assert(indexSrc.includes("character:open-page"), '桌宠右键唤起主窗页通道')

  const wiringSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'wiring.ts'), 'utf8')
  assert(/const livePet = pet\.getState\(\)/.test(wiringSrc), '设置同步时保留窗口实时位置')
  assert(wiringSrc.includes('mergePetPositionForSync('), '位置归属走统一纯函数')
  assert(wiringSrc.includes('pet.isPositionDirty()'), '只有用户拖动未落库才用控制器实时位置')
  assert(
    /mergePetPositionForSync\(\s*petState,\s*livePet,\s*pet\.isPositionDirty\(\)\s*\)/.test(wiringSrc),
    'mergePetPositionForSync 的 manager/live/dirty 参数顺序固定'
  )
  assert(
    /onPositionChange:\s*\(x, y\)\s*=>\s*manager\.savePetState\(\{ x, y \}\)\.then\(\(\) => undefined\)/.test(
      wiringSrc
    ),
    '位置保存 Promise 透传给控制器，成功后才清 dirty'
  )

  const petPreloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'pet.ts'), 'utf8')
  for (const channel of [
    'character:pet:appearance:get',
    'character:pet:appearance:pack',
    'character:pet:appearance:preview-slot'
  ]) {
    assert(petPreloadSrc.includes(channel), `桌宠 preload 只读暴露 ${channel}`)
  }
  assert(!petPreloadSrc.includes('character:pet:appearance:import-slot'), '桌宠窗口不得有写形象槽位能力')
  assert(!petPreloadSrc.includes('character:pet:appearance:remove-slot'), '桌宠窗口不得有删形象槽位能力')
  assert(
    petPreloadSrc.includes("action: 'metrics'") && petPreloadSrc.includes("action: 'move'"),
    '桌宠 preload 暴露窗口物理 metrics/move'
  )
  const mainPreloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  assert(
    !mainPreloadSrc.includes("action: 'metrics'") && !mainPreloadSrc.includes("action: 'move'"),
    '主窗 preload 不额外暴露窗口物理控制'
  )

  const settingsSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterSettings.vue'), 'utf8')
  assert(!/v-model="draft\.pet\.visible"[^>]*disabled/.test(settingsSrc), '显示桌宠已解禁')
  assert(!/v-model="draft\.pet\.size"[^>]*disabled/.test(settingsSrc), '桌宠尺寸已解禁')
  assert(!/v-model="draft\.pet\.clickThrough"[^>]*disabled/.test(settingsSrc), '桌宠穿透已解禁')
  assert(/pet:\s*\{\s*visible:\s*draft\.pet\.visible/.test(settingsSrc), '桌宠设置随 save() 落盘')

  const canvasSrc = readFileSync(join(repoRoot, 'src', 'character', 'art', 'PetCanvas.vue'), 'utf8')
  assert(canvasSrc.includes('Companion'), '渲染组件使用动作仲裁')
  assert(canvasSrc.includes('sample('), '渲染组件使用动作采样')
  assert(canvasSrc.includes('petAtlasUrl('), '渲染组件加载开源图集')
  assert(canvasSrc.includes('prefers-reduced-motion'), '尊重系统减少动效偏好')
  const petWindowSrc = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf8')
  assert(petWindowSrc.includes('PetCanvas'), '桌宠窗口使用开源动作渲染')
  assert(!petWindowSrc.includes('FishState'), '桌宠窗口不再引用自绘形象')
  assert(!petWindowSrc.includes('drag-region'), '桌宠窗口导出 drag-region，指针交给自定义物理')
  assert(petWindowSrc.includes('@pointerdown="onPointerDown"'), '桌宠窗口自己处理拖拽')
  for (const fn of [
    'createPetWindowMotion',
    'beginPetWindowFall',
    'beginPetWindowWalk',
    'stepPetWindowMotion',
    'schedulePetAutoWalk',
    'randomPetAutoWalkDelay'
  ]) {
    assert(petWindowSrc.includes(fn), `桌宠窗口接入物理 ${fn}`)
  }
  assert(petWindowSrc.includes('PET_WINDOW_MOTION_PRIORITY'), '物理动作使用低仲裁优先级')
  assert(petWindowSrc.includes('touch-action: none'), '指针拖拽禁用浏览器触摸手势')
  const windowPhysicsSrc = readFileSync(
    join(repoRoot, 'src', 'character', 'pet', 'windowPhysics.ts'),
    'utf8'
  )
  assert(
    windowPhysicsSrc.includes('export const PET_WINDOW_MOTION_PRIORITY = 75'),
    '物理优先级低于摸/喂互动且高于日常动作'
  )
  const codexCanvasSrc = readFileSync(
    join(repoRoot, 'src', 'character', 'art', 'CodexPetCanvas.vue'),
    'utf8'
  )
  assert(
    codexCanvasSrc.includes("window.addEventListener('pointermove', onPointerMove)"),
    '解除 drag-region 后 Codex 播放器消费窗口指针'
  )
  assert(codexCanvasSrc.includes('codexLookCell'), 'Codex V2 朝向绘制接入')
  const controllerSrc = readFileSync(
    join(repoRoot, 'electron', 'main', 'character', 'petWindow.ts'),
    'utf8'
  )
  assert(
    controllerSrc.includes('applyWindowBounds(this.win, this.resolveBounds())'),
    '设置/尺寸同步走 resolveBounds'
  )
  assert(controllerSrc.includes("win.on('move'"), '拖拽中实时更新位置，落库仍防抖')
  assert(controllerSrc.includes('programmaticTarget'), '内部 setBounds 触发的 move 按目标坐标屏蔽')
  assert(controllerSrc.includes('getMetrics(): PetWindowMetrics | null'), '控制器提供 metrics')
  assert(controllerSrc.includes('moveTo(x: number, y: number): boolean'), '控制器提供物理 moveTo')
  const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'ipc.ts'), 'utf8')
  assert(
    ipcSrc.includes('pet.applyState({ x: next.x, y: next.y, saved: true })'),
    '位置 IPC 保存后同步 saved=true'
  )
  assert(
    ipcSrc.includes("action === 'metrics'") && ipcSrc.includes("action === 'move'"),
    '窗口通道接受 metrics/move 动作'
  )
  return '接线与解禁 ✓'
})

await r.check('A13', 'PetWindow 行为：自定义图切换不卸载动画挂载、active 暂停、加载失败退回静态', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)

  let appearance = { kind: 'builtin' }
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const handlers = { onEvent: null, onEmotion: null }
  const api = {
    character: {
      onEvent(cb) {
        handlers.onEvent = cb
        return () => {}
      },
      onEmotion(cb) {
        handlers.onEmotion = cb
        return () => {}
      },
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        appearance: {
          get: async () => appearance,
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const find = (node, predicate, out = []) => {
    if (!node) return out
    if (predicate(node)) out.push(node)
    for (const child of node.children || []) find(child, predicate, out)
    return out
  }
  const flush = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const stubNodes = (root) =>
    find(root, (n) => n.tag === 'div' && String(n.props?.class || '').includes('pet-canvas-stub'))
  const imageNodes = (root) =>
    find(root, (n) => n.tag === 'img' && String(n.props?.class || '').includes('custom-pet'))

  globalThis.__petCanvasStubMode = 'ready'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!mounted.mountError, `PetWindow 挂载异常：${String(mounted.mountError)}`)
  assertEq(globalThis.__petCanvasStubMounts, 1, '首次挂载动画')
  let stub = stubNodes(mounted.root)[0]
  assert(stub, '动画挂载标记存在')
  assertEq(stub.props['data-active'], 'true', '无自定义图时动画 active')
  assertEq(imageNodes(mounted.root).length, 0, '无自定义图时只有动画/兜底')

  appearance = { kind: 'image', dataUrl: 'data:image/png;base64,AAAA' }
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  stub = stubNodes(mounted.root)[0]
  assert(stub, '自定义图出现后动画组件不卸载')
  assertEq(stub.props['data-active'], 'false', '自定义图出现后动画 active=false')
  assertEq(stub.style.display, 'none', '自定义图出现后动画画布被 v-show 隐藏')
  assertEq(
    imageNodes(mounted.root).filter((n) => !String(n.props?.class || '').includes('pet-fallback'))
      .length,
    1,
    '自定义图显示'
  )
  assertEq(globalThis.__petCanvasStubMounts, 1, '自定义图切换不重新挂载')

  appearance = { kind: 'builtin' }
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  assert(stubNodes(mounted.root)[0] === stub, '清空自定义图后复用同一动画挂载')
  assertEq(stubNodes(mounted.root)[0].props['data-active'], 'true', '清空后动画恢复 active')
  assert(stubNodes(mounted.root)[0].style.display !== 'none', '清空后动画画布恢复显示')
  assertEq(
    imageNodes(mounted.root).filter((n) => !String(n.props?.class || '').includes('pet-fallback'))
      .length,
    0,
    '清空自定义图后不残留'
  )
  assertEq(globalThis.__petCanvasStubMounts, 1, '清空不触发重新加载')
  mounted.app?.unmount()
  await flush()

  globalThis.__petCanvasStubMode = 'fail'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  const failed = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!failed.mountError, `加载失败分支挂载异常：${String(failed.mountError)}`)
  assertEq(stubNodes(failed.root).length, 0, '素材加载失败后动画卸载')
  const fallback = imageNodes(failed.root).filter((n) =>
    String(n.props?.class || '').includes('pet-fallback')
  )
  assertEq(fallback.length, 1, '素材加载失败后显示静态立绘')
  assert(serialize(failed.root).includes('动画素材加载失败'), '失败提示气泡')
  assertEq(globalThis.__petCanvasStubMounts, 1, '失败分支只挂载一次')
  failed.app?.unmount()
  delete globalThis.__petCanvasStubMode
  delete globalThis.__petCanvasStubMounts
  delete globalThis.__petCanvasStubUnmounts
  return 'PetWindow 覆盖切换/失败兜底 ✓'
})

await r.check('A14', 'PetWindow 异步形象：慢的旧预览晚到不覆盖新状态，情绪图优先于六态图', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-race', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const pack = {
    states: {
      idle: null,
      happy: { name: 'happy.webp', bytes: 1 },
      sleepy: { name: 'sleepy.webp', bytes: 1 },
      sulk: null,
      eat: null,
      caught: null
    },
    emotions: []
  }
  let mood = '平静'
  const pending = new Map()
  const handlers = { onEvent: null, onEmotion: null }
  const api = {
    character: {
      onEvent(cb) {
        handlers.onEvent = cb
        return () => {}
      },
      onEmotion(cb) {
        handlers.onEmotion = cb
        return () => {}
      },
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood, familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood, familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => pack,
          previewSlot: (slot) =>
            new Promise((resolve) => {
              const key = slot.kind === 'state' ? slot.state : `emotion:${slot.emotion}`
              pending.set(key, resolve)
            })
        }
      }
    }
  }
  const find = (node, predicate, out = []) => {
    if (!node) return out
    if (predicate(node)) out.push(node)
    for (const child of node.children || []) find(child, predicate, out)
    return out
  }
  const flush = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const customImages = (root) =>
    find(
      root,
      (n) =>
        n.tag === 'img' &&
        String(n.props?.class || '').includes('custom-pet') &&
        !String(n.props?.class || '').includes('pet-fallback')
    )

  globalThis.__petCanvasStubMode = 'ready'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!mounted.mountError, `异步形象分支挂载异常：${String(mounted.mountError)}`)

  mood = '开心'
  await handlers.onEvent({ type: 'state' })
  await flush()
  assert(pending.has('happy'), '进入 happy 后请求六态图')
  mood = '困'
  await handlers.onEvent({ type: 'state' })
  await flush()
  assert(pending.has('sleepy'), '进入 sleepy 后请求新六态图')

  const sleepyUrl = 'data:image/png;base64,QkJCQg=='
  pending.get('sleepy')(sleepyUrl)
  pending.delete('sleepy')
  await flush()
  assertEq(customImages(mounted.root)[0]?.props?.src, sleepyUrl, '新状态图先落定')
  const happyUrl = 'data:image/png;base64,QkFBQUE='
  pending.get('happy')(happyUrl)
  pending.delete('happy')
  await flush()
  assertEq(
    customImages(mounted.root)[0]?.props?.src,
    sleepyUrl,
    '旧 happy 预览晚到不得覆盖 sleepy'
  )

  pack.emotions = [{ emotion: '开心', name: '开心.webp', bytes: 1 }]
  handlers.onEmotion({ emotion: '开心', visualState: 'happy' })
  await flush()
  assert(pending.has('emotion:开心'), '情绪图槽位优先被请求')
  const emotionUrl = 'data:image/png;base64,Q0NDQw=='
  pending.get('emotion:开心')(emotionUrl)
  pending.delete('emotion:开心')
  await flush()
  assertEq(
    customImages(mounted.root)[0]?.props?.src,
    emotionUrl,
    '情绪图覆盖六态图'
  )
  mounted.app?.unmount()
  await flush()
  delete globalThis.__petCanvasStubMode
  delete globalThis.__petCanvasStubMounts
  delete globalThis.__petCanvasStubUnmounts
  return '异步预览竞态/情绪优先 ✓'
})

await r.check('A15', '桌宠窗口 bounds：首次右下角、尺寸切换夹取、多屏偏移不越界', () => {
  const primary = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1050 }
  }
  const second = {
    bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1920, y: 0, width: 1920, height: 1050 }
  }
  const first = resolvePetWindowBounds(
    { x: 0, y: 0, width: 280, height: 330, saved: false },
    [primary, second],
    primary
  )
  assertEq(`${first.x},${first.y}`, '1616,696', '未保存位置贴主屏右下角')
  const resized = resolvePetWindowBounds(
    { x: first.x, y: first.y, width: 340, height: 400, saved: true },
    [primary, second],
    primary
  )
  assertEq(`${resized.x},${resized.y}`, '1580,650', 'medium→large 后夹回工作区')
  assert(resized.x + resized.width <= primary.workArea.x + primary.workArea.width, '右边界不越界')
  assert(resized.y + resized.height <= primary.workArea.y + primary.workArea.height, '下边界不越界')
  const resizedFromSmall = resolvePetWindowBounds(
    { x: 1676, y: 766, width: 340, height: 400, saved: true },
    [primary, second],
    primary
  )
  assertEq(`${resizedFromSmall.x},${resizedFromSmall.y}`, '1580,650', 'small→large 后不越界')
  const multi = resolvePetWindowBounds(
    { x: 3600, y: 800, width: 280, height: 330, saved: true },
    [primary, second],
    primary
  )
  assertEq(`${multi.x},${multi.y}`, '3560,720', '副屏右下越界被夹回副屏工作区')
  const unsavedLarge = resolvePetWindowBounds(
    { x: 0, y: 0, width: 340, height: 400, saved: false },
    [primary, second],
    primary
  )
  assertEq(`${unsavedLarge.x},${unsavedLarge.y}`, '1556,626', '未保存位置 + large 仍贴右下角')
  return '窗口 bounds 纯函数 ✓'
})

await r.check('A16', 'PetWindow 初始就有六态图：预览未返回前不得先挂载内置动画', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-slot-first', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const pack = {
    states: { idle: { name: 'idle.webp', bytes: 1 }, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const pending = new Map()
  const api = {
    character: {
      onEvent: () => () => {},
      onEmotion: () => () => {},
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => pack,
          previewSlot: (slot) =>
            new Promise((resolve) => {
              pending.set(slot.kind === 'state' ? slot.state : `emotion:${slot.emotion}`, resolve)
            })
        }
      }
    }
  }
  const find = (node, predicate, out = []) => {
    if (!node) return out
    if (predicate(node)) out.push(node)
    for (const child of node.children || []) find(child, predicate, out)
    return out
  }
  const flush = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const customImages = (root) =>
    find(
      root,
      (n) =>
        n.tag === 'img' &&
        String(n.props?.class || '').includes('custom-pet') &&
        !String(n.props?.class || '').includes('pet-fallback')
    )
  const fallbackImages = (root) =>
    find(root, (n) => n.tag === 'img' && String(n.props?.class || '').includes('pet-fallback'))

  globalThis.__petCanvasStubMode = 'ready'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!mounted.mountError, `初始槽位分支挂载异常：${String(mounted.mountError)}`)
  assert(pending.has('idle'), '启动即请求当前六态图')
  assertEq(globalThis.__petCanvasStubMounts, 0, '预览未返回前不挂载动画组件')
  assertEq(fallbackImages(mounted.root).length, 1, '预览未返回时先显示静态立绘')

  const idleUrl = 'data:image/png;base64,SUREFTA=='
  pending.get('idle')(idleUrl)
  pending.delete('idle')
  await flush()
  assertEq(customImages(mounted.root)[0]?.props?.src, idleUrl, '初始槽位图落定')
  assertEq(globalThis.__petCanvasStubMounts, 0, '有槽位图时也不得挂载内置动画')
  mounted.app?.unmount()
  await flush()
  delete globalThis.__petCanvasStubMode
  delete globalThis.__petCanvasStubMounts
  delete globalThis.__petCanvasStubUnmounts
  return '初始槽位不预挂动画 ✓'
})

await r.check('A17', '设置同步位置归属：重置清空后不复活旧坐标，拖动未落库时才用内存位置', () => {
  const reset = { x: 0, y: 0, saved: false }
  const live = { x: 321, y: 123, saved: true }
  const afterReset = mergePetPositionForSync(reset, live, false)
  assertEq(`${afterReset.x},${afterReset.y},${afterReset.saved}`, '0,0,false', '重置后使用 manager 清空态')
  const duringDrag = mergePetPositionForSync(reset, live, true)
  assertEq(
    `${duringDrag.x},${duringDrag.y},${duringDrag.saved}`,
    '321,123,true',
    '用户拖动未落库时使用控制器实时位置'
  )
  return '位置归属纯函数 ✓'
})

await r.check('A18', '桌宠控制器行为：程序化 bounds 不算用户拖动；拖动实时 dirty 并落库；close 清 dirty', async () => {
  const stubPath = join(repoRoot, 'test', 'fixtures', 'pet-electron-stub.mjs').replace(/\\/g, '/')
  const controllerMod = await import(
    pathToFileURL(
      bundleEntry('electron/main/character/petWindow.ts', 'pet-window-controller.mjs', {
        alias: [`electron=${stubPath}`]
      })
    ).href
  )
  const { PetWindowController } = controllerMod
  const displays = [
    {
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1050 }
    }
  ]
  globalThis.__petFakeDisplays = displays
  globalThis.__petFakeWindows = []
  const saves = []
  const controller = new PetWindowController({
    preloadPath: 'test-preload.js',
    prodRendererUrl: 'app://renderer/index.html#/character-pet',
    initialState: {
      x: 0,
      y: 0,
      width: 280,
      height: 330,
      clickThrough: false,
      visible: true,
      saved: false
    },
    onPositionChange: (x, y) => {
      saves.push([x, y])
      return Promise.resolve()
    },
    onAction: () => undefined
  })
  controller.show()
  const fakeWin = globalThis.__petFakeWindows[0]
  assert(fakeWin, '创建了窗口替身')
  assertEq(JSON.stringify(controller.getState()), JSON.stringify({
    x: 1616,
    y: 696,
    width: 280,
    height: 330,
    clickThrough: false,
    visible: true,
    saved: false
  }), '首次显示贴右下角且未标 saved')
  assertEq(controller.isPositionDirty(), false, '程序化首次 setBounds 不置 dirty')

  controller.applyState({ width: 340, height: 400 })
  assertEq(controller.getState().x, 1556, '尺寸切换后仍贴右下角')
  assertEq(controller.getState().y, 626, '尺寸切换后下边界正确')
  assertEq(controller.getState().saved, false, '程序化尺寸切换不把窗口标成 saved')
  assertEq(controller.isPositionDirty(), false, '程序化尺寸切换不置 dirty')

  fakeWin.x = 100
  fakeWin.y = 100
  fakeWin.emit('move')
  assertEq(controller.getState().saved, true, '用户拖动立即标 saved')
  assertEq(controller.isPositionDirty(), true, '用户拖动立即置 dirty')
  await new Promise((resolve) => setTimeout(resolve, 950))
  assertEq(JSON.stringify(saves), JSON.stringify([[100, 100]]), '防抖后保存用户位置')
  assertEq(controller.isPositionDirty(), false, '保存成功后清 dirty')

  fakeWin.x = 200
  fakeWin.y = 200
  fakeWin.emit('move')
  assertEq(controller.isPositionDirty(), true, '再次拖动置 dirty')
  controller.close()
  assertEq(controller.isPositionDirty(), false, 'close 清 dirty，重置后不会拿旧坐标复活')
  delete globalThis.__petFakeDisplays
  delete globalThis.__petFakeWindows
  return '控制器位置状态机 ✓'
})

await r.check('A19', 'Codex 宠物包校验：V1/V2 清单、尺寸、路径、图集格式与重复 id', () => {
  const base = join(root, 'pet-pack-validate')
  rmSync(base, { recursive: true, force: true })
  mkdirSync(base, { recursive: true })
  assert(isSafePetPackId('codey-v2'), '合法 id 通过')
  assert(!isSafePetPackId('../evil'), '路径穿越 id 拒绝')
  assert(!isSafePetPackId('a..b'), '含 .. 的 id 拒绝')
  assert(!isSafePetPackId('CON'), 'Windows 设备名 id 拒绝')
  assert(!isSafePetPackId('CONIN$'), 'Windows CONIN$ id 拒绝')
  assert(!isSafePetPackId('COM¹'), 'Windows 上标数字设备名 id 拒绝')
  assert(!isSafePetPackId('trailing.'), '尾点 id 拒绝')

  const v2 = validatePetPackManifest({
    id: 'codey',
    displayName: '  Codey V2  ',
    description: 'desc',
    spriteVersionNumber: 2,
    spritesheetPath: 'spritesheet.webp',
    author: 'y',
    license: 'l',
    ignored: 'x'
  })
  assertEq(v2.spriteVersionNumber, 2, 'V2 版本')
  assertEq(v2.displayName, 'Codey V2', 'displayName 裁剪')
  assert(!('ignored' in v2), '未知字段丢弃')
  assertEq(validatePetPackManifest({ id: 'legacy' }).spriteVersionNumber, 1, '省略版本为 V1')
  for (const bad of [
    { id: 'x', spriteVersionNumber: 3 },
    { id: 'x', spritesheetPath: '../spritesheet.webp' },
    { id: 'x', spritesheetPath: 'sub/spritesheet.webp' },
    { id: 'x', spritesheetPath: 'CONOUT$.webp' },
    { displayName: 'no id' }
  ]) {
    const error = captureError(() => validatePetPackManifest(bad))
    assert(error?.code === 'CHARACTER_BAD_PAYLOAD', `非法清单拒绝：${JSON.stringify(bad)}`)
  }
  assertEq(readCodexImageDimensions(fakeWebpHeader(1536, 2288)).width, 1536, 'WebP VP8X 宽度')
  assertEq(readCodexImageDimensions(fakeWebpHeader(1536, 2288)).height, 2288, 'WebP VP8X 高度')
  const png = makePng(1536, 1872)
  assertEq(readCodexImageDimensions(png).width, 1536, 'PNG IHDR 宽度')
  assertEq(readCodexImageDimensions(png).height, 1872, 'PNG IHDR 高度')
  const vp8Bytes = readFileSync(join(repoRoot, 'test', 'fixtures', 'codex-vp8-1536x1872.webp'))
  assert(vp8Bytes.includes(Buffer.from('VP8 ')) && !vp8Bytes.includes(Buffer.from('VP8X')), '夹具是无 VP8X 的有损 WebP')
  assertEq(readCodexImageDimensions(vp8Bytes).height, 1872, '真实 VP8 WebP 高度')
  assertEq(readCodexImageDimensions(Buffer.from('not-an-image')), null, '非图集拒绝')

  const fixtures = join(root, 'pet-pack-sources')
  mkdirSync(fixtures, { recursive: true })
  const v1Source = makeCodexPackSource(fixtures, 'v1-default', 1, { omitSpritePath: true })
  const v1 = importPetPack(base, v1Source, 1001)
  assertEq(v1.spritesheetPath, 'spritesheet.png', '缺省 spritesheetPath 回退 spritesheet 文件')
  assertEq(v1.spriteVersionNumber, 1, 'V1 导入版本')
  assert(existsSync(join(base, PET_PACK_DIR, v1.id, PET_PACK_MANIFEST)), 'pet.json 已落盘')
  assert(existsSync(join(base, PET_PACK_DIR, v1.id, v1.spritesheetPath)), '图集已落盘')
  const duplicate = captureError(() =>
    importPetPack(base, makeCodexPackSource(fixtures, 'v1-duplicate', 1), 1002)
  )
  assertEq(duplicate, null, '不同 id 可导入')
  const duplicateSameId = captureError(() => importPetPack(base, v1Source, 1003))
  assert(duplicateSameId?.code === 'CHARACTER_BAD_PAYLOAD', '同 id 不覆盖')

  const v2Source = makeCodexPackSource(fixtures, 'v2-ok', 2)
  const v2Pack = importPetPack(base, v2Source, 1004)
  assertEq(v2Pack.spriteVersionNumber, 2, 'V2 导入版本')
  const fileSource = makeCodexPackSource(fixtures, 'file-input', 1)
  const fromFile = importPetPack(base, join(fileSource, 'pet.json'), 1008)
  assertEq(fromFile.id, 'file-input', '选择 pet.json 文件也能导入')
  const bomSource = makeCodexPackSource(fixtures, 'bom-pack', 1)
  const bomManifest = join(bomSource, 'pet.json')
  writeFileSync(bomManifest, '\uFEFF' + readFileSync(bomManifest, 'utf8'))
  const bomPack = importPetPack(base, bomSource, 1009)
  assertEq(bomPack.id, 'bom-pack', 'UTF-8 BOM pet.json 能导入')
  const vp8Source = makeCodexPackSource(fixtures, 'vp8-lossy', 1, { spriteName: 'spritesheet.webp' })
  writeFileSync(join(vp8Source, 'spritesheet.webp'), vp8Bytes)
  const vp8Pack = importPetPack(base, vp8Source, 1011)
  assertEq(vp8Pack.id, 'vp8-lossy', '真实有损 VP8 WebP 能导入')
  const wrongSize = makeCodexPackSource(fixtures, 'v2-wrong-size', 2, { height: 1872 })
  const wrongSizeError = captureError(() => importPetPack(base, wrongSize, 1005))
  assert(wrongSizeError?.code === 'CHARACTER_BAD_PAYLOAD', 'V2 用 V1 尺寸拒绝')
  const jpegPath = makeCodexPackSource(fixtures, 'bad-ext', 1, { spriteName: 'sprite.jpg' })
  const jpegError = captureError(() => importPetPack(base, jpegPath, 1006))
  assert(jpegError?.code === 'CHARACTER_BAD_PAYLOAD', '非 .webp/.png 图集拒绝')
  const missing = captureError(() =>
    importPetPack(base, join(fixtures, 'does-not-exist'), 1007)
  )
  assert(missing?.code === 'CHARACTER_BAD_PAYLOAD', '不存在来源拒绝')
  const staleDir = join(base, PET_PACK_DIR, '.import-crashed')
  mkdirSync(staleDir, { recursive: true })
  const staleAt = new Date(Date.now() - 11 * 60_000)
  utimesSync(staleDir, staleAt, staleAt)
  importPetPack(base, makeCodexPackSource(fixtures, 'stale-cleanup', 1), Date.now())
  assert(!existsSync(staleDir), '下次导入回收陈旧 .import-* 临时目录')
  return 'Codex 清单/尺寸/路径校验 ✓'
})

await r.check('A20', 'Codex 宠物包导入/列表/当前包/删除/大小与文件损坏回退', () => {
  const base = join(root, 'pet-pack-flow')
  const fixtures = join(root, 'pet-pack-flow-src')
  rmSync(base, { recursive: true, force: true })
  rmSync(fixtures, { recursive: true, force: true })
  mkdirSync(base, { recursive: true })
  mkdirSync(fixtures, { recursive: true })

  const v1 = importPetPack(base, makeCodexPackSource(fixtures, 'flow-v1', 1), 2001)
  const v2 = importPetPack(base, makeCodexPackSource(fixtures, 'flow-v2', 2), 2002)
  const list = listPetPacks(base, v1.id)
  assertEq(list.packs.length, 2, '列表两个包')
  assertEq(list.activeId, v1.id, '合法活动 id 保留')
  assertEq(listPetPacks(base, 'missing').activeId, null, '缺失活动 id 归一化 null')
  const active = getActivePetPack(base, v2.id)
  assert(active?.dataUrl.startsWith('data:image/png;base64,'), '活动包返回 PNG dataUrl')
  assertEq(active?.id, v2.id, '活动包 id')
  assertEq(getActivePetPack(base, 'missing'), null, '缺失活动包回退')

  removePetPack(base, v1.id)
  assertEq(listPetPacks(base, v1.id).packs.length, 1, '删除后列表剩一个')
  assertEq(listPetPacks(base, v1.id).activeId, null, '删除活动包后 activeId 清空')
  removePetPack(base, v1.id)

  const bigDir = join(fixtures, 'big-pack')
  mkdirSync(bigDir, { recursive: true })
  writeFileSync(
    join(bigDir, 'pet.json'),
    JSON.stringify({
      id: 'big-pack',
      displayName: 'Big',
      spriteVersionNumber: 1,
      spritesheetPath: 'spritesheet.png'
    })
  )
  writeFileSync(join(bigDir, 'spritesheet.png'), Buffer.alloc(PET_PACK_MAX_BYTES + 1))
  const bigError = captureError(() => importPetPack(base, bigDir, 2003))
  assert(bigError?.code === 'CHARACTER_BAD_PAYLOAD', '超过 20MB 拒绝')

  // 模拟文件被替换/破坏：当前包读取必须失败，让渲染端回退
  writeFileSync(join(base, PET_PACK_DIR, v2.id, 'spritesheet.png'), makePng(64, 64))
  assertEq(getActivePetPack(base, v2.id), null, '图集尺寸被破坏后活动包返回 null')
  assertEq(listPetPacks(base, v2.id).packs.length, 0, '坏包不出现在列表')
  const linkBase = join(root, 'pet-pack-link')
  mkdirSync(join(linkBase, PET_PACK_DIR), { recursive: true })
  const linkedSource = makeCodexPackSource(fixtures, 'linked', 1)
  symlinkSync(linkedSource, join(linkBase, PET_PACK_DIR, 'linked'), 'junction')
  assertEq(getActivePetPack(linkBase, 'linked'), null, '活动包读取拒绝 junction')
  assertEq(listPetPacks(linkBase, 'linked').packs.length, 0, '列表跳过 junction')
  const rootTarget = join(root, 'pet-pack-root-target')
  const rootSource = join(root, 'pet-pack-root-source')
  importPetPack(rootTarget, makeCodexPackSource(rootSource, 'root-linked', 1), 3000)
  const rootLinkBase = join(root, 'pet-pack-root-link')
  mkdirSync(rootLinkBase, { recursive: true })
  symlinkSync(join(rootTarget, PET_PACK_DIR), join(rootLinkBase, PET_PACK_DIR), 'junction')
  assertEq(listPetPacks(rootLinkBase, 'root-linked').packs.length, 0, 'pet-packs 根 junction 列表拒绝')
  assertEq(getActivePetPack(rootLinkBase, 'root-linked'), null, 'pet-packs 根 junction active 拒绝')
  const rootLinkError = captureError(() =>
    importPetPack(rootLinkBase, makeCodexPackSource(rootSource, 'root-new', 1), 3001)
  )
  assert(rootLinkError?.code === 'CHARACTER_BAD_PAYLOAD', 'pet-packs 根 junction 导入拒绝')
  removePetPack(rootLinkBase, 'root-linked')
  assertEq(listPetPacks(rootTarget, 'root-linked').packs.length, 1, '根 junction remove 不误删外部包')
  return '宠物包存储/活动/删除/损坏回退 ✓'
})

await r.check('A21', 'Codex 帧表：9 行动作/尺寸、V2 朝向格与帧时长采样', () => {
  assertEq(codexPackExpectedDimensions(1).width, 1536, 'V1 宽度')
  assertEq(codexPackExpectedDimensions(1).height, 1872, 'V1 高度')
  assertEq(codexPackExpectedDimensions(1).rows, 9, 'V1 行数')
  assertEq(codexPackExpectedDimensions(2).height, 2288, 'V2 高度')
  assertEq(codexPackExpectedDimensions(2).rows, 11, 'V2 行数')
  assertEq(codexExpectedDimensions(1).height, 1872, '渲染端 V1 尺寸一致')
  assertEq(codexExpectedDimensions(2).height, 2288, '渲染端 V2 尺寸一致')
  assertEq(codexAnimationForAction('right').row, 1, '向右动作用 running-right')
  assertEq(codexAnimationForAction('left').row, 2, '向左动作用 running-left')
  assertEq(codexAnimationForAction('wave').row, 3, '挥手动作用 waving')
  assertEq(codexAnimationForAction('jump').row, 4, '跳跃用 jumping')
  assertEq(codexAnimationForAction('sad').row, 5, '难过用 failed')
  assertEq(codexAnimationForAction('wake').row, 6, '等待用 waiting')
  assertEq(codexAnimationForAction('eat').row, 7, '活动用 running')
  assertEq(codexAnimationForAction('review').row, 8, '审查用 review')
  assertEq(codexAnimationForAction('unknown-action').row, 0, '未知动作回退 idle')
  assertEq(codexAnimationForAction('constructor').row, 0, '原型键不暴露成动作')
  assertEq(codexAnimationForAction('__proto__').row, 0, '__proto__ 回退 idle')
  const idle = codexAnimationForAction('idle')
  assertEq(idle.frames, 6, 'idle 6 帧')
  assertEq(codexFrameAt(idle, 0), 0, 'idle t=0')
  assertEq(codexFrameAt(idle, 279), 0, 'idle t=279')
  assertEq(codexFrameAt(idle, 280), 1, 'idle t=280')
  assertEq(codexFrameAt(idle, 390), 2, 'idle t=390')
  assertEq(codexFrameAt(idle, 1000), 5, 'idle t=1000')
  assertEq(codexFrameAt(idle, 500, true), 0, '减少动效固定首帧')
  assertEq(JSON.stringify(codexLookCell(0, 2)), JSON.stringify({ row: 9, col: 0, index: 0 }), '0° 朝上')
  assertEq(JSON.stringify(codexLookCell(90, 2)), JSON.stringify({ row: 9, col: 4, index: 4 }), '90° 朝右')
  assertEq(JSON.stringify(codexLookCell(337.5, 2)), JSON.stringify({ row: 10, col: 7, index: 15 }), '337.5° 朝左上')
  assertEq(codexLookCell(0, 1), null, 'V1 无朝向行')
  assertEq(codexLookDegrees(0, -10, 5), 0, '向量朝上')
  assertEq(codexLookDegrees(10, 0, 5), 90, '向量朝右')
  assertEq(codexLookDegrees(0, 10, 5), 180, '向量朝下')
  assertEq(codexLookDegrees(-10, 0, 5), 270, '向量朝左')
  assertEq(codexLookDegrees(0, 0, 5), null, '死区回退')
  return 'Codex 帧表/朝向/采样 ✓'
})

await r.check('A22', 'Codex 宠物包接线：通道/主窗 preload/桌宠只读/UI/删除全部清理', () => {
  const typesSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'types.ts'), 'utf8')
  const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'ipc.ts'), 'utf8')
  const mainPreload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  const petPreload = readFileSync(join(repoRoot, 'electron', 'preload', 'pet.ts'), 'utf8')
  const wiringSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'wiring.ts'), 'utf8')
  for (const channel of [
    'character:pet:pack:list',
    'character:pet:pack:import',
    'character:pet:pack:remove',
    'character:pet:pack:select',
    'character:pet:pack:active'
  ]) {
    assert(typesSrc.includes(channel), `types 通道 ${channel}`)
    assert(mainPreload.includes(channel), `主窗 preload ${channel}`)
  }
  for (const name of ['petPackList', 'petPackImport', 'petPackRemove', 'petPackSelect', 'petPackActive']) {
    assert(ipcSrc.includes('CHARACTER_CHANNELS.' + name), `ipc 注册 ${name}`)
  }
  assert(petPreload.includes('character:pet:pack:active'), '桌宠 preload 暴露 active')
  assert(!petPreload.includes('character:pet:pack:import'), '桌宠 preload 不得导入宠物包')
  assert(!petPreload.includes('character:pet:pack:remove'), '桌宠 preload 不得删除宠物包')
  assert(!petPreload.includes('character:pet:pack:select'), '桌宠 preload 不得选择宠物包')
  assert(wiringSrc.includes('readActivePetPackId'), 'wiring 读取活动包 KV')
  assert(wiringSrc.includes('await clearPetUserDataForScope({'), 'wiring 删除全部调用纯 helper')
  assert(wiringSrc.includes('characterDir: petAppearanceBase'), 'wiring 传入角色数据目录')
  assert(wiringSrc.includes('remove: removeSafe'), 'wiring 传入失败收集器')
  assert(wiringSrc.includes('onCleared: broadcastPetAppearance'), '清理后广播形象事件')
  assert(wiringSrc.includes('petPack: {'), 'wiring 把宠物包 API 注入 IPC deps')
  assert(
    /await clearPetUserDataForScope\(\{[\s\S]*?characterDir: petAppearanceBase,[\s\S]*?scope,[\s\S]*?remove: removeSafe,[\s\S]*?kv: deps\.kv,[\s\S]*?onCleared: broadcastPetAppearance[\s\S]*?\}\)/.test(
      wiringSrc
    ),
    'wiring 清理调用参数完整'
  )
  assert(wiringSrc.includes('FISH_KEYS.petPack'), 'wiring 维护 petPack KV')
  const pageSrc = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  assert(pageSrc.includes('Codex 动画宠物包'), '角色页有宠物包区域')
  assert(pageSrc.includes("importPetPack('folder')"), 'UI 支持导入文件夹')
  assert(pageSrc.includes("importPetPack('file')"), 'UI 支持导入 pet.json')
  assert(pageSrc.includes('character.pet.pack.import'), 'UI 调宠物包导入')
  assert(pageSrc.includes('character.pet.pack.select'), 'UI 调宠物包启用/关闭')
  assert(pageSrc.includes('character.pet.pack.remove'), 'UI 调宠物包删除')
  const petWindow = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf8')
  assert(petWindow.includes('pet.pack?.active'), '桌宠窗口读取当前宠物包')
  assert(petWindow.includes('CodexPetCanvas'), '桌宠窗口使用宠物包播放组件')
  assert(
    petWindow.includes('情绪/六态槽位 > 当前 Codex 宠物包 > 旧版整体图 > 内置动画'),
    '视觉优先级注释'
  )
  assert(petWindow.includes('legacyVisible') && petWindow.includes('!hasUsablePack.value'), '旧版整体图在宠物包之下')
  return 'Codex 宠物包接线与清理 ✓'
})

await r.check('A23', 'PetWindow 优先级：六态/情绪图 > 宠物包 > 旧版整体图；宠物包失败回退', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-codex', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  let appearance = { kind: 'builtin' }
  let pack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  let active = {
    id: 'codex',
    displayName: 'Codex Pet',
    spriteVersionNumber: 2,
    bytes: 123,
    importedAt: 1000,
    dataUrl: 'data:image/png;base64,AAAA'
  }
  const handlers = { onEvent: null, onEmotion: null }
  const api = {
    character: {
      onEvent(cb) {
        handlers.onEvent = cb
        return () => {}
      },
      onEmotion(cb) {
        handlers.onEmotion = cb
        return () => {}
      },
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        pack: { active: async () => active },
        appearance: {
          get: async () => appearance,
          pack: async () => pack,
          previewSlot: async (slot) =>
            slot?.kind === 'state' && slot.state === 'idle'
              ? 'data:image/png;base64,U0xPVA=='
              : null
        }
      }
    }
  }
  const find = (node, predicate, out = []) => {
    if (!node) return out
    if (predicate(node)) out.push(node)
    for (const child of node.children || []) find(child, predicate, out)
    return out
  }
  const flush = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const byClass = (root, cls) =>
    find(root, (n) => String(n.props?.class || '').includes(cls))
  const imageNodes = (root) =>
    find(root, (n) => n.tag === 'img' && String(n.props?.class || '').includes('custom-pet'))

  globalThis.__codexPetStubMode = 'ready'
  globalThis.__codexPetStubMounts = 0
  globalThis.__codexPetStubUnmounts = 0
  globalThis.__petCanvasStubMode = 'ready'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!mounted.mountError, `宠物包分支挂载异常：${String(mounted.mountError)}`)
  assertEq(globalThis.__codexPetStubMounts, 1, '活动宠物包挂载')
  assertEq(globalThis.__petCanvasStubMounts, 0, '宠物包有效时不加载内置动画')
  assertEq(byClass(mounted.root, 'codex-pet-stub')[0]?.props?.['data-active'], 'true', '宠物包显示')
  assertEq(imageNodes(mounted.root).length, 0, '无静态图时只有宠物包')

  appearance = { kind: 'image', dataUrl: 'data:image/png;base64,TEVH' }
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  assertEq(byClass(mounted.root, 'codex-pet-stub')[0]?.props?.['data-active'], 'true', '旧版整体图不压过宠物包')
  assertEq(byClass(mounted.root, 'pet-legacy').length, 0, '宠物包启用时旧版整体图隐藏')

  pack.states.idle = { name: 'idle.png', bytes: 10 }
  appearance = { kind: 'builtin' }
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  const slot = imageNodes(mounted.root).filter((n) => !String(n.props?.class || '').includes('pet-fallback'))
  assertEq(slot.length, 1, '六态图覆盖宠物包')
  assertEq(slot[0]?.props?.src, 'data:image/png;base64,U0xPVA==', '六态图 dataUrl')
  assertEq(byClass(mounted.root, 'codex-pet-stub')[0]?.props?.['data-active'], 'false', '槽位图出现时暂停宠物包')

  pack.states.idle = null
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  assertEq(byClass(mounted.root, 'codex-pet-stub')[0]?.props?.['data-active'], 'true', '清空槽位后恢复宠物包')
  assertEq(
    imageNodes(mounted.root).filter((n) => !String(n.props?.class || '').includes('pet-fallback')).length,
    0,
    '槽位图清除'
  )
  const activePackForFailure = active
  active = null
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  assertEq(byClass(mounted.root, 'codex-pet-stub').length, 0, '删除活动包后卸载宠物包')
  assertEq(globalThis.__petCanvasStubMounts, 1, '删除活动包后回退内置动画')
  active = activePackForFailure
  await handlers.onEvent({ type: 'appearance' })
  await flush()
  assertEq(byClass(mounted.root, 'codex-pet-stub').length, 1, '重新选择宠物包后恢复')
  active = null
  await handlers.onEvent({ type: 'reset', payload: { scope: 'all' }, at: 0 })
  await flush()
  assertEq(byClass(mounted.root, 'codex-pet-stub').length, 0, 'reset 事件后卸载宠物包')
  assertEq(byClass(mounted.root, 'pet-canvas').length, 1, 'reset 事件后回到内置动画')
  active = activePackForFailure
  mounted.app?.unmount()
  await flush()

  // 包加载失败且没有旧版整体图：回退内置动画
  appearance = { kind: 'builtin' }
  globalThis.__codexPetStubMode = 'fail'
  globalThis.__codexPetStubMounts = 0
  globalThis.__codexPetStubUnmounts = 0
  globalThis.__petCanvasStubMounts = 0
  const failed = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!failed.mountError, `宠物包失败分支挂载异常：${String(failed.mountError)}`)
  assertEq(globalThis.__petCanvasStubMounts, 1, '宠物包失败后回退内置动画')
  assertEq(byClass(failed.root, 'codex-pet-stub').length, 0, '失败宠物包卸载')
  failed.app?.unmount()
  await flush()

  // 包加载失败但有旧版整体图：旧版整体图回退，不加载内置
  appearance = { kind: 'image', dataUrl: 'data:image/png;base64,TEVH' }
  globalThis.__codexPetStubMounts = 0
  globalThis.__petCanvasStubMounts = 0
  const legacyFallback = await mountPage(pageMod.default, { api, flush: 30 })
  assertEq(globalThis.__petCanvasStubMounts, 0, '宠物包失败且存在旧版整体图时不加载内置')
  assertEq(byClass(legacyFallback.root, 'pet-legacy').length, 1, '回退旧版整体图')
  legacyFallback.app?.unmount()
  await flush()
  delete globalThis.__codexPetStubMode
  delete globalThis.__codexPetStubMounts
  delete globalThis.__codexPetStubUnmounts
  delete globalThis.__petCanvasStubMode
  delete globalThis.__petCanvasStubMounts
  delete globalThis.__petCanvasStubUnmounts
  return '宠物包优先级/失败回退 ✓'
})

await r.check('A24', '删除全部用户形象/宠物包：真实目录清理、KV 清理与 scope 隔离', async () => {
  const base = join(root, 'pet-user-data')
  const makeFixtures = () => {
    rmSync(base, { recursive: true, force: true })
    mkdirSync(join(base, PET_APPEARANCE_DIR), { recursive: true })
    mkdirSync(join(base, PET_PACK_DIR, 'p1'), { recursive: true })
    mkdirSync(join(base, 'stickers'), { recursive: true })
    mkdirSync(join(base, 'content'), { recursive: true })
    writeFileSync(join(base, PET_APPEARANCE_DIR, 'state-idle.png'), 'appearance')
    writeFileSync(join(base, PET_PACK_DIR, 'p1', 'pet.json'), '{}')
    writeFileSync(join(base, 'stickers', 'keep.png'), 'sticker')
    writeFileSync(join(base, 'content', 'keep.json'), 'content')
  }
  const dirsPresent = () =>
    existsSync(join(base, PET_APPEARANCE_DIR)) && existsSync(join(base, PET_PACK_DIR, 'p1'))
  makeFixtures()
  const kv = new Map()
  let cleared = 0
  let removed = 0
  const remove = (path) => {
    removed += 1
    rmSync(path, { recursive: true, force: true })
  }
  const kvStub = { set: async (key, value) => { kv.set(key, value) } }
  for (const scope of ['values', 'memory']) {
    await clearPetUserDataForScope({
      characterDir: base,
      scope,
      remove,
      kv: kvStub,
      onCleared: () => { cleared += 1 }
    })
    assert(dirsPresent(), `${scope} 不得删除形象/宠物包`)
    assertEq(removed, 0, `${scope} 不得调用目录清理`)
    assertEq(kv.size, 0, `${scope} 不得清 KV`)
    assertEq(cleared, 0, `${scope} 不得广播`)
  }
  await clearPetUserDataForScope({
    characterDir: base,
    scope: 'all',
    remove,
    kv: kvStub,
    onCleared: () => { cleared += 1 }
  })
  assertEq(dirsPresent(), false, '删除全部移除 pet-appearance 与 pet-packs')
  assertEq(removed, 2, '只清两个用户形象目录')
  assert(existsSync(join(base, 'stickers', 'keep.png')), '不误删表情包')
  assert(existsSync(join(base, 'content', 'keep.json')), '不误删语料')
  assertEq(kv.get(FISH_KEYS.petAppearance), null, '清 appearance KV')
  assertEq(kv.get(FISH_KEYS.petPack), null, '清 petPack KV')
  assertEq(cleared, 1, '清理后广播一次')

  makeFixtures()
  let kvFailed = 0
  let clearedOnKvFailure = 0
  await clearPetUserDataForScope({
    characterDir: base,
    scope: 'all',
    remove,
    kv: { set: async () => { kvFailed += 1; throw new Error('kv down') } },
    onCleared: () => { clearedOnKvFailure += 1 }
  })
  assertEq(dirsPresent(), false, 'KV 失败也完成目录清理')
  assertEq(kvFailed, 2, '两处 KV 都尝试清理')
  assertEq(clearedOnKvFailure, 1, 'KV 失败仍通知桌宠')
  return '删除全部清理有行为级证据 ✓'
})

await r.check('A25', '窗口物理纯函数：重力/回弹/落地/顶部反弹/散步与边界', () => {
  const area = { x: 100, y: 50, width: 900, height: 700 }
  const width = 280
  const height = 330
  const ground = petWindowGroundY(area, height)
  assertEq(ground, 420, '工作区地面按窗口高度计算')
  assertEq(
    petWindowGroundY({ x: 100, y: 50, width: 900, height: 200 }, height),
    50,
    '工作区比窗口矮时地面贴顶'
  )

  let state = beginPetWindowFall(
    createPetWindowMotion({ x: 300, y: 100, width, height }),
    0,
    0
  )
  let bounced = false
  let landed = false
  for (let i = 0; i < 600 && state.mode !== 'idle'; i += 1) {
    const result = stepPetWindowMotion(state, 16, area, width, height)
    state = result.state
    bounced = bounced || result.events.bounced
    landed = landed || result.events.landed
    assert(state.y <= ground + 0.001, '任何一帧都不穿过地面')
  }
  assertEq(state.mode, 'idle', '重力落地后回 idle')
  assertEq(state.y, ground, '落地贴住工作区底边')
  assertEq(state.onGround, true, '落地标记')
  assert(landed, 'landed 事件')
  assert(bounced, '至少发生一次回弹')

  const fast = beginPetWindowFall(
    createPetWindowMotion({ x: 300, y: ground - 10, width, height }),
    0,
    2000
  )
  const fastStep = stepPetWindowMotion(fast, 50, area, width, height)
  assertEq(fastStep.state.y, ground, '高速落地也夹到地面')
  assert(fastStep.state.vy < 0, '高速落地转为向上回弹')

  const top = beginPetWindowFall(
    createPetWindowMotion({ x: 300, y: area.y + 20, width, height }),
    0,
    -1200
  )
  const topStep = stepPetWindowMotion(top, 50, area, width, height)
  assert(topStep.events.hitTop, '顶部反弹事件')
  assert(topStep.state.y >= area.y, '不越过工作区顶边')
  assert(topStep.state.vy > 0, '顶部碰撞后转为下落')

  const belowGround = beginPetWindowFall(
    createPetWindowMotion({ x: 300, y: ground + 60, width, height }),
    0,
    -1200
  )
  const belowStep = stepPetWindowMotion(belowGround, 16, area, width, height)
  assertEq(belowStep.state.y, ground, '地面下方上甩先夹到地面')
  assert(belowStep.state.vy < 0, '地面下方上甩保留向上速度')
  assertEq(belowStep.state.mode, 'fall', '上甩后仍按物理轨迹继续')

  let walk = beginPetWindowWalk(
    createPetWindowMotion({ x: 300, y: ground, width, height }),
    1,
    500,
    area,
    width,
    height
  )
  let walkEvents = null
  for (let i = 0; i < 40 && walk.mode === 'walk'; i += 1) {
    const result = stepPetWindowMotion(walk, 16, area, width, height)
    walk = result.state
    walkEvents = result.events
  }
  assertEq(walk.mode, 'idle', '散步时长结束回 idle')
  assert(walk.x > 300, '向右散步改变 x')
  assertEq(walk.y, ground, '散步贴地')
  assert(walkEvents?.walkEnded, '散步结束事件')

  const slowWalk = beginPetWindowWalk(
    createPetWindowMotion({ x: 300, y: ground, width, height }),
    1,
    1000,
    area,
    width,
    height
  )
  const slowStep = stepPetWindowMotion(slowWalk, 1000, area, width, height)
  assert(Math.abs(slowStep.state.x - (300 + 72 * 0.05)) < 0.001, '大 dt 只走 50ms')
  assertEq(slowStep.state.walkRemainingMs, 950, '散步剩余时间按截断 dt 扣')

  const edge = beginPetWindowWalk(
    createPetWindowMotion({ x: 719, y: ground, width, height }),
    1,
    5000,
    area,
    width,
    height
  )
  const edgeStep = stepPetWindowMotion(edge, 16, area, width, height)
  assertEq(edgeStep.state.x, area.x + area.width - width, '撞右边界夹住')
  assert(edgeStep.events.hitEdge && edgeStep.events.walkEnded, '撞边结束散步')

  assertEq(choosePetWalkDirection(area.x, area, width), 1, '贴左边界向右走')
  assertEq(choosePetWalkDirection(area.x + area.width - width, area, width), -1, '贴右边界向左走')
  assertEq(choosePetWalkDirection(500, area, width, () => 0), -1, '中间向左')
  assertEq(choosePetWalkDirection(500, area, width, () => 0.99), 1, '中间向右')
  const walkMin = randomPetWalkDuration(() => 0)
  const walkMax = randomPetWalkDuration(() => 0.999)
  assert(walkMin >= 2600 && walkMax <= 5200, '散步时长范围')
  const autoMin = randomPetAutoWalkDelay(() => 0)
  const autoMax = randomPetAutoWalkDelay(() => 0.999)
  assert(autoMin >= 60000 && autoMax <= 110000, '自动散步间隔范围')
  return '窗口物理纯函数 ✓'
})

await r.check('A26', '桌宠控制器：metrics 与 moveTo 走用户移动/落库路径', async () => {
  const stubPath = join(repoRoot, 'test', 'fixtures', 'pet-electron-stub.mjs').replace(/\\/g, '/')
  const controllerMod = await import(
    pathToFileURL(
      bundleEntry('electron/main/character/petWindow.ts', 'pet-window-controller-physics.mjs', {
        alias: [`electron=${stubPath}`]
      })
    ).href
  )
  const { PetWindowController } = controllerMod
  globalThis.__petFakeDisplays = [
    {
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1050 }
    }
  ]
  globalThis.__petFakeWindows = []
  const saves = []
  const controller = new PetWindowController({
    preloadPath: 'test-preload.js',
    prodRendererUrl: 'app://renderer/index.html#/character-pet',
    initialState: {
      x: 0,
      y: 0,
      width: 280,
      height: 330,
      clickThrough: false,
      visible: true,
      saved: false
    },
    onPositionChange: (x, y) => {
      saves.push([x, y])
      return Promise.resolve()
    },
    onAction: () => undefined
  })
  controller.show()
  const initial = controller.getMetrics()
  assert(initial, '窗口打开后有 metrics')
  assertEq(initial.bounds.x, 1616, 'metrics 初始 x')
  assertEq(initial.bounds.y, 696, 'metrics 初始 y')
  assertEq(initial.workArea.height, 1050, 'metrics 带工作区')

  controller.applyState({ width: 340, height: 400 })
  const moved = controller.getMetrics()
  assertEq(moved?.bounds.width, 340, '尺寸变化进入 metrics')
  assertEq(moved?.bounds.x, 1556, '尺寸变化后的 x')

  // 用与程序化目标不同的坐标，避免“同坐标 setPosition 不一定触发 move”的假阳性
  assertEq(controller.moveTo(1500, 600), true, 'moveTo 接收有限坐标')
  assertEq(controller.isPositionDirty(), true, 'moveTo 标用户移动 dirty')
  assertEq(controller.getState().x, 1500, 'moveTo 后 state.x')
  await new Promise((resolve) => setTimeout(resolve, 950))
  assertEq(JSON.stringify(saves), JSON.stringify([[1500, 600]]), 'moveTo 防抖后落库')
  assertEq(controller.isPositionDirty(), false, '落库后清 dirty')
  assertEq(controller.moveTo(Number.NaN, 1), false, '非法坐标拒绝')
  // 多屏拖拽允许跨屏，但不能把窗口顶边甩出所有显示器并集。
  globalThis.__petFakeDisplays = [
    {
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1050 }
    },
    {
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1920, y: 0, width: 1920, height: 1050 }
    }
  ]
  assertEq(controller.moveTo(999999, 999999), true, '越界坐标仍接收')
  const clampedHigh = controller.getMetrics()
  assertEq(
    `${clampedHigh?.bounds.x},${clampedHigh?.bounds.y}`,
    '3500,680',
    'moveTo 夹到所有显示器并集'
  )
  assertEq(controller.moveTo(-999999, -999999), true, '负坐标仍接收')
  const clampedLow = controller.getMetrics()
  assertEq(`${clampedLow?.bounds.x},${clampedLow?.bounds.y}`, '0,0', '负坐标夹到并集左上')
  controller.close()
  assertEq(controller.getMetrics(), null, '关闭后无 metrics')
  delete globalThis.__petFakeDisplays
  delete globalThis.__petFakeWindows
  return '控制器 metrics/moveTo ✓'
})

await r.check('A27', 'PetWindow 指针拖拽/松手落下：真实事件 handlers 调用窗口 move', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-physics', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const api = {
    character: {
      onEvent: () => () => {},
      onEmotion: () => () => {},
      status: async () => ({ enabled: true, ready: true, storeReady: true, chatGen: 0 }),
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({
            bounds: { x: 1616, y: 720, width: 280, height: 330 },
            workArea: { x: 0, y: 0, width: 1920, height: 1050 }
          }),
          move: async (x, y) => {
            moves.push([x, y])
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  if (mounted.mountError) throw new Error('PetWindow 物理挂载异常: ' + mounted.mountError.message)
  let dragNode = null
  for (const node of walk(mounted.root)) {
    if (String(node.props?.class ?? '').includes('pet-drag')) {
      dragNode = node
      break
    }
  }
  assert(dragNode, '找到 pet-drag 节点')
  assert(
    [...walk(mounted.root)].some((node) =>
      String(node.props?.class ?? '').includes('no-drag')
    ),
    '按钮/气泡 no-drag 区域实际存在'
  )
  assert(typeof dragNode.props.onPointerdown === 'function', '指针 down 已接线')
  assert(typeof dragNode.props.onPointermove === 'function', '指针 move 已接线')
  assert(typeof dragNode.props.onPointerup === 'function', '指针 up 已接线')

  const captureTarget = {
    setPointerCapture() {},
    releasePointerCapture() {}
  }
  const eventTarget = { closest: () => null }
  const makeEvent = (type, screenX, screenY, timeStamp) => ({
    type,
    button: 0,
    pointerId: 1,
    clientX: 100,
    clientY: 100,
    screenX,
    screenY,
    timeStamp,
    currentTarget: captureTarget,
    target: eventTarget,
    preventDefault() {}
  })
  dragNode.props.onPointerdown({
    ...makeEvent('pointerdown', 1716, 796, 900),
    target: { closest: () => ({}) }
  })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assertEq(moves.length, 0, '按钮/气泡 no-drag 区域不启动拖拽')
  dragNode.props.onPointerdown(makeEvent('pointerdown', 1716, 796, 1000))
  await waitFor(() => moves.some(([x, y]) => x === 1616 && y === 696), {
    timeout: 1500,
    label: '拖拽按下后发送窗口移动'
  })
  dragNode.props.onPointermove(makeEvent('pointermove', 1600, 500, 1100))
  await waitFor(() => moves.some(([x, y]) => x === 1500 && y === 400), {
    timeout: 1500,
    label: '指针移动后窗口跟到目标'
  })
  dragNode.props.onPointerup(makeEvent('pointerup', 1600, 500, 1200))
  await waitFor(() => moves.some(([x, y]) => x === 1500 && y === 720), {
    timeout: 2500,
    label: '松手后重力落到工作区底边'
  })
  assert(
    moves.some(([x, y]) => x === 1500 && y < 720),
    '重力落下曾经有中间位置'
  )
  mounted.app?.unmount()
  return 'PetWindow 拖拽/落下事件链 ✓'
})

await r.check('A28', 'PetWindow 自动散步：60–110s 定时器到点走起来，仍贴地移动', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-autowalk', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const api = {
    character: {
      onEvent: () => () => {},
      onEmotion: () => () => {},
      status: async () => ({ enabled: true, ready: true, storeReady: true, chatGen: 0 }),
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({
            bounds: { x: 960, y: 720, width: 280, height: 330 },
            workArea: { x: 0, y: 0, width: 1920, height: 1050 }
          }),
          move: async (x, y) => {
            moves.push([x, y])
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const realSetTimeout = globalThis.setTimeout
  const autoWalkTimers = []
  let mounted = null
  try {
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof ms === 'number' && ms >= 60_000) {
        autoWalkTimers.push({ fn, ms })
        return 0
      }
      return realSetTimeout(fn, ms, ...args)
    }
    mounted = await mountPage(pageMod.default, { api, flush: 30 })
    if (mounted.mountError) throw new Error('自动散步挂载异常: ' + mounted.mountError.message)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  assert(autoWalkTimers.length >= 1, '挂载后注册了 60–110s 自动散步定时器')
  assert(
    autoWalkTimers[0].ms >= 60_000 && autoWalkTimers[0].ms <= 110_000,
    '自动散步间隔在 60–110s'
  )
  await waitFor(
    () =>
      [...walk(mounted.root)].some((node) =>
        String(node.props?.class ?? '').includes('pet-canvas-stub')
      ),
    { timeout: 1500, label: '等待内置动画播放器挂载' }
  )
  assertEq(moves.length, 0, '定时器未到点时不自动散步')
  autoWalkTimers[0].fn()
  await waitFor(() => moves.some(([x, y]) => y === 720 && x !== 960), {
    timeout: 2500,
    label: '自动散步开始移动窗口'
  })
  assert(
    [...walk(mounted.root)].some((node) => String(node.props?.class ?? '').includes('pet-canvas-stub')),
    '自动散步使用已挂载的动画播放器'
  )
  const patButton = [...walk(mounted.root)].find(
    (node) =>
      node.tag === 'button' &&
      [...walk(node)].some((leaf) => (leaf.text ?? '').includes('摸'))
  )
  assert(patButton, '找到互动按钮')
  patButton.props.onClick({ stopPropagation() {} })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const stoppedAt = moves.length
  await new Promise((resolve) => setTimeout(resolve, 250))
  assertEq(moves.length, stoppedAt, '用户点摸后立即停止自动散步')
  mounted.app?.unmount()
  return '自动散步定时与移动 ✓'
})

await r.check('A29', 'PetWindow 非贴地启动：先落到地面，再注册 60–110s 自动散步', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-ground', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const current = { x: 960, y: 696, width: 280, height: 330 }
  const workArea = { x: 0, y: 0, width: 1920, height: 1050 }
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const api = {
    character: {
      onEvent: () => () => {},
      onEmotion: () => () => {},
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({ bounds: { ...current }, workArea: { ...workArea } }),
          move: async (x, y) => {
            moves.push([x, y])
            current.x = x
            current.y = y
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const realSetTimeout = globalThis.setTimeout
  const timers = []
  let mounted = null
  try {
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof ms === 'number' && ms >= 60_000) {
        timers.push({ fn, ms })
        return 0
      }
      return realSetTimeout(fn, ms, ...args)
    }
    mounted = await mountPage(pageMod.default, { api, flush: 30 })
    if (mounted.mountError) throw new Error('桌面启动挂载异常: ' + mounted.mountError.message)
    await waitFor(() => moves.some(([x, y]) => x === 960 && y === 720), {
      timeout: 2000,
      label: '非贴地初始窗口落到地面'
    })
    await waitFor(() => timers.length >= 1, {
      timeout: 1500,
      label: '落地后注册自动散步定时器'
    })
    assert(timers[0].ms >= 60_000 && timers[0].ms <= 110_000, '落地后间隔仍在 60–110s')
    timers[0].fn()
    await waitFor(() => moves.some(([x, y]) => y === 720 && x !== 960), {
      timeout: 2500,
      label: '初始非贴地窗口也能开始自动散步'
    })
    assert(
      [...walk(mounted.root)].some((node) =>
        String(node.props?.class ?? '').includes('pet-canvas-stub')
      ),
      '内置播放器已挂载'
    )
  } finally {
    globalThis.setTimeout = realSetTimeout
    mounted?.app?.unmount()
  }
  return '初始非贴地 → 落地 → 定时散步 ✓'
})

await r.check('A30', 'PetWindow 设置同步：尺寸/工作区变化后空闲窗口落到新地面', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-resize', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const current = { x: 960, y: 720, width: 280, height: 330 }
  const workArea = { x: 0, y: 0, width: 1920, height: 1050 }
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  let eventCb = null
  const api = {
    character: {
      onEvent: (cb) => {
        eventCb = cb
        return () => {}
      },
      onEmotion: () => () => {},
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({ bounds: { ...current }, workArea: { ...workArea } }),
          move: async (x, y) => {
            moves.push([x, y])
            current.x = x
            current.y = y
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  if (mounted.mountError) throw new Error('设置同步挂载异常: ' + mounted.mountError.message)
  try {
    assert(typeof eventCb === 'function', '设置事件监听已注册')
    current.width = 220
    current.height = 260
    await eventCb({ type: 'settings', payload: null })
    await waitFor(() => moves.some(([, y]) => y === 790), {
      timeout: 2500,
      label: '尺寸变小后落到新地面'
    })
    workArea.height = 900
    await eventCb({ type: 'settings', payload: null })
    await waitFor(() => moves.some(([, y]) => y === 640), {
      timeout: 2500,
      label: '工作区变矮后落到新地面'
    })
  } finally {
    mounted.app?.unmount()
  }
  return '设置/尺寸/工作区贴地校正 ✓'
})

await r.check('A31', 'PetWindow 散步中改尺寸：停止旧动作并按新地面重新落地', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-walk-resize', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const current = { x: 960, y: 720, width: 280, height: 330 }
  const workArea = { x: 0, y: 0, width: 1920, height: 1050 }
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  let eventCb = null
  const api = {
    character: {
      onEvent: (cb) => {
        eventCb = cb
        return () => {}
      },
      onEmotion: () => () => {},
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({ bounds: { ...current }, workArea: { ...workArea } }),
          move: async (x, y) => {
            moves.push([x, y])
            current.x = x
            current.y = y
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const realSetTimeout = globalThis.setTimeout
  const timers = []
  let mounted = null
  try {
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof ms === 'number' && ms >= 60_000) {
        timers.push({ fn, ms })
        return 0
      }
      return realSetTimeout(fn, ms, ...args)
    }
    mounted = await mountPage(pageMod.default, { api, flush: 30 })
    if (mounted.mountError) throw new Error('散步中改尺寸挂载异常: ' + mounted.mountError.message)
    assert(typeof eventCb === 'function', '设置事件监听已注册')
    await waitFor(() => timers.length >= 1, {
      timeout: 1500,
      label: '等待挂载后的自动散步定时器'
    })
    timers[0].fn()
    await waitFor(() => moves.some(([x, y]) => y === 720 && x !== 960), {
      timeout: 2500,
      label: '自动散步开始'
    })
    current.width = 220
    current.height = 260
    await eventCb({ type: 'settings', payload: null })
    await waitFor(() => moves.some(([, y]) => y === 790), {
      timeout: 2500,
      label: '散步中改高度后按新地面落地'
    })
  } finally {
    globalThis.setTimeout = realSetTimeout
    mounted?.app?.unmount()
  }
  return '散步中改尺寸会重新落地 ✓'
})

await r.check('A32', 'PetWindow 快速跨屏松手：先落最终目标，再读取所在屏工作区', async () => {
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-crossscreen', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs'),
      './art/CodexPetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'CodexPetStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const moves = []
  const current = { x: 1000, y: 720, width: 280, height: 330 }
  const firstArea = { x: 0, y: 0, width: 1920, height: 1050 }
  const secondArea = { x: 1920, y: 0, width: 1920, height: 1050 }
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const api = {
    character: {
      onEvent: () => () => {},
      onEmotion: () => () => {},
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      pet: {
        hide: async () => {},
        window: {
          metrics: async () => ({
            bounds: { ...current },
            workArea:
              current.x + current.width / 2 >= 1920
                ? { ...secondArea }
                : { ...firstArea }
          }),
          move: async (x, y) => {
            moves.push([x, y])
            current.x = x
            current.y = y
          }
        },
        pack: { active: async () => null },
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  if (mounted.mountError) throw new Error('跨屏拖拽挂载异常: ' + mounted.mountError.message)
  try {
    const dragNode = [...walk(mounted.root)].find((node) =>
      String(node.props?.class ?? '').includes('pet-drag')
    )
    assert(dragNode, '找到 pet-drag 节点')
    const captureTarget = { setPointerCapture() {}, releasePointerCapture() {} }
    const eventTarget = { closest: () => null }
    const makeEvent = (type, screenX, screenY, timeStamp) => ({
      type,
      button: 0,
      pointerId: 7,
      clientX: 100,
      clientY: 100,
      screenX,
      screenY,
      timeStamp,
      currentTarget: captureTarget,
      target: eventTarget,
      preventDefault() {}
    })
    dragNode.props.onPointerdown(makeEvent('pointerdown', 1100, 820, 1000))
    dragNode.props.onPointermove(makeEvent('pointermove', 2600, 400, 1100))
    dragNode.props.onPointerup(makeEvent('pointerup', 2600, 400, 1200))
    await waitFor(() => moves.some(([x, y]) => x === 2500 && y === 720), {
      timeout: 2500,
      label: '快速跨屏松手按第二屏工作区落地'
    })
    assertEq(current.x, 2500, '最终 x 没有被旧屏工作区夹回')
  } finally {
    mounted.app?.unmount()
  }
  return '跨屏松手先对齐最终目标 ✓'
})

await r.check('A33', '物理动作优先级：摸/喂互动不被行走、停下或下落动作吞掉', () => {
  const now = 1_000_000
  const { Companion } = behaviorMod
  const walk = new Companion({ now: () => now })
  assert(walk.play('left', '', 5000, windowPhysicsMod.PET_WINDOW_MOTION_PRIORITY))
  assertEq(walk.interact('pet'), true, '行走中摸头可覆盖')
  assertEq(walk.action, 'happy', '行走中摸头展示 happy')

  const stop = new Companion({ now: () => now })
  assert(stop.play('stop-left', '', 420, windowPhysicsMod.PET_WINDOW_MOTION_PRIORITY))
  assertEq(stop.interact('pet'), true, '停下动作可被摸头覆盖')
  assertEq(stop.action, 'happy', '停下后摸头展示 happy')

  const fall = new Companion({ now: () => now })
  assert(fall.play('fall', '', 60_000, windowPhysicsMod.PET_WINDOW_MOTION_PRIORITY))
  assertEq(fall.interact('feed'), true, '下落中喂食可覆盖')
  assertEq(fall.action, 'eat', '下落中喂食展示 eat')
  assert(
    windowPhysicsMod.PET_WINDOW_MOTION_PRIORITY >= 71 &&
      windowPhysicsMod.PET_WINDOW_MOTION_PRIORITY < 80,
    '物理优先级高于日常动作、低于互动'
  )
  return '物理动作不吞互动 ✓'
})

await r.check('A34', '桌宠窗口透明：专用 preload 首帧注入透明根样式，主窗保持主题', async () => {
  const styleCss = readFileSync(join(repoRoot, 'src', 'assets', 'style.css'), 'utf8')
  const cssCode = styleCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert(
    /html,\s*body,\s*#app\s*\{[^}]*background:\s*var\(--bg-base\)/.test(cssCode),
    '主窗根节点仍保留主题底色'
  )
  assert(
    !/html,\s*body,\s*#app\s*\{[^}]*background:\s*transparent/.test(cssCode),
    'style.css 不得全局覆盖根节点为透明'
  )

  const preloadStub = join(root, 'pet-preload-electron-stub.mjs').replace(/\\/g, '/')
  writeFileSync(
    preloadStub,
    [
      'export const webFrame = { insertCSS: (css, options) => { (globalThis.__petCssCalls ??= []).push({ css, options }); return "stub" } }',
      'export const contextBridge = { exposeInMainWorld: (name, value) => { (globalThis.__petExposed ??= []).push({ name, value }) } }',
      'export const ipcRenderer = { invoke: async () => ({ ok: true, data: null }), on: () => undefined, off: () => undefined }',
      'export default { webFrame, contextBridge, ipcRenderer }'
    ].join('\n'),
    'utf8'
  )
  const previousWindow = globalThis.window
  const previousCssCalls = globalThis.__petCssCalls
  const previousExposed = globalThis.__petExposed
  const previousIsolated = process.contextIsolated
  globalThis.window = {}
  try {
    for (const isolated of [true, false]) {
      globalThis.__petCssCalls = []
      globalThis.__petExposed = []
      process.contextIsolated = isolated
      const preloadBundle = bundleEntry(
        'electron/preload/pet.ts',
        `pet-preload-transparency-${isolated ? 'isolated' : 'plain'}.mjs`,
        { alias: [`electron=${preloadStub}`] }
      )
      await import(pathToFileURL(preloadBundle).href)
      const calls = globalThis.__petCssCalls
      assertEq(calls.length, 1, `contextIsolated=${isolated} 注入一次透明根样式`)
      assertEq(
        calls[0].css,
        'html, body, #app { background: transparent !important; }',
        '透明根样式覆盖 html/body/#app'
      )
      assertEq(calls[0].options?.cssOrigin, 'user', '透明样式使用 user origin + !important')
      const exposed = globalThis.__petExposed
      const api = isolated
        ? exposed.find((item) => item.name === 'api')?.value
        : globalThis.window.api
      assert(api?.character, `contextIsolated=${isolated} 仍暴露 character API`)
      assert(
        typeof api.character.status === 'function' &&
          typeof api.character.settings?.set === 'function' &&
          typeof api.character.pet?.window?.metrics === 'function',
        `contextIsolated=${isolated} API 方法完整`
      )
      if (isolated) {
        assertEq(exposed.length, 1, 'contextIsolation 下通过 contextBridge 暴露一次')
        assertEq(exposed[0].name, 'api', '暴露名仍为 api')
      }
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousCssCalls === undefined) delete globalThis.__petCssCalls
    else globalThis.__petCssCalls = previousCssCalls
    if (previousExposed === undefined) delete globalThis.__petExposed
    else globalThis.__petExposed = previousExposed
    if (previousIsolated === undefined) delete process.contextIsolated
    else process.contextIsolated = previousIsolated
  }

  const mainPreload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf8')
  const mainPreloadCode = mainPreload
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[ \t])\/\/[^\n]*/gm, '$1')
  assert(
    !/\bwebFrame\b|\binsertCSS\b/.test(mainPreloadCode),
    '主窗 preload 不注入透明背景'
  )

  const controllerStub = join(repoRoot, 'test', 'fixtures', 'pet-electron-stub.mjs').replace(/\\/g, '/')
  const controllerMod = await import(
    pathToFileURL(
      bundleEntry('electron/main/character/petWindow.ts', 'pet-window-controller-transparency.mjs', {
        alias: [`electron=${controllerStub}`]
      })
    ).href
  )
  globalThis.__petFakeDisplays = [
    {
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1050 }
    }
  ]
  globalThis.__petFakeWindows = []
  const controller = new controllerMod.PetWindowController({
    preloadPath: 'test-preload.js',
    prodRendererUrl: 'app://renderer/index.html#/character-pet',
    initialState: {
      x: 0,
      y: 0,
      width: 280,
      height: 330,
      clickThrough: false,
      visible: true,
      saved: false
    },
    onPositionChange: () => Promise.resolve(),
    onAction: () => undefined
  })
  controller.show()
  const win = globalThis.__petFakeWindows[0]
  assert(win, '桌宠控制器创建了窗口')
  assertEq(win.options.transparent, true, 'BrowserWindow transparent')
  assertEq(win.options.backgroundColor, '#00000000', 'BrowserWindow 透明底色')
  assertEq(win.options.webPreferences?.contextIsolation, true, 'BrowserWindow 开启 contextIsolation')
  assertEq(win.options.webPreferences?.preload, 'test-preload.js', 'BrowserWindow 使用桌宠 preload')
  controller.close()
  delete globalThis.__petFakeDisplays
  delete globalThis.__petFakeWindows
  return '透明窗口 preload/原生选项 ✓'
})

await r.check('A35', '桌宠互动联动：页面/侧栏动作事件触发桌宠反应，桌宠来源不重复', async () => {
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/PetWindow.vue', 'ui-pet-window-interaction', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true,
    componentOverrides: {
      './art/PetCanvas.vue': join(repoRoot, 'test', 'fixtures', 'PetCanvasStub.mjs')
    }
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const interactCalls = []
  const emptyPack = {
    states: { idle: null, happy: null, sleepy: null, sulk: null, eat: null, caught: null },
    emotions: []
  }
  const handlers = { onEvent: null, onEmotion: null }
  const api = {
    character: {
      onEvent(cb) {
        handlers.onEvent = cb
        return () => {}
      },
      onEmotion(cb) {
        handlers.onEmotion = cb
        return () => {}
      },
      settings: { get: async () => ({ pet: { clickThrough: false } }) },
      state: async () => ({ mood: '平静', familiarity: 0, intimacy: 0 }),
      interact: async (input) => {
        interactCalls.push(input)
        return { mood: '平静', familiarity: 0, intimacy: 0 }
      },
      pet: {
        hide: async () => {},
        appearance: {
          get: async () => ({ kind: 'builtin' }),
          pack: async () => emptyPack,
          previewSlot: async () => null
        }
      }
    }
  }
  const flush = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  globalThis.__petCanvasStubMode = 'ready'
  globalThis.__petCanvasStubMounts = 0
  globalThis.__petCanvasStubUnmounts = 0
  globalThis.__petCanvasStubInteracts = []
  const mounted = await mountPage(pageMod.default, { api, flush: 30 })
  assert(!mounted.mountError, `PetWindow 互动联动挂载异常：${String(mounted.mountError)}`)
  const interactions = globalThis.__petCanvasStubInteracts
  function* walk(node) {
    if (!node) return
    yield node
    for (const child of node.children ?? []) yield* walk(child)
  }

  await handlers.onEvent({ type: 'interact', payload: { kind: 'pat', source: 'page' } })
  await flush()
  assertEq(
    JSON.stringify(interactions),
    JSON.stringify(['pet']),
    '大肥鱼页来源的互动事件触发桌宠动作'
  )

  await handlers.onEvent({ type: 'interact', payload: { kind: 'feed', source: 'pet' } })
  await flush()
  assertEq(
    JSON.stringify(interactions),
    JSON.stringify(['pet']),
    '桌宠自己来源不重复播放（桌宠按钮已本地反应）'
  )

  await handlers.onEvent({ type: 'interact', payload: { kind: 'feed', source: 'sidebar' } })
  await flush()
  assertEq(
    JSON.stringify(interactions),
    JSON.stringify(['pet', 'feed']),
    '侧栏来源的互动事件触发桌宠动作'
  )

  const patButton = [...walk(mounted.root)].find(
    (node) =>
      node.tag === 'button' &&
      [...walk(node)].some((leaf) => (leaf.text ?? '').includes('摸'))
  )
  assert(patButton, '找到桌宠自己的摸按钮')
  patButton.props.onClick({ stopPropagation() {} })
  await flush()
  assert(
    interactCalls.some((call) => call.kind === 'pat' && call.source === 'pet'),
    '桌宠按钮调用接口时携带 source:pet'
  )
  assertEq(
    JSON.stringify(interactions),
    JSON.stringify(['pet', 'feed', 'pet']),
    '桌宠按钮仍先本地播放反应'
  )

  mounted.app?.unmount()
  delete globalThis.__petCanvasStubInteracts
  delete globalThis.__petCanvasStubMode
  delete globalThis.__petCanvasStubMounts
  delete globalThis.__petCanvasStubUnmounts
  return '互动联动/去重 ✓'
})

await r.check('A36', '大肥鱼页/侧栏桌宠：显示态隐藏入口、收起态侧边小角色（出去玩玩）接线', () => {
  const page = readFileSync(join(repoRoot, 'src', 'character', 'CharacterPage.vue'), 'utf8')
  const app = readFileSync(join(repoRoot, 'src', 'App.vue'), 'utf8')
  assert(
    /<button(?=[^>]*class="[^"]*btn-outline[^"]*")(?=[^>]*@click="togglePetVisibility")[^>]*>\s*\{\{\s*petVisible \? '收起桌宠' : '显示桌宠'\s*\}\}/.test(
      page
    ),
    '大肥鱼页头有显示/收起桌宠按钮'
  )
  assert(
    /const petVisible = computed\(\(\) =>\s*Boolean\(status\.value\.enabled && settingsRaw\.value\?\.pet\.visible\)\s*\)/.test(
      page
    ),
    '桌宠可见性由 enabled + settings.pet.visible 派生'
  )
  const toggleStart = page.indexOf('async function togglePetVisibility')
  assert(toggleStart >= 0, '存在 togglePetVisibility')
  const toggleSlice = page.slice(toggleStart, toggleStart + 500)
  assert(
    /window\.api\.character\.settings\.set\(\{ pet: \{ visible: next \} \}\)/.test(toggleSlice),
    '页头按钮直接写 settings.pet.visible（不依赖详细设置保存）'
  )
  assert(page.includes("source: 'page'"), '大肥鱼页互动携带 page 来源')
  const statusIdx = page.indexOf('<CollapsibleCard title="当前状态">')
  const interactIdx = page.indexOf('<CollapsibleCard title="互动" default-collapsed>')
  const firstRunIdx = page.indexOf('<CollapsibleCard title="首启三问">')
  assert(
    statusIdx >= 0 && interactIdx > statusIdx && interactIdx < firstRunIdx,
    '互动卡移到当前状态之后、首启三问之前'
  )
  assert(
    page.includes('桌宠当前已收起；互动仍会更新关系数值，显示桌宠后可看到动作。'),
    '桌宠收起时页面明确说明互动数值仍生效'
  )
  assert(
    app.includes('characterPetVisible') &&
      app.includes('toggleCharacterPetVisible') &&
      app.includes('@click="toggleCharacterPetVisible"') &&
      app.includes('class="pet-dock"') &&
      app.includes('出去玩玩') &&
      app.includes('PET_PORTRAIT_URL'),
    '侧栏桌宠入口：仅收起时显示侧边小角色（出去玩玩），显示时整块隐藏'
  )
  assert(
    !app.includes('quickCharacterInteract') &&
      !app.includes('petQuickFlyoutVisible') &&
      !app.includes('class="pet-quick"'),
    '旧侧栏三按钮快捷条/浮层已移除（互动仍保留在桌宠窗与大肥鱼页）'
  )
  const navStart = app.indexOf('async function refreshCharacterNav')
  const navSlice = app.slice(navStart, navStart + 900)
  assert(
    /const settings = await api\.character\.settings\.get\(\)/.test(navSlice) &&
      /characterPetVisible\.value = Boolean\(settings\.pet\?\.visible\)/.test(navSlice),
    '侧栏快捷条从角色设置同步桌宠可见性'
  )
  assert(/:disabled="characterQuickBusy"/.test(app), '显示桌宠请求进行中禁用侧边小角色入口')
  const settingsSrc = readFileSync(
    join(repoRoot, 'src', 'character', 'CharacterSettings.vue'),
    'utf8'
  )
  assert(
    /watch\(\s*\(\) => props\.settings\?\.pet\.visible,\s*\(visible\) => \{[\s\S]{0,160}draft\.pet\.visible = visible/.test(
      settingsSrc
    ),
    '外部显示/收起即使详细设置有未保存修改也会同步 draft.pet.visible'
  )
  return '页头/侧栏快捷联动 ✓'
})

await r.check('A37', '详细设置草稿：外部显示/收起仍同步 pet.visible，保存不覆盖', async () => {
  const makeSettings = (visible) => {
    const settings = JSON.parse(JSON.stringify(DEFAULT_CHARACTER_SETTINGS))
    settings.pet.visible = visible
    return settings
  }
  const stubs = writeStubs()
  const bundle = compileVuePage('src/character/CharacterSettings.vue', 'ui-character-settings-dirty', {
    routerStub: stubs.routerStub,
    stubRelativeVue: true
  })
  const pageMod = await import(pathToFileURL(bundle).href)
  const saved = []
  const mounted = await mountPage(pageMod.default, {
    props: {
      settings: makeSettings(true),
      enabled: true,
      capabilities: {
        ttsReady: false,
        cloneReady: false,
        qqVoiceReady: false,
        sttReady: false
      },
      usage: null,
      onSave: (patch) => saved.push(patch)
    },
    flush: 30
  })
  assert(!mounted.mountError, `CharacterSettings 挂载异常：${String(mounted.mountError)}`)
  const instance = mounted.app._instance
  instance.setupState.dirty = true
  instance.setupState.draft.relationship.address = '未保存称呼'
  instance.props.settings = makeSettings(false)
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(
    instance.setupState.draft.pet.visible,
    false,
    'dirty 时外部收起仍同步到 draft.pet.visible'
  )
  assertEq(instance.setupState.dirty, true, '同步可见性不清除其它未保存字段的 dirty')
  assertEq(
    instance.setupState.draft.relationship.address,
    '未保存称呼',
    '同步可见性不覆盖其它未保存字段'
  )
  const beforeSave = saved.length
  instance.setupState.save()
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  assertEq(saved.length, beforeSave + 1, '保存事件已发出')
  assertEq(saved.at(-1)?.pet?.visible, false, '保存 patch 使用最新可见性')
  mounted.app?.unmount()
  return '设置草稿同步可见性 ✓'
})

await r.check('A38', '桌宠快捷按钮默认隐藏，仅悬停显示', () => {
  const src = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf8')
  const css = src.replace(/\/\*[\s\S]*?\*\//g, '')
  assert(
    /\.pet-actions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/.test(css),
    '桌宠摸/喂/收默认 opacity 0 且不接受指针'
  )
  assert(
    /\.pet-root:hover\s+\.pet-actions\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/.test(
      css
    ),
    '仅悬浮才显示并可点击'
  )
  assert(
    !/:focus/.test(css) && !/opacity:\s*0?\.35/.test(css),
    '不再由键盘焦点维持按钮显示'
  )
  const actionButtons = src.match(/<button\s+class="mini"[^>]*>/g) ?? []
  assertEq(actionButtons.length, 3, '桌宠摸/喂/收三个按钮存在')
  assert(
    actionButtons.every((button) => button.includes('tabindex="-1"')),
    '三个按钮不进 Tab 顺序（键盘快捷入口由页头/侧栏承担）'
  )
  assert(
    /\.pet-root\.clickThrough\s+\.pet-actions,[\s\S]{0,220}opacity:\s*0;[\s\S]{0,80}pointer-events:\s*none;/.test(
      css
    ),
    '点击穿透时（含 hover）强制隐藏按钮'
  )
  return '快捷按钮悬停显示 ✓'
})

rmSync(root, { recursive: true, force: true })
const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-appearance.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
