// test/agent-connect-ipc.accept.mjs —— 接入向导三个新 IPC 通道行为验收
//
// 为什么单独：agent-connect.accept.mjs 覆盖纯逻辑；这里用 fake registrar 验证通道注册、
// 统一信封、agentId/目录校验、shell.openPath 错误串失败，避免前端把打开失败误判成已启动。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  assert,
  assertEq,
  assertDeepEq,
  bundleEntry,
  printResult,
  writeJson,
  __dirname
} from './_lib.mjs'

const ipcMod = await import(
  pathToFileURL(bundleEntry('electron/main/ipc/host/agents.ts', 'agent-connect-ipc-host.mjs')).href
)
const { registerAgentsIpc, resolveSafeConfigDir } = ipcMod
const { AGENTS_IPC } = await import(
  pathToFileURL(bundleEntry('electron/shared/agentsIpc.ts', 'agent-connect-ipc-channels.mjs')).href
)

const r = new Recorder('接入向导 IPC（信封 / 校验 / 打开失败）')
const work = mkdtempSync(join(tmpdir(), 'umi-agent-connect-ipc-'))

function createRegistrar() {
  const handlers = new Map()
  return {
    handlers,
    ipc: {
      handle(channel, listener) {
        handlers.set(channel, listener)
      }
    }
  }
}

function clientStub() {
  return {
    async getAcpStatus() {
      return { agents: [] }
    }
  }
}

await r.check('I1', '三个通道均注册；未知 agent 返回失败信封且不打开终端', async () => {
  const reg = createRegistrar()
  let opened = 0
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    loginScriptDir: join(work, 'scripts'),
    connect: {
      async openPath() {
        opened += 1
        return ''
      }
    }
  })
  assert(reg.handlers.has(AGENTS_IPC.connectLaunchLogin), 'launchLogin 注册')
  assert(reg.handlers.has(AGENTS_IPC.connectSaveAuthConfig), 'saveAuthConfig 注册')
  assert(reg.handlers.has(AGENTS_IPC.connectOpenConfigDir), 'openConfigDir 注册')

  const launch = reg.handlers.get(AGENTS_IPC.connectLaunchLogin)
  const unknown = await launch({}, 'ghost')
  assertEq(unknown.ok, false, '未知 agent 失败信封')
  assertEq(unknown.error.code, 'NOT_FOUND', '错误码 NOT_FOUND')
  assertEq(opened, 0, '未打开任何东西')
  return '通道与未知 id ✓'
})

await r.check('I2', '打开登录终端收到 shell 错误串时返回失败信封，不返回 opened:true', async () => {
  const reg = createRegistrar()
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    loginScriptDir: join(work, 'scripts-fail'),
    connect: {
      async openTerminalScript() {
        return 'ACCESS_DENIED'
      }
    }
  })
  const launch = reg.handlers.get(AGENTS_IPC.connectLaunchLogin)
  const result = await launch({}, 'kimi')
  assertEq(result.ok, false, '打开失败转信封失败')
  assertEq(result.error.code, 'PLUGIN_OPERATION_FAILED', '错误码')
  assert(result.error.message.includes('ACCESS_DENIED'), '保留 shell 错误串')
  return '打开失败不收口 ✓'
})

await r.check('I3', '配置目录解析拒绝路径穿越；合法目录经 IPC 打开并回传绝对路径', async () => {
  assertEq(resolveSafeConfigDir(work, '.kimi-code'), join(work, '.kimi-code'), '合法相对目录')
  const evilPaths = ['../outside', '..\\outside', '/etc', '.kimi-code/../../outside']
  if (process.platform === 'win32') evilPaths.push('C:\\Windows')
  for (const evil of evilPaths) {
    let threw = false
    try {
      resolveSafeConfigDir(work, evil)
    } catch {
      threw = true
    }
    assert(threw, `拒绝非法 subdir：${evil}`)
  }

  const reg = createRegistrar()
  const openedPaths = []
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    connect: {
      async openPath(path) {
        openedPaths.push(path)
        return ''
      }
    }
  })
  const openDir = reg.handlers.get(AGENTS_IPC.connectOpenConfigDir)
  const ok = await openDir({}, 'kimi')
  assertEq(ok.ok, true, 'kimi 配置目录可打开')
  assertEq(ok.data.dir, join(work, '.kimi-code'), '解析到 home/.kimi-code')
  assertEq(openedPaths[0], join(work, '.kimi-code'), 'shell.openPath 收到目录')
  return '目录穿越防护 ✓'
})

await r.check('I4', '保存配置只接受白名单字段；Claude 缺必填时由写入器/校验返回失败信封', async () => {
  const reg = createRegistrar()
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    connect: { async openPath() { return '' } }
  })
  const save = reg.handlers.get(AGENTS_IPC.connectSaveAuthConfig)
  const missing = await save({}, { agentId: 'claude', values: { baseUrl: '', model: '', token: '' } })
  assertEq(missing.ok, false, '缺字段失败信封')
  assertEq(missing.error.code, 'VALIDATION_ERROR', '缺字段在 IPC 层被参数校验拦截')
  assert(missing.error.message.length > 0, '有可读原因')
  assert(!existsSync(join(work, '.claude', 'settings.json')), '校验失败不创建配置文件')

  const good = await save({}, {
    agentId: 'claude',
    values: {
      baseUrl: 'https://example.test/anthropic',
      token: 'secret-value',
      model: 'model-x',
      evil: 'ignored'
    }
  })
  assertEq(good.ok, true, '合法 Claude 配置保存成功')
  assert(good.data.changedFields.includes('env.ANTHROPIC_AUTH_TOKEN'), '记录 Token 字段变更')
  assert(!JSON.stringify(good.data).includes('secret-value'), '返回值不含密钥')
  return '保存信封与脱敏 ✓'
})

await r.check('I5', 'managed-env 型 Agent 经 IPC 写入托管 env.json，返回不含密钥', async () => {
  const reg = createRegistrar()
  const envPath = join(work, 'agent-connect-env.json')
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    managedEnvPath: envPath,
    connect: { async openPath() { return '' } }
  })
  const save = reg.handlers.get(AGENTS_IPC.connectSaveAuthConfig)
  const result = await save({}, { agentId: 'zhipu', values: { apiKey: 'z-secret' } })
  assertEq(result.ok, true, `保存成功：${result.error ? JSON.stringify(result.error) : ''}`)
  assertEq(result.data.configPath, envPath, '写到托管 env 路径')
  assert(result.data.changedFields.includes('env.Z_AI_API_KEY'), '返回变更变量名')
  assert(!JSON.stringify(result.data).includes('z-secret'), 'IPC 返回不含密钥')
  const stored = JSON.parse(readFileSync(envPath, 'utf8'))
  assertEq(stored.values.Z_AI_API_KEY, 'z-secret', '密钥已落本机托管存储')
  delete process.env.Z_AI_API_KEY
  return 'managed-env IPC ✓'
})

await r.check('I6', 'WorkBuddy 登录走私有 CLI 的 ACP 登录脚本，不再启动 CodeBuddy 登录命令', async () => {
  const scriptsDir = join(work, 'workbuddy-login')
  const reg = createRegistrar()
  const openedScripts = []
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    loginScriptDir: scriptsDir,
    workBuddyInstall: () => ({
      nodePath: join(work, 'wb-node.exe'),
      cliPath: join(work, 'WorkBuddy', 'cli', 'bin', 'codebuddy')
    }),
    connect: {
      async openTerminalScript(scriptPath) {
        openedScripts.push(scriptPath)
        return ''
      }
    }
  })
  const launch = reg.handlers.get(AGENTS_IPC.connectLaunchLogin)
  const result = await launch({}, 'workbuddy-desktop')
  assertEq(result.ok, true, `WorkBuddy 登录入口成功：${result.error ? JSON.stringify(result.error) : ''}`)
  assertEq(result.data.command, 'WorkBuddy 私有 CLI', '返回 WorkBuddy 专属登录说明')
  assertDeepEq(result.data.args, ['--acp', 'authenticate'], '登录动作是 ACP authenticate')
  assert(!result.data.command.toLowerCase().includes('codebuddy'), '登录命令说明不含 CodeBuddy 官方登录命令')
  const helperPath = join(scriptsDir, 'workbuddy-login.mjs')
  const wrapperPath = join(scriptsDir, 'login-workbuddy-desktop.cmd')
  assert(existsSync(helperPath) && existsSync(wrapperPath), '生成 ACP 登录助手与终端脚本')
  assertEq(openedScripts[0], wrapperPath, '在外部终端打开 WorkBuddy 登录脚本')
  const helperText = readFileSync(helperPath, 'utf8')
  assert(helperText.includes("request('authenticate'"), '助手发送 ACP authenticate')
  assert(
    helperText.includes('CODEBUDDY_AUTH_FILE_PATH: WORKBUDDY_AUTH_FILE') &&
      helperText.includes("upper === 'CODEBUDDY_API_KEY'") &&
      helperText.includes("upper === 'CODEBUDDY_AUTH_TOKEN'") &&
      helperText.includes("upper === 'CODEBUDDY_PROJECT_CONFIG_DIR'") &&
      helperText.includes('ACC_PRODUCT_CONFIG'),
    '登录助手固定 WorkBuddy 自己的 auth 文件并按大小写无关剥离 CodeBuddy 环境变量/项目配置根/产品配置'
  )
  const wrapperText = readFileSync(wrapperPath, 'utf8')
  assert(wrapperText.includes('workbuddy-login.mjs'), '终端脚本执行助手')
  assert(
    wrapperText.includes('set "CODEBUDDY_API_KEY="') &&
      wrapperText.includes('set "CODEBUDDY_AUTH_TOKEN="') &&
      wrapperText.includes('workbuddy-desktop.info'),
    '登录终端脚本清除 CodeBuddy 凭据环境变量并固定 workbuddy-desktop.info'
  )

  const regMissing = createRegistrar()
  registerAgentsIpc(regMissing.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    loginScriptDir: join(work, 'workbuddy-login-missing'),
    workBuddyInstall: () => null,
    connect: { async openTerminalScript() { return '' } }
  })
  const missing = await regMissing.handlers.get(AGENTS_IPC.connectLaunchLogin)({}, 'workbuddy-desktop')
  assertEq(missing.ok, false, '未安装 WorkBuddy 时返回失败信封')
  assert(missing.error.message.includes('WorkBuddy'), '失败原因指向 WorkBuddy 桌面版')
  return 'WorkBuddy 自有登录 IPC ✓'
})

await r.check('I7', 'Qoder 经 IPC 写入托管 env：缺必填被拒、clearSaved 显式清除并同步清 process.env', async () => {
  const reg = createRegistrar()
  const envPath = join(work, 'qoder-env.json')
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    managedEnvPath: envPath,
    connect: { async openPath() { return '' } }
  })
  const save = reg.handlers.get(AGENTS_IPC.connectSaveAuthConfig)
  const missing = await save({}, { agentId: 'qoder', values: {} })
  assertEq(missing.ok, false, '缺必填 PAT 被拒')
  assertEq(missing.error.code, 'VALIDATION_ERROR', '错误码')
  const first = await save({}, { agentId: 'qoder', values: { token: 'q-pat' } })
  assertEq(first.ok, true, `Qoder 保存成功：${first.error ? JSON.stringify(first.error) : ''}`)
  assertEq(first.data.configPath, envPath, 'Qoder PAT 写到托管 env.json')
  assertDeepEq(first.data.changedFields, ['env.QODERCN_PERSONAL_ACCESS_TOKEN'], '变更字段是 harness 读取的 env 名')
  assertEq(process.env.QODERCN_PERSONAL_ACCESS_TOKEN, 'q-pat', '当前进程立即生效供 harness 快检')
  const cleared = await save({}, { agentId: 'qoder', values: {}, clearSaved: true })
  assertEq(cleared.ok, true, `clearSaved 成功：${cleared.error ? JSON.stringify(cleared.error) : ''}`)
  assertEq(process.env.QODERCN_PERSONAL_ACCESS_TOKEN, undefined, '清除时清理 process.env，而不是留下空串')
  const stored = JSON.parse(readFileSync(envPath, 'utf8'))
  assert(!('QODERCN_PERSONAL_ACCESS_TOKEN' in stored.values), 'env.json 已删除 PAT 变量')
  const claudeClear = await save({}, { agentId: 'claude', values: {}, clearSaved: true })
  assertEq(claudeClear.ok, false, '非 managed-env Agent 拒绝 clearSaved')
  delete process.env.QODERCN_PERSONAL_ACCESS_TOKEN
  return 'Qoder 托管 env IPC ✓'
})

await r.check('I8', 'Codex 经 IPC 保存时 apiKey/envKey 至少一项且互斥', async () => {
  const reg = createRegistrar()
  registerAgentsIpc(reg.ipc, {
    client: clientStub(),
    homeDir: work,
    platform: 'win32',
    connect: { async openPath() { return '' } }
  })
  const save = reg.handlers.get(AGENTS_IPC.connectSaveAuthConfig)
  const base = { providerId: 'ark', baseUrl: 'https://ark.example/v3', model: 'ark-code-latest' }
  const none = await save({}, { agentId: 'codex', values: base })
  assertEq(none.ok, false, '两者都不填被拒')
  assertEq(none.error.code, 'VALIDATION_ERROR', '错误码')
  const both = await save({}, { agentId: 'codex', values: { ...base, apiKey: 'k', envKey: 'ARK_API_KEY' } })
  assertEq(both.ok, false, '两者都填被拒')
  const ok = await save({}, { agentId: 'codex', values: { ...base, apiKey: 'codex-secret' } })
  assertEq(ok.ok, true, `只填密钥值成功：${ok.error ? JSON.stringify(ok.error) : ''}`)
  const text = readFileSync(join(work, '.codex', 'config.toml'), 'utf8')
  assert(text.includes('experimental_bearer_token = "codex-secret"'), '写入 bearer token')
  assert(!text.includes('env_key ='), '未写 env_key')
  return 'Codex 互斥 IPC ✓'
})

await r.check('I9', '配置目录尊重 CLAUDE_CONFIG_DIR / CODEX_HOME 覆盖（写入与打开同源）', async () => {
  const prevClaude = process.env.CLAUDE_CONFIG_DIR
  const prevCodex = process.env.CODEX_HOME
  const isolatedHome = join(work, 'env-override-home')
  mkdirSync(isolatedHome, { recursive: true })
  const customClaude = join(isolatedHome, 'custom-claude')
  const customCodex = join(isolatedHome, 'custom-codex')
  const opened = []
  try {
    process.env.CLAUDE_CONFIG_DIR = customClaude
    process.env.CODEX_HOME = customCodex
    const reg = createRegistrar()
    registerAgentsIpc(reg.ipc, {
      client: clientStub(),
      homeDir: isolatedHome,
      dataDir: work,
      platform: 'win32',
      connect: {
        async openPath(path) {
          opened.push(path)
          return ''
        }
      }
    })
    const save = reg.handlers.get(AGENTS_IPC.connectSaveAuthConfig)
    const claude = await save({}, {
      agentId: 'claude',
      values: { baseUrl: 'https://x', token: 't', model: 'm' }
    })
    assertEq(claude.ok, true, `Claude env 覆盖保存成功：${claude.error ? JSON.stringify(claude.error) : ''}`)
    assertEq(claude.data.configPath, join(customClaude, 'settings.json'), 'Claude 写到 CLAUDE_CONFIG_DIR')
    assert(!existsSync(join(isolatedHome, '.claude', 'settings.json')), '不写默认 ~/.claude')
    const codex = await save({}, {
      agentId: 'codex',
      values: { providerId: 'ark', baseUrl: 'https://x', model: 'm', apiKey: 'k' }
    })
    assertEq(codex.ok, true, `Codex env 覆盖保存成功：${codex.error ? JSON.stringify(codex.error) : ''}`)
    assertEq(codex.data.configPath, join(customCodex, 'config.toml'), 'Codex 写到 CODEX_HOME')
    const openDir = reg.handlers.get(AGENTS_IPC.connectOpenConfigDir)
    const openedClaude = await openDir({}, 'claude')
    assertEq(openedClaude.ok, true, '打开 Claude 配置目录成功')
    assertEq(openedClaude.data.dir, customClaude, '打开目录跟随 CLAUDE_CONFIG_DIR')
    assertEq(opened[0], customClaude, 'shell.openPath 收到覆盖后的目录')
  } finally {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevClaude
    if (prevCodex === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodex
  }
  return '配置目录环境覆盖 ✓'
})

await r.check('I10', '登录脚本复用安装器额外 PATH 目录，并在登录前清除该 Agent 托管凭据变量', async () => {
  const prevAppData = process.env.APPDATA
  const scriptsDir = join(work, 'login-path-scripts')
  try {
    process.env.APPDATA = join(work, 'Roaming')
    const reg = createRegistrar()
    registerAgentsIpc(reg.ipc, {
      client: clientStub(),
      homeDir: work,
      platform: 'win32',
      loginScriptDir: scriptsDir,
      managedEnvPath: join(work, 'login-path-env.json'),
      connect: {
        async openPath() {
          return ''
        },
        async openTerminalScript() {
          return ''
        }
      }
    })
    const launch = reg.handlers.get(AGENTS_IPC.connectLaunchLogin)
    const result = await launch({}, 'codebuddy')
    assertEq(result.ok, true, `CodeBuddy 登录脚本生成成功：${result.error ? JSON.stringify(result.error) : ''}`)
    const script = readFileSync(result.data.scriptPath, 'utf8')
    const npmDir = join(process.env.APPDATA, 'npm').replace(/%/g, '%%')
    assert(script.includes(npmDir), '脚本包含安装器使用的 APPDATA/npm 搜索目录')
    assert(script.includes('set "CODEBUDDY_AUTH_TOKEN="'), '登录前清除该 Agent 的托管凭据变量')
  } finally {
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
  }
  return '登录脚本 PATH/清理 ✓'
})

try {
  rmSync(work, { recursive: true, force: true })
} catch {
  /* 清理失败不影响结论 */
}

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-agent-connect-ipc.json'), result)
process.exit(ok ? 0 : 1)
