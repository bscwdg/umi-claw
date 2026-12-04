// electron/main/startup/userData.ts —— 启动期 userData/sessionData 定向（便携/安装/探针/dev）
//
// 为什么从 index.ts 拆出：四种形态的路径决策（便携、普通安装、E2E 探针、开发）纯靠 app 对象，
// 放在启动编排里既难读也无法在纯 Node 验证。拆成显式 deps 后，测试直接断言决策与 setPath 调用，
// index 只留一行注入。顺序要求不变：必须在 requestSingleInstanceLock 之前执行（锁按 userData 生效）。

import { join } from 'node:path'

export interface UserDataPathDeps {
  isPackaged: boolean
  /** dirname(app.getPath('exe')) */
  exeDir: string
  /** app.getPath('appData') */
  appData: string
  exists(path: string): boolean
  /** __dirname（dev 形态的仓库内 fallback 基点） */
  dirname: string
  env: Record<string, string | undefined>
  setPath(kind: 'userData' | 'sessionData', value: string): void
}

export interface UserDataPathDecision {
  portable: boolean
  probe: boolean
  userData: string
}

/**
 * 计算并应用 userData/sessionData。
 *
 * - 打包 + exe 旁有 `data/`：便携模式，用户数据跟随 exe（换机器数据完整）；
 * - 打包其它：`%APPDATA%/UmiClaw`（NSIS 更新清安装目录，不能放里面）；
 * - 开发 + 探针 env：独立 userData（避免和运行中的 dev 实例抢单实例锁）；
 *   优先级 CLAW_DATA_DIR > 仓库 `.probe-user-data/user-data`；
 * - 开发其它：仓库 `.dev-user-data`。
 */
export function configureUserDataPaths(deps: UserDataPathDeps): UserDataPathDecision {
  if (deps.isPackaged) {
    if (deps.exists(join(deps.exeDir, 'data'))) {
      const portableUserData = join(deps.exeDir, 'context-data')
      deps.setPath('userData', portableUserData)
      deps.setPath('sessionData', portableUserData)
      return { portable: true, probe: false, userData: portableUserData }
    }
    const appDataRoot = join(deps.appData, 'UmiClaw')
    deps.setPath('userData', appDataRoot)
    deps.setPath('sessionData', appDataRoot)
    return { portable: false, probe: false, userData: appDataRoot }
  }

  const env = deps.env
  if (
    env.UMI_STARTUP_PROBE === '1' ||
    env.UMI_ISOLATION_PROBE === '1' ||
    env.UMI_INSTALL_PROBE === '1' ||
    env.UMI_UI_LOAD_PROBE === '1'
  ) {
    const probeRoot = env.CLAW_DATA_DIR || join(deps.dirname, '..', '..', '.probe-user-data')
    const probeUserData = join(probeRoot, 'user-data')
    deps.setPath('userData', probeUserData)
    deps.setPath('sessionData', probeUserData)
    return { portable: false, probe: true, userData: probeUserData }
  }

  const devUserData = join(deps.dirname, '..', '..', '.dev-user-data')
  deps.setPath('userData', devUserData)
  return { portable: false, probe: false, userData: devUserData }
}
