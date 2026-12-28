## 更新内容

### 修复
- **会话未显示运行中，却因写句柄被占用而无法删除**：DSH 的“运行中”只反映 Agent 是否正在执行轮次（`status === 'running'`）。一轮结束或停止后，会话可能仍挂在 live store 中，由本进程继续持有实时 Agent、已发布 Session 或写入句柄，此时列表不显示运行中，但删除仍会报 `session "…" is already owned by an active write handle`。v0.4.6 在会话列表响应中增加 `live` 标记，界面区分“运行中 / 占用中（未运行但仍 live）/ 空闲”，并为普通会话提供显式停止或释放占用的二次确认入口。
- **合并会话后 Agent Teams“共享任务”不显示**：DSH 的 `agentTeam` 投影只接受 `data.teamId` 等于当前根会话 ID 的 `team/task` 记录。旧版合并保留了任务事件，却没有把源自会话自有的任务板从旧根会话 ID 改为新会话 ID，因此合并后的“共享任务”面板为空。v0.4.6 起合并会把合并顺序中最后一个仍保留自有任务板的会话重新归属到新会话 ID，同时保留其他团队或其他会话的任务历史。
- **DSH 0.4 多目录工作区无法移动会话**：DSH 0.4 的工作区由 ID 标识，默认环境可以拥有多个目录，且多个工作区可以共享同一目录。旧版移动只提交 `workspace.path`、按路径反查工作区，并且只要会话已归属目标工作区就报 `already-in-workspace`；当工作区目录被改动、目录被多个工作区共享，或想换到同一工作区的另一个目录时，移动会失败、误入其他工作区，或因旧 `path` 遮蔽环境目录而不显示新目录。v0.4.6 起移动按“工作区 ID + 成员目录”选择，支持同一工作区换目录并兼容 DSH 0.3 的单目录模型。
- **移动根会话后子智能体上下文遗留在旧目录**：DSH 的子智能体/侧聊上下文不属于任何工作区账目，日志按各自日志头 `cwd` 存放在对应的存储桶中，并由父会话生命周期带着走；旧版移动只迁移所选普通根会话的日志目录、`header.cwd` 与工作区账目，没有一并迁移根会话名下的依赖上下文。结果是根会话已到新工作区，子智能体日志却仍留在旧工作区的桶里（按 ID 仍能打开，但旧桶继续残留大量上下文）。v0.4.6 起移动根会话会级联迁移其全部层级的 `subagent`/`side` 上下文，并允许再次移动已就位的根会话以补齐旧版遗留的上下文。

### 未运行但被占用的会话

- **三态与入口**：列表每行新增 `live` 布尔值，表示本进程是否仍持有该会话的 live Agent 或已发布 Session。普通会话 `running` 为真时显示“运行中”和红色“停止”按钮，右键为“停止运行中的会话…”；未运行但 `live` 为真时显示“占用中”和红色“释放”按钮，右键为“释放被占用的会话…”。未运行且无 live 标记的普通会话没有行内释放按钮，但右键仍保留“释放会话占用（若被锁）…”，便于尝试释放未被本进程标记到、但仍可能阻止删除的占用。
- **必须二次确认**：所有入口都只打开确认弹窗；红色警示要求确认没有智能体或后台任务正在运行，说明可能中断当前轮次（如有）、丢弃未处理的排队输入或关闭后台资源。必须显式勾选确认声明，最终危险按钮才会启用；取消或 Esc 不发送请求。宿主 `stop` 路由继续强制要求 `confirm: true`（布尔真值），否则返回 `stop-confirm-required` 且不执行任何取消、解绑或探测。
- **释放路径**：运行中的普通会话继续走 v0.4.5 的停止流程（`agent.cancel({ kind: 'user' })`、触发 `workspace/session-stop`、等待 `whenIdle()`）。已经空闲但仍挂在 live store 的会话跳过取消，直接精确释放本进程持有的 live Agent（优先公开 `dispose()`；否则释放作用域并只 detach 对应的 `agents`/`sessions` 条目）。若本进程没有 live Agent，但仍有已发布的 Session 条目持有写句柄，显式确认后只 detach 该精确条目，返回 `releaseMode: 'session-detach'`。随后通过短生命周期 `reserveDeletion()` 探测并立即 `release()` 确认写所有权已释放。
- **失败不越权**：仍在运行但等待超时的会话返回 `stop-timeout`，不会强制解绑；本进程没有可释放的 live Agent/Session、写句柄仍被占用（更可能由另一个 DSH 窗口或进程持有）时返回 `stop-busy`，界面提示先关闭占用它的窗口或进程。整个释放过程不删除、不截断、不重写日志。若已解绑但写句柄在 8 秒等待期内仍未关闭，返回 `released: false` 并提示稍候再试删除。
- **删除失败引导**：普通删除、归档、移动与导出仍不会自动停止或释放会话。删除返回 `delete-busy` 时，客户端在失败提示后说明：未运行的会话可先在行内或右键执行释放占用并二次确认，再重试删除；若写句柄由另一个 DSH 窗口或进程持有，应先关闭占用源。子智能体与侧聊上下文不提供独立入口，宿主仍以 `subagent-context` 拒绝。

### Agent Teams 共享任务板

“共享任务”是 DSH 内置的 Agent Teams 共享任务板（`dsh-agent-team`），不是本插件新增的界面。任务记录是日志事件 `team/task`，随 `team/mode` 与 `agentTeam` 投影工作。

- **根因**：DSH 的 `teamProjectionDefinition` 以根会话 ID 初始化团队身份，并且在应用 `team/task` 前严格检查 `data.teamId === 当前根会话 ID`，不匹配的记录会被直接忽略。合并生成的是新会话 ID；旧版合并只保留了 `team/task` 事件，未改写归属，因此原会话自有任务板在新会话中被投影忽略。
- **真实数据只读核对**：会话 `session-16b42bda-4bdc-45aa-84b8-247535db2439` 的日志共有 26 条 `team/task`：23 条属于另一个会话的 `teamId`（在源会话中也不显示），3 条属于最后那个源会话 `session-70cc6914-e0b2-4727-9ba1-f31ab670b10f`（`task-1` 修订 1→3，负责人为子智能体 `update-fix`）。合并结果中这 3 条的 `teamId` 仍是旧源会话 ID，没有任何一条等于新会话 ID，所以共享任务不显示。修复后的合并引擎对两个真实源日志在内存中只读重合并，两种目标选择都得到 3 条任务归属新会话 ID、修订连续、投影可见 `task-1`（已完成，负责人 `update-fix`），其余 23 条保持原 `teamId`；未写入或修改任何真实日志。
- **合并规则**：只采用合并顺序中**最后一个仍保留自有任务板**的会话（其保留事件的 `team/task.teamId` 等于该源会话 ID）作为新会话的共享任务板，把它的 `teamId` 改为新会话 ID；若 `task.ownerId` 指向旧根会话 ID 也一并改写，指向子智能体的 `ownerId` 与 `ownerName` 保持不变。任务快照、修订、状态、依赖、写入范围与描述原样保留。`team/mode` 选择记录照常保留。
- **多任务板保护**：只重新归属一个自有任务板，其他来源自有任务板或其他团队的任务记录保留原 `teamId` 作为历史数据，不在新会话的共享任务板中显示。这样可避免多个任务板的 `task-1` 等 ID 与修订序列互相冲突，导致新任务板投影报错。合并报告新增 `teamBoardDonor` 字段，指出被采纳的源会话 ID（没有时为 `null`）。
- **时间范围**：`team/task` 与标题、待办等审计元数据一样不计入会话有效时间范围，不会因为较晚的任务板更新拉长区间而触发额外的时间重叠拒绝。
- **既有合并日志边界**：该修复只对之后执行的合并生效；修复前已经生成的合并会话（例如本机现有的 `session-16b42bda-…`）不会被自动改写，本插件也未改动该日志。若需要让既有合并会话显示共享任务，应重新合并，或在备份后另行做有明确来源证据的定向修复。

### DSH 0.4 多目录工作区移动（兼容 DSH 0.3）

- **现象与根因**：旧版移动对话框只把 `workspace.path` 发给宿主，以路径值作为工作区选项并过滤掉与会话 `cwd` 相同的工作区，也不能选择多目录中的具体目录；宿主则按路径反查工作区，并在会话已归属目标工作区时一律以 `already-in-workspace` 拒绝。工作区目录改动后（或与另一个工作区共享主目录时），移动会失败、被隐藏或错投到其他工作区。同时 `workspaceDirectories()` 在实体残留旧 `path` 时只返回这一条路径，遮蔽了默认环境里的最新目录；已归属目标工作区的会话即使只想换到该工作区的另一个目录，也会被 `already-in-workspace` 拒绝。
- **修复**：`list` 的工作区目录改为始终优先读取当前默认环境的最新目录资源（多目录工作区的 `directories` 含全部有序目录，`path` 仍是主目录），不再被过时的旧 `path` 遮蔽。移动目标支持 `{ ids, targetPath, targetWorkspaceId? }`：`targetWorkspaceId` 按工作区 ID 精确选择，并校验 `targetPath` 必须是该工作区的成员目录（省略时用其主目录）。移动对话框改为“先选工作区（按 ID）→ 该工作区有多个目录时再选具体目录”的顺序，不再按共享路径过滤或去重工作区；提交 `targetWorkspaceId` 与所选目录。自定义路径仍按路径匹配。
- **行为**：同一工作区内换目录会成功执行，更新 `header.cwd` 并把日志迁入新目录的存储桶，工作区账目保持一份、不重复记账；在共享同一目录的不同工作区之间切换只变更持久归属，不重复搬动日志；只有“同一工作区 + 同一目录”才返回逐项 `already-in-workspace`。仅传路径且该目录属于多个工作区时返回 `409 target-ambiguous` 且不做任何改动；显式工作区 ID 下传入非成员目录或未知工作区 ID 返回 `400 target-invalid`。
- **真实数据只读核对**：只读读取本机 `~/.dsh/storages/workspace.json`（workspace v3，4 个工作区）：`DeepSeek Harness` 的默认环境有 4 个目录（`D:\Github Library`、`D:\DeepSeek Harness`、`C:\Users\Kokom\.agents`、`C:\Users\Kokom\.dsh`），而 `Vibe Coding` 的唯一目录同样是 `D:\Github Library`。旧实现按路径反查会在这两个工作区之间产生歧义；新实现按工作区 ID 与成员目录解析。另只读扫描 214 条真实会话日志：0 条包含 `workspace-root/change`，10 条包含 `environment/change`，因此对现有数据移动时改写 `header.cwd` 即可改变工作目录（移动不会改写这些历史事件）。未写入或修改任何真实数据。
- **DSH 0.3 兼容**：DSH 0.3 的工作区没有 `environments`/`defaultEnvironmentId`，仍是单目录 `path` 模型。`workspaceDirectories()` 在该模型下使用 `path`；`targetWorkspaceId + targetPath` 对旧版同样生效，并继续更新旧版 `headers`、`sessionPaths` 与工作区成员列表。分支依据是对 `workspaceRegistry.environments`、`defaultEnvironmentId`、`accounts()` 等能力/字段的探测，而不是硬编码版本号，因此可同时兼容 v0.3.0 与 v0.4.0。
- **已知边界**：合并与导入对话框的目标工作区选择仍沿用原有路径匹配逻辑，本次只修复移动流程；移动不补写或改写日志中的 `workspace-root/change`，也不处理 `environment/change` 的历史事件。

### 移动会话时级联迁移子智能体上下文（兼容 DSH 0.3）

- **根因**：DSH 的 `subagent`/`side` 上下文从不写进工作区 `sessionIds` 账目，而是通过日志头的 `origin`、`parentSession`、`delegationDepth` 归属到父会话；但它们仍是有独立日志目录的持久化会话，目录按自身 `cwd` 放在 `<sessions>/<目录桶>/<会话 ID>/` 下。旧版 `moveOne` 只调用 `moveSessionFiles` 搬根会话、更新根会话的 `header.cwd` 与工作区账目，子智能体上下文既没有随之搬桶，也没有改写 `cwd`，所以会留在旧目录的桶里。DSH 凭会话 ID 仍能找到并打开它们，但这个遗留会持续占用旧目录/旧工作区存储，并在旧目录被删除后变成不可打开的孤儿。
- **修复**：移动普通根会话前，宿主通过持久化列表（`sessionPersistence.list()`）从已存储的日志头收集根会话的整棵依赖上下文树，口径与删除级联一致：沿 `parentSession` 收集所有层级的 `origin === "subagent"` 与 `origin === "side"` 后代，**普通分叉会话不迁移**（它们有 `parentSession` 但没有依赖型 `origin`，是独立会话）。根会话与依赖上下文都先完成定位与预检，再开始写入。
- **迁移内容**：每条依赖上下文与根会话走同一条文件迁移路径——把整个会话日志目录（连同目录内附带文件）移到目标目录的桶，仅改写日志头 `cwd` 为目标目录；正文与事件原样保留。同时更新注册表的 `headers` 索引（DSH 0.3 还更新 `sessionPaths`）并重定位投影缓存。依赖上下文从不调用工作区 `attachSession`/`detachSession`，不会进入工作区账目；根会话账目仍只记一份，同一工作区换目录或共享目录跨工作区切换都不会重复记账。
- **依赖上下文不能单独移动**：直接对子智能体或侧聊上下文调用移动返回逐项 `subagent-context`，不会把它当作普通根会话加入工作区账目；它们只能随父会话迁移。`session-running` 等预检项与下面的失败保护一并适用于整棵上下文树。
- **预检与失败保护**：根会话或任一依赖上下文仍在运行（`isRunning`）时整次移动返回 `session-running`，不移动任何日志、不更新索引或账目；持久化列表不可读时返回 `context-move-failed`，不会静默只移动根会话；任一上下文日志缺失返回 `artifact-missing`；目标会话目录冲突返回 `collision`。这些检查都在移动根会话之前完成。若在写入过程中极少数文件操作失败，返回 `context-move-failed` 并提示重试；重试会以“补齐遗留上下文”的方式继续迁移剩余上下文。
- **已移动根会话的补齐迁移**：如果根会话早已位于所选工作区与所选目录，但仍有依赖上下文停留在旧目录（例如被旧版移动遗留），再次对根会话执行移动会跳过根会话本身（根日志不重写、账目不变），只迁移需要补齐的上下文并返回成功，逐项结果为 `moved: false`、`contextsMoved > 0` 与 `contexts` 明细；只有当根会话和所有依赖上下文都已位于目标工作区与目录时，才返回 `already-in-workspace`。移动对话框会提示随行迁移的子智能体上下文数量，移动成功提示会包含“连同 N 个子智能体上下文”。
- **真实数据只读核对**：只读解码本机 214 条真实会话日志，确认 Vibe Coding 旧桶（`--D-Somi-OneDrive-Documents-Deepseek~0020Harness-Workspace-Vibe~0020Coding--`）中的 176 个会话目录**全部是 `origin: "subagent"`**，分成两组各 88 个：`session-c61e78c3-adb3-4471-bd5c-0776ce51549e`（根日志已位于 Default 桶、归属 Default 工作区）名下 88 个仍在旧桶；`session-69f87c7c-b48f-4a6a-9769-155c05f7ba87`（根日志在 `D:\Github Library` 桶、归属 DeepSeek Harness 工作区）名下有 88 个在旧桶、3 个在 `D:\Github Library` 桶且 `cwd` 已等于其当前目标目录。另确认 `session-70cc6914-e0b2-4727-9ba1-f31ab670b10f`（Default）名下有 3 个子智能体位于 `D:\Github Library` 桶，其日志头 `cwd` 仍为 `D:\Github Library`，没有跟随根会话进入 Default。旧桶 176 个子上下文的正文中均没有 `workspace-root/change` 或 `environment/change` 事件（全库 214 条仍为 0 条前者、10 条后者，均为普通会话）。本轮仅读取这些真实日志与工作区文件，**未写入或修改任何真实 `.dsh` 数据**。
- **DSH 0.3 兼容**：级联逻辑只依赖持久化列表中的日志头 `origin`/`parentSession` 与文件布局，不依赖 DSH 0.4 特性。DSH 0.3 的工作区仍是单目录 `path` 模型：插件同样迁移根会话的 `subagent`/`side` 后代、写 `header.cwd` 与旧版 `sessionPaths`/`headers`，但不把这些上下文加入旧版工作区成员列表。版本分支仍按 `workspaceRegistry` 能力探测（`environments`、`defaultEnvironmentId`、`accounts()`）而非硬编码版本号，因此可同时兼容 v0.3.0 与 v0.4.0。
- **已有遗留数据的边界**：该修复不会在插件启动时自动批量改写既有日志，也不会自动搬动旧桶中的 176 个子上下文；它只在执行移动（包括对已就位根会话的再次移动）时生效。清理本机遗留数据的具体步骤见下方“升级提示”，未由本轮自动执行。

### 兼容与边界

- 上述 `live` 字段、释放入口与共享任务重归属针对现有 DSH 0.4 系列行为；DSH 0.3 继续通过 `stop` 路由的单元测试兼容路径运行，未在 DSH 0.3 实机上验证释放操作或 Agent Teams 显示。多目录移动与子上下文级联迁移已在自动化测试中同时覆盖 DSH 0.4（工作区 ID + environments 多目录、共享目录消歧、级联上下文）与 DSH 0.3（单目录 path + targetWorkspaceId + 级联上下文）模型；DSH 0.4 下的多目录移动、释放占用、共享任务与级联迁移已由用户实机验证通过。
- 未运行但被占用的释放同样是有损的手动恢复操作：释放 live 持有可能关闭该会话的后台资源，必须确认没有智能体或后台任务实际工作后再提交。不能把它当作普通关闭按钮，也不要手工删除 `.dsh/sessions` 下的日志。
- 共享任务修复不会把两个不同团队的任务板合并成一个；`teamBoardDonor` 决定新会话的共享任务板归属。其他任务历史仍保留在合并后的日志中，仅新会话的任务板不显示它们。

### 验证

- 系统 Node 与隔离运行时 Node `v24.22.3` 均运行全部 15 个测试文件：**135 项通过、0 失败**（`host-routes` 24、`session-stop` 12、`merge-preserve` 4、其余用例保持通过，`client` 为文件级冒烟测试）。新增 DSH 0.4 多目录/共享目录/歧义/非法目录与 DSH 0.3 工作区 ID 移动用例，以及客户端对话框按工作区 ID 提交、多目录选择与请求体断言；本轮新增 4 个宿主级联迁移用例（DSH 0.4 多级 `subagent`/`side` 随根迁移并保留普通 fork 与其他根、已就位根会话补齐遗留上下文、运行中子上下文/持久化列表不可读时整棵树原地不动、DSH 0.3 单目录级联迁移并更新旧版索引），并扩展客户端对话框上下文数量提示、补齐迁移说明与“连同 N 个子智能体上下文”结果摘要断言。
- 隔离版本槽 `VENV\0.4.0`（实际 DSH `0.4.0-rc.1`）与 `VENV\0.3.0`（实际 DSH `0.3.0-rc.5`）的 web profile 安装插件 0.4.6 成功，`plugin --profile web list` 均显示 `dsh-session-manager-enhanced@0.4.6` 并退出 0；0.4 槽 profile 依赖包含该插件及对应 bundle，安装文件哈希与工作区一致。
- 真实数据只读核对：上述两个源会话与现有合并日志的事件统计、团队任务归属与两种目标下的内存重合并验证均通过；未写入或修改真实会话日志。
- 真实工作区数据只读核对：`workspace.json` 的 `DeepSeek Harness` 默认环境 4 个目录与 `Vibe Coding` 共享 `D:\Github Library` 的情况已确认；214 条会话日志扫描确认无 `workspace-root/change`。新做的旧桶只读核对确认 176 个全为 `subagent`（`c61e78c3` 88 个、`69f87c7c` 88 个），并确认 `70cc6914` 名下 3 个子上下文在共享桶且 `cwd` 仍为 `D:\Github Library`。未写入或修改真实数据。
- **实机验证**：用户在真实 DSH 0.4 环境确认解除写句柄占用与删除正常、合并后的时间线与子智能体和共享任务显示正常、多目录工作区移动正常、子智能体上下文级联迁移正常，并确认可以发布。原有及新增的自动化测试不替代用户实机验证。

### 升级提示

- 建议先完全退出 DSH，并备份 `.dsh/sessions` 与 `.dsh/storages`，再安装 v0.4.6。
- 升级后重启 DSH。对于此前被写句柄锁住、但已显示“占用中”的普通会话，在确认没有智能体或后台任务实际运行后，点击行内“释放”或右键“释放被占用的会话…”，勾选确认声明并提交，随后正常删除。若提示 `stop-busy`，请先关闭其他可能占用该会话的 DSH 窗口或进程。
- 对已经存在的合并会话，安装本身不会改写共享任务归属；请用带“共享任务”的源会话重新执行一次合并来确认新规则（需要目标与来源有效时间范围仍不重叠），或在保留备份的前提下单独处理既有日志。
- 若你在 DSH 0.4 使用了多目录或共享目录工作区，安装后在“移动”弹窗中先选择目标工作区，再（如有多个目录）选择具体目录；同一工作区换目录不再报“已在工作区中”。若只填自定义路径且该目录属于多个工作区，会收到 `target-ambiguous` 提示，此时请改用工作区选择。
- **已有遗留子上下文的处理（需你确认后手动触发，插件不会自动搬动）**：安装并重启后，在管理器中选中对应根会话，执行“移动”，目标选择它**当前所在的工作区与目录**并提交；新版会识别并补齐仍在旧目录的子上下文。针对本机当前只读核对到的数据：`session-c61e78c3-…`（Default）再次移动到 Default，可迁移旧桶中 88 个子上下文；`session-70cc6914-…`（Default）再次移动到 Default，可迁移共享 `D:\Github Library` 桶中 3 个 `cwd` 仍为旧目录的子上下文；`session-69f87c7c-…`（DeepSeek Harness）再次移动到 DeepSeek Harness 的 `D:\Github Library` 目录，可迁移旧桶中 88 个子上下文（它在共享桶中的另外 3 个 `cwd` 已是 `D:\Github Library`，不会被无谓改写）。完成后旧 Vibe Coding 桶的 176 个子上下文应全部迁出。操作前建议备份 `.dsh/sessions` 与 `.dsh/storages`；本插件不会在启动时自动清理这些遗留日志。

## 安装

- 在 DSH 中：打开「插件页」 → 点击「添加插件」 → 键入 `dsh-session-manager-enhanced` → 点击「安装」
- 在 PowerShell 安装
  ```sh
  dsh plugin --profile <profile> add dsh-session-manager-enhanced
  ```
- 在 PowerShell 通过 GitHub source 安装
  ```sh
  dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.6/dsh-session-manager-enhanced-0.4.6.tgz
  ```
