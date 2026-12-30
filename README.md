# dsh-session-manager-enhanced

[![npm](https://img.shields.io/npm/v/dsh-session-manager-enhanced.svg)](https://www.npmjs.com/package/dsh-session-manager-enhanced)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

简体中文 | [English](README.en.md)

用于 DeepSeek Harness 的会话管理增强插件：把所有工作区的会话集中到一处，批量移动、归档、删除、导出、导入与合并，救援尚未发送的草稿，并把会话同步到自己的 Git 仓库或 OneDrive。

> 版本变更记录、架构与开发流程已迁移到 [Development.md](Development.md)；本文件只介绍功能、构建与安装。

## 功能截图

**会话总览与批量管理**

![会话总览与批量管理](assets/screenshots/sessions.png)

**会话合并**

![会话合并](assets/screenshots/merge-dialog.png)

**草稿救援**

![草稿救援](assets/screenshots/draft-rescue.png)

**OneDrive 同步**

![OneDrive 同步](assets/screenshots/onedrive-sync.png)

## 功能

### 集中式会话管理

- 固定入口出现在 DSH 侧栏，管理页集中显示所有工作区的普通会话、归档会话与子智能体上下文。
- 支持按标题、子智能体标签、归属父会话、ID、路径或工作区搜索和筛选；可显示已归档会话与子智能体会话。
- 会话页默认收起子智能体上下文；打开「显示子智能体会话」后可看到标签、父会话与根会话归属，避免大量上下文挤占普通会话列表。
- 可多选并进行批量操作。「全选」涵盖当前显示的空闲子智能体；合并、移动、归档等只作用于普通会话。永久删除父会话会连同整棵子智能体与侧聊上下文树一起清理，父会话已缺失的孤儿子会话可单独删除。
- 会话行和侧栏工作区行都提供右键菜单快捷入口；无标题普通会话仍以「无标题会话 · ID 后 8 位」显示，不会被隐藏。

### 移动

- 目标按「工作区 + 目录」选择。DSH 0.4 的工作区由工作区 ID 识别；同一工作区有多个目录时可指定具体目录，多个工作区共享同一主目录时也不会混淆。
- 允许在同一工作区内换目录；已归属目标工作区且位置一致的会话才会被视为重复移动。
- 移动普通根会话时，会级联迁移其全部层级的子智能体与侧聊上下文：同步更新日志所在桶与日志头 `cwd`，保留父会话归属，工作区账目只记录根会话。
- 对旧版本遗留的分散上下文，可把已在目标工作区的根会话再次移动到其当前工作区与目录来补齐；搜索、索引和存储缓存按 DSH 的会话布局维护。

### 归档、删除与占用释放

- 支持归档、取消归档、永久删除；删除和移动前会检查运行状态与写句柄占用。
- DSH 0.4 中运行中的普通会话可在二次确认后手动停止：取消当前轮次，等待 Agent 空闲，释放实时持有并关闭写入句柄；排队但未处理的输入可能丢弃，外部副作用不可撤销。
- 「未运行但仍被本进程持有」的会话显示为「占用中」，可显式确认后释放占用与写入句柄，再正常删除；其他窗口或进程持有的写句柄会被明确拒绝并提示先关闭占用源。
- 删除普通会话仍不会自动停止或释放正在工作的智能体；所有停止、释放入口都要求二次确认和显式勾选声明。

### 合并会话

- 把一个或多个来源会话按有效时间从早到晚合并到一个新会话；目标会话的标题成为结果标题，可按需保留或删除原会话。
- 每个参与会话先剔除末尾连续未完成的失败轮，再计算有效时间范围；参与会话的有效区间不能重叠，较新的会话放在后面。
- 结果保留参与会话实际使用过且本机可用的所选 Agent 预设；必要时从兼容来源取初始系统提示作为环境头。
- 保留变更请求所需的工具调用与绑定、子智能体目录、时间线插件记录、目标、待办、审批等可持久化元数据，以及工具结果和对话；合并不会改写来源日志。
- Agent Teams「共享任务」面板随会话 ID 迁移：采用合并顺序中最后一个仍保留自有任务板的会话作为新会话任务板；其他团队或会话的任务记录原样保留为历史数据。

### 导出与导入

- 导出会话日志、附件、可用草稿和清单为 `.zip`（Windows 默认）或 `.tar.gz`（Linux/macOS 默认），可包含选中的子智能体上下文；归档统一写新版格式（`formatVersion: 2`）。
- 导入时可把归档转换到目标 DSH 的版本格式：兼容 DSH 0.3.x 的单目录模型与 DSH 0.4.x 的工作区 ID、环境目录模型；子智能体保留身份与父归属并归一化为正确的上下文。
- 导入普通根会话时登记到目标工作区账目；子智能体上下文从不写入账目，导入已有副本时按规则替换或清理旧副本。

### 草稿救援

- 从浏览器本地存储读取尚未发送的输入框草稿，集中显示并可复制恢复；包含无标题会话、已隐藏会话与子智能体会话的草稿。
- 删除会话前如检测到草稿会提醒并可导出；导出归档可选附带草稿；导入或同步还原时可恢复缺失的草稿，已有非空草稿不会被覆盖。

### 同步到 Git 或 OneDrive

- 支持手动和定时自动备份、增量还原；可将会话与归档状态同步到自己的 Git 仓库或 OneDrive 内的专用文件夹，并在另一台电脑上还原。
- 会话标题随日志同步；置顶顺序、手动排序和排序模式也可同步，并带本机修改检测、冲突保护、重试和校验恢复。
- 备份索引与工作区模型记录 `workspaceId`、标题与目录；跨设备还原按归档身份解析工作区。即使多个工作区共享同一主目录、目标机工作区 ID 不同，或本机缺少该工作区，也会还原到正确归属，而不是并入排在前面的另一个工作区。
- 在 DSH 0.4 上缺失共享主目录的工作区时，会在独立临时目录创建新工作区并通过环境资源设置在共享目录上，随后清理临时目录；已有工作区不被改名或合并。目录恢复只保留该工作区自身的主目录，不夹带其他工作区目录。
- 备份只保存每个工作区自己的环境与目录；旧版备份中串入其他工作区环境表的污染清单会在还原时按会话归档清洗，下一次成功备份也会自动修复清单而不重压未变化的日志。
- 同步保留无标题子智能体上下文、父归属与内容，账目只含普通根会话；删除策略可同步删除远端归档，也可保留远端文件。
- Git 方式需要本机 `git`；OneDrive 方式使用系统检测到的 OneDrive 专用子文件夹，可手动浏览选择或填写路径。仓库、路径和连接状态在「同步」页配置，首次使用请先测试连接。

### 启动自检与修复

- 插件加载时检查工作区注册表中的重复会话记账：仅当会话日志位置能唯一证明归属时，移除错误工作区的重复项，原文先备份为 `workspace.json.repair-backup-*.bak`；无法安全判定的冲突只警告，不改写。
- 在 DSH 0.4 上还会检测因手工移动 `.dsh/sessions` 目录造成的日志头 `cwd` 与存储桶不一致：仅在旧目录已不存在、实际桶唯一对应已注册且存在的目录时修复，逐文件保留 `.repair-backup-*.bak`，事件与正文不变；DSH 0.3 不执行该改写。

### 国际化

- 界面自动跟随 DSH「设置 → 通用 → 语言」；在中文与英文之间切换时即时刷新，无需重载 DSH。简体中文和英文的运行时界面文案均完整维护。
- 插件市场与管理器的标题、简介提供 DSH 内置的 8 种语言资源：简体中文、English、日本語、Español、Français、Deutsch、Русский、Português。
- 运行时界面当前支持简体中文和英文；选择其他 DSH 界面语言时，已本地化的插件元数据使用对应语言，面板文案统一回退英文。

## 环境要求

- DeepSeek Harness **0.3.x / 0.4.x**，插件同时兼容两代工作区模型。已在 DSH `0.3.0-rc.5`、`0.4.0-rc.1` 隔离环境验证。
- 仅支持 DSH 默认的 JSONL 会话存储后端（含 zstd 压缩日志）；启用可选 SQLite 等非 JSONL 后端时，涉及会话文件的读取与管理操作会被拒绝，避免损坏数据。
- Git 同步需要本机有可用的 `git`；OneDrive 同步需要本机安装 OneDrive 并使用 OneDrive 根目录内的专用子文件夹。
- 插件本身没有第三方运行时依赖，不需要编译或打包器。测试与命令行工具使用 Node.js；本版在系统 Node.js 26 与 DSH 隔离运行时 Node.js 24 上通过全部测试。

## 构建与检查

插件直接发布源码：`index.js` 是 Host 入口，`lib/client.js` 由 DSH 的客户端模块加载器加载，`lib/` 其余文件是宿主侧 ESM 模块和同步命令行。**没有前端编译、打包或生成步骤。**

```powershell
git clone https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced.git
cd dsh-session-manager-enhanced

# 语法检查
npm run check

# 全部自动化测试（自动发现 test/*.test.mjs）
npm test

# 生成可安装的 npm 压缩包
npm pack
```

`npm pack` 会在当前目录生成 `dsh-session-manager-enhanced-<version>.tgz`。把该文件加入任一 DSH profile 即可安装测试包：

```powershell
dsh plugin --profile <profile> add .\dsh-session-manager-enhanced-<version>.tgz
```

发布前请阅读 [Development.md](Development.md) 的验证流程；不同版本变更见 [docs/release-notes-v0.4.7.md](docs/release-notes-v0.4.7.md) 等发布说明。

## 安装

**在 DSH 中安装（推荐）**

打开「插件页」→ 点击「添加插件」→ 输入 `dsh-session-manager-enhanced` → 点击「安装」。安装后侧栏会出现固定入口。

**通过 npm 安装到指定 profile**

```sh
dsh plugin --profile <profile> add dsh-session-manager-enhanced@0.4.8
```

**通过 GitHub Release 附件安装**

```sh
dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.8/dsh-session-manager-enhanced-0.4.8.tgz
```

> 如果镜像源尚未同步刚发布的版本，请使用带明确版本号或 GitHub 附件地址；更新已有安装可用 `dsh plugin --profile <profile> add dsh-session-manager-enhanced@<version>`，然后重启 DSH。升级前建议备份 `.dsh/sessions`、`.dsh/storages` 与同步备份目录。

## 开发与许可

- 开发、架构、i18n 维护、发布流程、兼容边界与完整版本记录：[Development.md](Development.md)
- 历史发布说明：[docs/release-notes-v0.4.5.md](docs/release-notes-v0.4.5.md)、[docs/release-notes-v0.4.6.md](docs/release-notes-v0.4.6.md)、[docs/release-notes-v0.4.7.md](docs/release-notes-v0.4.7.md)
- 旧版单文件 README（v0.4.7 时点）已归档到 [docs/legacy-readme-v0.4.7.md](docs/legacy-readme-v0.4.7.md)
- 许可证：[MIT](LICENSE)
