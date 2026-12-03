// scripts/precommit.mjs —— 本地提交前快速门禁（git pre-commit 钩子的实现）
//
// 为什么要有：AGENTS §12.1 要求「每个 commit 前自测」，但全量 accept 要 40–50 分钟，
// 不适合每次提交；而 typecheck / boundary / style-tokens 这三类门禁只要约 30 秒，
// 且正是 CI 最常红的原因。把它放提交前，省掉「推上去 CI 才红、再回来修」的往返。
//
// 折中口径（重要）：只改了文档（*.md / doc/**）时**跳过**，避免改一行注释也等 30 秒。
// 只有暂存区里出现代码/配置/测试文件时才跑门禁。
//
// 用法：
//   node scripts/precommit.mjs          # 钩子调用
//   node scripts/precommit.mjs --all    # 忽略「只改文档」跳过逻辑，强制全跑
//   git commit --no-verify              # 紧急时跳过钩子（CI 仍会兜底）
//
// 注意：本脚本只做「快速门禁」，不跑 accept 套件（那由 §12.1 人工自测与 CI verify job 兜底）。

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const forceAll = process.argv.includes('--all')

/** 触发门禁的文件：代码/配置/测试/资源脚本（文档不在内） */
const CODE_PREFIXES = [
  'electron/',
  'src/',
  'plugins/',
  'plugin-sdk/',
  'scripts/',
  'test/',
  'resources/',
  'templates/',
  '.github/',
  '.githooks/' // 钩子自身改动也要跑门禁，否则改坏钩子不会被发现
]
const CODE_ROOT_FILES = ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json']
// 含 yml/yaml：`.github/workflows/*` 这类配置文件改动也算「要过门禁的改动」（否则 .github/ 前缀形同虚设）
const CODE_EXT = /\.(ts|tsx|vue|mjs|cjs|js|json|yml|yaml)$/i

/**
 * 取暂存区文件名。默认不走 shell（否则 Node 24+ 每次提交都打 DEP0190 警告），
 * 只有 git 不是可直接执行的 .exe（如 .cmd 包装器）时才回退 shell:true。
 */
function gitStagedNameOnly() {
  const args = ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--diff-filter=ACMRD']
  const direct = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  if (!direct.error) return direct
  return spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', shell: true })
}

function stagedFiles() {
  // -c core.quotepath=false：否则非 ASCII 路径会被 git 转义成 "\344\270\255..."，
  // 与 CODE_EXT/前缀匹配全失配 → 中文文件名的代码改动会被**静默漏跑**（审查实测）。
  // 含 D（删除）：只删文件也可能弄坏引用，不能因为「没有新增文件」就跳过门禁。
  const res = gitStagedNameOnly()
  if (res.status !== 0) return []
  return String(res.stdout || '')
    .split('\n')
    .map((line) => line.trim().replace(/\\/g, '/'))
    .filter(Boolean)
}

function isCodeFile(file) {
  if (CODE_ROOT_FILES.includes(file)) return true
  if (CODE_PREFIXES.some((prefix) => file.startsWith(prefix))) {
    // 这些目录下的 .md/.sql 等不算代码改动（避免只是改注释/迁移说明也跑）
    return CODE_EXT.test(file) || file.endsWith('.sql')
  }
  return CODE_EXT.test(file) && !file.startsWith('doc/')
}

const steps = [
  ['typecheck:node', [join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.node.json', '--noEmit', '--composite', 'false']],
  ['typecheck:web', [join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.web.json', '--noEmit', '--composite', 'false']],
  ['boundary', [join(repoRoot, 'scripts', 'check-boundaries.mjs')]],
  ['style-tokens', [join(repoRoot, 'scripts', 'check-style-tokens.mjs')]]
]

function runStep([name, args]) {
  const started = Date.now()
  const res = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    stdio: 'inherit'
  })
  const ms = Date.now() - started
  if (res.status !== 0) {
    console.error(`\n✗ pre-commit: ${name} 失败（${(ms / 1000).toFixed(1)}s）`)
    return false
  }
  console.log(`✓ pre-commit: ${name} 通过（${(ms / 1000).toFixed(1)}s）`)
  return true
}

function main() {
  const files = stagedFiles()
  const codeFiles = files.filter(isCodeFile)

  if (!forceAll && codeFiles.length === 0) {
    console.log(`pre-commit: 暂存区无代码改动（${files.length} 个文件，均为文档/数据），跳过门禁。`)
    return 0
  }

  // tsc / 门禁脚本缺失时不能假装通过：直接提醒并放行到 CI（fail-open 仅针对「缺工具」）
  if (!existsSync(steps[0][1][0])) {
    console.warn('pre-commit: 未找到本地 typescript（可能未 npm ci），跳过门禁；本机自测请手动跑 npm run typecheck:node 等。')
    return 0
  }

  console.log(`pre-commit: 检测到 ${codeFiles.length} 个代码改动，开始快速门禁（约 30s）…`)
  const total = Date.now()
  for (const step of steps) {
    if (!runStep(step)) {
      console.error(
        '\n提交已被 pre-commit 拦截。修复后重试；如确需跳过（CI 仍会兜底）用：git commit --no-verify'
      )
      return 1
    }
  }
  console.log(`pre-commit: 全部通过（${((Date.now() - total) / 1000).toFixed(1)}s）`)
  return 0
}

// 用 exitCode 而不是 process.exit()：后者会抢在 Node 的告警/DEP0190 输出 flush 之前退出
process.exitCode = main()
