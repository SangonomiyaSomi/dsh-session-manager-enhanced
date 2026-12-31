# 开发与版本记录

简体中文 | [English](Development.en.md)

本项目是 DeepSeek Harness（DSH）的纯源码插件。功能介绍、构建命令与安装方式在 [README.md](README.md)；本文件记录架构、本地开发与验证流程、国际化维护、兼容边界以及版本变更历史。

### 架构与仓库结构

- `index.js`：DSH Host 入口，导出 `apply/inject/name/VERSION`，并在加载时执行启动修复。
- `lib/host.js`：Cordis Host 插件与 HTTP 路由 `/api/session-manager-enhanced/*`；读取会话索引、工作区注册表与环境目录，处理移动、归档、删除、合并、导出导入、草稿元数据和同步桥接。
- `lib/client.js`：通过 `window.__ModuleLoader__.load` 注册的 Web 客户端（React，无需编译）；包含侧栏入口、管理页、对话框、右键菜单和同步页。
- `lib/merge.js`、`lib/archive.js`、`lib/log-format.js`、`lib/compat.js`：合并/归档/日志格式转换，以及 DSH 0.3 与 0.4 的存储格式兼容。
- `lib/sync.js`、`lib/sync-cli.js`、`lib/preferences.js`：Git/OneDrive 备份还原、索引、工作区清单、排序偏好与命令行。
- `lib/session-stop.js`：运行中会话停止、空闲占用释放与写句柄探测。
- `lib/startup-repair.js`、`lib/session-storage-repair.js`：工作区重复记账修复、DSH 0.4 错桶日志修复与备份。
- `locale/*.json`：DSH 插件管理器的标题与简介元数据；`assets/` 为图标与截图。
- `test/*.test.mjs`：Node 内置测试运行器的自动化用例，不依赖外部测试框架。
- `docs/`：历史发布说明与兼容资料；`docs/legacy-readme-v0.4.7.md` 是重构前 README 的只读归档。
- `README.md` / `README.en.md`：中文 / 英文功能、构建与安装说明。
- `Development.md` / `Development.en.md`：中文 / 英文架构、开发、发布与版本记录。

### 本地开发与测试

没有依赖安装或构建步骤；源码即产物。

```powershell
npm run check   # node --check 检查所有运行时 JS
npm test        # node --test 自动发现 test/*.test.mjs
npm pack        # 生成候选 tgz（文件清单由 package.json files 控制）
```

- 验证基线：系统 Node.js 26 与隔离运行时 Node.js 24。
- `test/client.test.mjs` 使用轻量 React/DOM 桩运行真实客户端 bundle，覆盖视图模型、移动请求、停止/释放确认、实时语言切换等。
- `test/client-sync.test.mjs` 驱动真实同步页；`test/sync.test.mjs`、`test/onedrive.test.mjs` 覆盖备份还原、跨版本工作区身份与同步策略。
- `test/host-routes.test.mjs`、`test/host-merge.test.mjs`、`test/merge-preserve.test.mjs`、`test/session-stop.test.mjs`、`test/startup-repair.test.mjs`、`test/session-storage-repair.test.mjs`、`test/i18n.test.mjs` 等覆盖宿主路由、日志操作和资源完整性。

### 国际化（i18n）维护

- 运行时界面由 `lib/client.js` 的 `normalizeUiLocale`、`syncLocale`、`L(zh, en)` 维护，文案目前完整覆盖**简体中文**与**英文**。
- 面板通过 DSH 的 `locale.getLocale().active` 读取当前 DSH 语言；通过 `locale.subscribe` 监听变更，切换语言时更新 store 的 `localeRevision` 并立即重渲染，无需重载。旧版 DSH 没有订阅接口时仍可正常工作。
- 已选择 `zh*` 时用中文；`en*` 以及其他 DSH 界面语言统一回退英文。只有在没有 DSH active locale（例如独立测试或旧环境）时才参考 `navigator.language`。此规则避免把 DSH 的 `ja`、`de` 等设置误覆盖成浏览器中文。
- 插件的错误边界也已使用同一 `L` 本地化，不再出现中文硬编码回退。
- DSH 内置 8 类语言标识均提供插件元数据资源：`zh`、`en`、`ja`、`es`、`fr`、`de`、`ru`、`pt`。`test/i18n.test.mjs` 校验每份 `meta.title/description`、无零宽空格与 BOM、标题互不重复，并检查导出与打包包含 locale。
- 新增元数据语言：在 `locale/<id>.json` 添加 `meta.title/description` 并把它加入测试的白名单。新增**运行时**语言：需要扩展 `normalizeUiLocale`，并为 `L(zh,en)` 的文案增加对应语言分支/字典；当前未声称完整支持 zh/en 以外的运行时语言。

### 发布与验证流程

1. 在插件工作区内修改，递增 `package.json` 的待发布版本，保持 `repository.url`、`dsh.bundle.patch`、`exports`、`files` 完整。
2. 更新 `docs/release-notes-vX.Y.Z.md`（简体中文，首节 `## 更新内容`，末尾 `## 安装`）与 `Development.md` 的版本记录。
3. 运行 `npm run check`、`npm test`；在 `D:\DeepSeek Harness\VENV\0.4.0`（DSH `0.4.0-rc.1`，隔离 Node 24）与 `D:\DeepSeek Harness\VENV\0.3.0`（DSH `0.3.0-rc.5`）重新运行全量测试。
4. 在仓库外 `npm pack`，检查文件清单、哈希、版本与发布说明；通过隔离 CLI 安装到两个版本槽，核对 `plugin list`、安装文件哈希、profile 依赖及 `--dump-config`。
5. 在工作区 `dist/` 生成唯一候选验证包（含 tgz、中文验证说明、SHA256SUMS），交付用户实机验证。**未获实机确认前不提交、不推送、不发布。**
6. 用户实机确认并授权后，定稿说明，按 **GitHub Release（推 main、标签、附件）→ npm（核验 latest 与 repository.url）→ awesome-dsh-plugin 市场 PR（自检、仅改条目 YAML、确认 CI 全部通过）** 顺序发布。

更详细规则由本机用户技能 `dsh-plugin-release` 与 `AGENTS.md` 约束。历史发布说明见 `docs/release-notes-v0.4.5.md`、`docs/release-notes-v0.4.6.md`、`docs/release-notes-v0.4.7.md`、`docs/release-notes-v0.4.8.md`。

### 兼容与已知边界

- 支持 DSH 0.3.x、0.4.x 的 JSONL 会话后端（含 zstd）；可选 SQLite 等后端不在支持范围，写操作明确拒绝。
- 数据移动遵循“工作区 ID + 成员目录”。旧版本造成的错归会话、错加目录、遗留子上下文不会在启动时自动迁移或删除；可在管理器中按工作区 ID 移动，或确认备份后重新还原。v0.4.7 的目录恢复只还原缺失工作区自身的主目录，不自动重建额外非主目录。
- 合并与手动导入对话框的目标工作区选择仍沿用路径匹配；同步备份/还原使用工作区身份。若共享目录下需要区分，移动对话框可指定工作区 ID。
- 停止运行中会话、释放空闲占用都是有损操作，必须由用户确认；不会自动停止或释放其他进程的写句柄。
- 运行时 UI 语言为完整 zh/en；其他 DSH 语言的元数据已本地化，面板回退英文。

### 版本记录

- **v0.4.8（2026-12-29 发布）**：运行时 i18n 跟随 DSH 实时切换并修复非支持语言回退；错误边界本地化；新增日/西/法/德/俄/葡插件元数据；README 重写为仅保留功能/构建/安装的双语文档（现拆分为 `README.md` / `README.en.md`）；新增双语 Development 文档（现拆分为 `Development.md` / `Development.en.md`），迁入版本记录与开发流程；`npm test` 改为自动发现。
- **v0.4.7（2026-12-29 发布）**：同步备份记录 `workspaceId`、标题和独立工作区清单；还原按归档身份选择工作区，共享主目录不再误归；DSH 0.4 缺少工作区时先以独占临时目录新建再设置共享主目录，避免复用/改名已有工作区；清洗旧备份夹带的环境表，只恢复自身目录；下一次备份会修复污染/陈旧清单且不重压未变日志。已实机验收 B 机仅默认工作区、无会话时批量还原正确。
- **v0.4.6（2026-12-29 发布）**：未运行但仍 live 的会话显示「占用中」并支持确认后释放写句柄；合并把最后自有任务板重归属到新会话 ID，修复 Agent Teams 共享任务不显示；DSH 0.4 多目录/共享目录移动改为工作区 ID + 成员目录，允许同工作区换目录；移动根会话级联迁移全部子智能体和侧聊上下文，已就位根可再次移动补齐。同时继续兼容 DSH 0.3。
- **v0.4.5**：手动停止普通运行中会话（二次确认、取消、等待 idle、释放）；新增 DSH 0.4 错桶日志的启动检测与基于日志头/实际桶的保守修复，逐文件备份、不改事件正文；升级与边界详见 `docs/release-notes-v0.4.5.md`。
- **v0.4.4**：子智能体会话纳入全选与视图模型；删除普通父会话必定级联清理整棵 subagent/side 树并核验补偿注册表残留；孤儿子会话可删除；合并/移动/归档仅作用于普通会话。
- **v0.4.3**：合并保留变更请求工具与绑定、子智能体目录、时间线插件记录、目标/待办/审批等可持久化面板信息与工具结果，不再只留正文。
- **v0.4.2**：无标题子智能体上下文不再被同步备份排除，保留身份、父归属和内容；管理页默认收起子智能体并提供显示开关；适配 DSH 0.4.0-alpha.2。
- **v0.4.1**：正式同时支持 DSH 0.3.x 与 0.4.x；导出/同步统一写新版归档格式，导入/还原/合并按目标 DSH 转换；支持 0.3 与 0.4 间双向迁移，包含工作区 v3 环境与 `environment/change` 重映射。
- **v0.4.0**：首版支持 DSH 0.4 的同步备份与还原，以及子智能体身份、工作区模型及兼容层；后续 v0.4.1 取代早期预发布限制。
- **v0.3.x**：v0.3.3 起启动时自动修复重复工作区记账；此前版本逐步引入 OneDrive/Git 同步、合并、草稿救援、标题/置顶/排序同步、归档、视图偏好与子智能体上下文处理。
- **v0.2.x**：引入固定侧栏入口、批量管理、右键菜单、同步与偏好保护等基础能力。

## 许可

[MIT](LICENSE)
