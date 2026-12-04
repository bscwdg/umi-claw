// electron/shared/pluginIpc.ts —— 插件管理 IPC 的单一通道真源
//
// 为什么独立成共享模块：`pluginRuntime` 注册与 `preload` 调用过去各写一份字符串，
// 拼错只在运行时炸。这里用 `as const` 收口通道名，main/preload 同时引用；
// accept 侧再扫描两份文件，禁止再出现裸 `'plugin:*'` 字面量（防回退）。

export const PLUGIN_IPC = {
  changed: 'plugin:changed',
  cleanupDownload: 'plugin:cleanup-download',
  configGet: 'plugin:config:get',
  configSet: 'plugin:config:set',
  contributions: 'plugin:contributions',
  devMode: 'plugin:dev-mode',
  diagnostics: 'plugin:diagnostics',
  exportData: 'plugin:export-data',
  importRetry: 'plugin:import:retry',
  importStatus: 'plugin:import:status',
  index: 'plugin:index',
  inspectPackage: 'plugin:inspect-package',
  inspectUrl: 'plugin:inspect-url',
  install: 'plugin:install',
  installed: 'plugin:installed',
  isolatedInvoke: 'plugin:isolated:invoke',
  isolatedList: 'plugin:isolated:list',
  isolatedStart: 'plugin:isolated:start',
  killSwitchGet: 'plugin:kill-switch:get',
  killSwitchSet: 'plugin:kill-switch:set',
  list: 'plugin:list',
  permissionsGrant: 'plugin:permissions:grant',
  permissionsList: 'plugin:permissions:list',
  permissionsRevoke: 'plugin:permissions:revoke',
  pickExportTarget: 'plugin:pick-export-target',
  pickPackage: 'plugin:pick-package',
  retryFailed: 'plugin:retryFailed',
  revocationsGet: 'plugin:revocations:get',
  rollback: 'plugin:rollback',
  safeModeSet: 'plugin:safe-mode:set',
  setEnabled: 'plugin:setEnabled',
  uninstall: 'plugin:uninstall',
  update: 'plugin:update',
  /** A：同页插件 UI 信任开关（仅自签插件） */
  uiTrustSet: 'plugin:ui-trust:set',
  /** 详情弹窗：读取插件日志尾部（已脱敏，只读） */
  logTail: 'plugin:log:tail',
  /** 详情弹窗：生命周期事件（安装/更新/回滚/启停/授权/UI 信任） */
  lifecycleList: 'plugin:lifecycle:list'
} as const

