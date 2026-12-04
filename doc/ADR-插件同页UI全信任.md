# ADR：A 方案——全信任同页插件 UI

> 状态：已接受（2026-12-04，产品负责人确认）｜适用范围：Umi Claw 5.x 自签插件
> 关联：PLAN-4.0 §〇.7/§十七.3、PLAN-5.0 D3/C7、PLUGIN-API §八、AGENTS §9.4

## 背景

`ai-digest` 是第一个真实自签插件。它的设置、历史、运行入口如果只靠宿主渲染的
`configSchema` + IPC JSON，无法形成“插件自己的页面”。DSH 已经证明插件页面是可行
形态，但 DSH 的 client plugin 是宿主可信代码；Umi 的第三方插件原本在 `utilityProcess`
隔离，渲染层不信任它。

## 决策

1. **A = 全信任开发者 UI**：插件页面与宿主主窗口同页运行，可访问 `window.api`、
   宿主 DOM、终端、网关 token、插件管理与审批。它不是权限 broker 下的受限 UI。
2. **只对自己开发/自己安装的自签插件开放**；不做公共市场，不把 A 给不可信第三方。
3. **默认关闭**：安装记录 `uiTrust=blocked`；必须在管理页手动开启并确认全信任提示。
4. **逐插件 allowlist**：开启依赖安装态的 `ui` 声明；更新、回滚、换 key、吊销、
   卸载、安全模式、总开关都会重置/阻止 `uiTrust`。UI 代码变化必须重新确认。
5. **加载方式**：`umi-plugin://` 自定义协议 + CSP 白名单；主进程按
   `SIGNATURE` 文件集 + sha256 校验；只服务安装目录 `ui/` 下的文件；不支持 blob。
6. **契约**：插件 `plugin.json` 增加 `ui: { apiVersion: 1, entry, styles? }`；
   UI 入口导出 `mount(container, ctx)` / 可选清理函数；宿主在 Shadow DOM 内挂载。
7. **审批阀门不覆盖 A**：`umi-approval` 只管 OpenClaw 工具调用；同页 UI 直接调
   `window.api`，不经审批路由。文档与安装提示必须写清。
8. **不可信插件仍走 iframe**：保留 C7 `PluginSandboxFrame` 原型，作为未来第三方
   UI 的兜底；A 不替代它。

## 威胁模型（接受的残余风险）

- 插件 UI 能以当前 Windows 用户权限执行任意命令（通过 `terminal.runCommand`）。
- 可读/改宿主全部页面与会话内容，可调用 `plugins.install/uninstall/grantPermissions`。
- 可调用 `approvals.resolve` 批准 pending，或 `approvals.setGate` 关闭审批闸门。
- 死循环/内存炸弹可卡死主窗口；Vue 错误边界只接异常，接不住 hang。
- 同一 key 的更新会继承“已加载 UI”的能力；因此更新重置 `uiTrust` 是硬要求。
- `readInstalledUiFile` 运行期只复核包内 `SIGNATURE` 的 sha256，不重复验 Ed25519：
  防意外损坏/误替换，不防同 Windows 用户主动改包与 SIGNATURE。需要强威胁时用 OS 账户隔离。

## 必须遵守的实现顺序

1. ADR/契约修订（本文件 + PLAN/AGENTS/API/DEV-GUIDE）；
2. `umi-plugin://` 加载 spike（CSP/协议/路径/哈希/Shadow DOM/错误边界）；
3. 安装记录 `ui`/`uiTrust` 与 IPC；
4. 详情弹窗“插件页面”页签；
5. ai-digest 页面 + 0.2.0 包；
6. 全量 accept + 代码级对抗审查。

## 后果

- 相关硬规则必须显式改写，不能只在代码里“默认允许”。
- 未来若开放不可信第三方，A 不得直接复用；必须回 iframe 或独立窗口 + 独立 preload。
