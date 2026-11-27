// scripts/eval.mjs —— 跨平台拉起 tools/eval/run.py
//
// 为什么要有这层：npm script 不能做"python 还是 python3"的候选探测，
// 而 macOS/Ubuntu 通常只有 python3，直接写 `python` 会在非 Windows 直接失败。
// 这里只做探测 + 透传，不接管参数解析。

import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']

let python = null
for (const cmd of candidates) {
  const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' })
  if (!probe.error && probe.status === 0 && String(probe.stdout).trim().startsWith('3')) {
    python = cmd
    break
  }
}

if (!python) {
  console.error('❌ 需要 python 3.10+ 才能跑 npm run eval（CI 的 windows/ubuntu/macos runner 均自带）')
  process.exit(2)
}

const result = spawnSync(python, [join(repoRoot, 'tools', 'eval', 'run.py'), ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
})
process.exit(result.status ?? 1)
