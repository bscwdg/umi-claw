# 插件模板

> 这个模板只面向**自签侧载插件**（`.umi-plugin`，公开 SDK + utilityProcess 隔离）。仓库自带的 work / marketing 是官方内置插件，源码在 `plugins/`、随宿主构建，不走这条链路。

## 复制到哪

- 复制到**仓库外的独立目录**（例如 `D:\umi-plugins\<id>`），或仓库内不参与 `plugin:gen` 的目录（如 `examples/<id>`）。
- **不要复制到 `plugins/<id>/`**：`scripts/gen-plugin-entries.mjs` 会扫描 `plugins/*`，把它当内置入口随宿主构建（有 `main.ts` 时），自签插件会变成“装了但没走隔离”的假象；只放 `main.js` 也会因缺少 `main.ts` 直接报错。
- 建议把 `plugin.json` 的 `id` 改成目录名（官方内置插件强制；自签安装器从 manifest 取 id，不强制等于源目录名，但保持一致最省心）。
- 模板里的 `contributes.navGroup/routes` 是给官方 builtin 参考的；自签 isolated 插件没有 renderer，这两项不会渲染，可删。

## 约束

- 只 import `@umi/plugin-sdk/public`（第三方可见面）；不要 import `electron`、`electron/main/**`、`src/**`。
- 建议显式写 `apiVersion`（缺省时 `parseManifest` 会补 `HOST_API_VERSION`，但显式写更稳）；`engines.host` 模板写 `>=4.3.0 <6.0.0`，当前宿主 5.x 满足；目标宿主不同时按实际版本调整。
- `migrations/*.sql` 只允许 `CREATE TABLE` / `CREATE INDEX` / `ALTER TABLE ADD COLUMN`。
- 构建 `main.js` → `keygen` / `pack --include-public-key` / `verify --allow-self-signed` 的完整命令见 `doc/PLUGIN-DEV-GUIDE.md` §9；最小接入见同文件 §13。
- 自签包首次安装要确认 TOFU 指纹；同 keyId 升级免确认，换 key/指纹会被拒。
