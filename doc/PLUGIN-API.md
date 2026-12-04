# 插件 API v1.0（Phase 0 冻结）

> 状态：**v1.0（2026-11-13，Phase 0 冻结）**｜适用：4.3.0 起的官方内置插件；5.0 起的受控第三方插件
> 上位计划：[PLAN-5.0-EXTENSIBILITY.md](PLAN-5.0-EXTENSIBILITY.md)
> 冻结范围：manifest/生命周期/`ctx` 核心（db/ipc/jobs/kv/secrets/config/services）/错误码/DDL+DB 白名单/兼容元数据。**B0 ADR 已定稿（PLAN §3.1.4）**。
> **信任边界**：4.x 只发现随包 `resources/plugins/`（内置）；没有第三方发现/安装路径，kernel 向内置插件注入全部服务。第三方 trust/权限/隔离在 Phase 1 落地，不属于本文件已冻结的 v1 承诺。
> Phase 1 增量（不改已冻结签名）：permissions allowlist、configSchema、async/事件流 RPC、第三方 UI；这些条目在冻结时标 ❌（5.0 实现进度见下表），**不阻塞 Phase 0 出口**。`onDemand` 已在 A3a 删除（声明即 `MANIFEST_INVALID`）。
> 原则：**第三方可见面 = 显式 allowlist；官方 internal 不等于公开 API。**

> ⚠️ **实现状态（2026-12-02 release/5.0 实测）**：官方插件统一 `@umi/plugin-sdk/*`（A2）；第三方 permissions/configSchema/隔离/安装已在 5.0 GA 落地；`onDemand` 已删除（A3a）；`contributes.settings/commands` 已由宿主收集并在插件管理页展示。
>
> **SDK 入口分工**：`@umi/plugin-sdk/public` 的类型描述**第三方 isolated** 语义（config 只读快照、notifications Promise、host 仅 version/platform）；官方 in-process 插件用 `@umi/plugin-sdk/official`（同步 config 等）。逐项状态见下表。

| 能力 | 当前 | 目标 WP |
| --- | --- | --- |
| SDK 分层（public/official-*/client*/testing） | ✅ 骨架（无 alias/注入） | A2 → A3b |
| manifest `apiVersion` / `engines.host` 校验 | ✅ A4（hostVersion 注入；缺省不限制） | A4 |
| permissions allowlist / 未知键 fail-closed | ✅ 已落地（manifest 申请 / 设置页授权撤销 / broker 拒绝 / 审计；`plugin-permissions` 14/14） | A3a/B2/B3 |
| `ctx.services` 子进程代理（JSON RPC → 宿主服务） | ✅ B3 原型（serviceFactories；权限 broker 前置） | B3 |
| migrations DDL 白名单 / 禁 ATTACH/VACUUM | ✅ A3a | A3a |
| `ctx.db.request` 收窄（官方 `<table>.<op>`） | ✅ A3a（禁 migrate/maintenance/shutdown） | A3a |
| async 第三方可见面 / 事件流 RPC | ✅ 第三方 visible 面 async 化（notifications Promise、config 只读快照；A3a）；事件流 RPC 已支持 `startStream/pollStream/cancelStream`（A3a；第三方直接 `stream` 仍拒绝） | A3a/A1 |
| configSchema / config.onChange | ✅ configSchema（manifest 校验 + 安装/运行期按 schema 校验 + 设置页渲染；`required`/`min-max`/`minLength-maxLength`/`items`/`additionalProperties:false` 均已实现，见 `pluginConfigSchema.ts`）；config.onChange ❌ 未实现（第三方 `ctx.config` 是启动快照，保存走宿主 `plugin:config:set`） | A4/B2 |
| 插件 IPC 统一 `{ok,data}` 信封 | ⚠️ 官方插件手工包 | A3a |
| `test/plugin-contract.accept.mjs` | ✅ A5（templates/plugin） | A5 |
| 状态文件 schema 版本 | ✅ A4（v1 wrapper + 旧 flat 兼容） | A4 |
| `onDemand` 懒激活 | ❌ 已删除（A3a 决定不做；声明即 `MANIFEST_INVALID`） | — |

---

## 〇、范围与版本

- `apiVersion`：整数 major（v1 = `1`）；不兼容变更升 major。
- 宿主兼容：manifest `engines.host` 声明宿主版本范围；宿主拒绝不满足的插件。
- 兼容承诺：N / N-1 两个 API major、至少 6 个月弃用窗口（PLAN-5.0 D8）。
- 官方插件也走同一公开面；官方 internal 能力需通过 `/official` 子路径显式引入，并在 manifest 中标记 `trust: official`（由宿主签名/内置来源判定，插件不得自声明）。

---

## 一、生命周期

```ts
export interface PluginModule {
  activate(ctx: PluginContextV1): void | (() => void) | Promise<void | (() => void)>
  deactivate?(): void | Promise<void>
}
```

| 阶段 | 行为 |
| --- | --- |
| `discovered` | 宿主发现入口；不执行代码 |
| `validated` | manifest / apiVersion / engines / permissions / configSchema 校验通过（A4：apiVersion/engines 已实现；permissions/configSchema 已随 5.0 落地） |
| `activated` | 注册物生效；状态可查询 |
| `deactivated` / `disabled` / `failed` | 不服务；保留数据；错误带 code/stage |
| `activating` / `deactivating` | **A3a/B1 目标**：当前实现为同步状态迁移 + disposer 栈；进程版增加显式过渡态 |

硬规则：

- 注册物（IPC、定时器、事件订阅）必须返回/登记 disposer；停用由宿主 LIFO 清理。
- `activate` 返回的 cleanup 与 `onDispose` 都只执行一次；超时/停用后的迟到 cleanup 由宿主兜底。
- 插件失败只影响自身；宿主继续运行。
- `contributes.settings/commands`：宿主侧收集并在插件管理页展示设置页入口与命令列表（A3a）；命令只做可发现性，不静默执行插件代码，快捷键/命令面板执行属后续小批。
- `onDemand`：A3a 已决定删除，manifest 声明 `onDemand` 会 `MANIFEST_INVALID`（懒激活入口未实现前不再保留“声明了但不生效”的状态）。

---

## 二、manifest（v1 + Phase 2 扩展）

```json
{
  "id": "example",
  "name": "示例插件",
  "version": "1.0.0",
  "apiVersion": 1,
  "engines": { "host": ">=5.0.0 <6.0.0" },
  "description": "一句话说明",
  "permissions": {
    "fs": { "read": ["docs"], "write": ["cache"] },
    "network": ["api.example.com"],
    "http": ["api.example.com"],
    "services": ["db", "kv", "http", "dialog"]
  },
  "configSchema": { "type": "object", "properties": {} },
  "defaultEnabled": false
}
```

校验规则：

- `id`：`^[a-z][a-z0-9-]*$`；保留字 `host`/`plugin`/`system`/`app`/`umi` 及后续登记项禁止。
- `apiVersion` 允许 `0..宿主 HOST_API_VERSION` 的整数（**缺省 HOST_API_VERSION**）；宿主只支持 N/N-1：`0` 可用但标记弃用，`N+1`/过旧拒绝。`engines.host` 若声明必须可解析（缺省不限制）；声明了但宿主不满足 → 注册期拒绝（`MANIFEST_INVALID`，field=apiVersion/engines.host）。
- `permissions` 形状固定为 `{fs:{read?,write?}, network?, http?, services?}`：
  - `fs` 只允许插件目录/数据目录内的相对路径，禁绝对路径、`..`、盘符、空白/控制字符；未知键 fail-closed。
  - `network` 为域名 allowlist；`*.` 只匹配子域，不匹配裸域。
  - `http` 为 `ctx.services.http.fetch` 的域名 allowlist（同样支持 `*.` 子域）；**只认显式 http，不回退 network**。
  - `services` 只允许公开服务清单（`db/openclaw/notifications/kv/secrets/voice/http/dialog`）；`config` 不对第三方开放，也不能写进 `permissions.services`——第三方 `ctx.config` 是宿主**无条件注入**的启动快照，保存走宿主 `plugin:config:set`，不需要也不应该申请 config 服务。
  - 未知键/未知服务 **fail-closed**，不做静默忽略。
- `configSchema` 仅 JSON Schema 子集（见 §七）；超限拒绝。
- `capabilities` 与 `inject` 必须一致（A3a 合并校验）：
  - 服务能力映射：`host.db.v1`→`db`、`host.openclaw.v1`→`openclaw`、`host.notifications.v1`→`notifications`、`host.kv.v1`→`kv`、`host.secrets.v1`→`secrets`、`host.http.v1`→`http`、`host.dialog.v1`→`dialog`；声明了服务能力就**必须**把对应服务放进 `inject`，否则注册期 `MANIFEST_INVALID`（field=inject）。`host.config.v1` 仅官方 internal（第三方 config 走只读快照）。
  - 表面能力 `host.ipc.v1` / `host.jobs.v1` / `host.ui.slot.v1` 由 `ctx`/renderer 直接提供，不需要 inject 服务。
  - **第三方运行期注入的是 `permissions.services`（不是 `inject`）**：声明服务能力时，对应服务必须出现在 `permissions.services`；`inject` 只做格式/公开 allowlist 校验。官方内置仍按 `inject` 注入。
  - 第三方校验只在**预览/安装时**执行一次：`InstallRecord` 不存 capabilities/inject，启动不再重读清单；若未来把 inject 变成第三方生效字段，必须在启动时从包目录重校验。
  - 第三方 `inject` 只允许 `host` + 公开服务 allowlist；内部能力（`consent/abort/hostOps/legacyDb`）安装期直接拒绝（`PACKAGE_MANIFEST_INVALID`）。
  - `contributions.settings/commands`：宿主收集并展示；settings 必须是本插件路由（`/<id>/` 前缀），commands 只做可发现性。
- 官方插件可省略 `permissions`（可信默认），第三方必须显式声明。
- `channels` 仅官方可租用；第三方必须为空。
- `trust` 不是 manifest 字段；由包签名/内置来源决定。

---

## 三、公开上下文（allowlist）

```ts
interface PluginContextV1 {
  readonly id: string
  readonly version: string
  readonly host: { version: string; platform: string }
  readonly logger: PluginLogger
  readonly jobs: PluginJobs
  /** 官方：仅 manifest.inject 含 config 时存在（同步 API）；第三方：启动配置快照（只读，不暴露 get/set） */
  readonly config?: PluginConfigSnapshot // 第三方启动快照；官方见 @umi/plugin-sdk/official
  readonly services: {
    db?: PluginDbApiV1
    kv?: PluginKvApi
    secrets?: PluginSecretsApi
    notifications?: NotificationsApi
    openclaw?: OpenClawProxyApi
    http?: PluginHttpApi
    dialog?: PluginDialogApi
  }
  registerIpc(method: string, handler: PluginIpcHandler): void
  onDispose(fn: () => void | Promise<void>): void
}
```

### 3.1 公开面

| 能力 | 方法 | 约束 |
| --- | --- | --- |
| `logger` | `info/warn/error(message, meta?)` | 不写密钥；日志带插件 id |
| `jobs` | `every(ms, fn, {name?})`、`timeout(ms, fn, {name?})`、`count()` | 返回取消函数；停用清理；回调 async |
| `config` | 第三方：**只读快照**（`PluginConfigSnapshot`，启动时注入；保存经宿主 `plugin:config:set`）。官方 in-process：同步 `get/set/all` | 受 `configSchema` 校验；变更后宿主 stop→start 重建以刷新快照；第三方无 `onChange` |
| `db` | `list/get/create/update/remove/metaGet/metaSet/migrate` | 参数化；表白名单；无 `path/request/backup`；无裸 SQL |
| `kv` | `get/set/keys`（async） | 本插件命名空间 |
| `secrets` | `get/set/clear/keys/available` | 仅本插件 `plugin:<id>:*`；不可读宿主密钥 |
| `notifications` | `show({title, body, silent?}): Promise<void>`（第三方经 JSON RPC，A3a async 化） | 仅标题/正文 |
| `openclaw` | `status()`、`chat()`（`stream` 预留） | 仅模型调用；会话键强制 `conv:plugin:<id>:*` 且剥离 `projectId`；不返回 port/baseUrl/token；错误 message 为固定安全文案；第三方 v1 不支持流式；不可发渠道 |
| `http` | `fetch(request)` | 仅 manifest `permissions.http` 域名；经宿主代理；超时/大小上限 |
| `dialog` | `pickFile(options)` | 仅文件选择；不暴露窗口对象 |
| `registerIpc` | `(method, handler)` | 仅 `plugin:<id>:<method>`；不含冒号/空白；停用卸载 |
| `onDispose` | `(fn)` | LIFO；只执行一次 |

### 3.2 官方 internal（不得出现在第三方运行时）

| 能力 | 说明 |
| --- | --- |
| `consent` | 用户协议宿主单源；第三方不可撤销/读取 |
| `abort` | 宿主退出中止登记；第三方用 `onDispose` |
| `hostOps` | 通知/外发/旧库定位等宿主副作用 |
| `legacyDb` | 旧库只读迁移入口 |
| `ctx.host.dataDir` / `paths` | 宿主路径；第三方 `ctx.host` 只有 version/platform（A3a）。**已知边界**：isolated child 的 `process.cwd()` 仍在 dataDir 下（`plugin-runtime/<hostVersion>`），可通过 `../..` 推出 dataDir 前缀；init 载荷已不含 dataDir，cwd 收窄为后续隔离项 |
| `registerChannelIpc` | 历史命名空间租约；仅官方 |
| `db.path/request/backup` | 逃生门；仅官方 internal，第三方禁止 |

官方通过 `@umi/plugin-sdk/official` 引入 internal；第三方仅允许 `@umi/plugin-sdk/public`，pack 时 official/client 会被拒绝。

### 3.3 手动触发约定（5.0 管理页）

第三方插件可 `ctx.registerIpc('run', handler)` 暴露手动触发入口；宿主「插件管理」页对已安装插件提供「运行一次」按钮，经 `plugin:isolated:invoke` 调用 `run`，返回值以字符串/JSON（截断 200 字符）展示在提示行，仅用于无 UI 插件的调试与验收。非 running（保存配置重启失败/熔断/未启动）时卡片改为显示「启动」按钮，经 `plugin:isolated:start` 调 `startInstalledRecord` 恢复进程（未安装 → NOT_FOUND，已 running 幂等）；running 时保留「运行一次」。未注册 `run` 时调用失败，管理页按 `PLUGIN_NOT_FOUND` 提示「该插件未提供 run 方法」。管理页读取的是 `plugin:isolated:invoke` 的**原始信封**（`{ok,data}` / `{ok:false,error}`）判断 code：`contextIsolation` 下 `contextBridge` 只保留 Error 的 message/name，自定义 `code` 属性会在跨桥时丢失（electron#25596）。

---

## 四、异步与事件/流式 RPC

- 所有第三方可见方法 **async**；不得依赖同步返回值。
- 事件/流式响应用统一信封：

```ts
type PluginStreamEvent =
  | { type: 'chunk'; id: string; data: unknown }
  | { type: 'done'; id: string; data?: unknown }
  | { type: 'error'; id: string; error: { code: string; message: string; details?: unknown } }

interface PluginIpcHandler {
  // TODO(A3a)：当前第二参是 Electron event；RPC 事件契约落地前第三方不得依赖
  (payload?: unknown, context?: unknown): unknown | Promise<unknown>
}
```

- 第三方不接收 Electron `IpcMainInvokeEvent`；`event.sender` 相关流式由宿主 supervisor 转成事件通道（A1 定稿）。
- **第三方流式走事件流 RPC**：service bridge 只传 JSON，流式 handle（AsyncGenerator/Promise/函数）过不了 structured clone。第三方不能用 `ctx.services.openclaw.stream`（bridge 拒绝 NOT_FOUND / adapter 抛 `PLUGIN_OPERATION_FAILED`），改用 `startStream/pollStream/cancelStream`（A3a）。
- 取消：宿主提供 `AbortSignal`；插件应尽快停止并返回 `PLUGIN_ABORTED`。
- 超时：默认 30s（可配置）；超时返回 `PLUGIN_TIMEOUT`。
- 背压：高频 chunk 合并/限流，避免 IPC 淹没；上限在 B1 实测后定。

---

## 五、数据库与迁移

### 5.1 第三方 DB API

```ts
interface PluginDbApiV1 {
  migrate(): Promise<void>
  list<T>(table: string, query?: Record<string, unknown>): Promise<T[]>
  get<T>(table: string, id: unknown): Promise<T | null>
  create<T>(table: string, values: Record<string, unknown>): Promise<T>
  update(table: string, id: unknown, patch: Record<string, unknown>): Promise<{ changes: number }>
  remove(table: string, id: unknown): Promise<{ deleted: boolean }>
  metaGet(key: string): Promise<string | null>
  metaSet(key: string, value: string | null): Promise<{ changes: number }>
}
```

- ✅ 表白名单已落地（`electron/main/services/pluginSchema.ts`）：只允许 `CREATE TABLE` / `CREATE INDEX` / `ALTER TABLE ADD COLUMN`；`PRAGMA`/`INSERT`/`VACUUM` 等在迁移解析期拒绝。
- 禁止 `ATTACH` / `PRAGMA` / `VACUUM INTO` / `INSERT` / 任意 SQL；迁移由宿主执行并校验。
- 数据根：`ctx.db` 统一落 `<dataDir>/plugins/<id>/data.db`（官方/第三方同口径）；第三方配置/日志在 `<dataDir>/plugin-data/<id>/`。
- 迁移前备份；失败回滚；`migrate()` 幂等。
- 无 `path` / `request` / `backup`；备份由宿主在升级/迁移时自动做。

### 5.2 官方 internal

保留 `request('<table>.<op>')` 逃生门，✅ 已收窄为白名单方法（含 `<table>.upsert`）；`migrate`/`maintenance.vacuumInto` 不再经 `request` 暴露（`pluginSchema.ts`）。

---

## 六、权限

### 6.1 manifest → 能力映射

| permission | 授予 |
| --- | --- |
| `services: ["db"]` | 插件 DB API（`ctx.services.db`） |
| `services: ["kv"]` | 本插件 KV |
| `services: ["secrets"]` | 本插件命名空间下的 key |
| `services: ["config"]` | 插件配置 |
| `services: ["openclaw"]` | 宿主代理的模型调用 / 渠道状态（配额/策略由宿主） |
| `services: ["notifications"]` | 系统通知 |
| `services: ["voice"]` | 语音能力（仅公开面） |
| `fs.read/write` | 数据目录/插件目录内的相对路径 |
| `network` | 域名 allowlist（不强制拦截，仅审计/提示） |

- 默认拒绝；未声明即不存在（不是 undefined 回落）。
- 未知 permission 键/未知服务 fail-closed。
- 权限变更/撤销：broker 立即生效；运行中进程的 fs/network 需重启后生效（C2 实现）。
- 首次启用展示授权 UI；开发者模式仍需展示。

### 6.2 OpenClaw 边界

- 只给模型调用；会话键强制 `conv:plugin:<id>:*`（adapter 会**剥离 `projectId`**，无键时合成 `conv:plugin:<id>:default`）；不得进入 `conv:work:*` / `conv:<projectId>:*`。
- `status()` 只回 `{ready, endpointsEnabled, lastError?}`（`lastError` 只保留 `code` + 固定安全文案）；`chat()` 失败也只回 `code` + 固定安全文案，不拼原始 message（原始串可能含 URL/内网 IP/UNC 或盘符路径）；不返回 port/baseUrl/token；`ensureReady`/`getStatus`/`stream` 不对第三方开放（bridge 拒绝，第三方 v1 不支持流式）；不可调用渠道发送/网关控制。
- 配额/模型策略由宿主设置；超限 `PLUGIN_QUOTA_EXCEEDED`。

---

## 七、配置与 configSchema

- JSON Schema 子集：`type`（object/string/number/integer/boolean/array）、`properties`、`required`、`default`、`enum`、`minimum/maximum`、`minLength/maxLength`、`items`、`additionalProperties`（仅 `false` 生效）。`default` 由设置页播种为初值：仅顶层 string/number/boolean、且通过 enum/minimum/maximum/minLength/maxLength 子集校验时才播种；宿主不自动填充。设置页保存会把当前草稿落盘，默认值会随首次保存冻结（之后插件改默认，老用户不跟随）。
- 限制：总大小 ≤ 64KB、深度 ≤ 8、字段/元素总数 ≤ 200、单个字符串 ≤ 8KB；不支持 `pattern`/`$ref`/`oneOf`（出现即忽略）。超限/类型不符拒绝（`VALIDATION_ERROR`），拒绝时不落盘。
- 设置页只渲染 schema，不执行任意 HTML/JS；label/description 经过转义。
- 第三方 `ctx.config` 是启动快照（只读），**无条件注入**，不受 `permissions.services` 门控（config 不是公开服务，写进 services 会在安装期被拒绝）；没有 async `get/set/all/onChange`。保存一律走宿主 `plugin:config:set`：先按 `configSchema` 校验（旧字段可裁剪），落盘后 stop→start 重建隔离进程让新快照生效；失败不落盘。
- 设置页保存（宿主 `plugin:config:set`）后，正在运行的隔离子进程会被 stop→start 重建，让新的 `ctx.config` 快照立即生效；未运行时不自动拉起。重启失败只记日志并回 `warning`，配置本身仍已落盘。
- 非 running（crashed/starting/stopped）保存只写盘并回 `restarted:false` + `warning`；crashed/starting 的 supervisor 自动重拉仍用旧 spec，但可用管理页「启动」（`plugin:isolated:start`）按盘上新配置恢复（disabled 熔断同样先 stop 再重建；未启动/重启失败直接点「启动」即可）。

---

## 八、UI 贡献

- 官方插件：`renderer.ts` 的 routes/nav/slot/setup 保持现状（构建期装配）。
- 第三方 v1：**默认 headless**；无 routes/nav/slot/任意 Vue；设置页由 §七自动生成。
- **A 例外（2026-12-04）**：自签插件可在 `plugin.json` 声明 `ui`，经管理页 `uiTrust=allowed` 后由 `umi-plugin://` 在详情弹窗内加载。它与宿主同页运行，**可访问 `window.api`/DOM，不是权限 broker 下的受限 UI**；更新/回滚/换 key/吊销会重置信任。见 `doc/ADR-插件同页UI全信任.md`。
- 不可信第三方 UI 到 Phase 3：sandboxed iframe + postMessage 能力桥；不得同页访问宿主 store/`window.api`。

---

## 九、IPC 与错误

- 第三方通道：`plugin:<id>:<method>`（method 不含 `:`/空白）。
- 返回信封：`{ ok: true, data }` / `{ ok: false, error: { code, message, details? } }`。
- 错误码新增（A3a 落到 `ERROR_CODES`；`PLUGIN_NOT_FOUND` 已于 PLAN-5.0 P2 登记）：

| code | 场景 |
| --- | --- |
| `PLUGIN_NOT_FOUND` | 未注册/已卸载 |
| `PLUGIN_DISABLED` | 已停用/未启用 |
| `PLUGIN_API_INCOMPATIBLE` | 保留（v1 注册期用 MANIFEST_INVALID + field=apiVersion/engines.host；运行时兼容错误走此码） |
| `PLUGIN_PERMISSION_DENIED` | 未授权能力 |
| `PLUGIN_QUOTA_EXCEEDED` | 模型/资源配额 |
| `PLUGIN_TIMEOUT` | 调用超时 |
| `PLUGIN_ABORTED` | 取消 |
| `PLUGIN_CRASHED` | 子进程崩溃 |
| `PLUGIN_OPERATION_FAILED` | 通用操作失败（已有） |
| `PLUGIN_SIGNATURE_INVALID` | 签名/哈希失败（Phase 2） |
| `PLUGIN_INSTALL_FAILED` | 安装/更新失败（Phase 2） |
| `PLUGIN_PERMISSION_CONFIG_INVALID` | 权限/manifest 配置非法（B0 残余项） |

- 渲染端只按 `code` 分支；禁止 `message.includes()`。

---

## 十、SDK 分层

| 子路径 | 内容 | 可用方 |
| --- | --- | --- |
| `@umi/plugin-sdk/public` | 公开类型、`definePlugin`、错误码/manifest 类型（**A3a 加入**） | 官方 + 第三方 |
| `@umi/plugin-sdk/official` | kernel 契约全量（`definePlugin` / `PluginContext` / services 类型） | 仅官方 |
| `@umi/plugin-sdk/official-errors` | `AppError` / `ERROR_CODES` / 信封 | 仅官方 |
| `@umi/plugin-sdk/official-gateway` | gateway 类型 / 流助手 / parts | 仅官方 |
| `@umi/plugin-sdk/official-context` | 上下文预算 / 组装 / 截断 | 仅官方 |
| `@umi/plugin-sdk/official-knowledge` | 知识库解析 / 抓取 / pdfjs 资产（barrel 会链 mammoth/exceljs；只给需要解析的 main/domain） | 仅官方 |
| `@umi/plugin-sdk/official-import` | 旧库一次性导入 | 仅官方 |
| `@umi/plugin-sdk/official-db` | 数据库共享窄类型 | 仅官方 |
| `@umi/plugin-sdk/official-host` | 宿主 electron 适配（仅 main/ipc） | 仅官方 |
| `@umi/plugin-sdk/client` | 官方 UI 的 `PluginUiModule`/`PluginUiHost` 类型 | 仅官方 |
| `@umi/plugin-sdk/client-official` | 官方 UI 运行时共享（useToast / agreementGate / wizardGate / contentPrefill / photographyPresets） | 仅官方 |
| `@umi/plugin-sdk/testing` | 契约测试工具（fake host、断言） | 测试 |

- **A2 已落地（2026-12-02）**：`@umi/plugin-sdk/*` alias 在 tsconfig(node/web)、electron-vite(main/renderer) 与测试 esbuild（tsconfig paths）三处统一；仓内插件/模板已全部迁移，`pluginSdkLegacy=0` ratchet 锁死（再写相对路径即红）。
- **第三方包构建**：`umi-plugin pack` 在签名/压缩前调用 esbuild，把 `@umi/plugin-sdk/public` 静态打进 `main.js`（包自包含；只允许 public，official/client/testing 直接拒绝；electron 保持 external 由宿主提供）。宿主只注入 `ctx` 对象；`manifest.apiVersion`/`engines.host` 在安装/注册时检查，但 SDK 版本由插件作者在构建时自报（不 stamp，属弱契约，N/N-1 由发布审核兜底）。插件不得依赖宿主全局变量。
- official 拆成多个子路径而不是一个 barrel：避免 knowledge（mammoth/exceljs）、hostUi（electron）链进每个 domain bundle。
- 官方插件迁移期间允许 official-* / client-official；迁移完成后门禁只允许 SDK。当前 ratchet：host import 0，UI host import 4(+2 type；ConfirmDialog 是 .vue，保留直连), hostBridge 14（2026-11-30 PromptCenter 提示词设置页新增；useWorkStream 移入插件后必须经 hostBridge；官方 UI 内部，Phase 1 前不动）。

---

## 十一、版本与兼容

- `apiVersion` major：v1 插件只能在声明 `engines.host` 匹配的宿主运行。
- 宿主升级：N/N-1 兼容；不兼容明确拒绝，不静默加载。
- 弃用：至少 6 个月/两个 minor；N-1 插件在 `PluginStatus.deprecation`、安装态 `apiVersion`、预览/安装详情与「旧 API」徽标提示（当前不额外写日志）。
- 契约测试：`test/plugin-contract.accept.mjs` 用 `templates/plugin` 跑 v1 公开面（A5）；`test/plugin.accept.mjs` P63 锁 N/N-1 矩阵，`plugin-installer` C2-15/C2-16 锁安装/预览/回滚 apiVersion。
- 状态：`plugins-state.json` 带 `schema: 1` wrapper，旧 flat 格式可读（A4 已落地）。

---

## 十二、安全边界（必须写清）

- `utilityProcess` 是**进程隔离**，不是安全沙箱。
- `fs`/`child_process` 由 Node permission model 约束：**只走 `NODE_OPTIONS` 注入**（`execArgv` 实测无效）；`--allow-fs-read` 必须包含插件包入口目录，否则入口加载即 exit 1；子进程 env 显式白名单，不继承 `process.env`。
- 连带拦住 `worker_threads` / native addon / `process.binding`；但 `process._linkedBinding` 仍可用（残余）；`child-process-gone` 不覆盖 utilityProcess，监督必须用 `UtilityProcess.exit` + 心跳。
- **网络不承诺强隔离**：Node permission model 不拦 TCP；插件仍可能直连。v1 定位「受控/可审核第三方」，不是「任意不可信代码」。
- 禁 native module / `postinstall` / 任意子进程；包构建时静态检查 + 签名/审核。
- 签名：keyId/alg；宿主 keyring/吊销列表；自签 TOFU 指纹确认与变更告警。
- 日志脱敏；密钥永不写日志/配置/导出包。

---

## 十三、示例（公开面）

```ts
// 第三方与官方统一入口（A2）：构建期由 alias/tsconfig paths 解析；第三方 pack 把 SDK 静态打进 main.js
import { definePlugin } from '@umi/plugin-sdk/public'

export default definePlugin({
  async activate(ctx) {
    await ctx.services.db?.migrate()
    ctx.registerIpc('ping', async (payload) => ({ pong: true, echo: payload ?? null }))
    ctx.jobs.every(60_000, async () => ctx.logger.info('tick'), { name: 'tick' })
    return () => ctx.logger.info('cleanup')
  }
})
```

---

## 十四、Phase 1 增量（B0 已定稿的部分不再待定）

| # | 项 | 依赖 |
| --- | --- | --- |
| 1 | CJS/ESM 入口 | **B0 定稿**：CJS canonical；`.mjs`/ESM 可用，CJS 可 `import()` ESM |
| 2 | 事件/流式传输细节（MessagePort vs IPC） | **B0 定稿**：MessagePort RTT 中位 0.19–0.28ms；优先 MessagePort |
| 3 | 进程粒度（单插件/信任组） | **B0 定稿**：单插件单进程 + 懒激活 + 并发上限 4–6 |
| 4 | 网络残余风险的用户提示文案 | B0/A1：不承诺网络；审核/代理白名单降险 |
| 5 | `onDemand` 实现或删除 | ✅ A3a 删除 |
| 6 | configSchema 子集最终清单 | B2 |
| 7 | 权限预设（最小/模型/集成） | B2 |

---

## 十五、Phase 2 增量（P0 契约冻结，2026-11-14）

> 完整契约与版本门见 `doc/PLAN-5.0-EXTENSIBILITY.md` §5.0；本节只列对插件作者可见的变化。

| # | 项 | 冻结口径 |
| --- | --- | --- |
| 1 | 来源与运行形态 | `builtin`（官方 in-process）/ `isolated`（第三方 utilityProcess）；第三方永远 isolated |
| 2 | 包格式 | `.umi-plugin` zip：`plugin.json` + `main.js` + `SIGNATURE`；可选 `migrations/`、`icon.png`、`README.md`；禁 node_modules/.git/链接 |
| 3 | 签名 | `SIGNATURE` 为 Ed25519；覆盖排序文件哈希；keyId/指纹/等级由宿主 keyring 校验 |
| 4 | 信任 | official / partner / self(TOFU)；未签名包仅 dev；指纹变更需二次确认 |
| 5 | 权限 | 公开服务 db/openclaw/notifications/config/kv/secrets/voice/http/dialog；升级只收窄（http 域名同样求交），新增权限重新授权；本机/内网/IP 字面量不在 http allowlist |
| 6 | 路径 | 包 `<dataDir>/plugin-packages/<id>/<version>/`；数据官方 `<dataDir>/plugins/<id>/`、第三方 `<dataDir>/plugin-data/<id>/`；快照 `<dataDir>/plugin-backups/<id>/<timestamp>/` |
| 7 | 状态 | 进程六态不变；安装态 `installed/broken` 由 C2 引入（`installing` 中间态暂不做，崩溃恢复走安装事务日志） |
| 8 | configSchema | 设置页只渲染白名单子集（类型/默认/label/枚举）；禁 HTML/脚本 |

### 15.1 打包/验签 CLI

```bash
node scripts/umi-plugin.mjs keygen --out key.json
node scripts/umi-plugin.mjs pack --source ./my-plugin --out my-plugin-1.0.0.umi-plugin --key-file key.json --include-public-key
node scripts/umi-plugin.mjs verify --file my-plugin-1.0.0.umi-plugin --allow-self-signed
```

- `keygen` 输出私钥文件（0600），**不要提交仓库**。
- self 包必须 `--include-public-key`，首次安装由用户确认 TOFU；official/partner 由 keyring 解析 keyId。
- 安装/更新/回滚/卸载由宿主管理页或 IPC 执行；4.x 不开放入口。

### 15.2 安装态与审计

- 安装：`<dataDir>/plugin-packages/<id>/<version>/`；数据官方 `<dataDir>/plugins/<id>/`、第三方 `<dataDir>/plugin-data/<id>/`；快照 `<dataDir>/plugin-backups/<id>/` 默认保留 5 份。
- 安装/更新/回滚/卸载写 `<dataDir>/plugin-audit.log`（JSONL，无密钥/绝对用户路径）。
- 回滚恢复上一版本与对应数据快照；卸载默认保留数据。

---

*本文件是 API v1.0（Phase 0 冻结官方插件面）；第三方 permissions/configSchema 已在 5.0 GA 落地；onDemand 已删除；async 事件流已按 A3a 落地（startStream/pollStream/cancelStream），不改已冻结签名；破坏性变更升 major。Phase 2 增量只在 5.0 启用，4.x 不开放第三方安装。*
