#!/usr/bin/env node
// tools/eval/export-prompts.mjs —— P2-0 提示词快照导出（零第三方运行依赖）
//
// 做法（方案 b）：用 esbuild 把 prompts/barrel.ts（re-export 真实 prompt 函数）
// bundle 成纯 Node ESM 到 test/.tmp，再 import 调用真实函数生成快照。
// 不正则解析源码——函数怎么改都能拿到真实渲染文本，避免解析漂移。
//
// 幂等保证（快照必须可逐字节复现，否则漂移检测失效）：
//   - entries 按 id 稳定排序；JSON 固定 2 空格缩进；文件末尾单个 LF；
//   - 不写 generatedAt 之类时间字段；sha256 只对「渲染出的 prompt 文本」计算（UTF-8），
//     不含 ContextPack 等运行期对象（A 类本就无 pack 依赖）。
//
// 用法：node tools/eval/export-prompts.mjs        # 写入 tools/eval/prompts/prompt-snapshot.json
//       node tools/eval/export-prompts.mjs --check # 不写文件，与入库版逐字节比对（CI/accept 用）
//
// B 类（依赖 ContextPack）在后续批次用固定 fixture 实例化后并入本快照。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const tmpDir = join(repoRoot, 'test', '.tmp')
const bundlePath = join(tmpDir, 'prompt-snapshot-barrel.mjs')
const snapshotPath = join(here, 'prompts', 'prompt-snapshot.json')
const barrelEntry = join(here, 'prompts', 'barrel.ts')
const esbuildBin = join(
  repoRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'
)

const SCHEMA_VERSION = 1
const checkMode = process.argv.includes('--check')

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function bundle() {
  if (!existsSync(esbuildBin)) throw new Error(`未找到 esbuild CLI：${esbuildBin}（应由 vite 依赖提供）`)
  mkdirSync(tmpDir, { recursive: true })
  const res = spawnSync(
    esbuildBin,
    [
      barrelEntry,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node20',
      `--tsconfig=${join(repoRoot, 'tsconfig.node.json')}`,
      '--log-level=warning',
      `--outfile=${bundlePath}`
    ],
    { encoding: 'utf-8', shell: process.platform === 'win32', cwd: repoRoot }
  )
  if (res.status !== 0) {
    throw new Error('esbuild 打包 prompt barrel 失败：' + (res.stderr || res.stdout))
  }
}

async function collectEntries() {
  const mod = await import(pathToFileURL(bundlePath).href)
  const entries = []

  // ① marketing 注册表 9 条（A 类纯静态真源）。id 加 marketing. 前缀防跨插件冲突。
  for (const id of mod.PROMPT_IDS) {
    const resolution = mod.resolvePrompt(id, null) // null = 不应用任何覆盖，取内置默认正文
    const spec = mod.PROMPT_SPECS[id]
    entries.push({
      id: `marketing.${id}`,
      kind: 'A',
      source: 'plugins/marketing/domain/promptRegistry.ts',
      title: spec?.title ?? id,
      // 保留注册表自带 FNV 8 位 hash 作归因字段；sha256 才是本快照的漂移指纹，两者不混用
      fnvHash: resolution.hash,
      text: resolution.text,
      sha256: sha256(resolution.text)
    })
  }

  // ② work 工具箱：6 个工具变体逐个展开（不能只快照一条，否则漏漂移）
  for (const tool of mod.TOOLS) {
    const text = mod.buildToolSystemPrompt(tool)
    entries.push({
      id: `work.tool.${tool.id}`,
      kind: 'A',
      source: 'plugins/work/domain/toolManager.ts',
      title: `工具箱·${tool.label}`,
      text,
      sha256: sha256(text)
    })
  }

  // ③ work 当日总结：A 类，仅吃 date。用固定占位日期保证文本稳定（date 是参数不是易变状态）
  const summaryDate = 'YYYY-MM-DD'
  const summaryText = mod.buildSummaryPrompt(summaryDate)
  entries.push({
    id: 'work.openclaw-summary',
    kind: 'A',
    source: 'plugins/work/domain/openclawSummaryManager.ts',
    title: 'OpenClaw 当日总结',
    text: summaryText,
    sha256: sha256(summaryText)
  })

  // ④ marketing 资料分析：A 类纯函数，喂固定样例，分别快照 system 与 user 两段
  const analysis = mod.buildAnalysisMessages({ title: '样例资料', type: 'faq', content: '这是一份用于提示词快照的固定样例正文。' })
  for (const [segment, text] of [
    ['system', analysis.system],
    ['user', analysis.user]
  ]) {
    entries.push({
      id: `marketing.knowledge-analysis.${segment}`,
      kind: 'A',
      source: 'plugins/marketing/domain/knowledgeAnalysis.ts',
      title: `资料分析·${segment === 'system' ? '系统提示' : '用户消息'}`,
      text,
      sha256: sha256(text)
    })
  }

  // ⑤ marketing 提示词优化：system 段含 maxChars 入参，用固定 spec 样例锁其静态协议；
  //    同 spec 下 system/user 文本本就确定，唯一易变量是返回值里的 conversationKey（含 Date.now），
  //    它不属于 messages 文本，故这里只快照稳定的 system 段。
  //    注：scanRecognizer 的 OCR_GUARDRAILS 虽是静态常量，但该模块顶部 import 了 pdfjs/node:zlib
  //    等重型依赖，bundle 会拖入 2.8mb CJS 触发 Dynamic require，故不纳入本快照（它由 scan.accept 守护）。
  const optimizeSpec = {
    id: 'snapshot.sample',
    title: '快照样例',
    edit: 'full',
    requiredFragments: ['【固定红线】'],
    maxChars: 2000
  }
  const optimized = mod.buildOptimizeMessages(optimizeSpec, '待优化正文样例', { now: () => 0 })
  const optimizeSystem = optimized.messages.find((m) => m.role === 'system')?.content ?? ''
  entries.push({
    id: 'marketing.prompt-optimizer.system',
    kind: 'A',
    source: 'plugins/marketing/domain/promptOptimizer.ts',
    title: '提示词优化·系统提示（固定 spec 样例）',
    text: optimizeSystem,
    sha256: sha256(optimizeSystem)
  })

  // 稳定排序 + id 唯一性校验（仿 run.py 的重复 id 拒绝）
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const ids = entries.map((e) => e.id)
  const duplicated = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (duplicated.length) throw new Error(`快照 id 重复：${[...new Set(duplicated)].join(', ')}`)
  return entries
}

function buildSnapshot(entries) {
  // 整体指纹：按 id 排序后逐条拼接「id + sha256」，任一 prompt 文本变化都会改变 overallSha256
  const overallSource = entries.map((e) => `${e.id}:${e.sha256}`).join('\n')
  return {
    schemaVersion: SCHEMA_VERSION,
    overallSha256: sha256(overallSource),
    count: entries.length,
    entries
  }
}

function serialize(snapshot) {
  // 末尾单个 LF，缩进固定 2 空格；键顺序由对象插入顺序决定（已稳定排序）
  return JSON.stringify(snapshot, null, 2) + '\n'
}

async function main() {
  bundle()
  try {
    const entries = await collectEntries()
    const snapshot = buildSnapshot(entries)
    const rendered = serialize(snapshot)

    if (checkMode) {
      if (!existsSync(snapshotPath)) {
        console.error(`❌ 快照文件不存在：${snapshotPath}，请先运行 node tools/eval/export-prompts.mjs`)
        process.exit(1)
      }
      const committed = readFileSync(snapshotPath, 'utf8')
      if (committed !== rendered) {
        console.error('❌ 提示词快照已漂移：业务 prompt 有改动但未重新生成快照。')
        console.error('   确认改动预期后运行 node tools/eval/export-prompts.mjs 更新 tools/eval/prompts/prompt-snapshot.json')
        process.exit(1)
      }
      console.log(`✅ 提示词快照一致（${snapshot.count} 条，overall ${snapshot.overallSha256.slice(0, 12)}）`)
      return
    }

    mkdirSync(dirname(snapshotPath), { recursive: true })
    writeFileSync(snapshotPath, rendered, 'utf8')
    console.log(`已写入 ${snapshotPath}（${snapshot.count} 条，overallSha256=${snapshot.overallSha256.slice(0, 12)}…）`)
  } finally {
    rmSync(bundlePath, { force: true })
  }
}

main().catch((e) => {
  rmSync(bundlePath, { force: true })
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
