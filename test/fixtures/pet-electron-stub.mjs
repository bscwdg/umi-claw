// 验收用 Electron 窗口桩：只给 PetWindowController 的窗口生命周期/事件做最小替身。
// 真实 Electron 行为（如程序化 setBounds 是否触发 move）仍由人工真机冒烟确认。

export const screen = {
  getAllDisplays: () => globalThis.__petFakeDisplays ?? [primaryDisplay()],
  getPrimaryDisplay: () => (globalThis.__petFakeDisplays ?? [primaryDisplay()])[0],
  getDisplayMatching(rect) {
    const displays = globalThis.__petFakeDisplays ?? [primaryDisplay()]
    return (
      displays.find(
        (display) =>
          rect.x < display.bounds.x + display.bounds.width &&
          rect.x + rect.width > display.bounds.x &&
          rect.y < display.bounds.y + display.bounds.height &&
          rect.y + rect.height > display.bounds.y
      ) ?? displays[0]
    )
  }
}

function primaryDisplay() {
  return {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1050 }
  }
}

export class BrowserWindow {
  constructor(options = {}) {
    this.options = options
    this.x = options.x ?? 0
    this.y = options.y ?? 0
    this.width = options.width ?? 0
    this.height = options.height ?? 0
    this.visible = false
    this.destroyed = false
    this.listeners = new Map()
    this.webContents = {
      listeners: new Map(),
      on: (event, callback) => {
        const list = this.webContents.listeners.get(event) ?? []
        list.push(callback)
        this.webContents.listeners.set(event, list)
      },
      send: () => undefined
    }
    ;(globalThis.__petFakeWindows ??= []).push(this)
  }

  on(event, callback) {
    const list = this.listeners.get(event) ?? []
    list.push(callback)
    this.listeners.set(event, list)
    return this
  }

  emit(event, ...args) {
    for (const callback of this.listeners.get(event) ?? []) callback(...args)
  }

  setBounds(bounds) {
    this.x = bounds.x
    this.y = bounds.y
    this.width = bounds.width
    this.height = bounds.height
    // 真实 Electron 在程序化 setBounds 后也可能发 move；这里同步发以逼出误判。
    this.emit('move')
  }

  getPosition() {
    return [this.x, this.y]
  }

  getBounds() {
    return { x: this.x, y: this.y, width: this.width, height: this.height }
  }

  setPosition(x, y) {
    this.x = x
    this.y = y
    this.emit('move')
  }

  loadURL() {
    return Promise.resolve()
  }

  showInactive() {
    this.visible = true
  }

  show() {
    this.visible = true
  }

  hide() {
    this.visible = false
  }

  isVisible() {
    return this.visible
  }

  isDestroyed() {
    return this.destroyed
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  }

  setAlwaysOnTop() {}
  setIgnoreMouseEvents() {}
  focus() {}
}

export const Menu = {
  buildFromTemplate: () => ({ popup: () => undefined })
}

export default { BrowserWindow, Menu, screen }
