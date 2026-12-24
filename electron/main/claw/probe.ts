// electron/main/claw/probe.ts —— 网关就绪/端口探活
//
// 为什么独立：就绪判定是「进程在 ≠ 能开网页」这条结论的唯一来源（实测 spawn 后
// 加载插件/渠道可达数分钟），而它只是几个短超时的 TCP/HTTP 探测，与 ClawManager
// 的状态管理无关；拆出来后可以脱离 electron 直接测端口行为。

import { execFile } from 'child_process'
import { get as httpGet } from 'node:http'
import { connect as netConnect } from 'node:net'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/** 端口当前被哪个 PID 监听（复用前身份校验，避免 pid 复用误认/误杀） */
export async function findPidListeningOnPort(port: number): Promise<number | undefined> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true })
      for (const line of stdout.split('\n')) {
        if (!/LISTENING/i.test(line)) continue
        const cols = line.trim().split(/\s+/)
        const local = cols[1] ?? ''
        const pid = Number(cols[cols.length - 1])
        if (!local.endsWith(`:${port}`)) continue
        if (Number.isFinite(pid) && pid > 0) return pid
      }
      return undefined
    }
    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      windowsHide: true
    })
    const pid = Number(stdout.split('\n').find((v) => v.trim()))
    return Number.isFinite(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/** TCP 端口是否已监听（HTTP 服务在听、但 /ready 还没就绪 → 插件/渠道加载中） */
export function probePortOpen(port: number, timeoutMs = 800): Promise<boolean> {
  const target = Number(port) || 3213
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const socket = netConnect({ host: '127.0.0.1', port: target })
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => {
        socket.destroy()
        done(true)
      })
      socket.once('timeout', () => {
        socket.destroy()
        done(false)
      })
      socket.once('error', () => done(false))
    } catch {
      done(false)
    }
  })
}

function fetchPathStatusOk(port: number, path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const req = httpGet({ host: '127.0.0.1', port, path, timeout: timeoutMs }, (res) => {
        res.resume()
        done(res.statusCode === 200)
      })
      req.on('timeout', () => {
        req.destroy()
        done(false)
      })
      req.on('error', () => done(false))
    } catch {
      done(false)
    }
  })
}

/**
 * 探测网关进程/HTTP 是否存活（`GET /health` 200，上游响应 `status: "live"`）。
 *
 * 注意：/health 是官方 liveness 探针，不是就绪探针——OpenClaw 在 http.bound 后就会
 * 返回 200，而 plugins.runtime-post-bind（插件物化/渠道加载）可能还要数分钟。
 * 判「网关是否可以正常提供模型/对话能力」必须用下面的 fetchReadyOk（/ready）。
 */
export function fetchHealthOk(port: number, timeoutMs = 1500): Promise<boolean> {
  return fetchPathStatusOk(port, '/health', timeoutMs)
}

/**
 * 探测网关是否真正就绪（`GET /ready` 200）。
 * 核心就绪语义（coreReady，不含渠道健康）。
 *
 * 官方探针契约（gateway-prewarm.ts createReadinessChecker / handleGatewayProbeRequest）：
 * - `coreReady === true` 表示启动阶段完成、非 draining、状态库/agent 库准入通过、
 *   `chat.send` 可接受（即核心模型/对话可用）；`ready` 则额外叠加渠道健康门。
 * - HTTP 状态取 `ready ? 200 : 503`：插件还在物化时返回 503 `{ ready:false, coreReady:false }`；
 *   核心已就绪但某渠道登出/断网超宽限时返回 **503 `{ ready:false, coreReady:true, failing:[...] }`**。
 *   若只认 200，任一渠道异常都会让核心可对话的网关永久 `ready=false`。
 * - 判定口径：`200` → true（含未提供 getReadiness 的上游回退 `200 {"ok":true,"status":"ready"}`）；
 *   `503` → 读有上限（64KB）的 JSON 体，严格 `coreReady === true` 才 true；其余状态码/异常 → false。
 * - `timeoutMs` 是整次探测的总墙钟预算（含建连、首字节与 503 读体全程）：额外挂墙钟定时器到点销毁请求，
 *   防止慢速 trickle 字节不断刷新 socket 空闲超时把单次探测拖长数倍；定时器 unref 并在 `done` 清理。
 */
export function fetchReadyOk(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let wallTimer: ReturnType<typeof setTimeout> | undefined
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (wallTimer) clearTimeout(wallTimer)
      resolve(ok)
    }
    try {
      const req = httpGet({ host: '127.0.0.1', port, path: '/ready', timeout: timeoutMs }, (res) => {
        const status = res.statusCode ?? 0
        if (status === 200) {
          res.resume()
          done(true)
          return
        }
        if (status !== 503) {
          res.resume()
          done(false)
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          total += buf.length
          if (total > 64 * 1024) {
            res.destroy()
            done(false)
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              coreReady?: unknown
            } | null
            done(parsed !== null && parsed.coreReady === true)
          } catch {
            done(false)
          }
        })
        res.on('error', () => done(false))
      })
      wallTimer = setTimeout(() => {
        try {
          req.destroy()
        } catch {
          /* ignore */
        }
        done(false)
      }, timeoutMs)
      wallTimer.unref?.()
      req.on('timeout', () => {
        req.destroy()
        done(false)
      })
      req.on('error', () => done(false))
    } catch {
      done(false)
    }
  })
}
