// electron/main/startup/pluginDialogs.ts —— 插件安装/导出用系统对话框
//
// 为什么从 index.ts 拆出：选安装包、选导出位置、第三方 ctx.services.dialog 都是
// 「Electron dialog → 纯返回值」的接线，放在 index 里会让组装文件继续膨胀。
// 这里只依赖结构化接口（不 import electron），accept 可用 fake dialog 直接断言。

export interface OpenDialogResultLike {
  canceled: boolean
  filePaths: string[]
}

export interface SaveDialogResultLike {
  canceled: boolean
  filePath?: string
}

export interface PluginDialogLike {
  showOpenDialog(options: {
    title?: string
    properties?: string[]
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<OpenDialogResultLike>
  showSaveDialog(options: {
    title?: string
    defaultPath?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<SaveDialogResultLike>
}

/** 选择 .umi-plugin 安装包；取消返回 null（调用方按正常路径处理） */
export async function pickPluginPackage(dialog: PluginDialogLike): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: '选择 .umi-plugin 安装包',
    properties: ['openFile'],
    filters: [{ name: '.umi-plugin', extensions: ['umi-plugin'] }]
  })
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

/** 第三方 ctx.services.dialog.pickFile：保留 canceled + filePaths 原样 */
export async function pickPluginFile(
  dialog: PluginDialogLike,
  options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }
): Promise<{ canceled: boolean; filePaths: string[] }> {
  const result = await dialog.showOpenDialog({
    ...(options?.title ? { title: options.title } : {}),
    ...(options?.filters ? { filters: options.filters } : {}),
    properties: ['openFile']
  })
  return { canceled: result.canceled, filePaths: result.filePaths }
}

/** C2 导出插件数据：保存位置；取消返回 null */
export async function pickPluginExportTarget(
  dialog: PluginDialogLike,
  suggestedName?: string
): Promise<string | null> {
  const result = await dialog.showSaveDialog({
    title: '导出插件数据',
    defaultPath: suggestedName || 'plugin-data.zip',
    filters: [{ name: 'Zip', extensions: ['zip'] }]
  })
  return result.canceled ? null : (result.filePath ?? null)
}
