# Development & version history

[简体中文（主文档）](#chinese) | [English](#english)

本项目是 DeepSeek Harness（DSH）的纯源码插件。功能介绍、构建命令与安装方式在 [README.md](README.md)；本文件记录架构、本地开发与验证流程、国际化维护、兼容边界以及版本变更历史。

<a id="chinese"></a>

## 中文

<a id="zh-architecture"></a>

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

- **v0.4.8（2026-12-29 发布）**：运行时 i18n 跟随 DSH 实时切换并修复非支持语言回退；错误边界本地化；新增日/西/法/德/俄/葡插件元数据；README 重写为中英双语且仅保留功能/构建/安装；新增双语 Development.md，迁入版本记录与开发流程；`npm test` 改为自动发现。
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

### v0.4.6～v0.4.8 详细记录

本节保留从精简发布说明迁出的根因、实现机制、真实数据证据、兼容边界与验证记录。

#### v0.4.8 — 国际化与双语文档

- **运行时语言解析与实时切换**：旧实现可能参考浏览器语言，使非中文 DSH 界面误回退到中文；现在以 DSH `locale` 的 active locale 为准：`zh*` 使用简体中文，`en*` 及其他 DSH 界面语言统一回退英文，只有没有宿主 locale 时才参考 `navigator.language`。通过 `locale.subscribe` 更新 store 的 `localeRevision` 并立即重渲染，旧版没有订阅接口时仍可使用。加载失败/重试等错误边界也改用同一 `L(zh, en)` 助手，不再出现硬编码中文回退。
- **插件元数据覆盖 8 种 DSH 语言**：在 `locale/` 原有 `zh`、`en` 基础上新增 `ja`、`es`、`fr`、`de`、`ru`、`pt` 的 `meta.title/description`。这些只覆盖插件管理器的标题与简介；运行时面板仍完整支持简体中文与英文，其他界面语言回退英文。
- **文档结构**：README 只保留功能、截图、环境要求、构建检查与安装；架构、开发测试、i18n 维护、发布流程、兼容边界和版本记录迁入本文件。重构前 README 归档为 `docs/legacy-readme-v0.4.7.md`。`npm test` 改为内置测试运行器自动发现 `test/*.test.mjs`；发布包显式包含 `Development.md` 与全部 locale 资源。
- **验证**：系统 Node.js 26 与隔离运行时 Node.js 24 均运行 16 个测试文件、141 项通过、0 失败；`npm run check` 退出 0。新增 i18n 元数据校验，并覆盖 `en-US`、`ja-JP`、`pt-BR`、`zh-Hans-CN` 切换、稳定回退英文和订阅后重渲染。候选安装到 `VENV\0.4.0`（DSH 0.4.0-rc.1）与 `VENV\0.3.0`（DSH 0.3.0-rc.5）核对版本、文件哈希与加载配置；用户实机验收通过。功能与数据格式保持 v0.4.7。

#### v0.4.7 — 共享目录跨设备还原

- **工作区归属错配的根因**：DSH 0.4 工作区由 ID 标识，默认环境可含多个目录，多个工作区也可共享主目录。旧同步索引以主目录路径哈希作为 `workspaceKey`，还原靠路径反查并取第一个匹配项，因此共享同一主目录的 `Vibe Coding` 与 `DeepSeek Harness` 会被错配；旧版还把两者模型和清单写在同一路径键下，导致互相覆盖。
- **真实备份证据**：本机 OneDrive `Session Backup/dsh-sync/index.json` 为 formatVersion 2，共 126 条；其中 `Vibe Coding` 104 条（6 根、98 子智能体上下文）、`DeepSeek Harness` 12 条（9 根、3 子智能体上下文）共用 `workspaceKey=fd4f67580cd6d6fe`，所有旧记录都无 `workspaceId`。但逐条读取归档内 `session/manifest.json` 可确认来源身份正确（Vibe Coding `42a27536-ba2f-4473-a5f1-9ce1fe91e812`，DeepSeek Harness `525d74cc-130e-4f01-9565-b87850ccd0a0`）。核对仅只读，未改真实备份或日志。
- **备份写入与旧数据修补**：扫描时写入所属 `workspaceId`；备份按“工作区身份 + 目录键”保存模型和清单，共享目录的后续清单使用稳定的 `<key>-<哈希前10位>` 目录；同一工作区的历史路径清单分别保留，不因 ID 相同而折叠。旧索引中未变化但缺 `workspaceId` 的条目只补写元数据、不重压会话归档；清单被旧版写坏或夹带其他环境时，会比较并重写正确清单，同时清理本插件产生的陈旧清单。
- **还原解析身份与缺失工作区**：优先读会话归档 `manifest.workspace` 的 ID/标题，其次读索引；先限定拥有目标目录的候选，再按 ID、再按唯一标题匹配（精确优先、其次大小写不敏感）。同一目录存在多个同名候选或完全无身份信息时返回 `target-ambiguous`，不猜测。DSH 0.4.0-rc.1 的 `WorkspaceRegistry.create/createCanonical` 在目标目录已被其他工作区占用时会直接返回已有工作区并忽略新标题；旧实现因此把会话导入已有 `DeepSeek Harness`。现改为先在独占临时目录 `registry.create(staging, title)`，再用 `environments.setResources` 把该新工作区的默认环境设为归档目标目录；任一步失败都会尝试回滚新工作区并清理临时目录，原所有者的 ID、标题、目录和账目不变。准备阶段与逐条导入共用该逻辑。
- **只恢复自身目录**：真实旧 Vibe Coding 清单曾错带 DeepSeek Harness 的 ID、4 个目录和整张环境表；`setResources` 实际是替换列表，问题来自准备完成后又按污染的环境表重新覆盖目录。现在备份只保留本工作区自身默认环境；读取旧备份时抽样归档 `manifest.workspace` 清洗清单；宿主 `prepareRestoreWorkspaces/finalizeRestoreWorkspaces` 只恢复属于该工作区的 `directories`，不用其他环境反查。缺失工作区只恢复其主目录，额外非主目录需用户手动添加，插件不会复制、移动或删除真实目录。还原不会重写会话历史事件。
- **兼容与验证**：DSH 0.3 单目录模型按 ID/标题匹配，目录未占用可创建；若目录已被其他旧版工作区占用则明确失败，不重命名或并入。子智能体保留原始 ID、父归属且不进入工作区账目；既有错归会话不会自动改写。系统与隔离 Node 24 均运行 15 个测试文件、140 项通过；`npm run check` 退出 0；发布包 46 个文件，安装到 `VENV\0.4.0`（0.4.0-rc.1）与 `VENV\0.3.0`（0.3.0-rc.5）核对通过。用户在仅有默认工作区、无会话的 B 机从旧备份实机还原通过，归属正确且不再夹带多余目录。该问题此前也反馈到上游 Discussions（#16859）。

#### v0.4.6 — 占用释放、共享任务与级联移动

- **未运行却无法删除的占用**：DSH 的 `running` 仅反映 Agent 是否在执行轮次，一轮结束或停止后会话仍可能挂在 live store，持有实时 Agent、已发布 Session 或写入句柄，删除时报 `already owned by an active write handle`。插件在列表响应增加 `live`，区分“运行中 / 占用中（未运行但仍 live）/ 空闲”；普通会话提供行内及右键入口，必须二次确认。运行中走既有 `agent.cancel({kind:'user'})`、等待 `whenIdle()`；空闲占用优先 `dispose()`，否则只 detach 对应 `agents`/`sessions` 条目，随后用短生命周期 `reserveDeletion()` 探测并释放，确认写所有权。仍在运行超时返回 `stop-timeout`；无可释放条目且仍被锁返回 `stop-busy`（可能由其他窗口或进程持有）。释放不删除、截断或重写日志；子智能体与侧聊不提供独立入口。DSH 0.3 仅保留兼容路径，未实机验证释放。
- **合并后 Agent Teams 共享任务为空**：`agentTeam` 投影只接受 `team/task.teamId` 等于当前根会话 ID 的记录。旧合并保留事件却未把任务板重归属到新 ID。现在只选合并顺序中最后一个仍保留自有任务板的源会话，将其 `teamId` 及指向旧根会话的 `ownerId` 改写为新会话 ID，子智能体 owner、任务修订/状态/依赖/描述原样保留；其他来源或团队的任务保留原 `teamId` 作为历史，避免多个 `task-1` 修订冲突；报告新增 `teamBoardDonor`。真实会话 `16b42bda-…` 合并日志有 26 条 `team/task`，其中 3 条属于最后源 `70cc6914-…` 但 `teamId` 仍是旧 ID；内存重合并验证这 3 条正确改归新 ID、其余 23 条不变（仅只读，不写真实日志）。既有合并结果不自动修复，需要重新合并或有据的定向修复。
- **DSH 0.4 多目录与共享目录移动**：旧接口只传路径并过滤与会话 `cwd` 相同的工作区；目录被修改、共享或要换同一工作区内的目录时会失败、误投或被旧实体 `path` 遮蔽最新环境目录。现在列表优先读当前默认环境的完整目录列表；移动目标为 `{ids,targetPath,targetWorkspaceId?}`，按工作区 ID 精确选择并校验目录属于该工作区；对话框先选工作区再选目录。同一工作区换目录会更新 `header.cwd` 并迁桶，账目仍只一份；共享目录跨工作区只变更归属，不重复搬日志；只有同工作区同目录才报 `already-in-workspace`；仅传共享路径有歧义返回 `target-ambiguous`，非法工作区/目录返回 `target-invalid`。本轮只读核对真实工作区 v3 与 214 条日志：`DeepSeek Harness` 默认环境 4 个目录，`Vibe Coding` 共享 `D:\Github Library`，旧路径反查确有歧义；日志中没有 `workspace-root/change`，移动不会补写历史事件。DSH 0.3 单目录兼容，按能力探测而非硬编码版本号。
- **移动根会话遗留子智能体与侧聊**：`subagent`/`side` 上下文不写工作区成员账目，但按日志头 `cwd` 各自存桶，由 `origin`/`parentSession` 归属父会话。旧移动只搬根日志、改根 `cwd`，子上下文虽仍可按 ID 打开却继续占用旧桶甚至成孤儿。现在移动前沿持久化列表的 `parentSession` 收集所有层级 `origin==='subagent'|'side'` 后代，普通 fork 不迁移；根与依赖上下文全部预检：运行中 `session-running`、列表不可读 `context-move-failed`、缺日志 `artifact-missing`、冲突 `collision` 时整棵树原地不动。迁移对每条走同一日志目录搬桶路径，仅改头 `cwd`、索引与投影缓存，正文/事件不动，也不写工作区账目。直接移动依赖上下文返回 `subagent-context`。根已就位但仍有遗留时再次移动会补齐上下文，返回 `moved:false`、`contextsMoved>0` 与明细；全部就绪才报已在工作区。
- **真实遗留数据证据与保护**：只读解码 214 条日志确认旧 Vibe Coding 桶中 176 个会话全为 `subagent`，其中 `c61e78c3-…` 名下 88 个、`69f87c7c-…` 名下 88 个（后者另有 3 个已在共享桶且 `cwd` 正确）；`70cc6914-…` 另有 3 个在共享桶但 `cwd` 仍旧。插件不会启动时自动搬动既有日志；用户按升级提示对已就位根会话再次移动到当前工作区/目录即可补齐。仅只读核对，未写真实 `.dsh` 数据。
- **验证**：系统 Node 与隔离 Node 24 运行 15 个文件、135 项通过；新增 DSH 0.4 多目录/共享目录/歧义/非法目录、DSH 0.3 工作区 ID、根与多级上下文级联、已就位根补齐、运行中/列表不可读/缺日志保护及客户端请求断言。隔离槽 `VENV\0.4.0`（0.4.0-rc.1）与 `VENV\0.3.0`（0.3.0-rc.5）安装 0.4.6 核对通过；用户实机确认释放、合并共享任务、多目录移动和上下文级联正常。

更早版本的完整细节保存在 `docs/legacy-readme-v0.4.7.md`、历史发布说明与 Git 历史中。

## 许可

[MIT](LICENSE)

---

<a id="english"></a>

## English

**English** | [简体中文](#chinese)

This project is a source-only plugin for DeepSeek Harness (DSH). Features, build commands and installation are in [README.md](README.md). This document records architecture, local development and verification, i18n maintenance, compatibility boundaries and version history.

### Architecture and repository layout

- `index.js`: DSH Host entry exporting `apply/inject/name/VERSION`; runs startup repairs while the bundle is imported.
- `lib/host.js`: Cordis Host plugin and `/api/session-manager-enhanced/*` routes. Reads session indexes, workspace registries and environment directories; serves move, archive, delete, merge, export/import, draft metadata and sync bridges.
- `lib/client.js`: React web client registered through `window.__ModuleLoader__.load` with no build step. Contains the sidebar entry, manager page, dialogs, context menus and sync tab.
- `lib/merge.js`, `lib/archive.js`, `lib/log-format.js`, `lib/compat.js`: merge/archive/log conversions and DSH 0.3/0.4 storage compatibility.
- `lib/sync.js`, `lib/sync-cli.js`, `lib/preferences.js`: Git/OneDrive backup and restore, index, workspace manifests, view preferences and CLI.
- `lib/session-stop.js`: stopping running sessions, releasing idle holds and probing write ownership.
- `lib/startup-repair.js`, `lib/session-storage-repair.js`: duplicate workspace-accounting repair and conservative DSH 0.4 misbucketed-log repair with backups.
- `locale/*.json`: localized plugin-manager titles and descriptions; `assets/` holds icons and screenshots.
- `test/*.test.mjs`: Node built-in test runner suites with no external framework.
   - `docs/`: historical release notes and compatibility references. `docs/legacy-readme-v0.4.7.md` archives the pre-restructure README read-only.

### Local development and testing

No dependency install or build step is required; source is the artifact.

```powershell
npm run check   # node --check over runtime JavaScript
npm test        # node --test discovery of test/*.test.mjs
npm pack        # candidate tgz controlled by package.json files
```

- Verification baseline: system Node.js 26 and isolated runtime Node.js 24.
- `test/client.test.mjs` runs the real client bundle against lightweight React/DOM stubs, covering view models, move requests, stop/release confirmations and live locale switching.
- `test/client-sync.test.mjs` drives the real sync page. `test/sync.test.mjs` and `test/onedrive.test.mjs` cover backup/restore, workspace identity across versions and sync policies.
- `test/host-routes.test.mjs`, `test/host-merge.test.mjs`, `test/merge-preserve.test.mjs`, `test/session-stop.test.mjs`, `test/startup-repair.test.mjs`, `test/session-storage-repair.test.mjs` and `test/i18n.test.mjs` cover host routes, log operations and resource integrity.

### Internationalization (i18n) maintenance

- Runtime UI copy lives in `lib/client.js` through `normalizeUiLocale`, `syncLocale` and `L(zh, en)` and is fully maintained for **Simplified Chinese** and **English**.
- The panel reads DSH's active locale via `locale.getLocale().active` and subscribes with `locale.subscribe`. Switching languages updates a store `localeRevision` and re-renders immediately without reloading. Older DSH versions without subscribe still work.
- `zh*` selects Chinese; `en*` and every other DSH UI language fall back consistently to English. Only when no active DSH locale exists (standalone tests or older hosts) does it consult `navigator.language`. This prevents DSH settings such as `ja` or `de` from being overridden by a Chinese browser.
- The plugin error boundary uses the same `L` helper, removing a hard-coded Chinese fallback.
- Plugin metadata is supplied for all eight built-in DSH locale identifiers: `zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`. `test/i18n.test.mjs` validates every `meta.title/description`, forbids zero-width spaces and BOMs, requires distinct titles and checks locale export/package inclusion.
- Adding metadata: create `locale/<id>.json` with `meta.title/description` and add it to the test list. Adding a **runtime** language requires extending `normalizeUiLocale` and the `L(zh,en)` branches/dictionary; full runtime support beyond zh/en is not claimed yet.

### Release and verification workflow

1. Change files inside the plugin workspace, bump the candidate version in `package.json`, and keep `repository.url`, `dsh.bundle.patch`, `exports` and `files` complete.
2. Update `docs/release-notes-vX.Y.Z.md` (Simplified Chinese, first section `## 更新内容`, final section `## 安装`) and version history here.
3. Run `npm run check` and `npm test`; rerun the full suite under the isolated Node 24 runtime in `D:\DeepSeek Harness\VENV\0.4.0` (DSH `0.4.0-rc.1`) and `D:\DeepSeek Harness\VENV\0.3.0` (DSH `0.3.0-rc.5`).
4. Run `npm pack` outside the repository; inspect file list, hash, version and notes. Install through the isolated CLI into both version slots and verify `plugin list`, installed file hashes, profile dependency and `--dump-config`.
5. Produce one candidate archive under workspace `dist/` (tgz, Chinese verification notes, SHA256SUMS) and hand it to the user for real-machine verification. **Do not commit, push or publish before explicit user confirmation.**
6. Once verified and authorized: finalize notes and publish **GitHub Release (main, tag, asset) → npm (verify latest and repository.url) → awesome-dsh-plugin market PR (local check, edit only the entry YAML, confirm all CI checks pass)**.

The local user skill `dsh-plugin-release` and `AGENTS.md` define the detailed rules. Historical notes: `docs/release-notes-v0.4.5.md`, `docs/release-notes-v0.4.6.md`, `docs/release-notes-v0.4.7.md`, `docs/release-notes-v0.4.8.md`.

### Compatibility and known boundaries

- DSH 0.3.x/0.4.x JSONL backends (including zstd) are supported. Optional SQLite or other backends are rejected explicitly for writes.
- Data movement follows workspace ID plus member directory. Sessions misassigned by older versions, extra directories, or stranded subagent contexts are not automatically moved/deleted at startup; move them by workspace ID or restore again from a verified backup. Directory restore in v0.4.7 restores only the missing workspace's own main directory and does not rebuild extra non-main directories automatically.
- Merge and manual import dialogs still select their destination workspace by path; sync backup/restore uses workspace identity. Use the Move dialog to choose a workspace ID when owners share a directory.
- Stopping running sessions and releasing idle holds are destructive actions that require user confirmation. Handles held by another process are never released automatically.
- Full runtime UI languages are zh/en; metadata covers other DSH locales and the panel falls back to English for them.

### Version history

- **v0.4.8 (released 2026-12-29)**: runtime i18n follows live DSH locale changes and deterministic fallback for unsupported locales; localized error boundary; adds Japanese, Spanish, French, German, Russian and Portuguese metadata; bilingual Chinese-first README limited to features/build/install; new bilingual Development.md with history and development workflow; `npm test` auto-discovery.
- **v0.4.7 (released 2026-12-29)**: sync backups record `workspaceId`, title and independent workspace manifests; restore resolves archived identity so shared main directories are not misattributed; on DSH 0.4, a missing workspace is created in a private temporary directory and then assigned the shared main directory instead of reusing/renaming an existing workspace; polluted legacy environment tables are sanitized and only the workspace's own directories are restored; the next backup repairs polluted/stale manifests without repacking unchanged logs. Verified on machine B with only the default workspace and no sessions.
- **v0.4.6 (released 2026-12-29)**: non-running live sessions show Held and can release their write handles after confirmation; merges reassign the last owned Agent Teams task board to the new session ID so Shared tasks stay visible; DSH 0.4 multi-directory/shared-directory moves select workspace ID plus member directory and allow moving to another directory in the same workspace; moving a root cascades through all subagent and side contexts, and moving an already-placed root again finishes stranded contexts. DSH 0.3 remains supported.
- **v0.4.5**: manual stop for running regular sessions (second confirmation, cancel, await idle, release); conservative startup detection and repair of DSH 0.4 misbucketed logs with per-file backups and unchanged event bodies. See `docs/release-notes-v0.4.5.md`.
- **v0.4.4**: subagent sessions included in current-view Select all and selection model; deleting a regular parent always clears its full subagent/side tree, verifies and compensates registry leftovers; orphaned subagents can be deleted; merge/move/archive act on regular sessions only.
- **v0.4.3**: merges preserve change-request tools/bindings, subagent catalogs, timeline plugin records, goals/todos/approvals and other persistent panel metadata and tool results, not only chat text.
- **v0.4.2**: untitled subagent contexts are no longer excluded from sync backups; identity, parent attribution and content are kept. Subagents are collapsed by default with a reveal switch. DSH 0.4.0-alpha.2 adaptation.
- **v0.4.1**: official DSH 0.3.x and 0.4.x support. Export/sync write the common new archive format; import/restore/merge convert for the destination DSH. Bidirectional migration between 0.3 and 0.4 includes workspace v3 environments and `environment/change` remapping.
- **v0.4.0**: first support for DSH 0.4 sync backup/restore plus subagent identity, workspace models and compatibility layers; later superseded prerelease limits by v0.4.1.
- **v0.3.x**: from v0.3.3 startup automatically repairs duplicate workspace accounting. Earlier releases progressively added OneDrive/Git sync, merge, draft rescue, title/pin/order sync, archiving, view preferences and subagent context handling.
- **v0.2.x**: introduced pinned sidebar entry, bulk management, context menus, sync and preference protection.

### Detailed notes for v0.4.6–v0.4.8

This appendix preserves the root causes, implementation mechanics, real-data evidence, compatibility boundaries and verification records moved out of the shortened release notes.

#### v0.4.8 — Internationalization and bilingual documentation

- **Runtime locale resolution and live switching**: the old implementation could consult the browser language and force a non-Chinese DSH interface back to Chinese. The active DSH `locale` now takes precedence: `zh*` selects Simplified Chinese; `en*` and every other DSH UI language fall back to English. Only hosts without an active locale consult `navigator.language`. `locale.subscribe` updates `localeRevision` in the store and re-renders immediately, while older hosts without subscribe still work. Error-boundary copy for load failures and retries uses the same `L(zh, en)` helper, removing hard-coded Chinese fallbacks.
- **Plugin metadata for all eight DSH locales**: `locale/` now supplies `meta.title/description` for `ja`, `es`, `fr`, `de`, `ru` and `pt` in addition to `zh` and `en`. These cover plugin-manager titles and summaries only; the runtime panel remains fully translated for Simplified Chinese and English, with other interface languages falling back to English.
- **Documentation structure**: README keeps only features, screenshots, requirements, checks/build and installation. Architecture, local development/testing, i18n maintenance, release flow, compatibility boundaries and version history moved here. The pre-restructure README is archived at `docs/legacy-readme-v0.4.7.md`. `npm test` now uses built-in test discovery for `test/*.test.mjs`; the package explicitly includes `Development.md` and every locale resource.
- **Verification**: system Node.js 26 and isolated Node.js 24 both ran 16 test files with 141 passing and 0 failing; `npm run check` exited 0. New i18n checks cover every metadata resource and simulated locales `en-US`, `ja-JP`, `pt-BR`, `zh-Hans-CN`, fallback to English and re-render after subscription events. The candidate was installed into `VENV\0.4.0` (DSH 0.4.0-rc.1) and `VENV\0.3.0` (DSH 0.3.0-rc.5) to verify version, hashes and loaded configuration, then accepted by the user in the real app. Functionality and data formats remain those of v0.4.7.

#### v0.4.7 — Cross-device restore in shared directories

- **Why workspace attribution went wrong**: DSH 0.4 identifies workspaces by ID; the default environment may contain several directories and several workspaces may share a main directory. The old sync index used a hash of the main directory as `workspaceKey`; restore looked up a path and picked the first owner. `Vibe Coding` and `DeepSeek Harness`, sharing `D:\Github Library`, could therefore be confused. Their models and manifests were also stored under the same path key and overwrote one another.
- **Real backup evidence**: the local OneDrive `Session Backup/dsh-sync/index.json` had formatVersion 2 and 126 records. `Vibe Coding` had 104 (6 roots, 98 subagent contexts) and `DeepSeek Harness` had 12 (9 roots, 3 subagent contexts), sharing `workspaceKey=fd4f67580cd6d6fe`; none of the old entries had `workspaceId`. Reading each archive's `session/manifest.json` showed the correct source identities (`Vibe Coding` `42a27536-ba2f-4473-a5f1-9ce1fe91e812`, `DeepSeek Harness` `525d74cc-130e-4f01-9565-b87850ccd0a0`). This inspection was read-only; no real backup or log was modified.
- **Backup writes and old-data repair**: scanning records the owning `workspaceId`; manifests and models are grouped by workspace identity plus directory key. Later manifests for a shared directory use a stable `<key>-<10-char-hash>` directory, and historical path manifests of the same workspace remain separate rather than collapsing by ID. Unchanged old index entries lacking `workspaceId` only receive metadata updates; logs are not repacked. Polluted or cross-workspace manifests are compared and rewritten correctly, and stale plugin-owned manifest directories are removed.
- **Resolving recorded identity and creating a missing workspace**: restore reads `manifest.workspace` (ID and title) from the session archive first, then index metadata. Among candidate owners of the target directory it matches ID first and then a unique title (exact before case-insensitive). Multiple same-title candidates or old packages with no discriminating identity return `target-ambiguous` instead of guessing. In DSH 0.4.0-rc.1, `WorkspaceRegistry.create/createCanonical` returns the first existing owner and ignores a new title when the directory is already occupied; the old code therefore imported into `DeepSeek Harness`. The fix creates a genuinely new workspace in an exclusive temporary directory with `registry.create(staging, title)`, then points its default environment at the archived directory with `environments.setResources`. Any failure rolls back the new workspace where possible and removes the staging directory; the original owner's ID, title, directories and accounting remain untouched. Preparation and per-session fallback share this logic.
- **Restoring only the workspace's own directories**: a real old Vibe Coding manifest carried the DeepSeek Harness ID, four directories and a cross-workspace environment table. `setResources` replaces the list; the extra directories came from the finalize pass re-reading the polluted table. Backup now keeps only the workspace's own default environment; legacy reads sanitize manifests from sampled session archives; `prepareRestoreWorkspaces/finalizeRestoreWorkspaces` restore only that workspace's own `directories`. A missing workspace recovers only its main directory; extra non-main directories must be added by the user. Real directories are never copied, moved or deleted, and restore does not rewrite session history events.
- **Compatibility and verification**: DSH 0.3 single-directory workspaces match by ID/title and may be created when free; if another v0.3 workspace owns the directory, import fails explicitly rather than renaming or merging. Subagents keep original IDs and parent attribution and never enter workspace accounting. Previously misassigned sessions are not rewritten automatically. System and isolated Node 24 each ran 15 files with 140 passing; `npm run check` exited 0. The 46-file package was verified in `VENV\0.4.0` (0.4.0-rc.1) and `VENV\0.3.0` (0.3.0-rc.5). A real restore on machine B with only the default workspace and no sessions passed, with correct attribution and no extra directories. The upstream report is Discussions #16859.

#### v0.4.6 — Releasing holds, shared task boards and cascading moves

- **Held sessions that could not be deleted while not shown as running**: DSH `running` only reflects whether an agent is executing a turn. After a turn ends or stops, the live store may still hold a live agent, published session or write handle, producing `already owned by an active write handle`. A `live` flag now separates Running, Held (not running but live) and Idle. Regular sessions get inline and context-menu release actions requiring explicit second confirmation. Running sessions use `agent.cancel({kind:'user'})` and wait for `whenIdle()`. Idle holds prefer `dispose()`, otherwise only the exact `agents`/`sessions` entries are detached; a short-lived `reserveDeletion()`/`release()` probe verifies write ownership. A still-running timeout returns `stop-timeout`; no releasable entry with the lock still held returns `stop-busy`, meaning another window or process likely owns it. Release never deletes, truncates or rewrites logs. Subagents and side contexts have no independent action. DSH 0.3 keeps only the compatibility path and was not tested for release on a real 0.3 host.
- **Agent Teams shared tasks disappearing after merge**: the `agentTeam` projection only accepts `team/task.teamId` equal to the current root session ID, and old merges kept events without reassigning the board. The fix selects only the last source in merge order that owns a task board, rewrites its `teamId` and any root `ownerId` to the new session ID, and preserves subagent owners plus task revision/state/dependencies/description. Other sources or teams keep their original `teamId` as history, avoiding conflicting `task-1` revisions; reports expose `teamBoardDonor`. The real merged log `16b42bda-…` contained 26 `team/task` records, three belonging to final source `70cc6914-…` but still carrying the old `teamId`; an in-memory remerge reassigned those three to the new ID and left the other 23 unchanged without writing real logs. Existing merges are not repaired automatically; re-merge or perform an evidence-based targeted repair.
- **DSH 0.4 multi-directory and shared-directory moves**: the old interface sent only a path, hid workspaces sharing the session `cwd`, and could be blocked by a stale entity `path` shadowing the current environment directories. Listing now prefers the latest default-environment resource. Move targets are `{ids,targetPath,targetWorkspaceId?}`; an explicit workspace ID is checked against its member directories, and the dialog asks for workspace then directory. Moving within one workspace updates `header.cwd` and the bucket while keeping one accounting entry. Switching between workspaces that share a directory only changes ownership. Only same-workspace/same-directory returns `already-in-workspace`; an ambiguous shared path returns `target-ambiguous`, invalid workspace/directory `target-invalid`. Read-only inspection of workspace v3 and 214 logs confirmed the ambiguity: DeepSeek Harness had four directories and Vibe Coding shared `D:\Github Library`; no log had `workspace-root/change`, and moves do not invent such history events. DSH 0.3 single-directory support branches on registry capabilities rather than hard-coded version numbers.
- **Stranded subagent and side contexts**: `subagent`/`side` contexts are not in workspace membership accounting, live in buckets according to their own header `cwd`, and belong to a parent via `origin`/`parentSession`. The old move relocated only the root log and header, leaving dependants in the old bucket even though they could still open by ID, eventually becoming orphans if that directory disappeared. Before moving, the host now walks persistent header metadata through `parentSession` to collect every descendant with `origin==='subagent'|'side'`; ordinary forks are excluded. All nodes are preflighted together: running `session-running`, unreadable list `context-move-failed`, missing log `artifact-missing`, collision `collision` leave the whole tree untouched. Each moved context uses the same directory-relocation path, changing only header `cwd` plus registry indexes/projection cache; content and events stay unchanged and no context enters workspace accounting. Directly moving a context returns `subagent-context`. Re-moving an already placed root fills stranded descendants, returning `moved:false`, `contextsMoved>0` and per-context detail; only a fully placed tree returns already-in-workspace.
- **Real stranded-data evidence**: read-only decoding of 214 logs found all 176 contexts in the old Vibe Coding bucket had `origin:'subagent'`: 88 under `c61e78c3-…` and 88 under `69f87c7c-…` (which also had three already in the shared bucket with the correct `cwd`); `70cc6914-…` had three more in the shared bucket with an obsolete `cwd`. Nothing is moved automatically at startup or upgrade; re-moving the corresponding already placed roots to their current workspace/directory fills the missing contexts. Real `.dsh` data was only read, never modified.
- **Verification**: system and isolated Node 24 ran 15 files with 135 passing. New tests cover DSH 0.4 multi/shared/ambiguous/invalid targets, DSH 0.3 workspace IDs, multi-level cascading contexts, already-placed-root completion, running/unreadable/missing preflight protection and client request payloads. The package was verified in `VENV\0.4.0` (0.4.0-rc.1) and `VENV\0.3.0` (0.3.0-rc.5); the user confirmed hold release, shared tasks after merge, multi-directory moves and cascading contexts in the real app.

Full historical detail remains in `docs/legacy-readme-v0.4.7.md`, archived release notes and git history.

## License

[MIT](LICENSE)
