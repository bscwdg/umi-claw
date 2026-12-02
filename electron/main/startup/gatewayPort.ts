// electron/main/startup/gatewayPort.ts —— 从 OpenClaw 实例锁读实际监听端口
//
// 为什么从 index.ts 拆出：配置端口被占时 OpenClaw 会自动退让（3213→3214），安全探活
// 必须读它自己写的实例锁。锁文件格式/过滤条件（排除 gateway.state.lock、stateDir 匹配、
// PID 存活、多锁取 startTime 最新）是纯解析逻辑，值得单独测试；index 只注入 dataDir/configDir。

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface GatewayPortLookupDeps {
  /** <dataDir>/config/.openclaw；锁在 configDir/tmp/openclaw/ */
  configDir: string
  /** PID 存活判定（缺省用 process.kill(pid,0)；测试可注入） */
  isProcessAlive?: (pid: number) => boolean
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM：进程存在但无权发信号
    return (e as { code?: string } | null | undefined)?.code === 'EPERM'
  }
}

function toPosix(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * 读 OpenClaw 实际监听端口。
 *
 * 只认 hash 段无点的实例锁（`gateway.<hash>.lock`），排除 `gateway.state.lock`；
 * stateDir 必须对应当前 dataDir（防跨数据目录误读）；PID 必须存活（防残留旧锁）；
 * 多份锁取 startTime 最新。任何异常返回 undefined（不影响配置端口探活）。
 */
export function readActualGatewayPort(deps: GatewayPortLookupDeps): number | undefined {
  try {
    const lockDir = join(deps.configDir, 'tmp', 'openclaw')
    if (!existsSync(lockDir)) return undefined
    const expectedStateDir = toPosix(deps.configDir)
    const alive = deps.isProcessAlive ?? defaultIsProcessAlive
    const locks = readdirSync(lockDir)
      // 负向先行排除 gateway.state.lock（`state` 本身能匹配 [^.]+，不显式排除会漏进来）
      .filter((file) => /^gateway\.(?!state\.lock$)[^.]+\.lock$/.test(file))
      .map((file) => {
        try {
          return JSON.parse(readFileSync(join(lockDir, file), 'utf8')) as Record<string, unknown>
        } catch {
          return null
        }
      })
      .filter((lock): lock is Record<string, unknown> => Boolean(lock))
      .filter((lock) => Number(lock.pid) > 0 && Number(lock.port) > 0)
      .filter((lock) => !lock.stateDir || toPosix(String(lock.stateDir)) === expectedStateDir)
      .filter((lock) => alive(Number(lock.pid)))
      .sort((a, b) => Number(b.startTime ?? 0) - Number(a.startTime ?? 0))
    return locks.length ? Number(locks[0].port) : undefined
  } catch {
    return undefined
  }
}
