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
2. 更新 `docs/release-notes-vX.Y.Z.md`（简体中文，首节 `## 更新内容`，末尾 `## 安装`）与 `Development.md` 的版本记录；`alpha` 分支版本沿用该命名并在版本号中保留预发布标签。
3. 运行 `npm run check`、`npm test`；在目标版本槽与较旧兼容基线槽分别运行全量测试。alpha 分支使用 `D:\DeepSeek Harness\VENV\0.4.1`（DSH `0.4.1-alpha.1`，隔离 Node 24）、`D:\DeepSeek Harness\VENV\0.4.0`（DSH `0.4.0-rc.2`）与 `D:\DeepSeek Harness\VENV\0.3.0`（DSH `0.3.0-rc.5`）核对。
4. 在仓库外 `npm pack`，检查文件清单、哈希、版本与发布说明；通过隔离 CLI 安装到两个版本槽，核对 `plugin list`、安装文件哈希、profile 依赖及 `--dump-config`。
5. 在工作区 `dist/` 生成唯一候选验证包（含 tgz、中文验证说明、SHA256SUMS），交付用户实机验证。**未获实机确认前不提交、不推送、不发布。**
6. 用户实机确认并授权后，定稿说明。稳定版按 GitHub Release（main、标签、附件）→ npm（latest）→ 市场 PR 发布；`alpha` 分支的测试版按用户当前约定**仅发布到 `alpha` 分支与 GitHub Prerelease（带 tgz 附件）**，不发布 npm（连 `alpha` dist-tag 也不发布），也不提交插件市场更新；除非用户对某个版本另行明确授权。

更详细规则由本机用户技能 `dsh-plugin-release` 与 `AGENTS.md` 约束。alpha 分支当前发布说明见 `docs/release-notes-v0.4.9-alpha.1.md`；更早版本的发布说明保存在 Git 历史与 GitHub Releases。

### 兼容与已知边界

- 支持 DSH 0.3.x、0.4.x 的 JSONL 会话后端（含 zstd）；可选 SQLite 等后端不在支持范围，写操作明确拒绝。
- **DSH 0.4.1-alpha.1 的预设变化**：新版本移除内置 `cordis` 声明、把 `standard` 标为 `legacy`（UI 称传统模式）、`minimal` 标为隐藏，并默认使用 `ptc`（智能体模式）。已有标准、极简、聊天、PTC、创造会话仍由 DSH 本体按其记录迁移续聊，原权限预设、沙箱模式与审批策略保留。插件的合并逻辑只读取注册表声明的预设；当注册表未声明 `cordis` 但声明了 `standard` 时，把历史 `cordis` 规范为 `standard` 再提供选项、检查兼容性及生成合并日志，同时保留历史选择事件供新版本按别名解析。如果配置自行声明了 `cordis`，则按独立预设处理，不做别名替换。`agentPresets.recompose` 在 0.4.1 已移除，插件不调用该接口；合并管理只读取列表元数据。
- **经用户实机确认的模式边界**：旧标准 → 新传统模式；聊天模式不变，但需在设置中开启后才可供默认选择；旧 PTC → 新智能体模式，且为新版本默认；旧极简会话仍可打开、合并，但不能新建极简会话；旧创造会话合并到传统模式并按传统模式处理，且不能新建旧创造会话。这些由 DSH 本体迁移与限制处理，插件不伪造可新建入口。**本版不做 `minimal`/`cordis` 的跨版本数据格式转换**；只有未来 DSH 彻底从代码中移除这些预设、导致旧日志无法打开时，再在导出/导入与备份/还原中增加旧预设转换。届时应保留原始日志与可回退路径，不静默改写。
- **合并结果的运行时注册与打开**：DSH 0.4.1 的 Web 客户端由 `sessionController` 的 `api-session/added`/`api-session/removed` 事件维护会话目录，不再像旧版那样在打开时直接接纳磁盘上的新 ID。只写合并日志、更新工作区账目会让插件列表看到新行，但点击打开报 `sessions.retain: unknown session`。现在写盘并 `attachSession` 后，宿主通过公开的 `sessionController.resolveAgent(newId)` 让 DSH 自己恢复并发布新 Session/Agent（等同普通创建/分叉的通告）；结果在响应的 `runtimeSession` 中报告，无法通告时保留文件并在 `warnings` 明示。旧版宿主没有该控制器时保持原行为。恢复出的会话是 live 的，因此管理器中可能先显示「占用中」，空闲后可显式释放；不会自动删除或释放。管理行在「占用中」旁始终保留显式「打开」按钮，不需要先释放；双击行的普通内容或复选框也会打开会话，只有真正的按钮/链接/下拉/标签保留自己的点击行为，避免双击复选框时无响应。
- 数据移动遵循“工作区 ID + 成员目录”。旧版本造成的错归会话、错加目录、遗留子上下文不会在启动时自动迁移或删除；可在管理器中按工作区 ID 移动，或确认备份后重新还原。v0.4.7 的目录恢复只还原缺失工作区自身的主目录，不自动重建额外非主目录。
- 合并与手动导入对话框的目标工作区选择仍沿用路径匹配；同步备份/还原使用工作区身份。若共享目录下需要区分，移动对话框可指定工作区 ID。
- 停止运行中会话、释放空闲占用都是有损操作，必须由用户确认；不会自动停止或释放其他进程的写句柄。
- 运行时 UI 语言为完整 zh/en；其他 DSH 语言的元数据已本地化，面板回退英文。

### 版本记录

- **v0.4.9-alpha.1（alpha 分支测试版）**：适配 DSH `0.4.1-alpha.1` 的 Agent 预设模型与合并结果运行时注册；旧「创造模式」`cordis` 会话在未声明自定义 `cordis` 的新版本中按 `standard` 合并并保留其历史环境与系统提示；配置文件自定义 `cordis` 时保持独立。真实本地 Qwen GUI 验证五种旧预设（标准、PTC、极简、聊天、创造）均可迁移并续聊，权限/沙箱/审批保持 `workspace-write` / `ask`；五条旧会话实际合并后可在 GUI 中打开并完成第六轮续聊。占用中的行提供显式「打开」按钮，双击行含复选框也可打开。系统 Node.js 26 与隔离 Node.js 24 均运行 144 项测试并全部通过。该测试版最初误标为 `v0.4.8-alpha.1`；由于 `0.4.8-alpha.1` 在语义版本上早于稳定版 `0.4.8`，已撤下误发的 GitHub 预发布与标签，更正为 `v0.4.9-alpha.1`。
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

### v0.4.6～v0.4.8 详细记录

本节保留从精简发布说明迁出的根因、实现机制、真实数据证据、兼容边界与验证记录。

#### v0.4.8 — 国际化与双语文档

- **运行时语言解析与实时切换**：旧实现可能参考浏览器语言，使非中文 DSH 界面误回退到中文；现在以 DSH `locale` 的 active locale 为准：`zh*` 使用简体中文，`en*` 及其他 DSH 界面语言统一回退英文，只有没有宿主 locale 时才参考 `navigator.language`。通过 `locale.subscribe` 更新 store 的 `localeRevision` 并立即重渲染，旧版没有订阅接口时仍可使用。加载失败/重试等错误边界也改用同一 `L(zh, en)` 助手，不再出现硬编码中文回退。
- **插件元数据覆盖 8 种 DSH 语言**：在 `locale/` 原有 `zh`、`en` 基础上新增 `ja`、`es`、`fr`、`de`、`ru`、`pt` 的 `meta.title/description`。这些只覆盖插件管理器的标题与简介；运行时面板仍完整支持简体中文与英文，其他界面语言回退英文。
- **文档结构**：README 只保留功能、截图、环境要求、构建检查与安装；架构、开发测试、i18n 维护、发布流程、兼容边界和版本记录迁入 Development。中文与英文分别维护：`README.md` / `README.en.md` 与 `Development.md` / `Development.en.md`，各自使用本语言文字并提供语言切换链接。重构前 README 归档为 `docs/legacy-readme-v0.4.7.md`。`npm test` 改为内置测试运行器自动发现 `test/*.test.mjs`；发布包显式包含中英文 README、Development 与全部 locale 资源。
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
