# codex-deepseek-pet · 随包素材与代码许可说明

来源仓库：https://github.com/YunYueSama/codex-deepseek-pet

固定版本：`7661c8b304c5400701f91da01b1a643a207331de`（2026-09-23）

作者：YunYueSama

许可：**大肥鱼项目署名许可 1.0**（自定义许可，非 MIT；原文见同目录 `LICENSE` 与 `ASSET_LICENSE.md`）。
允许使用、修改、分享及商用；必须保留作者与仓库署名、完整许可文本，并说明修改；
不得暗示原作者或 DeepSeek 官方认可。

## 本产品实际使用的内容

- **动作素材**：`assets/whale/` 中 16 个动作图集与 `portrait.png`。
  这些 PNG 已转码为 WebP（质量 90）并放在 `src/renderer/public/character-pet/`；
  未直接打包社区参考图文件 `assets/你这吃白饭的蓝色大肥鱼.png`；随包的 `assets/whale/` 图集由上游依据
  社区参考生成，其权利边界见同目录 `ASSET_LICENSE.md`。
- **内置表情包**：从 `assets/whale/` 的 actions/expressions/motion-extra 图集拆分 33 帧，透明留白裁剪后
  转成无损 WebP，放在 `resources/character/stickers/`；逐帧索引与修改见同目录 `STICKERS.md`。
  帧选择/标题/说明参考 `SAKURAfan1023/dafeiyu-bot` 的 QQStickers 清单（代码/清单 MIT，完整许可在
  `resources/character/licenses/dafeiyu-bot/`）；33 张由上述 YunYueSama 图集重新拆分，结果与 dafeiyu-bot
  清单收录的 WebP 字节一致。
- **代码逻辑**：移植 `src/renderer/motion.js`、`src/main/behavior.cjs` 中的动作采样/动作仲裁逻辑为 TypeScript，
  并适配本宿主的桌宠窗口与角色事件；未移植其聊天、设置、截屏视觉等模块。

## 修改说明

- 素材从 PNG 转码为 WebP（质量 90），以减少安装包体积；动作帧数据未改。
- 代码为 TypeScript 适配版本（去掉 CJS 包装与宿主特定逻辑），动作/行为语义按原实现移植。

## 第三方权利边界

`ASSET_LICENSE.md` 明确：本许可仅开放作者有权授权的贡献，不授予底层社区参考作品、角色设计、标志等第三方内容的额外权利，
也不代表 DeepSeek 官方授权。本产品不将其角色设定声称为原创，亦不表示获得 DeepSeek 官方认可。
