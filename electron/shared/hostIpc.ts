// electron/shared/hostIpc.ts —— 宿主 env/claw/config/terminal IPC 通道单一真源
//
// 为什么独立：这四组通道是宿主壳最常用的一组（36 个），过去 main 注册与 preload
// 调用各写一份字符串。这里收口通道名；accept 侧再扫两份源码，禁止裸字符串回退。
// 其余宿主域（obsidian/skills/channels/...）仍手写，后续按域迁移。

export const HOST_IPC = {
  envCheck: 'env:check',
  envInit: 'env:init',
  envUpdate: 'env:update',
  envCheckLatest: 'env:checkLatest',
  envGetInfo: 'env:getInfo',
  envRuntimeProbe: 'env:runtimeProbe',
  envNodeVersions: 'env:nodeVersions',
  envUpdateNode: 'env:updateNode',
  clawStart: 'claw:start',
  clawStop: 'claw:stop',
  clawRestart: 'claw:restart',
  clawStatus: 'claw:status',
  clawWaitReady: 'claw:waitReady',
  clawOpenWeb: 'claw:openWeb',
  clawGetToken: 'claw:get-token',
  configGet: 'config:get',
  configSave: 'config:save',
  configReset: 'config:reset',
  configGetDataDir: 'config:getDataDir',
  configGetPresetModels: 'config:getPresetModels',
  configRefreshModelPresets: 'config:refreshModelPresets',
  configGetModelPresetsInfo: 'config:getModelPresetsInfo',
  configOpenDataDir: 'config:openDataDir',
  termRun: 'term:run',
  termPtyStart: 'term:pty-start',
  termPtyInput: 'term:pty-input',
  termPtyStop: 'term:pty-stop',
  termPtyResize: 'term:pty-resize',
  clawLog: 'claw:log',
  clawStatusChange: 'claw:statusChange',
  configDataDirGet: 'config:dataDir:get',
  configDataDirChoose: 'config:dataDir:choose',
  configDataDirRestart: 'config:dataDir:restart',
  envProgress: 'env:progress',
  termPtyChunk: 'term:pty-chunk',
  termPtyExit: 'term:pty-exit'
} as const
