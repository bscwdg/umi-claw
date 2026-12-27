# PROVENANCE · codex-deepseek-pet

- 上游：https://github.com/YunYueSama/codex-deepseek-pet
- 固定版本：`7661c8b304c5400701f91da01b1a643a207331de`（2026-09-23，提交信息 `统一大肥鱼角色与剧情动作配色`）
- 拉取时间：2026-11-01（`git clone --depth 1`），本机完整备份：`D:\work2026\files\upstream-refs\codex-deepseek-pet`（约 347MB，含全部立绘/图集）
- 许可：**大肥鱼项目署名许可 1.0**（自定义，非 MIT，见本目录 `LICENSE` 与 `ASSET_LICENSE.md`）。允许使用/修改/商用，但**必须署名**：

```text
作者：YunYueSama
仓库：https://github.com/YunYueSama/codex-deepseek-pet
```

修改后须说明经过修改；分发时保留完整许可；**不得暗示原作者或 DeepSeek 官方认可**。

## 本目录收录（仅文本）

| 路径 | 用途 |
| --- | --- |
| `docs/角色设定.md` | 外观基准、性格、对话与界面口吻（C00b/C10） |
| `docs/2D角色与动作规范.md` | 2D 动作/帧规范（C03/C10） |
| `docs/动画与窗口物理.md` | 桌宠窗口物理（C03） |
| `docs/工作与思考小动作设计.md` | 小动作设计（C10） |
| `docs/开发指南.md` | 桌面宠物工程结构（C01/C03 参考） |
| `docs/2D重绘验收.md`、`动画验证-preview.2.md`、`连续姿势与时间线-preview.3.md`、`中间姿势补画-preview.4.md`、`局部过渡精修-preview.5.md`、`原画一致性与首次绘制修复-preview.6.md`、`角色与动作修订-preview.8.md`、`清晰度与连续过渡-preview.9.md`、`围裙图案修正-preview.10.md`、`正常速度动画检查.md` | 2D 立绘/动画迭代记录（做法参考，不复用素材） |
| `design/生成说明.md` | 素材生成方式说明 |
| `README.md`、`LICENSE`、`ASSET_LICENSE.md` | 说明与许可原文 |

## 未收录

- `design/character-standard.png`（2.3MB）、`design/character-sheet.png`（2.2MB）、`assets/whale/**` 的原始 PNG、`codex-deepseek-pet/spritesheet*.webp`、`docs/*.png|webp`、`assets/fonts/**`：原始二进制素材不复制进本仓库（体积 + 角色权利边界）；`assets/whale/` 的 16 图集+portrait 已按用户决议转码为 WebP 落地到 `src/renderer/public/character-pet/`，见下。
- `scripts/`、`src/`、`tests/`、`build/`：代码与构建脚本留在本机备份；其中 `src/renderer/motion.js`、`src/main/behavior.cjs` 已按同许可适配移植到 `src/character/pet/`，其余不复制。

## 使用边界

- `ASSET_LICENSE.md` 明确：`assets/你这吃白饭的蓝色大肥鱼.png` 等社区参考图**原作者与授权待核实，不可视为可自由转载/商用的原创素材**。
- 2026-12-27 用户决议（替代早期“只借文档、不借图片”）：内置大肥鱼形象/动作改用本仓库**作者有权授权的**
  `assets/whale/` 动作素材（16 张图集 + portrait，已转 WebP）以及 `motion`/`behavior` 动作逻辑；
  按署名许可 1.0 保留完整许可与署名；未直接打包社区参考图文件，随包图集由上游依据社区参考生成，
  权利边界见上游 `ASSET_LICENSE.md`。落地位置
  `src/renderer/public/character-pet/` 与 `resources/character/licenses/codex-deepseek-pet/`。
- 2026-12-28：从 `assets/whale/` 的 `actions`/`expressions`/`motion-extra` 图集按独立帧索引拆出 33 张表情，
  透明留白裁剪后以无损 WebP 落在 `resources/character/stickers/`；许可、逐帧来源与修改说明见
  `resources/character/licenses/codex-deepseek-pet/STICKERS.md`。帧顺序/标题/说明参考
  `dafeiyu-bot` QQStickers 清单（代码/清单 MIT，仅元数据；完整许可在
  `resources/character/licenses/dafeiyu-bot/`）；图片由本仓库从上述原始图集重新拆分，结果与清单收录的
  33 张 WebP 字节一致。
- 若未来直接使用其文档/动画，必须在上线物料（README/关于页/致谢）写全上述署名。
