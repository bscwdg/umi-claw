// electron/main/services/pluginDialogService.ts —— 第三方插件 ctx.services.dialog 的宿主代理（PLAN-5.0 B3）
//
// 契约：只开放 `pickFile`，绝不把 BrowserWindow/ipcMain 递出去。
// 入参在进主进程 dialog 前先做上限裁剪（标题/过滤器/扩展名），避免插件用超长/畸形参数
// 拖住原生弹窗；返回值固定 {canceled,filePaths}，不额外泄漏宿主路径。

import { AppError, ERROR_CODES } from './errors'

export interface PluginDialogPickFileOptions {
  title?: string
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface PluginDialogServiceOptions {
  pluginId: string
  /** 由主进程注入（index.ts 里调用 Electron dialog）；runtime 不 import electron */
  pickFile?: (options?: PluginDialogPickFileOptions) => Promise<{ canceled: boolean; filePaths: string[] }>
}

export interface PluginDialogService {
  pickFile: (options?: PluginDialogPickFileOptions) => Promise<{ canceled: boolean; filePaths: string[] }>
}

export function sanitizePickFileOptions(raw: unknown): PluginDialogPickFileOptions {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  const title = typeof obj.title === 'string' ? obj.title.slice(0, 120) : undefined
  const filters = Array.isArray(obj.filters)
    ? obj.filters
        .slice(0, 8)
        .map((filter) => {
          const item = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>
          return {
            name: String(item.name ?? '').slice(0, 60),
            extensions: (Array.isArray(item.extensions) ? item.extensions : [])
              .slice(0, 16)
              .filter((ext): ext is string => typeof ext === 'string')
              .map((ext) => ext.replace(/^\./, '').replace(/[^a-zA-Z0-9*+]/g, '').slice(0, 16))
              .filter((ext) => ext.length > 0)
          }
        })
        .filter((filter) => filter.extensions.length > 0)
    : undefined
  return {
    ...(title ? { title } : {}),
    ...(filters && filters.length ? { filters } : {})
  }
}

export function createPluginDialogService(options: PluginDialogServiceOptions): PluginDialogService {
  return {
    async pickFile(raw) {
      if (!options.pickFile) {
        throw new AppError(ERROR_CODES.PLUGIN_OPERATION_FAILED, '宿主未提供文件选择器', {
          pluginId: options.pluginId
        })
      }
      const result = await options.pickFile(sanitizePickFileOptions(raw))
      return {
        canceled: Boolean(result?.canceled),
        filePaths: Array.isArray(result?.filePaths)
          ? result.filePaths.filter((path): path is string => typeof path === 'string').slice(0, 32)
          : []
      }
    }
  }
}
