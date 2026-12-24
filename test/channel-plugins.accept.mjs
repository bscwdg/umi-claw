// test/channel-plugins.accept.mjs —— 渠道插件注册表 / ensurePlugin / IPC 行为验收
//
// 为什么需要它：飞书/QQ/微信/企微/Slack 的安装判定以前散在 ChannelManager、downloadManager、
// ChannelsPage 三处，且「受管目录存在」就被当成已安装（安装回滚残留的空目录会让 UI 跳过安装）；
// 删掉任一渠道插件后应用内没有装回的入口。本套件用真源码 + 临时受管目录 + fake ConfigManager：
//   P1 注册表判定：空目录 / 残缺包 / 包名不符 → 未安装；完整包 → 已安装（含版本）
//   P2 ensurePlugin：已装→只启用 / 缺失→安装+启用 / 装失败 / 装后仍缺 / 启用失败 / 未知 key /
//                   并发只装一次 / force 重装 / 各渠道 openclaw 插件 id 映射
//   P3 IPC 行为：key 白名单、异常转 {success:false}、presence 透传
//   P4 应用侧接线（静态）：Setup/渠道页/preload/configManager 都接上新入口
//
// 用法：node test/channel-plugins.accept.mjs

import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  writeJson,
  repoRoot
} from './_lib.mjs'

const registryPath = bundleEntry(
  'electron/main/claw/channelPlugins.ts',
  'channel-plugins-registry.mjs'
)
const managerPath = bundleEntry(
  'electron/main/channelManager.ts',
  'channel-plugins-manager.mjs'
)
const ipcPath = bundleEntry(
  'electron/main/ipc/host/channels.ts',
  'channel-plugins-ipc.mjs'
)
const dmPath = bundleEntry('electron/main/downloadManager.ts', 'channel-plugins-dm.mjs', {
  alias: ['electron=./test/fixtures/electron-stub.mjs'],
  externals: ['adm-zip']
})

const registry = await import(pathToFileURL(registryPath).href)
const { ChannelManager } = await import(pathToFileURL(managerPath).href)
const { registerChannelsIpc } = await import(pathToFileURL(ipcPath).href)
const { DownloadManager } = await import(pathToFileURL(dmPath).href)

const {
  CHANNEL_PLUGINS,
  CHANNEL_PLUGIN_KEYS,
  buildPluginInstallArgs,
  getChannelPluginPresence,
  isChannelPluginInstalled,
  npmPluginSpec,
  pluginInstallLockKey,
  withPluginInstallLock
} = registry

/**
 * 独立维护的期望表（不引用被测注册表本身）。
 * 否则 registry 里把 slack 的 projectPrefix 写错，测试会跟着生成同一个错误目录而全绿。
 */
const EXPECTED_PLUGINS = {
  weixin: {
    packageName: '@tencent-weixin/openclaw-weixin',
    openclawPluginId: 'openclaw-weixin',
    projectPrefix: 'tencent-weixin-openclaw-weixin'
  },
  qqbot: {
    packageName: '@tencent-connect/openclaw-qqbot',
    openclawPluginId: 'openclaw-qqbot',
    projectPrefix: 'tencent-connect-openclaw-qqbot'
  },
  feishu: {
    packageName: '@openclaw/feishu',
    openclawPluginId: 'feishu',
    projectPrefix: 'openclaw-feishu'
  },
  wecom: {
    packageName: '@wecom/wecom-openclaw-plugin',
    openclawPluginId: 'wecom-openclaw-plugin',
    projectPrefix: 'wecom-wecom-openclaw-plugin'
  },
  slack: {
    packageName: '@openclaw/slack',
    openclawPluginId: 'slack',
    projectPrefix: 'openclaw-slack'
  }
}

const rec = new Recorder('渠道插件注册表 / ensurePlugin / IPC 验收')
const tempDirs = []

/** 建一个 dataDir 沙盒；openclaw 配置目录 = <dataDir>/config/.openclaw */
function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'umi-channel-plugins-'))
  tempDirs.push(dir)
  return dir
}

function configDirOf(dataDir) {
  return join(dataDir, 'config', '.openclaw')
}

/**
 * 写一个受管插件项目：<configDir>/npm/projects/<prefix>-<10位hash>/node_modules/<pkg...>
 * 目录名用 EXPECTED_PLUGINS 里的显式前缀生成，不依赖被测注册表；
 * declaredName 可覆盖，用来模拟「包名不符的残缺包」。
 */
function writeManagedProject(dataDir, key, options = {}) {
  const expected = EXPECTED_PLUGINS[key]
  const {
    prefix = expected.projectPrefix,
    hash = 'deadbeef00',
    declaredName = expected.packageName,
    version = '2026.11.1',
    withPackageJson = true
  } = options
  const pkgDir = join(
    configDirOf(dataDir),
    'npm',
    'projects',
    `${prefix}-${hash}`,
    'node_modules',
    ...expected.packageName.split('/')
  )
  mkdirSync(pkgDir, { recursive: true })
  if (withPackageJson) {
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: declaredName, version }),
      'utf-8'
    )
  }
  return pkgDir
}

function keyByPackage(packageName) {
  return CHANNEL_PLUGIN_KEYS.find((key) => CHANNEL_PLUGINS[key].packageName === packageName)
}

/** fake ConfigManager：只提供 ChannelManager 真正会用到的方法 */
function makeConfigManager(dataDir, options = {}) {
  const calls = { enable: [] }
  const manager = {
    getDataDir: () => dataDir,
    getNodePath: () => process.execPath,
    getConfig: () => ({ useChineseMirror: false }),
    getOpenClawChannels: () => ({}),
    ensureOpenClawPluginEnabled: async (pluginId) => {
      calls.enable.push(pluginId)
      return options.enableResult ?? { ok: true, alreadyEnabled: false }
    }
  }
  return { manager, calls }
}

try {
  // ── P1 注册表判定 ──────────────────────────────────────────────────────────
  await rec.check('P1', '注册表：包名/id/前缀与期望表一致；空目录/残缺包/包名不符不算已安装', async () => {
    assertEq(
      CHANNEL_PLUGIN_KEYS.join(','),
      'weixin,qqbot,feishu,wecom,slack',
      '渠道插件顺序固定（UI 依此渲染）'
    )
    // 与独立期望表逐字段比对：注册表把某个前缀/插件 id 写错时这里必红
    for (const key of CHANNEL_PLUGIN_KEYS) {
      const spec = CHANNEL_PLUGINS[key]
      const expected = EXPECTED_PLUGINS[key]
      assertEq(spec.packageName, expected.packageName, `${key} 包名`)
      assertEq(spec.openclawPluginId, expected.openclawPluginId, `${key} openclaw 插件 id`)
      assertEq(spec.projectPrefix, expected.projectPrefix, `${key} 受管目录前缀`)
    }

    const dataDir = makeSandbox()
    const cfgDir = configDirOf(dataDir)
    let presence = getChannelPluginPresence(cfgDir)
    assertEq(presence.length, 5, 'presence 覆盖全部 5 个渠道插件')
    assert(
      presence.every((p) => !p.installed),
      '空受管目录：全部未安装'
    )

    // 空项目目录（安装回滚残留）：不能算已安装
    mkdirSync(join(cfgDir, 'npm', 'projects', 'openclaw-feishu-deadbeef00'), { recursive: true })
    assertEq(isChannelPluginInstalled(cfgDir, 'feishu'), false, '空目录不算已安装')

    // 包名不符的残缺包：同样不算
    writeManagedProject(dataDir, 'feishu', { declaredName: '@openclaw/not-feishu' })
    assertEq(isChannelPluginInstalled(cfgDir, 'feishu'), false, '包名不符不算已安装')

    // 前缀相近的其它插件不能误匹配（openclaw-slack-huddles 不是 openclaw-slack）
    const hudDir = join(
      cfgDir,
      'npm',
      'projects',
      'openclaw-slack-huddles-aabbccddee',
      'node_modules',
      '@openclaw',
      'slack-huddles'
    )
    mkdirSync(hudDir, { recursive: true })
    writeFileSync(
      join(hudDir, 'package.json'),
      JSON.stringify({ name: '@openclaw/slack-huddles' }),
      'utf-8'
    )
    assertEq(isChannelPluginInstalled(cfgDir, 'slack'), false, '前缀相近的其它插件不误判为 slack')

    // 完整包：算已安装，并带版本
    const dataDir2 = makeSandbox()
    writeManagedProject(dataDir2, 'feishu', { version: '2026.11.1' })
    writeManagedProject(dataDir2, 'weixin', { version: '2.4.10' })
    const cfgDir2 = configDirOf(dataDir2)
    assertEq(isChannelPluginInstalled(cfgDir2, 'feishu'), true, '完整飞书包 → 已安装')
    assertEq(isChannelPluginInstalled(cfgDir2, 'qqbot'), false, '未装渠道不误判')
    presence = getChannelPluginPresence(cfgDir2)
    assertEq(presence.find((p) => p.key === 'feishu')?.version, '2026.11.1', 'presence 带版本')
    assertEq(presence.find((p) => p.key === 'weixin')?.installed, true, 'presence 微信已安装')
    return '包名/id/前缀与期望表一致；空目录/残缺包/前缀相近插件 → 未安装'
  })

  // ── P2 ensurePlugin 行为 ──────────────────────────────────────────────────
  await rec.check('P2', 'ensurePlugin：只装缺失、装完启用、失败可读、并发只跑一次', async () => {
    // 1) 已安装 → 只启用，不再装包
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'feishu')
      const { manager: fake, calls } = makeConfigManager(dataDir)
      const installCalls = []
      const cm = new ChannelManager(fake)
      cm.installPlugin = async () => {
        installCalls.push('feishu')
        return true
      }
      const res = await cm.ensurePlugin('feishu')
      assertEq(res.success, true, '已安装 + 启用成功 → success')
      assertEq(res.installedNow, false, '已安装时 installedNow=false')
      assertEq(res.enabled, true, '返回 enabled=true')
      assertEq(installCalls.length, 0, '已安装时不得重复装包')
      assertDeepEq(calls.enable, ['feishu'], '启用的 openclaw 插件 id = feishu')
    }

    // 2) 缺失 → 安装 + 启用（installedNow=true）
    {
      const dataDir = makeSandbox()
      const { manager: fake, calls } = makeConfigManager(dataDir)
      const installCalls = []
      const cm = new ChannelManager(fake)
      cm.installPlugin = async (pkg, opts) => {
        installCalls.push({ pkg, force: opts?.force === true })
        writeManagedProject(dataDir, keyByPackage(pkg))
        return true
      }
      const res = await cm.ensurePlugin('feishu')
      assertEq(res.success, true, '缺失 → 安装 + 启用成功')
      assertEq(res.installedNow, true, '新装时 installedNow=true')
      assertEq(installCalls[0]?.pkg, '@openclaw/feishu', '安装的包名正确')
      assertEq(installCalls[0]?.force, false, '普通安装不传 force')
      assertDeepEq(calls.enable, ['feishu'], '安装后启用 feishu')
    }

    // 3) 安装抛错 → 可读失败，不启用
    {
      const dataDir = makeSandbox()
      const { manager: fake, calls } = makeConfigManager(dataDir)
      const cm = new ChannelManager(fake)
      cm.installPlugin = async () => {
        throw new Error('模拟安装失败')
      }
      const res = await cm.ensurePlugin('feishu')
      assertEq(res.success, false, '安装失败 → success=false')
      assert(String(res.error || '').includes('模拟安装失败'), '错误文案透出')
      assertEq(res.installed, false, '安装失败 installed=false')
      assertEq(calls.enable.length, 0, '安装失败时不得启用插件')
    }

    // 4) 安装命令成功但包实体仍缺 → 不能假成功
    {
      const dataDir = makeSandbox()
      const { manager: fake } = makeConfigManager(dataDir)
      const cm = new ChannelManager(fake)
      cm.installPlugin = async () => true
      const res = await cm.ensurePlugin('feishu')
      assertEq(res.success, false, '装后仍缺包 → 不能报 success')
      assert(String(res.error || '').includes('找不到完整插件包'), '错误说明指向包实体缺失')
    }

    // 5) 启用失败 → installed=true 但 enabled=false，错误透出
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'qqbot')
      const { manager: fake } = makeConfigManager(dataDir, {
        enableResult: { ok: false, alreadyEnabled: false, error: '插件在 plugins.deny 黑名单里' }
      })
      const cm = new ChannelManager(fake)
      cm.installPlugin = async () => true
      const res = await cm.ensurePlugin('qqbot')
      assertEq(res.success, false, '启用失败 → success=false')
      assertEq(res.installed, true, '包已安装 installed=true')
      assertEq(res.enabled, false, 'enabled=false')
      assert(String(res.error || '').includes('deny'), '启用失败原因透出')
    }

    // 6) 未知 key → 明确拒绝，不装不启用
    {
      const dataDir = makeSandbox()
      const { manager: fake, calls } = makeConfigManager(dataDir)
      const cm = new ChannelManager(fake)
      let installed = false
      cm.installPlugin = async () => {
        installed = true
        return true
      }
      const res = await cm.ensurePlugin('dingtalk')
      assertEq(res.success, false, '未知渠道（钉钉无插件）→ 拒绝')
      assert(!installed, '未知渠道不得触发安装')
      assertEq(calls.enable.length, 0, '未知渠道不得启用插件')
    }

    // 7) 并发单飞：同一渠道只装一次
    {
      const dataDir = makeSandbox()
      const { manager: fake } = makeConfigManager(dataDir)
      let installCount = 0
      const cm = new ChannelManager(fake)
      cm.installPlugin = async (pkg) => {
        installCount += 1
        await new Promise((resolve) => setTimeout(resolve, 20))
        writeManagedProject(dataDir, keyByPackage(pkg))
        return true
      }
      const [a, b] = await Promise.all([cm.ensurePlugin('feishu'), cm.ensurePlugin('feishu')])
      assertEq(installCount, 1, '并发 ensure 只执行一次安装')
      assertEq(a.success && b.success, true, '两个调用方拿到同一成功结果')
    }

    // 8) force 重装：已安装也再装一次，且带 --force
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'feishu')
      const { manager: fake } = makeConfigManager(dataDir)
      const installCalls = []
      const cm = new ChannelManager(fake)
      cm.installPlugin = async (pkg, opts) => {
        installCalls.push({ pkg, force: opts?.force === true })
        return true
      }
      const res = await cm.ensurePlugin('feishu', { force: true })
      assertEq(res.success, true, 'force 重装成功')
      assertEq(installCalls.length, 1, 'force 时即使已安装也执行安装')
      assertEq(installCalls[0]?.force, true, 'force 必须透传到 plugins install --force')
    }

    // 9) 各渠道 openclaw 插件 id 映射（enable 用错 id 会「装好但不加载」）
    {
      const cases = [
        ['weixin', 'openclaw-weixin'],
        ['qqbot', 'openclaw-qqbot'],
        ['feishu', 'feishu'],
        ['wecom', 'wecom-openclaw-plugin'],
        ['slack', 'slack']
      ]
      for (const [key, expectedPluginId] of cases) {
        const dataDir = makeSandbox()
        writeManagedProject(dataDir, key)
        const { manager: fake, calls } = makeConfigManager(dataDir)
        const cm = new ChannelManager(fake)
        cm.installPlugin = async () => true
        const res = await cm.ensurePlugin(key)
        assertEq(res.success, true, `${key} ensure 成功`)
        assertEq(calls.enable.at(-1), expectedPluginId, `${key} 启用 id 必须是 ${expectedPluginId}`)
      }
    }

    // 10) 残留空项目（安装回滚/半拷贝）：普通 install 会报 already exists，必须自动 --force
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'feishu', { withPackageJson: false })
      const { manager: fake, calls } = makeConfigManager(dataDir)
      const installCalls = []
      const cm = new ChannelManager(fake)
      cm.installPlugin = async (pkg, opts) => {
        installCalls.push({ pkg, force: opts?.force === true })
        writeManagedProject(dataDir, 'feishu') // 模拟 --force 覆盖成功
        return true
      }
      const res = await cm.ensurePlugin('feishu')
      assertEq(res.success, true, '残留目录也能一键装回')
      assertEq(res.installedNow, true, '装回后 installedNow=true')
      assertEq(installCalls[0]?.force, true, '检测到残留项目必须自动 --force')
      assertDeepEq(calls.enable, ['feishu'], '重装后启用 feishu')
    }

    // 11) --force 真的进了 CLI argv（纯函数，防止「参数没拼上」回归）
    {
      assertDeepEq(
        buildPluginInstallArgs('C:/claw/index.js', '@openclaw/feishu'),
        ['C:/claw/index.js', 'plugins', 'install', 'npm:@openclaw/feishu'],
        '普通安装 argv（2026.12 起裸包名会被当 ClawHub，必须带 npm: 前缀）'
      )
      const forced = buildPluginInstallArgs('C:/claw/index.js', '@openclaw/feishu', {
        force: true
      })
      assertDeepEq(
        forced,
        ['C:/claw/index.js', 'plugins', 'install', 'npm:@openclaw/feishu', '--force'],
        'force 安装 argv 必须追加 --force'
      )
      assertEq(npmPluginSpec('@openclaw/slack'), 'npm:@openclaw/slack', '裸 npm 包名补 npm: 前缀')
      assertEq(
        npmPluginSpec('npm:@openclaw/slack'),
        'npm:@openclaw/slack',
        '已有源前缀原样透传，不重复拼接'
      )
      assertEq(npmPluginSpec('file:../local-pkg'), 'file:../local-pkg', 'file: 本地 spec 原样透传')
      const dmSrc = readFileSync(join(repoRoot, 'electron', 'main', 'downloadManager.ts'), 'utf8')
      const wxBody = dmSrc.slice(
        dmSrc.indexOf('private async _installWeixinChannelPlugin('),
        dmSrc.indexOf('private async _installQQBotChannelPlugin(')
      )
      const qqBody = dmSrc.slice(
        dmSrc.indexOf('private async _installQQBotChannelPlugin('),
        dmSrc.indexOf('private _assembleWeixinPluginManually(')
      )
      assert(
        wxBody.includes('npmPluginSpec(WEIXIN_PLUGIN_PACKAGE)'),
        '初始化安装微信插件必须带 npm: 源标识'
      )
      assert(
        qqBody.includes('npmPluginSpec(QQBOT_PLUGIN_PACKAGE)'),
        '初始化安装 QQ 机器人插件必须带 npm: 源标识'
      )
    }
    return '已装/缺失/装失败/装后仍缺/启用失败/未知 key/单飞/force/残留重装/id 映射 全部符合'
  })

  // ── P3 IPC 行为 ───────────────────────────────────────────────────────────
  await rec.check('P3', 'IPC：ensurePlugin 白名单 + 异常转失败 + presence 透传', async () => {
    const handlers = new Map()
    const ipc = { handle: (channel, fn) => handlers.set(channel, fn) }
    const ensureCalls = []
    const presence = [{ key: 'feishu', label: '飞书', installed: false }]
    const deps = {
      isPluginInstalled: () => true,
      installPlugin: async () => true,
      prepareQQBotLogin: async () => ({ success: true }),
      getChannelStatuses: () => [],
      ensureChannelPlugin: async (key, force) => {
        ensureCalls.push({ key, force })
        return { success: true, key, installed: true, installedNow: false, enabled: true }
      },
      getChannelPluginPresence: () => presence
    }
    registerChannelsIpc(ipc, deps)
    for (const channel of [
      'channels:isPluginInstalled',
      'channels:installPlugin',
      'channels:prepareQQBotLogin',
      'channels:getStatuses',
      'channels:ensurePlugin',
      'channels:getPluginPresence'
    ]) {
      assert(handlers.has(channel), `应注册 ${channel}`)
    }

    const ensureHandler = handlers.get('channels:ensurePlugin')
    const rejected = await ensureHandler(null, 'evil-pkg', false)
    assertEq(rejected.success, false, '非注册表 key 直接拒绝')
    assertEq(ensureCalls.length, 0, '被拒绝的 key 不得下沉到主进程')

    const ok = await ensureHandler(null, 'feishu', true)
    assertEq(ok.success, true, '合法 key 正常透传')
    assertDeepEq(ensureCalls[0], { key: 'feishu', force: true }, 'force 参数透传')

    // 主进程抛异常 → IPC 必须转成 {success:false}
    const handlers2 = new Map()
    registerChannelsIpc(
      { handle: (channel, fn) => handlers2.set(channel, fn) },
      { ...deps, ensureChannelPlugin: async () => { throw new Error('模拟 IPC 抛错') } }
    )
    const thrown = await handlers2.get('channels:ensurePlugin')(null, 'feishu', false)
    assertEq(thrown.success, false, '抛异常 → success=false（不能 reject 到渲染端）')
    assert(String(thrown.error || '').includes('模拟 IPC 抛错'), '异常信息透出')

    const got = await handlers.get('channels:getPluginPresence')(null)
    assertDeepEq(got, presence, 'presence 原样透传')
    return '白名单/异常/透传 正确'
  })

  // ── P4 应用侧接线（静态） ─────────────────────────────────────────────────
  await rec.check('P4', '接线：Setup/渠道页/preload/configManager 都接上统一入口', async () => {
    const setup = readFileSync(join(repoRoot, 'src', 'views', 'Setup.vue'), 'utf-8')
    const page = readFileSync(join(repoRoot, 'src', 'views', 'ChannelsPage.vue'), 'utf-8')
    const cfgSrc = readFileSync(join(repoRoot, 'electron', 'main', 'configManager.ts'), 'utf-8')
    const preload = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
    const dm = readFileSync(join(repoRoot, 'electron', 'main', 'downloadManager.ts'), 'utf-8')

    assert(/channelPluginsText/.test(setup), 'Setup 按 channelPlugins 渲染文案')
    assert(
      !/微信\/飞书\/企业微信\/钉钉\/Slack 已就绪/.test(setup),
      'Setup 不得再写「全部渠道已就绪」（飞书/钉钉都不成立）'
    )
    assert(/getPluginPresence/.test(page), '渠道页读取插件安装态')
    assert(/ensurePlugin\(/.test(page), '渠道页接上 ensurePlugin')
    assert(/groupAllowFrom/.test(page), '渠道页提供群白名单字段')
    assert(
      /feishuHadGroupAllowFrom/.test(page),
      '渠道页必须区分「原来有没有白名单字段」，否则升级后首次保存会写 [] 覆盖已有白名单'
    )
    assert(/getChannelPluginPresence/.test(dm), 'downloadManager 返回全量插件安装态')
    assert(
      /isChannelPluginInstalled\(openClawPaths\.configDir\(dataDir\), 'weixin'\)/.test(dm),
      '初始化/更新的微信安装必须用「包完整」判定（否则半拷贝会被当成已安装并跳过）'
    )
    assert(
      /isChannelPluginInstalled\(openClawPaths\.configDir\(dataDir\), 'qqbot'\)/.test(dm),
      '初始化/更新的 QQ 安装必须用「包完整」判定'
    )
    assert(/HOST_IPC\.channelsEnsurePlugin/.test(preload), 'preload 暴露 channels:ensurePlugin')
    assert(/HOST_IPC\.channelsGetPluginPresence/.test(preload), 'preload 暴露 channels:getPluginPresence')
    assert(/buildFeishuChannelPatch/.test(cfgSrc), 'configManager 用纯函数决定飞书配置写/删')
    assert(/isChannelPluginInstalled/.test(cfgSrc), 'configManager 的插件判定走注册表')
    assert(
      /pluginInstalled:\s*this\._isManagedChannelPluginInstalled\('feishu'\)/.test(cfgSrc),
      'configManager 必须把真实安装态传给纯函数（硬编码 true 会让「未安装不写」守卫失效）'
    )
    return 'Setup/渠道页/preload/configManager/downloadManager 接线齐全'
  })

  // ── P5 OpenClaw 2026.12.18 generation 受管目录兼容（downloadManager 受管路径解析/清理/验收） ──
  await rec.check('P5', '受管目录解析纯函数：兼容 generation 定位、只认包名匹配且严格排除非上游命名空间', async () => {
    const { resolveManagedPluginDir } = registry
    assertEq(typeof resolveManagedPluginDir, 'function', 'channelPlugins.ts 导出 resolveManagedPluginDir')
    const legacyName = 'tencent-weixin-openclaw-weixin-7783ac86ba'
    const legacyPkgOf = (dataDir) =>
      join(
        configDirOf(dataDir),
        'npm',
        'projects',
        legacyName,
        'node_modules',
        '@tencent-weixin',
        'openclaw-weixin'
      )

    // 1) 尚未安装：回退到传统确定性哈希目录（供首次安装/手动组装兜底定位）
    {
      const dataDir = makeSandbox()
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        legacyPkgOf(dataDir),
        '无受管项目时回退传统哈希目录'
      )
    }

    // 2) 只有 generation 目录：必须返回 generation 目录里的包路径（旧代码返回不存在的旧哈希目录）
    {
      const dataDir = makeSandbox()
      const genPkg = writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-c13912b2e206a762',
        version: '2.4.10'
      })
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        genPkg,
        'generation 受管目录里的完整包必须被定位到'
      )
    }

    // 3) 旧目录残留错包 package.json + generation 完整包 → 优先返回包名匹配的真实包
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba',
        declaredName: 'wrong-package-name'
      })
      const genPkg = writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-0f65a615d5f4b4ed'
      })
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        genPkg,
        '包名匹配的受管包优先于只有空壳/错包名的旧目录'
      )
    }

    // 4) 前缀相似的无关目录（非 <hash> 也非 generation 后缀）绝不能被误认
    {
      const dataDir = makeSandbox()
      const decoy = join(
        configDirOf(dataDir),
        'npm',
        'projects',
        'tencent-weixin-openclaw-weixin-huddles-abcdef1234',
        'node_modules',
        '@tencent-weixin',
        'openclaw-weixin'
      )
      mkdirSync(decoy, { recursive: true })
      writeFileSync(
        join(decoy, 'package.json'),
        JSON.stringify({ name: '@tencent-weixin/openclaw-weixin', version: '9.9.9' }),
        'utf-8'
      )
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        legacyPkgOf(dataDir),
        '非哈希后缀的同名前缀目录不得被当作受管目录'
      )
    }

    // 5) QQ 同样可能装到 generation 目录：纯函数定位也要覆盖
    {
      const dataDir = makeSandbox()
      const qqGenPkg = writeManagedProject(dataDir, 'qqbot', {
        hash: 'a7ec020d86__openclaw-generation__g-1122334455667788',
        version: '2.0.4'
      })
      assertEq(
        resolveManagedPluginDir(
          configDirOf(dataDir),
          'qqbot',
          'tencent-connect-openclaw-qqbot-a7ec020d86'
        ),
        qqGenPkg,
        'QQ 插件装在 generation 目录时同样定位到实际包目录'
      )
    }

    // 6) 非上游官方命名形状（裸前缀、伪 generation 后缀）既不算已安装，也不进入受管解析（避免宽松删除误伤）
    for (const bogusDirName of [
      'tencent-weixin-openclaw-weixin',
      'tencent-weixin-openclaw-weixin-7783ac86ba__openclaw-generation__not-a-g-hash',
      'tencent-weixin-openclaw-weixin-7783ac86ba__openclaw-generation__g-abc',
      'tencent-weixin-openclaw-weixin-7783AC86BA',
      'tencent-weixin-openclaw-weixin-7783ac86ba__openclaw-generation__g-ABCDEF1234567890',
      'tencent-weixin-openclaw-weixin__openclaw-generation__g-0123456789abcdef'
    ]) {
      const dataDir = makeSandbox()
      const bogusPkg = join(
        configDirOf(dataDir),
        'npm',
        'projects',
        bogusDirName,
        'node_modules',
        '@tencent-weixin',
        'openclaw-weixin'
      )
      mkdirSync(bogusPkg, { recursive: true })
      writeFileSync(
        join(bogusPkg, 'package.json'),
        JSON.stringify({ name: '@tencent-weixin/openclaw-weixin', version: '1.0.0-bogus' }),
        'utf-8'
      )
      assertEq(isChannelPluginInstalled(configDirOf(dataDir), 'weixin'), false, `${bogusDirName} 不算已安装`)
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        legacyPkgOf(dataDir),
        `${bogusDirName} 不进入受管目录解析`
      )
    }

    // 7) generation 目录里只有错包 package.json → 回退传统哈希路径，不返回错包路径
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-abcdef1234567890',
        declaredName: 'some-other-package'
      })
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        legacyPkgOf(dataDir),
        '错包名的 package.json 不得被当成目标插件返回'
      )
    }

    // 8) legacy 与 generation 都是完整包 → 优先返回更新的 generation 目录
    {
      const dataDir = makeSandbox()
      writeManagedProject(dataDir, 'weixin', { hash: '7783ac86ba', version: '1.0.0' })
      const genPkg = writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-c13912b2e206a762',
        version: '2.4.10'
      })
      assertEq(
        resolveManagedPluginDir(configDirOf(dataDir), 'weixin', legacyName),
        genPkg,
        'legacy 与 generation 共存时优先定位 generation 包'
      )
    }
    return 'generation 定位/严格上游命名空间/错包排除 全部符合'
  })

  // ── P6 DownloadManager 真源码行为：受管安装清理/验收与手动组装（对抗静态文本断言假绿） ──
  await rec.check('P6', 'DownloadManager 真实例行为：generation 定位/清理残缺/不假成功/force 重装/手动组装清残留', async () => {
    const writeFakeCli = (dataDir) => {
      const clawDir = join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'dist')
      mkdirSync(clawDir, { recursive: true })
      writeFileSync(
        join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'package.json'),
        JSON.stringify({ name: 'openclaw', version: '2026.12.18', type: 'commonjs' }),
        'utf-8'
      )
      // 先记录真实 argv 再读模式文件：保证「本不该调 CLI」分支一旦误调 CLI 必留下调用记录
      const src = `const fs = require('node:fs')
const path = require('node:path')
const DATA_DIR = ${JSON.stringify(dataDir)}
const PROJECTS = path.join(DATA_DIR, 'config', '.openclaw', 'npm', 'projects')
fs.appendFileSync(path.join(DATA_DIR, 'fake-oc-calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8')
const mode = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fake-oc-mode.json'), 'utf8'))
fs.mkdirSync(PROJECTS, { recursive: true })
const INFO = {
  weixin: { prefix: 'tencent-weixin-openclaw-weixin-', pkgRel: ['@tencent-weixin', 'openclaw-weixin'], pkgName: '@tencent-weixin/openclaw-weixin' },
  qqbot: { prefix: 'tencent-connect-openclaw-qqbot-', pkgRel: ['@tencent-connect', 'openclaw-qqbot'], pkgName: '@tencent-connect/openclaw-qqbot' }
}
const info = INFO[mode.plugin]
if (!info) { console.error('unknown fake plugin'); process.exit(2) }
const existing = fs.readdirSync(PROJECTS).filter((n) => n.startsWith(info.prefix))
if (mode.action === 'noop-ok') { process.exit(0) }
if (existing.length > 0) { console.error('plugin already exists: ' + existing.join(',')); process.exit(1) }
const pkgDir = path.join(PROJECTS, mode.targetDirName, 'node_modules', ...info.pkgRel)
fs.mkdirSync(pkgDir, { recursive: true })
fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: info.pkgName, version: mode.version || '9.9.9' }), 'utf8')
fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = {}\\n', 'utf8')
if (mode.action === 'install-gen-nonzero') { console.error('config warning after install'); process.exit(1) }
process.exit(0)
`
      writeFileSync(join(clawDir, 'index.js'), src, 'utf-8')
    }
    const writeMode = (dataDir, mode) =>
      writeFileSync(join(dataDir, 'fake-oc-mode.json'), JSON.stringify(mode), 'utf-8')
    const makeDm = (dataDir) =>
      new DownloadManager({
        getDataDir: () => dataDir,
        getNodePath: () => process.execPath,
        getConfig: () => ({ port: 3213, useChineseMirror: false })
      })
    const legacyWxProj = 'tencent-weixin-openclaw-weixin-7783ac86ba'
    const genDirOf = (base, genKey) => `${base}__openclaw-generation__g-${genKey}`
    const projectsRoot = (dataDir) => join(configDirOf(dataDir), 'npm', 'projects')
    const projCount = (dataDir, prefix) =>
      readdirSync(projectsRoot(dataDir)).filter((n) => n.startsWith(prefix)).length
    const callsFileOf = (dataDir) => join(dataDir, 'fake-oc-calls.log')
    const readCalls = (dataDir) =>
      readFileSync(callsFileOf(dataDir), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // 预置其它渠道完整项目（feishu）与无关目录 keep-me，验证清理绝不越界删兄弟/父目录
    const seedSiblings = (dataDir) => {
      const feishuPkg = writeManagedProject(dataDir, 'feishu', { version: '2026.12.18-feishu' })
      const keepDir = join(projectsRoot(dataDir), 'keep-me-unrelated')
      mkdirSync(keepDir, { recursive: true })
      writeFileSync(join(keepDir, 'marker.txt'), 'keep', 'utf-8')
      return { feishuPkg, keepDir }
    }
    const assertSiblingsIntact = (dataDir, sibs, label) => {
      assert(existsSync(sibs.feishuPkg), `${label}：飞书兄弟受管项目未被误删`)
      assert(isChannelPluginInstalled(configDirOf(dataDir), 'feishu'), `${label}：飞书包仍完整可用`)
      assert(existsSync(sibs.keepDir) && existsSync(join(sibs.keepDir, 'marker.txt')), `${label}：无关 keep-me 目录未被误删`)
    }

    // 1) 实例方法 _getWeixinManagedPluginDir 返回值验证（行为断言，杀死「调了函数但丢弃返回值」变异）
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      const dm = makeDm(dataDir)
      const genPkg = writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-c13912b2e206a762',
        version: '2.4.10'
      })
      assertEq(dm._getWeixinManagedPluginDir(), genPkg, '实例 _getWeixinManagedPluginDir 返回实际 generation 包路径')
      rmSync(genPkg, { recursive: true, force: true })
      assertEq(
        dm._getWeixinManagedPluginDir(),
        join(configDirOf(dataDir), 'npm', 'projects', legacyWxProj, 'node_modules', '@tencent-weixin', 'openclaw-weixin'),
        '无完整包时实例方法回退传统哈希路径'
      )
    }

    // 2) 微信残缺 generation 项目必须真被删掉再装；假 CLI 模拟官方「目录已存在就拒装」
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      const brokenProj = join(
        projectsRoot(dataDir),
        genDirOf('tencent-weixin-openclaw-weixin-7783ac86ba', '1111111111111111')
      )
      mkdirSync(brokenProj, { recursive: true })
      writeFileSync(join(brokenProj, 'partial.tmp'), 'half-copied', 'utf-8')
      const sibs = seedSiblings(dataDir)
      assertEq(isChannelPluginInstalled(configDirOf(dataDir), 'weixin'), false, '前置：残缺目录不算已安装')
      writeMode(dataDir, {
        plugin: 'weixin',
        action: 'install-gen',
        version: '2.0.0-test',
        targetDirName: genDirOf('tencent-weixin-openclaw-weixin-7783ac86ba', '0123456789abcdef')
      })
      const dm = makeDm(dataDir)
      const ok = await dm._installWeixinChannelPlugin(false, false)
      assertEq(ok, true, '清理残缺 generation 项目后安装成功')
      assertEq(existsSync(brokenProj), false, '残缺 generation 项目目录确实被删除')
      assertEq(projCount(dataDir, 'tencent-weixin-openclaw-weixin-'), 1, '装完后只剩一个新受管项目')
      assertEq(
        getChannelPluginPresence(configDirOf(dataDir)).find((p) => p.key === 'weixin')?.version,
        '2.0.0-test',
        '新装 generation 包可被完整包检测识别（版本一致）'
      )
      assertSiblingsIntact(dataDir, sibs, '微信残缺清理')
      assertDeepEq(
        readCalls(dataDir),
        [['plugins', 'install', 'npm:@tencent-weixin/openclaw-weixin@latest']],
        '微信真实 CLI argv 必须为 plugins install + npm: 包 spec（只调 1 次）'
      )
    }

    // 3) CLI 退出 0 但没写出完整包：绝不能报安装成功（QQ 直接 false，微信无核心包可兜底也 false）
    {
      const dWx = makeSandbox()
      writeFakeCli(dWx)
      writeMode(dWx, { plugin: 'weixin', action: 'noop-ok' })
      assertEq(await makeDm(dWx)._installWeixinChannelPlugin(false, false), false, '微信 CLI 0 但无完整包 → 不假成功')
      const dQq = makeSandbox()
      writeFakeCli(dQq)
      writeMode(dQq, { plugin: 'qqbot', action: 'noop-ok' })
      assertEq(await makeDm(dQq)._installQQBotChannelPlugin(false, false), false, 'QQ CLI 0 但无完整包 → 不假成功')
    }

    // 4) QQ 残缺 generation 项目同样真清理（行为断言，杀死 QQ pre-clean 遍历空数组变异）
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      const brokenProj = join(
        projectsRoot(dataDir),
        genDirOf('tencent-connect-openclaw-qqbot-a7ec020d86', '2222222222222222')
      )
      mkdirSync(brokenProj, { recursive: true })
      const sibs = seedSiblings(dataDir)
      writeMode(dataDir, {
        plugin: 'qqbot',
        action: 'install-gen',
        version: '2.1.0-test',
        targetDirName: genDirOf('tencent-connect-openclaw-qqbot-a7ec020d86', '0123456789abcdef')
      })
      const ok = await makeDm(dataDir)._installQQBotChannelPlugin(false, false)
      assertEq(ok, true, 'QQ 残缺 generation 项目清理后安装成功')
      assertEq(existsSync(brokenProj), false, 'QQ 残缺 generation 目录确实被删除')
      assertEq(
        getChannelPluginPresence(configDirOf(dataDir)).find((p) => p.key === 'qqbot')?.version,
        '2.1.0-test',
        'QQ 新包版本可识别'
      )
      assertSiblingsIntact(dataDir, sibs, 'QQ 残缺清理')
      assertDeepEq(
        readCalls(dataDir),
        [['plugins', 'install', 'npm:@tencent-connect/openclaw-qqbot@latest']],
        'QQ 真实 CLI argv 必须为 plugins install + npm: 包 spec（只调 1 次）'
      )
    }

    // 5) force=true：清掉旧完整 generation 目录再装新版
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      writeManagedProject(dataDir, 'weixin', {
        hash: '7783ac86ba__openclaw-generation__g-aaaaaaaaaaaaaaaa',
        version: '1.0.0-old'
      })
      const oldProjDir = join(projectsRoot(dataDir), genDirOf('tencent-weixin-openclaw-weixin-7783ac86ba', 'aaaaaaaaaaaaaaaa'))
      const sibs = seedSiblings(dataDir)
      writeMode(dataDir, {
        plugin: 'weixin',
        action: 'install-gen',
        version: '2.0.0-new',
        targetDirName: genDirOf('tencent-weixin-openclaw-weixin-7783ac86ba', '0123456789abcdef')
      })
      const ok = await makeDm(dataDir)._installWeixinChannelPlugin(false, true)
      assertEq(ok, true, 'force 重装成功')
      assertEq(existsSync(oldProjDir), false, 'force 时旧完整 generation 项目目录被清理')
      assertEq(
        getChannelPluginPresence(configDirOf(dataDir)).find((p) => p.key === 'weixin')?.version,
        '2.0.0-new',
        'force 后只剩新版本包'
      )
      assertSiblingsIntact(dataDir, sibs, '微信 force 清理')
      assertDeepEq(readCalls(dataDir), [['plugins', 'install', 'npm:@tencent-weixin/openclaw-weixin@latest']])
    }

    // 6) CLI 因无关告警非零退出但包已完整写出 → 仍判安装成功（保留既有容错语义）
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      writeMode(dataDir, {
        plugin: 'qqbot',
        action: 'install-gen-nonzero',
        version: '2.0.4-ok',
        targetDirName: genDirOf('tencent-connect-openclaw-qqbot-a7ec020d86', '0123456789abcdef')
      })
      assertEq(await makeDm(dataDir)._installQQBotChannelPlugin(false, false), true, 'QQ 非零退出但包完整 → true')
    }

    // 7) 手动组装真跑：清掉残留 generation 目录，落到传统 <hash> 目录且版本与源包一致
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      const coreWx = join(dataDir, 'openclaw', 'node_modules', '@tencent-weixin', 'openclaw-weixin')
      mkdirSync(coreWx, { recursive: true })
      writeFileSync(
        join(coreWx, 'package.json'),
        JSON.stringify({ name: '@tencent-weixin/openclaw-weixin', version: '3.3.3-src', dependencies: {} }),
        'utf-8'
      )
      writeFileSync(join(coreWx, 'index.js'), 'module.exports = {}\n', 'utf-8')

      const staleGenProj = join(
        projectsRoot(dataDir),
        genDirOf('tencent-weixin-openclaw-weixin-7783ac86ba', 'bbbbbbbbbbbbbbbb')
      )
      mkdirSync(staleGenProj, { recursive: true })
      writeFileSync(join(staleGenProj, 'leftover.bin'), 'stale', 'utf-8')
      const sibs = seedSiblings(dataDir)

      const dm = makeDm(dataDir)
      const ok = dm._assembleWeixinPluginManually()
      assertEq(ok, true, '手动组装返回 true')
      assertEq(existsSync(staleGenProj), false, '手动组装前残留的 generation 目录被真实删除')
      const assembledProj = join(projectsRoot(dataDir), legacyWxProj)
      assert(existsSync(join(assembledProj, 'package.json')), '组装写入受管项目清单')
      assertEq(
        getChannelPluginPresence(configDirOf(dataDir)).find((p) => p.key === 'weixin')?.version,
        '3.3.3-src',
        '组装后只有 legacy 完整包且版本来自源包'
      )
      assertEq(isChannelPluginInstalled(configDirOf(dataDir), 'weixin'), true, '组装结果通过包完整判定')
      assertSiblingsIntact(dataDir, sibs, '手动组装清理')
    }

    // 8) 已安装完整包 + force=false：直接跳过，绝不能清掉可用包或调用 CLI（杀 CP-NEW1/CP-NEW3）
    {
      const dWx = makeSandbox()
      writeFakeCli(dWx)
      writeManagedProject(dWx, 'weixin', { version: '2.4.10' })
      writeMode(dWx, { plugin: 'weixin', action: 'noop-ok' })
      assertEq(await makeDm(dWx)._installWeixinChannelPlugin(false, false), true, '微信已装 force=false 直接成功')
      assert(!existsSync(callsFileOf(dWx)), '微信已装 force=false 完全不调用 plugins install CLI')
      assertEq(getChannelPluginPresence(configDirOf(dWx)).find((p) => p.key === 'weixin')?.version, '2.4.10', '原有可用包版本未被重装改动')

      const dQq = makeSandbox()
      writeFakeCli(dQq)
      writeManagedProject(dQq, 'qqbot', { version: '2.0.4' })
      writeMode(dQq, { plugin: 'qqbot', action: 'noop-ok' })
      assertEq(await makeDm(dQq)._installQQBotChannelPlugin(false, false), true, 'QQ 已装 force=false 直接成功')
      assert(!existsSync(callsFileOf(dQq)), 'QQ 已装 force=false 完全不调用 plugins install CLI')
      assertEq(getChannelPluginPresence(configDirOf(dQq)).find((p) => p.key === 'qqbot')?.version, '2.0.4', 'QQ 原有可用包版本未改动')
    }

    // 9) QQ force=true：即使已有完整包也必须清理重装（杀 CP-NEW2 去掉 force || 的变异）
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      writeManagedProject(dataDir, 'qqbot', {
        hash: 'a7ec020d86__openclaw-generation__g-cccccccccccccccc',
        version: '1.0.0-qq-old'
      })
      const oldQqProjDir = join(
        projectsRoot(dataDir),
        genDirOf('tencent-connect-openclaw-qqbot-a7ec020d86', 'cccccccccccccccc')
      )
      const sibs = seedSiblings(dataDir)
      writeMode(dataDir, {
        plugin: 'qqbot',
        action: 'install-gen',
        version: '2.0.4-qq-new',
        targetDirName: genDirOf('tencent-connect-openclaw-qqbot-a7ec020d86', '0123456789abcdef')
      })
      const ok = await makeDm(dataDir)._installQQBotChannelPlugin(false, true)
      assertEq(ok, true, 'QQ force=true 强制重装返回 true')
      assertEq(existsSync(oldQqProjDir), false, 'QQ force=true 清掉旧完整 generation 目录')
      assertEq(getChannelPluginPresence(configDirOf(dataDir)).find((p) => p.key === 'qqbot')?.version, '2.0.4-qq-new', 'QQ force 后版本更新')
      assertSiblingsIntact(dataDir, sibs, 'QQ force 清理')
      assertDeepEq(readCalls(dataDir), [['plugins', 'install', 'npm:@tencent-connect/openclaw-qqbot@latest']])
    }

    // 10) 手动组装源包 name 不符：组装结果不满足包完整判定，方法必须返回 false（杀 return true 写死变异）
    {
      const dataDir = makeSandbox()
      writeFakeCli(dataDir)
      const coreWx = join(dataDir, 'openclaw', 'node_modules', '@tencent-weixin', 'openclaw-weixin')
      mkdirSync(coreWx, { recursive: true })
      writeFileSync(
        join(coreWx, 'package.json'),
        JSON.stringify({ name: 'wrong-source-name', version: '1.0.0' }),
        'utf-8'
      )
      const openclawPkg = join(dataDir, 'openclaw', 'node_modules', 'openclaw')
      mkdirSync(openclawPkg, { recursive: true })
      writeFileSync(
        join(openclawPkg, 'package.json'),
        JSON.stringify({ name: 'openclaw', version: '2026.12.18' }),
        'utf-8'
      )
      const dm = makeDm(dataDir)
      assertEq(
        dm._assembleWeixinPluginManually(),
        false,
        '源包 name 不符时手动组装结果不满足包完整判定，必须返回 false'
      )
    }
    return '真子进程安装/清理/不假成功/force/手动组装 行为断言全部通过'
  })

  await rec.check('P7', '插件安装锁：同 key 串行、不同 key 并行；key 忽略 npm: 前缀与 @latest', async () => {
    assertEq(
      pluginInstallLockKey('D:/data', 'npm:@tencent-weixin/openclaw-weixin@latest'),
      'D:/data|@tencent-weixin/openclaw-weixin',
      'key 归一化'
    )
    const key = pluginInstallLockKey('D:/lock-test', '@tencent-weixin/openclaw-weixin')
    const order = []
    let releaseFirst = null
    const first = withPluginInstallLock(key, async () => {
      order.push('first-start')
      await new Promise((resolve) => {
        releaseFirst = resolve
      })
      order.push('first-end')
      return 1
    })
    const second = withPluginInstallLock(key, async () => {
      order.push('second-start')
      return 2
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assertDeepEq(order, ['first-start'], '同 key 第二任务必须等第一任务完成')
    releaseFirst()
    assertDeepEq(await Promise.all([first, second]), [1, 2], '两任务结果按序返回')
    assertDeepEq(order, ['first-start', 'first-end', 'second-start'], '同 key 严格串行')

    const order2 = []
    let releaseA = null
    const a = withPluginInstallLock('D:/lock-test|a', async () => {
      order2.push('a-start')
      await new Promise((resolve) => {
        releaseA = resolve
      })
      return 'a'
    })
    const b = withPluginInstallLock('D:/lock-test|b', async () => {
      order2.push('b-start')
      return 'b'
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assertDeepEq(order2, ['a-start', 'b-start'], '不同 key 并行执行')
    releaseA()
    assertDeepEq(await Promise.all([a, b]), ['a', 'b'], '不同 key 结果正确')
    const cmSrc = readFileSync(join(repoRoot, 'electron', 'main', 'channelManager.ts'), 'utf8')
    const dmSrc = readFileSync(join(repoRoot, 'electron', 'main', 'downloadManager.ts'), 'utf8')
    assert(
      cmSrc.includes('withPluginInstallLock(pluginInstallLockKey(this.dataDir, pluginPkg)'),
      'ChannelManager.installPlugin 必须走安装锁'
    )
    assert(
      dmSrc.includes('withPluginInstallLock(pluginInstallLockKey(dataDir, WEIXIN_PLUGIN_PACKAGE)'),
      'DownloadManager 微信安装必须走安装锁'
    )
    assert(
      dmSrc.includes('withPluginInstallLock(pluginInstallLockKey(dataDir, QQBOT_PLUGIN_PACKAGE)'),
      'DownloadManager QQ 安装必须走安装锁'
    )
    return '安装锁串行/并行 ✓'
  })
} finally {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

const result = rec.toJSON({ entry: { registryPath, managerPath, ipcPath } })
writeJson(join(process.cwd(), 'test', 'accept-result-channel-plugins.json'), result)
const ok = printResult(result)
process.exit(ok ? 0 : 1)
