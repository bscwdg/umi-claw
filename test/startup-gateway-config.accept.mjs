// test/startup-gateway-config.accept.mjs —— C 小债：index.ts 拆分第四刀（OpenClaw 运行配置 / Gateway 模型）
//
// H1 getOpenClawRuntimeConfig：路径/环境变量由注入的 dataDir+nodePath 决定（HOME 指向便携、
//    PATH 前置 node 目录、LANG 等中文环境）。
// H2 resolveGatewayModelsFromConfig：无 provider → 默认模型且 multimodal null；
//    当前 provider 预设声明 image → multimodal 与 text 同源。
// H3 index 接线：只留薄包装、旧实现移出、wrapper 每次调用重读 config、行数继续下降。
// H4 文档：PLAN 记录第四刀。
//
// 用法：node test/startup-gateway-config.accept.mjs

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/startup/gatewayConfig.ts', 'c-gateway-config.mjs')).href
)
const r = new Recorder('startup-gateway-config')
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')

await r.check('H1', '运行配置：node/claw 路径、便携 HOME、PATH 前置 node 目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-gwcfg-'))
  try {
    const nodePath = join(root, 'runtime', 'node.exe')
    const out = mod.getOpenClawRuntimeConfig({ dataDir: root, nodePath })
    assertEq(out.nodePath, nodePath, 'nodePath 透传')
    assertEq(out.clawJsPath, join(root, 'openclaw', 'node_modules', 'openclaw', 'dist', 'index.js'), 'clawJsPath 精确为 spawn 入口')
    assertEq(out.cwd, join(root, 'openclaw'), 'cwd=installDir')
    assertEq(out.targetConfigDir, join(root, 'config'), 'targetConfigDir=portableHome')
    assertEq(out.env.HOME, join(root, 'config').replace(/\\/g, '/'), 'HOME 指向便携目录（posix）')
    assertEq(out.env.USERPROFILE, out.env.HOME, 'USERPROFILE 同 HOME')
    assert(out.env.PATH.startsWith(join(root, 'runtime')), 'PATH 前置 node 目录')
    assertEq(out.env.LANG, 'zh_CN.UTF-8', 'LANG')
    assertEq(out.env.PYTHONIOENCODING, 'utf-8', 'PYTHONIOENCODING')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '运行配置 ✓'
})

await r.check('H2', '模型选择：无 provider 默认；声明 image 的预设给 multimodal', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-gwmodel-'))
  try {
    const none = mod.resolveGatewayModelsFromConfig({
      activeProvider: undefined,
      providers: [],
      dataDir: root,
      presets: {}
    })
    assertEq(none.text, 'openclaw', '默认文本模型')
    assertEq(none.multimodal, null, '无预设时 multimodal null')

    const multimodal = mod.resolveGatewayModelsFromConfig({
      activeProvider: 'p1',
      providers: [{ id: 'p1', configName: 'ark', model: 'm1' }],
      dataDir: root,
      presets: { ark: { models: [{ id: 'm1', input: ['text', 'image'] }] } }
    })
    assertEq(multimodal.text, 'openclaw', 'text 仍是默认模型')
    assertEq(multimodal.multimodal, multimodal.text, 'multimodal 与 text 同源')

    const textOnly = mod.resolveGatewayModelsFromConfig({
      activeProvider: 'p1',
      providers: [{ id: 'p1', configName: 'ark', model: 'm1' }],
      dataDir: root,
      presets: { ark: { models: [{ id: 'm1', input: ['text'] }] } }
    })
    assertEq(textOnly.multimodal, null, '只声明 text 时无 multimodal')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '模型选择 ✓'
})

await r.check('H2b', '多 agent：读真实 openclaw.json，text 解析为 openclaw/<main>', () => {
  const root = mkdtempSync(join(tmpdir(), 'umi-gwmodel-agents-'))
  try {
    const configDir = join(root, 'config', '.openclaw')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'openclaw.json'),
      JSON.stringify({
        agents: {
          entries: { main: {}, feiyu: {}, work: {} },
          defaults: { systemAgent: { agentId: 'main' } }
        }
      }),
      'utf8'
    )
    const out = mod.resolveGatewayModelsFromConfig({
      activeProvider: undefined,
      providers: [],
      dataDir: root,
      presets: {}
    })
    assertEq(out.text, 'openclaw/main', '多 agent 时 text 带 agent 归属')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return '多 agent 解析 ✓'
})

await r.check('H3', 'index 接线：薄包装 + 每次调用重读 config；行数继续下降', () => {
  const index = read('electron/main/index.ts')
  assert(index.includes("from './startup/gatewayConfig'"), 'index 引入 gatewayConfig')
  assert(/function getOpenClawRuntimeConfig\(\) \{\n  return getOpenClawRuntimeConfigFrom\(\{/.test(index), '运行配置薄包装')
  assert(/function resolveGatewayModels\(\): Partial<GatewayModels> \{\n  const config = configManager\.getConfig\(\)/.test(index), '模型选择每次重读 config')
  assert(!/function resolveGatewayModels\(\): Partial<GatewayModels> \{\n  const config = configManager\.getConfig\(\)\n  \/\/ 装配逻辑抽到 gatewayModels/.test(index), '旧注释实现已移出')
  assert(!/openClawConfigPath: openClawPaths\.openClawConfig/.test(index), '旧装配逻辑在模块内')
  assert(/const \{ clawJsPath, env \} = getOpenClawRuntimeConfig\(\)/.test(index), '终端 runtime 用薄包装（不内联）')
  assert(/getRuntimeConfig: \(\) => getOpenClawRuntimeConfig\(\)/.test(index), '插件 hostOps 用薄包装（不内联）')
  const lines = index.replace(/\n$/, '').split('\n').length
  assert(lines <= 2285, `index 行数继续下降（${lines} <= 2285）`)
  return `index 第四刀（${lines} 行）✓`
})

await r.check('H4', '文档：PLAN 记录 index.ts 拆分第四刀', () => {
  const plan = read('doc/PLAN-5.0-EXTENSIBILITY.md')
  assert(/第四刀/.test(plan) && /gatewayConfig\.ts/.test(plan), 'PLAN 精确记录第四刀 + 模块名')
  const agents = read('AGENTS.md')
  assert(agents.includes('1,943 行'), 'AGENTS 行数 1,918')
  assert(agents.includes('138 套验收（ACCEPT 132') && agents.includes('133 个 `.accept.mjs`、run-all `ACCEPT` 132 项'), 'AGENTS 计数 138/132/133')
  const readme = read('README.md')
  assert(readme.includes('138 个 run-all 单元（accept×132'), 'README 计数 138/132')
  return '文档 ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-startup-gateway-config.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
