// test/character-appearance.accept.mjs —— D5 形象包 + 开源动作引擎（六态 + 情绪槽位）
//
// 打真源码 electron/main/character/petAppearance.ts 与 src/character/pet/{motion,behavior,assets}.ts：
// 六态槽位、情绪上限、魔数/大小/格式校验、旧单张形象兼容（双向）、pack.json 坏数据降级、
// 路径穿越/原型键/非法槽位拒绝、删槽位原子性、懒加载预览、动作/行为采样与 IPC/preload/UI 接线锁。
//
// 用法：node test/character-appearance.accept.mjs

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, tmpDir, writeJson } from './_lib.mjs'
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
const { mergePetPositionForSync, resolvePetWindowBounds } = boundsMod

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
  const ipcSrc = readFileSync(join(repoRoot, 'electron', 'main', 'character', 'ipc.ts'), 'utf8')
  assert(
    ipcSrc.includes('pet.applyState({ x: next.x, y: next.y, saved: true })'),
    '位置 IPC 保存后同步 saved=true'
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

rmSync(root, { recursive: true, force: true })
const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-appearance.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
