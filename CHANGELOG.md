# 更新日志（CHANGELOG）

本日志记录面向使用者的版本变化。开发细节见 `doc/PROGRESS-4.0.md`。

格式参考 Keep a Changelog，版本号遵循语义化版本。

---

## [5.2.3]（2026-12-27）

> 多 Agent 接入与工作流观察、内容中心与配图增强、模型用量逐调用口径；启动 / 网关 / 渠道与界面可靠性修复。

### 新增

- **多 Agent 管理与协作工作台**：Agent 管理页新增名册、协作与直接对话（普通 Agent 走 OpenAI 流、ACP Agent 走 ACP runner；托管 Agent 的直接对话在主进程硬拒绝）。支持 DSH、Kimi、Claude Code、Codex、Qoder（国内版）、TRAE、Cline、CodeBuddy、WorkBuddy 等 ACP Agent 的检测与初始化，其中 Kimi / Qoder / TRAE / Cline / CodeBuddy 支持应用内一键安装；智谱 GLM 经 `glm-acp-agent` 社区桥接入（不支持 harness 初始化）。名册入列写入运行时 ACP 配置；ACP 工具权限请求接入全局审批弹窗（仅允许一次 / 拒绝）；WorkBuddy 使用独立 Agent 与自有账号登录隔离。
- **工作流观察页**：只读实时观察 OpenClaw 会话 / 子代理，按任务链展示「最近任务 / 全部任务 / 全部会话」；从 transcript / 归档恢复已清理的 ACP 子会话；标记结果未达成、重试尝试与交付物接力；展示任务来源 / 推送渠道、结果汇总终点、对话分隔线与运行态流向动效；支持节点状态筛选、悬浮详情、撑满与日志折叠、历史日志回补。
- **内容中心与配图**：口吻 / 场景、只出封面、一套图方案、参考图学风格、账号风格锁定、封面 A/B、质检评分与发布包；成稿排除商家电话 / 地址并做确定性脱敏。
- **模型与接入**：模型预设快照更新到 2026-12-23 并更新默认服务商；Agent 接入向导统一；Kimi / Qoder / TRAE / Cline / CodeBuddy 支持应用内一键安装。

### 修复

- **控制台「模型用量」口径与体验**：数据源从 `openclaw sessions list` 的会话累计改为本地 agent 库的逐调用 `usage`，`totalTokens = input + cacheRead + output`；压缩存储的转录行（`event_zstd`）与逐调用真实模型（`message.model`）都会计入；后台会话（心跳 / 定时任务）当天的消耗不再漏记，也不会再把会话历史累计整块算进某一天。
- **加载与缓存**：默认缓存 30 分钟，卡片可选 5 / 15 / 30 / 60 分钟；重新进入控制台直接显示缓存、切换「按模型/按插件」或模型不再发请求；「刷新」才强制重新取数。读取本地库取代冷启动约 13–23 秒的 CLI 查询，不再依赖网关就绪。
- **单日按时段展示**：当天（或自定义同一天）按小时分桶画 24 根柱，跨天范围仍按自然日堆叠；摘要行同时给出调用次数、缓存读占比、新输入与输出。
- **界面**：弹窗遮罩点击不再关闭（防误触，关闭只走右上角 ✕ / 明确按钮 / Esc）；Toast 按类型与文案长度自动延长（显式 duration 须为正数）；日志页历史 / 实时去重并改为盒子内部滚动；实时日志可向右折叠并支持普通布局、折叠按钮移到标题行最右；配置页与模型选择弹窗迁移全局样式 token；ACP 帮助改为标题旁问号浮层，运行时失败横幅可关闭。
- **启动 / 网关 / 渠道**：网关就绪按 `/ready` 核心状态判定；路由握手版本从已安装 OpenClaw 实时读取；首次初始化选择最新兼容 LTS Node，默认版本升 v26.15.1；便携 Node 低完整性时自动修复为 Medium，避免 DSH / ACP 写 profile 报 EPERM；适配 OpenClaw 2026.12.18 渠道插件受管目录与 junction 热修；插件安装互斥与多规则缺锚点诊断；模型默认元数据保留并拒绝旧 overlay / 旧远端回滚。
- **Agent 接入**：OpenClaw 聊天 ACP Claude 读取用户 Claude settings；DSH 探针超时加固、诊断脱敏保根因；Kimi / TRAE 安装在 `Get-FileHash` 缺失环境用 PS5.1 .NET 兜底；WorkBuddy 登录自取消与 ACP 凭据指纹修复；兼容省略 `agents.entries` 的单 Agent 配置。

### 工程

- 新增 `agent-connect` / `agent-connect-ipc` 验收套件，扩充 agents / ui 套件；多 Agent ACP 批次 0–2 与工作流 A/B/C 阶段完成两次独立收口检查，后续增量按 §12.1 做对抗审查（记录见 `doc/PROGRESS-4.0.md`）。
- 验收 146 套（accept×140 + e2e×5 + smoke），`node:test` 21 条另计；版本号 5.2.2 → 5.2.3；发布流水线构建 Windows / macOS / Linux 安装包。

---

## [5.2.2]（2026-12-05）

> 插件 UI 收口与样式规范 v2；以视觉 / 交互与插件运行边界修复为主。

### 新增

- **自签插件同页 UI 收口（A 方案，全信任同页）**：`uiTrust=allowed` 的自签插件可在「插件管理 → 详情」内挂载 `ui/`；与宿主同页运行，可访问 `window.api` / 宿主 DOM / 终端 / 网关 token，不是沙箱隔离；不可信第三方仍禁止。UI 版本按路径前缀隔离，相对 import 不再复用旧 ESM。

### 修复

- **插件运行边界**：修复安装 / 回滚 / 停用竞态——run 超时 watcher 未安装、回滚跨目录 staging 事务、先 stop 再 dispose；策略阻止 `invoke` / 吊销时停止运行中的隔离进程并刷新管理页。
- **插件管理视觉**：表头居中；操作列固定宽度、文字链接 + 分隔符；危险操作收进实色更多浮层；详情弹窗固定高度；设置字段中文 / 枚举中文化；回滚使用危险色。
- **样式规范 v2**：主题三级文字色改为意图系数派生 + 四表面 maximin 对比度兜底（7 / 6 / 4.5）；语义色明暗两套；新增 `--accent-text` 与自动黑 / 白前景色；页面容器满宽；Toast 改全局单例；自建弹窗 / 提示条 / 空态 / 表单 / 表格等统一到全局类；插件页硬编码色、scoped 重定义、裸圆角 / 字号清零。

### 工程

- 门禁：`style-tokens` 扩到八项；新增 `theme-contrast` 9 项与 `ui.accept` U46–U48。
- 版本号 5.2.1 → 5.2.2；验收 138 套（accept×132 + e2e×5 + smoke），`node:test` 21 条另计。
- **4.x 线冻结归档**（2026-12-05，`archive/freeze-4.0-2026-12-05`）：4.2–4.4 未发布增强不再发布，后续仅维护 5.x。

---

## [5.2.1]（2026-12-04）

> 仅 CI 发布配置修正；应用代码与 5.2.0 相同。

### 工程
- **CI 的 Linux 打包改为只出 AppImage**：electron-builder 的 `--linux` 默认 target 含 snap，tag 上 `--publish=onTag` 会尝试上传 Snap Store（runner 无 snapcraft）导致 ubuntu matrix job 必失败；改为 `--linux AppImage --publish=onTag` 后 run #86 的 ubuntu build 转绿。deb/rpm 默认本来就不产出，无用户可见损失。
- 版本号 5.2.0 → 5.2.1；tag `v5.2.1` 的 Linux 构建只出 AppImage，Windows/macOS 产物与 5.2.0 相同（仅版本号）。

### 验收
- run #86（`d8a26ab`）：verify success + windows/macos/ubuntu build 全 success；135 套（accept×130 + e2e×4 + smoke）通过。CI 无打包产物，packaged smoke 的 S6/S7 按 `UMI_ALLOW_PACKAGE_SKIP=1` 显式跳过（S1–S5 通过）；tag 上的 `--publish=onTag` 发布路径待 `v5.2.1` 首跑验证。

---

## [5.2.0]（2026-12-03）

> 自 5.1.0 起累计 99 个提交（不含本定版提交）：大肥鱼 D1–D9 收尾、插件安装/运营/契约补全、AI 用量与评测体系。大肥鱼仍默认关闭；除下方注明外，默认行为与 5.1.0 一致。

### 新增

**大肥鱼**
- 关系与状态：关系日上限、未回衰减、状态历史（升级后立即生效）。
- 聊天回复按心情自动配表情包：每次回复最多 1 张、同图 10 分钟冷却、默认开启可关；主动消息补图同受开关控制（升级后立即生效）。
- 形象包：六态 6 张 + 情绪图 ≤12 张，单图 ≤8MB。
- 成本可见：每日四类调用计数 + token 估算 + 超限提醒。
- 入站语音 STT：豆包 ASR 2.0 单向流式；宿主转写 API + 大肥鱼首个消费方，语音设置页可开关，失败按统一文案降级为文字。
- 合规与红队：随包素材无 NC、停用不产新索引；危机词/禁用句/PII/契约通道与错误码的精确断言。

**插件**
- 安装与数据：URL 侧载（仅 https + 重定向/SSRF 校验 + 64MB 流式上限；预览取消/安装后清理临时包）、URL 预览后确认安装、卸载导出数据（含 ctx.db）、升级前快照 manifest 逐文件校验、安装事务日志与启动崩溃恢复、安装态 broken 可视化（表示上次启动失败）。
- 安全与运营：第三方总开关（kill switch）与安全模式（环境变量/持久化文件/管理页开关，阻断安装/更新/启动/回滚并停掉运行中的隔离进程）、吊销归因与签名索引吊销、崩溃计数/退出归因（诊断用，无 UI 消费）、插件日志落盘（脱敏/轮转；启动时按 mtime 清理，默认 7 天）、事故演练（服务层，不含真机 UI）。
- 契约与兼容：apiVersion N/N-1 兼容矩阵与弃用告警、configSchema 顶层标量默认值播种与保存校验收口（升级删字段不再导致保存永久失败）、插件管理页展示官方插件 `contributes.settings/commands` 入口、第三方事件/流 RPC（start/poll/cancel）、http/dialog 服务桥、插件 SDK 统一入口 `@umi/plugin-sdk/*`。
- 签名索引：插件管理页可更新列表 + 验签安装（面向 official/partner 索引；自签包仍走文件/URL 安装）。
- 下载安全：https 下载 IP pin（消除 DNS rebinding）、多地址回退、真 TLS 下载 E2E。

**AI 用量与评测**
- work/marketing 业务调用回填真实 model/usage：流式请求带 `stream_options.include_usage`，旧网关 400 时自动降级一次且只记忆成功降级。
- 控制台「模型用量（按会话累计）」卡片：按模型/按插件、1/7/30 天与自定义区间（≤30 天）、按天堆叠图；主进程 5 分钟缓存 + 并发单飞 + 失败降级（有旧缓存回落 stale）；空 tokens 单列，不做 Images。
- 评测：提示词 sha256 快照与漂移检查、live 档直连本机网关（需网关可用，CI 只跑 mock）、分层门槛 + 基线对比 + `diff.md`、`env.json` 环境快照、golden 60→66 条。

**工程**
- 插件管理域 33 + 宿主 80 个 IPC 通道收口到 `electron/shared/*` 单一真源（宿主为子集，另 12 handle + 3 push 未纳入），`host-ipc` 增加漂移与注册集合门禁。
- `electron/main/index.ts` 拆到 1,918 行（目标 ≤2,000）。
- 本地 pre-commit 门禁：双 typecheck + boundary + style-tokens，纯文档提交自动跳过。

### 修复
- Obsidian 删除/改名自动清索引，索引过滤隐藏目录。
- 营销多步编排游标、待确认数据边界与损坏恢复。
- 插件库备份/恢复接通；修复 `remove` 永远删不掉行、`create` 返回形状漏出内部字段。
- 网关 junction 自愈覆盖上游改版产物；voice 热更设置写/清串行化（修启动 ENOENT）；大肥鱼 bootstrap 失败步骤可定位、已配置时跳过 CLI。
- 会话用量卡片冷启动超时：等网关 ready 后再查询，单次 CLI 超时 30s→60s，无缓存首调失败自动重试一次并预热缓存。
- 隔离插件启动失败后自动刷新列表；旧安装态缺 name/version 时兜底显示。
- 插件安装态 lastError 统一脱敏；更新中断按事务日志恢复。

### 验收
- 135 套（accept×130 + e2e×4 + smoke），2026-12-03 全量实测 135/135 通过（含真实打包态 smoke S1–S7；2 个内部用例按环境/样本显式跳过：knowledge K8、imagegen I9b）；新增 `test/prompt-snapshot.accept.mjs`（5 check），`test/eval.accept.mjs` 扩到 12 check，`test/session-usage.accept.mjs` 23 check。双 typecheck 0 错、`check:boundary` 0、`npm run build` 通过。

### 已知限制
- QQ/渠道语音条入站 STT 未接（仅宿主转写 API + 大肥鱼消费方）；STT 真机只验证了假 Key→401，真实网络分片/长音频未 e2e。
- 第三方 UI 隔离与在线市场属 Phase 3；`installing` 中间态暂不做。
- 自签插件真包干净机验收待首个自签插件出现时按 RUNBOOK 执行。
- 隔离插件在含空格数据目录/Windows 用户名下 fail-closed（`PLUGIN_PERMISSION_CONFIG_INVALID`）。
- 安装器文件名带空格、`latest.yml` 的 url 为连字符安全名；仓库未接自动更新客户端，发布通道启用前需核对。
- 签名索引面向 official/partner；本仓无官方/伙伴根公钥与索引资产，索引里的自签条目会因未授信被拒（自签走文件/URL 安装）。
- URL 侧载不读 HTTP(S)_PROXY；代理环境需系统级透明代理/VPN，或改用文件安装。
- 关闭安全模式/总开关不会自动重启被停掉的隔离插件。
- 第三方隔离是进程隔离而非安全沙箱：网络 allowlist 只做审计/提示、不强制拦截；fingerprint 吊销只拦安装/更新，不阻断已装插件启动或回滚；旧快照（无 manifest）回滚 fail-closed。

---

## [5.1.0]（2026-12-01）

> 5.0 GA 之后的能力补充与修复：评测/检索度量、本地观测、可信执行与工程证据、内容中心配图与提示词二期、热点雷达 v1.34–v1.36、用户协议/工作须知分工等。其余默认行为不变（审批闸门 beta，默认关闭）。

### 新增
- **热点雷达跨源聚合**：同一事件在不同平台（头条 / 百度 / B站等）聚成一条展示，标题后括号标注来源（如「（头条、百度）」）。评分前先等 OpenClaw 网关就绪，再用 AI 做同事件语义聚类（无映射/聚类失败时展示退回保守标题兜底，评分退回逐条）——聚类缓存命中时零额外调用，缓存未命中时每轮多一次轻量聚类请求；AI 评分按事件只评一次、分数回写同事件各平台行。数据库仍保留各平台原始行与采样。
- **离线评测**：`tools/eval` 60 条 golden（工作问答/日报/知识库/拒答）、Wilson 95% CI、P50/P95、成本、flaky、防复读/负例守卫；CI 中 mock 为门禁、真实模型非阻断。
- **RAG A/B**：`tools/rag-ab` 向量/BM25/RRF/重排 5 变体 + bootstrap CI + 语料顺序不变性；结论阴性（混合/重排不显著），不默认开启。
- **本地北极星**：6 事件字段白名单埋点（首启/会话/网关就绪/首答/模型配置/插件安装结果）、可关、轮转、汇总；运行指标页。
- **可信执行（beta）**：`umi-approval` 随包插件 + 常驻 WS 审批投递路由 + 「待审批」卡片（allow-once/deny）+ 系统通知/侧栏角标/点击聚焦；聚焦在运行日志页时不重复弹通知（只更角标）、通知点击在渲染端启动早期/重载时 ready 后重放；真实 agent `write` 工具 allow/deny e2e。默认关闭；只拦文件写/删；规则是模式摩擦层（变量拼接/编码可绕过），不能防本机恶意进程。审批审计「删除全部数据」时清理（轻量删除/卸载保留数据时保留）。
- **诊断/权限/Windows**：一键脱敏诊断包（默认不含日志）；安装前权限能力清单（申请 vs 已授权、sha256 绑定）；Windows 卸载事务与空格路径 fail-closed。
- **工程证据**：`services/lab` FastAPI + Dockerfile 样例；`tools/approval-e2e` 真机审批 e2e。

### 验收
- 97 套（accept×92 + e2e×4 + smoke）+ `node:test` 21（最后一次全量为 2026-12-01 增量 8 收口时跑）；增量 9 相关套件 `hotscore` 22/22、`hot` 18/18 已重跑；双 typecheck 0；`npm run build` 通过。

### 已知限制
- 审批闸门是 beta：opt-in e2e 需网关+模型 key，只拦文件写/删，公开固定 token + loopback 不防本机恶意进程。
- RAG fixture 为自造 25 文档/20 query；不对外说“RAG 提升 X%”。
- `services/lab` 只跑 mock、无认证/限流，Docker 镜像未在本机 build。

## [5.0.0]（GA，2026-11-14）

> 5.0 GA：受控第三方插件（`.umi-plugin`）安装/更新/回滚/卸载；官方内置插件与 4.x 行为不变。
> 第三方默认运行在 `utilityProcess` 隔离进程，NODE_OPTIONS 权限 + 显式 env 白名单；4.x 不开放安装入口。

### 新增
- **C1 签名包**：Ed25519 keygen/pack/verify/keyring/TOFU；canonical 签名原文 + golden vector；`umi-plugin` CLI（keygen/pack/verify）。
- **C2 安装/回滚**：验签→安全解包→`plugin-packages/<id>/<version>`→数据快照→install-state；更新保留 previous、回滚恢复版本与数据；卸载保留/删除数据；真机安装→启动→更新→回滚 e2e。
- **C3 兼容**：`apiVersion`/`engines.host` 安装期拒绝；4.x/5.x 矩阵。
- **C4 静态索引/吊销**：签名索引验签框架与 `plugin:index`；吊销 keyId 拒绝安装。**官方/伙伴根密钥由发布流水线注入 `resources/plugin-keys/`（本开源仓库不含私钥/根密钥），未注入时 official/partner 包按未知 key 拒绝；GA 默认支持 self-TOFU**。
- **C6 设置页**：安装包选择、自签指纹展示/TOFU 确认、已安装列表、回滚/卸载、configSchema 渲染与保存；配置写 `plugin-data/<id>/config.json`。
- **C8 运维**：安装/更新/回滚/卸载审计 JSONL、诊断（安装/备份/审计计数）、备份保留 5 份。
- **隔离默认**：5.x 默认开启（`UMI_PLUGIN_ISOLATION=0` 可显式关）；4.x 默认关。

### 修复（GA 后）
- 管理页选择安装包点「取消」不再误报 `IPC plugin:pick-package 失败`；`plugin:pick-package` 统一回 `{ok,data}` 信封（裸 null/路径会被 preload 当失败）。
- 选包后先验签再确认：自签包首次安装展示指纹并要求显式勾选 TOFU，已信任更新免重复确认；同 keyId 换指纹在 inspect 阶段即拒绝；安装校验阶段失败不再残留 TOFU 指纹。

### 验收
- 59 套 / 942 项（941 通过 + 1 显式跳过）+ `node:test` 21 条；双 typecheck 0；build 绿。
- C5 真机：安装→启动→更新→回滚（utilityProcess 全链路）。

### 已知限制
- Windows 下插件子进程 cwd 锁安装目录，真机卸载 e2e 由 installer 单测覆盖。
- **已知限制**：第三方 child 需要只读宿主 `appPath`/`resourcesPath`（Electron bootstrap 必需），权限模型不承诺屏蔽宿主代码读取；`NODE_OPTIONS` 无法表达含空格的权限路径；默认安装目录 `Program Files` 已通过 child cwd 规避，但**含有空格的数据目录/Windows 用户名**下第三方隔离插件会以 `PLUGIN_PERMISSION_CONFIG_INVALID` 拒绝启动（显式失败，不降级放行）。
- C4 索引目前为本地静态文件导入，无在线市场。
- `plugin-trust.json` 丢失/损坏时按「首次安装」重新要求显式确认（fail-safe，不会静默放行）；管理页暂无「忘记该自签密钥」入口，需手工删该文件。
- 第三方 UI 隔离/市场属 Phase 3。

## [5.0.0-beta.2]（内部基线）— 2026-11-14

> C3/C4/C6/C8 收尾：兼容门、静态签名索引、管理页安装入口、审计/诊断/备份保留。

### 变更
- C3：安装期校验 `apiVersion` / `engines.host`，不兼容拒绝且不落状态。
- C4：`pluginIndex` 静态签名索引（canonical + Ed25519 验签），篡改/未知 key/非法 entry fail-closed。
- C6：管理页「第三方插件」区块：选择安装包、确认自签、安装、已安装列表、回滚/卸载；`pickPackage` 经 runtime IPC。
- C8：`plugin-audit.log`、`collectPluginDiagnostics`、备份默认保留 5 份。
- 测试：C2 7/7、C4 3/3；全量 58 套 / 931 项（beta.2 当轮留档）。

## [5.0.0-beta.1]（内部基线）— 2026-11-14

> C2：`.umi-plugin` 安装/更新/回滚/卸载 + IPC/运行时接线。**仍不开放第三方安装入口**。

### 变更
- `pluginInstaller`：验签→安全解包→`plugin-packages/<id>/<version>`→数据快照→install-state；更新保留 previous，回滚恢复版本与数据，卸载保留/删除数据。
- child 入口 staging 到 `<dataDir>/plugin-runtime/<hostVersion>/`，避开 `Program Files` 空格路径。
- `pluginRuntime`：`installFromPackage / rollbackInstalled / uninstallInstalled / installedPlugins`；安装后自动启动隔离插件。
- IPC：`plugin:install/update/rollback/uninstall/installed` + preload；C2/R4 全链路测试。
- 验收：57 套 / 当轮 accept 留档+ node:test 21。

## [5.0.0-alpha.2]（内部基线）— 2026-11-14

> C1：`.umi-plugin` 打包/签名/验签核心 + CLI + keyring/TOFU。**仍不开放第三方安装**。

### 变更
- `pluginPackage`：Ed25519 keygen / pack / verify / keyring / TOFU；zip-slip、重复条目、缺签名、哈希不符、指纹变化全部 fail-closed。
- `pluginPackageFormat`：canonical 签名原文、files 排序/路径校验、文件集精确一致、sha256/fingerprint；F1–F5 golden vector。
- `scripts/umi-plugin.mjs`：keygen / pack / verify CLI，复用宿主同一套 canonical（不另写签名原文）。
- 测试：plugin-package 6/6；全量 56 套 / 当轮 accept 留档。

## [5.0.0-alpha.1]（内部基线）— 2026-11-14

> Phase 2 地基：P0 契约冻结 + P1 生产隔离接线 + P2 安全边界（部分）。**不开放第三方安装**，仅内部 alpha 基线。

### 变更
- P0：冻结 `.umi-plugin` 包布局、Ed25519 签名/SIGNATURE 规范、三档信任（official/partner/self-TOFU）、keyring/吊销/安装态路径、权限只收窄、4.x 边界。
- P1：`pluginRuntime` 真正管理隔离插件（start/stop/invoke/statuses）；启动失败回收、停止日志；真机 e2e 走 manager；新增 runtime 级测试。
- P2：授权升级求交（新增权限不继承，空交集撤销）；撤销授权停隔离进程；junction/symlink 检测；`PLUGIN_PERMISSION_CONFIG_INVALID` / `PLUGIN_TIMEOUT`；`supervisor.invoke` 保留错误码；服务能力面禁 `db.backup/forPlugin/dispose`；隔离状态 IPC。
- 验收：54 套 / 当轮 accept 留档+ node:test 21。

## [4.4.0-dev]（未发布，4.3 之后）— 2026-11-14

> 主题：**大肥鱼内容质量、表情包、跨机迁移与 QQ 群聊**；同时补齐本地 TTS 与界面一致性。真机验收仍由用户执行。
> 插件化 Phase 1（utilityProcess 隔离 + 权限模型原型）并入本开发批次，**feature flag 默认关闭、4.x 不开放第三方安装**；生产 installer/签名包属 Phase 2。
> 4.5 批次的「QQ 群聊单 agent 重构」（见下方「重构与清理」）并入本未发布批次，不单独起版本号。

### 插件化 Phase 1（开发预览，flag off）
- 新增 `UMI_PLUGIN_ISOLATION` 开关（默认 off）；关闭时行为与 4.3.0 一致。
- utilityProcess 子进程协议（init/activate/invoke/service/心跳/退出）与 supervisor 状态机（崩溃退避、5min 熔断、disabled 安全态）。
- manifest 权限（fs/network/services）、默认拒绝 broker、授权持久化/撤销、审计日志、`NODE_OPTIONS` 权限注入、服务桥（ctx.services JSON RPC）。
- 真机负向验证：fs 越界、spawn、worker、dlopen 被拦；宿主 env/数据目录/密钥不泄漏。
- 开发者模式闸门 `UMI_DEV_PLUGINS` / `UMI_DEV_BUILD`（打包版拒绝；仅闸门，不扫描/不加载）。
- 验收：52 套 / 896 项（895 通过 + 1 显式跳过）+ node:test 21；Phase 1 出口口径见 `doc/PLAN-5.0-EXTENSIBILITY.md` §4.1。

### 新增
- **主动消息内容引擎**：每轮 2–10 条候选（生活三卡 + 20 个话题 + 约 100 句台词 + 关系试探），
  精确 hash + 3-gram 近似（>0.72）去重、话题/句式冷却；不再固定复读生活卡第一句。
- **未回复状态机**：未回 0 正常分享；未回 1 按 `relationship.mode` 轻试探（恋人「在忙吗？我想你了」/
  「人呢，怎么不理我」），同 family 48h、同日 1 次；未回 2 换话题；≥3 backoff；用户互动即重置。
- **主动消息频率**：固定/随机间隔（1–720 分钟；1–10、10–30、30–60 分钟，1–3、3–6 小时等区间），
  每日上限最高 60；跨天沿用间隔/去重/未回状态，改设置立即重算今日闸值。
- **表情包**：角色页导入 PNG/JPEG/GIF/WebP（≤10MB、最多 200 张、sha256 去重），情绪/标签/启用/
  归档删除；QQ 发图 `file_type=1` + `msg_type=7`，主动消息文字送达后约 20% 按情绪补图。
- **单文件备份**：角色页导出/导入 zip（设置/状态/关系/解锁/桌宠状态 + 人格 + workspace 日记 + 表情包），
  不含密钥/token/截图/日志/桌宠自定义形象；zip-slip 防护、导入前自动备份、失败回滚、恢复后重载内存态。
- **外部 TTS**：`/models` 404/405 时按“可达待试听”处理（weak 橙色提示，不判失败）；
  新增 Voicebox 原生 `17493` 支持（`/profiles` + `/generate/stream`，自动取 `preset_engine`、固定 WAV）。
- **界面统一**：保存按钮按主题色统一，修复大肥鱼设置页子组件保存按钮显示灰色的问题。
- **QQ 群聊**：私聊与群聊统一由 `feiyu` 一个 agent 处理（删除 4.4 初版的独立 `feiyu-group` agent：
  同一 qqbot 渠道被两个 agent 抢会让渠道页误判「占用」，保存别的渠道还会断开私聊）。群聊行为改为
  可扩展的 **GroupPolicy v1**：回复开关、是否必须 @、群语音开关与每群每天上限、亲密词过滤（替换/拦截）、
  群聊记忆隔离、群历史条数、额外群提示词；默认群语音关、每群每天 2 条、亲密词
  `宝宝/宝贝/亲爱的/老公/老婆/主人`。策略由宿主编译进 `channels.qqbot.groups["*"]` 与随包
  OpenClaw 插件 `feiyu-guard`（`plugins.load.paths` 加载）；插件用官方 hook 只对 QQ 群硬执行
  （`message_sending` 词过滤/回复取消、`reply_payload_sending` 渠道语音、`before_tool_call`
  群语音上传与记忆写入），私聊/未知会话一律放行。群聊称呼仍只用群昵称/「你」，不写私聊日记与长期记忆。
  开启群回复会保留既有 `groupPolicy=allowlist`（不会静默放开所有群，只有原本非白名单才写 `open`）。
  群策略配置由宿主直接读改写 `openclaw.json`（不进 config patch CLI 队列，网关运行时也不会卡配置锁），
  保存后重启网关生效。
- **主动消息质量与渠道**：主动消息改发已绑定渠道、QQ 主动文本直发；话题库从 20 张扩到 40 张并按时段过滤，
  发送前参考最近聊天选话题；生活卡不再硬拼动作旁白；每 6 小时重置后真正开启新一轮，不再复读语料碎片。
- **本地 TTS 表单**：实例可保存、可测试（必填校验、草稿探活、协议补全），按本机适配器在线状态预填默认值；
  原「外部 TTS」统一更名为「本地 TTS」。
- **撤销用户协议入口**：工作设置页「用户协议」卡与宿主「关于」页均在已同意时提供「撤销同意」，
  二次确认后走宿主 `consent:revoke` 单源通道；宿主入口不依赖 work 插件（停用后仍可撤销/查看）。
  撤销后 OpenClaw 无法启动、本地数据不删除，随时可重新同意恢复。

### 修复
- 记忆日记 tags 归一化，修复 `frontmatter.tags 缺少 大肥鱼/日记` 导致写不进 Obsidian；已有 11-07/11-08 日记回填。
- 主动消息跨天 `sentTimes` 合并重复导致未回计数翻倍、提前 backoff。
- 备份 zip bomb：拒绝 `declared=0` 且带压缩数据的条目，并校验实际解包大小。
- 备份导入后 manager 旧内存态覆盖恢复数据；导入后 `reloadFromStore()` 重载 settings/state。
- 表情包自动配图情绪映射中英文不一致导致永远匹配不到；统一为 happy/shy/angry/sad/surprised/miss/sleepy。
- OpenClaw 启动卡在 preparing：插件隔离副本先摘 junction 再改名/删除，整段清理带超时，慢盘/安全软件环境不再挂死。
- QQ 扫码登录前先确保渠道插件已安装并启用，失败不再空跑登录流程。
- 网关 `npm install` 的缓存落到便携 `.npmrc`，不再写用户级 npm 缓存（规避 EPERM）。
- 聊天渠道保存不再把 Vue 代理对象传给 IPC（DataCloneError）。
- 群聊配置同步改在网关 bootstrap 之后串行执行，避免并发 config patch 撞锁（bootstrap 在途时保存
  设置会挂起同步、完成后再补）；话题 hook 按陈述/问句补标点；解冻被冻结的主动消息调度。

### 测试
- `accept:character` 103/103；`accept:sticker` 12/12；`accept:external-tts` 10/10；`accept:ui` 27/27；
  `accept:terminal-sessions` 6/6；新增 `accept:host-ipc` 31/31（env/claw/terminal/config 宿主通道行为级，
  即 P45）、`accept:group-policy` 11/11、`accept:group-config` 14/14、`accept:guard-plugin` 36/36；
  `typecheck:node/web` 0 错；`build` 成功；`check:boundary` 全 0。
- 2026-11-11 最终轮全量复测：**40 套（accept×38 + e2e + smoke）773 条断言 / 0 失败**
  （Recorder 口径：40 个套件 result 求和，不含汇总文件 `accept-result.json` 与 `openclaw-config-writer`
  的 21 条 node:test），packaged smoke 7/7；群聊 patch 另用 `openclaw config patch --dry-run` 在真实
  配置上验过（schema ok、22 个操作；bindings 取自 openclaw.json 全量，保留 ACP/comment）。
- 本轮首测暴露的 `claw-maintenance` 失败项 `plugin-captures-cleanup` **不是环境问题，而是测试断言
  写错了**：原断言 `!existsSync(rename 后的新目标路径)`，但目标目录随整棵树 rename 后必然存在于新位置、
  junction 可用时结构性必红；已改为断言原目标 `built.target` 不存在。修复后首次真正执行「悬空 junction
  的 `.stale-` 副本清理」路径（生产侧未出现卡死），`accept:maintenance` 现 30/30。
  （4.4 基线记录的 677/678 是另一条 `ghost-node-cleanup` 的 WMI/CIM 环境问题，本轮实测该检查 PASS、
  未再复现，两者不要混谈。）

### 重构与清理
- 终端/PTY 会话注册表从主进程入口抽到 `electron/main/terminalSessions.ts`（纯 Node 工厂），
  `index.ts` 从 1,813 行降回 1,753 行，重新满足 J1（≤1,800）判据。
- 删除死代码 `character/stt.ts`（生产零引用）与 `ipc/index.ts` 兼容 barrel（生产依赖 4.2 已归零），
  相关验收断言改指真实模块。
- `clawManager.ts` 2,543 → **1,484 行**：抽出 `electron/main/claw/` 13 个模块（deps/status/probe/
  timeout/spawnEnv/gatewayRuntime/schema/migrations/skills/doctor/reclaim/rollback/types），
  行为零变化，契约与源码断言全保留。
- 群聊单 agent 化：删 `electron/main/character/groupAgent.ts`，新增 `groupPolicy.ts`
  （GroupSettings v1 + 迁移/夹紧 + 群提示词）、`services/characterGroupConfig.ts`（策略 →
  `channels.qqbot.groups["*"]` + `plugins.load.paths`/`plugins.entries["feiyu-guard"]` 的唯一编译/落盘点）
  与随包 `resources/openclaw-plugins/feiyu-guard`（OpenClaw hook 插件：`message_sending` /
  `reply_payload_sending` / `before_tool_call`，只对 QQ 群生效、fail-open）。旧 `feiyu-group` 的
  agent 条目/绑定在启动同步时清理；旧 `workspace-feiyu-group`/`agents/feiyu-group` 与 guard 计数
  状态只在「删除全部数据」时清理。
  存在角色管理的 `groups["*"]` 后，`configManager` 不再用 app.json 旧表单覆盖群聊策略（双真源防护）。

### 已知残差（登记 4.5，不阻塞发版）
- J2 剩余 5 个单文件 >1,500 行未拆（`clawManager.ts` 已拆 2,543 → 1,484，退出名单）：
  `downloadManager.ts` 2,084 / `configManager.ts` 2,127 / marketing `store.ts` 2,001 /
  `VoicePage.vue` 2,418 / `src/character/CharacterPage.vue` 1,970（11-04 `bf84d1f` 起越线）。
- P45 已补 `accept:host-ipc` 31 条（env/claw/terminal/config 行为级）；残留盲区 2 项
  （边界门禁不扫 `electron/main/claw/**`、`getStatus` 的 getConfig 合并判定）登记 4.5。
- consent 历史撤销判定已降级为「已知边界」：v4.1.0 前无撤销 UI、`work:wizard:revokeConsent`
  旧通道无调用方，且 `services/consent.ts` 无 granted 时按 `no-source` 处理，不会产生「撤销被复活」
  错误（详见 `doc/PROGRESS-4.0.md` 4.5 第 3 条）；启动迁移/委托分支仍只有静态断言
  （渲染端撤销流程已由 U26/U27 行为级覆盖）。
- 4.4 功能边界（MCP 无 tag 检索软约束、桌宠接线推迟、批量删除非事务等）
  详见 `doc/PROGRESS-4.0.md` 的 4.4「已知边界」与 4.5 欠账清单。
- 群聊硬拦截由 `feiyu-guard` hook 覆盖（词/回复/语音/记忆写入），仍有边界：记忆隔离只拦
  `write`/`edit`/`apply_patch`（`exec`、cron、memory 专用工具拦不到）；语音识别依赖 ReplyPayload 的
  `audioAsVoice`/`attachments` 元数据（类型丢失时 fail-open 放行）；词过滤是字面 includes；
  真实 QQ 群全链路仍需用户配好凭据后手工验收。

---

## [4.3.0]（未发布，4.2.0 之后）— 2026-11-13

> 主题：**大肥鱼功能补齐**（设置页 / 人格包 / 知识导入）+ **插件化 Phase 0**（API v1 / SDK / 官方插件迁移）。真机手工验收由用户执行。

### 新增
- **角色详细设置页**：主动消息、语音、记忆、关系等已接线参数可直接编辑；未接线项显式 disabled；
  保存带 dirty 保护（不会被状态刷新覆盖未保存修改）。
- **人格包导出/导入**：SOUL/IDENTITY/AGENTS/USER 可备份/迁移；导入前自动备份（保留 3 份），
  校验上限 512KB/文件、2MB/包；AGENTS.md 自动维护「记忆与日记」段与安全边界硬段（AI 明示/危机转介
  不可被导入移除），连续同步不再增长。
- **桌宠形象可导入**：角色页「桌宠形象」支持导入自己的 PNG / JPEG / WebP / GIF（动图会动，≤8MB，
  只做魔数校验、拒绝 SVG），导入后角色页立即预览；桌宠窗口接线恢复后自动使用；可一键恢复默认。
- **记忆与关系管理**：角色页可查看/修正最近 30 天日记、约定/大事记；日记可编辑（只改本地记忆），
  单条删除走归档（不物理删除），不再只能「全部删除」。
- **知识体检 / 检索作用域**：角色页显示 vault/MCP/索引/`大肥鱼/` 笔记数，明确「她现在能不能检索到」；host 预检索只取 `大肥鱼/`，MCP 检索/读取排除 `大肥鱼/归档/`（删除记忆不可回忆），tag 过滤改嵌套前缀匹配（`tag=大肥鱼` 命中 `大肥鱼/*`）；AGENTS 指令限定只查该目录（工具级无 tag 检索仍为软约束，登记 4.4）。
- **本地结构化记忆召回**：问「之前/昨天/约定」时，宿主直接读最近 5 天日记 + 约定/大事记注入上下文，
  不依赖 Obsidian 索引也能记得住；MCP 语义检索仍叠加。
- **知识导入**：把 .md/.txt 写进既有 Obsidian vault 的 `大肥鱼/世界书|角色卡|关系/约定/`（不新增知识库），
  带 frontmatter、同名不覆盖（加序号）、路径穿越/保留名防护、20 个/512KB/2MB 限流；
  导入后可一键重建索引。
- **多渠道聊天**：角色页新增「聊天渠道」，可勾选已配置的单账号外部渠道（QQ / 飞书 / 企微 / 微信…），
  把该渠道内被渠道策略放行的会话（含群聊）路由给大肥鱼（文本）；写 OpenClaw bindings 走官方 CLI
  `agents bind/unbind`，只增删应用创建的 channel 级绑定（用户手工配的 account/peer 绑定保留），
  保存失败回滚，保存后回读校验；多账号/被其它 agent 默认账号或 peer 规则占用的渠道显示为不可选；
  停用只断开应用内勾选的渠道，删除全部才清 feiyu 全部绑定。保存后需重启 OpenClaw 网关生效。
  语音条仍是单向外发，入站语音 STT 未接线。

### 修复
- 设置页不会再用「能点但无效」的假开关（未接线字段全部 disabled 并说明）。
- 旧人格被模板覆盖 / 伪造边界标记绕过 AI 明示 / AGENTS 每次同步增长 4 字节等隐患已修。
- **批量删除不再硬删本机日记**：角色页「删除日记与关系」把 workspace `memory/` 归档到
  `memory-archive/<ts>/memory/`（无 Obsidian vault 时也能找回）；Obsidian 日记/关系笔记仍归档到
  `大肥鱼/归档/`；归档失败保留原目录，不回退硬删。
- **删除全部不再静默成功**：workspace 文件（SOUL/IDENTITY/AGENTS/USER/人格备份等）删除失败时
  收集失败并回传 warning，UI 会显示「清理未完全成功」而不是「全部已删除」。

### 插件化（PLAN-5.0 Phase 0）
- **插件 API v1-RC**：`doc/PLUGIN-API.md` 公开面收窄；`plugin-sdk/` 提供 public / official-* / client* / testing 分层，官方插件全部改从 SDK 引入（host 直连 import 62→0，UI `@/` 直连 23→4，4 处 ConfirmDialog `.vue` 例外）。
- **契约收敛**：migrations DDL 白名单、`ctx.db.request` 表级白名单、会话键 resolver 拆反向依赖、`apiVersion`/`engines.host` 注册期兼容检查、状态文件 schema v1、插件 IPC 统一信封示例。
- **契约测试 / 模板**：新增 `test/plugin-contract.accept.mjs` 与 `templates/plugin/`；`check-plugin-api` ratchet 锁死 host/UI 耦合只准降。
- **边界**：4.x 仍只支持官方内置插件；**不开放第三方安装**，第三方签名/权限/隔离在 5.0 Phase 1+ 继续。

### 测试
- 全量 **54 套 / 当轮结果（历史留档） / 0 失败**；plugin 71/71；plugin-contract 3/3；plugin-api 3/3；ui 28/28；character 110/110；启动级 E2E 1/1。

---

## [4.2.0]（待发布，4.1.0 之后）— 2026-11-03

> `package.json` / `package-lock.json` version = **4.2.0**；tag 尚未创建。
> 安装包/`win-unpacked` 仍是 **4.1.0** 产物（版本号 bump 之前打的包），正式发布前需按 4.2.0 重打；NSIS 真机安装仍待人工。
>
> 主题：**架构收尾（对使用者零行为变化，除一项体验改善）**。
> 完成 4.1 遗留的残留越界、反向依赖与便携环境诊断三块。

### 体验
- **便携运行环境异常可见**（B2）：便携 Node 被系统限制写入（低完整性 / 目录只读，
  历史实测会让数据库报 `readonly database`、用户只看到「数据存不上」）时，
  现在会在应用顶部显示横幅说明原因，并提供「重装运行环境」按钮（复用既有环境更新流程）。
  此前只有 `data/logs/runtime-probe.log` 一条日志，打包版用户看不到。

### 重构（无行为变化）
- **插件类型依赖清零**（B4）：插件对宿主的 14 处仅类型引用（`gatewayClient` ×13、
  `database/database` ×1）改为引用 `services/gateway/types`、`services/dbTypes`
  的窄接口。边界门禁新增 `pluginHostTypeOnly` 分级计数（当前 0）。
- **拆除宿主对插件域的反向依赖**（B3）：退出流程原先直接调用插件内部
  `abortAllAdvisorStreams` / `abortAllScanStreams` / `abortAllContentGenerations` /
  `abortHotCollectors`（实体在 marketing 插件里）。现在插件在 activate 时自注册
  「中止我的后台任务」，宿主统一 `abortRegistry.abortAll()`。
  `ipc/index.ts` 已标注 `@test-only`（生产依赖归零）。
  （复核补修：两插件 `plugin.json` 的 `inject` 补 `abort`——此前未声明，自注册被静默跳过、
  退出兜底为空；`plugin.accept` 新增 P58 锁「ctx.services 使用 ⊆ inject」。）
- **宿主任意行数指标退役**（B1）：实测宿主 114 文件里仅 3 个零外部引用
  （其中 `index.ts` 是入口），逐字节相同文件 0 对，真可删仅 143 行。
  「总行数」已无法反映模块化程度，改用结构性判据：`index.ts` ≤1,800（4.2 时 **1,800**；4.4 收官后 **1,753**）、
  非 index 单文件 ≤1,500（5 个文件待治理，不阻塞发布）、插件边界 0/0/0。

### 验收
- 双 typecheck 0 错；build 通过；插件边界 `pluginHostBoundary=0` /
  `pluginHostTypeOnly=0` / `managerElectron=0`
- 全量 33 套 **619 PASS / 0 FAIL**（2026-11-03 复核补修后复测；`packaged.smoke` 7/7，
  但验证的是 4.1.0 产物）

### 补充说明（版本口径）
- `v4.1.0` tag（`54e7484`）内含 `f120ef7`「用户协议闸门改宿主单源」
  （提交信息标 `4.1.1`，但 4.1.0 发布说明未单列条目；行为见下）：
  work 插件停用/撤销同意不再导致协议闸门静默失效，`assertConsent()` 与渲染端统一读宿主
  `work.db` 的 `app_meta`，`consent:status/grant/revoke` 为宿主通道，work 插件经
  `ctx.services.consent` 完全委托；`consent.accept` C1–C10 覆盖墓碑、迁移、停用态与撤销。
  （复核补修：work `plugin.json` 的 `inject` 补 `consent`——此前未声明导致
  `ctx.services.consent` 为 undefined、回落插件自库，宿主单源与撤销语义不生效；
  另启动时补跑一次插件库→宿主库迁移，覆盖「work 已启用直接升级启动」的用户，
  避免被重复要求同意 / autoStart 被拦。）

### 已知残差（登记 4.3，不阻塞 4.2 发布）
- J2 单文件 >1,500 行：`clawManager.ts` 2,321 / `downloadManager.ts` 2,043 /
  `configManager.ts` 2,024 / `plugins/marketing/ui/store.ts` 2,001 / `VoicePage.vue` 1,842
  （`index.ts` 1,800 由 J1 约束）；
- `electron/main/ipc/index.ts`（78 行，`@test-only` barrel）待清测试依赖后删除；
- `electron/main/character/stt.ts`（65 行，仅单测引用）待删或写明保留理由；
- **P45**：4.1 结转的 env/claw/terminal/config 宿主通道行为级测试仍未补（4.2 时点；**2026-11-10 已补** `test/host-ipc.accept.mjs` 31 条，见 4.4 测试段）；
- **consent 历史撤销判定**：3.0 升级且 4.0 期间点过撤销的用户，宿主库仍是历史 `granted`、
  无墓碑可判，无法自动区分；需产品定复核策略；
- **撤销入口**：`api.consent.revoke` 已在 preload 暴露，但设置页/宿主 UI 尚无调用入口；
- **consent 接线行为测试**：C10 目前是静态核对；启动迁移、委托分支、渲染端仍缺行为级用例。

### 发布状态
- tag `v4.2.0` 未创建（本地仅 `v1.0.0` / `v4.1.0`）；4.2.0 安装器/`win-unpacked`
  需重新打包；NSIS 与 Windows 真机安装 7 步（RUNBOOK §6）待人工。
- 重打时注意安装器文件名：`release/latest.yml` 的 url 是连字符名
  （`Umi-Claw-Setup-4.1.0.exe`），磁盘实际是 `Umi Claw Setup 4.1.0.exe`（`package.json`
  的 build 未设 `artifactName`）——不对齐会让 4.2.0 自动更新指向不存在的文件。

---

## [4.1.0]（已发布，4.0.2 之后）— 2026-11-03

> `package.json` version = **4.1.0**；tag `v4.1.0` 已打（发布证据见 PROGRESS「4.1 版本级收尾」）。
> 补充：本 tag 内含 `f120ef7`「用户协议闸门改宿主单源」（提交信息标 `4.1.1`，
> 当时发布说明未单列；细节见 4.2.0「补充说明（版本口径）」）。

> 主题：**架构收口（无用户可见行为变化）**。完成 4.0 遗留的组装层与插件边界两块欠账。

### 重构
- **插件边界清零**：域 IPC 全部搬进 `plugins/<id>/main/ipc/`（work 1 个文件 + marketing 8 个文件：6 个搬迁 + gateway 拆分 + ipcTypes，另 services 新增 hostUi），`check:boundary` 从 9 条越界收紧到 **0（硬约束）**；插件不再 import electron，
  宿主 electron 能力经 `services/hostUi`、流透传经 `services/gateway/stream` 注入。
- **宿主装配瘦身**：`electron/main/index.ts` 2,551 → **1,777 行**（≤1,800 目标达成；4.0.2 P2 加 10 行）；61 个 host IPC（4.0.2 P2 起 +2 条 import 通道 = 63）
  拆到 `electron/main/ipc/host/*`，插件装配抽到 `services/pluginRuntime`，宿主服务适配器抽到
  `services/pluginServiceAdapters`。
- 副作用：宿主 `electron/main` 27,463 → **26,373 行**（4.0.2 P2 后；离 V4 ≤26,000 差 373，后续删减）。

### 已知残差（登记 4.2）
- `electron/main/ipc/index.ts` 仍 re-export 插件 registrar（host→plugin 兼容依赖，无环）
  → 4.2 B3 已拆除生产依赖并标 `@test-only`，测试依赖清理登记 4.3；
- 14 处 type-only 宿主类型引用（门禁口径「非 type 越界 0」）→ 4.2 B4 已清零（`pluginHostTypeOnly=0`）；
- 拆分后 env/claw/terminal/config 等宿主通道的行为级测试仍待补（P45）→ 4.2 未做，登记 4.3
  （2026-11-10 已补：`accept:host-ipc` 31 条）。

---

## [4.0.2]（未发布，4.0.1 之后）— 2026-11-03

> 主题：**数据归属收口 + 测试稳定性**。

### 修复
- **work 知识库原件收进插件目录**：新导入写 `<dataDir>/plugins/work/knowledge/<id>/`（与 marketing 的
  `projects/<id>/` 同口径），不再写全局 `<dataDir>/knowledge/`；`source_path` 仍存相对 dataDir。
  **旧文件不自动迁移**：旧条目照常可读（原件只作溯源），旧 `<dataDir>/knowledge` 可手工清理；
  只有新导入进插件目录。
- 测试稳定性：report/content 收尾处 5 处固定 sleep 改 `waitFor`（异步落库/断连/注册表清空不再赌时间）。
- **旧库导入失败对用户可见 + 一键重试**：导入结果写 `<dataDir>/plugins/<id>/import-status.json`；宿主壳
  顶部横幅展示失败原因并提供「重试导入」（`plugin:import:status` / `plugin:import:retry`），重试走插件
  注册的执行器（强制绕过 `.imported` 标记，幂等 upsert）；插件停用即摘除执行器。

### 测试
- 全量验收 32 套 / **607 条断言**；knowledge.work 10/10、knowledge.marketing 23/23

### 已知未做（并入 4.2，4.0.2 不阻塞）
- P5 便携 Node 探针的 GUI 诊断横幅/引导重装入口（当前写日志文件）

---

## [4.0.1]（未发布，待 v4.0.0 tag 之后）— 2026-11-03

> 主题：**停用即止损 + 数据安全加固 + 启动可诊断**。全部为用户可感知或数据安全相关的补丁。

### 修复
- **work 插件停用/退出时中止全部在途 SSE**（问答 / 工具箱 / 日报 / OpenClaw 总结）：之前只停提醒循环，
  通道摘掉后模型仍在产出、继续烧 token；停用中止不计入当天自动总结尝试配额
- **单实例锁**：第二个实例直接退出并把启动请求转给已有窗口；避免两个实例同写 `character/kv.json`
  与插件 KV（跨进程无保护）；锁在 `app.setPath('userData', …)` 之后请求（按实际 userData 生效，
  便携版与安装版互不误伤）；`whenReady` 加守卫，quit 后不会再建窗口/拉 DB worker
- **停用中止不消耗自动总结配额**：停用中止的总结不计入「当天 3 次」；并复位 abort 标志，
  防微任务窗口残留把下一次真实失败误判成「停用中止」
- **pluginKv 并发写不丢键**：同 dataDir 的多个插件实例共享缓存 + 串行写队列（之前后写者会整份抹掉
  先写者的键）；写盘成功后才更新缓存
- **便携 Node 写入探针**：启动时用便携 Node 自检能否写 dataDir（低完整性/只读环境会表现为
  「数据存不上」）；失败区分 EPERM 与超时，告警写入 `<dataDir>/logs/runtime-probe.log`

### 测试
- `ctx.kv` / `ctx.secrets` 首次有真实 ctx 注入断言（命名空间隔离 / round-trip / safeStorage 不可用拒绝）
- 新增 T7/P13/S16/P56/P57/C80/N8：停用中止、单实例锁、探针、pluginKv 并发
- 修复跨午夜假失败（`openclaw-summary` S12 假时钟）与 e2e 固定 sleep 时序 flake（waitFor）
- 全量验收 32 套 / **607 条断言**

### 已知未做（顺延 4.0.2；其中 knowledge 隔离与 P2 已在 4.0.2 完成，P5 GUI 延伸并入 4.2）
- 旧库导入失败的用户可见状态与「重试导入」入口（当前只有日志）
- work 知识库原件路径隔离（仍在全局 `<dataDir>/knowledge`）
- 便携 Node 探针的 GUI 诊断横幅/引导重装入口（当前写日志文件）

---

## [4.0.0]（release/4.0，开发中：阶段 A 已收尾，待 C0.3 真机安装后打 tag）— 2026-11-02

> 主题：**插件化宿主** + 启动可靠性/性能优化。一套代码通过官方内置插件组合出营销（2.0）/ 工作（3.0）能力。

### 插件化
- 控制台（`/dashboard`）与能力中心（`/skills`）导航；插件运行期启停、懒加载、独立路由/IPC/数据迁移
- 2.0 营销域、3.0 工作域装箱为官方内置插件；宿主保留 OpenClaw 管理/渠道/终端/Obsidian/技能/更新等壳能力
- 宿主服务下沉（db / knowledge / context / voice），插件通过 `ctx` 使用，配置与密钥归宿主（gateway 客户端仍在宿主侧，按 WP6/4.1 再下沉）
- work / marketing 域代码搬到 `plugins/<id>/domain/`；重复的文档解析器合并为 `services/knowledge`，
  上下文取舍循环收敛为 `services/context` 内核（两域共用，域侧只提供回调）
- 插件契约补 `secrets` / `kv`（4.0 只有接口：当前无插件消费、无 accept 断言，消费与断言归 4.1）；角色数据迁到 `<dataDir>/character/kv.json`
  （旧 `fish:v2:*` 一次性导入，标记文件防重复；首次导入以旧库为准，可覆盖早期版本的默认值）
- 边界门禁 `scripts/check-boundaries.mjs`（零依赖 ratchet：pluginHostBoundary=11 / managerElectron=0），
  已接入全量验收首套与 CI，覆盖静态 import / export-from / 动态 import / require / 路径穿越

### 启动可靠性与性能
- **就绪态与阶段可视化**：`running`（进程）与 `ready`（/health 200）分离；点击启动即「启动中」；
  Dashboard 展示 preparing/spawning/loading/ready 与预计剩余时间；`statusChange` 推送 `bootPhase/estimateStartupMs`
- **webhook 迁移标记兜底**：无 `legacyWebhook` 时自动补 `meta.migrations.webhookListeners=true`，
  避免每次启动重跑旧迁移（实测可省约 185s 级）；备份 + 原子写回退 + BOM/CRLF 保留，走官方写入串行队列
- **退出应用时保留网关（可选，默认关）**：网关 detached + 日志文件；退出应用不停网关，
  下次启动校验端口 owner / openclaw 版本 / 健康后直接复用（跳过数分钟冷启动）
- **启动 ETA**：记录最近 5 次启动耗时，样本 ≤2 用最近一次、≥3 取最近 3 次中位数
- **网关日志文件 tail**：增量读取、半行 carry、截断检测、stdout/stderr 分流、兼容 pino `msg`
- **语音音色热更**：改音色无需重启网关（`data/voice/tts-bridge.json`，桥接脚本每次合成读取）；
  Key / TTS 模式 / 通道变更仍需重启
- 环境开关：`OPENCLAW_GATEWAY_STARTUP_TRACE` 默认关（`CLAW_OC_STARTUP_TRACE=1` 开启）、
  `OPENCLAW_FS_SAFE_NATIVE_MODE` 覆盖值白名单、`NODE_COMPILE_CACHE` 落 data/cache 并 >512MB 后台清理

### 修复
- adopt 复用网关时不再显示异常的「本次启动耗时」
- 编译缓存清理覆盖默认配置（keep=false 用户同样写缓存）
- 串行配置写入避免任务 reject 时的 unhandledRejection
- 渲染端 `AppConfig` 补 `keepGatewayOnQuit` 字段

### 验收
- 32 套（accept×30 + e2e + smoke）/ 600 条断言；双 typecheck 0 错、build 通过
- 本机 `npm run accept` 全绿（含 hot）；便携 Node 若带低完整性标签（写不了 `test/.tmp`），验收会自动复制到系统临时目录再用（见 `test/_lib.mjs:resolveNodePath`）

---
## [2.0.0]（release/2.0 分支，待发布）

> 主题：从「OpenClaw 管理器」升级为「**AI 营销工作台**」。
> 在不改动原有 OpenClaw 管理能力的前提下，新增一套面向实体店老板的线上获客工具。

### ✨ 全新功能

**营销工作台（新）**
- **商家管理**：可建立多个商家档案（Project），一键切换；每个商家的数据与文件独立隔离，互不串味。
- **商家大脑**：集中填写品牌、定位、客群、语气、关注词等信息，AI 回答和创作时自动带上，不用反复解释"我是谁"。
- **关注词（Watchlist）**：手工维护行业/关注点词库，作为 AI 问答与内容生成的上下文，并支持 AI 推荐扩词、勾选采纳。
- **知识库**：导入文字、Markdown、Word、Excel、PDF、网址链接、FAQ 等资料，本地解析入库，支持关键词检索与资料完整度提示；大文件保留原件。
- **扫描件 AI 识别**：扫描版 PDF / 纯图片资料可显式触发 AI 文字识别，经人工确认后入库。

**AI 创作（新）**
- **AI 顾问（Advisor）**：基于本商家资料的问答，回答有出处、不瞎编；资料不足时主动提示要补充什么；支持流式输出与「停止生成」。
- **上下文引擎**：自动把商家信息 + 知识库 + 关注词 + 平台规则组装成上下文包，预算内全量、超预算智能裁剪。
- **内容中心（Content Center）**：一次生成 **3 个候选版本**供挑选，支持流式生成与中断；可编辑、保存历史版本（含当时提示词快照）、提交审核 → 审核通过 → 标记已发布。
- **双平台工作流**：内置**小红书**与**抖音**两套平台规则模板，生成内容时自动注入；抖音一期提供口播脚本/标题/话题标签文案。
- 所有内容均**人工复制发布**，不自动对外发送。

**热点雷达（新）**
- 多源采集全网热点（头条、B 站等公开数据源 + 节点日历），展示近 24 小时 / 3 天 / 7 天榜单，可按数据源筛选、切换发布视角。
- 热点自动去重、生命周期管理；数据源状态条可见每个来源的成功 / 失败 / 超时。
- **AI 商家匹配评分**：对热点按当前商家与发布平台做相关性打分，分为「值得跟 / 观察 / 不建议 / 待分析」四档，懒评分、可手动重新分析；顶部给出「今日建议」。没有强推内容时坚持宁缺毋滥。
- 榜单热点可一键「带去内容中心」，自动预填选题、来源与建议角度。

**模型与系统**
- **模型预设外置**：内置模型预设快照，开箱可用；支持从 Gitee「**拉取最新**」在线更新预设，立即生效、断网仍有内置兜底。

### 🛡️ 数据与安全
- 结构化数据存入本地 **SQLite**（经便携 Node 子进程，零原生依赖），WAL 模式防损坏，支持自动滚动备份。
- 首启 **Setup 守卫**：环境未就绪时引导完成初始化，已安装则直达工作台。
- 全程不改动 OpenClaw 数据目录与运行时；现有配置、技能、渠道、日志、终端等功能全部保留。

---

## [1.x]

- OpenClaw 便携管理器：零配置启动、图形化配置模型 / 技能 / 渠道、实时日志、内置终端、系统托盘。
- 内置微信渠道；支持企业微信官方插件扫码接入、飞书自建应用长连接。
- Obsidian 知识库：笔记向量化语义检索，以 MCP 工具按需喂给模型。
- 便携模式（U 盘数据随身）、国内镜像加速。

---

### 升级说明
- 老用户直接安装新包即可，安装器会自动搬迁旧版数据目录，无需手动处理。
- 首次使用营销功能需先建立一个商家档案。
