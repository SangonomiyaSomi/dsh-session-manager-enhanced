# dsh-session-manager-enhanced

**DSH Web 的会话管理增强版。** 把所有工作区的会话集中到一处，批量移动、归档、删除、导出与导入，救援会话输入框里还没发出去的草稿，并支持手动或自动同步到自己的 Git 仓库或 OneDrive 文件夹。

**An enhanced session manager for the DSH Web UI.** Manage every session across workspaces in one place: move, archive, delete, export and import in bulk, rescue composer drafts that were never sent, and sync sessions to your own Git repository or a OneDrive folder, manually or automatically.

---

## 状态 / Status

- 当前版本：`0.2.4`
- 宿主声明：`>=0.2.3-alpha.2 <0.4.0-0`（`engines.dsh`）
- 运行环境：DSH Web 界面（`dsh web` 或 Desktop）

 0.2.4 已实现下方列出的全部能力；仓库不承诺尚未实现的行为。

 Version 0.2.4 implements everything listed below.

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

### 会话同步 / Session sync（Git 与 OneDrive）

把会话按工作区打包，增量同步到自己的 Git 仓库（GitHub 或任何 Git 远端），或者写入 OneDrive 内的专用仓库文件夹，由 OneDrive 客户端在设备之间传递。同步 Tab 的“同步方式”可以二选一：

- **Git 仓库**：默认方式，兼容 0.2.3 及更早版本的配置。
- **OneDrive**：选择一个 OneDrive 内的文件夹作为仓库，不需要 Git、远端地址、分支或令牌，也不会在仓库文件夹里初始化 Git。

两种方式共用同一套增量备份、还原、冲突保护、删除策略、范围与自动同步选项，只是仓库所在位置不同。

#### Git 仓库

- **本地仓库目录**：选一个专用目录，插件在这里维护 Git 工作树；空目录会自动 `git init`，已有仓库必须是该目录的根。
- **远端仓库**：填写 GitHub 仓库 URL（HTTPS 或 SSH）和分支。GitHub 上的空仓库需先手动创建。
- **三种认证方式**：`Windows 凭据`（Git Credential Manager）、`GitHub CLI`（复用 `gh auth token`，令牌只通过环境变量传给 git）、`HTTPS 令牌`（PAT 写入 Windows 凭据管理器，不落盘、不回传）。
- **立即备份**：扫描本地新增、修改、归档状态变化和已删除的会话，只为变化的会话重写压缩包；没有变化的文件不动，因此不会重复上传。变更提交到本地工作树并推送到远端分支。
- **哈希算法与重试**：本地仓库自动匹配远端 Git 的 SHA-1/SHA-256 对象格式；推送失败会记录下来，并在下一次备份时重试，不会因为“内容无变化”而永远停在本地。
- **立即还原**：拉取远端索引，导入本地缺失的会话，更新本地已同步的会话和归档属性；本地相对上次同步被改过时保留本地并报告冲突，不会静默覆盖。

#### OneDrive 文件夹

选择 OneDrive 内的一个专用子文件夹作为仓库：在 A 机备份后，OneDrive 客户端把仓库文件夹同步到云端及 B 机，在 B 机选择同一个 OneDrive 文件夹即可还原；从 B 机备份回 A 机同理。

1. 在 A 机打开同步 Tab，同步方式选 **OneDrive**。
2. 在“OneDrive 仓库文件夹”中确认路径。默认建议 `<OneDrive>\DSH-Session-Sync`：可以直接修改路径，也可以点“浏览 OneDrive 文件夹…”逐级进入并选择已有子文件夹。
3. 点“保存配置”（可先点“测试连接”确认文件夹可读写），再点“立即备份”。
4. 等 OneDrive 客户端完成上传。在已登录同一 OneDrive、并且已同步该文件夹的 B 机上选择同一个 OneDrive 文件夹并保存，然后点“立即还原”。B 机再备份、A 机还原即可把 B 机的改动带回来。

细节与保证：

- **文件夹规则**：仓库必须是检测到的 OneDrive 根目录下的专用子文件夹，不能直接使用 OneDrive 根目录本身，也不能位于 OneDrive 之外。检测来源为 `OneDrive` / `OneDriveConsumer` / `OneDriveCommercial` 环境变量及用户目录下的默认位置；特殊安装方式可设置环境变量 `DSH_SYNC_ONEDRIVE_ROOT` 指向自己的 OneDrive 根目录，设置后只识别该目录。
- **自动创建**：所选子文件夹还不存在时，首次备份会自动创建；“测试连接”对尚不存在的路径只提示将在首次备份时创建，不会提前创建目录或写入任何内容。对已存在的文件夹，测试连接会实际写入一个 `.tmp` 探测文件并删除，以确认可读写。
- **仓库布局**：与 Git 模式相同，按 `workspaces/<工作区>/sessions/<会话>.zip` 存放，每个会话一个包，`workspaces/<工作区>/workspace.json` 记录工作区与其中的会话。索引是仓库文件夹内可见的 `dsh-sync/index.json`。OneDrive 客户端可能跳过隐藏文件或 `.tmp` 临时文件，因此 OneDrive 模式不使用点开头的目录，并且每个 zip、清单与索引都先写入 `.tmp` 临时文件再原子重命名；内容没有变化的会话不会重写，也不会重复上传。
- **状态保存在本机**：每台机器的同步基线（哪些会话是本机上次同步的版本、哪些是本机已删除的）保存在各自的 `.dsh/session-manager-enhanced/state/`，不会随 OneDrive 共享。备份只写入仓库文件夹，不会写入另一台机器的本地状态。
- **跨设备还原与工作区回退**：备份索引记录的是备份机的工作区绝对路径。还原时，如果该路径在本机存在，会话就还原到该工作区；如果该路径在本机不存在，则还原到“缺失工作区时回退到”选择的本机工作区。切换到 OneDrive 方式时页面会默认把第一个本机工作区填入该选项，可按需更改；B 机和 A 机都建议确认。没有设置回退且备份里的工作区在本机不存在时，该会话记为失败（`workspace-missing`），其余会话照常还原。若还原设备上从未有过备份里的工作区，DSH 也可以在回退工作区中直接创建会话。
- **跨设备内容与冲突**：不同机器的会话日志头部带有各自的工作区路径，因此同一会话在两台机器上的内容指纹可以不同。插件分别记录“本机基线”和“最后一次应用的远端指纹”：本机未修改时，远端新备份会更新本地副本，归档属性随包生效；本机相对上次同步修改过时保留本地并报告冲突；远端指纹没有变化时不会因为路径不同而反复覆盖或误报冲突。若远端新版本的压缩包尚未下载到本机，会提示缺少压缩包并记为该会话失败，等 OneDrive 同步完成后重试即可。
- **不会误删其他设备的会话**：只有本机曾经同步过、并且现在从本机消失的会话才会被当作“本地已删除”。仓库里由其他设备写入、而本机从未拥有过的会话，在备份时会保留其索引与压缩包（计入“保留其他设备备份”），即使删除方式选的是“同时删除远程”也不会删除。
- **删除语义**：“保留仓库中的同一会话”只在本机记录删除，不删除 OneDrive 中的 zip 与索引条目，之后可用“还原时恢复本地已删除的会话”找回；“同时删除仓库中的同一会话”会在本机确认该会话已本地删除后，移除共享文件夹中的 zip 与索引条目，OneDrive 客户端随之同步删除。还原端的本地副本不会因为索引条目消失而被删除。

#### 两种方式共用的选项

- **立即备份**：扫描本地新增、修改、归档状态变化和已删除的会话，只为变化的会话重写压缩包；没有变化的文件不动。
- **立即还原**：读取仓库索引，导入本地缺失的会话，更新本地未修改的会话及归档属性；本地内容被改过时保留本地并报告冲突，不会静默覆盖。还原前会再次确认。
- **自动同步**：勾选后，DSH 关闭时由后台 CLI 执行一次备份；DSH 启动后自动执行一次还原。两种同步方式都支持；OneDrive 模式要求 OneDrive 客户端在后台正常运行并已完成文件夹同步。
- **同步范围**：全部工作区，或只同步选定的工作区。范围外的会话不会被修改或删除。
- **删除同步方式**：`保留远程副本`（本地删除后远端保留，还原时可选择是否恢复）或 `同时删除远程`。
- **附加选项**：是否包含附件、缺失工作区的回退目录、还原时是否恢复本地已删除的会话。

令牌不会写进配置或索引；归档是属性变化，会触发该会话包更新。

## 环境需求 / Requirements

- DeepSeek Harness `>=0.2.3-alpha.2 <0.4.0-0`
- DSH Web 界面（`dsh web` 或 Desktop）
- 会话同步：
  - 选择 **Git 仓库** 时需要本机 `git`；用 GitHub CLI 认证时需要 `gh`
  - 选择 **OneDrive** 时需要已安装并登录 Microsoft OneDrive 同步客户端，且该文件夹对运行 DSH 的用户可读写；不需要 `git`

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
5. 在“同步”页先选择同步方式：Git 仓库填写本地目录、远端仓库地址、分支与认证；OneDrive 选择 OneDrive 内的专用子文件夹。保存并测试后即可手动备份/还原；需要时打开自动同步。

除“会话同步”外，数据都留在本机；只有启用同步并执行备份/还原时才会访问你配置的 Git 远端或 OneDrive 仓库文件夹。OneDrive 方式本身不发起任何网络请求，上传与下载由 OneDrive 客户端完成。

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
| `POST /api/session-manager-enhanced/sync/status` | 同步配置、当前同步方式、OneDrive 检测结果、仓库状态与上次结果 |
| `POST /api/session-manager-enhanced/sync/save` | 保存同步配置（Git 令牌可选保存到系统凭据） |
| `POST /api/session-manager-enhanced/sync/test` | 测试 Git 远端连接与认证，或检查 OneDrive 文件夹是否存在、可读写及索引状态 |
| `POST /api/session-manager-enhanced/sync/backup` | 立即备份到当前配置的 Git 仓库或 OneDrive 文件夹 |
| `POST /api/session-manager-enhanced/sync/restore` | 从当前配置的 Git 仓库或 OneDrive 文件夹立即还原 |
| `POST /api/session-manager-enhanced/sync/onedrive/folders` | 只读列出检测到的 OneDrive 根目录，或其中的子文件夹（供同步页选择器使用，不能越出 OneDrive） |

批量接口返回 `results`，逐项给出 `ok` 或 `error.code / error.message`。

## 分类 / Category

- 插件目录分类：**会话与消息**（`category: session`）
- 目录条目：[docs/awesome-entry.yml](docs/awesome-entry.yml)

## 仓库结构 / Layout

```
package.json           清单：engines.dsh、dsh.bundle.patch、dsh.client、exports、files
cordis.patch.yml       bundle patch：插入插件行
lib/host.js            宿主端：会话定位、移动、归档、删除、导入导出与同步路由
lib/archive.js         零依赖 zip / tar.gz 读写
lib/log-format.js      DSH 会话日志格式：zstd 帧、header、编码/重写
lib/sync.js            同步引擎：两种 provider（Git / OneDrive）、扫描、指纹、索引、备份/还原
lib/sync-cli.js        离线 CLI：DSH 退出后执行备份（两种同步方式通用）
lib/client.js          客户端：侧栏入口、管理页、同步页、OneDrive 文件夹选择器、弹窗与右键菜单
locale/{zh,en}.json    插件管理器显示的标题与描述
icon.svg               插件图标
assets/icon-180.png    目录卡片图标（位图）
test/                  日志/归档、同步引擎（含 OneDrive 双机往返）、宿主路由与客户端交互测试
docs/awesome-entry.yml 插件目录条目
```

## 开发 / Development

```sh
npm run check   # 检查 host/client/sync/sync-cli/log-format 语法
npm test        # node --test test/
```

测试覆盖：

- `test/sync.test.mjs`：Git 方式备份/还原、推送重试、删除策略、连接测试。
- `test/onedrive.test.mjs`：模拟两台机器共享一个 OneDrive 文件夹，验证 A → B 与 B → A 往返还原、跨路径指纹基线、未修改跳过、误删保护、缺失工作区与回退、路径校验、文件夹浏览、状态、离线 CLI 备份。
- `test/client-sync.test.mjs`：在无浏览器的轻量渲染器中驱动真实同步页，验证切换 OneDrive、浏览并选择文件夹、测试连接、保存配置及非法路径校验。
- `test/host-routes.test.mjs`：宿主会话路由、缓存清理，以及 OneDrive 文件夹浏览/状态/配置路由。

## 限制 / Limits

- 运行中的会话不允许移动、归档、删除或导出，避免破坏正在写入的 Agent 状态。
- 删除会话只移除会话日志与索引记录，无法撤销；被多个会话共享的附件对象会保留。
- 清理会话缓存只删除 `session_projcache/sessions` 目录下没有对应会话的孤立 `.json` 文件；不重建缺失缓存，不删除非 `.json` 条目，也不会改动会话日志、会话目录、工作区、归档状态或 `.dsh` 下的其他文件。会话目录缺失、为空或不是普通目录时拒绝执行。
- 导入只接受本插件导出的包格式（含 `manifest.json`），上限 1 GiB。
- Git 方式的同步使用本机 `git`，需要 Git 2.30+。远端仓库需预先创建，首次推送需有推送权限。
- 同步只在备份/还原时读写仓库；自动备份在 DSH 正常退出时触发，强制结束进程可能来不及执行。OneDrive 方式下，备份写入的是本机 OneDrive 文件夹，能否及时到达其他设备取决于 OneDrive 客户端是否仍在完成上传。
- OneDrive 方式不直接调用 Microsoft Graph、不处理 Microsoft 账户登录或 MFA；它只读写本机已同步的 OneDrive 文件夹。请确保 OneDrive 客户端正在运行、该文件夹已设置为“始终保留在此设备上”或至少已下载完成。索引或某个 zip 尚未下发到本机时，还原会提示缺少索引/压缩包（`index-missing` / `archive-missing`），等 OneDrive 同步完成后重试即可。
- OneDrive 方式下，请避免两台设备同时写入同一个仓库文件夹：在一台机器完成备份后，等 OneDrive 显示已是最新，再在另一台机器备份或还原。若 OneDrive 因并发写入生成了冲突副本（例如 `index-计算机名.json` 或 `xxx-计算机名.zip`），插件只读取标准文件名，不会自动合并冲突副本；需要时请人工处理并重新备份。
- OneDrive 客户端可能因策略跳过某些文件类型或隐藏项；本插件已避免依赖点目录和 `.tmp` 文件参与同步，但无法控制企业租户的 OneDrive 同步策略。若仓库中始终缺少 `dsh-sync/index.json` 或其他设备收不到 zip，请检查 OneDrive 的同步状态与被排除的文件类型。
- 运行中的会话不会进入备份；同一时间同一台机器只允许一个备份或还原任务。
- Git 模式的本地目录是插件专用的 Git 工作树，请不要把其他项目文件放进该目录；OneDrive 仓库文件夹也应当是专用子文件夹，只存放本插件生成的 `workspaces` 与 `dsh-sync` 内容。
- 不同设备上若同一会话的工作区路径不同，首次跨路径还原后再备份时会把该会话的包按本机路径重写一次（内容本身不变），之后恢复增量；这是日志头部 `cwd` 属于本机路径所致。

## 许可 / License

MIT
