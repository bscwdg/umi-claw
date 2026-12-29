// test/fixtures/fake-ws.mjs —— 零 npm 依赖的 ws 替身（只给 deviceBridge service 验收用）
//
// 通过 esbuild alias 把服务里的 `ws` 换成它；不打开真实端口，所有连接由测试驱动。

export class WebSocket {
  static OPEN = 1

  constructor() {
    this.readyState = WebSocket.OPEN
    this.sent = []
    this.listeners = new Map()
    this.pings = 0
  }

  on(event, handler) {
    const list = this.listeners.get(event) ?? []
    list.push(handler)
    this.listeners.set(event, list)
  }

  once(event, handler) {
    const wrapped = (...args) => {
      this.off(event, wrapped)
      handler(...args)
    }
    this.on(event, wrapped)
  }

  off(event, handler) {
    const list = this.listeners.get(event)
    if (!list) return
    const next = list.filter((item) => item !== handler)
    if (next.length) this.listeners.set(event, next)
    else this.listeners.delete(event)
  }

  emit(event, ...args) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(...args)
  }

  send(data) {
    if (this.readyState !== WebSocket.OPEN) return
    this.sent.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'))
  }

  ping() {
    this.pings += 1
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }

  terminate() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
}

export class WebSocketServer {
  static instances = []

  constructor(options) {
    this.options = options
    this.listeners = new Map()
    this.closed = false
    this.port = Number(options?.port) || 0
    WebSocketServer.instances.push(this)
    if (Array.isArray(globalThis.__dshFakeWsServers)) globalThis.__dshFakeWsServers.push(this)
    queueMicrotask(() => this.emit('listening'))
  }

  on(event, handler) {
    const list = this.listeners.get(event) ?? []
    list.push(handler)
    this.listeners.set(event, list)
  }

  once(event, handler) {
    const wrapped = (...args) => {
      this.off(event, wrapped)
      handler(...args)
    }
    this.on(event, wrapped)
  }

  off(event, handler) {
    const list = this.listeners.get(event)
    if (!list) return
    const next = list.filter((item) => item !== handler)
    if (next.length) this.listeners.set(event, next)
    else this.listeners.delete(event)
  }

  emit(event, ...args) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(...args)
  }

  address() {
    return { address: '127.0.0.1', family: 'IPv4', port: this.port }
  }

  connect() {
    const socket = new WebSocket()
    this.emit('connection', socket)
    return socket
  }

  close(callback) {
    this.closed = true
    this.emit('close')
    callback?.()
  }
}
