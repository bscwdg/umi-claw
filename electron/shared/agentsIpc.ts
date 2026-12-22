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
  workboardMove: 'agents:workboard:move',
  workboardDispatch: 'agents:workboard:dispatch',
  sessionsList: 'agents:sessions:list',
  sessionsAbort: 'agents:sessions:abort',
  collaborationSet: 'agents:collaboration:set',
  defaultSet: 'agents:default:set',
  agentCreate: 'agents:agent:create',
  agentUpdate: 'agents:agent:update',
  agentDelete: 'agents:agent:delete',
  teamCreate: 'agents:team:create',
  channelsGet: 'agents:channels:get',
  channelsSet: 'agents:channels:set'
} as const
