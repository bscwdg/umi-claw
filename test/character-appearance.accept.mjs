// test/character-appearance.accept.mjs —— D5 形象包（六态 6 张 + 情绪 ≤12 张，单图 ≤8MB）
//
// 打真源码 electron/main/character/petAppearance.ts（纯 Node，不 import electron）：
// 六态槽位、情绪上限、魔数/大小/格式校验、旧单张形象兼容（双向）、pack.json 坏数据降级、
// 路径穿越/原型键/非法槽位拒绝、删槽位原子性、懒加载预览与 IPC/preload/UI 接线锁。
//
// 用法：node test/character-appearance.accept.mjs

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, tmpDir, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/character/petAppearance.ts', 'appearance.mjs')).href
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
  assertEq(APPEARANCE_STATES.join(','), 'idle,happy,sleepy,sulk,eat,caught', '六态与 FishState 一致')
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

rmSync(root, { recursive: true, force: true })
const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-appearance.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
