# 🦞 Umi Claw

> 本地优先的 AI 工作台：管理 OpenClaw，内置营销 / 办公工作台，养一只有记忆的大肥鱼，并支持安全安装第三方插件。
>
> Electron + Vue3 + Vite · Windows / macOS / Linux · 数据默认留在本机 · 支持 U 盘便携

[![Latest](https://img.shields.io/badge/latest-v5.2.2-brightgreen)](https://github.com/bscwdg/umi-claw/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **最新版：`v5.2.2`（2026-12-05，`release/5.0`）** · [⬇️ 下载安装包](https://github.com/bscwdg/umi-claw/releases/latest) · [5.0 详细说明](https://github.com/bscwdg/umi-claw/blob/release/5.0/README.md) · [使用文档](doc/Umi_Claw_使用文档.docx)
>
> ⚠️ 本仓库默认分支 `master` 是 **1.0 稳定线**，不代表最新功能；5.x 源码与发布在 `release/5.0`。
>
> **4.x 线已于 2026-12-05 冻结归档**（`archive/freeze-4.0-2026-12-05`），不再接收功能改动；新装 / 升级请使用 `release/5.0`。

<p align="center">
  <img src="https://raw.githubusercontent.com/bscwdg/umi-claw/release/5.0/doc/images/readme/dashboard.png" width="49%" alt="控制台：OpenClaw 状态、模型与用量" />
  <img src="https://raw.githubusercontent.com/bscwdg/umi-claw/release/5.0/doc/images/readme/plugins.png" width="49%" alt="插件管理：官方插件与第三方插件" />
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/bscwdg/umi-claw/release/5.0/doc/images/readme/feiyu.png" width="72%" alt="大肥鱼：状态、关系与归档" />
</p>

> 截图来自 5.x 实际运行；更多界面截图见 [Umi Claw 使用文档](doc/Umi_Claw_使用文档.docx)。

## 它是什么

Umi Claw 在 OpenClaw 网关之上叠了四层能力，共用一个桌面壳：

| 方向 | 内容 |
| --- | --- |
| **OpenClaw 管理** | 一键启动 / 停止 / 重启、网关状态与启动阶段、模型与渠道、技能、终端、日志、Obsidian 知识库、数据目录、U 盘便携 |
| **AI 工作台** | 营销：商家大脑 / 商家资料库 / AI 顾问 / 内容中心 / 热点雷达 / 提示词管理；办公：新的一天 / 工作记录 / 日报周报 / 工作问答 / 工具箱 / 工作资料库 / 到点提醒 |
| **大肥鱼** | 会聊天、有关系、有记忆、每天写日记的 AI 角色；桌宠（当前暂下线）、表情包、语音条、主动消息、人格包与备份（默认关闭） |
| **插件生态** | 官方内置插件 + 受控第三方 `.umi-plugin`；Ed25519 签名、TOFU 信任、`utilityProcess` 独立进程、权限授权、更新 / 回滚 / 卸载、审计与 Kill Switch |

## 架构与目录

Umi Claw 是 Electron + Vue3 的本地优先桌面应用，底座是 OpenClaw 网关。运行时由五类角色组成：

![Umi Claw 架构（5.x）](https://raw.githubusercontent.com/bscwdg/umi-claw/release/5.0/doc/images/architecture-5x.jpg)

> 图注：模型 API Key 在 `openclaw.json`；插件 / 语音 Key 走 `safeStorage`；kernel / services 细责见 [架构设计](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/ARCHITECTURE.md)。

三条硬边界：

1. **renderer 不直接碰系统能力**：所有能力经 `preload` 暴露的 `window.api` → IPC → 宿主服务；宿主页面默认不持有网关 token、不直连数据库。**插件 UI 例外见 [架构设计](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/ARCHITECTURE.md) §5.4**。
2. **插件只经 `ctx` / `plugin-sdk` 访问宿主**：官方插件可以用宿主服务，但不得 import 宿主任意模块；第三方插件额外受 manifest 权限与独立进程约束。
3. **配置与密钥归宿主进程**：插件不能直接写 `openclaw.json`；第三方插件进程默认拿不到模型 / 渠道密钥。**插件 UI 例外见 [架构设计](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/ARCHITECTURE.md) §5.4**。

以 5.0 为主干（`master` 本身是 1.0 最小集）；完整分层、数据流与信任链见 [架构设计](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/ARCHITECTURE.md)，AI 技术架构见该文档第 3 节。

```text
umi-claw/
├── electron/main/        # 宿主：index.ts 组装 + kernel / services / database / ipc/host / claw / character / fish/voice
├── electron/preload/     # window.api 桥
├── plugins/              # 官方内置插件：work / marketing / hello / shared
├── plugin-sdk/           # 插件 SDK
├── src/                  # 渲染端：views / character / renderer / stores
├── resources/            # 随包数据与脚本
├── test/                 # accept + e2e + smoke
├── scripts/              # 构建 / 验收 / 门禁
├── tools/ services/lab/  # 评测 / RAG A/B / 审批 e2e
├── doc/ docs/            # 计划、运维、架构、归档 / 样式规范
└── package.json
```

### AI 调用链路

![Umi Claw AI 调用链路（5.x）](https://raw.githubusercontent.com/bscwdg/umi-claw/release/5.0/doc/images/ai-pipeline-5x.png)

## 版本选择

| 版本 | 分支 / 状态 | 定位 |
| --- | --- | --- |
| **5.0（最新 `v5.2.2`）** | `release/5.0` · 当前发布 | 受控第三方插件 + 大肥鱼 + 营销 / 办公工作台 |
| **4.x（`v4.1.0`）** | `release/4.0` · **2026-12-05 冻结归档** | 插件化宿主；4.2–4.4 未发布增强不再发布 |
| **3.0** | `release/3.0` · 2026-11-14 冻结 | AI 工作记忆 + 每日工作闭环；已并入 5.0 的 work 插件 |
| **2.0** | `release/2.0` · 2026-11-14 冻结 | AI 营销工作台；已并入 5.0 的 marketing 插件 |
| **1.0（`v1.0.0`）** | `master` / `release/1.0` | OpenClaw 管理基础版；`release/1.0` 已冻结，`master` 仍为 1.0 稳定线 |

> `master` 是默认分支，但当前仍是 1.0；5.x 源码与发布在 `release/5.0`。2.0 / 3.0 / 4.x 只做归档；`master` 仍为 1.0 稳定线，仅接收必要修复。

## 下载与安装

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows 10/11 x64 | `Umi-Claw-Setup-*.exe` | 首次运行如遇 SmartScreen 提示，请先核对下载来源与文件哈希 |
| macOS（Apple Silicon） | `*-arm64.dmg` / `*-arm64-mac.zip` | 目前**仅提供 arm64**；Intel Mac 需从源码构建 |
| Linux x64 | `*.AppImage` | 下载后 `chmod +x` 运行；当前只提供 AppImage |

第一次启动：

1. 安装（或解压）并启动 Umi Claw。
2. 按首启向导准备运行环境——应用会自动下载便携 Node.js 与 OpenClaw 运行时。
3. 在「模型配置」里填写模型服务商 API Key。
4. 在「控制台」启动 OpenClaw。
5. 进入「渠道接入」接入微信 / 企业微信 / QQ / 飞书。

**U 盘便携**：安装版数据默认在 `%APPDATA%\UmiClaw\data`；把程序目录复制到 U 盘，并在 exe 同级创建 `data` 文件夹，即进入便携模式。当前发布页暂无独立 portable zip，需要先安装或构建后复制。

> 当前发布流水线未配置统一代码签名；如系统提示「未知发布者」，请确认下载来源、核对 Release 资产与哈希后再运行。

## 5.0 技术亮点

- **Ed25519 签名**：`.umi-plugin` 包对文件集做 canonical 哈希并签名；篡改即验签失败。
- **TOFU 首次信任**：自签包首次安装展示密钥指纹并要求显式确认；同 keyId 换指纹或换 keyId 会被拒绝。
- **独立进程 + Node 权限**：第三方插件默认运行在 Electron `utilityProcess`，用 `NODE_OPTIONS` 文件权限 + 显式 env 白名单限制 `fs` / 子进程；这是独立进程与 Node API 层护栏，**不是沙箱，网络仍可直连**。
- **默认拒绝的权限**：插件服务调用经 broker 按 manifest 权限授权，设置页可逐项授权 / 撤销。
- **UI 挂载（全信任同页）**：`uiTrust=allowed` 的自签插件可在插件管理详情内挂载 `ui/`；与宿主同页运行，可访问 `window.api` / 宿主 DOM / 终端 / 网关 token，**不是沙箱隔离**；不可信第三方仍禁止。
- **可回滚的安装**：验签 → 安全解包 → 版本目录 → 数据快照；更新保留 previous，回滚同时恢复版本与数据。
- **可运维**：审计 JSONL、诊断、备份保留、吊销列表与 Kill Switch。

详细设计见 [扩展性规划](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/PLAN-5.0-EXTENSIBILITY.md)、[插件 API](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/PLUGIN-API.md) 与 [插件开发指南](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/PLUGIN-DEV-GUIDE.md)。

## 快速开始（开发者）

```bash
git clone https://github.com/bscwdg/umi-claw.git
cd umi-claw
git switch release/5.0     # 5.x 源码；master 是 1.0

npm install
npm run dev

# 类型检查（5.0）
npm run typecheck:node
npm run typecheck:web
npm run typecheck:vue

# 全量验收：138 个 run-all 单元（accept×132 + e2e×5 + smoke）
npm run accept

# 构建
npm run build:win     # Windows
npm run build:mac     # macOS
npm run build:linux   # Linux
```

> `master`（1.0）使用 `npm run typecheck`；4.x / 5.0 使用上面的双 typecheck。打包镜像、短 TEMP、便携 Node 等细节见 [5.0 README](https://github.com/bscwdg/umi-claw/blob/release/5.0/README.md) 与 [运行手册](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/RUNBOOK-4.0.md)。

## 数据与隐私

数据目录：开发环境为项目根 `data/`；安装版默认 `%APPDATA%\UmiClaw\data`；便携版为 exe 同级 `data/`。插件数据、角色数据、安装包与信任记录分目录存放；模型 API Key 在 `openclaw.json`，插件 / 语音密钥走 `safeStorage`。

**隐私原则**：本地优先，资料默认只存本机。但**本地存储不等于所有数据不出本机**——主动发起 AI 操作时，相关上下文会发送给所选模型服务商；云端 embedding 的分块与检索词也会发往服务商（可改用本地 embedding）。模型 API Key 按 OpenClaw 契约保存在 `openclaw.json`（不要分享该文件）；插件 / 语音密钥不写日志与导出包；本地埋点不上传；诊断包默认不含日志。

## 常见问题

- Windows 网关启动失败（ACL）：见 [5.0 README FAQ](https://github.com/bscwdg/umi-claw/blob/release/5.0/README.md#常见问题)。
- 第三方插件安装失败（签名 / TOFU / 不兼容 / Kill Switch）：见 [5.0 README FAQ](https://github.com/bscwdg/umi-claw/blob/release/5.0/README.md#常见问题)。
- 便携模式数据被占用：替换程序文件前关闭 Excel / WPS 等程序。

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
- [代码 / 验收 / 审查规范](https://github.com/bscwdg/umi-claw/blob/release/5.0/AGENTS.md) · [4.0 架构契约](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/archive/PLAN-4.0.md)
- [架构设计](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/ARCHITECTURE.md) · [旧 README 归档（2026-12-04）](doc/README-2026-12-04-archive.md)
- 5.0：[README](https://github.com/bscwdg/umi-claw/blob/release/5.0/README.md) · [更新日志](https://github.com/bscwdg/umi-claw/blob/release/5.0/CHANGELOG.md) · [插件 API](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/PLUGIN-API.md) · [大肥鱼使用指南](https://github.com/bscwdg/umi-claw/blob/release/5.0/doc/%E5%A4%A7%E8%82%A5%E9%B1%BC-%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md)
- 历史版本：[1.0](https://github.com/bscwdg/umi-claw/blob/release/1.0/README.md) · [2.0](https://github.com/bscwdg/umi-claw/blob/release/2.0/README.md) · [3.0](https://github.com/bscwdg/umi-claw/blob/release/3.0/README.md) · [4.0](https://github.com/bscwdg/umi-claw/blob/release/4.0/README.md)

## 贡献与反馈

- **功能 PR 请提交到 `release/5.0`**；`master` 是 1.0 稳定线（仅接收必要修复），`release/4.0` 已于 2026-12-05 冻结，不再接收功能改动。
- 提交前在对应分支跑类型检查、`npm run accept` 与 `npm run check:boundary`；改插件 / IPC / 数据层时同步补 `test/*.accept.mjs` 断言。
- Bug / 使用问题请附版本、分支、日志（`runtime-debug.log`）。

## 联系作者

嘿嘿，我是小北，开源不易请点点 stars，谢谢！
如使用安装遇到问题，或者遇到无法处理的 bug 请邮箱联系作者哟！
邮箱：guzhengkai97@163.com

## License

MIT
