// electron/main/claw/channelPlugins.ts —— 渠道插件注册表：包名 / 插件 id / 受管目录 + 磁盘判定
//
// 为什么单独抽出来：渠道插件的安装与判定以前散在三处——ChannelManager 的飞书/QQ 前缀表、
// downloadManager 的微信哈希目录、ChannelsPage 保存时的按渠道分支。新增一个渠道要改三处，
// 而且「受管目录存在但包不完整」会被误判成已安装（用户点了安装却什么都没发生）。
// 现在所有渠道共用这一张表和同一套判定：包名、OpenClaw 插件 id、受管项目前缀都在这里。
//
// 注意 openclaw 插件 id 既不等于 npm 包名，也不等于 UI 的渠道 key（如 qqbot →
// openclaw-qqbot、wecom → wecom-openclaw-plugin），调用 `plugins enable` 时必须用本表的 id。

import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { ChannelPluginKey, ChannelPluginPresence } from '../../../src/types/channels'

export interface ChannelPluginSpec {
  key: ChannelPluginKey
  /** 展示名（与渠道卡片文案保持一致） */
  label: string
  /** npm 包名；2026.12.18 起裸包名会被 OpenClaw 按 ClawHub 解析，安装 spec 必须带 npm: 前缀 */
  packageName: string
  /** openclaw.json 里 plugins.entries 的插件 id */
  openclawPluginId: string
  /** 受管项目目录名前缀：<prefix>-<hash>，hash 由 openclaw 的 safePathSegmentHashed 生成 */
  projectPrefix: string
}

/**
 * 唯一真源：只列 OpenClaw 2026.11.x 真实支持的渠道插件。
 * 钉钉 / 微信公众号在 OpenClaw 里没有渠道插件（docs/channels 与 dist/extensions 均无），
 * 所以不在这张表里，UI 也不能给它们画「安装」按钮。
 */
export const CHANNEL_PLUGINS: Record<ChannelPluginKey, ChannelPluginSpec> = {
  weixin: {
    key: 'weixin',
    label: '微信',
    packageName: '@tencent-weixin/openclaw-weixin',
    openclawPluginId: 'openclaw-weixin',
    projectPrefix: 'tencent-weixin-openclaw-weixin'
  },
  qqbot: {
    key: 'qqbot',
    label: 'QQ 机器人',
    packageName: '@tencent-connect/openclaw-qqbot',
    openclawPluginId: 'openclaw-qqbot',
    projectPrefix: 'tencent-connect-openclaw-qqbot'
  },
  feishu: {
    key: 'feishu',
    label: '飞书',
    packageName: '@openclaw/feishu',
    openclawPluginId: 'feishu',
    projectPrefix: 'openclaw-feishu'
  },
  wecom: {
    key: 'wecom',
    label: '企业微信',
    packageName: '@wecom/wecom-openclaw-plugin',
    openclawPluginId: 'wecom-openclaw-plugin',
    projectPrefix: 'wecom-wecom-openclaw-plugin'
  },
  slack: {
    key: 'slack',
    label: 'Slack',
    packageName: '@openclaw/slack',
    openclawPluginId: 'slack',
    projectPrefix: 'openclaw-slack'
  }
}

/** 展示顺序：与渠道页/Setup 的排列一致 */
export const CHANNEL_PLUGIN_KEYS: ChannelPluginKey[] = ['weixin', 'qqbot', 'feishu', 'wecom', 'slack']

export function isChannelPluginKey(value: unknown): value is ChannelPluginKey {
  return typeof value === 'string' && (CHANNEL_PLUGIN_KEYS as string[]).includes(value)
}

/**
 * 把 npm 包名转成 `openclaw plugins install` 的源标识。
 *
 * OpenClaw 2026.12.18 起 CLI 默认按 ClawHub 解析裸包名，`@tencent-connect/openclaw-qqbot`
 * 会变成 `clawhub:@tencent-connect/openclaw-qqbot`，以「No clawhub:...@2026.12.18 release」
 * 失败；npm 包必须显式写 `npm:` 前缀。已带源前缀的 spec 原样返回，便于调用方透传。
 */
export function npmPluginSpec(packageName: string): string {
  const spec = packageName.trim()
  return /^(?:npm|clawhub|git|npm-pack|file):/i.test(spec) ? spec : `npm:${spec}`
}

const PLUGIN_INSTALL_LOCKS = new Map<string, Promise<void>>()

/** 插件安装互斥 key：同 dataDir/包名（忽略 npm: 源前缀与 @latest）串行，避免两条安装链交叉删目录 */
export function pluginInstallLockKey(dataDir: string, packageName: string): string {
  const bare = packageName.trim().replace(/^npm:/i, '').replace(/@latest$/i, '')
  return `${dataDir}|${bare.toLowerCase()}`
}

/** 同一个插件安装链（ChannelManager / DownloadManager）共享串行锁 */
export async function withPluginInstallLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = PLUGIN_INSTALL_LOCKS.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.then(() => gate)
  PLUGIN_INSTALL_LOCKS.set(key, queued)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (PLUGIN_INSTALL_LOCKS.get(key) === queued) PLUGIN_INSTALL_LOCKS.delete(key)
  }
}

/** 按 npm 包名反查 spec（安装命令失败回查受管目录时用） */
export function channelPluginByPackage(packageName: string): ChannelPluginSpec | undefined {
  return CHANNEL_PLUGIN_KEYS.map((key) => CHANNEL_PLUGINS[key]).find(
    (spec) => spec.packageName === packageName
  )
}

/** <dataDir>/config/.openclaw/npm/projects —— OpenClaw 受管插件项目根目录 */
export function managedProjectsDir(openClawConfigDir: string): string {
  return join(openClawConfigDir, 'npm', 'projects')
}

/**
 * 受管项目目录名是否属于该渠道插件。
 *
 * 目录名 = safePathSegmentHashed(包名) = `<prefix>-<10 位 hex>`；
 * 生成型项目还可能带 `__openclaw-generation__g-` 标记。
 * 不能只 startsWith：`openclaw-slack-huddles-<hash>` 也会匹配 `openclaw-slack` 前缀。
 * 与上游 `isPluginNpmProjectDir` 严格对齐：后缀必须是 `<10hex>` 或
 * `<10hex>__openclaw-generation__g-<16hex>`——本列表结果会被 downloadManager 用于 `rmSync`
 * 清理，宽松 includes 会把非官方受管目录也删进去。
 */
function matchesManagedProjectName(name: string, prefix: string, scoped: boolean): boolean {
  // 非 scoped 包的受管项目名没有 hash 后缀（上游 isPluginNpmProjectDir 同口径）；
  // scoped 包的 projectPrefix 已含包名哈希前缀，裸前缀/无哈希 generation 都不是官方形态。
  if (!scoped) {
    if (name === prefix) return true
    const unscopedGeneration = `${prefix}__openclaw-generation__g-`
    if (name.startsWith(unscopedGeneration)) {
      return /^[0-9a-f]{16}$/.test(name.slice(unscopedGeneration.length))
    }
  }
  if (!name.startsWith(`${prefix}-`)) return false
  const suffix = name.slice(prefix.length + 1)
  // 与上游一致：hash 为小写 hex，generation 后缀 g-<16hex>；大小写不匹配的目录不是官方受管目录。
  return /^[0-9a-f]{10}(?:__openclaw-generation__g-[0-9a-f]{16})?$/.test(suffix)
}

/** 列出属于该渠道插件的官方受管项目目录（绝对路径，按名称排序保证选取确定性）；目录读失败返回空数组 */
export function listManagedProjectDirs(
  openClawConfigDir: string,
  key: ChannelPluginKey
): string[] {
  const projectsDir = managedProjectsDir(openClawConfigDir)
  if (!existsSync(projectsDir)) return []
  try {
    return readdirSync(projectsDir)
      .filter((name) =>
        matchesManagedProjectName(
          name,
          CHANNEL_PLUGINS[key].projectPrefix,
          CHANNEL_PLUGINS[key].packageName.includes('/')
        )
      )
      // generation 项目是更新后的受管目录，存在共存时优先选它（定位/验收都吃这个顺序）；
      // 同组内按名称排序保证确定性。
      .sort((a, b) => {
        const ag = a.includes('__openclaw-generation__g-') ? 0 : 1
        const bg = b.includes('__openclaw-generation__g-') ? 0 : 1
        return ag - bg || a.localeCompare(b)
      })
      .map((name) => join(projectsDir, name))
  } catch {
    return []
  }
}

/**
 * 解析某渠道受管插件包目录（`.../node_modules/<pkg>`）。
 *
 * OpenClaw 2026.12.18 会把部分 npm 插件装进 `<prefix>-<hash>__openclaw-generation__g-...`
 * 项目目录，而不只是 `<prefix>-<hash>`。写死按哈希目录拼路径会定位不到实装包路径。
 * 只返回 package.json 的 name 与目标包一致的受管包路径（按排序后的项目名确定性取第一个）；
 * 找不到完整目标包时回退 legacyProjectName（调用方用 safePathSegmentHashed(包名) 算的传统路径），
 * 不返回写着其它包名 `package.json` 的目录。当前生产用途：`downloadManager` 环境诊断路径定位
 * （安装清理与安装验收分别走 `listManagedProjectDirs` 与 `isChannelPluginInstalled`）。
 */
export function resolveManagedPluginDir(
  openClawConfigDir: string,
  key: ChannelPluginKey,
  legacyProjectName: string
): string {
  const spec = CHANNEL_PLUGINS[key]
  const pkgParts = spec.packageName.split('/')
  const candidates = listManagedProjectDirs(openClawConfigDir, key).map((dir) =>
    join(dir, 'node_modules', ...pkgParts)
  )
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf-8')) as {
        name?: unknown
      }
      if (parsed?.name === spec.packageName) return candidate
    } catch {
      /* 无 package.json 或不可解析 → 下一候选 */
    }
  }
  return join(managedProjectsDir(openClawConfigDir), legacyProjectName, 'node_modules', ...pkgParts)
}

/**
 * 是否存在「上次安装留下、但不能用」的受管项目（空目录 / 半拷贝 / 包名不符）。
 *
 * 为什么需要它：OpenClaw 的 `plugins install` 遇到已存在的目标 package 目录会直接报
 * `plugin already exists ... (delete it first)`，只有加 `--force` 才覆盖。所以
 * ensurePlugin 在这种状态下必须强制重装，否则「点安装」永远失败（历史坑）。
 */
export function hasStaleManagedProject(
  openClawConfigDir: string,
  key: ChannelPluginKey
): boolean {
  if (listManagedProjectDirs(openClawConfigDir, key).length === 0) return false
  return !isChannelPluginInstalled(openClawConfigDir, key)
}

/**
 * 组装 `plugins install` 的 argv（纯函数，便于断言 --force 真的传给了 CLI）。
 * @param clawJsPath openclaw 入口 index.js
 */
export function buildPluginInstallArgs(
  clawJsPath: string,
  packageName: string,
  options: { force?: boolean } = {}
): string[] {
  const args = [clawJsPath, 'plugins', 'install', npmPluginSpec(packageName)]
  if (options.force) args.push('--force')
  return args
}

/**
 * 单个受管项目里插件包是否真的存在。
 * 只看目录名会把「安装回滚后残留的空目录」误判成已安装（历史 bug），
 * 因此必须要求 package.json 可解析且 name 与目标包一致。
 */
function readManagedPackage(
  openClawConfigDir: string,
  spec: ChannelPluginSpec
): { installed: boolean; version?: string } {
  for (const projectDir of listManagedProjectDirs(openClawConfigDir, spec.key)) {
    const pkgPath = join(projectDir, 'node_modules', ...spec.packageName.split('/'), 'package.json')
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { name?: unknown; version?: unknown }
      if (parsed && parsed.name === spec.packageName) {
        return {
          installed: true,
          version: typeof parsed.version === 'string' ? parsed.version : undefined
        }
      }
    } catch {
      // 残缺/半拷贝的包按未安装处理，交给 ensurePlugin 强制重装
    }
  }
  return { installed: false }
}

export function isChannelPluginInstalled(
  openClawConfigDir: string,
  key: ChannelPluginKey
): boolean {
  return readManagedPackage(openClawConfigDir, CHANNEL_PLUGINS[key]).installed
}

/** 全部渠道插件的安装态快照（渠道页/Setup 一次取完，避免逐渠道 IPC） */
export function getChannelPluginPresence(openClawConfigDir: string): ChannelPluginPresence[] {
  return CHANNEL_PLUGIN_KEYS.map((key) => {
    const spec = CHANNEL_PLUGINS[key]
    const found = readManagedPackage(openClawConfigDir, spec)
    return {
      key,
      label: spec.label,
      installed: found.installed,
      ...(found.version ? { version: found.version } : {})
    }
  })
}
