# Umi Claw 5.x AI 能力计划（PLAN-5.0-AI-CAPABILITY v1.3）

> 状态：决策文档 v1.3（2026-12-03）｜实现状态：**Phase 1 已收口**（PROGRESS 增量 79）、**Phase 2.5 会话用量观测已收口**（增量 81）、**Phase 2 可验证评测已收口**（Phase 2 P2-0～P2-4，增量 82），均已随 `v5.2.0` 发布（2026-12-03）；Phase 3 仍按需、不承诺版本｜定位：5.x AI 能力「可替换、可验证、可维护」的路线图与工作包拆解
> 关系：`PLAN-5.0-EXTENSIBILITY.md` 管第三方插件方向；本文件管 AI 调用、用量观测与评测。架构边界仍以 `doc/archive/PLAN-4.0.md` 为准。
> 决策输入：2026-12-03 真实网关运行时探针（OpenClaw 2026.11.13，端口 3213）+ 全仓静态审计（基线 `3e153b0`，`release/5.0`）+ 独立评审（建议通过、修改后冻结）。
> v1.1 修订（2026-12-03）：目标口径收窄到 work/marketing；重试只允许 400 且未出 token；新增 Usage 流转表与内部 `AiUsage`；Phase 2 明确 Smoke/Regression 与分层门槛；Phase 3 删除 20% 阈值；探针脚本可复跑。
> v1.2 修订（2026-12-03）：新增 **Phase 2.5 会话用量观测（2.5a/2.5b，见 §3.4）**——把原属 Phase 3 的「会话对账」前置为只读观测卡片，不做阈值告警；基于 2026-12-03 真实 `sessions list --json --all-agents --limit all` 样本（243 个会话、冷查询 13.89s、12 条 tokens 为 null）固化统计口径与 key 分类判据。
> v1.3 修订（2026-12-03）：**Phase 2.5 与 Phase 2 实现状态同步为已收口**，§3.2 各工作包补「实现口径」与实测结论；全量验收计数 133→135（新增 `prompt-snapshot` 套件、eval 套件扩到 12 check）；登记真实回归（lab 套件的 golden 条数硬编码）与修法。详见 PROGRESS 增量 81/82。
> 原则：**先接通，再验证，最后才谈观测。** 不新建平台组件。

---

## 〇、结论与边界

### 0.1 目标

5.x 的 AI 能力在 **work / marketing 两个内置插件**范围内做到三件事：

1. **可替换**：换模型只改配置，不改业务代码；
2. **可验证**：改提示词/换模型后，能用一组固定用例判断「变好还是变坏」；
3. **可维护**：work/marketing 的每条业务 AI 调用都能回答「用了哪个模型、花了多少 token、记在哪」。问答/工具本轮只保证调用结果对象可读，不落库。

**不覆盖**：大肥鱼（§0.3、§五“不做什么”）与自签 isolated 插件（B 方向，未来需要时再补）。

### 0.2 现状判断（三个事实）

**事实 1：调用入口已经统一，且是网关强制的。**

网关 `/v1/chat/completions` 只接受 `openclaw` 或 `openclaw/<agentId>`。直接写 provider 模型名（如 `umiclaw-deepseek/deepseek-flash`）会被 400 拒绝：

```
{"error":{"message":"Invalid `model`. Use `openclaw` or `openclaw/<agentId>`.","type":"invalid_request_error"}}
```

所以「一个入口」不需要再规划，也不需要 Runtime Registry / Capability Registry。

**事实 2：断的是「事后记录」，不是「调用」。**

模型返回的 `usage`（token 用量）与 `model`（模型标识）在链路上被丢掉两处，另有流式请求没要 usage：

```
业务（工作问答 / 日报 / 内容生成 / 营销顾问）
   ↓ ① 插件适配器：usage 写死 null，stream 的 model 也写死 null
openclawService（宿主服务层）
   ↓ ② 服务层：chat 只返回 { text, model }；stream 只返回 { text, chunks, aborted }
gatewayClient（网关客户端）
   ↓ ③ 流式请求体没要 usage（缺 stream_options.include_usage）
OpenClaw 网关
   ↑ 实测：非流式一直返回 usage；流式加参数就返回
```

**事实 3：该有的地基已经有了，只是没接上。**

- 营销 `endGeneration` 已支持 `inputTokens/outputTokens/model`，`content_run_step` 也已有对应列；
- `gatewayClient.consumeSse` 早已解析 `frame.usage` 与 `frame.model`；
- 评测工具 `tools/eval` 已有 golden（立项时 60 条：工作问答 15 / 日报周报 15 / 知识库 20 / 拒答 10；Phase 2 扩充为 **66 条**，新增内容生成/营销顾问各 3）、规则打分、`--fail-under` 门槛。

结论：这不是「缺架构」，是「缺接线 + 缺验证」。

### 0.3 非目标（v1.1）

- 不新建 TaskService / RunService；
- 不新建 Runtime Registry / Capability Registry / 多 Runtime Adapter；
- 不做 usage 明细表、成本账单、token 配额重算；
- 不做工具级事件采集（SSE 里没有 tool_calls）；
- 不做同步（阻塞式）审批闸门；
- 不改大肥鱼的估算配额语义；
- **不接 isolated / 自签插件 usage，不改 `plugin-sdk/src/public.ts`**（B 方向的口子保留，但本轮不接消费方）；
- 不把 **live eval** 放进 `npm run accept`；accept 里的 `eval.accept` 只跑 mock 自检（缺 python 时显式跳过，不连网关）。

---

## 一、四条原则

**P1：OpenClaw 是运行状态的权威，Umi 是业务观测与评测的权威。**
会话、运行、审批、模型配置归 OpenClaw；业务记录、统计、评测归 Umi。两边不互相复制。

**P2：不为「统一」新造一层。**
已有 `content_run`、报告 generation、`plugin_kv` 能装的东西就往里装。任何新中间层必须证明「不建就做不了」。

**P3：每个阶段必须有机器能跑的门槛。**
没有断言、没有探针、没有门槛的阶段不算完成。

**P4：Usage 从网关到业务记录必须可追踪。**
每一层都要保留上游的 `model/usage`；无法提供时必须显式标记 `source:'unknown'` 或记录缺失原因，**禁止静默写死 `null`**。这条由 Phase 1 的断言锁住。

---

## 二、责任边界

| 能力 | 权威来源 | Umi 做什么 | Umi 不做什么 |
| --- | --- | --- | --- |
| 模型配置 | `openclaw.json`（`configManager` 编辑、`syncOpenClawConfig` 落盘） | 编辑界面、同步、校验 | 不另建 provider 注册表 |
| 会话 / 运行状态 | OpenClaw sessions | 只读映射、展示 | 不建第二套 run 表 |
| Token 用量 | 网关响应里的 `usage` | 采集、写业务记录 | 不做账单、不做配额重算 |
| 审批 | OpenClaw approvals（`umi-approval`） | 只读转发、手动操作 | 不做同步阻塞式审批 |
| 评测 | Umi 自己 | golden 集 + 门槛 + 报告 | live eval 不塞进 `npm run accept`（accept 只跑 mock 自检） |

### 2.1 Usage 数据流转表

| 层级 | 责任 | 必须保留的数据 |
| --- | --- | --- |
| OpenClaw Gateway | 返回真实调用信息 | `model`、`usage`（含 `cached_tokens` 等原始字段） |
| `gatewayClient` | 组装请求 / 解析 SSE 与非流式响应 | 原始 `usage`、`model`；流式请求的 `stream_options` |
| `openclawService` | 透传 | `usage`、`model`；上游没有时保留 `null`（`source:'unknown'` 由适配器 `fromGatewayUsage` 标） |
| 插件适配器 | 标准化 | `AiUsage`（`source/scope/complete`，见 §3.1） |
| 业务模块 | 落原有业务记录 | 已有字段支持多少落多少：营销 `content_run_step` 落 tokens/model；日报 `generation_context` 落完整 `AiUsage` |
| Eval | 收集评测结果 | 输入、输出、usage、耗时、错误、prompt 快照 |

**硬规则**：任一环节无法提供 usage 时，必须在结果对象或日志里标清缺失原因（如 `aborted-before-usage`、`gateway-no-usage`、`isolated-not-wired`），不得静默置空。

---

## 三、路线图

### 3.1 Phase 1：把线接通（预计 2–3 天，含审查）

**目标：** work/marketing 的每次业务 AI 调用结束后，调用结果或已有业务记录中都能拿到真实 `model` 与 `usage`；问答/工具本轮只保证结果对象可读、不落库；**不新增通用 usage 表**。

| 工作包 | 做什么 | 改动点 | 验收 |
| --- | --- | --- | --- |
| P1-0 | 可复跑网关探针：非流式、流式无参数、流式含 `include_usage` 三组 | `scripts/probe-gateway-usage.mjs`（零依赖、手动跑、不进 accept） | 输出 JSON；usage 非零 / 参数生效与否可见 |
| P1-1 | 流式请求体加 `stream_options: { include_usage: true }` | `electron/main/gatewayClient.ts` 的 `buildChatBody` | `test/gateway.accept.mjs` G6：请求体含该字段 |
| P1-2 | 网关 400 且明确提及该参数时，去掉字段重试一次并记日志；首次确认不支持后记住，后续直接不带 | 同上（仅 `stream: true`、仅 400、未出 token） | 新断言：400 回退成功；超时/断连/流中错误不重试 |
| P1-3 | 统一内部 Usage 结构 + 纯函数标准化 | 新增 `electron/main/services/aiUsage.ts`；经 `@umi/plugin-sdk/official-gateway` 暴露给官方插件 | 新增 `test/ai-usage.accept.mjs`；套件数 132→133，同步 AGENTS/README/PROGRESS 计数 |
| P1-4 | 契约加可选字段：`chat` 结果 `usage?`；`stream` 结果 `usage? / model?` | `electron/main/kernel/services.ts` | 三项 typecheck 0 错；isolated 不传也不炸 |
| P1-5 | 服务层透传 usage/model | `electron/main/services/openclawService.ts`（`chat` / `stream`） | 本计划 G5：结果对象含 usage |
| P1-6 | 两个插件适配器删掉写死的 `usage:null`；stream 补 `ms`（现在恒 0） | `plugins/work/main.ts`、`plugins/marketing/gatewayAdapter.ts` | 同上（本计划 G5）+ 类型检查 |
| P1-7 | 营销生成收敛时传 tokens/model；日报 generation 增加 usage | `plugins/marketing/main/ipc/content.ts`、`plugins/work/domain/reportManager.ts`（JSON 附加，不改表） | 真机探针：`content_run_step` 与 `generation_context` 有非零值 |
| P1-8 | 修正「usage 恒为 0」的过期注释 | `electron/main/services/gateway/types.ts:23` | 注释与实测一致 |

**P1-2 的重试边界（硬约束）：**

- 只允许 **HTTP 400** 且响应 message 明确提及 `stream_options` / `include_usage` 时降级；
- 此时请求尚未进入执行阶段、未产出任何 token，重试不会重复扣费或重复工具副作用；
- **超时、连接中断、流中错误、已经收到首个 token 一律不重试**；
- 每个进程只记录一次「不支持」并走后续无参数路径；fallback 日志只打一次，不刷屏。

**P1-3 的 `AiUsage`（内部结构，不是平台组件）：**

```ts
export interface AiUsage {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  model: string | null          // 路由 id（openclaw/<agentId>），不是上游真实模型
  source: 'stream-final-turn' | 'non-stream-response' | 'unknown'
  scope: 'single-model-turn' | 'agent-run' | 'unknown'
  complete: boolean             // 默认 false：尚不能证明覆盖整个 Agent 任务
  raw?: Record<string, unknown> // 保留 cached_tokens 等原始字段
}
```

- 只做纯函数 `fromGatewayUsage(raw, { source, model })`，不 import electron、不新建表、不新增 IPC；
- Phase 1 所有记录 `scope:'single-model-turn'`、`complete:false`；`agent-run` 只在 Phase 3 口径确认后出现；
- 营销 `content_run_step` 只落已有三列（tokens/model），不新增列；日报 `generation_context` 是 JSON 列，落完整 `AiUsage`。

**产出：**

- 日报：`generation_context.model` 从 null 变为真实值，并多一个 `usage` 块（含 `source/scope/complete`）；
- 营销：`content_run_step` 的 `input_tokens / output_tokens / model` 有值；
- 问答/工具：结果对象里可拿到 usage（本轮不落库）；
- 探针：三组结果可复跑、可留档。

**门槛（全绿才算完成）：**

1. `npm run typecheck:node` / `typecheck:web` / `typecheck:vue` 0 错；
2. `npm run accept` 全绿（含改后的 G6、新增 400 回退断言、`ai-usage` 套件）；
3. 真机探针：非流式 + 流式各一次，usage 非零、model 可读；
4. 回滚可控：常量开关恢复旧请求体。

**提交拆分（每批独立对抗审查，scope 冻结见 AGENTS §12.5）：**

1. `docs(5.0): AI 能力计划 v1.1`
2. `feat(5.0): 网关 usage 探针 + 流式 include_usage + 400 回退`（P1-0/P1-1/P1-2 + G6）
3. `feat(5.0): AiUsage 结构与契约透传`（P1-3/P1-4/P1-5 + ai-usage 套件）
4. `feat(5.0): 适配器与业务记录落 usage`（P1-6/P1-7）
5. `chore(5.0): 修正 usage 过期注释`（P1-8）

### 3.2 Phase 2：可验证（✅ 已收口 2026-12-03，见 PROGRESS 增量 82）

**目标：** 换模型 / 改提示词后，10 分钟内知道「变好还是变坏」。

| 工作包 | 做什么 | 验收 | 实现状态（实测） |
| --- | --- | --- | --- |
| P2-0 | 业务提示词快照：导出 work/marketing 真实 prompt 构建函数为带 sha256 的 JSON；eval 用 `--prompts` 加载 | 改一处业务 prompt → 快照 hash 变、报告可见 | ✅ 已落地：`tools/eval/prompts/`（19 条）+ `export-prompts.mjs`（esbuild bundle 真实函数、`--check` 逐字节比对）+ `test/prompt-snapshot.accept.mjs`（5 check）。`--prompts` 已接入 run.py 并写报告 hash |
| P2-1 | live 档：复用现有 `--provider openai`，指向本机网关、固定 agent、温度 0；不新增依赖 | 一条命令跑完 golden 并出报告 | ✅ 已落地：run.py 新增 `--gateway`/`--gateway-port`，端口以实际启动为准（ASCII 1–65535 校验），token 强制 App 内置值、model 默认 `openclaw/main`；真机 3213 跑通（延迟 5–20s） |
| P2-2 | 补内容生成、营销顾问各 ≥3 条；现有 60 条保留 | 用例能被校验器加载 | ✅ 已落地：golden 60→66，类别 4→6；`eval.accept` E1 收紧为 ≥66 条 / ≥6 类 |
| P2-3 | 分层门槛 + 基线对比：严重幻觉/事实错误/该拒答未拒不得高于基线；完成率不低于基线；超长、usage 缺失单列；候选模型对比当前生产模型 | 故意改坏提示词 → 门槛变红；`diff.md` 可读 | ✅ 已落地：`--baseline` + 分层（严重层 forbidden_hit/refuse_missed、质量层 missing_point/copied_source/cite_issue、债务层 too_long/usage_missing）；硬门槛含**数据集指纹与用例数一致**；违例 exit 1 并写 `diff.md`；E9/E10/E11 覆盖 |
| P2-4 | 报告补 prompt/KB/agent hash、原始输出（`runs` 已有）；`env.json` 记录环境 | 同一 golden 两次运行可解释差异 | ✅ 已落地：每次评测写 `env.json`（git/dataset/prompt hash/provider/model/温度 0/stream/runs/limit/python/platform/gateway，**不含任何密钥**）；多轮保留每轮原始输出；E12 覆盖 |

**规模口径：**

- 现有 60 条是基线；Phase 2 已新增内容生成、营销顾问各 3 条（共 66 条，四流覆盖率补齐）；
- 这套规模只算 **Smoke Eval**，用于验证生产调用链和评测工具；
- 要支撑正式模型切换，需要每类 10–20 条的 **Regression Eval**，属后续迭代，不作为 Phase 2 出口；
- 文档与报告必须写明：Smoke 规模（66 条）的结果不足以支持模型切换决策。

**可复现要求：**

- 固定 prompt 快照 hash（`--prompts`）、知识库/数据集指纹（report 内 `dataset_sha256`）、agent 配置、模型版本、温度、评测环境（`env.json`）；
- 回归评测 `--runs 3`，保留每次原始输出（report.json 的 `attempts[]`）；
- 温度 0 不等于完全确定，单轮结果不单独作结论。

**边界：** live eval 只手动/定时跑，不进 `npm run accept`；accept 里的 `eval.accept` 只跑 mock 自检（零网关、缺 python 显式跳过）。

**已登记的实测回归与修法：** P2-2 扩 golden 后，`test/lab.accept.mjs` 与 `services/lab/test_lab_core.py` 的「恰好 60 条」硬断言变红（全量 accept 在 lab 中止）→ 改为「≥60 且当前 66」/「≥60」，后续扩充不再误伤（提交 `295bd1e`）。

**怎么跑（本机自测，均零外部依赖或只打本机网关）：**

```powershell
# P2-0 快照：生成 / 漂移检查（改任一业务 prompt 后 --check 会红）
node tools/eval/export-prompts.mjs
node tools/eval/export-prompts.mjs --check

# 离线（mock，不调模型）：66 条全过 + 分层/基线/env
python tools/eval/run.py --provider mock --prompts tools/eval/prompts/prompt-snapshot.json --out data/tmp/eval-mock

# live（打本机网关，端口以实际启动为准；默认 agent=openclaw/main、温度 0）
python tools/eval/run.py --provider openai --gateway --gateway-port 3213 --prompts tools/eval/prompts/prompt-snapshot.json --out data/tmp/eval-live

# 基线对比（严重层/成功率/数据集/用例数任一违例即 exit 1，写 diff.md）
python tools/eval/run.py --provider mock --baseline data/tmp/eval-mock/report.json --out data/tmp/eval-diff

# 相关验收
node test/prompt-snapshot.accept.mjs   # 5 check
node test/eval.accept.mjs              # 12 check
```

### 3.4 模型用量观测（Phase 2.5 → Phase 2.6）— 2.5 已收口 2026-12-03；2.6 重构 2026-12-13

**为什么在 2.6 重做（2026-12-13 用户反馈 + 本机实数据）**
- 2.5 用 `openclaw sessions list` 的会话累计 `totalTokens` 按 `updatedAt` 归日：后台会话（心跳/定时任务）的 `updatedAt` 与 `transcript_updated_at` 不同步，当天的消耗仍挂在昨天，控制台「今天」漏掉大头；且会话累计不能拆到小时，单日只能画一根柱。
- 2.5 的 `sessions list` 的 `totalTokens` 实测是「最后一次调用的 context 快照」而非会话累计（心跳 122,455 = 18:07 单次 ctx，而当天 25 次累计 2,623,565），旧卡片 1 天口径只显示 56.5 万、同刻真实 500 万+。
- 2.6 改为只读本地 agent 库 `transcript_events.message.usage` 的**逐调用**用量，按窗口分桶（同日 hour / 跨日 day），一次取数同时产出 model/plugin 两维度；缓存默认 30 分钟且用户可选 5/15/30/60 分钟。
- 两个已踩的存储坑： transcript 同一行可能是 `event_json` 明文或仅存 `event_zstd`（zstd 压缩），**两种都要读**（只读明文漏今天约 17%、30 天约 13% token）；逐调用真实模型在 `message.model`，不能用会话级 `session_windows.model` 代替（同一会话会切模型：旧实现按明文口径 30 天约 31.6% token 归错，补全 zstd 后全量口径约 28.9%）。

**2.5 历史实现（已不再使用，保留供回溯）**
- 后端 `sessions list` CLI + 5 分钟缓存 + 单飞 + 失败降级；UI 按天堆叠柱；冷启动修复 `5bee5f7`（ready 门禁/60s 超时/重试 1 次/prewarm）；验收 `test/session-usage.accept.mjs` 23 check，真机首调 18.8s、二调命中缓存；计数 133→134。


> 定位（2.5 原文，2.6 已改为逐调用口径）：把原 Phase 3 的「会话对账研究」中**只读、可观测**的部分前置；**不做阈值告警、不做账单、不写第二套表**。2.6 起数据权威改为本地 agent 库的逐调用 usage，Umi 只做只读映射、分桶聚合与展示。
> 触发依据（2026-12-03 本机真实样本，`openclaw sessions list --json --all-agents --limit all`，OpenClaw 2026.11.13，端口 3213）：243 个会话；冷查询 **13.89s**（热查询另计）；顶层为 `{ sessions, totalCount, hasMore, ... }`；12 条会话 `totalTokens` 为 `null`（`inputTokens` 字段缺失）；真实模型 3 个（`deepseek-v4.1-flash-economy`×207、`ark-code-latest`×35、`deepseek-v4.1-flash`×1）。

#### 3.4.1 统计口径（硬约束，必须在 UI 文案与本节写清）

1. **逐调用累加，不是会话累计**：`totalTokens = input + cacheRead + output`，来自每次模型返回的 usage；不读 `contextUsage.promptTokens`（逐调用口径下它与 `input+cacheRead` 等价，统一用三字段，不依赖上游永远保持这个等价关系），也不用 sessions list 的会话累计值。
2. **两种转录存储都要读**：`transcript_events` 的同一行可能是 `event_json` 明文，也可能仅存 `event_zstd`（zstd 压缩）；只读明文会漏今天约 17%、30 天约 13% 的真实调用。
3. **逐调用模型**：按模型维度用 `message.model`；只有它缺失时才回落 `session_windows.model`，禁止直接用会话当前模型（同一会话会切模型）。
4. **按消息落库时刻分桶**：day 用本地自然日 `YYYY-MM-DD`；hour 用本地时段 `YYYY-MM-DDTHH`。同一自然日窗口用 hour（最多 24 根柱），跨日窗口用 day。
5. **窗口**：`days` 与自定义区间二选一，统一 ≤30 天；`days=N` = 含今天的最近 N 个本地自然日（起点为今天-(N-1) 的 0 点，终点 now）。
6. **不做 Images / 不做成本账单**：只统计 token 文本用量；套餐成本显示 $0 不代表零消耗。
7. **空 usage 行**：没有 `message.usage.input` 的事件不算调用（跳过），不伪造 0；非有限/负数 token 按 0 防御；usage 三字段全 0 的注入型消息（delivery-mirror 等）不是模型调用，不计 `callCount`。
8. **只读**：只读 agent SQLite（WAL，`readOnly: true`，独立子进程），不写 OpenClaw、不建表、不写业务库。

#### 3.4.2 Phase 2.6：取数、缓存、聚合、IPC、卡片

**取数服务 `electron/main/services/sessionUsage.ts`（只读本地 agent 库）：**

- 用 `execFile` 起随包便携 Node（`configManager.getNodePath()`）跑只读脚本（`-e` + 参数数组，不走 shell）：脚本枚举 `<configDir>/agents/<agent>/agent/openclaw-agent.sqlite`，`new DatabaseSync(path, { readOnly: true })` 打开，按 `created_at` 窗口参数化查询 `transcript_events`；含 usage 的行可能存 `event_json` 明文，也可能只存 `event_zstd`（zstd 压缩），两种都读（`zlib.zstdDecompressSync`）；`LEFT JOIN session_windows` 取 `session_key/display_name`，模型优先 `message.model`、缺失回落 `w.model`；只回传白名单小字段（at/agentId/sessionId/sessionKey/displayName/model/input/output/cacheRead）。usage 三字段全 0 的注入型消息跳过。
- `scanned` 只统计**成功打开**的库：全部打开失败 → `READ_FAILED`；一个库都没有 → `NO_AGENT_DB`；单个库失败只记 `failures` 不拖垮其它 agent，部分失败仍有数据时按成功返回（当前只写日志，不阻塞）。子进程超时 30s（本地库正常 <1s），stdout 上限 16MB。
- **缓存按窗口隔离 + 单飞 + 失败降级**：缓存键由 IPC 传——days 路径 `days:<n>:<start日>`（`endMs=now` 直接做键会永不命中、stale 不可达）、自定义区间 `startMs:endMs`；默认 TTL 30 分钟，单次请求可用 `maxAgeMs` 覆盖（夹紧到 [0,24h]），`refresh:true` 强制重读；同窗口并发合并为一次子进程；失败时同窗口有旧缓存回 `stale:true`（有缓存不再重试），无缓存回失败信封。
- **纯函数（不 import electron、不 spawn、可被 accept 直接 bundle 测）**：
  - `classifySessionKey(key)`（2.5b 的 5 桶 + `plugin:<id>`，不变）；
  - `normalizeUsageRow` / `parseReadOutput`（白名单、非法行丢弃、失败 code）；
  - `buildBucketKeys(startMs, endMs, bucket)`（连续桶，含无数据时段；用本地年月日时分构造下一天/小时，DST 安全）；
  - `aggregateSessionUsage(records, { startMs, endMs, bucket, model? })`：窗口过滤 → 时段分桶 → model/plugin 双维度分段；`totalTokens=input+cacheRead+output`，`callCount` 计调用数、`sessionCount` 按 sessionId 去重。
- 时间/数值防御：非有限/负数 token 按 0；非法 `at/sessionId` 行丢弃；窗口外记录过滤。

**IPC `usage:sessions:summary`（宿主通道，信封 `{ok,data}` / `{ok,error}`）：**

- 入参 `{ days?: number; startMs?: number; endMs?: number; bucket?: 'hour'|'day'; model?: string; maxAgeMs?: number; refresh?: boolean }`；
- `days`（1..30）与自定义区间二选一，自定义 >30 天 / 起止非法 / 未来点回 `VALIDATION_ERROR`；
- `bucket` 缺省按窗口是否同一自然日推导（同日 hour、跨日 day）；显式 hour 但跨日时回落 day；
- preload `window.api.usage.sessionsSummary(...)` 走统一 `call()` 解信封；失败码映射：`READ_TIMEOUT → OPENCLAW_TIMEOUT`，其余 `→ OPENCLAW_NOT_READY`。

**Dashboard 卡片「模型用量（按调用累计）」（`src/views/components/SessionUsageCard.vue`）：**

- 挂载即读本地库（**不再依赖网关 ready**）；一次响应含 model/plugin 两维度，切换「按模型/按插件」与模型下拉**纯本地**、不发 IPC；
- 范围：快捷 1/7/30 天 + 自定义起止（≤30 天客户端先拦截）；单日窗口按小时画 24 根柱（x 轴每 3 小时标一次），跨日按天堆叠柱；
- 缓存：默认 30 分钟；卡片提供「缓存 5/15/30/60 分钟」下拉（`localStorage: umi.sessionUsage.cacheMinutes`）；模块级内存缓存跨组件重挂载存活，重新进入先渲染缓存、过期才后台静默刷新（旧数据保留 + 「更新中…」）；「刷新」传 `refresh:true` 强制取数；
- 摘要行展示：调用次数、合计、缓存读（占比）、新输入、输出、会话数、更新时刻、stale 提示；tooltip 展示时段/调用数/缓存读/新输入/输出/合计/会话数；
- 零依赖手写 SVG，不引图表库；口径文案显式写「按调用累计 · 含缓存 · 非会话累计/非账单」；失败/加载/空三态可读，不用 `window.confirm/alert`。

**验收 `test/session-usage.accept.mjs`（重写，零 npm 依赖、bundle 真源码、不连网关、不读本机真实库）：**

- 用注入的 fake `run`（返回 `{code,stdout,stderr}`）覆盖：窗口参数透传、缓存命中不重复读、`maxAgeMs` 覆盖、`refresh` 强制读、单飞（并发 1 次）、失败无缓存回失败信封、失败有旧缓存回落 `stale:true`、`scanned=0` 两种语义（全失败 `READ_FAILED` / 无库 `NO_AGENT_DB`）、部分 agent 失败仍成功；
- **Z1 真 SQLite fixture**（对抗审查 P1-4 后补）：现造 `transcript_events`（event_json 明文 usage / 仅 event_zstd 压缩 usage / 无 usage / 坏 JSON / 全零注入消息）+ `session_windows`，真跑 `SESSION_USAGE_READ_SCRIPT`，断言压缩行被读到、`message.model` 优先、零用量过滤、缺 join 归 unknown；
- **days 路径缓存用例**（P1-3 后补）：同一 cacheKey、endMs 推进 60s 仍只读 1 次；越过 TTL 重读；失败回 stale；有缓存失败不重试、无缓存失败才重试；
- 纯函数：真实 key 分类、`buildBucketKeys` 的 day/hour 连续键与跨 0 点、本地时区（子进程 TZ=Asia/Shanghai 锁）、`totalTokens=input+cacheRead+output`（脏 `contextUsage.promptTokens` 不影响）、双维度、model 过滤、callCount/sessionCount 去重、窗口外过滤、NaN/负数防御；
- IPC：通道名、信封、`days` 越界/自定义 >30 天/未来点回 `VALIDATION_ERROR`、`maxAgeMs/refresh` 透传、失败码映射；
- 注册进 `scripts/run-all-accept.mjs` 的 `ACCEPT`（套件总数不变），同步 AGENTS.md / README.md 的计数断言（如有）。

#### 3.4.3 Phase 2.5b：会话 key 分类与「按模型/按插件」切换

**`classifySessionKey(key)` 桶（基于 2026-12-03 真实 243 个 key 归纳，未知永远可见、不静默丢弃）：**

| kind | 判据（按优先级，命中即归） | 真实样例 |
| --- | --- | --- |
| `plugin:<id>` | 键内含 `:conv:plugin:<id>:` 段（隔离第三方插件会话，`openclawService` 强制的命名空间） | （当前样本无，构造断言覆盖） |
| `work` | 含 `:conv:work:` 段 | `agent:main:openai-user:conv:work:report:daily:2026-12-03:...`、`...:conv:work:qa` |
| `marketing` | 含 `:conv:hot-cluster:` 段、或含 `hot-score-` 段（`hotScoreManager` 实际键是 `hot-score-<platform>-<uuid>` 连字符形态、非 `:conv:hot-score`），或 `:conv:<projectId>:...`（projectId 为 8-4-4-4-12 UUID，营销库 project 行的 id；hot-score 带 projectId 时也命中此 UUID 规则） | `...:conv:hot-cluster:<uuid>`、`...:conv:618b3b22-...:content-content-1-...`、`...:hot-score-xiaohongshu-...` |
| `character` | agentId 为 `feiyu`，或含 `:conv:fish:` 段（大肥鱼宿主模块） | `agent:feiyu:openai-user:conv:fish:daily-memory:2026-12-02`、`agent:feiyu:openai:<uuid>`、`agent:feiyu:main` |
| `host` | agentId `main` 且无业务 `conv:` 段（dashboard/cron/主 agent 直连/e2e 调试等宿主自身流量） | `agent:main:dashboard:<uuid>`、`agent:main:cron:<uuid>`、`agent:main:main`、`agent:main:explicit:<uuid>` |
| `unknown` | 以上都不命中（**桶在 UI 可见**，并保留原始 key 前缀便于发现新形态） | 未来新 agent / 新渠道 |

- 判据只依赖键的**段结构与形状**（UUID 用正则，不硬编码本机 projectId），换数据目录/换项目仍成立；分类函数纯、无副作用，对非字符串/空串回 `unknown`。
- **UI 切换「按模型 / 按插件」**：按模型 = 段为真实模型名；按插件 = 段为上表 6 行分类（5 个具名桶 work/marketing/character/host/unknown + `plugin:<id>` 动态族，后者展开到具体插件 id）。**未知桶始终显示**（含会话数与 token），不藏进「其它」。
- 验收用**真实 key 做分类断言**：从 2026-12-03 样本摘出的真实键（feiyu openai/openai-user/qqbot、main dashboard/cron/openai-user:conv:work/hot-cluster/UUID project、e2e-* 等）逐一定性；`plugin:<id>` 与若干未知形态用构造键补足；并断言「243 真实样本分类后无丢失（各桶会话数之和 = 输入条数，含 unknown 与空 tokens）」。

#### 3.4.4 Phase 2.6 门槛与边界

- G1 三项 typecheck 0 错；`session-usage` 套件（重写后）全绿；`check:boundary` 只准降不准升；`npm run build` 通过；批次收口跑全量 accept（套件数不变）。
- 口径门槛：`totalTokens = input + cacheRead + output`（逐调用），`contextUsage.promptTokens` 不参与；`event_json` / `event_zstd` 两种存储都要读；模型维度用逐调用 `message.model`；单日 hour 分桶、跨日 day 分桶；同一会话多次调用 `sessionCount` 只算 1。
- 体验门槛：默认缓存 30 分钟、用户可选 5/15/30/60；切换维度/模型不发 IPC；重新进入有缓存时不闪 loading。
- 只读：不写 OpenClaw、不写业务库、不新增状态表；缓存只在主进程内存（另加渲染端模块缓存），重启即失。
- 不做：阈值/告警、成本账单、配额重算、Images、与 Phase 1 `AiUsage` 的自动对账（口径不同，对账仍留 Phase 3 研究）。
- 审查：按 AGENTS §12.5 冻结 scope 送独立对抗审查；取数（只读库/缓存/spawn 子进程）属运行时改动，走完整对抗审查（含变异），文档与纯断言走轻量核对。

### 3.5 Phase 3：可维护（按需，不承诺版本）

候选动作，先不做：

- **会话对账研究**：对比 OpenClaw 会话累计 tokens 与 Umi 记录；先确认会话统计是否含多轮模型调用、工具期间请求、重试、未完成调用、统计周期，口径一致后再谈是否设阈值。**v1.1 删除原 20% 告警阈值；v1.2 已把只读的会话用量观测前置为 Phase 2.5（§3.4），Phase 3 只剩「两侧口径对齐后的对账/阈值研究」，不重复做展示。**
- 审批面板懒加载 + 列表超时从 20s 提到 40s（实测冷启 25.2s，现超时偏小）；
- 大肥鱼可选：真实 usage 另存一份「实际成本」，不动现有估算配额。

---

## 四、验收门槛汇总

| # | 门槛 | 命令 / 判据 | 适用阶段 |
| --- | --- | --- | --- |
| G1 | 类型零错 | `npm run typecheck:node; npm run typecheck:web; npm run typecheck:vue` | 1 / 2 |
| G2 | 验收全绿 | `npm run accept` | 1 |
| G3 | 边界门禁 | `npm run check:boundary`（只准降不准升） | 1 / 2 |
| G4 | 请求带 usage 参数 | `test/gateway.accept.mjs` 的 G6 断言读 fake 网关记录的请求体（套件内编号，不是本表 G4） | 1 |
| G5 | usage 非零透传 | `test/gateway.accept.mjs` 的 G6 + 服务层断言结果对象含 usage | 1 |
| G6 | 记录落库可见 | 真机探针后查 `content_run_step` / `generation_context` | 1 |
| G7 | 评测门槛会红 | 改坏一条提示词后 `npm run eval -- --fail-under <基线>`（`--` 必须加，否则 npm 吞参数）退出码 1 | 2 |
| G8 | 回退不越界 | 非 400 / 超时 / 断连 / 已出 token 均不得触发降级重试 | 1 |
| G9 | 缺失有原因 | 上游无 usage 时结果/日志带 `source:'unknown'` 或缺失原因，不得静默 null | 1 |
| G10 | 用量观测只读且降级 | `session-usage` 套件：默认 30 分钟窗口级缓存（days 路径稳定 key）+ `maxAgeMs`/`refresh` + 单飞（并发 1 次读取）+ 失败降级（无缓存失败信封 / 有旧缓存 `stale:true`）；范围 ≤30 天越界回 `VALIDATION_ERROR`；`totalTokens=input+cacheRead+output`、`event_zstd` 压缩行与 `message.model` 有真库 fixture 覆盖、双维度、sessionCount 去重 | 2.6 |

---

## 五、不做什么（附理由）

| 不做 | 理由 |
| --- | --- |
| 新建 TaskService / RunService | OpenClaw 已覆盖会话与运行；再建就是第二真相源 |
| Runtime Registry / Capability Registry | 入口已被网关强制唯一，没有第二个 runtime 要管 |
| usage 明细表 / 成本账单 | 当前所有 provider 成本配置均为 0，账单无意义 |
| 工具级事件采集 | 实测 SSE 只有 text/usage 帧，没有 tool_calls；只能事后导出轨迹 |
| 行内同步审批 | 冷启 25.2s、热启 6.2s，同步不可用；`umi-approval` 默认未启用 |
| 改大肥鱼配额算法 | 真实 prompt 每次约 1.7 万 token，阈值 10 万约 6 次即告警，属产品行为变更 |
| 接 isolated / 自签插件 usage | 当前没有自签插件消费方；`public.ts` 先不加字段，避免死契约（B 方向未来再补） |

---

## 六、风险与口径

### 6.1 usage 的语义

- `prompt_tokens` 包含 agent 系统提示、工具定义与记忆检索，**不是用户输入长度**；只能当「这次调用花了多少」。
- 工具型任务会跑多轮模型调用，但 chat completions 的 usage 帧只反映**末轮**（非流式样例 completion=2；工具任务终稿仅 34 字，说明模型跑了工具但 usage 只覆盖末轮）。因此记录必须标 `source: 'stream-final-turn'`、`scope: 'single-model-turn'`、`complete: false`，**不得对外称「整轮成本」**。
- 逐调用成本以本地 agent 库 `transcript_events.message.usage` 的 `input/cacheRead/output` 逐次累加为准（Phase 2.6 起，控制台卡片同口径）；`sessions list` 的会话累计 `totalTokens` 只代表会话最后一次的上下文/累计快照，不能当「今天花了多少」。两者对账属 Phase 3，不进交互链路。
- 非流式响应同样只代表单次模型调用，标 `source: 'non-stream-response'`。

### 6.2 模型标识

- 网关回显的 `model` 是**路由 id**（`openclaw/feiyu`），不是上游真实模型（`ark-code-latest`）。
- 真实模型只在 sessions JSON 的 `model` 字段里。需要真实模型时走会话对账，不从 chat 响应推断。

### 6.3 兼容性

- `stream_options.include_usage` 是 OpenAI 兼容参数，但需网关版本支持；测试版本 2026.11.13 支持。
- 旧版本或不识别的网关可能 400；P1-2 的回退保证「最坏退回旧行为」，不会阻塞生成。
- 重试只允许在「HTTP 400 + 参数不兼容 + 未出 token」时发生；超时/断连/流中错误不重试，避免重复执行与重复扣费。

### 6.4 可复现性

- Phase 2 的报告必须记录：prompt 快照 hash、知识库快照 hash、agent 配置、模型版本、温度、runs、git、数据集 hash。
- 温度 0 不等于确定；回归评测至少 3 轮，flaky 单独计数。

### 6.5 成本估算口径

- `tools/eval/pricing.json` 按模型名估价；本机网关回显的是路由 id（`openclaw/<agent>`），对不上真实上游模型时成本估算不可信。
- 因此 Phase 2 **不把成本作为硬门槛**，只报告 token 与延迟；等真实模型映射明确后再定预算。

---

## 七、附录 A：运行时探针证据（2026-12-03，真实网关）

| 探针 | 结果 |
| --- | --- |
| 非流式 `openclaw/feiyu` | 200，14.8s，`usage={prompt:17257, completion:2, total:17259}`，`model=openclaw/feiyu` |
| 流式（无参数） | 200，4 个 data 帧，`usageHits=0` |
| 流式（含 include_usage） | 200，5 个 data 帧；finish 后单独一帧 `choices:[]` + `usage={17260,2,17262, cached_tokens:16384}` |
| 工具任务 `openclaw/main` | 200，7 帧，只有 text 增量 + usage；终稿 34 字为 AGENTS.md 第一行，证明工具已执行但事件不可见 |
| 直连 provider 模型名 | 400：`Invalid model. Use openclaw or openclaw/<agentId>` |
| `approvals pending --json` | 冷启 25,215ms / 热启 6,191ms；`plugins.load.paths` 含插件、entry 存在、`enabled=false` |
| `sessions list --json` | 含 `inputTokens/outputTokens/totalTokens/model/modelProvider/usageReport`；key 形如 `agent:feiyu:openai-user:conv:fish:daily-memory:2026-12-02` |
| `sessions list --json --all-agents --limit all`（v1.2 复测） | 顶层 `{ sessions, totalCount, hasMore }`；243 会话；冷查询 **13.89s**；12 条 `totalTokens=null`（无 inputTokens 字段）；模型 `deepseek-v4.1-flash-economy`×207 / `ark-code-latest`×35 / `deepseek-v4.1-flash`×1；样例 `totalTokens=17269` 而 input+output=885（差额=上下文/缓存，证实会话累计口径）；key 前缀仅 `agent:feiyu`(164)/`agent:main`(79)，业务域在内部 `:conv:` 段 |

> 上表是 2026-12-03 本机实测记录。Phase 1 起由 `scripts/probe-gateway-usage.mjs`（P1-0）可复跑，输出 JSON 留档到 `data/tmp/`（该目录已被 `.gitignore` 忽略，不入库）。

## 八、附录 B：代码证据

| 事实 | 位置 |
| --- | --- |
| 服务层 chat 只丢 usage；stream 丢 usage/model | `electron/main/services/openclawService.ts:211`、`:238-242` |
| 请求体无 stream_options | `electron/main/gatewayClient.ts:1061-1090` |
| SSE 已解析 usage/model | `electron/main/gatewayClient.ts:1305-1306` |
| 过期注释「usage 恒为 0」 | `electron/main/services/gateway/types.ts:23` |
| OpenClaw 契约类型 | `electron/main/kernel/services.ts:98-114` |
| 第三方 SDK 流 handle 类型 | `plugin-sdk/src/public.ts:53-65`（本轮不改） |
| 插件适配器写死 null | `plugins/work/main.ts:32-64`、`plugins/marketing/gatewayAdapter.ts:9-40` |
| 营销 endGeneration 已支持 tokens/model | `plugins/marketing/domain/contentRun.ts:591-619` |
| content_run_step 已有 token 列 | `plugins/marketing/migrations/003_run.sql:30-38` |
| 生成收敛未传 tokens | `plugins/marketing/main/ipc/content.ts:179-195` |
| 日报 generation 只有 model | `plugins/work/domain/reportManager.ts:275-291` |
| generation_context 是 JSON 列（可用附加字段） | `plugins/work/migrations/001_init.sql:53` |
| G6 现断言「usage 全 0」 | `test/gateway.accept.mjs:512`、`:530` |
| 隔离流 result 元数据断言 | `test/plugin-openclaw-stream.accept.mjs:56`（S1 起点 :49） |
| 评测工具已存在 | `tools/eval/run.py`、`tools/eval/golden/golden-v1.jsonl`（60 条）、`package.json` 的 `eval` script |
| 新增文件（Phase 1，已落地） | `scripts/probe-gateway-usage.mjs`、`electron/main/services/aiUsage.ts`、`test/ai-usage.accept.mjs` |
| 新增文件（Phase 2.5，已落地） | `electron/main/services/sessionUsage.ts`、`electron/main/ipc/host/sessionUsage.ts`、`test/session-usage.accept.mjs`；另改 `electron/preload/index.ts`、`electron/main/index.ts`、`src/views/Dashboard.vue` 与计数文档 |
| Phase 2.6 改动（2026-12-13） | 重写 `electron/main/services/sessionUsage.ts`（只读 agent 库逐调用 usage、窗口级缓存/单飞/降级、hour/day 双维度聚合）、`electron/main/ipc/host/sessionUsage.ts`（`bucket/maxAgeMs/refresh`）、`electron/main/startup/sessionUsage.ts`（去 port/prewarm）、`electron/preload/index.ts`（`SessionUsageSummaryView` 新形状）、`src/views/components/SessionUsageCard.vue`（按调用累计、小时/天柱、缓存下拉、本地维度切换）、`src/views/Dashboard.vue`（去 ready prop）；重写 `test/session-usage.accept.mjs`、更新 `test/ui.accept.mjs` U44/U45 |

## 九、附录 C：术语

| 术语 | 含义 |
| --- | --- |
| usage | 模型返回的 token 用量（prompt / completion / total） |
| model（路由 id） | `openclaw/<agentId>`，表示走哪个 agent |
| model（真实模型） | 上游实际模型名，只在会话 JSON 中 |
| AiUsage | 内部统一结构：input/output/total + model + source/scope/complete |
| source | usage 来自哪条调用路径：`stream-final-turn` / `non-stream-response` / `unknown` |
| scope | 统计范围：`single-model-turn`（单次模型调用）/ `agent-run`（整轮 Agent，Phase 3 才可能有） |
| complete | 是否能证明覆盖整个 Agent 任务；Phase 1 恒为 false |
| run | 一次业务生成任务（日报一次生成、内容一轮三角度） |
| trace | 运行与会话的对应关系；靠 conversationKey 映射，不新建表 |
| golden 集 | 固定输入 + 期望规则的评测用例集合 |
| Smoke / Regression | Smoke 验证链路；Regression 支撑模型/提示词决策，规模 ≥10–20 条/流 |
| 会话累计用量 | OpenClaw session 的 `totalTokens`（会话级累计快照，按 `updatedAt` 归日）；2.6 起只作对账参考，不再用于控制台「今天用了多少」 |
| 空 tokens 桶 | `totalTokens` 缺失（null/非有限数）的会话单列，不计入 token 合计但保留会话数 |
| SessionKeyKind | `classifySessionKey` 的归类：`work`/`marketing`/`character`/`plugin:<id>`/`host`/`unknown` |
