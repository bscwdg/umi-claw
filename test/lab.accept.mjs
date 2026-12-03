// test/lab.accept.mjs —— services/lab（FastAPI eval lab）验收
//
// 诚实边界（对抗审查后）：本机没有 fastapi/uvicorn/docker CLI，**服务未真实启动、镜像未 build**。
// 本验收只覆盖可离线验证的部分：
//   1) 核心逻辑（不装 fastapi）：lab_core selftest + stdlib unittest（含真实 run_eval 端到端）；
//   2) 服务契约：app.py 可编译、端点/pydantic 上限/503/异步包装/白名单；
//   3) Docker/文档：Dockerfile 静态契约、README 命令是 PowerShell 可执行的、依赖范围如实。
// 不读 workspace/（本地忽略，clean checkout 不存在）。

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const r = new Recorder('services/lab（FastAPI + Docker）：核心逻辑 / 服务契约 / 镜像与文档')

const labDir = join(repoRoot, 'services', 'lab')
const python = process.platform === 'win32' ? 'python' : 'python3'

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
    ...options
  })
}

// ── L1 文件与 Docker 契约 ──
await r.check('L1', '文件齐全；Dockerfile 非 root/HEALTHCHECK/带 tools/eval；依赖范围如实', async () => {
  for (const name of ['lab_core.py', 'app.py', '__init__.py', 'requirements.txt', 'Dockerfile', 'README.md', 'test_lab_core.py']) {
    assert(existsSync(join(labDir, name)), `缺少 ${name}`)
  }
  assert(existsSync(join(repoRoot, '.dockerignore')), '仓库根应有 .dockerignore（构建上下文是根）')
  const dockerfile = readFileSync(join(labDir, 'Dockerfile'), 'utf8')
  assert(/^FROM python:3\.13-slim/m.test(dockerfile), '固定 python:3.13-slim')
  assert(dockerfile.includes('useradd') && dockerfile.includes('USER umi'), '非 root 运行')
  assert(dockerfile.includes('HEALTHCHECK'), '有健康检查')
  assert(dockerfile.includes('COPY tools/eval'), '镜像必须带 tools/eval（评测要 golden + harness）')
  assert(dockerfile.includes('CMD ["uvicorn", "services.lab.app:app"'), '启动命令')
  const requirements = readFileSync(join(labDir, 'requirements.txt'), 'utf8')
  assert(requirements.includes('fastapi>='), 'requirements 有 fastapi 范围')
  assert(requirements.includes('uvicorn'), 'requirements 有 uvicorn')
  const dockerignore = readFileSync(join(repoRoot, '.dockerignore'), 'utf8')
  assert(dockerignore.includes('node_modules') && dockerignore.includes('data'), '.dockerignore 排除大目录')
  assert(dockerignore.includes('__pycache__') && dockerignore.includes('*.pyc'), '.dockerignore 排除 pycache')
  return '文件/Dockerfile/依赖范围/ignore ✓'
})

// ── L2 lab_core selftest：真实数据集（复用 run.py 校验）+ 命令拼装 ──
await r.check('L2', 'lab_core --selftest：发现 golden 全量用例、命令固定 mock', async () => {
  const result = run(python, ['services/lab/lab_core.py', '--selftest'])
  assertEq(result.status, 0, `selftest 失败：${result.stderr?.slice(-300)}`)
  const payload = JSON.parse(result.stdout)
  const golden = payload.datasets.find((item) => item.file === 'golden-v1.jsonl')
  assert(golden, '应发现 golden-v1.jsonl')
  // 用例数随 P2-2 扩充（60→66）：这里断言「≥60 且与文件真实条数一致」，不再写死单一数字
  assert(golden.cases >= 60, `golden-v1 应 ≥60 条（实际 ${golden.cases}）`)
  assertEq(golden.cases, 66, 'golden-v1 当前为 66 条（60 基线 + P2-2 新增 6）')
  assertEq(golden.sha256.length, 12, '数据集指纹长度 12（lab_core 按 raw-bytes 计算）')
  assert(!golden.error, '合法数据集不应有 error')
  const command = payload.command.join(' ')
  assert(command.includes('--provider mock'), '命令固定 mock')
  assert(command.includes('run.py'), '命令指向 run.py')
  return `${payload.datasets.length} 个数据集，${golden.cases} 条 ✓`
})

// ── L3 stdlib unittest：核心逻辑 + 真实 run_eval 端到端（不装 fastapi） ──
await r.check('L3', 'python -m unittest：12 项通过（含真实 mock 评测端到端）', async () => {
  const result = run(python, ['-m', 'unittest', 'services.lab.test_lab_core', '-v'])
  assertEq(result.status, 0, `unittest 失败：${(result.stderr || result.stdout)?.slice(-600)}`)
  assert(/Ran 12 tests/.test(result.stderr), `应跑 12 个测试（实际 ${result.stderr?.slice(-200)}）`)
  assert(/OK/.test(result.stderr), 'unittest 应 OK')
  return '12/12 ✓'
})

// ── L4 app.py 语法/契约：端点 + 健康 503 + 白名单 + 异步包装 ──
await r.check('L4', 'app.py 可编译；端点/健康 503/白名单/演示脚本齐全', async () => {
  const compiled = run(python, ['-m', 'py_compile', 'services/lab/app.py'])
  assertEq(compiled.status, 0, `app.py 编译失败：${compiled.stderr?.slice(-300)}`)
  const app = readFileSync(join(labDir, 'app.py'), 'utf8')
  for (const endpoint of ['/health', '/api/v1/datasets', '/api/v1/eval/run', '/api/v1/demo']) {
    assert(app.includes(endpoint), `缺少端点 ${endpoint}`)
  }
  assert(app.includes('JSONResponse(status_code=503'), '没有可用数据时 /health 必须 503')
  assert(app.includes('asyncio.to_thread'), '同步评测不能阻塞事件循环')
  assert(app.includes('HTTPException'), '错误转 HTTP 状态码')
  assert(app.includes('command_hint'), '返回可复现命令')
  assert(app.includes('评测失败（内部错误'), '500 不泄漏内部路径/stdout')
  const core = readFileSync(join(labDir, 'lab_core.py'), 'utf8')
  for (const key of ['success_rate', 'ci', 'dataset_sha256', 'p95_ms', 'by_cat']) {
    assert(core.includes(key), `报告白名单包含 ${key}`)
  }
  assert(core.includes('report 缺少 results') || core.includes('缺少 results 数组'), 'results 缺失必须报错')
  assert(core.includes('lab 服务只允许 provider=mock'), '拒绝真实 provider')
  return '4 端点 + 503 + 白名单 + 异步包装 ✓'
})

// ── L5 README 可执行命令（PowerShell）+ Docker 环境如实 ──
await r.check('L5', 'README 命令 PowerShell 可执行；Docker 环境如实', async () => {
  const readme = readFileSync(join(labDir, 'README.md'), 'utf8')
  assert(readme.includes('uvicorn services.lab.app:app'), 'README 有启动命令')
  assert(readme.includes('docker build -f services/lab/Dockerfile'), 'README 有 build 命令')
  assert(readme.includes('python -m unittest services.lab.test_lab_core'), 'README 有测试命令')
  assert(readme.includes('Invoke-RestMethod'), 'POST 示例用 PowerShell 原生命令（curl -d 在 PowerShell 会报错）')
  assert(readme.includes('127.0.0.1:8010:8010'), 'Docker 只绑回环（无认证，不能暴露 0.0.0.0）')
  assert(!/curl[^\n]*-d\s+"/.test(readme), 'README 不应出现 PowerShell 里非法的 curl -d "..." 写法')
  assert(readme.includes('未在本机 build'), 'README 如实写 Docker 未 build/未运行')
  assert(readme.includes('只跑 mock'), 'README 如实写 provider 边界')
  const docker = spawnSync('docker', ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const dockerAvailable = docker.status === 0
  return dockerAvailable ? 'docker CLI 可用（镜像仍未 build）' : '无 docker CLI：镜像未 build，如实登记'
})

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-lab.json'), result)
console.log('结果已写入 test/accept-result-lab.json')
process.exit(ok ? 0 : 1)
