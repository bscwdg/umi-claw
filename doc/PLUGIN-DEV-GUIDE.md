# 插件开发规范（B：自签自用插件）

> 适用：Umi Claw 5.x，自己开发、以 `.umi-plugin` 自签侧载分发的插件。
> 上位契约：[PLUGIN-API.md](PLUGIN-API.md)；包格式/签名/索引见 [PLAN-5.0-EXTENSIBILITY.md](PLAN-5.0-EXTENSIBILITY.md)。
> 不做：官方/伙伴市场、官方 keyring、任意 iframe UI。

---

## 1. 分发模型

- 官方内置插件（work / marketing）源码在 `plugins/<id>/`，随宿主构建，**不走本文档这条链路**。
- 自签侧载插件源码放**仓库外独立目录**（如 `D:\umi-plugins\<id>`），或仓库内不参与 `plugin:gen` 的目录（如 `examples/<id>`）；构建出 `main.js` 后再打包。**不要放 `plugins/`**：`scripts/gen-plugin-entries.mjs` 会扫描 `plugins/*` 并把它当内置入口随宿主构建，自签插件会变成“装了但没走隔离”的假象。
- 发布时用 `scripts/umi-plugin.mjs` **自签**成 `.umi-plugin`；用户通过「安装包/URL」侧载。
- 首次安装展示 TOFU 指纹并确认；同一 keyId 的升级免确认；换 key/指纹会被拒绝。
- 私钥只放发布机/CI secret，**绝不入库**；泄露按 §12（吊销步骤）/§13（常见错误）处置。

## 2. 目录结构

```
<source-dir>/            # 仓库外独立目录，或仓库内 examples/<id>；不要放 plugins/
├── plugin.json          # 清单（官方内置：id 必须等于目录名；自签建议一致）
├── main.js              # 构建产物（pack 要求存在）
├── main.ts              # 源码入口
├── renderer.ts          # 官方内置插件专用（构建期装配，第三方不用）
├── ui/index.js          # 可选：A 方案同页插件 UI（mount(container, ctx)），仅自签 + uiTrust=allowed
├── migrations/*.sql     # 可选：仅 CREATE TABLE/INDEX、ALTER TABLE ADD COLUMN
└── README.md
```

## 3. manifest（plugin.json）

```json
{
  "id": "example",
  "name": "示例插件",
  "version": "1.0.0",
  "apiVersion": 1,
  "engines": { "host": ">=4.3.0 <6.0.0" },
  "description": "一句话说明",
  "capabilities": ["host.ipc.v1", "host.jobs.v1"],
  "inject": ["host"],
  "activation": ["onStartup"],
  "defaultEnabled": false
}
```

- `id`：官方内置插件**必须**等于目录名（入口表强制）；自签插件安装器从 manifest 取 id、不强制等于源目录名，但**建议一致**。`apiVersion` 建议显式写（缺省时 `parseManifest` 补 `HOST_API_VERSION`；当前 1）；`engines.host` 建议显式写。
- `capabilities/inject` 必须与实际使用一致（`ctx.services` 使用 ⊆ inject，P58 锁）。
- 需要配置时加 `configSchema`（§7），需要权限时加 `permissions`（§6）。

## 4. 入口与生命周期

```ts
import { definePlugin } from '@umi/plugin-sdk/public'

export default definePlugin({
  async activate(ctx) {
    ctx.registerIpc('ping', async (payload) => ({ ok: true, data: { pong: true } }))
    ctx.jobs.every(60_000, () => ctx.logger.info('tick'), { name: 'tick' })
    return () => ctx.logger.info('cleanup') // 必须返回 disposer，宿主 LIFO 清理
  }
})
```

- 所有注册（IPC/jobs/服务）都要留 disposer；不要指望 `deactivate` 擦屁股。
- 不要 import `electron`、`electron/main/**`、`src/**`、`*.generated.ts`。
- 只从 `@umi/plugin-sdk/public` 取公开面；官方插件才用 `@umi/plugin-sdk/official-*`。

## 5. ctx 能力

| 能力 | 说明 |
|---|---|
| `ctx.db` | 每插件独立库；参数化 CRUD；禁裸 SQL/ATTACH/VACUUM |
| `ctx.kv` | 宿主统一偏好存储（`plugin:<id>:` 前缀） |
| `ctx.secrets` | `safeStorage`，按 `plugin:<id>:<key>` 命名空间；永不写日志/导出 |
| `ctx.jobs` | 定时任务，返回 disposer |
| `ctx.config` | 启动快照，只读，无条件注入；保存走宿主设置页（config 不是可申请服务） |
| `ctx.services` | 按 manifest `inject` 注入；第三方走 JSON RPC（http/dialog/openclaw 等） |
| `ctx.logger` | 落 `<dataDir>/logs/plugins/<id>.log`，自动脱敏/轮转 |

第三方 `openclaw` 流式：用 `startStream/pollStream/cancelStream`，不要直接 `stream`（会被拒）。

## 5.1 可选：同页插件 UI（A，自签）

仅自签插件、且宿主 `uiTrust=allowed` 后加载；它是**全信任**代码，与宿主主窗口同权，可调用 `window.api`，不是权限 broker。

```json
{ "ui": { "apiVersion": 1, "entry": "ui/index.js", "styles": ["ui/style.css"] } }
```

```js
// ui/index.js —— ESM；宿主用 Shadow DOM 挂载
export function mount(container, ctx) {
  container.textContent = `插件 ${ctx.pluginId}`
  // ctx.invoke(method, payload) → 原始信封 { ok, data } / { ok:false, error }
  return () => { /* 可选清理 */ }
}
```

- 入口/样式必须在包内 `ui/` 下，且进 `SIGNATURE` 文件集；更新/回滚/安全模式/总开关/吊销会重置或阻止信任；
- 宿主通过 `umi-plugin://<id>/ui/...` 加载，CSP 显式放行；不要访问网络/外链资源；
- 开启前宿主必须弹全信任确认；插件开发文档不要把它描述成沙箱 UI。

## 6. 权限与安全

- manifest 申请 `permissions`（网络域名、文件选择等），设置页授权/撤销；broker 前置拒绝。
- 进程是 **utilityProcess 隔离**，不是安全沙箱；不要声称“沙箱”。
- 网络不承诺强隔离；需要外网走宿主 `ctx.services.http`（域名白名单）。
- 禁止 native module / postinstall / 任意子进程。

## 7. configSchema（设置页）

- 支持子集：`type/properties/required/default/enum/minimum/maximum/minLength/maxLength/items/additionalProperties:false`。
- **规范要求：配置字段用顶层标量**（string/number/boolean）。对象/数组默认值当前不播种，设置页也不渲染结构化编辑器。
- `default` 会在设置页作为初值；用户保存后默认值落盘冻结（之后插件改默认，老用户不跟随）。
- 保存先按 schema 校验（旧字段可裁剪），落盘后 stop→start 隔离进程让新快照生效；失败不落盘。

## 8. 数据库迁移

- `migrations/*.sql` 只允许 `CREATE TABLE`、`CREATE INDEX`、`ALTER TABLE ADD COLUMN`。
- 迁移幂等、可重入；迁移前宿主自动备份。
- 表名/列名走白名单；禁止裸 SQL、ATTACH、VACUUM。

## 9. 构建、签名、发布（自签）

前置：插件源码能构建出 `main.js`（TS 用仓库内 esbuild 构建；pack 只接受已存在的 `main.js`）。

```powershell
# 1) 生成签名 key（只做一次；key 文件含私钥，放发布机/CI secret）
node scripts/umi-plugin.mjs keygen --out D:\release\umi-plugin-key.json

# 2) 构建 main.js（<source-dir> 是仓库外独立目录，如 D:\umi-plugins\<id>）
#    --external 让 SDK 保持 bare import，pack 再用仓库内 alias 静态打进 main.js
npx esbuild <source-dir>\main.ts --bundle --platform=node --format=esm --outfile=<source-dir>\main.js --external:@umi/plugin-sdk/public

# 3) 打包 + 自签（SDK public 会自动打进 main.js）
node scripts/umi-plugin.mjs pack --source <source-dir> --out D:\release\<id>-1.0.0.umi-plugin --key-file D:\release\umi-plugin-key.json --include-public-key

# 4) 宿主侧/发布前验签
node scripts/umi-plugin.mjs verify --file D:\release\<id>-1.0.0.umi-plugin --allow-self-signed
```

> **以下命令必须在仓库根目录执行**：`scripts/umi-plugin.mjs` 与 `scripts/plugin-sdk-bundle.mjs` 内部用相对 cwd 的 `resolve()` 找 `data/tmp`、`plugin-sdk/src`；在别处执行会 ENOENT。

- **自签包必须加 `--include-public-key`**：宿主 keyring 没有该 keyId 时，验签只能从包内 `SIGNATURE.publicKey` 取公钥；不加会报 `PACKAGE_KEY_UNKNOWN`。
- 版本号遵循 `1.2.3`；升级保持同一 keyId，否则 TOFU 拒绝。
- 发布产物只发 `.umi-plugin`，不要发私钥。注意：`pack` 会把源码目录里的文件（含 `main.ts`）一起打进 zip，发布前确认包里没有密钥/内部资料。

## 10. 安装、升级、回滚、卸载

- 首次安装：设置页选择包/URL → 预览显示 `trust=self`、`fingerprint`、`tofu=new` → 用户确认 → 安装。
- 升级：同 keyId + 新版本，直接安装/更新；升级保留 `<dataDir>/plugin-data/<id>/`（config 等）与 `<dataDir>/plugins/<id>/`（ctx.db）数据。
- 回滚：管理页对已装插件提供回滚到上一版本（带数据快照）。
- 卸载：默认保留数据；`keepData=false` 删除数据；失败不半删（tombstone）。
- 崩溃：安装事务日志在启动时回收半装目录/标记 broken。

## 11. 测试与检查（提交前）

```powershell
npm run typecheck:node
npm run typecheck:web
npm run check:boundary
node test/plugin-contract.accept.mjs
node test/plugin-package.accept.mjs
node test/plugin-installer.accept.mjs
node test/plugin-package-format.accept.mjs
```

- 模板契约：`templates/plugin` 必须能通过 `plugin-contract`。
- **官方内置插件**新增到 `plugins/` 后才需要跑 `npm run plugin:gen`；自签侧载插件放仓库外/`examples/`，不进入口表，不需要也不应该跑。
- 自签安装链路变更需补 `plugin-download`/`plugin-installer` 断言。

## 12. 发布 checklist

- [ ] `plugin.json`：id=目录名、version、apiVersion、engines.host、capabilities/inject 一致
- [ ] 只 import `@umi/plugin-sdk/public`
- [ ] 所有注册返回 disposer；无 `electron/main/**`/`src/**` import
- [ ] configSchema 用顶层标量；密钥走 `ctx.secrets`
- [ ] `main.js` 已构建；`keygen/pack/verify` 通过
- [ ] 真包安装→启用→升级→回滚→卸载（保留/删数据）在干净数据目录跑过
- [ ] 私钥未入库；泄露时有吊销步骤（`recordPluginRevocation` + 安全模式/卸载）

---

## 13. 最小自签插件接入（测试插件用）

> 只适用于自己开发、以 `.umi-plugin` 侧载的插件。仓库自带 work / marketing 是官方内置插件，不走这条链路。

1. **复制模板到独立源码目录**：`templates/plugin` → `D:\umi-plugins\<id>`（或仓库内 `examples/<id>`）；**不要**放 `plugins/`，否则会被 `plugin:gen` 当内置插件。
2. **改 manifest**：`id` = 目录名、`version`、`apiVersion: 1`、`engines.host`；入口只 import `@umi/plugin-sdk/public`。
3. **构建 `main.js`**（TS 用仓库内 esbuild；`pack` 会把 public SDK 静态打进 main.js，但 `main.js` 必须先生成）：
   ```powershell
   npx esbuild <source-dir>\main.ts --bundle --platform=node --format=esm --outfile=<source-dir>\main.js --external:@umi/plugin-sdk/public
   ```
   `--external` 是必须的：仓库没有 `node_modules/@umi/plugin-sdk`，bare esbuild 解析不到该 alias；`pack` 会用 `scripts/plugin-sdk-bundle.mjs` 的 alias 把它静态打进 `main.js`。
4. **签名打包 + 验签**（以下命令在**仓库根目录**执行；`--source` 指向第 1 步的独立目录）：
   ```powershell
   node scripts/umi-plugin.mjs keygen --out D:\release\umi-plugin-key.json
   node scripts/umi-plugin.mjs pack --source <source-dir> --out D:\release\<id>-<version>.umi-plugin --key-file D:\release\umi-plugin-key.json --include-public-key
   node scripts/umi-plugin.mjs verify --file D:\release\<id>-<version>.umi-plugin --allow-self-signed
   ```
5. **安装**：设置 → 插件管理 → 选择包（或 URL）→ 预览确认 `trust=self`、`fingerprint`、`tofu=new` → 安装；同 keyId 升级免确认。
6. **常见错误**：
   - `PACKAGE_KEY_UNKNOWN`：打包漏了 `--include-public-key`；
   - `PACKAGE_TOFU_MISMATCH`：换了 key/指纹，需吊销或重新确认；
   - `PLUGIN_PERMISSION_CONFIG_INVALID`：安装/数据路径含空格，当前 fail-closed（已知限制）；
   - `PLUGIN_INCOMPATIBLE`：`apiVersion` / `engines.host` 与宿主不匹配；
   - 安装后不生效：确认源码没放进 `plugins/`（会被当内置插件），并检查管理页是否处于安全模式/总开关。
7. **验收顺序**：干净数据目录 → 安装 → 启用 → 调一次 IPC → 升级（同 key）→ 回滚（带数据快照）→ 卸载（保留/删数据）。
