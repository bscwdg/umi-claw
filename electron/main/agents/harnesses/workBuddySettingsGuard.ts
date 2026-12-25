// electron/main/agents/harnesses/workBuddySettingsGuard.ts —— WorkBuddy settings.json 凭据旁路识别
//
// 为什么单独：WorkBuddy 私有 CLI 会从共享的 ~/.codebuddy/settings*.json 读取 CodeBuddy 的
// env token / apiKeyHelper；Umi 要求 WorkBuddy 只用 workbuddy-desktop.info 自有凭据，命中即 fail-closed。
// 这里用保守文本匹配（不做 JSONC 解析的容错分支），宁可误报让用户移除，也不让 CodeBuddy 凭据串进 WorkBuddy。

export const WORKBUDDY_SHARED_CREDENTIAL_PATTERN =
  /"(?:CODEBUDDY_AUTH_TOKEN|CODEBUDDY_API_KEY|apiKeyHelper)"\s*:/

/** settings 文本是否声明了 CodeBuddy 凭据字段（env token 或 apiKeyHelper） */
export function workBuddySettingsHasSharedCredential(text: string): boolean {
  return WORKBUDDY_SHARED_CREDENTIAL_PATTERN.test(text)
}
