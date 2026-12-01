// electron/main/kernel/contributions.ts —— 插件清单 contributed 面的宿主侧收口（A3a）
//
// 为什么需要：manifest 早就有 `contributes.settings/commands`，但宿主从未消费，
// 插件「声明了设置页/命令」用户却看不到。这里只做**纯收集 + 安全校验**：
// - settings 必须是宿主路由（/ 开头、无 ..、无空白/控制字符）；
// - commands 必须是稳定 id（小写字母开头，点/连字符/下划线/数字）；
// - 只收 enabled 插件；按插件 id/路径排序，保证 UI 稳定。
// 命令执行/快捷键绑定属后续（A3a 只做可发现性，不静默调用插件代码）。

import type { PluginRecord } from './registry'

export interface PluginSettingsContribution {
  pluginId: string
  pluginName: string
  path: string
}

export interface PluginCommandContribution {
  pluginId: string
  pluginName: string
  command: string
}

export interface PluginContributions {
  settings: PluginSettingsContribution[]
  commands: PluginCommandContribution[]
}

const SETTINGS_PATH_RE = /^\/[A-Za-z0-9/_-]{1,199}$/
const COMMAND_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/

export function isSafeSettingsPath(raw: unknown, pluginId?: string): raw is string {
  if (typeof raw !== 'string') return false
  if (!SETTINGS_PATH_RE.test(raw)) return false
  if (raw.includes('..') || raw.includes('//')) return false
  if (raw.endsWith('/')) return false
  // 只允许指向插件自己的路由：防止插件把「设置页」当跳板导向 /terminal、/config 等宿主页
  if (pluginId && !raw.startsWith(`/${pluginId}/`)) return false
  return true
}

export function isSafeCommandId(raw: unknown): raw is string {
  return typeof raw === 'string' && COMMAND_ID_RE.test(raw)
}

export function collectPluginContributions(
  records: ReadonlyArray<Pick<PluginRecord, 'manifest' | 'enabled' | 'state'>>
): PluginContributions {
  const settings: PluginSettingsContribution[] = []
  const commands: PluginCommandContribution[] = []
  const seen = new Set<string>()
  for (const record of records) {
    // 只有 activated 的插件才安装了 renderer 路由；enabled+failed 的入口点击必白屏
    if (!record.enabled || record.state !== 'activated') continue
    const manifest = record.manifest
    const contributes = manifest.contributes
    if (!contributes) continue
    for (const path of contributes.settings ?? []) {
      if (!isSafeSettingsPath(path, manifest.id)) continue
      const key = `settings:${manifest.id}:${path}`
      if (seen.has(key)) continue
      seen.add(key)
      settings.push({ pluginId: manifest.id, pluginName: manifest.name, path })
    }
    for (const command of contributes.commands ?? []) {
      if (!isSafeCommandId(command)) continue
      const key = `command:${manifest.id}:${command}`
      if (seen.has(key)) continue
      seen.add(key)
      commands.push({ pluginId: manifest.id, pluginName: manifest.name, command })
    }
  }
  settings.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.path.localeCompare(b.path))
  commands.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.command.localeCompare(b.command))
  return { settings, commands }
}
