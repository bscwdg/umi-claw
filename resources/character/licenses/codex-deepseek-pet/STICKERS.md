# 内置表情包来源、许可与修改说明

本文件随 `resources/character/stickers.v1.json` 与 `resources/character/stickers/` 分发。内置 33 张表情帧由以下上游素材派生：

- 作者：YunYueSama
- 仓库：https://github.com/YunYueSama/codex-deepseek-pet
- 版本：commit `7661c8b304c5400701f91da01b1a643a207331de`
- 许可：**大肥鱼项目署名许可 1.0**；完整原文见同目录 `LICENSE`
- 原始图集：
  - https://github.com/YunYueSama/codex-deepseek-pet/blob/7661c8b304c5400701f91da01b1a643a207331de/assets/whale/actions.png
  - https://github.com/YunYueSama/codex-deepseek-pet/blob/7661c8b304c5400701f91da01b1a643a207331de/assets/whale/expressions.png
  - https://github.com/YunYueSama/codex-deepseek-pet/blob/7661c8b304c5400701f91da01b1a643a207331de/assets/whale/motion-extra.png

## 修改

- 按上游帧索引拆分单元格、裁剪透明留白、无损 WebP 编码；未重绘角色。
- 帧选择、标题、说明与拆分顺序参考
  [SAKURAfan1023/dafeiyu-bot](https://github.com/SAKURAfan1023/dafeiyu-bot/blob/main/Resources/QQStickers/manifest.json)
  的 `Resources/QQStickers/manifest.json`（代码/清单 MIT；仅作元数据参考，完整许可与说明在
  `resources/character/licenses/dafeiyu-bot/`）。本目录图片从上述 YunYueSama 原始图集重新拆分；
  因源图与处理步骤相同，33 张与 dafeiyu-bot 清单收录的 WebP 字节一致。
- 只内置许可字段为 **大肥鱼项目署名许可 1.0** 的 33 张帧；其它示例不随包内置，可由用户自行导入。
- 权利边界与 `ASSET_LICENSE.md` 一致：该许可不授予底层社区参考作品、角色设计、标志等第三方内容的额外权利，也不代表 DeepSeek 官方授权。

## 逐帧来源

帧索引为源图集按行优先、从 0 开始的单元格序号：`actions`/`expressions` 图集为 4 列，
`motion-extra` 图集为 8 列（与 `stickers.v1.json` 的 `sourceColumns` 对应）。

| 内置 id | 源图集 | 帧索引 |
| --- | --- | --- |
| `whale-hello` | `assets/whale/expressions.png` | 0 |
| `whale-smile` | `assets/whale/expressions.png` | 4 |
| `whale-drink` | `assets/whale/expressions.png` | 6 |
| `whale-delighted` | `assets/whale/expressions.png` | 7 |
| `whale-thinking` | `assets/whale/expressions.png` | 8 |
| `whale-surprised` | `assets/whale/expressions.png` | 9 |
| `whale-pout` | `assets/whale/expressions.png` | 10 |
| `whale-apologetic` | `assets/whale/expressions.png` | 11 |
| `whale-music` | `assets/whale/expressions.png` | 12 |
| `whale-sleepy` | `assets/whale/expressions.png` | 14 |
| `whale-goodnight` | `assets/whale/expressions.png` | 15 |
| `whale-cheer` | `assets/whale/actions.png` | 1 |
| `whale-welcome` | `assets/whale/actions.png` | 5 |
| `whale-hands` | `assets/whale/actions.png` | 6 |
| `whale-confident` | `assets/whale/actions.png` | 7 |
| `whale-wave` | `assets/whale/actions.png` | 10 |
| `whale-leaving` | `assets/whale/actions.png` | 12 |
| `whale-back` | `assets/whale/actions.png` | 13 |
| `whale-wow` | `assets/whale/actions.png` | 14 |
| `whale-jump` | `assets/whale/actions.png` | 15 |
| `whale-sit` | `assets/whale/motion-extra.png` | 1 |
| `whale-yay` | `assets/whale/motion-extra.png` | 4 |
| `whale-dance` | `assets/whale/motion-extra.png` | 8 |
| `whale-listening` | `assets/whale/motion-extra.png` | 16 |
| `whale-calm` | `assets/whale/motion-extra.png` | 20 |
| `whale-turn` | `assets/whale/motion-extra.png` | 26 |
| `whale-peek` | `assets/whale/motion-extra.png` | 34 |
| `whale-mischief` | `assets/whale/motion-extra.png` | 36 |
| `whale-wink` | `assets/whale/motion-extra.png` | 42 |
| `whale-content` | `assets/whale/motion-extra.png` | 44 |
| `whale-awkward` | `assets/whale/motion-extra.png` | 49 |
| `whale-kneel` | `assets/whale/motion-extra.png` | 54 |
| `whale-rest` | `assets/whale/motion-extra.png` | 62 |
