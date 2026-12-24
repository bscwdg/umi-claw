# OpenClaw 启动/重启慢：诊断与优化计划

> 状态：**只做了诊断，未改代码、未改配置**（2026-10-30）。
> 适用：`D:\work2026\files\claw-desktop`（4.0 开发态，数据目录 `data/`）。
> 关联：`doc/RUNBOOK-4.0.md`（运维手册）、`doc/voice/OPENCLAW-VOICE-GUIDE.md`（语音链路）。

---

## 1. 现象与结论

**现象**：控制台点「启动 / 重启」后，到浏览器能打开 OpenClaw 网页（`http://127.0.0.1:3213`）要等很久（分钟级）。

**结论**：慢在 **OpenClaw 网关冷启动**，不在应用重启，也不在浏览器。根因是**每次启动（以及每次配置 patch）都要把受管插件整体复制到隔离目录**：

- 当前 `data/config/.openclaw/tmp/plugin-captures/` 里 **1 个活跃副本 = 401,118 个文件 / 228.1 MB**（创建于 20:42:46，即网关启动期间）。
- `electron/main/clawManager.ts:284` 的注释已写明：「OpenClaw 每个新进程启动前都会把渠道插件整体复制到该目录做隔离加载……副本越多，OpenClaw 启动时自己的目录巡检也越慢，是**冷启动从十几秒劣化到数分钟**的原因之一」。
- `electron/main/openClawConfigWriter.ts:22` 注释同样写明：短命 CLI（config patch）冷启动**也要复制插件隔离副本**，`PATCH_TIMEOUT_MS = 300_000`（5 分钟预算）。

## 2. 实测基线（有据可查）

### 2.1 启动时序（openclaw 状态库 `gateway_boot_lifecycle` + 进程创建时间）

| 本地时间 | 事件 | 距 spawn |
|---|---|---|
| 20:41:27 | 网关进程 spawn（PID 19476） | — |
| 20:44:49 | `gateway_boot_lifecycle` 首次记录该 boot | +3m22s |
| 20:48:35 | `config-snapshot` / `openclaw.json.last-good` / cron authority 锁 | +7m08s |
| 20:49:26 | 才 spawn job-launcher / obsidian MCP / sqlite worker | +7m59s |
| 20:51:25 | **重启后第一条 agent 运行**（真正可用） | **+9m58s** |

> `gateway_boot_lifecycle.completed_at_ms` 为 null：openclaw 没落「就绪」时间戳，上表用后续事件反推；「20:40:23 → 20:51:25 没有 agent 活动」是较硬的旁证。

### 2.2 受管插件占地（`data/config/.openclaw/npm/projects`）

| 插件目录 | 文件数 | 体积 |
|---|---|---|
| openclaw-feishu-* | 19,571 | 73.7 MB |
| wecom-wecom-openclaw-plugin-* | 16,176 | 18.4 MB |
| tencent-weixin-openclaw-weixin-* | 16,058 | 6.6 MB |
| openclaw-deepseek-provider-* | 15,078 | 0.1 MB |
| openclaw-longcat-provider-* | 15,076 | 0.0 MB |
| openclaw-volcengine-provider-* | 15,076 | 0.1 MB |

`openclaw.json` 里 `plugins.entries` 实际启用了**三个**：`feishu`、`wecom-openclaw-plugin`、`openclaw-weixin`；
但 `channels` 只配了 **feishu** —— 企微/微信属于「装着并启用、但没在用」。

配置规模：`skills.entries` 40 条、`models.providers` 6 个、`agents` 2 个、`mcp.servers` 1 个（obsidian）。

### 2.3 应用侧为什么「网页打不开」

- `clawManager.start()`：spawn 后**立刻** `return { success: true }`（`clawManager.ts:426/613-628`），不等端口就绪。
- `getStatus()` 的 `running` 只是 `!!this.process`（`clawManager.ts:672`），前端据此显示「运行中」。
- `claw:openWeb` 只做 `shell.openExternal('http://localhost:3213')`（`electron/main/index.ts` 的 IPC 处理器），不等 `/health`。
- `src/stores/claw.ts:71/95` 在 `start/restart` 成功后直接把 `running=true`，没有「启动中」态。

⇒ 端口没监听时点「打开网页」= 连接被拒/空白页，体感就是「很慢/没反应」。

### 2.4 补充：boot 期复制明细（2026-10-30 晚追加）

用户确认**企微/微信等渠道都要用**，所以「精简插件」不可行。进一步拆了活跃 capture：

| capture 子目录 | 文件数 | 体积 | 创建时间 |
|---|---|---|---|
| openclaw-model-catalog-* | 45,221 | 0.2 MB | 20:48:55 |
| openclaw-plugin-build-88Vj93（feishu） | 25,230 | 73.6 MB | 20:44:24 |
| openclaw-plugin-build-DAlikc（feishu，**第二次**） | 25,277 | 73.7 MB | 20:47:31 |
| openclaw-plugin-build-6Jj9ux（wecom） | 17,320 | 18.4 MB | 20:48:24 |
| openclaw-plugin-build-3XlwcS（weixin） | 16,913 | 6.6 MB | 20:47:54 |
| 3 × provider 插件 | 各 ~15,075 | 各 0.1 MB | 20:48:42–57 |

另外 `native/admission-*` 有 15 个目录（各含 `content` + `node_modules`），也是启动期生成。

结论：**同一个飞书插件在 boot 中被构建/复制了两次**（约 5 万文件 / 147 MB），且 provider 插件每个也带 1.5 万文件；
这是 openclaw 启动期行为，属于「可比精简插件更值得调查」的方向（见批次 2）。

---

## 3. 优化计划（2026-10-30 决策后定稿）

### 决策记录

| 决策 | 结论 |
|---|---|
| 精简渠道插件（原 1.1） | **作废**：企微/微信等渠道都在用 |
| 配置 patch 后台化/去抖（原 2.3） | **不做**：保持现状（保存即同步 patch） |
| 「启动中/已就绪」状态（原 1.2） | **做** |
| 启动埋点 | **做**（与就绪态同批，用来量化「慢多少」） |
| 只读调查（重复构建/缓存） | 待确认（不改配置，只统计） |

### 批次 1（现在做：就绪态 + 埋点，不改启动行为）

**1.1 启动埋点（先量化）**
- `clawManager._spawnGateway()` 记录 `spawnAt`；
- 首次 `GET /health` 200 记录 `readyAt`，计算 `spawn → ready` 秒数；
- 写入日志面板一行：`[gateway] 启动耗时 623.4s（spawn→health）`，同时落 `data/logs/`；
- 可选采样：启动前后 `plugin-captures` 文件数/体积（诊断用，默认只记一次）。
- 文件：`electron/main/clawManager.ts`。
- 风险：极低（只加日志与计时）。

**1.2 「启动中 / 已就绪」状态**
- 主进程：
  - `clawManager.waitReady(timeoutMs)`：轮询 `http://127.0.0.1:<port>/health`（300–500ms/次），返回 `{ ready, elapsedMs }`；
  - 新增 IPC `claw:waitReady`；
  - `getStatus()` 增加 `starting`（进程在但未就绪）/`startingSince`/`ready`；
  - 重启失败/超时：透出明确错误（启动超时、exit 78、端口占用），前端可显示并引导看日志。
- 渲染端：
  - `src/stores/claw.ts`：新增 `starting`、`ready`、`startedAt/readyAt`；`start()/restart()` 成功后进入「启动中」，轮询/waitReady 后才置「已就绪」；
  - `src/views/Dashboard.vue`：「打开网页」在未就绪时禁用，按钮旁显示「启动中 32s…」；就绪后恢复并提示「已就绪」；
  - `src/views/voice/VoicePage.vue:792`「重启网关」：重启后自动等待，就绪 toast「网关已就绪（耗时 xx s）」。
- 失败路径：若 `waitReady` 超时或进程退出，显示「启动失败/超时」+「查看日志」入口，不无限转圈。
- 风险：中低（跨 3 个渲染文件 + 1 个主进程文件；需覆盖失败分支）。

**1.3 验收**
- 双 typecheck、`npm run build`；
- `plugin.accept`（61/61）与全量 accept（当前 **28 套 / 503 条断言**，`npm run accept` 一次跑齐含 e2e/smoke）回归；
- `ui.accept` 增加断言：未就绪时「打开网页」禁用、就绪后可用、文案含「启动中」；
- 人工：重启网关，记录「点击 → 界面显示已就绪」秒数，与日志里的 `spawn→health` 对齐；确认失败场景（如端口被占用）能给出错误而不是一直转圈。

### 批次 2（待确认：只读调查，不改配置）

- 统计多次启动的 `captures/` 目录数/文件数/耗时，确认「飞书被构建两次」是否稳定复现；
- `openclaw plugins list --verbose` / `plugins inspect`、`plugins build --help`：找是否有可复用缓存或开关；
- 对比「保存配置前后」captures 目录数，确认 CLI patch 是否也触发同一套构建；
- 产出：若能压缩则给实施方案与预期收益；若不能则记录为 openclaw 上游限制，转向「减少重启次数 / 语音热更」。

### 批次 3（可选：低风险清理）

- `_cleanStalePluginCaptures`（`clawManager.ts:284`）加 3–5s 阻塞上限，剩余转后台删除（保持「先 rename 再 rm」口径）。

### 批次 4（长期，暂不做）

- 语音热更：bridge 脚本每次读设置文件，改音色/Key 不必重启网关；
- 两阶段启动/常驻服务评估。

## 4. 验收与度量（DoD）

**基线（本次实测）**
- captures：401,118 文件 / 228.1 MB
- spawn → 首条 agent 活动：≈ 9m58s
- 应用启动（主进程 → 插件 worker）：≈ 6–7s（18:54:06 → 18:54:12/13）

**目标**
- 批次 1 后：不再出现「显示运行中但网页打不开」；记录到真实启动耗时（spawn→health）
- 批次 2.0 后：明确 captures 是否有可复用/去重空间；有则给出数据，没有则记录上游限制
- 批次 2.3 后：保存配置不再阻塞在 patch 上（重启前有 flush 兜底）
- 任何批次都不得破坏：全量 accept（当前 **28 套 / 503 条断言**；历史条目里的「19 套 / 368」是旧快照）、`plugin.accept`（61/61）、`one-day.e2e`（11/11）、`packaged.smoke`（6/6）、双 typecheck、`npm run build`

**人工验证**
- 重启网关 → 记录「点击 → 网页可打开」秒数；
- 飞书通道收发正常；语音（对话内 TTS）正常；模型切换正常；
- `data/plugins-state.json` 当前是 `{"work": false}`，确认工作域是否应启用（与本次优化无关，但会影响启动期插件激活）。

---

## 5. 决策记录（已拍板）

1. 渠道（企微/微信/飞书等）**都在用** → 不精简、不卸载插件。
2. 配置 patch **保持现状**（保存即同步），不做后台化/去抖。
3. 「启动中/已就绪」状态 + 启动埋点 **做**（批次 1）。
4. 重复构建/缓存复用：先做只读调查（批次 2），有数据后再决定是否动 openclaw 侧。

## 6. 复现/度量命令（只读）

```powershell
# captures 占地
$caps = 'data\config\.openclaw\tmp\plugin-captures'
Get-ChildItem $caps -Directory | ForEach-Object {
  $n = [System.IO.Directory]::GetFiles($_.FullName,'*','AllDirectories').Length
  "{0}  {1} 文件" -f $_.Name, $n
}

# 网关 boot 记录（需 node:sqlite）
# 见本次诊断：data/config/.openclaw/state/openclaw.sqlite → gateway_boot_lifecycle

# 当前是否就绪
Invoke-WebRequest -Uri 'http://127.0.0.1:3213/health' -UseBasicParsing | Select-Object -Expand StatusCode
```
---

## 7. 实施记录（2026-10-31，环境无关的代码侧修复）

对照实验（同机手动起网关，真实配置）证明启动慢主因不是磁盘/杀软，而是两处代码路径：

| 实验 | 启动到 /health 200 |
|---|---|
| 全新空配置（无渠道/无历史） | 45s |
| 真实配置（基线） | 415–522s |
| 真实配置 + 移走 139MB agent 历史库 | 522s（无改善） |
| 真实配置 + `meta.migrations.webhookListeners=true` | 329s（`process.bootstrap` 259s→77s） |
| 真实配置 + 再关 3 个渠道插件 | 96s（`main-session-recovery` 240s→秒级） |

**已实现的代码兜底（不依赖用户环境/权限）**
1. `openclawWebhookMarker.ts` + `ConfigManager.ensureWebhookMigrationMarker()`：
   每次启动网关前（`syncOpenClawConfig` 之后、`spawn` 之前）补齐
   `meta.migrations.webhookListeners=true`。要点：
   - **只在没有 legacyWebhook 端点时补**（先扫 telegram/feishu/msteams/nextcloud-talk）；
     有 legacyWebhook 时交回 OpenClaw 官方迁移（官方要求「补端点 + 补标记」双管齐下）；
   - 补写走官方写入器的**同一串行队列**（`runSerializedOpenClawConfigWrite`），避免与 config patch
     read→write 交错导致 lost update；
   - 先备份（`openclaw.json.webhook-marker-bak.<yyyyMMddHHmmss>`，仅备份成功才上报路径）、
     「临时文件 + rename」原子写，rename 失败回退直写并清理 tmp；保留原文件 BOM/CRLF/结尾换行；
   - 幂等；坏 JSON 不动作；首文件骨架（configManager + downloadManager 两处）也直接带标记。
   → 对「原本每次都会重跑迁移」的配置，每次启动省约 180s（全新空配置本就不跑该迁移）。
2. 启动状态机与探活健壮性（子代理审查后补）：
   - 渲染端 `starting` 从**点击启动**就开始（覆盖 spawn 前的 patch/doctor 准备阶段）；
   - `readyEpoch` 代际：stop/restart 后旧 `waitReady` 结果作废（不再误报「启动失败」）；
     `statusChange(ready=true)` 清空历史 `startupError`（exit 78 自愈后不再挂红）；
   - `_startReadyProbe` 加代际 + await 后 ready 去重（旧探针不写新实例状态、不重复日志）；
     探活端口改用 spawn 时的 `this.port`；Dashboard 快捷入口与 Token 按钮门禁修正。
   - 注：上一版曾尝试「修链接后等 realpath 稳定再 spawn」，实测 junction 创建后 realpath 立即就绪
     （no-op），且 OpenClaw 的复制/审计发生在 spawn 之后，等待影响不到它 → 已删除该等待，只保留修复计数日志。
3. 启动耗时埋点：`[gateway] 启动耗时 xxs（spawn→health）`，可直接用日志验证收益。

**仍待观察（上游/环境相关，不再动用户环境）**
- 渠道插件加载（`main-session-recovery`）在 Windows 无符号链接权限时仍可能慢；
  本次已把与其关联的迁移标记问题修掉，需实测该段是否随之改善。
- 若仍慢，下一步方向是减少启动期工作（渠道插件预构建缓存/延迟加载），或整理日志反馈 OpenClaw 上游。

---

## 8. 官方文档 / 代码调研结论与后续优化清单（2026-10-31）

读了 https://docs.openclaw.ai 相关页（`/help/debugging`、`/gateway/security/secure-file-operations`、
`/plugins/runtime-compatibility`、`/gateway/security/dependency-locking`、`/cli/plugins`、`/plugins/manage-plugins`）
并对照本机实际产物，结论与可优化点如下（按收益/风险排序）。

### 8.1 已落地（本轮）

- **启动阶段 UX**：主进程 `bootPhase`（preparing → spawning → loading → ready）+ TCP 监听探测；
  Dashboard 显示「当前阶段 + 已等 N 秒」；`loading` 阶段提示「首次或升级后需重建渠道插件包」。
- **官方启动阶段 trace**：网关 spawn env 加 `OPENCLAW_GATEWAY_STARTUP_TRACE=1`（只写日志）。
  下次启动日志会给出每个插件 `plugins.gateway-load.plugin.<id>` 的分项耗时：
  `configValidationMs` / `artifactPreparationMs` / `loadMs`（含 source capture）/ `registerMs`
  → 可精确判断「5–6 分钟」花在复制、模块加载还是注册。

### 8.2 待验证/可优化（代码可控，不改用户系统环境）

1. **渠道插件被物化两次（高收益，待验证）**
   实测部分启动里出现 7 个 `openclaw-plugin-build-*`（含 feishu 两次 73MB），部分启动只有 5 个。
   可疑点：`configManager` 既写 `channels.feishu`（官方文档说明 channel config 会自动启用渠道插件），
   又强制写 `plugins.entries.feishu.enabled = true` → 可能触发「插件入口 + 渠道入口」双份物化。
   验证法：保留 `channels.feishu`、把 `plugins.entries.feishu.enabled` 去掉，比较启动 build 数与
   `plugins.gateway-load` trace；若渠道仍正常且 build 少一份，直接省 ~1.5 分钟。
2. **fs-safe native 模式对照（中收益，低风险实验）**
   文档：默认 `OPENCLAW_FS_SAFE_NATIVE_MODE=auto`；native 提供逐操作 identity/ACL 校验，
   “strict-mode mutations … can be slower”。可在网关 env 实验 `off`（走 JS 兜底）测一次启动；
   代价是 Windows 安全凭证读取（SecretRef/GitHub 身份）不可用——本应用当前不依赖（明文 key）。
   若物化明显提速，可做成设置项 + 安全说明，而不是硬编码。
3. **agent 会话库裁剪（中收益）**
   本机 `agents/main/agent/openclaw-agent.sqlite` 139.5MB / 19,558 条 transcript 事件，
   activation + main-session-recovery 合计 60–250s。官方有 `/concepts/session-pruning`；
   可在应用里提供「启动前体检 / 一键裁剪归档」维护动作（走官方能力，不手改 DB）。
4. **渠道插件包瘦身（依赖上游）**
   feishu 73.6MB = dist 0.7MB + node_modules 72.8MB；其中 `@larksuiteoapi/node-sdk` 29MB
   （含 16.8MB 纯类型 `.d.ts`），其它平台 fs-safe 原生包 ~25MB（linux/darwin/win-arm64 均被打进来）。
   文档说明 native-heavy 插件应做平台过滤；可向上游报 issue。短期可实验「安装后精简 + 观察
   integrity drift 是否可接受」，但风险高，不建议默认开启。
5. **workspace 体积体检（低风险）**
   `workspace` 1.02GB（`lagou-courses` 928MB/4555 文件）；建议在诊断页提示大目录，
   避免 agent 启动扫描/上下文处理被无效资料拖慢。
6. **健康复查（低风险）**
   gateway 存活但假死时 `ready` 不更新；可在页面 focus 时低频复查一次健康。
7. **更细的阶段可视化（低风险，需解析日志）**
   日志里已有 `startup phase:` 行；可按行解析出「正在物化哪个插件」，把 UI 阶段再细化。

### 8.3 已实施（不迁数据前提下的三项）

- **语音音色热更**：`data/voice/tts-bridge.json` + `volc-tts.mjs` 每次合成读取 → 改音色无需重启网关；
  Key/tts 模式/通道变更仍需重启（Key 不落盘）。
- **退出保留网关（默认关）**：开启后网关 detached + 文件日志，退出不停；下次启动检测 `/health` 直接复用。
- **启动 ETA**：记录最近 5 次 spawn→health，取最近 3 次中位数，Dashboard 显示「预计还需约 N」。

### 8.4 审查后修正（2026-10-31）

- 退出保留网关：三条退出路径统一走 `handleAppQuit()`（此前是死代码）；开启保留时退出不停网关。
- statusChange 真正广播 `bootPhase` / `estimateStartupMs`；preparing 阶段 `getStatus` 不再显示 idle。
- adopt 加固：端口 owner pid 校验、openclaw 版本校验、加载中网关最多等 3 分钟、健康巡检、taskkill 后回读存活。
- 日志 tail 改增量读 + 半行 carry + 截断检测 + stdout/stderr 分开；adopt 从末尾 64KB 开始。
- 热更文件仅 bridge 通道存在；`OPENCLAW_GATEWAY_STARTUP_TRACE` 默认关（`CLAW_OC_STARTUP_TRACE=1` 开启）；
  fs-safe 覆盖值白名单；V8 编译缓存 >512MB 后台清理。
- 注：`tts-bridge.json` 的 POSIX 0600 在 Windows 不生效（文件不含 Key）。

### 8.5 跨分支同步记录（2026-10-31）

启动修复包已同步到 `release/3.0`（480fd60）、`release/2.0`（fabce3e）、`master`（815c984）、
`release/1.0`（9b51b8b）；master/1.0 不含语音热更，1.0 保留原有鱼语音。4.0 审查后收尾见 9408ebc
（adopt startupMs、编译缓存清理、串行队列 rejection、渲染端 AppConfig 字段）。

---

## 9. 2026-12-24 补充：OpenClaw 2026.12.18 的 320s+ 插件准备与 `/health` 假就绪

### 9.1 `modulePreparationMs` 320s+ 的根因（源码 + 落盘体积实测）

- 指标口径：`modulePreparationMs` 精确等于 `loadPluginModule.prepare()`（内部调
  `preparePluginGenerationArtifact`，走 `plugin-generation-preparation.worker.js`）的墙钟耗时；
  `loadMs` 还包含同批 `Promise.allSettled` 屏障与后续模块导入，因此会出现 feishu/qqbot/acpx/xai 几乎同一秒完成的现象。
- 串行瓶颈：上游 `createPreparationPool` 的 `createOwnedWorkerTaskPool` 固定 **`maxWorkers: 1`**（单 worker 线程串行所有插件准备），
  且 `operation === 'capture'` 的任务**不设 `timeoutMs`**（`startTask` 传 `timeoutFrom: 'dispatch'`，仅非 capture 分支有 120s 超时）。
- 复制体积：每个进程新建随机 UUID 捕获根（`owner.sqlite` 为 SQLite 独占事务锁标记，干净退役置 `user_version=1`），
  跨进程不复用上一次的捕获实体。本轮 00:50 网关冷启动往自己的活跃捕获根 `1ae29d5a-…` 实际写入约 **1.68 GB / 约 1.95 万文件**：
  - `captures/` 合计 **903.6 MB / 17,687 文件**：其中 acpx 的 `plugin-preparation-taoUd7` 单独 **845.0 MB / 11,459 文件**
    （`@openai/codex-win32-x64` 461.3 MB、`@anthropic-ai/claude-agent-sdk-win32-x64` 284.9 MB 等被整树复制）；
  - `native/admission-*` 又复制 **772.5 MB / 1,842 文件**：codex（461.3 MB）与 claude-agent-sdk（284.9 MB）的原生包
    在原生准入命名空间里**第二次完整复制**。
- 哈希与主线程卡顿：捕获与回执校验用 `hashPluginSourceDescriptor` 按 64KB 分块同步 `readSync` + SHA-256 多轮读盘；
  主线程 stall profile 多次指向 `hashPluginSourceDescriptor` / `captureDependenciesSteps`（单次主线程 stall 最高 19.8s，
  窗口内 `liveness heartbeat delayed` 31–34s）。单 worker 准备 + 大体积双份复制 + 杀软实时扫描叠加，使 feishu/qqbot
  `modulePreparationMs` 分别达 321.0s / 322.7s 并在 00:57:17 同一秒放行，排在其后的 weixin 随后仅 12.3s 完成。
- 为什么宿主不硬改 `dist`：上游 `plugins` 配置 schema 仅有 `enabled/allow/deny/load/slots/entries`，没有关闭源捕获或原生准入的官方开关；
  `OPENCLAW_FS_SAFE_NATIVE_MODE=off` 有安全权衡，既有审查结论只保留白名单覆盖（`CLAW_FS_SAFE_NATIVE_MODE`），不改默认 `'auto'`。

### 9.2 宿主侧已落地优化：用核心就绪 `coreReady` 区分「存活」与「就绪」

- 实测发现：OpenClaw 在 `http.bound`（本轮 spawn 后约 79s）就对 `/health` 返回 `200 {"ok":true,"status":"live"}`，
  但真正 `http server listening (22 plugins …)` 在 **00:57:31（启动 phase total=501s）**才完成；中间长达约 6 分钟里
  `models.list` / `models.authStatus` / `chat.metadata` / `tools.effective` 持续返回 `UNAVAILABLE … during gateway startup`。
- 旧宿主用 `/health` 判 `ready`：`startup-stats.json` 记录的 spawn→health 仅 **31–79s**，于是 UI 提前亮「已就绪」但不能用，
  诱发用户点重启杀掉仍在正常启动的网关（当晚日志有 5 次 `Previous Gateway run ended unexpectedly`），每次重启都重新付一遍 ~1.6GB 捕获。
- 官方探针契约（`gateway-prewarm.ts` `createReadinessChecker` / `handleGatewayProbeRequest`，对抗审查核对源码后补正）：
  - `/health`、`/healthz` 是 `live`（固定 200）；`/ready`、`/readyz` 的 HTTP 状态取 `ready ? 200 : 503`（503 带 `Retry-After: 1`），
    这里的 `ready` **额外叠加了渠道健康检查**（渠道登出/terminalDisconnect、断线超 120s 宽限等都会判 `healthy:false`）。
  - 上游 `coreReady === true` 才是「启动阶段完成、非 draining、状态库/agent 库准入通过、`chat.send` 可接受」（核心模型/对话可用）：
    当核心已就绪但某渠道异常时，`/ready` 返回 **503 `{ ready:false, coreReady:true, failing:[...] }`**（本机回环直连带详情）。
  - 因此宿主核心就绪判据取：**HTTP 200**（含未提供 `getReadiness` 上游的回退 `200 {"ok":true,"status":"ready"}`）为 true；
    **HTTP 503** 时读有上限（64KB）的 JSON 体，严格 `coreReady === true` 才为 true；其它状态码/超时/解析失败一律 false。
    这样既不假就绪，也不会因微信/QQ 掉线而永久卡住核心对话能力的就绪判定。
- 本次改动：
  - `electron/main/claw/probe.ts` 新增 `fetchReadyOk(port, timeoutMs)`（上述 `coreReady` 口径），保留 `fetchHealthOk` 作 liveness；
  - `electron/main/clawManager.ts` 的 `_startReadyProbe`、`waitReady`、`adoptRunningGateway` 均以该核心就绪口径判 `ready`：
    - spawn 与 `waitReady` 只有核心就绪才晋升 `ready=true`/`bootPhase='ready'`，启动耗时按真实核心就绪时刻记录；
    - `adoptRunningGateway` 先按 `/health` 判存活，再查核心就绪：未就绪时**正常复用、不杀进程**，保持 `ready=false`/`bootPhase='loading'`
      并启动探针等待核心就绪（且不写冷启动耗时样本）；
    - `_startAdoptedHealthWatch` 加固：捕获发起请求时的 `pid` 并在响应回来后核对仍是同一个 `adoptedPid`；只要 `_isPidAlive(pid)`
      仍为 true，绝不因单次或连续多次 1.5s `/health` 超时清 `adoptedPid`、删 `gateway-runtime.json` 或停 `/ready` 探针；确认进程死亡才走
      `_markNotReady()` 清理复用状态；
    - `waitReady` 在 `await _fetchReadyOk()` 之后复核前后 `process` 句柄与 `adoptedPid` 完全一致且仍在运行（不用轮询循环自增的 `readyProbeSeq` 判实例），
      迟到响应跨 `stop()` 或被新实例取代时立即返回 `ready:false`（不跨代续等），不再返回假 `ready:true`、不发 `running:true` 事件、不写耗时样本；
    - `fetchReadyOk` 除 socket 空闲超时外另设总墙钟定时器（时长 `timeoutMs`），防慢速 trickle 刷新空闲超时把单次探测拖长数倍；
      `adoptRunningGateway` 入口若已持有本进程子进程则直接返回 false 不重复 adopt（防御启动早期并发交错）；
    - `_markReady` 单次晋升只发 1 次 `statusChange`（与 `_setBootPhase` 去重），`running` 实参按真实运行状态计算；
    - `startupStats.ts` 文件样本版本升为 **v2**：`parseStartupStats` 只接受 `version===2`，旧 v1（`/health` 假就绪 31–79s）样本自动丢弃，
      避免升级后前几轮 ETA 被旧样本拉低；文件名仍为 `startup-stats.json`。
  - 消费方范围说明（精确口径）：上述改动只影响 `clawManager.getStatus().ready`（如 `Dashboard` 打开 Web 门禁、`src/stores/claw.ts` 就绪态、
    以及 `index.ts:1720` 注入给 characterHost 的 `gatewayReady: () => Boolean(clawManager?.getStatus().ready)`），它们只在核心就绪后收到 true。
- 本轮另落地（任务 3）：`channelPlugins.ts` 的 `matchesManagedProjectName` 收紧到与上游 `isPluginNpmProjectDir` 一致的
  `<prefix>-<10hex>` 或 `<prefix>-<10hex>__openclaw-generation__g-<16hex>` 并 `.sort()` 保证枚举确定性；新增 `resolveManagedPluginDir`
  按包名匹配解析实装包路径（错包名 `package.json` 不回传，回退传统哈希路径）；`downloadManager.ts` 安装前清理走 `listManagedProjectDirs`
  枚举（含 generation 目录），安装后验收与手动组装结果走 `isChannelPluginInstalled` 包完整判定，手动组装固定落传统 `<hash>` 项目目录并先清残留受管项目。
- 验收与变异复核：
  - `test/claw-maintenance.accept.mjs` **40/40**、`test/channel-plugins.accept.mjs` **6/6**（新增 `P6` 用真打包的 `DownloadManager` + 真子进程假 CLI
    行为测试清理/不假成功/force（含 `force=false` 已装跳过与 `force=true`）/真实 CLI argv/兄弟目录保护/手动组装，替代可被绕过的纯文本断言）；
  - 独立镜像自测变异全红：两轮审查提出的变异（含 `CP-M1`–`M4`、`CP-NEW1`–`NEW5`、丢弃 `resolve` 返回值、去 pid 归属守卫、去 `_isPidAlive` 保护、
    禁用复用补 emit、忽略 `coreReady`、去掉总墙钟 timer、去 `adopt` 入口守卫、`waitReady` 句柄守卫禁用、跨实例替换后迟到的旧探测、接受 v1 旧样本）
    均 exit 1 且精确落在对应新增断言上。

### 9.3 已知边界与后续跟进（本轮明确不改的范围外项）

- **更新探针 `gatewayReady` 仍是 `GatewayClient` 口径**（预存基线问题，非本轮引入）：`electron/main/index.ts:1237` 给 `env.ts` 更新探针
  （`probeStartup(() => deps.gatewayReady())`）注入的是 `getWorkGatewayClient().getStatus().ready`（`gatewayClient.ts` 走 `/health` + `/v1/models`；
  `/v1/models` 只拼静态配置模型列表，在已认证且兼容面开启时 HTTP 起来即可 200）。这可能导致更新后启动探针在插件未就绪时提前判 `probe.ok=true` 并丢弃回滚备份。
  本轮未改原因：`index.ts` / `gatewayClient.ts` 正被并行任务修改且不在本轮 scope。建议后续独立小批把该 `gatewayReady` 切到 `clawManager`
  的核心就绪口径（如直接调 `clawManager` 暴露的核心就绪查询方法），改时同步跑 `claw-maintenance` 与 `env` 更新探针套件。
- **插件 `openclawService.ensureReady`**（`electron/main/services/openclawService.ts`）同样使用 `GatewayClient` 的 `ready`（含缓存），
  属预存基线行为，本轮未改；若后续统一接 `clawManager.getStatus().ready`（核心就绪口径），需一并检查其 `readyCache` 失效逻辑。
