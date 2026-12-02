# 插件开发规范（B：自签自用插件）

> 适用：Umi Claw 5.x，自己开发、以 `.umi-plugin` 自签侧载分发的插件。
> 上位契约：[PLUGIN-API.md](PLUGIN-API.md)；包格式/签名/索引见 [PLAN-5.0-EXTENSIBILITY.md](PLAN-5.0-EXTENSIBILITY.md)。
> 不做：官方/伙伴市场、官方 keyring、任意 iframe UI。

---

## 1. 分发模型

- 插件源码在仓库 `plugins/<id>/` 开发，构建出 `main.js`。
- 发布时用 `scripts/umi-plugin.mjs` **自签**成 `.umi-plugin`；用户通过「安装包/URL」侧载。
- 首次安装展示 TOFU 指纹并确认；同一 keyId 的升级免确认；换 key/指纹会被拒绝。
- 私钥只放发布机/CI secret，**绝不入库**；泄露按 §9 吊销。

## 2. 目录结构

```
plugins/<id>/
├── plugin.json          # 清单（id 必须等于目录名）
├── main.js              # 构建产物（pack 要求存在）
├── main.ts              # 源码入口
├── renderer.ts          # 可选：无第三方 UI（v1 不做）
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
  "engines": { "host": ">=5.0.0 <6.0.0" },
  "description": "一句话说明",
  "capabilities": ["host.ipc.v1", "host.jobs.v1"],
  "inject": ["host"],
  "activation": ["onStartup"],
  "defaultEnabled": false
}
```

- `id` 必须等于目录名；`apiVersion` 必填（当前 1）；`engines.host` 建议显式写。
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
| `ctx.config` | 启动快照，只读；保存走宿主设置页 |
| `ctx.services` | 按 manifest `inject` 注入；第三方走 JSON RPC（http/dialog/openclaw 等） |
| `ctx.logger` | 落 `<dataDir>/logs/plugins/<id>.log`，自动脱敏/轮转 |

第三方 `openclaw` 流式：用 `startStream/pollStream/cancelStream`，不要直接 `stream`（会被拒）。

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

# 2) 构建 main.js（示例；按插件实际构建方式）
npx esbuild plugins\<id>\main.ts --bundle --platform=node --format=esm --outfile=plugins\<id>\main.js

# 3) 打包 + 自签（SDK public 会自动打进 main.js）
node scripts/umi-plugin.mjs pack --source plugins\<id> --out D:\release\<id>-1.0.0.umi-plugin --key-file D:\release\umi-plugin-key.json --include-public-key

# 4) 宿主侧/发布前验签
node scripts/umi-plugin.mjs verify --file D:\release\<id>-1.0.0.umi-plugin --allow-self-signed
```

- **自签包必须加 `--include-public-key`**：宿主 keyring 没有该 keyId 时，验签只能从包内 `SIGNATURE.publicKey` 取公钥；不加会报 `PACKAGE_KEY_UNKNOWN`。
- 版本号遵循 `1.2.3`；升级保持同一 keyId，否则 TOFU 拒绝。
- 发布产物只发 `.umi-plugin`，不要发私钥/源码。

## 10. 安装、升级、回滚、卸载

- 首次安装：设置页选择包/URL → 预览显示 `trust=self`、`fingerprint`、`tofu=new` → 用户确认 → 安装。
- 升级：同 keyId + 新版本，直接安装/更新；升级保留 `<dataDir>/plugins/<id>/` 数据。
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
- 新增插件后跑 `npm run plugin:gen`；手改 `*.generated.ts` 会被门禁拒绝。
- 自签安装链路变更需补 `plugin-download`/`plugin-installer` 断言。

## 12. 发布 checklist

- [ ] `plugin.json`：id=目录名、version、apiVersion、engines.host、capabilities/inject 一致
- [ ] 只 import `@umi/plugin-sdk/public`
- [ ] 所有注册返回 disposer；无 `electron/main/**`/`src/**` import
- [ ] configSchema 用顶层标量；密钥走 `ctx.secrets`
- [ ] `main.js` 已构建；`keygen/pack/verify` 通过
- [ ] 真包安装→启用→升级→回滚→卸载（保留/删数据）在干净数据目录跑过
- [ ] 私钥未入库；泄露时有吊销步骤（`recordPluginRevocation` + 安全模式/卸载）
