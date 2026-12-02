// electron/main/startup/lifecycle.ts —— 窗口关闭/退出/开机自启（启动生命周期策略）
//
// 为什么从 index.ts 拆出：closeAction 的三态（exit/tray/ask）+ 托盘驻留开关 + 退出冲刷网关
// 是产品级行为，却混在启动编排里。拆成显式 deps 后可用 fake window/config 覆盖所有分支，
// index 只注入真实 app/configManager/terminalSessions/clawManager。

export interface LifecycleWindowLike {
  isDestroyed(): boolean
  hide(): void
  show(): void
  focus(): void
  webContents: { send(channel: string): void }
}

export interface WindowCloseConfig {
  closeAction?: 'exit' | 'tray' | 'ask'
  minimizeToTray?: boolean
}

export interface QuitAppDeps {
  markQuitting(): void
  killTerminals(): void
  handleAppQuit(): Promise<unknown>
  quit(): void
  logger?: (message: string, error?: unknown) => void
}

/** 统一退出：标记退出 → 清理终端会话 → 按设置停/保留网关 → app.quit */
export function quitApp(deps: QuitAppDeps): void {
  deps.markQuitting()
  deps.killTerminals()
  deps.handleAppQuit()
    .catch((error) => {
      ;(deps.logger ?? ((message, e) => console.error(message, e)))('[Main] 退出时停止网关失败（继续退出）:', error)
    })
    .finally(() => deps.quit())
}

export interface LoginItemDeps {
  platform: NodeJS.Platform
  setLoginItemSettings(settings: { openAtLogin: boolean; openAsHidden: boolean }): void
  logger?: (message: string, error?: unknown) => void
}

/** 同步开机自启（仅 darwin/win32；index 调用点沿用旧行为，未按 isPackaged 过滤——注册的是当前可执行文件） */
export function applyLoginItemSettings(launchOnBoot: boolean, deps: LoginItemDeps): void {
  if (deps.platform !== 'darwin' && deps.platform !== 'win32') return
  try {
    deps.setLoginItemSettings({ openAtLogin: launchOnBoot, openAsHidden: launchOnBoot })
  } catch (err) {
    ;(deps.logger ?? ((m, e) => console.error(m, e)))('[Main] 设置开机自启失败:', err)
  }
}

export interface HandleWindowCloseDeps {
  isQuitting(): boolean
  getConfig(): WindowCloseConfig
  quitApp(): void
  getWindow(): LifecycleWindowLike | null
  isCloseConfirmPending(): boolean
  setCloseConfirmPending(pending: boolean): void
}

/**
 * 主窗口关闭：exit 退出 / tray 隐藏 / ask 交渲染层确认；minimizeToTray=false 时一律退出。
 * 所有分支先 preventDefault（除已退出流程），由这里显式决定窗口去向。
 */
export function handleWindowClose(event: { preventDefault(): void }, deps: HandleWindowCloseDeps): void {
  if (deps.isQuitting()) return

  const config = deps.getConfig()
  const closeAction = config.closeAction ?? 'ask'
  const minimizeToTray = config.minimizeToTray !== false

  if (!minimizeToTray || closeAction === 'exit') {
    event.preventDefault()
    deps.quitApp()
    return
  }

  if (closeAction === 'tray') {
    event.preventDefault()
    deps.getWindow()?.hide()
    return
  }

  // closeAction === 'ask'：交给渲染层弹出确认对话框
  event.preventDefault()
  if (deps.isCloseConfirmPending()) return
  const win = deps.getWindow()
  if (win && !win.isDestroyed()) {
    deps.setCloseConfirmPending(true)
    win.show()
    win.focus()
    win.webContents.send('window:close-request')
  } else {
    deps.quitApp()
  }
}
