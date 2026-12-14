# Umi Claw 架构设计（5.x）

> 状态：5.2.2 现行｜适用范围：`release/5.0` 与 `master`｜性质：**实现结构说明**，不替代 `doc/archive/PLAN-4.0.md` / `PLAN-5.0-EXTENSIBILITY.md` 的决策记录。
> 关联：[架构契约](archive/PLAN-4.0.md) · [扩展性规划](PLAN-5.0-EXTENSIBILITY.md) · [插件 API](PLUGIN-API.md) · [插件开发指南](PLUGIN-DEV-GUIDE.md) · [协作规范](../AGENTS.md)

---

## 1. 总览

Umi Claw 是 Electron + Vue3 的本地优先桌面应用，底座是 OpenClaw 网关。运行时由五类角色组成：

![Umi Claw 架构（5.x）](images/architecture-5x.jpg)

> 图注：模型 API Key 在 `openclaw.json`；插件 / 语音 Key 走 `safeStorage`；kernel / services 细责见 §2。

```text
renderer（Vue3 + Pinia + Vue Router）
├─ 宿主页面 / 官方插件 UI / 大肥鱼页面 / 桌宠窗口
└─ 只经 window.api → IPC 信封访问宿主；不直连数据库；宿主页面默认不持网关 token
        │
        ▼
main process
├─ 宿主壳：窗口 / 导航 / 托盘 / 设置 / 终端 / 日志
├─ kernel：manifest / registry / lifecycle / 隔离进程
├─ services：gateway / db / knowledge / context / hostUi / consent / 插件安装 / 权限 / 运行时
├─ 官方内置插件（work / marketing）：进程内，经 ctx 使用 services
└─ 第三方插件：utilityProcess，经 broker 按 manifest 权限授权
        │
        ├──▶ OpenClaw gateway（HTTP/WS 子进程；model = openclaw 或 openclaw/<agentId>）
        │        └──▶ 模型服务商（OpenAI 兼容）
        │
        └──▶ dataDir（config / db / plugin-packages / character / logs）


```

三条硬边界：

1. **renderer 不直接碰系统能力**：所有能力经 `preload` 暴露的 `window.api` → IPC → 宿主服务；宿主页面默认不持有网关 token、不直连数据库。**插件 UI 例外见 §5.4**。
2. **插件只经 `ctx` / `plugin-sdk` 访问宿主**：官方插件可以用宿主服务，但不得 import 宿主任意模块；第三方插件额外受 manifest 权限与独立进程约束。
3. **配置与密钥归宿主进程**：插件不能直接写 `openclaw.json`；第三方插件进程默认拿不到模型 / 渠道密钥。**插件 UI 例外见 §5.4**。

---

## 2. 分层与目录职责

| 层 | 主要位置 | 职责 | 关键约束 |
| --- | --- | --- | --- |
| 组装层 | `electron/main/index.ts` | 窗口、托盘、生命周期、服务与插件装配 | 只做组装，目标 ≤ 2,000 行；业务逻辑下沉 |
| 插件内核 | `electron/main/kernel/` | manifest 校验、注册表、激活/停用、LIFO 清理、失败隔离 | 插件入口表由 `scripts/gen-plugin-entries.mjs` 生成，禁止手改 `*.generated.ts` |
| 宿主服务 | `electron/main/services/` | gateway / db / knowledge / context / hostUi / consent / 插件安装/权限/运行时 / characterKv | 允许 Electron 运行时依赖；不承载域业务 |
| 宿主 IPC | `electron/main/ipc/host/` | 宿主通道注册、参数校验、信封翻译 | 通道命名 `<domain>:<entity>:<method>`；错误按 `code` |
| 官方插件 | `plugins/<id>/` | `main.ts` + `renderer.ts` + `ui/` + `domain/` + `migrations/` | `plugin.json.id` 必须等于目录名；域逻辑不得 import `electron` |
| 插件 SDK | `plugin-sdk/` | 公开上下文、client、testing 入口 | 新插件代码唯一允许的宿主入口（过渡期允许 kernel/services） |
| 渲染端 | `src/` | 宿主页面、路由、store、全局组件 | 页面不直接调 `ipcRenderer`；统一 `useToast` / `ConfirmDialog` |
| 大肥鱼 | `electron/main/character/`、`src/character/` | 桌宠窗口、关系、生活、日记、主动消息、语音 | 需要窗口/屏幕/快捷键能力，保留为宿主模块，不装箱为插件 |
| 数据与资源 | `resources/`、`dataDir` | 随包数据、db-worker、pdfjs、OpenClaw 原生插件、角色内容包 | `resources/` 只放数据与脚本，不放业务源码 |
| 验收与工具 | `test/`、`scripts/`、`tools/`、`services/lab/` | 零依赖 accept、e2e、smoke、评测、RAG A/B、审批 e2e | 断言打真源码；新增 accept 必须注册到 `scripts/run-all-accept.mjs` |

---

## 3. AI 技术架构

> 目标：换模型只改配置；work / marketing 的每条业务 AI 调用都能回答「用了哪个模型、多少 token、记在哪」；改提示词或换模型能用固定用例判断变好还是变坏。

### 3.1 总链路

```text
业务触发（work 问答 / 日报 / 工具箱；marketing 顾问 / 内容 / 热点；大肥鱼；插件）
  → 业务适配器（插件 domain / character）
  → 上下文组装（work 七段 Context Pack / marketing Business+Knowledge+Watchlist+Platform / character 状态+记忆）
        ├─ 知识段：Obsidian 向量检索 / 资料库预算内全量 / 超预算 LIKE
        └─ 预算裁剪 + dropped / truncated 留痕
  → openclawService（宿主服务层）
  → gatewayClient（主进程唯一 Gateway HTTP/SSE 出口）
  → OpenClaw Gateway /v1/chat/completions
        model = openclaw 或 openclaw/<agentId>；多模态走 multimodal
  → 模型服务商（OpenAI 兼容：DeepSeek / 豆包 / 火山方舟 / Kimi / 通义 / 智谱 / OpenAI / Claude）
  ← SSE chunk / usage / model
  → 业务结果（回答 / 候选 / 日报 / 文案）
  → 业务记录（content_run_step / generation_context / …）
  → AiUsage（source / scope / complete）→ 控制台用量 / sessionUsage / 本地埋点
        └─ 缺 usage → source:'unknown' + 原因，不伪造 0
  → tools/eval（66 golden / mock+live / Wilson CI / prompt 快照）

高风险工具调用（write / delete 等）→ umi-approval（默认关闭；摩擦层，不是沙箱）
```

![Umi Claw AI 调用链路（5.x）](images/ai-pipeline-5x.png)

- **权威边界**：模型配置、会话、运行状态与审批归 OpenClaw；Umi 负责编辑 / 同步 / 展示、业务观测与评测，不建第二套 provider / run 表。
- **模型服务商**：DeepSeek / 豆包 / 火山方舟 / Kimi / 通义千问 / 智谱 / OpenAI / Claude 等统一由 OpenClaw 的 `models.providers` 配置，业务代码不感知 provider；换模型只改配置。
- **唯一出口**：Gateway HTTP 只存在于主进程 `gatewayClient`；渲染端不直连 `127.0.0.1`、不持有 token（插件 UI 例外见 §5.4）。
- **模型名规则**：`/v1/chat/completions` 只接受 `openclaw` 或 `openclaw/<agentId>`；直接写 provider 模型名会被 400 拒绝。多模态请求走 multimodal 模型，未配置时明确报错，不静默降级。
- **流式**：SSE 增量按 `runId` 归并，事件为 `chunk / done / error`；中止统一走 abortRegistry。

### 3.2 上下文工程

- **work Context Pack**（`plugins/work/domain/contextEngine.ts`）：七段素材——任务指令 / 工作画像 / 在跟事项 / 待办 / 近期 confirmed 记录 / 知识片段 / 对话历史；超预算从后往前裁剪（6→5→4→3→2），任务指令永不裁；candidate 不进入事实段；未进包 / 被裁条目在 `dropped[]` / `truncated` 留痕。
- **marketing Context Pack**（`plugins/marketing/domain/contextEngine.ts`）：Business + Knowledge + Watchlist + Platform 一次组装；Knowledge 在 ≤60% 上下文预算内全量注入，超预算才退化为 LIKE 裁剪并标注；token 一律本地保守估算，不依赖 Gateway 的 usage。
- **大肥鱼**：每轮注入【本鱼状态】（称呼 / 阶段 / 心情 / 今日活动）；记忆 / 世界书走既有 Obsidian 检索，不新增知识库。
- **Prompt**：营销侧提示词注册表 + 覆盖版本 + 风险确认 + sha256 快照；评测侧用 `tools/eval/export-prompts.mjs` 做漂移检测。

### 3.3 知识与 RAG

| 场景 | 检索方式 | 存储 / 说明 |
| --- | --- | --- |
| 1.0 / Obsidian 知识库 | 按标题切块 + embedding + topK + MCP 工具 | 本地 sqlite 向量库；embedding 可云端或本地 bge-small（Windows x64，约 54MB，不随包） |
| work 工作资料库 | 预算内全量注入；超预算 LIKE 裁剪 | 无向量库；文档解析入库 |
| marketing 商家资料库 | ≤60% 预算内全量；超预算 LIKE 裁剪 | 无向量库；按 project 隔离 |
| 大肥鱼 | 复用既有 Obsidian `大肥鱼/` 分类 | 不新增知识库 |

- **回答有据**：Obsidian 命中片段带路径 / 标题层级 / 相似度；work 问答附「依据」；超预算裁剪在「AI 的世界」可见。
- **本地优先但非全本地**：云端 embedding 会把分块与检索词发往所选服务商；本地 embedding 可避免。RAG A/B（`tools/rag-ab`）当前结论阴性，不默认开混合召回。
- **资料库原则**：预算内全量优先（避免「价目表」这类标题与问题无字面重合时 LIKE 漏召回），超预算才检索；不静默丢。

### 3.4 AI 业务流

| 域 | 流程 | AI 参与 | 人工 / 安全边界 |
| --- | --- | --- | --- |
| work 问答 | Context Pack → 流式回答 | 生成 + 依据展示 | 答不出说明缺什么；答案可展开「依据」 |
| work 日报 / 周报 | 事实确定性聚合 → AI 表达 → 编辑确认 | 组织表达 | 记录确认后才成为事实；生成快照不可变、可溯源 |
| work 工具箱 | 会议纪要 / 邮件起草 / 润色 / 翻译 / 摘要 | 单次生成 | 结果可复制 / 再编辑，不自动外发 |
| marketing 顾问 | Context Pack → 流式问答 | 基于商家资料回答 | 引用事实、不编造；人工采纳 |
| marketing 内容中心 | 选题 → 3 版候选 → 审核 → 修订 | 生成 + 配图（Seedream 可选） | 人工审核、人工复制发布；**不自动发布** |
| marketing 热点雷达 | 多源采集 → 聚合 → AI 相关性评分 | 评分 / 分组 | 只做选题输入，不自动生产 / 发布 |
| 大肥鱼 | 聊天 / 关系 / 生活 / 日记 / 主动消息 / 语音 | 对话、文案、TTS；入站 STT 部分接线 | 默认关闭；AI 明示；危机词转求助资源 |
| 插件 AI | 官方插件经 `ctx` 用宿主 AI 服务；第三方经 broker | 由插件自行定义 | 第三方独立进程 + manifest 权限；A 方案 UI 全信任同页 |

> 大肥鱼与 isolated 插件当前不在 `PLAN-5.0-AI-CAPABILITY` 的 work / marketing usage / eval 覆盖范围内；本图只说明它们接入 AI 的路径。

### 3.5 Usage、可观测与评测

- **Usage 链路**：Gateway `usage` / `model` → `gatewayClient` 解析 → `openclawService` 透传 → 插件适配器 → `AiUsage`（`source / scope / complete`）。缺 usage 必须标 `source:'unknown'` 并写缺失原因，禁止静默 `null`；chat completions 的 usage 只反映末轮模型调用，`complete:false` 是诚实口径。
- **可观测**：控制台「模型用量（按调用累计）」按模型 / 插件、1/7/30 天聚合；单日按小时分桶、跨日按天；数据源是本地 agent 库逐调用 `usage`（`totalTokens=input+cacheRead+output`，`event_json` 与 `event_zstd` 两种存储都读，模型取逐调用 `message.model`），默认缓存 30 分钟、可设 5/15/30/60；本地埋点 6 事件，不上传。
- **评测**：`tools/eval` 66 条 golden（工作问答 15 / 日报周报 15 / 知识库 20 / 拒答 10 / 内容生成 + 营销顾问 6），mock 门禁 + live 档、Wilson 95% CI、分层门槛 + 基线对比、prompt sha256 快照、env 快照；`tools/rag-ab` 做 RAG A/B；`services/lab` 是评测服务样例。live eval 不进 `npm run accept`，CI 只跑 mock 自检。
- **安全 / 审批**：`umi-approval` 常驻 WS 审批 + 待审批页（默认关闭，规则是摩擦层，不是沙箱）；`feiyu-guard` 对 QQ 群聊策略与 feiyu 语音野链路做硬拦截；营销不自动发布、工作记录确认后才成为事实。

### 3.6 AI 架构的非目标

- 不新建 TaskService / RunService / Runtime Registry / Capability Registry / 多 Runtime Adapter。
- 不新建通用 usage 明细表、不做账单 / token 配额重算；usage 落原有业务记录。
- 不做同步阻塞式审批；不把 live eval 放进 `npm run accept`。
- 不接 isolated / 自签插件的 usage 消费方；第三方插件不直接持有 provider key。

---

## 4. 启动与数据流

### 4.1 启动顺序

1. `app` 就绪前解析 userData / dataDir：`CLAW_DATA_DIR` > `data-location.json` 覆盖 > 便携目录 > 安装版默认目录；**先定向 userData，再请求单实例锁**（锁按 userData 生效）。
2. 创建主窗口，加载 renderer；首启向导负责环境初始化、用户协议、模型配置。
3. 初始化数据库、插件内核、宿主服务；按构建期入口表激活已启用插件。
4. 网关：优先复用已有 OpenClaw 进程（adopt），否则按配置启动；状态、启动阶段、ETA、日志回传控制台。
5. 托盘 / 关闭行为 / 可选「退出应用时保留网关」按配置生效。

### 4.2 一次渲染端调用

```text
Vue 页面 / 插件 UI
  → window.api.<domain>.<method>(...)
  → preload contextBridge
  → ipcMain.handle('<domain>:<entity>:<method>')
  → 参数校验 + 宿主服务
  → 返回 { ok: true, data } 或 { ok: false, error: { code, message, details? } }
```

渲染端**只按 `error.code` 分支**，不解析 `message`；流式回答用 `runId` 归并 `chunk / done / error` 事件。

### 4.3 插件调用

- **官方内置插件**：在宿主进程内运行，`activate(ctx)` 拿到 `ctx.services`（db / openclaw / notifications / voice / config 等）；返回 disposer，停用时宿主按 LIFO 清理。
- **第三方插件**：默认跑在 `utilityProcess`，服务调用经 broker 按 manifest 权限授权；安装态 broken / 崩溃 / 吊销会停止进程并刷新管理页。
- **插件 UI**：官方插件 UI 随宿主构建；第三方 `uiTrust=allowed` 的自签插件可在「插件管理 → 详情」内挂载 `ui/`。A 方案是**全信任同页 UI**：与宿主同页运行，可访问 `window.api`、宿主 DOM、终端、网关 token 与审批，**不是沙箱、不是权限 broker 下的受限 UI**；不可信第三方仍禁止。

### 4.4 网关与流式

- 网关由 `clawManager` / `gatewayClient` 管理，主进程持有 token；宿主页面与 A 方案同页 UI 可经 `window.api.claw.getToken` 读取，普通插件 UI 不应持有。
- 业务流式统一走 `runId`：`work:stream:*` / `marketing` 域各自归并；中止通过 abortRegistry，插件退出时统一中止后台任务。
- 网关状态、日志、启动阶段是控制台的一等公民；网关失败不应拖垮宿主启动。

---

## 5. 插件模型与信任链

### 5.1 形状

```text
plugins/<id>/
├── plugin.json      # id / version / capabilities / inject / channels / configSchema
├── main.ts          # definePlugin({ activate, deactivate })
├── renderer.ts      # routes / nav / slot / setup
├── domain/          # 纯逻辑（Manager；禁止 import electron）
├── ui/              # 插件页面
└── migrations/      # 插件数据库迁移
```

### 5.2 生命周期

- `manifest` 校验（id、版本、能力版本、路由前缀）→ `registry` 登记 → `activate`；任一插件失败只标记该插件，不影响宿主。
- 注册物返回 disposer；停用/退出按 LIFO 清理；激活超时与迟到注册会被拒绝。
- 插件失效不阻断宿主启动；插件列表可懒加载。

### 5.3 安装与信任（5.0）

```text
.umi-plugin (zip)
  → 验签（Ed25519 / canonical 文件集哈希）
  → 安全解包
  → <dataDir>/plugin-packages/<id>/<version>
  → 数据快照
  → 安装态
```

- **信任档**：official / partner / self；自签包首次安装走 **TOFU**（展示密钥指纹并要求显式确认），同 keyId 换指纹或换 keyId 拒绝。
- **更新/回滚**：更新保留 previous；回滚同时恢复版本与数据；卸载可选保留数据。
- **权限**：manifest 声明，broker 默认拒绝，设置页逐项授权/撤销；吊销后停止运行中的隔离进程。
- **运维**：安装/更新/回滚/卸载审计 JSONL、诊断、备份保留、吊销列表、Kill Switch / 安全模式。

### 5.4 隔离的真实边界

- 第三方插件默认跑在 Electron `utilityProcess`，用 `NODE_OPTIONS` 的 Node 权限模型 + 显式 env 白名单限制 `fs` / 子进程。
- 这是**独立进程 + Node API 层护栏，不是安全沙箱**：网络仍可直连；不要把“隔离”理解为容器级隔离。
- 插件 UI 的 A 方案是**全信任同页**，与前一条不是同一层机制；安装提示与文档必须写清。
- **A 方案具体是什么**（[ADR](ADR-插件同页UI全信任.md)）：仅 `uiTrust=allowed` 的自签插件，可在「插件管理 → 详情」内挂载 `ui/`；它与宿主同页执行，可访问 `window.api`、宿主 DOM、终端、网关 token、插件管理与审批，**不是 sandbox / 不是权限 broker 下的受限 UI**；不可信第三方仍禁止。

---

## 6. 数据与配置

### 6.1 dataDir 解析

优先级：`CLAW_DATA_DIR` > `<userData>/data-location.json` 覆盖 > 便携目录（exe 同级 `data/`）> 安装版默认数据目录。

### 6.2 主要数据

| 对象 | 位置 | 说明 |
| --- | --- | --- |
| 应用 / 网关配置 | `<dataDir>/config/.openclaw/openclaw.json` | **单写入口**：`configManager` + `openClawConfigWriter` 串行队列原子写 |
| 模型 API Key | `openclaw.json` 的 `models.providers[].apiKey` | 按 OpenClaw 契约落配置；不要分享该文件。A 方案同页 UI 可经 `window.api.config.get` 读取完整配置，安装提示必须说明全信任 |
| 插件数据 | `<dataDir>/plugins/<id>/data.db` | 每插件独立库 + 独立 schema / migrations；只能经 `ctx.db` 参数化 CRUD |
| 插件安装 / 信任 / 审计 | `<dataDir>/plugin-packages/`、`plugin-trust.json`、`plugin-audit.log`、`plugin-revocations.json`、`plugin-kill-switch.json` | 验签、TOFU、审计、吊销、安装开关 |
| 大肥鱼 | `<dataDir>/character/` | 设置 / 状态 / 关系 / 表情包 / 形象；不新增知识库 |
| 插件密钥 | `safeStorage`，命名空间 `plugin:<id>:<key>` | 不写日志 / 导出包 |
| 语音密钥 | `safeStorage` → `<dataDir>/voice/key.bin` | 不写日志 / 导出包 |
| 日志 | `<dataDir>/logs/runtime-debug.log` | 主进程 + OpenClaw 子进程输出 |

> 本地优先不等于所有数据不出本机：主动发起 AI 操作时，相关上下文会发送给所选模型服务商；云端 embedding 的分块与检索词也会发往服务商。本地 embedding 可避免后者。

### 6.3 迁移与备份

- 插件库迁移幂等、可重入，迁移前 `backup()`；备份保留 5 份。
- 安装/更新/回滚使用数据快照；安装事务日志用于启动崩溃恢复。
- 删除全部数据时，按对象分层清理；审计记录按安全策略保留。

---

## 7. 关键门禁与测试

- **插件边界**：`npm run check:boundary` 扫描插件对宿主的越界引用；ratchet 只准降不准升。
- **样式门禁**：`check:style-tokens`（八项）+ `theme-contrast`（9 项）+ `ui.accept`（U46–U48）。
- **验收**：142 套 = accept×136 + e2e×5 + smoke；另有 `node:test` 21 条（openclaw-config-writer）。断言打真源码，零 npm 依赖。
- **类型**：`typecheck:node` / `typecheck:web` / `typecheck:vue` 三道；vue 用 ratchet 基线。
- **生成物**：插件入口表由 `plugin:gen` 生成；`*.generated.ts` 禁止手改。

---

## 8. 目录结构

```text
umi-claw/
├── electron/
│   ├── main/
│   │   ├── index.ts             # 只做组装（窗口 / 托盘 / IPC / 服务与插件启动）
│   │   ├── kernel/              # manifest / registry / lifecycle / 隔离进程
│   │   ├── services/            # gateway / db / knowledge / context / hostUi / consent / 插件运行时
│   │   ├── database/            # schema / migration / db-worker 客户端
│   │   ├── ipc/host/            # 宿主 IPC 通道
│   │   ├── claw/                # clawManager 拆出的纯模块（reclaim / doctor / gatewayRuntime / skills / …）
│   │   ├── character/           # 大肥鱼宿主模块
│   │   ├── fish/voice/          # TTS / SILK / 克隆 / 外部 TTS
│   │   └── clawManager.ts / configManager.ts / downloadManager.ts / channelManager.ts / …
│   └── preload/                 # contextBridge + window.api 类型
├── plugins/                     # 官方内置插件：work / marketing / hello / shared
├── plugin-sdk/                  # 插件 SDK：public / official-* / client* / testing
├── src/
│   ├── views/                   # 宿主页面
│   ├── character/               # 大肥鱼页面与桌宠窗口
│   ├── renderer/                # Vue 入口 / 路由 / 插件 UI 装配
│   ├── stores/ composables/ theme/ types/ constants/
│   └── App.vue
├── resources/                   # 随包数据与脚本（openclaw-plugins / character / db-worker / pdfjs / …）
├── test/                        # accept + e2e + packaged smoke（零 npm 依赖）
├── scripts/                     # 构建 / 验收 / 生成 / 边界与样式门禁 / umi-plugin CLI
├── tools/                       # 离线评测（eval）/ RAG A/B / 审批 e2e
├── services/lab/                # FastAPI 评测服务样例
├── templates/plugin/            # 插件模板（不进 plugins 扫描）
├── docs/                        # 现行样式规范
├── doc/                         # 计划、施工日志、运维手册、插件 API、架构与归档
└── package.json
```

---

## 9. 相关文档

- [架构契约 PLAN-4.0](archive/PLAN-4.0.md)
- [扩展性 / 第三方插件 PLAN-5.0](PLAN-5.0-EXTENSIBILITY.md)
- [插件 API](PLUGIN-API.md) · [插件开发指南](PLUGIN-DEV-GUIDE.md)
- [运行手册](RUNBOOK-4.0.md) · [施工日志](PROGRESS-4.0.md)
- [协作规范 AGENTS.md](../AGENTS.md)
- [旧 README 归档（v5.2.1）](README-5.2.1-archive.md)
