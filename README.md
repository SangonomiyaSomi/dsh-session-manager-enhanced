# dsh-session-manager-enhanced

**DSH Web 的会话管理增强版。** 把所有工作区的会话集中到一处，批量移动、归档、删除、导出与导入，救援会话输入框里还没发出去的草稿，并支持手动或自动同步到自己的 Git 仓库。

**An enhanced session manager for the DSH Web UI.** Manage every session across workspaces in one place: move, archive, delete, export and import in bulk, rescue composer drafts that were never sent, and sync sessions to your own Git repository manually or automatically.

---

## 状态 / Status

- 当前版本：`0.2.3`
- 宿主声明：`>=0.2.3-alpha.2 <0.4.0-0`（`engines.dsh`）
- 运行环境：DSH Web 界面（`dsh web` 或 Desktop）

 0.2.3 已实现下方列出的全部能力；仓库不承诺尚未实现的行为。

 Version 0.2.3 implements everything listed below.

## 功能 / Features

### 侧栏固定入口 / Pinned sidebar entry

左侧栏底部固定一个图标入口，点开即进入管理页，不随当前会话变化。

### 会话页 / Sessions

- 跨工作区列出所有会话，显示标题、所属工作区、大小与创建时间。
- **无标题会话**显示为“无标题会话 · 会话 ID 后 8 位”，不再被藏起来。
- 搜索标题、会话 ID 或路径；按工作区筛选；可显示/隐藏已归档会话。
- **多选、全选、取消全选**：勾选后一次处理多个会话。
- **移动**：移动到另一个工作区（下拉选择），或填写其他已存在路径。
- **归档 / 取消归档**：批量执行，立即生效。
- **删除**：二次确认弹窗列出行将删除的会话，可同时清除浏览器里的草稿；删除不可撤销。
- **导出**：打包为 `.zip`（Windows 默认）或 `.tar.gz`（Linux/macOS 默认），可附带浏览器草稿；包含会话日志、附件与清单。
- **导入**：选择压缩包并还原到指定工作区；自动识别 `.zip`、`.tar.gz`、`.tgz`，会话 ID 冲突时生成新 ID，包里的草稿会写回浏览器（已有内容的不覆盖）。
- **清理会话缓存**：比对真实会话目录与 `session_projcache/sessions`，只删除没有对应会话的孤立 `.json` 缓存文件；非 `.json` 文件、备份文件、目录、缓存表和缺失缓存都不处理。确认弹窗会显示会话数、缓存文件数、将删除数与保留数。删除会话本身不会顺带删缓存。
- 双击一行打开会话，或点行尾“打开”。
- **运行中的会话**被锁定：不能移动、归档、删除或导出备份。

### 右键菜单 / Context menus

- **会话行右侧 … / 右键**：移动到另一工作区…、备份会话、删除会话…；归档/取消归档仍使用 DSH 原生菜单项。
- **工作区右侧 … / 右键**：导入会话…，直接把压缩包还原到该工作区。

### 草稿救援 / Draft rescue

“草稿救援”标签页读取浏览器 `localStorage` 中 `dsh.conversation.*` 的草稿（包括无标题、已归档甚至会话已不存在的输入框内容），可以：

- 打开对应会话；
- 把草稿恢复成一个新会话；
- 复制到剪贴板；
- 删除草稿。

### 会话同步 / Git sync

把会话按工作区打包，增量同步到自己的 Git 仓库（GitHub 或任何 Git 远端）。同步 Tab 提供：

- **本地仓库目录**：选一个专用目录，插件在这里维护 Git 工作树；空目录会自动 `git init`，已有仓库必须是该目录的根。
- **远端仓库**：填写 GitHub 仓库 URL（HTTPS 或 SSH）和分支。GitHub 上的空仓库需先手动创建。
- **三种认证方式**：`Windows 凭据`（Git Credential Manager）、`GitHub CLI`（复用 `gh auth token`，令牌只通过环境变量传给 git）、`HTTPS 令牌`（PAT 写入 Windows 凭据管理器，不落盘、不回传）。
- **立即备份**：扫描本地新增、修改、归档状态变化和已删除的会话，只为变化的会话重写压缩包；没有变化的文件不动，因此不会重复上传。
- **哈希算法与重试**：本地仓库自动匹配远端 Git 的 SHA-1/SHA-256 对象格式；推送失败会记录下来，并在下一次备份时重试，不会因为“内容无变化”而永远停在本地。
- **立即还原**：拉取远端索引，导入本地缺失的会话，更新归档属性；本地内容被改过时保留本地并报告冲突，不会静默覆盖。
- **自动同步**：勾选后，DSH 关闭时由后台 CLI 执行一次备份；DSH 启动后自动执行一次还原。
- **同步范围**：全部工作区，或只同步选定的工作区。范围外的会话不会被修改或删除。
- **删除同步方式**：`保留远程副本`（本地删除后远端保留，还原时可选择是否恢复）或 `同时删除远程`。
- **附加选项**：是否包含附件、缺失工作区的回退目录、还原时是否恢复本地已删除的会话。

仓库内按 `workspaces/<工作区>/sessions/<会话>.zip` 存放，每个会话一个包；索引 `.dsh-sync/index.json` 记录工作区与内容指纹。归档是属性变化，也会触发该会话包更新。令牌不会写进配置或索引。

## 环境需求 / Requirements

- DeepSeek Harness `>=0.2.3-alpha.2 <0.4.0-0`
- DSH Web 界面（`dsh web` 或 Desktop）
- 会话同步需要本机 `git`；用 GitHub CLI 认证时需要 `gh`

## 安装 / Install

### 从 npm 安装（推荐）

```sh
dsh plugin add dsh-session-manager-enhanced
```

或在 Web 界面的 **插件 / Plugin Manager → 添加插件 / Add plugin** 里输入包名 `dsh-session-manager-enhanced`（可附加版本号），安装完成后选择 **立即启用 / Enable now**。插件详情页的 **版本 / Versions** 可以检查并更新到后续发布的 npm 版本。

### 从本目录安装

源码开发时从本目录安装：

```sh
dsh plugin add "<本目录绝对路径>"
```

或在 **插件 / Plugin Manager → 添加插件 / 本地目录** 选择本目录。

本地开发时使用 `link:` 安装，修改 `lib/client.js` 后客户端会热更新；修改 `lib/host.js` 或清单后，在 Plugin Manager 里禁用再启用本插件（或重新安装）以重载宿主端。

## 使用 / Usage

1. 打开左侧栏的**会话管理增强版**图标。
2. 在“会话”页筛选、勾选要处理的会话。
3. 用上方按钮批量移动 / 归档 / 导出 / 删除，或直接操作每一行的 `…` 菜单；需要清理孤立缓存时，点右上角“清理会话缓存”查看比对结果并确认。
4. 在“草稿救援”页找回尚未发出的输入内容。
5. 在“同步”页填本地目录与远端仓库，保存并测试连接后即可手动备份/还原；需要时打开自动同步。

除“会话同步”外，数据都留在本机；只有启用同步并执行备份/还原时才会访问你配置的 Git 远端。

## 宿主 API / Host API

客户端通过宿主注册的同源路由调用，无需额外端口：

| 路由 | 作用 |
| --- | --- |
| `POST /api/session-manager-enhanced/list` | 会话、工作区、归档状态与标题快照 |
| `POST /api/session-manager-enhanced/move` | 批量移动会话到目标工作区 |
| `POST /api/session-manager-enhanced/archive` | 批量归档或取消归档 |
| `POST /api/session-manager-enhanced/delete` | 批量删除会话 |
| `POST /api/session-manager-enhanced/cache/clean` | 只删除没有对应会话目录的孤立 `.json` 缓存文件 |
| `POST /api/session-manager-enhanced/export` | 导出为 zip / tar.gz 附件 |
| `POST /api/session-manager-enhanced/import` | 从压缩包还原会话 |
| `POST /api/session-manager-enhanced/sync/status` | 同步配置、仓库状态与上次结果 |
| `POST /api/session-manager-enhanced/sync/save` | 保存同步配置（可选保存令牌到系统凭据） |
| `POST /api/session-manager-enhanced/sync/test` | 测试远端连接与认证 |
| `POST /api/session-manager-enhanced/sync/backup` | 立即备份 |
| `POST /api/session-manager-enhanced/sync/restore` | 立即还原 |

批量接口返回 `results`，逐项给出 `ok` 或 `error.code / error.message`。

## 分类 / Category

- 插件目录分类：**会话与消息**（`category: session`）
- 目录条目：[docs/awesome-entry.yml](docs/awesome-entry.yml)

## 仓库结构 / Layout

```
package.json           清单：engines.dsh、dsh.bundle.patch、dsh.client、exports、files
cordis.patch.yml       bundle patch：插入插件行
lib/host.js            宿主端：会话定位、移动、归档、删除、导入导出路由
lib/archive.js         零依赖 zip / tar.gz 读写
lib/log-format.js      DSH 会话日志格式：zstd 帧、header、编码/重写
lib/sync.js            同步引擎：配置、Git、扫描、指纹、索引、备份/还原
lib/sync-cli.js        离线 CLI：DSH 退出后执行备份
lib/client.js          客户端：侧栏入口、管理页、弹窗与右键菜单
locale/{zh,en}.json    插件管理器显示的标题与描述
icon.svg               插件图标
assets/icon-180.png    目录卡片图标（位图）
test/                  编码/路径、同步引擎与宿主路由集成测试
docs/awesome-entry.yml 插件目录条目
```

## 开发 / Development

```sh
npm run check   # 检查 host/client/sync/sync-cli/log-format 语法
npm test        # node --test test/
```

## 限制 / Limits

- 运行中的会话不允许移动、归档、删除或导出，避免破坏正在写入的 Agent 状态。
- 删除会话只移除会话日志与索引记录，无法撤销；被多个会话共享的附件对象会保留。
- 清理会话缓存只删除 `session_projcache/sessions` 目录下没有对应会话的孤立 `.json` 文件；不重建缺失缓存，不删除非 `.json` 条目，也不会改动会话日志、会话目录、工作区、归档状态或 `.dsh` 下的其他文件。会话目录缺失、为空或不是普通目录时拒绝执行。
- 导入只接受本插件导出的包格式（含 `manifest.json`），上限 1 GiB。
- 同步使用本机 `git`；需要 Git 2.30+。远端仓库需预先创建，首次推送需有推送权限。
- 同步只在备份/还原时访问远端；自动备份在 DSH 正常退出时触发，强制结束进程可能来不及执行。
- 运行中的会话不会进入备份；同一时间只允许一个备份或还原任务。
- 同步目录是插件专用的 Git 工作树，请不要把其他项目文件放进该目录。

## 许可 / License

MIT
