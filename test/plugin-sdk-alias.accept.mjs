// test/plugin-sdk-alias.accept.mjs —— A2：插件 SDK 统一入口 `@umi/plugin-sdk/*`
//
// A1 插件/template 源码：0 处相对 `plugin-sdk/src`；所有 SDK 引用走允许的 subpath；
// A2 plugin-sdk/package.json exports 精确（子路径存在、无通配、无副作用入口）；
// A3 tsconfig(node/web) + electron-vite alias 都包含 `@umi/plugin-sdk`；
// A4 构建期解析：esbuild 用 tsconfig paths 把 `@umi/plugin-sdk/public` 打成可运行模块；
// A5 第三方注入契约：SDK 运行期静态打进插件包（manifest.apiVersion 管兼容），文档写明；
// A6 ratchet：boundary 的 pluginSdkLegacy=0（相对引用回归会红）。
//
// 用法：node test/plugin-sdk-alias.accept.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  repoRoot,
  writeJson
} from './_lib.mjs'
import {
  findPluginSdkLegacyRefs,
  moduleReferences
} from '../scripts/check-boundaries.mjs'
import { bundleThirdPartyMain, cleanupStaging } from '../scripts/plugin-sdk-bundle.mjs'

const r = new Recorder('plugin-sdk-alias')
const SDK_ENTRY = join(repoRoot, 'plugin-sdk')
const ALLOWED = [
  'public',
  'official',
  'official-errors',
  'official-gateway',
  'official-context',
  'official-knowledge',
  'official-import',
  'official-db',
  'official-host',
  'client',
  'client-official',
  'testing'
]

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(abs, out)
    else if (/\.(ts|vue|mjs)$/.test(entry.name)) out.push(abs)
  }
  return out
}

await r.check('A1', '插件/template 源码：0 处相对 plugin-sdk/src，SDK 引用全走允许 subpath', () => {
  const legacy = findPluginSdkLegacyRefs()
  assertDeepEq(legacy, [], 'boundary 扫描 0 处相对引用')
  let sdkRefs = 0
  for (const dir of ['plugins', 'templates']) {
    for (const abs of walkFiles(join(repoRoot, dir))) {
      const rel = abs.replace(repoRoot + '\\', '').replace(/\\/g, '/')
      for (const ref of moduleReferences(readFileSync(abs, 'utf8'))) {
        if (!ref.spec.startsWith('@umi/plugin-sdk/')) continue
        sdkRefs += 1
        const sub = ref.spec.slice('@umi/plugin-sdk/'.length)
        assert(ALLOWED.includes(sub), `${rel}:${ref.line} 允许的 SDK subpath：${ref.spec}`)
      }
    }
  }
  assert(sdkRefs >= 100, `SDK 引用数量异常（${sdkRefs}）`)
  return `扫描 ${sdkRefs} 处 SDK 引用 ✓`
})

await r.check('A2', 'plugin-sdk/package.json exports：子路径齐全、无通配、入口文件存在', () => {
  const pkg = JSON.parse(readFileSync(join(SDK_ENTRY, 'package.json'), 'utf8'))
  assertEq(pkg.name, '@umi/plugin-sdk', '包名')
  const exportsMap = pkg.exports ?? {}
  for (const sub of ALLOWED) {
    const target = exportsMap[`./${sub}`]
    assert(typeof target === 'string', `exports 有 ./${sub}`)
    assert(existsSync(join(SDK_ENTRY, target)), `exports 目标存在：${target}`)
  }
  const keys = Object.keys(exportsMap)
  assertEq(keys.length, ALLOWED.length, 'exports 无多余子路径')
  assert(!keys.some((key) => key.includes('*')), 'exports 无通配（防止任意文件直达）')
  assert(!exportsMap['.'], '无根入口（必须显式选 public/official/client）')
  return 'exports 契约 ✓'
})

await r.check('A3', 'tsconfig(node/web) 与 electron-vite(main/renderer) 均有 SDK alias', () => {
  for (const file of ['tsconfig.node.json', 'tsconfig.web.json']) {
    const json = JSON.parse(readFileSync(join(repoRoot, file), 'utf8'))
    assertDeepEq(json.compilerOptions?.paths?.['@umi/plugin-sdk/*'], ['plugin-sdk/src/*'], `${file} paths`)
    assertEq(json.compilerOptions?.baseUrl, '.', `${file} baseUrl`)
  }
  const vite = readFileSync(join(repoRoot, 'electron.vite.config.ts'), 'utf8')
  assert(/const sdkAlias = \{\s*'@umi\/plugin-sdk': resolve\(__dirname, 'plugin-sdk\/src'\)\s*\}/.test(vite), 'sdkAlias 目标精确指向 plugin-sdk/src')
  assert(existsSync(join(repoRoot, 'plugin-sdk', 'src', 'public.ts')), 'alias 目标目录存在 public.ts')
  assert(/main: \{[\s\S]{0,160}alias: sdkAlias/.test(vite), 'main 配 alias')
  assert(/renderer: \{[\s\S]{0,400}\.\.\.sdkAlias/.test(vite), 'renderer 配 alias')
  return 'alias 配置 ✓'
})

await r.check('A4', '构建期解析：esbuild(tsconfig paths) 把 @umi/plugin-sdk/public 打成可运行模块', async () => {
  const dir = join(repoRoot, 'test', '.tmp')
  mkdirSync(dir, { recursive: true })
  const probe = join(dir, 'sdk-alias-entry.ts')
  writeFileSync(
    probe,
    [
      "import { definePlugin } from '@umi/plugin-sdk/public'",
      'export const plugin = definePlugin({ activate: () => undefined })',
      'export const activated = typeof plugin.activate'
    ].join('\n'),
    'utf8'
  )
  try {
    const out = bundleEntry('test/.tmp/sdk-alias-entry.ts', 'sdk-alias-entry.mjs')
    const mod = await import(pathToFileURL(out).href)
    assertEq(mod.activated, 'function', 'definePlugin 可运行')
    assertEq(typeof mod.plugin.activate, 'function', 'activate 透出')
  } finally {
    rmSync(probe, { force: true })
  }

  // official-* 入口也要能构建期解析（不运行；electron 由宿主提供）
  const officialProbe = join(dir, 'sdk-alias-official.ts')
  writeFileSync(officialProbe, "import { definePlugin } from '@umi/plugin-sdk/official'\nexport const x = definePlugin\n", 'utf8')
  try {
    const out = bundleEntry('test/.tmp/sdk-alias-official.ts', 'sdk-alias-official.mjs', { externals: ['electron'] })
    assert(existsSync(out), 'official 入口可打包')
  } finally {
    rmSync(officialProbe, { force: true })
  }
  return 'esbuild alias ✓'
})

await r.check('A5', '第三方 pack 构建期把 public SDK 静态打进 main.js；official 拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-alias-pack-'))
  let staging = null
  try {
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', version: '1.0.0' }), 'utf8')
    writeFileSync(
      join(dir, 'main.js'),
      "const { definePlugin } = require('@umi/plugin-sdk/public')\nmodule.exports = definePlugin({ activate() { return 'ok' } })\n",
      'utf8'
    )
    const result = await bundleThirdPartyMain(dir)
    staging = result.dir
    assertEq(result.bundled, true, 'public SDK 被 bundle')
    const output = readFileSync(join(result.dir, 'main.js'), 'utf8')
    assert(!output.includes('@umi/plugin-sdk'), '打包产物无 bare SDK 引用')
    const mod = await import(pathToFileURL(join(result.dir, 'main.js')).href)
    const plugin = mod.default ?? mod
    assertEq(typeof plugin.activate, 'function', '打包后插件可加载')
    assertEq(plugin.activate(), 'ok', 'activate 可运行')

    // official 是宿主内置面，第三方 pack 必须拒绝
    writeFileSync(
      join(dir, 'main.js'),
      "const { definePlugin } = require('@umi/plugin-sdk/official')\nmodule.exports = definePlugin({ activate() {} })\n",
      'utf8'
    )
    let rejected = null
    try {
      await bundleThirdPartyMain(dir)
    } catch (error) {
      rejected = error
    }
    assert(rejected && /只允许 @umi\/plugin-sdk\/public/.test(rejected.message), 'official 被 pack 拒绝')

    const docs = readFileSync(join(repoRoot, 'doc/PLUGIN-API.md'), 'utf8')
    assert(/pack/.test(docs) && /@umi\/plugin-sdk\/public/.test(docs), '文档写明 pack SDK 契约')
    assert(!/SDK 不随包/.test(docs), '旧「SDK 不随包」口径已删除')
  } finally {
    cleanupStaging(staging)
    rmSync(dir, { recursive: true, force: true })
  }
  return 'pack SDK 契约 ✓'
})

await r.check('A6', 'ratchet：boundary baseline pluginSdkLegacy=0 且脚本输出包含该计数', () => {
  const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts/boundary-baseline.json'), 'utf8'))
  assertEq(baseline.pluginSdkLegacy, 0, 'baseline pluginSdkLegacy=0')
  const script = readFileSync(join(repoRoot, 'scripts/check-boundaries.mjs'), 'utf8')
  assert(/findPluginSdkLegacyRefs/.test(script), '脚本含 SDK legacy 扫描')
  assert(/pluginSdkLegacy=\$\{current\.pluginSdkLegacy\}/.test(script), '输出含 pluginSdkLegacy')
  return 'ratchet ✓'
})

const result = r.toJSON()
writeJson(`${process.cwd()}/test/accept-result-plugin-sdk-alias.json`, result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
