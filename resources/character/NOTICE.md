# 大肥鱼角色内容 · 素材来源与许可（NOTICE）

本目录（`resources/character/**`）随安装包发布，包含角色人格文本、内容卡、示例与立绘索引。

## 1. 随包素材

- 人格/世界书/语气规则/内容卡/示例/立绘（`src/character/art/`）均为**本项目原创**，随 Umi Claw 安装包分发，适用项目自身许可。
- 随包素材中不含任何第三方美术、字体、表情包或开源许可素材；`emotions.v1.json` 的 `note` 字段即该约束的机器可读声明。
- 6 态立绘为内联 SVG（`src/character/art/FishState.vue`），不引用外部图片/字体/网络资源。

## 2. 用户导入素材

- 用户导入的表情包（`<dataDir>/character/stickers/`）、形象包（`<dataDir>/character/pet-appearance/`）与旧版整体形象只落在**本机数据目录**，**不进安装包、不进整包备份**。
- 禁止商用（NC）或其它受限许可的第三方素材，**只允许用户自行导入并在本机使用**；本项目不随包分发此类素材，用户需自行确认其导入素材的许可。
- 打包冒烟断言：安装包来源目录（`resources/character/**` + `src/character/art/**`）中不得出现 NC 许可标记或外部素材引用；由 `test/character-compliance.accept.mjs` 守住。

## 3. 知识库边界

- 角色不新增知识库服务/表/索引；只写既有 Obsidian vault 的 `大肥鱼/` 白名单目录与 workspace 人格文件。
- 停用角色（`settings.enabled=false`）后，自动主动消息与每日记忆都不再运行；手动知识导入/归档包导入在停用态被宿主拒绝（NOT_READY），不会新增 Obsidian 知识文件或索引。删除全部数据时对 vault 的归档移动属于用户显式删除操作。
