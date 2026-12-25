// electron/shared/agentsIpc.ts —— 多 Agent 管理与协作工作台的宿主通道单一真源
//
// host 注册与 preload 调用都从这里取字符串，避免两边各写一份后漂移。

export const AGENTS_IPC = {
  rosterList: 'agents:roster:list',
  workboardStatus: 'agents:workboard:status',
  workboardList: 'agents:workboard:list',
  workboardShow: 'agents:workboard:show',
  workboardEnable: 'agents:workboard:enable',
  workboardCreate: 'agents:workboard:create',
  sessionsList: 'agents:sessions:list',
  sessionsAbort: 'agents:sessions:abort',
  collaborationSet: 'agents:collaboration:set',
  acpEnroll: 'agents:acp:enroll',
  defaultSet: 'agents:default:set',
  agentCreate: 'agents:agent:create',
  agentUpdate: 'agents:agent:update',
  agentDelete: 'agents:agent:delete',
  teamCreate: 'agents:team:create',
  channelsGet: 'agents:channels:get',
  channelsSet: 'agents:channels:set',
  chatSend: 'agents:chat:send',
  chatCancel: 'agents:chat:cancel',
  acpStatus: 'agents:acp:status',
  acpSetup: 'agents:acp:setup',
  acpHarnessInit: 'agents:acp:harnessInit',
  acpInstall: 'agents:acp:install',
  connectLaunchLogin: 'agents:connect:launchLogin',
  connectSaveAuthConfig: 'agents:connect:saveAuthConfig',
  connectOpenConfigDir: 'agents:connect:openConfigDir',
  workflowStart: 'agents:workflow:start',
  workflowStop: 'agents:workflow:stop',
  workflowStatus: 'agents:workflow:status',
  workflowHistory: 'agents:workflow:history'
} as const

/** 直接对话的流式事件（主进程 → 渲染端） */
export const AGENTS_CHAT_EVENTS = {
  chunk: 'agents:chat:chunk',
  done: 'agents:chat:done',
  error: 'agents:chat:error'
} as const

/** 工作流页实时事件（主进程 → 渲染端） */
export const AGENTS_WORKFLOW_EVENTS = {
  event: 'agents:workflow:event'
} as const
