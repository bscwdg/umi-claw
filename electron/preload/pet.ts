// electron/preload/pet.ts —— 桌宠窗口专用 preload（最小暴露面）
//
// §13.1-2：桌宠窗口不复用主窗的全量 preload —— 只给角色需要的只读状态、设置读取、
// 互动与隐藏；work/marketing/terminal/voice 等宿主 IPC 一概不暴露。

import { contextBridge, ipcRenderer, webFrame } from 'electron'
import type { CharacterChatStreamEvent } from '../main/character/chat'
import type {
  AppearancePackView,
  AppearanceSlot,
  PetAppearanceState
} from '../main/character/petAppearance'
import type { ActivePetPackView } from '../main/character/petPack'
import type { PetWindowMetrics } from '../main/character/petWindow'
import type {
  CharacterEvent,
  CharacterInteractSource,
  CharacterSettings,
  CharacterState
} from '../main/character/types'

// 桌宠窗口首帧透明：preload 在页面脚本前注入根节点透明样式。只有桌宠专用
// preload 会加载这里，主窗的 html/body/#app 主题底色不受影响。
try {
  webFrame.insertCSS('html, body, #app { background: transparent !important; }', {
    cssOrigin: 'user'
  })
} catch (error) {
  console.error('[pet] 透明背景注入失败', error)
}

class PetCallError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PetCallError'
    this.code = code
  }
}

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as
    | { ok: true; data: T }
    | { ok: false; error: { code: string; message: string } }
  if (result && result.ok === true) return result.data
  const error = result && result.ok === false ? result.error : null
  throw new PetCallError(error?.code ?? 'CHARACTER_STORE_IO', error?.message ?? 'IPC 调用失败')
}

const character = {
  status: () => call('character:status:get'),
  state: () => call<CharacterState>('character:state:get'),
  settings: {
    get: () => call<CharacterSettings>('character:settings:get'),
    set: (patch: Partial<CharacterSettings>) => call<CharacterSettings>('character:settings:set', patch)
  },
  interact: (input: { kind: 'pat' | 'feed'; source?: CharacterInteractSource }) =>
    call<CharacterState>('character:interact', input),
  pet: {
    hide: () => call('character:window:pet', { action: 'hide' }),
    window: {
      /** 当前窗口 bounds 与所在屏工作区（拖拽/落下/散步用） */
      metrics: () =>
        call<{ visible: boolean; clickThrough: boolean; metrics: PetWindowMetrics | null }>(
          'character:window:pet',
          { action: 'metrics' }
        ).then((result) => result.metrics),
      /** 渲染端物理/拖拽移动窗口；位置由主进程 move 事件防抖落库 */
      move: (x: number, y: number) =>
        call<{ visible: boolean; clickThrough: boolean }>('character:window:pet', {
          action: 'move',
          x,
          y
        })
    },
    pack: {
      /** 只读：当前启用的 Codex 宠物包（含图集 dataUrl），由主窗导入与切换 */
      active: () => call<ActivePetPackView | null>('character:pet:pack:active')
    },
    appearance: {
      get: () => call<PetAppearanceState>('character:pet:appearance:get'),
      /** 只读：形象包槽位元数据（不含大图） */
      pack: () => call<AppearancePackView>('character:pet:appearance:pack'),
      /** 只读：按槽位懒加载 dataUrl */
      previewSlot: (slot: AppearanceSlot) =>
        call<string | null>('character:pet:appearance:preview-slot', slot)
    }
  },
  onEvent: (cb: (event: CharacterEvent) => void) => {
    const handler = (_event: unknown, data: CharacterEvent) => cb(data)
    ipcRenderer.on('character:event', handler)
    return () => ipcRenderer.off('character:event', handler)
  },
  onEmotion: (cb: (payload: { emotion: string; visualState: string }) => void) => {
    const handler = (_event: unknown, payload: { emotion: string; visualState: string }) =>
      cb(payload)
    ipcRenderer.on('character:emotion', handler)
    return () => ipcRenderer.off('character:emotion', handler)
  },
  onStream: (_cb: (event: CharacterChatStreamEvent) => void) => () => undefined
}

const api = { character }

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore non-contextIsolation fallback
  window.api = api
}
