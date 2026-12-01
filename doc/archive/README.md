# doc/archive —— 历史归档

> 只读目录：存放已被取代、但仍有决策参考价值的文档。**不要在新代码/新文档里把这里的路径当现行契约。**
> 现行规范/架构：`AGENTS.md`、`PLAN-3.0.md`（硬规则）、`PLAN-4.0.md`、`doc/PLAN-5.0-EXTENSIBILITY.md`、`doc/RUNBOOK-4.0.md`。
> 说明：归档文档正文里的相互引用与历史路径**保持原文**（它们记录的是当时的仓库状态），因此归档目录内的相对链接**不保证可点**；现行文档（AGENTS / README / PLAN-* / PROGRESS / RUNBOOK / 使用指南 / doc 下仍在原位的文档）中的引用已同步为 `doc/archive/...`。

## 已移入本目录

| 文件 | 原位置 | 归档原因 |
|---|---|---|
| `PLAN-FISH.md` | 根目录 | 大肥鱼早期规划，已被 `PLAN-FISH-CHARACTER.md` 取代 |
| `MERGE-LOG.md` | `doc/` | 2.0→3.0 合并的当次操作日志，合并完成 |
| `PLAN-2.0.md` | 根目录 | 2.0 规划；已被 3.0/4.0/5.0 取代 |
| `PLAN-VOICE.md` | 根目录 | 语音早期草案；现行见 `doc/voice/OPENCLAW-VOICE-GUIDE.md` |
| `PLAN-4.1-DEBT.md` | `doc/` | 4.1 欠账执行历史（已完成，结论并入 4.2/4.4 收尾） |
| `PLAN-4.2.md` | `doc/` | 4.2 收尾历史（代码与验收已完成） |
| `MERGE-INVENTORY.md` | `doc/` | 2.0→3.0 合并仲裁快照，合并已完成 |
| `FEASIBILITY-FISH.md` | `doc/` | 大肥鱼可行性调研 v2，结论已并入 `PLAN-FISH-CHARACTER.md` |
| `docs-2.0/FUNCTIONS.md`、`docs-2.0/SELF-TEST.md`、`docs-2.0/abort-server-verification.md`、`docs-2.0/phase1-e2e-report.md`、`docs-2.0/token-calibration.md`、`docs-2.0/ui-coverage-gap.md` | `docs/` | 2.0 时代功能/测试/标定记录；只读 |
| `spikes/000-gateway-client/` | 根目录 `spikes/` | 2.0 Gateway Client SPIKE 证据，结论已并入现行实现 |
| `spikes/011-hot-sources/` | 根目录 `spikes/` | 2.0 热点源 SPIKE 证据，已随 2.0 结束 |

## 不归档（仍是现行，主要索引）

- `AGENTS.md`：代码/协作/审查规范
- `PLAN-3.0.md`：产品骨架与硬规则（含硬规则 22、§十三 4.0 继续沿用）
- `PLAN-4.0.md`：宿主/插件架构契约
- `PLAN-FISH-CHARACTER.md`：大肥鱼现行计划（M1 主体已交付，桌宠窗口暂下线；M2/M3 后置）
- `doc/PLAN-5.0-EXTENSIBILITY.md`：5.0 受控第三方插件
- `doc/PROGRESS-4.0.md`：施工日志（含 5.x）
- `doc/RUNBOOK-4.0.md`：运维手册
- `doc/PLUGIN-API.md`：第三方插件 API 文档
- `doc/OPT-STARTUP-4.0.md`：启动优化决策与遗留（部分批次未做，仍有效）
- `doc/voice/`：语音现行手册（OPENCLAW-VOICE-GUIDE / QQBOT-VOICE / 本地 TTS / 接口核对）
- `doc/research/`：外部参考与上游备份（不参与构建）
- `doc/大肥鱼-使用指南.md`、`doc/大肥鱼-GitHub资料库调研.md`：用户指南与素材调研
- `docs/ui-style-guide.md`：现行样式规范（`test/ui.accept.mjs` 直接读它）
- `README.md`、`NOTICE.md`、`CHANGELOG.md`：面向使用者的说明与版本日志
