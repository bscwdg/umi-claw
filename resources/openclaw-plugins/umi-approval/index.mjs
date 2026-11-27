// resources/openclaw-plugins/umi-approval/index.mjs —— 工具审批闸门入口【随包，默认不启用】
//
// 为什么随包但不启用：App 侧只有 CLI 一次性查询（pending/resolve），没有常驻审批投递
// 路由；直接启用会让 OpenClaw 以 no-approval-route 立即拒绝危险调用。等常驻审批客户端
// （Gateway WS / Control UI）验证后才开放启用开关。
// 入口只做一件事：加载时把规则注册进 OpenClaw，规则/审计在 guard.mjs。

import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'

import { registerApproval } from './guard.mjs'

export default definePluginEntry({
  id: 'umi-approval',
  name: 'Umi Approval Gate',
  description:
    '高风险工具审批闸门：删除/覆盖文件、写文件、对外发消息、改配置在 before_tool_call 里返回 requireApproval（Gateway 原生 pending approval，超时/无审批面一律拒绝），并把决定写入本地审计 JSONL。默认不启用；App 侧已有常驻 WS 审批投递路由（实验性），经官方 config patch 启用并 health 确认加载后生效。',
  register(api) {
    registerApproval(api)
  }
})
