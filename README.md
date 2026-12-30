# 🦞 Umi Claw

> 基于 OpenClaw 的本地 AI 应用工作台，让 AI 助手真正融入工作与生活。
>
> Umi Claw（U 盘小龙虾）是一款基于 OpenClaw 构建的桌面 AI 应用工作台，采用 Electron + Vue3 + Vite 开发，支持 U 盘便携运行、本机即插即用及一键安装。支持 OpenClaw 上游版本迭代与更新，提供独立的数据存储和隔离机制，让 AI 助手的部署、管理和使用更加简单自由。
>
> Windows / macOS / Linux · 数据默认留在本机 · 支持 U 盘便携

[![Latest](https://img.shields.io/badge/latest-v5.2.3-brightgreen)](https://github.com/bscwdg/umi-claw/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **当前版本：`v5.2.3`（2026-12-27）** · [⬇️ 下载安装包](https://github.com/bscwdg/umi-claw/releases/latest) · [使用文档](doc/Umi_Claw_使用文档.docx) · [更新日志](CHANGELOG.md)
>
> **4.x 线已于 2026-12-05 冻结归档**（`archive/freeze-4.0-2026-12-05`），不再接收功能改动；新装 / 升级请使用 `master` 或 `release/5.0`。
>
> `master` 已于 2026-12-27 同步 `release/5.0` 最新快照（`v5.2.3`）；5.x 功能开发在 `release/5.0`，稳定后合入 `master`。
>
> 原跟踪 `master` 的 1.0 用户请改用 `release/1.0`；继续跟随默认分支的旧克隆请 `git fetch origin && git reset --hard origin/master`。旧 `master` tip 已归档到 tag `archive/master-pre-sync-5.0-2026-12-14`。

<p align="center">
  <img src="doc/images/readme/dashboard.png" width="49%" alt="控制台：OpenClaw 状态、模型与用量" />
  <img src="doc/images/readme/plugins.png" width="49%" alt="插件管理：官方插件与第三方插件" />
</p>
<p align="center">
  <img src="doc/images/readme/feiyu.png" width="72%" alt="大肥鱼：归档与当前状态" />
</p>

> 截图来自 5.x 实际运行；更多界面截图见 [Umi Claw 使用文档](doc/Umi_Claw_使用文档.docx)。

## 它是什么

Umi Claw 在 OpenClaw 网关之上叠了五层能力，共用一个桌面壳：

| 方向 | 内容 |
| --- | --- |
| **OpenClaw 管理** | 一键启动 / 停止 / 重启、网关状态与启动阶段、模型与渠道、技能、终端、日志、Obsidian 知识库、数据目录、U 盘便携 |
| **多 Agent** | Agent 管理 / 协作工作台 / 直接对话；DSH、Kimi、Claude Code、Codex、Qoder、TRAE、Cline、CodeBuddy、WorkBuddy 等 ACP Agent 接入；只读工作流观察（任务链 / 渠道 / 交付物接力） |
| **AI 工作台** | 营销：商家大脑 / 商家资料库 / AI 顾问 / 内容中心 / 热点雷达 / 提示词管理；办公：新的一天 / 工作记录 / 日报周报 / 工作问答 / 工具箱 / 工作资料库 / 到点提醒 |
| **大肥鱼** | 会聊天、有关系、有记忆、有自己生活、每天写日记的 AI 角色；内置开源动画桌宠、Codex V1/V2 宠物包导入、表情包、语音条、主动消息、人格包与备份（默认关闭） |
| **插件生态** | 官方内置插件 + 受控第三方 `.umi-plugin`；Ed25519 签名、TOFU 信任、`utilityProcess` 独立进程、权限授权、更新 / 回滚 / 卸载、审计与 Kill Switch |

## 下载与安装

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows 10/11 x64 | `Umi-Claw-Setup-*.exe` | 首次运行如遇 SmartScreen 提示，请先核对下载来源与文件哈希 |
| macOS（Apple Silicon） | `*-arm64.dmg` / `*-arm64-mac.zip` | 目前**仅提供 arm64**；Intel Mac 需从源码构建 |
| Linux x64 | `*.AppImage` | 下载后 `chmod +x` 运行；当前只提供 AppImage |

第一次启动：

1. 安装（或解压）并启动 Umi Claw。
2. 按首启向导准备运行环境——应用会自动下载便携 Node.js 与 OpenClaw 运行时。
3. 在「模型配置」里填写模型服务商 API Key（可先测试连通）。
4. 在「控制台」启动 OpenClaw。
5. 进入「渠道接入」接入微信 / 企业微信 / QQ / 飞书，或直接使用内置能力。

**U 盘便携**：安装版数据默认在 `%APPDATA%\UmiClaw\data`；把程序目录复制到 U 盘，并在 exe 同级创建 `data` 文件夹，即进入便携模式。当前发布页暂无独立 portable zip，需要先安装或构建后复制。

> 当前发布流水线未配置统一代码签名；如系统提示「未知发布者」，请确认下载来源、核对 Release 资产与哈希后再运行。

## 架构与目录

Umi Claw 是 Electron + Vue3 的本地优先桌面应用，底座是 OpenClaw 网关。运行时由五类角色组成：

![Umi Claw 架构（5.x）](doc/images/architecture-5x.jpg)

> 图注：模型 API Key 在 `openclaw.json`；插件 / 语音 Key 走 `safeStorage`；kernel / services 细责见 [架构设计 §2](doc/ARCHITECTURE.md)。

三条硬边界：

1. **renderer 不直接碰系统能力**：所有能力经 `preload` 暴露的 `window.api` → IPC → 宿主服务；宿主页面默认不持有网关 token、不直连数据库。**插件 UI 例外见 [架构设计](doc/ARCHITECTURE.md) §5.4**。
2. **插件只经 `ctx` / `plugin-sdk` 访问宿主**：官方插件可以用宿主服务，但不得 import 宿主任意模块；第三方插件额外受 manifest 权限与独立进程约束。
3. **配置与密钥归宿主进程**：插件不能直接写 `openclaw.json`；第三方插件进程默认拿不到模型 / 渠道密钥。**插件 UI 例外见 [架构设计](doc/ARCHITECTURE.md) §5.4**。

完整的分层、数据流、信任链与安全边界见 [架构设计](doc/ARCHITECTURE.md)；AI 技术架构（Context Pack / RAG / usage / 评测）见该文档第 3 节。

```text
umi-claw/
├── electron/
│   ├── main/
│   │   ├── index.ts             # 只做组装（窗口 / 托盘 / IPC / 服务与插件启动）
│   │   ├── kernel/              # 插件内核：manifest / registry / lifecycle / 隔离进程
│   │   ├── services/            # 宿主服务：gateway / db / knowledge / context / hostUi / consent / 插件运行时
│   │   ├── database/            # schema / migration / db-worker 客户端
│   │   ├── ipc/host/            # 宿主 IPC 通道
│   │   ├── claw/                # clawManager 拆出的纯模块（reclaim / doctor / gatewayRuntime / skills / …）
│   │   ├── agents/              # 多 Agent：名册 / ACP harness / 直接对话 / 工作流路由
│   │   ├── character/           # 大肥鱼宿主模块（桌宠 / 关系 / 生活 / 日记 / 主动消息）
│   │   ├── fish/voice/          # TTS / SILK / 克隆 / 外部 TTS
│   │   └── clawManager.ts / configManager.ts / downloadManager.ts / channelManager.ts / …
│   └── preload/                 # contextBridge + window.api 类型
├── plugins/                     # 官方内置插件：work / marketing / hello / shared
├── plugin-sdk/                  # 插件 SDK：public / official-* / client* / testing
├── src/                         # 渲染端：views / character / renderer / stores / composables
├── resources/                   # 随包数据与脚本（openclaw-plugins / character / db-worker / pdfjs / …）
├── test/                        # accept + e2e + packaged smoke（零 npm 依赖）
├── scripts/                     # 构建 / 验收 / 生成 / 边界与样式门禁 / umi-plugin CLI
├── tools/ services/lab/         # 离线评测 / RAG A/B / 审批 e2e / 评测服务样例
├── templates/plugin/            # 插件模板（不进 plugins 扫描）
├── docs/                        # 现行样式规范
├── doc/                         # 计划、施工日志、运维手册、插件 API、架构与归档
└── package.json
```

### AI 调用链路

![Umi Claw AI 调用链路（5.x）](doc/images/ai-pipeline-5x.png)

## 5.0 分支升级简介

5.0 的重点不是“能装插件”，而是“**安全地装第三方能力**”：

- **Ed25519 签名**：`.umi-plugin` 包对文件集做 canonical 哈希并签名；篡改文件集即验签失败。
- **TOFU 首次信任**：自签包首次安装展示密钥指纹并要求显式确认；同 keyId 换指纹或换 keyId 会被拒绝。
- **独立进程 + Node 权限**：第三方插件默认运行在 Electron `utilityProcess`，用 `NODE_OPTIONS` 文件权限 + 显式 env 白名单限制 `fs` / 子进程；这是独立进程与 Node API 层护栏，**不是沙箱，网络仍可直连**。
- **默认拒绝的权限**：插件服务调用经 broker 按 manifest 权限授权，设置页可逐项授权 / 撤销。
- **UI 挂载（全信任同页）**：`uiTrust=allowed` 的自签插件可在插件管理详情内挂载 `ui/`；与宿主同页运行，可访问 `window.api` / 宿主 DOM / 终端 / 网关 token，**不是沙箱隔离**；不可信第三方仍禁止。
- **可回滚的安装**：验签 → 安全解包 → 版本目录 → 数据快照；更新保留 previous，回滚同时恢复版本与数据。
- **可运维**：安装 / 更新 / 回滚 / 卸载审计 JSONL、诊断、备份保留、吊销列表与 Kill Switch。

详细设计见 [扩展性规划](doc/PLAN-5.0-EXTENSIBILITY.md)、[插件 API](doc/PLUGIN-API.md) 与 [插件开发指南](doc/PLUGIN-DEV-GUIDE.md)。

## 功能

### OpenClaw 管理

- 一键启动 / 停止 / 重启，启动阶段与 ETA、就绪态、实时日志。
- 模型服务商管理：DeepSeek、豆包、火山方舟、Kimi、通义千问、智谱、OpenAI、Claude 等预设，支持在线拉取最新模型列表。
- 中文技能安装 / 启停 / 远程同步更新；内置终端（PTY）。
- 渠道接入：微信内置；企业微信、QQ 机器人走官方插件；飞书自建应用。
- Obsidian 知识库：本地向量索引 + MCP 工具，回答先查笔记、命中可回原文核对；embedding 支持云端或本地模型。
- 便携模式、国内镜像加速、数据目录可选、诊断包导出。
- 环境初始化：可按按需更新node以及OpenClaw的版本。

### 多 Agent 与工作流

- **Agent 管理**：支持接入 DSH、Kimi、Claude Code、Codex、Qoder（国内版）、TRAE（国内版）、Cline、CodeBuddy、WorkBuddy 等 ACP Agent，完成命令检测与名册入列；支持 harness 的 Agent 可初始化 ACP 启动配置，其中 Kimi / Qoder / TRAE / Cline / CodeBuddy 支持应用内一键安装；智谱 GLM 经 `glm-acp-agent` 社区桥接入（不支持 harness 初始化）。
- **协作与对话**：Agent 管理页管理 Agent 的角色、协作关系与系统默认；协作工作台提供任务板、会话与子代理；支持直接对话（普通 Agent 走 OpenAI 流式，ACP Agent 走 ACP runner）。
- **权限与登录隔离**：ACP 工具权限请求接入全局审批弹窗（仅允许一次 / 拒绝）；WorkBuddy 使用独立 Agent 与自有账号登录隔离。
- **工作流观察**：只读实时查看 OpenClaw 会话与子代理；按任务链展示「最近任务 / 全部任务 / 全部会话」，恢复已清理的 ACP 子会话，并显示结果是否达成、重试尝试、交付物接力、任务来源 / 推送渠道、结果汇总终点及运行态动效；支持按会话查看日志与历史回补。
- 实现与审查记录见 [施工日志](doc/PROGRESS-4.0.md)。

### AI 工作台

**营销（marketing 插件）**

- 商家大脑：品牌 / 定位 / 客群 / 语气档案，资料完整度提示。
- 商家资料库：Word / Excel / PDF / 网址 / 文本导入，逐篇分析后按预算检索引用。
- AI 顾问：基于商家资料的流式问答，引用事实、不编造。
- 内容中心：一次生成 3 版候选，审核驳回 / 修订闭环，历史版本可对比。
- 热点雷达：多源榜单聚合 + AI 相关性评分，联动内容中心。
- 提示词管理：注册表 + 覆盖版本，改动前风险确认、可回滚。

**办公（work 插件）**

- 新的一天：今日待办聚合 + 一句话智能入口。
- 工作记录：手动 / AI 候选 / 完成联动；候选确认后才成为事实。
- 日报周报：事实确定性聚合 → AI 表达 → 编辑确认，生成快照可溯源。
- 工作问答：基于工作记忆作答，附「依据」。
- 工具箱：会议纪要、邮件起草、润色 / 翻译 / 摘要。
- 工作资料库、到点提醒、AI 的世界（查看记忆组成与裁剪原因）。

### 大肥鱼（默认关闭）

> 不只是聊天机器人。它会记住交互、记录日记、和你建立关系，并通过表情包、语音条和主动消息，让 AI 助手有更连续的陪伴感。

- **形象**：透明置顶桌宠，内置开源序列帧动画（按 60fps 时间片播放）与气泡；可拖拽、松手落下回弹、按间隔自动散步；大肥鱼页头和侧栏底部提供显示/收起与快捷互动入口，页面/桌宠/侧栏的摸喂走同一互动事件；可导入自己的 PNG / GIF / 六态图覆盖，也可导入 Codex V1/V2 动画宠物包（pet.json + spritesheet，图集 ≤20MB；用户包只存本机、不随安装包分发；V2 待机时支持窗口内指针朝向跟随）。
  内置形象与动作直接使用 [YunYueSama/codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet)
  （大肥鱼项目署名许可 1.0，作者 YunYueSama，详见 `NOTICE.md` 与使用指南）。
- **聊天**：流式气泡、表情映射、会话代际清空；每轮注入当前称呼 / 阶段 / 心情 / 今日活动。
- **关系**：熟悉 / 亲密 / 连续天数三轴，阶段只升不降，每日上限与解锁提示。
- **生活与主动**：从日常抽取生活卡，按静默期 / 免打扰 / 日上限发主动消息；未回复会按关系试探、换话题或退避。
- **记忆**：确认年龄后 23:00 自动写日记（workspace + Obsidian `大肥鱼/日记`）。
- **语音与表情包**：TTS → SILK → QQ 语音条；应用内聊天按心情自动配表情包。
- **人格包 / 备份**：人格、知识、主动消息语料、关系记忆与日记可整包导出 / 导入，导入前自动备份。

<details>
<summary>技术实现细节</summary>

- 关系更新使用 `refId` 幂等，重复事件不会重复加分。
- 主动消息由 30s tick 驱动；支持固定 / 随机间隔（1–720 分钟）与每日上限最高 60；候选去重 / 冷却后交给 `feiyu` agent 生成文案，失败回退规则候选。
- 表情包按情绪 / 标签管理，sha256 去重；首次启动内置 33 张许可允许的鲸鱼娘表情（YunYueSama/codex-deepseek-pet 图集逐帧拆分；可编辑/删除；单张删除后不自动复活，删除全部数据后的下次启动会补齐缺失内置帧，库满 200 时跳过），用户仍可导入自己的图片；QQ 发图走 `file_type=1` + `msg_type=7`，应用内聊天每轮最多 1 张、同图 10 分钟冷却。
- 语音：16k PCM → SILK → QQ 语音条（失败降级文字）；外部 TTS 支持 OpenAI 兼容 `/v1/audio/speech` 与 Voicebox。QQ 语音条入站调用方尚未接线。
- 完整说明见 [大肥鱼使用指南](doc/大肥鱼-使用指南.md) 与 [角色规划](PLAN-FISH-CHARACTER.md)。

</details>

### 配套硬件：大肥鱼桌面机（ESP32-S3）

大肥鱼不只是屏幕里的桌宠，也有一台可对话的实体桌面硬件：ESP32-S3 + 1.54 寸 240×240 彩屏 + 麦克风 + 喇叭，按住按键说话，走 Wi-Fi 连到本机 Umi Claw 设备桥，完成 **STT → 大肥鱼 Agent 对话 → TTS 播报**，屏幕同步显示 listening / thinking / speaking 状态和表情。设备与电脑之间的音频和控制全部走局域网 WebSocket，**日常使用不需要插 USB 数据线**（USB 仅用于烧录固件与看串口日志），用独立 5V 供电即可无线运行。

| 硬件布局参考 | 购买清单参考 |
| --- | --- |
| ![硬件布局参考](doc/hardware/hardware-layout.png) | ![硬件购买清单](doc/hardware/hardware-bom.png) |

**物料清单（DIY）**

| 物料 | 规格 / 说明 |
| --- | --- |
| 主控 | ESP32-S3 开发板，16MB Flash，USB-C，板载 CH340 |
| 屏幕 | 1.54 寸 ST7789 IPS 240×240，4 线 SPI（无触摸） |
| 麦克风 | INMP441 I2S 全向麦克风 |
| 功放 / 喇叭 | MAX98357A I2S 功放 + 4Ω 小喇叭（功放建议独立 5V、与主控共地） |
| 按键 | 板载 BOOT（GPIO0，兼作长按 3s 进配网）/ 外接按键 GPIO2 / TTP223 触摸 GPIO1 |
| 供电 / 结构 | 稳定 5V/≥1A（功放瞬态电流大，建议 2A）；9×15cm 洞洞板、排母、杜邦线 |

**关键接线（完整引脚表见固件 `HARDWARE.md`）**：屏幕 SCL=GPIO12 / SDA=GPIO11 / CS=GPIO10 / DC=GPIO9 / RST=GPIO14 / 背光接 3V3（屏电源用 3.3V）；INMP441 BCLK=GPIO5 / WS=GPIO6 / DIN=GPIO7 / L/R 接 GND；MAX98357A BCLK=GPIO21 / LRC=GPIO17 / DIN=GPIO47 / VIN 独立 5V。

**配网与配对（开箱流程）**

1. **配 Wi-Fi**：首次无配置、连不上 Wi-Fi 或开机长按 BOOT 3 秒，设备开放 `Feiyu-Setup-XXXX` 热点，手机连上后在门户填 Wi-Fi 密码和运行 Umi Claw 的电脑局域网 IP（如 `192.168.31.63:17321`），保存即写入 NVS 并重启自动连回。
2. **配对（防冒领的 6 位短码）**：在 Umi Claw「大肥鱼 → 设置 → 硬件设备」启用设备桥；设备首次连接进入配对，屏幕显示一组 6 位数字，宿主卡片显示同一组码——核对两块屏一致后点「**码一致，批准配对**」。短码由设备一次性 `pairNonce` 与宿主 `challenge` 经 HMAC-SHA256 派生（固定跨端向量 `265997`，固件与宿主严格一致），批准令牌只定向发给完成协商的那一条连接，同 deviceId 的第二条连接拿不到令牌。
3. **日常使用**：配对令牌以 SHA-256 哈希存在本机 `data/character/device-bridge.json`（不含明文），设备 NVS 保存令牌，断电/换供电自动重连，无需重新配对；解除配对会吊销哈希并断开设备。

**安全与边界**：当前为家庭局域网明文 `ws://`（依赖 WPA2），默认仅监听 `127.0.0.1`，显式开启「允许局域网」才绑定 `0.0.0.0`；配对有连接 / hello / auth 三类限流与退避。**跨网络外网使用（云中继 WSS）、USB CDC 直连、mDNS 自动发现宿主属于后续 P4/P5**。通信协议见 [设备协议 DEVICE-PROTOCOL.md](doc/DEVICE-PROTOCOL.md)；固件（ESP-IDF v6.1.1，含 `pair_code.c`、SoftAP 配网、屏幕表情/数字渲染）在独立硬件仓维护，接线、烧录与串口排查见该仓 `HARDWARE.md`。

### 插件生态

- **官方内置插件**：marketing 与 work 随宿主构建，可独立启停；插件失效不影响宿主启动。
- **受控第三方**：安装签名 `.umi-plugin`；自签包首次安装走 TOFU 确认，`uiTrust=allowed` 的自签插件可在详情内挂载 UI（全信任同页，可访问 `window.api` / 宿主 DOM / 终端 / 网关 token，非沙箱），不可信第三方仍禁止。
- **插件管理**：已安装列表、启用 / 禁用、配置（manifest `configSchema` 渲染）、诊断、审计。
- **权限**：按 manifest 授权 / 撤销，默认拒绝；吊销后停止运行中的隔离进程。
- **更新 / 回滚 / 卸载**：保留 previous 版本与数据快照；卸载可选保留数据。
- **开发**：`templates/plugin/` 起步，SDK 在 `plugin-sdk/`，CLI 为 `scripts/umi-plugin.mjs`（keygen / pack / verify）。

### 5.x 能力

- **本地向量模型**：知识库可选 bge-small-zh-v1.5 离线 embedding（Windows x64，约 54MB，不随安装包）。
- **评测**：`tools/eval`（mock 门禁 + live 档、Wilson 95% CI、分层门槛与基线对比）。
- **RAG A/B**：`tools/rag-ab` 多方案对照（当前结论阴性，不默认开混合召回）。
- **可信执行（beta）**：`umi-approval` 常驻审批与待审批页，默认关闭；规则是摩擦层，不是生产级隔离。
- **可观测**：本地埋点（不上传）、运行指标页、脱敏诊断包。

## 版本与分支

| 版本 | 分支 / 状态 | 定位 |
| --- | --- | --- |
| **5.0（最新 `v5.2.3`）** | `master`（默认分支，已同步） / `release/5.0`（开发与发布） | 受控第三方插件 + 多 Agent + 大肥鱼 + 营销 / 办公工作台 |
| **4.x（`v4.1.0`）** | `release/4.0` · **已于 2026-12-05 冻结归档** | 插件化宿主；分支内 4.2–4.4 增强未发布，后续不再发布 |
| **3.0** | `release/3.0` · 2026-11-14 冻结 | AI 工作记忆 + 每日工作闭环；已并入 5.0 的 work 插件 |
| **2.0** | `release/2.0` · 2026-11-14 冻结 | AI 营销工作台；已并入 5.0 的 marketing 插件 |
| **1.0（`v1.0.0`）** | `release/1.0` · 2026-11-14 冻结 | OpenClaw 管理基础版；已冻结归档 |

> `master` 是默认分支，已于 2026-12-27 同步 `release/5.0` 快照（`v5.2.3`）；5.x 功能开发在 `release/5.0`，稳定后合入 `master`。2.0 / 3.0 / 4.x 只做归档。

## 快速开始（开发者）

环境要求：Node.js 18+（构建 / 开发）；跑 `npm run accept` 需 Node.js 22.13+。

```bash
git clone https://github.com/bscwdg/umi-claw.git
cd umi-claw
git switch release/5.0       # 5.x 开发分支；只使用发布版请 git checkout v5.2.3

npm install
npm run dev

# 类型检查
npm run typecheck:node
npm run typecheck:web
npm run typecheck:vue

# 全量验收：154 套（accept×148 + e2e×5 + smoke，2026-12-30 实测）
npm run accept

# 构建
npm run build:win     # Windows
npm run build:mac     # macOS
npm run build:linux   # Linux
```

> 打包时 Electron / electron-builder 二进制需从 GitHub 下载，国内网络可先设置 npmmirror 镜像与缓存目录，详见 [运行手册](doc/RUNBOOK-4.0.md)。`npm run accept` 建议使用短 `TEMP` 路径；便携 Node 优先，没有时回退当前 Node（见 [AGENTS.md](AGENTS.md) §10）。
>
> 便携模式、网关启动失败、插件安装失败等排障见下方 FAQ 与 [运行手册](doc/RUNBOOK-4.0.md)。

## 数据与隐私

数据目录：开发环境为项目根 `data/`；安装版默认 `%APPDATA%\UmiClaw\data`；便携版为 exe 同级 `data/`。

| 对象 | 位置 |
| --- | --- |
| 应用 / 网关配置 | `<dataDir>/config/.openclaw/openclaw.json` |
| 日志 | `<dataDir>/logs/runtime-debug.log` |
| 插件数据 | `<dataDir>/plugins/<id>/data.db` |
| 5.0 安装包 / 信任 / 审计 | `<dataDir>/plugin-packages/`、`plugin-trust.json`、`plugin-audit.log`、`plugin-revocations.json` |
| 大肥鱼 | `<dataDir>/character/`（设置 / 状态 / 关系 / 表情包 / 形象） |
| 密钥 | 模型 API Key 在 `openclaw.json` 的 `models.providers[].apiKey`；插件密钥走 `safeStorage`（命名空间 `plugin:<id>:<key>`）；语音密钥走 `safeStorage` → `<dataDir>/voice/key.bin` |

**隐私原则**：本地优先，资料默认只存本机。但**本地存储不等于所有数据不出本机**——主动发起 AI 操作时，相关上下文会发送给所选模型服务商；云端 embedding 的分块与检索词也会发往服务商（可改用本地 embedding）。模型 API Key 按 OpenClaw 契约保存在 `openclaw.json`（不要分享该文件）；插件 / 语音密钥不写日志与导出包；本地埋点不上传；诊断包默认不含日志。

## 常见问题

<details>
<summary>Windows 下网关启动失败（OpenClaw ≥ 2026.10.9）</summary>

日志出现 `Windows ACL permits untrusted SQLite staging access on ancestor` 或 `undergoing offline maintenance` 时，是数据目录 ACL 过于宽松。用管理员 PowerShell 收紧：

```powershell
icacls "<数据目录>" /inheritance:r /grant "NT AUTHORITY\SYSTEM:(OI)(CI)F" /grant "$(whoami):(OI)(CI)F"
```

</details>

<details>
<summary>5.0 第三方插件安装失败</summary>

- `PACKAGE_SIGNATURE_MISSING` / `PACKAGE_SIGNATURE_INVALID`：包未签名或签名损坏。
- `PACKAGE_UNTRUSTED_KEY`：自签包首次安装需勾选确认密钥（TOFU）。
- `PACKAGE_TOFU_MISMATCH`：同一 keyId 指纹变化，确认来源前不要继续。
- `PLUGIN_INCOMPATIBLE`：`apiVersion` / `engines.host` 与宿主不兼容。
- `PLUGIN_KILL_SWITCH`：安装能力被显式停用。

</details>

<details>
<summary>便携模式 / 升级</summary>

便携模式替换程序文件即可，保留 `data` 与 `context-data`；替换前关闭 Excel / WPS 等可能占用数据文件的程序。安装器升级会按 `build/installer.nsh` 自动搬迁旧 `data` / `context-data`。

</details>

<details>
<summary>国内镜像打包（Windows PowerShell）</summary>

打包时 Electron 及 electron-builder 二进制需从 GitHub 下载，国内网络容易超时失败。可先设置 npmmirror 镜像和本地缓存目录再构建：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
$env:ELECTRON_BUILDER_CACHE="<你的缓存目录>"  # 例如 D:\electron-builder-cache，按需修改
npm run build:win
```

> 注意：解压 electron-builder 的 winCodeSign 缓存需要创建符号链接权限，请在**管理员 PowerShell**中运行，或先开启 Windows「开发人员模式」。普通权限终端打包会在 `Cannot create symbolic link` 处失败。

</details>

## 文档

- [Umi Claw 使用文档](doc/Umi_Claw_使用文档.docx) · [OpenClaw 使用文档](doc/OpenClaw_使用文档.docx)
- [更新日志](CHANGELOG.md) · [运行手册](doc/RUNBOOK-4.0.md) · [开发进度](doc/PROGRESS-4.0.md)
- [插件 API](doc/PLUGIN-API.md) · [插件开发指南](doc/PLUGIN-DEV-GUIDE.md) · [5.0 扩展性规划](doc/PLAN-5.0-EXTENSIBILITY.md)
- [架构设计](doc/ARCHITECTURE.md) · [旧 README 归档（v5.2.1）](doc/README-5.2.1-archive.md)
- [4.0 架构契约](doc/archive/PLAN-4.0.md) · [AI 能力规划](PLAN-5.0-AI-CAPABILITY.md) · [大肥鱼使用指南](doc/大肥鱼-使用指南.md)
- [大肥鱼设备协议（ESP32-S3 硬件）](doc/DEVICE-PROTOCOL.md) · [硬件参考图](doc/hardware/hardware-layout.png) / [购买清单](doc/hardware/hardware-bom.png)
- [代码 / 验收 / 审查规范](AGENTS.md) · [历史归档索引](doc/archive/README.md)

## 贡献与反馈

- **功能 PR 请提交到 `release/5.0`**；`master` 已同步 `release/5.0` 快照（`v5.2.3`），`release/4.0` 已于 2026-12-05 冻结，不再接收功能改动。
- 提交前在对应分支跑类型检查、`npm run accept` 与 `npm run check:boundary`；改插件 / IPC / 数据层时同步补 `test/*.accept.mjs` 断言。
- Bug / 使用问题请附版本、分支、日志（`runtime-debug.log`）。

## 联系作者

嘿嘿，我是小北，开源不易请点点 stars，谢谢！
如使用安装遇到问题，或者遇到无法处理的 bug 请邮箱联系作者哟！
邮箱：guzhengkai97@163.com

## License

MIT
