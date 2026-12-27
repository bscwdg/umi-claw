// test/character-compliance.accept.mjs —— D7 / PLAN-FISH-CHARACTER §13.5 合规与边界断言
//
// 覆盖：
// 1) 素材许可：随包来源（resources/character + src/character/art）无 NC 标记/外部素材引用，NOTICE 存在且声明清晰；
// 2) 内容包自洽：六态槽位固定、无自绘立绘索引、内置形象为许可允许的开源动作素材；
// 3) 打包来源：electron-builder extraResources 包含 resources 整目录（NOTICE 随包），用户导入目录不随包；
// 4) 知识库边界：角色代码不 import work 知识库/数据库，migrations/宿主 schema 无 character/fish 表；
// 5) 停用行为：自动记忆/proactive gate 为 disabled；手动知识导入/归档包导入/UI 按钮也被宿主拦住；
// 6) 5 个角色 accept 脚本已按精确数组项注册进 run-all，package.json 提供别名。
//
// 说明：本脚本是「随包来源扫描」，真实安装包内扫描在 test/packaged.smoke.mjs S7（需要先 build）。
//
// 用法：node test/character-compliance.accept.mjs

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { extname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const r = new Recorder('character-compliance')

const CHARACTER_RES = join(repoRoot, 'resources', 'character')
const CHARACTER_ART = join(repoRoot, 'src', 'character', 'art')
const CHARACTER_PET_ASSETS = join(repoRoot, 'src', 'renderer', 'public', 'character-pet')
const CODEX_LICENSE_DIR = join(CHARACTER_RES, 'licenses', 'codex-deepseek-pet')
const DAFEIYU_LICENSE_DIR = join(CHARACTER_RES, 'licenses', 'dafeiyu-bot')
const STICKER_DIR = join(CHARACTER_RES, 'stickers')

// 所有文本/脚本/样式都算：立绘是内联 SVG（.vue），注释/README 也可能带许可声明
const TEXT_EXT = new Set([
  '.md', '.json', '.txt', '.svg', '.tpl', '.yml', '.yaml',
  '.vue', '.ts', '.js', '.mjs', '.css', '.html'
])
const NC_PATTERN = /CC[ -]?BY[ -]?NC|NonCommercial|NC[ -]?SA|非商业|禁止商用|BY-NC/i
const ALLOWED_URL_HOSTS = ['www.w3.org', 'creativecommons.org']
// 许可原文/来源说明里的仓库地址只作署名；只允许明确核对过的来源仓库。
const ATTRIBUTION_GITHUB_REPOS = [
  'YunYueSama/codex-deepseek-pet',
  'SAKURAfan1023/dafeiyu-bot'
]

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) walk(abs, out)
    else out.push(abs)
  }
  return out
}

/** 读取为 utf8；NOTICE 中的“政策说明行”不是素材，先剔除再扫 */
function readForScan(abs) {
  const text = readFileSync(abs, 'utf8')
  if (abs !== join(CHARACTER_RES, 'NOTICE.md')) return text
  return text
    .split('\n')
    .filter((line) => !/(用户|不进安装包|只允许|政策|安装包来源|禁止商用（NC）)/.test(line))
    .join('\n')
}

/** 去注释 + 压平空白：用于静态 import 扫描（避免换行/块注释绕过） */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/\s+/g, ' ')
}

const packagedFiles = [
  ...walk(CHARACTER_RES),
  ...walk(CHARACTER_ART),
  ...walk(CHARACTER_PET_ASSETS)
]

await r.check('C1', 'NOTICE 存在：原创内容 + 开源素材署名/许可 + NC 素材仅用户导入 + 停用边界', () => {
  const noticePath = join(CHARACTER_RES, 'NOTICE.md')
  assert(existsSync(noticePath), 'resources/character/NOTICE.md 存在')
  const notice = readFileSync(noticePath, 'utf8')
  assert(notice.includes('本项目原创'), '声明随包素材为项目原创')
  assert(notice.includes('YunYueSama') && notice.includes('codex-deepseek-pet'), '声明内置动作素材来源')
  assert(notice.includes('大肥鱼项目署名许可 1.0'), '声明开源角色素材许可')
  assert(notice.includes('内置表情包'), '声明内置许可表情包')
  assert(notice.includes('dafeiyu-bot') && notice.includes('MIT'), '声明 dafeiyu-bot MIT 元数据许可')
  assert(
    existsSync(join(DAFEIYU_LICENSE_DIR, 'LICENSE')) &&
      existsSync(join(DAFEIYU_LICENSE_DIR, 'README.md')),
    'dafeiyu-bot MIT 许可与说明随包'
  )
  assert(notice.includes('完整许可'), '声明保留完整许可')
  assert(notice.includes('只允许用户自行导入') || notice.includes('只允许用户导入'), 'NC 素材仅用户导入')
  assert(notice.includes('不进安装包'), '用户导入素材不进安装包')
  assert(notice.includes('停用角色'), '声明停用后的知识库边界')
  assert(notice.includes('手动知识导入') || notice.includes('手动导入'), '声明停用态手动导入被拒绝')
  return 'NOTICE ✓'
})

await r.check('C2', '随包来源无 NC 标记（含二进制文件里的 ASCII 许可串；NOTICE 政策行除外）', () => {
  const hits = []
  for (const abs of packagedFiles) {
    const text = readForScan(abs)
    if (NC_PATTERN.test(text)) hits.push(relative(repoRoot, abs))
  }
  assertEq(hits.length, 0, `随包来源不得出现 NC 许可标记（命中：${hits.join(', ')}）`)
  return '无 NC 素材 ✓'
})

await r.check('C3', '随包素材无外部引用：文本/脚本/样式逐 URL 校验（允许 W3C/CC 命名空间与 data:image）', () => {
  const hits = []
  const urlPattern = /(?:https?:)?\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})([^\s)>\]]*)/g
  for (const abs of packagedFiles) {
    if (!TEXT_EXT.has(extname(abs).toLowerCase())) continue
    // 许可原文/来源说明里的仓库地址是署名，不是运行时外部资源引用；只放行指定仓库，
    // 仍照常扫描 data:text/html 与其它外链，避免整文件豁免掩盖问题。
    const attributionFile =
      abs === join(CHARACTER_RES, 'NOTICE.md') ||
      abs.startsWith(CODEX_LICENSE_DIR + '\\') ||
      abs.startsWith(CODEX_LICENSE_DIR + '/') ||
      abs.startsWith(DAFEIYU_LICENSE_DIR + '\\') ||
      abs.startsWith(DAFEIYU_LICENSE_DIR + '/')
    const text = readFileSync(abs, 'utf8')
    if (/data:text\/html/i.test(text)) hits.push(`${relative(repoRoot, abs)}: data:text/html`)
    let match
    urlPattern.lastIndex = 0
    while ((match = urlPattern.exec(text))) {
      const host = match[1].toLowerCase()
      const pathname = match[2]
      if (ALLOWED_URL_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) continue
      const attributedRepo = ATTRIBUTION_GITHUB_REPOS.some((repo) => {
        const prefix = `/${repo}`
        if (pathname === prefix) return true
        if (!pathname.startsWith(prefix)) return false
        return !/[A-Za-z0-9._-]/.test(pathname.charAt(prefix.length))
      })
      if (attributionFile && host === 'github.com' && attributedRepo) {
        continue
      }
      hits.push(`${relative(repoRoot, abs)}: ${match[0]}`)
    }
  }
  assertEq(hits.length, 0, `随包素材不得引用外部资源（命中：${hits.join(' | ')}）`)
  return '无外链素材 ✓'
})

await r.check('C4', '内容包自洽：六态固定、无自绘立绘索引、内置开源动作素材与许可文件在位', () => {
  const emotions = JSON.parse(readFileSync(join(CHARACTER_RES, 'emotions.v1.json'), 'utf8'))
  assert(emotions.note.includes('codex-deepseek-pet'), 'emotions.note 标明内置动作素材来源')
  assert(emotions.note.includes('大肥鱼项目署名许可 1.0'), 'emotions.note 标明署名许可')
  assert(emotions.note.includes('禁止填入未经许可的第三方素材'), 'emotions.note 禁止未经许可素材')
  assertEq(Object.keys(emotions.states).join(','), 'idle,happy,sleepy,sulk,eat,caught', '六态固定')
  for (const [state, meta] of Object.entries(emotions.states)) {
    assert(meta && typeof meta.label === 'string' && meta.label.length > 0, `${state} 保留槽位标签`)
    assert(!('file' in meta), `${state} 不维护内置立绘文件索引`)
  }
  assert(!('actions' in emotions), '不再保留旧自绘动作索引')
  assert(!existsSync(join(CHARACTER_ART, 'FishState.vue')), '自绘 FishState.vue 已删除')
  const stickerManifest = JSON.parse(
    readFileSync(join(CHARACTER_RES, 'stickers.v1.json'), 'utf8')
  )
  assert(stickerManifest.schema === 'fish-builtin-stickers/1', '内置表情索引 schema 固定')
  assertEq(stickerManifest.stickers.length, 33, '只内置 33 张许可允许的表情帧')
  assert(stickerManifest.author === 'YunYueSama', '内置表情作者为 YunYueSama')
  assert(
    stickerManifest.license === '大肥鱼项目署名许可 1.0',
    '内置表情使用署名许可 1.0'
  )
  assert(existsSync(join(CODEX_LICENSE_DIR, 'STICKERS.md')), '内置表情修改说明随包')
  const stickerFiles = readdirSync(STICKER_DIR).filter((name) => name.endsWith('.webp'))
  assertEq(stickerFiles.length, 33, '内置表情文件数为 33')
  const stickerDirEntries = readdirSync(STICKER_DIR)
  const stickerNames = new Set(stickerManifest.stickers.map((item) => item.file))
  assertEq(stickerDirEntries.length, 33, '内置表情目录恰好 33 个文件')
  assert(
    stickerDirEntries.every((name) => stickerNames.has(name)),
    '内置表情目录无额外用户文件'
  )
  for (const sticker of stickerManifest.stickers) {
    const abs = join(STICKER_DIR, sticker.file)
    assert(existsSync(abs), `内置表情文件在位：${sticker.file}`)
    const bytes = readFileSync(abs)
    const hash = createHash('sha256').update(bytes).digest('hex')
    assert(hash === sticker.sha256.toLowerCase(), `内置表情 sha256 一致：${sticker.file}`)
  }
  const atlasNames = [
    'idle-front', 'dense-idle', 'inbetween-walk', 'motion-turn', 'dense-eat', 'dense-wave',
    'inbetween-jump', 'inbetween-sleep', 'dense-dance', 'dense-sneak', 'story-hum', 'story-meal',
    'story-token', 'story-tail', 'actions', 'expressions'
  ]
  for (const name of atlasNames) {
    const file = join(CHARACTER_PET_ASSETS, `${name}.webp`)
    assert(existsSync(file), `开源动作图集在位：${name}.webp`)
    const bytes = readFileSync(file)
    assertEq(bytes.toString('ascii', 0, 4), 'RIFF', `${name}.webp RIFF 头`)
    assertEq(bytes.toString('ascii', 8, 12), 'WEBP', `${name}.webp WEBP 头`)
  }
  assert(existsSync(join(CHARACTER_PET_ASSETS, 'portrait.webp')), '开源静态立绘在位')
  for (const file of ['LICENSE', 'ASSET_LICENSE.md', 'README.md']) {
    assert(existsSync(join(CODEX_LICENSE_DIR, file)), `codex-deepseek-pet 许可文件在位：${file}`)
  }
  const assetLicense = readFileSync(join(CODEX_LICENSE_DIR, 'ASSET_LICENSE.md'), 'utf8')
  assert(assetLicense.includes('YunYueSama'), '素材许可保留作者署名')
  assert(assetLicense.includes('codex-deepseek-pet'), '素材许可保留仓库地址')
  const petWindow = readFileSync(join(repoRoot, 'src', 'character', 'PetWindow.vue'), 'utf8')
  assert(/PetCanvas/.test(petWindow), '桌宠窗口使用开源动作渲染组件')
  assert(!/FishState/.test(petWindow), '桌宠窗口不再引用自绘 FishState')
  assert(!/https?:\/\//.test(readFileSync(join(CHARACTER_RES, 'emotions.v1.json'), 'utf8')), 'emotions 无外链')
  return '内容包自洽 ✓'
})

await r.check('C5', '打包来源：extraResources 含 resources 整目录（NOTICE 随包），build.files 不重复打包 resources', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const extra = pkg.build?.extraResources ?? []
  const entries = Array.isArray(extra) ? extra : [extra]
  assert(
    entries.some((entry) => entry && entry.from === 'resources' && entry.to === 'resources'),
    'extraResources 包含 resources → resources'
  )
  assert(existsSync(join(CHARACTER_RES, 'NOTICE.md')), 'NOTICE 在随包目录内')
  // 4.4 的 stickers 目录是「用户导入」；这里 33 张内置许可帧是随包的默认库，
  // 单独放在 resources/character/stickers/，不在这份用户目录清单里。
  for (const userDir of ['pet-appearance', 'petAppearance', 'pet-packs']) {
    assert(!existsSync(join(CHARACTER_RES, userDir)), `用户导入目录不得随包：${userDir}`)
  }
  assert(!existsSync(join(CHARACTER_RES, 'stickers.json')), '用户表情元数据 stickers.json 不随包')
  assert(!existsSync(join(CHARACTER_RES, 'stickers-archive')), '用户表情归档目录不随包')
  const buildFiles = Array.isArray(pkg.build?.files) ? pkg.build.files : []
  const overlaps = buildFiles.filter((entry) => /^resources(\/|$)/.test(entry))
  assertEq(overlaps.length, 0, `build.files 不得重复打包 resources（命中：${overlaps.join(', ')}）`)
  return '打包来源 ✓'
})

await r.check('C6', '知识库边界（静态）：去注释压平后扫描 import/require，角色不接 work 知识库/数据库', () => {
  const files = walk(join(repoRoot, 'electron', 'main', 'character')).filter(
    (f) => f.endsWith('.ts') || f.endsWith('.mjs')
  )
  const hits = []
  const patterns = [
    /from\s*['"][^'"]*(?:services\/knowledge|services\/knowledgeBase|plugins\/work|\.\.\/database|electron\/main\/database)[^'"]*['"]/,
    /import\s*['"][^'"]*(?:services\/knowledge|plugins\/work|database)[^'"]*['"]/,
    /(?:import|require)\(\s*['"][^'"]*(?:knowledge|work|database)[^'"]*['"]/,
    /work\.db|WORK_DB|knowledge\/(?:index|chunk)/
  ]
  for (const abs of files) {
    const flat = stripComments(readFileSync(abs, 'utf8'))
    for (const pattern of patterns) {
      const match = flat.match(pattern)
      if (match) hits.push(`${relative(repoRoot, abs)}: ${match[0].slice(0, 120)}`)
    }
  }
  assertEq(hits.length, 0, `角色模块不得接 work 知识库/数据库（命中：${hits.join(' | ')}）`)
  return '知识库边界静态 ✓'
})

await r.check('C7', '知识库边界（表）：插件 SQL 与宿主 database 源码都不新增 character/fish 表/索引', () => {
  const sqlFiles = [join(repoRoot, 'plugins'), join(repoRoot, 'resources', 'plugins')]
    .flatMap((dir) => walk(dir))
    .filter((f) => f.endsWith('.sql'))
  assert(sqlFiles.length > 0, '找到迁移文件（扫描非空）')
  const hostDbFiles = walk(join(repoRoot, 'electron', 'main', 'database')).filter((f) => f.endsWith('.ts'))
  assert(hostDbFiles.length > 0, '找到宿主 database 源码（扫描非空）')
  const tablePattern = /create\s+(?:table|index)[^;]*(?:character|fish_)/i
  const hits = [...sqlFiles, ...hostDbFiles].filter((f) => tablePattern.test(readFileSync(f, 'utf8')))
  assertEq(hits.length, 0, `不得建 character/fish 表/索引（命中：${hits.map((f) => relative(repoRoot, f)).join(', ')}）`)
  return '无 character/fish 表 ✓'
})

await r.check('C8', '停用角色：自动记忆/主动消息 gate + 手动知识/归档导入被宿主拒绝 + UI 禁用写 vault 按钮', async () => {
  const typesMod = await import(pathToFileURL(bundleEntry('electron/main/character/types.ts', 'compliance-types.mjs')).href)
  const storeMod = await import(pathToFileURL(bundleEntry('electron/main/character/store.ts', 'compliance-store.mjs')).href)
  const managerMod = await import(pathToFileURL(bundleEntry('electron/main/character/manager.ts', 'compliance-manager.mjs')).href)

  const kv = new Map()
  const memoryKv = {
    async get(key) {
      return kv.has(key) ? kv.get(key) : null
    },
    async set(key, value) {
      if (value === null) kv.delete(key)
      else kv.set(key, value)
    }
  }
  const now = new Date(2026, 10, 1, 23, 30, 0).getTime()
  const writes = []
  let diaryCalls = 0
  const manager = new managerMod.CharacterManager({
    store: new storeMod.CharacterStore({ kv: memoryKv, now: () => now }),
    now: () => now,
    generateDiary: async () => {
      diaryCalls += 1
      return '# 不应被调用'
    },
    writeWorkspaceMemory: async () => {
      writes.push('workspace')
    },
    writeObsidianDiary: async () => {
      writes.push('obsidian')
    }
  })
  await manager.init()
  // 年龄已确认、自动记忆开、主动消息开 —— 只关总开关 enabled
  await manager.updateSettings({
    enabled: false,
    safety: { ageConfirmed: true },
    memory: { autoEnabled: true },
    proactive: { enabled: true }
  })

  const autoMemory = await manager.maybeRunDailyMemory(now, false)
  assertEq(autoMemory.ran, false, '停用后自动记忆不运行')
  assertEq(autoMemory.reason, 'disabled', '自动记忆 reason=disabled')
  const manualMemory = await manager.maybeRunDailyMemory(now, true)
  assertEq(manualMemory.ran, false, '停用后手动补写也不运行')
  assertEq(manualMemory.reason, 'disabled', '手动补写 reason=disabled')
  assertEq(diaryCalls, 0, '停用后不调用模型生成日记')
  assertEq(writes.length, 0, '停用后不写 workspace/Obsidian')

  const proactive = await manager.runProactiveTick(now)
  assertEq(proactive.decision.send, false, '停用后不主动发消息')
  assertEq(proactive.decision.reason, 'disabled', '主动消息 reason=disabled')
  assertEq(typesMod.DEFAULT_CHARACTER_SETTINGS.enabled, false, '角色默认关闭')

  // 手动路径：宿主侧必须拒绝，UI 写 vault 的按钮必须禁用
  const wiringSrc = readFileSync(join(repoRoot, 'electron/main/character/wiring.ts'), 'utf8')
  const knowledgeImport = wiringSrc.slice(
    wiringSrc.indexOf('knowledge: {'),
    wiringSrc.indexOf('knowledge: {') + 900
  )
  assert(knowledgeImport.includes('manager.isEnabled()'), 'knowledge.import 有 enabled 门')
  assert(/importPackPlan[\s\S]{0,500}manager\.isEnabled\(\)/.test(wiringSrc), '归档包导入有 enabled 门')
  const pageSrc = readFileSync(join(repoRoot, 'src/character/CharacterPage.vue'), 'utf8')
  assert(/[^\n]*!status\.enabled[^\n]*pickKnowledgeFiles/.test(pageSrc), '知识导入按钮停用时禁用')
  assert(/[^\n]*!status\.enabled[^\n]*rebuildKnowledgeIndex/.test(pageSrc), '重建索引按钮停用时禁用')
  return '停用 gate ✓'
})

await r.check('C9', '角色 accept 已注册：run-all ACCEPT 数组精确项（忽略注释）+ package.json 别名', () => {
  const runAll = readFileSync(join(repoRoot, 'scripts', 'run-all-accept.mjs'), 'utf8')
  const start = runAll.indexOf('const ACCEPT = [')
  const end = runAll.indexOf('const E2E = [')
  assert(start >= 0 && end > start, '能定位 run-all ACCEPT 数组')
  const block = runAll
    .slice(start, end)
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
  const required = [
    ['character', 'test/character.core.accept.mjs'],
    ['character-content', 'test/character-content.accept.mjs'],
    ['character-pack', 'test/character-pack.accept.mjs'],
    ['character-state', 'test/character-state.accept.mjs'],
    ['sticker', 'test/sticker.accept.mjs'],
    ['character-appearance', 'test/character-appearance.accept.mjs'],
    ['character-usage', 'test/character-usage.accept.mjs'],
    ['character-compliance', 'test/character-compliance.accept.mjs'],
    ['character.voice', 'test/character.voice.accept.mjs'],
    ['character.redteam', 'test/character.redteam.accept.mjs']
  ]
  for (const [name, file] of required) {
    const re = new RegExp(`^\\s*\\['${name}', '${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'\\],?\\s*$`, 'm')
    assert(re.test(block), `run-all ACCEPT 精确注册 ${name}`)
  }
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const scripts = pkg.scripts ?? {}
  for (const name of [
    'accept:character',
    'accept:sticker',
    'accept:character-content',
    'accept:character-state',
    'accept:character-pack',
    'accept:character-appearance',
    'accept:character-usage',
    'accept:character-compliance',
    'accept:character.voice',
    'accept:character.redteam'
  ]) {
    assert(typeof scripts[name] === 'string' && scripts[name].includes('.accept.mjs'), `package.json 有别名 ${name}`)
  }
  return '套件注册 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-character-compliance.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
