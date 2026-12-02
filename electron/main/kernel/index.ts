// kernel/index.ts —— 内核出口。宿主只从这里取东西；插件只从这里取**类型**。

export { PLUGIN_ISOLATION_ENV, isPluginIsolationEnabled } from './pluginIsolation'
export { DEV_BUILD_ENV, DEV_PLUGINS_ENV, resolveDevMode, type DevModeState } from './devMode'
export {
  createPluginSupervisor,
  createUtilityProcessFork,
  PluginSupervisor,
  type ChildProcessLike,
  type ForkPluginProcess,
  type PluginSupervisorOptions,
  type UtilityProcessForkApi
} from './pluginSupervisor'
export {
  isChildToHostMessage,
  isHostToChildMessage,
  PLUGIN_PROCESS_CHANNEL,
  type ChildToHostMessage,
  type HostToChildMessage,
  type PluginProcessSpec,
  type PluginProcessState
} from './pluginProcessProtocol'
export {
  HOST_API_VERSION,
  apiVersionSupport,
  HOST_CAPABILITIES,
  isValidHostRange,
  missingCapabilities,
  parseManifest,
  PluginManifestError,
  satisfiesHostRange,
  type ManifestErrorCode,
  type PluginContributes,
  type PluginId,
  type PluginManifest,
  type PluginNavGroup,
  type PluginPermissions
} from './manifest'
export {
  definePlugin,
  PLUGIN_IPC_PREFIX,
  pluginIpcChannel,
  type PluginConfigApi,
  type PluginContext,
  type PluginHostInfo,
  type PluginIpcHandler,
  type PluginJobs,
  type PluginLogger,
  type PluginModule
} from './plugin'
export {
  PluginRegistry,
  type PluginRecord,
  type PluginRuntimeError,
  type PluginSource,
  type PluginState
} from './registry'
export {
  PluginHost,
  type KernelIpc,
  type PluginHostOptions,
  type PluginStatus
} from './lifecycle'
export type { PluginHostPublicInfo, PluginHostInternalInfo } from './plugin'
export { discoverPlugins, type DiscoveredPlugin, type DiscoverOptions } from './discovery'
export {
  collectPluginContributions,
  isSafeCommandId,
  isSafeSettingsPath,
  type PluginCommandContribution,
  type PluginContributions,
  type PluginSettingsContribution
} from './contributions'
export { createJsonStateStore, createMemoryStateStore, type PluginStateStore } from './stateStore'
export { createPluginConfigStore, type PluginConfigStore } from './pluginConfigStore'
export {
  availableServices,
  SERVICE_NAMES,
  type HostOpsApi,
  type LegacyDbApi,
  type ServiceInfo,
  type ServiceName,
  type NotificationsApi,
  type OpenClawApi,
  type OpenClawChatInput,
  type OpenClawStatus,
  type OpenClawStreamHandle,
  type OpenClawUsage,
  type PluginDbApi,
  type PluginHttpApi,
  type PluginDialogApi,
  type PluginAbortApi,
  type PluginKvApi,
  type PluginConsentApi,
  type PluginSecretsApi,
  type PluginServiceBag,
  type ServiceFactories,
  type ServiceId,
  type VoiceApi
} from './services'
