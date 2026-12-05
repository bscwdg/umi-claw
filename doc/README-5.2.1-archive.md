# 归档：README（release/5.0，v5.2.1，2026-12-04）

> 本文件是 2026-12-05 首页产品化重构前的 `release/5.0` README 全文，保留当时的 IPC/API、目录结构、渠道接入、Obsidian、数据目录等技术细节，供需要旧版细节的人查阅。链接已按归档文件位置改写。
>
> 当前 README：[../README.md](../README.md)；原文快照：`README.md` @ `c9777f2`（v5.2.1）。

---
# 🦞 Umi Claw

> 5.0「受控第三方插件」：在 4.x 插件化宿主之上，开放经 Ed25519 签名、TOFU 信任与 utilityProcess 隔离的第三方 `.umi-plugin` 安装；官方内置插件（营销 / 工作版）与 4.x 行为不变；内养一只会聊天、有记忆、有生活的大肥鱼角色；同时保留 OpenClaw 便携管理能力 — 基于 Electron + Vue3 + Vite 开发
>
> 愿景：简单点，无需复杂安装即可让每个人享受 AI 带来的便利

> **本文件是 `release/5.0` 分支说明**；全版本选择与总览见 [master README](https://github.com/bscwdg/umi-claw/blob/master/README.md)。当前版本 **`v5.2.1`**（2026-12-04）；5.0 GA（`v5.0.0`）后已发布 `v5.1.0` / `v5.2.0` / `v5.2.1`。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../LICENSE)

## 项目特性

**4.0 插件化能力**

- 🖥️ **控制台** — 网关状态、启动阶段与预计耗时、Token、日志、常用入口一屏掌握
- 🧩 **能力中心 / 插件管理** — 技能管理（`/skills`）与插件管理（`/plugins`）；插件拥有独立路由、导航、IPC 与数据迁移
- 🏪 **官方内置插件 + 受控第三方** — 营销工作台（marketing）与工作版（work）随宿主构建；5.0 起可安装签名 `.umi-plugin`（自签需 TOFU 确认，隔离进程运行）
- 🐟 **deepseek大肥鱼** — 小孩子才做选择，养小龙虾和养大肥鱼我全都要，默认关闭；应用内与外部渠道聊天、关系成长、每日日记与记忆、主动消息、表情包、语音条、人格包与备份（见下文「大肥鱼角色」）
- 📦 **大肥鱼归档（5.0）** — 人格 / 知识 / 主动消息 / 记忆合成一个 `umi-character-pack/1` 目录或 zip，角色页顶部先预览、按类勾选再一键导入；当前内容可一键导出备份、随时恢复
- 🔌 **插件契约** — 插件能力统一经 `ctx` 注入；配置与密钥归宿主；插件失效不影响宿主启动
- 🗂 **宿主壳能力保留** — 窗口/导航/设置/OpenClaw 管理/渠道/终端/Obsidian/技能/更新全部保留

**营销工作台（marketing 插件）**

- 🏪 **商家资料库与资料分析** — 项目级资料导入后可逐篇分析（类型 / 摘要 / 可采纳建议），内容生成与顾问按预算检索引用；原「知识库」已统一改名「商家资料库」
- ✍️ **内容中心** — 选题 → 三版候选 → 审核驳回 → 修订闭环，生成任务落库可续跑；行业预设 / 分镜按行业自适应；配图走 Seedream（Key 可单独配或复用方舟 Key）；历史版本可逐行对比
- 🔥 **热点雷达（v1.34 / v1.35）** — 跨源同事件聚合 + AI 事件评分；进入自动只评「平台名次前 5」，其余点条目「分析」；采集间隔 1–6 小时 + 休眠时段（休眠后 1 分钟首采，手动刷新 / 分析不受限）；已评过且内容未更新不再重复分析
- 🛡️ **提示词管理** — 内置提示词注册表 + 覆盖版本；改动前风险二次确认，可回滚历史版本；编辑锁 PIN（只挡保存 / 回滚 / 还原，查看与 AI 优化不受限）；AI 优化只产草稿、可取消

**3.0 工作版**

- ☀️ **新的一天** — 今日待办聚合（手动 / daily·weekly 例事 / AI 提取）+ 一句话智能入口
- 🗂 **工作记录** — 手动、AI 候选、勾完成联动三来源；候选确认后才成为事实，支持 LIKE 检索
- 📊 **日报 / 周报** — 事实确定性聚合 → AI 表达 → 编辑确认；生成快照不可变、可溯源
- 💬 **工作问答** — 基于工作记忆作答，答不出说明缺什么，每条回答可展开「依据」
- 🧰 **AI 工具箱** — 会议纪要（含待办提取）、邮件起草，以及润色 / 翻译 / 摘要 / 邮件润色
- 📚 **工作资料库** — 本地文档解析入库，预算内全量注入工作记忆（供日报 / 周报 / 工作问答引用）
- ⏰ **到点提醒** — 待办到点本机通知必达；可选外发「草稿已就绪」短提示到渠道
- 🔍 **AI 的世界** — 查看 AI 看到的工作记忆组成，以及被裁剪的内容与原因

**OpenClaw 管理**

- 🚀 **零配置启动** — 首次运行自动下载所需运行时
- 🖥️ **原生桌面体验** — 自定义标题栏、系统托盘、原生弹窗
- ⚙️ **完整管理界面** — 图形化配置 OpenClaw、模型、技能
- 🧩 **内置中文技能** — 开箱即用的中文 AI 能力，支持远程同步更新
- 🤖 **多个模型服务商** — DeepSeek、Kimi、通义千问、OpenAI 等
- 🧙 **首启向导 + 用户协议** — 冷启动弹窗引导初始化，同意协议后方可使用
- 🔧 **Node 运行时管理** — 界面内查看 / 切换便携 Node.js 版本
- 📋 **实时日志监控** —— 带过滤、导出功能的日志查看器，日志文件：`data/logs/runtime-debug.log`
- 📩 **多渠道接入** — 内置微信，支持企业微信官方插件（扫码即接入）、飞书自建应用（长连接，界面一键装插件）
- 📚 **Obsidian 知识库** — 把笔记变成 AI 的长期知识：本地向量索引 + MCP 工具，回答时先查你的笔记、命中可回原文核对
- 💾 **便携模式** — 可放置在 U 盘，数据随身带走
- 📁 **数据目录可选（5.0）** — 环境初始化页可「更改…」数据目录（校验可写、存 `userData/data-location.json`、重启生效；不自动迁移/删除旧数据，旧目录保留）
- 🌐 **国内镜像加速** — npmmirror + GitHub 代理，无需翻墙
- ⚡ **启动可靠性** — 网关就绪态与启动阶段/ETA；webhook 迁移标记兜底（避免每次启动重跑旧迁移）；可选「退出应用时保留网关」，下次启动直接复用（跳过冷启动）；网关日志文件 tail
- 🎙 **语音** — 火山 TTS / 鱼语音音色与克隆；音色热更（改音色无需重启网关，Key/模式/通道变更仍需重启）

## 技术栈

| 技术 | 版本 | 用途 |
|------|------|------|
| Electron | 30 | 跨平台桌面框架 |
| Vue 3 | 3.4 | 前端框架 |
| Vite | 5 | 构建工具 |
| TypeScript | 5.4 | 类型安全 |
| Pinia | 2.1 | 状态管理 |
| Vue Router | 4.3 | 前端路由 |
| electron-vite | 2.1 | Electron+Vite 集成 |
| xterm.js | 6 | 内嵌终端 |
| Less | 4.6 | 样式预处理 |
| mammoth / exceljs / docx / pdfjs-dist | — | Word / Excel / PDF 文档解析与生成 |
| @vueuse/core | 10 | Vue 组合式工具库 |

## 4.0 插件化宿主（控制台 / 能力中心）

4.0 在合并后的单体上做插件化：宿主提供窗口、导航、设置、OpenClaw 管理、渠道、终端、Obsidian 等壳能力；
2.0 营销域、3.0 工作域装箱为官方内置插件，运行期可启停。

- **控制台（`/dashboard`）**：网关状态、启动阶段与 ETA、Token、日志、快速入口
- **能力中心（`/skills`）**：技能列表 / 安装 / 启停；**插件管理（`/plugins`）**：已安装插件列表、启用/禁用、懒加载；插件可注册独立路由/导航/IPC/插槽与数据迁移
- **官方内置插件**：marketing（营销工作台）、work（工作版）；插件源码随宿主构建，`resources/plugins/` 只放 manifest 与 migrations
- **宿主服务**：db / gateway / knowledge / context / voice 由宿主提供，插件通过 `ctx` 使用；配置与密钥不交给插件
- 规划与边界见 [PLAN-4.0.md](archive/PLAN-4.0.md)


## 5.0 受控第三方插件

5.0 在 4.x 插件化宿主之上开放**受控**第三方插件安装；4.x 仍不允许第三方安装。

- **包格式**：`.umi-plugin`（zip：`plugin.json` + `main.js` + `SIGNATURE`，可选 `migrations/`、`icon.png`、`README.md`）。
- **签名与信任**：Ed25519 签名；`SIGNATURE` 对文件集做 canonical 哈希；支持 official / partner / self 三档信任；自签包首次安装需展示指纹并显式确认（TOFU），同 keyId 换指纹或换 keyId 会拒绝。
- **安装/更新/回滚/卸载**：验签 → 安全解包 → `<dataDir>/plugin-packages/<id>/<version>` → 数据快照 → 安装态；更新保留 previous，回滚恢复版本与数据；卸载可选保留数据。
- **隔离运行**：第三方默认跑在 Electron `utilityProcess`，用 `NODE_OPTIONS` 文件权限 + 显式 env 白名单限制 `fs`/子进程；服务调用经 broker 按 manifest 权限授权，默认拒绝，设置页可授权/撤销。
- **配置**：manifest `configSchema` 在设置页渲染并保存到 `<dataDir>/plugin-data/<id>/config.json`；宿主按类型/枚举/大小/深度校验。
- **运维**：安装/更新/回滚/卸载审计 JSONL、诊断、备份保留 5 份、吊销列表与 kill switch。
- **已知限制**：含空格的数据目录/Windows 用户名下无法注入 NODE_OPTIONS，会显式拒绝启动；官方/伙伴根密钥由发布流水线注入，开源仓库默认只支持 self-TOFU；第三方 UI 隔离与在线市场属 Phase 3。
- 规划与边界见 [doc/PLAN-5.0-EXTENSIBILITY.md](PLAN-5.0-EXTENSIBILITY.md)，API 见 [doc/PLUGIN-API.md](PLUGIN-API.md)。

## 5.x 能力（2026-11 ~ 12，release/5.0）

- **当前发布**：`v5.2.1`（2026-12-04，CI 发布修正：Linux 只出 AppImage）；`v5.2.0`（AI 用量/会话观测/评测体系 + 大肥鱼 D1–D9）、`v5.1.0`（热点雷达/离线评测/审批等）均已发布。
- **本地向量模型**：知识库可选 bge-small-zh-v1.5 离线 embedding（Windows x64，约 54MB，装好后无需注册 / API Key；模型不随安装包）。
- **离线评测**：`tools/eval`（66 条 golden 覆盖四流 + 内容生成/营销顾问、Wilson 95% CI、P50/P95、成本、flaky；mock 门禁 + 真实模型非阻断 CI）。5.x 新增：**提示词快照**（`export-prompts.mjs`，sha256 漂移检测）、**live 档**（`--gateway` 打本机网关，端口以实际启动为准、固定 agent/温度 0）、**分层门槛 + 基线对比**（严重层不得高于基线、写 `diff.md`）、**环境快照**（`env.json`）。
- **RAG A/B**：`tools/rag-ab`（5 变体、bootstrap CI、语料顺序不变性；当前结论阴性，不默认开混合召回）。
- **可信执行（beta）**：`resources/openclaw-plugins/umi-approval` + 常驻 WS 审批路由 + 待审批页；真实 agent `write` 工具 allow/deny e2e 已跑通，默认关闭、只拦文件写/删；规则是模式摩擦层（变量拼接/编码可绕过），不是生产级隔离。
- **可观测**：6 事件本地埋点（可关/轮转/汇总）+ 运行指标页；诊断包默认不含日志、脱敏 zip。
- **工程证据**：`services/lab` FastAPI + Dockerfile 样例；`tools/approval-e2e` 真机审批 e2e。
- 验收：136 套（accept×131 + e2e×5 + smoke），`npm run accept` 可本地复跑。

## 大肥鱼角色（默认关闭）

> 📖 **用户使用指南**：[doc/大肥鱼-使用指南.md](大肥鱼-使用指南.md) —— 启用 / 首启三问 / 日常使用 / 配置依赖 / FAQ。
>
> 📚 **GitHub 资料库调研**：[doc/大肥鱼-GitHub资料库调研.md](大肥鱼-GitHub资料库调研.md) —— 看过哪些人格/表情包/语料/评测仓库、许可证、实际用了什么。

在 4.0 宿主内养一只「有形象、会聊天、记得住、有自己的生活、每天写日记」的大肥鱼：

- **形象**：透明置顶桌宠窗口（暂下线，M2 恢复；当前可导入自定义形象做预览）+ 六态原创 SVG + 气泡（气泡随桌宠窗口 M2 恢复）
- **聊天**：流式气泡、表情映射、会话代际清空；每轮注入【本鱼状态】（称呼/阶段/心情/今日活动）
- **关系**：三轴（熟悉/亲密/连续天数）、阶段只升不降、每日上限、`refId` 幂等、解锁提示
- **生活与主动（4.4 增强）**：生活卡确定性抽取 → `fish/LIFE.md`；30s tick 按静默期/免打扰/日上限发主动消息。支持固定/随机间隔（1–720 分钟；1–10/10–30/30–60 分钟、1–3/3–6 小时等区间）与每日上限最高 60；每轮 2–10 条候选（生活卡 + 20 话题 + 约 100 句台词），精确/3-gram 近似去重、话题冷却；规则选中候选后再交给 `feiyu` agent 结合最近聊天与人格生成实际文案，超时/非法/重复输出回退规则候选；未回复按关系轻试探（恋人「在忙吗？我想你了」），2 条未回换话题、≥3 条进入退避（停发；用户互动或满 6 小时无新发送后重置）。失败降级为角色页提示。
- **表情包（4.4）**：角色页导入本地 PNG/JPEG/GIF/WebP（≤10MB、最多 200 张、sha256 去重），按情绪/标签管理、启用/归档删除；QQ 发图走 `file_type=1` 上传 + `msg_type=7`（主动发图/手动测试）；应用内聊天回复按心情自动配 1 张（每轮最多一张、受冷却与开关约束），主动消息文字送达后约 20% 概率按情绪补一张。
- **备份（4.4）**：角色页导出/导入单个 zip（manifest + 设置/状态/关系/解锁/桌宠状态 + 人格文件 + workspace 日记 + 表情包）；不含密钥/token、截图、日志和桌宠自定义形象；导入前自动备份、失败回滚，恢复后重载内存态。
- **大肥鱼归档（5.0）**：角色页顶部「大肥鱼归档」把当前（含内置）人格 + 合并后主动消息语料 + Obsidian 知识 + 关系记忆/日记导出到任意文件夹；导入时先预览、按类勾选（人格/知识/主动消息/记忆），确认后自动整包备份到 `<dataDir>/backups`，备份失败即中止。格式见 [doc/大肥鱼-使用指南.md](大肥鱼-使用指南.md) §5.3.2；格式示例在 `resources/character/samples/`；配套技能 `umi-feiyu-pack` 可把微信/QQ 聊天记录、Word/PDF、角色卡/世界书 JSON 整理成同格式包。
- **记忆**：确认年龄后 23:00 自动写日记（workspace + Obsidian `大肥鱼/日记`），失败重试、密钥脱敏、frontmatter 白名单；tags 归一化确保 `大肥鱼/日记` 校验通过。
- **语音**：TTS 出 16k PCM → SILK → QQ 语音条（失败降级文字，`silk-wasm` 已内置）；外部 TTS 支持 OpenAI 兼容 `/v1/audio/speech`，也支持 Voicebox 原生 `17493`（`/profiles` + `/generate/stream`，自动取 `preset_engine`，固定 WAV）；入站 STT：宿主侧转写 API（`fish/voice/core/stt.ts` + `character:voice:transcribe`）与大肥鱼消费方已接；**QQ/渠道语音条入站调用方尚未接线**（收到语音不会自动转写）
- **多渠道聊天（4.3）**：角色页「聊天渠道」可勾选已配置的单账号外部渠道（QQ/飞书/企微/微信…），把该渠道内被策略放行的会话（含群聊）路由给大肥鱼（文本）；经官方 CLI 写 OpenClaw bindings，保存后需重启网关生效
- **界面统一（4.4）**：保存按钮按 `--accent` 主题色统一；子组件不再因为 scoped 样式拿不到父页面 `.btn.primary` 而显示灰按钮
- **安全隐私**：危机词直接转求助资源；AI 明示；未确认年龄不主动；导出不含密钥；删除分层且日记归档
- **数据**：设置/状态/关系等落 `<dataDir>/character/kv.json`（键名仍为 `fish:v2:*`；启动时从旧 `work.db app_meta` 一次性导入）；表情包与桌宠自定义形象另落 `<dataDir>/character/stickers*/`、`<dataDir>/character/pet-appearance/`；不新增知识库；素材按许可（第三方 NC 素材仅用户导入）

> 默认关闭（D8）：在「大肥鱼」页手动启用；停用后侧栏「🐟 大肥鱼」入口自动隐藏，仍可从「插件管理 → 宿主模块」重新启用。规划见 [PLAN-FISH-CHARACTER.md](../PLAN-FISH-CHARACTER.md)。

## 3.0 工作版

3.0 在 OpenClaw 管理能力之上，新增面向日常办公的「AI 工作记忆 + 每日工作闭环」。

- **工作记忆（Context Pack）**：把工作画像、事项、今日待办、近期已确认记录、工作资料库、历史对话按固定优先级组装成上下文；超预算时从后往前裁剪，被裁剪内容在「AI 的世界」留痕可见。
- **事实与表达分离**：工作记录只有在用户确认后才成为事实；日报由确定性规则聚合事实，再交给 AI 组织表达。日报错了改表达，事实错了改记录。
- **每日闭环**：早上在「新的一天」看待办 → 随手记工作记录 / 用工具箱处理纪要邮件 → 候选一键确认 → 傍晚生成日报、复制发出。
- **可追溯快照**：每次生成日报都把当时的输入与工作记忆作为不可变副本存下；删除记录后，历史报告仍完整，而新的记忆不再包含它。
- **隐私默认本地**：资料默认存本机；仅在主动发起 AI 操作时，相关上下文才会发送给所选模型服务商。首启需同意用户协议。

> work 侧「知识库」自 5.0 起统一改名「工作资料库」（4.x 仍为旧名；DB 表 `knowledge` 与路由 `/work/knowledge` 不变）；与宿主「知识库」（Obsidian）区分。

## 目录结构

```
umi-claw/
├── electron/
│   ├── main/                 # 宿主主进程（只做组装；目标 ≤ 2,000 行）
│   │   ├── index.ts          # 入口 / 窗口 / 托盘 / IPC 组装（2026-12-02 实测 1,943 行，≤2,000 目标已达成）
│   │   ├── kernel/           # 插件内核（manifest / registry / lifecycle / plugin）
│   │   ├── services/         # 宿主能力（pluginDb / pluginRuntime / gateway / approvalRoute / approvalNotifier …）
│   │   ├── database/         # schema / migration / db-worker 封装
│   │   ├── ipc/host/         # 宿主 IPC（含 approvals / diagnostics / claw 等）
│   │   ├── claw/             # clawManager 拆出的纯模块（reclaim/doctor/gatewayRuntime/skills/…）
│   │   ├── obsidian/         # Obsidian 知识库管理
│   │   ├── character/ fish/  # 大肥鱼宿主模块 + 语音
│   │   └── clawManager.ts / configManager.ts / downloadManager.ts / channelManager.ts …
│   └── preload/              # contextBridge API + window.api 类型
├── plugins/                  # 官方内置插件（work / marketing / hello / shared）
├── plugin-sdk/               # 插件 SDK（src/ 下 public / official-* / client / testing 入口）
├── src/
│   ├── views/                # 宿主页面（Dashboard / Config / Logs / Metrics / PluginManager / …）
│   ├── character/            # 大肥鱼页面与桌宠窗口
│   ├── renderer/             # Vue 入口 / 路由 / 插件 UI 装配（*.generated.ts）
│   └── stores/               # 状态（claw / config / approvals …）
├── resources/                # 打包为 extraResources（只放数据与脚本）
│   ├── plugins/              # 官方内置插件的 manifest + migrations
│   ├── openclaw-plugins/     # 随包 OpenClaw 原生插件（feiyu-guard / umi-approval）
│   ├── approval-route*.mjs   # 常驻审批投递路由（宿主用绿色 node 拉起）
│   └── database/ model-presets/ pdfjs/ obsidian/
├── tools/                    # 离线评测（eval）/ RAG A/B（rag-ab）/ 审批真机 e2e（approval-e2e）
├── services/lab/             # FastAPI + Docker 评测服务样例
├── test/                     # 136 套验收（accept×131 + e2e×5 + smoke；132 个 .accept.mjs 中 db-client 由 db-worker 子进程串跑；零 npm 依赖）
├── scripts/                  # 构建 / 验收 / 生成 / 边界门禁
├── doc/                      # 计划、施工日志、运维、调研、归档（doc/archive）
├── docs/                     # 现行样式规范（ui-style-guide.md）；2.0 历史报告已归档到 doc/archive/docs-2.0/
├── templates/                # 插件模板
├── build/                    # 安装器钩子
├── AGENTS.md / PLAN-3.0.md / PLAN-4.0.md / CHANGELOG.md
└── package.json
```

## 分支说明

| 分支 | 用途 |
|------|------|
| `master` | 稳定主分支（默认分支），只接收经过验证的发布内容，PR 的默认目标 |
| `release/1.0` | 1.0 版本开发分支，日常开发在此进行，包含最新特性（Obsidian 知识库、企微官方插件、便携模式等），功能稳定后合入 `master` |
| `release/2.0` | 2.0 版本分支：AI 助手能力与验收体系，3.0 的移植来源 |
| `release/3.0` | 3.0「工作版」：AI 工作记忆 + 每日工作闭环 |
| `release/4.0` | 4.0「插件化宿主」：控制台 + 能力中心，集成营销/工作插件 |
| `release/5.0` | 5.0「受控第三方插件」：签名/TOFU/隔离安装、更新/回滚、配置与审计，**当前发布分支（最新 tag `v5.2.1`）** |

> 5.0 发布分支为 `release/5.0`（GA `v5.0.0`，已发布至 `v5.2.1`）；4.x 维护线为 `release/4.0`；只想体验 3.0 工作版可切到 `release/3.0`（注意用对应 worktree 或先删除 worktree）。

## 文档

- [master 全版本总览](https://github.com/bscwdg/umi-claw/blob/master/README.md)
- [AGENTS.md（代码 / 验收 / 审查规范）](../AGENTS.md)
- [3.0 产品骨架与硬规则](archive/PLAN-3.0.md)
- [4.0 插件化架构规划](archive/PLAN-4.0.md)
- [5.0 第三方插件扩展规划](PLAN-5.0-EXTENSIBILITY.md)
- [插件 API v1.0](PLUGIN-API.md)
- [更新日志（含 5.x）](../CHANGELOG.md)
- [大肥鱼使用指南](大肥鱼-使用指南.md)
- [4.0 启动优化与排障](OPT-STARTUP-4.0.md)
- [开发进度（4.0 / 5.x）](PROGRESS-4.0.md)
- [运维手册（4.0 / 5.x）](RUNBOOK-4.0.md)
- [语音接入指南](voice/OPENCLAW-VOICE-GUIDE.md)
- [样式规范（现行门禁依据）](../docs/ui-style-guide.md)
- [历史归档索引](archive/README.md)

## 快速开始

### 环境要求

- Node.js 18+（构建 / 开发）；跑 `npm run accept` 需 Node.js 22.13+（`node:sqlite` 自 22.13 起不再需要 `--experimental-sqlite`）
- npm / pnpm / yarn

### 本地开发

```bash
# 克隆项目
git clone https://github.com/bscwdg/umi-claw.git
cd umi-claw

# 安装依赖
npm install

# 开发模式（热重载）
npm run dev

# 类型检查
npm run typecheck

# 一键跑全部验收（136 个 run-all 单元：accept×131 + e2e×5 + smoke；132 个 accept 文件中 db-client 嵌套在 db-worker 里；另有 node:test 21 条）
npm run accept
```

### 构建打包

```bash
# 构建当前平台
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux

# 构建所有平台（需要对应系统）
npm run build:all
```

### 国内镜像打包（Windows PowerShell）

打包时 Electron 及 electron-builder 二进制需从 GitHub 下载，国内网络容易超时失败。可先设置 npmmirror 镜像和本地缓存目录再构建：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
$env:ELECTRON_BUILDER_CACHE="D:\work2026\umi-claw\electron-builder-cache"  # 缓存目录可按需改成自己的路径
npm run build:win
```

> 注意：解压 electron-builder 的 winCodeSign 缓存需要创建符号链接权限，请在**管理员 PowerShell**中运行上述命令，或先开启 Windows「开发人员模式」（设置 → 系统 → 开发者选项）。普通权限终端打包会在 `Cannot create symbolic link` 处失败。

### 便携模式（U 盘使用）

正常安装版的数据放在 `%APPDATA%\UmiClaw`（与安装目录分离，更新/卸载不会动数据）。如果需要 U 盘携带：

1. 解压安装包或复制 `release\win-unpacked` 到 U 盘
2. 在 exe 同级手动创建 `data` 文件夹（可从已初始化的环境拷贝）
3. 启动后即进入便携模式：`data` 和 `context-data` 都跟随 exe，换机器数据完整

便携模式下的更新**不走安装器**：直接替换程序文件即可（保留 `data` 和 `context-data` 两个文件夹）。注意便携模式下数据文件更容易被其他程序（Excel、WPS 等）占用，替换前先关闭相关程序。

> 安装器升级旧版本时（`build/installer.nsh`），会自动把旧安装在安装目录里的 `data`/`context-data` 搬到 `%APPDATA%\UmiClaw`，老用户直接装新包即可，无需手动处理。

## IPC API 设计

主进程通过 `window.api` 暴露给渲染进程：

```typescript
// ── 窗口控制 ──
window.api.window.minimize()          // 最小化
window.api.window.maximize()          // 最大化 / 还原
window.api.window.close()             // 关闭（触发关闭确认流程）
window.api.window.onCloseRequest(cb)  // 主进程请求关闭时回调（弹出确认框）
window.api.window.resolveClose(action, remember) // 回传选择: 'tray' | 'exit'，remember 记住选择
window.api.window.cancelClose()       // 取消关闭

// ── OpenClaw 进程管理 ──
window.api.claw.start()               // 启动 OpenClaw
window.api.claw.stop()                // 停止
window.api.claw.restart()             // 重启
window.api.claw.status()              // 获取状态
window.api.claw.openWeb()             // 打开 Web 界面（跟随 config.port）
window.api.claw.getToken()            // 获取访问 token
window.api.claw.onLog(cb)             // 监听实时日志
window.api.claw.onStatusChange(cb)    // 监听状态变化

// ── 配置管理 ──
window.api.config.get()               // 读取配置
window.api.config.save(cfg)           // 保存配置
window.api.config.reset()             // 恢复默认配置
window.api.config.getDataDir()        // 获取数据目录路径
window.api.config.openDataDir()       // 打开数据目录
window.api.config.getDataDirInfo()    // 当前数据目录 + 已保存待重启的覆盖目录（5.0）
window.api.config.chooseDataDir()     // 选择新数据目录（校验并落 userData/data-location.json；取消返回 null，5.0）
window.api.config.restartApp()        // 立即重启应用使数据目录生效（5.0）
window.api.config.getPresetModels(name) // 获取某服务商的预设模型
window.api.config.refreshModelPresets() // 「拉取最新」：从 Gitee 上游更新预设，立即生效
window.api.config.getModelPresetsInfo() // 预设来源信息（overlay/内置快照、更新时间、数量）
window.api.config.testConnection(cfg) // 测试模型连通性

// 主要配置字段示例（config.save 时可传入）：
// {
//   activeProvider: string,    // 当前激活的服务商 id
//   providers: [...],          // 模型服务商配置
//   port: 3213,                // 服务端口（claw.openWeb 会跟随此端口）
//   autoStart: boolean,        // 应用启动时自动拉起 OpenClaw
//   launchOnBoot: boolean,     // 系统开机自动启动应用（后台驻留托盘）
//   minimizeToTray: boolean,   // 是否启用关闭时最小化到托盘
//   closeAction: string,       // 关闭行为: 'ask' | 'tray' | 'exit'
//   useChineseMirror: boolean, // 使用国内镜像（UI 预留字段）
//   logLevel: string,          // 日志级别（预留）
//   language: string,          // 语言（预留）
// }

// ── 环境管理 ──
window.api.env.check()                // 检测环境
window.api.env.init(opts)             // 初始化环境
window.api.env.update(opts)           // 更新 OpenClaw
window.api.env.checkLatest(opts)      // 检查最新版本
window.api.env.getInfo()              // 获取环境信息
window.api.env.getNodeVersions()      // 查看可用/当前便携 Node 版本
window.api.env.updateNode(opts)       // 切换 / 更新 Node 版本
window.api.env.onProgress(cb)         // 监听下载 / 安装进度

// ── 技能管理 ──
window.api.skills.list()              // 可用技能列表
window.api.skills.install(id)         // 安装技能
window.api.skills.uninstall(id)       // 卸载技能
window.api.skills.getInstalledSkills()          // 已安装技能
window.api.skills.toggleSkillStatus(id, enabled)// 启用 / 停用技能
window.api.skills.importSkillZip()    // 从 zip 导入技能
window.api.skills.syncFromRemote()    // 从远程检查技能更新
window.api.skills.getPendingUpdates() // 待更新技能列表
window.api.skills.applyUpdates(ids)   // 应用更新

// ── 日志 ──
window.api.log.getLogs()              // 获取日志列表
window.api.log.clearLogs()            // 清空日志文件
// 日志文件永久存储在 data/logs/runtime-debug.log
// 包含主进程日志 + OpenClaw 子进程 stdout/stderr

// ── 终端（PTY）──
// runtime 参数（可选）: 'openclaw'（默认）| 'npx'（便携 npx-cli，用于企微官方安装向导等 npm 包命令）
window.api.terminal.runCommand(args, runtime?)       // 执行一次性命令
window.api.terminal.startPty(args, cols, rows, runtime?) // 启动 PTY 会话
window.api.terminal.inputPty(sid, data)           // 向 PTY 写入输入
window.api.terminal.resizePty(sid, cols, rows)    // 调整 PTY 尺寸
window.api.terminal.stopPty(sid)                  // 停止 PTY 会话
window.api.terminal.onPtyChunk(cb)                // 监听 PTY 输出流
window.api.terminal.onPtyExit(cb)                 // 监听 PTY 退出
window.api.terminal.removeListeners()             // 移除 PTY 监听

// ── 渠道接入 ──
window.api.channels.isPluginInstalled(id)     // 查询渠道插件是否完整安装（如 'feishu'）
window.api.channels.installPlugin(pkg)         // 安装渠道插件（如 '@openclaw/feishu'），安装日志走 claw.onLog
window.api.channels.getPluginPresence()        // 一次取全部渠道插件安装态（微信/QQ/飞书/企微/Slack）
window.api.channels.ensurePlugin(key, force?)  // 确保插件就绪：缺失就装、卸载标记就启用；force=重装

// ── 知识库（Obsidian）──
window.api.obsidian.getConfig()            // 读取知识库配置
window.api.obsidian.saveConfig(cfg)        // 保存配置（触发 openclaw.json 的 MCP 注入）
window.api.obsidian.selectVault()          // 系统对话框选择 vault 目录
window.api.obsidian.getIndexStatus()       // 索引状态（笔记数/块数/维度/错误等）
window.api.obsidian.rebuildIndex()         // 重建索引（spawn indexer 子进程）
window.api.obsidian.cancelIndex()          // 取消进行中的索引
window.api.obsidian.testEmbedding(arg)     // 测试 embedding 连通，返回维度
window.api.obsidian.getEmbeddingPresets()  // embedding 模型预设列表
window.api.obsidian.testSearch(arg)        // 检索测试（与 MCP search_notes 同链路）
window.api.obsidian.onIndexProgress(cb)    // 监听索引进度，返回取消订阅函数

// ── 其他工具 ──
window.api.shell.openExternal(url)    // 用系统默认浏览器打开链接
window.api.app.getVersion()           // 应用版本号
window.api.dialog.showMessage(opts)   // 弹出系统原生消息框

// ── 3.0 工作版（work 域）──
// 硬规则：渲染端不持有 GATEWAY_TOKEN、不直连网关，一律 IPC → Manager → Gateway。
// 流式事件统一 work:stream:{chunk,done,error}，按 runId 归并：
window.api.work.stream.onChunk(cb)    // 流式增量 { runId, index, delta }
window.api.work.stream.onDone(cb)     // 完成 { runId, chunks, text, aborted }
window.api.work.stream.onError(cb)    // 出错 { runId, error }
window.api.work.stream.removeAll()    // 移除全部流式监听

window.api.work.gateway.status()            // 网关就绪状态
window.api.work.gateway.ensureReady()       // 确保网关可用（必要时拉起）
window.api.work.profile.get() / .update(input)                 // 工作画像
window.api.work.matters.list(params) / .create / .update / .delete
window.api.work.matters.suggestMatter(recordText)              // 从记录 AI 推荐归属事项
window.api.work.todos.list(params) / .create / .update / .delete
window.api.work.todos.complete(id) / .uncomplete(id)           // 完成 / 取消完成
window.api.work.todos.confirm(id) / .ignore(id)                // 确认 / 忽略 AI 候选
window.api.work.todos.confirmBatch(ids) / .ignoreBatch(ids)    // 批量处理候选
window.api.work.records.list(params) / .get(id) / .create / .update / .delete
window.api.work.records.confirm(id, patch?) / .ignore(id)      // 候选确认后才成事实
window.api.work.records.restore(id)                            // 恢复已删除记录
window.api.work.records.confirmBatch(ids) / .ignoreBatch(ids)
window.api.work.records.listFiltered(params)                   // LIKE 检索
window.api.work.records.proposeCandidate(input)                // AI 提取候选
window.api.work.context.snapshot({ scope, id? })               // 「AI 的世界」记忆快照
window.api.work.today.get(date?)                               // 新的一天聚合
window.api.work.router.route(input)                             // 一句话智能入口路由
window.api.work.reports.list(params) / .get(id)
window.api.work.reports.aggregate({ type, period? })           // 确定性事实聚合
window.api.work.reports.generate({ type, period? })             // AI 表达（流式）
window.api.work.reports.abortGenerate(runId)
window.api.work.reports.saveDraft(id, content)                 // 编辑保存
window.api.work.reports.confirm(id) / .regenerate(id)
window.api.work.reports.versions(id)                           // 不可变快照版本
window.api.work.qa.ask({ question, conversationKey? })         // 工作问答（流式）
window.api.work.qa.abortAsk(runId)
window.api.work.tools.list()                                   // 工具箱能力列表
window.api.work.tools.run({ toolId, text, conversationKey?, instruction? })
window.api.work.tools.abortRun(runId)
window.api.work.knowledge.list(params) / .get(id) / .create / .update / .delete
window.api.work.knowledge.search(query, limit?)                 // 工作资料库检索
window.api.work.knowledge.import(input)                        // 解析文档入库
window.api.work.knowledge.pickFile(expectedType?)              // 系统对话框选文件
window.api.work.wizard.status()                                // 首启向导状态
window.api.work.wizard.complete() / .decide(decision) / .readMapping()
window.api.work.notice.status() / .grant() / .revoke()         // 工作须知（只门禁工作区）
window.api.work.reminder.isEnabled('morning'|'report')         // 提醒开关
window.api.work.reminder.setEnabled(id, enabled)
window.api.work.reminder.getTimes() / .setTime(id, hour, minute)
window.api.work.reminder.getPushConfig() / .setPushConfig(patch) // 外发推送配置
window.api.work.reminder.availablePushChannels()               // 可用推送渠道
window.api.work.reminder.availablePushTargets(channel)         // 渠道下可选目标
window.api.work.reminder.testPush() / .getPushStatus() / .check()
```

### 第三方插件 / 宿主模块（5.0）

```typescript
// 插件管理
window.api.plugins.list() / .setEnabled(id, enabled) / .invoke(id, method, payload) / .onChanged(cb)
window.api.plugins.pickPackage() / .inspectPackage(file)
window.api.plugins.install(file, { allowSelfSigned?, tofuFingerprint? }) / .update(...)
window.api.plugins.rollback(id) / .uninstall(id, keepData) / .installed()
window.api.plugins.permissions() / .grantPermissions(id) / .revokePermissions(id)
window.api.plugins.devMode() / .isolatedStatuses() / .invokeIsolated(id, method, payload)
window.api.plugins.getConfig(id) / .setConfig(id, config) / .diagnostics() / .indexEntries()
window.api.pluginImports.status() / .retry(pluginId)   // 旧数据导入状态
window.api.consent.status() / .grant() / .revoke()     // 用户协议（宿主单源）

// 审批 / 可观测（5.x）
window.api.approvals.list() / .resolve(id, 'allow-once'|'deny') / .status() / .setGate(on)
window.api.approvals.onPending(cb) / .onOpen(cb)       // 侧栏角标 / 通知点击聚焦
window.api.telemetry.summary() / .setEnabled(on)       // 本地埋点（不上传）
window.api.diagnostics.exportBundle({ includeLogs? })  // 脱敏诊断包（默认不含日志）

// 大肥鱼 / 语音（宿主模块）
window.api.character.status() / .state() / .settings.* / .interact() / .reset()
window.api.character.bootstrap.* / .life.* / .memory.* / .voice.* / .persona.* / .knowledge.*
window.api.character.stickers.* / .content.* / .backup.* / .chatChannels.* / .safety.* / .pet.* / .chat.*
window.api.character.onEmotion(cb) / .onOpenPage(cb) / .onEvent(cb)
window.api.fish.voice.*    // TTS / 克隆 / 外部 TTS
```

> 接口契约与 manifest 字段见 [PLUGIN-API.md](PLUGIN-API.md)；渲染端不得持有网关 token 或直连数据库。

## 渠道接入

应用内置微信渠道，同时支持**企业微信官方插件**和**飞书自建应用**两种扩展渠道。

### 企业微信（官方插件，推荐）

企业微信接入使用官方脚手架 `@wecom/wecom-openclaw-cli`，**无需 CorpID/Secret**，扫码即可完成接入。

#### 接入步骤

1. 进入「渠道接入」页，找到**企业微信（官方插件）**卡片
2. 点击「💼 企微扫码接入」，自动跳转到终端并运行官方安装向导
3. 向导会自动完成：安装插件 → 企业微信扫码 → 一键创建机器人
4. 机器人创建成功后**重启 OpenClaw**，前往企业微信即可开始对话

> 企微 CLI 通过 npx 运行，会自动检测便携 Node.js 环境。国内用户默认走 npmmirror 镜像加速。
> 安装过程中如遇问题，可在终端手动执行 `npx -y @wecom/wecom-openclaw-cli doctor` 诊断。

### QQ 机器人（官方插件）

QQ 机器人接入使用腾讯官方插件 `@tencent-connect/openclaw-qqbot`，支持**手机 QQ 扫码绑定**，也可手动填写 AppID/AppSecret；默认 WebSocket 长连接，无需公网 IP。

#### 前置准备（QQ 开放平台）

1. 打开 [QQ 开放平台](https://q.qq.com/)，手机 QQ 扫码登录并创建机器人。
2. 在机器人页面获取 **AppID** 与 **AppSecret**（AppSecret 只显示一次；扫码绑定时会自动写入，无需手动复制）。
3. 开发期使用沙箱环境时，把测试 QQ 加为沙箱成员；正式使用需按平台要求发布/审核。
4. 群聊需把机器人拉进群，默认只有 @机器人 才会回复。

#### 在应用内接入

1. 进入「渠道接入」页，找到**QQ 机器人（官方插件）**卡片并展开
2. 点击「📱 QQ 扫码登录」：应用会先确认官方插件已安装（首次约 1-2 分钟，环境初始化/更新时也会自动安装），随后跳转终端执行 `channels login --channel qqbot`
3. 用手机 QQ 扫描终端里的二维码，完成机器人绑定
4. 回到应用**重启 OpenClaw**，在 QQ 里给机器人发消息即可

也可以不用扫码：直接在卡片里填写 AppID / AppSecret 后点「保存渠道配置」，应用会写入 `openclaw.json` 的 `channels.qqbot` 并启用 `openclaw-qqbot` 插件。

#### 群聊配置

- 卡片内的「群聊策略」支持：允许所有群 / 仅白名单群 / 禁用群聊；「需要 @机器人」默认开启
- 白名单群需在 `openclaw.json` 的 `channels.qqbot.groupAllowFrom` 中填写群 OpenID
- 运行期也可在 QQ 私聊里用 `/bot-group-always on|off` 切换账号级 @ 规则

> Windows 不支持插件的 `/bot-upgrade` 热升级；升级插件请重新执行「QQ 扫码登录」前的安装流程，或在应用终端执行 `plugins install @tencent-connect/openclaw-qqbot@latest`（外部 shell 用 `openclaw plugins install ...`）。
> 扫码失败时，可在应用终端执行 `plugins install @tencent-connect/openclaw-qqbot@latest` 后重试（外部 shell 用 `openclaw plugins install ...`）。

### 飞书（自建应用）

飞书为**插件驱动**渠道（与微信一致），除填写凭证外还需安装官方插件 `@openclaw/feishu`，界面已将这一步自动化。

#### 前置准备（飞书开放平台）

1. 在[飞书开放平台](https://open.feishu.cn/)创建**企业自建应用**。
2. 在「凭证与基础信息」复制 **App ID**（`cli_xxx`）与 **App Secret**。
3. 添加应用能力 → **机器人**，并至少开通 `im:message` 相关权限。
4. 事件订阅的连接方式选 **长连接（WebSocket）**，订阅 `im.message.receive_v1`。
   - 长连接无需公网回调，`Encrypt Key` / `Verification Token` 可留空。
5. **发布应用**并等待管理员审核通过。

#### 在应用内接入

1. 进入「渠道接入」页，展开**飞书自建应用**，填写 App ID / App Secret，
   并按需设置私聊策略、群聊策略、是否需要 @机器人。
   - 群聊策略选「仅白名单群」时，必须填「群白名单」（群 chat_id，逗号分隔），
     否则所有群都不会回复。
2. 点击保存。保存前会先确保插件就绪：缺失则自动安装并启用
   （首次约 1-2 分钟，进度显示在页面与「日志」页，前缀 `[channels]`）。
3. 插件缺失/损坏时，也可以在页面上方「渠道插件」面板里对任一渠道
   一键「安装 / 重装」（微信、QQ、飞书、企业微信、Slack 共用）。
4. 安装完成后**重启 OpenClaw**，飞书长连接会自动建立。

#### 首次私聊配对

私聊默认策略为 `pairing`：陌生人首次私聊会生成配对码，需要审批。
可点击飞书卡片的「前往终端配对审批」，或在终端页执行：

```bash
openclaw pairing list feishu              # 查看待审批的配对码
openclaw pairing approve feishu <配对码>  # 审批通过
```

> 群聊中默认需要 @机器人 才会响应，可在渠道卡片中关闭。

## 知识库（Obsidian）

知识库让 AI 能回答「你笔记里写过什么」：把 Obsidian 笔记按标题切块并向量化，存入本机 sqlite 向量库；OpenClaw 通过 MCP 工具检索命中的片段（需要时再读取整篇），相关时会先查你的笔记，命中结果带文件路径、标题层级与相似度，方便回到原文核对。

**为什么值得用**

- **回答有据**：命中片段带笔记路径、标题层级与相似度，结论能落到具体笔记上核对，而不是只能重新提问。
- **长期积累**：笔记新增/修改后自动增量索引，你的写作与整理会持续变成模型可检索的知识，不必每次把资料重新粘进对话。
- **索引留在本机**：向量库与索引都在本机；embedding 可选本地模型（仅 Windows x64，首次需下载约 54MB），装好后建索引与检索完全离线、无需注册/API Key；选云端 embedding 时分块与检索词会发往所选服务商。
- **复用既有资产**：直接选已有 Obsidian vault，不改目录、不搬家；同一套索引也是大肥鱼记忆/世界书的检索底座（宿主预检索只回 `大肥鱼/`；MCP 工具层仍可检索整个 vault，属已知限制）。
- **能查也能维护**：除检索外，模型还能读取整篇、列出笔记、创建/更新笔记、查反链/出链与标签统计。

### 配置与索引

- **向量库本地存储**：`data/config/.openclaw/obsidian/index.db`（node:sqlite，零原生依赖）
- **embedding 三种来源**：
  - 预设：复用模型配置里已填 key 的服务商（百炼/智谱/硅基流动/豆包/OpenAI/本地 Ollama）；
  - 自定义：直填 baseUrl/key，可接 Cohere 等；
  - **本地模型（需下载）**：无需注册/API Key，点「下载并安装」后从官方/国内镜像下载
    bge-small-zh-v1.5（512 维，模型+运行时约 54MB）到数据目录，离线推理；也支持从离线 zip 导入。
    **模型不随安装包**，随包只有两份清单（`resources/embedding-models/`）。
- **增量索引**：全量重建支持 mtime+hash 跳过未变文件；MCP server 常驻 watcher 监听 vault 变更，笔记新增/修改约 1.5–2s 内自动增量索引（**文件级删除/改名会自动清索引**；目录整体移动或实现在 Obsidian 外的手工移动建议「重建索引」；`.obsidian` / `.trash` 等隐藏目录不索引）

### 使用步骤

1. 二选一：
   - 在「模型配置」为某服务商填好 API Key（或在知识库页用自定义 embedding 直填凭据）；
   - 没有 API Key：在知识库页选「本地模型（需下载）」→「下载并安装」（或从离线包安装）。
2. 进入「知识库」页，选择 Obsidian Vault 目录
3. 选择 embedding 模型并点击「测试连通」（本地模型会真实加载一次做自检）
4. 点击「重建索引」（首次较慢，后续增量；本地模式固定 400 字符分块，避免 512 token 截断）
5. 打开「启用 Obsidian 集成」并保存配置
6. 重启 OpenClaw，模型即可调用知识库工具

> 本地模型可在知识库页「卸载」删除（会清空 `<dataDir>/models/embedding/`）；卸载前需先切到其他 embedding 来源。

### MCP 工具

启用后注入 `openclaw.json` 的 `mcp.servers.obsidian`，提供以下工具：

| 工具 | 说明 |
|------|------|
| `search_notes` | 语义检索笔记片段（支持自然语言 query、limit、tag 过滤） |
| `read_note` | 读取整篇笔记 |
| `list_notes` | 列出已索引笔记（可按文件夹 / 标签过滤） |
| `create_note` / `update_note` | 创建 / 更新笔记（写后自动增量索引） |
| `get_backlinks` / `get_outgoing_links` | 反向 / 正向 wikilink 查询 |
| `get_tags` | 全库标签统计 |

> 切换 embedding 模型后需重新「重建索引」，应用会检测到签名变化自动清掉旧向量库。
> 代码块内容不参与语义索引（避免污染切块），但 `read_note` 可读取全文。

## 便携模式

便携模式的完整说明（数据目录、U 盘使用、升级与数据搬迁）见上文 [便携模式（U 盘使用）](#便携模式u-盘使用)。

简而言之：将构建产物解压到任意目录（包括 U 盘），在 exe 同级创建 `data` 文件夹即进入便携模式，所有配置和运行时均存储在该目录中，删除即可完全卸载。

## 常见问题：Windows 下网关启动失败（OpenClaw ≥ 2026.10.9）

**现象**：点「启动」后提示启动失败；日志（`data/logs/runtime-debug.log` 或
`%TEMP%\openclaw\openclaw-日期.log`）出现：

- `Windows ACL permits untrusted SQLite staging access on ancestor: ... principal=S-1-5-11`
- `OpenClaw state ... is undergoing offline maintenance` / `openclaw.json` 读取失败

**原因**：OpenClaw 2026.10.9 起会对 SQLite 状态目录做安全预检：若数据目录（或其祖先）
允许 `Authenticated Users`（S-1-5-11）写入，就拒绝 state capture，网关因此无法启动。
Windows 上新建在普通目录（项目根、U 盘、便携目录）的 `data` 默认会继承宽松 ACL。

**修复**（PowerShell；`<数据目录>` 换成实际路径）：

```powershell
icacls "<数据目录>" /inheritance:r /grant "NT AUTHORITY\SYSTEM:(OI)(CI)F" /grant "$(whoami):(OI)(CI)F"
```

数据目录位置：dev 为项目根 `data`；安装版为 `%APPDATA%\UmiClaw\data`；便携版为 exe 同级 `data`。
执行后重启应用再启动网关。若日志仍提示更上级目录，对提示的那个目录做同样处理（只去掉
`Authenticated Users` 的写权限，不要删除当前用户 / SYSTEM 的权限）。

## 联系作者
嘿嘿，我是小北，开源不易请点点stars，谢谢！
如使用安装遇到问题，或者遇到无法处理的bug请邮箱联系作者哟！
邮箱：guzhengkai97@163.com

## License

MIT