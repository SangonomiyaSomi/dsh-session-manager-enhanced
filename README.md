# dsh-session-manager-enhanced

**DSH Web 的会话管理增强版。** 把所有工作区的会话集中到一处，批量移动、归档、删除、导出与导入，救援会话输入框里还没发出去的草稿，并支持手动或自动同步到自己的 Git 仓库或 OneDrive 文件夹；会话标题随日志同步，置顶顺序、手动排序与排序模式也可以一并同步。

**An enhanced session manager for the DSH Web UI.** Manage every session across workspaces in one place: move, archive, delete, export and import in bulk, rescue composer drafts that were never sent, and sync sessions to your own Git repository or a OneDrive folder, manually or automatically. Session titles travel with their logs; pinned order, manual order and the sort mode can be synced too.

---

## 功能截图 / Screenshots

以下截图来自隔离的演示环境，仅用于功能展示。会话、草稿和目录名均为虚构示例，不对应任何真实用户数据。

These screenshots show an isolated demo environment. Every session, draft and folder name is fictional and contains no real user data.

### 会话总览与批量管理 / Session overview and bulk actions

集中查看各工作区的会话；选中两行后，可批量移动、归档、取消归档、导出或删除。

![会话管理增强版：会话总览，两个虚构会话已选中，批量操作按钮可用](assets/screenshots/sessions.png)

### 草稿救援 / Draft rescue

找回浏览器中尚未发送的输入框草稿，包括原会话已不存在的孤立草稿；可重新打开、恢复为新会话、复制或删除。

![会话管理增强版：草稿救援页，显示两条关联会话草稿和一条孤立草稿及恢复按钮](assets/screenshots/draft-rescue.png)

### OneDrive 同步 / OneDrive sync

在同步页选择 OneDrive 内的专用子文件夹作为仓库，无需填写 Git 远端或令牌；A、B 机选择同一个 OneDrive 仓库文件夹即可备份和还原。

![会话管理增强版：OneDrive 同步设置，显示演示仓库路径、同步范围、自动同步选项及就绪状态](assets/screenshots/onedrive-sync.png)

## 状态 / Status

- 当前版本：`0.2.8`
- 宿主声明：`>=0.2.3-alpha.2 <0.4.0-0`（`engines.dsh`）
- 运行环境：DSH Web 界面（`dsh web` 或 Desktop）

 0.2.8 已实现下方列出的全部能力；仓库不承诺尚未实现的行为。

 Version 0.2.8 implements everything listed below.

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

#### 会话标题、置顶与排序（v0.2.5 引入，v0.2.6 增强）

**会话标题**：DSH 把标题作为日志事件 `session/title` 保存在每个会话自己的日志里，手动重命名会在日志末尾追加一条 `user` 来源的事件并固定标题，最新一条生效。插件打包的是完整原始日志，因此**标题和重命名已经随会话同步**，不需要额外开关：在 B 机还原后 DSH 仍会折叠出同一个最新标题；在 B 机重命名会改变日志内容，下次备份按“修改”增量重打该会话包，A 机还原后得到新名称。v0.2.6 起备份会从日志的最新 `session/title` 提取真实标题并写入索引条目的 `title`/`titled` 与清单的 `manifest.title`；旧版本包的标题仍以日志事件为准。这里说的是会话标题；工作区自身的名称与工作区顺序不在此功能的同步范围内。

**无标题会话排除（v0.2.6）**：DSH 的临时“新建会话”行以及任何没有有效标题的日志（没有 `session/title` 事件，或最新标题为空/仅空白，且没有旧式头部标题）都视为无标题无效会话。备份扫描仍读取它们以便识别，但**不会打包或上传**，也不写入索引；结果计数显示“排除无标题会话 N”。偏好快照在写入前同样过滤这些 id，避免无效会话出现在远端置顶或手动顺序里。

- **旧备份清理**：v0.2.5 及更早版本曾把无标题日志当作普通会话备份。v0.2.6 首次备份时，若索引里有对应无效项，会主动删除同步仓库中的 zip、索引条目和本机同步状态中的记录（计数“清理仓库中无标题备份 N”）；这是无效项清理，不受“保留远程副本 / 同时删除远程”策略影响。只删除同步仓库中的副本，**不删除本机 DSH 的会话日志文件**。之后该会话若获得有效标题，会作为新增会话正常备份。
- **还原旧仓库**：还原时遇到索引明确标记 `titled:false` 的条目会跳过；旧索引没有该标记时，读取压缩包内日志判断是否有有效标题，无标题则跳过并计入“排除无标题会话”。被跳过的无效会话不会写入本机，也不会保留在应用的偏好快照中；损坏到无法读取标题判断的旧包不作误判，仍走原有还原错误处理。
- 无标题排除只作用于**同步备份/还原**；管理页的会话列表仍会显示未备份的无标题会话，便于查看或清理。

**置顶顺序、手动排序与排序模式**（默认开启，可在“同步范围与方式”里取消勾选“同步置顶顺序、手动排序与排序模式”）：

- **数据来源**：置顶成员与顺序来自 Host 的 `workspace.json → global.pinnedSessionIds`（最近置顶的在最前）。侧栏的排序模式与手动位置来自本机 DSH 的浏览器视图状态 `dsh.workspace.view.v5`：`orderBy` 为 `updated`（最近更新，DSH 默认，按日志中最近用户提示或中途引导（steering）时间实时计算）或 `manual`；`sessionOrderByAccount` 按工作区保存手动顺序，另含未分组（键为空字符串）与平铺列表（`__flat_session_order__`）。这些视图状态不保存在 `.dsh` 中，也不会被 OneDrive 自动带来。
- **共享快照**：协调器把上述状态规范化为可移植的 `preferences.json`，与索引放在同一元数据目录：Git 模式是 `.dsh-sync/preferences.json`（会随普通备份提交并推送），OneDrive 模式是 `dsh-sync/preferences.json`。内容包含 `orderBy`、`pinnedSessionIds`、`accounts.flat`、`accounts.ungrouped` 以及 `accounts.workspaces`。工作区账户以工作区路径的稳定哈希为键，并记录路径、显示名与该组的完整会话顺序（含隐藏的归档成员位置）。分组方式 `groupBy`、分组展开状态、归档显隐筛选项、工作区自身的重命名/拖拽顺序不在此快照内。
- **备份如何取得视图**：点击“立即备份”时客户端把当前视图随请求交给宿主；插件启用后客户端还会约每 1.5 秒检查 `dsh.workspace.view.v5` 是否变化，有变化才上报到本机宿主镜像 `.dsh/session-manager-enhanced/preferences-mirror.json`；DSH 退出时的后台备份读取这个最后镜像，并用 Host 注册表中最新的 `pinnedSessionIds` 覆盖置顶部分（置顶操作不一定改写 localStorage）。首次没有取得视图时会提示“排序与置顶暂未备份”，不影响会话备份。
- **增量**：快照哈希只覆盖排序模式、置顶顺序与各账户手动顺序，忽略时间戳、工作区显示名和绝对路径。语义未变时不重写 `preferences.json`；仅排序/置顶变化也会产生一次 Git 提交并推送，或在 OneDrive 中只更新这个小文件。
- **还原置顶（v0.2.6 修复，v0.2.7 自动补修旧设备）**：当引擎判定应采用远端快照时，宿主立即按 `pinnedSessionIds` 重排本机注册表的置顶：先取消当前置顶，再按远端列表从后往前调用 `pinSession`（DSH 的 `pinSession` 会插到最前）。新还原的会话可能尚未进入注册表的即时索引，v0.2.6 起对每个被拒绝的置顶请求带退避重试（约 1.5 秒窗口），并在结束时**读取注册表实际的 `pinnedSessionIds` 校验**；顺序或成员不符会再完整校正一次。未知或已归档等最终无法应用的 id 不再被静默吞掉：结果里的 `pinnedApplication` 给出 `applied`、`pinned`、`pinnedSessionIds`、`partial`、`failures`（id、动作与错误信息），同时写入 `sync.log` 的 `restore pinned` 记录。客户端若发现置顶未应用或仅部分应用，会以警告样式在结果和提示中显示具体原因，而不是显示“已还原置顶 N 条”。本机已有置顶与远端完全一致时不写入。
- **排序已同步也重新核对置顶（v0.2.7）**：若引擎判定渲染器布局为 `unchanged`（本机布局未改且远端快照就是上次应用的那份），仍会把远端快照交给宿主**只重新核对并修复本机置顶**，不会重新写 `dsh.workspace.view.v5`、不会再次排队刷新，也不会提示排序变化。这样从 v0.2.5 升级的旧设备即使之前“手动排序已还原但置顶没生效”，更新到 v0.2.7 后再点一次“立即还原”即可把置顶补回，无需清状态或重新备份。若置顶补偿失败，`unchanged` 的结果同样会显示警告与失败原因。
- **手动还原以仓库快照为准（v0.2.8）**：同步页的“立即还原”是显式还原操作，客户端会发送 `forcePreferences:true`。当引擎原本会因本机布局已改或双方都改而返回 `local-changed` / `conflict` 时，手动还原改为 `action:"apply"`，并附带 `forced:true` 与 `overrode:"local-changed"|"conflict"`：排序模式、手动顺序与置顶都采用仓库快照，**本机尚未备份的布局修改会被覆盖**；随后客户端写入本机视图、宿主应用置顶，并在结果中说明“仓库快照已覆盖本机未备份的布局修改”。确认还原前的提示会明确说明这一点；如果想保留本机布局，请先取消并备份本机。会话内容仍遵循原有冲突保护，不会因为强制偏好而覆盖本机修改过的会话。直接调用宿主接口或启动自动还原时不带 `forcePreferences`，仍保留下面的本机修改保护。
- **还原排序**：客户端把远端快照合并进本机 `dsh.workspace.view.v5`：`orderBy` 设为远端模式；若为 `updated` 则清空手动顺序（与 DSH 切换回“最近更新”的行为一致）；若为 `manual`，先把远端工作区映射到本机的工作区 UUID：路径完全相同的直接对应；备份中的工作区路径在本机不存在时（例如会话被还原到回退工作区）按会话成员归属匹配；多个远端工作区都落到同一个本机回退工作区时，按远端平铺顺序合并这些成员。未分组与平铺列表直接采用远端顺序。只替换排序模式与手动顺序，保留本机其他视图字段、分组设置及仅本机存在的账户。
- **为何需要刷新界面**：DSH 的侧栏在其进程内已加载旧的视图 store，直接改 `localStorage` 不会热更新内存里的顺序。手动还原后页面会显示“排序与置顶已写入本机，刷新界面后生效”及 **刷新界面** 按钮；也可刷新/重开 DSH 窗口。置顶变更由 Host 实时推送到界面，通常无需刷新即可看到。启动自动还原的排序快照会写入 `.dsh/session-manager-enhanced/preferences-pending.json`，客户端每约 5 秒检查待应用快照，写入并确认后弹出同样的刷新提示。
- **冲突检测与自动还原保护**：每台机器的同步状态记录 `preferences.localHash`（上次同步时本机布局的哈希）和 `preferences.remoteHash`（上次同步时远端快照哈希）。本机布局未改、远端变了：采用远端。本机改过、远端未变：自动还原或未强制的接口调用保留本机并报告“本机有尚未备份的修改”（`local-changed`）；此后备份本机即可发布。两边都改过：同样保留本机并报告冲突（`conflict`），下一次备份本机即用本机布局覆盖远端。同步页手动还原会按上一条强制采用仓库快照。远端快照哈希与已应用的一致则跳过布局写入（仍核对置顶）。首次没有基线时采用远端快照。共用的 `preferences.json` 若损坏或 schema 不受支持，只在结果里报告已忽略，不会让会话还原失败。
- **关闭选项**：取消勾选后，备份不再读写 `preferences.json`（也不会删除仓库里已有的快照），还原报告 `disabled` 并且不改本机排序与置顶；保存配置时清除待应用的偏好快照。旧版本配置没有该字段时按开启处理。

#### 两种方式共用的选项

- **立即备份**：扫描本地新增、修改、归档状态变化和已删除的会话，只为变化的会话重写压缩包；没有变化的文件不动。
- **立即还原**：读取仓库索引，导入本地缺失的会话，更新本地未修改的会话及归档属性；本地内容被改过时保留本地并报告冲突，不会静默覆盖。还原前会再次确认。
- **自动同步**：勾选后，DSH 关闭时由后台 CLI 执行一次备份；DSH 启动后自动执行一次还原。两种同步方式都支持；OneDrive 模式要求 OneDrive 客户端在后台正常运行并已完成文件夹同步。
- **同步范围**：全部工作区，或只同步选定的工作区。范围外的会话不会被修改或删除。
- **删除同步方式**：`保留远程副本`（本地删除后远端保留，还原时可选择是否恢复）或 `同时删除远程`。
- **无标题会话**：无论同步范围与选项如何，无有效标题的会话都不进入备份；具体规则见上方“无标题会话排除”。
- **附加选项**：是否包含附件、缺失工作区的回退目录、还原时是否恢复本地已删除的会话、是否同步置顶顺序/手动排序/排序模式。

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
| `POST /api/session-manager-enhanced/sync/backup` | 立即备份到当前配置的 Git 仓库或 OneDrive 文件夹；可带 `view` 上报当前界面视图并同时写入偏好快照 |
| `POST /api/session-manager-enhanced/sync/restore` | 从当前配置的 Git 仓库或 OneDrive 文件夹立即还原；可带 `view` 刷新本机镜像，返回 `preferences.action` 及待应用的 `snapshot`，并应用远端置顶、写入待应用偏好。默认保护本机未备份布局；显式带 `forcePreferences:true`（同步页手动还原会带）时，即使原判定为 `local-changed`/`conflict` 也采用仓库布局并返回 `forced:true`、`overrode` |
| `POST /api/session-manager-enhanced/sync/onedrive/folders` | 只读列出检测到的 OneDrive 根目录，或其中的子文件夹（供同步页选择器使用，不能越出 OneDrive） |
| `POST /api/session-manager-enhanced/sync/preferences/mirror` | 客户端上报 `dsh.workspace.view.v5` 视图，宿主结合注册表规范化为本机偏好镜像；仅带 `confirm:true` 表示刚应用了还原快照并确认本机基线 |
| `POST /api/session-manager-enhanced/sync/preferences/pending` | 读取待客户端应用的远端排序与置顶快照（自动还原或手动还原留下） |
| `POST /api/session-manager-enhanced/sync/preferences/ack` | 客户端应用后确认已消费待应用快照 |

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
lib/preferences.js     视图偏好模型：从 dsh.workspace.view.v5 规范化排序/置顶快照、过滤无效会话 id、稳定哈希、防冲突基线
lib/sync-cli.js        离线 CLI：DSH 退出后执行备份（两种同步方式通用）
lib/client.js          客户端：侧栏入口、管理页、同步页、OneDrive 文件夹选择器、偏好镜像与还原应用、弹窗与右键菜单
locale/{zh,en}.json    插件管理器显示的标题与描述
icon.svg               插件图标
assets/icon-180.png    目录卡片图标（位图）
test/                  日志/归档、同步引擎（含 OneDrive 双机往返）、宿主路由与客户端交互测试
docs/awesome-entry.yml 插件目录条目
```

## 开发 / Development

```sh
npm run check   # 检查 host/client/sync/preferences/sync-cli/log-format 语法
npm test        # node --test test/
```

测试覆盖：

- `test/sync.test.mjs`：Git 方式备份/还原、推送重试、删除策略、连接测试，以及 `preferences.json` 的提交、推送、仅偏好变化的提交与还原基线。
- `test/onedrive.test.mjs`：模拟两台机器共享一个 OneDrive 文件夹，验证 A → B 与 B → A 往返还原、跨路径指纹基线、未修改跳过、误删保护、缺失工作区与回退、路径校验、文件夹浏览、状态、离线 CLI 备份；验证自动标题、用户手动重命名、重命名触发增量备份及反向还原标题；验证无标题会话不打包、旧备份中的无效项被还原忽略并被后续备份清理、偏好快照过滤无效 id。
- `test/preferences.test.mjs`：快照规范化/哈希稳定性、OneDrive 下置顶与手动排序及排序模式的双向同步、仅偏好变化不重写、本地修改保护、双方修改冲突保留本机、手动强制还原在冲突后采用仓库布局和置顶、切回最近更新清空手动顺序、禁用开关、损坏快照容错、离线 CLI 使用镜像偏好。
- `test/client-sync.test.mjs`：在无浏览器的轻量渲染器中驱动真实同步页，验证切换 OneDrive、浏览并选择文件夹、测试连接、保存配置、非法路径校验，以及还原时把远端偏好映射到本机工作区 UUID、保留本地无关视图字段、带上 `forcePreferences:true` 并提示覆盖本机未备份布局、回写镜像确认基线、刷新提示、启动待应用快照与置顶失败警告。
- `test/host-routes.test.mjs`：宿主会话路由、缓存清理、OneDrive 文件夹浏览/状态/配置路由，以及偏好镜像上报、备份/还原桥接、实时置顶重排、待应用确认流程；模拟新还原会话首次置顶被拒后重试成功、`unchanged` 布局下仍补回丢失的置顶，以及本机布局冲突时手动路由强制采用远端、持续拒绝时校验失败、记录日志并返回给客户端警告。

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
- 偏好同步只覆盖排序模式、置顶顺序、各工作区/未分组/平铺列表的手动顺序。不包含分组方式（`groupBy`）、分组展开状态、归档显隐筛选、工作区自身名称与工作区拖拽顺序、最近访问会话等；这些仍保留各设备本地设置。会话标题与归档状态则继续随会话日志/包同步。
- 手动排序保存在 DSH 渲染器的 `localStorage`（键 `dsh.workspace.view.v5`，Electron Desktop 的 LevelDB 位于用户数据目录的 `Local Storage/leveldb`），不是 DSH 的正式插件 API。插件按当前 DSH 0.3.x 的存储格式读写；DSH 未来若更换 key 或字段结构，需要在插件中适配。还原写入后必须刷新界面（或重开 DSH）才能让 DSH 侧栏重新加载新顺序；插件不会自动刷新正在使用的界面以免打断任务。置顶由 Host 注册表实时生效。
- 自动备份（DSH 退出时的 CLI）使用最后一次成功上报的浏览器视图镜像；若在两次轮询间隔内改了顺序就立刻退出，极新的布局可能要到下一次备份才写入。手动“立即备份”总是随请求附带当时的实时视图，不受影响。
- 布局差异不会自动合并两个不同的手动顺序：自动还原/未强制调用按“本机优先”，保留本机并报告 `local-changed` 或 `conflict`，下一次备份会用本机布局覆盖仓库快照；同步页的显式手动还原（`forcePreferences:true`）则以仓库快照为准，会覆盖本机尚未备份的布局修改，并给出明确提示。排序模式切回“最近更新”时，各设备 DSH 自身会丢弃手动位置，远端快照也会清空 `sessionOrderByAccount`。
- 无标题过滤以备份当时日志中的最新有效标题为准：尚未生成标题的日志会被排除，之后标题出现时下一次备份会自动把它作为新会话纳入。v0.2.6 只在同步仓库与本机同步状态中清理旧版本误备份的无标题副本，绝不删除 DSH 本机日志；需要清理本机无效日志时请使用 DSH 或会话管理页的删除功能。
- 还原置顶最终以 Host 注册表接受的情况为准：若目标会话在本机已被归档、已不存在，或 DSH 注册表持续拒绝写入，这些 id 不会被强制置顶，结果会明确列出未应用的 id 与错误并记录到 `sync.log`。修复后如果仍出现置顶未生效，请查看结果中的 `failures` 或该日志定位具体 id。

## 许可 / License

MIT
