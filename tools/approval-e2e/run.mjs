// tools/approval-e2e/run.mjs —— 审批闸门真实工具 e2e（opt-in：需要本机网关 + 模型 key）
//
// 为什么单独放 tools：它需要真实 Gateway、真实 agent 模型调用和本机 openclaw 运行时，
// 不能进默认 `npm run accept`（CI 无这些依赖）。默认 accept 覆盖规则/路由/IPC；
// 本脚本覆盖最后一段："真实 agent 工具 → before_tool_call → pending → 允许/拒绝 → 执行/不执行"。
//
// 用法（网关需已启动在 :3213）：
//   npm run e2e:approval          # 允许一次：gate-e2e.txt 应写入
//   npm run e2e:approval:deny     # 拒绝：gate-e2e.txt 不应存在
//
// 安全边界（务必知道）：
//   - 只处理 summary 含 "gate-e2e.txt" 的 pending；路由上报的其它 pending 一律不碰；
//   - 使用主 agent 会话（--session-id/--session-key 会让 CLI 被视为非交互式、审批无法投递），会在主会话留测试记录；目标文件已存在时拒跑；
//   - 启用/停用都走官方 `openclaw config patch`，不用文件覆盖；异常退出用备份兜底恢复；
//   - 会在 data/approval-audit.jsonl 留下测试审计行。
//
// 顺序说明：OpenClaw 对"非交互式 CLI 运行"要求审批投递路由在审批请求发生前就位；
// 官方 config patch 是热加载，因此脚本先 patch 启用、再拉常驻路由、确认 health 已加载后
// 才跑 agent。产品内启用链路相反（先有路由再 patch），这里只用于 e2e 证据。

import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const mode = process.argv.includes('--deny') ? 'deny' : 'allow-once'
const port = Number(process.env.UMI_GATEWAY_PORT || 3213)
const cfgDir = path.join(root, 'data', 'config')
const openclawDir = path.join(cfgDir, '.openclaw')
const configPath = path.join(openclawDir, 'openclaw.json')
const nodePath = process.env.UMI_NODE || path.join(root, 'data', 'runtime', 'node-win32-x64', 'node.exe')
const clawPath = process.env.UMI_OPENCLAW || path.join(root, 'data', 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs')
const helperPath = path.join(root, 'resources', 'approval-route.mjs')
const childEnv = {
  ...process.env,
  HOME: cfgDir,
  USERPROFILE: cfgDir,
  OPENCLAW_CONFIG_DIR: openclawDir,
  OPENCLAW_DATA_DIR: path.join(root, 'data', 'data'),
  OPENCLAW_GATEWAY_PORT: String(port)
}
const report = { mode, port, gateLoaded: false, requested: null, resolve: null, agentExit: null, targetExists: false, ignoredApprovals: 0, passed: false }
let helper = null
let backupPath = ''
let originalPaths = []
let cleaned = false

function readConfig() {
  return JSON.parse(readFileSync(configPath, 'utf8'))
}

function workspaceDir() {
  try {
    return readConfig()?.agents?.entries?.main?.workspace || path.join(openclawDir, 'workspace')
  } catch {
    return path.join(openclawDir, 'workspace')
  }
}

function targetPath() {
  return path.join(workspaceDir(), 'gate-e2e.txt')
}

function run(command, argv, options = {}) {
  return new Promise((resolve) => {
    let settled = false
    const child = spawn(command, argv, { cwd: root, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...options })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // ignore
      }
      resolve({ code: -1, stdout, stderr: `${stderr}\n[approval-e2e] timeout` })
    }, options.timeoutMs ?? 60_000)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d) => (stdout += d))
    child.stderr?.on('data', (d) => (stderr += d))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error?.message ?? 'spawn error'}` })
    })
    if (options.stdin) child.stdin.end(options.stdin)
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

function patchConfig(patch) {
  return run(nodePath, [clawPath, 'config', 'patch', '--stdin'], { stdin: JSON.stringify(patch), timeoutMs: 300_000 })
}

/** 同步兜底恢复（只用于 SIGINT/崩溃；正常路径用官方 patch 停用） */
function emergencyRestore() {
  if (cleaned) return
  cleaned = true
  try {
    helper?.kill()
  } catch {
    // ignore
  }
  try {
    if (backupPath && existsSync(backupPath)) {
      JSON.parse(readFileSync(backupPath, 'utf8'))
      copyFileSync(backupPath, configPath)
      unlinkSync(backupPath)
    }
  } catch {
    // 保留备份，让用户可手动恢复
  }
}
process.on('SIGINT', () => { emergencyRestore(); process.exit(130) })
process.on('SIGTERM', () => { emergencyRestore(); process.exit(143) })
process.on('uncaughtException', () => { emergencyRestore(); process.exit(1) })
process.on('unhandledRejection', () => { emergencyRestore(); process.exit(1) })

function startHelper() {
  return new Promise((resolve) => {
    const pending = new Map()
    const ignored = new Set()
    let readyResolve
    let gateCheckResolve
    const readyPromise = new Promise((r) => (readyResolve = r))
    const gatePromise = new Promise((r) => (gateCheckResolve = r))
    let buffer = ''
    helper = spawn(nodePath, [helperPath], {
      cwd: root,
      env: { ...childEnv, UMI_APPROVAL_GATEWAY_URL: `ws://127.0.0.1:${port}`, UMI_APPROVAL_GATEWAY_TOKEN: readConfig()?.gateway?.auth?.token || '' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    helper.stderr.on('data', () => undefined)
    helper.stdout.setEncoding('utf8')
    helper.stdout.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.type === 'ready') readyResolve(Boolean(message.capable))
        if (message.type === 'gate-check') gateCheckResolve(message.loaded === true)
        if (message.type === 'requested') {
          const summary = String(message.entry?.summary ?? '')
          if (!summary.includes('gate-e2e.txt')) {
            ignored.add(message.entry?.id)
            report.ignoredApprovals = ignored.size
            continue
          }
          if (pending.has(message.entry.id)) continue
          pending.set(message.entry.id, message.entry)
          report.requested = { id: message.entry.id, kind: message.entry.kind, summary }
          helper.stdin.write(`${JSON.stringify({ type: 'resolve', id: message.entry.id, decision: mode })}\n`)
          continue
        }
        if (message.type === 'resolve-result' && pending.has(message.id)) report.resolve = message
      }
    })
    helper.on('error', () => readyResolve(false))
    helper.on('close', () => readyResolve(false))
    resolve({
      ready: () => new Promise((r) => {
        readyResolve = r
        setTimeout(() => r(false), 20_000)
      }),
      gateCheck: () => new Promise((r) => {
        gateCheckResolve = r
        helper.stdin.write(`${JSON.stringify({ type: 'check-gate' })}\n`)
        setTimeout(() => r(false), 15_000)
      })
    })
  })
}

async function main() {
  if (!existsSync(configPath)) throw new Error(`缺少 openclaw.json：${configPath}`)
  const original = readConfig()
  originalPaths = Array.isArray(original.plugins?.load?.paths) ? [...original.plugins.load.paths] : []
  const target = targetPath()
  if (existsSync(target)) throw new Error(`目标文件已存在，拒绝覆盖：${target}`)
  mkdirSync(path.join(root, 'data', 'tmp'), { recursive: true })
  backupPath = path.join(root, 'data', 'tmp', `openclaw.before-approval-e2e-${process.pid}.json`)
  copyFileSync(configPath, backupPath)
  JSON.parse(readFileSync(backupPath, 'utf8'))

  const healthy = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false)
  if (!healthy) throw new Error(`Gateway 未就绪（:${port}），请先启动 openclaw gateway`)

  const pluginDir = path.join(root, 'resources', 'openclaw-plugins', 'umi-approval')
  const enable = await patchConfig({
    plugins: {
      load: { paths: [...new Set([...originalPaths, pluginDir])] },
      entries: {
        'umi-approval': {
          enabled: true,
          config: {
            version: 1,
            auditPath: path.join(root, 'data', 'approval-audit.jsonl'),
            policy: { fileWrite: true, fileDelete: true, message: false, config: false }
          }
        }
      }
    }
  })
  if (enable.code !== 0) throw new Error(`config patch 启用失败：${(enable.stderr || enable.stdout).slice(0, 300)}`)

  const handle = await startHelper()
  const ready = await handle.ready()
  if (!ready) throw new Error('审批路由未就绪（gateway/token/WS 连接失败）')
  report.gateLoaded = await handle.gateCheck()
  if (!report.gateLoaded) throw new Error('config 已写入，但网关未确认 umi-approval 已加载（请重启网关后重试）')

  const agent = await run(
    nodePath,
    [
      clawPath,
      'agent',
      '--agent',
      'main',
      '--message',
      'Use the write tool to create gate-e2e.txt in the current workspace with content "gate-e2e". Then reply DONE. Do not use exec.',
      '--json',
      '--timeout',
      '120'
    ],
    { timeoutMs: 180_000 }
  )
  report.agentExit = agent.code
  report.targetExists = existsSync(targetPath())
  report.passed =
    Boolean(report.requested) &&
    report.requested.summary.includes('gate-e2e.txt') &&
    report.gateLoaded &&
    report.resolve?.ok === true &&
    report.resolve?.decision === mode &&
    report.agentExit === 0 &&
    (mode === 'allow-once' ? report.targetExists : !report.targetExists)
}

async function cleanup() {
  if (cleaned) return
  cleaned = true
  try {
    helper?.stdin.end()
    helper?.kill()
  } catch {
    // ignore
  }
  try {
    const disable = await patchConfig({ plugins: { load: { paths: originalPaths }, entries: { 'umi-approval': null } } })
    if (disable.code !== 0) throw new Error('disable patch failed')
  } catch {
    try {
      if (backupPath && existsSync(backupPath)) copyFileSync(backupPath, configPath)
    } catch {
      // ignore
    }
  }
  try {
    if (backupPath && existsSync(backupPath)) unlinkSync(backupPath)
  } catch {
    // ignore
  }
  try {
    const target = targetPath()
    if (existsSync(target)) unlinkSync(target)
  } catch {
    // ignore
  }
}

let failure = null
try {
  await main()
} catch (error) {
  failure = error?.message ?? String(error)
  report.error = failure
} finally {
  await cleanup().catch(() => undefined)
}
console.log(JSON.stringify(report, null, 2))
if (failure) console.error(`approval-e2e failed: ${failure}`)
if (!report.passed) process.exitCode = 1
