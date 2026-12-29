# 运维手册（4.0 / 5.x：升级 / 回滚 / 卸载 / 故障处置）

> 适用版本：Umi Claw 4.0 / 5.x（5.0 GA + 5.x 增补）。读者是「要帮用户处置现场问题」的维护者。
> 相关背景见 `doc/archive/PLAN-4.0.md`（架构）与 `doc/PROGRESS-4.0.md`（施工记录）。

---

## 1. 4.0 / 5.x 的数据布局

| 位置 | 内容 | 谁在读写 |
|---|---|---|
| `<dataDir>/work.db` | **3.0 旧库**。4.0 起只承载 voice 的 `app_meta`；工作域数据已搬走 | 宿主（voice） |
| `<dataDir>/umi-claw.db` | **2.0 旧库**。4.0 起只读，仅作为营销数据导入源 | 宿主（只读打开，不存在则不创建） |
| `<dataDir>/plugins/work/data.db` | 工作域插件库（8 表） | work 插件 |
| `<dataDir>/plugins/work/.imported` | 一次性导入完成标记（含每表行数） | work 插件 |
| `<dataDir>/plugins/marketing/data.db` | 营销域插件库（11 表） | marketing 插件 |
| `<dataDir>/plugins/marketing/.imported` | 同上 | marketing 插件 |
| `<dataDir>/plugins/work/knowledge/<id>/` | work 知识库原件（4.0.2 起新导入落这里；旧全局 `<dataDir>/knowledge` 仅历史数据） | work 插件 |
| `<dataDir>/projects/<id>/` | marketing 知识库原件（兼容旧 `source_path`） | marketing 插件 |
| `<dataDir>/plugin-config.json` | 插件配置（按插件分桶，防抖落盘） | 宿主 ConfigStore |
| `<dataDir>/plugins-state.json` | 插件启停状态（原子写） | 宿主 Registry |
| `<dataDir>/character/` | 大肥鱼角色数据（4.0 C4.2 起独立落盘）：`kv.json`（设置/数值/关系）、`content/`（用户语料/停用清单/生活卡）、`stickers/`（表情包）、`pet-appearance/`（桌宠形象）、`group-guard-state.json`（feiyu-guard 群语音按天计数）、`device-bridge.json`（设备配对 token 哈希，删除全部时清） | character 宿主模块 / feiyu-guard |
| `<dataDir>/plugins/<id>/` | 插件数据库（官方与第三方统一，5.0 起）：`data.db` | 插件（`ctx.db`） |
| `<dataDir>/plugin-data/<id>/` | 第三方插件配置/日志等（5.0 隔离安装）：`config.json` | 第三方插件（隔离进程 + 宿主 broker） |
| `<dataDir>/telemetry/` | 5.x 本地埋点 JSONL（不联网、可关、轮转） | 宿主 telemetry 服务 |
| `<dataDir>/models/embedding/` | 知识库本地 embedding 模型 + 运行时（仅 win32-x64，约 54MB，不随安装包） | 宿主 Obsidian 本地模型 |
| `<dataDir>/backups/` | 大肥鱼资料包导入前自动整包备份（`大肥鱼资料包-<时间>/`） | character 宿主模块 |
| `<dataDir>/approval-audit.jsonl`（+ `.1`） | 审批闸门审计（JSONL，>1MB 轮转 `.1`） | `umi-approval` 插件 |
| `<userData>/data-location.json` | 数据目录覆盖文件（**不在 dataDir 下**）：记录用户选择的 dataDir，重启生效 | 宿主 dataDirBootstrap / 环境初始化页 |

> 原则：**插件数据只在 `plugins/<id>/` 下**；宿主旧库永不删除、永不改写。
> 知识库原件：work 在 `<dataDir>/plugins/work/knowledge/<id>/`（4.0.2 起；旧全局 `<dataDir>/knowledge` 仅历史数据）；marketing 仍在 `<dataDir>/projects/<id>/`（兼容旧 `source_path`）。

### 1.1 数据目录可选（5.0）

- 环境初始化页「数据目录 → 更改…」只做三件事：校验目标可写 → 写 `<userData>/data-location.json`（原子写）→ 提示重启；**不自动迁移、不删除旧数据**，新目录为空、旧数据留在原目录（可先「打开数据目录」自行复制）。
- 优先级：`CLAW_DATA_DIR` > `data-location.json` > 便携模式（exe 同级 `data/`）> 默认（安装版 `%APPDATA%\UmiClaw\data`、开发版 `<cwd>/data`）。`<userData>`：普通安装 `%APPDATA%\UmiClaw`、便携版 `<exe 同级>\context-data`、开发版仓库 `.dev-user-data`。
- 生效/回滚：改完必须重启（数据目录在 ConfigManager 构造期解析）；回滚 = 把该文件改回旧路径（或删除文件）再重启。当前页面没有「清除覆盖」按钮，需手工改/删该文件。
- 覆盖目录在启动时不可用（移动盘没插/盘符变了）会临时回退下一优先级并提示，覆盖文件保留；磁盘恢复后重启即可切回。
- 换目录后审批审计路径仍是**启用时数据目录的绝对路径**，旧文件不会自动搬——换目录后建议重新启用一次审批闸门，并手工确认旧目录是否有残留 `approval-audit.jsonl`（见 §12.3）。

---

## 2. 升级：3.0 → 4.0 首次启动

1. 首次启动时宿主管线：`workDatabase` → `initPlugins()` → 各插件 `activate()`。
2. work 插件激活时：`db.migrate()` 建表 → 后台 `importWorkDataIfNeeded` 从 `work.db` 搬数据。
3. marketing 插件同理，从 `umi-claw.db` 搬。
4. 导入成功写 `.imported`（记录每表行数与页数）。

**验收口令**：启动日志出现 `[import] <table>: N 行`，且 `<dataDir>/plugins/work/.imported` 存在。
若日志只有 `跳过 <table>（旧库没有这张表）`，说明旧库确实没这张表，属正常。

### 导入失败怎么办

- 现象：日志 `[work] 数据导入失败（下次启动重试）`，且 `.imported` 不存在。
- 行为：**不写标记、下次启动自动重试**；已导入的行用 upsert 收敛，不会主键冲突。
- 处置：先看原因（旧库被占用 / 磁盘满 / 旧库损坏），修好后再启动一次即可。
- 若想强制重来：删 `<dataDir>/plugins/<id>/data.db` 与 `.imported`，重启（旧库仍在，可重导）。

### 4.x → 5.0 升级要点

1. **角色数据不复用 `work.db`**：首次启动时若 `<dataDir>/work.db` 里仍有 `fish:v2:*` 的 `app_meta`（3.x/过渡版遗留），会一次性导入 `<dataDir>/character/kv.json`，标记 `character/legacy-import.json`，导入前把现有 kv 备份为 `kv.json.pre-import.bak`；标记存在时只有 kv.json 缺失/损坏才重导。读旧库失败不写标记、下次启动重试。
2. **5.0 / 5.x 新增落盘**：`plugin-packages/<id>/<version>/`（第三方安装包）、`plugin-data/<id>/`（第三方数据）、`approval-audit.jsonl`（审批审计）、`models/embedding/`（本地 embedding）、`telemetry/`（本地埋点）；旧数据仍在原 dataDir，覆盖升级不需要清理。
3. 升级安装（覆盖安装）保留 `<dataDir>`；数据目录 5.0 起可改（见 §1.1），升级前先确认当前生效目录。

---

## 3. 回滚：4.0 → 3.0

**关键事实**：4.0 期间产生的数据**只写在插件库里**，3.0 的 `work.db` 不会同步更新。

回滚步骤：

1. 退出 4.0（正常退出会走 `before-quit` 清理：停插件 → 配置落盘 → 关库）。
2. 备份 `<dataDir>/plugins/`（整目录）。
3. 装回 3.0，启动。
4. 3.0 看到的是**升级那一刻**的 `work.db`；4.0 期间的新数据只在备份里。

**要保留 4.0 新数据**：把 `plugins/work/data.db` 里的 8 表导出成 SQL，再按 3.0 schema 导入
`work.db`（表结构一致，`sqlite3 .dump` 后按需重放即可）。

**不做自动反向同步**——两边同时写会制造「谁是真的」问题，PLAN 明确选择单向。

### 5.0 → 4.x 回滚要点

1. **先整目录备份 `<dataDir>`**（含 `character/`、`plugin-packages/`、`plugin-data/`、`models/`、`telemetry/`、`approval-audit.jsonl` 等 5.0 新落盘；4.x 不读这些，回滚不会清理，留着以后还可能用）。
2. 4.x **不读** `<userData>/data-location.json`：若 5.0 期间改过数据目录，回滚前把数据放回默认/便携目录，或用 4.x 已支持的 `CLAW_DATA_DIR` 指向原目录（否则 4.x 看到的是空库）。
3. 4.x 已能读 `character/kv.json`（4.0 C4.2 起），回滚后角色数据照常可用；4.x 不读 `plugin-packages/`、`plugin-data/`、`approval-audit.jsonl`、`models/`、`telemetry/`，留着不影响启动。
4. 回滚后如有异常，按 §2 的导入失败口径排查（`.imported` / `legacy-import.json` 是否残留）。

---

## 4. 卸载

安装器卸载会删程序目录，**不会删 `<dataDir>`**（Electron userData 在用户的 AppData 下）。

如果确认要彻底清理：

1. 先备份 `<dataDir>/plugins/`（插件数据）、`<dataDir>/character/`（角色数据）与 `voice/`（音色密钥）。
2. 删除 `<dataDir>` 下：`plugins/`（插件数据）、`character/`（角色数据：kv/content/stickers/pet-appearance/group-guard-state）、`plugin-packages/`（第三方包）、`plugin-data/`（第三方插件数据）、`plugin-backups/`（升级快照）、`plugin-keys.json`、`plugin-trust.json`、`plugin-revocations.json`、`plugin-install-state.json`、`plugin-permissions.json`、`plugin-audit.log`、`work.db*`、`umi-claw.db*`、`plugin-config.json`、`plugins-state.json`、`approval-audit.jsonl*`（审批审计主文件 + `.1`）、`telemetry/`（本地埋点）、`models/`（本地 embedding 模型/运行时）、`backups/`（资料包导入前备份）。
3. **`<userData>/data-location.json` 不在 `<dataDir>` 下，要单独删**：它是数据目录覆盖文件（5.0），删掉后重启回落默认/便携目录；旧目录数据不会被自动迁移或删除，需要手工清理。
4. `backup/` 里是各库的迁移前快照，可一并保留一段时间。

---

## 5. 故障处置速查

| 现象 | 最可能原因 | 处置 |
|---|---|---|
| 工作/营销页面空白、控制台 `No handler registered for work:*` | 对应插件没激活（清单坏 / 激活超时 / 被停用） | 打开「能力中心」看该插件状态与错误；点重试 |
| 启动慢、首屏很久才出来 | 首次导入大库（分页 5000/批）；或激活插件 spawn worker 慢 | 看日志 `[import]`；第二次启动不会重复导入 |
| 数据「没了」 | 导入失败未写标记，插件以空库运行 | 看日志错误；修好后重启重试（见 §2） |
| 停用插件后功能还在 | 通道归属错误（如 gateway 面） | 4.0.0 起 gateway 按域拆分；确认版本 |
| 停用后提醒还在响 | 提醒循环属 work 插件，随停用停止 | 确认是 work 插件停用而非仅隐藏菜单 |
| 热点雷达不更新 | 自动采集有排班（v1.34）：间隔 1–6 小时 + 可选休眠时段；休眠内不采、醒后 1 分钟首采；也可能没配置多模态 / 网关未就绪 / collector 路径错 | 先看雷达状态条「上次采集 … · 每 N 小时自动采集（休眠 20:00–08:00）」与「采集设置」；手动「立即刷新 / 分析」不受排班限制，可先用它确认链路；再看 `[hot]` 日志与 `<resources>/collector/index.mjs` |
| 扫描件识别慢才报「未配置多模态」 | 预检未生效（旧版本） | 升级到 4.0.0+；新版本在栅格化前直接返回 |
| 知识库本地模型下载/自检失败 | 网络/镜像不可达、离线包与内置清单不匹配、平台不支持或安装中断 | 错误码 `LOCAL_MODEL_NOT_INSTALLED` / `LOCAL_MODEL_DOWNLOAD_FAILED` / `LOCAL_MODEL_VERIFY_FAILED` / `LOCAL_MODEL_UNSUPPORTED`；本地模型仅 `win32-x64`（约 54MB）；先看知识库页本地模型卡片的报错，再「卸载」（清 `<dataDir>/models/embedding/`）重装或切回云端；**卸载前必须先把 embedding 切回云端/自定义并保存** |
| 升级后要求重新同意协议 | consent 存在插件库；插件库被删/未导入 | 重新同意一次即可 |
| 营销插件激活失败、错误里提到旧库 | 旧版本会在缺 `umi-claw.db` 时抛错 | 4.0.0+ 已改为返回空 reader（全新安装可正常激活） |

---

## 6. Windows 安装冒烟清单（打包后人工执行）

> 自动化只能覆盖「构建产物静态核对」（`npm run smoke`）与全量验收（`npm run accept`），
> 真实安装行为必须人工过一遍。

1. `npm run build:win` 产出 `release/Umi Claw Setup <ver>.exe`。
2. 干净机器（或全新用户目录）安装 → 启动，确认：窗口出现、无白屏、控制台无 `No handler`。
3. 能力中心：work / marketing 显示「已启用」「已激活」，通道数 > 0。
4. 工作页新建一条记录 → 重启 → 记录还在（插件库落盘）。
5. 停用 marketing → 营销菜单与顶栏「当前商家」消失 → 重新启用 → 恢复。
6. 升级安装（覆盖旧版本）→ 旧数据仍在；日志出现 `[import]` 或 `.imported` 已存在。
7. 卸载 → 确认 `%APPDATA%/Umi Claw` 保留（数据不随卸载删除）。

---

## 7. 开发侧常用命令

```powershell
npm run plugin:gen          # 生成插件入口 + 复制清单/migrations 到 resources
npm run build               # 生成 + 构建（含插件代码）
npm run typecheck:node      # 主进程
npm run typecheck:web       # 渲染端 .ts（.vue 由 typecheck:vue 检查）
npm run typecheck:vue       # .vue 类型门禁（vue-tsc + ratchet 基线，只准降不准升）
node test/plugin.accept.mjs # 插件内核 + 两个域装箱 + 加固（75 项）
npm run accept               # 全量验收（2026-12-27 release/5.0 实测：146 套 = ACCEPT 140 + e2e×5 + smoke，失败 0；Recorder 项数见 test/accept-result-*.json；config-writer node:test 21 条另计）
node test/packaged.smoke.mjs# 打包态静态冒烟
node test/one-day.e2e.mjs   # 「一天」端到端
```

## 8. 便携 Node / DB 写入排查（4.0.1 P5）

**症状**：保存工作记录/插件数据报 `DB_ERROR`，日志出现 `readonly database` / `unable to open database file`；
或启动后 `<dataDir>/logs/runtime-probe.log` 出现「便携 Node 写入探针失败」。

**常见原因**：
1. `data/runtime/node-win32-x64/node.exe` 被 Windows/安全软件标成低完整性（Low IL），能启动但写不了普通目录；
2. `data` 目录只读 / 被同步工具锁定；
3. 安全软件拦截 Node 子进程写文件。

**处理**：
- 看 `<dataDir>/logs/runtime-probe.log` 的 reason：`probe-failed`（EPERM/只读）或 `timeout`（慢盘/安全软件）；完整性相关为 `low-integrity`（修复失败/仍 Low）或 `integrity-check-failed`（无法确认/超时/路径不合规）；
- 确认 `data` 目录可写：手动建一个文件再删掉即可（不需要命令行工具）；
- 重装运行环境（应用内「环境初始化/更新」或删除 `data/runtime` 后重新初始化），并检查安全软件白名单；
- 测试机若 `npm run accept` 报 SQLite 14/EPERM：验收脚本会自动把便携 Node 复制到系统临时目录规避（`test/_lib.mjs:resolveNodePath`），与产品问题无关，但要在用户终端复跑一次确认。

> 便携 Node 被标成 Low 完整性时，应用启动、Node 安装/更新和网关启动前会自动尝试把
> `<dataDir>/runtime/node-<platform>-<arch>/node.exe` 修成 Medium；只改这个 Umi 自己管理的
> 可执行文件，不动用户目录 ACL。若日志仍报「完整性修复失败」，先看 `data` / 仓库根目录
> 是否继承了 Low 完整性标签（例如被 Codex Windows sandbox 的 workspace ACL 标过）——
> 这类继承场景单纯「重装运行环境」无效，需要单独修正目录完整性标签（可能需要管理员权限），
> 或把运行环境换到没有 Low 标签的位置。可用
> `icacls "<dataDir>\runtime\node-win32-x64\node.exe"` 查看标签；正常应是显式 Medium 或没有 Low。
>
> 完整性检查只接受真实的 `<dataDir>/runtime/node-<platform>-<arch>/node.exe`；
> 如果 `runtime` 或 `node-<platform>-<arch>` 是指向别处的 junction/符号链接，或 `node.exe`
> 被做成多硬链接，会拒绝跟随并报 `integrity-check-failed`。这是为了避免把完整性标签改到别处，
> 属于预期行为；请把运行环境放在真实目录（`expectedDataDir` 本身按 Umi 的 dataDir 信任）。

### 8.1 全量验收的三个环境前提（2026-12-01 实测，均非仓库缺陷）

| 前提 | 不满足时的症状 | 做法 |
| --- | --- | --- |
| **TEMP 指向系统短路径** | `claw-maintenance` 红：`本机 Windows 应支持 mklink /J`（junction linkPath 逼近 MAX_PATH 260） | 别把 `TEMP`/`TMP` 指到项目 `data/tmp`；用 `C:\Windows\Temp` 之类短目录 |
| **collector 用便携 Node**（不要用 `UMI_ACCEPT_NODE` 指到系统 Node） | `hot` 红：collector 子进程退出码 `3221226505`（0xC0000409）+ libuv `async.c` 断言 | 不设 `UMI_ACCEPT_NODE`，让 `resolveNodePath()` 选便携 Node |
| **打包态冒烟需产物或显式跳过** | `packaged smoke` 红：`缺少解包产物：请先 electron-builder --win --dir` | 先 `electron-builder --win --dir`，或设 `UMI_ALLOW_PACKAGE_SKIP=1` |

复现全绿的一条命令：

```powershell
$env:TEMP='C:\Windows\Temp'; $env:TMP='C:\Windows\Temp'; $env:UMI_ALLOW_PACKAGE_SKIP='1'
Remove-Item Env:UMI_ACCEPT_NODE -ErrorAction SilentlyContinue
  npm run accept   # ✅ 全部 146 套验收通过
```

> 注：`TEMP` 需为短路径（Windows 长 TEMP 会让 `claw-maintenance` 的 junction 用例失败）；CI 已固定 `runner.temp`。

## 9. QQ 语音条发送（QQBot）

C2C 语音条**不是文件**：音频必须是 SILK（`0x02` + `#!SILK_V3`，16kHz 单声道），
上传用 `file_data`，发送用 `msg_type=7` + `media.file_info`；走 `attachments` 会退化成文件。
完整配方、坑位与新电脑自检清单见 **[QQBOT-VOICE.md](voice/QQBOT-VOICE.md)**。

最短路径（在仓库根目录）：

```powershell
ffmpeg -y -f lavfi -i "sine=frequency=440:duration=1" -ac 1 -ar 16000 media/voice.wav
node scripts/qqbot-voice-make-silk.mjs media/voice.wav media/voice.silk
node scripts/qqbot-voice-send.cjs media/voice.silk --openid <openid> --msg-id <msg_id> --seq 1
```

- 凭据：`<dataDir>/config/.openclaw/qqbot/data/credential-backup/current.json`（32 位 secret）；
  换机器用 `CLAW_DATA_DIR` 指定 data 目录。
- 新电脑先跑 `node scripts/qqbot-voice-send.cjs <silk> --openid <openid> --dry-run` 自检，
  不会发消息。

> 注意：下面两个脚本只用于**宿主侧人工排障**（main/人工进程）。feiyu agent 会话的 `exec`
> 调用它们会被 feiyu-guard 按野链路硬拦（原因码 `wild-voice-path-blocked`）；agent 发语音
> 的唯一合规入口是网关 `tts` 工具，见 §10。

## 10. QQ 群聊策略与 feiyu-guard 排障

群聊走**单 agent**：qqbot 私聊/群聊都路由到 `feiyu`；群策略由宿主写入
`channels.qqbot.groups["*"]` + 随包插件 `resources/openclaw-plugins/feiyu-guard`
（`plugins.load.paths` 加载、`plugins.entries["feiyu-guard"].config` 配置）。

**症状与排查**：

- 群里不回复：先看设置页「允许她在 QQ 群里回复」；关= `channels.qqbot.groupPolicy: "disabled"`。
  需 @ 才回复？看「群里必须 @ 她才回复」→ `groups["*"].requireMention`。**宿主保存设置后即时重写
  openclaw.json，但 qqbot 群配置生效仍需重启网关**。开启群回复会保留既有 `allowlist`（不会静默放开
  所有群；只有原本非白名单才写 `open`）。
- 语音发不出去/超限：群语音限额（日上限/开关）只对群硬控，看
  `<dataDir>/character/group-guard-state.json` 的当日计数（按群 openid）。语音开关/上限在角色设置
  「群聊」组；改设置会即时重写配置（生效仍需重启网关）。另有一条与群无关的 **feiyu 语音通道合规**：
  feiyu 会话（不分群/私聊）的 `exec` 命中以下任一类特征会被 block（原因码
  `wild-voice-path-blocked`），这是预期行为不是故障——语音应走网关 `tts` 工具；非 feiyu
  会话（如 main）不受此限：
  - 脚本名：`say.py`/`edge-tts`/`edge_tts`/`qqbot-voice-send`/`qqbot-voice-make-silk`/`probe-upload`；
  - 平台端点：`api.sgroup.qq.com`（含 `sandbox.` 沙箱子域）、`bots.qq.com/app/getappaccesstoken`、
    `api.bot.qq.com`（现 wiki 新主机族，与 sgroup 等价的 OpenAPI 基座；大小写不敏感）；
  - 媒体路径：命令文本出现 `/v2/users/<id>/files` 或 `/v2/groups/<id>/files`（host 拆进变量也认）。
  改名野脚本（如 `probe2.cjs`）只能绕过脚本名特征，端点/路径特征仍会命中。这是「特征摩擦层」
  而非绝对阻断，变量拼接/编码等混淆仍可能绕过，减面根治靠归档工作区野工具。
  另有一条 **C2C 平台 API 通道合规**（不经 exec，独立分支）：feiyu 会话调用
  `qqbot_platform_api` 工具直传私聊语音（`POST /v2/users/<id>/files` 且 `file_type=3`）
  同样按野链路 block（原因码不变）。它在群判定之前执行，先于群策略，且只认 feiyu 会话——
  非 feiyu 会话、图片/文件（file_type 1/4）、`/messages` 发送端点、群路径参数在私聊会话里
  一律放行；群语音上传仍走原群策略（回复开关 + 日上限），两条分支互不影响。
- 亲密词没过滤：确认「启用」+ 词表；filter 只对群 `message_sending` 文本生效（含 agent 回复），
  私聊不生效；命中「整条拦截」时群里看不到回复，投递记录里会有 `group-word-blocked` 抑制原因。
- 群聊写了记忆：记忆隔离只拦 `write`/`edit`/`apply_patch` 三个写工具；`exec` 不做记忆隔离判定
  （但 feiyu 会话的 `exec` 会另走上面的语音通道合规检查，两回事），cron 投影工具名也不在 hook matcher
  内（已知边界）。确认设置里「群聊不写入私聊日记/长期记忆」为开。
- 插件是否加载（**必须补网关同款环境变量**，否则 CLI 读 `~/.openclaw` 会报 Plugin not found）：
  ```powershell
  $dataDir = 'D:\work2026\files\claw-desktop\data'
  $env:HOME = "$dataDir\config"; $env:USERPROFILE = $env:HOME
  $env:OPENCLAW_CONFIG_DIR = "$dataDir\config\.openclaw"
  $env:OPENCLAW_DATA_DIR = "$dataDir\data"
  & "$dataDir\runtime\node-win32-x64\node.exe" `
    "$dataDir\openclaw\node_modules\openclaw\dist\index.js" `
    plugins inspect feiyu-guard --json
  ```
  应用内网关运行时可加 `--runtime` 看 hookNames（应为 `message_sending, reply_payload_sending,
  before_tool_call`）；注意本机沙箱下 `--runtime` 可能卡在 OpenClaw loader 的 `plugin-captures` EPERM
  （环境问题，不是插件代码），卡住时用 metadata `--json` + 应用日志判断。插件自身异常一律 fail-open；
  但注意「fail-open」指群策略与判不出的形状，feiyu 会话命中明确野链路特征的 `exec` 是**有意 block**，
  私聊同样生效，排障时不要把 `wild-voice-path-blocked` 误判成插件异常。
- 旧双 agent 残留：配置可读且 bindings 可读时，升级后启动会删 `agents.entries["feiyu-group"]` 与对应
  绑定；读不到 bindings 会保留旧条目等下次同步。旧 `workspace-feiyu-group/`、`agents/feiyu-group/`
  与 guard 计数状态只会在「删除全部数据」时清理；**openclaw.json 里的 guard 条目/groups 配置不会随
  「删除全部数据」回滚**（配置不属于用户数据）。

## 11. 语音条变成文件（QQ 平台 500「系统繁忙」）

症状：feiyu 回复的语音在 QQ 里显示为文件而不是语音条。网关日志出现
`sendVoice failed (API Error [/v2/users/<openid>/files]: 系统繁忙，请稍后重试),
falling back to sendFile`，随后同一份音频以 `file_type=4` 文件形式投递成功。

成因与判据：

- 失败点固定在 QQ 平台媒体接口 `POST /v2/users|groups/<id>/files`（`file_type=3` 语音），
  qqbot 插件按 `UPLOAD_RETRY_POLICY` 重试 3 次（1s/2s 指数退避）耗尽后**静默降级为文件**，
  上层 `handleVoiceIntent` 只看 `result.error`，不感知 `fallback: true`。
- 这是**平台侧瞬时繁忙/频控**，不是本地配置问题：同一秒内其它 qqbot 接口仍回 200
  （200/500 交错），同进程同 token，可排除 token、网络、base URL、TTS 实例。
- 2026-11-13 实测两个故障窗（09:37、12:39–12:40，共 12 个 500）均在几分钟内自行恢复；
  feiyu 事后用手工脚本打同一接口回 200，是因为窗口已过，不代表 SDK 封装有 bug。

排障步骤：

1. 截断日志看本轮进程：`<dataDir>/logs/openclaw-gateway.err.log` 搜 `falling back to sendFile`
   与 `<<< Status: 500`；该文件每次拉起网关截断重写，跨重启的历史在结构化按天日志
   `<dataDir>/tmp/openclaw/openclaw-YYYY-MM-DD.log`（JSONL，按天保留）。
2. 提 500 的 TraceId（QQ 工单材料）：
   ```powershell
   node -e "const fs=require('fs');const f='data/tmp/openclaw/openclaw-2026-11-13.log';for(const l of fs.readFileSync(f,'utf8').split(/\r?\n/)){if(l.includes('Internal Server Error')){const r=JSON.parse(l);console.log(r.time,(r.message.match(/TraceId:\s*([0-9a-f]+)/i)||[])[1])}}"
   ```
   文件名日期按本地时区，替换成故障当天；JSONL 按天滚动且跨重启保留。
3. 处置：平台繁忙通常自行恢复，先观察复现频率；复发时带 TraceId 提 QQ 工单查频控/配额。
   不要为此绕过 `gw.sendVoice` 手搓 `/files`+`/messages`——同一端点仍会撞限流，还会丢掉
   SDK 的 token 缓存与重试。
4. 若日志是 `wild voice path blocked`：那是 feiyu-guard 在拦野链路（见 §10），与平台 500
   无关，说明 agent 没走网关 `tts` 工具，按通道合规问题处理。

---

## 12. 5.x 审批闸门（beta）

> 默认关闭；只拦文件写/删（message/config 策略首版关闭）。启用后危险工具会等「运行日志 → 待审批」里的 allow-once/deny。

### 12.1 运行/验收命令

```powershell
# 规则/路由/IPC/通知/pending 生命周期（默认验收，不启网关）
node test/approval-gate.accept.mjs
node test/approval-route.accept.mjs
node test/approval-notify.accept.mjs
node test/approval-surface.accept.mjs
node test/approval-lifecycle.accept.mjs

# 真实工具 e2e（需网关 :3213 + 本机模型 key；会临时 patch 配置并恢复）
npm run e2e:approval
npm run e2e:approval:deny
```

### 12.2 现场检查

1. 运行日志页：先看路由状态。
   - 「审批路由未连接」：网关没起来/没连上；此时只能看 OpenClaw 原生 pending，不能启用闸门。
   - 「路由已连接，可安全启用」：可点「启用审批闸门（beta）」。
2. 启用后检查 `data/config/.openclaw/openclaw.json`：
   - `plugins.load.paths` 含 `resources/openclaw-plugins/umi-approval`；
   - `plugins.entries["umi-approval"].enabled = true`，`config.version = 1`。
3. 新 pending 到达时：系统通知（静音，正文不含摘要/路径）+ 侧栏「运行日志」红角标；点通知跳转并高亮。
   - 用户已聚焦在「运行日志」页时**不弹通知**（只看角标，避免重复打扰）；离开该页或窗口失焦后，同一批未弹过的会补弹一次。
   - 通知点击发生在渲染端启动早期/页面重载时，主进程会保存最近一次待打开 id，渲染端 ready 后重放（窗口关闭到托盘只是隐藏，不销毁窗口）。
4. 停用：页面上点「停用审批闸门」，会把当前 pending 全部拒绝，再写 `enabled=false`。
   - **停用 = `umi-approval` 不再启用（entries.enabled=false，不注册 hook）→ 危险工具不再被拦截（直接执行）**。审批闸门是 opt-in 保护，停用后需自行承担风险、且不再产生审批审计（事后不可追溯）；若期望「停用也拒绝危险工具」（fail-closed）需要另加宿主级机制，当前版本不提供。

### 12.3 故障处置

- **启用报“配置已写入但网关未确认加载”**：重启网关后重试；仍失败看 `health.plugins.loaded` 是否含 `umi-approval`。
- **工具一直等待/超时被拒**：确认 App 在运行、路由在线；gate 是 fail-closed（**启用态**：超时/断线都会拒绝；停用后不再拦截）。
- **启用/停用闸门后短时 `gateway timeout after 10000ms`**：写 `openclaw.json` 走官方 config patch 热重载，网关在重载/重启数据库与插件时可能短时卡顿数秒。这里的 10s 是 **openclaw CLI 自身对网关 RPC 的超时（错误文本自带）**，不是 App 审批页的兜底超时（App 侧 list 20s / resolve 45s）。等网关 health 恢复后重新进入页面即可，不是认证/端口配置问题。
- **审计**：`data/approval-audit.jsonl`（>1MB 轮转 `.1`）；e2e 会留下测试记录（已知副作用）。
  - 「删除全部数据」会清掉主文件与 `.1`；`values`/`memory` 轻量删除、卸载但保留数据时**保留**审计（安全记录）。
  - 审计清理失败只记日志、不阻断删除全部（文件可能被运行中的网关短暂占用）。
  - 注意：写进 `openclaw.json` 的 `auditPath` 是**启用时数据目录的绝对路径**；更换/搬移数据目录后建议重新启用一次闸门，并手动确认旧目录下的 `approval-audit.jsonl` 是否残留。
- **安全边界**：公开固定 token + loopback，不防本机恶意进程；只拦文件写/删；不要把“审批闸门”说成生产级沙箱。

## 13. Windows 插件依赖 junction 自检失败（qqbot/weixin 渠道不可用）——热修与避坑

**症状**：Windows 上 qqbot / weixin 等「带运行期依赖的渠道插件」每次启动都加载失败；网关 `http server listening (…)` 的插件列表里没有它们，QQ/微信渠道完全不可用。日志形如：

```
[plugins] openclaw-qqbot failed during load from …: PluginDependencyLinkError:
Cannot prepare dependency qrcode-terminal for plugin …; check filesystem permissions and retry.
```

**根因（一句话）**：OpenClaw 2026.11.13 的插件依赖链接自检用 `lstatSync(link).isSymbolicLink()` + 非 native `realpathSync()`；
而 **Node 26.13 创建的 Windows junction 是非标准 reparse**（`isSymbolicLink()=false`、`isDirectory()=true`、`readlink` 返回 EINVAL、非 native `realpath` 返回链接自身），
老判据必 throw。两张副本都要补：
`node_modules/openclaw/dist/plugins/plugin-generation-preparation.worker.js`（实际加载走它）与
`dist/plugin-generation-file-capture-*.mjs`（主线程/doctor 走它）。

**宿主已自愈（2026-12-02 起，见 `electron/main/claw/openclawJunctionPatch.ts`）**：网关启动 / update repair / doctor 前会自动补上述两类文件（`file-capture-*.mjs` 与 `plugins/plugin-generation-preparation.worker.js`），同时同步 dist inventory；手工热修过的副本识别为 already-patched，不重复改写。**不自动放宽准备超时**：`timeoutMs` 实验已回退（见 PROGRESS 增量 9），§13.3「不要改 dist 超时」仍然有效。遇到本症状先**重启宿主**让自愈跑一遍（日志搜 `junction`），只有下列情况才继续手工步骤：§13.2 的脏 capture、自愈日志报 `unsupported`（上游又换锚点）、或需要回退（§13.4）。

**上游状态（2026-12-01 核实）**：已提 issue **#210026**（https://github.com/openclaw/openclaw/issues/210026）。
OpenClaw 稳定版 2026.11.13 与 beta 2026.12.1-beta.4 的 worker 仍是旧判据（beta 只加了路径 normalize），所以 **OpenClaw 侧没有升级即修路径**。
关于 Node：**创建侧有版本差异**——本机实测 26.13 建出的 junction 老判据必失败，26.14 建出的是标准 junction（老判据 PASS），
所以「升级便携 Node 到 26.14」是候选根治方向（本次未做：app 便携运行时仍 26.13，升级链路需单独评估），当前用 dist 补丁兜底。
**在宿主 `openclawJunctionPatch.ts` 白名单更新前，每次 OpenClaw 升级覆盖 dist 后都会复发，必须重打。**

### 13.1 修复步骤（可回滚）

1. **备份**：把当前 worker / `.mjs` 复制到 `data/openclaw/.umi-patch-backups/pre-repair-<时间戳>/`，并把 `.mjs` 旁边的 `.bak.*` 原始文件一起留档（`repair-summary.json` 记录前后 sha256/size）。
2. **恢复 `.mjs` 原始内容**：若之前有人手工热改过（常见错误：改成 `lstatSync().isDirectory()` 判据——它在 Node 26.13 创建的 junction 上能过、在 26.14 创建的标准 junction 上反而过不了，跨版本不可靠；真因还是加载走 worker 副本，改 `.mjs` 本来就不生效），用备份 `pre-repair-<时间戳>/plugin-generation-file-capture-*.mjs.orig`（原始 6751B/`21279b0b…`）恢复原始文件，再统一打补丁。
3. **打补丁（两份副本，同一口径）**：只改「Dependency link does not resolve to its captured target」那处条件，不要动同一函数里的 “became a real entry” 检查：
   - `win32`：`fs.realpathSync.native(link) !== fs.realpathSync.native(target)` 才 throw；
   - 非 win32：保持上游原判据（`!lstatSync().isSymbolicLink() || realpathSync(link)!==realpathSync(target)`）。
   写盘用同目录 tmp + rename（原子），并做「旧锚点命中=1 → 替换后旧锚点=0、新锚点=1」自检，不满足就拒绝写入。
4. **同步内容清单**：更新 `dist/postinstall-content-inventory.json` 里这两条 `sha256`/`size`（其余 1.8 万条不动）；否则 OpenClaw 的 update/triage 会判核心包损坏。
5. **清 dist 多余文件**：`.bak` 不要留在 `dist/`（会被内容清单审计当异常文件），挪到 `.umi-patch-backups/`。
6. **验证（不用重启网关）**：
   ```powershell
   # 用数据目录里的便携 node，cwd=data/openclaw，env: NODE_CONFIG_DIR=data/config, OPENCLAW_CONFIG_DIR=data/config/.openclaw, HOME=USERPROFILE=data/config
   node node_modules/openclaw/openclaw.mjs plugins inspect openclaw-qqbot --runtime
   node node_modules/openclaw/openclaw.mjs plugins inspect openclaw-weixin --runtime
   ```
   期望 `CLI status: loaded`（修复前是 `error` + `Failure phase: load`）。
7. **重启应用/网关**：运行中的网关已缓存旧模块，必须重启后渠道才会注册；重启后复验
   `openclaw channels status --probe`（应 running）并各发一条实测消息。
   **若重启后仍报 error，且错误已变成 `AggregateError: Plugin preparation and cleanup failed`，先做 13.2。**

### 13.2 补丁后仍失败？先查脏 capture（AggregateError）

**症状**：依赖链接补丁已生效（不再报 `PluginDependencyLinkError`），但插件仍 `CLI status: error`，报
`AggregateError: Plugin preparation and cleanup failed`；`--log-level debug` 下还能看到
`CLI cleanup failed: … Plugin preparation workers failed to close | Worker resource cleanup failed …`。

**根因**：之前多次失败启动累积的脏 capture 里残留**悬空 junction**（指向已被删除/从未生成的 package-N 目录），
准备/清理阶段一碰就 ENOENT，被包装成 AggregateError。2026-12-01 现场：
`…\tmp\plugin-captures\<uuid>\captures\plugin-preparation-NjEWZz\…\package-3\node_modules\@tencent-connect\qqbot-nodejs\node_modules\silk-wasm`
指向不存在的 `…\package-4\node_modules\silk-wasm`。

**处置**：

```powershell
# 1) 找所有 reparse point（junction/symlink），逐个验证目标是否存在（Test-Path 会跟目标）
$cap = "<data>\config\.openclaw\tmp\plugin-captures"
$links = cmd /c dir /s /b /al "$cap" 2>$null
$dangling = $links | Where-Object { -not (Test-Path -LiteralPath $_) }
$dangling

# 2) 只把「出问题插件」对应的 plugin-preparation-* 目录移出 captures（不要动其它插件正在用的 capture）
#    例：Move-Item <...\captures\plugin-preparation-NjEWZz> <data>\openclaw\.umi-patch-backups\stale-capture-<时间戳>

# 3) 重跑 inspect，确认 loaded 后再重启应用/网关
node node_modules/openclaw/openclaw.mjs plugins inspect openclaw-qqbot --runtime
```

注意：weixin 已 loaded 时不要动它的 capture；移走的目录保留在 `.umi-patch-backups/` 可回滚。

### 13.3 冷启动首次失败 / `plugins reload` 失败：重试即可（不要改 dist 超时）

**症状**：依赖链接已补、capture 也清了，但网关**冷启动第一次**加载 qqbot 仍可能报
`AggregateError: Plugin preparation and cleanup failed`；或 `plugins reload openclaw-qqbot` 偶发失败。

**实测结论（2026-12-01 因果实验）**：
- 曾怀疑 `dist/plugin-generation-worker-*.mjs` 的 `timeoutMs:3e4`（30s 准备超时），把 `3e4` 改成 `18e4` 后一次 reload 成功；
- 但**回退到原始 30s 再测，reload 同样成功**（273.9s，generation 5）——所以**超时不是必需的修复**；
  该超时补丁已回退，`plugin-generation-worker-*.mjs` 已还原为原始 25849B/`791c9735…`（inventory 同步）。
- 更符合证据的解释：qqbot 冷准备很慢（数十秒~数分钟），**首次准备/清理失败后，重试能恢复**（reload 实测成功耗时 154–274s 不等）。
- 首次失败的精确触发条件上游仍未定位（`AggregateError` 成员被吞；可把该现象补进 issue #210026 评论）。

**处置（不改 dist）**：

```powershell
# 在 data/openclaw 下执行；若网关已起但 qqbot 未加载，直接对运行中网关重试（可能要等 1–5 分钟）
node node_modules/openclaw/openclaw.mjs plugins reload openclaw-qqbot
```

期望 `Reloaded plugin "openclaw-qqbot" (generation N)`；失败就再重试一次（冷缓存热了通常就过）。
仍失败再回到 13.2 查 capture 悬空 junction。

### 13.4 回滚

备份目录里的 `*.pre-repair` 覆盖回原位 + 把 `.mjs.orig` 还原 + 同步 inventory 回 `.pre-repair` 的 sha/size，再重启。
（`repair-summary.json` 里有前后值，可直接照抄。）
超时补丁只是一次试验、已回退：备份留在 `timeout-fix-<时间戳>/` 供追溯，无需再打。

### 13.5 避坑清单

- **两份副本**：只补 `.mjs` 不补 `plugins/plugin-generation-preparation.worker.js` = 白改（2026-12-01 现场就是补错了副本）。
- **inventory 必须同步**：补完不同步 = 核心包内容清单不一致，下次 update/triage 可能判损坏。
- **每次升级重打**：OpenClaw 升级会覆盖 dist；宿主 `openclawJunctionPatch.ts` 目前只认旧文件名 `plugin-generation-artifact-*.mjs`（新版本已不存在）→ 实测 `scanned=0 patched=0`，不会自愈。要么等宿主补丁扩展锚点，要么升级后按本节重打并重启。
- **dist 热修共 2 处**：① `plugins/plugin-generation-preparation.worker.js` 依赖链接判据；② `plugin-generation-file-capture-*.mjs` 依赖链接判据。`plugin-generation-worker-*.mjs` 的 30s 超时**不要改**（实测非必需，已回退）。
- **不要手工只改 dist 的 `.mjs` 并留下 `.bak`**：dist 是内容清单审计范围，备份要放 `data/openclaw/.umi-patch-backups/`。
- **Node junction 创建侧有版本差异**：Node 26.13 创建的 junction 是非标准 reparse（老判据必失败），Node 26.14 创建的是标准 junction（老判据 PASS）。所以「升级便携 Node 到 26.14」是候选根治方向（需评估升级链路）；当前运行时仍是 26.13，用 dist 补丁兜底。
- **别跑 `openclaw update repair` / `doctor --fix` 当修复**：它们只清收敛残留，不修这段自检（2026-12-01 现场 `update_runs` 全 succeeded，仍照常失败）。
- **区分现象**：`PluginDependencyLinkError` = 链接判据（13.1）；`AggregateError` + capture 有悬空 junction = 脏 capture（13.2）；`AggregateError` + 冷启动/首次准备 = 重试 reload（13.3，不要改超时）。
- **改完 dist 后优先用 `plugins reload` 验证**：不用重启应用；`channels status --probe` 在 CLI 侧偶尔显示 config-only（连不上网关），以网关日志 `[qqbot] … gateway READY` / `weixin monitor started` 为准。

## 5.0 GA 发布检查清单（2026-11-14）

- [x] `package.json`/`package-lock.json` = `5.0.0`
- [x] `CHANGELOG.md` 有 `[5.0.0]` GA 段
- [x] 三项 typecheck（node / web / vue）通过（`.vue` 走 vue-tsc + ratchet 基线）；`npm run build` 通过
- [x] 全量 `npm run accept`：96 套（2026-11-14 GA 时口径；accept×91 + e2e×4 + smoke；0 失败；Recorder 项数见 `test/accept-result-*.json`，`obsidian-local-model` / `obsidian-local-embedding` 两套共 16 项未落 JSON）+ `node:test` 21
- [x] `npm run check:boundary`：pluginHostBoundary=0 / pluginHostTypeOnly=0 / managerElectron=0（扫描 2 个域目录）
- [x] 插件边界：生产 NODE_OPTIONS + env 白名单；安装器保留 id/独立 plugin-data；TOFU 指纹持久化
- [x] C1 自签/TOFU 包签名与 CLI；C2 安装/更新/回滚；C3 矩阵；C4 索引/吊销框架（官方/伙伴根密钥由发布流水线注入）；C6 schema/配置；C8 审计/诊断/kill switch；C5 安装→启动→更新→回滚 e2e
- [x] 4.x 不开放第三方安装；5.x 隔离默认开、显式 0 可关
- [x] 已知限制登记：空格 dataDir/用户名、Windows 卸载 e2e、无在线市场/第三方 UI（Phase 3）
- [x] 两次独立终检（事实核对 + 对抗复核）通过后打 `v5.0.0` tag（最后一轮会话键 scoping 修复由 R6 + final7 覆盖，未再第三轮复核，已披露）
- [x] `release/5.0` 合并到 GA 提交并推送

---

## 自签插件发布（B：自签自用）

> 适用：只发布自己开发的插件，不做官方/伙伴市场。详细规范见 [PLUGIN-DEV-GUIDE.md](PLUGIN-DEV-GUIDE.md)。

1. **keygen（仅一次）**：`node scripts/umi-plugin.mjs keygen --out D:\release\umi-plugin-key.json`；私钥只放发布机/CI secret，不入库、不随包发。
2. **构建 main.js**：按插件构建方式产出 `main.js`（pack 只接受已存在的 main.js）。
3. **签名打包**：
   ```powershell
   node scripts/umi-plugin.mjs pack --source plugins\<id> --out D:\release\<id>-<version>.umi-plugin --key-file D:\release\umi-plugin-key.json --include-public-key
   ```
4. **验签**：`node scripts/umi-plugin.mjs verify --file D:\release\<id>-<version>.umi-plugin --allow-self-signed`。
5. **安装/升级**：设置页选择包/URL → 首次确认 TOFU 指纹（trust=self）→ 安装；同 keyId 升级免确认；换 key/指纹会被拒。
6. **回滚/卸载**：管理页回滚上一版本（带数据快照）；卸载默认保留数据，删数据需显式选择。
7. **key 泄露处置**：用 `recordPluginRevocation` 吊销 key/fingerprint → 开安全模式/总开关停用 → 通知用户卸载/重装新 key 包；已装插件不会因吊销自动停，需配合安全模式。
8. **发布后自查**：干净数据目录跑「安装→启用→升级→回滚→卸载」，覆盖空格/中文路径、代理/断网。
