# Umi Claw 5.x AI 能力计划（PLAN-5.0-AI-CAPABILITY v1.1）

> 状态：决策文档 v1.1（2026-12-03 冻结候选）｜实现状态：整体未开工；Phase 1 已启动（代码另行提交）｜定位：5.x AI 能力「可替换、可验证、可维护」的路线图与工作包拆解
> 关系：`PLAN-5.0-EXTENSIBILITY.md` 管第三方插件方向；本文件管 AI 调用、用量观测与评测。架构边界仍以 `PLAN-4.0.md` 为准。
> 决策输入：2026-12-03 真实网关运行时探针（OpenClaw 2026.11.13，端口 3213）+ 全仓静态审计（基线 `3e153b0`，`release/5.0`）+ 独立评审（建议通过、修改后冻结）。
> v1.1 修订（2026-12-03）：目标口径收窄到 work/marketing；重试只允许 400 且未出 token；新增 Usage 流转表与内部 `AiUsage`；Phase 2 明确 Smoke/Regression 与分层门槛；Phase 3 删除 20% 阈值；探针脚本可复跑。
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
- 评测工具 `tools/eval` 已有 60 条 golden（工作问答 15 / 日报周报 15 / 知识库 20 / 拒答 10）、规则打分、`--fail-under` 门槛。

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

### 3.2 Phase 2：可验证（预计 4–6 天，Phase 1 收口后再决策是否开工）

**目标：** 换模型 / 改提示词后，10 分钟内知道「变好还是变坏」。

| 工作包 | 做什么 | 验收 |
| --- | --- | --- |
| P2-0 | 业务提示词快照：导出 work/marketing 真实 prompt 构建函数为带 sha256 的 JSON；eval 用 `--prompts` 加载 | 改一处业务 prompt → 快照 hash 变、报告可见 |
| P2-1 | live 档：复用现有 `--provider openai`，指向本机网关、固定 agent、温度 0；不新增依赖 | 一条命令跑完 golden 并出报告 |
| P2-2 | 补内容生成、营销顾问各 ≥3 条；现有 60 条保留 | 用例能被校验器加载 |
| P2-3 | 分层门槛 + 基线对比：严重幻觉/事实错误/该拒答未拒不得高于基线；完成率不低于基线；超长、usage 缺失单列；候选模型对比当前生产模型 | 故意改坏提示词 → 门槛变红；`diff.md` 可读 |
| P2-4 | 报告补 prompt/KB/agent hash、原始输出（`runs` 已有）；`env.json` 记录环境 | 同一 golden 两次运行可解释差异 |

**规模口径：**

- 现有 60 条是基线；Phase 2 新增内容生成、营销顾问各 ≥3 条（6 条即可补齐四流覆盖）；
- 这套规模只算 **Smoke Eval**，用于验证生产调用链和评测工具；
- 要支撑正式模型切换，需要每类 10–20 条的 **Regression Eval**，属后续迭代，不作为 Phase 2 出口；
- 文档与报告必须写明：Smoke 规模（现有 60 条基线 + 新增 6 条）的结果不足以支持模型切换决策。

**可复现要求：**

- 固定 prompt 快照 hash、知识库快照 hash、agent 配置、模型版本、温度、评测环境；
- 回归评测 `--runs 3`，保留每次原始输出；
- 温度 0 不等于完全确定，单轮结果不单独作结论。

**边界：** live eval 只手动/定时跑，不进 `npm run accept`；accept 里的 `eval.accept` 只跑 mock 自检（零网关、缺 python 显式跳过）。

### 3.3 Phase 3：可维护（按需，不承诺版本）

候选动作，先不做：

- **会话对账研究**：对比 OpenClaw 会话累计 tokens 与 Umi 记录；先确认会话统计是否含多轮模型调用、工具期间请求、重试、未完成调用、统计周期，口径一致后再谈是否设阈值。**v1.1 删除原 20% 告警阈值**；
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
- 整轮成本只能用 `openclaw sessions list --json` 的 `totalTokens` 前后差值做对账，属 Phase 3，不进交互链路（CLI 实测冷启 26s）。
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
| 新增文件（计划） | `scripts/probe-gateway-usage.mjs`、`electron/main/services/aiUsage.ts`、`test/ai-usage.accept.mjs` |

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
