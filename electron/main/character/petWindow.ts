// electron/main/character/petWindow.ts —— 桌宠透明窗口（C03）
//
// 约束（PLAN-FISH-CHARACTER §3.2 / §13.1-2）：
// - 独立 renderer 入口（同一 index.html，路由 #/character-pet，App.vue 走裸布局）；
// - 单例、透明、无边框、置顶、不进任务栏；位置记忆到 fish:v2:pet；
// - 点击穿透必须留逃生口（页面开关 + 全局热键在 wiring 侧注册）；
// - 关主窗/停用角色时必须销毁，避免进程残留。

import { BrowserWindow, Menu, screen } from 'electron'
import { resolvePetWindowBounds, type CharacterPetState } from './types'

export type PetMenuAction = 'chat' | 'settings' | 'quiet' | 'hide'

export interface PetWindowMetrics {
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
}

export interface PetWindowOptions {
  preloadPath: string
  /** 开发态渲染端地址（ELECTRON_RENDERER_URL） */
  devRendererUrl?: string
  /** 生产态完整地址（app://renderer/index.html#/character-pet） */
  prodRendererUrl: string
  initialState: CharacterPetState
  onPositionChange: (x: number, y: number) => void | Promise<void>
  onAction: (action: PetMenuAction) => void
  onClosed?: () => void
}

export class PetWindowController {
  private win: BrowserWindow | null = null
  private state: CharacterPetState
  private moveTimer: NodeJS.Timeout | null = null
  private programmaticTarget: { x: number; y: number } | null = null
  private programmaticTargetTimer: NodeJS.Timeout | null = null
  private destroyed = false
  /** 用户拖动后、位置落库确认前的内存坐标优先；避免旧 manager 状态在设置同步时把窗口拽回。 */
  private positionDirty = false
  private positionSaveSeq = 0
  /** 用户手动隐藏（收起/关闭）后，设置同步不能把窗口再弹回来；直到显式 show 或用户重新开启可见 */
  private userClosed = false

  constructor(private readonly options: PetWindowOptions) {
    this.state = options.initialState
  }

  isOpen(): boolean {
    return this.win !== null && !this.win.isDestroyed()
  }

  /** 向桌宠渲染端广播事件（情绪/气泡等） */
  broadcast(channel: string, payload: unknown): void {
    if (!this.win || this.win.isDestroyed()) return
    this.win.webContents.send(channel, payload)
  }

  getState(): CharacterPetState {
    return { ...this.state }
  }

  /** 物理/拖拽需要的当前窗口 bounds 与所在屏工作区（DIP）。 */
  getMetrics(): PetWindowMetrics | null {
    const win = this.win
    if (!win || win.isDestroyed()) return null
    const bounds = win.getBounds()
    const display = screen.getDisplayMatching(bounds)
    return {
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      workArea: {
        x: display.workArea.x,
        y: display.workArea.y,
        width: display.workArea.width,
        height: display.workArea.height
      }
    }
  }

  /**
   * 桌宠渲染端拖拽/落下/散步时移动窗口。故意清掉 programmaticTarget，
   * 让后续 move 事件走「用户移动」分支：更新内存坐标、标 dirty、800ms 后落库。
   */
  moveTo(x: number, y: number): boolean {
    const win = this.win
    if (!win || win.isDestroyed()) return false
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false
    if (this.programmaticTargetTimer) {
      clearTimeout(this.programmaticTargetTimer)
      this.programmaticTargetTimer = null
    }
    this.programmaticTarget = null
    let targetX = Math.round(x)
    let targetY = Math.round(y)
    // 拖拽可能跨屏，不能按当前屏夹；但至少把窗口顶边限制在所有显示器并集内，
    // 防止渲染端/异常输入把窗口 setPosition 到虚拟桌面外。
    const displays = screen.getAllDisplays()
    if (displays.length) {
      const bounds = win.getBounds()
      const minX = Math.min(...displays.map((display) => display.bounds.x))
      const minY = Math.min(...displays.map((display) => display.bounds.y))
      const maxRight = Math.max(
        ...displays.map((display) => display.bounds.x + display.bounds.width)
      )
      const maxBottom = Math.max(
        ...displays.map((display) => display.bounds.y + display.bounds.height)
      )
      const maxX = Math.max(minX, maxRight - bounds.width)
      const maxY = Math.max(minY, maxBottom - bounds.height)
      targetX = Math.min(Math.max(targetX, minX), maxX)
      targetY = Math.min(Math.max(targetY, minY), maxY)
    }
    win.setPosition(targetX, targetY)
    return true
  }

  /** 是否有尚未确认落库的用户拖动位置；删除/重置数据后必须为 false。 */
  isPositionDirty(): boolean {
    return this.positionDirty
  }

  /** 内部 setBounds 触发的 move 不是用户拖动：按目标坐标屏蔽 saved/落库。 */
  private rememberProgrammaticTarget(x: number, y: number): void {
    if (this.programmaticTargetTimer) clearTimeout(this.programmaticTargetTimer)
    this.programmaticTarget = { x, y }
    this.programmaticTargetTimer = setTimeout(() => {
      this.programmaticTargetTimer = null
      this.programmaticTarget = null
    }, 600)
  }

  private applyWindowBounds(
    win: BrowserWindow,
    bounds: { x: number; y: number; width: number; height: number }
  ): void {
    this.rememberProgrammaticTarget(bounds.x, bounds.y)
    win.setBounds(bounds)
  }

  /** 首次显示；已存在则只 show/定位 */
  show(): void {
    if (this.destroyed) return
    this.userClosed = false
    if (!this.win || this.win.isDestroyed()) {
      this.create()
    }
    const win = this.win
    if (!win || win.isDestroyed()) return
    const target = this.resolveBounds()
    this.applyWindowBounds(win, target)
    win.showInactive()
    win.setAlwaysOnTop(true, 'floating')
    this.applyClickThrough(this.state.clickThrough)
  }

  hide(): void {
    this.userClosed = true
    if (this.win && !this.win.isDestroyed()) this.win.hide()
  }

  toggle(): void {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) this.show()
    else this.hide()
  }

  applyClickThrough(on: boolean): void {
    this.state.clickThrough = on
    if (!this.win || this.win.isDestroyed()) return
    if (on) this.win.setIgnoreMouseEvents(true, { forward: true })
    else this.win.setIgnoreMouseEvents(false)
  }

  /** 设置变化（启用/可见/大小/穿透）时同步窗口 */
  applyState(next: Partial<CharacterPetState>): void {
    const wasVisible = this.state.visible
    const merged: CharacterPetState = {
      ...this.state,
      ...next,
      width: next.width ?? this.state.width,
      height: next.height ?? this.state.height
    }
    this.state = merged
    // 用户重新把「显示桌宠」打开（visible false→true）：清除手动关闭标记
    if (merged.visible && !wasVisible) this.userClosed = false
    if (!this.win || this.win.isDestroyed()) {
      if (merged.visible && !this.userClosed) this.show()
      return
    }
    // 尺寸变化后仍要按当前屏幕工作区夹取；未拖过的窗口继续贴右下角。
    this.applyWindowBounds(this.win, this.resolveBounds())
    this.applyClickThrough(merged.clickThrough)
    if (merged.visible && !this.win.isVisible() && !this.userClosed) this.win.showInactive()
    if ((!merged.visible || this.userClosed) && this.win.isVisible()) this.win.hide()
  }

  /** 关闭窗口但保留控制器（停用角色时用；再次启用可重建） */
  close(): void {
    if (this.moveTimer) clearTimeout(this.moveTimer)
    this.moveTimer = null
    if (this.programmaticTargetTimer) clearTimeout(this.programmaticTargetTimer)
    this.programmaticTargetTimer = null
    this.programmaticTarget = null
    this.positionDirty = false
    this.positionSaveSeq += 1
    if (this.win && !this.win.isDestroyed()) {
      const win = this.win
      this.win = null
      win.destroy()
    }
    this.win = null
  }

  destroy(): void {
    this.destroyed = true
    if (this.moveTimer) clearTimeout(this.moveTimer)
    this.moveTimer = null
    if (this.programmaticTargetTimer) clearTimeout(this.programmaticTargetTimer)
    this.programmaticTargetTimer = null
    this.programmaticTarget = null
    this.positionDirty = false
    this.positionSaveSeq += 1
    if (this.win && !this.win.isDestroyed()) {
      const win = this.win
      this.win = null
      win.destroy()
    }
    this.win = null
  }

  private create(): void {
    const bounds = this.resolveBounds()
    this.rememberProgrammaticTarget(bounds.x, bounds.y)
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      transparent: true,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      title: '大肥鱼',
      webPreferences: {
        preload: this.options.preloadPath,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    this.win = win
    win.setAlwaysOnTop(true, 'floating')

    // 拖动中实时写回内存，落库仍防抖：否则拖拽后 800ms 内的设置同步会用旧坐标回跳/丢位置。
    // 内部 setBounds 也会触发 move；用目标坐标识别并跳过，避免“程序化移动”被当成用户拖动。
    win.on('move', () => {
      if (!this.win || this.win.isDestroyed()) return
      const [x, y] = this.win.getPosition()
      this.state.x = x
      this.state.y = y
      const target = this.programmaticTarget
      if (target && target.x === x && target.y === y) return
      if (target) {
        this.programmaticTarget = null
        if (this.programmaticTargetTimer) {
          clearTimeout(this.programmaticTargetTimer)
          this.programmaticTargetTimer = null
        }
      }
      this.positionSaveSeq += 1
      this.positionDirty = true
      this.state.saved = true
      this.schedulePositionSave()
    })

    win.webContents.on('context-menu', () => {
      this.popupMenu()
    })

    win.on('closed', () => {
      this.win = null
      this.options.onClosed?.()
    })

    const url =
      this.options.devRendererUrl && !this.options.devRendererUrl.endsWith('#')
        ? `${this.options.devRendererUrl}#/character-pet`
        : this.options.prodRendererUrl
    void win.loadURL(url)
    this.applyClickThrough(this.state.clickThrough)
  }

  private popupMenu(): void {
    const menu = Menu.buildFromTemplate([
      { label: '聊两句', click: () => this.options.onAction('chat') },
      { label: '设置', click: () => this.options.onAction('settings') },
      { type: 'separator' },
      { label: '安静几天', click: () => this.options.onAction('quiet') },
      { label: '收起', click: () => this.options.onAction('hide') }
    ])
    menu.popup()
  }

  /** 位置未记录（0,0）时放在主屏右下角；否则夹到当前屏幕工作区 */
  private resolveBounds(): { x: number; y: number; width: number; height: number } {
    const displays = screen.getAllDisplays()
    const primary = screen.getPrimaryDisplay()
    const bounds = resolvePetWindowBounds(this.state, displays, primary)
    this.state.x = bounds.x
    this.state.y = bounds.y
    return bounds
  }

  private schedulePositionSave(): void {
    if (this.moveTimer) clearTimeout(this.moveTimer)
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null
      if (!this.win || this.win.isDestroyed()) return
      const [x, y] = this.win.getPosition()
      const seq = this.positionSaveSeq
      this.state.x = x
      this.state.y = y
      this.state.saved = true
      let result: void | Promise<void>
      try {
        result = this.options.onPositionChange(x, y)
      } catch {
        return
      }
      if (result && typeof result.then === 'function') {
        void result.then(
          () => {
            // 保存期间又有新的用户移动时，旧 save 成功不得清掉新 dirty。
            if (seq === this.positionSaveSeq) this.positionDirty = false
          },
          () => {
            /* 保存失败：保持 dirty，下一次设置同步仍使用内存位置 */
          }
        )
      } else if (seq === this.positionSaveSeq) {
        this.positionDirty = false
      }
    }, 800)
  }
}
