# DSH 0.4.0 兼容性评估与适配准备

> 评估基线：`deepseek-harness` 本地仓库 `master` = tag `dsh-v0.4.0-alpha.1`（`e018ed8b99eca2bef24dcd5299146e4e9ab002c4`，2026-12-23）；本插件 v0.3.3（`2dcc339f07c12106ad9ae7f7e4f627bcddd46ae4`）。
> 状态（更新）：**v0.4.1 正式版已完成实现与隔离验证：导出/备份统一写新版归档格式（`formatVersion: 2` + 现代工作区模型），导入/还原/合并按目标 DSH 版本（0.3.x / 0.4.x）转换；在隔离的真实 DSH 0.3.0-rc.5 与 0.4.0-alpha.1 上通过导出/导入、合并与备份/还原实测，详见第十一节。v0.4.2 修复了无标题子智能体上下文被同步备份/还原排除的问题，在会话页默认收起子智能体上下文并提供显示开关与归属说明，同时适配 DSH 0.4.0-alpha.2 的删除、归档与会话搜索缓存变化，详见第十二节。** 第一至八节保留为评估阶段的基线记录（其中「尚未支持」描述的是评估当时的状态）；第九、十节是预发布阶段的历史记录，其阶段性结论已被第十一、十二节取代；第十一节为 v0.4.1 正式版记录，第十二节为 v0.4.2 增量。

## 一、结论摘要

1. **内置默认仍是 JSONL，但存储不兼容是真实的。** 0.4.0-alpha.1 的 `SESSION_FORMAT_VERSION` 仍为 `4`；默认 Web 配置经隔离实测仍启用 `session-persistence-jsonl` 与 `storage-json`。不兼容来自两处：`workspace` 存储域从 `v2` 升为 `v3`；属于工作区的会话在首轮开始时写入新事件 `environment/change`，旧版 DSH 会拒绝含该事件的日志。官方升级指南原话：**「属于工作区的会话只要在新版本里跑过一轮，更早的版本就打不开它。」**
2. **SQLite 会话后端代码已完整存在，但是可选提供者，不是默认。** `session-persistence-sqlite` 是独立包，内置 `packages/bundle/base/cordis.patch.yml` 未启用它；需在 profile/全局 `cordis.patch.yml` 中显式禁用 JSONL 并挂载 SQLite。一旦启用：旧会话首次打开导入 `<sessions 根>/.segments/sessions.sqlite`，源 JSONL 只留导入前缀；后续事件与新会话只在 SQLite，没有逐会话 JSONL 文件；`capabilities().delete` 为 `false`。插件全部直接文件读写与「删除 = 删目录」都将不适用。
3. **当前 v0.3.3 在 0.4.0-alpha.1 上会被安装闸门拒绝。** `package.json` 的 `engines.dsh` 为 `>=0.2.3-alpha.2 <0.4.0-0`；隔离实测 `dsh plugin --profile web add …0.3.3.tgz` 失败并回滚，提示 `incompatible with dsh 0.4.0-alpha.1`。DSH 同时提供 `allow-version … --accept-risk` 的强制豁免，但 v0.3.3 的移动/删除/同步/导入逻辑在 0.4 存储上会写坏数据，**不应在真实配置上豁免**。
4. 适配应按「先防护、再支持 0.4 JSONL、最后抽象 SQLite/其他后端」推进；在未完成前保持 `engines.dsh` 排除 0.4.0，不要给用户「已支持」的错觉。

## 二、已阅读的上游材料

- GitHub Release `dsh-v0.4.0-alpha.1` 中文说明全文（新增功能、体验优化、问题修复、其他变更）。
- `docs/upgrade-guide/v0.4.0-alpha.1/` 全部 11 篇：`workspace-environment`、`workspace-identity-by-id`、`workspace-client-environments`、`cordis-associate-colon`、`cordis-event-options`、`agent-carrier`、`subagent-parent-options`、`job-registry-detach`、`auxiliary-models`、`pi-ai-1-11-model-catalog`、`new-file-preview-removal`。
- 源码：`packages/workspace/workspace/src/{index,entity,spec,types}.ts`、`packages/session/session-persistence-{sqlite,jsonl}/README.zh.md`、`packages/session/session-persistence-sqlite/src/{schema,codec,paths}.ts`、`packages/core/session/src/types.ts`、`packages/bundle/base/cordis.patch.yml`、`packages/boot/app-boot/src/plugin-compatibility.ts`、`docs/subsystems/persistence.zh.md`。

## 三、存储变更的准确含义

### 3.1 工作区注册表 v2 → v3（必发）

- 默认文件仍是 `<DSH_HOME>/storages/workspace.json`，但 `unit.version` 改为 `3`，新增 `tables.environments`。
- v3 工作区记录字段：`title`、`defaultEnvironmentId`、`sessionIds`、`createdAt`、`updatedAt`；**不再有 `path`**。目录移到环境记录：`{ kind: 'dir', path }` 的有序数组，第一个是主目录。
- 一个工作区可拥有多个本地目录；不同工作区可同名，也可以有相同主目录；会话归属只看 `sessionIds` 记账，**不再由 `cwd` 决定**。
- 升级指南：DSH 0.4.0 首次启动自动将 v2 改写为 v3；更早版本读到 v3 会以 `version-mismatch` 拒绝，Web 端因此无法启动工作区注册表。
- 公开接口变化：`Workspace.path`、`Workspace.status()` 被移除；目录经 `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`（或 `environments.get(id).resources`）读取；`resolveByPath(path)` 只返回主目录等于该路径的第一个工作区；`findByMainDirectory(path)` 返回全部。
- `WorkspaceEntity.accounts(id)` 可查持久账目；`sessionIds` getter 只返回已被注册表索引到 header 的记账（见 `entity.ts:128-139`）。
- `attachSession(id)`：若目标已持有则跳过；否则先读持久化 header（会话必须存在），再在写入事务中检查**其他任何工作区是否仍记账该 id，若有则抛 `WorkspaceSessionOwnedError`**（`entity.ts:150-166`）。`detachSession` 对未记账 id 仍是幂等 no-op（`entity.ts:191-195`）。
- `WorkspaceRegistry.validateStoredState` 在 v3 仍拒绝重复 `sessionIds` 记账与重复环境引用（`index.ts:1017-1059`）；v2 改写只是为每条记录新建环境并替换目录字段，**不会清理旧版遗留的重复会话记账**（`index.ts:874-888`）。因此 v0.3.3 的启动修复对刚升级的旧 v2 数据仍可能有价值，但插件在 0.4.0 的加载时序尚未实测。
- 0.4.0 中 `registry.headers` 仍是私有 `Map`（`index.ts:261`，供 `sessionIndexed` 使用），但 `registry.sessionPaths` 已不存在（仅在局部方法 `resolveSessionPaths` 出现）。本插件 `lib/host.js` 对 `registry.headers.set/delete`、`registry.sessionPaths.set/delete` 的私有访问不再可靠。

### 3.2 会话日志：逻辑格式仍 v4，内容新增事件

- `SESSION_FORMAT_VERSION = 4`（`packages/core/session/src/types.ts:93`）；SQLite 行编解码也复用格式 v4（`session-persistence-sqlite/src/codec.ts:10`）。不存在 v5 迁移链。
- 新事件 `environment/change` 写入属于工作区的会话首轮（官方指南 `workspace-environment`）；另有 release note 列出的 `agent/request-finish` 等变更。旧版（0.3.0）把它当作不可解读的日志而拒绝打开。插件 `lib/log-format.js` 只做 zstd 帧与 header 编解码；`lib/merge.js` 维护自己的事件处理/丢弃规则，需要针对新事件逐项验证，不能假定可透传。
- 回退到 0.3.x 的代价：官方指南要求首次启动 0.4.0 前备份 `workspace.json`、`schedule.json`（以及会话目录/数据库）；退回时停应用并恢复这些副本，否则旧版读不了 v3 注册表；而在 0.4.0 中继续运行过的工作区会话，即使恢复注册表，旧版也打不开其日志。之后新建的工作区会丢失。

### 3.3 SQLite 会话持久化（可选，但必须提前规划）

- 包 `@deepseek-ai/dsh-session-persistence-sqlite`，数据库 `<root>/.segments/sessions.sqlite`，`SCHEMA_VERSION = 3`，应用 id `0x44535043`；启用方式为 profile/全局 patch 中 `session-persistence-jsonl` `disabled: true` 并挂载 SQLite provider（`README.zh.md`「最小配置」）。
- 首次 read/write open 现有 JSONL 时，经格式迁移链解码后导入 SQLite，源 JSONL 字节保持不变但**只含导入前缀**；之后通过 SQLite 重新打开与追加。新会话直接以 SQLite 行保存，没有逐会话文件。
- 冷归档默认 30 天后写到 `.segments/sessions.sqlite.cold/`；备份需同时包含数据库与归档目录；`recovery: replace` 把损坏库移到一旁而非删除。
- `capabilities().delete` 对 SQLite 为 `false`，`reserveDeletion` 以 `SESSION_DELETE_UNSUPPORTED` 拒绝；JSONL 为 `true`。`SessionPersistence` 在 0.4.0 新增 `capabilities` 与 `reserveDeletion`（release note「其他变更」），插件的删除应走此 API。
- SQLite 提供者的 `stat()`/`list()`/快照没有逐会话 JSONL `location`；其 fork 共享 Segment，插件不能简单按目录复制、移动、合并或 sync。

## 四、本插件的源码级影响面

| 级别 | 位置（v0.3.3） | 现状与 0.4.0 冲突 |
|---|---|---|
| P0 阻断 | `package.json` `engines.dsh` | 排除 0.4.0；DSH 判定不兼容并阻止安装/启用（已实测）。 |
| P0 写坏归属 | `lib/host.js:700-728` `updateRegistry` | 先 `target.attachSession(id)` 再 detach 其他工作区。0.4.0 中旧区仍持有时 attach 抛 `WorkspaceSessionOwnedError`；随后旧区被 detach，目标又没接住，会话会变成无归属。必须改为先 detach 再 attach，并做失败回滚/账目校验。 |
| P0 目录假设 | `lib/host.js:501-536`、`451-467`、`438-449`、`730-753` | `entity.path` 已移除；`listSessions` 的 `path` 为 `undefined`，`workspaceOf` 永远匹配不到；按 id 取目标时 `byId.path` 为 `undefined` 使 `canonicalPath` 失败。0.4 的工作区有主目录、可选多目录且会话归属与目录解耦，插件「移动到某目录 = 归入该工作区」的语义需要重新设计。 |
| P0 数据删除 | `lib/host.js:764-784` `deleteOne` | 直接 `rm(dir)` 绕过持久层；0.4 应使用 `persistence.reserveDeletion(id).delete()`，且先看 `capabilities().delete`；SQLite 必须拒绝删除。 |
| P0 SQLite 不适用 | `lib/host.js:139-145`、`424-436`、`158-162`、``633-669`` | `locateSession` 要求 `snapshot.location.kind === 'jsonl'`；`moveSessionFiles` 自行搬移 JSONL 目录/改写 header；SQLite 下无法定位、改写或移动。 |
| P1 启动修复 | `lib/startup-repair.js:29-30`、`234-249`、`267-270` | 只接受 `unit.version === 2` 且每条记录必须有 `path`；面对 v3 会返回 `unsupported-unit-version-3`（不改写，安全但无效）。v3 的路径来自 `tables.environments[defaultEnvironmentId].resources`，需要按主目录/多目录重新设计归属证明；同时要确认 0.4.0 启动时插件导入是否仍早于 workspace registry 打开。 |
| P1 合并 | `lib/merge.js:29-53`、`67` 等 | 硬编码 `MERGE_FORMAT_VERSION`；按自维护清单处理事件；0.4.0 新事件 `environment/change`（及 `agent/request-finish` 等）需要确认是被保留、拒绝还是丢失。丢弃新事件或生成旧 reader 无法读的结果都不可接受；补新事件/未知事件回归。 |
| P1 导入/导出 | `lib/host.js:843-914`、`987-1088` | 导出直接打包 JSONL 工件；导入直接写 JSONL 目录并改 header/事件 id。JSONL 下要验证新事件、header 字段与索引刷新；SQLite 下新导入不会出现在存储中，导出也不能只打包 JSONL。 |
| P1 同步 | `lib/sync.js:624`、`749-809`、`841-842`、`1186-1245` | 自建扫描器直接遍历 `<home>/sessions/<project>/<id>/…` 并解析 v2 `workspace.json` 的 `path`；v3 下分组/工作区路径失效，SQLite 下无文件可扫；恢复会直接写回旧结构，风险高。升级前需加版本门禁。 |
| P1 偏好/缓存/草稿 | `lib/host.js:215-217`、`295-377`、`lib/preferences.js`、`lib/client.js` | `projectionCacheRoot()` 写死 `storages/session_projcache/sessions`；偏好同步依赖渲染器 `localStorage` 键 `dsh.workspace.view.v5` 与 DSH 内部重写逻辑。0.4 是否改变缓存布局、工作区视图状态与渲染器接口需实测；`cache/clean` 的「只删孤立 .json」边界在 SQLite 下不能覆盖全部会话。 |
| P1 客户端 | `lib/client.js:962-977`、`2846-2856`、`2968-2980` | 通过 `ctx.get('uiWorkspace')` 调 `openSession/startSession`，读取 `sessions`/`workspaces` 服务，注册 `sidebar.panellist`、`main`、`shell.overlay` 插槽，使用 `contextMenus.register`。未检索到 `workspace.rename`/`renameWorkspace` 用法；但 `workspace/follow`、`IWorkspaces`、`WorkspaceView` 在 0.4 增加环境字段及增量，客户端需在 0.4 实例上验证打开会话、布局与菜单。 |
| P2 Cordis / Agent 接口 | `lib/host.js:76`、`170-192` | 仅 `inject = ['connection']`；未使用子服务点号键、未向 `ctx.on/once` 传布尔第三参。旧的 `.` 关联键运行时仍兼容。`detachLive` 使用 `agents.store.get(id)` / `detachEntered(entry)` 与 `sessions.store` 等内部结构，属未公开耦合，需回归。插件未使用 `agentCarrier`、`parentAgentOptionsForDelegation`、`JobRegistry` 子类或 pi-ai/辅助模型配置。 |

与插件无直接关系、无需改动的 release note 项：辅助模型迁移、pi-ai 1.11 模型目录、新文件预览固定 CodeMirror、CUA 键鼠、MCP 导入、IM 渠道、Forge 工作树、Linux/Windows 打包等。

## 五、隔离环境实测记录（本轮）

环境：全新临时目录 `.tmp-dsh040`（工作区下的隐藏目录，不在仓库内），`npm install @deepseek-ai/dsh@0.4.0-alpha.1` 成功（661 个包）；`DSH_HOME` 指向 `.tmp-dsh040\home`，未使用真实 `~/.dsh` 的 profile 或会话。测试工作区标题、路径均为虚构临时数据。

| 实验 | 结果 |
|---|---|
| `dsh --version` | `0.4.0-alpha.1`。 |
| `dsh --profile web --dump-config`（过滤） | 默认包含 `session-persistence-jsonl`（`@deepseek-ai/dsh-session-persistence-jsonl`）、`session-query-sqlite`（默认 `:memory:`、`openAt: never`，由 base bundle 决定）、`storage-json`、`storage-domain`、`workspace`；**没有** `session-persistence-sqlite`。 |
| 首次启动隔离 Web（端口 18124，`--no-open`）并访问首页 | HTTP 200；自动生成 `storages/workspace.json`：`unit.version = 3`，`tables = { workspaces: {}, environments: {} }`。尚无会话目录（JSONL 延迟实体化），未生成 `.segments/sessions.sqlite`。 |
| 写入一份旧版 v2 单工作区文件后重启 | DSH 自动迁移：`unit.version = 3`；`ws-legacy-demo` 记录字段变为 `title, defaultEnvironmentId, sessionIds, createdAt, updatedAt`（无 `path`）；`tables.environments.0536f51d-…` 的 `resources = [{"kind":"dir","path":"…\\.tmp-dsh040\\demo-legacy"}]`；工作区标题与会话数组保持不变。原始 v2 文件与迁移结果分别保存在 `.tmp-dsh040`。 |
| `npm pack` v0.3.3 后在隔离 profile 执行 `dsh plugin --profile web add …0.3.3.tgz` | 被拒绝：`installation rejected: Plugin dsh-session-manager-enhanced@0.3.3 is incompatible with dsh 0.4.0-alpha.1: requirements {"engines.dsh":">=0.2.3-alpha.2 <0.4.0-0"}`；DSH 恢复 `package.json`、`pnpm-lock.yaml` 与 `node_modules`；未执行 `allow-version … --accept-risk`。 |

尚未完成、不得当作已验证的项：在 0.4.0-alpha.1 上强制豁免后真实加载插件的运行日志与各路由行为；让工作区会话在 0.4.0 中实际跑一轮并回退 0.3.x 的日志对照；切换 SQLite provider 的实测；旧版重复记账 v2 文件在 0.4.0 上由插件 `startupRepair` 先修复的时序；merge/import/sync 对新事件与 v3 注册表的回归；不同桌面预发布/后续 alpha 的配置差异（npm CLI 与桌面发行包的默认配置可能不同，以实际发行包 `--dump-config` 或写入结果为准）。

## 六、建议的适配步骤

### 阶段 0：已完成（本轮）

- 建立此评估、保存隔离实测环境与结论；不放宽 `engines.dsh`，不发布任何声称支持 0.4.0 的版本。

### 阶段 1：先做防损坏闸门（下一次改代码时优先）

- 用**能力探测**而非只看版本号判断运行环境：`sessionPersistence.capabilities?.()`、快照是否带 `location`、`workspaceRegistry` 实体是否有 `defaultEnvironmentId`/`accounts`、`storages/workspace.json` 的 `unit.version`。
- 未完成阶段 2 前，在检测到 0.4+ 工作区 v3 或非 JSONL 后端时：禁用/拒绝写入型操作（move、delete、import、merge 生成、sync restore、cache/clean），返回明确错误；只读列表若无法可靠展示则同样提示不支持，绝不按旧逻辑「尽力执行」。
- 保持 `engines.dsh` 不变；内部测试的 `allow-version` 豁免只用于隔离 `DSH_HOME`。

### 阶段 2：支持 0.4 默认 JSONL 后端

1. 封装工作区适配层：`list()` / `get(id)` / `resolveByPath()` / `findByMainDirectory()` / `environments.mainDirectory(defaultEnvironmentId)` / `environments.get(id).resources`；工作区身份一律用 id，不再按 `entity.path` 反查；前端列表展示主目录并标注多目录。
2. 重写移动：先校验运行状态与会话来源；读取记账以 id 为准；把文件搬移与账目更新设计成有回滚的顺序（至少先 `detachSession` 原持有区，再 `attachSession` 目标；`attachSession` 失败时把会话恢复到原区）。重新定义「移动到工作区」在归属与 cwd 解耦后的行为（是否需要搬目录/改 header，或仅调整归属；避免把多目录工作区的主目录当成所有会话的目录）。
3. 删除改用 `persistence.reserveDeletion(id)`，按 `capabilities().delete` 决定是否可用；移除对 `registry.headers/sessionPaths` 私有字段的依赖，必要时在真实服务上验证索引刷新方式。
4. `startup-repair` 增加 v3 支持（实际目录取自主目录/多目录），评估是否还需要只修 v2 以减少 0.4 首启失败；回归 0.3.x 的 v2 行为。
5. 为 `merge`、`import`、`export`、`sync` 加 `environment/change` 等 0.4 事件与 v3 注册表的样本回归；对无法安全处理的未知事件明确拒绝，不静默丢弃。
6. 在隔离 0.4.0-alpha.1 上跑完整功能清单（见下），通过后才考虑放宽 `engines.dsh` 上限并发布新版本（发布仍需用户明确授权，并按三处同步流程）。

### 阶段 3：非 JSONL 后端（SQLite 及其他）

- 只有能力允许时才支持；抽象「会话工件适配层」：列表/元数据/标题/正文读取经 `sessionPersistence` 与 `sessionQuery`，不直接读文件；写操作依赖后端公开能力（SQLite 当前不支持删除、无逐文件工件）。
- 在 SQLite 下至少做到：明确提示当前后端不受支持并阻止破坏性操作；若上游后续提供导出/导入或写 API，再评估导出、合并与同步的支持方式。
- 持续跟踪 0.4.0 后续 alpha/beta 的默认后端、`SCHEMA_VERSION`、`workspace` 领域版本与客户端接口变更。

## 七、隔离验证清单（后续实现时逐项勾选）

- [ ] 用 0.4.0-alpha.1 隔离 `DSH_HOME`、一份 0.3.x 数据副本启动，确认 v2→v3 迁移、默认后端、旧会话可见。
- [ ] 安装适配后的本地构建，验证 host `ping/list`、工作区多目录展示、按 id 解析目标。
- [ ] 移动：旧区清空、目标含 id、其他区不受影响；`WorkspaceSessionOwnedError` 场景可回滚；重启无告警。
- [ ] 归档/取消归档（含活动会话拒绝分支）、删除（JSONL 走 `reserveDeletion`；SQLite 被拒绝）。
- [ ] 导出→导入往返、合并（含新事件）、草稿救援、缓存清理、偏好、手动/自动同步与启动恢复。
- [ ] 客户端：侧栏面板、右键菜单、打开会话、合并对话框、新插槽/环境字段变化。
- [ ] 切到 SQLite provider 的隔离实例：确认插件只读/拒绝写操作且给出正确提示，不损坏数据库。
- [ ] 回退演练：0.4 中继续运行后的会话在 0.3 上确实不可读，确认提示与文档说明一致。

## 八、给用户的当下建议

- 在适配完成前，把 v0.3.3 留在 0.3.x；不要对真实 profile 使用 `allow-version … --accept-risk` 强制安装旧插件到 0.4.0-alpha.1。
- 不要用 0.4.0-alpha.1 打开重要的现有工作区会话并继续对话。如需试用，使用独立 `DSH_HOME` 与数据副本。
- 若决定提前试用且需要可回退：先退出 DSH，备份整个 `<DSH_HOME>/storages`（至少 `workspace.json`、`schedule.json`）和 `sessions`（使用 SQLite 时还含 `.segments` 目录），再启动 0.4.0；回退时停应用、恢复这些备份。已在 0.4.0 中继续过的会话无法靠恢复注册表回到旧版可读状态。

## 九、预发布版 v0.4.0 实现与验证记录

> 基线：插件工作区版本 `0.4.0`（`package.json` 已改，未提交、未发布）；DSH `@deepseek-ai/dsh@0.4.0-alpha.1` 安装在隔离目录 `.tmp-dsh040`，`DSH_HOME` 指向其 `home`。所有演示会话与工作区均为虚构，真实 `~/.dsh` 未被用于测试。

### 9.1 代码改动

- `package.json`：版本 `0.4.0`；`engines.dsh` 改为 `>=0.2.3-alpha.2 <0.5.0-0`（DSH 0.4.0-alpha.1 的安装检查已实测通过，0.3.x 仍允许）。
- `lib/host.js`：
  - 新增兼容辅助：`registryEntities()`（优先 `registry.list()`）、`workspaceDirectories()`（v2 `path`；v3 读 `environments.get(defaultEnvironmentId).resources`，后备 `mainDirectory`）、`workspaceMainDirectory()`、`isModernRegistry()`、`isModernWorkspace()`。
  - `resolveWorkspaceTarget()`：支持按工作区 id（取主目录）、按主目录或任一环境目录匹配；找不到时仍通过 `registry.create(path)` 新建。
  - `listSessions()`：v3 工作区以 `environments` 主目录作为 `path`，多目录时附带 `directories`；0.4 的会话归属由 `entity.accounts(id)` 决定（未记账会话不显示 `workspaceId/workspaceTitle`）；DSH 0.3 路径保持不变。
  - `workspaceAccountsSession()`：优先 0.4 公共 `accounts(id)`，再回退旧版持久记录/getter。
  - `updateRegistry()`：0.4 先幂等 detach 其他工作区，再 `attachSession(id)`；失败时尽力把会话重新挂回原持有者，并返回 `attach`/`attach-rollback`/`attach-check` 警告；0.3 保留先 attach 再 detach。旧版额外的 `sessionPaths` 索引仅在非 0.4 注册表写入。
  - `moveOne()`：0.4 中若目标工作区已记账该会话则直接 `already-in-workspace`（即使 `cwd` 是工作区的其他目录）。
  - `deleteOne()`：0.4 先检查 `capabilities().delete`，再 `reserveDeletion(id)`；持有保留后取消归档、解除工作区记账、删除索引，最后 `reservation.delete()`；中途失败会尝试 `release()` 并把归属挂回原持有者。0.3 保留旧目录删除路径。
  - 非 JSONL 后端闸门：`persistenceBackendKind()` 依据 `capabilities().delete !== true`、构造函数名含 sqlite 或 `sessions/.segments/sessions.sqlite` 存在判定；`JSONL_ONLY_ROUTES`（`move`、`export`、`import`、`merge`、`merge/options`、`cache/clean`，以及所有 `sync/*` 路由）与 `deleteOne()` 在非 JSONL 时返回 `backend-unsupported` / `delete-unsupported`（HTTP 501）。退出自动备份与启动自动恢复只在 JSONL 后端安装。`archive` 使用注册表公开 API，未加此闸门。
- `lib/startup-repair.js`：支持 workspace unit v2 与 v3。v3 校验 `environments` 表与 `defaultEnvironmentId` 的目录资源；归属按工作区拥有的任一目录匹配；只改 `sessionIds`，保留 v3 其他字段与环境记录；备份/原子替换/幂等规则不变；未知更高版本或畸形 v3（缺表、异常资源）不改写。
- `lib/sync.js`：`readWorkspaceRegistry()` 读取 v3 `environments` 的主目录与全部目录，并标记 `modern`；`matchWorkspace()` 对 v3 不再用 `cwd` 兜底归属（只认记账）。
- `test/startup-repair.test.mjs`：原「未来版本 v3」用例改为 v5，并新增 v3 缺 `environments` 表不改写用例、v3 多目录双记账修复/备份/幂等用例（该文件 20 项通过）。
- `README.md`：新增「DSH 0.4.0 预发布版说明（v0.4.0）」、更新环境需求、启动修复与偏好限制描述。
- 本文件：更新状态并追加本节。

### 9.2 已实测通过（隔离 DSH 0.4.0-alpha.1）

1. `dsh plugin --profile web add …dsh-session-manager-enhanced-0.4.0.tgz` 成功；安装包 `package.json` 版本 `0.4.0`、包含 v3 修复代码。
2. 使用 3 条仅含 header 的虚构 v4 JSONL 日志与手工构造的 v3 `workspace.json`（两个工作区：legacy 与 next；S1/S2 记账于 legacy，S3 未记账）：Web 启动仅输出访问地址；`POST /api/session-manager-enhanced/ping` 返回 `{ ok:true, version:"0.4.0" }`；`list` 返回两条工作区（`path` 分别来自各自环境主目录）与 3 条会话，S1/S2 的 `workspaceId=ws-legacy-demo`，未记账的 S3 无 `workspaceId`。
3. `move`（目标为工作区 id `ws-next-demo`）：返回 `ok:true, moved:true, warnings` 未出现；`workspace.json` 中 legacy 仅余 S2、next 含 S1；列表归属与 `cwd` 更新；文件已从 legacy 桶移到 next 桶；再次移动到同一目标返回 `already-in-workspace`。
4. `move`（按目录路径往返 legacy ↔ next，以及按工作区 id）：成功且始终单记账；0.4 的 `attachSession` 把新挂接的 id 置于 `sessionIds` 首位（前插），属正常行为。
5. `archive`/`unarchive`：归档后 `archivedSessionIds` 含 S1、列表 `archived:true`；取消归档后恢复。
6. `export`（zip，1437 字节）→ `import` 到 next 目录：HTTP 200，`warnings: []`，新 id `session-3c6c657b-38c8-4e74-b04f-08d76a502a11`（原 S2 仍在，冲突时生成新 UUID），`cwd=dirNext`；解码磁盘日志确认 `id/cwd/delegationDepth:0` 且无 `origin`/`parentSession`；`workspace.json` 的 next 账目与 `list` 立即包含新会话（`workspaceId=ws-next-demo`）。
7. `delete`（刚导入的会话）：HTTP 200、`deleted:true`；会话日志目录、列表条目、v3 账目同时移除；随后重启服务正常，无 DSH 校验错误。
8. 最终包（含 v3 启动修复）重新打包并在隔离 profile `remove` → `add`；重启后 `list` 仍为两条工作区（legacy 1 条、next 1 条、S3 未归组，另有 UI 探测时 DSH 自行新建的未命名空会话），无 `startupRepair` 告警，服务日志仅访问地址。
9. **旧版双记账 v2 的首启修复时序**：先备份隔离 home 的 storages/sessions，再将 `workspace.json` 改写为 v2，故意让 S1 同时出现在 legacy 与 next（S1 的日志头 `cwd` 在 next 目录）。重启最终包后：
   - 原文件已备份为 `workspace.json.repair-backup-20261224T142615083Z.bak`（1171 字节，v2，legacy 含 S1、新会话、S2；next 含 S1）；
   - 插件 `list` 返回 `startupRepair: { status:"repaired", repaired:[{ session:"…00000001", keptWorkspaceId:"ws-next-demo" }], unresolved:0 }`；
   - 随后 DSH 自动把文件迁移为 `unit.version=3`，含 2 个 environments，legacy 无 `path`，账目为 legacy=`[新会话, S2]`、next=`[S1]`；两个工作区加载正常，无注册表不一致错误。
10. **界面探测**（隔离 Web + 无头 Edge，仅虚构数据）：侧栏「会话管理增强版」可打开，面板显示 `v0.4.0`，标签与会话列表/工作区计数可见；点击「全选」后合并到/移动/归档/取消归档/导出/删除按钮由禁用变为可用；点击「合并到」打开「合并会话」对话框，列出已选来源、预设列表（standard/chat/ptc/minimal/cordis）与两个工作区，未出现插件控制台错误；「取消」关闭对话框；点击某行「打开」后面板关闭并进入该会话所属工作区的会话视图，无异常。仅在非登录态进行，出现 DSH 自身的「开始使用」登录提示与一次 `[connection] generation is still not ready after 3000ms` 警告；无 API Key/模型调用。

### 9.3 未完成或未验证（不得视为已支持）

- **合并的实际写入**：未在 0.4 上以带合法用户消息/assistant 回复与预设事件的日志执行完整 `merge`；新事件（如 `environment/change`、`agent/request-finish` 等）在 `lib/merge.js` 中的保留/裁剪规则未逐项验证。界面只验证到对话框打开与取消。
- **同步**：未在 0.4.0 上端到端执行 Git/OneDrive 备份、还原、退出自动备份或偏好写入；`sync.js` 的 v3 工作区解析改动仅由旧版单测 + 代码检查覆盖。在 0.4 上同步恢复的会话不会被自动加入任何 v3 工作区账目（可能显示为未分组），且未经验证。
- **SQLite / 其他非 JSONL 后端**：未在隔离环境实际切换到 SQLite 进行实测；代码按能力/文件探测拒绝相关路由与删除，但 `archive` 与 `list` 未加闸门，其在非 JSONL 后端的可用性未验证。
- **不含自动化的 0.4 宿主回归单测**：本轮新增了 `startup-repair` v3 单测；`host-routes` 的现代注册表与 `reserveDeletion` 分支尚只有隔离端到端验证（临时目录 `.tmp-dsh040/fixtures/flow-040.mjs` 等），未写成仓库内可重复运行的 `node --test` 用例。
- **回滚与失败恢复**：现代 `updateRegistry` 在 `attachSession` 失败时尝试把归属恢复到原持有者，但已移动的文件与已改写的 `header.cwd` 不会自动恢复；`moveOne`/批量结果会以非空 `warnings` 报告。未注入故障做端到端回滚演练。
- **桌面端发行包**：仅以 npm `@deepseek-ai/dsh@0.4.0-alpha.1` 的 CLI/Web 实测；未安装真实桌面 alpha 包，因此桌面端默认 profile/后端配置与客户端差异未验证。
- **发布状态**：未 commit、未推送、未打标签、未创建 Release、未 npm publish、未更新市场 PR；`docs/dsh-0.4.0-compatibility.md` 仍为未跟踪文件。

## 十、真实 v0.3.0 备份还原到 DSH 0.4.0（v0.4.0 交付验证）

- **实现**：`sync.js` 的 `runRestore` 读取备份 `workspaces/*/workspace.json` 与 `dsh-sync/preferences.json` 的顺序，导入前通过宿主回调为尚不存在的工作区创建 v3 记录并设置备份标题与顺序；导入后只对本次新建的工作区按源界面可见手动顺序（`accounts.workspaces[key].sessionIds`）排列账目，已有工作区保持原顺序。`host.js` 的 `prepareRestoreWorkspaces` / `finalizeRestoreWorkspaces` 仅在 0.4 的现代注册表生效，0.3.x 行为不变。`client.js` 在消费待应用偏好、写入视图且确有变化后，先同步镜像再自动刷新一次页面，让 DSH 0.4 从持久化视图重新载入（DSH 0.4 内存中的旧视图会在后续 UI 更新时覆盖 localStorage，仅提示手动刷新在全新设备上会丢失手动顺序）。
- **真实数据隔离实测**（npm `@deepseek-ai/dsh@0.4.0-alpha.1`、独立 `DSH_HOME`、真实 OneDrive 同步备份的只读副本；本文件不记录真实标题或目录）：20 条会话全部导入且 ID 不变；标题、归档状态（1 条）与工作区归属逐条与备份一致；3 个工作区为 v3，各含 1 个 environment 与 1 个目录资源，无旧 `path` 字段；工作区标题与源 v0.3.0 全部一致，工作区顺序与源一致；新建工作区的账目顺序等于备份的可见账户顺序；置顶 1 条与源/备份一致；待应用偏好（orderBy=manual、accounts、flat、pinned）与备份完全相同。20 个备份 zip 内的会话日志解码文本全部一致；备份的 1545 个附件对象逐个校验与隔离 home 中恢复文件 SHA-256 一致。重启后 25 项校验仍全部通过，服务日志无 workspace 冲突、降级或 version-mismatch 错误；再次还原 skipped=20、conflicts=0、failed=0，工作区不新建、不重排。
- **界面实测**：在干净隔离 DSH 0.4.0 Web 中用无头 Edge 打开并等待客户端自动应用偏好：`localStorage` 的 `dsh.workspace.view.v5` 为 `orderBy=manual`；三个工作区账户中来自备份的会话相对顺序全部保留，`__flat_session_order__` 中来自备份的 20 条顺序全部保留；镜像同步文件随后也报告 manual。全新 DSH 0.4.0 打开 Web 时会自行生成一条未命名占位会话（位于原工作区，追加进对应账户与 flat，不计入备份内容）；它不属于还原结果。
- **限制**：v0.3.0 的备份清单仅保存排序后的会话 id，没有保存旧版注册表内部的账目顺序；新设备的内部账目顺序采用源界面的可见手动顺序，界面的工作区顺序、组内顺序、置顶与归档效果与备份一致，旧版内部顺序无法从此格式恢复。仅 OneDrive 方式的备份还原做了 0.4 端到端实测；Git 方式未单独验证。合并实际写入与真实 DSH 0.4 新事件日志仍未端到端验证；SQLite 等非 JSONL 后端不支持。
- **升级方向**：不支持也不考虑将 DSH 0.4.0 的导出或备份还原回 DSH 0.3.x；升级到 0.4.0 是必然方向。v0.3.3 是 0.3.x 最后一个版本，不再发布 v0.3.4。本预发布版按用户指定仅发布到 GitHub Release（pre-release）与 npm 的 `next` 标签，插件市场条目未同步更新。
> 注：以上“升级方向”为 v0.4.0 预发布阶段的结论，**已被 v0.4.1 取代**：正式版通过插件在导出/导入、备份/还原中按目标 DSH 版本转换，支持 DSH 0.3.x ↔ 0.4.x 双向迁移（旧版 DSH 上请使用 v0.4.1 或更新插件执行还原）。仍不再单独发布 v0.3.4。详见下一节。

## 十一、v0.4.1 正式版：双向兼容实现与验证记录

> 本节是正式版交付记录，取代第九、十节中“不支持 0.4→0.3 还原”“仅发布预发布版”“合并与新事件未实测”等阶段性结论；第九、十节保留为历史记录。正式版插件版本为 `0.4.1`（npm 的 `0.4.0` 与 GitHub 标签 `v0.4.0` 已被预发布占用，同版本不可覆盖，故递增补丁版本）。本节实测使用真实安装的 DSH `0.3.0-rc.5` 与 `0.4.0-alpha.1`（即用户提供的新版安装程序；安装资源中版本标识均为 `0.4.0-alpha.1`），全部在隔离的 `DSH_HOME` 与隔离数据副本上完成。

### 11.1 目标与新版归档格式（formatVersion 2）

目标：所有新导出与备份按新版格式写；导入、还原与合并按目标 DSH 的版本转换数据。实现不修改 DSH 本体，也不在导出/备份时改动历史事件。

- **统一写入**：单/多会话导出的每个 `manifest.json` 与顶层 `dsh-session-manager.json`，以及同步备份的 `dsh-sync/index.json`、`workspaces/<key>/workspace.json`、每个会话 zip 的 `manifest.json`，都写入 `formatVersion: 2`、`format: { name: "dsh-session-manager-archive", version: 2 }`、`target: "dsh-0.4+"`、`source: { family: "modern" | "legacy" }`。`source.family` 仅记录归档产生于哪一代 DSH；还原到哪一代由还原时本机注册表决定。
- **现代工作区模型**：`workspace: { key, workspaceId, title, path, directories, defaultEnvironmentId, environments: [{ id, resources: [{ kind: "dir", path }] }] }`。`path` 是主目录，`directories` 是该默认环境的目录列表。DSH 0.4 上取真实 v3 记录与 `environments` 表（全部环境及资源）；DSH 0.3.x 上由 v2 的 `path` 与标题合成单环境模型，环境 id 为 `legacy-env-<workspaceKey(path)>`。导出模型不包含工作区的其他会话 id，避免单会话导出泄露未选择的会话。
- **保留旧结构**：`schema: 1`、`kind`、旧索引字段、`workspaces/<key>/sessions/<id>.zip` 布局、`attachments/v1/…` 附件、偏好快照格式均保留。旧版读取器可忽略新字段；没有 `formatVersion` 与 `workspace` 模型的旧归档/旧备份继续可读，缺失的目录列表由 `path` 合成。
- **实现位置**：新增 `lib/compat.js`（归档信封、两种工作区模型、`convertLogText`）；`lib/host.js` 的 `buildExport`、`importArchive`、`prepareRestoreWorkspaces`/`finalizeRestoreWorkspaces`、`mergeSessions`；`lib/sync.js` 的 `readWorkspaceRegistry`、扫描会话、`buildSessionPackage`、`writeWorkspaceManifests`、`runBackup`、`readBackupWorkspaces`；`lib/merge.js` 的丢弃类型集合。`package.json` 版本为 `0.4.1`，`engines.dsh` 仍为 `>=0.2.3-alpha.2 <0.5.0-0`。

### 11.2 按目标版本转换的规则

- **目标版本判定**：`isModernRegistry(workspaceRegistry)` 为真（存在带 `environments.mainDirectory` 或带 `accounts()`/`defaultEnvironmentId` 的实体）即 `modern`（DSH 0.4 系列）；否则为 `legacy`（DSH 0.3.x）。
- **日志（`convertLogText`）**：只有出现 `environment/change` 时才解析并改写；否则返回原文，避免无谓改动或要求普通旧日志也满足额外结构。
  - `modern`：把每条 `environment/change` 的 `data.id` 重设为目标工作区在本机的 `defaultEnvironmentId`（源机器的环境 id 在新设备/新工作区无效），并移除旧版兼容留下的 `ignorable`；其余事件、`seq`、引用不变。日志没有该事件时不主动注入，DSH 0.4 会把旧日志当作未跟随环境的历史读取，并在该会话下一轮开始时自动补写目标默认环境的事件。
  - `legacy`：0.3.x 会拒绝不含 `ignorable: true` 的未知必需事件。插件为每条 `environment/change` 加上 `ignorable: true`，不删除事件、不重排 `seq`、不改引用（因此转换可逆）；DSH 0.3 的日志读取器会原样保留而不解释该事件，其他事件原样可读。选择“标记”而不是“删除并重编号”是依据 0.3.0-rc.5 存储契约中 `ignorable === true` 的放行规则，并已用真实旧版服务读取验证（见 11.4）。
  - 失败处理：转换发生在该会话写盘之前；解析失败会抛出 `import-version-convert-failed`。逐项结果 `restored[].converted` 给出 `target`、`removedEnvironmentEvents`、`retargetedEnvironmentEvents`、`markedIgnorableEnvironmentEvents`、`reactivatedEnvironmentEvents`。
- **头部与落盘**：`importArchive` 会把 `cwd` 改成本机目标目录、规范 `id`/`delegationDepth` 并移除 `origin`/`parentSession`（v0.4.2 起，同步还原的子智能体走保留路径，例外地保留原始 ID 与这些归属字段，见 12.2）；`modern` 目标额外把头部限制为 DSH 0.4 接受的键，最终保留的字段为 `type,version,id,createdAt,isSeeded,delegationDepth,cwd,agentPreset`（`origin`/`parentSession` 在导入时删除，其他旧版专属键被丢弃），避免旧版专属键被 0.4 严格校验拒绝。写回统一经插件 `encodeLog`：zstd 时第一帧只含 header 行、正文为后续帧，这是 DSH 0.4 `list()` 能识别会话的前提。
- **工作区（同步还原）**：`prepareRestoreWorkspaces` 对两代都生效。DSH 0.4 上，缺失的工作区按归档默认环境的主目录创建 v3 记录并恢复标题；若归档默认环境还有其他目录且本机存在，调用 `registry.environments.setResources(defaultEnvironmentId, resources)` 按序恢复；缺失目录记入 `warnings` 与 `downgraded`；新建工作区按归档顺序用 `registry.insertBefore` 排入。DSH 0.3.x 上用 `registry.create(canonical, title)` 创建 v2 记录并恢复标题，但只保留主目录：额外目录记入 `downgraded`（`legacy-single-directory`）与 `warnings`；旧版不恢复全局工作区顺序并给出警告。`finalizeRestoreWorkspaces` 只对本次新建的工作区按备份的可见手动顺序重排内部账目；缺少 `insertSessionBefore` 时记警告而不是静默跳过。已存在的工作区不重建、不改标题/资源/位置。
- **合并（`mergeLogs`/`mergeSessions`）**：`environment/change` 加入 `MERGE_DROP_TYPES`，所有参与者（包括目标）原有的该事件全部剔除，同时 `sessionTimeRange` 不再把它当作有效内容（不会拉长有效时间范围）。插件不手写该事件：目标为 DSH 0.4 时，新会话写入并 `attachSession` 到所选工作区的 v3 账目，由 DSH 在之后首个回合开始时按 `defaultEnvironmentId` 写入属于它的环境事件；目标为 DSH 0.3.x 时，结果日志不含该事件，仍通过旧版的 `headers`/`sessionPaths` 与工作区成员列表登记。`attachSession` 或其他登记/排序失败不再被吞掉，而是放入响应的 `warnings`。合并日志仍为 v4 双帧格式，`isSeeded:false`、`delegationDepth:0`。

### 11.3 自动化检查

- `npm run check`：通过（含新增 `node --check lib/compat.js`）。
- `npm test`：**93 项全部通过**（原 88 项 + 新增 `test/compat.test.mjs` 5 项）。新增用例覆盖归档信封与 `MERGE_DROP_TYPES` 包含 `environment/change`、旧版 v2 到现代单环境模型的合成与现代多目录资源清理、0.3 目标标记 `ignorable` 且保持 `seq` 连续与引用不变并具备幂等性、0.4 目标移除标记并把环境 id 重映射到目标默认环境（再按旧版→新版往返可逆）、无新事件日志原样返回及空输入报错。

### 11.4 隔离双版本端到端实测

以下验证全部使用隔离的 `DSH_HOME` 与临时目录中的数据副本；使用的插件包为 v0.4.1 的未发布构建（`pack-new`）。基线是一份真实的用户会话隔离副本及其两个测试派生的克隆样本，以及一台旧版本机上的同步备份；验证中追加的 `environment/change` 事件、时间平移和额外目录均只存在于临时夹具中，不会写入真实数据。**样本限定**：由于三个被测会话是同一原始会话的克隆，有效时间范围完全相同；直接合并会被插件的业务校验以 `merge-invalid-request` 拒绝（时间范围重叠）。为了实际执行合并写盘与读取，合并验证仅在验证者自有的 home 内把克隆来源的事件时间整体平移为互不重叠的区间（会话 id、事件类型、顺序与内容不变），这是合成的合法时间线，不等于用两个真实不同时段的会话验收。

#### 11.4.1 导出与导入往返（公共隔离服务：旧版 18230 / 新版 18240）

1. **旧版 0.3.0-rc.5 导出 → 新版 0.4.0-alpha.1 导入。** 旧版导出包 `legacy-export.zip`：顶层 `dsh-session-manager.json` 与 `manifest.json` 均有 `formatVersion: 2`、`target: "dsh-0.4+"`、`source.family: "legacy"`、合成工作区模型（`legacy-env-c960c742d3c124c0`，单目录 `Education`），保留 `schema: 1`、`kind` 等旧字段；日志 246 个事件（无 `environment/change`）。导入新版服务返回 200：因本机已存在该 id 生成新 id `session-93ef4957-baab-4c18-8666-06d6587cf6c4`，`converted.target: "modern"`、各转换计数 0、`warnings: []`；新日志 2 帧、246 个事件。重启 DSH 0.4 后 `list` 可列出，插件可再次导出该会话。
2. **新版含 `environment/change` 的会话导出 → 旧版 0.3.0-rc.5 导入（实际转换与读取）。** 在隔离 home-040 的导入会话副本上通过测试脚本追加一条标准 `environment/change`：`seq: 246`、`data.id = c117f0d2-5dad-4a3c-aa4f-af3219365892`（该 home 中真实 v3 工作区的默认环境 id）、不带 `ignorable`；这是为验证新版事件路径构造的样本，并非 DSH 自然运行一轮所写。重启新版服务后 `list` 可列出并成功导出 `modern-export.zip`（201,319 字节）：`source.family: "modern"`，真实 v3 工作区模型（`workspaceId de948e9e-…`、`defaultEnvironmentId c117…`、一个目录资源），日志 247 个事件、`seq` 连续、含 1 条不带 `ignorable` 的环境事件。把同一个包导入旧版服务返回 200：保留原 id，`converted: { target: "legacy", markedIgnorableEnvironmentEvents: 1, retargetedEnvironmentEvents: 0 }`、`warnings: []`；旧版写出的日志（197,822 字节）仍为 2 帧、247 个事件、`seq` 连续，唯一的环境事件变为 `{ type: "environment/change", seq: 246, data: { id: "c117…" }, ignorable: true }`。**停止并重启旧版 DSH 0.3.0-rc.5 后**，`list` 正常返回原会话与该导入会话（`titleLen: 4`、归属工作区正确、`archived: true`，共 2 条）；插件可再次导出该会话为 `legacy-roundtrip.zip`（201,267 字节）。
3. **旧版再导出 → 新版再导入（去标记并重设目标环境）。** `legacy-roundtrip.zip` 为 `source.family: "legacy"`、合成单环境模型；日志环境事件仍带 `ignorable: true`。导回新版 home-040 返回 200：因 id 已占用生成新 id `session-94f15c3c-17c0-4f9f-b508-dfdeb24bc9b3`，`converted.target: "modern"`、`warnings: []`；新日志（197,851 字节）247 个事件、`seq` 连续，`ignorable` 已被移除，`data.id` 指向本机默认环境 `c117…`（源、目标 id 恰好相同，重设计数为 0；解除旧版标记计数为 1，最终字段为 `reactivatedEnvironmentEvents`）。新版服务 `list` 立即返回 3 条会话，均归属正确。
4. **故障说明**：早期验证中一次诊断脚本自行用单帧重新压缩了 zstd 日志，导致 DSH 0.4 的 `list()` 因首帧不是“仅 header 行”而跳过该会话；改回插件 `encodeLog` 写出的双帧（207 字节 header 帧 + 正文帧）后，同一会话立即被列出并可导出。这是测试脚本的问题，产品写入路径始终为双帧。

#### 11.4.2 合并会话（verify-merge：隔离 home 与端口 18244/18245，验证包 `pack-new`）

- **DSH 0.4 合并（来源较早、排在较晚目标之前）**：返回 200、`warnings: []`、`deleted: []`；新会话 `session-acad374d-d908-43e7-ae1c-3366a342d811`，375 个事件、199,320 字节、2 帧且首帧只含 header；header `version: 4`、`isSeeded: false`、`delegationDepth: 0`、`cwd` 为所选工作区；`seq` 0..374 连续；`environment/change` 为 0（报告显示来源原有的 1 条环境事件被丢弃，`session/title` 丢弃 4 条）；只有一条新 `session/title`（标题取目标最后标题）。**重启 DSH 0.4 后 `list` 列出该会话**（`archived: false`、`workspaceId` 正确、工作区会话数 4），`export` 返回 200（203,022 字节）。
- **DSH 0.4 合并（目标较早，常规顺序）**：返回 200、`warnings: []`；新会话 `session-d67051f8-0a63-40b8-af64-a97fe8378908`，198,875 字节、2 帧、375 个事件、`seq` 连续、环境事件 0、新标题 1 条、12 轮全部 `completed`，事件时间无倒退。最终重启后 `list` 共 6 条并包含它，`export` 200（202,797 字节）。
- **DSH 0.3.0-rc.5 合并**（目标 `522af417…`，来源 `93ef4957…` 带 `ignorable: true` 的环境事件）：返回 200、`warnings: []`、`deleted: []`；新会话 `session-a8dd0c73-aff2-4e4c-a7d7-bef5473b52e2`，198,878 字节、2 帧、375 个事件、`seq` 连续、**`environment/change` 为 0（带 `ignorable` 的环境事件同样被剔除）**、一条新标题。**重启旧版后 `list` 共 3 条并包含它**（`workspaceId` 正确、`titleLen: 4`），旧版 `workspace.json` v2 的 `sessionIds` 已持久登记，`export` 200（202,434 字节）。
- **新版合并结果 → 旧版 0.3 导入**：200、保留新 id、`converted.target: "legacy"`（各计数 0，无环境事件需要标记）、`warnings: []`；日志 2 帧、375 个事件、`seq` 连续。重启旧版后 `list` 共 4 条并包含它，账目已登记，`export` 200。
- **旧版合并结果 → 新版 0.4 导入**：200、保留新 id、`converted.target: "modern"`（各计数 0）、`warnings: []`；日志 198,878 字节、2 帧、375 个事件、无环境事件。重启新版后 `list` 共 6 条并包含它，registry 仍为 v3、原默认环境 `c117…` 与环境资源保留，`export` 200。
- **非阻断观察项（O1，原有合并引擎行为）**：当目标不是最早参与者时（较早来源排在较晚目标之前），合并结果中由目标提供并插入第一段的受保护 `system/message` 环境头只改写了 `turn/step` 坐标，仍保留它在目标中的原 `time`，导致该事件比紧随其后的第一段 `user/message` 晚约 426,144,510 ms（1 处局部倒退）。DSH 0.4 重启仍列出、导出成功，导入旧版后也识别、导出；目标较早的常规顺序与旧版合并无此现象。该行为在 v0.4.0 预发布时已存在，不是本次版本适配引入；本轮未修改合并头的事件时间语义，留待后续版本评估，特此记录。
- **未在合并验证中覆盖**：真实 GUI 打开/继续对话（未调用模型）、两个真正不同时段的真实会话（使用克隆+时间平移）、运行中会话、多来源、自定义顺序、预设不兼容分支、`keepOriginals: false`、损坏日志。相关既有逻辑由单元测试覆盖。

#### 11.4.3 同步备份与还原（verify-backup：隔离 home 与端口 18246–18249，使用 `onedrive` provider 并把 `DSH_SYNC_ONEDRIVE_ROOT` 指向临时目录内的本地文件夹，不访问网络/云端）

1. **旧版 0.3 备份 → 新版 0.4 全新设备还原**：旧版 `sync/backup` 返回 ok、added=2、errors=[]；`index.json` 写 `formatVersion: 2`、`format`、`target: "dsh-0.4+"`、`source.family: "legacy"`；`workspace.json` 保留旧字段并新增 `workspaceId`、`directories: [Education]`、`defaultEnvironmentId: "legacy-env-c960c742d3c124c0"`、`environments` 单目录资源；会话 zip 的 manifest 同样带信封与现代 `workspace` 模型。备份不修改事件：原会话无环境事件；旧版已有的 `ignorable: true` 环境事件原样保留。全新空 v3 的 0.4 接收 home 执行 `sync/restore`：imported=2、failed=0、conflicts=0、warnings=[]；自动创建标题为 `Education` 的 v3 工作区（新本地 id `94a62f6b…`、新默认环境 `314e145a…` 与目录资源、账目 2 条）。无环境事件的日志保持无环境事件；带 `ignorable` 的日志被移除标记并把 `data.id` 重设为接收端本地默认环境 `314e145a…`；日志双帧、首帧只含 header、`seq` 无缺口；`list` 立即与重启后均显示 2 条（标题长度 4、`archived: true`），两条均可导出。
2. **新版 0.4 备份 → 旧版 0.3 全新设备还原**：新版备份 added=3、errors=[]；`source.family: "modern"`，工作区默认环境为真实值 `c117f0d2…`，目录资源为 `Education`；其中两条日志各保留 1 条不带 `ignorable` 的 `environment/change`。全新空的 0.3 接收 home 还原：imported=3、failed=0、conflicts=0、skipped=0；**legacy 准备分支实际执行**（`targetFamily: "legacy"`、`created: [36404dc6…]`、finalization `reordered` 同 id，没有 `legacy-registry` 早退）。旧版 registry 自动生成为 v2：`{ path: Education, title: Education, sessionIds: [3 条按备份顺序], createdAt, updatedAt }`，无 `environments` 表；归档集合 3 条；账目顺序对齐成功。接收后带环境事件的两条日志变为 `ignorable: true`，`data.id` 保留源值 `c117…`（旧版不重设环境 id），`seq`/引用未动、仍为双帧；`list` 与重启后均为 3 条（`titleLen: 4`、`archived: true`、工作区 id 正确），旧版 `export` 三条均 200。**限制如实表现**：`warnings` 只有一条 `workspace order is not restored on DSH 0.3.x`（旧版无全局工作区排序 API；此备份只有一个工作区，故无顺序影响）；`titled: []` 是因为 `registry.create(dir, title)` 已直接写入标题，`ordered: []` 只有 modern 分支使用。
3. **旧 schema1 备份兼容**：把新备份派生为不含任何新字段的旧格式样本（`index.json` 只有 `schema/updatedAt/sessions`；`workspace.json` 只有 `schema/workspaceKey/title/path/sessions`；会话 zip manifest 移除信封与 `workspace`；日志字节不动）。只读 `readIndex/readPreferences/syncStatus` 正常；全新 0.4 接收 home 实际还原 imported=2、failed=0、warnings=[]，创建 v3 工作区 `ffdce0e4…` 与默认环境 `89334950…` + 目录资源；`ignorable: true` 被移除且 `data.id` 重设为本机默认环境；`list` 2 条、导出成功。该样本是由新归档派生的旧格式，不是历史上由 v0.3.x 插件真实产出的文件。
4. **多目录工作区（附加）**：在隔离 home-b040-multi 的默认环境中追加第二个测试目录后备份（`source.family: "modern"`，`directories` 与资源各 2 条）。全新 0.4 接收 home 还原：`preparation.resourcesRestored` 记录两个有序目录 `[Education, extra-dir]`、`downgraded: []`、`warnings: []`；registry 中默认环境（新本地 id）实际写入两个 `dir` 资源，`list` 显示 `directoryCount: 2`，三条会话的环境事件 `data.id` 均指向本地新默认环境。全新 0.3 接收 home 还原：imported=3、failed=0；`downgraded` 记录 `{ reason: "legacy-single-directory", kept: Education, dropped: [extra-dir] }`，`warnings` 两条（跳过额外目录、工作区顺序不恢复）；v2 registry 保留主目录 `Education`、标题与 3 条账目，三条会话均可 `list`（`titleLen: 4`）并成功导出，环境事件均带 `ignorable: true`。
5. **备份验证未覆盖的范围**：仅使用 `onedrive` 同步 provider 与临时本地文件夹根，未访问真实 OneDrive 云端或凭据；Git provider 未在本轮单独做端到端重测（两 provider 共用同一打包/转换代码，既有单元测试覆盖 Git 流程）；未重测增量/更新/冲突/`deleteMode`/`restoreDeleted`/回退工作区/`forcePreferences: true` 覆盖等分支；无附件实体可核对（隔离副本没有 `attachments`，manifest 记录了 1 项缺失附件，不阻断）；客户端传入的是空视图，自定义手动顺序与置顶仅验证了 `pinnedApplication` 成功；未测试归档目录缺失的 `missing-directories` 分支。
6. **旧版可排序性的结论**：DSH 0.3.0-rc.5 的注册表在本轮实际可通过 `create(path, title)` 创建带标题的 v2 工作区，内部账目可用 `insertSessionBefore` 对齐，但全局工作区顺序无法恢复（插件会写入警告）；新版本不会谎称已恢复。

### 11.5 已知限制与边界

- **合并日志的一处局部时间倒退（O1，既有行为）**：当目标不是最早参与者时，受保护的 `system/message` 环境头被插入第一段后只重写 `turn/step`，仍保留原目标的 `time`，可能晚于紧随其后的第一段用户消息（本轮实测 1 处）。DSH 0.4 与 0.3 都能列出并导出这种合并结果，但它是已知瑕疵；后续版本应把该头事件的时间改为宿主步骤时间。
- **验证样本边界**：本轮端到端验证使用隔离 home 与真实会话的副本；合并使用的来源是对同一会话的时间平移派生样本，多目录与额外环境事件为测试夹具；没有调用真实模型续聊合并后的会话，也没有触碰真实 OneDrive 云端、Git 远端或真实用户 `~/.dsh`。发布后如需把这些场景用作强验收，应另用两台真实设备、不同时间段的会话与真实云端同步复测。
- 版本转换针对 DSH 0.4 相对 0.3.x 已确认的唯一新增必需持久化事件 `environment/change`；未来 0.4.x 若再引入旧版不认识的必需事件，需要新的适配。未知数据不会被猜测或静默丢弃。
- 降级到 DSH 0.3.x 时只有单目录 v2 工作区可用：归档默认环境的首个目录成为 `path`，其余目录被降级跳过并在报告中列明；环境 id 所代表的模型/额外可写根等上下文不被旧版理解。`environment/change` 在旧版中被保留为不解释的 `ignorable` 记录，旧版不据此切换环境；会话归属按旧版工作区规则登记。
- 还原到 DSH 0.3.x 不恢复工作区全局顺序；内部账目顺序需要旧版实体提供 `insertSessionBefore`，否则记录警告并保持导入顺序。还原到 DSH 0.4 的标题、顺序、多目录恢复仅在本次新建工作区时执行；已存在的工作区保留本机标题与顺序。
- 新归档仍保留旧字段供旧读取器识别结构，但旧插件（v0.3.3 及更早）没有事件转换层：用它们导入 `modern` 归档时，含无 `ignorable` 的 `environment/change` 日志会被旧版 DSH 拒绝或出现不一致。跨版本迁移请统一使用 v0.4.1 或更新插件；旧版 DSH 0.3.x 安装本插件即可，不再发布 v0.3.4。插件不会修改 DSH 本体，也不会在后台自动降级本机现有数据。
- 合并不会继承原环境事件，也不会手写环境事件；DSH 0.4 的结果会话在下一轮开始前日志里没有 `environment/change`（这是合法历史状态）。若 `attachSession` 在 0.4 上失败，新日志已写入磁盘但账目可能未登记，响应会把原因列入 `warnings`，需要据此排查。
- 未支持非 JSONL（SQLite）后端；Git 与 OneDrive 两种同步 provider 共用同一套打包/转换引擎，本轮隔离验证覆盖情况见 11.4 与上方说明。OneDrive 自动同步、真实云盘上传与真实用户工作区未在本轮重新触碰；全部验证只在临时目录与隔离 home 内进行。

## 十二、v0.4.2：保留子智能体上下文、显示开关与 DSH 0.4.0-alpha.2 适配

> 本节记录 v0.4.1（提交 `82af803`）之后的修复与适配；第十一节仍然有效，与本节不一致的地方以本节为准。除特别说明外，端到端实测使用在提交前构建的 v0.4.2 测试包 `pack-test2`（`dsh-session-manager-enhanced-0.4.2.tgz`，SHA-256 `9AC6FE7EB5339C59B5AAB191CCDA592166C1290B8B165B818ACB7D49713017CF`）。其后仅调整会话页的默认隐藏/显式开关与前端测试、包描述和文档；后端 `host.js`/`sync.js` 与测试包相同。前端改动未在真实浏览器中点击验收。正式发布包在最终提交后的干净工作树上重新打包，哈希与测试包不同属预期。

### 12.1 问题与根因：无标题不等于无效

v0.2.6 至 v0.4.1 为了排除 DSH 的临时“新建会话”占位，把所有没有有效 `session/title` 的**普通会话**都当作无效项：`lib/sync.js` 的备份扫描、还原流程和偏好过滤都以标题判定，结果无标题日志不会进入同步仓库。但 DSH 的真实**子智能体上下文**天然没有自己的会话标题：它们用日志头中的 `origin: "subagent"`、`parentSession`（父会话 ID）、`delegationDepth`（至少为 1）、`agentPreset` 与正文中的 `subagent/descriptor`（含 `label` 等）表达身份；真实数据里这些子智能体 ID 是**裸 UUID**（没有 `session-` 前缀），且不一定能再找到父会话。把它们当占位丢弃会静默丢失子智能体的完整上下文。

只读复制的真实用户数据隔离副本共 114 条会话：24 条有标题的普通会话（分属 4 个工作区，账目成员数分别为 5、6、7、6，归档成员 6 条），90 条为 `origin: "subagent"`、无标题、`delegationDepth: 1`、各有 `subagent/descriptor` 标签的子智能体上下文。90 条中只有 2 条的父会话在本机存在（同一父会话下的 2 个兄弟），其余 88 条父会话缺失；它们的工作区归属优先取父会话账目，父会话不在时按 `cwd` 回退（本样本中 2 条归属 DeepSeek Harness Plugin 工作区，88 条归属 Vibe Coding）。旧逻辑会把这 90 条全部排除，且备份计数只看 `untitledExcluded`，容易误以为都是空占位。

### 12.2 v0.4.2 的实现

- **身份判定**：`origin === "subagent"` 才是子智能体上下文；无标题普通根会话仍按原规则排除。备份扫描额外读取 `subagent/descriptor` 的标签与身份字段，索引条目写入 `subagent: true`、`titled: false`、`origin: "subagent"`、`parentSessionId`、`delegationDepth`，列表/归档 manifest 同步带上这些信息。
- **备份保留原件**：`runBackup` 只排除无标题的**普通占位根会话**；有 `origin: "subagent"` 的子智能体无论有无标题都随同步备份保存，保留原始 zstd 日志、裸 UUID 会话 ID、header、`subagent/descriptor` 与正文事件；计数新增 `subagentContexts`（包含的子智能体上下文数），“排除无标题会话”只统计普通占位。父会话缺失时仍按 `cwd` 归属工作区，不改写 `parentSession`，也不伪造父会话。
- **工作区清单双分组**：`writeWorkspaceManifests` 保留 `sessions` 为普通会话成员 ID，新增 `subagentSessions` 为该工作区归档中的子智能体 ID；两者互斥，并集等于本次索引中该工作区的全部会话。工作区 `sessionIds` 仍只包含普通成员，因为 DSH 本身不把子智能体记入工作区账目。
- **同步还原保留子智能体身份**：`syncOptions.importSession` 为同步还原传入保留标记；`importArchive` 在 `preserveSubagent` 且日志头为子智能体时原样保留 source ID（不归一化为 `session-` 前缀，避免验证过的真实裸 UUID 对不上号），保留 `origin`/`parentSession`/`delegationDepth`/`agentPreset`/`isSeeded`，仅把 `cwd` 改为目标工作区的真实目录；不写入工作区账目、不归档、不写标题；转换仍按目标 DSH 版本进行（`environment/change` 规则同第十一节，alpha.2 下这些真实日志没有该事件，转换保持原文）。ID 与本地已有日志冲突时抛 `import-id-conflict`，不改 ID（否则父日志的 `subagent/catalog` 引用会断裂）；缺少可用 ID 或 `parentSession` 的条目才降级为独立会话并写入 `warnings`。逐条结果新增 `subagent`、`parentSessionId`、`delegationDepth`，还原计数新增 `subagentRestored`。
- **替换旧副本的清理**：还原更新本地已有日志时改走 `deleteLocalForRestore`：普通会话沿用原有释放账目/归档/删除逻辑；子智能体只清除本机索引与工件，从不修改工作区账目或归档集合。若更换的是同 ID 子智能体，之后仍按保留身份写回。
- **旧备份兼容**：`runRestore` 遇到索引 `titled !== true` 时读取归档判断：有效子智能体按子智能体保留还原并计入 `subagentRestored`；普通无标题仍跳过并计入 `untitledExcluded`。旧索引没有 `subagent` 字段时也走这一判断。偏好快照仍排除无标题会话（包括子智能体），因为它们本来就不进入工作区普通会话的手动排序/置顶，不影响同步备份。
- **会话页默认隐藏与归属**：`lib/client.js` 用 `showSubagentSessions: false` 取代原来的类型下拉；工具栏新增显式复选框“显示子智能体会话 (N)”（英文 `Show subagent sessions (N)`）。默认只显示普通会话；勾选后显示子智能体，行内带“子智能体”徽章，标题显示为“子智能体 · 标签”或回退“子智能体上下文 · ID 后 8 位”；第二行给出“归属父会话：标题/短 ID”“归属父会话缺失 · 短 ID”“归属：未记录父会话”，多级时追加“→ 根会话：…”；归属工作区优先按父会话账目，父缺失按 `cwd`。搜索匹配标签、父/根归属、ID、路径等；关闭开关时匹配搜索的子智能体同样隐藏，计数与空态会说明有多少条被隐藏。取消勾选时从选中项移除子智能体，避免隐藏的上下文留在待导出选择中。
- **子智能体的操作边界**：`list` 返回上述归属字段；`mergeOptions` 跳过子智能体、`mergeSessions` 对子智能体请求返回 `merge-invalid-request`；`moveOne`、`archiveOne`、`deleteOne` 对子智能体返回 `subagent-context`（父会话存活时不得单独删除子智能体）；子智能体可以单独导出（右键菜单只提供“导出此子智能体上下文（随父会话备份还原）”，批量操作栏只把普通空闲会话计入合并/移动/归档/删除，导出可选子智能体）。
- **手动导入是另一条路径**：管理页的“导入会话”不保留子智能体为子智能体，而是沿用普通导入：归一化 ID（裸 UUID 加 `session-` 前缀，冲突时生成新 ID）、移除 `origin`/`parentSession`、`delegationDepth` 归零、登记到用户选定的目标工作区，使其成为可独立管理的普通根会话。这样用户能把某个导出包单独迁移到其他工作区；需要保留子智能体身份与归属时使用同步备份/还原。
- **DSH 0.4.0-alpha.2 删除与归档适配**：`deleteOne` 在检测到 `registry.deleteSession` 时优先调用它，返回 `deletedIds`（包含被级联删除的子智能体/侧聊后代），并清理本地标题/标签/预设缓存；`subagent/side` 父链删除及归档/置顶成员清理由 DSH 注册表完成。没有该接口的 DSH 0.3.x 与 0.4.0-alpha.1 回退原 `reserveDeletion`/目录删除路径（不级联）。`archiveOne` 仍先拒绝运行中的会话，不传 `stopActivity`；alpha.2 抛出活动错误（`WorkspaceActiveSessionError`，带 `activity`）时插件映射为 `session-active`，列出活动类别并提示先在 DSH 停止工作，不自动终止会话。

### 12.3 自动化检查

- `npm run check` 通过（`host/client/merge/sync/preferences/sync-cli/log-format/startup-repair/compat` 全部 `node --check`）。
- `npm test`：**97 项全部通过**（原 93 项 + 新增 4 项）。新增/扩展覆盖：
  - `test/onedrive.test.mjs`：保留裸 UUID 子智能体上下文的备份→还原→重复备份幂等（身份、标签、父链、工作区清单 `subagentSessions`、偏好快照不混入）；旧索引标记 `titled:false` 时读取归档判定子智能体仍还原，而普通无标题占位继续排除。
  - `test/host-routes.test.mjs`：子智能体列表归属/标签/多级根会话/父缺失、合并与移动/归档/删除拒绝、归档活动错误映射；同步还原保留裸 UUID 子智能体与不登记账目；手动导入归一化为普通根、替换旧副本清理；存在 `registry.deleteSession` 时优先调用并回传 `deletedIds`；导入 `deletedIds` 等无回归。
  - `test/client.test.mjs`：冒烟测试之外，通过只读注入的测试钩子验证默认隐藏子智能体会话、开关显示后搜索标签/父标题、归档与工作区筛选、隐藏计数所用的过滤谓词等。

### 12.4 隔离端到端实测

所有服务均使用隔离的 `DSH_HOME`（位于临时目录）、禁用自动同步、只在本机回环端口运行；旧版为真实安装的 DSH `0.3.0-rc.5` CLI，新版为从官方 `deepseek-harness-0.4.0-alpha.2-win-x64.exe` 解包到临时目录的 `0.4.0-alpha.2` CLI。会话来自对真实用户数据目录的只读复制（未带附件、凭据或插件同步配置；之后真实数据仍会变化，以下为复制时的固定快照）。同步使用 `onedrive` provider 与 `DSH_SYNC_ONEDRIVE_ROOT` 指定的沙盒文件夹根，不发起云端或 Git 网络操作。测试仅向隔离 home、隔离 registry 与临时沙盒目录写入；为验证还原流程，隔离 registry 中登记了指向本机真实工作区路径的工作区与目录资源，但未向真实 `~/.dsh` 或 OneDrive 工作区目录写文件。

#### 12.4.1 alpha.2 备份 → 全新 alpha.2 接收 home 还原

- 发送端 `home-a2`（安装 0.4.2 测试包、载入 114 条真实副本、registry 已由 v2 自动迁移为 v3）执行备份：`counts.added = 114`、`subagentContexts = 90`、`untitledExcluded = 0`、`errors = []`。`dsh-sync/index.json` 顶层为 `formatVersion: 2`、`source.family: "modern"`，含 114 条：24 条普通（均有标题，归档 6）、90 条 `subagent: true` / `origin: "subagent"` / `titled: false` / `title: null` / `delegationDepth: 1`，全部有 `parentSessionId`，`archived: false`；88 条为父会话不在本机。4 个 `workspaces/<key>/workspace.json` 各有 `sessions` 与 `subagentSessions` 分组，按备份顺序计数为普通 5/6/7/6 条、子智能体 88/2/0/0 条，无重叠，并集与索引一致；每个工作区 manifest 仍为 `formatVersion: 2`、`schema: 1`、`source.family: "modern"`，带真实 `workspaceId`、`defaultEnvironmentId`、4 个环境模型与默认环境目录资源。
- 全新 `home-a2-recv` 执行还原：`imported = 114`、`subagentRestored = 90`、`failed = 0`、`conflicts = 0`、`untitledExcluded = 0`、`errors = []`；`preparation` 为 `applied: true`、`targetFamily: "modern"`、创建 4 个工作区、`ordered = 4`、`warnings = []`；`finalization` 重排 4 个工作区账目，`warnings = []`。
- 结果核验：隔离 registry v3 有 4 个工作区，`sessionIds` 合计 24、全部为 `session-` 开头的普通会话，无子智能体混入；`archivedSessionIds` 6 条、`pinnedSessionIds` 为空；4 个默认环境各有一个目录资源指向该工作区真实路径。扫描 114 条日志：24 条普通有标题、90 条 `origin: "subagent"`、90 条有 descriptor 标签、父存在 2 条、父缺失 88 条、无错误、无额外文件。`/list` 返回总数 114（普通 24、子智能体 90），90 条子智能体全部带标签并归属工作区，2 条父存在且有父标题与根会话归属，88 条父缺失并保留父 ID，`archived` 6 条。冷缓存首次 `/list` 约 9.6 秒，重复读取命中缓存较快（发送端第二次实测约 0.18 秒）。
- **逐条保真对比**（`home-a2` 与 `home-a2-recv` 各自的 114 条日志一一对应）：缺失 0、多余 0、错误 0；不允许的 header 键 0、`seq` 不连续 0、给子智能体添加 `session-` 前缀 0、目录名不一致 0；header 字段差异 0、事件行差异 0、`cwd` 变化 0；114 条全部为 2 帧 zstd。普通 header 为 8 个标准键（`type,version,id,createdAt,cwd,isSeeded,delegationDepth,agentPreset`），子智能体 header 为 10 个键（另含 `origin`、`parentSession`）。

#### 12.4.2 alpha.2 删除/归档适配实测（`home-a2-recv`）

- **空闲会话归档**：通过插件路由归档一个普通父会话（尾号 `38be6523`，原有两个子智能体），返回成功，`archivedSessionIds` 从 6 条增至 7 条并含该父 ID；取消归档后回到 6 条且不含该父 ID；再次归档成功。
- **级联删除**：通过插件路由删除该父会话返回 200，`value.deletedIds` 恰有 3 项：父会话（尾号 `38be6523`）与两个子智能体（裸 UUID，尾号 `7ffda79f`、`ad36b2e4`）。删除后隔离 registry 的工作区账目合计 23 条（各工作区 5/5/7/6），父会话不再出现在任何账目，也不在归档集合中；归档集合仍为 6 条，`pinnedSessionIds` 仍为空；父会话与两个子智能体的日志目录均已从磁盘移除。随后 `/list` 与磁盘扫描一致：共 111 条 = 23 条有标题普通会话 + 88 条子智能体，归档 6 条；剩下的子智能体全部是父缺失的 88 条，标签与归属保留，`formatStatus` 全为 `current`。这说明插件走了 alpha.2 的 `registry.deleteSession`，而不是旧的只删除单个日志的回退路径。

#### 12.4.3 旧版 0.3.0-rc.5 → alpha.2：旧版备份写入新格式，alpha.2 还原

- 旧版 `home-old` 使用真实安装的 0.3.0-rc.5 CLI 与 0.4.2 测试包载入同一份 114 条副本（registry 保持 v2）。`/list` 返回 114 条 = 24 普通（均有标题）+ 90 子智能体（全部带标签、归属工作区，父存在 2、父缺失 88，`formatStatus` 全为 `current`，`delegationDepth` 均为 1）。
- 旧版在独立沙盒根 `onedrive-root-old` 备份：`added = 114`、`subagentContexts = 90`、`untitledExcluded = 0`、`removedUntitled = 0`、`errors = []`、`warnings = []`。产出仍是新版归档：索引顶部 `formatVersion: 2`、`format.name = "dsh-session-manager-archive"`、`format.version = 2`、`target = "dsh-0.4+"`、`source.family = "legacy"`；4 个 workspace manifest 均含新信封字段、`workspaceId`、`defaultEnvironmentId`、1 个合成的单环境 `legacy-env-*` 模型与 1 个 `dir` 资源（真实 v2 工作区没有多环境），同时保留 `schema: 1` 旧字段；`sessions` 5/6/7/6 与 `subagentSessions` 88/2/0/0 之和为 114 且无重叠。抽样 zip manifest 带子智能体字段，日志内 descriptor/label 保留、无标题事件、无 `environment/change`。
- 全新 alpha.2 接收 home `home-a2-from-old`（仅从该旧版沙盒备份读取）还原：`imported = 114`、`subagentRestored = 90`、`failed = 0`、`conflicts = 0`、`untitledExcluded = 0`，`preparation` 的 `targetFamily = "modern"`、创建 4 个工作区、`ordered = 4`、`warnings = []`，`finalization` 重排 4 个、警告 0。还原后的 alpha.2 registry 为 v3：4 个工作区、账目 24 条（全部为普通 ID，无裸 UUID 子智能体）、归档 6、置顶空、4 个环境及目录资源。`/list` 114 条 = 24 普通 + 90 子智能体，标签 90、归属工作区 90、父存在 2、父缺失 88、与父同工作区 2。逐条与旧版源日志比较：header 差异 0（子智能体保留 10 个 header 键）、事件差异 0、`cwd` 变化 0，114 条全部 2 帧 zstd。

#### 12.4.4 alpha.2 → 旧版 0.3.0-rc.5：新版备份副本在干净旧版 home 还原

- 以上 alpha.2 沙盒备份（`source.family: "modern"`，真实 v3 模型与 4 个环境，默认环境单目录；真实旧数据不含 `environment/change`，备份日志与源一致）复制到独立沙盒根 `onedrive-root-to-old` 后，由全新旧版 `home-old-recv`（真实安装的 0.3.0-rc.5 CLI + 0.4.2 测试包）还原。返回 `imported = 114`、`subagentRestored = 90`、`failed = 0`、`conflicts = 0`、`untitledExcluded = 0`；`preparation` 实际走 `legacy` 分支：`applied = true`、`targetFamily = "legacy"`、创建 4 个工作区、`titled = 0`、`ordered = 0`、`skipped = 0`、`downgraded = 0`，唯一警告为 `workspace order is not restored on DSH 0.3.x`；`finalization` 的 `reordered = 4`、警告 0。
- 旧版 registry 按 v2 落盘（4 个工作区记录，属性为 `path,title,sessionIds,createdAt,updatedAt`，无 `environments` 表），每个工作区 `path` 指向本机对应真实目录；4 个工作区标题保留，`sessionIds` 合计 24 条且全部为 `session-` 前缀的普通会话（无子智能体混入），归档 6、置顶空。由于旧版没有全局工作区排序 API，显示顺序未按备份恢复（已在结果中警告）；标题、普通会话账目成员与归档状态均正确。
- `/list` 返回 114 条 = 24 条有标题普通会话 + 90 条子智能体；90 条全部带标签、归属工作区、`delegationDepth = 1`、`formatStatus = "current"`；父存在 2、父缺失 88，父存在的 2 条父标题与根归属正确；归档 6 条在普通会话上。旧版运行时未出现会话格式不支持错误。磁盘扫描 114 条日志，无错误、子智能体目录无额外文件。
- 与 alpha.2 源逐条对比（`home-a2` → `home-old-recv`）：header 字段差异 0、事件行差异 0、`cwd` 变化 0，114 条全部 2 帧；子智能体保留 10 个 header 键（含 `origin`、`parentSession`、`delegationDepth`、`agentPreset`），普通会话 8 个键。真实旧日志不含 `environment/change`，因此本次跨版本还原没有触发事件的降级标记；带该事件的降级/复原规则仍由既有 `test/compat.test.mjs` 与 v0.4.1 的隔离实测覆盖。

### 12.5 DSH 0.4.0-alpha.2 兼容性审读结论

- **版本与范围**：上游为 `dsh-v0.4.0-alpha.1`（`e018ed8b99`）到官方 `dsh-v0.4.0-alpha.2`（`22f5e5ba5f`）的 228 个提交（178 个非合并提交）；本机运行 `DeepSeek Harness --version` 与运行时探针均为 `0.4.0-alpha.2`。官方发布说明与 14 篇升级指南显示变化集中在会话全文搜索、长会话/侧栏性能、插件推荐布局、若干缺陷修复、压缩/部分接口清理与 UI 调整。
- **持久化格式未破坏兼容**：会话逻辑格式仍为 `SESSION_FORMAT_VERSION = 4`，header 必填项/白名单、事件信封白名单、zstd 首帧只含 header 的双帧要求、日志路径均未变；已知事件类型无增删。11 个事件根指纹的变化来自同一项同版本可选扩展：图片引用新增可选 `coordinateSpace` 字段（官方 `docs/persistence-changes/2026-12-16-browser-screenshot-css-viewport.md`，`same-version`，旧读者可忽略）；本轮未对含该字段的图片日志做跨版本实机回归。工作区存储仍为 v3（兼容 v2），`environments` 表与 `dir` 资源结构未变；`engines.dsh >=0.2.3-alpha.2 <0.5.0-0` 在 alpha.2 的安装兼容检查（`includePrerelease`）下成立，实机 CLI 安装插件包成功。
- **新增 `registry.deleteSession(id)` 与活动保护**：alpha.2 新增由工作区注册表编排的永久删除（`deleteSession` 返回被删 ID 列表、停止并释放活动成员、清理 `archivedSessionIds`/`pinnedSessionIds`/headers/账目、派发 `workspace/session-deleted`），并收紧了 `archiveSession`/`archiveAllSessions`：仍有活动提供者（Agent、任务、子智能体后代、定时任务等）时默认拒绝，只有显式 `stopActivity` 才一并停止。插件的适配如 12.2：删除优先走新接口并级联，归档捕获活动错误转为 `session-active` 提示，不擅自停止工作。`workspace/session-stop` 载荷由 `{ sessionId }` 改为 `{ sessionIds }`，插件未监听该事件，不受影响。
- **派生全文搜索缓存**：alpha.2 新增默认挂载的 `session-search-sqlite`，为每个 home 维护独立的 SQLite 派生搜索索引（默认在 `<DSH_HOME>/cache/session-search/` 下，可按 config 调整 cache 根），不属于会话数据，alpha.2 的索引对账在活跃时约 5 秒、否则默认 24 小时后兜底。本插件只操作 JSONL 日志、附件与 `session_projcache` 的孤立 `.json`，不会写入或清理搜索 SQLite，也不把缓存纳入备份；由于插件直接重写日志文件，不经过 alpha.2 的 flush 通知，还原/删除/合并后原生全文搜索可能在缓存对账前短暂看到旧结果。这是设计层面的兼容注意项，本轮未做 GUI 搜索实测；也不应在 DSH 运行时手工删除其活动 SQLite/WAL 文件。
- **UI 契约静态核对**：插件使用公开的 `sidebar.panellist`、`main` keyed 槽位、`shell.overlay`、contextMenus 的 `session`/`workspace` 目标以及 `dsh.workspace.view.v5` 等键，alpha.2 中这些仍存在且形态未变；新增的后台标签页/右侧 dock 属于不同的 UI 层。alpha.2 新的侧栏搜索结果行在源码中未接上下文菜单触发器的查询选择器，因此搜索状态下的结果行是否还能弹出自定义会话右键菜单没有保证；这属于上游 UI 行为，不影响会话管理页、备份、还原或列表，本轮未做 GUI 点击实测。
- **非范围**：`timer` 注入改名 `std:timer`、`client-commands` 独立加载、`input-trigger` 拆分、Remote `session/search` 移除改 `searchStream`、`workspaceFiles` 显式 `hostId`、Forge 子服务、PTC/AgentLoop 接口与默认 TypeScript 版本等调整，经源码核对不涉及本插件的 API 与注入点。SQLite 会话后端仍不受支持。

### 12.6 已知限制与未验证项

- **只有 v0.4.2 起的新备份包含子智能体上下文**：v0.4.1 及更早备份没有保存无标题子智能体，无法从旧备份补回；应在仍保留原始日志的设备升级后用 v0.4.2 重新备份。旧备份清理只针对同步仓库与本机同步状态，不删除本机日志。
- **父缺失的上下文只保证存档保真**：本副本 90 条子智能体中有 88 条在原数据里就找不到父会话。v0.4.2 忠实保留并显示“归属父会话缺失”，但这不代表 DSH 能恢复或继续运行它们；DSH 的可恢复条件（父链及 `subagent/catalog`、可继续 descriptor、预设投影等）不在插件控制范围，本轮也没有用真实模型或 GUI 续聊任何子智能体，包括 2 条父会话仍在的。
- **同步还原与手动导入不同**：只有同步备份→同步还原保持子智能体身份；管理页手动导入会根化为所选工作区的普通会话。偏好快照不将子智能体作为普通手动排序成员纳入，这不影响备份。
- **旧版 DSH 的能力限制**：0.3.x 没有 `registry.deleteSession`，插件回退旧删除路径，不级联删除父会话的子智能体；旧版也没有全局工作区排序 API（还原给出警告）和多目录/环境概念（降级规则见第十一节）。alpha.1 本轮没有重新做端到端回归；其删除回退路径由单元测试覆盖。
- **本轮只实机验证了空闲会话的归档/取消归档与删除**：归档仍有活动任务的 `session-active` 映射、删除错误码映射（删除源/释放超时等）只在单元测试用模拟对象验证；未构造真实运行中的 Agent/任务会话做拒绝或 `stopActivity` 测试。真实数据置顶列表为空，删除测试对象是已归档会话，因此已验证归档集合被清理，未在实机验证置顶成员被清理（由 alpha.2 `deleteSession` 语义与注册表结果推断）。本轮也未实机测试合并（包括合并时取消“保留原会话”的删除路径）、运行中的会话或损坏日志。
- **合并**：本轮只通过单元测试验证子智能体被排除/拒绝及相关既有合并用例；没有在 alpha.2 上重新实机写盘合并。第十一节在旧版与 alpha.1 上对普通会话合并的实测及已知的局部时间倒退观察项仍然适用。
- **验证环境与样本边界**：端到端验证使用只读复制的 114 条真实用户数据隔离副本（固定快照，非实时真实数据）、沙盒 OneDrive 根目录与临时解包的官方 alpha.2 运行时；未连接真实云端、未操作 Git 远端、未向真实 `~/.dsh` 或 OneDrive 目录写入。副本不含附件实体，因此未回归附件上传/还原与 alpha.2 图片逻辑坐标字段。没有 `formatVersion` 的旧 schema1 备份本轮未重新跑实机，旧备份读取逻辑保留并仍由既有单元测试覆盖；Git provider 的跨版本实测沿用 v0.4.1 记录，其转换与保留代码共用。
- **前端新开关的验收范围**：默认隐藏、显示开关、空态与计数文案已通过 `node --check` 与 `test/client.test.mjs` 的无浏览器 VM 冒烟/纯函数断言；未在真实 DSH Web/Desktop 浏览器中点击或做截图视觉回归。隔离端到端验证使用更新前端之前的测试包 `pack-test2`，因此其结果验证的是后端存储/转换/归属数据与既有页面渲染契约，不等同于已完成新开关的 GUI 验收。
- **仍需后续验证的 alpha.2 增量**：原生全文搜索在还原/删除/合并后的对账延迟、后台标签页/长会话滚动/输入流畅度、右侧 dock 与插件 `shell.overlay` 弹窗的层叠关系、草稿结构化字段（引用/引文/命令）在草稿救援中的保真、`coordinateSpace` 图片引用跨版本导入，以及真实 `0.3.0-rc.5` 对未知可选嵌套字段的容忍度；这些不阻断本轮已实测的备份/还原/归属/删除流程，但需要在相应场景中另行验收。

## 十三、v0.4.3：会话合并保留面板信息与致歉

### 13.1 致歉与问题根因

v0.4.0–v0.4.2 的合并引擎把“不继承的私有状态”处理成了无条件丢弃：除 `session/title` 外，全部 `plugin:*`、`subagent/catalog`、`goal/change`、`todo/write`、`team/mode`、`deliverables/presented`、`command/run`、`command/done`、`approval/*` 等都没有进入新会话。对话上下文保留了下来，但 DSH 原生会话面板的“变更请求”“子智能体”“时间线”等依赖的持久化记录全部为空，导致存档看起来还在、信息却消失。问题源于此前对“只保留对话”的过度简化与验证不足，我们诚恳致歉。

归档核查确认至少六个历史合并结果受影响：Windows TTB、DSH 诊断、增强会话管理插件、ZZZGG、DeepSeekCHAN 与本机产生的“我心永恒”。它们保留了大量 `timeline_*` 工具调用，归档缓存中的时间线与 Forge 绑定却全为空；归档没有合并前的完整来源日志或旧备份，因此这些已丢失记录不能自动找回。

### 13.2 v0.4.3 的修复范围

- `lib/merge.js` 仅在受控范围内继续丢弃：`session/end-seed`、`environment/change`、`session-log-deepseek/*`、与最终预设不一致的 `agent-preset/selected`。其余上述信息类事件以及源会话前缀里的 `subagent/catalog` 和 `plugin:*` 保留。
- 对保留的插件记录重写 `sessionId`、`contextSeq`、`report.contextSeq`、`requestSeq` 等引用；普通 `seq`、turn、step 与消息引用仍按原合并引擎重排。有效时间范围仍不含元记录。
- **子智能体上下文成组迁移**：首轮原生验收发现仅保留 `subagent/catalog` 时，条目能列出但点击会报 `subagent/not-found`。修复后 `mergeSessions` 在写入新合并结果前，为 `subagent/catalog` 指向的每条子日志生成新的裸 UUID，读取原日志并把 `header.id`、正文中出现的自身标识与 `header.parentSession` 改为新标识/新父；子日志保留 `origin: subagent`、`delegationDepth`、`agentPreset`、`cwd`、标签及全部事件，写入原 `cwd` 对应的项目目录。同时把新父日志目录事件的 `data.childId` 改为新标识，返回结果增加 `subagents: { copied, contexts }`（含源子标识、新标识、原父与新父）。原父会话和原子日志保持原字节不动；取消保留原会话时，因为原父自己的子日志仍引用它，仍保留原父并记 warning。
- **原本缺失的目录条目容忍保留**：真实源 `53b38368…` 的 23 条 catalog 引用经隔离验收确认均无对应持久化子日志，是旧数据中已存在的孤儿目录。强制拒绝会阻断正常合并，因此实现改为：找不到对应 `subagent` 行、`locateSession` 失败或头部不是 `origin: subagent` 的条目跳过复制、保留原目录内容与原 `childId`，记入 `warnings` 与 `subagents.unresolved`；其余有真实日志的子上下文继续成组复制。新增宿主回归测试覆盖两条父子会话的复制、新标识与目录改写、原文件字节不变、列表归属正确，以及孤儿目录不阻断写入并得到 warning。
- “自动操作应用”是 CUA 内存态，不在保留范围。旧合并自动恢复功能按用户决定取消；已丢失且无来源的内容不伪造、不声称恢复。

### 13.3 验证与限制

- 自动化：`npm test` 与 `npm run check` 通过；新增 `test/merge-preserve.test.mjs` 覆盖合并对历史标题、时间线、Forge 绑定等其他持久记录、不同预设裁剪与引用重写的处理。
- 真实隔离验证：对真实 `.dsh` 的临时副本两次调用新合并，得到 `session-c87268d5…`（22292 事件，保留 timeline tree 124、request 107、report 99、catalog 23、历史标题 14、title-llm 2、goal/change 26、todo/write 3、team/mode 1、deliverables/presented 5、web-search 14、agent/inbox/spliced 233 等，210 项引用有效）与 `session-af4d43e0…`（2729 事件，保留 Forge binding 1、timeline tree 16、request 20、report 18、failure 1，42 项引用有效）；禁止类型为 0，`seq` 连续。DSH 0.3.0-rc.5 隔离服务重启后两条新结果均被列出且 `formatStatus: current`。临时服务、副本与含令牌日志已清理，真实日志未改。
- **原生界面验收（修复后复验通过，带样本条件）**：首轮发现，仅保留 `subagent/catalog` 时，来源 `53b38368…` 的 23 条目录能列出但点击报 `subagent/not-found`；复验确认这些目录引用本来就没有对应的持久化子日志，是历史孤儿。于是实现改为容忍孤儿（保留目录、原样 `childId`、给出 warning），而真实存在的子上下文按上文成组迁移。最终用 DSH 0.3.0-rc.5 + 官方 `timeline`／`forge` bundle、真实数据隔离副本复测：
  - **子智能体迁移与点击入口（NEW1 `session-f89f2540…`，target“我心永恒”`c61e78c3…`，source `480213bc…` REA 部署插件 2）**：HTTP 200，`subagents.copied=88`、`unresolved=0`、`warnings=[]`；新结果 13,178 事件。新增 1 个新父文件与 88 份子日志副本，均在 Vibe Coding 项目下各自的新裸 UUID 目录。88/88 的目录名、`header.id`、目录新 `childId` 一致；`parentSession`=新父 id、`cwd` 不变、其余 header 字段不变；88/88 正文等于原文把旧 childId 全量替换为新 id（85 份共替换 1,488 处，3 份原文不含旧 id），事件数保持，新正文旧 id 残留 0。原父及 88 份原子日志哈希不变。隔离 DSH 重启后 API 列出新结果及名下 88 条子行；原生右侧面板显示“子智能体 88 共 88 项”并可展开；点击“精读心海官方文本考据”（新 id `ca7b7893-…`）约 4.1 秒打开真实历史，面包屑为“我心永恒 / 精读心海官方文本考据”，显示完成状态“已完成，用时 6分34秒”与实际交付内容，未出现 `subagent/not-found`。子历史页显示 DSH 原生提示“状态已停止更新／Git 与变更请求信息可能已过时／重试”，不阻断查阅。
  - **时间线（同一 NEW1）**：原生面板可见“打开任务树”并成功打开 `.dsh-timeline` 的“时间线／任务树与定时报告”视图，显示任务树、报告 2、进度 93.75%、6/7 完成。该新结果的变更请求分区为空，这与原始 `c61e` 对照一致（旧合并已丢失 Forge 数据，新合并无法凭空产生），不是回归。
  - **变更请求（NEW2 `session-edda930b…`，target `53b38368…`，source `ea54bc17…` 工程伦理）**：HTTP 200，`subagents.copied=0`、`unresolved=23`（与原孤儿目录同序全等）、`warnings` 有 1 条说明；新结果 22,433 事件，新父仅新增 1 个文件，无任何孤儿副本目录或子日志。原生右侧面板中“变更请求”显示 7 条（3 条 GitHub PR 及“显示其余 4 个”），同屏列出保留的 23 条历史子智能体目录（未复制、未点击；这些旧条目原本就无历史可打开）。该样本中无可见任务树，因为两个来源并未带来可保留的时间线状态。
  - **说明**：变更请求与时间线的正向证据分别来自 NEW2 与 NEW1，没有在同一个真实样本中同时出现；两项均在同一 DSH 0.3.0-rc.5 真实原生界面、真实数据隔离副本中验证。校验脚本 245 项断言全通过、0 失败，两次合并后隔离副本原始 113/113 个文件（22 顶层 + 91 子日志）字节与 SHA-256 完全不变；Web UI 在合并前自行创建的空草稿不计为合并产物。自动化测试为 100 项通过。
  - **尚未验证**：DSH 0.4.x 上的合并与原生界面复测；让已迁移子智能体继续执行新任务；附件等非日志资产；旧版已丢失且无来源的数据仍不可恢复。

## 十四、v0.4.4：子智能体会话纳入全选与删除生命周期修复（验证候选包）

> 本轮只产出供另一台电脑复核的 v0.4.4 候选包。没有执行 `git commit`、`git push`、标签、`npm publish`、GitHub Release 或插件市场 PR；正式发布必须等用户复验通过。

### 14.1 问题与根因

1. **全选不能涵盖子智能体会话**：v0.4.3 的客户端把可管理集合与可操作集合限制为普通空闲会话，子智能体行虽是合法的展示/导出对象，却从工具栏“全选”和表头复选框的收集范围中排除，只能逐行点选。表头的全选判断复用同一集合，因此同样漏选。
2. **父会话删除后子会话残留且不能手动删除**：v0.4.3 宿主把永久删除整体委托给 `registry.deleteSession(id)`，既未检查返回值/持久化结果，也没有在调用后核对后代是否真的被清走。DSH 0.3.x 与 0.4.0-alpha.1 没有该方法，旧回退只删根会话目录；当新版注册表只删根、部分失败或旧索引陈旧时，父会话消失而子目录仍在。前端又只允许普通根会话或空闲普通会话作为删除对象，活父子会话因“父仍存在”被阻止删除，父一旦缺失前端的原判定也未必放行，最终残留者无法通过界面清理。
3. **与上游语义对齐**：对照 DSH 0.4.0-rc.1 源码，`Workspace.deleteSession` 应按 `origin: subagent | side` 跟随父生命周期清理后代、普通 fork 保留，成功时给 `deletedIds`；对仍有父的子会话抛 `WorkspaceSessionDeleteOriginError`，部分失败可带 `remainingSessionIds`，对父确实不存在的孤儿允许删除。插件以此为依据，但把“实际是否清理成功”作为自己的持久化验真责任，而不只依赖注册表返回。

### 14.2 客户端选择与确认模型

`lib/client.js` 新增并导出了无 DOM 依赖的纯函数，供渲染层与 `test/client.test.mjs` 共用：

- `sessionSelectionModel(state)`：将可见空闲会话统一纳入可管理范围（含子智能体）；把选中项拆为普通会话、子智能体会话、孤儿、仍归属活父且父未选中的被阻塞项、将会随父级联覆盖的项。合并/移动/归档只取普通会话；导出取全部有效选中项；删除根只含普通空闲会话与孤儿（`deletableRoots`）。当只选活父子会话时删除按钮禁用并给出原因，不再出现“看似可删、后端必拒”的死路。
- `selectAllIds(state, checked)`：勾选时仅加入当前显示的所有非运行会话（含子智能体），保留此前已选但在其他筛选下不可见的有效项；取消时只移除当前可见项。默认隐藏子智能体时不会偷偷选中隐藏行；运行中行始终排除。工具栏“全选”与表头复选框复用同一逻辑，表头状态由实际选中集合推导。
- `dependentContextIds(rootIds, sessions)`：根据 `parentSessionId` 沿子智能体关系向下求出将随所选根删除的全部后代；`DeleteDialog` 展示选中的删除根数与级联数，并给出不依赖当前显隐/勾选的警告，确保用户看清实际会永久删除整棵会话树。
- 选择提示按普通/子智能体分别计数，并显示孤儿可直接删除数与随父级联数。子智能体右键菜单始终可导出；孤儿新增可用的“删除此孤儿子智能体会话…”；活父子会话的删除项保持禁用并说明需连同父会话。`deleteSessions` 汇总所有响应的 `deletedIds`、`cascadedIds`、`cascadedBy`、`residualIds` 与 `warnings`，清除所有实际删除（包括隐藏/未勾选但被级联）会话的草稿和选中状态；成功提示报告总量及其中级联数，部分失败与残留警告单独展示，失败项保留勾选便于重试。

### 14.3 宿主删除路径与兼容回退

`lib/host.js` 将原先的单目录删除重构为按整棵依赖树处理：

- **依赖边界**：基于持久化日志头识别 `origin: subagent | side` 并沿 `parentSessionId` 做广度优先收集；普通 fork 不跟随父生命周期，不进入级联集合。删除根前先判断所选集合中是否有更深根；批量删除以最高被选祖先为根，对已被父删除覆盖的选中子项返回成功并标记 `cascadedBy`，避免重复删除或错报。
- **优先使用新版注册表**：`registry.deleteSession(id)` 存在时先调用，并读取返回值与核验实际持久化存储。若根已消失，清理注册表 headers/sessionPaths、工作区、归档、置顶等残留引用并扫尾仍存在的后代；若根仍在且后代有残留，则继续清理。`reserveDeletion(id)` 可用时用正规删除入口，否则逐目录安全删除；最深层优先。注册表抛错但根实际已删除时按“已删根”继续收尾；`DeleteOrigin` 但父确实缺失的孤儿按树直接删除；根仍在且失败时映射为结构化错误（如 `delete-busy`、`session-active`、`subagent-context`）并如实返回。
- **旧版回退**：没有 `registry.deleteSession` 时，普通根由插件先删全部依赖后代、最后删根；任一后代正在运行则拒绝整个根并返回 `session-active`。旧版无 `reserveDeletion` 时走目录删除并同步清理旧版 headers/sessionPaths 与工作区成员。孤儿可直接从根向下删除。删除后以持久化存在性复核，不把已发起当成已成功。
- **残留可见、可恢复**：对暂时无法删除的后代（被占用等）不去递归强删宿主数据，收集到 `residualIds` / `warnings`；刷新后它们成为可单独删除的孤儿。结果结构保持向后兼容（仍有 `deleted` 与 `deletedIds`），新增可选 `cascadedIds`、`cascadedBy`、`residualIds`、`warnings`。
- **版本与描述**：`package.json`、`locale/zh.json`、`locale/en.json` 的版本统一为 0.4.4，README 同步更新会话页全选/删除/操作边界、右键菜单、API、测试与限制说明。

### 14.4 自动化验证

- `npm run check` 通过；`npm test` **106 tests / 106 pass / 0 fail**（v0.4.3 为 100 tests）。候选代码包含 `lib/host.js`、`lib/client.js`、`locale/*`、`test/client.test.mjs`、`test/host-routes.test.mjs` 等上述改动。
- `test/client.test.mjs`：新增真实渲染 VM 冒烟，绕过跨 realm 数组原型差异后断言：默认隐藏时全选只选普通行、开启显示后工具栏/表头全选都选中普通+子智能体、取消与清空、孤儿可删根、活父子阻塞/随父覆盖、孤儿孙辈随孤儿父、运行中/隐藏项排除、级联预览、右键孤儿启用与活父子禁用。
- `test/host-routes.test.mjs`：新增 6 组宿主回归并改造既有注册表假实现：旧版无 API 时删多层 subagent/side 且保留 fork；注册表只删根时由插件 `reserveDeletion` 清理残留；注册表删除部分失败但根已消失时的核对与修账、根仍在失败或假成功时的拒绝和保留；孤儿（含陈旧索引 `DeleteOrigin`）删除及后代运行中阻止级联；批量乱序父子、未选兄弟/孙辈级联、单项失败隔离；残留被占用时的 `residualIds`/`warnings` 报告与刷新后可手动删。

### 14.5 隔离端到端验证（2026-12-27，脱敏）

**环境与数据卫生**：在 `%TEMP%\dsme-v044-verify` 下完全隔离运行，两个独立的 `DSH_HOME`、两个独立 profile；从 npm 安装官方 `@deepseek-ai/dsh@0.4.0-rc.1`（666 个包，本地验证用新版）与 `@deepseek-ai/dsh@0.3.0-rc.5`（663 个包，无 `registry.deleteSession` 的旧版）；用隔离的 pnpm 向各自的 `web` profile 安装同一份 v0.4.4 候选 tgz。浏览器驱动为 `playwright-core@1.66.1` + 无头 Microsoft Edge，在真实插件界面点击并交叉核对 `/api/session-manager-enhanced/list`、`delete` 响应、界面行/提示/弹窗与 `home-*/sessions` 磁盘目录。数据来自只读复制的真实 `~/.dsh/sessions` 与 `storages/workspace.json`，测试进程的 `DSH_HOME` 均指向临时目录；验证结束后真实源仍为 116 个文件、无测试生成的空白会话。未连接真实云端或模型，未改动真实 profile、真实会话或本机已运行的 DSH。

**样本**：真实复制的 116 条 = 普通 22 + 子智能体 94。94 条子智能体中 91 条有现存父、3 条为孤儿（尾号 `c6fefacd`、`7ffda79f`、`ad36b2e4`，原始均无后代）；两个剩下的父分别为 `…47c0ed60`（直接子 `…bdc25d0e`、`…23b195e2`、`…0f0667eb`，共 3 条）与 `…ce51549e`（88 条子）。真实快照没有多级子智能体，也没有运行中会话。两个隔离 DSH Web 首次打开各自新建了 1 个 DSH 自己的普通空白会话（无 title、无 origin/parent，日志仅 session 及预设/权限/沙箱引导等 5 条基础记录，在原始真实数据中不存在），所以界面样本均为 117 = 普通 23 + 子智能体 94。它们属于隔离运行时开销，不计入原始数据；DSH 0.4.0-rc.1 自建的 `…68e57481` 在后续删除中被 DSH 写句柄保护，旧版自建的一条普通空白会话随最后全选被清除。

**阶段 A：全选覆盖范围（只读）——两版结果一致**

- 初始默认隐藏子智能体：两版均确认可见行只有普通会话，API 的 `subagent=94` 被显示开关隐藏。新版实际点击隐藏态“全选”只选中 23 条普通行、子智能体 0，取消后没有残留选中项（旧版脚本在隐藏态只核对了行集合与初始状态，未重复点击隐藏态全选；该路径由同一份客户端代码与 `test/client.test.mjs` 的隐藏/显示全选用例覆盖）。
- 勾选“显示子智能体会话”：117 行 = 普通 23 + 子智能体 94；每行类型顺序与 API 过滤结果一致，94 条均带“子智能体”徽章与归属，3 条孤儿显示“归属父会话缺失”。
- 点工具栏“全选”：117 行全部勾选（普通 23、子智能体 94、禁用 0）；表头 `checked=true`、非半选；提示为“已选 117 个会话（普通 23、子智能体 94）；3 个孤儿子会话可直接删除；91 个子会话随所选父会话级联清理。合并、移动与归档仅作用于普通会话”。导出启用；合并/移动/归档对每个选中项可用性按普通空闲集合计算（选中普通会话时可用）。
- 表头复选框再点：同样选中 117 行且提示与工具栏全选完全一致；再次取消，表头与所有行归零，提示回到“勾选会话后可以批量管理”。

**阶段 B：只选父会话并删除，未勾选子会话——两版均整树级联**

- 两版均真实点击选中父 `…47c0ed60`（其 3 个子行保持未勾选），选中提示仅“已选 1 个会话（普通 1、子智能体 0）”；删除弹窗明确“永久删除 1 个所选会话，并连同其 3 个子智能体上下文一并删除”，出现级联红字警告，确认按钮可用。
- 两版结果：HTTP 200，单项 `ok=true`，`deletedIds` = 父 + 3 个子（4 条），`cascadedIds` = `…bdc25d0e`、`…23b195e2`、`…0f0667eb`（3 条），无 `residualIds`、无 warnings；界面提示“已删除 4 个会话（其中 3 个随父会话级联清理）”。API 117 → 113（普通 22、子智能体 91、孤儿 3、有父子 88），113 行界面与提示同步，选中清空；磁盘上父与 3 个子目录全部消失。
- 新版走了 DSH 原生注册表删除并核验其结果；旧版实际走插件级联回退，仍得到相同的整树结果。

**阶段 C：手动删除孤儿子会话——两版均成功**

- 两版均实际选中孤儿 `…7ffda79f`（该行显示“归属父会话缺失”），提示仅“已选 1 个会话（普通 0、子智能体 1）；1 个孤儿子会话可直接删除。合并、移动与归档仅作用于普通会话”；删除按钮启用，弹窗为 1 条、无级联预览、无级联警告。
- 两版结果：HTTP 200，`ok=true`，`deletedIds` 仅该孤儿，`cascadedIds=[]`，无残留/警告；提示“已删除 1 个会话”。API 113 → 112（普通 22、子智能体 90、孤儿 2），界面 112 行；磁盘孤儿目录消失。

**阶段 D：全选剩余全部会话并批量删除——两版均无子智能体残留**

- 两版均实际点“全选”：112 行全部勾选 = 普通 22 + 子智能体 90，提示显示 2 个孤儿可直接删、88 个子会话随所选父级联；删除弹窗报告 **24 个删除根**（22 个普通 + 2 个孤儿）、**级联 88 条**并红字告警。实际删除由界面点击确认发起，结果为：
  - **DSH 0.4.0-rc.1**：HTTP 200、`ok:true` 信封、恰好 24 项结果。**23 个根成功**，共删除 **111 条 = 23 根 + 88 级联**；1 个根 `…68e57481` 返回 DSH 的 `already owned by an active write handle`，插件正确映射为 `delete-busy` 并保留该项勾选，不把它计为删除成功，也没有任何残留/警告伪报。界面顶部显示汇总及“另有 1 项未能删除…”提示。该唯一剩余项是 DSH 0.4.0-rc.1 自建的空白普通会话（原始真实数据中不存在、`subagent=false`、无父），自打开隔离 Web 起持续被 DSH 写入/持有句柄，属上游运行时保护；不是子智能体，也不是旧版遗留垃圾。之后 300/1500/3000/6000 ms 复查 API 始终只剩这一条普通根（子智能体 0），实际扫描 `home-rc1/sessions` 只剩它的 1 个普通日志（尾号 `68e57481`），无任何子智能体目录或索引行。**原始复制的 116 条（普通 22 + 子智能体 94）全数清除**；94 条子智能体分三次删除：3（随父）+ 1（孤儿）+ 90（88 级联 + 2 孤儿根）。
  - **DSH 0.3.0-rc.5**：HTTP 200、`ok:true` 信封、24 项全部 `ok:true`，**24 个根全部成功**；去重后删除 **112 条 = 24 根 + 88 级联**，无失败、无残留、无 warnings；界面 toast 为“已删除 112 个会话（其中 88 个随父会话级联清理）”。API 立即为 0（普通 0、子智能体 0、运行/孤儿 0），界面 0 行并显示空态“还没有会话。”；等约 1.2、1.5、3 秒复查仍为 0。清点 `home-030rc5/sessions`：日志文件 0、会话目录 0。该运行时连自己新建的那 1 条普通空白会话也一起清理，共清除 117 条 = 原始 116 + 运行时 1。此路径验证了无注册表 API 时由插件真实完成整树级联，且跨过全部 94 条子上下文后没有孤儿或目录残渣。

**证据保存边界**：真实浏览器 console/page error 两版均 0。完整测试脚本与脱敏 JSON 报告只在临时验证目录中生成；截图为核对显示效果使用了含真实会话标题的界面，因此不放入仓库、不随包交付、不在交付物中展示。上述数据只记录计数、聚合模板、脱敏尾号与错误码。验证临时目录、隔离服务进程与其副本在交付前清理；任何含真实数据的副本都不会作为交付物。

### 14.6 验证边界与后续

- 本轮真实 GUI 端到端只跑上述两个官方运行时版本；没有另外在真实 DSH 0.4.0-alpha.1 或其它未列举版本上运行界面。alpha.1 及“注册表部分失败、假成功、DeleteOrigin 陈旧索引、残留被占用”等分支由 `test/host-routes.test.mjs` 的受控模拟覆盖；旧版多层孙级联与运行中后代阻止也只由自动化测试覆盖（真实样本没有多级子上下文、没有运行中会话）。
- 验证了空闲会话的选择、删除级联、孤儿手动删除、批量乱序根/隐藏后代覆盖与旧版回退；未在 GUI 打开/恢复/继续运行子智能体，未做运行中 Agent 的强制停止测试。88 子父会话的级联是在阶段 D 全选批量中完成的，未单独对它做一次原生界面点击；其 3 子父 `…47c0ed60` 做了单独选中父删除的原生界面验证。
- 真实数据为固定只读副本，不能代表所有未来 DSH 版本/文件锁定状态的孤儿；若个别子上下文仍被其他进程占用，插件会照实保留并报告 `residualIds`/`warnings`，刷新后作为孤儿可重试。父会话或后台写句柄仍活跃的普通会话由 DSH 拒绝删除时，插件不会绕过保护。
- 最终候选 tgz 的包哈希、字节数在工作目录外/交付说明中记录，不写入包内自身以保证可独立校验；待用户在他机复验通过后再提交与发布。
