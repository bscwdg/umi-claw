// test/capabilities.accept.mjs —— C1 配置 → 能力位派生
//
// 纯 Node 验收：esbuild 打真源码 src/character/capabilities.ts，
// 表驱动覆盖每个能力位的「全开 / 缺一项 / 全关」，并锁死两条机制约束：
//   1) 能力位只能由配置事实推导，入参里夹带的能力位字段不得被采信；
//   2) UI 入口只读能力位：语音入口按能力位 v-if 消失，不读宿主 status.ttsReady。
//
// 用法：node test/capabilities.accept.mjs

import { readFileSync } from 'node:fs'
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
  repoRoot,
  writeJson
} from './_lib.mjs'

const capabilitiesMod = await import(
  pathToFileURL(bundleEntry('src/character/capabilities.ts', 'character-capabilities.mjs')).href
)
const { deriveCapabilities, deriveCharacterCapabilities, deriveMarketingCapabilities } =
  capabilitiesMod

const repoFile = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
const moduleSrc = repoFile('src/character/capabilities.ts')
const pageSrc = repoFile('src/character/CharacterPage.vue')
const settingsSrc = repoFile('src/character/CharacterSettings.vue')

const r = new Recorder('capabilities')

/** 深冻结：冻住入参后仍能正常推导，说明函数不写输入（纯函数） */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

/** 去掉整行注释后再做「代码里不得出现」类断言（注释里点名旧字段是允许的） */
function stripLineComments(src) {
  return src
    .split('\n')
    .filter((line) => {
      const text = line.trim()
      return !(text.startsWith('//') || text.startsWith('/*') || text.startsWith('*'))
    })
    .join('\n')
}

/** 只取角色能力位，统一断言语义 */
function characterOf(input) {
  return deriveCapabilities({ character: input }).character
}

// ── 角色侧：表驱动（每个能力位都有 全开 / 缺一项 / 全关）──────────────────────
const CHARACTER_CASES = [
  {
    id: 'C1-01',
    name: '角色全开：TTS Key + 克隆 Key + 已转正克隆 + QQ 渠道',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: 1,
      configuredChannelKeys: ['qqbot', 'feishu']
    },
    expected: { ttsReady: true, cloneReady: true, qqVoiceReady: true, sttReady: false }
  },
  {
    id: 'C1-02',
    name: '角色全关：什么都没配',
    input: {
      voice: { hasTtsKey: false, hasCloneKey: false },
      activatedCloneCount: 0,
      configuredChannelKeys: []
    },
    expected: { ttsReady: false, cloneReady: false, qqVoiceReady: false, sttReady: false }
  },
  {
    id: 'C1-03',
    name: '删掉 TTS Key → ttsReady 立即 false（其余能力不受牵连）',
    input: {
      voice: { hasTtsKey: false, hasCloneKey: true },
      activatedCloneCount: 2,
      configuredChannelKeys: ['qqbot']
    },
    expected: { ttsReady: false, cloneReady: true, qqVoiceReady: true, sttReady: false }
  },
  {
    id: 'C1-04',
    name: '删掉克隆 Key → cloneReady false（有已转正克隆也不放行）',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: false },
      activatedCloneCount: 2,
      configuredChannelKeys: ['qqbot']
    },
    expected: { ttsReady: true, cloneReady: false, qqVoiceReady: true, sttReady: false }
  },
  {
    id: 'C1-05',
    name: '克隆 Key 在但没有任何已转正声线 → cloneReady false',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: 0,
      configuredChannelKeys: ['qqbot']
    },
    expected: { ttsReady: true, cloneReady: false, qqVoiceReady: true, sttReady: false }
  },
  {
    id: 'C1-06',
    name: '克隆数是坏数据（-1 / NaN）→ 一律按 0，不能假绿',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: -1,
      configuredChannelKeys: ['qqbot']
    },
    expected: { ttsReady: true, cloneReady: false, qqVoiceReady: true, sttReady: false }
  },
  {
    id: 'C1-07',
    name: '只接了飞书没有 QQ → qqVoiceReady false（任一外部渠道就绪 ≠ 语音条就绪）',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: 1,
      configuredChannelKeys: ['feishu', 'wecom']
    },
    expected: { ttsReady: true, cloneReady: true, qqVoiceReady: false, sttReady: false }
  },
  {
    id: 'C1-08',
    name: '渠道列表为空 → qqVoiceReady false',
    input: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: 1,
      configuredChannelKeys: []
    },
    expected: { ttsReady: true, cloneReady: true, qqVoiceReady: false, sttReady: false }
  },
  {
    id: 'C1-09',
    name: 'Key 字段是 truthy 而非严格 true（如 1）→ 不认，能力位仍 false',
    input: {
      voice: { hasTtsKey: 1, hasCloneKey: 'yes' },
      activatedCloneCount: 1,
      configuredChannelKeys: ['qqbot']
    },
    expected: { ttsReady: false, cloneReady: false, qqVoiceReady: true, sttReady: false }
  }
]

for (const item of CHARACTER_CASES) {
  await r.check(item.id, `角色能力位 · ${item.name}`, async () => {
    assertDeepEq(characterOf(item.input), item.expected, item.name)
    return JSON.stringify(item.expected)
  })
}

// ── 营销侧：表驱动（imageGen 推导；videoGen 恒 false）────────────────────────
const seedreamProvider = {
  id: 'volcengine',
  apiKey: 'sk-test',
  model: 'doubao-seedream-4-0',
  enabled: true
}

const MARKETING_CASES = [
  {
    id: 'C1-10',
    name: '营销全开：已启用且带 Key 的生图模型 → imageGen true，videoGen 仍 false',
    input: { providers: [seedreamProvider] },
    expected: { imageGen: true, videoGen: false }
  },
  {
    id: 'C1-11',
    name: '缺 Key → imageGen false',
    input: { providers: [{ ...seedreamProvider, apiKey: '' }] },
    expected: { imageGen: false, videoGen: false }
  },
  {
    id: 'C1-12',
    name: '服务商被禁用 → imageGen false（配置了也不假装能用）',
    input: { providers: [{ ...seedreamProvider, enabled: false }] },
    expected: { imageGen: false, videoGen: false }
  },
  {
    id: 'C1-13',
    name: '只有文本模型 → imageGen false',
    input: {
      providers: [{ id: 'deepseek', apiKey: 'sk-test', model: 'deepseek-v4-flash', enabled: true }]
    },
    expected: { imageGen: false, videoGen: false }
  },
  {
    id: 'C1-14',
    name: '配了视频模型（seedance）→ imageGen 不误判为 true，videoGen 恒 false',
    input: {
      providers: [
        { id: 'volcengine', apiKey: 'sk-test', model: 'doubao-seedance-1-0-pro', enabled: true }
      ]
    },
    expected: { imageGen: false, videoGen: false }
  },
  {
    id: 'C1-15',
    name: '营销全关：没有服务商 → 两个能力位都 false',
    input: { providers: [] },
    expected: { imageGen: false, videoGen: false }
  }
]

for (const item of MARKETING_CASES) {
  await r.check(item.id, `营销能力位 · ${item.name}`, async () => {
    const out = deriveCapabilities({ character: CHARACTER_CASES[1].input, marketing: item.input })
    assertDeepEq(out.marketing, item.expected, item.name)
    return JSON.stringify(item.expected)
  })
}

// ── 机制约束 1：能力位必须推导，入参夹带的能力位字段不得被采信 ────────────────
await r.check('C1-16', '模型约束 · 入参夹带 ttsReady/cloneReady/qqVoiceReady/sttReady 一律忽略（不允许手填）', async () => {
  const out = deriveCapabilities({
    character: {
      voice: { hasTtsKey: false, hasCloneKey: false },
      activatedCloneCount: 0,
      configuredChannelKeys: [],
      // 故意夹带「手填能力位」（JS 运行时对象不受类型约束）
      ttsReady: true,
      cloneReady: true,
      qqVoiceReady: true,
      sttReady: true
    },
    marketing: { providers: [], imageGen: true, videoGen: true }
  })
  assertDeepEq(out.character, { ttsReady: false, cloneReady: false, qqVoiceReady: false, sttReady: false }, '角色能力位不得从入参采信')
  assertDeepEq(out.marketing, { imageGen: false, videoGen: false }, '营销能力位不得从入参采信')
  return '手填能力位被忽略，全部由配置推导 ✓'
})

// ── 机制约束 2：纯函数（不写输入、不缓存、不读 env/文件/时钟）───────────────
await r.check('C1-17', '纯函数 · 输入深冻结仍可推导（不修改入参）', async () => {
  const input = deepFreeze({
    character: {
      voice: { hasTtsKey: true, hasCloneKey: true },
      activatedCloneCount: 1,
      configuredChannelKeys: ['qqbot']
    },
    marketing: { providers: [seedreamProvider] }
  })
  const out = deriveCapabilities(input)
  assertDeepEq(out.character, { ttsReady: true, cloneReady: true, qqVoiceReady: true, sttReady: false }, '冻结输入下角色能力位')
  assertDeepEq(out.marketing, { imageGen: true, videoGen: false }, '冻结输入下营销能力位')
  return '深冻结入参可推导 ✓'
})

await r.check('C1-18', '纯函数 · 两次调用结果相等且互不共享（无缓存/无副作用）', async () => {
  const input = {
    character: {
      voice: { hasTtsKey: true, hasCloneKey: false },
      activatedCloneCount: 2,
      configuredChannelKeys: ['qqbot']
    }
  }
  const first = deriveCapabilities(input)
  const second = deriveCapabilities(input)
  assert(first !== second, '每次调用必须返回新对象（不共享可变状态）')
  assertDeepEq(first, second, '同一输入两次派生结果一致')
  // 改第一次的返回值不得影响第二次
  first.character.ttsReady = false
  assertEq(deriveCapabilities(input).character.ttsReady, true, '派生结果不是内部缓存对象')
  return '无缓存/无副作用 ✓'
})

await r.check('C1-19', '纯函数 · 源码不 import electron/fs，不读 env/文件/时钟/随机', async () => {
  const forbidden = [
    [/from\s+['"]electron['"]/, "不得 import electron（边界门禁）"],
    [/require\(\s*['"]electron['"]\s*\)/, '不得 require electron'],
    [/from\s+['"]node:fs['"]|require\(\s*['"]node:fs['"]\s*\)/, '不得读文件'],
    [/process\.env/, '不得读 env'],
    [/\bDate\.now\s*\(|\bnew Date\s*\(/, '不得读时钟'],
    [/\bMath\.random\s*\(/, '不得用随机数'],
    [/\bfetch\s*\(/, '不得发网络请求']
  ]
  for (const [re, label] of forbidden) {
    assert(!re.test(moduleSrc), `capabilities.ts ${label}`)
  }
  return '纯函数边界 7 项 ✓'
})

// ── 机制约束 3：UI 只读能力位（入口按能力位消失，不读 status.ttsReady）────────
await r.check('C1-20', '接线 · 角色页由 deriveCapabilities 产出能力位（唯一推导入口）', async () => {
  assert(
    /import \{ deriveCapabilities \} from '\.\/capabilities'/.test(pageSrc),
    '角色页必须 import deriveCapabilities'
  )
  assert(/deriveCapabilities\(\{/.test(pageSrc), '角色页必须真的调用 deriveCapabilities')
  assert(
    /const capabilities = computed\(/.test(pageSrc),
    '能力位必须是 computed（配置变化自动重算）'
  )
  return 'import + 调用 + computed ✓'
})

await r.check('C1-21', '接线 · 能力位输入取自真实配置（语音 Key/克隆/渠道状态），不手填', async () => {
  for (const needle of [
    'window.api.fish.voice.settings.get()',
    'window.api.fish.voice.clone.list()',
    'window.api.channels.getStatuses()',
    'voiceSettings?.hasTtsKey === true',
    'voiceSettings?.hasCloneKey === true'
  ]) {
    assert(pageSrc.includes(needle), `能力位输入应来自 ${needle}`)
  }
  assert(
    /record\?\.activated === true/.test(pageSrc),
    '已转正克隆数必须按 activated 统计'
  )
  return '语音 Key / 克隆 / 渠道状态三源 ✓'
})

await r.check('C1-22', '接线 · 角色页不再用 status.ttsReady 判断语音入口（单一来源）', async () => {
  assert(
    !stripLineComments(pageSrc).includes('status.ttsReady'),
    '角色页代码不得再直接读 status.ttsReady（它只看语音模块是否初始化，Key 删了仍为 true）'
  )
  assert(
    /ttsReady: capabilities\.value\.character\.ttsReady/.test(pageSrc),
    '自检失败项里的 ttsReady 必须改为能力位'
  )
  return 'status.ttsReady 已清零，改读能力位 ✓'
})

await r.check('C1-23', '接线 · 「发一条语音」入口按能力位 v-if 消失（不是点了才报错）', async () => {
  const buttonStart = pageSrc.indexOf('发一条语音')
  assert(buttonStart > 0, '角色页应有「发一条语音」入口')
  const before = pageSrc.slice(Math.max(0, buttonStart - 500), buttonStart)
  assert(
    /v-if="voiceSendReady"/.test(before),
    '语音按钮必须由 v-if="voiceSendReady" 控制可见性（未就绪 → 入口消失）'
  )
  assert(
    /const voiceSendReady = computed\(\s*\(\) => capabilities\.value\.character\.ttsReady && capabilities\.value\.character\.qqVoiceReady\s*\)/.test(
      pageSrc
    ),
    'voiceSendReady 必须同时要求 ttsReady 与 qqVoiceReady'
  )
  assertEq(
    (pageSrc.match(/@click="sendVoice"/g) || []).length,
    1,
    '全页只允许一个「发一条语音」按钮（且已由 v-if 能力位控制，不能再有常驻的第二个）'
  )
  return 'v-if 能力位 + 双条件 ✓'
})

await r.check('C1-32', 'STT 能力位：只认语音设置 sttReady，不恒真/不误判', async () => {
  const on = deriveCapabilities({
    character: {
      voice: { hasTtsKey: true, hasCloneKey: false, sttReady: true },
      activatedCloneCount: 0,
      configuredChannelKeys: []
    }
  })
  assertEq(on.character.sttReady, true, '语音设置就绪 → 能力位 true')
  const off = deriveCapabilities({
    character: {
      voice: { hasTtsKey: true, hasCloneKey: false },
      activatedCloneCount: 0,
      configuredChannelKeys: []
    }
  })
  assertEq(off.character.sttReady, false, '缺 sttReady 事实 → false')
  const explicitOff = deriveCapabilities({
    character: {
      voice: { hasTtsKey: true, hasCloneKey: false, sttReady: false },
      activatedCloneCount: 0,
      configuredChannelKeys: []
    }
  })
  assertEq(explicitOff.character.sttReady, false, 'sttReady=false → false')
  assert(pageSrc.includes('voiceSettings?.sttReady === true'), '能力位输入来自语音设置 sttReady')
  return 'STT 能力位 ✓'
})

await r.check('C1-24', '接线 · 设置页语音/群聊语音开关只读能力位（缺配置时收起）', async () => {
  assert(
    /defineProps<\{\s*settings: CharacterSettings \| null\s*enabled: boolean[\s\S]*?capabilities: CharacterAbilities[\s\S]*?\}>\(\)/.test(
      settingsSrc
    ),
    '设置组件必须接收能力位 prop'
  )
  const ttsGroupStart = settingsSrc.indexOf('<h4>语音</h4>')
  assert(ttsGroupStart > 0, '设置页应有语音分组')
  const ttsGroup = settingsSrc.slice(ttsGroupStart, ttsGroupStart + 1200)
  assert(/v-if="!capabilities\.ttsReady"/.test(ttsGroup), 'TTS 未就绪时应有收起说明')
  assert(
    /<template v-if="capabilities\.ttsReady">[\s\S]*?draft\.voice\.enabled[\s\S]*?draft\.voice\.dailyCap/.test(
      ttsGroup
    ),
    '语音行为开关必须包在 capabilities.ttsReady 里'
  )
  const groupCardStart = settingsSrc.indexOf('群聊')
  const groupCard = settingsSrc.slice(groupCardStart, groupCardStart + 2000)
  assert(
    /<template v-if="capabilities\.ttsReady && capabilities\.qqVoiceReady">[\s\S]*?draft\.group\.voiceEnabled/.test(
      groupCard
    ),
    '群聊语音开关必须由 ttsReady + qqVoiceReady 控制'
  )
  assert(
    /capabilities\.qqVoiceReady[\s\S]*?draft\.group\.dailyVoiceCap/.test(groupCard),
    '群聊语音上限必须同样受能力位控制'
  )
  return '设置页只读能力位 ✓'
})

await r.check('C1-25', '接线 · 角色页把同一份能力位传给设置组件（不各算各的）', async () => {
  assert(
    /:capabilities="capabilities\.character"/.test(pageSrc),
    'CharacterSettings 必须接收父级推导出的能力位，避免两处判断漂移'
  )
  return ':capabilities 透传 ✓'
})

await r.check('C1-26', '可复用 · 两侧单独推导与 deriveCapabilities 组合结果一致（营销页只吃营销配置）', async () => {
  const characterInput = CHARACTER_CASES[0].input
  const marketingInput = MARKETING_CASES[0].input
  const combined = deriveCapabilities({ character: characterInput, marketing: marketingInput })
  assertDeepEq(
    deriveCharacterCapabilities(characterInput),
    combined.character,
    '角色侧单独推导必须与组合入口一致'
  )
  assertDeepEq(
    deriveMarketingCapabilities(marketingInput),
    combined.marketing,
    '营销侧单独推导必须与组合入口一致'
  )
  // 营销页不需要伪造角色状态：不传角色配置也能单独推导
  assertDeepEq(
    deriveMarketingCapabilities(marketingInput),
    { imageGen: true, videoGen: false },
    '营销页可只传模型服务商配置'
  )
  return '单独推导 = 组合推导 ✓'
})

const result = r.toJSON({
  source: 'src/character/capabilities.ts',
  ui: ['src/character/CharacterPage.vue', 'src/character/CharacterSettings.vue'],
  cases: {
    character: CHARACTER_CASES.length,
    marketing: MARKETING_CASES.length
  }
})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-capabilities.json'), result)
if (!ok) process.exit(1)
