# DSH 0.4.0 兼容性评估与适配准备

> 评估基线：`deepseek-harness` 本地仓库 `master` = tag `dsh-v0.4.0-alpha.1`（`e018ed8b99eca2bef24dcd5299146e4e9ab002c4`，2026-12-23）；本插件 v0.3.3（`2dcc339f07c12106ad9ae7f7e4f627bcddd46ae4`）。
> 状态（更新）：**预发布版 0.4.0 的适配代码已落地，并在隔离的 DSH 0.4.0-alpha.1 上通过第九节列出的核心流程实测；代码未提交、未发布。** 第一至八节保留为评估阶段的基线记录（其中「尚未支持」描述的是评估当时的状态）；实现与验证结果见文末「九」。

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
