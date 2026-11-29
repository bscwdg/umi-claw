#!/usr/bin/env node
// scripts/check-vue-types.mjs —— `.vue` 类型门禁（vue-tsc + ratchet 基线）
//
// 为什么需要它：`tsc` 根本不解析 `.vue`，所以「双 typecheck 0 错」对页面脚本是盲区。
// 2026-11-29 内容中心就因此长期带着一个 ReferenceError 级 bug（引用了未定义变量）没被发现。
//
// 为什么用 ratchet 而不是「必须 0 错」：仓库里 52 条历史 `.vue` 类型错误集中在 src/views
// 等旧页面，一次性全修既容易引入行为回退，又会淹没真实改动。这里把「当前数量」写进基线，
// 只允许下降；新增或改坏会让门禁红。修复后跑 `--update` 收紧基线。
//
// 关键防线（对抗审查 B1）：**空跑必须红**。tsconfig 写坏/vue-tsc 崩溃时输出里没有
// `文件(行,列)`，如果只看「解析到几条带位置错误」就会 0=基线/更干净 → 假绿。
// 因此额外检查：进程错误、无位置诊断（TS18003 等）、解析到的文件数不得低于基线文件数。
//
// 零依赖：只用 node: 内置；调用本地 devDependency vue-tsc。

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectVueTypeErrors, evaluateUpdate, evaluateVueTypes } from './vue-types-compare.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(scriptDir, '..')
const baselinePath = join(scriptDir, 'vue-types-baseline.json')
// 允许验收指向临时 tsconfig（只用于验证「配置写坏必须红」，生产默认 tsconfig.vue.json）
const tsconfig = process.env.UMI_VUE_TSCONFIG || 'tsconfig.vue.json'
const updateMode = process.argv.includes('--update')

const bin = join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'vue-tsc.cmd' : 'vue-tsc')
if (!existsSync(bin)) {
  console.error('[vue-types] 未找到 vue-tsc（应先 npm install）')
  process.exit(2)
}
if (!existsSync(join(repoRoot, tsconfig))) {
  console.error(`[vue-types] 未找到 ${tsconfig}`)
  process.exit(2)
}

const res = spawnSync(bin, ['--noEmit', '-p', tsconfig], {
  cwd: repoRoot,
  encoding: 'utf8',
  shell: process.platform === 'win32',
  timeout: 10 * 60 * 1000
})
const raw = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
const current = collectVueTypeErrors(raw)

// 进程级失败（崩溃/超时/被信号杀）直接红：不能把「没跑完」当成「没问题」
if (res.error) {
  console.error(`[vue-types] ❌ vue-tsc 运行失败：${res.error.message}`)
  process.exit(1)
}
if (res.status !== 0 && current.files.size === 0 && current.positionless.length === 0) {
  console.error(`[vue-types] ❌ vue-tsc 以 ${res.status ?? 'signal'} 退出，且没有解析到任何错误——门禁无法确认已检查`)
  console.error(raw.split(/\r?\n/).filter(Boolean).slice(-10).join('\n'))
  process.exit(1)
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : { total: 0, files: {} }

if (updateMode) {
  const verdict = evaluateUpdate(current, baseline, process.argv)
  if (!verdict.ok) {
    console.error(`[vue-types] ❌ 拒绝写入基线：${verdict.message}`)
    process.exit(1)
  }
  const files = {}
  for (const [file, item] of [...current.files.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    files[relative(repoRoot, join(repoRoot, file)).replace(/\\/g, '/')] = item.count
  }
  writeFileSync(
    baselinePath,
    `${JSON.stringify(
      {
        note: `\`.vue\` 类型错误基线（ratchet：只准降不准升）。上调必须 --allow-raise --note "<原因>"。${
          verdict.note ? `最近一次上调理由：${verdict.note}` : ''
        }`,
        total: current.total,
        files
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  console.log(
    `[vue-types] 基线已更新：total ${baseline.total ?? 0} → ${current.total}（${Object.keys(files).length} 个文件，已检查 ${current.files.size} 个）`
  )
  if (verdict.increases?.length) console.log(`  上调明细：${verdict.increases.join('；')}`)
  process.exit(0)
}

const verdict = evaluateVueTypes(current, baseline)
if (!verdict.ok) {
  console.error(`[vue-types] ❌ ${verdict.message}`)
  for (const item of verdict.regressions ?? []) {
    console.error(`  - ${item.file}: ${item.count} > 基线 ${item.allowed}`)
    for (const sample of item.samples) console.error(`      ${sample}`)
  }
  if (verdict.reason === 'no-files' || verdict.reason === 'positionless') {
    console.error(raw.split(/\r?\n/).filter(Boolean).slice(0, 12).join('\n'))
  }
  console.error('[vue-types] 修复后如需收紧基线：node scripts/check-vue-types.mjs --update')
  process.exit(1)
}

const checked = verdict.checkedFiles > 0 ? `，已检查 ${verdict.checkedFiles} 个文件` : ''
console.log(`[vue-types] ✅ ${verdict.message}${checked}`)
