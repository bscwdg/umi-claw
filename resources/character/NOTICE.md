# 大肥鱼角色内容 · 素材来源与许可（NOTICE）

本目录（`resources/character/**`）随安装包发布，包含角色人格文本、内容卡、示例、许可文件与形象索引。

## 1. 随包素材

- 人格/世界书/语气规则/内容卡/示例（`resources/character/**`）均为**本项目原创**，随 Umi Claw 安装包分发，适用项目自身许可。
- 内置大肥鱼形象与动作素材来自 **YunYueSama/codex-deepseek-pet**（作者 YunYueSama；仓库
  https://github.com/YunYueSama/codex-deepseek-pet），按**大肥鱼项目署名许可 1.0**（自定义许可、非 MIT）使用：
  允许使用/修改/分享/商用，须署名、保留完整许可并说明修改。素材在 `src/renderer/public/character-pet/`，
  完整许可与修改说明在 `resources/character/licenses/codex-deepseek-pet/`，二者均随安装包发布。
- 未直接打包该仓库的社区参考图文件（`assets/你这吃白饭的蓝色大肥鱼.png` 等）；随包动作图集由上游依据
  社区参考生成，权利边界见上游 `ASSET_LICENSE.md`；`emotions.v1.json` 不再指向任何内置立绘文件。
- 除上述 codex-deepseek-pet 作者贡献外，随包来源不含其它第三方美术、字体、表情包或开源许可素材。

## 2. 用户导入素材

- 用户导入的表情包（`<dataDir>/character/stickers/`）、形象包（`<dataDir>/character/pet-appearance/`）、旧版整体形象与 Codex 动画宠物包（`<dataDir>/character/pet-packs/`）只落在**本机数据目录**，**不进安装包**（整包备份按既有规则不含自定义形象文件）。
- 禁止商用（NC）或其它受限许可的第三方素材，**只允许用户自行导入并在本机使用**；本项目不随包分发此类素材，用户需自行确认其导入素材的许可。
- 打包冒烟断言：安装包来源目录（`resources/character/**` + `src/character/art/**` + `src/renderer/public/character-pet/**`）中不得出现 NC 许可标记或外部素材引用；由 `test/character-compliance.accept.mjs` 守住。

## 3. 知识库边界

- 角色不新增知识库服务/表/索引；只写既有 Obsidian vault 的 `大肥鱼/` 白名单目录与 workspace 人格文件。
- 停用角色（`settings.enabled=false`）后，自动主动消息与每日记忆都不再运行；手动知识导入/归档包导入在停用态被宿主拒绝（NOT_READY），不会新增 Obsidian 知识文件或索引。删除全部数据时对 vault 的归档移动属于用户显式删除操作。
