// tools/approval-spike/index.mjs —— 工具审批闸门入口【实验原型，不随包、不启用】
//
// 为什么放在 tools/：审批面未接前不进安装包（见同目录 guard.mjs 头部与 workspace ADR）；
// 入口只做一件事：加载时把规则注册进 OpenClaw，规则/审计在 guard.mjs。
// 规则与审计在 guard.mjs（accept 直接打它，不经过本入口）。
// 注意：默认不启用（宿主尚未接审批面），启用前必须保证有可用的 approval surface，
// 否则调用会被 Gateway 阻塞到超时（这是原生 requireApproval 的 fail-closed 语义）。

import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'

import { registerApproval } from './guard.mjs'

export default definePluginEntry({
  id: 'umi-approval',
  name: 'Umi Approval Gate',
  description:
    '高风险工具审批闸门：删除/覆盖文件、写文件、对外发消息、改配置在 before_tool_call 里返回 requireApproval（Gateway 原生 pending approval，超时/无审批面一律拒绝），并把决定写入本地审计 JSONL。',
  register(api) {
    registerApproval(api)
  }
})
