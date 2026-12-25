// electron/main/agents/harnesses/workbuddy.ts —— WorkBuddy 桌面版私有 CLI 的 ACP harness
//
// 为什么单独：WorkBuddy 独立 Agent 使用桌面版自带的私有 codebuddy CLI（不是官方独立
// CodeBuddy Code 包），由 Umi 生成 launcher 以 `--acp --serve` 启动并过滤 HTTP 横幅。
// 登录使用私有 CLI 自己的 WorkBuddy 账号凭据（workbuddy-desktop.info），不再复用 CodeBuddy
// 官方账号，也不读取 WorkBuddy 桌面版加密登录态。

import type { AcpHarnessClient, AcpHarnessClientOptions } from './types'
import {
  hashFingerprintValue,
  createExternalCliHarnessAdapter,
  type ExternalCliContext,
  type ExternalCliProfile
} from './externalCliHarness'
import { readCodeBuddyProfile } from './codebuddy'
import { workBuddyAcpArgs, workBuddyLauncherPath } from './workbuddyDesktop'
import type { AcpHarnessTarget } from './types'

const WORKBUDDY_VERIFY_TIMEOUT_MS = 150_000
const VERIFY_PROMPT_TEXT = '这是一次连通性自检。请不要调用任何工具，只回复两个字：正常。'

function readProfile(ctx: ExternalCliContext, target?: AcpHarnessTarget): ExternalCliProfile {
  const base = readCodeBuddyProfile(ctx, target, { workBuddy: true })
  const launcherText = ctx.readText(workBuddyLauncherPath(ctx.dataDir))
  const hint = [
    base.hint,
    'WorkBuddy 使用桌面版自带私有 CLI，由 Umi 生成 launcher 以 --acp --serve 启动（会同时开一个仅本机随机端口 HTTP 服务）；Umi 使用 WorkBuddy 自己的 CLI 登录凭据（通过接入向导完成 WorkBuddy 账号登录），并在 launcher 中固定 workbuddy-desktop.info 路径、剥离 CodeBuddy 的环境变量凭据，不桥接 WorkBuddy 桌面版登录态'
  ]
    .filter(Boolean)
    .join('；')
  return {
    ...base,
    fingerprintMaterial: `${base.fingerprintMaterial}|workbuddyLauncher=${hashFingerprintValue(launcherText)}`,
    hint
  }
}

export function createWorkBuddyAcpHarnessAdapter(
  options: AcpHarnessClientOptions = {}
): AcpHarnessClient {
  return createExternalCliHarnessAdapter(
    {
      id: 'workbuddy-desktop',
      label: 'WorkBuddy',
      templateVersion: 'v1',
      command: 'umi-workbuddy',
      args: workBuddyAcpArgs(),
      timeoutMs: WORKBUDDY_VERIFY_TIMEOUT_MS,
      verifyPrompt: VERIFY_PROMPT_TEXT,
      installHint:
        '未检测到 WorkBuddy 桌面版自带 CLI；请先安装 WorkBuddy 桌面版 5.x（Umi 不提供 WorkBuddy 一键安装）；Umi 使用 WorkBuddy 自己的 CLI 登录凭据，需先在接入向导中完成 WorkBuddy 登录',
      readProfile,
      authFailureHint:
        'WorkBuddy 登录态已失效：请在「接入向导」重新登录 WorkBuddy（打开登录终端 / 浏览器完成授权）后再点「初始化 WorkBuddy」',
      successMessage: () =>
        'WorkBuddy 私有 CLI 已通过最小真实对话验证；主会话强制 default 审批模式（用户原生 allow 规则仍可能自动放行，属已知边界）'
    },
    options
  )
}
