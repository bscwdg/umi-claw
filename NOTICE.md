# NOTICE · 第三方组件与素材

本仓库（Umi Claw）自身代码遵循仓库 `LICENSE`（MIT）。以下第三方组件/参考材料按各自许可使用；
**除许可允许随包的 codex-deepseek-pet 角色动作与表情素材外，其他第三方图片、贴纸、表情数据都不随安装包分发**
（见 `doc/research/upstream/README.md`）。

## 运行时依赖

- **silk-wasm**（MIT）：QQ 语音条的 SILK 编码（`electron/main/character/qqVoice.ts` 动态加载；
  未安装时语音条自动降级为文字，不影响应用启动）。
  许可：https://www.npmjs.com/package/silk-wasm （以包内 LICENSE 为准，打包时随 `node_modules` 保留）。

## 随包第三方角色素材

- [YunYueSama/codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet) —
  **大肥鱼项目署名许可 1.0**（自定义许可、非 MIT，允许使用/修改/分享/商用；须署名、保留完整许可、说明修改）：
  作者：YunYueSama；仓库：https://github.com/YunYueSama/codex-deepseek-pet。
  本仓库随包使用其**作者有权授权的新增贡献**：
  - `assets/whale/` 中 16 个动作图集与 `portrait.png`，转码为 WebP（质量 90）后放在
    `src/renderer/public/character-pet/`，随安装包发布；
  - `assets/whale/` 的 33 张独立帧（逐帧拆分、透明留白裁剪、无损 WebP，未重绘）放在
    `resources/character/stickers/` 并随包发布，供本机表情库首次播种；逐帧来源与修改说明见
    `resources/character/licenses/codex-deepseek-pet/STICKERS.md`。帧顺序/标题/说明参考
    dafeiyu-bot QQStickers 清单；33 张与清单收录的 WebP 字节一致。dafeiyu-bot 的代码/清单
    MIT 许可与说明在 `resources/character/licenses/dafeiyu-bot/`；
  - 移植 `src/renderer/motion.js`、`src/main/behavior.cjs` 的动作采样/动作仲裁逻辑为 TypeScript，并适配本宿主。
  未直接打包其社区参考图文件（`assets/你这吃白饭的蓝色大肥鱼.png` 等）；随包的 `assets/whale/` 图集由上游依据社区参考生成，其权利边界见上游 `ASSET_LICENSE.md`；未移植其聊天、设置、截屏视觉模块。
  完整许可原文与修改说明随包放在 `resources/character/licenses/codex-deepseek-pet/`。
  `ASSET_LICENSE.md` 明确：该许可不授予底层社区参考作品、角色设计、标志等第三方内容的额外权利，也不暗示 DeepSeek 官方认可。

## 设计与文本参考（原始素材不随安装包分发；dafeiyu-bot 清单元数据许可随包）

- [whyever77/dafeiyu-astrbot](https://github.com/whyever77/dafeiyu-astrbot) — MIT；人格/知识库/自主生活方案参考。
- [whiteball-shiro/blue-whale-agent](https://github.com/whiteball-shiro/blue-whale-agent) — MIT；桌宠窗口/本地模型分流参考。
- [SAKURAfan1023/dafeiyu-bot](https://github.com/SAKURAfan1023/dafeiyu-bot) — 代码/清单 MIT；贴纸素材逐张 CC0 / CC BY-NC-SA 4.0 / 署名许可 1.0；
  QQStickers 清单的帧顺序、标题与说明作为内置表情的元数据参考；**其图片不作为独立来源随包**
  （内置 33 帧由 YunYueSama 原始图集重新拆分，结果与清单收录的 33 张 WebP 字节一致）。
## 原创内容

`resources/character/**` 中的人格模板、生活卡、台词与情绪知识库为本项目原创。
内置大肥鱼形象/动画与 33 张表情帧不是自绘，按上述 codex-deepseek-pet 署名许可 1.0 随包使用；
其余第三方图片/表情数据不随安装包分发。
