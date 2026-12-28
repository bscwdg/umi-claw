// resources/openclaw-plugins/feiyu-sticker/index.mjs —— OpenClaw 原生插件入口
//
// 入口只做 SDK 注册；策略/状态/投递编排在 policy.mjs / runner.mjs / plugin.mjs，
// accept 直接 import 这些文件做行为断言（不经过本入口）。

import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'

import { registerFeiyuSticker } from './plugin.mjs'

export default definePluginEntry({
  id: 'feiyu-sticker',
  name: 'Feiyu Sticker',
  description:
    '大肥鱼 QQ 表情包发送工具 feiyu_send_sticker：仅对 feiyu agent 的 qqbot 会话暴露；按情绪/关键词从本地表情包库挑一张，经官方 ctx.delivery.send 发到当前私聊/群聊会话（不改宿主元数据、不绕出站链路）。配置 version≠1 或路径不全时不注册工具。',
  register(api) {
    registerFeiyuSticker(api)
  }
})
