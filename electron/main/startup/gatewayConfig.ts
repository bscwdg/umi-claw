// electron/main/startup/gatewayConfig.ts —— OpenClaw 运行配置与 Gateway 模型选择（启动期）
//
// 为什么从 index.ts 拆出：这两段都是「把当前 configManager / openclawPaths 喂进纯函数」的
// 装配逻辑，index 里只是拿真实对象调用。拆出后可用 fake config 验证「运行配置字段」与
// 「每次调用重读模型配置（不做启动快照）」两个约束，index 只保留一层薄包装。

import type { GatewayModels } from '../gatewayClient'
import { resolveGatewayModelsFrom, type ResolveGatewayModelsInput } from '../gatewayModels'
import { buildOpenClawEnv, openClawPaths } from '../openClawPaths'

export interface OpenClawRuntimeConfigInput {
  dataDir: string
  /** 便携 node 路径（configManager.getNodePath()） */
  nodePath: string
}

export interface OpenClawRuntimeConfig {
  nodePath: string
  clawJsPath: string
  cwd: string
  env: NodeJS.ProcessEnv
  targetConfigDir: string
}

/** 统一提取 OpenClaw 运行所需环境变量与路径，确保各处一致（纯装配，无 IO 副作用） */
export function getOpenClawRuntimeConfig(input: OpenClawRuntimeConfigInput): OpenClawRuntimeConfig {
  const clawJsPath = openClawPaths.clawJs(input.dataDir)
  const targetConfigDir = openClawPaths.portableHome(input.dataDir)
  const env = buildOpenClawEnv(input.dataDir, input.nodePath, {
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'zh_CN.UTF-8',
    PYTHONIOENCODING: 'utf-8'
  })
  return {
    nodePath: input.nodePath,
    clawJsPath,
    cwd: openClawPaths.installDir(input.dataDir),
    env,
    targetConfigDir
  }
}

export type GatewayModelsInput = Pick<
  ResolveGatewayModelsInput,
  'activeProvider' | 'providers' | 'presets'
> & {
  dataDir: string
}

/**
 * 解析当前配置下的 Gateway 模型选择。**每次调用都重读配置**（不做启动快照）：
 * 全新安装时客户端先于 Setup 构造（providers 为空），用户在 Setup 里选了支持图片的模型后
 * 只走渲染端 reload（主进程不重启）；启动快照会让 multimodal 一直停在 null。
 */
export function resolveGatewayModelsFromConfig(input: GatewayModelsInput): Partial<GatewayModels> {
  return resolveGatewayModelsFrom({
    activeProvider: input.activeProvider,
    providers: input.providers,
    openClawConfigPath: openClawPaths.openClawConfig(input.dataDir),
    presets: input.presets
  })
}
