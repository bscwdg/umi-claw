// electron/main/startup/tray.ts —— 系统托盘（图标兜底 + 菜单 + 状态联动）
//
// 为什么从 index.ts 拆出：托盘是「宿主状态 → 菜单项」的独立接线（启动/停止/退出/唤窗口），
// 依赖 Electron Tray/Menu/nativeImage 与 clawManager。拆成显式 deps 后 index 只注入，
// 测试可用 fake Tray/Menu 断言菜单文案、点击行为、状态联动与图标缺失兜底。

export interface TrayImageLike {
  isEmpty?(): boolean
  resize?(options: { width: number; height: number }): TrayImageLike
}

export interface TrayLike {
  setToolTip(text: string): void
  setContextMenu(menu: unknown): void
  on(event: string, handler: () => void): void
}

export interface TrayWindowLike {
  show(): void
  focus(): void
}

export interface TrayMenuTemplateItem {
  label?: string
  enabled?: boolean
  type?: 'separator' | 'normal' | 'submenu' | 'radio' | 'checkbox'
  click?: () => void | Promise<void>
}

export interface TrayDeps {
  isPackaged: boolean
  devIconPath: string
  packagedIconPath: string
  exists(path: string): boolean
  nativeImage: {
    createEmpty(): TrayImageLike
    createFromPath(path: string): TrayImageLike
  }
  createTray(image: TrayImageLike): TrayLike
  buildMenu(template: TrayMenuTemplateItem[]): unknown
  getWindow(): TrayWindowLike | null
  clawManager: {
    stop(): Promise<unknown>
    start(): Promise<unknown>
    on(event: string, handler: (running: boolean) => void): unknown
    handleAppQuit(): Promise<unknown>
  }
  assertConsent(): Promise<void>
  markQuitting(): void
  quit(): void
  logger?: (message: string) => void
}

/** 模块内保留引用，避免 Tray 被 GC（index 不再需要保存） */
let activeTray: TrayLike | null = null

/** 当前托盘实例（排障/测试可读；模块持有引用防 GC） */
export function getActiveTray(): TrayLike | null {
  return activeTray
}

/** 创建托盘并绑定状态菜单；返回托盘实例 */
export function createAppTray(deps: TrayDeps): TrayLike {
  const log = deps.logger ?? ((m: string) => console.error(m))
  const iconPath = deps.isPackaged ? deps.packagedIconPath : deps.devIconPath

  let icon: TrayImageLike
  try {
    if (!deps.exists(iconPath)) {
      log(`Tray icon not found at: ${iconPath}`)
      icon = deps.nativeImage.createEmpty()
    } else {
      icon = deps.nativeImage.createFromPath(iconPath)
    }
  } catch (e) {
    log(`Failed to load tray icon ${(e as Error)?.message ?? e}`)
    icon = deps.nativeImage.createEmpty()
  }

  // 确保图标尺寸合适（空图不 resize，避免 Electron 空 nativeImage 报错）
  const resizedIcon = icon.isEmpty?.() ? icon : icon.resize?.({ width: 16, height: 16 }) ?? icon
  const tray = deps.createTray(resizedIcon)

  const updateMenu = (running: boolean) => {
    const menu = deps.buildMenu([
      {
        label: running ? '🟢 OpenClaw 运行中' : '🔴 OpenClaw 已停止',
        enabled: false
      },
      { type: 'separator' },
      {
        label: '显示主窗口',
        click: () => {
          const win = deps.getWindow()
          win?.show()
          win?.focus()
        }
      },
      {
        label: running ? '停止服务' : '启动服务',
        click: async () => {
          if (running) {
            await deps.clawManager.stop()
          } else {
            // 硬性闸门：未同意用户协议不得启动（与 IPC 同口径）
            try {
              await deps.assertConsent()
              await deps.clawManager.start()
            } catch (e) {
              log(`[Tray] 启动被拒: ${(e as Error)?.message ?? e}`)
            }
          }
        }
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          deps.markQuitting()
          deps.clawManager.handleAppQuit().finally(() => deps.quit())
        }
      }
    ])
    tray.setContextMenu(menu)
  }

  tray.setToolTip('Umi Claw')
  updateMenu(false)
  tray.on('click', () => {
    const win = deps.getWindow()
    win?.show()
    win?.focus()
  })

  // 监听状态变化更新托盘
  deps.clawManager.on('statusChange', (running: boolean) => updateMenu(running))
  activeTray = tray
  return tray
}
