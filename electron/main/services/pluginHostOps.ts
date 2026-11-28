// electron/main/services/pluginHostOps.ts —— 按插件 id 收窄 hostOps 的可选能力（M3a-2）
//
// 为什么单独一个纯函数：`resolveImageApiKey` / `describeImageModel` 会把**宿主的模型 Key**
// 交给调用方，属于跨边界机密。这类能力的门禁必须能被行为测试（内存里的假 hostOps 即可），
// 而不是只有「源码里有没有那行 if」的字符串断言——否则一次重构就会悄悄把门打开。
//
// 口径：只有官方 marketing（配图）能拿到这两个方法；其它官方插件与第三方插件即使
// manifest 里 inject 了 hostOps，拿到的也是剥掉这两个方法的版本。

import type { HostOpsApi } from '../kernel'

/** 允许读取宿主模型 Key 的插件（目前只有配图所在的 marketing） */
const IMAGE_KEY_CAPABILITY_PLUGINS: ReadonlySet<string> = new Set(['marketing'])

export function hostOpsForPlugin(pluginId: string, base: HostOpsApi): HostOpsApi {
  const { resolveImageApiKey, describeImageModel, ...rest } = base
  if (!IMAGE_KEY_CAPABILITY_PLUGINS.has(pluginId)) return rest as HostOpsApi
  return {
    ...rest,
    ...(resolveImageApiKey ? { resolveImageApiKey } : {}),
    ...(describeImageModel ? { describeImageModel } : {})
  } as HostOpsApi
}
