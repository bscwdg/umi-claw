# Umi Claw 样式规范（Design Token & 组件类）

> 状态：**已落地（2026-11，release/4.0 分支）**；**2026-12 增设可读性/组件收口批次（§7 批次 6）**：主题文字三级色按 WCAG 对比度兜底、页面骨架改满宽、Toast 改全局单例宿主、补齐表格/弹出菜单/加载/空态/统计卡等组件规范。§7 迁移全部完成，门禁 src/plugins 组前七项归零、inlineStyle 按逐文件棘轮（见 §5 落地基线），本文档现为长期门禁依据；后续新页面/新组件必须照此编写，违规会被 `check-style-tokens.mjs` 与 `accept:ui` 的 U46~U48 棘轮拦截。
> 适用范围：`src/**`、`plugins/**/ui/**` 全部 `.vue` 与全局样式。Electron 桌面端固定像素场景，**单位只用 px，禁用 rem**。

## 0. 为什么要有这份规范

现状问题（2026-11 体检结论）：

1. 大肥鱼页引用了**根本不存在的变量名**（`--bg-primary` / `--bg-secondary` / `--border-color`），全部走 fallback 硬编码色，整个页面脱离主题系统，7 个主题切了不变色；
2. 全项目硬编码 hex 180 处、`rgba(255,255,255,*)` 15 处，浅色主题下白色半透明控件会"隐形"；
3. 按钮有 4 套体系（全局 `.btn-primary`、CharacterPage `.btn.primary`、ChannelsPage 重定义 `.btn`、10+ 种一次性按钮类），`btn-ghost` 是空类；
4. 圆角裸值 11 种（2~20px）、字号 px/rem 混用（0.7~1.3rem 算出 10.9px 这类怪尺寸）、间距无 token；
5. 19 个组件只有 1 个 `@media` 断点，固定 3/4 列网格在 900px 最小窗口下挤压；
6. 表单、弹窗、Toast 各页自制，无统一基类。

约束：`plugins/` 16 个组件**重度依赖全局类** `.btn` / `.card` / `.badge-*` / `.form-*`，因此全局类只做**向后兼容的增强**，旧类名一律保留语义。

---

## 1. 基本原则

1. **全局类 + CSS 变量是唯一样式入口**。scoped 样式只写页面独有的布局，不得重定义全局类、不得硬编码颜色。
2. **颜色只认变量**。除白名单外禁止 hex / `rgb()` / `rgba()` 裸值。
   - 白名单：`:root` 与 `themes.ts` 中的 token 定义、渠道品牌色（微信绿 `#10b981`、企微蓝 `#0082f0`）的定义处；
     桌宠透明窗口 `PetWindow.vue` 按整文件豁免（见 `STYLE_WHITELIST`）。
3. **静态 token 走 CSS `:root`**（间距/字号/圆角/高度/层级/动效，不随主题变）；**主题 token 走 `themes.ts` 派生**（颜色，随浅/深主题变）。
4. **单位只用 px**。间距、字号、圆角必须取 token，不得新写裸值。
5. **行内 `style=""` 只允许动态绑定**（`:style`），静态样式进 class。**门禁**：`check-style-tokens.mjs` 的 `inlineStyle` 对模板静态 `style="..."` 做逐文件棘轮（2026-12 起，存量 123 处只准降，新文件必须 0）。
6. 全局类修改必须保证 `plugins/` 现有类名与视觉语义不破坏。

---

## 2. Design Token

### 2.0 主题关联总图（新 token 挂在哪一层）

调用链：config store `applyCurrentTheme()` → `resolveTheme()` → `buildThemeVars(base, accent)` → `applyThemeVars()` 遍历返回对象写入 `<html>` 内联变量。**凡进入 `buildThemeVars` 返回对象的变量，切主题时自动更新，全项目 `var()` 引用即时生效，useTheme 无需改动。**

| 层 | 变量 | 随什么变化 | 挂载的组件 |
|---|---|---|---|
| ① 强调色层 | `--accent` / `-hover` / `-muted`（现有，保留） | 随 7 个预设 + 自定义 accent **实时变色** | `.btn-primary`、`.btn-outline`、输入框 focus 描边与 focus ring、导航激活态、`.toggle` 选中态、步骤序号、链接/`.link` |
| ② 语义色层 | `--success/danger/warning/info` 及三衍生（新增，进 `ThemeVars` 接口与 `buildThemeVars` 返回值） | 只随**浅/深模式**切换两套基础值，**不随 accent 色相变化** | `.btn-success/danger/warning`、`.badge-*`、`.alert-*`、状态点、错误文案 |
| ③ 表面层 | `--surface-1/2/3`、`--hover-overlay`（纯 CSS，不进 themes.ts） | `color-mix` 引用 `--text-primary`，而它由 base 派生 → **间接跟随任何主题底色** | 卡片次级底、tab、pill、hover 态 |
| ④ 静态层 | 间距/字号/圆角/高度/层级/动效（`:root` 常量） | 刻意不关联主题，所有主题下恒定 | 全部组件 |

设计决策：**语义色与品牌 accent 解耦**。红色表达危险/删除、绿色表达成功，不能因为用户把 accent 换成紫色就改变含义；跨主题保持色相稳定、仅按浅/深调整明度与 alpha，是设计系统的通行做法。品牌色（微信绿/企微蓝）同理固定，不进主题派生。

实现注记：`-muted` / `-border` 的 alpha 在浅/深主题下取不同值（浅底上同 alpha 视觉偏淡），在 `buildThemeVars` 内按 `isLight` 分两套，而非全主题统一 alpha。

### 2.1 主题色（`themes.ts` 派生，随浅/深主题切换）

现有 14 个变量（`--bg-base/surface/elevated/overlay`、`--border(-muted)`、`--text-*`、`--accent*`、`--shadow*`）**全部保留不动**。

**文字三级色（2026-12 收口，按 WCAG 对比度兜底）**：`themes.ts` 先按原「朝白/朝黑混合」的意图系数派生候选，再对 `base/surface/elevated/overlay` **四个表面取最差值**做 maximin 对比度兜底：7 个预设与常见深/浅自定义底色都达到 7/6/4.5；50% 中灰等极端底色数学上不可达，走 best-effort（四级文字最差表面仍 ≥4.5，语义色不保证）。

| Token | 用途 | 目标对比度 | dark 预设实测值 |
|---|---|---|---|
| `--text-primary` | 标题、正文主内容 | ≥7:1 | `#e7e7e8`（overlay 10.3） |
| `--text-secondary` | 说明、标签、次级正文 | ≥6:1 | `#b1b2b4`（elevated 6.9） |
| `--text-muted` | 时间戳、占位、辅助提示 | ≥4.5:1 | `#999a9c`（overlay 4.5） |

> 使用口径：**说明文字优先 `.text-secondary`/`.form-hint`**；`--text-muted` 只用于时间戳/占位等辅助信息（旧版它只有 2.4~2.9:1，是「插件页文字看不清」的根因，现已兜底到 ≥4.5）。全局工具类 `.text-muted` 已改为取 `--text-muted`（≥4.5），需要更高可读性的次级正文用 `.text-secondary`（≥6）。`test/theme-contrast.accept.mjs` 对 7 预设 + 代表性自定义主题逐项锁阈值。

新增 4 组语义色，每组 4 个衍生变量。基础色**深/浅两套且同时承担「文字色」**：深色主题取更亮的一套、浅色主题取更暗的一套，保证 `语义色文字 on 语义色-muted 底`（徽标/语义按钮/提示条）也 ≥4.5:1；`--*-hover` 再由基础色 `mix(±0.15)` 派生，`-muted` alpha 深色 `.10` / 浅色 `.12`（半透明底不能把同色系文字对比度再拉低一档）：

| Token | 深色主题 | 浅色主题 | 用途 |
|---|---|---|---|
| `--success` | `#56d364` | `#0c4a26` | 成功、运行中、已启用 |
| `--danger` | `#ffa39e` | `#8e1519` | 删除、停用、错误 |
| `--warning` | `#e3b341` | `#6b4200` | 警告、待确认、草稿 |
| `--info` | `#79b8ff` | `#0a4b8f` | 提示、信息、链接 |

每组另有 `-hover` / `-muted` / `-border` 三个衍生变量，以及**实底前景色 `--text-on-success/danger/warning/info`**：按语义色亮度自动取纯黑/纯白中对比度更高的一侧（toast、实心徽标用）。**禁止**在实底上写死 `#fff`。

**accent 前景/实底分离**：

| Token | 用途 | 派生规则 |
|---|---|---|
| `--accent` | 实底（主按钮底色、toggle 选中轨道、步骤圆点） | 主题 accent 原值 |
| `--accent-text` | accent 作前景：链接、导航激活、focus 描边、outline 描边 | 对背景做对比度兜底压暗/提亮，保证 ≥4.5:1 |
| `--text-on-accent` | accent 实底上的文字 | 按 accent 亮度自动取纯黑/纯白（7 个预设目前都取黑；carbon 主题修复了「近白 accent 上白字隐形」） |

**为什么 accent 要拆两个**：预设 accent 都是中高明度（紫/蓝/橙/绿），浅色主题下它当文字只有 2.0~2.6:1（导航激活、链接不可读）；而把它当按钮底色时白字也只有约 2.5:1。拆成「实底 accent + 自动前景」与「前景 accent-text」后，两种角色都能达标，且色相不变。

兼容别名（静态 `:root`，指向新 token，不进 themes.ts）：`--green→--success`、`--red→--danger`、`--yellow→--warning`、`--blue→--info`。

### 2.2 表面叠加层（纯 CSS，自动适配浅/深主题）

替代 VoicePage 等页面的 `rgba(255,255,255,.04~.12)`——这类写法在浅色主题下隐形。用 `color-mix` 反向引用当前文字色，深主题自动得到白叠加、浅主题自动得到黑叠加（Electron 30 / Chromium 124 支持，ChannelsPage 已有先例）：

```css
--surface-1: color-mix(in srgb, var(--text-primary) 5%, transparent);
--surface-2: color-mix(in srgb, var(--text-primary) 8%, transparent);
--surface-3: color-mix(in srgb, var(--text-primary) 12%, transparent);
--hover-overlay: color-mix(in srgb, var(--text-primary) 8%, transparent);
```

### 2.3 间距（静态，4px 栅格）

| Token | 值 | 主要用途 |
|---|---|---|
| `--space-1` | 4px | 图标与文字、紧凑间隙 |
| `--space-2` | 8px | 控件内 gap、行间距 |
| `--space-3` | 12px | 按钮组 gap、网格 gap |
| `--space-4` | 16px | 卡片内间距（紧凑）、表单组 |
| `--space-5` | 20px | 卡片标准 padding |
| `--space-6` | 24px | 内容区 padding、卡片间距 |
| `--space-8` | 32px | 分区之间 |
| `--space-10` | 40px | 页面底部留白 |

### 2.4 字号与行高（静态，px）

| Token | 值 | 用途 |
|---|---|---|
| `--text-xs` | 12px | 辅助说明、时间戳、表格小字 |
| `--text-sm` | 13px | **默认正文/控件文字** |
| `--text-base` | 14px | 弹窗正文、强调正文 |
| `--text-md` | 15px | 弹窗标题 |
| `--text-lg` | 16px | 卡片标题 |
| `--text-xl` | 18px | 页头数据、区块标题 |
| `--text-title` | 20px | 页面标题（h2） |
| `--text-hero` | 28px | 空状态大图标数字 |

行高：`--leading-tight:1.3` / `--leading-normal:1.5` / `--leading-relaxed:1.7`。
全局 `h1/h2/h3` 与各页标题统一引用上表，禁止再出现 10/11px 以下字号和 rem。

### 2.5 圆角（静态，5 档收编 11 种裸值）

| Token | 值 | 收编旧裸值 |
|---|---|---|
| `--radius-xs` | 4px | 2 / 3 / 4px |
| `--radius-sm` | 6px | 6 / 7 / 8px |
| `--radius-md` | 10px | 10 / 12 / 14px |
| `--radius-lg` | 16px | 16 / 20px |
| `--radius-pill` | 999px | 999 / 胶囊 / 20px 徽标 |

### 2.6 控件高度（静态）

`--control-h-sm:28px` / `--control-h-md:34px` / `--control-h-lg:40px`。
**同行控件同高**：同一行的按钮、输入框、下拉框必须同高（默认 md）。
**同一按钮区只允许一种尺寸档**（`.btn-sm` / 默认 md / `.btn-lg` 不得混排）；弹窗底部操作区尤其如此，关闭/取消不得小于确认/保存按钮。图标按钮 `.btn-icon`（可带 `.btn-sm`）是例外：它表达的是自身方形尺寸，不与并排文字按钮比高。

**尺寸档唯一口径（2026-11 按钮收口补充）**：

| 档位 | 高度 | 谁可以用 |
|---|---|---|
| `.btn-sm` / `.btn-icon.btn-sm` | 28px | 列表行内动作、表格行、卡片内第三顺位；**不得**与输入框并排 |
| `.btn`（默认 md） | 34px | 页面/卡片主次动作、弹窗底部、**与输入框/下拉框并排**、工具栏常规动作 |
| `.btn-lg` | 40px | 页面级单一主操作（控制台状态卡、Setup 完成页）；同区不得混档 |
| `.btn-icon` | 34×34 | 图标按钮；与 `btn-sm` 并排时用 `.btn-icon.btn-sm`（28×28），右上角弹窗关闭固定用这一档 |

- 高度只准来自 token。**禁止**模板内联 `style="height:…/min-height:…/padding:…/font-size:…"` 覆盖按钮尺寸；**禁止**在 scoped CSS 里重写 `.btn` / `button` 的尺寸（唯一例外：§3.9 登记的 Dashboard `<1100px` 响应式降档）。需要小/大档就挂 `.btn-sm` / `.btn-lg`；尺寸档必须写在静态 `class` 上，`:class` 只用于颜色修饰（动态档位门禁扫不到，登记为已知盲区）。
- **与表单控件同一行时按钮必须默认 md**：`.input-with-action`、`.search-row`、`.matter-add`、`.profiles-query-row` 这类「输入框 + 按钮」同一 flex 行，按钮挂 `btn-sm` 会比输入框矮 6px，属于违规。
- 同一语义在不同页面必须同档：弹窗右上角关闭统一 `.btn btn-icon btn-sm`（不得一处 34 一处 28）；列表行内「删除/编辑」统一行内档（`btn-sm`），不得有的行 sm 有的行 md。

### 2.7 阴影 / 层级 / 动效

```css
/* 阴影：保留现有 --shadow-sm / --shadow，新增一档 */
--shadow-lg: 0 12px 36px rgba(0,0,0,.35);
/* 层级 */
--z-banner:1900; --z-modal:2000; --z-popover:2050; --z-toast:2100; --z-pet:2200;
/* 动效 */
--duration-fast:.15s; --duration-normal:.2s; --ease-out:ease;
```

---

## 3. 组件类规范

### 3.1 按钮 `.btn`

基类：高 34px（`--control-h-md`）、padding 0 16px、字号 `--text-sm`、圆角 `--radius-sm`、gap `--space-2`，保留现有 hover/active/disabled 行为。

**颜色修饰符**（互斥，一个按钮只挂一个）：

| 类 | 样式 | 用途 |
|---|---|---|
| 无修饰 | 灰底描边（现状） | 次要动作、取消 |
| `.btn-primary` | 实色 `--accent` | 主动作，**每个按钮区只能有一个** |
| `.btn-success` | 绿描边浅绿底（现状保留） | 启动/确认类正向动作 |
| `.btn-danger` | 红描边浅红底（现状保留） | 删除/停用/退出 |
| `.btn-warning` | 黄描边浅黄底（**新增**） | 重试、风险提醒 |
| `.btn-ghost` | 淡表面底 + 细描边（**2026-11 从「透明无底」调整**：旧样式在深/浅主题下都看不出是按钮） | 卡片内弱动作、第三顺位 |
| `.btn-outline` | 透明/淡 accent 底 + accent 描边 + **主文字色**（浅色主题下 accent 直接当文字对比不足，2026-11 调整） | 次级但需要存在感的动作 |

**尺寸**：`.btn-sm`（28px）、默认（34px）、`.btn-lg`（40px）、`.btn-icon`（34×34 方形；`.btn-icon.btn-sm` 28×28）。尺寸档口径、同行同高与内联样式禁令见 §2.6，本节不再重复。

**品牌修饰**（仅渠道页）：`.btn-weixin`（`#10b981`）、`.btn-wecom`（`#0082f0`），色值定义在 `:root` 注释标明品牌白名单。

规则：
- 禁用态统一 `:disabled`，不另造类；
- **同一按钮区只允许一种尺寸档**：`.btn-sm` / 默认（md）/ `.btn-lg` 三者不得混排；弹窗底部操作区尤其如此，关闭/取消不得小于确认/保存按钮（默认同挂 md 档）。图标按钮 `.btn-icon`（可带 `.btn-sm`）不受此限，因为它不是并排文字按钮；
- 弹窗内按钮顺序：取消（无修饰）在左，确认动作在右；危险确认的确认钮挂 `.btn-danger`；
- 旧写法 `class="btn primary"` / `class="btn ghost"`（CharacterPage）迁移为 `btn btn-primary` / `btn btn-ghost`；
- `.btn` 也可挂在 `router-link` 等语义链接上（链接按钮），类与尺寸规则与 `<button>` 相同；
- 一次性按钮类收编：`.title-btn` 是标题栏窗口按钮特例（保留类名，32×28 固定、不进 `.btn` 体系）；`.docs-btn/.q-btn/.send-btn/.icon-btn/.help-btn/.notice-close/.link` 一律并入标准类——图标类改 `.btn btn-icon`（并排 `btn-sm` 时加 `.btn-sm`），文字类按语义改 `.btn` / `.btn-ghost` / `.btn-outline`，**不得再新增局部按钮类**。

**列表行内动作（2026-11 补充）**：同一行只放 2–3 个动作，按语义挂修饰类，不用无修饰 `.btn` 表示可操作状态（深/浅主题下容易与卡片底混在一起）：
- 编辑/编辑副本/新增 → `.btn-outline`（accent 描边，次级但有存在感）；
- 停用/删除 → `.btn-danger`；
- 恢复 → `.btn-success`（仅指列表行内的恢复；工具条「恢复内置全部」可继续用 `.btn-outline`）；
- 导出/刷新等第三顺位 → `.btn-ghost`。

**危险动作语义（2026-11 补充）**：颜色表达后果，不是装饰。
- 删除 / 卸载 / 移除 / 撤销权限 / 撤销同意 / 停用 → `.btn-danger`；
- **切换型按钮按当前状态动态挂色**：将进入「停用/撤销」态时挂 `.btn-danger`，进入「启用」态时挂 `.btn-primary`（或 `.btn-success`）；示例：`class="btn" :class="enabled ? 'btn-danger' : 'btn-primary'"`；
- **不算危险动作**（保持无修饰 `.btn`）：清空输入框/清空筛选、重置表单、清空聊天上下文、清空日志缓存——这些只重置视图或临时数据，不删持久内容（先例：CharacterPage「清空」聊天、Logs「清空」日志、ModelPicker「重置」表单）；
- 同一按钮区只允许一个 `.btn-primary`，其余用无修饰/ghost 拉开层级。

**按钮行与间距（2026-11 补充）**：
- 并排按钮优先放 `.btn-row`（全局类：`display:flex; align-items:center; gap:var(--space-2); flex-wrap:wrap`），不要给单个按钮写 margin 或页面各自重写 flex 布局；存量 `.flex gap-2` / `.actions` 可保留，新代码用 `.btn-row`；
- 按钮行与上方正文/标题的垂直间距 **≥ `--space-3`(12px)**，推荐 `--space-4`(16px)；与下方正文同样 ≥12px；父容器已有 flex `gap` 时依赖 gap，但 gap 不得小于 12px；
- 按钮之间 gap 用 `--space-2`(8px)，按钮组之间 `--space-3`(12px)；
- 禁止用内联静态 `style="margin-top:…"` 表达间距（用 `.mt-2/.mt-3/.mt-4` 工具类或页面 scoped 布局类）。

### 3.2 表单

- `.form-group`（纵向组，gap `--space-2`）、`.form-label`、`.form-hint`（xs 字、secondary 色）、`.form-error-text`（xs 字、`--danger`）；
- `.form-input` / `.form-select` / `.form-textarea`：高 `--control-h-md`（textarea 高度自适应、设 min-height）、圆角 sm、聚焦时 `border-color:var(--accent-text)` + `box-shadow:0 0 0 3px var(--accent-muted)`；
- **控件类型必须与类匹配（2026-12 门禁）**：`<select>` 只能挂 `.form-select`、`<textarea>` 只能挂 `.form-textarea`；把 select/textarea 挂成 `.form-input` 会继承输入框高度/尺寸语义（`accept:ui` U48 扫全仓拦截）。新增 `<input type="checkbox/radio">` 保持原生外观（`accent-color: var(--accent)`），不另造开关；
- 错误态：控件加 `.is-error`（danger 描边 + danger 淡底）；
- CharacterPage 的裸 `input/select` 全部改挂 `.form-input/.form-select`，删除 scoped 重定义；
- **多字段弹窗/表单（2026-12 收口）**：两列网格统一用全局 `.form-grid`（`repeat(2, minmax(0,1fr))`、gap `--space-4`），跨整行的文本域/复选框/JSON 区加 `.span-2`；**禁止在 scoped 里重定义 `.form-grid` / `1fr 1fr` 局部网格**（会盖掉全局断点与 gap）。`.form-group` 负责 label 在上、控件在下，禁止把 label 与 input 横排塞进同一 flex 行。

### 3.3 卡片 `.card`

统一为：bg `--bg-surface`、1px `--border`、圆角 md、padding `--space-5`。新增 `.card-compact`（padding `--space-4`）供密集列表使用。scoped 里不得再重定义 `.card`。
新增全局 `.empty-card`（2026-11 收编）：纵向居中、`gap: var(--space-3)`、`padding: var(--space-8) var(--space-6)`；插件页原有同名 scoped 布局可保留，但新空态一律挂全局类，按钮与正文间距不再各写一套。

**卡片头与区块标题（2026-12 收口）**：

- 卡片头部（标题 + 右侧状态/动作）统一 `.card-head`（flex、space-between、gap `--space-3`）；卡片标题 `.card-title`、副标题 `.card-subtitle`；
- 页面/卡片内的区块标题统一 `.section-title`（`--text-md`、600、`--text-primary`）。**禁止再写「muted 色的大号标题」**——标题承担层级，不能比正文还淡；标题与下文的间距用 `.mb-1/.mb-2/.mb-3/.mb-4` 工具类或页面布局类，不写内联 `style="margin-bottom:…"`；
- 可点选卡片（如服务商卡）用 `.card.card-compact` + 本地修饰类（只写 cursor/hover/active 的差异），不得在本类里重复 `border/background/radius/padding` 整套卡片外观。

### 3.4 徽标 `.badge`

保留 `.badge-green/red/yellow/blue`（plugins 在用），新增语义别名 `.badge-success/danger/warning/info` 一一对应；底色一律 `*-muted`、文字用对应语义色。
**扩展色相（2026-12 登记）**：需要非语义色（purple/orange/gray 等）时，在页面里新增 `.badge-xxx` **修饰类**，只覆盖 `background/color`，绝不在 scoped 重定义 `.badge` 本身；颜色必须引用 token（`--purple` / `--surface-*` / 语义色）或 `color-mix(...)`，禁止裸 hex。徽标文字对比度同样适用 §2.1 的 ≥4.5:1 目标（深/浅主题各核一遍）。

### 3.5 开关 `.toggle`

保留现有结构与类名，仅把硬编码尺寸替换为 token，选中色统一 `--accent`。

### 3.6 弹窗（从 ConfirmDialog 提升为全局类）

新增全局类（写进 style.css，scoped 弹窗迁移引用）：
`.modal-overlay`（fixed 遮罩 + blur，z-index `--z-modal`）、`.modal-card`（elevated 底、radius-lg、shadow-lg）、`.modal-header/-body/-footer`。
尺寸修饰：`.modal-sm`(400px) / `.modal-md`(560px) / `.modal-lg`(720px)，统一 `max-width:92vw`。
ConfirmDialog / ModelPickerModal / WizardModal / UserAgreementModal 四个弹窗迁移到该基类，删除各自的遮罩重定义。

**ConfirmDialog 尺寸选择（2026-11 补充）**：默认 `size="sm"`（二次确认）；归档预览等 4 行复选内容用 `size="md"`；多字段编辑表单（话题/生活卡/台词）用 `size="lg"`，配合 §3.2 的两列 `.form-group`。宽屏只是给表单空间，不改变底部按钮同尺寸档规则。

**落地补充——遮罩特例用修饰类，不重定义保留类**：冷启动向导与用户协议弹窗要求「遮罩从标题栏下方开始 + 层级低于普通弹窗」，实现为模板同时挂 `modal-overlay` 与本地修饰类（`.wizard-overlay` / `.agreement-overlay`），修饰类只写 `top: var(--titlebar-h, 0)` 与 `z-index: var(--z-banner)` 两个增量，遮罩底色/blur/flex 骨架仍吃全局类。scoped 中**绝不**出现 `.modal-overlay { ... }` 这类重定义（门禁 globalOverride 会拦截）。

**底部按钮尺寸**：弹窗底部操作区（`.modal-footer` 或本地 `.actions`）只允许一种尺寸档；关闭/取消不得小于确认按钮，禁止 `btn-sm` 与默认混排。2026-11 统一口径：**所有弹窗底部按钮都用默认 md（34px）**，包括 ConfirmDialog、Skills 安装弹窗、ModelPickerModal；只有右上角 ✕ 图标按钮例外（`btn btn-icon btn-sm`）。

**可访问性（2026-12 新增）**：自建弹窗（插件内不 import 宿主 Vue 组件时也适用）必须满足：
- 遮罩/卡片结构吃全局 `.modal-overlay/.modal-card`，尺寸用 `.modal-sm/-md/-lg`，层级用 `--z-modal`（**禁止**裸 `z-index:1000`）；
- 弹窗容器（`.modal-card` 或遮罩）必须有 `role="dialog"` + `aria-modal="true"` + `aria-label`（或 `aria-labelledby` 指向标题），推荐放在卡片节点；
- 本批已给 ConfirmDialog/UserAgreementModal/WizardModal/ModelPickerModal 与插件弹窗补 role/aria-modal；**焦点陷阱与 Esc 关闭**在部分宿主弹窗仍缺失，登记为下一批（新增弹窗必须自己补 Esc）。
- 头部关闭按钮统一 `btn btn-icon btn-sm`（28×28），不得用文字按钮充当右上角关闭。

**插件页弹窗（2026-12 收口）**：marketing 的 `ModalShell`、work 的本地 `.modal` 等必须组合上述全局类（外壳只保留宽度/层级修饰），不得各自重写遮罩底色/模糊/圆角；`WorkNoticeGate` 这类全屏阻断门禁若保留本地结构，必须在 §3.9 登记为特例并同样具备 dialog 语义。

**弹窗头/尾口径（2026-11 按钮收口补充）**：
- 右上角关闭按钮统一 `btn btn-icon btn-sm`（28×28），不得有的弹窗 34×34、有的 28×28；插件内自建弹窗（如 marketing 的 `ModalShell`、work 的本地 `.modal`）同样适用。
- 插件自建弹窗的头部关闭若是文字按钮（如「关闭」`btn btn-sm`），要改成右上角图标 ✕ 口径，不能「文字按钮 28 + 底部按钮 34」混档。
- 弹窗底部/表单行内与输入框并排的按钮一律默认 md（`btn-sm` 会矮 6px）。

**遮罩点击不关闭（2026-12 收口，防误触）**：所有 `.modal-overlay` 一律**不得**绑定 `@click.self` / `@mousedown.self` 关闭——点遮罩会丢未保存表单、让用户误以为「返回了」。关闭入口只保留：右上角 ✕（`btn btn-icon btn-sm`）、弹窗内明确的取消/关闭按钮、以及组件自己支持的 Esc；`ConfirmDialog` 这类二次确认用底部「取消」。`accept:ui` U49 静态扫全仓 `.modal-overlay` 拦截（多行属性写法也算）。

### 3.7 Toast 与页面内提示

**Toast 是全局单例（2026-12 重构，重要）**：
- `src/composables/useToast.ts` 的 `toast` 状态是**模块级单例**，`showToast(msg, type)` 直接可调（type：`success/error/warning/info`）；
- 唯一渲染点是 `src/App.vue` 挂载的 `<ToastHost>`（`.toast-container > .toast`，`role="status" aria-live="polite"`）；
- **页面/插件不得再自建 `.toast-container` 或裸 `.toast` 节点/样式**（历史上 7 个文件调了 showToast 却没有渲染节点，49 次提示静默丢失；9 个插件页各自重写定位/配色）。`accept:ui` U46 扫全仓拦截；
- Toast 实底上的文字色用主题派生的 `--text-on-success/danger/warning/info`（深色主题语义色偏亮→黑字，浅色主题偏暗→白字），**禁止写死 `#fff`**；
- Toast 只表达「刚才那次动作的结果」，必须能自解释（`已保存`/`保存失败：<原因>`），不得只写「成功/失败」。
- 展示时长：`success/info` 最短 3.5s、`warning` 5s、`error` 6.5s；文案较长时按「1.5s + 80ms/字」自动延长（上限 12s）。需要覆盖时给 `showToast` 传第 3 个参数 `duration`（毫秒，须为正数；否则按自动时长）——原来固定 2.5s 时长文案来不及读完。

**已知例外（登记）**：CharacterPage 的内联成功/错误提示用 `.alert`（页内状态条，不是浮层），PluginPageHost 的 `ctx.toast` 也用 `.alert.alert-info` 承载——两者不渲染 `.toast-container`，属已登记例外。

**页面内提示条（非浮层）** 用 `.alert` 系列：`.alert-success/danger/warning/info`，底色 `*-muted`、描边 `*-border`、正文 `--text-primary`。本地 `.notice/.err/.error-box/.tip-card/.import-banner/.price-warn` 一律改为 `.alert.alert-*`，本地类只允许保留间距（margin）修饰。**禁止**用 `.alert` 承载整块表单/列表（它只是单行提示语义）。

### 3.8 页面骨架与自适应

- `.page-container`：`width:100%; display:flex; flex-direction:column; gap:var(--space-5)`。**自身不带 padding、也不再做 1200px 居中**——外层 `.content` 已统一承担 `padding:var(--space-6)`；窗口最大化时宿主页与插件页（work/marketing）同为满宽、左右边缘对齐（2026-12 修正：旧 `max-width:1200px` 居中导致插件管理页比工作/营销页两侧多出上百 px 留白）。需要窄栏的「阅读/表单」页在**页面本地类**写 `max-width`（先例：work `ContextPage` 900 / `SettingsPage` 860；宿主 `Config` 已按满宽处理，不再限宽），不得靠全局居中；
- **所有页面根节点必须挂 `.page-container`**（宿主页与插件页一视同仁），页面自有布局类作为修饰并列挂；唯一例外是 TerminalPage（恒定深色全幅终端，见下）与 PetWindow（桌宠透明窗）；
- `.page-head`：页头标准结构（左：标题 `h1/h2` `--text-title` + 副标题 `.page-sub`；右：操作按钮区）。宿主页与插件页统一使用，**禁止再出现本地 `.page-header` 或 `cx-header/k-header/qa-header/...` 等各自命名的页头**；页头与下方内容的间距由 `.page-container` 的 gap 承担，需要额外间距时用本地修饰选择器（如 `.channels-page .page-head`），不得 scoped 重定义 `.page-head` 本身。`accept:ui` U47 扫全仓拦截；
- 网格工具类：
  - `.grid-auto`：`repeat(auto-fit, minmax(240px,1fr))`，标准卡片流；
  - `.grid-auto-narrow`：`minmax(160px,1fr)`，标签/配置项；
  - `.grid-2 / .grid-3 / .grid-4`：固定列数，配合断点自动降级；
  - `.form-grid`：两列表单网格，跨行 `.span-2`；
- 断点（全项目统一两个，按**视口宽度**触发）：
  - `max-width:1100px`：`.grid-4→.grid-2`、`.grid-3→.grid-2`，统计卡降列；
  - `max-width:720px`：所有网格降 1 列、`.page-head` 纵向堆叠；
- 禁止再写不带 `minmax()` 的固定列网格（Config/Skills 现有 auto-fill 写法是正面范例）；两列表单网格统一走 `.form-grid`；
- 侧栏不做折叠（固定 220px），内容区不得依赖固定像素宽度，最小窗口 900×600 下不得横向溢出；flex 行优先补 `min-width:0` 保护，需要恒定同行的操作区用 `flex-wrap:nowrap` + `flex-shrink:0`（Dashboard 状态卡为参考实现），不要靠折行消化宽度；
- **全幅表面例外**：TerminalPage 是恒定深色的终端表面（`height:100vh`、自带 padding、xterm.js 配色在 JS 内写死），不挂 `.page-container`，与 PetWindow 同属文档化例外，其样式块仅允许引用 `--terminal-bg/--terminal-text` 两个专用静态 token。

### 3.9 非按钮控件与登记特例（2026-11 按钮收口补充）

以下控件**不属于 `.btn` 体系**，不参与按钮高度/尺寸档判定；新增同类控件必须登记在这里，禁止再造第三种写法：

| 类/位置 | 性质 | 高度口径 |
|---|---|---|
| `.title-btn/.close-btn`（`src/App.vue`） | 标题栏窗口按钮 | 32×28 固定，不进 `.btn` |
| `.tab`（VoicePage / ContentCenter / HotCenter / KnowledgeBase / ReportsPage）、`.source-tab`（ObsidianPage） | 页签/分段切换 | 按页面布局，组内同高；不参与按钮比较 |
| `.seg-btn`、`.version-btn` | 分段控件/版本 pill | 本轮已把 `.version-btn` 提到约 28px；组内同高 |
| `.chip`、`.profile-chip`、`.src-chip` | 可选标签/预设词 | 约 26–28px，允许略低于 `btn-sm`，不参与按钮比较 |
| `.swatch` | 颜色色块 | 固定 18×18 |
| `.theme-card`（Config） | 主题预览卡 | 卡片控件，非按钮 |
| `.ps-item/.ps-current`（ProjectSwitcher） | 列表项/下拉触发器 | 整行可点，非动作按钮 |
| `.branch`（WizardModal） | 向导分支选项卡 | 等价 radio 卡片 |
| `.agent-wizard-option`（AgentConnectWizard） | Agent 接入向导的认证方式选项卡 | 整卡可点，等价 radio 卡片，不参与按钮比较 |
| `.prompt-sec-head`（ContentCenter） | 提示词折叠头按钮 | 整行宽、非动作按钮，不参与按钮比较 |
| `.round-head`（AdvisorPanel） | 对话轮次折叠头（真 `button` + `aria-expanded`/`aria-controls`；生成中 `disabled` 强制展开） | 整行宽、34px（`--control-h-md`），非动作按钮，不参与按钮比较 |
| `.completeness-nudge`（TodayPage） | 完整度提示的文本链接式按钮 | 行内文本，不占按钮档 |
| `.hint-link`、`.link-btn`、`.btn-link`、`.title-link` | 行内文本链接按钮（插件管理「设置页」、热点「来源」等） | 文本行内，不占按钮档；不得用于主/次操作 |
| `.mini`（PetWindow） | 桌宠裸页面小钮 | 22×22，桌宠透明窗文档化例外 |
| `.image-ref-remove`（ContentCenter 参考图缩略图）、`.cover-ref-remove`（CoverStudio 封面参考图缩略图） | 缩略图角标移除钮（非动作按钮） | 固定 16×16 / 18×18，浮在缩略图右上角，不参与按钮比较 |
| `.tab`（PluginDetailDialog） | 插件详情页签 | 与 VoicePage/ContentCenter 等 `.tab` 同口径，组内同高；**新增**在 §3.12 统一登记 |
| `.work-notice-overlay/.work-notice-card`（WorkNoticeGate） | 工作须知全屏阻断门禁 | 保留本地结构（首启阻断语义特殊），但必须有 `role="dialog"`/`aria-modal`；遮罩/卡片外观照 §3.6 |
| `.hint`（CharacterPage / CharacterSettings） | 角色页卡片内说明文字 | 等价 `.form-hint` + 顶部 12px 间距；角色页历史命名保留，新代码用 `.form-hint` |

**已登记的按钮级例外（改这些不用再审）**：
- Dashboard 状态卡 `<1100px` 断点把三颗 `btn-lg` 降为 md 档（U31 锁死，属响应式降档而非尺寸混排，也是 scoped 尺寸覆盖的唯一豁免）；
- TerminalPage `.quick-bar` 快捷命令条统一 `btn-sm`（终端紧凑工具条特例）；
- 中止「正在运行的服务/进程」（Dashboard 停止、Terminal 停止、Obsidian 取消安装、审批拒绝）沿用 `.btn-danger`；而 AI 生成流的「停止生成 / 取消合成 / 停止识别」用无修饰 `.btn`（只中断本次请求，不伤数据）；
- 「重置数值 / 重置表单 / 清空聊天 / 清空筛选 / 清空缓存 / 归档」**不算**危险动作，用无修饰 `.btn`（归档可恢复；与「删除」区分）。
- **工作流日志折叠轨（普通/全屏）** `.workflow-logs-expand`：40px 窄轨整轨展开按钮（`height:100%`、无 padding，按钮本体铺满右侧日志轨），不是常规动作按钮，不走 `.btn` 尺寸档；已登记在 U38 `BUTTON_LIGHT_CONTROLS` 允许名单（工作流日志折叠控件）。

---

### 3.10 数据表格 `.table`

全项目目前只有插件管理页一张 `<table>`，但它是「信息扫读 + 行内动作」的标准形态，2026-12 起收编为全局类：

- 外层横向滚动容器 `.table-wrap`；表格本体挂 `.table`（`width:100%`、`border-collapse:separate`、单元格 8px 10px、行底描边 `--border`、`tbody tr:hover` 用 `--surface-1`）；
- 表头文字 `.table th` 用 `--text-secondary`（≥6:1），不得用 muted；表头不换行；
- 表内行内动作统一 `.table-actions` 容器 + `.table-link` 文本链接（`--info`），危险动作链接额外挂 `.danger`（`color:var(--danger)`）；`.table-link.disabled` 表示不可用（opacity .45 + pointer-events:none）；
- 列宽、固定布局、右侧粘性操作列等**页面特化**只允许写页面修饰类（登记：`src/views/PluginManager.vue` 的 `.plugin-table`：`min-width:980px`、`table-layout:fixed`、末列 `position:sticky` + 实底 `--bg-elevated`、`.col-*` 列宽）；
- **禁止**再为表格写本地 `.xxx-table th/td` 全套外观（应只覆盖布局/列宽）；空表给出明确空态文案（用 `.empty-card` 或表格下方一句说明），不允许留白无提示。

### 3.11 浮层菜单 / 弹出面板 `.popover`

- 固定/绝对定位的浮层菜单（表格行「更多」、下拉动作、上下文菜单）统一 `.popover`（`position:fixed`、`--bg-elevated`、`1px --border`、`--radius-sm`、`--shadow`、padding `--space-1`、层级 `--z-popover`）；
- 菜单项统一 `.menu-item`（block、全宽、左对齐、hover `--surface-1`），危险项挂 `.danger`（`--danger`），不可用挂 `.disabled`；
- **禁止**自造 `.ps-panel/.hint-pop` 这类新浮层外观；定位用 `:style` 动态绑定（fixed 的 top/left 随触发点计算），静态外观进类；
- **已登记例外**：`.agents-acp-help-popover`（AgentsPage 的 ACP 按钮说明浮层）锚定 ACP 卡片内边距定位，避免 900×600 最小窗口横向溢出；外观沿用 `--bg-elevated`/`--border`/`--radius-md`/`--shadow`/`--z-popover` token，支持悬停桥接、点击固定、Esc/点外部关闭（带 `aria-expanded`/`aria-controls`），不是 fixed `.popover` 菜单；
- 原生 `title=` 只用于「补充说明」（如完整路径、错误详情），不得作为唯一操作提示；复杂交互（多级动作、带图标说明）用 `.popover`。

### 3.12 页签 / 分段控件

- **状态（2026-12）**：页签/分段仍是「设计目标 + 本地实现」，本轮未抽全局类；下表为统一口径，新增页面照此实现，已存在的 7 处本地 `.tab` 不强制重构。
- 页签容器统一 `<nav class="tabs" role="tablist">`，页签按钮 `.tab`，激活态只用 `.tab.active`（或路由激活类），并带 `role="tab"` / `aria-selected`；内容区 `.tab-panel`；
- 分段控件 `.seg-btn`、版本 pill `.version-btn`、来源页签 `.source-tab` 为已登记特例（§3.9），组内必须同高、激活态唯一；
- **禁止**页面各自定义 `.tab` 的尺寸/颜色外观（可保留本地布局类），新增页签形态必须先进本节登记。

### 3.13 空态 `.empty-card`

空态统一结构（2026-12 明确三件套）：

```html
<div class="card empty-card">
  <div class="empty-icon">📋</div>
  <div class="empty-title">还没有…</div>
  <p class="empty-desc">一句说明为什么会空、下一步能做什么</p>
  <div class="btn-row"><button class="btn btn-primary">主操作</button></div>
</div>
```

- `.empty-card` 已含纵向居中、`gap:--space-3`、`padding:--space-8 --space-6`；`.empty-title`（`--text-lg` 600 primary）/`.empty-desc`（`--text-sm` secondary）；
- 独立空态用 `.card.empty-card`（有卡片外观）；页内嵌的小空态可直接 `.empty-card`（不套 `.card`，避免卡中卡），但子结构仍用 `.empty-title/.empty-desc`；**禁止**新增 `.empty/.empty-state/.empty-inline/.empty-clone` 等新类；列表内联小空态可用 `.empty-card` 的紧凑修饰（局部 padding 覆盖）但结构不变；
- 空态文案必须说人话（「暂无日志，启动 OpenClaw 后日志将在此显示」），不能只写「暂无数据」。

### 3.14 列表行 / 列表卡

- 列表行本地命名（`k-row/rec-row/report-row/tool-row/reminder-row/item/topic` 等）作为页面布局类保留，**不强制收编成统一全局类**（行内结构差异大，硬凑会降低可读性）；
- 但列表行的「卡片化」必须复用：带边框/底色的行容器用 `.card.card-compact` + 本地布局类，不要重写 `border/background/radius/padding`；
- 列表行的动作区统一 `.btn-row`；行内危险动作按 §3.1 危险语义挂 `.btn-danger`；
- 新增列表形态先在本节登记命名，禁止出现第四套 `xxx-row` 风格的全局样式。

已登记：`CharacterHardware.vue` 的设备列表使用 `.device-section`（分组）/ `.device-list`（列表）/ `.device-row`（设备名+状态+动作的本地行类）；行内动作为 `.btn btn-primary`（批准）与 `.btn btn-danger`（解除配对），不另造按钮样式。

### 3.15 加载态 `.spinner`

- 加载圈统一 `.spinner`（12×12、`currentColor` 30% 环 + 顶边实色、0.7s 线性旋转、`flex-shrink:0`），自动跟随按钮/文字颜色；
- **禁止**页面自造 `border/rotation` 动画或第二套 spinner；文案型加载（「正在读取索引…」）用一句 `.text-muted` + 可选 `.spinner`，不得只留空容器；
- 加载超过 1s 的区块必须给出可见加载态；失败必须给 `.alert.alert-danger` + 重试入口（见 §3.7）。

### 3.16 统计卡 `.stat-card`

- **状态（2026-12）**：统计卡已在 Dashboard/VoicePage 使用 `.card.stat-card` 本地布局，Obsidian 仍有本地 `.stat`；全局 `.stat-card/.stat-value/.stat-label` **尚未抽成全局类**，本轮不强制重构，新增页面按下列口径自行实现。
- 统计卡统一 `.card.stat-card`（`.card` 提供外观，`.stat-card` 只负责纵向居中布局：icon / value / label）；
- 数值 `.stat-value`（`--text-lg` 600）、标签 `.stat-label`（`--text-xs` secondary）；不可点击的统计卡不得加 hover 位移/描边，可点击的才用 `.stat-clickable`；
- 统计卡网格吃 `.grid-4`（含 1100/720 断点降级），不得写固定列宽。

---

## 4. 变量名 / 类名迁移映射

### 4.1 错误变量名（不存在，当前全走 fallback）

| 旧写法 | 正确 token |
|---|---|
| `var(--bg-primary, …)` | `var(--bg-base)` |
| `var(--bg-secondary, …)` | `var(--bg-surface)` |
| `var(--border-color, …)` | `var(--border)`（细分为 `--border-muted`） |
| `var(--text-color, …)` | `var(--text-primary)` |
| `var(--muted, #888)` | `var(--text-muted)`（正文说明用 `--text-secondary`） |
| `var(--warn, #d97706)` | `var(--warning)` |
| `var(--text-strong, inherit)` | `var(--text-primary)` |
| `var(--primary, #4096ff)` | 语义 `--info`；accent 前景用 `--accent-text` |
| `var(--radius)`（不存在） | `--radius-lg` / `--radius-md` / `--radius-sm` 按容器选档 |
| `color:#fff` on accent 实底 | `var(--text-on-accent)` |
| `color:#fff` on 语义实底（toast） | `var(--text-on-success/danger/warning/info)` |
| `color:var(--accent)` 当文字/图标/focus 描边 | `var(--accent-text)` |

### 4.2 硬编码状态色（CharacterPage / VoicePage 等）

| 旧裸值（示例） | 新 token |
|---|---|
| `#ff6b6b` / `#ff8d8d` / `rgba(255,86,86,.12)` | `--danger` / `--danger-muted` |
| `#7ee2a8` / `#4cd07d` / `#5ee29a` / `rgba(45,190,110,.12)` | `--success` / `--success-muted` |
| `#ffb86b` / `rgba(230,162,60,*)` | `--warning` / `--warning-muted` |
| `#7aa2ff` / `#8ec5ff` / `rgba(78,158,255,.12)` | `--info` / `--info-muted` |
| `#cfe0ff` 等对话气泡色 | `--text-primary` / `--surface-2` |
| `rgba(255,255,255,.04~.12)` | `--surface-1/2/3` |
| `rgba(255,255,255,.08)` 描边 | `var(--border)` |

### 4.3 旧类名映射

| 旧 | 新 |
|---|---|
| `btn primary` / `btn ghost`（CharacterPage） | `btn btn-primary` / `btn btn-ghost` |
| `btn-ghost`（PluginManager 空类） | 补齐为正式类，模板不动 |
| `.btn-outline-sm`（ChannelsPage） | `.btn btn-outline btn-sm` |
| `.wecom-outline` | `.btn-wecom`（outline 形态） |
| scoped `.btn` 重定义（CharacterPage/ChannelsPage） | 删除，统一用全局 `.btn` |
| 裸 `input/select`（CharacterPage） | `.form-input/.form-select` |
| 各页 `.toast`（浮层） | 全局 `.toast` |
| 各页内联提示条 | `.alert .alert-*` |
| 自制 modal 遮罩 | `.modal-overlay/.modal-card` |
| `.icon-btn`（ModelPicker 列表行自制小按钮） | `.btn btn-sm btn-outline`（编辑）/ `.btn btn-sm btn-danger`（删除） |
| `.notice-close`（VoicePage 提示条 ×） | `.btn btn-icon btn-sm btn-ghost` |

---

## 5. 门禁机制（零依赖，贴合项目现有传统）

新增 `scripts/check-style-tokens.mjs`（风格对齐 `check-boundaries.mjs`，基线棘轮只准降不准升），**只扫 `<style>` 块与 `.css` 文件，不扫 `<script>` 中的颜色常量**（inlineStyle 扫模板段），八类检查：

1. `hardColor`：hex、`rgb()`、`rgba()` 裸值（白名单文件豁免）；
2. `rem`：rem 单位（全项目只用 px）；
3. `badVarName`：错误变量名 `--bg-primary` / `--bg-secondary` / `--border-color` / `--text-color`；
4. `globalOverride`：scoped 样式重定义全局保留类名（`.btn`、`.card`、`.badge`、`.form-input/-select/-textarea`、`.toggle`、`.modal-overlay/-card`、`.alert`、`.toast`；带 `(?![\w-])` 负向断言，`.btn-icon.open`、`.badge-purple` 这类修饰类不误伤）；
5. `bareRadius`：`border-radius:Npx` 裸值（应走 `--radius-*`）；
6. `bareFontSize`：`font-size:Npx` 裸值（应走 `--text-*`）；
7. `undefinedVar`（2026-12 新增）：`var(--muted/--warn/--text-strong/--primary/--radius)` 这 5 个**全项目不存在的变量名**——fallback 永远生效，等于主题切换对它无效（浅色主题下常年看不到真实颜色）。注：这是固定名单，**不能穷举所有新造 token**；新增 token 仍须先进 `style.css :root` 或 `themes.ts`，评审时人工核对。
8. `inlineStyle`（2026-12 新增）：模板里的静态 `style="..."`（`§1.5` 只允许 `:style` 动态绑定）。存量按**逐文件棘轮只准降**；新文件/新页面必须为 0。当前存量 123 处（src 51 / plugins 72），迁移方向：间距用 `.mt-*/.mb-*`、布局用本地布局类、颜色/宽度用 token 或修饰类。

接入 `npm run accept`（`accept:style-tokens`，与 boundary 检查同级），基线文件 `scripts/style-tokens-baseline.json`，分 `src` / `plugins` 两组。

**主题可读性门禁（2026-12 新增）**：`test/theme-contrast.accept.mjs`（`npm run accept:theme-contrast`）真实调用 `buildThemeVars()`，对 7 个预设 + 代表性自定义主题逐项核算 WCAG 对比度：text 三级色（base/surface/elevated/overlay）、accent 与语义实底前景（含 `-hover`）、语义色文字 on `*-muted` 底；并校验 `style.css :root` 静态兜底与默认 dark 预设逐字一致、新 token 唯一声明、`.page-container` 不再居中。

**按钮专项门禁（2026-11 补充）**：按钮的尺寸档 / 同行同高 / 危险语义 / 内联尺寸 / scoped CSS 尺寸覆盖由 `test/ui.accept.mjs` 的 U38~U41 静态扫描守住（全仓 `.vue` 模板与 `<style>`，含挂在 `router-link` 上的 `.btn`；§3.9 的 Dashboard 响应式降档是唯一 scoped 豁免），不另开脚本、不进 style-token 基线；违规会直接让 `npm run accept:ui` 变红。口径见 §2.6 / §3.1 / §3.6 / §3.9。

**组件使用门禁（2026-12 新增，`accept:ui` U46~U49）**：
- U46：`useToast` 的 toast 必须是模块级单例，App.vue 必须挂 `<ToastHost>`，页面不得自建 `.toast-container`/裸 `.toast`；
- U47：页面根节点必须 `.page-container`、页头必须 `.page-head`，全仓禁止 `.page-header`，scoped 不得裸定义 `.page-head/.page-sub`（TerminalPage 为登记例外）；
- U48：禁止自建 `.modal-mask`/`.plugin-detail-overlay`（必须 `.modal-overlay/.modal-card`）；`<select>`/`<textarea>` 不得挂 `.form-input`；全局 `.table/.popover/.menu-item/.spinner` 入口必须存在。
- U49（2026-12 新增）：`.modal-overlay` 不得绑定 `@click.self`/`@mousedown.self` 关闭（防误触），关闭只走右上角 ✕ / 明确按钮 / Esc。

**落地基线（2026-12 收口：两组前七项全部归零；inlineStyle 按逐文件棘轮）**：

| 组 | hardColor | rem | badVarName | globalOverride | bareRadius | bareFontSize | undefinedVar | inlineStyle |
|---|---|---|---|---|---|---|---|---|
| src | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 51（5 个文件登记，只降） |
| plugins | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 72（7 个文件登记，只降） |

2026-12 批次把插件目录 17 个存量文件的 51 硬编码色 / 35 scoped 全局类重定义 / 16 裸圆角 / 118 裸字号全部迁移到 token（`style-tokens-baseline.json` 的 `files` 里这些项已清空）；前七项此后任何文件非 0 都直接红。`files` 目前仅保留 **inlineStyle 123 处的逐文件登记**（src 51 / plugins 72），该键仍按棘轮只降。

src 组前七项归零的口径：白名单三文件（PetWindow / style.css / themes.ts）整体豁免不计；TerminalPage xterm.js 的 12 个主题色与 Config 取色器两个默认 hex 位于 `<script>` 数据区，门禁不扫描；品牌色 `--brand-weixin/--brand-wecom`、终端专用 `--terminal-bg/--terminal-text`、accent 深底前景 `--text-on-accent`、混合输入 `--blend-white` 均为 `:root` 静态 token 定义，随 style.css 整体豁免。

**plugins 组逐文件白名单棘轮**（`scripts/check-style-tokens.mjs`）：基线 `files` 里的存量文件冻结在案（各项 ≤ 该文件登记值），未登记的新文件八项必须 0。2026-12 批次已把所有非 inlineStyle 项降到 0；`files` 现只登记 inlineStyle（见上表），新文件仍走 `--allow-new-file --note` 显式闸门。

---

## 6. 不在本次范围

- 不引入任何 UI 框架 / 原子 CSS 框架；`less` 依赖保留但不新增使用；
- `plugins/` 的 style-token **存量债在 2026-12 批次已全部迁移归零**（`style-tokens-baseline.json` 的 `files` 里非 inlineStyle 项已清空；`files` 仍保留 inlineStyle 123 处的逐文件登记，只准降），此后新增插件页面/组件与宿主页同一零容忍口径：颜色/圆角/字号/间距只写 token，按钮语义、尺寸档与间距按本规范执行，不得新增局部按钮类。
- 桌宠透明窗口（PetWindow）专属布局保持现状；自绘 FishState 已删除；
- 侧栏折叠、主题编辑器改版不做。

## 7. 落地批次与验收

| 批次 | 内容 | 验收 | 状态 |
|---|---|---|---|
| 1 | `themes.ts` 扩 16 个语义色变量（浅/深两套）；style.css 增全部静态 token、表面叠加层；按钮补 warning/ghost/outline、表单 focus ring、`.alert`、`.modal-*`、`.page-container/.grid-*`；门禁脚本 + 基线 | typecheck 通过；现有 `accept:ui` 全绿（插件类名未破坏）；切 7 主题检查新变量取值 | ✅ 已落地 |
| 2 | CharacterPage（大肥鱼）整页迁移：错误变量、scoped `.btn/.card/input`、硬编码状态色、页头/网格骨架、自适应 | 该页 hex/rem/错误变量清零；7 主题下逐屏目视；`accept:ui` 全绿 | ✅ 已落地 |
| 3 | VoicePage、ChannelsPage、TerminalPage、ModelPickerModal、四个弹窗组件、Setup/Logs/About 等硬编码重灾区迁移；`rgba(255,255,255,*)` 清零；浅色主题专项目视 | 全项目 `rgba(255,255,255` 清零；浅色/米纸主题下无隐形控件 | ✅ 已落地（Grep 静态证据全清零） |
| 4 | 全部页面响应式断点与 max-width 收口（9 个视图根节点挂 `.page-container`）、Toast/弹窗统一、基线 src 组归零；本规范文档转为正式状态；跑 `npm run accept` 全量 + 对抗复查 | 900×600 最小窗口无横向溢出；门禁基线只降不升；输出对抗复查记录 | ✅ 专项自测通过（双 typecheck / style-tokens 10/10 / accept:ui 27/27 / build）；⚠️ 全量 accept 在本机受便携 Node SQLite 权限与 maintenance junction 环境阻断 |
| 5 | **按钮一致性收口（2026-11）**：三档高度口径表 + 同行同高 + 禁内联尺寸；危险动作语义（删除/卸载/移除/撤销/停用→danger，切换型动态挂色；清空/重置不算）；按钮行间距（`.btn-row`，上下 ≥12px）；弹窗头尾口径（✕ 统一 28×28、底部统一 md）；一次性按钮类收编（`.icon-btn`/`.notice-close`） | 新增 `accept:ui` U38~U41 静态门禁全绿；`accept:style-tokens` 基线不升；双 typecheck 0 错；真实文件逐条复核 | ✅ 已落地（见 PROGRESS 按钮收口条目） |
| 6 | **可读性 + 组件收口（2026-12）**：主题 text 三级色对比度兜底（≥7/6/4.5）、语义色明度重调、`--accent-text` 与 `--text-on-*` 动态前景、toast 不再白字；页面骨架满宽（去 1200px 居中）、页头统一 `.page-head/.page-sub`、插件页补 `.page-container`；全局 ToastHost 单例（修 49 次静默提示）；补表格/弹出菜单/页签/空态/加载/统计卡/表单网格规范；插件页 toast/弹窗/提示条/空态/表单/徽标/硬编码色迁移 | 新增 `accept:theme-contrast`（9 项）与 `accept:ui` U46~U48；`accept:style-tokens`（八类 11 项）基线归零/只降；双 typecheck 0 错；900×600 与 7 主题目视 | ✅ 本轮落地 |

**落地期沉淀的补充约定**（前文已散见，此处汇总）：

1. accent 深底上的白字统一走静态 token `--text-on-accent`，不再散落 `#fff`；theme 预览卡因 `mix-blend-mode:difference` 保留白色混合输入并就地注释；
2. spinner 零硬编码写法：`border: 2px solid color-mix(in srgb, currentColor 30%, transparent); border-top-color: currentColor;`，自动跟随按钮文字色；
3. scoped 内需要微调全局类外观时，一律加本地修饰类（`.channels-tip`、`.app-banner`、`.btn-icon.open`、`.wizard-overlay` 等），绝不直接重定义保留类；
4. 自制 fixed toast 统一收编为 `.toast-container > .toast` 结构，`useToast()` API 与 transition 名称不变；
5. 静态门禁不查 `<script>` 数据区颜色，但新增脚本内配色必须就近注释说明（xterm 主题、取色器默认值为先例）。
6. scoped 页面自定义布局类会带 `[data-v]` 属性，优先级高于全局工具类；已经定义 `align-items/gap/margin` 的本地类（如 `.row`）不得再叠同属性工具类。大肥鱼渠道列表曾因此被 `.row` 的 `align-items:center` 压掉 `items-start` 而整列水平居中，改用页面本地 `.channel-list` 并由 `style-tokens` T9 锁住。
7. **`--blend-white`（2026-12 新增静态 token）**：只用于 `mix-blend-mode:difference` 的混合输入（Config 主题预览卡）。这是「混合运算输入」而非文字前景色，必须保持纯白；不得用 `--text-on-accent` 替代（它会随 accent 取黑/白，黑色输入在 difference 下等于没有混色，预览文字会与底色同色隐形）。**已知局限**：自定义 base 为 50% 中灰（如 #808080）时，difference(白, #808080)≈#7f7f7f，预览文字仍不可读——中灰底属于不推荐的自定义底色，本轮不修。
8. **主题文字三级色使用口径**：正文/说明禁止用 `--text-muted` 表达（它只用于时间戳/占位/辅助提示）；旧 `.text-muted` 工具类已改为取 `--text-muted`（≥4.5），需要 ≥6:1 的次级正文用 `.text-secondary`。

**对抗复查清单**（每批结束自查，全部批次完成后总查一遍）：

- [ ] 类名改动后 `plugins/` 16 个组件挂载不受影响（`accept:ui` U1~U16）——待命令行补跑
- [ ] 7 个主题预设 + 自定义主题下每个改过的页面都目视一遍（重点 light/paper）——待 dev 目视
- [x] 900×600 最小窗口静态审查：窗口层 `minWidth:900/minHeight:600` 硬约束；固定 px 宽度最大 250px 且均在 flex-wrap/网格容器内；全局网格 1100/720 两断点；Dashboard 状态卡操作区 `nowrap + flex-shrink:0`、左侧文本 `min-width:0` 让位换行（<1100px 操作按钮降 md 档，不再折行；见 §3.8）
- [ ] 禁用态、hover、focus、弹窗打开/关闭过渡无样式丢失——待 dev 目视
- [ ] 无 Vue 警告（U9 口径）、无行为回归（按钮文案/事件不变，只改 class 与样式）——`accept:ui` 待补跑；模板动态绑定逻辑本次一律未动
- [x] Grep 总查：错误变量名 0、`rgba(255,255,255` 0、rem 0（白名单外）、scoped 保留类重定义 0、裸 border-radius/font-size 0（白名单外）
- [x] 基线收紧：src/plugins 前七项 0；inlineStyle 123 处逐文件登记只降
