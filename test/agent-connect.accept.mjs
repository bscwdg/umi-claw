// test/agent-connect.accept.mjs —— 统一 Agent 接入向导核心逻辑验收
//
// 为什么测它：向导把“拉起外部登录”和“第三方 Key/端点写入”首次产品化，安全红线是
// ①登录命令只能来自内置白名单；②配置写入只能合并指定字段且写前备份、不覆盖无关配置；
// ③前端状态机的初始步骤/表单校验/轮询上限稳定。这里全部打真源码 bundle，不 mock 被测逻辑。

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  writeJson
} from './_lib.mjs'

const r = new Recorder('统一 Agent 接入向导（预设 / 登录脚本 / 配置写入 / 状态机）')

const presetsMod = await import(
  pathToFileURL(bundleEntry('electron/main/agents/agentConnectPresets.ts', 'agent-connect-presets.mjs')).href
)
const launcherMod = await import(
  pathToFileURL(bundleEntry('electron/main/agents/agentLoginLauncher.ts', 'agent-login-launcher.mjs')).href
)
const writersMod = await import(
  pathToFileURL(bundleEntry('electron/main/agents/agentConfigWriters.ts', 'agent-config-writers.mjs')).href
)
const stateMod = await import(
  pathToFileURL(bundleEntry('src/views/agents/agentConnectState.ts', 'agent-connect-state.mjs')).href
)
const managedEnvMod = await import(
  pathToFileURL(bundleEntry('electron/main/agents/agentManagedEnv.ts', 'agent-managed-env.mjs')).href
)

const { AGENT_CONNECT_PRESETS, getAgentConnectPreset, resolveLoginSpec, filterAllowedApiFields } = presetsMod
const { buildLoginScript } = launcherMod
const {
  writeClaudeAuthConfig,
  writeCodexAuthConfig,
  writeKimiAuthConfig,
  stripJsonComments
} = writersMod
const {
  AGENT_CONNECT_META,
  getAgentConnectMeta,
  initialWizardStep,
  validateApiForm,
  findAgentHarness,
  isPollExhausted
} = stateMod
const { saveManagedAgentEnv, loadManagedAgentEnv } = managedEnvMod

const work = mkdtempSync(join(tmpdir(), 'umi-agent-connect-'))

await r.check('C1', '预设覆盖全部已接入 Agent，id 唯一且登录命令来自固定白名单', () => {
  const ids = AGENT_CONNECT_PRESETS.map((p) => p.id)
  assertEq(new Set(ids).size, ids.length, 'id 不重复')
  for (const expected of ['kimi', 'claude', 'codex', 'qoder', 'trae', 'cline', 'codebuddy', 'zhipu']) {
    assert(ids.includes(expected), `包含 ${expected}`)
  }
  const kimiLogin = resolveLoginSpec('kimi')
  assertEq(kimiLogin.command, 'kimi', 'kimi 命令')
  assertDeepEqSafe(kimiLogin.args, ['login'], 'kimi 参数固定')
  assertEq(resolveLoginSpec('not-exist'), null, '未知 agent 无登录规格')
  return `${ids.length} 个 Agent ✓`
})

await r.check('C2', '字段过滤只保留该 Agent 白名单内的键，丢弃任意注入字段', () => {
  const claude = getAgentConnectPreset('claude')
  const clean = filterAllowedApiFields(claude, {
    baseUrl: 'https://x',
    model: 'm',
    evil: 'rm -rf',
    token: ' t '
  })
  assertEq(clean.baseUrl, 'https://x')
  assertEq(clean.model, 'm')
  assertEq(clean.token, ' t ', '字符串原样保留（trim 由写入器决定）')
  assert(!('evil' in clean), '非法字段被丢弃')
  return '字段白名单 ✓'
})

await r.check('C3', '主/渲染两份 Agent 元数据的 id、认证方式与结构化写入支持保持一致', () => {
  assertEq(AGENT_CONNECT_META.length, AGENT_CONNECT_PRESETS.length, 'Agent 数量一致')
  for (const preset of AGENT_CONNECT_PRESETS) {
    const meta = getAgentConnectMeta(preset.id)
    assert(meta, `前端存在 ${preset.id} 元数据`)
    assertDeepEqSafe([...meta.authModes].sort(), [...preset.authMethods].sort(), `${preset.id} 认证方式一致`)
    const expectedStructured = [
      'claude-settings-json',
      'codex-config-toml',
      'kimi-config-toml',
      'managed-env'
    ].includes(preset.configKind)
    assertEq(meta.supportsStructuredSave, expectedStructured, `${preset.id} 结构化写入标志一致`)
    assertEq(meta.installable, preset.installable, `${preset.id} 安装能力标志一致`)
    assertEq(
      Boolean(meta.supportsClearSaved),
      preset.configKind === 'managed-env',
      `${preset.id} 清除凭据入口与 managed-env 一致`
    )
    assertEq(meta.configSubdir ?? '', preset.configSubdir ?? preset.login?.configSubdir ?? '', `${preset.id} 配置目录一致`)
    const shape = (fields = []) =>
      fields.map((field) => ({
        field: field.field,
        label: field.label,
        placeholder: field.placeholder ?? '',
        required: Boolean(field.required),
        secret: Boolean(field.secret)
      }))
    assertDeepEqSafe(
      shape(meta.apiFields),
      shape(preset.apiFields),
      `${preset.id} 表单字段（键/标签/占位符/必填/密钥）与主进程一致`
    )
    const presetShape = (items = []) =>
      items.map((item) => ({
        id: item.id,
        label: item.label,
        baseUrl: item.baseUrl ?? '',
        model: item.model ?? '',
        wireApi: item.wireApi ?? '',
        providerType: item.providerType ?? ''
      }))
    assertDeepEqSafe(
      presetShape(meta.presets),
      presetShape(preset.providerPresets),
      `${preset.id} provider 预设与主进程一致`
    )
  }
  return `${AGENT_CONNECT_META.length} 项元数据对齐 ✓`
})

await r.check('C5', '凭据落位契约：Qoder/CodeBuddy 用托管 env 的 harness 变量名，Kimi 带协议类型，WorkBuddy 配置根一致', () => {
  const qoder = getAgentConnectPreset('qoder')
  assertEq(qoder.configKind, 'managed-env', 'Qoder PAT 走托管环境变量（harness 只读进程 env）')
  assertEq(
    qoder.apiFields.find((field) => field.field === 'token')?.envName,
    'QODERCN_PERSONAL_ACCESS_TOKEN',
    'Qoder PAT 写到 harness 读取的 QODERCN_PERSONAL_ACCESS_TOKEN'
  )
  assert(!qoder.apiFields.some((field) => field.field === 'model'), 'Qoder 不再写 CLI 不识别的 QODERCN_MODEL 字段')
  const codebuddy = getAgentConnectPreset('codebuddy')
  assertEq(
    codebuddy.apiFields.find((field) => field.field === 'token')?.envName,
    'CODEBUDDY_AUTH_TOKEN',
    'CodeBuddy CLI 的主认证 token 变量是 CODEBUDDY_AUTH_TOKEN'
  )
  const kimi = getAgentConnectPreset('kimi')
  assertEq(kimi.apiFields.find((field) => field.field === 'providerType')?.required, true, 'Kimi 表单要求选协议类型')
  assertEq(getAgentConnectPreset('workbuddy-desktop')?.configSubdir, '.codebuddy', 'WorkBuddy 私有 CLI 配置根是 ~/.codebuddy')
  assertEq(getAgentConnectPreset('dsh')?.configSubdir, '.dsh', 'DSH 配置根 ~/.dsh')
  return '凭据落位契约 ✓'
})

await r.check('L1', 'Windows 登录脚本包含固定命令、补 PATH、UTF-8 与 pause，且不含前端拼接', () => {
  const dir = join(work, 'login-win')
  const extraDir = join(work, 'npm global')
  const built = buildLoginScript({
    spec: resolveLoginSpec('kimi'),
    homeDir: work,
    outputDir: dir,
    platform: 'win32',
    fileBase: 'login-kimi',
    extraPathDirs: [extraDir],
    unsetEnv: ['Z_AI_API_KEY']
  })
  assert(built.scriptPath.endsWith('login-kimi.cmd'), '产物为 .cmd')
  const text = readFileSync(built.scriptPath, 'utf8')
  assert(text.includes('chcp 65001'), 'UTF-8 代码页')
  assert(text.includes('.kimi-code\\bin'), '补 kimi bin PATH')
  assert(text.includes(extraDir.replace(/%/g, '%%')), '复用安装器的额外 PATH 目录（如 npm 全局）')
  assert(text.includes('set "Z_AI_API_KEY="'), '登录前清除该 Agent 托管环境变量')
  assert(/call\s+kimi\s+login/.test(text), '固定调用 kimi login')
  assert(text.includes('pause'), '结束 pause 保留窗口')
  return 'Windows 脚本 ✓'
})

await r.check('L2', '登录脚本拒绝非法命令/参数与 PATH 穿越', () => {
  let threw = false
  try {
    buildLoginScript({
      spec: { command: 'kimi & del', args: [], opensBrowser: true },
      homeDir: work,
      outputDir: join(work, 'bad'),
      platform: 'win32'
    })
  } catch {
    threw = true
  }
  assert(threw, '非法命令被拒')
  threw = false
  try {
    buildLoginScript({
      spec: { command: 'kimi', args: ['login', 'a&b'], opensBrowser: true },
      homeDir: work,
      outputDir: join(work, 'bad2'),
      platform: 'win32'
    })
  } catch {
    threw = true
  }
  assert(threw, '非法参数被拒')
  threw = false
  try {
    buildLoginScript({
      spec: { command: 'kimi', args: ['login'], opensBrowser: true, extraUserPathDirs: ['..'] },
      homeDir: work,
      outputDir: join(work, 'bad3'),
      platform: 'win32'
    })
  } catch {
    threw = true
  }
  assert(threw, '仅含 .. 的相对 PATH 目录被拒')
  threw = false
  try {
    buildLoginScript({
      spec: resolveLoginSpec('kimi'),
      homeDir: work,
      outputDir: join(work, 'bad4'),
      platform: 'win32',
      extraPathDirs: ['relative/dir']
    })
  } catch {
    threw = true
  }
  assert(threw, '非绝对路径的额外 PATH 目录被拒')
  return '注入拦截 ✓'
})

await r.check('L3', 'POSIX 登录脚本：darwin/linux 产物与单引号安全转义（无 require 运行时依赖）', () => {
  const homeDir = join(work, "home's $dir")
  const mac = buildLoginScript({
    spec: resolveLoginSpec('kimi'),
    homeDir,
    outputDir: join(work, 'login-mac'),
    platform: 'darwin',
    fileBase: 'login-kimi'
  })
  assert(mac.scriptPath.endsWith('login-kimi.command'), 'macOS 产物为 .command')
  const macText = readFileSync(mac.scriptPath, 'utf8')
  assert(macText.startsWith('#!/usr/bin/env bash'), 'macOS 用 bash 脚头')
  assert(/^kimi "login"$/m.test(macText), 'POSIX 脚本调用固定 kimi login')
  assert(macText.includes(`cd '${work.replace(/'/g, `'\\''`)}`), 'homeDir 按单引号字面量转义')
  assert(macText.includes(`'\\''`), '含单引号的路径/提示被转义为闭合+转义引号+重开')
  assert(!macText.includes('${'), '提示文本不做变量展开')

  const linux = buildLoginScript({
    spec: resolveLoginSpec('kimi'),
    homeDir,
    outputDir: join(work, 'login-linux'),
    platform: 'linux',
    fileBase: 'login-kimi-linux'
  })
  assert(linux.scriptPath.endsWith('login-kimi-linux.sh'), 'Linux 产物为 .sh')
  const linuxText = readFileSync(linux.scriptPath, 'utf8')
  assert(linuxText.includes('exec "${SHELL:-/bin/bash}"'), 'Linux 结束后保留交互 shell')
  return 'POSIX 登录脚本 ✓'
})

await r.check('L4', 'Windows 真实 cmd：中文路径登录脚本 chcp 65001/cd/命令可执行', () => {
  if (process.platform !== 'win32') return '非 Windows 跳过'
  const root = mkdtempSync(join(tmpdir(), 'umi-中文-'))
  try {
    const homeDir = join(root, '用户 目录')
    mkdirSync(homeDir, { recursive: true })
    const built = buildLoginScript({
      spec: { command: 'node', args: ['--version'], opensBrowser: false },
      homeDir,
      outputDir: join(root, '脚本'),
      platform: 'win32',
      fileBase: 'login-node'
    })
    const run = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', built.scriptPath], {
      input: '\r\n',
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true
    })
    assertEq(run.status, 0, `中文路径 cmd 退出码 0（stderr: ${String(run.stderr).slice(0, 300)}）`)
    assert(/^v\d+\./m.test(String(run.stdout)), '中文路径下固定命令仍可执行（node --version）')
    assert(String(run.stdout).includes('登录流程已退出'), 'chcp 65001 后中文 echo 可正常解码')
    return '真实 cmd 中文路径 ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await r.check('W1', 'Claude 配置合并写：保留无关字段、合并 env、备份原文件', () => {
  const dir = join(work, '.claude')
  const settingsPath = join(dir, 'settings.json')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    settingsPath,
    JSON.stringify({ model: 'old', hooks: { Stop: [] }, env: { OTHER: 'keep' } }, null, 2),
    'utf8'
  )
  const result = writeClaudeAuthConfig({
    kind: 'claude-settings-json',
    configDir: dir,
    baseUrl: 'https://ark.example/api/coding',
    token: 'secret-token',
    model: 'ark-code-latest'
  })
  assert(result.backupPath && existsSync(result.backupPath), '生成备份')
  const saved = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assertEq(saved.env.ANTHROPIC_BASE_URL, 'https://ark.example/api/coding')
  assertEq(saved.env.ANTHROPIC_AUTH_TOKEN, 'secret-token')
  assertEq(saved.env.ANTHROPIC_MODEL, 'ark-code-latest')
  assertEq(saved.model, 'ark-code-latest')
  assertEq(saved.env.OTHER, 'keep', '保留无关 env')
  assert(Array.isArray(saved.hooks.Stop), '保留 hooks')
  const backup = JSON.parse(readFileSync(result.backupPath, 'utf8'))
  assertEq(backup.model, 'old', '备份是旧内容')
  return 'Claude 合并 + 备份 ✓'
})

await r.check('W2', 'Claude 凭据双向切换互斥（token-only/apiKey-only 都清另一项）；JSONC 注释可解析', () => {
  const dir = join(work, '.claude2')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'settings.json'),
    `{ // 顶部注释\n "env": { "ANTHROPIC_API_KEY": "old-key" } }`,
    'utf8'
  )
  const stripped = stripJsonComments(readFileSync(join(dir, 'settings.json'), 'utf8'))
  const parsed = JSON.parse(stripped)
  assertEq(parsed.env.ANTHROPIC_API_KEY, 'old-key', 'JSONC 剥离后可解析')
  writeClaudeAuthConfig({
    kind: 'claude-settings-json',
    configDir: dir,
    token: 'new-token'
  })
  const savedToken = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assertEq(savedToken.env.ANTHROPIC_AUTH_TOKEN, 'new-token')
  assert(!('ANTHROPIC_API_KEY' in savedToken.env), '只写 Token 也移除旧 API Key 避免歧义')
  writeClaudeAuthConfig({
    kind: 'claude-settings-json',
    configDir: dir,
    apiKey: 'new-key'
  })
  const savedApiKey = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assertEq(savedApiKey.env.ANTHROPIC_API_KEY, 'new-key')
  assert(!('ANTHROPIC_AUTH_TOKEN' in savedApiKey.env), '反切 API Key 也移除旧 AUTH_TOKEN')
  return 'Claude 凭据互斥 ✓'
})

await r.check('W3', 'Qoder PAT 只走托管环境变量（harness 只读 QODERCN_PERSONAL_ACCESS_TOKEN；不改 settings.json）', () => {
  const qoder = getAgentConnectPreset('qoder')
  assertEq(qoder.configKind, 'managed-env', 'Qoder 不再写 settings.json 的 env')
  const tokenField = qoder.apiFields.find((field) => field.field === 'token')
  assertEq(qoder.apiFields.length, 1, 'Qoder 表单只有 PAT（CLI 不识别的 QODERCN_MODEL 已移除）')
  const qoderDir = join(work, '.qoder-cn')
  mkdirSync(qoderDir, { recursive: true })
  const settingsPath = join(qoderDir, 'settings.json')
  const sentinel = JSON.stringify({ model: { name: 'keep-model' }, theme: 'dark' }, null, 2)
  writeFileSync(settingsPath, sentinel, 'utf8')
  const envPath = join(work, 'qoder-env.json')
  saveManagedAgentEnv(envPath, { [tokenField.envName]: 'pat-xyz' })
  const loaded = loadManagedAgentEnv(envPath)
  assertEq(loaded.QODERCN_PERSONAL_ACCESS_TOKEN, 'pat-xyz', 'PAT 落到 harness 读取的 env 名')
  assert(!('QODERCN_MODEL' in loaded), '不写 CLI 不识别的 QODERCN_MODEL')
  assertEq(readFileSync(settingsPath, 'utf8'), sentinel, '~/.qoder-cn/settings.json 原样保留')
  return 'Qoder 托管 env ✓'
})

await r.check('W4', 'Codex TOML 写：provider 表 upsert；bearer 与 env_key 互斥、切换时移除另一项', () => {
  const dir = join(work, '.codex')
  const first = writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://ark.example/v3',
    model: 'ark-code-latest',
    wireApi: 'responses',
    bearerToken: 'bearer-secret'
  })
  assert(existsSync(first.configPath), 'config.toml 已创建')
  const text1 = readFileSync(first.configPath, 'utf8')
  assert(text1.includes('model_provider = "ark"'), '顶层 model_provider')
  assert(text1.includes('[model_providers.ark]'), 'provider 表')
  assert(text1.includes('base_url = "https://ark.example/v3"'), 'base_url')
  assert(text1.includes('experimental_bearer_token = "bearer-secret"'), 'bearer 行内密钥')
  assert(!text1.includes('env_key ='), 'bearer 模式不写 env_key，避免两套凭据共存')

  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://ark.example/v4',
    model: 'ark-code-latest-2',
    envKey: 'ARK_API_KEY'
  })
  const text2 = readFileSync(join(dir, 'config.toml'), 'utf8')
  assertEq((text2.match(/\[model_providers\.ark\]/g) || []).length, 1, 'provider 表只有一个')
  assert(text2.includes('base_url = "https://ark.example/v4"'), 'base_url 被更新')
  assert(!text2.includes('https://ark.example/v3'), '旧 base_url 不再残留')
  assert(text2.includes('env_key = "ARK_API_KEY"'), 'env_key 写入')
  assert(!text2.includes('experimental_bearer_token'), '切换 env_key 后移除旧 bearer 密钥')
  let threw = false
  try {
    writeCodexAuthConfig({
      kind: 'codex-config-toml',
      configDir: dir,
      providerId: 'ark',
      baseUrl: 'https://ark.example/v5',
      model: 'm',
      envKey: 'ARK_API_KEY',
      bearerToken: 'both'
    })
  } catch {
    threw = true
  }
  assert(threw, '同时提供 bearerToken 与 envKey 被拒')
  return 'Codex upsert ✓'
})

await r.check('W5', 'Kimi TOML 写：default_model/models/providers 三段一致且密钥落 provider', () => {
  const dir = join(work, '.kimi-code')
  const result = writeKimiAuthConfig({
    kind: 'kimi-config-toml',
    configDir: dir,
    providerId: 'custom',
    providerType: 'anthropic',
    baseUrl: 'https://llm.example/anthropic',
    apiKey: 'kimi-secret',
    model: 'kimi-k2'
  })
  const text = readFileSync(result.configPath, 'utf8')
  assert(/default_model\s*=\s*"custom-kimi-k2"/.test(text), 'default_model 别名')
  assert(text.includes('[models.custom-kimi-k2]'), 'models 表')
  assert(text.includes('provider = "custom"'), 'model 指向 provider')
  assert(text.includes('[providers.custom]'), 'providers 表')
  assert(text.includes('api_key = "kimi-secret"'), 'provider 密钥')
  assert(text.includes('type = "anthropic"'), 'provider type 使用 Kimi 真实支持的协议类型')
  assert(!text.includes('openai-compatible'), '不写 Kimi 不支持的 openai-compatible 协议类型')
  return 'Kimi 三段配置 ✓'
})

await r.check('W6', 'TOML 多行字符串内的假键/假表头不被改写，顶层键正确写入', () => {
  const dir = join(work, '.codex-multiline')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = [
    'prompt = """',
    'model_provider = "inside-provider"',
    'model = "inside-model"',
    '"""',
    '',
    'model = "old-top-model"',
    ''
  ].join('\n')
  writeFileSync(configPath, original, 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://ark.example/v3',
    model: 'new-top-model'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes('model_provider = "inside-provider"'), '多行字符串内 provider 原样保留')
  assert(text.includes('model = "inside-model"'), '多行字符串内 model 原样保留')
  assert(text.includes('model_provider = "ark"'), '真实顶层 model_provider 已写入')
  assert(/^model = "new-top-model"$/m.test(text), '真实顶层 model 被更新')
  assert(!text.includes('model = "old-top-model"'), '旧顶层 model 不残留')
  return '多行字符串词法状态 ✓'
})

await r.check('W7', 'TOML 目标为 [[数组表]] 时拒绝写入且不破坏原文件', () => {
  const dir = join(work, '.codex-array')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = ['[[model_providers.ark]]', 'name = "old"', ''].join('\n')
  writeFileSync(configPath, original, 'utf8')
  let threw = false
  try {
    writeCodexAuthConfig({
      kind: 'codex-config-toml',
      configDir: dir,
      providerId: 'ark',
      baseUrl: 'https://ark.example/v3',
      model: 'm'
    })
  } catch {
    threw = true
  }
  assert(threw, '数组表结构拒绝保守写入')
  assertEq(readFileSync(configPath, 'utf8'), original, '拒绝时原文件保持不变')
  return '数组表 fail-closed ✓'
})

await r.check('W8', 'JSONC 注释丢失会返回显式 warning，且备份仍可恢复', () => {
  const dir = join(work, '.claude-comments')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'settings.json')
  writeFileSync(configPath, '// keep me\n{ "model": "old" }\n', 'utf8')
  const result = writeClaudeAuthConfig({
    kind: 'claude-settings-json',
    configDir: dir,
    model: 'new'
  })
  assert(Array.isArray(result.warnings) && result.warnings.length > 0, '返回注释告警')
  assert(!readFileSync(configPath, 'utf8').includes('keep me'), '标准 JSON 重写移除注释')
  assert(readFileSync(result.backupPath, 'utf8').includes('keep me'), '备份保留注释')
  return '注释丢失显式告知 ✓'
})

await r.check('W9', '注释中的三引号不会开启多行字符串，真实表被原地更新', () => {
  const dir = join(work, '.codex-comment-triple')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = [
    '# oops """ not a string',
    "model = 'old'",
    '[model_providers.ark]',
    'base_url = "https://old"',
    ''
  ].join('\n')
  writeFileSync(configPath, original, 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'm2'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes('# oops """ not a string'), '注释原文保留')
  assertEq((text.match(/^\[model_providers\.ark\]$/gm) || []).length, 1, '只有一个普通 provider 表头')
  assert(text.includes('base_url = "https://new/v3"'), '原 provider 表被更新')
  assert(!text.includes('https://old'), '旧 base_url 不残留')
  assert(/^model = "m2"$/m.test(text), '顶层 model 被更新')
  return '注释词法 ✓'
})

await r.check('W10', '引号表头 [model_providers."ark"] 能匹配并原地更新，不追加重复表', () => {
  const dir = join(work, '.codex-quoted-header')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = ['[model_providers."ark"]', 'base_url = "https://old"', ''].join('\n')
  writeFileSync(configPath, original, 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'm'
  })
  const text = readFileSync(configPath, 'utf8')
  assertEq((text.match(/model_providers\.(?:"ark"|ark)/g) || []).length >= 1, true, '存在目标 provider 表头')
  assertEq((text.match(/^\[model_providers\.ark\]$/gm) || []).length, 0, '不追加裸键重复表头')
  assert(text.includes('base_url = "https://new/v3"'), '引号表内 base_url 被更新')
  return '引号表头 ✓'
})

await r.check('W11', "单引号字面量表头 [model_providers.'ark'] 能原地更新", () => {
  const dir = join(work, '.codex-single-quote-header')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  writeFileSync(configPath, ["[model_providers.'ark']", "base_url = 'https://old'", ''].join('\n'), 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'm'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes("[model_providers.'ark']"), '保留原单引号表头')
  assert(text.includes('base_url = "https://new/v3"'), '原地更新 base_url')
  assert(!text.includes('https://old'), '旧值不残留')
  return '单引号表头 ✓'
})

await r.check('W12', "多行字面量字符串里的表头是内容，不产生真实重复表", () => {
  const dir = join(work, '.codex-literal-multiline')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  writeFileSync(
    configPath,
    [
      "prompt = '''",
      '[model_providers.ark]',
      "model = 'inside'",
      "'''",
      '[model_providers.ark]',
      'base_url = "https://old"',
      ''
    ].join('\n'),
    'utf8'
  )
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'm'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes('[model_providers.ark]\nmodel = \'inside\''), '多行字符串内容保留')
  assertEq((text.match(/^base_url\s*=/gm) || []).length, 1, '只有真实表的一个 base_url（字符串内表头不算配置）')
  assert(text.includes('base_url = "https://new/v3"'), '真实表被更新')
  return '多行字面量 ✓'
})

await r.check('W13', '环境变量型 Agent 密钥合并写入托管 env.json，空值删除且拒绝非法变量名', () => {
  const envPath = join(work, 'managed-env.json')
  const first = saveManagedAgentEnv(envPath, { Z_AI_API_KEY: 'secret-a' })
  assertDeepEqSafe(first.changedEnvNames, ['Z_AI_API_KEY'], '记录变量名但不含值')
  const second = saveManagedAgentEnv(envPath, { Z_AI_API_KEY: 'secret-b', TRAECLI_PERSONAL_ACCESS_TOKEN: 't' })
  assert(second.changedEnvNames.includes('Z_AI_API_KEY'), '覆盖已存在变量')
  assert(second.changedEnvNames.includes('TRAECLI_PERSONAL_ACCESS_TOKEN'), '新增变量')
  assertEq(loadManagedAgentEnv(envPath).Z_AI_API_KEY, 'secret-b', '值可被宿主启动时读取')
  const removed = saveManagedAgentEnv(envPath, { Z_AI_API_KEY: '' })
  assert(removed.changedEnvNames.includes('Z_AI_API_KEY'), '空字符串触发删除')
  assert(!('Z_AI_API_KEY' in loadManagedAgentEnv(envPath)), '变量已删除')
  let threw = false
  try {
    saveManagedAgentEnv(envPath, { 'bad-name': 'x' })
  } catch {
    threw = true
  }
  assert(threw, '非法环境变量名被拒')
  const corruptPath = join(work, 'corrupt-env.json')
  writeFileSync(corruptPath, '{"values":{"Z_AI_API_KEY":"keep-me"} /* broken', 'utf8')
  threw = false
  try {
    saveManagedAgentEnv(corruptPath, { OTHER_KEY: 'x' })
  } catch {
    threw = true
  }
  assert(threw, '损坏的 env.json 拒绝合并覆盖')
  assert(readFileSync(corruptPath, 'utf8').includes('keep-me'), '损坏原文件保持不变')
  return '托管 env ✓'
})

await r.check('W14', 'TOML 多行基本字符串的转义三引号（\\"""）不被误判为结束', () => {
  const dir = join(work, '.codex-escaped-multiline')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = [
    'prompt = """',
    'before \\""" after',
    'model_provider = "inside-provider"',
    'model = "inside-model"',
    '[model_providers.ark]',
    '"""',
    '',
    'model = "old-top-model"',
    ''
  ].join('\n')
  writeFileSync(configPath, original, 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'new-top-model'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes('before \\""" after'), '转义三引号内容保留')
  assert(text.includes('model_provider = "inside-provider"'), '多行字符串内假键原样保留')
  assert(/^model_provider = "ark"$/m.test(text), '真实顶层 model_provider 已写入')
  assert(/^model = "new-top-model"$/m.test(text), '真实顶层 model 被更新')
  assert(!text.includes('model = "old-top-model"'), '旧顶层 model 不残留')
  assertEq(
    (text.match(/^\[model_providers\.ark\]\nname = "ark"$/gm) || []).length,
    1,
    '只在真实顶层新增一个带 name 的 provider 表（字符串内示例表头不计入配置）'
  )
  return '转义三引号 ✓'
})

await r.check('W15', 'Kimi 目标 provider/model 已有冲突凭据（api_key_env/oauth）时拒绝覆盖并保留原文件', () => {
  const dir = join(work, '.kimi-conflict-provider')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = [
    'default_model = "custom-kimi-k2"',
    '',
    '[models.custom-kimi-k2]',
    'provider = "custom"',
    'model = "kimi-k2"',
    '',
    '[providers.custom]',
    'type = "anthropic"',
    'base_url = "https://old"',
    'api_key_env = "KIMI_API_KEY"',
    ''
  ].join('\n')
  writeFileSync(configPath, original, 'utf8')
  let threw = false
  try {
    writeKimiAuthConfig({
      kind: 'kimi-config-toml',
      configDir: dir,
      providerId: 'custom',
      baseUrl: 'https://new',
      apiKey: 'new-key',
      model: 'kimi-k2'
    })
  } catch {
    threw = true
  }
  assert(threw, 'provider 已有 api_key_env 时拒绝写入 api_key')
  assertEq(readFileSync(configPath, 'utf8'), original, '拒绝时原文件不变')

  const modelDir = join(work, '.kimi-conflict-model')
  mkdirSync(modelDir, { recursive: true })
  const modelPath = join(modelDir, 'config.toml')
  const modelOriginal = [
    '[models.custom-kimi-k2]',
    'provider = "custom"',
    'model = "kimi-k2"',
    'oauth = { key = "oauth/kimi-code" }',
    '',
    '[providers.custom]',
    'type = "anthropic"',
    'base_url = "https://old"',
    ''
  ].join('\n')
  writeFileSync(modelPath, modelOriginal, 'utf8')
  threw = false
  try {
    writeKimiAuthConfig({
      kind: 'kimi-config-toml',
      configDir: modelDir,
      providerId: 'custom',
      baseUrl: 'https://new',
      apiKey: 'new-key',
      model: 'kimi-k2'
    })
  } catch {
    threw = true
  }
  assert(threw, 'model 已有 oauth 时拒绝写入（否则旧 oauth 会覆盖新 api_key）')
  assertEq(readFileSync(modelPath, 'utf8'), modelOriginal, '拒绝时原文件不变')
  return 'Kimi 冲突凭据 fail-closed ✓'
})

await r.check('W16', '配置文件 JSON 解析失败只返回通用脱敏错误，不回传内容片段且原文件不变', () => {
  const dir = join(work, '.claude-bad-json')
  mkdirSync(dir, { recursive: true })
  const settingsPath = join(dir, 'settings.json')
  const original = '{"env":{"ANTHROPIC_API_KEY":"super-secret-tail-value"}, "broken": }'
  writeFileSync(settingsPath, original, 'utf8')
  let errorMessage = ''
  try {
    writeClaudeAuthConfig({
      kind: 'claude-settings-json',
      configDir: dir,
      model: 'm'
    })
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error)
  }
  assert(errorMessage.includes('不是合法 JSON'), '返回通用 JSON 解析错误')
  assert(!errorMessage.includes('super-secret'), '错误信息不包含配置内容/密钥片段')
  assertEq(readFileSync(settingsPath, 'utf8'), original, '解析失败时原文件不变')
  return 'JSON 错误脱敏 ✓'
})

await r.check('W17', 'TOML 多行数组里的 ["a","b"] 不被当成表头/键，真实顶层写入不受影响', () => {
  const dir = join(work, '.codex-multiline-array')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.toml')
  const original = [
    'notify = [',
    '  ["a","b"],',
    '  ["c","d"],',
    ']',
    'model = "old"',
    ''
  ].join('\n')
  writeFileSync(configPath, original, 'utf8')
  writeCodexAuthConfig({
    kind: 'codex-config-toml',
    configDir: dir,
    providerId: 'ark',
    baseUrl: 'https://new/v3',
    model: 'new-model'
  })
  const text = readFileSync(configPath, 'utf8')
  assert(text.includes('notify = [\n  ["a","b"],\n  ["c","d"],\n]'), '多行数组原样保留')
  assert(/^model_provider = "ark"$/m.test(text), '真实顶层 model_provider 已写入')
  assert(/^model = "new-model"$/m.test(text), '真实顶层 model 被更新')
  assert(!text.includes('model = "old"'), '旧顶层 model 不残留')
  assertEq((text.match(/^\[model_providers\.ark\]\nname = "ark"$/gm) || []).length, 1, '只新增一个真实 provider 表')
  return '多行数组 ✓'
})

await r.check('C4', 'WorkBuddy 登录改用私有 CLI 的 ACP 登录，不再复用 CodeBuddy 账号', () => {
  const preset = getAgentConnectPreset('workbuddy-desktop')
  assertEq(preset.login?.mode, 'workbuddy-acp', 'WorkBuddy 登录入口是 ACP 登录')
  assert(!preset.login.command.toLowerCase().includes('codebuddy'), '登录命令不再是 CodeBuddy 官方 CLI')
  assert(preset.note.includes('WorkBuddy 自己的账号'), '预设说明标明使用 WorkBuddy 自己的账号')
  const meta = getAgentConnectMeta('workbuddy-desktop')
  assert(meta.loginCommand.toLowerCase().includes('workbuddy'), '向导登录文案指向 WorkBuddy')
  assert(!meta.loginCommand.toLowerCase().includes('codebuddy'), '向导登录文案不再出现 CodeBuddy 登录命令')
  assert(meta.note.includes('WorkBuddy'), '向导说明标明 WorkBuddy 自有账号登录')
  return 'WorkBuddy 自有登录预设 ✓'
})

await r.check('S1', '前端元数据与主进程 Agent 集合一致，初始步骤/校验/轮询上限正确', () => {
  const metaIds = new Set(['kimi', 'claude', 'codex', 'qoder', 'trae', 'cline', 'codebuddy', 'zhipu'].map(getAgentConnectMeta).filter(Boolean).map((m) => m.id))
  assertEq(metaIds.size, 8, '关键 Agent 都有前端元数据')
  assertEq(initialWizardStep({ detected: false, ready: false, hasHarness: true }), 'install', '未安装→安装')
  assertEq(initialWizardStep({ detected: true, ready: false, hasHarness: true }), 'choose', '已安装→选择')
  assertEq(initialWizardStep({ detected: true, ready: true, hasHarness: true }), 'choose', '已就绪也可重新配置，不锁死 done')

  const claude = getAgentConnectMeta('claude')
  const missing = validateApiForm(claude, { baseUrl: '', model: '', token: '', apiKey: '' })
  assert(!missing.ok && missing.missing.length >= 3, 'Claude 必填与 Token/Key 至少一项校验')
  const ok = validateApiForm(claude, { baseUrl: 'https://x', model: 'm', token: 't', apiKey: '' })
  assert(ok.ok, '填齐后通过')

  const found = findAgentHarness({ agents: [{ id: 'kimi', detected: true, harness: { ready: true } }] }, 'kimi')
  assert(found.ready && found.detected, '从状态视图定位 harness')
  assert(isPollExhausted(999), '轮询上限可判定')
  return '状态机 ✓'
})

await r.check('S2', '写入器拒绝非法 provider 名与缺失必填，避免生成损坏 TOML', () => {
  let threw = false
  try {
    writeKimiAuthConfig({
      kind: 'kimi-config-toml',
      configDir: join(work, '.kimi-bad'),
      providerId: 'bad id!',
      baseUrl: 'https://x',
      model: 'm'
    })
  } catch {
    threw = true
  }
  assert(threw, '非法 providerId 被拒')
  threw = false
  try {
    writeKimiAuthConfig({
      kind: 'kimi-config-toml',
      configDir: join(work, '.kimi-bad-type'),
      providerId: 'ok',
      providerType: 'openai-compatible',
      baseUrl: 'https://x',
      model: 'm'
    })
  } catch {
    threw = true
  }
  assert(threw, '不支持的 Kimi 协议类型被拒')
  threw = false
  try {
    writeCodexAuthConfig({
      kind: 'codex-config-toml',
      configDir: join(work, '.codex-bad'),
      providerId: 'ok',
      baseUrl: '',
      model: 'm'
    })
  } catch {
    threw = true
  }
  assert(threw, '空 baseUrl 被拒')
  return '输入校验 ✓'
})

try {
  rmSync(work, { recursive: true, force: true })
} catch {
  /* 临时目录清理失败不影响验收结论 */
}

function assertDeepEqSafe(actual, expected, message) {
  assertEq(JSON.stringify(actual), JSON.stringify(expected), message)
}

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-agent-connect.json'), result)
process.exit(ok ? 0 : 1)
